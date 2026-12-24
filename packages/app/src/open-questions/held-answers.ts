import { questionFingerprint, type AgentQuestion } from "@getpaseo/protocol/agent-questions";
import { create } from "zustand";
import type { Agent } from "@/stores/session-store";
import type { ComposedAnswer } from "./model";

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
  /** When the Host confirmed it closed; null while the answer is on its way. */
  confirmedAt: number | null;
}

/** An answer or deletion that did not reach the Host, kept so the owner can send it again. */
export interface UnsavedAnswer {
  /** Null when the owner was deleting the question. */
  input: AnswerInput | null;
  /** The question version it was given to; a rewritten question cannot take it. */
  fingerprint: string;
  /** False when no reply came, so the Host may still have it. */
  refused: boolean;
  reason: string;
}

interface HeldAnswerState {
  held: ReadonlyMap<string, HeldAnswer>;
  unsaved: ReadonlyMap<string, UnsavedAnswer>;
}

export const useHeldAnswerStore = create<HeldAnswerState>(() => ({
  held: new Map(),
  unsaved: new Map(),
}));

/**
 * The Host never reopens a closed question, so an open one in a snapshot was read before the
 * answer was saved. Only a snapshot dated this long after the answer is believed over it.
 */
const STALE_SNAPSHOT_MS = 2 * 60_000;

type QuestionLists = Pick<Agent, "questions" | "triageQuestions">;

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

function isNewerThanAnswer(agent: Agent, entry: HeldAnswer, confirmedAt: number): boolean {
  // The answer's own time is the Host's clock, like the snapshot's.
  const answeredAt = Date.parse(entry.shown?.answeredAt ?? "") || confirmedAt;
  return agent.updatedAt.getTime() - answeredAt > STALE_SNAPSHOT_MS;
}

function holdOnThread(agent: Agent, key: string, entry: HeldAnswer): Agent {
  const { questionId, shown, confirmedAt } = entry;
  const current = findQuestion(agent, questionId);
  if (current && current === shown) return agent;
  if (!current) {
    // The Host stopped listing it. Its reply says what became of the answer.
    return shown && confirmedAt === null ? withQuestion(agent, questionId, shown) : agent;
  }
  if (current.status !== "open") {
    // Closed by the Host, perhaps from another device. Its version is the one to keep.
    setHeldAnswer(key, { ...entry, shown: current, confirmedAt: confirmedAt ?? Date.now() });
    return agent;
  }
  if (confirmedAt === null) {
    if (current !== entry.open) setHeldAnswer(key, { ...entry, open: current });
  } else if (isNewerThanAnswer(agent, entry, confirmedAt)) {
    setHeldAnswer(key, null);
    return agent;
  }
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
    if (entry.confirmedAt !== null || entry.serverId !== serverId || entry.agentId !== agentId)
      continue;
    lists = withQuestion(lists, entry.questionId, entry.open);
  }
  return lists;
}

/** Whether an unsaved answer can be sent again as it was: only to the version it was given to. */
export function canResend(question: AgentQuestion, unsaved: UnsavedAnswer): boolean {
  return question.status === "open" && questionFingerprint(question) === unsaved.fingerprint;
}
