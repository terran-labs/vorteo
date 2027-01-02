import type { AgentTaskItem } from "@getpaseo/protocol/agent-types";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useReportActionError } from "@/hooks/use-action-error";
import { getHostRuntimeStore, useHosts } from "@/runtime/host-runtime";
import { useSessionStore, type SessionState } from "@/stores/session-store";
import { useElapsedClock } from "@/task-checklist/use-linked-telemetry";
import {
  collectGlobalTaskState,
  inferHostTrust,
  type GlobalSessionSource,
  type GlobalTaskRow,
  type GlobalTaskSourceScope,
  type GlobalTaskState,
} from "./model";

export interface ArchivedTaskEntry {
  key: string;
  serverId: string;
  agentId: string;
  agentTitle: string;
  projectName: string;
  hostLabel: string;
  supportsArchive: boolean;
  task: AgentTaskItem;
}

export interface GlobalSessionSlice {
  serverId: string;
  agents: SessionState["agents"];
  agentDetails: SessionState["agentDetails"];
  workspaces: SessionState["workspaces"];
  serverInfo: SessionState["serverInfo"];
  hasHydratedAgents: boolean;
}

/**
 * Guard 3: selects ONLY agents, agentDetails, workspaces, serverInfo, and hydration state
 * per host with reference-stable caching, so streaming chunks (`agentStreamTail`/`Head`)
 * never trigger re-renders or task list recomputation on `/tasks`.
 */
export function createGlobalSessionSlicesSelector() {
  let cached: readonly GlobalSessionSlice[] = [];
  return (state: { sessions: Record<string, SessionState> }): readonly GlobalSessionSlice[] => {
    const entries = Object.entries(state.sessions);
    if (
      entries.length === cached.length &&
      entries.every(([serverId, session], index) => {
        const prev = cached[index];
        return (
          prev !== undefined &&
          prev.serverId === serverId &&
          prev.agents === session.agents &&
          prev.agentDetails === session.agentDetails &&
          prev.workspaces === session.workspaces &&
          prev.serverInfo === session.serverInfo &&
          prev.hasHydratedAgents === session.hasHydratedAgents
        );
      })
    ) {
      return cached;
    }
    cached = entries.map(([serverId, session]) => ({
      serverId,
      agents: session.agents,
      agentDetails: session.agentDetails,
      workspaces: session.workspaces,
      serverInfo: session.serverInfo,
      hasHydratedAgents: session.hasHydratedAgents,
    }));
    return cached;
  };
}

/**
 * Deterministically picks the primary host for the Quota/Node strip, preferring an online
 * trusted native Host over Dev containers or offline entries.
 */
export function selectPrimaryHostId(
  sessions: readonly GlobalSessionSource[],
  hosts: readonly { serverId: string; label?: string }[],
  isConnected: (serverId: string) => boolean,
): string | null {
  const candidates = new Map<
    string,
    { serverId: string; trust: "host" | "dev"; online: boolean }
  >();
  for (const host of hosts) {
    candidates.set(host.serverId, {
      serverId: host.serverId,
      trust: inferHostTrust(host.label ?? host.serverId, null),
      online: isConnected(host.serverId),
    });
  }
  for (const session of sessions) {
    candidates.set(session.serverId, {
      serverId: session.serverId,
      trust: inferHostTrust(session.hostLabel, session.hostname),
      online: isConnected(session.serverId),
    });
  }
  const ranked = Array.from(candidates.values()).sort((a, b) => {
    if (a.online !== b.online) return a.online ? -1 : 1;
    if (a.trust !== b.trust) return a.trust === "host" ? -1 : 1;
    return a.serverId.localeCompare(b.serverId);
  });
  return ranked[0]?.serverId ?? null;
}

function sessionHasActiveTasks(session: GlobalSessionSource): boolean {
  for (const map of [session.agents, session.agentDetails]) {
    for (const agent of map.values()) {
      if (agent.archivedAt) continue;
      if (agent.tasks?.some((task) => task.status === "in_progress")) return true;
    }
  }
  return false;
}

/**
 * Guard 3: centralized multi-host session collector with directory demand, a reference-stable
 * selector immune to streaming text, and a shared 30-second clock.
 */
export function useGlobalTasks(sourceScope: GlobalTaskSourceScope): {
  state: GlobalTaskState;
  sessions: GlobalSessionSource[];
  nowMs: number;
  primaryServerId: string | null;
  hostsCount: number;
  isLoading: boolean;
} {
  const hosts = useHosts();
  const runtime = getHostRuntimeStore();
  const hostIdsKey = hosts.map((host) => host.serverId).join("\n");

  // Keep every connected host's directory demanded while /tasks is mounted (handles direct loads).
  useEffect(() => {
    if (!hostIdsKey) return;
    const ids = hostIdsKey.split("\n");
    const releases = ids.map((serverId) => runtime.acquireDirectoryDemand(serverId));
    return () => {
      for (const release of releases) release();
    };
  }, [hostIdsKey, runtime]);

  const selectorRef = useRef<ReturnType<typeof createGlobalSessionSlicesSelector> | null>(null);
  if (!selectorRef.current) selectorRef.current = createGlobalSessionSlicesSelector();
  const slices = useSessionStore(selectorRef.current);

  const sessions = useMemo<GlobalSessionSource[]>(() => {
    const hostLabelById = new Map<string, string>();
    for (const host of hosts) {
      hostLabelById.set(host.serverId, host.label || host.serverId);
    }
    return slices.map((slice) => {
      const hostname = slice.serverInfo?.hostname ?? null;
      const hostLabel = hostLabelById.get(slice.serverId) ?? hostname ?? slice.serverId;
      return {
        serverId: slice.serverId,
        hostLabel,
        hostname,
        supportsArchive: slice.serverInfo?.features?.checklistValidation === true,
        supportsPagination: slice.serverInfo?.features?.globalTasksProjection === true,
        agents: slice.agents,
        agentDetails: slice.agentDetails,
        workspaces: slice.workspaces,
      };
    });
  }, [hosts, slices]);

  const hasActiveTasks = useMemo(() => sessions.some(sessionHasActiveTasks), [sessions]);
  const nowMs = useElapsedClock(hasActiveTasks);

  const state = useMemo(
    () => collectGlobalTaskState(sessions, nowMs, sourceScope),
    [sessions, nowMs, sourceScope],
  );

  const isLoading = useMemo(() => {
    if (hosts.length === 0) return false;
    const sliceById = new Map(slices.map((s) => [s.serverId, s]));
    return hosts.some((host) => {
      const snapshot = runtime.getSnapshot(host.serverId);
      if (snapshot?.agentDirectoryStatus === "initial_loading") return true;
      const slice = sliceById.get(host.serverId);
      return Boolean(slice && !slice.hasHydratedAgents && slice.agents.size === 0);
    });
  }, [hosts, runtime, slices]);

  const primaryServerId = useMemo(
    () =>
      selectPrimaryHostId(
        sessions,
        hosts,
        (serverId) => runtime.getSnapshot(serverId)?.connectionStatus === "online",
      ),
    [hosts, runtime, sessions],
  );

  return { state, sessions, nowMs, primaryServerId, hostsCount: hosts.length, isLoading };
}

/**
 * Guard 6: routes every task mutation strictly to the owning `(serverId, agentId)` client
 * so cross-host or Dev-vs-Host mutations never leak across boundaries.
 */
export function useGlobalTaskActions() {
  const reportError = useReportActionError();
  const [pendingKeys, setPendingKeys] = useState<ReadonlySet<string>>(() => new Set());
  const [bulkArchiving, setBulkArchiving] = useState(false);

  const archiveTasksForThread = useCallback(
    async (serverId: string, agentId: string, ids: string[], archived: boolean) => {
      if (ids.length === 0) return;
      const client = getHostRuntimeStore().getClient(serverId);
      if (!client) {
        throw new Error("Reconnect to the owning host before updating checklist tasks.");
      }
      await client.mutateAgentChecklist(agentId, { operation: "archive", ids, archived });
    },
    [],
  );

  const archiveOne = useCallback(
    (row: Pick<GlobalTaskRow, "key" | "serverId" | "agentId" | "task" | "supportsArchive">) => {
      if (!row.supportsArchive || !row.task.id) return;
      const taskId = row.task.id;
      setPendingKeys((prev) => new Set(prev).add(row.key));
      void archiveTasksForThread(row.serverId, row.agentId, [taskId], true)
        .catch(reportError)
        .finally(() => {
          setPendingKeys((prev) => {
            const next = new Set(prev);
            next.delete(row.key);
            return next;
          });
        });
    },
    [archiveTasksForThread, reportError],
  );

  const restoreOne = useCallback(
    (entry: ArchivedTaskEntry, onRestored?: (key: string) => void) => {
      if (!entry.supportsArchive || !entry.task.id) return;
      const taskId = entry.task.id;
      setPendingKeys((prev) => new Set(prev).add(entry.key));
      void archiveTasksForThread(entry.serverId, entry.agentId, [taskId], false)
        .then(() => onRestored?.(entry.key))
        .catch(reportError)
        .finally(() => {
          setPendingKeys((prev) => {
            const next = new Set(prev);
            next.delete(entry.key);
            return next;
          });
        });
    },
    [archiveTasksForThread, reportError],
  );

  const archiveValidatedBatch = useCallback(
    async (rows: readonly GlobalTaskRow[]) => {
      if (bulkArchiving) return;
      const grouped = new Map<
        string,
        { serverId: string; hostLabel: string; agentId: string; agentTitle: string; ids: string[] }
      >();
      for (const row of rows) {
        if (!row.readyToValidate || !row.supportsArchive || !row.task.id) continue;
        const groupKey = `${row.serverId}:${row.agentId}`;
        const existing = grouped.get(groupKey);
        if (existing) existing.ids.push(row.task.id);
        else {
          grouped.set(groupKey, {
            serverId: row.serverId,
            hostLabel: row.hostLabel,
            agentId: row.agentId,
            agentTitle: row.agentTitle,
            ids: [row.task.id],
          });
        }
      }
      if (grouped.size === 0) return;

      const groups = Array.from(grouped.values());
      setBulkArchiving(true);
      try {
        const results = await Promise.allSettled(
          groups.map((group) =>
            archiveTasksForThread(group.serverId, group.agentId, group.ids, true),
          ),
        );
        const failures: string[] = [];
        for (let i = 0; i < results.length; i++) {
          const result = results[i];
          if (result?.status === "rejected") {
            const group = groups[i]!;
            const reason =
              result.reason instanceof Error ? result.reason.message : String(result.reason);
            failures.push(`${group.agentTitle} (${group.hostLabel}): ${reason}`);
          }
        }
        if (failures.length > 0) {
          reportError(
            new Error(
              `Archived remaining threads, but ${failures.length} failed: ${failures.join("; ")}`,
            ),
          );
        }
      } finally {
        setBulkArchiving(false);
      }
    },
    [archiveTasksForThread, bulkArchiving, reportError],
  );

  return {
    pendingKeys,
    bulkArchiving,
    archiveOne,
    restoreOne,
    archiveValidatedBatch,
  };
}

const ARCHIVED_PAGE_LIMIT = 50;
const ARCHIVED_LOAD_CONCURRENCY = 4;

async function runBounded<T, R>(
  items: readonly T[],
  limit: number,
  worker: (item: T) => Promise<R>,
): Promise<PromiseSettledResult<R>[]> {
  const results: PromiseSettledResult<R>[] = Array.from({ length: items.length });
  let cursor = 0;
  const runWorker = async () => {
    while (cursor < items.length) {
      const idx = cursor++;
      try {
        results[idx] = { status: "fulfilled", value: await worker(items[idx]!) };
      } catch (reason) {
        results[idx] = { status: "rejected", reason };
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, runWorker));
  return results;
}

/**
 * Guard 1: fetches archived tasks on demand via paginated `agent.checklist.get` RPC with
 * bounded concurrency, partial-failure resilience, paging past 50 per thread, and automatic
 * refresh when archived counts change.
 */
export function useArchivedTasksLoader(sources: GlobalTaskState["archivedSources"]) {
  const [entries, setEntries] = useState<ArchivedTaskEntry[]>([]);
  const [loading, setLoading] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [loadedOnce, setLoadedOnce] = useState(false);
  const [errorSummary, setErrorSummary] = useState<string | null>(null);
  const [nextOffsets, setNextOffsets] = useState<ReadonlyMap<string, number>>(() => new Map());

  const sourcesSignature = useMemo(
    () =>
      sources
        .map((s) => `${s.serverId}:${s.agentId}:${s.archivedCount}`)
        .sort()
        .join("|"),
    [sources],
  );

  const fetchPages = useCallback(
    async (
      targetSources: GlobalTaskState["archivedSources"],
      offsets: ReadonlyMap<string, number>,
      append: boolean,
    ) => {
      if (targetSources.length === 0) {
        if (!append) {
          setEntries([]);
          setNextOffsets(new Map());
          setErrorSummary(null);
          setLoadedOnce(true);
        }
        return;
      }
      if (append) setLoadingMore(true);
      else setLoading(true);
      try {
        const runtime = getHostRuntimeStore();
        const settled = await runBounded(
          targetSources,
          ARCHIVED_LOAD_CONCURRENCY,
          async (source) => {
            const sourceKey = `${source.serverId}:${source.agentId}`;
            const offset = offsets.get(sourceKey) ?? 0;
            const client = runtime.getClient(source.serverId);
            if (!client) throw new Error("host offline");
            const page = await client.getAgentChecklistPage(source.agentId, {
              filter: "archived",
              offset,
              limit: ARCHIVED_PAGE_LIMIT,
            });
            const pageEntries: ArchivedTaskEntry[] = page.tasks
              .filter((task: AgentTaskItem) => Boolean(task.archivedAt))
              .map((task: AgentTaskItem, idx: number) => ({
                key: `${source.serverId}:${source.agentId}:archived:${task.id ?? offset + idx}`,
                serverId: source.serverId,
                agentId: source.agentId,
                agentTitle: source.agentTitle,
                projectName: source.projectName,
                hostLabel: source.hostLabel,
                supportsArchive: source.supportsArchive,
                task,
              }));
            return {
              sourceKey,
              entries: pageEntries,
              hasMore: page.hasMore === true,
              nextOffset: offset + page.tasks.length,
            };
          },
        );

        const freshEntries: ArchivedTaskEntry[] = [];
        const updatedOffsets = new Map<string, number>(append ? offsets : []);
        const failedLabels: string[] = [];

        for (let i = 0; i < settled.length; i++) {
          const item = settled[i]!;
          const source = targetSources[i]!;
          const sourceKey = `${source.serverId}:${source.agentId}`;
          if (item.status === "fulfilled") {
            freshEntries.push(...item.value.entries);
            if (item.value.hasMore) updatedOffsets.set(sourceKey, item.value.nextOffset);
            else updatedOffsets.delete(sourceKey);
          } else {
            failedLabels.push(`${source.agentTitle} (${source.hostLabel})`);
          }
        }

        setEntries((prev) => {
          const byKey = new Map<string, ArchivedTaskEntry>();
          if (append) {
            for (const existing of prev) byKey.set(existing.key, existing);
          }
          for (const next of freshEntries) byKey.set(next.key, next);
          return Array.from(byKey.values()).sort((a, b) => {
            const aMs = a.task.archivedAt ? Date.parse(a.task.archivedAt) : 0;
            const bMs = b.task.archivedAt ? Date.parse(b.task.archivedAt) : 0;
            return bMs - aMs;
          });
        });
        setNextOffsets(updatedOffsets);
        setErrorSummary(
          failedLabels.length > 0
            ? `Could not load archived tasks from ${failedLabels.length} thread(s): ${failedLabels.slice(0, 3).join(", ")}`
            : null,
        );
        setLoadedOnce(true);
      } finally {
        if (append) setLoadingMore(false);
        else setLoading(false);
      }
    },
    [],
  );

  const loadArchived = useCallback(async () => {
    await fetchPages(sources, new Map(), false);
  }, [fetchPages, sources]);

  const loadMoreArchived = useCallback(async () => {
    const remaining = sources.filter((source) =>
      nextOffsets.has(`${source.serverId}:${source.agentId}`),
    );
    if (remaining.length === 0) return;
    await fetchPages(remaining, nextOffsets, true);
  }, [fetchPages, nextOffsets, sources]);

  const removeEntry = useCallback((key: string) => {
    setEntries((prev) => prev.filter((item) => item.key !== key));
  }, []);

  return {
    entries,
    loading,
    loadingMore,
    loadedOnce,
    hasMore: nextOffsets.size > 0,
    errorSummary,
    sourcesSignature,
    loadArchived,
    loadMoreArchived,
    removeEntry,
  };
}
