import type { AgentQuestion } from "@getpaseo/protocol/agent-questions";
import type { AgentPermissionRequest } from "@getpaseo/protocol/agent-types";
import type { Agent } from "@/stores/session-store";
import { isPostponedRequest } from "./postponed-store";
import { ownerPendingRequests } from "./global-model";
import { ownerWaitingSince } from "./long-wait";
import { isOwnerOpenQuestion, isWaitingQuestion } from "./model";

/** What is waiting for the owner, counted the way the global Questions list counts it. */
export interface OwnerWait {
  /** Open questions that are the owner's (not under a supervising thread's review). */
  questions: number;
  /** Pending approvals and provider prompts that are the owner's to answer. */
  approvals: number;
  /** Since when the oldest of those questions has waited for the owner: when it was passed up to them, else when asked. Null when only approvals wait. */
  oldestAskedAt: string | null;
}

/** One thread's own wait, and the same summed over it and every thread beneath it. */
export interface ThreadOwnerWait {
  own: OwnerWait;
  withDescendants: OwnerWait;
}

type OwnerWaitAgent = Pick<Agent, "id" | "parentAgentId" | "archivedAt" | "questions"> &
  Partial<
    Pick<Agent, "pendingPermissions" | "createdByAgentId" | "permissionWatchedByCreator" | "status">
  >;

const NOTHING: OwnerWait = { questions: 0, approvals: 0, oldestAskedAt: null };

function older(left: string | null, right: string | null): string | null {
  if (!left || !right) return left ?? right;
  const leftMs = Date.parse(left);
  const rightMs = Date.parse(right);
  if (Number.isFinite(leftMs) && Number.isFinite(rightMs)) return leftMs <= rightMs ? left : right;
  return left.localeCompare(right) <= 0 ? left : right;
}

function add(total: OwnerWait, wait: OwnerWait): OwnerWait {
  return {
    questions: total.questions + wait.questions,
    approvals: total.approvals + wait.approvals,
    oldestAskedAt: older(total.oldestAskedAt, wait.oldestAskedAt),
  };
}

function countedApprovals(
  requests: readonly AgentPermissionRequest[],
  includePostponed: boolean | undefined,
): number {
  if (includePostponed) return requests.length;
  return requests.filter((request) => !isPostponedRequest(request)).length;
}

function countedQuestions(
  agent: OwnerWaitAgent,
  input: { questionsSupported?: boolean; includePostponed?: boolean },
): AgentQuestion[] {
  if (input.questionsSupported === false) return [];
  return (agent.questions ?? []).filter(
    input.includePostponed ? isOwnerOpenQuestion : isWaitingQuestion,
  );
}

/**
 * For one host, every thread with something waiting for the owner at or beneath it. A thread
 * with nothing waiting has no entry. Threads count exactly what the global Questions list shows
 * for them, so a row's number, its place in the list and the list itself cannot disagree.
 *
 * The roll-up follows the link to the thread that started each one, at any depth and whatever
 * folder or workspace a sub-thread is filed in, as a parent's Questions card does. An archived
 * thread, or one being archived, counts nothing of its own, but the threads beneath it still
 * count towards the threads above it.
 */
export function buildOwnerWaitIndex(input: {
  agents: Iterable<OwnerWaitAgent>;
  pendingArchive?: ReadonlySet<string>;
  /** The host files questions (server_info.features.agentQuestions). Defaults to true. */
  questionsSupported?: boolean;
  /** The host records who created each thread (features.agentCreatedBy). Defaults to true. */
  approvalsSupported?: boolean;
  /** Counts what the owner put off too, for what an archive would lose. */
  includePostponed?: boolean;
}): ReadonlyMap<string, ThreadOwnerWait> {
  const agents = [...input.agents];
  const byId = new Map(agents.map((agent) => [agent.id, agent]));
  const index = new Map<string, ThreadOwnerWait>();
  for (const agent of agents) {
    if (agent.archivedAt || input.pendingArchive?.has(agent.id)) continue;
    const open = countedQuestions(agent, input);
    const approvals =
      input.approvalsSupported === false
        ? 0
        : countedApprovals(ownerPendingRequests(agent, byId), input.includePostponed);
    if (open.length === 0 && approvals === 0) continue;
    const own: OwnerWait = {
      questions: open.length,
      approvals,
      oldestAskedAt: open.reduce<string | null>(
        (oldest, question) => older(oldest, ownerWaitingSince(question)),
        null,
      ),
    };
    const entry = index.get(agent.id);
    index.set(agent.id, {
      own,
      withDescendants: add(entry?.withDescendants ?? NOTHING, own),
    });
    const seen = new Set([agent.id]);
    let parentId = agent.parentAgentId;
    while (parentId && !seen.has(parentId)) {
      seen.add(parentId);
      const above = index.get(parentId);
      index.set(parentId, {
        own: above?.own ?? NOTHING,
        withDescendants: add(above?.withDescendants ?? NOTHING, own),
      });
      parentId = byId.get(parentId)?.parentAgentId ?? null;
    }
  }
  return index;
}

export function ownerWaitTotal(wait: OwnerWait | undefined): number {
  return wait ? wait.questions + wait.approvals : 0;
}

/** Whether this thread, or any thread beneath it, is waiting for the owner. */
export function isWaitingForOwner(wait: ThreadOwnerWait | undefined): boolean {
  return ownerWaitTotal(wait?.withDescendants) > 0;
}

/**
 * How many questions and approvals wait for the owner on these threads and every thread started
 * beneath them, including what the owner put off. An archive takes the threads beneath with it,
 * so what waits there leaves the list too, postponed or not.
 */
export function ownerWaitUnderThreads(input: {
  agents: Iterable<OwnerWaitAgent>;
  threadIds: readonly string[];
  questionsSupported?: boolean;
  approvalsSupported?: boolean;
}): number {
  const agents = [...input.agents];
  const parents = new Map(agents.map((agent) => [agent.id, agent.parentAgentId ?? null]));
  const chosen = new Set(input.threadIds);
  const index = buildOwnerWaitIndex({
    agents,
    includePostponed: true,
    questionsSupported: input.questionsSupported,
    approvalsSupported: input.approvalsSupported,
  });
  let total = 0;
  for (const id of chosen) {
    // A chosen thread beneath another chosen one is already in that one's total.
    let above = parents.get(id) ?? null;
    const seen = new Set([id]);
    while (above && !chosen.has(above) && !seen.has(above)) {
      seen.add(above);
      above = parents.get(above) ?? null;
    }
    if (above && chosen.has(above)) continue;
    const wait = index.get(id);
    if (wait) total += ownerWaitTotal(wait.withDescendants);
  }
  return total;
}
