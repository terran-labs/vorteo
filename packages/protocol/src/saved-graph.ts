import { z } from "zod";

/**
 * A saved graph: steps and shapes in order. No arrow is stored anywhere; where a run goes next
 * follows from the order of the items and the outcome a step finished with.
 */
export const GRAPH_FORMAT_VERSION = 1;

/** Only Vorteo gives these. A builder may name them on a Choose path or mark them "again". */
export const TROUBLE_OUTCOMES = ["failed", "timed out", "out of tries"] as const;
export type TroubleOutcome = (typeof TROUBLE_OUTCOMES)[number];

/** The end a run reaches by falling off the bottom of its graph. */
export const DONE_END = "Done";

/** Words no builder may use as a normal outcome of a step. */
export const RESERVED_OUTCOMES: readonly string[] = [
  ...TROUBLE_OUTCOMES,
  DONE_END,
  "Dropped",
  "Failed",
  "Stopped",
];

const name = z.string().trim().min(1).max(120);
const outcomeWord = z.string().trim().min(1).max(60);
const valueName = z.string().regex(/^[a-z][a-z0-9_]{0,59}$/u);

const checkCommand = z.strictObject({
  kind: z.literal("check"),
  text: z.string().min(1),
  heavy: z.boolean().default(false),
});

const changeCommand = z.strictObject({
  kind: z.literal("change"),
  text: z.string().min(1),
});

const actionCommand = z.strictObject({
  kind: z.literal("action"),
  /** "open-pull-request" and "merge" are Vorteo's own; a feature such as Factory adds more. */
  action: z.string().regex(/^[a-z][a-z0-9-]{0,59}$/u),
});

const waitCommand = z.strictObject({
  kind: z.literal("wait"),
  signal: z.enum([
    "time",
    "pull-request-merged",
    "pull-request-closed",
    "workflow-run",
    "named-checks",
  ]),
  target: z.string().min(1),
});

const command = z.discriminatedUnion("kind", [
  checkCommand,
  changeCommand,
  actionCommand,
  waitCommand,
]);
export type StepCommand = z.infer<typeof command>;

const doer = z.discriminatedUnion("by", [
  z.strictObject({
    by: z.literal("agent-profile"),
    profile: z.string().min(1),
    /** A step above, in the same graph, whose account this step must not share. */
    otherAccountThan: name.nullable().default(null),
    oneAtATime: z.boolean().default(false),
  }),
  z.strictObject({ by: z.literal("existing-thread"), thread: z.string().min(1) }),
  z.strictObject({ by: z.literal("you") }),
  z.strictObject({
    by: z.literal("command"),
    command,
    /** Extra starts after "failed" before the outcome counts. Never for a change command. */
    retries: z.number().int().min(0).max(5).default(0),
  }),
  z.strictObject({
    by: z.literal("graph"),
    graph: z.string().min(1),
    sharesWorktree: z.boolean().default(false),
  }),
]);
export type StepDoer = z.infer<typeof doer>;

const step = z.strictObject({
  kind: z.literal("step"),
  name,
  brief: z.string().default(""),
  doer,
  /** Normal outcomes. Empty means the one normal outcome of the doer. */
  outcomes: z.array(outcomeWord).default([]),
  /** Outcomes of this step, normal or trouble, that start the nearest Repeat again. */
  again: z.array(outcomeWord).default([]),
  timeLimitMinutes: z.number().int().positive().nullable().default(null),
  /** Named values the finish of this step must carry, for later steps, commands and guards. */
  gives: z.array(valueName).default([]),
});
export type GraphStep = z.infer<typeof step>;

const end = z.strictObject({ kind: z.literal("end"), name });
export type GraphEnd = z.infer<typeof end>;

export interface GraphChoose {
  kind: "choose";
  paths: GraphPath[];
}
export interface GraphPath {
  outcome: string;
  items: GraphItem[];
}
export interface GraphRepeat {
  kind: "repeat";
  tryLimit: number;
  items: GraphItem[];
}
/** When one side of a Together settles, what happens to the sides still at work. */
export type StopOthers = "never" | "on-trouble" | "on-first-finish";
export interface GraphTogether {
  kind: "together";
  sides: GraphSide[];
  stopOthers: StopOthers;
}
export interface GraphSide {
  name: string;
  items: GraphItem[];
}
/** One side for each entry of a named list value, found while the run works. */
export interface GraphForEach {
  kind: "for-each";
  /** A value given by a step above. Its entries are strings. */
  over: string;
  /** The name the body knows the current entry by. */
  as: string;
  items: GraphItem[];
  stopOthers: StopOthers;
}
export type GraphShape = GraphChoose | GraphRepeat | GraphTogether | GraphForEach;
export type GraphItem = GraphStep | GraphEnd | GraphShape;

const stopOthers = z.enum(["never", "on-trouble", "on-first-finish"]).default("never");

const item: z.ZodType<GraphItem> = z.lazy(() =>
  z.discriminatedUnion("kind", [step, end, choose, repeat, together, forEach]),
);
const items = z.array(item);

const choose = z.strictObject({
  kind: z.literal("choose"),
  paths: z.array(z.strictObject({ outcome: outcomeWord, items })).min(1),
});
const repeat = z.strictObject({
  kind: z.literal("repeat"),
  tryLimit: z.number().int().min(1),
  items,
});
const together = z.strictObject({
  kind: z.literal("together"),
  sides: z.array(z.strictObject({ name, items })),
  stopOthers,
});
const forEach = z.strictObject({
  kind: z.literal("for-each"),
  over: valueName,
  as: valueName,
  items,
  stopOthers,
});

export const graphSchema = z.strictObject({
  format: z.literal(GRAPH_FORMAT_VERSION),
  id: z.string().regex(/^[a-z0-9][a-z0-9-]{0,62}$/u),
  version: z.number().int().positive(),
  name,
  changesFiles: z.boolean().default(true),
  /** Every graph states one. Null means whoever starts the run sets it. */
  spendingLimitTokens: z.number().int().positive().nullable(),
  items,
});
export type SavedGraph = z.infer<typeof graphSchema>;

/**
 * Far above any real graph, and below what overflows the stack of whatever reads one: the format,
 * the save checks and a run all follow the items down. A Repeat is two levels, a Choose four.
 */
export const MAX_GRAPH_CHARACTERS = 200_000;
export const MAX_GRAPH_NESTING = 64;

function holds(value: unknown): value is object {
  return typeof value === "object" && value !== null;
}

/**
 * Why JSON is too large to be read as a graph, or null. Ask before `graphSchema` reads anything
 * that somebody else wrote. The nesting is counted level by level, without recursion.
 */
export function whyGraphTooLarge(json: unknown): string | null {
  let level = [json].filter(holds);
  for (let nesting = 1; level.length; nesting += 1) {
    if (nesting > MAX_GRAPH_NESTING) {
      return `A graph may nest at most ${MAX_GRAPH_NESTING} levels of JSON.`;
    }
    level = level.flatMap((each) => Object.values(each).filter(holds));
  }
  const characters = JSON.stringify(json)?.length ?? 0;
  if (characters <= MAX_GRAPH_CHARACTERS) return null;
  return `A graph may take at most ${MAX_GRAPH_CHARACTERS} characters of JSON. This one takes ${characters}.`;
}

/** Every step among the items, at any depth, in the order they are read. */
export function stepsOf(among: GraphItem[]): GraphStep[] {
  return among.flatMap((each) => {
    if (each.kind === "step") return [each];
    if (each.kind === "end") return [];
    if (each.kind === "choose") return each.paths.flatMap((path) => stepsOf(path.items));
    if (each.kind === "together") return each.sides.flatMap((side) => stepsOf(side.items));
    return stepsOf(each.items);
  });
}

/** The one normal outcome a step has when its list of outcomes is empty. */
export function defaultOutcome(doerOfStep: StepDoer): string {
  if (doerOfStep.by !== "command") return doerOfStep.by === "graph" ? DONE_END : "done";
  switch (doerOfStep.command.kind) {
    case "check":
    case "wait":
      return "passed";
    case "change":
      return "done";
    case "action":
      return ACTION_OUTCOMES[doerOfStep.command.action] ?? "done";
  }
}

const ACTION_OUTCOMES: Record<string, string> = {
  "open-pull-request": "opened",
  merge: "merged",
};

/** The normal outcomes a step can finish with, in the order the builder wrote them. */
export function normalOutcomes(stepOfGraph: GraphStep): string[] {
  return stepOfGraph.outcomes.length ? stepOfGraph.outcomes : [defaultOutcome(stepOfGraph.doer)];
}

export function isTrouble(outcome: string): outcome is TroubleOutcome {
  return TROUBLE_OUTCOMES.some((trouble) => trouble === outcome);
}
