import {
  createContext,
  useContext,
  useEffect,
  useMemo,
  useRef,
  type PropsWithChildren,
} from "react";
import { useQueryClient } from "@tanstack/react-query";
import { useShallow } from "zustand/react/shallow";
import { useFetchQueries } from "@/data/query";
import {
  useHosts,
  useHostRuntimeConnectionStatuses,
  getHostRuntimeStore,
} from "@/runtime/host-runtime";
import { useSessionStore } from "@/stores/session-store";
import { useRetainedPanelActive } from "@/components/retained-panel";
import {
  reuseEqualScheduleStates,
  scheduledWorkspaceStates,
  type WorkspaceScheduleState,
} from "./scheduled-workspaces";

const EMPTY_KEYS: ReadonlyMap<string, WorkspaceScheduleState> = new Map();
const ScheduledWorkspaces = createContext(EMPTY_KEYS);

interface HostScheduleSubscription {
  client: NonNullable<ReturnType<ReturnType<typeof getHostRuntimeStore>["getClient"]>>;
  cleanup: () => void;
}

export function ScheduledWorkspaceProvider({ children }: PropsWithChildren) {
  const hosts = useHosts();
  const active = useRetainedPanelActive();
  const queryClient = useQueryClient();
  const serverIds = useMemo(() => hosts.map((host) => host.serverId), [hosts]);
  const statuses = useHostRuntimeConnectionStatuses(serverIds);
  const agentMaps = useSessionStore(
    useShallow((state) => serverIds.map((id) => state.sessions[id]?.agents)),
  );
  const scheduleEventSupport = useSessionStore(
    useShallow((state) =>
      serverIds.map((id) => state.sessions[id]?.serverInfo?.features?.scheduleEvents === true),
    ),
  );
  const subscriptionsRef = useRef<Map<string, HostScheduleSubscription>>(new Map());
  const previouslySubscribedRef = useRef<Set<string>>(new Set());
  const desiredIds = useMemo(
    () =>
      active
        ? serverIds.filter(
            (serverId, index) => statuses.get(serverId) === "online" && scheduleEventSupport[index],
          )
        : [],
    [active, serverIds, statuses, scheduleEventSupport],
  );
  useEffect(() => {
    const subscriptions = subscriptionsRef.current;
    const previouslySubscribed = previouslySubscribedRef.current;
    const desiredSet = new Set(desiredIds);
    for (const [serverId, entry] of subscriptions) {
      if (!desiredSet.has(serverId)) {
        entry.cleanup();
        subscriptions.delete(serverId);
      }
    }
    for (const serverId of desiredIds) {
      const client = getHostRuntimeStore().getClient(serverId);
      const existing = subscriptions.get(serverId);
      if (existing) {
        if (existing.client === client) continue;
        existing.cleanup();
        subscriptions.delete(serverId);
      }
      if (!client) continue;
      if (previouslySubscribed.has(serverId)) {
        void queryClient.invalidateQueries({
          queryKey: ["schedules", "workspace-indicators", serverId],
        });
      }
      previouslySubscribed.add(serverId);
      let seenSnapshot = false;
      const observation = client.observeEvents(["schedule.changed"]);
      const unsubscribe = observation.subscribe({
        snapshot: () => {
          if (seenSnapshot) {
            void queryClient.invalidateQueries({
              queryKey: ["schedules", "workspace-indicators", serverId],
            });
          }
          seenSnapshot = true;
        },
        update: (message) => {
          if (message.type === "schedule.changed") {
            void queryClient.invalidateQueries({
              queryKey: ["schedules", "workspace-indicators", serverId],
            });
          }
        },
      });
      subscriptions.set(serverId, {
        client,
        cleanup: () => {
          unsubscribe();
          void observation.release().catch(() => undefined);
        },
      });
    }
  }, [desiredIds, queryClient]);
  useEffect(() => {
    const subscriptions = subscriptionsRef.current;
    return () => {
      for (const entry of subscriptions.values()) entry.cleanup();
      subscriptions.clear();
    };
  }, []);
  // One query per host preserves its last known association while disconnected.
  // One collection feeds Standing membership and archive guards, including Git actions outside the sidebar.
  const queries = useFetchQueries(
    serverIds.map((serverId, index) => {
      // COMPAT(scheduleEvents): added 2026-11-30, remove 15s polling fallback after 2027-05-30
      // once the supported daemon floor advertises scheduleEvents.
      const pollIntervalMs = scheduleEventSupport[index] ? 60_000 : 15_000;
      return {
        queryKey: ["schedules", "workspace-indicators", serverId],
        enabled: active && statuses.get(serverId) === "online",
        staleTimeMs: 5_000,
        refetchInterval: active ? pollIntervalMs : false,
        dataShape: "list" as const,
        queryFn: async () => {
          const client = getHostRuntimeStore().getClient(serverId);
          if (!client) throw new Error("Host disconnected");
          const payload = await client.scheduleList();
          if (payload.error) throw new Error(payload.error);
          return payload.schedules;
        },
      };
    }),
  );
  const previousKeysRef = useRef(EMPTY_KEYS);
  // Recomputed on every render because a schedule can expire with time alone; the previous Map
  // is published again when the states are the same, so an unrelated agent update changes nothing.
  const keys = reuseEqualScheduleStates(
    previousKeysRef.current,
    scheduledWorkspaceStates(
      serverIds.map((serverId, index) => ({
        serverId,
        schedules: queries[index].data ?? [],
        agents: agentMaps[index] ?? new Map(),
      })),
      Date.now(),
    ),
  );
  previousKeysRef.current = keys;
  return <ScheduledWorkspaces.Provider value={keys}>{children}</ScheduledWorkspaces.Provider>;
}

export function useWorkspaceScheduleStates() {
  return useContext(ScheduledWorkspaces);
}

export function useWorkspaceScheduleState(serverId: string, workspaceId: string) {
  return useWorkspaceScheduleStates().get(`${serverId}:${workspaceId}`);
}
