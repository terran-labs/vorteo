import { folderPlacesOf } from "@/folders-view/model/folder-places";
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
 * The other folders that have this directory of the folder's too. They show and edit the same
 * settings, so the settings page names them.
 */
export function foldersSharingDirectory(
  state: Pick<TreeState, "treeFolders" | "folderPlaces" | "folderPlacesByServer">,
  folderId: string,
  place: FolderPlace,
): TreeFolder[] {
  const sharing = Object.values(state.treeFolders).filter(
    (folder) =>
      folder.id !== folderId &&
      folderPlacesOf(state, folder.id).some((other) => isSameDirectory(place, other)),
  );
  return sharing.sort((left, right) => left.name.localeCompare(right.name));
}
