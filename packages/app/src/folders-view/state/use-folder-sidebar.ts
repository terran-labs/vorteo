import { getThreadFolderLabel } from "@getpaseo/protocol/agent-labels";
import { useCallback, useMemo, useRef, useState } from "react";
import { useShallow } from "zustand/shallow";
import {
  createFolderSidebarActions,
  type FolderSidebarActions,
} from "@/folders-view/model/actions";
import { markDirectories, type DirectoryMarks } from "@/folders-view/model/directory-mark";
import { threadWantsYou } from "@/components/sidebar/thread-outline-model";
import { rollUpFolders, type FolderRollup } from "@/folders-view/model/rollup";
import { folderPlacesOf } from "@/folders-view/model/folder-places";
import { filterFolderTree } from "@/folders-view/model/project-filter";
import {
  buildFolderTree,
  finishedHelperFolds,
  flattenFolderTree,
  folderTreeEntries,
  folderViewThreadKey,
  type FolderTree,
  type FolderViewRow,
} from "@/folders-view/model/rows";
import { readTreeState, treeThreadEntry, type TreeState } from "@/folders-view/model/tree-wire";
import { useSidebarModel } from "@/components/sidebar/sidebar-model";
import { useThreadOrder } from "@/components/sidebar/thread-order";
import type {
  SidebarProjectEntry,
  SidebarWorkspaceEntry,
} from "@/hooks/sidebar-workspaces-view-model";
import { selectPendingArchiveAgentIds, usePendingArchiveState } from "@/hooks/use-archive-agent";
import { fileThreadInFolder, threadSpotsSupported } from "@/sidebar-folders/actions";
import { useSidebarFolderStore } from "@/sidebar-folders/store";
import { commitSidebarPatch } from "@/sidebar-state/local";
import { useSidebarSyncStatus } from "@/sidebar-state/use-sidebar-sync";
import { usePinnedThreadOptimisticStore } from "@/hooks/use-sidebar-thread-pins";
import { useSeenRunsStore } from "@/graph-runs/seen-runs";
import { useGraphRunLists } from "@/graph-runs/use-graph-runs";
import { useSessionStore, type Agent } from "@/stores/session-store";
import { STATUS_KEY_ORDER, type SidebarStatusKeyState } from "@/utils/sidebar-agent-state";
import { folderCreations } from "./create-before-file";
import { useIsDockedChrome } from "@/appearance/shape";
import { byThreadNeed, rollUpFolderStatus, threadNeedGroup } from "./folder-status";
import { chosenFolders } from "./folder-projects";
import { useFolderSummaries, type FolderSummaries } from "./folder-summaries";
import { withGraphRuns } from "./folder-view-runs";
import {
  folderPinnedThreads,
  sameFolderSidebarThread,
  toFolderSidebarThreads,
  type FolderSidebarThread,
} from "./folder-view-threads";
import { holdFolderSidebarActions } from "./held-actions";
import { createUnchangedKeeper } from "./keep-unchanged";
import { chooseFold } from "./choose-fold";
import { useDrawnTreeState } from "./use-drawn-tree-state";
import { isFolderSetupInFlight } from "./use-folder-setup";
import { newEditId } from "./edit-id";

interface FolderSidebarPresentation {
  rows: FolderViewRow<FolderSidebarThread>[];
  rollups: Map<string, FolderRollup<SidebarStatusKeyState>>;
  marks: DirectoryMarks;
  /** Each starter's finished threads, which the list folds into one line. */
  finished: ReturnType<typeof finishedHelperFolds>;
}

export interface FolderSidebar extends FolderSidebarPresentation {
  treeState: TreeState;
  /** The folders as drawn: without those a project filter leaves out. */
  tree: FolderTree<FolderSidebarThread>;
  /** Every folder, also while a filter is on: what edits, dialogs and folds work with. */
  everyFolder: FolderTree<FolderSidebarThread>;
  /** The folders a project filter leaves out of `tree`. */
  hiddenFolderIds: ReadonlySet<string>;
  /** What each folded folder says for everything in it, by folder id. */
  summaries: FolderSummaries;
  actions: FolderSidebarActions;
}

export function presentFolderSidebar(
  tree: FolderTree<FolderSidebarThread>,
  preferredPlaceKey: (folderId: string) => string | null,
  /** How many done threads under one starter it takes to fold them behind their line. */
  finishedMinimum?: number,
): FolderSidebarPresentation {
  return {
    rows: flattenFolderTree(tree),
    rollups: rollUpFolders(tree, {
      stateOf: (thread) => thread.row.state,
      wantsYou: threadWantsYou,
      rollUp: rollUpFolderStatus,
    }),
    marks: markDirectories(tree, preferredPlaceKey),
    finished: finishedHelperFolds(
      tree,
      (thread) => thread.row.state === "done" && !thread.ownerWait,
      finishedMinimum,
    ),
  };
}

/** Under a starter, what needs the owner comes first, then the newest: the order every status list follows. */
export function byNeedThenNewest(left: FolderSidebarThread, right: FolderSidebarThread): number {
  return (
    STATUS_KEY_ORDER.indexOf(left.row.state) - STATUS_KEY_ORDER.indexOf(right.row.state) ||
    right.row.enteredAt.getTime() - left.row.enteredAt.getTime() ||
    left.id.localeCompare(right.id)
  );
}

function createThreadKeeper() {
  return createUnchangedKeeper<FolderSidebarThread>({
    keyOf: folderViewThreadKey,
    same: sameFolderSidebarThread,
  });
}

/** The workspaces a Space's row also shows threads from, by Space key, as today's sidebar lists them. */
function managedWorkspaceIds(
  projects: readonly SidebarProjectEntry[],
): ReadonlyMap<string, readonly string[]> {
  const byKey = new Map<string, readonly string[]>();
  for (const project of projects) {
    for (const placement of project.workspaces) {
      if (placement.managedWorkspaceIds?.length) {
        byKey.set(placement.workspaceKey, placement.managedWorkspaceIds);
      }
    }
  }
  return byKey;
}

const NO_TOP_PINS: ReadonlySet<string> = new Set();

/**
 * The edits, which stay the same objects and read what is shown when they are used. A hook of its
 * own, because the React Compiler skips a hook that writes a ref while it renders.
 */
function useFolderSidebarActions(shown: {
  /** Every folder, so an edit under a project filter arranges a list as it does without one. */
  tree: FolderTree<FolderSidebarThread>;
  threads: readonly FolderSidebarThread[];
  onFolderMade: (folderId: string) => void;
}): FolderSidebarActions {
  const latest = useRef(shown);
  latest.current = shown;
  return useMemo(() => {
    const editable = createFolderSidebarActions({
      tree: () => readTreeState(useSidebarFolderStore.getState()),
      entries: (folderId) => folderTreeEntries(latest.current.tree, folderId),
      pinned: () => (latest.current.tree.pinsAtTop ? latest.current.tree.pinned : NO_TOP_PINS),
      keepsSpots: threadSpotsSupported,
      sorts: () => latest.current.tree.sorted,
      folderOfThread: (ref) =>
        latest.current.tree.folderOfThread.get(treeThreadEntry(ref.serverId, ref.threadId)) ?? null,
      labelOfThread(ref) {
        const agent = useSessionStore.getState().sessions[ref.serverId]?.agents.get(ref.threadId);
        return getThreadFolderLabel(agent?.labels) ?? null;
      },
      commit: (patch) => commitSidebarPatch(patch),
      fileThread(ref, folderId) {
        // Read when the label is written, which may be after a folder made here is sent: a
        // thread archived or relabelled meanwhile is filed from what it is then, or not at all.
        function liveThread() {
          return latest.current.threads.find(
            (candidate) =>
              candidate.serverId === ref.serverId &&
              candidate.id === ref.threadId &&
              !candidate.archived,
          );
        }
        if (!liveThread()) return null;
        return folderCreations.fileThread(folderId, () => {
          const thread = liveThread();
          if (!thread) return null;
          return fileThreadInFolder({
            thread: {
              serverId: ref.serverId,
              id: ref.threadId,
              labels: thread.labels,
              spaceId: thread.spaceId,
              projectKey: thread.projectKey,
            },
            folderId,
          });
        });
      },
      newId: newEditId,
      now: () => new Date().toISOString(),
    });
    const tracked: FolderSidebarActions = {
      ...editable,
      newFolder(input) {
        const folderId = editable.newFolder(input);
        if (folderId !== null) {
          folderCreations.noteCreated(folderId);
          latest.current.onFolderMade(folderId);
        }
        return folderId;
      },
      setFolderCollapsed(input) {
        chooseFold(input);
        return editable.setFolderCollapsed(input);
      },
    };
    return holdFolderSidebarActions(tracked, isFolderSetupInFlight);
  }, []);
}

const NONE_MADE: readonly string[] = [];

/**
 * The folders made here while this filter is on. They stay in view under it, so a new folder never
 * seems to vanish.
 */
function useFoldersMadeUnder(filterKey: string) {
  const [made, setMade] = useState({ filterKey, ids: NONE_MADE });
  const onFolderMade = useCallback(
    (folderId: string) =>
      setMade((current) => ({
        filterKey,
        ids: [...(current.filterKey === filterKey ? current.ids : NONE_MADE), folderId],
      })),
    [filterKey],
  );
  return { madeFolderIds: made.filterKey === filterKey ? made.ids : NONE_MADE, onFolderMade };
}

/** Works the folder sidebar out. `FolderSidebarProvider` calls it once for everything that draws it. */
export function useBuiltFolderSidebar({
  active,
  workspaceEntries,
}: {
  /** Off, no thread is read, so the project filter has nothing to go by and leaves every folder. */
  active: boolean;
  workspaceEntries: ReadonlyMap<string, SidebarWorkspaceEntry>;
}): FolderSidebar {
  const folderStore = useSidebarFolderStore(
    useShallow((state) => ({
      treeFolders: state.treeFolders,
      treeOrder: state.treeOrder,
      treeCollapsed: state.treeCollapsed,
      treePinned: state.treePinned,
      treeArchived: state.treeArchived,
      treeSpots: state.treeSpots,
      treeSetup: state.treeSetup,
      folderPlaces: state.folderPlaces,
      folderPlacesByServer: state.folderPlacesByServer,
      startingPlaces: state.startingPlaces,
      folderForward: state.folderForward,
    })),
  );
  const treeState = useMemo(() => readTreeState(folderStore), [folderStore]);
  const serverIds = useMemo(
    () => [...new Set(Array.from(workspaceEntries.values(), (entry) => entry.serverId))],
    [workspaceEntries],
  );
  const agentMaps = useSessionStore(
    useShallow((state) =>
      serverIds.map((id) => {
        const session = state.sessions[id];
        // Never draw a partial single-agent map before a full directory snapshot (cached or live)
        // arrives; missing parents would otherwise promote closed subagents into top-level threads.
        return session?.hasHydratedAgents || session?.hasAgentDirectorySnapshot
          ? session.agents
          : undefined;
      }),
    ),
  );
  const agentsByServer = useMemo(() => {
    const byServer = new Map<string, ReadonlyMap<string, Agent>>();
    serverIds.forEach((id, index) => {
      const agents = agentMaps[index];
      if (agents) byServer.set(id, agents);
    });
    return byServer;
  }, [agentMaps, serverIds]);
  const pendingState = usePendingArchiveState();
  const pendingArchiveByServer = useMemo(
    () => new Map(serverIds.map((id) => [id, selectPendingArchiveAgentIds(pendingState, id)])),
    [pendingState, serverIds],
  );
  const { allProjects, allWorkspaceEntriesByKey, resolvedProjectFilters } = useSidebarModel();
  const managedWorkspaceIdsByKey = useMemo(() => managedWorkspaceIds(allProjects), [allProjects]);
  const runsByServer = useGraphRunLists(serverIds);
  const seenRunKeys = useSeenRunsStore((state) => state.seen);
  const seenRuns = useMemo(() => new Set(seenRunKeys), [seenRunKeys]);
  const [keepUnchangedThreads] = useState(createThreadKeeper);
  // Docked (Strata) themes keep pinned items locked to the top of each list and keep their own
  // starter grouping. Standard themes have a dedicated Pinned section, so Threads orders and
  // drags pinned rows freely alongside every other row (including slot 0) and groups by need.
  const docked = useIsDockedChrome();
  const groupsByNeed = !docked;
  // The agent map is replaced by every update of any thread; most change nothing drawn here.
  const threads = useMemo(
    () =>
      keepUnchangedThreads(
        withGraphRuns({
          threads: toFolderSidebarThreads({
            agentsByServer,
            workspaceEntries,
            managedWorkspaceIdsByKey,
            pendingArchiveByServer,
            startedThreadsReadDone: groupsByNeed,
          }),
          runsByServer,
          seen: seenRuns,
        }),
      ),
    [
      agentsByServer,
      groupsByNeed,
      keepUnchangedThreads,
      managedWorkspaceIdsByKey,
      pendingArchiveByServer,
      runsByServer,
      seenRuns,
      workspaceEntries,
    ],
  );
  const pinOverrides = usePinnedThreadOptimisticStore((state) => state.overrides);
  const pinnedThreads = useMemo(
    () => folderPinnedThreads(threads, pinOverrides),
    [pinOverrides, threads],
  );
  const sortedOrder = useThreadOrder(threads);
  // A list the sidebar sorts goes by need as a starter's threads do, then by the chosen order: a
  // thread with something waiting for the owner, at any depth under it, first. A list the owner
  // arranged has no order here and stays as placed.
  const threadOrder = useMemo(
    () =>
      groupsByNeed && sortedOrder
        ? (left: FolderSidebarThread, right: FolderSidebarThread) =>
            threadNeedGroup(left) - threadNeedGroup(right) || sortedOrder(left, right)
        : sortedOrder,
    [groupsByNeed, sortedOrder],
  );
  // Until the Host says, a list is drawn as a current Host keeps it, so connecting moves nothing.
  const keepsSpots = useSidebarSyncStatus((state) => state.threadSpotSupport !== "unsupported");
  const drawnState = useDrawnTreeState(treeState);
  const everyFolder = useMemo(
    () =>
      buildFolderTree({
        tree: drawnState,
        threads,
        pinnedThreads,
        pinsAtTop: docked,
        threadOrder,
        helperOrder: groupsByNeed ? byThreadNeed : byNeedThenNewest,
        keepsSpots,
      }),
    [docked, drawnState, groupsByNeed, keepsSpots, pinnedThreads, threadOrder, threads],
  );
  const filterKey = JSON.stringify(resolvedProjectFilters);
  const { madeFolderIds, onFolderMade } = useFoldersMadeUnder(filterKey);
  const tree = useMemo(() => {
    if (!active || resolvedProjectFilters.length === 0) return everyFolder;
    const isChosen = chosenFolders({
      projects: allProjects,
      workspaceEntries: allWorkspaceEntriesByKey,
      chosenProjectKeys: resolvedProjectFilters,
      places: treeState,
    });
    return filterFolderTree(everyFolder, (id) => madeFolderIds.includes(id) || isChosen(id));
  }, [
    active,
    allProjects,
    allWorkspaceEntriesByKey,
    everyFolder,
    madeFolderIds,
    resolvedProjectFilters,
    treeState,
  ]);
  const hiddenFolderIds = useMemo(
    () => new Set([...everyFolder.folders.keys()].filter((id) => !tree.folders.has(id))),
    [everyFolder, tree],
  );
  const projectKeysByPlace = useMemo(() => {
    const byServer = new Map<string, Map<string, string>>();
    for (const entry of workspaceEntries.values()) {
      let byPath = byServer.get(entry.serverId);
      if (!byPath) {
        byPath = new Map();
        byServer.set(entry.serverId, byPath);
      }
      const { workspaceDirectory, projectRootPath, projectViewKey } = entry;
      if (!byPath.has(workspaceDirectory)) byPath.set(workspaceDirectory, projectViewKey);
      if (projectRootPath !== undefined && !byPath.has(projectRootPath)) {
        byPath.set(projectRootPath, projectViewKey);
      }
    }
    return byServer;
  }, [workspaceEntries]);
  const presentation = useMemo(
    () =>
      presentFolderSidebar(
        tree,
        (folderId) => {
          // The first machine whose directory is known here; one repository looks the same on each.
          for (const place of folderPlacesOf(treeState, folderId)) {
            const key = projectKeysByPlace.get(place.serverId)?.get(place.path);
            if (key !== undefined) return key;
          }
          return null;
        },
        // Grouped by need, every done thread goes behind the line, however few.
        groupsByNeed ? 1 : undefined,
      ),
    [groupsByNeed, tree, treeState, projectKeysByPlace],
  );

  const summaries = useFolderSummaries({
    tree,
    agentsByServer,
    pendingArchiveByServer,
    workspaceEntries,
  });
  const actions = useFolderSidebarActions({ tree: everyFolder, threads, onFolderMade });

  return { treeState, tree, everyFolder, hiddenFolderIds, ...presentation, summaries, actions };
}
