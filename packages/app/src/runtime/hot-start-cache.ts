import { isWeb } from "@/constants/platform";
import { isDemoSession } from "@/demo/mode";
import { isIsolatedDemoPreview } from "@/demo/preview";
import {
  normalizeProjectDescriptor,
  type Agent,
  type ProjectDescriptor,
  type WorkspaceDescriptor,
} from "@/stores/session-store";
import { isUnreconciledLocalUserMessage, type StreamItem } from "@/types/stream";
import {
  REPLICA_ROW_SCHEMA_VERSION,
  deserializeAgent,
  deserializeTimelineItem,
  isTrustedStoredAgent,
  isTrustedStoredProject,
  isTrustedStoredTimelineItem,
  isTrustedStoredWorkspace,
  restoreWorkspace,
  serializeAgent,
  serializeProject,
  serializeTimelineItem,
  serializeWorkspace,
  utf8ByteLength,
  type StoredAgent,
  type StoredProject,
  type StoredTimelineItem,
  type StoredWorkspace,
} from "@/runtime/replica-cache/codec";

export const HOT_START_SNAPSHOT_STORAGE_KEY = "@vorteo:hot-start-snapshot:v1";
export const HOT_START_SNAPSHOT_VERSION = 1;
export const HOT_START_MAX_BYTES = 48 * 1024;
export const HOT_START_WRITE_DEBOUNCE_MS = 1_500;
export const HOT_START_MAX_WORKSPACES = 25;
export const HOT_START_MAX_AGENTS = 40;
export const HOT_START_MAX_TIMELINE_ITEMS = 10;
const HOT_START_MAX_SINGLE_TIMELINE_ITEM_BYTES = 4 * 1024;
const HOT_START_MAX_TIMELINE_SECTION_BYTES = 10 * 1024;

export interface HotStartStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export interface HotStartCaptureInput {
  workspaces: ReadonlyMap<string, WorkspaceDescriptor>;
  projects: ReadonlyMap<string, ProjectDescriptor>;
  agents: ReadonlyMap<string, Agent>;
  focusedAgentId?: string | null;
  activeTimeline?: {
    agentId: string;
    items: readonly StreamItem[];
  } | null;
}

export interface HotStartHostSnapshot {
  workspaces: Map<string, WorkspaceDescriptor>;
  projects: Map<string, ProjectDescriptor>;
  agents: Map<string, Agent>;
  activeTimeline?: {
    agentId: string;
    items: StreamItem[];
  };
}

interface StoredHotStartTimeline {
  agentId: string;
  items: StoredTimelineItem[];
}

interface StoredHotStartHostSnapshot {
  savedAt: string;
  workspaces: StoredWorkspace[];
  projects: StoredProject[];
  agents: StoredAgent[];
  activeTimeline?: StoredHotStartTimeline;
}

interface StoredHotStartEnvelope {
  v: number;
  rowVersion: number;
  servers: Record<string, StoredHotStartHostSnapshot>;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function resolveDefaultWebStorage(): HotStartStorage | null {
  if (!isWeb) return null;
  if (isDemoSession() || isIsolatedDemoPreview) return null;
  try {
    if (typeof window === "undefined" || !window.localStorage) return null;
    return window.localStorage;
  } catch {
    return null;
  }
}

function workspaceActivityTimestamp(workspace: WorkspaceDescriptor): number {
  return Math.max(
    workspace.lastUserMessageAt?.getTime() ?? 0,
    workspace.statusEnteredAt?.getTime() ?? 0,
    workspace.createdAt?.getTime() ?? 0,
  );
}

function workspaceStatusPriority(status: WorkspaceDescriptor["status"]): number {
  switch (status) {
    case "needs_input":
      return 4;
    case "running":
      return 3;
    case "attention":
      return 2;
    case "failed":
      return 1;
    case "done":
      return 0;
  }
}

function hasOpenQuestion(agent: Agent): boolean {
  return Boolean(agent.questions?.some((question) => question.status === "open"));
}

function agentPriorityTier(agent: Agent, focusedAgentId: string | null | undefined): number {
  if (focusedAgentId && agent.id === focusedAgentId) return 5;
  if (hasOpenQuestion(agent)) return 4;
  if (agent.pendingPermissions.length > 0 || agent.requiresAttention) return 3;
  if (agent.status === "running" || agent.turn.phase === "open") return 2;
  return 1;
}

function agentActivityTimestamp(agent: Agent): number {
  return Math.max(
    agent.lastActivityAt.getTime(),
    agent.updatedAt.getTime(),
    agent.lastUserMessageAt?.getTime() ?? 0,
  );
}

function selectTopWorkspaces(
  workspaces: ReadonlyMap<string, WorkspaceDescriptor>,
  focusedWorkspaceId: string | null,
): WorkspaceDescriptor[] {
  const candidates = Array.from(workspaces.values()).filter((workspace) => !workspace.archivingAt);
  candidates.sort((left, right) => {
    const leftFocused = focusedWorkspaceId !== null && left.id === focusedWorkspaceId ? 1 : 0;
    const rightFocused = focusedWorkspaceId !== null && right.id === focusedWorkspaceId ? 1 : 0;
    if (leftFocused !== rightFocused) return rightFocused - leftFocused;

    const leftPinned = left.pinnedAt ? 1 : 0;
    const rightPinned = right.pinnedAt ? 1 : 0;
    if (leftPinned !== rightPinned) return rightPinned - leftPinned;

    const leftStatus = workspaceStatusPriority(left.status);
    const rightStatus = workspaceStatusPriority(right.status);
    if (leftStatus !== rightStatus) return rightStatus - leftStatus;

    return workspaceActivityTimestamp(right) - workspaceActivityTimestamp(left);
  });
  return candidates.slice(0, HOT_START_MAX_WORKSPACES);
}

function selectProjectsForWorkspaces(
  projects: ReadonlyMap<string, ProjectDescriptor>,
  selectedWorkspaces: readonly WorkspaceDescriptor[],
): ProjectDescriptor[] {
  const selected: ProjectDescriptor[] = [];
  const seen = new Set<string>();
  for (const workspace of selectedWorkspaces) {
    if (seen.has(workspace.projectId)) continue;
    const project = projects.get(workspace.projectId);
    if (project) {
      seen.add(project.projectId);
      selected.push(project);
    }
  }
  // Include a bounded set of remaining (e.g. empty) projects so project headers appear at t=0ms.
  for (const project of projects.values()) {
    if (selected.length >= HOT_START_MAX_WORKSPACES) break;
    if (seen.has(project.projectId)) continue;
    seen.add(project.projectId);
    selected.push(project);
  }
  return selected;
}

function selectTopAgents(
  agents: ReadonlyMap<string, Agent>,
  focusedAgentId: string | null | undefined,
): Agent[] {
  const active = Array.from(agents.values()).filter((agent) => !agent.archivedAt);
  active.sort((left, right) => {
    const leftTier = agentPriorityTier(left, focusedAgentId);
    const rightTier = agentPriorityTier(right, focusedAgentId);
    if (leftTier !== rightTier) return rightTier - leftTier;
    return agentActivityTimestamp(right) - agentActivityTimestamp(left);
  });
  return active.slice(0, HOT_START_MAX_AGENTS);
}

function sanitizeHotStartAgent(agent: Agent, isFocused: boolean): StoredAgent {
  const stored = serializeAgent(agent);
  const openQuestions = stored.snapshot.questions?.filter((question) => question.status === "open");
  // Drop bulky non-first-paint history (`journal`, closed questions) so 40 agents fit comfortably
  // under the 48 KB cap; IndexedDB enriches the full snapshot a few tens of ms later.
  const snapshot: StoredAgent["snapshot"] = {
    ...stored.snapshot,
    journal: undefined,
    questions: openQuestions && openQuestions.length > 0 ? openQuestions : undefined,
    triageQuestions: undefined,
    tasks: isFocused ? stored.snapshot.tasks : undefined,
  };
  return {
    ...stored,
    snapshot,
  };
}

function sanitizeHotStartTimeline(
  activeTimeline: HotStartCaptureInput["activeTimeline"],
): StoredHotStartTimeline | undefined {
  if (!activeTimeline || !activeTimeline.agentId || activeTimeline.items.length === 0) {
    return undefined;
  }
  const canonical = activeTimeline.items.filter(
    (item) => item.kind !== "user_message" || !isUnreconciledLocalUserMessage(item),
  );
  const recent = canonical.slice(-HOT_START_MAX_TIMELINE_ITEMS);
  const serialized: StoredTimelineItem[] = [];
  let sectionBytes = 0;
  // Walk newest-first so we keep the latest messages within the timeline byte slice.
  for (let index = recent.length - 1; index >= 0; index -= 1) {
    const item = recent[index];
    if (!item) continue;
    const storedItem = serializeTimelineItem(item);
    if (!storedItem) continue;
    const itemBytes = utf8ByteLength(JSON.stringify(storedItem));
    if (itemBytes > HOT_START_MAX_SINGLE_TIMELINE_ITEM_BYTES) continue;
    if (sectionBytes + itemBytes > HOT_START_MAX_TIMELINE_SECTION_BYTES) break;
    sectionBytes += itemBytes;
    serialized.unshift(storedItem);
  }
  if (serialized.length === 0) return undefined;
  return {
    agentId: activeTimeline.agentId,
    items: serialized,
  };
}

function buildStoredHostSnapshot(input: HotStartCaptureInput): StoredHotStartHostSnapshot {
  const focusedAgent = input.focusedAgentId ? input.agents.get(input.focusedAgentId) : undefined;
  const focusedWorkspaceId = focusedAgent?.workspaceId ?? null;
  const workspaces = selectTopWorkspaces(input.workspaces, focusedWorkspaceId);
  const projects = selectProjectsForWorkspaces(input.projects, workspaces);
  const agents = selectTopAgents(input.agents, input.focusedAgentId);
  const activeTimeline = sanitizeHotStartTimeline(input.activeTimeline);
  return {
    savedAt: new Date().toISOString(),
    workspaces: workspaces.map(serializeWorkspace),
    projects: projects.map(serializeProject),
    agents: agents.map((agent) => sanitizeHotStartAgent(agent, agent.id === input.focusedAgentId)),
    ...(activeTimeline ? { activeTimeline } : {}),
  };
}

function pruneUnreferencedProjects(host: StoredHotStartHostSnapshot): void {
  const workspaceProjectIds = new Set(host.workspaces.map((workspace) => workspace.projectId));
  host.projects = host.projects.filter((project) => workspaceProjectIds.has(project.projectId));
}

function trimHostSnapshotStep(host: StoredHotStartHostSnapshot): boolean {
  // 1. Strip optional secondary fields from agents before dropping any rows or timeline items.
  let strippedAny = false;
  for (const agent of host.agents) {
    if (
      agent.snapshot.tasks !== undefined ||
      agent.snapshot.resultSummary !== undefined ||
      agent.snapshot.goalState !== undefined ||
      agent.snapshot.historyLookup !== undefined ||
      agent.snapshot.lastUsage !== undefined ||
      agent.projectPlacement !== null
    ) {
      agent.snapshot.tasks = undefined;
      agent.snapshot.resultSummary = undefined;
      agent.snapshot.goalState = undefined;
      agent.snapshot.historyLookup = undefined;
      agent.snapshot.lastUsage = undefined;
      agent.projectPlacement = null;
      strippedAny = true;
    }
  }
  if (strippedAny) return true;
  // 2. Drop lowest-priority tail agents (keeping the top 20) before sacrificing the active timeline.
  if (host.agents.length > 20) {
    const excess = host.agents.length - 20;
    const dropCount = Math.min(excess, Math.max(1, Math.ceil(excess / 2)));
    host.agents.splice(host.agents.length - dropCount, dropCount);
    return true;
  }
  // 3. Drop lowest-priority tail workspaces (keeping the top 15) before sacrificing the active timeline.
  if (host.workspaces.length > 15) {
    const excess = host.workspaces.length - 15;
    const dropCount = Math.min(excess, Math.max(1, Math.ceil(excess / 2)));
    host.workspaces.splice(host.workspaces.length - dropCount, dropCount);
    pruneUnreferencedProjects(host);
    return true;
  }
  // 4. Trim oldest timeline items if still over budget.
  if (host.activeTimeline && host.activeTimeline.items.length > 0) {
    host.activeTimeline.items.shift();
    if (host.activeTimeline.items.length === 0) {
      delete host.activeTimeline;
    }
    return true;
  }
  // 5. Drop remaining lowest-priority agents.
  if (host.agents.length > 0) {
    const dropCount = Math.max(1, Math.ceil(host.agents.length / 4));
    host.agents.splice(host.agents.length - dropCount, dropCount);
    return true;
  }
  // 6. Drop remaining lowest-priority workspaces.
  if (host.workspaces.length > 0) {
    const dropCount = Math.max(1, Math.ceil(host.workspaces.length / 4));
    host.workspaces.splice(host.workspaces.length - dropCount, dropCount);
    pruneUnreferencedProjects(host);
    return true;
  }
  // 7. Drop any remaining projects.
  if (host.projects.length > 0) {
    host.projects.pop();
    return true;
  }
  return false;
}

function fitEnvelopeToMaxBytes(
  envelope: StoredHotStartEnvelope,
  priorityServerId: string | null,
  maxBytes: number,
): string | null {
  let serialized = JSON.stringify(envelope);
  if (utf8ByteLength(serialized) <= maxBytes) return serialized;

  // Trim non-priority hosts (oldest savedAt first) before trimming the active host.
  const serverIds = Object.keys(envelope.servers).sort((left, right) => {
    if (left === priorityServerId) return 1;
    if (right === priorityServerId) return -1;
    const leftSaved = envelope.servers[left]?.savedAt ?? "";
    const rightSaved = envelope.servers[right]?.savedAt ?? "";
    return leftSaved.localeCompare(rightSaved);
  });

  for (const serverId of serverIds) {
    const host = envelope.servers[serverId];
    if (!host) continue;
    while (utf8ByteLength(serialized) > maxBytes) {
      if (!trimHostSnapshotStep(host)) {
        if (serverId !== priorityServerId) {
          delete envelope.servers[serverId];
        }
        serialized = JSON.stringify(envelope);
        break;
      }
      serialized = JSON.stringify(envelope);
    }
    if (utf8ByteLength(serialized) <= maxBytes) return serialized;
  }

  return utf8ByteLength(serialized) <= maxBytes ? serialized : null;
}

function readEnvelopeFromStorage(storage: HotStartStorage): StoredHotStartEnvelope | null {
  let raw: string | null = null;
  try {
    raw = storage.getItem(HOT_START_SNAPSHOT_STORAGE_KEY);
  } catch {
    return null;
  }
  if (!raw) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (
      !isPlainObject(parsed) ||
      parsed.v !== HOT_START_SNAPSHOT_VERSION ||
      parsed.rowVersion !== REPLICA_ROW_SCHEMA_VERSION ||
      !isPlainObject(parsed.servers)
    ) {
      try {
        storage.removeItem(HOT_START_SNAPSHOT_STORAGE_KEY);
      } catch {
        // Ignore storage cleanup errors in restricted environments.
      }
      return null;
    }
    return parsed as unknown as StoredHotStartEnvelope;
  } catch {
    try {
      storage.removeItem(HOT_START_SNAPSHOT_STORAGE_KEY);
    } catch {
      // Ignore storage cleanup errors in restricted environments.
    }
    return null;
  }
}

function hydrateEntityMap<Stored, Hydrated>(
  rawList: unknown,
  guard: (candidate: unknown) => candidate is Stored,
  hydrate: (stored: Stored) => Hydrated,
  getId: (hydrated: Hydrated) => string,
): Map<string, Hydrated> {
  const result = new Map<string, Hydrated>();
  if (!Array.isArray(rawList)) return result;
  for (const candidate of rawList) {
    if (!guard(candidate)) continue;
    try {
      const hydrated = hydrate(candidate);
      result.set(getId(hydrated), hydrated);
    } catch {
      // Skip corrupt entry rather than failing the whole snapshot.
    }
  }
  return result;
}

const hotStartTimelineItems = new WeakSet<StreamItem>();

/**
 * True for a message painted from the startup copy that nothing live has changed since: a live
 * update replaces the item. The fuller saved copy may drop these; live messages it must keep.
 */
export function isHotStartTimelineItem(item: StreamItem): boolean {
  return hotStartTimelineItems.has(item);
}

function hydrateHotStartTimeline(rawTimeline: unknown): HotStartHostSnapshot["activeTimeline"] {
  if (
    !isPlainObject(rawTimeline) ||
    typeof rawTimeline.agentId !== "string" ||
    rawTimeline.agentId.length === 0 ||
    !Array.isArray(rawTimeline.items)
  ) {
    return undefined;
  }
  const items: StreamItem[] = [];
  for (const candidate of rawTimeline.items) {
    if (!isTrustedStoredTimelineItem(candidate)) continue;
    try {
      const item = deserializeTimelineItem(candidate);
      hotStartTimelineItems.add(item);
      items.push(item);
    } catch {
      // Skip corrupt timeline entry.
    }
  }
  return items.length > 0 ? { agentId: rawTimeline.agentId, items } : undefined;
}

function hydrateHostSnapshot(serverId: string, rawHost: unknown): HotStartHostSnapshot | null {
  if (!isPlainObject(rawHost)) return null;
  const workspaces = hydrateEntityMap(
    rawHost.workspaces,
    isTrustedStoredWorkspace,
    restoreWorkspace,
    (workspace) => workspace.id,
  );
  const projects = hydrateEntityMap(
    rawHost.projects,
    isTrustedStoredProject,
    normalizeProjectDescriptor,
    (project) => project.projectId,
  );
  const agents = hydrateEntityMap(
    rawHost.agents,
    isTrustedStoredAgent,
    (stored) => deserializeAgent(serverId, stored),
    (agent) => agent.id,
  );
  const activeTimeline = hydrateHotStartTimeline(rawHost.activeTimeline);

  if (workspaces.size === 0 && projects.size === 0 && agents.size === 0 && !activeTimeline) {
    return null;
  }

  return {
    workspaces,
    projects,
    agents,
    ...(activeTimeline ? { activeTimeline } : {}),
  };
}

export interface HotStartCacheOptions {
  storage?: () => HotStartStorage | null;
  maxBytes?: number;
  debounceMs?: number;
}

export class HotStartCache {
  private readonly resolveStorage: () => HotStartStorage | null;
  private readonly maxBytes: number;
  private readonly debounceMs: number;
  private readonly hostCaptures = new Map<string, () => HotStartCaptureInput | null>();
  private readonly pendingCaptures = new Map<string, () => HotStartCaptureInput | null>();
  private writeTimer: ReturnType<typeof setTimeout> | null = null;
  private unbindLifecycleFlush: (() => void) | null = null;

  constructor(options: HotStartCacheOptions = {}) {
    this.resolveStorage = options.storage ?? resolveDefaultWebStorage;
    this.maxBytes = Math.max(options.maxBytes ?? HOT_START_MAX_BYTES, 0);
    this.debounceMs = Math.max(options.debounceMs ?? HOT_START_WRITE_DEBOUNCE_MS, 0);
  }

  /** Registers the live capture callback for a host so timeline/directory writes can trigger refreshes. */
  registerHostCapture(serverId: string, capture: () => HotStartCaptureInput | null): void {
    if (!serverId) return;
    this.hostCaptures.set(serverId, capture);
  }

  /** Unregisters a host capture callback when its DirectorySync instance is disposed. */
  unregisterHostCapture(serverId: string, capture?: () => HotStartCaptureInput | null): void {
    if (!serverId) return;
    if (capture && this.hostCaptures.get(serverId) !== capture) return;
    this.hostCaptures.delete(serverId);
    if (capture && this.pendingCaptures.get(serverId) === capture) {
      this.pendingCaptures.delete(serverId);
    }
  }

  /** Synchronously reads the bounded hot-start snapshot for one host on web. */
  readHostSync(serverId: string): HotStartHostSnapshot | null {
    if (!serverId) return null;
    const storage = this.resolveStorage();
    if (!storage) return null;
    const envelope = readEnvelopeFromStorage(storage);
    if (!envelope) return null;
    const rawHost = envelope.servers[serverId];
    if (!rawHost) return null;
    return hydrateHostSnapshot(serverId, rawHost);
  }

  /** Schedules a debounced (~1500ms) write for `serverId`. No-op on native / unavailable storage. */
  scheduleWrite(serverId: string, capture?: () => HotStartCaptureInput | null): void {
    if (!serverId) return;
    const resolvedCapture = capture ?? this.hostCaptures.get(serverId);
    if (!resolvedCapture) return;
    if (!this.resolveStorage()) return;
    this.ensureLifecycleFlushBound();
    this.pendingCaptures.set(serverId, resolvedCapture);
    if (this.writeTimer !== null) return;
    this.writeTimer = setTimeout(() => {
      this.writeTimer = null;
      this.flushNow();
    }, this.debounceMs);
  }

  private ensureLifecycleFlushBound(): void {
    if (this.unbindLifecycleFlush) return;
    const win =
      typeof window !== "undefined" && typeof window.addEventListener === "function"
        ? window
        : null;
    const doc =
      typeof document !== "undefined" && typeof document.addEventListener === "function"
        ? document
        : null;
    if (!win && !doc) return;
    const onPageHide = () => {
      this.flushNow();
    };
    const onVisibilityChange = () => {
      if (doc?.visibilityState === "hidden") {
        this.flushNow();
      }
    };
    win?.addEventListener("pagehide", onPageHide);
    doc?.addEventListener("visibilitychange", onVisibilityChange);
    this.unbindLifecycleFlush = () => {
      win?.removeEventListener("pagehide", onPageHide);
      doc?.removeEventListener("visibilitychange", onVisibilityChange);
    };
  }

  /** Immediately persists a single host snapshot (mainly for tests or explicit flush). */
  writeHostSync(serverId: string, input: HotStartCaptureInput): boolean {
    if (!serverId) return false;
    const storage = this.resolveStorage();
    if (!storage) return false;
    const existing = readEnvelopeFromStorage(storage) ?? {
      v: HOT_START_SNAPSHOT_VERSION,
      rowVersion: REPLICA_ROW_SCHEMA_VERSION,
      servers: {},
    };
    existing.servers[serverId] = buildStoredHostSnapshot(input);
    return this.persistEnvelope(storage, existing, serverId);
  }

  /** Flushes all debounced host captures immediately. */
  flushNow(): boolean {
    if (this.writeTimer !== null) {
      clearTimeout(this.writeTimer);
      this.writeTimer = null;
    }
    if (this.pendingCaptures.size === 0) return false;
    const captures = Array.from(this.pendingCaptures.entries());
    this.pendingCaptures.clear();
    const storage = this.resolveStorage();
    if (!storage) return false;
    const envelope = readEnvelopeFromStorage(storage) ?? {
      v: HOT_START_SNAPSHOT_VERSION,
      rowVersion: REPLICA_ROW_SCHEMA_VERSION,
      servers: {},
    };
    let lastServerId: string | null = null;
    let updated = false;
    for (const [serverId, capture] of captures) {
      const input = capture();
      if (!input) continue;
      if (
        input.workspaces.size === 0 &&
        input.projects.size === 0 &&
        input.agents.size === 0 &&
        !input.activeTimeline
      ) {
        if (Object.hasOwn(envelope.servers, serverId)) {
          delete envelope.servers[serverId];
          updated = true;
        }
        continue;
      }
      envelope.servers[serverId] = buildStoredHostSnapshot(input);
      lastServerId = serverId;
      updated = true;
    }
    if (!updated) return false;
    if (Object.keys(envelope.servers).length === 0) {
      try {
        storage.removeItem(HOT_START_SNAPSHOT_STORAGE_KEY);
      } catch {
        // Ignore storage errors.
      }
      return true;
    }
    return this.persistEnvelope(storage, envelope, lastServerId);
  }

  /** Removes persisted hot-start entries for hosts no longer in the active registry. */
  retainHosts(activeServerIds: ReadonlySet<string>): void {
    for (const serverId of this.hostCaptures.keys()) {
      if (!activeServerIds.has(serverId)) this.hostCaptures.delete(serverId);
    }
    for (const serverId of this.pendingCaptures.keys()) {
      if (!activeServerIds.has(serverId)) this.pendingCaptures.delete(serverId);
    }
    if (this.pendingCaptures.size === 0 && this.writeTimer !== null) {
      clearTimeout(this.writeTimer);
      this.writeTimer = null;
    }
    const storage = this.resolveStorage();
    if (!storage) return;
    const envelope = readEnvelopeFromStorage(storage);
    if (!envelope) return;
    let changed = false;
    for (const serverId of Object.keys(envelope.servers)) {
      if (!activeServerIds.has(serverId)) {
        delete envelope.servers[serverId];
        changed = true;
      }
    }
    if (!changed) return;
    if (Object.keys(envelope.servers).length === 0) {
      try {
        storage.removeItem(HOT_START_SNAPSHOT_STORAGE_KEY);
      } catch {
        // Ignore storage errors.
      }
      return;
    }
    this.persistEnvelope(storage, envelope, null);
  }

  /** Rekeys a host's persisted hot-start snapshot when its serverId is reconciled. */
  reconcileServerId(oldServerId: string, newServerId: string): void {
    if (!oldServerId || !newServerId || oldServerId === newServerId) return;
    const capture = this.hostCaptures.get(oldServerId);
    if (capture) {
      this.hostCaptures.delete(oldServerId);
      this.hostCaptures.set(newServerId, capture);
    }
    const pending = this.pendingCaptures.get(oldServerId);
    if (pending) {
      this.pendingCaptures.delete(oldServerId);
      this.pendingCaptures.set(newServerId, pending);
    }
    const storage = this.resolveStorage();
    if (!storage) return;
    const envelope = readEnvelopeFromStorage(storage);
    if (!envelope || !Object.hasOwn(envelope.servers, oldServerId)) return;
    envelope.servers[newServerId] = envelope.servers[oldServerId]!;
    delete envelope.servers[oldServerId];
    this.persistEnvelope(storage, envelope, newServerId);
  }

  /** Cancels any pending timer and clears queued captures without touching storage. */
  reset(): void {
    if (this.writeTimer !== null) {
      clearTimeout(this.writeTimer);
      this.writeTimer = null;
    }
    this.unbindLifecycleFlush?.();
    this.unbindLifecycleFlush = null;
    this.pendingCaptures.clear();
    this.hostCaptures.clear();
  }

  private persistEnvelope(
    storage: HotStartStorage,
    envelope: StoredHotStartEnvelope,
    priorityServerId: string | null,
  ): boolean {
    const payload = fitEnvelopeToMaxBytes(envelope, priorityServerId, this.maxBytes);
    if (payload === null) {
      try {
        storage.removeItem(HOT_START_SNAPSHOT_STORAGE_KEY);
      } catch {
        // Ignore storage errors.
      }
      return false;
    }
    try {
      storage.setItem(HOT_START_SNAPSHOT_STORAGE_KEY, payload);
      return true;
    } catch {
      // QuotaExceededError / private browsing: fail silently without crashing the app.
      return false;
    }
  }
}

export const hotStartCache = new HotStartCache();

export function readHotStartSnapshotSync(serverId: string): HotStartHostSnapshot | null {
  return hotStartCache.readHostSync(serverId);
}

export function resetHotStartCacheForTest(): void {
  hotStartCache.reset();
}
