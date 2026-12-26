import { movedOnSince, type MovingEntry } from "@/folders-view/dialogs/move-policy";
import type { SpotsSaved, ThreadRef } from "@/folders-view/model/actions";
import type { FolderViewRow, FolderViewThread } from "@/folders-view/model/rows";
import type { ThreadSpot, TreePatch, TreeState } from "@/folders-view/model/tree-wire";
import { applyFolderDrop, type FolderDrop, type FolderDropPorts } from "./drop-rules";

type Spots = TreeState["treeSpots"];

/** What taking a drop back needs from the app, beside what the drop itself needs. */
export interface DropUndoPorts extends FolderDropPorts {
  /** A container's entries now, also those a project filter hides (`folderTreeEntries`). */
  entries: (folderId: string | null) => readonly string[];
  spots: () => Spots;
  restoreSpots: (spots: NonNullable<TreePatch["treeSpots"]>) => void;
  /** Where the entry is now (`liveMovePlace`). */
  placeOf: (moving: MovingEntry, thread: ThreadRef | null) => string | null | undefined;
}

export interface DropOutcome {
  /** The words to show the owner, or null when there is nothing to say. */
  words: string | null;
  /** Takes the drop back; false when it could not. Null when there is nothing to take back. */
  undo: (() => Promise<boolean>) | null;
}

interface DropWayBack {
  moving: MovingEntry;
  thread: ThreadRef | null;
  to: string | null;
  /** The drop that puts the row back in place. What is drawn under a thread follows it by itself. */
  drop: () => FolderDrop;
}

/** The way back from a drop into another container. A drop that only reorders offers no Undo. */
function wayBack<T extends FolderViewThread>(
  dragged: FolderViewRow<T>,
  drop: FolderDrop,
  entries: DropUndoPorts["entries"],
): DropWayBack | null {
  if (drop.kind === "refused") return null;
  function place(from: string | null) {
    const drawn = entries(from);
    const below = drawn.slice(drawn.indexOf(dragged.key) + 1);
    return () => {
      const now = new Set(entries(from));
      return { before: below.find((entry) => now.has(entry)) ?? null };
    };
  }
  if (drop.kind === "folder") {
    const { from, move } = drop;
    const { folderId, targetFolderId: to } = move;
    if (from === to) return null;
    const position = place(from);
    return {
      moving: { kind: "folder", folderId },
      thread: null,
      to,
      drop: () => ({
        kind: "folder",
        from: to,
        move: { folderId, targetFolderId: from, position: position() },
      }),
    };
  }
  const [first] = drop.moves;
  if (dragged.kind !== "thread" || first === undefined) return null;
  const { folderId } = dragged.node;
  if (folderId === first.targetFolderId) return null;
  const position = place(folderId);
  return {
    moving: { kind: "thread" },
    thread: first.thread,
    to: first.targetFolderId,
    drop: () => ({
      kind: "thread",
      moves: [{ thread: first.thread, targetFolderId: folderId, position: position() }],
    }),
  };
}

function sameSpot(left: ThreadSpot | undefined, right: ThreadSpot | undefined): boolean {
  if (left === undefined || right === undefined) return left === right;
  return left.container === right.container && left.below === right.below && left.at === right.at;
}

/** Carries out a drop, and hands back the spots around its own save; null when it saved none. */
async function applyAndWatch(
  drop: FolderDrop,
  ports: FolderDropPorts,
): Promise<{ words: string | null; saved: SpotsSaved | null }> {
  let saved: SpotsSaved | null = null;
  function onSaved(spots: SpotsSaved) {
    saved = spots;
  }
  const { actions } = ports;
  const words = await applyFolderDrop(drop, {
    ...ports,
    actions: {
      moveThread: (move) => actions.moveThread({ ...move, onSaved }),
      moveFolder: (move) => actions.moveFolder({ ...move, onSaved }),
    },
  });
  return { words, saved };
}

/**
 * The spots as they were before the drop. Dropping a row, and putting it back, moves the placed
 * threads it lands on; each one gets its old spot again, unless something else moved it since the
 * drop was saved.
 */
function spotsBefore(input: {
  drop: SpotsSaved;
  undo: SpotsSaved;
  now: Spots;
}): NonNullable<TreePatch["treeSpots"]> {
  const { drop, undo, now } = input;
  const restored: Record<string, ThreadSpot | null> = {};
  for (const entry of new Set([drop.before, now].flatMap((spots) => Object.keys(spots)))) {
    const movedSince =
      !sameSpot(drop.after[entry], undo.before[entry]) || !sameSpot(undo.after[entry], now[entry]);
    if (!movedSince && !sameSpot(now[entry], drop.before[entry]))
      restored[entry] = drop.before[entry] ?? null;
  }
  return restored;
}

/** Carries out a planned drop, and says how to take it back when it moved the row elsewhere. */
export async function dropWithUndo<T extends FolderViewThread>(input: {
  dragged: FolderViewRow<T>;
  drop: FolderDrop;
  ports: DropUndoPorts;
}): Promise<DropOutcome> {
  const { dragged, drop, ports } = input;
  const back = ports.paused() ? null : wayBack(dragged, drop, ports.entries);
  const place = back && ports.placeOf(back.moving, back.thread);
  const { words, saved } = await applyAndWatch(drop, ports);
  if (words !== null || back === null) return { words, undo: null };
  const { moving, thread, to } = back;
  return {
    words: null,
    async undo() {
      if (ports.paused()) return false;
      if (movedOnSince({ now: ports.placeOf(moving, thread), to, before: place })) return false;
      const undone = await applyAndWatch(back.drop(), ports);
      if (undone.words !== null) return false;
      if (saved === null || undone.saved === null) return true;
      const spots = spotsBefore({ drop: saved, undo: undone.saved, now: ports.spots() });
      if (Object.keys(spots).length > 0) ports.restoreSpots(spots);
      return true;
    },
  };
}
