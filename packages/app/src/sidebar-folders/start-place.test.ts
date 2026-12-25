import { describe, expect, test } from "vitest";
import type { SidebarFolder } from "@getpaseo/protocol/sidebar-state";
import { resolveStartPlace, type StartPlaceInput, type StartPlaceResult } from "./start-place";

function folder(id: string, parentId: string | null): SidebarFolder {
  return { id, name: id, parentId, scope: { kind: "root" }, createdAt: "2026-12-19T00:00:00Z" };
}

function folders(...entries: SidebarFolder[]): Record<string, SidebarFolder> {
  return Object.fromEntries(entries.map((entry) => [entry.id, entry]));
}

const HERE = "daemon-here";
const ELSEWHERE = "daemon-elsewhere";
const TREE = folders(folder("house", null), folder("kitchen", "house"));

const BASE: StartPlaceInput = {
  supported: true,
  picked: null,
  folderId: null,
  folders: TREE,
  folderPlaces: undefined,
  folderForward: undefined,
  startingPlaces: undefined,
  serverId: HERE,
};

const NONE: StartPlaceResult = { place: null, source: "none", folderId: null, skipped: [] };

function starting(path: string): StartPlaceResult {
  return { place: { serverId: HERE, path }, source: "starting-place", folderId: null, skipped: [] };
}

// Rows of the starting-place case table, in its order.
const CASES: { row: string; input: Partial<StartPlaceInput>; expected: StartPlaceResult }[] = [
  {
    row: "S1 feature off, nothing picked",
    input: {
      supported: false,
      folderId: "kitchen",
      folderPlaces: { kitchen: { serverId: HERE, path: "/kitchen" } },
      startingPlaces: { [HERE]: { path: "/start" } },
    },
    expected: NONE,
  },
  {
    row: "S2 feature off, a path picked",
    input: { supported: false, picked: { serverId: HERE, path: "/picked" } },
    expected: {
      place: { serverId: HERE, path: "/picked" },
      source: "picked",
      folderId: null,
      skipped: [],
    },
  },
  {
    row: "S3 feature off, the folder has a place and the daemon a starting place",
    input: {
      supported: false,
      folderId: "house",
      folderPlaces: { house: { serverId: HERE, path: "/house" } },
      startingPlaces: { [HERE]: { path: "/start" } },
    },
    expected: NONE,
  },
  {
    row: "S4 a picked path beats the folder's place",
    input: {
      picked: { serverId: HERE, path: "/picked" },
      folderId: "kitchen",
      folderPlaces: { kitchen: { serverId: HERE, path: "/kitchen" } },
    },
    expected: {
      place: { serverId: HERE, path: "/picked" },
      source: "picked",
      folderId: null,
      skipped: [],
    },
  },
  {
    row: "S5 the folder's own place",
    input: {
      folderId: "kitchen",
      folderPlaces: { kitchen: { serverId: HERE, path: "/kitchen" } },
      startingPlaces: { [HERE]: { path: "/start" } },
    },
    expected: {
      place: { serverId: HERE, path: "/kitchen" },
      source: "folder",
      folderId: "kitchen",
      skipped: [],
    },
  },
  {
    row: "S6 the parent's place when the folder has none",
    input: { folderId: "kitchen", folderPlaces: { house: { serverId: HERE, path: "/house" } } },
    expected: {
      place: { serverId: HERE, path: "/house" },
      source: "folder-above",
      folderId: "house",
      skipped: [],
    },
  },
  {
    row: "S7 the nearest folder wins",
    input: {
      folderId: "kitchen",
      folderPlaces: {
        house: { serverId: HERE, path: "/house" },
        kitchen: { serverId: HERE, path: "/kitchen" },
      },
    },
    expected: {
      place: { serverId: HERE, path: "/kitchen" },
      source: "folder",
      folderId: "kitchen",
      skipped: [],
    },
  },
  {
    row: "S8 a place on another daemon is passed over for the parent's",
    input: {
      folderId: "kitchen",
      folderPlaces: {
        house: { serverId: HERE, path: "/house" },
        kitchen: { serverId: ELSEWHERE, path: "/kitchen" },
      },
    },
    expected: {
      place: { serverId: HERE, path: "/house" },
      source: "folder-above",
      folderId: "house",
      skipped: [{ folderId: "kitchen", serverId: ELSEWHERE }],
    },
  },
  {
    row: "S9 every folder place is on another daemon",
    input: {
      folderId: "kitchen",
      folderPlaces: {
        house: { serverId: ELSEWHERE, path: "/house" },
        kitchen: { serverId: ELSEWHERE, path: "/kitchen" },
      },
      startingPlaces: { [HERE]: { path: "/start" } },
    },
    expected: {
      ...starting("/start"),
      skipped: [
        { folderId: "kitchen", serverId: ELSEWHERE },
        { folderId: "house", serverId: ELSEWHERE },
      ],
    },
  },
  { row: "S10 nothing stored", input: { folderId: "kitchen" }, expected: NONE },
  {
    row: "S11 a starting place only for another daemon",
    input: { startingPlaces: { [ELSEWHERE]: { path: "/start" } } },
    expected: NONE,
  },
  {
    row: "S12 no folder, the daemon's starting place",
    input: { startingPlaces: { [HERE]: { path: "/start" } } },
    expected: starting("/start"),
  },
  {
    row: "S13 a removed folder forwards to one with a place",
    input: {
      folderId: "pantry",
      folderForward: { pantry: "larder", larder: "kitchen" },
      folderPlaces: { kitchen: { serverId: HERE, path: "/kitchen" } },
    },
    expected: {
      place: { serverId: HERE, path: "/kitchen" },
      source: "folder-above",
      folderId: "kitchen",
      skipped: [],
    },
  },
  {
    row: "S14 a forward loop ends at the starting place",
    input: {
      folderId: "pantry",
      folderForward: { pantry: "larder", larder: "pantry" },
      startingPlaces: { [HERE]: { path: "/start" } },
    },
    expected: starting("/start"),
  },
  {
    row: "S15 a parent loop ends at the starting place",
    input: {
      folderId: "a",
      folders: folders(folder("a", "b"), folder("b", "a")),
      startingPlaces: { [HERE]: { path: "/start" } },
    },
    expected: starting("/start"),
  },
  {
    row: "S16 an unknown folder with no forward",
    input: { folderId: "gone", startingPlaces: { [HERE]: { path: "/start" } } },
    expected: starting("/start"),
  },
  {
    row: "S17 a place left behind by a folder that no longer exists",
    input: { folderId: "gone", folderPlaces: { gone: { serverId: HERE, path: "/gone" } } },
    expected: NONE,
  },
  {
    row: "S18 no daemon yet",
    input: {
      serverId: "",
      picked: { serverId: "", path: "/picked" },
      startingPlaces: { "": { path: "/start" } },
    },
    expected: NONE,
  },
  {
    row: "S19 a blank picked path",
    input: {
      picked: { serverId: HERE, path: "   " },
      startingPlaces: { [HERE]: { path: "/start" } },
    },
    expected: starting("/start"),
  },
  {
    row: "S21 a path picked for another daemon is not carried over",
    input: {
      picked: { serverId: ELSEWHERE, path: "/picked" },
      startingPlaces: { [HERE]: { path: "/start" } },
    },
    expected: starting("/start"),
  },
  {
    row: "a folder's directory on this machine is used when its first one is elsewhere",
    input: {
      folderId: "kitchen",
      folderPlaces: { kitchen: { serverId: ELSEWHERE, path: "/there" } },
      folderPlacesByServer: { kitchen: { [HERE]: { path: "/here" } } },
    },
    expected: {
      place: { serverId: HERE, path: "/here" },
      source: "folder",
      folderId: "kitchen",
      skipped: [],
    },
  },
  {
    row: "S22 a stored place with a blank path is passed by",
    input: {
      folderId: "kitchen",
      folderPlaces: {
        house: { serverId: HERE, path: "/house" },
        kitchen: { serverId: HERE, path: "  " },
      },
    },
    expected: {
      place: { serverId: HERE, path: "/house" },
      source: "folder-above",
      folderId: "house",
      skipped: [],
    },
  },
  {
    row: "S22 a stored place whose path holds a NUL is passed by",
    input: {
      folderId: "house",
      folderPlaces: { house: { serverId: HERE, path: "/ho\0use" } },
      startingPlaces: { [HERE]: { path: "/start" } },
    },
    expected: starting("/start"),
  },
  {
    row: "S23 a daemon id of spaces only is no daemon",
    input: { serverId: "  ", startingPlaces: { "  ": { path: "/start" } } },
    expected: NONE,
  },
  {
    row: "S20 a folder id that is a built-in object key",
    input: { folderId: "constructor", startingPlaces: { [HERE]: { path: "/start" } } },
    expected: starting("/start"),
  },
];

describe("where a new thread starts", () => {
  test.each(CASES)("$row", ({ input, expected }) => {
    expect(resolveStartPlace({ ...BASE, ...input })).toEqual(expected);
  });
});
