import type { AgentQuestion } from "@getpaseo/protocol/agent-questions";
import { PARENT_AGENT_ID_LABEL } from "@getpaseo/protocol/agent-labels";
import type { Logger } from "pino";
import { ensureUnarchivedAgentLoaded } from "../agent-loading.js";
import type { AgentManager } from "../agent-manager.js";
import { formatSystemNotificationPrompt } from "../agent-messages/index.js";
import type { AgentStorage, StoredAgentRecord } from "../agent-storage.js";
import { factoryProjectOf } from "../task-checklist/blocked-review.js";
import { defaultNoticeMessageId, dueDefaultNotice, type DefaultNotice } from "./model.js";

const SCAN_INTERVAL_MS = 30_000;
/** Threads that came due while the daemon was off are woken a few at a time. */
const THREADS_PER_SCAN = 3;
/** A closed thread that could not be told, or a failure, is not tried again before this long. */
const RETRY_INTERVAL_MS = 10 * 60_000;

interface DueThread {
  record: StoredAgentRecord;
  due: { question: AgentQuestion; notice: DefaultNotice }[];
}

function noticeText(question: AgentQuestion): string {
  // The wording is the agent's own, but it must not be able to close the envelope around it.
  const wording = question.question.replaceAll("<", "‹").replaceAll(">", "›");
  return formatSystemNotificationPrompt(
    [
      `This message is from the Host, not the owner. The default time of your question "${wording}" (${question.id}) passed without an answer.`,
      "Check get_questions first. If the question is still open, you may proceed with its recommended default. If you do, record that in the journal and leave the question open so the owner can still override it.",
      "This message grants no other authority and lifts no pause, hold or budget.",
    ].join("\n"),
  );
}

/** A thread belongs to the Factory project of its nearest ancestor that has a Factory role. */
function inPausedFactory(
  record: StoredAgentRecord,
  records: ReadonlyMap<string, StoredAgentRecord>,
  paused: ReadonlySet<string> | null,
): boolean {
  const seen = new Set<string>();
  let current: StoredAgentRecord | undefined = record;
  while (current && !seen.has(current.id)) {
    seen.add(current.id);
    const project = factoryProjectOf(current);
    if (project !== null) return paused === null || paused.has(project);
    current = records.get(current.labels[PARENT_AGENT_ID_LABEL] ?? "");
  }
  return false;
}

interface QuestionDefaultTimesOptions {
  agentManager: AgentManager;
  agentStorage: AgentStorage;
  logger: Logger;
  /** Factory projects the owner has paused or drained. A failed read makes every one wait. */
  pausedFactoryProjects: () => Promise<ReadonlySet<string>>;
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
  /** Notices this lifetime queued, so one the owner removed from the queue stays removed. */
  private readonly queued = new Set<string>();
  private readonly retryAfter = new Map<string, number>();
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
      const paused = await this.pausedFactoryProjects();
      const byId = new Map(records.map((record) => [record.id, record]));
      let woken = 0;
      for (const thread of threads) {
        if (woken >= THREADS_PER_SCAN || !this.canContinue()) return;
        if (inPausedFactory(thread.record, byId, paused)) continue;
        if (await this.tell(thread)) woken += 1;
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
          .recordQuestionDefault(record.id, notice, "defaultPassedAt")
          .catch((error: unknown) => {
            this.options.logger.warn(
              { err: error, agentId: record.id },
              "Passed question default time was not recorded",
            );
          });
      }
  }

  private async pausedFactoryProjects(): Promise<ReadonlySet<string> | null> {
    try {
      return await this.options.pausedFactoryProjects();
    } catch (error) {
      this.options.logger.warn({ err: error }, "Could not read paused Factory projects");
      return null;
    }
  }

  /**
   * Queues one notice for a thread that can run now; its next question waits for a later scan.
   * True when this started work, whether or not the notice could be queued.
   */
  private async tell({ record, due }: DueThread): Promise<boolean> {
    const { agentManager, logger } = this.options;
    const agentId = record.id;
    const next = due.find(({ notice }) => !this.queued.has(defaultNoticeMessageId(notice)));
    if (!next || (this.retryAfter.get(agentId) ?? 0) > this.now()) return false;
    let opened = false;
    try {
      if (!(await agentManager.canTakeDaemonNotice(agentId))) return false;
      if (!agentManager.getAgent(agentId)) {
        // Only a loaded thread shows whether its goal is paused or over budget.
        opened = true;
        this.retryAfter.set(agentId, this.now() + RETRY_INTERVAL_MS);
        await ensureUnarchivedAgentLoaded(agentId, this.options);
        if (!this.canContinue() || !(await agentManager.canTakeDaemonNotice(agentId))) return true;
      }
      const text = noticeText(next.question);
      if (!(await agentManager.queueQuestionDefaultNotice(agentId, next.notice, text)))
        return opened;
      this.queued.add(defaultNoticeMessageId(next.notice));
      this.retryAfter.delete(agentId);
      return true;
    } catch (error) {
      this.retryAfter.set(agentId, this.now() + RETRY_INTERVAL_MS);
      logger.warn({ err: error, agentId }, "A question's default time notice was not queued");
      return opened;
    }
  }
}
