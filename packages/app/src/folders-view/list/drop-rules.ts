import type { DraggableTreeDropInput } from "@/components/draggable-list.types";
import { checkMove, settleMove } from "@/folders-view/dialogs/move-policy";
import {
  DROP_HOST_KEEPS_NO_SPOTS,
  DROP_HOST_OFFLINE,
  MOVE_FAILED,
  MOVE_HELPER_STAYS,
  MOVE_INTO_ITSELF,
  MOVE_TARGET_GONE,
} from "@/folders-view/dialogs/words";
import type {
  FolderSidebarActions,
  MoveFolderInput,
  MoveThreadInput,
} from "@/folders-view/model/actions";
import type { FolderViewRow, FolderViewThread } from "@/folders-view/model/rows";
import { parseTreeFolderEntry } from "@/folders-view/model/tree-wire";
import type { SidebarAcknowledgement } from "@/folders-view/state/sidebar-acknowledgement";
import {
  resolveSidebarDrop,
  type SidebarDropPlacement,
  type SidebarDropRow,
  type SidebarDropTop,
} from "@/sidebar-drop/resolve";

/*
 * Dragging in the folder sidebar uses the existing sidebar's drop resolver unchanged. Its rows
 * are described in that resolver's terms: every folder is a project folder and every thread a
 * workspace, all inside one stand-in project that is the folder sidebar's top level. Its type
 * rules then say what the tree needs: folders and threads go into folders or the top, nothing
 * goes into a thread, and a folder never lands inside itself.
 */
const FOLDER_SIDEBAR_TOP = "folder-sidebar-top";

const FOLDER_DROP_TOP: SidebarDropTop = {
  key: FOLDER_SIDEBAR_TOP,
  kind: "project",
  projectKey: FOLDER_SIDEBAR_TOP,
  section: null,
};

/** The rows as the resolver reads them, and which of them are pinned. */
export interface FolderDropIndex {
  rows: SidebarDropRow[];
  pinned: ReadonlySet<string>;
}

export function folderDropIndex<T extends FolderViewThread>(
  rows: readonly FolderViewRow<T>[],
): FolderDropIndex {
  const pinned = new Set<string>();
  const dropRows: SidebarDropRow[] = [];
  for (const row of rows) {
    if (row.node.pinned) pinned.add(row.key);
    dropRows.push({
      key: row.key,
      kind: row.kind === "folder" ? "projectFolder" : "workspace",
      depth: row.depth,
      expanded: row.kind === "folder" && !row.node.collapsed,
      projectKey: FOLDER_SIDEBAR_TOP,
      section: null,
    });
  }
  return { rows: dropRows, pinned };
}

/**
 * Pinned rows are drawn before the others in every list, whatever the saved order says, so a row
 * placed across that boundary would not land where the line showed. Such a place is not offered.
 */
function crossesPinned(placement: SidebarDropPlacement, pinned: ReadonlySet<string>, key: string) {
  if (placement.mode !== "between") return false;
  const isPinned = pinned.has(key);
  const beforePinned = placement.beforeKey !== null && pinned.has(placement.beforeKey);
  const afterUnpinned = placement.afterKey !== null && !pinned.has(placement.afterKey);
  return isPinned ? afterUnpinned : beforePinned;
}

/** Where a dragged row would land, or null when it lands nowhere new. */
export function folderDropPlacement(input: {
  index: FolderDropIndex;
  drop: DraggableTreeDropInput;
}): SidebarDropPlacement | null {
  const { drop } = input;
  const { rows, pinned } = input.index;
  const row = rows.find((candidate) => candidate.key === drop.activeKey);
  if (row?.kind !== "projectFolder" && row?.kind !== "workspace") return null;
  const placement = resolveSidebarDrop({
    rows,
    top: FOLDER_DROP_TOP,
    dragged: { key: row.key, kind: row.kind, projectKey: FOLDER_SIDEBAR_TOP, section: null },
    overKey: drop.overKey,
    overFraction: drop.overFraction,
    pointerX: drop.pointerX,
    rowContentStartX: drop.rowContentStartX,
    previousDepth: drop.previousDepth,
  });
  return placement && crossesPinned(placement, pinned, row.key) ? null : placement;
}

/** A drop as the owner's own moves, or the words that say why it is refused. */
export type FolderDrop =
  /** The dragged thread. The threads drawn under it follow it by themselves. */
  | { kind: "thread"; moves: MoveThreadInput[] }
  | { kind: "folder"; from: string | null; move: MoveFolderInput }
  | { kind: "refused"; words: string };

const REFUSAL_WORDS = {
  "target-gone": MOVE_TARGET_GONE,
  "into-itself": MOVE_INTO_ITSELF,
} as const;

/** The folder a placement lands in: the list top stands for `topFolderId`; undefined for anything else. */
function landingFolder(
  container: string | null,
  topFolderId: string | null,
): string | null | undefined {
  if (container === null || container === FOLDER_SIDEBAR_TOP) return topFolderId;
  return parseTreeFolderEntry(container) ?? undefined;
}

/** Whether the entry would land right where it is: same list, same next sibling. */
function staysPut(entries: readonly string[], key: string, beforeKey: string | null): boolean {
  const index = entries.indexOf(key);
  return index >= 0 && (entries[index + 1] ?? null) === beforeKey;
}

/**
 * The entry a row put last goes before. Under a project filter that is the hidden entry after the
 * last drawn one, so the row stays beside what it was put under; null for the end of the list.
 */
function afterLastDrawn(
  drawn: readonly string[],
  every: readonly string[],
  key: string,
): string | null {
  const last = drawn.findLast((entry) => entry !== key);
  if (last === undefined) return null;
  return every.slice(every.indexOf(last) + 1).find((entry) => entry !== key) ?? null;
}

/**
 * What a drop does, judged against the tree as it is when the row lands, which may have changed
 * while it was dragged. A thread dropped in another folder is re-filed by its label and then
 * placed, and the threads drawn under it show there with it; a thread or folder dropped in its own
 * container is only arranged; a folder dropped in another folder is a structural move. A drag
 * never says "chosen": it files a thread only when the thread lands somewhere else. A thread drawn
 * under its starter stays there: it leaves by Detach, so its drag is refused in those words. Null
 * when there is nothing to send: the row would land where it is.
 */
export function planFolderDrop<T extends FolderViewThread>(input: {
  dragged: FolderViewRow<T>;
  placement: SidebarDropPlacement;
  /** `FolderTree.parents` of the tree as it is now. */
  parents: ReadonlyMap<string, string | null>;
  /** A container's entries as drawn now (`folderTreeEntries`). */
  entries: (folderId: string | null) => readonly string[];
  /** The same with the folders a project filter hides, which is the list a move is placed in. */
  everyEntry: (folderId: string | null) => readonly string[];
  /** The folder the list's top level stands for: the focused folder, or null for the top. */
  topFolderId: string | null;
  /** False when threads are sorted and the Host cannot store where the owner puts one. */
  threadsStay: boolean;
}): FolderDrop | null {
  const { dragged, placement, parents } = input;
  const to = landingFolder(placement.container, input.topFolderId);
  if (to === undefined) return { kind: "refused", words: MOVE_TARGET_GONE };
  const position = {
    before:
      placement.beforeKey ?? afterLastDrawn(input.entries(to), input.everyEntry(to), dragged.key),
  };
  if (dragged.kind === "thread") {
    const { node, under } = dragged;
    if (node.thread.isRun) return null;
    if (under !== null) return { kind: "refused", words: MOVE_HELPER_STAYS };
    const refusal = checkMove({ parents, moving: { kind: "thread" }, from: node.folderId, to });
    if (refusal === "target-gone") return { kind: "refused", words: REFUSAL_WORDS[refusal] };
    // Dropped on a folder's own row, the thread was given a folder and no place in it.
    const placed = placement.mode === "between";
    const back = placed && staysPut(input.entries(to), dragged.key, placement.beforeKey);
    if (to === node.folderId && back) return null;
    if (placed && to === node.folderId && !node.pinned && !input.threadsStay) {
      return { kind: "refused", words: DROP_HOST_KEEPS_NO_SPOTS };
    }
    const move: MoveThreadInput = {
      thread: { serverId: node.thread.serverId, threadId: node.thread.id },
      targetFolderId: to,
      position,
    };
    if (!placed) move.sorts = true;
    return { kind: "thread", moves: [move] };
  }
  const folderId = dragged.node.folder.id;
  const parent = parents.get(folderId) ?? null;
  const refusal = checkMove({ parents, moving: { kind: "folder", folderId }, from: parent, to });
  // In a drag, landing in the same parent is a reorder, not a move to refuse.
  if (refusal === "target-gone" || refusal === "into-itself") {
    return { kind: "refused", words: REFUSAL_WORDS[refusal] };
  }
  if (to === parent && staysPut(input.entries(to), dragged.key, placement.beforeKey)) return null;
  return { kind: "folder", from: parent, move: { folderId, targetFolderId: to, position } };
}

/** What carrying out a drop needs from the app. */
export interface FolderDropPorts {
  actions: Pick<FolderSidebarActions, "moveThread" | "moveFolder">;
  /** The folder set-up is still running: edits are paused, and the list already says so. */
  paused: () => boolean;
  /** Whether the sidebar queue can send to the Host that keeps the sidebar now. */
  hostOnline: () => boolean;
  /** Starts waiting for the Host's next answer; start it before the edit is committed. */
  watchHostAnswer: () => SidebarAcknowledgement;
  /** A folder's drawn parent now; undefined when it is not drawn. */
  parentOf: (folderId: string) => string | null | undefined;
}

async function moveFolderAndCheck(
  drop: Extract<FolderDrop, { kind: "folder" }>,
  ports: FolderDropPorts,
): Promise<string | null> {
  const { move } = drop;
  const structural = drop.from !== move.targetFolderId;
  const watch = structural ? ports.watchHostAnswer() : null;
  if (!(await settleMove(ports.actions.moveFolder(move)))) {
    watch?.stop();
    return MOVE_FAILED;
  }
  if (watch === null) return null;
  // The tree moved on this device at once; the Host may still refuse a move into a folder that
  // has since gone or moved inside this one, and then sends the tree back as it was.
  await watch.acknowledged;
  return ports.parentOf(move.folderId) === move.targetFolderId ? null : MOVE_FAILED;
}

/**
 * Carries out a planned drop. Resolves to the words to show the owner, or null when there is
 * nothing to say: the move went through, or edits are paused while the folder set-up runs, which
 * the list already says.
 */
export async function applyFolderDrop(
  drop: FolderDrop,
  ports: FolderDropPorts,
): Promise<string | null> {
  if (drop.kind === "refused") return drop.words;
  if (ports.paused()) return null;
  if (!ports.hostOnline()) return DROP_HOST_OFFLINE;
  if (drop.kind === "folder") return moveFolderAndCheck(drop, ports);
  for (const move of drop.moves) {
    if (!(await settleMove(ports.actions.moveThread(move)))) return MOVE_FAILED;
  }
  return null;
}
