import { router } from "expo-router";
import {
  createElement,
  useCallback,
  useEffect,
  useMemo,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import { create } from "zustand";
import { useShallow } from "zustand/shallow";
import { useToast } from "@/contexts/toast-context";
import type { ToastApi } from "@/components/toast-host";
import { readThemeChrome, useIsDockedChrome } from "@/appearance/shape";
import { useSidebarModel } from "@/components/sidebar/sidebar-model";
import { FolderMenu, type FolderMenuState } from "@/folders-view/dialogs/folder-menu";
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
import { threadsWithHelpers, type FolderTree } from "@/folders-view/model/rows";
import { folderPlacesOf } from "@/folders-view/model/folder-places";
import { canStopRun } from "@/graph-runs/model";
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
import { useStableEvent } from "@/hooks/use-stable-event";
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
import { chooseFold } from "../state/choose-fold";
import type { FolderSidebarThread } from "../state/folder-view-threads";
import { isDaemonFullyLoaded } from "../state/fully-loaded";
import { waitForSidebarSynced } from "../state/sidebar-acknowledgement";
import { keepTidyUndo, readLastTidyUndo } from "../state/tidy-undo-store";
import { isFolderSetupInFlight, whenFolderSetupSettled } from "../state/use-folder-setup";
import type { DrawnThreadRow, FolderMenuFacts, FolderMenuRow } from "./drawn-rows";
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
import { GraphRunContextMenuBody, GraphRunMenu } from "./graph-run-menu";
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
export function useStartThreadInFolder(onBeforeNavigate?: () => void) {
  const selection = useActiveWorkspaceSelection();
  const serverId = selection?.serverId ?? null;
  const workspace = useWorkspace(serverId, selection?.workspaceId ?? null);
  const multiplicity = useHostFeature(serverId, "workspaceMultiplicity");
  const useWorkspaceContext = Boolean(
    workspace && (multiplicity || canCreateWorktreeForProjectKind(workspace.projectKind)),
  );
  // Read when pressed: a callback that changed with the open Space redrew every row at each switch.
  return useStableEvent((parentId: string | null) => {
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
  });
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

function pinsAtTopNow(): boolean {
  return readThemeChrome() === "docked";
}

function takesPlace({ serverId, threadId }: ThreadRef): boolean {
  const agent = useSessionStore.getState().sessions[serverId]?.agents.get(threadId);
  if (!agent || agent.archivedAt) return false;
  if (!pinsAtTopNow()) return true;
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
  pinsAtTop: pinsAtTopNow,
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
    pinsAtTop: liveUndoPorts.pinsAtTop,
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

interface FolderRowControlsInput {
  treeState: TreeState;
  tree: FolderTree<FolderSidebarThread>;
  actions: FolderSidebarActions;
  /** Every Project, filtered or not, so a Project's folder offers its settings under a filter. */
  projects: readonly SidebarProjectEntry[];
  onBeforeNavigate?: () => void;
}

interface FolderRequestControlsInput extends FolderRowControlsInput {
  setupInFlight: boolean;
}

/** What one row offers, wherever it is drawn: its menus, its New button and what they depend on. */
export interface FolderRowControls {
  /** What each row's menu depends on, which the list keeps with the row. */
  folderMenuFacts: (folderId: string) => FolderMenuFacts;
  isPlacedByHand: (thread: FolderSidebarThread) => boolean;
  /** The title of the thread a row is drawn under, or null for a row of its own. */
  starterTitleOf: (threadKey: string) => string | null;
  renderFolderMenu: (row: FolderMenuRow, state?: FolderMenuState) => ReactNode;
  renderNewButton: (parentId: string | null) => ReactNode;
  renderThreadMenu: (row: DrawnThreadRow, title: string, state: FolderThreadMenuState) => ReactNode;
  renderThreadContextMenu: (
    row: DrawnThreadRow,
    title: string,
  ) => { content: ReactNode; width?: number };
}

export interface FolderRequestControls extends FolderRowControls {
  /** The tidy notice and the paused-edits line, drawn under the top New button. */
  notices: ReactNode;
}

/** The title of each thread's starter, for the threads drawn under one. */
function starterTitles(tree: FolderTree<FolderSidebarThread>): ReadonlyMap<string, string> {
  const titles = new Map<string, string>();
  for (const { node } of threadsWithHelpers(tree).values()) {
    for (const helper of node.helpers) titles.set(helper.key, node.thread.title?.trim() ?? "");
  }
  return titles;
}

/** A thread's place among the threads drawn with it: what it holds and what it is under. */
function threadFamily({
  key,
  fold,
  count,
  starterTitle,
}: DrawnThreadRow): FolderThreadFamily | undefined {
  if (fold === null && starterTitle === null) return undefined;
  return {
    threadKey: key,
    foldsOut: fold !== null,
    startedNone: count === 0,
    canFocus: count > 0,
    starter: starterTitle === null ? undefined : { title: starterTitle },
  };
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
 * The list's controls: every row's own (`useFolderRowControls`) and the notices. It also tells the
 * sidebar around the list what can be tidied and folded, so only the one list calls it.
 */
export function useFolderRequestControls({
  setupInFlight,
  ...input
}: FolderRequestControlsInput): FolderRequestControls {
  const { treeState, tree } = input;
  const rowControls = useFolderRowControls(input);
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
  // The same function for the list's whole life: the sidebar around the list follows it, and would
  // draw again for every thread update if it changed with the tree.
  const setAllFoldersCollapsed = useStableEvent((collapsed: boolean) => {
    if (isFolderSetupInFlight()) return;
    // What this device lays over the saved folds would otherwise keep its folders as they are.
    collapseAllSummary.collapsibleIds.forEach((folderId) => chooseFold({ folderId, collapsed }));
    const patch = setAllFoldersCollapsedPatch(
      readTreeState(useSidebarFolderStore.getState()),
      collapseAllSummary.collapsibleIds,
      collapsed,
    );
    if (patch) commitSidebarPatch(patch);
    useSidebarSubagentFoldStore.getState().setAllOverrides(!collapsed);
    const folds = useFolderThreadFoldStore.getState();
    if (collapsed) folds.foldAll();
    else folds.unfold([...threadsWithHelpers(tree).keys()]);
    if (collapsed) {
      useSidebarThreadFoldStore.getState().clearAllWorkspaceThreads();
    }
  });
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
  const notices = useMemo(() => (setupInFlight ? <PausedEditsLine /> : null), [setupInFlight]);
  return { ...rowControls, notices };
}

/**
 * What a row of the folder sidebar offers, in the list or in the Pinned section: the folder menu,
 * the New button and a thread's menus. They only open requests; the one dialog host draws the
 * dialogs.
 */
export function useFolderRowControls({
  treeState,
  tree,
  actions,
  projects,
  onBeforeNavigate,
}: FolderRowControlsInput): FolderRowControls {
  const toast = useToast();
  const open = useFolderSidebarRequest((state) => state.open);
  const startThread = useStartThreadInFolder(onBeforeNavigate);
  const handlers = useMemo(() => folderRequestHandlers({ open, startThread }), [open, startThread]);
  const threadFoldersSupported = useThreadFoldersSupported();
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
  const folderMenuFacts = useCallback(
    (folderId: string): FolderMenuFacts => ({
      hasPlace: folderPlacesOf(treeState, folderId).length > 0,
      project: projectOfFolder.get(folderId),
      space: spaceFolders.get(folderId),
    }),
    [projectOfFolder, spaceFolders, treeState],
  );
  const renderFolderMenu = useCallback(
    (
      {
        project,
        space,
        hasPlace,
        folder,
        pinned,
        hasChildren,
        collapsed,
        includeNewThread,
      }: FolderMenuRow,
      state?: FolderMenuState,
    ) => (
      <FolderMenu
        folder={folder}
        pinned={pinned}
        hasPlace={hasPlace}
        hasChildren={hasChildren}
        collapsed={collapsed}
        actions={menuActions}
        onRequest={handlers.onMenuRequest}
        onNew={handlers.onNew}
        includeNewThread={includeNewThread}
        onFailed={onFailed}
        project={project}
        space={space}
        state={state}
      />
    ),
    [handlers, menuActions, onFailed],
  );
  const renderNewButton = useCallback(
    (parentId: string | null) => <NewButton parentId={parentId} onNew={handlers.onNew} />,
    [handlers],
  );
  const { treeSpots } = treeState;
  const isPlacedByHand = useCallback(
    ({ serverId, id }: FolderSidebarThread) => {
      const entry = treeThreadEntry(serverId, id);
      // When pins stay at the top (docked themes), a pinned thread stands first whatever its spot;
      // the spot waits until it is unpinned. On standard themes, pinned threads use spots normally.
      if (tree.pinsAtTop && tree.pinned.has(entry)) return false;
      const container = treeContainerKey(tree.folderOfThread.get(entry) ?? null);
      return treeSpots[entry]?.container === container;
    },
    [tree, treeSpots],
  );
  const sortAutomatically = useCallback(
    ({ thread, placedByHand, starterTitle }: DrawnThreadRow) => {
      if (!placedByHand || starterTitle !== null) return undefined;
      return () => {
        if (!actions.sortThread({ serverId: thread.serverId, threadId: thread.id })) onFailed();
      };
    },
    [actions, onFailed],
  );
  const docked = useIsDockedChrome();
  const starters = useMemo(() => starterTitles(tree), [tree]);
  const starterTitleOf = useCallback((key: string) => starters.get(key) ?? null, [starters]);
  const renderThreadMenu = useCallback(
    (row: DrawnThreadRow, title: string, state: FolderThreadMenuState) => {
      const { thread } = row;
      if (thread.archived) return null;
      if (thread.isRun) {
        const { serverId, id: runId } = thread;
        // A docked frame shows no ⋮ on a row; its right click and long press offer the same.
        if (docked || !canStopRun(thread.row.run?.state ?? "")) return null;
        return <GraphRunMenu serverId={serverId} runId={runId} title={title} {...state} />;
      }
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
      const family = threadFamily(row);
      return (
        <FolderThreadMenu
          serverId={thread.serverId}
          threadId={thread.id}
          title={title}
          workspace={row.workspace}
          projectKey={row.projectKey}
          projectName={row.projectName}
          canMoveToFolder={threadFoldersSupported && !family?.starter}
          onMoveToFolder={handlers.onMoveThread}
          onSortAutomatically={sortAutomatically(row)}
          family={family}
          open={state.open}
          onOpenChange={state.onOpenChange}
        />
      );
    },
    [docked, handlers, sortAutomatically, threadFoldersSupported],
  );
  const renderThreadContextMenu = useCallback(
    (row: DrawnThreadRow, title: string) => {
      const { thread, workspace } = row;
      if (thread.isRun) {
        const { serverId, id: runId } = thread;
        const body = <GraphRunContextMenuBody serverId={serverId} runId={runId} title={title} />;
        return { width: 200, content: canStopRun(thread.row.run?.state ?? "") ? body : null };
      }
      const family = threadFamily(row);
      return {
        width: workspace ? 260 : 220,
        content: (
          <FolderThreadContextMenuBody
            serverId={thread.serverId}
            threadId={thread.id}
            title={title}
            workspace={workspace}
            projectKey={row.projectKey}
            projectName={row.projectName}
            canMoveToFolder={threadFoldersSupported && !thread.archived && !family?.starter}
            onMoveToFolder={handlers.onMoveThread}
            onSortAutomatically={sortAutomatically(row)}
            family={family}
          />
        ),
      };
    },
    [handlers, sortAutomatically, threadFoldersSupported],
  );
  return {
    folderMenuFacts,
    isPlacedByHand,
    starterTitleOf,
    renderFolderMenu,
    renderNewButton,
    renderThreadMenu,
    renderThreadContextMenu,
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
