import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";

import type { StepToStart } from "../engine/driver.js";
import type { GraphStep, StepCommand } from "../graph/schema.js";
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
    given: { lastResults: [], sidesWithout: [], againResult: null, values: {}, outcomes: [] },
  };
}

/** One daemon's life. The home, and so what a wait wrote down, outlives it. */
function boot() {
  const daemon = {
    reports: [] as string[],
    looks: [] as SignalPlace[],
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
      async look(_signal, at) {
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
