import { isOwnerSpace } from "@/folders-view/start/owner-directories";
import type { SetupProject, SetupSpace } from "@/folders-view/model/setup";
import { buildWorkspaceStructureProjects } from "@/projects/workspace-structure";
import type { ProjectDescriptor, WorkspaceDescriptor } from "@/stores/session-store";

export interface RawDaemon {
  serverId: string;
  projectsRoot?: string | null;
  projects: Iterable<ProjectDescriptor>;
  workspaces: Iterable<WorkspaceDescriptor>;
}

interface SetupInput {
  serverId: string;
  daemons: readonly RawDaemon[];
  offlineServerIds?: ReadonlySet<string>;
}

interface SetupProjection {
  projects: SetupProject[];
  spaces: SetupSpace[];
}

export function setupInputForDaemon({
  serverId,
  daemons,
  offlineServerIds,
}: SetupInput): SetupProjection | null {
  const daemon = daemons.find((entry) => entry.serverId === serverId);
  if (!daemon) return { projects: [], spaces: [] };

  const allWorkspaces = Array.from(daemon.workspaces);
  const workspaces = allWorkspaces.filter(isOwnerSpace);
  for (const workspace of workspaces) {
    const owner = workspace.projectMembership?.environmentOwner;
    if (owner && offlineServerIds?.has(owner.serverId)) return null;
  }
  const sessions = daemons.map((entry) =>
    entry === daemon ? { ...entry, workspaces: allWorkspaces } : entry,
  );
  const structure = buildWorkspaceStructureProjects({ sessions });
  const projectBySpace = new Map(
    structure.flatMap((project) => project.workspaceKeys.map((key) => [key, project] as const)),
  );
  const projects = new Map<string, SetupProject>();
  const spaces: SetupSpace[] = [];
  for (const workspace of workspaces) {
    const project = projectBySpace.get(`${serverId}:${workspace.id}`);
    if (!project) continue;

    const { viewKey, projectName } = project;
    spaces.push({
      id: workspace.id,
      projectKey: viewKey,
      name: workspace.name,
      directory: workspace.workspaceDirectory,
      pinned: Boolean(workspace.pinnedAt),
    });
    if (!projects.has(viewKey)) {
      projects.set(viewKey, {
        key: viewKey,
        name: projectName,
        directory: workspace.projectRootPath,
      });
    }
  }

  // The set-up of a daemon with work in a Project makes its folder, with that work's directory; an
  // empty copy set up first would take the folder's id and leave that directory out.
  const workedElsewhere = new Set(
    daemons.flatMap((entry) =>
      entry === daemon
        ? []
        : [...entry.workspaces]
            .filter(isOwnerSpace)
            .map((workspace) => projectBySpace.get(`${entry.serverId}:${workspace.id}`)?.viewKey),
    ),
  );
  for (const project of projectsWithoutSpaces(daemon, allWorkspaces, projectBySpace)) {
    // A moved Space lists this Project under the Project it moved to as well, which has a folder.
    const view = structure.find(
      ({ viewKey, hosts }) =>
        !projects.has(viewKey) &&
        hosts.some((host) => host.serverId === serverId && host.projectId === project.projectId),
    );
    if (!view || workedElsewhere.has(view.viewKey)) continue;
    projects.set(view.viewKey, {
      key: view.viewKey,
      name: view.projectName,
      directory: project.projectRootPath,
    });
  }

  return { projects: [...projects.values()], spaces };
}

/**
 * The daemon's Projects that hold nothing, which the existing sidebar lists too: without a folder
 * they would be gone from the sidebar after an upgrade. A Project whose Spaces are only Factory's,
 * the system's, or shown on another daemon is not one of them.
 */
function projectsWithoutSpaces(
  daemon: RawDaemon,
  workspaces: readonly WorkspaceDescriptor[],
  projectBySpace: ReadonlyMap<string, unknown>,
): ProjectDescriptor[] {
  const taken = new Set(
    workspaces
      .filter(
        (workspace) =>
          workspace.factoryMembership ||
          workspace.projectSystem ||
          workspace.systemMembership ||
          !projectBySpace.has(`${daemon.serverId}:${workspace.id}`),
      )
      .map((workspace) => workspace.projectId),
  );
  return [...daemon.projects].filter((project) => !taken.has(project.projectId));
}
