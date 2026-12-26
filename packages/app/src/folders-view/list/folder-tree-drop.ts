import { useLayoutEffect, useMemo, useRef } from "react";
import type { DraggableListTreeDrop } from "@/components/draggable-list.types";
import { SIDEBAR_INDENT_UNIT, sidebarIndent } from "@/components/sidebar/indent";
import { liveMovePlace } from "@/folders-view/dialogs/move-location";
import { moveDoneMessage } from "@/folders-view/dialogs/words";
import type { FolderSidebarActions } from "@/folders-view/model/actions";
import {
  folderTreeEntries,
  type FolderListRow,
  isTreeRow,
  type FolderTree,
  type FolderViewRow,
  type FolderViewThread,
} from "@/folders-view/model/rows";
import { drawnFolderParents, readTreeState } from "@/folders-view/model/tree-wire";
import type { SidebarDropPlacement } from "@/sidebar-drop/resolve";
import { useSidebarFolderStore } from "@/sidebar-folders/store";
import { commitSidebarPatch } from "@/sidebar-state/local";
import { useSidebarSyncStatus } from "@/sidebar-state/use-sidebar-sync";
import { sidebarQueueCanSend } from "../state/create-before-file";
import { waitForSidebarSynced } from "../state/sidebar-acknowledgement";
import { isFolderSetupInFlight } from "../state/use-folder-setup";
import {
  folderDropIndex,
  folderDropPlacement,
  planFolderDrop,
  type FolderDrop,
} from "./drop-rules";
import { dropWithUndo, type DropUndoPorts } from "./drop-undo";

interface MovedByDrop {
  /** Names what moved and where to, since the row may be out of sight after the drop. */
  message: string;
  undo: () => Promise<boolean>;
}

interface FolderTreeDropInput<T extends FolderViewThread> {
  /** The rows as drawn. The lines the list adds under a starter are no place to drop and cannot be dragged. */
  rows: readonly FolderListRow<T>[];
  /** The tree the rows were drawn from; read when a row lands, so a drop is judged against it then. */
  tree: FolderTree<T>;
  /** The tree with the folders a project filter hides, which moves are placed in. */
  everyFolder: FolderTree<T>;
  /** The focused folder the list's top level stands for, or null for the top. */
  topFolderId: string | null;
  actions: Pick<FolderSidebarActions, "moveThread" | "moveFolder">;
  /** Hierarchy level of the list's depth-0 rows. */
  baseLevel: number;
  /** Shows why a drop was refused or did not go through. */
  onRefused: (words: string) => void;
  /** The closed folder the dragged row is held over, or null. */
  onHoldOver: (folderId: string | null) => void;
  /** Called after a drop or a cancel. */
  onDragEnd: () => void;
  /** Offers Undo for a drop that moved a row into another folder. */
  onMoved: (result: MovedByDrop) => void;
}

function liveFolderParent(folderId: string): string | null | undefined {
  const parents = drawnFolderParents(readTreeState(useSidebarFolderStore.getState()));
  return parents.has(folderId) ? (parents.get(folderId) ?? null) : undefined;
}

function movedMessage<T extends FolderViewThread>(
  dragged: FolderViewRow<T>,
  drop: Exclude<FolderDrop, { kind: "refused" }>,
): string {
  const name =
    dragged.kind === "folder" ? dragged.node.folder.name : dragged.node.thread.title?.trim();
  const to = drop.kind === "folder" ? drop.move.targetFolderId : drop.moves[0]?.targetFolderId;
  const { treeFolders } = readTreeState(useSidebarFolderStore.getState());
  return moveDoneMessage(name, to ? treeFolders[to]?.name : null);
}

async function dropAndReport<T extends FolderViewThread>(input: {
  dragged: FolderViewRow<T>;
  drop: FolderDrop;
  ports: DropUndoPorts;
  onRefused: (words: string) => void;
  onMoved: (result: MovedByDrop) => void;
}): Promise<void> {
  const { dragged, drop } = input;
  const { words, undo } = await dropWithUndo(input);
  if (words !== null) input.onRefused(words);
  if (undo !== null && drop.kind !== "refused") {
    input.onMoved({ message: movedMessage(dragged, drop), undo });
  }
}

/**
 * Binds the folder sidebar's rows to the draggable list's drop by position. The existing
 * sidebar's drag session is left alone: it folds today's folders, which this list does not draw.
 */
export function useFolderTreeDrop<T extends FolderViewThread>(
  input: FolderTreeDropInput<T>,
): DraggableListTreeDrop<{ depth: number }, SidebarDropPlacement> {
  const { baseLevel } = input;
  const rows = useMemo(() => input.rows.filter(isTreeRow), [input.rows]);
  const latest = useRef(input);
  useLayoutEffect(() => {
    latest.current = input;
  });
  return useMemo(() => {
    const index = folderDropIndex(rows);
    const byKey = new Map(rows.map((row) => [row.key, row]));
    return {
      indentUnit: SIDEBAR_INDENT_UNIT,
      baseInset: sidebarIndent(baseLevel),
      depthOf: (row) => row.depth,
      outside: "cancel",
      resolve: (drop) => folderDropPlacement({ index, drop }),
      onOver: (placement) => {
        const into = placement?.mode === "into" ? placement.container : null;
        const over = into === null ? undefined : byKey.get(into);
        const closed = over?.kind === "folder" && over.node.collapsed;
        latest.current.onHoldOver(closed ? over.node.folder.id : null);
      },
      onDrop: (activeKey, placement) => {
        const dragged = byKey.get(activeKey);
        if (!dragged) return;
        const { tree, everyFolder, topFolderId, actions, onRefused, onMoved } = latest.current;
        const drop = planFolderDrop({
          dragged,
          placement,
          parents: tree.parents,
          entries: (folderId) => folderTreeEntries(tree, folderId),
          everyEntry: (folderId) => folderTreeEntries(everyFolder, folderId),
          topFolderId,
          threadsStay:
            !tree.sorted || useSidebarSyncStatus.getState().threadSpotSupport !== "unsupported",
        });
        if (drop === null) return;
        const ports: DropUndoPorts = {
          actions,
          paused: isFolderSetupInFlight,
          hostOnline: sidebarQueueCanSend,
          watchHostAnswer: waitForSidebarSynced,
          parentOf: liveFolderParent,
          entries: (folderId) => folderTreeEntries(latest.current.everyFolder, folderId),
          spots: () => readTreeState(useSidebarFolderStore.getState()).treeSpots,
          restoreSpots: (treeSpots) => commitSidebarPatch({ treeSpots }),
          placeOf: liveMovePlace,
        };
        void dropAndReport({ dragged, drop, ports, onRefused, onMoved });
      },
      onDragStart: () => {},
      onDragEnd: () => latest.current.onDragEnd(),
    };
  }, [rows, baseLevel]);
}
