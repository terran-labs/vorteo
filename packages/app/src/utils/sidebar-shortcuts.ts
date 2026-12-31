import type {
  SidebarProjectEntry,
  SidebarWorkspacePlacement,
} from "@/hooks/use-sidebar-workspaces-list";
import type { StatusGroup, StatusGroupRow } from "@/hooks/sidebar-status-view-model";

export interface SidebarShortcutWorkspaceTarget {
  serverId: string;
  workspaceId: string;
  /** Set where the row is a thread, which the shortcut then opens. */
  agentId?: string;
}

export interface SidebarShortcutModel {
  shortcutTargets: SidebarShortcutWorkspaceTarget[];
  /** Each row's number: by workspace key, or by the row's own key where it is a thread. */
  shortcutIndexByWorkspaceKey: Map<string, number>;
}

type SidebarShortcutRow = Pick<
  SidebarWorkspacePlacement,
  "serverId" | "workspaceId" | "workspaceKey"
> &
  Partial<Pick<StatusGroupRow, "rowKey" | "thread">>;

export interface SidebarShortcutSection {
  rows: readonly SidebarShortcutRow[];
  collapsed?: boolean;
}

function createShortcutTarget(row: SidebarShortcutRow): SidebarShortcutWorkspaceTarget {
  const { serverId, workspaceId, thread } = row;
  return thread ? { serverId, workspaceId, agentId: thread.agentId } : { serverId, workspaceId };
}

export function buildSidebarShortcutModel(input: {
  projects: SidebarProjectEntry[];
  collapsedProjectKeys: ReadonlySet<string>;
  shortcutLimit?: number;
}): SidebarShortcutModel {
  return buildSidebarShortcutSections({
    sections: input.projects.map((project) => ({
      rows: project.workspaces,
      collapsed: input.collapsedProjectKeys.has(project.viewKey),
    })),
    shortcutLimit: input.shortcutLimit,
  });
}

export function buildStatusSidebarShortcutModel(input: {
  groups: readonly StatusGroup[];
  collapsedStatusGroupKeys?: ReadonlySet<string>;
  shortcutLimit?: number;
}): SidebarShortcutModel {
  return buildSidebarShortcutSections({
    sections: input.groups.map((group) => ({
      rows: group.rows,
      collapsed: input.collapsedStatusGroupKeys?.has(group.bucket),
    })),
    shortcutLimit: input.shortcutLimit,
  });
}

export function buildSidebarShortcutSections(input: {
  sections: readonly SidebarShortcutSection[];
  shortcutLimit?: number;
}): SidebarShortcutModel {
  const maxShortcuts = Math.max(0, Math.floor(input.shortcutLimit ?? 9));
  const shortcutTargets: SidebarShortcutWorkspaceTarget[] = [];
  const shortcutIndexByWorkspaceKey = new Map<string, number>();
  const seenRowKeys = new Set<string>();

  for (const section of input.sections) {
    if (section.collapsed) {
      continue;
    }

    for (const row of section.rows) {
      const rowKey = row.rowKey ?? row.workspaceKey;
      // A pinned workspace appears under Pinned and again in place; it keeps its first number.
      if (seenRowKeys.has(rowKey)) continue;
      seenRowKeys.add(rowKey);
      shortcutTargets.push(createShortcutTarget(row));
      if (shortcutTargets.length <= maxShortcuts) {
        shortcutIndexByWorkspaceKey.set(rowKey, shortcutTargets.length);
      }
    }
  }

  return { shortcutTargets, shortcutIndexByWorkspaceKey };
}

/** The open thread's row, else the first row of the open workspace. */
function currentTargetIndex(
  targets: readonly SidebarShortcutWorkspaceTarget[],
  current: SidebarShortcutWorkspaceTarget,
): number {
  const threadIndex = targets.findIndex(
    ({ serverId, agentId }) =>
      agentId !== undefined && agentId === current.agentId && serverId === current.serverId,
  );
  if (threadIndex >= 0) return threadIndex;
  return targets.findIndex(
    ({ serverId, workspaceId }) =>
      serverId === current.serverId && workspaceId === current.workspaceId,
  );
}

export function getRelativeSidebarShortcutTarget(input: {
  targets: readonly SidebarShortcutWorkspaceTarget[];
  currentTarget: SidebarShortcutWorkspaceTarget | null;
  delta: 1 | -1;
}): SidebarShortcutWorkspaceTarget | null {
  if (input.targets.length === 0) {
    return null;
  }

  if (!input.currentTarget) {
    return input.targets[input.delta > 0 ? 0 : input.targets.length - 1] ?? null;
  }

  const currentIndex = currentTargetIndex(input.targets, input.currentTarget);
  if (currentIndex < 0) {
    return input.targets[input.delta > 0 ? 0 : input.targets.length - 1] ?? null;
  }

  const nextIndex = (currentIndex + input.delta + input.targets.length) % input.targets.length;
  return input.targets[nextIndex] ?? null;
}
