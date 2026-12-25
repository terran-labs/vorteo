import { useCallback, useEffect, useMemo, useState } from "react";
import equal from "fast-deep-equal";
import type { UseQueryResult } from "@tanstack/react-query";
import { useStoreWithEqualityFn } from "zustand/traditional";
import { useFetchQueries } from "@/data/query";
import { folderPlaceChanges } from "@/folders-view/model/folder-places";
import {
  gatherMigratingProjects,
  type ArchivedProject,
  type MigratingDaemon,
} from "@/folders-view/model/migrating-projects";
import {
  FOLDER_NAME_MAX_LENGTH,
  hasDrawnFolder,
  planProjectMigration,
  type ProjectMigrationPlan,
} from "@/folders-view/model/project-migration";
import { readTreeState, type TreeState } from "@/folders-view/model/tree-wire";
import { newEditId } from "@/folders-view/state/edit-id";
import { isDaemonFullyLoaded } from "@/folders-view/state/fully-loaded";
import { advertisedProjectsRoot } from "@/projects/projects-root";
import {
  getHostRuntimeStore,
  useHostRuntimeConnectionStatuses,
  useHosts,
} from "@/runtime/host-runtime";
import { useSidebarFolderStore } from "@/sidebar-folders/store";
import { commitSidebarPatch } from "@/sidebar-state/local";
import { useSidebarSyncStatus } from "@/sidebar-state/use-sidebar-sync";
import { useSessionStore } from "@/stores/session-store";
import { toErrorMessage } from "@/utils/error-messages";
import {
  MOVE_PROJECTS_CHANGED,
  MOVE_PROJECTS_CONNECT,
  MOVE_PROJECTS_NOT_SYNCED,
  MOVE_PROJECTS_SET_UP,
  MOVE_PROJECTS_UPDATE,
} from "./words";

type SyncStatus = ReturnType<typeof useSidebarSyncStatus.getState>;
type Host = ReturnType<typeof useHosts>[number];
type Connections = ReturnType<typeof useHostRuntimeConnectionStatuses>;

interface Machine extends Omit<MigratingDaemon, "archived"> {
  label: string;
  loaded: boolean;
  supported: boolean;
}

/** What the plan needs of each known machine, in the order of the hosts. */
function readMachines(
  hosts: readonly Host[],
  { sessions }: ReturnType<typeof useSessionStore.getState>,
): Machine[] {
  return hosts.map(({ serverId, label }) => {
    const session = sessions[serverId];
    return {
      serverId,
      label,
      loaded: isDaemonFullyLoaded(session),
      supported: session?.serverInfo?.features?.projectMigration === true,
      projectsRoot: advertisedProjectsRoot(session?.serverInfo),
      projects: [...(session?.projects.values() ?? [])],
      workspaces: [...(session?.workspaces.values() ?? [])],
    };
  });
}

/** An edit made for a Host that does not store folders would wait in the queue for good. */
function canStoreFolders(sync: SyncStatus): boolean {
  return (
    sync.hostSnapshotApplied &&
    sync.threadFoldersSupported &&
    sync.folderPlacesPerMachine === "supported"
  );
}

/**
 * Why the move has to wait, or null. Every known machine takes part: a project archived on one can
 * be in use on another, so with one missing the plan could archive a folder that is in use.
 */
function moveBlocker(input: {
  machines: readonly Machine[];
  connections: Connections;
  tree: TreeState;
  sync: SyncStatus;
}): string | null {
  const { machines, connections, tree, sync } = input;
  for (const { serverId, label, loaded, supported } of machines) {
    let reason: string | null = null;
    if (connections.get(serverId) !== "online" || !loaded) reason = MOVE_PROJECTS_CONNECT;
    else if (!supported) reason = MOVE_PROJECTS_UPDATE;
    if (reason !== null) return reason.replace("{host}", () => label);
  }
  // Asked last: a machine that cannot take part may be the one that keeps the sidebar, and then no
  // machine's set-up is recorded and opening the sidebar would not help.
  const waiting = machines.find(({ serverId }) => !Object.hasOwn(tree.treeSetup, serverId));
  if (waiting) return MOVE_PROJECTS_SET_UP.replace("{host}", () => waiting.label);
  const ready = sync.status === "synced" && canStoreFolders(sync) && sync.serverId !== undefined;
  return ready ? null : MOVE_PROJECTS_NOT_SYNCED;
}

function planMove(input: {
  machines: readonly Machine[];
  tree: TreeState;
  archived: readonly (readonly ArchivedProject[])[];
}): ProjectMigrationPlan {
  return planProjectMigration({
    tree: input.tree,
    projects: gatherMigratingProjects(
      input.machines.map((machine, index) => ({
        ...machine,
        archived: input.archived[index] ?? [],
      })),
    ),
    at: new Date().toISOString(),
    editId: newEditId(),
  });
}

function clientOf(serverId: string) {
  const client = getHostRuntimeStore().getClient(serverId);
  if (!client) throw new Error(MOVE_PROJECTS_NOT_SYNCED);
  return client;
}

/** The plan from what every machine stores now, not from what this screen last drew. */
async function readFreshPlan(hosts: readonly Host[]): Promise<ProjectMigrationPlan> {
  const archived = await Promise.all(
    hosts.map(({ serverId }) => clientOf(serverId).listArchivedProjects()),
  );
  const runtime = getHostRuntimeStore();
  const machines = readMachines(hosts, useSessionStore.getState());
  const tree = readTreeState(useSidebarFolderStore.getState());
  const blocker = moveBlocker({
    machines,
    connections: new Map(
      hosts.map(({ serverId }) => [
        serverId,
        runtime.getSnapshot(serverId)?.connectionStatus ?? "connecting",
      ]),
    ),
    tree,
    sync: useSidebarSyncStatus.getState(),
  });
  if (blocker !== null) throw new Error(blocker);
  return planMove({ machines, tree, archived });
}

/** Copies the stored sidebar, then commits the plan the owner agreed to, or stops. */
async function runMove(hosts: readonly Host[], agreed: ProjectMigrationPlan): Promise<void> {
  const { serverId } = useSidebarSyncStatus.getState();
  if (serverId === undefined) throw new Error(MOVE_PROJECTS_NOT_SYNCED);
  await clientOf(serverId).backUpSidebarState();
  const plan = await readFreshPlan(hosts);
  if (!equal(plan.outcomes, agreed.outcomes)) throw new Error(MOVE_PROJECTS_CHANGED);
  for (const patch of plan.patches) commitSidebarPatch(patch);
}

function combineArchived(results: UseQueryResult<ArchivedProject[], Error>[]) {
  const failed = results.find((result) => result.error !== null);
  return {
    archived: results.every((result) => result.data !== undefined)
      ? results.map((result) => result.data ?? [])
      : null,
    error: failed?.error ?? null,
  };
}

export interface MoveProjects {
  /** Null until every machine has answered. */
  plan: ProjectMigrationPlan | null;
  /**
   * The projects in use on the machines that are loaded, known also while the move has to wait.
   * Empty where folders cannot be stored, and without a machine whose own set-up is still to come.
   */
  live: ProjectMigrationPlan["outcomes"];
  blocker: string | null;
  problem: string | null;
  moving: boolean;
  move: () => Promise<void>;
  makeFolder: (entry: ProjectMigrationPlan["outcomes"][number]) => void;
  hostName: (serverId: string) => string;
}

export function useMoveProjects(
  confirm: (plan: ProjectMigrationPlan) => Promise<boolean>,
): MoveProjects {
  const hosts = useHosts();
  const serverIds = useMemo(() => hosts.map((host) => host.serverId), [hosts]);
  const connections = useHostRuntimeConnectionStatuses(serverIds);
  const selectMachines = useCallback(
    (state: ReturnType<typeof useSessionStore.getState>) => readMachines(hosts, state),
    [hosts],
  );
  const machines = useStoreWithEqualityFn(useSessionStore, selectMachines, equal);
  const stored = useSidebarFolderStore();
  const tree = useMemo(() => readTreeState(stored), [stored]);
  const sync = useSidebarSyncStatus();
  const [problem, setProblem] = useState<string | null>(null);
  const [moving, setMoving] = useState(false);

  useEffect(() => {
    const runtime = getHostRuntimeStore();
    const releases = serverIds.map((serverId) => runtime.acquireDirectoryDemand(serverId));
    return () => releases.forEach((release) => release());
  }, [serverIds]);

  const blocker = moveBlocker({ machines, connections, tree, sync });
  const { archived, error } = useFetchQueries(
    serverIds.map((serverId) => ({
      queryKey: ["archived-projects", serverId],
      queryFn: () => clientOf(serverId).listArchivedProjects(),
      enabled: blocker === null,
      dataShape: "list" as const,
      staleTimeMs: 30_000,
    })),
    combineArchived,
  );
  const plan = useMemo(
    () => (blocker === null && archived !== null ? planMove({ machines, tree, archived }) : null),
    [archived, blocker, machines, tree],
  );

  const storable = canStoreFolders(sync);
  const live = useMemo(() => {
    if (!storable) return [];
    // Every loaded machine takes part in the plan, because a project's key can depend on them all.
    const loaded = machines.filter((machine) => machine.loaded);
    return planMove({ machines: loaded, tree, archived: [] }).outcomes.filter(({ project }) =>
      Object.hasOwn(tree.treeSetup, project.serverId),
    );
  }, [machines, storable, tree]);

  const move = useCallback(async () => {
    setProblem(null);
    setMoving(true);
    try {
      const agreed = await readFreshPlan(hosts);
      if (await confirm(agreed)) await runMove(hosts, agreed);
    } catch (failure) {
      setProblem(toErrorMessage(failure));
    } finally {
      setMoving(false);
    }
  }, [confirm, hosts]);

  const makeFolder = useCallback<MoveProjects["makeFolder"]>(({ project, folderId, outcome }) => {
    setProblem(null);
    const { name, key, serverId, directory } = project;
    const records = readTreeState(useSidebarFolderStore.getState());
    if (!canStoreFolders(useSidebarSyncStatus.getState())) return;
    if (hasDrawnFolder(records, serverId, directory)) return;
    if (outcome === "reopened-folder" && folderId !== null) {
      commitSidebarPatch({ treeArchived: { [folderId]: null } });
      return;
    }
    // A project that never had a folder gets the one its threads are filed under. Where that one
    // was removed, or has another directory, this is a folder of its own.
    const id = outcome === "new-folder" && folderId !== null ? folderId : newEditId();
    const folder = {
      id,
      name: (name.trim() || key).slice(0, FOLDER_NAME_MAX_LENGTH),
      parentId: null,
      createdAt: new Date().toISOString(),
    };
    const place = folderPlaceChanges(records, id, { [serverId]: directory });
    if (place === null) return;
    // Making a folder is a structural edit, which travels alone; its directory follows it.
    commitSidebarPatch({ editId: newEditId(), treeFolders: { [id]: folder } });
    commitSidebarPatch(place);
  }, []);

  const hostName = useCallback(
    (serverId: string) => hosts.find((host) => host.serverId === serverId)?.label ?? serverId,
    [hosts],
  );
  return {
    plan,
    live,
    blocker,
    problem: problem ?? (error ? toErrorMessage(error) : null),
    moving,
    move,
    makeFolder,
    hostName,
  };
}
