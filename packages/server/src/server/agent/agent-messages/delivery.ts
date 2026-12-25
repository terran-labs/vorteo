import type { PromptDispatchDisposition } from "../agent-prompt.js";
import { randomUUID } from "node:crypto";
import type { AgentPromptInput, AgentPromptContentBlock } from "../agent-sdk-types.js";
import {
  prepareAgentMessage,
  type AgentPromptSource,
  type OwnerCommandDeliveryOutcome,
} from "./envelope.js";

interface Message {
  recipientId: string;
  messageId?: string;
  source: AgentPromptSource;
  prompt: AgentPromptInput;
  sessionMode?: string;
  unarchive?: boolean;
  clearPendingPermissions?: boolean;
  activeTurnBehavior?: "steer" | "interrupt";
  beforeDispatch?: () => void;
  /** A turn took the message. One saved in the recipient's queue reports this when it goes out. */
  onDispatch?: (disposition: PromptDispatchDisposition) => void;
  /** See `StartAgentRunOptions.onSteerTaken`. */
  onSteerTaken?: () => void;
  /** The message was saved in the recipient's queue and removed there before it was sent. */
  onRemovedUnsent?: () => void;
  onOwnerCommandSettled?: (outcome: OwnerCommandDeliveryOutcome) => void;
  /**
   * The sender sends this message again after a daemon restart, as finish subscriptions do. A
   * copy not yet dispatched is refused at shutdown, so the recipient neither gets it twice nor has
   * its turn replaced while the daemon stops.
   */
  replayedAfterRestart?: boolean;
}
interface Receipt {
  status: "queued";
  messageId: string;
  /** Settles once the message cannot be lost: a turn took it, or the recipient's queue saved it. */
  dispatched: Promise<PromptDispatchDisposition>;
}
interface Admitted extends Message {
  receipt: Receipt;
  resolve(disposition: PromptDispatchDisposition): void;
  reject(error: unknown): void;
  /** The recipient's queue saved it: settles the receipt, while completion waits follow `turn`. */
  saved(turn: Promise<void>): void;
  /** Admission order, so deferred messages rejoin later ones without reordering. */
  sequence: number;
  /** When delivery was first deferred. */
  deferredSince?: number;
  /** Set once this message has waited for one owner message at a turn boundary. */
  yieldedToOwner?: boolean;
  /** Its batch window closed, so the lane worker may deliver it. */
  ready?: boolean;
}
/**
 * A deferred batch rechecks on this interval even without a turn-boundary wake, which lets it
 * steer into a turn that has started waiting on background tools.
 */
export const AGENT_MESSAGE_DEFER_RETRY_MS = 30_000;
/** What a sender is told when its message still could not go as the daemon stopped. */
const UNDELIVERED_AT_SHUTDOWN =
  "Not delivered: the recipient could not take this message before the daemon stopped.";
/** A batch that yielded to the owner queue retries soon, in case that queue cannot start. */
export const AGENT_MESSAGE_OWNER_YIELD_RETRY_MS = 5_000;
/**
 * "deferred": the running turn could not take the batch and was left alone. "yield_to_owner":
 * the recipient is at a turn boundary with owner messages waiting, which go first.
 * Neither reached the provider, so the batch is redelivered later. `savedInQueue`: the batch is
 * saved in the recipient's message queue, which survives a restart and starts its turn when it
 * may. The promise tells when that turn takes it (true) or that it was removed unsent (false).
 */
export type AgentMessageDispatchResult =
  | PromptDispatchDisposition
  | "deferred"
  | "yield_to_owner"
  | { savedInQueue: Promise<boolean> };
interface DispatchRequest {
  recipientId: string;
  messageIds: readonly string[];
  /** The batch's finished owner commands: their source is set only by the daemon's own service. */
  ownerCommandIds: readonly string[];
  prompt: AgentPromptInput;
  activeTurnBehavior: "steer" | "interrupt";
  sessionMode?: string;
  clearPendingPermissions: boolean;
  unarchive: boolean;
  /** True when the batch includes at least one agent-to-agent prompt (not only notifications or owner commands). */
  hasAgentMessages: boolean;
  /** Leave a running turn alone when it cannot take the batch; see AgentMessageDispatchResult. */
  deferWhenBusy: boolean;
  /**
   * May yield once to queued owner messages at an idle turn boundary. Every non-interrupt batch
   * may, including one that sets a mode: owner priority does not depend on deferral.
   */
  yieldToOwner: boolean;
  /** The batch already waited for one owner message, so it goes next (fair interleaving). */
  yieldedToOwner: boolean;
  /**
   * Delivery is closing and nothing retries afterwards: send the batch or throw. A batch that
   * comes back as still waiting is refused to its sender.
   */
  lastAttempt: boolean;
  onDispatch(disposition: PromptDispatchDisposition): void;
  /** Absent when no message of the batch asks for it. */
  onSteerTaken?: () => void;
  onOwnerCommandSettled(id: string, outcome: OwnerCommandDeliveryOutcome): void;
}
interface Dependencies {
  dispatch(request: DispatchRequest): Promise<AgentMessageDispatchResult>;
  onError(error: unknown, request: DispatchRequest): void;
  /**
   * Throws when the recipient would certainly refuse an agent message now, such as a quota
   * pause, so the sender gets the refusal instead of a queued receipt.
   */
  admit?(recipientId: string, source: AgentPromptSource): void;
  /**
   * Errors that mean the recipient refused the message at admission, such as a quota latch.
   * Only these are reported back to the sender; other failures keep their existing handling.
   */
  isRefusal?(error: unknown): boolean;
  /** Return a cancellation function. Production uses the daemon's event loop. */
  schedule?: (delayMs: number, callback: () => void) => () => void;
  now?: () => number;
}
export interface AgentMessageDelivery {
  enqueue(message: Message): Receipt;
  /** Queued messages and provider dispatches still owned by this recipient. */
  hasPending(recipientId: string): boolean;
  /**
   * Stop admission, flush pending messages, and await provider dispatch acknowledgments. A message
   * saved in a queue is not waited for: the queue sends it after the restart.
   */
  close(): Promise<void>;
  /** Existing completion waits include agent messages admitted before the wait. */
  waitForDispatch(recipientId: string, signal: AbortSignal): Promise<void>;
  /** The recipient reached a turn boundary or changed state: retry its deferred messages now. */
  retry(recipientId: string): void;
  /**
   * Refuse every replayable message not yet dispatched, before its sender stops, so the sender
   * can store it for delivery after restart. Shutdown calls this ahead of finish subscriptions.
   */
  refuseReplayable(reason: Error): void;
}

/**
 * Saved is not started: the sender's receipt settles now, because nobody should send the text
 * again, but its finish watch and anyone waiting on the recipient follow the queue, or they would
 * report the recipient's previous turn as this message's result.
 */
function followSavedBatch(
  request: Pick<DispatchRequest, "onDispatch">,
  messages: readonly Admitted[],
  savedInQueue: Promise<boolean>,
): "delivered" {
  const turn = savedInQueue.then((started) => {
    if (started) {
      request.onDispatch("turn_started");
      return;
    }
    for (const message of messages) message.onRemovedUnsent?.();
    throw new Error("The message was removed from the recipient's queue before it was sent.");
  });
  void turn.catch(() => undefined);
  for (const message of messages) message.saved(turn);
  return "delivered";
}

/** Tells each message that asks for it. Absent when none does. */
function steerTakenBy(messages: readonly Message[]): Pick<DispatchRequest, "onSteerTaken"> {
  if (!messages.some((message) => message.onSteerTaken)) return {};
  return {
    onSteerTaken: () => {
      for (const message of messages) message.onSteerTaken?.();
    },
  };
}

/** Recipient-owned agent delivery. Human prompts never enter this module. */
export function createAgentMessageDelivery(dependencies: Dependencies): AgentMessageDelivery {
  const schedule =
    dependencies.schedule ??
    ((delayMs, callback) => {
      const timer = setTimeout(callback, delayMs);
      return () => clearTimeout(timer);
    });
  const now = dependencies.now ?? Date.now;
  /**
   * One lane per recipient holds every undelivered message in admission order, and at most one
   * worker delivers from its head. Ordering is structural: a later message can only go first when
   * it is an explicit interrupt, which the sender asked to replace the running turn.
   */
  interface Lane {
    messages: Admitted[];
    cancel(): void;
    worker?: Promise<void>;
    /** A flush arrived while the worker ran; run again when it finishes. */
    rerun: boolean;
    /** A turn-boundary wake arrived during a dispatch attempt; a deferral retries at once. */
    woken: boolean;
  }
  const lanes = new Map<string, Lane>();
  // Messages no turn has taken yet, so completion waits cover those handed back for redelivery or
  // saved in the recipient's queue.
  const undelivered = new Map<string, Set<Promise<unknown>>>();
  let closed = false;
  let closing: Promise<void> | undefined;
  let sequence = 0;
  let replayRefusal: Error | null = null;

  const isSteer = (message: Admitted) => (message.activeTurnBehavior ?? "steer") === "steer";
  // Already waited for a turn boundary: new traffic never postpones it, and wakes flush it.
  const waited = (message: Admitted) => message.deferredSince !== undefined;

  function lane(recipientId: string): Lane {
    let current = lanes.get(recipientId);
    if (!current) {
      current = { messages: [], cancel: () => {}, rerun: false, woken: false };
      lanes.set(recipientId, current);
    }
    return current;
  }

  function release(recipientId: string, current: Lane): void {
    if (current.messages.length || current.worker) return;
    current.cancel();
    if (lanes.get(recipientId) === current) lanes.delete(recipientId);
  }

  /** Refuse replayable messages; their sender delivers them after restart. */
  function refuseReplayable(messages: Admitted[], reason: Error): Admitted[] {
    const kept: Admitted[] = [];
    for (const message of messages) {
      if (message.replayedAfterRestart) message.reject(reason);
      else kept.push(message);
    }
    return kept;
  }

  /** Remove and return the leading ready messages whose send options agree. */
  function takeGroup(current: Lane, accept: (message: Admitted) => boolean): Admitted[] | null {
    const group: Admitted[] = [];
    let mode: string | undefined;
    for (const message of current.messages) {
      if (!message.ready || !accept(message)) break;
      if (
        group.length &&
        (isSteer(message) !== isSteer(group[0]!) ||
          (mode && message.sessionMode && mode !== message.sessionMode))
      )
        break;
      group.push(message);
      mode ??= message.sessionMode;
    }
    if (!group.length) return null;
    current.messages.splice(0, group.length);
    return group;
  }

  /** Remove and return the earliest ready interrupts that share a mode, wherever they sit. */
  function takeInterrupts(current: Lane): Admitted[] | null {
    const group: Admitted[] = [];
    let mode: string | undefined;
    for (const message of current.messages) {
      if (!message.ready || isSteer(message)) continue;
      if (group.length && mode && message.sessionMode && mode !== message.sessionMode) break;
      group.push(message);
      mode ??= message.sessionMode;
    }
    if (!group.length) return null;
    current.messages = current.messages.filter((message) => !group.includes(message));
    return group;
  }

  /** Return a group to the head of its lane, keeping admission order. */
  function putBack(current: Lane, group: Admitted[]): void {
    // After shutdown began, a replayable message is refused instead, so its sender stores it.
    const kept = replayRefusal ? refuseReplayable(group, replayRefusal) : group;
    current.messages = [...kept, ...current.messages].sort((a, b) => a.sequence - b.sequence);
  }

  function flush(recipientId: string): void {
    const current = lanes.get(recipientId);
    if (!current) return;
    current.cancel();
    current.cancel = () => {};
    for (const message of current.messages) message.ready = true;
    run(recipientId, current);
  }

  function run(recipientId: string, current: Lane): void {
    if (current.worker) {
      current.rerun = true;
      return;
    }
    const worker = deliverLane(recipientId, current).finally(() => {
      current.worker = undefined;
      current.woken = false;
      if (current.rerun) {
        current.rerun = false;
        if (current.messages.some((message) => message.ready)) run(recipientId, current);
      }
      release(recipientId, current);
    });
    current.worker = worker;
    void worker.catch(() => undefined);
  }

  async function deliverLane(recipientId: string, current: Lane): Promise<void> {
    for (;;) {
      const group = takeGroup(current, () => true);
      if (!group) return;
      let outcome: "delivered" | "deferred" | "yield_to_owner";
      try {
        outcome = await dispatchNow(recipientId, group);
      } catch {
        // dispatchNow rejected the receipts and reported the failure.
        continue;
      }
      if (outcome === "delivered") continue;
      putBack(current, group);
      if (current.woken) {
        // The turn ended while this attempt was deciding; try again now.
        current.woken = false;
        continue;
      }
      // Interrupts may overtake waiting steers: their senders asked to replace the turn. Take
      // them from anywhere in the lane, in order, consecutive ones with the same mode together.
      // An interrupt that is itself turned away, as on a signed-out account, means the recipient
      // takes nothing now: it returns to the lane and waits with everything behind it.
      while (isSteer(group[0]!)) {
        const interrupt = takeInterrupts(current);
        if (!interrupt) break;
        try {
          if ((await dispatchNow(recipientId, interrupt)) === "delivered") continue;
        } catch {
          // Reported by dispatchNow.
          continue;
        }
        putBack(current, interrupt);
        break;
      }
      if (!closed && current.messages.length) {
        current.cancel();
        current.cancel = schedule(
          outcome === "yield_to_owner"
            ? AGENT_MESSAGE_OWNER_YIELD_RETRY_MS
            : AGENT_MESSAGE_DEFER_RETRY_MS,
          () => flush(recipientId),
        );
      }
      return;
    }
  }

  async function dispatchNow(
    recipientId: string,
    messages: Admitted[],
  ): Promise<"delivered" | "deferred" | "yield_to_owner"> {
    const startedAt = now();
    const prompts = messages.map(
      (message) =>
        prepareAgentMessage(message.prompt, message.source, message.receipt.messageId).prompt,
    );
    const prompt: AgentPromptInput = prompts.every((entry) => typeof entry === "string")
      ? prompts.join("\n\n")
      : prompts.flatMap((entry): AgentPromptContentBlock[] =>
          typeof entry === "string" ? [{ type: "text", text: entry }] : entry,
        );
    // Once the provider has the prompt, a later failure (such as the run-start wait timing out)
    // must not tell the sender the message was lost.
    let handedOff = false;
    // Read once: an attempt that began before shutdown may still defer and is flushed again.
    const lastAttempt = closed;
    const request: DispatchRequest = {
      recipientId,
      messageIds: messages.map((message) => message.receipt.messageId),
      ownerCommandIds: messages
        .filter((message) => message.source.kind === "owner-command")
        .map((message) => message.receipt.messageId),
      prompt,
      activeTurnBehavior: messages[0]!.activeTurnBehavior ?? "steer",
      sessionMode: messages.find((message) => message.sessionMode)?.sessionMode,
      clearPendingPermissions: messages.some((message) => message.clearPendingPermissions),
      unarchive: messages.some((message) => message.unarchive === true),
      hasAgentMessages: messages.some((message) => message.source.kind === "agent-message"),
      // A steer never replaces a running turn: it waits for the boundary however long the turn
      // runs. A live 15-minute fallback replaced a coordinator's working turn and let a worker
      // message jump ahead of queued owner messages. The owner can still stop a stuck turn.
      // A message that sets the recipient's session mode is a deliberate control action, like an
      // interrupt: it keeps the original switch-then-steer-or-replace path. Deferring it could
      // wait forever on a coordinator that needs it, and a mode checked early can change before
      // the steer lands.
      deferWhenBusy:
        !lastAttempt && isSteer(messages[0]!) && !messages.some((message) => message.sessionMode),
      yieldToOwner: !lastAttempt && isSteer(messages[0]!),
      yieldedToOwner: messages.some((message) => message.yieldedToOwner),
      lastAttempt,
      onOwnerCommandSettled: (id, outcome) => {
        const message = messages.find(
          (entry) => entry.receipt.messageId === id && entry.source.kind === "owner-command",
        );
        message?.onOwnerCommandSettled?.(outcome);
      },
      onDispatch: (disposition) => {
        handedOff = true;
        for (const message of messages) {
          try {
            message.onDispatch?.(disposition);
          } catch (error) {
            dependencies.onError(error, request);
          }
        }
      },
      ...steerTakenBy(messages),
    };
    try {
      for (const message of messages) message.beforeDispatch?.();
      const disposition = await dependencies.dispatch(request);
      if (disposition === "deferred" || disposition === "yield_to_owner") {
        // Putting the batch back now would make shutdown flush it again without end, and
        // discarding it would leave its receipt unsettled, so the sender is refused instead.
        if (lastAttempt) throw new Error(UNDELIVERED_AT_SHUTDOWN);
        for (const message of messages) {
          message.deferredSince ??= startedAt;
          if (disposition === "yield_to_owner") message.yieldedToOwner = true;
        }
        return disposition;
      }
      if (typeof disposition === "object")
        return followSavedBatch(request, messages, disposition.savedInQueue);
      for (const message of messages) message.resolve(disposition);
      return "delivered";
    } catch (error) {
      for (const message of messages) message.reject(error);
      dependencies.onError(error, request);
      if (!handedOff) reportRefusal(request, messages, error);
      throw error;
    }
  }

  /**
   * A sender already holds a queued receipt, so a refusal before handoff reaches it as an errored
   * notification from the recipient. Notifications are never reported back, so this cannot loop.
   * Only admission refusals are reported; a provider rejection or restart hold keeps its own path.
   */
  function reportRefusal(request: DispatchRequest, messages: Admitted[], error: unknown): void {
    const { recipientId } = request;
    if (closed || !dependencies.isRefusal?.(error)) return;
    const reason = error instanceof Error ? error.message : String(error);
    for (const message of messages) {
      const { source } = message;
      // A remote sender's id does not name a thread on this daemon.
      if (source.kind !== "agent-message" || source.serverId) continue;
      try {
        api.enqueue({
          recipientId: source.agentId,
          prompt: `Your message ${message.receipt.messageId} was not delivered. ${reason}`,
          source: { kind: "agent-notification", agentId: recipientId, event: "errored" },
          activeTurnBehavior: "steer",
          unarchive: false,
        });
      } catch (reportError) {
        dependencies.onError(reportError, request);
      }
    }
  }

  const api: AgentMessageDelivery = {
    hasPending: (recipientId) => {
      const current = lanes.get(recipientId);
      return !!current && (current.messages.length > 0 || !!current.worker);
    },
    enqueue(message) {
      if (replayRefusal && message.replayedAfterRestart) throw replayRefusal;
      if (closed) throw new Error("Agent message delivery is closed");
      if (message.source.kind === "agent-message")
        dependencies.admit?.(message.recipientId, message.source);
      let resolve!: Admitted["resolve"];
      let reject!: Admitted["reject"];
      let saved!: Admitted["saved"];
      let taken!: Promise<unknown>;
      const dispatched = new Promise<PromptDispatchDisposition>((accepted, failed) => {
        taken = new Promise<unknown>((take, refuse) => {
          resolve = (disposition) => {
            accepted(disposition);
            take(disposition);
          };
          reject = (error) => {
            failed(error);
            refuse(error);
          };
          saved = (turn) => {
            accepted("turn_started");
            take(turn);
          };
        });
      });
      void dispatched.catch(() => undefined);
      const waiting = undelivered.get(message.recipientId) ?? new Set();
      waiting.add(taken);
      undelivered.set(message.recipientId, waiting);
      void taken
        .catch(() => undefined)
        .finally(() => {
          waiting.delete(taken);
          if (!waiting.size && undelivered.get(message.recipientId) === waiting)
            undelivered.delete(message.recipientId);
        });
      sequence += 1;
      const receipt: Receipt = {
        status: "queued",
        // A sender's empty identifier would make its envelope unreadable, and with it every
        // message that shares the batch.
        messageId: message.messageId || randomUUID(),
        dispatched,
      };
      const admitted: Admitted = { ...message, receipt, resolve, reject, saved, sequence };
      const current = lane(message.recipientId);
      current.messages.push(admitted);
      // Steady child traffic must not postpone a message already waiting for a turn boundary:
      // a steer joins without resetting that retry. Otherwise batch after two quiet seconds.
      if (isSteer(admitted) && current.messages.some(waited)) return receipt;
      current.cancel();
      current.cancel = schedule(2000, () => flush(message.recipientId));
      return receipt;
    },
    refuseReplayable(reason) {
      replayRefusal = reason;
      for (const [recipientId, current] of lanes) {
        current.messages = refuseReplayable(current.messages, reason);
        release(recipientId, current);
      }
    },
    retry(recipientId) {
      const current = lanes.get(recipientId);
      if (!current) return;
      if (current.worker) current.woken = true;
      if (current.messages.some(waited)) flush(recipientId);
    },
    async waitForDispatch(recipientId, signal) {
      signal.throwIfAborted();
      // Every message admitted before the wait, including batches deferred, handed back or saved.
      const admitted = [...(undelivered.get(recipientId) ?? [])];
      let aborted!: () => void;
      const cancellation = new Promise<never>((_resolve, reject) => {
        aborted = () => reject(new DOMException("Wait aborted", "AbortError"));
        signal.addEventListener("abort", aborted, { once: true });
      });
      try {
        await Promise.race([
          // Only receipts admitted before the wait: later traffic must not extend it.
          Promise.all(admitted),
          cancellation,
        ]);
      } finally {
        signal.removeEventListener("abort", aborted);
      }
    },
    close() {
      if (closing) return closing;
      closed = true;
      replayRefusal ??= new Error(
        "Agent message delivery closed; the sender replays it after restart",
      );
      // Each failure is reported and rejects its receipts; shutdown still drains other recipients.
      closing = (async () => {
        for (;;) {
          for (const [recipientId, current] of lanes) {
            current.messages = refuseReplayable(current.messages, replayRefusal!);
            if (current.messages.length) flush(recipientId);
            else release(recipientId, current);
          }
          const workers = [...lanes.values()].flatMap((current) =>
            current.worker ? [current.worker] : [],
          );
          if (!workers.length) return;
          await Promise.allSettled(workers);
        }
      })();
      return closing;
    },
  };
  return api;
}
