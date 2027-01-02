import type { AgentTaskItem } from "@getpaseo/protocol/agent-types";
import { isDoneTask } from "./plan-order";
import {
  deriveTaskStage,
  extractLinkedAgentId,
  formatCompactDuration,
  isReadyToValidateTask,
  resolveTaskTimestamps,
  type LinkedAgentSnapshot,
  type TaskStageDescriptor,
} from "./monitor-model";

const MINUTE_MS = 60_000;
const MIN_PROGRESS_ETA_MS = 5 * MINUTE_MS;
const MAX_PROGRESS_ETA_MS = 12 * 60 * MINUTE_MS;
const MIN_WINDOW_SPAN_MS = 30 * MINUTE_MS;

export type WaterfallEtaSource = "explicit" | "wake" | "progress" | null;

export interface WaterfallTaskRow {
  task: AgentTaskItem;
  /** Composite key `${source}:${id}` so provider and Vorteo tasks with matching IDs never collide. */
  id: string;
  rowIndex: number;
  hasRealStart: boolean;
  startMs: number | null;
  endMs: number | null;
  etaMs: number | null;
  etaSource: WaterfallEtaSource;
  etaLabel: string | null;
  startFrac: number | null;
  endFrac: number | null;
  etaFrac: number | null;
  isCritical: boolean;
  stage: TaskStageDescriptor | null;
  linkedAgentId: string | null;
}

export interface WaterfallEdge {
  id: string;
  fromId: string;
  toId: string;
  fromRowIndex: number;
  toRowIndex: number;
  fromFrac: number;
  toFrac: number;
  isCritical: boolean;
}

export interface WaterfallTick {
  key: string;
  frac: number;
  label: string;
}

export interface WaterfallModel {
  rows: WaterfallTaskRow[];
  edges: WaterfallEdge[];
  ticks: WaterfallTick[];
  windowStartMs: number;
  windowEndMs: number;
  nowFrac: number;
  criticalIds: ReadonlySet<string>;
}

/**
 * Only returns a real ETA: explicit `metadata.etaAt`, a `wakeCondition` deadline, or a
 * progress-based extrapolation when a real start time and >=10% progress exist. Never invents
 * fixed stage-constant ETAs.
 */
function estimateTaskEta(
  task: AgentTaskItem,
  startMs: number | null,
  nowMs: number,
  explicitEtaMs: number | null,
): { etaMs: number | null; etaSource: WaterfallEtaSource } {
  if (isDoneTask(task)) return { etaMs: null, etaSource: null };
  if (explicitEtaMs !== null && explicitEtaMs > nowMs) {
    const isWake = task.wakeCondition?.kind === "deadline";
    const source: WaterfallEtaSource =
      isWake && task.metadata?.etaAt === undefined && task.metadata?.eta === undefined
        ? "wake"
        : "explicit";
    return { etaMs: explicitEtaMs, etaSource: source };
  }
  const progress = task.progress;
  if (
    startMs !== null &&
    task.status === "in_progress" &&
    typeof progress === "number" &&
    progress >= 10 &&
    progress < 100
  ) {
    const elapsedMs = Math.max(0, nowMs - startMs);
    if (elapsedMs >= MINUTE_MS) {
      const remainingMs = Math.min(
        MAX_PROGRESS_ETA_MS,
        Math.max(MIN_PROGRESS_ETA_MS, elapsedMs * ((100 - progress) / progress)),
      );
      return { etaMs: nowMs + remainingMs, etaSource: "progress" };
    }
  }
  return { etaMs: null, etaSource: null };
}

interface RawSpan {
  task: AgentTaskItem;
  id: string;
  hasRealStart: boolean;
  startMs: number | null;
  endMs: number | null;
  etaMs: number | null;
  etaSource: WaterfallEtaSource;
  weightMs: number;
  stage: TaskStageDescriptor | null;
  linkedAgentId: string | null;
}

function vorteoSpanKey(taskId: string): string {
  return `vorteo:${taskId}`;
}

function computeCriticalPath(spans: readonly RawSpan[]): Set<string> {
  const byId = new Map<string, RawSpan>();
  const hasDependent = new Set<string>();
  for (const span of spans) byId.set(span.id, span);
  for (const span of spans) {
    if (span.task.source !== "vorteo") continue;
    for (const depId of span.task.blockedBy ?? []) {
      const depKey = vorteoSpanKey(depId);
      if (byId.has(depKey)) hasDependent.add(depKey);
    }
  }
  if (hasDependent.size === 0) return new Set();

  const memoDist = new Map<string, number>();
  const memoPrev = new Map<string, string | null>();
  const visiting = new Set<string>();

  function longestTo(key: string): number {
    const cached = memoDist.get(key);
    if (cached !== undefined) return cached;
    if (visiting.has(key)) return 0;
    visiting.add(key);
    const span = byId.get(key);
    if (!span) {
      visiting.delete(key);
      return 0;
    }
    let bestPrevDist = 0;
    let bestPrevKey: string | null = null;
    if (span.task.source === "vorteo") {
      for (const depId of span.task.blockedBy ?? []) {
        const depKey = vorteoSpanKey(depId);
        if (!byId.has(depKey)) continue;
        const dist = longestTo(depKey);
        if (dist > bestPrevDist) {
          bestPrevDist = dist;
          bestPrevKey = depKey;
        }
      }
    }
    visiting.delete(key);
    const total = bestPrevDist + span.weightMs;
    memoDist.set(key, total);
    memoPrev.set(key, bestPrevKey);
    return total;
  }

  let bestEndKey: string | null = null;
  let bestScore = -1;
  for (const span of spans) {
    if (span.task.source !== "vorteo") continue;
    const participates =
      hasDependent.has(span.id) ||
      (span.task.blockedBy ?? []).some((depId) => byId.has(vorteoSpanKey(depId)));
    if (!participates) continue;
    const score = longestTo(span.id);
    if (score > bestScore) {
      bestScore = score;
      bestEndKey = span.id;
    }
  }

  const critical = new Set<string>();
  let cursor = bestEndKey;
  while (cursor && !critical.has(cursor)) {
    critical.add(cursor);
    cursor = memoPrev.get(cursor) ?? null;
  }
  return critical;
}

function formatTickLabel(tickMs: number, nowMs: number): string {
  const delta = tickMs - nowMs;
  if (Math.abs(delta) < 30_000) return "Now";
  const prefix = delta < 0 ? "-" : "+";
  return `${prefix}${formatCompactDuration(Math.abs(delta))}`;
}

function clampFrac(value: number): number {
  return Math.max(0, Math.min(1, value));
}

function resolveSpanBounds(
  task: AgentTaskItem,
  stamps: ReturnType<typeof resolveTaskTimestamps>,
  nowMs: number,
): { hasRealStart: boolean; startMs: number | null; endMs: number | null } {
  const realStart = stamps.startedAtMs ?? stamps.createdAtMs;
  if (realStart === null) {
    return { hasRealStart: false, startMs: null, endMs: null };
  }
  if (isDoneTask(task)) {
    const endMs = stamps.completedAtMs ?? stamps.updatedAtMs ?? realStart + MINUTE_MS;
    const safeStart = realStart > endMs ? endMs - MINUTE_MS : realStart;
    return {
      hasRealStart: true,
      startMs: safeStart,
      endMs: Math.max(safeStart + MINUTE_MS, endMs),
    };
  }
  if (task.status === "in_progress") {
    return {
      hasRealStart: true,
      startMs: realStart,
      endMs: Math.max(realStart + MINUTE_MS, nowMs),
    };
  }
  const endMs =
    stamps.updatedAtMs !== null
      ? Math.max(realStart + MINUTE_MS, stamps.updatedAtMs)
      : Math.max(realStart + MINUTE_MS, nowMs);
  return { hasRealStart: true, startMs: realStart, endMs };
}

function buildRawSpans(
  tasks: readonly AgentTaskItem[],
  linkedAgents: ReadonlyMap<string, LinkedAgentSnapshot>,
  awaitingAnswer: ReadonlySet<string>,
  nowMs: number,
): RawSpan[] {
  const rawSpans: RawSpan[] = [];
  for (let index = 0; index < tasks.length; index++) {
    const task = tasks[index];
    const id = `${task.source ?? "provider"}:${task.id ?? `row-${index}`}`;
    const linkedAgentId = extractLinkedAgentId(task);
    const linkedAgent = linkedAgentId ? linkedAgents.get(linkedAgentId) : undefined;
    const stamps = resolveTaskTimestamps(task, linkedAgent);
    const stage = deriveTaskStage(task, {
      awaitingOwnerAnswer: Boolean(
        task.id && task.source === "vorteo" && awaitingAnswer.has(task.id),
      ),
      isReadyToValidate: isReadyToValidateTask(task),
    });
    const { hasRealStart, startMs, endMs } = resolveSpanBounds(task, stamps, nowMs);
    const { etaMs, etaSource } = estimateTaskEta(task, startMs, nowMs, stamps.etaAtMs);
    const weightMs =
      startMs !== null && (etaMs ?? endMs) !== null
        ? Math.max(MINUTE_MS, (etaMs ?? endMs)! - startMs)
        : MINUTE_MS;
    rawSpans.push({
      task,
      id,
      hasRealStart,
      startMs,
      endMs,
      etaMs,
      etaSource,
      weightMs,
      stage,
      linkedAgentId,
    });
  }
  return rawSpans;
}

function computeWindowBounds(rawSpans: readonly RawSpan[], nowMs: number) {
  let minMs = nowMs - 15 * MINUTE_MS;
  let maxMs = nowMs + 15 * MINUTE_MS;
  for (const span of rawSpans) {
    if (span.startMs !== null && span.startMs < minMs) minMs = span.startMs;
    if (span.endMs !== null && span.endMs > maxMs) maxMs = span.endMs;
    if (span.etaMs !== null && span.etaMs > maxMs) maxMs = span.etaMs;
  }
  const rawSpan = Math.max(MIN_WINDOW_SPAN_MS, maxMs - minMs);
  const padMs = Math.round(rawSpan * 0.05);
  return { windowStartMs: minMs - padMs, windowEndMs: maxMs + padMs };
}

function formatEtaLabel(
  etaMs: number | null,
  etaSource: WaterfallEtaSource,
  nowMs: number,
): string | null {
  if (etaMs === null || etaSource === null || etaMs <= nowMs) return null;
  const duration = formatCompactDuration(etaMs - nowMs);
  if (etaSource === "progress") return `est. ${duration}`;
  return `ETA ${duration}`;
}

export function buildWaterfallModel(
  tasks: readonly AgentTaskItem[],
  linkedAgents: ReadonlyMap<string, LinkedAgentSnapshot>,
  awaitingAnswer: ReadonlySet<string>,
  nowMs: number,
): WaterfallModel {
  const rawSpans = buildRawSpans(tasks, linkedAgents, awaitingAnswer, nowMs);
  const criticalIds = computeCriticalPath(rawSpans);
  const { windowStartMs, windowEndMs } = computeWindowBounds(rawSpans, nowMs);
  const totalSpanMs = Math.max(1, windowEndMs - windowStartMs);

  const toFrac = (ms: number) => clampFrac((ms - windowStartMs) / totalSpanMs);
  const nowFrac = toFrac(nowMs);

  const rows: WaterfallTaskRow[] = rawSpans.map((span, rowIndex) => {
    const etaLabel = formatEtaLabel(span.etaMs, span.etaSource, nowMs);
    return {
      task: span.task,
      id: span.id,
      rowIndex,
      hasRealStart: span.hasRealStart,
      startMs: span.startMs,
      endMs: span.endMs,
      etaMs: span.etaMs,
      etaSource: span.etaSource,
      etaLabel,
      startFrac: span.startMs !== null ? toFrac(span.startMs) : null,
      endFrac: span.endMs !== null ? toFrac(span.endMs) : null,
      etaFrac: span.etaMs !== null ? toFrac(span.etaMs) : null,
      isCritical: criticalIds.has(span.id),
      stage: span.stage,
      linkedAgentId: span.linkedAgentId,
    };
  });

  const rowById = new Map<string, WaterfallTaskRow>();
  for (const row of rows) rowById.set(row.id, row);

  const edges: WaterfallEdge[] = [];
  for (const row of rows) {
    if (row.task.source !== "vorteo") continue;
    for (const depId of row.task.blockedBy ?? []) {
      const from = rowById.get(vorteoSpanKey(depId));
      if (!from) continue;
      edges.push({
        id: `${from.id}->${row.id}`,
        fromId: from.id,
        toId: row.id,
        fromRowIndex: from.rowIndex,
        toRowIndex: row.rowIndex,
        fromFrac: from.etaFrac ?? from.endFrac ?? nowFrac,
        toFrac: row.startFrac ?? nowFrac,
        isCritical: criticalIds.has(from.id) && criticalIds.has(row.id),
      });
    }
  }

  const tickCount = 5;
  const ticks: WaterfallTick[] = [];
  for (let i = 0; i < tickCount; i++) {
    const frac = i / (tickCount - 1);
    const tickMs = windowStartMs + frac * totalSpanMs;
    ticks.push({
      key: `tick-${i}`,
      frac,
      label: formatTickLabel(tickMs, nowMs),
    });
  }

  return {
    rows,
    edges,
    ticks,
    windowStartMs,
    windowEndMs,
    nowFrac,
    criticalIds,
  };
}
