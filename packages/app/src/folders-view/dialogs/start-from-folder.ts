import { THREAD_FOLDER_ID_LABEL } from "@getpaseo/protocol/agent-labels";
import { withoutFolderPlace, type FolderPlaceRecords } from "@/folders-view/model/folder-places";
import type { TreeState } from "@/folders-view/model/tree-wire";
import {
  resolveStartPlace,
  type StartPlaceInput,
  type StartPlaceResult,
} from "@/sidebar-folders/start-place";

export const SEND_REUSE_DIRECTORY_RECORD = true;

interface UnavailableStartPlace {
  folderId: string | null;
  path: string;
}

export interface StartFromFolder {
  place: StartPlaceResult;
  labels: Record<string, string>;
  reuseDirectoryRecord: boolean;
  unavailable: UnavailableStartPlace[];
}

interface StartFromFolderInput {
  folderId: string | null;
  serverId: string;
  picked: StartPlaceInput["picked"];
  supported: boolean;
  tree: Pick<
    TreeState,
    "treeFolders" | "folderPlaces" | "folderPlacesByServer" | "folderForward" | "startingPlaces"
  >;
  directoryAvailable: (serverId: string, path: string) => boolean;
}

export function startFromFolder({
  folderId,
  serverId,
  picked,
  supported,
  tree,
  directoryAvailable,
}: StartFromFolderInput): StartFromFolder {
  const unavailable: UnavailableStartPlace[] = [];
  let places: FolderPlaceRecords = tree;
  let startingPlaces = tree.startingPlaces;

  function resolve() {
    return resolveStartPlace({
      supported,
      picked,
      folderId,
      folders: tree.treeFolders,
      folderPlaces: places.folderPlaces,
      folderPlacesByServer: places.folderPlacesByServer,
      folderForward: tree.folderForward,
      startingPlaces,
      serverId,
    });
  }

  let place = resolve();
  while (place.place !== null && place.source !== "picked") {
    const { serverId: placeServerId, path } = place.place;
    if (directoryAvailable(placeServerId, path)) break;

    unavailable.push({ folderId: place.folderId, path });
    if (place.folderId === null) {
      startingPlaces = {};
    } else {
      places = withoutFolderPlace(places, place.folderId, placeServerId);
    }
    place = resolve();
  }

  return {
    place,
    labels: { [THREAD_FOLDER_ID_LABEL]: folderId ?? "" },
    reuseDirectoryRecord: SEND_REUSE_DIRECTORY_RECORD && supported,
    unavailable,
  };
}
