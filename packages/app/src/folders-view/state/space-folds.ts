import { z } from "zod";
import { create } from "zustand";
import { persist } from "zustand/middleware";
import { shallow } from "zustand/shallow";
import type { TreeState } from "@/folders-view/model/tree-wire";
import AsyncStorage from "@/storage/app-storage";
import { createValidatedPersistStorage } from "@/storage/validated-persist-storage";

const StoredSpaceFoldsSchema = z.object({
  /** By folder id, true for folded: how entering a Space left the Spaces' folders here. */
  folds: z.record(z.string(), z.boolean()),
});
type StoredSpaceFolds = z.infer<typeof StoredSpaceFoldsSchema>;

/**
 * The folds that entering a Space makes. They are laid over the saved ones and stay on this device,
 * so a tap on the phone never rearranges the desktop. A fold made with the arrow is saved on the
 * Host and takes its folder out of here.
 */
export interface SpaceFolds extends StoredSpaceFolds {
  /** The folder of the Space last entered in this run of the app. */
  entered: string | null;
  /**
   * The folders above that Space, drawn open whatever is stored for them, so the open Space shows
   * also when it has no thread on screen. Folding one by hand takes it out.
   */
  heldOpen: readonly string[];
}

const NOTHING_HELD: readonly string[] = [];

export const NO_SPACE_FOLDS: SpaceFolds = { folds: {}, entered: null, heldOpen: NOTHING_HELD };

export const useSpaceFolds = create<SpaceFolds>()(
  persist<SpaceFolds, [], [], StoredSpaceFolds>(() => NO_SPACE_FOLDS, {
    name: "folder-sidebar-space-folds",
    storage: createValidatedPersistStorage(AsyncStorage, StoredSpaceFoldsSchema),
    version: 1,
    partialize: ({ folds }) => ({ folds }),
  }),
);

interface EnteredSpace {
  /** The entered Space's own folder. */
  folderId: string;
  /** Its name was tapped, which also opens its folder. */
  tapped: boolean;
  /** The owner folded a folder around its open thread by hand: those above it are left alone. */
  foldedByHand: boolean;
  /** The folders as drawn, and each one's parent. */
  folders: ReadonlyMap<string, { pinned: boolean }>;
  parents: ReadonlyMap<string, string | null>;
  /** The folders that belong to a Space. */
  spaceFolderIds: ReadonlySet<string>;
}

/**
 * Entering a Space folds every other Space's folder, except pinned ones, and holds those above it
 * open. The first Space seen after a start folds nothing, so a reload leaves the list as it was.
 */
export function enterSpace(state: SpaceFolds, entered: EnteredSpace): SpaceFolds {
  const { folderId, tapped, foldedByHand, folders, parents, spaceFolderIds } = entered;
  if (!tapped && state.entered === folderId) return state;
  const above: string[] = [];
  for (let id = parents.get(folderId) ?? null; id !== null; id = parents.get(id) ?? null) {
    above.push(id);
  }
  const held = foldedByHand ? NOTHING_HELD : above;
  // The same folders keep their list, so a move between two Spaces of a folder redraws nothing.
  const heldOpen = shallow(held, state.heldOpen) ? state.heldOpen : held;
  if (!tapped && state.entered === null) return { ...state, entered: folderId, heldOpen };
  const left = new Set([folderId, ...above]);
  const folds: Record<string, boolean> = {};
  for (const [id, { pinned }] of folders) {
    const before = state.folds[id];
    // A Space whose host is away is not listed; that it has a fold here still tells it is one.
    if (before === undefined && !spaceFolderIds.has(id)) continue;
    if (!pinned && !left.has(id)) folds[id] = true;
    else if (before !== undefined) folds[id] = before;
  }
  if (tapped) folds[folderId] = false;
  return { folds: shallow(folds, state.folds) ? state.folds : folds, entered: folderId, heldOpen };
}

/** The saved fold counts again for a folder, as when its arrow was pressed. */
export function forgetSpaceFold(state: SpaceFolds, folderId: string): SpaceFolds {
  const held = state.heldOpen.includes(folderId);
  if (state.folds[folderId] === undefined && !held) return state;
  const { [folderId]: _forgotten, ...folds } = state.folds;
  const heldOpen = held ? state.heldOpen.filter((id) => id !== folderId) : state.heldOpen;
  return { ...state, folds, heldOpen };
}

/** The tree as this device draws it. The same object when it draws every fold as saved. */
export function withSpaceFolds(tree: TreeState, folds: SpaceFolds["folds"]): TreeState {
  const changed = Object.entries(folds).filter(
    ([id, folded]) => (tree.treeCollapsed[id] === true) !== folded,
  );
  if (changed.length === 0) return tree;
  return {
    ...tree,
    treeCollapsed: { ...tree.treeCollapsed, ...Object.fromEntries(changed) },
  };
}
