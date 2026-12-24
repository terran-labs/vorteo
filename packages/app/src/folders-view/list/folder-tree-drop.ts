import { useLayoutEffect, useMemo, useRef } from "react";
import type { DraggableListTreeDrop } from "@/components/draggable-list.types";
import { SIDEBAR_INDENT_UNIT, sidebarIndent } from "@/components/sidebar/indent";
import type { FolderSidebarActions } from "@/folders-view/model/actions";
import {
  folderTreeEntries,
  type FolderListRow,
  type FolderTree,
  type FolderViewRow,
  type FolderViewThread,
} from "@/folders-view/model/rows";
import { drawnFolderParents, readTreeState } from "@/folders-view/model/tree-wire";
import type { SidebarDropPlacement } from "@/sidebar-drop/resolve";
import { useSidebarFolderStore } from "@/sidebar-folders/store";
import { useSidebarSyncStatus } from "@/sidebar-state/use-sidebar-sync";
import { sidebarQueueCanSend } from "../state/create-before-file";
import { waitForSidebarSynced } from "../state/sidebar-acknowledgement";
import { isFolderSetupInFlight } from "../state/use-folder-setup";
import {
  applyFolderDrop,
  folderDropIndex,
  folderDropPlacement,
  planFolderDrop,
  type FolderDrop,
  type FolderDropPorts,
} from "./drop-rules";

interface FolderTreeDropInput<T extends FolderViewThread> {
  /** The rows as drawn. The line for finished threads is no place to drop and cannot be dragged. */
  rows: readonly FolderListRow<T>[];
  /** The tree the rows were drawn from; read when a row lands, so a drop is judged against it then. */
  tree: FolderTree<T>;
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
}

function liveFolderParent(folderId: string): string | null | undefined {
  const parents = drawnFolderParents(readTreeState(useSidebarFolderStore.getState()));
  return parents.has(folderId) ? (parents.get(folderId) ?? null) : undefined;
}

async function dropAndReport(input: {
  drop: FolderDrop;
  ports: FolderDropPorts;
  onRefused: (words: string) => void;
}): Promise<void> {
  const words = await applyFolderDrop(input.drop, input.ports);
  if (words !== null) input.onRefused(words);
}

/**
 * Binds the folder sidebar's rows to the draggable list's drop by position. The existing
 * sidebar's drag session is left alone: it folds today's folders, which this list does not draw.
 */
export function useFolderTreeDrop<T extends FolderViewThread>(
  input: FolderTreeDropInput<T>,
): DraggableListTreeDrop<{ depth: number }, SidebarDropPlacement> {
  const { baseLevel } = input;
  const rows = useMemo(
    () => input.rows.filter((row): row is FolderViewRow<T> => row.kind !== "finished"),
    [input.rows],
  );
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
        const { tree, topFolderId, actions, onRefused } = latest.current;
        const drop = planFolderDrop({
          dragged,
          placement,
          parents: tree.parents,
          entries: (folderId) => folderTreeEntries(tree, folderId),
          topFolderId,
          threadsStay:
            !tree.sorted || useSidebarSyncStatus.getState().threadSpotSupport !== "unsupported",
        });
        if (drop === null) return;
        const ports: FolderDropPorts = {
          actions,
          paused: isFolderSetupInFlight,
          hostOnline: sidebarQueueCanSend,
          watchHostAnswer: waitForSidebarSynced,
          parentOf: liveFolderParent,
        };
        void dropAndReport({ drop, ports, onRefused });
      },
      onDragStart: () => {},
      onDragEnd: () => latest.current.onDragEnd(),
    };
  }, [rows, baseLevel]);
}
