import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";

import { createTestLogger } from "../../../test-utils/test-logger.js";
import type { ProviderPaseoToolsPolicy } from "@getpaseo/protocol/provider-config";
import { AgentManager } from "../../agent/agent-manager.js";
import { AgentStorage } from "../../agent/agent-storage.js";
import { StaleProviderSessionError } from "../../agent/stale-provider-session-error.js";
import { createTestAgentClient } from "../../test-utils/fake-agent-client.js";
import { createAgentQueueDelivery } from "../../message-queue/agent-delivery.js";
import { QueueAttachmentStore } from "../../message-queue/attachments.js";
import { MessageQueueService } from "../../message-queue/service.js";
import { MessageQueueStore } from "../../message-queue/store.js";
import { createProviderSnapshotManagerStub } from "../../test-utils/session-stubs.js";
import type { StepToStart } from "../engine/driver.js";
import { createAgentStepPort, type Delivery } from "../ports/agent-step.js";
import { createRunClock } from "../ports/run-clock.js";
import { createBorrowedThreadPort } from "../ports/borrowed-thread.js";
import { createBorrowedThreadHost } from "./borrowed-thread-host.js";
import { createThreadHost, type ThreadHostOptions } from "./thread-host.js";

const logger = createTestLogger();

async function setup(options: {
  waitForResume?: ThreadHostOptions["waitForResume"];
  beforeReopen?: () => Promise<void>;
  /** The provider finds its session stale at this start of a turn, counted from one. */
  staleStart?: number;
  toolPolicy?: () => ProviderPaseoToolsPolicy | undefined;
}) {
  const root = await mkdtemp(join(tmpdir(), "thread-host-"));
  const agentStorage = new AgentStorage(join(root, "agents"), logger);
  await agentStorage.initialize();
  const prompts: unknown[] = [];
  let starts = 0;
  const agentManager = new AgentManager({
    clients: {
      codex: createTestAgentClient("codex", {
        beforeResumeSession: options.beforeReopen,
        onStartTurn(prompt) {
          starts += 1;
          if (starts === options.staleStart) throw new StaleProviderSessionError("session");
          prompts.push(prompt);
        },
      }),
    },
    registry: agentStorage,
    logger,
    resolvePaseoToolPolicy: options.toolPolicy,
  });
  onTestFinished(async () => {
    for (const { id } of agentManager.listAgents()) await agentManager.closeAgent(id);
    await agentManager.flushForShutdown();
    await agentStorage.flush();
    await rm(root, { recursive: true, force: true });
  });
  const agent = await agentManager.createAgent({ provider: "codex", cwd: root }, undefined, {
    workspaceId: undefined,
  });
  const host = createThreadHost({
    create: {
      agentManager,
      agentStorage,
      logger,
      serverId: "server",
      providerSnapshotManager: createProviderSnapshotManagerStub().manager,
    },
    pendingAdoption: () => false,
    waitForResume: options.waitForResume ?? (() => Promise.resolve()),
  });
  const message = { agentId: agent.id, fromAgentId: "parent", messageId: "brief", text: "Do it." };
  return { agentManager, agentStorage, agentId: agent.id, host, message, prompts, root };
}

it("gives nothing to a thread that restart recovery is still resuming", async () => {
  const resumed = Promise.withResolvers<void>();
  const { agentManager, host, message, prompts } = await setup({
    waitForResume: () => resumed.promise,
  });
  const stopped = new AbortController();
  const cut = expect(host.deliver(message, stopped.signal)).rejects.toThrow("stopped");
  const given = host.deliver({ ...message, messageId: "second" }, new AbortController().signal);
  await new Promise((resolve) => setTimeout(resolve, 50));
  expect(prompts).toEqual([]);

  stopped.abort(new Error("stopped"));
  resumed.resolve();
  await cut;
  expect(await given).toBe("sent");
  expect(prompts).toHaveLength(1);
  // The fake turn saves its thread as it ends, which must not race the cleanup.
  await vi.waitFor(() => expect(agentManager.hasInFlightRun(message.agentId)).toBe(false));
});

const STEP: StepToStart = {
  run: {
    format: 1,
    runId: "run-1",
    startedAt: "2026-12-24T00:00:00.000Z",
    request: "Make the button blue",
    directory: "/work",
    fromCommit: null,
    startedBy: { agentId: "parent" },
    inner: null,
    graph: { id: "small-change", version: 1 },
    spendingLimitTokens: null,
  },
  ticket: { place: "0", try: 1, attempt: 1 },
  step: {
    kind: "step",
    name: "Build",
    brief: "Change the color.",
    doer: { by: "agent-profile", profile: "builder", otherAccountThan: null, oneAtATime: false },
    outcomes: [],
    again: [],
    timeLimitMinutes: null,
    gives: [],
  },
  given: { lastResults: [], sidesWithout: [], againResult: null, values: {}, outcomes: ["done"] },
};
const REMINDER = expect.stringContaining('message-id="graph-run:run-1/0/1/1:reminder-1"');

/** A step at work in a real thread that has its brief and is at rest. Its timers go by hand. */
async function startStep(options: Parameters<typeof setup>[0]) {
  const { agentManager, agentId, host, prompts } = await setup(options);
  const timers = new Set<() => void>();
  const troubles: string[] = [];
  const deliveries: Promise<Delivery>[] = [];
  const clock = createRunClock({
    nowMs: () => 0,
    schedule(_delayMs, expire) {
      timers.add(expire);
      return () => timers.delete(expire);
    },
  });
  const port = createAgentStepPort({
    host: {
      ...host,
      findThread: async () => ({ agentId, provider: "codex" }),
      deliver(message, signal) {
        const delivery = host.deliver(message, signal);
        deliveries.push(delivery);
        return delivery;
      },
    },
    report: {
      async trouble(_runId, _ticket, _outcome, summary) {
        troubles.push(summary);
      },
    },
    isOpen: async () => true,
    accountOfStep: async () => null,
    waitForTurn: async () => {},
    onError: (_runId, error) => troubles.push(String(error)),
    schedule: clock.schedule,
    whileGoing: clock.whileGoing,
  });
  /** The turn is over and saved, and the port waits to look at the thread again. */
  async function untilAtRest() {
    await vi.waitFor(() => {
      expect(agentManager.hasInFlightRun(agentId)).toBe(false);
      expect(timers.size).toBe(1);
    });
  }
  function fireNext() {
    const [expire] = timers;
    if (!expire) throw new Error("Nothing is scheduled.");
    timers.delete(expire);
    expire();
  }
  await port.start(STEP);
  await untilAtRest();
  expect(prompts).toHaveLength(1);
  const stop = () =>
    port.stop({ ...STEP, why: "stop", link: { kind: "thread" as const, agentId } });
  return {
    agentId,
    agentManager,
    clock,
    deliveries,
    fireNext,
    prompts,
    stop,
    troubles,
    untilAtRest,
  };
}

it("gives a reminder once a session the provider found stale is reopened", async () => {
  const { fireNext, prompts, troubles, untilAtRest } = await startStep({ staleStart: 2 });
  fireNext();
  await vi.waitFor(() => expect(prompts).toEqual([expect.anything(), REMINDER]));
  await untilAtRest();
  expect(troubles).toEqual([]);
});

it.each([
  { when: "its plugin was reloaded", staleStart: undefined },
  { when: "the provider found it stale", staleStart: 2 },
])(
  "keeps a reminder for Resume when paused as a session is reopened because $when",
  async (row) => {
    const reopening = Promise.withResolvers<void>();
    const reopened = Promise.withResolvers<void>();
    const step = await startStep({
      staleStart: row.staleStart,
      beforeReopen() {
        reopening.resolve();
        return reopened.promise;
      },
    });
    if (!row.staleStart) step.agentManager.invalidatePluginSessions();
    step.fireNext();
    await reopening.promise;
    step.clock.setPaused("run-1", true);
    reopened.resolve();
    await expect(step.deliveries.at(-1)).rejects.toThrow("aborted");
    expect(step.prompts).toHaveLength(1);

    step.clock.setPaused("run-1", false);
    await step.untilAtRest();
    step.fireNext();
    await vi.waitFor(() => expect(step.prompts).toEqual([expect.anything(), REMINDER]));
    await step.untilAtRest();
    expect(step.troubles).toEqual([]);
  },
);

/** False when it still waits after three seconds. */
function endsSoon(work: Promise<unknown> | undefined): Promise<boolean> {
  const ended = Promise.resolve(work).then(
    () => true,
    () => true,
  );
  return Promise.race([
    ended,
    new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 3_000)),
  ]);
}

it.each([
  { when: "its plugin was reloaded", staleStart: undefined, isPausedFirst: false },
  { when: "the provider found it stale", staleStart: 2, isPausedFirst: false },
  // The next reminder then waits for the same reopening before it can load the thread.
  { when: "it was stale before a pause and Resume", staleStart: 2, isPausedFirst: true },
])("stops at once while a session is reopened because $when", async (row) => {
  const reopening = Promise.withResolvers<void>();
  const reopened = Promise.withResolvers<void>();
  const step = await startStep({
    staleStart: row.staleStart,
    beforeReopen() {
      reopening.resolve();
      return reopened.promise;
    },
  });
  // The cleanup waits for the reopening, also when an expectation fails.
  onTestFinished(() => reopened.resolve());
  if (!row.staleStart) step.agentManager.invalidatePluginSessions();
  step.fireNext();
  await reopening.promise;
  if (row.isPausedFirst) {
    step.clock.setPaused("run-1", true);
    expect(await endsSoon(step.deliveries.at(-1))).toBe(true);
    step.clock.setPaused("run-1", false);
    await step.untilAtRest();
    step.fireNext();
    await vi.waitFor(() => expect(step.deliveries).toHaveLength(3));
  }
  expect(await endsSoon(step.stop())).toBe(true);

  reopened.resolve();
  await vi.waitFor(() => expect(step.agentManager.getAgent(step.agentId)).not.toBeNull());
  // A turn that still got through would begin in the background.
  await new Promise((resolve) => setTimeout(resolve, 200));
  expect(step.prompts).toHaveLength(1);
  expect(step.troubles).toEqual([]);
});

it("leaves a stopped thread at rest once it is unloaded, until its next message", async () => {
  const { agentManager, agentId, host, message } = await setup({});
  await agentManager.cancelAgentRun(agentId, { reason: "manual" });
  await agentManager.closeAgent(agentId);
  const turnEnds: string[] = [];
  onTestFinished(host.watch(agentId, (end) => turnEnds.push(end)));
  // An app hears of the thread again, as closed, though no turn of it ended.
  await agentManager.markAgentUnread(agentId);
  expect(turnEnds).toEqual([]);
  expect(await host.look(agentId)).toEqual({ kind: "held", why: "stopped" });

  expect(await host.deliver(message, new AbortController().signal)).toBe("sent");
  await vi.waitFor(async () => expect(await host.look(agentId)).toEqual({ kind: "idle" }));
  expect(turnEnds).toEqual(["ended"]);
});

async function setupLending(options: Parameters<typeof setup>[0] = {}) {
  const made = await setup(options);
  const { agentManager, agentStorage, host, root } = made;
  const attachments = new QueueAttachmentStore(root);
  const queue = new MessageQueueService(new MessageQueueStore(join(root, "queues")), attachments);
  agentManager.setMessageQueueControl(queue);
  onTestFinished(() => queue.close());
  const borrowed = createBorrowedThreadHost({
    threads: host,
    agentManager,
    agentStorage,
    logger,
    serverId: "server",
  });
  return { ...made, attachments, queue, borrowed };
}

it("puts a brief in an existing thread's own queue once, and takes it out while it waits", async () => {
  const lending = await setupLending();
  const { agentManager, agentStorage, agentId, message, prompts, attachments, queue, borrowed } =
    lending;
  const { signal } = new AbortController();
  expect(await borrowed.whyNot(agentId, agentId)).toBeNull();
  expect(await borrowed.whyNot("elsewhere", agentId)).toContain("no thread");

  // Called off, or paused, while the queue is still being read: it is not put there after all.
  const cut = new AbortController();
  const late = expect(borrowed.queue(message, cut.signal)).rejects.toThrow("paused");
  cut.abort(new Error("paused"));
  await late;
  expect((await queue.read(agentId)).items).toEqual([]);

  expect(await borrowed.queue(message, signal)).toBe("waiting");
  expect(await borrowed.queue(message, signal)).toBe("waiting");
  expect((await queue.read(agentId)).items).toHaveLength(1);
  expect(await borrowed.withdraw(agentId, message.messageId)).toBe(true);
  expect(await borrowed.placeOf(agentId, message.messageId)).toBe("absent");

  await queue.startDelivery(
    createAgentQueueDelivery({ attachments, agentManager, agentStorage, logger }),
  );
  await borrowed.queue({ ...message, messageId: "next" }, signal);
  await vi.waitFor(async () => expect(await borrowed.placeOf(agentId, "next")).toBe("given"));
  expect(await borrowed.withdraw(agentId, "next")).toBe(false);
  // Only the second brief reached the thread, and as another agent's words, not the owner's.
  expect(prompts).toHaveLength(1);
  expect(JSON.stringify(prompts[0])).toContain("agent-message");
  await vi.waitFor(() => expect(agentManager.hasInFlightRun(agentId)).toBe(false));
});

it("borrows no thread for a starter that may not send messages, loaded or not", async () => {
  let policy: ProviderPaseoToolsPolicy | undefined = { disabledTools: ["send_agent_prompt"] };
  const { agentManager, agentId, borrowed } = await setupLending({ toolPolicy: () => policy });
  expect(await borrowed.whyNot(agentId, agentId)).toContain("may not send messages");

  // After a restart the starter may not be loaded when its run gets to the step.
  await agentManager.closeAgent(agentId);
  expect(await borrowed.whyNot(agentId, agentId)).toContain("may not send messages");
  policy = undefined;
  expect(await borrowed.whyNot(agentId, agentId)).toBeNull();
});

function stepFor(thread: string, startedBy: string, runId: string): StepToStart {
  return {
    run: {
      format: 1,
      runId,
      startedAt: "2026-12-24T00:00:00.000Z",
      request: "Ship the button",
      directory: "/work",
      fromCommit: null,
      startedBy: { agentId: startedBy },
      inner: null,
      graph: { id: "install", version: 1 },
      spendingLimitTokens: null,
    },
    ticket: { place: "0", try: 1, attempt: 1 },
    step: {
      kind: "step",
      name: "Install",
      brief: "Install the build.",
      doer: { by: "existing-thread", thread },
      outcomes: [],
      again: [],
      timeLimitMinutes: null,
      gives: [],
    },
    given: { lastResults: [], sidesWithout: [], againResult: null, values: {}, outcomes: ["done"] },
  };
}

it("never delivers a stopped brief that was on its way, and fails a step whose brief was refused", async () => {
  const { agentId, queue, borrowed } = await setupLending();
  const troubles: string[] = [];
  const clock = createRunClock({ schedule: () => () => {} });
  const port = createBorrowedThreadPort({
    host: borrowed,
    report: {
      async briefReceived() {},
      async trouble(_runId, _ticket, outcome, summary) {
        troubles.push(`${outcome}: ${summary}`);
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
  onTestFinished(() => port.close());

  const sending = Promise.withResolvers<void>();
  const admitted = Promise.withResolvers<void>();
  const sent: string[] = [];
  let isRefused = false;
  await queue.startDelivery({
    prepare: async () => true,
    async load({ id }) {
      if (isRefused) throw new Error("The provider is not signed in.");
      sent.push(id);
      sending.resolve();
      await admitted.promise;
      return "";
    },
    // The thread takes nothing just now, so the message goes back to its queue.
    start: () => null,
    failed() {},
  });
  const stopped = stepFor(agentId, agentId, "run-1");
  const link = await port.start(stopped);
  await sending.promise;
  let isStopMade = false;
  const stop = port.stop({ ...stopped, link, why: "stop" }).then(() => (isStopMade = true));
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(isStopMade).toBe(false);
  admitted.resolve();
  await stop;
  queue.wake(agentId);
  expect((await queue.read(agentId)).items).toEqual([]);
  expect(sent).toHaveLength(1);

  isRefused = true;
  await port.start(stepFor(agentId, agentId, "run-2"));
  await vi.waitFor(() =>
    expect(troubles).toEqual(["failed: The step's brief could not be delivered to the thread."]),
  );
  expect((await queue.read(agentId)).items).toEqual([]);
});
