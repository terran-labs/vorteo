import { useMemo, type ReactNode } from "react";
import { Text, View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { MarkHint } from "@/components/ui/mark-hint";
import { PressHighlight } from "@/components/ui/press-highlight";
import type { StatusBadgeVariant } from "@/components/ui/status-badge";
import { sidebarContainerRowStyles } from "@/components/sidebar/container-row";
import { sidebarIndentStyle } from "@/components/sidebar/indent";
import { SidebarLeadingSlot } from "@/components/sidebar/leading-slot";
import { SidebarPageCell, useSidebarPageColumns } from "@/components/sidebar/sidebar-page-grid";
import { SIDEBAR_COUNTS_WIDTH, useSidebarWidth } from "@/components/sidebar/sidebar-width";
import { useSidebarRowDensity } from "@/components/sidebar/use-sidebar-row-density";
import { isWeb } from "@/constants/platform";
import { hoverStyle, rowSurface } from "@/styles/hover";
import { useVortonTouch } from "@/vorton-touch";

// React Native Web drops `accessibilityState.selected` on a button, so web announces the open page
// with `aria-current`.
const CURRENT_PAGE = {
  accessibilityState: { selected: true },
  ...(isWeb ? { "aria-current": "page" as const } : null),
};

/**
 * Shared global page row (Dashboard, History, Schedules, Build queue, All Factories): matches the
 * folder row's geometry, leading slot, calm title and icon, and hover, pressed and selected fills.
 * In a grid of several columns it is a cell of the same height, which has room for one count.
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
  /** What `trailing` counts, together, for a cell; its hint is the `accessibilityLabel`. */
  total?: number;
  /** The state `trailing` names, for a cell to mark. */
  state?: StatusBadgeVariant | null;
}) {
  const density = useSidebarRowDensity();
  const touch = useVortonTouch();
  const columns = useSidebarPageColumns();
  const wide = useSidebarWidth() >= SIDEBAR_COUNTS_WIDTH;
  let shownTrailing = wide ? trailing : null;
  if (columns !== null && columns > 1) {
    shownTrailing =
      total > 0 || state ? (
        <PageCellStatus total={total} state={state} label={accessibilityLabel} />
      ) : null;
  }
  const rowStyle = useMemo(
    () => [
      sidebarContainerRowStyles.row,
      density,
      sidebarIndentStyle(0),
      selected ? styles.selected : !touch && styles.hoverable,
    ],
    [density, touch, selected],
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
      <SidebarLeadingSlot chevron={null}>{icon}</SidebarLeadingSlot>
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
 * A cell's one count, after a dot for a state worth knowing; pointing at them says both in words.
 * The dot takes the room of a third character, so a count past 99 is left to the words beside it.
 */
function PageCellStatus({
  total,
  state,
  label,
}: {
  total: number;
  state: StatusBadgeVariant | null;
  label: string;
}) {
  let count: string | null = total > 0 ? String(total) : null;
  if (total > 99) count = state ? null : "99+";
  return (
    <MarkHint label={label}>
      <View style={styles.cellStatus}>
        {state ? (
          <View
            style={[
              styles.dot,
              state === "success" && styles.dotSuccess,
              state === "warning" && styles.dotWarning,
              state === "error" && styles.dotError,
            ]}
          />
        ) : null}
        {count ? <Text style={styles.cellCount}>{count}</Text> : null}
      </View>
    </MarkHint>
  );
}

const styles = StyleSheet.create((theme) => ({
  hoverable: hoverStyle({ backgroundColor: theme.colors.surfaceSidebarHover }),
  selected: {
    backgroundColor: theme.colors.surfaceSidebarSelected,
    ...rowSurface(theme.colors.surfaceSidebarSelected),
  },
  selectedTitle: { color: theme.colors.foreground },
  titleBeforeTrailing: { flexGrow: 1 },
  cellStatus: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[0.5],
    flexShrink: 0,
    // A cell with little room closes up the row's gap before it cuts the title.
    marginLeft: -theme.spacing[1.5],
  },
  cellCount: { color: theme.colors.foregroundMuted, fontSize: theme.fontSize.sm },
  dot: {
    width: 6,
    height: 6,
    borderRadius: theme.borderRadius.full,
    backgroundColor: theme.colors.foregroundExtraMuted,
  },
  dotSuccess: { backgroundColor: theme.colors.statusSuccess },
  dotWarning: { backgroundColor: theme.colors.statusWarning },
  dotError: { backgroundColor: theme.colors.statusDanger },
}));
