import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { getFinishedHelperTabLabel, OPEN_AGENT_TAB } from "@getpaseo/protocol/agent-labels";
import type { Agent } from "@/stores/session-store";
import type { WorkspaceTab } from "@/workspace-tabs/model";

/** Tabs by the server their threads run on. A workspace also shows threads of its environments. */
export function groupTabsByExecutionServer(
  tabs: WorkspaceTab[],
  workspaceServerId: string,
): Map<string, WorkspaceTab[]> {
  const groups = new Map<string, WorkspaceTab[]>();
  for (const tab of tabs) {
    const serverId = tab.target.environment?.serverId ?? workspaceServerId;
    const group = groups.get(serverId);
    if (group) group.push(tab);
    else groups.set(serverId, [tab]);
  }
  return groups;
}

/**
 * The open-tab label is always the same, so a daemon of any version protects the thread. A second
 * one says that looking at a finished helper does not list it again. It goes once the thread is
 * listed.
 */
function labelsForOpenTab(
  agent: Agent | null | undefined,
  label: string,
  hidesFinishedHelpers: boolean,
): Record<string, string> {
  const labels = { [label]: OPEN_AGENT_TAB };
  const helperLabel = getFinishedHelperTabLabel(label);
  if (agent?.finishedHelperSince && hidesFinishedHelpers) labels[helperLabel] = OPEN_AGENT_TAB;
  else if (agent?.labels[helperLabel] === OPEN_AGENT_TAB) labels[helperLabel] = "false";
  return labels;
}

function needsLabels(agent: Agent, label: string): boolean {
  if (agent.labels[label] !== OPEN_AGENT_TAB) return true;
  return (
    !agent.finishedHelperSince && agent.labels[getFinishedHelperTabLabel(label)] === OPEN_AGENT_TAB
  );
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
      needsLabels(agent, input.label) &&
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
  /** A write may have reached the server, and the thread does not show it yet. */
  wasSent: boolean;
}): Promise<void> {
  const { agent, client, resolveLabel, wasSent } = input;
  if (!agent) return;
  if (agent.parentAgentId) {
    const label = await resolveLabel();
    if (!wasSent && agent.labels[label] !== OPEN_AGENT_TAB) return;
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
    if (agent.labels[label] !== OPEN_AGENT_TAB) return;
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
  // What the store showed when the write was sent.
  shownAtWrite: string;
}

export interface OpenTabLabelWriter {
  // Asks for a pass over the open tabs. Never starts a second loop.
  trigger(): void;
  // Drops holds for closed or confirmed tabs and cancels unneeded wake timers.
  sync(): void;
  // Forgets every backoff, for example when the client changes.
  reset(): void;
  // Whether a write for this agent may have reached the server and the store does not show it yet.
  // A write that was never tried because there was no connection is not one.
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
  /** Whether there is a connection. Without one nothing is tried; call `trigger` once there is. */
  canSend: () => boolean;
  /** Whether the server says now that it hides finished helpers. A cached thread does not. */
  hidesFinishedHelpers: () => boolean;
  updateAgent: (agentId: string, labels: Record<string, string>) => Promise<void>;
  warn: (message: string, context: Record<string, unknown>) => void;
}): OpenTabLabelWriter {
  const writes = new Map<string, OpenTabLabelWriteState>();
  /** By thread, what the store showed before the first write that nobody has seen arrive. */
  const maybeSent = new Map<string, string>();
  let generation = 0;
  let running = false;
  let rerun = false;
  let disposed = false;
  let labelRetryAt: number | null = null;
  let resolvedLabel: string | null = null;
  let wakeTimer: ReturnType<typeof setTimeout> | null = null;

  function clearWake(): void {
    if (wakeTimer) {
      clearTimeout(wakeTimer);
      wakeTimer = null;
    }
  }

  function shownNow(agentId: string, label: string): string {
    const labels = deps.getAgent(agentId)?.labels;
    return `${labels?.[label]} ${labels?.[getFinishedHelperTabLabel(label)]}`;
  }

  function scheduleWake(): void {
    clearWake();
    if (!deps.canSend()) return;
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
    // A label that changed since the write (confirmed, or cleared by closing the tab) ends the
    // hold: the write it was waiting on has been seen.
    const isOver = (agentId: string, shown: string) =>
      !openAgentIds.has(agentId) || (label !== null && shownNow(agentId, label) !== shown);
    for (const [agentId, shown] of maybeSent) {
      if (isOver(agentId, shown)) maybeSent.delete(agentId);
    }
    for (const [agentId, write] of writes) {
      if (isOver(agentId, write.shownAtWrite)) {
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
      shownAtWrite: "",
    };
    write.shownAtWrite = shownNow(agentId, label);
    if (!maybeSent.has(agentId)) maybeSent.set(agentId, write.shownAtWrite);
    let holdMs: number;
    try {
      await deps.updateAgent(
        agentId,
        labelsForOpenTab(deps.getAgent(agentId), label, deps.hidesFinishedHelpers()),
      );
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
    while (isCurrent() && deps.canSend()) {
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
    if (disposed || (writes.size === 0 && maybeSent.size === 0)) {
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
    writes.clear();
    clearWake();
  }

  return {
    trigger,
    sync,
    reset,
    wasSent: (agentId) => maybeSent.has(agentId),
    dispose() {
      disposed = true;
      reset();
    },
  };
}

type OpenTabLabelClient = Pick<
  DaemonClient,
  "isConnected" | "subscribeConnectionStatus" | "updateAgent"
>;

export interface OpenTabLabelHosts {
  /** The open tabs of one workspace screen, by the server their threads run on. */
  setTabs(
    screen: symbol,
    groups: ReadonlyMap<string, { client: OpenTabLabelClient | null; tabs: WorkspaceTab[] }>,
  ): void;
  wasSent(serverId: string, agentId: string): boolean;
}

interface LabelHost {
  writer: OpenTabLabelWriter;
  client: OpenTabLabelClient | null;
  tabsByScreen: Map<symbol, WorkspaceTab[]>;
  unsubscribe: () => void;
}

/** One writer for each server, shared by every mounted workspace screen. */
export function createOpenTabLabelHosts(deps: {
  getAgent: (serverId: string, agentId: string) => Agent | null | undefined;
  hidesFinishedHelpers: (serverId: string) => boolean;
  resolveLabel: () => Promise<string>;
  warn: (message: string, context: Record<string, unknown>) => void;
}): OpenTabLabelHosts {
  const hosts = new Map<string, LabelHost>();

  function openHost(serverId: string): LabelHost {
    const known = hosts.get(serverId);
    if (known) return known;
    const tabsByScreen = new Map<symbol, WorkspaceTab[]>();
    const host: LabelHost = {
      client: null,
      tabsByScreen,
      unsubscribe: () => {},
      writer: createOpenTabLabelWriter({
        getTabs: () => [...tabsByScreen.values()].flat(),
        getAgent: (agentId) => deps.getAgent(serverId, agentId),
        resolveLabel: deps.resolveLabel,
        canSend: () => host.client?.isConnected === true,
        hidesFinishedHelpers: () => deps.hidesFinishedHelpers(serverId),
        updateAgent: async (agentId, labels) => host.client?.updateAgent(agentId, { labels }),
        warn: deps.warn,
      }),
    };
    hosts.set(serverId, host);
    return host;
  }

  function setClient(host: LabelHost, client: OpenTabLabelClient | null): void {
    if (host.client === client) return;
    host.unsubscribe();
    host.client = client;
    host.writer.reset();
    host.unsubscribe =
      client?.subscribeConnectionStatus(({ status }) => {
        if (status === "connected") host.writer.trigger();
      }) ?? (() => {});
  }

  return {
    setTabs(screen, groups) {
      for (const [serverId, host] of hosts) {
        if (groups.has(serverId) || !host.tabsByScreen.delete(screen)) continue;
        if (host.tabsByScreen.size > 0) {
          host.writer.sync();
          continue;
        }
        host.unsubscribe();
        host.writer.dispose();
        hosts.delete(serverId);
      }
      for (const [serverId, { client, tabs }] of groups) {
        const host = openHost(serverId);
        host.tabsByScreen.set(screen, tabs);
        setClient(host, client);
        host.writer.sync();
        host.writer.trigger();
      }
    },
    wasSent: (serverId, agentId) => hosts.get(serverId)?.writer.wasSent(agentId) ?? false,
  };
}
