import { clampPct } from "./format";
import {
  claudeModelFamilyOf,
  displayBalanceUnit,
  nextReset,
  poolApplies,
  prepaidBalance,
  PROVIDER_USAGE_DISPLAY_STALE_MS,
  quotaReading,
  splitModelLimits,
  type ClaudeModelFamily,
} from "./quota-reading";
import type {
  ProviderUsage,
  ProviderUsageBalanceUnit,
  ProviderUsageDetail,
  ProviderUsageTone,
  ProviderUsageView,
  ProviderUsageWindow,
} from "./types";

/** One enforced window, drawn as its own bar. */
export interface QuotaWindowRow {
  id: string;
  label: string;
  /** Percent left, or null when the provider omitted it. */
  remaining: number | null;
  resetsAt: string | null;
  /** When the window's pace exhausts it before it resets; null when on track. */
  runsOutAt: string | null;
  /** Percent of the window used per millisecond at its pace; 0 when no pace is known. */
  pace: number;
  /** Visible in the details but independent of this reading, such as code review or a secondary pool. */
  separate: boolean;
  /**
   * The one Claude model family this window limits, such as "fable"; null when it limits the
   * whole account. One model running out leaves the account's other models working.
   */
  modelFamily?: ClaudeModelFamily | null;
  antigravityModelGroup?: ProviderUsageWindow["antigravityModelGroup"];
  /** The window that will stop work first, marked only when there is a choice. */
  limiting: boolean;
  /** The provider's own tone for the window, when it sends one. */
  tone: ProviderUsageTone | null;
  /** A reset changed this window and its new level has not been read; `remaining` may be null. */
  updating?: boolean;
  /** Recorded used percent over time, oldest first; empty from daemons without history. */
  history: { at: number; used: number }[];
}

export interface QuotaBalanceRow {
  id: string;
  label: string;
  unit: ProviderUsageBalanceUnit;
  remaining: number | null;
  /** Only balances with a known limit get a bar. */
  limit: number | null;
  resetsAt: string | null;
}

/** One account's quota as the sidebar card shows it. */
export interface QuotaAccount {
  providerId: string;
  name: string;
  plan: string | null;
  source: string | null;
  /** Agents currently running on this account. */
  running: number;
  windows: QuotaWindowRow[];
  /** Only individual model limits were reported, so a thread must select its own family. */
  familyOnly?: boolean;
  balances: QuotaBalanceRow[];
  details: ProviderUsageDetail[];
  /** The limiting window's remaining percent, else a capped balance's, else null. */
  remaining: number | null;
  /** When the limiting window resets, else the account's next known reset. */
  resetsAt: string | null;
  /** Prepaid credit that keeps work going once the plan is spent. */
  credits: number | null;
  /** The reading comes from the account's last limit message, not a live usage source. */
  observed: boolean;
  /** Why usage is missing or old; null when the reading is current. */
  status: string | null;
  failing: boolean;
  disconnected: boolean;
  /** A reset was applied and the provider has not reported the new balances yet. */
  updating?: boolean;
  fetchedAt: string | null;
  /** Failing, nearly out, or on pace to run out before a reset. */
  attention: boolean;
}

/** Remaining below this counts as constrained and sorts with failing accounts. */
export const LOW_QUOTA_PCT = 15;

/**
 * Every account that reports usage or a problem, those needing attention first, then the
 * least remaining. Providers with no usage source and no problem have nothing to show.
 */
export function quotaAccounts(view: ProviderUsageView, now: number): QuotaAccount[] {
  if (view.kind !== "ready") return [];
  const running = view.payload.workerActivity?.runningByProvider ?? {};
  const accounts: QuotaAccount[] = [];
  for (const provider of view.payload.providers) {
    const account = quotaAccount(view, provider, running[provider.providerId] ?? 0, now);
    if (account) accounts.push(account);
  }
  return accounts.sort(compareAccounts);
}

function quotaAccount(
  view: Extract<ProviderUsageView, { kind: "ready" }>,
  provider: ProviderUsage,
  running: number,
  now: number,
): QuotaAccount | null {
  // The account's own reading: a model's lower limit is drawn beside it, not as the account's.
  const reading = quotaReading(view, provider.providerId, now);
  const disconnected = Boolean(reading.authRecovery);
  const failing = disconnected || provider.status === "error";
  // With no shared limit, use the badge's family choice, including unknown for partial reports.
  const familyOnly = !reading.accountWindow && reading.modelLimits.length > 0;
  const windows = windowRows(
    provider,
    now,
    view.paceForecast === true,
    familyOnly ? (reading.window?.claudeModelFamily ?? null) : undefined,
  );
  const balances = balanceRows(provider);
  if (!failing && provider.status === "unavailable" && !windows.length && !balances.length)
    return null;
  const remaining = limitingRemaining(windows, balances);
  const pacing = windows.some((window) => !window.separate && window.runsOutAt !== null);
  return {
    providerId: provider.providerId,
    name: provider.displayName,
    plan: provider.planLabel ?? null,
    source: provider.sourceLabel ?? null,
    running,
    windows,
    familyOnly,
    balances,
    details: provider.details ?? [],
    remaining,
    ...runwayInputs(reading, provider),
    status: failing
      ? (reading.statusLabel ?? provider.error ?? "Usage unavailable")
      : healthyStatus(reading, remaining),
    failing,
    disconnected,
    updating: provider.resetAppliedAt !== undefined,
    fetchedAt: provider.fetchedAt ?? null,
    attention: failing || pacing || (remaining !== null && remaining < LOW_QUOTA_PCT),
  };
}

/** What the runway lane needs from the shared reading, so the card follows its rules. */
function runwayInputs(
  reading: ReturnType<typeof quotaReading>,
  provider: ProviderUsage,
): Pick<QuotaAccount, "resetsAt" | "credits" | "observed"> {
  return {
    resetsAt: reading.window?.resetsAt ?? nextReset(provider)?.resetsAt ?? null,
    credits: prepaidBalance(provider)?.remaining ?? null,
    observed: reading.observed,
  };
}

/**
 * The shared reading only recognises windows that state a remaining percent, so a window
 * reporting just its used percent must not be called missing here.
 */
function healthyStatus(
  reading: ReturnType<typeof quotaReading>,
  remaining: number | null,
): string | null {
  if (reading.window || remaining === null) return reading.statusLabel;
  return null;
}

/** How many accounts need attention. */
export function attentionCount(accounts: readonly QuotaAccount[]): number {
  return accounts.filter((account) => account.attention).length;
}

function windowRemaining(window: ProviderUsageWindow): number | null {
  let value: number | null = null;
  if (typeof window.remainingPct === "number") value = window.remainingPct;
  else if (typeof window.usedPct === "number") value = 100 - window.usedPct;
  return value !== null && Number.isFinite(value) ? clampPct(value) : null;
}

function windowRows(
  usage: ProviderUsage,
  now: number,
  forecasts: boolean,
  fallbackFamily?: ClaudeModelFamily | null,
): QuotaWindowRow[] {
  const rows = usage.windows.map((window): QuotaWindowRow => {
    const remaining = windowRemaining(window);
    return {
      id: window.id,
      label: window.label,
      remaining,
      resetsAt: window.resetsAt ?? null,
      ...(forecasts
        ? forecastPace(window, remaining, now)
        : // COMPAT(providerUsageForecast): hosts that do not forecast; remove after 2027-06-06.
          legacyPace(window, remaining, now)),
      separate: !poolApplies(window, undefined, fallbackFamily),
      modelFamily: window.claudeModelFamily ?? null,
      antigravityModelGroup: window.antigravityModelGroup,
      limiting: false,
      tone: window.tone ?? null,
      updating: window.updating === true,
      history: (window.history ?? []).flatMap((point) => {
        const at = Date.parse(point.at);
        return Number.isFinite(at) ? [{ at, used: point.usedPct }] : [];
      }),
    };
  });
  const enforced = accountWideWindows(rows);
  if (enforced.length > 1) {
    const lowest = enforced.reduce((low, row) => (row.remaining! < low.remaining! ? row : low));
    lowest.limiting = true;
  }
  return rows;
}

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
const WEEK_MS = 7 * DAY_MS;

function parseTime(iso: string | null | undefined): number | null {
  const parsed = iso ? Date.parse(iso) : NaN;
  return Number.isFinite(parsed) ? parsed : null;
}

type WindowPace = Pick<QuotaWindowRow, "runsOutAt" | "pace">;

/** The lane reads a level below this as empty; see `runwayState`. */
const EMPTY_BELOW_PCT = 0.5;

/**
 * The host's forecast is the only pace: its run-out is the one the lane marks and the row names,
 * and a window it has no pace for stays level. A forecast that lasts never draws a run-out: the
 * slope stops short of the level the lane reads as empty at the reset.
 */
function forecastPace(
  window: ProviderUsageWindow,
  remaining: number | null,
  now: number,
): WindowPace {
  const forecast = window.forecast;
  if (!forecast || remaining === null || remaining <= 0) return { runsOutAt: null, pace: 0 };
  const resetsAt = parseTime(window.resetsAt);
  const runsOutAt = parseTime(forecast.runsOutAt);
  if (runsOutAt !== null && runsOutAt > now && (resetsAt === null || runsOutAt < resetsAt)) {
    return { runsOutAt: forecast.runsOutAt, pace: remaining / (runsOutAt - now) };
  }
  const pace = Math.max(0, forecast.pctPerHour) / HOUR_MS;
  if (resetsAt === null || resetsAt <= now) return { runsOutAt: null, pace };
  const lasts = Math.max(0, remaining - EMPTY_BELOW_PCT) / (resetsAt - now);
  return { runsOutAt: null, pace: Math.min(pace, lasts) };
}

/** A projection that has already passed is stale, not a warning. */
function upcoming(iso: string | null | undefined, now: number): string | null {
  const at = parseTime(iso);
  return at !== null && at > now ? iso! : null;
}

/** The daemon's guard in `paceProjection`: earlier in a window a few requests swing the rate. */
const PACE_MIN_ELAPSED_SHARE = 0.1;
const PACE_MIN_ELAPSED_MS = 15 * 60_000;

/**
 * Before hosts forecast: the daemon's run-out sets the pace when there is one; otherwise it is
 * the window's average since it opened, under the daemon's own early-window guard.
 */
function legacyPace(
  window: ProviderUsageWindow,
  remaining: number | null,
  now: number,
): WindowPace {
  const runsOutAt = upcoming(window.runsOutAt, now);
  if (remaining === null || remaining <= 0) return { runsOutAt, pace: 0 };
  const resetsAt = parseTime(window.resetsAt);
  const runsOut = parseTime(runsOutAt);
  if (runsOut !== null && (resetsAt === null || runsOut < resetsAt)) {
    return { runsOutAt, pace: remaining / (runsOut - now) };
  }
  return { runsOutAt, pace: averagePace(window, remaining, resetsAt, now) };
}

/**
 * The window's average burn since it opened, as the daemon computes it. Zero when the daemon
 * would not project yet, and when this rate would spend the window before its reset although
 * the daemon reported no run-out: the two disagree, so the length assumed here is wrong.
 */
function averagePace(
  window: ProviderUsageWindow,
  remaining: number,
  resetsAt: number | null,
  now: number,
): number {
  const length = quotaWindowLengthMs(window);
  if (length === null || resetsAt === null) return 0;
  const untilReset = resetsAt - now;
  if (untilReset <= 0 || untilReset > length) return 0;
  const elapsed = length - untilReset;
  if (elapsed < Math.max(length * PACE_MIN_ELAPSED_SHARE, PACE_MIN_ELAPSED_MS)) return 0;
  const rate = (100 - remaining) / elapsed;
  return rate * untilReset >= remaining ? 0 : rate;
}

/**
 * A window's length from its label, which the daemon derives from the provider's own duration,
 * then from its ID. Codex keeps stable primary/secondary IDs even when their durations change,
 * so the label wins. Null when neither says: a guessed length would draw a made-up pace.
 */
export function quotaWindowLengthMs(
  window: Pick<ProviderUsageWindow, "id" | "label">,
): number | null {
  if (window.label.startsWith("Weekly")) return WEEK_MS;
  if (/^Daily(?:\s|$|·)/u.test(window.label)) return DAY_MS;
  if (/^Session(?:\s|$|·)/u.test(window.label)) return 5 * HOUR_MS;
  const duration = /^(\d+)-(day|hour|minute|second)(?:\s|$|·)/u.exec(window.label);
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

function balanceRows(usage: ProviderUsage): QuotaBalanceRow[] {
  return (usage.balances ?? []).map((balance) => {
    const limit = typeof balance.limit === "number" && balance.limit > 0 ? balance.limit : null;
    let remaining = typeof balance.remaining === "number" ? balance.remaining : null;
    if (remaining === null && limit !== null && typeof balance.used === "number")
      remaining = limit - balance.used;
    return {
      id: balance.id,
      label: balance.label,
      unit: displayBalanceUnit(usage.providerId, balance),
      remaining,
      limit,
      resetsAt: balance.resetsAt ?? null,
    };
  });
}

type ReadRow = QuotaWindowRow & { remaining: number };

/**
 * The account's windows split by the shared per-model rule: those that stop ordinary work on the
 * whole account, and each model's own lower limit. Code review and windows without a percent
 * left take no part.
 */
export function splitWindowRows(windows: readonly QuotaWindowRow[]) {
  const enforced = windows.filter(
    (window): window is ReadRow => !window.separate && window.remaining !== null,
  );
  return splitModelLimits(enforced, (window) => ({
    family: window.modelFamily,
    left: window.remaining,
    resetsAt: window.resetsAt,
  }));
}

/** The windows that stop ordinary work on the whole account, with a reported percent left. */
export function accountWideWindows(windows: readonly QuotaWindowRow[]): ReadRow[] {
  return splitWindowRows(windows).accountWide;
}

/**
 * Filters an account's account-wide windows to its weekly (longer than 24h) windows when any
 * exist, so visual usage charts always plot weekly capacity instead of dipping to a 5-hour burst
 * window. Falls back to the account unchanged when no weekly window is reported, and preserves
 * model-specific windows so dashed model overlays still render.
 */
export function weeklyChartAccount(account: QuotaAccount): QuotaAccount {
  const wide = account.windows.filter((window) => !window.separate && !window.modelFamily);
  const weeklyWide = wide.filter((window) => {
    if (window.remaining === null) return false;
    const length = quotaWindowLengthMs(window);
    return length !== null && length > DAY_MS;
  });
  if (weeklyWide.length === 0 || weeklyWide.length === wide.length) return account;
  const kept = new Set(weeklyWide);
  const nextWindows = account.windows.filter(
    (window) => window.separate || Boolean(window.modelFamily) || kept.has(window),
  );
  const remaining = limitingRemaining(nextWindows, account.balances);
  const limiting = accountWideWindows(nextWindows).find((row) => row.remaining === remaining);
  return {
    ...account,
    windows: nextWindows,
    remaining,
    resetsAt: limiting?.resetsAt ?? null,
  };
}

function limitingRemaining(
  windows: readonly QuotaWindowRow[],
  balances: readonly QuotaBalanceRow[],
): number | null {
  const enforced = accountWideWindows(windows);
  if (enforced.length) return Math.min(...enforced.map((window) => window.remaining!));
  const capped = balances.find((balance) => balance.limit !== null && balance.remaining !== null);
  return capped ? clampPct((100 * capped.remaining!) / capped.limit!) : null;
}

/** Scope the thread's runway and reset together, leaving the account list unchanged. */
export function accountForModel(account: QuotaAccount, model?: string | null): QuotaAccount {
  if (!model?.trim()) return account;
  if (!account.familyOnly && !account.windows.some((row) => row.antigravityModelGroup))
    return account;
  const family = account.familyOnly ? claudeModelFamilyOf(model) : undefined;
  // A pool that is separate on the account can be the thread's only allowance.
  const scoped: QuotaWindowRow[] = [];
  for (const row of account.windows) {
    const tags = {
      id: row.id,
      antigravityModelGroup: row.antigravityModelGroup,
      claudeModelFamily: row.modelFamily ?? undefined,
    };
    if (!poolApplies(tags, model, family)) continue;
    scoped.push(row.separate ? { ...row, separate: false } : row);
  }
  if (
    scoped.every((row, i) => row === account.windows[i]) &&
    scoped.length === account.windows.length
  )
    return account;
  const remaining = limitingRemaining(scoped, account.balances);
  const limiting = accountWideWindows(scoped).find((row) => row.remaining === remaining);
  return { ...account, windows: scoped, remaining, resetsAt: limiting?.resetsAt ?? null };
}

function compareAccounts(left: QuotaAccount, right: QuotaAccount): number {
  if (left.failing !== right.failing) return left.failing ? -1 : 1;
  if (left.attention !== right.attention) return left.attention ? -1 : 1;
  const leftRemaining = left.remaining ?? Number.POSITIVE_INFINITY;
  const rightRemaining = right.remaining ?? Number.POSITIVE_INFINITY;
  if (leftRemaining !== rightRemaining) return leftRemaining - rightRemaining;
  return left.name.localeCompare(right.name);
}

export interface QuotaFreshness {
  stale: boolean;
  label: string;
}

/**
 * "Live · oldest reading 40s ago" while readings are current, "Stale · oldest reading 12m ago"
 * once one passes the shared display threshold or the last refresh failed.
 *
 * The age is the oldest healthy reading's, not the list's. The Host stamps the list when it
 * assembles it, even from readings it reused while an account was rate-limited or between polls,
 * so the list's own time only says the Host answered and read "0s ago" on nearly every poll.
 */
export function quotaFreshness(view: ProviderUsageView, now: number): QuotaFreshness | null {
  if (view.kind !== "ready") return null;
  const age = now - oldestReadingAt(view.payload);
  if (!Number.isFinite(age)) return null;
  const stale = age > PROVIDER_USAGE_DISPLAY_STALE_MS || Boolean(view.refreshError);
  return { stale, label: `${stale ? "Stale" : "Live"} · oldest reading ${formatAge(age)}` };
}

/**
 * When the oldest reading on show was taken. An account that is failing or disconnected says so
 * on its own row, so it does not age the whole list; one that reports no time of its own counts
 * as read when the list was assembled.
 */
function oldestReadingAt(payload: { fetchedAt: string; providers: readonly ProviderUsage[] }) {
  let oldest = Date.parse(payload.fetchedAt);
  for (const provider of payload.providers) {
    if (provider.status !== "available" || provider.authRecovery || provider.refreshError) continue;
    const readAt = provider.fetchedAt ? Date.parse(provider.fetchedAt) : NaN;
    if (Number.isFinite(readAt) && readAt < oldest) oldest = readAt;
  }
  return oldest;
}

function formatAge(ms: number): string {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  if (seconds < 60) return `${seconds}s ago`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  return `${Math.floor(hours / 24)}d ago`;
}
