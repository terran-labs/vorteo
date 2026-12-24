import { useCallback, useMemo, type ReactNode } from "react";
import { Text, View } from "react-native";
import {
  Archive,
  ArrowDownUp,
  ChevronDown,
  ChevronRight,
  FolderInput,
  Unlink,
  MoreVertical,
  Pin,
  PinOff,
} from "lucide-react-native";
import { useTranslation } from "react-i18next";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import { WorkspaceMenuItems } from "@/components/sidebar/sidebar-workspace-menu";
import {
  sidebarTrailingActionStyles,
  useSidebarRowActionFill,
} from "@/components/sidebar/trailing-actions";
import { useSidebarActionSize } from "@/components/sidebar/use-sidebar-action-size";
import { useSidebarArchiveThreadAction } from "@/components/sidebar/workspace-thread-rows";
import { ContextMenuItem } from "@/components/ui/context-menu";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
  type MenuPageDefinition,
} from "@/components/ui/dropdown-menu";
import { Tooltip, TooltipContent, TooltipText, TooltipTrigger } from "@/components/ui/tooltip";
import { isWeb } from "@/constants/platform";
import { useFolderThreadFoldStore } from "@/folders-view/state/thread-fold-store";
import type { ThreadRef } from "@/folders-view/model/tree-wire";
import type { SidebarWorkspaceEntry } from "@/hooks/sidebar-workspaces-view-model";
import { useSidebarThreadPinController, useThreadPinState } from "@/hooks/use-sidebar-thread-pins";
import { useSidebarFocus } from "@/sidebar-focus/context";
import { useActiveWorkspaceSelection } from "@/stores/navigation-active-workspace-store";
import type { Theme } from "@/styles/theme";
import { useDetachSubagent } from "@/subagents/use-detach-subagent";
import { useWorkspaceLabelMenuPages } from "@/workspace-labels/picker";
import { useWorkspaceMenuActions } from "@/workspace/use-workspace-menu-actions";
import { useWorkspaceSessionMenu } from "@/workspace/use-workspace-session-menu";
import { FolderPlaceIcon } from "./folder-row";

const mutedColorMapping = (theme: Theme) => ({ color: theme.colors.foregroundMuted });
// On web the kebab strokes with the trigger's CSS color, so CSS hover recolors it.
const kebabIconMapping = isWeb ? () => ({ color: "currentColor" }) : mutedColorMapping;

const ThemedMoreVertical = withUnistyles(MoreVertical);
const ThemedFolderInput = withUnistyles(FolderInput);
const ThemedArrowDownUp = withUnistyles(ArrowDownUp);
const ThemedChevronDown = withUnistyles(ChevronDown);
const ThemedChevronRight = withUnistyles(ChevronRight);
const ThemedPin = withUnistyles(Pin);
const ThemedPinOff = withUnistyles(PinOff);
const ThemedArchive = withUnistyles(Archive);
const ThemedUnlink = withUnistyles(Unlink);

const kebabIcon = <ThemedMoreVertical size={14} uniProps={kebabIconMapping} />;
const moveLeadingIcon = <ThemedFolderInput size={14} uniProps={mutedColorMapping} />;
const sortLeadingIcon = <ThemedArrowDownUp size={14} uniProps={mutedColorMapping} />;
const expandLeadingIcon = <ThemedChevronRight size={14} uniProps={mutedColorMapping} />;
const collapseLeadingIcon = <ThemedChevronDown size={14} uniProps={mutedColorMapping} />;
const pinLeadingIcon = <ThemedPin size={14} uniProps={mutedColorMapping} />;
const unpinLeadingIcon = <ThemedPinOff size={14} uniProps={mutedColorMapping} />;
const detachLeadingIcon = <ThemedUnlink size={14} uniProps={mutedColorMapping} />;
const archiveLeadingIcon = <ThemedArchive size={14} uniProps={mutedColorMapping} />;

const NO_PIN = () => {};

type MenuSurface = "context" | "dropdown";

/** A thread's place among the threads drawn with it in the folder sidebar. */
export interface FolderThreadFamily {
  /** The thread's tree entry, which its fold is kept by. */
  threadKey: string;
  /** Threads are drawn under this one. */
  holdsThreads?: boolean;
  /** The thread this one is drawn under, which it can be detached from. */
  starter?: { title: string };
}

export interface FolderThreadMenuProps {
  serverId: string;
  threadId: string;
  title: string;
  workspace?: SidebarWorkspaceEntry;
  projectKey: string | null;
  projectName: string;
  canMoveToFolder: boolean;
  onMoveToFolder: (thread: ThreadRef, title: string) => void;
  /** Set only while the owner's own place holds the thread: lets it sort with the others again. */
  onSortAutomatically?: () => void;
  family?: FolderThreadFamily;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}

/**
 * The hover-revealed ⋮ actions menu on a folder sidebar thread row. Carries the full original
 * sidebar workspace actions alongside thread-specific Move to folder, Pin, and Archive, with the
 * current project's badge and name shown on Move to project.
 */
export function FolderThreadMenu(props: FolderThreadMenuProps): ReactNode {
  if (props.workspace) {
    return <WorkspaceBackedThreadMenu {...props} workspace={props.workspace} />;
  }
  return <FallbackThreadMenu {...props} />;
}

interface FolderThreadContextMenuInput {
  serverId: string;
  threadId: string;
  title: string;
  workspace?: SidebarWorkspaceEntry;
  projectKey: string | null;
  projectName: string;
  canMoveToFolder: boolean;
  onMoveToFolder: (thread: ThreadRef, title: string) => void;
  /** Set only while the owner's own place holds the thread: lets it sort with the others again. */
  onSortAutomatically?: () => void;
  family?: FolderThreadFamily;
}

export function FolderThreadContextMenuBody(props: FolderThreadContextMenuInput): ReactNode {
  if (props.workspace) {
    return <WorkspaceBackedThreadContextItems {...props} workspace={props.workspace} />;
  }
  return <FallbackThreadMenuItems {...props} surface="context" />;
}

/** Sort automatically, the same entry in every menu of a thread; none for a thread that sorts. */
function SortThreadMenuItem({
  surface,
  threadId,
  onSelect,
}: {
  surface: MenuSurface;
  threadId: string;
  onSelect?: () => void;
}) {
  const { t } = useTranslation();
  if (!onSelect) return null;
  const Item = surface === "context" ? ContextMenuItem : DropdownMenuItem;
  return (
    <Item
      leading={sortLeadingIcon}
      onSelect={onSelect}
      testID={`folder-sidebar-thread-menu-${threadId}-sort`}
    >
      {t("sidebar.threads.sortAutomatically")}
    </Item>
  );
}

function useSortThreadItem(surface: MenuSurface, threadId: string, onSelect?: () => void) {
  return useMemo(
    () => <SortThreadMenuItem surface={surface} threadId={threadId} onSelect={onSelect} />,
    [onSelect, surface, threadId],
  );
}

/** Folds or opens the threads a thread started, and detaches a thread from its starter. */
function ThreadFamilyItems({
  serverId,
  threadId,
  family,
  surface,
  testIDPrefix,
}: {
  serverId: string;
  threadId: string;
  family: FolderThreadFamily | undefined;
  surface: MenuSurface;
  testIDPrefix: string;
}) {
  const { t } = useTranslation();
  const threadKey = family?.threadKey ?? "";
  const expanded = useFolderThreadFoldStore((state) => state.opened[threadKey] === true);
  const setFolded = useFolderThreadFoldStore((state) => state.setFolded);
  const focused = useSidebarFocus()?.focus;
  const isFocusTop = focused?.kind === "thread" && focused.threadKey === threadKey;
  const toggle = useCallback(
    () => setFolded(threadKey, expanded),
    [expanded, setFolded, threadKey],
  );
  const detach = useDetachSubagent();
  const handleDetach = useCallback(
    () => detach({ serverId, agentId: threadId }),
    [detach, serverId, threadId],
  );
  if (!family) return null;
  const Item = surface === "context" ? ContextMenuItem : DropdownMenuItem;
  const starterTitle = family.starter?.title;
  return (
    <>
      {family.holdsThreads && !isFocusTop ? (
        <Item
          leading={expanded ? collapseLeadingIcon : expandLeadingIcon}
          onSelect={toggle}
          testID={`${testIDPrefix}-${expanded ? "collapse" : "expand"}`}
        >
          {expanded ? t("sidebar.threadFamily.hide") : t("sidebar.threadFamily.show")}
        </Item>
      ) : null}
      {family.starter ? (
        <Item leading={detachLeadingIcon} onSelect={handleDetach} testID={`${testIDPrefix}-detach`}>
          {starterTitle
            ? t("sidebar.threadFamily.detach", { parent: starterTitle })
            : t("sidebar.threadFamily.detachUntitled")}
        </Item>
      ) : null}
    </>
  );
}

function useMoveToProjectTrailing(projectKey: string | null, projectName: string) {
  return useMemo(
    () =>
      projectName ? (
        <View style={styles.projectTrailing}>
          {projectKey ? (
            <FolderPlaceIcon placeKey={projectKey} placeName={projectName} size={16} />
          ) : null}
          <Text style={styles.projectValue} numberOfLines={1}>
            {projectName}
          </Text>
        </View>
      ) : null,
    [projectKey, projectName],
  );
}

function WorkspaceBackedThreadMenu({
  workspace,
  serverId,
  threadId,
  title,
  projectKey,
  projectName,
  canMoveToFolder,
  onMoveToFolder,
  onSortAutomatically,
  family,
  open,
  onOpenChange,
}: FolderThreadMenuProps & { workspace: SidebarWorkspaceEntry }) {
  const { t } = useTranslation();
  const selection = useActiveWorkspaceSelection();
  const selected =
    selection?.serverId === workspace.serverId && selection.workspaceId === workspace.workspaceId;
  const actions = useWorkspaceMenuActions({
    workspace,
    selected,
    canPin: false,
    onToggleWorkspacePin: NO_PIN,
  });
  const session = useWorkspaceSessionMenu(workspace.serverId, workspace.workspaceId);
  const labelTarget = useMemo(
    () => ({
      serverId: workspace.serverId,
      workspaceId: workspace.workspaceId,
      labels: workspace.labels ?? [],
    }),
    [workspace.labels, workspace.serverId, workspace.workspaceId],
  );
  const pages = useWorkspaceLabelMenuPages(labelTarget);
  const { canPin, isPinned } = useThreadPinState(serverId, threadId);
  const toggleThreadPin = useSidebarThreadPinController();
  const handleTogglePin = useCallback(
    () => toggleThreadPin({ serverId, agentId: threadId }),
    [serverId, threadId, toggleThreadPin],
  );
  const handleArchiveThread = useSidebarArchiveThreadAction({
    serverId,
    agentId: threadId,
    title,
  });
  const handleMoveToFolder = useCallback(
    () => onMoveToFolder({ serverId, threadId }, title),
    [onMoveToFolder, serverId, threadId, title],
  );
  const moveToProjectTrailing = useMoveToProjectTrailing(
    projectKey ?? workspace.projectViewKey,
    projectName,
  );
  const sortItem = useSortThreadItem("dropdown", threadId, onSortAutomatically);

  return (
    <>
      {session.sheet}
      <ThreadMenuShell
        threadId={threadId}
        open={open}
        onOpenChange={onOpenChange}
        pages={pages}
        width={260}
      >
        <ThreadFamilyItems
          serverId={serverId}
          threadId={threadId}
          family={family}
          surface="dropdown"
          testIDPrefix={`folder-sidebar-thread-menu-${threadId}`}
        />
        <WorkspaceMenuItems
          surface="dropdown"
          testIDPrefix={`folder-sidebar-thread-menu-${threadId}`}
          workspaceKey={workspace.workspaceKey}
          projectViewKey={workspace.projectViewKey}
          workspaceTitle={title}
          serverId={workspace.serverId}
          workspaceId={workspace.workspaceId}
          workspaceLabels={workspace.labels}
          onCopyPath={actions.handleCopyPath}
          onCopyBranchName={
            workspace.projectKind === "git" ? actions.handleCopyBranchName : undefined
          }
          moveToProjectTrailing={moveToProjectTrailing}
          onMoveToFolder={canMoveToFolder ? handleMoveToFolder : undefined}
          sortItem={sortItem}
          onMarkAsRead={actions.hasClearableAttention ? actions.handleMarkAsRead : undefined}
          onMarkAsUnread={actions.canMarkUnread ? actions.handleMarkAsUnread : undefined}
          isPinned={isPinned}
          onTogglePin={canPin ? handleTogglePin : undefined}
          openInFileManagerPath={workspace.workspaceDirectory}
          onImportSession={session.onImportSession}
          importSessionDisabled={session.importSessionDisabled}
        />
        <DropdownMenuItem
          destructive
          leading={archiveLeadingIcon}
          onSelect={handleArchiveThread}
          testID={`folder-sidebar-thread-menu-${threadId}-archive`}
        >
          {t("sidebar.threads.archive")}
        </DropdownMenuItem>
      </ThreadMenuShell>
    </>
  );
}

function WorkspaceBackedThreadContextItems({
  workspace,
  serverId,
  threadId,
  title,
  projectKey,
  projectName,
  canMoveToFolder,
  onMoveToFolder,
  onSortAutomatically,
  family,
}: FolderThreadContextMenuInput & { workspace: SidebarWorkspaceEntry }) {
  const { t } = useTranslation();
  const selection = useActiveWorkspaceSelection();
  const selected =
    selection?.serverId === workspace.serverId && selection.workspaceId === workspace.workspaceId;
  const actions = useWorkspaceMenuActions({
    workspace,
    selected,
    canPin: false,
    onToggleWorkspacePin: NO_PIN,
  });
  const session = useWorkspaceSessionMenu(workspace.serverId, workspace.workspaceId);
  const { canPin, isPinned } = useThreadPinState(serverId, threadId);
  const toggleThreadPin = useSidebarThreadPinController();
  const handleTogglePin = useCallback(
    () => toggleThreadPin({ serverId, agentId: threadId }),
    [serverId, threadId, toggleThreadPin],
  );
  const handleArchiveThread = useSidebarArchiveThreadAction({
    serverId,
    agentId: threadId,
    title,
  });
  const handleMoveToFolder = useCallback(
    () => onMoveToFolder({ serverId, threadId }, title),
    [onMoveToFolder, serverId, threadId, title],
  );
  const moveToProjectTrailing = useMoveToProjectTrailing(
    projectKey ?? workspace.projectViewKey,
    projectName,
  );
  const sortItem = useSortThreadItem("context", threadId, onSortAutomatically);

  return (
    <>
      {session.sheet}
      <ThreadFamilyItems
        serverId={serverId}
        threadId={threadId}
        family={family}
        surface="context"
        testIDPrefix={`sidebar-thread-context-${threadId}`}
      />
      <WorkspaceMenuItems
        surface="context"
        testIDPrefix={`sidebar-thread-context-${threadId}`}
        workspaceKey={workspace.workspaceKey}
        projectViewKey={workspace.projectViewKey}
        workspaceTitle={title}
        serverId={workspace.serverId}
        workspaceId={workspace.workspaceId}
        workspaceLabels={workspace.labels}
        onCopyPath={actions.handleCopyPath}
        onCopyBranchName={
          workspace.projectKind === "git" ? actions.handleCopyBranchName : undefined
        }
        moveToProjectTrailing={moveToProjectTrailing}
        onMoveToFolder={canMoveToFolder ? handleMoveToFolder : undefined}
        sortItem={sortItem}
        onMarkAsRead={actions.hasClearableAttention ? actions.handleMarkAsRead : undefined}
        onMarkAsUnread={actions.canMarkUnread ? actions.handleMarkAsUnread : undefined}
        isPinned={isPinned}
        onTogglePin={canPin ? handleTogglePin : undefined}
        openInFileManagerPath={workspace.workspaceDirectory}
        onImportSession={session.onImportSession}
        importSessionDisabled={session.importSessionDisabled}
      />
      <ContextMenuItem
        destructive
        leading={archiveLeadingIcon}
        onSelect={handleArchiveThread}
        testID={`sidebar-thread-context-archive-${threadId}`}
      >
        {t("sidebar.threads.archive")}
      </ContextMenuItem>
    </>
  );
}

function FallbackThreadMenu(props: FolderThreadMenuProps) {
  return (
    <ThreadMenuShell
      threadId={props.threadId}
      open={props.open}
      onOpenChange={props.onOpenChange}
      width={220}
    >
      <FallbackThreadMenuItems {...props} surface="dropdown" />
    </ThreadMenuShell>
  );
}

function FallbackThreadMenuItems({
  serverId,
  threadId,
  title,
  canMoveToFolder,
  onMoveToFolder,
  onSortAutomatically,
  family,
  surface,
}: FolderThreadContextMenuInput & { surface: MenuSurface }) {
  const { t } = useTranslation();
  const Item = surface === "context" ? ContextMenuItem : DropdownMenuItem;
  const { canPin, isPinned } = useThreadPinState(serverId, threadId);
  const toggleThreadPin = useSidebarThreadPinController();
  const handleTogglePin = useCallback(
    () => toggleThreadPin({ serverId, agentId: threadId }),
    [serverId, threadId, toggleThreadPin],
  );
  const handleArchiveThread = useSidebarArchiveThreadAction({
    serverId,
    agentId: threadId,
    title,
  });
  const handleMoveToFolder = useCallback(
    () => onMoveToFolder({ serverId, threadId }, title),
    [onMoveToFolder, serverId, threadId, title],
  );
  return (
    <>
      <ThreadFamilyItems
        serverId={serverId}
        threadId={threadId}
        family={family}
        surface={surface}
        testIDPrefix={`folder-sidebar-thread-menu-${threadId}`}
      />
      {canMoveToFolder ? (
        <Item
          leading={moveLeadingIcon}
          onSelect={handleMoveToFolder}
          testID={`folder-sidebar-thread-menu-${threadId}-move-folder`}
        >
          {t("sidebar.folders.actions.moveToFolder")}
        </Item>
      ) : null}
      <SortThreadMenuItem surface={surface} threadId={threadId} onSelect={onSortAutomatically} />
      {canPin ? (
        <Item
          leading={isPinned ? unpinLeadingIcon : pinLeadingIcon}
          onSelect={handleTogglePin}
          testID={`folder-sidebar-thread-menu-${threadId}-pin`}
        >
          {isPinned ? t("sidebar.threads.unpin") : t("sidebar.threads.pin")}
        </Item>
      ) : null}
      <Item
        destructive
        leading={archiveLeadingIcon}
        onSelect={handleArchiveThread}
        testID={`folder-sidebar-thread-menu-${threadId}-archive`}
      >
        {t("sidebar.threads.archive")}
      </Item>
    </>
  );
}

function ThreadMenuShell({
  threadId,
  open,
  onOpenChange,
  pages,
  width,
  children,
}: {
  threadId: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  pages?: readonly MenuPageDefinition[];
  width: number;
  children: ReactNode;
}) {
  const { t } = useTranslation();
  const actionSize = useSidebarActionSize();
  const fillRow = useSidebarRowActionFill();
  const triggerStyle = useMemo(
    () =>
      fillRow
        ? [
            sidebarTrailingActionStyles.kebabFullHeight,
            sidebarTrailingActionStyles.kebabFullHeightEdge,
          ]
        : [sidebarTrailingActionStyles.kebab, actionSize],
    [actionSize, fillRow],
  );
  const menuLabel = t("sidebar.workspace.actions.menu");
  return (
    <DropdownMenu compactMode="sheet" open={open} onOpenChange={onOpenChange}>
      <Tooltip delayDuration={300} enabledOnDesktop={!open} enabledOnMobile={false}>
        <TooltipTrigger asChild passive>
          <DropdownMenuTrigger
            style={triggerStyle}
            accessibilityRole="button"
            accessibilityLabel={menuLabel}
            testID={`folder-sidebar-thread-menu-${threadId}`}
          >
            {kebabIcon}
          </DropdownMenuTrigger>
        </TooltipTrigger>
        <TooltipContent>
          <TooltipText label={menuLabel} />
        </TooltipContent>
      </Tooltip>
      <DropdownMenuContent
        align="end"
        width={width}
        pages={pages}
        sheetTitle={menuLabel}
        testID={`folder-sidebar-thread-menu-content-${threadId}`}
      >
        {children}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/** Label submenu pages for a thread row's right-click context menu when backed by a workspace. */
export function useFolderThreadContextPages(
  workspace: SidebarWorkspaceEntry | undefined,
): readonly MenuPageDefinition[] | undefined {
  const target = useMemo(
    () =>
      workspace
        ? {
            serverId: workspace.serverId,
            workspaceId: workspace.workspaceId,
            labels: workspace.labels ?? [],
          }
        : null,
    [workspace],
  );
  const pages = useWorkspaceLabelMenuPages(target);
  return workspace ? pages : undefined;
}

const styles = StyleSheet.create((theme) => ({
  projectTrailing: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[1.5],
    minWidth: 0,
  },
  projectValue: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
    maxWidth: 110,
    flexShrink: 1,
  },
}));
