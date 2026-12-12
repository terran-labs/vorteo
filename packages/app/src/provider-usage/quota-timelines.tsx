import { memo } from "react";
import { Text, View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { QUOTA_CELL_GAP, type QuotaCell, type QuotaCellSeries } from "./quota-timeline";
import { MiniLane } from "./runway-lane";

/**
 * Each account's lane in miniature with its short name beneath. The name carries the state:
 * red when out or nearly out, amber when low, and brightest for the account to use now.
 * Accessible text lives on the trigger around the cells, which names every account.
 */
export const QuotaCells = memo(function QuotaCells({
  cells,
  cellWidth,
}: {
  cells: readonly QuotaCell[];
  cellWidth: number;
}) {
  return (
    <View style={styles.cells} accessibilityElementsHidden importantForAccessibility="no">
      {cells.map((cell) => {
        const { state } = cell.series.runway;
        const spent = state === "out" || state === "critical";
        return (
          <View key={cell.key} style={styles.cell} testID={`sidebar-footer-quota-cell-${cell.key}`}>
            <MiniLane runway={cell.series.runway} width={cellWidth} />
            <Text
              style={[
                styles.name,
                cell.series.best && styles.best,
                state === "low" && styles.low,
                spent && styles.spent,
              ]}
              numberOfLines={1}
            >
              {cell.label}
            </Text>
          </View>
        );
      })}
    </View>
  );
});

/** "Claude 1, 18% left · resets Tue 10:40 PM. Codex, Out until 11:00 PM." */
export function quotaCellsLabel(series: readonly QuotaCellSeries[]): string {
  return series.map((entry) => `${entry.name}, ${entry.summary}`).join(". ");
}

const styles = StyleSheet.create((theme) => ({
  cells: { flexDirection: "row", alignItems: "flex-end", gap: QUOTA_CELL_GAP },
  cell: { gap: 1 },
  name: {
    color: theme.colors.foregroundExtraMuted,
    fontSize: 8,
    lineHeight: 9,
    fontVariant: ["tabular-nums"],
  },
  best: { color: theme.colors.foreground, fontWeight: theme.fontWeight.semibold },
  low: { color: theme.colors.statusWarning },
  spent: { color: theme.colors.destructive },
}));
