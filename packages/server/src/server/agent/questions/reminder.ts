import { readFile } from "node:fs/promises";
import path from "node:path";
import type { AgentQuestion } from "@getpaseo/protocol/agent-questions";
import type { MutableDaemonConfig } from "@getpaseo/protocol/messages";
import { z } from "zod";
import { writePrivateFileAtomicSync } from "../../private-files.js";
import type { StoredAgentRecord } from "../agent-storage.js";
import { ownerReminderDue } from "./model.js";

/**
 * COMPAT(questionReminder): the choice lives beside config.json, never inside it: a daemon from
 * before the setting validates config.json strictly and would refuse to start with an unknown
 * key. It never reads this file, so a rollback needs no preparation. (The same pattern as
 * question-extraction.json, extraction-file.ts.)
 */
export const QUESTION_REMINDER_FILE = "question-reminder.json";

const QuestionReminderSettingSchema = z.object({
  enabled: z.boolean(),
  /** When reminders were last switched on. Questions that reached the owner earlier are left alone. */
  since: z.string().datetime().optional(),
});
type QuestionReminderSetting = z.infer<typeof QuestionReminderSettingSchema>;
type QuestionReminderChoice = NonNullable<MutableDaemonConfig["questionReminder"]>;

async function readSetting(paseoHome: string): Promise<QuestionReminderSetting | null> {
  try {
    const text = await readFile(path.join(paseoHome, QUESTION_REMINDER_FILE), "utf8");
    return QuestionReminderSettingSchema.parse(JSON.parse(text));
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return null;
    throw error;
  }
}

/**
 * The stored choice, on by default. The first read on a Host saves it with the time, so the
 * questions already waiting when reminders first arrive are not all announced at once. Off when
 * the file cannot be read: silence is the safer failure.
 */
export async function loadQuestionReminderSetting(
  paseoHome: string,
  now: number,
  warn: (message: string) => void,
): Promise<QuestionReminderSetting> {
  try {
    const stored = await readSetting(paseoHome);
    if (stored) return stored;
    const first = { enabled: true, since: new Date(now).toISOString() };
    writeSetting(paseoHome, first);
    return first;
  } catch {
    warn(
      `${path.join(paseoHome, QUESTION_REMINDER_FILE)} could not be read. Waiting questions are not reminded.`,
    );
    return { enabled: false };
  }
}

function writeSetting(paseoHome: string, setting: QuestionReminderSetting): void {
  writePrivateFileAtomicSync(
    path.join(paseoHome, QUESTION_REMINDER_FILE),
    `${JSON.stringify(setting, null, 2)}\n`,
  );
}

/**
 * Written synchronously inside the config store's write, before the live config changes.
 * Switching on starts a new `since`, so nothing that waited while reminders were off is announced.
 */
export function writeQuestionReminderFile(
  paseoHome: string,
  choice: QuestionReminderChoice,
  now: number,
): void {
  writeSetting(
    paseoHome,
    choice.enabled ? { enabled: true, since: new Date(now).toISOString() } : { enabled: false },
  );
}

export interface QuestionReminderDependencies {
  setting(): Promise<QuestionReminderSetting>;
  records(): Promise<StoredAgentRecord[]>;
  /** Someone has the asking thread on screen, so nobody needs reminding yet. */
  threadOnScreen(agentId: string): boolean;
  /** Marks the question reminded if it is still due; null when it is not. */
  claim(
    agentId: string,
    questionId: string,
    now: number,
    since: string,
  ): Promise<AgentQuestion | null>;
  send(reminder: {
    agentId: string;
    threadTitle: string | null;
    question: AgentQuestion;
  }): Promise<void>;
  now(): number;
  warn(error: unknown, agentId: string): void;
  /** The daemon is stopping: the pass ends before its next question. */
  stopped?(): boolean;
}

/**
 * One look at every stored question: the owner gets one reminder for each that has waited
 * `QUESTION_REMINDER_AFTER_MS`. A question whose thread is on screen is left unmarked and checked
 * again on the next pass. The mark is saved before the notice is sent, whether or not any browser
 * is subscribed, so a question is never reminded twice. The cost of that order is a reminder that
 * is used up without arriving: when the Host stops between the mark and the send, or cannot
 * reach the push service at that moment, the question is not reminded again.
 */
export async function remindWaitingQuestions(deps: QuestionReminderDependencies): Promise<void> {
  const { enabled, since } = await deps.setting();
  if (!enabled || !since) return;
  const now = deps.now();
  for (const record of await deps.records()) {
    if (record.archivedAt || record.internal) continue;
    for (const question of record.questions ?? []) {
      if (!ownerReminderDue(question, now, since) || deps.threadOnScreen(record.id)) continue;
      if (deps.stopped?.()) return;
      try {
        const claimed = await deps.claim(record.id, question.id, now, since);
        if (!claimed) continue;
        await deps.send({
          agentId: record.id,
          threadTitle: record.title?.trim() || null,
          question: claimed,
        });
      } catch (error) {
        deps.warn(error, record.id);
      }
    }
  }
}
