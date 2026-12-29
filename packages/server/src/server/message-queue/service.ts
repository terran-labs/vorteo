import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { QueueItem, QueueOperation, QueueSnapshot } from "@getpaseo/protocol/message-queue";
import { QueueAttachmentStore, type CapturedAttachmentSource } from "./attachments.js";
import {
  MessageQueueStore,
  QueueStoreError,
  type QueueMutationOptions,
  type QueueReviewGate,
  type QueueReviewResult,
} from "./store.js";
import { QueueDeliveryWorker, type QueueDeliveryPort } from "./delivery.js";
import type { AgentStreamEvent } from "../agent/agent-sdk-types.js";
import {
  answerMessageId,
  answeredQuestionId,
  type QueuedAnswers,
} from "../agent/questions/model.js";
import { allSettledOrThrow } from "../../utils/cancellable-work.js";

interface QuestionAnswerQueueOptions extends QueueMutationHooks {
  attachments?: readonly CapturedAttachmentSource[];
}

type QueueListener = (snapshot: QueueSnapshot) => void;

interface QueueMutationHooks extends Pick<
  QueueMutationOptions,
  "afterCommit" | "composed" | "reviewScope"
> {
  beforeCommit?: () => Promise<void>;
}

/** Null when the queue holds no answer, which is nearly always. */
function summarizeQueuedAnswers({ items, paused }: QueueSnapshot): QueuedAnswers | null {
  const answers = new Map<string, { sending: boolean }>();
  for (const item of items) {
    const questionId = answeredQuestionId(item.id);
    if (questionId)
      answers.set(questionId, {
        sending: item.sendNow !== undefined || item.delivery.status === "dispatching",
      });
  }
  if (answers.size === 0) return null;
  const head = items[0]?.delivery.status;
  let blocked: QueuedAnswers["blocked"];
  if (head === "failed") blocked = "delivery_failed";
  else if (head === "uncertain") blocked = "delivery_unconfirmed";
  return { paused, ...(blocked ? { blocked } : {}), answers };
}

/** A queued answer's delete is recorded, and its ID may be used again for a later answer. */
function answerQueueOptions(
  operation: QueueOperation,
  options: QueueMutationOptions | undefined,
): QueueMutationOptions | undefined {
  if (operation.kind !== "delete" && operation.kind !== "enqueue") return options;
  if (!answeredQuestionId(operation.messageId)) return options;
  return operation.kind === "delete"
    ? { ...options, recordRemoval: true }
    : { ...options, revisionFromQueue: true };
}

/** One instance belongs to the daemon. Subscriptions never own stored messages. */
/**
 * It does not say the Host restarted: the installation may have been cancelled after the stop.
 */
const STOPPED_FOR_INSTALL =
  "Your previous turn was stopped for an installation after its wind-down time ended. Check what that turn left unfinished, then continue the work from your saved notes, following the owner's latest instructions.";

export class MessageQueueService {
  private readonly restartOwner = randomUUID();
  private readonly listeners = new Map<string, Set<QueueListener>>();
  private readonly queuedAgents = new Set<string>();
  private readonly queuedCounts = new Map<string, number>();
  private readonly queuedAnswers = new Map<string, QueuedAnswers>();
  private readonly countListeners = new Set<(agentId: string, count: number) => void>();
  private closed = false;
  private readonly automaticAdmissionEpoch = new Map<string, number>();
  private readonly automaticAdmissionBusy = new Map<string, number>();
  private initialization: Promise<void> | null = null;
  private delivery: QueueDeliveryWorker | null = null;
  private deliveryPort: Omit<QueueDeliveryPort, "changed"> | null = null;
  private readonly stopGenerations = new Map<string, number>();
  private readonly acceptedListeners = new Set<(agentId: string, item: QueueItem) => void>();
  private readonly quotaRequeuedListeners = new Set<
    (agentId: string, item: QueueItem, turnId?: string | null) => void
  >();
  private readonly attemptEndedListeners = new Set<
    (agentId: string, messageId: string, requeued: boolean) => void
  >();
  private readonly followedCleanups = new Set<() => void>();
  private readonly removedListeners = new Set<(agentId: string, questionId: string) => void>();
  /** Threads whose own waiting switch a restart ended, until delivery starts and can tell them. */
  private readonly droppedSwitches: string[] = [];
  constructor(
    private readonly store: MessageQueueStore,
    private readonly attachments: QueueAttachmentStore,
  ) {
    store.onAccepted = (agentId, item) => {
      for (const listener of this.acceptedListeners) listener(agentId, item);
    };
    store.onQuotaRequeued = (agentId, item, turnId) => {
      for (const listener of this.quotaRequeuedListeners) listener(agentId, item, turnId);
    };
    store.onSwitchDropped = (agentId) => this.droppedSwitches.push(agentId);
  }

  /** Observe a queued answer that was deleted before it was delivered. */
  onAnswerRemoved(listener: (agentId: string, questionId: string) => void): () => void {
    this.removedListeners.add(listener);
    return () => this.removedListeners.delete(listener);
  }

  /** When the answer to a question was deleted from the queue before delivery, if it was. */
  async removedAnswer(agentId: string, questionId: string): Promise<{ removedAt: string } | null> {
    await this.initialize();
    return this.store.removedMessage(agentId, answerMessageId(questionId));
  }

  /** The question has been dealt with; a new answer may use the same message ID. */
  async clearRemovedAnswer(agentId: string, questionId: string): Promise<void> {
    await this.store.clearRemovedMessage(agentId, answerMessageId(questionId));
  }

  /** Observe every committed acceptance, including steered items and repaired restarts. */
  onMessageAccepted(listener: (agentId: string, item: QueueItem) => void): () => void {
    this.acceptedListeners.add(listener);
    return () => this.acceptedListeners.delete(listener);
  }

  /** Observe accepted items returned to the queue after an unproductive usage-limit rejection. */
  onMessageQuotaRequeued(
    listener: (agentId: string, item: QueueItem, turnId?: string | null) => void,
  ): () => void {
    this.quotaRequeuedListeners.add(listener);
    return () => this.quotaRequeuedListeners.delete(listener);
  }

  private onAttemptEnded(
    listener: (agentId: string, messageId: string, requeued: boolean) => void,
  ): () => void {
    this.attemptEndedListeners.add(listener);
    return () => this.attemptEndedListeners.delete(listener);
  }

  async startDelivery(port: Omit<QueueDeliveryPort, "changed">): Promise<void> {
    await this.initialize();
    if (this.delivery) throw new Error("Queue delivery is already started");
    this.deliveryPort = port;
    this.delivery = new QueueDeliveryWorker(this.store, {
      ...port,
      prepare: async (...args) => {
        if (await this.restartContinuationHeld(args[0])) return false;
        return port.prepare(...args);
      },
      complete: async (...args) => {
        if (await this.restartContinuationHeld(args[0])) return;
        await port.complete?.(...args);
      },
      onAttemptEnded: (agentId, messageId, requeued) => {
        port.onAttemptEnded?.(agentId, messageId, requeued);
        for (const listener of this.attemptEndedListeners) listener(agentId, messageId, requeued);
      },
      changed: (snapshot) => this.publish(snapshot),
    });
    for (const agentId of this.droppedSwitches.splice(0)) port.switchDropped?.(agentId);
    const stored = await this.store.listAgentIds();
    const held = (await port.recoveryAgentIds?.()) ?? [];
    for (const agentId of new Set([...stored, ...held])) void this.delivery.wake(agentId);
  }

  captureRestartContinuation(agentId: string, requestId: string): Promise<void> {
    // Revoke pending automatic dispatch before initialization or the store lane yields.
    return this.trackQueueMutation(agentId, async () => {
      await this.initialize();
      await this.store.captureRestartContinuation(agentId, requestId, this.restartOwner);
    });
  }

  async restartContinuationReleased(requestId: string): Promise<boolean> {
    await this.initialize();
    const saved = await this.store.restartContinuations(requestId);
    return saved.some((retained) => retained.phase !== "held");
  }

  async abandonRestartContinuation(agentId: string): Promise<void> {
    await this.store.abandonRestartContinuation(agentId);
    this.publish(await this.store.read(agentId));
  }

  async restartContinuationHeld(agentId: string): Promise<boolean> {
    return (await this.store.restartContinuation(agentId))?.phase === "held";
  }

  /** steered names agents asked to stop and save work; they keep their nudge on cancellation. */
  async releaseRestartContinuation(
    requestId: string,
    outcome: "ready" | "cancelled",
    steered: ReadonlySet<string> = new Set(),
  ): Promise<boolean> {
    await this.initialize();
    const saved = await this.store.restartContinuations(requestId);
    // Any lifetime may release: a cancelled cause from a dead owner still lets tasks continue.
    // Tasks are independent, so a slow event loop is paid once and not once per task.
    await allSettledOrThrow(
      saved.map(({ agentId }) =>
        this.store.releaseRestartContinuation(agentId, {
          requestId,
          owner: this.restartOwner,
          outcome,
          keepContinuation: steered.has(agentId),
        }),
      ),
    );
    await allSettledOrThrow(
      saved.map(async ({ agentId }) => {
        this.publish(await this.store.read(agentId));
        void this.delivery?.wake(agentId);
      }),
    );
    return true;
  }

  /** Wake released tasks after their daemon admission barrier is gone, including unloaded ones. */
  async wakeRestartContinuation(requestId: string): Promise<void> {
    for (const { agentId } of await this.store.restartContinuations(requestId))
      void this.delivery?.wake(agentId);
  }

  /** A retried answer keeps its place behind earlier owner messages. */
  async queueQuestionAnswer(
    agentId: string,
    questionId: string,
    text: string,
    options?: QuestionAnswerQueueOptions,
  ): Promise<void> {
    const attachments = options?.attachments;
    const messageId = answerMessageId(questionId);
    if (!attachments?.length) {
      await this.queueOwnerMessage(agentId, messageId, text, options);
      this.joinRunningTurn(agentId, messageId);
      return;
    }
    // Photos are copied from their frozen answer files, so a restart never depends on the
    // upload folder. The answer still waits its turn like any other owner message.
    await this.trackQueueMutation(agentId, async () => {
      await this.attachments.captureFromPaths(attachments);
      await this.mutateQueued(
        agentId,
        {
          kind: "enqueue",
          operationId: messageId,
          messageId,
          attachments: attachments.map((entry) => entry.attachment),
          text,
        },
        options?.beforeCommit,
        options,
      );
    });
    this.joinRunningTurn(agentId, messageId);
  }

  /**
   * An answer the owner just gave goes into the turn that is already running when its provider
   * takes input mid-turn. Otherwise it stays queued and is delivered at the next turn.
   */
  private joinRunningTurn(agentId: string, messageId: string): void {
    void this.delivery?.joinRunningTurn(agentId, messageId);
  }

  /** The running turn can take messages again, so an answer still waiting may join it. */
  joinWaitingAnswer(agentId: string): void {
    if (this.queuedAnswersSync(agentId)) void this.delivery?.joinWaitingAnswer(agentId);
  }

  /** The provider's report on a message that was handed to a running turn. */
  async steerSettled(
    agentId: string,
    clientMessageId: string,
    outcome: "started" | "withdrawn",
  ): Promise<void> {
    await this.delivery?.steerSettled(agentId, clientMessageId, outcome);
  }

  /**
   * Queue a message from the owner that did not come through the composer, such as
   * preview feedback. The caller's stable ID makes a retry enqueue at most once.
   */
  async queueOwnerMessage(
    agentId: string,
    messageId: string,
    text: string,
    hooks?: QueueMutationHooks,
  ): Promise<void> {
    await this.mutate(
      agentId,
      {
        kind: "enqueue",
        operationId: messageId,
        messageId,
        attachments: [],
        text,
      },
      hooks,
    );
  }

  /**
   * Saves a message Vorteo delivers for another thread, and tells when a turn takes it (true) or
   * that it was removed before it was sent (false). Resolves once the text is stored.
   * When an unproductive usage-limit rejection returns the item to the queue, `onRetryAccepted`
   * runs if a later turn accepts it again.
   */
  async queueFollowedMessage(
    agentId: string,
    messageId: string,
    text: string,
    options?: {
      onAccepted?: (acceptanceToken?: unknown) => void;
      onRetryAccepted?: (acceptanceToken?: unknown) => void;
    },
  ): Promise<{ savedInQueue: Promise<boolean> }> {
    const operation = {
      kind: "enqueue",
      operationId: messageId,
      messageId,
      attachments: [],
      text,
    } satisfies QueueOperation;
    // After close() the delivery worker cannot run; persist durably for restart without registering
    // listeners that would never be cleaned up.
    if (this.closed) {
      await this.mutate(agentId, operation);
      return { savedInQueue: new Promise<boolean>(() => {}) };
    }
    // Listening starts before the save, because an idle thread may take the message at once.
    let savedRevision = Infinity;
    let settled = false;
    let inFlight = false;
    let settle!: (started: boolean) => void;
    const savedInQueue = new Promise<boolean>((resolve) => {
      settle = resolve;
    });
    const cleanup = () => {
      stopAccepted();
      stopChanges();
      stopAttemptEnded();
      this.followedCleanups.delete(cleanup);
    };
    const finish = (started: boolean) => {
      cleanup();
      if (!settled) {
        settled = true;
        settle(started);
      }
    };
    const stopAccepted = this.onMessageAccepted((acceptedBy, item) => {
      if (acceptedBy !== agentId || item.id !== messageId) return;
      if (item.text !== text || item.attachments.length > 0) {
        finish(false);
        return;
      }
      const acceptanceToken = this.delivery?.takeAcceptanceToken(agentId, messageId);
      const delivering = this.delivery?.isDelivering(agentId, messageId) === true;
      if (!settled) {
        settled = true;
        options?.onAccepted?.(acceptanceToken);
        settle(true);
      } else {
        options?.onRetryAccepted?.(acceptanceToken);
      }
      if (!delivering) {
        cleanup();
      } else {
        inFlight = true;
      }
    });
    const stopAttemptEnded = this.onAttemptEnded((endedAgentId, endedMessageId, requeued) => {
      if (endedAgentId !== agentId || endedMessageId !== messageId) return;
      if (!inFlight) return;
      inFlight = false;
      if (!requeued) cleanup();
    });
    const stopChanges = this.subscribe(agentId, (snapshot) => {
      if (snapshot.revision < savedRevision || inFlight) return;
      const current = snapshot.items.find((item) => item.id === messageId);
      if (!current || current.text !== text || current.attachments.length > 0) finish(false);
    });
    this.followedCleanups.add(cleanup);
    try {
      savedRevision = (await this.mutate(agentId, operation)).revision;
    } catch (error) {
      finish(false);
      throw error;
    }
    if (this.closed) cleanup();
    return { savedInQueue };
  }

  /**
   * Queues the prompt that resumes an agent after the restart hold. `interrupted` says what the
   * restart takes from it: a running turn, or background work an idle thread was waiting on.
   */
  async queueRestartContinuation(
    agentId: string,
    requestId: string,
    interrupted: "turn" | "background" = "turn",
  ): Promise<void> {
    const retained = await this.store.restartContinuation(agentId);
    if (retained?.requestId === requestId && (retained.phase !== "held" || retained.abandoned))
      return;

    const snapshot = await this.read(agentId);
    // Existing queued work already supplies continuation. User-paused queues stay paused. A
    // message already handed to the running turn is not waiting work and resumes nothing.
    if (snapshot.paused || snapshot.items.some((item) => item.delivery.status === "queued")) return;
    const id = `restart-${requestId}-${agentId}`;
    await this.mutate(agentId, {
      kind: "enqueue",
      operationId: id,
      messageId: id,
      attachments: [],
      text:
        interrupted === "background"
          ? "An installation restart was scheduled while this thread was waiting on background tasks, such as background shells, monitors and subagents. A restart stops them. Check whether each is still running or finished, and restart any you still need, following the owner's latest instructions."
          : "The installation restart hold has ended. Continue the work you saved for this restart, following the owner's latest instructions.",
    });
  }

  /**
   * Makes sure an agent whose turn an installation stopped is told why when it resumes. The
   * continuation queued when the hold began is reworded; an agent that has other queued work,
   * and so got none, gets this one at the front. A paused queue is left as the owner paused it,
   * and the caller must not promise a resume. A turn the owner stopped gets nothing.
   */
  async queueStoppedRestartContinuation(
    agentId: string,
    requestId: string,
  ): Promise<"queued" | "paused" | "none"> {
    const retained = await this.store.restartContinuation(agentId);
    if (retained?.requestId === requestId && retained.abandoned) return "none";
    const id = `restart-${requestId}-${agentId}`;
    const snapshot = await this.read(agentId);
    const item = snapshot.items.find((queued) => queued.id === id);
    const content = { attachments: [], text: STOPPED_FOR_INSTALL };
    // A repeated stop finds the text already there; the same edit twice would conflict.
    if (item?.text === STOPPED_FOR_INSTALL) return snapshot.paused ? "paused" : "queued";
    if (snapshot.paused && !item) return "paused";
    if (item)
      await this.mutate(agentId, {
        kind: "edit",
        operationId: `${id}-stopped-${item.revision}`,
        messageId: id,
        expectedRevision: item.revision,
        ...content,
      });
    else
      await this.trackQueueMutation(agentId, () =>
        this.mutateQueued(
          agentId,
          { kind: "enqueue", operationId: id, messageId: id, ...content },
          undefined,
          { insertAtFront: true },
        ),
      );
    return snapshot.paused ? "paused" : "queued";
  }

  /**
   * Continues an agent whose hosted session ended with the session host, the way a restart
   * continuation would: after an interrupted turn, or after background work the agent was
   * waiting on stopped with the host. Existing queued work already supplies continuation.
   */
  async queueHostedSessionContinuation(
    agentId: string,
    cause: string,
    interrupted: "turn" | "background" = "turn",
  ): Promise<void> {
    const snapshot = await this.read(agentId);
    if (snapshot.paused || snapshot.items.some((item) => item.delivery.status === "queued")) return;
    const id = `session-host-${cause}-${agentId}`;
    await this.mutate(agentId, {
      kind: "enqueue",
      operationId: id,
      messageId: id,
      attachments: [],
      text:
        interrupted === "background"
          ? "The session host restarted and stopped this thread's background tasks, such as background shells, monitors and subagents. Check their results and restart any you still need, following the owner's latest instructions."
          : "The session host stopped and interrupted this turn. Continue the work in progress, following the owner's latest instructions.",
    });
  }

  /**
   * Continues a thread after its usage limit resets. A paused queue stays paused and reports
   * it; queued work already supplies continuation, so it is woken instead of adding another.
   */
  async queueUsageLimitContinuation(
    agentId: string,
    holdKey: string,
    text: string,
  ): Promise<"queued" | "existing" | "paused"> {
    const snapshot = await this.read(agentId);
    if (snapshot.paused) return "paused";
    if (snapshot.items.length) {
      this.wake(agentId);
      return "existing";
    }
    const id = `usage-limit-${holdKey}-${agentId}`;
    await this.mutate(agentId, {
      kind: "enqueue",
      operationId: id,
      messageId: id,
      attachments: [],
      text,
    });
    return "queued";
  }

  private readonly switching = new Set<string>();
  /** Every scheduled switch until it ends; `waiting` is false while an attempt runs. */
  private readonly scheduled = new Map<
    string,
    { id: string; waiting: boolean; cancel: () => void; done: Promise<void> }
  >();

  async cancelScheduledSwitch(agentId: string, id: string): Promise<void> {
    const current = this.scheduled.get(agentId);
    if (current?.id !== id) throw new Error("This switch is no longer waiting.");
    current.cancel();
    // An attempt that has begun runs to its end, so do not promise that the thread stays.
    if (!current.waiting)
      throw new Error(
        "This switch has already started. If it cannot finish now, it will not be tried again.",
      );
    await current.done;
  }

  /** Acknowledge only after the queue barrier is durable. The owner may close
   * the app while the current turn runs. Never cancel a permission or turn.
   * A switch that has to wait again waits through `waitAgain`, so Cancel and
   * shutdown end that wait too; false means the switch must not go on. */
  async scheduleProfileSwitch(
    agentId: string,
    target: { provider: string; profileId?: string; askedByAgent?: boolean },
    settled: Promise<void>,
    applySwitch: (waitAgain: (settled: Promise<void>) => Promise<boolean>) => Promise<void>,
    report: (error: unknown) => void,
  ): Promise<void> {
    if (this.switching.has(agentId)) throw new Error("This thread is already switching profiles.");
    if (!this.delivery || this.closed) throw new Error("Queue delivery is unavailable.");
    this.switching.add(agentId);
    const release = this.delivery.suspend(agentId);
    const id = randomUUID();
    const finish = () => {
      this.scheduled.delete(agentId);
      this.switching.delete(agentId);
      release();
      this.wake(agentId);
    };
    let snapshot: QueueSnapshot;
    try {
      snapshot = await this.store.setProfileSwitch(
        agentId,
        { id, provider: target.provider, profileId: target.profileId },
        { askedByAgent: target.askedByAgent },
      );
    } catch (error) {
      finish();
      throw error;
    }
    const controller = new AbortController();
    const cancelled = new Promise<void>((resolve) =>
      controller.signal.addEventListener("abort", () => resolve(), { once: true }),
    );
    const entry = {
      id,
      waiting: true,
      cancel: () => controller.abort(),
      done: Promise.resolve(),
    };
    this.scheduled.set(agentId, entry);
    let closedWhileWaiting = false;
    // Cancel during an attempt cannot stop it, but no later wait goes on after it.
    const wait = async (until: Promise<void>): Promise<boolean> => {
      if (!this.closed) {
        entry.waiting = true;
        await Promise.race([until, cancelled]);
        entry.waiting = false;
      }
      closedWhileWaiting = this.closed;
      return !this.closed && !controller.signal.aborted;
    };
    entry.done = wait(settled)
      .then(async (proceed) => {
        if (proceed) await applySwitch(wait);
        // The saved mark stays, so the next start knows that a switch was interrupted.
        if (closedWhileWaiting) return undefined;
        return this.publish(await this.store.setProfileSwitch(agentId, undefined));
      })
      .catch(async (error: unknown) => {
        report(error);
        this.publish(
          await this.store.setProfileSwitch(agentId, undefined, {
            failure: "The profile switch failed. Check the account before resuming the queue.",
          }),
        );
      })
      .finally(finish);
    void entry.done.catch(report);
    this.publish(snapshot);
  }

  /** The stop emits idle before the replacement session owns the thread. Block
   * admission across both operations without overwriting an owner's queue pause. */
  async withProfileSwitch<T>(agentId: string, switchProfile: () => Promise<T>): Promise<T> {
    if (this.switching.has(agentId)) throw new Error("This thread is already switching profiles.");
    if (!this.delivery) throw new Error("Queue delivery is still starting. Try again.");
    this.switching.add(agentId);
    const release = this.delivery.suspend(agentId);
    try {
      return await switchProfile();
    } catch (error) {
      // Never let pending prompts fall back to the account the owner tried to leave.
      if (await this.hasPendingItems(agentId)) {
        this.publish(await this.store.pause(agentId));
        const reason = error instanceof Error ? error.message : "Profile switch failed.";
        throw new Error(reason + " Messages remain queued. Resume the queue when ready.", {
          cause: error,
        });
      }
      throw error;
    } finally {
      this.switching.delete(agentId);
      release();
      this.wake(agentId);
    }
  }

  wake(agentId: string): void {
    if (this.queuedAgents.has(agentId) || this.deliveryPort?.needsCompletion?.(agentId))
      void this.delivery?.wake(agentId);
  }

  close(): void {
    this.closed = true;
    for (const pending of this.scheduled.values()) pending.cancel();
    for (const cleanup of this.followedCleanups) cleanup();
    this.delivery?.close();
  }

  async pause(agentId: string): Promise<void> {
    return this.trackQueueMutation(agentId, () => this.pauseQueued(agentId));
  }

  private async pauseQueued(agentId: string): Promise<void> {
    this.delivery?.halt(agentId);
    this.stopGenerations.set(agentId, (this.stopGenerations.get(agentId) ?? 0) + 1);
    await this.deliveryPort?.abandonGoal?.(agentId);
    await this.initialize();
    this.publish(await this.store.pause(agentId));
  }

  initialize(): Promise<void> {
    // A transient recovery failure must stay retryable rather than poisoning every call.
    this.initialization ??= this.recover().catch((error: unknown) => {
      this.initialization = null;
      throw error;
    });
    return this.initialization;
  }

  private async recover(): Promise<void> {
    for (const agentId of await this.store.listAgentIds()) {
      this.publish(await this.store.recover(agentId));
    }
  }

  private setQueuedCount(agentId: string, count: number): void {
    const previousCount = this.queuedCounts.get(agentId) ?? 0;
    if (count > 0) this.queuedCounts.set(agentId, count);
    else this.queuedCounts.delete(agentId);
    if (count !== previousCount) {
      for (const listener of this.countListeners) listener(agentId, count);
    }
  }

  async read(agentId: string): Promise<QueueSnapshot> {
    await this.initialize();
    const snapshot = await this.store.read(agentId);
    this.setQueuedCount(agentId, snapshot.items.length);
    return snapshot;
  }

  /** The answers in the agent's queue when it last changed; null when it holds none. */
  queuedAnswersSync(agentId: string): QueuedAnswers | null {
    return this.queuedAnswers.get(agentId) ?? null;
  }

  /** Synchronously returns the cached count of durable queued items for an agent. */
  queuedCountSync(agentId: string): number {
    return this.queuedCounts.get(agentId) ?? 0;
  }

  /** Notifies listeners whenever an agent's durable queued item count changes. */
  onQueuedCountChanged(listener: (agentId: string, count: number) => void): () => void {
    this.countListeners.add(listener);
    return () => this.countListeners.delete(listener);
  }

  async hasPendingItems(agentId: string): Promise<boolean> {
    const snapshot = await this.read(agentId);
    return (
      !snapshot.paused &&
      snapshot.items.some(
        (item) => item.delivery.status === "queued" || item.delivery.status === "dispatching",
      )
    );
  }

  /** Bounded excerpts of the messages an agent may take into its running turn. */
  async reviewQueue(agentId: string, gate: QueueReviewGate): Promise<QueueReviewResult> {
    await this.initialize();
    const result = await this.store.reviewQueue(agentId, gate);
    if (result.available && result.snapshot) this.publish(result.snapshot);
    return result;
  }

  /** Moves one reviewed message from the queue into the running turn. */
  async pickup(
    agentId: string,
    input: { messageId: string; reason: string; gate: QueueReviewGate; heldBack?: () => boolean },
  ): Promise<QueueItem> {
    return this.trackQueueMutation(agentId, async () => {
      await this.initialize();
      const { item, snapshot } = await this.store.pickup(agentId, {
        ...input,
        heldBack: () => input.heldBack?.() || (this.delivery?.isHeldBack(agentId) ?? false),
      });
      this.publish(snapshot);
      this.wake(agentId);
      return item;
    });
  }

  async acceptedHistory(agentId: string, options?: { passive: boolean }) {
    // Passive timeline reads must not recover pending deliveries or publish queue changes.
    if (!options?.passive) await this.initialize();
    return this.store.acceptedHistory(agentId);
  }

  async messageState(agentId: string, messageId: string) {
    await this.initialize();
    return this.store.messageState(agentId, messageId);
  }

  async suppressHistoryRestoration(agentId: string, messageIds: readonly string[]): Promise<void> {
    await this.initialize();
    await this.store.suppressHistoryRestoration(agentId, messageIds);
  }

  async reconcileHistory(agentId: string, history: readonly AgentStreamEvent[]): Promise<void> {
    await this.initialize();
    const result = await this.store.reconcileHistory(agentId, history);
    if (result.changed) {
      this.publish(result.snapshot);
      this.wake(agentId);
    }
  }

  async recordProviderMessageId(input: {
    agentId: string;
    messageId: string;
    providerMessageId: string;
  }): Promise<void> {
    await this.initialize();
    await this.store.recordProviderMessageId(input);
  }

  async attachment(input: { agentId: string; messageId: string; attachmentId: string }) {
    await this.initialize();
    const attachment = await this.store.attachment(input);
    if (!attachment)
      throw new QueueStoreError("missing", "The attachment is not part of this message.");
    const location = await this.attachments.location(attachment);
    return { attachment, ...location };
  }

  private async trackQueueMutation<T>(agentId: string, operation: () => Promise<T>): Promise<T> {
    this.automaticAdmissionEpoch.set(agentId, (this.automaticAdmissionEpoch.get(agentId) ?? 0) + 1);
    this.automaticAdmissionBusy.set(agentId, (this.automaticAdmissionBusy.get(agentId) ?? 0) + 1);
    try {
      return await operation();
    } finally {
      const remaining = (this.automaticAdmissionBusy.get(agentId) ?? 1) - 1;
      if (remaining) this.automaticAdmissionBusy.set(agentId, remaining);
      else this.automaticAdmissionBusy.delete(agentId);
    }
  }

  async withIdleQueue<T>(
    agentId: string,
    operation: (canStart: () => boolean) => Promise<T>,
  ): Promise<T | null> {
    const epoch = this.automaticAdmissionEpoch.get(agentId) ?? 0;
    const canStart = () =>
      !this.closed &&
      !this.automaticAdmissionBusy.has(agentId) &&
      epoch === (this.automaticAdmissionEpoch.get(agentId) ?? 0);
    await this.initialize();
    if (!canStart()) return null;
    return this.store.withIdleQueue(agentId, async () => {
      if (!canStart()) return null;
      return operation(canStart);
    });
  }

  async mutate(
    agentId: string,
    operation: QueueOperation,
    hooks?: QueueMutationHooks,
  ): Promise<QueueSnapshot> {
    return this.trackQueueMutation(agentId, () =>
      this.mutateQueued(agentId, operation, hooks?.beforeCommit, hooks),
    );
  }

  private async mutateQueued(
    agentId: string,
    operation: QueueOperation,
    beforeCommit?: () => Promise<void>,
    options?: QueueMutationOptions,
  ): Promise<QueueSnapshot> {
    await this.initialize();
    const generation = this.stopGenerations.get(agentId) ?? 0;
    const pauseRequested = operation.kind === "pause" && operation.paused;
    const releaseSuspension = pauseRequested ? this.delivery?.suspend(agentId) : undefined;
    // Deleting a queued answer leaves its question without one, so the asker's side must hear.
    const removedQuestionId =
      operation.kind === "delete" ? answeredQuestionId(operation.messageId) : null;
    let snapshot: QueueSnapshot;
    try {
      if (operation.kind === "enqueue" || operation.kind === "edit")
        await this.attachments.capture(operation.attachments);
      snapshot = await this.store.mutate(
        agentId,
        operation,
        beforeCommit,
        answerQueueOptions(operation, options),
      );
    } catch (error) {
      releaseSuspension?.();
      this.wake(agentId);
      throw error;
    }
    releaseSuspension?.();
    this.publish(snapshot);
    if (removedQuestionId)
      for (const listener of this.removedListeners) listener(agentId, removedQuestionId);
    this.resumeAfterMutation(agentId, operation, snapshot, generation);
    this.wake(agentId);
    return snapshot;
  }

  private resumeAfterMutation(
    agentId: string,
    operation: QueueOperation,
    snapshot: QueueSnapshot,
    generation: number,
  ): void {
    const currentGeneration = this.stopGenerations.get(agentId) ?? 0;
    if (operation.kind === "pause" && !operation.paused && generation === currentGeneration)
      this.delivery?.resume(agentId);
    if (
      operation.kind === "send_now" &&
      snapshot.items[0]?.sendNow &&
      generation === currentGeneration
    ) {
      this.delivery?.resume(agentId);
      void this.delivery?.wakeImmediate(agentId);
    }
  }

  // Register before reading the initial snapshot. Changes may precede the read
  // response; clients retain the highest revision, so reconnect has no gap.
  subscribe(agentId: string, listener: QueueListener): () => void {
    let listeners = this.listeners.get(agentId);
    if (!listeners) {
      listeners = new Set();
      this.listeners.set(agentId, listeners);
    }
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
      if (listeners.size === 0) this.listeners.delete(agentId);
    };
  }

  private publish(snapshot: QueueSnapshot): void {
    const count = snapshot.items.length;
    const previousAnswers = this.queuedAnswersSync(snapshot.agentId);
    const answers = summarizeQueuedAnswers(snapshot);
    if (answers) this.queuedAnswers.set(snapshot.agentId, answers);
    else this.queuedAnswers.delete(snapshot.agentId);
    const previousCount = this.queuedCountSync(snapshot.agentId);
    this.setQueuedCount(snapshot.agentId, count);
    // A pause, or a failure at the front, changes where an answer is waiting without changing
    // the count, so listeners hear of that too.
    if (count === previousCount && !isDeepStrictEqual(previousAnswers, answers))
      for (const listener of this.countListeners) listener(snapshot.agentId, count);
    if (count > 0 || snapshot.deliveryError) this.queuedAgents.add(snapshot.agentId);
    else this.queuedAgents.delete(snapshot.agentId);
    const listeners = this.listeners.get(snapshot.agentId);
    if (!listeners) return;
    for (const listener of listeners) listener(structuredClone(snapshot));
  }
}
