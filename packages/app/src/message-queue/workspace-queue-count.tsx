import { useEffect } from "react";
import { useFetchQueries } from "@/data/query";
import { useShallow } from "zustand/shallow";
import { useSessionStore } from "@/stores/session-store";
import { useHostRuntimeIsConnected } from "@/runtime/host-runtime";

import { SidebarCountBadge } from "@/components/sidebar/sidebar-count-badge";
import { recordedWorkspaceAgentIds } from "@/utils/workspace-agent-membership";
import { messageQueueKey, readSharedQueue, watchSharedQueue } from "./runtime";

const ignoreSubscriptionError = () => {};
const NO_AGENT_IDS: readonly string[] = [];

type SessionSnapshot = ReturnType<typeof useSessionStore.getState>["sessions"][string] | undefined;

export function selectSnapshotWorkspaceQueueCount(
  session: SessionSnapshot,
  workspaceId: string,
): number {
  if (
    !session?.serverInfo?.features?.durableMessageQueue ||
    session.serverInfo.features.agentSnapshotBadgeCounts !== true
  ) {
    return 0;
  }
  let total = 0;
  for (const agentId of recordedWorkspaceAgentIds(session.agents, workspaceId)) {
    total += session.agents.get(agentId)?.queuedMessageCount ?? 0;
  }
  return total;
}

// COMPAT(agentSnapshotBadgeCounts): added 2026-12-15, remove fallback after 2027-06-15
// once daemon floor advertises agentSnapshotBadgeCounts.
export function selectLegacyWorkspaceQueueAgentIds(
  session: SessionSnapshot,
  workspaceId: string,
): readonly string[] {
  if (!session?.serverInfo?.features?.durableMessageQueue) return NO_AGENT_IDS;
  if (session.serverInfo.features.agentSnapshotBadgeCounts === true) return NO_AGENT_IDS;
  // Shared with every other row on this host. A queue stays with the workspace its thread
  // is recorded in, never the one a child is shown under; see workspace-agent-membership.
  return recordedWorkspaceAgentIds(session.agents, workspaceId);
}

export function useWorkspaceQueueCount(serverId: string, workspaceId: string): number {
  const connected = useHostRuntimeIsConnected(serverId);
  const badgeCountsSupported = useSessionStore(
    (state) => state.sessions[serverId]?.serverInfo?.features?.agentSnapshotBadgeCounts === true,
  );
  const snapshotCount = useSessionStore((state) =>
    selectSnapshotWorkspaceQueueCount(state.sessions[serverId], workspaceId),
  );
  const agentIds = useSessionStore(
    useShallow((state) =>
      selectLegacyWorkspaceQueueAgentIds(state.sessions[serverId], workspaceId),
    ),
  );
  // Observe every task in the row on older daemons without snapshot badge counts, including
  // tasks that have never been opened on this device.
  useEffect(() => {
    if (!connected || badgeCountsSupported || agentIds.length === 0) return;
    const release = agentIds.map((id) => watchSharedQueue(serverId, id, ignoreSubscriptionError));
    return () => release.forEach((stop) => stop());
  }, [agentIds, badgeCountsSupported, connected, serverId]);
  const queues = useFetchQueries(
    agentIds.map((agentId) => ({
      dataShape: "value",
      queryKey: messageQueueKey(serverId, agentId),
      queryFn: () => readSharedQueue(serverId, agentId),
      enabled: connected && !badgeCountsSupported,
      staleTimeMs: 30_000,
      retry: false,
    })),
  );
  if (badgeCountsSupported) return snapshotCount;
  return queues.reduce((total, queue) => total + (queue.data?.items.length ?? 0), 0);
}

export function QueueCountBadge({ count, testID }: { count: number; testID?: string }) {
  if (!count) return null;
  return (
    <SidebarCountBadge
      label={`Q${count}`}
      accessibilityLabel={`${count} queued messages`}
      testID={testID}
    />
  );
}

export function WorkspaceQueueCount({
  serverId,
  workspaceId,
}: {
  serverId: string;
  workspaceId: string;
}) {
  const count = useWorkspaceQueueCount(serverId, workspaceId);
  return (
    <QueueCountBadge count={count} testID={`workspace-queue-count-${serverId}-${workspaceId}`} />
  );
}
