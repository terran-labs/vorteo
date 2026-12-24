import { useMemo, useSyncExternalStore } from "react";
import { useShallow } from "zustand/react/shallow";
import type { DashboardSample } from "@getpaseo/protocol/messages";
import { useFetchQueries } from "@/data/query";
import { getHostRuntimeStore, type HostRuntimeSnapshot } from "@/runtime/host-runtime";
import { useSessionStore } from "@/stores/session-store";
import { dashboardHistoryKey, fetchAuthorizedDashboardHistory } from "./cache";
import { pollingInterval } from "@/runtime/polling";

export const DASHBOARD_AVAILABILITY = {
  connecting: "Connecting to environment...",
  offline: "Offline",
  checking: "Checking dashboard availability...",
  unsupported: "Hourly collection unavailable on this version",
  rejected: "Credentials rejected",
};

const EMPTY_SAMPLES: readonly DashboardSample[] = [];

function dashboardAvailability(
  snapshot: HostRuntimeSnapshot | null,
  supported: boolean | undefined,
): keyof typeof DASHBOARD_AVAILABILITY | "available" {
  if (snapshot?.authFailureReason) return "rejected";
  const status = snapshot?.connectionStatus;
  if (!status || status === "idle" || status === "connecting") return "connecting";
  if (status !== "online") return "offline";
  if (supported === undefined) return "checking";
  return supported ? "available" : "unsupported";
}

export function useDashboardSources(hosts: readonly { serverId: string; label: string }[]) {
  const store = getHostRuntimeStore();
  const subscription = useMemo(() => {
    let snapshots: (HostRuntimeSnapshot | null)[] = [];
    const read = () => {
      const next = hosts.map(({ serverId }) => store.getSnapshot(serverId));
      if (
        next.length !== snapshots.length ||
        next.some((snapshot, index) => snapshot !== snapshots[index])
      ) {
        snapshots = next;
      }
      return snapshots;
    };
    return { read, subscribe: (listener: () => void) => store.subscribeAll(listener) };
  }, [hosts, store]);
  const snapshots = useSyncExternalStore(
    subscription.subscribe,
    subscription.read,
    subscription.read,
  );
  const capabilities = useSessionStore(
    useShallow((state) =>
      hosts.map(({ serverId }) => {
        const info = state.sessions[serverId]?.serverInfo;
        return info ? info.features?.dashboardMetrics === true : undefined;
      }),
    ),
  );
  // COMPAT(dashboardNamedSources): added 2026-12-12. Remove once the minimum supported daemon
  // advertises Dashboard source names.
  const namedSourcesReported = useSessionStore(
    useShallow((state) =>
      hosts.map(
        ({ serverId }) =>
          state.sessions[serverId]?.serverInfo?.features?.dashboardNamedSources === true,
      ),
    ),
  );
  const inputs = hosts.map((host, index) => {
    const snapshot = snapshots[index] ?? null;
    const availability = dashboardAvailability(snapshot, capabilities[index]);
    return { serverId: host.serverId, label: host.label, snapshot, availability };
  });
  const results = useFetchQueries(
    inputs.map(({ serverId, snapshot, availability }) => {
      const client = snapshot?.client;
      return {
        dataShape: "value",
        queryKey: [
          ...dashboardHistoryKey(serverId),
          snapshot?.authorizationGeneration,
          snapshot?.connectionEpoch,
        ],
        enabled: availability === "available" && Boolean(client),
        gcTime: Infinity,
        staleTimeMs: 60_000,
        refetchInterval: pollingInterval({ activeMs: 60_000, idleMs: 300_000 }),
        retry: false,
        queryFn: async () => {
          if (!client) throw new Error("Reconnect to load dashboard data.");
          return fetchAuthorizedDashboardHistory(() => client.getDashboardMetrics());
        },
      };
    }),
  );
  return inputs.map(({ serverId, label, availability }, index) => {
    const query = results[index]!;
    const data = query.data;
    const samples =
      availability !== "rejected" && availability !== "unsupported" && data?.access === "granted"
        ? data.samples
        : EMPTY_SAMPLES;
    return {
      serverId,
      label,
      availability,
      query,
      samples,
      namedSourcesReported: namedSourcesReported[index] === true,
    };
  });
}

export type DashboardEnvironment = ReturnType<typeof useDashboardSources>[number];
