import { formatAmount } from "./format";
import {
  accountWideWindows,
  splitWindowRows,
  type QuotaAccount,
  type QuotaWindowRow,
} from "./global-quota";
import { deriveTone } from "./tone";

export const RUNWAY_HORIZON_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * What an account can do at a moment: work on its plan, work on a plan that is running low or
 * nearly spent, draw from prepaid credits, nothing at all, or nothing the card can tell.
 */
export type RunwayState = "capacity" | "low" | "critical" | "credits" | "out" | "unknown";

/** A stretch of the lane, as fractions of the horizon starting at now. */
export interface RunwaySegment {
  state: RunwayState;
  start: number;
  end: number;
  /** Percent left where the stretch starts and ends; 0 when nothing is left or known. */
  from: number;
  to: number;
  /** Every window that was drawn from has reset: an allowance nothing has used yet. */
  fresh: boolean;
}

/** A moment on the lane worth a mark: a reset that changes what can be used, or a run-out. */
export interface RunwayEvent {
  kind: "reset" | "runsOut";
  /** Fraction of the horizon. */
  at: number;
  time: string;
  /** The window that resets; null for a run-out. */
  window: string | null;
  before: RunwayState;
  after: RunwayState;
}

export interface Runway {
  segments: RunwaySegment[];
  events: RunwayEvent[];
  /** The state at now. */
  state: RunwayState;
  /** Reset of the active limiting allowance, ignoring expired readings. */
  currentReset: string | null;
  /** When an account on credits or out regains its plan; null when no reset is known. */
  returnsAt: string | null;
  /** The next reset past the horizon, when none falls inside it. */
  laterReset: string | null;
}

interface Allowance {
  label: string;
  remaining: number;
  resetsAt: number | null;
  /** Percent burned per millisecond until the reset; 0 when no pace is known. */
  rate: number;
  /** When the pace spends the allowance, if that is before its reset. */
  runsOutAt: number | null;
}

/**
 * Projects each account's next week from its windows. A window falls from its current remaining
 * percent at its pace until its reset, then counts as full. The pace is the host's forecast, or
 * on hosts that do not forecast the run-out or average the quota model derives (see
 * `QuotaWindowRow.pace`). Only the windows that stop ordinary work count; code review is separate. A reading observed from the account's last
 * limit message becomes unknown after its reset, because nothing says what the other windows
 * hold.
 */
export function accountRunway(
  account: QuotaAccount,
  now: number,
  horizonMs = RUNWAY_HORIZON_MS,
): Runway {
  const measured = account.disconnected ? [] : accountAllowances(account, now);
  const active = measured.filter((entry) => entry.resetsAt === null || entry.resetsAt > now);
  // A refresh must confirm availability when every measured allowance has already expired.
  const allowances = active.length ? measured : active;
  const end = now + horizonMs;
  // Nearby labels can share space, but each reset can independently restore capacity.
  const resetTimes = Array.from(
    new Set(
      allowances
        .map((entry) => entry.resetsAt)
        .filter((at): at is number => at !== null && at > now && at <= end),
    ),
  ).sort((left, right) => left - right);
  const segments = laneSegments(allowances, resetTimes, now, end, account);
  const state = segments[0]!.state;
  const events = laneEvents(allowances, resetTimes, now, end, account);
  const waiting = state === "credits" || state === "out";
  // A limit can lift at the very end of the lane, with no segment after it.
  const recovery = waiting
    ? events.find(
        (event) => event.kind === "reset" && event.after !== "credits" && event.after !== "out",
      )
    : undefined;
  const limiting = active.sort(
    (left, right) =>
      left.remaining - right.remaining ||
      (left.resetsAt ?? Infinity) - (right.resetsAt ?? Infinity),
  )[0];
  const fallbackReset = parseTime(account.resetsAt);
  const currentReset =
    limiting?.resetsAt ?? (fallbackReset !== null && fallbackReset > now ? fallbackReset : null);
  const later = allowances
    .map((entry) => entry.resetsAt)
    .filter((at): at is number => at !== null && at > end)
    .sort((left, right) => left - right)[0];
  return {
    segments,
    events,
    state,
    currentReset: currentReset === null ? null : new Date(currentReset).toISOString(),
    returnsAt: recovery?.time ?? null,
    laterReset:
      resetTimes.length === 0 && later !== undefined ? new Date(later).toISOString() : null,
  };
}

function isDrawn(state: RunwayState): boolean {
  return state === "capacity" || state === "low" || state === "critical";
}

/** One stretch per span between two points of change, joined where nothing changes. */
function laneSegments(
  allowances: readonly Allowance[],
  resetTimes: readonly number[],
  now: number,
  end: number,
  account: Pick<QuotaAccount, "observed" | "credits">,
): RunwaySegment[] {
  const horizonMs = end - now;
  const boundaries = lanePoints(allowances, resetTimes, now, end);
  const segments: RunwaySegment[] = [];
  for (let index = 0; index < boundaries.length - 1; index += 1) {
    const from = boundaries[index]!;
    const to = boundaries[index + 1]!;
    const middle = probeAt(allowances, (from + to) / 2, now, account);
    const drawn = isDrawn(middle.state);
    const segment: RunwaySegment = {
      state: middle.state,
      start: (from - now) / horizonMs,
      end: (to - now) / horizonMs,
      from: drawn ? tidy(probeAt(allowances, from, now, account).level ?? 0) : 0,
      // The level just before the boundary: a reset there belongs to the next stretch.
      to: drawn ? tidy(levelBefore(allowances, to, now) ?? 0) : 0,
      fresh: middle.fresh,
    };
    const last = segments[segments.length - 1];
    if (last && continues(last, segment)) last.end = segment.end;
    else segments.push(segment);
  }
  return segments;
}

/** A level stretch carrying on unchanged; a sloped one keeps its own ends. */
function continues(last: RunwaySegment, next: RunwaySegment): boolean {
  if (last.state !== next.state || last.fresh !== next.fresh) return false;
  return last.from === last.to && next.from === next.to && last.to === next.from;
}

/** Float noise from the slope would keep equal levels from comparing equal. */
function tidy(value: number): number {
  return Math.round(value * 1e9) / 1e9;
}

function accountAllowances(account: QuotaAccount, now: number): Allowance[] {
  const windows = accountWideWindows(account.windows);
  if (windows.length) return windows.map((window) => windowAllowance(window, now));
  // Accounts that report only a capped balance, such as a monthly plan budget, run on it.
  const capped = account.balances.find(
    (balance) => balance.limit !== null && balance.remaining !== null,
  );
  if (!capped) return [];
  return [
    {
      label: capped.label,
      remaining: (100 * capped.remaining!) / capped.limit!,
      resetsAt: parseTime(capped.resetsAt),
      rate: 0,
      runsOutAt: null,
    },
  ];
}

function parseTime(iso: string | null): number | null {
  const parsed = iso ? Date.parse(iso) : NaN;
  return Number.isFinite(parsed) ? parsed : null;
}

function windowAllowance(window: QuotaWindowRow & { remaining: number }, now: number): Allowance {
  const resetsAt = parseTime(window.resetsAt);
  const base = { label: window.label, remaining: window.remaining, resetsAt };
  if (window.remaining <= 0) return { ...base, rate: 0, runsOutAt: null };
  const runsOutAt = parseTime(window.runsOutAt);
  const spends =
    runsOutAt !== null && runsOutAt > now && (resetsAt === null || runsOutAt < resetsAt);
  return { ...base, rate: window.pace, runsOutAt: spends ? runsOutAt : null };
}

function allowanceLevel(entry: Allowance, t: number, now: number): number {
  if (entry.runsOutAt !== null && t >= entry.runsOutAt) return 0;
  return Math.max(0, entry.remaining - entry.rate * (t - now));
}

/** The level an instant before `t`, so a reset at `t` has not happened yet. */
function levelBefore(allowances: readonly Allowance[], t: number, now: number): number | null {
  if (!allowances.length) return null;
  let level = 100;
  for (const entry of allowances) {
    if (entry.resetsAt !== null && entry.resetsAt < t) continue;
    level = Math.min(level, allowanceLevel(entry, t, now));
  }
  return level;
}

interface Probe {
  level: number | null;
  state: RunwayState;
  fresh: boolean;
}

function probeAt(
  allowances: readonly Allowance[],
  t: number,
  now: number,
  account: Pick<QuotaAccount, "observed" | "credits">,
  { beforeReset = false } = {},
): Probe {
  if (!allowances.length) return { level: null, state: "unknown", fresh: false };
  let level = 100;
  let anyReset = false;
  let untouched = true;
  const resetBoundary = beforeReset ? t - 1 : t;
  for (const entry of allowances) {
    const reset = entry.resetsAt !== null && entry.resetsAt <= resetBoundary;
    if (reset && account.observed) return { level: null, state: "unknown", fresh: false };
    if (reset) anyReset = true;
    else {
      level = Math.min(level, allowanceLevel(entry, t, now));
      if (entry.remaining < 99.5) untouched = false;
    }
  }
  return { level, state: runwayState(level, account.credits), fresh: anyReset && untouched };
}

function runwayState(level: number, credits: number | null): RunwayState {
  if (level <= 0) return credits === null ? "out" : "credits";
  // The same percent reads as a warning wherever tone.ts colors usage: 30% left or less.
  const tone = deriveTone(100 - level);
  if (tone === "danger") return "critical";
  return tone === "default" ? "capacity" : "low";
}

/** Levels where a falling window changes how it reads: low, very low, spent. */
const LEVEL_THRESHOLDS = [30, 10, 0];

/** Every moment the lane's slope or state can change; between two of them it is one line. */
function lanePoints(
  allowances: readonly Allowance[],
  resetTimes: readonly number[],
  now: number,
  end: number,
): number[] {
  const points = new Set<number>([now, end]);
  const add = (t: number) => {
    if (Number.isFinite(t) && t > now && t < end) points.add(t);
  };
  for (const at of resetTimes) add(at);
  for (const entry of allowances) {
    if (entry.rate <= 0) continue;
    for (const level of LEVEL_THRESHOLDS) {
      if (level === 0 && entry.runsOutAt !== null) add(entry.runsOutAt);
      else add(now + (entry.remaining - level) / entry.rate);
    }
    // Where another window becomes the lower of the two.
    for (const other of allowances) {
      if (other !== entry && other.rate !== entry.rate) {
        add(now + (entry.remaining - other.remaining) / (entry.rate - other.rate));
      }
    }
  }
  return [...points].sort((left, right) => left - right);
}

function laneEvents(
  allowances: readonly Allowance[],
  resetTimes: readonly number[],
  now: number,
  end: number,
  account: Pick<QuotaAccount, "observed" | "credits">,
): RunwayEvent[] {
  const events: RunwayEvent[] = [];
  for (const at of resetTimes) {
    // Evaluate both sides at the same moment so a concurrent run-out cannot trigger a reset mark.
    const before = probeAt(allowances, at, now, account, { beforeReset: true });
    const after = probeAt(allowances, at, now, account);
    if (!resetChanges(before, after)) continue;
    const resetting = allowances
      .filter((entry) => entry.resetsAt === at)
      .sort((left, right) => left.remaining - right.remaining)[0];
    events.push({
      kind: "reset",
      at: (at - now) / (end - now),
      time: new Date(at).toISOString(),
      window: resetting?.label ?? null,
      before: before.state,
      after: after.state,
    });
  }
  // Only the daemon projects exhaustion. A rounded percentage can reach zero earlier.
  const runOutTimes = new Set(allowances.map((entry) => entry.runsOutAt));
  for (const at of runOutTimes) {
    if (at === null || at > end) continue;
    const before = probeAt(allowances, at - 1, now, account);
    const after = probeAt(allowances, at, now, account);
    if (!isDrawn(before.state) || (after.state !== "out" && after.state !== "credits")) continue;
    events.push({
      kind: "runsOut",
      at: (at - now) / (end - now),
      time: new Date(at).toISOString(),
      window: null,
      before: before.state,
      after: after.state,
    });
  }
  return events.sort((left, right) => left.at - right.at);
}

function resetChanges(before: Probe, after: Probe): boolean {
  if (before.state !== after.state || before.fresh !== after.fresh) return true;
  return Math.abs((before.level ?? 0) - (after.level ?? 0)) > 0.5;
}

/**
 * Local midnights on a lane of `horizonMs` whose now sits at `origin`, as fractions of the lane.
 * Each day is labeled at its middle so the name sits over the day it names; a partial day at
 * either end may fall outside. A lane that starts before now also gets the day already under
 * way at its left edge, with `at` at or below zero: it has a name but no line to draw.
 */
export function dayTicks(now: number, horizonMs = RUNWAY_HORIZON_MS, origin = 0): DayTick[] {
  const ticks: DayTick[] = [];
  const weekday = new Intl.DateTimeFormat(undefined, { weekday: "short" });
  const begin = now - origin * horizonMs;
  const day = new Date(begin);
  // A lane starting at now calls its first, partial day "Now" instead of naming it.
  day.setHours(origin > 0 ? 0 : 24, 0, 0, 0);
  while (day.getTime() < begin + horizonMs) {
    const start = day.getTime();
    day.setDate(day.getDate() + 1);
    ticks.push({
      at: (start - begin) / horizonMs,
      center: ((start + day.getTime()) / 2 - begin) / horizonMs,
      label: weekday.format(start),
    });
  }
  return ticks;
}

export interface DayTick {
  /** Where the day, or on an hour lane the clock mark, starts. */
  at: number;
  /** Where the label goes: mid-day on a week lane, on the mark itself on an hour lane. */
  center: number;
  label: string;
  /** A mark between two clock hours: a lighter line and no label. */
  minor?: boolean;
  /** An hour mark's hour alone, such as "9", for a lane too narrow for "9 PM". */
  short?: string;
  /** The local clock hour of an hour mark, so a lane too narrow for every label keeps the same ones as now moves. */
  hour?: number;
}

/**
 * Clock marks on a lane of `horizonMs` whose now sits at `origin`: each local hour, labeled "8 PM",
 * and lighter marks every `minorMinutes` between them. Marks at the lane's edges are left out.
 */
export function hourTicks(
  now: number,
  horizonMs: number,
  origin = 0.5,
  minorMinutes = 30,
): DayTick[] {
  const ticks: DayTick[] = [];
  const hourLabel = new Intl.DateTimeFormat(undefined, { hour: "numeric" });
  const begin = now - origin * horizonMs;
  const end = begin + horizonMs;
  const first = new Date(begin);
  first.setMinutes(0, 0, 0);
  const step = Math.max(1, Math.min(60, minorMinutes)) * 60_000;
  for (let time = first.getTime(); time < end; time += step) {
    if (time <= begin) continue;
    const moment = new Date(time);
    const minor = moment.getMinutes() !== 0;
    const at = (time - begin) / horizonMs;
    ticks.push({
      at,
      center: at,
      label: minor ? "" : hourLabel.format(moment),
      ...(minor
        ? { minor: true }
        : {
            hour: moment.getHours(),
            short:
              hourLabel.formatToParts(moment).find((part) => part.type === "hour")?.value ?? "",
          }),
    });
  }
  return ticks;
}

/**
 * "11:00 PM" later today, "Tue 10:40 PM" on another day. An approximate moment rounds to the
 * hour, "Tue 11 PM", for a projection that does not earn minutes.
 */
export function formatShortMoment(
  iso: string | null,
  now: number,
  timeZone?: string,
  { approximate = false }: { approximate?: boolean } = {},
): string | null {
  if (!iso) return null;
  const date = new Date(iso);
  if (!Number.isFinite(date.getTime())) return null;
  // Round by local minutes, including in zones offset by a quarter or half hour.
  if (approximate) {
    const minutes = Number(
      new Intl.DateTimeFormat("en-US", { timeZone, minute: "numeric" }).format(date),
    );
    date.setUTCMinutes(date.getUTCMinutes() + (minutes >= 30 ? 60 : 0) - minutes, 0, 0);
  }
  const dayKey = new Intl.DateTimeFormat("en-CA", { timeZone, dateStyle: "short" });
  const time = new Intl.DateTimeFormat(undefined, {
    timeZone,
    hour: "numeric",
    ...(approximate ? {} : { minute: "2-digit" }),
  }).format(date);
  if (dayKey.format(date) === dayKey.format(new Date(now))) return time;
  const weekday = new Intl.DateTimeFormat(undefined, { timeZone, weekday: "short" }).format(date);
  return `${weekday} ${time}`;
}

/** "Nov 21", for a moment more than a week away, where a weekday would be ambiguous. */
function formatDay(iso: string, timeZone?: string): string {
  return new Intl.DateTimeFormat(undefined, { timeZone, month: "short", day: "numeric" }).format(
    new Date(iso),
  );
}

function remainingLabel(runway: Runway): string {
  const percent = Math.round(runway.segments[0]!.from);
  return percent === 0 ? "<1%" : `${percent}%`;
}

/** The account in one line, such as "23% left · resets Tue 10:40 PM", for speech and Best now. */
export function runwaySummary(
  account: QuotaAccount,
  runway: Runway,
  now: number,
  timeZone?: string,
): string {
  const returns = formatShortMoment(runway.returnsAt, now, timeZone);
  switch (account.disconnected ? "disconnected" : runway.state) {
    case "disconnected":
      return account.status ?? "Account disconnected";
    case "capacity":
    case "low":
    case "critical": {
      const left = `${remainingLabel(runway)} left`;
      const runsOut = runway.events.find((event) => event.kind === "runsOut");
      if (runsOut) return runOutSummary(left, runsOut, runway, now, timeZone);
      const resets = formatShortMoment(runway.currentReset, now, timeZone);
      return resets ? `${left} · resets ${resets}` : left;
    }
    case "credits": {
      const amount = `${formatAmount(account.credits!, "credits")} credits`;
      return returns ? `${amount} · plan back ${returns}` : amount;
    }
    case "out":
      return returns ? `Out until ${returns}` : "Out of quota";
    default:
      return account.status ?? "Usage unavailable";
  }
}

/** "54% left · runs out ~Wed 9 AM · back Sun 8:00 AM": the run-out the lane marks, in words. */
function runOutSummary(
  left: string,
  runsOut: RunwayEvent,
  runway: Runway,
  now: number,
  timeZone?: string,
): string {
  const parts = [
    left,
    `${runsOut.after === "credits" ? "on credits" : "runs out"} ~${formatShortMoment(runsOut.time, now, timeZone, { approximate: true })}`,
  ];
  const back = runway.events.find(
    (event) =>
      event.kind === "reset" &&
      event.at >= runsOut.at &&
      (event.before === "out" || event.before === "credits"),
  );
  if (back) {
    const verb = back.before === "credits" ? "plan back" : "back";
    parts.push(`${verb} ${formatShortMoment(back.time, now, timeZone)}`);
  }
  return parts.join(" · ");
}

/** What the row's heading says about now: "56% left", "On credits · 4,639.78" or "Out". */
export interface RunwayValue {
  before?: string;
  /** The part that carries the reading. */
  strong: string;
  after?: string;
  tone: "default" | "warning" | "danger" | "muted";
}

export function runwayValue(account: QuotaAccount, runway: Runway): RunwayValue | null {
  if (account.disconnected) return null;
  switch (runway.state) {
    case "capacity":
    case "low":
    case "critical": {
      // Nearly out is still a warning: red is kept for out, when nothing is left.
      const tones = { capacity: "default", low: "warning", critical: "warning" } as const;
      return {
        strong: remainingLabel(runway),
        after: " left",
        tone: tones[runway.state],
      };
    }
    case "credits":
      return {
        before: "On credits · ",
        strong: formatAmount(account.credits!, "credits"),
        tone: "muted",
      };
    case "out":
      return { strong: "Out", tone: "danger" };
    default:
      return null;
  }
}

/** A model whose own reported limit is below the account's, named beside the account. */
export interface ModelChip {
  family: string;
  /** "Fable 6% · out ~Tue 7 PM", "Fable out · back Sat 4:00 AM" or "Fable out · back not known". */
  text: string;
  /**
   * The word beside the account's number, with the hour: "Fable 6% · out ~Tue 7 PM",
   * "Fable back Sat 4:00 AM", or "Fable out" when nothing says when.
   */
  short: string;
  /** Out reads red; low or nearly out amber, as the lanes do. */
  tone: "default" | "warning" | "danger";
}

/** A stretch of the week when one or more models cannot be used on this account. */
export interface ModelGap {
  /** Fractions of the horizon. */
  start: number;
  end: number;
  /** "Fable", or every model whose stretches overlap, in the shared rule's order. */
  names: string[];
  /** "no Fable until Sat 4:00 AM", "no Fable from ~Tue 7 PM to Sat 4:00 AM", "no Fable, back not known". */
  label: string;
}

/** A model's own limit as a lane from its window alone, drawn as a thin dashed line. */
export interface ModelLimitLane {
  family: string;
  name: string;
  runway: Runway;
}

export interface ModelLimits {
  chips: ModelChip[];
  gaps: ModelGap[];
  models: ModelLimitLane[];
}

const NO_MODEL_LIMITS: ModelLimits = { chips: [], gaps: [], models: [] };

/**
 * What one model's own lower limit means for an account. The account's lane and number stay
 * the reading; each model Claude limits on its own, and only while that limit is below the
 * account's, gets a header word with its number and a thin dashed line inside the account's lane.
 * Models bounded only by the account are not named.
 */
export function modelLimits(
  account: QuotaAccount,
  runway: Runway,
  now: number,
  timeZone?: string,
  horizonMs = RUNWAY_HORIZON_MS,
): ModelLimits {
  if (account.disconnected) return NO_MODEL_LIMITS;
  const windows = splitWindowRows(account.windows).modelLimits;
  if (windows.length === 0) return NO_MODEL_LIMITS;
  const models = windows.map((window) => {
    const family = window.modelFamily!;
    // The model's lane is its window alone: the account's credits are not known to cover it.
    const own: QuotaAccount = {
      ...account,
      windows: [{ ...window, modelFamily: null }],
      balances: [],
      credits: null,
    };
    const resetsAt = window.resetsAt ? Date.parse(window.resetsAt) : NaN;
    return {
      family,
      name: family.charAt(0).toUpperCase() + family.slice(1),
      window,
      runway: accountRunway(own, now, horizonMs),
      resetsAt: Number.isFinite(resetsAt) ? resetsAt : null,
    };
  });
  const accountOut = outStretches(runway);
  const stretches = models
    .flatMap((model) =>
      outStretches(model.runway).map((stretch) => {
        const { start, end } = joinStretches(stretch, accountOut);
        // Past the week, a stated reset still says when the model returns.
        return { start, end, names: [model.name], resets: [model.resetsAt] };
      }),
    )
    .sort((left, right) => left.start - right.start);
  const merged: typeof stretches = [];
  for (const stretch of stretches) {
    const last = merged[merged.length - 1];
    if (last && stretch.start <= last.end + STRETCH_EPSILON) {
      last.end = Math.max(last.end, stretch.end);
      last.names = [...new Set([...last.names, ...stretch.names])];
      last.resets = [...last.resets, ...stretch.resets];
    } else merged.push({ ...stretch, names: [...stretch.names], resets: [...stretch.resets] });
  }
  const order = models.map((model) => model.name);
  const gaps = merged.map((stretch): ModelGap & { back: string | null } => {
    const names = order.filter((name) => stretch.names.includes(name));
    const back = stretchReturn(stretch, now, horizonMs, timeZone);
    return { start: stretch.start, end: stretch.end, names, label: "", back };
  });
  for (const gap of gaps) {
    const who = joinNames(gap.names);
    if (gap.start <= 0) {
      gap.label = gap.back ? `no ${who} until ${gap.back}` : `no ${who}, back not known`;
    } else {
      const from = formatShortMoment(
        new Date(now + gap.start * horizonMs).toISOString(),
        now,
        timeZone,
        { approximate: true },
      );
      gap.label = gap.back ? `no ${who} from ~${from} to ${gap.back}` : `no ${who} from ~${from}`;
    }
  }
  const chips = models.map((model): ModelChip => {
    if (model.runway.state === "out") {
      const gap = gaps.find((entry) => entry.start <= 0 && entry.names.includes(model.name));
      const back = gap?.back ? `back ${gap.back}` : "back not known";
      const short = gap?.back ? `${model.name} back ${gap.back}` : `${model.name} out`;
      return { family: model.family, text: `${model.name} out · ${back}`, short, tone: "danger" };
    }
    const left = Math.round(model.window.remaining);
    const runsOut = model.runway.events.find((event) => event.kind === "runsOut");
    const when = runsOut
      ? formatShortMoment(runsOut.time, now, timeZone, { approximate: true })
      : null;
    const text = when ? `${model.name} ${left}% · out ~${when}` : `${model.name} ${left}%`;
    const tone = deriveTone(100 - left) === "default" ? "default" : "warning";
    return { family: model.family, text, short: text, tone };
  });
  return {
    chips,
    gaps: gaps.map(({ back: _back, ...gap }) => gap),
    models: models.map(({ family, name, runway: lane }) => ({ family, name, runway: lane })),
  };
}

/** Stretches closer than this, as a fraction of the week, are one. */
const STRETCH_EPSILON = 1e-9;

interface Stretch {
  start: number;
  end: number;
}

/**
 * Where a lane is out, as whole stretches. One that the pace reaches starts at the run-out mark,
 * where its label says it does, not where the level first rounds to nothing just before.
 */
function outStretches(runway: Runway): Stretch[] {
  const stretches: Stretch[] = [];
  for (const segment of runway.segments) {
    if (segment.state !== "out") continue;
    const last = stretches[stretches.length - 1];
    if (last && segment.start <= last.end + STRETCH_EPSILON) last.end = segment.end;
    else stretches.push({ start: segment.start, end: segment.end });
  }
  for (const event of runway.events) {
    if (event.kind !== "runsOut" || event.after !== "out") continue;
    const stretch = stretches.find((entry) => entry.start <= event.at && event.at < entry.end);
    if (stretch) stretch.start = event.at;
  }
  return stretches;
}

/** A model's stretch grown by every account stretch it overlaps or touches. */
function joinStretches(stretch: Stretch, accountOut: readonly Stretch[]): Stretch {
  const joined = { ...stretch };
  for (const other of accountOut) {
    if (
      other.start <= joined.end + STRETCH_EPSILON &&
      other.end >= joined.start - STRETCH_EPSILON
    ) {
      joined.start = Math.min(joined.start, other.start);
      joined.end = Math.max(joined.end, other.end);
    }
  }
  return joined;
}

/**
 * When a stretch ends, in words, or null when nothing says. Inside the week the end is known.
 * At the week's edge it is known only when every model in it has a stated reset past the week.
 */
function stretchReturn(
  stretch: Stretch & { resets: (number | null)[] },
  now: number,
  horizonMs: number,
  timeZone?: string,
): string | null {
  if (stretch.end < 1 - STRETCH_EPSILON) {
    return formatShortMoment(new Date(now + stretch.end * horizonMs).toISOString(), now, timeZone);
  }
  const resets = stretch.resets;
  if (resets.some((reset) => reset === null || reset <= now + horizonMs)) return null;
  return formatDay(new Date(Math.max(...(resets as number[]))).toISOString(), timeZone);
}

/** "Fable", "Opus or Fable", "Opus, Sonnet or Fable". */
function joinNames(names: readonly string[]): string {
  if (names.length <= 1) return names[0] ?? "";
  return `${names.slice(0, -1).join(", ")} or ${names[names.length - 1]}`;
}

/** One label under the lane: where it belongs and what it says. */
export interface LaneLabel {
  /** Fraction of the horizon the label is anchored to. */
  at: number;
  parts: { text: string; tone?: "warning" | "danger" | "muted" }[];
}

/**
 * The words under a lane, one label per mark: "runs out ~Wed 9 AM", "back Sun 8:00 AM". Windows
 * are named when more than one reset is marked. A lane with no marks says the one thing it can:
 * a reset past the week, or why there is nothing to draw.
 */
export function runwayLabels(
  account: QuotaAccount,
  runway: Runway,
  now: number,
  timeZone?: string,
): LaneLabel[] {
  if (runway.events.length === 0) {
    if (account.disconnected || runway.state === "unknown") {
      const fallback = account.disconnected ? "Account disconnected" : "Usage unavailable";
      return [{ at: 0, parts: [{ text: account.status ?? fallback, tone: "muted" }] }];
    }
    if (runway.laterReset) {
      return [{ at: 1, parts: [{ text: `resets ${formatDay(runway.laterReset, timeZone)}` }] }];
    }
    return [];
  }
  const several = runway.events.filter((event) => event.kind === "reset").length > 1;
  return runway.events.map((event): LaneLabel => {
    if (event.kind === "runsOut") {
      const when = formatShortMoment(event.time, now, timeZone, { approximate: true });
      return event.after === "credits"
        ? { at: event.at, parts: [{ text: `on credits ~${when}` }] }
        : { at: event.at, parts: [{ text: `runs out ~${when}`, tone: "warning" }] };
    }
    const when = formatShortMoment(event.time, now, timeZone);
    if (event.after === "unknown") {
      return {
        at: event.at,
        parts: [{ text: `limit lifts ${when}` }, { text: ", then not known", tone: "muted" }],
      };
    }
    if (event.before === "credits") return { at: event.at, parts: [{ text: `plan back ${when}` }] };
    if (event.before === "out") return { at: event.at, parts: [{ text: `back ${when}` }] };
    const verb = several && event.window ? `${event.window} resets` : "resets";
    return { at: event.at, parts: [{ text: `${verb} ${when}` }] };
  });
}

/**
 * Where now sits on the quotas card's lane: the middle, so half the week is recorded behind it
 * and half is projected ahead. The footer's cells keep now at their left edge.
 */
export const LANE_NOW = 0.5;

/** A recorded level behind now. */
export interface RunwayPastPoint {
  /** Fraction of the horizon before now, so zero or negative. */
  at: number;
  /** Percent left. */
  level: number;
  /** No reading joins this point to the one before it: the line breaks here. */
  gap?: boolean;
}

type Recorded = QuotaWindowRow["history"];

/**
 * Used percent just before and at `t`. Usage only falls at a reset, so a fall between two
 * samples is held at the earlier reading and drops at the later one: a step, not a slope.
 */
function usedAround(history: Recorded, t: number): { before: number; after: number } | null {
  if (!history.length || t < history[0]!.at) return null;
  let index = 0;
  while (index + 1 < history.length && history[index + 1]!.at <= t) index += 1;
  const here = history[index]!;
  if (here.at === t) {
    const previous = history[index - 1];
    return {
      before: previous && here.used < previous.used ? previous.used : here.used,
      after: here.used,
    };
  }
  const next = history[index + 1];
  if (!next || next.used < here.used) return { before: here.used, after: here.used };
  const used = here.used + ((next.used - here.used) * (t - here.at)) / (next.at - here.at);
  return { before: used, after: used };
}

/**
 * What the account had left over the stretch of lane behind now, oldest first, from the usage
 * the host recorded. Like the projection, the level is the lowest of the windows that stop
 * ordinary work. It starts where recording does, so a host that has recorded for a day draws a
 * day, and ends at the present reading so the two halves of the lane meet at now.
 */
export function accountPast(
  account: QuotaAccount,
  runway: Runway,
  now: number,
  horizonMs = RUNWAY_HORIZON_MS,
  origin = LANE_NOW,
): RunwayPastPoint[] {
  const begin = now - origin * horizonMs;
  const recorded = account.windows
    .filter((window) => !window.separate && window.history.length > 0)
    .map((window) => window.history);
  if (!recorded.length) return [];
  const times = new Set<number>();
  for (const history of recorded) {
    // Recording older than the lane still says what was left where the lane begins.
    if (history[0]!.at < begin) times.add(begin);
    for (const point of history) if (point.at >= begin && point.at <= now) times.add(point.at);
  }
  const points: RunwayPastPoint[] = [];
  for (const t of [...times].sort((left, right) => left - right)) {
    let before: number | null = null;
    let after: number | null = null;
    for (const history of recorded) {
      const used = usedAround(history, t);
      if (!used) continue;
      before = Math.min(before ?? 100, 100 - used.before);
      after = Math.min(after ?? 100, 100 - used.after);
    }
    if (before === null || after === null) continue;
    const at = (t - now) / horizonMs;
    points.push({ at, level: Math.max(0, before) });
    if (Math.abs(after - before) > 0.5) points.push({ at, level: Math.max(0, after) });
  }
  const present = runway.segments[0];
  if (points.length && present && present.state !== "unknown") {
    points.push({ at: 0, level: present.from });
  }
  return points;
}

const STATE_TEXT: Record<RunwayState, string> = {
  capacity: "plan capacity",
  low: "running low",
  critical: "nearly out",
  credits: "prepaid credits",
  out: "out of quota",
  unknown: "unknown",
};

/** The lane read aloud: "prepaid credits until Tue 10:36 PM, then plan capacity". */
export function runwayDescription(
  runway: Runway,
  now: number,
  horizonMs = RUNWAY_HORIZON_MS,
  timeZone?: string,
): string {
  const spans: { state: RunwayState; end: number }[] = [];
  for (const segment of runway.segments) {
    const last = spans[spans.length - 1];
    if (last && last.state === segment.state) last.end = segment.end;
    else spans.push({ state: segment.state, end: segment.end });
  }
  return spans
    .map((span) => {
      if (span.end >= 1) return STATE_TEXT[span.state];
      const until = new Date(now + span.end * horizonMs).toISOString();
      return `${STATE_TEXT[span.state]} until ${formatShortMoment(until, now, timeZone)}`;
    })
    .join(", then ");
}
