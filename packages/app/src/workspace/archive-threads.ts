import {
  drawnThreadFolderPath,
  readTreeState,
  treeFolderIdForSpace,
  type TreeState,
} from "@/folders-view/model/tree-wire";
import { useSidebarFolderStore } from "@/sidebar-folders/store";
import { useSessionStore, type Agent, type SessionState } from "@/stores/session-store";
import { resolveWorkspaceProjectViewKey } from "@/styles/project-colors";
import {
  workspacesArchivedWith,
  type WorkspaceEnvironmentReference,
} from "@/task-environments/workspaces";
import { recordedWorkspaceAgents } from "@/utils/workspace-agent-membership";

/** What archiving a Space does to its threads, wherever they are filed. */
export interface SpaceArchiveThreads {
  count: number;
  /** Threads the sidebar shows outside the Space's own folder: in another one, or at the top. */
  elsewhere: number;
  running: number;
}

type ArchiveSession = Pick<SessionState, "agents" | "hasHydratedAgents" | "workspaces">;

interface HomeFolder {
  /** Where the Space's threads show when nobody filed them; null is the top. */
  id: string | null;
  /** Folders inside the Space's own folder belong to it. Those inside a Project's do not. */
  holdsSubfolders: boolean;
}

function homeFolderOf(
  { serverId, workspaceId }: WorkspaceEnvironmentReference,
  projectKey: string | null,
  tree: TreeState,
): HomeFolder {
  const path = drawnThreadFolderPath(
    { serverId, spaceId: workspaceId, projectKey, labels: null },
    tree,
  );
  const id = path.at(-1) ?? null;
  return { id, holdsSubfolders: id === treeFolderIdForSpace(serverId, workspaceId) };
}

function isAtHome(path: readonly string[], homes: readonly HomeFolder[]): boolean {
  const folderId = path.at(-1) ?? null;
  return homes.some(
    ({ id, holdsSubfolders }) =>
      id === folderId || (holdsSubfolders && id !== null && path.includes(id)),
  );
}

function hasOpenTurn(agent: Agent): boolean {
  return (
    agent.status === "running" || agent.status === "initializing" || agent.turn.phase === "open"
  );
}

/**
 * The threads that go when a Space is archived: its own and those of the environments archived
 * with it, also those drawn under the thread that started them. "unknown" while a daemon has not
 * sent them all.
 */
export function countSpaceArchiveThreads(
  sessions: Record<string, ArchiveSession | undefined>,
  tree: TreeState,
  space: WorkspaceEnvironmentReference,
): SpaceArchiveThreads | "unknown" {
  const members = workspacesArchivedWith(sessions, space).map((reference) => {
    const session = sessions[reference.serverId];
    const workspace = session?.workspaces.get(reference.workspaceId);
    const projectKey = workspace
      ? resolveWorkspaceProjectViewKey(reference.serverId, workspace)
      : null;
    return { reference, session, projectKey, home: homeFolderOf(reference, projectKey, tree) };
  });
  const homes = members.map((member) => member.home);
  const threads: SpaceArchiveThreads = { count: 0, elsewhere: 0, running: 0 };
  for (const { reference, session, projectKey } of members) {
    if (!session?.hasHydratedAgents) return "unknown";
    const { serverId, workspaceId } = reference;
    for (const agent of recordedWorkspaceAgents(session.agents, workspaceId)) {
      const path = drawnThreadFolderPath(
        { serverId, spaceId: workspaceId, projectKey, labels: agent.labels },
        tree,
      );
      threads.count += 1;
      if (!isAtHome(path, homes)) threads.elsewhere += 1;
      if (hasOpenTurn(agent)) threads.running += 1;
    }
  }
  return threads;
}

export function readSpaceArchiveThreads(
  space: WorkspaceEnvironmentReference,
): SpaceArchiveThreads | "unknown" {
  return countSpaceArchiveThreads(
    useSessionStore.getState().sessions,
    readTreeState(useSidebarFolderStore.getState()),
    space,
  );
}
