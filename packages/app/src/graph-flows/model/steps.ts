import { ROOT_LIST, innerLists, listAt, placeOf, visitItems, type FlowPath } from "./draft";
import type { GraphItem, GraphStep, SavedGraph } from "./engine";

export interface FlowStep {
  /** Its place in the run record's notation, such as `1.0`. */
  place: string;
  name: string;
  step: GraphStep;
}

/** Every step of a flow, in reading order. */
export function flowSteps(graph: SavedGraph): FlowStep[] {
  const steps: FlowStep[] = [];
  visitItems(graph, (item, path) => {
    if (item.kind === "step") steps.push({ place: placeOf(path), name: item.name, step: item });
  });
  return steps;
}

/** What the engine cannot do on a Host yet. Keep in step with `doerNameOf` in `ports/router.ts`. */
export function cannotRunYet({ doer }: GraphStep): boolean {
  if (doer.by === "agent-profile") return doer.oneAtATime;
  if (doer.by === "command") return doer.command.kind !== "check";
  return doer.by !== "you";
}

export type OutlineRow =
  | { kind: "item"; place: string; path: FlowPath; depth: number; item: GraphItem }
  /** The heading of one path of a Choose or one side of a Together. */
  | {
      kind: "branch";
      place: string;
      path: FlowPath;
      depth: number;
      branch: "path" | "side";
      name: string;
    }
  /** Where the next item of a list goes. */
  | { kind: "add"; place: string; list: FlowPath; index: number; depth: number };

/** The flow as the lines of an outline, each shape's items indented beneath it. */
export function outlineRows(graph: SavedGraph): OutlineRow[] {
  const rows: OutlineRow[] = [];
  const walk = (list: FlowPath, depth: number): void => {
    const items = listAt(graph, list);
    for (const [index, item] of items.entries()) {
      const path = [...list, index];
      rows.push({ kind: "item", place: placeOf(path), path, depth, item });
      if (item.kind === "choose") {
        for (const [position, { outcome }] of item.paths.entries()) {
          branch([...path, "paths", position], depth + 1, "path", outcome);
        }
      } else if (item.kind === "together") {
        for (const [position, { name }] of item.sides.entries()) {
          branch([...path, "sides", position], depth + 1, "side", name);
        }
      } else {
        for (const inner of innerLists(item)) walk([...path, ...inner], depth + 1);
      }
    }
    rows.push({ kind: "add", place: `${placeOf(list)}+add`, list, index: items.length, depth });
  };
  const branch = (path: FlowPath, depth: number, kind: "path" | "side", name: string): void => {
    rows.push({ kind: "branch", place: placeOf(path), path, depth, branch: kind, name });
    walk([...path, "items"], depth + 1);
  };
  walk(ROOT_LIST, 0);
  return rows;
}
