import { mkdtemp, rm, symlink } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";

import { stepLabels } from "./daemon/labels.js";
import type { StepToStart } from "./engine/driver.js";
import type { DoerPort } from "./ports/router.js";
import {
  createRunService,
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
  starts: StepToStart[];
  checks: string[];
  problems: RunProblem[];
  closed: number;
  /** How many more times asking You fails. */
  deaf: number;
  questions: string[];
  later: (() => void)[];
  waits: number[];
}

let home: string;

beforeEach(async () => {
  home = await mkdtemp(path.join(os.tmpdir(), "paseo-run-service-"));
});

afterEach(async () => {
  await rm(home, { recursive: true, force: true });
});

/** A daemon's life: the same home, a new process. */
function boot(): Daemon {
  const daemon = {
    starts: [],
    checks: [],
    problems: [],
    closed: 0,
    deaf: 0,
    questions: [],
    later: [],
    waits: [],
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
    now: () => new Date("2026-01-02T03:04:05.000Z"),
    actions: new Set(),
    onProblem: (problem) => daemon.problems.push(problem),
    schedule(delayMs, work) {
      daemon.waits.push(delayMs);
      daemon.later.push(work);
      return () => {};
    },
    outside(report) {
      daemon.report = report;
      return {
        doers: {
          agent: doer((start) => ({ kind: "thread", agentId: `thread-${start.step.name}` })),
          check: doer(() => ({ kind: "command" })),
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
};
const DONE = { outcome: "done", summary: "Built it.", values: {}, commit: null };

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
  expect((await first.service.stopRun(runId, "stranger")).kind).toBe("refused");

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

it("refuses to start a graph with a step nothing here can do yet", async () => {
  const { service } = boot();
  await service.saveGraph({
    ...DRAFT,
    id: "with-merge",
    items: [
      ...DRAFT.items,
      { kind: "step", name: "Carry over", doer: { by: "existing-thread", thread: "builds" } },
    ],
  });
  const verdict = await service.startRun({ ...START, graphId: "with-merge" });
  expect(verdict).toMatchObject({ kind: "refused" });
  expect(JSON.stringify(verdict)).toContain("Carry over");
  expect(await service.startRun({ ...START, graphId: "missing" })).toMatchObject({
    kind: "refused",
  });
  // A version nobody saved: the caller runs what it read, never "whatever is latest".
  await service.saveGraph(DRAFT);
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
