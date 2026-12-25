import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  flattenFolderTree,
  hideFoldedThreadRows,
  type FolderViewRow,
  type FolderViewThread,
} from "@/folders-view/model/rows";
import { useFolderThreadFoldStore } from "../state/thread-fold-store";

/** How long a dragged row is held over a closed folder before the folder opens. */
const OPEN_AFTER_MS = 550;

const NONE_OPENED: ReadonlySet<string> = new Set();

/**
 * The rows with the closed folders in `opened` drawn open, down to those opened inside them. A
 * folded thread in them stays folded.
 */
export function withFoldersOpened<T extends FolderViewThread>(
  rows: FolderViewRow<T>[],
  opened: ReadonlySet<string>,
  openedThreads: Readonly<Record<string, true>>,
): FolderViewRow<T>[] {
  if (opened.size === 0) return rows;
  return rows.flatMap((row) => {
    if (row.kind === "thread" || !row.node.collapsed || !opened.has(row.node.folder.id)) {
      return [row];
    }
    const inside = hideFoldedThreadRows(
      flattenFolderTree(row.node, row.depth + 1),
      (key) => openedThreads[key] !== true,
    );
    return [
      { ...row, node: { ...row.node, collapsed: false } },
      ...withFoldersOpened(inside, opened, openedThreads),
    ];
  });
}

/**
 * Opens a closed folder while a dragged row is held over it, so the row can be dropped inside. The
 * folder only looks open: nothing is saved, and it closes again when the drag ends.
 */
export function useFoldersOpenedByDrag<T extends FolderViewThread>(rows: FolderViewRow<T>[]) {
  const [opened, setOpened] = useState(NONE_OPENED);
  const openedThreads = useFolderThreadFoldStore((state) => state.opened);
  const held = useRef<{ folderId: string; timer: ReturnType<typeof setTimeout> } | null>(null);
  const holdOver = useCallback((folderId: string | null) => {
    if (folderId === (held.current?.folderId ?? null)) return;
    if (held.current) clearTimeout(held.current.timer);
    held.current =
      folderId === null
        ? null
        : {
            folderId,
            timer: setTimeout(
              () => setOpened((current) => new Set(current).add(folderId)),
              OPEN_AFTER_MS,
            ),
          };
  }, []);
  const closeAgain = useCallback(() => {
    holdOver(null);
    setOpened(NONE_OPENED);
  }, [holdOver]);
  useEffect(() => () => holdOver(null), [holdOver]);
  return {
    rows: useMemo(
      () => withFoldersOpened(rows, opened, openedThreads),
      [opened, openedThreads, rows],
    ),
    holdOver,
    closeAgain,
  };
}
