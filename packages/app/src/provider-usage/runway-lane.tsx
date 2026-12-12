import { memo, useCallback, useId, useMemo, useState } from "react";
import { Text, View, type LayoutChangeEvent } from "react-native";
import Svg, { Circle, ClipPath, Defs, G, Line, Path, Rect } from "react-native-svg";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import { isWeb } from "@/constants/platform";
import type { Theme } from "@/styles/theme";
import {
  layoutLaneLabels,
  type DayTick,
  type LaneLabel,
  type LaneLabelBox,
  type Runway,
  type RunwaySegment,
  type RunwayState,
} from "./runway";

export const LANE_HEIGHT = 24;
export const MINI_LANE_HEIGHT = 15;
/** Room above the lane for a reset pin's head, and below it for the tick that meets its label. */
const PIN_HEAD = 2;
const LEADER = 4;
const CORNER = 3;
const HATCH_STEP = 5;

interface LaneColors {
  ok: string;
  low: string;
  bad: string;
  mark: string;
  /** The surface behind the lane, for cuts through its fills. */
  cut: string;
  faint: string;
}

// Running low uses the status dot's amber, not the status text's: a filled stretch is solid
// colour with no label, and the text amber is close to the neutral fill in warm themes.
const palette = (theme: Theme): { colors: LaneColors } => ({
  colors: {
    ok: theme.colors.foregroundMuted,
    low: theme.colors.statusDotWarning,
    bad: theme.colors.destructive,
    mark: theme.colors.foreground,
    cut: theme.colors.surfaceSidebar,
    faint: theme.colors.foregroundExtraMuted,
  },
});

const hiddenProps = isWeb
  ? { "aria-hidden": true as const }
  : {
      accessibilityElementsHidden: true,
      importantForAccessibility: "no-hide-descendants" as const,
    };

const decorativeSvgProps = isWeb
  ? { "aria-hidden": true as const }
  : {
      accessibilityElementsHidden: true,
      importantForAccessibility: "no-hide-descendants" as const,
    };

type Drawn = "capacity" | "low" | "critical";

function isDrawn(state: RunwayState): state is Drawn {
  return state === "capacity" || state === "low" || state === "critical";
}

/** Consecutive stretches drawn the same way, so each is one shape without seams. */
function laneRuns(segments: readonly RunwaySegment[]): RunwaySegment[][] {
  const runs: RunwaySegment[][] = [];
  for (const segment of segments) {
    const run = runs[runs.length - 1];
    const first = run?.[0];
    if (run && first && first.state === segment.state && first.fresh === segment.fresh) {
      run.push(segment);
    } else runs.push([segment]);
  }
  return runs;
}

interface HatchLine {
  /** The stroke's origin on the shared grid: unique, where a clipped start is not. */
  key: number;
  x1: number;
  y1: number;
  x2: number;
  y2: number;
}

/** Diagonal strokes across [x0, x1], on one grid so neighbouring stretches line up. */
function hatchLines(
  x0: number,
  x1: number,
  height: number,
  step: number,
  rising: boolean,
): HatchLine[] {
  const lines: HatchLine[] = [];
  for (let x = Math.floor((x0 - height) / step) * step; x < x1; x += step) {
    const from = Math.max(0, x0 - x);
    const to = Math.min(height, x1 - x);
    if (to <= from) continue;
    lines.push({
      key: x,
      x1: x + from,
      y1: rising ? height - from : from,
      x2: x + to,
      y2: rising ? height - to : to,
    });
  }
  return lines;
}

function LaneArt({
  runway,
  width,
  height,
  ticks,
  mini = false,
  colors,
  testID,
}: {
  runway: Runway;
  width: number;
  height: number;
  ticks?: readonly DayTick[];
  mini?: boolean;
  colors?: LaneColors;
  testID?: string;
}) {
  const clipId = `lane${useId().replace(/[^a-zA-Z0-9]/g, "")}`;
  // The theme mapping supplies the colours; a host without it has nothing to draw with.
  if (!colors) return null;
  const head = mini ? 0 : PIN_HEAD;
  const leader = mini ? 0 : LEADER;
  const meterWidth = mini ? 2 : 3;
  const lineWidth = mini ? 1.15 : 1.4;
  const step = mini ? 3.4 : HATCH_STEP;
  const x = (fraction: number) => Math.max(0, Math.min(1, fraction)) * width;
  // A sliver stays visible however little is left.
  const y = (level: number) => Math.min(1 + (1 - level / 100) * (height - 1), height - 2);
  const tone = (state: Drawn) => {
    if (state === "critical") return colors.bad;
    return state === "low" ? colors.low : colors.ok;
  };
  const first = runway.segments[0];
  const id = (suffix: string) => (testID ? `${testID}-${suffix}` : undefined);

  const shapes = laneRuns(runway.segments).map((run) => {
    const { state, fresh } = run[0]!;
    const x0 = x(run[0]!.start);
    const x1 = x(run[run.length - 1]!.end);
    const key = `${state}-${run[0]!.start}`;
    if (isDrawn(state) && fresh) {
      return (
        <G key={key} testID={id("fresh")}>
          <Rect x={x0} y={0} width={x1 - x0} height={height} fill={colors.ok} fillOpacity={0.2} />
          <Line x1={x0} y1={1} x2={x1} y2={1} stroke={colors.ok} strokeOpacity={0.6} />
        </G>
      );
    }
    if (isDrawn(state)) {
      const top = run
        .flatMap((segment) => [
          [x(segment.start), y(segment.from)],
          [x(segment.end), y(segment.to)],
        ])
        .map(([px, py], index) => `${index === 0 ? "M" : "L"}${px},${py}`)
        .join(" ");
      return (
        <G key={key} testID={id(state)}>
          <Path
            d={`${top} L${x1},${height} L${x0},${height} Z`}
            fill={tone(state)}
            fillOpacity={state === "capacity" ? 0.46 : 0.42}
          />
          <Path
            d={top}
            stroke={tone(state)}
            strokeWidth={lineWidth}
            strokeLinejoin="round"
            fill="none"
          />
        </G>
      );
    }
    if (state === "out") {
      // An outage happening now is louder than one the pace only projects.
      const live = run[0]!.start === 0;
      return (
        <G key={key} testID={id("out")}>
          <Rect
            x={x0}
            y={0}
            width={x1 - x0}
            height={height}
            fill={colors.bad}
            fillOpacity={live ? 0.12 : 0.06}
          />
          {hatchLines(x0, x1, height, step, true).map((line) => (
            <Line
              key={line.key}
              x1={line.x1}
              y1={line.y1}
              x2={line.x2}
              y2={line.y2}
              stroke={colors.bad}
              strokeOpacity={live ? 0.5 : 0.32}
              strokeWidth={mini ? 0.95 : 1.2}
            />
          ))}
          <Rect x={x0} y={height - 2} width={x1 - x0} height={2} fill={colors.bad} />
        </G>
      );
    }
    if (state === "credits") {
      const rows: number[] = [];
      for (let row = 2; row < height - 2; row += 4) rows.push(row);
      return (
        <G key={key} testID={id("credits")}>
          {rows.map((row) => (
            <Line
              key={row}
              x1={x0 + 1}
              y1={row}
              x2={x1}
              y2={row}
              stroke={colors.ok}
              strokeOpacity={0.6}
              strokeWidth={1.5}
              strokeDasharray="1.5 2.5"
            />
          ))}
          <Line
            x1={x0}
            y1={height - 1}
            x2={x1}
            y2={height - 1}
            stroke={colors.ok}
            strokeWidth={1.6}
            strokeDasharray="3 2.5"
          />
        </G>
      );
    }
    return (
      <G key={key} testID={id("unknown")}>
        {hatchLines(x0, x1, height, step, false).map((line) => (
          <Line
            key={line.key}
            x1={line.x1}
            y1={line.y1}
            x2={line.x2}
            y2={line.y2}
            stroke={colors.faint}
            strokeOpacity={0.45}
            strokeWidth={mini ? 0.8 : 1}
          />
        ))}
      </G>
    );
  });

  let meter = null;
  if (first && isDrawn(first.state)) {
    const top = Math.min(y(first.from), height - 3);
    meter = (
      <Rect x={0} y={top} width={meterWidth} height={height - top} fill={tone(first.state)} />
    );
  } else if (first?.state === "out") {
    meter = <Rect x={0} y={0} width={meterWidth} height={height} fill={colors.bad} />;
  }

  const marks = runway.events.map((event) => {
    const at = Math.max(0.5, Math.min(width - 0.5, x(event.at)));
    if (event.kind === "reset") {
      return (
        <G key={`reset-${event.at}`} testID={id("reset")}>
          <Rect
            x={at - 0.5}
            y={-head}
            width={1}
            height={height + head + leader}
            fill={colors.mark}
          />
          {mini ? null : (
            <Path d={`M${at - 3},${-head} L${at + 3},${-head} L${at},2.2 Z`} fill={colors.mark} />
          )}
        </G>
      );
    }
    const color = event.after === "credits" ? colors.ok : colors.bad;
    return (
      <G key={`out-${event.at}`} testID={id("runs-out")}>
        {mini ? null : <Rect x={at - 0.5} y={height} width={1} height={leader} fill={color} />}
        <Circle
          cx={mini ? Math.max(2, at) : at}
          cy={height - 1}
          r={mini ? 1.9 : 2.6}
          fill={color}
          stroke={colors.cut}
          strokeWidth={mini ? 0.7 : 1}
        />
      </G>
    );
  });

  const total = height + head + leader;
  return (
    <Svg
      width={width}
      height={total}
      viewBox={`0 ${-head} ${width} ${total}`}
      {...decorativeSvgProps}
    >
      <Defs>
        <ClipPath id={clipId}>
          <Rect x={0} y={0} width={width} height={height} rx={mini ? 2 : CORNER} />
        </ClipPath>
      </Defs>
      <G clipPath={`url(#${clipId})`}>
        <Rect x={0} y={0} width={width} height={height} fill={colors.ok} fillOpacity={0.1} />
        {shapes}
        {mini
          ? null
          : ticks?.map((tick) => (
              <Rect
                key={tick.at}
                x={x(tick.at) - 0.5}
                y={0}
                width={1}
                height={height}
                fill={colors.cut}
                fillOpacity={0.3}
              />
            ))}
        {meter}
      </G>
      {marks}
    </Svg>
  );
}

const ThemedLaneArt = withUnistyles(LaneArt, palette);

/**
 * The next week on one account. Now is the left edge and height is what is left: the line falls
 * at the account's pace, hatching marks a stretch with nothing available, a pin marks each reset
 * that changes what can be used, and what follows a reset is a lighter, unused allowance.
 */
export const RunwayLane = memo(function RunwayLane({
  runway,
  ticks,
  label,
  testID,
}: {
  runway: Runway;
  ticks: readonly DayTick[];
  label: string;
  testID?: string;
}) {
  const [width, setWidth] = useState(0);
  const measure = useCallback((event: LayoutChangeEvent) => {
    setWidth(Math.round(event.nativeEvent.layout.width));
  }, []);
  return (
    <View
      style={styles.lane}
      onLayout={measure}
      accessibilityRole="image"
      accessibilityLabel={label}
      testID={testID}
    >
      {width > 0 ? (
        <ThemedLaneArt
          runway={runway}
          width={width}
          height={LANE_HEIGHT}
          ticks={ticks}
          testID={testID}
        />
      ) : null}
    </View>
  );
});

/** A lane at footer size: the same marks, without day cuts, pin heads or label ticks. */
export const MiniLane = memo(function MiniLane({
  runway,
  width,
}: {
  runway: Runway;
  width: number;
}) {
  return <ThemedLaneArt runway={runway} width={width} height={MINI_LANE_HEIGHT} mini />;
});

// Non-breaking spaces, so the copy measured on its own keeps the spaces it has between labels.
const SEPARATOR = "\u00a0·\u00a0";
const LABEL_LINE = 14;

interface PlacedLabel {
  key: string;
  left: number;
  line: number;
  items: number[];
}

/**
 * Turns label boxes into what is drawn. Marks that share a label too wide for the lane take a
 * line each, under their own mark, so no label is cut off.
 */
function placedLabels(
  boxes: readonly LaneLabelBox[],
  items: readonly { x: number; width: number }[],
  laneWidth: number,
): PlacedLabel[] {
  return boxes.flatMap((box): PlacedLabel[] => {
    if (box.items.length === 1 || box.width <= laneWidth) {
      return [{ key: box.items.join("-"), left: box.left, line: 0, items: box.items }];
    }
    return box.items.map((item, line) => ({
      key: String(item),
      left: layoutLaneLabels([items[item]!], laneWidth)[0]!.left,
      line,
      items: [item],
    }));
  });
}

/**
 * The words under a lane, each beneath the mark it names. Text is measured before it is
 * placed, so the row stays empty for the frame that takes. The measured copies stay mounted,
 * unseen, so a font that loads late is measured again and the labels move to fit it.
 */
export function LaneLabels({ labels, testID }: { labels: readonly LaneLabel[]; testID?: string }) {
  const [width, setWidth] = useState(0);
  const [measured, setMeasured] = useState<Record<string, number>>({});
  const measureRow = useCallback((event: LayoutChangeEvent) => {
    setWidth(Math.round(event.nativeEvent.layout.width));
  }, []);
  const record = useCallback((text: string, event: LayoutChangeEvent) => {
    // Layout widths arrive rounded, so a label a fraction wider than reported would truncate.
    const value = Math.ceil(event.nativeEvent.layout.width) + 1;
    setMeasured((current) => (current[text] === value ? current : { ...current, [text]: value }));
  }, []);
  const texts = useMemo(
    () => labels.map((label) => label.parts.map((part) => part.text).join("")),
    [labels],
  );
  const needed = useMemo(() => [...new Set([...texts, SEPARATOR])], [texts]);
  const ready = width > 0 && needed.every((text) => measured[text] !== undefined);
  const placed = useMemo(() => {
    if (!ready) return [];
    const items = labels.map((label, index) => ({
      x: label.at * width,
      width: measured[texts[index]!]!,
    }));
    const boxes = layoutLaneLabels(items, width, { separator: measured[SEPARATOR]! });
    return placedLabels(boxes, items, width);
  }, [ready, labels, texts, measured, width]);
  const lines = placed.reduce((most, label) => Math.max(most, label.line + 1), 1);
  return (
    <View
      style={[styles.labels, { height: lines * LABEL_LINE }]}
      onLayout={measureRow}
      testID={testID}
    >
      <View style={styles.measuring} pointerEvents="none" {...hiddenProps}>
        {needed.map((text) => (
          <MeasuredText key={text} text={text} onMeasure={record} />
        ))}
      </View>
      {placed.map((label) => (
        <Text
          key={label.key}
          style={[
            styles.label,
            { left: label.left, top: label.line * LABEL_LINE, maxWidth: width - label.left },
          ]}
          numberOfLines={1}
          testID={testID ? `${testID}-label` : undefined}
        >
          {label.items.map((item, position) => (
            <Text key={item}>
              {position > 0 ? <Text style={styles.labelMuted}>{SEPARATOR}</Text> : null}
              {labels[item]!.parts.map((part) => (
                <Text
                  key={part.text}
                  style={[
                    part.tone === "danger" && styles.labelDanger,
                    part.tone === "muted" && styles.labelMuted,
                  ]}
                >
                  {part.text}
                </Text>
              ))}
            </Text>
          ))}
        </Text>
      ))}
    </View>
  );
}

function MeasuredText({
  text,
  onMeasure,
}: {
  text: string;
  onMeasure: (text: string, event: LayoutChangeEvent) => void;
}) {
  const measure = useCallback(
    (event: LayoutChangeEvent) => onMeasure(text, event),
    [onMeasure, text],
  );
  return (
    <Text style={styles.label} numberOfLines={1} onLayout={measure}>
      {text}
    </Text>
  );
}

/** Estimated half-width of a day name at the axis size; a label only needs to clear its cell. */
const DAY_HALF_WIDTH = 9;
const NOW_WIDTH = 22;
const DAY_LABEL_WIDTH = 32;

/**
 * The shared day axis above every lane: "Now", then each local midnight. A day's name sits
 * mid-day and slides within its own day to clear "Now" and the right edge, so the first day
 * keeps its name in the evening.
 */
export function DayAxis({ ticks }: { ticks: readonly DayTick[] }) {
  const [width, setWidth] = useState(0);
  const measure = useCallback((event: LayoutChangeEvent) => {
    setWidth(Math.round(event.nativeEvent.layout.width));
  }, []);
  const names = useMemo(() => {
    if (width <= 0) return [];
    return ticks.flatMap((tick, index) => {
      const start = tick.at * width;
      const end = Math.min(1, ticks[index + 1]?.at ?? 1) * width;
      const lowest = Math.max(start + DAY_HALF_WIDTH + 2, NOW_WIDTH + 4 + DAY_HALF_WIDTH);
      const highest = end - DAY_HALF_WIDTH - 2;
      if (highest < lowest) return [];
      const centre = Math.max(lowest, Math.min(highest, tick.center * width));
      return [{ key: tick.at, label: tick.label, left: centre - DAY_LABEL_WIDTH / 2 }];
    });
  }, [ticks, width]);
  return (
    <View
      style={styles.axis}
      onLayout={measure}
      accessibilityElementsHidden
      importantForAccessibility="no"
    >
      <Text style={[styles.axisText, styles.now]}>Now</Text>
      {ticks.map((tick) => (
        <View key={tick.at} style={[styles.tick, { left: `${tick.at * 100}%` }]} />
      ))}
      {names.map((name) => (
        <Text
          key={name.key}
          style={[styles.axisText, styles.dayLabel, { left: name.left }]}
          numberOfLines={1}
        >
          {name.label}
        </Text>
      ))}
    </View>
  );
}

export type LaneSample =
  | "capacity"
  | "low"
  | "critical"
  | "out"
  | "credits"
  | "fresh"
  | "unknown"
  | "reset"
  | "runsOut";

function flatLane(state: RunwayState, percent: number, fresh = false): Runway {
  return {
    segments: [{ state, start: 0, end: 1, from: percent, to: percent, fresh }],
    events: [],
    state,
    returnsAt: null,
    laterReset: null,
  };
}

const SAMPLES: Record<LaneSample, Runway> = {
  capacity: flatLane("capacity", 70),
  low: flatLane("low", 24),
  critical: flatLane("critical", 8),
  out: flatLane("out", 0),
  credits: flatLane("credits", 0),
  fresh: flatLane("capacity", 100, true),
  unknown: flatLane("unknown", 0),
  reset: {
    ...flatLane("capacity", 45),
    segments: [
      { state: "capacity", start: 0, end: 0.5, from: 45, to: 45, fresh: false },
      { state: "capacity", start: 0.5, end: 1, from: 100, to: 100, fresh: true },
    ],
    events: [
      { kind: "reset", at: 0.5, time: "", window: null, before: "capacity", after: "capacity" },
    ],
  },
  runsOut: {
    ...flatLane("capacity", 60),
    segments: [
      { state: "capacity", start: 0, end: 0.25, from: 60, to: 30, fresh: false },
      { state: "low", start: 0.25, end: 0.42, from: 30, to: 10, fresh: false },
      { state: "critical", start: 0.42, end: 0.5, from: 10, to: 0, fresh: false },
      { state: "out", start: 0.5, end: 1, from: 0, to: 0, fresh: false },
    ],
    events: [
      { kind: "runsOut", at: 0.5, time: "", window: null, before: "critical", after: "out" },
    ],
  },
};

const SWATCH_WIDTH = 34;

/** A small sample of one lane style, for the key. */
export function LaneSwatch({ sample }: { sample: LaneSample }) {
  return (
    <View style={styles.swatch}>
      <ThemedLaneArt runway={SAMPLES[sample]} width={SWATCH_WIDTH} height={MINI_LANE_HEIGHT} mini />
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  lane: { height: LANE_HEIGHT + PIN_HEAD + LEADER },
  labels: { height: LABEL_LINE, marginTop: 1 },
  label: {
    position: "absolute",
    top: 0,
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm - 1,
    lineHeight: LABEL_LINE,
    fontVariant: ["tabular-nums"],
  },
  // Spans the row, so a measured label is bounded by the lane like a placed one.
  measuring: { position: "absolute", top: 0, left: 0, right: 0, height: LABEL_LINE, opacity: 0 },
  labelDanger: { color: theme.colors.destructive },
  labelMuted: { color: theme.colors.foregroundExtraMuted },
  axis: { height: 16, marginBottom: 1 },
  axisText: {
    color: theme.colors.foregroundExtraMuted,
    fontSize: 10,
    lineHeight: 12,
    textAlign: "center",
    fontVariant: ["tabular-nums"],
  },
  now: { position: "absolute", left: 0, top: 0, textAlign: "left" },
  dayLabel: { position: "absolute", top: 0, width: DAY_LABEL_WIDTH },
  tick: {
    position: "absolute",
    bottom: 0,
    width: 1,
    height: 3,
    backgroundColor: theme.colors.divider,
  },
  swatch: { width: SWATCH_WIDTH, height: MINI_LANE_HEIGHT },
}));
