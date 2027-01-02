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
const MIN_HEURISTIC_ETA_MS = 5 * MINUTE_MS;
const MAX_HEURISTIC_ETA_MS = 12 * 60 * MINUTE_MS;
const DEFAULT_PENDING_DURATION_MS = 20 * MINUTE_MS;
const MIN_WINDOW_SPAN_MS = 30 * MINUTE_MS;

const STAGE_DEFAULT_REMAINING_MS: Record<string, number> = {
  coding: 30 * MINUTE_MS,
  nexus_running: 15 * MINUTE_MS,
  nexus_queued: 25 * MINUTE_MS,
  in_review: 15 * MINUTE_MS,
  needs_owner: 20 * MINUTE_MS,
  blocked: 45 * MINUTE_MS,
};

export type WaterfallEtaSource = "explicit" | "wake" | "heuristic" | null;

export interface WaterfallTaskRow {
  task: AgentTaskItem;
  id: string;
  rowIndex: number;
  startMs: number;
  endMs: number;
  etaMs: number | null;
  etaSource: WaterfallEtaSource;
  etaLabel: string | null;
  startFrac: number;
  endFrac: number;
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

function estimateTaskEta(
  task: AgentTaskItem,
  startMs: number,
  nowMs: number,
  stage: TaskStageDescriptor | null,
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
  const elapsedMs = Math.max(0, nowMs - startMs);
  if (
    task.status === "in_progress" &&
    typeof progress === "number" &&
    progress >= 10 &&
    progress < 100 &&
    elapsedMs >= MINUTE_MS
  ) {
    const remainingMs = Math.min(
      MAX_HEURISTIC_ETA_MS,
      Math.max(MIN_HEURISTIC_ETA_MS, elapsedMs * ((100 - progress) / progress)),
    );
    return { etaMs: nowMs + remainingMs, etaSource: "heuristic" };
  }
  if (stage && STAGE_DEFAULT_REMAINING_MS[stage.kind]) {
    return { etaMs: nowMs + STAGE_DEFAULT_REMAINING_MS[stage.kind], etaSource: "heuristic" };
  }
  return { etaMs: nowMs + DEFAULT_PENDING_DURATION_MS, etaSource: "heuristic" };
}

interface RawSpan {
  task: AgentTaskItem;
  id: string;
  startMs: number;
  endMs: number;
  etaMs: number | null;
  etaSource: WaterfallEtaSource;
  weightMs: number;
  stage: TaskStageDescriptor | null;
  linkedAgentId: string | null;
}

function computeCriticalPath(spans: readonly RawSpan[]): Set<string> {
  const byId = new Map<string, RawSpan>();
  for (const span of spans) byId.set(span.id, span);

  const memoDist = new Map<string, number>();
  const memoPrev = new Map<string, string | null>();
  const visiting = new Set<string>();

  function longestTo(id: string): number {
    const cached = memoDist.get(id);
    if (cached !== undefined) return cached;
    if (visiting.has(id)) return 0;
    visiting.add(id);
    const span = byId.get(id);
    if (!span) {
      visiting.delete(id);
      return 0;
    }
    let bestPrevDist = 0;
    let bestPrevId: string | null = null;
    for (const depId of span.task.blockedBy ?? []) {
      if (!byId.has(depId)) continue;
      const dist = longestTo(depId);
      if (dist > bestPrevDist) {
        bestPrevDist = dist;
        bestPrevId = depId;
      }
    }
    visiting.delete(id);
    const total = bestPrevDist + span.weightMs;
    memoDist.set(id, total);
    memoPrev.set(id, bestPrevId);
    return total;
  }

  const hasDependencies = spans.some((span) =>
    (span.task.blockedBy ?? []).some((depId) => byId.has(depId)),
  );
  if (!hasDependencies) return new Set();

  let bestEndId: string | null = null;
  let bestScore = -1;
  for (const span of spans) {
    const score = longestTo(span.id);
    const participates =
      (span.task.blockedBy ?? []).some((depId) => byId.has(depId)) ||
      spans.some((other) => other.task.blockedBy?.includes(span.id));
    if (!participates) continue;
    if (score > bestScore) {
      bestScore = score;
      bestEndId = span.id;
    }
  }

  const critical = new Set<string>();
  let cursor = bestEndId;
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
  preliminaryEnds: ReadonlyMap<string, number>,
  nowMs: number,
): { startMs: number; endMs: number } {
  if (isDoneTask(task)) {
    const endMs = stamps.completedAtMs ?? stamps.updatedAtMs ?? nowMs;
    const rawStart =
      stamps.startedAtMs ?? stamps.createdAtMs ?? endMs - DEFAULT_PENDING_DURATION_MS;
    return { startMs: rawStart > endMs ? endMs - MINUTE_MS : rawStart, endMs };
  }
  if (task.status === "in_progress") {
    const startMs = stamps.startedAtMs ?? stamps.createdAtMs ?? nowMs - 10 * MINUTE_MS;
    return { startMs, endMs: Math.max(startMs + MINUTE_MS, nowMs) };
  }
  const depEnds: number[] = [];
  for (const depId of task.blockedBy ?? []) {
    const depEnd = preliminaryEnds.get(depId);
    if (depEnd !== undefined) depEnds.push(depEnd);
  }
  const latestDepEnd = depEnds.length > 0 ? Math.max(...depEnds) : nowMs;
  const startMs = stamps.startedAtMs ?? Math.max(stamps.createdAtMs ?? nowMs, latestDepEnd);
  return { startMs, endMs: Math.max(startMs + MINUTE_MS, nowMs) };
}

function buildRawSpans(
  tasks: readonly AgentTaskItem[],
  linkedAgents: ReadonlyMap<string, LinkedAgentSnapshot>,
  awaitingAnswer: ReadonlySet<string>,
  nowMs: number,
): RawSpan[] {
  const preliminaryEnds = new Map<string, number>();
  const rawSpans: RawSpan[] = [];
  for (let index = 0; index < tasks.length; index++) {
    const task = tasks[index];
    const id = task.id ?? `row-${index}`;
    const linkedAgentId = extractLinkedAgentId(task);
    const linkedAgent = linkedAgentId ? linkedAgents.get(linkedAgentId) : undefined;
    const stamps = resolveTaskTimestamps(task, linkedAgent);
    const stage = deriveTaskStage(task, {
      awaitingOwnerAnswer: Boolean(
        task.id && task.source === "vorteo" && awaitingAnswer.has(task.id),
      ),
      isReadyToValidate: isReadyToValidateTask(task),
    });
    const { startMs, endMs } = resolveSpanBounds(task, stamps, preliminaryEnds, nowMs);
    const { etaMs, etaSource } = estimateTaskEta(task, startMs, nowMs, stage, stamps.etaAtMs);
    const effectiveEnd = etaMs ?? endMs;
    preliminaryEnds.set(id, effectiveEnd);
    rawSpans.push({
      task,
      id,
      startMs,
      endMs,
      etaMs,
      etaSource,
      weightMs: Math.max(MINUTE_MS, effectiveEnd - startMs),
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
    if (span.startMs < minMs) minMs = span.startMs;
    if (span.endMs > maxMs) maxMs = span.endMs;
    if (span.etaMs !== null && span.etaMs > maxMs) maxMs = span.etaMs;
  }
  const rawSpan = Math.max(MIN_WINDOW_SPAN_MS, maxMs - minMs);
  const padMs = Math.round(rawSpan * 0.05);
  return { windowStartMs: minMs - padMs, windowEndMs: maxMs + padMs };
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
    const etaLabel =
      span.etaMs !== null && span.etaMs > nowMs
        ? `ETA ${formatCompactDuration(span.etaMs - nowMs)}`
        : null;
    return {
      task: span.task,
      id: span.id,
      rowIndex,
      startMs: span.startMs,
      endMs: span.endMs,
      etaMs: span.etaMs,
      etaSource: span.etaSource,
      etaLabel,
      startFrac: toFrac(span.startMs),
      endFrac: toFrac(span.endMs),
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
    for (const depId of row.task.blockedBy ?? []) {
      const from = rowById.get(depId);
      if (!from) continue;
      edges.push({
        id: `${from.id}->${row.id}`,
        fromId: from.id,
        toId: row.id,
        fromRowIndex: from.rowIndex,
        toRowIndex: row.rowIndex,
        fromFrac: from.etaFrac ?? from.endFrac,
        toFrac: row.startFrac,
        isCritical: criticalIds.has(from.id) && criticalIds.has(row.id),
      });
    }
  }

  const ticks: WaterfallTick[] = [0, 0.25, 0.5, 0.75, 1].map((frac, idx) => ({
    key: `tick-${idx}`,
    frac,
    label: formatTickLabel(windowStartMs + totalSpanMs * frac, nowMs),
  }));

  return { rows, edges, ticks, windowStartMs, windowEndMs, nowFrac, criticalIds };
}
