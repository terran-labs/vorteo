import type { ProviderUsage } from "@getpaseo/protocol/messages";
import type { UsageLimitHold } from "@getpaseo/protocol/usage-limit";
import type { UsageLimitReport } from "../agent-sdk-types.js";
import type { ProviderUsageListResult } from "../../../services/quota-fetcher/service.js";
import {
  antigravityTargetGroup,
  isGoogleThirdPartyWindow,
  claudeHoldFamily,
  claudeModelFamily,
  usageForLaunchModel,
} from "../account-pool/model-windows.js";
import { stopEndedEarly, type UsageStop } from "./early-reset.js";

/** Fallback hold duration when a usage stop reports no reset timestamp. */
export const USAGE_LIMIT_UNKNOWN_RESET_MS = 60 * 60 * 1000;
/** Grace period after a reported reset timestamp to match `UsageLimitResumeService`. */
export const USAGE_LIMIT_GRACE_MS = 2 * 60 * 1000;
/** Minimum cooldown between forced usage polls per provider while a waiter stays at 0%. */
export const FORCE_REFRESH_COOLDOWN_MS = 5 * 60 * 1000;

export type QuotaBucketKey = "gemini" | "third_party" | `claude:${string}` | "*";

export type AccountQuotaCheck =
  | { allowed: true }
  | {
      allowed: false;
      /** `signed_out`: the account's sign-in died, so no reset time applies. */
      source: "live_stop" | "usage_hold" | "usage_telemetry" | "signed_out";
      resetsAt?: string;
    };

export interface AccountQuotaGateOptions {
  readCachedUsage: (options?: { forceRefresh?: boolean }) => Promise<ProviderUsageListResult>;
  readHeldThreads: (provider: string) => Promise<Array<{ model?: string; hold: UsageLimitHold }>>;
  resolveProviderType: (provider: string) => string;
  onQueueWake?: (agentId: string) => void;
  onProviderRecovered?: (provider: string) => void;
  /**
   * Whether the account's sign-in has died. Such an account starts nothing, whatever its quota
   * says, until it signs in again; the caller then rechecks its waiting queues.
   */
  isSignedOut?: (provider: string) => boolean;
  /**
   * Paid usage past the plan (Settings › Accounts, "When a plan runs out"): may this account,
   * whose plan windows are used up, keep going on its credits or extra usage? `ownerPicked` is the
   * owner's own pick of the account for the thread. Only the plan windows are relaxed: a live
   * stop or a held thread (the provider itself refused) still blocks. Absent: never.
   */
  mayGoPastPlan?: (input: {
    provider: string;
    providerType: string;
    usage: ProviderUsage;
    ownerPicked: boolean;
  }) => boolean;
  /** When the account last had a reset that Vorteo made or saw confirmed. */
  knownResetAt?: (provider: string) => number | null;
  now?: () => number;
  graceMs?: number;
  forceRefreshCooldownMs?: number;
}

interface StandingStop extends UsageStop {
  untilMs: number;
}

interface LiveStopEntry {
  provider: string;
  bucket: QuotaBucketKey;
  untilMs: number;
  resetsAt?: string;
  /**
   * Every stop on this bucket still standing. A later reading may show they ended early, and
   * only when it shows that of each: a session stop after a weekly one does not replace it. A
   * stop past its own end no longer counts.
   */
  stops: StandingStop[];
}

interface WaitingAgentEntry {
  provider: string;
  model?: string | null;
  resetsAt?: string;
  /** Held by the owner's account order rather than by quota; woken only when it admits. */
  accountOrder?: boolean;
  ownerPicked?: boolean;
}

export interface AccountQuotaCheckOptions {
  forceRefresh?: boolean;
  /** The owner picked this account for the thread himself (see `mayGoPastPlan`). */
  ownerPicked?: boolean;
}

/**
 * The quota bucket a `(providerType, model)` pair draws on: an Antigravity model group, a
 * Claude model family, or `"*"` when the provider shares one pool or the model cannot be
 * narrowed safely (for example orchestrator, or a model id the Claude manifest does not know).
 */
export function quotaBucketKey(
  providerType: string,
  model: string | null | undefined,
): QuotaBucketKey {
  if (providerType === "antigravity") return antigravityTargetGroup(model) ?? "*";
  if (providerType !== "claude") return "*";
  const family = claudeModelFamily(model);
  return family ? `claude:${family}` : "*";
}

// The selected model may have changed since Google reported the exhausted window.
function reportedBucket(
  providerType: string,
  model: string | null | undefined,
  window?: string,
): QuotaBucketKey {
  if (isGoogleThirdPartyWindow(providerType, window)) {
    return "third_party";
  }
  return quotaBucketKey(providerType, model);
}

/**
 * The bucket a stop or hold covers. A Claude limit covers only the model family it named, and
 * only when that is the stopped thread's own family; any other Claude limit covers the account.
 */
function stopBucketKey(
  providerType: string,
  model: string | null | undefined,
  report: UsageLimitReport | undefined,
): QuotaBucketKey {
  if (providerType !== "claude") return reportedBucket(providerType, model, report?.window);
  const family = report?.claudeModelFamily;
  return family && claudeModelFamily(model) === family ? `claude:${family}` : "*";
}

function holdBucketKey(
  providerType: string,
  provider: string,
  model: string | null | undefined,
  hold: UsageLimitHold,
  usage: ProviderUsageListResult | null,
): QuotaBucketKey {
  if (providerType !== "claude") return reportedBucket(providerType, model, hold.window);
  // A continuation copied to a teammate still represents the original stop's family.
  const family = claudeHoldFamily(hold, usage, provider);
  return family ? `claude:${family}` : "*";
}

function bucketsOverlap(a: QuotaBucketKey, b: QuotaBucketKey): boolean {
  return a === "*" || b === "*" || a === b;
}

function liveStopKey(provider: string, bucket: QuotaBucketKey): string {
  return `${provider}::${bucket}`;
}

function latestFutureReset(
  windows: ProviderUsage["windows"],
  now: number,
  graceMs: number,
): string | undefined {
  let latestMs = Number.NEGATIVE_INFINITY;
  let latestIso: string | undefined;
  for (const window of windows) {
    if (!window.resetsAt) continue;
    const ms = Date.parse(window.resetsAt);
    if (Number.isFinite(ms) && ms + graceMs > now && ms > latestMs) {
      latestMs = ms;
      latestIso = window.resetsAt;
    }
  }
  return latestIso;
}

/** Keeps one stop per window and model family, the newest: a repeat takes no extra slot. */
function rememberStop(stops: readonly StandingStop[], latest: StandingStop): StandingStop[] {
  const sameLimit = (stop: StandingStop) =>
    stop.window === latest.window && stop.claudeModelFamily === latest.claudeModelFamily;
  // A repeat that names no reset must not shorten the wait the earlier one announced.
  const untilMs = Math.max(latest.untilMs, stops.find(sameLimit)?.untilMs ?? 0);
  return [...stops.filter((stop) => !sameLimit(stop)), { ...latest, untilMs }];
}

/** Whether a reset Vorteo made or saw confirmed came after the hold's stop. */
export function resetSinceStop(hold: UsageLimitHold, knownResetAtMs: number | null): boolean {
  return knownResetAtMs !== null && Date.parse(hold.stoppedAt) <= knownResetAtMs;
}

/**
 * The wait after a hold's reset time, which gives the provider time to roll the window over. A
 * reset known to have happened since the stop needs none.
 */
export function holdGraceMs(
  hold: UsageLimitHold,
  knownResetAtMs: number | null,
  graceMs: number,
): number {
  return resetSinceStop(hold, knownResetAtMs) ? 0 : graceMs;
}

function resolveHoldEndMs(hold: UsageLimitHold, graceMs: number): number {
  if (hold.resetsAt) {
    const parsedReset = Date.parse(hold.resetsAt);
    if (Number.isFinite(parsedReset)) return parsedReset + graceMs;
  }
  const parsedStopped = Date.parse(hold.stoppedAt);
  return Number.isFinite(parsedStopped) ? parsedStopped + USAGE_LIMIT_UNKNOWN_RESET_MS : Number.NaN;
}

/**
 * Account-level gate answering whether a `(provider, model)` has headroom to start work.
 * Combines live turn stops, persisted unreleased holds, and cached 0% provider telemetry.
 */
export class AccountQuotaGate {
  private readonly now: () => number;
  private readonly graceMs: number;
  private readonly forceRefreshCooldownMs: number;
  private readonly liveStops = new Map<string, LiveStopEntry>();
  private readonly clearedBucketsAt = new Map<string, number>();
  private readonly lastForceRefreshAt = new Map<string, number>();
  private readonly waitingAgents = new Map<string, WaitingAgentEntry>();

  constructor(private readonly options: AccountQuotaGateOptions) {
    this.now = options.now ?? Date.now;
    this.graceMs = options.graceMs ?? USAGE_LIMIT_GRACE_MS;
    this.forceRefreshCooldownMs = options.forceRefreshCooldownMs ?? FORCE_REFRESH_COOLDOWN_MS;
  }

  recordLiveStop(
    provider: string,
    stop: { usageLimit?: UsageLimitReport },
    model?: string | null,
  ): void {
    const now = this.now();
    const resetsAt = stop.usageLimit?.resetsAt;
    const parsedReset = resetsAt ? Date.parse(resetsAt) : Number.NaN;
    if (resetsAt && Number.isFinite(parsedReset) && parsedReset + this.graceMs <= now) {
      return;
    }
    const providerType = this.options.resolveProviderType(provider);
    const bucket = stopBucketKey(providerType, model, stop.usageLimit);
    const key = liveStopKey(provider, bucket);
    if (providerType === "claude") {
      // Preserve earlier completion evidence in other buckets, including the shared bucket.
      // A stop in the same clock tick is newer than the completion and must still count.
      const clearedAt = this.clearedBucketsAt.get(key);
      if (clearedAt !== undefined && clearedAt >= now) this.clearedBucketsAt.set(key, now - 1);
    } else {
      this.invalidateCompletionMarkers(provider, bucket);
    }
    const hasValidReset = Boolean(resetsAt && Number.isFinite(parsedReset));
    const untilMs = hasValidReset ? parsedReset + this.graceMs : now + USAGE_LIMIT_UNKNOWN_RESET_MS;
    const latest: StandingStop = {
      untilMs,
      stoppedAt: new Date(now).toISOString(),
      window: stop.usageLimit?.window,
      claudeModelFamily: stop.usageLimit?.claudeModelFamily,
    };
    const existing = this.liveStops.get(key);
    const stops = rememberStop(existing?.stops ?? [], latest);
    if (existing && existing.untilMs > untilMs) {
      this.liveStops.set(key, { ...existing, stops });
      return;
    }
    this.liveStops.set(key, {
      provider,
      bucket,
      untilMs,
      ...(hasValidReset && resetsAt ? { resetsAt } : {}),
      stops,
    });
  }

  /** Forgets the stops this reading shows were reset ahead of time. */
  clearStopsEndedEarly(reading: ProviderUsage): boolean {
    const providerType = this.options.resolveProviderType(reading.providerId);
    const knownResetAt = this.knownResetAt(reading.providerId);
    const now = this.now();
    let cleared = false;
    for (const [key, entry] of this.liveStops) {
      if (entry.provider !== reading.providerId || entry.untilMs <= now) continue;
      const standing = entry.stops.filter((stop) => stop.untilMs > now);
      if (standing.every((stop) => stopEndedEarly(reading, providerType, stop, knownResetAt)))
        cleared = this.liveStops.delete(key) || cleared;
    }
    return cleared;
  }

  clearLiveStop(
    provider: string,
    model?: string | null,
    options?: { recordCompletion?: boolean },
  ): void {
    const now = this.now();
    const providerType = this.options.resolveProviderType(provider);
    const bucket = quotaBucketKey(providerType, model);
    const clearAll = bucket === "*" && (providerType !== "claude" || !options?.recordCompletion);
    for (const [key, entry] of this.liveStops) {
      if (entry.provider !== provider) continue;
      if (clearAll || entry.bucket === "*" || entry.bucket === bucket) {
        this.liveStops.delete(key);
      }
    }
    if (options?.recordCompletion) {
      this.clearedBucketsAt.set(liveStopKey(provider, bucket), now);
      if (providerType === "claude" && bucket !== "*") {
        this.clearedBucketsAt.set(liveStopKey(provider, "*"), now);
      }
    }
  }

  registerWaitingAgent(
    agentId: string,
    provider: string,
    model?: string | null,
    resetsAt?: string,
    options?: { accountOrder?: boolean; ownerPicked?: boolean },
  ): void {
    this.waitingAgents.set(agentId, {
      provider,
      model,
      resetsAt,
      ...(options?.accountOrder ? { accountOrder: true } : {}),
      ...(options?.ownerPicked ? { ownerPicked: true } : {}),
    });
  }

  /** Threads whose message queue waits for this account's usage. */
  waitingAgentIds(provider: string): string[] {
    return [...this.waitingAgents].flatMap(([agentId, entry]) =>
      entry.provider === provider ? [agentId] : [],
    );
  }

  clearWaitingAgent(agentId: string): void {
    this.waitingAgents.delete(agentId);
  }

  private accountOrderMove: ((agentId: string) => Promise<boolean>) | null = null;

  /**
   * A waiting queue also wakes when the owner's account order would move its thread now, such as
   * when another account in the order recovered before the thread's own. Delivery then moves the
   * thread and admits quota on the account it is actually on.
   */
  setAccountOrderMoveCheck(check: (agentId: string) => Promise<boolean>): void {
    this.accountOrderMove = check;
  }

  private accountOrderAdmission: ((agentId: string) => Promise<boolean>) | null = null;

  /**
   * A queue held by the account order (its account would bill per use and no other account can
   * take the turn) wakes only when the same admission would now let the turn go out or move it;
   * its account's quota alone says nothing about billing.
   */
  setAccountOrderAdmissionCheck(check: (agentId: string) => Promise<boolean>): void {
    this.accountOrderAdmission = check;
  }

  /**
   * Re-checks agents whose message queue paused on quota (including agents held solely by 0%
   * usage telemetry with no stored usageLimitHold) and wakes queues whose quota recovered.
   */
  async recheckWaitingAgents(onlyProvider?: string): Promise<void> {
    const now = this.now();
    const entries = [...this.waitingAgents.entries()].filter(
      ([, entry]) => onlyProvider === undefined || entry.provider === onlyProvider,
    );
    if (entries.length === 0) return;

    const refreshedProviders = new Set<string>();
    const recoveredProviders = new Set<string>();

    for (const [agentId, entry] of entries) {
      if (this.waitingAgents.get(agentId) !== entry) continue;
      if (entry.accountOrder) {
        if (!(await this.admitsAlongAccountOrder(agentId))) continue;
        if (this.waitingAgents.get(agentId) !== entry) continue;
        this.waitingAgents.delete(agentId);
        this.options.onQueueWake?.(agentId);
        continue;
      }
      const forceRefresh = this.shouldForceRefresh(entry, now, refreshedProviders);
      const verdict = await this.check(entry.provider, entry.model, {
        forceRefresh,
        ownerPicked: entry.ownerPicked === true,
      });
      if (!verdict.allowed && !(await this.movesAlongAccountOrder(agentId))) continue;
      if (this.waitingAgents.get(agentId) !== entry) continue;

      this.waitingAgents.delete(agentId);
      // Only a real recovery of the thread's own account counts as one.
      if (verdict.allowed) recoveredProviders.add(entry.provider);
      this.options.onQueueWake?.(agentId);
    }

    for (const provider of recoveredProviders) {
      this.options.onProviderRecovered?.(provider);
    }
  }

  private async admitsAlongAccountOrder(agentId: string): Promise<boolean> {
    try {
      return (await this.accountOrderAdmission?.(agentId)) !== false;
    } catch {
      return false;
    }
  }

  private async movesAlongAccountOrder(agentId: string): Promise<boolean> {
    try {
      return (await this.accountOrderMove?.(agentId)) === true;
    } catch {
      return false;
    }
  }

  async check(
    provider: string,
    model?: string | null,
    options?: AccountQuotaCheckOptions,
  ): Promise<AccountQuotaCheck> {
    if (this.options.isSignedOut?.(provider)) return { allowed: false, source: "signed_out" };
    const now = this.now();
    const providerType = this.options.resolveProviderType(provider);
    const targetBucket = quotaBucketKey(providerType, model);

    const liveBlocked = this.checkLiveStops(provider, targetBucket, now);
    if (liveBlocked) return liveBlocked;

    const holdBlocked = await this.checkHeldThreads(provider, providerType, targetBucket, now);
    if (holdBlocked) return holdBlocked;

    return this.checkCachedTelemetry(provider, providerType, model, now, options);
  }

  /** When the account last had a reset that Vorteo made or saw confirmed; null when unknown. */
  knownResetAt(provider: string): number | null {
    return this.options.knownResetAt?.(provider) ?? null;
  }

  /** The usage readings already in hand, never a fresh fetch; null when there are none. */
  async cachedUsage(): Promise<ProviderUsageListResult | null> {
    try {
      return await this.options.readCachedUsage();
    } catch {
      return null;
    }
  }

  private invalidateCompletionMarkers(provider: string, bucket: QuotaBucketKey): void {
    const prefix = `${provider}::`;
    for (const [key] of this.clearedBucketsAt) {
      if (!key.startsWith(prefix)) continue;
      const entryBucket = key.slice(prefix.length) as QuotaBucketKey;
      if (bucketsOverlap(bucket, entryBucket)) {
        this.clearedBucketsAt.delete(key);
      }
    }
  }

  private shouldForceRefresh(
    entry: WaitingAgentEntry,
    now: number,
    refreshedProviders: Set<string>,
  ): boolean {
    if (refreshedProviders.has(entry.provider) || !entry.resetsAt) return false;
    const resetMs = Date.parse(entry.resetsAt);
    if (!Number.isFinite(resetMs) || resetMs + this.graceMs > now) return false;
    const lastAt = this.lastForceRefreshAt.get(entry.provider);
    if (lastAt !== undefined && now - lastAt < this.forceRefreshCooldownMs) return false;
    refreshedProviders.add(entry.provider);
    this.lastForceRefreshAt.set(entry.provider, now);
    return true;
  }

  private isSupersededByCompletion(
    provider: string,
    providerType: string,
    bucket: QuotaBucketKey,
    stoppedAtMs: number,
  ): boolean {
    if (!Number.isFinite(stoppedAtMs)) return false;
    if (providerType === "claude") {
      const clearedAt = this.clearedBucketsAt.get(liveStopKey(provider, bucket));
      return clearedAt !== undefined && stoppedAtMs <= clearedAt;
    }
    const prefix = `${provider}::`;
    for (const [key, clearedAt] of this.clearedBucketsAt) {
      if (!key.startsWith(prefix)) continue;
      const clearedBucket = key.slice(prefix.length) as QuotaBucketKey;
      if (bucketsOverlap(bucket, clearedBucket) && stoppedAtMs <= clearedAt) {
        return true;
      }
    }
    return false;
  }

  private checkLiveStops(
    provider: string,
    targetBucket: QuotaBucketKey,
    now: number,
  ): AccountQuotaCheck | null {
    let latestLiveStop: LiveStopEntry | null = null;
    for (const [key, entry] of this.liveStops) {
      if (entry.untilMs <= now) {
        this.liveStops.delete(key);
        continue;
      }
      if (entry.provider !== provider || !bucketsOverlap(targetBucket, entry.bucket)) continue;
      if (!latestLiveStop || entry.untilMs > latestLiveStop.untilMs) {
        latestLiveStop = entry;
      }
    }
    if (!latestLiveStop) return null;
    return {
      allowed: false,
      source: "live_stop",
      ...(latestLiveStop.resetsAt ? { resetsAt: latestLiveStop.resetsAt } : {}),
    };
  }

  private async checkHeldThreads(
    provider: string,
    providerType: string,
    targetBucket: QuotaBucketKey,
    now: number,
  ): Promise<AccountQuotaCheck | null> {
    const heldThreads = await this.options.readHeldThreads(provider);
    // Only a Claude hold saved without a model family needs the reading to scope it.
    const unscoped =
      providerType === "claude" &&
      heldThreads.some(({ hold }) => !hold.releasedAt && !hold.claudeModelFamily);
    const usage = unscoped ? await this.cachedUsage() : null;
    const knownResetAt = this.knownResetAt(provider);
    let latestHoldMs = Number.NEGATIVE_INFINITY;
    let latestHoldEnd: string | undefined;
    for (const entry of heldThreads) {
      if (entry.hold.releasedAt) continue;
      const holdBucket = holdBucketKey(providerType, provider, entry.model, entry.hold, usage);
      if (!bucketsOverlap(targetBucket, holdBucket)) continue;
      if (
        this.isSupersededByCompletion(
          provider,
          providerType,
          holdBucket,
          Date.parse(entry.hold.stoppedAt),
        )
      ) {
        continue;
      }
      const graceMs = holdGraceMs(entry.hold, knownResetAt, this.graceMs);
      const endMs = resolveHoldEndMs(entry.hold, graceMs);
      if (!Number.isFinite(endMs) || endMs <= now) continue;
      if (endMs > latestHoldMs) {
        latestHoldMs = endMs;
        latestHoldEnd = entry.hold.resetsAt ?? new Date(endMs).toISOString();
      }
    }
    return latestHoldEnd ? { allowed: false, source: "usage_hold", resetsAt: latestHoldEnd } : null;
  }

  private async checkCachedTelemetry(
    provider: string,
    providerType: string,
    model: string | null | undefined,
    now: number,
    options?: AccountQuotaCheckOptions,
  ): Promise<AccountQuotaCheck> {
    let usageResult: ProviderUsageListResult;
    try {
      usageResult = await this.options.readCachedUsage({ forceRefresh: options?.forceRefresh });
    } catch {
      return { allowed: true };
    }
    const usage = usageResult.providers.find((entry) => entry.providerId === provider);
    if (!usage || usage.status !== "available") return { allowed: true };

    const scoped = usageForLaunchModel(usage, providerType, model);
    const exhausted = scoped.windows.filter((window) =>
      isWindowExhausted(window, now, this.graceMs),
    );
    if (exhausted.length === 0) return { allowed: true };
    const ownerPicked = options?.ownerPicked === true;
    if (this.options.mayGoPastPlan?.({ provider, providerType, usage, ownerPicked }))
      return { allowed: true };

    const resetsAt = latestFutureReset(exhausted, now, this.graceMs);
    return {
      allowed: false,
      source: "usage_telemetry",
      ...(resetsAt ? { resetsAt } : {}),
    };
  }
}

function isWindowExhausted(
  window: ProviderUsage["windows"][number],
  now: number,
  graceMs: number,
): boolean {
  // A used-up window that a reset may not have cleared still holds work until it is read.
  const unconfirmed = window.updating === true && typeof window.usedPct !== "number";
  const depleted = unconfirmed || (window.usedPct ?? 0) >= 100 || window.remainingPct === 0;
  if (!depleted) return false;
  if (!window.resetsAt) return true;
  const resetMs = Date.parse(window.resetsAt);
  return !Number.isFinite(resetMs) || resetMs + graceMs > now;
}
