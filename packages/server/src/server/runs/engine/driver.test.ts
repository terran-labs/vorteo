import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { graphSchema, type SavedGraph } from "../graph/schema.js";
import type { RunStart, StepLink, Ticket } from "../record/moves.js";
import { createRunRecordStore, type RunRecordStore } from "../record/store.js";
import {
  createRunDriver,
  type QuestionToAsk,
  type RunDriver,
  type RunPorts,
  type StepToStart,
} from "./driver.js";

const AT = "2026-01-02T03:04:05.000Z";
const RUN = "run-1";
const RESULT = { summary: "", values: {}, commit: null, attachments: [] };
const BY = { kind: "owner" } as const;

function agent(name: string) {
  return { kind: "step", name, doer: { by: "agent-profile", profile: name } };
}

const reviewed: SavedGraph = graphSchema.parse({
  format: 1,
  id: "reviewed-change",
  version: 1,
  name: "Reviewed change",
  spendingLimitTokens: null,
  items: [
    agent("Plan"),
    {
      kind: "together",
      sides: [
        { name: "a", items: [agent("Review A")] },
        { name: "b", items: [agent("Review B")] },
      ],
    },
    {
      kind: "step",
      name: "Tests",
      doer: { by: "command", command: { kind: "check", text: "npm test" } },
    },
  ],
});

const runStart: RunStart = {
  format: 1,
  runId: RUN,
  startedAt: AT,
  request: "Fix the login page",
  directory: "/work",
  fromCommit: null,
  startedBy: { agentId: "agent-1" },
  inner: null,
  graph: { id: reviewed.id, version: reviewed.version },
  spendingLimitTokens: null,
};

interface Outside {
  ports: RunPorts;
  starts: StepToStart[];
  stops: { ticket: Ticket; link: StepLink | null; why: string; step: string | null }[];
  questions: QuestionToAsk[];
  checks: string[];
  ends: string[];
  /** Step names that cannot start. */
  broken: Set<string>;
}

let home: string;
let store: RunRecordStore;

function outside(): Outside {
  const seen: Outside = {
    starts: [],
    stops: [],
    questions: [],
    checks: [],
    ends: [],
    broken: new Set(),
    ports: {
      loadGraph: async () => reviewed,
      async startStep(start) {
        // The move must be on disk before anything outside the record happens.
        const { moves } = await store.read(start.run.runId);
        const written = moves.some(
          (move) => move.move === "about-to-start" && move.ticket.place === start.ticket.place,
        );
        if (!written) throw new Error("started before the record said so");
        if (seen.broken.has(start.step.name)) throw new Error("no account has room");
        seen.starts.push(start);
        return { kind: "thread", agentId: `thread-${start.step.name}` };
      },
      async stopStep({ ticket, link, why, step }) {
        seen.stops.push({ ticket, link, why, step: step?.name ?? null });
      },
      async askYou(question) {
        seen.questions.push(question);
      },
      async checkStep({ step }) {
        seen.checks.push(step.name);
      },
      async runEnded(_run, end) {
        seen.ends.push(end);
      },
    },
  };
  return seen;
}

/** Every call waits for what follows from it, so a test reads in the order things happen. */
function driverFor(seen: Outside): RunDriver {
  const driver = createRunDriver({ store, ports: seen.ports });
  const settling = <Args extends [string, ...unknown[]], Result>(
    call: (...args: Args) => Promise<Result>,
  ) => {
    return async (...args: Args): Promise<Result> => {
      const result = await call(...args);
      await driver.settled(args[0]);
      return result;
    };
  };
  return {
    ...driver,
    async start(run) {
      await driver.start(run);
      await driver.settled(run.runId);
    },
    finish: settling(driver.finish),
    trouble: settling(driver.trouble),
    answer: settling(driver.answer),
    resume: settling(driver.resume),
    stop: settling(driver.stop),
    recover: settling(driver.recover),
  };
}

function ticketOf(seen: Outside, name: string): Ticket {
  const start = seen.starts.findLast((candidate) => candidate.step.name === name);
  if (!start) throw new Error(`${name} was never started`);
  return start.ticket;
}

async function movesMade(): Promise<string[]> {
  const { moves } = await store.read(RUN);
  return moves.map((move) => move.move);
}

function names(seen: Outside): string[] {
  return seen.starts.map((start) => start.step.name);
}

beforeEach(async () => {
  home = await mkdtemp(path.join(os.tmpdir(), "paseo-run-driver-"));
  store = createRunRecordStore({ home, now: () => new Date(AT) });
});

afterEach(async () => {
  await rm(home, { recursive: true, force: true });
});

describe("run driver", () => {
  it("starts every step once, also when two sides finish at the same moment", async () => {
    const seen = outside();
    const driver = driverFor(seen);

    await driver.start(runStart);
    expect(names(seen)).toEqual(["Plan"]);

    await driver.finish(RUN, { ticket: ticketOf(seen, "Plan"), outcome: "done", result: RESULT });
    expect(names(seen).toSorted()).toEqual(["Plan", "Review A", "Review B"]);

    const verdicts = await Promise.all(
      ["Review A", "Review B"].map((name) =>
        driver.finish(RUN, { ticket: ticketOf(seen, name), outcome: "done", result: RESULT }),
      ),
    );
    expect(verdicts.map((verdict) => verdict.kind)).toEqual(["accepted", "accepted"]);
    expect(names(seen).filter((name) => name === "Tests")).toEqual(["Tests"]);

    const tests = ticketOf(seen, "Tests");
    await driver.finish(RUN, { ticket: tests, outcome: "passed", result: RESULT });
    const again = await driver.finish(RUN, { ticket: tests, outcome: "passed", result: RESULT });
    expect(again.kind).toBe("already");
    expect(seen.ends).toEqual(["Done"]);
    expect((await driver.advance(RUN)).ended).toBe("Done");
  });

  it("after a restart looks at steps that were at work and starts none of them twice", async () => {
    const before = outside();
    const first = driverFor(before);
    await first.start(runStart);
    await first.finish(RUN, { ticket: ticketOf(before, "Plan"), outcome: "done", result: RESULT });

    const after = outside();
    await driverFor(after).recover(RUN);

    expect(after.checks.toSorted()).toEqual(["Review A", "Review B"]);
    expect(names(after)).toEqual([]);
  });

  it("starts again a step whose start was written but never made", async () => {
    await store.create(runStart);
    const plan: Ticket = { place: "0", try: 1, attempt: 1 };
    await store.append(RUN, { move: "about-to-start", ticket: plan });

    const seen = outside();
    // While its lock is in doubt the run begins nothing.
    let holdsLock = false;
    const unsure = createRunDriver({ store, ports: seen.ports, mayWork: () => holdsLock });
    await unsure.recover(RUN);
    await unsure.settled(RUN);
    expect(seen.starts).toEqual([]);
    holdsLock = true;
    await driverFor(seen).recover(RUN);

    expect(seen.starts.map((start) => start.ticket)).toEqual([plan]);
    expect(seen.checks).toEqual([]);
    const { moves } = await store.read(RUN);
    expect(moves.map((move) => move.move)).toEqual(["about-to-start", "started"]);
  });

  it("leaves a paused run paused through a restart, and makes at Resume the start it held back", async () => {
    await store.create(runStart);
    const plan: Ticket = { place: "0", try: 1, attempt: 1 };
    // The start was written, then Pause, and the daemon went down before the start was made.
    await store.append(RUN, { move: "about-to-start", ticket: plan });
    await store.append(RUN, { move: "paused", by: BY });

    const seen = outside();
    const pauses: boolean[] = [];
    const driver = createRunDriver({
      store,
      ports: seen.ports,
      onPauseChange: (_runId, paused) => pauses.push(paused),
    });
    await driver.recover(RUN);
    await driver.settled(RUN);
    expect(names(seen)).toEqual([]);
    expect(await driver.pause(RUN, BY)).toEqual({ kind: "already" });
    expect(await driver.resume(RUN, BY)).toEqual({ kind: "done" });
    expect(await driver.resume(RUN, BY)).toEqual({ kind: "already" });
    await driver.settled(RUN);
    expect(seen.starts.map((start) => start.ticket)).toEqual([plan]);

    // Paused again with that step at work: its result is kept, and nothing follows from it.
    await driver.pause(RUN, BY);
    await driver.finish(RUN, { ticket: plan, outcome: "done", result: RESULT });
    await driver.settled(RUN);
    expect(names(seen)).toEqual(["Plan"]);
    expect(await movesMade()).toEqual([
      "about-to-start",
      "paused",
      "resumed",
      "started",
      "paused",
      "finished",
    ]);

    await driver.stop(RUN);
    await driver.settled(RUN);
    expect(seen.ends).toEqual(["Stopped"]);
    expect((await driver.resume(RUN, BY)).kind).toBe("refused");
    // The first is what the restart found. The rest are the calls that changed something.
    expect(pauses.filter((paused, at) => paused !== pauses[at - 1])).toEqual([true, false, true]);
  });

  it("checks ResumeCondition atomically inside the driver turn before appending resumed", async () => {
    const plan = { place: "0", try: 1, attempt: 1 };
    const serviceActor = { kind: "service" as const, service: "lean-factory" };
    const ownerActor = { kind: "owner" as const };
    await store.create(runStart);
    await store.append(RUN, { move: "about-to-start", ticket: plan });

    const seen = outside();
    const driver = createRunDriver({ store, ports: seen.ports });

    expect(await driver.pause(RUN, serviceActor)).toEqual({ kind: "done" });
    const firstPauseN = (await store.read(RUN)).moves.findLast((m) => m.move === "paused")?.n;
    expect(firstPauseN).toBeTypeOf("number");

    expect(
      (await driver.resume(RUN, serviceActor, { expectedPauseMoveN: (firstPauseN ?? 0) + 99 }))
        .kind,
    ).toBe("refused");
    expect((await driver.resume(RUN, serviceActor, { expectedPauseBy: ownerActor })).kind).toBe(
      "refused",
    );

    expect(await driver.resume(RUN, ownerActor)).toEqual({ kind: "done" });
    expect(await driver.pause(RUN, ownerActor)).toEqual({ kind: "done" });
    const refused = await driver.resume(RUN, serviceActor, {
      expectedPauseMoveN: firstPauseN,
      expectedPauseBy: serviceActor,
    });
    expect(refused.kind).toBe("refused");

    const latest = (await store.read(RUN)).moves.findLast(
      (m) => m.move === "paused" || m.move === "resumed",
    );
    expect(latest?.move).toBe("paused");
    expect(latest?.move === "paused" ? latest.by : null).toEqual(ownerActor);
  });

  it("turns a step that cannot start into trouble You are asked about", async () => {
    const seen = outside();
    seen.broken.add("Plan");
    const driver = driverFor(seen);

    await driver.start(runStart);
    expect(names(seen)).toEqual([]);
    expect(seen.questions).toMatchObject([{ place: "0", outcome: "failed" }]);

    // A restart asks the open question again under the same number, so the port can tell that
    // the question is the same one.
    const restarted = outside();
    await driverFor(restarted).recover(RUN);
    expect(restarted.questions).toEqual(seen.questions);
    expect(names(restarted)).toEqual([]);

    const refused = await driver.answer(RUN, "0", { choice: "skip-side" });
    expect(refused.kind).toBe("refused");

    seen.broken.clear();
    expect((await driver.answer(RUN, "0", { choice: "redo" })).kind).toBe("accepted");
    expect(ticketOf(seen, "Plan")).toEqual({ place: "0", try: 1, attempt: 2 });
  });

  it("after a restart lets Stop win, and never makes an old stop again", async () => {
    await store.create(runStart);
    const plan: Ticket = { place: "0", try: 1, attempt: 1 };
    await store.append(RUN, { move: "about-to-start", ticket: plan });
    // Stop was pressed and the daemon went down before anything was closed.
    await store.append(RUN, { move: "stop-pressed" });

    const seen = outside();
    await driverFor(seen).recover(RUN);
    expect(names(seen)).toEqual([]);
    expect(seen.checks).toEqual([]);
    expect(seen.stops.map((stop) => stop.ticket)).toEqual([plan]);
    expect(seen.ends).toEqual(["Stopped"]);

    // The thread that was stopped may be doing other work by the next restart.
    const later = outside();
    await driverFor(later).recover(RUN);
    expect(later.stops).toEqual([]);
    expect(names(later)).toEqual([]);
  });

  it("after a restart looks at steps at work while another start still waits for room", async () => {
    const before = outside();
    const first = driverFor(before);
    await first.start(runStart);
    await first.finish(RUN, { ticket: ticketOf(before, "Plan"), outcome: "done", result: RESULT });
    // Side A never got its thread written down before the daemon went down.
    const { moves } = await store.read(RUN);
    const linked = moves.filter((move) => move.move === "started").map((move) => move.ticket.place);
    expect(linked.toSorted()).toEqual(["0", "1.s:0.0", "1.s:1.0"]);

    await rm(home, { recursive: true, force: true });
    store = createRunRecordStore({ home, now: () => new Date(AT) });
    await store.create(runStart);
    for (const move of moves) {
      const { n: _n, at: _at, ...body } = move;
      if (body.move === "started" && body.ticket.place === "1.s:0.0") continue;
      await store.append(RUN, body);
    }

    const after = outside();
    const room = Promise.withResolvers<void>();
    const startStep = after.ports.startStep;
    after.ports.startStep = async (start) => {
      await room.promise;
      return startStep(start);
    };
    const driver = createRunDriver({ store, ports: after.ports });
    await driver.recover(RUN);
    expect(after.checks).toEqual(["Review B"]);
    expect(names(after)).toEqual([]);

    room.resolve();
    await driver.settled(RUN);
    expect(names(after)).toEqual(["Review A"]);
  });

  it("answers a finish while the next step is still waiting for room to start", async () => {
    const seen = outside();
    const room = Promise.withResolvers<void>();
    const startStep = seen.ports.startStep;
    seen.ports.startStep = async (start) => {
      if (start.step.name !== "Plan") await room.promise;
      return startStep(start);
    };
    const driver = createRunDriver({ store, ports: seen.ports });
    await driver.start(runStart);
    await driver.settled(RUN);

    // The finishing step holds the room the next steps need until its own call returns.
    const call = { ticket: ticketOf(seen, "Plan"), outcome: "done", result: RESULT };
    expect((await driver.finish(RUN, call)).kind).toBe("accepted");
    expect(names(seen)).toEqual(["Plan"]);

    room.resolve();
    await driver.settled(RUN);
    expect(names(seen).toSorted()).toEqual(["Plan", "Review A", "Review B"]);
  });

  it("stops a step whose start got through after Stop, before the stop is written down", async () => {
    const seen = outside();
    const atPort = Promise.withResolvers<void>();
    const stopAsked = Promise.withResolvers<void>();
    const startStep = seen.ports.startStep;
    const stopStep = seen.ports.stopStep;
    // A port that cannot give the start up: the thread exists by the time it hears of the stop.
    seen.ports.startStep = async (start) => {
      atPort.resolve();
      await stopAsked.promise;
      return startStep(start);
    };
    // The first stop is still being made when the start gets through and writes its link.
    seen.ports.stopStep = async (stop) => {
      await stopStep(stop);
      stopAsked.resolve();
      if (stop.link) return;
      await expect.poll(movesMade).toContain("started");
    };
    const driver = createRunDriver({ store, ports: seen.ports });
    await driver.start(runStart);
    await atPort.promise;
    await driver.stop(RUN);
    await driver.settled(RUN);

    const link = { kind: "thread", agentId: "thread-Plan" };
    expect(seen.stops.map((stop) => stop.link)).toEqual([null, link]);
    const { moves } = await store.read(RUN);
    // The run may end before the stop is written down. The stop never comes before the tie.
    const order = moves.map((move) => move.move);
    expect(order.slice(0, 4)).toEqual(["about-to-start", "stop-pressed", "closed", "started"]);
    expect(order.slice(4).toSorted()).toEqual(["ended", "stop-made"]);
  });

  it("begins no step once Stop is in the record, though its ticket is still open", async () => {
    await store.create(runStart);
    const seen = outside();
    const driver = createRunDriver({ store, ports: seen.ports });
    // Stop is written between the start being owed and the start being made.
    await Promise.all([driver.advance(RUN), driver.stop(RUN)]);
    await driver.settled(RUN);

    expect(names(seen)).toEqual([]);
    expect(seen.ends).toEqual(["Stopped"]);
  });

  it("makes one start for two recoveries, and holds a finish until that start is written", async () => {
    await store.create(runStart);
    const plan: Ticket = { place: "0", try: 1, attempt: 1 };
    await store.append(RUN, { move: "about-to-start", ticket: plan });

    const seen = outside();
    // The first recovery is still finding what is owed when the finish and the second arrive.
    const graphRead = Promise.withResolvers<void>();
    let reads = 0;
    seen.ports.loadGraph = async () => {
      reads += 1;
      if (reads === 1) await graphRead.promise;
      return reviewed;
    };
    const driver = createRunDriver({ store, ports: seen.ports });
    const recoveries = [driver.recover(RUN)];
    const finish = driver.finish(RUN, { ticket: plan, outcome: "done", result: RESULT });
    recoveries.push(driver.recover(RUN));
    graphRead.resolve();
    await Promise.all(recoveries);
    expect((await finish).kind).toBe("accepted");
    await driver.settled(RUN);

    expect(names(seen).filter((name) => name === "Plan")).toEqual(["Plan"]);
    const { moves } = await store.read(RUN);
    expect(moves.slice(0, 3).map((move) => move.move)).toEqual([
      "about-to-start",
      "started",
      "finished",
    ]);
  });

  it("stops the step at work, ends the run and refuses a late finish", async () => {
    const seen = outside();
    const driver = driverFor(seen);
    await driver.start(runStart);
    const plan = ticketOf(seen, "Plan");

    await driver.stop(RUN);

    expect(seen.stops).toEqual([
      {
        ticket: plan,
        link: { kind: "thread", agentId: "thread-Plan" },
        why: "stop",
        step: "Plan",
      },
    ]);
    expect(seen.ends).toEqual(["Stopped"]);
    const late = await driver.finish(RUN, { ticket: plan, outcome: "done", result: RESULT });
    expect(late.kind).toBe("refused");
  });

  it("drains delayed stopOf graph reads on close(), releases pending finishes safely, and returns terminal ended decisions from advance() and recover()", async () => {
    // 1) Delayed stopOf() graph read is drained by close() with zero late errors and zero post-close stopStep.
    await store.create(runStart);
    const seen1 = outside();
    const errors1: unknown[] = [];
    const driver1 = createRunDriver({
      store,
      ports: seen1.ports,
      onError: (_runId, error) => errors1.push(error),
    });
    await driver1.advance(RUN);
    await driver1.settled(RUN);
    const planTicket = ticketOf(seen1, "Plan");
    expect(planTicket).toBeDefined();

    const stopGraphGate = Promise.withResolvers<void>();
    const stopGraphEntered = Promise.withResolvers<void>();
    let interceptStopGraph = false;
    let loadCountAfterStop = 0;
    const baseLoadGraph = seen1.ports.loadGraph;
    seen1.ports.loadGraph = async (id, version) => {
      if (interceptStopGraph) {
        loadCountAfterStop += 1;
        // First loadGraph after stop is inside stop() appendWhen; second is inside writeDue;
        // third is inside stopOf() during perform(stop).
        if (loadCountAfterStop === 3) {
          stopGraphEntered.resolve();
          await stopGraphGate.promise;
        }
      }
      return baseLoadGraph(id, version);
    };
    interceptStopGraph = true;
    await driver1.stop(RUN);
    await stopGraphEntered.promise;

    let closeResolved = false;
    const closing1 = (async () => {
      await driver1.close();
      closeResolved = true;
    })();
    await new Promise((resolve) => setTimeout(resolve, 15));
    expect(closeResolved).toBe(false);

    stopGraphGate.resolve();
    await closing1;
    expect(closeResolved).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 15));
    expect(errors1).toEqual([]);
    expect(seen1.stops).toEqual([]);

    // 2) Pending finish() awaiting a hung startStep releases cleanly on close() without reading deleted storage.
    const run2 = "run-pending-finish-close";
    await store.create({ ...runStart, runId: run2 });
    const seen2 = outside();
    const startGate = Promise.withResolvers<void>();
    const startEntered = Promise.withResolvers<void>();
    seen2.ports.startStep = async (start) => {
      startEntered.resolve();
      await startGate.promise;
      return { kind: "thread", agentId: `thread-${start.step.name}` };
    };
    let rejectReadsAfterClose = false;
    const wrappedStore = {
      ...store,
      read: async (id: string) => {
        if (rejectReadsAfterClose) throw new Error("storage already deleted after close");
        return store.read(id);
      },
    };
    const errors2: unknown[] = [];
    const driver2 = createRunDriver({
      store: wrappedStore,
      ports: seen2.ports,
      onError: (_runId, error) => errors2.push(error),
    });
    const adv2 = driver2.advance(run2);
    await startEntered.promise;
    const pendingFinish = driver2.finish(run2, {
      ticket: { place: "0", try: 1, attempt: 1 },
      outcome: "done",
      result: RESULT,
    });
    await new Promise((resolve) => setTimeout(resolve, 15));

    await driver2.close();
    rejectReadsAfterClose = true;
    const finishVerdict = await pendingFinish;
    expect(finishVerdict.kind).toBe("refused");
    startGate.resolve();
    await adv2;
    await new Promise((resolve) => setTimeout(resolve, 15));
    expect(errors2).toEqual([]);

    // 3) advance() and recover() return the post-append terminal ended decision ("Done") without stale null.
    const run3 = "run-terminal-decision";
    const oneStepGraph: SavedGraph = {
      format: 1,
      id: "one-step",
      version: 1,
      name: "One step",
      changesFiles: false,
      spendingLimitTokens: null,
      items: [
        {
          kind: "step",
          name: "Only",
          brief: "Finish once",
          doer: { by: "agent-profile", profile: "p", otherAccountThan: null, oneAtATime: false },
          outcomes: ["done"],
          again: [],
          timeLimitMinutes: null,
          gives: [],
        },
      ],
    };
    await store.create({ ...runStart, runId: run3, graph: { id: "one-step", version: 1 } });
    const seen3 = outside();
    seen3.ports.loadGraph = async () => oneStepGraph;
    const driver3 = createRunDriver({ store, ports: seen3.ports });
    await driver3.advance(run3);
    await driver3.settled(run3);
    const onlyTicket: Ticket = { place: "0", try: 1, attempt: 1 };
    // Append finished move directly so we observe advance()'s exact return value on the terminal transition.
    await store.append(run3, {
      move: "finished",
      ticket: onlyTicket,
      outcome: "done",
      result: RESULT,
    });
    const terminalAdvance = await driver3.advance(run3);
    expect(terminalAdvance).toEqual({ actions: [], open: [], ended: "Done" });
    expect(seen3.ends).toEqual(["Done"]);

    const seen4 = outside();
    seen4.ports.loadGraph = async () => oneStepGraph;
    const driver4 = createRunDriver({ store, ports: seen4.ports });
    const terminalRecover = await driver4.recover(run3);
    expect(terminalRecover).toEqual({ actions: [], open: [], ended: "Done" });
    expect(seen4.ends).toEqual(["Done"]);

    // 4) Close between the second stopOnce record read settling and stopOf() prevents a late graph load.
    const run5 = "run-second-stop-lookup-close";
    await store.create({ ...runStart, runId: run5 });
    const seen5 = outside();
    const start5Entered = Promise.withResolvers<void>();
    const start5Gate = Promise.withResolvers<void>();
    seen5.ports.startStep = async (start) => {
      start5Entered.resolve();
      await start5Gate.promise;
      return { kind: "thread", agentId: `thread-${start.step.name}` };
    };
    const stopStepCalled = Promise.withResolvers<void>();
    seen5.ports.stopStep = async () => {
      stopStepCalled.resolve();
    };
    let readCallsAfterStop = 0;
    let interceptSecondRead = false;
    const secondReadEntered = Promise.withResolvers<void>();
    const secondReadGate = Promise.withResolvers<void>();
    const wrappedStore5 = {
      ...store,
      read: async (id: string) => {
        const res = await store.read(id);
        if (interceptSecondRead && id === run5) {
          readCallsAfterStop += 1;
          // In stopOnce: first read is before stopOf(first), second read is after pendingStart.done.
          if (readCallsAfterStop === 2) {
            secondReadEntered.resolve();
            await secondReadGate.promise;
          }
        }
        return res;
      },
    };
    let graphLoadsAfterClose = 0;
    let closed5 = false;
    seen5.ports.loadGraph = async () => {
      if (closed5) {
        graphLoadsAfterClose += 1;
        throw new Error("loadGraph must not run after close()");
      }
      return reviewed;
    };
    const errors5: unknown[] = [];
    const driver5 = createRunDriver({
      store: wrappedStore5,
      ports: seen5.ports,
      onError: (_runId, error) => errors5.push(error),
    });
    const adv5 = driver5.advance(run5);
    await start5Entered.promise;

    await driver5.stop(run5);
    await stopStepCalled.promise;
    interceptSecondRead = true;
    start5Gate.resolve();
    await secondReadEntered.promise;

    const close5 = driver5.close();
    closed5 = true;
    secondReadGate.resolve();
    await close5;
    await adv5;
    await new Promise((resolve) => setTimeout(resolve, 15));
    expect(graphLoadsAfterClose).toBe(0);
    expect(errors5).toEqual([]);
  });
});
