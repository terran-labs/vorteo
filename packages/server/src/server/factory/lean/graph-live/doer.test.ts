import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { stepAt } from "../../../runs/engine/decide.js";
import { createRunDriver, type RunDriver, type StepToStart } from "../../../runs/engine/driver.js";
import { stepsWithoutDoer } from "../../../runs/ports/router.js";
import type { MoveBody, RunStart, StepResult } from "../../../runs/record/moves.js";
import { createRunRecordStore, type RunRecordStore } from "../../../runs/record/store.js";
import { ONE_ISSUE_GRAPH, type OneIssueStep } from "../practice/one-issue.js";
import {
  at,
  builds,
  checks,
  go,
  issue,
  plans,
  SENSITIVE,
} from "../practice/test-utils/made-up-issue.js";
import { createFactoryActions, type FactoryActionsOptions } from "./doer.js";
import { HEAD, liveIssue, MERGE, NEXT } from "./test-utils/live-issue.js";

const REPOSITORY = "owner/repo";
const RUN = "run-1";
const PLANNED = ["src/login.ts"];
const start: RunStart = {
  format: 1,
  runId: RUN,
  startedAt: at,
  request: "Fix the login page",
  directory: "/work",
  fromCommit: null,
  startedBy: { agentId: "agent-1" },
  inner: null,
  graph: { id: ONE_ISSUE_GRAPH.id, version: ONE_ISSUE_GRAPH.version },
  spendingLimitTokens: null,
  workItem: { kind: "issue", repository: "Owner/Repo", number: issue },
};
const RESULT: StepResult = { summary: "", values: {}, commit: null, attachments: [] };

let home: string;
let store: RunRecordStore;
beforeEach(async () => {
  home = await mkdtemp(path.join(os.tmpdir(), "paseo-factory-actions-"));
  store = createRunRecordStore({ home, now: () => new Date(at) });
});
afterEach(async () => {
  await rm(home, { recursive: true, force: true });
});

/** The engine writes every move to disk, which takes longer on a busy computer. */
function soon(check: () => void): Promise<void> {
  return vi.waitFor(check, { timeout: 10_000, interval: 5 });
}

/** The doer with a clock of its own. A first look is made at once, and the others on request. */
function doerFor(
  live: ReturnType<typeof liveIssue>,
  options: Pick<FactoryActionsOptions, "report"> & Partial<FactoryActionsOptions>,
) {
  const later: (() => void)[] = [];
  const looks = { planned: 0 };
  const clock = { now: 0 };
  const problems: unknown[] = [];
  const actions = createFactoryActions({
    ports: live.ports,
    repository: REPOSITORY,
    store,
    loadGraph: async () => ONE_ISSUE_GRAPH,
    limitEnd: async () => Infinity,
    now: () => clock.now,
    schedule(delayMs, work) {
      looks.planned += 1;
      let isOff = false;
      const run = () => {
        if (!isOff) work();
      };
      if (delayMs) later.push(run);
      else queueMicrotask(run);
      return () => (isOff = true);
    },
    onProblem: (_runId, error) => problems.push(error),
    ...options,
  });
  /** Lets the time pass until the doer looks again. */
  async function lookAgain() {
    await soon(() => expect(later.length).toBeGreaterThan(0));
    for (const look of later.splice(0)) look();
  }
  return { actions, clock, problems, looks, later, lookAgain };
}

describe("a run of one issue", () => {
  type Turn = [outcome: string, does?: () => void, result?: Partial<StepResult>];

  /** The real engine on the real graph. Agents take their turns from the script. */
  function runOf(
    live: ReturnType<typeof liveIssue>,
    script: Partial<Record<OneIssueStep, Turn[]>>,
    options: Partial<FactoryActionsOptions> = {},
  ) {
    const took: string[] = [];
    const ends: string[] = [];
    const report: Pick<RunDriver, "finish" | "trouble"> = {
      finish: (runId, call) => driver.finish(runId, call),
      trouble: (...call) => driver.trouble(...call),
    };
    const doer = doerFor(live, { report, ...options });
    async function playAgent({ run, ticket, step }: StepToStart) {
      const turn = Object.entries(script)
        .find(([name]) => name === step.name)?.[1]
        .shift();
      if (!turn) throw new Error(`${step.name} has no turn left.`);
      const [outcome, does, result] = turn;
      does?.();
      await driver.finish(run.runId, { ticket, outcome, result: { ...RESULT, ...result } });
    }
    const driver = createRunDriver({
      store,
      ports: {
        loadGraph: async () => ONE_ISSUE_GRAPH,
        async startStep(input) {
          const { doer: by, name } = input.step;
          took.push(name);
          if (by.by === "command") return doer.actions.start(input);
          queueMicrotask(() => void playAgent(input).catch((error) => doer.problems.push(error)));
          return { kind: "thread", agentId: name };
        },
        stopStep: (stop) => doer.actions.stop(stop),
        askYou: async ({ outcome }) => void ends.push(`asked: ${outcome}`),
        checkStep: (check) => doer.actions.check(check),
        runEnded: async (_run, end) => void ends.push(end),
      },
    });
    return { ...doer, driver, took, ends };
  }

  const builtAs = (live: ReturnType<typeof liveIssue>, head: string, files = PLANNED): Turn => [
    "done",
    () => live.world.happens(builds(head, files)),
    { commit: head },
  ];

  it("goes from the plan to the merge, and round again for a newer commit", async () => {
    const live = liveIssue();
    const { world } = live;
    const planned: Turn = [
      "ready",
      () => world.happens(plans("plan-1", PLANNED)),
      { values: { files: PLANNED } },
    ];
    const run = runOf(live, {
      Plan: [["ready", undefined, { values: { files: PLANNED } }], planned],
      Build: [builtAs(live, HEAD), builtAs(live, NEXT, [...PLANNED, SENSITIVE])],
      // What a Reviewer says of commits does not move the run to another one.
      Review: [
        ["approved", undefined, { commit: MERGE }],
        ["approved", undefined, { commit: HEAD }],
      ],
      "Security review": [["approved"]],
      Accept: [["accepted", () => world.happens(builds(NEXT), checks("passing"))], ["accepted"]],
    });
    await run.driver.start(start);
    // The checks of each commit take their time.
    for (const head of [HEAD, NEXT]) {
      await run.lookAgain();
      expect(world.made.facts.pulls[0].head).toBe(head);
      world.happens(checks("passing"));
      await run.lookAgain();
    }
    await soon(() => expect(run.ends).toEqual(["Done"]));
    expect(run.problems).toEqual([]);
    const plan = ["Plan", "Clear to build"];
    const build = ["Build", "Checks", "Review", "Checks after review", "Sensitive files"];
    const merge = ["Existing tests", "Accept", "Merge"];
    const [first, second] = [build.concat(merge), build.concat("Security review", merge)];
    expect(run.took).toEqual(plan.concat(plan, first, second));
    expect(world.submitted).toEqual([NEXT]);
    expect(world.recorded).toEqual([`#${issue} ${NEXT} ${MERGE}`]);
  });

  it("runs out of time without waiting for itself", async () => {
    const live = liveIssue(plans("plan-1"), go);
    const planned: Turn = ["ready", undefined, { values: { files: PLANNED } }];
    const script = { Plan: [planned], Build: [builtAs(live, HEAD)] };
    const run = runOf(live, script, { limitEnd: async () => 90_000 });
    await run.driver.start(start);
    for (const now of [89_999, 90_000]) {
      await soon(() => expect(run.later).toHaveLength(1));
      run.clock.now = now;
      await run.lookAgain();
    }
    await soon(() => expect(run.ends).toEqual(["asked: timed out"]));
    await run.driver.settled(RUN);
    expect(run.later).toEqual([]);
  });
});

describe("one step", () => {
  const PLACES = { Checks: "1.1", "Sensitive files": "1.4", Merge: "1.10" };
  const ready = [plans("plan-1"), go, builds(HEAD), checks("passing")];

  /** The step in a run where that commit has passed the checks before the review. */
  async function begun(name: keyof typeof PLACES, commit: string | null = HEAD) {
    const step = stepAt(ONE_ISSUE_GRAPH, PLACES[name]);
    if (step?.name !== name) throw new Error(`${name} has moved in the graph.`);
    const ticket = (place: string) => ({ place, try: 1, attempt: 1 });
    const passed = { ticket: ticket(PLACES.Checks), result: { ...RESULT, commit } };
    const move: MoveBody = { move: "finished", outcome: "passed", ...passed };
    await store.create(start);
    if (commit) await store.append(RUN, move);
    const nothing = { sidesWithout: [], againResult: null, values: {}, outcomes: step.outcomes };
    const given = { ...nothing, lastResults: [{ n: 1, at, ...move }] };
    return { run: start, ticket: ticket(PLACES[name]), step, given };
  }

  /** Tells what it finds to nobody but the test. `answers` are the run's first ones to a finish. */
  function alone(live: ReturnType<typeof liveIssue>, answers: ("throws" | "refuses")[] = []) {
    const said: string[] = [];
    const doer = doerFor(live, {
      report: {
        async finish(_runId, { ticket, outcome, result }) {
          const answer = answers.shift();
          if (answer === "throws") throw new Error("The disk is full.");
          if (answer === "refuses") return { kind: "refused", reason: "It has no such outcome." };
          said.push(outcome);
          return { kind: "accepted", body: { move: "finished", ticket, outcome, result } };
        },
        trouble: async (_runId, _ticket, outcome, summary) => {
          said.push(`${outcome}: ${summary}`);
        },
      },
    });
    return { ...doer, said };
  }

  function gate() {
    let open = () => {};
    const opened = new Promise<void>((resolve) => (open = resolve));
    return { open, opened };
  }

  it("merges once, however often it is begun and whatever could not be written down", async () => {
    const live = liveIssue(...ready);
    const { recordMerge } = live.ports;
    let fails = true;
    live.ports.recordMerge = async (...merge) => {
      if (fails) throw new Error("The disk is full.");
      await recordMerge(...merge);
    };
    const { actions, lookAgain, said, problems } = alone(live);
    const input = await begun("Merge");
    actions.start(input);
    actions.start(input);
    await soon(() => expect(problems).toHaveLength(1));
    expect(said).toEqual([]);
    fails = false;
    await lookAgain();
    await soon(() => expect(said).toEqual(["merged"]));
    // After a restart the engine asks for the same step again.
    const after = alone(live);
    await after.actions.check({ ...input, link: { kind: "command" } });
    await soon(() => expect(after.said).toEqual(["merged"]));
    expect(live.world.submitted).toEqual([HEAD]);
  });

  it("tells the run again when that failed, and says so when the run refuses it", async () => {
    const live = liveIssue(...ready);
    const { actions, lookAgain, said, problems } = alone(live, ["throws", "refuses"]);
    actions.start(await begun("Merge"));
    await soon(() => expect(problems).toHaveLength(1));
    expect(said).toEqual([]);
    await lookAgain();
    await soon(() => expect(said).toEqual(["failed: It has no such outcome."]));
    expect(live.world.submitted).toEqual([HEAD]);
  });

  it("makes no merge after a stop, and lets one that was handed over end", async () => {
    const input = await begun("Merge");
    const early = liveIssue(...ready);
    const approval = gate();
    const { mergeGate } = early.ports;
    early.ports.mergeGate = {
      ...mergeGate,
      async evaluate(number) {
        await approval.opened;
        return mergeGate.evaluate(number);
      },
    };
    const first = alone(early);
    first.actions.start(input);
    const stopped = first.actions.stop({ ...input, link: null, why: "stop" });
    approval.open();
    await stopped;
    expect(early.world.submitted).toEqual([]);

    const late = liveIssue(...ready);
    const submission = gate();
    const { submit } = late.gateDeps;
    const reached = gate();
    late.gateDeps.submit = async (target) => {
      reached.open();
      await submission.opened;
      return submit(target);
    };
    const second = alone(late);
    second.actions.start(input);
    await reached.opened;
    const closing = second.actions.close();
    submission.open();
    await closing;
    expect(late.world.recorded).toEqual([`#${issue} ${HEAD} ${MERGE}`]);
    second.actions.start(input);
    expect([first.looks.planned, second.looks.planned]).toEqual([1, 1]);
    expect(first.said.concat(second.said)).toEqual([]);
  });

  it("asks again for an hour before it gives up", async () => {
    const live = liveIssue(...ready);
    live.ports.readFacts = () => Promise.reject(new Error("GitHub is down."));
    const { actions, clock, lookAgain, said, problems } = alone(live);
    actions.start(await begun("Checks"));
    await soon(() => expect(problems).toHaveLength(1));
    clock.now = 60 * 60_000 - 1;
    await lookAgain();
    await soon(() => expect(problems).toHaveLength(2));
    expect(said).toEqual([]);
    clock.now += 1;
    await lookAgain();
    await soon(() => expect(said).toEqual([expect.stringMatching(/^failed: .*is down/u)]));
  });

  it("fails where the graph has no way on from a newer commit", async () => {
    const { actions, said } = alone(liveIssue(...ready, builds(NEXT)));
    actions.start(await begun("Sensitive files"));
    await soon(() => expect(said).toEqual([expect.stringMatching(`^failed: .*${NEXT}.*${HEAD}`)]));
  });

  it.each<[name: keyof typeof PLACES, commit: string | null]>([
    ["Checks", null],
    ["Checks", HEAD.slice(0, 7)],
    ["Merge", null],
  ])("fails when no step has named the commit: %s", async (name, commit) => {
    const live = liveIssue(...ready);
    const { actions, said } = alone(live);
    actions.start(await begun(name, commit));
    await soon(() => expect(said).toEqual([expect.stringMatching(/^failed: No earlier/u)]));
    expect(live.world.submitted).toEqual([]);
  });

  it("does nothing for a run that does not hold an issue of the project", async () => {
    const { actions } = alone(liveIssue(...ready));
    const input = await begun("Merge");
    const { workItem: _none, ...withoutIssue } = start;
    const elsewhere = { kind: "issue" as const, repository: "owner/other", number: issue };
    for (const run of [withoutIssue, { ...start, workItem: elsewhere }]) {
      expect(() => actions.start({ ...input, run })).toThrow(/holds an issue of owner\/repo/u);
    }
    const agent = stepAt(ONE_ISSUE_GRAPH, "1.0");
    expect(() => actions.start({ ...input, step: agent! })).toThrow(TypeError);
  });

  it("is not there for ordinary runs, which still refuse the graph", () => {
    expect(stepsWithoutDoer(ONE_ISSUE_GRAPH)).toEqual([
      "Clear to build",
      "Checks",
      "Checks after review",
      "Sensitive files",
      "Existing tests",
      "Merge",
    ]);
  });
});
