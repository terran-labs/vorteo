import { applyStoredOrdering } from "@/hooks/sidebar-workspaces-view-model";
import type { PinnedSidebarThread } from "@/hooks/use-sidebar-thread-pins";
import {
  drawnFolderParents,
  resolveThreadFolder,
  treeFolderEntry,
  type TreeState,
} from "@/folders-view/model/tree-wire";

/** Where pinned threads live, as the Pinned section names it. */
export interface PinnedPlace {
  /** Its key in the saved order of the Pinned section. */
  key: string;
  kind: "folder" | "workspace" | "top";
  /** The folder's or workspace's own id; empty for the top. */
  id: string;
}

export interface PinnedGroup {
  place: PinnedPlace;
  /** The place is pinned itself, so its heading is a row to open and unpin. */
  pinned: boolean;
  /** Its pinned threads, newest pin first. */
  threads: readonly PinnedSidebarThread[];
  /** The one project all its threads work in; null when they differ or there are none. */
  project: { viewKey: string; name: string } | null;
}

export const TOP_PLACE: PinnedPlace = { key: "top", kind: "top", id: "" };

export function folderPlace(folderId: string): PinnedPlace {
  return { key: treeFolderEntry(folderId), kind: "folder", id: folderId };
}

export function workspacePlace(workspaceKey: string): PinnedPlace {
  return { key: workspaceKey, kind: "workspace", id: workspaceKey };
}

/**
 * The folder each pinned thread is drawn in, by the folder list's own filing rule. A thread outside
 * every folder stands under its workspace while that is pinned too.
 */
export function pinnedThreadPlaces(input: {
  threads: readonly PinnedSidebarThread[];
  tree: TreeState;
  /** The pinned workspaces, by workspace key. */
  pinnedWorkspaces: ReadonlyMap<string, unknown>;
  labelsOf: (thread: PinnedSidebarThread) => Readonly<Record<string, string>> | null | undefined;
}): (thread: PinnedSidebarThread) => PinnedPlace {
  const drawn = drawnFolderParents(input.tree);
  return (thread) => {
    const folderId = resolveThreadFolder(
      {
        labels: input.labelsOf(thread),
        serverId: thread.serverId,
        spaceId: thread.workspaceId,
        projectKey: thread.projectViewKey,
      },
      input.tree,
    );
    if (folderId !== null && drawn.has(folderId)) return folderPlace(folderId);
    return input.pinnedWorkspaces.has(thread.workspaceKey)
      ? workspacePlace(thread.workspaceKey)
      : TOP_PLACE;
  };
}

function sharedProject(threads: readonly PinnedSidebarThread[]): PinnedGroup["project"] {
  const first = threads[0];
  if (!first || threads.some((thread) => thread.projectViewKey !== first.projectViewKey)) {
    return null;
  }
  return { viewKey: first.projectViewKey, name: first.projectName };
}

/**
 * The Pinned section by place: the pinned places first, then the places that only hold pinned
 * threads, by their newest pin. A thread whose place is pinned sits under it, so no place is named
 * twice. An order the owner dragged comes before all of this.
 */
export function groupPins(input: {
  /** The pinned folders and workspaces, in their own order. */
  pinnedPlaces: readonly PinnedPlace[];
  threads: readonly PinnedSidebarThread[];
  placeOf: (thread: PinnedSidebarThread) => PinnedPlace;
  savedOrder: readonly string[];
}): PinnedGroup[] {
  const places = new Map(input.pinnedPlaces.map((place) => [place.key, place]));
  const threadsByPlace = new Map<string, PinnedSidebarThread[]>();
  for (const thread of input.threads) {
    const place = input.placeOf(thread);
    if (!places.has(place.key)) places.set(place.key, place);
    const list = threadsByPlace.get(place.key);
    if (list) list.push(thread);
    else threadsByPlace.set(place.key, [thread]);
  }
  const pinnedKeys = new Set(input.pinnedPlaces.map((place) => place.key));
  const groups = Array.from(places.values(), (place): PinnedGroup => {
    const threads = threadsByPlace.get(place.key) ?? [];
    return { place, pinned: pinnedKeys.has(place.key), threads, project: sharedProject(threads) };
  });
  return applyStoredOrdering({
    items: groups,
    storedOrder: [...input.savedOrder],
    getKey: (group) => group.place.key,
  });
}
