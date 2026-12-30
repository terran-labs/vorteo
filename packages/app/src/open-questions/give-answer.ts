import { questionFingerprint, type AgentQuestion } from "@getpaseo/protocol/agent-questions";
import { toErrorMessage } from "@/utils/error-messages";
import {
  findQuestion,
  heldAnswerKey,
  setHeldAnswer,
  setUnsavedAnswer,
  unsavedAnswerKey,
  unsavedMessage,
  useHeldAnswerStore,
  type AnswerInput,
  type HeldAnswer,
  type QuestionLists,
  type UnsavedAnswer,
} from "./held-answers";

/**
 * The rules every answer follows, wherever its question lives: it shows at once and is sent once;
 * when nothing says it was saved, the Host is asked before the question opens again; and the
 * words are kept. This lives outside React because the form that sent an answer is gone the
 * moment the answer is given.
 */

export interface AnswerPlace {
  serverId: string;
  /** The thread that asked, or the project for a Factory question. */
  agentId: string;
  /**
   * Shows this version of a question there, or none when null. With `instead`, only where that
   * is what shows by now.
   */
  show: (
    questionId: string,
    version: AgentQuestion | null,
    instead?: { of: AgentQuestion | null },
  ) => void;
}

export interface AnswerRoute extends AnswerPlace {
  /** The question as it shows there now. */
  find: (questionId: string) => AgentQuestion | undefined;
  /** Reads the place's questions from the Host again, to learn what became of an answer. */
  refresh: () => Promise<QuestionLists>;
  /** Whether this failure proves the answer was not saved, rather than only lost its reply. */
  refused: (error: unknown) => boolean;
  onFailed: (error: unknown) => void;
}

function answeredVersion(question: AgentQuestion, input: AnswerInput): AgentQuestion {
  return {
    ...question,
    status: "answered",
    answer: input.answer,
    answeredAt: new Date().toISOString(),
    answerSource: input.source,
    ...(input.optionIds?.length ? { answerOptionIds: input.optionIds } : {}),
    ...(input.note ? { answerNote: input.note } : {}),
  };
}

function heldAnswer({ serverId, agentId }: AnswerPlace, questionId: string) {
  return useHeldAnswerStore.getState().held.get(heldAnswerKey(serverId, agentId, questionId));
}

/** Closes the question on every surface. Null when there is nothing to send. */
function hold(
  route: AnswerRoute,
  questionId: string,
  input: AnswerInput | null,
): AgentQuestion | null {
  // The first tap is on its way or already saved; another adds nothing.
  if (heldAnswer(route, questionId)) return null;
  const { serverId, agentId } = route;
  const question = route.find(questionId);
  if (question?.status !== "open") {
    route.onFailed(new Error("This question is no longer open."));
    return null;
  }
  const shown = input ? answeredVersion(question, input) : null;
  setUnsavedAnswer(unsavedAnswerKey(serverId, question), null);
  setHeldAnswer(heldAnswerKey(serverId, agentId, questionId), {
    serverId,
    agentId,
    questionId,
    shown,
    open: question,
    state: "sending",
  });
  route.show(questionId, shown);
  return question;
}

/** Settles an answer as closed: with the Host's version, null when it is gone, or as shown. */
export function confirmAnswer(
  place: AnswerPlace,
  questionId: string,
  saved: AgentQuestion | null | undefined,
): void {
  const entry = heldAnswer(place, questionId);
  // A snapshot can bring the saved answer before the reply does.
  if (!entry || entry.state === "saved") return;
  const previous = entry.shown;
  // A new object, so everything that reads the question sees that it is saved now.
  const shown = saved === undefined ? previous && { ...previous } : saved;
  const key = heldAnswerKey(place.serverId, place.agentId, questionId);
  setHeldAnswer(key, { ...entry, shown, state: "saved" });
  if (previous || shown) place.show(questionId, shown, { of: previous });
}

/** Long enough for a dropped connection to come back between two reads. */
const READ_AGAIN_DELAY_MS = 3_000;

/** Asks the Host what became of an answer, and settles it if the question is closed there. */
async function checkWithHost(
  route: AnswerRoute,
  questionId: string,
  attempts: number,
): Promise<void> {
  const entry = heldAnswer(route, questionId);
  if (entry?.state !== "sending") return;
  const key = heldAnswerKey(route.serverId, route.agentId, questionId);
  setHeldAnswer(key, { ...entry, state: "checking" });
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    if (attempt > 1) await new Promise((resolve) => setTimeout(resolve, READ_AGAIN_DELAY_MS));
    try {
      const current = findQuestion(await route.refresh(), questionId);
      if (current?.status !== "open") confirmAnswer(route, questionId, current ?? null);
      return;
    } catch {
      // The next attempt, or the question opening again, covers a read that failed.
    }
  }
}

/** Whether the Host closed the question with this very answer, or deleted it as asked. */
function wasTaken(entry: HeldAnswer | undefined, input: AnswerInput | null): boolean {
  if (entry?.state !== "saved") return false;
  return input ? entry.shown?.answer === input.answer : !entry.shown;
}

async function settleFailure(
  route: AnswerRoute,
  question: AgentQuestion,
  { input, error, sent }: { input: AnswerInput | null; error: unknown; sent: boolean },
): Promise<void> {
  const refused = !sent || route.refused(error);
  if (sent) await checkWithHost(route, question.id, refused ? 1 : 2);
  const entry = heldAnswer(route, question.id);
  if (!refused && wasTaken(entry, input)) return;
  if (!refused && entry?.state === "saved" && !entry.shown) {
    // Gone from the Host's list, with nothing left there to say whose answer closed it.
    route.onFailed(new Error("The question closed before your answer was confirmed."));
    return;
  }
  const waiting = entry && entry.state !== "saved" ? entry : null;
  const unsaved: UnsavedAnswer = {
    input,
    fingerprint: questionFingerprint(question),
    // Closed on the Host with another answer settles it as surely as a refusal does.
    certain: refused || entry?.state === "saved",
    reason: toErrorMessage(error),
  };
  setUnsavedAnswer(unsavedAnswerKey(route.serverId, question), unsaved);
  if (waiting) {
    setHeldAnswer(heldAnswerKey(route.serverId, route.agentId, question.id), null);
    route.show(question.id, waiting.open);
  }
  const what = input ? "Your answer" : "Deleting the question";
  route.onFailed(new Error(unsavedMessage(what, unsaved)));
}

export const OFFLINE_QUEUED_ANSWER = Symbol("offline-queued-answer");

/**
 * Gives an answer, or deletes the question when `input` is null. `send` resolves with the saved
 * version if the Host returned one, `OFFLINE_QUEUED_ANSWER` if held for reconnect delivery, and
 * calls `leaving` just before the answer itself goes out: a failure before that is known not to
 * have reached the Host.
 */
export async function giveAnswer(
  route: AnswerRoute,
  questionId: string,
  input: AnswerInput | null,
  send: (
    question: AgentQuestion,
    leaving: () => void,
  ) => Promise<AgentQuestion | typeof OFFLINE_QUEUED_ANSWER | undefined>,
): Promise<void> {
  const question = hold(route, questionId, input);
  if (!question) return;
  let sent = false;
  try {
    const saved = await send(question, () => {
      sent = true;
    });
    if (saved === OFFLINE_QUEUED_ANSWER) return;
    confirmAnswer(route, questionId, saved);
  } catch (error) {
    await settleFailure(route, question, { input, error, sent });
  }
}
