import { expect, test } from "vitest";
import {
  applySidebarStatePatch,
  emptySidebarState,
  type SidebarState,
} from "@getpaseo/protocol/sidebar-state";
import { folderPlacesOf } from "./folder-places";
import { planProjectMigration, type MigratingProject } from "./project-migration";
import { readTreeState, treeFolderIdForProject } from "./tree-wire";

const AT = "2026-12-24T00:00:00.000Z";

function project(serverId: string, key: string, more: Partial<MigratingProject> = {}) {
  const base = { serverId, key, name: key, directory: `/${serverId}/${key}` };
  return { ...base, archivedAt: null, internal: false, ...more };
}

test("every project is accounted for, nothing the owner has is changed, and a second run is empty", () => {
  const id = treeFolderIdForProject;
  const folder = (key: string) => ({ id: id(key), name: "Mine", parentId: null, createdAt: AT });
  let state: SidebarState = applySidebarStatePatch(emptySidebarState(), {
    editId: "start",
    treeFolders: {
      [id("shared")]: folder("shared"),
      [id("moved")]: folder("moved"),
      [id("gone")]: folder("gone"),
    },
  });
  state = applySidebarStatePatch(state, {
    folderPlaces: {
      [id("shared")]: { serverId: "m5", path: "/m5/shared" },
      [id("moved")]: { serverId: "m5", path: "/chosen" },
    },
  });
  state = applySidebarStatePatch(state, { editId: "drop", treeFolders: { [id("gone")]: null } });

  const projects = [
    project("m5", "system", { internal: true }),
    project("m5", "shared"),
    project("m2", "shared"),
    project("m5", "moved"),
    project("m5", "gone"),
    project("m5", "fresh"),
    project("m2", "fresh"),
    project("m2", "fresh", { archivedAt: AT, directory: "/before" }),
    project("m2", "old", { archivedAt: AT }),
  ];
  const plan = (from: SidebarState, editId: string) =>
    planProjectMigration({ tree: readTreeState(from), projects, at: AT, editId });
  const first = plan(state, "one");
  expect(first.outcomes.map(({ outcome }) => outcome)).toEqual([
    "internal",
    "has-folder",
    "add-directory",
    "other-directory",
    "folder-removed",
    "new-folder",
    "new-folder",
    "archived-copy",
    "archived-folder",
  ]);

  const done = first.patches.reduce(applySidebarStatePatch, state);
  const paths = (key: string) =>
    folderPlacesOf(readTreeState(done), id(key))
      .map(({ path }) => path)
      .sort();
  expect(paths("shared")).toEqual(["/m2/shared", "/m5/shared"]);
  expect(paths("moved")).toEqual(["/chosen"]);
  expect(paths("fresh")).toEqual(["/m2/fresh", "/m5/fresh"]);
  expect(done.treeFolders?.[id("shared")]).toEqual(folder("shared"));
  expect(Object.keys(done.treeArchived ?? {})).toEqual([id("old")]);
  expect(done.treeFolders).not.toHaveProperty(id("gone"));
  expect(plan(done, "two").patches).toEqual([]);

  // Opened again here and on another machine, an archived project gets its folder back.
  projects.push(project("m2", "old"), project("m5", "old", { directory: "/m5/old/" }));
  const again = plan(done, "three");
  expect(again.outcomes.slice(-2).map(({ outcome }) => outcome)).toEqual([
    "reopened-folder",
    "reopened-folder",
  ]);
  const back = again.patches.reduce(applySidebarStatePatch, done);
  expect(back.treeArchived ?? {}).toEqual({});
  expect(folderPlacesOf(readTreeState(back), id("old"))).toHaveLength(2);
  expect(plan(back, "four").patches).toEqual([]);
});
