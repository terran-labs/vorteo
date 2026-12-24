import {
  accountWideWindows,
  quotaWindowLengthMs,
  type QuotaAccount,
  type QuotaWindowRow,
} from "./global-quota";
import { shortWindowTag } from "./multi-limit";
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
const DAY_MS = 24 * HOUR_MS;

/** The Hour view's lane: three hours behind now and three ahead. */
export const HOUR_VIEW_HORIZON_MS = 6 * HOUR_MS;

/** Readings further apart than this, and than three times their usual spacing, leave a gap. */
const GAP_FLOOR_MS = 5 * 60 * 1000;
/** Past this spacing the past half is a few straight strokes, and the view says so. */
const COARSE_SPACING_MS = 10 * 60 * 1000;
/** The band a slow allowance is drawn on, in percent points, so three hours of use show. */
const ZOOM_SPAN = 20;

type Sample = QuotaWindowRow["history"][number];

/** What one account's row draws in the Hour view. */
export interface HourPlot {
  /** "5h" or "7d": the allowance the lane plots, for the row's text. Null when none is read. */
  tag: string | null;
  /** The plotted allowance in words, for speech: "5-hour window" or "Weekly". */
  label: string | null;
  /**
   * `burst` plots the account's short window alone, the one that burns down minute by minute.
   * `account` plots every account-wide window, as the week does, on a zoomed band.
   */
  kind: "burst" | "account";
  /** Six hours from now, of which the lane shows the first three. */
  runway: Runway;
  /** Recorded levels over the three hours behind now; `gap` breaks the line before a point. */
  past: RunwayPastPoint[];
  /** Nothing was recorded in the three hours behind now: the past half says so. */
  noRecent: boolean;
  /** The recorded readings are too far apart to show minute-by-minute use. */
  coarse: boolean;
  /** Percent left at the lane's floor and ceiling; [0, 100] unless zoomed. */
  range: readonly [number, number];
  /** The account's other limits, drawn as thin dashed lines inside the lane. */
  overlays: Pick<ModelLimitLane, "family" | "runway">[];
  /** The nearest thing ahead for the plotted allowance, such as "5h · runs out ~9:20 PM". */
  next: LaneLabel["parts"][number] | null;
}

type ReadWindow = QuotaWindowRow & { remaining: number };

/** The account's short window with the least left: a five-hour session, where one is reported. */
function burstWindow(account: QuotaAccount): ReadWindow | null {
  const short = accountWideWindows(account.windows).filter((window) => {
    const length = quotaWindowLengthMs(window);
    return length !== null && length <= DAY_MS;
  });
  return short.sort((left, right) => left.remaining - right.remaining)[0] ?? null;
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
 * The band of levels a zoomed lane spans: twenty points around what the lane shows, in steps of
 * five, widened to hold everything drawn. A reset to a fresh allowance is drawn full height
 * whatever the band, so it does not widen it.
 */
export function hourRange(levels: readonly number[]): readonly [number, number] {
  if (!levels.length) return [0, 100];
  const low = Math.min(...levels);
  const high = Math.max(...levels);
  const floor5 = (value: number) => Math.floor(value / 5) * 5;
  const ceil5 = (value: number) => Math.ceil(value / 5) * 5;
  let from = Math.max(0, Math.min(100 - ZOOM_SPAN, floor5((low + high) / 2 - ZOOM_SPAN / 2)));
  from = Math.min(from, floor5(low));
  const to = Math.min(100, Math.max(from + ZOOM_SPAN, ceil5(high)));
  return [Math.max(0, from), to];
}

/** The levels a lane draws ahead of now, within the three hours it shows. */
function projectedLevels(runway: Runway): number[] {
  const reach = 1 - LANE_NOW;
  return runway.segments.flatMap((segment) => {
    const drawn =
      segment.state === "capacity" || segment.state === "low" || segment.state === "critical";
    if (!drawn || segment.fresh || segment.start >= reach) return [];
    const share =
      segment.end <= reach ? 1 : (reach - segment.start) / (segment.end - segment.start);
    return [segment.from, segment.from + (segment.to - segment.from) * share];
  });
}

/**
 * What the row says comes next for the plotted allowance. It reads the allowance's whole week,
 * so a run-out or reset past the lane's three hours is still named, and gives a run-out inside
 * six hours to the minute, where the week's rows round to the hour.
 */
function hourNext(
  plotted: QuotaAccount,
  tag: string | null,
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
  if (!part) return null;
  return tag && part.tone !== "muted" ? { ...part, text: `${tag} · ${part.text}` } : part;
}

/**
 * One account's Hour view. Where the account reports a short window, a five-hour session for
 * Claude and Codex, the lane plots that window alone at full scale: it is what burns down minute
 * by minute, and a weekly allowance barely moves in six hours. The account's other limits stay
 * in view as dashed lines. An account with no short window plots its account-wide windows, as
 * the week does, on a band zoomed around the level so the slope can be read.
 */
export function hourPlot(account: QuotaAccount, now: number, timeZone?: string): HourPlot {
  const burst = account.disconnected ? null : burstWindow(account);
  const wide = accountWideWindows(account.windows);
  const plottedWindows: QuotaWindowRow[] = burst
    ? [burst]
    : account.windows.filter((window) => !window.separate && !window.modelFamily);
  const plotted: QuotaAccount = burst ? { ...account, windows: [burst], balances: [] } : account;
  const runway = accountRunway(plotted, now, HOUR_VIEW_HORIZON_MS);
  const first = runway.segments[0];
  const present = first && first.state !== "unknown" ? first.from : null;
  const { points, spacingMs } = pastPoints(plottedWindows, now, present);

  const overlays: HourPlot["overlays"] = [];
  if (burst) {
    const rest = wide.filter((window) => window !== burst);
    if (rest.length) {
      overlays.push({
        family: "account",
        runway: accountRunway(
          { ...account, windows: rest, balances: [] },
          now,
          HOUR_VIEW_HORIZON_MS,
        ),
      });
    }
    const whole = accountRunway(account, now, HOUR_VIEW_HORIZON_MS);
    overlays.push(...modelLimits(account, whole, now, timeZone, HOUR_VIEW_HORIZON_MS).models);
  }

  const named = burst ?? wide[0] ?? null;
  const tag = named ? shortWindowTag(named) : null;
  return {
    tag,
    label: named?.label ?? null,
    kind: burst ? "burst" : "account",
    runway,
    past: points,
    noRecent: points.length === 0,
    coarse: spacingMs !== null && spacingMs > COARSE_SPACING_MS,
    range: burst
      ? [0, 100]
      : hourRange([...points.map((point) => point.level), ...projectedLevels(runway)]),
    overlays,
    next: hourNext(plotted, tag, now, timeZone),
  };
}
