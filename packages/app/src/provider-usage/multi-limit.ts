import type { AccountOrderRowStatus, AccountOrderStatus } from "@getpaseo/protocol/account-order";
import { formatAmount } from "./format";
import {
  accountForModel,
  accountWideWindows,
  quotaWindowLengthMs,
  type QuotaAccount,
  type QuotaBalanceRow,
  type QuotaWindowRow,
} from "./global-quota";
import { claudeModelFamilyOf } from "./quota-reading";
import {
  accountRunway,
  formatShortMoment,
  modelLimits,
  RUNWAY_HORIZON_MS,
  runwaySummary,
  type Runway,
} from "./runway";
import { deriveTone } from "./tone";

const DAY_MS = 24 * 60 * 60 * 1000;
const HOUR_MS = 60 * 60 * 1000;
/** Show a burst window beside weekly when burst is at or below warning or at least this much tighter. */
const BURST_TIGHTER_GAP_PCT = 5;
const BURST_WARNING_PCT = 30;

export type MultiLimitTone = "default" | "warning" | "danger" | "muted";

export interface WindowReading {
  readonly tag: string;
  readonly pctText: string;
  readonly tone: MultiLimitTone;
  readonly detail: string;
}

export interface ModelCapReading {
  readonly family: string;
  readonly name: string;
  readonly valueText: string;
  readonly tone: MultiLimitTone;
  readonly detail: string;
}

export interface BurstNotch {
  readonly remaining: number;
  /** Fraction of the 7-day runway horizon where the short burst window resets. */
  readonly resetFraction: number;
  readonly tone: "warning" | "danger";
}

export interface AccountMultiLimit {
  readonly kind: "quiet" | "dual" | "credits" | "out" | "unknown";
  readonly quietText?: string;
  readonly quietTone?: MultiLimitTone;
  readonly burst?: WindowReading;
  readonly weekly?: WindowReading;
  readonly creditsText?: string;
  readonly creditsTone?: MultiLimitTone;
  /** When a used-up account is back; null when no reset is known. */
  readonly outUntil?: string | null;
  readonly modelCap: ModelCapReading | null;
  readonly burstNotch: BurstNotch | null;
  readonly tooltipTitle: string;
  readonly tooltipDescription: string;
}

function limitTone(remaining: number): MultiLimitTone {
  if (remaining <= 0) return "danger";
  return deriveTone(100 - remaining) === "default" ? "default" : "warning";
}

function formatPctText(remaining: number): string {
  const rounded = Math.round(remaining);
  if (remaining > 0 && rounded === 0) return "<1%";
  return `${rounded}%`;
}

export function shortWindowTag(window: Pick<QuotaWindowRow, "id" | "label">): string {
  const length = quotaWindowLengthMs(window);
  if (length !== null) {
    if (length >= DAY_MS) return `${Math.round(length / DAY_MS)}d`;
    if (length >= HOUR_MS) return `${Math.round(length / HOUR_MS)}h`;
    return `${Math.max(1, Math.round(length / 60_000))}m`;
  }
  if (window.id === "five_hour" || window.id === "session") return "5h";
  if (window.id === "weekly" || window.id.startsWith("seven_day")) return "7d";
  return window.label;
}

/**
 * The tag a row's text leads with, and only for a window shorter than a day: "5h". An account's
 * long allowance, weekly for every provider so far, is what a row is about unless it says
 * otherwise, so it goes unnamed.
 */
export function burstWindowTag(window: Pick<QuotaWindowRow, "id" | "label">): string | null {
  const length = quotaWindowLengthMs(window);
  if (length !== null) return length >= DAY_MS ? null : shortWindowTag(window);
  if (window.id === "weekly" || window.id.startsWith("seven_day")) return null;
  // A window named only in words, such as "5-hour · Gemini", is still said in short.
  const hours = /^(\d+)-hour\b/.exec(window.label);
  return hours ? `${hours[1]}h` : shortWindowTag(window);
}

type ReadWindow = QuotaWindowRow & { remaining: number };

function pickBurstAndWeekly(windows: readonly ReadWindow[]): {
  burst: ReadWindow | null;
  weekly: ReadWindow | null;
} {
  const shortWindows: ReadWindow[] = [];
  const longWindows: ReadWindow[] = [];
  for (const window of windows) {
    const length = quotaWindowLengthMs(window);
    if (length !== null && length <= DAY_MS) shortWindows.push(window);
    else longWindows.push(window);
  }
  const byLowest = (left: ReadWindow, right: ReadWindow) => left.remaining - right.remaining;
  return {
    burst: shortWindows.sort(byLowest)[0] ?? null,
    weekly: longWindows.sort(byLowest)[0] ?? null,
  };
}

function describeWindow(window: ReadWindow, now: number, timeZone?: string): string {
  const pct = formatPctText(window.remaining);
  const resets = formatShortMoment(window.resetsAt, now, timeZone);
  return resets ? `${window.label} ${pct} left · resets ${resets}` : `${window.label} ${pct} left`;
}

function compactAmount(amount: number, unit: QuotaBalanceRow["unit"]): string {
  const formatted = formatAmount(amount, unit);
  return unit === "usd" ? formatted.replace(/\.00$/, "") : formatted;
}

function formatCompactBalance(balance: QuotaBalanceRow): string {
  if (balance.remaining === null) return "";
  if (balance.limit !== null) {
    const rem = compactAmount(balance.remaining, balance.unit);
    const lim = compactAmount(balance.limit, balance.unit);
    if (balance.unit === "usd") return `${rem}/${lim}`;
    if (balance.unit === "credits") return `${rem}/${lim} cr`;
    return `${rem}/${lim}`;
  }
  const rem = compactAmount(balance.remaining, balance.unit);
  return balance.unit === "credits" ? `${rem} cr` : rem;
}

function describeBalance(balance: QuotaBalanceRow, now: number, timeZone?: string): string {
  const amount = formatCompactBalance(balance);
  const renews = formatShortMoment(balance.resetsAt, now, timeZone);
  return renews
    ? `${balance.label}: ${amount} left · renews ${renews}`
    : `${balance.label}: ${amount} left`;
}

/** A model's limit that a reset may or may not have cleared: neither out nor available yet. */
function updatingModelCap(
  account: QuotaAccount,
  preferredFamily: string | null,
): ModelCapReading | null {
  const window = account.windows.find(
    (entry) =>
      entry.updating &&
      entry.remaining === null &&
      entry.modelFamily &&
      (!preferredFamily || entry.modelFamily === preferredFamily),
  );
  if (!window?.modelFamily) return null;
  const family = window.modelFamily;
  const name = family.charAt(0).toUpperCase() + family.slice(1);
  const text = `${name} updating`;
  return { family, name, valueText: text, tone: "muted", detail: `${text} after reset` };
}

function leftText(account: QuotaAccount, remaining: number): string {
  return `${formatPctText(remaining)} left${account.updating ? " · updating" : ""}`;
}

/** An account-wide limit a reset may have cleared, with no reading of it yet. */
function awaitsReading(account: QuotaAccount): boolean {
  if (account.disconnected) return false;
  return account.windows.some(
    (window) =>
      window.updating && window.remaining === null && !window.separate && !window.modelFamily,
  );
}

function buildModelCap(
  account: QuotaAccount,
  runway: Runway,
  now: number,
  timeZone?: string,
  preferredModelId?: string | null,
): ModelCapReading | null {
  const limits = modelLimits(account, runway, now, timeZone);
  const preferredFamily = claudeModelFamilyOf(preferredModelId);
  const updating = updatingModelCap(account, preferredFamily);
  if (updating) return updating;
  if (preferredFamily) {
    const match = limits.chips.find((chip) => chip.family === preferredFamily);
    if (match) {
      const pctMatch = account.windows.find(
        (w) => w.modelFamily === preferredFamily && w.remaining !== null,
      );
      const valueText =
        pctMatch && pctMatch.remaining! > 0
          ? `${preferredFamily.charAt(0).toUpperCase() + preferredFamily.slice(1)} ${formatPctText(pctMatch.remaining!)}`
          : `${preferredFamily.charAt(0).toUpperCase() + preferredFamily.slice(1)} out`;
      return {
        family: match.family,
        name: preferredFamily.charAt(0).toUpperCase() + preferredFamily.slice(1),
        valueText,
        tone: match.tone,
        detail: match.text,
      };
    }
  }
  const first = limits.chips[0];
  if (!first) return null;
  const displayName = first.family.charAt(0).toUpperCase() + first.family.slice(1);
  const modelWindow = account.windows.find(
    (w) => w.modelFamily === first.family && w.remaining !== null,
  );
  const valueText =
    modelWindow && modelWindow.remaining! > 0
      ? `${displayName} ${formatPctText(modelWindow.remaining!)}`
      : `${displayName} out`;
  return {
    family: first.family,
    name: displayName,
    valueText,
    tone: first.tone,
    detail: first.text,
  };
}

function buildBurstNotch(
  burst: ReadWindow,
  weekly: ReadWindow,
  now: number,
  horizonMs: number,
): BurstNotch | null {
  if (weekly.remaining <= 0 || !burst.resetsAt) return null;
  const resetAt = Date.parse(burst.resetsAt);
  if (!Number.isFinite(resetAt) || resetAt <= now) return null;
  const fraction = Math.max(0.01, Math.min(1, (resetAt - now) / horizonMs));
  return {
    remaining: burst.remaining,
    resetFraction: fraction,
    tone: burst.remaining <= 0 ? "danger" : "warning",
  };
}

function deriveBalanceMultiLimit(
  account: QuotaAccount,
  runway: Runway,
  wide: readonly ReadWindow[],
  modelCap: ModelCapReading | null,
  summary: string,
  now: number,
  timeZone?: string,
): AccountMultiLimit | null {
  const capped =
    wide.length === 0
      ? account.balances.find((balance) => balance.limit !== null && balance.remaining !== null)
      : undefined;
  if (capped && capped.limit !== null && capped.remaining !== null) {
    const remainingPct = Math.max(0, Math.min(100, (100 * capped.remaining) / capped.limit));
    const detail = describeBalance(capped, now, timeZone);
    return {
      kind: "credits",
      creditsText: formatCompactBalance(capped),
      creditsTone: limitTone(remainingPct),
      modelCap,
      burstNotch: null,
      tooltipTitle: account.name,
      tooltipDescription: modelCap ? `${detail}\n${modelCap.detail}` : detail,
    };
  }
  if (runway.state === "credits" && account.credits !== null) {
    const creditBalance = account.balances.find((balance) => balance.remaining !== null);
    const creditsText = creditBalance
      ? formatCompactBalance(creditBalance)
      : `${formatAmount(account.credits, "credits")} cr`;
    return {
      kind: "credits",
      creditsText,
      creditsTone: "muted",
      modelCap,
      burstNotch: null,
      tooltipTitle: account.name,
      tooltipDescription: [summary, ...(modelCap ? [modelCap.detail] : [])].join("\n"),
    };
  }
  return null;
}

function deriveDualMultiLimit(
  account: QuotaAccount,
  wide: readonly ReadWindow[],
  modelCap: ModelCapReading | null,
  now: number,
  horizonMs: number,
  timeZone?: string,
): AccountMultiLimit | null {
  const { burst, weekly } = pickBurstAndWeekly(wide);
  if (!burst || !weekly || weekly.remaining <= 0) return null;
  const isTighter =
    burst.remaining <= BURST_WARNING_PCT ||
    burst.remaining <= weekly.remaining - BURST_TIGHTER_GAP_PCT;
  if (!isTighter) return null;
  const burstDetail = describeWindow(burst, now, timeZone);
  const weeklyDetail = describeWindow(weekly, now, timeZone);
  return {
    kind: "dual",
    burst: {
      tag: shortWindowTag(burst),
      pctText: formatPctText(burst.remaining),
      tone: limitTone(burst.remaining),
      detail: burstDetail,
    },
    weekly: {
      tag: shortWindowTag(weekly),
      pctText: formatPctText(weekly.remaining),
      tone: limitTone(weekly.remaining),
      detail: weeklyDetail,
    },
    modelCap,
    burstNotch: buildBurstNotch(burst, weekly, now, horizonMs),
    tooltipTitle: account.name,
    tooltipDescription: [burstDetail, weeklyDetail, ...(modelCap ? [modelCap.detail] : [])].join(
      "\n",
    ),
  };
}

/**
 * Classifies one account's active limits across 5-hour burst, 7-day weekly, model-specific caps,
 * prepaid/USD credits, and outage/waiting states. Healthy accounts stay quiet ("88% left"); dual
 * burst + weekly windows appear only when the short burst window is meaningfully tighter than weekly.
 */
export function deriveAccountMultiLimit(
  source: QuotaAccount,
  sourceRunway: Runway,
  now: number,
  options?: { timeZone?: string; activeModelId?: string | null; horizonMs?: number },
): AccountMultiLimit {
  const timeZone = options?.timeZone;
  const horizonMs = options?.horizonMs ?? RUNWAY_HORIZON_MS;
  const account = accountForModel(source, options?.activeModelId);
  const runway = account === source ? sourceRunway : accountRunway(account, now, horizonMs);
  const modelCap = buildModelCap(account, runway, now, timeZone, options?.activeModelId);
  const summary = runwaySummary(account, runway, now, timeZone);

  if (awaitsReading(account)) {
    return {
      kind: "quiet",
      quietText: "Updating",
      quietTone: "muted",
      modelCap,
      burstNotch: null,
      tooltipTitle: account.name,
      tooltipDescription: account.status ?? summary,
    };
  }

  if (account.disconnected || runway.state === "unknown") {
    return {
      kind: "unknown",
      modelCap: null,
      burstNotch: null,
      tooltipTitle: account.name,
      tooltipDescription: summary,
    };
  }

  const wide = accountWideWindows(account.windows);
  const balanceLimit = deriveBalanceMultiLimit(
    account,
    runway,
    wide,
    modelCap,
    summary,
    now,
    timeZone,
  );
  if (balanceLimit) return balanceLimit;

  const dualLimit = deriveDualMultiLimit(account, wide, modelCap, now, horizonMs, timeZone);
  if (dualLimit) return dualLimit;

  if (runway.state === "out") {
    return {
      kind: "out",
      outUntil: formatShortMoment(runway.returnsAt, now, timeZone),
      modelCap,
      burstNotch: null,
      tooltipTitle: account.name,
      tooltipDescription: [summary, ...(modelCap ? [modelCap.detail] : [])].join("\n"),
    };
  }

  const remaining = runway.segments[0]?.from ?? account.remaining ?? 0;
  const tooltipLines = [
    ...wide.map((window) => describeWindow(window, now, timeZone)),
    ...(modelCap ? [modelCap.detail] : []),
  ];
  return {
    kind: "quiet",
    quietText: leftText(account, remaining),
    quietTone: limitTone(remaining),
    modelCap,
    burstNotch: null,
    tooltipTitle: account.name,
    tooltipDescription: tooltipLines.length > 0 ? tooltipLines.join("\n") : summary,
  };
}

export type ProfileRouteNext =
  | {
      readonly kind: "account";
      readonly providerId: string;
      readonly name: string;
      readonly detail: string;
    }
  | { readonly kind: "waiting"; readonly until: string | null }
  | { readonly kind: "stays"; readonly until: string | null };

export interface ProfileRouteSummary {
  readonly activeProviderId: string;
  readonly activeAccountName: string;
  readonly multiLimit: AccountMultiLimit | null;
  readonly next: ProfileRouteNext | null;
  readonly quotaPaused: boolean;
  /** Provider family route for the "Order ›" Settings shortcut, or null when ordering does not apply. */
  readonly orderFamilyId: string | null;
}

function earliestOrderReset(
  rows: readonly AccountOrderRowStatus[],
  accounts: readonly QuotaAccount[],
  now: number,
  timeZone?: string,
): string | null {
  const times = rows
    .map(
      (row) =>
        row.resetsAt ?? accounts.find((a) => a.providerId === row.providerId)?.resetsAt ?? null,
    )
    .filter((iso): iso is string => iso !== null && Number.isFinite(Date.parse(iso)));
  if (times.length === 0) return null;
  const soonest = times.reduce((min, iso) => (Date.parse(iso) < Date.parse(min) ? iso : min));
  return formatShortMoment(soonest, now, timeZone);
}

function resolveOrderRouteNext(
  orderStatus: AccountOrderStatus | null,
  currentProviderId: string,
  accounts: readonly QuotaAccount[],
  now: number,
  timeZone?: string,
): { next: ProfileRouteNext; orderFamilyId: string } | null {
  if (!orderStatus?.enabled) return null;
  const movable = orderStatus.rows.filter((row) => row.movable);
  const currentRow = movable.find((row) => row.providerId === currentProviderId);
  if (!currentRow || movable.length < 2) return null;
  if (currentRow.reason === "resets-soon") {
    return {
      orderFamilyId: "claude",
      next: { kind: "stays", until: formatShortMoment(currentRow.resetsAt, now, timeZone) },
    };
  }
  const destination = orderStatus.rows.find(
    (row) => row.eligible && row.providerId !== currentProviderId,
  );
  const destAccount = destination
    ? accounts.find((account) => account.providerId === destination.providerId)
    : undefined;
  if (destAccount) {
    const destRunway = accountRunway(destAccount, now);
    return {
      orderFamilyId: "claude",
      next: {
        kind: "account",
        providerId: destAccount.providerId,
        name: destAccount.name,
        detail: runwaySummary(destAccount, destRunway, now, timeZone),
      },
    };
  }
  const counted = movable.filter((row) => row.reason !== "route");
  return {
    orderFamilyId: "claude",
    next: { kind: "waiting", until: earliestOrderReset(counted, accounts, now, timeZone) },
  };
}

function resolveActiveMultiLimit(
  activeAccount: QuotaAccount | null,
  activeRunway: Runway | null,
  now: number,
  options: { timeZone?: string; activeModelId?: string | null },
): AccountMultiLimit | null {
  if (!activeAccount || !activeRunway) return null;
  return deriveAccountMultiLimit(activeAccount, activeRunway, now, options);
}

function resolveWaitingFallback(
  quotaPaused: boolean,
  activeRunway: Runway | null,
  activeAccount: QuotaAccount | null,
  now: number,
  timeZone?: string,
): ProfileRouteNext | null {
  if (!quotaPaused) return null;
  const iso = activeRunway?.returnsAt ?? activeAccount?.resetsAt ?? null;
  return { kind: "waiting", until: formatShortMoment(iso, now, timeZone) };
}

/**
 * Builds the compact active route summary (`Now → Next`) displayed at the top of the Composer
 * Profile dropdown.
 */
export function deriveProfileRouteSummary(input: {
  accounts: readonly QuotaAccount[];
  currentProviderId: string | null | undefined;
  currentAccountName?: string | null;
  activeModelId?: string | null;
  orderStatus: AccountOrderStatus | null;
  quotaPaused?: boolean;
  now: number;
  timeZone?: string;
}): ProfileRouteSummary | null {
  const { currentProviderId, accounts, orderStatus, now, timeZone } = input;
  if (!currentProviderId) return null;

  const current = accounts.find((account) => account.providerId === currentProviderId);
  const activeAccount = current ? accountForModel(current, input.activeModelId) : null;
  const activeRunway = activeAccount ? accountRunway(activeAccount, now) : null;
  const multiLimit = resolveActiveMultiLimit(activeAccount, activeRunway, now, {
    timeZone,
    activeModelId: input.activeModelId,
  });

  const activeAccountName = activeAccount?.name ?? input.currentAccountName ?? currentProviderId;
  const quotaPaused = Boolean(input.quotaPaused || activeRunway?.state === "out");

  const orderRoute = resolveOrderRouteNext(orderStatus, currentProviderId, accounts, now, timeZone);
  const next =
    orderRoute?.next ??
    resolveWaitingFallback(quotaPaused, activeRunway, activeAccount, now, timeZone);

  if (!multiLimit && !next) return null;

  return {
    activeProviderId: currentProviderId,
    activeAccountName,
    multiLimit,
    next,
    quotaPaused,
    orderFamilyId: orderRoute?.orderFamilyId ?? null,
  };
}
