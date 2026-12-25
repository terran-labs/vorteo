import type { SidebarFolderPlace } from "@getpaseo/protocol/sidebar-state";
import { useCallback, useEffect, useMemo, useState } from "react";
import { useShallow } from "zustand/shallow";
import { startFromFolder, type StartFromFolder } from "@/folders-view/dialogs/start-from-folder";
import { NEW_THREAD_TITLE } from "@/folders-view/dialogs/words";
import { readTreeState, type TreeState } from "@/folders-view/model/tree-wire";
import { useThreadFoldersSupported } from "@/sidebar-folders/actions";
import { useSidebarFolderStore } from "@/sidebar-folders/store";
import { useSidebarSyncStatus } from "@/sidebar-state/use-sidebar-sync";
import { useSessionStore } from "@/stores/session-store";
import { folderCreations } from "../state/create-before-file";
import { useSidebarStructure } from "../state/use-sidebar-structure";
import { hasOwnerDirectory } from "./owner-directories";
import { folderStartFolder, sheetPickedPlace, type SheetPick } from "./folder-start";

export interface FolderStart {
  /** The tree folder the thread is filed in, after any forward; null files it at the top level. */
  folderId: string | null;
  /** The folder the sheet was opened for was removed since. */
  removed: boolean;
  start: StartFromFolder;
  /** A folder's name, for the lines that say where a place came from. */
  folderName: (folderId: string) => string;
}

/**
 * The start sheet's folder mode: where a thread opened from a tree folder starts, and why. Null
 * when folder mode does not hold, and the sheet behaves as before.
 */
export function useFolderStart(input: {
  folderId: string | undefined;
  serverId: string;
  picked: SidebarFolderPlace | null;
}): FolderStart | null {
  return useStartPlaces(input).folderStart;
}

/**
 * Folder mode's start, with where a thread filed in no folder would start: the pick, else the
 * daemon's starting place. The second is for the sheet's lines and directory only; such a thread
 * is sent as before folders.
 */
function useStartPlaces(input: {
  folderId: string | undefined;
  serverId: string;
  picked: SidebarFolderPlace | null;
}): {
  folderStart: FolderStart | null;
  topLevelStart: FolderStart;
  tree: TreeState;
  foldersOffered: boolean;
} {
  const { folderId, serverId, picked } = input;
  const structure = useSidebarStructure();
  const supported = useThreadFoldersSupported();
  const records = useSidebarFolderStore(
    useShallow((state) => ({
      treeFolders: state.treeFolders,
      treeArchived: state.treeArchived,
      folderForward: state.folderForward,
      folderPlaces: state.folderPlaces,
      folderPlacesByServer: state.folderPlacesByServer,
      startingPlaces: state.startingPlaces,
    })),
  );
  const tree = useMemo(() => readTreeState(records), [records]);
  const workspaces = useSessionStore((state) => state.sessions[serverId]?.workspaces);
  const projects = useSessionStore((state) => state.sessions[serverId]?.projects);
  // The daemon's own Spaces and registered Projects say which directories exist on it now.
  const directoryAvailable = useCallback(
    (placeServerId: string, path: string) =>
      placeServerId === serverId &&
      hasOwnerDirectory(path, workspaces?.values() ?? [], projects?.values() ?? []),
    [projects, serverId, workspaces],
  );
  const target = folderStartFolder({
    structure,
    folderId,
    tree,
    threadFoldersSupported: supported,
  });
  const targetFolderId = target?.folderId;
  const removed = target?.removed === true;
  return useMemo(() => {
    const folderName = (id: string) => tree.treeFolders[id]?.name ?? id;
    const startIn = (startFolderId: string | null) =>
      startFromFolder({
        folderId: startFolderId,
        serverId,
        picked,
        supported,
        tree,
        directoryAvailable,
      });
    return {
      folderStart:
        targetFolderId === undefined
          ? null
          : { folderId: targetFolderId, removed, start: startIn(targetFolderId), folderName },
      topLevelStart: { folderId: null, removed: false, start: startIn(null), folderName },
      tree,
      foldersOffered: structure === "folders" && supported,
    };
  }, [directoryAvailable, picked, removed, serverId, structure, supported, targetFolderId, tree]);
}

/**
 * The start sheet's folder mode, with what the sheet shows for it: the place starts as the
 * folder's unless the owner picks a project here, and the title reads "New thread". Once the sheet
 * opened in folder mode it stays a thread sheet: if folder mode goes (the sidebar's Host stops
 * filing threads, or its state is reloading), `folderModeLost` holds the send instead of making an
 * unfiled Space. Choosing no folder in the sheet is not a loss: that thread is meant for the top.
 *
 * With `pickedDirectory` given (null for no pick) the sheet has no project picker: the pick is a
 * directory, and `placeStart` says where the thread starts whether or not a folder is chosen.
 */
export function useStartSheetFolderMode(input: {
  folderId: string | undefined;
  serverId: string;
  selectedProject: { viewKey: string } | null;
  selectedSourceDirectory: string | null;
  pickedDirectory?: SidebarFolderPlace | null;
  defaultTitle: string;
}): {
  folderStart: FolderStart | null;
  folderModeLost: boolean;
  /** The resolved folder place, or null outside folder mode or when none resolves. */
  folderPlace: string | null;
  /** What the "Starts in" lines read: folder mode's start, else the top level's without a picker. */
  placeStart: FolderStart | null;
  tree: TreeState;
  /** The folder sidebar is drawn and its Host files threads, so the sheet can offer a folder. */
  foldersOffered: boolean;
  /** The folder the thread goes into was made on this device and has not reached the Host yet. */
  sidebarSaving: boolean;
  title: string;
  notePickedProject: (viewKey: string) => void;
} {
  const { serverId, selectedSourceDirectory } = input;
  const selectedViewKey = input.selectedProject?.viewKey ?? null;
  const [pick, setPick] = useState<SheetPick | null>(null);
  // A pick belongs to its daemon; switching the sheet to another daemon drops it.
  useEffect(() => {
    setPick((current) => (current === null || current.serverId === serverId ? current : null));
  }, [serverId]);
  const { pickedDirectory } = input;
  const picked = useMemo(
    () =>
      pickedDirectory === undefined
        ? sheetPickedPlace({ pick, serverId, selectedViewKey, selectedSourceDirectory })
        : pickedDirectory,
    [pick, pickedDirectory, selectedSourceDirectory, selectedViewKey, serverId],
  );
  const { folderStart, topLevelStart, tree, foldersOffered } = useStartPlaces({
    folderId: input.folderId,
    serverId,
    picked,
  });
  const [openedInFolderMode, setOpenedInFolderMode] = useState(false);
  const inFolderMode = folderStart !== null;
  useEffect(() => {
    if (inFolderMode) setOpenedInFolderMode(true);
  }, [inFolderMode]);
  const folderModeLost = openedInFolderMode && !inFolderMode && Boolean(input.folderId);
  // Only the folder the thread goes into holds the send: one made on this device waits until the
  // Host has it, as a filing waits in folderCreations.fileThread. Other unsent edits do not.
  const heldFolderId = folderStart?.folderId ?? null;
  const sidebarSaving = useSidebarSyncStatus(
    (state) =>
      state.status !== "synced" && heldFolderId !== null && folderCreations.holds(heldFolderId),
  );
  const notePickedProject = useCallback(
    (viewKey: string) => setPick({ serverId, viewKey }),
    [serverId],
  );
  return {
    folderStart,
    folderModeLost,
    folderPlace: folderStart?.start.place.place?.path ?? null,
    placeStart: folderStart ?? (pickedDirectory === undefined ? null : topLevelStart),
    tree,
    foldersOffered,
    sidebarSaving,
    title: folderStart || folderModeLost ? NEW_THREAD_TITLE : input.defaultTitle,
    notePickedProject,
  };
}
