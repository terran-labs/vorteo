import { useMemo } from "react";
import { useTranslation } from "react-i18next";
import { useFetchQuery } from "@/data/query";
import { useHostRuntimeClient, useHostRuntimeIsConnected } from "@/runtime/host-runtime";
import { pollingInterval } from "@/runtime/polling";
import { useSessionStore } from "@/stores/session-store";
import type { QuotaAccount, QuotaWindowRow } from "./global-quota";
import type { ProviderUsageListPayload } from "./types";

type History = QuotaWindowRow["history"];
/** Provider ID to window ID to that window's last three hours of readings. */
type RecentHistory = ReadonlyMap<string, ReadonlyMap<string, History>>;

function recentHistory(payload: ProviderUsageListPayload): RecentHistory {
  return new Map(
    payload.providers.map((provider) => [
      provider.providerId,
      new Map(
        provider.windows.flatMap((window): [string, History][] => {
          if (!window.recentHistory) return [];
          const points = window.recentHistory.flatMap((point) => {
            const at = Date.parse(point.at);
            return Number.isFinite(at) ? [{ at, used: point.usedPct }] : [];
          });
          return [[window.id, points]];
        }),
      ),
    ]),
  );
}

/**
 * The accounts with each window's history replaced by the host's one-minute readings of the last
 * three hours, for the Hour view. It has its own query, so the shared week list never carries the
 * extra points, and it asks only while `active` and only a host that offers them. Until they
 * arrive, or on an older host, the accounts keep the week's thinned history. An empty series
 * replaces it too: the host looked and found no reading.
 */
export function useRecentHistoryAccounts(
  serverId: string | null,
  accounts: readonly QuotaAccount[],
  active: boolean,
): readonly QuotaAccount[] {
  const { t } = useTranslation();
  const hostId = serverId ?? "";
  const client = useHostRuntimeClient(hostId);
  const connected = useHostRuntimeIsConnected(hostId);
  // COMPAT(providerUsageRecentHistory): added 2026-12-24, remove gate after 2027-06-24.
  const supported = useSessionStore(
    (state) => state.sessions[hostId]?.serverInfo?.features?.providerUsageRecentHistory === true,
  );
  const enabled = Boolean(active && client && connected && supported);
  const { data } = useFetchQuery({
    dataShape: "value",
    queryKey: ["providerUsageRecentHistory", hostId],
    queryFn: async () => {
      if (!client) throw new Error(t("workspace.terminal.hostDisconnected"));
      return recentHistory(await client.listProviderUsage({ recentHistory: true }));
    },
    enabled,
    staleTimeMs: 30_000,
    refetchInterval: enabled ? pollingInterval({ activeMs: 60_000, idleMs: 300_000 }) : false,
    refetchOnWindowFocus: false,
  });
  return useMemo(() => {
    if (!enabled || !data) return accounts;
    return accounts.map((account) => {
      const windows = data.get(account.providerId);
      if (!windows) return account;
      return {
        ...account,
        windows: account.windows.map((window) => {
          const history = windows.get(window.id);
          return history ? { ...window, history } : window;
        }),
      };
    });
  }, [accounts, data, enabled]);
}
