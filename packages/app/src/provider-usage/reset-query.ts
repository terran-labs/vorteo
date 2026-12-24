import type { ProviderSnapshotEntry } from "@getpaseo/protocol/agent-types";
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { pollingInterval } from "@/runtime/polling";

// Shared workflows name a provider family; reset credits belong to configured accounts.
export function resetProviderIds(
  entries: readonly Pick<ProviderSnapshotEntry, "provider" | "enabled">[] | undefined,
): string[] {
  return (entries ?? []).filter((entry) => entry.enabled).map((entry) => entry.provider);
}

const RESET_POLL = { activeMs: 60_000, idleMs: 300_000 };
/**
 * Each read opens a provider session, and a credit's dates only change when one is granted or
 * used, so a view that only watches for expiring credits reads far less often. A reset applied
 * here invalidates these queries itself.
 */
const RESET_SLOW_POLL = { activeMs: 15 * 60_000, idleMs: 60 * 60_000 };

export function providerResetQueryOptions(input: {
  serverId: string | null;
  providerId: string;
  clientGeneration: number | undefined;
  client: Pick<DaemonClient, "readProviderReset"> | null;
  enabled: boolean;
  poll?: boolean | "slow";
}) {
  return {
    queryKey: ["providerReset", input.serverId, input.providerId, input.clientGeneration],
    queryFn: async () => {
      if (!input.client) throw new Error("Host unavailable");
      return (await input.client.readProviderReset(input.providerId)).view;
    },
    enabled: input.enabled,
    refetchInterval:
      input.enabled && input.poll
        ? pollingInterval(input.poll === "slow" ? RESET_SLOW_POLL : RESET_POLL)
        : (false as const),
    dataShape: "value" as const,
    staleTimeMs: 60_000,
    retry: false as const,
    refetchOnWindowFocus: false as const,
  };
}
