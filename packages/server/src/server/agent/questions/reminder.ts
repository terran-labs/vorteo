import { readFile } from "node:fs/promises";
import path from "node:path";
import type { AgentQuestion } from "@getpaseo/protocol/agent-questions";
import type { MutableDaemonConfig } from "@getpaseo/protocol/messages";
import { z } from "zod";
import { writePrivateFileAtomicSync } from "../../private-files.js";
import type { StoredAgentRecord } from "../agent-storage.js";
import { ownerReminderDue, reachedOwnerAt } from "./model.js";

/**
 * COMPAT(questionReminder): the choice lives beside config.json, never inside it: a daemon from
 * before the setting validates config.json strictly and would refuse to start with an unknown
 * key. It never reads this file, so an older daemon starts without any preparation; a rollback
 * should still delete it, because `since` would be out of date after a later reinstall. (The same
 * pattern as question-extraction.json, extraction-file.ts.)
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

/**
 * More reminders than this in one pass go out as one notice. A Host that was off or asleep finds
 * every question that passed its 30 minutes meanwhile due at once.
 */
export const QUESTION_REMINDER_TOGETHER_ABOVE = 3;

/** One question the owner is reminded of. */
export interface QuestionReminder {
  agentId: string;
  threadTitle: string | null;
  question: AgentQuestion;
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
  send(reminder: QuestionReminder): Promise<void>;
  /** One notice for several reminders, the longest-waiting first. */
  sendTogether(reminders: QuestionReminder[]): Promise<void>;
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
 *
 * More than `QUESTION_REMINDER_TOGETHER_ABOVE` due in one pass are all marked first and then
 * announced by one notice, so a Host that was off for a while does not send one notice each.
 */
export async function remindWaitingQuestions(deps: QuestionReminderDependencies): Promise<void> {
  const { enabled, since } = await deps.setting();
  if (!enabled || !since) return;
  const now = deps.now();
  const due = await dueReminders(deps, now, since);
  const together = due.length > QUESTION_REMINDER_TOGETHER_ABOVE;
  const marked: QuestionReminder[] = [];
  for (const candidate of due) {
    if (deps.stopped?.()) break;
    const reminder = await claimReminder(deps, candidate, now, since);
    if (!reminder) continue;
    if (together) marked.push(reminder);
    else await sendReminder(deps, reminder);
  }
  // A claim is refused for a question answered meanwhile, so what was marked decides.
  if (marked.length > QUESTION_REMINDER_TOGETHER_ABOVE) {
    try {
      await deps.sendTogether(marked);
    } catch (error) {
      deps.warn(error, marked[0]!.agentId);
    }
    return;
  }
  for (const reminder of marked) await sendReminder(deps, reminder);
}

/** Every question due a reminder whose thread nobody has on screen, the longest-waiting first. */
async function dueReminders(
  deps: QuestionReminderDependencies,
  now: number,
  since: string,
): Promise<QuestionReminder[]> {
  const due: QuestionReminder[] = [];
  for (const record of await deps.records()) {
    if (record.archivedAt || record.internal || deps.threadOnScreen(record.id)) continue;
    for (const question of record.questions ?? []) {
      if (!ownerReminderDue(question, now, since)) continue;
      due.push({ agentId: record.id, threadTitle: record.title?.trim() || null, question });
    }
  }
  return due.sort((a, b) => reachedOwnerAt(a.question) - reachedOwnerAt(b.question));
}

/** Marks the question reminded; null when it is no longer due or the mark could not be saved. */
async function claimReminder(
  deps: QuestionReminderDependencies,
  candidate: QuestionReminder,
  now: number,
  since: string,
): Promise<QuestionReminder | null> {
  try {
    const question = await deps.claim(candidate.agentId, candidate.question.id, now, since);
    return question ? { ...candidate, question } : null;
  } catch (error) {
    deps.warn(error, candidate.agentId);
    return null;
  }
}

async function sendReminder(
  deps: QuestionReminderDependencies,
  reminder: QuestionReminder,
): Promise<void> {
  try {
    await deps.send(reminder);
  } catch (error) {
    deps.warn(error, reminder.agentId);
  }
}

/** The first two asking threads by name and how many more there are, for one shared notice. */
export function reminderThreadsLine(reminders: QuestionReminder[]): string {
  const threads = new Map<string, string | null>();
  for (const reminder of reminders) {
    if (!threads.has(reminder.agentId)) threads.set(reminder.agentId, reminder.threadTitle);
  }
  const named = [...threads.values()].filter((title): title is string => Boolean(title));
  const shown = named.slice(0, 2);
  const more = threads.size - shown.length;
  if (shown.length === 0) return "";
  return more > 0 ? `${shown.join(", ")} and ${more} more` : shown.join(", ");
}
