import type { TreeFolder, TreeState } from "@/folders-view/model/tree-wire";

type FolderPlace = TreeState["folderPlaces"][string];

/** The part of a project's placement on one daemon that a folder's directory is matched against. */
interface ProjectPlacement {
  serverId: string;
  projectId: string;
  repoRoot: string;
}

export interface FolderProjectTarget {
  serverId: string;
  projectId: string;
}

/** A directory path without the trailing separators a picker or a typed path may leave. */
function directoryKey(path: string): string {
  const trimmed = path.replace(/[/\\]+$/, "");
  return trimmed.length > 0 ? trimmed : path;
}

export function isSameDirectory(left: FolderPlace, right: FolderPlace): boolean {
  return left.serverId === right.serverId && directoryKey(left.path) === directoryKey(right.path);
}

/**
 * The project whose settings a folder's directory shows: the one rooted at that directory on the
 * directory's own daemon. A directory inside a project, or with no project yet, has none.
 */
export function findProjectAtDirectory(
  projects: readonly { hosts: readonly ProjectPlacement[] }[],
  place: FolderPlace,
): FolderProjectTarget | null {
  for (const project of projects) {
    for (const host of project.hosts) {
      if (isSameDirectory({ serverId: host.serverId, path: host.repoRoot }, place)) {
        return { serverId: host.serverId, projectId: host.projectId };
      }
    }
  }
  return null;
}

/**
 * The other folders whose directory is this folder's directory. They show and edit the same
 * settings, so the settings page names them.
 */
export function foldersSharingDirectory(
  state: Pick<TreeState, "treeFolders" | "folderPlaces">,
  folderId: string,
): TreeFolder[] {
  const place = Object.hasOwn(state.folderPlaces, folderId) ? state.folderPlaces[folderId] : null;
  if (!place) return [];
  const sharing: TreeFolder[] = [];
  for (const [otherId, otherPlace] of Object.entries(state.folderPlaces)) {
    if (otherId === folderId || !isSameDirectory(place, otherPlace)) continue;
    const folder = Object.hasOwn(state.treeFolders, otherId) ? state.treeFolders[otherId] : null;
    if (folder) sharing.push(folder);
  }
  return sharing.sort((left, right) => left.name.localeCompare(right.name));
}
