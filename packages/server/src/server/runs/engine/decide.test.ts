import { describe, expect, it } from "vitest";

import { graphSchema, type GraphStep, type SavedGraph } from "../graph/schema.js";
import type { Move, MoveBody, Ticket, TroubleAnswer } from "../record/moves.js";
import { detailOfRun, NOTHING_LIVE } from "../view/run-view.js";
import { decide, judgeFinish, type Action } from "./decide.js";

function graph(items: unknown[]): SavedGraph {
  return graphSchema.parse({
    format: 1,
    id: "build-one-piece",
    version: 1,
    name: "Build one piece",
    spendingLimitTokens: null,
    items,
  });
}

function agent(name: string, extra: Record<string, unknown> = {}) {
  return { kind: "step", name, doer: { by: "agent-profile", profile: name }, ...extra };
}

function check(name: string, extra: Record<string, unknown> = {}, retries = 0) {
  const command = { kind: "check", text: "npm test" };
  return { kind: "step", name, doer: { by: "command", command, retries }, ...extra };
}

const merge = {
  kind: "step",
  name: "Merge",
  doer: { by: "command", command: { kind: "action", action: "merge" } },
};

const buildOnePiece = graph([
  agent("Plan"),
  {
    kind: "repeat",
    tryLimit: 3,
    items: [
      agent("Build"),
      check("Tests", { again: ["failed"] }),
      agent("Review", { outcomes: ["approved", "changes"], again: ["changes"] }),
      {
        kind: "step",
        name: "Your review",
        doer: { by: "you" },
        outcomes: ["accept", "rework", "drop"],
        again: ["rework"],
      },
    ],
  },
  {
    kind: "choose",
    paths: [
      { outcome: "accept", items: [merge] },
      { outcome: "drop", items: [{ kind: "end", name: "Dropped" }] },
    ],
  },
]);

/** What a pretend doer does with a start: an outcome, or null to leave the step at work. */
type Play = (step: GraphStep, ticket: Ticket) => string | null;
type Answers = (place: string, outcome: string) => TroubleAnswer | null;
type Give = (step: GraphStep, ticket: Ticket, outcome: string) => Record<string, string[]>;
type StartAction = Extract<Action, { kind: "start-step" }>;

interface Pretend {
  moves: Move[];
  started: string[];
  starts: StartAction[];
  asked: Extract<Action, { kind: "ask-you" }>[];
  end: string | null;
}

const EMPTY_RESULT = { summary: "", values: {}, commit: null, attachments: [] };

/** Does what a driver would: writes each move down, then makes it, until nothing is due. */
function drive(
  saved: SavedGraph,
  play: Play,
  answers: Answers = () => null,
  from: Move[] = [],
  give: Give = (step) => valuesFor(step),
): Pretend {
  const pretend: Pretend = { moves: [...from], started: [], starts: [], asked: [], end: null };
  const write = (body: MoveBody) => {
    pretend.moves.push({ n: pretend.moves.length + 1, at: "t", ...body });
  };
  for (let round = 0; round < 200; round += 1) {
    const decision = decide(saved, pretend.moves);
    pretend.end = decision.ended;
    if (decision.ended !== null || !decision.actions.length) return pretend;
    for (const action of decision.actions) {
      if (action.kind === "record") write(action.body);
      if (action.kind === "stop-step") {
        write({ move: "closed", ticket: action.ticket, why: action.why });
      }
      if (action.kind === "ask-you") {
        pretend.asked.push(action);
        write({ move: "asked-you", place: action.place });
        const answer = answers(action.place, action.outcome);
        if (answer) write({ move: "you-answered", place: action.place, answer });
      }
      if (action.kind === "start-step") {
        pretend.started.push(`${action.step.name}#${action.ticket.try}.${action.ticket.attempt}`);
        pretend.starts.push(action);
        write({ move: "about-to-start", ticket: action.ticket });
        const outcome = play(action.step, action.ticket);
        if (outcome === null) continue;
        const result = { ...EMPTY_RESULT, values: give(action.step, action.ticket, outcome) };
        write({ move: "finished", ticket: action.ticket, outcome, result });
      }
    }
  }
  throw new Error("The pretend run did not settle.");
}

function valuesFor(step: GraphStep): Record<string, string[]> {
  return Object.fromEntries(step.gives.map((name) => [name, ["a.test.ts", "b.test.ts"]]));
}

/** The first normal outcome of every step, except where a script says otherwise. */
function scripted(script: Record<string, (string | null)[]> = {}): Play {
  const seen = new Map<string, number>();
  return (step) => {
    const turn = seen.get(step.name) ?? 0;
    seen.set(step.name, turn + 1);
    const lines = script[step.name];
    if (!lines) return firstOutcome(step);
    const line = lines[Math.min(turn, lines.length - 1)];
    return line;
  };
}

function firstOutcome(step: GraphStep): string {
  if (step.outcomes.length) return step.outcomes[0];
  if (step.doer.by !== "command") return "done";
  return step.doer.command.kind === "action" ? "merged" : "passed";
}

describe("decide", () => {
  it("carries a change from plan to merge and ends at Done", () => {
    const run = drive(buildOnePiece, scripted());
    expect(run.end).toBe("Done");
    expect(run.started).toEqual([
      "Plan#1.1",
      "Build#1.1",
      "Tests#1.1",
      "Review#1.1",
      "Your review#1.1",
      "Merge#1.1",
    ]);
  });

  it("starts the Repeat again on failing work, then asks You when the tries run out", () => {
    const failing = scripted({ Tests: ["failed"] });
    const run = drive(buildOnePiece, failing);
    expect(run.end).toBeNull();
    expect(run.started.filter((start) => start.startsWith("Tests"))).toEqual([
      "Tests#1.1",
      "Tests#2.2",
      "Tests#3.3",
    ]);
    // Rule M8: a Repeat with no Merge inside offers more tries or carrying on below.
    expect(run.asked).toMatchObject([
      { outcome: "out of tries", options: ["more-tries", "carry-on"] },
    ]);

    const more = drive(buildOnePiece, scripted({ Tests: ["passed"] }), () => null, [
      ...run.moves,
      {
        n: run.moves.length + 1,
        at: "t",
        move: "you-answered",
        place: run.asked[0].place,
        answer: { choice: "more-tries", added: 2 },
      },
    ]);
    expect(more.started[0]).toBe("Build#4.4");
    expect(more.end).toBe("Done");
  });

  it("gives You a fresh first try when You send work back", () => {
    const play = scripted({
      Tests: ["failed", "failed", "passed"],
      "Your review": ["rework", "accept"],
    });
    const run = drive(buildOnePiece, play);
    expect(run.end).toBe("Done");
    expect(run.started.filter((start) => start.startsWith("Build"))).toEqual([
      "Build#1.1",
      "Build#2.2",
      "Build#3.3",
      "Build#1.4",
    ]);
  });

  it("ends at the named end when You drop the work, and merges nothing", () => {
    const run = drive(buildOnePiece, scripted({ "Your review": ["drop"] }));
    expect(run.end).toBe("Dropped");
    expect(run.started).not.toContain("Merge#1.1");
  });

  it("reaches the same end when rebuilt from the record after every move", () => {
    const script = { Tests: ["failed", "passed"], Review: ["changes", "approved"] };
    const whole = drive(buildOnePiece, scripted(script));
    expect(whole.end).toBe("Done");
    for (let cut = 0; cut <= whole.moves.length; cut += 1) {
      const record = whole.moves.slice(0, cut);
      const again = decide(buildOnePiece, record);
      const openPlaces = new Set(again.open.map((ticket) => ticket.place));
      const restarts = again.actions.filter(
        (action) => action.kind === "start-step" && openPlaces.has(action.ticket.place),
      );
      expect(restarts).toEqual([]);
      expect(decide(buildOnePiece, record)).toEqual(again);
    }
  });

  it("accepts a finish once, returns the same result the second time, and refuses the rest", () => {
    const run = drive(buildOnePiece, scripted({ Review: [null] }));
    const ticket = decide(buildOnePiece, run.moves).open[0];
    const call = { ticket, outcome: "approved", result: EMPTY_RESULT };

    const first = judgeFinish(buildOnePiece, run.moves, call);
    expect(first.kind).toBe("accepted");
    expect(judgeFinish(buildOnePiece, run.moves, { ...call, outcome: "failed" }).kind).toBe(
      "refused",
    );
    if (first.kind !== "accepted") return;
    const finished: Move = { n: run.moves.length + 1, at: "t", ...first.body };
    const second = judgeFinish(buildOnePiece, [...run.moves, finished], {
      ...call,
      outcome: "changes",
    });
    expect(second).toEqual({ kind: "already", finished });
    const never = { ...call, ticket: { ...ticket, attempt: 9 } };
    expect(judgeFinish(buildOnePiece, run.moves, never).kind).toBe("refused");
  });

  it("stops the step at work, starts nothing more, and ends at Stopped", () => {
    const run = drive(buildOnePiece, scripted({ Build: [null] }));
    const stopped = drive(buildOnePiece, scripted(), () => null, [
      ...run.moves,
      { n: run.moves.length + 1, at: "t", move: "stop-pressed" },
    ]);
    expect(stopped.end).toBe("Stopped");
    expect(stopped.started).toEqual([]);
    const closed = stopped.moves.filter((move) => move.move === "closed");
    expect(closed).toHaveLength(1);
    const ticket = closed[0].move === "closed" ? closed[0].ticket : null;
    expect(ticket).not.toBeNull();
    if (!ticket) return;
    const late = judgeFinish(buildOnePiece, stopped.moves, {
      ticket,
      outcome: "done",
      result: EMPTY_RESULT,
    });
    expect(late.kind).toBe("refused");
  });

  it.each([
    { finishes: "done", follows: { kind: "start-step" } },
    { finishes: "failed", follows: { kind: "ask-you", outcome: "failed" } },
    { finishes: "done", only: true, follows: { kind: "record", body: { move: "ended" } } },
  ])(
    "does nothing about a result while paused, and after Resume $follows.kind",
    ({ finishes, only, follows }) => {
      const saved = only ? graph([agent("Plan")]) : buildOnePiece;
      const run = drive(saved, scripted({ Plan: [null] }));
      const ticket = run.moves[0].move === "about-to-start" ? run.moves[0].ticket : null;
      if (!ticket) throw new Error("Plan did not start.");
      const by = { kind: "owner" } as const;
      const paused: Move[] = [
        ...run.moves,
        { n: 2, at: "t", move: "paused", by },
        { n: 3, at: "t", move: "finished", ticket, outcome: finishes, result: EMPTY_RESULT },
      ];
      expect(decide(saved, paused)).toEqual({ ended: null, actions: [], open: [] });
      const resumed: Move[] = [...paused, { n: 4, at: "t", move: "resumed", by }];
      expect(decide(saved, resumed).actions).toMatchObject([follows]);
      // Stop reaches a paused run.
      const stopped: Move[] = [...paused, { n: 4, at: "t", move: "stop-pressed" }];
      expect(decide(saved, stopped).actions).toMatchObject([
        { kind: "record", body: { move: "ended", end: "Stopped" } },
      ]);
    },
  );

  it("runs a flaky check again by itself before the failure counts", () => {
    const flaky = graph([agent("Build"), check("Tests", {}, 2), agent("Report")]);
    const run = drive(flaky, scripted({ Tests: ["failed", "failed", "passed"] }));
    expect(run.end).toBe("Done");
    expect(run.started).toEqual(["Build#1.1", "Tests#1.1", "Tests#1.2", "Tests#1.3", "Report#1.1"]);

    const broken = drive(flaky, scripted({ Tests: ["failed"] }));
    expect(broken.started.filter((start) => start.startsWith("Tests"))).toHaveLength(3);
    expect(broken.asked).toMatchObject([{ outcome: "failed", options: ["redo", "carry-on"] }]);
  });

  const reviews = {
    kind: "together",
    sides: [
      { name: "correctness", items: [agent("Review correctness")] },
      { name: "security", items: [check("Scan")] },
    ],
  };

  it("lets the other side finish when one side has trouble, then asks You about that side", () => {
    const together = graph([reviews, agent("Verify findings")]);
    const run = drive(together, scripted({ Scan: ["failed"] }));
    expect(run.started).toEqual(["Review correctness#1.1", "Scan#1.1"]);
    expect(run.asked).toMatchObject([{ outcome: "failed", options: ["redo", "skip-side"] }]);

    const skipped = drive(together, scripted(), () => null, [
      ...run.moves,
      {
        n: run.moves.length + 1,
        at: "t",
        move: "you-answered",
        place: run.asked[0].place,
        answer: { choice: "skip-side" },
      },
    ]);
    expect(skipped.started).toEqual(["Verify findings#1.1"]);
    expect(skipped.end).toBe("Done");
  });

  it("picks the best of several: the first side to finish stops the others, then a judge runs", () => {
    const race = graph([
      {
        kind: "together",
        stopOthers: "on-first-finish",
        sides: [
          { name: "a", items: [agent("Builder A")] },
          { name: "b", items: [agent("Builder B")] },
          { name: "c", items: [agent("Builder C")] },
        ],
      },
      agent("Judge"),
    ]);
    const run = drive(race, scripted({ "Builder B": [null], "Builder C": [null] }));
    expect(run.end).toBe("Done");
    expect(run.started).toEqual(["Builder A#1.1", "Builder B#1.1", "Builder C#1.1", "Judge#1.1"]);
    const closed = run.moves.filter((move) => move.move === "closed");
    expect(closed).toHaveLength(2);
    expect(closed.every((move) => move.move === "closed" && move.why === "stop-others")).toBe(true);
  });

  it("starts one side for each entry a step found while the run worked", () => {
    const perTest = graph([
      agent("Find failing tests", { gives: ["failing"] }),
      { kind: "for-each", over: "failing", as: "test", items: [agent("Fix one test")] },
      check("All tests"),
    ]);
    const bound: string[] = [];
    const run = drive(perTest, (step) => firstOutcome(step));
    for (const move of run.moves) {
      if (move.move !== "about-to-start") continue;
      const before = run.moves.slice(0, move.n - 1);
      const start = decide(perTest, before).actions.find(
        (action) => action.kind === "start-step" && action.ticket.place === move.ticket.place,
      );
      if (start?.kind === "start-step" && start.step.name === "Fix one test") {
        bound.push(`${start.given.values.test}`);
      }
    }
    expect(bound).toEqual(["a.test.ts", "b.test.ts"]);
    expect(run.end).toBe("Done");
  });
  // The cases below each pin down a fault an independent review found in the first version.

  it("keeps the values of one entry apart from the values of the entry beside it", () => {
    const nested = graph([
      agent("Find files", { gives: ["files"] }),
      {
        kind: "for-each",
        over: "files",
        as: "file",
        items: [
          agent("Find tests", { gives: ["tests"] }),
          { kind: "for-each", over: "tests", as: "test", items: [agent("Run test")] },
        ],
      },
    ]);
    const run = drive(nested, scripted(), undefined, [], (step, ticket) => {
      if (step.name === "Find files") return { files: ["a", "b"] };
      if (step.name === "Find tests")
        return { tests: ticket.place.includes("e:0") ? ["ax"] : ["by"] };
      return {};
    });
    const fixed = run.moves.flatMap((move) =>
      move.move === "entries-fixed" ? [[move.forEach, move.entries]] : [],
    );
    expect(fixed).toEqual([
      ["1", ["a", "b"]],
      ["1.e:0.1", ["ax"]],
      ["1.e:1.1", ["by"]],
    ]);
    expect(run.end).toBe("Done");
  });

  it("gives a new try of a Repeat no value from the try before", () => {
    const listed = graph([
      {
        kind: "repeat",
        tryLimit: 2,
        items: [
          agent("List files", { gives: ["files"] }),
          { kind: "for-each", over: "files", as: "file", items: [agent("Work")] },
          check("Verify", { again: ["failed"] }),
        ],
      },
    ]);
    const run = drive(
      listed,
      scripted({ "List files": ["done", "failed"], Verify: ["failed"] }),
      (place) => (place === "0.0" ? { choice: "carry-on", path: null } : null),
      [],
      (_step, _ticket, outcome) => (outcome === "done" ? { files: ["old"] } : {}),
    );
    const fixed = run.moves.flatMap((move) =>
      move.move === "entries-fixed" ? [move.entries] : [],
    );
    expect(fixed).toEqual([["old"], []]);
    expect(run.started.filter((start) => start.startsWith("Work"))).toEqual(["Work#1.1"]);
  });

  it("goes on waiting when the record holds an answer the question did not offer", () => {
    const at = { place: "0", try: 1, attempt: 1 };
    const failedThenCarriedOn = (saved: SavedGraph) =>
      decide(saved, [
        { n: 1, at: "t", move: "about-to-start", ticket: at },
        { n: 2, at: "t", move: "finished", ticket: at, outcome: "failed", result: EMPTY_RESULT },
        { n: 3, at: "t", move: "asked-you", place: "0" },
        {
          n: 4,
          at: "t",
          move: "you-answered",
          place: "0",
          answer: { choice: "carry-on", path: null },
        },
      ]);

    // Rule W8: nobody carries on past a Merge that did not merge.
    expect(failedThenCarriedOn(graph([merge]))).toMatchObject({ ended: null, actions: [] });

    // Rule M8: with a Choose below, carrying on means picking one of its paths.
    const chosen = graph([
      agent("Review", { outcomes: ["approve", "reject"] }),
      {
        kind: "choose",
        paths: [
          { outcome: "approve", items: [merge] },
          { outcome: "reject", items: [{ kind: "end", name: "Dropped" }] },
        ],
      },
    ]);
    expect(failedThenCarriedOn(chosen)).toMatchObject({ ended: null, actions: [] });
  });

  it("keeps a redo You asked for when another side still has trouble", () => {
    const both = graph([
      {
        kind: "together",
        stopOthers: "on-trouble",
        sides: [
          { name: "a", items: [check("A")] },
          { name: "b", items: [check("B")] },
        ],
      },
    ]);
    const run = drive(both, scripted({ A: ["failed", "passed"], B: ["failed"] }), (place) =>
      place === "0.s:0.0" ? { choice: "redo" } : null,
    );
    expect(run.moves.some((move) => move.move === "side-stopped")).toBe(false);
    expect(run.started).toEqual(["A#1.1", "B#1.1", "A#1.2"]);
  });

  it("hands the findings that restarted an outer Repeat to the first step of an inner one", () => {
    const nested = graph([
      {
        kind: "repeat",
        tryLimit: 2,
        items: [
          { kind: "repeat", tryLimit: 2, items: [check("Build", { again: ["failed"] })] },
          check("Review", { again: ["failed"] }),
        ],
      },
    ]);
    const run = drive(nested, scripted({ Review: ["failed", "passed"] }));
    expect(run.end).toBe("Done");
    const builds = run.starts.filter((start) => start.step.name === "Build");
    expect(builds.map((start) => start.given.againResult?.outcome ?? null)).toEqual([
      null,
      "failed",
    ]);
  });

  it("tells the step below a Together which side gave no result", () => {
    const together = graph([reviews, agent("Verify findings")]);
    const run = drive(together, scripted({ Scan: ["failed"] }), () => ({ choice: "skip-side" }));
    const verify = run.starts.find((start) => start.step.name === "Verify findings");
    expect(verify?.given.lastResults).toHaveLength(1);
    expect(verify?.given.sidesWithout).toEqual([{ side: "0.s:1", why: "skipped" }]);
  });

  it("offers to carry on past a Repeat whose Merge did merge in the last try", () => {
    const merged = graph([
      { kind: "repeat", tryLimit: 1, items: [merge, check("Verify", { again: ["failed"] })] },
    ]);
    const run = drive(merged, scripted({ Verify: ["failed"] }));
    expect(run.asked).toMatchObject([
      { outcome: "out of tries", options: ["more-tries", "carry-on"] },
    ]);

    const notMerged = drive(merged, scripted({ Merge: ["failed"] }));
    expect(notMerged.asked).toMatchObject([{ outcome: "failed", options: ["redo"] }]);
  });

  it("refuses a finish that leaves out a value the step must give, whatever its name", () => {
    const named = graph([agent("Find", { gives: ["constructor"] })]);
    const ticket = { place: "0", try: 1, attempt: 1 };
    const verdict = judgeFinish(named, [{ n: 1, at: "t", move: "about-to-start", ticket }], {
      ticket,
      outcome: "done",
      result: EMPTY_RESULT,
    });
    expect(verdict.kind).toBe("refused");
  });
});

describe("the run as an app shows it", () => {
  const reviews = {
    kind: "together",
    sides: [
      { name: "correctness", items: [agent("Review correctness")] },
      { name: "security", items: [check("Scan")] },
    ],
  };
  const waitsForRoom = { ...NOTHING_LIVE, isWaitingForRoom: () => true };

  it.each([
    {
      name: "a Repeat on its second try: what it did before counts no more",
      saved: buildOnePiece,
      script: { Tests: ["failed", null] },
      state: "working",
      shown: {
        "0": { name: "Plan", state: "done", outcome: "done" },
        "1": { kind: "repeat", try: 2, tryLimit: 3 },
        "1.0": { name: "Build", state: "done", try: 2, attempt: 2, parentId: "1" },
        "1.1": { name: "Tests", state: "at-work", try: 2, attempt: 2 },
        "1.2": { name: "Review", state: "not-started" },
        "2.p:0": { kind: "path", name: "accept", parentId: "2" },
        "2.p:0.0": { name: "Merge", state: "not-started" },
      },
    },
    {
      name: "a Together with one side failed and one still at work",
      saved: graph([reviews, agent("Verify findings")]),
      script: { "Review correctness": [null], Scan: ["failed"] },
      state: "working",
      shown: {
        "0.s:0": { kind: "side", name: "correctness", parentId: "0" },
        "0.s:0.0": { state: "at-work", doer: { by: "profile", name: "Review correctness" } },
        "0.s:1.0": {
          state: "failed",
          outcome: "failed",
          doer: { by: "command", name: "npm test" },
        },
        "1": { state: "not-started" },
      },
    },
    {
      name: "the same Together once the owner is asked about the failed side",
      saved: graph([reviews, agent("Verify findings")]),
      script: { Scan: ["failed"] },
      state: "needs-input",
      shown: {
        "0.s:0.0": { state: "done" },
        "0.s:1.0": { state: "failed", needsInput: true },
      },
    },
    {
      name: "a step waiting on the owner",
      saved: buildOnePiece,
      script: { "Your review": [null] },
      state: "needs-input",
      shown: { "1.3": { name: "Your review", state: "needs-input", needsInput: true } },
    },
    {
      name: "the path a Choose took, and the end it led to",
      saved: buildOnePiece,
      script: { "Your review": ["drop"] },
      state: "ended",
      shown: {
        "2.p:0": { taken: false },
        "2.p:1": { taken: true },
        "2.p:1.0": { kind: "end", name: "Dropped" },
      },
    },
    {
      name: "a step that waits for room",
      saved: buildOnePiece,
      script: { Plan: [null] },
      live: waitsForRoom,
      state: "working",
      shown: { "0": { state: "waiting-for-room" } },
    },
  ])("shows $name", ({ saved, script, state, shown, live = NOTHING_LIVE }) => {
    const { moves } = drive(saved, scripted(script));
    const start = {
      format: 1 as const,
      runId: "run-1",
      startedAt: "t",
      request: "Fix the login page",
      directory: "/work",
      fromCommit: null,
      startedBy: { agentId: "starter" },
      inner: null,
      graph: { id: saved.id, version: saved.version },
      spendingLimitTokens: null,
    };
    const run = detailOfRun({ graph: saved, start, moves, live });
    expect(run.state).toBe(state);
    expect(Object.fromEntries(run.nodes.map((node) => [node.id, node]))).toMatchObject(shown);
  });
});
