import { expect, test } from "vitest";
import { THREAD_FOLDER_ID_LABEL } from "@getpaseo/protocol/agent-labels";
import {
  applySidebarStatePatch,
  emptySidebarState,
  type SidebarState,
  type SidebarStatePatch,
} from "@getpaseo/protocol/sidebar-state";
import { createFolderSidebarActions, setAllFoldersCollapsedPatch, type ThreadRef } from "./actions";
import { folderPlacesOf } from "./folder-places";
import { filterFolderTree } from "./project-filter";
import {
  buildFolderTree,
  flattenFolderTree,
  folderTreeEntries,
  type FolderViewThread,
} from "./rows";
import { readTreeState, treeFolderEntry, treeThreadEntry, type TreePatch } from "./tree-wire";

/** A starting tree built through the Host's own rules: a create, then one arrangement per list. */
function seeded(...patches: SidebarStatePatch[]): SidebarState {
  return patches.reduce(applySidebarStatePatch, emptySidebarState());
}

const JOBS = { id: "jobs", name: "Jobs", parentId: null, createdAt: "2026-12-01T00:00:00.000Z" };

/**
 * The actions over the Host's own patch rules, with thread labels kept as a daemon would. Each
 * device in a test takes its own `idPrefix`, so two devices never send the same `editId`.
 */
function harness(threadIds: string[], initial: SidebarState = emptySidebarState(), idPrefix = "f") {
  let state: SidebarState = initial;
  const labels = new Map<string, string>();
  /** The folders of the projects a filter chose; null without one. */
  const filter: { chosen: string[] | null } = { chosen: null };
  let nextId = 0;
  /** What the next label writes do; a daemon stores the label unless told otherwise. */
  const writes: ("stored" | "refused" | "failed")[] = [];
  /** Ids the next new folders get, for the case of an id that is already taken. */
  const ids: string[] = [];
  const listeners: ((patch: TreePatch) => void)[] = [];
  function onCommit(listener: (patch: TreePatch) => void): void {
    listeners.push(listener);
  }
  function threads(): FolderViewThread[] {
    return threadIds.map((id) => ({
      serverId: "host",
      id,
      title: id,
      labels: labels.has(id) ? { [THREAD_FOLDER_ID_LABEL]: labels.get(id) } : {},
      spaceId: null,
      projectKey: null,
      directoryKey: null,
      worktree: false,
      starterId: null,
      archived: false,
    }));
  }
  function built() {
    const tree = buildFolderTree({ tree: readTreeState(state), threads: threads() });
    const { chosen } = filter;
    return chosen === null ? tree : filterFolderTree(tree, (id) => chosen.includes(id));
  }
  const actions = createFolderSidebarActions({
    tree: () => readTreeState(state),
    entries: (folderId) => folderTreeEntries(built(), folderId),
    pinned: () => built().pinned,
    keepsSpots: () => false,
    sorts: () => built().sorted,
    folderOfThread: (thread: ThreadRef) =>
      built().folderOfThread.get(treeThreadEntry(thread.serverId, thread.threadId)) ?? null,
    labelOfThread: (thread: ThreadRef) => labels.get(thread.threadId) ?? null,
    commit: (patch) => {
      for (const listener of listeners) listener(patch);
      state = applySidebarStatePatch(state, patch);
    },
    fileThread: (thread, folderId) => {
      const outcome = writes.shift() ?? "stored";
      if (outcome === "refused") return null;
      if (outcome === "failed")
        return Promise.reject(new Error("The thread's host is disconnected"));
      labels.set(thread.threadId, folderId ?? "");
      return Promise.resolve();
    },
    newId: () => ids.shift() ?? `${idPrefix}${(nextId += 1)}`,
    now: () => "2026-12-19T00:00:00.000Z",
  });
  function outline(): string[] {
    return flattenFolderTree(built()).map(
      (row) =>
        `${"  ".repeat(row.depth)}${row.kind === "folder" ? row.node.folder.name : row.node.thread.id}`,
    );
  }
  return { actions, outline, labels, filter, writes, ids, onCommit, state: () => state };
}

test("moving, removing and re-filing keep every folder and thread, through the Host's own rules", async () => {
  const { actions, outline, labels, state } = harness(["t1", "t2"]);
  const jobs = actions.newFolder({ parentId: null, name: " Jobs " })!;
  const kitchen = actions.newFolder({ parentId: jobs, name: "Kitchen" })!;
  const bath = actions.newFolder({ parentId: null, name: "Bath" })!;
  const t1 = { serverId: "host", threadId: "t1" };
  await actions.moveThread({ thread: t1, targetFolderId: kitchen });
  // A new folder's list is only a position hint, so t2 has no saved place yet and is drawn first.
  expect(outline()).toEqual(["t2", "Bath", "Jobs", "  Kitchen", "    t1"]);

  // A folder never lands inside itself or inside a folder below it.
  expect(actions.moveFolder({ folderId: jobs, targetFolderId: kitchen })).toBe(false);
  expect(actions.moveFolder({ folderId: jobs, targetFolderId: jobs })).toBe(false);
  expect(actions.moveFolder({ folderId: jobs, targetFolderId: "gone" })).toBe(false);
  expect(actions.moveThread({ thread: t1, targetFolderId: "gone" })).toBeNull();

  // Everything inside comes along.
  expect(actions.moveFolder({ folderId: jobs, targetFolderId: bath, position: "first" })).toBe(
    true,
  );
  expect(outline()).toEqual(["t2", "Bath", "  Jobs", "    Kitchen", "      t1"]);

  // D7: removing a folder moves its contents up one level and archives nothing.
  expect(actions.removeFolder(kitchen)).toBe(true);
  expect(outline()).toEqual(["t2", "Bath", "  Jobs", "    t1"]);
  expect(labels.get("t1")).toBe(kitchen);
  expect(state().folderForward).toEqual({ [kitchen]: jobs });

  // The top is an empty label, which is an answer and not "file by rule".
  await actions.moveThread({ thread: t1, targetFolderId: null, position: { before: null } });
  expect(labels.get("t1")).toBe("");
  expect(outline()).toEqual(["t2", "Bath", "  Jobs", "t1"]);

  expect(actions.setFolderPinned({ folderId: jobs, pinned: true })).toBe(true);
  expect(actions.setFolderPinned({ folderId: jobs, pinned: true })).toBe(false);
  expect(actions.setFolderPlace(jobs, { serverId: "host", path: "/work/jobs" })).toBe(true);
  // The first machine stays where an older app reads it; a second one is stored beside it.
  expect(actions.setFolderPlaces(jobs, { laptop: "/home/jobs" })).toBe(true);
  expect(state().folderPlaces).toEqual({ [jobs]: { serverId: "host", path: "/work/jobs" } });
  expect(state().folderPlacesByServer).toEqual({ [jobs]: { laptop: { path: "/home/jobs" } } });
  // Clearing the first machine leaves the other one, and clearing the folder's place takes all.
  expect(actions.setFolderPlaces(jobs, { host: null })).toBe(true);
  expect(folderPlacesOf(readTreeState(state()), jobs)).toEqual([
    { serverId: "laptop", path: "/home/jobs" },
  ]);
  expect(actions.setFolderPlace(jobs, null)).toBe(true);
  expect(folderPlacesOf(readTreeState(state()), jobs)).toEqual([]);
  expect(actions.setFolderPlaces(jobs, { host: "/work/jobs", laptop: "/home/jobs" })).toBe(true);
  expect(actions.renameFolder(jobs, "  ")).toBe(false);
  expect(actions.removeFolder(jobs)).toBe(true);
  // A removed folder's pin and place go with it.
  expect(state().treePinned).toEqual({});
  expect(state().folderPlaces).toEqual({});
});

test("a refused or failed label write is reported and does not report success", async () => {
  const { actions, outline, labels, writes, state } = harness(["t1", "t2"]);
  const jobs = actions.newFolder({ parentId: null, name: "Jobs" })!;
  const t1 = { serverId: "host", threadId: "t1" };
  const before = state();

  // Refused before anything is sent: nothing is done, and the caller is told so.
  writes.push("refused");
  expect(actions.moveThread({ thread: t1, targetFolderId: jobs })).toBeNull();
  expect(state()).toBe(before);

  // The thread's daemon cannot be reached: the error reaches the caller and no order is written.
  writes.push("failed");
  await expect(actions.moveThread({ thread: t1, targetFolderId: jobs })).rejects.toThrow(
    "disconnected",
  );
  expect(state()).toBe(before);
  expect(labels.has("t1")).toBe(false);
  expect(outline()).toEqual(["t1", "t2", "Jobs"]);

  // Stored: the order entry follows the label, not the other way round.
  const moved = actions.moveThread({ thread: t1, targetFolderId: jobs });
  expect(state()).toBe(before);
  await moved;
  expect(outline()).toEqual(["t2", "Jobs", "  t1"]);

  // A reorder inside one folder writes no label, so no write can refuse it.
  writes.push("failed");
  await actions.moveThread({
    thread: { serverId: "host", threadId: "t2" },
    targetFolderId: null,
    position: "first",
  });
  expect(writes).toEqual(["failed"]);
  expect(outline()).toEqual(["t2", "Jobs", "  t1"]);
});

test("a move made while another daemon is not loaded keeps that daemon's saved positions", async () => {
  // `dev` is asleep: its thread has a saved place at the top and in a folder, and is not drawn.
  const { actions, state } = harness(
    ["t1", "t2"],
    seeded(
      { editId: "seed", treeFolders: { jobs: JOBS } },
      {
        treeOrder: {
          root: ["thread:host:t1", "thread:dev:asleep", "folder:jobs", "thread:host:t2"],
        },
      },
      { treeOrder: { "folder:jobs": ["thread:dev:filed"] } },
    ),
  );
  function root() {
    return state().treeOrder?.root;
  }

  actions.newFolder({ parentId: null, name: "Bath" });
  expect(root()).toEqual([
    "folder:f1",
    "thread:host:t1",
    "thread:dev:asleep",
    "folder:jobs",
    "thread:host:t2",
  ]);

  await actions.moveThread({
    thread: { serverId: "host", threadId: "t2" },
    targetFolderId: null,
    position: { before: "thread:host:t1" },
  });
  expect(root()).toEqual([
    "folder:f1",
    "thread:host:t2",
    "thread:host:t1",
    "thread:dev:asleep",
    "folder:jobs",
  ]);

  await actions.moveThread({
    thread: { serverId: "host", threadId: "t1" },
    targetFolderId: "jobs",
  });
  expect(root()).toEqual(["folder:f1", "thread:host:t2", "thread:dev:asleep", "folder:jobs"]);
  // An entry that is not drawn and follows no drawn entry stays where it was, at the start.
  expect(state().treeOrder?.["folder:jobs"]).toEqual(["thread:dev:filed", "thread:host:t1"]);

  expect(actions.moveFolder({ folderId: "jobs", targetFolderId: null, position: "first" })).toBe(
    true,
  );
  expect(root()).toEqual(["folder:jobs", "folder:f1", "thread:host:t2", "thread:dev:asleep"]);
});

test("M7: a folder that is archived, and so not drawn, is no destination for a move or a new folder", async () => {
  const { actions, state } = harness(
    ["t1"],
    seeded(
      {
        editId: "seed",
        treeFolders: {
          away: { id: "away", name: "Away", parentId: null, createdAt: "2026-12-01T00:00:00.000Z" },
          live: { id: "live", name: "Live", parentId: null, createdAt: "2026-12-02T00:00:00.000Z" },
        },
      },
      { treeArchived: { away: { at: "2026-12-19T00:00:00.000Z", threads: [] } } },
    ),
  );
  const before = state();
  expect(
    actions.moveThread({ thread: { serverId: "host", threadId: "t1" }, targetFolderId: "away" }),
  ).toBeNull();
  expect(actions.moveFolder({ folderId: "live", targetFolderId: "away" })).toBe(false);
  expect(actions.newFolder({ parentId: "away", name: "Inside" })).toBeNull();
  expect(state()).toBe(before);
});

test("M12: choosing a folder by name is written on the thread even when the thread already shows there", async () => {
  const { actions, labels } = harness(["t1", "t2"]);
  const t1 = { serverId: "host", threadId: "t1" };
  // A drag inside the top level only reorders: no label is written.
  await actions.moveThread({ thread: t1, targetFolderId: null, position: { before: null } });
  expect(labels.has("t1")).toBe(false);
  // The owner picks "the top" in the move picker: the choice is stored, so a folder made for the
  // thread's Space later does not take the thread.
  await actions.moveThread({ thread: t1, targetFolderId: null, chosen: true });
  expect(labels.get("t1")).toBe("");
  // Chosen again: the label already says so, and nothing is written.
  labels.set("t1", "");
  const before = labels.size;
  await actions.moveThread({ thread: t1, targetFolderId: null, chosen: true });
  expect(labels.size).toBe(before);
});

test("M13, S4, L2, L5: an edit the Host would refuse is declined before anything is written", async () => {
  const { actions, state, ids, outline } = harness(["t1", "t2"]);
  const jobs = actions.newFolder({ parentId: null, name: "Jobs" })!;
  const before = state();
  const long = "x".repeat(201);

  expect(actions.newFolder({ parentId: null, name: long })).toBeNull();
  expect(actions.renameFolder(jobs, long)).toBe(false);
  // L5: an id that is already a folder is not reused, so no live folder is replaced.
  ids.push(jobs);
  expect(actions.newFolder({ parentId: null, name: "Other" })).toBeNull();
  // S4: a place is checked against the protocol's own shape before it is stored.
  expect(actions.setFolderPlace(jobs, { serverId: "host", path: "" })).toBe(false);
  expect(actions.setFolderPlace(jobs, { serverId: " ", path: "/work" })).toBe(false);
  expect(actions.setFolderPlace(jobs, { serverId: "host", path: "   " })).toBe(false);
  expect(actions.setFolderPlace(jobs, { serverId: "host", path: "/a\0b" })).toBe(false);
  expect(actions.setFolderPlace("gone", { serverId: "host", path: "/work" })).toBe(false);
  expect(state()).toBe(before);
  expect(actions.setFolderPlace(jobs, { serverId: "host", path: "/work/jobs" })).toBe(true);

  // L2: dropping a row before itself leaves the order as it was.
  const order = outline();
  await actions.moveThread({
    thread: { serverId: "host", threadId: "t1" },
    targetFolderId: null,
    position: { before: "thread:host:t1" },
  });
  expect(outline()).toEqual(order);
});

test("M13: a container already at the order limit takes the move and leaves the row unplaced", async () => {
  const full = Array.from({ length: 10000 }, (_, index) => `thread:dev:asleep-${index}`);
  const { actions, state, labels } = harness(
    ["t1"],
    seeded({ editId: "seed", treeFolders: { jobs: JOBS } }, { treeOrder: { "folder:jobs": full } }),
  );
  await actions.moveThread({
    thread: { serverId: "host", threadId: "t1" },
    targetFolderId: "jobs",
  });
  expect(labels.get("t1")).toBe("jobs");
  expect(state().treeOrder?.["folder:jobs"]).toHaveLength(10000);
});

test("M3: a rename or a move that arrives late changes one field and never brings a folder back", () => {
  const first = harness([]);
  const jobs = first.actions.newFolder({ parentId: null, name: "Jobs" })!;
  const bath = first.actions.newFolder({ parentId: null, name: "Bath" })!;
  const shared = first.state();

  // Two devices start from the same tree. One renames; the other moves, then removes.
  const renamer = harness([], shared, "r");
  const mover = harness([], shared, "m");
  const sent: TreePatch[] = [];
  renamer.onCommit((patch) => sent.push(patch));
  expect(renamer.actions.renameFolder(jobs, "Jobs, renamed")).toBe(true);
  expect(mover.actions.moveFolder({ folderId: jobs, targetFolderId: bath })).toBe(true);

  // The rename reaches the Host after the move: the newer parent stands, and the name changes.
  const moved = applySidebarStatePatch(mover.state(), sent[0]!);
  expect(moved.treeFolders?.[jobs]).toMatchObject({ name: "Jobs, renamed", parentId: bath });

  // The rename reaches the Host after the folder was removed: the folder stays removed.
  expect(mover.actions.removeFolder(jobs)).toBe(true);
  const removed = applySidebarStatePatch(mover.state(), sent[0]!);
  expect(removed.treeFolders?.[jobs]).toBeUndefined();
  expect(removed.folderForward).toEqual({ [jobs]: bath });
});

test("setAllFoldersCollapsedPatch atomically collapses and expands all listed folders", () => {
  const { actions, state } = harness(["t1", "t2"]);
  const jobs = actions.newFolder({ parentId: null, name: "Jobs" })!;
  const kitchen = actions.newFolder({ parentId: jobs, name: "Kitchen" })!;
  const bath = actions.newFolder({ parentId: null, name: "Bath" })!;

  const collapseAll = setAllFoldersCollapsedPatch(
    readTreeState(state()),
    [jobs, kitchen, bath, "missing"],
    true,
  );
  expect(collapseAll).toEqual({
    treeCollapsed: { [jobs]: true, [kitchen]: true, [bath]: true },
  });

  const afterCollapse = applySidebarStatePatch(state(), collapseAll!);
  expect(setAllFoldersCollapsedPatch(readTreeState(afterCollapse), [jobs, kitchen], true)).toBe(
    null,
  );

  const expandAll = setAllFoldersCollapsedPatch(
    readTreeState(afterCollapse),
    [jobs, kitchen, bath],
    false,
  );
  expect(expandAll).toEqual({
    treeCollapsed: { [jobs]: null, [kitchen]: null, [bath]: null },
  });
});

test("an edit under a project filter keeps the folders it hides where they were", () => {
  const { actions, outline, filter } = harness([]);
  const make = (name: string, parentId: string | null = null) =>
    actions.newFolder({ parentId, name })!;
  const [oak, elm, , fir] = ["Oak", "Elm", "Ash", "Fir"].map((name) => make(name));
  make("Elm shed", elm);
  make("Fir attic", fir);
  // New folders go first, so the last one made leads.
  expect(outline()).toEqual(["Fir", "  Fir attic", "Ash", "Elm", "  Elm shed", "Oak"]);

  filter.chosen = [fir!, oak!];
  expect(outline()).toEqual(["Fir", "Oak"]);
  expect(
    actions.moveFolder({
      folderId: oak!,
      targetFolderId: null,
      position: { before: treeFolderEntry(fir!) },
    }),
  ).toBe(true);
  expect(outline()).toEqual(["Oak", "Fir"]);
  // It is taken away as a name; the hidden folder in it moves up.
  expect(actions.removeFolder(fir!)).toBe(true);

  filter.chosen = null;
  expect(outline()).toEqual(["Oak", "Fir attic", "Ash", "Elm", "  Elm shed"]);
});
