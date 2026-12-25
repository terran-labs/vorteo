import type { AgentQuestion } from "@getpaseo/protocol/agent-questions";
import { useCallback, useEffect, useRef } from "react";
import { useReportActionError } from "@/hooks/use-action-error";
import { getHostRuntimeStore } from "@/runtime/host-runtime";
import { useSessionStore, type Agent } from "@/stores/session-store";
import type { ThreadApproval } from "./global-model";
import { isPostponed } from "./model";
import {
  dropPostponed,
  keepPostponed,
  markApprovalOnThread,
  markOnThread,
  postponedQuestionKey,
  setPendingPostponement,
  usePostponedStore,
} from "./postponed-store";

/** Puts questions off and brings them back, wherever the mark is kept. */

interface PostponeClient {
  setAgentQuestionPostponed?: (
    agentId: string,
    questionId: string,
    postponed: boolean,
  ) => Promise<unknown>;
}

/** The Host's own way to keep the mark; null when it has none, so this device keeps it. */
function hostPostpone(
  serverId: string,
): Required<PostponeClient>["setAgentQuestionPostponed"] | null {
  // COMPAT(agentQuestionPostpone): added December 2026; older Hosts cannot keep the mark.
  const features = useSessionStore.getState().sessions[serverId]?.serverInfo?.features as
    | { agentQuestionPostpone?: boolean }
    | undefined;
  if (features?.agentQuestionPostpone !== true) return null;
  const client = getHostRuntimeStore().getClient(serverId) as PostponeClient | null;
  return client?.setAgentQuestionPostponed?.bind(client) ?? null;
}

function changeThread(serverId: string, agentId: string, change: (agent: Agent) => Agent): void {
  const swap = (threads: Map<string, Agent>) => {
    const thread = threads.get(agentId);
    const changed = thread && change(thread);
    return !changed || changed === thread ? threads : new Map(threads).set(agentId, changed);
  };
  const store = useSessionStore.getState();
  store.setAgents(serverId, swap);
  store.setAgentDetails(serverId, swap);
}

function showMark(
  serverId: string,
  agentId: string,
  questionId: string,
  postponedAt: string | null,
): void {
  changeThread(serverId, agentId, (thread) => markOnThread(thread, questionId, postponedAt));
}

/** Moves a thread's question to the Postponed section, or back, at once and on every surface. */
export async function setQuestionPostponed(
  { serverId, agentId, question }: { serverId: string; agentId: string; question: AgentQuestion },
  postponed: boolean,
): Promise<void> {
  const address = { serverId, agentId, questionId: question.id };
  const key = postponedQuestionKey(address);
  const at = postponed ? new Date().toISOString() : null;
  const send = hostPostpone(serverId);
  if (!send) {
    if (at) keepPostponed(key, { at, stamp: question.askedAt, question: address });
    else dropPostponed([key]);
    showMark(serverId, agentId, question.id, at);
    return;
  }
  const before = (question as { postponedAt?: string }).postponedAt ?? null;
  const change = { ...address, postponedAt: at };
  setPendingPostponement(key, change);
  showMark(serverId, agentId, question.id, at);
  try {
    await send(agentId, question.id, postponed);
    // The Host keeps it now; a mark from before it could would hide a later change elsewhere.
    dropPostponed([key]);
  } catch (error) {
    if (usePostponedStore.getState().pending.get(key) === change) {
      setPendingPostponement(key, null);
      showMark(serverId, agentId, question.id, before);
    }
    throw error;
  }
  if (usePostponedStore.getState().pending.get(key) === change) setPendingPostponement(key, null);
}

/** One press: puts an active question off, or brings a postponed one back. */
export function useToggleQuestionPostponed(
  serverId: string | undefined,
  agentId: string | undefined,
  question: AgentQuestion,
): () => void {
  const reportError = useReportActionError();
  return useCallback(() => {
    if (!serverId || !agentId) return;
    setQuestionPostponed({ serverId, agentId, question }, !isPostponed(question)).catch(
      reportError,
    );
  }, [agentId, question, reportError, serverId]);
}

/** The same for a thread's approval, which only this device keeps. */
export function setApprovalPostponed(
  key: string,
  { serverId, agentId, request }: ThreadApproval,
  postponed: boolean,
): void {
  const at = postponed ? new Date().toISOString() : null;
  const approval = { serverId, agentId, requestId: request.id };
  if (at) keepPostponed(key, { at, stamp: request.id, approval });
  else dropPostponed([key]);
  changeThread(serverId, agentId, (thread) => markApprovalOnThread(thread, request.id, at));
}

/** The same press for a member no thread asked, which only this device keeps. */
export function toggleItemPostponed(key: string, stamp: string, postponed: boolean): void {
  if (postponed) dropPostponed([key]);
  else keepPostponed(key, { at: new Date().toISOString(), stamp });
}

/**
 * Forgets the mark of a listed item once it has gone, so the same fault coming back later is
 * news. Only an item seen since the page opened can go; until then it may just not have loaded.
 */
export function useForgetGonePostponed(keys: readonly string[], settled: boolean): void {
  const seen = useRef<ReadonlySet<string>>(new Set());
  useEffect(() => {
    if (!settled) return;
    const now = new Set(keys);
    const gone = [...seen.current].filter((key) => !now.has(key));
    seen.current = now;
    if (gone.length > 0) dropPostponed(gone);
  }, [keys, settled]);
}

// The saved marks can load after the threads did; put them on what is already here.
function markLoadedThreads(): void {
  const store = useSessionStore.getState();
  for (const serverId of Object.keys(store.sessions)) {
    store.setAgents(serverId, (threads) => new Map(threads));
    store.setAgentDetails(serverId, (threads) => new Map(threads));
  }
}
usePostponedStore.persist.onFinishHydration(markLoadedThreads);
if (usePostponedStore.persist.hasHydrated()) markLoadedThreads();
