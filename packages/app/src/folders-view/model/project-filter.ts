import {
  foldersTopDown,
  type FolderTree,
  type FolderTreeFolderNode,
  type FolderTreeNode,
  type FolderViewThread,
} from "./rows";

/**
 * The tree with only the folders a project filter leaves. A folder stays when it belongs to a chosen
 * project, holds a thread that is drawn, or holds a folder that stays. One that belongs to no project
 * itself, such as a hand-made folder, belongs where the folder around it does.
 *
 * Only what is drawn gets smaller. An edit made meanwhile keeps every hidden entry's saved place,
 * because it treats what the tree lacks as not loaded.
 */
export function filterFolderTree<T extends FolderViewThread>(
  tree: FolderTree<T>,
  /** Whether the folder belongs to a chosen project; null when it belongs to none itself. */
  isChosen: (folderId: string) => boolean | null,
): FolderTree<T> {
  const topDown = foldersTopDown(tree);
  const chosen = new Map<string, boolean>();
  for (const { folder } of topDown) {
    const around = tree.parents.get(folder.id) ?? null;
    const inherited = around !== null && chosen.get(around) === true;
    chosen.set(folder.id, isChosen(folder.id) ?? inherited);
  }
  const folders = new Map<string, FolderTreeFolderNode<T>>();
  const shown = (children: readonly FolderTreeNode<T>[]) =>
    children.flatMap((child): FolderTreeNode<T>[] => {
      if (child.kind === "thread") return [child];
      const kept = folders.get(child.folder.id);
      return kept ? [kept] : [];
    });
  // Innermost first, so each folder finds the ones inside it already decided.
  for (const node of topDown.toReversed()) {
    const children = shown(node.children);
    if (children.length === 0 && !chosen.get(node.folder.id)) continue;
    folders.set(node.folder.id, { ...node, children });
  }
  return {
    ...tree,
    children: shown(tree.children),
    folders,
    parents: new Map([...tree.parents].filter(([id]) => folders.has(id))),
  };
}
