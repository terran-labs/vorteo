import {
  foldersTopDown,
  threadWithHelpers,
  type FolderTree,
  type FolderTreeNode,
  type FolderViewThread,
  type FolderViewThreadKey,
} from "./rows";

export interface DirectoryMarks {
  /**
   * Folders that lead with a place's icon instead of the folder icon, with that place's key.
   * A folder absent from the map shows the plain folder icon.
   */
  folders: ReadonlyMap<string, string>;
  /** Threads that carry their own place's small icon: the ones working somewhere else. */
  threads: ReadonlySet<FolderViewThreadKey>;
}

/** The places in use below each folder. A thread whose place is not known yet names none. */
function placesBelow<T extends FolderViewThread>(tree: FolderTree<T>): Map<string, Set<string>> {
  const used = new Map<string, Set<string>>();
  for (const node of foldersTopDown(tree).toReversed()) {
    const places = new Set<string>();
    for (const child of node.children) {
      if (child.kind === "folder") {
        for (const key of used.get(child.folder.id) ?? []) places.add(key);
        continue;
      }
      for (const row of threadWithHelpers(child)) {
        if (row.thread.directoryKey !== null) places.add(row.thread.directoryKey);
      }
    }
    used.set(node.folder.id, places);
  }
  return used;
}

interface PendingMark<T extends FolderViewThread> {
  node: FolderTreeNode<T>;
  /** The nearest icon a folder above already shows. */
  shown: string | null;
}

/**
 * Which rows say where work happens, with the icons the sidebar already has.
 *
 * A folder's preferred place is its place. A folder without one has a place when every thread
 * below it whose place is known works in that one place. A folder with a place leads with its icon, unless a folder above already shows the
 * same one; then it shows the plain folder icon. A thread carries its place's small icon only
 * when no folder above it shows that place: the odd ones out, and threads under folders with no
 * place at all.
 */
export function markDirectories<T extends FolderViewThread>(
  tree: FolderTree<T>,
  /** The place key of a folder's preferred place, read by the caller from `folderPlaces`. */
  preferredPlaceKey: (folderId: string) => string | null = () => null,
): DirectoryMarks {
  const folders = new Map<string, string>();
  const threads = new Set<FolderViewThreadKey>();
  const used = placesBelow(tree);

  function placeOf(folderId: string): string | null {
    // The owner's own choice comes first, also for a folder that holds no thread there yet.
    const preferred = preferredPlaceKey(folderId);
    if (preferred !== null) return preferred;
    const places = used.get(folderId);
    return places?.size === 1 ? (places.values().next().value ?? null) : null;
  }

  const pending: PendingMark<T>[] = tree.children
    .toReversed()
    .map((node) => ({ node, shown: null }));
  while (pending.length > 0) {
    const { node, shown } = pending.pop()!;
    if (node.kind === "thread") {
      for (const row of threadWithHelpers(node)) {
        const key = row.thread.directoryKey;
        if (key !== null && key !== shown) threads.add(row.key);
      }
      continue;
    }
    const place = placeOf(node.folder.id);
    if (place !== null && place !== shown) folders.set(node.folder.id, place);
    for (let index = node.children.length - 1; index >= 0; index -= 1) {
      pending.push({ node: node.children[index]!, shown: place ?? shown });
    }
  }
  return { folders, threads };
}
