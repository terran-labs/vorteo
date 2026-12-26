import { expect, it } from "vitest";

import type { StepToStart } from "../engine/driver.js";
import type { ThreadMessage, ThreadState } from "./agent-step.js";
import {
  createBorrowedThreadPort,
  type BorrowedThreadHost,
  type MessagePlace,
  type ThreadChange,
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
  /** The next look waits here, and the next message on its way to the queue there. */
  looking: Promise<void> = Promise.resolve();
  queueing: Promise<void> = Promise.resolve();
  private readonly listeners = new Set<(what: ThreadChange) => void>();

  changed(what: ThreadChange): void {
    for (const listener of this.listeners) listener(what);
  }

  /** The thread's turn is over, and it takes the next message. */
  take(part: string): void {
    this.places.set(`graph-run:run-1/0/1/1:${part}`, "given");
    this.changed("queue");
  }
  async whyNot() {
    return this.refusal;
  }
  async queue(message: ThreadMessage, signal: AbortSignal) {
    const known = this.places.get(message.messageId);
    if (known) return known;
    await this.queueing;
    signal.throwIfAborted();
    this.places.set(message.messageId, "waiting");
    this.queued.push(message);
    return "waiting" as const;
  }
  async placeOf(_agentId: string, messageId: string) {
    return this.places.get(messageId) ?? "absent";
  }
  async withdraw(_agentId: string, messageId: string) {
    if (!["waiting", "unsure", "failed"].includes(this.places.get(messageId) ?? "")) return false;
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
  watch(_agentId: string, onChange: (what: ThreadChange) => void) {
    this.listeners.add(onChange);
    return () => this.listeners.delete(onChange);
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
    async waitForTurn({ run }) {
      while (clock.isPaused(run.runId)) await settle();
    },
    onError(_runId, error) {
      throw error;
    },
    schedule: clock.schedule,
    whileGoing: clock.whileGoing,
  });
  async function endTurn(end: ThreadChange = "ended"): Promise<void> {
    host.changed(end);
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

it.each(["looking", "queueing"] as const)("holds back a reminder paused while %s", async (at) => {
  const thread = new FakeThread();
  const { port, reports, timers, clock, endTurn } = boot(thread);
  await port.start(install);
  thread.take("brief");
  await settle();
  const reached = Promise.withResolvers<void>();
  thread[at] = reached.promise;
  await endTurn();
  clock.setPaused(install.run.runId, true);
  reached.resolve();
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

it("queues no brief for a run that is paused just before, and does so at Resume", async () => {
  const thread = new FakeThread();
  const { port, clock } = boot(thread);
  const queueing = Promise.withResolvers<void>();
  thread.queueing = queueing.promise;
  const started = port.start(install);
  await settle();
  clock.setPaused(install.run.runId, true);
  queueing.resolve();
  await settle();
  expect(thread.queued).toEqual([]);
  clock.setPaused(install.run.runId, false);
  expect(await started).toEqual(link);
  expect(thread.queued).toHaveLength(1);
});

it("leaves a thread that somebody stopped alone until it has had another turn", async () => {
  const thread = new FakeThread();
  const { port, reports, endTurn } = boot(thread);
  await port.start(install);
  thread.take("brief");
  await settle();
  await endTurn("stopped");
  // A look much later finds the thread at rest, and still asks nothing of it.
  await endTurn("queue");
  expect(thread.queued).toHaveLength(1);
  await endTurn();
  expect(thread.queued.at(-1)?.messageId).toContain("reminder-1");
  expect(reports).toEqual(["brief received"]);

  // A manual stop withdraws a pending reminder while leaving ordinary queued messages alone.
  thread.places.set("owner-msg", "waiting");
  thread.changed("stopped");
  await settle();
  expect(thread.places.get("graph-run:run-1/0/1/1:reminder-1")).toBe("absent");
  expect(thread.places.get("owner-msg")).toBe("waiting");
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
  // A usage limit ended that turn before it did anything, so the brief went back to the queue.
  working.changed("ended");
  working.places.set("graph-run:run-1/0/1/1:brief", "waiting");
  working.changed("queue");
  await settle();
  expect([...working.places.values()]).toEqual(["absent"]);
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
