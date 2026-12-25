import type { AgentQuestion } from "@getpaseo/protocol/agent-questions";
import type { AgentPermissionRequest } from "@getpaseo/protocol/agent-types";
import { z } from "zod";
import { create } from "zustand";
import { persist } from "zustand/middleware";
import AsyncStorage from "@/storage/app-storage";
import { createValidatedPersistStorage } from "@/storage/validated-persist-storage";
import type { Agent } from "@/stores/session-store";

/**
 * What the owner has put off: still open and still listed, but in the Postponed section and out
 * of every count of what waits.
 *
 * A thread's question carries the mark itself, as `postponedAt`. A Host that keeps the mark sends
 * it; for one that cannot, this device keeps it, and the session store passes every thread list
 * through `applyPostponed` so each surface reads the same mark whoever keeps it. A thread's approval
 * is marked the same way, always by this device. Members no thread has are looked up here by their
 * key in the global list.
 */

// COMPAT(agentQuestionPostpone): added December 2026; the protocol type gains the field with the
// Host's side of the feature.
export type PostponableQuestion = AgentQuestion & { postponedAt?: string };

type PostponableRequest = AgentPermissionRequest & { postponedAt?: string };

/** An approval the owner put off: its thread stays stopped, but no count of what waits has it. */
export function isPostponedRequest(request: AgentPermissionRequest): boolean {
  return Boolean((request as PostponableRequest).postponedAt);
}

interface QuestionAddress {
  serverId: string;
  agentId: string;
  questionId: string;
}

const PostponedEntrySchema = z.object({
  at: z.string(),
  /**
   * What the owner put off under this key. The mark holds only while the member still says this,
   * so another question under a reused id, or a newer update, is new to the owner.
   */
  stamp: z.string(),
  question: z
    .object({ serverId: z.string(), agentId: z.string(), questionId: z.string() })
    .optional(),
  approval: z
    .object({ serverId: z.string(), agentId: z.string(), requestId: z.string() })
    .optional(),
});
export type PostponedEntry = z.infer<typeof PostponedEntrySchema>;

const PersistedSchema = z.object({ entries: z.record(z.string(), PostponedEntrySchema) });

/** Entries whose question or item never comes back are dropped past this many, oldest first. */
const MAX_ENTRIES = 500;

/** A change the Host has been asked for and has not confirmed; null brings the question back. */
interface PendingPostponement extends QuestionAddress {
  postponedAt: string | null;
}

interface PostponedState {
  entries: Readonly<Record<string, PostponedEntry>>;
  pending: ReadonlyMap<string, PendingPostponement>;
}

export const usePostponedStore = create<PostponedState>()(
  persist((): PostponedState => ({ entries: {}, pending: new Map() }), {
    name: "postponed-questions",
    storage: createValidatedPersistStorage(AsyncStorage, PersistedSchema),
    partialize: (state) => ({ entries: { ...state.entries } }),
    version: 1,
  }),
);

/** The key a thread's question has in the global list. */
export function postponedQuestionKey(address: QuestionAddress): string {
  return `${address.serverId}:${address.agentId}:${address.questionId}`;
}

export function keepPostponed(key: string, entry: PostponedEntry): void {
  usePostponedStore.setState((state) => {
    const kept = Object.entries({ ...state.entries, [key]: entry });
    if (kept.length > MAX_ENTRIES) {
      kept.sort(([, left], [, right]) => right.at.localeCompare(left.at));
      kept.length = MAX_ENTRIES;
    }
    return { entries: Object.fromEntries(kept) };
  });
}

export function dropPostponed(keys: readonly string[]): void {
  usePostponedStore.setState((state) => {
    if (!keys.some((key) => key in state.entries)) return state;
    const gone = new Set(keys);
    return {
      entries: Object.fromEntries(Object.entries(state.entries).filter(([key]) => !gone.has(key))),
    };
  });
}

export function setPendingPostponement(key: string, change: PendingPostponement | null): void {
  usePostponedStore.setState((state) => {
    const pending = new Map(state.pending);
    if (change) pending.set(key, change);
    else pending.delete(key);
    return { pending };
  });
}

/** The same question with its mark set, or cleared by null. */
export function markQuestion(question: AgentQuestion, postponedAt: string | null): AgentQuestion {
  const { postponedAt: current, ...rest } = question as PostponableQuestion;
  if ((current ?? null) === postponedAt) return question;
  return postponedAt === null ? rest : ({ ...rest, postponedAt } as PostponableQuestion);
}

/** One thread with a question's mark changed; the same thread when nothing changes. */
export function markOnThread(agent: Agent, questionId: string, postponedAt: string | null): Agent {
  const index = agent.questions?.findIndex((question) => question.id === questionId) ?? -1;
  const question = agent.questions?.[index];
  if (!agent.questions || !question) return agent;
  const marked = markQuestion(question, postponedAt);
  if (marked === question) return agent;
  const questions = [...agent.questions];
  questions[index] = marked;
  return { ...agent, questions };
}

/** One thread with an approval's mark changed; the same thread when nothing changes. */
export function markApprovalOnThread(
  agent: Agent,
  requestId: string,
  postponedAt: string | null,
): Agent {
  const index = agent.pendingPermissions?.findIndex((request) => request.id === requestId) ?? -1;
  const request = agent.pendingPermissions?.[index] as PostponableRequest | undefined;
  if (!request) return agent;
  const { postponedAt: current, ...rest } = request;
  if ((current ?? null) === postponedAt) return agent;
  const pendingPermissions: AgentPermissionRequest[] = [...agent.pendingPermissions];
  const marked: PostponableRequest = postponedAt === null ? rest : { ...rest, postponedAt };
  pendingPermissions[index] = marked;
  return { ...agent, pendingPermissions };
}

/** The thread list with this device's marks on it. Marks for closed questions are dropped. */
export function applyPostponed(serverId: string, agents: Map<string, Agent>): Map<string, Agent> {
  const { entries, pending } = usePostponedStore.getState();
  let next = agents;
  const mark = (agentId: string, change: (agent: Agent) => Agent) => {
    const agent = next.get(agentId);
    const updated = agent && change(agent);
    if (!updated || updated === agent) return;
    if (next === agents) next = new Map(agents);
    next.set(agentId, updated);
  };
  const closed: string[] = [];
  for (const [key, entry] of Object.entries(entries)) {
    const approval = entry.approval;
    if (approval?.serverId === serverId) {
      mark(approval.agentId, (agent) => markApprovalOnThread(agent, approval.requestId, entry.at));
      continue;
    }
    const address = entry.question;
    if (address?.serverId !== serverId || pending.has(key)) continue;
    const question = next
      .get(address.agentId)
      ?.questions?.find((item) => item.id === address.questionId);
    // Not listed says nothing: the thread may not have loaded.
    if (!question) continue;
    if (question.status !== "open" || question.askedAt !== entry.stamp) closed.push(key);
    // A mark the Host keeps is the newer word.
    else if (!(question as PostponableQuestion).postponedAt) {
      mark(address.agentId, (agent) => markOnThread(agent, address.questionId, entry.at));
    }
  }
  for (const change of pending.values()) {
    if (change.serverId === serverId) {
      mark(change.agentId, (agent) => markOnThread(agent, change.questionId, change.postponedAt));
    }
  }
  if (closed.length > 0) dropPostponed(closed);
  return next;
}

/** A thread's questions without the marks only this device keeps, for whatever outlives the page. */
export function withoutDeviceMarks<T extends Pick<Agent, "questions">>(
  serverId: string,
  agentId: string,
  lists: T,
): T {
  const { entries } = usePostponedStore.getState();
  let changed = false;
  const questions = lists.questions?.map((question) => {
    const at = (question as PostponableQuestion).postponedAt;
    if (!at) return question;
    const key = postponedQuestionKey({ serverId, agentId, questionId: question.id });
    if (entries[key]?.at !== at) return question;
    changed = true;
    return markQuestion(question, null);
  });
  return changed ? { ...lists, questions } : lists;
}

/** Whether a member no thread asked is put off, as it reads now. */
export function isKeptPostponed(
  entries: Readonly<Record<string, PostponedEntry>>,
  key: string,
  stamp: string,
): boolean {
  return entries[key]?.stamp === stamp;
}
