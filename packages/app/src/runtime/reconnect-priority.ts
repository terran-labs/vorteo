import { useSyncExternalStore } from "react";

/**
 * Maximum time low-priority post-connect RPCs wait for critical directory hydration
 * before being released anyway so background data can never starve.
 */
export const DEFERRED_HYDRATION_MAX_WAIT_MS = 1_200;

/**
 * Brief yield after critical directory hydration commits so the UI paints freshly synced
 * sidebar and question rows before background RPCs contend for the socket or host loop.
 */
export const DEFERRED_HYDRATION_SETTLE_DELAY_MS = 50;

interface HostPriorityState {
  epoch: string;
  deferredReady: boolean;
  maxWaitTimer: ReturnType<typeof setTimeout> | null;
  settleTimer: ReturnType<typeof setTimeout> | null;
  queuedTasks: Array<() => void>;
}

export class ReconnectPriorityCoordinator {
  private readonly hosts = new Map<string, HostPriorityState>();
  private readonly listeners = new Map<string, Set<() => void>>();

  constructor(
    private readonly options: {
      maxWaitMs?: number;
      settleDelayMs?: number;
    } = {},
  ) {}

  private get maxWaitMs(): number {
    return this.options.maxWaitMs ?? DEFERRED_HYDRATION_MAX_WAIT_MS;
  }

  private get settleDelayMs(): number {
    return this.options.settleDelayMs ?? DEFERRED_HYDRATION_SETTLE_DELAY_MS;
  }

  beginCriticalHydration(serverId: string, epoch: string): void {
    const existing = this.hosts.get(serverId);
    if (existing && existing.epoch === epoch) return;
    this.clearTimers(existing);
    const state: HostPriorityState = {
      epoch,
      deferredReady: false,
      maxWaitTimer: null,
      settleTimer: null,
      queuedTasks: [],
    };
    state.maxWaitTimer = setTimeout(() => {
      if (this.hosts.get(serverId) !== state) return;
      this.releaseDeferred(serverId, state);
    }, this.maxWaitMs);
    this.hosts.set(serverId, state);
    this.emit(serverId);
  }

  markCriticalDirectoryReady(serverId: string): void {
    const state = this.hosts.get(serverId);
    if (!state || state.deferredReady || state.settleTimer !== null) return;
    const delay = this.settleDelayMs;
    if (delay <= 0) {
      this.releaseDeferred(serverId, state);
      return;
    }
    state.settleTimer = setTimeout(() => {
      if (this.hosts.get(serverId) !== state) return;
      this.releaseDeferred(serverId, state);
    }, delay);
  }

  markHostDisconnected(serverId: string): void {
    const state = this.hosts.get(serverId);
    if (!state) return;
    this.clearTimers(state);
    state.queuedTasks.length = 0;
    this.hosts.delete(serverId);
    this.emit(serverId);
  }

  clearHost(serverId: string): void {
    this.markHostDisconnected(serverId);
  }

  isDeferredReady(serverId: string): boolean {
    if (!serverId) return true;
    const state = this.hosts.get(serverId);
    return state ? state.deferredReady : true;
  }

  scheduleAfterCriticalHydration(serverId: string, task: () => void): () => void {
    const state = this.hosts.get(serverId);
    if (!state || state.deferredReady) {
      task();
      return () => {};
    }
    state.queuedTasks.push(task);
    return () => {
      const index = state.queuedTasks.indexOf(task);
      if (index !== -1) state.queuedTasks.splice(index, 1);
    };
  }

  subscribe(serverId: string, listener: () => void): () => void {
    if (!serverId) return () => {};
    let set = this.listeners.get(serverId);
    if (!set) {
      set = new Set();
      this.listeners.set(serverId, set);
    }
    set.add(listener);
    return () => {
      const current = this.listeners.get(serverId);
      if (!current) return;
      current.delete(listener);
      if (current.size === 0) this.listeners.delete(serverId);
    };
  }

  resetForTest(): void {
    for (const state of this.hosts.values()) this.clearTimers(state);
    this.hosts.clear();
    for (const serverId of this.listeners.keys()) this.emit(serverId);
  }

  private releaseDeferred(serverId: string, state: HostPriorityState): void {
    if (state.deferredReady) return;
    this.clearTimers(state);
    state.deferredReady = true;
    const tasks = state.queuedTasks.splice(0, state.queuedTasks.length);
    this.emit(serverId);
    for (const task of tasks) {
      try {
        task();
      } catch (error) {
        console.warn("[ReconnectPriority] Deferred reconnect task failed", { serverId, error });
      }
    }
  }

  private clearTimers(state: HostPriorityState | undefined): void {
    if (!state) return;
    if (state.maxWaitTimer !== null) {
      clearTimeout(state.maxWaitTimer);
      state.maxWaitTimer = null;
    }
    if (state.settleTimer !== null) {
      clearTimeout(state.settleTimer);
      state.settleTimer = null;
    }
  }

  private emit(serverId: string): void {
    const listeners = this.listeners.get(serverId);
    if (!listeners) return;
    for (const listener of listeners) listener();
  }
}

export const reconnectPriority = new ReconnectPriorityCoordinator();

export function useHostDeferredReady(serverId: string | null | undefined): boolean {
  const normalizedServerId = serverId?.trim() ?? "";
  return useSyncExternalStore(
    (notify) => reconnectPriority.subscribe(normalizedServerId, notify),
    () => reconnectPriority.isDeferredReady(normalizedServerId),
    () => reconnectPriority.isDeferredReady(normalizedServerId),
  );
}
