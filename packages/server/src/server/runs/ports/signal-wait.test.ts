import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";

import type { NamedValues } from "../engine/decide.js";
import type { StepToStart } from "../engine/driver.js";
import type { GraphStep, StepCommand } from "../graph/schema.js";
import type { GitHubSignal } from "../graph/signal.js";
import { whenGoneOnFor, type Move } from "../record/moves.js";
import { createRunRecordStore } from "../record/store.js";
import { createSignalWaits, type SignalLook, type SignalPlace } from "./signal-wait.js";

const MINUTE = 60_000;
const ticket = { place: "0", try: 1, attempt: 1 };
let home: string;
let clock: number;

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "signal-wait-"));
  clock = Date.parse("2026-01-02T03:04:05.000Z");
});

afterEach(async () => {
  await rm(home, { recursive: true, force: true });
});

function waitFor(
  signal: Extract<StepCommand, { kind: "wait" }>["signal"],
  target: string,
  timeLimitMinutes: number | null = null,
  values: NamedValues = {},
): StepToStart {
  const step: GraphStep = {
    kind: "step",
    name: "Wait",
    brief: "",
    outcomes: [],
    again: [],
    gives: [],
    timeLimitMinutes,
    doer: { by: "command", command: { kind: "wait", signal, target }, retries: 0 },
  };
  return {
    run: {
      format: 1,
      runId: "run-1",
      directory: "/work",
      startedAt: new Date(clock).toISOString(),
      request: "",
      fromCommit: null,
      startedBy: { agentId: "agent" },
      inner: null,
      graph: { id: "waits", version: 1 },
      spendingLimitTokens: null,
    },
    ticket,
    step,
    given: { lastResults: [], sidesWithout: [], againResult: null, values, outcomes: [] },
  };
}

/** One daemon's life. The home, and so what a wait wrote down, outlives it. */
function boot() {
  const daemon = {
    reports: [] as string[],
    looks: [] as SignalPlace[],
    signals: [] as GitHubSignal[],
    answer: (): SignalLook => ({ kind: "not-yet" }),
    commit: "commit-at-first",
    repository: "owner/at-first",
    moves: [] as Move[],
    timers: [] as { delayMs: number; work: () => void }[],
  };
  const waits = createSignalWaits({
    stepDirectory: createRunRecordStore({ home, now: () => new Date(clock) }).stepDirectory,
    now: () => clock,
    limitEnd: async (_runId, since, limitMs) => whenGoneOnFor(daemon.moves, since, limitMs),
    onProblem: () => {},
    schedule(delayMs, work) {
      const timer = { delayMs, work };
      daemon.timers.push(timer);
      return () => {
        daemon.timers = daemon.timers.filter((other) => other !== timer);
      };
    },
    report: {
      async finish(_runId, call) {
        daemon.reports.push(call.outcome);
        return { kind: "accepted", body: { move: "finished", ...call } };
      },
      async trouble(_runId, _ticket, outcome) {
        daemon.reports.push(outcome);
      },
    },
    host: {
      commitOf: async () => daemon.commit,
      repositoryOf: async () => daemon.repository,
      async look(signal, at) {
        daemon.signals.push(signal);
        daemon.looks.push(at);
        return daemon.answer();
      },
    },
  });
  /** Lets the time pass that the next look waits for, then makes that look. */
  async function nextLook(): Promise<number> {
    const timer = daemon.timers.shift();
    if (!timer) throw new Error("Nothing is scheduled.");
    clock += timer.delayMs;
    timer.work();
    await new Promise((resolve) => setImmediate(resolve));
    return timer.delayMs;
  }
  return { daemon, waits, nextLook };
}

function press(move: "paused" | "resumed", at = clock): Move {
  return { n: 1, at: new Date(at).toISOString(), move, by: { kind: "owner" } };
}

it("carries on the same wait after a restart, for the commit it began with", async () => {
  const input = waitFor("named-checks", "tests", 10);
  const first = boot();
  const link = await first.waits.start(input);
  await first.waits.start(input);
  expect(first.daemon.timers).toHaveLength(1);
  await first.nextLook();
  first.waits.close();
  expect(first.daemon.timers).toEqual([]);

  // The daemon was down for nine minutes, and the directory moved on to another commit, and to
  // another repository with a pull request of the same number.
  clock += 9 * MINUTE;
  const second = boot();
  second.daemon.commit = "commit-made-later";
  second.daemon.repository = "owner/set-later";
  await second.waits.check({ ...input, link });
  await second.nextLook();
  expect(second.daemon.looks).toEqual([
    { repository: "owner/at-first", commit: "commit-at-first" },
  ]);
  expect(second.daemon.reports).toEqual([]);
  // The limit is ten minutes of real time from the first start, not from the restart.
  expect(await second.nextLook()).toBe(MINUTE);
  expect(second.daemon.reports).toEqual(["timed out"]);
  expect(second.daemon.timers).toEqual([]);
});

it("does not count time the run was paused toward the limit, and goes on looking", async () => {
  const { daemon, waits, nextLook } = boot();
  await waits.start(waitFor("pull-request-merged", "#12", 2));
  await nextLook();
  daemon.moves.push(press("paused"));
  for (let look = 0; look < 5; look += 1) await nextLook();
  expect(daemon.looks).toHaveLength(6);
  daemon.moves.push(press("resumed"));
  await nextLook();
  expect(daemon.reports).toEqual([]);
  await nextLook();
  expect(daemon.reports).toEqual(["timed out"]);
});

it("passes when the time comes, or as soon as the signal arrives", async () => {
  const timed = boot();
  await timed.waits.start(waitFor("time", "2"));
  await timed.nextLook();
  await timed.nextLook();
  expect(timed.daemon.reports).toEqual([]);
  await timed.nextLook();
  expect(timed.daemon.reports).toEqual(["passed"]);

  const merged = boot();
  merged.daemon.answer = () => ({ kind: "passed", summary: "Merged." });
  // Arrived while nobody looked, so it counts although the limit has ended as well.
  const input = waitFor("pull-request-merged", "#12", 1);
  await merged.waits.start({ ...input, ticket: { ...ticket, attempt: 2 } });
  clock += 5 * MINUTE;
  await merged.nextLook();
  expect(merged.daemon.reports).toEqual(["passed"]);
});

it.each([
  { name: "the limit", minutes: "20", outcome: "timed out" },
  { name: "the time", minutes: "5", outcome: "passed" },
])("lets $name win when it came first and nobody looked before both had", async (late) => {
  const { daemon, waits, nextLook } = boot();
  const start = clock;
  await waits.start(waitFor("time", late.minutes, 10));
  // A pause after the limit had ended does not put it off.
  daemon.moves.push(press("paused", start + 11 * MINUTE), press("resumed", start + 24 * MINUTE));
  clock += 30 * MINUTE;
  await nextLook();
  expect(daemon.reports).toEqual([late.outcome]);
});

it("does not take GitHub's silence for an answer until it has lasted an hour", async () => {
  const { daemon, waits, nextLook } = boot();
  let silent = true;
  daemon.answer = () => {
    if (silent) throw new Error("GitHub did not answer");
    return { kind: "not-yet" };
  };
  await waits.start(waitFor("pull-request-merged", "#12"));
  for (let look = 0; look < 50; look += 1) await nextLook();
  silent = false;
  await nextLook();
  silent = true;
  for (let look = 0; look < 60; look += 1) await nextLook();
  expect(daemon.reports).toEqual([]);
  await nextLook();
  expect(daemon.reports).toEqual(["failed"]);
});

it("reports nothing for a wait that was stopped, also during a look", async () => {
  const { daemon, waits, nextLook } = boot();
  const input = waitFor("pull-request-merged", "#12");
  const { run, step } = input;
  await waits.start(input);
  daemon.answer = () => {
    void waits.stop({ run, ticket, step, link: null, why: "stop" });
    return { kind: "passed", summary: "Merged." };
  };
  await nextLook();
  expect(daemon.reports).toEqual([]);
  expect(daemon.timers).toEqual([]);
});

it("resolves dynamic PR and commit targets from named values and keeps them pinned across restarts and pauses", async () => {
  const sha = "a".repeat(40);
  const prInput = waitFor("pull-request-merged", "{pr}", 3, {
    pr: "https://github.com/OWNER/AT-FIRST/pull/42",
  });
  const first = boot();
  const link = await first.waits.start(prInput);
  await first.nextLook();
  expect(first.daemon.signals).toEqual([
    { kind: "pull-request", until: "merged", repository: "OWNER/AT-FIRST", number: 42 },
  ]);
  expect(first.daemon.looks).toEqual([{ repository: "OWNER/AT-FIRST", commit: null }]);
  first.daemon.moves.push(press("paused"));
  first.waits.close();

  // After a restart where origin changed and values were omitted, the saved target and repo hold.
  clock += 10 * MINUTE;
  const second = boot();
  second.daemon.repository = "other/repo";
  second.daemon.moves.push(press("paused", clock - 10 * MINUTE), press("resumed", clock));
  await second.waits.check({ ...prInput, given: { ...prInput.given, values: {} }, link });
  await second.nextLook();
  expect(second.daemon.signals).toEqual([
    { kind: "pull-request", until: "merged", repository: "OWNER/AT-FIRST", number: 42 },
  ]);
  expect(second.daemon.looks).toEqual([{ repository: "OWNER/AT-FIRST", commit: null }]);
  expect(second.daemon.reports).toEqual([]);
  second.waits.close();

  // Dynamic workflow + explicit commit SHA and dynamic list of named checks pin the explicit SHA.
  const checksBoot = boot();
  const checksInput = waitFor("named-checks", "@{head_sha}\n{checks}", null, {
    head_sha: sha.toUpperCase(),
    checks: ["lint", "unit tests"],
  });
  await checksBoot.waits.start({ ...checksInput, ticket: { ...ticket, attempt: 2 } });
  await checksBoot.nextLook();
  expect(checksBoot.daemon.signals).toEqual([
    { kind: "named-checks", names: ["lint", "unit tests"], commit: sha },
  ]);
  expect(checksBoot.daemon.looks).toEqual([{ repository: "owner/at-first", commit: sha }]);

  const workflowBoot = boot();
  const workflowInput = waitFor("workflow-run", "{workflow}@{head_sha}", null, {
    workflow: "ci.yml",
    head_sha: sha,
  });
  await workflowBoot.waits.start({ ...workflowInput, ticket: { ...ticket, attempt: 3 } });
  await workflowBoot.nextLook();
  expect(workflowBoot.daemon.signals).toEqual([
    { kind: "workflow-run", workflow: "ci.yml", commit: sha },
  ]);
  expect(workflowBoot.daemon.looks).toEqual([{ repository: "owner/at-first", commit: sha }]);
});

it.each<{
  name: string;
  signal: Extract<StepCommand, { kind: "wait" }>["signal"];
  target: string;
  values: NamedValues;
  message: RegExp;
}>([
  {
    name: "missing named value",
    signal: "pull-request-merged",
    target: "#{pr}",
    values: {},
    message: /needs value "pr"/i,
  },
  {
    name: "empty named value",
    signal: "pull-request-merged",
    target: "{pr}",
    values: { pr: "   " },
    message: /empty/i,
  },
  {
    name: "invalid PR value",
    signal: "pull-request-merged",
    target: "{pr}",
    values: { pr: "not-a-pr" },
    message: /not something this step can wait for/i,
  },
  {
    name: "out-of-repo dynamic PR target",
    signal: "pull-request-merged",
    target: "{pr}",
    values: { pr: "other/repo#12" },
    message: /outside this run's repository/i,
  },
  {
    name: "list value for single-value wait",
    signal: "pull-request-merged",
    target: "{pr}",
    values: { pr: ["12"] },
    message: /list/i,
  },
  {
    name: "invalid commit SHA in workflow wait",
    signal: "workflow-run",
    target: "ci.yml@{head_sha}",
    values: { head_sha: "not-a-sha" },
    message: /not something this step can wait for/i,
  },
  {
    name: "empty check list in named-checks wait",
    signal: "named-checks",
    target: "{checks}",
    values: { checks: ["  "] },
    message: /empty/i,
  },
])(
  "fails cleanly when a dynamic wait resolves to a $name",
  async ({ signal, target, values, message }) => {
    const { daemon, waits } = boot();
    await expect(waits.start(waitFor(signal, target, null, values))).rejects.toThrow(message);
    expect(daemon.timers).toEqual([]);
    expect(daemon.looks).toEqual([]);
  },
);

it("rejects commit-selector injection in workflow-run values and conflicting commit selectors on recovery", async () => {
  const shaA = "a".repeat(40);
  const shaB = "b".repeat(40);

  // Part A: {workflow} cannot inject "@<sha>" at runtime.
  const injected = boot();
  await expect(
    injected.waits.start(
      waitFor("workflow-run", "{workflow}", null, { workflow: `ci.yml@${shaA}` }),
    ),
  ).rejects.toThrow(/commit selector|@/i);
  expect(injected.daemon.timers).toEqual([]);
  expect(injected.daemon.looks).toEqual([]);

  // Part B: Recovery fails cleanly if wait.json target pins a different commit than wait.json commit.
  const store = createRunRecordStore({ home, now: () => new Date(clock) });
  const conflictTicket = { ...ticket, attempt: 2 };
  const dir = store.stepDirectory("run-1", conflictTicket);
  await mkdir(dir, { recursive: true });
  await writeFile(
    join(dir, "wait.json"),
    JSON.stringify({
      since: new Date(clock).toISOString(),
      repository: "owner/at-first",
      commit: shaB,
      target: `ci.yml@${shaA}`,
    }),
  );

  const recovered = boot();
  await recovered.waits.check({
    ...waitFor("workflow-run", "ci.yml@{head_sha}", null, { head_sha: shaA }),
    ticket: conflictTicket,
    link: { kind: "command" },
  });
  expect(recovered.daemon.reports).toEqual(["failed"]);
  expect(recovered.daemon.timers).toEqual([]);
  expect(recovered.daemon.looks).toEqual([]);
});

it("recovers older fixed-text named-checks wait records without placeholder substitution or selector stripping", async () => {
  const recordedCommit = "a".repeat(40);
  const literalShaLine = `@${"b".repeat(40)}`;
  const store = createRunRecordStore({ home, now: () => new Date(clock) });

  const braceTicket = { ...ticket, attempt: 1 };
  await mkdir(store.stepDirectory("run-1", braceTicket), { recursive: true });
  await writeFile(
    join(store.stepDirectory("run-1", braceTicket), "wait.json"),
    JSON.stringify({
      since: new Date(clock).toISOString(),
      repository: "owner/at-first",
      commit: recordedCommit,
    }),
  );

  const selectorTicket = { ...ticket, attempt: 2 };
  await mkdir(store.stepDirectory("run-1", selectorTicket), { recursive: true });
  await writeFile(
    join(store.stepDirectory("run-1", selectorTicket), "wait.json"),
    JSON.stringify({
      since: new Date(clock).toISOString(),
      repository: "owner/at-first",
      commit: recordedCommit,
    }),
  );

  const first = boot();
  await first.waits.check({
    ...waitFor("named-checks", "test {linux}", null, {}),
    ticket: braceTicket,
    link: { kind: "command" },
  });
  await first.nextLook();
  expect(first.daemon.signals).toEqual([
    { kind: "named-checks", names: ["test {linux}"], commit: null },
  ]);
  expect(first.daemon.looks).toEqual([{ repository: "owner/at-first", commit: recordedCommit }]);

  const second = boot();
  await second.waits.check({
    ...waitFor("named-checks", `test\n${literalShaLine}`, null, {}),
    ticket: selectorTicket,
    link: { kind: "command" },
  });
  await second.nextLook();
  expect(second.daemon.signals).toEqual([
    { kind: "named-checks", names: ["test", literalShaLine], commit: null },
  ]);
  expect(second.daemon.looks).toEqual([{ repository: "owner/at-first", commit: recordedCommit }]);
});
