import type { FolderSidebarActions, ThreadRef } from "@/folders-view/model/actions";
import {
  parseTreeFolderEntry,
  treeContainerKey,
  type ThreadSpot,
  type TreeState,
} from "@/folders-view/model/tree-wire";
import { MOVE_FAILED, MOVE_INTO_ITSELF, MOVE_TARGET_GONE } from "./words";

export const MOVE_UNDO_MS = 7000;

type MoveTree = Pick<TreeState, "treeFolders">;

export type MovingEntry = { kind: "thread" } | { kind: "folder"; folderId: string };

export interface MoveDestination {
  folderId: string | null;
  name: string;
  depth: number;
}

interface MoveDestinationsInput {
  tree: MoveTree;
  parents: ReadonlyMap<string, string | null>;
  order: (folderId: string | null) => readonly string[];
  moving: MovingEntry;
  search: string;
  /** The top level's name as the picker shows it, so a search can find it. */
  topLevelName: string;
}

export function moveDestinations(input: MoveDestinationsInput): MoveDestination[] {
  const { tree, parents, order, moving, search, topLevelName } = input;
  const query = search.trim().toLowerCase();
  const destinations: MoveDestination[] = [];
  if (topLevelName.toLowerCase().includes(query)) {
    destinations.push({ folderId: null, name: topLevelName, depth: 0 });
  }

  const seen = new Set<string>();
  function walk(parent: string | null, depth: number) {
    for (const entry of order(parent)) {
      const id = parseTreeFolderEntry(entry);
      if (id === null || seen.has(id) || !parents.has(id)) continue;
      if (moving.kind === "folder" && id === moving.folderId) continue;
      const folder = tree.treeFolders[id];
      if (folder === undefined) continue;
      seen.add(id);
      const { name } = folder;
      if (name.toLowerCase().includes(query)) destinations.push({ folderId: id, name, depth });
      walk(id, depth + 1);
    }
  }

  walk(null, 0);
  return destinations;
}

export type MoveRefusal = "same-place" | "target-gone" | "into-itself";

interface CheckMoveInput {
  parents: ReadonlyMap<string, string | null>;
  moving: MovingEntry;
  from: string | null;
  to: string | null;
}

export function checkMove(input: CheckMoveInput): MoveRefusal | null {
  const { parents, moving, from, to } = input;
  if (to !== null && !parents.has(to)) return "target-gone";
  if (moving.kind === "thread") return null;
  if (from === to) return "same-place";

  const seen = new Set<string>();
  let current = to;
  while (current !== null && parents.has(current) && !seen.has(current)) {
    if (current === moving.folderId) return "into-itself";
    seen.add(current);
    current = parents.get(current) ?? null;
  }
  return null;
}

type MoveActionResult = boolean | Promise<void> | null;

// Rejections become a failure outcome so the dialog can keep its single inline message.
export async function settleMove(result: MoveActionResult): Promise<boolean> {
  if (result === null || result === false) return false;
  try {
    await result;
    return true;
  } catch {
    return false;
  }
}

interface PrepareMoveInput extends CheckMoveInput {
  actions: Pick<FolderSidebarActions, "moveFolder" | "moveThread">;
  thread: ThreadRef | null;
  /**
   * Where the entry is now, read live: a folder's parent, or the folder a thread's stored label
   * names (null is the top); undefined when the folder is gone or the thread has no label.
   */
  place: () => string | null | undefined;
  /** The spot the thread was dragged to before this move, if it has one; Undo gives it back. */
  spot?: ThreadSpot;
}

type PreparedMove =
  | { refusal: MoveRefusal }
  | { refusal: null; apply: () => Promise<boolean>; undo: (() => Promise<boolean>) | null };

/**
 * Whether something newer moved the entry, or took it away, after the move put it at `to`: Undo
 * then does nothing. A device that has not yet heard of its own move still reads the place it
 * started from, which counts as there too; a thread filed by rule reads no label both times.
 */
export function movedOnSince(place: {
  now: string | null | undefined;
  to: string | null;
  before: string | null | undefined;
}): boolean {
  return place.now !== place.to && place.now !== place.before;
}

export function prepareMove(input: PrepareMoveInput): PreparedMove {
  const refusal = checkMove(input);
  if (refusal !== null) return { refusal };
  const before = input.place();

  async function applyTo(targetFolderId: string | null, spot?: ThreadSpot): Promise<boolean> {
    try {
      if (input.moving.kind === "folder") {
        const { folderId } = input.moving;
        return settleMove(input.actions.moveFolder({ folderId, targetFolderId }));
      }
      if (input.thread === null) return false;
      return settleMove(
        input.actions.moveThread({
          thread: input.thread,
          targetFolderId,
          chosen: true,
          ...(spot ? { spot } : {}),
        }),
      );
    } catch {
      // An adapter can throw before it returns an outcome. The dialog and Undo share the refusal.
      return false;
    }
  }

  return {
    refusal: null,
    apply: () => applyTo(input.to),
    // KNOWN-LIMITATION(folder-move-undo-explicit-label): Undo restores the drawn folder as an
    // explicit label. The wire has no way to remove the label and restore filing by rule.
    undo: input.from === input.to ? null : undoMove,
  };

  async function undoMove(): Promise<boolean> {
    if (movedOnSince({ now: input.place(), to: input.to, before })) return false;
    const { spot, from } = input;
    const hadSpot = spot?.container === treeContainerKey(from);
    return applyTo(from, hadSpot ? spot : undefined);
  }
}

export interface MoveSubmitEffects {
  /** False once the picker has closed; nothing of its own is called after that. */
  isOpen: () => boolean;
  showError: (words: string) => void;
  setPending: (pending: boolean) => void;
  onMoved: (result: { undo: () => Promise<boolean> }) => void;
  onClose: () => void;
}

const REFUSAL_WORDS = {
  "target-gone": MOVE_TARGET_GONE,
  "into-itself": MOVE_INTO_ITSELF,
} as const;

/** What the picker's Move button does with a prepared move. */
export async function submitPreparedMove(
  plan: PreparedMove,
  effects: MoveSubmitEffects,
): Promise<void> {
  if (plan.refusal === "same-place") {
    effects.onClose();
    return;
  }
  if (plan.refusal !== null) {
    effects.showError(REFUSAL_WORDS[plan.refusal]);
    return;
  }
  effects.setPending(true);
  const moved = await plan.apply();
  if (!effects.isOpen()) return;
  effects.setPending(false);
  if (!moved) {
    effects.showError(MOVE_FAILED);
    return;
  }
  if (plan.undo !== null) effects.onMoved({ undo: plan.undo });
  effects.onClose();
}
