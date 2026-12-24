import { THREAD_FOLDER_ID_LABEL } from "@getpaseo/protocol/agent-labels";
import { expect, it } from "vitest";
import { NO_OPEN_THREAD, type OpenThread } from "@/components/sidebar/thread-outline-model";
import {
  buildFolderTree,
  finishedHelperFolds,
  flattenFolderTree,
  foldFinishedHelpers,
  folderViewThreadKey,
  hideFoldedThreadRows,
} from "@/folders-view/model/rows";
import { readTreeState, treeFolderIdForProject } from "@/folders-view/model/tree-wire";
import { sameFolderSidebarThread, type FolderSidebarThread } from "../state/folder-view-threads";
import { createUnchangedKeeper } from "../state/keep-unchanged";
import {
  createDrawnRowKeeper,
  drawFolderRows,
  frameAroundFolder,
  type OpenThreadInList,
} from "./drawn-rows";

/** The folders as every sidebar edit hands them over: all objects new. */
function folders() {
  return readTreeState({
    treeFolders: {
      kitchen: {
        id: "kitchen",
        name: "Kitchen",
        parentId: null,
        createdAt: "2026-12-01T00:00:00Z",
      },
    },
  });
}

const ENTERED = new Date(Date.UTC(2026, 11, 1));

/** A thread as every update of the host's agents hands it over: all objects new but its time. */
function thread(id: string, title = id): FolderSidebarThread {
  return {
    serverId: "host",
    id,
    title,
    labels: { [THREAD_FOLDER_ID_LABEL]: "kitchen" },
    spaceId: "oak",
    projectKey: "redwood",
    directoryKey: "redwood",
    worktree: false,
    starterId: null,
    archived: false,
    workspaceId: "oak",
    row: {
      agentId: id,
      title,
      state: "running",
      openQuestions: 0,
      enteredAt: ENTERED,
    },
  };
}

function under(starterId: string, of: FolderSidebarThread, state = of.row.state) {
  return { ...of, starterId, row: { ...of.row, state } };
}

/** The list from one update to the next, as the sidebar keeps it. */
function mountedList({
  state,
  projectFolders = new Map(),
}: {
  state?: ReturnType<typeof readTreeState>;
  projectFolders?: ReadonlyMap<string, string>;
} = {}) {
  const keepThreads = createUnchangedKeeper({
    keyOf: folderViewThreadKey,
    same: sameFolderSidebarThread,
  });
  const keepRows = createDrawnRowKeeper();
  return (
    update: FolderSidebarThread[],
    shown: OpenThread = NO_OPEN_THREAD,
    openedThreads: Record<string, true> = {},
  ) => {
    const open: OpenThreadInList = {
      selection: { serverId: "host", workspaceId: "oak" },
      thread: shown,
    };
    // Without folders of its own, every update hands over new objects, as a sidebar edit does.
    const tree = buildFolderTree({ tree: state ?? folders(), threads: keepThreads(update) });
    const finished = finishedHelperFolds(tree, ({ row }) => row.state === "done");
    const shownRows = hideFoldedThreadRows(
      flattenFolderTree(tree),
      (key) => openedThreads[key] !== true,
    );
    return keepRows(
      drawFolderRows({
        rows: foldFinishedHelpers(shownRows, finished, () => false),
        levelOffset: 0,
        marks: { folders: new Map(), threads: new Set() },
        rollups: new Map([
          ["kitchen", { state: "running", threadCount: update.length, wantsYou: false }],
        ]),
        summaries: new Map(),
        projectNames: new Map(),
        projectFolders,
        workspaceBySpaceKey: new Map(),
        open,
        folderMenuFacts: () => ({ hasPlace: false, project: undefined, space: undefined }),
        isPlacedByHand: () => false,
        starterTitleOf: () => null,
        openedThreads,
        focusedThread: null,
      }),
    );
  };
}

function changedRows(
  before: ReturnType<ReturnType<typeof mountedList>>,
  after: ReturnType<ReturnType<typeof mountedList>>,
): string[] {
  return after.filter((row) => !before.includes(row)).map((row) => row.key);
}

it("redraws only the row a thread update changes, and none for an update no row shows", () => {
  const list = mountedList();
  const first = list([thread("sink"), thread("tiles")]);
  expect(first.map((row) => row.key)).toEqual([
    "folder:kitchen",
    "thread:host:sink",
    "thread:host:tiles",
  ]);

  const worked = list([thread("sink"), thread("tiles")]);
  expect(worked).toBe(first);

  const renamed = list([thread("sink", "Sink and tap"), thread("tiles")]);
  expect(changedRows(worked, renamed)).toEqual(["thread:host:sink"]);
});

it("redraws only the threads left and entered when another one opens", () => {
  const list = mountedList();
  const threads = [thread("sink"), thread("tiles"), thread("paint")];
  const onSink = list(threads, { agentId: "sink", ancestorIds: new Set() });
  const onTiles = list(threads, { agentId: "tiles", ancestorIds: new Set() });
  expect(changedRows(onSink, onTiles)).toEqual(["thread:host:sink", "thread:host:tiles"]);
});

it("offers Focus on the row of a Project's folder only, not on a folder inside it", () => {
  const redwood = treeFolderIdForProject("redwood");
  const folder = (id: string, name: string, parentId: string | null) => ({
    [id]: { id, name, parentId, createdAt: "2026-12-01T00:00:00Z" },
  });
  const state = readTreeState({
    treeFolders: { ...folder(redwood, "Redwood", null), ...folder("kitchen", "Kitchen", redwood) },
  });
  const list = mountedList({ state, projectFolders: new Map([["redwood", redwood]]) });
  const offered = list([thread("sink")]).flatMap((row) =>
    row.kind === "folder" ? [[row.folder.name, row.isProject]] : [],
  );
  expect(offered).toEqual([
    ["Redwood", true],
    ["Kitchen", false],
  ]);
});

it("frames a folder with every row below it, and nothing after", () => {
  const folder = (id: string, createdAt: string) => ({
    [id]: { id, name: id, parentId: null, createdAt },
  });
  const state = readTreeState({
    treeFolders: {
      ...folder("kitchen", "2026-12-01T00:00:00Z"),
      ...folder("roof", "2026-12-02T00:00:00Z"),
    },
  });
  const rows = mountedList({ state })([thread("sink"), thread("tiles")]);
  expect(rows.map((row) => row.key)).toContain("folder:roof");
  expect([...frameAroundFolder(rows, "kitchen")]).toEqual([
    ["folder:kitchen", "first"],
    ["thread:host:sink", "middle"],
    ["thread:host:tiles", "last"],
  ]);
  expect([...frameAroundFolder(rows, "roof")]).toEqual([["folder:roof", "only"]]);
});

it("redraws a folded thread when one under it starts to wait for the owner, and no other", () => {
  const list = mountedList();
  const working = [thread("sink"), under("sink", thread("tap")), thread("tiles")];
  const before = list(working);
  const after = list([working[0], under("sink", thread("tap"), "needs_input"), working[2]]);
  // The folder's own mark comes from its roll-up, which this list holds still.
  expect(changedRows(before, after)).toEqual(["thread:host:sink"]);
  expect(after[1]).toMatchObject({ fold: "folded", state: "needs_input", count: 1, needYou: 1 });
});

it("keeps the line of finished threads while another thread works", () => {
  const list = mountedList();
  const opened = { "thread:host:sink": true } as const;
  const update = (title: string) => [
    thread("sink"),
    ...["tap", "pipe", "drain"].map((id) => under("sink", thread(id), "done")),
    thread("tiles", title),
  ];
  const before = list(update("Tiles"), NO_OPEN_THREAD, opened);
  expect(before.map((row) => row.kind)).toEqual(["folder", "thread", "finished", "thread"]);
  const after = list(update("Wall tiles"), NO_OPEN_THREAD, opened);
  expect(changedRows(before, after)).toEqual(["thread:host:tiles"]);
});
