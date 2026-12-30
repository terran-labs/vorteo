import { isProviderSelectable } from "./provider-availability";
import { useMemo } from "react";
import { useFetchQueries } from "@/data/query";
import { useHostRuntimeClient, useHostRuntimeIsConnected } from "@/runtime/host-runtime";
import { useHostDeferredReady } from "@/runtime/reconnect-priority";
import { useSessionStore } from "@/stores/session-store";
import { useProviderUsage } from "@/provider-usage/use-provider-usage";
import { resetProviderIds, providerResetQueryOptions } from "@/provider-usage/reset-query";
import { useProvidersSnapshot } from "@/hooks/use-providers-snapshot";

export function usePresetData(serverId: string | null, active: boolean) {
  const client = useHostRuntimeClient(serverId ?? "");
  const connected = useHostRuntimeIsConnected(serverId ?? "");
  const deferredReady = useHostDeferredReady(serverId);
  const supportsResets = useSessionStore(
    (state) =>
      state.sessions[serverId ?? ""]?.serverInfo?.features?.providerResetManagement === true,
  );
  const clientGeneration = useSessionStore(
    (state) => state.sessions[serverId ?? ""]?.clientGeneration,
  );
  const enabled = Boolean(active && connected && client && supportsResets && deferredReady);
  const { entries } = useProvidersSnapshot(serverId, { cwd: null });
  const providers = useMemo(
    () => resetProviderIds(entries?.filter(isProviderSelectable)),
    [entries],
  );
  const resets = useFetchQueries(
    providers.map((providerId) =>
      providerResetQueryOptions({
        serverId,
        providerId,
        clientGeneration,
        client,
        enabled,
        poll: true,
      }),
    ),
  );
  const hasSelectableProviders = Boolean(entries?.some(isProviderSelectable));
  const { view } = useProviderUsage(serverId, {
    enabled: active && hasSelectableProviders,
    pollActivity: active && hasSelectableProviders,
  });
  // Available reset credits per account, for captions that surface them outside the menu.
  const resetCounts = new Map<string, number>();
  providers.forEach((providerId, index) => {
    const snapshot = resets[index]?.data?.snapshot;
    if (snapshot?.status === "available" && snapshot.availableCount > 0)
      resetCounts.set(providerId, snapshot.availableCount);
  });
  return {
    view,
    resetCounts,
    resetLoadingProviders: new Set(providers.filter((_, index) => resets[index]?.isFetching)),
  };
}
