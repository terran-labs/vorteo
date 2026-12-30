import { useSidebarWorkspaceBudget } from "./workspace-row-budget";
import { openFactoryInstructions, useProjectFactory } from "./factory-instructions";
import { isSystemFactoryRole } from "@/workspace/lifecycle/system-workspace";
import { factoryOverviewRoute } from "./project-factory-model";
import { selectWorkspace } from "@/stores/session-store-hooks/selectors";
import { useIsCompactFormFactor } from "@/constants/layout";
import { useVortonTouch } from "@/vorton-touch";
import { useWorkspaceArchiveBlockReason } from "@/workspace/lifecycle/archive";
import type { SidebarSurfaceBackdrop } from "@/styles/surface-backdrop";
import { followRowSurface, hoverStyle } from "@/styles/hover";
import { useWorkspaceSessionMenu } from "@/workspace/use-workspace-session-menu";
import {
  useCallback,
  useMemo,
  type ComponentProps,
  type PropsWithChildren,
  type ReactElement,
  type ReactNode,
} from "react";
import { useWorkspaceChecklistProgress } from "@/task-checklist/workspace-progress";
import { formatChecklistProgressDetail } from "@/task-checklist/progress-flower";
import { SIDEBAR_OPTIONAL_MARKS_WIDTH, useSidebarWidth } from "./sidebar-width";
import { sidebarTrailingActionStyles, useSidebarRowActionFill } from "./trailing-actions";
import { useSidebarActionSize } from "./use-sidebar-action-size";
import { SidebarWorkspaceMenuTrigger } from "./workspace-menu-reveal";
import { useTranslation } from "react-i18next";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import {
  Archive,
  LockKeyhole,
  Circle,
  CircleCheck,
  Copy,
  Factory,
  FileText,
  FolderInput,
  MoreVertical,
  Import as ImportIcon,
  Settings,
  Pencil,
  Pin,
  PinOff,
  Tag,
} from "lucide-react-native";
import { PressHighlight } from "@/components/ui/press-highlight";
import { StyleSheet as NativeStyleSheet } from "react-native";
import { isWeb } from "@/constants/platform";
import { router } from "expo-router";
import { useInstalledPlugins } from "@/plugins/registry";
import {
  useFactoryMembership,
  selectFactoryMembership,
  FACTORY_MANAGED_EXPLANATION,
} from "@/workspace/lifecycle/factory-membership";
import { useSessionStore } from "@/stores/session-store";
import { useSystemManaged } from "@/workspace/lifecycle/system-membership";
import { WorkspaceLifecycleMenuItems } from "@/workspace/lifecycle/menu-items";
import { useProjectMoveRequest } from "@/workspace/project-move/request";
import { useMoveToSidebarFolderAction } from "@/sidebar-folders/actions";
import { projectFolderScope } from "@/sidebar-folders/tree";
import { useWorkspaceRenameDoubleClick } from "./workspace-rename-press";
import { getForgePresentation, normalizeForge } from "@/git/forge";
import type { SidebarWorkspaceEntry } from "@/hooks/use-sidebar-workspaces-list";
import { useAppSettings } from "@/hooks/use-settings";
import { densityIconProps } from "@/styles/density";
import type { Theme } from "@/styles/theme";
import type { ShortcutKey } from "@/utils/format-shortcut";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSubTrigger,
} from "@/components/ui/dropdown-menu";
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuTrigger,
} from "@/components/ui/context-menu";
import { Shortcut } from "@/components/ui/shortcut";
import { Tooltip, TooltipTrigger, TooltipContent, TooltipText } from "@/components/ui/tooltip";
import { OpenInFileManagerMenuItem } from "@/workspace/open-in-file-manager/menu-item";
import { useThreadFoldersSupported } from "@/sidebar-folders/actions";
import { resolveSidebarWorkspaceAccessibilityLabel } from "@/components/sidebar/sidebar-workspace-title";
import {
  selectWorkspaceServiceSummary,
  workspaceServiceLabelKey,
  type WorkspaceServiceSummary,
} from "@/components/sidebar/workspace-meta-row";
import {
  useWorkspaceLabelMenuPages,
  WORKSPACE_LABEL_PAGE_ID,
  type WorkspaceLabelTarget,
} from "@/workspace-labels/picker";
import { useWorkspaceNamedState } from "@/workspace-status/use-workspace-status-state";

// Assistive technology ignores a selected state on a button, so the web announces the open thread
// with `aria-current`, as SidebarPageRow does.
function currentPageProps(selected: boolean | undefined) {
  return selected ? { "aria-current": "page" as const } : null;
}

const foregroundMutedColorMapping = (theme: Theme) => ({
  color: theme.colors.foregroundMuted,
});

const ThemedMoreVertical = withUnistyles(MoreVertical);
const ThemedImport = withUnistyles(ImportIcon);
const ThemedSettings = withUnistyles(Settings);
const ThemedCopy = withUnistyles(Copy);
const ThemedArchive = withUnistyles(Archive);
const ThemedLock = withUnistyles(LockKeyhole);
const lockedLeadingIcon = <ThemedLock size={14} uniProps={foregroundMutedColorMapping} />;
const ThemedCircle = withUnistyles(Circle);
const ThemedPencil = withUnistyles(Pencil);
const ThemedCircleCheck = withUnistyles(CircleCheck);
const ThemedPin = withUnistyles(Pin);
const ThemedPinOff = withUnistyles(PinOff);
const ThemedTag = withUnistyles(Tag);
const ThemedFolderInput = withUnistyles(FolderInput);
const ThemedFactory = withUnistyles(Factory);
const ThemedFileText = withUnistyles(FileText);
const factoryLeadingIcon = <ThemedFactory size={14} uniProps={foregroundMutedColorMapping} />;
const instructionsLeadingIcon = <ThemedFileText size={14} uniProps={foregroundMutedColorMapping} />;
const moveLeadingIcon = <ThemedFolderInput size={14} uniProps={foregroundMutedColorMapping} />;

const importLeadingIcon = <ThemedImport size={14} uniProps={foregroundMutedColorMapping} />;
const setupLeadingIcon = <ThemedSettings size={14} uniProps={foregroundMutedColorMapping} />;
const copyLeadingIcon = <ThemedCopy size={14} uniProps={foregroundMutedColorMapping} />;
const renameLeadingIcon = <ThemedPencil size={14} uniProps={foregroundMutedColorMapping} />;
const markAsReadLeadingIcon = (
  <ThemedCircleCheck size={14} uniProps={foregroundMutedColorMapping} />
);
const markAsUnreadLeadingIcon = <ThemedCircle size={14} uniProps={foregroundMutedColorMapping} />;
const archiveLeadingIcon = <ThemedArchive size={14} uniProps={foregroundMutedColorMapping} />;
const pinLeadingIcon = <ThemedPin size={14} uniProps={foregroundMutedColorMapping} />;
const unpinLeadingIcon = <ThemedPinOff size={14} uniProps={foregroundMutedColorMapping} />;

// On web the kebab strokes with the trigger's CSS color, so CSS hover recolors it.
const triggerIconProps = densityIconProps(
  "sm",
  isWeb ? () => ({ color: "currentColor" }) : foregroundMutedColorMapping,
);
const triggerIcon = <ThemedMoreVertical uniProps={triggerIconProps} />;

export interface SidebarWorkspaceMenuProps {
  workspaceKey: string;
  /** Offers Move to folder within this project when its folders exist. */
  projectViewKey?: string;
  /** Names the workspace in the Move to folder dialog. */
  workspaceTitle?: string;
  backdrop?: SidebarSurfaceBackdrop;
  serverId?: string;
  workspaceId?: string;
  workspaceLabels?: readonly string[];
  onImportSession?: () => void;
  importSessionDisabled?: boolean;
  onShowSetup?: () => void;
  onCopyPath?: () => void;
  onCopyBranchName?: () => void;
  onRename?: () => void;
  onMarkAsRead?: () => void;
  onMarkAsUnread?: () => void;
  onArchive: () => void;
  archiveLabel?: string;
  archiveStatus?: "idle" | "pending" | "success";
  archivePendingLabel?: string;
  archiveShortcutKeys?: ShortcutKey[][] | null;
  isPinned?: boolean;
  onTogglePin?: () => void;
  openInFileManagerPath?: string | null;
  /**
   * Lifted so the row that reveals the kebab can keep it mounted while its menu is up. See
   * `useOpenKebabMenuVisibility`.
   */
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  /** Leads the menu: what a row without room for it has to say about itself. */
  children?: ReactNode;
}

export interface SidebarWorkspaceMenuItemsProps extends Omit<
  SidebarWorkspaceMenuProps,
  "onArchive" | "open" | "onOpenChange" | "children"
> {
  onArchive?: () => void;
  testIDPrefix?: string;
  /** Custom leading icon for Move to project (e.g. the current project's badge). */
  moveToProjectLeading?: ReactElement | null;
  /** Custom trailing content for Move to project (e.g. the current project's name). */
  moveToProjectTrailing?: ReactElement | null;
  /** Overrides Move to folder… (used by thread rows to move the thread in the folder sidebar). */
  onMoveToFolder?: () => void;
  /** Drawn right below Move to folder: a thread row's Sort automatically. */
  sortItem?: ReactNode;
}

type MenuSurface = "context" | "dropdown";

function WorkspaceMenuItem({
  surface,
  children,
  ...props
}: PropsWithChildren<
  Omit<ComponentProps<typeof DropdownMenuItem>, "children"> & {
    surface: MenuSurface;
  }
>) {
  if (surface === "context") {
    return <ContextMenuItem {...props}>{children}</ContextMenuItem>;
  }
  return <DropdownMenuItem {...props}>{children}</DropdownMenuItem>;
}

function WorkspaceArchiveMenuItem({
  surface,
  serverId,
  workspaceId,
  workspaceKey,
  testIDPrefix,
  onArchive,
  archiveLabel,
  archiveStatus,
  archivePendingLabel,
  archiveShortcutKeys,
}: Pick<
  SidebarWorkspaceMenuProps,
  | "serverId"
  | "workspaceId"
  | "workspaceKey"
  | "onArchive"
  | "archiveLabel"
  | "archiveStatus"
  | "archivePendingLabel"
  | "archiveShortcutKeys"
> & { surface: MenuSurface; testIDPrefix?: string }) {
  const { t } = useTranslation();
  const membership = useFactoryMembership(serverId ?? "", workspaceId ?? "");
  const nativeArchiveBlockReason = useWorkspaceArchiveBlockReason(
    serverId ?? "",
    workspaceId ?? "",
  );
  const archiveBlockReason = membership ? FACTORY_MANAGED_EXPLANATION : nativeArchiveBlockReason;
  const archiveProtected = archiveBlockReason !== null;
  const compact = useIsCompactFormFactor();
  const touch = useVortonTouch();
  const showArchiveHint = archiveProtected && (compact || touch);
  const archiveTrailing = useMemo(
    () => (archiveShortcutKeys ? <Shortcut chord={archiveShortcutKeys} /> : null),
    [archiveShortcutKeys],
  );
  return (
    <WorkspaceMenuItem
      surface={surface}
      testID={
        testIDPrefix ? `${testIDPrefix}-archive` : `sidebar-workspace-menu-archive-${workspaceKey}`
      }
      leading={archiveProtected ? lockedLeadingIcon : archiveLeadingIcon}
      trailing={archiveProtected ? null : archiveTrailing}
      disabled={archiveProtected}
      description={showArchiveHint ? (archiveBlockReason ?? undefined) : undefined}
      tooltip={archiveProtected ? (archiveBlockReason ?? undefined) : undefined}
      status={archiveStatus}
      pendingLabel={archivePendingLabel}
      onSelect={archiveProtected ? undefined : onArchive}
    >
      {archiveLabel ?? t("sidebar.workspace.actions.archive")}
    </WorkspaceMenuItem>
  );
}

function WorkspaceMoveMenuItems({
  surface,
  itemId,
  canMove,
  serverId,
  workspaceId,
  workspaceKey,
  workspaceTitle,
  projectViewKey,
  moveToProjectLeading,
  moveToProjectTrailing,
  onMoveToFolder,
  sortItem,
}: {
  surface: MenuSurface;
  itemId: (action: string) => string;
  canMove: boolean;
  serverId?: string;
  workspaceId?: string;
  workspaceKey: string;
  workspaceTitle?: string;
  projectViewKey?: string;
  moveToProjectLeading?: ReactElement | null;
  moveToProjectTrailing?: ReactElement | null;
  onMoveToFolder?: () => void;
  sortItem?: ReactNode;
}) {
  const { t } = useTranslation();
  // Where the folder sidebar is drawn, moving between folders is the only move.
  const foldersDrawn = useThreadFoldersSupported();
  const moveToProjectOffered = canMove && !foldersDrawn;
  const moveProject = useCallback(() => {
    if (serverId && workspaceId) useProjectMoveRequest.getState().open({ serverId, workspaceId });
  }, [serverId, workspaceId]);
  const folderScope = useMemo(() => projectFolderScope(projectViewKey ?? ""), [projectViewKey]);
  const moveToFolder = useMoveToSidebarFolderAction({
    scope: folderScope,
    entry: workspaceKey,
    title: workspaceTitle ?? workspaceKey,
  });
  const resolvedMoveToFolder = onMoveToFolder ?? (projectViewKey ? moveToFolder : null);
  return (
    <>
      {moveToProjectOffered ? (
        <WorkspaceMenuItem
          surface={surface}
          testID={itemId("move-project")}
          leading={moveToProjectLeading ?? moveLeadingIcon}
          trailing={moveToProjectTrailing ?? undefined}
          onSelect={moveProject}
        >
          Move to project
        </WorkspaceMenuItem>
      ) : null}
      {resolvedMoveToFolder ? (
        <WorkspaceMenuItem
          surface={surface}
          testID={itemId("move-folder")}
          leading={moveLeadingIcon}
          onSelect={resolvedMoveToFolder}
        >
          {t("sidebar.folders.actions.moveToFolder")}
        </WorkspaceMenuItem>
      ) : null}
      {sortItem}
    </>
  );
}

export function WorkspaceMenuItems({
  surface,
  testIDPrefix,
  onImportSession,
  importSessionDisabled,
  onShowSetup,
  workspaceKey,
  projectViewKey,
  workspaceTitle,
  serverId,
  workspaceId,
  onCopyPath,
  onCopyBranchName,
  onRename,
  onMarkAsRead,
  onMarkAsUnread,
  onArchive,
  archiveLabel,
  archiveStatus,
  archivePendingLabel,
  archiveShortcutKeys,
  isPinned,
  onTogglePin,
  openInFileManagerPath,
  moveToProjectLeading,
  moveToProjectTrailing,
  onMoveToFolder,
  sortItem,
}: SidebarWorkspaceMenuItemsProps & { surface: MenuSurface }): ReactNode {
  const { t } = useTranslation();
  const { membership, canMove, renameAction, archiveAction } = useManagedWorkspaceActions({
    serverId,
    workspaceId,
    onRename,
    onArchive,
  });
  const itemId = useCallback(
    (action: string) =>
      testIDPrefix
        ? `${testIDPrefix}-${action}`
        : `sidebar-workspace-menu-${action}-${workspaceKey}`,
    [testIDPrefix, workspaceKey],
  );
  const labelLeading = useMemo(
    () => <ThemedTag size={14} uniProps={foregroundMutedColorMapping} />,
    [],
  );

  return (
    <>
      {serverId && workspaceId ? (
        <WorkspaceLifecycleMenuItems serverId={serverId} workspaceId={workspaceId} />
      ) : null}
      {onCopyPath ? (
        <WorkspaceMenuItem
          surface={surface}
          testID={itemId("copy-path")}
          leading={copyLeadingIcon}
          onSelect={onCopyPath}
        >
          {t("sidebar.workspace.actions.copyPath")}
        </WorkspaceMenuItem>
      ) : null}
      {onCopyBranchName ? (
        <WorkspaceMenuItem
          surface={surface}
          testID={itemId("copy-branch-name")}
          leading={copyLeadingIcon}
          onSelect={onCopyBranchName}
        >
          {t("sidebar.workspace.actions.copyBranchName")}
        </WorkspaceMenuItem>
      ) : null}
      {renameAction ? (
        <WorkspaceMenuItem
          surface={surface}
          testID={itemId("rename")}
          leading={renameLeadingIcon}
          onSelect={renameAction}
        >
          {t("sidebar.workspace.actions.rename")}
        </WorkspaceMenuItem>
      ) : null}
      <WorkspaceMoveMenuItems
        surface={surface}
        itemId={itemId}
        canMove={canMove}
        serverId={serverId}
        workspaceId={workspaceId}
        workspaceKey={workspaceKey}
        workspaceTitle={workspaceTitle}
        projectViewKey={projectViewKey}
        moveToProjectLeading={moveToProjectLeading}
        moveToProjectTrailing={moveToProjectTrailing}
        onMoveToFolder={onMoveToFolder}
        sortItem={sortItem}
      />
      {onMarkAsRead ? (
        <WorkspaceMenuItem
          surface={surface}
          testID={itemId("mark-as-read")}
          leading={markAsReadLeadingIcon}
          onSelect={onMarkAsRead}
        >
          Mark as read
        </WorkspaceMenuItem>
      ) : null}
      {onMarkAsUnread ? (
        <WorkspaceMenuItem
          surface={surface}
          testID={itemId("mark-as-unread")}
          leading={markAsUnreadLeadingIcon}
          onSelect={onMarkAsUnread}
        >
          Mark as unread
        </WorkspaceMenuItem>
      ) : null}
      {onTogglePin ? (
        <WorkspaceMenuItem
          surface={surface}
          testID={itemId("pin")}
          leading={isPinned ? unpinLeadingIcon : pinLeadingIcon}
          onSelect={onTogglePin}
        >
          {isPinned ? t("sidebar.workspace.actions.unpin") : t("sidebar.workspace.actions.pin")}
        </WorkspaceMenuItem>
      ) : null}
      {serverId && workspaceId ? (
        <DropdownMenuSubTrigger
          id={WORKSPACE_LABEL_PAGE_ID}
          leading={labelLeading}
          testID={itemId("labels")}
        >
          Tag As
        </DropdownMenuSubTrigger>
      ) : null}
      <OpenInFileManagerMenuItem
        surface={surface}
        path={openInFileManagerPath}
        testID={itemId("open-folder")}
      />
      {onImportSession ? (
        <WorkspaceMenuItem
          surface={surface}
          testID={itemId("import-agent")}
          leading={importLeadingIcon}
          disabled={importSessionDisabled}
          onSelect={onImportSession}
        >
          {t("workspace.header.actions.importSession")}
        </WorkspaceMenuItem>
      ) : null}
      {onShowSetup ? (
        <WorkspaceMenuItem
          surface={surface}
          testID={itemId("show-setup")}
          leading={setupLeadingIcon}
          onSelect={onShowSetup}
        >
          {t("workspace.header.actions.showSetup")}
        </WorkspaceMenuItem>
      ) : null}
      <FactoryWorkspaceMenuActions
        testIDPrefix={testIDPrefix}
        surface={surface}
        workspaceKey={workspaceKey}
        serverId={serverId}
        workspaceId={workspaceId}
        membership={membership}
        onArchive={archiveAction}
        archiveLabel={archiveLabel}
        archiveStatus={archiveStatus}
        archivePendingLabel={archivePendingLabel}
        archiveShortcutKeys={archiveShortcutKeys}
      />
    </>
  );
}

/** Managed workspaces drop the actions their owner refuses: Factory moves, Vorteo System edits. */
function useManagedWorkspaceActions({
  serverId,
  workspaceId,
  onRename,
  onArchive,
}: Pick<SidebarWorkspaceMenuItemsProps, "serverId" | "workspaceId" | "onRename" | "onArchive">) {
  const membership = useFactoryMembership(serverId ?? "", workspaceId ?? "");
  const systemManaged = useSystemManaged(serverId ?? "", workspaceId ?? "");
  return {
    membership,
    canMove: Boolean(serverId && workspaceId && !membership && !systemManaged),
    renameAction: systemManaged ? undefined : onRename,
    archiveAction: systemManaged ? undefined : onArchive,
  };
}

interface FactoryWorkspaceMenuActionsProps extends Pick<
  SidebarWorkspaceMenuItemsProps,
  | "testIDPrefix"
  | "workspaceKey"
  | "serverId"
  | "workspaceId"
  | "onArchive"
  | "archiveLabel"
  | "archiveStatus"
  | "archivePendingLabel"
  | "archiveShortcutKeys"
> {
  surface: MenuSurface;
  membership: ReturnType<typeof useFactoryMembership>;
}

function FactoryWorkspaceMenuActions({
  testIDPrefix,
  surface,
  workspaceKey,
  serverId,
  workspaceId,
  membership,
  onArchive,
  archiveLabel,
  archiveStatus,
  archivePendingLabel,
  archiveShortcutKeys,
}: FactoryWorkspaceMenuActionsProps) {
  const roleWorkspace = useSessionStore((state) =>
    selectWorkspace(state, serverId ?? "", workspaceId ?? ""),
  );
  const roleState = useProjectFactory(
    serverId ?? "",
    roleWorkspace?.projectId ?? "",
    Boolean(
      roleWorkspace?.factoryMembership?.installationId.startsWith("project-factory:") ||
      isSystemFactoryRole(roleWorkspace?.systemMembership?.role),
    ),
  );
  const instructionRole = roleState.data?.roles.find((role) => role.workspaceId === workspaceId);
  const { t } = useTranslation();
  const openInstructions = useCallback(() => {
    if (instructionRole && serverId && roleWorkspace)
      openFactoryInstructions({
        serverId,
        projectId: roleWorkspace.projectId,
        role: instructionRole.role,
      });
  }, [instructionRole, serverId, roleWorkspace]);
  const plugins = useInstalledPlugins();
  const factoryPlugin = plugins.find(
    (plugin) => plugin.serverId === serverId && plugin.id === "factory",
  );
  // Same destination as the Factory card: the built-in overview for a per-project Factory,
  // and the plugin surface an older host still serves for a legacy membership.
  const overviewRoute = useMemo(
    () =>
      serverId && membership
        ? factoryOverviewRoute(
            {
              serverId,
              projectId: membership.projectId,
              installationId: membership.installationId,
            },
            factoryPlugin,
          )
        : null,
    [serverId, membership, factoryPlugin],
  );
  const hasOverview = overviewRoute !== null;
  const openFactory = useCallback(() => {
    if (!serverId || !workspaceId || !membership || !overviewRoute) return;
    const current = selectFactoryMembership(useSessionStore.getState(), serverId, workspaceId);
    if (
      current?.installationId !== membership.installationId ||
      current.projectId !== membership.projectId
    )
      return;
    router.navigate(overviewRoute);
  }, [serverId, workspaceId, membership, overviewRoute]);
  return (
    <>
      {instructionRole && serverId && roleWorkspace ? (
        <WorkspaceMenuItem
          surface={surface}
          leading={instructionsLeadingIcon}
          onSelect={openInstructions}
        >
          {t("projectFactory.instructions")}
        </WorkspaceMenuItem>
      ) : null}

      {membership ? (
        <WorkspaceMenuItem
          surface={surface}
          testID={
            testIDPrefix
              ? `${testIDPrefix}-factory`
              : `sidebar-workspace-menu-factory-${workspaceKey}`
          }
          leading={factoryLeadingIcon}
          description={
            hasOverview
              ? "Turn Factory off and reconcile retained work before removal."
              : "Factory overview is unavailable on this host. Ordinary archive and deletion remain unavailable."
          }
          disabled={!hasOverview}
          onSelect={openFactory}
        >
          Open Factory
        </WorkspaceMenuItem>
      ) : null}
      {onArchive ? (
        <WorkspaceArchiveMenuItem
          testIDPrefix={testIDPrefix}
          surface={surface}
          serverId={serverId}
          workspaceId={workspaceId}
          workspaceKey={workspaceKey}
          onArchive={onArchive}
          archiveLabel={archiveLabel}
          archiveStatus={archiveStatus}
          archivePendingLabel={archivePendingLabel}
          archiveShortcutKeys={archiveShortcutKeys}
        />
      ) : null}
    </>
  );
}

export function SidebarWorkspaceMenu({
  onImportSession,
  importSessionDisabled,
  onShowSetup,
  workspaceKey,
  projectViewKey,
  workspaceTitle,
  backdrop = "surfaceSidebar",
  serverId,
  workspaceId,
  workspaceLabels,
  onCopyPath,
  onCopyBranchName,
  onRename,
  onMarkAsRead,
  onMarkAsUnread,
  onArchive,
  archiveLabel,
  archiveStatus,
  archivePendingLabel,
  archiveShortcutKeys,
  isPinned,
  onTogglePin,
  openInFileManagerPath,
  open,
  onOpenChange,
  children,
}: SidebarWorkspaceMenuProps) {
  const actionSize = useSidebarActionSize();
  // Laid over a row's end, the button fills the row's height as a thread's own menu does there.
  const fillRow = useSidebarRowActionFill();
  const actionStyle = useMemo(
    () =>
      fillRow
        ? [
            sidebarTrailingActionStyles.kebabFullHeight,
            sidebarTrailingActionStyles.kebabFullHeightEdge,
          ]
        : [
            styles.trigger,
            styles.backdrop(backdrop),
            styles.triggerHoverable,
            actionSize && styles.alignedTrigger,
            actionSize,
          ],
    [actionSize, backdrop, fillRow],
  );
  const { t } = useTranslation();
  const workspaceTarget = useMemo<WorkspaceLabelTarget | null>(
    () =>
      serverId && workspaceId ? { serverId, workspaceId, labels: workspaceLabels ?? [] } : null,
    [serverId, workspaceId, workspaceLabels],
  );
  const pages = useWorkspaceLabelMenuPages(workspaceTarget);
  return (
    <DropdownMenu compactMode="sheet" open={open} onOpenChange={onOpenChange}>
      <Tooltip enabledOnDesktop={!open} enabledOnMobile={false}>
        <TooltipTrigger asChild>
          <SidebarWorkspaceMenuTrigger
            hitSlop={actionSize ? 0 : 8}
            style={actionStyle}
            accessibilityLabel={t("sidebar.workspace.actions.menu")}
            testID={`sidebar-workspace-kebab-${workspaceKey}`}
          >
            {triggerIcon}
          </SidebarWorkspaceMenuTrigger>
        </TooltipTrigger>
        <TooltipContent>
          <TooltipText label={t("sidebar.workspace.actions.menu")} />
        </TooltipContent>
      </Tooltip>
      <DropdownMenuContent
        testID={`sidebar-workspace-menu-content-${workspaceKey}`}
        align="end"
        width={260}
        pages={pages}
        sheetTitle={t("sidebar.workspace.actions.menu")}
      >
        {children}
        <WorkspaceMenuItems
          onImportSession={onImportSession}
          importSessionDisabled={importSessionDisabled}
          onShowSetup={onShowSetup}
          surface="dropdown"
          workspaceKey={workspaceKey}
          projectViewKey={projectViewKey}
          workspaceTitle={workspaceTitle}
          serverId={serverId}
          workspaceId={workspaceId}
          workspaceLabels={workspaceLabels}
          onCopyPath={onCopyPath}
          onCopyBranchName={onCopyBranchName}
          onRename={onRename}
          onMarkAsRead={onMarkAsRead}
          onMarkAsUnread={onMarkAsUnread}
          onArchive={onArchive}
          archiveLabel={archiveLabel}
          archiveStatus={archiveStatus}
          archivePendingLabel={archivePendingLabel}
          archiveShortcutKeys={archiveShortcutKeys}
          isPinned={isPinned}
          onTogglePin={onTogglePin}
          openInFileManagerPath={openInFileManagerPath}
        />
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

type ContextTriggerProps = Omit<
  ComponentProps<typeof ContextMenuTrigger>,
  "children" | "enabledOnMobile" | "highlightStyle"
>;

export function SidebarWorkspaceContextMenu({
  children,
  contextMenuOpen,
  onContextMenuOpenChange,
  workspace,
  leadingProjectName,
  hostBadgeLabel,
  serviceSummary,
  workspaceKey,
  onCopyPath,
  onCopyBranchName,
  onRename,
  onMarkAsRead,
  onMarkAsUnread,
  onArchive,
  archiveLabel,
  archiveStatus,
  archivePendingLabel,
  archiveShortcutKeys,
  isPinned,
  onTogglePin,
  openInFileManagerPath,
  accessibilityLabel,
  highlightStyle,
  ...triggerProps
}: PropsWithChildren<
  SidebarWorkspaceMenuItemsProps &
    ContextTriggerProps & {
      contextMenuOpen: boolean;
      onContextMenuOpenChange: (open: boolean) => void;
      workspace: SidebarWorkspaceEntry;
      leadingProjectName?: string | null;
      hostBadgeLabel?: string | null;
      serviceSummary?: WorkspaceServiceSummary | null;
      highlightStyle: ComponentProps<typeof ContextMenuTrigger>["highlightStyle"];
    }
>) {
  const sessionMenu = useWorkspaceSessionMenu(workspace.serverId, workspace.workspaceId);
  const systemManaged = useSystemManaged(workspace.serverId, workspace.workspaceId);
  const renameTriggerRef = useWorkspaceRenameDoubleClick({
    enabled: !triggerProps.disabled && !systemManaged,
    onRename,
  });
  const {
    settings: { workspaceTitleSource, sidebarRowItems },
  } = useAppSettings();
  const { t } = useTranslation();
  const width = useSidebarWidth();
  const rowBudget = useSidebarWorkspaceBudget();
  const hiddenHost = rowBudget?.layout.hidden.includes("host");
  const checklistInRowName =
    width < SIDEBAR_OPTIONAL_MARKS_WIDTH || !sidebarRowItems.activityBadges;
  const fallbackChecklistProgress = useWorkspaceChecklistProgress(
    workspace.serverId,
    workspace.workspaceId,
    checklistInRowName && !rowBudget,
  );
  const checklistProgress = rowBudget ? rowBudget.checklistProgress : fallbackChecklistProgress;
  const pullRequestLabel = workspace.prHint
    ? t("workspace.git.pr.accessibility.pullRequest", {
        number: workspace.prHint.number,
        context: getForgePresentation(normalizeForge(workspace.prHint.forge)).changeRequestContext,
      })
    : null;
  const accessibleService = serviceSummary ?? selectWorkspaceServiceSummary(workspace.scripts);
  const namedState = useWorkspaceNamedState(workspace);
  const rowAccessibilityLabel = resolveSidebarWorkspaceAccessibilityLabel({
    workspace: { ...workspace, statusBucket: namedState },
    workspaceTitleSource,
    leadingProjectName,
    hostBadgeLabel: hostBadgeLabel ?? (hiddenHost ? t("sidebar.display.show.host") : null),
    pullRequestLabel,
    serviceLabel: accessibleService
      ? t(workspaceServiceLabelKey(accessibleService), {
          name: accessibleService.name,
        })
      : null,
    checklistLabel:
      checklistInRowName && checklistProgress && checklistProgress.total > 0
        ? formatChecklistProgressDetail(checklistProgress, t)
        : null,
    hiddenMarkLabels: rowBudget?.hiddenLabels,
    t,
  });
  const workspaceTarget = useMemo<WorkspaceLabelTarget>(
    () => ({
      serverId: workspace.serverId,
      workspaceId: workspace.workspaceId,
      labels: workspace.labels ?? [],
    }),
    [workspace],
  );
  const pages = useWorkspaceLabelMenuPages(workspaceTarget);

  return (
    <>
      {sessionMenu.sheet}
      <ContextMenu open={contextMenuOpen} onOpenChange={onContextMenuOpenChange}>
        <ContextMenuTrigger
          {...triggerProps}
          triggerRef={renameTriggerRef}
          enabledOnMobile={false}
          accessibilityLabel={isWeb ? undefined : (accessibilityLabel ?? rowAccessibilityLabel)}
          {...(isWeb && {
            accessibilityRole: undefined,
            accessibilityState: undefined,
            tabIndex: -1,
            "aria-selected": undefined,
          })}
          highlightStyle={highlightStyle}
        >
          {/* Keep the keyboard target beside the row content, which has its own controls. */}
          {isWeb ? (
            <PressHighlight
              accessibilityRole="button"
              accessibilityLabel={accessibilityLabel ?? rowAccessibilityLabel}
              accessibilityState={triggerProps.accessibilityState}
              {...currentPageProps(triggerProps["aria-selected"])}
              disabled={triggerProps.disabled}
              onPressIn={triggerProps.onPressIn}
              onPressOut={triggerProps.onPressOut}
              onTouchMove={triggerProps.onTouchMove}
              onPress={triggerProps.onPress}
              style={NativeStyleSheet.absoluteFill}
              testID="sidebar-workspace-navigation"
            />
          ) : null}
          {children}
        </ContextMenuTrigger>
        <ContextMenuContent
          align="start"
          width={260}
          testID={`sidebar-workspace-context-menu-${workspaceKey}`}
          pages={pages}
        >
          <WorkspaceMenuItems
            {...sessionMenu}
            surface="context"
            workspaceKey={workspaceKey}
            projectViewKey={workspace.projectViewKey}
            workspaceTitle={workspace.name}
            serverId={workspaceTarget.serverId}
            workspaceId={workspaceTarget.workspaceId}
            workspaceLabels={workspaceTarget.labels}
            onCopyPath={onCopyPath}
            onCopyBranchName={onCopyBranchName}
            onRename={onRename}
            onMarkAsRead={onMarkAsRead}
            onMarkAsUnread={onMarkAsUnread}
            onArchive={onArchive}
            archiveLabel={archiveLabel}
            archiveStatus={archiveStatus}
            archivePendingLabel={archivePendingLabel}
            archiveShortcutKeys={archiveShortcutKeys}
            isPinned={isPinned}
            onTogglePin={onTogglePin}
            openInFileManagerPath={openInFileManagerPath}
          />
        </ContextMenuContent>
      </ContextMenu>
    </>
  );
}

const styles = StyleSheet.create((theme) => ({
  backdrop: (backdrop: SidebarSurfaceBackdrop) => followRowSurface(theme.colors[backdrop]),
  alignedTrigger: {
    marginLeft: 0,
    marginRight: 0,
    alignItems: "center",
    justifyContent: "center",
    flexShrink: 0,
  },
  trigger: {
    width: { xs: 44, md: 18 },
    height: { xs: 44, md: 18 },
    alignItems: "center",
    justifyContent: "center",
    borderRadius: 0,
    marginLeft: 2,
    // Center the compact box on the 20px title line it is anchored to.
    marginTop: { xs: -6, md: 0 },
    // MoreVertical paints only around the center of its SVG. Keep the padded hit box, but
    // pull the painted dots through that unused view-box space onto the trailing-content rail.
    marginRight: { xs: -14, md: -7 },
  },
  triggerHoverable: hoverStyle(
    {
      borderRadius: theme.borderRadius.md,
      backgroundColor: theme.colors.hoverFill,
      color: theme.colors.foreground,
    },
    { color: theme.colors.foregroundMuted },
  ),
}));
