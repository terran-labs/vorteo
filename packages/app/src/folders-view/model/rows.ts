import {
  drawnFolderParents,
  parseTreeFolderEntry,
  resolveThreadFolder,
  treeContainerKey,
  treeFolderEntry,
  treeThreadEntry,
  type TreeFolder,
  type TreeState,
} from "./tree-wire";
import { sortAroundSpots } from "./thread-spots";

/** What the folder sidebar must know about a thread. The caller reads it from its own stores. */
export interface FolderViewThread {
  serverId: string;
  id: string;
  title: string | null;
  labels: Readonly<Record<string, unknown>> | null | undefined;
  /** The Space record the thread works in, and that Space's Project as the sidebar keys it. */
  spaceId: string | null;
  projectKey: string | null;
  /**
   * The place whose icon stands for where the thread works: its repository, or its directory
   * when it has none. A worktree has its repository's key. Null when unknown.
   */
  directoryKey: string | null;
  /** The thread works in a worktree, which the branch icon marks. */
  worktree: boolean;
  /** The thread that started this one, on the same daemon. */
  starterId: string | null;
  /**
   * The thread is drawn only under the thread that started it: it works in its starter's own
   * Space, so it has no row of its own. Left out while its starter is not drawn.
   */
  helperOnly?: boolean;
  archived: boolean;
  /**
   * A run of a graph, which stands in the list as a thread does. It has no conversation, so it is
   * not dragged, pinned, filed or archived.
   */
  isRun?: boolean;
}

export type FolderViewThreadKey = string;

export function folderViewThreadKey(thread: { serverId: string; id: string }): FolderViewThreadKey {
  return treeThreadEntry(thread.serverId, thread.id);
}

export interface FolderTreeThreadNode<T extends FolderViewThread> {
  kind: "thread";
  key: FolderViewThreadKey;
  thread: T;
  folderId: string | null;
  pinned: boolean;
  /** The threads this one started, which show under it wherever they are filed. */
  helpers: FolderTreeThreadNode<T>[];
}

export interface FolderTreeFolderNode<T extends FolderViewThread> {
  kind: "folder";
  key: string;
  folder: TreeFolder;
  pinned: boolean;
  collapsed: boolean;
  children: FolderTreeNode<T>[];
}

export type FolderTreeNode<T extends FolderViewThread> =
  | FolderTreeFolderNode<T>
  | FolderTreeThreadNode<T>;

export interface FolderTree<T extends FolderViewThread> {
  /** The top level, in display order. */
  children: FolderTreeNode<T>[];
  /** Every folder that is drawn, by id. */
  folders: ReadonlyMap<string, FolderTreeFolderNode<T>>;
  /** Every thread that is drawn, those under a starter included, by key. */
  threads: ReadonlyMap<FolderViewThreadKey, FolderTreeThreadNode<T>>;
  /** Each drawn folder's parent as drawn (`drawnFolderParents`), built once with the tree. */
  parents: ReadonlyMap<string, string | null>;
  /** Where each drawn thread shows: its own folder, or its starter's when drawn under it; null is the top. */
  folderOfThread: ReadonlyMap<FolderViewThreadKey, string | null>;
  /** Every pinned entry, threads and folders. */
  pinned: ReadonlySet<string>;
  /** The threads are sorted, so only a spot holds one in place. */
  sorted: boolean;
}

export interface BuildFolderTreeInput<T extends FolderViewThread> {
  tree: TreeState;
  threads: readonly T[];
  /** Pinned threads, as thread keys. The storage is the sidebar's own pin store. */
  pinnedThreads?: ReadonlySet<FolderViewThreadKey>;
  /**
   * The thread-order setting. A comparator sorts every thread except the pinned ones and those
   * the owner dragged, which keep their spots. Absent, the order given is the sorted one.
   */
  threadOrder?: (left: T, right: T) => number;
  /** The order of the threads under their starter; absent, they follow `threadOrder`. */
  helperOrder?: (left: T, right: T) => number;
  /**
   * The Host stores spots. Absent, a list without a comparator keeps the saved order instead,
   * below the threads it does not mention.
   */
  keepsSpots?: boolean;
}

function byAge(left: TreeFolder, right: TreeFolder): number {
  return left.createdAt.localeCompare(right.createdAt) || left.id.localeCompare(right.id);
}

function pushTo<K, V>(lists: Map<K, V[]>, key: K, value: V): void {
  const list = lists.get(key);
  if (list) list.push(value);
  else lists.set(key, [value]);
}

/** Pinned entries first, each group keeping its order. */
function pinnedFirst<E>(entries: readonly E[], isPinned: (entry: E) => boolean): E[] {
  return [...entries.filter(isPinned), ...entries.filter((entry) => !isPinned(entry))];
}

/**
 * One container's entries in display order. Saved order first; a thread the order does not
 * mention goes above it, in the order given; an unmentioned folder goes last, oldest
 * first. Then pinned entries move to the front, keeping their order.
 */
function orderEntries(input: {
  saved: readonly string[];
  threads: readonly string[];
  folders: readonly string[];
  isPinned: (entry: string) => boolean;
}): string[] {
  const members = new Set([...input.threads, ...input.folders]);
  const saved = [...new Set(input.saved.filter((entry) => members.has(entry)))];
  const placed = new Set(saved);
  return pinnedFirst(
    [
      ...input.threads.filter((entry) => !placed.has(entry)),
      ...saved,
      ...input.folders.filter((entry) => !placed.has(entry)),
    ],
    input.isPinned,
  );
}

/**
 * Which threads are drawn under their starter: every one whose starter is drawn, wherever each is
 * filed. A loop of starters has no top row to hang from, so each of its threads gets a row of its
 * own.
 */
function nestedHelpers(
  starterOf: ReadonlyMap<FolderViewThreadKey, FolderViewThreadKey>,
): Set<FolderViewThreadKey> {
  const inLoop = new Set<FolderViewThreadKey>();
  const settled = new Set<FolderViewThreadKey>();
  for (const start of starterOf.keys()) {
    const path: FolderViewThreadKey[] = [];
    const onPath = new Set<FolderViewThreadKey>();
    let current: FolderViewThreadKey | undefined = start;
    while (current !== undefined && !settled.has(current) && !onPath.has(current)) {
      path.push(current);
      onPath.add(current);
      current = starterOf.get(current);
    }
    if (current !== undefined && onPath.has(current)) {
      for (const member of path.slice(path.indexOf(current))) inLoop.add(member);
    }
    for (const visited of path) settled.add(visited);
  }
  const nested = new Set<FolderViewThreadKey>();
  for (const key of starterOf.keys()) {
    if (!inLoop.has(key)) nested.add(key);
  }
  return nested;
}

/**
 * Takes out the threads that show only under their starter and have none drawn to show under,
 * and with each the same kind of thread below it. Another thread below one of them keeps its row.
 */
function dropStrandedHelpers<T extends FolderViewThread>(
  threadByKey: Map<FolderViewThreadKey, T>,
  starterOf: Map<FolderViewThreadKey, FolderViewThreadKey>,
  nested: Set<FolderViewThreadKey>,
): void {
  const startedBy = new Map<FolderViewThreadKey, FolderViewThreadKey[]>();
  for (const [key, starterKey] of starterOf) pushTo(startedBy, starterKey, key);
  const stranded: FolderViewThreadKey[] = [];
  for (const [key, thread] of threadByKey) {
    if (thread.helperOnly === true && !nested.has(key)) stranded.push(key);
  }
  while (stranded.length > 0) {
    const key = stranded.pop()!;
    if (!threadByKey.delete(key)) continue;
    starterOf.delete(key);
    nested.delete(key);
    for (const started of startedBy.get(key) ?? []) {
      starterOf.delete(started);
      nested.delete(started);
      if (threadByKey.get(started)?.helperOnly === true) stranded.push(started);
    }
  }
}

/** Each thread drawn under a starter shows where the top of its chain is filed. */
function followStarterFolders(
  folderOfThread: Map<FolderViewThreadKey, string | null>,
  starterOf: ReadonlyMap<FolderViewThreadKey, FolderViewThreadKey>,
  nested: ReadonlySet<FolderViewThreadKey>,
): void {
  const settled = new Set<FolderViewThreadKey>();
  for (const start of nested) {
    const path: FolderViewThreadKey[] = [];
    let current = start;
    while (nested.has(current) && !settled.has(current)) {
      path.push(current);
      current = starterOf.get(current)!;
    }
    const folderId = folderOfThread.get(current) ?? null;
    for (const key of path) {
      folderOfThread.set(key, folderId);
      settled.add(key);
    }
  }
}

function sortsThreads<T extends FolderViewThread>(input: BuildFolderTreeInput<T>): boolean {
  return input.threadOrder !== undefined || input.keepsSpots === true;
}

/**
 * The folder sidebar as a tree: folders and threads in one order at every level, pinned first,
 * every thread under the thread that started it, archived threads and archived folders left out. Pure: the same input gives the same tree. It is built without recursion, so
 * a tree of any depth is drawn.
 */
export function buildFolderTree<T extends FolderViewThread>(
  input: BuildFolderTreeInput<T>,
): FolderTree<T> {
  const { tree, threadOrder, pinnedThreads } = input;
  const sorted = sortsThreads(input);
  const parents = drawnFolderParents(tree);
  const threadByKey = new Map<FolderViewThreadKey, T>();
  for (const thread of input.threads) {
    if (!thread.archived) threadByKey.set(folderViewThreadKey(thread), thread);
  }

  const starterOf = new Map<FolderViewThreadKey, FolderViewThreadKey>();
  for (const [key, thread] of threadByKey) {
    if (!thread.starterId) continue;
    const starterKey = treeThreadEntry(thread.serverId, thread.starterId);
    if (starterKey !== key && threadByKey.has(starterKey)) starterOf.set(key, starterKey);
  }
  const nested = nestedHelpers(starterOf);
  dropStrandedHelpers(threadByKey, starterOf, nested);

  const folderOfThread = new Map<FolderViewThreadKey, string | null>();
  for (const [key, thread] of threadByKey) {
    const folderId = resolveThreadFolder(thread, tree);
    // A thread filed in an archived folder that was not archived with it shows at the top.
    folderOfThread.set(key, folderId !== null && parents.has(folderId) ? folderId : null);
  }
  followStarterFolders(folderOfThread, starterOf, nested);

  function isPinnedThread(key: FolderViewThreadKey): boolean {
    return pinnedThreads?.has(key) === true;
  }
  function sortThreads(
    keys: readonly FolderViewThreadKey[],
    order = threadOrder,
  ): FolderViewThreadKey[] {
    if (!order) return [...keys];
    const unpinned = keys
      .filter((key) => !isPinnedThread(key))
      .toSorted((left, right) => order(threadByKey.get(left)!, threadByKey.get(right)!));
    return [...keys.filter(isPinnedThread), ...unpinned];
  }

  // Every thread's node first, then each subagent under its starter.
  const threadNodes = new Map<FolderViewThreadKey, FolderTreeThreadNode<T>>();
  const helperKeys = new Map<FolderViewThreadKey, FolderViewThreadKey[]>();
  const ownRows = new Map<string | null, FolderViewThreadKey[]>();
  for (const [key, thread] of threadByKey) {
    const starterKey = starterOf.get(key);
    const under = nested.has(key);
    threadNodes.set(key, {
      kind: "thread",
      key,
      thread,
      folderId: folderOfThread.get(key) ?? null,
      pinned: isPinnedThread(key),
      helpers: [],
    });
    if (under && starterKey !== undefined) pushTo(helperKeys, starterKey, key);
    else pushTo(ownRows, folderOfThread.get(key) ?? null, key);
  }
  for (const [starterKey, keys] of helperKeys) {
    const helpers = pinnedFirst(
      sortThreads(keys, input.helperOrder ?? threadOrder),
      isPinnedThread,
    );
    threadNodes.get(starterKey)!.helpers = helpers.map((key) => threadNodes.get(key)!);
  }

  // Every drawn folder's node, then each container's children in display order.
  const folders = new Map<string, FolderTreeFolderNode<T>>();
  const childFolders = new Map<string | null, TreeFolder[]>();
  for (const [id, parentId] of parents) {
    const folder = tree.treeFolders[id]!;
    pushTo(childFolders, parentId, folder);
    folders.set(id, {
      kind: "folder",
      key: treeFolderEntry(id),
      folder,
      pinned: tree.treePinned[id] === true,
      collapsed: tree.treeCollapsed[id] === true,
      children: [],
    });
  }

  function isPinnedEntry(entry: string): boolean {
    const folderId = parseTreeFolderEntry(entry);
    return folderId === null ? isPinnedThread(entry) : tree.treePinned[folderId] === true;
  }
  function entriesOf(parentId: string | null): string[] {
    const container = treeContainerKey(parentId);
    const saved = tree.treeOrder[container] ?? [];
    const threads = sortThreads(ownRows.get(parentId) ?? []);
    const ordered = orderEntries({
      saved,
      threads,
      folders: (childFolders.get(parentId) ?? [])
        .toSorted(byAge)
        .map((folder) => treeFolderEntry(folder.id)),
      isPinned: isPinnedEntry,
    });
    if (!sorted) return ordered;
    const mentioned = new Set(saved);
    return [
      ...ordered.filter(isPinnedEntry),
      ...sortAroundSpots({
        container,
        arranged: ordered.filter(
          (entry) =>
            !isPinnedEntry(entry) && (mentioned.has(entry) || parseTreeFolderEntry(entry) !== null),
        ),
        threads: threads.filter((key) => !isPinnedThread(key)),
        spots: tree.treeSpots,
      }),
    ];
  }
  function childrenOf(parentId: string | null): FolderTreeNode<T>[] {
    return entriesOf(parentId).map((entry) => {
      const folderId = parseTreeFolderEntry(entry);
      return folderId === null ? threadNodes.get(entry)! : folders.get(folderId)!;
    });
  }
  for (const [id, node] of folders) node.children = childrenOf(id);

  return {
    children: childrenOf(null),
    folders,
    threads: threadNodes,
    parents,
    folderOfThread,
    pinned: new Set(
      [...threadNodes.keys(), ...[...folders.keys()].map(treeFolderEntry)].filter(isPinnedEntry),
    ),
    sorted,
  };
}

/** A thread row with every subagent drawn under it, at any depth, in display order. */
export function threadWithHelpers<T extends FolderViewThread>(
  node: FolderTreeThreadNode<T>,
): FolderTreeThreadNode<T>[] {
  const found: FolderTreeThreadNode<T>[] = [];
  const pending = [node];
  while (pending.length > 0) {
    const current = pending.pop()!;
    found.push(current);
    for (let index = current.helpers.length - 1; index >= 0; index -= 1) {
      pending.push(current.helpers[index]!);
    }
  }
  return found;
}

/** Every folder that is drawn, each one before the folders inside it. */
export function foldersTopDown<T extends FolderViewThread>(
  tree: FolderTree<T>,
): FolderTreeFolderNode<T>[] {
  const found: FolderTreeFolderNode<T>[] = [];
  const pending = tree.children.filter((child) => child.kind === "folder").toReversed();
  while (pending.length > 0) {
    const current = pending.pop()!;
    found.push(current);
    for (let index = current.children.length - 1; index >= 0; index -= 1) {
      const child = current.children[index]!;
      if (child.kind === "folder") pending.push(child);
    }
  }
  return found;
}

/** Every thread at or below a node, subagents included. */
export function threadsBelow<T extends FolderViewThread>(
  node: FolderTreeNode<T> | FolderTree<T>,
): T[] {
  const found: T[] = [];
  const pending: FolderTreeNode<T>[] = "kind" in node ? [node] : node.children.toReversed();
  while (pending.length > 0) {
    const current = pending.pop()!;
    if (current.kind === "thread") {
      for (const row of threadWithHelpers(current)) found.push(row.thread);
      continue;
    }
    for (let index = current.children.length - 1; index >= 0; index -= 1) {
      pending.push(current.children[index]!);
    }
  }
  return found;
}

/** The entries of one container as drawn, which a move or a reorder rewrites. */
export function folderTreeEntries<T extends FolderViewThread>(
  tree: FolderTree<T>,
  folderId: string | null,
): string[] {
  const children = folderId === null ? tree.children : (tree.folders.get(folderId)?.children ?? []);
  return children.map((child) => child.key);
}

export interface FolderViewFolderRow<T extends FolderViewThread> {
  kind: "folder";
  key: string;
  depth: number;
  node: FolderTreeFolderNode<T>;
}

export interface FolderViewThreadRow<T extends FolderViewThread> {
  kind: "thread";
  key: FolderViewThreadKey;
  depth: number;
  node: FolderTreeThreadNode<T>;
  /** The starter this subagent is drawn under, when it is. */
  under: FolderViewThreadKey | null;
}

export type FolderViewRow<T extends FolderViewThread> =
  | FolderViewFolderRow<T>
  | FolderViewThreadRow<T>;

interface PendingRow<T extends FolderViewThread> {
  node: FolderTreeNode<T>;
  depth: number;
  under: FolderViewThreadKey | null;
}

/** The tree as one flat list with depth, for a single virtual list. A collapsed folder hides its contents. */
export function flattenFolderTree<T extends FolderViewThread>(
  tree: Pick<FolderTree<T>, "children">,
  topDepth = 0,
): FolderViewRow<T>[] {
  const rows: FolderViewRow<T>[] = [];
  const pending: PendingRow<T>[] = [];
  function queue(nodes: readonly FolderTreeNode<T>[], depth: number, under: string | null): void {
    for (let index = nodes.length - 1; index >= 0; index -= 1) {
      pending.push({ node: nodes[index]!, depth, under });
    }
  }
  queue(tree.children, topDepth, null);
  while (pending.length > 0) {
    const { node, depth, under } = pending.pop()!;
    if (node.kind === "folder") {
      rows.push({ kind: "folder", key: node.key, depth, node });
      if (!node.collapsed) queue(node.children, depth + 1, null);
      continue;
    }
    rows.push({ kind: "thread", key: node.key, depth, node, under });
    queue(node.helpers, depth + 1, node.key);
  }
  return rows;
}

/**
 * The rows without what a folded thread holds: every row drawn under it, at any depth. A thread
 * folds like a folder, but its fold is the device's own, so the rows are filtered after the tree
 * is flattened.
 */
export function hideFoldedThreadRows<T extends FolderViewThread>(
  rows: readonly FolderViewRow<T>[],
  isFolded: (key: FolderViewThreadKey) => boolean,
): FolderViewRow<T>[] {
  const shown: FolderViewRow<T>[] = [];
  let foldedDepth: number | null = null;
  for (const row of rows) {
    if (foldedDepth !== null) {
      if (row.depth > foldedDepth) continue;
      foldedDepth = null;
    }
    shown.push(row);
    if (row.kind === "thread" && row.node.helpers.length > 0 && isFolded(row.key)) {
      foldedDepth = row.depth;
    }
  }
  return shown;
}

/** Every thread drawn with threads under it, by key, with the thread it is itself drawn under. */
export function threadsWithHelpers<T extends FolderViewThread>(
  tree: FolderTree<T>,
): Map<FolderViewThreadKey, { node: FolderTreeThreadNode<T>; under: FolderViewThreadKey | null }> {
  const found = new Map<
    FolderViewThreadKey,
    { node: FolderTreeThreadNode<T>; under: FolderViewThreadKey | null }
  >();
  const pending: { node: FolderTreeNode<T>; under: FolderViewThreadKey | null }[] =
    tree.children.map((node) => ({ node, under: null }));
  while (pending.length > 0) {
    const { node, under } = pending.pop()!;
    if (node.kind === "folder") {
      for (const child of node.children) pending.push({ node: child, under: null });
      continue;
    }
    if (node.helpers.length === 0) continue;
    found.set(node.key, { node, under });
    for (const helper of node.helpers) pending.push({ node: helper, under: node.key });
  }
  return found;
}

/** Fewer finished threads than this under one starter keep their rows. */
export const FINISHED_FOLD_MINIMUM = 3;

/** The one line that stands for the finished threads under a starter. */
export interface FolderViewFinishedRow<T extends FolderViewThread> {
  kind: "finished";
  key: string;
  depth: number;
  /** The starter whose finished threads the line holds. */
  under: FolderViewThreadKey;
  /** The finished threads it stands for, each without what is under it. */
  threads: T[];
  /** The starter is a run of a graph, and the threads do its steps. */
  ofRun: boolean;
  open: boolean;
}

/** Which of an open starter's threads its rows show. */
export type StartedThreadFilter = "all" | "needYou" | "working";

/** The line of choices at the top of an open starter with many threads. */
export interface FolderViewFilterRow {
  kind: "filter";
  key: string;
  depth: number;
  under: FolderViewThreadKey;
  filter: StartedThreadFilter;
  /** How many of its threads each choice shows, the done ones behind their line included in all. */
  counts: Readonly<Record<StartedThreadFilter, number>>;
}

/** The line that stands for the rest of one group under a starter, or takes them back. */
export interface FolderViewMoreRow {
  kind: "more";
  key: string;
  depth: number;
  under: FolderViewThreadKey;
  group: number;
  /** How many rows it holds back; zero once they are all shown, when it offers fewer. */
  hidden: number;
}

export type FolderListRow<T extends FolderViewThread> =
  | FolderViewRow<T>
  | FolderViewFinishedRow<T>
  | FolderViewFilterRow
  | FolderViewMoreRow;

/** Whether a list row is a folder or a thread: a row of the tree, not a line the list adds. */
export function isTreeRow<T extends FolderViewThread>(
  row: FolderListRow<T>,
): row is FolderViewRow<T> {
  return row.kind === "folder" || row.kind === "thread";
}

export function moreRowKey(starterKey: FolderViewThreadKey, group: number): string {
  return `more:${group}:${starterKey}`;
}

export function finishedRowKey(starterKey: FolderViewThreadKey): string {
  return `finished:${starterKey}`;
}

/**
 * The finished threads each starter folds into one line: those directly under it that are done,
 * with everything under them done too. A pinned thread keeps its row, and so do a few.
 */
export function finishedHelperFolds<T extends FolderViewThread>(
  tree: FolderTree<T>,
  isFinished: (thread: T) => boolean,
  /** Fewer finished threads than this under one starter keep their rows. */
  minimum = FINISHED_FOLD_MINIMUM,
): Map<FolderViewThreadKey, ReadonlySet<FolderViewThreadKey>> {
  const folds = new Map<FolderViewThreadKey, ReadonlySet<FolderViewThreadKey>>();
  const starters = [...threadsWithHelpers(tree)];
  // Starters come top down, so walking them backwards settles each thread after those under it:
  // one pass, however deep a chain runs or however many threads one starter holds.
  const unfinished = new Set<FolderViewThreadKey>();
  for (let index = starters.length - 1; index >= 0; index -= 1) {
    const [key, { node }] = starters[index]!;
    const settled = node.helpers.every(
      (helper) => isFinished(helper.thread) && !unfinished.has(helper.key),
    );
    if (!settled) unfinished.add(key);
  }
  for (const [key, { node }] of starters) {
    const finished = node.helpers.filter(
      (helper) => !helper.pinned && isFinished(helper.thread) && !unfinished.has(helper.key),
    );
    if (finished.length >= minimum) {
      folds.set(key, new Set(finished.map((helper) => helper.key)));
    }
  }
  return folds;
}

/**
 * The rows with each starter's finished threads gathered after its other threads, behind one
 * line that opens them. Rows already hidden by a folded starter stay hidden.
 */
export function foldFinishedHelpers<T extends FolderViewThread>(
  rows: readonly FolderViewRow<T>[],
  folds: ReadonlyMap<FolderViewThreadKey, ReadonlySet<FolderViewThreadKey>>,
  isOpen: (starterKey: FolderViewThreadKey) => boolean,
): FolderListRow<T>[] {
  if (folds.size === 0) return [...rows];
  const shown: FolderListRow<T>[] = [];
  function endOf(index: number, limit: number): number {
    const { depth } = rows[index]!;
    let end = index + 1;
    while (end < limit && rows[end]!.depth > depth) end += 1;
    return end;
  }
  function walk(from: number, to: number): void {
    let index = from;
    while (index < to) {
      const row = rows[index]!;
      shown.push(row);
      const fold = row.kind === "thread" ? folds.get(row.key) : undefined;
      if (fold === undefined) {
        index += 1;
        continue;
      }
      const end = endOf(index, to);
      const finished: [number, number][] = [];
      let child = index + 1;
      while (child < end) {
        const childEnd = endOf(child, end);
        if (fold.has(rows[child]!.key)) finished.push([child, childEnd]);
        else walk(child, childEnd);
        child = childEnd;
      }
      if (finished.length > 0) {
        const open = isOpen(row.key);
        shown.push({
          kind: "finished",
          key: finishedRowKey(row.key),
          depth: row.depth + 1,
          under: row.key,
          threads: finished.flatMap(([start]) => {
            const helper = rows[start]!;
            return helper.kind === "thread" ? [helper.node.thread] : [];
          }),
          ofRun: row.kind === "thread" && row.node.thread.isRun === true,
          open,
        });
        if (open) for (const [start, stop] of finished) walk(start, stop);
      }
      index = end;
    }
  }
  walk(0, rows.length);
  return shown;
}

/** The group the done threads behind a starter's line are counted in. */
export const DONE_THREAD_GROUP = -1;

interface StartedThreadLimits<T extends FolderViewThread> {
  /** A thread's group among its siblings; a group is cut on its own. */
  groupOf: (thread: T) => number;
  /** Whether a thread counts for each of the two narrower choices. */
  needsYou: (thread: T) => boolean;
  isWorking: (thread: T) => boolean;
  /** A thread that is neither cut nor counted towards the limit. */
  isAlwaysShown: (thread: T) => boolean;
  /** How many rows one group shows before the rest go behind a line. */
  limit: number;
  /** A starter with fewer threads than this gets no line of choices. */
  filterMinimum: number;
  filterOf: (starterKey: FolderViewThreadKey) => StartedThreadFilter;
  showsAll: (starterKey: FolderViewThreadKey, group: number) => boolean;
}

/**
 * The rows with each open starter's threads cut to the newest few of each group, the rest behind
 * a line, and narrowed to the owner's choice. It reads the rows as `foldFinishedHelpers` leaves
 * them, so the done threads shown under their line are one more group.
 */
export function limitStartedThreads<T extends FolderViewThread>(
  rows: readonly FolderListRow<T>[],
  limits: StartedThreadLimits<T>,
): FolderListRow<T>[] {
  const shown: FolderListRow<T>[] = [];
  function endOf(index: number, limit: number): number {
    const { depth } = rows[index]!;
    let end = index + 1;
    while (end < limit && rows[end]!.depth > depth) end += 1;
    return end;
  }
  function walk(from: number, to: number): void {
    let index = from;
    while (index < to) {
      const row = rows[index]!;
      shown.push(row);
      const end = endOf(index, to);
      if (row.kind !== "thread" || end === index + 1) {
        index += 1;
        continue;
      }
      under(row.key, row.depth + 1, index + 1, end);
      index = end;
    }
  }
  function under(starter: FolderViewThreadKey, depth: number, from: number, to: number): void {
    // Its threads, each with what is under it; those after the done line are the done group.
    const children: { start: number; stop: number; group: number; thread: T | null }[] = [];
    let finished: FolderViewFinishedRow<T> | null = null;
    for (let child = from; child < to; ) {
      const stop = endOf(child, to);
      const row = rows[child]!;
      if (row.kind === "finished") finished = row;
      const thread = row.kind === "thread" ? row.node.thread : null;
      let group = DONE_THREAD_GROUP;
      if (finished === null && thread) group = limits.groupOf(thread);
      children.push({ start: child, stop, group, thread });
      child = stop;
    }
    const live = children.flatMap(({ thread, group }) =>
      thread && group !== DONE_THREAD_GROUP ? [thread] : [],
    );
    const counts = {
      all: live.length + (finished?.threads.length ?? 0),
      needYou: live.filter(limits.needsYou).length,
      working: live.filter(limits.isWorking).length,
    };
    let filter: StartedThreadFilter = "all";
    if (counts.all >= limits.filterMinimum) {
      filter = limits.filterOf(starter);
      shown.push({
        kind: "filter",
        key: `filter:${starter}`,
        depth,
        under: starter,
        filter,
        counts,
      });
    }
    const passes = (thread: T | null, group: number): boolean => {
      if (filter === "all") return true;
      if (thread === null || group === DONE_THREAD_GROUP) return false;
      return filter === "needYou" ? limits.needsYou(thread) : limits.isWorking(thread);
    };
    const taken = new Map<number, number>();
    const more = new Map<number, FolderViewMoreRow>();
    for (const { start, stop, group, thread } of children) {
      if (!passes(thread, group)) continue;
      if (thread === null) {
        shown.push(rows[start]!);
        continue;
      }
      if (limits.isAlwaysShown(thread)) {
        walk(start, stop);
        continue;
      }
      const count = (taken.get(group) ?? 0) + 1;
      taken.set(group, count);
      if (count <= limits.limit || limits.showsAll(starter, group)) {
        walk(start, stop);
        continue;
      }
      let line = more.get(group);
      if (!line) {
        line = {
          kind: "more",
          key: moreRowKey(starter, group),
          depth,
          under: starter,
          group,
          hidden: 0,
        };
        more.set(group, line);
        shown.push(line);
      }
      line.hidden += 1;
    }
    // A group shown in full offers to go back, after everything of the starter's.
    for (const [group, count] of taken) {
      if (count > limits.limit && !more.has(group)) {
        shown.push({
          kind: "more",
          key: moreRowKey(starter, group),
          depth,
          under: starter,
          group,
          hidden: 0,
        });
      }
    }
  }
  walk(0, rows.length);
  return shown;
}
