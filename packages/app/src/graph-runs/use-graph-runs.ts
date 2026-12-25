import { useCallback, useEffect, useMemo } from "react";
import { useQueryClient, type QueryClient, type UseQueryResult } from "@tanstack/react-query";
import { useShallow } from "zustand/react/shallow";
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import type { GraphRunDetail, GraphRunSummary } from "@getpaseo/protocol/graph-runs";
import type { GraphStatistics } from "@getpaseo/protocol/graphs";
import { refetchAfterPush } from "@/data/push-router";
import { useFetchQueries, useFetchQuery } from "@/data/query";
import { i18n } from "@/i18n/i18next";
import { getHostRuntimeStore, useHostRuntimeConnectionStatuses } from "@/runtime/host-runtime";
import { useSessionStore } from "@/stores/session-store";
import { withChangedRun } from "./model";

/** Changes are pushed, so a list is asked for again only when it was not watched for a while. */
const STALE_MS = 60_000;
/** A step that finishes is not pushed, and the host reads every record to count the steps. */
const COUNT_AGAIN_MS = 30_000;
const NO_HOSTS: readonly string[] = [];
const NO_RUNS: readonly GraphRunSummary[] = [];

interface RunList {
  runs: GraphRunSummary[];
  /** The host left out older runs that have ended. */
  truncated: boolean;
}

function runsQueryKey(serverId: string) {
  return ["graph-runs", serverId, "list"] as const;
}

function runQueryKey(serverId: string, runId: string) {
  return ["graph-runs", serverId, "run", runId] as const;
}

function statisticsQueryKey(serverId: string, graphId: string) {
  return ["graph-runs", serverId, "statistics", graphId] as const;
}

function clientOf(serverId: string) {
  const client = getHostRuntimeStore().getClient(serverId);
  if (!client) throw new Error(i18n.t("workspace.terminal.hostDisconnected"));
  return client;
}

interface GraphRunHosts {
  /** Hosts that say they have graph runs. With the setting off, or an older host, one does not. */
  offered: readonly string[];
  /** Those of them that are connected now. */
  online: readonly string[];
}

function useGraphRunHosts(serverIds: readonly string[]): GraphRunHosts {
  const statuses = useHostRuntimeConnectionStatuses(serverIds);
  const offered = useSessionStore(
    useShallow((state) =>
      serverIds.filter((id) => state.sessions[id]?.serverInfo?.features?.graphRuns === true),
    ),
  );
  const connected = offered.filter((id) => statuses.get(id) === "online").join("\n");
  const online = useMemo(() => (connected === "" ? [] : connected.split("\n")), [connected]);
  return { offered, online };
}

/** Keeps everything read about a host's runs as the host says it is. */
function followRuns(serverId: string, client: DaemonClient, queryClient: QueryClient): () => void {
  const observation = client.observeEvents(["graph.run.changed"]);
  const stopFollowing = observation.subscribe({
    // Also after a reconnect: what changed meanwhile was not pushed.
    snapshot: () => refetchAfterPush(queryClient, ["graph-runs", serverId]),
    update: (message) => {
      if (message.type !== "graph.run.changed") return;
      const { run } = message.payload;
      const queryKey = runsQueryKey(serverId);
      // A list on its way may be from before this change and would undo it.
      if (queryClient.isFetching({ queryKey }) > 0) refetchAfterPush(queryClient, queryKey);
      const before = queryClient
        .getQueryData<RunList>(queryKey)
        ?.runs.find(({ runId }) => runId === run.runId);
      queryClient.setQueryData<RunList>(
        queryKey,
        (list) => list && { ...list, runs: withChangedRun(list.runs, run) },
      );
      refetchAfterPush(queryClient, runQueryKey(serverId, run.runId));
      if (run.graphId !== undefined && before?.state !== run.state) {
        refetchAfterPush(queryClient, statisticsQueryKey(serverId, run.graphId));
      }
    },
  });
  return () => {
    stopFollowing();
    void observation.release().catch(() => undefined);
  };
}

const follows = new WeakMap<DaemonClient, { users: number; stop: () => void }>();

/** Follows a host once however many views show its runs, so a change is asked about once. */
function shareFollow(serverId: string, queryClient: QueryClient): () => void {
  const client = clientOf(serverId);
  const follow = follows.get(client) ?? {
    users: 0,
    stop: followRuns(serverId, client, queryClient),
  };
  follow.users += 1;
  follows.set(client, follow);
  return () => {
    follow.users -= 1;
    if (follow.users > 0) return;
    follows.delete(client);
    follow.stop();
  };
}

function useFollowedHosts(serverIds: readonly string[]): GraphRunHosts {
  const hosts = useGraphRunHosts(serverIds);
  const { online } = hosts;
  const queryClient = useQueryClient();
  useEffect(() => {
    const stops = online.map((serverId) => shareFollow(serverId, queryClient));
    return () => stops.forEach((stop) => stop());
  }, [online, queryClient]);
  return hosts;
}

function runListQuery(serverId: string, enabled: boolean) {
  return {
    queryKey: runsQueryKey(serverId),
    enabled,
    staleTimeMs: STALE_MS,
    dataShape: "value" as const,
    queryFn: async (): Promise<RunList> => {
      const { runs, truncated, error } = await clientOf(serverId).listGraphRuns();
      if (error) throw new Error(error);
      return { runs, truncated: truncated === true };
    },
  };
}

async function readRun(serverId: string, runId: string): Promise<GraphRunDetail | null> {
  const { run, error } = await clientOf(serverId).getGraphRun(runId);
  if (error) throw new Error(error);
  return run;
}

function listsOf(results: UseQueryResult<RunList, Error>[]) {
  return results.map(({ data }) => data?.runs);
}

/** Every host's runs. A host keeps its last list while it is disconnected. */
export function useGraphRunLists(
  serverIds: readonly string[],
): ReadonlyMap<string, readonly GraphRunSummary[]> {
  const { offered, online } = useFollowedHosts(serverIds);
  const lists = useFetchQueries(
    offered.map((serverId) => runListQuery(serverId, online.includes(serverId))),
    listsOf,
  );
  return useMemo(
    () =>
      new Map(
        offered.flatMap((serverId, index) => {
          const runs = lists[index];
          return runs && runs.length > 0 ? [[serverId, runs] as const] : [];
        }),
      ),
    [lists, offered],
  );
}

export type GraphRunState =
  | { kind: "unavailable" }
  | { kind: "loading" }
  | { kind: "error"; message: string }
  | { kind: "missing" }
  | { kind: "run"; run: GraphRunDetail };

/** One run with every step, kept as the host says it is while the page is open. */
export function useGraphRun(serverId: string, runId: string): GraphRunState {
  const serverIds = useMemo(() => [serverId], [serverId]);
  const { offered, online } = useFollowedHosts(serverIds);
  const connected = useHostRuntimeConnectionStatuses(serverIds).get(serverId) === "online";
  const query = useFetchQuery({
    queryKey: runQueryKey(serverId, runId),
    enabled: online.length > 0,
    staleTimeMs: STALE_MS,
    dataShape: "value",
    queryFn: () => readRun(serverId, runId),
  });
  if (connected && offered.length === 0) return { kind: "unavailable" };
  if (query.data) return { kind: "run", run: query.data };
  if (query.isError) return { kind: "error", message: query.error.message };
  return { kind: query.data === null ? "missing" : "loading" };
}

export type GraphRunRead = "loading" | "ready" | "failed" | "offline" | "unavailable";

/** Whether a host can be asked about its runs, for a view that asks only while it is in front. */
function useRunHost(serverId: string, active: boolean) {
  const { offered, online } = useFollowedHosts(
    useMemo(() => (active ? [serverId] : NO_HOSTS), [active, serverId]),
  );
  const status = useHostRuntimeConnectionStatuses(useMemo(() => [serverId], [serverId])).get(
    serverId,
  );
  const readable = online.length > 0;
  const read = (query: Pick<UseQueryResult, "data" | "isError">): GraphRunRead => {
    if (active && status === "online" && offered.length === 0) return "unavailable";
    if (query.isError) return "failed";
    if (query.data !== undefined) return "ready";
    return status === "offline" || status === "error" ? "offline" : "loading";
  };
  return { readable, read };
}

export interface GraphRunsOfHost {
  status: GraphRunRead;
  /** Newest first. After a failed read these are the last ones the host sent. */
  runs: readonly GraphRunSummary[];
  truncated: boolean;
  message: string | null;
  retry: () => void;
}

/** One host's runs, with how reading them went. */
export function useGraphRunsOfHost(serverId: string, active: boolean): GraphRunsOfHost {
  const { readable, read } = useRunHost(serverId, active);
  const query = useFetchQuery(runListQuery(serverId, readable));
  const { data, error, refetch } = query;
  const status = read(query);
  const retry = useCallback(() => void refetch(), [refetch]);
  return useMemo(
    () => ({
      status,
      runs: data?.runs ?? NO_RUNS,
      truncated: data?.truncated ?? false,
      message: error?.message ?? null,
      retry,
    }),
    [data, error, retry, status],
  );
}

function detailsOf(results: UseQueryResult<GraphRunDetail | null, Error>[]) {
  return results.map(({ data, failureCount }) =>
    data === undefined && failureCount > 0 ? null : data,
  );
}

/**
 * The steps of the runs named, in their order: undefined while one is on its way, null for one
 * that could not be read, from its first failure on, so it holds up nothing while it is tried
 * again. They share their reads with the runs' own pages.
 */
export function useGraphRunDetails(
  serverId: string,
  runIds: readonly string[],
  active: boolean,
): readonly (GraphRunDetail | null | undefined)[] {
  const { readable } = useRunHost(serverId, active);
  return useFetchQueries(
    runIds.map((runId) => ({
      queryKey: runQueryKey(serverId, runId),
      enabled: readable,
      staleTimeMs: STALE_MS,
      dataShape: "value" as const,
      queryFn: () => readRun(serverId, runId),
    })),
    detailsOf,
  );
}

/** What a run was asked to do. A run that has ended is read once and kept. */
export function useGraphRunRequest(serverId: string, runId: string | null): string | null {
  const { readable } = useRunHost(serverId, runId !== null);
  const { data } = useFetchQuery({
    queryKey: runQueryKey(serverId, runId ?? ""),
    enabled: readable && runId !== null,
    immutableWhen: (run: GraphRunDetail | null) => run?.state === "ended",
    dataShape: "value",
    queryFn: () => readRun(serverId, runId!),
  });
  return data?.request?.trim() || null;
}

export interface GraphStatisticsRead {
  status: GraphRunRead;
  statistics: GraphStatistics | null;
  message: string | null;
  retry: () => void;
}

/** How the runs of one graph have gone, counted by the host from their records. */
export function useGraphStatistics(
  serverId: string,
  graphId: string,
  active: boolean,
): GraphStatisticsRead {
  const { readable, read } = useRunHost(serverId, active);
  // COMPAT(savedGraphs): added 2026-12-24; a host can show runs and not count them yet.
  const counts = useSessionStore(
    (state) => state.sessions[serverId]?.serverInfo?.features?.savedGraphs === true,
  );
  const query = useFetchQuery({
    queryKey: statisticsQueryKey(serverId, graphId),
    enabled: readable && counts,
    staleTimeMs: STALE_MS,
    dataShape: "value",
    refetchInterval: ({ state }) => (state.data?.runs.underWay ? COUNT_AGAIN_MS : false),
    queryFn: async () => {
      const { statistics, error } = await clientOf(serverId).getGraphStatistics(graphId);
      if (error) throw new Error(error);
      return statistics;
    },
  });
  const { refetch } = query;
  const retry = useCallback(() => void refetch(), [refetch]);
  return {
    status: readable && !counts ? "unavailable" : read(query),
    statistics: query.data ?? null,
    message: query.error?.message ?? null,
    retry,
  };
}
