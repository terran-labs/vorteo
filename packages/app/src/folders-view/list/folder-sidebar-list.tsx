import {
  createElement,
  memo,
  useCallback,
  useMemo,
  useState,
  type ReactElement,
  type ReactNode,
} from "react";
import type { DraggableListTreeDrop } from "@/components/draggable-list.types";
import type { SidebarDropPlacement } from "@/sidebar-drop/resolve";
import { useIsDockedChrome } from "@/appearance/shape";
import { SidebarAgentListSkeleton } from "@/components/sidebar-agent-list-skeleton";
import {
  useSidebarListReachReporter,
  useSidebarScrollTopController,
} from "@/components/sidebar/list-reach";
import { useSidebarModel } from "@/components/sidebar/sidebar-model";
import { useOpenThread } from "@/components/sidebar/thread-outline";
import { useThreadOrder } from "@/components/sidebar/thread-order";
import { SidebarDraggableList } from "@/components/sidebar/sidebar-draggable-list";
import { FlatList } from "@/components/ui/scroll-view";
import { isWeb } from "@/constants/platform";
import { useToast } from "@/contexts/toast-context";
import type { FolderCollapseInput } from "@/folders-view/model/actions";
import { buildDemoFolderTree } from "@/folders-view/model/demo";
import {
  buildFolderTree,
  foldFinishedHelpers,
  type FolderListRow as SidebarListRow,
} from "@/folders-view/model/rows";
import type { SetupProject, SetupSpace } from "@/folders-view/model/setup";
import type {
  SidebarProjectEntry,
  SidebarWorkspaceEntry,
} from "@/hooks/sidebar-workspaces-view-model";
import { SidebarFocusBreadcrumb } from "@/sidebar-focus/breadcrumb";
import { SidebarFocusProvider } from "@/sidebar-focus/context";
import { useActiveWorkspaceSelection } from "@/stores/navigation-active-workspace-store";
import type { FolderSidebarThread } from "../state/folder-view-threads";
import { useFolderThreadFoldStore } from "../state/thread-fold-store";
import { useFolderSetupInFlight } from "../state/use-folder-setup";
import { useRevealOnOpen } from "../state/use-reveal-on-open";
import { useFolderSidebar } from "../state/folder-sidebar-provider";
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
import { FolderRow } from "./folder-row";
import { FolderPreviewProvider, FolderRowHoverCard } from "./folder-rail-preview";
import { useFolderRequestControls } from "./folder-sidebar-controls";
import { FinishedThreadsLine } from "./finished-threads-line";
import { FolderThreadLine, type FolderThreadMenuState } from "./folder-thread-line";
import { useFolderTreeDrop } from "./folder-tree-drop";
import { archiveAwareToasts } from "./toast-wait";
import { useFolderFocus, type FolderFocus } from "./use-folder-focus";

type SidebarRow = SidebarListRow<FolderSidebarThread>;

/** The rows as drawn: each starter's finished threads behind their one line. */
function useListRows(
  focus: FolderFocus<FolderSidebarThread>,
  finished: ReturnType<typeof presentFolderSidebar>["finished"],
): SidebarRow[] {
  const finishedShown = useFolderThreadFoldStore((state) => state.finishedShown);
  return useMemo(
    () => foldFinishedHelpers(focus.rows, finished, (key) => finishedShown[key] === true),
    [finished, finishedShown, focus.rows],
  );
}

interface FolderSidebarRenderers {
  folderMenuFacts?: (folderId: string) => FolderMenuFacts;
  isPlacedByHand?: (thread: FolderSidebarThread) => boolean;
  starterTitleOf?: (threadKey: string) => string | null;
  renderFolderMenu?: (
    row: FolderMenuRow,
    state?: { open: boolean; onOpenChange: (open: boolean) => void },
  ) => ReactNode;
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
  /** Drawn under the top New button: the tidy notice and the paused-edits line. */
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
  /** The focused folder, if any: which rows show, how far in, and the breadcrumb. */
  focus: FolderFocus<FolderSidebarThread>;
  /** The rows to draw (`useListRows`). */
  rows: SidebarRow[];
  /** Drop by position on the web; without it the rows are a plain list (native, the Demo). */
  treeDrop?: DraggableListTreeDrop<{ depth: number }, SidebarDropPlacement>;
  projectNames: ReadonlyMap<string, string>;
  workspaceEntries: ReadonlyMap<string, SidebarWorkspaceEntry>;
  listTopComponent?: ReactNode;
  /** True while a Host is still connecting or loading and no row stands in the list yet. */
  showLoadingBars?: boolean;
  onBeforeNavigate?: () => void;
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

/** The thread on screen, read once for the list, so opening one redraws only the rows it changes. */
function useOpenThreadInList(): OpenThreadInList {
  const selection = useActiveWorkspaceSelection();
  const thread = useOpenThread({
    serverId: selection?.serverId ?? "",
    workspaceId: selection?.workspaceId ?? "",
  });
  return useMemo(() => ({ selection, thread }), [selection, thread]);
}

type FolderListRowProps = Omit<
  FolderSidebarRenderers,
  "folderMenuFacts" | "isPlacedByHand" | "starterTitleOf" | "headerNotices"
> & {
  row: DrawnFolderListRow;
  onBeforeNavigate?: () => void;
  setFolderCollapsed: (input: FolderCollapseInput) => void;
};

/** One row of the list. The memo holds because `row` keeps its object until something in it changes. */
const FolderListRow = memo(function FolderListRow({
  row,
  onBeforeNavigate,
  setFolderCollapsed,
  renderFolderMenu,
  renderNewButton,
  renderThreadMenu,
  renderThreadContextMenu,
}: FolderListRowProps) {
  if (row.kind === "folder") {
    const { id } = row.folder;
    const folderRow = createElement(FolderRow, {
      folder: row.folder,
      collapsed: row.collapsed,
      hasChildren: row.hasChildren,
      depth: row.level,
      state: row.state,
      threadCount: row.threadCount,
      placeKey: row.placeKey,
      placeName: row.placeName,
      onToggle: () => setFolderCollapsed({ folderId: id, collapsed: !row.collapsed }),
      newButton: renderNewButton?.(id) ?? null,
      renderMenu: renderFolderMenu ? (state) => renderFolderMenu(row, state) : undefined,
    });
    return createElement(
      FolderRowHoverCard,
      { folderId: id, name: row.folder.name, hasContents: row.hasChildren },
      folderRow,
    );
  }
  if (row.kind === "finished") {
    return createElement(FinishedThreadsLine, {
      starterKey: row.starterKey,
      threads: row.threads,
      open: row.open,
      indentLevel: row.level,
    });
  }
  const own = row.thread.row;
  return createElement(FolderThreadLine, {
    serverId: row.thread.serverId,
    workspaceId: row.thread.workspaceId,
    row: row.state === own.state ? own : { ...own, state: row.state },
    open: row.open,
    indentLevel: row.level,
    nested: row.level > 0,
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

/** The New button above the list in a docked frame; floating frames offer New in the toolbar. */
function useListNewButton(renderNewButton: FolderSidebarRowsProps["renderNewButton"]) {
  return useIsDockedChrome() ? (renderNewButton?.(null) ?? null) : null;
}

function FolderSidebarRows({
  presentation: { marks, rollups },
  focus,
  rows,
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
  setFolderCollapsed,
  treeDrop,
}: FolderSidebarRowsProps) {
  const { levelOffset, trail } = focus;
  const focused = focus.folder;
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
          levelOffset,
          marks,
          rollups,
          projectNames,
          workspaceBySpaceKey,
          open,
          folderMenuFacts,
          isPlacedByHand,
          starterTitleOf,
          openedThreads,
          focusedThread: focus.thread,
        }),
      ),
    [
      focus.thread,
      openedThreads,
      folderMenuFacts,
      isPlacedByHand,
      starterTitleOf,
      keepUnchangedRows,
      rows,
      levelOffset,
      marks,
      open,
      projectNames,
      rollups,
      workspaceBySpaceKey,
    ],
  );
  const renderItem = useCallback(
    ({ item }: { item: DrawnFolderListRow }): ReactElement => (
      <FolderListRow
        row={item}
        onBeforeNavigate={onBeforeNavigate}
        setFolderCollapsed={setFolderCollapsed}
        renderFolderMenu={renderFolderMenu}
        renderNewButton={renderNewButton}
        renderThreadMenu={renderThreadMenu}
        renderThreadContextMenu={renderThreadContextMenu}
      />
    ),
    [
      onBeforeNavigate,
      renderFolderMenu,
      renderNewButton,
      renderThreadContextMenu,
      renderThreadMenu,
      setFolderCollapsed,
    ],
  );
  const reach = useSidebarListReachReporter();
  const { setScrollRef, onScroll } = useSidebarScrollTopController(
    undefined,
    !(isWeb && Boolean(treeDrop)),
  );
  const newButton = useListNewButton(renderNewButton);
  // The focused folder's own row gives way to the breadcrumb, so its controls trail the crumbs.
  const breadcrumb =
    trail === null ? null : (
      <SidebarFocusBreadcrumb
        trail={trail}
        actions={
          focused
            ? renderFolderMenu?.({
                folder: focused.folder,
                pinned: focused.pinned,
                collapsed: focused.collapsed,
                hasChildren: focused.children.length > 0,
                ...folderMenuFacts(focused.folder.id),
              })
            : undefined
        }
        persistentActions={focused ? renderNewButton?.(focused.folder.id) : undefined}
      />
    );
  const loadingSkeleton = showLoadingBars ? <SidebarAgentListSkeleton /> : null;
  const header =
    listTopComponent == null &&
    newButton === null &&
    headerNotices == null &&
    breadcrumb === null &&
    loadingSkeleton === null ? null : (
      <>
        {listTopComponent}
        {newButton}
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
      ref={setScrollRef}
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

export function FolderSidebarList({
  workspaceEntries,
  projects,
  projectNames,
  listTopComponent,
  onBeforeNavigate,
}: FolderSidebarListProps) {
  const setupInFlight = useFolderSetupInFlight();
  const { hasPendingHostLoad } = useSidebarModel();
  const sidebar = useFolderSidebar();
  // Rows of one Host are enough to show that the list works; a Host still connecting adds its own.
  const showLoadingBars = hasPendingHostLoad === true && sidebar.rows.length === 0;
  useRevealOnOpen({
    tree: sidebar.tree,
    treeState: sidebar.treeState,
    setupInFlight,
    finished: sidebar.finished,
  });
  const focus = useFolderFocus({
    tree: sidebar.tree,
    projectNames,
    workspaceEntries,
    rows: sidebar.rows,
  });
  const rows = useListRows(focus, sidebar.finished);
  const toast = useToast();
  const treeDrop = useFolderTreeDrop({
    rows,
    tree: sidebar.tree,
    topFolderId: focus.folder?.folder.id ?? null,
    actions: sidebar.actions,
    baseLevel: focus.levelOffset,
    onRefused: (words) => archiveAwareToasts(toast).error(words),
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
          focus={focus}
          rows={rows}
          // A focused thread's rows are its own threads, which have no place to be dropped into.
          treeDrop={focus.thread ? undefined : treeDrop}
          projectNames={projectNames}
          workspaceEntries={workspaceEntries}
          listTopComponent={listTopComponent}
          showLoadingBars={showLoadingBars}
          onBeforeNavigate={onBeforeNavigate}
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
  listTopComponent?: ReactNode;
  onBeforeNavigate?: () => void;
}

export function FolderSidebarListForDemo({
  serverId,
  workspaceEntries,
  projects,
  spaces,
  threads,
  ...renderers
}: FolderSidebarDemoProps) {
  const [treeCollapsed, setCollapsed] = useState<Record<string, boolean>>({});
  const setFolderCollapsed = useCallback(({ folderId, collapsed }: FolderCollapseInput) => {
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
  const tree = useMemo(
    () => buildFolderTree({ tree: { ...treeState, treeCollapsed }, threads, threadOrder }),
    [threadOrder, threads, treeCollapsed, treeState],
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
  const rows = useListRows(focus, presentation.finished);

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
          focus={focus}
          rows={rows}
          projectNames={projectNames}
          workspaceEntries={workspaceEntries}
          setFolderCollapsed={setFolderCollapsed}
        />
      </FolderPreviewProvider>
    </SidebarFocusProvider>
  );
}
