import { memo, useCallback, useMemo, useState, type ReactNode } from "react";
import { PinOff } from "lucide-react-native";
import { withUnistyles } from "react-native-unistyles";
import { useSidebarModel } from "@/components/sidebar/sidebar-model";
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuTrigger,
  useContextMenu,
} from "@/components/ui/context-menu";
import { isWeb } from "@/constants/platform";
import { UNPIN_LABEL } from "@/folders-view/dialogs/words";
import { setFolderPinnedPatch } from "@/folders-view/model/actions";
import type { FolderListRow, FolderTree } from "@/folders-view/model/rows";
import {
  readTreeState,
  treeFolderEntry,
  treeFolderIdForSpace,
  treeThreadEntry,
  type TreeFolder,
} from "@/folders-view/model/tree-wire";
import type { SidebarWorkspaceEntry } from "@/hooks/sidebar-workspaces-view-model";
import type { PinnedSidebarThread } from "@/hooks/use-sidebar-thread-pins";
import { useSidebarWorkspacePinController } from "@/hooks/use-sidebar-workspace-pin";
import { useSidebarFocusStore } from "@/sidebar-focus/store";
import { useSidebarFolderStore } from "@/sidebar-folders/store";
import { commitSidebarPatch } from "@/sidebar-state/local";
import { navigateToWorkspace } from "@/stores/navigation-active-workspace-store";
import type { Theme } from "@/styles/theme";
import { useFolderSidebar } from "../state/folder-sidebar-provider";
import type { FolderSidebarThread } from "../state/folder-view-threads";
import { isFolderSetupInFlight } from "../state/use-folder-setup";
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

function unpinFolder(folderId: string): void {
  // Folder edits wait while the sidebar's folders are still being set up, as in the folder menu.
  if (isFolderSetupInFlight()) return;
  const patch = setFolderPinnedPatch(readTreeState(useSidebarFolderStore.getState()), {
    folderId,
    pinned: false,
  });
  if (patch) commitSidebarPatch(patch);
}

interface PinnedFolderLineProps {
  row: DrawnFolderRow;
  selected: boolean;
  onPress: () => void;
  newButton: ReactNode;
  renderMenu?: (state: { open: boolean; onOpenChange: (open: boolean) => void }) => ReactNode;
}

/** The list's own folder row, standing alone. */
function PinnedFolderLine({ row, onPress, ...line }: PinnedFolderLineProps) {
  // Native has no right click, so a long press opens the row's menu.
  const menu = useContextMenu();
  const openMenu = useCallback(() => {
    if (!isWeb) menu.setOpen(true);
  }, [menu]);
  return (
    <FolderRow
      folder={row.folder}
      isProject={row.project !== undefined}
      collapsed
      hasChildren={false}
      depth={0}
      state={row.state}
      threadCount={row.threadCount}
      summary={null}
      wantsYou={row.wantsYou}
      placeKey={row.placeKey}
      placeName={row.placeName}
      foldsOut={false}
      onToggle={onPress}
      onLongPress={openMenu}
      {...line}
    />
  );
}

/**
 * A pinned folder or Space: the list's own row with its hover panel, New button and ⋮ menu. Right
 * click, or a long press on touch, also offers Unpin, which the row in the list does not have.
 */
function PinnedFolderFrame({
  onUnpin,
  testID,
  menuTestID,
  ...line
}: PinnedFolderLineProps & {
  onUnpin: () => void;
  testID: string;
  menuTestID: string;
}) {
  const [menuOpen, setMenuOpen] = useState(false);
  const { folder, hasChildren } = line.row;
  return (
    <ContextMenu onOpenChange={setMenuOpen}>
      <ContextMenuTrigger contextOnly testID={testID}>
        <FolderRowHoverCard
          folderId={folder.id}
          name={folder.name}
          hasContents={hasChildren}
          disabled={menuOpen}
        >
          <PinnedFolderLine {...line} />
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
  renderFolderMenu,
  renderNewButton,
}: FolderControls & { row: DrawnFolderRow }) {
  const { id } = row.folder;
  const selected = useSidebarFocusStore(
    (state) => state.focus?.target.kind === "folder" && state.focus.target.folderId === id,
  );
  const show = useCallback(() => {
    useSidebarFocusStore.getState().setFocus({
      target: { kind: "folder", folderId: id },
      ancestors: [],
    });
  }, [id]);
  const unpin = useCallback(() => unpinFolder(id), [id]);
  const renderMenu = useCallback(
    (state: { open: boolean; onOpenChange: (open: boolean) => void }) =>
      renderFolderMenu({ ...row, hasChildren: false }, state),
    [renderFolderMenu, row],
  );
  const newButton = useMemo(() => renderNewButton(id), [id, renderNewButton]);
  return (
    <PinnedFolderFrame
      row={row}
      selected={selected}
      onPress={show}
      onUnpin={unpin}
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
  renderFolderMenu,
  renderNewButton,
}: FolderControls & {
  row: DrawnFolderRow;
  entry: SidebarWorkspaceEntry;
  /** False before the Space has a folder: its menu and New button would act on nothing. */
  hasFolder: boolean;
  onBeforeNavigate?: () => void;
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
    (state: { open: boolean; onOpenChange: (open: boolean) => void }) =>
      renderFolderMenu({ ...row, hasChildren: false }, state, unpin),
    [renderFolderMenu, row, unpin],
  );
  const newButton = useMemo(
    () => (hasFolder ? renderNewButton(row.folder.id) : null),
    [hasFolder, renderNewButton, row.folder.id],
  );
  return (
    <PinnedFolderFrame
      row={row}
      selected={false}
      onPress={open}
      onUnpin={unpin}
      newButton={newButton}
      renderMenu={hasFolder ? renderMenu : undefined}
      testID={`global-pinned-workspace-${workspaceKey}`}
      menuTestID={`global-pinned-workspace-context-${workspaceKey}`}
    />
  );
});

const PinnedThread = memo(function PinnedThread({
  row,
  onBeforeNavigate,
  renderThreadMenu,
  renderThreadContextMenu,
}: Pick<FolderRowControls, "renderThreadMenu" | "renderThreadContextMenu"> & {
  row: DrawnThreadRow;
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

/**
 * The Pinned section's rows, drawn by the components, data and menus of the list below it, so a
 * pinned item looks and answers as its own row does. They differ only where they must: a pinned
 * row stands at the top level, folds nothing out and is not dragged.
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
  const { renderFolderMenu, renderNewButton, renderThreadMenu, renderThreadContextMenu } = controls;
  return (
    <FolderPreviewProvider
      folders={tree.folders}
      rollups={rollups}
      marks={marks}
      workspaceEntries={workspaceEntriesByKey}
      placeNames={projectNames}
    >
      {folderRows.map((row) =>
        row.kind === "folder" ? (
          <PinnedFolder
            key={row.key}
            row={row}
            renderFolderMenu={renderFolderMenu}
            renderNewButton={renderNewButton}
          />
        ) : null,
      )}
      {spaceRows.map((row, index) => {
        const entry = workspaces[index];
        return row.kind === "folder" && entry ? (
          <PinnedSpace
            key={entry.workspaceKey}
            row={row}
            entry={entry}
            hasFolder={tree.folders.has(row.folder.id)}
            onBeforeNavigate={onBeforeNavigate}
            renderFolderMenu={renderFolderMenu}
            renderNewButton={renderNewButton}
          />
        ) : null;
      })}
      {threadRows.map((row) =>
        row.kind === "thread" ? (
          <PinnedThread
            key={row.key}
            row={row}
            onBeforeNavigate={onBeforeNavigate}
            renderThreadMenu={renderThreadMenu}
            renderThreadContextMenu={renderThreadContextMenu}
          />
        ) : null,
      )}
    </FolderPreviewProvider>
  );
}
