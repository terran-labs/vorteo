import { randomUUID } from "node:crypto";
import type { QueueItem } from "@getpaseo/protocol/message-queue";
import type { Logger } from "pino";

import { AgentNotFoundError, ensureAgentLoadedForTimeline } from "../../agent/agent-loading.js";
import type { AgentManager } from "../../agent/agent-manager.js";
import { prepareAgentMessage, projectAgentMessages } from "../../agent/agent-messages/index.js";
import type { AgentTimelineItem } from "../../agent/agent-sdk-types.js";
import type { AgentStorage, StoredAgentRecord } from "../../agent/agent-storage.js";
import { ImportHoldError } from "../../agent/import-hold.js";
import { isPaseoToolEnabled } from "../../agent/paseo-tool-policy.js";
import { QueueStoreError } from "../../message-queue/store.js";
import type { ThreadHost, ThreadMessage } from "../ports/agent-step.js";
import type { BorrowedThreadHost, MessagePlace } from "../ports/borrowed-thread.js";
import { GRAPH_RUN_LABEL } from "./labels.js";

/** The run engine's view of a thread it did not make, through the queue every thread has. */

export interface BorrowedThreadHostOptions {
  threads: Pick<ThreadHost, "look" | "watch">;
  agentManager: AgentManager;
  agentStorage: AgentStorage;
  logger: Logger;
  serverId: string;
}

const PLACES: Record<QueueItem["delivery"]["status"], MessagePlace> = {
  queued: "waiting",
  dispatching: "sending",
  uncertain: "unsure",
  failed: "failed",
};

function placeIn(items: QueueItem[], messageId: string): MessagePlace {
  const item = items.find(({ id }) => id === messageId);
  return item ? PLACES[item.delivery.status] : "absent";
}

export function createBorrowedThreadHost({
  threads,
  agentManager,
  agentStorage,
  logger,
  serverId,
}: BorrowedThreadHostOptions): BorrowedThreadHost {
  /** Written as an agent's message, so the thread never takes a brief for its owner's words. */
  function envelopeOf({ fromAgentId, messageId, text }: ThreadMessage): string {
    const source = { kind: "agent-message", agentId: fromAgentId, serverId } as const;
    return String(prepareAgentMessage(text, source, messageId).prompt);
  }

  async function placeOf(agentId: string, messageId: string): Promise<MessagePlace> {
    const state = await agentManager.threadQueue().messageState(agentId, messageId);
    if (state.kind === "pending") return PLACES[state.item.delivery.status];
    return state.kind === "accepted" ? "given" : "absent";
  }

  function isImportHeldRecord(
    agentId: string,
    record: StoredAgentRecord | null | undefined,
  ): boolean {
    return Boolean((agentManager.getAgent(agentId)?.config ?? record?.config)?.importHold);
  }

  async function isUnavailableForTell(agentId: string): Promise<boolean> {
    const record = await agentStorage.get(agentId);
    return !record || Boolean(record.archivedAt) || isImportHeldRecord(agentId, record);
  }

  async function assertNotImportHeld(agentId: string): Promise<void> {
    const live = agentManager.getAgent(agentId);
    const config = live?.config ?? (await agentStorage.get(agentId))?.config;
    if (config?.importHold) {
      throw new ImportHoldError(
        "The thread that does this step was brought in from outside Vorteo, and is held until the owner lifts that.",
      );
    }
  }

  async function queueMessage(message: ThreadMessage, signal?: AbortSignal): Promise<MessagePlace> {
    const { agentId, messageId } = message;
    const place = await placeOf(agentId, messageId);
    if (place !== "absent") return place;
    const { items } = await agentManager.threadQueue().mutate(
      agentId,
      {
        kind: "enqueue",
        operationId: messageId,
        messageId,
        attachments: [],
        text: envelopeOf(message),
      },
      // The queue does this last, when nothing else can come before the message is written.
      {
        beforeCommit: async () => {
          signal?.throwIfAborted();
          await assertNotImportHeld(agentId);
          signal?.throwIfAborted();
        },
      },
    );
    // Not in the pending list when it was already accepted or somebody took it out before.
    const placed = placeIn(items, messageId);
    return placed === "absent" ? placeOf(agentId, messageId) : placed;
  }

  /** Whether the notice is already in the thread's timeline, whether running, idle or unloaded. */
  async function isInTimeline(message: ThreadMessage): Promise<boolean> {
    const { agentId, messageId } = message;
    const prompt = envelopeOf(message);
    const [told] = projectAgentMessages({ type: "user_message", text: prompt });
    const matches = (rows: readonly { item: AgentTimelineItem }[]) =>
      rows.some(
        ({ item }) =>
          (item.type === "tool_call" &&
            told?.type === "tool_call" &&
            item.callId === told.callId) ||
          (item.type === "user_message" &&
            (item.clientMessageId === messageId || item.messageId === messageId)),
      );
    if (agentManager.getAgent(agentId) && !agentManager.needsTimelineHydration(agentId)) {
      return matches(await agentManager.getTimelineRows(agentId));
    }
    if (agentManager.hasCompleteRetainedTimeline(agentId)) {
      let evictedDuringRead = false;
      const saved = await agentManager.readSavedTimelineRows(
        agentId,
        async () => {
          // A concurrent close can evict the retained timeline during the registry lookup await;
          // fall through to loading the thread below instead of throwing unavailable storage.
          evictedDuringRead = true;
          return [];
        },
        { useRetainedTimeline: true },
      );
      if (!evictedDuringRead) {
        return matches(saved.rows);
      }
    }
    const loaded = await ensureAgentLoadedForTimeline(agentId, {
      agentManager,
      agentStorage,
      logger,
    });
    if (!loaded) return false;
    return matches(await agentManager.getTimelineRows(agentId));
  }

  /** Adds the message to the turn the thread is in. False when that turn takes none. */
  async function joinTurn(message: ThreadMessage): Promise<boolean> {
    const { agentId, messageId } = message;
    if (!agentManager.hasInFlightRun(agentId)) return false;
    const prompt = envelopeOf(message);
    // Only steer into an active turn. Never fall through to starting a new foreground turn,
    // whose start timeout could enqueue a second copy while the first turn still delivers.
    const result = await agentManager.steerOrReplaceActiveTurn(
      agentId,
      prompt,
      { origin: "agent", clientMessageId: messageId },
      "defer",
    );
    return result.status === "steered";
  }

  /** Borrowing a thread sends it messages, so the starter must be one that may send them. */
  async function whyNotMessage(starterId: string): Promise<string | null> {
    const starter = await agentStorage.get(starterId);
    if (!starter || starter.archivedAt) {
      return "The thread that started the run is archived or gone, so the run can send no message to another thread.";
    }
    const isHeld = Boolean(
      (agentManager.getAgent(starterId)?.config ?? starter.config)?.importHold,
    );
    const policy = await agentManager.toolPolicyOf(starterId);
    if (!isHeld && isPaseoToolEnabled(policy, "send_agent_prompt")) return null;
    return "The thread that started the run may not send messages to other threads, so no step of the run can borrow one.";
  }

  return {
    async whyNot(agentId, starterId) {
      const refusal = await whyNotMessage(starterId);
      if (refusal) return refusal;
      const record = await agentStorage.get(agentId);
      if (!record) return `This Host has no thread with the id "${agentId}".`;
      if (record.archivedAt) return "The thread that does this step is archived.";
      if (isImportHeldRecord(agentId, record)) {
        return "The thread that does this step was brought in from outside Vorteo, and is held until the owner lifts that.";
      }
      if (record.labels[GRAPH_RUN_LABEL]) {
        return "The thread that does this step was made for a step of a run, so no run can borrow it.";
      }
      return null;
    },

    queue: queueMessage,
    placeOf,

    async withdraw(agentId, messageId) {
      const queue = agentManager.threadQueue();
      for (;;) {
        const { items } = await queue.read(agentId);
        const item = items.find(({ id }) => id === messageId);
        if (!item) return false;
        const change = { operationId: randomUUID(), messageId, expectedRevision: item.revision };
        try {
          if (item.delivery.status === "queued") {
            await queue.mutate(agentId, { ...change, kind: "delete" });
          } else {
            await queue.mutate(agentId, { ...change, kind: "resolve", action: "discard" });
          }
          return true;
        } catch (error) {
          if (!(error instanceof QueueStoreError)) throw error;
          // Changed since it was read, so it is read again. Anything else that is refused here
          // is on its way to the thread, or already there, or was taken out by somebody else.
          if (error.code !== "revision_conflict") return false;
        }
      }
    },

    async tell(message) {
      if (await isUnavailableForTell(message.agentId)) return;
      if ((await placeOf(message.agentId, message.messageId)) !== "absent") return;
      try {
        if (await isInTimeline(message)) return;
      } catch (error) {
        if (error instanceof AgentNotFoundError) return;
        throw error;
      }
      if (await isUnavailableForTell(message.agentId)) return;
      let isTold: boolean;
      try {
        isTold = await joinTurn(message);
      } catch (error) {
        if (error instanceof ImportHoldError) return;
        logger.warn(
          { err: error, agentId: message.agentId },
          "A graph run's message could not join the turn, so it waits in the thread's queue",
        );
        isTold = false;
      }
      if (!isTold) {
        try {
          await queueMessage(message);
        } catch (error) {
          if (error instanceof ImportHoldError) return;
          throw error;
        }
      }
    },

    look: threads.look,

    watch(agentId, onChange) {
      const unwatchQueue = agentManager.threadQueue().subscribe(agentId, () => onChange("queue"));
      const unwatchTurns = threads.watch(agentId, onChange);
      return () => {
        unwatchQueue();
        unwatchTurns();
      };
    },
  };
}
