import { describe, expect, test } from "vitest";
import { THREAD_FOLDER_ID_LABEL } from "@getpaseo/protocol/agent-labels";
import {
  DROP_HOST_OFFLINE,
  MOVE_FAILED,
  MOVE_HELPER_STAYS,
  DROP_HOST_KEEPS_NO_SPOTS,
  MOVE_INTO_ITSELF,
  MOVE_TARGET_GONE,
} from "@/folders-view/dialogs/words";
import {
  buildFolderTree,
  flattenFolderTree,
  folderTreeEntries,
  folderViewThreadKey,
  type FolderViewRow,
  type FolderViewThread,
} from "@/folders-view/model/rows";
import {
  EMPTY_TREE_STATE,
  treeFolderEntry,
  type TreeFolder,
  type TreeState,
} from "@/folders-view/model/tree-wire";
import type { SidebarDropPlacement } from "@/sidebar-drop/resolve";
import {
  applyFolderDrop,
  folderDropIndex,
  folderDropPlacement,
  planFolderDrop,
  type FolderDrop,
  type FolderDropPorts,
} from "./drop-rules";

function thread(
  id: string,
  folderId: string | null,
  starterId: string | null = null,
): FolderViewThread {
  return {
    serverId: "host",
    id,
    title: id,
    labels: folderId === null ? {} : { [THREAD_FOLDER_ID_LABEL]: folderId },
    spaceId: null,
    projectKey: null,
    directoryKey: null,
    worktree: false,
    starterId,
    archived: false,
  };
}

function folder(id: string, parentId: string | null = null): TreeFolder {
  return { id, name: id, parentId, createdAt: "2026-12-01T00:00:00.000Z" };
}

const KITCHEN = folder("kitchen");
const CABINETS = folder("cabinets", "kitchen");
const ROOF = folder("roof");

function treeOf(folders: TreeFolder[]): TreeState {
  return {
    ...EMPTY_TREE_STATE,
    treeFolders: Object.fromEntries(folders.map((entry) => [entry.id, entry])),
  };
}

/*
 *  kitchen
 *    cabinets
 *      quote      (thread)
 *    tile         (thread)
 *      measure    (its subagent, drawn under it)
 *  roof
 *  permit         (thread)
 */
const TREE = treeOf([KITCHEN, CABINETS, ROOF]);
const THREADS = [
  thread("quote", "cabinets"),
  thread("tile", "kitchen"),
  thread("measure", "kitchen", "tile"),
  thread("permit", null),
];
const BUILT = buildFolderTree({ tree: TREE, threads: THREADS });
const ROWS = flattenFolderTree(BUILT);

function row(key: string): FolderViewRow<FolderViewThread> {
  const found = ROWS.find((candidate) => candidate.key === key);
  if (!found) throw new Error(`no row ${key}`);
  return found;
}

const threadKey = (id: string) => folderViewThreadKey({ serverId: "host", id });
const folderKey = treeFolderEntry;

function between(container: string | null, beforeKey: string | null): SidebarDropPlacement {
  return {
    mode: "between",
    container,
    index: 0,
    depth: 0,
    beforeKey,
    afterKey: null,
    lineBeforeKey: beforeKey,
  };
}

function into(container: string): SidebarDropPlacement {
  return {
    mode: "into",
    container,
    index: 0,
    depth: 1,
    beforeKey: null,
    afterKey: null,
    lineBeforeKey: null,
  };
}

describe("what a drop in the folder sidebar does", () => {
  const cases: {
    name: string;
    dragged: string;
    placement: SidebarDropPlacement;
    parents?: ReadonlyMap<string, string | null>;
    topFolderId?: string;
    threadsStay?: boolean;
    expected: FolderDrop | null;
  }[] = [
    {
      name: "D1 a thread dropped on a folder is re-filed there by a label write and sorts there",
      dragged: threadKey("permit"),
      placement: into(folderKey("roof")),
      expected: {
        kind: "thread",
        moves: [
          {
            thread: { serverId: "host", threadId: "permit" },
            targetFolderId: "roof",
            position: { before: null },
            sorts: true,
          },
        ],
      },
    },
    {
      name: "D2 a thread dropped at the top is filed there before the row below; the thread under it follows by itself",
      dragged: threadKey("tile"),
      placement: between(null, folderKey("roof")),
      expected: {
        kind: "thread",
        moves: [
          {
            thread: { serverId: "host", threadId: "tile" },
            targetFolderId: null,
            position: { before: folderKey("roof") },
          },
        ],
      },
    },
    {
      name: "D3 a thread reordered inside its own folder is only arranged there",
      dragged: threadKey("tile"),
      placement: between(folderKey("kitchen"), null),
      expected: {
        kind: "thread",
        moves: [
          {
            thread: { serverId: "host", threadId: "tile" },
            targetFolderId: "kitchen",
            position: { before: null },
          },
        ],
      },
    },
    {
      name: "D3b sorted threads on a Host that stores no spots are not reordered, and the words say why",
      dragged: threadKey("tile"),
      placement: between(folderKey("kitchen"), null),
      threadsStay: false,
      expected: { kind: "refused", words: DROP_HOST_KEEPS_NO_SPOTS },
    },
    {
      name: "D4 a folder dropped on another folder moves there with everything inside",
      dragged: folderKey("cabinets"),
      placement: into(folderKey("roof")),
      expected: {
        kind: "folder",
        from: "kitchen",
        move: { folderId: "cabinets", targetFolderId: "roof", position: { before: null } },
      },
    },
    {
      name: "D5 a folder reordered inside its own parent is an arrangement, not refused as the same place",
      dragged: folderKey("roof"),
      placement: between(null, folderKey("kitchen")),
      expected: {
        kind: "folder",
        from: null,
        move: {
          folderId: "roof",
          targetFolderId: null,
          position: { before: folderKey("kitchen") },
        },
      },
    },
    {
      name: "D6 a drop into a folder that is gone by the time it lands is refused with its words",
      dragged: threadKey("permit"),
      placement: into(folderKey("roof")),
      parents: new Map([
        ["kitchen", null],
        ["cabinets", "kitchen"],
      ]),
      expected: { kind: "refused", words: MOVE_TARGET_GONE },
    },
    {
      name: "D7 a folder dropped into a folder that is now inside it is refused with its words",
      dragged: folderKey("kitchen"),
      placement: into(folderKey("roof")),
      parents: new Map<string, string | null>([
        ["kitchen", null],
        ["cabinets", "kitchen"],
        ["roof", "cabinets"],
      ]),
      expected: { kind: "refused", words: MOVE_INTO_ITSELF },
    },
    {
      name: "D8 a thread under its starter is not moved by a drag, which says how it leaves",
      dragged: threadKey("measure"),
      placement: into(folderKey("roof")),
      expected: { kind: "refused", words: MOVE_HELPER_STAYS },
    },
    {
      name: "D9 a drop into a container that is not a folder or the top is refused, never filed at the top",
      dragged: threadKey("permit"),
      placement: into(threadKey("tile")),
      expected: { kind: "refused", words: MOVE_TARGET_GONE },
    },
    {
      name: "D10 the last row dropped on its own folder sorts there, though it already is the last",
      dragged: threadKey("quote"),
      placement: into(folderKey("cabinets")),
      expected: {
        kind: "thread",
        moves: [
          {
            thread: { serverId: "host", threadId: "quote" },
            targetFolderId: "cabinets",
            position: { before: null },
            sorts: true,
          },
        ],
      },
    },
    {
      name: "D11 while a folder is focused, a drop at the list's top lands in that folder",
      dragged: threadKey("quote"),
      placement: between(null, folderKey("cabinets")),
      topFolderId: "kitchen",
      expected: {
        kind: "thread",
        moves: [
          {
            thread: { serverId: "host", threadId: "quote" },
            targetFolderId: "kitchen",
            position: { before: folderKey("cabinets") },
          },
        ],
      },
    },
  ];

  test.each(cases)(
    "$name",
    ({ dragged, placement, parents, expected, topFolderId, threadsStay }) => {
      expect(
        planFolderDrop({
          dragged: row(dragged),
          placement,
          parents: parents ?? BUILT.parents,
          entries: (folderId) => folderTreeEntries(BUILT, folderId),
          everyEntry: (folderId) => folderTreeEntries(BUILT, folderId),
          topFolderId: topFolderId ?? null,
          threadsStay: threadsStay ?? true,
        }),
      ).toEqual(expected);
    },
  );
});

describe("where the existing drop resolver lands a folder-sidebar row", () => {
  const index = folderDropIndex(ROWS);
  function land(activeKey: string, overKey: string, overFraction: number, at = index) {
    return folderDropPlacement({
      index: at,
      drop: {
        activeKey,
        overKey,
        overFraction,
        pointerX: 0,
        rowContentStartX: 0,
        previousDepth: null,
      },
    });
  }

  test("P1 the middle of a folder takes a thread into it", () => {
    expect(land(threadKey("permit"), folderKey("roof"), 0.5)).toMatchObject({
      mode: "into",
      container: folderKey("roof"),
    });
  });

  test("P2 the middle of a thread never takes anything into it", () => {
    expect(land(folderKey("roof"), threadKey("permit"), 0.5)).toMatchObject({ mode: "between" });
  });

  test("P3 a folder never lands inside itself", () => {
    expect(land(folderKey("kitchen"), threadKey("quote"), 0.5)).toBeNull();
  });

  test("P4 the top of the list is the top level, which a plan reads as no folder", () => {
    const placement = land(threadKey("tile"), folderKey("kitchen"), 0.1);
    expect(placement).not.toBeNull();
    expect(
      planFolderDrop({
        dragged: row(threadKey("tile")),
        placement: placement!,
        parents: BUILT.parents,
        entries: (folderId) => folderTreeEntries(BUILT, folderId),
        everyEntry: (folderId) => folderTreeEntries(BUILT, folderId),
        topFolderId: null,
        threadsStay: true,
      }),
    ).toMatchObject({
      kind: "thread",
      moves: [{ targetFolderId: null }],
    });
  });
  test("P6 a row dropped last under a project filter lands before the folders it hides", () => {
    const every = [folderKey("roof"), folderKey("kitchen"), folderKey("hidden"), folderKey("far")];
    const drawn = every.slice(0, 2);
    const plan = (dragged: string, beforeKey: string | null) =>
      planFolderDrop({
        dragged: row(folderKey(dragged)),
        placement: between(null, beforeKey),
        parents: BUILT.parents,
        entries: () => drawn,
        everyEntry: () => every,
        topFolderId: null,
        threadsStay: true,
      });
    expect(plan("roof", null)).toMatchObject({
      move: { position: { before: folderKey("hidden") } },
    });
    expect(plan("kitchen", null)).toBeNull();
  });
  test("P5 no drop line crosses the pinned rows' boundary, in either direction", () => {
    const pinnedTree = buildFolderTree({
      tree: { ...TREE, treePinned: { roof: true } },
      threads: THREADS,
    });
    const pinnedIndex = folderDropIndex(flattenFolderTree(pinnedTree));
    // roof is pinned, so it is drawn first at the top, before permit and kitchen.
    expect(land(threadKey("permit"), folderKey("roof"), 0.1, pinnedIndex)).toBeNull();
    expect(land(folderKey("roof"), threadKey("permit"), 0.9, pinnedIndex)).toBeNull();
  });
});

describe("carrying out a planned drop", () => {
  function ports(input: {
    moveThread?: () => Promise<void> | null;
    moveFolder?: boolean;
    paused?: boolean;
    online?: boolean;
    parentAfterAnswer?: string | null;
  }) {
    const calls: string[] = [];
    const port: FolderDropPorts = {
      actions: {
        moveThread(move) {
          calls.push(`thread ${move.thread.threadId} to ${move.targetFolderId}`);
          return input.moveThread ? input.moveThread() : Promise.resolve();
        },
        moveFolder(move) {
          calls.push(`folder ${move.folderId} to ${move.targetFolderId}`);
          return input.moveFolder ?? true;
        },
      },
      paused: () => input.paused ?? false,
      hostOnline: () => input.online ?? true,
      watchHostAnswer: () => ({ acknowledged: Promise.resolve(true), stop: () => {} }),
      parentOf: () => input.parentAfterAnswer ?? null,
    };
    return { port, calls };
  }
  const threadDrop: FolderDrop = {
    kind: "thread",
    moves: [{ thread: { serverId: "host", threadId: "permit" }, targetFolderId: "roof" }],
  };
  const folderDrop: FolderDrop = {
    kind: "folder",
    from: "kitchen",
    move: { folderId: "cabinets", targetFolderId: "roof" },
  };

  test("A1 a refused drop sends nothing and shows its words", async () => {
    const { port, calls } = ports({});
    await expect(applyFolderDrop({ kind: "refused", words: MOVE_TARGET_GONE }, port)).resolves.toBe(
      MOVE_TARGET_GONE,
    );
    expect(calls).toEqual([]);
  });

  test("A2 a move that goes through shows nothing", async () => {
    const { port, calls } = ports({});
    await expect(applyFolderDrop(threadDrop, port)).resolves.toBeNull();
    expect(calls).toEqual(["thread permit to roof"]);
  });

  test("A3 a label write the daemon refuses says the move could not be made", async () => {
    const { port } = ports({ moveThread: () => Promise.reject(new Error("refused")) });
    await expect(applyFolderDrop(threadDrop, port)).resolves.toBe(MOVE_FAILED);
  });

  test("A4 a folder move the model will not build says the move could not be made", async () => {
    const { port } = ports({ moveFolder: false });
    await expect(applyFolderDrop(folderDrop, port)).resolves.toBe(MOVE_FAILED);
  });

  test("A5 a drop during the folder set-up sends nothing and adds no error to the paused line", async () => {
    const { port, calls } = ports({ paused: true });
    await expect(applyFolderDrop(threadDrop, port)).resolves.toBeNull();
    expect(calls).toEqual([]);
  });

  test("A6 a drop while the sidebar's Host is offline says so at once and sends nothing", async () => {
    const { port, calls } = ports({ online: false });
    await expect(applyFolderDrop(threadDrop, port)).resolves.toBe(DROP_HOST_OFFLINE);
    expect(calls).toEqual([]);
  });

  test("A7 a folder move the Host refused says so once it has answered", async () => {
    const { port } = ports({ parentAfterAnswer: "kitchen" });
    await expect(applyFolderDrop(folderDrop, port)).resolves.toBe(MOVE_FAILED);
  });

  test("A8 a folder move the Host took shows nothing", async () => {
    const { port } = ports({ parentAfterAnswer: "roof" });
    await expect(applyFolderDrop(folderDrop, port)).resolves.toBeNull();
  });
});
