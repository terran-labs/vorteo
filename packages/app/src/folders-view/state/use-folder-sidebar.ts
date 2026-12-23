import { getThreadFolderLabel } from "@getpaseo/protocol/agent-labels";
import { useMemo, useRef } from "react";
import { useShallow } from "zustand/shallow";
import { useStoreWithEqualityFn } from "zustand/traditional";
import {
  createFolderSidebarActions,
  type FolderSidebarActions,
} from "@/folders-view/model/actions";
import { markDirectories, type DirectoryMarks } from "@/folders-view/model/directory-mark";
import { rollUpFolders, type FolderRollup } from "@/folders-view/model/rollup";
import {
  buildFolderTree,
  finishedHelperFolds,
  flattenFolderTree,
  folderTreeEntries,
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
import { useSessionStore, type Agent } from "@/stores/session-store";
import { STATUS_KEY_ORDER, type SidebarStatusKeyState } from "@/utils/sidebar-agent-state";
import { folderCreations } from "./create-before-file";
import { rollUpFolderStatus } from "./folder-status";
import {
  folderPinnedThreads,
  toFolderSidebarThreads,
  type FolderSidebarThread,
} from "./folder-view-threads";
import { holdFolderSidebarActions } from "./held-actions";
import { isFolderSetupInFlight } from "./use-folder-setup";
import { newEditId } from "./edit-id";

interface FolderSidebarPresentation {
  rows: FolderViewRow<FolderSidebarThread>[];
  rollups: Map<string, FolderRollup<SidebarStatusKeyState>>;
  marks: DirectoryMarks;
  /** Each starter's finished threads, which the list folds into one line. */
  finished: ReturnType<typeof finishedHelperFolds>;
}

interface FolderSidebar extends FolderSidebarPresentation {
  treeState: TreeState;
  tree: FolderTree<FolderSidebarThread>;
  actions: FolderSidebarActions;
}

export function presentFolderSidebar(
  tree: FolderTree<FolderSidebarThread>,
  preferredPlaceKey: (folderId: string) => string | null,
): FolderSidebarPresentation {
  return {
    rows: flattenFolderTree(tree),
    rollups: rollUpFolders(tree, {
      stateOf: (thread) => thread.row.state,
      rollUp: rollUpFolderStatus,
    }),
    marks: markDirectories(tree, preferredPlaceKey),
    finished: finishedHelperFolds(tree, (thread) => thread.row.state === "done"),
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

function sameAgentMaps(
  left: (ReadonlyMap<string, Agent> | undefined)[],
  right: (ReadonlyMap<string, Agent> | undefined)[],
): boolean {
  return left.length === right.length && left.every((agents, index) => agents === right[index]);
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

export function useFolderSidebar({
  workspaceEntries,
}: {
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
      startingPlaces: state.startingPlaces,
      folderForward: state.folderForward,
    })),
  );
  const treeState = useMemo(() => readTreeState(folderStore), [folderStore]);
  const serverIds = useMemo(
    () => [...new Set(Array.from(workspaceEntries.values(), (entry) => entry.serverId))],
    [workspaceEntries],
  );
  const agentMaps = useStoreWithEqualityFn(
    useSessionStore,
    (state) =>
      serverIds.map((id) => {
        const session = state.sessions[id];
        // Never draw a partial or cached agent map before the host's agent directory hydrates;
        // missing parents would otherwise promote closed subagents into top-level threads.
        return session?.hasHydratedAgents ? session.agents : undefined;
      }),
    sameAgentMaps,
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
  const { allProjects } = useSidebarModel();
  const managedWorkspaceIdsByKey = useMemo(() => managedWorkspaceIds(allProjects), [allProjects]);
  const threads = useMemo(
    () =>
      toFolderSidebarThreads({
        agentsByServer,
        workspaceEntries,
        managedWorkspaceIdsByKey,
        pendingArchiveByServer,
      }),
    [agentsByServer, managedWorkspaceIdsByKey, pendingArchiveByServer, workspaceEntries],
  );
  const pinOverrides = usePinnedThreadOptimisticStore((state) => state.overrides);
  const pinnedThreads = useMemo(
    () => folderPinnedThreads(threads, pinOverrides),
    [pinOverrides, threads],
  );
  const threadOrder = useThreadOrder(threads);
  // Until the Host says, a list is drawn as a current Host keeps it, so connecting moves nothing.
  const keepsSpots = useSidebarSyncStatus((state) => state.threadSpotSupport !== "unsupported");
  const tree = useMemo(
    () =>
      buildFolderTree({
        tree: treeState,
        threads,
        pinnedThreads,
        threadOrder,
        helperOrder: byNeedThenNewest,
        keepsSpots,
      }),
    [keepsSpots, pinnedThreads, threadOrder, treeState, threads],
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
      presentFolderSidebar(tree, (folderId) => {
        const place = treeState.folderPlaces[folderId];
        if (!place) return null;
        return projectKeysByPlace.get(place.serverId)?.get(place.path) ?? null;
      }),
    [tree, treeState.folderPlaces, projectKeysByPlace],
  );

  const latest = useRef({ tree, threads });
  latest.current = { tree, threads };
  const actions = useMemo(() => {
    const editable = createFolderSidebarActions({
      tree: () => readTreeState(useSidebarFolderStore.getState()),
      entries: (folderId) => folderTreeEntries(latest.current.tree, folderId),
      pinned: () => latest.current.tree.pinned,
      keepsSpots: threadSpotsSupported,
      sortsAroundSpots: () => latest.current.tree.sorted && threadSpotsSupported(),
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
        if (folderId !== null) folderCreations.noteCreated(folderId);
        return folderId;
      },
    };
    return holdFolderSidebarActions(tracked, isFolderSetupInFlight);
  }, []);

  return { treeState, tree, ...presentation, actions };
}
