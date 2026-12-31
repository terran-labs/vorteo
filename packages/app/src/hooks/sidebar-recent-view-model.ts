import type { TFunction } from "i18next";
import type { SidebarWorkspaceEntry } from "@/hooks/sidebar-workspaces-view-model";
import { statusGroupRow, type StatusGroupRow } from "@/hooks/sidebar-status-view-model";
import { localCalendarDaysBetween } from "@/utils/time";
import type { StatusThread } from "@/workspace-status/status-threads";

const PERIODS = ["today", "yesterday", "thisWeek", "thisMonth", "older"] as const;
type RecentPeriod = (typeof PERIODS)[number];

export interface RecentGroup {
  period: RecentPeriod;
  label: string;
  rows: StatusGroupRow[];
}

/** The same periods as History: a week and a month are the last 7 and 30 days. */
function recentPeriod(at: Date, today: Date): RecentPeriod {
  const days = localCalendarDaysBetween(at, today);
  if (days <= 0) return "today";
  if (days === 1) return "yesterday";
  if (days <= 7) return "thisWeek";
  return days <= 30 ? "thisMonth" : "older";
}

/**
 * Every thread in one order: when the owner last wrote in it, newest first. Nothing an agent does
 * and no change of state moves a row, so it stays where the owner left it.
 */
export function buildRecentGroups(input: {
  workspaces: readonly SidebarWorkspaceEntry[];
  threads: ReadonlyMap<string, readonly StatusThread[]>;
  today: Date;
  t: TFunction;
}): RecentGroup[] {
  const { workspaces, threads, today, t } = input;
  const listed = workspaces
    .flatMap((workspace) =>
      (threads.get(workspace.workspaceKey) ?? []).map((thread) => ({
        writtenAt: thread.writtenAt,
        row: statusGroupRow(workspace, thread),
      })),
    )
    .sort(
      (left, right) =>
        right.writtenAt.getTime() - left.writtenAt.getTime() ||
        left.row.rowKey.localeCompare(right.row.rowKey),
    );
  return PERIODS.map((period) => ({
    period,
    label: t(`agentList.dateSections.${period}`),
    rows: listed.flatMap(({ writtenAt, row }) =>
      recentPeriod(writtenAt, today) === period ? [row] : [],
    ),
  })).filter((group) => group.rows.length > 0);
}
