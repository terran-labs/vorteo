import { expect, it } from "vitest";
import { sidebarListMode } from "./sidebar-list-mode";

const recent = { structure: "folders", groupMode: "project", viewMode: "recent" } as const;

it("lists by recency only where threads are filed in folders and Status is off", () => {
  expect(sidebarListMode(recent)).toBe("recent");
  expect(sidebarListMode({ ...recent, groupMode: "status" })).toBe("status");
  expect(sidebarListMode({ ...recent, structure: "today" })).toBe("project");
  expect(sidebarListMode({ ...recent, structure: "loading" })).toBe("project");
  expect(sidebarListMode({ ...recent, viewMode: "directory" })).toBe("project");
});
