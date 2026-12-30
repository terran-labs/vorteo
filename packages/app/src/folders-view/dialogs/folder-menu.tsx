import { router } from "expo-router";
import { Fragment, useCallback, useMemo, useState, type ReactElement, type ReactNode } from "react";
import {
  ChevronDown,
  ChevronRight,
  ChevronsRight,
  FolderInput,
  FolderPlus,
  MapPin,
  MapPinOff,
  MoreVertical,
  Pencil,
  Pin,
  PinOff,
  Plus,
  Settings,
  SlidersHorizontal,
  Trash2,
} from "lucide-react-native";
import { useTranslation } from "react-i18next";
import { withUnistyles } from "react-native-unistyles";
import { useIsDockedChrome } from "@/appearance/shape";
import { useProjectFolderMenu } from "@/components/sidebar-workspace-list";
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
import type { Rect } from "@/components/ui/menu";
import { Tooltip, TooltipContent, TooltipText, TooltipTrigger } from "@/components/ui/tooltip";
import type { FolderSidebarActions } from "@/folders-view/model/actions";
import type { TreeFolder } from "@/folders-view/model/tree-wire";
import type {
  SidebarProjectEntry,
  SidebarWorkspaceEntry,
} from "@/hooks/sidebar-workspaces-view-model";
import { useSidebarWorkspacePinController } from "@/hooks/use-sidebar-workspace-pin";
import type { Theme } from "@/styles/theme";
import { useSidebarFocusAction } from "@/sidebar-focus/context";
import { useActiveWorkspaceSelection } from "@/stores/navigation-active-workspace-store";
import { confirmDialog } from "@/utils/confirm-dialog";
import { FOLDER_SETTINGS_LABEL } from "@/folders-view/settings/words";
import { buildFolderSettingsRoute, buildProjectSettingsRoute } from "@/utils/host-routes";
import { useWorkspaceLabelMenuPages } from "@/workspace-labels/picker";
import { useWorkspaceMenuActions } from "@/workspace/use-workspace-menu-actions";
import { useWorkspaceSessionMenu } from "@/workspace/use-workspace-session-menu";
import { useVortonTouch } from "@/vorton-touch";
import type { NewRequest } from "./new-button";
import { useOpenedOnce } from "./use-opened-once";
import { folderMenuItems, guardFolderRemoval, type FolderMenuItemId } from "./folder-menu-model";
import {
  CLEAR_PREFERRED_PLACE_LABEL,
  COLLAPSE_LABEL,
  EXPAND_LABEL,
  FOCUS_LABEL,
  NEW_FOLDER_LABEL,
  NEW_THREAD_TITLE,
  PIN_LABEL,
  SET_PREFERRED_PLACE_LABEL,
  UNPIN_LABEL,
} from "./words";

const ThemedMoreVertical = withUnistyles(MoreVertical);
const ThemedPlus = withUnistyles(Plus);
const ThemedFolderPlus = withUnistyles(FolderPlus);
const ThemedChevronRight = withUnistyles(ChevronRight);
const ThemedChevronDown = withUnistyles(ChevronDown);
const ThemedChevronsRight = withUnistyles(ChevronsRight);
const ThemedSettings = withUnistyles(Settings);
const ThemedSlidersHorizontal = withUnistyles(SlidersHorizontal);
const ThemedPencil = withUnistyles(Pencil);
const ThemedFolderInput = withUnistyles(FolderInput);
const ThemedPin = withUnistyles(Pin);
const ThemedPinOff = withUnistyles(PinOff);
const ThemedMapPin = withUnistyles(MapPin);
const ThemedMapPinOff = withUnistyles(MapPinOff);
const ThemedTrash2 = withUnistyles(Trash2);
const mutedColorMapping = (theme: Theme) => ({ color: theme.colors.foregroundMuted });

const FOLDER_MENU_ICONS: Record<FolderMenuItemId, ReactElement> = {
  "new-thread": <ThemedPlus size={14} uniProps={mutedColorMapping} />,
  "new-folder": <ThemedFolderPlus size={14} uniProps={mutedColorMapping} />,
  expand: <ThemedChevronRight size={14} uniProps={mutedColorMapping} />,
  collapse: <ThemedChevronDown size={14} uniProps={mutedColorMapping} />,
  focus: <ThemedChevronsRight size={14} uniProps={mutedColorMapping} />,
  "project-settings": <ThemedSettings size={14} uniProps={mutedColorMapping} />,
  "folder-settings": <ThemedSlidersHorizontal size={14} uniProps={mutedColorMapping} />,
  rename: <ThemedPencil size={14} uniProps={mutedColorMapping} />,
  move: <ThemedFolderInput size={14} uniProps={mutedColorMapping} />,
  pin: <ThemedPin size={14} uniProps={mutedColorMapping} />,
  unpin: <ThemedPinOff size={14} uniProps={mutedColorMapping} />,
  "set-place": <ThemedMapPin size={14} uniProps={mutedColorMapping} />,
  "clear-place": <ThemedMapPinOff size={14} uniProps={mutedColorMapping} />,
  remove: <ThemedTrash2 size={14} uniProps={mutedColorMapping} />,
};

export interface FolderMenuRequest {
  kind: "new-folder" | "rename" | "move" | "set-place";
  folderId: string;
}

/** Lifted to the row, which keeps its controls shown while the menu is up. */
export interface FolderMenuState {
  open: boolean;
  /** Where a right click asked for the menu; null opens it at the ⋮. */
  anchorRect: Rect | null;
  onOpenChange: (open: boolean) => void;
}

interface FolderMenuProps {
  folder: TreeFolder;
  pinned: boolean;
  hasPlace: boolean;
  /** Something is drawn under the folder, so its menu can fold it. */
  hasChildren: boolean;
  collapsed: boolean;
  actions: FolderSidebarActions;
  onRequest: (request: FolderMenuRequest) => void;
  /** Creates a new thread or subfolder inside this folder (offered at top of touch and breadcrumb menus). */
  onNew?: (request: NewRequest) => void;
  /** Always include New thread (+) inside this menu, e.g. on the focus breadcrumb where no standalone + button sits beside ⋮. */
  includeNewThread?: boolean;
  onFailed?: (item: FolderMenuItemId) => void;
  /** The Project this folder stands for: its settings join the menu. */
  project?: SidebarProjectEntry;
  /** The Space this folder stands for, while the sidebar lists it: its own actions join the menu. */
  space?: SidebarWorkspaceEntry;
  state?: FolderMenuState;
}

/** A folder's menu. A Project's or a Space's folder adds the actions its own row had. */
export function FolderMenu({ project, space, state, ...menuProps }: FolderMenuProps) {
  const { t } = useTranslation();
  const [internalOpen, setInternalOpen] = useState(false);
  const open = state?.open ?? internalOpen;
  const props = { ...menuProps, anchorRect: state?.anchorRect ?? null };
  const opened = useOpenedOnce(open);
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
  const menuLabel = t("sidebar.folders.actions.menu");
  let content: ReactNode = null;
  if (opened && project) content = <ProjectFolderMenu {...props} project={project} />;
  else if (opened && space) content = <SpaceFolderMenu {...props} space={space} />;
  else if (opened) content = <FolderMenuView {...props} />;
  return (
    <DropdownMenu
      compactMode="sheet"
      open={open}
      onOpenChange={state?.onOpenChange ?? setInternalOpen}
    >
      <Tooltip delayDuration={300} enabledOnDesktop={!open}>
        <TooltipTrigger asChild passive>
          <DropdownMenuTrigger
            style={triggerStyle}
            accessibilityRole="button"
            accessibilityLabel={menuLabel}
            testID={`folder-sidebar-menu-${props.folder.id}`}
          >
            <ThemedMoreVertical size={14} uniProps={mutedColorMapping} />
          </DropdownMenuTrigger>
        </TooltipTrigger>
        <TooltipContent>
          <TooltipText label={menuLabel} />
        </TooltipContent>
      </Tooltip>
      {content}
    </DropdownMenu>
  );
}

function ProjectFolderMenu({
  project,
  ...props
}: FolderMenuViewProps & { project: SidebarProjectEntry }) {
  const { settingsTarget, items } = useProjectFolderMenu(project);
  return (
    <FolderMenuView {...props} settingsTarget={settingsTarget}>
      {items}
    </FolderMenuView>
  );
}

const NO_PIN = () => {};

/** A Space row's actions, with the same conditions, minus what the folder already offers. */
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
  const toggleSpacePin = useSidebarWorkspacePinController();
  // Unpinning the Space takes the pin of this folder along.
  const unpin = useMemo(
    () => (space.pinnedAt == null ? undefined : () => toggleSpacePin(space)),
    [space, toggleSpacePin],
  );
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
      <FolderMenuView {...props} onUnpin={unpin} pages={pages}>
        <WorkspaceMenuItems
          surface="dropdown"
          testIDPrefix={`folder-sidebar-menu-${props.folder.id}`}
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
          onShowSetup={session.onShowSetup}
          openInFileManagerPath={space.workspaceDirectory}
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

interface FolderMenuViewProps extends Omit<FolderMenuProps, "project" | "space" | "state"> {
  anchorRect: Rect | null;
  /** Where the Project's settings open; only a Project's own folder has one. */
  settingsTarget?: { serverId: string; projectId: string } | null;
  /** What Unpin does where the folder's Space is pinned too. */
  onUnpin?: () => void;
  /** The Space's or Project's own actions, drawn before Delete folder. */
  children?: ReactNode;
  pages?: readonly MenuPageDefinition[];
}

function FolderMenuView({
  folder,
  pinned,
  hasPlace,
  hasChildren,
  collapsed,
  actions,
  onRequest,
  onNew,
  includeNewThread = false,
  onFailed,
  onUnpin,
  anchorRect,
  settingsTarget = null,
  children,
  pages,
}: FolderMenuViewProps) {
  const { t } = useTranslation();
  const docked = useIsDockedChrome();
  const touch = useVortonTouch();
  const { id, name } = folder;
  const focusTarget = useMemo(() => ({ kind: "folder" as const, folderId: id }), [id]);
  const focus = useSidebarFocusAction(focusTarget);
  const canNewThread = ((!docked && touch) || includeNewThread) && onNew !== undefined;
  const labels: Record<FolderMenuItemId, string> = {
    "new-thread": NEW_THREAD_TITLE,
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
        case "new-thread":
          onNew?.({ kind: "thread", parentId: id });
          break;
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
          if (kind === "unpin" && onUnpin) onUnpin();
          else if (!actions.setFolderPinned({ folderId: id, pinned: kind === "pin" }))
            onFailed?.(kind);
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
    [actions, focus, id, onFailed, onNew, onRequest, onUnpin, removeFolder, settingsTarget],
  );

  return (
    <DropdownMenuContent
      anchorRect={anchorRect}
      align={anchorRect === null ? "end" : "start"}
      width={children ? 260 : 220}
      pages={pages}
      sheetTitle={t("sidebar.folders.actions.menu")}
    >
      {folderMenuItems({
        pinned,
        hasPlace,
        canFocus: focus !== null,
        canNewThread,
        hasChildren,
        collapsed,
        projectSettings: settingsTarget !== null,
        ownActions: children !== undefined,
      }).map((kind) =>
        kind === "own-actions" ? (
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
      leading={FOLDER_MENU_ICONS[kind]}
      onSelect={onSelect}
      destructive={kind === "remove"}
      testID={`folder-sidebar-menu-${folderId}-${kind}`}
    >
      {label}
    </DropdownMenuItem>
  );
}
