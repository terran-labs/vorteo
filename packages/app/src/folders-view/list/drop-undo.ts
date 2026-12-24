import { movedOnSince, type MovingEntry } from "@/folders-view/dialogs/move-policy";
import type { ThreadRef } from "@/folders-view/model/actions";
import type { FolderViewRow, FolderViewThread } from "@/folders-view/model/rows";
import type { ThreadSpot, TreePatch, TreeState } from "@/folders-view/model/tree-wire";
import { applyFolderDrop, type FolderDrop, type FolderDropPorts } from "./drop-rules";

type Spots = TreeState["treeSpots"];

/** What taking a drop back needs from the app, beside what the drop itself needs. */
export interface DropUndoPorts extends FolderDropPorts {
  /** A container's entries as drawn now (`folderTreeEntries`). */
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

/**
 * The spots as they were before the drop. Dropping a row, and putting it back, moves the placed
 * threads it lands on; each one gets its old spot again, unless it was moved in between.
 */
function spotsBefore(input: {
  before: Spots;
  dropped: Spots;
  untilUndo: Spots;
  now: Spots;
}): NonNullable<TreePatch["treeSpots"]> {
  const { before, dropped, untilUndo, now } = input;
  const restored: Record<string, ThreadSpot | null> = {};
  for (const entry of new Set([before, now].flatMap((spots) => Object.keys(spots)))) {
    const movedSince = !sameSpot(dropped[entry], untilUndo[entry]);
    if (!movedSince && !sameSpot(now[entry], before[entry]))
      restored[entry] = before[entry] ?? null;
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
  const before = ports.spots();
  const words = await applyFolderDrop(drop, ports);
  if (words !== null || back === null) return { words, undo: null };
  const dropped = ports.spots();
  const { moving, thread, to } = back;
  return {
    words: null,
    async undo() {
      if (ports.paused()) return false;
      if (movedOnSince({ now: ports.placeOf(moving, thread), to, before: place })) return false;
      const untilUndo = ports.spots();
      if ((await applyFolderDrop(back.drop(), ports)) !== null) return false;
      const spots = spotsBefore({ before, dropped, untilUndo, now: ports.spots() });
      if (Object.keys(spots).length > 0) ports.restoreSpots(spots);
      return true;
    },
  };
}
