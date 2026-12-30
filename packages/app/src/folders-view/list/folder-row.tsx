import { useCallback, useMemo, useState, type MouseEvent, type ReactNode } from "react";
import { Text, View } from "react-native";
import { useTranslation } from "react-i18next";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import { ChevronDown, ChevronRight } from "lucide-react-native";
import { ProjectIconView } from "@/components/project-icon-view";
import { sidebarContainerRowStyles } from "@/components/sidebar/container-row";
import { SIDEBAR_ROW_INSET, sidebarIndent, sidebarIndentStyle } from "@/components/sidebar/indent";
import {
  SidebarFolderIcon,
  SidebarLeadingSlot,
  SIDEBAR_LEADING_HOVER_GROUP,
} from "@/components/sidebar/leading-slot";
import { useIsDockedChrome } from "@/appearance/shape";
import { SidebarCountBadge } from "@/components/sidebar/sidebar-count-badge";
import { StatusHint } from "@/components/sidebar/status-key";
import {
  SidebarRowFullHeightActions,
  sidebarTrailingActionStyles,
} from "@/components/sidebar/trailing-actions";
import { minimumTitleWidth } from "@/components/sidebar/workspace-row-budget";
import { useSidebarRowDensity } from "@/components/sidebar/use-sidebar-row-density";
import { StatusMark } from "@/components/status-mark";
import { FadingSingleLineText } from "@/components/ui/fading-single-line-text";
import { takeContextMenuEvent } from "@/components/ui/context-menu";
import { PressHighlight } from "@/components/ui/press-highlight";
import { TrailingActionScrim } from "@/components/ui/trailing-action-scrim";
import { useIsCompactFormFactor } from "@/constants/layout";
import { isNative, isWeb } from "@/constants/platform";
import type { FolderMenuState } from "@/folders-view/dialogs/folder-menu";
import type { TreeFolder } from "@/folders-view/model/tree-wire";
import { useLayoutSetting } from "@/layout-settings/use-layout-setting";
import { useSidebarRowFocus } from "@/sidebar-focus/context";
import { SidebarFocusButton } from "@/sidebar-focus/focus-button";
import type { SidebarFocusTarget } from "@/sidebar-focus/model";
import {
  followRowSurface,
  hoverGroup,
  hoverSurface,
  revealOnGroupHover,
  rowSurface,
} from "@/styles/hover";
import { ICON_SIZE, type Theme } from "@/styles/theme";
import type { SidebarSurfaceBackdrop } from "@/styles/surface-backdrop";
import { inlineUnistylesStyle } from "@/styles/unistyles-inline-style";
import { agentStateWord, type SidebarStatusKeyState } from "@/utils/sidebar-agent-state";
import { useRowRenameDoubleClick } from "@/components/sidebar/workspace-rename-press";
import { useIsClassicTheme } from "@/styles/use-is-classic-theme";
import { useVortonTouch } from "@/vorton-touch";
import type { FolderSummary } from "../state/folder-summaries";
import { useHoldsOpenThread, useNamesOpenFolder } from "../state/reveal-on-open";
import { FolderMarks, FolderRowEnd } from "./folder-marks";
import { useFolderSidebarRequest } from "./folder-requests";
import { usePlaceIcon } from "./place-icons";

const ThemedChevronDown = withUnistyles(ChevronDown);
const ThemedChevronRight = withUnistyles(ChevronRight);
const mutedColorMapping = (theme: Theme) => ({ color: theme.colors.foregroundMuted });

const FOLDER_VIEW_ROW_HOVER_GROUP = "folder-view-row";

/** The arrow's target: how far it starts before the row's content, and how wide it is. */
const ARROW_TARGET = {
  touch: { before: 12, width: 44 },
  pointer: { before: 4, width: ICON_SIZE.md + 8 },
};

/** A name up to this long is about as wide as the least a longer one keeps, so it stays whole. */
const SHORT_NAME_LENGTH = 8;

const projectIconFallbackText = { fontSize: 9 };
const projectNameSegmenter =
  typeof Intl.Segmenter === "function"
    ? new Intl.Segmenter(undefined, { granularity: "grapheme" })
    : null;

export function FolderPlaceIcon({
  placeKey,
  placeName,
  size,
}: {
  placeKey: string;
  placeName: string;
  size: 12 | 16;
}) {
  const iconDataUri = usePlaceIcon(placeKey);
  const name = placeName.trimStart();
  const firstGrapheme = projectNameSegmenter?.segment(name).containing(0)?.segment;
  const initial = firstGrapheme ?? name[Symbol.iterator]().next().value ?? "";
  return (
    <ProjectIconView
      iconDataUri={iconDataUri}
      initial={initial.toUpperCase()}
      projectViewKey={placeKey}
      size={size}
      textStyle={projectIconFallbackText}
    />
  );
}

interface FolderRowProps {
  folder: TreeFolder;
  /** A Project's own folder. In a docked frame only its row offers Focus; others have it in their menu. */
  isProject: boolean;
  collapsed: boolean;
  /** Something is drawn under the folder; an empty one offers no arrow. */
  hasChildren: boolean;
  depth: number;
  /** The most urgent state below the folder, or null for a folder that holds no thread. */
  state: SidebarStatusKeyState | null;
  threadCount: number;
  /** What everything in a folded folder adds up to, or what a Space's folder says of its Space. */
  summary: FolderSummary | null;
  /** Something in the folder waits for the owner; a docked row's name is bright for it. */
  wantsYou: boolean;
  placeKey: string | null;
  placeName: string;
  onToggle: () => void;
  /** A press on the name of a Space's folder opens the Space; then only the arrow folds it. */
  onOpen?: () => void;
  /**
   * False where the row stands away from what is in the folder, as in the Pinned section: a press
   * then opens the folder elsewhere, and the row is not one that expands.
   */
  foldsOut?: boolean;
  /** The row is not dragged, so a finger held on it may open its menu, where the browser says so. */
  holdOpensMenu?: boolean;
  /** The row stands for what the list shows now, and is lit as the open thread's row is. */
  selected?: boolean;
  /** Opens the row's menu on native, where nothing can right click. */
  onLongPress?: () => void;
  newButton: ReactNode;
  renderMenu?: (state: FolderMenuState) => ReactNode;
  onMenuOpenChange?: (open: boolean) => void;
}

/**
 * A right click on the row itself. The row's open menu and sheets are portals below it, so their
 * right clicks reach it too.
 */
function isOnRow({ currentTarget, target }: MouseEvent<Element>): boolean {
  return target instanceof Node && currentTarget.contains(target);
}

/** The browser sends a right click for a held finger too. */
function isTouch({ nativeEvent }: MouseEvent<Element>): boolean {
  return nativeEvent instanceof PointerEvent && nativeEvent.pointerType === "touch";
}

const MENU_CLOSED = { open: false, anchorRect: null };

/** The row's one menu: its ⋮ opens it at the button, a right click on the row at the mouse. */
function useFolderRowMenu({
  renderMenu,
  onMenuOpenChange,
  holdOpensMenu,
}: Pick<FolderRowProps, "renderMenu" | "onMenuOpenChange" | "holdOpensMenu">) {
  const [menu, setMenu] = useState<Pick<FolderMenuState, "open" | "anchorRect">>(MENU_CLOSED);
  const onOpenChange = useCallback(
    (open: boolean) => {
      setMenu(open ? { open, anchorRect: null } : MENU_CLOSED);
      onMenuOpenChange?.(open);
    },
    [onMenuOpenChange],
  );
  const openAtMouse = useCallback(
    (event: MouseEvent<Element>) => {
      // A finger held on a row that can be dragged lifts it instead.
      if (!isOnRow(event) || (isTouch(event) && !holdOpensMenu)) return;
      const anchorRect = takeContextMenuEvent(event);
      if (anchorRect === null) return;
      setMenu({ open: true, anchorRect });
      onMenuOpenChange?.(true);
    },
    [holdOpensMenu, onMenuOpenChange],
  );
  return {
    menuOpen: menu.open,
    menuNode: renderMenu?.({ ...menu, onOpenChange }) ?? null,
    // `onContextMenu` exists on the web only and is missing from React Native's types.
    rightClick: isWeb && renderMenu ? { onContextMenu: openAtMouse } : null,
  };
}

function folderScrimBackdrop(selected: boolean, menuOpen: boolean): SidebarSurfaceBackdrop {
  if (selected) return "surfaceSidebarSelected";
  return menuOpen ? "surfaceSidebar" : "surfaceSidebarHover";
}

function useIsRowLit(row: { folderId: string; docked: boolean; selected: boolean }): boolean {
  // Folded, the row stands for the open thread inside it and is lit as that thread's row would be.
  const holdsOpenThread = useHoldsOpenThread(row.folderId) && row.docked;
  return holdsOpenThread || row.selected;
}

export function FolderRow({
  folder,
  isProject,
  collapsed,
  hasChildren,
  depth,
  state,
  threadCount,
  summary,
  wantsYou,
  placeKey,
  placeName,
  onToggle,
  onOpen,
  foldsOut = true,
  holdOpensMenu = false,
  selected = false,
  onLongPress,
  newButton,
  renderMenu,
  onMenuOpenChange,
}: FolderRowProps) {
  const density = useSidebarRowDensity();
  const touch = useVortonTouch();
  const compact = useIsCompactFormFactor();
  const { menuOpen, menuNode, rightClick } = useFolderRowMenu({
    renderMenu,
    onMenuOpenChange,
    holdOpensMenu,
  });
  const inlineActions = touch || compact || isNative;
  const scrimBackdrop = folderScrimBackdrop(selected, menuOpen);
  // Floating, the whole row is one surface and its button fills it. Docked, the button is the row's
  // own box and the controls stand beside it.
  const docked = useIsDockedChrome();
  const lit = useIsRowLit({ folderId: folder.id, docked, selected });
  const boxStyle = useMemo(
    () => [
      sidebarContainerRowStyles.row,
      docked ? styles.dockedMain : styles.rowFrame,
      styles.leadingHoverGroup,
      density,
      sidebarIndentStyle(depth),
      !docked && !touch && !selected && styles.rowHoverable,
      lit && styles.rowLit,
    ],
    [density, depth, docked, lit, selected, touch],
  );
  const accessibilityState = useMemo(
    () => (foldsOut ? { expanded: !collapsed, selected: lit } : { selected: lit }),
    [collapsed, foldsOut, lit],
  );
  const [isHovered, setIsHovered] = useState(false);
  const hover = useCallback(() => setIsHovered(true), []);
  const leave = useCallback(() => setIsHovered(false), []);
  const classic = useIsClassicTheme();
  const openRename = useCallback(
    () => useFolderSidebarRequest.getState().open({ kind: "rename", folderId: folder.id }),
    [folder.id],
  );
  const renameRef = useRowRenameDoubleClick({ enabled: classic, onRename: openRename });
  const actionButtons = (
    <FolderControls
      folder={folder}
      isHovered={isHovered}
      offersFocus={isProject || !docked}
      focusStandsApart={docked && isProject}
    >
      {newButton}
      {menuNode}
    </FolderControls>
  );
  // The row's controls sit beside its button, never inside it, so pressing one never folds it.
  // A docked frame always shows them. On floating desktop pointer layouts they overlay the right
  // edge with a gradient scrim on hover so resting folder rows keep zero right-edge gap.
  const renderActions = () => {
    if (docked) {
      return (
        <>
          {actionButtons}
          <FolderCount folderId={folder.id} count={threadCount} />
        </>
      );
    }
    if (inlineActions) {
      // On touch layouts, show only the far-right ⋮ menu so folder titles and counts keep maximum
      // width; New thread and Focus move to the top of that menu.
      return (
        <View
          style={[sidebarTrailingActionStyles.rail, touch && sidebarTrailingActionStyles.railTouch]}
        >
          {menuNode ?? actionButtons}
        </View>
      );
    }
    return (
      <View style={[styles.actionsOverlay, !menuOpen && styles.actionsReveal]}>
        <TrailingActionScrim backdrop={scrimBackdrop} variant="fade" />
        <View style={[styles.actionsSolid, styles.actionsSolidBackdrop(scrimBackdrop)]}>
          <SidebarRowFullHeightActions>{actionButtons}</SidebarRowFullHeightActions>
        </View>
      </View>
    );
  };
  const arrowAtRest = docked;
  const main = (
    <PressHighlight
      ref={renameRef}
      accessibilityRole="button"
      accessibilityState={accessibilityState}
      testID={`folder-sidebar-folder-${folder.id}`}
      style={docked ? boxStyle : sidebarContainerRowStyles.main}
      onPress={onOpen ?? onToggle}
      onLongPress={onLongPress}
    >
      <FolderLeading
        collapsed={collapsed}
        hasChildren={hasChildren}
        arrowAtRest={arrowAtRest}
        placeKey={placeKey}
        placeName={placeName}
      />
      <FolderName
        folderId={folder.id}
        name={folder.name}
        docked={docked}
        lit={(docked && wantsYou) || selected}
      />
      <FolderState state={state} collapsed={collapsed} />
      <FolderTally
        docked={docked}
        folderId={folder.id}
        threadCount={threadCount}
        summary={summary}
        lit={wantsYou}
      />
    </PressHighlight>
  );
  // An empty Space draws no arrow at rest, so a press in its place opens the Space.
  const arrow =
    onOpen && (hasChildren || !arrowAtRest) ? (
      <FolderArrow
        name={folder.name}
        folderId={folder.id}
        collapsed={collapsed}
        depth={depth}
        docked={docked}
        onPress={onToggle}
      />
    ) : null;
  return (
    <View
      {...rightClick}
      style={docked ? styles.dockedRow : boxStyle}
      onPointerEnter={hover}
      onPointerLeave={leave}
    >
      {docked && arrow ? (
        <View style={styles.dockedSpace}>
          {main}
          {arrow}
        </View>
      ) : (
        <>
          {main}
          {arrow}
        </>
      )}
      {renderActions()}
    </View>
  );
}

/**
 * The row's New button and menu, with a Project's Focus button. A docked Project offers it at rest, after
 * a line that sets it apart from the controls that act on the folder.
 */
function FolderControls({
  folder,
  isHovered,
  offersFocus,
  focusStandsApart,
  children,
}: {
  folder: TreeFolder;
  isHovered: boolean;
  offersFocus: boolean;
  focusStandsApart: boolean;
  children: ReactNode;
}) {
  const target = useMemo<SidebarFocusTarget>(
    () => ({ kind: "folder", folderId: folder.id }),
    [folder.id],
  );
  const { buttonAction } = useSidebarRowFocus({
    target,
    isHovered: isHovered || focusStandsApart,
  });
  const focusButton =
    offersFocus && buttonAction ? (
      <SidebarFocusButton
        name={folder.name}
        onPress={buttonAction}
        testID={`folder-sidebar-focus-${folder.id}`}
      />
    ) : null;
  if (!focusStandsApart || focusButton === null) {
    return (
      <>
        {focusButton}
        {children}
      </>
    );
  }
  return (
    <>
      {children}
      <View style={styles.focusDivider} />
      {focusButton}
    </>
  );
}

/**
 * The row's icon and its arrow. With `arrowAtRest` the arrow stands beside the icon and both stay,
 * and an empty folder keeps the arrow's place so the names stand in line. Otherwise the arrow takes
 * the icon's place while the row is pointed at.
 */
function FolderLeading({
  collapsed,
  hasChildren,
  arrowAtRest,
  placeKey,
  placeName,
}: {
  collapsed: boolean;
  hasChildren: boolean;
  arrowAtRest: boolean;
  placeKey: string | null;
  placeName: string;
}) {
  const icon =
    placeKey === null ? (
      <SidebarFolderIcon cssHover />
    ) : (
      <FolderPlaceIcon placeKey={placeKey} placeName={placeName} size={16} />
    );
  if (!arrowAtRest) {
    let chevron: "expand" | "collapse" | null = null;
    if (hasChildren) chevron = collapsed ? "expand" : "collapse";
    return (
      <SidebarLeadingSlot chevron={chevron} cssHover>
        {icon}
      </SidebarLeadingSlot>
    );
  }
  const Arrow = collapsed ? ThemedChevronRight : ThemedChevronDown;
  return (
    <View style={styles.leading}>
      <View style={styles.arrowSlot}>
        {hasChildren ? <Arrow size={12} uniProps={mutedColorMapping} /> : null}
      </View>
      <SidebarLeadingSlot chevron={null}>{icon}</SidebarLeadingSlot>
    </View>
  );
}

/**
 * The most urgent state below the folder. In a docked frame with thread rows as marks an open
 * folder leaves it to those rows, and a folder where nothing asks for attention shows none.
 */
function FolderState({
  state,
  collapsed,
}: {
  state: SidebarStatusKeyState | null;
  collapsed: boolean;
}) {
  const { t } = useTranslation();
  const docked = useIsDockedChrome();
  const quiet = useLayoutSetting("sidebarRows") === "mark" && docked;
  if (state === null || (quiet && (!collapsed || state === "done"))) return null;
  return (
    <StatusHint state={state} label={agentStateWord(state, t)}>
      <StatusMark state={state} />
    </StatusHint>
  );
}

/**
 * What the folder holds, beside its name: the number of threads, or in a docked frame the marks. The
 * row ends with the changed lines or the last activity.
 */
function FolderTally({
  docked,
  folderId,
  threadCount,
  summary,
  lit,
}: {
  docked: boolean;
  folderId: string;
  threadCount: number;
  summary: FolderSummary | null;
  lit: boolean;
}) {
  if (!docked) {
    return (
      <>
        {threadCount > 0 ? (
          <SidebarCountBadge label={String(threadCount)} accessibilityLabel={String(threadCount)} />
        ) : null}
        {summary === null ? null : <FolderRowEnd summary={summary} />}
      </>
    );
  }
  return summary === null ? null : <FolderMarks folderId={folderId} summary={summary} lit={lit} />;
}

/**
 * The number of threads in the folder, in a column of its own at the row's end. The column keeps its
 * place without a number, so every row's controls stand in line.
 */
function FolderCount({ folderId, count }: { folderId: string; count: number }) {
  return (
    <View style={styles.countColumn}>
      {count > 0 ? (
        <Text style={styles.count} testID={`folder-sidebar-count-${folderId}`}>
          {count}
        </Text>
      ) : null}
    </View>
  );
}

/**
 * The arrow of a Space's folder: a target of its own over the arrow the row draws, so the name can
 * open the Space. It lies beside the row's button, never inside it, and draws nothing itself.
 */
function FolderArrow({
  name,
  folderId,
  collapsed,
  depth,
  docked,
  onPress,
}: {
  name: string;
  folderId: string;
  collapsed: boolean;
  depth: number;
  docked: boolean;
  onPress: () => void;
}) {
  const { t } = useTranslation();
  const touch = useVortonTouch();
  const compact = useIsCompactFormFactor();
  const target = touch || compact || isNative ? ARROW_TARGET.touch : ARROW_TARGET.pointer;
  const style = useMemo(
    () => [
      styles.arrow,
      inlineUnistylesStyle({
        // Floating rows are already shifted right by their marginLeft indent; docked rows mount
        // the arrow beside the indented button inside an unshifted wrapper.
        left: Math.max(0, (docked ? sidebarIndent(depth) : SIDEBAR_ROW_INSET) - target.before),
        width: target.width,
      }),
    ],
    [depth, docked, target],
  );
  return (
    <PressHighlight
      accessibilityRole="button"
      accessibilityLabel={t(
        collapsed ? "sidebar.folders.actions.expand" : "sidebar.folders.actions.collapse",
        { name },
      )}
      // React Native Web does not map `accessibilityState.expanded` to `aria-expanded`.
      aria-expanded={!collapsed}
      testID={`folder-sidebar-arrow-${folderId}`}
      style={style}
      onPress={onPress}
    />
  );
}

/** With thread rows as marks a long name fades at its edge, as Project and Space names do. */
function FolderName({
  folderId,
  name,
  docked,
  lit,
}: {
  folderId: string;
  name: string;
  docked: boolean;
  lit: boolean;
}) {
  const outlined = useLayoutSetting("sidebarRows") === "mark";
  const ofOpen = useNamesOpenFolder(folderId);
  const short = name.length <= SHORT_NAME_LENGTH;
  const clip = useMemo(
    () => [styles.nameClip, docked && (short ? styles.nameWhole : styles.nameBesideMarks)],
    [docked, short],
  );
  const title = useMemo(
    () => [
      sidebarContainerRowStyles.title,
      lit && styles.nameLit,
      docked && ofOpen && styles.nameOfOpen,
    ],
    [docked, lit, ofOpen],
  );
  if (outlined) {
    return (
      <FadingSingleLineText
        containerStyle={clip}
        style={title}
        testID={`folder-sidebar-folder-name-${folderId}`}
      >
        {name}
      </FadingSingleLineText>
    );
  }
  return (
    <Text style={title} numberOfLines={1}>
      {name}
    </Text>
  );
}

const styles = StyleSheet.create((theme) => ({
  arrow: { position: "absolute", top: 0, bottom: 0 },
  leading: { flexDirection: "row", alignItems: "center", gap: 4, flexShrink: 0 },
  arrowSlot: { width: 12, alignItems: "center", justifyContent: "center" },
  nameClip: { flexShrink: 1, minWidth: 0 },
  nameWhole: { flexShrink: 0 },
  // Beside the marks a long name gives way first, down to a Space title's floor.
  nameBesideMarks: { flexShrink: 1000, minWidth: minimumTitleWidth(theme.fontSize.base) },
  nameLit: { color: theme.colors.foreground },
  nameOfOpen: { color: theme.colors.foreground, fontWeight: theme.fontWeight.semibold },
  dockedRow: { flexDirection: "row", alignItems: "center" },
  dockedMain: { flex: 1, minWidth: 0 },
  focusDivider: { width: 1, height: 16, marginHorizontal: 4, backgroundColor: theme.colors.border },
  // Wide enough for three digits.
  countColumn: { minWidth: 28, flexShrink: 0, alignItems: "flex-end", paddingHorizontal: 4 },
  count: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
    fontWeight: theme.fontWeight.medium,
    fontVariant: ["tabular-nums"],
  },
  // The arrow's target lies over the row here, so pointing at it is pointing at the row.
  dockedSpace: {
    flex: 1,
    minWidth: 0,
    flexDirection: "row",
    ...hoverGroup([SIDEBAR_LEADING_HOVER_GROUP]),
  },
  rowFrame: { overflow: "hidden" },
  leadingHoverGroup: hoverGroup([FOLDER_VIEW_ROW_HOVER_GROUP, SIDEBAR_LEADING_HOVER_GROUP]),
  rowHoverable: hoverSurface(theme.colors.surfaceSidebar, theme.colors.surfaceSidebarHover),
  rowLit: {
    backgroundColor: theme.colors.surfaceSidebarSelected,
    ...rowSurface(theme.colors.surfaceSidebarSelected),
  },
  actionsOverlay: {
    position: "absolute",
    top: 0,
    bottom: 0,
    right: 0,
    flexDirection: "row",
    alignItems: "stretch",
    zIndex: 1,
  },
  actionsSolid: {
    flexDirection: "row",
    alignItems: "stretch",
    gap: 0,
    paddingRight: 0,
  },
  actionsSolidBackdrop: (backdrop: SidebarSurfaceBackdrop) =>
    followRowSurface(theme.colors[backdrop]),
  actionsReveal: revealOnGroupHover(FOLDER_VIEW_ROW_HOVER_GROUP),
}));
