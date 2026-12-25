import type { GraphStep, SavedGraph, StepDoer } from "./engine";

export const FACTORY_ONE_ISSUE_ID = "factory-one-issue";

const agent: StepDoer = {
  by: "agent-profile",
  profile: "shared-profile/claude/starter",
  otherAccountThan: null,
  oneAtATime: false,
};

function step(name: string, doer: StepDoer, rest: Partial<GraphStep> = {}): GraphStep {
  return {
    kind: "step",
    name,
    brief: "",
    doer,
    outcomes: [],
    again: [],
    timeLimitMinutes: null,
    gives: [],
    ...rest,
  };
}

function check(name: string, text: string, again: string[] = []): GraphStep {
  const command = { kind: "check" as const, text, heavy: false };
  return step(name, { by: "command", command, retries: 0 }, { again });
}

/**
 * The fixed order Lean Factory takes one issue through, drawn as a flow. Factory does not read
 * it. The task board places Factory's issues by these step names, so keep them.
 */
export const FACTORY_ONE_ISSUE: SavedGraph = {
  format: 1,
  id: FACTORY_ONE_ISSUE_ID,
  version: 1,
  name: "Factory: one issue",
  changesFiles: true,
  spendingLimitTokens: null,
  items: [
    step("Plan", agent, {
      brief:
        "Read the issue and the code it touches. Write a short plan: what changes, how it is tested, and what is left out.",
    }),
    {
      kind: "repeat",
      tryLimit: 3,
      items: [
        step("Build", agent, {
          brief:
            "Follow the plan and open a pull request. If the checks, the reviewer or the acceptance sent it back, repair what they found on the same pull request.",
        }),
        step(
          "Checks",
          {
            by: "command",
            command: {
              kind: "wait",
              signal: "named-checks",
              target: "Required checks on the pull request",
            },
            retries: 0,
          },
          { again: ["failed"] },
        ),
        step(
          "Review",
          { ...agent, otherAccountThan: "Build" },
          {
            brief:
              "Read the pull request as somebody who did not write it. Approve it, or say what has to change.",
            outcomes: ["approved", "changes needed"],
            again: ["changes needed"],
          },
        ),
        step("Accept", agent, {
          brief:
            "Compare the reviewed pull request with the issue. Accept it when it does what was asked, or send it back with what is missing.",
          outcomes: ["accepted", "sent back"],
          again: ["sent back"],
        }),
      ],
    },
    step("Merge", { by: "command", command: { kind: "action", action: "merge" }, retries: 0 }),
  ],
};

const GUIDE =
  "Read docs/graph-engine.md at the top of this repository (find the top with `git rev-parse --show-toplevel`).";

const ALL_SHAPES: SavedGraph = {
  format: 1,
  id: "demo-all-shapes",
  version: 1,
  name: "Demo: plan, write side by side, check, your choice",
  changesFiles: true,
  spendingLimitTokens: null,
  items: [
    step("Plan the sections", agent, {
      brief: `You are the first step of a demonstration run the owner is watching. ${GUIDE} Choose exactly three short topics from it that an owner would most want explained, each a lowercase word or two joined by hyphens (for example how-a-run-works). Create an empty folder named sections in your current directory if it is missing. Change no other file. Finish your step with the outcome done and the value sections set to the list of your three topics.`,
      timeLimitMinutes: 15,
      gives: ["sections"],
    }),
    {
      kind: "for-each",
      over: "sections",
      as: "section",
      stopOthers: "never",
      items: [
        step("Write one section", agent, {
          brief: `You are one of several steps working side by side in a demonstration run. Your topic is the value named section that this brief gives you. ${GUIDE} Write at most five plain, short lines about your topic for the owner, to a file named sections/<your topic>.md in your current directory. Write only that one file. Finish your step with the outcome done.`,
          timeLimitMinutes: 15,
        }),
      ],
    },
    {
      kind: "together",
      stopOthers: "never",
      sides: [
        {
          name: "Count",
          items: [check("Three sections exist", 'test "$(ls sections/*.md | wc -l)" -eq 3')],
        },
        {
          name: "Length",
          items: [check("Sections are short", 'test "$(cat sections/*.md | wc -l)" -le 24')],
        },
      ],
    },
    step(
      "Your choice",
      { by: "you" },
      {
        brief:
          "Three short sections were written side by side and checked. Read them in the run's folder under sections. Publish them as one note, or drop them.",
        outcomes: ["publish", "drop"],
      },
    ),
    {
      kind: "choose",
      paths: [
        {
          outcome: "publish",
          items: [
            step("Join the sections", agent, {
              brief:
                "Join every file under sections in your current directory, in name order, into one file named demo-note.md in your current directory, each under a short heading. Change no other file. Finish your step with the outcome done.",
              timeLimitMinutes: 15,
            }),
            check("Note exists", "test -s demo-note.md"),
          ],
        },
        { outcome: "drop", items: [{ kind: "end", name: "Dropped" }] },
      ],
    },
  ],
};

const GUIDED_FIRST_RUN: SavedGraph = {
  format: 1,
  id: "guided-first-run",
  version: 1,
  name: "Guided first run: a short note, checked, then your review",
  changesFiles: true,
  spendingLimitTokens: null,
  items: [
    {
      kind: "repeat",
      tryLimit: 3,
      items: [
        step("Draft the note", agent, {
          brief: `${GUIDE} Write a plain summary of what the graph engine does today, for the owner, in at most 10 short lines, to a file named first-run-note.md in your current directory. If first-run-note.md already exists, the owner sent it back: rewrite it to be shorter and plainer. Do not edit any other file, do not commit, and do not start other agents. Finish your step with the outcome done.`,
          timeLimitMinutes: 20,
        }),
        check(
          "Note is there and short",
          'test -s first-run-note.md && test "$(wc -l < first-run-note.md)" -le 12',
          ["failed"],
        ),
        step(
          "Your review",
          { by: "you" },
          {
            brief:
              "Read first-run-note.md in the run's folder. Approve it to end the run, or send it back for a shorter, plainer rewrite.",
            outcomes: ["approve", "send back"],
            again: ["send back"],
          },
        ),
      ],
    },
  ],
};

/** The flows a new user finds. Each counts as version 1 of a flow of its own. */
export const STARTER_FLOWS: readonly SavedGraph[] = [
  FACTORY_ONE_ISSUE,
  ALL_SHAPES,
  GUIDED_FIRST_RUN,
];
