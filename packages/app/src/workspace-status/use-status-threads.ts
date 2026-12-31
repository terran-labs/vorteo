import { useMemo } from "react";
import { shallow } from "zustand/shallow";
import { useIsDockedChrome } from "@/appearance/shape";
import type { SidebarWorkspaceEntry } from "@/hooks/sidebar-workspaces-view-model";
import { selectPendingArchiveAgentIds, usePendingArchiveState } from "@/hooks/use-archive-agent";
import { useSessionStore } from "@/stores/session-store";
import { reportsFinishedTerminals } from "@/workspace-status";
import { sameStatusThreads, workspaceStatusThreads, type StatusThread } from "./status-threads";

export type StatusThreadsByWorkspace = ReadonlyMap<string, readonly StatusThread[]>;

const NO_THREADS: StatusThreadsByWorkspace = new Map();
const NO_WORKSPACES: ReadonlyMap<string, SidebarWorkspaceEntry> = new Map();

type SessionStoreState = ReturnType<typeof useSessionStore.getState>;

interface StatusThreadsSelectorInput {
  workspaces: ReadonlyMap<string, SidebarWorkspaceEntry>;
  pendingArchiveByServer: ReadonlyMap<string, ReadonlySet<string>>;
  docked: boolean;
}

/**
 * Every write to the session store runs this, so it reads the threads again only when a Host's
 * session changed, and keeps each workspace's list while nothing drawn from it did.
 */
function statusThreadsSelector(input: StatusThreadsSelectorInput) {
  const serverIds = [...input.pendingArchiveByServer.keys()];
  let sources: readonly unknown[] | null = null;
  let threads = NO_THREADS;
  return (state: SessionStoreState): StatusThreadsByWorkspace => {
    const current = serverIds.flatMap((serverId) => {
      const session = state.sessions[serverId];
      return [session?.agents, session?.workspaces, reportsFinishedTerminals(session)];
    });
    if (sources !== null && shallow(sources, current)) return threads;
    sources = current;
    const next = new Map<string, readonly StatusThread[]>();
    for (const workspace of input.workspaces.values()) {
      const session = state.sessions[workspace.serverId];
      if (!session) continue;
      const listed = workspaceStatusThreads({
        workspace,
        agents: session.agents,
        pendingArchive: input.pendingArchiveByServer.get(workspace.serverId),
        startedThreadsReadDone: !input.docked && reportsFinishedTerminals(session),
        terminalFinished: session.workspaces.get(workspace.workspaceId)?.terminalFinished,
      });
      if (listed.length === 0) continue;
      const kept = threads.get(workspace.workspaceKey);
      next.set(workspace.workspaceKey, kept && sameStatusThreads(kept, listed) ? kept : listed);
    }
    if (!shallow(threads, next)) threads = next;
    return threads;
  };
}

/** The threads the status and recent views list, by the key of the workspace they run in. */
export function useStatusThreads(
  workspaces: ReadonlyMap<string, SidebarWorkspaceEntry>,
  enabled: boolean,
): StatusThreadsByWorkspace {
  const listed = enabled ? workspaces : NO_WORKSPACES;
  const pendingState = usePendingArchiveState();
  const docked = useIsDockedChrome();
  const select = useMemo(() => {
    const serverIds = new Set(Array.from(listed.values(), ({ serverId }) => serverId));
    const pendingArchiveByServer = new Map(
      Array.from(serverIds, (id) => [id, selectPendingArchiveAgentIds(pendingState, id)]),
    );
    return statusThreadsSelector({ workspaces: listed, pendingArchiveByServer, docked });
  }, [docked, listed, pendingState]);
  return useSessionStore(select);
}
