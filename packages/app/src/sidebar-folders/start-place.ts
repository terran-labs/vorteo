import type {
  SidebarFolderPlace,
  SidebarStartingPlace,
  SidebarState,
} from "@getpaseo/protocol/sidebar-state";
import { resolveFolderPlacePath } from "@getpaseo/protocol/sidebar-tree";
import { resolveForwardedFolder } from "@getpaseo/protocol/sidebar-folders";

export type StartPlaceSource = "picked" | "folder" | "folder-above" | "starting-place" | "none";

export interface StartPlaceInput {
  /** Whether the sidebar's daemon advertises `threadFolders`. Off, only `picked` counts. */
  supported: boolean;
  /**
   * The path chosen in the start sheet, with the daemon it was chosen on. A pick made before the
   * sheet's target changed to another daemon is not carried over.
   */
  picked: SidebarFolderPlace | null;
  /** The folder the sheet was opened for. It may have been removed since. */
  folderId: string | null;
  /** Folders of either sidebar; only each folder's parent is read. */
  folders: Readonly<Record<string, StartPlaceFolder>>;
  folderPlaces: Readonly<Record<string, SidebarFolderPlace>> | undefined;
  /** Its directory on each other machine, from a Host that stores one for each. */
  folderPlacesByServer?: SidebarState["folderPlacesByServer"];
  folderForward: Readonly<Record<string, string | null>> | undefined;
  startingPlaces: Readonly<Record<string, SidebarStartingPlace>> | undefined;
  /** The daemon the sheet targets. */
  serverId: string;
}

interface StartPlaceFolder {
  parentId: string | null;
}

/** A folder whose only places are on other daemons than the sheet targets. */
export interface SkippedStartPlace {
  folderId: string;
  serverId: string;
}

export interface StartPlaceResult {
  place: SidebarFolderPlace | null;
  source: StartPlaceSource;
  /** The folder whose place was used. */
  folderId: string | null;
  /** Folders passed over because they have no place on this daemon, nearest first. */
  skipped: SkippedStartPlace[];
}

const NONE: StartPlaceResult = { place: null, source: "none", folderId: null, skipped: [] };

function own<T>(record: Readonly<Record<string, T>> | undefined, key: string): T | undefined {
  return record && Object.hasOwn(record, key) ? record[key] : undefined;
}

/**
 * Whether a path could name a directory: not spaces only, and holding no NUL. Spaces at the
 * ends stay, because a directory's name may begin or end with one.
 */
export function isUsableStartPath(path: string): boolean {
  return path.trim().length > 0 && !path.includes("\0");
}

/** A daemon on which the folder does have a usable place, or null when it has none anywhere. */
function placeElsewhere(input: StartPlaceInput, folderId: string): string | null {
  const single = own(input.folderPlaces, folderId);
  if (single && isUsableStartPath(single.path)) return single.serverId;
  const servers = own(input.folderPlacesByServer, folderId) ?? {};
  for (const [serverId, place] of Object.entries(servers))
    if (isUsableStartPath(place.path)) return serverId;
  return null;
}

/**
 * Where a new thread starts, and why: what was picked, else the folder's preferred place, else
 * the nearest folder above that has one, else the starting place of the daemon the sheet
 * targets. A folder with places on other daemons only is passed over and reported.
 */
export function resolveStartPlace(input: StartPlaceInput): StartPlaceResult {
  const { serverId } = input;
  if (serverId.trim().length === 0) return NONE;
  // Returned as picked: a directory's name may begin or end with a space.
  if (input.picked?.serverId === serverId && isUsableStartPath(input.picked.path))
    return { ...NONE, place: { serverId, path: input.picked.path }, source: "picked" };
  if (!input.supported) return NONE;

  const skipped: SkippedStartPlace[] = [];
  const seen = new Set<string>();
  let current =
    input.folderId === null
      ? null
      : resolveForwardedFolder(input.folders, input.folderForward, input.folderId);
  while (current !== null && !seen.has(current)) {
    seen.add(current);
    const folder = own(input.folders, current);
    if (!folder) break;
    const path = resolveFolderPlacePath(input, current, serverId);
    if (path !== null && isUsableStartPath(path)) {
      const source = current === input.folderId ? "folder" : "folder-above";
      return { place: { serverId, path }, source, folderId: current, skipped };
    }
    const elsewhere = path === null ? placeElsewhere(input, current) : null;
    if (elsewhere !== null) skipped.push({ folderId: current, serverId: elsewhere });
    current = folder.parentId;
  }
  const starting = own(input.startingPlaces, serverId);
  if (!starting || !isUsableStartPath(starting.path)) return { ...NONE, skipped };
  return { ...NONE, place: { serverId, path: starting.path }, source: "starting-place", skipped };
}
