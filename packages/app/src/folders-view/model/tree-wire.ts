/*
 * The folder sidebar's tree as the app reads it. The shapes, the two folder id functions and the
 * filing rule are the protocol's; everything under `folders-view/` takes them from this file, so
 * the model never builds an id or files a thread by a rule of its own.
 */
import {
  SIDEBAR_ROOT_CONTAINER,
  parseSidebarThreadEntry,
  sidebarFolderEntry,
  sidebarThreadEntry,
} from "@getpaseo/protocol/sidebar-folders";
import type {
  SidebarState,
  SidebarStatePatch,
  SidebarThreadSpot,
  SidebarTreeArchive,
  SidebarTreeFolder,
  SidebarTreeSetup,
} from "@getpaseo/protocol/sidebar-state";
import {
  resolveThreadTreeFolder,
  treeFolderIdForProject,
  treeFolderIdForSpace,
} from "@getpaseo/protocol/sidebar-tree";

export { treeFolderIdForProject, treeFolderIdForSpace };
export type TreeFolder = SidebarTreeFolder;
export type TreeArchiveRecord = SidebarTreeArchive;
export type TreeSetup = SidebarTreeSetup;
export type ThreadSpot = SidebarThreadSpot;

/**
 * The tree's records with every absent key read as empty. Keys of `treeOrder` are `root` or
 * `folder:<id>`; its entries are `folder:<id>` or `thread:<serverId>:<threadId>`. `treeSetup` is
 * keyed by daemon: the set-up has run for that daemon's Projects and Spaces.
 */
export type TreeState = Required<
  Pick<
    SidebarState,
    | "treeFolders"
    | "treeOrder"
    | "treeCollapsed"
    | "treePinned"
    | "treeArchived"
    | "treeSpots"
    | "treeSetup"
    | "folderPlaces"
    | "folderPlacesByServer"
    | "startingPlaces"
    | "folderForward"
  >
>;

export const EMPTY_TREE_STATE: TreeState = {
  treeFolders: {},
  treeOrder: {},
  treeCollapsed: {},
  treePinned: {},
  treeArchived: {},
  treeSpots: {},
  treeSetup: {},
  folderPlaces: {},
  folderPlacesByServer: {},
  startingPlaces: {},
  folderForward: {},
};

/**
 * A device's cache can hold a folder under a key that is not its id; the Host's patch rules never
 * store one. Such a record is left out, so one bad entry does not stop the rest being drawn.
 */
function wellKeyedFolders(
  folders: Record<string, TreeFolder> | undefined,
): TreeState["treeFolders"] {
  const kept: TreeState["treeFolders"] = {};
  for (const [key, folder] of Object.entries(folders ?? {})) {
    if (folder && folder.id === key) kept[key] = folder;
  }
  return kept;
}

export function readTreeState(stored: Partial<SidebarState> | null | undefined): TreeState {
  const state = stored ?? {};
  return {
    treeFolders: wellKeyedFolders(state.treeFolders),
    treeOrder: state.treeOrder ?? {},
    treeCollapsed: state.treeCollapsed ?? {},
    treePinned: state.treePinned ?? {},
    treeArchived: state.treeArchived ?? {},
    treeSpots: state.treeSpots ?? {},
    treeSetup: state.treeSetup ?? {},
    folderPlaces: state.folderPlaces ?? {},
    folderPlacesByServer: state.folderPlacesByServer ?? {},
    startingPlaces: state.startingPlaces ?? {},
    folderForward: state.folderForward ?? {},
  };
}

/** The part of a sidebar patch the folder sidebar writes. A `null` value removes its key. */
export type TreePatch = Pick<
  SidebarStatePatch,
  | "treeFolders"
  | "treeOrder"
  | "treeCollapsed"
  | "treePinned"
  | "treeArchived"
  | "treeSpots"
  | "folderPlaces"
  | "folderPlacesByServer"
  | "createIfAbsent"
  | "treeFolderEdits"
  | "restoreFolders"
  | "removeExpecting"
  | "editId"
  | "dropEntries"
>;

export function treeContainerKey(folderId: string | null): string {
  return folderId === null ? SIDEBAR_ROOT_CONTAINER : sidebarFolderEntry(folderId);
}

export function treeFolderEntry(folderId: string): string {
  return sidebarFolderEntry(folderId);
}

export function treeThreadEntry(serverId: string, threadId: string): string {
  return sidebarThreadEntry(serverId, threadId);
}

/** One thread, by the daemon that runs it and its id there. */
export interface ThreadRef {
  serverId: string;
  threadId: string;
}

export function parseTreeThreadEntry(entry: string): ThreadRef | null {
  return parseSidebarThreadEntry(entry);
}

const FOLDER_ENTRY_PREFIX = sidebarFolderEntry("");

export function parseTreeFolderEntry(entry: string): string | null {
  return entry.startsWith(FOLDER_ENTRY_PREFIX) && entry.length > FOLDER_ENTRY_PREFIX.length
    ? entry.slice(FOLDER_ENTRY_PREFIX.length)
    : null;
}

export interface ThreadFilingInput {
  labels: Readonly<Record<string, unknown>> | null | undefined;
  serverId: string;
  /** The Space record the thread works in, when it has one. */
  spaceId: string | null | undefined;
  /** The Project that Space belongs to, as the sidebar keys it. */
  projectKey: string | null | undefined;
}

/** The folder a thread shows in, or null for the top, by the protocol's one filing rule. */
export function resolveThreadFolder(
  thread: ThreadFilingInput,
  tree: Pick<TreeState, "treeFolders" | "folderForward">,
): string | null {
  return resolveThreadTreeFolder({
    labels: thread.labels ? { ...thread.labels } : thread.labels,
    serverId: thread.serverId,
    spaceId: thread.spaceId,
    projectKey: thread.projectKey,
    treeFolders: tree.treeFolders,
    folderForward: tree.folderForward,
  });
}

type DrawnTree = Pick<TreeState, "treeFolders" | "treeArchived">;

/**
 * Every folder that is drawn, with its parent as it is drawn. An archived folder is not drawn.
 * A parent that is missing or archived is the top, and a loop is cut at one of its folders: the
 * Host repairs both, and a device that has not heard yet must still draw every folder once and
 * never walk in circles. The list, the header, the reveal and the move destinations all read
 * this one map, so they cannot disagree about where a folder is. It is built once for each tree
 * that is drawn and kept on it as `FolderTree.parents`; a folder is drawn when the map has its id.
 */
export function drawnFolderParents(tree: DrawnTree): Map<string, string | null> {
  const parents = new Map<string, string | null>();
  function isDrawn(id: string): boolean {
    return Object.hasOwn(tree.treeFolders, id) && !Object.hasOwn(tree.treeArchived, id);
  }
  for (const [id, folder] of Object.entries(tree.treeFolders)) {
    if (folder.id !== id || !isDrawn(id)) continue;
    parents.set(id, folder.parentId !== null && isDrawn(folder.parentId) ? folder.parentId : null);
  }
  // A walk stops at a folder an earlier one passed, so a deep chain is walked once in all.
  const walkedFrom = new Map<string, string>();
  const inLoop = new Set<string>();
  for (const start of parents.keys()) {
    let current: string | null = start;
    while (current !== null && !walkedFrom.has(current)) {
      walkedFrom.set(current, start);
      current = parents.get(current) ?? null;
    }
    if (current === null || walkedFrom.get(current) !== start) continue;
    while (current !== null && !inLoop.has(current)) {
      inLoop.add(current);
      current = parents.get(current) ?? null;
    }
  }
  // Each loop is cut at whichever of its folders comes first, wherever the walk entered it.
  for (const id of parents.keys()) {
    if (!inLoop.has(id)) continue;
    let member: string | null = id;
    while (member !== null && inLoop.delete(member)) member = parents.get(member) ?? null;
    parents.set(id, null);
  }
  return parents;
}

/**
 * The folders a thread is drawn under, outermost first; empty for a thread at the top. A thread
 * filed in a folder that is not drawn, such as one restored by hand from an archived folder, is
 * at the top. A caller that draws many rows passes the map it already has (`FolderTree.parents`).
 */
export function drawnThreadFolderPath(
  thread: ThreadFilingInput,
  tree: DrawnTree & Pick<TreeState, "folderForward">,
  parents: ReadonlyMap<string, string | null> = drawnFolderParents(tree),
): string[] {
  const path: string[] = [];
  let current = resolveThreadFolder(thread, tree);
  while (current !== null && parents.has(current) && !path.includes(current)) {
    path.unshift(current);
    current = parents.get(current) ?? null;
  }
  return path;
}
