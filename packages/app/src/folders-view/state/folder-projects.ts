import {
  directoryKey,
  folderPlacesOf,
  type FolderPlaceRecords,
} from "@/folders-view/model/folder-places";
import { treeFolderIdForProject, treeFolderIdForSpace } from "@/folders-view/model/tree-wire";
import type {
  SidebarProjectEntry,
  SidebarWorkspaceEntry,
} from "@/hooks/sidebar-workspaces-view-model";

/**
 * Tells whether a folder belongs to one of the chosen projects: it was made for the project or for
 * one of its Spaces, or its directory on a machine is the project's or a Space's. Null for a folder
 * that belongs to no project the sidebar knows.
 */
export function chosenFolders({
  projects,
  workspaceEntries,
  chosenProjectKeys,
  places,
}: {
  /** Every project and Space, also those the filter leaves out. */
  projects: readonly Pick<SidebarProjectEntry, "viewKey" | "hosts" | "workspaces">[];
  workspaceEntries: ReadonlyMap<
    string,
    Pick<SidebarWorkspaceEntry, "serverId" | "workspaceDirectory" | "projectViewKey">
  >;
  chosenProjectKeys: readonly string[];
  places: FolderPlaceRecords;
}): (folderId: string) => boolean | null {
  const chosen = new Set(chosenProjectKeys);
  const byFolder = new Map<string, boolean>();
  const byDirectory = new Map<string, boolean>();
  // Two projects can share a directory; its folder stays when either is chosen.
  function note(known: Map<string, boolean>, key: string, projectKey: string): void {
    known.set(key, known.get(key) === true || chosen.has(projectKey));
  }
  const at = (serverId: string, path: string) => `${serverId}:${directoryKey(path)}`;
  for (const { viewKey, hosts, workspaces } of projects) {
    note(byFolder, treeFolderIdForProject(viewKey), viewKey);
    for (const { serverId, iconWorkingDir } of hosts) {
      note(byDirectory, at(serverId, iconWorkingDir), viewKey);
    }
    for (const { serverId, workspaceId } of workspaces) {
      note(byFolder, treeFolderIdForSpace(serverId, workspaceId), viewKey);
    }
  }
  for (const { serverId, workspaceDirectory, projectViewKey } of workspaceEntries.values()) {
    if (workspaceDirectory) note(byDirectory, at(serverId, workspaceDirectory), projectViewKey);
  }
  return (folderId) => {
    const made = byFolder.get(folderId);
    if (made !== undefined) return made;
    const known = folderPlacesOf(places, folderId)
      .map(({ serverId, path }) => byDirectory.get(at(serverId, path)))
      .filter((place) => place !== undefined);
    return known.length > 0 ? known.includes(true) : null;
  };
}
