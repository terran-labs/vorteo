import { expect, it } from "vitest";

import type { StepToStart } from "../engine/driver.js";
import {
  createAgentStepPort,
  NoRoomYetError,
  type Delivery,
  type ThreadHost,
  type ThreadMessage,
  type ThreadState,
  type ThreadToCreate,
  type TurnEnd,
} from "./agent-step.js";
import { createRunClock } from "./run-clock.js";

const RUN_ID = "run-1";
const ticket = { place: "0", try: 1, attempt: 1 };
const BRIEF_ID = "graph-run:run-1/0/1/1:brief";
const link = { kind: "thread" as const, agentId: "thread-1" };

function buildStep(overrides: Partial<StepToStart["step"]> = {}): StepToStart {
  return {
    run: {
      format: 1,
      runId: RUN_ID,
      startedAt: "2026-12-24T00:00:00.000Z",
      request: "Make the button blue",
      directory: "/work",
      fromCommit: null,
      startedBy: { agentId: "parent" },
      inner: null,
      graph: { id: "small-change", version: 1 },
      spendingLimitTokens: null,
    },
    ticket,
    step: {
      kind: "step",
      name: "Build",
      brief: "Change the color.",
      doer: { by: "agent-profile", profile: "builder", otherAccountThan: null, oneAtATime: false },
      outcomes: [],
      again: [],
      timeLimitMinutes: null,
      gives: [],
      ...overrides,
    },
    given: { lastResults: [], sidesWithout: [], againResult: null, values: {}, outcomes: ["done"] },
  };
}

interface Timer {
  delayMs: number;
  expire: () => void;
}

/** Threads in memory. Messages with an id the thread already has are dropped, as in the daemon. */
class FakeThreads implements ThreadHost {
  readonly created: ThreadToCreate[] = [];
  readonly messages: ThreadMessage[] = [];
  readonly stopped: string[] = [];
  readonly refusals: Error[] = [];
  state: ThreadState = { kind: "idle" };
  endTurn: (end: TurnEnd) => void = () => {};

  /** The next message waits here, as while the daemon loads the thread. */
  loading: Promise<void> = Promise.resolve();
  /** The next look waits here. */
  looking: Promise<void> = Promise.resolve();

  async findThread() {
    return this.created.length ? { agentId: link.agentId, provider: "account-1" } : null;
  }
  async createThread(thread: ThreadToCreate) {
    const refusal = this.refusals.shift();
    if (refusal) throw refusal;
    this.created.push(thread);
    return { agentId: link.agentId, provider: "account-1" };
  }
  async deliver(message: ThreadMessage, signal: AbortSignal): Promise<Delivery> {
    await this.loading;
    signal.throwIfAborted();
    if (this.messages.some(({ messageId }) => messageId === message.messageId)) return "already";
    this.messages.push(message);
    return "sent";
  }
  async stopTurn(agentId: string) {
    this.stopped.push(agentId);
  }
  async look() {
    await this.looking;
    return this.state;
  }
  watch(_agentId: string, onTurnEnd: (end: TurnEnd) => void) {
    this.endTurn = onTurnEnd;
    return () => {
      this.endTurn = () => {};
    };
  }
}

/** Lets every promise that needs no timer settle. */
function settle(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

function setup(threads = new FakeThreads(), waitForTurn = async (): Promise<void> => {}) {
  const timers = new Set<Timer>();
  const troubles: string[][] = [];
  const errors: unknown[] = [];
  const time = { nowMs: 0 };
  const clock = createRunClock({
    nowMs: () => time.nowMs,
    schedule(delayMs, expire) {
      const timer = { delayMs, expire };
      timers.add(timer);
      return () => timers.delete(timer);
    },
  });
  const port = createAgentStepPort({
    host: threads,
    report: {
      async trouble(_runId, _ticket, outcome, summary) {
        troubles.push([outcome, summary]);
      },
    },
    isOpen: async () => true,
    accountOfStep: async (_runId, step) => (step === "Build" ? "account-1" : null),
    waitForTurn,
    onError: (_runId, error) => errors.push(error),
    schedule: clock.schedule,
    whileGoing: clock.whileGoing,
  });
  async function fireNext() {
    const next = [...timers].sort((left, right) => left.delayMs - right.delayMs)[0];
    if (!next) throw new Error("Nothing is scheduled.");
    timers.delete(next);
    next.expire();
    await settle();
  }
  async function endTurn(end: TurnEnd = "ended") {
    threads.endTurn(end);
    if (end === "ended") await fireNext();
  }
  const sentIds = () => threads.messages.map(({ messageId }) => messageId);
  return { port, threads, timers, troubles, errors, clock, time, fireNext, endTurn, sentIds };
}

it("makes one thread and gives one brief when a start is made twice", async () => {
  const { port, threads, sentIds } = setup();
  const step = buildStep();
  expect(await Promise.all([port.start(step), port.start(step)])).toEqual([link, link]);

  // A new daemon that never wrote down the first start.
  const restarted = setup(threads);
  expect(await restarted.port.start(step)).toEqual(link);

  expect(threads.created).toEqual([
    {
      parentAgentId: "parent",
      profileId: "builder",
      title: "Build",
      directory: "/work",
      labels: { "vorteo.graph-run": RUN_ID, "vorteo.graph-ticket": "0/1/1" },
      avoidProvider: null,
    },
  ]);
  expect(sentIds()).toEqual([BRIEF_ID]);
});

it("waits while there is no room, then starts", async () => {
  const { port, threads, fireNext, sentIds, troubles } = setup();
  threads.refusals.push(new NoRoomYetError("full"), new NoRoomYetError("full"));
  const started = port.start(buildStep());
  await settle();
  expect(threads.created).toEqual([]);
  await fireNext();
  await fireNext();
  expect(await started).toEqual(link);
  expect(sentIds()).toEqual([BRIEF_ID]);
  expect(troubles).toEqual([]);
});

it("throws when the thread cannot be made", async () => {
  const { port, threads, timers } = setup();
  threads.refusals.push(new Error("Selected profile not found."));
  await expect(port.start(buildStep())).rejects.toThrow("Selected profile not found.");
  expect(timers.size).toBe(0);
});

function buildReview(otherAccountThan: string): StepToStart {
  return buildStep({
    name: "Review",
    doer: { by: "agent-profile", profile: "reviewer", otherAccountThan, oneAtATime: false },
  });
}

it("refuses a thread on the account of the step it must differ from", async () => {
  const { port, threads } = setup();
  const review = buildReview("Build");
  await expect(port.start(review)).rejects.toThrow('must not share an account with "Build"');
  expect(threads.created[0]?.avoidProvider).toBe("account-1");
  expect(threads.messages).toEqual([]);

  // A daemon that went down after making the thread and before looking at its account.
  await expect(setup(threads).port.start(review)).rejects.toThrow("must not share an account");
  expect(threads.created).toHaveLength(1);
  expect(threads.messages).toEqual([]);

  const unknown = setup();
  await expect(unknown.port.start(buildReview("Plan"))).rejects.toThrow("is not known");
  expect(unknown.threads.created).toEqual([]);
});

it("gives up on a step that never gets room, and says what it waited for", async () => {
  const { port, threads, timers, fireNext } = setup();
  const createThread = threads.createThread.bind(threads);
  threads.createThread = async (thread) => {
    threads.refusals.push(new NoRoomYetError("No other account is free."));
    return createThread(thread);
  };
  const started = expect(port.start(buildStep())).rejects.toThrow("No other account is free.");
  await settle();
  const deadline = [...timers].find(({ delayMs }) => delayMs === 60 * 60_000);
  await fireNext();
  if (deadline) timers.delete(deadline);
  deadline?.expire();
  await started;
  expect(timers.size).toBe(0);
});

it("waits for its turn before anything else, for as long as that takes", async () => {
  const turn = Promise.withResolvers<void>();
  const { port, threads, timers } = setup(new FakeThreads(), () => turn.promise);
  const started = port.start(buildStep({ timeLimitMinutes: 1 }));
  await settle();
  // No limit runs yet: the steps ahead may take longer than this one may.
  expect({ created: threads.created.length, timers: timers.size }).toEqual({
    created: 0,
    timers: 0,
  });
  turn.resolve();
  expect(await started).toEqual(link);
});

it("does not give a reminder that was on its way when the run was paused or the step stopped", async () => {
  const { port, threads, clock, fireNext, endTurn, sentIds, troubles } = setup();
  const step = buildStep();
  await port.start(step);
  const loadedInPause = Promise.withResolvers<void>();
  threads.loading = loadedInPause.promise;
  await endTurn();
  clock.setPaused(RUN_ID, true);
  loadedInPause.resolve();
  await settle();
  expect(sentIds()).toEqual([BRIEF_ID]);

  // It is on its way again after Resume.
  const loaded = Promise.withResolvers<void>();
  threads.loading = loaded.promise;
  clock.setPaused(RUN_ID, false);
  await fireNext();
  const stopped = port.stop({ run: step.run, ticket, step: step.step, why: "stop", link });
  loaded.resolve();
  await stopped;
  expect(sentIds()).toEqual([BRIEF_ID]);
  expect(troubles).toEqual([]);
});

it("reminds a quiet thread twice, then reports trouble, but leaves a held one alone", async () => {
  const { port, threads, fireNext, endTurn, sentIds, troubles } = setup();
  await port.start(buildStep());

  threads.state = { kind: "held", why: "usage limit" };
  await endTurn();
  await endTurn("stopped");
  expect(sentIds()).toEqual([BRIEF_ID]);

  threads.state = { kind: "idle" };
  await endTurn();
  await endTurn();
  expect(sentIds().slice(1)).toEqual([
    "graph-run:run-1/0/1/1:reminder-1",
    "graph-run:run-1/0/1/1:reminder-2",
  ]);
  expect(troubles).toEqual([]);

  await endTurn();
  expect(troubles).toEqual([
    ["failed", "The thread kept ending its turn without finishing the step."],
  ]);
  await expect(fireNext()).rejects.toThrow("Nothing is scheduled.");
});

it("reports a step that ran out of time", async () => {
  const { port, timers, fireNext, troubles } = setup();
  await port.start(buildStep({ timeLimitMinutes: 20 }));
  expect([...timers].map(({ delayMs }) => delayMs)).toEqual([20 * 60_000]);
  await fireNext();
  expect(troubles).toEqual([["timed out", "The step was not done in 20 minutes."]]);
});

it("takes no time, room or reminders from a step while its run is paused", async () => {
  const { port, threads, timers, clock, time, fireNext, sentIds, troubles } = setup();
  threads.refusals.push(new NoRoomYetError("full"));
  const started = port.start(buildStep({ timeLimitMinutes: 20 }));
  await settle();
  clock.setPaused(RUN_ID, true);
  // Neither the next try for room nor the end of the wait for it can come while paused.
  expect(timers.size).toBe(0);
  clock.setPaused(RUN_ID, false);
  await fireNext();
  expect(await started).toEqual(link);

  time.nowMs += 15 * 60_000;
  clock.setPaused(RUN_ID, true);
  threads.endTurn("ended");
  time.nowMs += 60 * 60_000;
  expect(timers.size).toBe(0);
  expect(sentIds()).toEqual([BRIEF_ID]);

  clock.setPaused(RUN_ID, false);
  expect([...timers].map(({ delayMs }) => delayMs)).toEqual([5 * 60_000, 5_000]);

  // Paused once more after the timer fired, while the thread is still being looked at.
  const looked = Promise.withResolvers<void>();
  threads.looking = looked.promise;
  await fireNext();
  clock.setPaused(RUN_ID, true);
  looked.resolve();
  await settle();
  expect(sentIds()).toEqual([BRIEF_ID]);
  expect(timers.size).toBe(0);

  clock.setPaused(RUN_ID, false);
  await fireNext();
  expect(sentIds()).toEqual([BRIEF_ID, "graph-run:run-1/0/1/1:reminder-1"]);
  expect(troubles).toEqual([]);
});

it("stops the thread's turn, and a start that still waits for room", async () => {
  const { port, threads, timers, troubles } = setup();
  const step = buildStep({ timeLimitMinutes: 20 });
  const stop = { run: step.run, ticket, step: step.step, why: "stop" as const };
  await port.start(step);
  await port.stop({ ...stop, link });
  expect(threads.stopped).toEqual([link.agentId]);
  expect(timers.size).toBe(0);

  const waiting = setup();
  waiting.threads.refusals.push(new NoRoomYetError("full"));
  const started = expect(waiting.port.start(step)).rejects.toThrow("stopped before it began");
  await settle();
  await waiting.port.stop({ ...stop, link: null });
  await started;
  expect(waiting.threads.created).toEqual([]);
  expect(troubles).toEqual([]);
});

it("reports nothing for a start that a shutdown cut short", async () => {
  const { port, threads, timers } = setup();
  threads.refusals.push(new NoRoomYetError("draining"));
  let isSettled = false;
  const markSettled = () => {
    isSettled = true;
  };
  void port.start(buildStep()).then(markSettled, markSettled);
  await settle();
  port.close();
  await settle();
  expect({ isSettled, timers: timers.size, created: threads.created.length }).toEqual({
    isSettled: false,
    timers: 0,
    created: 0,
  });
});

it("gives a lost brief again under the same id after a restart, and nudges only at rest", async () => {
  const { port, threads, fireNext, sentIds } = setup();
  threads.state = { kind: "busy" };
  await port.check({ ...buildStep(), link });
  await fireNext();
  expect(sentIds()).toEqual([]);

  threads.state = { kind: "idle" };
  await fireNext();
  expect(sentIds()).toEqual([BRIEF_ID]);

  const restarted = setup(threads);
  await restarted.port.check({ ...buildStep(), link });
  await restarted.fireNext();
  expect(sentIds()).toEqual([BRIEF_ID, "graph-run:run-1/0/1/1:reminder-1"]);
});
