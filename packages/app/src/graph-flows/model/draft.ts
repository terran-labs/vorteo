import {
  DONE_END,
  TROUBLE_OUTCOMES,
  normalOutcomes,
  type GraphItem,
  type GraphShape,
  type GraphStep,
  type SavedGraph,
  type StepDoer,
} from "./engine";

/**
 * Where something sits in a flow, as the path the format's own errors use:
 * `["items", 1, "paths", 0, "items", 2]`. A list path ends in `"items"`, an item path in its index.
 */
export type FlowPath = readonly (string | number)[];
export type ShapeKind = GraphShape["kind"];
export type ItemKind = GraphItem["kind"];

export const ROOT_LIST: FlowPath = ["items"];

/** A change to a flow, and where the item it was about is now. */
export interface FlowEdit {
  graph: SavedGraph;
  path: FlowPath | null;
}

export function samePath(a: FlowPath | null, b: FlowPath | null): boolean {
  return a !== null && b !== null && a.length === b.length && a.every((part, i) => part === b[i]);
}

const PLACE_PREFIX = new Map<unknown, string>([
  ["paths", "p:"],
  ["sides", "s:"],
]);

/** The path in the run record's notation: `1.p:0.2` is item 2 of path 0 of item 1. */
export function placeOf(path: FlowPath): string {
  const parts: string[] = [];
  for (let index = 1; index < path.length; index += 2) {
    parts.push(`${PLACE_PREFIX.get(path[index - 1]) ?? ""}${path[index]}`);
  }
  return parts.join(".");
}

function field(node: unknown, key: string | number): unknown {
  return typeof node === "object" && node !== null ? (node as Record<string, unknown>)[key] : null;
}

function read(node: unknown, path: FlowPath): unknown {
  return path.reduce(field, node);
}

function replace(node: unknown, path: FlowPath, change: (value: unknown) => unknown): unknown {
  if (path.length === 0) return change(node);
  const [head, ...rest] = path;
  if (Array.isArray(node)) {
    return node.map((entry, index) => (index === head ? replace(entry, rest, change) : entry));
  }
  if (typeof node !== "object" || node === null || head === undefined) return node;
  return { ...node, [head]: replace(field(node, head), rest, change) };
}

export function listAt(graph: SavedGraph, list: FlowPath): GraphItem[] {
  const items = read(graph, list);
  return Array.isArray(items) ? (items as GraphItem[]) : [];
}

export function itemAt(graph: SavedGraph, path: FlowPath | null): GraphItem | null {
  if (!path) return null;
  return listAt(graph, path.slice(0, -1))[Number(path.at(-1))] ?? null;
}

function editList(
  graph: SavedGraph,
  list: FlowPath,
  change: (items: GraphItem[]) => GraphItem[],
): SavedGraph {
  return replace(graph, list, (items) => change(items as GraphItem[])) as SavedGraph;
}

export function updateItem(
  graph: SavedGraph,
  path: FlowPath,
  change: (item: GraphItem) => GraphItem,
): SavedGraph {
  return replace(graph, path, (item) => change(item as GraphItem)) as SavedGraph;
}

function split(path: FlowPath): { list: FlowPath; index: number } {
  return { list: path.slice(0, -1), index: Number(path.at(-1)) };
}

/** The lists a shape holds, in reading order, relative to the shape. */
export function innerLists(item: GraphItem): FlowPath[] {
  switch (item.kind) {
    case "choose":
      return item.paths.map((_, index) => ["paths", index, "items"]);
    case "together":
      return item.sides.map((_, index) => ["sides", index, "items"]);
    case "repeat":
    case "for-each":
      return [["items"]];
    default:
      return [];
  }
}

export function visitItems(
  graph: SavedGraph,
  visit: (item: GraphItem, path: FlowPath) => void,
  list: FlowPath = ROOT_LIST,
): void {
  for (const [index, item] of listAt(graph, list).entries()) {
    const path = [...list, index];
    visit(item, path);
    for (const inner of innerLists(item)) visitItems(graph, visit, [...path, ...inner]);
  }
}

export function insertItem(
  graph: SavedGraph,
  list: FlowPath,
  index: number,
  item: GraphItem,
): FlowEdit {
  return {
    graph: editList(graph, list, (items) => items.toSpliced(index, 0, item)),
    path: [...list, index],
  };
}

/** Selects the item that takes the removed one's place, or the one above. */
export function removeItem(graph: SavedGraph, path: FlowPath): FlowEdit {
  const { list, index } = split(path);
  const next = editList(graph, list, (items) => items.toSpliced(index, 1));
  const left = listAt(next, list).length;
  return { graph: next, path: left ? [...list, Math.min(index, left - 1)] : null };
}

function stepNames(graph: SavedGraph): Set<string> {
  const names = new Set<string>();
  visitItems(graph, (item) => {
    if (item.kind === "step") names.add(item.name);
  });
  return names;
}

/** `Build`, then `Build 2`, `Build 3`. */
export function freeName(taken: ReadonlySet<string>, wanted: string): string {
  const base = wanted.replace(/ \d+$/u, "");
  let name = wanted;
  for (let count = 2; taken.has(name); count += 1) name = `${base} ${count}`;
  return name;
}

/** A copy whose steps have names of their own. A reference inside the copy follows the copy. */
function copyItem(item: GraphItem, taken: Set<string>): GraphItem {
  const renamed = new Map<string, string>();
  const claim = (entry: GraphItem): GraphItem => {
    if (entry.kind === "step") {
      const name = freeName(taken, entry.name);
      taken.add(name);
      renamed.set(entry.name, name);
      return { ...entry, name };
    }
    return mapInner(entry, claim);
  };
  const follow = (entry: GraphItem): GraphItem =>
    entry.kind === "step"
      ? withOtherAccount(entry, (name) => renamed.get(name) ?? name)
      : mapInner(entry, follow);
  return follow(claim(item));
}

function mapInner(item: GraphItem, change: (item: GraphItem) => GraphItem): GraphItem {
  switch (item.kind) {
    case "choose":
      return {
        ...item,
        paths: item.paths.map((path) => ({ outcome: path.outcome, items: path.items.map(change) })),
      };
    case "together":
      return {
        ...item,
        sides: item.sides.map((side) => ({ name: side.name, items: side.items.map(change) })),
      };
    case "repeat":
    case "for-each":
      return { ...item, items: item.items.map(change) };
    default:
      return item;
  }
}

function withOtherAccount(step: GraphStep, rename: (name: string) => string): GraphStep {
  const { doer } = step;
  if (doer.by !== "agent-profile" || doer.otherAccountThan === null) return step;
  return { ...step, doer: { ...doer, otherAccountThan: rename(doer.otherAccountThan) } };
}

export function duplicateItem(graph: SavedGraph, path: FlowPath): FlowEdit {
  const { list, index } = split(path);
  const item = itemAt(graph, path);
  if (!item) return { graph, path };
  return insertItem(graph, list, index + 1, copyItem(item, stepNames(graph)));
}

/** Whether another step has this name. Two alike would leave nothing to tell them apart by. */
export function nameTaken(graph: SavedGraph, path: FlowPath, name: string): boolean {
  if (itemAt(graph, path)?.kind !== "step") return false;
  let taken = false;
  visitItems(graph, (item, at) => {
    if (item.kind === "step" && item.name.trim() === name.trim() && !samePath(at, path)) {
      taken = true;
    }
  });
  return taken;
}

/**
 * Renames a step or an end. A step told to use another account than this one keeps pointing at it.
 * Another step's name is refused, or references to the two would become one.
 */
export function renameItem(graph: SavedGraph, path: FlowPath, name: string): SavedGraph {
  const item = itemAt(graph, path);
  if (item?.kind !== "step" && item?.kind !== "end") return graph;
  if (nameTaken(graph, path, name)) return graph;
  const before = item.name;
  const renamed = updateItem(graph, path, (entry) =>
    entry.kind === "step" || entry.kind === "end" ? { ...entry, name } : entry,
  );
  // A flow from elsewhere can hold two steps with one name; then nothing says which is meant.
  // A cleared name is followed like any other, so clearing and typing anew keeps the reference.
  if (item.kind === "end" || stepNames(renamed).has(before)) return renamed;
  const follow = (entry: GraphItem): GraphItem =>
    entry.kind === "step"
      ? withOtherAccount(entry, (other) => (other === before ? name : other))
      : mapInner(entry, follow);
  return { ...renamed, items: renamed.items.map(follow) };
}

export type Move = "up" | "down" | "in" | "out";

interface Target {
  list: FlowPath;
  index: number;
}

/** The shape around a list, and which of the shape's lists it is. */
function around(graph: SavedGraph, list: FlowPath) {
  const depth = list.lastIndexOf("items", -2);
  if (depth < 0) return null;
  const shape = list.slice(0, depth + 2);
  const item = itemAt(graph, shape);
  if (!item) return null;
  const lists = innerLists(item).map((inner) => shape.concat(inner));
  return { shape, lists, position: lists.findIndex((inner) => samePath(inner, list)) };
}

/** Up and down step over a neighbour, then across to the next path or side of the same shape. */
function upOrDown(graph: SavedGraph, path: FlowPath, step: -1 | 1): Target | null {
  const { list, index } = split(path);
  const next = index + step;
  if (next >= 0 && next < listAt(graph, list).length) return { list, index: next };
  const outer = around(graph, list);
  const across = outer?.lists[outer.position + step];
  if (!across) return null;
  return { list: across, index: step === 1 ? 0 : listAt(graph, across).length };
}

/** Into the shape above, at its bottom; otherwise into the shape below, at its top. */
function into(graph: SavedGraph, path: FlowPath): Target | null {
  const { list, index } = split(path);
  const items = listAt(graph, list);
  const above = index > 0 ? items[index - 1] : undefined;
  const lastList = above && innerLists(above).at(-1);
  if (lastList) {
    const target = [...list, index - 1, ...lastList];
    return { list: target, index: listAt(graph, target).length };
  }
  const below = items[index + 1];
  const firstList = below && innerLists(below)[0];
  // The item leaves this list first, so the shape below is then one place higher.
  return firstList ? { list: [...list, index, ...firstList], index: 0 } : null;
}

function moveTarget(graph: SavedGraph, path: FlowPath, move: Move): Target | null {
  if (move === "up") return upOrDown(graph, path, -1);
  if (move === "down") return upOrDown(graph, path, 1);
  if (move === "in") return into(graph, path);
  const outer = around(graph, split(path).list);
  if (!outer) return null;
  const { list, index } = split(outer.shape);
  return { list, index: index + 1 };
}

export function canMove(graph: SavedGraph, path: FlowPath, move: Move): boolean {
  return moveTarget(graph, path, move) !== null;
}

/** Every target is written as it reads once the item has left its old place. */
export function moveItem(graph: SavedGraph, path: FlowPath, move: Move): FlowEdit {
  const item = itemAt(graph, path);
  const target = moveTarget(graph, path, move);
  if (!item || !target) return { graph, path };
  const { list, index } = split(path);
  const without = editList(graph, list, (items) => items.toSpliced(index, 1));
  return insertItem(without, target.list, target.index, item);
}

export function newStep(taken: ReadonlySet<string>, name: string): GraphStep {
  return {
    kind: "step",
    name: freeName(taken, name),
    brief: "",
    doer: { by: "agent-profile", profile: "", otherAccountThan: null, oneAtATime: false },
    outcomes: [],
    again: [],
    timeLimitMinutes: null,
    gives: [],
  };
}

/** The outcomes that go on to a Choose placed here: those the step above does not repeat on. */
export function outcomesAbove(graph: SavedGraph, path: FlowPath): string[] {
  const { list, index } = split(path);
  let above: GraphItem | undefined = listAt(graph, list)[index - 1];
  // A Repeat hands on the outcomes of its last step.
  while (above?.kind === "repeat") above = above.items.at(-1);
  if (above?.kind !== "step") return [];
  const { again } = above;
  return normalOutcomes(above).filter((outcome) => !again.includes(outcome));
}

export interface ShapeWords {
  path: string;
  side: string;
}

function newShape(kind: ShapeKind, items: GraphItem[], outcomes: string[], words: ShapeWords) {
  const shapes: Record<ShapeKind, () => GraphShape> = {
    choose: () => ({
      kind: "choose",
      paths: (outcomes.length ? outcomes : [words.path]).map((outcome, index) => ({
        outcome,
        items: index === 0 ? items : [],
      })),
    }),
    repeat: () => ({ kind: "repeat", tryLimit: 3, items }),
    together: () => ({
      kind: "together",
      sides: [
        { name: `${words.side} 1`, items },
        { name: `${words.side} 2`, items: [] },
      ],
      stopOthers: "never",
    }),
    "for-each": () => ({ kind: "for-each", over: "list", as: "entry", items, stopOthers: "never" }),
  };
  return shapes[kind]();
}

export interface NewItemWords extends ShapeWords {
  step: string;
}

/** Adds an empty item of a kind. A Choose starts with one path for each outcome of the step above. */
export function addItem(
  graph: SavedGraph,
  list: FlowPath,
  index: number,
  kind: ItemKind,
  words: NewItemWords,
): FlowEdit {
  if (kind === "step") return insertItem(graph, list, index, newStep(stepNames(graph), words.step));
  if (kind === "end") return insertItem(graph, list, index, { kind: "end", name: "Dropped" });
  const outcomes = kind === "choose" ? outcomesAbove(graph, [...list, index]) : [];
  return insertItem(graph, list, index, newShape(kind, [], outcomes, words));
}

export function wrapItem(
  graph: SavedGraph,
  path: FlowPath,
  kind: ShapeKind,
  words: ShapeWords,
): FlowEdit {
  const outcomes = kind === "choose" ? outcomesAbove(graph, path) : [];
  return {
    graph: updateItem(graph, path, (item) => newShape(kind, [item], outcomes, words)),
    path,
  };
}

/** Puts a shape's items in the shape's place, one list after another. */
export function unwrapItem(graph: SavedGraph, path: FlowPath): FlowEdit {
  const { list, index } = split(path);
  const item = itemAt(graph, path);
  if (!item || !innerLists(item).length) return { graph, path };
  const items = innerLists(item).flatMap((inner) => listAt(graph, [...path, ...inner]));
  const next = editList(graph, list, (entries) => entries.toSpliced(index, 1, ...items));
  return { graph: next, path: itemAt(next, path) ? path : null };
}

/** Outcomes a step can finish with, trouble included, for the "again" marks. */
export function possibleOutcomes(step: GraphStep): string[] {
  const { doer } = step;
  if (doer.by === "graph") return [DONE_END, "Stopped"];
  if (doer.by === "you") return normalOutcomes(step);
  const trouble = TROUBLE_OUTCOMES.filter((word) => word !== "out of tries");
  return [...normalOutcomes(step), ...trouble];
}

/** Changes a step and drops the "again" marks on outcomes it can no longer give. */
export function changeStep(
  step: GraphStep,
  change: Partial<Pick<GraphStep, "outcomes" | "again" | "doer">>,
): GraphStep {
  const next = { ...step, ...change };
  const possible = possibleOutcomes(next);
  return { ...next, again: next.again.filter((word) => possible.includes(word)) };
}

const DOERS: Record<StepDoer["by"], () => StepDoer> = {
  "agent-profile": () => ({
    by: "agent-profile",
    profile: "",
    otherAccountThan: null,
    oneAtATime: false,
  }),
  "existing-thread": () => ({ by: "existing-thread", thread: "" }),
  you: () => ({ by: "you" }),
  command: () => ({
    by: "command",
    command: { kind: "check", text: "", heavy: false },
    retries: 0,
  }),
  graph: () => ({ by: "graph", graph: "", sharesWorktree: false }),
};

export function newDoer(by: StepDoer["by"]): StepDoer {
  return DOERS[by]();
}

/** An item without what it holds, so a shape does not count as changed for its items' sake. */
function ownWords(item: GraphItem): string {
  if (item.kind === "choose") return `choose:${item.paths.map((path) => path.outcome).join("|")}`;
  if (item.kind === "together") {
    return `together:${item.stopOthers}:${item.sides.map((side) => side.name).join("|")}`;
  }
  if (item.kind === "repeat" || item.kind === "for-each") {
    return JSON.stringify({ ...item, items: [] });
  }
  return JSON.stringify(item);
}

/** The places of the items that are new or different in `after`. An item only moved is neither. */
export function changedPlaces(before: SavedGraph, after: SavedGraph): Set<string> {
  const known = new Set<string>();
  visitItems(before, (item) => known.add(ownWords(item)));
  const changed = new Set<string>();
  visitItems(after, (item, path) => {
    if (!known.has(ownWords(item))) changed.add(placeOf(path));
  });
  return changed;
}

/** Undo for a flow. Edits with the same tag, such as typing in one field, undo together. */
export interface History {
  past: SavedGraph[];
  graph: SavedGraph;
  tag: string | null;
}

const UNDO_LIMIT = 100;

export function startHistory(graph: SavedGraph): History {
  return { past: [], graph, tag: null };
}

export function commit(history: History, graph: SavedGraph, tag: string | null = null): History {
  if (graph === history.graph) return history;
  if (tag !== null && tag === history.tag) return { ...history, graph };
  return { past: [...history.past, history.graph].slice(-UNDO_LIMIT), graph, tag };
}

export function undo(history: History): History {
  const graph = history.past.at(-1);
  return graph ? { past: history.past.slice(0, -1), graph, tag: null } : history;
}
