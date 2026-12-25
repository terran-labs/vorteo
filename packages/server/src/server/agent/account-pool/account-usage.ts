import { installationProviderReference } from "@getpaseo/protocol/installation-settings";
import { isValidProviderId } from "@getpaseo/protocol/provider-config";
import type {
  MutableDaemonConfig,
  ProviderUsage,
  ProviderUsageWindow,
} from "@getpaseo/protocol/messages";
import {
  ANTIGRAVITY_MIN_POLL_INTERVAL_MS,
  ANTIGRAVITY_USAGE_TIMEOUT_MS,
} from "../../../services/quota-fetcher/providers/antigravity.js";
import {
  HISTORY_SAMPLE_INTERVAL_MS,
  type ProviderUsageListResult,
} from "../../../services/quota-fetcher/service.js";
import { toIsoStringOrNull, windowLengthFromName } from "../../../services/quota-fetcher/usage.js";
import { ACCOUNT_READING_MAX_AGE_MS } from "../../factory/project/account-choice.js";
import { safeProviderType } from "../../system-project/launch-selection.js";
import { isGatewayAccount } from "../account-order/paid-usage.js";
import { NATURAL_RESET_WAIT_MS } from "../account-order/walk.js";
import type { LaunchUsageLimits } from "./model-windows.js";

const GOOGLE_MAX_AGE_MS =
  ANTIGRAVITY_MIN_POLL_INTERVAL_MS + HISTORY_SAMPLE_INTERVAL_MS + ANTIGRAVITY_USAGE_TIMEOUT_MS;
const FIVE_HOURS_MS = 5 * 60 * 60 * 1000;
const WEEK_MS = 7 * 24 * 60 * 60 * 1000;

type ModelGroup = NonNullable<ProviderUsageWindow["antigravityModelGroup"]>;
const ANTIGRAVITY_GROUPS: readonly ModelGroup[] = ["gemini", "third_party"];

interface UsageFilter {
  provider?: string;
  accountId?: string;
}

type UsageLimit = string | LaunchUsageLimits;

interface UsageInput extends UsageFilter {
  accountIds: readonly string[];
  limits?: ReadonlyMap<string, UsageLimit>;
  settings: MutableDaemonConfig;
  snapshot: ProviderUsageListResult | null;
  nowMs: number;
}

interface WindowReading {
  utilizationPct: number;
  resetsAt: string | null;
}

interface QuotaWindows {
  fiveHour: WindowReading | null;
  weekly: WindowReading | null;
}

interface Sample extends QuotaWindows {
  ageMs: number | null;
  /** The numbers are the last known ones: the reading is old or its refresh was throttled. */
  stale: boolean;
  holdUntil: string | null;
  reason: string | null;
  source: string | null;
}

interface PoolMembers {
  provider: string;
  modelGroup: ModelGroup | null;
  members: Map<string, Sample>;
}

function summarizeQuota(readings: readonly Sample[], nowMs: number) {
  const fiveHour = mostUsed(readings.map((reading) => reading.fiveHour));
  const weekly = mostUsed(readings.map((reading) => reading.weekly));
  const missing = readings.find((reading) => !reading.weekly);
  const weeklyHeadroomPct = weekly && !missing ? Math.max(0, 100 - weekly.utilizationPct) : null;
  const holdUntil =
    readings
      .flatMap((r) => (r.holdUntil ? [r.holdUntil] : []))
      .sort()
      .at(-1) ?? null;
  const resets = readings.flatMap((reading) =>
    [reading.fiveHour, reading.weekly].flatMap((window) =>
      window && window.utilizationPct >= 100 ? [window.resetsAt] : [],
    ),
  );
  if (holdUntil) resets.push(holdUntil);
  const ageMs = readings.some((r) => r.ageMs === null)
    ? null
    : Math.max(...readings.map((r) => r.ageMs ?? 0));
  const sources = new Set(readings.map((r) => r.source));
  const source = sources.size === 1 ? readings[0]?.source : "mixed";
  const stale = readings.find((reading) => reading.stale);
  const summary = {
    fiveHour,
    weekly,
    weeklyHeadroomPct,
    holdUntil,
    ageMs,
    source,
    stale: stale !== undefined,
  };
  if (readings.some((reading) => reading.reason === "signed_out")) {
    return { ...summary, status: "unknown", reason: "signed_out" };
  }
  if (resets.length > 0) {
    const waiting = resets.every(
      (reset) => reset && Date.parse(reset) - nowMs <= NATURAL_RESET_WAIT_MS,
    );
    return {
      ...summary,
      status: waiting ? "waiting" : "out",
      reason: holdUntil ? "usage_hold" : "exhausted",
    };
  }
  if (missing || !weekly) {
    return {
      ...summary,
      status: "unknown",
      reason: missing?.reason ?? "no_weekly_window",
    };
  }
  // Last known numbers stay visible with their age, but do not vouch for the account now.
  if (stale) return { ...summary, status: "unknown", reason: stale.reason };
  // No threshold below 100 percent: an account is used until it is used up.
  return { ...summary, status: "ok", reason: null };
}

function activeHold(limit: UsageLimit | undefined, group: ModelGroup | null, nowMs: number) {
  const account = typeof limit === "string" ? limit : limit?.account;
  const scoped =
    group === "third_party" && typeof limit === "object" ? limit.thirdParty : undefined;
  let until = nowMs;
  for (const expiry of [account, scoped]) {
    const reset = Date.parse(expiry ?? "");
    if (reset > until) until = reset;
  }
  return until > nowMs ? new Date(until).toISOString() : null;
}

interface ModelCap extends WindowReading {
  modelFamily: string;
  lengthMs: number | null | undefined;
  /** Set when a refused turn, not a usage reading, reported the cap. */
  source?: "usage_hold";
}

/**
 * A thread stopped at one model family's limit holds that family, not the account. It shows as
 * that family's cap, used up until the reset, unless the reading already says so.
 */
function heldModelCaps(
  limit: UsageLimit | undefined,
  measured: readonly ModelCap[],
  nowMs: number,
): ModelCap[] {
  const families = typeof limit === "object" ? (limit.claudeFamilies ?? {}) : {};
  return Object.entries(families).flatMap(([modelFamily, resetsAt]) => {
    const known = measured.some(
      (cap) => cap.modelFamily === modelFamily && cap.utilizationPct >= 100,
    );
    if (known || !(Date.parse(resetsAt) > nowMs)) return [];
    return [{ modelFamily, lengthMs: null, utilizationPct: 100, resetsAt, source: "usage_hold" }];
  });
}

/** Each Claude model family's own allowance, from the reading and from family holds. */
function readModelCaps(
  windows: readonly ProviderUsageWindow[],
  limit: UsageLimit | undefined,
  nowMs: number,
): ModelCap[] {
  const measured: ModelCap[] = windows.flatMap((window) => {
    if (!window.claudeModelFamily) return [];
    const value = readWindow(window, nowMs);
    if (!value) return [];
    const lengthMs = window.lengthMs ?? windowLengthFromName(window);
    return [{ modelFamily: window.claudeModelFamily, lengthMs, ...value }];
  });
  return [...measured, ...heldModelCaps(limit, measured, nowMs)];
}

/** The account has room, but not for every model: modelCaps names the used-up ones. */
function withModelCapReason<T extends { status: string; reason: string | null | undefined }>(
  summary: T,
  modelCaps: readonly ModelCap[],
): T {
  const capped = modelCaps.some((cap) => cap.utilizationPct >= 100);
  return summary.status === "ok" && capped ? { ...summary, reason: "model_cap" } : summary;
}

function mostUsed(windows: readonly (WindowReading | null)[]) {
  let binding: WindowReading | null = null;
  for (const window of windows) {
    if (window && (!binding || window.utilizationPct > binding.utilizationPct)) binding = window;
  }
  return binding;
}

function readWindow(window: ProviderUsageWindow, nowMs: number): WindowReading | null {
  const { usedPct, remainingPct } = window;
  const utilizationPct = usedPct ?? (typeof remainingPct === "number" ? 100 - remainingPct : null);
  if (utilizationPct === null || !Number.isFinite(utilizationPct) || utilizationPct < 0)
    return null;
  if (usedPct == null && typeof remainingPct === "number" && remainingPct < 0) return null;
  const resetAtMs = Date.parse(window.resetsAt ?? "");
  // Once a reset passes, a pre-reset sample no longer measures the new window.
  if (resetAtMs <= nowMs) return null;
  return { utilizationPct, resetsAt: toIsoStringOrNull(resetAtMs) };
}

function quotaWindows(windows: readonly ProviderUsageWindow[], nowMs: number): QuotaWindows {
  const fiveHour = [];
  const weekly = [];
  for (const window of windows) {
    const length = window.lengthMs ?? windowLengthFromName(window);
    if (length === FIVE_HOURS_MS) fiveHour.push(readWindow(window, nowMs));
    if (length === WEEK_MS) weekly.push(readWindow(window, nowMs));
  }
  return { fiveHour: mostUsed(fiveHour), weekly: mostUsed(weekly) };
}

function sampleMetadata(
  snapshot: ProviderUsageListResult | null,
  raw: ProviderUsage | undefined,
  provider: string,
  gateway: boolean,
  nowMs: number,
) {
  const none = { ageMs: null, source: null, reading: null, stale: false };
  if (gateway) return { ...none, reason: "gateway" };
  if (!snapshot || !raw) return { ...none, reason: snapshot ? "no_reading" : "cold_cache" };
  const age = nowMs - Date.parse(raw.fetchedAt ?? snapshot.fetchedAt);
  const ageMs = Number.isFinite(age) && age >= 0 ? age : null;
  const maxAge = provider === "antigravity" ? GOOGLE_MAX_AGE_MS : ACCOUNT_READING_MAX_AGE_MS;
  const observed = raw.details?.some((detail) => detail.id === "claude-limit-observation");
  let source = observed ? "from_limit_message" : "provider";
  if (raw.resetAppliedAt) source = "from_reset";
  const markedSignedOut = "signedOutSince" in raw && typeof raw.signedOutSince === "string";
  if (raw.authRecovery || markedSignedOut) {
    return { ageMs, reason: "signed_out", source, reading: null, stale: false };
  }
  if (raw.status !== "available")
    return { ageMs, reason: "unavailable", source, reading: null, stale: false };
  if (ageMs === null) return { ageMs, reason: "stale", source, reading: null, stale: false };
  // An old reading keeps its numbers. A window whose reset has passed is dropped when it is read,
  // so only numbers still in force remain. A refused check does not age the reading before it.
  if (ageMs > maxAge) {
    const throttled = raw.details?.some((detail) => detail.id.endsWith("-rate-limited"));
    const reason = throttled ? "rate_limited" : "stale";
    return { ageMs, reason, source, reading: raw, stale: true };
  }
  return { ageMs, source, reason: null, reading: raw, stale: false };
}

function balances(provider: string, reading: ProviderUsage | null, nowMs: number) {
  const credits =
    provider === "codex"
      ? reading?.balances?.find((b) => b.id === "credits" && b.unit === "credits")
      : undefined;
  const plan = reading?.balances?.find(
    (b) =>
      (provider === "cursor" && b.id === "plan_usage") ||
      (provider === "grok" && b.id === "monthly_credits"),
  );
  const reset = Date.parse(plan?.resetsAt ?? "");
  return {
    credits:
      credits &&
      typeof credits.remaining === "number" &&
      Number.isFinite(credits.remaining) &&
      credits.remaining >= 0
        ? { status: "available", unit: credits.unit, remaining: credits.remaining }
        : { status: "unavailable" },
    planAllowance:
      plan && (!plan.resetsAt || reset > nowMs)
        ? {
            id: plan.id,
            unit: plan.unit,
            remaining: plan.remaining ?? null,
            limit: plan.limit ?? null,
            resetsAt: toIsoStringOrNull(reset),
          }
        : null,
  };
}

export function summarizeAccountUsage(input: UsageInput) {
  const { snapshot, settings, nowMs } = input;
  const readings = new Map(snapshot?.providers.map((reading) => [reading.providerId, reading]));
  const pools = new Map<string, PoolMembers>();
  const accounts = [];
  for (const accountId of input.accountIds) {
    if (!isValidProviderId(accountId)) continue;
    const resolvedProvider = safeProviderType(accountId, settings);
    const provider = isValidProviderId(resolvedProvider) ? resolvedProvider : accountId;
    if (input.provider !== undefined && input.provider !== provider) continue;
    const gateway = isGatewayAccount(accountId, settings);
    const { reading, ageMs, reason, source, stale } = sampleMetadata(
      snapshot,
      readings.get(accountId),
      provider,
      gateway,
      nowMs,
    );
    const windows = reading?.windows ?? [];
    const modelCaps = readModelCaps(windows, input.limits?.get(accountId), nowMs);
    const generalWindows = windows.filter(({ claudeModelFamily, id }) => {
      if (provider === "claude")
        return !claudeModelFamily && (id === "five_hour" || id === "weekly");
      if (provider === "codex") return id === "session" || id === "weekly";
      return !claudeModelFamily;
    });

    const groups = provider === "antigravity" ? ANTIGRAVITY_GROUPS : [null];
    const accountRef = installationProviderReference(accountId, settings.providers);
    for (const modelGroup of groups) {
      // Only a tagged Antigravity window establishes usage for that model pool.
      const scoped =
        modelGroup === null
          ? generalWindows
          : generalWindows.filter((window) => window.antigravityModelGroup === modelGroup);
      const measured = quotaWindows(scoped, nowMs);
      const quota: Sample = {
        ...measured,
        ageMs,
        stale,
        source,
        reason,
        holdUntil: activeHold(input.limits?.get(accountId), modelGroup, nowMs),
      };
      const key = JSON.stringify([provider, accountRef, modelGroup]);
      const pool = pools.get(key) ?? {
        provider,
        modelGroup,
        members: new Map<string, Sample>(),
      };
      pool.members.set(accountId, quota);
      pools.set(key, pool);
      if (input.accountId !== undefined && input.accountId !== accountId) continue;
      accounts.push({
        accountId,
        provider,
        modelGroup,
        ...withModelCapReason(summarizeQuota([quota], nowMs), modelCaps),
        modelCaps,
        ...balances(provider, reading, nowMs),
      });
    }
  }

  const poolUsage = [...pools.values()].flatMap(({ provider, modelGroup, members }) => {
    if (input.accountId !== undefined && !members.has(input.accountId)) return [];
    return [
      {
        provider,
        modelGroup,
        accountIds: [...members.keys()],
        ...summarizeQuota([...members.values()], nowMs),
      },
    ];
  });
  return { fetchedAt: snapshot?.fetchedAt ?? null, accounts, pools: poolUsage };
}
