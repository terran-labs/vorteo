import { expect, it } from "vitest";

import type { StepToStart } from "../engine/driver.js";
import type { ThreadMessage, ThreadState } from "./agent-step.js";
import {
  createBorrowedThreadPort,
  type BorrowedThreadHost,
  type MessagePlace,
} from "./borrowed-thread.js";
import { createRunClock } from "./run-clock.js";

const ticket = { place: "0", try: 1, attempt: 1 };
const link = { kind: "queue" as const, agentId: "installer" };
const install: StepToStart = {
  run: {
    format: 1,
    runId: "run-1",
    startedAt: "2026-12-24T00:00:00.000Z",
    request: "Ship the button",
    directory: "/work",
    fromCommit: null,
    startedBy: { agentId: "starter" },
    inner: null,
    graph: { id: "install", version: 1 },
    spendingLimitTokens: null,
  },
  ticket,
  step: {
    kind: "step",
    name: "Install",
    brief: "Install the build.",
    doer: { by: "existing-thread", thread: link.agentId },
    outcomes: [],
    again: [],
    timeLimitMinutes: 10,
    gives: [],
  },
  given: { lastResults: [], sidesWithout: [], againResult: null, values: {}, outcomes: ["done"] },
};

/** A thread and its queue on disk. Both outlive a daemon. */
class FakeThread implements BorrowedThreadHost {
  readonly queued: ThreadMessage[] = [];
  readonly places = new Map<string, MessagePlace>();
  readonly told: string[] = [];
  state: ThreadState = { kind: "idle" };
  refusal: string | null = null;
  /** The next look waits here. */
  looking: Promise<void> = Promise.resolve();
  changed: (what: "queue" | "turn ended") => void = () => {};

  /** The thread's turn is over, and it takes the next message. */
  take(part: string): void {
    this.places.set(`graph-run:run-1/0/1/1:${part}`, "given");
    this.changed("queue");
  }
  async whyNot() {
    return this.refusal;
  }
  async queue(message: ThreadMessage) {
    const known = this.places.get(message.messageId);
    if (known) return known === "waiting";
    this.places.set(message.messageId, "waiting");
    this.queued.push(message);
    return true;
  }
  async placeOf(_agentId: string, messageId: string) {
    return this.places.get(messageId) ?? "absent";
  }
  async withdraw(_agentId: string, messageId: string) {
    if (this.places.get(messageId) !== "waiting") return false;
    this.places.set(messageId, "absent");
    return true;
  }
  async tell({ text }: ThreadMessage) {
    this.told.push(text);
  }
  async look() {
    await this.looking;
    return this.state;
  }
  watch(_agentId: string, onChange: (what: "queue" | "turn ended") => void) {
    this.changed = onChange;
    return () => {
      this.changed = () => {};
    };
  }
}

function settle(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

/** One daemon's life. */
function boot(host: FakeThread) {
  const timers = new Set<{ delayMs: number; work: () => void }>();
  const reports: string[] = [];
  const clock = createRunClock({
    nowMs: () => 0,
    schedule(delayMs, work) {
      const timer = { delayMs, work };
      timers.add(timer);
      return () => timers.delete(timer);
    },
  });
  const port = createBorrowedThreadPort({
    host,
    report: {
      async briefReceived() {
        reports.push("brief received");
      },
      async trouble(_runId, _ticket, outcome, summary) {
        reports.push(`${outcome}: ${summary}`);
      },
    },
    isOpen: async () => true,
    waitForTurn: async () => {},
    onError(_runId, error) {
      throw error;
    },
    schedule: clock.schedule,
    whileGoing: clock.whileGoing,
  });
  async function endTurn(): Promise<void> {
    host.changed("turn ended");
    const [next] = [...timers].sort((left, right) => left.delayMs - right.delayMs);
    timers.delete(next);
    next.work();
    await settle();
  }
  return { port, reports, timers, clock, endTurn };
}

it("gives a thread one brief across a restart, and reminds it twice before the step fails", async () => {
  const thread = new FakeThread();
  const first = boot(thread);
  expect(await first.port.start(install)).toEqual(link);
  await settle();
  // Time in the queue does not count toward the limit of ten minutes.
  expect([...first.timers].map(({ delayMs }) => delayMs)).not.toContain(600_000);
  first.port.close();
  expect(first.timers.size).toBe(0);

  // The daemon stopped before it wrote down that the brief was queued, so it starts once more.
  const second = boot(thread);
  expect(await second.port.start(install)).toEqual(link);
  thread.take("brief");
  await settle();
  expect(second.reports).toEqual(["brief received"]);
  expect([...second.timers].map(({ delayMs }) => delayMs)).toContain(600_000);

  await second.endTurn();
  thread.take("reminder-1");
  await second.endTurn();
  thread.take("reminder-2");
  await second.endTurn();
  expect(thread.queued.map(({ messageId }) => messageId.split(":").at(-1))).toEqual([
    "brief",
    "reminder-1",
    "reminder-2",
  ]);
  expect(second.reports.at(-1)).toContain("failed: The thread kept ending its turn");
  expect(second.timers.size).toBe(0);
});

it("holds back a reminder when the run is paused while the thread is looked at", async () => {
  const thread = new FakeThread();
  const { port, reports, timers, clock, endTurn } = boot(thread);
  await port.start(install);
  thread.take("brief");
  await settle();
  const looked = Promise.withResolvers<void>();
  thread.looking = looked.promise;
  await endTurn();
  clock.setPaused(install.run.runId, true);
  looked.resolve();
  await settle();
  expect(thread.queued).toHaveLength(1);
  expect(timers.size).toBe(0);

  // The look carries on by itself after Resume.
  clock.setPaused(install.run.runId, false);
  const next = [...timers].find(({ delayMs }) => delayMs === 5_000);
  next?.work();
  await settle();
  expect(thread.queued.at(-1)?.messageId).toContain("reminder-1");
  expect(reports).toEqual(["brief received"]);
});

it("takes back a brief that still waits, and only tells a thread that already has it", async () => {
  const waiting = new FakeThread();
  const early = boot(waiting);
  await early.port.start(install);
  await early.port.stop({ ...install, link, why: "stop" });
  expect([...waiting.places.values()]).toEqual(["absent"]);
  expect(waiting.told).toEqual([]);

  const working = new FakeThread();
  const late = boot(working);
  await late.port.start(install);
  working.take("brief");
  await late.port.stop({ ...install, link, why: "stop" });
  expect(working.told).toHaveLength(1);
  expect(working.told[0]).toContain("no longer needed");
  expect([...early.timers, ...late.timers]).toEqual([]);
});

it("fails the step when the thread cannot be borrowed, or is archived with the brief unread", async () => {
  const missing = new FakeThread();
  missing.refusal = "This Host has no such thread.";
  await expect(boot(missing).port.start(install)).rejects.toThrow("no such thread");
  expect(missing.queued).toEqual([]);

  const archived = new FakeThread();
  const { port, reports, endTurn } = boot(archived);
  await port.start(install);
  archived.state = { kind: "gone" };
  await endTurn();
  expect(reports).toEqual([
    "failed: The thread was archived or deleted before it finished the step.",
  ]);
  // Or the old brief would reach the thread if it were ever brought back.
  expect([...archived.places.values()]).toEqual(["absent"]);
});
