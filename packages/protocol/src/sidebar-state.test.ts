import { describe, expect, test } from "vitest";
import { THREAD_FOLDER_ID_LABEL, getThreadFolderId } from "./agent-labels.js";
import {
  SidebarFolderPatchError,
  parseSidebarThreadEntry,
  resolveForwardedFolder,
  sidebarThreadEntry,
} from "./sidebar-folders.js";
import {
  SIDEBAR_STRUCTURAL_PATCH_REFUSED,
  SidebarStructuralPatchError,
  SIDEBAR_FOLDER_PLACE_SERVERS_LIMIT,
  resolveFolderPlacePath,
  resolveThreadTreeFolder,
  sidebarPatchRunsTreeSetup,
  treeFolderIdForProject,
  treeFolderIdForSpace,
  withoutSidebarTreeKeys,
} from "./sidebar-tree.js";
import {
  SIDEBAR_APPLIED_EDITS_LIMIT,
  SIDEBAR_ORDER_LIMIT,
  SidebarStatePatchSchema,
  SidebarStateSchema,
  parseStoredSidebarSnapshot,
  applySidebarStatePatch,
  emptySidebarState,
  mergeSidebarStatePatch,
  type SidebarFolder,
  type SidebarFolderScope,
  type SidebarState,
  type SidebarStatePatch,
  type SidebarTreeFolder,
} from "./sidebar-state.js";

const ROOT: SidebarFolderScope = { kind: "root" };

function folder(id: string, parentId: string | null, scope: SidebarFolderScope = ROOT) {
  return { id, name: id, parentId, scope, createdAt: "2026-10-22T00:00:00.000Z" };
}

function stateWith(folders: SidebarFolder[], extra: Partial<SidebarState> = {}): SidebarState {
  return {
    ...emptySidebarState(),
    sidebarFolders: Object.fromEntries(folders.map((entry) => [entry.id, entry])),
    itemFolder: {},
    childOrder: {},
    collapsedFolders: {},
    ...extra,
  };
}

function parents(state: SidebarState): Record<string, string | null> {
  return Object.fromEntries(
    Object.values(state.sidebarFolders ?? {}).map((entry) => [entry.id, entry.parentId]),
  );
}

describe("sidebar folder state", () => {
  test("older states without folder fields stay unchanged by ordinary patches", () => {
    const state = applySidebarStatePatch(emptySidebarState(), { projectOrder: ["a", "b"] });
    expect(state).toEqual({ ...emptySidebarState(), projectOrder: ["a", "b"] });
    expect("sidebarFolders" in state).toBe(false);
  });

  test("an older client's schema ignores the folder fields it does not know", () => {
    const legacy = SidebarStateSchema.pick({ projectOrder: true, workspaceOrderByProject: true });
    const state = stateWith([folder("f", null)], {
      projectOrder: ["a", "b"],
      itemFolder: { a: "f" },
      folderPlacesByServer: { f: { host: { path: "/work" } } },
    });
    expect(legacy.parse(state)).toEqual({ projectOrder: ["a", "b"], workspaceOrderByProject: {} });
    // An app from before per-machine places rewrites a folder's single place whole. The record
    // beside it stays the Host's: the place an older app wrote last wins on its machine, and the
    // machine it replaced keeps its directory.
    const before = SidebarStatePatchSchema.omit({ folderPlacesByServer: true });
    const rewritten = before.parse({
      folderPlaces: { f: { serverId: "host", path: "/moved" } },
      folderPlacesByServer: { f: { host: { path: "/ignored" } } },
    });
    expect(rewritten).not.toHaveProperty("folderPlacesByServer");
    const next = applySidebarStatePatch(state, rewritten);
    expect(next.folderPlaces).toEqual({ f: { serverId: "host", path: "/moved" } });
    expect(next.folderPlacesByServer).toEqual({});
    const moved = applySidebarStatePatch(next, {
      folderPlaces: { f: { serverId: "laptop", path: "/laptop" } },
    });
    expect(resolveFolderPlacePath(moved, "f", "laptop")).toBe("/laptop");
    expect(resolveFolderPlacePath(moved, "f", "host")).toBe("/moved");
    // A machine removed by name in the same edit goes, and the last one left is the single place.
    const cleared = applySidebarStatePatch(moved, {
      folderPlaces: { f: null },
      folderPlacesByServer: { f: { laptop: null } },
    });
    expect(cleared.folderPlaces).toEqual({ f: { serverId: "host", path: "/moved" } });
    expect(cleared.folderPlacesByServer).toEqual({});
    // The same clear again, from a lost reply or a second device, reaches no other machine.
    expect(
      applySidebarStatePatch(cleared, {
        folderPlaces: { f: null },
        folderPlacesByServer: { f: { laptop: null } },
      }),
    ).toEqual(cleared);
    // A machine that became the single place meanwhile is still removed by its name alone.
    const promotedGone = applySidebarStatePatch(cleared, {
      folderPlacesByServer: { f: { host: null } },
    });
    expect(resolveFolderPlacePath(promotedGone, "f", "host")).toBeNull();
    // An older app's clear takes the one place it knows, however often it arrives.
    const older = applySidebarStatePatch(moved, { folderPlaces: { f: null } });
    expect(older.folderPlacesByServer).toEqual({ f: { host: { path: "/moved" } } });
    expect(applySidebarStatePatch(older, { folderPlaces: { f: null } })).toEqual(older);
    const swapped = applySidebarStatePatch(cleared, {
      folderPlaces: { f: { serverId: "laptop", path: "/new" } },
      folderPlacesByServer: { f: { host: null } },
    });
    expect(resolveFolderPlacePath(swapped, "f", "host")).toBeNull();
  });

  test("a folder's single place wins on its machine; another machine has its own", () => {
    const state = {
      folderPlaces: {
        f: { serverId: "host", path: "/single" },
        g: { serverId: "host", path: "/earlier" },
      },
      folderPlacesByServer: { f: { laptop: { path: "/laptop" } }, g: { host: { path: "/own" } } },
    };
    expect(resolveFolderPlacePath(state, "f", "laptop")).toBe("/laptop");
    expect(resolveFolderPlacePath(state, "f", "host")).toBe("/single");
    expect(resolveFolderPlacePath(state, "g", "host")).toBe("/earlier");
    expect(resolveFolderPlacePath(state, "f", "other")).toBeNull();
    expect(resolveFolderPlacePath(state, "constructor", "host")).toBeNull();
    expect(resolveFolderPlacePath(null, "f", "host")).toBeNull();
  });

  test("per-machine places merge by machine and go when their folder is removed", () => {
    const state = stateWith([folder("kept", null), folder("gone", null)], {
      folderPlaces: { kept: { serverId: "first", path: "/first" } },
      folderPlacesByServer: {
        kept: { host: { path: "/a" }, laptop: { path: "/b" } },
        gone: { host: { path: "/c" } },
      },
    });
    const edited = applySidebarStatePatch(state, {
      folderPlacesByServer: { kept: { laptop: null, desk: { path: "/d" } } },
    });
    expect(edited.folderPlacesByServer?.kept).toEqual({
      host: { path: "/a" },
      desk: { path: "/d" },
    });
    const removed = applySidebarStatePatch(edited, { sidebarFolders: { gone: null } });
    expect(removed.folderPlacesByServer).toEqual({ kept: edited.folderPlacesByServer?.kept });
    const cleared = applySidebarStatePatch(removed, { folderPlacesByServer: { kept: null } });
    expect(cleared.folderPlacesByServer).toEqual({});
  });

  test("per-machine places stay within the limit and follow a tree folder's removal and restore", () => {
    const machines = (count: number) =>
      Object.fromEntries(
        Array.from({ length: count }, (_, index) => [`m${index}`, { path: `/${index}` }]),
      );
    const full = { f: machines(SIDEBAR_FOLDER_PLACE_SERVERS_LIMIT) };
    const state = applySidebarStatePatch(treeOf(treeNode("f")), {
      folderPlaces: { f: { serverId: "first", path: "/first" } },
      folderPlacesByServer: full,
    });
    expect(state.folderPlacesByServer).toEqual(full);
    const past = applySidebarStatePatch(state, {
      projectOrder: ["a"],
      folderPlacesByServer: { f: { extra: { path: "/extra" } } },
    });
    expect(past.folderPlacesByServer).toEqual(full);
    expect(past.projectOrder).toEqual(["a"]);
    const removed = applySidebarStatePatch(past, edit({ treeFolders: { f: null } }));
    expect(removed.folderPlacesByServer).toEqual({});
    const restored = applySidebarStatePatch(
      removed,
      edit({
        treeFolders: { f: treeNode("f") },
        restoreFolders: ["f"],
        folderPlacesByServer: { f: { host: { path: "/work" }, laptop: null } },
      }),
    );
    expect(restored.folderPlaces).toEqual({ f: { serverId: "host", path: "/work" } });
    expect(restored.folderPlacesByServer).toEqual({});
  });

  test("merging patches keeps removals so they reach the stored state", () => {
    const merged = mergeSidebarStatePatch(
      { sidebarFolders: { a: folder("a", null) }, itemFolder: { p: "a" } },
      { sidebarFolders: { a: null, b: folder("b", null) }, itemFolder: { q: "b" } },
    );
    expect(merged.sidebarFolders).toEqual({ a: null, b: folder("b", null) });
    expect(merged.itemFolder).toEqual({ p: "a", q: "b" });
    expect(SidebarStatePatchSchema.parse(merged)).toEqual(merged);
  });

  test("nests folders more than three levels deep", () => {
    const chain = ["a", "b", "c", "d", "e"].map((id, index, ids) =>
      folder(id, index === 0 ? null : ids[index - 1]!),
    );
    const state = applySidebarStatePatch(stateWith([]), {
      sidebarFolders: Object.fromEntries(chain.map((entry) => [entry.id, entry])),
      itemFolder: { project: "e" },
    });
    expect(parents(state)).toEqual({ a: null, b: "a", c: "b", d: "c", e: "d" });
    expect(state.itemFolder).toEqual({ project: "e" });
  });

  test("a move that would form a cycle returns to its previous parent", () => {
    const state = stateWith([folder("a", null), folder("b", "a"), folder("c", "b")]);
    const next = applySidebarStatePatch(state, { sidebarFolders: { a: folder("a", "c") } });
    expect(parents(next)).toEqual({ a: null, b: "a", c: "b" });
  });

  test("concurrent moves into each other keep the first accepted move", () => {
    const state = stateWith([folder("x", null), folder("y", null)]);
    const first = applySidebarStatePatch(state, { sidebarFolders: { x: folder("x", "y") } });
    const second = applySidebarStatePatch(first, { sidebarFolders: { y: folder("y", "x") } });
    expect(parents(second)).toEqual({ x: "y", y: null });
  });

  test("rejects a folder that names itself as parent", () => {
    expect(() =>
      applySidebarStatePatch(stateWith([]), { sidebarFolders: { a: folder("a", "a") } }),
    ).toThrow(SidebarFolderPatchError);
  });

  test("parents must exist and share the folder's scope", () => {
    const project: SidebarFolderScope = { kind: "project", projectKey: "p" };
    const next = applySidebarStatePatch(stateWith([folder("root", null)]), {
      sidebarFolders: {
        inner: folder("inner", "root", project),
        orphan: folder("orphan", "missing"),
      },
    });
    expect(parents(next)).toEqual({ root: null, inner: null, orphan: null });
  });

  test("projects map only to root folders and workspaces only to their own project", () => {
    const project: SidebarFolderScope = { kind: "project", projectKey: "p" };
    const other: SidebarFolderScope = { kind: "project", projectKey: "q" };
    const state = stateWith(
      [folder("root", null), folder("pf", null, project), folder("qf", null, other)],
      { projectOrder: ["p", "q"], workspaceOrderByProject: { p: ["s:w1", "s:w2"] } },
    );
    const next = applySidebarStatePatch(state, {
      itemFolder: { p: "pf", q: "root", "s:w1": "pf", "s:w2": "qf", "s:new": "pf", "s:x": "root" },
    });
    expect(next.itemFolder).toEqual({ q: "root", "s:w1": "pf", "s:new": "pf", "s:x": "root" });
  });

  test("removing a folder moves its folders, items and order to its parent", () => {
    const state = stateWith([folder("top", null), folder("mid", "top"), folder("leaf", "mid")], {
      projectOrder: ["a", "b", "c"],
      itemFolder: { a: "mid", b: "leaf", c: "top" },
      childOrder: {
        root: ["folder:top"],
        "folder:top": ["c", "folder:mid"],
        "folder:mid": ["folder:leaf", "a"],
        "folder:leaf": ["b"],
      },
      collapsedFolders: { mid: true },
    });
    const next = applySidebarStatePatch(state, { sidebarFolders: { mid: null } });
    expect(parents(next)).toEqual({ top: null, leaf: "top" });
    expect(next.itemFolder).toEqual({ a: "top", b: "leaf", c: "top" });
    expect(next.childOrder).toEqual({
      root: ["folder:top"],
      "folder:top": ["c", "folder:leaf", "a"],
      "folder:leaf": ["b"],
    });
    expect(next.collapsedFolders).toEqual({});
  });

  test("removing nested folders together lifts everything to the surviving ancestor", () => {
    const state = stateWith([folder("top", null), folder("mid", "top")], {
      projectOrder: ["a", "b"],
      itemFolder: { a: "top", b: "mid" },
      childOrder: {
        root: ["x", "folder:top", "y"],
        "folder:top": ["folder:mid", "a"],
        "folder:mid": ["b"],
      },
    });
    const next = applySidebarStatePatch(state, { sidebarFolders: { top: null, mid: null } });
    expect(next.sidebarFolders).toEqual({});
    expect(next.itemFolder).toEqual({});
    expect(next.childOrder).toEqual({ root: ["x", "b", "a", "y"] });
  });

  test("placeFirst puts only missing keys first, against the Host's current order", () => {
    const state = stateWith([], {
      projectOrder: ["b", "a"],
      workspaceOrderByProject: { p: ["s:2", "s:1"] },
      childOrder: { "project:p": ["s:1", "s:2"] },
    });
    // Two devices saw the same new rows; merging and replaying their patches is idempotent.
    const fromDevice = { placeFirst: { projectOrder: ["c", "a"] } };
    const merged = mergeSidebarStatePatch(fromDevice, {
      placeFirst: {
        projectOrder: ["c"],
        workspaceOrderByProject: { p: ["s:3"], q: ["s:9"] },
        childOrder: { "project:p": ["s:3"], "project:q": ["s:9"] },
      },
    });
    const next = applySidebarStatePatch(applySidebarStatePatch(state, merged), fromDevice);
    expect(next.projectOrder).toEqual(["c", "b", "a"]);
    expect(next.workspaceOrderByProject).toEqual({ p: ["s:3", "s:2", "s:1"], q: ["s:9"] });
    // Containers without a saved order follow the flat order, so none is invented for them.
    expect(next.childOrder).toEqual({ "project:p": ["s:3", "s:1", "s:2"] });
    expect(next).not.toHaveProperty("placeFirst");
    // A later whole-list replacement in the same outbox wins; the placement cannot restore "c".
    const replaced = mergeSidebarStatePatch(fromDevice, { projectOrder: ["a", "b"] });
    expect(applySidebarStatePatch(state, replaced).projectOrder).toEqual(["a", "b"]);
  });

  test("omits explicit false flags from collapsed maps after applying a patch while keeping false in merged patches", () => {
    const mergedPatch = mergeSidebarStatePatch(
      { collapsedProjects: { a: true, b: true } },
      { collapsedProjects: { a: false }, collapsedWorkspaceGroups: { g: false } },
    );
    expect(mergedPatch.collapsedProjects).toEqual({ a: false, b: true });

    const initial = applySidebarStatePatch(emptySidebarState(), {
      collapsedProjects: { a: true, b: true },
      collapsedWorkspaceGroups: { g: true },
    });
    const expanded = applySidebarStatePatch(initial, mergedPatch);
    expect(expanded.collapsedProjects).toEqual({ b: true });
    expect(expanded.collapsedWorkspaceGroups).toEqual({});
  });
});

describe("folders that hold threads", () => {
  const place = { serverId: "host", path: "/work/site" };

  test("an older client's folder rename keeps the folder's preferred place", () => {
    const state = applySidebarStatePatch(stateWith([folder("f", null)]), {
      folderPlaces: { f: place },
      startingPlaces: { host: { path: "/work" } },
    });
    // An older client writes the whole folder record back and sends none of the new keys.
    const renamed = applySidebarStatePatch(state, {
      sidebarFolders: { f: { ...folder("f", null), name: "Renamed" } },
    });
    expect(renamed.sidebarFolders?.f?.name).toBe("Renamed");
    expect(renamed.folderPlaces).toEqual({ f: place });
    expect(renamed.startingPlaces).toEqual({ host: { path: "/work" } });
  });

  test("an older client's schema parses a snapshot that carries the new keys", () => {
    const legacy = SidebarStateSchema.omit({
      folderPlaces: true,
      startingPlaces: true,
      folderForward: true,
    });
    const state = stateWith([folder("f", null)], {
      folderPlaces: { f: place },
      startingPlaces: { host: { path: "/work" } },
      folderForward: { gone: null },
    });
    const parsed = legacy.parse(state);
    expect(parsed.sidebarFolders).toEqual(state.sidebarFolders);
    expect(parsed).not.toHaveProperty("folderPlaces");
  });

  test("places merge by key, a null removes one, and limits hold", () => {
    const merged = mergeSidebarStatePatch(
      { folderPlaces: { a: place }, startingPlaces: { host: { path: "/one" } } },
      { folderPlaces: { b: place, a: null }, startingPlaces: { dev: { path: "/two" } } },
    );
    expect(merged.folderPlaces).toEqual({ a: null, b: place });
    expect(merged.startingPlaces).toEqual({ host: { path: "/one" }, dev: { path: "/two" } });
    const state = applySidebarStatePatch(stateWith([folder("a", null), folder("b", null)]), merged);
    expect(state.folderPlaces).toEqual({ b: place });
    const cleared = applySidebarStatePatch(state, { startingPlaces: { host: null } });
    expect(cleared.startingPlaces).toEqual({ dev: { path: "/two" } });
    for (const bad of [
      { folderPlaces: { a: { serverId: "", path: "/x" } } },
      { folderPlaces: { a: { serverId: "s".repeat(201), path: "/x" } } },
      { folderPlaces: { a: { serverId: "host", path: "" } } },
      { startingPlaces: { host: { path: "p".repeat(8193) } } },
    ])
      expect(SidebarStatePatchSchema.safeParse(bad).success).toBe(false);
  });

  // Thread entries belong in `treeOrder`. This shows only that the Host's repair of the scoped
  // folders never drops an entry it does not understand.
  test("removing a folder writes the forward, drops its place and leaves unknown entries", () => {
    const thread = sidebarThreadEntry("host", "t1");
    const state = stateWith([folder("top", null), folder("mid", "top"), folder("leaf", "mid")], {
      childOrder: { "folder:mid": [thread, "folder:leaf"], "folder:leaf": [thread] },
      folderPlaces: { mid: place, top: place },
    });
    const next = applySidebarStatePatch(state, { sidebarFolders: { mid: null } });
    expect(next.folderForward).toEqual({ mid: "top" });
    expect(next.folderPlaces).toEqual({ top: place });
    expect(next.childOrder).toEqual({
      "folder:top": [thread, "folder:leaf"],
      "folder:leaf": [thread],
    });
    const emptied = applySidebarStatePatch(next, { sidebarFolders: { top: null, leaf: null } });
    expect(emptied.folderForward).toEqual({ mid: "top", top: null, leaf: null });
    expect(emptied.folderPlaces).toEqual({});
    expect(emptied.childOrder).toEqual({ root: [thread, thread] });
    // A folder created again under a forwarded id is a folder again, not a forward.
    const again = applySidebarStatePatch(emptied, { sidebarFolders: { top: folder("top", null) } });
    expect(again.folderForward).toEqual({ mid: "top", leaf: null });
  });

  test("a place for a folder that does not exist is not stored", () => {
    const state = applySidebarStatePatch(emptySidebarState(), {
      folderPlaces: { missing: place },
      startingPlaces: { host: { path: "/work" } },
    });
    expect(state.folderPlaces ?? {}).toEqual({});
    expect(state.startingPlaces).toEqual({ host: { path: "/work" } });
  });

  test("a thread shows where its folder's forwards lead, and a loop leads to the top", () => {
    const folders = { top: folder("top", null) };
    expect(resolveForwardedFolder(folders, undefined, "top")).toBe("top");
    expect(resolveForwardedFolder(folders, { a: "b", b: "top" }, "a")).toBe("top");
    expect(resolveForwardedFolder(folders, { a: null }, "a")).toBeNull();
    expect(resolveForwardedFolder(folders, { a: "b", b: "a" }, "a")).toBeNull();
    expect(resolveForwardedFolder(folders, {}, "never-existed")).toBeNull();
  });

  test("thread entries and the folder label round-trip", () => {
    const entry = sidebarThreadEntry("srv:1", "agent-1");
    expect(entry).toBe("thread:srv:1:agent-1");
    expect(parseSidebarThreadEntry(entry)).toEqual({ serverId: "srv:1", threadId: "agent-1" });
    for (const other of ["srv:agent-1", "folder:f", "thread:", "thread::a", "thread:a:"])
      expect(parseSidebarThreadEntry(other)).toBeNull();
    expect(getThreadFolderId({ [THREAD_FOLDER_ID_LABEL]: " f " })).toBe("f");
    for (const labels of [
      null,
      {},
      { [THREAD_FOLDER_ID_LABEL]: "  " },
      { [THREAD_FOLDER_ID_LABEL]: 4 },
    ])
      expect(getThreadFolderId(labels)).toBeNull();
  });
});

const treeCreatedAt = "2026-12-19T00:00:00.000Z";

function treeNode(id: string, parentId: string | null = null, name = id): SidebarTreeFolder {
  return { id, name, parentId, createdAt: treeCreatedAt };
}

let editCount = 0;
/** A structural patch with a fresh identity. */
function edit<T extends SidebarStatePatch>(patch: T): T & { editId: string } {
  editCount += 1;
  return { editId: `edit-${editCount}`, ...patch };
}

/** A state as the tree sees it, without the Host's record of applied ids. */
function withoutApplied(state: SidebarState): SidebarState {
  const { appliedEdits: _applied, ...rest } = state;
  return rest;
}

function treeOf(...folders: SidebarTreeFolder[]): SidebarState {
  const records = Object.fromEntries(folders.map((entry) => [entry.id, entry]));
  return applySidebarStatePatch(emptySidebarState(), edit({ treeFolders: records }));
}

function applyInOrder(state: SidebarState, ...patches: SidebarStatePatch[]): SidebarState {
  return patches.reduce(applySidebarStatePatch, state);
}

describe("the folder sidebar's tree", () => {
  const node = treeNode;
  const place = { serverId: "host", path: "/work/site" };
  const project = treeFolderIdForProject("host:/work/site");
  const space = treeFolderIdForSpace("host", "w1");
  const setup = {
    host: {
      at: treeCreatedAt,
      treeFolders: {
        [project]: node(project, null, "Site"),
        [space]: node(space, project, "Roof"),
      },
      treeOrder: { root: [`folder:${project}`], [`folder:${project}`]: [`folder:${space}`] },
      treePinned: { [space]: true },
      folderPlaces: { [space]: place },
    },
  };
  const setupPatch = edit({ createIfAbsent: setup });
  const afterSetup = () => applySidebarStatePatch(emptySidebarState(), setupPatch);

  test("S1: a set-up sent twice, or from two devices at once, changes nothing the second time", () => {
    const first = afterSetup();
    expect(Object.keys(first.treeFolders ?? {}).sort()).toEqual([project, space].sort());
    expect(first.treeOrder).toEqual(setup.host.treeOrder);
    expect(first.treePinned).toEqual({ [space]: true });
    expect(first.folderPlaces).toEqual({ [space]: place });
    expect(first.treeSetup).toEqual({ host: { at: treeCreatedAt } });
    expect(applySidebarStatePatch(first, setupPatch)).toEqual(first);
    // The owner works in the tree, then a second device sends its own copy of the set-up.
    const used = applyInOrder(
      first,
      edit({
        treeFolders: { mine: node("mine") },
        treeOrder: { root: ["folder:mine", `folder:${project}`] },
      }),
      {
        treePinned: { [space]: null },
        folderPlaces: { [space]: { serverId: "host", path: "/x" } },
      },
    );
    expect(used.treeOrder?.root).toEqual(["folder:mine", `folder:${project}`]);
    const late = edit({ createIfAbsent: { host: { ...setup.host, at: "2026-12-20T00:00:00Z" } } });
    expect(withoutApplied(applySidebarStatePatch(used, late))).toEqual(withoutApplied(used));
  });

  test("S1: a later daemon's folder lands where the planned order puts it among saved entries", () => {
    const other = treeFolderIdForSpace("dev", "w9");
    const next = applySidebarStatePatch(
      afterSetup(),
      edit({
        createIfAbsent: {
          dev: {
            at: treeCreatedAt,
            treeFolders: {
              [project]: node(project, null, "Other name"),
              [other]: node(other, project),
            },
            treeOrder: { [`folder:${project}`]: [`folder:${other}`, `folder:${space}`] },
          },
        },
      }),
    );
    expect(next.treeFolders?.[project]?.name).toBe("Site");
    expect(next.treeFolders?.[other]?.parentId).toBe(project);
    expect(next.treeOrder?.[`folder:${project}`]).toEqual([`folder:${other}`, `folder:${space}`]);
    expect(next.treeSetup).toEqual({ host: { at: treeCreatedAt }, dev: { at: treeCreatedAt } });
  });

  // Coordinator decision 4: a later daemon's Project follows the saved order of today's sidebar.
  test("S6: a later daemon's Project sits between the saved Projects around it, or at the end", () => {
    const [a, b, c] = ["host:/a", "host:/b", "host:/c"].map(treeFolderIdForProject);
    const [between, last] = ["dev:/between", "dev:/last"].map(treeFolderIdForProject);
    const first = applySidebarStatePatch(
      emptySidebarState(),
      edit({
        createIfAbsent: {
          host: {
            at: treeCreatedAt,
            treeFolders: { [a]: node(a!), [b]: node(b!), [c]: node(c!) },
            treeOrder: { root: [`folder:${a}`, `folder:${b}`, `folder:${c}`] },
          },
        },
      }),
    );
    // The owner put C first since; the plan still follows today's saved Project order.
    const arranged = applySidebarStatePatch(first, { treeOrder: { root: [`folder:${c}`] } });
    expect(arranged.treeOrder?.root).toEqual([`folder:${c}`, `folder:${a}`, `folder:${b}`]);
    const next = applySidebarStatePatch(
      arranged,
      edit({
        createIfAbsent: {
          dev: {
            at: treeCreatedAt,
            treeFolders: { [between]: node(between!), [last]: node(last!) },
            treeOrder: {
              root: [`folder:${a}`, `folder:${between}`, `folder:${b}`, `folder:${last}`],
            },
          },
        },
      }),
    );
    expect(next.treeOrder?.root).toEqual([
      `folder:${c}`,
      `folder:${a}`,
      `folder:${between}`,
      `folder:${b}`,
      `folder:${last}`,
    ]);
  });

  test("S2: a set-up after tidy removed a Space's folder does not make it again", () => {
    const tidied = applySidebarStatePatch(afterSetup(), edit({ treeFolders: { [space]: null } }));
    expect(tidied.folderForward).toEqual({ [space]: project });
    expect(tidied.folderPlaces).toEqual({});
    expect(tidied.treePinned).toEqual({});
    const inside = treeFolderIdForSpace("dev", "w2");
    const again = applySidebarStatePatch(
      tidied,
      edit({
        createIfAbsent: {
          dev: {
            at: treeCreatedAt,
            // A folder whose planned parent was folded away lands where the forward leads.
            treeFolders: { [space]: node(space, project), [inside]: node(inside, space) },
          },
        },
      }),
    );
    expect(Object.keys(again.treeFolders ?? {}).sort()).toEqual([project, inside].sort());
    expect(again.treeFolders?.[inside]?.parentId).toBe(project);
    expect(again.folderForward).toEqual({ [space]: project });
  });

  test("S3: a set-up does not undo a rename made a moment ago on another device", () => {
    const renamed = treeOf(node(project, null, "Renamed"));
    const next = applySidebarStatePatch(renamed, setupPatch);
    expect(next.treeFolders?.[project]?.name).toBe("Renamed");
    expect(next.treeFolders?.[space]?.parentId).toBe(project);
  });

  test("S4: a patch from an older app with none of the new keys keeps every tree key", () => {
    const full = applySidebarStatePatch(afterSetup(), {
      treeCollapsed: { [project]: true },
      treeArchived: { [space]: { at: treeCreatedAt, threads: ["thread:host:t1"] } },
      sidebarViewMode: "directory",
    });
    const legacy = SidebarStateSchema.pick({ projectOrder: true, workspaceOrderByProject: true });
    expect(legacy.parse(full)).toEqual({ projectOrder: [], workspaceOrderByProject: {} });
    const next = applySidebarStatePatch(full, {
      projectOrder: ["a"],
      sidebarFolders: { old: { ...folder("old", null), name: "Old" } },
    });
    for (const key of [
      "treeFolders",
      "treeOrder",
      "treeCollapsed",
      "treePinned",
      "treeArchived",
      "treeSetup",
      "sidebarViewMode",
      "folderPlaces",
      "appliedEdits",
    ] as const) {
      expect(Object.keys(full)).toContain(key);
      expect(next[key]).toEqual(full[key]);
    }
  });

  test("S5: of two moves that would make a loop the second is refused, and nothing is lost", () => {
    const made = treeOf(node("x"), node("y"), node("lost", "missing"));
    expect(made.treeFolders?.lost?.parentId).toBeNull();
    const state = applySidebarStatePatch(made, {
      treeOrder: { "folder:x": ["thread:host:t1"], "folder:gone": ["thread:host:t2"] },
    });
    expect(state.treeOrder).toEqual({
      root: ["folder:lost", "folder:x", "folder:y"],
      "folder:x": ["thread:host:t1"],
    });
    const second = applyInOrder(
      state,
      edit({ treeFolderEdits: { x: { parentId: "y" } } }),
      edit({ treeFolderEdits: { y: { parentId: "x" } } }),
    );
    expect([second.treeFolders?.x?.parentId, second.treeFolders?.y?.parentId]).toEqual(["y", null]);
    expect(second.treeOrder).toEqual({
      root: ["folder:lost", "folder:y"],
      "folder:y": ["folder:x"],
      "folder:x": ["thread:host:t1"],
    });
    expect(() =>
      applySidebarStatePatch(state, edit({ treeFolders: { z: node("z", "z") } })),
    ).toThrow(SidebarFolderPatchError);
  });

  test("removing a tree folder moves its contents up and leaves a forward", () => {
    const state = applySidebarStatePatch(afterSetup(), {
      treeOrder: { [`folder:${space}`]: ["thread:host:t1"] },
      treeCollapsed: { [space]: true },
    });
    const next = applySidebarStatePatch(state, edit({ treeFolders: { [project]: null } }));
    expect(next.treeFolders?.[space]?.parentId).toBeNull();
    expect(next.treeOrder).toEqual({
      root: [`folder:${space}`],
      [`folder:${space}`]: ["thread:host:t1"],
    });
    expect(next.folderForward).toEqual({ [project]: null });
    expect(next.folderPlaces).toEqual({ [space]: place });
  });

  test("a folder of today's sidebar and a tree folder may share an id", () => {
    const shared = applyInOrder(
      stateWith([folder("f", null)]),
      edit({ treeFolders: { f: node("f") } }),
      {
        folderPlaces: { f: place },
      },
    );
    // Today's folder goes: the tree folder keeps its place and needs no forward.
    const withoutOld = applySidebarStatePatch(shared, { sidebarFolders: { f: null } });
    expect(withoutOld.folderPlaces).toEqual({ f: place });
    expect(withoutOld.folderForward ?? {}).toEqual({});
    // The tree folder is folded away: today's folder keeps the place, and the forward stays.
    const tidied = applySidebarStatePatch(shared, edit({ treeFolders: { f: null } }));
    expect(tidied.folderPlaces).toEqual({ f: place });
    expect(tidied.folderForward).toEqual({ f: null });
  });

  test("a thread shows in its own folder, else its Space's, else its Project's, else the top", () => {
    const state = afterSetup();
    const where = (labels: Record<string, unknown> | null, forward = state.folderForward) =>
      resolveThreadTreeFolder({
        labels,
        serverId: "host",
        spaceId: "w1",
        projectKey: "host:/work/site",
        treeFolders: state.treeFolders,
        folderForward: forward,
      });
    expect(where({ [THREAD_FOLDER_ID_LABEL]: project })).toBe(project);
    expect(where(null)).toBe(space);
    // The owner moved it to the top: an empty label is a choice, not a missing one.
    expect(where({ [THREAD_FOLDER_ID_LABEL]: "" })).toBeNull();
    // Its folder was removed to the top: it follows, and does not fall back to its Space.
    expect(where({ [THREAD_FOLDER_ID_LABEL]: "gone" }, { gone: null })).toBeNull();
    expect(where({ [THREAD_FOLDER_ID_LABEL]: "gone" }, { gone: project })).toBe(project);
    // A folder nobody knows, or a loop of forwards, is no answer; the next rule decides.
    expect(where({ [THREAD_FOLDER_ID_LABEL]: "unknown" })).toBe(space);
    expect(where({ [THREAD_FOLDER_ID_LABEL]: "a" }, { a: "b", b: "a" })).toBe(space);
    const tidied = applySidebarStatePatch(state, edit({ treeFolders: { [space]: null } }));
    expect(
      resolveThreadTreeFolder({
        labels: null,
        serverId: "host",
        spaceId: "w1",
        projectKey: "host:/work/site",
        treeFolders: tidied.treeFolders,
        folderForward: tidied.folderForward,
      }),
    ).toBe(project);
    expect(
      resolveThreadTreeFolder({
        labels: null,
        serverId: "dev",
        spaceId: "w9",
        projectKey: "none",
        treeFolders: state.treeFolders,
        folderForward: undefined,
      }),
    ).toBeNull();
  });

  test("folder ids made from long keys stay within the id limit and stay distinct", () => {
    const long = "host:/".concat("deep/".repeat(60));
    const ids = [treeFolderIdForProject(long), treeFolderIdForProject(`${long}x`)];
    expect(ids[0]).not.toBe(ids[1]);
    for (const id of ids) expect(id.length).toBeLessThanOrEqual(200);
    expect(treeFolderIdForProject(long)).toBe(ids[0]);
    expect(treeFolderIdForSpace("host", "w1")).toBe("s:host:w1");
    expect(treeFolderIdForProject("host:/work/site")).toBe("p:host:/work/site");
  });
});

describe("what the Host derives can always be read back", () => {
  const node = treeNode;
  const threads = (count: number) =>
    Array.from({ length: count }, (_, index) => `thread:h:${index}`);
  const reads = (state: SidebarState) => SidebarStateSchema.safeParse(state).success;

  test("O1: a client's own list over the limit is refused", () => {
    const patch = { treeOrder: { root: threads(SIDEBAR_ORDER_LIMIT + 1) } };
    expect(SidebarStatePatchSchema.safeParse(patch).success).toBe(false);
  });

  test("O2: a removal that would pass the limit in its parent's list is not taken", () => {
    const tree = applySidebarStatePatch(treeOf(node("f")), {
      treeOrder: {
        root: threads(SIDEBAR_ORDER_LIMIT - 1),
        "folder:f": ["thread:h:x", "thread:h:y"],
      },
    });
    expect(tree.treeOrder?.root).toHaveLength(SIDEBAR_ORDER_LIMIT);
    const next = applySidebarStatePatch(tree, edit({ treeFolders: { f: null } }));
    expect(withoutApplied(next)).toEqual(withoutApplied(tree));
    expect(reads(next)).toBe(true);
    // The earlier sidebar's folders are still bounded by cutting.
    const scoped = applySidebarStatePatch(stateWith([folder("f", null)]), {
      childOrder: {
        root: [...threads(SIDEBAR_ORDER_LIMIT - 1), "folder:f"],
        "folder:f": ["a", "b"],
      },
    });
    expect(reads(applySidebarStatePatch(scoped, { sidebarFolders: { f: null } }))).toBe(true);
  });

  test("O3: a set-up folder that would pass the limit in its parent's list is not made", () => {
    const full = applySidebarStatePatch(emptySidebarState(), {
      treeOrder: { root: threads(SIDEBAR_ORDER_LIMIT) },
    });
    const next = applySidebarStatePatch(
      full,
      edit({
        createIfAbsent: {
          dev: {
            at: treeCreatedAt,
            treeFolders: { f: node("f") },
            treeOrder: { root: ["folder:f"] },
          },
        },
      }),
    );
    expect(next.treeFolders).toEqual({});
    expect(next.treeSetup).toEqual({ dev: { at: treeCreatedAt } });
    expect(next.treeOrder?.root).toHaveLength(SIDEBAR_ORDER_LIMIT);
    expect(reads(next)).toBe(true);
  });

  test("O4: placement into a full list keeps the list within the limit", () => {
    const full = applySidebarStatePatch(emptySidebarState(), {
      projectOrder: threads(SIDEBAR_ORDER_LIMIT),
    });
    const next = applySidebarStatePatch(full, { placeFirst: { projectOrder: ["new"] } });
    expect(next.projectOrder).toHaveLength(SIDEBAR_ORDER_LIMIT);
    expect(next.projectOrder[0]).toBe("new");
  });

  test("O5: a stored file with a list over the limit is read, not refused", () => {
    const state = {
      ...emptySidebarState(),
      treeFolders: { f: node("f") },
      treeOrder: { root: threads(SIDEBAR_ORDER_LIMIT + 5) },
    };
    const read = parseStoredSidebarSnapshot({ revision: 7, state });
    expect(read.revision).toBe(7);
    expect(read.state?.treeOrder?.root).toHaveLength(SIDEBAR_ORDER_LIMIT);
    expect(read.state?.treeFolders).toEqual({ f: node("f") });
    expect(parseStoredSidebarSnapshot({ revision: 0, state: null }).state).toBeNull();
  });

  test("O6: a stored file that is wrong in another way is still refused", () => {
    expect(() =>
      parseStoredSidebarSnapshot({ revision: 1, state: { ...emptySidebarState(), groupMode: 4 } }),
    ).toThrow();
  });

  test("L1: an edit that changes nothing leaves the stored text unchanged", () => {
    const setup = edit({
      createIfAbsent: {
        host: {
          at: treeCreatedAt,
          treeFolders: { f: node("f") },
          folderPlaces: { f: { serverId: "host", path: "/work" } },
        },
      },
    });
    const saved = applySidebarStatePatch(emptySidebarState(), setup);
    const loaded = SidebarStateSchema.parse(JSON.parse(JSON.stringify(saved)));
    const again = applySidebarStatePatch(loaded, setup);
    expect(JSON.stringify(again)).toBe(JSON.stringify(loaded));
  });

  test("L2: whether a set-up would run reads only the stored markers", () => {
    const covered = applySidebarStatePatch(
      emptySidebarState(),
      edit({ createIfAbsent: { host: { at: treeCreatedAt, treeFolders: {} } } }),
    );
    const setup = { host: { at: treeCreatedAt, treeFolders: { f: node("f") } } };
    expect(sidebarPatchRunsTreeSetup(covered, { createIfAbsent: setup })).toBe(false);
    expect(sidebarPatchRunsTreeSetup(emptySidebarState(), { createIfAbsent: setup })).toBe(true);
    // A marker edit beside a set-up is a second kind of change, so the patch is refused whole.
    expect(() =>
      applySidebarStatePatch(covered, edit({ treeSetup: { host: null }, createIfAbsent: setup })),
    ).toThrow(SidebarStructuralPatchError);
  });

  test("L3: a folder id made from a key with outer whitespace can still be named by a label", () => {
    const id = treeFolderIdForProject("host:/work/site ");
    expect(id).toBe(id.trim());
    expect(id).not.toBe(treeFolderIdForProject("host:/work/site"));
    expect(
      resolveThreadTreeFolder({
        labels: { [THREAD_FOLDER_ID_LABEL]: id },
        serverId: "host",
        treeFolders: { [id]: node(id) },
        folderForward: undefined,
      }),
    ).toBe(id);
  });

  test("L4: a set-up's order for a parent that was folded away goes where that parent went", () => {
    const tidied = applySidebarStatePatch(
      treeOf(node("top"), node("old", "top")),
      edit({ treeFolders: { old: null } }),
    );
    const next = applySidebarStatePatch(
      tidied,
      edit({
        createIfAbsent: {
          dev: {
            at: treeCreatedAt,
            treeFolders: { a: node("a", "old"), b: node("b", "old") },
            treeOrder: { "folder:old": ["folder:b", "folder:a"] },
          },
        },
      }),
    );
    expect(next.treeOrder?.["folder:top"]).toEqual(["folder:b", "folder:a"]);
  });

  test("L5: a folder called constructor is a folder like any other", () => {
    const next = applySidebarStatePatch(
      emptySidebarState(),
      edit({
        createIfAbsent: {
          host: {
            at: treeCreatedAt,
            treeFolders: { constructor: node("constructor") },
            folderPlaces: { constructor: { serverId: "host", path: "/work" } },
            treeOrder: { constructor: ["folder:constructor"], root: ["folder:constructor"] },
          },
        },
      }),
    );
    expect(Object.keys(next.treeFolders ?? {})).toEqual(["constructor"]);
    expect(Object.keys(next.folderPlaces ?? {})).toEqual(["constructor"]);
    expect(next.treeOrder).toEqual({ root: ["folder:constructor"] });
    const removed = applySidebarStatePatch(next, edit({ treeFolders: { constructor: null } }));
    expect(Object.keys(removed.folderForward ?? {})).toEqual(["constructor"]);
    expect(Object.keys(removed.folderPlaces ?? {})).toEqual([]);
    // R2a: keys an object inherits are absent keys for guards and forwards too.
    const holding = applySidebarStatePatch(next, { treeOrder: { constructor: ["thread:h:1"] } });
    expect(holding.treeOrder?.["folder:constructor"]).toBeUndefined();
    const filed = applySidebarStatePatch(next, {
      treeOrder: { "folder:constructor": ["thread:h:1"] },
    });
    const guarded = (entries: string[]) =>
      applySidebarStatePatch(
        filed,
        edit({ treeFolders: { constructor: null }, removeExpecting: { constructor: { entries } } }),
      );
    expect(guarded([]).treeFolders?.constructor).toEqual(node("constructor"));
    expect(guarded(["thread:h:1"]).treeFolders).toEqual({});
    // A guard on another folder leaves this removal unguarded.
    const unguarded = applySidebarStatePatch(
      filed,
      edit({ treeFolders: { constructor: null }, removeExpecting: { other: { entries: [] } } }),
    );
    expect(unguarded.treeFolders).toEqual({});
    const restore = edit({
      treeFolders: { constructor: node("constructor") },
      restoreFolders: ["constructor"],
    });
    expect(applySidebarStatePatch(removed, restore).treeFolders).toEqual({
      constructor: node("constructor"),
    });
    // Never removed, so it has no forward: a restore makes nothing.
    const fresh = applySidebarStatePatch(emptySidebarState(), restore);
    expect(fresh.treeFolders ?? {}).toEqual({});
  });
});

describe("structural edits: one kind, an identity, and the current tree", () => {
  const node = treeNode;
  const place = { serverId: "host", path: "/work/site" };
  const thread = "thread:host:t1";
  const setup = {
    host: { at: treeCreatedAt, treeFolders: { p: node("p"), f: node("f", "p") } },
  };

  // Rows R4a, R5a, R5b, S1a, S1b and S2a of the earlier merge table, and M1a and M4: what two
  // kinds in one patch used to settle, the Host now refuses.
  test.each([
    ["a set-up and a removal", { createIfAbsent: setup, treeFolders: { f: null } }],
    [
      "a move and a removal",
      { treeFolderEdits: { f: { parentId: null } }, treeFolders: { g: null } },
    ],
    [
      "a create and a restore",
      { treeFolders: { a: node("a"), b: node("b") }, restoreFolders: ["b"] },
    ],
    ["a rename beside a move", { treeFolderEdits: { f: { name: "F", parentId: null } } }],
    ["a removal with an ordinary pin", { treeFolders: { f: null }, treePinned: { g: true } }],
    ["a create with today's order", { treeFolders: { a: node("a") }, projectOrder: ["x"] }],
    [
      "a restore pinning another folder",
      { treeFolders: { f: node("f") }, restoreFolders: ["f"], treePinned: { g: true } },
    ],
    ["a removal with dropEntries", { treeFolders: { f: null }, dropEntries: [thread] }],
  ] as const)("the Host refuses a mixed patch whole: %s", (_name, patch) => {
    const state = applySidebarStatePatch(emptySidebarState(), edit({ createIfAbsent: setup }));
    expect(() => applySidebarStatePatch(state, edit(patch))).toThrow(
      expect.objectContaining({ reason: "mixed", code: SIDEBAR_STRUCTURAL_PATCH_REFUSED }),
    );
  });

  test("a structural patch without an editId is refused whole, and nothing is recorded", () => {
    const state = treeOf(node("f"));
    for (const patch of [
      { treeFolders: { f: null } },
      { treeFolders: { g: node("g") } },
      { treeFolderEdits: { f: { parentId: null } } },
      { createIfAbsent: setup },
      { restoreFolders: ["f"], treeFolders: { f: node("f") } },
    ]) {
      expect(() => applySidebarStatePatch(state, patch)).toThrow(
        expect.objectContaining({ reason: "missing_edit_id" }),
      );
    }
    // Ordinary patches need none: a rename, pins, places and arrangements.
    const renamed = applySidebarStatePatch(state, {
      treeFolderEdits: { f: { name: "Kitchen" } },
      treePinned: { f: true },
      treeOrder: { "folder:f": [thread] },
    });
    expect(renamed.treeFolders?.f?.name).toBe("Kitchen");
    expect(renamed.appliedEdits).toEqual(state.appliedEdits);
  });

  test("a repeat by editId changes nothing; the last 256 ids are kept", () => {
    const removal = edit({ treeFolders: { f: null } });
    const state = treeOf(node("p"), node("f", "p"));
    const once = applySidebarStatePatch(state, removal);
    expect(once.appliedEdits?.at(-1)).toBe(removal.editId);
    // The folder is made again with the same id, then the old removal arrives late.
    const remade = applySidebarStatePatch(
      once,
      edit({ treeFolders: { f: node("f", "p") }, restoreFolders: ["f"] }),
    );
    expect(applySidebarStatePatch(remade, removal)).toEqual(remade);
    let many = state;
    for (let index = 0; index < 300; index += 1)
      many = applySidebarStatePatch(many, edit({ treeFolders: { [`n${index}`]: null } }));
    expect(many.appliedEdits).toHaveLength(SIDEBAR_APPLIED_EDITS_LIMIT);
    expect(SidebarStateSchema.safeParse(many).success).toBe(true);
  });

  test("a patch whose every edit was dropped records its id; appliedEdits is never taken from a patch", () => {
    const state = treeOf(node("f"));
    const nothing = edit({ treeFolders: { ghost: null } });
    const next = applySidebarStatePatch(state, nothing);
    expect(withoutApplied(next)).toEqual(withoutApplied(state));
    expect(next.appliedEdits).toContain(nothing.editId);
    const forged = applySidebarStatePatch(state, { appliedEdits: ["x"], treePinned: { f: true } });
    expect(forged.appliedEdits).toEqual(state.appliedEdits);
  });

  test("M3a: a whole record for a removed id creates nothing without restoreFolders", () => {
    const removed = applySidebarStatePatch(
      treeOf(node("p"), node("f", "p")),
      edit({ treeFolders: { f: null } }),
    );
    const late = applySidebarStatePatch(
      removed,
      edit({ treeFolders: { f: node("f", "p", "Renamed late"), other: node("other") } }),
    );
    expect(Object.keys(late.treeFolders ?? {}).sort()).toEqual(["other", "p"]);
    expect(late.folderForward).toEqual({ f: "p" });
  });

  test("a whole record never updates a live folder; field edits do", () => {
    const state = treeOf(node("a"), node("f", "a"));
    const stale = applySidebarStatePatch(
      state,
      edit({ treeFolders: { f: node("f", null, "Stale") } }),
    );
    expect(stale.treeFolders?.f).toEqual(node("f", "a"));
  });

  test("M3b: with restoreFolders the folder is made again under its parent, or where that went", () => {
    const removed = applySidebarStatePatch(
      treeOf(node("p"), node("f", "p")),
      edit({ treeFolders: { f: null } }),
    );
    const restored = applySidebarStatePatch(
      removed,
      edit({ treeFolders: { f: node("f", "p") }, restoreFolders: ["f"] }),
    );
    expect(restored.treeFolders?.f).toEqual(node("f", "p"));
    expect(restored.folderForward).toEqual({});
    expect(restored).not.toHaveProperty("restoreFolders");
    // Settled point 8: a parent that is gone is followed through its forward, else the top.
    const parentGone = applySidebarStatePatch(
      applySidebarStatePatch(
        treeOf(node("g"), node("p", "g"), node("f", "p")),
        edit({ treeFolders: { f: null } }),
      ),
      edit({ treeFolders: { p: null } }),
    );
    expect(parentGone.folderForward).toEqual({ f: "g", p: "g" });
    const back = applySidebarStatePatch(
      parentGone,
      edit({ treeFolders: { f: node("f", "p") }, restoreFolders: ["f"] }),
    );
    expect(back.treeFolders?.f?.parentId).toBe("g");
  });

  test("M3c: a restore stripped of restoreFolders creates nothing; naming an id alone restores nothing", () => {
    const removed = applySidebarStatePatch(treeOf(node("f")), edit({ treeFolders: { f: null } }));
    const late = applySidebarStatePatch(removed, edit({ treeFolders: { f: node("f") } }));
    expect(late.treeFolders).toEqual({});
    expect(late.folderForward).toEqual({ f: null });
    const bare = applySidebarStatePatch(removed, edit({ restoreFolders: ["f"] }));
    expect(withoutApplied(bare)).toEqual(withoutApplied(removed));
  });

  test("R3a: a restore sent again changes nothing, and carries nothing onto a live folder", () => {
    const removed = applySidebarStatePatch(
      treeOf(node("p"), node("f", "p")),
      edit({ treeFolders: { f: null } }),
    );
    const undo = {
      treeFolders: { f: node("f", "p") },
      restoreFolders: ["f"],
      treePinned: { f: true },
      treeCollapsed: { f: true },
      folderPlaces: { f: { serverId: "host", path: "/old" } },
    };
    const restored = applySidebarStatePatch(removed, edit(undo));
    expect(restored.treePinned).toEqual({ f: true });
    const newer = applySidebarStatePatch(restored, {
      treeOrder: { "folder:f": [thread] },
      treePinned: { f: null },
      treeCollapsed: { f: null },
      treeFolderEdits: { f: { name: "Newer" } },
      folderPlaces: { f: { serverId: "host", path: "/new" } },
    });
    // The same Undo under a new id, as a second device would send it: the folder is live.
    expect(withoutApplied(applySidebarStatePatch(newer, edit(undo)))).toEqual(
      withoutApplied(newer),
    );
  });

  test("R3a: an Undo sent again after a second removal does not revive the folder", () => {
    const removal = edit({ treeFolders: { f: null } });
    const undo = edit({ treeFolders: { f: node("f", "p") }, restoreFolders: ["f"] });
    const state = treeOf(node("p"), node("f", "p"));
    const twice = applyInOrder(state, removal, undo, edit({ treeFolders: { f: null } }));
    expect(applySidebarStatePatch(twice, undo)).toEqual(twice);
  });

  test("M3d, M3e, M3f: edits set only their field, on live folders, and a name never travels with a move", () => {
    const state = treeOf(node("a"), node("b"), node("f", "a"));
    const moved = applySidebarStatePatch(
      state,
      edit({ treeFolderEdits: { f: { parentId: "b" } } }),
    );
    const renamed = applySidebarStatePatch(moved, { treeFolderEdits: { f: { name: "Renamed" } } });
    expect(renamed.treeFolders?.f).toEqual(node("f", "b", "Renamed"));
    const top = applySidebarStatePatch(
      renamed,
      edit({ treeFolderEdits: { f: { parentId: null } } }),
    );
    expect(top.treeFolders?.f).toEqual(node("f", null, "Renamed"));
    expect(top.treeOrder?.root).toEqual(["folder:a", "folder:b", "folder:f"]);
    const ghost = applySidebarStatePatch(state, { treeFolderEdits: { ghost: { name: "Ghost" } } });
    expect(ghost).toEqual(state);
    expect(() =>
      applySidebarStatePatch(state, edit({ treeFolderEdits: { f: { parentId: "f" } } })),
    ).toThrow(SidebarFolderPatchError);
  });

  test("a move is refused, never repaired, when its folder or new parent is not live or it would loop", () => {
    const state = treeOf(node("x"), node("y", "x"));
    for (const edits of [
      { x: { parentId: "y" } },
      { x: { parentId: "missing" } },
      { missing: { parentId: null } },
    ]) {
      const next = applySidebarStatePatch(state, edit({ treeFolderEdits: edits }));
      expect(withoutApplied(next)).toEqual(withoutApplied(state));
    }
  });

  test("a move's treeOrder is a position hint for the moved folder only", () => {
    const state = applySidebarStatePatch(treeOf(node("a"), node("b"), node("c"), node("f", "c")), {
      treeOrder: { root: ["folder:a", "folder:b", "folder:c", thread] },
    });
    const next = applySidebarStatePatch(
      state,
      edit({
        treeFolderEdits: { f: { parentId: null } },
        // The hint also leaves out the thread and reorders the others; neither is taken.
        treeOrder: { root: ["folder:b", "folder:f", "folder:a"] },
      }),
    );
    expect(next.treeOrder?.root).toEqual(["folder:f", "folder:a", "folder:b", "folder:c", thread]);
  });

  describe("a removal that names what the folder is expected to hold", () => {
    const holding = () =>
      applySidebarStatePatch(treeOf(node("f"), node("child", "f"), node("extra")), {
        treeOrder: { "folder:f": ["folder:child", thread] },
        folderPlaces: { f: place },
        treePinned: { f: true },
      });
    const remove = (state: SidebarState, entries?: string[]) =>
      applySidebarStatePatch(
        state,
        edit({
          treeFolders: { f: null },
          ...(entries ? { removeExpecting: { f: { entries } } } : {}),
        }),
      );

    test("H1a: with matching entries the folder is removed", () => {
      const next = remove(holding(), ["folder:child", thread]);
      expect(Object.keys(next.treeFolders ?? {}).sort()).toEqual(["child", "extra"]);
      expect(next.folderForward).toEqual({ f: null });
      expect(next).not.toHaveProperty("removeExpecting");
    });

    test("H1b, H1f: a child folder the guard does not name keeps the folder, and nothing of it changes", () => {
      const state = holding();
      const next = remove(state, [thread]);
      expect(withoutApplied(next)).toEqual(withoutApplied(state));
      expect(withoutApplied(remove(next, [thread]))).toEqual(withoutApplied(state));
    });

    test("H1c: a saved thread entry the guard does not name keeps the folder", () => {
      const next = remove(holding(), ["folder:child"]);
      expect(Object.keys(next.treeFolders ?? {}).sort()).toEqual(["child", "extra", "f"]);
    });

    test("H1d: the guard names more than the Host knows, and the folder is removed", () => {
      const next = remove(holding(), ["folder:child", thread, "thread:host:gone", "folder:gone"]);
      expect(Object.keys(next.treeFolders ?? {}).sort()).toEqual(["child", "extra"]);
    });

    test("H1e: without a guard the folder is removed, and its contents take its place", () => {
      const state = applySidebarStatePatch(holding(), {
        treeOrder: { root: ["folder:extra", "folder:f"] },
      });
      const next = remove(state);
      expect(Object.keys(next.treeFolders ?? {}).sort()).toEqual(["child", "extra"]);
      expect(next.treeOrder?.root).toEqual(["folder:extra", "folder:child", thread]);
      expect(next.treePinned).toEqual({});
      expect(next.folderPlaces).toEqual({});
    });
  });

  test("R4a, R5a: nested removals in one patch run deepest first, each against the tree the last left", () => {
    const state = applySidebarStatePatch(treeOf(node("p"), node("f", "p"), node("c", "f")), {
      treeOrder: { "folder:c": [thread] },
    });
    const both = edit({
      treeFolders: { f: null, c: null },
      removeExpecting: { c: { entries: [thread] }, f: { entries: [thread] } },
    });
    const once = applySidebarStatePatch(state, both);
    expect(Object.keys(once.treeFolders ?? {})).toEqual(["p"]);
    expect(once.treeOrder?.["folder:p"]).toEqual([thread]);
    expect(once.folderForward).toEqual({ c: "p", f: "p" });
    // The parent's guard sees what the child handed up when it does not name it.
    const unaware = edit({
      treeFolders: { f: null, c: null },
      removeExpecting: { c: { entries: [thread] }, f: { entries: [] } },
    });
    const kept = applySidebarStatePatch(state, unaware);
    expect(Object.keys(kept.treeFolders ?? {}).sort()).toEqual(["f", "p"]);
    expect(kept.treeOrder?.["folder:f"]).toEqual([thread]);
  });

  test("a removal re-points every forward that led to the folder (settled point 10)", () => {
    const state = treeOf(node("g"), node("p", "g"), node("f", "p"));
    const next = applyInOrder(
      state,
      edit({ treeFolders: { f: null } }),
      edit({ treeFolders: { p: null } }),
    );
    expect(next.folderForward).toEqual({ f: "g", p: "g" });
  });

  test("a structural patch's own clears are hints only: a removal still hands its contents up", () => {
    const state = applySidebarStatePatch(treeOf(node("p"), node("f", "p"), node("c", "f")), {
      treeOrder: { "folder:f": ["folder:c", thread] },
    });
    const next = applySidebarStatePatch(
      state,
      edit({ treeFolders: { f: null }, treeOrder: { "folder:f": null, "folder:p": [] } }),
    );
    expect(next.treeOrder?.["folder:p"]).toEqual(["folder:c", thread]);
  });

  test("a create lands under a forwarded parent's surviving folder, at its hint", () => {
    const state = applySidebarStatePatch(
      treeOf(node("top"), node("gone", "top"), node("a", "top"), node("b", "top")),
      edit({ treeFolders: { gone: null } }),
    );
    const next = applySidebarStatePatch(
      state,
      edit({
        treeFolders: { fresh: node("fresh", "gone") },
        treeOrder: { "folder:gone": ["folder:a", "folder:fresh", "folder:b"] },
      }),
    );
    expect(next.treeFolders?.fresh?.parentId).toBe("top");
    expect(next.treeOrder?.["folder:top"]).toEqual(["folder:a", "folder:fresh", "folder:b"]);
  });
});

describe("saved order: a client arranges, the Host keeps what each list holds", () => {
  const node = treeNode;
  const [t1, t2, t3] = ["thread:h:1", "thread:h:2", "thread:h:3"];
  const state = () =>
    applySidebarStatePatch(treeOf(node("a"), node("b"), node("c", "a")), {
      treeOrder: { root: [t1, t2], "folder:a": [t3] },
    });

  test("a list is an arrangement: never fewer entries, unmentioned entries kept in saved order", () => {
    const next = applySidebarStatePatch(state(), { treeOrder: { root: [t2, "folder:b"] } });
    expect(next.treeOrder?.root).toEqual([t2, "folder:b", t1, "folder:a"]);
  });

  test("a folder entry moves nothing; a thread entry moves to the list that names it", () => {
    const next = applySidebarStatePatch(state(), {
      treeOrder: { "folder:b": ["folder:a", "folder:c", t1, "workspace:x"] },
    });
    expect(next.treeFolders?.a?.parentId).toBeNull();
    expect(next.treeOrder?.["folder:b"]).toEqual([t1]);
    expect(next.treeOrder?.root).toEqual([t2, "folder:a", "folder:b"]);
    expect(next.treeOrder?.["folder:a"]).toEqual([t3, "folder:c"]);
  });

  test("a null list, a list for a container that is not live, and a thread named twice move nothing", () => {
    const before = state();
    const next = applySidebarStatePatch(before, {
      treeOrder: { root: null, "folder:gone": [t1], "folder:b": [t3], "folder:c": [t3] },
    });
    expect(next).toEqual(before);
  });

  test("dropEntries is the one way a thread entry leaves saved order, and repeats safely", () => {
    const patch = { dropEntries: [t1, t3, "folder:a"] };
    const once = applySidebarStatePatch(state(), patch);
    expect(once.treeOrder?.root).toEqual([t2, "folder:a", "folder:b"]);
    expect(once.treeOrder?.["folder:a"]).toEqual(["folder:c"]);
    expect(applySidebarStatePatch(once, patch)).toEqual(once);
  });

  test("withoutSidebarTreeKeys leaves an initialize with today's sidebar only", () => {
    const sent = { ...state(), projectOrder: ["a"] };
    const kept = withoutSidebarTreeKeys(sent);
    expect(kept.projectOrder).toEqual(["a"]);
    for (const key of ["treeFolders", "treeOrder", "treeSetup", "appliedEdits", "folderForward"])
      expect(Object.keys(kept)).not.toContain(key);
  });

  // Tidy is an arrangement, then one structural removal.
  test("tidy: a thread filed by rule takes its folder's place in the parent", () => {
    const start = applySidebarStatePatch(treeOf(node("p"), node("x", "p"), node("y", "p")), {
      treeOrder: { "folder:p": ["folder:x", "folder:y"] },
    });
    const next = applyInOrder(
      start,
      { treeOrder: { "folder:x": [t1] } },
      edit({ treeFolders: { x: null }, removeExpecting: { x: { entries: [t1] } } }),
    );
    expect(Object.keys(next.treeFolders ?? {}).sort()).toEqual(["p", "y"]);
    expect(next.treeOrder?.["folder:p"]).toEqual([t1, "folder:y"]);
  });

  test("tidy: when the removal is refused, the arrangement alone stands", () => {
    const start = treeOf(node("p"), node("x", "p"), node("late", "x"));
    const next = applyInOrder(
      start,
      { treeOrder: { "folder:x": [t1] } },
      edit({ treeFolders: { x: null }, removeExpecting: { x: { entries: [t1] } } }),
    );
    expect(next.treeFolders?.x).toEqual(node("x", "p"));
    expect(next.treeOrder?.["folder:x"]).toEqual([t1, "folder:late"]);
  });
});

describe("the spots of dragged threads", () => {
  const one = "thread:host:one";
  const two = "thread:host:two";
  const spot = { container: "folder:jobs", below: null, at: 2 };
  const placed = applyInOrder(treeOf(treeNode("jobs"), treeNode("other")), {
    treeOrder: { "folder:jobs": [one, two] },
    treeSpots: { [one]: spot },
  });

  test.each<[string, SidebarStatePatch, SidebarState["treeSpots"]]>([
    ["merge by thread", { treeSpots: { [two]: spot } }, { [one]: spot, [two]: spot }],
    ["go with a null", { treeSpots: { [one]: null } }, {}],
    [
      "outlast a client that knows none",
      { treeOrder: { "folder:jobs": [two, one] } },
      { [one]: spot },
    ],
    ["go when the thread is listed elsewhere", { treeOrder: { "folder:other": [one] } }, {}],
    ["go when the thread is archived", { dropEntries: [one] }, {}],
    ["go with their folder", edit({ treeFolders: { jobs: null } }), {}],
    [
      "stay when a move up follows a removal that was refused",
      { treeSpots: { [one]: { container: "root", below: null, at: 0 } } },
      { [one]: spot },
    ],
  ])("%s", (_name, patch, kept) => {
    expect(applySidebarStatePatch(placed, patch).treeSpots).toEqual(kept);
  });
});

describe("edge cases of structural edits", () => {
  const node = treeNode;
  const t1 = "thread:s:t1";
  const t2 = "thread:s:t2";
  const threads = (count: number) =>
    Array.from({ length: count }, (_, index) => `thread:h:${index}`);

  test.each([
    ["projectOrder"],
    ["pinnedWorkspaceOrder"],
    ["hostFilters"],
    ["projectFilters"],
    ["labelFilters"],
  ] as const)("E2: a structural patch with an empty %s clear is mixed", (key) => {
    expect(() =>
      applySidebarStatePatch(
        emptySidebarState(),
        edit({ treeFolders: { f: node("f") }, [key]: [] }),
      ),
    ).toThrow(expect.objectContaining({ reason: "mixed", otherKeys: [key] }));
  });

  const listed = (...ids: string[]) => ids.map((id) => `folder:${id}`);
  const inA = { A: node("A"), B: node("B"), b: node("b", "A"), d: node("d", "A") };
  test.each([
    {
      when: "each new folder goes before one placed earlier",
      start: {},
      patch: {
        treeFolders: { a: node("a"), b: node("b"), c: node("c"), d: node("d") },
        treeOrder: { root: listed("d", "c", "b", "a") },
      },
      container: "root",
      order: listed("d", "c", "b", "a"),
    },
    {
      when: "another list's plan names a folder placed a moment ago",
      start: {},
      patch: {
        treeFolders: { a: node("a"), b: node("b"), c: node("c") },
        treeOrder: { root: listed("a", "b"), "folder:x": listed("c", "a") },
      },
      container: "root",
      order: listed("c", "a", "b"),
    },
    {
      when: "the next folder in the plan left the list a moment ago",
      start: {
        treeFolders: { ...inA, e: node("e", "A"), a: node("a"), c: node("c") },
        treeOrder: { root: listed("A", "B", "a", "c"), "folder:A": listed("b", "d", "e") },
      },
      patch: {
        treeFolderEdits: { a: { parentId: "A" }, b: { parentId: "B" }, c: { parentId: "A" } },
        treeOrder: { "folder:A": listed("a", "c", "b", "d", "e") },
      },
      container: "folder:A",
      order: listed("a", "c", "d", "e"),
    },
  ])("folders of one patch keep the planned order when $when", (row) => {
    const state = { ...emptySidebarState(), ...row.start };
    expect(applySidebarStatePatch(state, edit(row.patch)).treeOrder?.[row.container]).toEqual(
      row.order,
    );
  });

  test("E3: a tree edit that changes nothing leaves a state without a tree as it was", () => {
    const scoped = stateWith([folder("f1", null), folder("f2", null)]);
    for (const patch of [
      { treeOrder: { root: null } },
      { treeOrder: { "folder:missing": [t1] } },
      { dropEntries: [t1] },
      { treeFolderEdits: { missing: { name: "x" } } },
    ]) {
      const next = applySidebarStatePatch(scoped, patch);
      expect(next.treeFolders, JSON.stringify(patch)).toBeUndefined();
      // The earlier sidebar still writes its forwards.
      const removed = applySidebarStatePatch(next, { sidebarFolders: { f1: null } });
      expect(removed.folderForward, JSON.stringify(patch)).toEqual({ f1: null });
    }
    const dropped = applySidebarStatePatch(scoped, edit({ treeFolders: { missing: null } }));
    expect(dropped.treeFolders).toBeUndefined();
    expect(dropped.appliedEdits).toHaveLength(1);
  });

  test("E4: removing both folders of a stored loop keeps their threads and forwards to the top", () => {
    const looped: SidebarState = {
      ...emptySidebarState(),
      treeFolders: { a: node("a", "b"), b: node("b", "a") },
      treeOrder: { "folder:a": [t1], "folder:b": [t2] },
    };
    const next = applySidebarStatePatch(looped, edit({ treeFolders: { a: null, b: null } }));
    expect(next.treeFolders).toEqual({});
    expect(next.treeOrder?.root?.sort()).toEqual([t1, t2]);
    for (const target of Object.values(next.folderForward ?? {})) expect(target).toBeNull();
  });

  test("E5: a malformed thread entry is dropped on write and holds nothing", () => {
    const state = applySidebarStatePatch(treeOf(node("x")), {
      treeOrder: { "folder:x": ["thread:", "thread:nocolon", "thread::tid", "thread:srv:", t1] },
    });
    expect(state.treeOrder?.["folder:x"]).toEqual([t1]);
    const next = applySidebarStatePatch(
      state,
      edit({ treeFolders: { x: null }, removeExpecting: { x: { entries: [t1] } } }),
    );
    expect(next.treeFolders).toEqual({});
  });

  test("E6: a list for a missing container does not stop a thread moving; a thread named twice keeps its place", () => {
    const state = applySidebarStatePatch(treeOf(node("a"), node("b"), node("live")), {
      treeOrder: { "folder:a": [t1, t2] },
    });
    const moved = applySidebarStatePatch(state, {
      treeOrder: { "folder:live": [t1], "folder:dead": [t1] },
    });
    expect(moved.treeOrder?.["folder:live"]).toEqual([t1]);
    const kept = applySidebarStatePatch(state, {
      treeOrder: { "folder:a": [t1, t2], "folder:b": [t1] },
    });
    expect(kept.treeOrder?.["folder:a"]).toEqual([t1, t2]);
    expect(kept.treeOrder?.["folder:b"]).toBeUndefined();
  });

  test("E7: a removal counts unlisted child folders, and not junk entries, against the limit", () => {
    const base = {
      ...emptySidebarState(),
      treeOrder: { root: [...threads(SIDEBAR_ORDER_LIMIT - 1), "folder:x"] },
    };
    const unlisted: SidebarState = {
      ...base,
      treeFolders: { x: node("x"), c1: node("c1", "x"), c2: node("c2", "x") },
    };
    const kept = applySidebarStatePatch(unlisted, edit({ treeFolders: { x: null } }));
    expect(Object.keys(kept.treeFolders ?? {}).sort()).toEqual(["c1", "c2", "x"]);
    const junk: SidebarState = {
      ...base,
      treeFolders: { x: node("x") },
      treeOrder: { ...base.treeOrder, "folder:x": ["junk:entry", t1] },
    };
    const taken = applySidebarStatePatch(junk, edit({ treeFolders: { x: null } }));
    expect(taken.treeFolders).toEqual({});
    expect(taken.treeOrder?.root).toHaveLength(SIDEBAR_ORDER_LIMIT);
  });

  test("E8: a child whose parent in the same batch had no room is not made at the top", () => {
    const full = applySidebarStatePatch(treeOf(node("full")), {
      treeOrder: { "folder:full": threads(SIDEBAR_ORDER_LIMIT) },
    });
    const created = applySidebarStatePatch(
      full,
      edit({ treeFolders: { p: node("p", "full"), c: node("c", "p") } }),
    );
    expect(Object.keys(created.treeFolders ?? {})).toEqual(["full"]);
    const setUp = applySidebarStatePatch(
      full,
      edit({
        createIfAbsent: {
          dev: { at: treeCreatedAt, treeFolders: { p: node("p", "full"), c: node("c", "p") } },
        },
      }),
    );
    expect(Object.keys(setUp.treeFolders ?? {})).toEqual(["full"]);
  });

  test("E9: moves in one patch run in folder id order, each against the tree the last left", () => {
    // "a" runs first: under "z" it would make a loop while "z" is still inside "a", so it is
    // refused; then "z" goes to the top. Sent as two patches, both would be taken.
    const state = treeOf(node("a"), node("z", "a"));
    const next = applySidebarStatePatch(
      state,
      edit({ treeFolderEdits: { z: { parentId: null }, a: { parentId: "z" } } }),
    );
    expect([next.treeFolders?.a?.parentId, next.treeFolders?.z?.parentId]).toEqual([null, null]);
    const apart = applyInOrder(
      state,
      edit({ treeFolderEdits: { z: { parentId: null } } }),
      edit({ treeFolderEdits: { a: { parentId: "z" } } }),
    );
    expect([apart.treeFolders?.a?.parentId, apart.treeFolders?.z?.parentId]).toEqual(["z", null]);
  });

  test("E10: the preview, like the Host, never takes a forward from a patch", () => {
    const next = applySidebarStatePatch(
      emptySidebarState(),
      edit({ treeFolders: { f1: node("f1") }, folderForward: { ghost: null } }),
    );
    expect(next.treeFolders?.f1).toEqual(node("f1"));
    expect(next.folderForward ?? {}).toEqual({});
  });

  test("E11: a set-up already applied by its id is not reported as one that would run", () => {
    const setup = edit({
      createIfAbsent: { srv: { at: treeCreatedAt, treeFolders: { p: node("p") } } },
    });
    const done = applySidebarStatePatch(emptySidebarState(), setup);
    const cleared = applySidebarStatePatch(done, { treeSetup: { srv: null } });
    expect(sidebarPatchRunsTreeSetup(cleared, setup)).toBe(false);
    expect(applySidebarStatePatch(cleared, setup)).toEqual(cleared);
  });
});

/*
 * Sequences, not cases. Each run starts empty and applies 1 to 30 patches
 * drawn from every structural kind and every ordinary tree edit. Each step has a 1 in 4 chance
 * of repeating an earlier patch exactly, and a 1 in 4 chance of being built from a stale copy
 * of the state. I1 to I10 are checked after every step; a failure names its seed.
 */
describe("any sequence of folder-tree patches keeps the invariants", () => {
  const FOLDER_IDS = ["f0", "f1", "f2", "f3", "f4", "f5", "f6", "f7"];
  const THREADS = ["t0", "t1", "t2", "t3", "t4", "t5", "t6", "t7"].map((id) => `thread:h:${id}`);
  const PLACE = { serverId: "s0", path: "/work/site" };
  const TODAY_KEYS = [
    "projectOrder",
    "pinnedWorkspaceOrder",
    "workspaceOrderByProject",
    "collapsedProjects",
    "collapsedWorkspaceGroups",
    "collapsedPinned",
    "groupMode",
    "hostFilters",
    "projectFilters",
    "labelFilters",
    "sidebarFolders",
    "itemFolder",
    "childOrder",
    "collapsedFolders",
  ] as const;

  /** A small seeded generator (mulberry32), so a failure can be replayed from its seed. */
  function seeded(seed: number): () => number {
    let value = seed >>> 0;
    return function next(): number {
      value = (value + 0x6d2b79f5) >>> 0;
      let mixed = value;
      mixed = Math.imul(mixed ^ (mixed >>> 15), mixed | 1);
      mixed ^= mixed + Math.imul(mixed ^ (mixed >>> 7), mixed | 61);
      return ((mixed ^ (mixed >>> 14)) >>> 0) / 4294967296;
    };
  }

  interface Draw {
    random: () => number;
    pick<T>(items: readonly T[]): T;
    chance(oneIn: number): boolean;
    some<T>(items: readonly T[], most: number): T[];
    editId(): string;
  }

  function drawFrom(random: () => number, seed: number): Draw {
    let ids = 0;
    function pick<T>(items: readonly T[]): T {
      return items[Math.floor(random() * items.length)]!;
    }
    return {
      random,
      pick,
      chance: (oneIn) => random() < 1 / oneIn,
      some(items, most) {
        const count = 1 + Math.floor(random() * most);
        return [...new Set(Array.from({ length: count }, () => pick(items)))];
      },
      editId() {
        ids += 1;
        return `s${seed}-e${ids}`;
      },
    };
  }

  const live = (state: SidebarState) => Object.keys(state.treeFolders ?? {});
  const lists = (state: SidebarState) => Object.entries(state.treeOrder ?? {});
  /** Any parent but the folder itself, which validation refuses before any rule runs. */
  const parentChoices = (state: SidebarState, id: string) =>
    [null, ...live(state), ...FOLDER_IDS].filter((parentId) => parentId !== id);

  /** Ordinary record edits: pins, folds, places and starting places. */
  function recordEdits(known: readonly string[], draw: Draw): SidebarStatePatch {
    const place = draw.chance(2) ? PLACE : null;
    return {
      treePinned: { [draw.pick(known)]: draw.chance(2) ? true : null },
      treeCollapsed: { [draw.pick(known)]: true },
      folderPlaces: { [draw.pick(known)]: place },
      startingPlaces: { [draw.pick(["s0", "s1"])]: { path: "/work" } },
    };
  }

  /** What a device holding `view` would send: one patch of one kind, or now and then a mixed one. */
  function buildPatch(view: SidebarState, draw: Draw): SidebarStatePatch {
    const folders = live(view);
    const known = folders.length > 0 ? folders : FOLDER_IDS;
    const forwards = Object.keys(view.folderForward ?? {});
    const hint = () => ({
      [draw.pick(["root", ...folders.map((id) => `folder:${id}`)])]: [] as string[],
    });
    const ordered = (ids: string[]) =>
      draw.chance(2)
        ? {
            treeOrder: {
              root: draw.some(
                [...ids, ...folders].map((id) => `folder:${id}`),
                4,
              ),
            },
          }
        : {};
    switch (
      draw.pick([
        "create",
        "remove",
        "restore",
        "move",
        "set-up",
        "rename",
        "pin",
        "arrange",
        "drop",
        "mixed",
      ] as const)
    ) {
      case "create": {
        const ids = draw.some(FOLDER_IDS, 2);
        const records = Object.fromEntries(
          ids.map((id) => [id, treeNode(id, draw.pick(parentChoices(view, id)))]),
        );
        return { editId: draw.editId(), treeFolders: records, ...ordered(ids) };
      }
      case "remove": {
        const ids = draw.some(known, 2);
        const guards = Object.fromEntries(
          ids.map((id) => {
            const children = Object.values(view.treeFolders ?? {}).filter(
              (record) => record.parentId === id,
            );
            const held = [
              ...children.map((child) => `folder:${child.id}`),
              ...(view.treeOrder?.[`folder:${id}`] ?? []),
            ];
            return [id, { entries: draw.chance(3) ? held.slice(1) : held }];
          }),
        );
        return {
          editId: draw.editId(),
          treeFolders: Object.fromEntries(ids.map((id) => [id, null])),
          ...(draw.chance(2) ? { removeExpecting: guards } : {}),
        };
      }
      case "restore": {
        const ids = draw.some(forwards.length > 0 ? forwards : FOLDER_IDS, 2);
        const first = ids[0]!;
        const carried = draw.chance(2)
          ? { treePinned: { [first]: draw.chance(2) }, folderPlaces: { [first]: PLACE } }
          : {};
        return {
          editId: draw.editId(),
          treeFolders: Object.fromEntries(
            ids.map((id) => [id, treeNode(id, draw.pick(parentChoices(view, id)))]),
          ),
          restoreFolders: ids,
          ...carried,
          ...ordered(ids),
        };
      }
      case "move": {
        const ids = draw.some(known, 2);
        const edits = Object.fromEntries(
          ids.map((id) => [id, { parentId: draw.pick(parentChoices(view, id)) }]),
        );
        return { editId: draw.editId(), treeFolderEdits: edits, ...ordered(ids) };
      }
      case "set-up": {
        const ids = draw.some(FOLDER_IDS, 3);
        const records = Object.fromEntries(
          ids.map((id) => [
            id,
            treeNode(
              id,
              draw.pick([null, ...ids, ...FOLDER_IDS].filter((parentId) => parentId !== id)),
            ),
          ]),
        );
        const plan = {
          root: draw.some(
            [...ids, ...folders].map((id) => `folder:${id}`),
            5,
          ),
        };
        return {
          editId: draw.editId(),
          createIfAbsent: {
            [draw.pick(["s0", "s1", "s2"])]: {
              at: treeCreatedAt,
              treeFolders: records,
              treeOrder: plan,
            },
          },
        };
      }
      case "rename":
        return {
          treeFolderEdits: { [draw.pick(known)]: { name: `n${Math.floor(draw.random() * 9)}` } },
        };
      case "pin":
        return recordEdits(known, draw);
      case "arrange": {
        const container = draw.pick(["root", ...known.map((id) => `folder:${id}`), "elsewhere"]);
        const entries = draw.some(
          [...THREADS, ...known.map((id) => `folder:${id}`), "workspace:w"],
          5,
        );
        return {
          treeOrder: {
            [container]: draw.chance(8) ? null : entries,
            ...(draw.chance(4) ? hint() : {}),
          },
        };
      }
      case "drop":
        return { dropEntries: draw.some([...THREADS, "folder:f0"], 2) };
      case "mixed":
        return draw.chance(2)
          ? {
              editId: draw.editId(),
              treeFolders: { [draw.pick(known)]: null },
              treePinned: { f0: true },
            }
          : { treeFolders: { [draw.pick(known)]: null } };
    }
  }

  function threadEntries(state: SidebarState): string[] {
    return lists(state).flatMap(([, entries]) =>
      entries.filter((entry) => entry.startsWith("thread:")),
    );
  }

  /** Where a removed parent's contents went, by the forwards of the state after. */
  function followed(state: SidebarState, id: string | null): string | null {
    let current = id;
    const seen = new Set<string>();
    while (current !== null && !state.treeFolders?.[current] && !seen.has(current)) {
      seen.add(current);
      current = state.folderForward?.[current] ?? null;
    }
    return current;
  }

  /** What a guarded folder held when it ran: removed children hand their contents up first. */
  function heldWhenRun(before: SidebarState, id: string, removed: ReadonlySet<string>): string[] {
    const children = Object.values(before.treeFolders ?? {}).filter(
      (record) => record.parentId === id,
    );
    const own = (before.treeOrder?.[`folder:${id}`] ?? []).filter((entry) =>
      entry.startsWith("thread:"),
    );
    return [
      ...own,
      ...children.flatMap((child) =>
        removed.has(child.id) ? heldWhenRun(before, child.id, removed) : [`folder:${child.id}`],
      ),
    ];
  }

  interface Step {
    before: SidebarState;
    patch: SidebarStatePatch;
    after: SidebarState;
  }

  function parentListOf(state: SidebarState, id: string): string {
    const parentId = state.treeFolders?.[id]?.parentId ?? null;
    return parentId === null ? "root" : `folder:${parentId}`;
  }

  function loopsBack(state: SidebarState, id: string): boolean {
    const seen = new Set([id]);
    let current = state.treeFolders?.[id]?.parentId ?? null;
    while (current !== null) {
      if (seen.has(current)) return true;
      seen.add(current);
      current = state.treeFolders?.[current]?.parentId ?? null;
    }
    return false;
  }

  function i1({ after }: Step): string[] {
    const folders = after.treeFolders ?? {};
    return Object.values(folders).flatMap((entry) => {
      const missing = entry.parentId !== null && !folders[entry.parentId];
      if (missing) return [`I1: the parent of ${entry.id} is not live`];
      return loopsBack(after, entry.id) ? [`I1: ${entry.id} is in a loop`] : [];
    });
  }

  function i2({ after }: Step): string[] {
    const folders = after.treeFolders ?? {};
    const found: string[] = [];
    const counts = new Map<string, number>();
    for (const [container, entries] of lists(after))
      for (const entry of entries.filter((listed) => listed.startsWith("folder:"))) {
        const id = entry.slice("folder:".length);
        if (!folders[id]) found.push(`I2: ${entry} names no live folder`);
        else if (parentListOf(after, id) !== container)
          found.push(`I2: ${entry} is in ${container}`);
        counts.set(id, (counts.get(id) ?? 0) + 1);
      }
    for (const id of Object.keys(folders))
      if (counts.get(id) !== 1) found.push(`I2: ${id} is listed ${counts.get(id) ?? 0} times`);
    return found;
  }

  function i3({ after }: Step): string[] {
    const listed = threadEntries(after);
    const twice = listed.length !== new Set(listed).size;
    const repeated = lists(after).some(([, entries]) => entries.length !== new Set(entries).size);
    return twice || repeated ? ["I3: an entry is listed twice"] : [];
  }

  function i4({ before, patch, after }: Step): string[] {
    const dropped = new Set(patch.dropEntries ?? []);
    const listed = new Set(threadEntries(after));
    return threadEntries(before)
      .filter((entry) => !dropped.has(entry) && !listed.has(entry))
      .map((entry) => `I4: ${entry} left saved order`);
  }

  function i5i6({ before, patch, after }: Step): string[] {
    const found: string[] = [];
    const folders = after.treeFolders ?? {};
    for (const [id, target] of Object.entries(after.folderForward ?? {})) {
      if (folders[id]) found.push(`I5: ${id} is live and forwarded`);
      if (target !== null && !folders[target])
        found.push(`I5: ${id} forwards to a folder not live`);
    }
    const removed = new Set(live(before).filter((id) => !folders[id]));
    for (const id of removed) {
      const expected = followed(after, before.treeFolders![id]!.parentId);
      if (after.folderForward?.[id] !== expected) found.push(`I5: ${id} forwards elsewhere`);
      const guard = patch.removeExpecting?.[id];
      const unnamed = guard
        ? heldWhenRun(before, id, removed).filter((entry) => !guard.entries.includes(entry))
        : [];
      if (unnamed.length > 0) found.push(`I6: ${id} was taken holding ${unnamed.join(", ")}`);
    }
    return found;
  }

  /** A folder's own list stays when nothing inside it was removed into it in the same step. */
  function ownListStays({ before, after }: Step, id: string): boolean {
    const children = Object.values(before.treeFolders ?? {}).filter(
      (record) => record.parentId === id,
    );
    if (children.some((child) => !after.treeFolders?.[child.id])) return true;
    const own = (state: SidebarState) => JSON.stringify(state.treeOrder?.[`folder:${id}`] ?? []);
    return own(after) === own(before);
  }

  function i8(step: Step): string[] {
    const { before, patch, after } = step;
    const folders = after.treeFolders ?? {};
    return Object.entries(patch.treeFolders ?? {}).flatMap(([id, record]) => {
      const refusedRemoval = record === null && Boolean(before.treeFolders?.[id] && folders[id]);
      const refusedRestore = record !== null && !folders[id];
      if (!refusedRemoval && !refusedRestore) return [];
      const same =
        after.treePinned?.[id] === before.treePinned?.[id] &&
        after.treeCollapsed?.[id] === before.treeCollapsed?.[id] &&
        after.folderForward?.[id] === before.folderForward?.[id] &&
        JSON.stringify(after.folderPlaces?.[id]) === JSON.stringify(before.folderPlaces?.[id]) &&
        ownListStays(step, id);
      return same ? [] : [`I8: a refused edit of ${id} left a trace`];
    });
  }

  function i9i10({ before, after }: Step): string[] {
    const found: string[] = [];
    const reread = SidebarStateSchema.safeParse(JSON.parse(JSON.stringify(after)));
    if (!reread.success || JSON.stringify(reread.data) !== JSON.stringify(after))
      found.push("I9: the state does not read back");
    for (const key of TODAY_KEYS)
      if (JSON.stringify(after[key]) !== JSON.stringify(before[key]))
        found.push(`I10: ${key} changed`);
    return found;
  }

  function violations(step: Step): string[] {
    return [i1, i2, i3, i4, i5i6, i8, i9i10].flatMap((check) => check(step));
  }

  function runSequence(seed: number): void {
    const draw = drawFrom(seeded(seed), seed);
    const history: SidebarState[] = [emptySidebarState()];
    const sent: SidebarStatePatch[] = [];
    const steps = 1 + Math.floor(draw.random() * 30);
    for (let step = 0; step < steps; step += 1) {
      const state = history.at(-1)!;
      const roll = draw.random();
      const patch =
        roll < 0.25 && sent.length > 0
          ? draw.pick(sent)
          : buildPatch(roll < 0.5 ? draw.pick(history) : state, draw);
      sent.push(patch);
      let next: SidebarState;
      try {
        next = applySidebarStatePatch(state, patch);
      } catch (error) {
        if (!(error instanceof SidebarStructuralPatchError)) throw error;
        history.push(state);
        continue;
      }
      const found = violations({ before: state, patch, after: next });
      const repeated = patch.editId !== undefined && state.appliedEdits?.includes(patch.editId);
      if (repeated && JSON.stringify(next) !== JSON.stringify(state))
        found.push("I7: a repeated editId changed the state");
      const again = applySidebarStatePatch(next, patch);
      if (JSON.stringify(again) !== JSON.stringify(next)) found.push("I7: applying twice differs");
      if (found.length > 0)
        throw new Error(`step ${step}, patch ${JSON.stringify(patch)}: ${found.join("; ")}`);
      history.push(next);
    }
  }

  test("I1 to I10 hold after every step of 2,000 seeded sequences", { timeout: 60_000 }, () => {
    for (let seed = 1; seed <= 2000; seed += 1) {
      try {
        runSequence(seed);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        throw new Error(`Sequence seed ${seed} failed: ${message}`, { cause: error });
      }
    }
  });
});
