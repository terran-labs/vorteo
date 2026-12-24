import type { FolderTree, FolderViewThread, FolderViewThreadKey } from "./rows";
import { parseTreeFolderEntry, type TreeState } from "./tree-wire";

type DrawnFolders = Pick<FolderTree<FolderViewThread>, "folders" | "parents" | "folderOfThread">;

/** The folders a thread of the tree is drawn under, outermost first; empty at the top. */
export function foldersAbove(tree: DrawnFolders, thread: FolderViewThreadKey): string[] {
  return pathTo(tree, tree.folderOfThread.get(thread) ?? null);
}

/** A folder with those above it, outermost first; empty for none and for one that is not drawn. */
function pathTo(tree: DrawnFolders, folderId: string | null): string[] {
  const path: string[] = [];
  let current = folderId !== null && tree.folders.has(folderId) ? folderId : null;
  while (current !== null) {
    path.unshift(current);
    current = tree.parents.get(current) ?? null;
  }
  return path;
}

/**
 * The folded folder whose row stands for what is open: the outermost one around a thread or a
 * Space's folder, that folder itself included. Null when the thread shows, or the Space's folder
 * does unfolded. While a folder is focused only the folders inside it have rows.
 */
export function foldedFolderAround(
  tree: DrawnFolders,
  entry: string,
  focusedFolderId: string | null,
): string | null {
  const folderId = parseTreeFolderEntry(entry);
  const path = folderId === null ? foldersAbove(tree, entry) : pathTo(tree, folderId);
  // Focused elsewhere, neither the thread nor a folder around it is listed.
  if (focusedFolderId !== null && !path.includes(focusedFolderId)) return null;
  const listed = path.slice(focusedFolderId === null ? 0 : path.indexOf(focusedFolderId) + 1);
  return listed.find((id) => tree.folders.get(id)?.collapsed) ?? null;
}

/**
 * The tree with some folded folders drawn open. What is stored stays folded, so they fold again
 * once they are no longer held. The same object when none of them is folded.
 */
export function withFoldersHeldOpen(tree: TreeState, held: readonly string[]): TreeState {
  const folded = new Set(held.filter((id) => tree.treeCollapsed[id]));
  if (folded.size === 0) return tree;
  return {
    ...tree,
    treeCollapsed: Object.fromEntries(
      Object.entries(tree.treeCollapsed).filter(([id]) => !folded.has(id)),
    ),
  };
}
