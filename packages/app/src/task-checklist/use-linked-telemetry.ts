import { useEffect, useMemo, useState } from "react";
import { useShallow } from "zustand/shallow";
import type { AgentTaskItem } from "@getpaseo/protocol/agent-types";
import { useRetainedPanelActive } from "@/components/retained-panel";
import { useAppVisible } from "@/hooks/use-app-visible";
import { getUsagePercentage } from "@/components/context-window-meter.utils";
import { useSessionStore, type Agent } from "@/stores/session-store";
import {
  extractLinkedAgentId,
  formatProviderShortLabel,
  type LinkedAgentSnapshot,
} from "./monitor-model";

const CLOCK_TICK_MS = 30_000;

/**
 * Shared 30-second clock for live elapsed/idle readouts. Only ticks while the retained panel is
 * visible, the app is foregrounded, and at least one active timer needs updates.
 */
export function useElapsedClock(active: boolean): number {
  const panelActive = useRetainedPanelActive();
  const appVisible = useAppVisible();
  const running = active && panelActive && appVisible;
  const [nowMs, setNowMs] = useState(() => Date.now());

  useEffect(() => {
    if (!running) return;
    setNowMs(Date.now());
    const handle = setInterval(() => setNowMs(Date.now()), CLOCK_TICK_MS);
    return () => clearInterval(handle);
  }, [running]);

  return nowMs;
}

function classifyAgentStatus(agent: Agent): LinkedAgentSnapshot["status"] {
  if (agent.status === "error") return "error";
  if (agent.status === "running" || agent.turn.phase === "open") return "running";
  if (agent.pendingPermissions.length > 0) return "waiting";
  return "idle";
}

function snapshotFromAgent(agent: Agent): LinkedAgentSnapshot {
  const maxTokens = agent.lastUsage?.contextWindowMaxTokens ?? null;
  const usedTokens = agent.lastUsage?.contextWindowUsedTokens ?? null;
  const pct =
    maxTokens !== null && usedTokens !== null ? getUsagePercentage(maxTokens, usedTokens) : null;
  return {
    agentId: agent.id,
    title: agent.title,
    providerLabel: formatProviderShortLabel(agent.provider, agent.profile?.name),
    status: classifyAgentStatus(agent),
    contextPct: pct !== null ? Math.round(pct) : null,
    createdAtMs: agent.createdAt ? agent.createdAt.getTime() : null,
    lastActivityAtMs: agent.lastActivityAt ? agent.lastActivityAt.getTime() : null,
  };
}

/**
 * Centralized single-subscription lookup for every linked agent referenced by a checklist's tasks.
 * Collection rows receive plain snapshots rather than subscribing individually to the global store.
 */
export function useLinkedTaskAgents(
  serverId: string,
  tasks: readonly AgentTaskItem[],
): ReadonlyMap<string, LinkedAgentSnapshot> {
  const referencedIds = useMemo(() => {
    const ids: string[] = [];
    const seen = new Set<string>();
    for (const task of tasks) {
      const id = extractLinkedAgentId(task);
      if (id && !seen.has(id)) {
        seen.add(id);
        ids.push(id);
      }
    }
    return ids;
  }, [tasks]);

  const rawAgents = useSessionStore(
    useShallow((state) => {
      const session = state.sessions[serverId];
      if (!session || referencedIds.length === 0) return [];
      const found: Agent[] = [];
      for (const id of referencedIds) {
        const agent = session.agents.get(id) ?? session.agentDetails.get(id);
        if (agent) found.push(agent);
      }
      return found;
    }),
  );

  return useMemo(() => {
    const map = new Map<string, LinkedAgentSnapshot>();
    for (const agent of rawAgents) {
      map.set(agent.id, snapshotFromAgent(agent));
    }
    return map;
  }, [rawAgents]);
}
