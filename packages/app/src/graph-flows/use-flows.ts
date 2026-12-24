import { useMemo } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { useFetchQuery } from "@/data/query";
import { flowStoreFor, readFlowDraft, type FlowDraft, type FlowSummary } from "./model/flow-store";
import type { SavedGraph } from "./model/engine";
import { formatProblems, type FlowProblem } from "./model/problems";

function flowsKey(serverId: string) {
  return ["graph-flows", serverId] as const;
}

export function useFlowStore(serverId: string) {
  return useMemo(() => flowStoreFor(serverId), [serverId]);
}

export function useFlows(serverId: string) {
  const store = useFlowStore(serverId);
  return useFetchQuery<FlowSummary[]>({
    queryKey: [...flowsKey(serverId), "list"],
    queryFn: () => store.list(),
    dataShape: "list",
    staleTimeMs: 0,
  });
}

export interface OpenFlow {
  newest: SavedGraph | null;
  draft: FlowDraft | null;
}

/** What the editor starts from. It keeps its own copy, so this is read once per opening. */
export function useOpenFlow(serverId: string, flowId: string) {
  const store = useFlowStore(serverId);
  return useFetchQuery<OpenFlow>({
    queryKey: [...flowsKey(serverId), "open", flowId],
    queryFn: async () => {
      const [newest, draft] = await Promise.all([
        store.get(flowId),
        readFlowDraft(serverId, flowId),
      ]);
      return { newest, draft };
    },
    dataShape: "value",
    staleTimeMs: 0,
    gcTime: 0,
  });
}

export function useFlowVersions(serverId: string, flowId: string) {
  const store = useFlowStore(serverId);
  return useFetchQuery<number[]>({
    queryKey: [...flowsKey(serverId), "versions", flowId],
    queryFn: () => store.versions(flowId),
    dataShape: "list",
    staleTimeMs: 0,
  });
}

export function useFlowVersion(serverId: string, flowId: string, version: number | null) {
  const store = useFlowStore(serverId);
  return useFetchQuery<SavedGraph | null>({
    queryKey: [...flowsKey(serverId), "version", flowId, version],
    queryFn: () => (version === null ? null : store.get(flowId, version)),
    enabled: version !== null,
    dataShape: "value",
    staleTimeMs: 0,
  });
}

/** Reads the lists again after a save. An open editor keeps its own copy. */
export function useRefreshFlows(serverId: string) {
  const client = useQueryClient();
  return useMemo(
    () => () => {
      void client.invalidateQueries({ queryKey: [...flowsKey(serverId), "list"] });
      void client.invalidateQueries({ queryKey: [...flowsKey(serverId), "versions"] });
    },
    [client, serverId],
  );
}

const NO_PROBLEMS: FlowProblem[] = [];

/**
 * What stands in the way of a save. The format is checked as you type; the store's own checks
 * run once the format is right, since they cannot read a flow without it.
 */
export function useFlowProblems(serverId: string, graph: SavedGraph): FlowProblem[] {
  const store = useFlowStore(serverId);
  const format = useMemo(() => formatProblems(graph), [graph]);
  const rules = useFetchQuery<FlowProblem[]>({
    queryKey: [...flowsKey(serverId), "check", graph],
    queryFn: () => store.check(graph),
    enabled: format.length === 0,
    dataShape: "list",
    staleTimeMs: 60_000,
    gcTime: 0,
  });
  return format.length ? format : (rules.data ?? NO_PROBLEMS);
}
