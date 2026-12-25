import { folderPlaceChanges, folderPlacesOf, type FolderPlaceRecords } from "./folder-places";
import { treeFolderIdForProject, type TreePatch, type TreeState } from "./tree-wire";

/** A project as one machine stores it. */
export interface MigratingProject {
  serverId: string;
  /**
   * The project's view key from `buildWorkspaceStructureProjects`, not its stored `projectKey`:
   * the set-up names a project's folder by it, and it is one key for every machine it is on.
   */
  key: string;
  name: string;
  directory: string;
  archivedAt: string | null;
  /** Vorteo's own record, or Factory's. These stay projects and get no folder. */
  internal: boolean;
}

/**
 * What happens to one project on one machine.
 *
 * | Outcome           | When                                                              |
 * | ----------------- | ----------------------------------------------------------------- |
 * | `internal`        | Vorteo's or Factory's own record                                  |
 * | `has-folder`      | A folder already has this directory on this machine               |
 * | `add-directory`   | The project's folder is there without a directory on this machine |
 * | `other-directory` | The project's folder has another directory here; it is kept       |
 * | `folder-removed`  | The owner removed the project's folder; it is not made again      |
 * | `archived-copy`   | Archived here, while its folder or a live copy exists; left alone |
 * | `new-folder`      | No folder: one is made at the top                                 |
 * | `archived-folder` | No folder, and archived on every machine: one is made, archived   |
 */
export type ProjectOutcome =
  | "internal"
  | "has-folder"
  | "add-directory"
  | "other-directory"
  | "folder-removed"
  | "archived-copy"
  | "new-folder"
  | "archived-folder";

export interface ProjectMigrationPlan {
  /** One entry for every project given, in the order given. */
  outcomes: { project: MigratingProject; folderId: string | null; outcome: ProjectOutcome }[];
  /** To commit in order; empty when every project is accounted for already. */
  patches: TreePatch[];
}

const FOLDER_NAME_MAX_LENGTH = 200;

function folderName(project: MigratingProject): string {
  return (project.name.trim() || project.key).slice(0, FOLDER_NAME_MAX_LENGTH);
}

/**
 * Plans the one-time move of projects that no folder stands for. It reads and never writes: the
 * dry run shows `outcomes` and the real run commits `patches`, so both come from one plan. Project
 * and workspace records are untouched. A project's settings, icon and colour belong to its
 * directory and show through the folder's place, so none is copied. Planning again from the
 * result gives no patches.
 */
export function planProjectMigration(input: {
  tree: TreeState;
  projects: readonly MigratingProject[];
  at: string;
  editId: string;
}): ProjectMigrationPlan {
  const { tree, projects, at, editId } = input;
  const held = new Set(
    Object.keys(tree.treeFolders).flatMap((id) =>
      folderPlacesOf(tree, id).map((place) => JSON.stringify([place.serverId, place.path])),
    ),
  );
  const liveKeys = new Set(
    projects.filter((project) => project.archivedAt === null).map((project) => project.key),
  );
  const created: Record<string, TreeState["treeFolders"][string]> = {};
  const archived: NonNullable<TreePatch["treeArchived"]> = {};
  // Every directory given to a folder, by folder and machine; the first record for a machine wins.
  const given = new Map<string, Record<string, string>>();

  const outcomes = projects.map((project) => {
    const id = treeFolderIdForProject(project.key);
    const settle = (outcome: ProjectOutcome, folderId: string | null = id) => ({
      project,
      folderId,
      outcome,
    });
    if (project.internal) return settle("internal", null);
    if (held.has(JSON.stringify([project.serverId, project.directory])))
      return settle("has-folder", null);
    const exists = Object.hasOwn(tree.treeFolders, id);
    if (!exists && Object.hasOwn(tree.folderForward, id)) return settle("folder-removed", null);
    // An archived record never gives its old directory to a folder that is in use.
    const live = liveKeys.has(project.key);
    if (project.archivedAt !== null && (exists || live)) return settle("archived-copy");
    const places = given.get(id) ?? {};
    const taken =
      Object.hasOwn(places, project.serverId) ||
      (exists && folderPlacesOf(tree, id).some((place) => place.serverId === project.serverId));
    if (taken) return settle("other-directory");
    given.set(id, { ...places, [project.serverId]: project.directory });
    if (exists) return settle("add-directory");
    created[id] ??= { id, name: folderName(project), parentId: null, createdAt: at };
    if (live) return settle("new-folder");
    archived[id] = { at: project.archivedAt ?? at, threads: [] };
    return settle("archived-folder");
  });

  const records: FolderPlaceRecords = tree;
  const placed: TreePatch = {};
  for (const [id, places] of given) {
    const change = folderPlaceChanges(records, id, places);
    if (change?.folderPlaces)
      placed.folderPlaces = { ...placed.folderPlaces, ...change.folderPlaces };
    if (change?.folderPlacesByServer)
      placed.folderPlacesByServer = {
        ...placed.folderPlacesByServer,
        ...change.folderPlacesByServer,
      };
  }
  if (Object.keys(archived).length > 0) placed.treeArchived = archived;
  const patches: TreePatch[] = [];
  // Making folders is a structural edit, which travels alone; their directories follow it.
  if (Object.keys(created).length > 0) patches.push({ editId, treeFolders: created });
  if (Object.keys(placed).length > 0) patches.push(placed);
  return { outcomes, patches };
}
