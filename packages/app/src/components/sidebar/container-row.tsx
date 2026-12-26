import { useCallback, useMemo, useState, type ReactNode } from "react";
import { Pressable, Text, View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { useIsDockedChrome } from "@/appearance/shape";
import { useVortonTouch } from "@/vorton-touch";
import { hoverGroup, hoverStyle, rowSurface } from "@/styles/hover";
import { SidebarRowFullHeightActions } from "./trailing-actions";
import { sidebarIndentStyle } from "./indent";
import { SidebarCountBadge } from "./sidebar-count-badge";
import { foldExplanation, hiddenItemsExplanation } from "./explanations";
import {
  SIDEBAR_LEADING_HOVER_GROUP,
  SidebarFolderIcon,
  SidebarLeadingSlot,
  type SidebarDisclosure,
} from "./leading-slot";
import { useSidebarRowDensity } from "./use-sidebar-row-density";

/** Geometry shared by folder-like rows: sidebar folders and Factory. */
export const sidebarContainerRowStyles = StyleSheet.create((theme) => ({
  row: {
    position: "relative",
    minHeight: 36,
    marginBottom: theme.spacing[0.5],
    paddingVertical: theme.spacing[1],
    paddingRight: theme.spacing[2],
    borderRadius: theme.borderRadius.lg,
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[2],
    userSelect: "none",
  },
  rowHovered: { backgroundColor: theme.colors.surfaceSidebarHover },
  rowPressed: { backgroundColor: theme.colors.surface2 },
  main: {
    flex: 1,
    minWidth: 0,
    alignSelf: "stretch",
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[2],
  },
  title: {
    flexShrink: 1,
    minWidth: 0,
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.base,
  },
  /** A folder-like row nobody is pointing at takes the sidebar's calm look. */
  calmTitle: { color: theme.colors.foregroundExtraMuted },
}));

/** CSS hover group for a section heading; its fill and title follow CSS hover. */
const SECTION_ROW_HOVER_GROUP = "sidebar-section-row";

const sectionRowStyles = StyleSheet.create((theme) => ({
  group: hoverGroup([SECTION_ROW_HOVER_GROUP, SIDEBAR_LEADING_HOVER_GROUP]),
  rowFlushRight: { paddingRight: 0 },
  hoverable: hoverStyle({ backgroundColor: theme.colors.surfaceSidebarHover }),
  selected: {
    backgroundColor: theme.colors.surfaceSidebarSelected,
    ...rowSurface(theme.colors.surfaceSidebarSelected),
  },
  selectedTitle: { color: theme.colors.foreground },
}));

function collapsibleChevron(collapsible: boolean, collapsed: boolean): SidebarDisclosure {
  if (!collapsible) return null;
  return collapsed ? "expand" : "collapse";
}

/**
 * A project's Factory heading, or the root Pinned heading. It reads as a folder:
 * folder icon (or `icon`), hover arrow and the same indent as its sibling rows.
 */
export function SidebarSectionRow({
  title,
  count,
  collapsed,
  collapsible = true,
  onToggle,
  level,
  testID,
  trailing,
  icon,
  accessory,
  selected = false,
}: {
  title: string;
  /** Shown while folded; omit when the row's accessories already summarize its contents. */
  count?: number;
  collapsed: boolean;
  /** False for a focused top level, which shows its icon without an arrow. */
  collapsible?: boolean;
  onToggle: () => void;
  level: number;
  testID: string;
  /**
   * Rendered after the title, such as the focus button; receives the JS hover state so it can
   * mount the focus button. The row's fill, title, leading arrow and folder icon use CSS hover.
   */
  trailing?: (isHovered: boolean) => ReactNode;
  /** The leading glyph; defaults to the folder icon. */
  icon?: ReactNode;
  /** Marks and controls between the title and `trailing`, outside the fold target. */
  accessory?: ReactNode;
  /** The row stands for the current page, marked like the selected workspace row. */
  selected?: boolean;
}) {
  const density = useSidebarRowDensity();
  const touch = useVortonTouch();
  const docked = useIsDockedChrome();
  const fillTrailing = !touch && !docked && Boolean(trailing);
  const [isHovered, setIsHovered] = useState(false);
  const [isPressed, setIsPressed] = useState(false);
  const accessibilityState = useMemo(
    () => ({ expanded: !collapsed, selected }),
    [collapsed, selected],
  );
  const handlePointerEnter = useCallback(() => {
    if (!touch) setIsHovered(true);
  }, [touch]);
  const handlePointerLeave = useCallback(() => setIsHovered(false), []);
  const handlePressIn = useCallback(() => setIsPressed(true), []);
  const handlePressOut = useCallback(() => setIsPressed(false), []);
  const rowStyle = useMemo(
    () => [
      sidebarContainerRowStyles.row,
      sectionRowStyles.group,
      density,
      fillTrailing && sectionRowStyles.rowFlushRight,
      sidebarIndentStyle(level),
      // Touch layouts never showed hover, and the pressed and selected fills win over it.
      !touch && !isPressed && !selected && sectionRowStyles.hoverable,
      selected && sectionRowStyles.selected,
      isPressed && sidebarContainerRowStyles.rowPressed,
    ],
    [density, fillTrailing, level, touch, isPressed, selected],
  );
  const countLabel = String(count ?? "");

  return (
    <View
      style={rowStyle}
      onPointerEnter={handlePointerEnter}
      onPointerLeave={handlePointerLeave}
      testID={testID}
    >
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={title}
        accessibilityState={accessibilityState}
        onPress={collapsible ? onToggle : undefined}
        onPressIn={handlePressIn}
        onPressOut={handlePressOut}
        style={sidebarContainerRowStyles.main}
        testID={`${testID}-toggle`}
      >
        <SidebarLeadingSlot
          chevron={collapsibleChevron(collapsible, collapsed)}
          cssHover
          hint={collapsible ? foldExplanation(collapsed) : undefined}
        >
          {icon ?? <SidebarFolderIcon calm cssHover />}
        </SidebarLeadingSlot>
        <Text
          style={[
            sidebarContainerRowStyles.title,
            selected ? sectionRowStyles.selectedTitle : sidebarContainerRowStyles.calmTitle,
          ]}
          numberOfLines={1}
        >
          {title}
        </Text>
        {collapsed && count !== undefined ? (
          <SidebarCountBadge
            label={countLabel}
            accessibilityLabel={`${title}: ${countLabel}`}
            hint={hiddenItemsExplanation(count)}
            testID={`count-${testID}`}
          />
        ) : null}
      </Pressable>
      {accessory}
      {fillTrailing ? (
        <SidebarRowFullHeightActions>{trailing?.(isHovered)}</SidebarRowFullHeightActions>
      ) : (
        trailing?.(isHovered)
      )}
    </View>
  );
}
