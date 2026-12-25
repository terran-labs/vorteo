import { create } from "zustand";
import { shallow } from "zustand/shallow";
import type { FolderViewThreadKey } from "@/folders-view/model/rows";

/** The thread on screen, as the list was last asked to show it. */
interface ShownThread {
  key: FolderViewThreadKey;
  /** The "Open" or "Next" that asked for it, or null. */
  requestId: number | null;
  /** The folders above it, outermost first. */
  folders: readonly string[];
}

/** A row the list still has to bring into view: a thread's, or the folder of a tapped Space. */
export interface RowToShow {
  key: string;
  /** Where the row was before folders opened and closed, so it can stay there; null if unseen. */
  top: number | null;
}

/**
 * What the folder list does for the thread on screen. It outlives the list, which is drawn again
 * when the sidebar collapses, the drawer reopens or the layout changes, and none of it is stored:
 * a folder opened only because its thread opened folds again when the owner leaves.
 */
export interface RevealState {
  shown: ShownThread | null;
  /** Folders drawn open while the thread is on screen, whatever is stored for them. */
  heldOpen: readonly string[];
  /** Threads whose folder the owner folded while reading them: it stays folded on a return. */
  foldedByHand: ReadonlySet<FolderViewThreadKey>;
  /** Threads whose starters were unfolded for them once: one folded since stays folded on a return. */
  startersUnfolded: ReadonlySet<FolderViewThreadKey>;
  toShow: RowToShow | null;
  /**
   * The thread that was already open when the app started, as after a reload. Undefined until that
   * is known, and null once another thread, or this one again, was opened.
   */
  openAtStart: FolderViewThreadKey | null | undefined;
}

const NOTHING_HELD: readonly string[] = [];

export const NOTHING_SHOWN: RevealState = {
  shown: null,
  heldOpen: NOTHING_HELD,
  foldedByHand: new Set(),
  startersUnfolded: new Set(),
  toShow: null,
  openAtStart: undefined,
};

/** Notes the thread open when the app starts, and forgets it when another one opens. */
export function noteOpenAtStart(state: RevealState, open: FolderViewThreadKey | null): RevealState {
  const { openAtStart } = state;
  if (openAtStart === null || openAtStart === open) return state;
  return { ...state, openAtStart: openAtStart === undefined ? open : null };
}

/**
 * What opening a thread does: the folders above it are held open and its row is to be shown. The
 * same thread changes nothing again until something asks for it by name, as "Open" and "Next" do.
 */
export function openThread(
  state: RevealState,
  input: ShownThread & Pick<RowToShow, "top">,
): RevealState {
  const { key, requestId, folders, top } = input;
  const asked = requestId !== null && requestId !== state.shown?.requestId;
  if (state.shown?.key === key && !asked) return state;
  const foldedByHand = new Set(state.foldedByHand);
  const startersUnfolded = new Set(state.startersUnfolded);
  if (asked) {
    foldedByHand.delete(key);
    startersUnfolded.delete(key);
  }
  const keepFolded = foldedByHand.has(key);
  const held = keepFolded ? NOTHING_HELD : folders;
  return {
    shown: { key, requestId, folders },
    // The same folders keep their list, so a move between two threads of a folder redraws nothing.
    heldOpen: shallow(held, state.heldOpen) ? state.heldOpen : held,
    foldedByHand,
    startersUnfolded,
    toShow: keepFolded ? null : { key, top },
    openAtStart: null,
  };
}

/** What folding or opening a folder by hand does: the owner's choice wins over the open thread's. */
export function foldByHand(
  state: RevealState,
  { folderId, collapsed }: { folderId: string; collapsed: boolean },
): RevealState {
  const { shown } = state;
  if (!shown?.folders.includes(folderId)) return state;
  const foldedByHand = new Set(state.foldedByHand);
  if (collapsed) foldedByHand.add(shown.key);
  else foldedByHand.delete(shown.key);
  return {
    ...state,
    heldOpen: collapsed ? state.heldOpen.filter((id) => id !== folderId) : state.heldOpen,
    foldedByHand,
    toShow: null,
  };
}

/**
 * What a tap on a Space's name does before its thread opens. It asks for that thread, so a thread
 * below it shows even when its folder was folded by hand. The thread of a Space that is left stops
 * holding its folders open, also when the entered Space has no thread. The tapped row keeps its
 * place while the others fold.
 */
export function enterSpaceByName(
  state: RevealState,
  input: {
    leaving: boolean;
    isBelow: (key: FolderViewThreadKey) => boolean;
    row: RowToShow;
  },
): RevealState {
  const { leaving, isBelow, row } = input;
  const foldedByHand = new Set([...state.foldedByHand].filter((key) => !isBelow(key)));
  const entered = { ...state, foldedByHand, toShow: row, openAtStart: null };
  if (leaving) return { ...entered, shown: null, heldOpen: NOTHING_HELD };
  const { shown } = state;
  return { ...entered, heldOpen: shown && isBelow(shown.key) ? shown.folders : state.heldOpen };
}

/** The list is on screen again, as when the phone's drawer opens: the open thread's row is due. */
export function showAgain(state: RevealState): RevealState {
  const { shown, foldedByHand } = state;
  if (shown === null || foldedByHand.has(shown.key)) return state;
  return { ...state, toShow: { key: shown.key, top: null } };
}

export const useThreadReveal = create<RevealState>(() => NOTHING_SHOWN);

/** The folded folder that holds the open thread. Apart from the rest, as each folder row reads it. */
export const useFoldedFolderAround = create<{ folderId: string | null }>(() => ({
  folderId: null,
}));

export function useHoldsOpenThread(folderId: string): boolean {
  return useFoldedFolderAround((state) => state.folderId === folderId);
}

/** The Space's or other folder the open thread stands in, while no folder around it is folded. */
export const useOpenFolder = create<{ unfolded: string | null }>(() => ({ unfolded: null }));

/** Whether this folder's name stands out: the open thread is in it, shown or folded away. */
export function useNamesOpenFolder(folderId: string): boolean {
  const unfolded = useOpenFolder((state) => state.unfolded === folderId);
  return useHoldsOpenThread(folderId) || unfolded;
}
