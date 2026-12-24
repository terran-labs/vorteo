import { useCallback, useEffect, useMemo, useState } from "react";
import { Text, View } from "react-native";
import Svg, { Circle, Path } from "react-native-svg";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import type { Theme } from "@/styles/theme";
import {
  isRingLimitLow,
  RING_LOW_THRESHOLD,
  ringDetail,
  type RingLimit,
  type RingReading,
} from "./ring-reading";

const DEFAULT_SIZE = 26;
/** The gap at the top and bottom between the two halves, in degrees. */
const HALF_GAP = 10;
/** An empty track stays faint so the filled part reads first; a used-up one is solid red. */
const TRACK_OPACITY = 0.38;

interface Colors {
  fill: string;
  warning: string;
  warningText: string;
  track: string;
  out: string;
}

interface RingGeometry {
  size: number;
  center: number;
  account: { radius: number; width: number };
  model: { radius: number; width: number };
  single: { radius: number; width: number };
}

function ringGeometry(size: number): RingGeometry {
  const center = size / 2;
  // One circle split in two: the account's half on the left, drawn thick, and the model's on the
  // right, drawn thin, both flush with the outer edge so the number stays clear of them at 1x.
  const thick = size >= 28 ? 2.5 : 2.3;
  const thin = 1.1;
  return {
    size,
    center,
    account: { radius: center - thick / 2, width: thick },
    model: { radius: center - thin / 2, width: thin },
    single: { radius: center - thick / 2, width: thick },
  };
}

function isOut(limit: RingLimit): boolean {
  return limit.remaining <= 0;
}

function share(limit: RingLimit): number {
  return Math.max(0, Math.min(100, limit.remaining)) / 100;
}

function limitStroke(limit: RingLimit, colors: Colors): string {
  return isRingLimitLow(limit) ? colors.warning : colors.fill;
}

function point(center: number, radius: number, degrees: number) {
  const radians = ((degrees - 90) * Math.PI) / 180;
  return `${center + radius * Math.cos(radians)} ${center + radius * Math.sin(radians)}`;
}

/** An arc clockwise from `from` to `to`, in degrees from twelve o'clock. */
function arcPath(center: number, radius: number, from: number, to: number) {
  const large = to - from > 180 ? 1 : 0;
  return `M ${point(center, radius, from)} A ${radius} ${radius} 0 ${large} 1 ${point(center, radius, to)}`;
}

/** A whole circle, its track red when the limit is used up, filled clockwise from twelve. */
function Circular({
  limit,
  geometry,
  colors,
}: {
  limit: RingLimit | null;
  geometry: RingGeometry;
  colors: Colors;
}) {
  const { center, single } = geometry;
  const { radius, width } = single;
  const out = limit !== null && isOut(limit);
  const circumference = 2 * Math.PI * radius;
  const filled = limit ? circumference * share(limit) : 0;
  return (
    <>
      <Circle
        cx={center}
        cy={center}
        r={radius}
        fill="none"
        stroke={out ? colors.out : colors.track}
        strokeOpacity={out ? 1 : TRACK_OPACITY}
        strokeWidth={width}
      />
      {limit && filled > 0 ? (
        <Circle
          cx={center}
          cy={center}
          r={radius}
          fill="none"
          stroke={limitStroke(limit, colors)}
          strokeWidth={width}
          strokeDasharray={`${filled} ${circumference - filled}`}
          // A transform string, not rotation/origin: react-native-svg's web layer turns
          // origin into a transform-origin DOM attribute, which React rejects.
          transform={`rotate(-90 ${center} ${center})`}
        />
      ) : null}
    </>
  );
}

/** One half, filled from the top: the account's down the left, the model's down the right. */
function Half({
  limit,
  side,
  center,
  radius,
  width,
  colors,
}: {
  limit: RingLimit;
  side: "left" | "right";
  center: number;
  radius: number;
  width: number;
  colors: Colors;
}) {
  const span = 180 - HALF_GAP;
  const top = side === "right" ? HALF_GAP / 2 : 360 - HALF_GAP / 2;
  const sweep = span * share(limit);
  const whole =
    side === "right"
      ? arcPath(center, radius, top, top + span)
      : arcPath(center, radius, top - span, top);
  const filled =
    side === "right"
      ? arcPath(center, radius, top, top + sweep)
      : arcPath(center, radius, top - sweep, top);
  return (
    <>
      <Path
        d={whole}
        fill="none"
        stroke={isOut(limit) ? colors.out : colors.track}
        strokeOpacity={isOut(limit) ? 1 : TRACK_OPACITY}
        strokeWidth={width}
      />
      {sweep > 0 ? (
        <Path d={filled} fill="none" stroke={limitStroke(limit, colors)} strokeWidth={width} />
      ) : null}
    </>
  );
}

function Shapes({
  ring,
  geometry,
  colors,
}: {
  ring: RingReading;
  geometry: RingGeometry;
  colors: Colors;
}) {
  const { account, model } = ring;
  if (!account || !model) {
    return <Circular limit={account ?? model} geometry={geometry} colors={colors} />;
  }
  return (
    <>
      <Half
        limit={account}
        side="left"
        center={geometry.center}
        {...geometry.account}
        colors={colors}
      />
      <Half
        limit={model}
        side="right"
        center={geometry.center}
        {...geometry.model}
        colors={colors}
      />
    </>
  );
}

function Middle({
  ring,
  outColor,
  warningTextColor,
}: {
  ring: RingReading;
  outColor: string;
  warningTextColor: string;
}) {
  if (ring.value === null) return <Text style={styles.valueMuted}>?</Text>;
  let toneStyle: { color: string } | null = null;
  if (ring.exhausted) toneStyle = { color: outColor };
  else if (ring.value <= RING_LOW_THRESHOLD) toneStyle = { color: warningTextColor };
  // Red only when nothing can run; warm amber when low. A smaller percent sign keeps three
  // characters clear of the ring at 1x.
  return (
    <Text style={[styles.value, toneStyle]}>
      {ring.value}
      {ring.value === 100 ? null : <Text style={styles.percent}>%</Text>}
    </Text>
  );
}

function Ring({
  ring,
  stale,
  size,
  fill,
  warning,
  warningText,
  track,
  out,
}: {
  ring: RingReading;
  stale: boolean;
  size: number;
  fill: string;
  warning: string;
  warningText: string;
  track: string;
  out: string;
}) {
  const colors = useMemo(
    () => ({ fill, warning, warningText, track, out }),
    [fill, warning, warningText, track, out],
  );
  const geometry = useMemo(() => ringGeometry(size), [size]);
  const boxStyle = useMemo(() => ({ width: size, height: size }), [size]);
  return (
    <View
      style={[styles.ring, boxStyle, stale ? styles.stale : null]}
      testID="preset-remaining-ring"
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
    >
      <View style={[styles.svg, boxStyle]}>
        <Svg width={size} height={size} viewBox={`0 0 ${size} ${size}`}>
          <Shapes ring={ring} geometry={geometry} colors={colors} />
        </Svg>
      </View>
      <Middle ring={ring} outColor={out} warningTextColor={warningText} />
    </View>
  );
}

const ThemedRing = withUnistyles(Ring);
function palette(theme: Theme) {
  return {
    fill: theme.colors.statusDotRunning,
    warning: theme.colors.statusDotWarning,
    warningText: theme.colors.statusWarning,
    track: theme.colors.foregroundExtraMuted,
    out: theme.colors.statusDotDanger,
  };
}

/** The ring alone, for a caller that explains the reading itself beside it. */
export function RemainingRingGlyph({
  ring,
  stale = false,
  size = DEFAULT_SIZE,
}: {
  ring: RingReading;
  stale?: boolean;
  size?: number;
}) {
  return <ThemedRing ring={ring} stale={stale} size={size} uniProps={palette} />;
}

/**
 * The ring's detail: opened by hovering on a computer, or by a held press on a touch screen. The
 * held press is offered on touch screens only: React Native Web would turn a slow mouse click into
 * a held press and cancel the menu. The detail closes when the ring hides, so it never reopens by
 * itself when the ring comes back.
 */
export function useRingDetail(input: {
  showRing: boolean;
  waiting: boolean;
  showWarning: boolean;
  touch: boolean;
}) {
  const visible = input.showRing && !input.waiting && !input.showWarning;
  const [open, setOpen] = useState(false);
  const show = useCallback(() => setOpen(true), []);
  useEffect(() => {
    if (!visible) setOpen(false);
  }, [visible]);
  return { open: visible && open, setOpen, hold: visible && input.touch ? show : undefined };
}

/**
 * What the thread can still use. With a model that has its own limit (Claude's per-model weekly
 * limits), the account's limit is the thick left half and the model's the thin right half. The
 * number is the lower of the two, the account's once only the model is used up, and zero once the
 * account is used up. Hovering, or holding a press on a phone, shows both and when each is back.
 */
export function RemainingRing({
  ring,
  stale,
  status = null,
  size = DEFAULT_SIZE,
  detailOpen,
  onDetailOpenChange,
}: {
  ring: RingReading;
  stale: boolean;
  /** Why the reading may not be current, such as "Last known usage"; the detail says so. */
  status?: string | null;
  /** Outer diameter in CSS pixels. Defaults to 26. */
  size?: number;
  /** A held press on the control opens the detail on a touch screen, where there is no hover. */
  detailOpen?: boolean;
  onDetailOpenChange?: (open: boolean) => void;
}) {
  const detail = ringDetail(ring, status);
  const themed = <ThemedRing ring={ring} stale={stale} size={size} uniProps={palette} />;
  if (detail.length === 0) return themed;
  return (
    <Tooltip
      delayDuration={0}
      enabledOnDesktop
      enabledOnMobile
      open={detailOpen}
      onOpenChange={onDetailOpenChange}
    >
      <TooltipTrigger asChild passive>
        <View testID="preset-remaining-ring-hover">{themed}</View>
      </TooltipTrigger>
      <TooltipContent side="top" align="start" offset={8} testID="preset-remaining-ring-legend">
        {detail.map((line) => (
          <Text key={line} style={styles.legend}>
            {line}
          </Text>
        ))}
      </TooltipContent>
    </Tooltip>
  );
}

const styles = StyleSheet.create((theme) => ({
  ring: {
    alignItems: "center",
    justifyContent: "center",
    flexShrink: 0,
  },
  stale: { opacity: 0.5 },
  svg: { position: "absolute", top: 0, left: 0, pointerEvents: "none" },
  value: {
    color: theme.colors.foreground,
    fontSize: 8,
    fontWeight: "600",
    fontVariant: ["tabular-nums"],
  },
  valueMuted: {
    color: theme.colors.foregroundMuted,
    fontSize: 8,
    fontWeight: "600",
    fontVariant: ["tabular-nums"],
  },
  percent: { fontSize: 5.5, fontWeight: "500" },
  legend: {
    color: theme.colors.foreground,
    fontSize: theme.fontSize.sm,
    lineHeight: theme.fontSize.sm * 1.4,
  },
}));
