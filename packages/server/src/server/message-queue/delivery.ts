import type { QueueItem, QueueSnapshot } from "@getpaseo/protocol/message-queue";
import type { AgentStreamEvent, AgentPromptInput } from "../agent/agent-sdk-types.js";
import {
  MessageQueueStore,
  QueueStoreError,
  activeEditHold,
  type QueueSettlementOutcome,
} from "./store.js";
import { UNCONFIRMED_DELIVERY_BOUND_MS } from "./evidence.js";
import { isAutomaticQueueItem } from "./automatic-items.js";
import { answeredQuestionId } from "../agent/questions/model.js";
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
  /**
   * Whether an ordinary queued item is obsolete and must be dropped without starting a turn
   * (for example, a graph reminder waiting on a manually stopped thread). Checked before claiming
   * and again before starting a turn.
   */
  shouldDrop?(agentId: string, item: QueueItem): Promise<boolean>;
  prepare(
    agentId: string,
    item: QueueItem,
    canStart: () => boolean,
    canHoldGoal?: () => boolean,
    options?: QueueTurnOptions,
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
    options?: QueueTurnOptions,
  ): AsyncGenerator<AgentStreamEvent> | null | Promise<AsyncGenerator<AgentStreamEvent> | null>;
  /**
   * Cheap check, before any claim: a turn is running, and its provider both takes input mid-turn
   * and reports whether the model started each message.
   */
  canJoin?(agentId: string): boolean;
  /**
   * Hand the item to the turn that is already running, never ending or replacing that turn.
   * Null means the provider was not given the message; a throw means it may have been. A result
   * is a hand-over only: `steerSettled` on the worker says what became of the message.
   * `canStart` is checked again right before the provider is asked.
   */
  join?(
    agentId: string,
    item: QueueItem,
    prompt: AgentPromptInput,
    clientMessageId: string,
    canStart: () => boolean,
  ): Promise<{ turnId: string } | null>;
  /** Whether a turn is running or starting on this thread. */
  turnRunning?(agentId: string): boolean;
  /** A restart ended the switch this thread had asked for; it stays on its account. */
  switchDropped?(agentId: string): void;
  /** Captures an opaque per-turn token synchronously at `turn_started` before settlement writes. */
  captureAcceptanceToken?(agentId: string, turnId?: string): unknown;
  /** A delivery stream finished for `messageId`; `requeued` is true when returned on quota limit. */
  onAttemptEnded?(agentId: string, messageId: string, requeued: boolean): void;
  changed(snapshot: QueueSnapshot): void;
  failed(error: unknown, agentId: string): void;
}

export interface QueueTurnOptions {
  strictTurnMatch?: boolean;
  /**
   * The queue holds something the owner wrote. Queue order holds, so the owner's words take
   * everything ahead of them along: a connection's floor then holds none of the queue.
   */
  ownerWordsQueued?: boolean;
}

/** Whether anything waiting in the queue is the owner's own words. */
function ownerWordsQueued(snapshot: QueueSnapshot): boolean {
  return snapshot.items.some((item) => !isAutomaticQueueItem(item));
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

/**
 * How long a thread may sit with no turn running before a handed-over message with no report
 * is treated as unconfirmed. Claude opens its next turn with a message it had not read when the
 * previous one ended, and reports it then; this covers the gap between the two.
 */
export const JOIN_REPORT_GRACE_MS = 5_000;

/** The least time between two history reads for one unconfirmed attempt while a turn runs. */
export const HISTORY_CHECK_INTERVAL_MS = 30_000;

/** A queued message handed to a running turn and not yet reported on by the provider. */
interface JoinClaim {
  messageId: string;
  attemptId: string;
  clientMessageId: string;
  turnId: string | null;
  /** The hand-over call has returned, or failed after the provider was asked. */
  handed?: boolean;
  /** A report that arrived before the hand-over call returned. */
  early?: "started" | "withdrawn";
  idleSince?: number;
  /** Marked uncertain; kept only so a late report can still settle the attempt. */
  lapsed?: boolean;
  /** The turn could take messages again while this hand-over was being refused: try once more. */
  again?: boolean;
}

export class QueueDeliveryWorker {
  private readonly running = new Map<string, Promise<void>>();
  private readonly requested = new Set<string>();
  private readonly halted = new Set<string>();
  private readonly immediate = new Map<string, Promise<void>>();
  private readonly joined = new Map<string, JoinClaim>();
  private readonly historyChecks = new Map<string, { attemptId: string; at: number }>();
  private closed = false;
  private readonly suspensions = new Map<string, number>();
  private readonly admissionVersions = new Map<string, number>();
  private readonly stopVersions = new Map<string, number>();
  private readonly holdWakes = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly delivering = new Map<string, number>();
  private readonly pendingAcceptanceTokens = new Map<string, unknown>();

  /** True while a delivery stream is actively consuming events for `(agentId, messageId)`. */
  isDelivering(agentId: string, messageId: string): boolean {
    return (this.delivering.get(`${agentId}:${messageId}`) ?? 0) > 0;
  }

  /** Consumes the acceptance token captured at `turn_started` for `(agentId, messageId)`. */
  takeAcceptanceToken(agentId: string, messageId: string): unknown {
    const key = `${agentId}:${messageId}`;
    const token = this.pendingAcceptanceTokens.get(key);
    this.pendingAcceptanceTokens.delete(key);
    return token;
  }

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

  /** Whether a Stop, or a change that suspends delivery, is under way but may not be saved yet. */
  isHeldBack(agentId: string): boolean {
    return this.closed || this.halted.has(agentId) || this.suspensions.has(agentId);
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
      await this.deliver(agentId, item, canStart, { paused: snapshot.paused });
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
   * Hand the item at the front of the queue to the turn that is already running. A refusal
   * leaves it queued, so it is delivered at the next turn as before. Resolves true once the
   * provider holds it: the item then stays claimed, and counts as delivered only when the
   * provider reports the model started it (`steerSettled`).
   */
  joinRunningTurn(agentId: string, messageId: string): Promise<boolean> {
    const { join } = this.port;
    const canStart = this.admissionGuard(agentId);
    if (!join || !canStart() || !this.port.canJoin?.(agentId)) return Promise.resolve(false);
    if (this.immediate.has(agentId)) return Promise.resolve(false);
    // One hand-over at a time.
    if (this.joined.has(agentId)) return this.retireLapsedJoin(agentId).then(() => false);
    const claim: JoinClaim = { messageId, attemptId: "", clientMessageId: messageId, turnId: null };
    this.joined.set(agentId, claim);
    return this.handToRunningTurn(agentId, claim, canStart)
      .catch(async (error: unknown) => {
        this.forgetJoin(agentId, claim);
        await this.reportFailure(error, agentId);
        return false;
      })
      .finally(() => {
        if (claim.again && this.joined.get(agentId) !== claim) void this.joinWaitingAnswer(agentId);
        void this.wake(agentId);
      });
  }

  /**
   * Tries again for an answer that could not join the running turn when it was queued: the
   * provider was compacting, or an earlier answer was still being handed over. Only an answer at
   * the front of the queue qualifies, and every refusal of a first hand-over still applies.
   */
  async joinWaitingAnswer(agentId: string): Promise<void> {
    const claim = this.joined.get(agentId);
    if (claim && !claim.lapsed) {
      if (!claim.handed) claim.again = true;
      return;
    }
    try {
      const head = (await this.store.read(agentId)).items[0];
      if (head?.delivery.status !== "queued" || !answeredQuestionId(head.id)) return;
      await this.joinRunningTurn(agentId, head.id);
    } catch (error) {
      await this.reportFailure(error, agentId);
    }
  }

  /** Drops a lapsed claim once its attempt was settled some other way, so later answers can join. */
  private async retireLapsedJoin(agentId: string): Promise<void> {
    const claim = this.joined.get(agentId);
    if (!claim?.lapsed) return;
    const { items } = await this.store.read(agentId);
    const open = items.some(
      (item) =>
        item.id === claim.messageId &&
        item.delivery.status === "uncertain" &&
        item.delivery.attemptId === claim.attemptId,
    );
    if (!open) this.forgetJoin(agentId, claim);
  }

  private forgetJoin(agentId: string, claim: JoinClaim): void {
    if (this.joined.get(agentId) === claim) this.joined.delete(agentId);
  }

  private async handToRunningTurn(
    agentId: string,
    claim: JoinClaim,
    canStart: () => boolean,
  ): Promise<boolean> {
    const item = await this.store.claimForRunningTurn(agentId, claim.messageId);
    if (!item || item.delivery.status !== "dispatching") {
      this.forgetJoin(agentId, claim);
      return false;
    }
    claim.attemptId = item.delivery.attemptId;
    this.port.changed(await this.store.read(agentId));
    const release = async () => {
      this.forgetJoin(agentId, claim);
      this.port.changed(await this.store.release(agentId, item));
      return false;
    };
    let joined: { turnId: string } | null;
    let called = false;
    try {
      const prompt = await this.port.load(item);
      claim.clientMessageId = await this.store.dispatchClientMessageId(agentId, item.id);
      // A pause, restart hold, edit or Stop that began after the claim takes it back.
      if (!canStart() || !(await this.store.canStillDeliver(agentId))) return await release();
      called = true;
      joined = await this.port.join!(agentId, item, prompt, claim.clientMessageId, canStart);
    } catch (error) {
      if (!called) {
        await release();
        throw error;
      }
      if (this.joined.get(agentId) !== claim) return false;
      claim.handed = true;
      // A report that arrived before the failure already says what became of the message.
      // Without one the provider may hold it, and the history check at the front settles which.
      if (claim.early) await this.applySettlement(agentId, claim, claim.early);
      else await this.lapseJoin(agentId, claim, error);
      return false;
    }
    if (!joined) return release();
    claim.turnId = joined.turnId;
    claim.handed = true;
    // The provider can report before the hand-over call returns.
    if (claim.early) await this.applySettlement(agentId, claim, claim.early);
    return true;
  }

  /**
   * The provider's report on a message handed to a running turn. `started` is delivery;
   * `withdrawn` puts the message back where it was, still queued. Anything else is ignored: a
   * report for a claim this Host no longer holds changes nothing.
   */
  steerSettled(
    agentId: string,
    clientMessageId: string,
    outcome: "started" | "withdrawn",
  ): Promise<void> {
    const claim = this.joined.get(agentId);
    if (!claim || claim.clientMessageId !== clientMessageId) return Promise.resolve();
    if (!claim.handed) {
      claim.early = outcome;
      return Promise.resolve();
    }
    return this.applySettlement(agentId, claim, outcome).catch((error: unknown) =>
      this.reportFailure(error, agentId),
    );
  }

  private async applySettlement(
    agentId: string,
    claim: JoinClaim,
    outcome: "started" | "withdrawn",
  ): Promise<void> {
    this.forgetJoin(agentId, claim);
    const attempt = { agentId, messageId: claim.messageId, attemptId: claim.attemptId };
    if (outcome === "withdrawn") {
      // Taken back on Stop or close: not for this turn any more.
      claim.again = false;
      const snapshot = await this.store.requeueWithdrawn(attempt);
      if (snapshot) this.port.changed(snapshot);
      void this.wake(agentId);
      return;
    }
    try {
      this.port.changed(
        await this.store.settle({
          ...attempt,
          outcome: { status: "accepted", turnId: claim.turnId },
        }),
      );
    } catch (error) {
      // The history check or the owner settled this attempt first.
      if (!(error instanceof QueueStoreError && error.code === "delivery_conflict")) throw error;
    }
    // The turn is taking messages, so the next answer need not wait for it to end.
    void this.joinWaitingAnswer(agentId);
  }

  /** A hand-over with no report left to wait for: the existing uncertain check takes over. */
  private async lapseJoin(agentId: string, claim: JoinClaim, cause?: unknown): Promise<void> {
    // A late report still settles the attempt, so the claim is kept until it is replaced.
    claim.lapsed = true;
    claim.handed = true;
    const reason =
      cause instanceof Error
        ? cause.message
        : "The turn ended before the provider confirmed it read this message.";
    try {
      this.port.changed(
        await this.store.settle({
          agentId,
          messageId: claim.messageId,
          attemptId: claim.attemptId,
          outcome: cause === undefined ? { status: "uncertain", reason } : unacceptedOutcome(cause),
        }),
      );
    } catch (error) {
      if (!(error instanceof QueueStoreError && error.code === "delivery_conflict")) throw error;
    }
  }

  /**
   * A claimed hand-over waits for the provider's report for as long as its turn runs. Once no
   * turn is running and none has started for a short while, no report is coming (the session
   * ended, or the provider never sent one), and the attempt becomes uncertain.
   */
  private async watchJoin(agentId: string, claim: JoinClaim): Promise<void> {
    if (!claim.handed || claim.lapsed) return;
    if (this.port.turnRunning?.(agentId) !== false) {
      delete claim.idleSince;
      return;
    }
    claim.idleSince ??= this.now();
    const remaining = claim.idleSince + JOIN_REPORT_GRACE_MS - this.now();
    if (remaining > 0) {
      this.wakeLater(agentId, remaining);
      return;
    }
    await this.lapseJoin(agentId, claim);
    void this.wake(agentId);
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
    this.wakeLater(agentId, Date.parse(expiresAt) - this.now());
  }

  private wakeLater(agentId: string, afterMs: number): void {
    clearTimeout(this.holdWakes.get(agentId));
    const delay = Math.max(0, afterMs) + 10;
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

  /** Whether the head is a message handed to a running turn that still awaits its report. */
  private async waitsOnJoin(agentId: string, head: QueueItem | undefined): Promise<boolean> {
    const joined = this.joined.get(agentId);
    if (!joined || head?.id !== joined.messageId || head.delivery.status !== "dispatching")
      return false;
    await this.watchJoin(agentId, joined);
    return true;
  }

  /** Checks an unconfirmed head against the thread's history. True when that settled it. */
  private async reconcileUncertainHead(
    agentId: string,
    attempt: { attemptId: string; startedAt: string },
  ): Promise<boolean> {
    // Reading a long transcript is costly, and a busy thread wakes this queue often. Nothing can
    // be delivered while its turn runs, so only then is a recent read good enough.
    const checked = this.historyChecks.get(agentId);
    const wait =
      checked?.attemptId === attempt.attemptId && this.port.turnRunning?.(agentId) === true
        ? checked.at + HISTORY_CHECK_INTERVAL_MS - this.now()
        : 0;
    if (wait > 0) {
      this.wakeLater(agentId, wait);
      return false;
    }
    this.historyChecks.set(agentId, { attemptId: attempt.attemptId, at: this.now() });
    const history = await this.port.history?.(agentId);
    const reconciled =
      history &&
      (await this.store.reconcileHistory(agentId, history, {
        unconfirmedBefore: this.now() - UNCONFIRMED_DELIVERY_BOUND_MS,
      }));
    if (!reconciled || !reconciled.changed) {
      // Nothing else wakes an idle thread: come back when the owner must decide.
      const decideAt = Date.parse(attempt.startedAt) + UNCONFIRMED_DELIVERY_BOUND_MS;
      if (decideAt > this.now()) this.wakeLater(agentId, decideAt - this.now() + 1_000);
      return false;
    }
    this.historyChecks.delete(agentId);
    this.port.changed(reconciled.snapshot);
    return true;
  }

  private async dropIfObsolete(
    agentId: string,
    item: QueueItem,
  ): Promise<"keep" | "dropped" | "changed"> {
    if (item.sendNow || !(await this.port.shouldDrop?.(agentId, item))) return "keep";
    const dropped = await this.store.drop(agentId, item);
    if (!dropped) return "changed";
    this.port.changed(dropped);
    return "dropped";
  }

  private async claimAndDeliver(
    agentId: string,
    snapshot: QueueSnapshot,
    head: QueueItem,
  ): Promise<boolean> {
    const canStart = this.admissionGuard(agentId);
    const turn = { paused: snapshot.paused, ownerWordsQueued: ownerWordsQueued(snapshot) };
    if (
      !head.sendNow &&
      !(await this.port.prepare(agentId, head, canStart, this.goalGuard(agentId), {
        ownerWordsQueued: turn.ownerWordsQueued,
      }))
    )
      return false;
    await this.clearFailure(agentId);
    const item = await this.store.claim(agentId);
    if (!item || item.delivery.status !== "dispatching") return false;
    this.port.changed(await this.store.read(agentId));
    if (!canStart()) {
      this.port.changed(await this.store.release(agentId, item));
      return false;
    }
    return this.deliver(agentId, item, canStart, turn);
  }

  private async drain(agentId: string): Promise<void> {
    while (!this.unavailable(agentId)) {
      const snapshot = await this.store.read(agentId);
      if (deliveryHeld(snapshot)) return;
      const head = snapshot.items[0];
      if (head?.delivery.status === "uncertain" && this.port.history) {
        if (await this.reconcileUncertainHead(agentId, head.delivery)) continue;
        return;
      }
      if (await this.waitsOnJoin(agentId, head)) return;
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
      const obsolete = await this.dropIfObsolete(agentId, head);
      if (obsolete === "dropped") continue;
      if (obsolete === "changed") return;
      // Queue order holds: everything behind an item open for editing waits for its hold.
      const hold = activeEditHold(head, this.now());
      if (hold) {
        this.wakeAfterHold(agentId, hold.expiresAt);
        return;
      }
      if (!(await this.claimAndDeliver(agentId, snapshot, head))) return;
    }
  }

  private async deliver(
    agentId: string,
    item: QueueItem,
    canStart: () => boolean,
    turn: { paused: boolean; ownerWordsQueued?: boolean } = { paused: false },
  ): Promise<boolean> {
    if (item.delivery.status !== "dispatching")
      throw new Error("Delivery requires a persisted claim");
    const attemptId = item.delivery.attemptId;
    const stream = await this.admitAndStartTurn(agentId, item, attemptId, canStart, turn);
    if (!stream) return false;
    return this.consumeDeliveryStream(agentId, item, attemptId, stream);
  }

  private async admitAndStartTurn(
    agentId: string,
    item: QueueItem,
    attemptId: string,
    canStart: () => boolean,
    turn: { paused: boolean; ownerWordsQueued?: boolean } = { paused: false },
  ): Promise<AsyncGenerator<AgentStreamEvent> | null> {
    let stream: AsyncGenerator<AgentStreamEvent> | null;
    try {
      if (!canStart()) {
        this.port.changed(await this.store.release(agentId, item));
        return null;
      }
      const sendNowOptions: QueueTurnOptions = {
        strictTurnMatch: turn.paused,
        ...(turn.ownerWordsQueued ? { ownerWordsQueued: true } : {}),
      };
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
      const obsolete = await this.dropIfObsolete(agentId, item);
      if (obsolete !== "keep") {
        if (obsolete === "dropped") this.requested.add(agentId);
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
    const key = `${agentId}:${item.id}`;
    this.delivering.set(key, (this.delivering.get(key) ?? 0) + 1);
    let accepted = false;
    let hadToolCall = false;
    let requeued = false;
    let turnFailure: { error: string; code?: string; unproductive: boolean } | null = null;
    try {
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
          const acceptanceToken = this.port.captureAcceptanceToken?.(agentId, event.turnId);
          if (acceptanceToken !== undefined) {
            this.pendingAcceptanceTokens.set(key, acceptanceToken);
          }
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
        const result = await this.handleAcceptedTurnFailure(
          agentId,
          item.id,
          attemptId,
          turnFailure,
          hadToolCall,
        );
        requeued = result.requeued;
        return false;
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
    } finally {
      this.pendingAcceptanceTokens.delete(key);
      const remaining = (this.delivering.get(key) ?? 1) - 1;
      if (remaining > 0) this.delivering.set(key, remaining);
      else this.delivering.delete(key);
      this.port.onAttemptEnded?.(agentId, item.id, requeued);
    }
  }

  private async handleAcceptedTurnFailure(
    agentId: string,
    messageId: string,
    attemptId: string,
    turnFailure: { error: string; code?: string; unproductive: boolean },
    hadToolCall: boolean,
  ): Promise<{ requeued: boolean }> {
    if (turnFailure.code === "quota_exhausted" && turnFailure.unproductive && !hadToolCall) {
      // An unproductive quota rejection never reached model work; return it cleanly to the queue.
      const requeued = await this.store.requeueQuotaRejected({ agentId, messageId, attemptId });
      if (requeued) {
        this.port.changed(requeued);
        return { requeued: true };
      }
      await this.reportFailure(new Error(turnFailure.error), agentId);
      return { requeued: false };
    }
    if (turnFailure.code === "quota_exhausted") {
      // Productive work ran before hitting quota: keep accepted, and let the quota hold pause remaining items.
      return { requeued: false };
    }
    // Acceptance records delivery, not successful work. Keep dependent messages queued
    // until the agent can accept work again; never replay an already accepted prompt.
    await this.reportFailure(new Error(turnFailure.error), agentId);
    return { requeued: false };
  }
}
