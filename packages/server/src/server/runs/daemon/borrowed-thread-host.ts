import { randomUUID } from "node:crypto";
import type { Logger } from "pino";

import type { AgentManager } from "../../agent/agent-manager.js";
import { prepareAgentMessage, projectAgentMessages } from "../../agent/agent-messages/index.js";
import { startAgentRun } from "../../agent/agent-prompt.js";
import type { AgentStorage } from "../../agent/agent-storage.js";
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
    const { items } = await queue.read(agentId);
    if (items.some(({ id }) => id === messageId)) return "waiting";
    const taken = await queue.acceptedHistory(agentId);
    return taken.some(({ item }) => item.id === messageId) ? "given" : "absent";
  }

  async function queueMessage(message: ThreadMessage): Promise<boolean> {
    const { agentId, messageId } = message;
    const place = await placeOf(agentId, messageId);
    if (place !== "absent") return place === "waiting";
    const { items } = await agentManager.threadQueue().mutate(agentId, {
      kind: "enqueue",
      operationId: messageId,
      messageId,
      attachments: [],
      text: envelopeOf(message),
    });
    // Not there when it was put there once before and somebody took it out.
    return items.some(({ id }) => id === messageId);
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
      runOptions: { origin: "agent", clientMessageId: messageId },
    });
    return disposition !== "deferred";
  }

  return {
    async whyNot(agentId) {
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
          if (item.delivery.status === "failed") {
            await queue.mutate(agentId, { ...change, kind: "resolve", action: "discard" });
          } else {
            await queue.mutate(agentId, { ...change, kind: "delete" });
          }
          return true;
        } catch (error) {
          if (!(error instanceof QueueStoreError)) throw error;
          // Changed since it was read, so it is read again. Anything else that is refused here
          // is on its way to the thread, or already there.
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
      const unwatchTurns = threads.watch(agentId, () => onChange("turn ended"));
      return () => {
        unwatchQueue();
        unwatchTurns();
      };
    },
  };
}
