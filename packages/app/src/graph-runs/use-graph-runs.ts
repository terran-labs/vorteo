import { useEffect, useMemo } from "react";
import { useQueryClient, type QueryClient, type UseQueryResult } from "@tanstack/react-query";
import { useShallow } from "zustand/react/shallow";
import type { GraphRunDetail, GraphRunSummary } from "@getpaseo/protocol/graph-runs";
import { useFetchQueries, useFetchQuery } from "@/data/query";
import { i18n } from "@/i18n/i18next";
import { getHostRuntimeStore, useHostRuntimeConnectionStatuses } from "@/runtime/host-runtime";
import { useSessionStore } from "@/stores/session-store";
import { withChangedRun } from "./model";

/** Changes are pushed, so a list is asked for again only when it was not watched for a while. */
const STALE_MS = 60_000;

function runsQueryKey(serverId: string) {
  return ["graph-runs", serverId, "list"] as const;
}

function runQueryKey(serverId: string, runId: string) {
  return ["graph-runs", serverId, "run", runId] as const;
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

/** Keeps the lists, and the run whose drawing is open, as the hosts say they are. */
function followRuns(serverId: string, queryClient: QueryClient): () => void {
  const observation = clientOf(serverId).observeEvents(["graph.run.changed"]);
  const stopFollowing = observation.subscribe({
    // Also after a reconnect: what changed meanwhile was not pushed.
    snapshot: () => void queryClient.invalidateQueries({ queryKey: ["graph-runs", serverId] }),
    update: (message) => {
      if (message.type !== "graph.run.changed") return;
      const { run } = message.payload;
      const queryKey = runsQueryKey(serverId);
      // A list on its way may be from before this change and would undo it.
      if (queryClient.isFetching({ queryKey }) > 0) {
        void queryClient.invalidateQueries({ queryKey });
      }
      queryClient.setQueryData<GraphRunSummary[]>(queryKey, (runs) =>
        runs ? withChangedRun(runs, run) : runs,
      );
      void queryClient.invalidateQueries({ queryKey: runQueryKey(serverId, run.runId) });
    },
  });
  return () => {
    stopFollowing();
    void observation.release().catch(() => undefined);
  };
}

function useFollowedHosts(serverIds: readonly string[]): GraphRunHosts {
  const hosts = useGraphRunHosts(serverIds);
  const { online } = hosts;
  const queryClient = useQueryClient();
  useEffect(() => {
    const stops = online.map((serverId) => followRuns(serverId, queryClient));
    return () => stops.forEach((stop) => stop());
  }, [online, queryClient]);
  return hosts;
}

function listsOf(results: UseQueryResult<GraphRunSummary[], Error>[]) {
  return results.map(({ data }) => data);
}

/** Every host's runs. A host keeps its last list while it is disconnected. */
export function useGraphRunLists(
  serverIds: readonly string[],
): ReadonlyMap<string, readonly GraphRunSummary[]> {
  const { offered, online } = useFollowedHosts(serverIds);
  const lists = useFetchQueries(
    offered.map((serverId) => ({
      queryKey: runsQueryKey(serverId),
      enabled: online.includes(serverId),
      staleTimeMs: STALE_MS,
      dataShape: "value" as const,
      queryFn: async () => {
        const { runs, error } = await clientOf(serverId).listGraphRuns();
        if (error) throw new Error(error);
        return runs;
      },
    })),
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
    queryFn: async () => {
      const { run, error } = await clientOf(serverId).getGraphRun(runId);
      if (error) throw new Error(error);
      return run;
    },
  });
  if (connected && offered.length === 0) return { kind: "unavailable" };
  if (query.data) return { kind: "run", run: query.data };
  if (query.isError) return { kind: "error", message: query.error.message };
  return { kind: query.data === null ? "missing" : "loading" };
}
