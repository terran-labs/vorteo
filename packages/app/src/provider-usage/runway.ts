import { formatAmount } from "./format";
import type { QuotaAccount, QuotaWindowRow } from "./global-quota";
import { deriveTone } from "./tone";

export const RUNWAY_HORIZON_MS = 7 * 24 * 60 * 60 * 1000;

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
const WEEK_MS = 7 * DAY_MS;
/** The daemon's guard in `paceProjection`: earlier in a window a few requests swing the rate. */
const PACE_MIN_ELAPSED_SHARE = 0.1;
const PACE_MIN_ELAPSED_MS = 15 * 60_000;
/** Windows that reset together report moments a few seconds apart. */
const RESET_CLUSTER_MS = 60_000;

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
 * A window's length from its label, which the daemon derives from the provider's own duration,
 * then from its ID. Codex keeps stable primary/secondary IDs even when their durations change,
 * so the label wins. Null when neither says: a guessed length would draw a made-up pace.
 */
export function quotaWindowLengthMs(window: Pick<QuotaWindowRow, "id" | "label">): number | null {
  if (window.label.startsWith("Weekly")) return WEEK_MS;
  if (window.label === "Daily") return DAY_MS;
  if (window.label === "Session") return 5 * HOUR_MS;
  const duration = /^(\d+)-(day|hour|minute|second)$/.exec(window.label);
  if (duration) {
    const units: Record<string, number> = {
      day: DAY_MS,
      hour: HOUR_MS,
      minute: 60_000,
      second: 1000,
    };
    const length = Number(duration[1]) * units[duration[2]!]!;
    if (length > 0 && Number.isFinite(length)) return length;
  }
  if (window.id === "five_hour" || window.id === "session") return 5 * HOUR_MS;
  if (window.id === "weekly" || window.id.startsWith("seven_day")) return WEEK_MS;
  return null;
}

/**
 * Projects each account's next week from its windows. A window falls from its current remaining
 * percent at the rate it has been used, until its reset, then counts as full. The daemon's
 * run-out projection sets the rate when there is one; otherwise it is the window's average
 * since it opened, under the daemon's own early-window guard. Only the windows that stop
 * ordinary work count; code review is separate. A reading observed from the account's last
 * limit message becomes unknown after its reset, because nothing says what the other windows
 * hold.
 */
export function accountRunway(
  account: QuotaAccount,
  now: number,
  horizonMs = RUNWAY_HORIZON_MS,
): Runway {
  const allowances = account.disconnected ? [] : accountAllowances(account, now);
  const end = now + horizonMs;
  const resetTimes = uniqueSorted(
    allowances
      .map((entry) => entry.resetsAt)
      .filter((at): at is number => at !== null && at > now && at <= end),
  );
  const segments = laneSegments(allowances, resetTimes, now, end, account);
  const state = segments[0]!.state;
  const waiting = state === "credits" || state === "out";
  // The limit lifts at its reset even when what follows is unknown.
  const recovery = segments.find(
    (segment) => segment.state !== "credits" && segment.state !== "out",
  );
  const returnsAt =
    waiting && recovery ? new Date(now + recovery.start * horizonMs).toISOString() : null;
  const later = allowances
    .map((entry) => entry.resetsAt)
    .filter((at): at is number => at !== null && at > end)
    .sort((left, right) => left - right)[0];
  return {
    segments,
    events: laneEvents(allowances, resetTimes, segments, now, end, account),
    state,
    returnsAt,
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
  const windows = account.windows.filter(
    (window): window is QuotaWindowRow & { remaining: number } =>
      !window.separate && window.remaining !== null,
  );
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
  if (runsOutAt !== null && runsOutAt > now && (resetsAt === null || runsOutAt < resetsAt)) {
    return { ...base, rate: window.remaining / (runsOutAt - now), runsOutAt };
  }
  return { ...base, rate: averageRate(window, resetsAt, now), runsOutAt: null };
}

/**
 * The window's average burn since it opened, as the daemon computes it. Zero when the daemon
 * would not project yet, and when this rate would spend the window before its reset although
 * the daemon reported no run-out: the two disagree, so the length assumed here is wrong.
 */
function averageRate(
  window: QuotaWindowRow & { remaining: number },
  resetsAt: number | null,
  now: number,
): number {
  const length = quotaWindowLengthMs(window);
  if (length === null || resetsAt === null) return 0;
  const untilReset = resetsAt - now;
  if (untilReset <= 0 || untilReset > length) return 0;
  const elapsed = length - untilReset;
  if (elapsed < Math.max(length * PACE_MIN_ELAPSED_SHARE, PACE_MIN_ELAPSED_MS)) return 0;
  const rate = (100 - window.remaining) / elapsed;
  return rate * untilReset >= window.remaining ? 0 : rate;
}

function allowanceLevel(entry: Allowance, t: number, now: number): number {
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
): Probe {
  if (!allowances.length) return { level: null, state: "unknown", fresh: false };
  let level = 100;
  let anyReset = false;
  let untouched = true;
  for (const entry of allowances) {
    const reset = entry.resetsAt !== null && entry.resetsAt <= t;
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
  if (Math.round(level) <= 0) return credits === null ? "out" : "credits";
  // The same percent reads as a warning wherever tone.ts colors usage: 30% left or less.
  const tone = deriveTone(100 - level);
  if (tone === "danger") return "critical";
  return tone === "default" ? "capacity" : "low";
}

/** Levels where a falling window changes how it reads: low, very low, rounds to zero, spent. */
const LEVEL_THRESHOLDS = [30, 10, 0.5, 0];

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
  segments: readonly RunwaySegment[],
  now: number,
  end: number,
  account: Pick<QuotaAccount, "observed" | "credits">,
): RunwayEvent[] {
  return [
    ...resetEvents(allowances, resetTimes, now, end, account),
    ...runOutEvents(allowances, segments, now, end),
  ].sort((left, right) => left.at - right.at);
}

/** A reset earns a mark only when it changes what the account can use. */
function resetEvents(
  allowances: readonly Allowance[],
  resetTimes: readonly number[],
  now: number,
  end: number,
  account: Pick<QuotaAccount, "observed" | "credits">,
): RunwayEvent[] {
  const events: RunwayEvent[] = [];
  for (const at of resetTimes) {
    const before = probeAt(allowances, at - RESET_CLUSTER_MS, now, account);
    // A reset exactly at the horizon has no stretch after it; what follows is a full allowance.
    const after = at >= end ? null : probeAt(allowances, at, now, account);
    if (after && !resetChanges(before, after)) continue;
    const resetting = allowances
      .filter((entry) => entry.resetsAt !== null && inCluster(entry.resetsAt, at))
      .sort((left, right) => left.remaining - right.remaining)[0];
    events.push({
      kind: "reset",
      at: (at - now) / (end - now),
      time: new Date(at).toISOString(),
      window: resetting?.label ?? null,
      before: before.state,
      after: after?.state ?? "capacity",
    });
  }
  return events;
}

function inCluster(resetsAt: number, at: number): boolean {
  return at - resetsAt >= 0 && at - resetsAt < RESET_CLUSTER_MS;
}

function resetChanges(before: Probe, after: Probe): boolean {
  if (before.state !== after.state || before.fresh !== after.fresh) return true;
  return Math.abs((before.level ?? 0) - (after.level ?? 0)) > 0.5;
}

/** Where a falling stretch reaches nothing: the pace has spent the plan before its reset. */
function runOutEvents(
  allowances: readonly Allowance[],
  segments: readonly RunwaySegment[],
  now: number,
  end: number,
): RunwayEvent[] {
  const horizonMs = end - now;
  const events: RunwayEvent[] = [];
  for (let index = 1; index < segments.length; index += 1) {
    const segment = segments[index]!;
    const previous = segments[index - 1]!;
    const spent = segment.state === "out" || segment.state === "credits";
    if (!spent || !isDrawn(previous.state) || previous.to >= previous.from) continue;
    // The stretch turns at the level that rounds to zero; the mark sits where it is truly spent.
    const boundary = now + segment.start * horizonMs;
    const spentAt = allowances
      .filter((entry) => entry.rate > 0 && (entry.resetsAt === null || entry.resetsAt > boundary))
      .map((entry) => entry.runsOutAt ?? now + entry.remaining / entry.rate)
      .filter((at) => at >= boundary)
      .sort((left, right) => left - right)[0];
    const at = Math.min(spentAt ?? boundary, now + segment.end * horizonMs);
    events.push({
      kind: "runsOut",
      at: (at - now) / horizonMs,
      time: new Date(at).toISOString(),
      window: null,
      before: previous.state,
      after: segment.state,
    });
  }
  return events;
}

/**
 * Windows that reset together report moments a few seconds apart; one mark stands for each
 * cluster, at its latest moment so every window in it has reset there.
 */
function uniqueSorted(times: number[]): number[] {
  const sorted = [...times].sort((left, right) => left - right);
  const unique: number[] = [];
  for (const at of sorted) {
    const last = unique.length - 1;
    if (last >= 0 && at - unique[last]! < RESET_CLUSTER_MS) unique[last] = at;
    else unique.push(at);
  }
  return unique;
}

/**
 * Local midnights inside the horizon, for the shared day axis. Each day is labeled at its
 * middle so the name sits over the day it names; a partial day at either end may fall outside.
 */
export function dayTicks(now: number, horizonMs = RUNWAY_HORIZON_MS): DayTick[] {
  const ticks: DayTick[] = [];
  const weekday = new Intl.DateTimeFormat(undefined, { weekday: "short" });
  const day = new Date(now);
  day.setHours(24, 0, 0, 0);
  while (day.getTime() < now + horizonMs) {
    const start = day.getTime();
    day.setDate(day.getDate() + 1);
    ticks.push({
      at: (start - now) / horizonMs,
      center: ((start + day.getTime()) / 2 - now) / horizonMs,
      label: weekday.format(start),
    });
  }
  return ticks;
}

export interface DayTick {
  /** Where the day starts. */
  at: number;
  /** Where the day's label goes. */
  center: number;
  label: string;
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
  const exact = new Date(iso);
  if (!Number.isFinite(exact.getTime())) return null;
  const date = approximate ? new Date(Math.round(exact.getTime() / HOUR_MS) * HOUR_MS) : exact;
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
      const resets = formatShortMoment(account.resetsAt, now, timeZone);
      const left = `${Math.round(account.remaining!)}% left`;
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
      const tones = { capacity: "default", low: "warning", critical: "danger" } as const;
      return {
        strong: `${Math.round(account.remaining!)}%`,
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

/** One label under the lane: where it belongs and what it says. */
export interface LaneLabel {
  /** Fraction of the horizon the label is anchored to. */
  at: number;
  parts: { text: string; tone?: "danger" | "muted" }[];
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
        : { at: event.at, parts: [{ text: `runs out ~${when}`, tone: "danger" }] };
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

/** Marks closer than this read as one moment and share a label. */
const MIN_MARK_GAP = 24;
/** A label may start this far right of its mark before it stops reading as that mark's. */
const MAX_LABEL_DRIFT = 80;

/** Where a label goes: its left edge and width in pixels, and the marks it stands for. */
export interface LaneLabelBox {
  left: number;
  width: number;
  items: number[];
}

/**
 * Places each label under its mark without overlap. A label is centred on its mark and slid
 * inward at the lane's edges. Two that collide first spread apart, the left one ending at its
 * mark and the right one starting at its own. Failing that, the right one moves just past its
 * neighbour when the lane has room, and otherwise the two share one label, joined in order. A
 * label wider than the lane starts at its left edge; the drawing gives a joined one a line per
 * mark instead of truncating it.
 */
export function layoutLaneLabels(
  items: readonly { x: number; width: number }[],
  laneWidth: number,
  { gap = 10, separator = 0 }: { gap?: number; separator?: number } = {},
): LaneLabelBox[] {
  type Mode = "centre" | "start" | "end";
  interface Cluster extends LaneLabelBox {
    mode: Mode;
  }
  const place = (cluster: Cluster) => {
    const marks = cluster.items.map((index) => items[index]!);
    cluster.width =
      marks.reduce((sum, mark) => sum + mark.width, 0) + separator * (marks.length - 1);
    const first = marks[0]!.x;
    let left = first - cluster.width / 2;
    if (marks.length > 1) left = first - 2;
    else if (cluster.mode === "end") left = first - cluster.width + 3;
    else if (cluster.mode === "start") left = first - 3;
    cluster.left = Math.max(0, Math.min(laneWidth - cluster.width, left));
  };
  const clear = (left: Cluster | undefined, right: Cluster | undefined) =>
    !left || !right || right.left >= left.left + left.width + gap;
  const clusters = items
    .map((_, index): Cluster => ({ left: 0, width: 0, items: [index], mode: "centre" }))
    .sort((left, right) => items[left.items[0]!]!.x - items[right.items[0]!]!.x);
  clusters.forEach(place);
  let index = 1;
  while (index < clusters.length) {
    const left = clusters[index - 1]!;
    const right = clusters[index]!;
    if (clear(left, right)) {
      index += 1;
      continue;
    }
    const before = [left.mode, left.left, right.mode, right.left] as const;
    if (left.items.length === 1) left.mode = "end";
    if (right.items.length === 1) right.mode = "start";
    place(left);
    place(right);
    if (clear(left, right) && clear(clusters[index - 2], left)) {
      index += 1;
      continue;
    }
    [left.mode, left.left, right.mode, right.left] = before;
    // A label with room to its neighbour's right stays whole there rather than joining it,
    // as long as its own mark is a distinct one and stays near.
    const pushed = left.left + left.width + gap;
    const mark = items[right.items[0]!]!.x;
    const apart = mark - items[left.items[left.items.length - 1]!]!.x >= MIN_MARK_GAP;
    const near = pushed - mark <= MAX_LABEL_DRIFT;
    if (right.items.length === 1 && apart && near && pushed + right.width <= laneWidth) {
      right.left = pushed;
      index += 1;
      continue;
    }
    clusters.splice(index - 1, 2, {
      left: 0,
      width: 0,
      items: [...left.items, ...right.items],
      mode: "centre",
    });
    place(clusters[index - 1]!);
    // The joined label is wider, so check it against its left neighbour again.
    index = Math.max(1, index - 1);
  }
  return clusters.map(({ left, width, items: marks }) => ({ left, width, items: marks }));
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
