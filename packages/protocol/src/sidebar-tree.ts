import { getThreadFolderLabel } from "./agent-labels.js";
import {
  SIDEBAR_ROOT_CONTAINER,
  SidebarFolderPatchError,
  parseSidebarThreadEntry,
  sidebarFolderEntry,
} from "./sidebar-folders.js";
import {
  SIDEBAR_APPLIED_EDITS_LIMIT,
  SIDEBAR_ORDER_LIMIT,
  type SidebarFolderPlace,
  type SidebarFolderServerPlace,
  type SidebarState,
  type SidebarStatePatch,
  type SidebarThreadSpot,
  type SidebarTreeArchive,
  type SidebarTreeFolder,
  type SidebarTreeFolderEdit,
  type SidebarTreeSetup,
} from "./sidebar-state.js";

/*
 * The folder sidebar keeps its own tree beside the scoped folders of the earlier sidebar. Tree
 * folders have no scope and hold threads. Both sidebars read the same threads, and the earlier
 * sidebar's records are never rewritten, so a Host that stops filing threads shows them as before.
 * A folder of each kind may share an id; places and forwards are keyed by that id for both.
 */

type TreeFolders = Record<string, SidebarTreeFolder>;

/**
 * The kinds of structural edit. Each is an action whose result depends on the tree when it runs,
 * so a patch that holds one is sent alone, holds that one kind and carries an `editId`.
 */
export type SidebarStructuralKind = "set-up" | "create" | "remove" | "restore" | "move";

/** The `rpc_error` code a Host answers with when it refuses a structural patch whole. */
export const SIDEBAR_STRUCTURAL_PATCH_REFUSED = "sidebar_structural_patch_refused";

/**
 * A structural patch refused whole: it holds two kinds, or one kind beside keys that are not
 * part of it (`mixed`), or it has no `editId` (`missing_edit_id`). Nothing of it is applied.
 */
export class SidebarStructuralPatchError extends Error {
  readonly code = SIDEBAR_STRUCTURAL_PATCH_REFUSED;
  readonly reason: "mixed" | "missing_edit_id";
  readonly kinds: readonly SidebarStructuralKind[];
  /** The keys beside the structural kind that made the patch mixed. */
  readonly otherKeys: readonly string[];

  constructor(
    reason: "mixed" | "missing_edit_id",
    kinds: readonly SidebarStructuralKind[],
    otherKeys: readonly string[] = [],
  ) {
    super(structuralRefusalMessage(reason, kinds, otherKeys));
    this.name = "SidebarStructuralPatchError";
    this.reason = reason;
    this.kinds = kinds;
    this.otherKeys = otherKeys;
  }
}

function structuralRefusalMessage(
  reason: "mixed" | "missing_edit_id",
  kinds: readonly SidebarStructuralKind[],
  otherKeys: readonly string[],
): string {
  if (reason === "missing_edit_id")
    return `A structural sidebar patch (${kinds.join(", ")}) needs an editId.`;
  const held = [...kinds, ...otherKeys].join(", ");
  return `A structural sidebar patch holds one kind of edit and nothing else; it held ${held}.`;
}

const FOLDER_ID_MAX_LENGTH = 200;
const SPACE_FOLDER_PREFIX = "s:";
const PROJECT_FOLDER_PREFIX = "p:";

/** A short, stable stand-in for a key too long to be part of a folder id. */
function hashKey(key: string): string {
  let high = 0xdeadbeef;
  let low = 0x41c6ce57;
  for (let index = 0; index < key.length; index += 1) {
    const code = key.charCodeAt(index);
    high = Math.imul(high ^ code, 2654435761);
    low = Math.imul(low ^ code, 1597334677);
  }
  high = Math.imul(high ^ (high >>> 16), 2246822507) ^ Math.imul(low ^ (low >>> 13), 3266489909);
  low = Math.imul(low ^ (low >>> 16), 2246822507) ^ Math.imul(high ^ (high >>> 13), 3266489909);
  return `${hex(high)}${hex(low)}`;
}

function hex(value: number): string {
  return (value >>> 0).toString(16).padStart(8, "0");
}

/**
 * Labels and tool arguments are trimmed, so an id with outer whitespace could never be named by
 * one. Such a key, like one that is too long, gets the hashed form.
 */
function derivedFolderId(prefix: string, key: string): string {
  const id = `${prefix}${key}`;
  return id.length <= FOLDER_ID_MAX_LENGTH && id === id.trim() ? id : `${prefix}~${hashKey(key)}`;
}

/** Records come from JSON, so a key such as `constructor` must not read as present. */
function has(record: object | undefined, key: string): boolean {
  return record !== undefined && Object.hasOwn(record, key);
}

/** The id of the tree folder the set-up makes for a workspace. Every device derives the same id. */
export function treeFolderIdForSpace(serverId: string, spaceId: string): string {
  return derivedFolderId(SPACE_FOLDER_PREFIX, `${serverId}:${spaceId}`);
}

/** The id of the tree folder the set-up makes for a project. */
export function treeFolderIdForProject(projectKey: string): string {
  return derivedFolderId(PROJECT_FOLDER_PREFIX, projectKey);
}

type Followed = { kind: "folder"; id: string } | { kind: "top" } | { kind: "unknown" };

function followForward(
  folders: Readonly<Record<string, unknown>> | undefined,
  folderForward: Readonly<Record<string, string | null>> | undefined,
  folderId: string,
): Followed {
  const seen = new Set<string>();
  let current = folderId;
  while (!seen.has(current)) {
    if (has(folders, current)) return { kind: "folder", id: current };
    seen.add(current);
    if (!folderForward || !has(folderForward, current)) return { kind: "unknown" };
    const next = folderForward[current];
    if (next === null || next === undefined) return { kind: "top" };
    current = next;
  }
  return { kind: "unknown" };
}

/**
 * Where a thread shows in the folder sidebar: the folder its label names, else the folder made
 * for its workspace, else the one made for its project, else the top level (`null`). Each is
 * followed through the forwards removed folders leave. A label that is present but empty, and a
 * folder forwarded to the top, are answers; an id nobody knows is not, and the next rule decides.
 */
export function resolveThreadTreeFolder(input: {
  labels: Record<string, unknown> | null | undefined;
  serverId: string;
  spaceId?: string | null;
  projectKey?: string | null;
  treeFolders: Readonly<Record<string, unknown>> | undefined;
  folderForward: Readonly<Record<string, string | null>> | undefined;
}): string | null {
  const candidates: string[] = [];
  const label = getThreadFolderLabel(input.labels);
  if (label === "") return null;
  if (label !== undefined) candidates.push(label);
  if (input.spaceId) candidates.push(treeFolderIdForSpace(input.serverId, input.spaceId));
  if (input.projectKey) candidates.push(treeFolderIdForProject(input.projectKey));
  for (const candidate of candidates) {
    const followed = followForward(input.treeFolders, input.folderForward, candidate);
    if (followed.kind === "folder") return followed.id;
    if (followed.kind === "top") return null;
  }
  return null;
}

/** The most machines one folder may hold a directory for. */
export const SIDEBAR_FOLDER_PLACE_SERVERS_LIMIT = 64;

/**
 * COMPAT(folderPlacesPerMachine): added 2026-12-23; drop the `folderPlaces` fallback after
 * 2027-06-23. The directory a folder's new threads start in on one machine, or `null` when the
 * folder has none there: its single place when that names the machine, else its
 * `folderPlacesByServer` entry. The single place wins because an older app writes only that one.
 * The one lookup for the app and the Host.
 */
export function resolveFolderPlacePath(
  state: Pick<SidebarState, "folderPlaces" | "folderPlacesByServer"> | null | undefined,
  folderId: string,
  serverId: string,
): string | null {
  const single = has(state?.folderPlaces, folderId) ? state!.folderPlaces![folderId] : undefined;
  if (single?.serverId === serverId) return single.path;
  const servers = has(state?.folderPlacesByServer, folderId)
    ? state!.folderPlacesByServer![folderId]
    : undefined;
  return has(servers, serverId) ? servers![serverId]!.path : null;
}

type FolderServerPlaces = Record<string, SidebarFolderServerPlace>;

/** One folder's machines without the removed ones: `null` when none is left. */
function liveServerPlaces(
  servers: Record<string, SidebarFolderServerPlace | null> | null | undefined,
): FolderServerPlaces | "over-limit" | null {
  const live = Object.entries(servers ?? {}).filter(
    (entry): entry is [string, SidebarFolderServerPlace] => entry[1] !== null,
  );
  if (live.length === 0) return null;
  return live.length > SIDEBAR_FOLDER_PLACE_SERVERS_LIMIT ? "over-limit" : Object.fromEntries(live);
}

/**
 * A merged `folderPlacesByServer` as it is stored: removed machines and folders left without one
 * are gone. A folder whose machines would pass the limit keeps what was stored for it.
 */
function settledFolderPlacesByServer(
  stored: SidebarState["folderPlacesByServer"],
  merged: SidebarStatePatch["folderPlacesByServer"],
): Record<string, FolderServerPlaces> | undefined {
  if (!merged) return undefined;
  const kept: [string, FolderServerPlaces][] = [];
  for (const [id, servers] of Object.entries(merged)) {
    const live = liveServerPlaces(servers);
    if (live === "over-limit") {
      if (has(stored, id)) kept.push([id, stored![id]!]);
    } else if (live !== null) kept.push([id, live]);
  }
  return Object.fromEntries(kept);
}

type FolderPlaceRecords = Pick<SidebarState, "folderPlaces" | "folderPlacesByServer">;

/**
 * One folder's directories with each machine in one record only, and the single place filled
 * whenever the folder has a directory anywhere, so an older app or Host always finds one.
 */
function settleOnePlace(
  single: SidebarFolderPlace | undefined,
  machines: Map<string, SidebarFolderServerPlace>,
): SidebarFolderPlace | undefined {
  const [first] = [...machines.keys()].sort();
  const settled =
    single ??
    (first === undefined ? undefined : { serverId: first, path: machines.get(first)!.path });
  if (settled) machines.delete(settled.serverId);
  return settled;
}

/** One folder's directories in the two records. */
interface OneFolderPlaces {
  single: SidebarFolderPlace | undefined;
  machines: Map<string, SidebarFolderServerPlace>;
}

/** What an edit says of one folder. */
interface SentFolderPlaces {
  /** Its single place: null clears it, undefined leaves it alone. */
  single: SidebarFolderPlace | null | undefined;
  /** Its machines by id: a null machine goes, and null removes them all. */
  machines: Record<string, SidebarFolderServerPlace | null> | null | undefined;
}

/** The single place after an edit, before one is taken from the other machines. */
function editedSinglePlace(
  before: SidebarFolderPlace | undefined,
  sent: SentFolderPlaces,
): SidebarFolderPlace | undefined {
  if (sent.single) return sent.single;
  if (!before || sent.machines === null) return undefined;
  // An app that knows one place only cleared it.
  if (sent.single === null && sent.machines === undefined) return undefined;
  if (!has(sent.machines, before.serverId)) return before;
  const named = sent.machines![before.serverId];
  return named ? { serverId: before.serverId, path: named.path } : undefined;
}

/** One folder after an edit; see `settleFolderPlaces` for the cases. */
function settleEditedPlaces(
  before: SidebarFolderPlace | undefined,
  mergedMachines: Record<string, SidebarFolderServerPlace> | undefined,
  sent: SentFolderPlaces,
): OneFolderPlaces {
  const machines = new Map(Object.entries(mergedMachines ?? {}));
  const single = editedSinglePlace(before, sent);
  if (
    single &&
    before &&
    before.serverId !== single.serverId &&
    sent.machines !== null &&
    !has(sent.machines, before.serverId)
  )
    // Kept past the limit too, by this one: a machine is never dropped by an edit of another.
    machines.set(before.serverId, { path: before.path });
  if (sent.single === null && sent.machines === undefined) return { single, machines };
  return { single: settleOnePlace(single, machines), machines };
}

/**
 * The two folder place records as they are stored after an edit.
 *
 * | #  | Edit to a folder                                        | Result |
 * | -- | ------------------------------------------------------- | ------ |
 * | P1 | The single place names another machine (an older app)   | The machine it named before keeps its directory in the per-machine record |
 * | P2 | The single place names a machine stored per machine     | The single place wins; the other entry goes |
 * | P3 | The single place's machine is removed by name, others are left | The first of them by id becomes the single place |
 * | P4 | A machine is removed by name in the same edit           | It goes, also where P1 would keep it |
 * | P5 | Only a per-machine entry names the single place's machine | The single place takes its path |
 * | P6 | The single place is cleared, naming other machines or a machine already gone | The single place stays |
 * | P7 | The single place is cleared and no machine is named (an older app) | It goes and none takes its place |
 *
 * An edit can arrive twice, when its reply was lost, or from two devices. P6 and P7 make the
 * second one change nothing: a clear never reaches a machine it does not name.
 *
 * KNOWN-LIMITATION(older-app-clear-names-no-machine): an older app's clear that arrives late takes
 * whichever machine is the single place by then; accepted because its patch does not say which one
 * it meant; to close: drop P7 once the app floor names machines (folderPlacesPerMachine).
 */
export function settleFolderPlaces(input: {
  stored: FolderPlaceRecords;
  patch: Pick<SidebarStatePatch, "folderPlaces" | "folderPlacesByServer">;
  /** The stored records with the patch merged in, removed folders gone from `folderPlaces`. */
  merged: {
    folderPlaces: SidebarState["folderPlaces"];
    folderPlacesByServer: SidebarStatePatch["folderPlacesByServer"];
  };
}): FolderPlaceRecords {
  const { stored, patch, merged } = input;
  const sentPlaces = patch.folderPlaces ?? {};
  const sentMachines = patch.folderPlacesByServer ?? {};
  const servers = settledFolderPlacesByServer(
    stored.folderPlacesByServer,
    merged.folderPlacesByServer,
  );
  const singles = new Map(Object.entries(merged.folderPlaces ?? {}));
  const byServer = new Map(Object.entries(servers ?? {}));
  for (const id of new Set([...Object.keys(sentPlaces), ...Object.keys(sentMachines)])) {
    const before = has(stored.folderPlaces, id) ? stored.folderPlaces![id] : undefined;
    const { single, machines } = settleEditedPlaces(before, byServer.get(id), {
      single: has(sentPlaces, id) ? sentPlaces[id] : undefined,
      machines: has(sentMachines, id) ? sentMachines[id] : undefined,
    });
    if (single) singles.set(id, single);
    else singles.delete(id);
    if (machines.size > 0) byServer.set(id, Object.fromEntries(machines));
    else byServer.delete(id);
  }
  // A record a state never had stays absent until used.
  return {
    folderPlaces: merged.folderPlaces || singles.size > 0 ? Object.fromEntries(singles) : undefined,
    folderPlacesByServer: servers || byServer.size > 0 ? Object.fromEntries(byServer) : undefined,
  };
}

function assertWellFormed(folders: Record<string, SidebarTreeFolder | null> | undefined): void {
  for (const [key, folder] of Object.entries(folders ?? {})) {
    if (folder === null) continue;
    if (folder.id !== key) throw new SidebarFolderPatchError(key, "id_mismatch");
    if (folder.parentId === key) throw new SidebarFolderPatchError(key, "own_parent");
  }
}

/** Rejects tree folder records that are malformed whatever the stored state. */
export function validateSidebarTreePatch(patch: SidebarStatePatch): void {
  assertWellFormed(patch.treeFolders);
  for (const setup of Object.values(patch.createIfAbsent ?? {}))
    assertWellFormed(setup.treeFolders);
  for (const [id, edit] of Object.entries(patch.treeFolderEdits ?? {}))
    if (edit.parentId === id) throw new SidebarFolderPatchError(id, "own_parent");
}

function containerKey(folderId: string | null): string {
  return folderId === null ? SIDEBAR_ROOT_CONTAINER : sidebarFolderEntry(folderId);
}

const FOLDER_ENTRY_PREFIX = "folder:";

function folderOfEntry(entry: string): string | null {
  return entry.startsWith(FOLDER_ENTRY_PREFIX) ? entry.slice(FOLDER_ENTRY_PREFIX.length) : null;
}

/** Only a well-formed `thread:<serverId>:<threadId>` is a thread entry (settled point 9). */
function isThreadEntry(entry: string): boolean {
  return parseSidebarThreadEntry(entry) !== null;
}

/** A folder id the set-up derives from a workspace or a project. */
export function isDerivedTreeFolderId(folderId: string): boolean {
  return folderId.startsWith(SPACE_FOLDER_PREFIX) || folderId.startsWith(PROJECT_FOLDER_PREFIX);
}

/**
 * True when applying the patch's set-ups to this state would write one. Only the stored markers
 * and the ids already applied decide, never the patch's own `treeSetup` edits.
 */
export function sidebarPatchRunsTreeSetup(
  state: SidebarState | null,
  patch: SidebarStatePatch,
): boolean {
  const repeated = patch.editId !== undefined && state?.appliedEdits?.includes(patch.editId);
  if (repeated) return false;
  return Object.keys(patch.createIfAbsent ?? {}).some(
    (serverId) => !has(state?.treeSetup, serverId),
  );
}

/** The patch keys no structural patch may carry beside its kind, unless the kind allows them. */
const STRUCTURAL_KIND_KEYS: Record<SidebarStructuralKind, readonly string[]> = {
  "set-up": ["createIfAbsent"],
  create: ["treeFolders"],
  remove: ["treeFolders", "removeExpecting"],
  restore: ["treeFolders", "restoreFolders"],
  move: ["treeFolderEdits"],
};
const KIND_ORDER: readonly SidebarStructuralKind[] = [
  "set-up",
  "create",
  "remove",
  "restore",
  "move",
];
/** A restore may carry these for the folders it restores, and for no other folder. */
const RESTORED_FOLDER_RECORDS = new Set([
  "treePinned",
  "treeCollapsed",
  "treeArchived",
  "folderPlaces",
  "folderPlacesByServer",
]);
const ALWAYS_ALLOWED_KEYS = ["editId", "treeOrder"];

function isRecordValue(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** Lists that travel on a patch only; empty, they say nothing. */
const PATCH_ONLY_LISTS = new Set(["restoreFolders", "dropEntries"]);

/**
 * Whether a patch key says anything. An empty record says nothing, nor does an empty patch-only
 * list. An empty list of today's sidebar is a clear, and so it counts.
 */
function saysSomething(key: string, value: unknown): boolean {
  if (value === undefined) return false;
  if (Array.isArray(value)) return value.length > 0 || !PATCH_ONLY_LISTS.has(key);
  if (isRecordValue(value)) return Object.keys(value).length > 0;
  return true;
}

function structuralKindsOf(patch: SidebarStatePatch): SidebarStructuralKind[] {
  const kinds = new Set<SidebarStructuralKind>();
  const restored = new Set(patch.restoreFolders);
  if (saysSomething("createIfAbsent", patch.createIfAbsent)) kinds.add("set-up");
  if (saysSomething("restoreFolders", patch.restoreFolders)) kinds.add("restore");
  if (saysSomething("removeExpecting", patch.removeExpecting)) kinds.add("remove");
  for (const [id, record] of Object.entries(patch.treeFolders ?? {})) {
    if (record === null) kinds.add("remove");
    else kinds.add(restored.has(id) ? "restore" : "create");
  }
  for (const edit of Object.values(patch.treeFolderEdits ?? {}))
    if (edit.parentId !== undefined) kinds.add("move");
  return KIND_ORDER.filter((kind) => kinds.has(kind));
}

/** The keys beside a structural kind that make the patch mixed (settled point 1). */
function keysBesideKind(patch: SidebarStatePatch, kind: SidebarStructuralKind): string[] {
  const allowed = new Set([...ALWAYS_ALLOWED_KEYS, ...STRUCTURAL_KIND_KEYS[kind]]);
  const restored = new Set(patch.restoreFolders);
  const other: string[] = [];
  for (const [key, value] of Object.entries(patch)) {
    if (!saysSomething(key, value) || allowed.has(key)) continue;
    const restoredOnly =
      kind === "restore" &&
      RESTORED_FOLDER_RECORDS.has(key) &&
      isRecordValue(value) &&
      Object.keys(value).every((id) => restored.has(id));
    if (!restoredOnly) other.push(key);
  }
  // A name and a parent in one edit, or a rename beside a move, is two kinds of change.
  if (kind === "move") {
    const renamed = Object.values(patch.treeFolderEdits ?? {}).some(
      (edit) => edit.name !== undefined,
    );
    if (renamed) other.push("treeFolderEdits.name");
  }
  return other;
}

/** A structural patch's kind and the identity it carries. */
export interface SidebarStructuralPatch {
  kind: SidebarStructuralKind;
  editId: string;
}

/**
 * Which structural kind a patch holds, or `null` for an ordinary patch, which merges by key. A
 * patch that holds two kinds, or one kind beside anything that is not part of it, or one kind
 * without an `editId`, is refused whole with `SidebarStructuralPatchError`.
 */
export function classifySidebarPatch(patch: SidebarStatePatch): SidebarStructuralPatch | null {
  const kinds = structuralKindsOf(patch);
  const [kind] = kinds;
  if (kind === undefined) return null;
  const otherKeys = kinds.length > 1 ? [] : keysBesideKind(patch, kind);
  if (kinds.length > 1 || otherKeys.length > 0)
    throw new SidebarStructuralPatchError("mixed", kinds, otherKeys);
  if (patch.editId === undefined) throw new SidebarStructuralPatchError("missing_edit_id", kinds);
  return { kind, editId: patch.editId };
}

/** The tree records one patch works on, copied from the state it arrives at. */
interface TreeWork {
  folders: TreeFolders;
  order: Record<string, string[]>;
  forward: Record<string, string | null>;
  pinned: Record<string, boolean>;
  collapsed: Record<string, boolean>;
  archived: Record<string, SidebarTreeArchive>;
  spots: Record<string, SidebarThreadSpot>;
  places: Record<string, SidebarFolderPlace>;
  placesByServer: Record<string, FolderServerPlaces>;
  setups: NonNullable<SidebarState["treeSetup"]>;
}

/** A stored loop is cut before any edit runs, so no removal walks it (I1). */
function startTreeWork(state: SidebarState): TreeWork {
  const folders = { ...state.treeFolders };
  settleParents(folders);
  return {
    folders,
    order: { ...state.treeOrder },
    forward: { ...state.folderForward },
    pinned: { ...state.treePinned },
    collapsed: { ...state.treeCollapsed },
    archived: { ...state.treeArchived },
    spots: { ...state.treeSpots },
    places: { ...state.folderPlaces },
    placesByServer: { ...state.folderPlacesByServer },
    setups: { ...state.treeSetup },
  };
}

function isUsed(record: object): boolean {
  return Object.keys(record).length > 0;
}

function finishTreeWork(state: SidebarState, work: TreeWork): SidebarState {
  keepTreeInvariants(work);
  // Records a state never had stay absent until used, so it is stored exactly as before. A tree
  // appears only when something is in it: an empty tree would turn the earlier sidebar's
  // forwards off (`threadsShowInTree`).
  const tree =
    hasTree(state) ||
    isUsed(work.folders) ||
    isUsed(work.order) ||
    isUsed(work.collapsed) ||
    isUsed(work.pinned);
  const archived = state.treeArchived !== undefined || isUsed(work.archived);
  const spots = state.treeSpots !== undefined || isUsed(work.spots);
  const forward = state.folderForward !== undefined || isUsed(work.forward);
  const places = state.folderPlaces !== undefined || isUsed(work.places);
  const placesByServer = state.folderPlacesByServer !== undefined || isUsed(work.placesByServer);
  const setups = state.treeSetup !== undefined || isUsed(work.setups);
  const treeRecords = {
    treeFolders: work.folders,
    treeOrder: work.order,
    treeCollapsed: work.collapsed,
    treePinned: work.pinned,
  };
  return settleSharedFolderRecords({
    ...state,
    ...(tree ? treeRecords : {}),
    ...(archived ? { treeArchived: work.archived } : {}),
    ...(spots ? { treeSpots: work.spots } : {}),
    ...(forward ? { folderForward: work.forward } : {}),
    ...(places ? { folderPlaces: work.places } : {}),
    ...(placesByServer ? { folderPlacesByServer: work.placesByServer } : {}),
    ...(setups ? { treeSetup: work.setups } : {}),
  });
}

function listOf(work: TreeWork, container: string): string[] {
  return has(work.order, container) ? work.order[container]! : [];
}

/** Room for `added` more entries in a list without passing the limit (settled point 6). */
function hasRoom(work: TreeWork, container: string, added: number): boolean {
  return listOf(work, container).length + added <= SIDEBAR_ORDER_LIMIT;
}

/** Where a planned parent is now: itself, where its forward leads, or the top. */
function landing(work: TreeWork, parentId: string | null): string | null {
  if (parentId === null) return null;
  const followed = followForward(work.folders, work.forward, parentId);
  return followed.kind === "folder" ? followed.id : null;
}

/** Each entry of a hint list with every position it holds there, in order. */
type HintPositions = ReadonlyMap<string, readonly number[]>;

/** A list a batch places folders in: its own copy, what it holds, and where each hint has that. */
interface OpenList {
  entries: string[];
  members: Set<string>;
  /** For each hint used on this list, the sorted hint positions of the entries it holds. */
  held: Map<readonly string[], number[]>;
}

/**
 * The lists and hints of one patch, indexed once. A set-up can place thousands of folders in one
 * list, so no placement may scan the list and its hint again.
 */
interface Placement {
  work: TreeWork;
  hints: Readonly<Record<string, string[]>>;
  positions: Map<readonly string[], HintPositions>;
  open: Map<string, OpenList>;
}

function startPlacement(work: TreeWork, hints: Readonly<Record<string, string[]>>): Placement {
  return { work, hints, positions: new Map(), open: new Map() };
}

function positionsIn(placement: Placement, hint: readonly string[]): HintPositions {
  const known = placement.positions.get(hint);
  if (known) return known;
  const positions = new Map<string, number[]>();
  for (const [index, entry] of hint.entries()) {
    const earlier = positions.get(entry);
    if (earlier) earlier.push(index);
    else positions.set(entry, [index]);
  }
  placement.positions.set(hint, positions);
  return positions;
}

/** The hint list for an entry: the one for its container, else any that names it. */
function hintFor(
  placement: Placement,
  container: string,
  entry: string,
): readonly string[] | undefined {
  const { hints } = placement;
  const own = has(hints, container) ? hints[container] : undefined;
  if (own && positionsIn(placement, own).has(entry)) return own;
  return Object.values(hints).find((list) => positionsIn(placement, list).has(entry));
}

/** The index in a sorted list of the first number past `after`. */
function firstPast(sorted: readonly number[], after: number): number {
  let low = 0;
  let high = sorted.length;
  while (low < high) {
    const middle = (low + high) >>> 1;
    if (sorted[middle]! > after) high = middle;
    else low = middle + 1;
  }
  return low;
}

function openList(placement: Placement, container: string): OpenList {
  const known = placement.open.get(container);
  if (known) return known;
  const entries = [...listOf(placement.work, container)];
  const opened: OpenList = { entries, members: new Set(entries), held: new Map() };
  placement.work.order[container] = entries;
  placement.open.set(container, opened);
  return opened;
}

function heldPositions(list: OpenList, hint: readonly string[]): readonly number[] {
  const known = list.held.get(hint);
  if (known) return known;
  const held: number[] = [];
  for (const [index, entry] of hint.entries()) if (list.members.has(entry)) held.push(index);
  list.held.set(hint, held);
  return held;
}

/**
 * Puts an entry in a list by its hint: just before the first entry that follows it in the hint
 * and is already in the list, else at the end. Entries already in the list keep their places.
 */
function insertEntry(placement: Placement, container: string, entry: string): void {
  const list = openList(placement, container);
  takeOut(placement, list, entry);
  const hint = hintFor(placement, container, entry);
  const successor = hint && successorIn(placement, list, hint, entry);
  if (successor === undefined) list.entries.push(entry);
  else list.entries.splice(list.entries.indexOf(successor), 0, entry);
  list.members.add(entry);
  for (const [used, held] of list.held)
    for (const position of positionsIn(placement, used).get(entry) ?? [])
      held.splice(firstPast(held, position), 0, position);
}

function successorIn(
  placement: Placement,
  list: OpenList,
  hint: readonly string[],
  entry: string,
): string | undefined {
  const at = positionsIn(placement, hint).get(entry)![0]!;
  const held = heldPositions(list, hint);
  const next = held[firstPast(held, at)];
  return next === undefined ? undefined : hint[next];
}

function takeOut(placement: Placement, list: OpenList, entry: string): void {
  if (!list.members.delete(entry)) return;
  for (let index = list.entries.indexOf(entry); index >= 0; index = list.entries.indexOf(entry))
    list.entries.splice(index, 1);
  for (const [used, held] of list.held)
    for (const position of positionsIn(placement, used).get(entry) ?? [])
      held.splice(held.indexOf(position), 1);
}

function removeEntry(placement: Placement, container: string, entry: string): void {
  if (has(placement.work.order, container))
    takeOut(placement, openList(placement, container), entry);
}

/** Ids in an order where each folder comes after its parent when both are in the batch. */
function parentsFirst(records: TreeFolders): string[] {
  const ordered: string[] = [];
  const seen = new Set<string>();
  function visit(id: string): void {
    if (seen.has(id)) return;
    seen.add(id);
    const parentId = records[id]!.parentId;
    if (parentId !== null && has(records, parentId)) visit(parentId);
    ordered.push(id);
  }
  for (const id of Object.keys(records).sort()) visit(id);
  return ordered;
}

/** Makes a folder live under its planned parent (or where that parent went), by the hint. */
function placeNewFolder(placement: Placement, folder: SidebarTreeFolder): boolean {
  const { work } = placement;
  const parentId = landing(work, folder.parentId);
  const container = containerKey(parentId);
  if (!hasRoom(work, container, 1)) return false;
  work.folders[folder.id] = { ...folder, parentId };
  insertEntry(placement, container, sidebarFolderEntry(folder.id));
  return true;
}

function isTaken(work: TreeWork, id: string): boolean {
  return has(work.folders, id) || has(work.forward, id);
}

/** Rule 4, create: only an id that is neither live nor a forward. A record never updates. */
function applyCreates(
  work: TreeWork,
  records: TreeFolders,
  hints: Readonly<Record<string, string[]>>,
): void {
  const refused = new Set<string>();
  const placement = startPlacement(work, hints);
  for (const id of parentsFirst(records))
    if (!isTaken(work, id)) placeInBatch(placement, records[id]!, refused);
}

/**
 * Places one folder of a batch. A folder whose planned parent in the same batch was not placed
 * for lack of room is not placed either, rather than land at the top.
 */
function placeInBatch(
  placement: Placement,
  folder: SidebarTreeFolder,
  refused: Set<string>,
): boolean {
  const parentRefused = folder.parentId !== null && refused.has(folder.parentId);
  if (parentRefused || !placeNewFolder(placement, folder)) {
    refused.add(folder.id);
    return false;
  }
  return true;
}

function setCarried<T>(
  target: Record<string, T>,
  carried: Record<string, T | null> | undefined,
  id: string,
): void {
  if (!has(carried, id)) return;
  const value = carried![id];
  if (value === null || value === undefined) delete target[id];
  else target[id] = value;
}

/**
 * Rule 4, restore: only a folder that is a forward now. A restore that is not taken leaves no
 * trace: the pin, fold, archive and place it carried for that folder are not applied.
 */
function applyRestores(
  work: TreeWork,
  patch: SidebarStatePatch,
  hints: Readonly<Record<string, string[]>>,
): void {
  const named = new Set(patch.restoreFolders);
  const records: TreeFolders = {};
  for (const [id, record] of Object.entries(patch.treeFolders ?? {}))
    if (record !== null && named.has(id)) records[id] = record;
  const refused = new Set<string>();
  const placement = startPlacement(work, hints);
  for (const id of parentsFirst(records)) {
    if (has(work.folders, id) || !has(work.forward, id)) continue;
    const forward = work.forward[id]!;
    delete work.forward[id];
    if (!placeInBatch(placement, records[id]!, refused)) {
      work.forward[id] = forward;
      continue;
    }
    setCarried(work.pinned, patch.treePinned, id);
    setCarried(work.collapsed, patch.treeCollapsed, id);
    setCarried(work.archived, patch.treeArchived, id);
    setCarried(work.places, patch.folderPlaces, id);
    if (has(patch.folderPlacesByServer, id)) {
      const live = liveServerPlaces(patch.folderPlacesByServer![id]);
      if (live === null) delete work.placesByServer[id];
      else if (live !== "over-limit") work.placesByServer[id] = live;
    }
    const machines = new Map(
      Object.entries(has(work.placesByServer, id) ? work.placesByServer[id]! : {}),
    );
    const single = settleOnePlace(has(work.places, id) ? work.places[id] : undefined, machines);
    if (single) work.places[id] = single;
    if (machines.size > 0) work.placesByServer[id] = Object.fromEntries(machines);
    else delete work.placesByServer[id];
  }
}

function childFolderIds(work: TreeWork, folderId: string): string[] {
  return Object.values(work.folders)
    .filter((folder) => folder.parentId === folderId)
    .map((folder) => folder.id);
}

/**
 * Rule 4, remove. A guarded removal is refused when the folder holds a child folder or a thread
 * entry the guard does not name (I6). A removal taken hands the folder's child folders and saved
 * entries to its parent, where the folder stood, and leaves a forward to that parent; forwards
 * that pointed at the folder now point there too (settled point 10).
 */
function removeFolder(work: TreeWork, id: string, expected: ReadonlySet<string> | null): void {
  const folder = has(work.folders, id) ? work.folders[id] : undefined;
  if (!folder) return;
  const entry = sidebarFolderEntry(id);
  const own = listOf(work, entry);
  const children = childFolderIds(work, id);
  const held = [...children.map(sidebarFolderEntry), ...own.filter(isThreadEntry)];
  if (expected && held.some((heldEntry) => !expected.has(heldEntry))) return;
  const parentContainer = containerKey(folder.parentId);
  const siblings = listOf(work, parentContainer);
  const placed = new Set(siblings);
  // What moves up: the folder's own thread entries and child folders, the listed ones in their
  // order and any unlisted child after them; nothing else it lists counts against the limit.
  const childEntries = children.map(sidebarFolderEntry);
  const listedChildren = new Set(own.filter((listed) => childEntries.includes(listed)));
  const contents = [
    ...own.filter((listed) => isThreadEntry(listed) || listedChildren.has(listed)),
    ...childEntries.filter((child) => !listedChildren.has(child)),
  ];
  const moving = contents.filter((moved) => !placed.has(moved));
  const index = siblings.indexOf(entry);
  const lifted =
    index < 0
      ? [...siblings, ...moving]
      : [...siblings.slice(0, index), ...moving, ...siblings.slice(index + 1)];
  if (lifted.length > SIDEBAR_ORDER_LIMIT) return;
  work.order[parentContainer] = lifted;
  delete work.order[entry];
  for (const childId of children)
    work.folders[childId] = { ...work.folders[childId]!, parentId: folder.parentId };
  delete work.folders[id];
  delete work.pinned[id];
  delete work.collapsed[id];
  delete work.archived[id];
  for (const [other, target] of Object.entries(work.forward))
    if (target === id) work.forward[other] = folder.parentId;
  work.forward[id] = folder.parentId;
}

/** Removals run deepest first, each against the tree the one before left (rule 1). */
function applyRemovals(work: TreeWork, patch: SidebarStatePatch): void {
  const ids = Object.entries(patch.treeFolders ?? {})
    .filter(([, record]) => record === null)
    .map(([id]) => id);
  const depths = new Map(ids.map((id) => [id, depthOf(work.folders, id)]));
  const deepestFirst = [...ids].sort(
    (left, right) => depths.get(right)! - depths.get(left)! || left.localeCompare(right),
  );
  for (const id of deepestFirst) {
    const guard = has(patch.removeExpecting, id) ? patch.removeExpecting![id] : undefined;
    removeFolder(work, id, guard ? new Set(guard.entries) : null);
  }
}

/**
 * Rule 4, move: refused when the folder or its new parent is not live, or when the move would
 * make a loop. Never repaired into something else.
 */
function moveFolder(placement: Placement, id: string, parentId: string | null): void {
  const { work } = placement;
  const folder = has(work.folders, id) ? work.folders[id] : undefined;
  if (!folder || folder.parentId === parentId) return;
  const parentMissing = parentId !== null && !has(work.folders, parentId);
  if (parentMissing || (parentId !== null && wouldCreateCycle(work.folders, id, parentId))) return;
  const container = containerKey(parentId);
  if (!hasRoom(work, container, 1)) return;
  const entry = sidebarFolderEntry(id);
  removeEntry(placement, containerKey(folder.parentId), entry);
  work.folders[id] = { ...folder, parentId };
  insertEntry(placement, container, entry);
}

/**
 * Moves run one after another in folder id order, each against the tree the one before left, so
 * a move that would loop only because of a later move in the same patch is refused. A sender
 * that needs both sends them as two patches.
 */
function applyMoves(
  work: TreeWork,
  edits: Record<string, SidebarTreeFolderEdit>,
  hints: Readonly<Record<string, string[]>>,
): void {
  const placement = startPlacement(work, hints);
  for (const id of Object.keys(edits).sort()) {
    const parentId = edits[id]!.parentId;
    if (parentId !== undefined) moveFolder(placement, id, parentId);
  }
}

/**
 * One daemon's set-up. It makes a folder only where no folder and no forward has its id, so a
 * rename stands and a folder folded away is not made again; a folder whose planned parent is
 * gone lands where that parent's forward leads. Its planned order is a position hint: a new
 * folder goes before the first entry that follows it in the plan and is already saved, else at
 * the end, and every saved entry keeps its place.
 */
function applyOneSetup(
  work: TreeWork,
  setup: SidebarTreeSetup,
  hints: Readonly<Record<string, string[]>>,
): void {
  const placement = startPlacement(work, { ...hints, ...setup.treeOrder });
  const created: string[] = [];
  const refused = new Set<string>();
  for (const id of parentsFirst(setup.treeFolders)) {
    const folder = setup.treeFolders[id]!;
    if (!isTaken(work, id) && placeInBatch(placement, folder, refused)) created.push(id);
  }
  for (const id of created) {
    if (has(setup.treePinned, id)) work.pinned[id] = setup.treePinned![id]!;
    if (has(setup.folderPlaces, id) && !has(work.places, id))
      work.places[id] = setup.folderPlaces![id]!;
  }
}

/** Each daemon's set-up runs once: one already named in `treeSetup` changes nothing. */
function applySetUps(
  work: TreeWork,
  setups: Record<string, SidebarTreeSetup>,
  hints: Readonly<Record<string, string[]>>,
): void {
  for (const serverId of Object.keys(setups).sort()) {
    if (has(work.setups, serverId)) continue;
    const setup = setups[serverId]!;
    applyOneSetup(work, setup, hints);
    work.setups[serverId] = { at: setup.at };
  }
}

/** The lists a patch sent, without the clears a Host ignores (rule 3). */
function sentLists(lists: SidebarStatePatch["treeOrder"]): Record<string, string[]> {
  const sent: Record<string, string[]> = {};
  for (const [container, entries] of Object.entries(lists ?? {}))
    if (entries !== null) sent[container] = entries;
  return sent;
}

/**
 * Applies one structural patch (rules 1, 2 and 4). A patch whose `editId` the Host has already
 * applied changes nothing. Otherwise its edits apply one after another, each against the tree
 * the one before left, and its `treeOrder` is read only as a position hint for the folders it
 * makes, restores or moves. The id is recorded even when every edit was dropped.
 */
export function applyStructuralTreePatch(input: {
  state: SidebarState;
  patch: SidebarStatePatch;
  structural: SidebarStructuralPatch;
}): SidebarState {
  const { state, patch, structural } = input;
  if (state.appliedEdits?.includes(structural.editId)) return state;
  const work = startTreeWork(state);
  const hints = sentLists(patch.treeOrder);
  if (structural.kind === "set-up") applySetUps(work, patch.createIfAbsent ?? {}, hints);
  if (structural.kind === "create") applyCreates(work, recordsOf(patch.treeFolders), hints);
  if (structural.kind === "remove") applyRemovals(work, patch);
  if (structural.kind === "restore") applyRestores(work, patch, hints);
  if (structural.kind === "move") applyMoves(work, patch.treeFolderEdits ?? {}, hints);
  const applied = (state.appliedEdits ?? []).filter((id) => id !== structural.editId);
  const appliedEdits = [...applied, structural.editId].slice(-SIDEBAR_APPLIED_EDITS_LIMIT);
  return { ...finishTreeWork(state, work), appliedEdits };
}

function recordsOf(records: SidebarStatePatch["treeFolders"]): TreeFolders {
  const kept: TreeFolders = {};
  for (const [id, record] of Object.entries(records ?? {})) if (record !== null) kept[id] = record;
  return kept;
}

function isLiveContainer(work: TreeWork, container: string): boolean {
  if (container === SIDEBAR_ROOT_CONTAINER) return true;
  const folderId = folderOfEntry(container);
  return folderId !== null && has(work.folders, folderId);
}

/**
 * Thread entries named in more than one list a patch sent for a live container; none of those
 * lists moves them (settled point 11). A list for a container that is not live is ignored whole.
 */
function threadsNamedTwice(work: TreeWork, lists: Record<string, string[]>): Set<string> {
  const seen = new Set<string>();
  const twice = new Set<string>();
  const live = Object.entries(lists).filter(([container]) => isLiveContainer(work, container));
  for (const [, entries] of live)
    for (const entry of new Set(entries.filter(isThreadEntry))) {
      if (seen.has(entry)) twice.add(entry);
      seen.add(entry);
    }
  return twice;
}

/**
 * Rule 3: a sent list is an arrangement. The result is the sent entries that belong there, in
 * that order, then every saved entry the list did not mention, in saved order. A folder entry
 * belongs only in its parent's list; a thread entry moves to the list that names it and leaves
 * any other. A list for a container that is not live is ignored, and so is a list whose result
 * would pass the limit.
 */
function arrangeLists(work: TreeWork, lists: Record<string, string[]>): void {
  const twice = threadsNamedTwice(work, lists);
  for (const [container, entries] of Object.entries(lists)) {
    if (!isLiveContainer(work, container)) continue;
    const saved = listOf(work, container);
    const unique = [...new Set(entries)];
    const here = new Set(saved);
    const wanted = unique.filter((entry) => belongsInList({ work, container, twice, here, entry }));
    const mentioned = new Set(wanted);
    const arranged = [...wanted, ...saved.filter((entry) => !mentioned.has(entry))];
    if (arranged.length > SIDEBAR_ORDER_LIMIT) continue;
    const arriving = new Set(wanted.filter((entry) => isThreadEntry(entry) && !here.has(entry)));
    for (const other of Object.keys(work.order))
      if (other !== container && arriving.size > 0)
        work.order[other] = work.order[other]!.filter((entry) => !arriving.has(entry));
    work.order[container] = arranged;
  }
}

/**
 * Whether a sent list may place this entry: see `arrangeLists`. A thread named twice is not
 * moved, but its own list may still arrange it where it already is.
 */
function belongsInList(input: {
  work: TreeWork;
  container: string;
  twice: ReadonlySet<string>;
  here: ReadonlySet<string>;
  entry: string;
}): boolean {
  const { work, container, twice, here, entry } = input;
  if (isThreadEntry(entry)) return !twice.has(entry) || here.has(entry);
  const folderId = folderOfEntry(entry);
  if (folderId === null || !has(work.folders, folderId)) return false;
  return containerKey(work.folders[folderId]!.parentId) === container;
}

/** `dropEntries`: the one way a thread entry leaves saved order. Other entries are ignored. */
function dropThreadEntries(work: TreeWork, dropped: readonly string[]): void {
  const threads = new Set(dropped.filter(isThreadEntry));
  if (threads.size === 0) return;
  for (const container of Object.keys(work.order))
    work.order[container] = work.order[container]!.filter((entry) => !threads.has(entry));
}

function renameFolders(work: TreeWork, edits: Record<string, SidebarTreeFolderEdit>): void {
  for (const [id, edit] of Object.entries(edits))
    if (edit.name !== undefined && has(work.folders, id))
      work.folders[id] = { ...work.folders[id]!, name: edit.name };
}

function hasTree(state: SidebarState): boolean {
  return (
    state.treeFolders !== undefined ||
    state.treeOrder !== undefined ||
    state.treeCollapsed !== undefined ||
    state.treePinned !== undefined ||
    state.treeArchived !== undefined
  );
}

/**
 * The tree part of an ordinary patch, after its records have merged by key: renames, then the
 * arrangements, then `dropEntries`, then the Host's upkeep of the invariants.
 */
export function applyOrdinaryTreeEdits(input: {
  state: SidebarState;
  patch: SidebarStatePatch;
  /** The spots before the patch. */
  spots: SidebarState["treeSpots"];
}): SidebarState {
  const { state, patch } = input;
  const touchesTree =
    saysSomething("treeOrder", patch.treeOrder) ||
    saysSomething("dropEntries", patch.dropEntries) ||
    saysSomething("treeFolderEdits", patch.treeFolderEdits);
  if (!hasTree(state) && !touchesTree) return settleSharedFolderRecords(state);
  const work = startTreeWork(state);
  renameFolders(work, patch.treeFolderEdits ?? {});
  arrangeLists(work, sentLists(patch.treeOrder));
  keepSpotsInUse(work, input.spots);
  dropThreadEntries(work, patch.dropEntries ?? []);
  return finishTreeWork(state, work);
}

/** The tree keys an `initialize` change may not carry: the tree is made only by structural patches. */
const TREE_KEYS = [
  "treeFolders",
  "treeOrder",
  "treeCollapsed",
  "treePinned",
  "treeArchived",
  "treeSpots",
  "treeSetup",
  "folderForward",
  "appliedEdits",
  "createIfAbsent",
  "restoreFolders",
  "treeFolderEdits",
  "removeExpecting",
  "editId",
  "dropEntries",
] as const;

/**
 * An `initialize` change without the folder tree (settled point 4). A Host that lost its sidebar
 * file does not take the tree back from a device; the set-up runs again.
 */
export function withoutSidebarTreeKeys(patch: SidebarStatePatch): SidebarStatePatch {
  const kept: SidebarStatePatch = { ...patch };
  for (const key of TREE_KEYS) delete kept[key];
  return kept;
}

function depthOf(folders: TreeFolders, id: string): number {
  let depth = 0;
  const seen = new Set<string>();
  let parentId = folders[id]?.parentId ?? null;
  while (parentId !== null && !seen.has(parentId)) {
    seen.add(parentId);
    depth += 1;
    parentId = folders[parentId]?.parentId ?? null;
  }
  return depth;
}

function cycleThrough(folders: TreeFolders, id: string): string[] | null {
  const path: string[] = [];
  const seen = new Set<string>();
  let current: string | null = id;
  while (current !== null && !seen.has(current)) {
    seen.add(current);
    path.push(current);
    current = folders[current]?.parentId ?? null;
  }
  return current === id ? path : null;
}

function wouldCreateCycle(folders: TreeFolders, id: string, parentId: string): boolean {
  const seen = new Set<string>();
  let current: string | null = parentId;
  while (current !== null && !seen.has(current)) {
    if (current === id) return true;
    seen.add(current);
    current = folders[current]?.parentId ?? null;
  }
  return false;
}

/**
 * The invariants, kept after every patch (I1 to I3). No patch the rules take breaks them; this
 * settles a stored file written before them. A missing parent becomes the top, a loop is cut at
 * its first folder by id, each live folder's entry sits once in its parent's list and nowhere
 * else, entries that are neither `folder:` nor `thread:` go, a thread entry is kept where it is
 * first listed, the thread entries of a list whose folder is gone go to the top, empty lists go,
 * and the pin, fold and archive of folders that are gone go, as do spots without an entry. Nothing
 * is added to a stored list already at the limit.
 */
function keepTreeInvariants(work: TreeWork): void {
  settleParents(work.folders);
  work.order = settledOrder(work);
  for (const record of [work.pinned, work.collapsed, work.archived])
    for (const id of Object.keys(record)) if (!has(work.folders, id)) delete record[id];
  dropLostSpots(work);
}

/**
 * A spot sent for a folder that does not list the thread changes nothing: it follows a folder edit
 * this Host refused, so the thread is where it was and keeps the spot it had there.
 */
function keepSpotsInUse(work: TreeWork, spots: SidebarState["treeSpots"]): void {
  for (const [entry, spot] of Object.entries(spots ?? {})) {
    const next = has(work.spots, entry) ? work.spots[entry]! : null;
    if (next === null || next.container === spot.container) continue;
    if (!listOf(work, next.container).includes(entry)) work.spots[entry] = spot;
  }
}

/** A spot goes with its saved entry: one whose container no longer lists the thread is dropped. */
function dropLostSpots(work: TreeWork): void {
  const listed = new Map<string, ReadonlySet<string>>();
  for (const [entry, spot] of Object.entries(work.spots)) {
    const members = listed.get(spot.container) ?? new Set(listOf(work, spot.container));
    listed.set(spot.container, members);
    if (!isThreadEntry(entry) || !members.has(entry)) delete work.spots[entry];
  }
}

/** I1: a missing parent becomes the top, and a loop is cut at its first folder by id. */
function settleParents(folders: TreeFolders): void {
  for (const folder of Object.values(folders))
    if (folder.parentId !== null && !has(folders, folder.parentId))
      folders[folder.id] = { ...folder, parentId: null };
  for (const id of Object.keys(folders).sort()) {
    const cycle = cycleThrough(folders, id);
    if (cycle) {
      const cut = [...cycle].sort()[0]!;
      folders[cut] = { ...folders[cut]!, parentId: null };
    }
  }
}

/** Whether a listed folder entry is in the one list I2 allows: its live parent's. */
function isFolderEntryAt(work: TreeWork, container: string, entry: string): boolean {
  const folderId = folderOfEntry(entry);
  if (folderId === null || !has(work.folders, folderId)) return false;
  return containerKey(work.folders[folderId]!.parentId) === container;
}

/** I2 and I3 over every saved list; see `keepTreeInvariants`. */
function settledOrder(work: TreeWork): Record<string, string[]> {
  const order: Record<string, string[]> = {};
  const listed = new Set<string>();
  const homeless: string[] = [];
  for (const [container, entries] of Object.entries(work.order)) {
    const live = isLiveContainer(work, container);
    const kept: string[] = [];
    for (const entry of entries) {
      const thread = isThreadEntry(entry);
      const keep =
        !listed.has(entry) && (thread || (live && isFolderEntryAt(work, container, entry)));
      if (!keep) continue;
      listed.add(entry);
      if (live) kept.push(entry);
      else homeless.push(entry);
    }
    if (live) order[container] = kept;
  }
  // A stored file already at the limit stays readable (I9): what would pass it is not added.
  const top = [...(order[SIDEBAR_ROOT_CONTAINER] ?? []), ...homeless];
  if (homeless.length > 0) order[SIDEBAR_ROOT_CONTAINER] = top.slice(0, SIDEBAR_ORDER_LIMIT);
  for (const id of Object.keys(work.folders).sort()) {
    const entry = sidebarFolderEntry(id);
    const container = containerKey(work.folders[id]!.parentId);
    const list = order[container] ?? [];
    if (!listed.has(entry) && list.length < SIDEBAR_ORDER_LIMIT)
      order[container] = [...list, entry];
  }
  const nonEmpty = Object.entries(order).filter(([, entries]) => entries.length > 0);
  return Object.fromEntries(nonEmpty);
}

/**
 * Places and forwards are keyed by folder id for both sidebars. A place lasts while a folder of
 * either kind has its id. A forward ends when its folder exists again where threads show: in the
 * tree once there is one, in the earlier sidebar's folders until then.
 */
function settleSharedFolderRecords(state: SidebarState): SidebarState {
  const { folderPlaces, folderPlacesByServer, folderForward, ...rest } = state;
  const scoped = state.sidebarFolders ?? {};
  const tree = state.treeFolders;
  const shown = tree ?? scoped;
  const places = Object.entries(folderPlaces ?? {}).filter(
    ([id]) => has(scoped, id) || has(tree, id),
  );
  const placesByServer = Object.entries(folderPlacesByServer ?? {}).filter(
    ([id]) => has(scoped, id) || has(tree, id),
  );
  const forwards = Object.entries(folderForward ?? {}).filter(([id]) => !has(shown, id));
  return {
    ...rest,
    // Absent until used, so a state that never had them is stored exactly as before.
    ...(folderPlaces !== undefined ? { folderPlaces: Object.fromEntries(places) } : {}),
    ...(folderPlacesByServer !== undefined
      ? { folderPlacesByServer: Object.fromEntries(placesByServer) }
      : {}),
    ...(folderForward !== undefined ? { folderForward: Object.fromEntries(forwards) } : {}),
  };
}
