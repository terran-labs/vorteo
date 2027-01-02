import type { AgentTaskItem } from "@getpaseo/protocol/agent-types";
import type { Agent, WorkspaceDescriptor } from "@/stores/session-store";
import {
  CATEGORY_ALL_KEY,
  computeTaskTiming,
  deriveTaskStage,
  evaluateTaskTelemetry,
  extractLinkedAgentId,
  extractTaskLinks,
  isArchivedTask,
  isReadyToValidateTask,
  needsOwnerEyes,
  resolveTaskCategory,
  type CategorySummary,
  type LinkedAgentSnapshot,
  type TaskAgentTelemetry,
  type TaskLinksSummary,
  type TaskStageDescriptor,
  type TaskStageKind,
  type TaskTimingSummary,
} from "@/task-checklist/monitor-model";
import { isDoneTask, stepsAwaitingAnswers } from "@/task-checklist/plan-order";

export type GlobalTaskViewMode = "bridge" | "wallboard" | "gantt";
export type GlobalTaskSourceScope = "managed" | "all";
export type GlobalHostTrust = "host" | "dev";

export interface GlobalSessionSource {
  serverId: string;
  hostLabel: string;
  hostname?: string | null;
  supportsArchive: boolean;
  supportsPagination: boolean;
  agents: ReadonlyMap<string, Agent>;
  agentDetails: ReadonlyMap<string, Agent>;
  workspaces: ReadonlyMap<
    string,
    Partial<WorkspaceDescriptor> & {
      id?: string;
      workspaceId?: string;
      name?: string | null;
      title?: string | null;
      projectDisplayName?: string | null;
      projectCustomName?: string | null;
      projectName?: string | null;
      projectId?: string | null;
      projectSystem?: unknown;
      systemMembership?: unknown;
      systemManaged?: boolean;
      archivedAt?: string | Date | null;
    }
  >;
}

export interface GlobalTaskRow {
  /** Guard 4: composite key guaranteed unique across hosts, threads, sources, and indices. */
  key: string;
  serverId: string;
  hostLabel: string;
  /** Guard 6: Host vs Dev trust provenance badge. */
  trust: GlobalHostTrust;
  showHostBadge: boolean;
  agentId: string;
  agentTitle: string;
  workspaceId: string | null;
  projectKey: string;
  projectName: string;
  /** Guard 5: Vorto System / system-managed threads stay visible with a System badge. */
  isSystemManaged: boolean;
  provider: string;
  providerLabel: string;
  task: AgentTaskItem;
  stage: TaskStageDescriptor;
  timing: TaskTimingSummary | null;
  telemetry: TaskAgentTelemetry | null;
  links: TaskLinksSummary;
  categoryKey: string;
  categoryLabel: string;
  readyToValidate: boolean;
  archived: boolean;
  needsEyes: boolean;
  linkedAgentId: string | null;
  isManaged: boolean;
  supportsArchive: boolean;
  supportsPagination: boolean;
  hasTaskTimestamp: boolean;
  activityMs: number;
  sortRank: number;
}

export interface GlobalProjectSummary {
  key: string;
  label: string;
  count: number;
  spinning: number;
  readyToValidate: number;
  isSystemManaged: boolean;
}

export interface GlobalStageSummary {
  kind: TaskStageKind;
  label: string;
  count: number;
}

export interface GlobalProviderSummary {
  key: string;
  label: string;
  count: number;
}

export interface GlobalWireEvent {
  id: string;
  timestampMs: number;
  tag: string;
  tone: "success" | "accent" | "warning" | "danger" | "neutral";
  headline: string;
  serverId: string;
  agentId: string;
  projectName: string;
}

export interface GlobalWallboardColumn {
  key: "coding" | "nexus_queued" | "nexus_running" | "releases_review";
  title: string;
  rows: GlobalTaskRow[];
}

export interface GlobalGanttSwimlane {
  /** Strictly intra-thread swimlane key `${serverId}:${agentId}` (Guard 4). */
  key: string;
  serverId: string;
  agentId: string;
  agentTitle: string;
  projectName: string;
  hostLabel: string;
  trust: GlobalHostTrust;
  showHostBadge: boolean;
  isSystemManaged: boolean;
  tasks: AgentTaskItem[];
  linkedAgents: ReadonlyMap<string, LinkedAgentSnapshot>;
  awaitingAnswer: ReadonlySet<string>;
}

export interface GlobalTaskFilters {
  sourceScope: GlobalTaskSourceScope;
  projectKey: string;
  categoryKey: string;
  stageKind: TaskStageKind | "all";
  providerKey: string;
  needsEyesOnly: boolean;
  searchQuery: string;
}

export interface GlobalTaskState {
  rows: GlobalTaskRow[];
  projects: GlobalProjectSummary[];
  categories: CategorySummary[];
  stages: GlobalStageSummary[];
  providers: GlobalProviderSummary[];
  wireEvents: GlobalWireEvent[];
  readyToValidateCount: number;
  archivedCount: number;
  completedHistoryCount: number;
  needsEyesCount: number;
  hasMultipleHosts: boolean;
  archivedSources: Array<{
    serverId: string;
    agentId: string;
    agentTitle: string;
    projectKey: string;
    projectName: string;
    hostLabel: string;
    trust: GlobalHostTrust;
    archivedCount: number;
    supportsArchive: boolean;
  }>;
}

export const GLOBAL_ALL_KEY = "__all__";
const FALLBACK_STAGE: TaskStageDescriptor = {
  kind: "queued",
  label: "Queued",
  variant: "muted",
};

function normalizeCategoryKey(label: string): string {
  const slug = label
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return slug || "general";
}

/** Guard 4: composite key `${serverId}:${agentId}:${source}:${id}` never collides across threads/hosts. */
export function compositeTaskKey(
  serverId: string,
  agentId: string,
  task: AgentTaskItem,
  index: number,
): string {
  return `${serverId}:${agentId}:${task.source ?? "provider"}:${task.id ?? index}`;
}

/** Guard 6: classify Dev/container hosts separately from the trusted native Host. */
export function inferHostTrust(hostLabel: string, hostname?: string | null): GlobalHostTrust {
  const combined = `${hostLabel} ${hostname ?? ""}`.toLowerCase();
  if (/\b(dev|container|docker|sandbox)\b/.test(combined)) return "dev";
  return "host";
}

function formatProviderLabel(provider: string | undefined): string {
  if (!provider) return "Agent";
  const lower = provider.toLowerCase();
  if (lower.includes("claude")) return "Claude";
  if (lower.includes("codex") || lower.includes("openai")) return "Codex";
  if (lower.includes("antigravity") || lower.includes("gemini")) return "Gemini";
  if (lower.includes("opencode")) return "OpenCode";
  return provider.charAt(0).toUpperCase() + provider.slice(1);
}

function resolveLinkedStatus(agent: Agent): LinkedAgentSnapshot["status"] {
  if (agent.status === "error") return "error";
  if (agent.status === "running" || agent.turn.phase === "open") return "running";
  if (agent.pendingPermissions.length > 0) return "waiting";
  return "idle";
}

function toLinkedSnapshot(agent: Agent): LinkedAgentSnapshot {
  const usage = agent.lastUsage;
  let contextPct: number | null = null;
  if (
    usage &&
    typeof usage.contextWindowUsedTokens === "number" &&
    typeof usage.contextWindowMaxTokens === "number" &&
    usage.contextWindowMaxTokens > 0
  ) {
    contextPct = Math.min(
      100,
      Math.round((usage.contextWindowUsedTokens / usage.contextWindowMaxTokens) * 100),
    );
  }
  return {
    agentId: agent.id,
    title: agent.title ?? null,
    providerLabel: formatProviderLabel(agent.provider),
    status: resolveLinkedStatus(agent),
    contextPct,
    createdAtMs: agent.createdAt.getTime(),
    lastActivityAtMs: agent.updatedAt.getTime(),
  };
}

function parseIsoMs(iso: string | undefined): number {
  if (!iso) return 0;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : 0;
}

function rowSortRank(row: {
  readyToValidate: boolean;
  needsEyes: boolean;
  timing: TaskTimingSummary | null;
  stage: TaskStageDescriptor;
  task: AgentTaskItem;
}): number {
  if (row.readyToValidate) return 0;
  if (row.timing?.severity === "red") return 1;
  if (row.needsEyes) return 2;
  if (row.timing?.severity === "amber") return 3;
  if (row.task.status === "in_progress") return 4;
  if (row.task.status === "review") return 5;
  if (row.task.status === "blocked") return 6;
  return 7;
}

function isSystemManagedAgent(
  agent: Agent,
  workspace:
    | {
        projectDisplayName?: string | null;
        projectCustomName?: string | null;
        projectName?: string | null;
        name?: string | null;
        projectSystem?: unknown;
        systemMembership?: unknown;
        systemManaged?: boolean;
      }
    | undefined,
): boolean {
  if (workspace?.systemManaged || workspace?.projectSystem || workspace?.systemMembership) {
    return true;
  }
  const projectName = (
    workspace?.projectCustomName ??
    workspace?.projectDisplayName ??
    workspace?.projectName ??
    workspace?.name ??
    ""
  ).toLowerCase();
  if (projectName.includes("vorteo system")) return true;
  const labels = agent.labels;
  if (labels && (labels["vorteo.system"] === "true" || labels["paseo.system"] === "true")) {
    return true;
  }
  return false;
}

function resolveProjectInfo(
  agent: Agent,
  workspace:
    | {
        name?: string | null;
        title?: string | null;
        projectDisplayName?: string | null;
        projectCustomName?: string | null;
        projectName?: string | null;
        projectId?: string | null;
        projectSystem?: unknown;
        systemMembership?: unknown;
        systemManaged?: boolean;
      }
    | undefined,
): { projectKey: string; projectName: string; isSystemManaged: boolean } {
  const system = isSystemManagedAgent(agent, workspace);
  const rawName =
    workspace?.projectCustomName?.trim() ||
    workspace?.projectDisplayName?.trim() ||
    workspace?.projectName?.trim() ||
    workspace?.title?.trim() ||
    workspace?.name?.trim() ||
    (system ? "Vorteo System" : "General");
  const key = workspace?.projectId?.trim() || normalizeCategoryKey(rawName);
  return { projectKey: key, projectName: rawName, isSystemManaged: system };
}

function wireEventFromRow(row: GlobalTaskRow): GlobalWireEvent | null {
  if (!row.hasTaskTimestamp) return null;
  const ts = row.activityMs;
  if (ts <= 0) return null;
  if (row.readyToValidate) {
    return {
      id: `wire:${row.key}`,
      timestampMs: ts,
      tag: row.links.previewUrl ? "PREVIEW" : "READY",
      tone: "success",
      headline: `${row.task.text} ready to validate`,
      serverId: row.serverId,
      agentId: row.agentId,
      projectName: row.projectName,
    };
  }
  if (row.timing?.severity === "red" || row.timing?.severity === "amber") {
    return {
      id: `wire:${row.key}`,
      timestampMs: ts,
      tag: "STALLED",
      tone: row.timing.severity === "red" ? "danger" : "warning",
      headline: `${row.task.text} (${row.timing.label})`,
      serverId: row.serverId,
      agentId: row.agentId,
      projectName: row.projectName,
    };
  }
  if (row.task.status === "in_progress") {
    return {
      id: `wire:${row.key}`,
      timestampMs: ts,
      tag: row.stage.label.toUpperCase(),
      tone: "accent",
      headline: row.task.activeForm || row.task.text,
      serverId: row.serverId,
      agentId: row.agentId,
      projectName: row.projectName,
    };
  }
  return null;
}

function mergeSessionAgents(session: GlobalSessionSource): Map<string, Agent> {
  const merged = new Map<string, Agent>();
  // Live directory agents win over potentially stale agentDetails entries.
  for (const [id, detail] of session.agentDetails) merged.set(id, detail);
  for (const [id, agent] of session.agents) merged.set(id, agent);
  return merged;
}

function buildLinkedMap(agents: ReadonlyMap<string, Agent>): Map<string, LinkedAgentSnapshot> {
  const map = new Map<string, LinkedAgentSnapshot>();
  for (const [id, agent] of agents) {
    map.set(id, toLinkedSnapshot(agent));
  }
  return map;
}

function summarizeGlobalCategories(rows: readonly GlobalTaskRow[]): CategorySummary[] {
  const groups = new Map<string, CategorySummary>();
  let totalSpinning = 0;
  let totalReady = 0;
  let overallStall: "red" | "amber" | null = null;

  for (const row of rows) {
    const isSpinning = row.task.status === "in_progress";
    const rawSeverity = row.timing?.severity ?? null;
    const severity: "red" | "amber" | null =
      rawSeverity === "red" || rawSeverity === "amber" ? rawSeverity : null;
    if (isSpinning) totalSpinning += 1;
    if (row.readyToValidate) totalReady += 1;
    if (severity === "red" || (severity === "amber" && overallStall !== "red")) {
      overallStall = severity;
    }

    const existing = groups.get(row.categoryKey);
    if (existing) {
      existing.total += 1;
      if (isSpinning) existing.spinning += 1;
      if (row.readyToValidate) existing.readyToValidate += 1;
      if (severity === "red" || (severity === "amber" && existing.stallSeverity !== "red")) {
        existing.stallSeverity = severity;
      }
    } else {
      groups.set(row.categoryKey, {
        key: row.categoryKey,
        label: row.categoryLabel,
        total: 1,
        spinning: isSpinning ? 1 : 0,
        readyToValidate: row.readyToValidate ? 1 : 0,
        stallSeverity: severity,
      });
    }
  }

  const ordered = Array.from(groups.values()).sort((a, b) => {
    if (a.label === "General") return 1;
    if (b.label === "General") return -1;
    return b.spinning - a.spinning || b.readyToValidate - a.readyToValidate || b.total - a.total;
  });

  return [
    {
      key: CATEGORY_ALL_KEY,
      label: "All Tasks",
      total: rows.length,
      spinning: totalSpinning,
      readyToValidate: totalReady,
      stallSeverity: overallStall,
    },
    ...ordered,
  ];
}

function summarizeProjects(rows: readonly GlobalTaskRow[]): GlobalProjectSummary[] {
  const map = new Map<string, GlobalProjectSummary>();
  for (const row of rows) {
    const isSpinning = row.task.status === "in_progress";
    const existing = map.get(row.projectKey);
    if (existing) {
      existing.count += 1;
      if (isSpinning) existing.spinning += 1;
      if (row.readyToValidate) existing.readyToValidate += 1;
      if (row.isSystemManaged) existing.isSystemManaged = true;
    } else {
      map.set(row.projectKey, {
        key: row.projectKey,
        label: row.projectName,
        count: 1,
        spinning: isSpinning ? 1 : 0,
        readyToValidate: row.readyToValidate ? 1 : 0,
        isSystemManaged: row.isSystemManaged,
      });
    }
  }
  return Array.from(map.values()).sort(
    (a, b) => b.spinning - a.spinning || b.count - a.count || a.label.localeCompare(b.label),
  );
}

function summarizeStages(rows: readonly GlobalTaskRow[]): GlobalStageSummary[] {
  const map = new Map<TaskStageKind, GlobalStageSummary>();
  for (const row of rows) {
    const existing = map.get(row.stage.kind);
    if (existing) existing.count += 1;
    else map.set(row.stage.kind, { kind: row.stage.kind, label: row.stage.label, count: 1 });
  }
  return Array.from(map.values()).sort((a, b) => b.count - a.count);
}

function summarizeProviders(rows: readonly GlobalTaskRow[]): GlobalProviderSummary[] {
  const map = new Map<string, GlobalProviderSummary>();
  for (const row of rows) {
    const key = row.providerLabel.toLowerCase();
    const existing = map.get(key);
    if (existing) existing.count += 1;
    else map.set(key, { key, label: row.providerLabel, count: 1 });
  }
  return Array.from(map.values()).sort((a, b) => b.count - a.count);
}

function buildGlobalTaskRow(params: {
  session: GlobalSessionSource;
  agent: Agent;
  task: AgentTaskItem;
  index: number;
  trust: GlobalHostTrust;
  hasMultipleHosts: boolean;
  projectKey: string;
  projectName: string;
  isSystemManaged: boolean;
  agentTitle: string;
  providerLabel: string;
  linkedMap: ReadonlyMap<string, LinkedAgentSnapshot>;
  awaitingAnswer: ReadonlySet<string>;
  nowMs: number;
}): GlobalTaskRow {
  const {
    session,
    agent,
    task,
    index,
    trust,
    hasMultipleHosts,
    projectKey,
    projectName,
    isSystemManaged,
    agentTitle,
    providerLabel,
    linkedMap,
    awaitingAnswer,
    nowMs,
  } = params;
  const isManaged = task.source === "vorteo";
  const readyToValidate = isReadyToValidateTask(task);
  const linkedAgentId = extractLinkedAgentId(task);
  const linkedAgent = linkedAgentId ? linkedMap.get(linkedAgentId) : undefined;
  const awaiting = Boolean(task.id && isManaged && awaitingAnswer.has(task.id));
  const stage =
    deriveTaskStage(task, {
      awaitingOwnerAnswer: awaiting,
      isReadyToValidate: readyToValidate,
    }) ?? FALLBACK_STAGE;
  const timing = computeTaskTiming(task, nowMs, linkedAgent);
  const telemetry = evaluateTaskTelemetry(task, linkedAgent, nowMs);
  const links = extractTaskLinks(task);
  const rawCategory = resolveTaskCategory(task) ?? "General";
  const categoryKey = normalizeCategoryKey(rawCategory);
  const needsEyes = needsOwnerEyes(task, {
    awaitingOwnerAnswer: awaiting,
    linkedAgent,
    nowMs,
  });
  const taskActivityMs = Math.max(
    parseIsoMs(task.completedAt),
    parseIsoMs(task.updatedAt),
    parseIsoMs(task.startedAt),
    parseIsoMs(task.createdAt),
  );
  const hasTaskTimestamp = taskActivityMs > 0;
  const activityMs = hasTaskTimestamp ? taskActivityMs : agent.updatedAt.getTime();

  return {
    key: compositeTaskKey(session.serverId, agent.id, task, index),
    serverId: session.serverId,
    hostLabel: session.hostLabel,
    trust,
    showHostBadge: hasMultipleHosts || trust === "dev",
    agentId: agent.id,
    agentTitle,
    workspaceId: agent.workspaceId ?? null,
    projectKey,
    projectName,
    isSystemManaged,
    provider: agent.provider,
    providerLabel: telemetry?.providerLabel ?? providerLabel,
    task,
    stage,
    timing,
    telemetry,
    links,
    categoryKey,
    categoryLabel: rawCategory,
    readyToValidate,
    archived: false,
    needsEyes,
    linkedAgentId,
    isManaged,
    supportsArchive: session.supportsArchive,
    supportsPagination: session.supportsPagination,
    hasTaskTimestamp,
    activityMs,
    sortRank: rowSortRank({ readyToValidate, needsEyes, timing, stage, task }),
  };
}

function classifyGlobalTask(
  task: AgentTaskItem | undefined,
  sourceScope: GlobalTaskSourceScope,
): "skip" | "archived" | "completed_history" | "active" {
  if (!task) return "skip";
  if (isArchivedTask(task)) return "archived";
  if (isDoneTask(task) && !isReadyToValidateTask(task)) return "completed_history";
  if (sourceScope === "managed" && task.source !== "vorteo") return "skip";
  return "active";
}

function collectAgentIntoState(params: {
  session: GlobalSessionSource;
  agent: Agent;
  trust: GlobalHostTrust;
  hasMultipleHosts: boolean;
  linkedMap: ReadonlyMap<string, LinkedAgentSnapshot>;
  nowMs: number;
  sourceScope: GlobalTaskSourceScope;
  rows: GlobalTaskRow[];
  wireEvents: GlobalWireEvent[];
  archivedSources: GlobalTaskState["archivedSources"];
}): { archived: number; completedHistory: number } {
  const {
    session,
    agent,
    trust,
    hasMultipleHosts,
    linkedMap,
    nowMs,
    sourceScope,
    rows,
    wireEvents,
    archivedSources,
  } = params;
  if (agent.archivedAt) return { archived: 0, completedHistory: 0 };
  const workspace = agent.workspaceId ? session.workspaces.get(agent.workspaceId) : undefined;
  if (workspace?.archivedAt) return { archived: 0, completedHistory: 0 };

  const { projectKey, projectName, isSystemManaged } = resolveProjectInfo(agent, workspace);
  const awaitingAnswer = stepsAwaitingAnswers(agent.questions);
  const agentTitle = agent.title?.trim() || "Untitled thread";
  const providerLabel = formatProviderLabel(agent.provider);
  const tasks = agent.tasks ?? [];

  let inlineArchived = 0;
  let inlineCompletedHistory = 0;
  for (let index = 0; index < tasks.length; index++) {
    const task = tasks[index];
    const kind = classifyGlobalTask(task, sourceScope);
    if (kind === "archived") {
      inlineArchived += 1;
      continue;
    }
    if (kind === "completed_history") {
      inlineCompletedHistory += 1;
      continue;
    }
    if (kind !== "active" || !task) continue;

    const row = buildGlobalTaskRow({
      session,
      agent,
      task,
      index,
      trust,
      hasMultipleHosts,
      projectKey,
      projectName,
      isSystemManaged,
      agentTitle,
      providerLabel,
      linkedMap,
      awaitingAnswer,
      nowMs,
    });
    rows.push(row);
    const wire = wireEventFromRow(row);
    if (wire) wireEvents.push(wire);
  }

  const threadArchived = Math.max(inlineArchived, agent.taskHistoryCounts?.archived ?? 0);
  if (threadArchived > 0) {
    archivedSources.push({
      serverId: session.serverId,
      agentId: agent.id,
      agentTitle,
      projectKey,
      projectName,
      hostLabel: session.hostLabel,
      trust,
      archivedCount: threadArchived,
      supportsArchive: session.supportsArchive,
    });
  }
  return {
    archived: threadArchived,
    completedHistory: Math.max(inlineCompletedHistory, agent.taskHistoryCounts?.completed ?? 0),
  };
}

/**
 * Aggregates live tasks across every connected host and unarchived thread into a single
 * unified `GlobalTaskRow[]` store, respecting all 6 scaling and provenance guards.
 */
export function collectGlobalTaskState(
  sessions: readonly GlobalSessionSource[],
  nowMs: number,
  sourceScope: GlobalTaskSourceScope,
): GlobalTaskState {
  const hasMultipleHosts = sessions.length > 1;
  const rows: GlobalTaskRow[] = [];
  const wireEvents: GlobalWireEvent[] = [];
  const archivedSources: GlobalTaskState["archivedSources"] = [];
  let archivedCount = 0;
  let completedHistoryCount = 0;

  for (const session of sessions) {
    const trust = inferHostTrust(session.hostLabel, session.hostname);
    const mergedAgents = mergeSessionAgents(session);
    const linkedMap = buildLinkedMap(mergedAgents);

    for (const agent of mergedAgents.values()) {
      const counts = collectAgentIntoState({
        session,
        agent,
        trust,
        hasMultipleHosts,
        linkedMap,
        nowMs,
        sourceScope,
        rows,
        wireEvents,
        archivedSources,
      });
      archivedCount += counts.archived;
      completedHistoryCount += counts.completedHistory;
    }
  }

  rows.sort((a, b) => a.sortRank - b.sortRank || b.activityMs - a.activityMs);
  wireEvents.sort((a, b) => b.timestampMs - a.timestampMs);

  const readyToValidateCount = rows.filter((row) => row.readyToValidate).length;
  const needsEyesCount = rows.filter((row) => row.needsEyes).length;

  return {
    rows,
    projects: summarizeProjects(rows),
    categories: summarizeGlobalCategories(rows),
    stages: summarizeStages(rows),
    providers: summarizeProviders(rows),
    wireEvents: wireEvents.slice(0, 24),
    readyToValidateCount,
    archivedCount,
    completedHistoryCount,
    needsEyesCount,
    hasMultipleHosts,
    archivedSources,
  };
}

/** Applies top-bar project, category, stage, provider, inbox, and text filters. */
export function filterGlobalTaskRows(
  rows: readonly GlobalTaskRow[],
  filters: GlobalTaskFilters,
): GlobalTaskRow[] {
  const query = filters.searchQuery.trim().toLowerCase();
  return rows.filter((row) => {
    if (filters.projectKey !== GLOBAL_ALL_KEY && row.projectKey !== filters.projectKey) {
      return false;
    }
    if (filters.categoryKey !== CATEGORY_ALL_KEY && row.categoryKey !== filters.categoryKey) {
      return false;
    }
    if (filters.stageKind !== "all" && row.stage.kind !== filters.stageKind) {
      return false;
    }
    if (
      filters.providerKey !== GLOBAL_ALL_KEY &&
      row.providerLabel.toLowerCase() !== filters.providerKey
    ) {
      return false;
    }
    if (filters.needsEyesOnly && !row.needsEyes) {
      return false;
    }
    if (query) {
      const hay =
        `${row.task.text} ${row.task.activeForm ?? ""} ${row.projectName} ${row.agentTitle} ${row.categoryLabel} ${row.links.issue?.label ?? ""} ${row.links.pr?.label ?? ""}`.toLowerCase();
      if (!hay.includes(query)) return false;
    }
    return true;
  });
}

/** Builds the 4 balanced ship-stage columns for dedicated-monitor Wallboard mode. */
export function buildWallboardColumns(rows: readonly GlobalTaskRow[]): GlobalWallboardColumn[] {
  const coding: GlobalTaskRow[] = [];
  const queued: GlobalTaskRow[] = [];
  const running: GlobalTaskRow[] = [];
  const releases: GlobalTaskRow[] = [];

  for (const row of rows) {
    if (row.readyToValidate) continue;
    const kind = row.stage.kind;
    if (kind === "nexus_queued") {
      queued.push(row);
    } else if (kind === "nexus_running") {
      running.push(row);
    } else if (
      kind === "live_in_preview" ||
      kind === "in_review" ||
      kind === "needs_owner" ||
      kind === "blocked"
    ) {
      releases.push(row);
    } else {
      coding.push(row);
    }
  }

  return [
    { key: "coding", title: "Coding", rows: coding },
    { key: "nexus_queued", title: "Nexus Queued", rows: queued },
    { key: "nexus_running", title: "Nexus Running", rows: running },
    { key: "releases_review", title: "Review & Blocked", rows: releases },
  ];
}

/**
 * Guard 4: builds strictly intra-thread Gantt swimlanes keyed by `${serverId}:${agentId}`
 * so `blockedBy` arrows never cross thread or host boundaries.
 */
export function buildGlobalGanttSwimlanes(
  rows: readonly GlobalTaskRow[],
  sessions: readonly GlobalSessionSource[],
): GlobalGanttSwimlane[] {
  // Hoist merged agent maps and linked snapshots once per host (O(threads) instead of O(threads^2)).
  const hostData = new Map<
    string,
    { merged: Map<string, Agent>; linked: Map<string, LinkedAgentSnapshot> }
  >();
  for (const session of sessions) {
    const merged = mergeSessionAgents(session);
    hostData.set(session.serverId, { merged, linked: buildLinkedMap(merged) });
  }
  const emptyLinked = new Map<string, LinkedAgentSnapshot>();
  const lanes = new Map<string, GlobalGanttSwimlane>();

  for (const row of rows) {
    const laneKey = `${row.serverId}:${row.agentId}`;
    let lane = lanes.get(laneKey);
    if (!lane) {
      const host = hostData.get(row.serverId);
      const agent = host?.merged.get(row.agentId);
      lane = {
        key: laneKey,
        serverId: row.serverId,
        agentId: row.agentId,
        agentTitle: row.agentTitle,
        projectName: row.projectName,
        hostLabel: row.hostLabel,
        trust: row.trust,
        showHostBadge: row.showHostBadge,
        isSystemManaged: row.isSystemManaged,
        tasks: [],
        linkedAgents: host?.linked ?? emptyLinked,
        awaitingAnswer: stepsAwaitingAnswers(agent?.questions),
      };
      lanes.set(laneKey, lane);
    }
    lane.tasks.push(row.task);
  }

  return Array.from(lanes.values()).sort((a, b) => b.tasks.length - a.tasks.length);
}

/** True when a media URL points to a .glb or .gltf 3D model asset. */
export function isModelMediaUrl(url: string | undefined): boolean {
  if (!url) return false;
  return /\.(glb|gltf)(?:[?#]|$)/i.test(url);
}
