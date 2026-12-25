import { describe, expect, test } from "vitest";
import { THREAD_FOLDER_ID_LABEL } from "@getpaseo/protocol/agent-labels";
import { markDirectories } from "./directory-mark";
import { threadLocation } from "./location";
import { folderRailEntries } from "./rail";
import { foldedFolderAround, foldersAbove } from "./reveal";
import { byThreadNeed } from "../state/folder-status";
import { rollUpFolders } from "./rollup";
import {
  buildFolderTree,
  finishedHelperFolds,
  flattenFolderTree,
  foldFinishedHelpers,
  limitStartedThreads,
  folderViewThreadKey,
  hideFoldedThreadRows,
  threadsBelow,
  threadsWithHelpers,
  type FolderViewThread,
} from "./rows";
import {
  EMPTY_TREE_STATE,
  readTreeState,
  treeFolderEntry,
  treeFolderIdForProject,
  treeFolderIdForSpace,
  type TreeFolder,
  type TreeState,
} from "./tree-wire";

type State = "needs_input" | "running" | "done";
type TestThread = FolderViewThread & { state: State };

function thread(id: string, overrides: Partial<TestThread> = {}): TestThread {
  return {
    serverId: "host",
    id,
    title: id,
    labels: {},
    spaceId: null,
    projectKey: null,
    directoryKey: "kitchen",
    worktree: false,
    starterId: null,
    archived: false,
    state: "done",
    ...overrides,
  };
}

function filed(id: string, folderId: string, overrides: Partial<TestThread> = {}): TestThread {
  return thread(id, { labels: { [THREAD_FOLDER_ID_LABEL]: folderId }, ...overrides });
}

function folder(id: string, parentId: string | null = null): TreeFolder {
  return { id, name: id, parentId, createdAt: `2026-12-01T00:00:00.000Z` };
}

function treeOf(folders: TreeFolder[], rest: Partial<TreeState> = {}): TreeState {
  return {
    ...EMPTY_TREE_STATE,
    treeFolders: Object.fromEntries(folders.map((entry) => [entry.id, entry])),
    ...rest,
  };
}

const RULE = {
  stateOf: (entry: TestThread) => entry.state,
  rollUp: (states: Iterable<State>): State => {
    const all = new Set(states);
    if (all.has("needs_input")) return "needs_input";
    return all.has("running") ? "running" : "done";
  },
  wantsYou: (state: State) => state === "needs_input",
};

function key(id: string): string {
  return folderViewThreadKey({ serverId: "host", id });
}

function outline(tree: TreeState, threads: TestThread[]): string[] {
  return flattenFolderTree(buildFolderTree({ tree, threads })).map(
    (row) =>
      `${"  ".repeat(row.depth)}${row.kind === "folder" ? row.node.folder.id : row.node.thread.id}`,
  );
}

describe("the folder sidebar's rows", () => {
  test("600 threads on two daemons are each drawn once, filed by label, Space, Project or the top", () => {
    const servers = ["host", "dev"];
    const tree = treeOf([
      folder("labelled"),
      folder(treeFolderIdForProject("proj")),
      folder(treeFolderIdForSpace("dev", "space-1"), treeFolderIdForProject("proj")),
    ]);
    const threads = Array.from({ length: 600 }, (_, index) => {
      const serverId = servers[index % 2]!;
      const base = { serverId, spaceId: `space-${index % 3}`, projectKey: "proj" };
      if (index % 4 === 0) return filed(`t${index}`, "labelled", base);
      if (index % 4 === 1) return thread(`t${index}`, { serverId });
      return thread(`t${index}`, base);
    });
    const built = buildFolderTree({ tree, threads });
    const rows = flattenFolderTree(built);

    expect(rows.filter((row) => row.kind === "thread")).toHaveLength(600);
    expect(new Set(rows.map((row) => row.key)).size).toBe(rows.length);
    function count(folderId: string): number {
      return threadsBelow(built.folders.get(folderId)!).length;
    }
    expect(count("labelled")).toBe(150);
    // Space `space-1` has a folder only on `dev`; the same Space id on `host` is another Space.
    expect(count(treeFolderIdForSpace("dev", "space-1"))).toBe(
      threads.filter(
        (entry) =>
          entry.serverId === "dev" &&
          entry.spaceId === "space-1" &&
          !Object.hasOwn(entry.labels ?? {}, THREAD_FOLDER_ID_LABEL),
      ).length,
    );
    expect(count(treeFolderIdForProject("proj"))).toBe(300);
    expect(built.children.filter((child) => child.kind === "thread")).toHaveLength(150);
    // The same id on two daemons is two threads.
    expect(built.folderOfThread.has(folderViewThreadKey({ serverId: "dev", id: "t1" }))).toBe(true);
  });

  test("a label for a folder that is gone follows its forward, and an unknown one files by rule", () => {
    const tree = treeOf([folder("kept"), folder(treeFolderIdForSpace("host", "space"))], {
      folderForward: { tidied: "kept", "removed-at-top": null },
    });
    expect(
      outline(tree, [
        filed("forwarded", "tidied"),
        filed("to-top", "removed-at-top", { spaceId: "space" }),
        filed("never-heard-of", "nobody-knows", { spaceId: "space" }),
        thread("put-at-top", { labels: { [THREAD_FOLDER_ID_LABEL]: "" }, spaceId: "space" }),
      ]),
    ).toEqual([
      "to-top",
      "put-at-top",
      "kept",
      "  forwarded",
      treeFolderIdForSpace("host", "space"),
      "  never-heard-of",
    ]);
  });

  test("a Space with no folder shows its threads under the Project's folder, or at the top", () => {
    const tree = treeOf([folder(treeFolderIdForProject("proj"))]);
    expect(
      outline(tree, [
        thread("in-project", { spaceId: "new-space", projectKey: "proj" }),
        thread("no-project", { spaceId: "other-space", projectKey: "unknown" }),
      ]),
    ).toEqual(["no-project", treeFolderIdForProject("proj"), "  in-project"]);
  });

  test("a forward loop and a folder loop both end: the thread at the top, each folder drawn once", () => {
    const tree = treeOf([folder("a", "b"), folder("b", "a"), folder("c", "missing")], {
      folderForward: { x: "y", y: "x" },
    });
    expect(outline(tree, [filed("looped", "x"), filed("inside", "a")])).toEqual([
      "looped",
      "a",
      "  inside",
      "  b",
      "c",
    ]);
  });

  test("a folder whose threads are all archived stays, empty, with no state and a count of zero", () => {
    const tree = treeOf([folder("quiet"), folder("busy")]);
    const threads = [
      filed("gone-1", "quiet", { archived: true }),
      filed("gone-2", "quiet", { archived: true, state: "needs_input" }),
      filed("working", "busy", { state: "running" }),
      filed("asking", "busy", { state: "needs_input", starterId: "working" }),
    ];
    const built = buildFolderTree({ tree, threads });
    const rollups = rollUpFolders(built, RULE);
    expect(rollups.get("quiet")).toEqual({ state: null, threadCount: 0, wantsYou: false });
    // A subagent under its starter still counts, and its state reaches the folder.
    expect(rollups.get("busy")).toEqual({ state: "needs_input", threadCount: 2, wantsYou: true });
    expect(outline(tree, threads)).toEqual(["busy", "  working", "    asking", "quiet"]);
  });

  test("a thread sits under its starter wherever it is filed; one with no starter drawn keeps its row or, in its starter's own Space, is left out", () => {
    const tree = treeOf([folder("lead"), folder("theme")]);
    const coordinator = folderViewThreadKey({ serverId: "host", id: "coordinator" });
    const built = buildFolderTree({
      tree,
      threads: [
        filed("coordinator", "lead"),
        filed("same-folder", "lead", { starterId: "coordinator" }),
        filed("other-folder", "theme", { starterId: "coordinator" }),
        filed("orphan", "theme", { starterId: "archived-or-unknown" }),
        filed("stranded", "theme", { starterId: "archived-or-unknown", helperOnly: true }),
        filed("below-stranded", "theme", { starterId: "stranded", helperOnly: true }),
      ],
    });
    const rows = flattenFolderTree(built).filter((row) => row.kind === "thread");
    const byId = new Map(rows.map((row) => [row.node.thread.id, row]));
    expect(byId.get("same-folder")?.under).toBe(coordinator);
    expect(byId.get("other-folder")?.under).toBe(coordinator);
    // It shows, and counts, where its starter is filed.
    expect(byId.get("other-folder")?.node.folderId).toBe("lead");
    expect(byId.get("orphan")?.under).toBeNull();
    expect(byId.has("stranded")).toBe(false);
    expect(byId.has("below-stranded")).toBe(false);
  });

  test("a starter's finished threads fold into one line after the others, and open again", () => {
    const built = buildFolderTree({
      tree: treeOf([folder("lead")]),
      threads: [
        filed("coordinator", "lead"),
        filed("done-1", "lead", { starterId: "coordinator" }),
        filed("busy", "lead", { starterId: "coordinator", state: "running" }),
        filed("done-2", "lead", { starterId: "coordinator" }),
        filed("done-3", "lead", { starterId: "coordinator" }),
        filed("done-but-busy-below", "lead", { starterId: "coordinator" }),
        filed("deep", "lead", { starterId: "done-but-busy-below", state: "running" }),
      ],
    });
    const folds = finishedHelperFolds(built, (entry) => entry.state === "done");
    const rows = flattenFolderTree(built);
    const closed = foldFinishedHelpers(rows, folds, () => false);
    expect(closed.map((row) => (row.kind === "finished" ? "3 finished" : row.key))).toEqual([
      "folder:lead",
      key("coordinator"),
      key("busy"),
      key("done-but-busy-below"),
      key("deep"),
      "3 finished",
    ]);
    // The minimum is the caller's: grouped by need every done thread folds, however few.
    expect(finishedHelperFolds(built, (entry) => entry.state === "done", 4).size).toBe(0);
    expect(
      finishedHelperFolds(built, (entry) => entry.id === "done-1", 1).get(key("coordinator")),
    ).toEqual(new Set([key("done-1")]));
    const open = foldFinishedHelpers(rows, folds, () => true);
    expect(open.map((row) => row.key).slice(-3)).toEqual([
      key("done-1"),
      key("done-2"),
      key("done-3"),
    ]);
  });

  test("an open starter shows the newest few of each group, the rest behind a line, and only the owner's choice", () => {
    const built = buildFolderTree({
      tree: treeOf([folder("lead")]),
      threads: [
        filed("coordinator", "lead"),
        filed("asks", "lead", { starterId: "coordinator", state: "needs_input" }),
        filed("busy-1", "lead", { starterId: "coordinator", state: "running" }),
        filed("below", "lead", { starterId: "busy-1", state: "running" }),
        filed("busy-2", "lead", { starterId: "coordinator", state: "running" }),
        filed("busy-3", "lead", { starterId: "coordinator", state: "running" }),
        filed("run", "lead", { starterId: "coordinator", state: "running", isRun: true }),
      ],
    });
    const rows = flattenFolderTree(built);
    const shown = (filter: "all" | "needYou" | "working", all = false) =>
      limitStartedThreads(rows, {
        groupOf: (entry) => (entry.state === "needs_input" ? 0 : 2),
        needsYou: (entry) => entry.state === "needs_input",
        isWorking: (entry) => entry.state === "running",
        isAlwaysShown: (entry) => entry.isRun === true,
        limit: 2,
        filterMinimum: 4,
        filterOf: () => filter,
        showsAll: () => all,
      }).map((row) => (row.kind === "more" ? `more:${row.hidden}` : row.key));
    const choices = `filter:${key("coordinator")}`;
    // A thread kept back takes what is under it along; one shown keeps it.
    expect(shown("all")).toEqual([
      "folder:lead",
      key("coordinator"),
      choices,
      key("asks"),
      key("busy-1"),
      key("below"),
      key("busy-2"),
      "more:1",
      // A run of a graph that is going is never kept back.
      key("run"),
    ]);
    expect(shown("all", true).slice(-3)).toEqual([key("busy-3"), key("run"), "more:0"]);
    expect(shown("needYou")).toEqual(["folder:lead", key("coordinator"), choices, key("asks")]);
  });

  test("threads under a starter go by need: the owner's first, then stopped, working, waiting, done", () => {
    const at = (ms: number) => new Date(ms);
    const rows = [
      { id: "done-new", row: { state: "done", enteredAt: at(9) } },
      { id: "working", row: { state: "running", enteredAt: at(1) } },
      { id: "done-old", row: { state: "done", enteredAt: at(2) } },
      { id: "waiting", row: { state: "waiting", enteredAt: at(8) } },
      { id: "failed", row: { state: "failed", enteredAt: at(3) } },
      // Done itself, with a question waiting in a thread under it.
      { id: "question-below", ownerWait: 1, row: { state: "done", enteredAt: at(0) } },
    ] as const;
    expect([...rows].sort(byThreadNeed).map((row) => row.id)).toEqual([
      "question-below",
      "failed",
      "working",
      "waiting",
      "done-new",
      "done-old",
    ]);
  });

  test("one order for folders and threads: saved order, pinned first, an archived folder left out", () => {
    const tree = treeOf([folder("a"), folder("b"), folder("put-away")], {
      treeOrder: { root: ["folder:b", "thread:host:t1", "folder:a", "thread:host:t2"] },
      treePinned: { a: true },
      treeCollapsed: { b: true },
      treeArchived: { "put-away": { at: "2026-12-19T00:00:00.000Z", threads: [] } },
    });
    const threads = [thread("t1"), thread("t2"), thread("new"), filed("hidden", "b")];
    const pinnedThreads = new Set([folderViewThreadKey({ serverId: "host", id: "t2" })]);
    const rows = flattenFolderTree(buildFolderTree({ tree, threads, pinnedThreads }));
    expect(rows.map((row) => row.key)).toEqual([
      "folder:a",
      "thread:host:t2",
      "thread:host:new",
      "folder:b",
      "thread:host:t1",
    ]);
    // The thread-order setting sorts every thread nobody dragged; pins and folders stay.
    const sorted = flattenFolderTree(
      buildFolderTree({
        tree,
        threads: [thread("a-new"), ...threads],
        pinnedThreads,
        threadOrder: (left, right) => right.id.localeCompare(left.id),
      }),
    );
    expect(sorted.map((row) => row.key)).toEqual([
      "folder:a",
      "thread:host:t2",
      "folder:b",
      "thread:host:t1",
      "thread:host:new",
      "thread:host:a-new",
    ]);
  });

  test("a folder leads with its place's icon, a folder inside does not repeat it, and only the odd thread out carries one", () => {
    const tree = treeOf([folder("homes"), folder("kitchen-jobs", "homes"), folder("mixed")]);
    const built = buildFolderTree({
      tree,
      threads: [
        filed("cabinets", "kitchen-jobs"),
        filed("grout", "homes", { worktree: true }),
        filed("permit", "homes", { directoryKey: "city" }),
        filed("one", "mixed", { directoryKey: "city" }),
        filed("two", "mixed", { directoryKey: "kitchen" }),
        thread("loose"),
      ],
    });
    // The preferred place of `homes` decides; `mixed` has none, holds two places and shows no icon.
    const marks = markDirectories(built, (folderId) => (folderId === "homes" ? "kitchen" : null));
    expect([...marks.folders]).toEqual([["homes", "kitchen"]]);
    expect([...marks.threads].sort()).toEqual(
      [key("permit"), key("one"), key("two"), key("loose")].sort(),
    );
    // A preferred place decides even when no thread below works there.
    const chosen = markDirectories(built, (folderId) => (folderId === "mixed" ? "garden" : null));
    expect(chosen.folders.get("mixed")).toBe("garden");
    // Without a preferred place a folder of two places shows the plain folder icon.
    expect([...markDirectories(built).folders]).toEqual([["kitchen-jobs", "kitchen"]]);
    // The rail shows the top-level folders with the same icons.
    expect(folderRailEntries(built, marks).map((entry) => [entry.name, entry.placeKey])).toEqual([
      ["homes", "kitchen"],
      ["mixed", null],
    ]);
    // A thread's location and the folders to open for it come from the same filing rule.
    const collapsed = { ...tree, treeCollapsed: { homes: true, mixed: true } };
    const cabinets = filed("cabinets", "kitchen-jobs");
    expect(threadLocation(cabinets, tree).folderPath.map((entry) => entry.id)).toEqual([
      "homes",
      "kitchen-jobs",
    ]);
    const folded = buildFolderTree({ tree: collapsed, threads: [cabinets, thread("loose")] });
    expect(foldersAbove(folded, key("cabinets"))).toEqual(["homes", "kitchen-jobs"]);
    expect(foldedFolderAround(folded, key("cabinets"), null)).toBe("homes");
    // Focused on the folded folder its own row is gone and the thread shows.
    expect(foldedFolderAround(folded, key("cabinets"), "homes")).toBeNull();
    // With a file in front the Space's own folder is looked for instead of a thread.
    expect(foldedFolderAround(folded, treeFolderEntry("kitchen-jobs"), null)).toBe("homes");
    expect(foldersAbove(folded, key("loose"))).toEqual([]);
  });

  test("D2: a thread restored by hand from an archived folder is at the top for the header and the reveal too", () => {
    const tree = treeOf([folder("put-away"), folder("inner", "put-away"), folder("open")], {
      treeArchived: { "put-away": { at: "2026-12-19T00:00:00.000Z", threads: [] } },
      treeCollapsed: { "put-away": true, inner: true, open: true },
    });
    const restored = filed("restored", "put-away");
    const inInner = filed("in-inner", "inner");
    // The list draws the restored thread at the top, and `inner` at the top with its thread.
    expect(outline(tree, [restored, inInner])).toEqual(["restored", "inner", "open"]);
    // The header and the reveal say the same: no path through a folder that is not drawn.
    expect(threadLocation(restored, tree).folderPath).toEqual([]);
    const drawn = buildFolderTree({ tree, threads: [restored, inInner] });
    expect(foldersAbove(drawn, key("restored"))).toEqual([]);
    expect(threadLocation(inInner, tree).folderPath.map((entry) => entry.id)).toEqual(["inner"]);
    expect(foldersAbove(drawn, key("in-inner"))).toEqual(["inner"]);
  });

  test("M11: a cached folder stored under a key that is not its id is left out, and the rest is drawn", () => {
    const tree = readTreeState({
      treeFolders: { bad: folder("other"), good: folder("good"), child: folder("child", "other") },
    });
    expect(Object.keys(tree.treeFolders)).toEqual(["good", "child"]);
    expect(outline(tree, [filed("kept", "good"), filed("lost-folder", "other")])).toEqual([
      "lost-folder",
      "child",
      "good",
      "  kept",
    ]);
  });

  test("M10: a very deep chain of folders, or of subagents, is built, flattened, rolled up and marked", () => {
    const depth = 6000;
    const chain = Array.from({ length: depth }, (_, index) =>
      folder(`f${index}`, index === 0 ? null : `f${index - 1}`),
    );
    const helpers = Array.from({ length: depth }, (_, index) =>
      filed(`h${index}`, `f${depth - 1}`, {
        starterId: index === 0 ? null : `h${index - 1}`,
        state: index === depth - 1 ? "needs_input" : "done",
      }),
    );
    const built = buildFolderTree({ tree: treeOf(chain), threads: helpers });
    expect(flattenFolderTree(built)).toHaveLength(depth * 2);
    expect(threadsBelow(built)).toHaveLength(depth);
    expect(rollUpFolders(built, RULE).get("f0")).toEqual({
      state: "needs_input",
      threadCount: depth,
      wantsYou: true,
    });
    expect([...markDirectories(built).folders]).toEqual([["f0", "kitchen"]]);
  });

  test("N1, L3: a thread whose place is not known yet does not cost its folder the icon, and a pinned subagent comes first", () => {
    const tree = treeOf([folder("homes")]);
    const built = buildFolderTree({
      tree,
      threads: [
        filed("lead", "homes"),
        filed("loading", "homes", { directoryKey: null }),
        filed("plain-helper", "homes", { starterId: "lead" }),
        filed("pinned-helper", "homes", { starterId: "lead" }),
      ],
      pinnedThreads: new Set([key("pinned-helper")]),
    });
    expect([...markDirectories(built).folders]).toEqual([["homes", "kitchen"]]);
    expect(flattenFolderTree(built).map((row) => row.key)).toEqual([
      "folder:homes",
      key("lead"),
      key("pinned-helper"),
      key("plain-helper"),
      key("loading"),
    ]);
  });

  test("a folded thread hides every thread under it and nothing else", () => {
    const built = buildFolderTree({
      tree: treeOf([folder("lead")]),
      threads: [
        filed("coordinator", "lead"),
        filed("helper", "lead", { starterId: "coordinator" }),
        filed("deeper", "lead", { starterId: "helper" }),
        filed("neighbour", "lead"),
      ],
    });
    const shown = hideFoldedThreadRows(
      flattenFolderTree(built),
      (entry) => entry === key("coordinator"),
    ).map((row) => row.key);

    expect(shown).toContain(key("coordinator"));
    expect(shown).toContain(key("neighbour"));
    expect(shown).not.toContain(key("helper"));
    expect(shown).not.toContain(key("deeper"));
    expect([...threadsWithHelpers(built).keys()].toSorted()).toEqual(
      [key("coordinator"), key("helper")].toSorted(),
    );
  });
});
