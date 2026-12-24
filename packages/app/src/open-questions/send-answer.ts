import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import {
  questionFingerprint,
  type AgentQuestion,
  type QuestionAnswerUpload,
} from "@getpaseo/protocol/agent-questions";
import type { QueueSnapshot } from "@getpaseo/protocol/message-queue";
import { encodeAttachmentsForSend } from "@/attachments/service";
import type { AttachmentMetadata } from "@/attachments/types";
import { useSessionStore, type Agent } from "@/stores/session-store";
import { classifyHostError, toErrorMessage } from "@/utils/error-messages";
import { clearQuestionDraftAttachments, questionDraftKey } from "./drafts";
import {
  findQuestion,
  heldAnswerKey,
  setHeldAnswer,
  setUnsavedAnswer,
  unsavedAnswerKey,
  unsavedMessage,
  useHeldAnswerStore,
  withQuestion,
  type AnswerInput,
  type HeldAnswer,
  type QuestionLists,
  type UnsavedAnswer,
} from "./held-answers";

/**
 * Sends the owner's answers and deletions. This lives outside React because the form that sent an
 * answer is gone the moment the answer is given.
 */

export interface AnswerTarget {
  serverId: string;
  agentId: string;
  client: Pick<DaemonClient, "answerAgentQuestion" | "dismissAgentQuestion" | "uploadFile">;
  /** Reads the thread's questions from the Host again, to learn what became of an answer. */
  refresh: () => Promise<QuestionLists>;
  onFailed: (error: unknown) => void;
}

const ANSWER_EXT_BY_MIME: Readonly<Record<string, string>> = {
  "image/png": ".png",
  "image/jpeg": ".jpg",
  "image/gif": ".gif",
  "image/webp": ".webp",
  "image/avif": ".avif",
};

/** Photos already on the Host, by host and attachment, so sending again skips them. */
const uploadedPhotos = new Map<string, QuestionAnswerUpload>();

function normalizedAnswerUploadFileName(attachment: AttachmentMetadata, mimeType: string): string {
  const mime = mimeType.trim().toLowerCase();
  const ext = ANSWER_EXT_BY_MIME[mime] ?? ".png";
  const raw = attachment.fileName?.trim() || `image-${attachment.id}`;
  const withoutExt = raw.replace(/\.[a-z0-9]+$/i, "");
  return `${withoutExt || "image"}${ext}`;
}

async function uploadAnswerAttachments(
  { client, serverId }: AnswerTarget,
  attachments: readonly AttachmentMetadata[],
): Promise<QuestionAnswerUpload[]> {
  const uploads: QuestionAnswerUpload[] = [];
  for (const attachment of attachments) {
    const cacheKey = `${serverId}:${attachment.id}`;
    const cached = uploadedPhotos.get(cacheKey);
    if (cached) {
      uploads.push(cached);
      continue;
    }
    const encoded = await encodeAttachmentsForSend([attachment]);
    const payload = encoded?.[0];
    if (!payload) {
      throw new Error("An attached photo could not be read for upload.");
    }
    const binary = atob(payload.data);
    const bytes = Uint8Array.from(binary, (character) => character.charCodeAt(0));
    const result = await client.uploadFile({
      fileName: normalizedAnswerUploadFileName(attachment, payload.mimeType),
      mimeType: payload.mimeType,
      bytes,
    });
    if (!result.file) {
      throw new Error(result.error ?? "An attached photo could not be uploaded.");
    }
    const uploaded: QuestionAnswerUpload = {
      id: result.file.id,
      fileName: result.file.fileName,
      mimeType: result.file.mimeType,
      size: result.file.size,
    };
    uploadedPhotos.set(cacheKey, uploaded);
    uploads.push(uploaded);
  }
  return uploads;
}

function updateThread(serverId: string, agentId: string, change: (agent: Agent) => Agent): void {
  const swap = (current: Map<string, Agent>) => {
    const agent = current.get(agentId);
    const updated = agent ? change(agent) : undefined;
    if (!updated || updated === agent) return current;
    return new Map(current).set(agentId, updated);
  };
  const store = useSessionStore.getState();
  store.setAgents(serverId, swap);
  store.setAgentDetails(serverId, swap);
}

function currentQuestion(
  serverId: string,
  agentId: string,
  questionId: string,
): AgentQuestion | undefined {
  const session = useSessionStore.getState().sessions[serverId];
  const agent = session?.agentDetails.get(agentId) ?? session?.agents.get(agentId);
  return agent && findQuestion(agent, questionId);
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

/** Closes the question on every surface. Null when there is nothing to send. */
function hold(
  { serverId, agentId, onFailed }: AnswerTarget,
  questionId: string,
  input: AnswerInput | null,
): AgentQuestion | null {
  const key = heldAnswerKey(serverId, agentId, questionId);
  // The first tap is on its way or already saved; another adds nothing.
  if (useHeldAnswerStore.getState().held.has(key)) return null;
  const question = currentQuestion(serverId, agentId, questionId);
  if (question?.status !== "open") {
    onFailed(new Error("This question is no longer open."));
    return null;
  }
  const shown = input ? answeredVersion(question, input) : null;
  setUnsavedAnswer(unsavedAnswerKey(serverId, question), null);
  setHeldAnswer(key, { serverId, agentId, questionId, shown, open: question, state: "sending" });
  updateThread(serverId, agentId, (thread) => withQuestion(thread, questionId, shown));
  return question;
}

type ThreadAddress = Pick<AnswerTarget, "serverId" | "agentId">;

function heldAnswer({ serverId, agentId }: ThreadAddress, questionId: string) {
  return useHeldAnswerStore.getState().held.get(heldAnswerKey(serverId, agentId, questionId));
}

/** Settles an answer as closed: with the Host's version, null when it is gone, or as shown. */
function confirm(
  address: ThreadAddress,
  questionId: string,
  saved: AgentQuestion | null | undefined,
): void {
  const { serverId, agentId } = address;
  const entry = heldAnswer(address, questionId);
  // A snapshot can bring the saved answer before the reply does.
  if (!entry || entry.state === "saved") return;
  const previous = entry.shown;
  // A new object, so everything that reads the thread sees that it is saved now.
  const shown = saved === undefined ? previous && { ...previous } : saved;
  setHeldAnswer(heldAnswerKey(serverId, agentId, questionId), { ...entry, shown, state: "saved" });
  if (!previous && !shown) return;
  updateThread(serverId, agentId, (thread) =>
    findQuestion(thread, questionId) === (previous ?? undefined)
      ? withQuestion(thread, questionId, shown)
      : thread,
  );
}

function putBack({ serverId, agentId }: ThreadAddress, entry: HeldAnswer): void {
  setHeldAnswer(heldAnswerKey(serverId, agentId, entry.questionId), null);
  updateThread(serverId, agentId, (thread) => withQuestion(thread, entry.questionId, entry.open));
}

/** Long enough for a dropped connection to come back between two reads. */
const READ_AGAIN_DELAY_MS = 3_000;

/** Asks the Host what became of an answer, and settles it if the question is closed there. */
async function checkWithHost(
  target: AnswerTarget,
  questionId: string,
  attempts: number,
): Promise<void> {
  const entry = heldAnswer(target, questionId);
  if (entry?.state !== "sending") return;
  const key = heldAnswerKey(target.serverId, target.agentId, questionId);
  setHeldAnswer(key, { ...entry, state: "checking" });
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    if (attempt > 1) await new Promise((resolve) => setTimeout(resolve, READ_AGAIN_DELAY_MS));
    try {
      const current = findQuestion(await target.refresh(), questionId);
      if (current?.status !== "open") confirm(target, questionId, current ?? null);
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

/**
 * Nothing says the answer was saved. The Host is asked before the question opens again: the reply
 * may be all that was lost, or another device may have answered first.
 */
async function settleFailure(
  target: AnswerTarget,
  question: AgentQuestion,
  { input, error, sent }: { input: AnswerInput | null; error: unknown; sent: boolean },
): Promise<void> {
  const refused = !sent || classifyHostError(error) === "other";
  if (sent) await checkWithHost(target, question.id, refused ? 1 : 2);
  const entry = heldAnswer(target, question.id);
  if (!refused && wasTaken(entry, input)) return;
  const waiting = entry && entry.state !== "saved" ? entry : null;
  const unsaved: UnsavedAnswer = {
    input,
    fingerprint: questionFingerprint(question),
    // Closed on the Host with another answer settles it as surely as a refusal does. A question
    // that is simply gone does not: nothing is left there to say whose answer closed it.
    certain: refused || (entry?.state === "saved" && entry.shown !== null),
    reason: toErrorMessage(error),
  };
  setUnsavedAnswer(unsavedAnswerKey(target.serverId, question), unsaved);
  if (waiting) putBack(target, waiting);
  const what = input ? "Your answer" : "Deleting the question";
  target.onFailed(new Error(unsavedMessage(what, unsaved)));
}

/** The Host queues each saved answer for its thread under this id, followed by the question's. */
const QUEUED_ANSWER_PREFIX = "question-answer-";

/**
 * A thread's queue lists an answer only once the Host has saved it, and can arrive long before
 * the thread itself does. So a question whose answer is queued never shows as open.
 */
export function acceptQueuedAnswers(
  serverId: string,
  { agentId, items }: Pick<QueueSnapshot, "agentId" | "items">,
): void {
  for (const item of items) {
    if (item.id.startsWith(QUEUED_ANSWER_PREFIX)) {
      const questionId = item.id.slice(QUEUED_ANSWER_PREFIX.length);
      acceptQueuedAnswer({ serverId, agentId }, questionId, item.text);
    }
  }
}

/** The answer as the queued message words it; `sent` when that is the one this app sent. */
function queuedAnswer(open: AgentQuestion, text: string, sent: string | undefined): AgentQuestion {
  const mine = sent !== undefined && text.includes(`Answer: ${sent}`);
  return {
    ...open,
    status: "answered",
    answer: mine ? sent : (/^Answer: (.*)$/m.exec(text)?.[1] ?? ""),
    answeredAt: new Date().toISOString(),
  };
}

function acceptQueuedAnswer(address: ThreadAddress, questionId: string, text: string): void {
  const { serverId, agentId } = address;
  const key = heldAnswerKey(serverId, agentId, questionId);
  const { held, unsaved } = useHeldAnswerStore.getState();
  const entry = held.get(key);
  if (entry) {
    // Another device can have answered first; then the queued words are the ones that count.
    const saved = queuedAnswer(entry.open, text, entry.shown?.answer);
    confirm(address, questionId, saved.answer === entry.shown?.answer ? undefined : saved);
    return;
  }
  const open = currentQuestion(serverId, agentId, questionId);
  if (open?.status !== "open") return;
  const sent = unsaved.get(unsavedAnswerKey(serverId, open))?.input?.answer;
  const shown = queuedAnswer(open, text, sent);
  setHeldAnswer(key, { ...address, questionId, shown, open, state: "saved" });
  updateThread(serverId, agentId, (thread) => withQuestion(thread, questionId, shown));
}

/** Shows the answer everywhere at once, sends it, and puts the question back if it is not saved. */
export async function sendQuestionAnswer(target: AnswerTarget, input: AnswerInput): Promise<void> {
  const { serverId, agentId, client } = target;
  const { questionId, answer, attachments, draftKey, ...details } = input;
  const question = hold(target, questionId, input);
  if (!question) return;
  let sent = false;
  try {
    const uploaded = attachments?.length ? await uploadAnswerAttachments(target, attachments) : [];
    sent = true;
    const questions = await client
      .answerAgentQuestion(agentId, questionId, answer, {
        ...details,
        ...(uploaded.length ? { attachments: uploaded } : {}),
      })
      .finally(() => {
        // After a refusal the Host may no longer have the photos, so sending again uploads them.
        for (const attachment of attachments ?? []) {
          uploadedPhotos.delete(`${serverId}:${attachment.id}`);
        }
      });
    if (draftKey) clearQuestionDraftAttachments(draftKey);
    confirm(
      target,
      questionId,
      questions.find((item) => item.id === questionId && item.status !== "open"),
    );
  } catch (error) {
    await settleFailure(target, question, { input, error, sent });
  }
}

/** Deletes a question without answering it, on the same terms. */
export async function deleteQuestion(target: AnswerTarget, questionId: string): Promise<void> {
  const question = hold(target, questionId, null);
  if (!question) return;
  try {
    await target.client.dismissAgentQuestion(target.agentId, questionId);
    clearQuestionDraftAttachments(questionDraftKey(target.serverId, question));
    confirm(target, questionId, undefined);
  } catch (error) {
    await settleFailure(target, question, { input: null, error, sent: true });
  }
}
