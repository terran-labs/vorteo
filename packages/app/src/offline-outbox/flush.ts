import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { questionFingerprint, type AgentQuestion } from "@getpaseo/protocol/agent-questions";
import { isRestartHoldRefusal } from "@/composer/submit";
import { commitComposerQueue } from "@/message-queue/commit-composer";
import { clearQuestionDraftAttachments } from "@/open-questions/drafts";
import { confirmAnswer } from "@/open-questions/give-answer";
import {
  findQuestion,
  heldAnswerKey,
  hostQuestionLists,
  setHeldAnswer,
  useHeldAnswerStore,
  withQuestion,
} from "@/open-questions/held-answers";
import { selectAgentTurnPresentation, useSessionStore, type Agent } from "@/stores/session-store";
import { classifyHostError, isConnectionError, toErrorMessage } from "@/utils/error-messages";
import {
  listPendingOfflineEntriesForServer,
  useOfflineOutboxStore,
  type OfflineComposerMessageEntry,
  type OfflineQuestionAnswerEntry,
} from "./store";

export type OfflineOutboxClient = Pick<DaemonClient, "answerAgentQuestion" | "sendAgentMessage"> &
  Partial<Pick<DaemonClient, "getLastServerInfoMessage">>;

export interface FlushOfflineOutboxResult {
  sent: number;
  dropped: number;
  deferred: number;
}

export type EnqueueRunningMessageFn = (input: {
  serverId: string;
  agentId: string;
  cwd: string;
  text: string;
  messageId: string;
}) => Promise<void>;

const activeFlushesByServer = new Map<string, Promise<FlushOfflineOutboxResult>>();
const retryTimersByServer = new Map<string, ReturnType<typeof setTimeout>>();
const retryAttemptsByServer = new Map<string, number>();
const ONLINE_RETRY_DELAYS_MS = [3_000, 8_000, 20_000] as const;

export function isRestartHoldError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  if ("code" in error && (error as { code?: unknown }).code === "restart_hold") return true;
  if ("cause" in error && isRestartHoldError((error as { cause?: unknown }).cause)) return true;
  return isRestartHoldRefusal(toErrorMessage(error));
}

export function isRetryableOutboxFailure(error: unknown): boolean {
  const code =
    error && typeof error === "object" && "code" in error
      ? (error as { code?: unknown }).code
      : undefined;
  return (
    code === "request_timeout" ||
    isConnectionError(error) ||
    (error instanceof Error && isConnectionError(error.cause)) ||
    classifyHostError(error) !== "other" ||
    isRestartHoldError(error)
  );
}

function updateThreadQuestions(
  serverId: string,
  agentId: string,
  change: (agent: Agent) => Agent,
): void {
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

function readCurrentQuestion(
  serverId: string,
  agentId: string,
  questionId: string,
): AgentQuestion | undefined {
  const session = useSessionStore.getState().sessions[serverId];
  const agent = session?.agentDetails.get(agentId) ?? session?.agents.get(agentId);
  if (!agent) return undefined;
  return findQuestion(hostQuestionLists(serverId, agentId, agent), questionId);
}

function settleHeldQuestion(
  serverId: string,
  agentId: string,
  questionId: string,
  saved: AgentQuestion | null | undefined,
): void {
  confirmAnswer(
    {
      serverId,
      agentId,
      show: (id, version, instead) =>
        updateThreadQuestions(serverId, agentId, (thread) =>
          !instead || findQuestion(thread, id) === (instead.of ?? undefined)
            ? withQuestion(thread, id, version)
            : thread,
        ),
    },
    questionId,
    saved,
  );
}

/** Cancels a queued or failed offline question answer and re-opens the question locally if needed. */
export function cancelOfflineQuestionAnswer(entry: OfflineQuestionAnswerEntry): void {
  const key = heldAnswerKey(entry.serverId, entry.agentId, entry.questionId);
  const held = useHeldAnswerStore.getState().held.get(key);
  setHeldAnswer(key, null);
  if (held?.open) {
    updateThreadQuestions(entry.serverId, entry.agentId, (thread) =>
      withQuestion(thread, entry.questionId, held.open),
    );
  }
  useOfflineOutboxStore.getState().removeEntry(entry.id);
}

function isAgentRunningAtFlush(serverId: string, agentId: string): boolean {
  const session = useSessionStore.getState().sessions[serverId];
  if (!session) return false;
  if (selectAgentTurnPresentation(session, agentId).isActive) return true;
  const agent = session.agentDetails.get(agentId) ?? session.agents.get(agentId);
  if (!agent) return false;
  return agent.status === "running" || Boolean(agent.rewind);
}

function resolveAgentCwd(serverId: string, agentId: string): string {
  const session = useSessionStore.getState().sessions[serverId];
  const agent = session?.agentDetails.get(agentId) ?? session?.agents.get(agentId);
  return agent?.cwd ?? "";
}

async function flushQuestionAnswer(
  entry: OfflineQuestionAnswerEntry,
  client: OfflineOutboxClient,
): Promise<"sent" | "dropped" | "deferred"> {
  const store = useOfflineOutboxStore.getState();
  const current = readCurrentQuestion(entry.serverId, entry.agentId, entry.questionId);
  if (current && current.status !== "open") {
    // Question was already closed on the Host; leave a visible dismissible notice so the owner knows.
    settleHeldQuestion(entry.serverId, entry.agentId, entry.questionId, current);
    store.markFailed(
      entry.id,
      "This question was already closed on the Host; your queued answer was not sent.",
    );
    return "dropped";
  }
  if (
    current &&
    entry.shownFingerprint &&
    questionFingerprint(current) !== entry.shownFingerprint
  ) {
    // Question wording or options changed while offline; keep a visible notice and reopen it.
    setHeldAnswer(heldAnswerKey(entry.serverId, entry.agentId, entry.questionId), null);
    updateThreadQuestions(entry.serverId, entry.agentId, (thread) =>
      withQuestion(thread, entry.questionId, current),
    );
    store.markFailed(
      entry.id,
      "This question changed while you were offline; your queued answer was not sent.",
    );
    return "dropped";
  }
  try {
    const questions = await client.answerAgentQuestion(
      entry.agentId,
      entry.questionId,
      entry.answer,
      {
        ...(entry.source ? { source: entry.source } : {}),
        ...(entry.optionIds?.length ? { optionIds: entry.optionIds } : {}),
        ...(entry.note ? { note: entry.note } : {}),
        ...(entry.shownFingerprint ? { shownFingerprint: entry.shownFingerprint } : {}),
      },
    );
    const saved = questions.find((item) => item.id === entry.questionId && item.status !== "open");
    settleHeldQuestion(entry.serverId, entry.agentId, entry.questionId, saved);
    if (entry.draftKey) clearQuestionDraftAttachments(entry.draftKey);
    store.removeEntry(entry.id);
    return "sent";
  } catch (error) {
    if (isRetryableOutboxFailure(error)) {
      return "deferred";
    }
    // Host definitively refused the answer; reopen the question and surface the refusal reason.
    const key = heldAnswerKey(entry.serverId, entry.agentId, entry.questionId);
    const held = useHeldAnswerStore.getState().held.get(key);
    setHeldAnswer(key, null);
    if (held?.open) {
      updateThreadQuestions(entry.serverId, entry.agentId, (thread) =>
        withQuestion(thread, entry.questionId, held.open),
      );
    }
    store.markFailed(entry.id, toErrorMessage(error));
    return "dropped";
  }
}

async function flushComposerMessage(
  entry: OfflineComposerMessageEntry,
  client: OfflineOutboxClient,
  enqueueRunningMessage?: EnqueueRunningMessageFn,
): Promise<"sent" | "dropped" | "deferred"> {
  const store = useOfflineOutboxStore.getState();
  try {
    const isRunning = isAgentRunningAtFlush(entry.serverId, entry.agentId);
    const supportsSharedQueue =
      client.getLastServerInfoMessage?.()?.features?.durableMessageQueue === true;
    const canUseQueue = Boolean(enqueueRunningMessage || supportsSharedQueue);
    let route: "direct" | "queue";
    if (entry.deliveryRoute === "direct" || entry.deliveryRoute === "queue") {
      route = entry.deliveryRoute;
    } else {
      route = isRunning && canUseQueue ? "queue" : "direct";
    }
    // Persist the chosen route before sending so a lost answer never crosses between
    // direct send (`messageReceipts`) and the shared message queue on a later retry.
    store.setDeliveryRoute(entry.id, route);
    if (route === "queue") {
      const enqueue =
        enqueueRunningMessage ??
        (async ({ serverId, agentId, cwd, text, messageId }) => {
          await commitComposerQueue({
            serverId,
            agentId,
            cwd,
            text,
            attachments: [],
            identity: { operationId: messageId, messageId },
          });
        });
      await enqueue({
        serverId: entry.serverId,
        agentId: entry.agentId,
        cwd: resolveAgentCwd(entry.serverId, entry.agentId),
        text: entry.text,
        messageId: entry.id,
      });
    } else {
      // Pass activeTurnBehavior: "steer" so a delayed message does not interrupt an active turn;
      // owner messages still clear pending permissions on the Host, matching the live composer.
      await client.sendAgentMessage(entry.agentId, entry.text, {
        messageId: entry.id,
        activeTurnBehavior: "steer",
      });
    }
    store.removeEntry(entry.id);
    return "sent";
  } catch (error) {
    if (isRetryableOutboxFailure(error)) {
      return "deferred";
    }
    // Never delete refused message text: keep it visible as failed so the owner can restore or retry.
    store.markFailed(entry.id, toErrorMessage(error));
    return "dropped";
  }
}

export function cancelOfflineOutboxRetry(serverId: string): void {
  const timer = retryTimersByServer.get(serverId);
  if (timer !== undefined) {
    clearTimeout(timer);
    retryTimersByServer.delete(serverId);
  }
  retryAttemptsByServer.delete(serverId);
}

/**
 * Schedules a bounded retry flush while the host stays online (e.g. after a request_timeout
 * or restart hold) so queued items are never stranded waiting for a disconnect/reconnect cycle.
 */
export function scheduleOfflineOutboxRetry(
  serverId: string,
  runFlush: () => Promise<FlushOfflineOutboxResult> | void,
): void {
  if (retryTimersByServer.has(serverId)) return;
  const attempt = retryAttemptsByServer.get(serverId) ?? 0;
  if (attempt >= ONLINE_RETRY_DELAYS_MS.length) {
    return;
  }
  const delayMs = ONLINE_RETRY_DELAYS_MS[attempt]!;
  retryAttemptsByServer.set(serverId, attempt + 1);
  const timer = setTimeout(() => {
    retryTimersByServer.delete(serverId);
    if (listPendingOfflineEntriesForServer(serverId).length === 0) {
      retryAttemptsByServer.delete(serverId);
      return;
    }
    void Promise.resolve(runFlush()).catch(() => undefined);
  }, delayMs);
  retryTimersByServer.set(serverId, timer);
}

/**
 * Replays persisted pending offline question answers and composer messages for a host once online.
 * Single-flight per host; pauses cleanly if the connection drops or a restart hold is active.
 */
export function flushOfflineOutboxForServer(input: {
  serverId: string;
  client: OfflineOutboxClient;
  isOnline: () => boolean;
  enqueueRunningMessage?: EnqueueRunningMessageFn;
  now?: () => number;
}): Promise<FlushOfflineOutboxResult> {
  const existing = activeFlushesByServer.get(input.serverId);
  if (existing) return existing;

  const run = (async (): Promise<FlushOfflineOutboxResult> => {
    const now = input.now ? input.now() : Date.now();
    useOfflineOutboxStore.getState().markExpiredEntries(now);
    const pending = listPendingOfflineEntriesForServer(input.serverId);
    if (pending.length === 0) {
      cancelOfflineOutboxRetry(input.serverId);
      return { sent: 0, dropped: 0, deferred: 0 };
    }
    // Replay question answers before ordinary chat messages so blocked threads unblock first.
    const ordered = [
      ...pending.filter((entry) => entry.kind === "question_answer"),
      ...pending.filter((entry) => entry.kind === "composer_message"),
    ];
    let sent = 0;
    let dropped = 0;
    let deferred = 0;
    for (let index = 0; index < ordered.length; index += 1) {
      if (!input.isOnline()) {
        deferred += ordered.length - index;
        break;
      }
      const entry = ordered[index]!;
      const outcome =
        entry.kind === "question_answer"
          ? await flushQuestionAnswer(entry, input.client)
          : await flushComposerMessage(entry, input.client, input.enqueueRunningMessage);
      if (outcome === "sent") {
        sent += 1;
      } else if (outcome === "dropped") {
        dropped += 1;
      } else {
        deferred += ordered.length - index;
        break;
      }
    }
    if (deferred === 0 && listPendingOfflineEntriesForServer(input.serverId).length === 0) {
      cancelOfflineOutboxRetry(input.serverId);
    } else if (deferred > 0 && input.isOnline()) {
      scheduleOfflineOutboxRetry(input.serverId, () => flushOfflineOutboxForServer(input));
    }
    return { sent, dropped, deferred };
  })();

  activeFlushesByServer.set(input.serverId, run);
  return run.finally(() => {
    if (activeFlushesByServer.get(input.serverId) === run) {
      activeFlushesByServer.delete(input.serverId);
    }
  });
}
