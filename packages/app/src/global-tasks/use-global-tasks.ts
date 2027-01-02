import type { AgentTaskItem } from "@getpaseo/protocol/agent-types";
import { useCallback, useMemo, useState } from "react";
import { useReportActionError } from "@/hooks/use-action-error";
import { getHostRuntimeStore, useHosts } from "@/runtime/host-runtime";
import { useSessionStore } from "@/stores/session-store";
import { useElapsedClock } from "@/task-checklist/use-linked-telemetry";
import {
  collectGlobalTaskState,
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

/**
 * Guard 3: centralized multi-host session collector with a shared 30-second clock
 * (never a 1-second global re-render storm).
 */
export function useGlobalTasks(sourceScope: GlobalTaskSourceScope): {
  state: GlobalTaskState;
  sessions: GlobalSessionSource[];
  nowMs: number;
  primaryServerId: string | null;
} {
  const hosts = useHosts();
  const rawSessions = useSessionStore((store) => store.sessions);

  const sessions = useMemo<GlobalSessionSource[]>(() => {
    const hostLabelById = new Map<string, string>();
    for (const host of hosts) {
      hostLabelById.set(host.serverId, host.label || host.serverId);
    }
    const list: GlobalSessionSource[] = [];
    for (const [serverId, session] of Object.entries(rawSessions)) {
      const hostname = session.serverInfo?.hostname ?? null;
      const hostLabel = hostLabelById.get(serverId) ?? hostname ?? serverId;
      list.push({
        serverId,
        hostLabel,
        hostname,
        supportsArchive: session.serverInfo?.features?.checklistValidation === true,
        supportsPagination: session.serverInfo?.features?.globalTasksProjection === true,
        agents: session.agents,
        agentDetails: session.agentDetails,
        workspaces: session.workspaces,
      });
    }
    return list;
  }, [hosts, rawSessions]);

  const hasActiveTasks = useMemo(
    () =>
      sessions.some((session) => {
        for (const agent of session.agents.values()) {
          if (agent.archivedAt) continue;
          if (agent.tasks?.some((task) => task.status === "in_progress")) return true;
        }
        return false;
      }),
    [sessions],
  );

  const nowMs = useElapsedClock(hasActiveTasks);

  const state = useMemo(
    () => collectGlobalTaskState(sessions, nowMs, sourceScope),
    [sessions, nowMs, sourceScope],
  );

  const primaryServerId = sessions[0]?.serverId ?? hosts[0]?.serverId ?? null;
  return { state, sessions, nowMs, primaryServerId };
}

/**
 * Guard 6: routes every task mutation strictly to the owning `(serverId, agentId)` client
 * so cross-host or Dev-vs-Host mutations never leak across boundaries.
 */
export function useGlobalTaskActions() {
  const reportError = useReportActionError();
  const [pendingKeys, setPendingKeys] = useState<ReadonlySet<string>>(() => new Set());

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
    (rows: readonly GlobalTaskRow[]) => {
      const grouped = new Map<string, { serverId: string; agentId: string; ids: string[] }>();
      for (const row of rows) {
        if (!row.readyToValidate || !row.supportsArchive || !row.task.id) continue;
        const groupKey = `${row.serverId}:${row.agentId}`;
        const existing = grouped.get(groupKey);
        if (existing) existing.ids.push(row.task.id);
        else
          grouped.set(groupKey, {
            serverId: row.serverId,
            agentId: row.agentId,
            ids: [row.task.id],
          });
      }
      if (grouped.size === 0) return;
      void Promise.all(
        Array.from(grouped.values(), (group) =>
          archiveTasksForThread(group.serverId, group.agentId, group.ids, true),
        ),
      ).catch(reportError);
    },
    [archiveTasksForThread, reportError],
  );

  return {
    pendingKeys,
    archiveOne,
    restoreOne,
    archiveValidatedBatch,
  };
}

/**
 * Guard 1: fetches archived tasks on demand via paginated `agent.checklist.get` RPC only
 * when the owner expands the collapsed `Archived` accordion at the bottom of `/tasks`.
 */
export function useArchivedTasksLoader(sources: GlobalTaskState["archivedSources"]) {
  const reportError = useReportActionError();
  const [entries, setEntries] = useState<ArchivedTaskEntry[]>([]);
  const [loading, setLoading] = useState(false);
  const [loadedOnce, setLoadedOnce] = useState(false);

  const loadArchived = useCallback(async () => {
    if (sources.length === 0) {
      setEntries([]);
      setLoadedOnce(true);
      return;
    }
    setLoading(true);
    try {
      const runtime = getHostRuntimeStore();
      const pages: ArchivedTaskEntry[][] = await Promise.all(
        sources.map(async (source) => {
          const client = runtime.getClient(source.serverId);
          if (!client) return [] as ArchivedTaskEntry[];
          const page = await client.getAgentChecklistPage(source.agentId, {
            filter: "archived",
            offset: 0,
            limit: 50,
          });
          return page.tasks
            .filter((task: AgentTaskItem) => Boolean(task.archivedAt))
            .map((task: AgentTaskItem, idx: number) => ({
              key: `${source.serverId}:${source.agentId}:archived:${task.id ?? idx}`,
              serverId: source.serverId,
              agentId: source.agentId,
              agentTitle: source.agentTitle,
              projectName: source.projectName,
              hostLabel: source.hostLabel,
              supportsArchive: source.supportsArchive,
              task,
            }));
        }),
      );
      const flattened = pages.flat().sort((a: ArchivedTaskEntry, b: ArchivedTaskEntry) => {
        const aMs = a.task.archivedAt ? Date.parse(a.task.archivedAt) : 0;
        const bMs = b.task.archivedAt ? Date.parse(b.task.archivedAt) : 0;
        return bMs - aMs;
      });
      setEntries(flattened);
      setLoadedOnce(true);
    } catch (error) {
      reportError(error);
    } finally {
      setLoading(false);
    }
  }, [sources, reportError]);

  const removeEntry = useCallback((key: string) => {
    setEntries((prev) => prev.filter((item) => item.key !== key));
  }, []);

  return { entries, loading, loadedOnce, loadArchived, removeEntry };
}
