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
import { SidebarPageCell, useSidebarPageColumns } from "@/components/sidebar/sidebar-page-grid";
import { SIDEBAR_COUNTS_WIDTH, useSidebarWidth } from "@/components/sidebar/sidebar-width";
import { useSidebarRowDensity } from "@/components/sidebar/use-sidebar-row-density";
import { isWeb } from "@/constants/platform";
import { followRowSurface, hoverSurface, rowSurface } from "@/styles/hover";
import { useVortonTouch } from "@/vorton-touch";

// React Native Web drops `accessibilityState.selected` on a button, so web announces the open page
// with `aria-current`.
const CURRENT_PAGE = {
  accessibilityState: { selected: true },
  ...(isWeb ? { "aria-current": "page" as const } : null),
};

/** Plain, like the row density it overrides. */
const CELL_END = { paddingRight: SIDEBAR_PAGE_CELL_END };

/**
 * Shared global page row (Dashboard, History, Schedules, Build queue, All Factories): matches the
 * folder row's geometry, leading slot, calm title and icon, and hover, pressed and selected fills.
 * In a grid of several columns it is a cell of the same height: its icon carries the count and the
 * state, so the title has the whole cell.
 */
export function SidebarPageRow({
  label,
  accessibilityLabel = label,
  selected,
  onPress,
  testID,
  icon,
  trailing,
  total = 0,
  state = null,
}: {
  label: string;
  /** Says what `trailing` shows as well; the label alone by default. */
  accessibilityLabel?: string;
  selected: boolean;
  onPress: () => void;
  testID: string;
  icon: ReactNode;
  /** Sits at a full row's right edge; a narrow sidebar drops it so the title stays whole. */
  trailing?: ReactNode;
  /** What `trailing` counts, together, for a cell's icon; its hint is the `accessibilityLabel`. */
  total?: number;
  /** The state `trailing` names, for a cell's icon to mark. */
  state?: StatusBadgeVariant | null;
}) {
  const density = useSidebarRowDensity();
  const touch = useVortonTouch();
  const columns = useSidebarPageColumns();
  const wide = useSidebarWidth() >= SIDEBAR_COUNTS_WIDTH;
  const cell = columns !== null && columns > 1;
  const shownTrailing = wide && !cell ? trailing : null;
  const marked = cell && (total > 0 || state !== null);
  const rowStyle = useMemo(
    () => [
      sidebarContainerRowStyles.row,
      density,
      sidebarIndentStyle(0),
      cell && CELL_END,
      selected ? styles.selected : !touch && styles.hoverable,
    ],
    [cell, density, touch, selected],
  );
  const row = (
    <PressHighlight
      {...(selected ? CURRENT_PAGE : null)}
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel}
      onPress={onPress}
      style={rowStyle}
      highlightStyle={sidebarContainerRowStyles.rowPressed}
      testID={testID}
    >
      <SidebarLeadingSlot chevron={null}>
        {marked ? (
          <PageIconMarks total={total} state={state} label={accessibilityLabel}>
            {icon}
          </PageIconMarks>
        ) : (
          icon
        )}
      </SidebarLeadingSlot>
      <Text
        style={[
          sidebarContainerRowStyles.title,
          selected ? styles.selectedTitle : sidebarContainerRowStyles.calmTitle,
          shownTrailing ? styles.titleBeforeTrailing : null,
        ]}
        numberOfLines={1}
      >
        {label}
      </Text>
      {shownTrailing}
    </PressHighlight>
  );
  return columns === null ? row : <SidebarPageCell columns={columns}>{row}</SidebarPageCell>;
}

/**
 * A cell's icon with its one count on the upper corner and a dot for a state worth knowing on the
 * lower one. Both overhang into the gap beside the icon and take no room of their own; pointing at
 * the icon says them in words.
 */
function PageIconMarks({
  total,
  state,
  label,
  children,
}: {
  total: number;
  state: StatusBadgeVariant | null;
  label: string;
  children: ReactNode;
}) {
  return (
    <MarkHint label={label}>
      <View style={styles.markedIcon}>
        {children}
        {state ? (
          <View style={styles.stateCutout}>
            <View
              style={[
                styles.state,
                state === "success" && styles.stateSuccess,
                state === "warning" && styles.stateWarning,
                state === "error" && styles.stateError,
              ]}
            />
          </View>
        ) : null}
        {total > 0 ? (
          <View style={styles.count}>
            <Text style={styles.countText}>{total > 99 ? "99+" : total}</Text>
          </View>
        ) : null}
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
  markedIcon: {
    width: theme.iconSize.md,
    height: theme.iconSize.md,
    alignItems: "center",
    justifyContent: "center",
  },
  // A long count grows back over the icon, never into the title.
  count: {
    position: "absolute",
    top: -6,
    right: -6,
    minWidth: 13,
    paddingHorizontal: 3,
    borderRadius: theme.borderRadius.full,
    alignItems: "center",
    backgroundColor: theme.colors.foregroundMuted,
  },
  countText: {
    color: theme.colors.surfaceSidebar,
    fontSize: Math.round(theme.fontSize.sm * 0.8),
    lineHeight: theme.fontSize.sm,
    fontWeight: theme.fontWeight.medium,
  },
  // A gap in the row's own fill keeps the dot apart from the icon's strokes.
  stateCutout: {
    position: "absolute",
    right: -4,
    bottom: -4,
    padding: 2,
    borderRadius: theme.borderRadius.full,
    ...followRowSurface(theme.colors.surfaceSidebar),
  },
  state: {
    width: 8,
    height: 8,
    borderRadius: theme.borderRadius.full,
    backgroundColor: theme.colors.foregroundMuted,
  },
  stateSuccess: { backgroundColor: theme.colors.statusSuccess },
  stateWarning: { backgroundColor: theme.colors.statusWarning },
  stateError: { backgroundColor: theme.colors.statusDanger },
}));
