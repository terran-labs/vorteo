import { memo, useCallback, useMemo, useState, type ReactElement, type ReactNode } from "react";
import { PinOff } from "lucide-react-native";
import { withUnistyles } from "react-native-unistyles";
import type { DraggableRenderItemInfo } from "@/components/draggable-list.types";
import { SidebarDraggableList } from "@/components/sidebar/sidebar-draggable-list";
import { useSidebarModel } from "@/components/sidebar/sidebar-model";
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuTrigger,
  useContextMenu,
} from "@/components/ui/context-menu";
import { isNative, isWeb } from "@/constants/platform";
import type { FolderMenuState } from "@/folders-view/dialogs/folder-menu";
import { UNPIN_LABEL } from "@/folders-view/dialogs/words";
import type { FolderListRow, FolderTree } from "@/folders-view/model/rows";
import {
  treeFolderEntry,
  treeFolderIdForSpace,
  treeThreadEntry,
  type TreeFolder,
} from "@/folders-view/model/tree-wire";
import {
  applyStoredOrdering,
  type SidebarWorkspaceEntry,
} from "@/hooks/sidebar-workspaces-view-model";
import type { PinnedSidebarThread } from "@/hooks/use-sidebar-thread-pins";
import { useSidebarWorkspacePinController } from "@/hooks/use-sidebar-workspace-pin";
import { useSidebarFocusStore } from "@/sidebar-focus/store";
import { navigateToWorkspace } from "@/stores/navigation-active-workspace-store";
import { useSidebarOrderStore } from "@/stores/sidebar-order-store";
import type { Theme } from "@/styles/theme";
import { hasVisibleOrderChanged, mergeWithRemainder } from "@/utils/sidebar-reorder";
import { useFolderSidebar } from "../state/folder-sidebar-provider";
import type { FolderSidebarThread } from "../state/folder-view-threads";
import { unpinFolder } from "../state/unpin-folder";
import {
  createDrawnRowKeeper,
  drawFolderRows,
  type DrawnFolderListRow,
  type DrawnFolderRow,
  type DrawnThreadRow,
} from "./drawn-rows";
import { FolderPreviewProvider, FolderRowHoverCard } from "./folder-rail-preview";
import { FolderRow } from "./folder-row";
import { useFolderRowControls, type FolderRowControls } from "./folder-sidebar-controls";
import { useOpenThreadInList } from "./folder-sidebar-list";
import {
  FolderThreadLine,
  type FolderThreadMenuState,
  type FolderThreadParent,
} from "./folder-thread-line";

const ThemedPinOff = withUnistyles(PinOff);
const mutedColor = (theme: Theme) => ({ color: theme.colors.foregroundMuted });
const UNPIN_ICON = <ThemedPinOff size={14} uniProps={mutedColor} />;

type Tree = FolderTree<FolderSidebarThread>;
type Row = FolderListRow<FolderSidebarThread>;

const NOTHING_OPENED: Readonly<Record<string, true>> = {};
const NO_PROJECT_FOLDERS: ReadonlyMap<string, string> = new Map();

/** The folder's own row in the list, folded: nothing folds out under a pinned one. */
function folderRowOf(tree: Tree, folder: TreeFolder): Row {
  const node = tree.folders.get(folder.id);
  const key = treeFolderEntry(folder.id);
  return {
    kind: "folder",
    key,
    depth: 0,
    node: {
      kind: "folder",
      key,
      folder: node?.folder ?? folder,
      pinned: true,
      collapsed: true,
      children: node?.children ?? [],
    },
  };
}

/** A pinned Space as the folder that stands for it, also where none was made for it yet. */
function spaceFolderOf(entry: SidebarWorkspaceEntry): TreeFolder {
  return {
    id: treeFolderIdForSpace(entry.serverId, entry.workspaceId),
    name: entry.title?.trim() || entry.workspaceDirectoryLabel || entry.projectName,
    parentId: null,
    createdAt: "",
  };
}

/** A pinned thread the tree does not hold, as while the sidebar shows By directory or By status. */
function threadFromPin(pin: PinnedSidebarThread): FolderSidebarThread {
  return {
    serverId: pin.serverId,
    id: pin.agentId,
    title: pin.title,
    labels: null,
    spaceId: pin.workspaceEntry.workspaceId,
    projectKey: pin.projectViewKey,
    directoryKey: pin.projectViewKey,
    worktree: false,
    starterId: null,
    archived: false,
    workspaceId: pin.workspaceId,
    row: {
      agentId: pin.agentId,
      title: pin.title,
      state: pin.state,
      openQuestions: pin.openQuestions,
      questionsSince: pin.questionsSince,
      enteredAt: new Date(pin.pinnedAt),
    },
  };
}

function threadRowOf(tree: Tree, pin: PinnedSidebarThread): Row {
  const key = treeThreadEntry(pin.serverId, pin.agentId);
  return {
    kind: "thread",
    key,
    depth: 0,
    under: null,
    node: tree.threads.get(key) ?? {
      kind: "thread",
      key,
      thread: threadFromPin(pin),
      folderId: null,
      pinned: true,
      helpers: [],
    },
  };
}

interface PinnedFolderLineProps {
  row: DrawnFolderRow;
  selected: boolean;
  holdOpensMenu: boolean;
  onPress: () => void;
  newButton: ReactNode;
  renderMenu?: (state: FolderMenuState) => ReactNode;
  onMenuOpenChange: (open: boolean) => void;
}

/** The list's own folder row, standing alone. */
function PinnedFolderLine({ row, holdOpensMenu, onPress, ...line }: PinnedFolderLineProps) {
  const menu = useContextMenu();
  const openMenu = useCallback(() => menu.setOpen(true), [menu]);
  return (
    <FolderRow
      folder={row.folder}
      isProject={row.project !== undefined}
      collapsed
      hasChildren={false}
      depth={0}
      state={row.state}
      threadCount={row.threadCount}
      summary={row.summary}
      wantsYou={row.wantsYou}
      placeKey={row.placeKey}
      placeName={row.placeName}
      foldsOut={false}
      holdOpensMenu={holdOpensMenu}
      onToggle={onPress}
      // Native has no right click. On the web a long press handler would keep a held finger's right
      // click from the row, which opens its menu for it.
      onLongPress={isWeb ? undefined : openMenu}
      {...line}
    />
  );
}

/**
 * A pinned folder or Space: the list's own row with its hover panel, New button and menu, which a
 * right click opens too. A menu with only Unpin stands in for it on native, where a long press opens
 * it, and for a Space that has no folder yet.
 */
function PinnedFolderFrame({
  onUnpin,
  disableHoverPreview = false,
  testID,
  menuTestID,
  ...line
}: Omit<PinnedFolderLineProps, "onMenuOpenChange"> & {
  onUnpin: () => void;
  disableHoverPreview?: boolean;
  testID: string;
  menuTestID: string;
}) {
  const [menuOpen, setMenuOpen] = useState(false);
  const { folder, hasChildren } = line.row;
  return (
    <ContextMenu onOpenChange={setMenuOpen}>
      <ContextMenuTrigger contextOnly enabledOnWeb={line.renderMenu === undefined} testID={testID}>
        <FolderRowHoverCard
          folderId={folder.id}
          name={folder.name}
          hasContents={hasChildren}
          disabled={menuOpen || disableHoverPreview}
        >
          <PinnedFolderLine {...line} onMenuOpenChange={setMenuOpen} />
        </FolderRowHoverCard>
      </ContextMenuTrigger>
      <ContextMenuContent align="start" width={200} testID={menuTestID}>
        <ContextMenuItem leading={UNPIN_ICON} onSelect={onUnpin} testID={`${menuTestID}-unpin`}>
          {UNPIN_LABEL}
        </ContextMenuItem>
      </ContextMenuContent>
    </ContextMenu>
  );
}

type FolderControls = Pick<FolderRowControls, "renderFolderMenu" | "renderNewButton">;

const PinnedFolder = memo(function PinnedFolder({
  row,
  onBeforeNavigate,
  holdOpensMenu,
  disableHoverPreview,
  renderFolderMenu,
  renderNewButton,
}: FolderControls & {
  row: DrawnFolderRow;
  onBeforeNavigate?: () => void;
  holdOpensMenu: boolean;
  disableHoverPreview?: boolean;
}) {
  const { id } = row.folder;
  const selected = useSidebarFocusStore(
    (state) => state.focus?.target.kind === "folder" && state.focus.target.folderId === id,
  );
  const show = useCallback(() => {
    onBeforeNavigate?.();
    useSidebarFocusStore.getState().setFocus({
      target: { kind: "folder", folderId: id },
      ancestors: [],
    });
  }, [id, onBeforeNavigate]);
  const unpin = useCallback(() => {
    unpinFolder(id);
  }, [id]);
  const renderMenu = useCallback(
    (state: FolderMenuState) => renderFolderMenu({ ...row, hasChildren: false }, state),
    [renderFolderMenu, row],
  );
  const newButton = useMemo(() => renderNewButton(id), [id, renderNewButton]);
  return (
    <PinnedFolderFrame
      row={row}
      selected={selected}
      holdOpensMenu={holdOpensMenu}
      onPress={show}
      onUnpin={unpin}
      disableHoverPreview={disableHoverPreview}
      newButton={newButton}
      renderMenu={renderMenu}
      testID={`global-pinned-folder-${id}`}
      menuTestID={`global-pinned-folder-context-${id}`}
    />
  );
});

const PinnedSpace = memo(function PinnedSpace({
  row,
  entry,
  hasFolder,
  onBeforeNavigate,
  holdOpensMenu,
  disableHoverPreview,
  renderFolderMenu,
  renderNewButton,
}: FolderControls & {
  row: DrawnFolderRow;
  entry: SidebarWorkspaceEntry;
  /** False before the Space has a folder: its menu and New button would act on nothing. */
  hasFolder: boolean;
  onBeforeNavigate?: () => void;
  holdOpensMenu: boolean;
  disableHoverPreview?: boolean;
}) {
  const { serverId, workspaceId, workspaceKey } = entry;
  const open = useCallback(() => {
    onBeforeNavigate?.();
    navigateToWorkspace({ serverId, workspaceId });
  }, [onBeforeNavigate, serverId, workspaceId]);
  const togglePin = useSidebarWorkspacePinController();
  const unpin = useCallback(() => {
    if (entry.pinnedAt != null) togglePin(entry);
  }, [entry, togglePin]);
  const renderMenu = useCallback(
    (state: FolderMenuState) => renderFolderMenu({ ...row, hasChildren: false }, state),
    [renderFolderMenu, row],
  );
  const newButton = useMemo(
    () => (hasFolder ? renderNewButton(row.folder.id) : null),
    [hasFolder, renderNewButton, row.folder.id],
  );
  return (
    <PinnedFolderFrame
      row={row}
      selected={false}
      holdOpensMenu={holdOpensMenu}
      onPress={open}
      onUnpin={unpin}
      disableHoverPreview={disableHoverPreview}
      newButton={newButton}
      renderMenu={hasFolder ? renderMenu : undefined}
      testID={`global-pinned-workspace-${workspaceKey}`}
      menuTestID={`global-pinned-workspace-context-${workspaceKey}`}
    />
  );
});

const PinnedThread = memo(function PinnedThread({
  row,
  isDragging,
  onBeforeNavigate,
  renderThreadMenu,
  renderThreadContextMenu,
}: Pick<FolderRowControls, "renderThreadMenu" | "renderThreadContextMenu"> & {
  row: DrawnThreadRow;
  isDragging?: boolean;
  onBeforeNavigate?: () => void;
}) {
  const { thread, state, fold, key, count, needYou, working } = row;
  // Always folded here, so the row also counts what waits for the owner in the threads under it.
  const openQuestions = thread.row.openQuestions + (fold === null ? 0 : row.questionsBelow);
  const questionsSince = fold === null ? thread.row.questionsSince : thread.ownerWaitSince;
  const line = useMemo(
    () =>
      state === thread.row.state && openQuestions === thread.row.openQuestions
        ? thread.row
        : { ...thread.row, state, openQuestions, questionsSince },
    [openQuestions, questionsSince, state, thread.row],
  );
  const parent = useMemo<FolderThreadParent | undefined>(
    () =>
      fold === null
        ? undefined
        : { threadKey: key, folded: true, focused: false, count, needYou, working },
    [count, fold, key, needYou, working],
  );
  // Nothing folds out here, so its menu does not offer Expand.
  const menuRow = useMemo<DrawnThreadRow>(() => ({ ...row, fold: null }), [row]);
  const renderMenu = useCallback(
    (title: string, menu: FolderThreadMenuState) => renderThreadMenu(menuRow, title, menu),
    [menuRow, renderThreadMenu],
  );
  const renderContextMenu = useCallback(
    (title: string) => renderThreadContextMenu(menuRow, title),
    [menuRow, renderThreadContextMenu],
  );
  return (
    <FolderThreadLine
      serverId={thread.serverId}
      workspaceId={thread.workspaceId}
      open={row.open}
      row={line}
      pinned
      isDragging={isDragging}
      indentLevel={0}
      nested={false}
      placeKey={null}
      placeName={row.projectName}
      workspace={row.workspace}
      parent={parent}
      foldsOut={false}
      onBeforeNavigate={onBeforeNavigate}
      renderMenu={renderMenu}
      renderContextMenu={renderContextMenu}
    />
  );
});

/** Draws rows from what the list itself shows; each keeps its object until something in it changes. */
function useRowDrawing(controls: FolderRowControls) {
  const { marks, rollups, summaries } = useFolderSidebar();
  const { allProjects, workspaceEntriesByKey } = useSidebarModel();
  const { folderMenuFacts, isPlacedByHand, starterTitleOf } = controls;
  const open = useOpenThreadInList();
  const projectNames = useMemo(
    () => new Map(allProjects.map((project) => [project.viewKey, project.projectName])),
    [allProjects],
  );
  const drawing = useMemo(
    () => ({
      levelOffset: 0,
      marks,
      rollups,
      summaries,
      projectNames,
      projectFolders: NO_PROJECT_FOLDERS,
      workspaceBySpaceKey: workspaceEntriesByKey,
      open,
      folderMenuFacts,
      isPlacedByHand,
      starterTitleOf,
      openedThreads: NOTHING_OPENED,
      focusedThread: null,
    }),
    [
      folderMenuFacts,
      isPlacedByHand,
      marks,
      open,
      projectNames,
      rollups,
      starterTitleOf,
      summaries,
      workspaceEntriesByKey,
    ],
  );
  return { drawing, projectNames, workspaceEntriesByKey };
}

function useDrawnRows(
  rows: readonly Row[],
  drawing: ReturnType<typeof useRowDrawing>["drawing"],
): DrawnFolderListRow[] {
  const [keepUnchangedRows] = useState(createDrawnRowKeeper);
  return useMemo(
    () => keepUnchangedRows(drawFolderRows({ ...drawing, rows })),
    [drawing, keepUnchangedRows, rows],
  );
}

type PinnedListItem =
  | { kind: "folder"; key: string; row: DrawnFolderRow }
  | {
      kind: "workspace";
      key: string;
      row: DrawnFolderRow;
      entry: SidebarWorkspaceEntry;
      hasFolder: boolean;
    }
  | { kind: "thread"; key: string; row: DrawnThreadRow };

const pinnedItemKey = (item: PinnedListItem): string => item.key;

function savePinnedItemOrder(items: readonly PinnedListItem[]): void {
  const { pinnedWorkspaceOrder, setPinnedWorkspaceOrder } = useSidebarOrderStore.getState();
  const change = {
    currentOrder: pinnedWorkspaceOrder,
    reorderedVisibleKeys: items.map(pinnedItemKey),
  };
  if (hasVisibleOrderChanged(change)) setPinnedWorkspaceOrder(mergeWithRemainder(change));
}

/**
 * The Pinned section's rows, drawn by the components, data and menus of the list below it, so a
 * pinned item looks and answers as its own row does. Rows stand at the top level, fold nothing
 * out, and reorder by drag-and-drop through `pinnedWorkspaceOrder`.
 */
export function PinnedRows({
  folders,
  workspaces,
  threads,
  onBeforeNavigate,
}: {
  folders: readonly TreeFolder[];
  workspaces: readonly SidebarWorkspaceEntry[];
  threads: readonly PinnedSidebarThread[];
  onBeforeNavigate?: () => void;
}) {
  const { treeState, tree, actions, marks, rollups } = useFolderSidebar();
  const { allProjects } = useSidebarModel();
  const savedOrder = useSidebarOrderStore((state) => state.pinnedWorkspaceOrder);
  const controls = useFolderRowControls({
    treeState,
    tree,
    actions,
    projects: allProjects,
    onBeforeNavigate,
  });
  const { drawing, projectNames, workspaceEntriesByKey } = useRowDrawing(controls);
  const folderRows = useDrawnRows(
    useMemo(() => folders.map((folder) => folderRowOf(tree, folder)), [folders, tree]),
    drawing,
  );
  const spaceRows = useDrawnRows(
    useMemo(
      () => workspaces.map((entry) => folderRowOf(tree, spaceFolderOf(entry))),
      [tree, workspaces],
    ),
    drawing,
  );
  const threadRows = useDrawnRows(
    useMemo(() => threads.map((pin) => threadRowOf(tree, pin)), [threads, tree]),
    drawing,
  );
  const orderedItems = useMemo(() => {
    const items: PinnedListItem[] = [];
    for (const row of folderRows) {
      if (row.kind === "folder") items.push({ kind: "folder", key: row.key, row });
    }
    for (let index = 0; index < spaceRows.length; index += 1) {
      const row = spaceRows[index];
      const entry = workspaces[index];
      if (row?.kind === "folder" && entry) {
        items.push({
          kind: "workspace",
          key: entry.workspaceKey,
          row,
          entry,
          hasFolder: tree.folders.has(row.folder.id),
        });
      }
    }
    for (const row of threadRows) {
      if (row.kind === "thread") items.push({ kind: "thread", key: row.key, row });
    }
    return savedOrder.length > 0
      ? applyStoredOrdering({ items, storedOrder: [...savedOrder], getKey: pinnedItemKey })
      : items;
  }, [folderRows, savedOrder, spaceRows, threadRows, tree.folders, workspaces]);
  const draggable = !isNative && orderedItems.length > 1;
  const { renderFolderMenu, renderNewButton, renderThreadMenu, renderThreadContextMenu } = controls;
  const renderPinnedItem = useCallback(
    ({
      item,
      isActive,
    }: Pick<DraggableRenderItemInfo<PinnedListItem>, "item" | "isActive">): ReactElement => {
      if (item.kind === "folder") {
        return (
          <PinnedFolder
            key={item.key}
            row={item.row}
            onBeforeNavigate={onBeforeNavigate}
            holdOpensMenu={!draggable}
            disableHoverPreview={isActive}
            renderFolderMenu={renderFolderMenu}
            renderNewButton={renderNewButton}
          />
        );
      }
      if (item.kind === "workspace") {
        return (
          <PinnedSpace
            key={item.key}
            row={item.row}
            entry={item.entry}
            hasFolder={item.hasFolder}
            onBeforeNavigate={onBeforeNavigate}
            holdOpensMenu={!draggable}
            disableHoverPreview={isActive}
            renderFolderMenu={renderFolderMenu}
            renderNewButton={renderNewButton}
          />
        );
      }
      return (
        <PinnedThread
          key={item.key}
          row={item.row}
          isDragging={isActive}
          onBeforeNavigate={onBeforeNavigate}
          renderThreadMenu={renderThreadMenu}
          renderThreadContextMenu={renderThreadContextMenu}
        />
      );
    },
    [
      draggable,
      onBeforeNavigate,
      renderFolderMenu,
      renderNewButton,
      renderThreadContextMenu,
      renderThreadMenu,
    ],
  );
  return (
    <FolderPreviewProvider
      folders={tree.folders}
      rollups={rollups}
      marks={marks}
      workspaceEntries={workspaceEntriesByKey}
      placeNames={projectNames}
    >
      {draggable ? (
        <SidebarDraggableList
          testID="global-pinned-draggable-list"
          data={orderedItems}
          keyExtractor={pinnedItemKey}
          renderItem={renderPinnedItem}
          onDragEnd={savePinnedItemOrder}
          scrollEnabled={false}
        />
      ) : (
        orderedItems.map((item) => renderPinnedItem({ item, isActive: false }))
      )}
    </FolderPreviewProvider>
  );
}
