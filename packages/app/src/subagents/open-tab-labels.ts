import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import {
  hasOpenAgentTab,
  OPEN_AGENT_TAB,
  OPEN_FINISHED_HELPER_TAB,
} from "@getpaseo/protocol/agent-labels";
import type { Agent } from "@/stores/session-store";
import type { WorkspaceTab } from "@/workspace-tabs/model";

/** Looking at a finished helper protects it like any open tab, and does not list it again. */
function openTabValue(agent: Agent): string {
  return agent.finishedHelperSince ? OPEN_FINISHED_HELPER_TAB : OPEN_AGENT_TAB;
}

export function getAgentTabsNeedingOpenLabel(input: {
  tabs: WorkspaceTab[];
  getAgent: (agentId: string) => Agent | null | undefined;
  label: string;
  pendingAgentIds: ReadonlySet<string>;
}): string[] {
  const agentIds = new Set<string>();
  for (const tab of input.tabs) {
    if (tab.target.kind !== "agent") {
      continue;
    }
    const agent = input.getAgent(tab.target.agentId);
    if (
      agent?.parentAgentId &&
      agent.labels[input.label] !== OPEN_AGENT_TAB &&
      agent.labels[input.label] !== openTabValue(agent) &&
      !input.pendingAgentIds.has(agent.id)
    ) {
      agentIds.add(agent.id);
    }
  }
  return [...agentIds];
}

/** A sub-agent's tab cannot close because the server that must clear its label is not connected. */
export class OpenTabLabelOfflineError extends Error {
  override readonly name = "OpenTabLabelOfflineError";
}

/**
 * Clears a thread's open-tab label; its tab may close once this resolves. A sub-agent's label keeps
 * it from being archived with its parent, so its tab waits for the server. Any other thread closes
 * at once, connected or not, and a label left from its time as a sub-agent goes in the background.
 * So does a sub-agent whose label was never written: there is nothing to clear.
 */
export async function clearOpenTabLabel(input: {
  agent: Pick<Agent, "id" | "parentAgentId" | "labels"> | null | undefined;
  client: Pick<DaemonClient, "updateAgent"> | null | undefined;
  resolveLabel: () => Promise<string>;
  /** A write was sent that the thread may not show yet. */
  wasSent: boolean;
}): Promise<void> {
  const { agent, client, resolveLabel, wasSent } = input;
  if (!agent) return;
  if (agent.parentAgentId) {
    const label = await resolveLabel();
    if (!wasSent && !hasOpenAgentTab({ [label]: agent.labels[label] })) return;
    if (!client) throw new OpenTabLabelOfflineError();
    await client.updateAgent(agent.id, { labels: { [label]: "false" } });
    return;
  }
  if (client) void clearLeftoverLabel(agent, client, resolveLabel);
}

async function clearLeftoverLabel(
  agent: Pick<Agent, "id" | "labels">,
  client: Pick<DaemonClient, "updateAgent">,
  resolveLabel: () => Promise<string>,
): Promise<void> {
  try {
    const label = await resolveLabel();
    if (!hasOpenAgentTab({ [label]: agent.labels[label] })) return;
    await client.updateAgent(agent.id, { labels: { [label]: "false" } });
  } catch (error) {
    console.warn("[OpenAgentTabLabels] Failed to clear a leftover label", {
      error,
      agentId: agent.id,
    });
  }
}

const FAILED_WRITE_RETRY_MS = 2_000;
const FAILED_WRITE_RETRY_MAX_MS = 10_000;
const UNCONFIRMED_WRITE_RETRY_MS = 30_000;
const UNCONFIRMED_WRITE_RETRY_MAX_MS = 300_000;

interface OpenTabLabelWriteState {
  failures: number;
  unconfirmedWrites: number;
  // The agent is not written again before this time, unless its label changes first.
  holdUntil: number;
  // The label's value in the store when the write was sent.
  labelAtWrite: string | undefined;
}

export interface OpenTabLabelWriter {
  // Asks for a pass over the open tabs. Never starts a second loop.
  trigger(): void;
  // Drops holds for closed or confirmed tabs and cancels unneeded wake timers.
  sync(): void;
  // Forgets every write and backoff, for example when the client changes.
  reset(): void;
  // Whether a write for this agent was sent and the store does not show it yet.
  wasSent(agentId: string): boolean;
  dispose(): void;
}

function backoff(baseMs: number, maxMs: number, attempt: number): number {
  return Math.min(baseMs * 2 ** (attempt - 1), maxMs);
}

// Labels open sub-agent tabs one write at a time. The server broadcasts an agent update for
// every label write, so each write must happen once: tabs and agents are re-read before each
// send, a successful write is remembered until the store shows the label, and a failed write
// waits out its own backoff without holding up the other agents.
export function createOpenTabLabelWriter(deps: {
  getTabs: () => WorkspaceTab[];
  getAgent: (agentId: string) => Agent | null | undefined;
  resolveLabel: () => Promise<string>;
  updateAgent: (agentId: string, label: string, value: string) => Promise<void>;
  warn: (message: string, context: Record<string, unknown>) => void;
}): OpenTabLabelWriter {
  const writes = new Map<string, OpenTabLabelWriteState>();
  let generation = 0;
  let running = false;
  let rerun = false;
  let disposed = false;
  let labelRetryAt: number | null = null;
  let resolvedLabel: string | null = null;
  let sendingAgentId: string | null = null;
  let wakeTimer: ReturnType<typeof setTimeout> | null = null;

  function clearWake(): void {
    if (wakeTimer) {
      clearTimeout(wakeTimer);
      wakeTimer = null;
    }
  }

  function scheduleWake(): void {
    clearWake();
    let wakeAt = labelRetryAt ?? Infinity;
    for (const write of writes.values()) {
      wakeAt = Math.min(wakeAt, write.holdUntil);
    }
    if (wakeAt === Infinity) {
      return;
    }
    wakeTimer = setTimeout(
      () => {
        wakeTimer = null;
        trigger();
      },
      Math.max(0, wakeAt - Date.now()),
    );
  }

  function pruneWrites(tabs: WorkspaceTab[], label: string | null): Set<string> {
    const openAgentIds = new Set(
      tabs.flatMap((tab) => (tab.target.kind === "agent" ? [tab.target.agentId] : [])),
    );
    const now = Date.now();
    const heldAgentIds = new Set<string>();
    for (const [agentId, write] of writes) {
      const current = label === null ? undefined : deps.getAgent(agentId)?.labels[label];
      // A label that changed since the write (confirmed, or cleared by closing the tab) ends the
      // hold: the write it was waiting on has been seen.
      if (
        !openAgentIds.has(agentId) ||
        (label !== null && (current === OPEN_AGENT_TAB || current !== write.labelAtWrite))
      ) {
        writes.delete(agentId);
      } else if (write.holdUntil > now) {
        heldAgentIds.add(agentId);
      }
    }
    return heldAgentIds;
  }

  function nextAgentId(label: string): string | null {
    const tabs = deps.getTabs();
    const heldAgentIds = pruneWrites(tabs, label);
    const [agentId] = getAgentTabsNeedingOpenLabel({
      tabs,
      getAgent: deps.getAgent,
      label,
      pendingAgentIds: heldAgentIds,
    });
    return agentId ?? null;
  }

  async function writeLabel(agentId: string, label: string, isCurrent: () => boolean) {
    const write = writes.get(agentId) ?? {
      failures: 0,
      unconfirmedWrites: 0,
      holdUntil: 0,
      labelAtWrite: undefined,
    };
    const agent = deps.getAgent(agentId);
    write.labelAtWrite = agent?.labels[label];
    let holdMs: number;
    try {
      sendingAgentId = agentId;
      await deps.updateAgent(agentId, label, agent ? openTabValue(agent) : OPEN_AGENT_TAB);
      write.failures = 0;
      write.unconfirmedWrites += 1;
      holdMs = backoff(
        UNCONFIRMED_WRITE_RETRY_MS,
        UNCONFIRMED_WRITE_RETRY_MAX_MS,
        write.unconfirmedWrites,
      );
    } catch (error) {
      deps.warn("[OpenAgentTabLabels] Failed to mark open subagent tab", { error, agentId });
      write.failures += 1;
      holdMs = backoff(FAILED_WRITE_RETRY_MS, FAILED_WRITE_RETRY_MAX_MS, write.failures);
    }
    if (isCurrent()) {
      sendingAgentId = null;
      write.holdUntil = Date.now() + holdMs;
      writes.set(agentId, write);
    }
  }

  // One pass: writes the label for every open tab that needs it now, one at a time.
  async function writePass(isCurrent: () => boolean): Promise<void> {
    let label: string;
    try {
      label = await deps.resolveLabel();
    } catch (error) {
      deps.warn("[OpenAgentTabLabels] Failed to resolve client ID", { error });
      if (isCurrent()) {
        labelRetryAt = Date.now() + FAILED_WRITE_RETRY_MS;
      }
      return;
    }
    if (isCurrent()) {
      resolvedLabel = label;
    }
    while (isCurrent()) {
      const agentId = nextAgentId(label);
      if (!agentId) {
        return;
      }
      await writeLabel(agentId, label, isCurrent);
    }
  }

  async function drain(isCurrent: () => boolean): Promise<void> {
    do {
      rerun = false;
      await writePass(isCurrent);
    } while (rerun && isCurrent());
    if (isCurrent()) {
      running = false;
      scheduleWake();
    }
  }

  function trigger(): void {
    if (disposed) {
      return;
    }
    if (running) {
      rerun = true;
      return;
    }
    running = true;
    labelRetryAt = null;
    const drainGeneration = generation;
    void drain(() => drainGeneration === generation);
  }

  function sync(): void {
    if (disposed || writes.size === 0) {
      return;
    }
    pruneWrites(deps.getTabs(), resolvedLabel);
    if (!running) {
      scheduleWake();
    }
  }

  function reset(): void {
    generation += 1;
    running = false;
    rerun = false;
    labelRetryAt = null;
    resolvedLabel = null;
    sendingAgentId = null;
    writes.clear();
    clearWake();
  }

  return {
    trigger,
    sync,
    reset,
    wasSent: (agentId) => sendingAgentId === agentId || writes.has(agentId),
    dispose() {
      disposed = true;
      reset();
    },
  };
}
