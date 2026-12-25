import type { AgentQuestion } from "@getpaseo/protocol/agent-questions";
import type { Logger } from "pino";
import { ensureUnarchivedAgentLoaded } from "../agent-loading.js";
import type { AgentManager } from "../agent-manager.js";
import { formatSystemNotificationPrompt } from "../agent-messages/index.js";
import type { AgentStreamEvent, AgentTimelineItem } from "../agent-sdk-types.js";
import type { StoredAgentRecord } from "../agent-storage.js";
import {
  readFactoryAdmission,
  type FactoryAuthorityOptions,
} from "../task-checklist/factory-authority.js";
import { dueDefaultNotice, type DefaultNotice } from "./model.js";

const SCAN_INTERVAL_MS = 30_000;
/** Threads that came due while the daemon was off are woken a few at a time. */
const THREADS_PER_SCAN = 3;
/**
 * After a failure, a thread is not tried again before this long. Each further failure in a row
 * doubles the wait, so an outage does not fill the thread with notices.
 */
const RETRY_INTERVAL_MS = 10 * 60_000;
const MAX_RETRY_INTERVAL_MS = 2 * 60 * 60_000;
/**
 * A closed thread that failed to open, or was opened and then refused for a paused goal its record
 * does not show, is not opened again before this long. Once something else opens it, the next scan
 * tells it.
 */
const REOPEN_INTERVAL_MS = 6 * 60 * 60_000;

/** What a thread does in a turn, as opposed to what it is sent or thinks. */
const ACTIONS: ReadonlySet<AgentTimelineItem["type"]> = new Set(["assistant_message", "tool_call"]);

interface DueThread {
  record: StoredAgentRecord;
  due: { question: AgentQuestion; notice: DefaultNotice }[];
}

/** Names the question by ID alone, so its wording can never read as the Host's own. */
function noticeText({ questionId }: DefaultNotice): string {
  return formatSystemNotificationPrompt(
    [
      `This message is from the Host, not the owner. The default time of your question ${questionId} passed without an answer.`,
      "Check get_questions first. If the question is still open, you may proceed with its recommended default. If you do, record that in the journal and leave the question open so the owner can still override it.",
      "If you already acted on an earlier copy of this message, do nothing more.",
      "This message grants no other authority and lifts no pause, hold or budget.",
    ].join("\n"),
  );
}

interface QuestionDefaultTimesOptions extends FactoryAuthorityOptions {
  agentManager: AgentManager;
  logger: Logger;
  now?: () => number;
}

/**
 * Tells a thread once when the default time of its open question passes. One scan covers every
 * question. It never answers a question or applies its default. A thread that cannot run is left
 * alone, and a later scan asks again.
 */
export class QuestionDefaultTimes {
  private timer: ReturnType<typeof setInterval> | null = null;
  private stopped = false;
  private scanning = false;
  private readonly retryAfter = new Map<string, { at: number; failures: number }>();
  private readonly reopenAfter = new Map<string, number>();
  private readonly now: () => number;

  constructor(private readonly options: QuestionDefaultTimesOptions) {
    this.now = options.now ?? Date.now;
  }

  start(): void {
    if (this.timer || this.stopped) return;
    this.timer = setInterval(() => {
      void this.tick().catch((error: unknown) => {
        this.options.logger.warn({ err: error }, "Question default time scan failed");
      });
    }, SCAN_INTERVAL_MS);
    this.timer.unref();
  }

  stop(): void {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  async tick(): Promise<void> {
    if (this.scanning || !this.canContinue()) return;
    this.scanning = true;
    try {
      const records = await this.options.agentStorage.list();
      const threads = this.dueThreads(records);
      if (!threads.length) return;
      await this.recordPassed(threads);
      let woken = 0;
      for (const thread of threads) {
        if (woken >= THREADS_PER_SCAN || !this.canContinue()) return;
        if (await this.wake(thread)) woken += 1;
      }
    } finally {
      this.scanning = false;
    }
  }

  private canContinue(): boolean {
    return !this.stopped && !this.options.agentManager.isRestartDraining();
  }

  private dueThreads(records: readonly StoredAgentRecord[]): DueThread[] {
    const now = this.now();
    return records.flatMap((record) => {
      if (record.archivedAt || record.internal) return [];
      const due = (record.questions ?? []).flatMap((question) => {
        const notice = dueDefaultNotice(question, now);
        return notice ? [{ question, notice }] : [];
      });
      return due.length ? [{ record, due }] : [];
    });
  }

  /** The owner sees that the time passed even while the thread itself cannot run. */
  private async recordPassed(threads: readonly DueThread[]): Promise<void> {
    for (const { record, due } of threads)
      for (const { question, notice } of due) {
        if (question.defaultPassedAt) continue;
        await this.options.agentManager
          .recordQuestionDefault(
            record.id,
            notice,
            "defaultPassedAt",
            new Date(this.now()).toISOString(),
          )
          .catch((error: unknown) => {
            this.options.logger.warn(
              { err: error, agentId: record.id },
              "Passed question default time was not recorded",
            );
          });
      }
  }

  /**
   * Starts one turn on a thread that can run now; its next question waits for a later scan. True
   * when this opened or started the thread, whether or not it could be told.
   */
  private async wake({ record, due }: DueThread): Promise<boolean> {
    const { agentManager, logger } = this.options;
    const agentId = record.id;
    const { notice } = due[0]!;
    if ((this.retryAfter.get(agentId)?.at ?? 0) > this.now()) return false;
    let allows: (() => boolean) | null = null;
    const canContinue = () => allows?.() === true && this.canContinue();
    let opened = false;
    try {
      if (!agentManager.getAgent(agentId)) {
        if ((this.reopenAfter.get(agentId) ?? 0) > this.now()) return false;
        allows = (await readFactoryAdmission(this.options, agentId)).allows;
        if (!canContinue() || !(await agentManager.canOpenForDaemonNotice(agentId))) return false;
        if (!canContinue()) return false;
        opened = true;
        await ensureUnarchivedAgentLoaded(agentId, this.options);
      }
      // Read after the thread is open, because a project can be paused while it loads.
      allows = (await readFactoryAdmission(this.options, agentId)).allows;
      const stream = canContinue()
        ? await agentManager.startQuestionDefaultNotice(
            agentId,
            notice,
            noticeText(notice),
            canContinue,
          )
        : null;
      if (stream) void this.follow(agentId, notice, stream);
      else if (opened) this.reopenAfter.set(agentId, this.now() + REOPEN_INTERVAL_MS);
      return opened || stream !== null;
    } catch (error) {
      this.waitAfterFailure(agentId);
      if (opened) this.reopenAfter.set(agentId, this.now() + REOPEN_INTERVAL_MS);
      logger.warn({ err: error, agentId }, "A question's default time notice was not started");
      return opened;
    }
  }

  private waitAfterFailure(agentId: string): void {
    const failures = this.retryAfter.get(agentId)?.failures ?? 0;
    const wait = Math.min(RETRY_INTERVAL_MS * 2 ** failures, MAX_RETRY_INTERVAL_MS);
    this.retryAfter.set(agentId, { at: this.now() + wait, failures: failures + 1 });
  }

  /**
   * Reads the turn to its end. The notice stays due when the provider never started the turn, or
   * was briefly unavailable before the thread replied or used a tool: the thread is then idle, and
   * nothing is sure to start it. Once it did something, a second notice could apply the default
   * twice. A message can also start it before the next try, and it may then act on the copy in its
   * conversation, so the notice says to act once. Every other failure leaves the notice in the conversation for whatever continues the thread:
   * the Host after a usage limit, or whoever looks at the error.
   */
  private async follow(
    agentId: string,
    notice: DefaultNotice,
    stream: AsyncGenerator<AgentStreamEvent>,
  ): Promise<void> {
    const { agentManager, logger } = this.options;
    let started = false;
    let acted = false;
    let unavailable = false;
    try {
      for await (const event of stream) {
        if (event.type === "turn_started" && !started) {
          started = true;
          logger.info({ agentId, ...notice }, "Question default time notice turn started");
        }
        acted ||= event.type === "timeline" && ACTIONS.has(event.item.type);
        unavailable ||= event.type === "turn_failed" && event.code === "provider_unavailable";
      }
    } catch (error) {
      logger.warn({ err: error, agentId }, "A question's default time turn failed");
    }
    if (started && (acted || !unavailable)) {
      this.retryAfter.delete(agentId);
      return;
    }
    this.waitAfterFailure(agentId);
    await agentManager.takeBackQuestionDefaultNotice(agentId, notice).catch((error: unknown) => {
      logger.warn({ err: error, agentId }, "A failed default time notice was not taken back");
    });
  }
}
