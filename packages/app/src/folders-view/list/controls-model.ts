import type { SidebarViewMode } from "@/folders-view/directories/view-mode";
import type { PlaceDirectory } from "@/folders-view/dialogs/set-place-dialog";
import type { FolderTree, FolderViewThread } from "@/folders-view/model/rows";
import { treeThreadEntry, type ThreadRef, type TreeState } from "@/folders-view/model/tree-wire";
import type { SidebarWorkspaceEntry } from "@/hooks/sidebar-workspaces-view-model";

export interface TidyReadiness {
  filtersActive: boolean;
  setupInFlight: boolean;
  /** A tidy is still waiting for the Host's answer or writing names. */
  tidyRunning: boolean;
  /** The sidebar's Host is online, files threads and its own state has arrived. */
  authorityReady: boolean;
  /** Every daemon this app is configured with, connected or not. */
  configured: readonly string[];
  /** Every daemon the sidebar has set up folders for. */
  setUp: readonly string[];
  /** Retired installation containers that can never come online again. */
  retired?: ReadonlySet<string>;
  online: ReadonlySet<string>;
  loaded: Readonly<Record<string, boolean>>;
}

/** Why tidy cannot decide now. `daemons-offline` names the daemons it waits for. */
export type TidyBlock =
  | { kind: "filters" }
  | { kind: "set-up" }
  | { kind: "running" }
  | { kind: "host-offline" }
  | { kind: "nothing-set-up" }
  | { kind: "daemons-offline"; serverIds: string[] }
  | { kind: "loading"; serverIds: string[] };

// KNOWN-LIMITATION(tidy-waits-for-offline-daemon): one configured daemon that stays offline, such
// as a laptop that is shut, keeps Tidy off on every device; accepted because a folder that looks
// as if it holds one thread may hold more on that daemon, which is the safe direction; the list
// names the daemon it waits for; to close: let the owner leave a daemon out of tidy's check.
/**
 * Tidy decides from whole lists only: no filter, no set-up or tidy waiting, the sidebar's Host
 * able to take and answer the fold, at least one daemon set up, and every daemon that may hold
 * threads, whether configured or set up, online and fully loaded. A daemon that is off may hold
 * threads filed in a folder that looks as if it holds one. Null when tidy may decide.
 */
export function tidyBlock(input: TidyReadiness): TidyBlock | null {
  if (input.filtersActive) return { kind: "filters" };
  if (input.setupInFlight) return { kind: "set-up" };
  if (input.tidyRunning) return { kind: "running" };
  if (!input.authorityReady) return { kind: "host-offline" };
  const activeSetUp = input.retired
    ? input.setUp.filter((id) => !input.retired!.has(id))
    : input.setUp;
  if (activeSetUp.length === 0) return { kind: "nothing-set-up" };
  const daemons = [...new Set([...input.configured, ...activeSetUp])].filter(
    (id) => !input.retired?.has(id),
  );
  const offline = daemons.filter((id) => !input.online.has(id));
  if (offline.length > 0) return { kind: "daemons-offline", serverIds: offline };
  const loading = daemons.filter((id) => input.loaded[id] !== true);
  if (loading.length > 0) return { kind: "loading", serverIds: loading };
  return null;
}

export function isTidyReady(input: TidyReadiness): boolean {
  return tidyBlock(input) === null;
}

/** What a Space entry offers as a preferred place. */
export type PlaceSource = Pick<
  SidebarWorkspaceEntry,
  "serverId" | "workspaceDirectory" | "workspaceDirectoryLabel"
>;

/**
 * One entry for each daemon and directory among the Spaces, by label. A Space with no directory
 * offers nothing. When two daemons share a label, each names its daemon.
 */
export function placeDirectories(
  entries: ReadonlyMap<string, PlaceSource>,
  hostLabel: (serverId: string) => string,
): PlaceDirectory[] {
  const byKey = new Map<string, PlaceDirectory>();
  for (const entry of entries.values()) {
    if (entry.workspaceDirectory.trim() === "") continue;
    const key = JSON.stringify([entry.serverId, entry.workspaceDirectory]);
    if (byKey.has(key)) continue;
    byKey.set(key, {
      serverId: entry.serverId,
      path: entry.workspaceDirectory,
      label: entry.workspaceDirectoryLabel,
    });
  }
  const daemonsByLabel = new Map<string, Set<string>>();
  for (const place of byKey.values()) {
    const daemons = daemonsByLabel.get(place.label) ?? new Set<string>();
    daemons.add(place.serverId);
    daemonsByLabel.set(place.label, daemons);
  }
  const places: PlaceDirectory[] = [];
  for (const place of byKey.values()) {
    const shared = (daemonsByLabel.get(place.label)?.size ?? 0) > 1;
    const label = shared ? `${place.label} (${hostLabel(place.serverId)})` : place.label;
    places.push({ serverId: place.serverId, path: place.path, label });
  }
  return places.sort((left, right) => left.label.localeCompare(right.label));
}

/** The thread is still drawn: not archived, gone or on a daemon that left. */
export function threadIsDrawn(tree: FolderTree<FolderViewThread>, thread: ThreadRef): boolean {
  return tree.folderOfThread.has(treeThreadEntry(thread.serverId, thread.threadId));
}

/** A new folder was asked for inside a folder that has since been removed. */
export function newFolderParentGone(parentId: string | null, tree: TreeState): boolean {
  return parentId !== null && tree.treeFolders[parentId] === undefined;
}

/** What choosing a folder on the collapsed rail does. */
export interface RailFolderChoice {
  /** Expand the sidebar and open the folder there. */
  open: boolean;
  /** Switch back from By directory or Recent first, where the folder is not drawn. */
  showFolders: boolean;
}

/**
 * Choosing a folder on the rail opens it in the expanded sidebar. Where the sidebar cannot
 * expand (a narrow window), nothing happens and nothing is written.
 */
export function railFolderChoice(input: {
  canExpand: boolean;
  viewMode: SidebarViewMode;
}): RailFolderChoice {
  if (!input.canExpand) return { open: false, showFolders: false };
  return { open: true, showFolders: input.viewMode !== "folders" };
}
