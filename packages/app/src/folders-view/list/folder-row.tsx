import { useCallback, useMemo, useState, type ReactNode } from "react";
import { Text, View } from "react-native";
import { useTranslation } from "react-i18next";
import { StyleSheet } from "react-native-unistyles";
import { ProjectIconView } from "@/components/project-icon-view";
import { sidebarContainerRowStyles } from "@/components/sidebar/container-row";
import { sidebarIndentStyle } from "@/components/sidebar/indent";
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
import { useSidebarRowDensity } from "@/components/sidebar/use-sidebar-row-density";
import { StatusMark } from "@/components/status-mark";
import { FadingSingleLineText } from "@/components/ui/fading-single-line-text";
import { PressHighlight } from "@/components/ui/press-highlight";
import { TrailingActionScrim } from "@/components/ui/trailing-action-scrim";
import { useIsCompactFormFactor } from "@/constants/layout";
import { isNative } from "@/constants/platform";
import type { TreeFolder } from "@/folders-view/model/tree-wire";
import { useLayoutSetting } from "@/layout-settings/use-layout-setting";
import { useSidebarRowFocus } from "@/sidebar-focus/context";
import { SidebarFocusButton } from "@/sidebar-focus/focus-button";
import type { SidebarFocusTarget } from "@/sidebar-focus/model";
import { followRowSurface, hoverGroup, hoverSurface, revealOnGroupHover } from "@/styles/hover";
import type { SidebarSurfaceBackdrop } from "@/styles/surface-backdrop";
import { agentStateWord, type SidebarStatusKeyState } from "@/utils/sidebar-agent-state";
import { useRowRenameDoubleClick } from "@/components/sidebar/workspace-rename-press";
import { useIsClassicTheme } from "@/styles/use-is-classic-theme";
import { useVortonTouch } from "@/vorton-touch";
import { useFolderSidebarRequest } from "./folder-requests";

const FOLDER_VIEW_ROW_HOVER_GROUP = "folder-view-row";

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
  const name = placeName.trimStart();
  const firstGrapheme = projectNameSegmenter?.segment(name).containing(0)?.segment;
  const initial = firstGrapheme ?? name[Symbol.iterator]().next().value ?? "";
  return (
    <ProjectIconView
      iconDataUri={null}
      initial={initial.toUpperCase()}
      projectViewKey={placeKey}
      size={size}
      textStyle={projectIconFallbackText}
    />
  );
}

interface FolderRowProps {
  folder: TreeFolder;
  collapsed: boolean;
  /** Something is drawn under the folder; an empty one offers no arrow. */
  hasChildren: boolean;
  depth: number;
  /** The most urgent state below the folder, or null for a folder that holds no thread. */
  state: SidebarStatusKeyState | null;
  threadCount: number;
  placeKey: string | null;
  placeName: string;
  onToggle: () => void;
  newButton: ReactNode;
  renderMenu?: (state: { open: boolean; onOpenChange: (open: boolean) => void }) => ReactNode;
}

export function FolderRow({
  folder,
  collapsed,
  hasChildren,
  depth,
  state,
  threadCount,
  placeKey,
  placeName,
  onToggle,
  newButton,
  renderMenu,
}: FolderRowProps) {
  const { t } = useTranslation();
  const density = useSidebarRowDensity();
  const touch = useVortonTouch();
  const compact = useIsCompactFormFactor();
  const [menuOpen, setMenuOpen] = useState(false);
  const inlineActions = touch || compact || isNative;
  const scrimBackdrop: SidebarSurfaceBackdrop = menuOpen ? "surfaceSidebar" : "surfaceSidebarHover";
  // Floating, the whole row is one surface and its button fills it. Docked, the button is the row's
  // own box and the controls stand beside it.
  const docked = useIsDockedChrome();
  const boxStyle = useMemo(
    () => [
      sidebarContainerRowStyles.row,
      docked ? styles.dockedMain : styles.rowFrame,
      styles.leadingHoverGroup,
      density,
      sidebarIndentStyle(depth),
      !docked && !touch && styles.rowHoverable,
    ],
    [density, depth, docked, touch],
  );
  const accessibilityState = useMemo(() => ({ expanded: !collapsed }), [collapsed]);
  const [isHovered, setIsHovered] = useState(false);
  const hover = useCallback(() => setIsHovered(true), []);
  const leave = useCallback(() => setIsHovered(false), []);
  const focusTarget = useMemo<SidebarFocusTarget>(
    () => ({ kind: "folder", folderId: folder.id }),
    [folder.id],
  );
  const rowFocus = useSidebarRowFocus({ target: focusTarget, isHovered });
  const classic = useIsClassicTheme();
  const openRename = useCallback(
    () => useFolderSidebarRequest.getState().open({ kind: "rename", folderId: folder.id }),
    [folder.id],
  );
  const renameRef = useRowRenameDoubleClick({ enabled: classic, onRename: openRename });
  let leadingChevron: "expand" | "collapse" | null = null;
  if (hasChildren) leadingChevron = collapsed ? "expand" : "collapse";
  const menuNode = renderMenu?.({ open: menuOpen, onOpenChange: setMenuOpen }) ?? null;
  const actionButtons = (
    <>
      {rowFocus.buttonAction ? (
        <SidebarFocusButton
          name={folder.name}
          onPress={rowFocus.buttonAction}
          testID={`folder-sidebar-focus-${folder.id}`}
        />
      ) : null}
      {newButton}
      {menuNode}
    </>
  );
  // The row's controls sit beside its button, never inside it, so pressing one never folds it.
  // A docked frame always shows them. On floating desktop pointer layouts they overlay the right
  // edge with a gradient scrim on hover so resting folder rows keep zero right-edge gap.
  const renderActions = () => {
    if (docked) return actionButtons;
    if (inlineActions) {
      return (
        <View
          style={[sidebarTrailingActionStyles.rail, touch && sidebarTrailingActionStyles.railTouch]}
        >
          {actionButtons}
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
  return (
    <View
      style={docked ? styles.dockedRow : boxStyle}
      onPointerEnter={hover}
      onPointerLeave={leave}
    >
      <PressHighlight
        ref={renameRef}
        accessibilityRole="button"
        accessibilityState={accessibilityState}
        testID={`folder-sidebar-folder-${folder.id}`}
        style={docked ? boxStyle : sidebarContainerRowStyles.main}
        onPress={onToggle}
      >
        <SidebarLeadingSlot chevron={leadingChevron} cssHover>
          {placeKey === null ? (
            <SidebarFolderIcon cssHover />
          ) : (
            <FolderPlaceIcon placeKey={placeKey} placeName={placeName} size={16} />
          )}
        </SidebarLeadingSlot>
        <FolderName folderId={folder.id} name={folder.name} />
        {state === null ? null : (
          <StatusHint state={state} label={agentStateWord(state, t)}>
            <StatusMark state={state} />
          </StatusHint>
        )}
        {threadCount > 0 ? (
          <SidebarCountBadge label={String(threadCount)} accessibilityLabel={String(threadCount)} />
        ) : null}
      </PressHighlight>
      {renderActions()}
    </View>
  );
}

/** With thread rows as marks a long name fades at its edge, as Project and Space names do. */
function FolderName({ folderId, name }: { folderId: string; name: string }) {
  if (useLayoutSetting("sidebarRows") === "mark") {
    return (
      <FadingSingleLineText
        containerStyle={styles.nameClip}
        style={sidebarContainerRowStyles.title}
        testID={`folder-sidebar-folder-name-${folderId}`}
      >
        {name}
      </FadingSingleLineText>
    );
  }
  return (
    <Text style={sidebarContainerRowStyles.title} numberOfLines={1}>
      {name}
    </Text>
  );
}

const styles = StyleSheet.create((theme) => ({
  nameClip: { flexShrink: 1, minWidth: 0 },
  dockedRow: { flexDirection: "row", alignItems: "center" },
  dockedMain: { flex: 1, minWidth: 0 },
  rowFrame: { overflow: "hidden" },
  leadingHoverGroup: hoverGroup([FOLDER_VIEW_ROW_HOVER_GROUP, SIDEBAR_LEADING_HOVER_GROUP]),
  rowHoverable: hoverSurface(theme.colors.surfaceSidebar, theme.colors.surfaceSidebarHover),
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
