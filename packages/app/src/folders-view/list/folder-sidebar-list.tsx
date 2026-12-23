import {
  createElement,
  useCallback,
  useMemo,
  useState,
  type ReactElement,
  type ReactNode,
} from "react";
import type { ListRenderItem } from "react-native";
import type { DraggableRenderItemInfo } from "@/components/draggable-list";
import type { DraggableListTreeDrop } from "@/components/draggable-list.types";
import type { SidebarDropPlacement } from "@/sidebar-drop/resolve";
import { useIsDockedChrome } from "@/appearance/shape";
import { SidebarAgentListSkeleton } from "@/components/sidebar-agent-list-skeleton";
import {
  useSidebarListReachReporter,
  useSidebarScrollTopController,
} from "@/components/sidebar/list-reach";
import { useSidebarModel } from "@/components/sidebar/sidebar-model";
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
  threadWithHelpers,
  type FolderListRow,
  type FolderTreeFolderNode,
  type FolderTreeThreadNode,
} from "@/folders-view/model/rows";
import { threadWantsYou } from "@/components/sidebar/thread-outline-model";
import type { SetupProject, SetupSpace } from "@/folders-view/model/setup";
import type {
  SidebarProjectEntry,
  SidebarWorkspaceEntry,
} from "@/hooks/sidebar-workspaces-view-model";
import { SidebarFocusBreadcrumb } from "@/sidebar-focus/breadcrumb";
import { SidebarFocusProvider } from "@/sidebar-focus/context";
import type { FolderSidebarThread } from "../state/folder-view-threads";
import { useFolderThreadFoldStore } from "../state/thread-fold-store";
import { useFolderSetupInFlight } from "../state/use-folder-setup";
import { useRevealOnOpen } from "../state/use-reveal-on-open";
import { presentFolderSidebar, useFolderSidebar } from "../state/use-folder-sidebar";
import { FolderRow } from "./folder-row";
import { FolderRowHoverCard } from "./folder-rail-preview";
import { useFolderRequestControls } from "./folder-sidebar-controls";
import { FinishedThreadsLine } from "./finished-threads-line";
import {
  FolderThreadLine,
  type FolderThreadMenuState,
  type FolderThreadParent,
} from "./folder-thread-line";
import { rollUpFolderStatus } from "../state/folder-status";
import { useFolderTreeDrop } from "./folder-tree-drop";
import { archiveAwareToasts } from "./toast-wait";
import { useFolderFocus, type FolderFocus } from "./use-folder-focus";

type SidebarRow = FolderListRow<FolderSidebarThread>;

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

/**
 * A thread row that holds threads: how many, what they need, and, while folded, the row itself
 * in the most urgent state among them, so a folded thread never hides one that waits for the
 * owner.
 */
function threadParent(
  node: FolderTreeThreadNode<FolderSidebarThread>,
  folded: boolean,
  focused: boolean,
): { parent: FolderThreadParent; row: FolderSidebarThread["row"] } {
  const below = threadWithHelpers(node).slice(1);
  let needYou = 0;
  let working = 0;
  for (const { thread } of below) {
    if (threadWantsYou(thread.row.state)) needYou += 1;
    else if (thread.row.state === "running") working += 1;
  }
  const own = node.thread.row;
  const state =
    folded && !focused
      ? rollUpFolderStatus([own.state, ...below.map(({ thread }) => thread.row.state)])
      : own.state;
  return {
    parent: { threadKey: node.key, folded, focused, count: below.length, needYou, working },
    row: state === own.state ? own : { ...own, state },
  };
}

interface FolderSidebarRenderers {
  renderFolderMenu?: (
    node: FolderTreeFolderNode<FolderSidebarThread>,
    state?: { open: boolean; onOpenChange: (open: boolean) => void },
  ) => ReactNode;
  renderNewButton?: (parentId: string | null) => ReactNode;
  renderThreadMenu?: (
    thread: FolderSidebarThread,
    title: string,
    state: FolderThreadMenuState,
  ) => ReactNode;
  renderThreadContextMenu?: (
    thread: FolderSidebarThread,
    title: string,
  ) => { content: ReactNode; workspace?: SidebarWorkspaceEntry; width?: number };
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
  treeDrop?: DraggableListTreeDrop<SidebarRow, SidebarDropPlacement>;
  projectNames: ReadonlyMap<string, string>;
  workspaceEntries: ReadonlyMap<string, SidebarWorkspaceEntry>;
  listTopComponent?: ReactNode;
  /** True while one or more registered hosts are still connecting or hydrating their directory. */
  pendingHostLoad?: boolean;
  onBeforeNavigate?: () => void;
  setFolderCollapsed: (input: FolderCollapseInput) => void;
}

function rowKey(row: SidebarRow): string {
  return row.key;
}

// The folder tree moves rows by position only; the native list's reorder is not used.
function ignoreReorder(): void {}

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
  pendingHostLoad = false,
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
  const focusedThreadKey = focus.thread?.key ?? null;
  const openedThreads = useFolderThreadFoldStore((state) => state.opened);
  const workspaceBySpaceKey = useMemo(() => {
    const map = new Map<string, SidebarWorkspaceEntry>();
    for (const entry of workspaceEntries.values()) {
      map.set(`${entry.serverId}:${entry.workspaceId}`, entry);
    }
    return map;
  }, [workspaceEntries]);
  const previewData = useMemo(
    () => ({ rollups, marks, workspaceEntries, placeNames: projectNames }),
    [marks, projectNames, rollups, workspaceEntries],
  );
  const renderRow = useCallback(
    (item: SidebarRow): ReactElement => {
      if (item.kind === "folder") {
        const { node } = item;
        const depth = item.depth + levelOffset;
        const { id } = node.folder;
        const placeKey = marks.folders.get(id) ?? null;
        const placeName = placeKey === null ? "" : (projectNames.get(placeKey) ?? "");
        const row = createElement(FolderRow, {
          node,
          depth,
          rollup: rollups.get(id),
          placeKey,
          placeName,
          onToggle: () => setFolderCollapsed({ folderId: id, collapsed: !node.collapsed }),
          newButton: renderNewButton?.(id) ?? null,
          menu: null,
          renderMenu: renderFolderMenu ? (state) => renderFolderMenu(node, state) : undefined,
        });
        return createElement(FolderRowHoverCard, { folder: node, previewData }, row);
      }

      if (item.kind === "finished") {
        return createElement(FinishedThreadsLine, {
          starterKey: item.under,
          count: item.threads.length,
          open: item.open,
          indentLevel: item.depth + levelOffset,
        });
      }

      const { thread } = item.node;
      const family =
        item.node.helpers.length > 0
          ? threadParent(item.node, openedThreads[item.key] !== true, item.key === focusedThreadKey)
          : null;
      const placeKey = marks.threads.has(item.key) ? thread.directoryKey : null;
      const placeName = placeKey === null ? "" : (projectNames.get(placeKey) ?? "");
      const workspace = workspaceBySpaceKey.get(`${thread.serverId}:${thread.spaceId}`);
      return createElement(FolderThreadLine, {
        serverId: thread.serverId,
        row: family?.row ?? thread.row,
        indentLevel: item.depth + levelOffset,
        nested: item.depth + levelOffset > 0,
        placeKey,
        placeName,
        workspace,
        parent: family?.parent,
        onBeforeNavigate,
        renderMenu: renderThreadMenu
          ? (title: string, state: FolderThreadMenuState) => renderThreadMenu(thread, title, state)
          : undefined,
        renderContextMenu: renderThreadContextMenu
          ? (title: string) => renderThreadContextMenu(thread, title)
          : undefined,
      });
    },
    [
      focusedThreadKey,
      openedThreads,
      levelOffset,
      marks,
      onBeforeNavigate,
      previewData,
      projectNames,
      renderFolderMenu,
      renderNewButton,
      renderThreadContextMenu,
      renderThreadMenu,
      rollups,
      setFolderCollapsed,
      workspaceBySpaceKey,
    ],
  );
  const renderItem = useCallback<ListRenderItem<SidebarRow>>(
    ({ item }) => renderRow(item),
    [renderRow],
  );
  const renderDraggable = useCallback(
    ({ item }: DraggableRenderItemInfo<SidebarRow>) => renderRow(item),
    [renderRow],
  );
  const reach = useSidebarListReachReporter();
  const scrollTop = useSidebarScrollTopController(undefined, !(isWeb && Boolean(treeDrop)));
  const newButton = useListNewButton(renderNewButton);
  // The focused folder's own row gives way to the breadcrumb, so its controls trail the crumbs.
  const breadcrumb =
    trail === null ? null : (
      <SidebarFocusBreadcrumb
        trail={trail}
        actions={focused ? renderFolderMenu?.(focused) : undefined}
        persistentActions={focused ? renderNewButton?.(focused.folder.id) : undefined}
      />
    );
  const loadingSkeleton = pendingHostLoad ? (
    <SidebarAgentListSkeleton
      sections={rows.length === 0 ? 3 : 1}
      testID={rows.length === 0 ? "sidebar-agent-list-skeleton" : "sidebar-pending-host-skeleton"}
    />
  ) : null;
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
        data={rows}
        keyExtractor={rowKey}
        renderItem={renderDraggable}
        onDragEnd={ignoreReorder}
        ListHeaderComponent={header}
      />
    );
  }
  return (
    <FlatList
      ref={scrollTop.setScrollRef}
      data={rows}
      renderItem={renderItem}
      keyExtractor={rowKey}
      ListHeaderComponent={header}
      onScroll={scrollTop.onScroll}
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
  const pendingHostLoad = hasPendingHostLoad === true;
  const sidebar = useFolderSidebar({ workspaceEntries });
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
    projectNames,
    onBeforeNavigate,
  });
  return (
    <SidebarFocusProvider value={focus.controller}>
      <FolderSidebarRows
        presentation={sidebar}
        focus={focus}
        rows={rows}
        // A focused thread's rows are its own threads, which have no place to be dropped into.
        treeDrop={focus.thread ? undefined : treeDrop}
        projectNames={projectNames}
        workspaceEntries={workspaceEntries}
        listTopComponent={listTopComponent}
        pendingHostLoad={pendingHostLoad}
        onBeforeNavigate={onBeforeNavigate}
        renderFolderMenu={controls.renderFolderMenu}
        renderNewButton={controls.renderNewButton}
        renderThreadMenu={controls.renderThreadMenu}
        renderThreadContextMenu={controls.renderThreadContextMenu}
        headerNotices={controls.notices}
        setFolderCollapsed={sidebar.actions.setFolderCollapsed}
      />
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
      <FolderSidebarRows
        {...renderers}
        presentation={presentation}
        focus={focus}
        rows={rows}
        projectNames={projectNames}
        workspaceEntries={workspaceEntries}
        setFolderCollapsed={setFolderCollapsed}
      />
    </SidebarFocusProvider>
  );
}
