import { quotaModelForThread } from "../account-pool/model-windows.js";
import type { Logger } from "pino";
import type { AgentManager } from "../agent-manager.js";
import type { AgentStorage, StoredAgentRecord } from "../agent-storage.js";
import { ensureUnarchivedAgentLoaded } from "../agent-loading.js";
import type { AgentStreamEvent, AgentUsage } from "../agent-sdk-types.js";
import { PARENT_AGENT_ID_LABEL } from "@getpaseo/protocol/agent-labels";
import {
  type ChecklistWakeAvailability,
  blockedReviewDue,
  blockedReviewsUsed,
  factoryProjectOf,
  onlyInProgressWork,
  reviewFingerprint,
  BLOCKED_REVIEW_DAILY_THREAD_CAP,
  BLOCKED_REVIEW_DELAYS_MS,
  BLOCKED_REVIEW_HOURLY_INSTALLATION_CAP,
} from "./blocked-review.js";

/** A burst of stopped threads is reviewed a few at a time, so none waits past its slot. */
const CONCURRENT_REVIEWS = 3;
const HOUR_MS = 60 * 60_000;
const DAY_MS = 24 * HOUR_MS;

interface ReviewServiceOptions {
  agentManager: AgentManager;
  agentStorage: AgentStorage;
  logger: Logger;
  /** Host setting; reviews are opt-in because each one resumes a whole provider session. */
  enabled: () => boolean;
  /**
   * Factory projects the owner has paused or drained. Their role threads are not reviewed. A
   * failed read skips every Factory role thread for that scan rather than risk prompting one.
   */
  pausedFactoryProjects?: () => Promise<ReadonlySet<string>>;
  /**
   * Threads an active heartbeat or schedule will prompt again. One whose unfinished items are
   * all in progress is left to that wake. A failed read reviews as if there were none.
   */
  scheduledWakes?: () => Promise<ReadonlySet<string>>;
  monitorAvailable?: ChecklistWakeAvailability;
  now?: () => number;
}

function inPausedFactory(record: StoredAgentRecord, paused: ReadonlySet<string> | null): boolean {
  const project = factoryProjectOf(record);
  return project !== null && (paused === null || paused.has(project));
}

/** One daemon-owned timer reviews existing threads; it never creates a thread or schedule. */
export class BlockedTaskReviewService {
  private timer: ReturnType<typeof setInterval> | null = null;
  private running = false;
  private stopped = false;
  private readonly attempts = new Map<string, number>();
  /** When the account order was last found to hold a due thread, which is asked again later. */
  private readonly held = new Map<string, number>();
  // Start times of reviews that reached a provider. In memory: a daemon restart resets the caps,
  // which only ever allows a few more reviews, and the ladder itself is stored.
  private readonly started = new Map<string, number[]>();
  private readonly now: () => number;

  constructor(private readonly options: ReviewServiceOptions) {
    this.now = options.now ?? Date.now;
  }

  start(): void {
    if (this.timer || this.stopped) return;
    this.timer = setInterval(() => {
      void this.tick().catch((error: unknown) => {
        this.options.logger.warn({ err: error }, "Blocked-task review scan failed");
      });
    }, 60_000);
    this.timer.unref();
  }

  stop(): void {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  async tick(): Promise<void> {
    if (this.running || this.stopped || !this.options.enabled()) return;
    if (this.options.agentManager.isRestartDraining()) return;
    this.running = true;
    try {
      const records = await this.options.agentStorage.list();
      // A running subagent reports back when it finishes, so its parent needs no review yet.
      const awaitingChild = new Set(
        records
          .filter((record) => record.lastStatus === "running" && !record.archivedAt)
          .map((record) => record.labels[PARENT_AGENT_ID_LABEL])
          .filter((parent): parent is string => Boolean(parent)),
      );
      // Prompting an account that is known to be limited only produces another limit stop.
      const limited = new Map<string, boolean>();
      const due: StoredAgentRecord[] = [];
      const paused = await this.pausedFactoryProjects();
      const scheduled = await this.scheduledWakes();
      for (const record of records) {
        if (
          this.stopped ||
          !this.options.enabled() ||
          this.options.agentManager.isRestartDraining()
        )
          return;
        const now = this.now();
        if (this.notDue(record, now) || inPausedFactory(record, paused)) continue;
        if (this.heldByAccountOrder(record, now)) continue;
        // A heartbeat already wakes this thread; blocked items are still reviewed, because a
        // blocker can clear long before the next scheduled run.
        if (scheduled.has(record.id) && onlyInProgressWork(record, this.options.monitorAvailable))
          continue;
        if (this.capReached(record.id, now)) {
          // Recheck after the usual retry gap instead of logging the skip every scan.
          this.attempts.set(record.id, now);
          continue;
        }
        const model = quotaModelForThread(
          record,
          this.options.agentManager.resolveProviderType(record.provider),
        );
        const limitKey = `${record.provider}::${model ?? ""}`;
        if (!limited.has(limitKey))
          limited.set(
            limitKey,
            !(await this.options.agentManager.isAccountQuotaAllowed(record.provider, model))
              .allowed,
          );
        if (limited.get(limitKey)) continue;
        this.attempts.set(record.id, now);
        // Counted when scheduled, so reviews started together cannot exceed a cap.
        this.started.set(record.id, [...(this.started.get(record.id) ?? []), now]);
        due.push(record);
      }
      await Promise.all(
        Array.from({ length: Math.min(CONCURRENT_REVIEWS, due.length) }, async () => {
          for (let record = due.shift(); record; record = due.shift())
            await this.review(record, awaitingChild.has(record.id));
        }),
      );
    } finally {
      this.running = false;
    }
  }

  private notDue(record: StoredAgentRecord, now: number): boolean {
    const attempted = this.attempts.get(record.id);
    const recentlyAttempted =
      attempted !== undefined && now - attempted < BLOCKED_REVIEW_DELAYS_MS[0]!;
    return (
      (recentlyAttempted && !record.providerLimitReviewAt) ||
      !blockedReviewDue(record, now, this.options.monitorAvailable)
    );
  }

  /**
   * Asked before the thread is loaded. A held review claims nothing, so without its own gap a
   * thread due after a usage limit would be loaded on every scan for as long as a floor holds.
   */
  private heldByAccountOrder(record: StoredAgentRecord, now: number): boolean {
    const heldAt = this.held.get(record.id);
    if (heldAt !== undefined && now - heldAt < BLOCKED_REVIEW_DELAYS_MS[0]!) return true;
    if (this.options.agentManager.accountOrderWouldHold(record.id, record)) {
      this.held.set(record.id, now);
      return true;
    }
    this.held.delete(record.id);
    return false;
  }

  /** Null when the read failed: every Factory role thread is then skipped for this scan. */
  private async pausedFactoryProjects(): Promise<ReadonlySet<string> | null> {
    if (!this.options.pausedFactoryProjects) return new Set();
    try {
      return await this.options.pausedFactoryProjects();
    } catch (error) {
      this.options.logger.warn({ err: error }, "Could not read paused Factory projects");
      return null;
    }
  }

  private async scheduledWakes(): Promise<ReadonlySet<string>> {
    try {
      return (await this.options.scheduledWakes?.()) ?? new Set();
    } catch (error) {
      this.options.logger.warn({ err: error }, "Could not read scheduled wakes");
      return new Set();
    }
  }

  /** Drops expired entries, then reports whether this thread or the installation is at its cap. */
  private capReached(agentId: string, now: number): boolean {
    let lastHour = 0;
    for (const [id, times] of this.started) {
      const kept = times.filter((time) => now - time < DAY_MS);
      if (kept.length) this.started.set(id, kept);
      else this.started.delete(id);
      lastHour += kept.filter((time) => now - time < HOUR_MS).length;
    }
    const lastDay = this.started.get(agentId)?.length ?? 0;
    const reached =
      lastHour >= BLOCKED_REVIEW_HOURLY_INSTALLATION_CAP ||
      lastDay >= BLOCKED_REVIEW_DAILY_THREAD_CAP;
    if (reached)
      this.options.logger.info(
        { agentId, lastHour, lastDay },
        "Blocked-work review skipped at its cap",
      );
    return reached;
  }

  /** A scheduled review that never reached the provider gives its cap slot back. */
  private release(agentId: string, at: number): void {
    const times = this.started.get(agentId) ?? [];
    const index = times.indexOf(at);
    if (index >= 0) times.splice(index, 1);
  }

  private async review(record: StoredAgentRecord, awaitingChild: boolean): Promise<void> {
    const agentId = record.id;
    const scheduledAt = this.started.get(agentId)?.at(-1) ?? this.now();
    let reachedProvider = false;
    try {
      // Only a runtime that was already loaded can hold a watcher; one resumed for this review
      // starts with none.
      const wasLoaded = Boolean(this.options.agentManager.getAgent(agentId));
      await ensureUnarchivedAgentLoaded(agentId, this.options);
      const workBefore = wasLoaded
        ? await this.options.agentManager.backgroundWork(agentId)
        : "none";
      // In-progress work with a live watcher or a running subagent wakes itself.
      const selfWaking =
        onlyInProgressWork(record, this.options.monitorAvailable) &&
        (awaitingChild || workBefore === "live");
      const before = selfWaking ? null : await this.options.agentStorage.get(agentId);
      const stream = before
        ? await this.options.agentManager.startBlockedTaskReview(agentId, () => !this.stopped)
        : null;
      if (!stream || !before) {
        this.release(agentId, scheduledAt);
        return;
      }
      reachedProvider = true;
      const startedAt = this.now();
      const { usage, quotaStopped, unavailable } = await this.consumeReviewStream(stream);
      if (quotaStopped) {
        this.release(agentId, scheduledAt);
        return;
      }
      // Retain the rate-cap charge, but a capacity refusal could not review the checklist.
      if (unavailable) return;
      await this.recordReviewOutcome(agentId, before, workBefore, startedAt, usage);
    } catch (error) {
      // Failed preparation or inference must not retry every scheduler tick. A review that
      // failed before its prompt was sent spent nothing, so it does not count toward the caps.
      if (!reachedProvider) this.release(agentId, scheduledAt);
      this.options.logger.warn({ err: error, agentId }, "Blocked-work review could not complete");
    }
  }

  private async consumeReviewStream(
    stream: AsyncGenerator<AgentStreamEvent>,
  ): Promise<{ usage: AgentUsage; quotaStopped: boolean; unavailable: boolean }> {
    const usage: AgentUsage = {};
    let quotaStopped = false;
    let unavailable = false;
    for await (const event of stream) {
      // AgentManager owns timeline delivery, usage accounting and lifecycle updates.
      if (event.type === "turn_completed" || event.type === "usage_updated") {
        Object.assign(usage, event.usage);
      }
      if (event.type === "turn_failed" && event.code === "provider_unavailable") unavailable = true;
      if (event.type === "turn_failed" && event.code === "quota_exhausted") {
        quotaStopped = true;
      }
    }
    return { usage, quotaStopped, unavailable };
  }

  private async recordReviewOutcome(
    agentId: string,
    before: StoredAgentRecord,
    workBefore: "none" | "unknown" | "live",
    startedAt: number,
    usage: AgentUsage,
  ): Promise<void> {
    const after = await this.options.agentStorage.get(agentId);
    // A watcher this review started is progress: the thread can now wake itself. One that was
    // already running is not, and neither is an answer the provider could not give.
    const startedWatcher =
      workBefore !== "live" && (await this.options.agentManager.backgroundWork(agentId)) === "live";
    const unchanged =
      (!after || reviewFingerprint(after) === reviewFingerprint(before)) && !startedWatcher;
    if (unchanged) await this.options.agentStorage.spendBlockedReviewLadder(agentId);
    // One line per review makes its cost and yield measurable from the daemon log alone.
    // Tokens are the measure: the stored session cost does not move during a review.
    this.options.logger.info(
      {
        agentId,
        provider: before.provider,
        model: before.config?.model,
        review: blockedReviewsUsed(before) + 1,
        changed: !unchanged,
        durationMs: this.now() - startedAt,
        inputTokens: usage.inputTokens,
        cachedInputTokens: usage.cachedInputTokens,
        outputTokens: usage.outputTokens,
        contextTokens: usage.contextWindowUsedTokens,
      },
      "Blocked-work review finished",
    );
  }
}
