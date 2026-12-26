import {
  SIDEBAR_ORDER_LIMIT,
  SidebarFolderPlaceSchema,
  type SidebarFolder,
  type SidebarFolderPlace,
} from "@getpaseo/protocol/sidebar-state";
import {
  treeContainerKey,
  treeFolderEntry,
  treeFolderIdForProject,
  treeFolderIdForSpace,
  type TreeFolder,
  type TreePatch,
  type TreeSetup,
  type TreeState,
} from "./tree-wire";

/** A Project on the daemon being set up, with or without a Space, as the existing sidebar keys and names it. */
export interface SetupProject {
  key: string;
  name: string;
  /** The Project's directory on this daemon, which becomes its folder's preferred place. */
  directory: string | null;
}

/** A Space on the daemon being set up. Factory's and the system's own records are not passed. */
export interface SetupSpace {
  id: string;
  projectKey: string;
  name: string;
  directory: string | null;
  /** Pinned in the existing sidebar. */
  pinned: boolean;
}

/** The existing sidebar's records, read and never written. */
export interface ExistingSidebar {
  sidebarFolders: Readonly<Record<string, SidebarFolder>>;
  itemFolder: Readonly<Record<string, string>>;
  childOrder: Readonly<Record<string, readonly string[]>>;
  projectOrder: readonly string[];
  workspaceOrderByProject: Readonly<Record<string, readonly string[]>>;
}

export interface FolderSetupInput {
  /** The daemon whose Projects and Spaces get folders. One daemon at a time. */
  serverId: string;
  at: string;
  /**
   * The set-up's identity as a structural edit, from the caller's id source. A fresh id for each
   * attempt is fine: the Host's set-up record for the daemon is what makes a second one change
   * nothing.
   */
  editId: string;
  tree: Pick<TreeState, "treeSetup">;
  existing: ExistingSidebar;
  /**
   * Everything this daemon has, fully loaded. The set-up is recorded as done for the daemon, so a
   * caller that plans from a list still loading would leave the rest without folders.
   */
  projects: readonly SetupProject[];
  spaces: readonly SetupSpace[];
}

/**
 * The existing sidebar's order for one container: what was saved, then each unsaved item before
 * the next item after it in the flat order, then unsaved folders. The same rule the existing
 * sidebar draws by, so the folder sidebar opens in the order the owner left.
 */
function existingOrder(input: {
  saved: readonly string[];
  items: readonly string[];
  folders: readonly string[];
}): string[] {
  const members = new Set([...input.items, ...input.folders]);
  const ordered = [...new Set(input.saved.filter((entry) => members.has(entry)))];
  const placed = new Set(ordered);
  for (let index = input.items.length - 1; index >= 0; index -= 1) {
    const key = input.items[index]!;
    if (placed.has(key)) continue;
    // Walking from the end, every later item is placed already.
    const successor = input.items[index + 1];
    ordered.splice(successor === undefined ? ordered.length : ordered.indexOf(successor), 0, key);
    placed.add(key);
  }
  for (const entry of input.folders) if (!placed.has(entry)) ordered.push(entry);
  return ordered;
}

/** A record keyed by ids from outside is read by own keys only: `constructor` is a valid key. */
function own<T>(record: Readonly<Record<string, T>>, key: string): T | undefined {
  return Object.hasOwn(record, key) ? record[key] : undefined;
}

function inFlatOrder(keys: readonly string[], flat: readonly string[]): string[] {
  const rank = new Map(flat.map((key, index) => [key, index]));
  return [...keys].sort(
    (left, right) =>
      (rank.get(left) ?? flat.length) - (rank.get(right) ?? flat.length) ||
      left.localeCompare(right),
  );
}

/** The protocol's limits. The set-up is one patch, so one value past a limit would block it all. */
const FOLDER_NAME_MAX_LENGTH = 200;

/**
 * A name a folder may hold: trimmed, cut to the limit without splitting a character, and never
 * empty. A Project or Space with no usable name is named by `fallback`, its own key.
 */
function folderName(name: string, fallback: string): string {
  let bounded = "";
  for (const character of name.trim() || fallback.trim() || "-") {
    if (bounded.length + character.length > FOLDER_NAME_MAX_LENGTH) break;
    bounded += character;
  }
  return bounded;
}

/** A directory as a preferred place, or null when the protocol would not accept it. */
function placeOf(serverId: string, directory: string | null): SidebarFolderPlace | null {
  if (!directory || directory.trim() === "") return null;
  const parsed = SidebarFolderPlaceSchema.safeParse({ serverId, path: directory });
  return parsed.success ? parsed.data : null;
}

/** The last record given for each key, whole: two records for one id never mix their fields. */
function lastByKey<T>(records: readonly T[], keyOf: (record: T) => string): T[] {
  const byKey = new Map<string, T>();
  for (const record of records) {
    byKey.delete(keyOf(record));
    byKey.set(keyOf(record), record);
  }
  return [...byKey.values()];
}

interface MadeFolders {
  treeFolders: Record<string, TreeFolder>;
  folderPlaces: Record<string, SidebarFolderPlace>;
  treePinned: Record<string, boolean>;
  /** The existing folders that are copied, by id. */
  copied: Map<string, SidebarFolder>;
  /** The existing sidebar's key for each made folder, to read its saved position. */
  entryOf: Map<string, string>;
}

function copyExistingFolders(made: MadeFolders): void {
  for (const folder of made.copied.values()) {
    const top =
      folder.scope.kind === "root" ? null : treeFolderIdForProject(folder.scope.projectKey);
    const nested = folder.parentId !== null && made.copied.has(folder.parentId);
    made.treeFolders[folder.id] = {
      id: folder.id,
      name: folder.name,
      parentId: nested ? folder.parentId : top,
      createdAt: folder.createdAt,
    };
    made.entryOf.set(folder.id, treeFolderEntry(folder.id));
  }
}

function makeProjectFolders(made: MadeFolders, input: FolderSetupInput): void {
  for (const project of input.projects) {
    const id = treeFolderIdForProject(project.key);
    const filedIn = made.copied.get(own(input.existing.itemFolder, project.key) ?? "");
    made.treeFolders[id] = {
      id,
      name: folderName(project.name, project.key),
      parentId: filedIn && filedIn.scope.kind === "root" ? filedIn.id : null,
      createdAt: input.at,
    };
    const place = placeOf(input.serverId, project.directory);
    if (place) made.folderPlaces[id] = place;
    made.entryOf.set(id, project.key);
  }
}

function makeSpaceFolders(
  made: MadeFolders,
  input: FolderSetupInput,
  spaces: readonly SetupSpace[],
): void {
  const { serverId } = input;
  for (const space of spaces) {
    const id = treeFolderIdForSpace(serverId, space.id);
    const spaceKey = `${serverId}:${space.id}`;
    const filedIn = made.copied.get(own(input.existing.itemFolder, spaceKey) ?? "");
    const ownFolder =
      filedIn && filedIn.scope.kind === "project" && filedIn.scope.projectKey === space.projectKey
        ? filedIn.id
        : null;
    made.treeFolders[id] = {
      id,
      name: folderName(space.name, space.id),
      parentId: ownFolder ?? treeFolderIdForProject(space.projectKey),
      createdAt: input.at,
    };
    const place = placeOf(serverId, space.directory);
    if (place) made.folderPlaces[id] = place;
    if (space.pinned) made.treePinned[id] = true;
    made.entryOf.set(id, spaceKey);
  }
}

/** The existing sidebar's container and flat order that hold a made folder's children. */
interface ExistingContainer {
  /** The existing sidebar's `childOrder` key. */
  container: string;
  /** Its flat order, which older clients read. */
  flat: readonly string[];
}

function existingContainer(
  made: MadeFolders,
  input: FolderSetupInput,
  parentId: string | null,
): ExistingContainer {
  const { existing } = input;
  const project = input.projects.find((entry) => treeFolderIdForProject(entry.key) === parentId);
  if (project) {
    return {
      container: `project:${project.key}`,
      flat: own(existing.workspaceOrderByProject, project.key) ?? [],
    };
  }
  const within = parentId === null ? undefined : made.copied.get(parentId);
  if (!within) return { container: "root", flat: existing.projectOrder };
  return {
    container: treeFolderEntry(within.id),
    flat:
      within.scope.kind === "project"
        ? (own(existing.workspaceOrderByProject, within.scope.projectKey) ?? [])
        : existing.projectOrder,
  };
}

/** Each made folder's children, in the order the existing sidebar shows them. */
function setupOrder(made: MadeFolders, input: FolderSetupInput): Record<string, string[]> {
  const children = new Map<string | null, string[]>();
  for (const folder of Object.values(made.treeFolders)) {
    const siblings = children.get(folder.parentId);
    if (siblings) siblings.push(folder.id);
    else children.set(folder.parentId, [folder.id]);
  }
  const treeOrder: Record<string, string[]> = {};
  for (const [parentId, ids] of children) {
    const { container, flat } = existingContainer(made, input, parentId);
    const keyToId = new Map(ids.map((id) => [made.entryOf.get(id)!, id]));
    const ordered = existingOrder({
      saved: own(input.existing.childOrder, container) ?? [],
      items: inFlatOrder(
        ids.filter((id) => !made.copied.has(id)).map((id) => made.entryOf.get(id)!),
        flat,
      ),
      folders: ids
        .filter((id) => made.copied.has(id))
        .map((id) => made.copied.get(id)!)
        .sort(
          (left, right) =>
            left.createdAt.localeCompare(right.createdAt) || left.id.localeCompare(right.id),
        )
        .map((folder) => treeFolderEntry(folder.id)),
    });
    // The planned list stops at the limit. The Host makes no folder that would pass it, because
    // every folder has its place in its parent's list; that folder's threads show one level up.
    treeOrder[treeContainerKey(parentId)] = ordered
      .slice(0, SIDEBAR_ORDER_LIMIT)
      .map((key) => treeFolderEntry(keyToId.get(key)!));
  }
  return treeOrder;
}

/**
 * The one set-up of the folder sidebar for one daemon, as a patch the Host applies only while it
 * has no record of that daemon's set-up, and then only adding what is absent. It makes a folder
 * for each existing folder with the same id, one for each Project where the Project sits, and
 * one for each Space inside its Project's folder, with the Space's directory as preferred place
 * and its pin. It writes nothing to any thread, Space or Project.
 *
 * A set-up is a structural edit, so it travels alone with its `editId`. Pure and repeatable: the
 * same input gives the same patch, and null once the daemon is set up.
 */
// A daemon set up after another: the Host puts each folder it makes before the next entry of this
// plan that is already saved, otherwise at the end. The plan names this daemon's Projects, the
// Projects it shares with a daemon set up earlier and the existing sidebar's folders.
// KNOWN-LIMITATION(later-daemon-folders-appended): a Project only this daemon has never lands
// between two Projects only an earlier daemon has; it goes before the next shared entry, or at
// the end; accepted because one daemon's plan cannot name another daemon's Projects; to close:
// plan from every daemon's Projects at once. The owner can drag it into place.
export function planFolderSetup(given: FolderSetupInput): TreePatch | null {
  const { serverId, at, existing } = given;
  if (Object.hasOwn(given.tree.treeSetup, serverId)) return null;

  const input: FolderSetupInput = {
    ...given,
    projects: lastByKey(given.projects, (project) => project.key),
    spaces: lastByKey(given.spaces, (space) => space.id),
  };
  const projectKeys = new Set(input.projects.map((project) => project.key));
  // A Project's own folders come only with their Project, so none is left without its parent.
  const copied = Object.values(existing.sidebarFolders).filter(
    (folder) => folder.scope.kind === "root" || projectKeys.has(folder.scope.projectKey),
  );
  const made: MadeFolders = {
    treeFolders: {},
    folderPlaces: {},
    treePinned: {},
    copied: new Map(copied.map((folder) => [folder.id, folder])),
    entryOf: new Map(),
  };
  copyExistingFolders(made);
  makeProjectFolders(made, input);
  makeSpaceFolders(
    made,
    input,
    input.spaces.filter((space) => projectKeys.has(space.projectKey)),
  );

  const setup: TreeSetup = {
    at,
    treeFolders: made.treeFolders,
    treeOrder: setupOrder(made, input),
    treePinned: made.treePinned,
    folderPlaces: made.folderPlaces,
  };
  return { editId: given.editId, createIfAbsent: { [serverId]: setup } };
}
