import { shallow } from "zustand/shallow";
import {
  NO_OPEN_THREAD,
  threadWantsYou,
  type OpenThread,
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
  state: SidebarStatusKeyState | null;
  threadCount: number;
}

/** What a thread holds: how many threads at any depth, and how many need the owner or are working. */
interface ThreadsBelow {
  /**
   * How a thread drawn with threads under it stands, or null for any other thread. The focused one
   * is the top of the list and stays open.
   */
  fold: "open" | "folded" | "focused" | null;
  count: number;
  needYou: number;
  working: number;
  /**
   * The thread's own state or, while it is folded, the most urgent one among it and the threads
   * under it, so a folded thread never hides one that waits for the owner.
   */
  state: SidebarStatusKeyState;
}

export interface DrawnThreadRow extends PlacedRow, ThreadsBelow {
  kind: "thread";
  thread: FolderSidebarThread;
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
  open: boolean;
}

/** One row with everything it draws. Every field is compared, so a row is new only when it changed. */
export type DrawnFolderListRow = DrawnFolderRow | DrawnThreadRow | DrawnFinishedRow;

export interface OpenThreadInList {
  selection: ActiveWorkspaceSelection | null;
  thread: OpenThread;
}

interface DrawFolderRowsInput {
  rows: readonly FolderListRow<FolderSidebarThread>[];
  levelOffset: number;
  marks: DirectoryMarks;
  rollups: ReadonlyMap<string, FolderRollup<SidebarStatusKeyState>>;
  projectNames: ReadonlyMap<string, string>;
  workspaceBySpaceKey: ReadonlyMap<string, SidebarWorkspaceEntry>;
  open: OpenThreadInList;
  folderMenuFacts: (folderId: string) => FolderMenuFacts;
  isPlacedByHand: (thread: FolderSidebarThread) => boolean;
  starterTitleOf: (threadKey: string) => string | null;
  /** Threads opened over the threads under them, by row key. Every other one is folded. */
  openedThreads: Readonly<Record<string, true>>;
  /** The thread the list is focused on, which is then its top. */
  focusedThread: FolderTreeThreadNode<FolderSidebarThread> | null;
}

function threadsBelow(
  { key, node }: FolderViewThreadRow<FolderSidebarThread>,
  { openedThreads, focusedThread }: DrawFolderRowsInput,
): ThreadsBelow {
  const own = node.thread.row.state;
  if (node.helpers.length === 0) {
    return { fold: null, count: 0, needYou: 0, working: 0, state: own };
  }
  let fold: ThreadsBelow["fold"] = openedThreads[key] === true ? "open" : "folded";
  if (key === focusedThread?.key) fold = "focused";
  const states = threadWithHelpers(node)
    .slice(1)
    .map(({ thread }) => thread.row.state);
  return {
    fold,
    count: states.length,
    needYou: states.filter(threadWantsYou).length,
    working: states.filter((state) => state === "running").length,
    state: fold === "folded" ? rollUpFolderStatus([own, ...states]) : own,
  };
}

/** The open thread for the rows it changes: its own and those above it. */
function openThreadOf(
  thread: FolderSidebarThread,
  { selection, thread: open }: OpenThreadInList,
): OpenThread {
  const inOpenSpace =
    selection?.serverId === thread.serverId && selection.workspaceId === thread.workspaceId;
  const drawsIt = open.agentId === thread.id || open.ancestorIds.has(thread.id);
  return inOpenSpace && drawsIt ? open : NO_OPEN_THREAD;
}

export function drawFolderRows(input: DrawFolderRowsInput): DrawnFolderListRow[] {
  const { marks, rollups, projectNames } = input;
  const nameOf = (key: string | null) => (key === null ? "" : (projectNames.get(key) ?? ""));
  return input.rows.map((row) => {
    const { key, depth } = row;
    const level = depth + input.levelOffset;
    if (row.kind === "folder") {
      const { folder, pinned, collapsed, children } = row.node;
      const placeKey = marks.folders.get(folder.id) ?? null;
      const rollup = rollups.get(folder.id);
      return {
        kind: "folder",
        key,
        depth,
        level,
        placeKey,
        placeName: nameOf(placeKey),
        folder,
        pinned,
        collapsed,
        hasChildren: children.length > 0,
        state: rollup?.state ?? null,
        threadCount: rollup?.threadCount ?? 0,
        ...input.folderMenuFacts(folder.id),
      };
    }
    if (row.kind === "finished") {
      const { under: starterKey, threads, open } = row;
      return { kind: "finished", key, depth, level, starterKey, threads, open };
    }
    const { thread } = row.node;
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

export function createDrawnRowKeeper() {
  return createUnchangedKeeper<DrawnFolderListRow>({ keyOf: (row) => row.key, same: sameDrawnRow });
}
