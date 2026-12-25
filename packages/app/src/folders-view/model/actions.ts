import {
  SIDEBAR_ORDER_LIMIT,
  SidebarFolderPlaceSchema,
  type SidebarFolderPlace,
} from "@getpaseo/protocol/sidebar-state";
import {
  drawnFolderParents,
  parseTreeFolderEntry,
  treeContainerKey,
  treeFolderEntry,
  treeThreadEntry,
  type ThreadRef,
  type ThreadSpot,
  type TreeFolder,
  type TreePatch,
  type TreeState,
} from "./tree-wire";
import { folderPlaceChanges, folderPlacesOf } from "./folder-places";
import {
  entryAtSpot,
  firstSortedThread,
  spotsAfterDrop,
  spotsAfterFolderEdit,
  withPinnedAmongThreads,
  type ContainerEntries,
} from "./thread-spots";

/*
 * What the owner can do to the folder sidebar, as typed actions for the list and the dialogs.
 * Every action is the owner's own: none is offered to an agent as a tool. Each one is a patch
 * built here, so the list and the dialogs never write a tree record themselves.
 */

export type { ThreadRef };

/** Where an entry lands in its container: before a sibling entry, or `null` for the end. */
export type EntryPosition = { before: string | null } | "first";

export interface NewFolderInput {
  /** The folder to make it in; null is the top level. */
  parentId: string | null;
  name: string;
}

/** The saved spots right before and right after one edit was saved, with nothing else in between. */
export interface SpotsSaved {
  before: TreeState["treeSpots"];
  after: TreeState["treeSpots"];
}

export interface MoveFolderInput {
  folderId: string;
  targetFolderId: string | null;
  position?: EntryPosition;
  onSaved?: (spots: SpotsSaved) => void;
}

export interface MoveThreadInput {
  thread: ThreadRef;
  targetFolderId: string | null;
  /** With a place the thread keeps that spot; without one it sorts with the others. */
  position?: EntryPosition;
  /** Instead of a place: the spot the thread had in that folder before, which Undo gives back. */
  spot?: ThreadSpot;
  /**
   * Nobody chose the place itself: the thread was dropped on a folder's row, or is a subagent that
   * goes along with its starter. The place is saved, and the thread sorts with the others.
   */
  sorts?: true;
  /**
   * The owner named the folder (the move picker, a menu item) and did not drag a row. A named
   * choice is written on the thread even when the thread already shows there by rule, so it
   * stays put when folders change later. A drag inside one folder only reorders.
   */
  chosen?: boolean;
  /** Not called for a move that saves no place. */
  onSaved?: (spots: SpotsSaved) => void;
}

export interface FolderPinInput {
  folderId: string;
  pinned: boolean;
}

export interface FolderCollapseInput {
  folderId: string;
  collapsed: boolean;
}

export interface FolderSidebarActions {
  /**
   * Makes a folder at the top of its parent and returns its id. Null when nothing is made: the
   * name is blank or longer than a folder name may be, or the parent is not a folder that is
   * drawn.
   */
  newFolder: (input: NewFolderInput) => string | null;
  /** False when nothing changes: the folder is unknown, or the name is blank, too long or the same. */
  renameFolder: (folderId: string, name: string) => boolean;
  /**
   * Takes the folder away as a name. What it held moves up one level; nothing is archived. True
   * means the removal was sent. The Host keeps a folder that holds something this device did not
   * know of, so the folder is gone only once the list no longer draws it.
   */
  removeFolder: (folderId: string) => boolean;
  /** Tidy's one structural removal of several folders, saved as `removeFolder` saves one. */
  removeFolders: (removal: TreePatch) => boolean;
  /** Re-files a folder with everything inside. False when it would land inside itself. */
  moveFolder: (input: MoveFolderInput) => boolean;
  /**
   * Re-files a thread, or reorders it inside its folder. Nothing on disk changes.
   *
   * Returns null when nothing is done: the target is not a folder that is drawn, or the label
   * write was refused before it was sent. Otherwise a promise for the whole move. It resolves
   * once the thread's own daemon has stored the folder label and the order entry is committed;
   * it rejects with the daemon's error, and then no order entry is written, so a failed move
   * leaves the sidebar as it was and the caller can say so.
   */
  moveThread: (input: MoveThreadInput) => Promise<void> | null;
  /** Lets a dragged thread sort again, among the threads it stands with now. False: it had no spot. */
  sortThread: (thread: ThreadRef) => boolean;
  setFolderPinned: (input: FolderPinInput) => boolean;
  setFolderCollapsed: (input: FolderCollapseInput) => boolean;
  /**
   * A folder's preferred place for new threads; null clears it. It moves and limits nothing.
   * False when nothing is stored: the folder is unknown, or the place is not one the protocol
   * accepts (a blank daemon id, or a path that is blank, too long or holds a NUL).
   */
  setFolderPlace: (folderId: string, place: SidebarFolderPlace | null) => boolean;
  /**
   * Sets or clears a folder's directory on each machine named, in one edit. Only for a Host that
   * stores one for each machine.
   */
  setFolderPlaces: (folderId: string, changes: Record<string, string | null>) => boolean;
}

/** What the actions need from the app. The hooks that supply it live with the stores. */
export interface FolderSidebarPorts {
  tree: () => TreeState;
  /** One container's entries as drawn (`folderTreeEntries`), which a move rewrites. */
  entries: (folderId: string | null) => readonly string[];
  /** Pinned entries, threads and folders; they are drawn first and take no spot. */
  pinned: () => ReadonlySet<string>;
  /** Whether the Host that keeps the sidebar stores the spots of dragged threads. */
  keepsSpots: () => boolean;
  /** Whether the list drawn now sorts its threads (`FolderTree.sorted`). */
  sorts: () => boolean;
  /** The folder a thread is drawn in now; null is the top. */
  folderOfThread: (thread: ThreadRef) => string | null;
  /**
   * The thread's own folder label as stored, untrimmed of meaning: null when it has none (it is
   * filed by rule), an empty string when the owner put it at the top.
   */
  labelOfThread: (thread: ThreadRef) => string | null;
  /** Applies a tree patch on the device and queues it for the Host that keeps the sidebar. */
  commit: (patch: TreePatch) => void;
  /**
   * Writes the thread's folder label on the thread's own daemon; `null` is the top. Returns null
   * when nothing is written (filing is off, or the folder is not one a thread can go in), and
   * otherwise a promise that rejects when the daemon refuses or cannot be reached.
   */
  fileThread: (thread: ThreadRef, folderId: string | null) => Promise<void> | null;
  /** A fresh id: a new folder's, and each structural edit's `editId`. */
  newId: () => string;
  now: () => string;
}

/** The protocol's limits, checked here so an edit the Host would refuse is never written. */
const FOLDER_NAME_MAX_LENGTH = 200;

function isFolderName(name: string): boolean {
  return name.length > 0 && name.length <= FOLDER_NAME_MAX_LENGTH;
}

function placeEntry(
  entries: readonly string[],
  entry: string,
  position: EntryPosition = "first",
): string[] {
  // Dropped before itself: the row stays where it is.
  if (position !== "first" && position.before === entry) return [...entries];
  const rest = entries.filter((existing) => existing !== entry);
  if (position === "first") return [entry, ...rest];
  const index = position.before === null ? -1 : rest.indexOf(position.before);
  return index < 0 ? [...rest, entry] : [...rest.slice(0, index), entry, ...rest.slice(index)];
}

/**
 * A container's saved order with the drawn entries as `drawn` has them. The drawn list is not the
 * whole container: threads on a daemon that is not loaded are saved but not drawn. Each such entry
 * keeps its place, straight after the drawn entry it followed, or before the first one, so a move
 * made while a daemon sleeps does not cost that daemon's threads their positions. The entry that
 * is `moving` takes none of them along.
 */
function withUndrawnEntries(
  saved: readonly string[],
  drawn: readonly string[],
  moving?: string,
): string[] {
  const shown = new Set(drawn);
  const leading: string[] = [];
  let next: string | null = null;
  const following = new Map<string, string[]>();
  let anchor: string | null = null;
  for (const entry of new Set(saved)) {
    if (shown.has(entry)) {
      if (entry === moving) continue;
      anchor = entry;
      next ??= entry;
      continue;
    }
    if (anchor === null) leading.push(entry);
    else {
      const after = following.get(anchor) ?? [];
      after.push(entry);
      following.set(anchor, after);
    }
  }
  const order = next === null ? [...leading] : [];
  for (const entry of drawn) {
    if (entry === next) order.push(...leading);
    order.push(entry, ...(following.get(entry) ?? []));
  }
  return order;
}

/**
 * The arrangement that saves a container as it is drawn, or null when it is saved so already. A
 * structural edit reads its list only as a hint beside entries that are saved, so where threads
 * are sorted the drawn order goes first and the folder then lands where the owner put it.
 */
function drawnOrderPatch(
  tree: TreeState,
  folderId: string | null,
  drawn: readonly string[],
  pinned: ReadonlySet<string>,
): TreePatch | null {
  const container = treeContainerKey(folderId);
  const saved = tree.treeOrder[container] ?? [];
  const entries = withPinnedAmongThreads({
    container,
    entries: drawn,
    pinned,
    spots: tree.treeSpots,
  });
  const order = withUndrawnEntries(saved, entries);
  const same = order.length === saved.length && order.every((entry, at) => entry === saved[at]);
  return same || order.length > SIDEBAR_ORDER_LIMIT ? null : { treeOrder: { [container]: order } };
}

/**
 * The destination's saved order with `entry` placed in it, as an arrangement: the Host takes the
 * entry out of any other list itself, so the source's list is never sent. A target already at the
 * protocol's limit keeps its order: the entry is then simply unplaced there, which draws it above
 * the saved order.
 */
function arrangedOrder(input: {
  tree: TreeState;
  entry: string;
  to: string | null;
  targetEntries: readonly string[];
  position: EntryPosition | undefined;
  /** The pinned entries, where the list sorts its threads around spots; null where it does not. */
  pinnedAmong: ReadonlySet<string> | null;
}): NonNullable<TreePatch["treeOrder"]> {
  const targetKey = treeContainerKey(input.to);
  const placed = placeEntry(input.targetEntries, input.entry, input.position);
  const target = withUndrawnEntries(
    input.tree.treeOrder[targetKey] ?? [],
    input.pinnedAmong === null
      ? placed
      : withPinnedAmongThreads({
          container: targetKey,
          entries: placed,
          pinned: input.pinnedAmong,
          spots: input.tree.treeSpots,
        }),
    input.entry,
  );
  return target.length <= SIDEBAR_ORDER_LIMIT ? { [targetKey]: target } : {};
}

/**
 * A structural create: the whole record, its `editId`, and its parent's list as a position hint.
 * Null when the folder cannot be made: its name is not valid, or its id is already taken.
 */
export function newFolderPatch(input: {
  tree: TreeState;
  folder: TreeFolder;
  siblingEntries: readonly string[];
  editId: string;
  pinnedAmong?: ReadonlySet<string> | null;
}): TreePatch | null {
  const { tree, folder } = input;
  if (!isFolderName(folder.name)) return null;
  // An id that is a folder, or the forward of a removed one, is never reused.
  if (Object.hasOwn(tree.treeFolders, folder.id) || Object.hasOwn(tree.folderForward, folder.id))
    return null;
  const treeOrder = arrangedOrder({
    tree,
    entry: treeFolderEntry(folder.id),
    to: folder.parentId,
    targetEntries: input.siblingEntries,
    position: "first",
    pinnedAmong: input.pinnedAmong ?? null,
  });
  return { editId: input.editId, treeFolders: { [folder.id]: folder }, treeOrder };
}

/**
 * A rename sets the name alone. The Host ignores it for a folder that no longer exists, so a
 * rename that arrives late never brings a removed folder back or undoes a newer move.
 */
export function renameFolderPatch(
  tree: TreeState,
  folderId: string,
  name: string,
): TreePatch | null {
  const folder = tree.treeFolders[folderId];
  const trimmed = name.trim();
  if (!folder || !isFolderName(trimmed) || trimmed === folder.name) return null;
  return { treeFolderEdits: { [folderId]: { name: trimmed } } };
}

/**
 * Removing a folder says what the folder is believed to hold: every entry this device draws or
 * has saved in it, and every folder it knows inside. The Host moves the contents up, writes the
 * forward and drops the folder's records, but only when the folder holds nothing else; a folder
 * another device has filed into since stays as it is, and the caller sees it is still there.
 */
export function removeFolderPatch(input: {
  tree: TreeState;
  folderId: string;
  drawnEntries: readonly string[];
  editId: string;
}): TreePatch | null {
  const { tree, folderId, drawnEntries } = input;
  if (!tree.treeFolders[folderId]) return null;
  const entries = new Set([...drawnEntries, ...(tree.treeOrder[treeFolderEntry(folderId)] ?? [])]);
  for (const folder of Object.values(tree.treeFolders)) {
    if (folder.parentId === folderId) entries.add(treeFolderEntry(folder.id));
  }
  return {
    editId: input.editId,
    treeFolders: { [folderId]: null },
    removeExpecting: { [folderId]: { entries: [...entries].slice(0, SIDEBAR_ORDER_LIMIT) } },
  };
}

/**
 * A folder that changes parent is a structural move: its `parentId` alone, its `editId`, and the
 * destination's list as a position hint. A folder that stays in its parent is only arranged.
 */
export function moveFolderPatch(input: {
  tree: TreeState;
  folderId: string;
  targetFolderId: string | null;
  targetEntries: readonly string[];
  position?: EntryPosition;
  editId: string;
  pinnedAmong?: ReadonlySet<string> | null;
}): TreePatch | null {
  const { tree, folderId, targetFolderId } = input;
  const parents = drawnFolderParents(tree);
  const folder = tree.treeFolders[folderId];
  if (!folder || !parents.has(folderId)) return null;
  if (targetFolderId !== null) {
    // Only a folder that is drawn is a destination: not one that is archived or unknown.
    if (!parents.has(targetFolderId) || targetFolderId === folderId) return null;
    // A folder never lands inside itself; the Host would cut the loop, so do not offer it.
    let above = parents.get(targetFolderId) ?? null;
    while (above !== null) {
      if (above === folderId) return null;
      above = parents.get(above) ?? null;
    }
  }
  const treeOrder = arrangedOrder({
    tree,
    entry: treeFolderEntry(folderId),
    to: targetFolderId,
    targetEntries: input.targetEntries,
    position: input.position,
    pinnedAmong: input.pinnedAmong ?? null,
  });
  if (folder.parentId === targetFolderId) return { treeOrder };
  // The parent alone, so a move that arrives late never undoes a newer rename.
  return {
    editId: input.editId,
    treeFolderEdits: { [folderId]: { parentId: targetFolderId } },
    treeOrder,
  };
}

export interface ThreadMove {
  /** False when no label is written: the move only changes the thread's position. */
  refile: boolean;
  /** The arrangement of the destination's list, for the Host that keeps the sidebar. */
  patch: TreePatch;
}

function unpinnedWithout(
  drawn: readonly string[],
  pinned: ReadonlySet<string>,
  entry: string,
): string[] {
  return drawn.filter((existing) => existing !== entry && !pinned.has(existing));
}

function besideThread(entry: string | undefined): EntryPosition {
  return entry === undefined ? "first" : { before: entry };
}

/**
 * What a move does to the saved spots: a thread put somewhere takes that spot, and one moved
 * without a place gives up the spot it had, so it sorts with the others.
 */
function movedSpots(input: {
  tree: TreeState;
  entry: string;
  container: string;
  drawn: readonly string[];
  pinned: ReadonlySet<string>;
  position: EntryPosition | undefined;
  /** The position a returning thread had; undefined for one that was dropped. */
  at: number | undefined;
}): Pick<TreePatch, "treeSpots"> {
  const { tree, entry, container, drawn, pinned, position, at } = input;
  const stored = tree.treeSpots[entry];
  if (position === undefined || pinned.has(entry)) {
    // A pinned thread takes no spot, and keeps the one it had here for when it is unpinned.
    const waits = pinned.has(entry) && stored?.container === container;
    return stored && !waits ? { treeSpots: { [entry]: null } } : {};
  }
  const before = drawn.filter((existing) => !pinned.has(existing));
  const entries = placeEntry(drawn, entry, position).filter((existing) => !pinned.has(existing));
  return {
    treeSpots: spotsAfterDrop({ container, entry, before, entries, at, spots: tree.treeSpots }),
  };
}

/**
 * A list as it was when the owner let a thread go in it, without what left it since and with what
 * came. The thread itself may be drawn in it by now, sorted in; the line showed between the others.
 */
function asDropped(
  dropped: readonly string[],
  now: readonly string[],
  thread: string,
): readonly string[] {
  const here = new Set(now);
  const known = new Set(dropped);
  const list = dropped.filter((entry) => here.has(entry));
  for (const [index, entry] of now.filter((existing) => existing !== thread).entries())
    if (!known.has(entry)) list.splice(index, 0, entry);
  return list;
}

export function moveThreadPatch(input: {
  tree: TreeState;
  thread: ThreadRef;
  /** The folder the thread is drawn in, and its own label as stored (null: none). */
  fromFolderId: string | null;
  label: string | null;
  targetFolderId: string | null;
  targetEntries: readonly string[];
  position?: EntryPosition;
  spot?: ThreadSpot;
  sorts?: true;
  /** Pinned entries, folders and threads; they are drawn first and take no spot. */
  pinned: ReadonlySet<string>;
  keepsSpots: boolean;
  /** The list sorts its threads. */
  sorted: boolean;
  /** The owner named the folder, so the choice is written even if the thread already shows there. */
  chosen?: boolean;
}): ThreadMove | null {
  const { tree, targetFolderId } = input;
  if (targetFolderId !== null && !drawnFolderParents(tree).has(targetFolderId)) return null;
  // The top is stored as an empty label, which is an answer and not "file by rule".
  const alreadySaid = input.label !== null && input.label.trim() === (targetFolderId ?? "");
  const moves = input.fromFolderId !== targetFolderId;
  const entry = treeThreadEntry(input.thread.serverId, input.thread.threadId);
  const { pinned, targetEntries: drawn, spot } = input;
  const container = treeContainerKey(targetFolderId);
  const others = unpinnedWithout(drawn, pinned, entry);
  const place = spot ? { before: entryAtSpot(others, spot) } : input.position;
  const sorts = input.sorts || place === undefined;
  // Saved among the threads that sort, so it opens no gap for one of them anywhere else.
  const joined =
    sorts && input.sorted
      ? firstSortedThread({ container, entries: others, spots: tree.treeSpots })
      : undefined;
  const treeOrder = arrangedOrder({
    tree,
    entry,
    to: targetFolderId,
    targetEntries: drawn,
    position: sorts && input.sorted ? besideThread(joined) : place,
    pinnedAmong: input.sorted ? pinned : null,
  });
  // A list at the protocol's limit takes no new entry, and a spot is nothing without its entry.
  const listed = Object.keys(treeOrder).length > 0;
  const spots = input.keepsSpots
    ? movedSpots({
        tree,
        entry,
        container,
        drawn,
        pinned,
        position: sorts || !listed ? undefined : place,
        at: spot?.at,
      })
    : {};
  return {
    refile: !alreadySaid && (moves || input.chosen === true),
    patch: { treeOrder, ...spots },
  };
}

function flagChange(input: {
  tree: TreeState;
  key: "treePinned" | "treeCollapsed";
  folderId: string;
  on: boolean;
}): Record<string, boolean | null> | null {
  const { tree, folderId, on } = input;
  if (!tree.treeFolders[folderId] || (tree[input.key][folderId] === true) === on) return null;
  return { [folderId]: on ? true : null };
}

export function setFolderPinnedPatch(tree: TreeState, input: FolderPinInput): TreePatch | null {
  const treePinned = flagChange({
    tree,
    key: "treePinned",
    folderId: input.folderId,
    on: input.pinned,
  });
  return treePinned ? { treePinned } : null;
}

export function setFolderCollapsedPatch(
  tree: TreeState,
  input: FolderCollapseInput,
): TreePatch | null {
  const treeCollapsed = flagChange({
    tree,
    key: "treeCollapsed",
    folderId: input.folderId,
    on: input.collapsed,
  });
  return treeCollapsed ? { treeCollapsed } : null;
}

/**
 * Sets collapsed state across every listed folder in a single patch. Returns null when every
 * listed folder is already in the requested state (or missing from the tree).
 */
export function setAllFoldersCollapsedPatch(
  tree: TreeState,
  folderIds: readonly string[],
  collapsed: boolean,
): TreePatch | null {
  const treeCollapsed: Record<string, boolean | null> = {};
  let changed = false;
  for (const folderId of folderIds) {
    if (!tree.treeFolders[folderId]) continue;
    if ((tree.treeCollapsed[folderId] === true) === collapsed) continue;
    treeCollapsed[folderId] = collapsed ? true : null;
    changed = true;
  }
  return changed ? { treeCollapsed } : null;
}

/**
 * The one setter for a folder's preferred place. Null when nothing is stored: the folder is not
 * in the tree, there is no place to clear, or the place is not one the protocol's schema accepts.
 * A daemon id or a path made only of spaces, or a path holding a NUL, names no directory.
 */
export function setFolderPlacePatch(
  tree: TreeState,
  folderId: string,
  place: SidebarFolderPlace | null,
): TreePatch | null {
  if (!tree.treeFolders[folderId]) return null;
  if (place === null) {
    const all = folderPlacesOf(tree, folderId).map(({ serverId }) => [serverId, null] as const);
    return folderPlaceChanges(tree, folderId, Object.fromEntries(all));
  }
  return isStorablePlace(place) ? { folderPlaces: { [folderId]: place } } : null;
}

function isStorablePlace(place: SidebarFolderPlace): boolean {
  if (!SidebarFolderPlaceSchema.safeParse(place).success) return false;
  const { serverId, path } = place;
  return serverId.trim() !== "" && path.trim() !== "" && !path.includes("\0");
}

/** `setFolderPlacePatch` for several machines at once; one bad place refuses the whole edit. */
export function setFolderPlacesPatch(
  tree: TreeState,
  folderId: string,
  changes: Readonly<Record<string, string | null>>,
): TreePatch | null {
  if (!tree.treeFolders[folderId]) return null;
  for (const [serverId, path] of Object.entries(changes))
    if (path !== null && !isStorablePlace({ serverId, path })) return null;
  return folderPlaceChanges(tree, folderId, changes);
}

/** Saved lists by container; a patch may empty one with null. */
type SavedLists = NonNullable<TreePatch["treeOrder"]>;

/** The actions over a set of ports. Each says whether it changed anything. */
export function createFolderSidebarActions(ports: FolderSidebarPorts): FolderSidebarActions {
  function commit(patch: TreePatch | null): boolean {
    if (patch) ports.commit(patch);
    return patch !== null;
  }
  /** A move waits for the Host before or after it is saved; what others save then is not part of it. */
  function saveMove<R>(onSaved: MoveThreadInput["onSaved"], save: () => R): R {
    const before = ports.tree().treeSpots;
    const result = save();
    onSaved?.({ before, after: ports.tree().treeSpots });
    return result;
  }
  function pinnedAmong(): ReadonlySet<string> | null {
    return ports.sorts() ? ports.pinned() : null;
  }
  /**
   * The one way every folder edit is saved: making, moving, removing, and Tidy's removals. The
   * order drawn now is saved first in every container the edit touches, so the Host edits what the
   * owner sees and no thread changes places with one, or with a folder, it was not part of. Then
   * comes the edit, then the spots it changes, which a structural edit cannot carry itself.
   */
  function commitFolderEdit(
    touched: readonly (string | null)[],
    plan: () => TreePatch | null,
  ): boolean {
    const first = plan();
    if (first === null) return false;
    const tree = ports.tree();
    const sorts = ports.sorts();
    let before: SavedLists = tree.treeOrder;
    const shown = new Set<string>();
    for (const folderId of new Set(touched)) {
      const drawn = ports.entries(folderId);
      for (const entry of drawn) shown.add(entry);
      // Without sorting, a thread that has no saved place stays above the saved order by itself;
      // only what a removed folder holds then needs its places saved, to move up in order.
      const goes = folderId !== null && first.treeFolders?.[folderId] === null;
      const order =
        sorts || goes
          ? drawnOrderPatch(ports.tree(), folderId, drawn, pinnedAmong() ?? new Set())
          : null;
      if (order === null) continue;
      // Saving a thread where it shows takes it out of the list that named it before.
      if (first.editId !== undefined) ports.commit(order);
      before = { ...ports.tree().treeOrder, ...order.treeOrder };
    }
    // Planned again over the order that is saved by now.
    const patch = plan();
    if (patch === null) return false;
    function spots(after: SavedLists): TreePatch | null {
      if (!ports.keepsSpots()) return null;
      const pinned = ports.pinned();
      function lists(order: SavedLists): ContainerEntries {
        return new Map(
          [...new Set(touched)].map((folderId) => {
            const container = treeContainerKey(folderId);
            const entries = (order[container] ?? []).filter(
              (entry) =>
                !pinned.has(entry) && (shown.has(entry) || parseTreeFolderEntry(entry) !== null),
            );
            return [container, entries];
          }),
        );
      }
      const treeSpots = spotsAfterFolderEdit({
        before: lists(before),
        after: lists(after),
        spots: tree.treeSpots,
      });
      return Object.keys(treeSpots).length > 0 ? { treeSpots } : null;
    }
    if (patch.editId === undefined)
      return commit({ ...patch, ...spots({ ...before, ...patch.treeOrder }) });
    ports.commit(patch);
    commit(spots(ports.tree().treeOrder));
    return true;
  }
  return {
    newFolder({ parentId, name }) {
      if (parentId !== null && !drawnFolderParents(ports.tree()).has(parentId)) return null;
      const folder = { id: ports.newId(), name: name.trim(), parentId, createdAt: ports.now() };
      const editId = ports.newId();
      const siblingEntries = ports.entries(parentId);
      const made = commitFolderEdit([parentId], () =>
        newFolderPatch({
          tree: ports.tree(),
          folder,
          siblingEntries,
          editId,
          pinnedAmong: pinnedAmong(),
        }),
      );
      return made ? folder.id : null;
    },
    renameFolder: (folderId, name) => commit(renameFolderPatch(ports.tree(), folderId, name)),
    removeFolder(folderId) {
      const drawnEntries = ports.entries(folderId);
      const editId = ports.newId();
      const parentId = drawnFolderParents(ports.tree()).get(folderId) ?? null;
      return commitFolderEdit([parentId, folderId], () =>
        removeFolderPatch({ tree: ports.tree(), folderId, drawnEntries, editId }),
      );
    },
    removeFolders(removal) {
      const parents = drawnFolderParents(ports.tree());
      const ids = Object.keys(removal.treeFolders ?? {});
      return commitFolderEdit([...ids.map((id) => parents.get(id) ?? null), ...ids], () => removal);
    },
    moveFolder({ folderId, targetFolderId, position, onSaved }) {
      const editId = ports.newId();
      const targetEntries = ports.entries(targetFolderId);
      const parentId = drawnFolderParents(ports.tree()).get(folderId) ?? null;
      return saveMove(onSaved, () =>
        commitFolderEdit([targetFolderId, parentId], () =>
          moveFolderPatch({
            tree: ports.tree(),
            folderId,
            targetFolderId,
            targetEntries,
            position,
            editId,
            pinnedAmong: pinnedAmong(),
          }),
        ),
      );
    },
    moveThread({ thread, targetFolderId, position, spot, sorts, chosen, onSaved }) {
      const fromFolderId = ports.folderOfThread(thread);
      const label = ports.labelOfThread(thread);
      const dropped = ports.entries(targetFolderId);
      // Planned again after the label write, from the tree as it is then.
      function plan(targetEntries: readonly string[]): ThreadMove | null {
        return moveThreadPatch({
          tree: ports.tree(),
          thread,
          fromFolderId,
          label,
          targetFolderId,
          targetEntries,
          position,
          spot,
          sorts,
          pinned: ports.pinned(),
          keepsSpots: ports.keepsSpots(),
          sorted: ports.sorts(),
          chosen,
        });
      }
      const move = plan(dropped);
      if (!move) return null;
      if (!move.refile) {
        saveMove(onSaved, () => ports.commit(move.patch));
        return Promise.resolve();
      }
      const write = ports.fileThread(thread, targetFolderId);
      if (write === null) return null;
      // The label decides where the thread shows; the order entry only says where in the folder.
      // So the order follows a stored label and is never written for a move that did not happen.
      return (async () => {
        await write;
        const entry = treeThreadEntry(thread.serverId, thread.threadId);
        const settled = plan(asDropped(dropped, ports.entries(targetFolderId), entry));
        if (settled) saveMove(onSaved, () => ports.commit(settled.patch));
      })();
    },
    sortThread(thread) {
      const entry = treeThreadEntry(thread.serverId, thread.threadId);
      if (!Object.hasOwn(ports.tree().treeSpots, entry)) return false;
      // The others are saved where they show, so none of them joins this thread's group with it.
      const folderId = ports.folderOfThread(thread);
      const order = ports.sorts()
        ? drawnOrderPatch(ports.tree(), folderId, ports.entries(folderId), ports.pinned())
        : null;
      return commit({ ...order, treeSpots: { [entry]: null } });
    },
    setFolderPinned: (input) => commit(setFolderPinnedPatch(ports.tree(), input)),
    setFolderCollapsed: (input) => commit(setFolderCollapsedPatch(ports.tree(), input)),
    setFolderPlace: (folderId, place) => commit(setFolderPlacePatch(ports.tree(), folderId, place)),
    setFolderPlaces: (folderId, changes) =>
      commit(setFolderPlacesPatch(ports.tree(), folderId, changes)),
  };
}
