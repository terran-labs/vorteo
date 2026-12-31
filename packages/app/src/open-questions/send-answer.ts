import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import {
  questionFingerprint,
  type AgentQuestion,
  type QuestionAnswerUpload,
} from "@getpaseo/protocol/agent-questions";
import type { QueueSnapshot } from "@getpaseo/protocol/message-queue";
import { encodeAttachmentsForSend } from "@/attachments/service";
import type { AttachmentMetadata } from "@/attachments/types";
import { useOfflineOutboxStore } from "@/offline-outbox/store";
import { useSessionStore, type Agent } from "@/stores/session-store";
import { classifyHostError } from "@/utils/error-messages";
import { clearQuestionDraftAttachments, questionDraftKey } from "./drafts";
import {
  confirmAnswer,
  giveAnswer,
  OFFLINE_QUEUED_ANSWER,
  type AnswerPlace,
  type AnswerRoute,
} from "./give-answer";
import {
  findQuestion,
  heldAnswerKey,
  setHeldAnswer,
  unsavedAnswerKey,
  useHeldAnswerStore,
  withQuestion,
  type AnswerInput,
  type QuestionLists,
} from "./held-answers";

/** Sends the owner's answers and deletions to the thread that asked, by the shared rules. */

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
  const raw = attachment.fileName?.trim();
  if (raw) {
    if (/\.[a-z0-9]{1,16}$/i.test(raw)) return raw;
    const ext = ANSWER_EXT_BY_MIME[mime];
    return ext ? `${raw}${ext}` : raw;
  }
  const ext = ANSWER_EXT_BY_MIME[mime] ?? "";
  return ext ? `image-${attachment.id}${ext}` : `attachment-${attachment.id}`;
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
      throw new Error("An attached file could not be read for upload.");
    }
    const binary = atob(payload.data);
    const bytes = Uint8Array.from(binary, (character) => character.charCodeAt(0));
    const result = await client.uploadFile({
      fileName: normalizedAnswerUploadFileName(attachment, payload.mimeType),
      mimeType: payload.mimeType,
      bytes,
    });
    if (!result.file) {
      throw new Error(result.error ?? "An attached file could not be uploaded.");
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

type ThreadAddress = Pick<AnswerTarget, "serverId" | "agentId">;

function onThread({ serverId, agentId }: ThreadAddress): AnswerPlace {
  return {
    serverId,
    agentId,
    show: (questionId, version, instead) =>
      updateThread(serverId, agentId, (thread) =>
        !instead || findQuestion(thread, questionId) === (instead.of ?? undefined)
          ? withQuestion(thread, questionId, version)
          : thread,
      ),
  };
}

function routeTo(target: AnswerTarget): AnswerRoute {
  return {
    ...onThread(target),
    find: (questionId) => currentQuestion(target.serverId, target.agentId, questionId),
    refresh: target.refresh,
    refused: (error) => classifyHostError(error) === "other",
    onFailed: target.onFailed,
  };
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
    const same = saved.answer === entry.shown?.answer;
    confirmAnswer(onThread(address), questionId, same ? undefined : saved);
    return;
  }
  const open = currentQuestion(serverId, agentId, questionId);
  if (open?.status !== "open") return;
  const sent = unsaved.get(unsavedAnswerKey(serverId, open))?.input?.answer;
  const shown = queuedAnswer(open, text, sent);
  setHeldAnswer(key, { ...address, questionId, shown, open, state: "saved" });
  onThread(address).show(questionId, shown);
}

/** Shows the answer everywhere at once, sends it, and puts the question back if it is not saved. */
export async function sendQuestionAnswer(target: AnswerTarget, input: AnswerInput): Promise<void> {
  const { serverId, agentId, client } = target;
  const { questionId, answer, attachments, draftKey, ...details } = input;
  await giveAnswer(routeTo(target), questionId, input, async (_question, leaving) => {
    const uploaded = attachments?.length ? await uploadAnswerAttachments(target, attachments) : [];
    leaving();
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
    return questions.find((item) => item.id === questionId && item.status !== "open");
  });
}

/**
 * Holds a plain-text question answer optimistically and persists it to the offline outbox so
 * it delivers automatically as soon as the host reconnects.
 */
export async function queueOfflineQuestionAnswer(
  address: ThreadAddress & { onFailed: (error: unknown) => void },
  input: AnswerInput,
): Promise<void> {
  if (input.attachments?.length) {
    address.onFailed(new Error("Reconnect to upload attached files before answering."));
    return;
  }
  const route: AnswerRoute = {
    ...onThread(address),
    find: (questionId) => currentQuestion(address.serverId, address.agentId, questionId),
    refresh: async () => ({}),
    refused: () => true,
    onFailed: address.onFailed,
  };
  await giveAnswer(route, input.questionId, input, async (question) => {
    useOfflineOutboxStore.getState().enqueueQuestionAnswer({
      serverId: address.serverId,
      agentId: address.agentId,
      questionId: input.questionId,
      questionText: question.question,
      answer: input.answer,
      source: input.source,
      optionIds: input.optionIds,
      note: input.note,
      shownFingerprint: input.shownFingerprint ?? questionFingerprint(question),
      draftKey: input.draftKey,
    });
    return OFFLINE_QUEUED_ANSWER;
  });
}

/** Deletes a question without answering it, on the same terms. */
export async function deleteQuestion(target: AnswerTarget, questionId: string): Promise<void> {
  await giveAnswer(routeTo(target), questionId, null, async (question, leaving) => {
    leaving();
    await target.client.dismissAgentQuestion(target.agentId, questionId);
    clearQuestionDraftAttachments(questionDraftKey(target.serverId, question));
    return undefined;
  });
}
