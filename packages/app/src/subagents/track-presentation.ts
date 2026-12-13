import type { TFunction } from "i18next";
import type { AgentUsage } from "@getpaseo/protocol/agent-types";
import { formatTokenCount } from "@/components/context-window-meter.utils";
import type { ComposerTrackPillSegment } from "@/composer/tracks";
import type { SidebarStateBucket } from "@/utils/sidebar-agent-state";
import {
  agentStateWord,
  deriveSidebarStateBucket,
  STATUS_BUCKET_ORDER,
} from "@/utils/sidebar-agent-state";
import type { SubagentRow } from "./select";
import { isFinishedSubagent } from "./archive-finished";
import { providerSubagentLifecycleStatus } from "./provider-store";

function subagentStatusBucket(row: SubagentRow): SidebarStateBucket {
  const status =
    row.kind === "provider" ? providerSubagentLifecycleStatus(row.status) : presentationStatus(row);
  return deriveSidebarStateBucket({
    status,
    // A worker waiting on a permission prompt still has an open turn.
    pendingPermissionCount: row.kind === "paseo" ? row.pendingPermissionCount : 0,
    requiresAttention: false,
  });
}

function presentationStatus(row: Extract<SubagentRow, { kind: "paseo" }>) {
  if (row.turn.phase === "open") return "running";
  return row.status === "running" ? "idle" : row.status;
}

export interface SubagentRowPresentationData {
  key: string;
  kind: "agent";
  label: string;
  subtitle: string;
  titleState: "ready" | "loading";
  statusBucket: SidebarStateBucket | null;
}

export function buildSubagentRowPresentationData(row: SubagentRow): SubagentRowPresentationData {
  // The task distinguishes siblings in a fan-out, so it names the row when present. Providers
  // own the compact secondary context because model, effort, and usage semantics differ.
  const description = resolveRowLabel(row.description);
  const title = resolveRowLabel(row.title);
  // Native task paths and their humanized titles describe the same task, not two labels.
  const repeatsTitle = Boolean(
    description &&
    title &&
    description
      .replace(/[_-]+/g, " ")
      .replace(/\s*\/\s*/g, " / ")
      .toLowerCase() === title.toLowerCase(),
  );
  const label = repeatsTitle ? title : (description ?? title);
  const secondaryTitle = description && !repeatsTitle ? title : null;
  const subtitle = resolveRowLabel(row.subtitle) ?? secondaryTitle;
  return {
    key: `${row.kind}_subagent_${row.id}`,
    kind: "agent",
    label: label ?? "",
    subtitle: subtitle ?? "",
    titleState: label ? "ready" : "loading",
    statusBucket: subagentStatusBucket(row),
  };
}

/** What the reader would do about a row, which is how the list is ordered and coloured. */
export type SubagentRowGroup = "needsYou" | "working" | "finished";

export function subagentRowGroup(row: SubagentRow): SubagentRowGroup {
  const bucket = buildSubagentRowPresentationData(row).statusBucket;
  if (bucket === "needs_input" || bucket === "failed") return "needsYou";
  if (bucket === "running") return "working";
  // A worker that has not started its first turn is neither running nor finished.
  return isFinishedSubagent(row) ? "finished" : "working";
}

/**
 * `finished` is the one meaning of "finished" in the card: the heading's count, the fold's label
 * and the quiet text all read it. A failed row has stopped too, but it is under `needsYou`, so
 * nothing calls it finished while it still asks for the reader.
 */
export type GroupedSubagentRows = Record<SubagentRowGroup, SubagentRow[]>;

/** Splits rows by group. Each group keeps the order it was given, which is creation order. */
export function groupSubagentRows(rows: readonly SubagentRow[]): GroupedSubagentRows {
  const groups: GroupedSubagentRows = { needsYou: [], working: [], finished: [] };
  for (const row of rows) groups[subagentRowGroup(row)].push(row);
  return groups;
}

/**
 * Finished rows fold behind one line once there are more than this many and something is still
 * live. A few finished rows cost no more room than the line that would hide them.
 */
export const FINISHED_FOLD_THRESHOLD = 3;

export function foldsFinishedSubagents(groups: GroupedSubagentRows): boolean {
  const live = groups.needsYou.length + groups.working.length;
  return live > 0 && groups.finished.length > FINISHED_FOLD_THRESHOLD;
}

export function pageSubagentRows(
  groups: GroupedSubagentRows,
  visibleCount: number,
  finishedOpen: boolean,
) {
  const live = [...groups.needsYou, ...groups.working];
  const folds = foldsFinishedSubagents(groups);
  const showFold = folds && live.length <= visibleCount;
  const finishedRows = folds && !finishedOpen ? [] : groups.finished;
  // Opening the fold must reveal finished workers even when live rows fill the page.
  const minimumFinishedCount = showFold && finishedOpen ? FINISHED_FOLD_THRESHOLD + 1 : 0;
  const finished = finishedRows.slice(
    0,
    Math.max(minimumFinishedCount, visibleCount - live.length),
  );
  return {
    live: live.slice(0, visibleCount),
    showFold,
    finished,
    remaining: Math.max(0, live.length - visibleCount) + finishedRows.length - finished.length,
  };
}

/**
 * The state a worker is described as, in the words every thread uses. A provider's own sub-agent
 * runs once and ends, so it has no thread state and keeps the provider's status.
 */
export function subagentRowState(row: SubagentRow): SidebarStateBucket | null {
  return row.kind === "paseo" ? subagentStatusBucket(row) : null;
}

/**
 * Everything a row no longer prints beside its title: state, worker type, profile, model,
 * effort and usage. The row's tooltip shows these lines in order.
 */
export function buildSubagentRowDetails(t: TFunction, row: SubagentRow): string[] {
  const data = buildSubagentRowPresentationData(row);
  const state = row.kind === "paseo" ? data.statusBucket : null;
  const status = state ? agentStateWord(state, t) : t(`subagents.providerStatus.${row.status}`);
  // Provider rows are named by their task; the worker type ("Explore") is the other title.
  const workerType = row.kind === "provider" ? resolveRowLabel(row.title) : null;
  const lines = [
    status,
    workerType && workerType !== data.label && workerType !== data.subtitle ? workerType : null,
    data.subtitle || null,
    ...(row.kind === "paseo" ? describeSubagentUsage(row.usage) : []),
  ];
  return lines.filter((line): line is string => Boolean(line));
}

/** Token, context and cost lines for the latest reported usage. */
export function describeSubagentUsage(usage: AgentUsage | null | undefined): string[] {
  if (!usage) return [];
  const tokens = [
    usage.inputTokens !== undefined ? `${formatTokenCount(usage.inputTokens)} in` : null,
    usage.cachedInputTokens ? `${formatTokenCount(usage.cachedInputTokens)} cached` : null,
    usage.outputTokens !== undefined ? `${formatTokenCount(usage.outputTokens)} out` : null,
  ].filter(Boolean);
  const context =
    usage.contextWindowUsedTokens !== undefined && usage.contextWindowMaxTokens
      ? `Context ${formatTokenCount(usage.contextWindowUsedTokens)} / ${formatTokenCount(usage.contextWindowMaxTokens)}`
      : null;
  const cost = formatTrackCost(usage);
  return [tokens.length ? `Tokens ${tokens.join(" · ")}` : null, context, cost].filter(
    (line): line is string => Boolean(line),
  );
}

type ActiveStatusBucket = Exclude<SidebarStateBucket, "done">;

/** The sidebar's list order, minus the state that earns no mark. */
const ACTIVE_STATUS_BUCKET_ORDER = STATUS_BUCKET_ORDER.filter(
  (bucket): bucket is ActiveStatusBucket => bucket !== "done",
);

/** One state the pill reports, and how many children are in it. */
interface SubagentStatusCount {
  bucket: ActiveStatusBucket;
  count: number;
}

/** Everything the pill draws. Built together so no mark can end up next to another one's count. */
export interface SubagentPillPresentation {
  segments: ComposerTrackPillSegment[];
  accessibilityLabel: string;
}

/**
 * What the pill says about a fan-out, and which marks it says it with.
 *
 * A mark and a number sitting together answer the same question, so the pill cannot collapse a
 * mixed fan-out into the most urgent state the way a sidebar project row does: a red dot beside
 * "1 failed" over a child that is still working says the fan-out has stopped. Every state present
 * gets its own mark and its own count, in the order the sidebar's status groups list them.
 *
 * It stays one line because subagent rows never report "ready to review" — see
 * `buildSubagentRowPresentationData` — so the pill is three short segments at worst, and falls
 * back to naming what it opens once nothing is happening.
 */
export function buildSubagentPillPresentation(
  t: TFunction,
  rows: readonly SubagentRow[],
): SubagentPillPresentation {
  const counts = summarizeSubagentStatus(rows);
  if (counts.length === 0) {
    const label = totalLabel(t, rows.length);
    return { segments: [{ bucket: null, text: label }], accessibilityLabel: label };
  }
  const labels = counts.map(({ bucket, count }) => statusLabel(t, bucket, count));
  return {
    segments: counts.map(({ bucket }, index) => ({ bucket, text: labels[index] ?? "" })),
    // Marks separate the segments on screen; a screen reader needs the pause spelled out.
    accessibilityLabel: labels.join(", "),
  };
}

/** Wording comes from the sidebar's status groups — one name per state across the whole app. */
function statusLabel(t: TFunction, bucket: ActiveStatusBucket, count: number): string {
  switch (bucket) {
    case "running":
      return t("subagents.pillLabelWorking", { count });
    case "failed":
      return t("subagents.pillLabelFailed", { count });
    case "needs_input":
      return count === 1
        ? t("subagents.pillLabelNeedsInputOne")
        : t("subagents.pillLabelNeedsInputMany", { count });
    case "attention":
      return t("subagents.pillLabelReadyToReview", { count });
  }
}

/** Nothing is happening, so the pill is back to naming what it opens. */
function totalLabel(t: TFunction, total: number): string {
  return total === 1 ? t("subagents.pillLabelOne") : t("subagents.pillLabelMany", { count: total });
}

/**
 * Empty when every child is done: a finished fan-out is not worth a colour above the composer.
 */
function summarizeSubagentStatus(rows: readonly SubagentRow[]): SubagentStatusCount[] {
  const buckets = rows.map((row) => buildSubagentRowPresentationData(row).statusBucket);
  return ACTIVE_STATUS_BUCKET_ORDER.flatMap((bucket) => {
    const count = buckets.filter((candidate) => candidate === bucket).length;
    return count > 0 ? [{ bucket, count }] : [];
  });
}

export function countFinishedSubagents(rows: readonly SubagentRow[]): number {
  return rows.filter(isFinishedSubagent).length;
}

export function resolveRowLabel(title: string | null | undefined): string | null {
  if (typeof title !== "string") {
    return null;
  }
  const normalized = title.trim();
  if (!normalized) {
    return null;
  }
  if (normalized.toLowerCase() === "new agent") {
    return null;
  }
  return normalized;
}

/** The reported cost, or the daemon's estimate marked as one. */
function formatTrackCost(usage: AgentUsage): string | null {
  if (usage.totalCostUsd !== undefined) return `$${usage.totalCostUsd.toFixed(2)}`;
  if (usage.estimatedCostUsd !== undefined) {
    return `~$${usage.estimatedCostUsd.toFixed(2)} (estimate)`;
  }
  return null;
}
