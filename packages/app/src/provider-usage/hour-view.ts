import {
  accountWideWindows,
  weeklyChartAccount,
  type QuotaAccount,
  type QuotaWindowRow,
} from "./global-quota";
import {
  accountRunway,
  formatShortMoment,
  LANE_NOW,
  modelLimits,
  runwayLabels,
  type LaneLabel,
  type ModelLimitLane,
  type Runway,
  type RunwayPastPoint,
} from "./runway";

const HOUR_MS = 60 * 60 * 1000;

/** The Hour view's lane: three hours behind now and three ahead. */
export const HOUR_VIEW_HORIZON_MS = 6 * HOUR_MS;

/** Readings further apart than this, and than three times their usual spacing, leave a gap. */
const GAP_FLOOR_MS = 5 * 60 * 1000;
/** Past this spacing the past half is a few straight strokes, and the view says so. */
const COARSE_SPACING_MS = 10 * 60 * 1000;

type Sample = QuotaWindowRow["history"][number];

/** What one account's row draws in the Hour view (always plotting the weekly allowance). */
export interface HourPlot {
  /** The plotted allowance in words, for speech (for example "Weekly" or "Weekly · Gemini"). */
  label: string | null;
  /** Six hours from now, of which the lane shows the first three. */
  runway: Runway;
  /** Recorded levels over the three hours behind now; `gap` breaks the line before a point. */
  past: RunwayPastPoint[];
  /** Nothing was recorded in the three hours behind now: the past half says so. */
  noRecent: boolean;
  /** The recorded readings are too far apart to show minute-by-minute use. */
  coarse: boolean;
  /** Percent left at the lane's floor and ceiling; always full [0, 100] scale. */
  range: readonly [number, number];
  /** The account's model-specific limits, drawn as thin dashed lines inside the lane. */
  overlays: Pick<ModelLimitLane, "family" | "runway">[];
  /** The nearest thing ahead for the plotted weekly allowance, such as "runs out ~9:20 PM". */
  next: LaneLabel["parts"][number] | null;
}

/**
 * The plotted windows' readings inside the lane's past half, oldest first, as the level left.
 * Like the week's lane it is the lowest of the windows at each moment, and a fall in usage
 * between two readings is a reset: held at the earlier level, then a step.
 */
function pastPoints(
  windows: readonly QuotaWindowRow[],
  now: number,
  present: number | null,
): { points: RunwayPastPoint[]; spacingMs: number | null } {
  const begin = now - LANE_NOW * HOUR_VIEW_HORIZON_MS;
  const series = windows
    .map((window) => window.history.filter((sample) => sample.at <= now))
    .filter((history) => history.some((sample) => sample.at >= begin));
  if (!series.length) return { points: [], spacingMs: null };
  const times = [...new Set(series.flatMap((history) => history.map((sample) => sample.at)))]
    .filter((at) => at >= begin)
    .sort((left, right) => left - right);
  const spacings = times.slice(1).map((at, index) => at - times[index]!);
  const usual = median(spacings);
  const gapAbove = Math.max(GAP_FLOOR_MS, (usual ?? 0) * 3);
  const points: RunwayPastPoint[] = [];
  let previous: number | null = null;
  for (const at of times) {
    const level = levelAt(series, at);
    if (level === null) continue;
    const gap = previous !== null && at - previous > gapAbove;
    const fraction = (at - now) / HOUR_VIEW_HORIZON_MS;
    const last = points[points.length - 1];
    // A reset: the level holds until the reading that shows it, then steps up.
    if (last && !gap && level > last.level + 0.5) points.push({ at: fraction, level: last.level });
    points.push({ at: fraction, level, ...(gap ? { gap: true } : {}) });
    previous = at;
  }
  // The present reading joins the line only when the last sample is recent enough to reach it.
  if (points.length && present !== null && previous !== null) {
    const gap = now - previous > gapAbove;
    if (!gap) points.push({ at: 0, level: present });
  }
  return { points, spacingMs: usual };
}

function levelAt(series: readonly Sample[][], at: number): number | null {
  let level: number | null = null;
  for (const history of series) {
    let used: number | null = null;
    for (const sample of history) {
      if (sample.at > at) break;
      used = sample.used;
    }
    if (used !== null) level = Math.min(level ?? 100, Math.max(0, 100 - used));
  }
  return level;
}

function median(values: readonly number[]): number | null {
  if (!values.length) return null;
  const sorted = [...values].sort((left, right) => left - right);
  return sorted[Math.floor(sorted.length / 2)]!;
}

/**
 * What the row says comes next for the plotted weekly allowance. It reads the allowance's whole
 * week, so a run-out or reset past the lane's three hours is still named, and gives a run-out
 * inside six hours to the minute, where the week's rows round to the hour.
 */
function hourNext(
  plotted: QuotaAccount,
  now: number,
  timeZone?: string,
): LaneLabel["parts"][number] | null {
  const week = accountRunway(plotted, now);
  const first = week.events[0];
  let part = runwayLabels(plotted, week, now, timeZone)[0]?.parts[0] ?? null;
  if (first?.kind === "runsOut" && Date.parse(first.time) - now <= HOUR_VIEW_HORIZON_MS) {
    const when = formatShortMoment(first.time, now, timeZone);
    part =
      first.after === "credits"
        ? { text: `on credits ~${when}` }
        : { text: `runs out ~${when}`, tone: "warning" };
  } else if (!week.events.length && week.laterReset) {
    part = {
      text: `resets ${formatShortMoment(week.laterReset, now, timeZone)}`,
    };
  }
  return part;
}

/**
 * One account's Hour view. Always plots the account's weekly allowance at full 0–100% scale (falling
 * back to all account-wide windows only when no weekly window is reported), matching the Week view
 * and sidebar mini-charts. Model-specific limits remain visible as dashed lines.
 */
export function hourPlot(account: QuotaAccount, now: number, timeZone?: string): HourPlot {
  const plotted = account.disconnected ? account : weeklyChartAccount(account);
  const wide = accountWideWindows(plotted.windows);
  const plottedWindows: QuotaWindowRow[] = plotted.windows.filter(
    (window) => !window.separate && !window.modelFamily,
  );
  const runway = accountRunway(plotted, now, HOUR_VIEW_HORIZON_MS);
  const first = runway.segments[0];
  const present = first && first.state !== "unknown" ? first.from : null;
  const { points, spacingMs } = pastPoints(plottedWindows, now, present);

  const overlays: HourPlot["overlays"] = account.disconnected
    ? []
    : modelLimits(plotted, runway, now, timeZone, HOUR_VIEW_HORIZON_MS).models;

  const named = wide[0] ?? null;
  return {
    label: named?.label ?? null,
    runway,
    past: points,
    noRecent: points.length === 0,
    coarse: spacingMs !== null && spacingMs > COARSE_SPACING_MS,
    range: [0, 100],
    overlays,
    next: hourNext(plotted, now, timeZone),
  };
}
