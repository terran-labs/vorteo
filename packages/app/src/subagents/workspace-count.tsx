import { useEffect } from "react";
import { useShallow } from "zustand/shallow";
import { useSessionStore } from "@/stores/session-store";
import { usePendingArchiveAgentIds, usePendingArchiveState } from "@/hooks/use-archive-agent";
import { presentedWorkspaceAgentIds } from "@/utils/workspace-agent-membership";
import { CountBadge } from "@/components/ui/count-badge";
import { countActiveManagedSubagents, countActiveProviderSubagentsForParent } from "./select";
import { refreshProviderSubagents, useProviderSubagentStore } from "./provider-store";

const NO_PARENTS: readonly string[] = [];

type SessionSnapshot = ReturnType<typeof useSessionStore.getState>["sessions"][string] | undefined;

export function selectSnapshotWorkspaceProviderSubagentCount(
  session: SessionSnapshot,
  parents: readonly string[],
): number {
  if (
    !session ||
    session.serverInfo?.features?.providerSubagents !== true ||
    session.serverInfo?.features?.agentSnapshotBadgeCounts !== true
  ) {
    return 0;
  }
  let count = 0;
  for (const parentAgentId of parents) {
    count += session.agents.get(parentAgentId)?.activeProviderSubagentCount ?? 0;
  }
  return count;
}

// COMPAT(agentSnapshotBadgeCounts): added 2026-12-15, remove fallback after 2027-06-15
// once daemon floor advertises agentSnapshotBadgeCounts.
export function shouldFetchLegacyWorkspaceProviderSubagents(session: SessionSnapshot): boolean {
  return (
    session?.serverInfo?.features?.providerSubagents === true &&
    session.serverInfo.features.agentSnapshotBadgeCounts !== true
  );
}

export function useWorkspaceSubagentCount(serverId: string, workspaceId: string): number {
  const pending = usePendingArchiveAgentIds(serverId);
  const pendingArchive = usePendingArchiveState();
  const parents = useSessionStore(
    useShallow((state) => {
      const session = state.sessions[serverId];
      if (!session) return NO_PARENTS;
      // Shared with every other row on this host; see workspace-agent-membership.
      const shown = presentedWorkspaceAgentIds(
        session.agents,
        session.hasHydratedWorkspaces ? session.workspaces : undefined,
        workspaceId,
      );
      // A thread leaves the count while its archive is pending and returns if that is undone.
      return pending.size === 0 ? shown : shown.filter((agentId) => !pending.has(agentId));
    }),
  );
  const supported = useSessionStore(
    (state) => state.sessions[serverId]?.serverInfo?.features?.providerSubagents === true,
  );
  const badgeCountsSupported = useSessionStore(
    (state) => state.sessions[serverId]?.serverInfo?.features?.agentSnapshotBadgeCounts === true,
  );
  const nestingSupported = useSessionStore(
    (state) => state.sessions[serverId]?.serverInfo?.features?.providerSubagentNesting === true,
  );
  const client = useSessionStore((state) => state.sessions[serverId]?.client);
  // The sidebar counts work in progress; finished children remain available in their cards.
  const managedCount = useSessionStore((state) =>
    countActiveManagedSubagents(state, serverId, parents, pendingArchive),
  );
  const snapshotProviderCount = useSessionStore((state) =>
    selectSnapshotWorkspaceProviderSubagentCount(state.sessions[serverId], parents),
  );
  // COMPAT(agentSnapshotBadgeCounts): added 2026-12-15, remove fallback after 2027-06-15
  // once daemon floor advertises agentSnapshotBadgeCounts.
  // Subscribes to a number: a child's timeline event rewrites the provider store without
  // changing any count, and must not rebuild rows or wake this workspace row.
  const legacyProviderCount = useProviderSubagentStore((state) => {
    if (badgeCountsSupported) return 0;
    let count = 0;
    for (const parentAgentId of parents)
      count += countActiveProviderSubagentsForParent(
        state,
        { serverId, parentAgentId },
        supported,
        nestingSupported,
      );
    return count;
  });
  useEffect(() => {
    if (!client || !supported || badgeCountsSupported) return;
    for (const parent of parents)
      void refreshProviderSubagents(client, serverId, parent).catch(() => undefined);
  }, [badgeCountsSupported, client, supported, serverId, parents]);
  return managedCount + (badgeCountsSupported ? snapshotProviderCount : legacyProviderCount);
}

export function SubagentCountBadge({ count, testID }: { count: number; testID?: string }) {
  if (!count) return null;
  return (
    <CountBadge
      label={`A${count}`}
      accessibilityLabel={`${count} active subagent${count === 1 ? "" : "s"}`}
      testID={testID}
    />
  );
}

export function WorkspaceSubagentCount({
  serverId,
  workspaceId,
}: {
  serverId: string;
  workspaceId: string;
}) {
  const count = useWorkspaceSubagentCount(serverId, workspaceId);
  return (
    <SubagentCountBadge
      count={count}
      testID={`workspace-subagent-count-${serverId}-${workspaceId}`}
    />
  );
}
