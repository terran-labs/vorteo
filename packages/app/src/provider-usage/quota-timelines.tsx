import { memo, useMemo } from "react";
import { Text, View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { inlineUnistylesStyle } from "@/styles/unistyles-inline-style";
import { QUOTA_CELL_GAP, type QuotaCell, type QuotaCellSeries } from "./quota-timeline";
import { resetExpiryCountdown, type ExpiringReset } from "./reset-state";
import { MiniLane } from "./runway-lane";

/**
 * Each account's lane in miniature with its short name beneath. The name stays neutral while the
 * lane itself shows remaining height (including low amber), turning red only when the account is
 * out so low and out never read alike, and brightest for the account to use now.
 * An account with a reset credit about to expire is framed in red: a warning the owner asked
 * for on every theme, drawn over the gap so the chart keeps its size and its neighbours stay put.
 * Accessible text lives on the trigger around the cells, which names every account.
 */
export const QuotaCells = memo(function QuotaCells({
  cells,
  cellWidth,
  wrapWidth,
  expiring,
}: {
  cells: readonly QuotaCell[];
  cellWidth: number;
  /** Set when the cells have rows of their own: they wrap within this width. */
  wrapWidth?: number;
  /** The accounts whose reset credit expires soon, by cell key. */
  expiring?: ReadonlyMap<string, ExpiringReset>;
}) {
  const cellsStyle = useMemo(
    () =>
      wrapWidth === undefined
        ? styles.cells
        : [styles.cells, styles.wrapped, inlineUnistylesStyle({ width: wrapWidth })],
    [wrapWidth],
  );
  return (
    <View style={cellsStyle} accessibilityElementsHidden importantForAccessibility="no">
      {cells.map((cell) => {
        const { state } = cell.series.runway;
        return (
          <View key={cell.key} style={styles.cell} testID={`sidebar-footer-quota-cell-${cell.key}`}>
            {/* A model the account limits on its own is the same thin dashed line as in the panel. */}
            <View>
              <MiniLane
                runway={cell.series.runway}
                width={cellWidth}
                models={cell.series.models}
                testID={`sidebar-footer-quota-lane-${cell.key}`}
              />
              {expiring?.has(cell.key) ? (
                <View
                  style={styles.expiringFrame}
                  pointerEvents="none"
                  testID={`sidebar-footer-quota-expiring-${cell.key}`}
                />
              ) : null}
            </View>
            <Text
              style={[
                styles.name,
                cell.series.best && styles.best,
                state === "out" && styles.spent,
              ]}
              numberOfLines={1}
              testID={`sidebar-footer-quota-label-${cell.key}`}
            >
              {cell.label}
            </Text>
          </View>
        );
      })}
    </View>
  );
});

/**
 * "Claude 1, 18% left · resets Tue 10:40 PM, reset credit expires in 22h 11m. Codex, Out until
 * 11:00 PM."
 */
export function quotaCellsLabel(
  series: readonly QuotaCellSeries[],
  expiring?: ReadonlyMap<string, ExpiringReset>,
  now = 0,
): string {
  return series
    .map((entry) => {
      const reset = expiring?.get(entry.key);
      const warning = reset ? `, reset credit expires in ${resetExpiryCountdown(reset, now)}` : "";
      return `${entry.name}, ${entry.summary}${warning}`;
    })
    .join(". ");
}

const styles = StyleSheet.create((theme) => ({
  cells: { flexDirection: "row", alignItems: "flex-end", gap: QUOTA_CELL_GAP },
  // Rows sit further apart than cells, so a red frame and the names above it stay clear.
  wrapped: { flexWrap: "wrap", rowGap: 6 },
  cell: { gap: 1 },
  // Outside the chart, within the gap between cells, so nothing is covered or moved.
  expiringFrame: {
    position: "absolute",
    top: -2,
    right: -2,
    bottom: -2,
    left: -2,
    borderWidth: 1,
    borderColor: theme.colors.destructive,
    borderRadius: 3,
  },
  name: {
    color: theme.colors.foregroundExtraMuted,
    fontSize: 8,
    lineHeight: 9,
    fontVariant: ["tabular-nums"],
  },
  best: { color: theme.colors.foreground, fontWeight: theme.fontWeight.semibold },
  spent: { color: theme.colors.destructive, fontWeight: theme.fontWeight.semibold },
}));
