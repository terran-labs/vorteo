import type { TFunction } from "i18next";
import {
  agentStateWord,
  resolveWorkspaceStatusState,
  STATUS_KEY_ORDER,
  type SidebarStatusKeyState,
} from "@/utils/sidebar-agent-state";
import { threadRowBuilder, type WorkspaceThreadRow } from "@/utils/workspace-agent-activity";
import { recordedWorkspaceAgents } from "@/utils/workspace-agent-membership";
import type { Agent } from "@/stores/session-store";
import type { SidebarWorkspaceEntry } from "@/hooks/sidebar-workspaces-view-model";
import { workspaceReviewTasks } from "@/task-checklist/review-wait";
import type { StatusThread } from "@/workspace-status/status-threads";

/** What the status view groups by: the state each row's own mark shows, in the hover key's order. */
export type StatusBucket = SidebarStatusKeyState;

export function getStatusBucketLabel(bucket: SidebarStatusKeyState, t: TFunction): string {
  return agentStateWord(bucket, t);
}

/** The state a workspace's row shows, by the rule its mark follows (`useWorkspaceStatusState`). */
export function workspaceRowState(input: {
  workspace: Pick<
    SidebarWorkspaceEntry,
    "workspaceId" | "statusBucket" | "usageLimitHeld" | "factoryIssue"
  >;
  agents: ReadonlyMap<string, Agent>;
  pendingArchive?: ReadonlySet<string>;
  /** See `deriveEffectiveWorkspaceStatus`. */
  startedThreadsReadDone?: boolean;
  /** A terminal here finished and nobody has looked at it. */
  terminalFinished?: boolean;
}): SidebarStatusKeyState {
  const { workspace, agents, pendingArchive, startedThreadsReadDone, terminalFinished } = input;
  if (workspace.usageLimitHeld) return "quota_held";
  return resolveWorkspaceStatusState({
    bucket: workspace.statusBucket,
    threadStates: threadRowBuilder(startedThreadsReadDone)(
      agents,
      workspace.workspaceId,
      pendingArchive,
    ).map((thread) => thread.state),
    reviewTaskCount: workspaceReviewTasks(
      recordedWorkspaceAgents(agents, workspace.workspaceId),
      workspace.workspaceId,
      pendingArchive ?? new Set(),
    ).length,
    factoryWorker: workspace.factoryIssue !== undefined,
    terminalFinished,
  });
}

/** A line of the status view: a thread, or a workspace that has none. */
export interface StatusGroupRow {
  /** The workspace's key, or the thread's own where the line is a thread. */
  rowKey: string;
  serverId: string;
  workspaceId: string;
  workspaceKey: string;
  projectViewKey: string;
  workspace: SidebarWorkspaceEntry;
  thread: WorkspaceThreadRow | null;
  /** Orders the line in its group, newest first. */
  recentAt: Date | null;
}

export interface StatusGroup {
  bucket: StatusBucket;
  label: string;
  rows: StatusGroupRow[];
}

export function statusGroupRow(
  workspace: SidebarWorkspaceEntry,
  thread: StatusThread | null,
): StatusGroupRow {
  const { serverId, workspaceId, workspaceKey, projectViewKey } = workspace;
  return {
    rowKey: thread ? `${serverId}:thread:${thread.row.agentId}` : workspaceKey,
    serverId,
    workspaceId,
    workspaceKey,
    projectViewKey,
    workspace,
    thread: thread?.row ?? null,
    recentAt: thread ? thread.recentAt : workspace.statusEnteredAt,
  };
}

export function buildStatusGroups(
  workspaces: SidebarWorkspaceEntry[],
  projectNamesByViewKey: Map<string, string>,
  t: TFunction,
  rowStates?: ReadonlyMap<string, SidebarStatusKeyState>,
  options?: {
    excludeDone?: boolean;
    /** Each workspace's threads, by workspace key; one with threads is listed as those. */
    threads?: ReadonlyMap<string, readonly StatusThread[]>;
  },
): StatusGroup[] {
  const bucketRows = new Map<StatusBucket, StatusGroupRow[]>();

  function addRow(bucket: StatusBucket, row: StatusGroupRow) {
    const rows = bucketRows.get(bucket);
    if (rows) rows.push(row);
    else bucketRows.set(bucket, [row]);
  }

  for (const ws of workspaces) {
    const threads = options?.threads?.get(ws.workspaceKey) ?? [];
    for (const thread of threads) addRow(thread.row.state, statusGroupRow(ws, thread));
    if (threads.length === 0) {
      addRow(rowStates?.get(ws.workspaceKey) ?? ws.statusBucket, statusGroupRow(ws, null));
    }
  }

  const groups: StatusGroup[] = [];

  for (const bucket of STATUS_KEY_ORDER) {
    if (options?.excludeDone && bucket === "done") continue;
    const rows = bucketRows.get(bucket);
    if (!rows || rows.length === 0) continue;

    rows.sort((a, b) => compareStatusRows(a, b, projectNamesByViewKey));
    groups.push({ bucket, label: getStatusBucketLabel(bucket, t), rows });
  }

  return groups;
}

function compareStatusRows(
  a: StatusGroupRow,
  b: StatusGroupRow,
  projectNamesByViewKey: Map<string, string>,
): number {
  const aTime = a.recentAt?.getTime() ?? null;
  const bTime = b.recentAt?.getTime() ?? null;

  if (aTime !== null && bTime !== null) {
    if (aTime !== bTime) return bTime - aTime;
  } else if (aTime !== null) {
    return -1;
  } else if (bTime !== null) {
    return 1;
  }

  const aProject = projectNamesByViewKey.get(a.projectViewKey) ?? "";
  const bProject = projectNamesByViewKey.get(b.projectViewKey) ?? "";
  const projectCmp = aProject.localeCompare(bProject);
  if (projectCmp !== 0) return projectCmp;

  const nameCmp = a.workspace.name.localeCompare(b.workspace.name);
  if (nameCmp !== 0) return nameCmp;

  return a.rowKey.localeCompare(b.rowKey);
}

export function buildStatusShortcutIndex(groups: StatusGroup[]): Map<string, number> {
  const index = new Map<string, number>();
  let shortcutNumber = 1;
  for (const group of groups) {
    for (const row of group.rows) {
      if (shortcutNumber > 9) return index;
      index.set(row.rowKey, shortcutNumber);
      shortcutNumber += 1;
    }
  }
  return index;
}
