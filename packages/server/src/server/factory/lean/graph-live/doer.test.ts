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
import type { FactoryActionPorts } from "./ports.js";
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
function soon(check: () => void | Promise<void>): Promise<void> {
  return vi.waitFor(check, { timeout: 10_000, interval: 5 });
}

function gate() {
  let open = () => {};
  const opened = new Promise<void>((resolve) => (open = resolve));
  return { open, opened };
}

/** Whatever needs no more than its turn has happened after this. */
function drained(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

interface Timer {
  dueAt: number;
  work: () => void;
}

/** The doer with a clock of its own. A first look is made at once, and the rest as time passes. */
function doerFor(
  live: ReturnType<typeof liveIssue>,
  options: Pick<FactoryActionsOptions, "report"> & Partial<FactoryActionsOptions>,
) {
  const timers = new Set<Timer>();
  const clock = { now: 0 };
  const problems: unknown[] = [];
  let readsOpen = 0;
  let atOnce = 0;
  let atOnceOpen = 0;
  /** Only the first look comes before what else is due, so that a test can stop at any moment. */
  function runAtOnce(timer: Timer) {
    atOnce += 1;
    // Not for ever, or a doer that never waits would hang the test.
    if (atOnce > 20) return;
    atOnceOpen += 1;
    const run = () => {
      atOnceOpen -= 1;
      if (timers.delete(timer)) timer.work();
    };
    if (atOnce === 1) queueMicrotask(run);
    else setImmediate(run);
  }
  const actions = createFactoryActions({
    ports: live.ports,
    repository: REPOSITORY,
    store: {
      async read(runId) {
        readsOpen += 1;
        try {
          return await store.read(runId);
        } finally {
          readsOpen -= 1;
        }
      },
    },
    loadGraph: async () => ONE_ISSUE_GRAPH,
    limitEnd: async () => Infinity,
    now: () => clock.now,
    schedule(delayMs, work) {
      const timer: Timer = { dueAt: clock.now + delayMs, work };
      timers.add(timer);
      if (!delayMs) runAtOnce(timer);
      return () => timers.delete(timer);
    },
    onProblem: (_runId, error) => problems.push(error),
    ...options,
  });

  /** Until the doer has done all it can for now. */
  async function quiet() {
    await soon(async () => {
      await drained();
      expect(readsOpen + atOnceOpen).toBe(0);
    });
  }
  function nextTimer(): Timer | undefined {
    return [...timers].toSorted((one, other) => one.dueAt - other.dueAt)[0];
  }
  async function fire(timer: Timer) {
    timers.delete(timer);
    clock.now = Math.max(clock.now, timer.dueAt);
    timer.work();
    await quiet();
  }
  /** Time passes, and what falls due on the way happens in its order. */
  async function pass(ms: number) {
    const until = clock.now + ms;
    await quiet();
    for (let next = nextTimer(); next && next.dueAt <= until; next = nextTimer()) await fire(next);
    clock.now = until;
  }
  /** Waits until the step waits, and lets the time pass until it is looked at again. */
  async function lookAgain() {
    await soon(async () => {
      await quiet();
      expect(timers.size).toBe(1);
    });
    await pass((nextTimer()?.dueAt ?? clock.now) - clock.now);
  }
  return { actions, clock, problems, timers, quiet, fire, pass, lookAgain };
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
    await run.lookAgain();
    expect(run.ends).toEqual([]);
    await run.lookAgain();
    await soon(() => expect(run.ends).toEqual(["asked: timed out"]));
    await run.driver.settled(RUN);
    expect(run.clock.now).toBe(90_000);
    expect(run.timers.size).toBe(0);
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

  interface Alone extends Partial<FactoryActionsOptions> {
    /** What happens to the first things it writes down. */
    writes?: (() => Promise<void>)[];
    /** The run has no such outcome. */
    refuses?: boolean;
  }

  /** Tells what it finds to nobody but the test. */
  function alone(
    live: ReturnType<typeof liveIssue>,
    { writes = [], refuses = false, ...options }: Alone = {},
  ) {
    const said: string[] = [];
    const doer = doerFor(live, {
      report: {
        async finish(_runId, { ticket, outcome, result }) {
          await writes.shift()?.();
          if (refuses) return { kind: "refused", reason: "It has no such outcome." };
          said.push(outcome);
          return { kind: "accepted", body: { move: "finished", ticket, outcome, result } };
        },
        async trouble(_runId, _ticket, outcome, summary) {
          await writes.shift()?.();
          said.push(`${outcome}: ${summary}`);
        },
      },
      ...options,
    });
    return { ...doer, said };
  }

  const fullDisk = () => Promise.reject(new Error("The disk is full."));
  const never = () => new Promise<never>(() => {});
  const HOUR = 60 * 60_000;

  type Doer = ReturnType<typeof alone>["actions"];
  type Halt = (actions: Doer, input: StepToStart) => Promise<void>;
  const stop: Halt = (actions, input) => actions.stop({ ...input, link: null, why: "stop" });
  const close: Halt = (actions) => actions.close();
  const halts: [string, Halt][] = [
    ["stop", stop],
    ["shutdown", close],
  ];

  /** The gate's approval, or the merge itself, waits until the test lets it go on. */
  function heldAt(name: "evaluate" | "submit", live: ReturnType<typeof liveIssue>) {
    const [reached, held] = [gate(), gate()];
    const { mergeGate } = live.ports;
    const { submit } = live.gateDeps;
    async function hold() {
      reached.open();
      await held.opened;
    }
    if (name === "submit") {
      live.gateDeps.submit = (target) => hold().then(() => submit(target));
    } else {
      const evaluate = (number: number) => hold().then(() => mergeGate.evaluate(number));
      live.ports.mergeGate = { ...mergeGate, evaluate };
    }
    return { reached: reached.opened, letGo: held.open };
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
    const { actions, lookAgain, said, problems } = alone(live, {
      writes: [fullDisk],
      refuses: true,
    });
    actions.start(await begun("Merge"));
    await soon(() => expect(problems).toHaveLength(1));
    expect(said).toEqual([]);
    await lookAgain();
    await soon(() => expect(said).toEqual(["failed: It has no such outcome."]));
    expect(live.world.submitted).toEqual([HEAD]);
  });

  it.each(halts)("begins no merge after a %s", async (_name, halt) => {
    const input = await begun("Merge");
    const live = liveIssue(...ready);
    const approval = heldAt("evaluate", live);
    const { actions, said, timers, pass } = alone(live);
    actions.start(input);
    await approval.reached;
    await halt(actions, input);
    approval.letGo();
    await pass(HOUR);
    expect(live.world.submitted).toEqual([]);
    expect(said).toEqual([]);
    expect(timers.size).toBe(0);
  });

  it.each(halts)("does not look again after a %s", async (_name, halt) => {
    const input = await begun("Merge");
    const live = liveIssue(...ready, checks("pending"));
    const { actions, timers, quiet, pass } = alone(live);
    actions.start(input);
    await quiet();
    expect(timers.size).toBe(1);
    await halt(actions, input);
    live.world.happens(checks("passing"));
    await pass(HOUR);
    expect(live.world.submitted).toEqual([]);
  });

  it.each(halts)("asks and merges nothing after a %s at any moment", async (_name, halt) => {
    const input = await begun("Merge");
    const record = await store.read(RUN);
    let merges = 0;
    for (let moment = 0; moment < 150; moment += 1) {
      const live = liveIssue(...ready);
      const { readFacts } = live.ports;
      let asked = 0;
      live.ports.readFacts = (number) => {
        asked += 1;
        return readFacts(number);
      };
      const { actions, quiet } = alone(live, { store: { read: async () => record } });
      actions.start(input);
      for (let turns = 0; turns < moment; turns += 1) await Promise.resolve();
      const halting = halt(actions, input);
      const askedByThen = asked;
      await halting;
      const submitted = [...live.world.submitted];
      const recorded = [...live.world.recorded];
      await quiet();
      expect(asked).toBe(askedByThen);
      expect(live.world).toMatchObject({ submitted, recorded });
      merges += live.world.submitted.length;
    }
    // The moments reach from before the first question to after the merge.
    expect(merges).toBeGreaterThan(0);
    expect(merges).toBeLessThan(150);
  });

  it.each(halts)("says nothing more after a %s when the run refuses it", async (_name, halt) => {
    const input = await begun("Merge");
    const writing = gate();
    const { actions, said, quiet } = alone(liveIssue(...ready), {
      writes: [() => writing.opened],
      refuses: true,
    });
    actions.start(input);
    await quiet();
    await halt(actions, input);
    writing.open();
    await quiet();
    expect(said).toEqual([]);
  });

  it("begins nothing after a shutdown", async () => {
    const live = liveIssue(...ready);
    const { actions, said, pass } = alone(live);
    await actions.close();
    actions.start(await begun("Merge"));
    await pass(HOUR);
    expect(live.world.submitted).toEqual([]);
    expect(said).toEqual([]);
  });

  it("waits for a merge that is being made, however often it is to stop", async () => {
    const input = await begun("Merge");
    const live = liveIssue(...ready);
    const merge = heldAt("submit", live);
    const { actions, said, quiet } = alone(live);
    actions.start(input);
    await merge.reached;
    // Another step does not wait for it.
    await stop(actions, { ...input, ticket: { ...input.ticket, try: 2 } });
    const halted: string[] = [];
    async function noted(name: string, halt: Halt) {
      await halt(actions, input);
      halted.push(name);
    }
    const all = halts.concat(halts).map(([name, halt]) => noted(name, halt));
    await quiet();
    expect(halted).toEqual([]);
    merge.letGo();
    await Promise.all(all);
    expect(live.world.recorded).toEqual([`#${issue} ${HEAD} ${MERGE}`]);
    expect(said).toEqual([]);
  });

  it.each(halts)("stays out of time after a %s while that is written down", async (_name, halt) => {
    const input = await begun("Merge");
    const live = liveIssue(...ready, checks("pending"));
    const writing = gate();
    const { actions, said, problems, pass } = alone(live, {
      limitEnd: async () => 60_000,
      writes: [() => writing.opened.then(fullDisk)],
    });
    actions.start(input);
    await pass(60_000);
    await halt(actions, input);
    writing.open();
    live.world.happens(checks("passing"));
    await pass(HOUR);
    expect(problems).toHaveLength(1);
    expect(live.world.submitted).toEqual([]);
    expect(said).toEqual([]);
  });

  it("only says again that it ran out of time when that could not be written down", async () => {
    const live = liveIssue(...ready, checks("pending"));
    const limit = { end: 60_000 };
    const { actions, said, pass } = alone(live, {
      limitEnd: async () => limit.end,
      writes: [fullDisk, fullDisk],
    });
    actions.start(await begun("Merge"));
    await pass(60_000);
    // As when the run is paused now.
    limit.end = Infinity;
    live.world.happens(checks("passing"));
    await pass(HOUR);
    expect(live.world.submitted).toEqual([]);
    expect(said).toEqual([expect.stringMatching(/^timed out: /u)]);
  });

  it.each(["Checks", "Merge"] as const)("is not done after its time: %s", async (name) => {
    const live = liveIssue(...ready, checks("pending"));
    const limitEnd = async () => 60_000;
    const { actions, clock, said, pass, quiet } = alone(live, { limitEnd });
    const input = await begun(name);
    actions.start(input);
    await quiet();
    live.world.happens(checks("passing"));
    const { readFacts } = live.ports;
    let asked = 0;
    live.ports.readFacts = (number) => {
      asked += 1;
      return readFacts(number);
    };
    clock.now = 61_000;
    await pass(0);
    expect(said).toEqual([expect.stringMatching(/^timed out: /u)]);
    // The daemon was off when the time ended.
    const after = alone(live, { limitEnd });
    after.clock.now = 61_000;
    await after.actions.check({ ...input, link: { kind: "command" } });
    await after.quiet();
    expect(after.said).toEqual([expect.stringMatching(/^timed out: /u)]);
    expect(asked).toBe(0);
    expect(live.world.submitted).toEqual([]);
  });

  it("begins no merge when the gate's approval comes after the step's time", async () => {
    const live = liveIssue(...ready);
    const approval = heldAt("evaluate", live);
    const limit = { end: Infinity };
    const { actions, clock, said, quiet } = alone(live, { limitEnd: async () => limit.end });
    clock.now = 55_000;
    actions.start(await begun("Merge"));
    await approval.reached;
    // The run was paused when the look began, and is not any more.
    limit.end = 60_000;
    clock.now = 62_000;
    approval.letGo();
    await quiet();
    expect(live.world.submitted).toEqual([]);
    expect(said).toEqual([expect.stringMatching(/^timed out: /u)]);
  });

  it("begins no merge after its time when the watch hears an older answer just then", async () => {
    const live = liveIssue(...ready);
    const approval = heldAt("evaluate", live);
    const [watch, merge] = [gate(), gate()];
    const limits = [Infinity, watch.opened.then(() => Infinity), merge.opened.then(() => 61_000)];
    const { actions, clock, said, pass, quiet } = alone(live, {
      limitEnd: async () => limits.shift() ?? never(),
    });
    actions.start(await begun("Merge"));
    await approval.reached;
    await pass(60_000);
    clock.now = 62_000;
    approval.letGo();
    await quiet();
    expect(limits).toEqual([]);
    merge.open();
    watch.open();
    await quiet();
    expect(live.world.submitted).toEqual([]);
    expect(said).toEqual([expect.stringMatching(/^timed out: /u)]);
  });

  it.each([
    { since: "went on", merge: Infinity, watch: 61_000, at: 62_000, says: /^timed out: /u },
    { since: "went on, in time", merge: Infinity, watch: 61_000, at: 60_999, says: /^merged$/u },
    { since: "was paused", merge: 61_000, watch: Infinity, at: 62_000, says: /^merged$/u },
  ])("goes by what the watch heard after the merge asked: the run $since", async (row) => {
    const live = liveIssue(...ready);
    const late = gate();
    const limits = [Infinity, late.opened.then(() => row.merge)];
    const { actions, clock, said, pass, quiet } = alone(live, {
      limitEnd: async () => limits.shift() ?? row.watch,
    });
    actions.start(await begun("Merge"));
    await pass(60_000);
    expect(limits).toEqual([]);
    expect(said).toEqual([]);
    // The timer that is due then has not run.
    clock.now = row.at;
    late.open();
    await quiet();
    expect(said).toEqual([expect.stringMatching(row.says)]);
    expect(live.world.submitted).toEqual(said[0] === "merged" ? [HEAD] : []);
  });

  it("begins no merge past the last known limit when the run cannot say it any more", async () => {
    const live = liveIssue(...ready);
    const late = gate();
    const limits = [Infinity, late.opened.then(() => Infinity), 61_000];
    const { actions, clock, said, problems, pass, quiet } = alone(live, {
      limitEnd: async () => limits.shift() ?? fullDisk(),
    });
    actions.start(await begun("Merge"));
    // The watch hears of the limit, asks again when it is reached, and gets no answer.
    await pass(61_000);
    expect(problems).toHaveLength(1);
    clock.now = 62_000;
    late.open();
    await quiet();
    expect(live.world.submitted).toEqual([]);
    expect(said).toEqual([expect.stringMatching(/^timed out: /u)]);
  });

  it.each([
    { when: "after its time", at: 62_000, limit: async () => 60_000, says: [/^timed out: /u] },
    { when: "in time", at: 59_999, limit: async () => 60_000, says: [/^passed$/u] },
    { when: "after a pause", at: 62_000, limit: async () => Infinity, says: [/^passed$/u] },
    { when: "with the limit unknown", at: 62_000, limit: fullDisk, says: [] },
  ])("takes an answer by the clock, though no timer ran: $when", async (row) => {
    const live = liveIssue(...ready);
    const { readFacts } = live.ports;
    const late = gate();
    live.ports.readFacts = (number) => late.opened.then(() => readFacts(number));
    const limits = [60_000];
    const { actions, clock, said, quiet } = alone(live, {
      limitEnd: async () => limits.shift() ?? row.limit(),
    });
    actions.start(await begun("Checks"));
    await quiet();
    clock.now = row.at;
    late.open();
    await quiet();
    expect(said).toEqual(row.says.map((says) => expect.stringMatching(says)));
  });

  it("tries again after a minute when the run cannot say when its time ends", async () => {
    const live = liveIssue(...ready);
    live.world.mayAct = false;
    let limitEnd = async () => 60_000;
    const { actions, clock, problems, timers, quiet, fire, pass } = alone(live, {
      limitEnd: () => limitEnd(),
    });
    actions.start(await begun("Merge"));
    await quiet();
    limitEnd = fullDisk;
    clock.now = 61_000;
    const [look] = timers;
    await fire(look);
    expect(problems).toHaveLength(1);
    expect([...timers].map(({ dueAt }) => dueAt)).toEqual([121_000]);
    await pass(10 * 60_000);
    expect(problems).toHaveLength(11);
  });

  it("lets a merge that was begun in time end after it", async () => {
    const live = liveIssue(...ready);
    const merge = heldAt("submit", live);
    const { actions, said, pass, quiet } = alone(live, { limitEnd: async () => 60_000 });
    actions.start(await begun("Merge"));
    await merge.reached;
    await pass(2 * HOUR);
    expect(said).toEqual([]);
    merge.letGo();
    await quiet();
    expect(said).toEqual(["merged"]);
  });

  it("ends at the step's time while a question is open, which a pause moves on", async () => {
    const live = liveIssue(...ready);
    live.ports.readFacts = never;
    let limitEnd = async () => 30_000;
    const { actions, said, problems, pass } = alone(live, { limitEnd: () => limitEnd() });
    actions.start(await begun("Merge"));
    await pass(29_999);
    limitEnd = async () => Infinity;
    await pass(60_001);
    expect(problems).toEqual([]);
    limitEnd = fullDisk;
    await pass(60_000);
    expect(problems).toHaveLength(1);
    limitEnd = async () => 230_000;
    await pass(79_999);
    expect(said).toEqual([]);
    await pass(1);
    expect(said).toEqual([expect.stringMatching(/^timed out: /u)]);
  });

  it("ends at a time that is less than a minute away, while a question is open", async () => {
    const live = liveIssue(...ready);
    live.ports.readFacts = never;
    const { actions, clock, said, pass } = alone(live, { limitEnd: async () => 30_000 });
    actions.start(await begun("Merge"));
    await pass(30_000);
    expect(said).toEqual([expect.stringMatching(/^timed out: /u)]);
    expect(clock.now).toBe(30_000);
  });

  it.each([
    { why: "which ends sooner", older: Infinity, newer: 130_000, ends: true },
    { why: "which the run's pause moved", older: 61_000, newer: Infinity, ends: false },
  ])("is watched by the newest answer about its time, $why", async ({ older, newer, ends }) => {
    const live = liveIssue(...ready);
    live.ports.readFacts = never;
    const late = gate();
    const limits = [Infinity, late.opened.then(() => older)];
    const { actions, said, pass, quiet } = alone(live, {
      limitEnd: async () => limits.shift() ?? newer,
    });
    actions.start(await begun("Merge"));
    await pass(120_000);
    late.open();
    await quiet();
    await pass(10_000);
    expect(said).toEqual(ends ? [expect.stringMatching(/^timed out: /u)] : []);
  });

  it("does not listen to a late answer about its time once the look is over", async () => {
    const live = liveIssue(...ready, checks("pending"));
    const { readFacts } = live.ports;
    const [facts, limit] = [gate(), gate()];
    const limits = [90_000, limit.opened.then(() => Infinity)];
    const { actions, timers, pass, quiet } = alone(live, {
      limitEnd: async () => limits.shift() ?? Infinity,
    });
    live.ports.readFacts = (number) => facts.opened.then(() => readFacts(number));
    actions.start(await begun("Merge"));
    await pass(60_000);
    facts.open();
    await quiet();
    const planned = [...timers];
    expect(planned.map(({ dueAt }) => dueAt)).toEqual([90_000]);
    limit.open();
    await quiet();
    expect([...timers]).toEqual(planned);
  });

  /** Each question a step may get no answer to. The test may still answer it later. */
  const silences: [string, (live: ReturnType<typeof liveIssue>, late: Promise<void>) => Alone][] = [
    [
      "GitHub",
      ({ ports }, late) => {
        const { readFacts } = ports;
        ports.readFacts = (number) => late.then(() => readFacts(number));
        return {};
      },
    ],
    [
      "the merge gate",
      ({ ports }, late) => {
        const { mergeGate } = ports;
        const evaluate = (number: number) => late.then(() => mergeGate.evaluate(number));
        ports.mergeGate = { ...mergeGate, evaluate };
        return {};
      },
    ],
    ["the run's limit", (_live, late) => ({ limitEnd: () => late.then(() => Infinity) })],
    [
      "the run's limit, once that has passed",
      ({ ports }, late) => {
        const limits = [Promise.resolve(30_000)];
        const readFacts = () => late.then(() => ports.readFacts(issue));
        return {
          ports: { ...ports, readFacts },
          limitEnd: () => limits.shift() ?? late.then(() => Infinity),
        };
      },
    ],
    [
      "the run's record",
      (_live, late) => ({ store: { read: () => late.then(() => store.read(RUN)) } }),
    ],
    ["the graph", (_live, late) => ({ loadGraph: () => late.then(() => ONE_ISSUE_GRAPH) })],
  ];

  it.each(silences)("fails after an hour without an answer from %s", async (_name, silence) => {
    const live = liveIssue(...ready);
    const answer = gate();
    const { actions, said, problems, timers, pass } = alone(live, silence(live, answer.opened));
    actions.start(await begun("Merge"));
    await pass(HOUR - 1);
    expect(said).toEqual([]);
    await pass(1);
    expect(said).toEqual([expect.stringMatching(/^failed: .*no answer for an hour/u)]);
    answer.open();
    await pass(HOUR);
    expect(live.world.submitted).toEqual([]);
    expect(said).toHaveLength(1);
    expect(problems).toEqual([]);
    expect(timers.size).toBe(0);
  });

  it.each<[name: keyof typeof PLACES, silence: (typeof silences)[number]]>([
    ["Checks", silences[0]],
    ["Merge", silences[0]],
    ["Merge", silences[1]],
    ["Merge", silences[2]],
  ])("takes no answer after the hour, though no timer ran: %s", async (name, [, silence]) => {
    const live = liveIssue(...ready);
    const answer = gate();
    const { actions, clock, said, quiet } = alone(live, silence(live, answer.opened));
    actions.start(await begun(name));
    await quiet();
    clock.now = HOUR + 10_000;
    answer.open();
    await quiet();
    expect(live.world.submitted).toEqual([]);
    expect(said).toEqual([expect.stringMatching(/^failed: .*no answer for an hour/u)]);
  });

  it.each(halts)("does not hold up a %s with a question that is open", async (_name, halt) => {
    const input = await begun("Merge");
    for (const [, silence] of silences) {
      const live = liveIssue(...ready);
      const answer = gate();
      const { actions, said, timers, quiet, pass } = alone(live, silence(live, answer.opened));
      actions.start(input);
      await quiet();
      let isHalted = false;
      void halt(actions, input).then(() => (isHalted = true));
      await quiet();
      expect(isHalted).toBe(true);
      answer.open();
      await pass(HOUR);
      expect(live.world.submitted).toEqual([]);
      expect(said).toEqual([]);
      expect(timers.size).toBe(0);
    }
  });

  it("tells GitHub's reader when its answer is not waited for any more", async () => {
    const live = liveIssue(...ready);
    const signals: (AbortSignal | undefined)[] = [];
    live.ports.readFacts = (_number, signal) => {
      signals.push(signal);
      return never();
    };
    const { actions, quiet } = alone(live);
    actions.start(await begun("Checks"));
    await quiet();
    expect(signals.map((signal) => signal?.aborted)).toEqual([false]);
    await actions.close();
    expect(signals.map((signal) => signal?.aborted)).toEqual([true]);
  });

  it.each<[string, (ports: FactoryActionPorts) => void]>([
    ["GitHub", (ports) => (ports.readFacts = fullDisk)],
    ["Factory's record", (ports) => (ports.recordMerge = fullDisk)],
  ])("asks again for an hour before it gives up: %s", async (_name, breaks) => {
    const live = liveIssue(...ready);
    breaks(live.ports);
    const { actions, said, problems, pass } = alone(live);
    actions.start(await begun("Merge"));
    await pass(HOUR - 1);
    expect(problems).toHaveLength(60);
    expect(said).toEqual([]);
    await pass(1);
    expect(said).toEqual([expect.stringMatching(/^failed: .*disk is full/u)]);
  });

  it("has a last try after the hour, and counts anew once there was an answer", async () => {
    const live = liveIssue(...ready, checks("pending"));
    const { readFacts } = live.ports;
    const { actions, said, pass } = alone(live);
    actions.start(await begun("Merge"));
    live.ports.readFacts = fullDisk;
    await pass(HOUR - 1);
    live.ports.readFacts = readFacts;
    await pass(60_000);
    live.ports.readFacts = fullDisk;
    await pass(HOUR);
    expect(said).toEqual([]);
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
