import { realpath } from "node:fs/promises";
import { basename, dirname, join, resolve, sep } from "node:path";
import type { Logger } from "pino";

import type { StoredAgentRecord } from "../agent/agent-storage.js";
import type { AutoArchiveArchiveOptions } from "../auto-archive-on-merge/archive-if-safe.js";
import {
  archiveByScope,
  type ActiveWorkspaceRef,
  killTerminalsForWorkspace,
  WorkspaceNotEmptyError,
} from "../workspace-archive-service.js";
import type { WorkspaceGitRuntimeSnapshot } from "../workspace-git-service.js";
import { isPaseoOwnedWorktreeCwd } from "../../utils/worktree.js";
import { findWorktreeLoss, type WorktreeLoss } from "../worktree-loss.js";

// When the last unarchived thread working inside a Vorteo-made worktree is
// archived, the worktree's changes are committed and pushed, and no ignored
// file would be lost, archive the worktree's record through the existing
// archive path. Every check refuses by default: anything unknown, unreadable
// or unexpected keeps the worktree.

export type KeptReason =
  | "feature-off"
  | "not-found"
  | "not-worktree"
  | "protected"
  | "factory"
  | "not-vorteo-made"
  | "thread-inside"
  | "git-unreadable"
  | "dirty"
  | "not-pushed"
  | "ignored-files"
  | "archive-failed"
  | "check-failed"
  | "no-lock"
  | "already-running";

export type ReleaseOutcome = { kind: "released" } | { kind: "kept"; reason: KeptReason };

export interface ReleaseOptions extends AutoArchiveArchiveOptions {
  threadFoldersEnabled?: () => boolean;
  // The same gate and setup stop every other teardown passes, so an untrusted checkout's
  // teardown commands never run and setup scripts stop before the folder goes.
  assertWorkspaceAutomationAllowed: (workspaceId: string) => Promise<void>;
  stopWorkspaceSetup: (workspaceId: string) => Promise<void>;
}

export interface ReleaseDependencies {
  archiveByScope: typeof archiveByScope;
  isPaseoOwnedWorktreeCwd: typeof isPaseoOwnedWorktreeCwd;
  killTerminalsForWorkspace: typeof killTerminalsForWorkspace;
  realpath: (path: string) => Promise<string>;
  findWorktreeLoss: typeof findWorktreeLoss;
}

const defaultDependencies: ReleaseDependencies = {
  archiveByScope,
  isPaseoOwnedWorktreeCwd,
  killTerminalsForWorkspace,
  realpath: (path) => realpath(path),
  findWorktreeLoss,
};

const REQUEST_ID = "last-thread-archived";

export function isSameOrInside(child: string, parent: string): boolean {
  const resolvedChild = resolve(child);
  const resolvedParent = resolve(parent);
  const prefix = resolvedParent.endsWith(sep) ? resolvedParent : resolvedParent + sep;
  return resolvedChild === resolvedParent || resolvedChild.startsWith(prefix);
}

export function worksInside(
  record: Pick<StoredAgentRecord, "cwd" | "workspaceId" | "archivedAt" | "internal">,
  worktree: { workspaceId: string; cwd: string },
): boolean {
  if (record.archivedAt || record.internal === true) {
    return false;
  }
  if (record.workspaceId !== undefined && record.workspaceId === worktree.workspaceId) {
    return true;
  }
  return isSameOrInside(record.cwd, worktree.cwd);
}

export type WorktreeRecordCheck =
  | { kind: "ok"; workspace: ActiveWorkspaceRef }
  | { kind: "kept"; reason: "not-found" | "not-worktree" | "protected" | "factory" };

// The record checks the release and the merged pull request rule share: an active worktree
// record that is not protected and not held by a Factory.
export async function checkWorktreeRecord(
  options: Pick<
    AutoArchiveArchiveOptions,
    "listActiveWorkspaces" | "listRetainedFactoryWorkspaces"
  >,
  workspaceId: string,
): Promise<WorktreeRecordCheck> {
  const workspace = (await options.listActiveWorkspaces()).find(
    (candidate) => candidate.workspaceId === workspaceId,
  );
  if (!workspace) {
    return { kind: "kept", reason: "not-found" };
  }
  if (workspace.kind !== "worktree") {
    return { kind: "kept", reason: "not-worktree" };
  }
  if (workspace.protected === true) {
    return { kind: "kept", reason: "protected" };
  }
  if (options.listRetainedFactoryWorkspaces) {
    const retained = await options.listRetainedFactoryWorkspaces();
    if (
      retained.some(
        (candidate) =>
          candidate.workspaceId === workspaceId ||
          candidate.cwd === workspace.cwd ||
          resolve(candidate.worktreeRoot ?? candidate.cwd) ===
            resolve(workspace.worktreeRoot ?? workspace.cwd),
      )
    ) {
      return { kind: "kept", reason: "factory" };
    }
  }
  return { kind: "ok", workspace };
}

// The release's own test: by record, by path, then by real path, so a folder reached through a
// symbolic link counts. A path that cannot be resolved counts as inside, which keeps the worktree.
async function threadsInside(
  options: Pick<ReleaseOptions, "agentStorage" | "agentManager">,
  workspace: { workspaceId: string; cwd: string },
  realpathOf: ReleaseDependencies["realpath"],
): Promise<string[]> {
  // Stored threads, and live ones storage may not list yet.
  const records: ThreadPlace[] = [
    ...(await options.agentStorage.list()),
    ...options.agentManager.listAgents().map((agent) => ({
      id: agent.id,
      cwd: agent.cwd,
      workspaceId: agent.workspaceId,
      archivedAt: null,
      internal: agent.internal,
    })),
  ];
  let realWorktree: string | null;
  try {
    realWorktree = await realpathOf(workspace.cwd);
  } catch {
    realWorktree = null;
  }
  const inside = new Set<string>();
  for (const record of records) {
    if (await worksInsideByRealPath(record, workspace, realWorktree, realpathOf)) {
      inside.add(record.id);
    }
  }
  return [...inside];
}

type ThreadPlace = Pick<
  StoredAgentRecord,
  "id" | "cwd" | "workspaceId" | "archivedAt" | "internal"
>;

async function worksInsideByRealPath(
  record: ThreadPlace,
  workspace: { workspaceId: string; cwd: string },
  realWorktree: string | null,
  realpathOf: ReleaseDependencies["realpath"],
): Promise<boolean> {
  if (record.archivedAt || record.internal === true) {
    return false;
  }
  if (worksInside(record, workspace) || realWorktree === null) {
    return true;
  }
  const realCwd = await realPathOfDeepestExisting(record.cwd, realpathOf);
  return realCwd === null || isSameOrInside(realCwd, realWorktree);
}

// A folder that no longer exists cannot be a link, but a folder above it can: resolve the
// deepest folder that still exists and append the rest. Null when that fails too, or on any
// error other than "not found"; the caller then counts the thread as inside.
export async function realPathOfDeepestExisting(
  path: string,
  realpathOf: ReleaseDependencies["realpath"],
): Promise<string | null> {
  let current = resolve(path);
  const missing: string[] = [];
  for (;;) {
    try {
      return join(await realpathOf(current), ...missing.toReversed());
    } catch (error) {
      const parent = dirname(current);
      if (!isNotFound(error) || parent === current) {
        return null;
      }
      missing.push(basename(current));
      current = parent;
    }
  }
}

function isNotFound(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "ENOENT";
}

function kept(reason: KeptReason, context: { workspaceId: string; log: Logger }): ReleaseOutcome {
  if (reason !== "feature-off" && reason !== "not-worktree") {
    context.log.debug({ workspaceId: context.workspaceId, reason }, "Worktree kept");
  }
  return { kind: "kept", reason };
}

export async function releaseWorktreeIfUnused(input: {
  workspaceId: string;
  options: ReleaseOptions;
  log: Logger;
  deps?: ReleaseDependencies;
}): Promise<ReleaseOutcome> {
  const { workspaceId, options, log } = input;
  // One release per record at a time; an overlapping one would archive a record restored meanwhile.
  const running = releasesInFlight.get(options.agentStorage) ?? new Map<string, ReleaseRun>();
  releasesInFlight.set(options.agentStorage, running);
  const current = running.get(workspaceId);
  if (current) {
    // Remembered: the running release checks once more if it ends with a thread inside.
    current.askedAgain = true;
    return kept("already-running", { workspaceId, log });
  }
  const run: ReleaseRun = { askedAgain: false };
  running.set(workspaceId, run);
  try {
    let outcome = await checkOnce(input);
    // Never after a release that archived the record, so a record restored meanwhile stays.
    while (run.askedAgain && outcome.kind === "kept" && outcome.reason === "thread-inside") {
      run.askedAgain = false;
      outcome = await checkOnce(input);
    }
    return outcome;
  } finally {
    running.delete(workspaceId);
  }
}

async function checkOnce(input: {
  workspaceId: string;
  options: ReleaseOptions;
  log: Logger;
  deps?: ReleaseDependencies;
}): Promise<ReleaseOutcome> {
  try {
    return await checkAndRelease(input);
  } catch (error) {
    input.log.warn(
      { err: error, workspaceId: input.workspaceId },
      "Worktree kept: a check after the last thread failed",
    );
    return kept("check-failed", { workspaceId: input.workspaceId, log: input.log });
  }
}

interface ReleaseRun {
  askedAgain: boolean;
}

// Keyed by the daemon's storage object, as the thread-archived listener is.
const releasesInFlight = new WeakMap<object, Map<string, ReleaseRun>>();

async function checkAndRelease(input: {
  workspaceId: string;
  options: ReleaseOptions;
  log: Logger;
  deps?: ReleaseDependencies;
}): Promise<ReleaseOutcome> {
  const { workspaceId, options, log } = input;
  const deps = input.deps ?? defaultDependencies;
  const context = { workspaceId, log };

  if (options.threadFoldersEnabled?.() !== true) {
    return kept("feature-off", context);
  }
  // The last "no thread inside" check runs under the record's lifecycle lock; refuse without one.
  if (!options.workspaceLock) {
    return kept("no-lock", context);
  }

  const recordCheck = await checkWorktreeRecord(options, workspaceId);
  if (recordCheck.kind === "kept") {
    return kept(recordCheck.reason, context);
  }
  const { workspace } = recordCheck;

  const ownership = await deps.isPaseoOwnedWorktreeCwd(workspace.cwd, {
    paseoHome: options.paseoHome,
    worktreesRoot: options.paseoWorktreesBaseRoot,
  });
  if (ownership.allowed !== true) {
    return kept("not-vorteo-made", context);
  }
  // Judge "inside" against the folder archiveByScope removes, not a subfolder record's cwd.
  const worktree = {
    workspaceId,
    cwd: workspace.worktreeRoot ?? ownership.worktreePath ?? workspace.cwd,
  };

  if ((await threadsInside(options, worktree, deps.realpath)).length > 0) {
    return kept("thread-inside", context);
  }

  let snapshot: WorkspaceGitRuntimeSnapshot | null | undefined;
  try {
    snapshot = await options.workspaceGitService.getSnapshot(workspace.cwd, {
      force: true,
      afterInFlight: true,
      reason: REQUEST_ID,
    });
  } catch {
    return kept("git-unreadable", context);
  }
  if (!snapshot) {
    return kept("git-unreadable", context);
  }
  if (snapshot.git.isDirty !== false) {
    return kept("dirty", context);
  }
  if (snapshot.git.aheadOfOrigin !== 0) {
    return kept("not-pushed", context);
  }
  // The error may name a file, so it stays at debug level.
  const loss = await deps.findWorktreeLoss({
    worktree: worktree.cwd,
    mainCheckout: snapshot.git.mainRepoRoot,
    onError: (error) =>
      log.debug({ err: error, workspaceId }, "Worktree files could not all be checked"),
  });
  if (loss) {
    return kept(keptReasonForLoss(loss), context);
  }

  // A thread may have started, or the rule been turned off, while git and the files
  // were read.
  if ((await threadsInside(options, worktree, deps.realpath)).length > 0) {
    return kept("thread-inside", context);
  }
  if (options.threadFoldersEnabled?.() !== true) {
    return kept("feature-off", context);
  }

  return archiveWorktree({ workspace, worktree, options, log, deps });
}

function keptReasonForLoss(loss: WorktreeLoss): KeptReason {
  if (loss.changedFiles.length > 0) {
    return "dirty";
  }
  return loss.detachedCommits > 0 ? "not-pushed" : "ignored-files";
}

async function archiveWorktree(input: {
  workspace: ActiveWorkspaceRef;
  worktree: { workspaceId: string; cwd: string };
  options: ReleaseOptions;
  log: Logger;
  deps: ReleaseDependencies;
}): Promise<ReleaseOutcome> {
  const { workspace, worktree, options, log, deps } = input;
  const { workspaceId, cwd } = workspace;
  let archivedWorkspaceIds: readonly string[];
  try {
    ({ archivedWorkspaceIds } = await deps.archiveByScope(
      {
        paseoHome: options.paseoHome,
        paseoWorktreesBaseRoot: options.paseoWorktreesBaseRoot,
        github: options.github,
        workspaceGitService: options.workspaceGitService,
        agentManager: options.agentManager,
        agentStorage: options.agentStorage,
        findWorkspaceIdForCwd: options.findWorkspaceIdForCwd,
        listActiveWorkspaces: options.listActiveWorkspaces,
        listRetainedFactoryWorkspaces: options.listRetainedFactoryWorkspaces,
        archiveWorkspaceRecord: (workspaceIdToArchive) =>
          options.archiveWorkspaceRecord(workspaceIdToArchive),
        emitWorkspaceUpdatesForWorkspaceIds: options.emitWorkspaceUpdatesForWorkspaceIds,
        markWorkspaceArchiving: options.markWorkspaceArchiving,
        clearWorkspaceArchiving: options.clearWorkspaceArchiving,
        killTerminalsForWorkspace: (workspaceIdToKill) =>
          deps.killTerminalsForWorkspace(
            {
              terminalManager: options.terminalManager,
              sessionLogger: log,
            },
            workspaceIdToKill,
          ),
        assertWorkspaceAutomationAllowed: options.assertWorkspaceAutomationAllowed,
        stopWorkspaceSetup: options.stopWorkspaceSetup,
        workspaceLock: options.workspaceLock,
        sessionLogger: log,
      },
      {
        scope: { kind: "workspace", workspaceId },
        requestId: REQUEST_ID,
        // Runs under the record's lifecycle lock, immediately before teardown.
        assertNoThreads: async () => {
          const inside = await threadsInside(options, worktree, deps.realpath);
          if (inside.length > 0) {
            throw new WorkspaceNotEmptyError(workspaceId, inside);
          }
        },
      },
    ));
  } catch (error) {
    if (error instanceof WorkspaceNotEmptyError) {
      return kept("thread-inside", { workspaceId, log });
    }
    log.warn({ err: error, workspaceId, cwd }, "Worktree kept: archive after last thread failed");
    return kept("archive-failed", { workspaceId, log });
  }
  // An archive that found no active record (archived meanwhile) archived nothing.
  if (!archivedWorkspaceIds.includes(workspaceId)) {
    return kept("not-found", { workspaceId, log });
  }
  log.info({ workspaceId, cwd }, "Archived worktree after its last thread was archived");
  return { kind: "released" };
}
