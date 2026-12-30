import { appendFile, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";

import { FACTORY_ACTIONS, ONE_ISSUE_GRAPH } from "../factory/lean/practice/one-issue.js";
import { stepKey, stepLabels } from "./daemon/labels.js";
import type { StepToStart } from "./engine/driver.js";
import type { WorkClaims } from "./locks/work-claims.js";
import { workItemKey, type WorkItem } from "./locks/work-item.js";
import type { DoerPort } from "./ports/router.js";
import {
  createRunService,
  type RunFacts,
  type RunProblem,
  type RunReport,
  type RunService,
  type StepThread,
} from "./service.js";

const DRAFT = {
  format: 1,
  id: "small-change",
  name: "Small change",
  spendingLimitTokens: null,
  items: [
    { kind: "step", name: "Build", doer: { by: "agent-profile", profile: "builder" } },
    {
      kind: "step",
      name: "Tests",
      doer: { by: "command", command: { kind: "check", text: "npm test" } },
    },
  ],
};

interface Daemon {
  service: RunService;
  report: RunReport;
  schedule: RunFacts["schedule"];
  starts: StepToStart[];
  checks: string[];
  problems: RunProblem[];
  closed: number;
  /** How many more times asking You fails. */
  deaf: number;
  questions: string[];
  later: (() => void)[];
  waits: number[];
  /** Starts of an agent's step that made their thread. Each daemon may be given the last one's. */
  threads: Set<string>;
  /** The step's thread is made, and nothing more comes of the start in this daemon. */
  hangs: boolean;
}

let home: string;
let clock: number;
/** Runs on whatever the clock is set to. */
let elapsed: number;

beforeEach(async () => {
  home = await mkdtemp(path.join(os.tmpdir(), "paseo-run-service-"));
  clock = Date.parse("2026-01-02T03:04:05.000Z");
  elapsed = 0;
});

afterEach(async () => {
  await rm(home, { recursive: true, force: true });
});

/** A daemon's life: the same home, a new process. */
function boot(
  claims?: WorkClaims,
  isLeanOn?: (repository: string) => Promise<boolean> | boolean,
): Daemon {
  const daemon = {
    starts: [],
    checks: [],
    problems: [],
    closed: 0,
    deaf: 0,
    questions: [],
    later: [],
    waits: [],
    threads: new Set(),
    hangs: false,
  } as unknown as Daemon;
  const doer = (link: (start: StepToStart) => ReturnType<DoerPort["start"]>): DoerPort => ({
    start(start) {
      daemon.starts.push(start);
      return link(start);
    },
    async stop() {},
    async check({ step }) {
      daemon.checks.push(step.name);
    },
  });
  daemon.service = createRunService({
    home,
    now: () => new Date(clock),
    elapsedMs: () => elapsed,
    actions: new Set(FACTORY_ACTIONS),
    claimsFor: claims ? () => claims : undefined,
    ...(isLeanOn ? { isLeanOn } : {}),
    onProblem: (problem) => daemon.problems.push(problem),
    schedule(delayMs, work) {
      daemon.waits.push(delayMs);
      daemon.later.push(work);
      return () => {};
    },
    outside(report, _stepDirectory, facts) {
      daemon.report = report;
      daemon.schedule = facts.schedule;
      const agent = doer((start) => ({ kind: "thread", agentId: `thread-${start.step.name}` }));
      const borrowed = doer(() => ({ kind: "queue", agentId: "installer" }));
      const beginning = new Map<string, AbortController>();
      return {
        doers: {
          agent: {
            ...agent,
            async start(start) {
              const stopped = new AbortController();
              beginning.set(stepKey(start.run.runId, start.ticket), stopped);
              await facts.waitForTurn(start, stopped.signal);
              daemon.threads.add(stepKey(start.run.runId, start.ticket));
              if (daemon.hangs) await new Promise<never>(() => {});
              return agent.start(start);
            },
            async stop({ run, ticket }) {
              beginning.get(stepKey(run.runId, ticket))?.abort();
            },
          },
          borrowed: {
            ...borrowed,
            async start(start) {
              await facts.waitForTurn(start, new AbortController().signal);
              return borrowed.start(start);
            },
          },
          check: doer(() => ({ kind: "command" })),
          wait: doer(() => ({ kind: "command" })),
          you: doer(() => ({ kind: "question", questionId: "question" })),
        },
        questions: {
          async askYou({ place }) {
            if (daemon.deaf > 0) {
              daemon.deaf -= 1;
              throw new Error("the thread is not loaded");
            }
            daemon.questions.push(place);
          },
          async runEnded() {},
        },
        hasBegun: async (runId, ticket) => daemon.threads.has(stepKey(runId, ticket)),
        async noticeBriefs() {},
        async close() {
          daemon.closed += 1;
        },
      };
    },
  });
  return daemon;
}

function threadOf(start: StepToStart): StepThread {
  return {
    agentId: `thread-${start.step.name}`,
    labels: stepLabels(start.run.runId, start.ticket),
  };
}

async function started(daemon: Daemon, name: string): Promise<StepToStart> {
  await expect.poll(() => daemon.starts.map((start) => start.step.name)).toContain(name);
  const start = daemon.starts.findLast((candidate) => candidate.step.name === name)!;
  // The tie is written down after the doer gives it.
  await expect
    .poll(async () => {
      const view = await daemon.service.viewRun(start.run.runId, STARTER);
      return view?.atWork.find((step) => step.step === name)?.link ?? null;
    })
    .not.toBeNull();
  return start;
}

const STARTER: StepThread = { agentId: "starter", labels: {} };
const START = {
  callerAgentId: STARTER.agentId,
  graphId: "small-change",
  request: "Fix the login page",
  graphVersion: 1,
  runKey: "first",
  directory: os.tmpdir(),
  callerDirectory: os.tmpdir(),
  callerRunsCommandsFreely: true,
  callerMaySendMessages: true,
};
const DONE = { step: null, outcome: "done", summary: "Built it.", values: {}, commit: null };

it("runs a saved graph from a thread's call to its end, and across a daemon restart", async () => {
  const first = boot();
  expect((await first.service.saveGraph(DRAFT)).kind).toBe("saved");

  const verdict = await first.service.startRun(START);
  if (verdict.kind !== "started") throw new Error(verdict.kind);
  const { runId } = verdict;
  // A repeated call names the same run and starts nothing new.
  expect(await first.service.startRun(START)).toEqual({ kind: "already", runId });

  const build = await started(first, "Build");
  expect((await first.service.viewRun(runId, STARTER))?.atWork).toMatchObject([
    { step: "Build", link: { kind: "thread", agentId: "thread-Build" } },
  ]);
  // Another run's thread, and a thread posing as the step's, get nowhere.
  expect(await first.service.viewRun(runId, { agentId: "stranger", labels: {} })).toBeNull();
  const poser = { ...threadOf(build), agentId: "thread-Poser" };
  expect((await first.service.finishStep(poser, DONE)).kind).toBe("refused");
  const stranger = { kind: "thread", agentId: "stranger" } as const;
  expect((await first.service.stopRun(runId, stranger)).kind).toBe("refused");

  expect(await first.service.finishStep(threadOf(build), DONE)).toEqual({ kind: "accepted" });
  expect(await first.service.finishStep(threadOf(build), DONE)).toEqual({
    kind: "already",
    outcome: "done",
  });
  const tests = await started(first, "Tests");
  await first.service.close();
  expect(first.closed).toBe(1);
  expect((await first.service.finishStep(threadOf(build), DONE)).kind).toBe("refused");

  // The daemon comes back: the check that was running is looked at, and nothing starts twice.
  const second = boot();
  await second.service.recover();
  expect(second.checks).toEqual(["Tests"]);
  expect(second.starts).toEqual([]);

  await second.report.finish(runId, {
    ticket: tests.ticket,
    outcome: "passed",
    result: { summary: "", values: {}, commit: null, attachments: ["output.log"] },
  });
  await expect.poll(async () => (await second.service.viewRun(runId, STARTER))?.ended).toBe("Done");
  expect([...first.problems, ...second.problems]).toEqual([]);
});

it("keeps a run paused through a restart, and says who paused it and let it go on", async () => {
  const first = boot();
  await first.service.saveGraph(DRAFT);
  const verdict = await first.service.startRun(START);
  if (verdict.kind !== "started") throw new Error(verdict.kind);
  const { runId } = verdict;
  const build = await started(first, "Build");
  const starter = { kind: "thread", agentId: STARTER.agentId } as const;

  const stranger = { kind: "thread", agentId: "stranger" } as const;
  expect((await first.service.pauseRun(runId, stranger)).kind).toBe("refused");
  expect((await first.service.pauseRun(runId, starter)).kind).toBe("done");
  expect((await first.service.pauseRun(runId, starter)).kind).toBe("already");
  // The step at work finishes, and the next one waits for Resume.
  expect(await first.service.finishStep(threadOf(build), DONE)).toEqual({ kind: "accepted" });
  await first.service.close();

  const second = boot();
  await second.service.recover();
  expect(await second.service.viewRun(runId, STARTER)).toMatchObject({ paused: true, atWork: [] });
  expect(second.starts).toEqual([]);
  // A step's own timers stand still too, also in a daemon that never saw the Pause.
  second.schedule(1_000, () => {}, runId);
  expect(second.waits).toEqual([]);

  // The owner may let any run go on.
  expect((await second.service.resumeRun(runId, { kind: "owner" })).kind).toBe("done");
  expect(second.waits).toEqual([1_000]);
  await started(second, "Tests");
  expect([...first.problems, ...second.problems]).toEqual([]);
});

it("refuses to start a graph with a step nothing here can do yet", async () => {
  const { service } = boot();
  await service.saveGraph(DRAFT);
  await service.saveGraph({
    ...DRAFT,
    id: "with-merge",
    items: [
      ...DRAFT.items,
      { kind: "step", name: "Carry over", doer: { by: "graph", graph: "small-change" } },
    ],
  });
  const verdict = await service.startRun({ ...START, graphId: "with-merge" });
  expect(verdict).toMatchObject({ kind: "refused" });
  expect(JSON.stringify(verdict)).toContain("Carry over");
  // Also for a thread that runs any command freely: only the owner may allow a change command.
  const deploy = {
    kind: "step",
    name: "Deploy",
    doer: { by: "command", command: { kind: "change", text: "deploy" } },
  };
  await service.saveGraph({ ...DRAFT, id: "with-change", items: [...DRAFT.items, deploy] });
  const change = await service.startRun({ ...START, graphId: "with-change" });
  expect(change).toMatchObject({ kind: "refused" });
  expect(JSON.stringify(change)).toContain("Deploy");
  expect(await service.startRun({ ...START, graphId: "missing" })).toMatchObject({
    kind: "refused",
  });
  // Factory's path can be saved and read, and stays out of reach of a run.
  expect(await service.saveGraph(ONE_ISSUE_GRAPH)).toMatchObject({ kind: "saved" });
  const oneIssue = await service.startRun({ ...START, graphId: ONE_ISSUE_GRAPH.id });
  expect(oneIssue).toMatchObject({ kind: "refused" });
  expect(JSON.stringify(oneIssue)).toContain("Merge");
  // A version nobody saved: the caller runs what it read, never "whatever is latest".
  expect(await service.startRun({ ...START, graphVersion: 2 })).toMatchObject({ kind: "refused" });
});

it("gives a run no more than the thread that starts it already has", async () => {
  const { service } = boot();
  await service.saveGraph(DRAFT);
  // The graph has a command step, and this thread must ask before it runs a command.
  const asking = await service.startRun({ ...START, callerRunsCommandsFreely: false });
  expect(asking).toMatchObject({ kind: "refused" });
  expect(JSON.stringify(asking)).toContain("Tests");
  // A directory outside the thread's own, also when reached through a link.
  expect(await service.startRun({ ...START, callerDirectory: home })).toMatchObject({
    kind: "refused",
  });
  await symlink(os.tmpdir(), path.join(home, "out"));
  const linked = { ...START, callerDirectory: home, directory: path.join(home, "out") };
  expect(await service.startRun(linked)).toMatchObject({ kind: "refused" });
});

it("asks again when a question could not be put to You the first time", async () => {
  const daemon = boot();
  await daemon.service.saveGraph(DRAFT);
  const verdict = await daemon.service.startRun(START);
  if (verdict.kind !== "started") throw new Error(verdict.kind);
  const build = await started(daemon, "Build");

  daemon.deaf = 1;
  await daemon.report.trouble(verdict.runId, build.ticket, "failed", "The account signed out.");
  await expect.poll(() => daemon.problems.length).toBe(1);
  expect(daemon.questions).toEqual([]);

  // The question is in the record, so nothing but this would ever ask it before a restart.
  daemon.later.shift()?.();
  await expect.poll(() => daemon.questions).toEqual(["0"]);

  // That failure was made good, so the next one is a new one and waits no longer than the first.
  expect((await daemon.report.answer(verdict.runId, "0", { choice: "redo" })).kind).toBe(
    "accepted",
  );
  await expect.poll(() => daemon.starts.length).toBe(2);
  daemon.deaf = 1;
  const again = daemon.starts[1].ticket;
  await daemon.report.trouble(verdict.runId, again, "failed", "The account signed out.");
  await expect.poll(() => daemon.waits).toEqual([5_000, 5_000]);
});

it("lists every run for the owner, the damaged ones too, and lets the owner stop any of them", async () => {
  const daemon = boot();
  await daemon.service.saveGraph(DRAFT);
  const start = async (runKey: string) => {
    clock += 1_000;
    const verdict = await daemon.service.startRun({ ...START, runKey });
    if (verdict.kind !== "started") throw new Error(verdict.kind);
    await expect
      .poll(async () => (await daemon.service.summarizeRun(verdict.runId))?.threadIds)
      .toEqual(["thread-Build"]);
    return verdict.runId;
  };
  const stopped = await start("stopped");
  const badMove = await start("bad move");
  const badStart = await start("bad start");
  const atWork = await start("at work");
  await appendFile(path.join(home, "runs", badMove, "moves.jsonl"), "not a move\n");
  await writeFile(path.join(home, "runs", badStart, "run.json"), "{}");

  const heard: string[] = [];
  daemon.service.onChange((runId) => heard.push(runId));
  expect(await daemon.service.stopRun(stopped, { kind: "owner" })).toEqual({ kind: "stopping" });
  await expect
    .poll(() => daemon.service.summarizeRun(stopped))
    .toMatchObject({ state: "ended", endKind: "stopped", stoppedBy: "owner" });
  expect(new Set(heard)).toEqual(new Set([stopped]));

  // The limit leaves out ended runs only.
  const { runs, truncated } = await daemon.service.listRuns(1);
  expect(truncated).toBe(true);
  expect(runs).toMatchObject([
    { runId: atWork, state: "working", startedByAgentId: "starter" },
    { runId: badMove, state: "damaged", startedByAgentId: "starter" },
    { runId: badStart, state: "damaged" },
  ]);
  expect(await daemon.service.showRun(badMove)).toMatchObject({ state: "damaged", nodes: [] });
  expect(await daemon.service.showRun("run-missing")).toBeNull();
});

it("counts how the runs of a graph have gone", async () => {
  const daemon = boot();
  await daemon.service.saveGraph(DRAFT);
  await daemon.service.saveGraph({ ...DRAFT, id: "another" });
  const start = async (runKey: string, graphId = DRAFT.id) => {
    const seen = daemon.starts.length;
    const verdict = await daemon.service.startRun({ ...START, runKey, graphId });
    if (verdict.kind !== "started") throw new Error(verdict.kind);
    await expect.poll(() => daemon.starts.length).toBe(seen + 1);
    return { runId: verdict.runId, build: await started(daemon, "Build") };
  };
  const finishAfter = async (step: StepToStart, outcome: string, ms: number) => {
    clock += ms;
    const result = { summary: "", values: {}, commit: null, attachments: [] };
    await daemon.report.finish(step.run.runId, { ticket: step.ticket, outcome, result });
  };

  const done = await start("done");
  await finishAfter(done.build, "done", 60_000);
  await finishAfter(await started(daemon, "Tests"), "passed", 5_000);
  await expect
    .poll(async () => (await daemon.service.summarizeRun(done.runId))?.state)
    .toBe("ended");

  // The first try fails, the owner says to do it over, and the second is still at work.
  const redone = await start("redone");
  clock += 20_000;
  await daemon.report.trouble(redone.runId, redone.build.ticket, "failed", "No.");
  await expect.poll(() => daemon.questions).toHaveLength(1);
  await daemon.report.answer(redone.runId, "0", { choice: "redo" });
  await expect.poll(() => daemon.starts.at(-1)?.ticket.attempt).toBe(2);
  await started(daemon, "Build");

  const waiting = await start("waiting");
  await daemon.report.trouble(waiting.runId, waiting.build.ticket, "failed", "No.");
  await expect.poll(() => daemon.questions).toHaveLength(2);
  const damaged = await start("damaged");
  await appendFile(path.join(home, "runs", damaged.runId, "moves.jsonl"), "not a move\n");
  await start("other", "another");

  const rewrite = async (runId: string, change: (lines: string[]) => string[]) => {
    const file = path.join(home, "runs", runId, "moves.jsonl");
    const lines = change((await readFile(file, "utf8")).trimEnd().split("\n"));
    const numbered = lines.map((line, at) => JSON.stringify({ ...JSON.parse(line), n: at + 1 }));
    await writeFile(file, `${numbered.join("\n")}\n`);
  };
  // The same start written twice is one try. A time nobody can read makes the run a damaged one.
  await rewrite(done.runId, (lines) =>
    lines.flatMap((line) => (line.includes('"move":"started"') ? [line, line] : [line])),
  );
  const timeless = await start("timeless");
  await rewrite(timeless.runId, (lines) =>
    lines.map((line) => JSON.stringify({ ...JSON.parse(line), at: "invalid" })),
  );
  const undated = path.join(home, "runs", (await start("undated")).runId, "run.json");
  const undatedStart = JSON.parse(await readFile(undated, "utf8"));
  await writeFile(undated, JSON.stringify({ ...undatedStart, startedAt: "invalid" }));

  expect(await daemon.service.graphStatistics(DRAFT.id)).toEqual({
    runs: {
      started: 6,
      underWay: 2,
      needsInput: 1,
      ended: [{ end: "Done", kind: "done", runs: 1 }],
      damaged: 3,
    },
    steps: [
      {
        name: "Build",
        ran: 4,
        ranAgain: 1,
        mostTries: 2,
        took: { middleMs: 20_000, slowestMs: 60_000 },
      },
      {
        name: "Tests",
        ran: 1,
        ranAgain: 0,
        mostTries: 1,
        took: { middleMs: 5_000, slowestMs: 5_000 },
      },
    ],
    questionsAsked: 2,
  });
});

it("lets one step at a time use a profile, across runs, a restart and a stop", async () => {
  const doer = { by: "agent-profile", profile: "database", oneAtATime: true };
  const items = [{ kind: "step", name: "Load", doer }];
  const first = boot();
  await first.service.saveGraph({ ...DRAFT, id: "load", items });
  async function start(runKey: string): Promise<string> {
    clock += 1;
    const verdict = await first.service.startRun({ ...START, graphId: "load", runKey });
    if (verdict.kind !== "started") throw new Error(verdict.kind);
    return verdict.runId;
  }
  const waitsBehind = async ({ service }: Daemon, runId: string) =>
    (await service.viewRun(runId, STARTER))?.atWork[0]?.waitsBehind;
  const working = await start("working");
  await started(first, "Load");
  const stopped = await start("stopped");
  await expect.poll(() => waitsBehind(first, stopped)).toBe(1);
  const last = await start("last");
  await expect.poll(() => waitsBehind(first, last)).toBe(2);
  expect(first.starts).toHaveLength(1);
  await first.service.close();

  const second = boot();
  await second.service.recover();
  expect(second.checks).toEqual(["Load"]);
  // The step that waits longest is stopped: it leaves the queue and never begins.
  await second.service.stopRun(stopped, { kind: "thread", agentId: STARTER.agentId });
  await expect.poll(() => waitsBehind(second, last)).toBe(1);
  expect(second.starts).toEqual([]);

  // A turn that comes free is not for a paused run. It has it as soon as it goes on.
  const starter = { kind: "thread", agentId: STARTER.agentId } as const;
  await second.service.pauseRun(last, starter);
  const thread = threadOf(first.starts[0]);
  expect(await second.service.finishStep(thread, DONE)).toEqual({ kind: "accepted" });
  await expect
    .poll(async () => (await second.service.viewRun(working, STARTER))?.ended)
    .toBe("Done");
  expect(second.starts).toEqual([]);
  await second.service.resumeRun(last, starter);
  await expect.poll(() => second.starts.map((step) => step.run.runId)).toEqual([last]);
  expect((await second.service.viewRun(stopped, STARTER))?.ended).toBe("Stopped");
  expect([...first.problems, ...second.problems]).toEqual([]);
});

it("gives a turn back after a restart to the step whose thread was made but not written down", async () => {
  const doer = { by: "agent-profile", profile: "database", oneAtATime: true };
  const first = boot();
  await first.service.saveGraph({
    ...DRAFT,
    id: "load",
    items: [{ kind: "step", name: "Load", doer }],
  });
  const starter = { kind: "thread", agentId: STARTER.agentId } as const;
  const runIds: string[] = [];
  for (const runKey of ["working", "older", "newer"]) {
    clock += 1;
    const verdict = await first.service.startRun({ ...START, graphId: "load", runKey });
    if (verdict.kind !== "started") throw new Error(verdict.kind);
    runIds.push(verdict.runId);
    await expect
      .poll(async () => (await first.service.viewRun(verdict.runId, STARTER))?.atWork.length)
      .toBe(1);
  }
  const [, older, newer] = runIds;
  await started(first, "Load");
  // The older run is paused, so the turn goes to the newer one, whose thread is made.
  await first.service.pauseRun(older, starter);
  first.hangs = true;
  await first.service.finishStep(threadOf(first.starts[0]), DONE);
  await expect.poll(() => first.threads.size).toBe(2);
  await first.service.resumeRun(older, starter);
  await first.service.close();

  // What that daemon knew of the turn is gone, and the older run is first in the records.
  const second = boot();
  second.threads = first.threads;
  await second.service.recover();
  const load = await started(second, "Load");
  expect(load.run.runId).toBe(newer);
  expect((await second.service.viewRun(older, STARTER))?.atWork[0]).toMatchObject({
    waitsBehind: 1,
    link: null,
  });
  await second.service.finishStep(threadOf(load), DONE);
  await expect.poll(() => second.starts.map((step) => step.run.runId)).toEqual([newer, older]);
  expect([...first.problems, ...second.problems]).toEqual([]);
});

it("ties an existing thread to its step by the record, and lends it to one step at a time", async () => {
  const installer: StepThread = { agentId: "installer", labels: {} };
  const items = [
    { kind: "step", name: "Install", doer: { by: "existing-thread", thread: "installer" } },
  ];
  const first = boot();
  await first.service.saveGraph({ ...DRAFT, id: "install", items });
  // A run may not write to a thread that its starter may not write to.
  const mute = { ...START, graphId: "install", runKey: "mute", callerMaySendMessages: false };
  expect(await first.service.startRun(mute)).toMatchObject({ kind: "refused" });
  for (const runKey of ["one", "two"]) {
    clock += 1;
    await first.service.startRun({ ...START, graphId: "install", runKey });
    await started(first, "Install");
  }
  const one = first.starts[0];
  const finishOf = ({ run, ticket }: StepToStart) => ({
    ...DONE,
    step: stepKey(run.runId, ticket),
  });
  expect(first.starts).toHaveLength(1);
  // Its brief still waits behind the thread's other work, so nothing it says is about the step.
  expect((await first.service.finishStep(installer, finishOf(one))).kind).toBe("refused");
  await first.report.briefReceived(one.run.runId, one.ticket);
  await first.service.close();

  const second = boot();
  await second.service.recover();
  expect(second.checks).toEqual(["Install"]);
  // A thread that does steps of many runs says which one it finishes, and only its own.
  expect((await second.service.finishStep(installer, DONE)).kind).toBe("refused");
  const other: StepThread = { agentId: "other", labels: {} };
  expect((await second.service.finishStep(other, finishOf(one))).kind).toBe("refused");
  expect(await second.service.finishStep(installer, finishOf(one))).toEqual({ kind: "accepted" });
  const two = await started(second, "Install");
  expect(two.run.runId).not.toBe(one.run.runId);
  // The clock was set back, so the times in the records no longer tell which brief came last.
  clock -= 60_000;
  await second.report.briefReceived(two.run.runId, two.ticket);
  // The first call again, after the thread took the next brief: that step is not finished by it.
  expect(await second.service.finishStep(installer, finishOf(one))).toEqual({
    kind: "already",
    outcome: "done",
  });
  expect((await second.service.viewRun(two.run.runId, installer))?.ended).toBeNull();
  expect(await second.service.finishStep(installer, finishOf(two))).toEqual({ kind: "accepted" });
  await expect
    .poll(async () => (await second.service.viewRun(two.run.runId, installer))?.ended)
    .toBe("Done");
  expect([...first.problems, ...second.problems]).toEqual([]);
});

/** The claims as every Host sees them. It outlives a daemon, as GitHub does. */
function sharedClaims() {
  const held = new Map<string, string>();
  const state = { held, unreadable: false, released: [] as string[], renewals: 0 };
  const expiresAtMs = Date.parse("2026-01-02T05:04:05.000Z");
  const holds = (item: WorkItem, generation: string) => {
    if (state.unreadable) throw new Error("GitHub did not answer");
    return held.get(workItemKey(item)) === generation
      ? ({ kind: "held", expiresAtMs } as const)
      : ({ kind: "lost" } as const);
  };
  const claims: WorkClaims = {
    async take(item, generation) {
      const holder = held.get(workItemKey(item)) ?? generation;
      if (holder !== generation) return { kind: "elsewhere", installation: null };
      held.set(workItemKey(item), generation);
      return { kind: "taken", expiresAtMs, continueFrom: null };
    },
    async renew(item, generation) {
      state.renewals += 1;
      return holds(item, generation);
    },
    check: async (item, generation) => holds(item, generation),
    async release(item, generation) {
      state.released.push(workItemKey(item));
      if (held.get(workItemKey(item)) === generation) held.delete(workItemKey(item));
    },
    push: async () => "lost",
  };
  return { claims, state };
}

it("starts a run only with its lock, and ends it when the lock is lost", async () => {
  const { claims, state } = sharedClaims();
  const workItem: WorkItem = { kind: "job", repository: "owner/repository", name: "merge" };
  const first = boot(claims);
  await first.service.saveGraph(DRAFT);
  // No run may name a work item on a Host that cannot claim it.
  const without = boot();
  expect((await without.service.startRun({ ...START, workItem })).kind).toBe("refused");

  const verdict = await first.service.startRun({ ...START, workItem });
  if (verdict.kind !== "started") throw new Error(verdict.kind);
  await started(first, "Build");
  const second = await first.service.startRun({ ...START, runKey: "second", workItem });
  expect(second.kind).toBe("refused");
  // Planned files are paths inside the repository.
  const outside = { ...START, runKey: "third", expectedFiles: ["../elsewhere"] };
  expect((await first.service.startRun(outside)).kind).toBe("refused");
  // More of them than a claim may carry is refused before any lock is taken, never cut short.
  const release: WorkItem = { ...workItem, name: "release" };
  for (const expectedFiles of [
    Array.from({ length: 201 }, (_, index) => `src/${index}.ts`),
    Array.from({ length: 200 }, (_, index) => `src/${"long".repeat(20)}/${index}.ts`),
  ]) {
    const tooMany = { ...START, runKey: "fourth", workItem: release, expectedFiles };
    expect((await first.service.startRun(tooMany)).kind).toBe("refused");
  }
  expect([...state.held.keys()]).toEqual([workItemKey(workItem)]);
  expect(first.starts).toHaveLength(1);
  await first.service.close();
  // A shutdown gives nothing back, so the next daemon finds the lock still held.
  expect(state.released).toEqual([]);

  // After a restart the lock cannot be read: the run neither ends nor is taken for lost, and
  // no step is begun or looked at, since looking at a command runs it again.
  state.unreadable = true;
  const next = boot(claims);
  await next.service.recover();
  expect(next.problems.map((problem) => problem.kind)).toEqual(["claim-problem"]);
  expect((await next.service.viewRun(verdict.runId, STARTER))?.ended).toBeNull();
  expect(next.checks).toEqual([]);
  expect(next.waits).toEqual([5 * 60_000]);

  // Still not known after as long as a claim lasts: nothing renewed it, so it has run out.
  elapsed += 2 * 60 * 60_000;
  next.later.shift()?.();
  await expect
    .poll(async () => (await next.service.viewRun(verdict.runId, STARTER))?.ended)
    .toBe("Lost the claim");
  // The ended run gives its claim back, and does not renew it.
  await expect.poll(() => state.released).toEqual([workItemKey(workItem)]);
});

it("begins no step on a lock that ran out or may have, before it was renewed", async () => {
  const { claims, state } = sharedClaims();
  const workItem: WorkItem = { kind: "job", repository: "owner/repository", name: "merge" };
  const daemon = boot(claims);
  await daemon.service.saveGraph(DRAFT);
  async function buildThenFinishAfter(runKey: string, gapMs: number) {
    const verdict = await daemon.service.startRun({ ...START, runKey, workItem });
    if (verdict.kind !== "started") throw new Error(verdict.kind);
    await expect.poll(() => daemon.starts.at(-1)?.run.runId).toBe(verdict.runId);
    const build = await started(daemon, "Build");
    // The computer slept, and no timer has fired since it woke.
    elapsed += gapMs;
    expect((await daemon.service.finishStep(threadOf(build), DONE)).kind).toBe("accepted");
    return verdict.runId;
  }
  // Ten minutes may be more by another clock: the lock is written anew first, and then it goes on.
  const short = await buildThenFinishAfter("short", 10 * 60_000);
  const tests = await started(daemon, "Tests");
  expect(state.renewals).toBe(1);
  await daemon.report.finish(short, {
    ticket: tests.ticket,
    outcome: "passed",
    result: { summary: "", values: {}, commit: null, attachments: [] },
  });
  await expect.poll(() => state.held.size).toBe(0);

  // Two hours are more than the lock lasts.
  const long = await buildThenFinishAfter("long", 2 * 60 * 60_000);
  await expect
    .poll(async () => (await daemon.service.viewRun(long, STARTER))?.ended)
    .toBe("Lost the claim");
  expect(daemon.starts.map((start) => start.step.name)).toEqual(["Build", "Tests", "Build"]);
});

it("keeps Lean Factory and a graph run off the same issue on one Host and releases cleanly on Stop and restart", async () => {
  const { claims, state } = sharedClaims();
  const issue: WorkItem = { kind: "issue", repository: "owner/repository", number: 7 };
  let leanOn = true;

  const first = boot(claims, () => leanOn);
  await first.service.saveGraph(DRAFT);

  // While Lean is on (active or paused), a run cannot claim an issue for that repository,
  // while runs without a workItem remain completely unaffected.
  expect(
    (await first.service.startRun({ ...START, runKey: "blocked-issue", workItem: issue })).kind,
  ).toBe("refused");
  const plain = await first.service.startRun({ ...START, runKey: "no-work-item" });
  expect(plain.kind).toBe("started");

  // Once Lean is off, the run acquires the issue claim and blocks Lean from turning back on.
  leanOn = false;
  const startedRun = await first.service.startRun({ ...START, runKey: "issue-7", workItem: issue });
  if (startedRun.kind !== "started") throw new Error(startedRun.kind);
  await started(first, "Build");
  const blockedLean = await first.service.guardLeanTurnOn("Owner/Repository", async () => {
    leanOn = true;
  });
  expect(blockedLean.kind).toBe("refused");
  expect(leanOn).toBe(false);

  // Stop releases the claim cleanly, after which Lean can turn on again.
  expect(await first.service.stopRun(startedRun.runId, { kind: "owner" })).toEqual({
    kind: "stopping",
  });
  await expect
    .poll(async () => (await first.service.viewRun(startedRun.runId, STARTER))?.ended)
    .toBe("Stopped");
  await expect.poll(() => state.held.size).toBe(0);
  expect(state.released).toEqual([workItemKey(issue)]);

  const allowedLean = await first.service.guardLeanTurnOn("Owner/Repository", async () => {
    leanOn = true;
    return "on";
  });
  expect(allowedLean).toEqual({ kind: "allowed", value: "on" });
  await first.service.close();

  // Start a fresh issue run, shut down without releasing, then turn Lean on before restart:
  // recovery sees Lean is on, ends the run with "Lost the claim", and releases its claim.
  leanOn = false;
  const issue8: WorkItem = { kind: "issue", repository: "owner/repository", number: 8 };
  const second = boot(claims, () => leanOn);
  const run8 = await second.service.startRun({ ...START, runKey: "issue-8", workItem: issue8 });
  if (run8.kind !== "started") throw new Error(run8.kind);
  await started(second, "Build");
  await second.service.close();
  expect(state.held.has(workItemKey(issue8))).toBe(true);

  // Even before recover() runs after restart, recorded unended runs keep Lean from turning on.
  const third = boot(claims, () => leanOn);
  const blockedBeforeRecover = await third.service.guardLeanTurnOn("owner/repository", async () => {
    leanOn = true;
  });
  expect(blockedBeforeRecover.kind).toBe("refused");

  // If Lean was turned on offline before recover(), recover() yields and releases the claim.
  leanOn = true;
  await third.service.recover();
  await expect
    .poll(async () => (await third.service.viewRun(run8.runId, STARTER))?.ended)
    .toBe("Lost the claim");
  await expect.poll(() => state.held.has(workItemKey(issue8))).toBe(false);
  await third.service.close();
});

it("starts service-owned threadless runs with explicit authority and strict control boundaries", async () => {
  const daemon = boot();
  await daemon.service.saveGraph(DRAFT);
  const workDir = path.join(home, "work");
  await mkdir(workDir, { recursive: true });

  // Command authority is explicit and defaults to false.
  const withoutCmdAuth = await daemon.service.startServiceRun({
    service: "lean-factory",
    graphId: DRAFT.id,
    graphVersion: 1,
    request: "Issue #10",
    runKey: "issue-10-denied",
    directory: workDir,
  });
  expect(withoutCmdAuth.kind).toBe("refused");

  // Borrowed-thread graphs are refused for threadless service runs.
  await daemon.service.saveGraph({
    ...DRAFT,
    id: "borrowed-only",
    items: [
      {
        kind: "step",
        name: "Install",
        doer: { by: "existing-thread", thread: "installer-thread" },
      },
    ],
  });
  const borrowedRefused = await daemon.service.startServiceRun({
    service: "lean-factory",
    graphId: "borrowed-only",
    graphVersion: 1,
    request: "Install",
    runKey: "borrowed-denied",
    directory: workDir,
    runsCommandsFreely: true,
  });
  expect(borrowedRefused.kind).toBe("refused");

  // Allowed root directory check refuses paths outside the root.
  const outsideRoot = await daemon.service.startServiceRun({
    service: "lean-factory",
    graphId: DRAFT.id,
    graphVersion: 1,
    request: "Issue #10",
    runKey: "outside-root",
    directory: home,
    allowedRootDirectory: workDir,
    runsCommandsFreely: true,
  });
  expect(outsideRoot.kind).toBe("refused");

  // With explicit runsCommandsFreely: true, the service run starts cleanly and is idempotent.
  const startedRun = await daemon.service.startServiceRun({
    service: "lean-factory",
    graphId: DRAFT.id,
    graphVersion: 1,
    request: "Issue #10",
    runKey: "issue-10",
    directory: workDir,
    allowedRootDirectory: workDir,
    runsCommandsFreely: true,
  });
  if (startedRun.kind !== "started") throw new Error(startedRun.kind);
  expect(
    await daemon.service.startServiceRun({
      service: "lean-factory",
      graphId: DRAFT.id,
      graphVersion: 1,
      request: "Issue #10",
      runKey: "issue-10",
      directory: workDir,
      allowedRootDirectory: workDir,
      runsCommandsFreely: true,
    }),
  ).toEqual({ kind: "already", runId: startedRun.runId });

  await expect.poll(() => daemon.starts.map((start) => start.step.name)).toContain("Build");
  const build = daemon.starts.findLast((candidate) => candidate.step.name === "Build")!;
  await expect
    .poll(
      async () => (await daemon.service.viewRun(startedRun.runId, threadOf(build)))?.atWork.length,
    )
    .toBe(1);

  // Chat threads that do not run a step cannot view or control a service-owned run;
  // another service cannot control it either.
  expect(await daemon.service.viewRun(startedRun.runId, STARTER)).toBeNull();
  expect(await daemon.service.viewRun(startedRun.runId, threadOf(build))).not.toBeNull();
  expect(
    (await daemon.service.stopRun(startedRun.runId, { kind: "thread", agentId: STARTER.agentId }))
      .kind,
  ).toBe("refused");
  expect(
    (await daemon.service.pauseRun(startedRun.runId, { kind: "service", service: "other-svc" }))
      .kind,
  ).toBe("refused");

  // Summary and detail omit startedByAgentId for threadless runs.
  const summary = await daemon.service.summarizeRun(startedRun.runId);
  expect(summary?.startedByAgentId).toBeUndefined();
  const detail = await daemon.service.showRun(startedRun.runId);
  expect(detail?.startedByAgentId).toBeUndefined();

  // Owning service and owner can pause, resume, and stop.
  expect(
    await daemon.service.pauseRun(startedRun.runId, { kind: "service", service: "lean-factory" }),
  ).toEqual({ kind: "done" });
  expect(await daemon.service.resumeRun(startedRun.runId, { kind: "owner" })).toEqual({
    kind: "done",
  });
  expect(
    await daemon.service.stopRun(startedRun.runId, { kind: "service", service: "lean-factory" }),
  ).toEqual({ kind: "stopping" });
  await expect
    .poll(async () => (await daemon.service.summarizeRun(startedRun.runId))?.state)
    .toBe("ended");
  expect((await daemon.service.summarizeRun(startedRun.runId))?.stoppedBy).toBe("service");
  await daemon.service.close();
});

it("serializes concurrent claimed and unclaimed starts with the same runKey so no claim is stranded", async () => {
  const { claims: baseClaims, state } = sharedClaims();
  const takeStarted = Promise.withResolvers<void>();
  const finishTake = Promise.withResolvers<void>();
  const claims: WorkClaims = {
    ...baseClaims,
    async take(item, generation) {
      takeStarted.resolve();
      await finishTake.promise;
      return baseClaims.take(item, generation);
    },
  };
  const issue: WorkItem = { kind: "issue", repository: "owner/repository", number: 42 };
  const daemon = boot(claims, () => false);
  await daemon.service.saveGraph(DRAFT);

  const claimedStart = daemon.service.startRun({
    ...START,
    runKey: "same-key-race",
    workItem: issue,
  });
  await takeStarted.promise;
  const unclaimedStart = daemon.service.startRun({
    ...START,
    runKey: "same-key-race",
  });
  // Give an unserialized unclaimed start time to write run.json before take() resolves.
  await new Promise((resolve) => setTimeout(resolve, 25));
  finishTake.resolve();

  const [firstVerdict, secondVerdict] = await Promise.all([claimedStart, unclaimedStart]);
  expect([firstVerdict.kind, secondVerdict.kind].toSorted()).toEqual(["already", "started"]);
  const runId = firstVerdict.kind === "refused" ? "" : firstVerdict.runId;
  expect(runId).toBeTruthy();

  expect(await daemon.service.stopRun(runId, { kind: "owner" })).toEqual({ kind: "stopping" });
  await expect.poll(async () => (await daemon.service.summarizeRun(runId))?.state).toBe("ended");
  await expect.poll(() => state.held.size).toBe(0);

  const leanVerdict = await daemon.service.guardLeanTurnOn("owner/repository", async () => "on");
  expect(leanVerdict).toEqual({ kind: "allowed", value: "on" });
  await daemon.service.close();
});

it("refuses empty allowedRootDirectory and permits valid descendants under root '/'", async () => {
  const daemon = boot();
  await daemon.service.saveGraph(DRAFT);
  const workDir = path.join(home, "work-root-check");
  await mkdir(workDir, { recursive: true });

  const emptyRoot = await daemon.service.startServiceRun({
    service: "lean-factory",
    graphId: DRAFT.id,
    graphVersion: 1,
    request: "Empty root check",
    runKey: "empty-root",
    directory: workDir,
    allowedRootDirectory: "",
    runsCommandsFreely: true,
  });
  expect(emptyRoot.kind).toBe("refused");

  const slashRoot = await daemon.service.startServiceRun({
    service: "lean-factory",
    graphId: DRAFT.id,
    graphVersion: 1,
    request: "Slash root check",
    runKey: "slash-root",
    directory: workDir,
    allowedRootDirectory: "/",
    runsCommandsFreely: true,
  });
  expect(slashRoot.kind).toBe("started");
  if (slashRoot.kind === "started") {
    await daemon.service.stopRun(slashRoot.runId, { kind: "owner" });
    await expect
      .poll(async () => (await daemon.service.summarizeRun(slashRoot.runId))?.state)
      .toBe("ended");
  }
  await daemon.service.close();
});

it("drains in-flight driver turns on close() so immediate teardown produces zero run-failed errors", async () => {
  for (let i = 0; i < 25; i += 1) {
    const runHome = await mkdtemp(path.join(os.tmpdir(), `paseo-close-drain-${i}-`));
    const problems: RunProblem[] = [];
    let markEnded = () => {};
    const endedDone = new Promise<void>((resolve) => {
      markEnded = resolve;
    });
    const service = createRunService({
      home: runHome,
      now: () => new Date("2026-12-28T16:00:00.000Z"),
      actions: new Set(),
      onProblem: (problem) => problems.push(problem),
      outside: (report) => ({
        doers: {
          agent: {
            start: async () => ({ kind: "thread", agentId: "unused" }),
            stop: async () => {},
            check: async () => {},
          },
          borrowed: {
            start: async (start) => {
              queueMicrotask(() => {
                void report.finish(start.run.runId, {
                  ticket: start.ticket,
                  outcome: "done",
                  result: { values: {}, summary: "", attachments: [], commit: null },
                });
              });
              return { kind: "queue", agentId: "worker-1" };
            },
            stop: async () => {},
            check: async () => {},
          },
          check: {
            start: async () => ({ kind: "command" }),
            stop: async () => {},
            check: async () => {},
          },
          wait: {
            start: async () => ({ kind: "command" }),
            stop: async () => {},
            check: async () => {},
          },
          you: {
            start: async () => ({ kind: "question", questionId: "unused" }),
            stop: async () => {},
            check: async () => {},
          },
        },
        questions: {
          askYou: async () => {},
          runEnded: async () => {
            markEnded();
          },
        },
        hasBegun: async () => false,
        noticeBriefs: async () => {},
        close: async () => {},
      }),
    });

    const saved = await service.saveGraph({
      format: 1,
      id: "quick-drain",
      name: "Quick drain",
      changesFiles: false,
      spendingLimitTokens: null,
      items: [
        {
          kind: "step",
          name: "Do",
          brief: "Finish immediately",
          doer: { by: "existing-thread", thread: "worker-1" },
          outcomes: ["done"],
          again: [],
          timeLimitMinutes: null,
          gives: [],
        },
      ],
    });
    expect(saved.kind).toBe("saved");
    if (saved.kind !== "saved") throw new Error("expected saved");

    const runStart = await service.startRun({
      graphId: saved.graph.id,
      graphVersion: saved.graph.version,
      request: "Drain check",
      runKey: `drain-${i}`,
      callerAgentId: "coord-1",
      directory: runHome,
      callerDirectory: runHome,
      callerRunsCommandsFreely: true,
      callerMaySendMessages: true,
    });
    expect(runStart.kind).toBe("started");
    await endedDone;
    await service.close();
    await rm(runHome, { recursive: true, force: true });
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(problems).toEqual([]);
  }
});

it("drains in-flight service.recover() storage reads on close() without emitting run-failed errors", async () => {
  for (let i = 0; i < 15; i += 1) {
    const runHome = await mkdtemp(path.join(os.tmpdir(), `paseo-recover-close-${i}-`));
    const problems: RunProblem[] = [];
    const makeService = () =>
      createRunService({
        home: runHome,
        now: () => new Date("2026-12-28T16:00:00.000Z"),
        actions: new Set(),
        onProblem: (problem) => problems.push(problem),
        outside: () => ({
          doers: {
            agent: {
              start: async () => ({ kind: "thread", agentId: "t1" }),
              stop: async () => {},
              check: async () => {},
            },
            borrowed: {
              start: async () => ({ kind: "queue", agentId: "w1" }),
              stop: async () => {},
              check: async () => {},
            },
            check: {
              start: async () => ({ kind: "command" }),
              stop: async () => {},
              check: async () => {},
            },
            wait: {
              start: async () => ({ kind: "command" }),
              stop: async () => {},
              check: async () => {},
            },
            you: {
              start: async () => ({ kind: "question", questionId: "q1" }),
              stop: async () => {},
              check: async () => {},
            },
          },
          questions: { askYou: async () => {}, runEnded: async () => {} },
          hasBegun: async () => false,
          noticeBriefs: async () => {},
          close: async () => {},
        }),
      });

    const first = makeService();
    const saved = await first.saveGraph(DRAFT);
    if (saved.kind !== "saved") throw new Error("expected saved");
    const startedRun = await first.startRun({
      graphId: saved.graph.id,
      graphVersion: saved.graph.version,
      request: "Recover race",
      runKey: `rec-${i}`,
      callerAgentId: "coord-1",
      directory: runHome,
      callerDirectory: runHome,
      callerRunsCommandsFreely: true,
      callerMaySendMessages: true,
    });
    expect(startedRun.kind).toBe("started");
    await first.close();

    const second = makeService();
    // Kick off recover() and immediately close() + delete runHome; close() must drain storage reads
    // and prevent recover() from reentering the driver or reporting run-failed after teardown.
    const recovering = second.recover();
    await second.close();
    await rm(runHome, { recursive: true, force: true });
    await recovering;
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(problems).toEqual([]);
  }
});

it("refuses delayed claimed startRun after close(), drains step-queue reads, and suppresses late retry runEnded errors", async () => {
  const idleDoers = {
    agent: {
      start: async () => ({ kind: "thread" as const, agentId: "t1" }),
      stop: async () => {},
      check: async () => {},
    },
    borrowed: {
      start: async () => ({ kind: "queue" as const, agentId: "w1" }),
      stop: async () => {},
      check: async () => {},
    },
    check: {
      start: async () => ({ kind: "command" as const }),
      stop: async () => {},
      check: async () => {},
    },
    wait: {
      start: async () => ({ kind: "command" as const }),
      stop: async () => {},
      check: async () => {},
    },
    you: {
      start: async () => ({ kind: "question" as const, questionId: "q1" }),
      stop: async () => {},
      check: async () => {},
    },
  };

  // 1) Stale Service A whose claim take() resolves after bounded shutdown must refuse start
  //    WITHOUT releasing the claim adopted by replacement Service B retrying the same runKey.
  const claimHome = await mkdtemp(path.join(os.tmpdir(), "paseo-claim-close-"));
  const claimAEntered = Promise.withResolvers<void>();
  const claimAGate = Promise.withResolvers<void>();
  let takeCalls = 0;
  let heldGeneration: string | null = null;
  let releasedCalls = 0;
  const claimProblemsA: RunProblem[] = [];
  const claimProblemsB: RunProblem[] = [];
  const handoffClaims: WorkClaims = {
    async take(_item, generation) {
      takeCalls += 1;
      const callNum = takeCalls;
      heldGeneration = generation;
      if (callNum === 1) {
        claimAEntered.resolve();
        await claimAGate.promise;
      }
      return { kind: "taken", expiresAtMs: Date.now() + 7_200_000, continueFrom: null };
    },
    async renew(_item, generation) {
      return heldGeneration === generation
        ? { kind: "held", expiresAtMs: Date.now() + 7_200_000 }
        : { kind: "lost" };
    },
    async release(_item, generation) {
      releasedCalls += 1;
      if (heldGeneration === generation) heldGeneration = null;
    },
    async check(_item, generation) {
      return heldGeneration === generation
        ? { kind: "held", expiresAtMs: Date.now() + 7_200_000 }
        : { kind: "lost" };
    },
    async push() {
      return "landed";
    },
  };
  const serviceA = createRunService({
    home: claimHome,
    now: () => new Date("2026-12-28T16:00:00.000Z"),
    actions: new Set(),
    claimsFor: () => handoffClaims,
    onProblem: (p) => claimProblemsA.push(p),
    outside: () => ({
      doers: idleDoers,
      questions: { askYou: async () => {}, runEnded: async () => {} },
      hasBegun: async () => false,
      noticeBriefs: async () => {},
      close: async () => {},
    }),
  });
  const savedClaim = await serviceA.saveGraph(DRAFT);
  if (savedClaim.kind !== "saved") throw new Error("expected saved");
  const startRequest = {
    graphId: savedClaim.graph.id,
    graphVersion: savedClaim.graph.version,
    request: "Claimed close race",
    runKey: "claim-close-1",
    callerAgentId: "coord-1",
    directory: claimHome,
    callerDirectory: claimHome,
    callerRunsCommandsFreely: true,
    callerMaySendMessages: true,
    workItem: { kind: "job" as const, repository: "o/r", name: "j" },
  };
  const startA = serviceA.startRun(startRequest);
  await claimAEntered.promise;
  // Bounded close() completes even while A's claim take() is still in flight.
  await serviceA.close();

  // Replacement Service B retries the same runKey, adopts the deterministic claim, and starts its step.
  const stepStartedB = Promise.withResolvers<void>();
  const serviceB = createRunService({
    home: claimHome,
    now: () => new Date("2026-12-28T16:00:01.000Z"),
    actions: new Set(),
    claimsFor: () => handoffClaims,
    onProblem: (p) => claimProblemsB.push(p),
    outside: () => ({
      doers: {
        ...idleDoers,
        agent: {
          start: async () => {
            stepStartedB.resolve();
            return { kind: "thread", agentId: "t-b" };
          },
          stop: async () => {},
          check: async () => {},
        },
      },
      questions: { askYou: async () => {}, runEnded: async () => {} },
      hasBegun: async () => false,
      noticeBriefs: async () => {},
      close: async () => {},
    }),
  });
  const verdictB = await serviceB.startRun(startRequest);
  expect(verdictB.kind).toBe("started");
  await stepStartedB.promise;
  const activeGenB = heldGeneration;
  expect(activeGenB).toBeTruthy();

  // Now Service A's delayed take() resolves: A must refuse its start WITHOUT releasing B's live claim.
  claimAGate.resolve();
  const verdictA = await startA;
  expect(verdictA.kind).toBe("refused");
  expect(releasedCalls).toBe(0);
  expect(heldGeneration).toBe(activeGenB);
  expect(claimProblemsA).toEqual([]);
  expect(claimProblemsB).toEqual([]);
  await serviceB.close();
  await rm(claimHome, { recursive: true, force: true });

  // 1b) Two-service issue-claim handoff when stale Service A's post-close isLeanOn() throws:
  //     host-claims lateRefusal cleanup must NOT call base.release() and invalidate Service B's claim.
  const issueHome = await mkdtemp(path.join(os.tmpdir(), "paseo-issue-claim-close-"));
  const issueAEntered = Promise.withResolvers<void>();
  const issueAGate = Promise.withResolvers<void>();
  let issueTakeCalls = 0;
  let issueHeldGen: string | null = null;
  let issueReleasedCalls = 0;
  let failLeanCheckA = false;
  const issueProblemsA: RunProblem[] = [];
  const issueProblemsB: RunProblem[] = [];
  const issueHandoffClaims: WorkClaims = {
    async take(_item, generation) {
      issueTakeCalls += 1;
      const callNum = issueTakeCalls;
      issueHeldGen = generation;
      if (callNum === 1) {
        issueAEntered.resolve();
        await issueAGate.promise;
      }
      return { kind: "taken", expiresAtMs: Date.now() + 7_200_000, continueFrom: null };
    },
    async renew(_item, generation) {
      return issueHeldGen === generation
        ? { kind: "held", expiresAtMs: Date.now() + 7_200_000 }
        : { kind: "lost" };
    },
    async release(_item, generation) {
      issueReleasedCalls += 1;
      if (issueHeldGen === generation) issueHeldGen = null;
    },
    async check(_item, generation) {
      return issueHeldGen === generation
        ? { kind: "held", expiresAtMs: Date.now() + 7_200_000 }
        : { kind: "lost" };
    },
    async push() {
      return "landed";
    },
  };
  const issueServiceA = createRunService({
    home: issueHome,
    now: () => new Date("2026-12-28T16:00:00.000Z"),
    actions: new Set(),
    claimsFor: () => issueHandoffClaims,
    isLeanOn: () => {
      if (failLeanCheckA) throw new Error("Lean check failed after shutdown");
      return false;
    },
    onProblem: (p) => issueProblemsA.push(p),
    outside: () => ({
      doers: idleDoers,
      questions: { askYou: async () => {}, runEnded: async () => {} },
      hasBegun: async () => false,
      noticeBriefs: async () => {},
      close: async () => {},
    }),
  });
  const savedIssue = await issueServiceA.saveGraph(DRAFT);
  if (savedIssue.kind !== "saved") throw new Error("expected saved");
  const issueStartReq = {
    graphId: savedIssue.graph.id,
    graphVersion: savedIssue.graph.version,
    request: "Issue claim close race",
    runKey: "issue-claim-close-1",
    callerAgentId: "coord-1",
    directory: issueHome,
    callerDirectory: issueHome,
    callerRunsCommandsFreely: true,
    callerMaySendMessages: true,
    workItem: { kind: "issue" as const, repository: "o/r", number: 77 },
  };
  const issueStartA = issueServiceA.startRun(issueStartReq);
  await issueAEntered.promise;
  await issueServiceA.close();
  failLeanCheckA = true;

  const issueStepStartedB = Promise.withResolvers<void>();
  const issueServiceB = createRunService({
    home: issueHome,
    now: () => new Date("2026-12-28T16:00:01.000Z"),
    actions: new Set(),
    claimsFor: () => issueHandoffClaims,
    isLeanOn: () => false,
    onProblem: (p) => issueProblemsB.push(p),
    outside: () => ({
      doers: {
        ...idleDoers,
        agent: {
          start: async () => {
            issueStepStartedB.resolve();
            return { kind: "thread", agentId: "t-issue-b" };
          },
          stop: async () => {},
          check: async () => {},
        },
      },
      questions: { askYou: async () => {}, runEnded: async () => {} },
      hasBegun: async () => false,
      noticeBriefs: async () => {},
      close: async () => {},
    }),
  });
  const issueVerdictB = await issueServiceB.startRun(issueStartReq);
  expect(issueVerdictB.kind).toBe("started");
  await issueStepStartedB.promise;
  const activeIssueGenB = issueHeldGen;
  expect(activeIssueGenB).toBeTruthy();

  issueAGate.resolve();
  const issueVerdictA = await issueStartA;
  expect(issueVerdictA.kind).toBe("refused");
  expect(issueReleasedCalls).toBe(0);
  expect(issueHeldGen).toBe(activeIssueGenB);
  expect(issueProblemsA).toEqual([]);
  expect(issueProblemsB).toEqual([]);
  await issueServiceB.close();
  await rm(issueHome, { recursive: true, force: true });

  // 1c) Service A paused inside its initial isLeanOn() check when close() completes must make
  //     ZERO remote base.take() calls, leaving the issue claim free for Service B under a new runKey.
  const preTakeHome = await mkdtemp(path.join(os.tmpdir(), "paseo-pretake-close-"));
  const leanCheckEntered = Promise.withResolvers<void>();
  const leanCheckGate = Promise.withResolvers<void>();
  let preTakeRemoteTakes = 0;
  let preTakeHolder: string | null = null;
  const preTakeClaims: WorkClaims = {
    async take(_item, generation) {
      preTakeRemoteTakes += 1;
      if (preTakeHolder && preTakeHolder !== generation) {
        return { kind: "elsewhere", installation: null };
      }
      preTakeHolder = generation;
      return { kind: "taken", expiresAtMs: Date.now() + 7_200_000, continueFrom: null };
    },
    async renew(_item, generation) {
      return preTakeHolder === generation
        ? { kind: "held", expiresAtMs: Date.now() + 7_200_000 }
        : { kind: "lost" };
    },
    async release(_item, generation) {
      if (preTakeHolder === generation) preTakeHolder = null;
    },
    async check(_item, generation) {
      return preTakeHolder === generation
        ? { kind: "held", expiresAtMs: Date.now() + 7_200_000 }
        : { kind: "lost" };
    },
    async push() {
      return "landed";
    },
  };
  const preTakeServiceA = createRunService({
    home: preTakeHome,
    now: () => new Date("2026-12-28T16:00:00.000Z"),
    actions: new Set(),
    claimsFor: () => preTakeClaims,
    isLeanOn: async () => {
      leanCheckEntered.resolve();
      await leanCheckGate.promise;
      return false;
    },
    onProblem: () => {},
    outside: () => ({
      doers: idleDoers,
      questions: { askYou: async () => {}, runEnded: async () => {} },
      hasBegun: async () => false,
      noticeBriefs: async () => {},
      close: async () => {},
    }),
  });
  const savedPreTake = await preTakeServiceA.saveGraph(DRAFT);
  if (savedPreTake.kind !== "saved") throw new Error("expected saved");
  const preTakeStartA = preTakeServiceA.startRun({
    graphId: savedPreTake.graph.id,
    graphVersion: savedPreTake.graph.version,
    request: "Pre-take close race A",
    runKey: "pre-take-a",
    callerAgentId: "coord-1",
    directory: preTakeHome,
    callerDirectory: preTakeHome,
    callerRunsCommandsFreely: true,
    callerMaySendMessages: true,
    workItem: { kind: "issue", repository: "o/r", number: 88 },
  });
  await leanCheckEntered.promise;
  await preTakeServiceA.close();
  leanCheckGate.resolve();
  expect((await preTakeStartA).kind).toBe("refused");
  expect(preTakeRemoteTakes).toBe(0);
  expect(preTakeHolder).toBeNull();

  const preTakeServiceB = createRunService({
    home: preTakeHome,
    now: () => new Date("2026-12-28T16:00:01.000Z"),
    actions: new Set(),
    claimsFor: () => preTakeClaims,
    isLeanOn: () => false,
    onProblem: () => {},
    outside: () => ({
      doers: idleDoers,
      questions: { askYou: async () => {}, runEnded: async () => {} },
      hasBegun: async () => false,
      noticeBriefs: async () => {},
      close: async () => {},
    }),
  });
  const preTakeVerdictB = await preTakeServiceB.startRun({
    graphId: savedPreTake.graph.id,
    graphVersion: savedPreTake.graph.version,
    request: "Pre-take close race B",
    runKey: "pre-take-b",
    callerAgentId: "coord-1",
    directory: preTakeHome,
    callerDirectory: preTakeHome,
    callerRunsCommandsFreely: true,
    callerMaySendMessages: true,
    workItem: { kind: "issue", repository: "o/r", number: 88 },
  });
  expect(preTakeVerdictB.kind).toBe("started");
  expect(preTakeRemoteTakes).toBe(1);
  await preTakeServiceB.close();
  await rm(preTakeHome, { recursive: true, force: true });

  // 2) Borrowed-thread step-queue lookup racing with close() and deleted storage emits zero run-failed.
  const queueHome = await mkdtemp(path.join(os.tmpdir(), "paseo-queue-close-"));
  const queueProblems: RunProblem[] = [];
  const queueController = new AbortController();
  let waitForTurnFn!: RunFacts["waitForTurn"];
  let startForQueue!: StepToStart;
  const borrowedStarted = Promise.withResolvers<void>();
  const queueService = createRunService({
    home: queueHome,
    now: () => new Date("2026-12-28T16:00:00.000Z"),
    actions: new Set(),
    onProblem: (p) => queueProblems.push(p),
    outside: (_report, _stepDir, facts) => {
      waitForTurnFn = facts.waitForTurn;
      return {
        doers: {
          ...idleDoers,
          borrowed: {
            start: async (start) => {
              startForQueue = start;
              borrowedStarted.resolve();
              return { kind: "queue", agentId: "w1" };
            },
            stop: async () => {},
            check: async () => {},
          },
        },
        questions: { askYou: async () => {}, runEnded: async () => {} },
        hasBegun: async () => false,
        noticeBriefs: async () => {},
        close: async () => {
          queueController.abort();
        },
      };
    },
  });
  const savedQueue = await queueService.saveGraph({
    format: 1,
    id: "queue-drain",
    name: "Queue drain",
    changesFiles: false,
    spendingLimitTokens: null,
    items: [
      {
        kind: "step",
        name: "Borrowed",
        brief: "Wait for turn",
        doer: { by: "existing-thread", thread: "w1" },
        outcomes: ["done"],
        again: [],
        timeLimitMinutes: null,
        gives: [],
      },
    ],
  });
  if (savedQueue.kind !== "saved") throw new Error("expected saved");
  await queueService.startRun({
    graphId: savedQueue.graph.id,
    graphVersion: savedQueue.graph.version,
    request: "Queue close race",
    runKey: "queue-close-1",
    callerAgentId: "coord-1",
    directory: queueHome,
    callerDirectory: queueHome,
    callerRunsCommandsFreely: true,
    callerMaySendMessages: true,
  });
  await borrowedStarted.promise;
  // Trigger a queue lookup right as we close and remove runs storage.
  const waitingTurn = waitForTurnFn(startForQueue, queueController.signal).catch(() => undefined);
  await queueService.close();
  await rm(queueHome, { recursive: true, force: true });
  await waitingTurn;
  await new Promise((resolve) => setTimeout(resolve, 15));
  expect(queueProblems).toEqual([]);

  // 3) Delayed runEnded() during a scheduled recovery retry rejects after close() with zero late run-failed.
  const retryHome = await mkdtemp(path.join(os.tmpdir(), "paseo-retry-close-"));
  const retryProblems: RunProblem[] = [];
  const scheduledCallbacks: Array<() => void> = [];
  const runEndedEntered = Promise.withResolvers<void>();
  const runEndedReject = Promise.withResolvers<void>();
  let failRunEnded = false;
  let runEndedCount = 0;
  let retryReport!: RunReport;
  const finishBorrowed = (start: StepToStart): void => {
    void retryReport.finish(start.run.runId, {
      ticket: start.ticket,
      outcome: "done",
      result: { values: {}, summary: "", attachments: [], commit: null },
    });
  };

  const retryService = createRunService({
    home: retryHome,
    now: () => new Date("2026-12-28T16:00:00.000Z"),
    actions: new Set(),
    onProblem: (p) => retryProblems.push(p),
    schedule: (_ms, work) => {
      scheduledCallbacks.push(work);
      return () => {};
    },
    outside: (report, _stepDir, facts) => {
      retryReport = report;
      return {
        doers: {
          ...idleDoers,
          borrowed: {
            start: async (start) => {
              await facts.waitForTurn(start, new AbortController().signal);
              queueMicrotask(() => finishBorrowed(start));
              return { kind: "queue", agentId: "w1" };
            },
            stop: async () => {},
            check: async () => {},
          },
        },
        questions: {
          askYou: async () => {},
          runEnded: async () => {
            runEndedCount += 1;
            if (runEndedCount === 1) {
              throw new Error("initial runEnded failure to trigger scheduled retry");
            }
            runEndedEntered.resolve();
            await runEndedReject.promise;
            if (failRunEnded) throw new Error("late post-close runEnded failure");
          },
        },
        hasBegun: async () => false,
        noticeBriefs: async () => {},
        close: async () => {},
      };
    },
  });
  const savedRetry = await retryService.saveGraph({
    format: 1,
    id: "retry-drain",
    name: "Retry drain",
    changesFiles: false,
    spendingLimitTokens: null,
    items: [
      {
        kind: "step",
        name: "Do",
        brief: "Finish once",
        doer: { by: "existing-thread", thread: "w1" },
        outcomes: ["done"],
        again: [],
        timeLimitMinutes: null,
        gives: [],
      },
    ],
  });
  if (savedRetry.kind !== "saved") throw new Error("expected saved");
  await retryService.startRun({
    graphId: savedRetry.graph.id,
    graphVersion: savedRetry.graph.version,
    request: "Retry close race",
    runKey: "retry-close-1",
    callerAgentId: "coord-1",
    directory: retryHome,
    callerDirectory: retryHome,
    callerRunsCommandsFreely: true,
    callerMaySendMessages: true,
  });
  await expect.poll(() => retryProblems.length).toBe(1);
  expect(scheduledCallbacks.length).toBeGreaterThan(0);
  const priorProblems = retryProblems.length;

  scheduledCallbacks.shift()!();
  await runEndedEntered.promise;
  await retryService.close();
  failRunEnded = true;
  runEndedReject.resolve();
  await rm(retryHome, { recursive: true, force: true });
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(retryProblems.length).toBe(priorProblems);
});
