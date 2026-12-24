import { useCallback } from "react";
import { Text, View } from "react-native";
import { useTranslation } from "react-i18next";
import { StyleSheet } from "react-native-unistyles";
import { SIDEBAR_ROW_INSET, sidebarIndentStyle } from "@/components/sidebar/indent";
import { PressHighlight } from "@/components/ui/press-highlight";
import type { StartedThreadFilter } from "@/folders-view/model/rows";
import { useFolderThreadFoldStore } from "@/folders-view/state/thread-fold-store";
import { framedHoverSurface } from "@/styles/hover";

/** Matches the finished line: under the thread marks, past the tree line a Strata theme draws. */
const LINE_NUDGE = 2;
const STRATA_RAIL_WIDTH = SIDEBAR_ROW_INSET + 10;

/**
 * The line that stands for the rest of one group under a starter, so a coordinator with dozens
 * of working threads shows the newest few. Pressing it shows them all, or the few again.
 */
export function MoreThreadsLine({
  lineKey,
  hidden,
  indentLevel,
}: {
  lineKey: string;
  hidden: number;
  indentLevel: number;
}) {
  const { t } = useTranslation();
  const setGroupShown = useFolderThreadFoldStore((state) => state.setGroupShown);
  const toggle = useCallback(
    () => setGroupShown(lineKey, hidden > 0),
    [hidden, lineKey, setGroupShown],
  );
  const label =
    hidden > 0
      ? t("sidebar.threadFamily.showMore", { count: hidden })
      : t("sidebar.threadFamily.showFewer");
  return (
    <PressHighlight
      accessibilityRole="button"
      accessibilityLabel={label}
      onPress={toggle}
      style={[styles.more, sidebarIndentStyle(indentLevel, 0)]}
      highlightStyle={styles.pressed}
      testID={`folder-more-threads-${lineKey}`}
    >
      <Text style={styles.label} numberOfLines={1}>
        {label}
      </Text>
    </PressHighlight>
  );
}

const FILTERS: readonly StartedThreadFilter[] = ["needYou", "working", "all"];
const FILTER_LABELS = {
  needYou: "sidebar.threadFamily.filterNeedYou",
  working: "sidebar.threadFamily.filterWorking",
  all: "sidebar.threadFamily.filterAll",
} as const;

function FilterChoice({
  starterKey,
  filter,
  count,
  selected,
}: {
  starterKey: string;
  filter: StartedThreadFilter;
  count: number;
  selected: boolean;
}) {
  const { t } = useTranslation();
  const setFilter = useFolderThreadFoldStore((state) => state.setFilter);
  const choose = useCallback(() => setFilter(starterKey, filter), [filter, setFilter, starterKey]);
  const label = t(FILTER_LABELS[filter]);
  return (
    <PressHighlight
      accessibilityRole="button"
      accessibilityLabel={`${label}, ${count}`}
      aria-pressed={selected}
      onPress={choose}
      style={[styles.choice, selected && styles.chosen]}
      highlightStyle={styles.pressed}
      testID={`folder-thread-filter-${filter}-${starterKey}`}
    >
      <Text style={[styles.label, selected && styles.chosenLabel]} numberOfLines={1}>
        {label}
      </Text>
      <Text style={styles.count}>{count}</Text>
    </PressHighlight>
  );
}

/** Which of an open starter's threads its rows show: those that need the owner, the working, or all. */
export function ThreadFilterLine({
  starterKey,
  filter,
  counts,
  indentLevel,
}: {
  starterKey: string;
  filter: StartedThreadFilter;
  counts: Readonly<Record<StartedThreadFilter, number>>;
  indentLevel: number;
}) {
  return (
    <View style={[styles.filters, sidebarIndentStyle(indentLevel, 0)]}>
      {FILTERS.map((choice) => (
        <FilterChoice
          key={choice}
          starterKey={starterKey}
          filter={choice}
          count={counts[choice]}
          selected={choice === filter}
        />
      ))}
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  more: {
    flexDirection: "row",
    alignItems: "center",
    minHeight: 28,
    paddingLeft: SIDEBAR_ROW_INSET + LINE_NUDGE + (theme.appearance ? 0 : STRATA_RAIL_WIDTH),
    paddingRight: theme.spacing[2],
    paddingVertical: theme.spacing[1],
    marginBottom: theme.spacing[0.5],
    borderRadius: theme.borderRadius.lg,
    userSelect: "none",
    ...framedHoverSurface(theme.colors.surfaceSidebar, theme.colors.surfaceSidebarHover),
  },
  filters: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[1],
    minHeight: 28,
    paddingLeft: SIDEBAR_ROW_INSET + (theme.appearance ? 0 : STRATA_RAIL_WIDTH),
    paddingRight: theme.spacing[2],
    marginBottom: theme.spacing[0.5],
    userSelect: "none",
  },
  choice: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[1],
    minHeight: 24,
    paddingHorizontal: theme.spacing[2],
    borderRadius: theme.borderRadius.full,
    ...framedHoverSurface(theme.colors.surfaceSidebar, theme.colors.surfaceSidebarHover),
  },
  chosen: { backgroundColor: theme.colors.surfaceSidebarHover },
  pressed: { backgroundColor: theme.colors.surfaceSidebarHover },
  label: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
  },
  chosenLabel: { color: theme.colors.foreground },
  count: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
  },
}));
