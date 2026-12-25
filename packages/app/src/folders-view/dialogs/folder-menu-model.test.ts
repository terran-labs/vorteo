import { describe, expect, it } from "vitest";
import { treeFolderIdForProject, treeFolderIdForSpace } from "@/folders-view/model/tree-wire";
import {
  folderMenuItems,
  guardFolderRemoval,
  placeOptions,
  spacesByFolderId,
  submitFolderRename,
} from "./folder-menu-model";

describe("folderMenuItems", () => {
  const listedSpaces = spacesByFolderId([{ serverId: "host", workspaceId: "oak-kitchen" }]);
  const made = "oak";
  const spaceFolder = treeFolderIdForSpace("host", "oak-kitchen");
  const goneSpaceFolder = treeFolderIdForSpace("host", "old-pantry");
  const projectFolder = treeFolderIdForProject("redwood");
  it.each([
    [
      made,
      false,
      false,
      false,
      false,
      ["new-folder", "rename", "move", "pin", "set-place", "remove"],
    ],
    [
      made,
      false,
      true,
      false,
      false,
      [
        "new-folder",
        "folder-settings",
        "rename",
        "move",
        "pin",
        "set-place",
        "clear-place",
        "remove",
      ],
    ],
    [
      made,
      true,
      false,
      false,
      false,
      ["new-folder", "rename", "move", "unpin", "set-place", "remove"],
    ],
    [
      made,
      true,
      true,
      false,
      false,
      [
        "new-folder",
        "folder-settings",
        "rename",
        "move",
        "unpin",
        "set-place",
        "clear-place",
        "remove",
      ],
    ],
    [
      made,
      false,
      false,
      true,
      false,
      ["new-folder", "focus", "rename", "move", "pin", "set-place", "remove"],
    ],
    [
      spaceFolder,
      false,
      false,
      true,
      false,
      ["new-folder", "focus", "rename", "move", "pin", "set-place", "own-actions", "remove"],
    ],
    [
      projectFolder,
      false,
      false,
      true,
      true,
      [
        "new-folder",
        "focus",
        "project-settings",
        "rename",
        "move",
        "pin",
        "set-place",
        "own-actions",
        "remove",
      ],
    ],
    [
      goneSpaceFolder,
      false,
      false,
      true,
      false,
      ["new-folder", "focus", "rename", "move", "pin", "set-place", "remove"],
    ],
  ])(
    "orders actions for %s when pinned=%s, hasPlace=%s, canFocus=%s and projectSettings=%s",
    (folderId, pinned, hasPlace, canFocus, projectSettings, expected) => {
      const ownActions = projectSettings || listedSpaces.has(folderId);
      expect(folderMenuItems({ pinned, hasPlace, canFocus, ownActions, projectSettings })).toEqual(
        expected,
      );
    },
  );

  it("includes context-aware expand/collapse only when the folder has children", () => {
    expect(
      folderMenuItems({
        pinned: false,
        hasPlace: false,
        canFocus: true,
        hasChildren: true,
        collapsed: true,
      }),
    ).toEqual(["new-folder", "expand", "focus", "rename", "move", "pin", "set-place", "remove"]);
    expect(
      folderMenuItems({
        pinned: false,
        hasPlace: false,
        canFocus: true,
        hasChildren: true,
        collapsed: false,
      }),
    ).toEqual(["new-folder", "collapse", "focus", "rename", "move", "pin", "set-place", "remove"]);
    expect(
      folderMenuItems({
        pinned: false,
        hasPlace: false,
        canFocus: true,
        hasChildren: false,
        collapsed: false,
      }),
    ).toEqual(["new-folder", "focus", "rename", "move", "pin", "set-place", "remove"]);
  });
});

describe("removing a folder from its menu", () => {
  it("M1 a second press while the confirmation is open asks nothing more and removes once", async () => {
    const answers: ((yes: boolean) => void)[] = [];
    const removed: string[] = [];
    const remove = guardFolderRemoval({
      confirm: () => new Promise<boolean>((resolve) => answers.push(resolve)),
      remove: () => {
        removed.push("oak");
        return true;
      },
      onFailed: () => removed.push("failed"),
    });
    const presses = [remove(), remove()];
    expect(answers).toHaveLength(1);
    for (const answer of answers) answer(true);
    await Promise.all(presses);
    expect(removed).toEqual(["oak"]);
    const later = remove();
    expect(answers).toHaveLength(2);
    answers[1]?.(false);
    await later;
    expect(removed).toEqual(["oak"]);
  });
});

const oak = { id: "oak", name: "Oak St Kitchen", parentId: null, createdAt: "" };

describe("renaming a folder", () => {
  it("N1 a name that only gains spaces closes without a write; a new name is written trimmed", () => {
    const writes: string[] = [];
    let saved = false;
    function renameFolder(_id: string, name: string) {
      writes.push(name);
      return saved;
    }
    expect(submitFolderRename({ folder: oak, typed: " Oak St Kitchen ", renameFolder })).toBe(
      "close",
    );
    expect(writes).toEqual([]);
    expect(submitFolderRename({ folder: oak, typed: " Oak St Pantry ", renameFolder })).toBe(
      "failed",
    );
    saved = true;
    expect(submitFolderRename({ folder: oak, typed: " Oak St Pantry ", renameFolder })).toBe(
      "close",
    );
    expect(writes).toEqual(["Oak St Pantry", "Oak St Pantry"]);
  });
});

describe("the preferred-place choices", () => {
  const listed = { serverId: "host", path: "/redwood/oak", label: "Oak St Kitchen" };

  it("N3 a stored place no longer listed is still offered, so the field shows it", () => {
    const stored = { serverId: "host", path: "/redwood/old-kitchen" };
    expect(placeOptions([listed], stored).map((option) => option.directory)).toEqual([
      { ...stored, label: "/redwood/old-kitchen" },
      listed,
    ]);
    expect(placeOptions([listed], { serverId: "host", path: "/redwood/oak" })).toHaveLength(1);
  });
});
