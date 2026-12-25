import { questionFingerprint, type AgentQuestion } from "@getpaseo/protocol/agent-questions";
import { create } from "zustand";
import type { Agent } from "@/stores/session-store";
import type { ComposedAnswer } from "./model";
import { withoutDeviceMarks } from "./postponed-store";

/**
 * Answers the owner has given that the Host has not confirmed yet. The session store passes every
 * thread list through `applyHeldAnswers`, so each surface that reads a thread's questions shows an
 * answer the moment it is given, and a snapshot that still lists the question as open cannot
 * bring it back. Nothing else needs to know an answer is in flight, except to say so.
 */

export interface AnswerInput extends ComposedAnswer {
  questionId: string;
  /** The version the owner answered, so a question changed meanwhile refuses the answer. */
  shownFingerprint?: string;
  /** The answer box's draft, cleared once the answer is saved. */
  draftKey?: string;
}

export interface HeldAnswer {
  serverId: string;
  agentId: string;
  questionId: string;
  /** What every surface shows meanwhile; null for a question the owner deleted. */
  shown: AgentQuestion | null;
  /** The Host's latest open version, put back if the answer is not saved. */
  open: AgentQuestion;
  /** Checking: no usable reply came, so the thread is being read again to find out. */
  state: "sending" | "checking" | "saved";
}

/** An answer or deletion the Host did not take, kept so the owner can send it again. */
export interface UnsavedAnswer {
  /** Null when the owner was deleting the question. */
  input: AnswerInput | null;
  /** The question version it was given to; a rewritten question cannot take it. */
  fingerprint: string;
  /** False when no reply came, so the Host may still save it. */
  certain: boolean;
  reason: string;
}

/** Says "not saved" only when that is known; a lost reply proves nothing either way. */
export function unsavedMessage(what: string, { input, certain, reason }: UnsavedAnswer): string {
  if (!certain) return `${what} was not confirmed. ${reason}`;
  return `${what} ${input ? "was not saved" : "did not work"}. ${reason}`;
}

interface HeldAnswerState {
  held: ReadonlyMap<string, HeldAnswer>;
  unsaved: ReadonlyMap<string, UnsavedAnswer>;
}

export const useHeldAnswerStore = create<HeldAnswerState>(() => ({
  held: new Map(),
  unsaved: new Map(),
}));

export type QuestionLists = Pick<Agent, "questions" | "triageQuestions">;

export function heldAnswerKey(serverId: string, agentId: string, questionId: string): string {
  return `${serverId}|${agentId}|${questionId}`;
}

/** Agents may reuse a question id on another thread, so the asking thread and time count too. */
export function unsavedAnswerKey(serverId: string | undefined, question: AgentQuestion): string {
  return [serverId ?? "", question.askedBy, question.askedAt, question.id].join("|");
}

export function setHeldAnswer(key: string, entry: HeldAnswer | null): void {
  useHeldAnswerStore.setState((state) => {
    const held = new Map(state.held);
    if (entry) held.set(key, entry);
    else held.delete(key);
    return { held };
  });
}

export function setUnsavedAnswer(key: string, answer: UnsavedAnswer | null): void {
  useHeldAnswerStore.setState((state) => {
    if (!answer && !state.unsaved.has(key)) return state;
    const unsaved = new Map(state.unsaved);
    if (answer) unsaved.set(key, answer);
    else unsaved.delete(key);
    return { unsaved };
  });
}

export function findQuestion(lists: QuestionLists, questionId: string): AgentQuestion | undefined {
  return (
    lists.questions?.find((question) => question.id === questionId) ??
    lists.triageQuestions?.find((question) => question.id === questionId)
  );
}

function place(
  list: AgentQuestion[] | undefined,
  questionId: string,
  replacement: AgentQuestion | null,
): AgentQuestion[] | undefined {
  const index = list?.findIndex((question) => question.id === questionId) ?? -1;
  if (!list || index < 0) return replacement ? [...(list ?? []), replacement] : list;
  const next = [...list];
  if (replacement) next[index] = replacement;
  else next.splice(index, 1);
  return next;
}

/** Puts one version of a question in the list it belongs to, or removes it when null. */
export function withQuestion<T extends QuestionLists>(
  lists: T,
  questionId: string,
  replacement: AgentQuestion | null,
): T {
  const underReview = replacement?.status === "open" && replacement.audience === "supervisor";
  return {
    ...lists,
    questions: place(lists.questions, questionId, underReview ? null : replacement),
    triageQuestions: place(lists.triageQuestions, questionId, underReview ? replacement : null),
  };
}

/**
 * The Host reopens a question only when its queued answer was deleted before delivery, and
 * stamps it with a later `reopenedAt` each time. An open copy with the same stamp as the version
 * the owner answered was read before the answer was saved.
 */
function reopenedSince(current: AgentQuestion, answered: AgentQuestion): boolean {
  // The field is newer than some installed protocol copies, so it is read as optional data.
  const stamp = (question: AgentQuestion) =>
    Date.parse((question as { reopenedAt?: string }).reopenedAt ?? "");
  const now = stamp(current);
  const then = stamp(answered);
  return Number.isFinite(now) && (!Number.isFinite(then) || now > then);
}

/**
 * An open copy of a question the owner answered was read before the answer was saved, whatever
 * its date, unless the Host marks it reopened. Otherwise only a different question under the
 * same id shows as open.
 */
function holdOnThread(agent: Agent, key: string, entry: HeldAnswer): Agent {
  const { questionId, shown, state } = entry;
  const current = findQuestion(agent, questionId);
  if (current && current === shown) return agent;
  if (!current) {
    // The Host stopped listing it. Its reply says what became of the answer.
    return shown && state !== "saved" ? withQuestion(agent, questionId, shown) : agent;
  }
  if (current.status !== "open") {
    // Closed by the Host, perhaps from another device. Its version is the one to keep.
    setHeldAnswer(key, { ...entry, shown: current, state: "saved" });
    return agent;
  }
  if (current.askedAt !== entry.open.askedAt || reopenedSince(current, entry.open)) {
    setHeldAnswer(key, null);
    return agent;
  }
  if (state !== "saved" && current !== entry.open) setHeldAnswer(key, { ...entry, open: current });
  return withQuestion(agent, questionId, shown);
}

/** The thread list as the owner should see it: questions they have dealt with stay dealt with. */
export function applyHeldAnswers(serverId: string, agents: Map<string, Agent>): Map<string, Agent> {
  let next = agents;
  for (const [key, entry] of useHeldAnswerStore.getState().held) {
    if (entry.serverId !== serverId) continue;
    const agent = next.get(entry.agentId);
    if (!agent) continue;
    const updated = holdOnThread(agent, key, entry);
    if (updated === agent) continue;
    if (next === agents) next = new Map(agents);
    next.set(entry.agentId, updated);
  }
  return next;
}

/**
 * A thread's questions as the Host last sent them, without answers still on their way. Whatever
 * outlives this page, or decides what the owner may still need, reads these.
 */
export function hostQuestionLists(
  serverId: string,
  agentId: string,
  { questions, triageQuestions }: QuestionLists,
): QuestionLists {
  let lists: QuestionLists = { questions, triageQuestions };
  for (const entry of useHeldAnswerStore.getState().held.values()) {
    if (entry.state === "saved" || entry.serverId !== serverId || entry.agentId !== agentId)
      continue;
    lists = withQuestion(lists, entry.questionId, entry.open);
  }
  return withoutDeviceMarks(serverId, agentId, lists);
}

/** Whether an unsaved answer can be sent again as it was: only to the version it was given to. */
export function canResend(question: AgentQuestion, unsaved: UnsavedAnswer): boolean {
  return question.status === "open" && questionFingerprint(question) === unsaved.fingerprint;
}
