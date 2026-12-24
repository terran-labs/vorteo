import { describe, expect, test } from "vitest";
import {
  applySidebarStatePatch,
  emptySidebarState,
  type SidebarState,
} from "@getpaseo/protocol/sidebar-state";
import { buildFolderTree, flattenFolderTree, type FolderViewThread } from "./rows";
import { planFolderSetup } from "./setup";
import { findTidyCandidates, planTidy, planTidyUndo, type TidyPlan } from "./tidy";
import { readTreeState, treeFolderIdForSpace, type TreeState, type TreePatch } from "./tree-wire";

const AT = "2026-12-19T00:00:00.000Z";

function thread(id: string, spaceId: string, title = id): FolderViewThread {
  return {
    serverId: "host",
    id,
    title,
    labels: {},
    spaceId,
    projectKey: "homes",
    directoryKey: "homes",
    worktree: false,
    starterId: null,
    archived: false,
  };
}

/** A Project with three Spaces after the set-up: two hold one thread, one holds two. */
function world() {
  const setup = planFolderSetup({
    serverId: "host",
    at: AT,
    editId: "set-up-host",
    tree: { treeSetup: {} },
    existing: {
      sidebarFolders: {},
      itemFolder: {},
      childOrder: {},
      projectOrder: ["homes"],
      workspaceOrderByProject: { homes: ["host:kitchen", "host:bath", "host:deck"] },
    },
    projects: [{ key: "homes", name: "Homes", directory: "/work/homes" }],
    spaces: [
      {
        id: "kitchen",
        projectKey: "homes",
        name: "Oak St Kitchen",
        directory: "/work/k",
        pinned: true,
      },
      { id: "bath", projectKey: "homes", name: "Bath", directory: null, pinned: false },
      { id: "deck", projectKey: "homes", name: "Deck", directory: null, pinned: false },
    ],
  })!;
  let state: SidebarState = applySidebarStatePatch(emptySidebarState(), setup);
  let threads = [
    thread("cabinets", "kitchen", "Cabinet measurements"),
    thread("tiles", "bath", "Bath"),
    thread("boards", "deck"),
    thread("stain", "deck"),
  ];
  function built() {
    return buildFolderTree({ tree: readTreeState(state), threads });
  }
  return {
    built,
    tree: () => readTreeState(state),
    candidates: (complete = true) =>
      findTidyCandidates(built(), readTreeState(state), { complete }),
    apply: (patch: TreePatch | null) => {
      expect(patch).not.toBeNull();
      state = applySidebarStatePatch(state, patch ?? {});
    },
    /** A tidy's patches, committed one at a time in their order, as the sync queue sends them. */
    applyAll: (patches: readonly TreePatch[]) => {
      expect(patches.length).toBeGreaterThan(0);
      state = patches.reduce(applySidebarStatePatch, state);
    },
    retitle: (changes: { thread: { threadId: string }; title: string | null }[]) => {
      for (const change of changes)
        threads = threads.map((entry) =>
          entry.id === change.thread.threadId ? { ...entry, title: change.title } : entry,
        );
    },
    add: (entry: FolderViewThread) => void threads.push(entry),
    title: (id: string) => threads.find((entry) => entry.id === id)?.title ?? null,
    outline: () =>
      flattenFolderTree(built()).map(
        (row) =>
          `${"  ".repeat(row.depth)}${row.kind === "folder" ? row.node.folder.name : (row.node.thread.title ?? "")}`,
      ),
    state: () => state,
  };
}

/** The removal is the plan's last patch; the arrangements come before it. */
function removal(plan: TidyPlan): TreePatch | undefined {
  return plan.patches.at(-1);
}

/** Saved orders without thread entries: a thread's saved position may stay where Undo left it. */
function folderOrders(tree: TreeState): Record<string, string[]> {
  const orders: Record<string, string[]> = {};
  for (const [container, entries] of Object.entries(tree.treeOrder)) {
    const folders = entries.filter((entry) => entry.startsWith("folder:"));
    if (folders.length > 0) orders[container] = folders;
  }
  return orders;
}

const KITCHEN = treeFolderIdForSpace("host", "kitchen");
const BATH = treeFolderIdForSpace("host", "bath");

describe("tidy: fold away folders that hold one thread", () => {
  test("each ticked folder is replaced by its thread, named as chosen, and Undo puts everything back", () => {
    const w = world();
    const before = w.outline();
    expect(before).toEqual([
      "Homes",
      "  Oak St Kitchen",
      "    Cabinet measurements",
      "  Bath",
      "    Bath",
      "  Deck",
      "    boards",
      "    stain",
    ]);
    const listed = w.candidates();
    expect(listed.map((entry) => [entry.folderName, entry.sameName])).toEqual([
      ["Bath", true],
      ["Oak St Kitchen", false],
    ]);
    const stateBefore = w.state();

    const plan = planTidy(w.built(), w.tree(), {
      listed,
      naming: "folder",
      complete: true,
      at: AT,
      editId: "tidy",
    });
    // One arrangement for each folded folder, then the one structural removal, last.
    expect(plan.patches).toEqual([
      { treeOrder: { [`folder:${BATH}`]: ["thread:host:tiles"] } },
      { treeOrder: { [`folder:${KITCHEN}`]: ["thread:host:cabinets"] } },
      {
        editId: "tidy",
        treeFolders: { [BATH]: null, [KITCHEN]: null },
        removeExpecting: {
          [BATH]: { entries: ["thread:host:tiles"] },
          [KITCHEN]: { entries: ["thread:host:cabinets"] },
        },
      },
    ]);
    // The one write to a thread is its title, and only where it changes.
    expect(plan.titles).toEqual([
      { thread: { serverId: "host", threadId: "cabinets" }, title: "Oak St Kitchen" },
    ]);
    w.applyAll(plan.patches);
    w.retitle(plan.titles);
    expect(w.outline()).toEqual([
      "Homes",
      "  Oak St Kitchen",
      "  Bath",
      "  Deck",
      "    boards",
      "    stain",
    ]);
    // No thread was re-filed: the forward carries each one up, and the place and pin went with the folder.
    expect(w.state().folderForward).toMatchObject({ [KITCHEN]: "p:homes", [BATH]: "p:homes" });
    expect(w.state().treePinned).toEqual({});

    const undo = planTidyUndo({
      state: w.tree(),
      undo: plan.undo,
      currentTitle: (ref) => w.title(ref.threadId),
      takesPlace: () => true,
      editId: "undo",
    });
    w.applyAll(undo.patches);
    w.retitle(undo.titles);
    expect(w.outline()).toEqual(before);
    // Every folder record is as it was, and the forwards are gone because the folders are back.
    // A thread's saved position may stay in the parent's list, which only orders it there.
    const after = readTreeState(w.state());
    const original = readTreeState(stateBefore);
    expect({ ...after, treeOrder: {} }).toEqual({ ...original, treeOrder: {} });
    expect(folderOrders(after)).toEqual(folderOrders(original));
  });

  test("an unticked folder stays, a typed name wins, and keeping its own name writes no title", () => {
    const w = world();
    const listed = w.candidates();
    const plan = planTidy(w.built(), w.tree(), {
      listed,
      naming: "thread",
      names: { [KITCHEN]: " Cabinets " },
      keep: new Set([BATH]),
      complete: true,
      at: AT,
      editId: "tidy",
    });
    expect(plan.titles).toEqual([
      { thread: { serverId: "host", threadId: "cabinets" }, title: "Cabinets" },
    ]);
    expect(Object.keys(removal(plan)?.treeFolders ?? {})).toEqual([KITCHEN]);
    expect(
      planTidy(w.built(), w.tree(), {
        listed,
        naming: "thread",
        keep: new Set([KITCHEN]),
        complete: true,
        at: AT,
        editId: "tidy",
      }).titles,
    ).toEqual([]);
  });

  test("D4: a ticked folder that gained a second thread since the dialog opened is skipped and named", () => {
    const w = world();
    const listed = w.candidates();
    w.add(thread("vanity", "bath"));
    const plan = planTidy(w.built(), w.tree(), {
      listed,
      naming: "folder",
      complete: true,
      at: AT,
      editId: "tidy",
    });
    expect(plan.skipped).toEqual([{ folderId: BATH, folderName: "Bath", reason: "changed" }]);
    expect(Object.keys(removal(plan)?.treeFolders ?? {})).toEqual([KITCHEN]);
    w.applyAll(plan.patches);
    expect(w.outline()).toContain("    vanity");
  });

  test("D5: Undo after the thread was renamed again returns the folder and keeps the newer title", () => {
    const w = world();
    const plan = planTidy(w.built(), w.tree(), {
      listed: w.candidates(),
      naming: "folder",
      complete: true,
      at: AT,
      editId: "tidy",
    });
    w.applyAll(plan.patches);
    w.retitle(plan.titles);
    w.retitle([{ thread: { threadId: "cabinets" }, title: "Cabinets, final" }]);
    const undo = planTidyUndo({
      state: w.tree(),
      undo: plan.undo,
      currentTitle: (ref) => w.title(ref.threadId),
      takesPlace: () => true,
      editId: "undo",
    });
    expect(undo.titles).toEqual([]);
    w.applyAll(undo.patches);
    expect(w.outline().slice(0, 3)).toEqual(["Homes", "  Oak St Kitchen", "    Cabinets, final"]);
  });

  test("Undo when the folder's parent is gone brings the folder back at the top", () => {
    const w = world();
    const plan = planTidy(w.built(), w.tree(), {
      listed: w.candidates(),
      naming: "thread",
      complete: true,
      at: AT,
      editId: "tidy",
    });
    w.applyAll(plan.patches);
    w.apply({ editId: "remove-homes", treeFolders: { "p:homes": null } });
    const undo = planTidyUndo({
      state: w.tree(),
      undo: plan.undo,
      currentTitle: (ref) => w.title(ref.threadId),
      takesPlace: () => true,
      editId: "undo",
    });
    w.applyAll(undo.patches);
    expect(w.state().treeFolders?.[KITCHEN]?.parentId).toBeNull();
    expect(w.outline()).toEqual(
      expect.arrayContaining(["Oak St Kitchen", "  Cabinet measurements"]),
    );
  });

  test("H1: nothing is offered or folded while a daemon that has threads is not loaded", () => {
    const w = world();
    const listed = w.candidates();
    // A daemon went away after the dialog listed its rows: the list is no longer the whole truth.
    expect(w.candidates(false)).toEqual([]);
    const plan = planTidy(w.built(), w.tree(), {
      listed,
      naming: "folder",
      complete: false,
      at: AT,
      editId: "tidy",
    });
    expect(plan.patches).toEqual([]);
    expect(plan.titles).toEqual([]);
    expect(plan.skipped.map((entry) => entry.reason)).toEqual(["incomplete", "incomplete"]);
  });

  test("H1: a folder that still holds other work is not a candidate, even when only one thread is drawn", () => {
    const w = world();
    // A thread of a daemon that is not loaded has a saved place in the kitchen folder.
    w.apply({
      treeOrder: { [`folder:${KITCHEN}`]: ["thread:host:cabinets", "thread:dev:asleep"] },
    });
    // Another device made a folder inside the bath folder a moment ago; it holds no thread yet.
    w.apply({
      editId: "vanity",
      treeFolders: { vanity: { id: "vanity", name: "Vanity", parentId: BATH, createdAt: AT } },
    });
    w.apply({ treeArchived: { vanity: { at: AT, threads: [] } } });
    expect(w.candidates()).toEqual([]);
    // A list made before those changes is refused at confirmation, row by row.
    const stale = [
      {
        folderId: KITCHEN,
        folderName: "Oak St Kitchen",
        thread: { serverId: "host", threadId: "cabinets" },
        threadTitle: "Cabinet measurements",
        sameName: false,
      },
      {
        folderId: BATH,
        folderName: "Bath",
        thread: { serverId: "host", threadId: "tiles" },
        threadTitle: "Bath",
        sameName: true,
      },
    ];
    const plan = planTidy(w.built(), w.tree(), {
      listed: stale,
      naming: "folder",
      complete: true,
      at: AT,
      editId: "tidy",
    });
    expect(plan.patches).toEqual([]);
    expect(plan.skipped.map((entry) => entry.folderId).sort()).toEqual([BATH, KITCHEN].sort());
  });

  test("M5: a row whose thread or folder was renamed since the dialog opened is skipped, not overwritten", () => {
    const w = world();
    const listed = w.candidates();
    w.retitle([{ thread: { threadId: "cabinets" }, title: "Cabinets, renamed elsewhere" }]);
    w.apply({ treeFolderEdits: { [BATH]: { name: "Bathroom" } } });
    const plan = planTidy(w.built(), w.tree(), {
      listed,
      naming: "folder",
      complete: true,
      at: AT,
      editId: "tidy",
    });
    expect(plan.titles).toEqual([]);
    expect(plan.patches).toEqual([]);
    expect(plan.skipped).toHaveLength(2);
  });

  test("M6: Undo restores a title even when the folder is already back, and never sends a title it cannot clear", () => {
    const w = world();
    w.retitle([{ thread: { threadId: "tiles" }, title: null }]);
    const plan = planTidy(w.built(), w.tree(), {
      listed: w.candidates(),
      naming: "folder",
      complete: true,
      at: AT,
      editId: "tidy",
    });
    expect(plan.titles).toEqual([
      { thread: { serverId: "host", threadId: "tiles" }, title: "Bath" },
      { thread: { serverId: "host", threadId: "cabinets" }, title: "Oak St Kitchen" },
    ]);
    // The titles were written but the folder removal never reached the Host: the folders are still there.
    w.retitle(plan.titles);
    const undo = planTidyUndo({
      state: w.tree(),
      undo: plan.undo,
      currentTitle: (ref) => w.title(ref.threadId),
      takesPlace: () => true,
      editId: "undo",
    });
    expect(undo.patches).toEqual([]);
    // The titled thread gets its title back. The thread that had none keeps the folder's name:
    // a daemon cannot clear a title, so no write is planned that it would refuse.
    expect(undo.titles).toEqual([
      { thread: { serverId: "host", threadId: "cabinets" }, title: "Cabinet measurements" },
    ]);
  });

  test("L5: a row listed twice is folded once", () => {
    const w = world();
    const listed = w.candidates();
    // A name that is only inherited, not typed for this folder, is no typed name.
    const inherited: Record<string, string> = Object.create({ [KITCHEN]: "inherited" });
    const plan = planTidy(w.built(), w.tree(), {
      listed: [...listed, ...listed],
      naming: "thread",
      names: inherited,
      complete: true,
      at: AT,
      editId: "tidy",
    });
    expect(plan.undo.folders).toHaveLength(2);
    expect(plan.patches).toHaveLength(3);
    expect(plan.titles).toEqual([]);
  });

  test("H1: a fold that another device raced is refused by the Host; the folder stays whole and its arrangement alone stands", () => {
    const w = world();
    const plan = planTidy(w.built(), w.tree(), {
      listed: w.candidates(),
      naming: "thread",
      complete: true,
      at: AT,
      editId: "tidy",
    });
    // After this device planned, another device made a folder inside the kitchen folder.
    w.apply({
      editId: "island",
      treeFolders: { island: { id: "island", name: "Island", parentId: KITCHEN, createdAt: AT } },
    });
    w.applyAll(plan.patches);
    expect(w.state().treeFolders?.[KITCHEN]?.name).toBe("Oak St Kitchen");
    expect(w.state().treeFolders?.island?.parentId).toBe(KITCHEN);
    expect(w.state().treePinned).toEqual({ [KITCHEN]: true });
    // The arrangement was its own patch, so it stands: the thread's position is saved inside the
    // folder it is still filed in, and it is drawn there once.
    expect(w.state().treeOrder?.[`folder:${KITCHEN}`]).toContain("thread:host:cabinets");
    expect(w.outline().filter((row) => row.trim() === "Cabinet measurements")).toHaveLength(1);
    // The folder nobody raced is folded.
    expect(w.state().treeFolders?.[BATH]).toBeUndefined();
  });

  test("a thread filed by rule takes its folder's place in the parent", () => {
    const w = world();
    const plan = planTidy(w.built(), w.tree(), {
      listed: w.candidates(),
      naming: "thread",
      keep: new Set([KITCHEN]),
      complete: true,
      at: AT,
      editId: "tidy",
    });
    w.applyAll(plan.patches);
    // The bath thread carries no label and no saved place: it is in its folder by rule alone.
    expect(w.outline()).toEqual([
      "Homes",
      "  Oak St Kitchen",
      "    Cabinet measurements",
      "  Bath",
      "  Deck",
      "    boards",
      "    stain",
    ]);
    expect(w.state().treeOrder?.["folder:p:homes"]).toEqual([
      `folder:${KITCHEN}`,
      "thread:host:tiles",
      "folder:s:host:deck",
    ]);
    // Undo puts the folder back in the same place: the restore, then the arrangement that saves
    // the thread's position inside the folder again, because a restored folder comes back empty.
    const undo = planTidyUndo({
      state: w.tree(),
      undo: plan.undo,
      currentTitle: (ref) => w.title(ref.threadId),
      takesPlace: () => true,
      editId: "undo",
    });
    w.applyAll(undo.patches);
    expect(w.state().treeOrder?.[`folder:${BATH}`]).toEqual(["thread:host:tiles"]);
    expect(w.outline()).toContain("    Bath");
    expect(folderOrders(w.tree())["folder:p:homes"]).toEqual([
      `folder:${KITCHEN}`,
      `folder:${BATH}`,
      "folder:s:host:deck",
    ]);
    expect(undo.patches.map((patch) => patch.editId ?? "arrangement")).toEqual([
      "undo",
      "arrangement",
    ]);
  });
});
