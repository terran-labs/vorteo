import { useCallback, useEffect, useState, useSyncExternalStore } from "react";
import { isDemoSession } from "@/demo/mode";
import { isIsolatedDemoPreview } from "@/demo/preview";
import {
  readRememberedStructure,
  sidebarStructure,
  type SidebarStructure,
} from "@/folders-view/model/structure";
import { readExecutionInstallation } from "@/execution-installation/policy";
import { getHostRuntimeStore, useHostRegistryLoaded, useHosts } from "@/runtime/host-runtime";
import { useSidebarSyncStatus } from "@/sidebar-state/use-sidebar-sync";
import { useSessionStore } from "@/stores/session-store";
import { useShallow } from "zustand/shallow";
import { resolveSidebarAuthorityAnswer, resolveSidebarAuthorityId } from "./sidebar-authority";
import { recordSidebarAuthorityAnswer, useSidebarStructureMemory } from "./structure-memory-store";

export function useSidebarStructure(): SidebarStructure {
  const demo = isDemoSession() || isIsolatedDemoPreview;
  const discovered = useSidebarSyncStatus((state) => state.serverId);
  const installationHost = readExecutionInstallation()?.environments.find(
    (host) => host.kind === "host",
  )?.serverId;
  const publishedHost = installationHost ?? discovered;
  const hosts = useHosts();
  const registryLoaded = useHostRegistryLoaded();
  const rememberedHost = useSidebarStructureMemory((state) => state.authorityId);
  const serverId = resolveSidebarAuthorityId({
    discovered: publishedHost,
    remembered: rememberedHost,
    registered: hosts.map((host) => host.serverId),
  });
  // The chosen Host's own answer, live, whether it was published or remembered.
  const serverInfo = useSessionStore((state) =>
    serverId ? state.sessions[serverId]?.serverInfo : undefined,
  );
  const cachedThreadFolders = useSessionStore((state) =>
    serverId ? state.sessions[serverId]?.cachedServerFeatures?.threadFolders : undefined,
  );
  const answeredHosts = useSessionStore(
    useShallow((state) => hosts.map((host) => Boolean(state.sessions[host.serverId]?.serverInfo))),
  );
  const runtime = getHostRuntimeStore();
  const readConnection = useCallback(
    () => (serverId ? runtime.getSnapshot(serverId) : null),
    [runtime, serverId],
  );
  const connection = useSyncExternalStore(
    (notify) => (serverId ? runtime.subscribe(serverId, notify) : () => undefined),
    readConnection,
    readConnection,
  );
  const onlineEpoch =
    connection?.connectionStatus === "online"
      ? `${connection.clientGeneration}:${connection.connectionEpoch}`
      : null;
  const memory = useSidebarStructureMemory((state) => state.memory);
  const [failedHost, setFailedHost] = useState<string | null>(null);
  const currentFailure =
    connection?.connectionStatus === "offline" || connection?.connectionStatus === "error";
  useEffect(() => {
    if (serverId && currentFailure) setFailedHost(serverId);
  }, [serverId, currentFailure]);
  // A failed Host that comes back online is waited for again rather than kept as failed.
  useEffect(() => {
    if (onlineEpoch !== null) setFailedHost((failed) => (failed === serverId ? null : failed));
  }, [onlineEpoch, serverId]);
  // With no Host to wait on yet, start-up ends once every Host that has not answered has failed.
  const readStatuses = useCallback(
    () => hosts.map((host) => runtime.getSnapshot(host.serverId)?.connectionStatus ?? "").join(","),
    [hosts, runtime],
  );
  const statuses = useSyncExternalStore(
    (notify) => runtime.subscribeAll(notify),
    readStatuses,
    readStatuses,
  );
  const undiscoveredFailed =
    serverId === undefined && everyUnansweredHostFailed(answeredHosts, statuses.split(","));
  const authority = resolveSidebarAuthorityAnswer({
    noHost: !serverId && registryLoaded && hosts.length === 0,
    serverInfo,
    connectionFailed: currentFailure || failedHost === serverId || undiscoveredFailed,
  });

  const threadFolders = serverInfo?.features?.threadFolders;
  const authorityKind = authority.kind;
  useEffect(() => {
    if (onlineEpoch && serverId && authorityKind === "answered") {
      void recordSidebarAuthorityAnswer(serverId, {
        kind: "answered",
        features: { threadFolders },
      }).catch((error: unknown) => {
        console.error("[FolderSidebar] capability memory could not be saved", error);
      });
    }
  }, [serverId, authorityKind, threadFolders, onlineEpoch]);

  const remembered =
    (serverId ? readRememberedStructure(memory, serverId) : undefined) ?? cachedThreadFolders;
  return sidebarStructure({ demo, authority, remembered });
}

/**
 * Whether every registered Host that has not answered has failed to connect, given each Host's
 * answer and connection status in the same order. With none left to wait on, start-up ends.
 */
export function everyUnansweredHostFailed(
  answered: readonly boolean[],
  statuses: readonly string[],
): boolean {
  const waiting = answered.flatMap((done, index) => (done ? [] : [statuses[index] ?? ""]));
  return (
    waiting.length > 0 && waiting.every((status) => status === "offline" || status === "error")
  );
}
