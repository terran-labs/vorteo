import { router } from "expo-router";
import { Fragment, useCallback, useMemo, useState, type ReactNode } from "react";
import { MoreVertical } from "lucide-react-native";
import { useTranslation } from "react-i18next";
import { withUnistyles } from "react-native-unistyles";
import { useProjectMenuTarget } from "@/components/sidebar-workspace-list";
import { WorkspaceMenuItems } from "@/components/sidebar/sidebar-workspace-menu";
import {
  sidebarTrailingActionStyles,
  useSidebarRowActionFill,
} from "@/components/sidebar/trailing-actions";
import { useSidebarActionSize } from "@/components/sidebar/use-sidebar-action-size";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
  type MenuPageDefinition,
} from "@/components/ui/dropdown-menu";
import { Tooltip, TooltipContent, TooltipText, TooltipTrigger } from "@/components/ui/tooltip";
import type { FolderSidebarActions } from "@/folders-view/model/actions";
import type { FolderTreeFolderNode, FolderViewThread } from "@/folders-view/model/rows";
import type {
  SidebarProjectEntry,
  SidebarWorkspaceEntry,
} from "@/hooks/sidebar-workspaces-view-model";
import type { Theme } from "@/styles/theme";
import { useSidebarFocusAction } from "@/sidebar-focus/context";
import { useActiveWorkspaceSelection } from "@/stores/navigation-active-workspace-store";
import { confirmDialog } from "@/utils/confirm-dialog";
import { FOLDER_SETTINGS_LABEL } from "@/folders-view/settings/words";
import { buildFolderSettingsRoute, buildProjectSettingsRoute } from "@/utils/host-routes";
import { useWorkspaceLabelMenuPages } from "@/workspace-labels/picker";
import { useWorkspaceMenuActions } from "@/workspace/use-workspace-menu-actions";
import { useWorkspaceSessionMenu } from "@/workspace/use-workspace-session-menu";
import { folderMenuItems, guardFolderRemoval, type FolderMenuItemId } from "./folder-menu-model";
import {
  CLEAR_PREFERRED_PLACE_LABEL,
  COLLAPSE_LABEL,
  EXPAND_LABEL,
  FOCUS_LABEL,
  NEW_FOLDER_LABEL,
  PIN_LABEL,
  SET_PREFERRED_PLACE_LABEL,
  UNPIN_LABEL,
} from "./words";

const ThemedMoreVertical = withUnistyles(MoreVertical);
const mutedColorMapping = (theme: Theme) => ({ color: theme.colors.foregroundMuted });

export interface FolderMenuRequest {
  kind: "new-folder" | "rename" | "move" | "set-place";
  folderId: string;
}

interface FolderMenuProps {
  node: FolderTreeFolderNode<FolderViewThread>;
  hasPlace: boolean;
  actions: FolderSidebarActions;
  onRequest: (request: FolderMenuRequest) => void;
  onFailed?: (item: FolderMenuItemId) => void;
  /** Where the Project's settings open; only a Project's own folder has one. */
  settingsTarget?: { serverId: string; projectId: string } | null;
  /** The Space this folder stands for, while the sidebar lists it: its own actions join the menu. */
  space?: SidebarWorkspaceEntry;
  /** Controlled open state so a hover-overlaid row can keep the trigger visible while open. */
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
}

/** A Project's own folder: its menu also opens the project settings, as today's project row does. */
export function ProjectFolderMenu({
  project,
  ...props
}: FolderMenuProps & { project: SidebarProjectEntry }) {
  const { settingsTarget } = useProjectMenuTarget(project);
  return <FolderMenu {...props} settingsTarget={settingsTarget} />;
}

/** A folder's menu; a Space's folder also offers that Space's own actions, as its row does. */
export function FolderMenu({ space, ...props }: FolderMenuProps) {
  return space ? <SpaceFolderMenu {...props} space={space} /> : <FolderMenuView {...props} />;
}

const NO_PIN = () => {};

/** Today's Space row actions, with the same conditions, minus what the folder already offers. */
function SpaceFolderMenu({
  space,
  ...props
}: FolderMenuViewProps & { space: SidebarWorkspaceEntry }) {
  const { t } = useTranslation();
  const selection = useActiveWorkspaceSelection();
  const selected =
    selection?.serverId === space.serverId && selection.workspaceId === space.workspaceId;
  const actions = useWorkspaceMenuActions({
    workspace: space,
    selected,
    canPin: false,
    onToggleWorkspacePin: NO_PIN,
  });
  const session = useWorkspaceSessionMenu(space.serverId, space.workspaceId);
  const labelTarget = useMemo(
    () => ({
      serverId: space.serverId,
      workspaceId: space.workspaceId,
      labels: space.labels ?? [],
    }),
    [space.labels, space.serverId, space.workspaceId],
  );
  const pages = useWorkspaceLabelMenuPages(labelTarget);
  return (
    <>
      {session.sheet}
      <FolderMenuView {...props} pages={pages}>
        <WorkspaceMenuItems
          surface="dropdown"
          spaceActionsOnly
          testIDPrefix={`folder-sidebar-menu-${props.node.folder.id}`}
          workspaceKey={space.workspaceKey}
          serverId={space.serverId}
          workspaceId={space.workspaceId}
          workspaceLabels={space.labels}
          onCopyPath={actions.handleCopyPath}
          onCopyBranchName={space.projectKind === "git" ? actions.handleCopyBranchName : undefined}
          onMarkAsRead={actions.hasClearableAttention ? actions.handleMarkAsRead : undefined}
          onMarkAsUnread={actions.canMarkUnread ? actions.handleMarkAsUnread : undefined}
          onImportSession={session.onImportSession}
          importSessionDisabled={session.importSessionDisabled}
          onArchive={actions.handleArchive}
          archiveLabel={t("sidebar.workspace.actions.archive")}
          archiveStatus={actions.isArchiving ? "pending" : "idle"}
          archivePendingLabel={t("sidebar.workspace.actions.archiving")}
          archiveShortcutKeys={selected ? actions.archiveShortcutKeys : null}
        />
      </FolderMenuView>
    </>
  );
}

interface FolderMenuViewProps extends Omit<FolderMenuProps, "space"> {
  /** The Space's own actions, drawn before Delete folder. */
  children?: ReactNode;
  pages?: readonly MenuPageDefinition[];
}

function FolderMenuView({
  node,
  hasPlace,
  actions,
  onRequest,
  onFailed,
  settingsTarget = null,
  children,
  pages,
  open: controlledOpen,
  onOpenChange: controlledOnOpenChange,
}: FolderMenuViewProps) {
  const { t } = useTranslation();
  const [internalOpen, setInternalOpen] = useState(false);
  const open = controlledOpen ?? internalOpen;
  const setOpen = controlledOnOpenChange ?? setInternalOpen;
  const actionSize = useSidebarActionSize();
  const { id, name } = node.folder;
  const menuLabel = t("sidebar.folders.actions.menu");
  const focusTarget = useMemo(() => ({ kind: "folder" as const, folderId: id }), [id]);
  const focus = useSidebarFocusAction(focusTarget);
  const labels: Record<FolderMenuItemId, string> = {
    "new-folder": NEW_FOLDER_LABEL,
    expand: EXPAND_LABEL,
    collapse: COLLAPSE_LABEL,
    focus: FOCUS_LABEL,
    "project-settings": t("sidebar.project.actions.openSettings"),
    "folder-settings": FOLDER_SETTINGS_LABEL,
    rename: t("sidebar.folders.dialogs.rename"),
    move: t("sidebar.folders.actions.moveToFolder"),
    pin: PIN_LABEL,
    unpin: UNPIN_LABEL,
    "set-place": SET_PREFERRED_PLACE_LABEL,
    "clear-place": CLEAR_PREFERRED_PLACE_LABEL,
    remove: t("sidebar.folders.actions.delete"),
  };

  const removeFolder = useMemo(
    () =>
      guardFolderRemoval({
        confirm: () =>
          confirmDialog({
            title: t("sidebar.folders.confirmations.deleteTitle"),
            message: t("sidebar.folders.confirmations.deleteMessage", { folderName: name }),
            confirmLabel: t("sidebar.folders.confirmations.deleteConfirm"),
            cancelLabel: t("sidebar.folders.dialogs.cancel"),
            destructive: true,
          }).catch(() => {
            onFailed?.("remove");
            return false;
          }),
        remove: () => actions.removeFolder(id),
        onFailed: () => onFailed?.("remove"),
      }),
    [actions, id, name, onFailed, t],
  );

  const select = useCallback(
    (kind: FolderMenuItemId) => {
      switch (kind) {
        case "expand":
        case "collapse":
          actions.setFolderCollapsed({ folderId: id, collapsed: kind === "collapse" });
          break;
        case "focus":
          focus?.();
          break;
        case "project-settings":
          if (settingsTarget) {
            router.navigate(
              buildProjectSettingsRoute(settingsTarget.serverId, settingsTarget.projectId),
            );
          }
          break;
        case "folder-settings":
          router.navigate(buildFolderSettingsRoute(id));
          break;
        case "pin":
        case "unpin":
          if (!actions.setFolderPinned({ folderId: id, pinned: kind === "pin" })) onFailed?.(kind);
          break;
        case "clear-place":
          if (!actions.setFolderPlace(id, null)) onFailed?.(kind);
          break;
        case "remove":
          void removeFolder();
          break;
        default:
          onRequest({ kind, folderId: id });
      }
    },
    [actions, focus, id, onFailed, onRequest, removeFolder, settingsTarget],
  );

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
  return (
    <DropdownMenu compactMode="sheet" open={open} onOpenChange={setOpen}>
      <Tooltip delayDuration={300} enabledOnDesktop={!open}>
        <TooltipTrigger asChild passive>
          <DropdownMenuTrigger
            style={triggerStyle}
            accessibilityRole="button"
            accessibilityLabel={menuLabel}
            testID={`folder-sidebar-menu-${id}`}
          >
            <ThemedMoreVertical size={14} uniProps={mutedColorMapping} />
          </DropdownMenuTrigger>
        </TooltipTrigger>
        <TooltipContent>
          <TooltipText label={menuLabel} />
        </TooltipContent>
      </Tooltip>
      <DropdownMenuContent
        align="end"
        width={children ? 260 : 220}
        pages={pages}
        sheetTitle={menuLabel}
      >
        {folderMenuItems({
          pinned: node.pinned,
          hasPlace,
          canFocus: focus !== null,
          hasChildren: node.children.length > 0,
          collapsed: node.collapsed,
          projectSettings: settingsTarget !== null,
          space: children !== undefined,
        }).map((kind) =>
          kind === "space" ? (
            <Fragment key={kind}>{children}</Fragment>
          ) : (
            <FolderMenuRow
              key={kind}
              kind={kind}
              select={select}
              folderId={id}
              label={labels[kind]}
            />
          ),
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

interface FolderMenuRowProps {
  kind: FolderMenuItemId;
  select: (kind: FolderMenuItemId) => void;
  folderId: string;
  label: string;
}

function FolderMenuRow({ kind, select, folderId, label }: FolderMenuRowProps) {
  const onSelect = useCallback(() => select(kind), [kind, select]);
  return (
    <DropdownMenuItem
      onSelect={onSelect}
      destructive={kind === "remove"}
      testID={`folder-sidebar-menu-${folderId}-${kind}`}
    >
      {label}
    </DropdownMenuItem>
  );
}
