import type { AgentTaskItem } from "@getpaseo/protocol/agent-types";
import type { StatusBadgeVariant } from "@/components/ui/status-badge";
import { isDoneTask } from "./plan-order";

export const IDLE_AMBER_MS = 30 * 60_000;
export const IDLE_RED_MS = 60 * 60_000;
export const DRIFT_IDLE_GRACE_MS = 2 * 60_000;

export type IdleSeverity = "normal" | "amber" | "red";

export type TaskStageKind =
  | "queued"
  | "coding"
  | "nexus_queued"
  | "nexus_running"
  | "in_review"
  | "live_in_preview"
  | "needs_owner"
  | "blocked";

export interface TaskStageDescriptor {
  kind: TaskStageKind;
  label: string;
  variant: StatusBadgeVariant;
}

export interface TaskTimestamps {
  createdAtMs: number | null;
  startedAtMs: number | null;
  updatedAtMs: number | null;
  completedAtMs: number | null;
  validatedAtMs: number | null;
  etaAtMs: number | null;
}

export interface TaskTimingSummary {
  elapsedMs: number;
  idleMs: number;
  severity: IdleSeverity;
  /** Compact readout, e.g. `42m · 18m idle` or `14m`. */
  label: string;
}

export interface LinkedAgentSnapshot {
  agentId: string;
  title: string | null;
  providerLabel: string;
  status: "running" | "idle" | "error" | "waiting";
  contextPct: number | null;
  createdAtMs: number | null;
  lastActivityAtMs: number | null;
}

export interface TaskAgentTelemetry extends LinkedAgentSnapshot {
  hasDrift: boolean;
  driftReason: string | null;
}

export interface CompletedHistoryGroups {
  today: AgentTaskItem[];
  yesterday: AgentTaskItem[];
  earlier: AgentTaskItem[];
}

export const CATEGORY_ALL_KEY = "__all__";
export const CATEGORY_OTHER_KEY = "__uncategorized__";

export interface CategorySummary {
  key: string;
  label: string;
  total: number;
  spinning: number;
  readyToValidate: number;
  stallSeverity: "red" | "amber" | null;
}

export interface CategoryTaskGroup {
  key: string;
  label: string;
  tasks: AgentTaskItem[];
  spinning: number;
  stallSeverity: "red" | "amber" | null;
}

export interface TaskReferenceLink {
  label: string;
  url: string | null;
  title: string | null;
  state: string | null;
  labels: string[];
  ciState: "passing" | "failing" | "pending" | null;
  mergeable: string | null;
  previewImageUrl: string | null;
}

export interface TaskMediaSummary {
  url: string;
  beforeUrl: string | null;
  caption: string | null;
  kind: "image" | "video";
}

export interface TaskLinksSummary {
  issue: TaskReferenceLink | null;
  pr: TaskReferenceLink | null;
  previewUrl: string | null;
  latestMedia: TaskMediaSummary | null;
}

export type PipelineColumnKey =
  | "needs_owner"
  | "queued"
  | "coding"
  | "nexus"
  | "in_review"
  | "ready_to_validate";

export interface PipelineColumn {
  key: PipelineColumnKey;
  label: string;
  tone: "muted" | "running" | "warning" | "success";
  tasks: AgentTaskItem[];
}

const STAGE_DESCRIPTORS: Record<TaskStageKind, TaskStageDescriptor> = {
  queued: { kind: "queued", label: "Queued", variant: "muted" },
  coding: { kind: "coding", label: "Coding", variant: "muted" },
  nexus_queued: { kind: "nexus_queued", label: "Nexus Queued", variant: "warning" },
  nexus_running: { kind: "nexus_running", label: "Nexus Running", variant: "muted" },
  in_review: { kind: "in_review", label: "In Review", variant: "muted" },
  live_in_preview: { kind: "live_in_preview", label: "Live in Preview", variant: "success" },
  needs_owner: { kind: "needs_owner", label: "Needs Owner", variant: "warning" },
  blocked: { kind: "blocked", label: "Blocked", variant: "warning" },
};

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function metadataString(metadata: AgentTaskItem["metadata"], key: string): string | null {
  if (!metadata) return null;
  const value = metadata[key];
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

export function parseIsoMs(value: string | null | undefined): number | null {
  if (!value) return null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function firstIsoMs(values: ReadonlyArray<string | null | undefined>): number | null {
  for (const value of values) {
    const parsed = parseIsoMs(value);
    if (parsed !== null) return parsed;
  }
  return null;
}

/** Extracts a linked thread UUID from `metadata.agentId` or legacy `metadata.agent`. */
export function extractLinkedAgentId(task: AgentTaskItem): string | null {
  if (typeof task.linkedAgentId === "string" && task.linkedAgentId.trim().length > 0) {
    return task.linkedAgentId.trim();
  }
  const direct = metadataString(task.metadata, "agentId");
  if (direct) return direct;
  const legacy = metadataString(task.metadata, "agent");
  if (legacy && UUID_PATTERN.test(legacy)) return legacy;
  return null;
}

export function resolveTaskTimestamps(
  task: AgentTaskItem,
  linkedAgent?: LinkedAgentSnapshot | null,
): TaskTimestamps {
  const createdAtMs =
    firstIsoMs([task.createdAt, metadataString(task.metadata, "createdAt")]) ??
    linkedAgent?.createdAtMs ??
    null;
  const fallbackStart =
    task.status === "in_progress" ? (linkedAgent?.createdAtMs ?? createdAtMs) : null;
  const startedAtMs =
    firstIsoMs([task.startedAt, metadataString(task.metadata, "startedAt")]) ?? fallbackStart;
  const updatedAtMs =
    firstIsoMs([task.updatedAt, metadataString(task.metadata, "updatedAt")]) ??
    linkedAgent?.lastActivityAtMs ??
    startedAtMs ??
    createdAtMs;
  const completedAtMs = firstIsoMs([
    task.completedAt,
    metadataString(task.metadata, "completedAt"),
  ]);
  const validatedAtMs = firstIsoMs([
    task.validatedAt,
    metadataString(task.metadata, "validatedAt"),
    metadataString(task.metadata, "clearedAt"),
  ]);
  const wakeDeadline = task.wakeCondition?.kind === "deadline" ? task.wakeCondition.at : null;
  const etaAtMs = firstIsoMs([
    metadataString(task.metadata, "etaAt"),
    metadataString(task.metadata, "eta"),
    wakeDeadline,
  ]);
  return { createdAtMs, startedAtMs, updatedAtMs, completedAtMs, validatedAtMs, etaAtMs };
}

export function formatCompactDuration(ms: number): string {
  const safeMs = Math.max(0, ms);
  const totalMinutes = Math.floor(safeMs / 60_000);
  if (totalMinutes < 1) return "<1m";
  if (totalMinutes < 60) return `${totalMinutes}m`;
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  if (hours < 24) {
    return minutes > 0 ? `${hours}h ${minutes}m` : `${hours}h`;
  }
  const days = Math.floor(hours / 24);
  const remHours = hours % 24;
  return remHours > 0 ? `${days}d ${remHours}h` : `${days}d`;
}

export function idleSeverityForMs(idleMs: number): IdleSeverity {
  if (idleMs >= IDLE_RED_MS) return "red";
  if (idleMs >= IDLE_AMBER_MS) return "amber";
  return "normal";
}

/** Computes live elapsed and idle timing for an `in_progress` task. Returns null otherwise. */
export function computeTaskTiming(
  task: AgentTaskItem,
  nowMs: number,
  linkedAgent?: LinkedAgentSnapshot | null,
): TaskTimingSummary | null {
  if (isDoneTask(task) || task.status !== "in_progress") return null;
  const stamps = resolveTaskTimestamps(task, linkedAgent);
  const startMs = stamps.startedAtMs ?? stamps.createdAtMs;
  if (startMs === null) return null;
  const elapsedMs = Math.max(0, nowMs - startMs);
  const lastTouchMs = Math.max(
    stamps.updatedAtMs ?? startMs,
    linkedAgent?.lastActivityAtMs ?? startMs,
  );
  const idleMs = Math.max(0, nowMs - lastTouchMs);
  const severity = idleSeverityForMs(idleMs);
  const elapsedText = formatCompactDuration(elapsedMs);
  const label =
    idleMs >= 60_000 ? `${elapsedText} · ${formatCompactDuration(idleMs)} idle` : elapsedText;
  return { elapsedMs, idleMs, severity, label };
}

function normalizeExplicitStage(raw: string | null): TaskStageKind | null {
  if (!raw) return null;
  const key = raw
    .trim()
    .toLowerCase()
    .replace(/[\s-]+/g, "_");
  if (key === "coding" || key === "implementing" || key === "active") return "coding";
  if (key === "nexus_queued" || key === "queued") return "nexus_queued";
  if (key === "nexus_running" || key === "nexus") return "nexus_running";
  if (key === "in_review" || key === "review") return "in_review";
  if (key === "live_in_preview" || key === "preview" || key === "live") return "live_in_preview";
  if (key === "needs_owner" || key === "owner") return "needs_owner";
  if (key === "blocked") return "blocked";
  return null;
}

function inferActiveStageFromSignals(task: AgentTaskItem): TaskStageKind {
  const nexusState = metadataString(task.metadata, "nexusState")?.toLowerCase();
  if (nexusState === "queued") return "nexus_queued";
  if (nexusState === "running") return "nexus_running";
  const textSignal = `${task.activeForm ?? ""} ${task.description ?? ""}`;
  if (/nexus[^.\n]{0,24}queue|queue[^.\n]{0,24}nexus/i.test(textSignal)) return "nexus_queued";
  if (/\bnexus\b/i.test(textSignal)) return "nexus_running";
  if (metadataString(task.metadata, "previewUrl")) return "live_in_preview";
  return "coding";
}

export function deriveTaskStage(
  task: AgentTaskItem,
  options: { awaitingOwnerAnswer: boolean; isReadyToValidate: boolean },
): TaskStageDescriptor | null {
  const completed = isDoneTask(task);
  if (completed) {
    if (options.isReadyToValidate) return STAGE_DESCRIPTORS.live_in_preview;
    return null;
  }
  const explicit = normalizeExplicitStage(metadataString(task.metadata, "stage"));
  if (explicit) return STAGE_DESCRIPTORS[explicit];
  if (options.awaitingOwnerAnswer) return STAGE_DESCRIPTORS.needs_owner;
  if (task.status === "blocked") return STAGE_DESCRIPTORS.blocked;
  if (task.status === "review") return STAGE_DESCRIPTORS.in_review;
  if (task.status === "in_progress") {
    return STAGE_DESCRIPTORS[inferActiveStageFromSignals(task)];
  }
  return null;
}

export function isArchivedTask(task: AgentTaskItem): boolean {
  if (!isDoneTask(task)) return false;
  return Boolean(task.archivedAt ?? metadataString(task.metadata, "archivedAt"));
}

export function isValidatedTask(task: AgentTaskItem): boolean {
  if (!isDoneTask(task)) return false;
  return Boolean(
    task.validatedAt ??
    metadataString(task.metadata, "validatedAt") ??
    metadataString(task.metadata, "clearedAt"),
  );
}

/**
 * Newly completed Vorteo tasks waiting for owner preview validation. Legacy completed items that
 * predate lifecycle timestamps fold straight into collapsed history rather than flooding Day 1.
 */
export function isReadyToValidateTask(task: AgentTaskItem): boolean {
  if (!isDoneTask(task) || task.source !== "vorteo" || !task.id) return false;
  if (isArchivedTask(task) || isValidatedTask(task)) return false;
  if (task.completedAt || metadataString(task.metadata, "completedAt")) return true;
  if (task.metadata?.readyToValidate === true) return true;
  const stage = metadataString(task.metadata, "stage")?.toLowerCase();
  return Boolean(stage && stage.includes("preview"));
}

function startOfLocalDayMs(epochMs: number): number {
  const date = new Date(epochMs);
  date.setHours(0, 0, 0, 0);
  return date.getTime();
}

/** Groups non-archived history completed tasks into Today, Yesterday, and Earlier. */
export function groupCompletedHistory(
  tasks: readonly AgentTaskItem[],
  nowMs: number,
): CompletedHistoryGroups {
  const todayStart = startOfLocalDayMs(nowMs);
  const yesterdayStart = todayStart - 24 * 60 * 60_000;
  const groups: CompletedHistoryGroups = { today: [], yesterday: [], earlier: [] };
  for (const task of tasks) {
    const stamps = resolveTaskTimestamps(task);
    const referenceMs = stamps.validatedAtMs ?? stamps.completedAtMs ?? stamps.updatedAtMs;
    if (referenceMs === null) {
      groups.earlier.push(task);
    } else if (referenceMs >= todayStart) {
      groups.today.push(task);
    } else if (referenceMs >= yesterdayStart) {
      groups.yesterday.push(task);
    } else {
      groups.earlier.push(task);
    }
  }
  return groups;
}

/** Evaluates drift between an `in_progress` task and its linked agent thread. */
export function evaluateTaskTelemetry(
  task: AgentTaskItem,
  linked: LinkedAgentSnapshot | null | undefined,
  nowMs: number,
): TaskAgentTelemetry | null {
  if (!linked) return null;
  const isInProgress = !isDoneTask(task) && task.status === "in_progress";
  if (!isInProgress) {
    return { ...linked, hasDrift: false, driftReason: null };
  }
  if (linked.status === "error") {
    return {
      ...linked,
      hasDrift: true,
      driftReason: "Linked thread errored while task is still in progress.",
    };
  }
  if (linked.status === "idle") {
    const agentIdleMs =
      linked.lastActivityAtMs !== null
        ? Math.max(0, nowMs - linked.lastActivityAtMs)
        : DRIFT_IDLE_GRACE_MS;
    const stamps = resolveTaskTimestamps(task, linked);
    const taskIdleMs =
      stamps.updatedAtMs !== null ? Math.max(0, nowMs - stamps.updatedAtMs) : DRIFT_IDLE_GRACE_MS;
    if (agentIdleMs >= DRIFT_IDLE_GRACE_MS && taskIdleMs >= DRIFT_IDLE_GRACE_MS) {
      return {
        ...linked,
        hasDrift: true,
        driftReason: `Linked thread has been idle for ${formatCompactDuration(agentIdleMs)} without updating this task.`,
      };
    }
  }
  return { ...linked, hasDrift: false, driftReason: null };
}

export function formatProviderShortLabel(provider: string, profileName?: string | null): string {
  if (profileName && profileName.trim().length > 0) return profileName.trim();
  const normalized = provider.trim();
  if (!normalized) return "Agent";
  return normalized.replace(/[_-]+/g, " ").replace(/\b\w/g, (letter) => letter.toUpperCase());
}

export function resolveTaskCategory(task: AgentTaskItem): string | null {
  if (typeof task.category === "string" && task.category.trim().length > 0) {
    return task.category.trim();
  }
  return metadataString(task.metadata, "category");
}

function higherStall(
  current: "red" | "amber" | null,
  candidate: "red" | "amber" | null,
): "red" | "amber" | null {
  if (current === "red" || candidate === "red") return "red";
  if (current === "amber" || candidate === "amber") return "amber";
  return null;
}

function taskStallSeverity(
  task: AgentTaskItem,
  linkedAgents: ReadonlyMap<string, LinkedAgentSnapshot>,
  nowMs: number,
): "red" | "amber" | null {
  if (isDoneTask(task)) return null;
  const linkedId = extractLinkedAgentId(task);
  const linked = linkedId ? linkedAgents.get(linkedId) : undefined;
  const timing = computeTaskTiming(task, nowMs, linked);
  const telemetry = evaluateTaskTelemetry(task, linked, nowMs);
  if (timing?.severity === "red" || (telemetry?.hasDrift && telemetry.status === "error")) {
    return "red";
  }
  if (timing?.severity === "amber" || telemetry?.hasDrift || task.status === "blocked") {
    return "amber";
  }
  return null;
}

export function summarizeTaskCategories(
  tasks: readonly AgentTaskItem[],
  linkedAgents: ReadonlyMap<string, LinkedAgentSnapshot>,
  nowMs: number,
): CategorySummary[] {
  const buckets = new Map<string, CategorySummary>();
  let categorizedCount = 0;
  const all: CategorySummary = {
    key: CATEGORY_ALL_KEY,
    label: "All",
    total: 0,
    spinning: 0,
    readyToValidate: 0,
    stallSeverity: null,
  };

  for (const task of tasks) {
    if (isArchivedTask(task)) continue;
    const rawCategory = resolveTaskCategory(task);
    if (rawCategory) categorizedCount++;
    const key = rawCategory ?? CATEGORY_OTHER_KEY;
    const label = rawCategory ?? "Other";
    const bucket = buckets.get(key) ?? {
      key,
      label,
      total: 0,
      spinning: 0,
      readyToValidate: 0,
      stallSeverity: null,
    };
    const isSpinning = !isDoneTask(task) && task.status === "in_progress";
    const isReady = isReadyToValidateTask(task);
    const stall = taskStallSeverity(task, linkedAgents, nowMs);

    all.total++;
    bucket.total++;
    if (isSpinning) {
      all.spinning++;
      bucket.spinning++;
    }
    if (isReady) {
      all.readyToValidate++;
      bucket.readyToValidate++;
    }
    all.stallSeverity = higherStall(all.stallSeverity, stall);
    bucket.stallSeverity = higherStall(bucket.stallSeverity, stall);
    buckets.set(key, bucket);
  }

  if (categorizedCount === 0) return [];

  const sorted = [...buckets.values()].sort((left, right) => {
    if (left.key === CATEGORY_OTHER_KEY) return 1;
    if (right.key === CATEGORY_OTHER_KEY) return -1;
    const leftActive = left.spinning + left.readyToValidate;
    const rightActive = right.spinning + right.readyToValidate;
    if (leftActive !== rightActive) return rightActive - leftActive;
    return left.label.localeCompare(right.label);
  });

  return [all, ...sorted];
}

export function filterTasksByCategory(
  tasks: readonly AgentTaskItem[],
  selectedKey: string,
): AgentTaskItem[] {
  if (selectedKey === CATEGORY_ALL_KEY) return [...tasks];
  if (selectedKey === CATEGORY_OTHER_KEY) {
    return tasks.filter((task) => resolveTaskCategory(task) === null);
  }
  return tasks.filter((task) => resolveTaskCategory(task) === selectedKey);
}

export function groupActiveTasksByCategory(
  tasks: readonly AgentTaskItem[],
  linkedAgents: ReadonlyMap<string, LinkedAgentSnapshot>,
  nowMs: number,
): CategoryTaskGroup[] {
  const map = new Map<string, CategoryTaskGroup>();
  for (const task of tasks) {
    const raw = resolveTaskCategory(task);
    const key = raw ?? CATEGORY_OTHER_KEY;
    const label = raw ?? "Other";
    const group = map.get(key) ?? { key, label, tasks: [], spinning: 0, stallSeverity: null };
    group.tasks.push(task);
    if (!isDoneTask(task) && task.status === "in_progress") group.spinning++;
    group.stallSeverity = higherStall(
      group.stallSeverity,
      taskStallSeverity(task, linkedAgents, nowMs),
    );
    map.set(key, group);
  }
  return [...map.values()].sort((left, right) => {
    if (left.key === CATEGORY_OTHER_KEY) return 1;
    if (right.key === CATEGORY_OTHER_KEY) return -1;
    return right.spinning - left.spinning || left.label.localeCompare(right.label);
  });
}

function isSafeHttpUrl(value: string | null): value is string {
  if (!value) return false;
  return /^https?:\/\/\S+$/i.test(value.trim());
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function nonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

function resolveReferenceLabel(
  rec: Record<string, unknown>,
  url: string | null,
  prefix: "#" | "PR #",
): string | null {
  const explicit = nonEmptyString(rec.label);
  if (explicit) return explicit;
  if (typeof rec.number === "number" || typeof rec.number === "string") {
    return `${prefix}${rec.number}`;
  }
  if (!url) return null;
  const matched = url.match(/\/(\d+)(?:[/?#]|$)/)?.[1];
  return `${prefix}${matched ?? "link"}`;
}

function normalizeCiState(raw: unknown): TaskReferenceLink["ciState"] {
  if (typeof raw !== "string") return null;
  const key = raw.toLowerCase();
  if (key === "passing" || key === "success") return "passing";
  if (key === "failing" || key === "failure" || key === "error") return "failing";
  if (key === "pending" || key === "running") return "pending";
  return null;
}

function parseReferenceObject(
  rec: Record<string, unknown>,
  fallbackUrl: string | null,
  prefix: "#" | "PR #",
): TaskReferenceLink | null {
  const rawUrl = nonEmptyString(rec.url);
  const url = isSafeHttpUrl(rawUrl) ? rawUrl : fallbackUrl;
  const label = resolveReferenceLabel(rec, url, prefix);
  if (!label) return null;
  const labels = Array.isArray(rec.labels)
    ? rec.labels.filter(
        (entry): entry is string => typeof entry === "string" && entry.trim().length > 0,
      )
    : [];
  const rawPreview = nonEmptyString(rec.previewImageUrl);
  return {
    label,
    url,
    title: nonEmptyString(rec.title),
    state: nonEmptyString(rec.state),
    labels,
    ciState: normalizeCiState(rec.ciState),
    mergeable: nonEmptyString(rec.mergeable),
    previewImageUrl: isSafeHttpUrl(rawPreview) ? rawPreview : null,
  };
}

function parseReferenceLink(
  rawValue: unknown,
  fallbackUrl: string | null,
  prefix: "#" | "PR #",
): TaskReferenceLink | null {
  const rec = asRecord(rawValue);
  if (rec) return parseReferenceObject(rec, fallbackUrl, prefix);
  let text = "";
  if (typeof rawValue === "number") text = String(rawValue);
  else if (typeof rawValue === "string") text = rawValue.trim();
  if (!text && !fallbackUrl) return null;
  const url = isSafeHttpUrl(text) ? text : fallbackUrl;
  const numberMatch = (url ?? text).match(/(?:issues|pull|pulls)\/(\d+)|^#?(\d+)$/i);
  const num = numberMatch?.[1] ?? numberMatch?.[2];
  const label = num ? `${prefix}${num}` : text || `${prefix}link`;
  return {
    label,
    url,
    title: null,
    state: null,
    labels: [],
    ciState: null,
    mergeable: null,
    previewImageUrl: null,
  };
}

function parseLatestMedia(metadata: AgentTaskItem["metadata"]): TaskMediaSummary | null {
  if (!metadata) return null;
  const raw = metadata.latestMedia;
  const beforeFallback = metadataString(metadata, "beforeMedia");
  const rec = asRecord(raw);
  if (rec) {
    const url = nonEmptyString(rec.url);
    if (!url) return null;
    const beforeUrl = nonEmptyString(rec.beforeUrl) ?? beforeFallback;
    const kind =
      rec.kind === "video" || /\.(mp4|webm|mov|m4v)(?:[?#]|$)/i.test(url) ? "video" : "image";
    return { url, beforeUrl, caption: nonEmptyString(rec.caption), kind };
  }
  const direct = metadataString(metadata, "latestMedia");
  if (!direct) return null;
  const kind = /\.(mp4|webm|mov|m4v)(?:[?#]|$)/i.test(direct) ? "video" : "image";
  return { url: direct, beforeUrl: beforeFallback, caption: null, kind };
}

export function extractTaskLinks(task: AgentTaskItem): TaskLinksSummary {
  const metadata = task.metadata;
  if (!metadata) {
    return { issue: null, pr: null, previewUrl: null, latestMedia: null };
  }
  const issueUrl = metadataString(metadata, "issueUrl");
  const prUrl = metadataString(metadata, "prUrl");
  const issue = parseReferenceLink(metadata.issue, isSafeHttpUrl(issueUrl) ? issueUrl : null, "#");
  const pr = parseReferenceLink(metadata.pr, isSafeHttpUrl(prUrl) ? prUrl : null, "PR #");
  const rawPreview = metadataString(metadata, "previewUrl") ?? metadataString(metadata, "preview");
  const previewUrl = isSafeHttpUrl(rawPreview) ? rawPreview : null;
  const latestMedia = parseLatestMedia(metadata);
  return { issue, pr, previewUrl, latestMedia };
}

export function needsOwnerEyes(
  task: AgentTaskItem,
  options: {
    awaitingOwnerAnswer: boolean;
    linkedAgent?: LinkedAgentSnapshot | null;
    nowMs: number;
  },
): boolean {
  if (isArchivedTask(task)) return false;
  if (isReadyToValidateTask(task)) return true;
  if (isDoneTask(task)) return false;
  if (options.awaitingOwnerAnswer) return true;
  if (task.status === "review" || task.status === "blocked") return true;
  const timing = computeTaskTiming(task, options.nowMs, options.linkedAgent);
  if (timing && timing.severity !== "normal") return true;
  const telemetry = evaluateTaskTelemetry(task, options.linkedAgent, options.nowMs);
  return Boolean(telemetry?.hasDrift);
}

export function countNeedsOwnerEyes(
  tasks: readonly AgentTaskItem[],
  awaitingAnswer: ReadonlySet<string>,
  linkedAgents: ReadonlyMap<string, LinkedAgentSnapshot>,
  nowMs: number,
): number {
  let count = 0;
  for (const task of tasks) {
    const linkedId = extractLinkedAgentId(task);
    const linkedAgent = linkedId ? linkedAgents.get(linkedId) : undefined;
    const awaiting = Boolean(task.id && task.source === "vorteo" && awaitingAnswer.has(task.id));
    if (needsOwnerEyes(task, { awaitingOwnerAnswer: awaiting, linkedAgent, nowMs })) {
      count++;
    }
  }
  return count;
}

const PIPELINE_SPECS: ReadonlyArray<{
  key: PipelineColumnKey;
  label: string;
  tone: PipelineColumn["tone"];
}> = [
  { key: "ready_to_validate", label: "Ready to Validate", tone: "success" },
  { key: "needs_owner", label: "Needs Owner / Blocked", tone: "warning" },
  { key: "in_review", label: "In Review", tone: "muted" },
  { key: "nexus", label: "Nexus Queue & Run", tone: "running" },
  { key: "coding", label: "Coding", tone: "running" },
  { key: "queued", label: "Queued", tone: "muted" },
];

function classifyPipelineColumn(
  task: AgentTaskItem,
  awaitingAnswer: ReadonlySet<string>,
): PipelineColumnKey | null {
  if (isArchivedTask(task)) return null;
  if (isReadyToValidateTask(task)) return "ready_to_validate";
  if (isDoneTask(task)) return null;
  const awaiting = Boolean(task.id && task.source === "vorteo" && awaitingAnswer.has(task.id));
  const stage = deriveTaskStage(task, { awaitingOwnerAnswer: awaiting, isReadyToValidate: false });
  if (
    awaiting ||
    task.status === "blocked" ||
    stage?.kind === "needs_owner" ||
    stage?.kind === "blocked"
  ) {
    return "needs_owner";
  }
  if (task.status === "review" || stage?.kind === "in_review") return "in_review";
  if (stage?.kind === "nexus_queued" || stage?.kind === "nexus_running") return "nexus";
  return task.status === "in_progress" ? "coding" : "queued";
}

export function buildPipelineColumns(
  tasks: readonly AgentTaskItem[],
  awaitingAnswer: ReadonlySet<string>,
): PipelineColumn[] {
  const buckets = new Map<PipelineColumnKey, AgentTaskItem[]>();
  for (const spec of PIPELINE_SPECS) buckets.set(spec.key, []);

  for (const task of tasks) {
    const columnKey = classifyPipelineColumn(task, awaitingAnswer);
    if (columnKey) buckets.get(columnKey)!.push(task);
  }

  const columns: PipelineColumn[] = [];
  for (const spec of PIPELINE_SPECS) {
    const columnTasks = buckets.get(spec.key) ?? [];
    if (columnTasks.length > 0) {
      columns.push({ key: spec.key, label: spec.label, tone: spec.tone, tasks: columnTasks });
    }
  }
  return columns;
}
