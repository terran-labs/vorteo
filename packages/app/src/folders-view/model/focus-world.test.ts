import { describe, expect, test } from "vitest";
import { THREAD_FOLDER_ID_LABEL } from "@getpaseo/protocol/agent-labels";
import {
  resolveSidebarFocus,
  sidebarFocusTrail,
  storedSidebarFocus,
  type SidebarFocusTarget,
} from "@/sidebar-focus/model";
import {
  collectFocusedSpaceKeys,
  collectFocusedThreadKeys,
  focusedFolderId,
  focusedFolderRows,
  folderFocusWorld,
  sidebarProjectFolders,
} from "./focus-world";
import { buildFolderTree, folderViewThreadKey, type FolderViewThread } from "./rows";
import {
  EMPTY_TREE_STATE,
  treeFolderIdForProject,
  treeFolderIdForSpace,
  type TreeFolder,
  type TreeState,
} from "./tree-wire";

const at = "2026-12-01T00:00:00.000Z";
const KITCHEN = "kitchen";
const REDWOOD = treeFolderIdForProject("redwood");
const OAK = treeFolderIdForSpace("host", "oak");
const LATER = "7c1d2e";
const PANTRY = "pantry";

function folder(id: string, name: string, parentId: string | null): TreeFolder {
  return { id, name, parentId, createdAt: at };
}

function treeOf(folders: TreeFolder[]): TreeState {
  return {
    ...EMPTY_TREE_STATE,
    treeFolders: Object.fromEntries(folders.map((entry) => [entry.id, entry])),
    treeCollapsed: { [OAK]: true },
  };
}

function thread(id: string, folderId: string): FolderViewThread {
  return {
    serverId: "host",
    id,
    title: id,
    labels: { [THREAD_FOLDER_ID_LABEL]: folderId },
    spaceId: null,
    projectKey: null,
    directoryKey: null,
    worktree: false,
    starterId: null,
    archived: false,
  };
}

/*
 *  kitchen            a folder the set-up copied, same id
 *    pantry           a folder later removed
 *  Redwood Homes      the Project's folder
 *    Oak St Kitchen   the Space's folder, folded
 *      Cabinets       a folder made later
 *        quote        (thread)
 */
const FOLDERS = [
  folder(KITCHEN, "Kitchen ideas", null),
  folder(PANTRY, "Pantry", KITCHEN),
  folder(REDWOOD, "Redwood Homes", null),
  folder(OAK, "Oak St Kitchen", REDWOOD),
  folder(LATER, "Cabinets", OAK),
];
const THREADS = [thread("quote", LATER)];
// The sidebar keys a Project either by its shared key or, as the compact rail does in the Demo,
// by its daemon and id; the second reaches the Project's folder through its Space's folder.
const RAIL_KEY = JSON.stringify(["host", "redwood-id"]);
const SIDEBAR = {
  projectKeys: ["redwood", RAIL_KEY],
  spaces: [{ projectViewKey: RAIL_KEY, serverId: "host", workspaceId: "oak" }],
};
const BEFORE = buildFolderTree({ tree: treeOf(FOLDERS), threads: THREADS });
const PROJECT_FOLDERS = sidebarProjectFolders(BEFORE, SIDEBAR);
const WORLD = folderFocusWorld(BEFORE, PROJECT_FOLDERS);
const AFTER_REMOVAL = buildFolderTree({
  tree: treeOf(FOLDERS.filter(({ id }) => id !== PANTRY)),
  threads: THREADS,
});
const LABELS = {
  allProjects: "Top level",
  factory: "Factory",
  pinned: "Pinned",
};

function trail(target: SidebarFocusTarget): string[] {
  return sidebarFocusTrail({ target, world: WORLD, labels: LABELS }).map(({ label }) => label);
}

describe("focusing a folder of the folder sidebar, through the existing Focus rules", () => {
  const cases: {
    name: string;
    target: SidebarFocusTarget | null;
    now?: typeof BEFORE;
    shows: SidebarFocusTarget | null;
    trail?: string[];
  }[] = [
    {
      name: "F1 a folder the set-up copied keeps its focus",
      target: { kind: "folder", folderId: KITCHEN },
      shows: { kind: "folder", folderId: KITCHEN },
      trail: ["Top level", "Kitchen ideas"],
    },
    {
      name: "F2 a Project's folder keeps its focus",
      target: { kind: "folder", folderId: REDWOOD },
      shows: { kind: "folder", folderId: REDWOOD },
      trail: ["Top level", "Redwood Homes"],
    },
    {
      name: "F3 a Space's folder keeps its focus, under its Project's folder",
      target: { kind: "folder", folderId: OAK },
      shows: { kind: "folder", folderId: OAK },
      trail: ["Top level", "Redwood Homes", "Oak St Kitchen"],
    },
    {
      name: "F4 a folder made later keeps its focus",
      target: { kind: "folder", folderId: LATER },
      shows: { kind: "folder", folderId: LATER },
      trail: ["Top level", "Redwood Homes", "Oak St Kitchen", "Cabinets"],
    },
    {
      name: "F5 a removed folder falls back to the folder it was in",
      target: { kind: "folder", folderId: PANTRY },
      now: AFTER_REMOVAL,
      shows: { kind: "folder", folderId: KITCHEN },
    },
    {
      name: "F6 with nothing focused, the whole list shows",
      target: null,
      shows: null,
    },
    {
      name: "F7 a Project focused from the compact rail shows its Project's folder, by either key",
      target: { kind: "project", projectKey: RAIL_KEY },
      shows: { kind: "project", projectKey: RAIL_KEY },
      trail: ["Top level", "Redwood Homes"],
    },
  ];

  test.each(cases)("$name", ({ target, now, shows, trail: expectedTrail }) => {
    const stored = target === null ? null : storedSidebarFocus(target, WORLD);
    const nowTree = now ?? BEFORE;
    const nowWorld = folderFocusWorld(nowTree, sidebarProjectFolders(nowTree, SIDEBAR));
    expect(resolveSidebarFocus(stored, nowWorld)).toEqual(shows);
    if (target !== null && expectedTrail) expect(trail(target)).toEqual(expectedTrail);
  });
});

describe("the rows a focused folder shows", () => {
  test("S1 only its subtree, its children at the top, open even when the folder is folded", () => {
    const rows = focusedFolderRows(
      BEFORE,
      focusedFolderId({ kind: "folder", folderId: OAK }, PROJECT_FOLDERS),
    );
    expect(rows?.map(({ key, depth }) => [key, depth])).toEqual([
      [`folder:${LATER}`, 0],
      ["thread:host:quote", 1],
    ]);
    expect(focusedFolderId({ kind: "project", projectKey: RAIL_KEY }, PROJECT_FOLDERS)).toBe(
      REDWOOD,
    );
    expect(focusedFolderId({ kind: "project", projectKey: "redwood" }, PROJECT_FOLDERS)).toBe(
      REDWOOD,
    );
    expect(focusedFolderRows(BEFORE, null)).toBeNull();
  });
});

test("collectFocusedThreadKeys keeps a shared Space's other threads out of the focused folder", () => {
  const tree = buildFolderTree({
    tree: treeOf([
      folder(KITCHEN, "Kitchen ideas", null),
      folder(REDWOOD, "Redwood Homes", null),
      folder(OAK, "Oak St Kitchen", REDWOOD),
    ]),
    threads: [
      { ...thread("quote", OAK), spaceId: "shared" },
      { ...thread("sketch", KITCHEN), spaceId: "shared" },
    ],
  });
  const keys = collectFocusedThreadKeys({
    target: { kind: "folder", folderId: REDWOOD },
    folder: tree.folders.get(REDWOOD) ?? null,
    thread: null,
  });
  expect([...(keys ?? [])]).toEqual([
    folderViewThreadKey({ serverId: thread("quote", OAK).serverId, id: "quote" }),
  ]);
  expect(collectFocusedThreadKeys({ target: null, folder: null, thread: null })).toBeNull();
});

describe("collectFocusedSpaceKeys", () => {
  const spaceKey = (serverId: string, workspaceId: string) => `${serverId}\0${workspaceId}`;

  test("includes nested folder threads and threadless Spaces in the focused subtree while excluding outside Spaces", () => {
    const tree = buildFolderTree({
      tree: treeOf([
        folder(KITCHEN, "Kitchen ideas", null),
        folder(REDWOOD, "Redwood Homes", null),
        folder(OAK, "Oak St Kitchen", REDWOOD),
        folder(LATER, "Cabinets", OAK),
      ]),
      threads: [
        { ...thread("quote", LATER), spaceId: "space-oak" },
        { ...thread("sketch", KITCHEN), spaceId: "space-kitchen" },
      ],
    });
    const spaceByFolder = new Map([
      [OAK, { serverId: "host", workspaceId: "space-oak-terminal-only" }],
      [LATER, { serverId: "host", workspaceId: "space-later-empty" }],
      [KITCHEN, { serverId: "host", workspaceId: "space-kitchen-outside" }],
    ]);
    const keys = collectFocusedSpaceKeys({
      target: { kind: "folder", folderId: OAK },
      folder: tree.folders.get(OAK) ?? null,
      thread: null,
      spaceByFolder,
      spaceKey,
    });
    expect(keys).not.toBeNull();
    // Focused folder's own threadless Space, nested folder's threadless Space, and nested thread's Space:
    expect(keys?.has(spaceKey("host", "space-oak-terminal-only"))).toBe(true);
    expect(keys?.has(spaceKey("host", "space-later-empty"))).toBe(true);
    expect(keys?.has(spaceKey("host", "space-oak"))).toBe(true);
    // Spaces outside the focused folder are excluded:
    expect(keys?.has(spaceKey("host", "space-kitchen-outside"))).toBe(false);
    expect(keys?.has(spaceKey("host", "space-kitchen"))).toBe(false);

    // Unfocused returns null so Active shows all Spaces:
    expect(
      collectFocusedSpaceKeys({
        target: null,
        folder: null,
        thread: null,
        spaceByFolder,
        spaceKey,
      }),
    ).toBeNull();
  });
});
