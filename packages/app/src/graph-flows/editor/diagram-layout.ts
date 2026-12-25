import { ROOT_LIST, listAt, type FlowPath } from "../model/draft";
import type { GraphItem, SavedGraph } from "../model/engine";

export const NODE = { width: 190, height: 54 };
const PILL = { width: 132, height: 32 };
const LABEL = { width: 132, height: 24 };
const FRAME = { header: 34, padding: 14 };
/** Room beside a Repeat's items for the lines that go back to its top. */
const LOOP = 28;
const GAP = { down: 30, across: 24, bend: 14 };

export interface DiagramBox {
  key: string;
  /** What a press on it selects. */
  path: FlowPath;
  /** Where it is in the run record's notation. In a run, an entry of a For each has its own. */
  place: string;
  /** A step or an end; the small box of a Choose; the frame of another shape; a path's or side's name. */
  look: "node" | "pill" | "frame" | "label";
  item: GraphItem;
  /** The outcome of a path or the name of a side. */
  name?: string;
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface DiagramLine {
  points: readonly (readonly [number, number])[];
  arrow: boolean;
  /** A line back to the top of a Repeat. */
  back: boolean;
  /** The path, side or entry it belongs to: the innermost one around it. */
  branch?: string;
}

export interface Diagram {
  width: number;
  height: number;
  /** Frames come before what they hold, so drawing in order puts them behind. */
  boxes: DiagramBox[];
  lines: DiagramLine[];
}

/** A drawn part. The flow enters at its top and leaves at its bottom, both at `axis` across. */
interface Block extends Diagram {
  axis: number;
  /** Whether the flow goes on after it. */
  open: boolean;
  /** Steps that go round again and have not met their Repeat yet: the middle of their right edge. */
  again: readonly (readonly [number, number])[];
}

function shift(block: Block, dx: number, dy: number): Block {
  const move = ([x, y]: readonly [number, number]) => [x + dx, y + dy] as const;
  return {
    ...block,
    boxes: block.boxes.map((part) => Object.assign({}, part, { x: part.x + dx, y: part.y + dy })),
    lines: block.lines.map((line) => Object.assign({}, line, { points: line.points.map(move) })),
    again: block.again.map(move),
    axis: block.axis + dx,
  };
}

function flowLine(points: DiagramLine["points"], arrow = false): DiagramLine {
  return { points, arrow, back: false };
}

function inBranch(lines: readonly DiagramLine[], branch: string): DiagramLine[] {
  return lines.map((line) =>
    line.branch === undefined ? Object.assign({}, line, { branch }) : line,
  );
}

/** Where something is: the item in the flow, and its place, which in a run may be one of many. */
interface At {
  path: FlowPath;
  place: string;
}

function box(
  look: DiagramBox["look"],
  item: GraphItem,
  { path, place }: At,
  size: { width: number; height: number },
): Block {
  const goesAgain = item.kind === "step" && item.again.length > 0;
  return {
    ...size,
    axis: size.width / 2,
    open: item.kind !== "end",
    boxes: [{ key: `${look}:${place}`, path, place, look, item, x: 0, y: 0, ...size }],
    lines: [],
    again: goesAgain ? [[size.width, size.height / 2]] : [],
  };
}

/** One below another on a shared axis, joined by arrows. */
function stack(blocks: readonly Block[], gap = GAP.down): Block {
  const axis = Math.max(0, ...blocks.map((block) => block.axis));
  const right = Math.max(0, ...blocks.map((block) => block.width - block.axis));
  const result: Block = {
    width: axis + right,
    height: 0,
    axis,
    open: true,
    boxes: [],
    lines: [],
    again: [],
  };
  for (const [index, block] of blocks.entries()) {
    const top = index ? result.height + gap : 0;
    if (index && result.open) {
      result.lines.push(
        flowLine(
          [
            [axis, result.height],
            [axis, top],
          ],
          true,
        ),
      );
    }
    const placed = shift(block, axis - block.axis, top);
    result.boxes.push(...placed.boxes);
    result.lines.push(...placed.lines);
    result.again = [...result.again, ...placed.again];
    result.height = top + block.height;
    result.open = block.open;
  }
  return result;
}

/** Side by side: the flow splits above them and meets again below. */
function fan(blocks: readonly Block[]): Block {
  const width =
    blocks.reduce((sum, block) => sum + block.width, 0) + GAP.across * (blocks.length - 1);
  const axis = width / 2;
  const deepest = Math.max(0, ...blocks.map((block) => block.height));
  const open = blocks.some((block) => block.open);
  const bottom = GAP.bend * 2 + deepest;
  const result: Block = {
    width,
    height: open ? bottom + GAP.bend * 2 : bottom,
    axis,
    open,
    boxes: [],
    lines: [],
    again: [],
  };
  let left = 0;
  for (const block of blocks) {
    const placed = shift(block, left, GAP.bend * 2);
    const x = placed.axis;
    const own = [
      flowLine(
        [
          [axis, 0],
          [axis, GAP.bend],
          [x, GAP.bend],
          [x, GAP.bend * 2],
        ],
        true,
      ),
    ];
    if (block.open) {
      const meet = bottom + GAP.bend;
      own.push(
        flowLine([
          [x, GAP.bend * 2 + block.height],
          [x, meet],
          [axis, meet],
          [axis, result.height],
        ]),
      );
    }
    result.boxes.push(...placed.boxes);
    result.lines.push(...inBranch([...own, ...placed.lines], placed.boxes[0]?.place ?? ""));
    result.again = [...result.again, ...placed.again];
    left += block.width + GAP.across;
  }
  return result;
}

/** One line up beside the items, from the lowest step that goes round again; the others join it. */
function loopLines(
  steps: Block["again"],
  { rail, back, axis }: { rail: number; back: number; axis: number },
): DiagramLine[] {
  const lowest = Math.max(...steps.map(([, y]) => y));
  return steps.map(([x, y]) =>
    y === lowest
      ? {
          points: [
            [x, y],
            [rail, y],
            [rail, back],
            [axis, back],
          ],
          arrow: true,
          back: true,
        }
      : {
          points: [
            [x, y],
            [rail, y],
          ],
          arrow: false,
          back: true,
        },
  );
}

/** A shape as a frame with its heading at the top. A Repeat also draws its lines back up. */
function frame(item: GraphItem, at: At, inner: Block): Block {
  const loops = item.kind === "repeat";
  const width = Math.max(
    inner.width + FRAME.padding * 2 + (loops ? LOOP : 0),
    NODE.width + FRAME.padding * 2,
  );
  const spare = width - inner.width - (loops ? LOOP : 0);
  const top = FRAME.header + GAP.bend * 2;
  const placed = shift(inner, spare / 2, top);
  const height = top + inner.height + GAP.bend;
  const outside = box("frame", item, at, { width, height });
  const rail = width - FRAME.padding;
  const back = FRAME.header + GAP.bend / 2;
  const { axis } = placed;
  return {
    width,
    height,
    axis,
    open: inner.open,
    boxes: [...outside.boxes, ...placed.boxes],
    lines: [
      ...placed.lines,
      flowLine(
        [
          [axis, FRAME.header],
          [axis, top],
        ],
        inner.boxes.length > 0,
      ),
      ...(inner.open
        ? [
            flowLine([
              [axis, top + inner.height],
              [axis, height],
            ]),
          ]
        : []),
      ...(loops ? loopLines(placed.again, { rail, back, axis }) : []),
    ],
    again: loops ? [] : placed.again,
  };
}

/** One entry of a For each in a run: its place there, and its name when the list is known. */
export interface DiagramEntry {
  place: string;
  name?: string;
}

export interface LayoutOptions {
  /** How high a step and how wide a name on a line is, for a drawing that says more about them. */
  stepHeight?: number;
  labelWidth?: number;
  /** The entries a run goes through, by the place of their For each. One left out is drawn once. */
  entries?: ReadonlyMap<string, readonly DiagramEntry[]>;
}

export function layoutFlow(
  graph: SavedGraph,
  { stepHeight = NODE.height, labelWidth = LABEL.width, entries }: LayoutOptions = {},
): Diagram {
  const list = ({ path, place }: At): Block[] =>
    listAt(graph, path).map((item, index) =>
      draw(item, { path: [...path, index], place: place ? `${place}.${index}` : `${index}` }),
    );

  /** A path, side or entry: its name, then its items, which stand in the flow at `items`. */
  const branch = (item: GraphItem, shape: At, own: At, name: string | undefined): Block => {
    const label = box(
      "label",
      item,
      { path: shape.path, place: own.place },
      {
        width: labelWidth,
        height: LABEL.height,
      },
    );
    const named = {
      ...label,
      open: true,
      again: [],
      boxes: label.boxes.map((entry) => Object.assign({}, entry, { name })),
    };
    return stack([named, ...list(own)], GAP.bend * 2);
  };

  const draw = (item: GraphItem, at: At): Block => {
    const { path, place } = at;
    switch (item.kind) {
      case "step":
        return box("node", item, at, { width: NODE.width, height: stepHeight });
      case "end":
        return box("node", item, at, { width: PILL.width, height: PILL.height });
      case "choose": {
        const paths = item.paths.map(({ outcome }, index) =>
          branch(
            item,
            at,
            { path: [...path, "paths", index, "items"], place: `${place}.p:${index}` },
            outcome,
          ),
        );
        return stack([box("pill", item, at, PILL), fan(paths)], 0);
      }
      case "together": {
        const sides = item.sides.map(({ name }, index) =>
          branch(
            item,
            at,
            { path: [...path, "sides", index, "items"], place: `${place}.s:${index}` },
            name,
          ),
        );
        return frame(item, at, fan(sides));
      }
      case "repeat":
        return frame(item, at, stack(list({ path: [...path, "items"], place })));
      case "for-each": {
        const items = [...path, "items"];
        const known = entries?.get(place);
        if (!known) return frame(item, at, stack(list({ path: items, place })));
        const each = known.map((entry) =>
          branch(item, at, { path: items, place: entry.place }, entry.name),
        );
        return frame(item, at, each.length ? fan(each) : stack(each));
      }
    }
  };

  const { width, height, boxes, lines } = stack(list({ path: ROOT_LIST, place: "" }));
  return { width, height, boxes, lines };
}
