import { describe, expect, it } from "vitest";
import { THREAD_FOLDER_ID_LABEL } from "@getpaseo/protocol/agent-labels";
import { startFromFolder } from "./start-from-folder";

const serverId = "demo";
const folderId = "kitchen";
const tree = {
  treeFolders: {
    house: { id: "house", name: "Oak St", parentId: null, createdAt: "" },
    kitchen: { id: "kitchen", name: "Oak St Kitchen", parentId: "house", createdAt: "" },
  },
  folderPlacesByServer: {},
  folderPlaces: {},
  folderForward: {},
  startingPlaces: {},
};
const input = {
  folderId,
  serverId,
  picked: null,
  supported: true,
  tree,
  directoryAvailable: () => true,
};
const startingPlaces = { [serverId]: { path: "/projects" } };

describe("startFromFolder", () => {
  it("V7 reports a preferred place on another daemon and uses the local starting place", () => {
    const remote = "demo-remote";
    const result = startFromFolder({
      ...input,
      tree: {
        ...tree,
        startingPlaces,
        folderPlacesByServer: {},
        folderPlaces: { kitchen: { serverId: remote, path: "/kitchen" } },
      },
    });
    expect(result.place).toEqual({
      source: "starting-place",
      folderId: null,
      place: { serverId, path: "/projects" },
      skipped: [{ folderId, serverId: remote }],
    });
  });

  it("V8 records an unavailable folder place and uses the next available place", () => {
    const result = startFromFolder({
      ...input,
      tree: {
        ...tree,
        folderPlacesByServer: {},
        folderPlaces: {
          kitchen: { serverId, path: "/kitchen" },
          house: { serverId, path: "/house" },
        },
        startingPlaces,
      },
      directoryAvailable: (id, path) => id === serverId && path === "/house",
    });
    expect(result.unavailable).toEqual([{ folderId, path: "/kitchen" }]);
    expect(result.place).toEqual({
      source: "folder-above",
      folderId: "house",
      place: { serverId, path: "/house" },
      skipped: [],
    });
  });

  it("V11 keeps the folder label when no place is set", () => {
    const result = startFromFolder(input);
    expect(result.place.source).toBe("none");
    expect(result.place.place).toBeNull();
    expect(result.labels).toEqual({ [THREAD_FOLDER_ID_LABEL]: folderId });
  });

  it("V12 sends reuse only when supported", () => {
    expect(startFromFolder({ ...input, supported: false }).reuseDirectoryRecord).toBe(false);
    expect(startFromFolder(input).reuseDirectoryRecord).toBe(true);
  });

  it("V13 files a top-level thread with an empty label, with or without a starting place", () => {
    const top = { ...input, folderId: null };
    const fromStartingPlace = startFromFolder({ ...top, tree: { ...tree, startingPlaces } });
    const fromNoPlace = startFromFolder(top);
    expect(fromStartingPlace.labels).toEqual({ [THREAD_FOLDER_ID_LABEL]: "" });
    expect(fromStartingPlace.place.source).toBe("starting-place");
    expect(fromNoPlace.labels).toEqual({ [THREAD_FOLDER_ID_LABEL]: "" });
    expect(fromNoPlace.place.source).toBe("none");
  });
});
