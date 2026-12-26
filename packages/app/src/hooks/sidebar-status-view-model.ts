import type { TFunction } from "i18next";
import {
  agentStateWord,
  resolveWorkspaceStatusState,
  STATUS_KEY_ORDER,
  type SidebarStatusKeyState,
} from "@/utils/sidebar-agent-state";
import { threadRowBuilder } from "@/utils/workspace-agent-activity";
import { recordedWorkspaceAgents } from "@/utils/workspace-agent-membership";
import type { Agent } from "@/stores/session-store";
import type { SidebarWorkspaceEntry } from "@/hooks/sidebar-workspaces-view-model";
import { workspaceReviewTasks } from "@/task-checklist/review-wait";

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

export interface StatusGroup {
  bucket: StatusBucket;
  label: string;
  rows: SidebarWorkspaceEntry[];
}

export function buildStatusGroups(
  workspaces: SidebarWorkspaceEntry[],
  projectNamesByViewKey: Map<string, string>,
  t: TFunction,
  rowStates?: ReadonlyMap<string, SidebarStatusKeyState>,
  options?: { excludeDone?: boolean },
): StatusGroup[] {
  const bucketRows = new Map<StatusBucket, SidebarWorkspaceEntry[]>();

  for (const ws of workspaces) {
    const bucket: StatusBucket = rowStates?.get(ws.workspaceKey) ?? ws.statusBucket;
    let rows = bucketRows.get(bucket);
    if (!rows) {
      rows = [];
      bucketRows.set(bucket, rows);
    }
    rows.push(ws);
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
  a: SidebarWorkspaceEntry,
  b: SidebarWorkspaceEntry,
  projectNamesByViewKey: Map<string, string>,
): number {
  const aTime = a.statusEnteredAt?.getTime() ?? null;
  const bTime = b.statusEnteredAt?.getTime() ?? null;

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

  const nameCmp = a.name.localeCompare(b.name);
  if (nameCmp !== 0) return nameCmp;

  return a.workspaceKey.localeCompare(b.workspaceKey);
}

export function buildStatusShortcutIndex(groups: StatusGroup[]): Map<string, number> {
  const index = new Map<string, number>();
  let shortcutNumber = 1;
  for (const group of groups) {
    for (const row of group.rows) {
      if (shortcutNumber > 9) return index;
      index.set(row.workspaceKey, shortcutNumber);
      shortcutNumber += 1;
    }
  }
  return index;
}
