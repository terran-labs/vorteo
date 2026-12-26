import { describe, expect, it } from "vitest";
import { FACTORY_ACTIONS, ONE_ISSUE_GRAPH } from "../../factory/lean/practice/one-issue.js";
import { checkGraph, type GraphCheckContext } from "./checks.js";
import {
  graphSchema,
  GRAPH_FORMAT_VERSION,
  type GraphItem,
  type GraphStep,
  type SavedGraph,
  type StepCommand,
} from "./schema.js";

const context: GraphCheckContext = {
  lookupGraph: (id) => (id === buildOnePiece.id ? buildOnePiece : undefined),
  actions: new Set(["open-pull-request", ...FACTORY_ACTIONS]),
};

function graph(items: GraphItem[]): SavedGraph {
  return {
    format: GRAPH_FORMAT_VERSION,
    id: "example",
    version: 1,
    name: "Example",
    changesFiles: true,
    spendingLimitTokens: null,
    items,
  };
}

function step(name: string, fields: Partial<GraphStep> = {}): GraphStep {
  return {
    kind: "step",
    name,
    doer: { by: "you" },
    outcomes: [],
    again: [],
    brief: "",
    gives: [],
    timeLimitMinutes: null,
    ...fields,
  };
}

function agent(name: string, profile: string): GraphStep {
  return step(name, {
    doer: { by: "agent-profile", profile, otherAccountThan: null, oneAtATime: false },
  });
}

function repeat(tryLimit: number, items: GraphItem[]): GraphItem {
  return { kind: "repeat", tryLimit, items };
}

function choose(paths: Record<string, GraphItem[]>): GraphItem {
  return {
    kind: "choose",
    paths: Object.entries(paths).map(([outcome, items]) => ({ outcome, items })),
  };
}

const dropped: GraphItem = { kind: "end", name: "Dropped" };
const plan = agent("Plan", "Planner");
const build = agent("Build", "Maker");
const tests = step("Tests", {
  doer: { by: "command", command: { kind: "check", text: "npm test", heavy: false }, retries: 0 },
  outcomes: ["passed"],
  again: ["failed"],
});
const review = step("Your review", { outcomes: ["accept", "rework", "drop"], again: ["rework"] });
const merge = step("Merge", {
  doer: { by: "command", command: { kind: "action", action: "merge" }, retries: 0 },
});

const buildOnePiece: SavedGraph = {
  ...graph([
    plan,
    repeat(3, [
      build,
      tests,
      { ...agent("Review", "Reviewer"), outcomes: ["approved", "changes"], again: ["changes"] },
      review,
    ]),
    choose({ accept: [merge], drop: [dropped] }),
  ]),
  name: "Build one piece",
  id: "build-one-piece",
};

const installer = { by: "existing-thread", thread: "Installer" } as const;
const diagnose = [
  agent("Diagnose", "Checker"),
  step("What now", { outcomes: ["rework", "drop"], again: ["rework"] }),
  dropped,
];
const softwareChange: SavedGraph = {
  ...graph([
    repeat(3, [
      plan,
      step("Approve the plan", { outcomes: ["approved", "change", "drop"], again: ["change"] }),
    ]),
    choose({ approved: [], drop: [dropped] }),
    repeat(2, [
      repeat(5, [
        build,
        { ...tests, name: "Checks" },
        {
          kind: "together",
          stopOthers: "never",
          sides: ["correctness", "security", "tests"].map((name) => ({
            name,
            items: [agent(`Review ${name}`, "Checker")],
          })),
        },
        {
          ...agent("Verify findings", "Checker"),
          outcomes: ["approved", "changes"],
          again: ["changes"],
        },
      ]),
      choose({
        approved: [
          step("Install on Rapid", {
            doer: installer,
            outcomes: ["installed", "could not install"],
          }),
          choose({
            installed: [
              review,
              choose({
                accept: [{ ...merge, outcomes: ["merged"], again: ["failed"] }],
                drop: [step("Take it back off", { doer: installer }), dropped],
              }),
            ],
            "could not install": diagnose,
          }),
        ],
        "out of tries": diagnose,
      }),
    ]),
  ]),
  name: "Software change",
  id: "software-change",
};

const giveList = { ...plan, gives: ["pieces"] };
const each: GraphItem = {
  kind: "for-each",
  over: "pieces",
  as: "piece",
  stopOthers: "never",
  items: [build],
};
const piece = step("Piece", {
  doer: { by: "graph", graph: buildOnePiece.id, sharesWorktree: false },
});
const sharedPiece = step("Shared piece", {
  doer: { by: "graph", graph: buildOnePiece.id, sharesWorktree: true },
});
const change = step("Deploy", {
  doer: { by: "command", command: { kind: "change", text: "deploy" }, retries: 0 },
});

type WaitSignalName = Extract<StepCommand, { kind: "wait" }>["signal"];
function waitFor(signal: WaitSignalName, target: string): GraphStep {
  return step("Wait", {
    doer: { by: "command", command: { kind: "wait", signal, target }, retries: 0 },
  });
}

const impossibleExit = graph([
  repeat(2, [step("Proceed", { outcomes: ["drop", "redo"], again: ["redo"] })]),
  choose({ drop: [dropped], "out of tries": [] }),
]);

interface BadGraph {
  rule: string;
  issue: string;
  saved: SavedGraph;
}

const badGraphs: BadGraph[] = [
  { rule: "C1", issue: "missing Choose after Repeat", saved: graph([repeat(2, [review])]) },
  {
    rule: "C2",
    issue: "all normal outcomes restart",
    saved: graph([repeat(2, [{ ...build, again: ["done"] }])]),
  },
  { rule: "C3", issue: "You cannot exhaust a Repeat", saved: impossibleExit },
  {
    rule: "C4",
    issue: "nested paths all end",
    saved: graph([plan, choose({ done: [build, choose({ done: [dropped] })] }), merge]),
  },
  {
    rule: "C5",
    issue: "only the inner Repeat has an again mark",
    saved: graph([repeat(2, [repeat(2, [tests])])]),
  },
  {
    rule: "C6",
    issue: "Together has only one empty side",
    saved: graph([
      { kind: "together", stopOthers: "never", sides: [{ name: "Empty", items: [] }] },
    ]),
  },
  {
    rule: "C3",
    issue: "a check with its own outcome",
    saved: graph([{ ...tests, outcomes: ["good"], again: [] }]),
  },
  {
    rule: "C15",
    issue: "a check that gives values",
    saved: graph([{ ...tests, again: [], gives: ["files"] }]),
  },
  {
    rule: "C15",
    issue: "a wait that gives values",
    saved: graph([{ ...waitFor("time", "10"), gives: ["files"] }]),
  },
  ...(
    [
      ["time", "tomorrow"],
      ["time", "in {minutes} minutes"],
      ["pull-request-merged", "the open one"],
      ["pull-request-merged", "the open {pr}"],
      ["pull-request-merged", "../other#12"],
      ["workflow-run", "../ci.yml"],
      ["workflow-run", "../{workflow}"],
      ["workflow-run", "ci.yml@not-a-sha"],
      ["named-checks", " \n"],
      ["named-checks", "@{head_sha}"],
      ["pull-request-merged", "{BadName}"],
      ["pull-request-merged", "{unclosed"],
    ] as const
  ).map(([signal, target]) => ({
    rule: "T6",
    issue: `a wait for ${signal} with a target nobody can look up (${target})`,
    saved: graph([
      { ...plan, gives: ["minutes", "pr", "workflow", "head_sha"] },
      waitFor(signal, target),
    ]),
  })),
  {
    rule: "C15",
    issue: "a wait target referencing a value nobody gave",
    saved: graph([waitFor("pull-request-merged", "#{pr}")]),
  },
  {
    rule: "C15",
    issue: "a wait target referencing a value from another Choose path",
    saved: graph([
      step("Pick", { outcomes: ["first", "second"] }),
      choose({
        first: [{ ...build, gives: ["pr"] }],
        second: [waitFor("pull-request-merged", "{pr}")],
      }),
    ]),
  },
  {
    rule: "C15",
    issue: "a wait target referencing a value from a sibling Together side",
    saved: graph([
      {
        kind: "together",
        stopOthers: "never",
        sides: [
          { name: "Left", items: [{ ...build, gives: ["pr"] }] },
          { name: "Right", items: [waitFor("pull-request-merged", "{pr}")] },
        ],
      },
    ]),
  },
  {
    rule: "C15",
    issue: "a wait target referencing a for-each alias after the for-each body",
    saved: graph([giveList, each, waitFor("pull-request-merged", "{piece}")]),
  },
  {
    rule: "C15",
    issue: "a step done by you that gives values",
    saved: graph([step("Ask", { gives: ["files"] })]),
  },
  { rule: "C7", issue: "again outside a Repeat", saved: graph([tests]) },
  { rule: "C8", issue: "end above another step", saved: graph([dropped, plan]) },
  {
    rule: "C9",
    issue: "recursive graph",
    saved: graph([
      step("Again", { doer: { by: "graph", graph: "example", sharesWorktree: false } }),
    ]),
  },
  {
    rule: "C10",
    issue: "reserved normal outcome",
    saved: graph([step("Ask", { outcomes: ["Failed"] })]),
  },
  { rule: "C11", issue: "only impossible paths lead to Done", saved: impossibleExit },
  {
    rule: "C12",
    issue: "shared worktree in for-each",
    saved: graph([giveList, { ...each, items: [sharedPiece] }]),
  },
  {
    rule: "C13",
    issue: "Merge in for-each",
    saved: graph([giveList, { ...each, items: [merge] }]),
  },
  {
    rule: "C14",
    issue: "retry after a failed change",
    saved: graph([repeat(2, [{ ...change, again: ["failed"] }])]),
  },
  {
    rule: "C15",
    issue: "account from another path",
    saved: graph([
      step("Pick", { outcomes: ["first", "second"] }),
      choose({
        first: [build],
        second: [
          step("Review", {
            doer: {
              by: "agent-profile",
              profile: "Reviewer",
              otherAccountThan: "Build",
              oneAtATime: false,
            },
          }),
        ],
      }),
    ]),
  },
  {
    rule: "K2",
    issue: "automatic change retries",
    saved: graph([
      step("Deploy", {
        doer: { by: "command", command: { kind: "change", text: "deploy" }, retries: 1 },
      }),
    ]),
  },
  {
    rule: "C15",
    issue: "for-each alias escapes its body",
    saved: graph([giveList, each, { ...each, over: "piece" }]),
  },
  {
    rule: "C6",
    issue: "for-each restarts an outer Repeat",
    saved: graph([giveList, repeat(2, [{ ...each, items: [tests] }])]),
  },
  {
    rule: "C6",
    issue: "end in a for-each path",
    saved: graph([giveList, { ...each, items: [build, choose({ done: [dropped] })] }]),
  },
];

describe("checkGraph", () => {
  it.each([
    buildOnePiece,
    softwareChange,
    ONE_ISSUE_GRAPH,
    {
      ...graph([giveList, { ...each, items: [piece, choose({ Done: [], Dropped: [plan] })] }]),
      name: "Build each piece in its own worktree",
    },
    {
      ...graph([
        waitFor("time", "2026-12-25T09:00:00-08:00"),
        waitFor("pull-request-merged", "https://github.com/redwood/homes/pull/12"),
        waitFor("pull-request-closed", "redwood/homes#12"),
        waitFor("workflow-run", "ci.yml"),
        waitFor("workflow-run", `ci.yml@${"a".repeat(40)}`),
        waitFor("named-checks", "lint\ntests (1, 2)"),
        waitFor("named-checks", `@${"a".repeat(40)}\n@scope/pkg\nlint`),
      ]),
      name: "Every kind of wait",
    },
    {
      ...graph([
        {
          ...plan,
          gives: ["pr", "head_sha", "workflow", "checks", "minutes", "repo"],
        },
        waitFor("time", "{minutes}"),
        waitFor("pull-request-merged", "{pr}"),
        waitFor("pull-request-closed", "#{pr}"),
        waitFor("pull-request-merged", "redwood/homes#{pr}"),
        waitFor("pull-request-merged", "https://github.com/{repo}/pull/{pr}"),
        waitFor("workflow-run", "{workflow}@{head_sha}"),
        waitFor("named-checks", "@{head_sha}\n{checks}"),
        {
          kind: "for-each",
          over: "checks",
          as: "check_name",
          stopOthers: "never",
          items: [waitFor("named-checks", "@{head_sha}\n{check_name}")],
        },
      ]),
      name: "Dynamic waits referencing earlier values and for-each entries",
    },
  ])("accepts $name", (saved) => {
    expect(checkGraph(graphSchema.parse(saved), context)).toEqual([]);
  });

  it.each(badGraphs)("reports $rule for $issue", ({ rule, saved }) => {
    const problems = checkGraph(graphSchema.parse(saved), context);
    expect(problems).toContainEqual({
      rule,
      place: expect.stringMatching(/\S/),
      reason: expect.stringMatching(/\S/),
    });
  });
});
