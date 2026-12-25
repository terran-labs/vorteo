import type { SidebarFolderPlace } from "@getpaseo/protocol/sidebar-state";
import type { ThreadRef } from "./actions";
import { folderTreeEntries, type FolderTree, type FolderViewThread } from "./rows";
import {
  parseTreeFolderEntry,
  parseTreeThreadEntry,
  treeContainerKey,
  treeFolderEntry,
  treeThreadEntry,
  type TreeFolder,
  type TreePatch,
  type TreeState,
} from "./tree-wire";

/*
 * "Fold away folders that hold one thread." Tidy replaces each such folder with its thread. It
 * removes the folder, and the forward the Host writes carries the thread up, so no thread is
 * re-filed. The plan is N + 1 patches, sent in order: for each folder, an arrangement that saves
 * the thread's position inside it, then one structural removal of them all. The Host lifts a
 * removed folder's saved entries into its parent at the folder's place, so the thread takes the
 * folder's place. The one write to a thread is its title, and only where the owner chose a new one.
 * Nothing is folded unless the owner confirms the list.
 *
 * The rule that keeps other work safe: a folder is offered, and folded, only when the list of
 * threads is known to be whole. The caller says so with `complete`: every daemon that has threads
 * is connected and its threads are loaded. While that is not true nothing is offered and nothing
 * is folded. A folder is also left alone when the stored tree shows more inside it than the one
 * drawn thread: a folder of any kind, or a saved place for another thread. And a row is folded
 * only if it is still exactly what the dialog listed.
 *
 * KNOWN-LIMITATION(tidy-races-another-device): the plan is checked against this device's copy of
 * the tree at confirmation. A second device that files something into the folder between that
 * check and the Host applying the removal is refused by the Host when it left a folder inside or
 * a saved place for a thread: the fold names what the folder is believed to hold. What the Host
 * cannot see is a thread filed there by its label or by rule alone, with no saved place; that
 * thread moves up one level with the folder's thread, and Undo puts the folder back.
 *
 * KNOWN-LIMITATION(tidy-undo-cannot-clear-title): a thread that had no title and took its
 * folder's name in a tidy keeps that name after Undo; accepted because a thread's daemon has no
 * way to clear a title (an update with a blank name is refused as nothing to update), so Undo
 * plans no write it would refuse; to close: let an update clear a title, then restore `null`.
 */

/** A folder that holds exactly one thread and nothing else. */
export interface TidyCandidate {
  folderId: string;
  folderName: string;
  thread: ThreadRef;
  threadTitle: string | null;
  /** Folder and thread share a name, so the dialog shows no naming choice for this row. */
  sameName: boolean;
}

/** Whether the list of threads is whole: every daemon that has threads is connected and loaded. */
export interface TidyScope {
  complete: boolean;
}

function threadEntryOf(thread: ThreadRef): string {
  return treeThreadEntry(thread.serverId, thread.threadId);
}

/**
 * The stored tree shows nothing in the folder but the one thread: no folder, no other saved place.
 * A folder that still holds a stale saved entry, such as an archived thread's, is skipped until
 * the entry is dropped.
 */
function holdsOnly(state: TreeState, folderId: string, thread: ThreadRef): boolean {
  for (const folder of Object.values(state.treeFolders)) {
    if (folder.parentId === folderId) return false;
  }
  const own = threadEntryOf(thread);
  for (const entry of state.treeOrder[treeFolderEntry(folderId)] ?? []) {
    if (entry !== own && parseTreeThreadEntry(entry) !== null) return false;
  }
  return true;
}

/**
 * The folders tidy may offer, and the count for its notice. Empty unless the list of threads is
 * whole (`scope.complete`), because a folder that seems to hold one thread may hold more on a
 * daemon that is not loaded.
 */
export function findTidyCandidates<T extends FolderViewThread>(
  tree: FolderTree<T>,
  state: TreeState,
  scope: TidyScope,
): TidyCandidate[] {
  if (!scope.complete) return [];
  const candidates: TidyCandidate[] = [];
  for (const node of tree.folders.values()) {
    const only = node.children.length === 1 ? node.children[0] : undefined;
    if (only?.kind !== "thread" || only.helpers.length > 0) continue;
    const thread = { serverId: only.thread.serverId, threadId: only.thread.id };
    if (!holdsOnly(state, node.folder.id, thread)) continue;
    const title = only.thread.title?.trim() || null;
    candidates.push({
      folderId: node.folder.id,
      folderName: node.folder.name,
      thread,
      threadTitle: only.thread.title,
      sameName: title === node.folder.name.trim(),
    });
  }
  return candidates.sort((left, right) => left.folderId.localeCompare(right.folderId));
}

export interface TidyChoices extends TidyScope {
  /** The rows as the dialog listed them when it opened. */
  listed: readonly TidyCandidate[];
  /** The one switch: every thread takes its folder's name, or keeps its own. */
  naming: "folder" | "thread";
  /** Names typed over, by folder id. */
  names?: Readonly<Record<string, string>>;
  /** Folders the owner unticked, which stay. */
  keep?: ReadonlySet<string>;
  at: string;
  /** The removal's identity as a structural edit, from the caller's id source. */
  editId: string;
}

/** A title to write on a thread's own daemon. */
export interface TidyTitleChange {
  thread: ThreadRef;
  title: string;
}

/** A title tidy gave a thread, and what it had before; `previous: null` means it had none. */
export interface TidyRetitle {
  previous: string | null;
  tidied: string;
}

/** Everything needed to put one folded folder back as it was. */
export interface TidyUndoFolder {
  folder: TreeFolder;
  thread: ThreadRef;
  pinned: boolean;
  collapsed: boolean;
  place: SidebarFolderPlace | null;
  /** Its directories on other machines; absent in an undo an earlier app kept. */
  placesByServer?: TreeState["folderPlacesByServer"][string];
  /**
   * The entry that followed the folder in its parent (null: it was last), or undefined for a
   * pinned folder that the parent's saved order did not hold.
   */
  before: string | null | undefined;
  /** Null when tidy did not rename the thread. */
  title: TidyRetitle | null;
}

export interface TidyUndo {
  at: string;
  folders: TidyUndoFolder[];
}

export interface TidySkipped {
  folderId: string;
  folderName: string;
  /** `incomplete`: the list of threads is not whole. `changed`: the row is not what was listed. */
  reason: "incomplete" | "changed";
}

export interface TidyPlan {
  /**
   * For the Host that keeps the sidebar, committed in this order, one commit each: one
   * arrangement per folded folder (`treeOrder["folder:<id>"] = [its thread]`; a structural patch carries one
   * tree list), then the structural removal of every folded folder last. Empty when
   * nothing is folded. A refused removal leaves the arrangements, which only save each thread's
   * position inside the folder it is filed in anyway.
   */
  patches: readonly TreePatch[];
  /** Thread titles to write, each on its own daemon. */
  titles: TidyTitleChange[];
  /** Ticked folders left alone, to name to the owner. */
  skipped: TidySkipped[];
  undo: TidyUndo;
}

function isAsListed(now: TidyCandidate | undefined, listed: TidyCandidate): now is TidyCandidate {
  return (
    now !== undefined &&
    now.thread.serverId === listed.thread.serverId &&
    now.thread.threadId === listed.thread.threadId &&
    now.threadTitle === listed.threadTitle &&
    now.folderName === listed.folderName
  );
}

function chosenTitle(candidate: TidyCandidate, choices: TidyChoices): string | null {
  const names = choices.names;
  const typed =
    names && Object.hasOwn(names, candidate.folderId) ? names[candidate.folderId]?.trim() : "";
  const wanted = typed || (choices.naming === "folder" ? candidate.folderName.trim() : "");
  if (!wanted || wanted === (candidate.threadTitle?.trim() ?? "")) return null;
  return wanted;
}

/**
 * The tidy the owner confirmed, planned against the tree as it is now. A ticked row is folded
 * only when the list of threads is whole and the row is exactly what the dialog listed: the same
 * one thread, the same two names, nothing else in the folder. Every other ticked row is skipped
 * and named, never folded and never renamed.
 */
export function planTidy<T extends FolderViewThread>(
  tree: FolderTree<T>,
  state: TreeState,
  choices: TidyChoices,
): TidyPlan {
  const current = new Map(
    findTidyCandidates(tree, state, choices).map((entry) => [entry.folderId, entry]),
  );
  const titles: TidyTitleChange[] = [];
  const skipped: TidySkipped[] = [];
  const undo: TidyUndo = { at: choices.at, folders: [] };
  const arrangements: TreePatch[] = [];
  const treeFolders: NonNullable<TreePatch["treeFolders"]> = {};
  const removeExpecting: NonNullable<TreePatch["removeExpecting"]> = {};
  const handled = new Set<string>();

  for (const listed of choices.listed) {
    if (handled.has(listed.folderId) || choices.keep?.has(listed.folderId)) continue;
    handled.add(listed.folderId);
    const now = current.get(listed.folderId);
    const folder = state.treeFolders[listed.folderId];
    if (!folder || !isAsListed(now, listed)) {
      skipped.push({
        folderId: listed.folderId,
        folderName: listed.folderName,
        reason: choices.complete ? "changed" : "incomplete",
      });
      continue;
    }
    const title = chosenTitle(now, choices);
    if (title !== null) titles.push({ thread: now.thread, title });
    const folderEntry = treeFolderEntry(folder.id);
    // The neighbour as it is drawn: the removal saves that order first. Pinned rows stand apart.
    const siblings = tree.pinned.has(folderEntry)
      ? (state.treeOrder[treeContainerKey(folder.parentId)] ?? [])
      : folderTreeEntries(tree, folder.parentId).filter((entry) => !tree.pinned.has(entry));
    const place = siblings.indexOf(folderEntry);
    undo.folders.push({
      folder,
      thread: now.thread,
      pinned: state.treePinned[folder.id] === true,
      collapsed: state.treeCollapsed[folder.id] === true,
      place: state.folderPlaces[folder.id] ?? null,
      placesByServer: state.folderPlacesByServer[folder.id],
      before: place < 0 ? undefined : (siblings[place + 1] ?? null),
      title: title === null ? null : { previous: now.threadTitle, tidied: title },
    });
    // The thread's saved position goes inside its folder, so the removal lifts it into the parent
    // at the folder's place. A thread filed by rule has no saved position until this arrangement.
    const threadEntry = threadEntryOf(now.thread);
    arrangements.push({ treeOrder: { [folderEntry]: [threadEntry] } });
    // The removal and what the folder is believed to hold. The Host drops the folder's own pin and
    // place itself, and keeps the folder untouched when it knows of anything else inside.
    treeFolders[folder.id] = null;
    removeExpecting[folder.id] = { entries: [threadEntry] };
  }

  const removal: TreePatch[] =
    undo.folders.length > 0 ? [{ editId: choices.editId, treeFolders, removeExpecting }] : [];
  return { patches: [...arrangements, ...removal], titles, skipped, undo };
}

/** Where each thread of a saved list stands: the folder above it, and how many are in between. */
function placesIn(
  entries: readonly string[] | null | undefined,
  standsAside: (entry: string) => boolean,
): Map<string, { below: string | null; at: number }> {
  const places = new Map<string, { below: string | null; at: number }>();
  let below: string | null = null;
  let at = 0;
  for (const entry of entries ?? []) {
    if (standsAside(entry)) continue;
    const folderId = parseTreeFolderEntry(entry);
    if (folderId === null) {
      places.set(entry, { below, at });
      at += 1;
    } else {
      below = folderId;
      at = 0;
    }
  }
  return places;
}

/**
 * The spots of dragged threads once the folders stand where `treeOrder` has them, each with its
 * thread. Settings' Undo has no list drawn, so a spot changes by as much as its thread's saved
 * place does. `refiled` names each folder that comes back, with its thread.
 */
function undoneSpots(input: {
  state: TreeState;
  treeOrder: NonNullable<TreePatch["treeOrder"]>;
  refiled: ReadonlyMap<string, string>;
  takesPlace: (thread: ThreadRef) => boolean;
}): TreePatch[] {
  const { state, treeOrder, refiled } = input;
  function standsAside(entry: string): boolean {
    const thread = parseTreeThreadEntry(entry);
    if (thread) return !input.takesPlace(thread);
    return state.treePinned[parseTreeFolderEntry(entry) ?? ""] === true;
  }
  const treeSpots: NonNullable<TreePatch["treeSpots"]> = {};
  const moved = new Set(refiled.values());
  for (const [container, entries] of Object.entries(treeOrder)) {
    const before = placesIn(state.treeOrder[container], standsAside);
    const after = placesIn(
      (entries ?? []).filter((entry) => !moved.has(entry)),
      standsAside,
    );
    for (const [entry, now] of after) {
      const spot = state.treeSpots[entry];
      const was = before.get(entry);
      if (!was || spot?.container !== container) continue;
      if (was.below === now.below && was.at === now.at) continue;
      const at = spot.below === was.below ? Math.max(0, spot.at + now.at - was.at) : now.at;
      treeSpots[entry] = { container, below: now.below, at };
    }
  }
  for (const [container, entry] of refiled) {
    if (Object.hasOwn(treeOrder, state.treeSpots[entry]?.container ?? ""))
      treeSpots[entry] = { container, below: null, at: 0 };
  }
  return Object.keys(treeSpots).length > 0 ? [{ treeSpots }] : [];
}

export interface TidyUndoPlan {
  /**
   * For the Host that keeps the sidebar, committed in this order, one commit each: the structural
   * restore of every folder that is gone, then one arrangement per restored folder
   * (`treeOrder["folder:<id>"] = [its thread]`), because a restored folder comes back empty and
   * a patch carries one tree list, then the spots of dragged threads that this changes. Empty when no folder needs putting back.
   */
  patches: readonly TreePatch[];
  titles: TidyTitleChange[];
}

/**
 * The parent's saved order with the folder back in it: before the entry that used to follow it,
 * so no thread above it lands below it. When that one is gone, it takes the place of its thread.
 * A folder the saved order never held, and whose thread is gone too, is left unplaced.
 */
function backInOrder(input: {
  siblings: readonly string[];
  undone: TidyUndoFolder;
  /** Every folder of this Undo by its entry: one that followed another may not be back yet. */
  returning: ReadonlyMap<string, TidyUndoFolder>;
}): string[] {
  const { siblings, undone, returning } = input;
  const folderEntry = treeFolderEntry(undone.folder.id);
  if (siblings.includes(folderEntry)) return [...siblings];
  let { before } = undone;
  while (before && !siblings.includes(before) && returning.has(before))
    before = returning.get(before)!.before;
  let index = before === null ? siblings.length : -1;
  if (before) index = siblings.indexOf(before);
  if (index < 0) index = siblings.indexOf(threadEntryOf(undone.thread));
  if (index < 0) return [...siblings];
  return [...siblings.slice(0, index), folderEntry, ...siblings.slice(index)];
}

/**
 * The titles to give back. A thread gets its old title while it still has the one tidy gave it.
 * A thread that had no title keeps the one it was given: a daemon cannot clear a title.
 */
function undoneTitles(
  undo: TidyUndo,
  currentTitle: (thread: ThreadRef) => string | null,
): TidyTitleChange[] {
  const titles: TidyTitleChange[] = [];
  for (const { thread, title } of undo.folders) {
    if (title === null || title.previous === null) continue;
    if (currentTitle(thread) === title.tidied) titles.push({ thread, title: title.previous });
  }
  return titles;
}

/**
 * Puts the folded folders back with the same ids, which ends their forwards, so each thread
 * shows in its folder again, and saves each thread's position inside its folder again. A folder whose parent is gone comes back at the top, and a folder
 * that is already there is left as it is. Titles are undone on their own, whether or not the
 * folder needed putting back: a thread's old title returns while the thread still has the title
 * tidy gave it, and a newer rename stands. A thread that had no title keeps the one it was given.
 */
export function planTidyUndo(input: {
  state: TreeState;
  undo: TidyUndo;
  currentTitle: (thread: ThreadRef) => string | null;
  /** Whether the thread is shown now and not pinned: the others take no place among the threads. */
  takesPlace: (thread: ThreadRef) => boolean;
  /** The restore's identity as a structural edit, from the caller's id source. */
  editId: string;
}): TidyUndoPlan {
  const { state, undo } = input;
  const titles = undoneTitles(undo, input.currentTitle);
  const treeFolders: NonNullable<TreePatch["treeFolders"]> = {};
  const treeOrder: NonNullable<TreePatch["treeOrder"]> = {};
  const treePinned: NonNullable<TreePatch["treePinned"]> = {};
  const treeCollapsed: NonNullable<TreePatch["treeCollapsed"]> = {};
  const folderPlaces: NonNullable<TreePatch["folderPlaces"]> = {};
  const folderPlacesByServer: NonNullable<TreePatch["folderPlacesByServer"]> = {};
  const returning = new Map(undo.folders.map((entry) => [treeFolderEntry(entry.folder.id), entry]));
  const arrangements: TreePatch[] = [];
  /** Each folder that comes back, with its thread. */
  const refiled = new Map<string, string>();

  for (const entry of undo.folders) {
    const { folder, thread } = entry;
    // Still there, or put back by someone else since: leave that folder as it is now.
    if (state.treeFolders[folder.id]) continue;
    const parentKnown =
      folder.parentId !== null &&
      (Object.hasOwn(state.treeFolders, folder.parentId) ||
        returning.has(treeFolderEntry(folder.parentId)));
    const parentId = parentKnown ? folder.parentId : null;
    treeFolders[folder.id] = { ...folder, parentId };
    const threadEntry = threadEntryOf(thread);
    const parentKey = treeContainerKey(parentId);
    // The parent's list is only a position hint for the restored folder; the Host places it.
    const siblings = treeOrder[parentKey] ?? state.treeOrder[parentKey];
    if (siblings) treeOrder[parentKey] = backInOrder({ siblings, undone: entry, returning });
    if (entry.pinned) treePinned[folder.id] = true;
    if (entry.collapsed) treeCollapsed[folder.id] = true;
    if (entry.place) folderPlaces[folder.id] = entry.place;
    if (entry.placesByServer) folderPlacesByServer[folder.id] = entry.placesByServer;
    // The restore brings the folder back empty; this puts its thread's saved position inside it.
    const container = treeFolderEntry(folder.id);
    arrangements.push({ treeOrder: { [container]: [threadEntry] } });
    refiled.set(container, threadEntry);
  }

  if (Object.keys(treeFolders).length === 0) return { patches: [], titles };
  // Naming the ids is what lets a removed folder come back; the Host applies each record only
  // while its folder is gone, so sending the undo again cannot overwrite a newer rename.
  const patch: TreePatch = {
    editId: input.editId,
    treeFolders,
    restoreFolders: Object.keys(treeFolders),
  };
  if (Object.keys(treeOrder).length > 0) patch.treeOrder = treeOrder;
  if (Object.keys(treePinned).length > 0) patch.treePinned = treePinned;
  if (Object.keys(treeCollapsed).length > 0) patch.treeCollapsed = treeCollapsed;
  if (Object.keys(folderPlaces).length > 0) patch.folderPlaces = folderPlaces;
  if (Object.keys(folderPlacesByServer).length > 0)
    patch.folderPlacesByServer = folderPlacesByServer;
  const spots = undoneSpots({ state, treeOrder, refiled, takesPlace: input.takesPlace });
  return { patches: [patch, ...arrangements, ...spots], titles };
}
