import { expect, it } from "vitest";
import { sidebarPageColumns } from "./sidebar-page-columns";

const titles = ["Dashboard", "History", "Schedules", "Build queue", "All Factories"];

// Room kept for counts beside the titles once left every ordinary sidebar with a single column.
it("stands in two columns at an unfolded phone's sidebar width and in one where titles would cut", () => {
  const columns = (width: number) =>
    sidebarPageColumns({ width, inset: 2, fontSize: 15.5, titles });
  expect(columns(295)).toBe(2);
  expect(columns(180)).toBe(1);
});
