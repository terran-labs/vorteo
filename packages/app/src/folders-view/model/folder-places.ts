import type { SidebarFolderPlace } from "@getpaseo/protocol/sidebar-state";
import { resolveFolderPlacePath } from "@getpaseo/protocol/sidebar-tree";
import type { TreePatch, TreeState } from "./tree-wire";

export type FolderPlaceRecords = Pick<TreeState, "folderPlaces" | "folderPlacesByServer">;

/** A directory path without the trailing separators a picker or a typed path may leave. */
export function directoryKey(path: string): string {
  const trimmed = path.replace(/[/\\]+$/, "");
  return trimmed.length > 0 ? trimmed : path;
}

function own<T>(record: Readonly<Record<string, T>>, key: string): T | undefined {
  return Object.hasOwn(record, key) ? record[key] : undefined;
}

/**
 * A folder's directories, one for each machine that has one. The machine named by the single place
 * comes first, because it is the one an older app shows; the others follow by their id.
 */
export function folderPlacesOf(
  records: FolderPlaceRecords,
  folderId: string,
): SidebarFolderPlace[] {
  const single = own(records.folderPlaces, folderId);
  const others = Object.keys(own(records.folderPlacesByServer, folderId) ?? {})
    .filter((serverId) => serverId !== single?.serverId)
    .sort();
  const places: SidebarFolderPlace[] = [];
  for (const serverId of single ? [single.serverId, ...others] : others) {
    const path = resolveFolderPlacePath(records, folderId, serverId);
    if (path !== null) places.push({ serverId, path });
  }
  return places;
}

/** The records without a folder's directory on one machine, or on every machine. */
export function withoutFolderPlace<T extends FolderPlaceRecords>(
  records: T,
  folderId: string,
  serverId: string,
): T {
  const folderPlaces = { ...records.folderPlaces };
  if (own(folderPlaces, folderId)?.serverId === serverId) delete folderPlaces[folderId];
  const servers = { ...own(records.folderPlacesByServer, folderId) };
  delete servers[serverId];
  return {
    ...records,
    folderPlaces,
    folderPlacesByServer: { ...records.folderPlacesByServer, [folderId]: servers },
  };
}

/**
 * Sets or clears a folder's directory on the machines named; the others keep theirs. The first
 * machine stays in the single place, where an older app reads and edits it, so a machine is stored
 * in one of the two records and never in both. Null when nothing changes.
 */
export function folderPlaceChanges(
  records: FolderPlaceRecords,
  folderId: string,
  changes: Readonly<Record<string, string | null>>,
): Pick<TreePatch, "folderPlaces" | "folderPlacesByServer"> | null {
  const stored = own(records.folderPlaces, folderId);
  const storedServers = own(records.folderPlacesByServer, folderId) ?? {};
  let single = stored;
  const servers: Record<string, { path: string } | null> = {};
  const entries = Object.entries(changes);
  // What goes away first, so a machine set in the same change can take the single place.
  for (const [serverId, path] of entries) {
    if (path !== null) continue;
    if (single?.serverId === serverId) single = undefined;
    // Named also when it was the single place: the Host keeps a machine that place moves off.
    if (stored?.serverId === serverId || Object.hasOwn(storedServers, serverId))
      servers[serverId] = null;
  }
  for (const [serverId, path] of entries) {
    if (path === null) continue;
    if (single === undefined || single.serverId === serverId) {
      single = { serverId, path };
      if (Object.hasOwn(storedServers, serverId)) servers[serverId] = null;
    } else {
      servers[serverId] = { path };
    }
  }
  const patch: Pick<TreePatch, "folderPlaces" | "folderPlacesByServer"> = {};
  if (single !== stored) patch.folderPlaces = { [folderId]: single ?? null };
  if (Object.keys(servers).length > 0) patch.folderPlacesByServer = { [folderId]: servers };
  return Object.keys(patch).length > 0 ? patch : null;
}
