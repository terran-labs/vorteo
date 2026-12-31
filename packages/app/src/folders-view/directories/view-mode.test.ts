import { describe, expect, it } from "vitest";

import type { SidebarStatePatch } from "@getpaseo/protocol/sidebar-state";
import { readSidebarViewMode, setSidebarViewMode } from "./view-mode";

describe("readSidebarViewMode", () => {
  it.each(["directory", "recent"] as const)("reads the exact %s value as that view", (value) => {
    expect(readSidebarViewMode(value)).toBe(value);
  });

  it.each([undefined, "", "status", "Directory"])("reads %s as the folder view", (value) => {
    expect(readSidebarViewMode(value)).toBe("folders");
  });
});

describe("setSidebarViewMode", () => {
  it("writes nothing when the sidebar's Host does not file threads", () => {
    const committed: SidebarStatePatch[] = [];
    const commit = (patch: SidebarStatePatch) => committed.push(patch);

    expect(setSidebarViewMode("directory", { supported: () => false, commit })).toBe(false);
    expect(committed).toEqual([]);
    expect(setSidebarViewMode("directory", { supported: () => true, commit })).toBe(true);
    expect(committed).toEqual([{ sidebarViewMode: "directory" }]);
  });
});
