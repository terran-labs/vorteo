import type { QueueItem, QueueSnapshot } from "@getpaseo/protocol/message-queue";
import type { AgentStreamEvent, AgentPromptInput } from "../agent/agent-sdk-types.js";
import { MessageQueueStore, activeEditHold, type QueueSettlementOutcome } from "./store.js";
import { UNCONFIRMED_DELIVERY_BOUND_MS } from "./evidence.js";
import { isSessionHostFrameTooLargeError } from "../session-host/client.js";

export { UNCONFIRMED_DELIVERY_BOUND_MS };

export interface QueueDeliveryPort {
  canStartWork?(): boolean;
  recoveryAgentIds?(): Promise<string[]>;
  /**
   * The agent's complete provider history, read without resuming its runtime where the provider
   * allows it. Null when no complete history is available, which never marks an item unconfirmed.
   */
  history?(agentId: string): Promise<AgentStreamEvent[] | null>;
  prepare(
    agentId: string,
    item: QueueItem,
    canStart: () => boolean,
    canHoldGoal?: () => boolean,
    options?: { strictTurnMatch?: boolean },
  ): Promise<boolean>;
  complete?(
    agentId: string,
    queueAllowsGoal: () => Promise<boolean>,
    canContinueGoal?: () => boolean,
  ): Promise<void>;
  needsCompletion?(agentId: string): boolean;
  abandonGoal?(agentId: string): Promise<void>;
  load(item: QueueItem): Promise<AgentPromptInput>;
  // Synchronous admission must reserve the foreground turn before yielding.
  // Null means no provider call occurred; the persisted claim may be released.
  start(
    agentId: string,
    item: QueueItem,
    prompt: AgentPromptInput,
    canStart: () => boolean,
    clientMessageId?: string,
    options?: { strictTurnMatch?: boolean },
  ): AsyncGenerator<AgentStreamEvent> | null | Promise<AsyncGenerator<AgentStreamEvent> | null>;
  /** Cheap check, before any claim: a turn is running and its provider takes input mid-turn. */
  canJoin?(agentId: string): boolean;
  /**
   * Hand the item to the turn that is already running, never ending or replacing that turn.
   * Null means the provider was not given the message; a throw means it may have been.
   */
  join?(
    agentId: string,
    item: QueueItem,
    prompt: AgentPromptInput,
    clientMessageId?: string,
  ): Promise<{ turnId: string } | null>;
  changed(snapshot: QueueSnapshot): void;
  failed(error: unknown, agentId: string): void;
}

// Do not clear a failed switch warning when an idle provider wakes a paused queue.
function deliveryHeld(snapshot: QueueSnapshot): boolean {
  return Boolean(snapshot.pendingProfileSwitch || (snapshot.paused && snapshot.deliveryError));
}

/** A stream that ended before acceptance. */
function unacceptedOutcome(error: unknown): QueueSettlementOutcome {
  // Refused before it was written, so it certainly did not arrive. Failed waits for the owner,
  // so the same oversized message is never retried unchanged.
  if (isSessionHostFrameTooLargeError(error)) return { status: "failed", reason: error.message };
  const reason =
    error instanceof Error ? error.message : "Provider acceptance could not be confirmed.";
  return { status: "uncertain", reason };
}

export class QueueDeliveryWorker {
  private readonly running = new Map<string, Promise<void>>();
  private readonly requested = new Set<string>();
  private readonly halted = new Set<string>();
  private readonly immediate = new Map<string, Promise<void>>();
  private readonly joining = new Set<string>();
  private closed = false;
  private readonly suspensions = new Map<string, number>();
  private readonly admissionVersions = new Map<string, number>();
  private readonly stopVersions = new Map<string, number>();
  private readonly holdWakes = new Map<string, ReturnType<typeof setTimeout>>();

  private unavailable(agentId: string): boolean {
    return (
      this.closed ||
      this.halted.has(agentId) ||
      this.suspensions.has(agentId) ||
      this.port.canStartWork?.() === false
    );
  }

  private admissionGuard(agentId: string): () => boolean {
    const version = this.admissionVersions.get(agentId) ?? 0;
    return () =>
      !this.unavailable(agentId) && version === (this.admissionVersions.get(agentId) ?? 0);
  }

  private goalGuard(agentId: string): () => boolean {
    const version = this.stopVersions.get(agentId) ?? 0;
    return () =>
      !this.closed &&
      this.port.canStartWork?.() !== false &&
      !this.halted.has(agentId) &&
      version === (this.stopVersions.get(agentId) ?? 0);
  }

  // Queue edits cancel an admission without surrendering the user's goal intent.
  suspend(agentId: string): () => void {
    this.admissionVersions.set(agentId, (this.admissionVersions.get(agentId) ?? 0) + 1);
    this.suspensions.set(agentId, (this.suspensions.get(agentId) ?? 0) + 1);
    return () => {
      const remaining = (this.suspensions.get(agentId) ?? 1) - 1;
      if (remaining) this.suspensions.set(agentId, remaining);
      else this.suspensions.delete(agentId);
    };
  }

  constructor(
    private readonly store: MessageQueueStore,
    private readonly port: QueueDeliveryPort,
    private readonly now: () => number = Date.now,
  ) {}

  wake(agentId: string): Promise<void> {
    if (this.unavailable(agentId)) return Promise.resolve();
    this.requested.add(agentId);
    const current = this.running.get(agentId);
    if (current) return current;
    const run = this.pump(agentId)
      .catch((error: unknown) => this.reportFailure(error, agentId))
      .finally(() => {
        this.running.delete(agentId);
        // A state event can arrive after pump's final check but before this cleanup.
        // Keep its wake request alive and include the follow-up work in this promise.
        if (this.requested.has(agentId)) return this.wake(agentId);
      });
    this.running.set(agentId, run);
    return run;
  }

  private async reportFailure(error: unknown, agentId: string): Promise<void> {
    const message = error instanceof Error ? error.message : "Queue delivery could not continue.";
    try {
      const snapshot = await this.store.setDeliveryError(agentId, message);
      if (snapshot) this.port.changed(snapshot);
    } catch (storageError) {
      this.port.failed(storageError, agentId);
    }
    this.port.failed(error, agentId);
  }

  private async clearFailure(agentId: string): Promise<void> {
    const snapshot = await this.store.setDeliveryError(agentId, undefined);
    if (snapshot) this.port.changed(snapshot);
  }

  halt(agentId: string): boolean {
    const newlyHalted = !this.halted.has(agentId);
    this.halted.add(agentId);
    this.stopVersions.set(agentId, (this.stopVersions.get(agentId) ?? 0) + 1);
    this.admissionVersions.set(agentId, (this.admissionVersions.get(agentId) ?? 0) + 1);
    return newlyHalted;
  }

  wakeImmediate(agentId: string): Promise<void> {
    const existing = this.immediate.get(agentId);
    if (existing) return existing;
    const run = (async () => {
      const canStart = this.admissionGuard(agentId);
      if (!canStart()) return;
      const snapshot = await this.store.read(agentId);
      const head = snapshot.items[0];
      if (!head?.sendNow || head.delivery.status !== "queued") return;
      const item = await this.store.claim(agentId);
      if (!item) return;
      this.port.changed(await this.store.read(agentId));
      await this.deliver(agentId, item, canStart, snapshot.paused);
    })()
      .catch((error: unknown) => this.reportFailure(error, agentId))
      .finally(() => {
        this.immediate.delete(agentId);
        void this.wake(agentId);
      });
    this.immediate.set(agentId, run);
    return run;
  }

  /**
   * Deliver the item at the front of the queue into the turn that is already running. A refusal
   * leaves it queued, so it is delivered at the next turn as before. Resolves true only when
   * the running turn took it.
   */
  joinRunningTurn(agentId: string, messageId: string): Promise<boolean> {
    const { join } = this.port;
    if (!join || this.unavailable(agentId) || !this.port.canJoin?.(agentId))
      return Promise.resolve(false);
    if (this.immediate.has(agentId) || this.joining.has(agentId)) return Promise.resolve(false);
    const run = (async () => {
      const item = await this.store.claimForRunningTurn(agentId, messageId);
      if (!item || item.delivery.status !== "dispatching") return false;
      const attemptId = item.delivery.attemptId;
      this.port.changed(await this.store.read(agentId));
      let joined: { turnId: string } | null = null;
      let called = false;
      try {
        const prompt = await this.port.load(item);
        const clientMessageId = await this.store.dispatchClientMessageId(agentId, item.id);
        called = true;
        joined = await join.call(this.port, agentId, item, prompt, clientMessageId);
      } catch (error) {
        if (called) {
          // The provider may hold the message. The history check at the front settles which.
          this.port.changed(
            await this.store.settle({
              agentId,
              messageId: item.id,
              attemptId,
              outcome: unacceptedOutcome(error),
            }),
          );
          return false;
        }
      }
      if (!joined) {
        this.port.changed(await this.store.release(agentId, item));
        return false;
      }
      this.port.changed(
        await this.store.settle({
          agentId,
          messageId: item.id,
          attemptId,
          outcome: { status: "accepted", turnId: joined.turnId },
        }),
      );
      return true;
    })()
      .catch(async (error: unknown) => {
        await this.reportFailure(error, agentId);
        return false;
      })
      .finally(() => {
        this.joining.delete(agentId);
        void this.wake(agentId);
      });
    this.joining.add(agentId);
    return run;
  }

  resume(agentId: string): void {
    this.halted.delete(agentId);
  }

  close(): void {
    this.closed = true;
    this.requested.clear();
    for (const timer of this.holdWakes.values()) clearTimeout(timer);
    this.holdWakes.clear();
  }

  /** Re-check the queue when the head's edit hold expires; a renewal reschedules it. */
  private wakeAfterHold(agentId: string, expiresAt: string): void {
    clearTimeout(this.holdWakes.get(agentId));
    const delay = Math.max(0, Date.parse(expiresAt) - this.now()) + 10;
    const timer = setTimeout(() => {
      this.holdWakes.delete(agentId);
      void this.wake(agentId);
    }, delay);
    timer.unref?.();
    this.holdWakes.set(agentId, timer);
  }

  private async pump(agentId: string): Promise<void> {
    do {
      this.requested.delete(agentId);
      await this.drain(agentId);
    } while (!this.unavailable(agentId) && this.requested.has(agentId));
  }

  private async drain(agentId: string): Promise<void> {
    while (!this.unavailable(agentId)) {
      const snapshot = await this.store.read(agentId);
      if (deliveryHeld(snapshot)) return;
      const head = snapshot.items[0];
      if (head?.delivery.status === "uncertain" && this.port.history) {
        const history = await this.port.history(agentId);
        if (!history) return;
        const reconciled = await this.store.reconcileHistory(agentId, history, {
          unconfirmedBefore: this.now() - UNCONFIRMED_DELIVERY_BOUND_MS,
        });
        if (!reconciled.changed) return;
        this.port.changed(reconciled.snapshot);
        continue;
      }
      if (!head || (snapshot.paused && !head.sendNow)) {
        const canContinueGoal = this.goalGuard(agentId);
        await this.port.complete?.(
          agentId,
          async () => {
            if (this.unavailable(agentId) || !canContinueGoal()) return false;
            const current = await this.store.read(agentId);
            return (
              !this.unavailable(agentId) &&
              canContinueGoal() &&
              (current.items.length === 0 ||
                (current.paused &&
                  !current.items.some(
                    (item) =>
                      item.sendNow ||
                      item.delivery.status === "dispatching" ||
                      item.delivery.status === "uncertain",
                  )))
            );
          },
          canContinueGoal,
        );
        await this.clearFailure(agentId);
        return;
      }
      if (head.delivery.status !== "queued") return;
      // Queue order holds: everything behind an item open for editing waits for its hold.
      const hold = activeEditHold(head, this.now());
      if (hold) {
        this.wakeAfterHold(agentId, hold.expiresAt);
        return;
      }
      const canStart = this.admissionGuard(agentId);
      if (
        !head.sendNow &&
        !(await this.port.prepare(agentId, head, canStart, this.goalGuard(agentId)))
      )
        return;
      await this.clearFailure(agentId);
      const item = await this.store.claim(agentId);
      if (!item || item.delivery.status !== "dispatching") return;
      this.port.changed(await this.store.read(agentId));
      if (!canStart()) {
        this.port.changed(await this.store.release(agentId, item));
        return;
      }
      if (!(await this.deliver(agentId, item, canStart, snapshot.paused))) return;
    }
  }

  private async deliver(
    agentId: string,
    item: QueueItem,
    canStart: () => boolean,
    paused = false,
  ): Promise<boolean> {
    if (item.delivery.status !== "dispatching")
      throw new Error("Delivery requires a persisted claim");
    const attemptId = item.delivery.attemptId;
    const stream = await this.admitAndStartTurn(agentId, item, attemptId, canStart, paused);
    if (!stream) return false;
    return this.consumeDeliveryStream(agentId, item, attemptId, stream);
  }

  private async admitAndStartTurn(
    agentId: string,
    item: QueueItem,
    attemptId: string,
    canStart: () => boolean,
    paused = false,
  ): Promise<AsyncGenerator<AgentStreamEvent> | null> {
    let stream: AsyncGenerator<AgentStreamEvent> | null;
    try {
      if (!canStart()) {
        this.port.changed(await this.store.release(agentId, item));
        return null;
      }
      const sendNowOptions = { strictTurnMatch: paused };
      if (
        item.sendNow &&
        !(await this.port.prepare(agentId, item, canStart, this.goalGuard(agentId), sendNowOptions))
      ) {
        throw new Error("The task is not ready to accept the selected message.");
      }
      const prompt = await this.port.load(item);
      if (!canStart()) {
        this.port.changed(await this.store.release(agentId, item));
        return null;
      }
      const clientMessageId = await this.store.dispatchClientMessageId(agentId, item.id);
      if (!canStart()) {
        this.port.changed(await this.store.release(agentId, item));
        return null;
      }
      stream = await this.port.start(
        agentId,
        item,
        prompt,
        canStart,
        clientMessageId,
        sendNowOptions,
      );
    } catch (error) {
      const reason = error instanceof Error ? error.message : "Message admission failed.";
      this.port.changed(
        await this.store.settle({
          agentId,
          messageId: item.id,
          attemptId,
          outcome: { status: "failed", reason },
        }),
      );
      return null;
    }
    if (!stream) {
      this.port.changed(await this.store.release(agentId, item));
      return null;
    }
    return stream;
  }

  private async consumeDeliveryStream(
    agentId: string,
    item: QueueItem,
    attemptId: string,
    stream: AsyncGenerator<AgentStreamEvent>,
  ): Promise<boolean> {
    let accepted = false;
    let hadToolCall = false;
    let turnFailure: { error: string; code?: string; unproductive: boolean } | null = null;
    try {
      for await (const event of stream) {
        if (event.type === "timeline" && event.item.type === "tool_call") {
          hadToolCall = true;
        }
        if (event.type === "turn_failed") {
          turnFailure = {
            error: event.error,
            code: event.code,
            unproductive: event.usageLimit?.unproductive === true,
          };
        }
        if (event.type !== "turn_started" || accepted) continue;
        const snapshot = await this.store.settle({
          agentId,
          messageId: item.id,
          attemptId,
          outcome: { status: "accepted", turnId: event.turnId ?? null },
        });
        accepted = true;
        this.port.changed(snapshot);
      }
    } catch (error) {
      if (accepted) {
        this.port.failed(error, agentId);
        return false;
      }
      this.port.changed(
        await this.store.settle({
          agentId,
          messageId: item.id,
          attemptId,
          outcome: unacceptedOutcome(error),
        }),
      );
      return false;
    }
    if (accepted && turnFailure !== null) {
      return this.handleAcceptedTurnFailure(agentId, item.id, attemptId, turnFailure, hadToolCall);
    }
    if (!accepted) {
      this.port.changed(
        await this.store.settle({
          agentId,
          messageId: item.id,
          attemptId,
          outcome: {
            status: "uncertain",
            reason: "The provider stream ended without confirming acceptance.",
          },
        }),
      );
    }
    return accepted;
  }

  private async handleAcceptedTurnFailure(
    agentId: string,
    messageId: string,
    attemptId: string,
    turnFailure: { error: string; code?: string; unproductive: boolean },
    hadToolCall: boolean,
  ): Promise<boolean> {
    if (turnFailure.code === "quota_exhausted" && turnFailure.unproductive && !hadToolCall) {
      // An unproductive quota rejection never reached model work; return it cleanly to the queue.
      const requeued = await this.store.requeueQuotaRejected({ agentId, messageId, attemptId });
      if (requeued) {
        this.port.changed(requeued);
        return false;
      }
      await this.reportFailure(new Error(turnFailure.error), agentId);
      return false;
    }
    if (turnFailure.code === "quota_exhausted") {
      // Productive work ran before hitting quota: keep accepted, and let the quota hold pause remaining items.
      return false;
    }
    // Acceptance records delivery, not successful work. Keep dependent messages queued
    // until the agent can accept work again; never replay an already accepted prompt.
    await this.reportFailure(new Error(turnFailure.error), agentId);
    return false;
  }
}
