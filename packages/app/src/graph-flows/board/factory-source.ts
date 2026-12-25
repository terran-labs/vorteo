import { useCallback, useMemo, useState } from "react";
import { useProjectFactory } from "@/components/sidebar/factory-instructions";
import type { ProjectFactoryState } from "@/components/sidebar/factory-state";
import { useFetchQuery } from "@/data/query";
import { useFactoryPlugin, type FactoryAvailability } from "@/screens/factory/availability";
import { useIsLeanFactory, useLeanFactoryReads } from "@/screens/factory/lean/lean-factory-queries";
import {
  factoryQueueRefreshInterval,
  loadFactoryQueue,
  type FactoryInvoke,
  type FactoryQueue,
} from "@/screens/factory/queue";
import { factoryTasks, queueIsKnown, type FactoryReads } from "./factory-tasks";
import type { FlowTaskList } from "./tasks";

const NO_TASKS: FlowTaskList["tasks"] = [];

function failure(reads: readonly { error: Error | null }[]): string | null {
  return reads.find((read) => read.error)?.error?.message ?? null;
}

/** A list made from nothing is not an empty one: it is still being read, or could not be. */
function listStatus(input: {
  message: string | null;
  loading: boolean;
  read: boolean;
}): FlowTaskList["status"] {
  if (input.message) return "failed";
  if (input.loading) return "loading";
  return input.read ? "ready" : "failed";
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
 * The reads a task list can be made from; null until one has answered. An empty queue that nobody
 * has read yet is left out, so it never looks like a queue with nothing in it.
 */
function useKnownReads(
  answers: Pick<FactoryReads, "status" | "view" | "repository" | "serverId"> & {
    queue: FactoryQueue | null | undefined;
  },
): { reads: FactoryReads | null; waitingKnown: boolean } {
  const { status, view, repository, serverId } = answers;
  const [readBefore, setReadBefore] = useState(false);
  const waitingKnown = queueIsKnown(answers.queue, readBefore);
  if (waitingKnown && !readBefore) setReadBefore(true);
  const queue = waitingKnown ? (answers.queue ?? null) : null;
  const reads = useMemo<FactoryReads | null>(
    () => (queue || status || view ? { queue, status, view, repository, serverId } : null),
    [queue, repository, serverId, status, view],
  );
  return { reads, waitingKnown };
}

interface TaskSource {
  serverId: string;
  projectId: string;
  active: boolean;
}

/** Asks one project's Factory for everything the list is made from. */
function useFactoryAnswers({ serverId, projectId, active }: TaskSource) {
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
  const refetchFactory = factory.refetch;
  const refetchQueue = queue.refetch;
  const refetchStatus = status.refetch;
  const refetchView = view.refetch;
  const retry = useCallback(() => {
    void refetchFactory();
    if (readable) void refetchQueue();
    if (readable && lean) void Promise.all([refetchStatus(), refetchView()]);
  }, [lean, readable, refetchFactory, refetchQueue, refetchStatus, refetchView]);
  const queries = lean ? [queue, status, view] : [queue];
  const error = failure([factory, ...queries]);
  const loading = !state || (readable && queries.some((query) => query.isLoading));
  return { availability, state, queue, status, view, retry, error, loading };
}

/**
 * One project's Factory issues as tasks. It shares its reads with the Factory overview, so
 * opening both costs one set of requests, and it never writes. Mount it once per project.
 */
export function useFactoryTasks(input: TaskSource): {
  list: FlowTaskList;
  /** What the list was made from; null until something has been read. */
  reads: FactoryReads | null;
  state: ProjectFactoryState | null;
  availability: FactoryAvailability;
} {
  const answers = useFactoryAnswers(input);
  const { availability, state, queue, status, view, retry } = answers;
  const { reads, waitingKnown } = useKnownReads({
    queue: queue.data,
    status: status.data ?? null,
    view: view.data ?? null,
    repository: state?.repository ?? null,
    serverId: input.serverId,
  });
  const tasks = useMemo(() => (reads ? factoryTasks(reads) : NO_TASKS), [reads]);
  const firstRead = queue.data?.refreshing === true && !reads;
  const loading = answers.loading || firstRead;
  const message = answers.error ?? queue.data?.error ?? null;
  const updatedAt = reads?.queue?.fetchedAt ?? null;
  const listed = listStatus({ message, loading, read: reads !== null });
  const list = useMemo<FlowTaskList>(
    () => ({
      status: listed,
      tasks,
      waitingKnown,
      moreFinished: false,
      message,
      updatedAt,
      retry,
    }),
    [listed, message, retry, tasks, updatedAt, waitingKnown],
  );
  return { list, reads, state, availability };
}
