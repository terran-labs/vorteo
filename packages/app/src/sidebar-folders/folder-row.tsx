import { useCallback, useMemo, useState, type ReactNode, type Ref } from "react";
import { Tooltip, TooltipContent, TooltipText, TooltipTrigger } from "@/components/ui/tooltip";
import { foldExplanation, hiddenItemsExplanation } from "@/components/sidebar/explanations";
import { Text, View } from "react-native";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import { useTranslation } from "react-i18next";
import {
  ChevronsRight,
  FolderInput,
  FolderPlus,
  MoreVertical,
  Pencil,
  Plus,
  Trash2,
} from "lucide-react-native";
import type { SidebarFolder, SidebarFolderScope } from "@getpaseo/protocol/sidebar-state";
import { sidebarFolderEntry } from "@getpaseo/protocol/sidebar-folders";
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuTrigger,
} from "@/components/ui/context-menu";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import type { DraggableListDragHandleProps } from "@/components/draggable-list.types";
import { SidebarCountBadge } from "@/components/sidebar/sidebar-count-badge";
import { useSidebarRowDensity } from "@/components/sidebar/use-sidebar-row-density";
import { useSidebarActionSize } from "@/components/sidebar/use-sidebar-action-size";
import {
  SidebarRowFullHeightActions,
  sidebarTrailingActionStyles,
  useSidebarRowActionFill,
} from "@/components/sidebar/trailing-actions";
import { useLongPressDragInteraction } from "@/components/sidebar/use-long-press-drag-interaction";
import { useIsCompactFormFactor } from "@/constants/layout";
import { useIsDockedChrome } from "@/appearance/shape";
import { isNative, isWeb } from "@/constants/platform";
import { useVortonTouch } from "@/vorton-touch";
import { sidebarIndentStyle } from "@/components/sidebar/indent";
import { sidebarContainerRowStyles } from "@/components/sidebar/container-row";
import {
  SIDEBAR_LEADING_HOVER_GROUP,
  SidebarFolderIcon,
  SidebarLeadingSlot,
  type SidebarDisclosure,
} from "@/components/sidebar/leading-slot";
import type { Theme } from "@/styles/theme";
import { hoverGroup, hoverStyle, revealOnGroupHover } from "@/styles/hover";
import {
  toggleSidebarFolderCollapsed,
  useCreateSidebarFolderAction,
  useMoveToSidebarFolderAction,
  useSidebarFolderDialog,
} from "./actions";
import { useRemoveSidebarFolder } from "./dialogs";
import { FOCUS_LABEL, NEW_THREAD_TITLE } from "@/folders-view/dialogs/words";
import { SidebarFocusButton } from "@/sidebar-focus/focus-button";
import { useSidebarFocusAction, useSidebarRowFocus } from "@/sidebar-focus/context";
import type { SidebarFocusTarget } from "@/sidebar-focus/model";
import type { SidebarFolderRow as SidebarFolderRowModel } from "./tree";

const mutedColorMapping = (theme: Theme) => ({ color: theme.colors.foregroundMuted });
const ThemedMoreVertical = withUnistyles(MoreVertical);
const ThemedChevronsRight = withUnistyles(ChevronsRight);
const ThemedFolderPlus = withUnistyles(FolderPlus);
const ThemedFolderInput = withUnistyles(FolderInput);
const ThemedPencil = withUnistyles(Pencil);
const ThemedPlus = withUnistyles(Plus);
const ThemedTrash2 = withUnistyles(Trash2);
const newThreadIcon = <ThemedPlus size={14} uniProps={mutedColorMapping} />;
const focusIcon = <ThemedChevronsRight size={14} uniProps={mutedColorMapping} />;
const newFolderIcon = <ThemedFolderPlus size={14} uniProps={mutedColorMapping} />;
const moveIcon = <ThemedFolderInput size={14} uniProps={mutedColorMapping} />;
const renameIcon = <ThemedPencil size={14} uniProps={mutedColorMapping} />;
const deleteIcon = <ThemedTrash2 size={14} uniProps={mutedColorMapping} />;

// On web the kebab strokes with the trigger's CSS color, so CSS hover recolors it.
const kebabIconMapping = isWeb ? () => ({ color: "currentColor" }) : mutedColorMapping;
const kebabIcon = <ThemedMoreVertical size={14} uniProps={kebabIconMapping} />;

/** Row hover group: the kebab reveals while the folder row is hovered or focused. */
const FOLDER_ROW_HOVER_GROUP = "folder-row";

type MenuSurface = "context" | "dropdown";

function folderChevron(isFocusRoot: boolean, collapsed: boolean): SidebarDisclosure {
  if (isFocusRoot) return null;
  return collapsed ? "expand" : "collapse";
}

function FolderMenuItems({
  surface,
  folder,
  scope,
  onNewThread,
}: {
  surface: MenuSurface;
  folder: SidebarFolder;
  scope: SidebarFolderScope;
  onNewThread?: () => void;
}) {
  const { t } = useTranslation();
  const docked = useIsDockedChrome();
  const Item = surface === "context" ? ContextMenuItem : DropdownMenuItem;
  const focusTarget = useMemo<SidebarFocusTarget>(
    () => ({ kind: "folder", folderId: folder.id }),
    [folder.id],
  );
  const focusAction = useSidebarFocusAction(focusTarget);
  const createInside = useCreateSidebarFolderAction(scope, folder.id);
  const move = useMoveToSidebarFolderAction({
    scope,
    entry: sidebarFolderEntry(folder.id),
    title: folder.name,
  });
  const remove = useRemoveSidebarFolder();
  const rename = useCallback(
    () => useSidebarFolderDialog.getState().open({ kind: "rename", folderId: folder.id }),
    [folder.id],
  );
  const removeFolder = useCallback(() => remove(folder.id, folder.name), [remove, folder]);
  return (
    <>
      {onNewThread ? (
        <Item
          leading={newThreadIcon}
          onSelect={onNewThread}
          testID={`sidebar-folder-menu-new-thread-${folder.id}`}
        >
          {NEW_THREAD_TITLE}
        </Item>
      ) : null}
      {!docked && focusAction ? (
        <Item
          leading={focusIcon}
          onSelect={focusAction}
          testID={`sidebar-folder-menu-focus-${folder.id}`}
        >
          {FOCUS_LABEL}
        </Item>
      ) : null}
      {createInside ? (
        <Item
          leading={newFolderIcon}
          onSelect={createInside}
          testID={`sidebar-folder-menu-new-${folder.id}`}
        >
          {t("sidebar.folders.actions.newSubfolder")}
        </Item>
      ) : null}
      <Item
        leading={renameIcon}
        onSelect={rename}
        testID={`sidebar-folder-menu-rename-${folder.id}`}
      >
        {t("sidebar.folders.actions.rename")}
      </Item>
      {move ? (
        <Item leading={moveIcon} onSelect={move} testID={`sidebar-folder-menu-move-${folder.id}`}>
          {t("sidebar.folders.actions.moveToFolder")}
        </Item>
      ) : null}
      <Item
        leading={deleteIcon}
        onSelect={removeFolder}
        testID={`sidebar-folder-menu-delete-${folder.id}`}
      >
        {t("sidebar.folders.actions.delete")}
      </Item>
    </>
  );
}

/** A folder's ⋮ menu. */
function FolderKebabMenu({
  folder,
  scope,
  onNewThread,
  open,
  onOpenChange,
}: {
  folder: SidebarFolder;
  scope: SidebarFolderScope;
  onNewThread?: () => void;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const { t } = useTranslation();
  // The project rows' kebab contract: a fixed, centered box, 44px on touch, so the glyph sits on
  // the row's centerline instead of the top of a box the touch rule enlarged.
  const actionSize = useSidebarActionSize();
  const fillRow = useSidebarRowActionFill();
  const style = useMemo(
    () =>
      fillRow
        ? sidebarTrailingActionStyles.kebabFullHeight
        : [sidebarTrailingActionStyles.kebab, actionSize],
    [actionSize, fillRow],
  );
  return (
    <DropdownMenu compactMode="sheet" open={open} onOpenChange={onOpenChange}>
      <Tooltip delayDuration={300} enabledOnDesktop={!open}>
        <TooltipTrigger asChild passive>
          <DropdownMenuTrigger
            style={style}
            accessibilityRole="button"
            accessibilityLabel={t("sidebar.folders.actions.menu")}
            testID={`sidebar-folder-kebab-${folder.id}`}
          >
            {kebabIcon}
          </DropdownMenuTrigger>
        </TooltipTrigger>
        <TooltipContent>
          <TooltipText label={t("sidebar.folders.actions.menu")} />
        </TooltipContent>
      </Tooltip>
      <DropdownMenuContent align="end" width={220} sheetTitle={t("sidebar.folders.actions.menu")}>
        <FolderMenuItems
          surface="dropdown"
          folder={folder}
          scope={scope}
          onNewThread={onNewThread}
        />
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/** The ⋮ menu of a focused folder, whose own row the focused view hides. */
export function SidebarFolderMenuButton({
  folder,
  onNewThread,
}: {
  folder: SidebarFolder;
  onNewThread?: () => void;
}) {
  const [open, setOpen] = useState(false);
  return (
    <FolderKebabMenu
      folder={folder}
      scope={folder.scope}
      onNewThread={onNewThread}
      open={open}
      onOpenChange={setOpen}
    />
  );
}

function FolderRowTrailing({
  folder,
  scope,
  fillActions,
  touch,
  docked,
  alwaysShowActions,
  focusAction,
  menuOpen,
  onMenuOpenChange,
  children,
}: {
  folder: SidebarFolder;
  scope: SidebarFolderScope;
  fillActions: boolean;
  touch: boolean;
  docked: boolean;
  alwaysShowActions: boolean;
  focusAction: (() => void) | null;
  menuOpen: boolean;
  onMenuOpenChange: (open: boolean) => void;
  children?: ReactNode;
}) {
  const showInlineFocus = focusAction !== null && (docked || !touch);
  const focusButton = showInlineFocus ? (
    <SidebarFocusButton
      name={folder.name}
      onPress={focusAction}
      testID={`sidebar-folder-focus-${folder.id}`}
    />
  ) : null;
  const kebab = (
    <View
      style={[fillActions && styles.kebabSlotFullHeight, !alwaysShowActions && styles.kebabReveal]}
    >
      <FolderKebabMenu
        folder={folder}
        scope={scope}
        open={menuOpen}
        onOpenChange={onMenuOpenChange}
      />
    </View>
  );
  return (
    <View
      style={[
        fillActions ? styles.railFullHeight : sidebarTrailingActionStyles.rail,
        touch && sidebarTrailingActionStyles.railTouch,
      ]}
    >
      {fillActions ? (
        <SidebarRowFullHeightActions>
          {focusButton}
          {kebab}
          {children}
        </SidebarRowFullHeightActions>
      ) : (
        <>
          {focusButton}
          {kebab}
          {children}
        </>
      )}
    </View>
  );
}

/**
 * A folder heading inside a sortable sidebar list. Pressing it folds the folder; dragging it
 * moves the folder with its contents; dropping a row onto it (web) moves the row inside.
 */
export function SidebarFolderRow({
  row,
  scope,
  level,
  drag,
  isDragging,
  dragHandleProps,
  children,
}: {
  children?: ReactNode;
  row: SidebarFolderRowModel;
  scope: SidebarFolderScope;
  /** Hierarchy level, which sets the indent; see `sidebarIndent`. */
  level: number;
  drag: () => void;
  isDragging: boolean;
  dragHandleProps?: DraggableListDragHandleProps;
}) {
  const density = useSidebarRowDensity();
  const touch = useVortonTouch();
  const docked = useIsDockedChrome();
  const compact = useIsCompactFormFactor();
  const [isHovered, setIsHovered] = useState(false);
  const [contextMenuOpen, setContextMenuOpen] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const interaction = useLongPressDragInteraction({ drag, menuController: null });
  const { folder, collapsed, itemCount } = row;
  const focusTarget = useMemo<SidebarFocusTarget>(
    () => ({ kind: "folder", folderId: folder.id }),
    [folder.id],
  );
  const rowFocus = useSidebarRowFocus({ target: focusTarget, isHovered });
  const {
    role: _dragRole,
    tabIndex: _dragTabIndex,
    "aria-roledescription": _dragRoleDescription,
    ...dragAttributes
  } = dragHandleProps?.attributes ?? {};
  const toggle = useCallback(() => {
    if (interaction.didLongPressRef.current) {
      interaction.didLongPressRef.current = false;
      return;
    }
    if (rowFocus.isRoot) return;
    toggleSidebarFolderCollapsed(folder.id);
  }, [folder.id, interaction.didLongPressRef, rowFocus.isRoot]);
  const handlePointerEnter = useCallback(() => {
    if (!touch) setIsHovered(true);
  }, [touch]);
  const handlePointerLeave = useCallback(() => setIsHovered(false), []);
  const fillActions = !touch && !docked;
  // The fill is CSS hover so it clears when the row moves out from under a resting cursor. The
  // dragging fill must win, and `:hover` outranks it, so the hover entry steps aside while dragging.
  const rowStyle = useMemo(
    () => [
      sidebarContainerRowStyles.row,
      styles.rowGroup,
      density,
      fillActions && styles.rowFlushRight,
      sidebarIndentStyle(level),
      contextMenuOpen && sidebarContainerRowStyles.rowHovered,
      !isDragging && styles.rowHoverable,
      isDragging && styles.rowDragging,
    ],
    [density, fillActions, level, contextMenuOpen, isDragging],
  );
  const accessibilityState = useMemo(() => ({ expanded: !collapsed }), [collapsed]);
  // The kebab stays mounted and reveals through CSS while the row is hovered or focused.
  const alwaysShowActions = menuOpen || touch || compact || isNative;
  const countLabel = String(itemCount);

  return (
    <ContextMenu open={contextMenuOpen} onOpenChange={setContextMenuOpen}>
      <View
        {...dragAttributes}
        {...dragHandleProps?.listeners}
        ref={dragHandleProps?.setActivatorNodeRef as unknown as Ref<View>}
        style={rowStyle}
        onPointerEnter={handlePointerEnter}
        onPointerLeave={handlePointerLeave}
      >
        <ContextMenuTrigger
          enabledOnMobile={false}
          accessibilityRole="button"
          accessibilityLabel={folder.name}
          accessibilityState={accessibilityState}
          style={sidebarContainerRowStyles.main}
          onPressIn={interaction.handlePressIn}
          onTouchMove={interaction.handleTouchMove}
          onPressOut={interaction.handlePressOut}
          onPress={toggle}
          testID={`sidebar-folder-row-${folder.id}`}
        >
          <SidebarLeadingSlot
            chevron={folderChevron(rowFocus.isRoot, collapsed)}
            cssHover
            hint={rowFocus.isRoot ? undefined : foldExplanation(collapsed)}
            testID={`sidebar-folder-leading-${folder.id}`}
          >
            <SidebarFolderIcon calm={!contextMenuOpen} cssHover />
          </SidebarLeadingSlot>
          <Text
            style={[
              sidebarContainerRowStyles.title,
              !contextMenuOpen && sidebarContainerRowStyles.calmTitle,
            ]}
            numberOfLines={1}
          >
            {folder.name}
          </Text>
          {collapsed ? (
            <SidebarCountBadge
              label={countLabel}
              accessibilityLabel={`${folder.name}: ${countLabel}`}
              hint={hiddenItemsExplanation(itemCount)}
              testID={`sidebar-folder-count-${folder.id}`}
            />
          ) : null}
        </ContextMenuTrigger>
        <FolderRowTrailing
          folder={folder}
          scope={scope}
          fillActions={fillActions}
          touch={touch}
          docked={docked}
          alwaysShowActions={alwaysShowActions}
          focusAction={rowFocus.buttonAction}
          menuOpen={menuOpen}
          onMenuOpenChange={setMenuOpen}
        >
          {children}
        </FolderRowTrailing>
      </View>
      <ContextMenuContent align="start" width={220} testID={`sidebar-folder-context-${folder.id}`}>
        <FolderMenuItems surface="context" folder={folder} scope={scope} />
      </ContextMenuContent>
    </ContextMenu>
  );
}

const styles = StyleSheet.create((theme) => ({
  rowDragging: {
    backgroundColor: theme.colors.surface2,
    borderWidth: 1,
    borderColor: theme.colors.controlBorder,
    zIndex: 3,
    ...theme.shadow.md,
  },
  rowGroup: hoverGroup([FOLDER_ROW_HOVER_GROUP, SIDEBAR_LEADING_HOVER_GROUP]),
  rowFlushRight: { paddingRight: 0 },
  railFullHeight: {
    flexDirection: "row",
    alignSelf: "stretch",
    alignItems: "center",
    gap: 0,
    flexShrink: 0,
  },
  kebabSlotFullHeight: {
    alignSelf: "stretch",
    flexDirection: "row",
    alignItems: "stretch",
  },
  // A calm title regains full strength while the row is hovered.
  rowHoverable: hoverStyle({ backgroundColor: theme.colors.surfaceSidebarHover }),
  kebabReveal: revealOnGroupHover(FOLDER_ROW_HOVER_GROUP),
}));
