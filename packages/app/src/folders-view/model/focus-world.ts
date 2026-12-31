import type { SidebarFolder } from "@getpaseo/protocol/sidebar-state";
import type {
  SidebarFocusProject,
  SidebarFocusTarget,
  SidebarFocusThread,
  SidebarFocusWorld,
} from "@/sidebar-focus/model";
import {
  flattenFolderTree,
  threadsWithHelpers,
  type FolderTree,
  type FolderTreeFolderNode,
  type FolderTreeThreadNode,
  type FolderViewRow,
  type FolderViewThread,
  type FolderViewThreadKey,
} from "./rows";
import { treeFolderIdForProject, treeFolderIdForSpace } from "./tree-wire";

/** A Space as the sidebar lists it: the Project key the sidebar uses for it, and where it lives. */
export interface SidebarSpaceKey {
  projectViewKey: string;
  serverId: string;
  workspaceId: string;
}

/**
 * The folder each sidebar Project key stands for. The sidebar keys a Project by its shared key or,
 * when that is ambiguous, by its daemon and id. The folder the set-up made for the key wins while
 * it is drawn; otherwise the Project is the folder holding its Spaces' folders.
 */
export function sidebarProjectFolders<T extends FolderViewThread>(
  tree: FolderTree<T>,
  sidebar: { projectKeys: Iterable<string>; spaces: Iterable<SidebarSpaceKey> },
): Map<string, string> {
  const folders = new Map<string, string>();
  for (const key of sidebar.projectKeys) {
    const own = treeFolderIdForProject(key);
    if (tree.parents.has(own)) folders.set(key, own);
  }
  for (const { projectViewKey, serverId, workspaceId } of sidebar.spaces) {
    if (folders.has(projectViewKey)) continue;
    const holder = tree.parents.get(treeFolderIdForSpace(serverId, workspaceId)) ?? null;
    if (holder !== null) folders.set(projectViewKey, holder);
  }
  return folders;
}

/**
 * The folder sidebar described in the existing Focus rules' own terms, so the one Focus store,
 * its fallback and its breadcrumb work unchanged. Every drawn folder is a top-level folder of
 * that model with its drawn parent, so it is listed while drawn, its parent is the folder it is
 * drawn in, and a removed folder falls back to the nearest one still drawn. A Project focused
 * from today's rows or the compact rail is its Project's folder. A thread with threads under it
 * is listed too, under its starter or its folder, so it can be focused as a folder can.
 */
export function folderFocusWorld<T extends FolderViewThread>(
  tree: FolderTree<T>,
  /** `sidebarProjectFolders`: each sidebar Project key's folder. */
  projectFolders: ReadonlyMap<string, string>,
): SidebarFocusWorld {
  const folders: Record<string, SidebarFolder> = {};
  for (const [id, parentId] of tree.parents) {
    const node = tree.folders.get(id);
    if (!node) continue;
    const { name, createdAt } = node.folder;
    folders[id] = { id, name, parentId, scope: { kind: "root" }, createdAt };
  }
  const projects = new Map<string, SidebarFocusProject>();
  const itemFolder: Record<string, string> = {};
  for (const [key, folderId] of projectFolders) {
    const node = tree.folders.get(folderId);
    if (!node) continue;
    projects.set(key, { name: node.folder.name, sections: [] });
    const parent = tree.parents.get(folderId) ?? null;
    if (parent !== null) itemFolder[key] = parent;
  }
  const threads = new Map<string, SidebarFocusThread>();
  for (const [key, { node, under }] of threadsWithHelpers(tree)) {
    let parent: SidebarFocusTarget | null = null;
    if (under !== null) parent = { kind: "thread", threadKey: under };
    else if (node.folderId !== null) parent = { kind: "folder", folderId: node.folderId };
    threads.set(key, { name: node.thread.title?.trim() ?? "", parent });
  }
  return { folders, itemFolder, projects, hiddenFolderIds: new Set(), threads };
}

/** The focused thread's node, while it is drawn with threads under it; null otherwise. */
export function focusedThreadNode<T extends FolderViewThread>(
  tree: FolderTree<T>,
  target: SidebarFocusTarget | null,
): FolderTreeThreadNode<T> | null {
  if (target?.kind !== "thread") return null;
  return threadsWithHelpers(tree).get(target.threadKey)?.node ?? null;
}

/**
 * What the list shows while a thread is focused: the thread at the top, where it stays openable,
 * and the threads under it. The breadcrumb names where it sits.
 */
export function focusedThreadRows<T extends FolderViewThread>(
  tree: FolderTree<T>,
  node: FolderTreeThreadNode<T>,
): FolderViewRow<T>[] {
  return flattenFolderTree({ ...tree, children: [node] });
}

/** Whether a focused thread's rows hold a thread: it is the thread itself or runs under it. */
export function threadHolds<T extends FolderViewThread>(
  node: FolderTreeThreadNode<T>,
  key: string,
): boolean {
  return node.key === key || node.helpers.some((helper) => threadHolds(helper, key));
}

/** The folder a focus shows: the focused folder, or a focused Project's folder; null for none. */
export function focusedFolderId(
  target: SidebarFocusTarget | null,
  projectFolders: ReadonlyMap<string, string>,
): string | null {
  if (target?.kind === "folder") return target.folderId;
  if (target?.kind === "project") return projectFolders.get(target.projectKey) ?? null;
  return null;
}

/**
 * What the list shows while a folder is focused: only what lies below it, its children at depth
 * 0, and open even when the folder itself is folded, as the existing focus shows a folder. Null
 * when nothing is focused, so the caller draws the whole list.
 */
export function focusedFolderRows<T extends FolderViewThread>(
  tree: FolderTree<T>,
  folderId: string | null,
): FolderViewRow<T>[] | null {
  if (folderId === null) return null;
  const node = tree.folders.get(folderId);
  return node ? flattenFolderTree({ ...tree, children: node.children }) : [];
}

export interface FocusedSpaceRef {
  serverId: string;
  workspaceId: string;
}

function addThreadSubtreeSpaces<T extends FolderViewThread>(
  node: FolderTreeThreadNode<T>,
  spaceKey: (serverId: string, workspaceId: string) => string,
  out: Set<string>,
): void {
  if (node.thread.spaceId) {
    out.add(spaceKey(node.thread.serverId, node.thread.spaceId));
  }
  for (const helper of node.helpers) addThreadSubtreeSpaces(helper, spaceKey, out);
}

function addFolderSubtreeSpaces<T extends FolderViewThread>(
  node: FolderTreeFolderNode<T>,
  spaceByFolder: ReadonlyMap<string, FocusedSpaceRef>,
  spaceKey: (serverId: string, workspaceId: string) => string,
  out: Set<string>,
): void {
  const ownSpace = spaceByFolder.get(node.folder.id);
  if (ownSpace) {
    out.add(spaceKey(ownSpace.serverId, ownSpace.workspaceId));
  }
  for (const child of node.children) {
    if (child.kind === "folder") addFolderSubtreeSpaces(child, spaceByFolder, spaceKey, out);
    else addThreadSubtreeSpaces(child, spaceKey, out);
  }
}

function addThreadSubtreeKeys<T extends FolderViewThread>(
  node: FolderTreeThreadNode<T>,
  out: Set<FolderViewThreadKey>,
): void {
  out.add(node.key);
  for (const helper of node.helpers) addThreadSubtreeKeys(helper, out);
}

function addFolderSubtreeThreadKeys<T extends FolderViewThread>(
  node: FolderTreeFolderNode<T>,
  out: Set<FolderViewThreadKey>,
): void {
  for (const child of node.children) {
    if (child.kind === "folder") addFolderSubtreeThreadKeys(child, out);
    else addThreadSubtreeKeys(child, out);
  }
}

/** Every thread inside the focused folder or thread. One Space can hold threads of many folders. */
export function collectFocusedThreadKeys<T extends FolderViewThread>(input: {
  target: SidebarFocusTarget | null;
  folder: FolderTreeFolderNode<T> | null;
  thread: FolderTreeThreadNode<T> | null;
}): ReadonlySet<FolderViewThreadKey> | null {
  const { target, folder, thread } = input;
  if (target === null) return null;
  const out = new Set<FolderViewThreadKey>();
  if (thread !== null) addThreadSubtreeKeys(thread, out);
  else if (folder !== null) addFolderSubtreeThreadKeys(folder, out);
  else return null;
  return out;
}

/**
 * Every Space key inside the currently focused folder or thread subtree (including folders whose
 * own Space currently has no threads, such as one with a finished terminal), so Active view stays
 * scoped to the exact area its breadcrumb describes.
 */
export function collectFocusedSpaceKeys<T extends FolderViewThread>(input: {
  target: SidebarFocusTarget | null;
  folder: FolderTreeFolderNode<T> | null;
  thread: FolderTreeThreadNode<T> | null;
  spaceByFolder: ReadonlyMap<string, FocusedSpaceRef>;
  spaceKey: (serverId: string, workspaceId: string) => string;
}): ReadonlySet<string> | null {
  const { target, folder, thread, spaceByFolder, spaceKey } = input;
  if (target === null) return null;
  const out = new Set<string>();
  if (thread !== null) {
    addThreadSubtreeSpaces(thread, spaceKey, out);
    return out;
  }
  if (folder !== null) {
    addFolderSubtreeSpaces(folder, spaceByFolder, spaceKey, out);
    return out;
  }
  return null;
}
