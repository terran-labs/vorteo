import { useMemo } from "react";
import { View, type Animated, type StyleProp, type ViewStyle } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { inlineUnistylesStyle } from "@/styles/unistyles-inline-style";
import { SkeletonPulse, useSkeletonPulse } from "./skeleton";
import { VisuallyHiddenText } from "./visually-hidden";

const BAR_WIDTH_KEYS = ["barLong", "barMedium", "barWide", "barShort"] as const;
const DEFAULT_LINE_HEIGHTS: readonly number[] = [20];

interface SkeletonRowsProps {
  /** Names what is loading, for assistive technology only. */
  label: string;
  count?: number;
  /** The loaded row's own style, so the placeholder keeps its padding, height and spacing. */
  rowStyle?: StyleProp<ViewStyle>;
  /** The loaded list's content style: its insets and the gap between rows. */
  style?: StyleProp<ViewStyle>;
  /** Side of the square that stands in for the row's leading icon. */
  leadingSize?: number;
  /** One line box per line of text in the loaded row, in pixels. */
  lineHeights?: readonly number[];
  /** Width of the bar that stands in for trailing metadata or an action. */
  trailingWidth?: number;
  testID?: string;
}

function SkeletonRow({
  pulse,
  index,
  rowStyle,
  leadingSize,
  lineHeights,
  trailingWidth,
}: {
  pulse: Animated.Value;
  index: number;
  rowStyle: StyleProp<ViewStyle>;
  leadingSize: number | undefined;
  lineHeights: readonly number[];
  trailingWidth: number | undefined;
}) {
  const containerStyle = useMemo(() => [styles.row, rowStyle], [rowStyle]);
  const leadingStyle = useMemo(
    () =>
      leadingSize === undefined
        ? null
        : [styles.shape, inlineUnistylesStyle({ width: leadingSize, height: leadingSize })],
    [leadingSize],
  );
  const trailingStyle = useMemo(
    () =>
      trailingWidth === undefined
        ? null
        : [styles.bar, inlineUnistylesStyle({ width: trailingWidth })],
    [trailingWidth],
  );
  const lineStyles = useMemo(
    () => lineHeights.map((height) => [styles.line, inlineUnistylesStyle({ height })]),
    [lineHeights],
  );
  return (
    <View style={containerStyle}>
      {leadingStyle ? <SkeletonPulse pulse={pulse} style={leadingStyle} /> : null}
      <View style={styles.text}>
        {lineStyles.map((lineStyle, line) => (
          // The lines of one row never reorder.
          // eslint-disable-next-line react/no-array-index-key
          <View key={line} style={lineStyle}>
            <SkeletonPulse
              pulse={pulse}
              style={styles[BAR_WIDTH_KEYS[(index + line * 2) % BAR_WIDTH_KEYS.length]]}
            />
          </View>
        ))}
      </View>
      {trailingStyle ? <SkeletonPulse pulse={pulse} style={trailingStyle} /> : null}
    </View>
  );
}

/**
 * Placeholder rows for a list that has not loaded. Pass the loaded row's style and line boxes so
 * the rows that arrive occupy the same space. Mount it only while the list has nothing to show.
 */
export function SkeletonRows({
  label,
  count = 6,
  rowStyle,
  style,
  leadingSize,
  lineHeights = DEFAULT_LINE_HEIGHTS,
  trailingWidth,
  testID,
}: SkeletonRowsProps) {
  const pulse = useSkeletonPulse();
  const rows = useMemo(() => Array.from({ length: count }, (_, index) => index), [count]);
  const containerStyle = useMemo(() => [styles.container, style], [style]);
  return (
    <View style={containerStyle} aria-busy testID={testID}>
      <VisuallyHiddenText live>{label}</VisuallyHiddenText>
      {rows.map((index) => (
        <SkeletonRow
          key={index}
          pulse={pulse}
          index={index}
          rowStyle={rowStyle}
          leadingSize={leadingSize}
          lineHeights={lineHeights}
          trailingWidth={trailingWidth}
        />
      ))}
    </View>
  );
}

const styles = StyleSheet.create((theme) => {
  const bar = {
    height: 12,
    borderRadius: theme.borderRadius.sm,
    backgroundColor: theme.colors.surface2,
  } as const;
  return {
    container: {
      alignSelf: "stretch",
      overflow: "hidden",
    },
    row: {
      flexDirection: "row",
      alignItems: "center",
      gap: theme.spacing[2],
    },
    text: {
      flex: 1,
      minWidth: 0,
    },
    line: {
      justifyContent: "center",
    },
    shape: {
      flexShrink: 0,
      borderRadius: theme.borderRadius.sm,
      backgroundColor: theme.colors.surface2,
    },
    bar: { ...bar, flexShrink: 0 },
    barLong: { ...bar, width: "62%" },
    barMedium: { ...bar, width: "44%" },
    barWide: { ...bar, width: "74%" },
    barShort: { ...bar, width: "30%" },
  };
});
