import { useCallback, useMemo } from "react";
import { useProjectFactory } from "@/components/sidebar/factory-instructions";
import type { ProjectFactoryState } from "@/components/sidebar/factory-state";
import { useFetchQuery } from "@/data/query";
import { useFactoryPlugin, type FactoryAvailability } from "@/screens/factory/availability";
import { useIsLeanFactory, useLeanFactoryReads } from "@/screens/factory/lean/lean-factory-queries";
import {
  factoryQueueRefreshInterval,
  loadFactoryQueue,
  type FactoryInvoke,
} from "@/screens/factory/queue";
import { factoryTasks, type FactoryReads } from "./factory-tasks";
import type { FlowTaskList } from "./tasks";

const NO_TASKS: FlowTaskList["tasks"] = [];

function failure(reads: readonly { error: Error | null }[]): string | null {
  return reads.find((read) => read.error)?.error?.message ?? null;
}

/** The GitHub queue, under the key the Factory overview and sidebar read it by. */
function useIssueQueue(input: {
  serverId: string;
  projectId: string;
  invoke: FactoryInvoke | undefined;
  enabled: boolean;
}) {
  const { serverId, projectId, invoke, enabled } = input;
  return useFetchQuery({
    dataShape: "value",
    queryKey: ["factoryQueue", serverId, projectId],
    staleTimeMs: 30_000,
    enabled,
    refetchInterval: (query) =>
      factoryQueueRefreshInterval({
        queue: query.state.data,
        enabled,
        polling: true,
        steadyMs: 30_000,
      }),
    queryFn: () => loadFactoryQueue(invoke!, projectId),
  });
}

/**
 * One project's Factory issues as tasks. It shares its reads with the Factory overview, so
 * opening both costs one set of requests, and it never writes.
 */
export function useFactoryTasks(input: { serverId: string; projectId: string; active: boolean }): {
  list: FlowTaskList;
  /** What the list was made from; null until something has been read. */
  reads: FactoryReads | null;
  state: ProjectFactoryState | null;
  availability: FactoryAvailability;
} {
  const { serverId, projectId, active } = input;
  const { plugin, availability } = useFactoryPlugin(serverId);
  const factory = useProjectFactory(serverId, projectId, active);
  const state = factory.data ?? null;
  const invoke = plugin?.invoke;
  const readable = active && !!invoke && !!state && state.state !== "off";
  const queue = useIssueQueue({ serverId, projectId, invoke, enabled: readable });
  const lean = useIsLeanFactory(serverId, state?.mode);
  const { status, view } = useLeanFactoryReads({
    serverId,
    projectId,
    invoke,
    enabled: readable && lean,
    polling: active,
  });
  const repository = state?.repository ?? null;
  const reads = useMemo<FactoryReads | null>(() => {
    if (!queue.data && !status.data && !view.data) return null;
    return {
      queue: queue.data ?? null,
      status: status.data ?? null,
      view: view.data ?? null,
      repository,
      serverId,
    };
  }, [queue.data, status.data, view.data, repository, serverId]);
  const tasks = useMemo(() => (reads ? factoryTasks(reads) : NO_TASKS), [reads]);
  const queries = lean ? [queue, status, view] : [queue];
  const waiting = !state || (readable && queries.some((query) => query.isLoading));
  const message = failure([factory, ...queries]) ?? queue.data?.error ?? null;
  const updatedAt = queue.data?.fetchedAt ?? null;
  const refetchFactory = factory.refetch;
  const refetchQueue = queue.refetch;
  const refetchStatus = status.refetch;
  const refetchView = view.refetch;
  const retry = useCallback(() => {
    void refetchFactory();
    if (readable) void refetchQueue();
    if (readable && lean) void Promise.all([refetchStatus(), refetchView()]);
  }, [lean, readable, refetchFactory, refetchQueue, refetchStatus, refetchView]);
  const list = useMemo<FlowTaskList>(() => {
    let read: FlowTaskList["status"] = waiting ? "loading" : "ready";
    if (message) read = "failed";
    return { status: read, tasks, message, updatedAt, retry };
  }, [message, retry, tasks, updatedAt, waiting]);
  return { list, reads, state, availability };
}
