import {
  questionOptions,
  type AgentQuestion,
  type QuestionAnswerSource,
  type QuestionOption,
} from "@getpaseo/protocol/agent-questions";
import type { AttachmentMetadata } from "@/attachments/types";
import type { Agent } from "@/stores/session-store";
import type { TodoEntry } from "@/types/stream";
import { onOneLine } from "@/utils/one-line";
import { formatTimeAgo } from "@/utils/time";
import type { PostponableQuestion } from "./postponed-store";

export interface QuestionGroups {
  open: AgentQuestion[];
  answered: AgentQuestion[];
}

export interface BlockedTask {
  id: string;
  text: string;
}

export interface EscalationReviewNote {
  key: string;
  reviewer: string;
  note: string;
  autoPromoted: boolean;
}

/** True when a question is open and waiting for the owner (not under quiet supervisor review). */
export function isOwnerOpenQuestion(question: Pick<AgentQuestion, "status" | "audience">): boolean {
  return question.status === "open" && question.audience !== "supervisor";
}

/** Put off by the owner: open and answerable, but listed under Postponed and counted nowhere. */
export function isPostponed(question: AgentQuestion): boolean {
  return Boolean((question as PostponableQuestion).postponedAt);
}

/** Open, the owner's, and not put off: what every count of waiting questions counts. */
export function isWaitingQuestion(question: AgentQuestion): boolean {
  return isOwnerOpenQuestion(question) && !isPostponed(question);
}

/** Parse an ISO timestamp into a valid Date, or null when missing/unparseable. */
export function parseAskedDate(askedAt: string | undefined): Date | null {
  if (!askedAt) return null;
  const ms = Date.parse(askedAt);
  return Number.isFinite(ms) ? new Date(ms) : null;
}

/** Shared "Asked <relative>" wording used across sidebar, thread, and expanded question views. */
export function formatQuestionAskedLabel(askedAt: string | undefined, now?: Date): string | null {
  const date = parseAskedDate(askedAt);
  if (!date) return null;
  return `Asked ${formatTimeAgo(date, now)}`;
}

/**
 * Strict FIFO ordering for open questions: oldest `askedAt` first, then `askedSeq` ascending,
 * then `id` ascending. Newly asked questions always queue at the bottom and never jump older ones.
 */
export function compareOpenQuestionsFifo(
  left: Pick<AgentQuestion, "id" | "askedAt" | "askedSeq">,
  right: Pick<AgentQuestion, "id" | "askedAt" | "askedSeq">,
): number {
  const leftMs = Date.parse(left.askedAt);
  const rightMs = Date.parse(right.askedAt);
  if (Number.isFinite(leftMs) && Number.isFinite(rightMs) && leftMs !== rightMs) {
    return leftMs - rightMs;
  }
  const byAskedAt = left.askedAt.localeCompare(right.askedAt);
  if (byAskedAt !== 0) return byAskedAt;
  if (typeof left.askedSeq === "number" && typeof right.askedSeq === "number") {
    const bySeq = left.askedSeq - right.askedSeq;
    if (bySeq !== 0) return bySeq;
  }
  return left.id.localeCompare(right.id);
}

/** Ask order, with the ones the owner put off after everything that waits. */
export function comparePostponedLast(left: AgentQuestion, right: AgentQuestion): number {
  return (
    Number(isPostponed(left)) - Number(isPostponed(right)) || compareOpenQuestionsFifo(left, right)
  );
}

/** Open questions keep strict FIFO ask order (oldest first), postponed ones last; answered ones show latest first. Withdrawn and supervisor-stage open ones are excluded. */
export function groupQuestions(questions: readonly AgentQuestion[]): QuestionGroups {
  const open = questions.filter(isOwnerOpenQuestion).sort(comparePostponedLast);
  const answered = questions
    .filter((question) => question.status === "answered")
    .sort((left, right) => (right.answeredAt ?? "").localeCompare(left.answeredAt ?? ""));
  return { open, answered };
}

/** Links resolve against this thread's Vorteo tasks; a deleted task simply drops out. */
export function blockedTasks(question: AgentQuestion, tasks: readonly TodoEntry[]): BlockedTask[] {
  const titles = new Map(
    tasks.flatMap((task) => (task.source === "vorteo" && task.id ? [[task.id, task.text]] : [])),
  );
  return (question.blocks ?? []).flatMap((id) => {
    const text = titles.get(id);
    return text === undefined ? [] : [{ id, text }];
  });
}

const ANSWER_SOURCES: Record<string, string> = {
  mobile: "the Vorteo app",
  browser: "a browser",
};

/** answeredBy is "<client type>:<client id>"; early daemons recorded only "owner". */
export function answeredFrom(answeredBy: string | undefined): string | null {
  const type = answeredBy?.split(":")[0];
  if (!type || type === "owner") return null;
  return ANSWER_SOURCES[type] ?? type;
}

export function openQuestionCount(questions: readonly AgentQuestion[] | undefined): number {
  return questions?.filter(isWaitingQuestion).length ?? 0;
}

/**
 * Concise breadcrumb showing which supervisors reviewed (or were bypassed on) an escalated question.
 * Returns null for direct/solo questions with no escalation hops.
 */
export function questionReviewTrail(
  question: Pick<AgentQuestion, "escalationTrail">,
): string | null {
  const rawHops = (question.escalationTrail ?? []).filter(
    (hop) => hop.action === "escalated" || hop.action === "stall_escalated",
  );
  if (rawHops.length === 0) return null;

  // Deduplicate only identical consecutive hop records by identity, preserving distinct reviewers
  // that happen to share a display title or fall back to "Supervisor".
  const hops: typeof rawHops = [];
  let prevIdentity: string | null = null;
  for (const hop of rawHops) {
    const identity = `${hop.agentId}:${hop.action}:${hop.at}`;
    if (identity === prevIdentity) continue;
    prevIdentity = identity;
    hops.push(hop);
  }

  // Group contiguous runs by action so stalled/unavailable hops are never described as "Reviewed by".
  const segments: Array<{ action: "escalated" | "stall_escalated"; names: string[] }> = [];
  for (const hop of hops) {
    const action = hop.action === "stall_escalated" ? "stall_escalated" : "escalated";
    const name = onOneLine(hop.agentTitle ?? "") || "Supervisor";
    const last = segments.at(-1);
    if (last && last.action === action) {
      last.names.push(name);
    } else {
      segments.push({ action, names: [name] });
    }
  }

  return segments
    .map((segment) =>
      segment.action === "stall_escalated"
        ? `Auto-promoted past ${segment.names.join(" → ")}`
        : `Reviewed by ${segment.names.join(" → ")}`,
    )
    .join(" · ");
}

/** Optional 1-line framing notes added by supervisors while passing a question up the ladder. */
export function questionReviewNotes(
  question: Pick<AgentQuestion, "escalationTrail">,
): EscalationReviewNote[] {
  const notes: EscalationReviewNote[] = [];
  const seen = new Set<string>();
  for (const hop of question.escalationTrail ?? []) {
    if (hop.action !== "escalated" && hop.action !== "stall_escalated") continue;
    const note = hop.note?.trim();
    if (!note) continue;
    const key = `${hop.agentId}:${hop.at}:${hop.action}:${note}`;
    if (seen.has(key)) continue;
    seen.add(key);
    notes.push({
      key,
      reviewer: onOneLine(hop.agentTitle ?? "") || "Supervisor",
      note,
      autoPromoted: hop.action === "stall_escalated",
    });
  }
  return notes;
}

/** Calm pill text for an in-chat question currently under quiet supervisor review. */
export function triageReviewerLabel(reviewerTitle: string | null | undefined): string {
  const reviewer = onOneLine(reviewerTitle ?? "");
  return reviewer ? `Under review by ${reviewer}` : "Under review";
}

/** Display name of the supervisor who resolved a question, or null when the owner answered. */
export function supervisorAnswerLabel(
  question: Pick<AgentQuestion, "answeredByRole" | "answeredByTitle">,
): string | null {
  if (question.answeredByRole !== "supervisor") return null;
  return onOneLine(question.answeredByTitle ?? "") || "Supervisor";
}

/** Footer metadata for an answered question, distinguishing supervisor answers from owner answers. */
export function answeredMetaText(
  question: Pick<AgentQuestion, "answeredBy" | "answeredByRole" | "answeredByTitle">,
  relativeTime: string,
): string {
  const when = `Answered ${relativeTime}`;
  const supervisor = supervisorAnswerLabel(question);
  if (supervisor) return `${when} by ${supervisor}`;
  const source = answeredFrom(question.answeredBy);
  return source ? `${when} from ${source}` : when;
}

type DeliveryFacts = Pick<AgentQuestion, "answerDeliveredAt" | "answerDelivery">;

export interface AnswerWhereabouts {
  text: string;
  /** When the answer was given; set only while its thread is not running. */
  heldSince?: string;
}

/** Open strings on the wire: a newer Host can name a hold this app does not know. */
const HOLD_TEXT: ReadonlyMap<string, string> = new Map([
  ["queue_paused", "Waiting: the thread’s queue is paused"],
  ["delivery_failed", "Waiting: a message in the thread’s queue failed"],
  ["delivery_unconfirmed", "Waiting: a message in the thread’s queue was not confirmed"],
  ["usage_limit", "Waiting: the thread reached its usage limit"],
  ["turn_failed", "Waiting: the thread’s last turn failed"],
]);

/** Where a saved answer is, as far as the Host says; null when it does not say. */
export function answerWhereabouts(
  question: DeliveryFacts,
  /**
   * True when the Host advertises agentQuestionDelivery, so it marks every answer still queued.
   * Null while its details are not loaded: a question kept from an earlier visit proves nothing.
   */
  marksWaitingAnswers: boolean | null,
): AnswerWhereabouts | null {
  if (marksWaitingAnswers === null) return null;
  const { answerDeliveredAt, answerDelivery } = question;
  // Delivery is recorded when the thread receives the answer, not when it is saved.
  if (answerDeliveredAt) return marksWaitingAnswers ? { text: "Delivered" } : null;
  if (answerDelivery?.state === "not_running") {
    const text = HOLD_TEXT.get(answerDelivery.reason ?? "") ?? "Waiting: the thread is not running";
    return { text, heldSince: answerDelivery.since };
  }
  // Unmarked, the answer may have been discarded or delivered unseen, so nothing is claimed.
  // COMPAT(agentQuestionDelivery): added December 2026; older Hosts mark only a delivered answer.
  if (!answerDelivery && marksWaitingAnswers) return null;
  return { text: "Saved, waiting for the thread" };
}

/** Single-line summary used by collapsed inline answered-question rows. */
export function answeredRowSummary(
  question: Pick<AgentQuestion, "answer" | "answeredByRole" | "answeredByTitle">,
  relativeTime?: string,
): string {
  const supervisor = supervisorAnswerLabel(question);
  const prefix = supervisor ? `Answered by ${supervisor}` : "Answered";
  const suffix = relativeTime ? ` · ${relativeTime}` : "";
  return `${prefix}: ${question.answer ?? ""}${suffix}`;
}

export function workspaceOpenQuestionCount(
  agents: Iterable<Pick<Agent, "id" | "workspaceId" | "archivedAt" | "questions">>,
  workspaceId: string,
  pendingArchive: ReadonlySet<string>,
): number {
  let count = 0;
  for (const agent of agents) {
    if (agent.workspaceId !== workspaceId || agent.archivedAt || pendingArchive.has(agent.id))
      continue;
    count += openQuestionCount(agent.questions);
  }
  return count;
}

/**
 * What an open answer box adds to the answer being sent: its typed words and photos, whichever
 * box is open (a note, Other, or the selection's note). Nothing is added when no box is open.
 */
export function openBoxContent(
  composer: { kind: "note" | "other" | "selection" } | null,
  text: string,
  attachments: readonly AttachmentMetadata[] | undefined,
  maxLength: number,
): { words: string; attachments: AttachmentMetadata[] } {
  if (!composer) return { words: "", attachments: [] };
  return { words: text.slice(0, maxLength), attachments: [...(attachments ?? [])] };
}

export interface ComposedAnswer {
  answer: string;
  optionIds?: string[];
  note?: string;
  source: QuestionAnswerSource;
  attachments?: AttachmentMetadata[];
}

export function photoOnlyAnswerText(count: number): string {
  return count === 1 ? "[1 image attached]" : `[${count} images attached]`;
}

function sameIds(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((id) => right.includes(id));
}

/**
 * The answer text stays readable on its own, because older daemons and the thread message use
 * only the text. Option IDs, the note, attached photos and the source ride along for daemons that
 * record them.
 */
export function composeOptionAnswer(
  question: AgentQuestion,
  optionIds: readonly string[],
  note: string,
  attachments?: readonly AttachmentMetadata[],
): ComposedAnswer {
  const options = questionOptions(question.input);
  // Keep the question's option order so the answer reads the same however it was clicked.
  const ordered = options.filter((option) => optionIds.includes(option.id));
  const trimmed = note.trim();
  const hasAttachments = (attachments?.length ?? 0) > 0;
  const labels = ordered.map((option) => option.label).join(", ") || "None";
  return {
    answer: trimmed ? `${labels}. Note: ${trimmed}` : labels,
    optionIds: ordered.map((option) => option.id),
    ...(trimmed ? { note: trimmed } : {}),
    ...(hasAttachments ? { attachments: [...attachments!] } : {}),
    source:
      !trimmed && !hasAttachments && sameIds(optionIds, question.recommendedOptionIds ?? [])
        ? "recommended"
        : "option",
  };
}

const TRAILING_ELLIPSIS = /\s*(…|\.\.\.)$/;

/** The answer's name without any ellipsis, for "Send Change" and "Note for Change". */
export function answerName(option: Pick<QuestionOption, "label">): string {
  return option.label.replace(TRAILING_ELLIPSIS, "") || option.label;
}

/**
 * An answer that needs the owner's words ends in an ellipsis, the usual sign that more input
 * follows. Any other answer loses an ellipsis the agent wrote, since it sends in one tap.
 */
export function optionButtonLabel(option: Pick<QuestionOption, "label" | "needsNote">): string {
  return option.needsNote ? `${answerName(option)}…` : answerName(option);
}

export function composeTextAnswer(
  question: AgentQuestion,
  text: string,
  attachments?: readonly AttachmentMetadata[],
): ComposedAnswer {
  const trimmed = text.trim();
  const hasAttachments = (attachments?.length ?? 0) > 0;
  const answer = trimmed || (hasAttachments ? photoOnlyAnswerText(attachments!.length) : "");
  const kind = question.input?.kind ?? "text";
  if (kind !== "text") {
    return {
      answer,
      source: "other",
      ...(hasAttachments ? { attachments: [...attachments!] } : {}),
    };
  }
  return {
    answer,
    source:
      !hasAttachments && answer === question.recommendedDefault.trim() ? "recommended" : "edited",
    ...(hasAttachments ? { attachments: [...attachments!] } : {}),
  };
}

export interface QuestionDisclosureTracker {
  threadKey: string;
  openCount: number;
}

export type QuestionDisclosureAction = "collapse" | "expand" | null;

/** Key scoping question-count transition tracking to a single thread on one host. */
export function questionDisclosureThreadKey(serverId: string, agentId: string): string {
  return `${serverId}\0${agentId}`;
}

/**
 * Pure transition rule for auto-minimizing and auto-expanding a thread's question box.
 * - While a thread is loading or unsupported (`ready === false`), resets tracking with no action.
 * - On arrival or when switching threads (`threadKey` changes): collapses immediately when the
 *   thread has `0` open questions (so answered-only threads never stay stuck open from another
 *   thread or after answering from Global), and expands when `openCount > 0`.
 * - On the same thread: `> 0 -> 0` collapses, `0 -> > 0` expands, and `> 0 -> > 0` or `0 -> 0`
 *   leaves disclosure untouched (preserving manual reopen of answered history on that thread).
 */
export function nextQuestionDisclosureTransition(
  previous: QuestionDisclosureTracker | null,
  next: { threadKey: string; openCount: number; ready: boolean },
): { tracker: QuestionDisclosureTracker | null; action: QuestionDisclosureAction } {
  if (!next.ready) {
    return { tracker: null, action: null };
  }
  const tracker: QuestionDisclosureTracker = {
    threadKey: next.threadKey,
    openCount: next.openCount,
  };
  if (!previous || previous.threadKey !== next.threadKey) {
    return { tracker, action: next.openCount === 0 ? "collapse" : "expand" };
  }
  if (previous.openCount > 0 && next.openCount === 0) {
    return { tracker, action: "collapse" };
  }
  if (previous.openCount === 0 && next.openCount > 0) {
    return { tracker, action: "expand" };
  }
  return { tracker, action: null };
}
