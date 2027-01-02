import type { NodeSummary } from "@getpaseo/protocol/nodes";
import { useFetchQuery } from "@/data/query";
import { useHostRuntimeClient, useHostRuntimeIsConnected } from "@/runtime/host-runtime";

const EMPTY_NODES: readonly NodeSummary[] = [];

/**
 * Lists linked Execution Nodes for the active host via `useFetchQuery`, gated on connection
 * state with a 30s background refresh so load/pressure indicators stay current.
 */
export function useExecutionNodes(
  serverId: string | null | undefined,
  active = true,
): readonly NodeSummary[] {
  const hostId = serverId ?? "";
  const client = useHostRuntimeClient(hostId);
  const connected = useHostRuntimeIsConnected(hostId);

  const query = useFetchQuery<readonly NodeSummary[]>({
    dataShape: "list",
    staleTimeMs: 15_000,
    queryKey: ["executionNodes", hostId],
    queryFn: async () => {
      if (!client || typeof client.listNodes !== "function") return EMPTY_NODES;
      const list = await client.listNodes();
      return Array.isArray(list) ? list : EMPTY_NODES;
    },
    enabled: Boolean(
      active && hostId && client && connected && typeof client.listNodes === "function",
    ),
    refetchInterval: active && connected ? 30_000 : false,
  });

  return query.data ?? EMPTY_NODES;
}
