import { randomUUID } from "node:crypto";
import type { QueueItem } from "@getpaseo/protocol/message-queue";
import type { Logger } from "pino";

import type { AgentManager } from "../../agent/agent-manager.js";
import { prepareAgentMessage, projectAgentMessages } from "../../agent/agent-messages/index.js";
import { startAgentRun } from "../../agent/agent-prompt.js";
import type { AgentStorage } from "../../agent/agent-storage.js";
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
    const queue = agentManager.threadQueue();
    const place = placeIn((await queue.read(agentId)).items, messageId);
    if (place !== "absent") return place;
    const taken = await queue.acceptedHistory(agentId);
    return taken.some(({ item }) => item.id === messageId) ? "given" : "absent";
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
      { beforeCommit: async () => signal?.throwIfAborted() },
    );
    // Not there when it was put there once before and somebody took it out.
    return placeIn(items, messageId);
  }

  /** Adds the message to the turn the thread is in. False when that turn takes none. */
  async function joinTurn(message: ThreadMessage): Promise<boolean> {
    const { agentId, messageId } = message;
    if (!agentManager.hasInFlightRun(agentId)) return false;
    const prompt = envelopeOf(message);
    const [told] = projectAgentMessages({ type: "user_message", text: prompt });
    const rows = await agentManager.getTimelineRows(agentId);
    const isTold = rows.some(
      ({ item }) =>
        item.type === "tool_call" && told?.type === "tool_call" && item.callId === told.callId,
    );
    if (isTold) return true;
    const { disposition } = await startAgentRun(agentManager, agentId, prompt, logger, {
      activeTurnBehavior: "steer",
      deferWhenBusy: true,
      // A turn that does not begin after all leaves the message for the queue.
      waitForStart: true,
      runOptions: { origin: "agent", clientMessageId: messageId },
    });
    return disposition !== "deferred";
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
      const config = agentManager.getAgent(agentId)?.config ?? record.config;
      if (config?.importHold) {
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
      const record = await agentStorage.get(message.agentId);
      if (!record || record.archivedAt) return;
      const isTold = await joinTurn(message).catch((error: unknown) => {
        logger.warn(
          { err: error, agentId: message.agentId },
          "A graph run's message could not join the turn, so it waits in the thread's queue",
        );
        return false;
      });
      if (!isTold) await queueMessage(message);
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
