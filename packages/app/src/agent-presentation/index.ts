import { isMigratedFromDevAgent } from "@getpaseo/protocol/agent-labels";
import { useShallow } from "zustand/shallow";
import { useProviderIcon } from "@/components/provider-icons";
import type { PanelDescriptor } from "@/panels/panel-registry";
import { useSessionStore, selectAgentTurnPresentation, type Agent } from "@/stores/session-store";
import { threadStatusState } from "@/utils/workspace-agent-activity";

function formatProviderLabel(provider: Agent["provider"]): string {
  if (!provider) {
    return "Agent";
  }
  return provider
    .split(/[-_\s]+/)
    .filter((part) => part.length > 0)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(" ");
}

export function resolveAgentLabel(title: string | null | undefined): string | null {
  if (typeof title !== "string") {
    return null;
  }
  const normalized = title.trim();
  if (!normalized) {
    return null;
  }
  if (normalized.toLowerCase() === "new agent") {
    return null;
  }
  return normalized;
}

/** A running Rewind keeps the tab active, also when the thread was opened from its details. */
export function isTabTurnActive(
  session: Parameters<typeof selectAgentTurnPresentation>[0],
  agent: { rewind?: unknown } | null,
  agentId: string,
): boolean {
  return Boolean(agent?.rewind) || selectAgentTurnPresentation(session, agentId).isActive;
}

export function useAgentDescriptor(
  target: { kind: "agent"; agentId: string },
  context: { serverId: string },
): PanelDescriptor {
  const descriptorState = useSessionStore(
    useShallow((state) => {
      const session = state.sessions[context.serverId];
      const agent =
        session?.agents?.get(target.agentId) ?? session?.agentDetails?.get(target.agentId) ?? null;
      return {
        provider: agent?.provider ?? "codex",
        title: agent?.title ?? null,
        // Only the resulting state is selected, so another thread's update redraws nothing here.
        statusBucket:
          session && agent
            ? threadStatusState(
                session.agents,
                agent,
                isTabTurnActive(session, agent, target.agentId),
              )
            : null,
        migratedFromDev: agent ? isMigratedFromDevAgent(agent) : false,
      };
    }),
  );
  const icon = useProviderIcon(descriptorState.provider, context.serverId);
  return buildAgentDescriptor({ ...descriptorState, icon });
}

export function buildAgentDescriptor(input: {
  provider: Agent["provider"];
  title: string | null;
  statusBucket: PanelDescriptor["statusBucket"];
  migratedFromDev?: boolean;
  icon: PanelDescriptor["icon"];
}): PanelDescriptor {
  const provider = input.provider;
  const label = resolveAgentLabel(input.title);
  const baseSubtitle = `${formatProviderLabel(provider)} agent`;
  const subtitle = input.migratedFromDev ? `Imported · ${baseSubtitle}` : baseSubtitle;
  const baseTooltip = label ?? baseSubtitle;
  const tooltip = input.migratedFromDev ? `${baseTooltip} (Imported conversation)` : baseTooltip;

  return {
    label: label ?? "",
    subtitle,
    tooltip,
    titleState: label ? "ready" : "loading",
    icon: input.icon,
    statusBucket: input.statusBucket,
  };
}
