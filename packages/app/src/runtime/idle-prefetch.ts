import type { Agent } from "@/stores/session-store";
import { TIMELINE_FETCH_PAGE_SIZE } from "@/timeline/timeline-fetch-policy";

export const IDLE_PREFETCH_MAX_THREADS = 5;
/** A prefetched thread opens straight from this page, so it matches a normal first page. */
export const IDLE_PREFETCH_TIMELINE_LIMIT = TIMELINE_FETCH_PAGE_SIZE;
export const IDLE_PREFETCH_COOLDOWN_MS = 3 * 60_000;
const IDLE_PREFETCH_SPACING_MS = 450;
const IDLE_PREFETCH_INITIAL_DELAY_MS = 600;

export interface SelectIdlePrefetchInput {
  serverId: string;
  agents: ReadonlyMap<string, Agent>;
  pinnedWorkspaceOrder: readonly string[];
  loadedTimelineAgentIds: ReadonlySet<string>;
  recentlyPrefetchedAt: ReadonlyMap<string, number>;
  now: number;
  maxCount?: number;
  cooldownMs?: number;
}

function agentTimestampMs(agent: Agent): number {
  if (agent.updatedAt instanceof Date) return agent.updatedAt.getTime();
  if (agent.createdAt instanceof Date) return agent.createdAt.getTime();
  return 0;
}

function isEligibleForPrefetch(
  agent: Agent,
  loadedTimelineAgentIds: ReadonlySet<string>,
  recentlyPrefetchedAt: ReadonlyMap<string, number>,
  now: number,
  cooldownMs: number,
): boolean {
  if (agent.archivedAt) return false;
  if (loadedTimelineAgentIds.has(agent.id)) return false;
  const lastFetched = recentlyPrefetchedAt.get(agent.id);
  if (lastFetched !== undefined && now - lastFetched < cooldownMs) return false;
  return true;
}

/**
 * Picks up to `maxCount` uncached high-priority threads for background prefetching:
 * first the most recently updated thread in each pinned workspace, then the most recently
 * active threads across the host.
 */
export function selectIdlePrefetchAgentIds(input: SelectIdlePrefetchInput): string[] {
  const maxCount = input.maxCount ?? IDLE_PREFETCH_MAX_THREADS;
  const cooldownMs = input.cooldownMs ?? IDLE_PREFETCH_COOLDOWN_MS;
  if (maxCount <= 0 || input.agents.size === 0) return [];

  const eligible: Agent[] = [];
  for (const agent of input.agents.values()) {
    if (
      isEligibleForPrefetch(
        agent,
        input.loadedTimelineAgentIds,
        input.recentlyPrefetchedAt,
        input.now,
        cooldownMs,
      )
    ) {
      eligible.push(agent);
    }
  }
  if (eligible.length === 0) return [];

  eligible.sort((left, right) => agentTimestampMs(right) - agentTimestampMs(left));

  const selected: string[] = [];
  const selectedIds = new Set<string>();
  const prefix = `${input.serverId}:`;
  const pinnedWorkspaceIds = input.pinnedWorkspaceOrder
    .filter((key) => key.startsWith(prefix))
    .map((key) => key.slice(prefix.length));

  // Priority 1: newest thread in each pinned workspace, preserving pinned order.
  for (const workspaceId of pinnedWorkspaceIds) {
    if (selected.length >= maxCount) break;
    const match = eligible.find(
      (agent) => agent.workspaceId === workspaceId && !selectedIds.has(agent.id),
    );
    if (match) {
      selected.push(match.id);
      selectedIds.add(match.id);
    }
  }

  // Priority 2: fill remaining slots with the most recently active threads overall.
  for (const agent of eligible) {
    if (selected.length >= maxCount) break;
    if (!selectedIds.has(agent.id)) {
      selected.push(agent.id);
      selectedIds.add(agent.id);
    }
  }

  return selected;
}

export interface IdlePrefetchRunnerOptions {
  serverId: string;
  isOnline: () => boolean;
  isVisible: () => boolean;
  isDataSaver: () => boolean;
  selectCandidates: (recentlyPrefetchedAt: ReadonlyMap<string, number>, now: number) => string[];
  prefetchAgent: (agentId: string) => Promise<void>;
  spacingMs?: number;
  initialDelayMs?: number;
  now?: () => number;
}

function waitForIdleSlice(delayMs: number, signal: { cancelled: boolean }): Promise<boolean> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      if (signal.cancelled) {
        resolve(false);
        return;
      }
      if (typeof requestIdleCallback === "function") {
        requestIdleCallback(() => resolve(!signal.cancelled), { timeout: 1_500 });
      } else {
        resolve(!signal.cancelled);
      }
    }, delayMs);
    // Keep reference reachable for tests that use fake timers.
    void timer;
  });
}

const activePrefetchByServer = new Map<string, { cancelled: boolean }>();
const prefetchedAtByServer = new Map<string, Map<string, number>>();

export function cancelIdleThreadPrefetch(serverId: string): void {
  const current = activePrefetchByServer.get(serverId);
  if (current) {
    current.cancelled = true;
    activePrefetchByServer.delete(serverId);
  }
}

export function resetIdlePrefetchStateForTests(): void {
  for (const token of activePrefetchByServer.values()) {
    token.cancelled = true;
  }
  activePrefetchByServer.clear();
  prefetchedAtByServer.clear();
}

/**
 * Schedules a low-priority sequential prefetch of pinned and recently active threads after
 * reconnect hydration finishes. Skips automatically on Data Saver, hidden tabs, or offline hosts.
 */
export function scheduleIdleThreadPrefetch(options: IdlePrefetchRunnerOptions): () => void {
  cancelIdleThreadPrefetch(options.serverId);
  const signal = { cancelled: false };
  activePrefetchByServer.set(options.serverId, signal);

  const spacingMs = options.spacingMs ?? IDLE_PREFETCH_SPACING_MS;
  const initialDelayMs = options.initialDelayMs ?? IDLE_PREFETCH_INITIAL_DELAY_MS;
  const nowFn = options.now ?? Date.now;

  let recentlyPrefetched = prefetchedAtByServer.get(options.serverId);
  if (!recentlyPrefetched) {
    recentlyPrefetched = new Map<string, number>();
    prefetchedAtByServer.set(options.serverId, recentlyPrefetched);
  }

  void (async () => {
    const ready = await waitForIdleSlice(initialDelayMs, signal);
    if (!ready || !options.isOnline() || !options.isVisible() || options.isDataSaver()) {
      return;
    }
    const candidates = options.selectCandidates(recentlyPrefetched, nowFn());
    for (let index = 0; index < candidates.length; index += 1) {
      if (
        signal.cancelled ||
        !options.isOnline() ||
        !options.isVisible() ||
        options.isDataSaver()
      ) {
        return;
      }
      if (index > 0) {
        const nextReady = await waitForIdleSlice(spacingMs, signal);
        if (!nextReady || !options.isOnline() || !options.isVisible() || options.isDataSaver()) {
          return;
        }
      }
      const agentId = candidates[index];
      recentlyPrefetched.set(agentId, nowFn());
      try {
        await options.prefetchAgent(agentId);
      } catch {
        // Prefetch is strictly best-effort; never surface background errors or interrupt the user.
      }
    }
  })().finally(() => {
    if (activePrefetchByServer.get(options.serverId) === signal) {
      activePrefetchByServer.delete(options.serverId);
    }
  });

  return () => {
    signal.cancelled = true;
    if (activePrefetchByServer.get(options.serverId) === signal) {
      activePrefetchByServer.delete(options.serverId);
    }
  };
}
