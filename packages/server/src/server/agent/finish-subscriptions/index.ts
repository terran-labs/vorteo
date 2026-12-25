import { isRestartHoldError } from "../restart-hold.js";
import { setImmediate as yieldTurn, setTimeout as pause } from "node:timers/promises";
import { HostObservationError } from "../host-operations/index.js";
import { randomUUID } from "node:crypto";
import type { Logger } from "pino";
import type { WaitForFinishResult } from "@getpaseo/client/internal/daemon-client";
import type { FinishObservationResult } from "./internal/observation-buffer.js";
import type { AgentMessageDelivery } from "../agent-messages/index.js";
import type { PromptDispatchDisposition } from "../agent-prompt.js";
import { getParentAddressFromLabels } from "@getpaseo/protocol/agent-labels";
import {
  FINISH_NOTIFICATION_MESSAGE_LIMIT,
  formatFinishNotificationBody,
  finishNotificationEvents,
  type FinishNotificationReason,
} from "./internal/notification.js";
export { createJsonFinishSubscriptionStore } from "./internal/json-store.js";

export interface FinishSubscription {
  id: string;
  callerAgentId: string;
  childAgentId: string;
  serverId?: string;
  /** Creation subscriptions stop reporting after the child is detached. */
  requireParentOwnership?: boolean;
  /** The caller was told the child is not running; later restarts do not repeat it. */
  notRunningNoticeSent?: boolean;
  /**
   * The child's outcome, kept until the caller acknowledges it, so a restart while delivery waits
   * (a quota-paused caller, a restart hold) reports the real result instead of observing anew.
   */
  captured?: FinishObservationResult;
}
export interface FinishSubscriptionStore {
  list(): Promise<FinishSubscription[]>;
  put(subscription: FinishSubscription): Promise<void>;
  remove(id: string): Promise<void>;
}
export interface FinishObservationSession {
  next(): Promise<FinishObservationResult>;
  close(): Promise<void>;
}
export interface FinishObservation {
  open(subscription: FinishSubscription, signal: AbortSignal): Promise<FinishObservationSession>;
}
interface Dependencies extends FinishObservation {
  store: FinishSubscriptionStore;
  messages(): AgentMessageDelivery;
  callerIsActive(agentId: string): Promise<boolean>;
  /**
   * The caller is held by a quota latch. Its notification would be refused, so the captured
   * outcome and durable intent wait, retrying at the ordinary delay, until the latch clears.
   */
  callerIsHeld?(agentId: string): Promise<boolean>;
  /**
   * The caller is a thread on import hold, which refuses workers' reports. True means the report
   * was refused and counted for the owner; it is not sent later.
   */
  refuseReportToHeldCaller?(
    callerAgentId: string,
    worker: { id: string; title: string },
  ): Promise<boolean>;
  serverId: string;
  logger: Logger;
  retryDelayMs?: number;
  /** Resolves when a restart hold ends; a held delivery waits for it instead of retrying. */
  waitForRestartHoldRelease?(signal: AbortSignal): Promise<void>;
  /** A watch on this child started, ended or captured its outcome (#659 approval routing). */
  onWatchesChanged?(childAgentId: string): void;
  /**
   * A report that a child on this Host stopped was delivered into a turn of the thread that
   * started it. `observedAt` is the `updatedAt` of the child's state the report describes, so the
   * receiver can tell a late report about a stop the child has since left. Not called for a
   * permission request, a child on another Host, a caller that is not the child's starter, a
   * report the recipient never took (an archived caller skips it), or one whose delivery failed.
   */
  onStopNoticeTaken?(childAgentId: string, starterAgentId: string, observedAt: string): void;
}
export interface FinishRegistration {
  /** The prompt was accepted. Replaces preceding registrations for this pair. */
  accept(): void;
  /** Rejected dispatch preserves preceding registrations. */
  reject(): Promise<void>;
}
export interface FinishSubscriptions {
  start(): Promise<void>;
  /** Pending notification intent, including registration, recovery and unacknowledged delivery. */
  hasPendingForCaller(agentId: string): boolean;
  hasPendingForChild(agentId: string): boolean;
  /**
   * Whether this caller still holds a live watch on this child, so it will be told when the child
   * needs permission. False while recovering: until then nobody is known to be watching.
   */
  isWatchedBy(callerAgentId: string, childAgentId: string): boolean;
  /** Whether the caller has any watch on the child, one holding an outcome for delivery included. */
  holdsWatch(callerAgentId: string, childAgentId: string): boolean;
  register(
    input: Omit<FinishSubscription, "id">,
    pendingDispatch?: boolean,
  ): Promise<FinishRegistration>;
  /**
   * Ends the watches a parent holds on this local child because it created it, as soon as the
   * child is detached. True when one was removed. An outcome already held for delivery stays:
   * the child reached it while it was still the parent's.
   */
  removeParentOwned(childAgentId: string): Promise<boolean>;
  close(options?: { settleTerminalDeliveries?: boolean }): Promise<void>;
}
interface Watch {
  records: FinishSubscription[];
  controller: AbortController;
  decision: Promise<boolean>;
  decide(accepted: boolean): void;
  pending: boolean;
  /** A final outcome is held for delivery, so the child's runtime is no longer needed. */
  captured?: boolean;
  /** Keep the terminal receipt alive through persistence or acknowledged intent removal. */
  settlingTerminal?: boolean;
  task?: Promise<void>;
}
function key(record: FinishSubscription): string {
  return JSON.stringify([record.callerAgentId, record.childAgentId, record.serverId]);
}

/** Owns durable intent, live observation, supersession, and dispatch acknowledgment. */
export function createFinishSubscriptions(deps: Dependencies): FinishSubscriptions {
  const tasks = new Set<Promise<void>>();
  const watches = new Map<string, Set<Watch>>();
  let closed = false;
  let recovering = true;
  const registering = new Map<string, number>();
  let mutations = Promise.resolve();
  function serialize<T>(action: () => Promise<T>): Promise<T> {
    const result = mutations.then(action);
    mutations = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }
  function attach(records: FinishSubscription[], pending: boolean): Watch {
    let decide!: Watch["decide"];
    const decision = new Promise<boolean>((resolve) => {
      decide = resolve;
    });
    const watch: Watch = { records, controller: new AbortController(), pending, decision, decide };
    const group = watches.get(key(records[0]!)) ?? new Set<Watch>();
    group.add(watch);
    watches.set(key(records[0]!), group);
    deps.onWatchesChanged?.(records[0]!.childAgentId);
    if (!pending) decide(true);
    watch.task = run(watch, group).catch((error) =>
      deps.logger.error({ err: error }, "Finish subscription failed"),
    );
    tasks.add(watch.task);
    void watch.task.then(() => tasks.delete(watch.task!));
    return watch;
  }
  function stop(watch: Watch, group: Set<Watch>): void {
    watch.controller.abort();
    watch.decide(false);
    group.delete(watch);
    if (!group.size && watches.get(key(watch.records[0]!)) === group)
      watches.delete(key(watch.records[0]!));
    deps.onWatchesChanged?.(watch.records[0]!.childAgentId);
  }
  async function remove(watch: Watch): Promise<void> {
    // Only IDs captured by this observer are eligible; newer registrations survive.
    for (const record of watch.records) await deps.store.remove(record.id);
  }
  async function delay(signal: AbortSignal, attempt: number): Promise<void> {
    try {
      await pause(
        Math.min((deps.retryDelayMs ?? 1000) * 2 ** Math.min(attempt, 3), 5000),
        undefined,
        { signal },
      );
    } catch (error) {
      if (!signal.aborted) throw error;
    }
  }
  async function abortable<T>(operation: Promise<T>, signal: AbortSignal): Promise<T> {
    let abort!: () => void;
    const cancellation = new Promise<never>((_resolve, reject) => {
      abort = () => reject(signal.reason);
      if (signal.aborted) abort();
      else signal.addEventListener("abort", abort, { once: true });
    });
    try {
      return await Promise.race([operation, cancellation]);
    } finally {
      signal.removeEventListener("abort", abort);
    }
  }
  async function decisions(group: Set<Watch>): Promise<void> {
    // New candidates may arrive while an older dispatch decision is pending.
    while (true) {
      if (closed) return;
      const pending = [...group].filter((watch) => watch.pending);
      if (!pending.length) return;
      await Promise.all(pending.map((watch) => watch.decision));
    }
  }
  async function suppressed(
    record: FinishSubscription,
    result?: WaitForFinishResult,
  ): Promise<boolean> {
    if (!(await deps.callerIsActive(record.callerAgentId))) return true;
    if (!record.requireParentOwnership || !result?.final) return false;
    const parent = getParentAddressFromLabels(
      result.final.labels,
      record.serverId ?? deps.serverId,
    );
    return parent?.agentId !== record.callerAgentId || parent.serverId !== deps.serverId;
  }
  function reasonFor(result: FinishObservationResult): FinishNotificationReason {
    if (result.reason === "host unreachable" || result.reason === "host removed")
      return result.reason;
    if (!result.final) return "is unavailable";
    if (result.final.status === "closed") return "was closed";
    if (result.status === "error") return "errored";
    if (result.status === "permission") return "needs permission";
    return result.reason ?? "finished";
  }
  /**
   * A caller on import hold refuses a worker's report for good: it is counted for the owner, and
   * a terminal report ends its subscription instead of being offered again.
   */
  async function deliverUnlessRefused(
    watch: Watch,
    record: FinishSubscription,
    result: FinishObservationResult,
    permissions: Set<string>,
    signal: AbortSignal,
  ): Promise<boolean> {
    const worker = { id: record.childAgentId, title: result.final?.title ?? "" };
    if (await deps.refuseReportToHeldCaller?.(record.callerAgentId, worker)) {
      return !isCheckpoint(reasonFor(result));
    }
    return deliver(watch, record, result, permissions, signal);
  }
  async function deliver(
    watch: Watch,
    record: FinishSubscription,
    result: FinishObservationResult,
    permissions: Set<string>,
    signal: AbortSignal,
  ): Promise<boolean> {
    const reason = reasonFor(result);
    if (!(await admitDelivery(watch, record, reason, result))) return false;
    const requests = result.final?.pendingPermissions ?? [];
    for (const id of permissions)
      if (!requests.some((request) => request.id === id)) permissions.delete(id);
    const acknowledgments: Promise<unknown>[] = [];
    try {
      for (const request of reason === "needs permission" ? requests : [undefined]) {
        if (signal.aborted) return false;
        if (closed) {
          await persistOutcome(watch, reason, result);
          return false;
        }
        if (request && permissions.has(request.id)) continue;
        const title = result.final?.title ?? record.childAgentId;
        watch.settlingTerminal = !isCheckpoint(reason);
        const notice = stopNotice(record, result, Boolean(request));
        const receipt = deps.messages().enqueue({
          recipientId: record.callerAgentId,
          prompt: formatFinishNotificationBody({
            childAgentId: record.childAgentId,
            serverId: record.serverId ?? deps.serverId,
            title,
            reason,
            lastAssistantMessage: result.lastMessage,
            permissionRequest: request,
          }),
          source: {
            kind: "agent-notification",
            agentId: record.childAgentId,
            serverId: record.serverId ?? deps.serverId,
            title,
            event: finishNotificationEvents[reason],
          },
          activeTurnBehavior: "steer",
          unarchive: false,
          // The saved subscription notifies again after a restart.
          replayedAfterRestart: true,
          onDispatch: notice.dispatched,
          onSteerTaken: notice.taken,
        });
        acknowledgments.push(
          receipt.dispatched.then(() => {
            if (request) permissions.add(request.id);
            notice.acknowledged();
            return undefined;
          }),
        );
      }
      await abortable(Promise.all(acknowledgments), signal);
    } catch (error) {
      // A later synchronous refusal can leave earlier permission receipts outstanding.
      void Promise.allSettled(acknowledgments);
      if (!signal.aborted) await persistOutcome(watch, reason, result);
      throw error;
    }
    if (signal.aborted) return false;
    if (reason === "is not running") await recordNotRunningReported(watch);
    return !isCheckpoint(reason);
  }
  /**
   * Reports that the notice of a sub-thread's stop was delivered into a turn of its starter.
   * One that joined a running turn says so itself, once the model takes it (`taken`). For one that
   * started a turn both halves are needed. The dispatch says the starter's thread took the report:
   * the receipt also resolves for a report an archived recipient skipped. The acknowledgment says
   * delivery went through: the dispatch is announced before the provider is asked to start the
   * turn, and the receipt resolves only once that turn has started. A report saved in the starter's
   * queue has them the other way round: its receipt resolves on saving, and the dispatch follows
   * when a turn takes it. A permission request is not a stop. Nothing here waits for `taken`: a
   * report the model never takes leaves the starter not told.
   */
  function stopNotice(
    record: FinishSubscription,
    result: FinishObservationResult,
    forPermission: boolean,
  ): {
    dispatched(disposition: PromptDispatchDisposition): void;
    acknowledged(): void;
    taken(): void;
  } {
    const observedAt = result.final?.updatedAt;
    let startedTurn = false;
    let acknowledged = false;
    const taken = () => {
      if (forPermission || !observedAt || !stoppedChildOfCaller(record, result)) return;
      deps.onStopNoticeTaken?.(record.childAgentId, record.callerAgentId, observedAt);
    };
    return {
      dispatched(disposition) {
        startedTurn = disposition === "turn_started";
        if (startedTurn && acknowledged) taken();
      },
      acknowledged() {
        acknowledged = true;
        if (startedTurn) taken();
      },
      taken,
    };
  }
  /** The child lives on this Host and the caller, also here, is the thread that started it. */
  function stoppedChildOfCaller(
    record: FinishSubscription,
    result: FinishObservationResult,
  ): boolean {
    if (record.serverId || !result.final) return false;
    const parent = getParentAddressFromLabels(result.final.labels, deps.serverId);
    return parent?.agentId === record.callerAgentId && parent.serverId === deps.serverId;
  }
  /** Checkpoints keep the subscription; anything else is the outcome this watch reports. */
  function isCheckpoint(reason: FinishNotificationReason): boolean {
    return reason === "needs permission" || reason === "is not running";
  }
  /** False when this notification must not be sent now; throws when it must wait and retry. */
  async function admitDelivery(
    watch: Watch,
    record: FinishSubscription,
    reason: FinishNotificationReason,
    result: FinishObservationResult,
  ): Promise<boolean> {
    if (!isCheckpoint(reason) && !watch.captured) {
      watch.captured = true;
      deps.onWatchesChanged?.(record.childAgentId);
    }
    // A latched caller would refuse the notification. The retry path keeps the captured outcome
    // and durable intent until the latch clears.
    if (await deps.callerIsHeld?.(record.callerAgentId)) {
      await persistOutcome(watch, reason, result);
      throw new Error("The caller is paused at a usage limit; the notification waits.");
    }
    // A child still at rest after another restart was already reported; keep waiting quietly.
    return !(
      reason === "is not running" && watch.records.every((intent) => intent.notRunningNoticeSent)
    );
  }
  /**
   * Stores an outcome whose delivery is deferred (a paused caller, a refused dispatch such as a
   * restart hold), so a restart delivers it instead of observing the child anew. An outcome
   * dispatched without acknowledgment is not stored and is observed again after a restart.
   */
  async function persistOutcome(
    watch: Watch,
    reason: FinishNotificationReason,
    result: FinishObservationResult,
  ): Promise<void> {
    if (isCheckpoint(reason)) return;
    // A watch ended on purpose, as by a detach, keeps nothing; shutdown also aborts and must save.
    if (watch.controller.signal.aborted && !closed) return;
    for (const intent of watch.records) {
      if (intent.captured) continue;
      intent.captured = storedOutcome(result);
      await deps.store.put({ ...intent });
    }
  }
  /**
   * Every subscription write rewrites one JSON file, so a stored outcome keeps only what its
   * notice formats, the snapshot's status, title and labels and the response the notice shows,
   * and the snapshot's time, by which a delivery after a restart is recorded (`stopNotice`).
   */
  function storedOutcome(result: FinishObservationResult): FinishObservationResult {
    const final = result.final;
    return {
      ...result,
      final: final
        ? ({
            status: final.status,
            title: final.title,
            labels: final.labels,
            updatedAt: final.updatedAt,
          } as typeof final)
        : null,
      lastMessage: result.lastMessage?.slice(0, FINISH_NOTIFICATION_MESSAGE_LIMIT) ?? null,
    };
  }
  async function recordNotRunningReported(watch: Watch): Promise<void> {
    for (const intent of watch.records) {
      intent.notRunningNoticeSent = true;
      await deps.store.put({ ...intent });
    }
  }
  async function run(watch: Watch, group: Set<Watch>): Promise<void> {
    const signal = watch.controller.signal;
    const stopped = () => closed || signal.aborted;
    if (!(await watch.decision) || signal.aborted) return;
    const record = {
      ...watch.records[0]!,
      requireParentOwnership: watch.records.every(
        (intent) => intent.requireParentOwnership === true,
      ),
    };
    const permissions = new Set<string>();
    let observation: FinishObservationSession | undefined;
    let pending: FinishObservationResult | undefined;
    let acknowledged = false;
    let remoteFailures = 0;
    let retries = 0;
    let warned = false;
    async function observeNext(): Promise<FinishObservationResult | undefined> {
      // An outcome captured before a restart is delivered as it was, without observing again.
      const restored = watch.records.find((intent) => intent.captured)?.captured;
      if (restored) return restored;
      try {
        observation ??= await deps.open(record, signal);
        const result = await abortable(observation.next(), signal);
        remoteFailures = 0;
        return result;
      } catch (error) {
        await observation?.close();
        observation = undefined;
        signal.throwIfAborted();
        if (!(error instanceof HostObservationError) || !record.serverId) throw error;
        if (error.reason === "connecting") return undefined;
        if (error.reason === "unreachable" && ++remoteFailures < 3) return undefined;
        // Host visibility ends this subscription; it says nothing about child completion.
        return {
          status: "error",
          final: null,
          lastMessage: null,
          error: null,
          reason: error.reason === "removed" ? "host removed" : "host unreachable",
        };
      }
    }
    try {
      while (!stopped()) {
        try {
          if (await suppressed(record)) {
            await remove(watch);
            stop(watch, group);
            return;
          }
          if (!pending) pending = await observeNext();
          if (!pending) {
            await delay(signal, retries++);
            continue;
          }
          if (signal.aborted) return;
          await decisions(group);
          if (signal.aborted) return;
          if (await suppressed(record, pending)) {
            await remove(watch);
            stop(watch, group);
            return;
          }
          if (!acknowledged)
            acknowledged = await deliverUnlessRefused(watch, record, pending, permissions, signal);
          if (acknowledged) {
            // A removal failure retries only the commit, never the already accepted callback.
            await remove(watch);
            stop(watch, group);
            return;
          }
          pending = undefined;
          retries = 0;
          warned = false;
        } catch (error) {
          watch.settlingTerminal = false;
          if (stopped()) return;
          if (isRestartHoldError(error) && deps.waitForRestartHoldRelease) {
            // The caller is idle and a restart holds new turns. Retrying cannot succeed until the
            // hold ends, so wait for it once instead of retrying every few seconds. The durable
            // intent survives the restart itself.
            await deps.waitForRestartHoldRelease(signal);
            await yieldTurn();
            continue;
          }
          // Delivery and storage failures retain the captured outcome and durable intent.
          // They do not spend the remote-observation budget or change the child's outcome.
          if (!warned) {
            deps.logger.warn(
              { err: error, subscription: record.id },
              "Retrying finish subscription",
            );
            warned = true;
          }
          await delay(signal, retries++);
        }
      }
    } finally {
      if (closed) watch.controller.abort();
      await observation?.close();
    }
  }

  return {
    holdsWatch(callerAgentId, childAgentId) {
      for (const group of watches.values()) {
        for (const watch of group) {
          const held = watch.records.some(
            (record) =>
              record.callerAgentId === callerAgentId && record.childAgentId === childAgentId,
          );
          if (held) return true;
        }
      }
      return false;
    },
    isWatchedBy(callerAgentId, childAgentId) {
      if (recovering) return false;
      for (const group of watches.values()) {
        for (const watch of group) {
          if (watch.captured) continue;
          const watched = watch.records.some(
            (record) =>
              record.callerAgentId === callerAgentId && record.childAgentId === childAgentId,
          );
          if (watched) return true;
        }
      }
      return false;
    },
    hasPendingForChild(agentId) {
      if (recovering) return true;
      for (const group of watches.values()) {
        for (const watch of group)
          if (watch.records[0]?.childAgentId === agentId && !watch.captured) return true;
      }
      return false;
    },
    hasPendingForCaller(agentId) {
      if (recovering || registering.has(agentId)) return true;
      for (const group of watches.values()) {
        for (const watch of group) if (watch.records[0]!.callerAgentId === agentId) return true;
      }
      return false;
    },
    start: () =>
      serialize(async () => {
        const groups = new Map<string, FinishSubscription[]>();
        for (const record of await deps.store.list()) {
          const records = groups.get(key(record)) ?? [];
          records.push(record);
          groups.set(key(record), records);
        }
        for (const records of groups.values()) attach(records, false);
        recovering = false;
        // Watches recovered while recovering read as unwatched; say they are watched now.
        for (const records of groups.values()) deps.onWatchesChanged?.(records[0]!.childAgentId);
      }),
    register: (input, pendingDispatch = false) => {
      registering.set(input.callerAgentId, (registering.get(input.callerAgentId) ?? 0) + 1);
      return serialize(async () => {
        if (closed) throw new Error("Finish subscriptions are closed");
        const record: FinishSubscription = {
          ...input,
          serverId: input.serverId === deps.serverId ? undefined : input.serverId,
          id: randomUUID(),
        };
        await deps.store.put(record);
        const group = watches.get(key(record)) ?? new Set<Watch>();
        const predecessors = [...group];
        const watch = attach([record], true);
        const actualGroup = watches.get(key(record))!;
        const registration: FinishRegistration = {
          accept() {
            if (!watch.pending || closed) return;
            watch.pending = false;
            for (const prior of predecessors) stop(prior, actualGroup);
            watch.decide(true);
            void serialize(async () => {
              for (const prior of predecessors) await remove(prior);
            }).catch((error) =>
              deps.logger.error({ err: error }, "Failed to remove superseded finish subscriptions"),
            );
          },
          reject: () =>
            serialize(async () => {
              await remove(watch);
              stop(watch, actualGroup);
            }),
        };
        if (!pendingDispatch) registration.accept();
        return registration;
      }).finally(() => {
        const remaining = registering.get(input.callerAgentId)! - 1;
        if (remaining) registering.set(input.callerAgentId, remaining);
        else registering.delete(input.callerAgentId);
      });
    },
    removeParentOwned: (childAgentId) =>
      serialize(async () => {
        let removed = false;
        for (const group of watches.values()) {
          for (const watch of group) {
            const first = watch.records[0]!;
            if (first.childAgentId !== childAgentId || first.serverId || watch.captured) continue;
            const owned = watch.records.filter((record) => record.requireParentOwnership === true);
            if (!owned.length) continue;
            removed = true;
            // Stopped before its records go, so an outcome arriving meanwhile is not written back.
            // A watch that also carries a prompt's own registration keeps following for it.
            if (owned.length === watch.records.length) stop(watch, group);
            else watch.records = watch.records.filter((record) => !owned.includes(record));
            for (const record of owned) await deps.store.remove(record.id);
          }
        }
        return removed;
      }),
    async close(options) {
      closed = true;
      await mutations;
      for (const group of watches.values())
        for (const watch of group) {
          if (options?.settleTerminalDeliveries && watch.settlingTerminal) continue;
          watch.controller.abort();
          watch.decide(false);
        }
      await mutations;
      await Promise.all(tasks);
      await deps.store.list();
      // Dispatch may still be pending. The delivery owner drains it after observers stop.
    },
  };
}

export { createFinishObservation } from "./internal/observation.js";
