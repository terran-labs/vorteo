import { SidebarFolderPatchError } from "@getpaseo/protocol/sidebar-folders";
import { SidebarStructuralPatchError } from "@getpaseo/protocol/sidebar-tree";
import { useCallback, useEffect, useMemo, useSyncExternalStore } from "react";
import { useTranslation } from "react-i18next";
import { useToast } from "@/contexts/toast-context";
import { create } from "zustand";
import { useShallow } from "zustand/shallow";
import { isDemoSession } from "@/demo/mode";
import { isIsolatedDemoPreview } from "@/demo/preview";
import { planFolderSetup } from "@/folders-view/model/setup";
import type { TreePatch } from "@/folders-view/model/tree-wire";
import type { SidebarStructure } from "@/folders-view/model/structure";
import { advertisedProjectsRoot } from "@/projects/projects-root";
import { getHostRuntimeStore, useHosts } from "@/runtime/host-runtime";
import { useSidebarFolderStore } from "@/sidebar-folders/store";
import { commitSidebarPatch } from "@/sidebar-state/local";
import { useSidebarSyncStatus } from "@/sidebar-state/use-sidebar-sync";
import { useSessionStore } from "@/stores/session-store";
import { useSidebarOrderStore } from "@/stores/sidebar-order-store";
import { isDaemonFullyLoaded } from "./fully-loaded";
import {
  isSetupAuthorityCurrent,
  refreshSetupDirectories,
  runSetupForDaemons,
} from "./setup-directory";
import { setupInputForDaemon } from "./setup-input";
import { sidebarSyncedRounds } from "./sidebar-acknowledgement";
import { newEditId } from "./edit-id";

interface SetupReadiness {
  structure: SidebarStructure;
  demo: boolean;
  hostSnapshotApplied: boolean;
  treeSetup: Readonly<Record<string, { at: string }>>;
  loaded: Readonly<Record<string, boolean>>;
  connected: ReadonlySet<string>;
  /** Daemons whose set-up the Host refused on this connection; they wait for a reconnect. */
  refused?: ReadonlySet<string>;
}

interface SetupSubmission {
  authorityId: string | null;
  /** The daemons whose set-up waits for the Host's answer. */
  serverIds: readonly string[];
  /** The queue's finished rounds when the set-up was committed; a later round answers it. */
  round: number;
  refused: RefusedSetupRecord;
}

// The compact and desktop lists use the same sidebar and can remount while it is saving.
const useSetupSubmission = create<SetupSubmission>(() => ({
  authorityId: null,
  serverIds: [],
  round: 0,
  refused: {},
}));

/** Resolves once no set-up holds the sidebar's edits. */
export function whenFolderSetupSettled(): Promise<void> {
  if (!isFolderSetupInFlight()) return Promise.resolve();
  return new Promise<void>((resolve) => {
    function check(): void {
      if (isFolderSetupInFlight()) return;
      stopSubmission();
      stopSync();
      resolve();
    }
    const stopSubmission = useSetupSubmission.subscribe(check);
    const stopSync = useSidebarSyncStatus.subscribe(check);
  });
}

/**
 * After the Host has answered a set-up: the daemons it set up carry its marker. One without the
 * marker was refused, even though the queue reports "synced".
 */
export function refusedSetups(
  submitted: readonly string[],
  treeSetup: Readonly<Record<string, { at: string }>>,
): string[] {
  return submitted.filter((serverId) => treeSetup[serverId] === undefined);
}

/**
 * Daemons whose set-up was refused, each with the connection it was refused on: its own and the
 * sidebar Host's. A refusal is retried only when one of those two reconnects, so another daemon
 * reconnecting retries nothing, and refusals for several daemons never replace each other.
 */
export type RefusedSetupRecord = Readonly<
  Record<string, { authorityId: string; authorityToken: string; serverToken: string }>
>;

export function recordRefusedSetups(
  previous: RefusedSetupRecord,
  input: {
    authorityId: string;
    connections: ReadonlyMap<string, string>;
    serverIds: readonly string[];
  },
): RefusedSetupRecord {
  const authorityToken = input.connections.get(input.authorityId) ?? "";
  const added = input.serverIds.map((serverId) => [
    serverId,
    {
      authorityId: input.authorityId,
      authorityToken,
      serverToken: input.connections.get(serverId) ?? "",
    },
  ]);
  return { ...previous, ...Object.fromEntries(added) };
}

export function stillRefusedSetups(
  refused: RefusedSetupRecord,
  authorityId: string,
  connections: ReadonlyMap<string, string>,
): Set<string> {
  const authorityToken = connections.get(authorityId);
  const still = Object.entries(refused).filter(
    ([serverId, entry]) =>
      entry.authorityId === authorityId &&
      entry.authorityToken === authorityToken &&
      entry.serverToken === connections.get(serverId),
  );
  return new Set(still.map(([serverId]) => serverId));
}

/** Whether a set-up holds the sidebar's edits, for parts that draw the hold without running it. */
export function useFolderSetupInFlight(): boolean {
  const submitted = useSetupSubmission((state) => state.authorityId);
  const authority = useSidebarSyncStatus((state) => state.serverId);
  return authority !== undefined && submitted === authority;
}

export function isFolderSetupInFlight(): boolean {
  const { serverId } = useSidebarSyncStatus.getState();
  return serverId !== undefined && useSetupSubmission.getState().authorityId === serverId;
}

export function daemonsReadyForSetup(input: SetupReadiness): string[] {
  const { structure, demo, hostSnapshotApplied, treeSetup, loaded, connected } = input;
  if (structure !== "folders" || demo || !hostSnapshotApplied) return [];

  const connectedIds = [...connected];
  if (connectedIds.some((serverId) => loaded[serverId] !== true)) return [];
  return connectedIds.filter(
    (serverId) => treeSetup[serverId] === undefined && input.refused?.has(serverId) !== true,
  );
}

export function commitFolderSetup(patch: TreePatch, commit: (patch: TreePatch) => void): boolean {
  try {
    commit(patch);
    return true;
  } catch (error) {
    const refused =
      error instanceof SidebarFolderPatchError || error instanceof SidebarStructuralPatchError;
    if (!refused) throw error;
    console.error("[FolderSidebar] set-up failed", error);
    return false;
  }
}

/**
 * Commits a daemon's set-up, held as in flight from before the commit and let go if it fails.
 * Outside the hook, because the React Compiler skips a hook that holds a `finally`.
 */
function submitSetup(input: {
  patch: NonNullable<ReturnType<typeof planFolderSetup>>;
  authorityId: string;
  serverId: string;
}): boolean {
  let committed = false;
  useSetupSubmission.setState({
    authorityId: input.authorityId,
    serverIds: [input.serverId],
    round: sidebarSyncedRounds(),
  });
  try {
    committed = commitFolderSetup(input.patch, commitSidebarPatch);
  } finally {
    if (!committed) useSetupSubmission.setState({ authorityId: null, serverIds: [] });
  }
  return committed;
}

export function useFolderSetup({ structure }: { structure: SidebarStructure }): boolean {
  const { t } = useTranslation();
  const toast = useToast();
  const runtime = getHostRuntimeStore();
  const hosts = useHosts();
  const { authorityId, hostSnapshotApplied, retrying, status } = useSidebarSyncStatus(
    useShallow((state) => ({
      authorityId: state.serverId,
      hostSnapshotApplied: state.hostSnapshotApplied,
      retrying: state.retrying,
      status: state.status,
    })),
  );
  const loaded = useSessionStore(useShallow(readLoadedDaemons));
  const readConnections = useCallback(() => {
    const online = new Map<string, string>();
    for (const { serverId } of runtime.getHosts()) {
      const snapshot = runtime.getSnapshot(serverId);
      if (snapshot?.connectionStatus === "online" && snapshot.client) {
        online.set(serverId, `${snapshot.clientGeneration}:${snapshot.connectionEpoch}`);
      }
    }
    return online;
  }, [runtime]);
  const readConnectionKey = useCallback(
    () => JSON.stringify([...readConnections()]),
    [readConnections],
  );
  const connectionKey = useSyncExternalStore(
    (notify) => runtime.subscribeAll(notify),
    readConnectionKey,
    readConnectionKey,
  );
  const demo = isDemoSession() || isIsolatedDemoPreview;
  const submittedAuthority = useSetupSubmission((state) => state.authorityId);
  const setupInFlight = submittedAuthority !== null && submittedAuthority === authorityId;

  const refusedHere = useSetupSubmission((state) => state.refused);
  const refused = useMemo(
    () =>
      authorityId && connectionKey
        ? stillRefusedSetups(refusedHere, authorityId, readConnections())
        : new Set<string>(),
    [authorityId, connectionKey, readConnections, refusedHere],
  );

  useEffect(() => {
    if (submittedAuthority === null) return;
    const submission = useSetupSubmission.getState();
    if (submission.authorityId !== submittedAuthority) return;
    const sync = useSidebarSyncStatus.getState();
    // Only a queue round that ended after the commit answers it; "synced" from before does not.
    const acknowledged =
      sync.hostSnapshotApplied &&
      sync.status === "synced" &&
      sidebarSyncedRounds() > submission.round;
    if (submittedAuthority === sync.serverId && !acknowledged) return;
    // Taken here once, so the compact and desktop lists cannot both report it.
    useSetupSubmission.setState({ authorityId: null, serverIds: [] });
    if (submittedAuthority !== sync.serverId) return;
    const notSetUp = refusedSetups(
      submission.serverIds,
      useSidebarFolderStore.getState().treeSetup ?? {},
    );
    if (notSetUp.length === 0) return;
    console.warn("[FolderSidebar] the sidebar host refused a set-up", { serverIds: notSetUp });
    useSetupSubmission.setState({
      refused: recordRefusedSetups(submission.refused, {
        authorityId: submittedAuthority,
        connections: readConnections(),
        serverIds: notSetUp,
      }),
    });
    toast.error(t("common.errors.unableToSave"));
  }, [authorityId, hostSnapshotApplied, readConnections, status, submittedAuthority, t, toast]);

  useEffect(() => {
    if (!authorityId || retrying || setupInFlight) return;
    const expectedAuthority = authorityId;
    const connections = readConnections();
    const connected = new Set(connections.keys());
    if (!connected.has(expectedAuthority)) return;
    const ready = daemonsReadyForSetup({
      structure,
      demo,
      hostSnapshotApplied,
      loaded,
      connected,
      treeSetup: useSidebarFolderStore.getState().treeSetup ?? {},
      refused,
    });
    if (ready.length === 0) return;

    let cancelled = false;
    async function run(): Promise<void> {
      const releases = [...connections.keys()].map((serverId) =>
        runtime.acquireDirectoryDemand(serverId),
      );
      const fresh = await refreshSetupDirectories(
        connections,
        (serverId) => runtime.refreshDirectories(serverId),
        readConnections,
      ).finally(() => {
        for (const release of releases) release();
      });
      if (
        cancelled ||
        !fresh ||
        isFolderSetupInFlight() ||
        !isSetupAuthorityCurrent(expectedAuthority, useSidebarSyncStatus.getState())
      )
        return;

      const state = useSessionStore.getState();
      if ([...connected].some((id) => !isDaemonFullyLoaded(state.sessions[id]))) return;
      const { sessions } = state;
      const offlineServerIds = new Set(
        hosts.map((host) => host.serverId).filter((id) => !connected.has(id)),
      );
      const daemons = [...connected].flatMap((serverId) => {
        const session = sessions[serverId];
        if (!session) return [];
        return [
          {
            serverId,
            projectsRoot: advertisedProjectsRoot(session.serverInfo),
            projects: [...session.projects.values()],
            workspaces: [...session.workspaces.values()],
          },
        ];
      });

      runSetupForDaemons({
        serverIds: ready,
        setup(serverId) {
          if (isFolderSetupInFlight()) return true;
          const {
            sidebarFolders,
            itemFolder,
            childOrder,
            treeSetup = {},
          } = useSidebarFolderStore.getState();
          if (treeSetup[serverId] !== undefined) return true;
          const input = setupInputForDaemon({ serverId, daemons, offlineServerIds });
          if (!input) return true;
          const { projectOrder, workspaceOrderByProject } = useSidebarOrderStore.getState();
          const patch = planFolderSetup({
            serverId,
            at: new Date().toISOString(),
            editId: newEditId(),
            tree: { treeSetup },
            existing: {
              sidebarFolders,
              itemFolder,
              childOrder,
              projectOrder,
              workspaceOrderByProject,
            },
            ...input,
          });
          if (!patch) return true;
          return submitSetup({ patch, authorityId: expectedAuthority, serverId });
        },
        onError(serverId, error) {
          if (error !== undefined)
            console.error("[FolderSidebar] set-up failed", { serverId, error });
          // A set-up that failed here waits for a reconnect too, so no other change retries it.
          useSetupSubmission.setState((submission) => ({
            refused: recordRefusedSetups(submission.refused, {
              authorityId: expectedAuthority,
              connections: readConnections(),
              serverIds: [serverId],
            }),
          }));
          toast.error(t("common.errors.unableToSave"));
        },
      });
    }
    void run().catch((error: unknown) => {
      if (cancelled) return;
      console.error("[FolderSidebar] set-up failed", error);
      toast.error(t("common.errors.unableToSave"));
    });
    return () => {
      cancelled = true;
    };
  }, [
    authorityId,
    connectionKey,
    demo,
    hosts,
    hostSnapshotApplied,
    loaded,
    readConnections,
    refused,
    retrying,
    runtime,
    setupInFlight,
    structure,
    t,
    toast,
  ]);
  return setupInFlight;
}

function readLoadedDaemons(state: ReturnType<typeof useSessionStore.getState>) {
  return Object.fromEntries(
    Object.entries(state.sessions).map(([serverId, session]) => [
      serverId,
      isDaemonFullyLoaded(session),
    ]),
  );
}
