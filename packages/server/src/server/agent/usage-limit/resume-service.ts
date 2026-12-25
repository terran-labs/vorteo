import { quotaModelForThread } from "../account-pool/model-windows.js";
import type { Logger } from "pino";
import type { UsageLimitHold } from "@getpaseo/protocol/usage-limit";
import type { ProviderUsage } from "@getpaseo/protocol/messages";
import type { AgentManager } from "../agent-manager.js";
import type { AgentStorage, StoredAgentRecord } from "../agent-storage.js";
import { holdGraceMs, USAGE_LIMIT_UNKNOWN_RESET_MS } from "./account-quota-gate.js";

/** Set by the app on a thread that continues another one elsewhere. */
export const CONTINUED_FROM_LABEL = "paseo:continued-from";

/** What the account's usage reader says right now. */
export type AccountUsageReading =
  | { kind: "limited"; resetsAt: string }
  | { kind: "available" }
  | { kind: "unknown" };

interface UsageLimitResumeOptions {
  agentManager: Pick<
    AgentManager,
    "isRestartDraining" | "resolveProviderType" | "resumeAfterUsageLimit" | "updateUsageLimitHold"
  > &
    Partial<Pick<AgentManager, "continueUsageLimitOnNextAccount">>;
  agentStorage: Pick<AgentStorage, "list">;
  /** Reads the account's usage; used only for stops that reported no reset time. */
  readUsage: (
    provider: string,
    model: string | undefined,
    claudeModelFamily: string | undefined,
  ) => Promise<AccountUsageReading>;
  /** The account's resume switch. Absent configuration means on. */
  autoResumeEnabled: (provider: string) => boolean;
  /** Called after an automatic continuation releases headroom on an account. */
  onProviderRecovered?: (provider: string, model?: string) => void;
  /** Rechecks waiting queues held by quota telemetry even when no thread has a stored hold. */
  recheckWaitingQueues?: () => Promise<void>;
  /** When the account last had a reset that Vorteo made or saw confirmed. */
  knownResetAt?: (provider: string) => number | null;
  logger: Logger;
  now?: () => number;
  /** Wait after the reported reset before continuing, so the provider has rolled the window. */
  graceMs?: number;
  /** Minimum gap between two continuations on the same account. */
  staggerMs?: number;
  /** Backoff per attempt for a stop with no reset time and no usage reading. */
  unknownResetRetryMs?: number;
  maxAttempts?: number;
}

function retryReadingKey(model: string | undefined, hold: UsageLimitHold): string {
  return JSON.stringify([model, hold.claudeModelFamily]);
}

const DAY_MS = 24 * 60 * 60 * 1000;

/** The prompt queued for a thread whose usage limit has reset. */
export function usageLimitContinuationText(
  hold: UsageLimitHold,
  options: { manual: boolean; now: number },
): string {
  const lead = options.manual
    ? "The owner resumed this thread after it stopped at a usage limit."
    : "Your previous turn stopped at a usage limit, which has now reset.";
  const waitedDays = Math.floor((options.now - Date.parse(hold.stoppedAt)) / DAY_MS);
  const longWait =
    waitedDays >= 1
      ? ` This thread waited ${waitedDays === 1 ? "a day" : `${waitedDays} days`} for the reset, so re-read recent messages and the task list before acting.`
      : "";
  return `${lead} Check what was already done, then continue the authorized work, following the owner's latest instructions.${longWait}`;
}

/**
 * The continuation queued before an account-order move. It is queued first and may end up
 * delivered on either account: after the move, or on the thread's own account when the move is
 * refused and the limit later resets. So it claims neither; the switch records the move itself.
 */
export const USAGE_LIMIT_ORDER_CONTINUATION_TEXT =
  "Your previous turn stopped at a usage limit. Check what was already done, then continue the authorized work, following the owner's latest instructions.";

/** Turns a provider usage report into a reading: limited while any window is used up. */
export function readingFromProviderUsage(
  usage: ProviderUsage | undefined,
  now: number,
): AccountUsageReading {
  if (!usage || usage.status !== "available") return { kind: "unknown" };
  const resets = usage.windows
    .filter((window) => (window.usedPct ?? 0) >= 100 || window.remainingPct === 0)
    .map((window) => window.resetsAt)
    .filter((resetsAt): resetsAt is string => !!resetsAt && Date.parse(resetsAt) > now)
    .sort();
  const resetsAt = resets.at(-1);
  return resetsAt ? { kind: "limited", resetsAt } : { kind: "available" };
}

/**
 * Continues threads that stopped at a provider usage limit once the limit resets.
 *
 * One daemon-owned timer scans stored threads every minute. Each account releases one
 * thread at a time, oldest stop first, through the message queue, which survives restarts
 * and leaves owner-paused queues alone.
 */
export class UsageLimitResumeService {
  private timer: ReturnType<typeof setInterval> | null = null;
  private running = false;
  private stopped = false;
  private readonly lastRelease = new Map<string, number>();
  private readonly now: () => number;
  private readonly graceMs: number;
  private readonly staggerMs: number;
  private readonly unknownResetRetryMs: number;
  private readonly maxAttempts: number;

  constructor(private readonly options: UsageLimitResumeOptions) {
    this.now = options.now ?? Date.now;
    this.graceMs = options.graceMs ?? 2 * 60_000;
    this.staggerMs = options.staggerMs ?? 2 * 60_000;
    this.unknownResetRetryMs = options.unknownResetRetryMs ?? 30 * 60_000;
    this.maxAttempts = options.maxAttempts ?? 3;
  }

  start(): void {
    if (this.timer || this.stopped) return;
    this.timer = setInterval(() => {
      void this.tick().catch((error: unknown) => {
        this.options.logger.warn({ err: error }, "Usage-limit resume scan failed");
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
    if (this.running || this.stopped || this.options.agentManager.isRestartDraining()) return;
    this.running = true;
    try {
      const records = await this.options.agentStorage.list();
      const continued = new Set(
        records.map((record) => record.labels[CONTINUED_FROM_LABEL]).filter(Boolean),
      );
      const byProvider = new Map<
        string,
        Array<{ id: string; hold: UsageLimitHold; model?: string }>
      >();
      for (const record of records) {
        const hold = waitingHold(record);
        if (!hold || continued.has(record.id)) continue;
        const held = byProvider.get(record.provider) ?? [];
        held.push({
          id: record.id,
          hold,
          model: quotaModelForThread(
            record,
            this.options.agentManager.resolveProviderType(record.provider),
          ),
        });
        byProvider.set(record.provider, held);
      }
      for (const [provider, held] of byProvider) {
        if (this.stopped || this.options.agentManager.isRestartDraining()) return;
        if (!this.options.autoResumeEnabled(provider)) continue;
        held.sort((a, b) => a.hold.stoppedAt.localeCompare(b.hold.stoppedAt));
        const staying = await this.moveAlongAccountOrder(held);
        await this.releaseNext(provider, staying);
      }
      if (!this.stopped && !this.options.agentManager.isRestartDraining()) {
        await this.options.recheckWaitingQueues?.().catch((error: unknown) => {
          this.options.logger.warn({ err: error }, "Waiting-queue quota recheck failed");
        });
      }
    } finally {
      this.running = false;
    }
  }

  /**
   * Threads the owner's account order can move now continue there instead of waiting.
   * KNOWN-LIMITATION(account-order-move-delay): a limit-stopped thread moves on the next
   * once-a-minute resume pass, not right after its stop settles; accepted because the pass
   * already owns stop settlement and a minute's wait is safe; to close: trigger this pass from
   * settlement of the stop.
   */
  private async moveAlongAccountOrder(
    held: Array<{ id: string; hold: UsageLimitHold; model?: string }>,
  ): Promise<Array<{ id: string; hold: UsageLimitHold; model?: string }>> {
    const move = this.options.agentManager.continueUsageLimitOnNextAccount;
    if (!move) return held;
    const staying: typeof held = [];
    for (const entry of held) {
      if (this.stopped || this.options.agentManager.isRestartDraining()) return staying;
      const moved = await move
        .call(this.options.agentManager, entry.id, USAGE_LIMIT_ORDER_CONTINUATION_TEXT)
        .catch((error: unknown) => {
          this.options.logger.warn({ err: error, agentId: entry.id }, "Account-order move failed");
          return false;
        });
      if (moved) this.options.logger.info({ agentId: entry.id }, "Usage-limit stop moved account");
      else staying.push(entry);
    }
    return staying;
  }

  private async releaseNext(
    provider: string,
    held: Array<{ id: string; hold: UsageLimitHold; model?: string }>,
  ): Promise<void> {
    const now = this.now();
    const last = this.lastRelease.get(provider);
    if (last !== undefined && now - last < this.staggerMs) return;
    const due = held.filter(({ hold }) => now >= this.dueAt(provider, hold));
    if (!due.length) return;

    // Stops without a reported reset ask the account's usage reader when it frees up.
    const readings = await this.refreshUnknownResets(provider, due);

    for (const { id, hold, model } of due) {
      if (this.stopped || this.options.agentManager.isRestartDraining()) return;
      if (!hold.resetsAt && readings.get(retryReadingKey(model, hold))?.kind === "limited")
        continue;
      if (hold.attempts >= this.maxAttempts) {
        await this.options.agentManager.updateUsageLimitHold(id, (current) =>
          current && !current.releasedAt ? { ...current, gaveUp: true } : undefined,
        );
        continue;
      }
      try {
        const result = await this.options.agentManager.resumeAfterUsageLimit(id, {
          manual: false,
          text: usageLimitContinuationText(hold, { manual: false, now }),
        });
        // A paused queue keeps the thread waiting until the owner resumes the queue.
        if (result === false) continue;
        this.lastRelease.set(provider, now);
        if (result) this.options.onProviderRecovered?.(provider, model);
        this.options.logger.info({ agentId: id, provider }, "Usage-limit continuation queued");
        return;
      } catch (error) {
        this.options.logger.warn({ err: error, agentId: id }, "Usage-limit continuation failed");
      }
    }
  }

  private async refreshUnknownResets(
    provider: string,
    due: Array<{ id: string; hold: UsageLimitHold; model?: string }>,
  ): Promise<Map<string, AccountUsageReading>> {
    const readings = new Map<string, AccountUsageReading>();
    for (const { id, hold, model } of due) {
      if (hold.resetsAt) continue;
      const key = retryReadingKey(model, hold);
      let reading = readings.get(key);
      if (!reading) {
        reading = await this.options
          .readUsage(provider, model, hold.claudeModelFamily)
          .catch((error: unknown) => {
            this.options.logger.warn({ err: error, provider, model }, "Usage reading failed");
            return { kind: "unknown" } as const;
          });
        readings.set(key, reading);
      }
      if (reading.kind === "limited") {
        await this.setResetsAt(id, reading.resetsAt);
      }
    }
    return readings;
  }

  private dueAt(provider: string, hold: UsageLimitHold): number {
    if (hold.resetsAt) {
      const knownResetAt = this.options.knownResetAt?.(provider) ?? null;
      return Date.parse(hold.resetsAt) + holdGraceMs(hold, knownResetAt, this.graceMs);
    }
    if (
      hold.attempts === 0 &&
      this.options.agentManager.resolveProviderType(provider) === "claude"
    ) {
      return Date.parse(hold.stoppedAt) + USAGE_LIMIT_UNKNOWN_RESET_MS + this.graceMs;
    }
    return Date.parse(hold.stoppedAt) + this.unknownResetRetryMs * (hold.attempts + 1);
  }

  private async setResetsAt(agentId: string, resetsAt: string): Promise<void> {
    await this.options.agentManager.updateUsageLimitHold(agentId, (current) =>
      current && !current.releasedAt && !current.resetsAt ? { ...current, resetsAt } : undefined,
    );
  }
}

/** A hold that may continue automatically: not released, opted out, given up or owned elsewhere. */
function waitingHold(record: StoredAgentRecord): UsageLimitHold | null {
  const hold = record.config?.usageLimitHold;
  if (!hold || hold.releasedAt || hold.optOut || hold.gaveUp) return null;
  // A worker team's pause is released together with the hold, so it does not block here.
  if (record.archivedAt || record.internal) return null;
  if (record.owner || record.config?.controllerExecutionId) return null;
  return hold;
}
