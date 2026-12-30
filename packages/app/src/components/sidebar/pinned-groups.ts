import { spacesByFolderId } from "@/folders-view/dialogs/folder-menu-model";
import {
  applyStoredOrdering,
  type SidebarWorkspaceEntry,
} from "@/hooks/sidebar-workspaces-view-model";
import type { PinnedSidebarThread } from "@/hooks/use-sidebar-thread-pins";
import {
  drawnFolderParents,
  resolveThreadFolder,
  treeFolderEntry,
  treeThreadEntry,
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

type PinnedWorkspace = Pick<SidebarWorkspaceEntry, "serverId" | "workspaceId" | "workspaceKey">;

export function folderPlace(folderId: string): PinnedPlace {
  return { key: treeFolderEntry(folderId), kind: "folder", id: folderId };
}

export function workspacePlace(workspaceKey: string): PinnedPlace {
  return { key: workspaceKey, kind: "workspace", id: workspaceKey };
}

/** Stable order key for a pinned thread in `pinnedWorkspaceOrder`. */
export function pinnedThreadOrderKey(
  thread: Pick<PinnedSidebarThread, "serverId" | "agentId">,
): string {
  return treeThreadEntry(thread.serverId, thread.agentId);
}

/**
 * The pinned folders that need a row of their own. Setting the folders up copies a workspace's pin
 * onto the folder made for it, so while the workspace is pinned its row speaks for both.
 */
export function foldersBesideWorkspaces<T extends { id: string }>(
  folders: readonly T[],
  workspaces: readonly PinnedWorkspace[],
): readonly T[] {
  const spaces = spacesByFolderId(workspaces);
  const beside = folders.filter((folder) => !spaces.has(folder.id));
  return beside.length === folders.length ? folders : beside;
}

/**
 * The folder each pinned thread is drawn in, by the folder list's own filing rule. While its
 * workspace is pinned, a thread leaves it only for the folder its own label names.
 */
export function pinnedThreadPlaces(input: {
  threads: readonly PinnedSidebarThread[];
  tree: TreeState;
  /** The pinned workspaces, by workspace key. */
  pinnedWorkspaces: ReadonlyMap<string, PinnedWorkspace>;
  labelsOf: (thread: PinnedSidebarThread) => Readonly<Record<string, string>> | null | undefined;
}): (thread: PinnedSidebarThread) => PinnedPlace {
  const drawn = drawnFolderParents(input.tree);
  const spaces = spacesByFolderId(input.pinnedWorkspaces.values());
  return (thread) => {
    const inPinned = input.pinnedWorkspaces.has(thread.workspaceKey);
    const folderId = resolveThreadFolder(
      {
        labels: input.labelsOf(thread),
        serverId: thread.serverId,
        spaceId: inPinned ? null : thread.workspaceId,
        projectKey: inPinned ? null : thread.projectViewKey,
      },
      input.tree,
    );
    const space = folderId === null ? undefined : spaces.get(folderId);
    if (space) return workspacePlace(space.workspaceKey);
    if (folderId !== null && drawn.has(folderId)) return folderPlace(folderId);
    return inPinned ? workspacePlace(thread.workspaceKey) : TOP_PLACE;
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
    const rawThreads = threadsByPlace.get(place.key) ?? [];
    const threads =
      rawThreads.length > 1 && input.savedOrder.length > 0
        ? applyStoredOrdering({
            items: rawThreads,
            storedOrder: [...input.savedOrder],
            getKey: pinnedThreadOrderKey,
          })
        : rawThreads;
    return { place, pinned: pinnedKeys.has(place.key), threads, project: sharedProject(threads) };
  });
  return applyStoredOrdering({
    items: groups,
    storedOrder: [...input.savedOrder],
    getKey: (group) => group.place.key,
  });
}
