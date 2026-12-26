import {
  graphSchema,
  type GraphItem,
  type GraphStep,
  type SavedGraph,
} from "@getpaseo/protocol/saved-graph";

/**
 * How Factory takes one issue from its plan to its merge, as a saved graph. Practice mode follows
 * real issues through it. Nothing runs it: `graph-live/` can do its action steps, and is not yet
 * connected to any run.
 */

/** The built-in actions the graph names. Known, so that the graph can be saved. */
export const FACTORY_ACTIONS = [
  "merge",
  "factory-clear-to-build",
  "factory-checks-before-review",
  "factory-checks-complete",
  "factory-sensitive-files",
  "factory-existing-tests",
] as const;
export type FactoryAction = (typeof FACTORY_ACTIONS)[number];

export type OneIssueStep =
  | "Plan"
  | "Judge the plan"
  | "Clear to build"
  | "Build"
  | "Checks"
  | "Review"
  | "Checks after review"
  | "Sensitive files"
  | "Security review"
  | "Existing tests"
  | "Test-change review"
  | "Accept"
  | "Your decision"
  | "Merge";

type StepWords = Partial<Pick<GraphStep, "brief" | "outcomes" | "again" | "gives">>;

function step(name: OneIssueStep, doer: GraphStep["doer"], words: StepWords): GraphStep {
  return {
    kind: "step",
    name,
    brief: "",
    doer,
    outcomes: [],
    again: [],
    gives: [],
    timeLimitMinutes: null,
    ...words,
  };
}

function agent(
  name: OneIssueStep,
  words: StepWords,
  otherAccountThan: OneIssueStep | null = null,
): GraphStep {
  const profile = "shared-profile/claude/starter";
  return step(name, { by: "agent-profile", profile, otherAccountThan, oneAtATime: false }, words);
}

function action(name: OneIssueStep, builtIn: FactoryAction, words: StepWords): GraphStep {
  return step(
    name,
    { by: "command", command: { kind: "action", action: builtIn }, retries: 0 },
    words,
  );
}

function choose(paths: Record<string, GraphItem[]>): GraphItem {
  return {
    kind: "choose",
    paths: Object.entries(paths).map(([outcome, items]) => ({ outcome, items })),
  };
}

/** Every review reads one exact commit, so each can also find that the commit is no longer the one. */
const reviewWords = {
  outcomes: ["approved", "changes needed", "out of date"],
  again: ["changes needed", "out of date"],
};

const planning: GraphItem[] = [
  agent("Plan", {
    brief: "Write a plan for the issue and name the files it will change.",
    outcomes: ["ready", "needs judgment"],
    gives: ["files"],
  }),
  choose({
    ready: [],
    "needs judgment": [
      agent("Judge the plan", {
        brief: "Decide whether this plan may go ahead as it is.",
        outcomes: ["go", "change"],
        again: ["change"],
      }),
    ],
  }),
  action("Clear to build", "factory-clear-to-build", {
    outcomes: ["clear", "plan again"],
    again: ["plan again"],
  }),
];

/**
 * One Repeat for every reason to go back. A Repeat for each reason would count afresh whenever the
 * one around it starts again, while Factory counts send-backs over the whole life of an issue.
 */
const building: GraphItem[] = [
  agent("Build", { brief: "Make the planned change, or repair what the last step found." }),
  action("Checks", "factory-checks-before-review", {
    outcomes: ["passed", "out of date"],
    again: ["failed", "out of date"],
  }),
  agent("Review", { brief: "Review this exact commit.", ...reviewWords }, "Build"),
  action("Checks after review", "factory-checks-complete", {
    outcomes: ["passed", "out of date"],
    again: ["failed", "out of date"],
  }),
  action("Sensitive files", "factory-sensitive-files", { outcomes: ["none", "some"] }),
  choose({
    none: [],
    some: [
      agent(
        "Security review",
        { brief: "Review the changes to sensitive files in this exact commit.", ...reviewWords },
        "Build",
      ),
    ],
  }),
  action("Existing tests", "factory-existing-tests", { outcomes: ["unchanged", "changed"] }),
  choose({
    unchanged: [],
    changed: [
      agent(
        "Test-change review",
        { brief: "Say whether each change to an existing test is justified.", ...reviewWords },
        "Build",
      ),
    ],
  }),
  agent("Accept", {
    brief: "Judge this exact commit against what the owner asked for.",
    outcomes: ["accepted", "sent back", "sent back too often", "out of date"],
    again: ["sent back", "out of date"],
  }),
  choose({
    accepted: [],
    "sent back too often": [
      step(
        "Your decision",
        { by: "you" },
        {
          brief: "The work was sent back too often. Decide whether to try again.",
          outcomes: ["try again", "drop it"],
          again: ["try again"],
        },
      ),
      choose({ "drop it": [{ kind: "end", name: "Dropped by you" }] }),
    ],
  }),
  action("Merge", "merge", { outcomes: ["merged", "out of date"], again: ["out of date"] }),
];

export const ONE_ISSUE_GRAPH: SavedGraph = graphSchema.parse({
  format: 1,
  id: "factory-one-issue",
  version: 1,
  name: "Factory: one issue",
  changesFiles: true,
  spendingLimitTokens: null,
  items: [
    { kind: "repeat", tryLimit: 5, items: planning },
    { kind: "repeat", tryLimit: 30, items: building },
  ],
});
