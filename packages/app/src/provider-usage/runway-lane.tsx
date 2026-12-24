import { memo, useCallback, useId, useMemo, useState } from "react";
import { Text, View, type LayoutChangeEvent } from "react-native";
import Svg, { Circle, ClipPath, Defs, G, Line, Path, Rect } from "react-native-svg";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import { isWeb } from "@/constants/platform";
import type { BurstNotch } from "./multi-limit";
import type { Theme } from "@/styles/theme";
import type {
  DayTick,
  ModelLimitLane,
  Runway,
  RunwayPastPoint,
  RunwaySegment,
  RunwayState,
} from "./runway";

export const LANE_HEIGHT = 18;
/** A row is this tall, with the lane centred in it, so one row's now line meets the next row's. */
export const LANE_ROW_HEIGHT = 30;
/** A row whose trailing text takes two lines, and the lane that fills more of it. */
export const TALL_LANE_ROW_HEIGHT = 44;
const TALL_LANE_HEIGHT = 26;
export const MINI_LANE_HEIGHT = 15;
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

const decorativeSvgProps = isWeb
  ? { "aria-hidden": true as const }
  : {
      accessibilityElementsHidden: true,
      importantForAccessibility: "no-hide-descendants" as const,
    };

type Drawn = "capacity" | "low" | "critical";

const FULL_RANGE: readonly [number, number] = [0, 100];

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

/**
 * What was recorded behind now, in the neutral tone at a lighter fill than the projection.
 * Nothing is drawn on a lane that starts at now, or before two readings give it a line.
 */
function pastArea({
  points,
  origin,
  x,
  y,
  height,
  color,
  lineWidth,
  testID,
}: {
  points: readonly RunwayPastPoint[] | undefined;
  origin: number;
  x: (fraction: number) => number;
  y: (level: number) => number;
  height: number;
  color: string;
  lineWidth: number;
  testID?: string;
}) {
  if (origin <= 0 || !points || points.length < 2) return null;
  // A stretch with no reading is left empty, not bridged: each run of joined readings is a shape.
  const runs: RunwayPastPoint[][] = [];
  for (const point of points) {
    const run = runs[runs.length - 1];
    if (run && !point.gap) run.push(point);
    else runs.push([point]);
  }
  return (
    <G testID={testID}>
      {runs.map((run) => {
        const from = x(run[0]!.at);
        if (run.length < 2) {
          // One reading with nothing either side of it: a dot where it was taken.
          return (
            <Circle key={run[0]!.at} cx={from} cy={y(run[0]!.level)} r={lineWidth} fill={color} />
          );
        }
        const line = run
          .map((point, index) => `${index === 0 ? "M" : "L"}${x(point.at)},${y(point.level)}`)
          .join(" ");
        const to = x(run[run.length - 1]!.at);
        return (
          <G key={run[0]!.at}>
            <Path
              d={`${line} L${to},${height} L${from},${height} Z`}
              fill={color}
              fillOpacity={0.26}
            />
            <Path
              d={line}
              stroke={color}
              strokeWidth={lineWidth}
              strokeLinejoin="round"
              fill="none"
            />
          </G>
        );
      })}
    </G>
  );
}

/**
 * With now at the left edge there is no pin to mark it, so a bar there carries the reading:
 * as tall as what is left, or the whole lane in red when nothing is.
 */
function edgeMeter({
  first,
  top,
  width,
  height,
  colors,
}: {
  first: RunwaySegment | undefined;
  top: (level: number) => number;
  width: number;
  height: number;
  colors: LaneColors;
}) {
  if (first && isDrawn(first.state)) {
    const from = Math.min(top(first.from), height - 3);
    const fill = first.state === "capacity" ? colors.ok : colors.low;
    return <Rect x={0} y={from} width={width} height={height - from} fill={fill} />;
  }
  if (first?.state === "out") {
    return <Rect x={0} y={0} width={width} height={height} fill={colors.bad} />;
  }
  return null;
}

/**
 * Where a level sits in the lane. A sliver stays visible however little is left, and a level
 * outside a zoomed lane's band sits at its edge.
 */
function levelScale(range: readonly [number, number], height: number) {
  const [floor, ceiling] = range;
  const span = Math.max(1, ceiling - floor);
  return (level: number) => {
    const share = Math.max(0, Math.min(1, (level - floor) / span));
    return Math.min(1 + (1 - share) * (height - 1), height - 2);
  };
}

/** A floor that is not zero is broken, as a cut axis is. */
function zoomFloor({
  range,
  width,
  height,
  color,
  testID,
}: {
  range: readonly [number, number];
  width: number;
  height: number;
  color: string;
  testID?: string;
}) {
  if (range[0] <= 0) return null;
  return (
    <Line
      x1={0}
      y1={height - 0.5}
      x2={width}
      y2={height - 0.5}
      stroke={color}
      strokeOpacity={0.7}
      strokeWidth={1}
      strokeDasharray="2 3"
      testID={testID}
    />
  );
}

/** Hatching over the stretch behind now when nothing was recorded there. */
function unknownPast({
  to,
  height,
  step,
  color,
  testID,
}: {
  to: number;
  height: number;
  step: number;
  color: string;
  testID?: string;
}) {
  if (to <= 0) return null;
  return (
    <G testID={testID}>
      {hatchLines(0, to, height, step, false).map((line) => (
        <Line
          key={line.key}
          x1={line.x1}
          y1={line.y1}
          x2={line.x2}
          y2={line.y2}
          stroke={color}
          strokeOpacity={0.45}
          strokeWidth={1}
        />
      ))}
    </G>
  );
}

/** The room above and below a row's lane; a mini lane has none. */
function laneMargin(mini: boolean, rowHeight: number | undefined, height: number): number {
  return mini ? 0 : ((rowHeight ?? LANE_ROW_HEIGHT) - height) / 2;
}

function LaneArt({
  runway,
  past,
  origin = 0,
  width,
  height,
  ticks,
  mini = false,
  colors,
  testID,
  models,
  burstNotch,
  range = FULL_RANGE,
  pastUnknown = false,
  rowHeight,
}: {
  runway: Runway;
  /** Recorded levels behind now; drawn only on a lane whose now is not its left edge. */
  past?: readonly RunwayPastPoint[];
  /**
   * Percent left at the lane's floor and ceiling. Anything but 0 to 100 is a zoomed lane: its
   * floor is dashed to say it is not zero, and the row's number stays the true amount.
   */
  range?: readonly [number, number];
  /** Nothing was recorded behind now: that half is hatched as not known. */
  pastUnknown?: boolean;
  /** Where now sits, as a fraction of the lane: 0 is the left edge. */
  origin?: number;
  width: number;
  height: number;
  /** Day starts as fractions of the lane, not of the runway. */
  ticks?: readonly DayTick[];
  mini?: boolean;
  colors?: LaneColors;
  testID?: string;
  /** Lanes of models the account limits on their own, drawn as thin dashed lines inside it. */
  models?: readonly Pick<ModelLimitLane, "family" | "runway">[];
  /** Optional short-window burst dip (e.g. 5h) shown at the left edge when tighter than weekly. */
  burstNotch?: BurstNotch | null;
  /** The height of the row the lane sits in, which the now line and the day lines fill. */
  rowHeight?: number;
}) {
  const clipId = `lane${useId().replace(/[^a-zA-Z0-9]/g, "")}`;
  // The theme mapping supplies the colours; a host without it has nothing to draw with.
  if (!colors) return null;
  // A row's lane has room above and below it, which only the now line and the day lines cross.
  const margin = laneMargin(mini, rowHeight, height);
  const meterWidth = mini ? 2 : 3;
  const lineWidth = mini ? 1.15 : 1.4;
  const step = mini ? 3.4 : HATCH_STEP;
  // Runway fractions count from now. Past the lane's right edge they are left to the clip, so
  // a slope keeps its angle instead of bending at the edge.
  const x = (fraction: number) => Math.max(0, origin + fraction) * width;
  const edge = (fraction: number) => Math.min(width, x(fraction));
  const reach = 1 - origin;
  const nowAt = origin * width;
  // A sliver stays visible however little is left.
  const y = levelScale(range, height);
  // Low and nearly out share the warning amber at their true height; red is kept for out.
  const tone = (state: Drawn) => (state === "capacity" ? colors.ok : colors.low);
  const first = runway.segments[0];
  const id = (suffix: string) => (testID ? `${testID}-${suffix}` : undefined);

  const visible = laneRuns(runway.segments).filter((run) => run[0]!.start < reach);
  const shapes = visible.map((run) => {
    const { state, fresh } = run[0]!;
    const x0 = x(run[0]!.start);
    const x1 =
      isDrawn(state) && !fresh ? x(run[run.length - 1]!.end) : edge(run[run.length - 1]!.end);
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
      // A stretch with nothing left is a solid red bar along the floor, nothing above it. An outage
      // happening now is drawn at full strength with a minimum visible floor span so brief session
      // lockouts stay legible without a tall left-edge bar; projected outages are lighter.
      const live = run[0]!.start === 0;
      const liveHeight = mini ? 2.5 : 3;
      const minLiveWidth = mini ? 4 : 6;
      const barHeight = live ? liveHeight : 2;
      const barWidth = live ? Math.min(width - x0, Math.max(x1 - x0, minLiveWidth)) : x1 - x0;
      return (
        <G key={key} testID={id("out")}>
          <Rect
            x={x0}
            y={height - barHeight}
            width={barWidth}
            height={barHeight}
            fill={colors.bad}
            fillOpacity={live ? 1 : 0.55}
          />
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

  const meter = origin > 0 ? null : edgeMeter({ first, top: y, width: meterWidth, height, colors });

  const history = pastArea({
    points: past,
    origin,
    x,
    y,
    height,
    color: colors.ok,
    lineWidth,
    testID: id("past"),
  });
  // Now is one line down every row, at the same place on each, so the rows read as one chart.
  const nowLine =
    origin > 0 ? (
      <Rect
        x={nowAt - 0.5}
        y={-margin}
        width={1}
        height={height + 2 * margin}
        fill={colors.mark}
        testID={id("now")}
      />
    ) : null;

  // A reset's line stays inside its own lane, and its pin tells it from the line for now.
  const marks = runway.events
    .filter((event) => event.at <= reach)
    .map((event) => {
      const at = Math.max(0.5, Math.min(width - 0.5, x(event.at)));
      if (event.kind === "reset") {
        return (
          <G key={`reset-${event.at}`} testID={id("reset")}>
            <Rect x={at - 0.5} y={0} width={1} height={height} fill={colors.mark} />
            {mini ? null : (
              <Path d={`M${at - 3},-3 L${at + 3},-3 L${at},2.2 Z`} fill={colors.mark} />
            )}
          </G>
        );
      }
      // A projected run-out is a warning about what is coming, so its mark is amber, not red.
      const color = event.after === "credits" ? colors.ok : colors.low;
      return (
        <Circle
          key={`out-${event.at}`}
          testID={id("runs-out")}
          cx={mini ? Math.max(2, at) : at}
          cy={height - 1}
          r={mini ? 1.9 : 2.6}
          fill={color}
          stroke={colors.cut}
          strokeWidth={mini ? 0.7 : 1}
        />
      );
    });

  const total = height + 2 * margin;
  return (
    <Svg
      width={width}
      height={total}
      viewBox={`0 ${-margin} ${width} ${total}`}
      {...decorativeSvgProps}
    >
      <Defs>
        <ClipPath id={clipId}>
          <Rect x={0} y={0} width={width} height={height} rx={mini ? 2 : 0} />
        </ClipPath>
      </Defs>
      {/* Day lines run the row's height, so they join from row to row like the now line. */}
      {mini
        ? null
        : ticks
            ?.filter((tick) => tick.at > 0)
            .map((tick) => (
              <Rect
                key={tick.at}
                x={tick.at * width - 0.5}
                y={-margin}
                width={1}
                height={total}
                fill={colors.ok}
                fillOpacity={tick.minor ? 0.045 : 0.09}
              />
            ))}
      <G clipPath={`url(#${clipId})`}>
        {mini ? (
          <Rect x={0} y={0} width={width} height={height} fill={colors.ok} fillOpacity={0.1} />
        ) : (
          // A row's lane has no box, only a floor.
          <Rect x={0} y={height - 0.5} width={width} height={0.5} fill={colors.ok} opacity={0.3} />
        )}
        {zoomFloor({ range, width, height, color: colors.ok, testID: id("zoomed") })}
        {pastUnknown
          ? unknownPast({ to: nowAt, height, step, color: colors.faint, testID: id("no-recent") })
          : null}
        {history}
        {shapes}
        {models?.map((model) => (
          <G key={model.family} testID={id("model")}>
            {modelLine(model.runway, { x, y, height, mini, colors })}
          </G>
        ))}
        {!mini && burstNotch
          ? burstNotchArt(burstNotch, { x, y, height, width, colors, id })
          : null}
        {meter}
      </G>
      {marks}
      {nowLine}
    </Svg>
  );
}

/**
 * One model's own level across the week as a thin dashed line: grey while it has room, amber
 * when low or nearly out, and along the floor in red where the model is out. The account's lane
 * around it stays the reading.
 */
function modelLine(
  model: Runway,
  {
    x,
    y,
    height,
    mini,
    colors,
  }: {
    x: (fraction: number) => number;
    y: (level: number) => number;
    height: number;
    mini: boolean;
    colors: LaneColors;
  },
) {
  const dash = mini ? "2 1.5" : "3 2.5";
  const strokeWidth = mini ? 1 : 1.3;
  return model.segments.map((segment) => {
    const key = `${segment.state}-${segment.start}`;
    if (segment.state === "out") {
      const floor = height - (mini ? 1 : 1.5);
      return (
        <Line
          key={key}
          x1={x(segment.start)}
          y1={floor}
          x2={x(segment.end)}
          y2={floor}
          stroke={colors.bad}
          strokeWidth={strokeWidth}
          strokeDasharray={dash}
        />
      );
    }
    if (!isDrawn(segment.state)) return null;
    const low = segment.state !== "capacity";
    return (
      <Line
        key={key}
        x1={x(segment.start)}
        y1={y(segment.from)}
        x2={x(segment.end)}
        y2={y(segment.to)}
        stroke={low ? colors.low : colors.mark}
        strokeOpacity={low ? 1 : 0.55}
        strokeWidth={strokeWidth}
        strokeDasharray={dash}
      />
    );
  });
}

/** A burst notch starts at now when the short window is tighter than the weekly lane. */
function burstNotchArt(
  notch: BurstNotch,
  {
    x,
    y,
    height,
    width,
    colors,
    id,
  }: {
    x: (fraction: number) => number;
    y: (level: number) => number;
    height: number;
    width: number;
    colors: LaneColors;
    id: (suffix: string) => string | undefined;
  },
) {
  const notchStart = x(0);
  const notchEnd = Math.min(width, Math.max(notchStart + 8, x(notch.resetFraction)));
  const notchColor = notch.tone === "danger" ? colors.bad : colors.low;
  const topY = notch.remaining <= 0 ? height - 2 : y(notch.remaining);
  return (
    <G testID={id("burst-notch")}>
      <Rect
        x={notchStart}
        y={topY}
        width={notchEnd - notchStart}
        height={Math.max(2, height - topY)}
        fill={notchColor}
        fillOpacity={0.34}
      />
      <Line
        x1={notchStart}
        y1={topY}
        x2={notchEnd}
        y2={topY}
        stroke={notchColor}
        strokeWidth={1.6}
      />
      <Line
        x1={notchEnd}
        y1={0}
        x2={notchEnd}
        y2={height}
        stroke={notchColor}
        strokeOpacity={0.8}
        strokeWidth={1}
        strokeDasharray="2 1.5"
      />
    </G>
  );
}

const ThemedLaneArt = withUnistyles(LaneArt, palette);

/**
 * One account's week, and height is what is left. With `origin` at zero now is the left edge
 * and the whole lane is the week ahead. Above zero a line marks now there: what the host recorded
 * is drawn behind it and the projection ahead, where the line falls at the account's pace and
 * hatching marks a stretch that is not known. A reset is where the fill steps, and what follows
 * one is a lighter, unused allowance. The lane sits in a row taller than itself; the now line and
 * the day lines fill that height.
 */
export const RunwayLane = memo(function RunwayLane({
  runway,
  past,
  origin = 0,
  ticks,
  label,
  testID,
  models,
  burstNotch,
  range,
  pastNote,
  tall = false,
}: {
  runway: Runway;
  past?: readonly RunwayPastPoint[];
  origin?: number;
  ticks: readonly DayTick[];
  label: string;
  testID?: string;
  models?: readonly Pick<ModelLimitLane, "family" | "runway">[];
  burstNotch?: BurstNotch | null;
  range?: readonly [number, number];
  /**
   * Why nothing is drawn behind now, such as "No recent readings". Shown in words where the past
   * half has room for them and as hatching where it does not; never a flat line.
   */
  pastNote?: string | null;
  /** A taller lane in a taller row, for rows whose text beside the lane takes two lines. */
  tall?: boolean;
}) {
  const [width, setWidth] = useState(0);
  const measure = useCallback((event: LayoutChangeEvent) => {
    setWidth(Math.round(event.nativeEvent.layout.width));
  }, []);
  const noteFits = width * origin >= PAST_NOTE_MIN_WIDTH;
  return (
    <View
      style={tall ? styles.laneTall : styles.lane}
      onLayout={measure}
      accessibilityRole="image"
      accessibilityLabel={label}
      testID={testID}
    >
      {width > 0 ? (
        <ThemedLaneArt
          runway={runway}
          past={past}
          origin={origin}
          width={width}
          height={tall ? TALL_LANE_HEIGHT : LANE_HEIGHT}
          rowHeight={tall ? TALL_LANE_ROW_HEIGHT : LANE_ROW_HEIGHT}
          ticks={ticks}
          testID={testID}
          models={models}
          burstNotch={burstNotch}
          range={range}
          pastUnknown={Boolean(pastNote) && !noteFits}
        />
      ) : null}
      {pastNote && noteFits ? (
        <View style={[styles.pastNote, { width: width * origin }]}>
          <Text
            style={styles.pastNoteText}
            numberOfLines={1}
            testID={testID ? `${testID}-no-recent` : undefined}
          >
            {pastNote}
          </Text>
        </View>
      ) : null}
    </View>
  );
});

/** The past half needs about this much width to say why it is empty in words. */
const PAST_NOTE_MIN_WIDTH = 104;

/** A lane at footer size, with now at its left edge and no day lines. */
export const MiniLane = memo(function MiniLane({
  runway,
  width,
  models,
  testID,
}: {
  runway: Runway;
  width: number;
  models?: readonly Pick<ModelLimitLane, "family" | "runway">[];
  testID?: string;
}) {
  return (
    <ThemedLaneArt
      runway={runway}
      width={width}
      height={MINI_LANE_HEIGHT}
      mini
      models={models}
      testID={testID}
    />
  );
});

/** Estimated half-width of a day name at the axis size; a label only needs to clear its cell. */
const DAY_HALF_WIDTH = 9;
const NOW_WIDTH = 22;
/** Half the width of the head under "Now". */
const NOW_HEAD = 3;
const DAY_LABEL_WIDTH = 32;

/**
 * The shared day axis above every lane: "Now" where the lanes put it, and each local midnight.
 * A day's name sits mid-day and slides within its own day to clear "Now" and the lane's edges;
 * a day without that room, usually the one now is in, goes unnamed. Away from the left edge "Now"
 * points down at the line the rows draw beneath it.
 */
/** Estimated half-width of a clock label such as "10 PM" at the axis size. */
const HOUR_HALF_WIDTH = 15;
const HOUR_LABEL_WIDTH = 36;
/** The hour alone, "12", on a lane too narrow for "12 AM". */
const HOUR_SHORT_HALF_WIDTH = 7;
const HOUR_SHORT_LABEL_WIDTH = 18;

/**
 * Clock labels sit on their own marks. A lane too narrow for every hour names every second or
 * third one, chosen by the clock so the same hours stay named as now moves, and any label that
 * would touch "Now" or run off an edge is left out.
 */
function clockNames(ticks: readonly DayTick[], width: number, nowLeft: number) {
  const hours = ticks.filter((tick) => !tick.minor);
  const spacing = hours.length > 1 ? (hours[1]!.at - hours[0]!.at) * width : width;
  // Where "9 PM" every hour does not fit, the hour alone does: "9", "10", "12".
  const compact = spacing < HOUR_LABEL_WIDTH + 4;
  const half = compact ? HOUR_SHORT_HALF_WIDTH : HOUR_HALF_WIDTH;
  const labelWidth = compact ? HOUR_SHORT_LABEL_WIDTH : HOUR_LABEL_WIDTH;
  const every = Math.max(1, Math.ceil((2 * half + 4) / Math.max(1, spacing)));
  return hours.flatMap((tick) => {
    if (every > 1 && (tick.hour ?? 0) % every !== 0) return [];
    const centre = tick.at * width;
    if (centre - half < 0 || centre + half > width) return [];
    if (centre + half > nowLeft - 2 && centre - half < nowLeft + NOW_WIDTH + 2) return [];
    return [
      {
        key: tick.at,
        label: compact ? (tick.short ?? tick.label) : tick.label,
        left: centre - labelWidth / 2,
        width: labelWidth,
      },
    ];
  });
}

export function DayAxis({
  ticks,
  now = 0,
  clock = false,
}: {
  ticks: readonly DayTick[];
  now?: number;
  /** The ticks are clock hours, labeled on the mark, not days labeled mid-day. */
  clock?: boolean;
}) {
  const [width, setWidth] = useState(0);
  const measure = useCallback((event: LayoutChangeEvent) => {
    setWidth(Math.round(event.nativeEvent.layout.width));
  }, []);
  // At the left edge "Now" starts there; anywhere else it is centred over the lanes' pins.
  const nowLeft =
    now > 0 ? Math.max(0, Math.min(width - NOW_WIDTH, now * width - NOW_WIDTH / 2)) : 0;
  const names = useMemo(() => {
    if (width <= 0) return [];
    if (clock) return clockNames(ticks, width, nowLeft);
    // Centres a day name cannot take without touching "Now".
    const taken = [nowLeft - 4 - DAY_HALF_WIDTH, nowLeft + NOW_WIDTH + 4 + DAY_HALF_WIDTH] as const;
    return ticks.flatMap((tick, index) => {
      const start = Math.max(0, tick.at) * width;
      const end = Math.min(1, ticks[index + 1]?.at ?? 1) * width;
      const lowest = start + DAY_HALF_WIDTH + 2;
      const highest = end - DAY_HALF_WIDTH - 2;
      if (highest < lowest) return [];
      let centre = Math.max(lowest, Math.min(highest, tick.center * width));
      if (centre > taken[0] && centre < taken[1]) {
        const sides = [taken[0], taken[1]].filter((side) => side >= lowest && side <= highest);
        if (!sides.length) return [];
        const middle = centre;
        centre = sides.reduce((best, side) =>
          Math.abs(side - middle) < Math.abs(best - middle) ? side : best,
        );
      }
      return [
        {
          key: tick.at,
          label: tick.label,
          left: centre - DAY_LABEL_WIDTH / 2,
          width: DAY_LABEL_WIDTH,
        },
      ];
    });
  }, [ticks, width, nowLeft, clock]);
  return (
    <View
      style={styles.axis}
      onLayout={measure}
      accessibilityElementsHidden
      importantForAccessibility="no"
    >
      {width > 0 ? <Text style={[styles.axisText, styles.now, { left: nowLeft }]}>Now</Text> : null}
      {width > 0 && now > 0 ? (
        <View style={[styles.nowHead, { left: now * width - NOW_HEAD }]} />
      ) : null}
      {ticks
        .filter((tick) => tick.at > 0)
        .map((tick) => (
          <View
            key={tick.at}
            style={[styles.tick, tick.minor && styles.minorTick, { left: `${tick.at * 100}%` }]}
          />
        ))}
      {names.map((name) => (
        <Text
          key={name.key}
          style={[styles.axisText, styles.dayLabel, { left: name.left, width: name.width }]}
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
    currentReset: null,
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
  lane: { height: LANE_ROW_HEIGHT },
  laneTall: { height: TALL_LANE_ROW_HEIGHT },
  // No space beneath: the head under "Now" meets the first row's line.
  axis: { height: 16 },
  axisText: {
    color: theme.colors.foregroundExtraMuted,
    fontSize: 10,
    lineHeight: 12,
    textAlign: "center",
    fontVariant: ["tabular-nums"],
  },
  now: { position: "absolute", top: 0, width: NOW_WIDTH, color: theme.colors.foreground },
  // A downward triangle drawn with borders.
  nowHead: {
    position: "absolute",
    bottom: 0,
    width: 0,
    height: 0,
    borderLeftWidth: NOW_HEAD,
    borderRightWidth: NOW_HEAD,
    borderTopWidth: 4,
    borderLeftColor: "transparent",
    borderRightColor: "transparent",
    borderTopColor: theme.colors.foreground,
  },
  dayLabel: { position: "absolute", top: 0, width: DAY_LABEL_WIDTH },
  minorTick: { height: 2, opacity: 0.6 },
  // Over the lane's past half, level with the lane itself.
  pastNote: {
    position: "absolute",
    left: 0,
    top: 0,
    bottom: 0,
    alignItems: "center",
    justifyContent: "center",
    pointerEvents: "none",
  },
  pastNoteText: {
    color: theme.colors.foregroundExtraMuted,
    fontSize: 10,
    lineHeight: 12,
  },
  tick: {
    position: "absolute",
    bottom: 0,
    width: 1,
    height: 3,
    backgroundColor: theme.colors.divider,
  },
  swatch: { width: SWATCH_WIDTH, height: MINI_LANE_HEIGHT },
}));
