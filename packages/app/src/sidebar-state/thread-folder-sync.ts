import {
  SidebarStatePatchSchema,
  type SidebarState,
  type SidebarStatePatch,
} from "@getpaseo/protocol/sidebar-state";

/**
 * The sidebar records behind `features.threadFolders`: places, forwards and the folder sidebar's
 * tree. They hold directory paths and belong to one sidebar authority, so they never seed
 * another authority, are never sent to one that does not advertise the feature, and wait in an
 * outbox of their own that an earlier app on the same device does not rewrite.
 */
export const THREAD_FOLDER_STATE_KEYS = [
  "folderPlaces",
  "folderPlacesByServer",
  "startingPlaces",
  "folderForward",
  "treeFolders",
  "treeOrder",
  "treeCollapsed",
  "treePinned",
  "treeArchived",
  "treeSpots",
  "treeSetup",
  "sidebarViewMode",
  "appliedEdits",
] as const satisfies readonly (keyof SidebarState)[];

export interface SidebarOutbox {
  load(): Promise<SidebarStatePatch[]>;
  save(patches: SidebarStatePatch[]): Promise<void>;
}

export interface SidebarOutboxStorage {
  getItem(key: string): Promise<string | null>;
  setItem(key: string, value: string): Promise<unknown>;
}

/**
 * A patch may also carry fields that exist only on the way to the Host: a set-up, a named
 * restore of a removed folder, field-level folder edits, what a removal expects to find, the
 * identity of a structural edit and the thread entries whose saved position is dropped.
 */
const THREAD_FOLDER_PATCH_KEYS: readonly (keyof SidebarStatePatch)[] = [
  ...THREAD_FOLDER_STATE_KEYS,
  "createIfAbsent",
  "restoreFolders",
  "treeFolderEdits",
  "removeExpecting",
  "editId",
  "dropEntries",
];

/**
 * What a sidebar authority with no state yet is seeded with from this device: the sidebar as
 * before, without the thread-folder records. Those came from whichever authority filled this
 * cache, and nothing ties them to the one being seeded.
 */
export function sidebarSeed(state: SidebarState): SidebarState {
  const seed = { ...state };
  for (const key of THREAD_FOLDER_STATE_KEYS) delete seed[key];
  return seed;
}

export interface ThreadFolderPatchParts {
  base: SidebarStatePatch | null;
  threadFolders: SidebarStatePatch | null;
}

function moveKey<K extends keyof SidebarStatePatch>(
  from: SidebarStatePatch,
  to: SidebarStatePatch,
  key: K,
): void {
  if (from[key] !== undefined) to[key] = from[key];
  delete from[key];
}

function hasEdits(patch: SidebarStatePatch): boolean {
  return Object.values(patch).some((value) => value !== undefined);
}

/** A patch's thread-folder records apart from the rest; an empty part is null. */
export function splitThreadFolderPatch(patch: SidebarStatePatch): ThreadFolderPatchParts {
  const base: SidebarStatePatch = { ...patch };
  const threadFolders: SidebarStatePatch = {};
  for (const key of THREAD_FOLDER_PATCH_KEYS) moveKey(base, threadFolders, key);
  return {
    base: hasEdits(base) ? base : null,
    threadFolders: hasEdits(threadFolders) ? threadFolders : null,
  };
}

function readThreadFolderOutbox(value: string | null): SidebarStatePatch[] {
  if (value === null) return [];
  let stored: unknown;
  try {
    stored = JSON.parse(value);
  } catch (error) {
    // Text that is not JSON holds no edit that could be sent; anything else is not ours to hide.
    if (error instanceof SyntaxError) return [];
    throw error;
  }
  if (!Array.isArray(stored)) return [];
  const patches: SidebarStatePatch[] = [];
  for (const entry of stored) {
    const parsed = SidebarStatePatchSchema.safeParse(entry);
    const kept = parsed.success ? splitThreadFolderPatch(parsed.data).threadFolders : null;
    if (kept) patches.push(kept);
  }
  return patches;
}

/**
 * The edits waiting for one sidebar authority, kept across reloads under two keys. The first is
 * the outbox every app version reads and rewrites. Thread-folder edits wait under the second:
 * an earlier app would strip them from the first, send what is left and write back an empty
 * outbox, and they would be gone.
 */
export function createSidebarOutbox(
  storage: SidebarOutboxStorage,
  serverId: string,
): SidebarOutbox {
  const sharedKey = `sidebar-sync-outbox:${serverId}`;
  const threadFoldersKey = `sidebar-thread-folders-outbox:${serverId}`;
  return {
    async load(): Promise<SidebarStatePatch[]> {
      const shared = await storage.getItem(sharedKey);
      const base = shared === null ? [] : SidebarStatePatchSchema.array().parse(JSON.parse(shared));
      // Ordinary edits first, then folder edits: their order relative to each other is not
      // kept. That is sound only while the two touch different keys, so a key that one kind of
      // edit shares with the other must not be added.
      return [...base, ...readThreadFolderOutbox(await storage.getItem(threadFoldersKey))];
    },
    async save(patches: SidebarStatePatch[]): Promise<void> {
      const parts = patches.map(splitThreadFolderPatch);
      const base = parts.flatMap((part) => (part.base ? [part.base] : []));
      const threadFolders = parts.flatMap((part) =>
        part.threadFolders ? [part.threadFolders] : [],
      );
      // The folder edits first: if the second write fails, the shared outbox still names the
      // ordinary edits and the save is retried whole.
      await storage.setItem(threadFoldersKey, JSON.stringify(threadFolders));
      await storage.setItem(sharedKey, JSON.stringify(base));
    },
  };
}
