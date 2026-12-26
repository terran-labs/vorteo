import { useMemo, type ReactNode } from "react";
import { Text, View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { MarkHint } from "@/components/ui/mark-hint";
import { PressHighlight } from "@/components/ui/press-highlight";
import type { StatusBadgeVariant } from "@/components/ui/status-badge";
import { sidebarContainerRowStyles } from "@/components/sidebar/container-row";
import { sidebarIndentStyle } from "@/components/sidebar/indent";
import { SidebarLeadingSlot } from "@/components/sidebar/leading-slot";
import { SIDEBAR_PAGE_CELL_END } from "@/components/sidebar/sidebar-page-columns";
import {
  SidebarPageCell,
  useSidebarPageColumns,
  useSidebarPageCountsFit,
} from "@/components/sidebar/sidebar-page-grid";
import { useSidebarRowDensity } from "@/components/sidebar/use-sidebar-row-density";
import { isWeb } from "@/constants/platform";
import { followRowSurface, hoverGroup, hoverSurface, rowSurface } from "@/styles/hover";
import { useVortonTouch } from "@/vorton-touch";

// React Native Web drops `accessibilityState.selected` on a button, so web announces the open page
// with `aria-current`.
const CURRENT_PAGE = {
  accessibilityState: { selected: true },
  ...(isWeb ? { "aria-current": "page" as const } : null),
};

/** Plain, like the row density it overrides. */
const CELL_END = { paddingRight: SIDEBAR_PAGE_CELL_END };

function SidebarPageRowLeading({
  marked,
  total,
  state,
  selected,
  label,
  icon,
}: {
  marked: boolean;
  total: number;
  state: StatusBadgeVariant | null;
  selected: boolean;
  label: string;
  icon: ReactNode;
}) {
  return (
    <SidebarLeadingSlot chevron={null}>
      {marked ? (
        <PageIconMarks total={total} state={state} selected={selected} label={label}>
          {icon}
        </PageIconMarks>
      ) : (
        icon
      )}
    </SidebarLeadingSlot>
  );
}

/**
 * Shared global page row (Dashboard, History, Schedules, Build queue, Graphs): matches the
 * folder row's geometry, leading slot, calm title and icon, and hover, pressed and selected fills.
 * In a grid of several columns it is a cell of the same height: a live count replaces the icon at
 * the same size and position, and any state sits on the corner, so the title has the whole cell.
 */
export function SidebarPageRow({
  label,
  accessibilityLabel = label,
  accessibilityState,
  selected,
  onPress,
  testID,
  icon,
  afterTitle,
  cellAfterTitle,
  trailing,
  persistentTrailing,
  cellTrailing,
  hoverGroupName,
  fullWidth = false,
  total = 0,
  state = null,
}: {
  label: string;
  /** Says what `trailing` shows as well; the label alone by default. */
  accessibilityLabel?: string;
  accessibilityState?: { expanded?: boolean; selected?: boolean };
  selected: boolean;
  onPress: () => void;
  testID: string;
  icon: ReactNode;
  /** Inline control placed immediately after the title on a full row (e.g., Questions chevron). */
  afterTitle?: ReactNode;
  /** Compact inline control placed immediately after the title in a grid cell (stays beside the title even if an odd last cell grows to full width). */
  cellAfterTitle?: ReactNode;
  /** Sits at a full row's right edge; a row too narrow for both drops it. */
  trailing?: ReactNode;
  /** Trailing controls kept on full rows even when the sidebar is too narrow for counts. */
  persistentTrailing?: ReactNode;
  /** Compact trailing action pinned to the right edge of a grid cell (e.g., Expand-all). */
  cellTrailing?: ReactNode;
  /** Optional CSS hover group attached to the row so a trailing action highlights on row hover. */
  hoverGroupName?: string;
  /** Forces a full grid row (1 column) when a cell would clip its title and inline controls. */
  fullWidth?: boolean;
  /** What `trailing` counts, together, for a cell's icon; its hint is the `accessibilityLabel`. */
  total?: number;
  /** The state `trailing` names, for a cell's icon to mark. */
  state?: StatusBadgeVariant | null;
}) {
  const density = useSidebarRowDensity();
  const touch = useVortonTouch();
  const columns = useSidebarPageColumns();
  const countsFit = useSidebarPageCountsFit();
  const slots = resolveRowSlots({
    columns,
    countsFit,
    fullWidth,
    afterTitle,
    cellAfterTitle,
    trailing,
    persistentTrailing,
    cellTrailing,
    hoverGroupName,
    total,
    state,
  });
  const groupStyle = useMemo(
    () => (hoverGroupName ? hoverGroup(hoverGroupName) : null),
    [hoverGroupName],
  );
  const hoverStyle = resolveRowHoverStyle(selected, touch);
  const rowStyle = useMemo(
    () => [
      sidebarContainerRowStyles.row,
      density,
      sidebarIndentStyle(0),
      slots.cell && CELL_END,
      slots.cell && slots.hasSiblingActions && styles.cellWithActions,
      !slots.cell && slots.hasSiblingActions && styles.fullRowWithActions,
      hoverStyle,
      groupStyle,
    ],
    [density, groupStyle, hoverStyle, slots.cell, slots.hasSiblingActions],
  );
  const leading = (
    <SidebarPageRowLeading
      marked={slots.marked}
      total={slots.leadingTotal}
      state={state}
      selected={selected}
      label={accessibilityLabel}
      icon={icon}
    />
  );
  const titleNode = (
    <Text
      style={[
        sidebarContainerRowStyles.title,
        selected ? styles.selectedTitle : sidebarContainerRowStyles.calmTitle,
        slots.hasEndContent && !slots.afterTitle ? styles.titleBeforeTrailing : null,
      ]}
      numberOfLines={1}
    >
      {label}
    </Text>
  );
  const currentProps = resolveCurrentProps(selected, accessibilityState);
  // Keep interactive controls as DOM siblings rather than nesting buttons inside buttons.
  const mainHitStyle = resolveMainHitStyle(slots.cell, Boolean(slots.afterTitle));
  const row = slots.hasSiblingActions ? (
    <View style={rowStyle} testID={testID}>
      <PressHighlight
        {...currentProps}
        accessibilityRole="button"
        accessibilityLabel={accessibilityLabel}
        onPress={onPress}
        style={mainHitStyle}
        highlightStyle={sidebarContainerRowStyles.rowPressed}
      >
        {leading}
        {titleNode}
      </PressHighlight>
      {slots.afterTitle}
      {slots.afterTitle ? (
        <PressHighlight
          onPress={onPress}
          style={slots.cell ? styles.spacerHitCell : styles.spacerHit}
          accessible={false}
          aria-hidden
          accessibilityElementsHidden
          importantForAccessibility="no-hide-descendants"
          tabIndex={-1}
        />
      ) : null}
      {slots.trailing}
      {slots.persistentTrailing}
    </View>
  ) : (
    <PressHighlight
      {...currentProps}
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel}
      onPress={onPress}
      style={rowStyle}
      highlightStyle={sidebarContainerRowStyles.rowPressed}
      testID={testID}
    >
      {leading}
      {titleNode}
      {slots.trailing}
    </PressHighlight>
  );
  return slots.effectiveColumns === null ? (
    row
  ) : (
    <SidebarPageCell columns={slots.effectiveColumns}>{row}</SidebarPageCell>
  );
}

function isIconMarked(
  cell: boolean,
  countsFit: boolean,
  total: number,
  state: StatusBadgeVariant | null,
) {
  if (cell) return total > 0 || state !== null;
  return !countsFit && state !== null;
}

function resolveRowSlots(input: {
  columns: 1 | 2 | 3 | null;
  countsFit: boolean;
  fullWidth: boolean;
  afterTitle?: ReactNode;
  cellAfterTitle?: ReactNode;
  trailing?: ReactNode;
  persistentTrailing?: ReactNode;
  cellTrailing?: ReactNode;
  hoverGroupName?: string;
  total: number;
  state: StatusBadgeVariant | null;
}) {
  const effectiveColumns: 1 | 2 | 3 | null =
    input.fullWidth && input.columns !== null ? 1 : input.columns;
  const inMultiColumnGrid = input.columns !== null && input.columns > 1;
  const cell = effectiveColumns !== null && effectiveColumns > 1;
  const afterTitle = cell ? input.cellAfterTitle : input.afterTitle;
  const trailing = input.countsFit && !inMultiColumnGrid ? input.trailing : null;
  const persistentTrailing = cell ? input.cellTrailing : input.persistentTrailing;
  // Keep the leading count+dot icon across every row in a multi-column grid (including a full-width
  // row like collapsed Questions), and show a state dot when a narrow 1-column row drops counts.
  const marked = isIconMarked(inMultiColumnGrid, input.countsFit, input.total, input.state);
  const leadingTotal = inMultiColumnGrid ? input.total : 0;
  const hasEndContent = Boolean(afterTitle || trailing || persistentTrailing);
  const hasSiblingActions = Boolean(
    afterTitle || persistentTrailing || (input.hoverGroupName && trailing),
  );
  return {
    effectiveColumns,
    cell,
    afterTitle,
    trailing,
    persistentTrailing,
    marked,
    leadingTotal,
    hasEndContent,
    hasSiblingActions,
  };
}

function resolveMainHitStyle(cell: boolean, hasAfterTitle: boolean) {
  if (hasAfterTitle) return cell ? styles.mainHitCellTight : styles.mainHitTight;
  return cell ? styles.mainHitCell : styles.mainHit;
}

function resolveRowHoverStyle(selected: boolean, touch: boolean) {
  if (selected) {
    return styles.selected;
  }
  return !touch ? styles.hoverable : null;
}

function resolveCurrentProps(
  selected: boolean,
  accessibilityState?: { expanded?: boolean; selected?: boolean },
) {
  if (selected) {
    return CURRENT_PAGE;
  }
  if (!accessibilityState) {
    return null;
  }
  // React Native Web does not map accessibilityState.expanded to aria-expanded on Pressable.
  return accessibilityState.expanded === undefined || !isWeb
    ? { accessibilityState }
    : { accessibilityState, "aria-expanded": accessibilityState.expanded };
}

/**
 * A cell's leading mark in a multi-column grid: when `total > 0`, a single-outlined shaded count
 * replaces the icon at the same size and position; otherwise the icon stays. A state worth knowing
 * keeps its small dot on the lower corner. Pointing at the mark says both in words.
 */
function PageIconMarks({
  total,
  state,
  selected,
  label,
  children,
}: {
  total: number;
  state: StatusBadgeVariant | null;
  selected: boolean;
  label: string;
  children: ReactNode;
}) {
  const dot = state ? (
    <View style={[styles.stateCutout, total > 0 && styles.stateCutoutCount]}>
      <View
        style={[
          styles.state,
          state === "success" && styles.stateSuccess,
          state === "warning" && styles.stateWarning,
          state === "error" && styles.stateError,
        ]}
      />
    </View>
  ) : null;
  return (
    <MarkHint label={label}>
      <View style={styles.markedIcon}>
        {total > 0 ? (
          <View style={styles.countWrap}>
            <View
              style={[
                styles.countIcon,
                total >= 10 && styles.countIconWide,
                selected && styles.countIconSelected,
              ]}
            >
              <Text
                style={[styles.countText, selected && styles.countTextSelected]}
                allowFontScaling={false}
                numberOfLines={1}
              >
                {total > 99 ? "99+" : total}
              </Text>
            </View>
            {dot}
          </View>
        ) : (
          <>
            {children}
            {dot}
          </>
        )}
      </View>
    </MarkHint>
  );
}

const styles = StyleSheet.create((theme) => ({
  hoverable: hoverSurface(theme.colors.surfaceSidebar, theme.colors.surfaceSidebarHover),
  selected: {
    backgroundColor: theme.colors.surfaceSidebarSelected,
    ...rowSurface(theme.colors.surfaceSidebarSelected),
  },
  selectedTitle: { color: theme.colors.foreground },
  titleBeforeTrailing: { flexGrow: 1 },
  cellWithActions: { gap: 0, paddingRight: 0 },
  fullRowWithActions: { gap: theme.spacing[1], paddingRight: 0 },
  mainHit: {
    flex: 1,
    minWidth: 0,
    flexDirection: "row",
    alignItems: "center",
    alignSelf: "stretch",
    gap: theme.spacing[2],
  },
  mainHitCell: {
    flex: 1,
    minWidth: 0,
    flexDirection: "row",
    alignItems: "center",
    alignSelf: "stretch",
    gap: theme.spacing[1.5],
  },
  mainHitTight: {
    flexShrink: 1,
    minWidth: 0,
    flexDirection: "row",
    alignItems: "center",
    alignSelf: "stretch",
    gap: theme.spacing[2],
  },
  mainHitCellTight: {
    flexShrink: 1,
    minWidth: 0,
    flexDirection: "row",
    alignItems: "center",
    alignSelf: "stretch",
    gap: theme.spacing[1.5],
  },
  spacerHit: {
    flex: 1,
    alignSelf: "stretch",
    minWidth: 4,
  },
  spacerHitCell: {
    flex: 1,
    alignSelf: "stretch",
    minWidth: 0,
  },
  markedIcon: {
    width: theme.iconSize.md,
    height: theme.iconSize.md,
    alignItems: "center",
    justifyContent: "center",
  },
  // Shrink-to-fit wrapper so the state dot anchors to the count box's actual corner even for 99+.
  countWrap: {
    position: "relative",
    alignItems: "center",
    justifyContent: "center",
  },
  // Replaces the icon in multi-column grid cells: single quiet outline + shaded count at icon size.
  countIcon: {
    minWidth: theme.iconSize.md,
    height: theme.iconSize.md,
    borderRadius: theme.borderRadius.md,
    borderWidth: 1,
    borderColor: theme.colors.foregroundExtraMuted,
    backgroundColor: theme.colors.countBadgeBackground,
    alignItems: "center",
    justifyContent: "center",
  },
  countIconWide: {
    paddingHorizontal: 2,
  },
  countIconSelected: {
    borderColor: theme.colors.foreground,
  },
  countText: {
    color: theme.colors.foregroundMuted,
    fontSize: Math.min(10, Math.round(theme.fontSize.sm * 0.78)),
    lineHeight: Math.min(11, Math.round(theme.fontSize.sm * 0.9)),
    fontWeight: theme.fontWeight.medium,
    fontVariant: ["tabular-nums"],
    textAlign: "center",
    includeFontPadding: false,
  },
  countTextSelected: {
    color: theme.colors.foreground,
  },
  // A gap in the row's own fill keeps the dot apart from the outline or icon strokes.
  stateCutout: {
    position: "absolute",
    right: -3,
    bottom: -3,
    padding: 1.5,
    borderRadius: theme.borderRadius.full,
    ...followRowSurface(theme.colors.surfaceSidebar),
  },
  stateCutoutCount: {
    right: -5,
    bottom: -5,
  },
  state: {
    width: 6,
    height: 6,
    borderRadius: theme.borderRadius.full,
    backgroundColor: theme.colors.foregroundMuted,
  },
  stateSuccess: { backgroundColor: theme.colors.statusSuccess },
  stateWarning: { backgroundColor: theme.colors.statusWarning },
  stateError: { backgroundColor: theme.colors.statusDanger },
}));
