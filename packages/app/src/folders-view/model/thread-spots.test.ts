import { describe, expect, test } from "vitest";
import { THREAD_FOLDER_ID_LABEL } from "@getpaseo/protocol/agent-labels";
import {
  applySidebarStatePatch,
  emptySidebarState,
  SidebarStateSchema,
  type SidebarState,
} from "@getpaseo/protocol/sidebar-state";
import { prepareMove } from "@/folders-view/dialogs/move-policy";
import type { FolderDrop } from "@/folders-view/list/drop-rules";
import { dropWithUndo } from "@/folders-view/list/drop-undo";
import { createFolderSidebarActions, type EntryPosition } from "./actions";
import {
  buildFolderTree,
  flattenFolderTree,
  folderTreeEntries,
  type FolderViewThread,
} from "./rows";
import { findTidyCandidates, planTidy, planTidyUndo, type TidyUndo } from "./tidy";
import { readTreeState, treeThreadEntry, type ThreadSpot, type TreePatch } from "./tree-wire";

const JOBS = "jobs";
const FOLDERS = { [JOBS]: null, kitchen: JOBS, deck: JOBS, other: null };

interface Times {
  created: number;
  active: number;
}

function ref(id: string) {
  return { serverId: "host", threadId: id };
}

function entryOf(id: string): string {
  return Object.hasOwn(FOLDERS, id) ? `folder:${id}` : treeThreadEntry("host", id);
}

function withFolders(): SidebarState {
  const treeFolders = Object.fromEntries(
    Object.entries(FOLDERS).map(([id, parentId], index) => [
      id,
      { id, name: id, parentId, createdAt: `2026-12-0${index + 1}T00:00:00.000Z` },
    ]),
  );
  const treeOrder = { [entryOf(JOBS)]: [entryOf("kitchen"), entryOf("deck")] };
  return applySidebarStatePatch(emptySidebarState(), { editId: "folders", treeFolders, treeOrder });
}

/** The folder sidebar over the Host's own patch rules: `a` is the newest thread, then `b`, `c`. */
function sidebar({ keepsSpots = true, state = withFolders() } = {}) {
  let stored = state;
  let nextId = 0;
  let sort: "stock" | keyof Times = "created";
  const times = new Map<string, Times>();
  const labels = new Map<string, string>();
  /** Each thread another one started, and which. */
  const starters = new Map<string, string>();
  const pinned = new Set<string>();
  /** With the stock setting these come first, as threads that ask for something do. */
  const urgent = new Set<string>();
  const sent: TreePatch[] = [];
  /** What happens elsewhere while the Host is asked to file the next thread. */
  let meanwhile: (() => unknown) | null = null;

  function add(id: string, created: number, folderId = JOBS): void {
    times.set(id, { created, active: created });
    labels.set(id, folderId);
  }
  add("a", 30);
  add("b", 20);
  add("c", 10);

  function built() {
    const clock = sort === "stock" ? null : sort;
    const ids = [...times.keys()];
    const byUrgency = [
      ...ids.filter((id) => urgent.has(id)),
      ...ids.filter((id) => !urgent.has(id)),
    ];
    const threads = byUrgency.map(
      (id): FolderViewThread => ({
        serverId: "host",
        id,
        title: id,
        labels: { [THREAD_FOLDER_ID_LABEL]: labels.get(id) },
        spaceId: null,
        projectKey: null,
        directoryKey: null,
        worktree: false,
        starterId: starters.get(id) ?? null,
        archived: false,
      }),
    );
    return buildFolderTree({
      tree: readTreeState(stored),
      threads,
      pinnedThreads: new Set([...pinned].map(entryOf)),
      keepsSpots,
      ...(clock
        ? { threadOrder: (left, right) => times.get(right.id)![clock] - times.get(left.id)![clock] }
        : {}),
    });
  }
  function commit(patch: TreePatch): void {
    sent.push(patch);
    stored = applySidebarStatePatch(stored, patch);
  }
  const actions = createFolderSidebarActions({
    tree: () => readTreeState(stored),
    entries: (folderId) => folderTreeEntries(built(), folderId),
    pinned: () => built().pinned,
    keepsSpots: () => keepsSpots,
    sorts: () => built().sorted,
    folderOfThread: (thread) => built().folderOfThread.get(entryOf(thread.threadId)) ?? null,
    labelOfThread: (thread) => labels.get(thread.threadId) ?? null,
    commit,
    fileThread: (thread, folderId) => {
      labels.set(thread.threadId, folderId ?? "");
      const act = meanwhile;
      meanwhile = null;
      act?.();
      return Promise.resolve();
    },
    newId: () => `id-${(nextId += 1)}`,
    now: () => "2026-12-22T00:00:00.000Z",
  });

  let undo: TidyUndo | null = null;
  /** Folds every folder that holds one thread, as the tidy runner commits it. */
  function tidy(): void {
    const tree = readTreeState(stored);
    const listed = findTidyCandidates(built(), tree, { complete: true });
    const choices = {
      complete: true,
      listed,
      naming: "thread",
      at: "now",
      editId: "tidy",
    } as const;
    const plan = planTidy(built(), tree, choices);
    undo = plan.undo;
    for (const patch of plan.patches) {
      if (patch.removeExpecting) actions.removeFolders(patch);
      else stored = applySidebarStatePatch(stored, patch);
    }
  }
  function undoTidy(): void {
    const plan = planTidyUndo({
      state: readTreeState(stored),
      undo: undo!,
      currentTitle: () => null,
      takesPlace: ({ threadId }) => times.has(threadId) && !pinned.has(threadId),
      editId: "undo",
    });
    for (const patch of plan.patches) stored = applySidebarStatePatch(stored, patch);
  }

  /** What one folder shows, top to bottom. */
  function drawn(folderId = JOBS): string {
    return folderTreeEntries(built(), folderId)
      .map((entry) => entry.slice(entry.lastIndexOf(":") + 1))
      .join(" ");
  }
  function position(before: string | null): EntryPosition {
    return { before: before === null ? null : entryOf(before) };
  }
  return {
    actions,
    add,
    addUnder(starter: string, id: string, folderId: string): void {
      add(id, 5, folderId);
      starters.set(id, starter);
    },
    filedIn: (id: string) => labels.get(id),
    drawn,
    pinned,
    urgent,
    sent,
    read: () => stored,
    apply: (patch: TreePatch) => {
      stored = applySidebarStatePatch(stored, patch);
    },
    tidy,
    undoTidy,
    whileFiling: (act: () => unknown) => {
      meanwhile = act;
    },
    remove: (id: string) => times.delete(id),
    touch: (id: string, active: number) => {
      times.get(id)!.active = active;
    },
    sortBy: (next: typeof sort) => {
      sort = next;
    },
    /** Lets a thread go just above another row, or below the last one. */
    drag: (id: string, before: string | null, folderId = JOBS) =>
      actions.moveThread({ thread: ref(id), targetFolderId: folderId, position: position(before) }),
    /** Lets a thread go on the folder's own row, which names no place in it. */
    dropOnFolder: (id: string, folderId: string) =>
      actions.moveThread({
        thread: ref(id),
        targetFolderId: folderId,
        position: { before: null },
        sorts: true,
      }),
    dragFolder: (id: string, before: string | null, folderId = JOBS) =>
      actions.moveFolder({
        folderId: id,
        targetFolderId: folderId,
        position: { before: before === null ? null : entryOf(before) },
      }),
    /** Drags a row into another folder, just above another row, and hands back its Undo. */
    async dragAway(id: string, before: string | null, folderId: string) {
      const dragged = flattenFolderTree(built()).find((row) => row.key === entryOf(id))!;
      const move = { targetFolderId: folderId, position: position(before) };
      const drop: FolderDrop =
        dragged.kind === "folder"
          ? { kind: "folder", from: JOBS, move: { folderId: id, ...move } }
          : { kind: "thread", moves: [{ thread: ref(id), ...move }] };
      const outcome = await dropWithUndo({
        dragged,
        drop,
        ports: {
          actions,
          paused: () => false,
          hostOnline: () => true,
          watchHostAnswer: () => ({ acknowledged: Promise.resolve(true), stop: () => {} }),
          parentOf: (parent) => built().parents.get(parent),
          entries: (parent) => folderTreeEntries(built(), parent),
          spots: () => readTreeState(stored).treeSpots,
          restoreSpots: (treeSpots) => commit({ treeSpots }),
          placeOf: (moving) =>
            moving.kind === "folder" ? built().parents.get(moving.folderId) : labels.get(id),
        },
      });
      return outcome.undo!;
    },
    moveTo: (id: string, folderId: string) => {
      const from = labels.get(id)!;
      const plan = prepareMove({
        parents: built().parents,
        moving: { kind: "thread" },
        from,
        to: folderId,
        actions,
        thread: ref(id),
        place: () => labels.get(id),
        spot: readTreeState(stored).treeSpots[entryOf(id)],
      });
      if (plan.refusal !== null) throw new Error("The move was refused");
      return plan;
    },
  };
}

type Sidebar = ReturnType<typeof sidebar>;

/** What the owner does, and what the folder shows after each step. */
const CASES: { name: string; steps: [(it: Sidebar) => unknown, string][] }[] = [
  {
    name: "a dragged thread stays first while the others sort and a new one arrives",
    steps: [
      [(it) => it.drag("c", "a"), "c a b kitchen deck"],
      [(it) => it.add("d", 25), "c a d b kitchen deck"],
    ],
  },
  {
    name: "a thread that becomes active moves up among the sorted ones",
    steps: [
      [(it) => it.sortBy("active"), "a b c kitchen deck"],
      [(it) => it.drag("c", "a"), "c a b kitchen deck"],
      [(it) => it.touch("b", 99), "c b a kitchen deck"],
    ],
  },
  {
    name: "a thread put third stays third",
    steps: [
      [(it) => it.drag("a", "kitchen"), "b c a kitchen deck"],
      [(it) => it.add("d", 40), "d b a c kitchen deck"],
      [(it) => it.add("e", 50), "e d a b c kitchen deck"],
    ],
  },
  {
    name: "two placed threads both keep their spots",
    steps: [
      [(it) => it.add("d", 5), "a b c d kitchen deck"],
      [(it) => it.drag("a", "d"), "b c a d kitchen deck"],
      [(it) => it.drag("d", "b"), "d b a c kitchen deck"],
      [(it) => it.add("e", 50), "d e a b c kitchen deck"],
    ],
  },
  {
    name: "a thread dropped just above a placed one takes its spot and pushes it down one",
    steps: [
      [(it) => it.drag("c", "a"), "c a b kitchen deck"],
      [(it) => it.drag("b", "c"), "b c a kitchen deck"],
      [(it) => it.add("d", 50), "b c d a kitchen deck"],
    ],
  },
  {
    name: "a placed thread is last while too few are left, and back in its spot with them",
    steps: [
      [(it) => it.drag("a", "kitchen"), "b c a kitchen deck"],
      [(it) => it.remove("b"), "c a kitchen deck"],
      [(it) => it.remove("c"), "a kitchen deck"],
      [(it) => (it.add("b", 20), it.add("c", 10), it.add("d", 5)), "b c a d kitchen deck"],
    ],
  },
  {
    name: "a dragged folder keeps its hand order and no thread stops sorting",
    steps: [
      [(it) => it.dragFolder("deck", "kitchen"), "a b c deck kitchen"],
      [(it) => it.dragFolder("deck", "b"), "a deck b c kitchen"],
      [(it) => it.sortBy("active"), "a deck b c kitchen"],
      [(it) => it.touch("c", 99), "c deck a b kitchen"],
    ],
  },
  {
    name: "a folder dragged in beside a placed thread lands where it was dropped",
    steps: [
      [(it) => it.drag("c", "a"), "c a b kitchen deck"],
      [(it) => it.dragFolder("other", "c"), "other c a b kitchen deck"],
      [(it) => it.add("d", 40), "other c d a b kitchen deck"],
    ],
  },
  {
    name: "a thread put between two subfolders stays there while the others sort above them",
    steps: [
      [(it) => it.drag("c", "deck"), "a b kitchen c deck"],
      [(it) => it.add("d", 50), "d a b kitchen c deck"],
      [(it) => it.drag("d", "deck"), "a b kitchen c d deck"],
      [(it) => it.add("e", 60), "e a b kitchen c d deck"],
    ],
  },
  {
    name: "a folder put among threads moves no placed thread, nor does its leaving",
    steps: [
      [(it) => it.drag("a", "kitchen"), "b c a kitchen deck"],
      [(it) => it.dragFolder("deck", "c"), "b deck c a kitchen"],
      [(it) => it.add("d", 50), "d b deck c a kitchen"],
      [(it) => it.dragFolder("deck", null, "other"), "d b c a kitchen"],
    ],
  },
  {
    name: "a thread let go just below a placed one lands there, from above too",
    steps: [
      [(it) => it.drag("c", "b"), "a c b kitchen deck"],
      [(it) => it.drag("a", "b"), "c a b kitchen deck"],
      [(it) => it.add("d", 50), "c a d b kitchen deck"],
    ],
  },
  {
    name: "a thread let go below a placed one moves up only what stood lower because of it",
    steps: [
      [(it) => (it.add("d", 5), it.add("e", 1)), "a b c d e kitchen deck"],
      [(it) => it.drag("e", "c"), "a b e c d kitchen deck"],
      [(it) => it.drag("b", "c"), "a e b c d kitchen deck"],
    ],
  },
  {
    name: "a placed thread keeps its number after a folder is made above it",
    steps: [
      [(it) => (it.add("d", 5), it.add("e", 1)), "a b c d e kitchen deck"],
      [(it) => it.drag("e", "c"), "a b e c d kitchen deck"],
      [
        (it) => it.actions.newFolder({ parentId: JOBS, name: "New" }),
        "id-1 a b e c d kitchen deck",
      ],
      [(it) => it.remove("a"), "id-1 b c e d kitchen deck"],
      [(it) => it.actions.removeFolder("id-1"), "b c e d kitchen deck"],
      [(it) => it.add("a", 30), "a b e c d kitchen deck"],
    ],
  },
  {
    name: "a placed thread keeps its number after a folder is dragged across it",
    steps: [
      [(it) => (it.add("d", 5), it.drag("d", "b")), "a d b c kitchen deck"],
      [(it) => it.dragFolder("deck", "a"), "deck a d b c kitchen"],
      [(it) => it.remove("a"), "deck b d c kitchen"],
      [(it) => it.dragFolder("deck", "d"), "b deck d c kitchen"],
      [(it) => it.add("e", 1), "b c deck d e kitchen"],
    ],
  },
  {
    name: "a pinned thread is saved among the threads, so unpinning it sends none above a folder",
    steps: [
      [(it) => (it.add("d", 5), it.dragFolder("deck", "a")), "deck a b c d kitchen"],
      [(it) => it.pinned.add("c"), "c deck a b d kitchen"],
      [(it) => it.drag("d", "a"), "c deck d a b kitchen"],
      [(it) => it.pinned.delete("c"), "deck d a b c kitchen"],
    ],
  },
  {
    name: "a short list keeps the spots it cannot show yet",
    steps: [
      [(it) => (it.add("d", 5), it.add("e", 4)), "a b c d e kitchen deck"],
      [(it) => it.drag("a", "kitchen"), "b c d e a kitchen deck"],
      [(it) => (it.remove("b"), it.remove("c")), "d e a kitchen deck"],
      [(it) => it.drag("e", "d"), "e d a kitchen deck"],
      [(it) => (it.add("b", 20), it.add("c", 10)), "e b c d a kitchen deck"],
    ],
  },
  {
    name: "Move to folder sorts the thread in, and out of its old spot",
    steps: [
      [(it) => it.drag("c", "a"), "c a b kitchen deck"],
      [(it) => it.moveTo("c", "kitchen").apply(), "a b kitchen deck"],
      [(it) => it.moveTo("c", JOBS).apply(), "a b c kitchen deck"],
    ],
  },
  {
    name: "a thread dropped on a folder's row sorts in it",
    steps: [
      [(it) => it.add("x", 25, "other"), "a b c kitchen deck"],
      [(it) => it.dropOnFolder("x", JOBS), "a x b c kitchen deck"],
      [(it) => it.drag("c", "a"), "c a x b kitchen deck"],
      [(it) => it.dropOnFolder("c", JOBS), "a x b c kitchen deck"],
    ],
  },
  {
    name: "a thread refiled by its label alone sorts in the new folder",
    steps: [
      [(it) => it.drag("a", "kitchen"), "b c a kitchen deck"],
      [(it) => (it.add("x", 5, "other"), it.drag("x", null, "other")), "b c a kitchen deck"],
      [(it) => it.add("x", 15, JOBS), "b x a c kitchen deck"],
    ],
  },
  {
    name: "filing or starting a thread, or making a folder, stops no thread from sorting",
    steps: [
      [(it) => (it.add("x", 15, "other"), it.moveTo("x", JOBS).apply()), "a b x c kitchen deck"],
      [(it) => it.actions.newFolder({ parentId: JOBS, name: "New" }), "id-1 a b x c kitchen deck"],
      [(it) => it.add("d", 25), "id-1 a d b x c kitchen deck"],
      [(it) => (it.sortBy("active"), it.touch("c", 99)), "id-1 c a d b x kitchen deck"],
      [
        (it) => (it.add("y", 1, "other"), it.moveTo("y", JOBS).apply()),
        "id-1 c a d b x y kitchen deck",
      ],
    ],
  },
  {
    name: "pinned rows come first and spots count below them",
    steps: [
      [(it) => it.pinned.add("b"), "b a c kitchen deck"],
      [(it) => it.drag("c", "a"), "b c a kitchen deck"],
      [(it) => it.add("d", 40), "b c d a kitchen deck"],
      [(it) => it.pinned.add("a"), "b a c d kitchen deck"],
      [(it) => it.pinned.add("c"), "b c a d kitchen deck"],
      [(it) => (it.pinned.delete("b"), it.pinned.delete("a")), "c d a b kitchen deck"],
      [(it) => it.pinned.delete("c"), "c d a b kitchen deck"],
    ],
  },
  {
    name: "a placed thread stays through a change of the clock and of Thread order",
    steps: [
      [(it) => it.drag("c", "a"), "c a b kitchen deck"],
      [(it) => (it.touch("b", 99), it.sortBy("active")), "c b a kitchen deck"],
      [(it) => (it.sortBy("stock"), it.urgent.add("b")), "c b a kitchen deck"],
      [(it) => it.sortBy("created"), "c a b kitchen deck"],
    ],
  },
  {
    name: "with nothing set, the most urgent threads keep coming first around a dragged one",
    steps: [
      [(it) => (it.sortBy("stock"), it.drag("a", "kitchen")), "b c a kitchen deck"],
      [(it) => it.urgent.add("c"), "c b a kitchen deck"],
      [(it) => (it.add("d", 5), it.urgent.add("d")), "c d a b kitchen deck"],
      [(it) => it.urgent.clear(), "b c a d kitchen deck"],
    ],
  },
  {
    name: "with nothing set, filing a thread or arranging folders stops no thread from sorting",
    steps: [
      [(it) => (it.sortBy("stock"), it.dragFolder("deck", "kitchen")), "a b c deck kitchen"],
      [(it) => (it.add("x", 5, "other"), it.moveTo("x", JOBS).apply()), "a b c x deck kitchen"],
      [(it) => it.actions.newFolder({ parentId: JOBS, name: "New" }), "id-2 a b c x deck kitchen"],
      [(it) => it.urgent.add("x"), "id-2 x a b c deck kitchen"],
    ],
  },
  {
    name: "a dragged thread keeps its place when its folder goes",
    steps: [
      [(it) => (it.add("x", 8, "deck"), it.add("y", 5, "deck")), "a b c kitchen deck"],
      [(it) => it.drag("y", "x", "deck"), "a b c kitchen deck"],
      [(it) => it.actions.removeFolder("deck"), "a b c kitchen y x"],
      [(it) => it.add("z", 50), "z a b c kitchen y x"],
    ],
  },
  {
    name: "Tidy keeps a dragged thread in its place, and its Undo gives every place back",
    steps: [
      [(it) => (it.drag("c", "deck"), it.add("k", 99, "kitchen")), "a b kitchen c deck"],
      [(it) => (it.add("x", 60, "deck"), it.drag("x", null, "deck")), "a b kitchen c deck"],
      [(it) => it.tidy(), "k a b c x"],
      [(it) => it.drag("b", "a"), "k b a c x"],
      [(it) => it.undoTidy(), "b a kitchen c deck"],
      [(it) => it.add("e", 1, "deck"), "b a kitchen c deck"],
      [(it) => it.actions.removeFolder("deck"), "b a kitchen c x e"],
    ],
  },
  {
    name: "Undo of a tidy counts no pinned thread, above the folder or below it",
    steps: [
      [(it) => (it.drag("c", "b"), it.add("k", 15, "kitchen")), "a c b kitchen deck"],
      [(it) => (it.add("d", 9), it.add("e", 8), it.add("f", 19)), "a c b f d e kitchen deck"],
      [(it) => it.dragFolder("kitchen", "d"), "a c b f kitchen d e deck"],
      [(it) => it.drag("e", "deck"), "a c b f kitchen d e deck"],
      [(it) => it.pinned.add("a"), "a b c f kitchen d e deck"],
      [(it) => it.tidy(), "a b c f k d e deck"],
      [(it) => it.undoTidy(), "a b c f kitchen d e deck"],
      [(it) => it.pinned.delete("a"), "a c b f kitchen d e deck"],
      [(it) => (it.remove("f"), it.dragFolder("kitchen", "a")), "kitchen a c b d e deck"],
    ],
  },
  {
    name: "a dragged row takes no thread along whose computer is asleep",
    steps: [
      [(it) => it.dragFolder("deck", "c"), "a b deck c kitchen"],
      [(it) => (it.remove("a"), it.drag("b", null)), "deck c kitchen b"],
      [(it) => it.add("a", 30), "a deck c kitchen b"],
    ],
  },
  {
    name: "a thread dropped in from another folder lands where the line showed, beside a placed one",
    steps: [
      [(it) => (it.add("d", 5), it.add("e", 4)), "a b c d e kitchen deck"],
      [(it) => it.drag("d", "e"), "a b c d e kitchen deck"],
      [(it) => (it.add("x", 99, "other"), it.drag("x", "c")), "a b x d c e kitchen deck"],
    ],
  },
  {
    name: "a folder made while a placed thread's computer is asleep does not stand below it",
    steps: [
      [(it) => it.drag("c", "b"), "a c b kitchen deck"],
      [(it) => it.remove("c"), "a b kitchen deck"],
      [(it) => it.actions.newFolder({ parentId: JOBS, name: "New" }), "id-1 a b kitchen deck"],
      [(it) => it.add("c", 10), "id-1 a c b kitchen deck"],
    ],
  },
  {
    name: "a placed thread too few are left for is back in its spot after a folder was made",
    steps: [
      [(it) => (it.add("d", 5), it.drag("a", "kitchen")), "b c d a kitchen deck"],
      [(it) => it.remove("c"), "b d a kitchen deck"],
      [(it) => it.actions.newFolder({ parentId: JOBS, name: "New" }), "id-1 b d a kitchen deck"],
      [(it) => it.add("c", 10), "id-1 b c d a kitchen deck"],
    ],
  },
];

describe("a thread you drag keeps the spot you put it in", () => {
  test.each(CASES)("$name", async ({ steps }) => {
    const it = sidebar();
    expect(it.drawn()).toBe("a b c kitchen deck");
    for (const [act, shown] of steps) {
      await act(it);
      expect(it.drawn()).toBe(shown);
    }
  });

  test.each([
    ["a thread that sorts", "b"],
    ["a thread with a spot", "c"],
    ["a folder", "deck"],
  ])("Undo of a drag puts %s back, and the placed threads around it", async (_name, id) => {
    const it = sidebar();
    it.addUnder("b", "helper", "kitchen");
    await it.drag("c", "a");
    it.add("x", 50, "other");
    it.add("y", 40, "other");
    await it.drag("y", "x", "other");
    const spots = it.read().treeSpots;
    const shown = [it.drawn(), it.drawn("other")];
    expect(shown).toEqual(["c a b kitchen deck", "y x"]);

    const undo = await it.dragAway(id, "y", "other");
    expect(it.drawn("other")).toBe(`${id} y x`);
    await expect(undo()).resolves.toBe(true);
    expect([it.drawn(), it.drawn("other")]).toEqual(shown);
    expect(it.read().treeSpots).toEqual(spots);
    // A thread drawn under the dragged one stays filed where it was.
    expect(it.filedIn("helper")).toBe("kitchen");
  });

  test("Undo of a drag leaves alone what else was dragged while the Host was asked", async () => {
    const it = sidebar();
    for (const [id, folderId] of [
      ["x", "other"],
      ["k", "kitchen"],
      ["l", "kitchen"],
      ["m", "deck"],
      ["n", "deck"],
    ] as const)
      it.add(id, 5, folderId);
    it.whileFiling(() => it.drag("l", "k", "kitchen"));
    const undo = await it.dragAway("a", "x", "other");
    it.whileFiling(() => it.drag("n", "m", "deck"));
    await expect(undo()).resolves.toBe(true);
    expect(it.drawn()).toBe("a b c kitchen deck");
    expect(it.drawn("kitchen")).toBe("l k");
    expect(it.drawn("deck")).toBe("n m");
    expect(Object.keys(it.read().treeSpots ?? {}).toSorted()).toEqual(["l", "n"].map(entryOf));
  });

  test("a thread dragged between two subfolders stays there", async () => {
    const it = sidebar();
    await it.drag("a", null, "kitchen");
    it.add("k", 50, "deck");
    it.add("l", 40, "deck");
    await it.drag("a", "l", "deck");
    expect(it.drawn("deck")).toBe("k a l");
    it.add("m", 60, "deck");
    expect(it.drawn("deck")).toBe("m a k l");
  });

  test("Undo of a move puts a thread back in its old spot, or lets it sort again", async () => {
    const it = sidebar();
    await it.drag("a", "kitchen");
    for (const id of ["a", "c"]) {
      const move = it.moveTo(id, "deck");
      await move.apply();
      await expect(move.undo?.()).resolves.toBe(true);
      expect(it.drawn()).toBe("b c a kitchen deck");
    }
    it.add("d", 50);
    expect(it.drawn()).toBe("d b a c kitchen deck");
  });

  test("Undo gives a thread its spot back when another one has taken it since", async () => {
    const it = sidebar();
    await it.drag("c", "a");
    const move = it.moveTo("c", "deck");
    await move.apply();
    await it.drag("b", "a");
    await expect(move.undo?.()).resolves.toBe(true);
    it.add("d", 50);
    expect(it.drawn()).toBe("c b d a kitchen deck");
  });

  test("two devices that place a thread at once both keep their edit", async () => {
    const one = sidebar();
    const two = sidebar({ state: one.read() });
    await one.drag("c", "a");
    await two.drag("a", "kitchen");
    for (const patch of two.sent) one.apply(patch);
    one.add("d", 50);
    expect(one.drawn()).toBe("c d a b kitchen deck");
  });

  test("a folder arranged before spots were kept has no placed thread, and its folders stay", async () => {
    const it = sidebar();
    it.apply({ treeOrder: { "folder:jobs": ["c", "kitchen", "a", "b", "deck"].map(entryOf) } });
    expect(it.drawn()).toBe("a kitchen b c deck");
    await it.drag("b", "a");
    expect(it.drawn()).toBe("b a kitchen c deck");
    it.sortBy("stock");
    expect(it.drawn()).toBe("b a kitchen c deck");
  });

  test("an older app's move leaves the spots, and an older Host is sent none and keeps the saved order", async () => {
    const it = sidebar();
    await it.drag("c", "a");
    it.apply({ treeOrder: { "folder:jobs": ["b", "c", "a", "deck", "kitchen"].map(entryOf) } });
    expect(it.drawn()).toBe("c a b deck kitchen");

    const older = sidebar({ keepsSpots: false });
    await older.drag("c", "a");
    expect(older.sent).toEqual([
      { treeOrder: { "folder:jobs": ["c", "a", "b", "kitchen", "deck"].map(entryOf) } },
    ]);
    older.sortBy("stock");
    older.urgent.add("b");
    expect(older.drawn()).toBe("c a b kitchen deck");
  });

  test("a folder an older app makes stands above a placed thread it was made above", async () => {
    const it = sidebar();
    await it.drag("c", "b");
    const made = { id: "n", name: "New", parentId: JOBS, createdAt: "2026-12-22T00:00:00.000Z" };
    const order = ["folder:n", ...["a", "c", "b", "kitchen", "deck"].map(entryOf)];
    it.apply({ editId: "older", treeFolders: { n: made }, treeOrder: { "folder:jobs": order } });
    expect(it.drawn()).toBe("n a c b kitchen deck");
  });

  test("a full list is arranged and drawn without scanning it for each thread", async () => {
    const it = sidebar();
    for (let index = 0; index < 9_990; index += 1) it.add(`t${index}`, 100 + index);
    const placed = Array.from({ length: 4_000 }, (_, index): [string, ThreadSpot] => [
      entryOf(`t${index}`),
      { container: "folder:jobs", below: null, at: index * 2 },
    ]);
    it.apply({
      treeOrder: { "folder:jobs": placed.map(([entry]) => entry) },
      treeSpots: Object.fromEntries(placed),
    });
    const start = performance.now();
    await it.drag("c", "t0");
    expect(it.drawn().split(" ").slice(0, 3)).toEqual(["c", "t0", "t1"]);
    expect(performance.now() - start).toBeLessThan(2_000);
    expect(SidebarStateSchema.parse(it.read()).treeSpots?.[entryOf("c")]?.at).toBe(0);
  });
});
