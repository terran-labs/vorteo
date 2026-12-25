import { useCallback, useContext, useMemo, useRef, useSyncExternalStore } from "react";
import { QueryClientContext } from "@tanstack/react-query";
import { create } from "zustand";
import { shallow } from "zustand/shallow";
import { useStoreWithEqualityFn } from "zustand/traditional";
import { useOptionalToast } from "@/contexts/toast-context";
import {
  ARCHIVE_AGENT_PENDING_QUERY_KEY,
  type ArchiveAgentPendingState,
} from "@/hooks/use-archive-agent";
import type { SidebarWorkspaceEntry } from "@/hooks/use-sidebar-workspaces-list";
import { getHostRuntimeStore } from "@/runtime/host-runtime";
import { useSessionStore, type Agent } from "@/stores/session-store";
import { isWorkspaceRootAgent } from "@/subagents/policies";
import type { SidebarStatusKeyState } from "@/utils/sidebar-agent-state";
import { oldestOwnerWait } from "@/open-questions/long-wait";
import { openQuestionCount } from "@/open-questions/model";
import { buildWorkspaceThreadRows, threadStatusState } from "@/utils/workspace-agent-activity";

/** Agent label key storing the ISO timestamp when a root thread was pinned. */
export const THREAD_PINNED_AT_LABEL = "vorteo.pinned-at";

const SETTLED_OVERRIDE_TTL_MS = 4000;
const EMPTY_PENDING_ARCHIVE_STATE: ArchiveAgentPendingState = {};
const EMPTY_SERVER_PENDING_SET: ReadonlySet<string> = new Set();

export interface PinnedThreadOptimisticEntry {
  pinnedAt: string | null;
  settled: boolean;
}

export interface PinnedSidebarThread {
  /** Stable key `${serverId}:${agentId}`. */
  key: string;
  serverId: string;
  agentId: string;
  workspaceId: string;
  workspaceKey: string;
  projectViewKey: string;
  projectName: string;
  workspaceEntry: SidebarWorkspaceEntry;
  title: string | null;
  state: SidebarStatusKeyState;
  openQuestions: number;
  questionsSince?: string | null;
  pinnedAt: string;
}

export interface ToggleSidebarThreadPinInput {
  serverId: string;
  agentId: string;
  /** Optional explicit override; if omitted, toggles the thread's current effective state. */
  nextPinned?: boolean;
}

export type ToggleSidebarThreadPin = (input: ToggleSidebarThreadPinInput) => void;

interface PinnedThreadOptimisticState {
  overrides: Record<string, PinnedThreadOptimisticEntry>;
  setOptimistic: (threadKey: string, pinnedAt: string | null) => void;
  markSettled: (threadKey: string, expectedPinnedAt: string | null) => void;
  clearOptimistic: (threadKey: string) => void;
  reset: () => void;
}

const settledCleanupTimers = new Map<string, ReturnType<typeof setTimeout>>();

function clearSettledTimer(threadKey: string): void {
  const timer = settledCleanupTimers.get(threadKey);
  if (timer) {
    clearTimeout(timer);
    settledCleanupTimers.delete(threadKey);
  }
}

export const usePinnedThreadOptimisticStore = create<PinnedThreadOptimisticState>((set) => ({
  overrides: {},
  setOptimistic: (threadKey, pinnedAt) => {
    clearSettledTimer(threadKey);
    set((state) => ({
      overrides: {
        ...state.overrides,
        [threadKey]: { pinnedAt, settled: false },
      },
    }));
  },
  markSettled: (threadKey, expectedPinnedAt) => {
    clearSettledTimer(threadKey);
    set((state) => {
      const current = state.overrides[threadKey];
      if (!current || current.pinnedAt !== expectedPinnedAt) {
        return state;
      }
      return {
        overrides: {
          ...state.overrides,
          [threadKey]: { ...current, settled: true },
        },
      };
    });
    const timer = setTimeout(() => {
      settledCleanupTimers.delete(threadKey);
      usePinnedThreadOptimisticStore.getState().clearOptimistic(threadKey);
    }, SETTLED_OVERRIDE_TTL_MS);
    settledCleanupTimers.set(threadKey, timer);
  },
  clearOptimistic: (threadKey) => {
    clearSettledTimer(threadKey);
    set((state) => {
      if (!(threadKey in state.overrides)) {
        return state;
      }
      const next = { ...state.overrides };
      delete next[threadKey];
      return { overrides: next };
    });
  },
  reset: () => {
    for (const timer of settledCleanupTimers.values()) {
      clearTimeout(timer);
    }
    settledCleanupTimers.clear();
    set({ overrides: {} });
  },
}));

export function toThreadPinKey(serverId: string, agentId: string): string {
  return `${serverId}:${agentId}`;
}

export function readThreadPinnedAtLabel(
  labels: Readonly<Record<string, string>> | null | undefined,
): string | null {
  const raw = labels?.[THREAD_PINNED_AT_LABEL];
  if (typeof raw !== "string") {
    return null;
  }
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : null;
}

/** A workspace's own thread: no parent, a parent gone or archived, or a parent elsewhere. */
function isTopLevelThread(agent: Agent, agents: ReadonlyMap<string, Agent> | undefined): boolean {
  if (!agent.parentAgentId) return true;
  const parent = agents?.get(agent.parentAgentId);
  return !parent || Boolean(parent.archivedAt) || isWorkspaceRootAgent(agent, parent);
}

function getPinnableThread(
  agents: ReadonlyMap<string, Agent> | undefined,
  agentId: string,
): Agent | undefined {
  const agent = agents?.get(agentId);
  if (!agent?.workspaceId || agent.archivedAt) return undefined;
  return isTopLevelThread(agent, agents) ? agent : undefined;
}

export function resolveEffectiveThreadPinnedAt(input: {
  serverId: string;
  agentId: string;
  serverPinnedAt: string | null;
  overrides?: Readonly<Record<string, PinnedThreadOptimisticEntry>>;
}): string | null {
  const override = input.overrides?.[toThreadPinKey(input.serverId, input.agentId)];
  if (!override) {
    return input.serverPinnedAt;
  }
  // Once settled and the daemon broadcast matches the expected pinned/unpinned state, prefer the
  // authoritative server value (e.g. exact persisted timestamp).
  if (override.settled && (input.serverPinnedAt !== null) === (override.pinnedAt !== null)) {
    return input.serverPinnedAt;
  }
  return override.pinnedAt;
}

function pendingArchiveSetForServer(
  pendingArchiveState: ArchiveAgentPendingState,
  serverId: string,
): ReadonlySet<string> {
  const prefix = `${serverId}:`;
  let ids: Set<string> | null = null;
  for (const key of Object.keys(pendingArchiveState)) {
    if (!key.startsWith(prefix)) continue;
    const agentId = key.slice(prefix.length);
    if (!agentId) continue;
    ids ??= new Set();
    ids.add(agentId);
  }
  return ids ?? EMPTY_SERVER_PENDING_SET;
}

/**
 * Pure projection of pinned root threads across visible workspaces, ordered most-recently-pinned
 * first. Archived threads and threads pending undoable archive are automatically hidden.
 */
export function collectPinnedSidebarThreads(input: {
  agentsByServerId: ReadonlyMap<string, ReadonlyMap<string, Agent>>;
  workspaceEntriesByKey: ReadonlyMap<string, SidebarWorkspaceEntry>;
  pendingArchiveState?: ArchiveAgentPendingState;
  optimisticOverrides?: Readonly<Record<string, PinnedThreadOptimisticEntry>>;
}): PinnedSidebarThread[] {
  const {
    agentsByServerId,
    workspaceEntriesByKey,
    pendingArchiveState = EMPTY_PENDING_ARCHIVE_STATE,
    optimisticOverrides,
  } = input;

  if (agentsByServerId.size === 0 || workspaceEntriesByKey.size === 0) {
    return [];
  }

  const pinned: PinnedSidebarThread[] = [];
  const threadRowLookupCache = new Map<
    string,
    ReadonlyMap<string, ReturnType<typeof buildWorkspaceThreadRows>[number]>
  >();

  for (const [serverId, agents] of agentsByServerId) {
    if (agents.size === 0) continue;
    const pendingForServer = pendingArchiveSetForServer(pendingArchiveState, serverId);

    for (const agent of agents.values()) {
      if (agent.archivedAt || !agent.workspaceId) continue;
      if (pendingForServer.has(agent.id)) continue;

      const pinnedAt = resolveEffectiveThreadPinnedAt({
        serverId,
        agentId: agent.id,
        serverPinnedAt: readThreadPinnedAtLabel(agent.labels),
        overrides: optimisticOverrides,
      });
      if (!pinnedAt) continue;

      const workspaceKey = `${serverId}:${agent.workspaceId}`;
      const workspaceEntry = workspaceEntriesByKey.get(workspaceKey);
      if (!workspaceEntry) continue;

      let rowByAgentId = threadRowLookupCache.get(workspaceKey);
      if (!rowByAgentId) {
        const rows = buildWorkspaceThreadRows(agents, agent.workspaceId, pendingForServer);
        rowByAgentId = new Map(rows.map((row) => [row.agentId, row]));
        threadRowLookupCache.set(workspaceKey, rowByAgentId);
      }
      // The workspace thread rows follow the shared root rule, which leaves out a
      // thread whose parent is archived or missing; such a thread still pins by its own state.
      const listed = rowByAgentId.get(agent.id);
      if (!listed && !isTopLevelThread(agent, agents)) continue;
      const threadRow = listed ?? {
        title: agent.title ?? null,
        state: threadStatusState(agents, agent),
        openQuestions: openQuestionCount(agent.questions),
        questionsSince: oldestOwnerWait(agent.questions),
      };

      pinned.push({
        key: toThreadPinKey(serverId, agent.id),
        serverId,
        agentId: agent.id,
        workspaceId: agent.workspaceId,
        workspaceKey,
        projectViewKey: workspaceEntry.projectViewKey,
        projectName: workspaceEntry.projectName,
        workspaceEntry,
        title: threadRow.title,
        state: threadRow.state,
        openQuestions: threadRow.openQuestions,
        questionsSince: threadRow.questionsSince,
        pinnedAt,
      });
    }
  }

  pinned.sort(
    (left, right) =>
      pinnedTime(right.pinnedAt) - pinnedTime(left.pinnedAt) ||
      left.agentId.localeCompare(right.agentId),
  );
  return pinned;
}

/** Newest pins lead; a pin time that is not a date sorts last rather than first. */
function pinnedTime(pinnedAt: string): number {
  const time = Date.parse(pinnedAt);
  return Number.isNaN(time) ? Number.NEGATIVE_INFINITY : time;
}

function samePinnedSidebarThread(item: PinnedSidebarThread, other: PinnedSidebarThread): boolean {
  return (
    item.key === other.key &&
    item.workspaceKey === other.workspaceKey &&
    item.projectViewKey === other.projectViewKey &&
    item.projectName === other.projectName &&
    // The rest of the entry follows every thread of the workspace, and no pinned row shows it.
    item.workspaceEntry.title === other.workspaceEntry.title &&
    item.workspaceEntry.workspaceDirectoryLabel === other.workspaceEntry.workspaceDirectoryLabel &&
    item.title === other.title &&
    item.state === other.state &&
    item.openQuestions === other.openQuestions &&
    item.questionsSince === other.questionsSince &&
    item.pinnedAt === other.pinnedAt
  );
}

/** Keeps the previous list, and every thread in it that shows the same, so only changed rows redraw. */
export function keepUnchangedThreads(
  previous: readonly PinnedSidebarThread[],
  next: readonly PinnedSidebarThread[],
): readonly PinnedSidebarThread[] {
  const previousByKey = new Map(previous.map((thread) => [thread.key, thread]));
  const kept = next.map((thread) => {
    const before = previousByKey.get(thread.key);
    return before && samePinnedSidebarThread(before, thread) ? before : thread;
  });
  return shallow(previous, kept) ? previous : kept;
}

const NOOP_SUBSCRIBE = () => () => {};

function useOptionalPendingArchiveState(): ArchiveAgentPendingState {
  const queryClient = useContext(QueryClientContext);
  const subscribe = useCallback(
    (onStoreChange: () => void) => {
      if (!queryClient) return NOOP_SUBSCRIBE();
      return queryClient.getQueryCache().subscribe((event) => {
        const key = event.query.queryKey;
        if (Array.isArray(key) && key[0] === ARCHIVE_AGENT_PENDING_QUERY_KEY[0]) {
          onStoreChange();
        }
      });
    },
    [queryClient],
  );
  const getSnapshot = useCallback((): ArchiveAgentPendingState => {
    if (!queryClient) return EMPTY_PENDING_ARCHIVE_STATE;
    return (
      queryClient.getQueryData<ArchiveAgentPendingState>(ARCHIVE_AGENT_PENDING_QUERY_KEY) ??
      EMPTY_PENDING_ARCHIVE_STATE
    );
  }, [queryClient]);
  return useSyncExternalStore(subscribe, getSnapshot, () => EMPTY_PENDING_ARCHIVE_STATE);
}

export function usePinnedSidebarThreads(
  workspaceEntriesByKey: ReadonlyMap<string, SidebarWorkspaceEntry>,
): readonly PinnedSidebarThread[] {
  const previousRef = useRef<readonly PinnedSidebarThread[]>([]);
  const serverIds = useMemo(
    () =>
      Array.from(
        new Set(Array.from(workspaceEntriesByKey.values(), (entry) => entry.serverId)),
      ).sort(),
    [workspaceEntriesByKey],
  );
  const agentMaps = useStoreWithEqualityFn(
    useSessionStore,
    (state) => serverIds.map((serverId) => state.sessions[serverId]?.agents ?? null),
    shallow,
  );
  const pendingArchiveState = useOptionalPendingArchiveState();
  const optimisticOverrides = usePinnedThreadOptimisticStore((state) => state.overrides);

  return useMemo(() => {
    const agentsByServerId = new Map<string, ReadonlyMap<string, Agent>>();
    for (let index = 0; index < serverIds.length; index += 1) {
      const serverId = serverIds[index];
      const agents = agentMaps[index];
      if (serverId && agents) {
        agentsByServerId.set(serverId, agents);
      }
    }
    const next = collectPinnedSidebarThreads({
      agentsByServerId,
      workspaceEntriesByKey,
      pendingArchiveState,
      optimisticOverrides,
    });
    previousRef.current = keepUnchangedThreads(previousRef.current, next);
    return previousRef.current;
  }, [agentMaps, optimisticOverrides, pendingArchiveState, serverIds, workspaceEntriesByKey]);
}

export function useThreadPinState(
  serverId: string,
  agentId: string,
): {
  canPin: boolean;
  isPinned: boolean;
  pinnedAt: string | null;
} {
  const threadKey = toThreadPinKey(serverId, agentId);
  const serverSnapshot = useStoreWithEqualityFn(
    useSessionStore,
    (state) => {
      const agent = getPinnableThread(state.sessions[serverId]?.agents, agentId);
      return {
        canPin: Boolean(agent),
        serverPinnedAt: readThreadPinnedAtLabel(agent?.labels),
      };
    },
    shallow,
  );
  const override = usePinnedThreadOptimisticStore((state) => state.overrides[threadKey]);
  const pinnedAt = useMemo(
    () =>
      override
        ? resolveEffectiveThreadPinnedAt({
            serverId,
            agentId,
            serverPinnedAt: serverSnapshot.serverPinnedAt,
            overrides: { [threadKey]: override },
          })
        : serverSnapshot.serverPinnedAt,
    [agentId, override, serverId, serverSnapshot.serverPinnedAt, threadKey],
  );
  return {
    canPin: serverSnapshot.canPin,
    isPinned: serverSnapshot.canPin && pinnedAt !== null,
    pinnedAt: serverSnapshot.canPin ? pinnedAt : null,
  };
}

const pendingThreadKeys = new Set<string>();

/** What pinning needs from outside the stores: the host to write to, a way to show a failure, the clock. */
export interface SidebarThreadPinDeps {
  getClient: (serverId: string) => {
    updateAgent: (agentId: string, update: { labels: Record<string, string> }) => Promise<unknown>;
  } | null;
  showError: (message: string) => void;
  now: () => Date;
}

/**
 * Pins or unpins a top-level thread: the change shows at once, is written as a label on the
 * thread, and is reverted with a message if the write fails. A thread already being written is
 * left alone. Resolves when the write has settled.
 */
export async function toggleSidebarThreadPin(
  { serverId, agentId, nextPinned }: ToggleSidebarThreadPinInput,
  deps: SidebarThreadPinDeps,
): Promise<void> {
  const threadKey = toThreadPinKey(serverId, agentId);
  if (pendingThreadKeys.has(threadKey)) return;
  const agent = getPinnableThread(useSessionStore.getState().sessions[serverId]?.agents, agentId);
  if (!agent) return;

  const currentlyPinned =
    resolveEffectiveThreadPinnedAt({
      serverId,
      agentId,
      serverPinnedAt: readThreadPinnedAtLabel(agent.labels),
      overrides: usePinnedThreadOptimisticStore.getState().overrides,
    }) !== null;
  const targetPinned = nextPinned ?? !currentlyPinned;
  const optimisticPinnedAt = targetPinned ? deps.now().toISOString() : null;

  pendingThreadKeys.add(threadKey);
  usePinnedThreadOptimisticStore.getState().setOptimistic(threadKey, optimisticPinnedAt);
  try {
    const client = deps.getClient(serverId);
    if (!client) throw new Error("Host is disconnected");
    await client.updateAgent(agentId, {
      labels: { [THREAD_PINNED_AT_LABEL]: optimisticPinnedAt ?? "" },
    });
    const latestAgent = useSessionStore.getState().sessions[serverId]?.agents.get(agentId) ?? null;
    if ((readThreadPinnedAtLabel(latestAgent?.labels) !== null) === targetPinned) {
      usePinnedThreadOptimisticStore.getState().clearOptimistic(threadKey);
    } else {
      usePinnedThreadOptimisticStore.getState().markSettled(threadKey, optimisticPinnedAt);
    }
  } catch (error) {
    usePinnedThreadOptimisticStore.getState().clearOptimistic(threadKey);
    const fallbackMessage = targetPinned ? "Failed to pin thread" : "Failed to unpin thread";
    deps.showError(error instanceof Error ? error.message : fallbackMessage);
  } finally {
    pendingThreadKeys.delete(threadKey);
  }
}

export function useSidebarThreadPinController(): ToggleSidebarThreadPin {
  const toast = useOptionalToast();
  return useCallback(
    (input: ToggleSidebarThreadPinInput) => {
      void toggleSidebarThreadPin(input, {
        getClient: (serverId) => getHostRuntimeStore().getClient(serverId),
        showError: (message) => toast?.error(message),
        now: () => new Date(),
      });
    },
    [toast],
  );
}
