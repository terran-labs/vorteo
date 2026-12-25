import { useMemo } from "react";
import { useShallow } from "zustand/shallow";
import { useIsDockedChrome } from "@/appearance/shape";
import type { SidebarWorkspaceEntry } from "@/hooks/sidebar-workspaces-view-model";
import { workspaceRowState } from "@/hooks/sidebar-status-view-model";
import { selectPendingArchiveAgentIds, usePendingArchiveState } from "@/hooks/use-archive-agent";
import { useSessionStore, type Agent } from "@/stores/session-store";
import type { SidebarStatusKeyState } from "@/utils/sidebar-agent-state";
import { reportsFinishedTerminals } from "@/workspace-status";

const NO_AGENTS: ReadonlyMap<string, Agent> = new Map();
const NO_ENTRIES: SidebarWorkspaceEntry[] = [];

/**
 * Every workspace's row state, by workspace key, for the list that groups by it. One subscription
 * for the whole list; it changes only when a workspace's state does. Empty while not `enabled`.
 */
export function useWorkspaceRowStates(
  workspaces: ReadonlyMap<string, SidebarWorkspaceEntry>,
  enabled: boolean,
): ReadonlyMap<string, SidebarStatusKeyState> {
  const entries = useMemo(
    () => (enabled ? [...workspaces.values()] : NO_ENTRIES),
    [enabled, workspaces],
  );
  const pendingState = usePendingArchiveState();
  const docked = useIsDockedChrome();
  const pendingByServer = useMemo(
    () =>
      new Map(
        entries.map(({ serverId }) => [
          serverId,
          selectPendingArchiveAgentIds(pendingState, serverId),
        ]),
      ),
    [entries, pendingState],
  );
  const states = useSessionStore(
    useShallow((state) =>
      entries.map((workspace) => {
        const session = state.sessions[workspace.serverId];
        return workspaceRowState({
          workspace,
          agents: session?.agents ?? NO_AGENTS,
          pendingArchive: pendingByServer.get(workspace.serverId),
          startedThreadsReadDone: !docked && reportsFinishedTerminals(session),
          terminalFinished: session?.workspaces.get(workspace.workspaceId)?.terminalFinished,
        });
      }),
    ),
  );
  return useMemo(
    () => new Map(entries.map((workspace, index) => [workspace.workspaceKey, states[index]])),
    [entries, states],
  );
}
