import type { Logger } from "pino";
import type { ProviderUsage } from "../../server/messages.js";
import { createProviderUsageFetchers } from "./manifest.js";
import { invalidateAntigravityUsageCache } from "./providers/antigravity.js";
import { forgetClaudeUsageReading } from "./providers/claude.js";
import {
  ClaudeLimitObservations,
  type UsageLimitStop,
} from "../../server/agent/providers/claude/limit-observation.js";
import type { ProviderApiFetch, ProviderUsageConfigMap, ProviderUsageFetcher } from "./provider.js";
import { KEPT_READING_DETAIL, LastGoodReadings } from "./last-good-readings.js";
import { unavailableUsage } from "./usage.js";
import { ProviderUsageHistory } from "./usage-history.js";
import { applyResetMark, type ResetMark } from "./reset-mark.js";
import type { ResetClears } from "../../server/agent/agent-sdk-types.js";

/**
 * Background readings log usage every minute whether or not any client is open. Logging is
 * daemon-owned; clients only choose how often they refresh what they display.
 */
export const HISTORY_SAMPLE_INTERVAL_MS = 60 * 1000;
/** A provider that rate-limits or fails waits twice as long each time, up to this. */
const MAX_BACKOFF_MS = 10 * 60 * 1000;

/** Ends the ID of the note a provider's reader adds when the provider refused a check. */
const RATE_LIMITED_DETAIL = "-rate-limited";

/** A note about a refused or failed check, rather than something the provider reported. */
function isCheckNote(detailId: string): boolean {
  return detailId === KEPT_READING_DETAIL || detailId.endsWith(RATE_LIMITED_DETAIL);
}

interface ProviderBackoff {
  intervalMs: number;
  retryAtMs: number;
}

/**
 * A reading that means the provider refused or failed: a fetch error, or a fetcher reporting
 * that the provider is limiting usage checks (Claude answers 429 that way, keeping its last good
 * reading). Missing credentials and expired sign-ins are not failures; asking again is cheap.
 */
function failedReading(usage: ProviderUsage): "rate-limited" | "failed" | null {
  if (usage.details?.some((detail) => detail.id.endsWith(RATE_LIMITED_DETAIL)))
    return "rate-limited";
  if (usage.status === "error")
    return /\b429\b|rate limit/i.test(usage.error ?? "") ? "rate-limited" : "failed";
  return null;
}

/**
 * The newest reading time across available providers, falling back to `fallbackMs` when none
 * reported one. Prevents a list rebuilt purely from reused readings from claiming to be fresh.
 */
function latestReadingAtMs(providers: readonly ProviderUsage[], fallbackMs: number): number {
  let latest = Number.NEGATIVE_INFINITY;
  for (const provider of providers) {
    if (provider.status !== "available" || !provider.fetchedAt) continue;
    const at = Date.parse(provider.fetchedAt);
    if (Number.isFinite(at) && at > latest) latest = at;
  }
  return Number.isFinite(latest) ? latest : fallbackMs;
}

export interface ProviderUsageServiceOptions {
  logger: Logger;
  fetchers?: ProviderUsageFetcher[];
  getProviderConfigs?: () => ProviderUsageConfigMap;
  createFetchers?: (providers?: ProviderUsageConfigMap) => ProviderUsageFetcher[];
  fetch?: ProviderApiFetch;
  /** Defaults to a service-owned store fed by recordUsageLimitStop. */
  claudeLimitObservations?: ClaudeLimitObservations;
  cacheTtlMs?: number;
  now?: () => number;
  /** Where usage history persists across restarts; null keeps it in memory only. */
  historyFile?: string | null;
  /**
   * Where each account's last good reading persists, so a failed check right after a restart
   * still has one to show; null keeps them in memory only.
   */
  lastGoodFile?: string | null;
  /** Replaces the history store; tests use it to hold the first load. */
  history?: ProviderUsageHistory;
  /**
   * Receives the readings each read actually took, as the providers reported them. Readings
   * reused during a back-off or a minimum interval are left out, so each one is a new check.
   */
  onReadings?: (readings: readonly ProviderUsage[]) => void;
  /**
   * Adjusts each reading as it is handed out, without changing what is cached or logged. The
   * daemon marks accounts it knows are signed out here, so the mark follows the account's
   * current state rather than the moment of the reading.
   */
  overlay?: (reading: ProviderUsage) => ProviderUsage;
  /** Called when what the service hands out changes outside polling: a reset, then its balances. */
  onChanged?: () => void;
}

/** What one reader produced: a new reading, or "reuse the last one" while it waits. */
type Fetched = { kind: "reuse" } | { kind: "read"; usage: ProviderUsage | undefined };

export interface ProviderUsageListResult {
  fetchedAt: string;
  providers: ProviderUsage[];
}

export const DEFAULT_PROVIDER_USAGE_CACHE_TTL_MS = 2 * 60 * 1000;

export class ProviderUsageService {
  private readonly logger: Logger;
  private readonly getFetchers: () => ProviderUsageFetcher[];
  private readonly cacheTtlMs: number;
  private readonly now: () => number;
  private cached: { fetchedAtMs: number; result: ProviderUsageListResult } | null = null;
  private inFlight: Promise<ProviderUsageListResult> | null = null;
  private generation = 0;
  /** Advances when an account changes; a check that began before is not remembered. */
  private accountGeneration = 0;
  private readonly claudeLimitObservations: ClaudeLimitObservations;
  private readonly history: ProviderUsageHistory;
  private sampler: ReturnType<typeof setInterval> | null = null;
  private readonly sampleIntervalMs: number;
  /** Per provider ID: how long to wait after a refusal or failure, and until when. */
  private readonly backoff = new Map<string, ProviderBackoff>();
  /** Each provider's latest reading, served while it backs off or waits for its minimum interval. */
  private readonly lastReading = new Map<string, ProviderUsage>();
  /** Each provider's last good reading, shown in place of a failed check while it is young. */
  private readonly lastGood: LastGoodReadings;
  /** Timestamp of each provider's last executed fetch, for fetchers with a minimum poll interval. */
  private readonly lastFetchedAt = new Map<string, number>();
  private readonly getProviderConfigs?: () => ProviderUsageConfigMap | undefined;
  /** The providers switched off at the last read; undefined before the first read. */
  private switchedOff: ReadonlySet<string> | undefined;
  /** Bumped when a provider's switch changes, so a reading started before then is not used. */
  private readonly switchEpochs = new Map<string, number>();
  private readonly onReadings?: (readings: readonly ProviderUsage[]) => void;
  private readonly overlay?: (reading: ProviderUsage) => ProviderUsage;
  private readonly onChanged?: () => void;
  /** Resets whose new balances have not been read yet, laid over every reading handed out. */
  private readonly resetMarks = new Map<string, ResetMark>();
  /** When each account was last reset. A check started before then measured the old balances. */
  private readonly resetAt = new Map<string, number>();

  /**
   * A provider switched off or on since the last read loses its cached list entry, its last
   * reading and its back-off, so an off provider's reading is not shown and a provider switched
   * back on is read afresh.
   */
  private forgetSwitchedProviders(): void {
    if (!this.getProviderConfigs) return;
    const now = this.providersSwitchedOff();
    const before = this.switchedOff;
    this.switchedOff = now;
    if (!before) return;
    for (const providerId of new Set([...before, ...now])) {
      if (before.has(providerId) === now.has(providerId)) continue;
      this.switchEpochs.set(providerId, (this.switchEpochs.get(providerId) ?? 0) + 1);
      this.lastReading.delete(providerId);
      this.backoff.delete(providerId);
      this.invalidate(providerId);
    }
  }

  private providersSwitchedOff(): Set<string> {
    return new Set(
      Object.entries(this.getProviderConfigs?.() ?? {}).flatMap(([providerId, config]) =>
        config?.enabled === false ? [providerId] : [],
      ),
    );
  }

  /**
   * Drops readings of providers switched off now, recording any switch change as a read does.
   * A caller that awaits after `listUsage` runs this immediately before sending the list.
   */
  withoutSwitchedOff(providers: readonly ProviderUsage[]): ProviderUsage[] {
    if (!this.getProviderConfigs) return [...providers];
    this.forgetSwitchedProviders();
    const switchedOff = this.providersSwitchedOff();
    return providers.filter((provider) => !switchedOff.has(provider.providerId));
  }

  /** Whether a provider is switched off now, recording any switch change as a read does. */
  isSwitchedOff(providerId: string): boolean {
    if (!this.getProviderConfigs) return false;
    this.forgetSwitchedProviders();
    return this.providersSwitchedOff().has(providerId);
  }

  /**
   * The account changed under its readings: a sign-in, a sign-out, a reconnect or its switch. A
   * usage reset has its own path, `refreshAfterReset`, which keeps showing the account. Nothing read before may be shown, reused or stand in for a failed check after
   * it, and a check still running is not remembered: a reading must never pass from one person's
   * sign-in to another's. Every account when no provider is named.
   */
  invalidate(providerId?: string): void {
    this.accountGeneration += 1;
    this.lastGood.forget(providerId);
    forgetClaudeUsageReading(providerId, this.now());
    if (providerId === undefined) {
      this.lastReading.clear();
      this.backoff.clear();
      this.resetMarks.clear();
    } else {
      this.lastReading.delete(providerId);
      this.backoff.delete(providerId);
      this.resetMarks.delete(providerId);
    }
    this.checkAgain(providerId);
  }

  /**
   * Same account, look again: the next read asks the provider instead of answering from the
   * list cache. Its readings stay, so a check that then fails still has the last good one.
   */
  checkAgain(providerId?: string): void {
    this.generation += 1;
    this.cached = null;
    this.inFlight = null;
    if (providerId !== undefined) {
      this.lastFetchedAt.delete(providerId);
      invalidateAntigravityUsageCache(providerId);
    }
  }

  /**
   * Records a live usage-limit stop for accounts whose credential cannot read usage.
   * Provider-specific parsing stays here so the daemon bootstrap remains provider-neutral.
   */
  recordUsageLimitStop(providerId: string, stop: UsageLimitStop): void {
    // The provider turning work away is newer evidence than the reset it follows.
    this.resetMarks.delete(providerId);
    if (this.lastGood.standIn(providerId, this.now())?.resetAppliedAt)
      this.lastGood.forget(providerId);
    if (this.claudeLimitObservations.record(providerId, stop)) this.checkAgain(providerId);
  }

  constructor(options: ProviderUsageServiceOptions) {
    this.logger = options.logger.child({ module: "provider-usage-service" });
    this.claudeLimitObservations = options.claudeLimitObservations ?? new ClaudeLimitObservations();
    this.getProviderConfigs = options.getProviderConfigs;
    this.onReadings = options.onReadings;
    this.overlay = options.overlay;
    this.onChanged = options.onChanged;
    this.getFetchers = options.fetchers
      ? () => options.fetchers as ProviderUsageFetcher[]
      : () =>
          options.createFetchers?.(options.getProviderConfigs?.()) ??
          createProviderUsageFetchers({
            logger: this.logger,
            fetch: options.fetch,
            providers: options.getProviderConfigs?.(),
            claudeLimitObservations: this.claudeLimitObservations,
          });
    this.cacheTtlMs = options.cacheTtlMs ?? DEFAULT_PROVIDER_USAGE_CACHE_TTL_MS;
    this.now = options.now ?? Date.now;
    this.sampleIntervalMs = HISTORY_SAMPLE_INTERVAL_MS;
    this.lastGood = new LastGoodReadings({
      file: options.lastGoodFile ?? null,
      logger: this.logger,
    });
    this.history =
      options.history ??
      new ProviderUsageHistory({
        file: options.historyFile ?? null,
        logger: this.logger,
        now: this.now,
      });
  }

  /**
   * Reads usage every minute so the history keeps growing while nobody has the app open. Each
   * sample bypasses the two-minute cache so every minute gets a real reading; the reading then
   * refills the cache that client polls share. Providers in back-off are skipped.
   */
  startHistorySampling(intervalMs = this.sampleIntervalMs): void {
    if (this.sampler) return;
    this.sampler = setInterval(() => {
      void this.sampleUsage().catch((error: unknown) => {
        this.logger.debug({ err: error }, "Background usage sample failed");
      });
    }, intervalMs);
    this.sampler.unref?.();
  }

  /** One background reading, as the sampler takes it each minute. */
  sampleUsage(): Promise<ProviderUsageListResult> {
    return this.listUsage({ forceRefresh: true, background: true });
  }

  async stopHistorySampling(): Promise<void> {
    if (this.sampler) clearInterval(this.sampler);
    this.sampler = null;
    await Promise.all([this.history.flush(), this.lastGood.flush()]);
  }

  /**
   * Returns the in-memory cached usage snapshot if still fresh, without triggering network
   * or CLI fetches. Hot admission paths use this so a cold cache or slow provider never
   * stalls queue or schedule dispatch.
   */
  peekCachedUsage(): ProviderUsageListResult | null {
    this.forgetSwitchedProviders();
    const nowMs = this.now();
    if (this.cached && nowMs - this.cached.fetchedAtMs < this.cacheTtlMs) {
      return this.handOut(this.cached.result);
    }
    return null;
  }

  /**
   * Adds each window's last three hours of one-minute samples to a list about to be sent to a
   * client that asked for them. Reads only what is already recorded: no provider is asked again.
   */
  withRecentHistory(providers: readonly ProviderUsage[]): ProviderUsage[] {
    return this.history.withRecent(providers, this.now());
  }

  private handOut(result: ProviderUsageListResult): ProviderUsageListResult {
    const { overlay } = this;
    const marked = this.resetMarks.size > 0 ? this.withResetMarks(result) : result;
    return overlay ? { ...marked, providers: marked.providers.map(overlay) } : marked;
  }

  private withResetMarks(result: ProviderUsageListResult): ProviderUsageListResult {
    let fetchedAtMs = Date.parse(result.fetchedAt);
    const providers = result.providers.map((usage) => {
      const mark = this.resetMarks.get(usage.providerId);
      if (!mark) return usage;
      // Decisions made from a list are remembered by its time, so a reset has to move it.
      fetchedAtMs = Math.max(fetchedAtMs, mark.appliedAtMs);
      return applyResetMark(usage, mark);
    });
    return { fetchedAt: new Date(fetchedAtMs).toISOString(), providers };
  }

  /**
   * Shows an accepted reset at once, then replaces it with the balances the provider reports.
   *
   * With `clears`, readings handed out from here on carry the reset, and this resolves without
   * waiting for the provider: a refused check leaves the reset showing, and background sampling
   * asks again until one is accepted. Without it, only a new reading can show the reset, so this
   * waits for one attempt. It never rejects: the reset already happened.
   */
  async refreshAfterReset(providerId: string, clears: ResetClears | null): Promise<void> {
    const appliedAtMs = this.now();
    this.resetAt.set(providerId, appliedAtMs);
    forgetClaudeUsageReading(providerId, appliedAtMs);
    const mark = clears && { appliedAtMs, clears };
    this.keepThroughReset(providerId, mark);
    if (mark) {
      this.resetMarks.set(providerId, mark);
      this.notifyChanged();
    }
    const request = this.fetchFreshUsage(appliedAtMs, true, false, providerId);
    // A list asked for meanwhile shares this check instead of spending another.
    this.inFlight = request;
    const attempt = request
      .then(
        () => undefined,
        (error: unknown) => {
          this.logger.warn({ err: error, providerId }, "Could not read usage after a reset");
        },
      )
      .finally(() => {
        if (this.inFlight === request) this.inFlight = null;
      });
    if (clears) return;
    await attempt;
    this.notifyChanged();
  }

  /**
   * Saves the account's reading as the reset left it, so a failed check or a restart right after
   * the reset shows that and never the balances from before it.
   */
  private keepThroughReset(providerId: string, mark: ResetMark | null): void {
    const last = this.lastReading.get(providerId);
    const shown = last
      ? this.throughFailedCheck(last, this.now())
      : this.lastGood.standIn(providerId, this.now());
    if (mark && shown?.status === "available") {
      const marked = applyResetMark(shown, mark);
      // What the reading said about earlier refused checks is not part of the account's balances.
      const details = marked.details?.filter(({ id }) => !isCheckNote(id));
      this.lastGood.keep({ ...marked, ...(details ? { details } : {}) });
    } else {
      this.lastGood.forget(providerId);
    }
    void this.lastGood.flush();
  }

  private notifyChanged(): void {
    try {
      this.onChanged?.();
    } catch (error) {
      this.logger.warn({ err: error }, "A usage change observer failed");
    }
  }

  /**
   * `forceRefresh` bypasses the 2-minute list cache. Only an explicit `userRefresh` skips a
   * provider's rate-limit back-off or a fetcher's `minPollIntervalMs` floor.
   */
  async listUsage(options?: {
    forceRefresh?: boolean;
    background?: boolean;
    userRefresh?: boolean;
  }): Promise<ProviderUsageListResult> {
    this.forgetSwitchedProviders();
    const nowMs = this.now();
    if (
      !options?.forceRefresh &&
      this.cached &&
      nowMs - this.cached.fetchedAtMs < this.cacheTtlMs
    ) {
      return this.handOut(this.cached.result);
    }

    if (this.inFlight) {
      return this.handOut(await this.inFlight);
    }

    const userRefresh = options?.userRefresh === true;
    const respectBackoff = !userRefresh;
    const request = this.fetchFreshUsage(nowMs, respectBackoff, userRefresh);
    this.inFlight = request;
    try {
      return this.handOut(await request);
    } finally {
      if (this.inFlight === request) {
        this.inFlight = null;
      }
    }
  }

  private async fetchFreshUsage(
    nowMs: number,
    respectBackoff: boolean,
    userRefresh: boolean,
    /** Reads this account whatever its back-off, and no other account that has a reading. */
    only?: string,
  ): Promise<ProviderUsageListResult> {
    const generation = this.generation;
    const accountGeneration = this.accountGeneration;
    const fetchers = this.getFetchers();
    const epochs = new Map(
      fetchers.map((fetcher) => [fetcher.providerId, this.switchEpochs.get(fetcher.providerId)]),
    );
    const settled = await Promise.allSettled(
      fetchers.map(async (fetcher): Promise<Fetched> => {
        const previous = this.lastReading.get(fetcher.providerId);
        if (previous && only !== undefined && only !== fetcher.providerId) return { kind: "reuse" };
        if (previous && only !== fetcher.providerId) {
          if (respectBackoff) {
            const waiting = this.backoff.get(fetcher.providerId);
            if (waiting && nowMs < waiting.retryAtMs) return { kind: "reuse" };
          }
          const minInterval = fetcher.minPollIntervalMs;
          const lastAt = this.lastFetchedAt.get(fetcher.providerId);
          if (
            !userRefresh &&
            !this.resetMarks.has(fetcher.providerId) &&
            minInterval !== undefined &&
            lastAt !== undefined &&
            nowMs - lastAt < minInterval
          ) {
            return { kind: "reuse" };
          }
        }
        const usage = await fetcher.fetchUsage({ userRefresh });
        // A fetcher with its own shared cache can return the very same stamped sample.
        // Counting it again would extend the poll floor, backoff and history artificially.
        if (fetcher.cachesPollResults && previous && previous === usage) return { kind: "reuse" };
        return { kind: "read", usage };
      }),
    );
    // The last await before the check: history and the last good readings load once, possibly
    // from disk.
    await Promise.all([this.history.load(), this.lastGood.load()]);
    // One check, against the switches as they are now, with no await between it and the response
    // or the history record: a provider that is off, or whose switch changed while its reader ran,
    // contributes nothing and keeps nothing.
    // Records any switch change seen now, as every read and peek does: the provider's epoch
    // advances and the list cache is cleared, so switching it back on later reads it afresh.
    this.forgetSwitchedProviders();
    const switchedOff = this.providersSwitchedOff();
    const current = (providerId: string) =>
      !switchedOff.has(providerId) && this.switchEpochs.get(providerId) === epochs.get(providerId);
    const fresh: ProviderUsage[] = [];
    const taken: ProviderUsage[] = [];
    let measuredReset = false;
    const providers = settled.flatMap((result, index) => {
      const fetcher = fetchers[index];
      if (!current(fetcher.providerId)) return [];
      const beforeReset = nowMs < (this.resetAt.get(fetcher.providerId) ?? -Infinity);
      if (beforeReset || (result.status === "fulfilled" && result.value.kind === "reuse")) {
        // Backing off, within minPollIntervalMs, or overtaken by a reset: reuse the last reading
        // and log nothing new.
        const last = this.lastReading.get(fetcher.providerId);
        return last ? [this.throughFailedCheck(last, nowMs)] : [];
      }
      const usage = this.usageFrom(result, fetcher, nowMs);
      if (fetcher.cachesPollResults && result.status === "fulfilled") {
        this.lastFetchedAt.delete(fetcher.providerId);
      } else {
        const delayMs = this.pollDelayMs(fetchers, settled, fetcher);
        this.lastFetchedAt.set(fetcher.providerId, nowMs + delayMs);
      }
      // Observers, the back-off and the history get the check as it was answered.
      taken.push(usage);
      const accepted = this.updateBackoff(fetcher, usage, nowMs);
      if (accepted) fresh.push(usage);
      // An account that changed while this check ran keeps nothing of it.
      if (accountGeneration === this.accountGeneration) {
        this.lastReading.set(fetcher.providerId, usage);
        this.remember(usage);
        if (accepted && usage.status === "available" && this.resetMarks.delete(fetcher.providerId))
          measuredReset = true;
      }
      return [this.throughFailedCheck(usage, nowMs)];
    });
    void this.lastGood.flush();

    // Loaded above, so recording does not wait: nothing runs between the check and the response.
    try {
      this.history.recordLoaded(fresh, nowMs);
    } catch (error) {
      this.logger.warn({ err: error }, "Could not record provider usage history");
    }
    const listFetchedAtMs = latestReadingAtMs(providers, nowMs);
    const result = {
      fetchedAt: new Date(listFetchedAtMs).toISOString(),
      providers: this.history.attach(providers, nowMs),
    };
    // An invalidation while this read ran means something about an account changed under it, a
    // sign-in above all. Its readings still answer the caller, but they are neither cached nor
    // observed: a refusal read on the old sign-in must not count against the new one.
    if (generation !== this.generation) {
      if (measuredReset) this.notifyChanged();
      return result;
    }
    this.cached = { fetchedAtMs: nowMs, result };
    if (measuredReset) this.notifyChanged();
    try {
      this.onReadings?.(taken);
    } catch (error) {
      this.logger.warn({ err: error }, "A usage readings observer failed");
    }
    return result;
  }

  /**
   * What is handed out for a check as it was answered. A check that failed (an error, not a
   * missing or dead sign-in) shows the account's last good reading instead, marked and with the
   * time it was taken, while that reading is young enough. Judged at every hand-out, so a
   * reading reused during a back-off ages out, and one forgotten since is not shown.
   */
  private throughFailedCheck(usage: ProviderUsage, nowMs: number): ProviderUsage {
    if (usage.status !== "error") return usage;
    return this.lastGood.standIn(usage.providerId, nowMs) ?? usage;
  }

  /** Keeps a good reading as the account's last good one; a missing or dead sign-in forgets it. */
  private remember(usage: ProviderUsage): void {
    if (usage.status === "error") return;
    if (usage.status !== "available" || usage.authRecovery) {
      this.lastGood.forget(usage.providerId);
    } else if (!failedReading(usage) && usage.fetchedAt) {
      this.lastGood.keep(usage);
    }
  }

  /** The reading a check produced, stamped with when it was asked for, or why there is none. */
  private usageFrom(
    result: PromiseSettledResult<Fetched>,
    fetcher: ProviderUsageFetcher,
    nowMs: number,
  ): ProviderUsage {
    if (result.status === "fulfilled" && result.value.kind === "read" && result.value.usage) {
      const { usage } = result.value;
      return usage.status === "available" && !usage.fetchedAt
        ? { ...usage, fetchedAt: new Date(nowMs).toISOString() }
        : usage;
    }
    const reason = result.status === "rejected" ? result.reason : undefined;
    this.logger.debug(
      { err: reason, providerId: fetcher.providerId },
      "Provider usage fetch failed",
    );
    return unavailableUsage({
      providerId: fetcher.providerId,
      displayName: fetcher.displayName,
      error: reason instanceof Error ? reason.message : String(reason),
    });
  }

  /**
   * How much later than usual an account's next check comes. Accounts read at the same moment
   * would stay together: at startup, after the owner refreshes, after the computer slept. When
   * more of them share a moment than the interval needs, their next checks move a sample tick
   * apart, around the usual time, so none follows much sooner than the provider accepts.
   */
  private pollDelayMs(
    fetchers: readonly ProviderUsageFetcher[],
    settled: ReadonlyArray<PromiseSettledResult<Fetched>>,
    fetcher: ProviderUsageFetcher,
  ): number {
    const paced = fetchers.filter((entry) => entry.minPollIntervalMs && !entry.cachesPollResults);
    const readNow = paced.filter((entry) => {
      const result = settled[fetchers.indexOf(entry)];
      return result?.status === "rejected" || result?.value.kind === "read";
    });
    const position = readNow.indexOf(fetcher);
    const ticks = Math.ceil((fetcher.minPollIntervalMs ?? 0) / this.sampleIntervalMs);
    if (position < 0 || readNow.length <= Math.ceil(paced.length / ticks)) return 0;
    return (Math.floor(ticks / 2) - (position % ticks)) * this.sampleIntervalMs;
  }

  /**
   * Waits as long as the provider asked after a refusal. When it did not say, doubles the wait
   * after each refusal or failure, from twice the sample interval up to ten minutes. Success
   * clears it. Returns whether the reading is good to log.
   */
  private updateBackoff(
    fetcher: ProviderUsageFetcher,
    usage: ProviderUsage,
    nowMs: number,
  ): boolean {
    const { providerId } = fetcher;
    const failure = failedReading(usage);
    const previous = this.backoff.get(providerId);
    if (!failure) {
      if (previous) {
        this.backoff.delete(providerId);
        this.logger.info({ providerId }, "Provider usage checks resumed after back-off");
      }
      return true;
    }
    const retryAtMs = fetcher.retryAtMs?.();
    const intervalMs =
      retryAtMs !== undefined && retryAtMs > nowMs
        ? retryAtMs - nowMs
        : Math.min(MAX_BACKOFF_MS, previous ? previous.intervalMs * 2 : this.sampleIntervalMs * 2);
    this.backoff.set(providerId, { intervalMs, retryAtMs: nowMs + intervalMs });
    this.logger.info(
      { providerId, reason: failure, backoffMs: intervalMs },
      "Provider usage checks backing off",
    );
    return false;
  }
}
