import { router } from "expo-router";
import {
  createElement,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import { create } from "zustand";
import { useShallow } from "zustand/shallow";
import { useToast } from "@/contexts/toast-context";
import type { ToastApi } from "@/components/toast-host";
import { useIsDockedChrome } from "@/appearance/shape";
import { useSidebarModel } from "@/components/sidebar/sidebar-model";
import { FolderMenu, ProjectFolderMenu } from "@/folders-view/dialogs/folder-menu";
import { spacesByFolderId } from "@/folders-view/dialogs/folder-menu-model";
import { NewButton } from "@/folders-view/dialogs/new-button";
import { tidyBlockedReason } from "@/folders-view/dialogs/tidy-dialog-model";
import { FOLDER_SAVE_FAILED, MOVE_UNDO_FAILED } from "@/folders-view/dialogs/words";
import { useFolderThreadFoldStore } from "@/folders-view/state/thread-fold-store";
import { useSidebarSubagentFoldStore } from "@/components/sidebar/thread-outline-model";
import { useSidebarThreadFoldStore } from "@/stores/sidebar-thread-fold-store";
import {
  setAllFoldersCollapsedPatch,
  type FolderSidebarActions,
} from "@/folders-view/model/actions";
import {
  folderViewThreadKey,
  threadsWithHelpers,
  type FolderTree,
  type FolderTreeFolderNode,
} from "@/folders-view/model/rows";
import { findTidyCandidates, type TidyPlan } from "@/folders-view/model/tidy";
import {
  readTreeState,
  treeContainerKey,
  treeFolderIdForProject,
  treeThreadEntry,
  type ThreadRef,
  type TreeState,
} from "@/folders-view/model/tree-wire";
import type {
  SidebarProjectEntry,
  SidebarWorkspaceEntry,
} from "@/hooks/sidebar-workspaces-view-model";
import {
  readThreadPinnedAtLabel,
  resolveEffectiveThreadPinnedAt,
  usePinnedThreadOptimisticStore,
} from "@/hooks/use-sidebar-thread-pins";
import { canCreateWorktreeForProjectKind } from "@/projects/host-projects";
import {
  readExecutionInstallation,
  readRetiredExecutionEnvironmentId,
} from "@/execution-installation/policy";
import { useHostFeature } from "@/runtime/host-features";
import { getHostRuntimeStore, useHosts } from "@/runtime/host-runtime";
import { useThreadFoldersSupported } from "@/sidebar-folders/actions";
import { useSidebarFolderStore } from "@/sidebar-folders/store";
import { commitSidebarPatch } from "@/sidebar-state/local";
import { useSidebarSyncStatus } from "@/sidebar-state/use-sidebar-sync";
import { useActiveWorkspaceSelection } from "@/stores/navigation-active-workspace-store";
import { useSessionStore } from "@/stores/session-store";
import { useWorkspace } from "@/stores/session-store-hooks";
import { useSidebarViewStore } from "@/stores/sidebar-view-store";
import { buildNewWorkspaceRoute } from "@/utils/host-routes";
import type { FolderSidebarThread } from "../state/folder-view-threads";
import { isDaemonFullyLoaded } from "../state/fully-loaded";
import { waitForSidebarSynced } from "../state/sidebar-acknowledgement";
import { keepTidyUndo, readLastTidyUndo } from "../state/tidy-undo-store";
import { isFolderSetupInFlight, whenFolderSetupSettled } from "../state/use-folder-setup";
import {
  FolderDialogHost,
  PausedEditsLine,
  showMoveUndo,
  TidyDoneToast,
  tidyReportLines,
  useTidyKept,
} from "./folder-dialog-host";
import {
  folderRequestHandlers,
  useFolderCollapseAllState,
  useFolderSidebarRequest,
  useFolderTidyNoticeState,
  useTidyNoticeDismissal,
} from "./folder-requests";
import {
  FolderThreadContextMenuBody,
  FolderThreadMenu,
  type FolderThreadFamily,
} from "./folder-thread-menu";
import type { FolderThreadMenuState } from "./folder-thread-line";
import { MoveThreadButton } from "./move-thread-button";
import { archiveAwareToasts, liveArchiveToasts, showHeld } from "./toast-wait";
import { undoLastTidy as runUndoLastTidy, type UndoLastTidyPorts } from "./undo-last-tidy";
import { placeDirectories, tidyBlock, type TidyBlock } from "./controls-model";
import {
  createTidyRunner,
  TIDY_UNDO_MS,
  type TidyEffects,
  type TidyRunPorts,
  type TidyRuns,
} from "./tidy-run";
import { FOLDER_KEPT, TIDY_NAMES_FAILED } from "./words";
import { newEditId } from "../state/edit-id";

function readLoaded(state: ReturnType<typeof useSessionStore.getState>) {
  return Object.fromEntries(
    Object.entries(state.sessions).map(([serverId, session]) => [
      serverId,
      isDaemonFullyLoaded(session),
    ]),
  );
}

function readOnlineKey(): string {
  const runtime = getHostRuntimeStore();
  const online: string[] = [];
  for (const { serverId } of runtime.getHosts()) {
    if (runtime.getSnapshot(serverId)?.connectionStatus === "online") online.push(serverId);
  }
  return online.sort().join("\n");
}

function readRetiredKey(): string {
  const ids = new Set<string>(getHostRuntimeStore().getRetiredServerIds());
  const fromGlobal = readRetiredExecutionEnvironmentId();
  if (fromGlobal) ids.add(fromGlobal);
  const installation = readExecutionInstallation("constraints");
  for (const env of installation?.environments ?? []) {
    if (env.kind === "container") ids.add(env.serverId);
  }
  for (const env of installation?.environments ?? []) {
    if (env.kind === "host") ids.delete(env.serverId);
  }
  return [...ids].sort().join("\n");
}

function subscribeRuntime(notify: () => void): () => void {
  return getHostRuntimeStore().subscribeAll(notify);
}

function subscribeHostList(notify: () => void): () => void {
  return getHostRuntimeStore().subscribeHostList(notify);
}

/** The tidies and Undos still settling, for the whole app: every runner shares this count. */
const useTidyRunning = create<{ active: number }>(() => ({ active: 0 }));

const tidyRuns: TidyRuns = {
  active: () => useTidyRunning.getState().active,
  begin: () => useTidyRunning.setState((state) => ({ active: state.active + 1 })),
  end: () => useTidyRunning.setState((state) => ({ active: Math.max(0, state.active - 1) })),
};

/** Why tidy cannot decide now, or null when it can. */
function useTidyBlock(setupInFlight: boolean): TidyBlock | null {
  const filtersActive = useSidebarViewStore(
    (state) =>
      state.hostFilters.length > 0 ||
      state.projectFilters.length > 0 ||
      state.labelFilter.labels.length > 0,
  );
  const setUp = useSidebarFolderStore(useShallow((state) => Object.keys(state.treeSetup ?? {})));
  const configured = useHosts();
  const configuredIds = useMemo(() => configured.map((host) => host.serverId), [configured]);
  const retiredKey = useSyncExternalStore(subscribeHostList, readRetiredKey, readRetiredKey);
  const retired = useMemo(
    () => new Set(retiredKey === "" ? [] : retiredKey.split("\n")),
    [retiredKey],
  );
  const loaded = useSessionStore(useShallow(readLoaded));
  const onlineKey = useSyncExternalStore(subscribeRuntime, readOnlineKey, readOnlineKey);
  const authority = useSidebarSyncStatus((state) => state.serverId);
  const threadFoldersSupported = useThreadFoldersSupported();
  const tidyRunning = useTidyRunning((state) => state.active > 0);
  return useMemo(() => {
    const online = new Set(onlineKey === "" ? [] : onlineKey.split("\n"));
    return tidyBlock({
      filtersActive,
      setupInFlight,
      tidyRunning,
      authorityReady: threadFoldersSupported && authority !== undefined && online.has(authority),
      configured: configuredIds,
      setUp,
      retired,
      online,
      loaded,
    });
  }, [
    authority,
    configuredIds,
    filtersActive,
    loaded,
    onlineKey,
    retired,
    setUp,
    setupInFlight,
    threadFoldersSupported,
    tidyRunning,
  ]);
}

/** The sidebar's New > Thread: the start sheet as the existing New control opens it, in a folder. */
function useStartThreadInFolder(onBeforeNavigate?: () => void) {
  const selection = useActiveWorkspaceSelection();
  const serverId = selection?.serverId ?? null;
  const workspace = useWorkspace(serverId, selection?.workspaceId ?? null);
  const multiplicity = useHostFeature(serverId, "workspaceMultiplicity");
  const useWorkspaceContext = Boolean(
    workspace && (multiplicity || canCreateWorktreeForProjectKind(workspace.projectKind)),
  );
  return useCallback(
    (parentId: string | null) => {
      onBeforeNavigate?.();
      const folder = parentId === null ? {} : { folderId: parentId };
      if (!serverId) {
        router.push(buildNewWorkspaceRoute(folder));
        return;
      }
      router.push(
        buildNewWorkspaceRoute(
          workspace && useWorkspaceContext
            ? {
                serverId,
                sourceDirectory: workspace.projectRootPath,
                projectId: workspace.projectId,
                ...folder,
              }
            : { serverId, ...folder },
        ),
      );
    },
    [onBeforeNavigate, serverId, useWorkspaceContext, workspace],
  );
}

/** A thread's daemon is not connected, so its title cannot be written now. */
export class ThreadDaemonOfflineError extends Error {
  readonly serverId: string;

  constructor(serverId: string) {
    super(`The daemon ${serverId} is not online.`);
    this.name = "ThreadDaemonOfflineError";
    this.serverId = serverId;
  }
}

const liveTidyEffects: TidyEffects = {
  commit: (patch) => commitSidebarPatch(patch),
  async setTitle(thread, title) {
    const snapshot = getHostRuntimeStore().getSnapshot(thread.serverId);
    if (snapshot?.connectionStatus !== "online" || !snapshot.client) {
      throw new ThreadDaemonOfflineError(thread.serverId);
    }
    await snapshot.client.updateAgent(thread.threadId, { name: title });
  },
};

function currentTitle(thread: ThreadRef): string | null {
  const agent = useSessionStore.getState().sessions[thread.serverId]?.agents.get(thread.threadId);
  return agent?.title ?? null;
}

function takesPlace({ serverId, threadId }: ThreadRef): boolean {
  const agent = useSessionStore.getState().sessions[serverId]?.agents.get(threadId);
  if (!agent || agent.archivedAt) return false;
  const pinnedAt = resolveEffectiveThreadPinnedAt({
    serverId,
    agentId: threadId,
    serverPinnedAt: readThreadPinnedAtLabel(agent.labels),
    overrides: usePinnedThreadOptimisticStore.getState().overrides,
  });
  return pinnedAt === null;
}

function isStoredFolder(folderId: string): boolean {
  return useSidebarFolderStore.getState().treeFolders?.[folderId] !== undefined;
}

function hostLabel(serverId: string): string {
  return (
    getHostRuntimeStore()
      .getHosts()
      .find((host) => host.serverId === serverId)?.label ?? serverId
  );
}

/** The live ports the tidy runner and Settings' "Undo last tidy" share. */
const liveUndoPorts: UndoLastTidyPorts = {
  effects: liveTidyEffects,
  waitForAnswer: waitForSidebarSynced,
  isStored: isStoredFolder,
  currentTitle,
  takesPlace,
  readState: () => readTreeState(useSidebarFolderStore.getState()),
  newEditId,
  whenSetupSettled: whenFolderSetupSettled,
  dropUndo(at) {
    if (readLastTidyUndo()?.at === at) keepTidyUndo(null);
  },
  runs: tidyRuns,
  readKept: readLastTidyUndo,
};

function tidyRunPorts(toast: ToastApi, actions: FolderSidebarActions): TidyRunPorts {
  // Every message waits behind a thread archive's Undo, in the order it was asked for.
  const messages = archiveAwareToasts(toast);
  return {
    effects: {
      ...liveTidyEffects,
      commit(patch) {
        // The removal goes the way of every folder edit, so no thread around it changes places.
        if (patch.removeExpecting === undefined) liveTidyEffects.commit(patch);
        else if (!actions.removeFolders(patch)) throw new Error("The folder edits are on hold");
      },
    },
    waitForAnswer: liveUndoPorts.waitForAnswer,
    isStored: liveUndoPorts.isStored,
    currentTitle: liveUndoPorts.currentTitle,
    takesPlace: liveUndoPorts.takesPlace,
    readState: liveUndoPorts.readState,
    newEditId: liveUndoPorts.newEditId,
    whenSetupSettled: liveUndoPorts.whenSetupSettled,
    keepUndo: keepTidyUndo,
    dropUndo: liveUndoPorts.dropUndo,
    showDone(at, onUndo) {
      useTidyKept.setState({ at, kept: 0, namesFailed: false });
      const held = showHeld(liveArchiveToasts(), () =>
        toast.show(createElement(TidyDoneToast, { at, onUndo }), { durationMs: TIDY_UNDO_MS }),
      );
      return {
        dismiss: held.dismiss,
        // Still waiting behind an archive's Undo counts as shown: the report goes into it.
        isShown: () => held.waiting() || useTidyKept.getState().shown === at,
        report(kept, namesFailed) {
          useTidyKept.setState({ at, kept, namesFailed });
        },
      };
    },
    notify(message) {
      switch (message.kind) {
        case "save-failed":
          messages.error(FOLDER_SAVE_FAILED);
          return;
        case "undo-failed":
          messages.error(MOVE_UNDO_FAILED);
          return;
        case "names-failed":
          messages.error(TIDY_NAMES_FAILED);
          return;
        case "report": {
          const report = tidyReportLines(message.kept, message.namesFailed);
          if (report === null) return;
          if (message.namesFailed) messages.error(report);
          else messages.show(report);
        }
      }
    },
    runs: tidyRuns,
  };
}

/** Whether a tidy or an Undo is still settling anywhere in the app. */
export function useTidySettling(): boolean {
  return useTidyRunning((state) => state.active > 0);
}

/**
 * Settings' "Undo last tidy": puts back the kept record by the runner's Undo rule. No dialog is
 * needed, so the sidebar need not be open.
 */
export function undoLastTidy(): Promise<"done" | "nothing" | "failed"> {
  return runUndoLastTidy(liveUndoPorts);
}

/** A removal is only sent: the Host keeps a folder that changed. Say so once it has answered. */
function removeAndReport(
  actions: FolderSidebarActions,
  folderId: string,
  toast: ToastApi,
): boolean {
  const answer = waitForSidebarSynced();
  const sent = actions.removeFolder(folderId);
  if (!sent) {
    answer.stop();
    return false;
  }
  void answer.acknowledged.then((answered) => {
    if (answered && isStoredFolder(folderId)) archiveAwareToasts(toast).show(FOLDER_KEPT);
    return undefined;
  });
  return true;
}

interface FolderRequestControlsInput {
  treeState: TreeState;
  tree: FolderTree<FolderSidebarThread>;
  actions: FolderSidebarActions;
  setupInFlight: boolean;
  /** Every Project, filtered or not, so a Project's folder offers its settings under a filter. */
  projects: readonly SidebarProjectEntry[];
  projectNames: ReadonlyMap<string, string>;
  onBeforeNavigate?: () => void;
}

export interface FolderRequestControls {
  renderFolderMenu: (
    node: FolderTreeFolderNode<FolderSidebarThread>,
    state?: { open: boolean; onOpenChange: (open: boolean) => void },
  ) => ReactNode;
  renderNewButton: (parentId: string | null) => ReactNode;
  renderThreadMenu: (
    thread: FolderSidebarThread,
    title: string,
    state: FolderThreadMenuState,
  ) => ReactNode;
  renderThreadContextMenu: (
    thread: FolderSidebarThread,
    title: string,
  ) => { content: ReactNode; workspace?: SidebarWorkspaceEntry; width?: number };
  /** The tidy notice and the paused-edits line, drawn under the top New button. */
  notices: ReactNode;
}

/** Each thread's place among the threads drawn with it: what it holds and what it is under. */
function folderThreadFamilies(
  tree: FolderTree<FolderSidebarThread>,
): Map<string, FolderThreadFamily> {
  const families = new Map<string, FolderThreadFamily>();
  for (const [key, { node }] of threadsWithHelpers(tree)) {
    families.set(key, { ...families.get(key), threadKey: key, holdsThreads: true });
    for (const helper of node.helpers) {
      families.set(helper.key, {
        ...families.get(helper.key),
        threadKey: helper.key,
        starter: { title: node.thread.title?.trim() ?? "" },
      });
    }
  }
  return families;
}

/** A failed edit's error toast, except while a set-up holds edits: the paused line says why. */
function useEditFailedToast(): () => void {
  const toast = useToast();
  return useCallback(() => {
    if (isFolderSetupInFlight()) return;
    archiveAwareToasts(toast).error(FOLDER_SAVE_FAILED);
  }, [toast]);
}

/**
 * The list's controls: the folder menu, the New buttons, a thread's Move to folder and the notices.
 * They only open requests; the one dialog host draws the dialogs.
 */
export function useFolderRequestControls({
  treeState,
  tree,
  actions,
  setupInFlight,
  projects,
  projectNames,
  onBeforeNavigate,
}: FolderRequestControlsInput): FolderRequestControls {
  const toast = useToast();
  const open = useFolderSidebarRequest((state) => state.open);
  const startThread = useStartThreadInFolder(onBeforeNavigate);
  const handlers = useMemo(() => folderRequestHandlers({ open, startThread }), [open, startThread]);
  const threadFoldersSupported = useThreadFoldersSupported();
  const tidyBlocked = useTidyBlock(setupInFlight);
  const tidyReady = tidyBlocked === null;
  const dismissed = useTidyNoticeDismissal((state) => state.dismissed);
  const tidyCount = useMemo(
    () =>
      tidyReady && !dismissed
        ? findTidyCandidates(tree, treeState, { complete: tidyReady }).length
        : 0,
    [dismissed, tidyReady, tree, treeState],
  );
  // Named only when tidy would otherwise have folders to offer from the lists it has.
  const tidyWaitsFor = useMemo(() => {
    if (dismissed || tidyBlocked?.kind !== "daemons-offline") return null;
    if (findTidyCandidates(tree, treeState, { complete: true }).length === 0) return null;
    return tidyBlocked.serverIds.map(hostLabel);
  }, [dismissed, tidyBlocked, tree, treeState]);
  const publishTidyNotice = useFolderTidyNoticeState((state) => state.publish);
  const clearTidyNotice = useFolderTidyNoticeState((state) => state.clear);
  useEffect(() => {
    publishTidyNotice({ count: tidyCount, waitsFor: tidyWaitsFor });
  }, [publishTidyNotice, tidyCount, tidyWaitsFor]);
  useEffect(() => () => clearTidyNotice(), [clearTidyNotice]);
  const collapseAllSummary = useMemo(() => {
    const collapsibleIds: string[] = [];
    let anyExpanded = false;
    for (const node of tree.folders.values()) {
      if (node.children.length > 0) {
        collapsibleIds.push(node.folder.id);
        if (!node.collapsed) anyExpanded = true;
      }
    }
    return { collapsibleIds, anyExpanded };
  }, [tree.folders]);
  const latestTree = useRef(tree);
  latestTree.current = tree;
  const setAllFoldersCollapsed = useCallback(
    (collapsed: boolean) => {
      if (isFolderSetupInFlight()) return;
      const patch = setAllFoldersCollapsedPatch(
        readTreeState(useSidebarFolderStore.getState()),
        collapseAllSummary.collapsibleIds,
        collapsed,
      );
      if (patch) commitSidebarPatch(patch);
      useSidebarSubagentFoldStore.getState().setAllOverrides(!collapsed);
      const folds = useFolderThreadFoldStore.getState();
      if (collapsed) folds.foldAll();
      else folds.unfold([...threadsWithHelpers(latestTree.current).keys()]);
      if (collapsed) {
        useSidebarThreadFoldStore.getState().clearAllWorkspaceThreads();
      }
    },
    [collapseAllSummary.collapsibleIds],
  );
  const publishCollapseAll = useFolderCollapseAllState((state) => state.publish);
  const clearCollapseAll = useFolderCollapseAllState((state) => state.clear);
  useEffect(() => {
    publishCollapseAll({
      collapsibleFolderIds: collapseAllSummary.collapsibleIds,
      anyExpanded: collapseAllSummary.anyExpanded,
      setAllCollapsed: setAllFoldersCollapsed,
    });
  }, [
    collapseAllSummary.anyExpanded,
    collapseAllSummary.collapsibleIds,
    publishCollapseAll,
    setAllFoldersCollapsed,
  ]);
  useEffect(() => () => clearCollapseAll(), [clearCollapseAll]);
  const onFailed = useEditFailedToast();
  const menuActions = useMemo<FolderSidebarActions>(
    () => ({
      ...actions,
      removeFolder: (folderId) => removeAndReport(actions, folderId, toast),
    }),
    [actions, toast],
  );

  const projectOfFolder = useMemo(
    () => new Map(projects.map((project) => [treeFolderIdForProject(project.viewKey), project])),
    [projects],
  );

  // Every Space, filtered or not: a folder is drawn whatever the filter, so its menu is too.
  const { allWorkspaceEntriesByKey } = useSidebarModel();
  const spaceFolders = useMemo(
    () => spacesByFolderId(allWorkspaceEntriesByKey.values()),
    [allWorkspaceEntriesByKey],
  );
  const workspaceBySpaceKey = useMemo(() => {
    const map = new Map<string, SidebarWorkspaceEntry>();
    for (const entry of allWorkspaceEntriesByKey.values()) {
      map.set(`${entry.serverId}:${entry.workspaceId}`, entry);
    }
    return map;
  }, [allWorkspaceEntriesByKey]);
  const renderFolderMenu = useCallback(
    (
      node: FolderTreeFolderNode<FolderSidebarThread>,
      state?: { open: boolean; onOpenChange: (open: boolean) => void },
    ) => {
      const menu = {
        node,
        hasPlace: treeState.folderPlaces[node.folder.id] !== undefined,
        actions: menuActions,
        onRequest: handlers.onMenuRequest,
        onFailed,
        space: spaceFolders.get(node.folder.id),
        open: state?.open,
        onOpenChange: state?.onOpenChange,
      };
      const project = projectOfFolder.get(node.folder.id);
      return project ? <ProjectFolderMenu {...menu} project={project} /> : <FolderMenu {...menu} />;
    },
    [handlers, menuActions, onFailed, projectOfFolder, spaceFolders, treeState.folderPlaces],
  );
  const renderNewButton = useCallback(
    (parentId: string | null) => <NewButton parentId={parentId} onNew={handlers.onNew} />,
    [handlers],
  );
  const threadSorter = useCallback(
    (thread: FolderSidebarThread) => {
      const ref = { serverId: thread.serverId, threadId: thread.id };
      const entry = treeThreadEntry(ref.serverId, ref.threadId);
      const container = treeContainerKey(tree.folderOfThread.get(entry) ?? null);
      // A pinned thread stands first whatever its spot; the spot waits until it is unpinned.
      if (tree.pinned.has(entry) || treeState.treeSpots[entry]?.container !== container)
        return undefined;
      return () => {
        if (!actions.sortThread(ref)) onFailed();
      };
    },
    [actions, onFailed, tree, treeState.treeSpots],
  );
  const docked = useIsDockedChrome();
  const threadFamilies = useMemo(() => folderThreadFamilies(tree), [tree]);
  const renderThreadMenu = useCallback(
    (thread: FolderSidebarThread, title: string, state: FolderThreadMenuState) => {
      if (thread.archived) return null;
      if (docked) {
        return threadFoldersSupported ? (
          <MoveThreadButton
            serverId={thread.serverId}
            threadId={thread.id}
            title={title}
            onMove={handlers.onMoveThread}
          />
        ) : null;
      }
      const workspace = workspaceBySpaceKey.get(`${thread.serverId}:${thread.spaceId}`);
      const projectKey = thread.projectKey ?? workspace?.projectViewKey ?? null;
      const projectName = projectKey ? (projectNames.get(projectKey) ?? "") : "";
      const family = threadFamilies.get(folderViewThreadKey(thread));
      return (
        <FolderThreadMenu
          serverId={thread.serverId}
          threadId={thread.id}
          title={title}
          workspace={workspace}
          projectKey={projectKey}
          projectName={projectName}
          canMoveToFolder={threadFoldersSupported && !family?.starter}
          onMoveToFolder={handlers.onMoveThread}
          onSortAutomatically={family?.starter ? undefined : threadSorter(thread)}
          family={family}
          open={state.open}
          onOpenChange={state.onOpenChange}
        />
      );
    },
    [
      docked,
      handlers,
      projectNames,
      threadFamilies,
      threadFoldersSupported,
      threadSorter,
      workspaceBySpaceKey,
    ],
  );
  const renderThreadContextMenu = useCallback(
    (thread: FolderSidebarThread, title: string) => {
      const workspace = workspaceBySpaceKey.get(`${thread.serverId}:${thread.spaceId}`);
      const projectKey = thread.projectKey ?? workspace?.projectViewKey ?? null;
      const projectName = projectKey ? (projectNames.get(projectKey) ?? "") : "";
      const family = threadFamilies.get(folderViewThreadKey(thread));
      return {
        workspace,
        width: workspace ? 260 : 220,
        content: (
          <FolderThreadContextMenuBody
            serverId={thread.serverId}
            threadId={thread.id}
            title={title}
            workspace={workspace}
            projectKey={projectKey}
            projectName={projectName}
            canMoveToFolder={threadFoldersSupported && !thread.archived && !family?.starter}
            onMoveToFolder={handlers.onMoveThread}
            onSortAutomatically={family?.starter ? undefined : threadSorter(thread)}
            family={family}
          />
        ),
      };
    },
    [
      handlers,
      projectNames,
      threadFamilies,
      threadFoldersSupported,
      threadSorter,
      workspaceBySpaceKey,
    ],
  );
  const notices = useMemo(() => (setupInFlight ? <PausedEditsLine /> : null), [setupInFlight]);
  return {
    renderFolderMenu,
    renderNewButton,
    renderThreadMenu,
    renderThreadContextMenu,
    notices,
  };
}

interface FolderDialogHostInput {
  treeState: TreeState;
  tree: FolderTree<FolderSidebarThread>;
  actions: FolderSidebarActions;
  workspaceEntries: ReadonlyMap<string, SidebarWorkspaceEntry>;
  setupInFlight: boolean;
}

/**
 * The folder sidebar's one dialog host: the dialog the open request asks for, its Undo toasts and
 * tidy's run. Drawn once for the whole sidebar, so one request opens one dialog.
 */
export function useFolderDialogHost({
  treeState,
  tree,
  actions,
  workspaceEntries,
  setupInFlight,
}: FolderDialogHostInput): ReactNode {
  const toast = useToast();
  const request = useFolderSidebarRequest((state) => state.request);
  const close = useFolderSidebarRequest((state) => state.close);
  const threadFoldersSupported = useThreadFoldersSupported();
  const tidyBlocked = useTidyBlock(setupInFlight);
  const onFailed = useEditFailedToast();
  const onMoved = useCallback(
    (result: { undo: () => Promise<boolean> }) => showMoveUndo(toast, result),
    [toast],
  );
  const tidyRunner = useMemo(
    () => createTidyRunner(tidyRunPorts(toast, actions)),
    [actions, toast],
  );
  const onTidyApply = useCallback(
    (plan: TidyPlan): "started" | "busy" => {
      // Asked before the run, so the dialog answers at once instead of when the tidy settles.
      if (tidyRuns.active() > 0) return "busy";
      void tidyRunner.run(plan).catch(() => archiveAwareToasts(toast).error(FOLDER_SAVE_FAILED));
      return "started";
    },
    [tidyRunner, toast],
  );
  const blockedReason = useMemo(() => tidyBlockedReason(tidyBlocked, hostLabel), [tidyBlocked]);
  const directories = useMemo(
    () => placeDirectories(workspaceEntries, hostLabel),
    [workspaceEntries],
  );
  return (
    <FolderDialogHost
      request={request}
      treeState={treeState}
      tree={tree}
      actions={actions}
      directories={directories}
      threadMovesOffered={threadFoldersSupported}
      tidyReady={tidyBlocked === null}
      onClose={close}
      onFailed={onFailed}
      onMoved={onMoved}
      tidyBlockedReason={blockedReason}
      onTidyApply={onTidyApply}
    />
  );
}
