import { isDemoSession } from "@/demo/mode";
import { isIsolatedDemoPreview } from "@/demo/preview";
import { hostSupportsEffectiveFeature } from "@/runtime/host-features";
import { useSessionStore } from "@/stores/session-store";
import AsyncStorage from "@/storage/app-storage";
import { useEffect, useState } from "react";
import { create } from "zustand";
import { useFetchQuery } from "@/data/query";
import {
  getHostRuntimeStore,
  useHostRuntimeClient,
  useHostRuntimeIsConnected,
  useHosts,
  useHostRegistryLoaded,
} from "@/runtime/host-runtime";
import { pollingInterval } from "@/runtime/polling";
import { readExecutionInstallation } from "@/execution-installation/policy";
import { useSidebarOrderStore } from "@/stores/sidebar-order-store";
import { useSidebarViewStore } from "@/stores/sidebar-view-store";
import { useSidebarCollapsedSectionsStore } from "@/stores/sidebar-collapsed-sections-store";
import { useSidebarFolderStore } from "@/sidebar-folders/store";
import { applyLocalSidebar, readLocalSidebar } from "./local";
import { subscribeSidebarChanges } from "./changes";
import { SidebarSync, type SidebarSyncStatus } from "./sync";
import { createSidebarOutbox, sidebarSeed, splitThreadFolderPatch } from "./thread-folder-sync";

export const useSidebarSyncStatus = create<{
  status: SidebarSyncStatus | "local";
  error?: string;
  /** True while an explicit user retry (host reconnect and sidebar read) is in flight. */
  retrying: boolean;
  /** Server ID of the sidebar authority host once resolved. */
  serverId?: string;
  /** Whether the sidebar authority stores folders. Folder controls appear only when it does. */
  foldersSupported: boolean;
  /** Whether the sidebar authority files threads in folders and stores places for them. */
  threadFoldersSupported: boolean;
  /**
   * Whether the sidebar authority stores a folder's directory for each machine; `unknown` until
   * its server info arrives.
   */
  folderPlacesPerMachine: "unknown" | "supported" | "unsupported";
  /**
   * Whether the sidebar authority stores the spots of dragged threads; `unknown` until its server
   * info arrives.
   */
  threadSpotSupport: "unknown" | "supported" | "unsupported";
  /**
   * Whether the sidebar authority applies `placeFirst`, so new rows can be placed race-free;
   * `unknown` until its server info arrives.
   */
  placementSupport: "unknown" | "supported" | "unsupported";
  /** True once this synchronizer has applied a Host snapshot, so local order is reconciled. */
  hostSnapshotApplied: boolean;
  /**
   * True once this synchronizer has completed at least one successful Host sync for the current
   * authority host. Remains true across subsequent disconnects so post-load outages can surface.
   */
  hasSyncedOnce: boolean;
}>(() => ({
  status: "local",
  retrying: false,
  foldersSupported: false,
  threadFoldersSupported: false,
  folderPlacesPerMachine: "unknown",
  threadSpotSupport: "unknown",
  placementSupport: "unknown",
  hostSnapshotApplied: false,
  hasSyncedOnce: false,
}));

let activeSidebarSync: SidebarSync | null = null;
let activeSidebarRetry: Promise<void> | null = null;

/**
 * Explicitly retry sidebar sync from the notice button: show progress right away,
 * trigger a targeted host reconnect when the sidebar host is offline, then refresh state.
 */
export function retrySidebarSync(options?: { invalidate?: () => Promise<unknown> }): Promise<void> {
  if (activeSidebarRetry) return activeSidebarRetry;
  const { serverId } = useSidebarSyncStatus.getState();
  useSidebarSyncStatus.setState({ retrying: true });
  let settled = false;
  let run: Promise<void> | null = null;
  run = (async () => {
    try {
      const store = getHostRuntimeStore();
      if (serverId) {
        const snapshot = store.getSnapshot(serverId);
        if (!snapshot?.client || snapshot.connectionStatus !== "online") {
          await store.reconnectHost(serverId);
        }
      } else if (typeof store.getHosts === "function") {
        const offlineIds = store
          .getHosts()
          .map((host) => host.serverId)
          .filter((id) => {
            const snapshot = store.getSnapshot(id);
            return !snapshot?.client || snapshot.connectionStatus !== "online";
          });
        await Promise.all(offlineIds.map((id) => store.reconnectHost(id)));
      }
      if (activeSidebarSync) {
        await activeSidebarSync.refresh();
      } else if (options?.invalidate) {
        await options.invalidate();
      }
    } catch (error) {
      if (useSidebarSyncStatus.getState().serverId === serverId) {
        useSidebarSyncStatus.setState({
          status: "pending",
          error: error instanceof Error ? error.message : "Unable to sync sidebar.",
        });
      }
    } finally {
      settled = true;
      if (activeSidebarRetry === run) activeSidebarRetry = null;
      useSidebarSyncStatus.setState({ retrying: false });
    }
  })();
  if (!settled) activeSidebarRetry = run;
  return run;
}

interface PersistHydration {
  hasHydrated(): boolean;
  onFinishHydration(listener: () => void): () => void;
}
function waitForHydration(persist: PersistHydration): Promise<void> {
  if (persist.hasHydrated()) return Promise.resolve();
  return new Promise((resolve) => {
    const release = persist.onFinishHydration(() => {
      release();
      resolve();
    });
  });
}

export function useSidebarSync(): void {
  const demo = isDemoSession() || isIsolatedDemoPreview;
  const hosts = useHosts();
  const loaded = useHostRegistryLoaded();
  const installation = readExecutionInstallation();
  // Never switch authorities because a daemon temporarily disconnects.
  const hostAuthority = installation?.environments.find(
    (environment) => environment.kind === "host",
  )?.serverId;
  const standaloneAuthority = useSessionStore((state) => {
    const ids = hosts.map((host) => host.serverId).sort();
    const capable = ids.find(
      (id) => state.sessions[id]?.serverInfo?.features?.sidebarState === true,
    );
    if (capable) return capable;
    // Old standalone daemons get an explicit update message after discovery finishes.
    const discovered = ids.every((id) => state.sessions[id]?.serverInfo != null);
    return discovered ? ids[0] : undefined;
  });
  const serverId = hostAuthority ?? standaloneAuthority;
  const foldersSupported = useSessionStore(
    (state) =>
      !demo &&
      serverId !== undefined &&
      hostSupportsEffectiveFeature(state.sessions[serverId], "sidebarFolders"),
  );
  const threadFoldersSupported = useSessionStore(
    (state) =>
      !demo &&
      serverId !== undefined &&
      hostSupportsEffectiveFeature(state.sessions[serverId], "threadFolders"),
  );
  const folderPlacesPerMachine = useSessionStore((state) => {
    if (demo || serverId === undefined) return "unsupported" as const;
    const serverInfo = state.sessions[serverId]?.serverInfo;
    if (!serverInfo) return "unknown" as const;
    return serverInfo.features?.folderPlacesPerMachine === true
      ? ("supported" as const)
      : ("unsupported" as const);
  });
  const threadSpotSupport = useSessionStore((state) => {
    if (demo || serverId === undefined) return "unsupported" as const;
    const serverInfo = state.sessions[serverId]?.serverInfo;
    if (!serverInfo) return "unknown" as const;
    return serverInfo.features?.threadSpots === true
      ? ("supported" as const)
      : ("unsupported" as const);
  });
  const placementSupport = useSessionStore((state) => {
    if (demo || serverId === undefined) return "unsupported" as const;
    const serverInfo = state.sessions[serverId]?.serverInfo;
    if (!serverInfo) return "unknown" as const;
    return serverInfo.features?.sidebarPlacement === true
      ? ("supported" as const)
      : ("unsupported" as const);
  });
  const sidebarStateEventsSupported = useSessionStore(
    (state) =>
      !demo &&
      serverId !== undefined &&
      state.sessions[serverId]?.serverInfo?.features?.sidebarStateEvents === true,
  );
  const runtimeClient = useHostRuntimeClient(serverId ?? "");
  const isConnected = useHostRuntimeIsConnected(serverId ?? "");
  useEffect(() => {
    useSidebarSyncStatus.setState({
      foldersSupported,
      threadFoldersSupported,
      folderPlacesPerMachine,
      threadSpotSupport,
      placementSupport,
      serverId,
    });
  }, [
    foldersSupported,
    threadFoldersSupported,
    folderPlacesPerMachine,
    threadSpotSupport,
    placementSupport,
    serverId,
  ]);
  const [sync, setSync] = useState<SidebarSync | null>(null);
  useEffect(() => {
    if (demo || !loaded || !serverId) return;
    let cancelled = false;
    let current: SidebarSync | null = null;
    let unsubscribe = () => {};
    useSidebarSyncStatus.setState({
      status: "loading",
      error: undefined,
      hostSnapshotApplied: false,
      hasSyncedOnce: false,
      serverId,
    });
    const outbox = createSidebarOutbox(AsyncStorage, serverId);
    function threadFoldersAdvertised() {
      return (
        useSessionStore.getState().sessions[serverId!]?.serverInfo?.features?.threadFolders === true
      );
    }
    function client() {
      const snapshot = getHostRuntimeStore().getSnapshot(serverId!);
      if (!snapshot?.client || snapshot.connectionStatus !== "online")
        throw new Error("Sidebar host is disconnected");
      return snapshot.client;
    }
    void Promise.all([
      waitForHydration(useSidebarOrderStore.persist),
      waitForHydration(useSidebarViewStore.persist),
      waitForHydration(useSidebarCollapsedSectionsStore.persist),
      waitForHydration(useSidebarFolderStore.persist),
    ]).then(() => {
      if (cancelled) return undefined;
      current = new SidebarSync({
        pendingKey: `sidebar-sync-outbox:${serverId}`,
        read: async (ifNoneMatchRevision) => {
          const response = await client().readSidebarState(
            ifNoneMatchRevision !== undefined ? { ifNoneMatchRevision } : undefined,
          );
          return response.notModified
            ? { ...response.snapshot, notModified: true }
            : response.snapshot;
        },
        change: async (change) => (await client().changeSidebarState(change)).snapshot,
        readLocal: () => sidebarSeed(readLocalSidebar()),
        hold: (patch) => {
          if (threadFoldersAdvertised()) return { send: patch, held: null };
          const { base, threadFolders } = splitThreadFolderPatch(patch);
          return { send: base ?? {}, held: threadFolders };
        },
        applyLocal: (state) => {
          applyLocalSidebar(state);
          if (!cancelled) {
            useSidebarSyncStatus.setState({ hostSnapshotApplied: true, hasSyncedOnce: true });
          }
        },
        loadPending: outbox.load,
        savePending: outbox.save,
        status: (status, error) => {
          if (!cancelled) {
            useSidebarSyncStatus.setState((previous) => ({
              status,
              error,
              hasSyncedOnce: previous.hasSyncedOnce || status === "synced",
            }));
          }
        },
      });
      const active = current;
      activeSidebarSync = active;
      unsubscribe = subscribeSidebarChanges((patch) => active.record(patch));
      setSync(active);
      return undefined;
    });
    return () => {
      cancelled = true;
      unsubscribe();
      current?.stop();
      if (activeSidebarSync === current) activeSidebarSync = null;
      setSync(null);
    };
  }, [demo, loaded, serverId]);
  useEffect(() => {
    if (demo || !sync) return;
    if (isConnected) {
      void sync.refresh();
      return;
    }
    const initialSnapshot = getHostRuntimeStore().getSnapshot(serverId ?? "");
    const initialStatus = initialSnapshot?.connectionStatus;
    // Do not force a premature disconnected error during initial boot while the host is still
    // dialing its first connection; wait for either connection or a real offline/error state.
    if (
      !useSidebarSyncStatus.getState().hasSyncedOnce &&
      (initialStatus === undefined || initialStatus === "idle" || initialStatus === "connecting")
    ) {
      return;
    }
    let active = true;
    void (async () => {
      await sync.refresh();
      if (!active) return;
      const snapshot = getHostRuntimeStore().getSnapshot(serverId ?? "");
      const stillDisconnected = !snapshot?.client || snapshot.connectionStatus !== "online";
      if (
        stillDisconnected &&
        useSidebarSyncStatus.getState().error !== "Sidebar host is disconnected"
      ) {
        await sync.refresh();
      }
    })();
    return () => {
      active = false;
    };
    // Also when the authority starts advertising thread folders, so held edits go at once.
  }, [demo, sync, isConnected, serverId, threadFoldersSupported]);
  useEffect(() => {
    if (demo || !sync || !sidebarStateEventsSupported || !runtimeClient || !isConnected) return;
    let seenSnapshot = false;
    const observation = runtimeClient.observeEvents(["sidebar.state.changed"]);
    const unsubscribe = observation.subscribe({
      snapshot: () => {
        if (seenSnapshot) void sync.refresh();
        seenSnapshot = true;
      },
      update: (message) => {
        if (message.type === "sidebar.state.changed") {
          sync.applyRemoteSnapshot({
            revision: message.payload.revision,
            state: message.payload.state,
          });
        }
      },
    });
    return () => {
      unsubscribe();
      void observation.release().catch(() => undefined);
    };
  }, [demo, sync, sidebarStateEventsSupported, runtimeClient, isConnected]);
  useFetchQuery({
    queryKey: ["sidebar-state", serverId],
    queryFn: async () => {
      await sync?.refresh();
      return null;
    },
    enabled: !demo && sync !== null,
    // COMPAT(sidebarStateEvents): added 2026-11-30, remove 5s polling fallback after 2027-05-30
    // once the supported daemon floor advertises sidebarStateEvents.
    refetchInterval: pollingInterval({
      activeMs: sidebarStateEventsSupported ? 60_000 : 5_000,
      idleMs: 60_000,
    }),
    retry: false,
    dataShape: "value",
    staleTimeMs: 0,
  });
}
