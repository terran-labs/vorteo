import { useCallback, useEffect, useMemo } from "react";
import type { ToolCallDetail } from "@getpaseo/protocol/agent-types";
import type { ProviderSubagentDescriptorPayload } from "@getpaseo/protocol/messages";
import { useOptionalPaneContext } from "@/panels/pane-context";
import { useSessionStore } from "@/stores/session-store";
import { refreshProviderSubagents, useProviderSubagentStore } from "./provider-store";

export interface ToolCallHelper {
  status: ProviderSubagentDescriptorPayload["status"];
  title: string | null;
  open: () => void;
}

/**
 * The provider helper a conversation's launch row started, so the row can show whether it is
 * still working and open its activity. Null for every other row and for helpers this host has
 * not listed.
 */
export function useToolCallHelper(input: {
  serverId: string | undefined;
  agentId: string;
  callId: string;
  detail: ToolCallDetail | undefined;
}): ToolCallHelper | null {
  const { serverId, agentId, callId, detail } = input;
  const launches = detail?.type === "sub_agent" && serverId !== undefined;
  const childSessionId = detail?.type === "sub_agent" ? detail.childSessionId : undefined;
  const pane = useOptionalPaneContext();
  const openPreferredTarget = pane?.openPreferredTarget;
  const client = useSessionStore((state) =>
    launches && state.sessions[serverId]?.serverInfo?.features?.providerSubagents === true
      ? (state.sessions[serverId]?.client ?? null)
      : null,
  );

  useEffect(() => {
    if (!client || !serverId) return;
    void refreshProviderSubagents(client, serverId, agentId).catch(() => undefined);
  }, [agentId, client, serverId]);

  const descriptor = useProviderSubagentStore((state) => {
    if (!launches) return null;
    const prefix = `${serverId}\0${agentId}\0`;
    for (const [key, candidate] of state.descriptors) {
      if (!key.startsWith(prefix)) continue;
      if (candidate.toolCallId === callId || candidate.id === childSessionId) return candidate;
    }
    return null;
  });

  const subagentId = descriptor?.id;
  const open = useCallback(() => {
    if (!subagentId) return;
    openPreferredTarget?.(
      { kind: "provider_subagent", parentAgentId: agentId, subagentId },
      "subagents",
    );
  }, [agentId, openPreferredTarget, subagentId]);

  return useMemo(
    () =>
      descriptor && openPreferredTarget
        ? { status: descriptor.status, title: descriptor.title, open }
        : null,
    [descriptor, open, openPreferredTarget],
  );
}
