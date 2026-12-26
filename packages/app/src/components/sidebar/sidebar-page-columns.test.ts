import { expect, it } from "vitest";
import {
  sidebarPageColumns,
  sidebarPageCountsFit,
  sidebarQuestionsFitsCell,
} from "./sidebar-page-columns";

const titles = ["Dashboard", "History", "Schedules", "Build queue", "All Factories"];

// Room kept for counts beside the titles once left every ordinary sidebar with a single column.
it("stands in two columns at an unfolded phone's sidebar width and in one where titles would cut", () => {
  const columns = (width: number) =>
    sidebarPageColumns({ width, inset: 2, fontSize: 15.5, titles });
  expect(columns(295)).toBe(2);
  expect(columns(180)).toBe(1);
});

// Counts once stayed beside large text in a narrow sidebar and cut the titles.
it("drops the counts of a full row where larger text needs their room", () => {
  const fit = (fontSize: number) =>
    sidebarPageCountsFit({ width: 240, inset: 3, fontSize, titles });
  expect(fit(15)).toBe(true);
  expect(fit(20)).toBe(false);
});

// Collapsed Questions carries two full-height inline buttons (32px chevron + 32px expand-all);
// give it a full row whenever a cell would cut its title.
it("gives collapsed Questions a full row when a grid cell cannot hold its title and both buttons", () => {
  // Real floating sidebars use panelSpacingForWidth(width), which is 2px at desktop widths.
  const fits = (width: number, columns: 1 | 2 | 3, touch = false) =>
    sidebarQuestionsFitsCell({ width, inset: 2, fontSize: 15, columns, touch, title: "Questions" });
  expect(fits(280, 2)).toBe(false);
  expect(fits(320, 2)).toBe(false);
  expect(fits(342, 2)).toBe(true);
  expect(fits(400, 3)).toBe(false);
  expect(fits(520, 3)).toBe(true);
  expect(fits(360, 2, true)).toBe(false);
  expect(fits(390, 3, true)).toBe(false);
});
