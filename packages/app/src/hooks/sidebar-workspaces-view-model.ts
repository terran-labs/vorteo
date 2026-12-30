import { deriveEffectiveWorkspaceStatus, reportsFinishedTerminals } from "@/workspace-status";
import equal from "fast-deep-equal";
import type { PrHint } from "@/git/pr-hint";
import { selectPrHintFromStatus } from "@/git/pr-hint";
import { type HostProjectListItem } from "@/projects/host-project-model";
import type { PendingCreateAttempt } from "@/stores/create-flow-store";
import { getAgentPresentationIndex } from "@/subagents/policies";
import type { Agent, SessionState, WorkspaceDescriptor } from "@/stores/session-store";
import type {
  WorkspaceStructureHostPlacement,
  WorkspaceStructureProject,
} from "@/projects/workspace-structure";
import { projectDisplayNameFromProjectId } from "@/utils/project-display-name";
import {
  aggregateSidebarStateBuckets,
  aggregateSidebarStatusKeyStates,
  resolveWorkspaceStatusState,
  type SidebarStatusKeyState,
} from "@/utils/sidebar-agent-state";
import { threadRowBuilder } from "@/utils/workspace-agent-activity";
import { workspaceReviewTasks } from "@/task-checklist/review-wait";
import { shortenPath } from "@/utils/shorten-path";
import type {
  WorkspaceAgentActivity,
  WorkspaceFactoryIssue,
} from "@/utils/workspace-agent-activity";
import {
  normalizeWorkspaceOpaqueId,
  resolveWorkspaceMapKeyByIdentity,
} from "@/utils/workspace-identity";

const EMPTY_PROJECTS: SidebarProjectEntry[] = [];

export type SidebarStateBucket = WorkspaceDescriptor["status"];

export interface SidebarWorkspacePlacement {
  workspaceKey: string;
  serverId: string;
  workspaceId: string;
  managedWorkspaceIds?: readonly string[];
  projectViewKey: string;
  projectName: string;
  projectRootPath?: string;
  workspaceDirectory?: string;
  projectKind: WorkspaceStructureProject["projectKind"];
  workspaceKind: WorkspaceDescriptor["workspaceKind"];
  background?: boolean;
  name: string;
}

export interface SidebarStatusWorkspacePlacement extends SidebarWorkspacePlacement {
  statusBucket: SidebarStateBucket;
  statusEnteredAt: Date | null;
  /** An idle workspace whose root thread waits on a usage limit, as the Host reports it. */
  usageLimitHeld?: boolean;
}

export interface SidebarWorkspaceEntry extends SidebarStatusWorkspacePlacement {
  projectId?: string;
  workspaceDirectory: string;
  workspaceDirectoryLabel: string;
  // Raw user-set title (null when the name is derived from branch/directory).
  // Prefills the rename input and signals whether a reset is available.
  title: string | null;
  pinnedAt?: string | null;
  factoryMembership?: WorkspaceDescriptor["factoryMembership"];
  /** Set when every agent in the workspace works one Factory issue; it then lists under Factory. */
  factoryIssue?: WorkspaceFactoryIssue;
  projectSystem?: WorkspaceDescriptor["projectSystem"];
  systemMembership?: WorkspaceDescriptor["systemMembership"];
  protected?: boolean;
  labels?: string[];
  // Checkout branch (null when not a git checkout or detached HEAD).
  currentBranch: string | null;
  archivingAt: string | null;
  diffStat: { additions: number; deletions: number } | null;
  prHint: PrHint | null;
  archiveHasUncommittedChanges: boolean | null;
  archiveUnpushedCommitCount: number | null;
  scripts: WorkspaceDescriptor["scripts"];
  hasRunningScripts: boolean;
}

export interface SidebarProjectEntry {
  viewKey: string;
  projectName: string;
  projectKind: WorkspaceStructureProject["projectKind"];
  iconWorkingDir: string;
  hosts: WorkspaceStructureHostPlacement[];
  workspaces: SidebarWorkspacePlacement[];
}

export interface SidebarWorkspacePlacementModel {
  workspaces: SidebarWorkspacePlacement[];
  projects: SidebarProjectEntry[];
  projectNamesByViewKey: Map<string, string>;
}

export interface SidebarWorkspaceSession {
  serverId: string;
  workspaces: Map<string, WorkspaceDescriptor>;
  workspaceAgentActivity: Map<string, WorkspaceAgentActivity>;
  /** This list asked for it and the Host allows it (`deriveEffectiveWorkspaceStatus`). */
  startedThreadsReadDone?: boolean;
}

interface SidebarWorkspaceSessionSource {
  serverInfo?: SessionState["serverInfo"];
  workspaces: Map<string, WorkspaceDescriptor>;
  workspaceAgentActivity: Map<string, WorkspaceAgentActivity>;
}

export function selectSidebarWorkspaceSessions(
  sessions: Record<string, SidebarWorkspaceSessionSource | undefined>,
  serverIds: readonly string[],
  startedThreadsReadDone = false,
): SidebarWorkspaceSession[] {
  const selected: SidebarWorkspaceSession[] = [];
  for (const serverId of serverIds) {
    const session = sessions[serverId];
    if (!session) {
      continue;
    }
    selected.push({
      serverId,
      workspaces: session.workspaces,
      workspaceAgentActivity: session.workspaceAgentActivity,
      ...(startedThreadsReadDone && reportsFinishedTerminals(session)
        ? { startedThreadsReadDone: true }
        : {}),
    });
  }
  return selected;
}

export function areSidebarWorkspaceSessionsEqual(
  left: readonly SidebarWorkspaceSession[],
  right: readonly SidebarWorkspaceSession[],
): boolean {
  if (left.length !== right.length) {
    return false;
  }
  for (let index = 0; index < left.length; index += 1) {
    const leftSession = left[index];
    const rightSession = right[index];
    if (
      !leftSession ||
      !rightSession ||
      leftSession.serverId !== rightSession.serverId ||
      leftSession.workspaces !== rightSession.workspaces ||
      leftSession.workspaceAgentActivity !== rightSession.workspaceAgentActivity ||
      leftSession.startedThreadsReadDone !== rightSession.startedThreadsReadDone
    ) {
      return false;
    }
  }
  return true;
}

export function projectNameForWorkspace(workspace: WorkspaceDescriptor): string {
  return (
    workspace.projectMembership?.name ??
    workspace.projectCustomName ??
    workspace.projectDisplayName ??
    projectDisplayNameFromProjectId(workspace.projectId)
  );
}

function normalizeCurrentBranch(currentBranch: string | null | undefined): string | null {
  if (!currentBranch) {
    return null;
  }
  const trimmed = currentBranch.trim();
  return trimmed.length === 0 || trimmed === "HEAD" ? null : trimmed;
}

/** COMPAT(workspaceQuotaHold): only an idle workspace shows the held clock the Host reports. */
function usageLimitHeldField(
  status: SidebarStateBucket,
  workspace: WorkspaceDescriptor,
): { usageLimitHeld?: true } {
  return status === "done" && workspace.quotaHold ? { usageLimitHeld: true } : {};
}

export function createSidebarWorkspaceEntry(input: {
  serverId: string;
  workspace: WorkspaceDescriptor;
  projectViewKey?: string;
  pendingCreateAttempts?: Record<string, PendingCreateAttempt>;
  mergePending?: boolean;
  workspaceAgentActivity?: ReadonlyMap<string, WorkspaceAgentActivity>;
  /** See `deriveEffectiveWorkspaceStatus`. */
  startedThreadsReadDone?: boolean;
}): SidebarWorkspaceEntry {
  const projectViewKey = input.projectViewKey ?? input.workspace.projectId;
  const factoryIssue = input.workspaceAgentActivity?.get(input.workspace.id)?.factoryIssue;
  const derivedStatus = deriveEffectiveWorkspaceStatus(input);
  // A Factory issue worker's finished turn is not news for the owner: nothing runs, so its row
  // shows the neutral state rather than the unread-finished green.
  const effectiveStatus =
    factoryIssue && derivedStatus.status === "attention"
      ? { ...derivedStatus, status: "done" as const }
      : derivedStatus;
  const membership = input.workspace.factoryMembership;
  const matchesFactoryIdentity =
    membership?.projectId === input.workspace.projectId && membership?.serverId === input.serverId;
  return {
    workspaceKey: `${input.serverId}:${input.workspace.id}`,
    serverId: input.serverId,
    workspaceId: input.workspace.id,
    projectViewKey,
    projectName: projectNameForWorkspace(input.workspace),
    projectRootPath: input.workspace.projectRootPath,
    workspaceDirectory: input.workspace.workspaceDirectory,
    workspaceDirectoryLabel:
      input.workspace.worktreeSlug ?? shortenPath(input.workspace.workspaceDirectory),
    projectKind: input.workspace.projectKind,
    workspaceKind: input.workspace.workspaceKind,
    background: input.workspace.background,
    name: input.workspace.name,
    title: input.workspace.title ?? null,
    pinnedAt: input.workspace.pinnedAt,
    projectId: input.workspace.projectId,
    factoryMembership: matchesFactoryIdentity ? membership : undefined,
    ...(factoryIssue ? { factoryIssue } : {}),
    projectSystem: input.workspace.projectSystem,
    systemMembership: input.workspace.systemMembership,
    protected: input.workspace.protected,
    labels: input.workspace.labels ?? EMPTY_WORKSPACE_LABELS,
    currentBranch: normalizeCurrentBranch(input.workspace.gitRuntime?.currentBranch),
    statusBucket: effectiveStatus.status,
    statusEnteredAt: effectiveStatus.enteredAt,
    ...usageLimitHeldField(effectiveStatus.status, input.workspace),
    archivingAt: input.workspace.archivingAt,
    diffStat: input.workspace.diffStat,
    prHint: selectPrHintFromStatus(
      input.workspace.githubRuntime?.pullRequest,
      input.workspace.forge,
      input.mergePending,
    ),
    archiveHasUncommittedChanges: input.workspace.gitRuntime?.isDirty ?? null,
    archiveUnpushedCommitCount: input.workspace.gitRuntime?.aheadOfOrigin ?? null,
    scripts: input.workspace.scripts,
    hasRunningScripts: input.workspace.scripts.some((script) => script.lifecycle === "running"),
  };
}

const EMPTY_WORKSPACE_LABELS: string[] = [];

export interface ProjectStatusSession {
  workspaces: Map<string, WorkspaceDescriptor>;
  workspaceAgentActivity: Map<string, WorkspaceAgentActivity>;
  /** The host's agents, so a folded project reads each workspace the way its row does. */
  agents?: ReadonlyMap<string, Agent>;
  serverInfo?: SessionState["serverInfo"];
}

const NO_PENDING_ARCHIVE: ReadonlySet<string> = new Set();

/**
 * Most urgent status among a project's workspaces. Backs the status dot on a collapsed
 * project row, which otherwise hides every workspace-level signal it contains.
 *
 * Workspaces the session hasn't hydrated yet are skipped rather than counted as done —
 * an unknown workspace shouldn't drag the aggregate anywhere. Reuses the same
 * activity-index + effective-status pipeline as per-workspace rows (one pass over the
 * session's agents per server, not per workspace) rather than re-deriving it.
 */
export function deriveProjectStatusBucket(input: {
  workspaces: readonly SidebarWorkspacePlacement[];
  sessions: Record<string, ProjectStatusSession | undefined>;
  pendingCreateAttempts?: Record<string, PendingCreateAttempt>;
  startedThreadsReadDone?: boolean;
}): SidebarStatusKeyState {
  const workspaceIdsByServer = new Map<string, string[]>();
  for (const placement of input.workspaces) {
    const existing = workspaceIdsByServer.get(placement.serverId);
    if (existing) {
      existing.push(placement.workspaceId, ...(placement.managedWorkspaceIds ?? []));
    } else {
      workspaceIdsByServer.set(placement.serverId, [
        placement.workspaceId,
        ...(placement.managedWorkspaceIds ?? []),
      ]);
    }
  }

  const ownerKeys = new Set(
    input.workspaces.map((placement) => `${placement.serverId}:${placement.workspaceId}`),
  );
  for (const [serverId, session] of Object.entries(input.sessions)) {
    if (!session) continue;
    for (const workspace of session.workspaces.values()) {
      const owner = workspace.projectMembership?.environmentOwner;
      if (!owner || !ownerKeys.has(`${owner.serverId}:${owner.workspaceId}`)) continue;
      const ids = workspaceIdsByServer.get(serverId) ?? [];
      ids.push(workspace.id);
      workspaceIdsByServer.set(serverId, ids);
    }
  }

  const states: SidebarStatusKeyState[] = [];
  for (const [serverId, workspaceIds] of workspaceIdsByServer) {
    const session = input.sessions[serverId];
    if (!session) continue;
    const startedThreadsReadDone =
      input.startedThreadsReadDone === true && reportsFinishedTerminals(session);
    const buildRows = threadRowBuilder(startedThreadsReadDone);
    for (const workspaceId of workspaceIds) {
      const workspaceKey = resolveWorkspaceMapKeyByIdentity({
        workspaces: session.workspaces,
        workspaceId,
      });
      const workspace = workspaceKey ? session.workspaces.get(workspaceKey) : undefined;
      if (!workspace) continue;
      const bucket = deriveEffectiveWorkspaceStatus({
        serverId,
        workspace,
        pendingCreateAttempts: input.pendingCreateAttempts,
        workspaceAgentActivity: session.workspaceAgentActivity,
        startedThreadsReadDone,
      }).status;
      // The same rule the workspace's own row uses, so a project folded over workspaces that
      // only wait on a review shows Waiting, never Ready to review.
      const agents = session.agents;
      states.push(
        agents
          ? resolveWorkspaceStatusState({
              bucket,
              threadStates: buildRows(agents, workspace.id).map((thread) => thread.state),
              reviewTaskCount: workspaceReviewTasks(
                agents.values(),
                workspace.id,
                NO_PENDING_ARCHIVE,
              ).length,
              factoryWorker:
                session.workspaceAgentActivity.get(workspace.id)?.factoryIssue !== undefined,
              terminalFinished: workspace.terminalFinished,
            })
          : bucket,
      );
    }
  }

  return aggregateSidebarStatusKeyStates(states);
}

export interface SidebarHierarchySession {
  serverId: string;
  agents: ReadonlyMap<string, Agent>;
  workspaces: Map<string, WorkspaceDescriptor>;
  hasHydratedAgents: boolean;
  hasAgentDirectorySnapshot?: boolean;
  client: SessionState["client"];
  isConnected: boolean;
  supportsWorkspaceTerminals: boolean;
}

type HierarchySessionSource = Pick<
  SessionState,
  "agents" | "workspaces" | "hasHydratedAgents" | "client" | "serverInfo"
> & {
  hasAgentDirectorySnapshot?: boolean;
  cachedServerFeatures?: SessionState["cachedServerFeatures"];
};

export function selectSidebarHierarchySessions(
  sessions: Record<string, HierarchySessionSource | undefined>,
  serverIds: readonly string[],
): SidebarHierarchySession[] {
  return serverIds.flatMap((serverId) => {
    const session = sessions[serverId];
    if (!session) return [];
    return [
      {
        serverId,
        agents: session.agents,
        workspaces: session.workspaces,
        hasHydratedAgents: session.hasHydratedAgents,
        hasAgentDirectorySnapshot: session.hasAgentDirectorySnapshot === true,
        client: session.client,
        isConnected: session.client?.isConnected === true,
        supportsWorkspaceTerminals:
          (session.serverInfo?.features ?? session.cachedServerFeatures)?.workspaceTerminals ===
          true,
      },
    ];
  });
}

export function sidebarHierarchySessionsEqual(
  left: SidebarHierarchySession[],
  right: SidebarHierarchySession[],
): boolean {
  return (
    left.length === right.length &&
    left.every((session, index) => {
      const other = right[index];
      return (
        other !== undefined &&
        session.serverId === other.serverId &&
        session.agents === other.agents &&
        session.workspaces === other.workspaces &&
        session.hasHydratedAgents === other.hasHydratedAgents &&
        (session.hasAgentDirectorySnapshot === true) ===
          (other.hasAgentDirectorySnapshot === true) &&
        session.client === other.client &&
        session.isConnected === other.isConnected &&
        session.supportsWorkspaceTerminals === other.supportsWorkspaceTerminals
      );
    })
  );
}

export interface ManagedWorkspacePlacement {
  workspaceKey: string;
  serverId: string;
  workspace: WorkspaceDescriptor;
  parentWorkspaceKey: string;
  hasIndependentAgents: boolean;
}

function retainsNativeProject(workspace: WorkspaceDescriptor): boolean {
  return Boolean(workspace.protected || workspace.systemMembership || workspace.factoryMembership);
}

function hasAgentDirectoryData(session: SidebarHierarchySession): boolean {
  return session.hasHydratedAgents || session.hasAgentDirectorySnapshot === true;
}

export function collectManagedWorkspacePlacements(input: {
  projects: readonly HostProjectListItem[];
  sessions: readonly SidebarHierarchySession[];
}): ManagedWorkspacePlacement[] {
  const projectByWorkspace = new Map(
    input.projects.flatMap((project) =>
      project.workspaceKeys.map((key) => [key, project.viewKey] as const),
    ),
  );
  const placements: ManagedWorkspacePlacement[] = [];
  for (const session of input.sessions) {
    if (!hasAgentDirectoryData(session)) continue;
    const presentations = getAgentPresentationIndex(session.agents, session.workspaces);
    const agentsByWorkspace = new Map<string, Agent[]>();
    for (const agent of session.agents.values()) {
      const workspaceId = normalizeWorkspaceOpaqueId(agent.workspaceId);
      if (agent.archivedAt || !workspaceId) continue;
      const list = agentsByWorkspace.get(workspaceId) ?? [];
      list.push(agent);
      agentsByWorkspace.set(workspaceId, list);
    }
    for (const workspace of session.workspaces.values()) {
      const workspaceKey = `${session.serverId}:${workspace.id}`;
      if (!projectByWorkspace.has(workspaceKey)) continue;
      // Durable workspaces keep their project even when their agent has a supervisor.
      if (retainsNativeProject(workspace)) continue;
      const agents = agentsByWorkspace.get(workspace.id);
      if (!agents?.length) continue;
      const owners = agents.map((agent) => presentations.get(agent.id));
      const parentOwners = owners.filter((owner) => owner?.workspaceId !== workspace.id);
      const ownerId = parentOwners[0]?.workspaceId;
      if (!ownerId || parentOwners.some((owner) => owner?.workspaceId !== ownerId)) continue;
      const hasIndependentAgents = owners.some((owner) => owner?.workspaceId === workspace.id);
      // A followup in a managed worktree stays accessible without creating another project.
      if (hasIndependentAgents && workspace.workspaceKind !== "worktree") continue;
      const parentWorkspaceKey = `${session.serverId}:${ownerId}`;
      if (!projectByWorkspace.has(parentWorkspaceKey)) continue;
      // An explicit move takes precedence over automatic worker grouping. Inherited
      // membership still folds when the worker and its parent share a project.
      if (
        workspace.projectMembership &&
        workspace.projectMembership.key !== projectByWorkspace.get(parentWorkspaceKey)
      )
        continue;
      placements.push({
        workspaceKey,
        serverId: session.serverId,
        workspace,
        parentWorkspaceKey,
        hasIndependentAgents,
      });
    }
  }
  return placements;
}

/** One bounded projection per sidebar; unchanged placements survive project reordering. */
export function createSidebarWorkspacePlacementSelector(): (
  projects: readonly HostProjectListItem[],
) => SidebarWorkspacePlacementModel {
  let previous: SidebarWorkspacePlacementModel | null = null;
  return (projects) => {
    const next = buildSidebarWorkspacePlacementModel({ projects });
    const previousProjects = new Map(
      previous?.projects.map((project) => [project.viewKey, project]),
    );
    const previousWorkspaces = new Map(
      previous?.workspaces.map((workspace) => [workspace.workspaceKey, workspace]),
    );
    next.projects = next.projects.map((project) => {
      const prior = previousProjects.get(project.viewKey);
      if (prior && equal(prior, project)) return prior;
      project.workspaces = project.workspaces.map((workspace) => {
        const priorWorkspace = previousWorkspaces.get(workspace.workspaceKey);
        return priorWorkspace && equal(priorWorkspace, workspace) ? priorWorkspace : workspace;
      });
      return project;
    });
    next.workspaces = next.projects.flatMap((project) => project.workspaces);
    previous = next;
    return next;
  };
}

export function buildSidebarWorkspacePlacementModel(input: {
  projects: readonly HostProjectListItem[];
  managedWorkspaces?: readonly ManagedWorkspacePlacement[];
}): SidebarWorkspacePlacementModel {
  let projects = buildSidebarProjectsFromHostProjects({
    projects: input.projects,
  });
  const managed = input.managedWorkspaces ?? [];
  if (managed.length) {
    const projectByWorkspace = new Map(
      projects.flatMap((project) =>
        project.workspaces.map((workspace) => [workspace.workspaceKey, project] as const),
      ),
    );
    const projectedKeys = new Set<string>();
    const added = new Map<string, SidebarWorkspacePlacement[]>();
    const descendants = new Map<string, string[]>();
    for (const placement of managed) {
      const source = projectByWorkspace.get(placement.workspaceKey);
      const parent = projectByWorkspace.get(placement.parentWorkspaceKey);
      const workspace = source?.workspaces.find(
        (entry) => entry.workspaceKey === placement.workspaceKey,
      );
      if (!source || !parent || !workspace) continue;
      const children = descendants.get(placement.parentWorkspaceKey) ?? [];
      children.push(placement.workspace.id);
      descendants.set(placement.parentWorkspaceKey, children);
      // Worker ownership groups projects; it must not hide an active workspace.
      if (source.viewKey === parent.viewKey) continue;
      projectedKeys.add(placement.workspaceKey);
      const rows = added.get(parent.viewKey) ?? [];
      rows.push({
        ...workspace,
        projectViewKey: parent.viewKey,
        projectName: parent.projectName,
      });
      added.set(parent.viewKey, rows);
    }
    projects = projects.flatMap((project) => {
      const retained = project.workspaces.filter(
        (workspace) => !projectedKeys.has(workspace.workspaceKey),
      );
      const workspaces = [...retained, ...(added.get(project.viewKey) ?? [])].map((workspace) => {
        const managedWorkspaceIds = descendants.get(workspace.workspaceKey);
        return managedWorkspaceIds
          ? Object.assign({}, workspace, { managedWorkspaceIds })
          : workspace;
      });
      const wasWorkerOnly = project.workspaces.length > 0 && workspaces.length === 0;
      return wasWorkerOnly ? [] : [{ ...project, workspaces }];
    });
  }
  return {
    projects,
    workspaces: projects.flatMap((project) => project.workspaces),
    projectNamesByViewKey: new Map(
      projects.map((project) => [project.viewKey, project.projectName]),
    ),
  };
}

function createStructuralWorkspaceEntry(input: {
  project: HostProjectListItem;
  workspaceKey: string;
}): SidebarWorkspacePlacement {
  const identity = resolveStructuralWorkspaceIdentity({
    project: input.project,
    workspaceKey: input.workspaceKey,
  });

  return {
    workspaceKey: identity.workspaceKey,
    serverId: identity.serverId,
    workspaceId: identity.workspaceId,
    projectViewKey: input.project.viewKey,
    projectName: input.project.projectName,
    projectRootPath: input.project.iconWorkingDir,
    workspaceDirectory: undefined,
    projectKind: input.project.projectKind,
    workspaceKind: "checkout",
    name: identity.workspaceId,
  };
}

function resolveStructuralWorkspaceIdentity(input: {
  project: HostProjectListItem;
  workspaceKey: string;
}): {
  workspaceKey: string;
  serverId: string;
  workspaceId: string;
} {
  const hostsByLongestPrefix = [...input.project.hosts].sort(
    (left, right) => right.serverId.length - left.serverId.length,
  );

  for (const host of hostsByLongestPrefix) {
    const prefix = `${host.serverId}:`;
    if (!input.workspaceKey.startsWith(prefix)) continue;
    const workspaceId = input.workspaceKey.slice(prefix.length);
    if (!workspaceId) continue;
    return {
      workspaceKey: input.workspaceKey,
      serverId: host.serverId,
      workspaceId,
    };
  }

  const separatorIndex = input.workspaceKey.indexOf(":");
  if (separatorIndex > 0) {
    return {
      workspaceKey: input.workspaceKey,
      serverId: input.workspaceKey.slice(0, separatorIndex),
      workspaceId: input.workspaceKey.slice(separatorIndex + 1),
    };
  }

  const serverId = input.project.hosts[0]?.serverId ?? input.workspaceKey;
  return {
    workspaceKey: `${serverId}:${input.workspaceKey}`,
    serverId,
    workspaceId: input.workspaceKey,
  };
}

export function buildSidebarWorkspaceEntries(input: {
  placements: readonly SidebarWorkspacePlacement[];
  sessions: SidebarWorkspaceSession[];
  pendingCreateAttempts?: Record<string, PendingCreateAttempt>;
  previousEntries?: ReadonlyMap<string, SidebarWorkspaceEntry>;
  isPrMergePending?: (serverId: string, cwd: string) => boolean;
}): ReadonlyMap<string, SidebarWorkspaceEntry> {
  if (input.placements.length === 0 || input.sessions.length === 0) {
    return new Map();
  }

  const sessionByServerId = new Map(input.sessions.map((session) => [session.serverId, session]));
  const entries = new Map<string, SidebarWorkspaceEntry>();
  const environmentStatuses = indexEnvironmentStatuses(input);
  const previousKeys = input.previousEntries?.keys();
  let unchanged = input.previousEntries !== undefined;

  function appendRelatedStatuses(
    statuses: EffectiveWorkspaceStatus[],
    placement: SidebarWorkspacePlacement,
    session: SidebarWorkspaceSession,
  ): void {
    for (const workspaceId of placement.managedWorkspaceIds ?? []) {
      const managedWorkspace = session.workspaces.get(workspaceId);
      if (managedWorkspace)
        statuses.push(
          deriveEffectiveWorkspaceStatus({
            serverId: placement.serverId,
            workspace: managedWorkspace,
            pendingCreateAttempts: input.pendingCreateAttempts,
            workspaceAgentActivity: session.workspaceAgentActivity,
            startedThreadsReadDone: session.startedThreadsReadDone,
          }),
        );
    }
    statuses.push(...(environmentStatuses.get(placement.workspaceKey) ?? []));
  }

  for (const placement of input.placements) {
    const session = sessionByServerId.get(placement.serverId);
    if (!session) continue;
    const workspaceKey = resolveWorkspaceMapKeyByIdentity({
      workspaces: session.workspaces,
      workspaceId: placement.workspaceId,
    });
    const workspace = workspaceKey ? session.workspaces.get(workspaceKey) : null;
    if (!workspace) continue;

    const entry = createSidebarWorkspaceEntry({
      serverId: placement.serverId,
      workspace,
      projectViewKey: placement.projectViewKey,
      mergePending: input.isPrMergePending?.(placement.serverId, workspace.workspaceDirectory),
      pendingCreateAttempts: input.pendingCreateAttempts,
      workspaceAgentActivity: session.workspaceAgentActivity,
      startedThreadsReadDone: session.startedThreadsReadDone,
    });
    const statuses: EffectiveWorkspaceStatus[] = [
      { status: entry.statusBucket, enteredAt: entry.statusEnteredAt },
    ];
    appendRelatedStatuses(statuses, placement, session);
    const status = aggregateSidebarStateBuckets(statuses.map((value) => value.status));
    const winner = statuses.find((value) => value.status === status);
    entry.statusBucket = status;
    entry.statusEnteredAt = winner?.enteredAt ?? null;
    const previousEntry = input.previousEntries?.get(placement.workspaceKey);
    const nextEntry =
      previousEntry && areSidebarWorkspaceEntriesEqual(previousEntry, entry)
        ? previousEntry
        : entry;
    entries.set(placement.workspaceKey, nextEntry);
    unchanged =
      previousKeys?.next().value === placement.workspaceKey &&
      previousEntry === nextEntry &&
      unchanged;
  }

  // Resuming a retained sidebar must not invalidate its project/filter projections
  // when the directory has not changed while it was hidden.
  return unchanged && input.previousEntries?.size === entries.size
    ? input.previousEntries
    : entries;
}

function areSidebarWorkspaceEntriesEqual(
  left: SidebarWorkspaceEntry,
  right: SidebarWorkspaceEntry,
): boolean {
  const keys = Object.keys(left) as Array<keyof SidebarWorkspaceEntry>;
  if (keys.length !== Object.keys(right).length) return false;
  return keys.every((key) => {
    if (key !== "prHint") return Object.is(left[key], right[key]);
    const leftHint = left.prHint;
    const rightHint = right.prHint;
    return (
      leftHint === rightHint ||
      (leftHint !== null &&
        rightHint !== null &&
        leftHint.url === rightHint.url &&
        leftHint.number === rightHint.number &&
        leftHint.state === rightHint.state &&
        leftHint.activity === rightHint.activity &&
        leftHint.forge === rightHint.forge &&
        leftHint.checks === rightHint.checks &&
        leftHint.checksStatus === rightHint.checksStatus &&
        leftHint.reviewDecision === rightHint.reviewDecision)
    );
  });
}

export function buildSidebarProjectsFromStructure(input: {
  projects: WorkspaceStructureProject[];
}): SidebarProjectEntry[] {
  return buildSidebarProjectsFromHostProjects({
    projects: input.projects.map((project) => ({
      viewKey: project.viewKey,
      projectKey: project.projectKey,
      projectName: project.projectName,
      projectKind: project.projectKind,
      iconWorkingDir: project.iconWorkingDir,
      hosts: project.hosts,
      workspaceKeys: project.workspaceKeys,
    })),
  });
}

export function buildSidebarProjectsFromHostProjects(input: {
  projects: readonly HostProjectListItem[];
}): SidebarProjectEntry[] {
  if (input.projects.length === 0) {
    return EMPTY_PROJECTS;
  }

  return input.projects.map((project) => ({
    viewKey: project.viewKey,
    projectName: project.projectName,
    projectKind: project.projectKind,
    iconWorkingDir: project.iconWorkingDir,
    hosts: project.hosts,
    workspaces: project.workspaceKeys.map((workspaceKey) =>
      createStructuralWorkspaceEntry({
        project,
        workspaceKey,
      }),
    ),
  }));
}

// Host labels disambiguate which machine a workspace lives on; they only earn their
// space once the visible sidebar spans more than one host. Counting distinct hosts
// across the visible projects (not all connected hosts) keeps labels off when a host
// filter pins the view to a single host.
export function shouldShowSidebarHostLabels(projects: SidebarProjectEntry[]): boolean {
  const serverIds = new Set<string>();
  for (const project of projects) {
    for (const host of project.hosts) {
      serverIds.add(host.serverId);
    }
    for (const workspace of project.workspaces) serverIds.add(workspace.serverId);
  }
  return serverIds.size >= 2;
}

export function applyStoredOrdering<T>(input: {
  items: T[];
  storedOrder: string[];
  getKey: (item: T) => string;
}): T[] {
  if (input.items.length <= 1 || input.storedOrder.length === 0) {
    return input.items;
  }

  const itemByKey = new Map<string, T>();
  for (const item of input.items) {
    itemByKey.set(input.getKey(item), item);
  }

  const prunedOrder: string[] = [];
  const seen = new Set<string>();
  for (const key of input.storedOrder) {
    if (!itemByKey.has(key) || seen.has(key)) {
      continue;
    }
    seen.add(key);
    prunedOrder.push(key);
  }

  if (prunedOrder.length === 0) {
    return input.items;
  }

  const orderedSet = new Set(prunedOrder);
  const ordered: T[] = [];
  let orderedIndex = 0;

  for (const item of input.items) {
    const key = input.getKey(item);
    if (!orderedSet.has(key)) {
      ordered.push(item);
      continue;
    }

    const targetKey = prunedOrder[orderedIndex] ?? key;
    orderedIndex += 1;
    ordered.push(itemByKey.get(targetKey) ?? item);
  }

  return ordered;
}

export function appendMissingOrderKeys(input: {
  currentOrder: string[];
  visibleKeys: string[];
}): string[] {
  if (input.visibleKeys.length === 0) {
    return input.currentOrder;
  }

  const existingKeys = new Set(input.currentOrder);
  const missingKeys = input.visibleKeys.filter((key) => !existingKeys.has(key));
  if (missingKeys.length === 0) {
    return input.currentOrder;
  }

  return [...input.currentOrder, ...missingKeys];
}

export function prependMissingOrderKeys(input: {
  currentOrder: string[];
  visibleKeys: string[];
}): string[] {
  if (input.visibleKeys.length === 0) {
    return input.currentOrder;
  }

  const existingKeys = new Set(input.currentOrder);
  const missingKeys = input.visibleKeys.filter((key) => !existingKeys.has(key));
  if (missingKeys.length === 0) {
    return input.currentOrder;
  }

  return [...missingKeys, ...input.currentOrder];
}

export interface SidebarOrderUpdates {
  projectOrder: string[] | null;
  workspaceOrders: Array<{ projectViewKey: string; order: string[] }>;
}

export function computeSidebarOrderUpdates(input: {
  projects: SidebarProjectEntry[];
  persistedProjectOrder: string[];
  getWorkspaceOrder?: (projectViewKey: string) => string[];
}): SidebarOrderUpdates {
  if (input.projects.length === 0) {
    return { projectOrder: null, workspaceOrders: [] };
  }

  const nextProjectOrder = appendMissingOrderKeys({
    currentOrder: input.persistedProjectOrder,
    visibleKeys: input.projects.map((project) => project.viewKey),
  });
  const projectOrder = nextProjectOrder === input.persistedProjectOrder ? null : nextProjectOrder;

  const workspaceOrders: Array<{ projectViewKey: string; order: string[] }> = [];
  for (const project of input.projects) {
    if (!input.getWorkspaceOrder) break;
    const persistedWorkspaceOrder = input.getWorkspaceOrder(project.viewKey);
    const nextWorkspaceOrder = prependMissingOrderKeys({
      currentOrder: persistedWorkspaceOrder,
      visibleKeys: project.workspaces.map((workspace) => workspace.workspaceKey),
    });
    if (nextWorkspaceOrder !== persistedWorkspaceOrder) {
      workspaceOrders.push({
        projectViewKey: project.viewKey,
        order: nextWorkspaceOrder,
      });
    }
  }

  return { projectOrder, workspaceOrders };
}

export interface SidebarLoadingState {
  isLoading: boolean;
  isInitialLoad: boolean;
  isRevalidating: boolean;
}

export function deriveSidebarLoadingState(input: {
  isActive: boolean;
  serverIds: string[];
  hydratedServerIds: string[];
  /** Hosts that did not answer. They stop holding up the list once another Host has loaded. */
  unreachedServerIds?: readonly string[];
  hasProjects: boolean;
}): SidebarLoadingState {
  const hasRegisteredHosts = input.serverIds.length > 0;
  const settled = new Set(input.hydratedServerIds);
  if (settled.size > 0) for (const id of input.unreachedServerIds ?? []) settled.add(id);
  const allHydrated = hasRegisteredHosts && input.serverIds.every((id) => settled.has(id));
  const isLoading = input.isActive && hasRegisteredHosts && !allHydrated;
  const isInitialLoad = isLoading && !input.hasProjects;
  return { isLoading, isInitialLoad, isRevalidating: false };
}

function indexEnvironmentStatuses(input: {
  sessions: SidebarWorkspaceSession[];
  pendingCreateAttempts?: Record<string, PendingCreateAttempt>;
}) {
  const environmentStatuses = new Map<string, EffectiveWorkspaceStatus[]>();
  for (const session of input.sessions) {
    for (const workspace of session.workspaces.values()) {
      const owner = workspace.projectMembership?.environmentOwner;
      if (!owner) continue;
      const key = `${owner.serverId}:${owner.workspaceId}`;
      const statuses = environmentStatuses.get(key) ?? [];
      statuses.push(
        deriveEffectiveWorkspaceStatus({
          serverId: session.serverId,
          workspace,
          pendingCreateAttempts: input.pendingCreateAttempts,
          workspaceAgentActivity: session.workspaceAgentActivity,
          startedThreadsReadDone: session.startedThreadsReadDone,
        }),
      );
      environmentStatuses.set(key, statuses);
    }
  }

  return environmentStatuses;
}

type EffectiveWorkspaceStatus = ReturnType<typeof deriveEffectiveWorkspaceStatus>;
