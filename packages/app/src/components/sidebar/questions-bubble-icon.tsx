import { Text, View } from "react-native";
import Svg, { Path } from "react-native-svg";
import { StyleSheet } from "react-native-unistyles";
import type { StatusBadgeVariant } from "@/components/ui/status-badge";
import { followRowSurface } from "@/styles/hover";
import { inlineUnistylesStyle } from "@/styles/unistyles-inline-style";
import { SIDEBAR_UNIFIED_BUBBLE_STROKE } from "./icon-metrics";

// Squared-off speech bubble with a crisp bottom-left tail leaving a 15x13 interior for counts.
const BUBBLE_PATH =
  "M 3 14.5 V 7 A 4.5 4.5 0 0 1 7.5 2.5 H 16.5 A 4.5 4.5 0 0 1 21 7 V 14 A 4.5 4.5 0 0 1 16.5 18.5 H 8.4 L 4.1 21.4 A 0.7 0.7 0 0 1 3 20.8 Z";

function formatBubbleCount(count: number): string {
  const safe = Math.max(0, Math.floor(count));
  return safe > 99 ? "99+" : String(safe);
}

function countStyleFor(label: string) {
  if (label.length >= 3) return styles.countThree;
  if (label.length === 2) return styles.countTwo;
  return styles.countOne;
}

/**
 * Line-art speech bubble icon with the open questions count centered inside. Slightly squared
 * corners and a +2px size give 1-2 digit counts (and `99+`) clean breathing room inside the stroke.
 */
export function QuestionsBubbleIcon({
  count,
  size = 20,
  strokeWidth = SIDEBAR_UNIFIED_BUBBLE_STROKE,
  color,
  strokeColor,
  state = null,
  countTestID = "questions-bubble-count",
}: {
  count: number;
  size?: number;
  strokeWidth?: number;
  /** Count (and default stroke) color; optional so `withUnistyles` `uniProps` can supply it cleanly. */
  color?: string;
  /** Optional outline color when the border should be softer than the count text. */
  strokeColor?: string;
  /** Optional subtle colored attention dot tucked into the bottom-right corner (opposite the tail). */
  state?: StatusBadgeVariant | null;
  countTestID?: string;
}) {
  const resolvedColor = color || "currentColor";
  const resolvedStrokeColor = strokeColor || resolvedColor;
  const label = formatBubbleCount(count);
  const countStyle = countStyleFor(label);
  return (
    <View
      style={[styles.wrap, inlineUnistylesStyle({ width: size, height: size })]}
      aria-hidden
      importantForAccessibility="no-hide-descendants"
    >
      <Svg width={size} height={size} viewBox="0 0 24 24" fill="none">
        <Path
          d={BUBBLE_PATH}
          stroke={resolvedStrokeColor}
          strokeWidth={strokeWidth}
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      </Svg>
      <View
        pointerEvents="none"
        style={[styles.countOverlay, inlineUnistylesStyle({ bottom: Math.round(size * 0.14) })]}
      >
        <Text
          style={[styles.countBase, countStyle, inlineUnistylesStyle({ color: resolvedColor })]}
          numberOfLines={1}
          allowFontScaling={false}
          testID={countTestID}
        >
          {label}
        </Text>
      </View>
      {state ? (
        <View style={styles.stateCutout} testID={`${countTestID}-dot`}>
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
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  wrap: {
    position: "relative",
    alignItems: "center",
    justifyContent: "center",
  },
  countOverlay: {
    position: "absolute",
    top: 0,
    left: 0,
    right: 0,
    alignItems: "center",
    justifyContent: "center",
  },
  countBase: {
    fontWeight: theme.fontWeight.medium,
    fontVariant: ["tabular-nums"],
    textAlign: "center",
    includeFontPadding: false,
  },
  countOne: {
    fontSize: 10,
    lineHeight: 11,
  },
  countTwo: {
    fontSize: 8.5,
    lineHeight: 10,
    letterSpacing: -0.4,
  },
  countThree: {
    fontSize: 6.75,
    lineHeight: 8.5,
    letterSpacing: -0.6,
  },
  stateCutout: {
    position: "absolute",
    right: -3,
    bottom: -1,
    padding: 1.5,
    borderRadius: theme.borderRadius.full,
    ...followRowSurface(theme.colors.surfaceSidebar),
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
