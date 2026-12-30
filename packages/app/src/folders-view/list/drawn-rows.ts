import { shallow } from "zustand/shallow";
import {
  countThreadFamily,
  NO_OPEN_THREAD,
  type OpenThread,
  type ThreadFamilyCounts,
} from "@/components/sidebar/thread-outline-model";
import type { DirectoryMarks } from "@/folders-view/model/directory-mark";
import type { FolderRollup } from "@/folders-view/model/rollup";
import {
  threadWithHelpers,
  type FolderListRow,
  type FolderTreeThreadNode,
  type FolderViewThreadRow,
} from "@/folders-view/model/rows";
import type { TreeFolder } from "@/folders-view/model/tree-wire";
import type {
  SidebarProjectEntry,
  SidebarWorkspaceEntry,
} from "@/hooks/sidebar-workspaces-view-model";
import type { ActiveWorkspaceSelection } from "@/stores/navigation-active-workspace-store";
import type { SidebarStatusKeyState } from "@/utils/sidebar-agent-state";
import { rollUpFolderStatus } from "../state/folder-status";
import type { FolderSummaries, FolderSummary } from "../state/folder-summaries";
import type { FolderSidebarThread } from "../state/folder-view-threads";
import { createUnchangedKeeper } from "../state/keep-unchanged";

/** What a folder's menu depends on besides the folder itself. */
export interface FolderMenuFacts {
  hasPlace: boolean;
  /** Set for a Project's own folder. */
  project: SidebarProjectEntry | undefined;
  /** Set for a Space's own folder. */
  space: SidebarWorkspaceEntry | undefined;
}

export interface FolderMenuRow extends FolderMenuFacts {
  folder: TreeFolder;
  pinned: boolean;
  collapsed: boolean;
  /** Something is drawn under the folder, so it can fold. */
  hasChildren: boolean;
  /** Include New thread (+) inside the menu (used on the focus breadcrumb). */
  includeNewThread?: boolean;
}

interface DrawnRow {
  key: string;
  /** Depth in the list, which a drop is judged by. */
  depth: number;
  /** Depth as drawn: one deeper under a focused folder's breadcrumb. */
  level: number;
}

interface PlacedRow extends DrawnRow {
  /** The place whose icon the row shows, or null for none. */
  placeKey: string | null;
  placeName: string;
}

export interface DrawnFolderRow extends PlacedRow, FolderMenuRow {
  kind: "folder";
  /** A Project's own folder. */
  isProject: boolean;
  state: SidebarStatusKeyState | null;
  threadCount: number;
  /** What everything in a folded folder adds up to; null while its own rows say it. */
  summary: FolderSummary | null;
  /** The name is bright: something in the folder waits for the owner. */
  wantsYou: boolean;
}

/** What a thread holds: how many threads at any depth, and how many need the owner or are working. */
interface ThreadsBelow extends ThreadFamilyCounts {
  /**
   * How a thread with something to fold out stands: threads it started, or its system sub-agents.
   * Null for any other thread. The focused one is the top of the list and stays open.
   */
  fold: "open" | "folded" | "focused" | null;
  /** What waits for the owner in the threads under it, at any depth; its own is on its row already. */
  questionsBelow: number;
  /**
   * The thread's own state or, while it is folded, the most urgent one among it and the threads
   * under it, so a folded thread never hides one that waits for the owner.
   */
  state: SidebarStatusKeyState;
}

export interface DrawnThreadRow extends PlacedRow, ThreadsBelow {
  kind: "thread";
  thread: FolderSidebarThread;
  pinned: boolean;
  workspace: SidebarWorkspaceEntry | undefined;
  projectKey: string | null;
  projectName: string;
  /** The thread on screen, where it changes how this row is drawn. */
  open: OpenThread;
  /** The owner's own spot holds the thread, so it can be sorted again. */
  placedByHand: boolean;
  /** The title of the thread this one is drawn under, or null for a row of its own. */
  starterTitle: string | null;
}

/** The one line that stands for a starter's finished threads. */
export interface DrawnFinishedRow extends DrawnRow {
  kind: "finished";
  starterKey: string;
  threads: readonly FolderSidebarThread[];
  ofRun: boolean;
  open: boolean;
}

/** The line that shows the rest of one group under a starter, or takes them back. */
export interface DrawnMoreRow extends DrawnRow {
  kind: "more";
  hidden: number;
}

/** An open thread's system sub-agents, drawn by a section that keeps itself up to date. */
export interface DrawnSystemRow extends DrawnRow {
  kind: "system";
  serverId: string;
  agentId: string;
  besideThreads: boolean;
}

/** One row with everything it draws. Every field is compared, so a row is new only when it changed. */
export type DrawnFolderListRow =
  | DrawnFolderRow
  | DrawnThreadRow
  | DrawnFinishedRow
  | DrawnMoreRow
  | DrawnSystemRow;

export interface OpenThreadInList {
  selection: ActiveWorkspaceSelection | null;
  thread: OpenThread;
  /** The run whose drawing is on screen, which has a page of its own outside any workspace. */
  run?: { serverId: string; open: OpenThread } | null;
}

interface DrawFolderRowsInput {
  rows: readonly FolderListRow<FolderSidebarThread>[];
  levelOffset: number;
  marks: DirectoryMarks;
  rollups: ReadonlyMap<string, FolderRollup<SidebarStatusKeyState>>;
  summaries: FolderSummaries;
  projectNames: ReadonlyMap<string, string>;
  /** Each Project's folder, by the Project's key. */
  projectFolders: ReadonlyMap<string, string>;
  workspaceBySpaceKey: ReadonlyMap<string, SidebarWorkspaceEntry>;
  open: OpenThreadInList;
  folderMenuFacts: (folderId: string) => FolderMenuFacts;
  isPlacedByHand: (thread: FolderSidebarThread) => boolean;
  starterTitleOf: (threadKey: string) => string | null;
  /** Threads opened over the threads under them, by row key. Every other one is folded. */
  openedThreads: Readonly<Record<string, true>>;
  /** Whether a thread has system sub-agents to fold out. Absent where nothing folds out. */
  hasSystemHelpers?: (thread: FolderSidebarThread) => boolean;
  /** The thread the list is focused on, which is then its top. */
  focusedThread: FolderTreeThreadNode<FolderSidebarThread> | null;
}

/** A run and the thread doing its step are one piece of work, so the counts take the thread. */
function isCountedByItsStep({ thread, helpers }: FolderTreeThreadNode<FolderSidebarThread>) {
  return (
    thread.isRun === true && helpers.some((step) => step.thread.row.state === thread.row.state)
  );
}

function threadsBelow(
  { key, node }: FolderViewThreadRow<FolderSidebarThread>,
  { openedThreads, focusedThread, hasSystemHelpers }: DrawFolderRowsInput,
): ThreadsBelow {
  const own = node.thread.row.state;
  if (node.helpers.length === 0 && !hasSystemHelpers?.(node.thread)) {
    return { fold: null, count: 0, needYou: 0, working: 0, questionsBelow: 0, state: own };
  }
  let fold: ThreadsBelow["fold"] = openedThreads[key] === true ? "open" : "folded";
  if (key === focusedThread?.key) fold = "focused";
  const below = threadWithHelpers(node).slice(1);
  const states = below.map(({ thread }) => thread.row.state);
  const counted = below
    .filter((entry) => !isCountedByItsStep(entry))
    .map(({ thread }) => thread.row.state);
  return {
    fold,
    ...countThreadFamily(counted),
    // Each thread's count already holds what is under it.
    questionsBelow: node.helpers.reduce((sum, helper) => sum + (helper.thread.ownerWait ?? 0), 0),
    state: fold === "folded" && states.length > 0 ? rollUpFolderStatus([own, ...states]) : own,
  };
}

/** The open thread for the rows it changes: its own and those above it. */
function openThreadOf(
  thread: FolderSidebarThread,
  { selection, thread: open, run }: OpenThreadInList,
): OpenThread {
  if (thread.isRun) {
    return run?.serverId === thread.serverId && run.open.agentId === thread.id
      ? run.open
      : NO_OPEN_THREAD;
  }
  const inOpenSpace =
    selection?.serverId === thread.serverId && selection.workspaceId === thread.workspaceId;
  const drawsIt = open.agentId === thread.id || open.ancestorIds.has(thread.id);
  return inOpenSpace && drawsIt ? open : NO_OPEN_THREAD;
}

/**
 * A folded folder speaks for what is in it, and a Space's folder for its Space also while open. A
 * folder held open during a drag is folded in the tree but not in its row.
 */
function rowSummary(summary: FolderSummary | undefined, collapsed: boolean): FolderSummary | null {
  return summary && (collapsed || summary.ofSpace) ? summary : null;
}

export function drawFolderRows(input: DrawFolderRowsInput): DrawnFolderListRow[] {
  const { marks, rollups, summaries, projectNames } = input;
  const projectFolderIds = new Set(input.projectFolders.values());
  const nameOf = (key: string | null) => (key === null ? "" : (projectNames.get(key) ?? ""));
  return input.rows.map((row) => {
    const { key, depth } = row;
    const level = depth + input.levelOffset;
    if (row.kind === "folder") {
      const { folder, pinned, collapsed, children } = row.node;
      const placeKey = marks.folders.get(folder.id) ?? null;
      const rollup = rollups.get(folder.id);
      const facts = input.folderMenuFacts(folder.id);
      return {
        kind: "folder",
        key,
        depth,
        level,
        placeKey,
        placeName: nameOf(placeKey),
        folder,
        isProject: projectFolderIds.has(folder.id),
        pinned,
        collapsed,
        hasChildren: children.length > 0,
        state: rollup?.state ?? null,
        threadCount: rollup?.threadCount ?? 0,
        summary: rowSummary(summaries.get(folder.id), collapsed),
        // An open Project leaves it to the folders in it, as its row always did.
        wantsYou: rollup?.wantsYou === true && (collapsed || facts.project === undefined),
        ...facts,
      };
    }
    if (row.kind === "finished") {
      const { under: starterKey, threads, ofRun, open } = row;
      return { kind: "finished", key, depth, level, starterKey, threads, ofRun, open };
    }
    if (row.kind === "more") return { kind: "more", key, depth, level, hidden: row.hidden };
    if (row.kind === "system") {
      const { serverId, id: agentId } = row.thread;
      const { besideThreads } = row;
      return { kind: "system", key, depth, level, serverId, agentId, besideThreads };
    }
    const { thread, pinned } = row.node;
    const placeKey = marks.threads.has(key) ? thread.directoryKey : null;
    const workspace = input.workspaceBySpaceKey.get(`${thread.serverId}:${thread.spaceId}`);
    const projectKey = thread.projectKey ?? workspace?.projectViewKey ?? null;
    return {
      kind: "thread",
      key,
      depth,
      level,
      placeKey,
      placeName: nameOf(placeKey),
      thread,
      pinned,
      workspace,
      projectKey,
      projectName: nameOf(projectKey),
      open: openThreadOf(thread, input.open),
      placedByHand: input.isPlacedByHand(thread),
      starterTitle: input.starterTitleOf(key),
      ...threadsBelow(row, input),
    };
  });
}

/**
 * Every sidebar edit hands over all folders as new objects, so a folder is compared by its fields;
 * a finished line's threads are kept objects in a new list, so the list is compared by them.
 */
function sameDrawnRow(previous: DrawnFolderListRow, next: DrawnFolderListRow): boolean {
  if (previous.kind === "folder" && next.kind === "folder") {
    return (
      shallow(previous.folder, next.folder) &&
      shallow(previous, { ...next, folder: previous.folder })
    );
  }
  if (previous.kind === "finished" && next.kind === "finished") {
    return (
      shallow(previous.threads, next.threads) &&
      shallow(previous, { ...next, threads: previous.threads })
    );
  }
  return shallow(previous, next);
}

/** Which part of a frame a row draws. A word, so a row whose part stays the same is not redrawn. */
export type FramePiece = "first" | "middle" | "last" | "only";

function framePiece(isFirst: boolean, isLast: boolean): FramePiece {
  if (isFirst) return isLast ? "only" : "first";
  return isLast ? "last" : "middle";
}

/** The rows a frame around a folder covers: its own and all below it. Empty when it has no row. */
export function frameAroundFolder(
  rows: readonly DrawnFolderListRow[],
  folderId: string,
): ReadonlyMap<string, FramePiece> {
  const first = rows.findIndex((row) => row.kind === "folder" && row.folder.id === folderId);
  const top = rows[first];
  if (!top) return new Map();
  const next = rows.findIndex((row, index) => index > first && row.depth <= top.depth);
  const framed = rows.slice(first, next === -1 ? undefined : next);
  return new Map(
    framed.map(({ key }, index) => [key, framePiece(index === 0, index === framed.length - 1)]),
  );
}

export function createDrawnRowKeeper() {
  return createUnchangedKeeper<DrawnFolderListRow>({ keyOf: (row) => row.key, same: sameDrawnRow });
}
