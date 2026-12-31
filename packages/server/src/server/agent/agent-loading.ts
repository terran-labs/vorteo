import type { Logger } from "pino";

import type { AgentProvider } from "./agent-sdk-types.js";
import type { AgentManager, ManagedAgent } from "./agent-manager.js";
import type { AgentStorage } from "./agent-storage.js";
import type { AgentTimelineRow } from "./agent-timeline-store-types.js";
import {
  buildConfigOverrides,
  buildSessionConfig,
  extractAttention,
  extractTimestamps,
  isStoredAgentProviderAvailable,
  toAgentPersistenceHandle,
} from "../persistence-hooks.js";
import { restoreStoredUsage } from "./agent-projections.js";

export class AgentNotFoundError extends Error {
  constructor(agentId: string) {
    super(`Agent not found: ${agentId}`);
    this.name = "AgentNotFoundError";
  }
}

interface PendingAgentInitialization {
  manager: AgentLoaderManager;
  promise: Promise<ManagedAgent | null>;
  options: { broadcastTimeline: boolean; allowCreateWithoutHistory: boolean };
}

const pendingAgentInitializations = new Map<string, PendingAgentInitialization>();

export function isAgentInitializationPending(
  manager: AgentLoaderManager,
  agentId: string,
): boolean {
  return pendingAgentInitializations.get(agentId)?.manager === manager;
}

export type AgentLoaderManager = Pick<
  AgentManager,
  | "getAgent"
  | "getRegisteredProviderIds"
  | "hydrateTimelineFromProvider"
  | "needsTimelineHydration"
  | "restoreAgentFromRecord"
  | "resumeAgentFromPersistence"
  | "retryTimelineHydration"
> &
  Partial<Pick<AgentManager, "waitForAgentClose">>;

const TIMELINE_FAILURE_RETRY_MS = 30_000;
// A client that keeps asking for a history that cannot be read waits longer after each failure.
const TIMELINE_FAILURE_RETRY_MAX_MS = 60 * 60_000;
const MAX_TIMELINE_FAILURES = 1024;
interface TimelineHistoryResult {
  saved: AgentTimelineRow[];
  native: ManagedAgent | null;
}
interface TimelineHistoryLoads {
  failures: Map<
    string,
    {
      retryAt: number;
      /** When a polling client may try again; grows with each failure of the same thread state. */
      pollRetryAt: number;
      count: number;
      version: string | undefined;
      message: string;
      manualRetryUsed: boolean;
    }
  >;
  pending: Map<string, Promise<TimelineHistoryResult[keyof TimelineHistoryResult]>>;
}
const timelineHistoryLoads = new WeakMap<AgentLoaderManager, TimelineHistoryLoads>();

export class TimelineHistoryRetryError extends Error {}

function rememberTimelineFailure(
  failures: TimelineHistoryLoads["failures"],
  key: string,
  error: unknown,
  state: { repeats: number | undefined; version: string | undefined; manualRetryUsed: boolean },
): void {
  const count = (state.repeats ?? 0) + 1;
  const failedAt = performance.now();
  failures.delete(key);
  failures.set(key, {
    retryAt: failedAt + TIMELINE_FAILURE_RETRY_MS,
    pollRetryAt:
      failedAt +
      Math.min(TIMELINE_FAILURE_RETRY_MS * 2 ** (count - 1), TIMELINE_FAILURE_RETRY_MAX_MS),
    count,
    version: state.version,
    manualRetryUsed: state.manualRetryUsed,
    message: error instanceof Error ? error.message : String(error),
  });
  if (failures.size > MAX_TIMELINE_FAILURES) {
    const oldest = failures.keys().next().value;
    if (oldest !== undefined) failures.delete(oldest);
  }
}

/**
 * Coalesce concurrent polling and limit repeated failures without delaying interactive loads.
 * A polling client (a bridge or tool, not the owner's app) is refused for longer after each
 * failure, so a history that cannot be read does not start a provider on every request. `version`
 * names the thread's stored state; a change to it forgets the failure.
 */
export async function loadTimelineHistory<Source extends keyof TimelineHistoryResult>(
  manager: AgentLoaderManager,
  agentId: string,
  source: Source,
  load: () => Promise<TimelineHistoryResult[Source]>,
  retryHistory = false,
  caller: { polling?: boolean; version?: string } = {},
): Promise<TimelineHistoryResult[Source]> {
  let loads = timelineHistoryLoads.get(manager);
  if (!loads) {
    loads = { failures: new Map(), pending: new Map() };
    timelineHistoryLoads.set(manager, loads);
  }
  const { failures, pending } = loads;
  const key = `${source}:${agentId}`;
  // The source prefix binds every pending value to its corresponding result type.
  const inflight = pending.get(key) as Promise<TimelineHistoryResult[Source]> | undefined;
  if (inflight) return inflight;
  const failure = failures.get(key);
  const now = performance.now();
  const withinCooldown = failure !== undefined && now < failure.retryAt;
  if (withinCooldown && (!retryHistory || failure.manualRetryUsed)) {
    throw new TimelineHistoryRetryError(failure.message);
  }
  // The longer wait holds only while the thread is as it was when the read last failed.
  const repeated = failure?.version === caller.version ? failure : undefined;
  if (repeated && caller.polling && !retryHistory && now < repeated.pollRetryAt) {
    throw new TimelineHistoryRetryError(repeated.message);
  }
  const attempt = Promise.resolve().then(load);
  pending.set(key, attempt);
  try {
    const value = await attempt;
    failures.delete(key);
    return value;
  } catch (error) {
    rememberTimelineFailure(failures, key, error, {
      repeats: repeated?.count,
      version: caller.version,
      manualRetryUsed: withinCooldown,
    });
    throw error;
  } finally {
    pending.delete(key);
  }
}

export interface EnsureAgentLoadedDeps {
  agentManager: AgentLoaderManager;
  agentStorage: AgentStorage;
  validProviders?: Iterable<AgentProvider>;
  broadcastTimeline?: boolean;
  logger: Logger;
}

export async function ensureUnarchivedAgentLoaded(
  agentId: string,
  deps: EnsureAgentLoadedDeps & {
    agentManager: AgentLoaderManager & Pick<AgentManager, "closeAgent">;
  },
): Promise<ManagedAgent> {
  const record = await deps.agentStorage.get(agentId);
  if (record?.archivedAt) {
    throw new Error(`Agent is archived: ${agentId}`);
  }

  const agent = await ensureAgentLoaded(agentId, deps);
  // A shared resume may finish before an archive queued behind it commits.
  await deps.agentManager.waitForAgentClose?.(agentId);
  const latestRecord = await deps.agentStorage.get(agentId);
  if (latestRecord?.archivedAt) {
    await deps.agentManager.closeAgent(agentId).catch((error: unknown) => {
      deps.logger.warn({ err: error, agentId }, "Failed to close concurrently archived agent");
    });
    throw new Error(`Agent is archived: ${agentId}`);
  }

  return agent;
}

/** Resolves once a load already under way ends, however it ends. Starts nothing itself. */
export async function settleAgentLoad(agentId: string): Promise<void> {
  await pendingAgentInitializations.get(agentId)?.promise.catch(() => undefined);
}

export async function ensureAgentLoaded(
  agentId: string,
  deps: EnsureAgentLoadedDeps,
): Promise<ManagedAgent> {
  const loaded = await loadAgent(agentId, deps, true);
  // An interactive caller may join just after a history-only load chooses saved rows.
  return loaded ?? ensureAgentLoaded(agentId, deps);
}

/** Cold native history can resume a session. An empty saved thread stays closed. */
export function ensureAgentLoadedForTimeline(
  agentId: string,
  deps: EnsureAgentLoadedDeps,
): Promise<ManagedAgent | null> {
  return loadAgent(agentId, deps, false);
}

async function loadAgent(
  agentId: string,
  deps: EnsureAgentLoadedDeps,
  allowCreateWithoutHistory: boolean,
): Promise<ManagedAgent | null> {
  await deps.agentManager.waitForAgentClose?.(agentId);

  const inflight = pendingAgentInitializations.get(agentId);
  if (inflight) {
    inflight.options.broadcastTimeline ||= deps.broadcastTimeline === true;
    inflight.options.allowCreateWithoutHistory ||= allowCreateWithoutHistory;
    return inflight.promise;
  }

  const existing = deps.agentManager.getAgent(agentId);
  if (existing) {
    if (!deps.agentManager.needsTimelineHydration(agentId)) {
      return existing;
    }
    // Registered, but its history read failed. Retry it, or the thread stays empty.
    return trackInitialization(agentId, deps, allowCreateWithoutHistory, async (options) => {
      await deps.agentManager.retryTimelineHydration(agentId, {
        broadcast: () => options.broadcastTimeline,
      });
      return deps.agentManager.getAgent(agentId) ?? existing;
    });
  }

  // A close may have started after the first barrier observed no in-flight
  // work. Once the live lookup is empty, this second barrier closes that gap
  // before storage-backed resume begins.
  await deps.agentManager.waitForAgentClose?.(agentId);

  const laterInflight = pendingAgentInitializations.get(agentId);
  if (laterInflight) {
    laterInflight.options.broadcastTimeline ||= deps.broadcastTimeline === true;
    laterInflight.options.allowCreateWithoutHistory ||= allowCreateWithoutHistory;
    return laterInflight.promise;
  }

  return trackInitialization(agentId, deps, allowCreateWithoutHistory, async (pendingOptions) => {
    const startedAt = performance.now();
    const storage = deps.agentStorage;
    const record = await (storage.readQueued?.(agentId) ?? storage.get(agentId));
    if (!record) {
      throw new AgentNotFoundError(agentId);
    }

    const validProviders = deps.validProviders ?? deps.agentManager.getRegisteredProviderIds();
    if (!isStoredAgentProviderAvailable(record, validProviders)) {
      throw new Error(`Agent ${agentId} references unavailable provider '${record.provider}'`);
    }

    const handle = toAgentPersistenceHandle(validProviders, record.persistence);
    if (!handle && !pendingOptions.allowCreateWithoutHistory && !record.profileSwitches?.length) {
      return null;
    }

    let snapshot: ManagedAgent;
    if (handle) {
      snapshot = await deps.agentManager.resumeAgentFromPersistence(
        handle,
        buildConfigOverrides(record),
        agentId,
        {
          ...extractTimestamps(record),
          attention: extractAttention(record),
          lastUsage: restoreStoredUsage(record),
        },
        record.archivedAt ? { purpose: "history" } : undefined,
      );
    } else {
      // No provider handle to resume (unstarted or cross-vendor switched before its first turn):
      // restore the stored record without discarding state, forging timestamps, or skipping
      // switch-history hydration.
      const config = buildSessionConfig(record, {
        validProviders,
      });
      if (!config) {
        throw new Error(`Agent ${agentId} references unavailable provider '${record.provider}'`);
      }
      snapshot = await deps.agentManager.restoreAgentFromRecord(config, agentId, {
        ...extractTimestamps(record),
        workspaceId: record.workspaceId,
        createdByAgentId: record.createdByAgentId,
        env: record.launchEnv,
        attention: extractAttention(record),
        lastUsage: restoreStoredUsage(record),
      });
    }

    await deps.agentManager.hydrateTimelineFromProvider(agentId, {
      broadcast: () => pendingOptions.broadcastTimeline,
    });
    const loadMs = Math.round(performance.now() - startedAt);
    const message = handle ? "Agent resumed from persistence" : "Agent restored from stored record";
    deps.logger.info({ agentId, provider: record.provider, loadMs }, message);
    return deps.agentManager.getAgent(agentId) ?? snapshot;
  });
}

/** Shares one load per agent, so concurrent requests cannot hydrate twice. */
function trackInitialization(
  agentId: string,
  deps: EnsureAgentLoadedDeps,
  allowCreateWithoutHistory: boolean,
  load: (options: PendingAgentInitialization["options"]) => Promise<ManagedAgent | null>,
): Promise<ManagedAgent | null> {
  const options = { broadcastTimeline: deps.broadcastTimeline === true, allowCreateWithoutHistory };
  const promise = Promise.resolve()
    .then(() => load(options))
    .finally(() => {
      if (pendingAgentInitializations.get(agentId)?.promise === promise) {
        pendingAgentInitializations.delete(agentId);
      }
    });
  pendingAgentInitializations.set(agentId, { manager: deps.agentManager, promise, options });
  return promise;
}
