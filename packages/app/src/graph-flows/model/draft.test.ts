import { describe, expect, it } from "vitest";
import {
  addItem,
  commit,
  duplicateItem,
  itemAt,
  listAt,
  moveItem,
  placeOf,
  removeItem,
  renameItem,
  startHistory,
  undo,
  unwrapItem,
  wrapItem,
  type FlowEdit,
  type FlowPath,
} from "./draft";
import { graphSchema, type GraphItem, type SavedGraph } from "./engine";
import { formatProblems } from "./problems";
import { FACTORY_ONE_ISSUE, STARTER_FLOWS } from "./starters";

const words = { step: "New step", path: "outcome", side: "Side" };
const build: FlowPath = ["items", 1, "items", 0];

function sketch(items: readonly GraphItem[]): string {
  return items
    .map((item) => {
      switch (item.kind) {
        case "step":
        case "end":
          return item.name;
        case "choose":
          return `choose(${item.paths.map((path) => `${path.outcome}: ${sketch(path.items)}`).join(" | ")})`;
        case "together":
          return `together(${item.sides.map((side) => sketch(side.items)).join(" | ")})`;
        default:
          return `${item.kind}(${sketch(item.items)})`;
      }
    })
    .join(", ");
}

describe("flow draft", () => {
  it("starts from flows the daemon's format accepts", () => {
    for (const flow of STARTER_FLOWS) expect(graphSchema.parse(flow)).toEqual(flow);
  });

  it.each<[string, (graph: SavedGraph) => FlowEdit, string, string | null]>([
    [
      "adds a step",
      (g) => addItem(g, ["items"], 1, "step", words),
      "Plan, New step, repeat(Build, Checks, Review, Accept), Merge",
      "1",
    ],
    [
      "gives a Choose the outcomes above it",
      (g) => addItem(g, ["items"], 2, "choose", words),
      "Plan, repeat(Build, Checks, Review, Accept), choose(accepted: ), Merge",
      "2",
    ],
    ["removes", (g) => removeItem(g, build), "Plan, repeat(Checks, Review, Accept), Merge", "1.0"],
    [
      "copies a shape under new names",
      (g) => duplicateItem(g, ["items", 1]),
      "Plan, repeat(Build, Checks, Review, Accept), repeat(Build 2, Checks 2, Review 2, Accept 2), Merge",
      "2",
    ],
    [
      "moves down past a neighbour",
      (g) => moveItem(g, build, "down"),
      "Plan, repeat(Checks, Build, Review, Accept), Merge",
      "1.1",
    ],
    [
      "moves out below the shape",
      (g) => moveItem(g, build, "out"),
      "Plan, repeat(Checks, Review, Accept), Build, Merge",
      "2",
    ],
    [
      "moves into the shape above",
      (g) => moveItem(g, ["items", 2], "in"),
      "Plan, repeat(Build, Checks, Review, Accept, Merge)",
      "1.4",
    ],
    [
      "moves into the shape below",
      (g) => moveItem(g, ["items", 0], "in"),
      "repeat(Plan, Build, Checks, Review, Accept), Merge",
      "0.0",
    ],
    [
      "wraps",
      (g) => wrapItem(g, build, "together", words),
      "Plan, repeat(together(Build | ), Checks, Review, Accept), Merge",
      "1.0",
    ],
    [
      "unwraps",
      (g) => unwrapItem(g, ["items", 1]),
      "Plan, Build, Checks, Review, Accept, Merge",
      "1",
    ],
  ])("%s", (_name, edit, after, place) => {
    const { graph, path } = edit(FACTORY_ONE_ISSUE);
    expect(sketch(graph.items)).toBe(after);
    expect(path && placeOf(path)).toBe(place);
  });

  it("moves from one side to the next", () => {
    const wrapped = wrapItem(FACTORY_ONE_ISSUE, build, "together", words).graph;
    const side: FlowPath = [...build, "sides", 0, "items", 0];
    const { graph, path } = moveItem(wrapped, side, "down");
    expect(path && placeOf(path)).toBe("1.0.s:1.0");
    expect(listAt(graph, [...build, "sides", 0, "items"])).toEqual([]);
  });

  it("keeps a reference to a renamed step, and undoes typing in one go", () => {
    let history = startHistory(FACTORY_ONE_ISSUE);
    for (const name of ["Buil", "", "Make"]) {
      history = commit(history, renameItem(history.graph, build, name), "name");
    }
    expect(itemAt(history.graph, build)).toMatchObject({ name: "Make" });
    expect(itemAt(history.graph, ["items", 1, "items", 2])).toMatchObject({
      doer: { otherAccountThan: "Make" },
    });
    expect(undo(history).graph).toBe(FACTORY_ONE_ISSUE);
  });

  it("says which item has an unfinished field", () => {
    const graph = renameItem(FACTORY_ONE_ISSUE, build, "");
    expect(formatProblems(graph)).toContainEqual({ place: "1.0", field: "name" });
  });
});
