import {
  buildWorkspaceStructureProjects,
  createProjectViewKey,
} from "@/projects/workspace-structure";
import type { ProjectDescriptor, WorkspaceDescriptor } from "@/stores/session-store";
import type { MigratingProject } from "./project-migration";

/** A project as `project.list_archived` answers it. */
export interface ArchivedProject {
  projectId: string;
  projectKey: string | null;
  name: string;
  rootPath: string;
  archivedAt: string;
  internal: boolean;
}

export interface MigratingDaemon {
  serverId: string;
  projectsRoot: string | null;
  projects: readonly ProjectDescriptor[];
  workspaces: readonly WorkspaceDescriptor[];
  archived: readonly ArchivedProject[];
}

/** Vorteo's own record on a machine, which stays a project. */
const SYSTEM_KEY_PREFIX = "system:";

/** Set-up makes no folder for Factory's own work, so a project that holds nothing else has none. */
function isFactoryOnly(workspaces: readonly WorkspaceDescriptor[]): boolean {
  return workspaces.length > 0 && workspaces.every((workspace) => workspace.factoryMembership);
}

/**
 * Every project of every machine, live and archived, under the key its folder is named by. A live
 * project takes the key the sidebar shows it under. An archived one takes the key a live copy on
 * another machine has, and is told apart by its own id where live projects share its stored key.
 */
export function gatherMigratingProjects(daemons: readonly MigratingDaemon[]): MigratingProject[] {
  const structure = buildWorkspaceStructureProjects({ sessions: [...daemons] });
  const viewByProject = new Map(
    structure.flatMap((view) =>
      view.hosts.map((host) => [JSON.stringify([host.serverId, host.projectId]), view] as const),
    ),
  );
  const sharedViewKeys = new Map<string, string>();
  const live = daemons.flatMap(({ serverId, projects, workspaces }) =>
    projects.map((project): MigratingProject => {
      const view = viewByProject.get(JSON.stringify([serverId, project.projectId]));
      const ownKey = project.projectKey ?? null;
      const key =
        view?.viewKey ??
        ownKey ??
        createProjectViewKey({ kind: "placement", serverId, projectId: project.projectId });
      if (view && ownKey !== null && view.viewKey === view.projectKey)
        sharedViewKeys.set(ownKey, view.viewKey);
      return {
        serverId,
        key,
        name: view?.projectName ?? project.projectCustomName ?? project.projectDisplayName,
        directory: project.projectRootPath,
        archivedAt: null,
        internal:
          ownKey?.startsWith(SYSTEM_KEY_PREFIX) === true ||
          isFactoryOnly(workspaces.filter((entry) => entry.projectId === project.projectId)),
      };
    }),
  );
  const archived = daemons.flatMap(({ serverId, projects, archived: records }) =>
    records.map((record): MigratingProject => {
      const { projectKey } = record;
      const sharedHere = projects.filter((project) => project.projectKey === projectKey).length > 1;
      return {
        serverId,
        key:
          projectKey === null || sharedHere
            ? createProjectViewKey({ kind: "placement", serverId, projectId: record.projectId })
            : (sharedViewKeys.get(projectKey) ?? projectKey),
        name: record.name,
        directory: record.rootPath,
        archivedAt: record.archivedAt,
        internal: record.internal,
      };
    }),
  );
  return [...live, ...archived];
}
