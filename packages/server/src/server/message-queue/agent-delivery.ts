import type { Logger } from "pino";
import type { QueueItem } from "@getpaseo/protocol/message-queue";
import type { QueueAttachmentStore } from "./attachments.js";
import type { AgentManager } from "../agent/agent-manager.js";
import type { AgentStorage, StoredAgentRecord } from "../agent/agent-storage.js";
import { ensureUnarchivedAgentLoaded } from "../agent/agent-loading.js";
import type { AgentStreamEvent } from "../agent/agent-sdk-types.js";
import type { ProviderSnapshotManager } from "../agent/provider-snapshot-manager.js";
import { buildConfigOverrides } from "../persistence-hooks.js";
import { isGraphReminderMessageId } from "../runs/daemon/labels.js";
import type { QueueDeliveryPort } from "./delivery.js";

interface AgentDeliveryOptions {
  attachments: QueueAttachmentStore;
  agentManager: AgentManager;
  agentStorage: AgentStorage;
  logger: Logger;
  /** Reads a saved transcript without starting the provider; omitted, history loads the agent. */
  providerSnapshotManager?: Pick<
    ProviderSnapshotManager,
    "readSessionHistory" | "getAgentManagerProviderState"
  >;
}

/** Provider families whose saved transcript replays the whole thread without resuming it. */
const PASSIVE_HISTORY_FAMILIES = new Set(["claude", "codex"]);

function readsPassively(
  providers: NonNullable<AgentDeliveryOptions["providerSnapshotManager"]>,
  provider: string,
): boolean {
  const { providerDefinitions } = providers.getAgentManagerProviderState();
  const seen = new Set<string>();
  let current = provider;
  while (!seen.has(current)) {
    seen.add(current);
    const base = providerDefinitions[current]?.derivedFromProviderId;
    if (!base) break;
    current = base;
  }
  return PASSIVE_HISTORY_FAMILIES.has(current);
}

async function readSavedHistory(
  providers: NonNullable<AgentDeliveryOptions["providerSnapshotManager"]>,
  record: StoredAgentRecord,
): Promise<AgentStreamEvent[] | null> {
  const persistence = record.persistence?.sessionId ? record.persistence : null;
  if (!persistence || !readsPassively(providers, persistence.provider)) return null;
  const events: AgentStreamEvent[] = [];
  for await (const event of providers.readSessionHistory(persistence, {
    ...buildConfigOverrides(record),
    provider: record.provider,
    cwd: record.cwd,
  }))
    events.push(event);
  return events;
}

/**
 * Whether the account order holds the queued turn about to start. A connection's floor
 * ("floor-wait") holds only a queue Vorteo filled by itself: once the owner's own words wait in
 * it, the queue goes out in order, because the floor keeps usage back from automatic work, not
 * from the owner.
 */
async function accountOrderHoldsQueuedTurn(
  agentManager: AgentManager,
  agentId: string,
  ownerWordsQueued: boolean,
): Promise<boolean> {
  const disposition = await agentManager.prepareAccountOrderTurn(agentId);
  return disposition === "hold" || (disposition === "floor-wait" && !ownerWordsQueued);
}

/** An ordinary queued turn follows the owner's account order before quota admission holds it. */
async function admitOrdinaryQueuedTurn(
  agentManager: AgentManager,
  agentId: string,
  ownerWordsQueued: boolean,
) {
  // A turn the order holds stays queued; the gate wakes it when the order admits it.
  if (await accountOrderHoldsQueuedTurn(agentManager, agentId, ownerWordsQueued)) {
    agentManager.holdForAccountOrder(agentId);
    return false;
  }
  await agentManager.prepareQuotaReserveAdmission(agentId);
  if (!(await agentManager.admitQueuedMessageQuota(agentId))) return false;
  // A move replaces the live thread, so read its state again.
  const current = agentManager.getAgent(agentId);
  return current?.lifecycle === "idle" && current.pendingPermissions.size === 0;
}

/**
 * A graph-run reminder waiting on a manually stopped thread must never start a foreground turn or
 * clear the manual-stop mark, even on daemon startup before graph recovery runs.
 */
async function isObsoleteGraphReminder(
  agentManager: AgentManager,
  agentStorage: AgentStorage,
  agentId: string,
  item: QueueItem,
): Promise<boolean> {
  if (item.sendNow || !isGraphReminderMessageId(item.id)) return false;
  const record = await agentStorage.get(agentId);
  if (!record) return false;
  return Boolean(agentManager.isManuallyStopped?.(record) ?? record.manuallyStoppedAt);
}

export function createAgentQueueDelivery(
  options: AgentDeliveryOptions,
): Omit<QueueDeliveryPort, "changed"> {
  const { agentManager, agentStorage, logger } = options;
  return {
    canStartWork: () => !agentManager.isRestartDraining(),
    shouldDrop: (agentId, item) =>
      isObsoleteGraphReminder(agentManager, agentStorage, agentId, item),
    async recoveryAgentIds() {
      const records = await agentStorage.list();
      return records
        .filter((record) => !record.archivedAt && record.queueGoalHold)
        .map((record) => record.id);
    },
    async history(agentId) {
      const record = await agentStorage.get(agentId);
      if (!record || record.archivedAt) return null;
      // Settling an uncertain message must not resume a closed runtime: a resume changes the
      // agent's state, which wakes this queue again, and the next idle release closes it.
      // A live Claude or hosted session replays its history once, so a later read comes back
      // empty and would call a delivered message missing. The saved transcript is read instead,
      // live or not, wherever the provider keeps one that can be read without resuming.
      const live = agentManager.getAgent(agentId);
      if (options.providerSnapshotManager) {
        const saved = await readSavedHistory(options.providerSnapshotManager, record);
        if (saved) return saved;
      }
      const agent = live?.session ? live : await ensureUnarchivedAgentLoaded(agentId, options);
      if (!agent.session) return null;
      const events: AgentStreamEvent[] = [];
      for await (const event of agent.session.streamHistory()) events.push(event);
      return events;
    },
    needsCompletion: (agentId) => agentManager.getAgent(agentId)?.queueGoalHold !== undefined,
    abandonGoal: (agentId) => agentManager.releaseQueueGoalHold(agentId),
    async complete(agentId, queueIsEmpty, canContinueGoal) {
      const record = await agentStorage.get(agentId);
      if (!record || record.archivedAt || !record.queueGoalHold) return;
      if (record.queueGoalHold.phase !== "held")
        throw new Error(
          "A goal change could not be confirmed. Review and set the task goal before continuing.",
        );
      const agent = await ensureUnarchivedAgentLoaded(agentId, options);
      if (agent.session?.goals)
        await agentManager.resumeGoalAfterQueuedMessages(agentId, queueIsEmpty, canContinueGoal);
    },
    async prepare(agentId, item, canStart, canHoldGoal = canStart, prepareOptions) {
      if (agentManager.isRestartDraining()) return false;
      const record = await agentStorage.get(agentId);
      if (!record || record.archivedAt) return false;
      const agent = await ensureUnarchivedAgentLoaded(agentId, options);
      const strictTurnMatch = prepareOptions?.strictTurnMatch ?? true;
      if (item.sendNow && strictTurnMatch && agent.activeTurnId !== item.sendNow.expectedTurnId)
        throw new Error("The active turn changed. Review the task before sending now.");
      if (agent.queueGoalHold && agent.queueGoalHold.phase !== "held")
        throw new Error(
          "A goal change could not be confirmed. Review and set the task goal before continuing.",
        );
      if (agent.session?.goals) {
        await agentManager.pauseGoalForQueuedMessages(agentId, canHoldGoal);
      }
      if (agentManager.isRestartDraining()) return false;
      if (item.sendNow) {
        await agentManager.prepareQuotaReserveAdmission(agentId);
        return true;
      }
      return admitOrdinaryQueuedTurn(
        agentManager,
        agentId,
        prepareOptions?.ownerWordsQueued === true,
      );
    },
    load: (item) => options.attachments.prompt(item),
    async start(agentId, item, prompt, canStart, clientMessageId, startOptions) {
      if (item.sendNow)
        return agentManager.startQueuedMessageNow(
          agentId,
          prompt,
          item,
          canStart,
          clientMessageId,
          startOptions,
        );
      // The owner's account order, after claim and attachment loading: this asynchronous
      // admission may move the thread or hold the item early, but never authorizes the turn; the
      // reservation's own synchronous check in streamAgent does. A held item is released back to
      // the queue, and the gate wakes it once the order admits it.
      // KNOWN-LIMITATION(account-order-quota-after-final-move): a move made here is not followed
      // by a second quota check on the new account; accepted because the move rule only picks an
      // account with room and the normal limit handling stops and moves the turn if it runs out;
      // to close: admit quota again after a move, before the reservation.
      const ownerWordsQueued = startOptions?.ownerWordsQueued === true;
      if (await accountOrderHoldsQueuedTurn(agentManager, agentId, ownerWordsQueued)) {
        agentManager.holdForAccountOrder(agentId);
        return null;
      }
      // A pause or edit during that check withdraws the admission: nothing reaches the provider.
      if (!canStart()) return null;
      if (await isObsoleteGraphReminder(agentManager, agentStorage, agentId, item)) {
        return null;
      }
      if (!canStart()) return null;
      return agentManager.startQueuedMessage(agentId, prompt, item, clientMessageId);
    },
    canJoin: (agentId) => agentManager.canJoinQueuedAnswer(agentId),
    turnRunning: (agentId) => agentManager.hasInFlightRun(agentId),
    async join(agentId, item, prompt, clientMessageId, canStart) {
      const joined = await agentManager.joinQueuedAnswer(
        agentId,
        prompt,
        item,
        clientMessageId,
        canStart,
      );
      if (joined)
        logger.info(
          { agentId, messageId: item.id, turnId: joined.turnId },
          "Queued answer handed to the running turn",
        );
      return joined;
    },
    switchDropped: (agentId) =>
      void agentManager.noteWaitingSwitch(
        agentId,
        "The Host restarted while this thread's account switch was waiting, so the switch was dropped. Check which account this thread is on, and ask again if the switch is still needed.",
      ),
    failed(error, agentId) {
      logger.error({ err: error, agentId }, "Queued message delivery stopped");
    },
  };
}
