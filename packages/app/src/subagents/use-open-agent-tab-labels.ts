import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { getOpenAgentTabLabel } from "@getpaseo/protocol/agent-labels";
import { useEffect, useMemo, useState } from "react";
import { useShallow } from "zustand/shallow";
import { selectHostFeature } from "@/runtime/host-features";
import { type Agent, useSessionStore } from "@/stores/session-store";
import { getOrCreateClientId } from "@/utils/client-id";
import type { WorkspaceTab } from "@/workspace-tabs/model";
import {
  clearOpenTabLabel,
  createOpenTabLabelHosts,
  getAgentTabsNeedingOpenLabel,
  groupTabsByExecutionServer,
} from "./open-tab-labels";

const NO_PENDING_AGENT_IDS: ReadonlySet<string> = new Set();

async function resolveOpenAgentTabLabel(): Promise<string> {
  return getOpenAgentTabLabel(await getOrCreateClientId());
}

function getStoredAgent(serverId: string, agentId: string): Agent | undefined {
  const session = useSessionStore.getState().sessions[serverId];
  return session?.agents.get(agentId) ?? session?.agentDetails.get(agentId);
}

const labelHosts = createOpenTabLabelHosts({
  getAgent: getStoredAgent,
  hidesFinishedHelpers: (serverId) =>
    selectHostFeature(useSessionStore.getState(), serverId, "finishedHelpers"),
  resolveLabel: resolveOpenAgentTabLabel,
  warn: (message, context) => console.warn(message, context),
});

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
    wasSent: labelHosts.wasSent(input.serverId, input.agentId),
  });
}

/** `serverId` is the workspace's own. A tab may name another server that runs its thread. */
export function useOpenAgentTabLabels(input: {
  serverId: string;
  tabs: WorkspaceTab[];
  enabled: boolean;
}): void {
  const { serverId, tabs, enabled } = input;
  const [screen] = useState(() => Symbol("open-agent-tab-labels"));
  const [label, setLabel] = useState<string | null>(null);
  const tabsByServer = useMemo(() => groupTabsByExecutionServer(tabs, serverId), [tabs, serverId]);
  const clients = useSessionStore(
    useShallow((state) =>
      Array.from(tabsByServer.keys(), (id) => state.sessions[id]?.client ?? null),
    ),
  );
  // Changes only when the set of open tabs still needing the label changes, so an unrelated
  // agent update neither re-renders the host component nor wakes the writer.
  const unlabelledKey = useSessionStore((state) => {
    if (!enabled) {
      return "";
    }
    return Array.from(tabsByServer, ([id, serverTabs]) => {
      const session = state.sessions[id];
      return getAgentTabsNeedingOpenLabel({
        tabs: serverTabs,
        getAgent: (agentId) => session?.agents.get(agentId) ?? session?.agentDetails.get(agentId),
        // Until the label is known, every open sub-agent tab counts as needing it.
        label: label ?? "",
        pendingAgentIds: NO_PENDING_AGENT_IDS,
      }).join("\n");
    }).join("\n\n");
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
    const groups = enabled
      ? Array.from(
          tabsByServer,
          ([id, serverTabs], at) =>
            [id, { client: clients[at] ?? null, tabs: serverTabs }] as const,
        )
      : [];
    labelHosts.setTabs(screen, new Map(groups));
  }, [clients, enabled, screen, tabsByServer, unlabelledKey]);

  useEffect(() => () => labelHosts.setTabs(screen, new Map()), [screen]);
}
