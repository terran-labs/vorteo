import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { getOpenAgentTabLabel } from "@getpaseo/protocol/agent-labels";
import { useEffect, useState } from "react";
import { type Agent, useSessionStore } from "@/stores/session-store";
import { getOrCreateClientId } from "@/utils/client-id";
import type { WorkspaceTab } from "@/workspace-tabs/model";
import {
  clearOpenTabLabel,
  createOpenTabLabelWriter,
  getAgentTabsNeedingOpenLabel,
  type OpenTabLabelWriter,
} from "./open-tab-labels";

const NO_PENDING_AGENT_IDS: ReadonlySet<string> = new Set();

interface HostLabelWriter {
  writer: OpenTabLabelWriter;
  client: DaemonClient;
  // Open tabs of every mounted workspace screen for the host, by hook instance.
  tabsByInstance: Map<symbol, WorkspaceTab[]>;
}

// One writer per host, shared by every mounted workspace screen.
const hostLabelWriters = new Map<string, HostLabelWriter>();

async function resolveOpenAgentTabLabel(): Promise<string> {
  return getOpenAgentTabLabel(await getOrCreateClientId());
}

function getStoredAgent(serverId: string, agentId: string): Agent | undefined {
  const session = useSessionStore.getState().sessions[serverId];
  return session?.agents.get(agentId) ?? session?.agentDetails.get(agentId);
}

/** Call before closing a thread's tab. See `clearOpenTabLabel` for which threads wait for it. */
export async function clearOpenAgentTabLabel(input: {
  client: DaemonClient | null | undefined;
  serverId: string;
  agentId: string;
}): Promise<void> {
  await clearOpenTabLabel({
    agent: getStoredAgent(input.serverId, input.agentId),
    client: input.client,
    resolveLabel: resolveOpenAgentTabLabel,
    wasSent: hostLabelWriters.get(input.serverId)?.writer.wasSent(input.agentId) ?? false,
  });
}

function acquireHostLabelWriter(serverId: string, client: DaemonClient): HostLabelWriter {
  const existing = hostLabelWriters.get(serverId);
  if (existing) {
    if (existing.client !== client) {
      existing.client = client;
      existing.writer.reset();
    }
    return existing;
  }
  const tabsByInstance = new Map<symbol, WorkspaceTab[]>();
  const host: HostLabelWriter = {
    client,
    tabsByInstance,
    writer: createOpenTabLabelWriter({
      getTabs: () => [...tabsByInstance.values()].flat(),
      getAgent: (agentId) => getStoredAgent(serverId, agentId),
      resolveLabel: resolveOpenAgentTabLabel,
      updateAgent: (agentId, label, value) =>
        host.client.updateAgent(agentId, { labels: { [label]: value } }),
      warn: (message, context) => console.warn(message, context),
    }),
  };
  hostLabelWriters.set(serverId, host);
  return host;
}

export function useOpenAgentTabLabels(input: {
  client: DaemonClient | null;
  serverId: string;
  tabs: WorkspaceTab[];
  enabled: boolean;
}): void {
  const { client, serverId, tabs, enabled } = input;
  const [instance] = useState(() => Symbol("open-agent-tab-labels"));
  const [label, setLabel] = useState<string | null>(null);
  // Changes only when the set of open tabs still needing the label changes, so an unrelated
  // agent update neither re-renders the host component nor wakes the writer.
  const unlabelledKey = useSessionStore((state) => {
    if (!enabled) {
      return "";
    }
    const session = state.sessions[serverId];
    return getAgentTabsNeedingOpenLabel({
      tabs,
      getAgent: (agentId) => session?.agents.get(agentId) ?? session?.agentDetails.get(agentId),
      // Until the label is known, every open sub-agent tab counts as needing it.
      label: label ?? "",
      pendingAgentIds: NO_PENDING_AGENT_IDS,
    }).join("\n");
  });

  useEffect(() => {
    let cancelled = false;
    // The writer warns about and retries a failed lookup; the key above only gets coarser.
    void (async () => {
      try {
        const resolved = await resolveOpenAgentTabLabel();
        if (!cancelled) {
          setLabel(resolved);
        }
      } catch {
        // Keep the coarser key.
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    if (!client || !enabled) {
      return;
    }
    const host = acquireHostLabelWriter(serverId, client);
    host.tabsByInstance.set(instance, []);
    return () => {
      host.tabsByInstance.delete(instance);
      if (host.tabsByInstance.size === 0 && hostLabelWriters.get(serverId) === host) {
        host.writer.dispose();
        hostLabelWriters.delete(serverId);
      } else {
        host.writer.sync();
      }
    };
  }, [client, enabled, instance, serverId]);

  useEffect(() => {
    const host = hostLabelWriters.get(serverId);
    if (!client || !enabled || !host) {
      return;
    }
    host.tabsByInstance.set(instance, tabs);
    host.writer.sync();
    if (unlabelledKey) {
      host.writer.trigger();
    }
  }, [client, enabled, instance, serverId, tabs, unlabelledKey]);
}
