import {
  createElement,
  memo,
  useCallback,
  useMemo,
  useState,
  type ReactElement,
  type ReactNode,
} from "react";
import { useIsDockedChrome } from "@/appearance/shape";
import { usePathname } from "expo-router";
import type { DraggableListTreeDrop } from "@/components/draggable-list.types";
import type { SidebarDropPlacement } from "@/sidebar-drop/resolve";
import { SidebarAgentListSkeleton } from "@/components/sidebar-agent-list-skeleton";
import {
  ActiveFocusScopeContext,
  activeFocusSpaceKey,
  type ActiveFocusScope,
} from "@/components/sidebar/active-focus-scope";
import {
  useSidebarListReachReporter,
  useSidebarScrollTopController,
} from "@/components/sidebar/list-reach";
import { useSidebarModel } from "@/components/sidebar/sidebar-model";
import { SystemHelpersSection } from "@/components/sidebar/system-helpers";
import { useOpenThread } from "@/components/sidebar/thread-outline";
import { NO_OPEN_THREAD } from "@/components/sidebar/thread-outline-model";
import { useThreadOrder } from "@/components/sidebar/thread-order";
import { SidebarDraggableList } from "@/components/sidebar/sidebar-draggable-list";
import { FlatList } from "@/components/ui/scroll-view";
import { isWeb } from "@/constants/platform";
import { useToast } from "@/contexts/toast-context";
import type { FolderMenuState } from "@/folders-view/dialogs/folder-menu";
import { spacesByFolderId } from "@/folders-view/dialogs/folder-menu-model";
import type { FolderCollapseInput } from "@/folders-view/model/actions";
import {
  collectFocusedSpaceKeys,
  collectFocusedThreadKeys,
} from "@/folders-view/model/focus-world";
import { buildDemoFolderTree } from "@/folders-view/model/demo";
import {
  addSystemHelperRows,
  buildFolderTree,
  foldFinishedHelpers,
  limitStartedThreads,
  moreRowKey,
  type FolderListRow as SidebarListRow,
} from "@/folders-view/model/rows";
import type { SetupProject, SetupSpace } from "@/folders-view/model/setup";
import { parseGraphRunPath } from "@/graph-runs/routes";
import type {
  SidebarProjectEntry,
  SidebarWorkspaceEntry,
} from "@/hooks/sidebar-workspaces-view-model";
import { SidebarFocusBreadcrumb } from "@/sidebar-focus/breadcrumb";
import { SidebarFocusProvider, type SidebarFocusController } from "@/sidebar-focus/context";
import { useThreadFoldersSupported } from "@/sidebar-folders/actions";
import { useActiveWorkspaceSelection } from "@/stores/navigation-active-workspace-store";
import type { Agent } from "@/stores/session-store";
import { systemHelperParentKey, useSystemHelperParents } from "@/subagents/system-helpers";
import type { FolderSidebarThread } from "../state/folder-view-threads";
import { useFolderThreadFoldStore } from "../state/thread-fold-store";
import { useDrawnTreeState } from "../state/use-drawn-tree-state";
import { useFolderSetupInFlight } from "../state/use-folder-setup";
import { chooseFold } from "../state/choose-fold";
import { useRevealOnOpen } from "../state/use-reveal-on-open";
import { useFolderSidebar } from "../state/folder-sidebar-provider";
import { useFolderSummaries, type FolderSummaries } from "../state/folder-summaries";
import { threadNeedGroup } from "../state/folder-status";
import { presentFolderSidebar } from "../state/use-folder-sidebar";
import {
  createDrawnRowKeeper,
  drawFolderRows,
  type DrawnFolderListRow,
  type DrawnThreadRow,
  type FolderMenuFacts,
  type FolderMenuRow,
  type OpenThreadInList,
} from "./drawn-rows";
import { showMoveUndo } from "./folder-dialog-host";
import { useFoldersOpenedByDrag } from "./drag-open";
import { FolderRow } from "./folder-row";
import { FolderPreviewProvider, FolderRowHoverCard } from "./folder-rail-preview";
import { useFolderRequestControls, useFolderRowControls } from "./folder-sidebar-controls";
import { FinishedThreadsLine } from "./finished-threads-line";
import { MoreThreadsLine } from "./started-thread-lines";
import { FolderThreadLine, type FolderThreadMenuState } from "./folder-thread-line";
import { useFolderTreeDrop } from "./folder-tree-drop";
import { archiveAwareToasts } from "./toast-wait";
import { OpenFolderFramePiece, useOpenFolderFrame } from "./open-folder-frame";
import { useFolderFocus, type FolderFocus } from "./use-folder-focus";
import { useShowOpenThread } from "./use-show-open-thread";
import { useSpaceTap } from "./use-space-tap";

type SidebarRow = SidebarListRow<FolderSidebarThread>;

/** How many rows one group under a starter shows before the rest go behind a line. */
const STARTED_GROUP_LIMIT = 8;

/** A run of a graph that is going, or that went wrong and was not looked at, is never kept back. */
function isAlwaysShown({ isRun, row }: FolderSidebarThread): boolean {
  return isRun === true && row.state !== "done";
}

/** Whether a thread has system sub-agents to list: some at work, or some this app knows of. */
function useHasSystemHelpers(): (thread: FolderSidebarThread) => boolean {
  const listed = useSystemHelperParents();
  return useCallback(
    ({ serverId, id, isRun, systemHelpersWork }) =>
      !isRun && (systemHelpersWork === true || listed.has(systemHelperParentKey(serverId, id))),
    [listed],
  );
}

/**
 * The rows as drawn: each starter's finished threads behind their one line and, on the standard
 * themes, each group under an open starter cut to its newest few. An open thread's system
 * sub-agents come first under it.
 */
function useListRows(
  focus: FolderFocus<FolderSidebarThread>,
  finished: ReturnType<typeof presentFolderSidebar>["finished"],
  hasSystemHelpers: (thread: FolderSidebarThread) => boolean,
): SidebarRow[] {
  const opened = useFolderThreadFoldStore((state) => state.opened);
  const focusedKey = focus.thread?.key ?? null;
  const finishedShown = useFolderThreadFoldStore((state) => state.finishedShown);
  const groupsShown = useFolderThreadFoldStore((state) => state.groupsShown);
  const limits = !useIsDockedChrome();
  const threads = useMemo(() => {
    const rows = foldFinishedHelpers(focus.rows, finished, (key) => finishedShown[key] === true);
    if (!limits) return rows;
    return limitStartedThreads(rows, {
      groupOf: threadNeedGroup,
      isAlwaysShown,
      limit: STARTED_GROUP_LIMIT,
      showsAll: (starterKey, group) => groupsShown[moreRowKey(starterKey, group)] === true,
    });
  }, [finished, finishedShown, focus.rows, groupsShown, limits]);
  return useMemo(
    () =>
      addSystemHelperRows(
        threads,
        ({ key, node }) =>
          (opened[key] === true || key === focusedKey) && hasSystemHelpers(node.thread),
      ),
    [focusedKey, hasSystemHelpers, opened, threads],
  );
}

interface FolderSidebarRenderers {
  folderMenuFacts?: (folderId: string) => FolderMenuFacts;
  isPlacedByHand?: (thread: FolderSidebarThread) => boolean;
  starterTitleOf?: (threadKey: string) => string | null;
  renderFolderMenu?: (row: FolderMenuRow, state?: FolderMenuState) => ReactNode;
  renderNewButton?: (parentId: string | null) => ReactNode;
  renderThreadMenu?: (
    row: DrawnThreadRow,
    title: string,
    state: FolderThreadMenuState,
  ) => ReactNode;
  renderThreadContextMenu?: (
    row: DrawnThreadRow,
    title: string,
  ) => { content: ReactNode; width?: number };
  /** Drawn at the top of the list: the tidy notice and the paused-edits line. */
  headerNotices?: ReactNode;
}

interface FolderSidebarListProps {
  workspaceEntries: ReadonlyMap<string, SidebarWorkspaceEntry>;
  /** Every Project, filtered or not: the tree still draws a filtered-out Project's folder. */
  projects: readonly SidebarProjectEntry[];
  projectNames: ReadonlyMap<string, string>;
  listTopComponent?: ReactNode;
  onBeforeNavigate?: () => void;
}

interface FolderSidebarRowsProps extends FolderSidebarRenderers {
  presentation: ReturnType<typeof presentFolderSidebar>;
  summaries: FolderSummaries;
  /** The focused folder, if any: which rows show, how far in, and the breadcrumb. */
  focus: FolderFocus<FolderSidebarThread>;
  /** The rows to draw (`useListRows`). */
  rows: SidebarRow[];
  hasSystemHelpers: (thread: FolderSidebarThread) => boolean;
  /** Drop by position on the web; without it the rows are a plain list (native, the Demo). */
  treeDrop?: DraggableListTreeDrop<{ depth: number }, SidebarDropPlacement>;
  projectNames: ReadonlyMap<string, string>;
  workspaceEntries: ReadonlyMap<string, SidebarWorkspaceEntry>;
  listTopComponent?: ReactNode;
  /** True while a Host is still connecting or loading and no row stands in the list yet. */
  showLoadingBars?: boolean;
  onBeforeNavigate?: () => void;
  openSpace?: (space: SidebarWorkspaceEntry) => void;
  setFolderCollapsed: (input: FolderCollapseInput) => void;
}

function rowKey(row: DrawnFolderListRow): string {
  return row.key;
}

// The folder tree moves rows by position only; the native list's reorder is not used.
function ignoreReorder(): void {}

const NO_MENU_FACTS: FolderMenuFacts = { hasPlace: false, project: undefined, space: undefined };
const noMenuFacts = () => NO_MENU_FACTS;
const notPlacedByHand = () => false;
const noStarterTitle = () => null;

/** The thread or run on screen, read once for the list, so opening one redraws only the rows it changes. */
export function useOpenThreadInList(): OpenThreadInList {
  const selection = useActiveWorkspaceSelection();
  const thread = useOpenThread({
    serverId: selection?.serverId ?? "",
    workspaceId: selection?.workspaceId ?? "",
  });
  const pathname = usePathname();
  const run = useMemo(() => {
    const shown = parseGraphRunPath(pathname);
    if (!shown) return null;
    return {
      serverId: shown.serverId,
      open: { agentId: shown.runId, ancestorIds: NO_OPEN_THREAD.ancestorIds },
    };
  }, [pathname]);
  return useMemo(() => ({ selection, thread, run }), [run, selection, thread]);
}

type FolderListRowProps = Omit<
  FolderSidebarRenderers,
  "folderMenuFacts" | "isPlacedByHand" | "starterTitleOf" | "headerNotices"
> & {
  row: DrawnFolderListRow;
  /** The drag has lifted this row. */
  isDragging: boolean;
  openSpace?: (space: SidebarWorkspaceEntry) => void;
  onBeforeNavigate?: () => void;
  setFolderCollapsed: (input: FolderCollapseInput) => void;
};

/** One row of the list. The memo holds because `row` keeps its object until something in it changes. */
const FolderListRow = memo(function FolderListRow({
  row,
  isDragging,
  openSpace,
  onBeforeNavigate,
  setFolderCollapsed,
  renderFolderMenu,
  renderNewButton,
  renderThreadMenu,
  renderThreadContextMenu,
}: FolderListRowProps) {
  const [folderMenuOpen, setFolderMenuOpen] = useState(false);
  const docked = useIsDockedChrome();
  if (row.kind === "folder") {
    const { space } = row;
    const { id } = row.folder;
    const folderRow = createElement(FolderRow, {
      folder: row.folder,
      isProject: row.isProject,
      collapsed: row.collapsed,
      hasChildren: row.hasChildren,
      depth: row.level,
      state: row.state,
      threadCount: row.threadCount,
      summary: row.summary,
      wantsYou: row.wantsYou,
      placeKey: row.placeKey,
      placeName: row.placeName,
      onToggle: () => setFolderCollapsed({ folderId: id, collapsed: !row.collapsed }),
      onOpen: space && openSpace ? () => openSpace(space) : undefined,
      newButton: renderNewButton?.(id) ?? null,
      renderMenu: renderFolderMenu ? (state) => renderFolderMenu(row, state) : undefined,
      onMenuOpenChange: setFolderMenuOpen,
    });
    return createElement(
      FolderRowHoverCard,
      {
        folderId: id,
        name: row.folder.name,
        hasContents: row.hasChildren,
        disabled: folderMenuOpen,
      },
      folderRow,
    );
  }
  if (row.kind === "finished") {
    return createElement(FinishedThreadsLine, {
      starterKey: row.starterKey,
      threads: row.threads,
      ofRun: row.ofRun,
      open: row.open,
      indentLevel: row.level,
    });
  }
  if (row.kind === "more") {
    return createElement(MoreThreadsLine, {
      lineKey: row.key,
      hidden: row.hidden,
      indentLevel: row.level,
    });
  }
  if (row.kind === "system") {
    return createElement(SystemHelpersSection, {
      serverId: row.serverId,
      agentId: row.agentId,
      indentLevel: row.level,
      openByDefault: !row.besideThreads,
      onBeforeNavigate,
    });
  }
  const own = row.thread.row;
  // Folded, a thread's row also counts what waits for the owner in the threads under it.
  const openQuestions = own.openQuestions + (row.fold === "folded" ? row.questionsBelow : 0);
  return createElement(FolderThreadLine, {
    serverId: row.thread.serverId,
    workspaceId: row.thread.workspaceId,
    row:
      row.state === own.state && openQuestions === own.openQuestions
        ? own
        : {
            ...own,
            state: row.state,
            openQuestions,
            questionsSince: row.fold === "folded" ? row.thread.ownerWaitSince : own.questionsSince,
          },
    pinned: row.pinned,
    isDragging,
    open: row.open,
    indentLevel: row.level,
    nested: row.depth > 0 || (docked ? row.level > 0 : row.level > 1),
    placeKey: row.placeKey,
    placeName: row.placeName,
    workspace: row.workspace,
    parent:
      row.fold === null
        ? undefined
        : {
            threadKey: row.key,
            folded: row.fold === "folded",
            focused: row.fold === "focused",
            count: row.count,
            needYou: row.needYou,
            working: row.working,
          },
    onBeforeNavigate,
    renderMenu: renderThreadMenu
      ? (title: string, state: FolderThreadMenuState) => renderThreadMenu(row, title, state)
      : undefined,
    renderContextMenu: renderThreadContextMenu
      ? (title: string) => renderThreadContextMenu(row, title)
      : undefined,
  });
});

function FolderSidebarRows({
  presentation: { marks, rollups },
  summaries,
  focus,
  rows,
  hasSystemHelpers,
  projectNames,
  workspaceEntries,
  listTopComponent,
  showLoadingBars = false,
  folderMenuFacts = noMenuFacts,
  isPlacedByHand = notPlacedByHand,
  starterTitleOf = noStarterTitle,
  renderFolderMenu,
  renderNewButton,
  renderThreadMenu,
  renderThreadContextMenu,
  headerNotices,
  onBeforeNavigate,
  openSpace,
  setFolderCollapsed,
  treeDrop,
}: FolderSidebarRowsProps) {
  const { levelOffset } = focus;
  const docked = useIsDockedChrome();
  // Indent top-level Threads rows one step under the Threads heading on standard themes.
  const effectiveLevelOffset = levelOffset + (docked ? 0 : 1);
  const openedThreads = useFolderThreadFoldStore((state) => state.opened);
  const workspaceBySpaceKey = useMemo(() => {
    const map = new Map<string, SidebarWorkspaceEntry>();
    for (const entry of workspaceEntries.values()) {
      map.set(`${entry.serverId}:${entry.workspaceId}`, entry);
    }
    return map;
  }, [workspaceEntries]);
  const open = useOpenThreadInList();
  const [keepUnchangedRows] = useState(createDrawnRowKeeper);
  const drawnRows = useMemo(
    () =>
      keepUnchangedRows(
        drawFolderRows({
          rows,
          levelOffset: effectiveLevelOffset,
          marks,
          rollups,
          summaries,
          projectNames,
          projectFolders: focus.projectFolders,
          workspaceBySpaceKey,
          open,
          folderMenuFacts,
          isPlacedByHand,
          starterTitleOf,
          openedThreads,
          hasSystemHelpers,
          focusedThread: focus.thread,
        }),
      ),
    [
      focus.projectFolders,
      focus.thread,
      openedThreads,
      hasSystemHelpers,
      folderMenuFacts,
      isPlacedByHand,
      starterTitleOf,
      keepUnchangedRows,
      rows,
      effectiveLevelOffset,
      marks,
      open,
      projectNames,
      rollups,
      summaries,
      workspaceBySpaceKey,
    ],
  );
  useOpenFolderFrame(drawnRows, docked);
  const renderItem = useCallback(
    ({
      item,
      isActive = false,
    }: {
      item: DrawnFolderListRow;
      isActive?: boolean;
    }): ReactElement => {
      const row = (
        <FolderListRow
          row={item}
          isDragging={isActive}
          openSpace={openSpace}
          onBeforeNavigate={onBeforeNavigate}
          setFolderCollapsed={setFolderCollapsed}
          renderFolderMenu={renderFolderMenu}
          renderNewButton={renderNewButton}
          renderThreadMenu={renderThreadMenu}
          renderThreadContextMenu={renderThreadContextMenu}
        />
      );
      if (!docked) return row;
      return <OpenFolderFramePiece rowKey={item.key}>{row}</OpenFolderFramePiece>;
    },
    [
      docked,
      onBeforeNavigate,
      openSpace,
      renderFolderMenu,
      renderNewButton,
      renderThreadContextMenu,
      renderThreadMenu,
      setFolderCollapsed,
    ],
  );
  const reach = useSidebarListReachReporter();
  const plainRows = isWeb && treeDrop !== undefined;
  const { setScrollRef, onScroll } = useSidebarScrollTopController(undefined, !plainRows);
  const showOpenThread = useShowOpenThread({ rows: drawnRows, plainRows, setScrollRef });
  // The focused folder's own row gives way to the breadcrumb, so its ⋮ menu (with New thread
  // inside) sits alone on the right.
  const breadcrumb = buildFocusBreadcrumb({
    focus,
    folderMenuFacts,
    renderFolderMenu,
  });
  const loadingSkeleton = showLoadingBars ? <SidebarAgentListSkeleton /> : null;
  const header =
    listTopComponent == null &&
    headerNotices == null &&
    breadcrumb === null &&
    loadingSkeleton === null ? null : (
      <>
        {listTopComponent}
        {headerNotices}
        {breadcrumb}
        {loadingSkeleton}
      </>
    );
  if (isWeb && treeDrop) {
    return (
      <SidebarDraggableList
        testID="folder-sidebar-list"
        treeDrop={treeDrop}
        data={drawnRows}
        keyExtractor={rowKey}
        renderItem={renderItem}
        onDragEnd={ignoreReorder}
        ListHeaderComponent={header}
      />
    );
  }
  return (
    <FlatList
      {...showOpenThread}
      data={drawnRows}
      renderItem={renderItem}
      keyExtractor={rowKey}
      ListHeaderComponent={header}
      onScroll={onScroll}
      scrollEventThrottle={16}
      onLayout={reach.onLayout}
      onContentSizeChange={reach.onContentSizeChange}
    />
  );
}

function FolderFocusBreadcrumb({
  focus,
  folderMenuFacts,
  renderFolderMenu,
}: {
  focus: Pick<FolderFocus<FolderSidebarThread>, "trail" | "folder">;
  folderMenuFacts: (folderId: string) => FolderMenuFacts;
  renderFolderMenu?: FolderSidebarRenderers["renderFolderMenu"];
}) {
  const focused = focus.folder;
  const renderActions = useCallback(
    (menuState: { open: boolean; onOpenChange: (open: boolean) => void }) =>
      focused && renderFolderMenu
        ? renderFolderMenu(
            {
              folder: focused.folder,
              pinned: focused.pinned,
              collapsed: focused.collapsed,
              hasChildren: focused.children.length > 0,
              includeNewThread: true,
              ...folderMenuFacts(focused.folder.id),
            },
            {
              open: menuState.open,
              anchorRect: null,
              onOpenChange: menuState.onOpenChange,
            },
          )
        : null,
    [focused, folderMenuFacts, renderFolderMenu],
  );
  if (focus.trail === null) return null;
  return (
    <SidebarFocusBreadcrumb
      trail={focus.trail}
      renderActions={focused && renderFolderMenu ? renderActions : undefined}
    />
  );
}

/** The Spaces and threads inside the focused folder or thread, which Active is narrowed to. */
function useFocusedArea({
  target,
  folder,
  thread,
  workspaceEntries,
}: Pick<ReturnType<typeof useFolderFocus>, "folder" | "thread"> & {
  target: SidebarFocusController["focus"];
  workspaceEntries: ReadonlyMap<string, SidebarWorkspaceEntry>;
}): Pick<ActiveFocusScope, "focusedSpaceKeys" | "focusedThreadKeys"> {
  return useMemo(
    () => ({
      focusedSpaceKeys: collectFocusedSpaceKeys({
        target,
        folder,
        thread,
        spaceByFolder: spacesByFolderId(workspaceEntries.values()),
        spaceKey: activeFocusSpaceKey,
      }),
      focusedThreadKeys: collectFocusedThreadKeys({ target, folder, thread }),
    }),
    [folder, target, thread, workspaceEntries],
  );
}

function buildFocusBreadcrumb(input: {
  focus: Pick<FolderFocus<FolderSidebarThread>, "trail" | "folder">;
  folderMenuFacts: (folderId: string) => FolderMenuFacts;
  renderFolderMenu?: FolderSidebarRenderers["renderFolderMenu"];
}): ReactNode {
  if (input.focus.trail === null) return null;
  return <FolderFocusBreadcrumb {...input} />;
}

/**
 * Provides the folder sidebar's focus breadcrumb and workspace scope while Active view is open,
 * so switching between Active and All keeps the exact same breadcrumb trail and focused area.
 */
export function FolderActiveFocusScope({
  workspaceEntries,
  projects,
  projectNames,
  onBeforeNavigate,
  children,
}: Omit<FolderSidebarListProps, "listTopComponent"> & { children: ReactNode }) {
  const setupInFlight = useFolderSetupInFlight();
  const sidebar = useFolderSidebar();
  const supported = useThreadFoldersSupported();
  const focus = useFolderFocus({
    tree: sidebar.tree,
    projectNames,
    workspaceEntries,
    rows: sidebar.rows,
  });
  const { controller, folder, thread, trail, projectFolders } = focus;
  useRevealOnOpen({
    tree: sidebar.tree,
    ready: supported && !setupInFlight,
    focusedFolderId: folder?.folder.id ?? null,
    focusedThread: thread,
    finished: sidebar.finished,
    projectFolders,
    leaveFocus: () => controller.focusOn(null),
  });
  const controls = useFolderRowControls({
    treeState: sidebar.treeState,
    tree: sidebar.tree,
    actions: sidebar.actions,
    projects,
    onBeforeNavigate,
  });
  const breadcrumb = useMemo(
    () =>
      buildFocusBreadcrumb({
        focus: { trail, folder },
        folderMenuFacts: controls.folderMenuFacts,
        renderFolderMenu: controls.renderFolderMenu,
      }),
    [controls.folderMenuFacts, controls.renderFolderMenu, folder, trail],
  );
  const focused = useFocusedArea({ target: controller.focus, folder, thread, workspaceEntries });
  const scope = useMemo<ActiveFocusScope>(
    () => ({ breadcrumb, ...focused }),
    [breadcrumb, focused],
  );
  return (
    <SidebarFocusProvider value={controller}>
      <ActiveFocusScopeContext.Provider value={scope}>{children}</ActiveFocusScopeContext.Provider>
    </SidebarFocusProvider>
  );
}

export function FolderActiveFocusScopeForDemo({
  serverId,
  workspaceEntries,
  projects,
  spaces,
  threads,
  children,
}: {
  serverId: string;
  workspaceEntries: ReadonlyMap<string, SidebarWorkspaceEntry>;
  projects: SetupProject[];
  spaces: SetupSpace[];
  threads: FolderSidebarThread[];
  children: ReactNode;
}) {
  const treeState = useMemo(
    () => buildDemoFolderTree({ serverId, at: "2026-01-01T00:00:00.000Z", projects, spaces }),
    [projects, serverId, spaces],
  );
  const projectNames = useMemo(
    () => new Map(projects.map(({ key, name }) => [key, name])),
    [projects],
  );
  const threadOrder = useThreadOrder(threads);
  const drawnState = useDrawnTreeState(treeState);
  const tree = useMemo(
    () => buildFolderTree({ tree: drawnState, threads, threadOrder }),
    [drawnState, threadOrder, threads],
  );
  const presentation = useMemo(() => {
    return presentFolderSidebar(tree, (folderId) => {
      const place = treeState.folderPlaces[folderId];
      if (!place || place.serverId !== serverId) return null;
      const space = spaces.find(({ directory }) => directory === place.path);
      if (space) return space.projectKey;
      return projects.find(({ directory }) => directory === place.path)?.key ?? null;
    });
  }, [projects, serverId, spaces, tree, treeState]);
  const focus = useFolderFocus({ tree, projectNames, workspaceEntries, rows: presentation.rows });
  const { controller, folder, thread, trail, projectFolders } = focus;
  useRevealOnOpen({
    tree,
    ready: true,
    focusedFolderId: folder?.folder.id ?? null,
    focusedThread: thread,
    finished: presentation.finished,
    projectFolders,
    leaveFocus: () => controller.focusOn(null),
  });
  const breadcrumb = useMemo(
    () => (trail === null ? null : <SidebarFocusBreadcrumb trail={trail} />),
    [trail],
  );
  const focused = useFocusedArea({ target: controller.focus, folder, thread, workspaceEntries });
  const scope = useMemo<ActiveFocusScope>(
    () => ({ breadcrumb, ...focused }),
    [breadcrumb, focused],
  );
  return (
    <SidebarFocusProvider value={controller}>
      <ActiveFocusScopeContext.Provider value={scope}>{children}</ActiveFocusScopeContext.Provider>
    </SidebarFocusProvider>
  );
}

export function FolderSidebarList({
  workspaceEntries,
  projects,
  projectNames,
  listTopComponent,
  onBeforeNavigate,
}: FolderSidebarListProps) {
  const setupInFlight = useFolderSetupInFlight();
  const { hasPendingHostLoad, allWorkspaceEntriesByKey } = useSidebarModel();
  const sidebar = useFolderSidebar();
  // Rows of one Host are enough to show that the list works; a Host still connecting adds its own.
  const showLoadingBars = hasPendingHostLoad === true && sidebar.rows.length === 0;
  const supported = useThreadFoldersSupported();
  const focus = useFolderFocus({
    tree: sidebar.tree,
    projectNames,
    workspaceEntries,
    rows: sidebar.rows,
  });
  useRevealOnOpen({
    tree: sidebar.tree,
    ready: supported && !setupInFlight,
    focusedFolderId: focus.folder?.folder.id ?? null,
    focusedThread: focus.thread,
    finished: sidebar.finished,
    projectFolders: focus.projectFolders,
    leaveFocus: () => focus.controller.focusOn(null),
  });
  const dragOpen = useFoldersOpenedByDrag(focus.rows);
  const shownFocus = useMemo(() => ({ ...focus, rows: dragOpen.rows }), [dragOpen.rows, focus]);
  const hasSystemHelpers = useHasSystemHelpers();
  const rows = useListRows(shownFocus, sidebar.finished, hasSystemHelpers);
  const openSpace = useSpaceTap({
    tree: sidebar.everyFolder,
    spaces: allWorkspaceEntriesByKey,
    onBeforeNavigate,
  });
  const toast = useToast();
  const docked = useIsDockedChrome();
  const treeDrop = useFolderTreeDrop({
    rows,
    tree: sidebar.tree,
    everyFolder: sidebar.everyFolder,
    topFolderId: focus.folder?.folder.id ?? null,
    actions: sidebar.actions,
    baseLevel: focus.levelOffset + (docked ? 0 : 1),
    onRefused: (words) => archiveAwareToasts(toast).error(words),
    onHoldOver: dragOpen.holdOver,
    onDragEnd: dragOpen.closeAgain,
    onMoved: (result) => showMoveUndo(toast, result),
  });
  const controls = useFolderRequestControls({
    treeState: sidebar.treeState,
    tree: sidebar.tree,
    actions: sidebar.actions,
    setupInFlight,
    projects,
    onBeforeNavigate,
  });
  return (
    <SidebarFocusProvider value={focus.controller}>
      <FolderPreviewProvider
        folders={sidebar.tree.folders}
        rollups={sidebar.rollups}
        marks={sidebar.marks}
        workspaceEntries={workspaceEntries}
        placeNames={projectNames}
      >
        <FolderSidebarRows
          presentation={sidebar}
          summaries={sidebar.summaries}
          focus={shownFocus}
          rows={rows}
          hasSystemHelpers={hasSystemHelpers}
          // A focused thread's rows are its own threads, which have no place to be dropped into.
          treeDrop={focus.thread ? undefined : treeDrop}
          projectNames={projectNames}
          workspaceEntries={workspaceEntries}
          listTopComponent={listTopComponent}
          showLoadingBars={showLoadingBars}
          onBeforeNavigate={onBeforeNavigate}
          openSpace={openSpace}
          folderMenuFacts={controls.folderMenuFacts}
          isPlacedByHand={controls.isPlacedByHand}
          starterTitleOf={controls.starterTitleOf}
          renderFolderMenu={controls.renderFolderMenu}
          renderNewButton={controls.renderNewButton}
          renderThreadMenu={controls.renderThreadMenu}
          renderThreadContextMenu={controls.renderThreadContextMenu}
          headerNotices={controls.notices}
          setFolderCollapsed={sidebar.actions.setFolderCollapsed}
        />
      </FolderPreviewProvider>
    </SidebarFocusProvider>
  );
}

interface FolderSidebarDemoProps extends FolderSidebarRenderers {
  serverId: string;
  /** The sidebar's Spaces, so a Project focused from the compact rail finds its folder. */
  workspaceEntries: ReadonlyMap<string, SidebarWorkspaceEntry>;
  projects: SetupProject[];
  spaces: SetupSpace[];
  threads: FolderSidebarThread[];
  /** The Demo's agents, and those whose archive can still be undone, by server. */
  agentsByServer: ReadonlyMap<string, ReadonlyMap<string, Agent>>;
  pendingArchiveByServer: ReadonlyMap<string, ReadonlySet<string>>;
  listTopComponent?: ReactNode;
  onBeforeNavigate?: () => void;
}

export function FolderSidebarListForDemo({
  serverId,
  workspaceEntries,
  projects,
  spaces,
  threads,
  agentsByServer,
  pendingArchiveByServer,
  ...renderers
}: FolderSidebarDemoProps) {
  const [treeCollapsed, setCollapsed] = useState<Record<string, boolean>>({});
  const setFolderCollapsed = useCallback(({ folderId, collapsed }: FolderCollapseInput) => {
    chooseFold({ folderId, collapsed });
    setCollapsed((current) => ({ ...current, [folderId]: collapsed }));
  }, []);
  const treeState = useMemo(
    () => buildDemoFolderTree({ serverId, at: "2026-01-01T00:00:00.000Z", projects, spaces }),
    [projects, serverId, spaces],
  );
  const projectNames = useMemo(
    () => new Map(projects.map(({ key, name }) => [key, name])),
    [projects],
  );
  const threadOrder = useThreadOrder(threads);
  const drawnState = useDrawnTreeState(
    useMemo(() => ({ ...treeState, treeCollapsed }), [treeCollapsed, treeState]),
  );
  const tree = useMemo(
    () => buildFolderTree({ tree: drawnState, threads, threadOrder }),
    [drawnState, threadOrder, threads],
  );
  const presentation = useMemo(() => {
    return presentFolderSidebar(tree, (folderId) => {
      const place = treeState.folderPlaces[folderId];
      if (!place || place.serverId !== serverId) return null;
      const space = spaces.find(({ directory }) => directory === place.path);
      if (space) return space.projectKey;
      return projects.find(({ directory }) => directory === place.path)?.key ?? null;
    });
  }, [projects, serverId, spaces, tree, treeState]);
  const summaries = useFolderSummaries({
    tree,
    agentsByServer,
    pendingArchiveByServer,
    workspaceEntries,
  });
  const focus = useFolderFocus({ tree, projectNames, workspaceEntries, rows: presentation.rows });
  useRevealOnOpen({
    tree,
    ready: true,
    focusedFolderId: focus.folder?.folder.id ?? null,
    focusedThread: focus.thread,
    finished: presentation.finished,
    projectFolders: focus.projectFolders,
    leaveFocus: () => focus.controller.focusOn(null),
  });
  const hasSystemHelpers = useHasSystemHelpers();
  const rows = useListRows(focus, presentation.finished, hasSystemHelpers);
  const openSpace = useSpaceTap({
    tree,
    spaces: workspaceEntries,
    onBeforeNavigate: renderers.onBeforeNavigate,
  });
  const spaceByFolder = useMemo(
    () => spacesByFolderId(workspaceEntries.values()),
    [workspaceEntries],
  );
  const folderMenuFacts = useCallback(
    (folderId: string) => ({ ...NO_MENU_FACTS, space: spaceByFolder.get(folderId) }),
    [spaceByFolder],
  );

  return (
    <SidebarFocusProvider value={focus.controller}>
      <FolderPreviewProvider
        folders={tree.folders}
        rollups={presentation.rollups}
        marks={presentation.marks}
        workspaceEntries={workspaceEntries}
        placeNames={projectNames}
      >
        <FolderSidebarRows
          {...renderers}
          presentation={presentation}
          summaries={summaries}
          focus={focus}
          rows={rows}
          hasSystemHelpers={hasSystemHelpers}
          projectNames={projectNames}
          workspaceEntries={workspaceEntries}
          folderMenuFacts={folderMenuFacts}
          openSpace={openSpace}
          setFolderCollapsed={setFolderCollapsed}
        />
      </FolderPreviewProvider>
    </SidebarFocusProvider>
  );
}
