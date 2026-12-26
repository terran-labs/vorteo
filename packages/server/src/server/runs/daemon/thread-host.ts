import { PARENT_AGENT_ID_LABEL, PARENT_SERVER_ID_LABEL } from "@getpaseo/protocol/agent-labels";

import { ensureUnarchivedAgentLoaded } from "../../agent/agent-loading.js";
import type { AgentManagerEvent, ManagedAgent } from "../../agent/agent-manager.js";
import { prepareAgentMessage, projectAgentMessages } from "../../agent/agent-messages/index.js";
import { startAgentRun } from "../../agent/agent-prompt.js";
import type { StoredAgentRecord } from "../../agent/agent-storage.js";
import {
  createAgentCommand,
  type CreateAgentCommandDependencies,
  type CreateAgentFromMcpInput,
} from "../../agent/create-agent/create.js";
import { cancelAgentRunCommand } from "../../agent/lifecycle-command.js";
import {
  NoRoomYetError,
  type Delivery,
  type ThreadHost,
  type ThreadMessage,
  type ThreadState,
  type TurnEnd,
} from "../ports/agent-step.js";
import { isNoRoomYet } from "./thread-host-room.js";

/** The run engine's view of the daemon's threads. */

export interface ThreadHostOptions {
  /** A parent with linked workers can start none unless the server id is here. */
  create: CreateAgentCommandDependencies & { serverId: string };
  /** A turn that went on in the session host through a restart and is not loaded here yet. */
  pendingAdoption(agentId: string): boolean;
  /** Settles once restart recovery has resumed the thread's turn, or given up on it. */
  waitForResume(agentId: string, signal: AbortSignal): Promise<void>;
}

/** The port refuses a thread that starts on the account to avoid, in case it is not honoured. */
type StepThreadInput = CreateAgentFromMcpInput & { avoidProvider?: string };

async function sayingNoRoom<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    if (!isNoRoomYet(error)) throw error;
    throw new NoRoomYetError(error instanceof Error ? error.message : String(error), {
      cause: error,
    });
  }
}

/**
 * Stops waiting once the signal aborts. A provider may never finish opening a session, and a Stop
 * must not wait for that. The work itself goes on, so it has to heed the signal too.
 */
async function untilAborted<T>(signal: AbortSignal, work: () => Promise<T>): Promise<T> {
  signal.throwIfAborted();
  let abort!: () => void;
  const aborted = new Promise<never>((_resolve, reject) => {
    abort = () => reject(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
  });
  try {
    return await Promise.race([work(), aborted]);
  } finally {
    signal.removeEventListener("abort", abort);
  }
}

function hasLabels(record: StoredAgentRecord, labels: Record<string, string>): boolean {
  return Object.entries(labels).every(([name, value]) => record.labels[name] === value);
}

function holdOf(config: ManagedAgent["config"] | StoredAgentRecord["config"]): string | null {
  if (config?.importHold) return "import hold";
  if (config?.usageLimitHold && !config.usageLimitHold.releasedAt) return "usage limit";
  if (config?.quotaReserve?.state.kind === "stopped") return "stopped";
  return config?.quotaPausedAt ? "quota pause" : null;
}

export function createThreadHost({
  create,
  pendingAdoption,
  waitForResume,
}: ThreadHostOptions): ThreadHost {
  const { agentManager, agentStorage, logger, serverId } = create;

  function load(agentId: string): Promise<ManagedAgent> {
    return ensureUnarchivedAgentLoaded(agentId, { agentManager, agentStorage, logger });
  }

  /** A worker this thread started wakes it when it is done. */
  function hasBusyWorker(agentId: string): boolean {
    return agentManager
      .listAgents()
      .some(
        (agent) =>
          agent.labels[PARENT_AGENT_ID_LABEL] === agentId && agentManager.hasInFlightRun(agent.id),
      );
  }

  async function send(message: ThreadMessage, signal: AbortSignal): Promise<Delivery> {
    const { agentId, fromAgentId, messageId, text } = message;
    await waitForResume(agentId, signal);
    // The envelope carries the message id in its text, so the id is still there when a provider
    // gives the history back after a restart.
    const { prompt } = prepareAgentMessage(
      text,
      { kind: "agent-message", agentId: fromAgentId, serverId },
      messageId,
    );
    const agent = await load(agentId);
    const [sentItem] = projectAgentMessages({ type: "user_message", text: String(prompt) });
    if (sentItem?.type !== "tool_call") throw new Error("A step message lost its envelope.");
    const rows = await agentManager.getTimelineRows(agentId);
    const wasSent = rows.some(
      ({ item }) => item.type === "tool_call" && item.callId === sentItem.callId,
    );
    if (wasSent) return "already";
    if (agentManager.hasInFlightRun(agentId) || agent.pendingPermissions.size > 0) return "busy";
    signal.throwIfAborted();
    const { disposition } = await startAgentRun(agentManager, agentId, prompt, logger, {
      deferWhenBusy: true,
      waitForStart: true,
      runOptions: { origin: "agent", clientMessageId: messageId, startSignal: signal },
    });
    return disposition === "turn_started" ? "sent" : "busy";
  }

  /** Also true when the provider cannot tell right now, as while it is still settling. */
  async function mayRunInBackground(agentId: string): Promise<boolean> {
    // A thread that is not loaded runs nothing, and some plugin providers can never tell. Both
    // would be unknown at every look, and then a reminder is the only way on.
    if (!agentManager.getAgent(agentId)?.session?.canStopRuntime) return false;
    return (await agentManager.backgroundWork(agentId)) !== "none";
  }

  async function look(agentId: string): Promise<ThreadState> {
    const record = await agentStorage.get(agentId);
    if (!record || record.archivedAt) return { kind: "gone" };
    if (agentManager.isRestartDraining()) return { kind: "held", why: "restart" };
    if (pendingAdoption(agentId) || agentManager.hasInFlightRun(agentId)) return { kind: "busy" };
    const live = agentManager.getAgent(agentId);
    if (live?.lifecycle === "running" || live?.lifecycle === "initializing") {
      return { kind: "busy" };
    }
    // Somebody stopped it. The daemon keeps that until the thread gets its next message.
    if (agentManager.isManuallyStopped(record)) return { kind: "held", why: "stopped" };
    const hold = holdOf(live?.config ?? record.config);
    if (hold) return { kind: "held", why: hold };
    if (live?.pendingPermissions.size) return { kind: "held", why: "permission" };
    if (record.questions?.some((question) => question.status === "open")) {
      return { kind: "held", why: "open question" };
    }
    if (hasBusyWorker(agentId)) return { kind: "held", why: "worker" };
    if (await mayRunInBackground(agentId)) return { kind: "held", why: "background work" };
    return { kind: "idle" };
  }

  function turnEndOf(event: AgentManagerEvent): TurnEnd | null {
    if (event.type === "agent_removed") return "ended";
    if (event.type === "agent_state") {
      // A thread that is not loaded reads as closed each time something else about it changes.
      if (event.factsOnly) return null;
      const isClosed = event.agent.lifecycle === "closed";
      return isClosed && !agentManager.isReleasingRuntime(event.agent.id) ? "ended" : null;
    }
    if (event.type !== "agent_stream") return null;
    switch (event.event.type) {
      case "turn_completed":
      case "turn_failed":
        return "ended";
      case "turn_canceled":
        return "stopped";
      default:
        return null;
    }
  }

  return {
    async findThread(labels) {
      const records = await agentStorage.list();
      const found = records.find((record) => hasLabels(record, labels));
      return found ? { agentId: found.id, provider: found.provider } : null;
    },

    createThread({ parentAgentId, profileId, title, directory, labels, avoidProvider }) {
      return sayingNoRoom(async () => {
        const parent = parentAgentId === null ? null : await load(parentAgentId);
        const input: StepThreadInput = {
          kind: "mcp",
          ...(parentAgentId === null ? {} : { callerAgentId: parentAgentId }),
          profileId,
          title,
          cwd: directory,
          ...(parent ? { workspaceId: parent.workspaceId } : {}),
          labels:
            parentAgentId === null ? labels : { ...labels, [PARENT_SERVER_ID_LABEL]: serverId },
          notifyOnFinish: false,
          ...(avoidProvider === null ? {} : { avoidProvider }),
        };
        const { snapshot } = await createAgentCommand(create, input);
        return { agentId: snapshot.id, provider: snapshot.provider };
      });
    },

    // What is left of a delivery that was called off starts no turn: the reservation checks the
    // same signal.
    deliver: (message, signal) =>
      sayingNoRoom(() => untilAborted(signal, () => send(message, signal))),

    async stopTurn(agentId) {
      const record = await agentStorage.get(agentId);
      if (!record || record.archivedAt) return;
      if (!agentManager.getAgent(agentId)) {
        if (!pendingAdoption(agentId)) return;
        await load(agentId);
      }
      await cancelAgentRunCommand({ agentManager, logger }, agentId);
    },

    look,

    watch(agentId, onTurnEnd) {
      const unsubEvents = agentManager.subscribe(
        (event) => {
          const end = turnEndOf(event);
          if (end) onTurnEnd(end);
        },
        { agentId, replayState: false },
      );
      const unsubManualStop = agentManager.onManualStop((stoppedAgentId) => {
        if (stoppedAgentId === agentId) onTurnEnd("stopped");
      });
      return () => {
        unsubEvents();
        unsubManualStop();
      };
    },
  };
}
