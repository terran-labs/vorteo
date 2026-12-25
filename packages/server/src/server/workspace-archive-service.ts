import {
  activeFactoryMembership,
  assertWorkspaceUnprotected,
} from "./workspace-lifecycle/policy.js";
import {
  WorkspaceArchiveFailedError,
  withWorkspaceLocks,
  type WorkspaceLifecycleLock,
} from "./workspace-lifecycle/lock.js";
import { resolve } from "node:path";

import type { Logger } from "pino";

import type { AgentManager } from "./agent/agent-manager.js";
import type { AgentStorage, StoredAgentRecord } from "./agent/agent-storage.js";
import type { WorkspaceGitService } from "./workspace-git-service.js";
import type { ForgeService } from "../services/forge-service.js";
import {
  deletePaseoWorktree,
  isPaseoOwnedWorktreeCwd,
  runWorktreeTeardownCommands,
  WorktreeTeardownError,
} from "../utils/worktree.js";
import type { TerminalManager } from "../terminal/terminal-manager.js";
import type {
  PersistedWorkspaceRecord,
  WorkspaceArchiveContext,
  WorkspaceRegistry,
} from "./workspace-registry.js";
import { createRealpathAwarePathMatcher } from "../utils/path.js";
import { runWithGitCommandPriority } from "../utils/run-git-command.js";
import { WorkspaceAutomationBlockedError } from "./workspace-automation-gate.js";
import { previewBrokerRestarter } from "./preview-broker-restart.js";
import {
  previewBrokerIsStale,
  previewBrokerRetireSupport,
  readPreviewBrokerStatus,
  type PreviewBrokerStatus,
} from "./preview-broker-status.js";
import { readWorkspacePreviewOriginsChecked } from "./workspace-preview-origin.js";
import { describeWorktreeLoss, findWorktreeLoss, type WorktreeLoss } from "./worktree-loss.js";

export type ActiveWorkspaceRef = Pick<
  PersistedWorkspaceRecord,
  | "workspaceId"
  | "cwd"
  | "kind"
  | "worktreeRoot"
  | "isPaseoOwnedWorktree"
  | "mainRepoRoot"
  | "protected"
  | "factoryMembership"
>;

export interface ArchiveDependencies {
  paseoHome?: string;
  // Base directory that may hold worktrees across repositories.
  paseoWorktreesBaseRoot?: string;
  github: ForgeService;
  workspaceGitService: Pick<WorkspaceGitService, "getSnapshot" | "invalidateWorktrees">;
  agentManager: Pick<
    AgentManager,
    "listAgents" | "getAgent" | "archiveAgent" | "archiveSnapshot" | "assertWorkspaceArchiveAllowed"
  > & {
    archiveAgentForWorkspaceTeardown?: AgentManager["archiveAgentForWorkspaceTeardown"];
    previews?: Pick<NonNullable<AgentManager["previews"]>, "removeWorkspaceLiveUrls"> | null;
  };
  agentStorage: Pick<AgentStorage, "listByWorkspace">;
  // Resolves the worktree at a path to its workspaceId for archive-by-path. The
  // path uniquely identifies a worktree workspace; this is a directory lookup for
  // the archive target, not status/ownership.
  findWorkspaceIdForCwd: (cwd: string) => Promise<string | null>;
  getWorkspace?: (workspaceId: string) => Promise<PersistedWorkspaceRecord | null>;
  // Active (non-archived) workspaces, used to decide whether the workspace being
  // archived is the last reference to its backing worktree directory, and to
  // break a same-cwd tie in favor of the worktree-kind record when archiving by
  // path (no explicit workspaceId).
  listActiveWorkspaces: () => Promise<ActiveWorkspaceRef[]>;
  // Native retained membership protects backing paths even after archival.
  listRetainedFactoryWorkspaces?: () => Promise<ActiveWorkspaceRef[]>;
  archiveWorkspaceRecord: (workspaceId: string) => Promise<void>;
  emitWorkspaceUpdatesForWorkspaceIds: (workspaceIds: Iterable<string>) => Promise<void>;
  markWorkspaceArchiving: (workspaceIds: Iterable<string>, archivingAt: string) => void;
  clearWorkspaceArchiving: (workspaceIds: Iterable<string>) => void;
  killTerminalsForWorkspace: (workspaceId: string) => Promise<void>;
  stopWorkspaceSetup?: (workspaceId: string) => Promise<void>;
  /** Optional override for retiring preview reservations & URL cards when archiving. */
  cleanupWorkspacePreviews?: (workspaceId: string) => Promise<void>;
  /** Optional preview broker dependency seam for deterministic archive tests. */
  previewBroker?: {
    restarter: ReturnType<typeof previewBrokerRestarter>;
    readStatus: () => Promise<PreviewBrokerStatus | null>;
    readWorkspaceOrigins?: (workspaceId: string) => Promise<Map<string, string> | null>;
    nowSeconds?: () => number;
  };
  assertWorkspaceAutomationAllowed?: (workspaceId: string) => Promise<void>;
  /** Serializes workspace archival against concurrent creation, thread moves, unarchive, and restore. */
  workspaceLock?: WorkspaceLifecycleLock;
  sessionLogger?: Logger;
}

export interface KillTerminalsForWorkspaceDependencies {
  detachTerminalStream?: (terminalId: string, options: { emitExit: boolean }) => void;
  sessionLogger: Logger;
  terminalManager: TerminalManager | null;
}

export type ArchiveScope =
  | { kind: "workspace"; workspaceId: string }
  | { kind: "worktree"; targetPath: string };

export interface ArchiveResult {
  archivedAgentIds: string[];
  archivedWorkspaceIds: string[];
  removedDirectory: boolean;
  // Set when the record archived but its worktree directory was left on
  // disk because no ownership proof held for it, or because deleting it would
  // lose something. The path and reason surface here and in the log.
  directoryLeftBehind?: { path: string; reason: string };
}

// What happens to the worktree directory once no workspace uses it. Without one, the directory
// is deleted only when that loses nothing, and otherwise left on disk.
// - "keep": leave it on disk.
// - "require_safe": archive nothing and throw WorktreeLossError when deleting it loses something.
// - "discard": delete it whatever it holds. Only after a person or an explicit option said so.
export type WorktreeFilesPolicy = "keep" | "require_safe" | "discard";

export interface ArchiveByScopeRequest {
  scope: ArchiveScope;
  requestId: string;
  worktreeFiles?: WorktreeFilesPolicy;
  assertEmpty?: () => Promise<void>;
  // Runs inside each target record's lifecycle lock, before any of its threads, terminals or
  // the record itself are archived. A throw refuses that record. Unlike assertEmpty, a record
  // that passes is torn down as usual.
  assertNoThreads?: (workspaceId: string) => Promise<void>;
}

export class ArchiveChecksConflictError extends Error {
  readonly code = "archive_checks_conflict";

  constructor() {
    super(
      "An archive request may carry assertEmpty or assertNoThreads, not both, so nothing was archived.",
    );
    this.name = "ArchiveChecksConflictError";
  }
}

export class WorktreeLossError extends Error {
  readonly code = "worktree_loss";
  readonly loss: WorktreeLoss;

  constructor(loss: WorktreeLoss) {
    super(`${describeWorktreeLoss(loss)}, so nothing was archived.`);
    this.name = "WorktreeLossError";
    this.loss = loss;
  }
}

export class WorkspaceEmptyCheckUnavailableError extends Error {
  readonly code = "empty_check_unavailable";
  readonly workspaceId: string;

  constructor(workspaceId: string) {
    super(
      `This daemon cannot check that workspace ${workspaceId} is empty while archiving it, so nothing was archived.`,
    );
    this.name = "WorkspaceEmptyCheckUnavailableError";
    this.workspaceId = workspaceId;
  }
}

export class WorkspaceNotEmptyError extends Error {
  readonly code = "record_not_empty";
  readonly workspaceId: string;
  readonly threadIds: readonly string[];

  constructor(workspaceId: string, threadIds: readonly string[]) {
    super(
      `Workspace ${workspaceId} still has ${threadIds.length} unarchived thread(s), so nothing was archived.`,
    );
    this.name = "WorkspaceNotEmptyError";
    this.workspaceId = workspaceId;
    this.threadIds = threadIds;
  }
}

// Refuses when a stored, unarchived, non-internal thread is filed in the record. A failed read
// throws too, so the archive is refused.
export async function assertNoUnarchivedThreads(
  agentStorage: Pick<AgentStorage, "listByWorkspace">,
  workspaceId: string,
): Promise<void> {
  const threadIds = (await agentStorage.listByWorkspace(workspaceId))
    .filter(
      (record) =>
        record.workspaceId === workspaceId && !record.archivedAt && record.internal !== true,
    )
    .map((record) => record.id);
  if (threadIds.length > 0) {
    throw new WorkspaceNotEmptyError(workspaceId, threadIds);
  }
}

export async function requireActiveWorkspaceForArchive(
  dependencies: Pick<ArchiveDependencies, "listActiveWorkspaces">,
  workspaceId: string,
): Promise<ActiveWorkspaceRef> {
  const workspace = (await dependencies.listActiveWorkspaces()).find(
    (candidate) => candidate.workspaceId === workspaceId,
  );
  if (!workspace) {
    throw new Error(`Workspace not found: ${workspaceId}`);
  }
  return workspace;
}

interface BackingDirectory {
  path: string;
  isPaseoOwnedWorktree: boolean;
  // True when the directory backs a worktree workspace (or a worktree-scope
  // archive), so a failed ownership proof means a Paseo worktree directory
  // is being left behind rather than a user's local checkout being ignored.
  expectsPaseoOwnership: boolean;
  // True only when this backing came from a workspace registry record
  // matched to this path (the record is itself an ownership proof, passed
  // through to deletePaseoWorktree). Disk-derived backings stay false:
  // they must prove ownership on disk.
  registryProven: boolean;
  mainRepoRoot: string | null;
  paseoWorktreesRoot: string | null;
}

interface ArchiveTarget {
  backing: BackingDirectory | null;
  teardownTargets: Array<{ workspaceId: string | null; cwd: string }>;
  setupWorkspaceIds: string[];
  workspaceIds: string[];
}

export async function resolveWorkspaceIdAtPath(
  dependencies: Pick<ArchiveDependencies, "findWorkspaceIdForCwd" | "listActiveWorkspaces">,
  targetPath: string,
): Promise<string | null> {
  const matchesTarget = createRealpathAwarePathMatcher(targetPath);
  const activeWorkspaces = await dependencies.listActiveWorkspaces();
  const exactMatches = activeWorkspaces.filter((workspace) => matchesTarget(workspace.cwd));
  const worktreeMatch = exactMatches.find((workspace) => workspace.kind === "worktree");
  if (worktreeMatch) {
    return worktreeMatch.workspaceId;
  }
  return dependencies.findWorkspaceIdForCwd(targetPath);
}

// Resolves the in-scope record set, tears each down
// (agents + terminals + record), then removes the backing directory iff it is
// Paseo-owned AND no active workspace still references it.
export async function archiveByScope(
  dependencies: ArchiveDependencies,
  request: ArchiveByScopeRequest,
): Promise<ArchiveResult> {
  // One of the two would silently win; refuse before anything is stopped or marked.
  if (request.assertEmpty && request.assertNoThreads) {
    throw new ArchiveChecksConflictError();
  }
  return runWithGitCommandPriority("high", () => archiveByScopeWithPriority(dependencies, request));
}

async function archiveByScopeWithPriority(
  dependencies: ArchiveDependencies,
  request: ArchiveByScopeRequest,
): Promise<ArchiveResult> {
  const target = await resolveArchiveTarget(dependencies, request.scope);
  const targetWorkspaceIds = target.workspaceIds;

  if (request.worktreeFiles === "require_safe") {
    const loss = await findTargetLoss(dependencies, target);
    if (loss) {
      throw new WorktreeLossError(loss);
    }
  }

  await stopWorkspaceSetups(dependencies, target.setupWorkspaceIds, request.requestId);

  if (targetWorkspaceIds.length > 0) {
    dependencies.markWorkspaceArchiving(targetWorkspaceIds, new Date().toISOString());
  }

  let removedDirectory = false;
  let directoryLeftBehind: ArchiveResult["directoryLeftBehind"];

  try {
    if (targetWorkspaceIds.length > 0) {
      await dependencies.emitWorkspaceUpdatesForWorkspaceIds(targetWorkspaceIds);
    }

    const { archivedAgents, archivedWorkspaceIds } =
      request.assertEmpty && targetWorkspaceIds.length > 0
        ? await archiveEmptyWorkspace(dependencies, request)
        : await archiveTargetRecords(
            dependencies,
            targetWorkspaceIds,
            request.requestId,
            request.scope.kind,
            request.assertNoThreads,
          );

    if (archivedWorkspaceIds.length > 0) {
      await cleanupArchivedWorkspacePreviews(dependencies, archivedWorkspaceIds, request.requestId);
    }

    if (target.backing?.mainRepoRoot) {
      try {
        await dependencies.workspaceGitService.getSnapshot(target.backing.mainRepoRoot, {
          force: true,
          reason: "archive-worktree",
        });
      } catch (error) {
        dependencies.sessionLogger?.warn(
          { err: error, cwd: target.backing.mainRepoRoot, requestId: request.requestId },
          "Failed to force-refresh workspace git snapshot after archiving",
        );
      }
    }

    if (target.backing !== null && request.worktreeFiles !== "keep") {
      const removal = await maybeRemoveDirectory(
        dependencies,
        request,
        target,
        archivedWorkspaceIds,
      );
      removedDirectory = removal.removedDirectory;
      directoryLeftBehind = removal.directoryLeftBehind;
    }

    return {
      archivedAgentIds: Array.from(archivedAgents),
      archivedWorkspaceIds,
      removedDirectory,
      ...(directoryLeftBehind ? { directoryLeftBehind } : {}),
    };
  } finally {
    if (targetWorkspaceIds.length > 0) {
      dependencies.clearWorkspaceArchiving(targetWorkspaceIds);
      await dependencies.emitWorkspaceUpdatesForWorkspaceIds(targetWorkspaceIds);
    }
  }
}

type ArchiveInspectionDependencies = Pick<
  ArchiveDependencies,
  "paseoHome" | "paseoWorktreesBaseRoot" | "getWorkspace" | "listActiveWorkspaces" | "sessionLogger"
>;

/** What archiving this workspace would delete for good, or null when nothing. Changes nothing. */
export async function inspectWorkspaceArchive(
  dependencies: ArchiveInspectionDependencies,
  workspaceId: string,
): Promise<WorktreeLoss | null> {
  const workspace = await dependencies.getWorkspace?.(workspaceId);
  if (!workspace) {
    throw new Error(`Workspace not found: ${workspaceId}`);
  }
  // A person is waiting for the answer.
  return runWithGitCommandPriority("high", async () =>
    findTargetLoss(dependencies, {
      backing: await resolveWorkspaceBackingDirectory(workspace, dependencies),
      workspaceIds: [workspaceId],
    }),
  );
}

// Null as well when the archive leaves the directory alone: it is not Vorteo's to delete, or
// another workspace keeps using it.
async function findTargetLoss(
  dependencies: ArchiveInspectionDependencies,
  target: Pick<ArchiveTarget, "backing" | "workspaceIds">,
): Promise<WorktreeLoss | null> {
  const { backing } = target;
  if (!backing?.isPaseoOwnedWorktree) {
    return null;
  }
  const remaining = (await dependencies.listActiveWorkspaces()).filter(
    (workspace) => !target.workspaceIds.includes(workspace.workspaceId),
  );
  if (!(await isDirectoryUnreferenced(remaining, backing.path, dependencies))) {
    return null;
  }
  return findBackingLoss(dependencies, backing);
}

function findBackingLoss(
  dependencies: Pick<ArchiveDependencies, "sessionLogger">,
  backing: BackingDirectory,
): Promise<WorktreeLoss | null> {
  return findWorktreeLoss({
    worktree: backing.path,
    mainCheckout: backing.mainRepoRoot,
    onError: (error) =>
      dependencies.sessionLogger?.debug(
        { err: error, targetPath: backing.path },
        "Worktree files could not all be checked",
      ),
  });
}

async function resolveWorkspaceArchiveTarget(
  dependencies: ArchiveDependencies,
  scope: Extract<ArchiveScope, { kind: "workspace" }>,
  activeWorkspaces: Awaited<ReturnType<ArchiveDependencies["listActiveWorkspaces"]>>,
): Promise<ArchiveTarget> {
  const workspaceId = scope.workspaceId;
  const record =
    (await dependencies.getWorkspace?.(workspaceId)) ??
    activeWorkspaces.find((workspace) => workspace.workspaceId === workspaceId);
  if (!record) {
    dependencies.sessionLogger?.warn(
      { workspaceId },
      "Workspace not found for archive-by-scope; skipping",
    );
    return { backing: null, teardownTargets: [], setupWorkspaceIds: [], workspaceIds: [] };
  }
  await dependencies.agentManager.assertWorkspaceArchiveAllowed?.(workspaceId);
  assertWorkspaceUnprotected(record);
  const isArchived = "archivedAt" in record && Boolean(record.archivedAt);
  const backing = await resolveWorkspaceBackingDirectory(record, dependencies);
  // A Factory member sharing the directory only matters when archive could delete it. A
  // local checkout is never removed, so its other workspaces stay archivable (Factory role
  // workspaces share the project's checkout). Removal still rechecks before teardown.
  if (backing.isPaseoOwnedWorktree) await assertBackingNotFactoryManaged(dependencies, backing);
  return {
    backing,
    teardownTargets: isArchived ? [] : [{ workspaceId, cwd: record.cwd }],
    setupWorkspaceIds: [workspaceId],
    workspaceIds: isArchived ? [] : [workspaceId],
  };
}

async function resolveArchiveTarget(
  dependencies: ArchiveDependencies,
  scope: ArchiveScope,
): Promise<ArchiveTarget> {
  const activeWorkspaces = await dependencies.listActiveWorkspaces();

  if (scope.kind === "workspace") {
    return resolveWorkspaceArchiveTarget(dependencies, scope, activeWorkspaces);
  }

  const backing = await resolveBackingDirectory(scope.targetPath, dependencies);
  const matchesBackingDirectory = createRealpathAwarePathMatcher(backing.path);
  const targetWorkspaces = (
    await Promise.all(
      activeWorkspaces.map(async (workspace) => {
        const backingDirectory = await resolveWorkspaceBackingDirectory(workspace, dependencies);
        return matchesBackingDirectory(backingDirectory.path) ? workspace : null;
      }),
    )
  ).filter((workspace): workspace is ActiveWorkspaceRef => workspace !== null);
  for (const workspace of targetWorkspaces) {
    await dependencies.agentManager.assertWorkspaceArchiveAllowed?.(workspace.workspaceId);
    assertWorkspaceUnprotected(workspace);
  }
  const recordedId = await dependencies.findWorkspaceIdForCwd(backing.path);
  const recorded = recordedId ? await dependencies.getWorkspace?.(recordedId) : null;
  const record =
    targetWorkspaces.find((workspace) => workspace.kind === "worktree") ??
    (recorded && matchesBackingDirectory(recorded.worktreeRoot ?? recorded.cwd)
      ? recorded
      : null) ??
    targetWorkspaces[0];
  const resolvedBacking = record
    ? await resolveWorkspaceBackingDirectory(record, dependencies)
    : backing;
  // Active Factory targets are checked above; retained siblings only guard deletion.
  if (resolvedBacking.isPaseoOwnedWorktree)
    await assertBackingNotFactoryManaged(dependencies, resolvedBacking);
  return {
    backing: resolvedBacking,
    teardownTargets:
      targetWorkspaces.length > 0
        ? targetWorkspaces.map((workspace) => ({
            workspaceId: workspace.workspaceId,
            cwd: workspace.cwd,
          }))
        : [{ workspaceId: null, cwd: scope.targetPath }],
    setupWorkspaceIds: targetWorkspaces.map((workspace) => workspace.workspaceId),
    workspaceIds: targetWorkspaces.map((workspace) => workspace.workspaceId),
  };
}

// Retained members are ownership holds, never ordinary archive targets.
async function assertBackingNotFactoryManaged(
  dependencies: ArchiveDependencies,
  backing: BackingDirectory,
): Promise<void> {
  const matchesBacking = createRealpathAwarePathMatcher(backing.path);
  for (const workspace of (await dependencies.listRetainedFactoryWorkspaces?.()) ?? []) {
    if (!activeFactoryMembership(workspace)) continue;
    const retainedBacking = await resolveWorkspaceBackingDirectory(workspace, dependencies);
    if (matchesBacking(retainedBacking.path)) assertWorkspaceUnprotected(workspace);
  }
}

export interface CleanupArchivedWorkspacePreviewsDependencies {
  agentManager: Pick<ArchiveDependencies["agentManager"], "previews">;
  cleanupWorkspacePreviews?: ArchiveDependencies["cleanupWorkspacePreviews"];
  previewBroker?: ArchiveDependencies["previewBroker"];
  sessionLogger?: Logger;
}

async function teardownBrokerReservationsForArchive(
  workspaceId: string,
  services: string[],
  supportsRetire: boolean,
  restarter: NonNullable<ReturnType<typeof previewBrokerRestarter>>,
  dependencies: CleanupArchivedWorkspacePreviewsDependencies,
  requestId: string,
): Promise<{ retiredServices: Set<string>; allRetired: boolean }> {
  const retiredServices = new Set<string>();
  if (!supportsRetire) {
    // Older broker consumers reject `retire`; stop running previews and preserve live URL metadata.
    for (const service of services) {
      if (restarter.inFlight(workspaceId, service)) continue;
      try {
        await restarter.submit(workspaceId, service, "stop", "workspace-archive");
      } catch (error) {
        dependencies.sessionLogger?.warn(
          { err: error, workspaceId, service, requestId },
          "Failed to stop preview during workspace archive on older broker; continuing",
        );
      }
    }
    return { retiredServices, allRetired: false };
  }
  let allRetired = true;
  for (const service of services) {
    if (restarter.inFlight(workspaceId, service)) {
      allRetired = false;
      continue;
    }
    try {
      const outcome = await restarter.submitAndWait(
        workspaceId,
        service,
        "retire",
        "workspace-archive",
      );
      if (outcome.status === "retired") {
        retiredServices.add(service);
      } else {
        allRetired = false;
        dependencies.sessionLogger?.warn(
          { workspaceId, service, outcome, requestId },
          "Preview broker reservation did not reach terminal retired state during archive; preserving live preview metadata",
        );
      }
    } catch (error) {
      allRetired = false;
      dependencies.sessionLogger?.warn(
        { err: error, workspaceId, service, requestId },
        "Failed to retire preview broker reservation during workspace archive; preserving live preview metadata",
      );
    }
  }
  return { retiredServices, allRetired };
}

/**
 * True only when `liveUrl` is demonstrably a standalone external URL rather than a Tailscale
 * preview broker reservation (`https://*.ts.net`) or an unknown/unparseable entry.
 * Used during archive cleanup whenever broker ownership or retirement cannot be confirmed.
 */
export function isDemonstrablyStandaloneLiveUrl(
  liveUrl: string | null | undefined,
  reservedOrigins?: ReadonlySet<string>,
): boolean {
  if (!liveUrl) return false;
  try {
    const parsed = new URL(liveUrl);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
    if (parsed.hostname.toLowerCase().endsWith(".ts.net")) return false;
    if (reservedOrigins?.has(parsed.origin)) return false;
    return true;
  } catch {
    return false;
  }
}

function liveUrlOrigin(liveUrl: string | null | undefined): string | null {
  if (!liveUrl) return null;
  try {
    const parsed = new URL(liveUrl);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    return parsed.origin;
  } catch {
    return null;
  }
}

async function removeArchivedWorkspaceLiveUrls(
  dependencies: CleanupArchivedWorkspacePreviewsDependencies,
  workspaceId: string,
  requestId: string,
  options: {
    removeAll: boolean;
    retiredOrigins?: ReadonlySet<string>;
    unretiredOrigins?: ReadonlySet<string>;
  },
): Promise<void> {
  try {
    await dependencies.agentManager.previews?.removeWorkspaceLiveUrls(
      workspaceId,
      options.removeAll
        ? undefined
        : {
            filter: (version) => {
              const origin = liveUrlOrigin(version.liveUrl);
              if (origin && options.retiredOrigins?.has(origin)) return true;
              return isDemonstrablyStandaloneLiveUrl(version.liveUrl, options.unretiredOrigins);
            },
          },
    );
  } catch (error) {
    dependencies.sessionLogger?.warn(
      { err: error, workspaceId, requestId },
      "Failed to remove live preview URLs during workspace archive; continuing",
    );
  }
}

function classifyOriginCoverage(
  workspaceOrigins: Map<string, string> | null,
  retiredServices: ReadonlySet<string>,
): {
  originInventoryComplete: boolean;
  hasUnretiredOrigin: boolean;
  retiredOrigins: Set<string>;
  unretiredOrigins: Set<string>;
} {
  const retiredOrigins = new Set<string>();
  const unretiredOrigins = new Set<string>();
  if (!workspaceOrigins) {
    return {
      originInventoryComplete: false,
      hasUnretiredOrigin: false,
      retiredOrigins,
      unretiredOrigins,
    };
  }
  let hasUnretiredOrigin = false;
  for (const [service, origin] of workspaceOrigins.entries()) {
    if (!retiredServices.has(service)) {
      hasUnretiredOrigin = true;
      unretiredOrigins.add(origin);
    }
  }
  for (const [service, origin] of workspaceOrigins.entries()) {
    if (retiredServices.has(service) && !unretiredOrigins.has(origin)) {
      retiredOrigins.add(origin);
    }
  }
  return {
    originInventoryComplete: true,
    hasUnretiredOrigin,
    retiredOrigins,
    unretiredOrigins,
  };
}

async function cleanupArchivedWorkspaceWithFreshBroker(
  dependencies: CleanupArchivedWorkspacePreviewsDependencies,
  workspaceId: string,
  brokerStatus: PreviewBrokerStatus,
  supportsRetire: boolean,
  restarter: NonNullable<ReturnType<typeof previewBrokerRestarter>>,
  readOrigins: (workspaceId: string) => Promise<Map<string, string> | null>,
  requestId: string,
): Promise<void> {
  const services = Array.from(brokerStatus.services.values())
    .filter((entry) => entry.workspaceId === workspaceId)
    .map((entry) => entry.service);
  const workspaceOrigins = await readOrigins(workspaceId).catch(() => null);

  const { retiredServices, allRetired } =
    services.length === 0
      ? { retiredServices: new Set<string>(), allRetired: true }
      : await teardownBrokerReservationsForArchive(
          workspaceId,
          services,
          supportsRetire,
          restarter,
          dependencies,
          requestId,
        );

  const coverage = classifyOriginCoverage(workspaceOrigins, retiredServices);
  // Unrestricted removal requires complete origin inventory, terminal retirement of every
  // broker status entry, and zero unretired entries remaining in the origin registry.
  const removeAll = coverage.originInventoryComplete && allRetired && !coverage.hasUnretiredOrigin;
  await removeArchivedWorkspaceLiveUrls(dependencies, workspaceId, requestId, {
    removeAll,
    retiredOrigins: coverage.retiredOrigins,
    unretiredOrigins: coverage.unretiredOrigins,
  });
}

async function resolveArchivePreviewBrokerContext(
  dependencies: CleanupArchivedWorkspacePreviewsDependencies,
): Promise<{
  restarter: ReturnType<typeof previewBrokerRestarter>;
  readOrigins: (workspaceId: string) => Promise<Map<string, string> | null>;
  brokerAvailable: boolean;
  brokerStatus: PreviewBrokerStatus | null;
  brokerFresh: boolean;
  supportsRetire: boolean;
}> {
  const broker = dependencies.previewBroker;
  const restarter = broker ? broker.restarter : previewBrokerRestarter();
  const readStatus = broker ? broker.readStatus : () => readPreviewBrokerStatus();
  const readOrigins = broker?.readWorkspaceOrigins ?? readWorkspacePreviewOriginsChecked;
  const nowSeconds = (broker?.nowSeconds ?? (() => Date.now() / 1000))();
  const brokerAvailable = restarter ? await restarter.available().catch(() => false) : false;
  const brokerStatus = await readStatus().catch(() => null);
  const brokerFresh = Boolean(
    brokerAvailable && brokerStatus && !previewBrokerIsStale(brokerStatus, nowSeconds),
  );
  // Archive reads the status as a complete inventory, so it keeps the stricter health rule.
  const supportsRetire =
    brokerFresh && previewBrokerRetireSupport(brokerStatus, nowSeconds) === "supported";
  return { restarter, readOrigins, brokerAvailable, brokerStatus, brokerFresh, supportsRetire };
}

export async function cleanupArchivedWorkspacePreviews(
  dependencies: CleanupArchivedWorkspacePreviewsDependencies,
  workspaceIds: string[],
  requestId: string,
): Promise<void> {
  if (dependencies.cleanupWorkspacePreviews) {
    const results = await Promise.allSettled(
      workspaceIds.map((workspaceId) => dependencies.cleanupWorkspacePreviews!(workspaceId)),
    );
    for (const [index, result] of results.entries()) {
      if (result?.status === "rejected") {
        dependencies.sessionLogger?.warn(
          { err: result.reason, workspaceId: workspaceIds[index], requestId },
          "Failed to clean up workspace previews during archive; continuing",
        );
      }
    }
    return;
  }
  const { restarter, readOrigins, brokerAvailable, brokerStatus, brokerFresh, supportsRetire } =
    await resolveArchivePreviewBrokerContext(dependencies);

  if (!brokerFresh || !restarter || !brokerStatus) {
    dependencies.sessionLogger?.warn(
      { workspaceIds, brokerAvailable, hasStatus: Boolean(brokerStatus), requestId },
      "Preview broker unavailable or stale during workspace archive; preserving broker-backed and unknown live preview metadata",
    );
    for (const workspaceId of workspaceIds) {
      await removeArchivedWorkspaceLiveUrls(dependencies, workspaceId, requestId, {
        removeAll: false,
      });
    }
    return;
  }

  for (const workspaceId of workspaceIds) {
    await cleanupArchivedWorkspaceWithFreshBroker(
      dependencies,
      workspaceId,
      brokerStatus,
      supportsRetire,
      restarter,
      readOrigins,
      requestId,
    );
  }
}

async function stopWorkspaceSetups(
  dependencies: ArchiveDependencies,
  workspaceIds: string[],
  requestId: string,
): Promise<void> {
  if (!dependencies.stopWorkspaceSetup) {
    return;
  }
  const results = await Promise.allSettled(
    workspaceIds.map((workspaceId) => dependencies.stopWorkspaceSetup!(workspaceId)),
  );
  for (const [index, result] of results.entries()) {
    if (result?.status === "rejected") {
      dependencies.sessionLogger?.warn(
        { err: result.reason, workspaceId: workspaceIds[index], requestId },
        "Failed to stop workspace setup during archive; continuing",
      );
    }
  }
}

async function resolveWorkspaceBackingDirectory(
  workspace: ActiveWorkspaceRef,
  dependencies: Pick<ArchiveDependencies, "paseoHome" | "paseoWorktreesBaseRoot">,
): Promise<BackingDirectory> {
  if (workspace.isPaseoOwnedWorktree === false) {
    return {
      path: resolve(workspace.worktreeRoot ?? workspace.cwd),
      isPaseoOwnedWorktree: false,
      expectsPaseoOwnership: false,
      registryProven: false,
      mainRepoRoot: workspace.mainRepoRoot ?? null,
      paseoWorktreesRoot: null,
    };
  }
  if (workspace.isPaseoOwnedWorktree && workspace.worktreeRoot && workspace.mainRepoRoot) {
    return {
      path: resolve(workspace.worktreeRoot),
      isPaseoOwnedWorktree: true,
      expectsPaseoOwnership: true,
      registryProven: true,
      mainRepoRoot: workspace.mainRepoRoot,
      paseoWorktreesRoot: null,
    };
  }
  if (workspace.kind !== "worktree") {
    return {
      path: resolve(workspace.cwd),
      isPaseoOwnedWorktree: false,
      expectsPaseoOwnership: false,
      registryProven: false,
      mainRepoRoot: workspace.mainRepoRoot ?? null,
      paseoWorktreesRoot: null,
    };
  }

  // COMPAT(archiveMissingWorkspacePlacement): worktree records created before v0.1.110
  // lack durable backing ownership; remove filesystem discovery after 2027-01-17.
  const backing = await resolveBackingDirectory(
    workspace.worktreeRoot ?? workspace.cwd,
    dependencies,
  );
  return { ...backing, mainRepoRoot: workspace.mainRepoRoot ?? backing.mainRepoRoot };
}

async function resolveBackingDirectory(
  cwd: string,
  dependencies: Pick<ArchiveDependencies, "paseoHome" | "paseoWorktreesBaseRoot">,
): Promise<BackingDirectory> {
  const options = {
    paseoHome: dependencies.paseoHome,
    worktreesRoot: dependencies.paseoWorktreesBaseRoot,
  };
  const ownership = await isPaseoOwnedWorktreeCwd(cwd, options);
  return {
    path: resolve(ownership.allowed && ownership.worktreePath ? ownership.worktreePath : cwd),
    isPaseoOwnedWorktree: ownership.allowed,
    expectsPaseoOwnership: true,
    registryProven: false,
    mainRepoRoot: ownership.repoRoot ?? null,
    paseoWorktreesRoot: ownership.worktreeRoot ?? null,
  };
}

async function archiveEmptyWorkspace(
  dependencies: ArchiveDependencies,
  request: ArchiveByScopeRequest,
): Promise<{ archivedAgents: Set<string>; archivedWorkspaceIds: string[] }> {
  if (request.scope.kind !== "workspace" || !request.assertEmpty) {
    throw new Error("An empty archive requires a single workspace");
  }
  const { assertEmpty } = request;
  const { workspaceId } = request.scope;
  const archiveOne = async () => {
    await assertEmpty();
    // A conditional archive never archives threads or stops terminals; holding the workspace lock
    // prevents concurrent creates, unarchives, or moves from joining between the check and archive.
    await dependencies.archiveWorkspaceRecord(workspaceId);
    return { archivedAgents: new Set<string>(), archivedWorkspaceIds: [workspaceId] };
  };
  return dependencies.workspaceLock
    ? dependencies.workspaceLock.withLock(workspaceId, archiveOne)
    : archiveOne();
}

async function archiveTargetRecords(
  dependencies: ArchiveDependencies,
  targetWorkspaceIds: string[],
  requestId: string,
  scopeKind: ArchiveScope["kind"],
  assertNoThreads?: ArchiveByScopeRequest["assertNoThreads"],
): Promise<{ archivedAgents: Set<string>; archivedWorkspaceIds: string[] }> {
  const archivedAgents = new Set<string>();
  const archivedWorkspaceIds: string[] = [];

  const results = await Promise.allSettled(
    targetWorkspaceIds.map(async (workspaceId) => {
      const archiveOne = async () => {
        await assertNoThreads?.(workspaceId);
        const agents = await archiveWorkspaceContents(dependencies, workspaceId);
        await dependencies.archiveWorkspaceRecord(workspaceId);
        return { workspaceId, agents };
      };
      return dependencies.workspaceLock
        ? dependencies.workspaceLock.withLock(workspaceId, archiveOne)
        : archiveOne();
    }),
  );

  let firstFailure: unknown = null;
  let hasFailure = false;
  for (const result of results) {
    if (result.status === "fulfilled") {
      archivedWorkspaceIds.push(result.value.workspaceId);
      for (const agentId of result.value.agents) {
        archivedAgents.add(agentId);
      }
    } else {
      if (!hasFailure) {
        firstFailure = result.reason;
        hasFailure = true;
      }
      dependencies.sessionLogger?.warn(
        { err: result.reason, requestId },
        "archiveByScope workspace teardown failed",
      );
    }
  }

  if (hasFailure && scopeKind === "workspace") {
    throw firstFailure;
  }

  return { archivedAgents, archivedWorkspaceIds };
}

async function maybeRemoveDirectory(
  dependencies: ArchiveDependencies,
  request: Pick<ArchiveByScopeRequest, "requestId" | "worktreeFiles">,
  target: ArchiveTarget,
  archivedWorkspaceIds: string[],
): Promise<{
  removedDirectory: boolean;
  directoryLeftBehind?: { path: string; reason: string };
}> {
  const backing = target.backing;
  if (!backing?.isPaseoOwnedWorktree) {
    // Missing ownership proof for a worktree-backed directory: the record
    // still archives, but the directory is left in place and surfaced.
    // Never delete an unproven directory.
    if (backing?.expectsPaseoOwnership) {
      const reason =
        "no ownership proof (not under the Paseo worktrees root, no paseo/worktree.json marker, no registry record)";
      dependencies.sessionLogger?.warn(
        { targetPath: backing.path, requestId: request.requestId },
        `Worktree directory left in place during archive: ${reason}`,
      );
      return {
        removedDirectory: false,
        directoryLeftBehind: { path: backing.path, reason },
      };
    }
    return { removedDirectory: false };
  }

  await assertBackingNotFactoryManaged(dependencies, backing);
  const archivedWorkspaceIdSet = new Set(archivedWorkspaceIds);
  const teardownTargets = target.teardownTargets.filter(
    (teardownTarget) =>
      teardownTarget.workspaceId === null || archivedWorkspaceIdSet.has(teardownTarget.workspaceId),
  );

  try {
    const allowedTeardownTargets = await filterAllowedTeardownTargets(
      dependencies,
      teardownTargets,
    );
    for (const teardownTarget of uniqueTeardownTargets(allowedTeardownTargets)) {
      await runWorktreeTeardownCommands({
        worktreePath: backing.path,
        teardownCwd: teardownTarget.cwd,
        repoRootPath: backing.mainRepoRoot ?? undefined,
      });
    }
  } catch (error) {
    if (error instanceof WorktreeTeardownError) {
      dependencies.sessionLogger?.warn(
        { err: error, targetPath: backing.path, requestId: request.requestId },
        "Worktree teardown failed during archive; workspace already archived",
      );
      return { removedDirectory: false };
    }
    throw error;
  }

  // The last check and the removal hold the archived workspaces' locks, so a restore either
  // lands first and keeps the folder, or waits until the folder is gone.
  const removeUnlessReferenced = () => removeUnreferencedDirectory(dependencies, request, backing);
  return dependencies.workspaceLock
    ? withWorkspaceLocks(dependencies.workspaceLock, archivedWorkspaceIds, removeUnlessReferenced)
    : removeUnlessReferenced();
}

async function removeUnreferencedDirectory(
  dependencies: ArchiveDependencies,
  request: Pick<ArchiveByScopeRequest, "requestId" | "worktreeFiles">,
  backing: BackingDirectory,
): Promise<Pick<ArchiveResult, "removedDirectory" | "directoryLeftBehind">> {
  await assertBackingNotFactoryManaged(dependencies, backing);
  // Every active workspace on this folder keeps it, one restored since the archive included.
  const remainingActive = await dependencies.listActiveWorkspaces();
  if (!(await isDirectoryUnreferenced(remainingActive, backing.path, dependencies))) {
    return { removedDirectory: false };
  }

  // After teardown, so a file it wrote counts too, and whatever the caller asked first.
  const loss =
    request.worktreeFiles === "discard" ? null : await findBackingLoss(dependencies, backing);
  if (loss) {
    dependencies.sessionLogger?.warn(
      { targetPath: backing.path, requestId: request.requestId },
      "Worktree directory left in place during archive: deleting it would lose files",
    );
    return {
      removedDirectory: false,
      directoryLeftBehind: { path: backing.path, reason: describeWorktreeLoss(loss) },
    };
  }

  try {
    await deletePaseoWorktree({
      cwd: backing.mainRepoRoot,
      worktreePath: backing.path,
      teardownCwds: [],
      worktreesRoot: backing.paseoWorktreesRoot ?? undefined,
      paseoHome: dependencies.paseoHome,
      worktreesBaseRoot: dependencies.paseoWorktreesBaseRoot,
      registryProven: backing.registryProven,
    });
    dependencies.workspaceGitService.invalidateWorktrees();
    dependencies.github.invalidate({ cwd: backing.path });
    return { removedDirectory: true };
  } catch (error) {
    dependencies.sessionLogger?.warn(
      { err: error, targetPath: backing.path, requestId: request.requestId },
      "Worktree disk removal failed during archive; workspace already archived",
    );
    return { removedDirectory: false };
  }
}

async function filterAllowedTeardownTargets(
  dependencies: ArchiveDependencies,
  targets: Array<{ workspaceId: string | null; cwd: string }>,
): Promise<Array<{ workspaceId: string | null; cwd: string }>> {
  const allowed: Array<{ workspaceId: string | null; cwd: string }> = [];
  const blockedCwds: string[] = [];
  for (const target of targets) {
    try {
      if (target.workspaceId)
        await dependencies.assertWorkspaceAutomationAllowed?.(target.workspaceId);
      allowed.push(target);
    } catch (error) {
      if (!(error instanceof WorkspaceAutomationBlockedError)) throw error;
      blockedCwds.push(target.cwd);
    }
  }
  return allowed.filter(
    (target) => !blockedCwds.some((cwd) => createRealpathAwarePathMatcher(cwd)(target.cwd)),
  );
}

function uniqueTeardownTargets<T extends { cwd: string }>(targets: T[]): T[] {
  const unique: T[] = [];
  for (const candidate of targets) {
    if (!unique.some((existing) => createRealpathAwarePathMatcher(existing.cwd)(candidate.cwd))) {
      unique.push(candidate);
    }
  }
  return unique;
}

export type ArchiveWorkspaceContentsDependencies = Pick<
  ArchiveDependencies,
  "agentManager" | "agentStorage" | "killTerminalsForWorkspace" | "sessionLogger"
>;

async function verifyNoRemainingWorkspaceAgents(
  dependencies: ArchiveWorkspaceContentsDependencies,
  workspaceId: string,
): Promise<void> {
  let remainingStored: StoredAgentRecord[];
  try {
    remainingStored = await dependencies.agentStorage.listByWorkspace(workspaceId);
  } catch (error) {
    throw new WorkspaceArchiveFailedError(
      workspaceId,
      `Failed to verify archived agents for workspace ${workspaceId}`,
      [],
      error,
    );
  }
  const remainingLiveIds = dependencies.agentManager
    .listAgents()
    .filter((agent) => agent.workspaceId === workspaceId && !agent.internal)
    .map((agent) => agent.id);
  const remainingStoredIds = remainingStored
    .filter((record) => !record.archivedAt && !record.internal)
    .map((record) => record.id);
  const remainingUnarchivedIds = [...new Set([...remainingLiveIds, ...remainingStoredIds])];
  if (remainingUnarchivedIds.length > 0) {
    throw new WorkspaceArchiveFailedError(
      workspaceId,
      `Unarchived agent(s) remained in workspace ${workspaceId} after archive: ${remainingUnarchivedIds.join(", ")}`,
      remainingUnarchivedIds,
    );
  }
}

// Tears down everything OWNED by a single workspace record: its live agents,
// its persisted-but-not-running agent snapshots, and its terminals. Scoped by
// workspaceId so a sibling workspace sharing the same directory is untouched.
// Fails closed if listing or archiving any owned agent fails so callers never
// seal workspace.archivedAt while unarchived agents remain.
export async function archiveWorkspaceContents(
  dependencies: ArchiveWorkspaceContentsDependencies,
  workspaceId: string,
): Promise<Set<string>> {
  const archivedAgents = new Set<string>();

  const liveAgents = dependencies.agentManager
    .listAgents({ includeInternal: true })
    .filter((agent) => agent.workspaceId === workspaceId);
  for (const agent of liveAgents) {
    archivedAgents.add(agent.id);
  }

  let storedRecords: StoredAgentRecord[];
  try {
    storedRecords = await dependencies.agentStorage.listByWorkspace(workspaceId);
  } catch (error) {
    throw new WorkspaceArchiveFailedError(
      workspaceId,
      `Failed to list stored agents for workspace ${workspaceId} during archive`,
      [],
      error,
    );
  }
  for (const record of storedRecords) {
    archivedAgents.add(record.id);
  }

  const archivedAt = new Date().toISOString();
  const agentIdsToArchive = [
    ...new Set([
      ...liveAgents.map((agent) => agent.id),
      ...storedRecords.filter((record) => !record.archivedAt).map((record) => record.id),
    ]),
  ];
  const archiveOne = (agentId: string) => {
    if (dependencies.agentManager.archiveAgentForWorkspaceTeardown) {
      return dependencies.agentManager.archiveAgentForWorkspaceTeardown(agentId, archivedAt);
    }
    return dependencies.agentManager.getAgent(agentId)
      ? dependencies.agentManager.archiveAgent(agentId)
      : dependencies.agentManager.archiveSnapshot(agentId, archivedAt);
  };
  const agentResults = await Promise.allSettled(agentIdsToArchive.map(archiveOne));

  const failedAgentIds: string[] = [];
  let firstFailure: unknown;
  for (const [index, result] of agentResults.entries()) {
    if (result.status === "rejected") {
      const failedId = agentIdsToArchive[index]!;
      failedAgentIds.push(failedId);
      if (firstFailure === undefined) firstFailure = result.reason;
      dependencies.sessionLogger?.warn(
        { err: result.reason, workspaceId, agentId: failedId },
        "Failed to archive agent during workspace archive",
      );
    }
  }
  if (failedAgentIds.length > 0) {
    throw new WorkspaceArchiveFailedError(
      workspaceId,
      `Failed to archive ${failedAgentIds.length} agent(s) in workspace ${workspaceId}: ${failedAgentIds.join(", ")}`,
      failedAgentIds,
      firstFailure,
    );
  }

  // Post-check: verify zero live or stored unarchived public agents remain before sealing.
  await verifyNoRemainingWorkspaceAgents(dependencies, workspaceId);

  try {
    await dependencies.killTerminalsForWorkspace(workspaceId);
  } catch (error) {
    dependencies.sessionLogger?.warn(
      { err: error, workspaceId },
      "Failed to kill workspace terminals during archive; agents already archived",
    );
  }

  return archivedAgents;
}

// True when, after archiving
// the in-scope records, no active workspace still points at targetDir. Derived
// from records each call — no stored counter.
async function isDirectoryUnreferenced(
  activeWorkspaces: ActiveWorkspaceRef[],
  targetDir: string,
  dependencies: Pick<ArchiveDependencies, "paseoHome" | "paseoWorktreesBaseRoot">,
): Promise<boolean> {
  const target = resolve(targetDir);
  const matchesTarget = createRealpathAwarePathMatcher(target);
  for (const workspace of activeWorkspaces) {
    const backingDirectory = await resolveWorkspaceBackingDirectory(workspace, dependencies);
    if (matchesTarget(backingDirectory.path)) return false;
  }
  return true;
}

export interface WorkspaceContents {
  agentIds: string[];
  terminalIds: string[];
}

/** The threads and terminals a workspace owns now: what archiving it would archive and stop. */
export async function listWorkspaceContents(
  dependencies: Pick<ArchiveDependencies, "agentManager" | "agentStorage"> &
    Pick<KillTerminalsForWorkspaceDependencies, "terminalManager">,
  workspaceId: string,
): Promise<WorkspaceContents> {
  const { terminalManager } = dependencies;
  const live = dependencies.agentManager
    .listAgents({ includeInternal: true })
    .filter((agent) => agent.workspaceId === workspaceId);
  const stored = (await dependencies.agentStorage.listByWorkspace(workspaceId)).filter(
    (record) => !record.archivedAt,
  );
  const terminals = terminalManager
    ? await Promise.all(
        terminalManager
          .listDirectories()
          .map((cwd) => terminalManager.getTerminals(cwd, { workspaceId })),
      )
    : [];
  return {
    agentIds: [...new Set([...live, ...stored].map((thread) => thread.id))],
    terminalIds: terminals
      .flat()
      .filter((terminal) => terminal.workspaceId === workspaceId)
      .map((terminal) => terminal.id),
  };
}

export async function killTerminalsForWorkspace(
  dependencies: KillTerminalsForWorkspaceDependencies,
  workspaceId: string,
): Promise<void> {
  const terminalManager = dependencies.terminalManager;
  if (!terminalManager) {
    return;
  }

  const terminalIds: string[] = [];
  const terminalLists = await Promise.all(
    terminalManager.listDirectories().map(async (terminalCwd) => {
      try {
        return await terminalManager.getTerminals(terminalCwd, { workspaceId });
      } catch (error) {
        dependencies.sessionLogger.warn(
          { err: error, cwd: terminalCwd },
          "Failed to enumerate workspace terminals during archive",
        );
        return [];
      }
    }),
  );
  for (const terminals of terminalLists) {
    for (const terminal of terminals) {
      if (terminal.workspaceId === workspaceId) {
        terminalIds.push(terminal.id);
      }
    }
  }

  if (terminalIds.length === 0) {
    return;
  }

  await Promise.allSettled(
    terminalIds.map(async (terminalId) => {
      try {
        dependencies.detachTerminalStream?.(terminalId, { emitExit: true });
        await terminalManager.killTerminalAndWait(terminalId, {
          gracefulTimeoutMs: 2000,
          forceTimeoutMs: 1500,
        });
      } catch (error) {
        dependencies.sessionLogger.warn(
          { err: error, terminalId },
          "Terminal kill escalation failed during archive; proceeding anyway",
        );
      }
    }),
  );
}

// Archiving the last workspace of a project leaves the project record active.
// The user removes the project explicitly, so we never archive the parent here.
export async function archivePersistedWorkspaceRecord(input: {
  workspaceId: string;
  workspaceRegistry: Pick<WorkspaceRegistry, "get" | "archive">;
  archivedAt?: string;
  context?: WorkspaceArchiveContext;
}): Promise<PersistedWorkspaceRecord | null> {
  const existingWorkspace = await input.workspaceRegistry.get(input.workspaceId);
  if (!existingWorkspace) {
    return null;
  }

  if (existingWorkspace.archivedAt) {
    return existingWorkspace;
  }

  const archivedAt = input.archivedAt ?? new Date().toISOString();
  await input.workspaceRegistry.archive(input.workspaceId, archivedAt, input.context);

  return existingWorkspace;
}
