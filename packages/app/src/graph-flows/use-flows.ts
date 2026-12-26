import { useEffect, useMemo } from "react";
import { useQueryClient, type QueryClient } from "@tanstack/react-query";
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { refetchAfterPush } from "@/data/push-router";
import { useFetchQuery } from "@/data/query";
import { createSharedFollow } from "@/data/shared-follow";
import { useDebouncedValue } from "@/hooks/use-debounced-value";
import { i18n } from "@/i18n/i18next";
import { getHostRuntimeStore, useHostRuntimeIsConnected } from "@/runtime/host-runtime";
import { useFlowKeeper } from "./availability";
import {
  flowStoreFor,
  readUnreadable,
  type FlowHome,
  type FlowStore,
  type FlowSummary,
  type OpenFlow,
  type Unreadable,
} from "./model/flow-store";
import type { SavedGraph } from "./model/engine";
import { formatProblems, type FlowProblem } from "./model/problems";
import { watchOtherTabs } from "./model/shared-storage";

export { useFlowKeeper };
export type { OpenFlow };

/** Long enough to type a word in, so a check goes out for each pause and not for each key. */
const CHECK_DELAY_MS = 300;

function flowsKey(serverId: string) {
  return ["graph-flows", serverId] as const;
}

/** Throws while the Host is disconnected. */
export function clientOf(serverId: string) {
  const client = getHostRuntimeStore().getClient(serverId);
  if (!client) throw new Error(i18n.t("workspace.terminal.hostDisconnected"));
  return client;
}

/** The pages wait for the keeper, so it is known wherever flows are read or written. */
export function useFlowHome(serverId: string): FlowHome {
  const keeper = useFlowKeeper(serverId) ?? "device";
  return useMemo(() => ({ serverId, keeper }), [keeper, serverId]);
}

export function useFlowStore(serverId: string): FlowStore {
  const home = useFlowHome(serverId);
  return useMemo(() => flowStoreFor(home, () => clientOf(serverId)), [home, serverId]);
}

/** Asks again for what the Host says has changed. An open editor keeps its own copy. */
function followHost(serverId: string, client: DaemonClient, queryClient: QueryClient): () => void {
  const refetch = (...what: string[]) =>
    refetchAfterPush(queryClient, [...flowsKey(serverId), "host", ...what]);
  const observation = client.observeEvents(["graph.changed"]);
  const stopFollowing = observation.subscribe({
    // Also after a reconnect: what changed meanwhile was not pushed.
    snapshot: () => ["list", "versions", "newest", "check"].forEach((what) => refetch(what)),
    update: (message) => {
      if (message.type !== "graph.changed") return;
      const { graphId } = message.payload.graph;
      refetch("list");
      refetch("versions", graphId);
      refetch("newest", graphId);
      // A flow may call the one that changed, so what was right about it may not be now.
      refetch("check");
    },
  });
  return () => {
    stopFollowing();
    void observation.release().catch(() => undefined);
  };
}

// A page has several readers of its flows. Each change is asked about once for all of them.
const shareHost = createSharedFollow<DaemonClient>();
const shareTabs = createSharedFollow<string>();

/**
 * Where a page reads flows, kept as the Host and the other tabs say they are. `ready` is false
 * while the Host that keeps them is disconnected; what was read before then stays on the page.
 */
function useFlowSource(serverId: string, enabled = true) {
  const store = useFlowStore(serverId);
  const refresh = useRefreshFlows(serverId);
  const queryClient = useQueryClient();
  const connected = useHostRuntimeIsConnected(serverId);
  const onHost = store.keeper === "host";
  useEffect(() => {
    if (!enabled) return undefined;
    return shareTabs(serverId, queryClient, () => watchOtherTabs(serverId, refresh));
  }, [enabled, queryClient, refresh, serverId]);
  useEffect(() => {
    if (!enabled || !onHost || !connected) return undefined;
    const client = clientOf(serverId);
    return shareHost(client, queryClient, () => followHost(serverId, client, queryClient));
  }, [connected, enabled, onHost, queryClient, serverId]);
  return { store, ready: !onHost || connected, key: [...flowsKey(serverId), store.keeper] };
}

/** Whether the Host that keeps the flows is out of reach, so nothing can be read or saved. */
export function useFlowsOutOfReach(serverId: string): boolean {
  const connected = useHostRuntimeIsConnected(serverId);
  return useFlowKeeper(serverId) === "host" && !connected;
}

export function useFlows(serverId: string, enabled = true) {
  const { store, ready, key } = useFlowSource(serverId, enabled);
  return useFetchQuery<FlowSummary[]>({
    queryKey: [...key, "list"],
    queryFn: () => store.list(),
    enabled: enabled && ready,
    dataShape: "list",
    staleTimeMs: 0,
  });
}

/** What the editor starts from. It keeps its own copy, so this is read once per opening. */
export function useOpenFlow(serverId: string, flowId: string) {
  const { store, ready, key } = useFlowSource(serverId);
  return useFetchQuery<OpenFlow>({
    queryKey: [...key, "open", flowId],
    queryFn: () => store.open(flowId),
    enabled: ready,
    dataShape: "value",
    staleTimeMs: 0,
    gcTime: 0,
  });
}

export interface NewestFlow {
  /** The newest saved version, or the draft of a flow that was never saved. */
  graph: SavedGraph | null;
  /** The number of the newest saved version, also when that one cannot be read. */
  version: number | null;
}

export function useNewestFlow(serverId: string, flowId: string, enabled: boolean) {
  const { store, ready, key } = useFlowSource(serverId);
  return useFetchQuery<NewestFlow>({
    queryKey: [...key, "newest", flowId],
    queryFn: async () => {
      const { newest, draft, unread = null } = await store.open(flowId);
      return { graph: newest ?? draft?.graph ?? null, version: newest?.version ?? unread };
    },
    enabled: enabled && ready,
    dataShape: "value",
    staleTimeMs: 0,
  });
}

/** What is stored on this device and cannot be read. */
export function useUnreadableFlows(serverId: string) {
  return useFetchQuery<Unreadable[]>({
    queryKey: [...flowsKey(serverId), "unreadable"],
    queryFn: () => readUnreadable(serverId),
    dataShape: "list",
    staleTimeMs: 0,
  });
}

export function useFlowVersions(serverId: string, flowId: string) {
  const { store, ready, key } = useFlowSource(serverId);
  return useFetchQuery<number[]>({
    queryKey: [...key, "versions", flowId],
    queryFn: () => store.versions(flowId),
    enabled: ready,
    dataShape: "list",
    staleTimeMs: 0,
  });
}

export function useFlowVersion(serverId: string, flowId: string, version: number | null) {
  const store = useFlowStore(serverId);
  const outOfReach = useFlowsOutOfReach(serverId);
  return useFetchQuery<SavedGraph | null>({
    queryKey: [...flowsKey(serverId), store.keeper, "version", flowId, version],
    queryFn: () => (version === null ? null : store.get(flowId, version)),
    enabled: version !== null && !outOfReach,
    dataShape: "value",
    staleTimeMs: 0,
  });
}

/** Reads the lists again after a save. An open editor keeps its own copy. */
export function useRefreshFlows(serverId: string) {
  const client = useQueryClient();
  return useMemo(
    () => () => {
      const [root, own] = flowsKey(serverId);
      for (const keeper of ["device", "host"]) {
        for (const what of ["list", "versions", "newest"]) {
          void client.invalidateQueries({ queryKey: [root, own, keeper, what] });
        }
      }
      void client.invalidateQueries({ queryKey: [root, own, "unreadable"] });
    },
    [client, serverId],
  );
}

const NO_PROBLEMS: FlowProblem[] = [];

/**
 * What stands in the way of a save. The format is checked as you type. The Host's own rules are
 * asked for once the format is right, since they cannot read a flow without it.
 */
export function useFlowProblems(serverId: string, graph: SavedGraph): FlowProblem[] {
  const store = useFlowStore(serverId);
  const connected = useHostRuntimeIsConnected(serverId);
  const format = useMemo(() => formatProblems(graph), [graph]);
  const asked = useDebouncedValue(graph, CHECK_DELAY_MS);
  const rules = useFetchQuery<FlowProblem[]>({
    queryKey: [...flowsKey(serverId), store.keeper, "check", asked],
    queryFn: () => store.check(asked),
    enabled: store.keeper === "host" && connected && format.length === 0,
    dataShape: "list",
    staleTimeMs: 60_000,
    gcTime: 0,
  });
  return format.length ? format : (rules.data ?? NO_PROBLEMS);
}
