import { expect, it } from "vitest";
import { startFromFolder } from "@/folders-view/dialogs/start-from-folder";
import { folderStartLines } from "./folder-start-line-text";
import type { FolderStart } from "./use-folder-start";

const tree = {
  treeFolders: {
    redwood: { id: "redwood", name: "Redwood Homes", parentId: null, createdAt: "" },
    permits: { id: "permits", name: "Permits", parentId: "redwood", createdAt: "" },
  },
  folderPlacesByServer: {},
  folderPlaces: {
    permits: { serverId: "demo", path: "/projects/gone" },
    redwood: { serverId: "demo", path: "/projects/gone" },
  },
  folderForward: {},
  startingPlaces: { demo: { path: "/projects/redwood-homes" } },
};
const folderStart: FolderStart = {
  folderId: "permits",
  removed: false,
  start: startFromFolder({
    folderId: "permits",
    serverId: "demo",
    picked: null,
    supported: true,
    tree,
    directoryAvailable: (_serverId, path) => path !== "/projects/gone",
  }),
  folderName: (id) => tree.treeFolders[id as keyof typeof tree.treeFolders]?.name ?? id,
};

it("names a place passed over twice once, each line with its own key", () => {
  const lines = folderStartLines({ folderStart, createsWorktree: false, folderModeLost: false });
  expect(lines.map((line) => line.text)).toEqual([
    "Starts in /projects/redwood-homes, this daemon's starting place.",
    "/projects/gone is not available, so it was passed over.",
  ]);
  expect(new Set(lines.map((line) => line.key)).size).toBe(lines.length);
});

it("claims no folder place for a new worktree, which starts from the chosen project", () => {
  const lines = folderStartLines({ folderStart, createsWorktree: true, folderModeLost: false });
  expect(lines.map((line) => line.key)).toEqual(["worktree"]);
});

it("says only that the thread cannot be filed once folder mode is lost", () => {
  const lines = folderStartLines({
    folderStart: null,
    createsWorktree: false,
    folderModeLost: true,
  });
  expect(lines.map((line) => line.key)).toEqual(["lost"]);
});
