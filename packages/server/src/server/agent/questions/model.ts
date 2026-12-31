import { createHash, randomUUID } from "node:crypto";
import {
  isAllowedQuestionAnswerImageMime,
  questionAllowsOther,
  questionFingerprint,
  questionOptions,
  type AgentQuestion,
  type QuestionAnswerMedia,
  type QuestionAnswerUpload,
  type QuestionAnswerSource,
  type QuestionAudience,
  type QuestionEscalationHop,
  type QuestionInput,
  type QuestionMutation,
} from "@getpaseo/protocol/agent-questions";

const MAX_QUESTIONS = 200;
const MAX_ESCALATION_TRAIL = 20;
const MAX_QUESTION_LENGTH = 500;
const MAX_WHY_LENGTH = 2000;
const MAX_RECOMMENDED_LENGTH = 2000;
const MAX_NOTE_LENGTH = 500;
const MAX_TITLE_LENGTH = 200;
/** Closed questions beyond this many are pruned once answers are delivered. */
const RETAINED_CLOSED_QUESTIONS = 20;
const MIN_DEFAULT_WINDOW_MS = 15 * 60_000;
/** Questions whose askedBy starts with this were built by the daemon, not an agent. */
export const DAEMON_ASKED_BY_PREFIX = "daemon:";
/** Questions extracted automatically from assistant prose; always target the owner directly. */
export const AUTO_EXTRACT_ASKED_BY = "auto-extract";

export function questionHasOptionMedia(input: QuestionInput | undefined): boolean {
  if (!input || (input.kind !== "choice" && input.kind !== "multi")) return false;
  return input.options.some((option) => (option.media?.length ?? 0) > 0);
}

export class QuestionError extends Error {
  constructor(
    public readonly code: "not_found" | "conflict" | "invalid" | "unavailable",
    message: string,
  ) {
    super(message);
    this.name = "QuestionError";
  }
}

export type PendingQuestionBlockReason = "open_question" | "undelivered_answer";

export class OpenQuestionArchiveBlockedError extends Error {
  constructor(
    readonly agentId: string,
    readonly blockingAgentId: string,
    readonly reason: PendingQuestionBlockReason,
  ) {
    const scope =
      blockingAgentId === agentId
        ? `thread ${agentId}`
        : `subagent ${blockingAgentId} (which would be archived with ${agentId})`;
    const detail =
      reason === "open_question"
        ? "has an open question waiting for the owner"
        : "has an answered question waiting to be delivered";
    super(
      `Archive blocked: ${scope} ${detail}. Leave it open until the owner's answer is delivered or the question is withdrawn.`,
    );
    this.name = "OpenQuestionArchiveBlockedError";
  }
}

export function pendingQuestionBlockReason(
  questions: readonly Pick<AgentQuestion, "status" | "answerDeliveredAt">[] | null | undefined,
): PendingQuestionBlockReason | null {
  if (!questions?.length) return null;
  let hasUndeliveredAnswer = false;
  for (const question of questions) {
    if (question.status === "open") return "open_question";
    if (question.status === "answered" && !question.answerDeliveredAt) hasUndeliveredAnswer = true;
  }
  return hasUndeliveredAnswer ? "undelivered_answer" : null;
}

/** The answers in one thread's queue, and what holds that queue. Built by the queue service. */
export interface QueuedAnswers {
  paused: boolean;
  /** The first message failed or is unconfirmed, so nothing behind it is delivered. */
  blocked?: "delivery_failed" | "delivery_unconfirmed";
  /** By question ID; `sending` when the answer is on its way whatever the queue's pause says. */
  answers: ReadonlyMap<string, { sending: boolean }>;
}

export interface AnswerDeliveryContext {
  status: string;
  archived: boolean;
  /** A usage limit stopped the thread and its reset has not passed. */
  usageLimited: boolean;
  queue: QueuedAnswers | null;
}

function answerHoldReason(
  { status, usageLimited, queue }: AnswerDeliveryContext,
  sending: boolean,
): string | undefined {
  if (queue?.blocked) return queue.blocked;
  if (sending) return undefined;
  if (queue?.paused) return "queue_paused";
  if (usageLimited) return "usage_limit";
  return status === "error" ? "turn_failed" : undefined;
}

/**
 * Says where each saved answer that is still in its thread's queue is waiting. An answer that is
 * not queued, or whose thread is archived, will not be delivered as things stand, so it says
 * nothing. Returns new objects for the questions it changes: the stored list is never changed and
 * the field is never saved. Safe to run again on its own result.
 */
export function withAnswerDelivery(
  questions: AgentQuestion[],
  thread: AnswerDeliveryContext,
): AgentQuestion[] {
  const affected = (question: AgentQuestion) =>
    question.answerDelivery !== undefined ||
    (question.status === "answered" && !question.answerDeliveredAt);
  if (!questions.some(affected)) return questions;
  return questions.map((question) => {
    if (!affected(question)) return question;
    const { answerDelivery: _earlier, ...plain } = question;
    const queued = thread.archived ? undefined : thread.queue?.answers.get(question.id);
    if (!queued || question.status !== "answered" || question.answerDeliveredAt) return plain;
    const reason = answerHoldReason(thread, queued.sending);
    return {
      ...plain,
      answerDelivery: {
        state: reason ? "not_running" : "next_turn",
        since: question.answeredAt ?? question.askedAt,
        ...(reason ? { reason } : {}),
      },
    };
  });
}

export const QUESTION_GUIDANCE =
  "Resolve questions from the request, code, or sensible defaults whenever possible. Use update_questions for every question you ask the user or owner, including confirmations, clarifications, preferences and choices. Ask in conversation only when question tools are unavailable. Ask from the thread that owns the work; never proxy, copy, or re-ask a child or domain thread's owner question from a parent or coordinator thread, and leave any thread with an open question unarchived until answered or withdrawn. Pass audience \"owner\" on ask for product, UX, visual, priority, or authorization decisions that must go straight to the owner. Keep the question to one plain line, explain why it matters in why with Markdown (paragraphs, nested bullets, numbered steps, bold and inline code), list any checklist task IDs it blocks, and always give recommendedDefault. Use confirm for yes or no, choice for one named alternative, multi for multiple selections and text for open-ended answers. Include recommendedOptionIds for each non-text input. Mark a choice needsNote when it requires the owner's words, such as Change. Keep option descriptions and recommendedDefault short and plain. When the owner compares images, audio tracks or video cuts, attach the matching files directly to each choice or multi option with media: [{ path, caption? }]. Use absolute paths on the question’s host. Images open in the gallery and audio or video clips play in the card. In conversation, use ordinary Markdown file links for inline clip playback. Continue independent work while waiting. The owner's answer arrives as a message in this thread. Set defaultAppliesAfter only when, after weighing what waiting costs and how easily the default could be undone, you judge the owner would be fine coming back to find it applied; otherwise let the question wait. The Host messages this thread once when defaultAppliesAfter passes without an answer; you may then proceed with the recommended default. Record that in the journal and leave the question open so the owner can still override it. Withdraw a question as soon as it no longer needs the owner. Never answer your own question.";

export interface InitialQuestionRouting {
  audience: QuestionAudience;
  reviewerAgentId?: string;
  askedByTitle?: string;
}

interface AskContext {
  askedBy: string;
  now: string;
  taskIds: ReadonlySet<string>;
  /** The thread's latest timeline position, recorded on a new question. */
  askedSeq?: number;
  /** The timeline epoch that position belongs to. */
  askedEpoch?: string;
  /** Optional initial supervisor climb routing when the thread has an active parent supervisor. */
  routing?: InitialQuestionRouting;
}

export interface SupervisorAnswerInput {
  questionId: string;
  supervisorAgentId: string;
  supervisorTitle?: string;
  answer: string;
  optionIds?: string[];
  note?: string;
}

interface SupervisorAnswer extends SupervisorAnswerInput {
  now: string;
}

export interface EscalateQuestionInput {
  questionId: string;
  reviewerAgentId: string;
  reviewerTitle?: string;
  nextReviewerAgentId: string | null;
  question?: string;
  why?: string;
  recommendedDefault?: string;
  note?: string;
  stall?: boolean;
}

interface EscalateQuestionContext extends EscalateQuestionInput {
  now: string;
}

export interface EscalatedQuestions {
  questions: AgentQuestion[];
  escalated: AgentQuestion;
}

/** What the owner's client sends. Option fields come only from clients that render typed inputs. */
export interface OwnerAnswerInput {
  questionId: string;
  answer: string;
  answeredBy: string;
  optionIds?: string[];
  note?: string;
  source?: QuestionAnswerSource;
  answerMedia?: QuestionAnswerMedia[];
  /** The version the owner answered; a different current version refuses the answer. */
  shownFingerprint?: string;
}

interface OwnerAnswer extends OwnerAnswerInput {
  now: string;
}

export interface AnsweredQuestions {
  questions: AgentQuestion[];
  answered: AgentQuestion;
}

export interface PostponeQuestionInput {
  questionId: string;
  postponed: boolean;
}

export interface PostponedQuestions {
  questions: AgentQuestion[];
  question: AgentQuestion;
}

function requireTasks(blocks: string[] | undefined, taskIds: ReadonlySet<string>): void {
  const missing = blocks?.find((id) => !taskIds.has(id));
  if (missing !== undefined)
    throw new QuestionError("invalid", `Checklist task ${missing} does not exist in this thread.`);
}

type AskedFields = Pick<
  AgentQuestion,
  | "id"
  | "question"
  | "why"
  | "recommendedDefault"
  | "blocks"
  | "defaultAppliesAfter"
  | "input"
  | "recommendedOptionIds"
>;

/** Normalize option media for idempotent retry comparison, preserving frozen media IDs. */
function normalizeInputForCompare(input: QuestionInput | undefined): unknown {
  if (!input) return null;
  if (input.kind !== "choice" && input.kind !== "multi") return input;
  return {
    ...input,
    options: input.options.map((option) => ({
      id: option.id,
      label: option.label,
      description: option.description ?? null,
      media:
        option.media?.map((item) => ({
          id: item.id ?? null,
          caption: item.caption ?? null,
        })) ?? null,
    })),
  };
}

/** Field order is fixed so retried asks compare by value. */
function askedFields(question: AskedFields): string {
  return JSON.stringify([
    question.id,
    question.question,
    question.why,
    question.recommendedDefault,
    question.blocks ?? [],
    question.defaultAppliesAfter ?? null,
    normalizeInputForCompare(question.input),
    question.recommendedOptionIds ?? null,
  ]);
}

function requireOptionIds(input: QuestionInput | undefined, ids: string[], label: string): void {
  const known = new Set(questionOptions(input).map((option) => option.id));
  const unknown = ids.find((id) => !known.has(id));
  if (unknown !== undefined)
    throw new QuestionError(
      "invalid",
      `${label} ${unknown} is not one of this question's options.`,
    );
  if (new Set(ids).size !== ids.length)
    throw new QuestionError("invalid", `${label}s must not repeat.`);
}

/** Button questions need distinct options and a valid recommendation the owner can click. */
function requireInput(
  input: QuestionInput | undefined,
  recommendedOptionIds: string[] | undefined,
): void {
  if (!input || input.kind === "text") {
    if (recommendedOptionIds?.length)
      throw new QuestionError("invalid", "Free-text questions have no options to recommend.");
    return;
  }
  const options = questionOptions(input);
  if (new Set(options.map((option) => option.id)).size !== options.length)
    throw new QuestionError("invalid", "Option IDs must be unique.");
  if (input.kind === "multi" && input.options.some((option) => option.needsNote))
    throw new QuestionError(
      "invalid",
      "needsNote is only allowed on choice options, not multi: a multi selection shares one note.",
    );
  if (!recommendedOptionIds?.length)
    throw new QuestionError(
      "invalid",
      "Give recommendedOptionIds with the option you recommend for confirm, choice and multi questions.",
    );
  requireOptionIds(input, recommendedOptionIds, "Recommended option");
  if (input.kind !== "multi" && recommendedOptionIds.length !== 1)
    throw new QuestionError(
      "invalid",
      "Recommend exactly one option for confirm and choice questions.",
    );
  if (input.kind === "multi") {
    const min = input.min ?? 0;
    const max = Math.min(input.max ?? options.length, options.length);
    if (min > max) throw new QuestionError("invalid", "min must not exceed max.");
    if (recommendedOptionIds.length < min || recommendedOptionIds.length > max)
      throw new QuestionError(
        "invalid",
        `Recommend between ${min} and ${max} options for this multi question.`,
      );
  }
}

/** Selected options must fit the question; free text is allowed only where Other is offered. */
function requireAnswerFits(question: AgentQuestion, input: OwnerAnswer): void {
  const selected = input.optionIds ?? [];
  const kind = question.input?.kind ?? "text";
  if (kind === "text") {
    if (selected.length)
      throw new QuestionError("invalid", "This question takes a written answer, not options.");
    return;
  }
  // Clients without typed inputs send only text; accept it so older apps can still answer.
  if (selected.length === 0 && input.source === undefined) return;
  requireOptionIds(question.input, selected, "Option");
  if (input.source === "other") {
    if (!questionAllowsOther(question.input))
      throw new QuestionError("invalid", "This question does not accept an Other answer.");
    return;
  }
  if (kind !== "multi" && selected.length !== 1)
    throw new QuestionError("invalid", "Choose exactly one option.");
  if (question.input?.kind === "multi") {
    const total = questionOptions(question.input).length;
    const min = question.input.min ?? 0;
    const max = Math.min(question.input.max ?? total, total);
    if (selected.length < min || selected.length > max)
      throw new QuestionError("invalid", `Choose between ${min} and ${max} options.`);
  }
}

/** The owner needs a real chance to answer before an agent proceeds on its default. */
function requireDefaultWindow(defaultAppliesAfter: string | null | undefined, now: string): void {
  if (!defaultAppliesAfter) return;
  if (Date.parse(defaultAppliesAfter) - Date.parse(now) < MIN_DEFAULT_WINDOW_MS)
    throw new QuestionError(
      "invalid",
      "defaultAppliesAfter must be at least 15 minutes after the question is asked or updated.",
    );
}

function closedAt(question: AgentQuestion): string {
  return question.answeredAt ?? question.askedAt;
}

/** Keep open and undelivered questions, plus the newest closed ones. */
function retainQuestions(questions: AgentQuestion[]): AgentQuestion[] {
  const pending = (question: AgentQuestion) =>
    question.status === "open" || (question.status === "answered" && !question.answerDeliveredAt);
  const closed = questions.filter((question) => !pending(question));
  if (closed.length <= RETAINED_CLOSED_QUESTIONS) return questions;
  const kept = new Set(
    closed
      .sort((left, right) => closedAt(right).localeCompare(closedAt(left)))
      .slice(0, RETAINED_CLOSED_QUESTIONS),
  );
  return questions.filter((question) => pending(question) || kept.has(question));
}

// Owner clients see the saved answer immediately. Agent tools may expose the
// closed status, but the content must wait for actual queue delivery.
export function questionsForAgent(questions: AgentQuestion[]): AgentQuestion[] {
  return questions.map((question) => {
    if (question.status !== "answered" || question.answerDeliveredAt) return question;
    const {
      answer: _answer,
      answerOptionIds: _options,
      answerNote: _note,
      answerSource: _source,
      answerMedia: _media,
      ...pending
    } = question;
    return pending;
  });
}

function trimBounded(value: string | undefined, maxLength: number): string | undefined {
  const trimmed = value?.trim();
  if (!trimmed) return undefined;
  return trimmed.length > maxLength ? trimmed.slice(0, maxLength) : trimmed;
}

function appendEscalationHop(
  trail: readonly QuestionEscalationHop[] | undefined,
  hop: QuestionEscalationHop,
): QuestionEscalationHop[] {
  const existing = trail ? [...trail] : [];
  const next = [...existing, hop];
  if (next.length <= MAX_ESCALATION_TRAIL) return next;
  // Preserve the initial "asked" hop plus the most recent hops within the wire bound.
  return [next[0]!, ...next.slice(-(MAX_ESCALATION_TRAIL - 1))];
}

/**
 * Owner-visible questions projected onto `AgentSnapshot.questions`: omits withdrawn questions
 * and open questions still under quiet supervisor review (which project into `triageQuestions`
 * so older apps never surface them prematurely in Global Open Questions).
 */
export function snapshotQuestions(
  questions: AgentQuestion[] | undefined,
): AgentQuestion[] | undefined {
  return questions?.filter(
    (question) =>
      question.status !== "withdrawn" &&
      !(question.status === "open" && question.audience === "supervisor"),
  );
}

/** Open questions currently under quiet supervisor review, for newer clients' in-chat status. */
export function snapshotTriageQuestions(
  questions: AgentQuestion[] | undefined,
): AgentQuestion[] | undefined {
  const triage = questions?.filter(
    (question) => question.status === "open" && question.audience === "supervisor",
  );
  return triage?.length ? triage : undefined;
}

function requireQuestion(questions: AgentQuestion[], id: string): AgentQuestion {
  const question = questions.find((item) => item.id === id);
  if (!question) throw new QuestionError("not_found", `Question ${id} does not exist.`);
  return question;
}

function replaceQuestion(questions: AgentQuestion[], next: AgentQuestion): AgentQuestion[] {
  return questions.map((item) => (item.id === next.id ? next : item));
}

function buildInitialRoutingFields(context: AskContext): Partial<AgentQuestion> {
  if (context.routing?.audience === "owner") return { audience: "owner" };
  if (context.routing?.audience !== "supervisor" || !context.routing.reviewerAgentId) return {};
  const askedByTitle = trimBounded(context.routing.askedByTitle, MAX_TITLE_LENGTH);
  return {
    audience: "supervisor",
    reviewerAgentId: context.routing.reviewerAgentId,
    reviewerAssignedAt: context.now,
    escalationTrail: [
      {
        agentId: context.askedBy,
        ...(askedByTitle ? { agentTitle: askedByTitle } : {}),
        action: "asked",
        at: context.now,
      },
    ],
  };
}

/** A repeated ask is idempotent; asking again for the owner takes it out of parent review. */
function retryAsk(
  questions: AgentQuestion[],
  previous: AgentQuestion,
  retry: AskedFields,
  audience: "auto" | "owner" | undefined,
  now: string,
): AgentQuestion[] {
  if (askedFields(previous) !== askedFields(retry))
    throw new QuestionError(
      "conflict",
      "This question ID was already used for a different question. Ask with a fresh UUID.",
    );
  if (audience !== "owner" || previous.status !== "open" || previous.audience !== "supervisor")
    return questions;
  const { reviewerAgentId: _reviewer, reviewerAssignedAt: _assignedAt, ...rest } = previous;
  return replaceQuestion(questions, { ...rest, audience: "owner", escalatedToOwnerAt: now });
}

/** Agents ask, revise, and withdraw. Only the owner's RPC can answer. */
export function mutateQuestions(
  questions: AgentQuestion[],
  mutation: QuestionMutation,
  context: AskContext,
): AgentQuestion[] {
  if (mutation.operation === "ask") {
    requireTasks(mutation.blocks, context.taskIds);
    requireInput(mutation.input, mutation.recommendedOptionIds);
    const id = mutation.id ?? randomUUID();
    const askWithId: AskedFields = { ...mutation, id };
    const previous = mutation.id ? questions.find((item) => item.id === mutation.id) : undefined;
    if (previous) return retryAsk(questions, previous, askWithId, mutation.audience, context.now);
    requireDefaultWindow(mutation.defaultAppliesAfter, context.now);
    if (questions.length >= MAX_QUESTIONS)
      throw new QuestionError("invalid", "This thread already has too many questions.");
    const asked: AgentQuestion = {
      id,
      question: mutation.question,
      why: mutation.why,
      recommendedDefault: mutation.recommendedDefault,
      ...(mutation.blocks ? { blocks: mutation.blocks } : {}),
      ...(mutation.defaultAppliesAfter
        ? { defaultAppliesAfter: mutation.defaultAppliesAfter }
        : {}),
      ...(mutation.input ? { input: mutation.input } : {}),
      ...(mutation.recommendedOptionIds?.length
        ? { recommendedOptionIds: mutation.recommendedOptionIds }
        : {}),
      askedAt: context.now,
      ...(context.askedSeq !== undefined && context.askedEpoch !== undefined
        ? { askedSeq: context.askedSeq, askedEpoch: context.askedEpoch }
        : {}),
      askedBy: context.askedBy,
      status: "open",
      ...buildInitialRoutingFields(context),
    };
    return [...questions, asked];
  }
  const question = requireQuestion(questions, mutation.id);
  // Daemon-asked questions carry a stored decision, such as a lead launch. The agent may withdraw
  // one, which cancels it, but may never reword it or change its options.
  if (mutation.operation === "update" && question.askedBy.startsWith(DAEMON_ASKED_BY_PREFIX))
    throw new QuestionError(
      "conflict",
      "The daemon asked this question, so it cannot be revised. Withdraw it to cancel the request.",
    );
  if (mutation.operation === "withdraw") {
    if (question.status === "withdrawn") return questions;
    if (question.status === "answered")
      throw new QuestionError(
        "conflict",
        question.answeredByRole === "supervisor"
          ? "A supervisor already answered this question."
          : "The owner already answered this question.",
      );
    const {
      reviewerAgentId: _reviewer,
      reviewerAssignedAt: _assignedAt,
      postponedAt: _postponed,
      ...rest
    } = question;
    return retainQuestions(replaceQuestion(questions, { ...rest, status: "withdrawn" }));
  }
  return updateQuestion(questions, question, mutation, context);
}

function updateQuestion(
  questions: AgentQuestion[],
  question: AgentQuestion,
  mutation: Extract<QuestionMutation, { operation: "update" }>,
  context: AskContext,
): AgentQuestion[] {
  if (question.status !== "open")
    throw new QuestionError(
      "conflict",
      `Only open questions can be updated; this one is ${question.status}.`,
    );
  requireTasks(mutation.blocks, context.taskIds);
  requireDefaultWindow(mutation.defaultAppliesAfter, context.now);
  const input = mutation.input ?? question.input;
  // A new input invalidates the old recommendation, so it must come with its own.
  const recommendedOptionIds =
    mutation.recommendedOptionIds ?? (mutation.input ? undefined : question.recommendedOptionIds);
  requireInput(input, recommendedOptionIds);
  const promoteForMedia = question.audience === "supervisor" && questionHasOptionMedia(input);
  const {
    defaultAppliesAfter: _previous,
    input: _input,
    recommendedOptionIds: _recommended,
    reviewerAgentId: _reviewer,
    reviewerAssignedAt: _assignedAt,
    ...revisable
  } = question;
  const defaultAppliesAfter =
    mutation.defaultAppliesAfter === undefined
      ? question.defaultAppliesAfter
      : mutation.defaultAppliesAfter;
  const updated: AgentQuestion = {
    ...revisable,
    ...(promoteForMedia
      ? { audience: "owner" as const, escalatedToOwnerAt: context.now }
      : {
          ...(question.reviewerAgentId ? { reviewerAgentId: question.reviewerAgentId } : {}),
          ...(question.reviewerAssignedAt
            ? { reviewerAssignedAt: question.reviewerAssignedAt }
            : {}),
        }),
    question: mutation.question ?? question.question,
    why: mutation.why ?? question.why,
    recommendedDefault: mutation.recommendedDefault ?? question.recommendedDefault,
    ...(mutation.blocks ? { blocks: mutation.blocks } : {}),
    ...(defaultAppliesAfter ? { defaultAppliesAfter } : {}),
    ...(input ? { input } : {}),
    ...(recommendedOptionIds?.length ? { recommendedOptionIds } : {}),
  };
  return replaceQuestion(
    questions,
    defaultAppliesAfter === question.defaultAppliesAfter ? updated : withoutDefaultMarks(updated),
  );
}

/** A new default time has not passed yet and earns its own message. */
function withoutDefaultMarks(question: AgentQuestion): AgentQuestion {
  const { defaultPassedAt: _passed, defaultNoticeDeliveredAt: _delivered, ...rest } = question;
  return rest;
}

export type AnswerAttachmentIdentity = Pick<
  QuestionAnswerUpload,
  "id" | "fileName" | "mimeType" | "size"
>;

/**
 * Whether a retried answer carries the same photos. A retry after a lost reply uploads the
 * same file again under a new upload id, so the file's name, type and size also count as a match.
 */
export function sameAnswerAttachments(
  existing: readonly QuestionAnswerMedia[] | undefined,
  incoming: readonly AnswerAttachmentIdentity[] | undefined,
): boolean {
  const left = existing ?? [];
  const right = incoming ?? [];
  return (
    left.length === right.length &&
    left.every((item, index) => {
      const other = right[index]!;
      if ((item.attachmentId ?? item.id) === other.id) return true;
      return (
        item.fileName === other.fileName &&
        item.mimeType === other.mimeType &&
        item.size === other.size
      );
    })
  );
}

/** Repeating the same answer is idempotent so a lost response can be retried. */
export function answerQuestion(questions: AgentQuestion[], input: OwnerAnswer): AnsweredQuestions {
  const question = requireQuestion(questions, input.questionId);
  if (question.status === "withdrawn")
    throw new QuestionError(
      "conflict",
      "The agent withdrew this question; it no longer needs an answer.",
    );
  if (question.status === "answered") {
    const incoming = input.answerMedia?.map((item) => ({
      ...item,
      id: item.attachmentId ?? item.id,
    }));
    if (question.answer !== input.answer || !sameAnswerAttachments(question.answerMedia, incoming))
      throw new QuestionError("conflict", "This question was already answered.");
    return { questions, answered: question };
  }
  if (input.shownFingerprint && input.shownFingerprint !== questionFingerprint(question))
    throw new QuestionError(
      "conflict",
      "This question changed after you opened it. Read the new version and answer again.",
    );
  requireAnswerFits(question, input);
  const note = input.note?.trim();
  const {
    reviewerAgentId: _reviewer,
    reviewerAssignedAt: _assignedAt,
    postponedAt: _postponed,
    ...base
  } = question;
  const answered: AgentQuestion = {
    ...base,
    ...(base.audience === "supervisor" ? { audience: "owner" as const } : {}),
    status: "answered",
    answer: input.answer,
    answeredAt: input.now,
    answeredBy: input.answeredBy,
    ...(base.audience ? { answeredByRole: "owner" as const } : {}),
    ...(input.optionIds?.length ? { answerOptionIds: input.optionIds } : {}),
    ...(note ? { answerNote: note } : {}),
    ...(input.source ? { answerSource: input.source } : {}),
    ...(input.answerMedia?.length ? { answerMedia: input.answerMedia } : {}),
  };
  return { questions: replaceQuestion(questions, answered), answered };
}

/**
 * The owner puts an open question off or brings it back. It stays open: it can still be answered,
 * still keeps its thread from being archived, and only stops asking for attention. Repeating a
 * request changes nothing, so a retry keeps the first time. No agent operation reaches this, and
 * an agent's own update keeps the owner's choice.
 */
export function setQuestionPostponed(
  questions: AgentQuestion[],
  input: PostponeQuestionInput & { now: string },
): PostponedQuestions {
  const question = requireQuestion(questions, input.questionId);
  if (question.status !== "open")
    throw new QuestionError(
      "conflict",
      `Only open questions can be postponed; this one is ${question.status}.`,
    );
  if (question.audience === "supervisor")
    throw new QuestionError(
      "conflict",
      "Another thread is still reviewing this question, so it is not on your list yet.",
    );
  if (Boolean(question.postponedAt) === input.postponed) return { questions, question };
  const next = input.postponed
    ? { ...question, postponedAt: input.now }
    : broughtBack(question, input.now);
  return { questions: replaceQuestion(questions, next), question: next };
}

/**
 * A default time that passed or nearly passed while the question was put off moves out to the
 * shortest window an agent may set, so its thread is not told to go ahead the moment the owner
 * looks at the question again. One whose thread was already told keeps its time. Either way the
 * wait for the owner's reminder starts again.
 */
function broughtBack(question: AgentQuestion, now: string): AgentQuestion {
  const { postponedAt: _postponed, ...base } = question;
  return withOwnerWindow({ ...base, broughtBackAt: now }, now);
}

/** A question the owner has again leaves them at least the shortest window before its default. */
function withOwnerWindow(base: AgentQuestion, now: string): AgentQuestion {
  if (!base.defaultAppliesAfter || base.defaultNoticeDeliveredAt) return base;
  const earliest = Date.parse(now) + MIN_DEFAULT_WINDOW_MS;
  if (Date.parse(base.defaultAppliesAfter) >= earliest) return base;
  return withoutDefaultMarks({ ...base, defaultAppliesAfter: new Date(earliest).toISOString() });
}

/** A supervisor answers a subagent's open question directly, keeping the owner's inbox quiet. */
export function resolveQuestionBySupervisor(
  questions: AgentQuestion[],
  input: SupervisorAnswer,
): AnsweredQuestions {
  const question = requireQuestion(questions, input.questionId);
  if (question.status === "withdrawn")
    throw new QuestionError(
      "conflict",
      "The thread withdrew this question; it no longer needs an answer.",
    );
  if (question.status === "answered") {
    if (
      question.answeredBy === input.supervisorAgentId &&
      question.answer === input.answer.trim()
    ) {
      return { questions, answered: question };
    }
    throw new QuestionError("conflict", "This question was already answered.");
  }
  if (question.audience !== "supervisor" || question.reviewerAgentId !== input.supervisorAgentId) {
    throw new QuestionError(
      "conflict",
      "This question is not currently assigned to you for supervisor review.",
    );
  }
  if (questionHasOptionMedia(question.input)) {
    throw new QuestionError(
      "conflict",
      "Questions with option media require owner review; call escalate instead of resolve.",
    );
  }
  const answer = input.answer.trim();
  if (!answer) throw new QuestionError("invalid", "Provide a non-empty answer.");
  const optionIds = input.optionIds?.length ? input.optionIds : undefined;
  requireAnswerFits(question, {
    questionId: input.questionId,
    answer,
    answeredBy: input.supervisorAgentId,
    optionIds,
    note: input.note,
    source: optionIds ? "option" : undefined,
    now: input.now,
  });
  const note = trimBounded(input.note, MAX_WHY_LENGTH);
  const supervisorTitle = trimBounded(input.supervisorTitle, MAX_TITLE_LENGTH);
  const {
    reviewerAgentId: _reviewer,
    reviewerAssignedAt: _assignedAt,
    postponedAt: _postponed,
    ...base
  } = question;
  const answered: AgentQuestion = {
    ...base,
    status: "answered",
    answer,
    answeredAt: input.now,
    answeredBy: input.supervisorAgentId,
    answeredByRole: "supervisor",
    ...(supervisorTitle ? { answeredByTitle: supervisorTitle } : {}),
    ...(optionIds ? { answerOptionIds: optionIds } : {}),
    ...(note ? { answerNote: note } : {}),
    escalationTrail: appendEscalationHop(question.escalationTrail, {
      agentId: input.supervisorAgentId,
      ...(supervisorTitle ? { agentTitle: supervisorTitle } : {}),
      action: "answered",
      at: input.now,
    }),
  };
  return { questions: replaceQuestion(questions, answered), answered };
}

function requireReframedField(
  value: string | undefined,
  label: string,
  maxLength: number,
): string | undefined {
  if (value === undefined) return undefined;
  const trimmed = value.trim();
  if (!trimmed) throw new QuestionError("invalid", `${label} cannot be empty.`);
  if (trimmed.length > maxLength)
    throw new QuestionError("invalid", `${label} exceeds ${maxLength} characters.`);
  return trimmed;
}

/**
 * Advances a supervisor-stage question up the review ladder — applying any progressive reframing
 * while keeping it pinned to the originating thread. Passing `nextReviewerAgentId: null` flips
 * the question into the owner's Global Open Questions inbox.
 */
export function escalateQuestion(
  questions: AgentQuestion[],
  input: EscalateQuestionContext,
): EscalatedQuestions {
  const question = requireQuestion(questions, input.questionId);
  if (question.status !== "open") {
    throw new QuestionError(
      "conflict",
      `Only open questions can be escalated; this one is ${question.status}.`,
    );
  }
  if (question.audience !== "supervisor") {
    throw new QuestionError("conflict", "This question is already visible to the owner.");
  }
  if (question.reviewerAgentId !== input.reviewerAgentId) {
    throw new QuestionError(
      "conflict",
      "This question is not currently assigned to that supervisor.",
    );
  }
  if (input.nextReviewerAgentId === question.askedBy) {
    throw new QuestionError("invalid", "Cannot escalate a question back to its originator.");
  }
  const nextQuestionText = requireReframedField(input.question, "question", MAX_QUESTION_LENGTH);
  const nextWhy = requireReframedField(input.why, "why", MAX_WHY_LENGTH);
  const nextDefault = requireReframedField(
    input.recommendedDefault,
    "recommendedDefault",
    MAX_RECOMMENDED_LENGTH,
  );
  // The owner's buttons mark the recommended option by id; new text alone would contradict them.
  if (nextDefault && questionOptions(question.input).length > 0)
    throw new QuestionError(
      "invalid",
      "A question with options keeps its recommended option; explain a different view in why or note.",
    );
  const note = trimBounded(input.note, MAX_NOTE_LENGTH);
  const reviewerTitle = trimBounded(input.reviewerTitle, MAX_TITLE_LENGTH);
  const trail = appendEscalationHop(question.escalationTrail, {
    agentId: input.reviewerAgentId,
    ...(reviewerTitle ? { agentTitle: reviewerTitle } : {}),
    action: input.stall ? "stall_escalated" : "escalated",
    at: input.now,
    ...(note ? { note } : {}),
  });
  const { reviewerAgentId: _reviewer, reviewerAssignedAt: _assignedAt, ...base } = question;
  const escalated: AgentQuestion = {
    ...base,
    ...(nextQuestionText ? { question: nextQuestionText } : {}),
    ...(nextWhy ? { why: nextWhy } : {}),
    ...(nextDefault ? { recommendedDefault: nextDefault } : {}),
    escalationTrail: trail,
    ...(input.nextReviewerAgentId
      ? {
          audience: "supervisor" as const,
          reviewerAgentId: input.nextReviewerAgentId,
          reviewerAssignedAt: input.now,
        }
      : {
          audience: "owner" as const,
          escalatedToOwnerAt: input.now,
        }),
  };
  return { questions: replaceQuestion(questions, escalated), escalated };
}

/** Recorded after the queued answer is accepted by the thread. */
export function markAnswerDelivered(
  questions: AgentQuestion[],
  questionId: string,
  now: string,
): AgentQuestion[] {
  const question = requireQuestion(questions, questionId);
  // An open question has no answer to deliver. Marking it would keep the next one from ever being
  // queued, as when an answer deleted at the same moment was already on its way.
  if (question.answerDeliveredAt || question.status === "open") return questions;
  return retainQuestions(replaceQuestion(questions, { ...question, answerDeliveredAt: now }));
}

/**
 * Reopens a question whose queued answer was deleted before its thread received it, so it can
 * be answered again. Null when the question is not waiting on that answer: it was delivered,
 * or it was answered again after `removedAt`.
 */
export function reopenUndeliveredAnswer(
  questions: AgentQuestion[],
  questionId: string,
  removedAt: string,
  now: string,
): AgentQuestion[] | null {
  const question = questions.find((item) => item.id === questionId);
  if (question?.status !== "answered" || question.answerDeliveredAt) return null;
  if (!question.answeredAt || Date.parse(question.answeredAt) > Date.parse(removedAt)) return null;
  const {
    answer: _answer,
    answeredAt: _answeredAt,
    answeredBy: _answeredBy,
    answeredByRole: _answeredByRole,
    answerOptionIds: _optionIds,
    answerNote: _note,
    answerSource: _source,
    answerMedia: _media,
    answeredByTitle: _title,
    ...open
  } = question;
  // A supervisor's answer removed its reviewer, so nobody is left to ask but the owner.
  const toOwner =
    open.audience === "supervisor" && !open.reviewerAgentId
      ? { audience: "owner" as const, escalatedToOwnerAt: removedAt }
      : {};
  const reopened = { ...open, ...toOwner, status: "open" as const, reopenedAt: removedAt };
  return replaceQuestion(questions, withOwnerWindow(reopened, now));
}

/** How long a question waits for the owner before the Host reminds them, once. */
export const QUESTION_REMINDER_AFTER_MS = 30 * 60_000;

/**
 * Whether the owner is due the one reminder for this question: it is open, it is theirs, it
 * reached them at or after `since` (when reminders were last switched on) and it has waited
 * `QUESTION_REMINDER_AFTER_MS` since then without a reminder. A question a supervisor is still
 * reviewing has not reached the owner; its wait starts when it is passed up. Once the thread was
 * told that the default time passed it may go on without the owner, so nothing waits. The time
 * alone is not enough: a stopped or paused thread is not told, and still waits for the owner. A
 * question the owner postponed is not due until it has waited again after they bring it back.
 */
export function ownerReminderDue(question: AgentQuestion, now: number, since: string): boolean {
  if (question.status !== "open" || question.audience === "supervisor") return false;
  if (question.ownerRemindedAt || question.postponedAt) return false;
  if (question.defaultNoticeDeliveredAt) return false;
  const reachedAt = reachedOwnerAt(question);
  return reachedAt >= Date.parse(since) && now - reachedAt >= QUESTION_REMINDER_AFTER_MS;
}

/**
 * When a question last reached the owner: when it was asked or a supervisor passed it up, or later,
 * when it reopened because its unread answer was deleted or the owner brought it back.
 */
export function reachedOwnerAt(question: AgentQuestion): number {
  const reached = question.escalatedToOwnerAt ?? question.askedAt;
  const times = [reached, question.reopenedAt, question.broughtBackAt];
  return Math.max(...times.flatMap((time) => (time ? [Date.parse(time)] : [])));
}

/** Marks a due question as reminded; the same list when it is not due. */
export function markOwnerReminded(
  questions: AgentQuestion[],
  questionId: string,
  now: number,
  since: string,
): AgentQuestion[] {
  const question = questions.find((entry) => entry.id === questionId);
  if (!question || !ownerReminderDue(question, now, since)) return questions;
  return replaceQuestion(questions, { ...question, ownerRemindedAt: new Date(now).toISOString() });
}

/** One default time of one question. A question given a new time gets a new notice. */
export interface DefaultNotice {
  questionId: string;
  appliesAfterMs: number;
}

function isNoticeFor(question: AgentQuestion, notice: DefaultNotice): boolean {
  return (
    question.id === notice.questionId &&
    question.defaultAppliesAfter !== undefined &&
    Date.parse(question.defaultAppliesAfter) === notice.appliesAfterMs
  );
}

/** Whether the question a notice speaks of is still open, not postponed, under the same time. */
export function awaitsDefaultNotice(
  questions: readonly AgentQuestion[] | undefined,
  notice: DefaultNotice,
): boolean {
  return (
    questions?.some(
      (item) => item.status === "open" && !item.postponedAt && isNoticeFor(item, notice),
    ) ?? false
  );
}

/**
 * The notice a question's thread should get now, if any. A question under supervisor review has
 * not reached the owner. One that reached the owner late, because the daemon was off, still leaves
 * the owner the shortest window an agent may set. A postponed question gets none until the owner
 * brings it back.
 */
export function dueDefaultNotice(question: AgentQuestion, nowMs: number): DefaultNotice | null {
  if (question.status !== "open" || question.audience === "supervisor") return null;
  // The owner means to answer it later, so its default does not go ahead meanwhile.
  if (question.postponedAt) return null;
  if (!question.defaultAppliesAfter || question.defaultNoticeDeliveredAt) return null;
  const appliesAfterMs = Date.parse(question.defaultAppliesAfter);
  const ownerWindowEnds = question.escalatedToOwnerAt
    ? Date.parse(question.escalatedToOwnerAt) + MIN_DEFAULT_WINDOW_MS
    : appliesAfterMs;
  if (nowMs < Math.max(appliesAfterMs, ownerWindowEnds)) return null;
  return { questionId: question.id, appliesAfterMs };
}

export type DefaultNoticeMark = "defaultPassedAt" | "defaultNoticeDeliveredAt";

/**
 * Stamps an open question once, or takes the stamp back when `at` is null. Neither mark answers
 * the question or says that its default was applied.
 */
export function markDefaultNotice(
  questions: AgentQuestion[],
  notice: DefaultNotice,
  mark: DefaultNoticeMark,
  at: string | null,
): AgentQuestion[] {
  const question = questions.find((item) => isNoticeFor(item, notice));
  if (!question || Boolean(question[mark]) === (at !== null)) return questions;
  if (at !== null && question.status !== "open") return questions;
  return replaceQuestion(questions, { ...question, [mark]: at ?? undefined });
}

const ANSWER_MESSAGE_PREFIX = "question-answer-";

/** The stable queue message ID makes a retried answer enqueue and deliver at most once. */
export function answerMessageId(questionId: string): string {
  return `${ANSWER_MESSAGE_PREFIX}${questionId}`;
}

export function answeredQuestionId(messageId: string): string | null {
  return messageId.startsWith(ANSWER_MESSAGE_PREFIX)
    ? messageId.slice(ANSWER_MESSAGE_PREFIX.length)
    : null;
}

/** A stable journal entry ID makes answer retries append at most one entry. */
export function answerJournalEntryId(questionId: string): string {
  const hex = createHash("sha256").update(`question-answer:${questionId}`).digest("hex");
  const variant = ((Number.parseInt(hex[16]!, 16) & 0x3) | 0x8).toString(16);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-5${hex.slice(
    13,
    16,
  )}-${variant}${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

const SOURCE_TEXT: Record<QuestionAnswerSource, string> = {
  recommended: "The owner accepted your recommendation.",
  edited: "The owner edited your recommendation before sending it.",
  option: "The owner chose from your options.",
  other: "The owner rejected your options and wrote their own answer.",
};

/**
 * An answer the agent marked as needing words that arrived without them, as older apps send it.
 * COMPAT(agentQuestionNeedsNote): added December 2026 (26.12.7xx); remove once the oldest
 * supported app renders needsNote and so never sends such an answer bare.
 */
function answerMissingNote(question: AgentQuestion): string | null {
  if (question.answerNote || question.answerMedia?.length || question.answerSource === "other")
    return null;
  const [id, ...rest] = question.answerOptionIds ?? [];
  if (id === undefined || rest.length) return null;
  const option = questionOptions(question.input).find((item) => item.id === id);
  return option?.needsNote ? option.label : null;
}

export function answerMessage(
  question: AgentQuestion,
  mediaPaths?: ReadonlyMap<string, string>,
): string {
  const lines = [`Question: ${question.question}`, `Answer: ${question.answer}`];
  if (question.answerOptionIds?.length)
    lines.push(`Selected option IDs: ${question.answerOptionIds.join(", ")}`);
  if (question.answerNote && !question.answer?.includes(question.answerNote))
    lines.push(`Note: ${question.answerNote}`);
  if (question.answerMedia?.length) {
    const allImages = question.answerMedia.every((item) =>
      isAllowedQuestionAnswerImageMime(item.mimeType),
    );
    lines.push(allImages ? "Attached images:" : "Attached files:");
    for (const item of question.answerMedia) {
      const resolved = mediaPaths?.get(item.id);
      lines.push(
        resolved
          ? `- ${item.fileName} (${item.mimeType}) — ${resolved}`
          : `- ${item.fileName} (${item.mimeType})`,
      );
    }
  }
  if (question.answeredByRole === "supervisor") {
    const label = question.answeredByTitle ?? question.answeredBy ?? "your supervisor";
    return `Your supervisor (${label}) answered your open question.\n\n${lines.join(
      "\n",
    )}\n\nContinue the work this question blocked, following this answer.`;
  }
  const missing = answerMissingNote(question);
  if (missing)
    lines.push(`No words came with ${missing}; ask the owner what they meant before acting on it.`);
  if (question.answerSource) lines.push(SOURCE_TEXT[question.answerSource]);
  return `The owner answered your open question.\n\n${lines.join(
    "\n",
  )}\n\nContinue the work this question blocked, following this answer.`;
}

export function answerJournalText(question: AgentQuestion): string {
  if (question.answeredByRole === "supervisor") {
    const label = question.answeredByTitle ?? question.answeredBy ?? "Supervisor";
    return `Supervisor (${label}) answered "${question.question}": ${question.answer}`;
  }
  return `Owner answered "${question.question}": ${question.answer}`;
}
