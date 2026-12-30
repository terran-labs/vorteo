import { useMemo } from "react";
import type { UseQueryResult } from "@tanstack/react-query";
import type { ProviderResetView } from "@getpaseo/protocol/provider-reset";
import { useFetchQueries } from "@/data/query";
import { useHostRuntimeClient, useHostRuntimeIsConnected } from "@/runtime/host-runtime";
import { useHostDeferredReady } from "@/runtime/reconnect-priority";
import { useSessionStore } from "@/stores/session-store";
import { providerResetQueryOptions } from "./reset-query";
import { soonestExpiringReset, type ExpiringReset } from "./reset-state";

const viewsOf = (results: UseQueryResult<ProviderResetView, Error>[]) =>
  results.map((result) => result.data);

/**
 * Each account's reset credit that expires within the warning week, by provider ID. It shares
 * the reset dialog's reads, so opening an account or applying a reset keeps it current, and a
 * host without reset management simply reports none. `now` is the caller's clock: the countdown
 * moves with it and needs no new read.
 */
export function useExpiringResets(
  serverId: string | null,
  providerIds: readonly string[],
  now: number,
  active = true,
): ReadonlyMap<string, ExpiringReset> {
  const hostId = serverId ?? "";
  const client = useHostRuntimeClient(hostId);
  const connected = useHostRuntimeIsConnected(hostId);
  const deferredReady = useHostDeferredReady(hostId);
  const supported = useSessionStore(
    (state) => state.sessions[hostId]?.serverInfo?.features?.providerResetManagement === true,
  );
  const clientGeneration = useSessionStore((state) => state.sessions[hostId]?.clientGeneration);
  const enabled = Boolean(active && client && connected && supported && deferredReady);
  const inputs = useMemo(
    () =>
      providerIds.map((providerId) =>
        providerResetQueryOptions({
          serverId,
          providerId,
          clientGeneration,
          client,
          enabled,
          poll: "slow",
        }),
      ),
    [providerIds, serverId, clientGeneration, client, enabled],
  );
  const views = useFetchQueries(inputs, viewsOf);
  return useMemo(() => {
    const expiring = new Map<string, ExpiringReset>();
    if (!supported) return expiring;
    providerIds.forEach((providerId, index) => {
      const found = soonestExpiringReset(views[index], now);
      if (found) expiring.set(providerId, found);
    });
    return expiring;
  }, [providerIds, views, now, supported]);
}

/** The accounts worth reading: a signed-out account offers Reconnect instead of its resets. */
export function resetAccountIds(
  accounts: readonly { providerId: string; disconnected: boolean }[],
): string[] {
  return accounts.filter((account) => !account.disconnected).map((account) => account.providerId);
}
