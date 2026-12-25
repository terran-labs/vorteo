import { expect, it } from "vitest";
import { sidebarPageColumns, sidebarPageCountsFit } from "./sidebar-page-columns";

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
