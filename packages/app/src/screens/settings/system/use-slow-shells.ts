import type { UseQueryResult } from "@tanstack/react-query";
import { useFetchQueries } from "@/data/query";
import { useHostFeatureMap } from "@/runtime/host-features";
import { getHostRuntimeStore, useHosts } from "@/runtime/host-runtime";

/** A computer whose own shell opens slowly, which slows every command agents run there. */
export interface SlowShell {
  /** The Host's server ID or the node's ID. */
  id: string;
  label: string;
  warning: string;
}

/** One entry per computer: the same node can be linked to more than one Host. */
function distinct(results: UseQueryResult<SlowShell[], Error>[]): SlowShell[] {
  const found = new Map<string, SlowShell>();
  for (const { data } of results) for (const shell of data ?? []) found.set(shell.id, shell);
  return [...found.values()];
}

/** Connected Hosts and their linked nodes whose shell the last check found slow. */
export function useSlowShells(): SlowShell[] {
  const hosts = useHosts();
  const supported = useHostFeatureMap(
    hosts.map((host) => host.serverId),
    "executionNodes",
  );
  return useFetchQueries(
    hosts.map(({ serverId, label }) => ({
      dataShape: "list" as const,
      queryKey: ["shell-start", serverId],
      enabled: supported.get(serverId) === true,
      queryFn: async (): Promise<SlowShell[]> => {
        const client = getHostRuntimeStore().getClient(serverId);
        if (!client) throw new Error("The host is disconnected.");
        const { nodes, hostTelemetry } = await client.listNodesSnapshot();
        return [
          { id: serverId, label, warning: hostTelemetry?.shellStart?.warning },
          ...nodes.map((node) => ({
            id: node.nodeId,
            label: node.label,
            warning: node.shellStart?.warning,
          })),
        ].flatMap(({ warning, ...computer }) => (warning ? [{ ...computer, warning }] : []));
      },
      retry: false,
      staleTimeMs: 60_000,
    })),
    distinct,
  );
}
