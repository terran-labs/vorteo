import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";

import { createTestLogger } from "../../../test-utils/test-logger.js";
import type { ProviderPaseoToolsPolicy } from "@getpaseo/protocol/provider-config";
import { ensureAgentLoadedForTimeline } from "../../agent/agent-loading.js";
import { AgentManager } from "../../agent/agent-manager.js";
import type { AgentClient, AgentStreamEvent } from "../../agent/agent-sdk-types.js";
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
  const store = new MessageQueueStore(join(root, "queues"));
  const queue = new MessageQueueService(store, attachments);
  agentManager.setMessageQueueControl(queue);
  onTestFinished(() => queue.close());
  const borrowed = createBorrowedThreadHost({
    threads: host,
    agentManager,
    agentStorage,
    logger,
    serverId: "server",
  });
  return { ...made, attachments, store, queue, borrowed };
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

it("leaves no canceled brief deliverable when a quota requeue races Stop", async () => {
  const { agentId, store, queue, borrowed } = await setupLending();
  const clock = createRunClock({ schedule: () => () => {} });
  const port = createBorrowedThreadPort({
    host: borrowed,
    report: {
      async briefReceived() {},
      async trouble() {},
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

  const turnStarted = Promise.withResolvers<void>();
  const quotaFailed = Promise.withResolvers<void>();
  const delivered: string[] = [];
  await queue.startDelivery({
    prepare: async () => true,
    load: async ({ text }) => text,
    start(_agentId, item) {
      delivered.push(item.id);
      return (async function* () {
        yield { type: "turn_started", provider: "codex", turnId: "turn-1" };
        turnStarted.resolve();
        await quotaFailed.promise;
        yield {
          type: "turn_failed",
          provider: "codex",
          error: "out of quota",
          code: "quota_exhausted",
          usageLimit: { unproductive: true },
        };
      })();
    },
    failed() {},
  });

  const step = stepFor(agentId, agentId, "run-1");
  const link = await port.start(step);
  await turnStarted.promise;
  const briefId = "graph-run:run-1/0/1/1:brief";
  await vi.waitFor(async () => expect(await borrowed.placeOf(agentId, briefId)).toBe("given"));

  // Hold the store lane so Stop's place read enters first and the unproductive quota requeue
  // enters immediately behind it. Before placeOf was one serialized read, requeue slipped between
  // pending and accepted reads, returning "absent" and leaving the canceled brief queued.
  const laneHeld = Promise.withResolvers<void>();
  const releaseLane = Promise.withResolvers<void>();
  const hold = store.withIdleQueue(agentId, async () => {
    laneHeld.resolve();
    await releaseLane.promise;
  });
  await laneHeld.promise;

  const stopping = port.stop({ ...step, link, why: "stop" });
  await new Promise((resolve) => setTimeout(resolve, 15));
  quotaFailed.resolve();
  await new Promise((resolve) => setTimeout(resolve, 15));
  releaseLane.resolve();

  await hold;
  await stopping;
  queue.wake(agentId);
  await new Promise((resolve) => setTimeout(resolve, 25));

  expect((await queue.read(agentId)).items.filter((item) => item.id === briefId)).toEqual([]);
  expect(await borrowed.placeOf(agentId, briefId)).toBe("absent");
  expect(delivered.filter((id) => id === briefId)).toEqual([briefId]);
});

it("withdraws a persisted graph reminder after a manual stop and restart while keeping owner messages", async () => {
  const root = await mkdtemp(join(tmpdir(), "thread-host-stopped-reminder-"));
  const closers: Array<() => Promise<void>> = [];
  onTestFinished(async () => {
    for (const close of closers.toReversed()) await close();
    await rm(root, { recursive: true, force: true });
  });

  const bootDaemon = async (prompts: unknown[]) => {
    const agentStorage = new AgentStorage(join(root, "agents"), logger);
    await agentStorage.initialize();
    const agentManager = new AgentManager({
      clients: {
        codex: createTestAgentClient("codex", {
          onStartTurn(prompt) {
            prompts.push(prompt);
          },
        }),
      },
      registry: agentStorage,
      logger,
    });
    const attachments = new QueueAttachmentStore(root);
    const store = new MessageQueueStore(join(root, "queues"));
    const queue = new MessageQueueService(store, attachments);
    agentManager.setMessageQueueControl(queue);
    const threads = createThreadHost({
      create: {
        agentManager,
        agentStorage,
        logger,
        serverId: "server",
        providerSnapshotManager: createProviderSnapshotManagerStub().manager,
      },
      pendingAdoption: () => false,
      waitForResume: () => Promise.resolve(),
    });
    const borrowed = createBorrowedThreadHost({
      threads,
      agentManager,
      agentStorage,
      logger,
      serverId: "server",
    });
    let closed = false;
    const close = async () => {
      if (closed) return;
      closed = true;
      queue.close();
      for (const { id } of agentManager.listAgents()) await agentManager.closeAgent(id);
      await agentManager.flushForShutdown();
      await agentStorage.flush();
    };
    closers.push(close);
    return { agentStorage, agentManager, attachments, store, queue, borrowed, close };
  };

  const first = await bootDaemon([]);
  const agent = await first.agentManager.createAgent({ provider: "codex", cwd: root }, undefined, {
    workspaceId: undefined,
  });
  const agentId = agent.id;
  const { signal } = new AbortController();
  const briefId = "graph-run:run-1/0/1/1:brief";
  const reminderId = "graph-run:run-1/0/1/1:reminder-1";
  await first.borrowed.queue(
    { agentId, fromAgentId: agentId, messageId: briefId, text: "Install the build." },
    signal,
  );
  const claimed = await first.store.claim(agentId);
  expect(claimed?.delivery.status).toBe("dispatching");
  if (claimed?.delivery.status === "dispatching") {
    await first.store.settle({
      agentId,
      messageId: briefId,
      attemptId: claimed.delivery.attemptId,
      outcome: { status: "accepted", turnId: "turn-1" },
    });
  }
  await first.queue.pause(agentId);
  await first.borrowed.queue(
    { agentId, fromAgentId: agentId, messageId: reminderId, text: "Please finish the step." },
    signal,
  );
  await first.queue.queueOwnerMessage(agentId, "owner-followup", "Please check this too.");
  await first.agentManager.cancelAgentRun(agentId, { reason: "manual" });
  await vi.waitFor(async () =>
    expect((await first.agentStorage.get(agentId))?.manuallyStoppedAt).toBeDefined(),
  );
  await first.close();

  const promptsAfterRestart: unknown[] = [];
  const second = await bootDaemon(promptsAfterRestart);
  const clock = createRunClock({ schedule: () => () => {} });
  const port = createBorrowedThreadPort({
    host: second.borrowed,
    report: {
      async briefReceived() {},
      async trouble() {},
    },
    isOpen: async () => true,
    waitForTurn: async () => {},
    onError(_runId, error) {
      throw error;
    },
    schedule: clock.schedule,
    whileGoing: clock.whileGoing,
  });
  closers.push(async () => port.close());

  await second.queue.startDelivery(
    createAgentQueueDelivery({
      attachments: second.attachments,
      agentManager: second.agentManager,
      agentStorage: second.agentStorage,
      logger,
    }),
  );
  const step = stepFor(agentId, agentId, "run-1");
  await port.check({ ...step, link: { kind: "queue", agentId } });
  expect((await second.queue.read(agentId)).items.map((item) => item.id)).toEqual([
    "owner-followup",
  ]);

  const pausedSnapshot = await second.queue.read(agentId);
  await second.queue.mutate(agentId, {
    kind: "pause",
    operationId: "release-after-restart",
    expectedRevision: pausedSnapshot.revision,
    paused: false,
  });
  await vi.waitFor(() => expect(promptsAfterRestart).toHaveLength(1));
  await vi.waitFor(() => expect(second.agentManager.hasInFlightRun(agentId)).toBe(false));
  expect(String(promptsAfterRestart[0])).toContain("Please check this too.");
  expect(JSON.stringify(promptsAfterRestart)).not.toContain(reminderId);
});

it("sends exactly one Stop notice when the active turn ends during admission and provider ack is slow", async () => {
  const root = await mkdtemp(join(tmpdir(), "thread-host-stop-once-"));
  const agentStorage = new AgentStorage(join(root, "agents"), logger);
  await agentStorage.initialize();

  const activeTurnRunning = Promise.withResolvers<void>();
  const finishActiveTurn = Promise.withResolvers<void>();
  const stopStartRequested = Promise.withResolvers<void>();
  const allowStopAck = Promise.withResolvers<void>();
  const receivedPrompts: unknown[] = [];

  const baseClient = createTestAgentClient("codex", {
    beforeTurnComplete: async (prompt) => {
      if (String(prompt) === "working") {
        activeTurnRunning.resolve();
        await finishActiveTurn.promise;
      }
    },
    onStartTurn(prompt) {
      receivedPrompts.push(prompt);
    },
  });
  const slowAckClient: AgentClient = {
    provider: baseClient.provider,
    capabilities: baseClient.capabilities,
    isAvailable: () => baseClient.isAvailable(),
    fetchCatalog: (options) => baseClient.fetchCatalog(options),
    async createSession(config, launchContext) {
      const session = await baseClient.createSession(config, launchContext);
      const realStartTurn = session.startTurn.bind(session);
      session.startTurn = async (prompt, runOptions) => {
        if (String(prompt).includes("no longer needed")) {
          stopStartRequested.resolve();
          await allowStopAck.promise;
        }
        return realStartTurn(prompt, runOptions);
      };
      return session;
    },
    resumeSession: (handle, overrides, launchContext) =>
      baseClient.resumeSession(handle, overrides, launchContext),
  };

  const agentManager = new AgentManager({
    clients: { codex: slowAckClient },
    registry: agentStorage,
    logger,
  });
  const attachments = new QueueAttachmentStore(root);
  const queue = new MessageQueueService(new MessageQueueStore(join(root, "queues")), attachments);
  agentManager.setMessageQueueControl(queue);
  onTestFinished(async () => {
    finishActiveTurn.resolve();
    allowStopAck.resolve();
    vi.useRealTimers();
    queue.close();
    for (const { id } of agentManager.listAgents()) await agentManager.closeAgent(id);
    await agentManager.flushForShutdown();
    await agentStorage.flush();
    await rm(root, { recursive: true, force: true });
  });

  const agent = await agentManager.createAgent({ provider: "codex", cwd: root }, undefined, {
    workspaceId: undefined,
  });
  const agentId = agent.id;
  const threads = createThreadHost({
    create: {
      agentManager,
      agentStorage,
      logger,
      serverId: "server",
      providerSnapshotManager: createProviderSnapshotManagerStub().manager,
    },
    pendingAdoption: () => false,
    waitForResume: () => Promise.resolve(),
  });
  const borrowed = createBorrowedThreadHost({
    threads,
    agentManager,
    agentStorage,
    logger,
    serverId: "server",
  });
  await queue.startDelivery(
    createAgentQueueDelivery({ attachments, agentManager, agentStorage, logger }),
  );

  const firstTurn = agentManager.streamAgent(agentId, "working");
  const firstDone = (async () => {
    for await (const _ of firstTurn) {
      // Drain the active turn.
    }
  })();
  await activeTurnRunning.promise;
  expect(agentManager.hasInFlightRun(agentId)).toBe(true);

  // End the active turn right during Stop admission, after hasInFlightRun() returned true and
  // before steering admission runs.
  const realSteerOrReplace = agentManager.steerOrReplaceActiveTurn.bind(agentManager);
  let endedActiveTurn = false;
  agentManager.steerOrReplaceActiveTurn = async (id, prompt, options, fallback) => {
    if (!endedActiveTurn && id === agentId) {
      endedActiveTurn = true;
      finishActiveTurn.resolve();
      await firstDone;
    }
    return realSteerOrReplace(id, prompt, options, fallback);
  };

  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const told = borrowed.tell({
    agentId,
    fromAgentId: agentId,
    messageId: "graph-run:run-1/0/1/1:stopped",
    text: "The step is no longer needed.",
  });
  await stopStartRequested.promise;
  await vi.advanceTimersByTimeAsync(65_000);
  allowStopAck.resolve();
  vi.useRealTimers();

  await told;
  await vi.waitFor(async () => {
    expect(agentManager.hasInFlightRun(agentId)).toBe(false);
    expect((await queue.read(agentId)).items).toEqual([]);
  });
  const stopNotices = receivedPrompts.filter((prompt) =>
    String(prompt).includes("no longer needed"),
  );
  expect(stopNotices).toHaveLength(1);
});

it("drops an unpaused persisted graph reminder on a manually stopped thread before graph recovery", async () => {
  const root = await mkdtemp(join(tmpdir(), "thread-host-unpaused-reminder-"));
  const closers: Array<() => Promise<void>> = [];
  onTestFinished(async () => {
    for (const close of closers.toReversed()) await close();
    await rm(root, { recursive: true, force: true });
  });

  const bootDaemon = async (prompts: unknown[]) => {
    const agentStorage = new AgentStorage(join(root, "agents"), logger);
    await agentStorage.initialize();
    const agentManager = new AgentManager({
      clients: {
        codex: createTestAgentClient("codex", {
          onStartTurn(prompt) {
            prompts.push(prompt);
          },
        }),
      },
      registry: agentStorage,
      logger,
    });
    const attachments = new QueueAttachmentStore(root);
    const store = new MessageQueueStore(join(root, "queues"));
    const queue = new MessageQueueService(store, attachments);
    agentManager.setMessageQueueControl(queue);
    const threads = createThreadHost({
      create: {
        agentManager,
        agentStorage,
        logger,
        serverId: "server",
        providerSnapshotManager: createProviderSnapshotManagerStub().manager,
      },
      pendingAdoption: () => false,
      waitForResume: () => Promise.resolve(),
    });
    const borrowed = createBorrowedThreadHost({
      threads,
      agentManager,
      agentStorage,
      logger,
      serverId: "server",
    });
    let closed = false;
    const close = async () => {
      if (closed) return;
      closed = true;
      queue.close();
      for (const { id } of agentManager.listAgents()) await agentManager.closeAgent(id);
      await agentManager.flushForShutdown();
      await agentStorage.flush();
    };
    closers.push(close);
    return { agentStorage, agentManager, attachments, store, queue, borrowed, close };
  };

  // Persist a reminder in an UNPAUSED queue and manually stop the thread before shutdown.
  const first = await bootDaemon([]);
  const agent = await first.agentManager.createAgent({ provider: "codex", cwd: root }, undefined, {
    workspaceId: undefined,
  });
  const agentId = agent.id;
  const { signal } = new AbortController();
  const reminderId = "graph-run:run-1/0/1/1:reminder-1";
  await first.borrowed.queue(
    { agentId, fromAgentId: agentId, messageId: reminderId, text: "Please finish the step." },
    signal,
  );
  await first.agentManager.cancelAgentRun(agentId, { reason: "manual" });
  await vi.waitFor(async () =>
    expect((await first.agentStorage.get(agentId))?.manuallyStoppedAt).toBeDefined(),
  );
  expect((await first.queue.read(agentId)).paused).toBe(false);
  await first.close();

  // Restart and start queue delivery BEFORE graph recovery ever runs.
  const promptsAfterRestart: unknown[] = [];
  const second = await bootDaemon(promptsAfterRestart);
  await second.queue.startDelivery(
    createAgentQueueDelivery({
      attachments: second.attachments,
      agentManager: second.agentManager,
      agentStorage: second.agentStorage,
      logger,
    }),
  );
  await vi.waitFor(async () => expect((await second.queue.read(agentId)).items).toEqual([]));
  expect(promptsAfterRestart).toEqual([]);
  expect((await second.agentStorage.get(agentId))?.manuallyStoppedAt).toBeDefined();

  // An ordinary owner message still wakes the thread normally.
  await second.queue.queueOwnerMessage(agentId, "owner-followup", "Please check this now.");
  await vi.waitFor(() => expect(promptsAfterRestart).toHaveLength(1));
  await vi.waitFor(() => expect(second.agentManager.hasInFlightRun(agentId)).toBe(false));
  expect(String(promptsAfterRestart[0])).toContain("Please check this now.");
  expect(JSON.stringify(promptsAfterRestart)).not.toContain(reminderId);
});

it("does not re-queue or start a new turn for a Stop notice already steered before restart", async () => {
  const root = await mkdtemp(join(tmpdir(), "thread-host-steered-stop-"));
  const closers: Array<() => Promise<void>> = [];
  const finishActiveTurn = Promise.withResolvers<void>();
  onTestFinished(async () => {
    finishActiveTurn.resolve();
    for (const close of closers.toReversed()) await close();
    await rm(root, { recursive: true, force: true });
  });

  const activeTurnRunning = Promise.withResolvers<void>();
  const persistedHistory: AgentStreamEvent[] = [];
  const steeredPrompts: unknown[] = [];
  const turnsAfterSteer: unknown[] = [];
  let recordUnexpectedTurns = false;

  const bootDaemon = async (mode: "before-restart" | "after-restart") => {
    const agentStorage = new AgentStorage(join(root, "agents"), logger);
    await agentStorage.initialize();
    const agentManager = new AgentManager({
      clients: {
        codex: createTestAgentClient("codex", {
          beforeTurnComplete:
            mode === "before-restart"
              ? async (prompt) => {
                  if (String(prompt) === "working") {
                    activeTurnRunning.resolve();
                    await finishActiveTurn.promise;
                  }
                }
              : undefined,
          steerActiveTurn:
            mode === "before-restart"
              ? async (prompt, options) => {
                  steeredPrompts.push(prompt);
                  persistedHistory.push({
                    type: "timeline",
                    provider: "codex",
                    item: {
                      type: "user_message",
                      text: String(prompt),
                      ...(options.clientMessageId
                        ? { clientMessageId: options.clientMessageId }
                        : {}),
                    },
                  });
                  return { status: "accepted" };
                }
              : undefined,
          onStartTurn(prompt) {
            if (recordUnexpectedTurns) turnsAfterSteer.push(prompt);
          },
          historyEvents: mode === "after-restart" ? persistedHistory : undefined,
        }),
      },
      registry: agentStorage,
      logger,
    });
    const attachments = new QueueAttachmentStore(root);
    const store = new MessageQueueStore(join(root, "queues"));
    const queue = new MessageQueueService(store, attachments);
    agentManager.setMessageQueueControl(queue);
    const threads = createThreadHost({
      create: {
        agentManager,
        agentStorage,
        logger,
        serverId: "server",
        providerSnapshotManager: createProviderSnapshotManagerStub().manager,
      },
      pendingAdoption: () => false,
      waitForResume: () => Promise.resolve(),
    });
    const borrowed = createBorrowedThreadHost({
      threads,
      agentManager,
      agentStorage,
      logger,
      serverId: "server",
    });
    const clock = createRunClock({ schedule: () => () => {} });
    const port = createBorrowedThreadPort({
      host: borrowed,
      report: {
        async briefReceived() {},
        async trouble() {},
      },
      isOpen: async () => true,
      waitForTurn: async () => {},
      onError(_runId, error) {
        throw error;
      },
      schedule: clock.schedule,
      whileGoing: clock.whileGoing,
    });
    let closed = false;
    const close = async () => {
      if (closed) return;
      closed = true;
      port.close();
      queue.close();
      for (const { id } of agentManager.listAgents()) await agentManager.closeAgent(id);
      await agentManager.flushForShutdown();
      await agentStorage.flush();
    };
    closers.push(close);
    return { agentStorage, agentManager, attachments, store, queue, borrowed, port, close };
  };

  const first = await bootDaemon("before-restart");
  const agent = await first.agentManager.createAgent({ provider: "codex", cwd: root }, undefined, {
    workspaceId: undefined,
  });
  const agentId = agent.id;
  const { signal } = new AbortController();
  const briefId = "graph-run:run-1/0/1/1:brief";
  await first.borrowed.queue(
    { agentId, fromAgentId: agentId, messageId: briefId, text: "Install the build." },
    signal,
  );
  const claimed = await first.store.claim(agentId);
  if (claimed?.delivery.status === "dispatching") {
    await first.store.settle({
      agentId,
      messageId: briefId,
      attemptId: claimed.delivery.attemptId,
      outcome: { status: "accepted", turnId: "turn-1" },
    });
  }

  // Start an active turn and steer the Stop notice into it (timeline only, not the queue).
  const firstTurn = first.agentManager.streamAgent(agentId, "working");
  const firstDone = (async () => {
    for await (const _ of firstTurn) {
      // Drain active turn.
    }
  })();
  await activeTurnRunning.promise;

  const step = stepFor(agentId, agentId, "run-1");
  await first.port.stop({ ...step, link: { kind: "queue", agentId }, why: "stop" });
  expect(steeredPrompts).toHaveLength(1);
  expect((await first.queue.read(agentId)).items).toEqual([]);

  // Finish the turn; replaying Stop while idle or unloaded in the same process must not re-send.
  finishActiveTurn.resolve();
  await firstDone;
  recordUnexpectedTurns = true;
  await first.port.stop({ ...step, link: { kind: "queue", agentId }, why: "stop" });
  await first.agentManager.closeAgent(agentId);
  await first.port.stop({ ...step, link: { kind: "queue", agentId }, why: "stop" });
  expect((await first.queue.read(agentId)).items).toEqual([]);
  expect(turnsAfterSteer).toEqual([]);
  await first.close();

  // Restart without stop-made recorded and replay Stop on the restarted daemon.
  const second = await bootDaemon("after-restart");
  await second.queue.startDelivery(
    createAgentQueueDelivery({
      attachments: second.attachments,
      agentManager: second.agentManager,
      agentStorage: second.agentStorage,
      logger,
    }),
  );
  await second.port.stop({ ...step, link: { kind: "queue", agentId }, why: "stop" });
  await new Promise((resolve) => setTimeout(resolve, 25));

  expect((await second.queue.read(agentId)).items).toEqual([]);
  expect(turnsAfterSteer).toEqual([]);
});

async function createSteeredStopBeforeRestart(root: string) {
  const persistedHistory: AgentStreamEvent[] = [];
  const activeTurnRunning = Promise.withResolvers<void>();
  const finishActiveTurn = Promise.withResolvers<void>();
  const agentStorage = new AgentStorage(join(root, "agents"), logger);
  await agentStorage.initialize();
  const agentManager = new AgentManager({
    clients: {
      codex: createTestAgentClient("codex", {
        beforeTurnComplete: async (prompt) => {
          if (String(prompt) === "working") {
            activeTurnRunning.resolve();
            await finishActiveTurn.promise;
          }
        },
        steerActiveTurn: async (prompt, options) => {
          persistedHistory.push({
            type: "timeline",
            provider: "codex",
            item: {
              type: "user_message",
              text: String(prompt),
              ...(options.clientMessageId ? { clientMessageId: options.clientMessageId } : {}),
            },
          });
          return { status: "accepted" };
        },
      }),
    },
    registry: agentStorage,
    logger,
  });
  const attachments = new QueueAttachmentStore(root);
  const store = new MessageQueueStore(join(root, "queues"));
  const queue = new MessageQueueService(store, attachments);
  agentManager.setMessageQueueControl(queue);
  const threads = createThreadHost({
    create: {
      agentManager,
      agentStorage,
      logger,
      serverId: "server",
      providerSnapshotManager: createProviderSnapshotManagerStub().manager,
    },
    pendingAdoption: () => false,
    waitForResume: () => Promise.resolve(),
  });
  const borrowed = createBorrowedThreadHost({
    threads,
    agentManager,
    agentStorage,
    logger,
    serverId: "server",
  });
  const clock = createRunClock({ schedule: () => () => {} });
  const port = createBorrowedThreadPort({
    host: borrowed,
    report: { async briefReceived() {}, async trouble() {} },
    isOpen: async () => true,
    waitForTurn: async () => {},
    onError(_runId, error) {
      throw error;
    },
    schedule: clock.schedule,
    whileGoing: clock.whileGoing,
  });

  try {
    const agent = await agentManager.createAgent({ provider: "codex", cwd: root }, undefined, {
      workspaceId: undefined,
    });
    const agentId = agent.id;
    const { signal } = new AbortController();
    const briefId = "graph-run:run-1/0/1/1:brief";
    await borrowed.queue(
      { agentId, fromAgentId: agentId, messageId: briefId, text: "Install the build." },
      signal,
    );
    const claimed = await store.claim(agentId);
    if (claimed?.delivery.status === "dispatching") {
      await store.settle({
        agentId,
        messageId: briefId,
        attemptId: claimed.delivery.attemptId,
        outcome: { status: "accepted", turnId: "turn-1" },
      });
    }
    const firstTurn = agentManager.streamAgent(agentId, "working");
    const firstDone = (async () => {
      for await (const _ of firstTurn) {
        // Drain active turn.
      }
    })();
    await activeTurnRunning.promise;
    const step = stepFor(agentId, agentId, "run-1");
    await port.stop({ ...step, link: { kind: "queue", agentId }, why: "stop" });
    finishActiveTurn.resolve();
    await firstDone;
    return { agentId, step, persistedHistory };
  } finally {
    finishActiveTurn.resolve();
    port.close();
    queue.close();
    for (const { id } of agentManager.listAgents()) await agentManager.closeAgent(id);
    await agentManager.flushForShutdown();
    await agentStorage.flush();
  }
}

async function bootRestartedBorrowedDaemon(
  root: string,
  options: {
    onStartTurn: (prompt: unknown) => void;
    streamHistory: () => AsyncGenerator<AgentStreamEvent>;
  },
) {
  const agentStorage = new AgentStorage(join(root, "agents"), logger);
  await agentStorage.initialize();
  const baseClient = createTestAgentClient("codex", { onStartTurn: options.onStartTurn });
  const client: AgentClient = {
    provider: baseClient.provider,
    capabilities: baseClient.capabilities,
    isAvailable: () => baseClient.isAvailable(),
    fetchCatalog: (fetchOptions) => baseClient.fetchCatalog(fetchOptions),
    createSession: (config, launchContext) => baseClient.createSession(config, launchContext),
    async resumeSession(handle, overrides, launchContext) {
      const session = await baseClient.resumeSession(handle, overrides, launchContext);
      session.streamHistory = options.streamHistory;
      return session;
    },
  };
  const agentManager = new AgentManager({
    clients: { codex: client },
    registry: agentStorage,
    logger,
  });
  const attachments = new QueueAttachmentStore(root);
  const store = new MessageQueueStore(join(root, "queues"));
  const queue = new MessageQueueService(store, attachments);
  agentManager.setMessageQueueControl(queue);
  await queue.startDelivery(
    createAgentQueueDelivery({ attachments, agentManager, agentStorage, logger }),
  );
  const threads = createThreadHost({
    create: {
      agentManager,
      agentStorage,
      logger,
      serverId: "server",
      providerSnapshotManager: createProviderSnapshotManagerStub().manager,
    },
    pendingAdoption: () => false,
    waitForResume: () => Promise.resolve(),
  });
  const borrowed = createBorrowedThreadHost({
    threads,
    agentManager,
    agentStorage,
    logger,
    serverId: "server",
  });
  const clock = createRunClock({ schedule: () => () => {} });
  const port = createBorrowedThreadPort({
    host: borrowed,
    report: { async briefReceived() {}, async trouble() {} },
    isOpen: async () => true,
    waitForTurn: async () => {},
    onError(_runId, error) {
      throw error;
    },
    schedule: clock.schedule,
    whileGoing: clock.whileGoing,
  });
  let closed = false;
  const close = async () => {
    if (closed) return;
    closed = true;
    port.close();
    queue.close();
    for (const { id } of agentManager.listAgents()) await agentManager.closeAgent(id);
    await agentManager.flushForShutdown();
    await agentStorage.flush();
  };
  return { agentStorage, agentManager, queue, port, close };
}

it("hydrates persisted provider history when retained timeline rows are incomplete", async () => {
  const root = await mkdtemp(join(tmpdir(), "thread-host-incomplete-retained-"));
  const closers: Array<() => Promise<void>> = [];
  onTestFinished(async () => {
    for (const close of closers.toReversed()) await close();
    await rm(root, { recursive: true, force: true });
  });

  const { agentId, step, persistedHistory } = await createSteeredStopBeforeRestart(root);
  let failOnce = true;
  let historyReads = 0;
  const startedTurns: unknown[] = [];
  const restarted = await bootRestartedBorrowedDaemon(root, {
    onStartTurn: (prompt) => startedTurns.push(prompt),
    streamHistory: async function* () {
      historyReads += 1;
      if (failOnce) {
        failOnce = false;
        throw new Error("initial hydration failed");
      }
      yield* persistedHistory;
    },
  });
  closers.push(restarted.close);

  // Leave the thread registered with incomplete timeline rows (not complete retained history).
  await expect(
    ensureAgentLoadedForTimeline(agentId, {
      agentManager: restarted.agentManager,
      agentStorage: restarted.agentStorage,
      logger,
    }),
  ).rejects.toThrow("initial hydration failed");
  expect(restarted.agentManager.needsTimelineHydration(agentId)).toBe(true);
  expect(restarted.agentManager.hasCompleteRetainedTimeline(agentId)).toBe(false);
  expect(
    (
      await restarted.agentManager.readSavedTimelineRows(agentId, undefined, {
        useRetainedTimeline: true,
      })
    ).rows,
  ).toEqual([]);

  // Replaying Stop must hydrate persisted provider history rather than trusting partial rows.
  await restarted.port.stop({ ...step, link: { kind: "queue", agentId }, why: "stop" });
  await new Promise((resolve) => setTimeout(resolve, 25));

  expect(historyReads).toBe(2);
  expect(restarted.agentManager.needsTimelineHydration(agentId)).toBe(false);
  expect((await restarted.queue.read(agentId)).items).toEqual([]);
  expect(startedTurns).toEqual([]);
});

it("propagates transient provider history read errors instead of enqueueing a duplicate Stop notice", async () => {
  const root = await mkdtemp(join(tmpdir(), "thread-host-history-error-"));
  const closers: Array<() => Promise<void>> = [];
  onTestFinished(async () => {
    for (const close of closers.toReversed()) await close();
    await rm(root, { recursive: true, force: true });
  });

  const { agentId, step, persistedHistory } = await createSteeredStopBeforeRestart(root);
  let failHistory = true;
  const startedTurns: unknown[] = [];
  const restarted = await bootRestartedBorrowedDaemon(root, {
    onStartTurn: (prompt) => startedTurns.push(prompt),
    streamHistory: async function* () {
      if (failHistory) throw new Error("provider history temporarily unavailable");
      yield* persistedHistory;
    },
  });
  closers.push(restarted.close);

  await expect(
    restarted.port.stop({ ...step, link: { kind: "queue", agentId }, why: "stop" }),
  ).rejects.toThrow("provider history temporarily unavailable");
  await new Promise((resolve) => setTimeout(resolve, 25));
  expect((await restarted.queue.read(agentId)).items).toEqual([]);
  expect(startedTurns).toEqual([]);

  // Once provider history recovers, retrying Stop finds the notice without queueing a duplicate.
  failHistory = false;
  await restarted.port.stop({ ...step, link: { kind: "queue", agentId }, why: "stop" });
  await new Promise((resolve) => setTimeout(resolve, 25));
  expect((await restarted.queue.read(agentId)).items).toEqual([]);
  expect(startedTurns).toEqual([]);
});

it("leaves a borrowed thread untouched without queueing when it becomes import-held before or during Stop", async () => {
  const root = await mkdtemp(join(tmpdir(), "thread-host-import-hold-stop-"));
  const activeTurnRunning = Promise.withResolvers<void>();
  const finishActiveTurn = Promise.withResolvers<void>();
  const steeredPrompts: unknown[] = [];
  const turnsAfterHold: unknown[] = [];
  let held = false;

  const agentStorage = new AgentStorage(join(root, "agents"), logger);
  await agentStorage.initialize();
  const agentManager = new AgentManager({
    clients: {
      codex: createTestAgentClient("codex", {
        beforeTurnComplete: async (prompt) => {
          if (String(prompt) === "working") {
            activeTurnRunning.resolve();
            await finishActiveTurn.promise;
          }
        },
        steerActiveTurn: async (prompt) => {
          steeredPrompts.push(prompt);
          return { status: "accepted" };
        },
        onStartTurn(prompt) {
          if (held) turnsAfterHold.push(prompt);
        },
      }),
    },
    registry: agentStorage,
    logger,
  });
  const attachments = new QueueAttachmentStore(root);
  const store = new MessageQueueStore(join(root, "queues"));
  const queue = new MessageQueueService(store, attachments);
  agentManager.setMessageQueueControl(queue);
  await queue.startDelivery(
    createAgentQueueDelivery({ attachments, agentManager, agentStorage, logger }),
  );
  const threads = createThreadHost({
    create: {
      agentManager,
      agentStorage,
      logger,
      serverId: "server",
      providerSnapshotManager: createProviderSnapshotManagerStub().manager,
    },
    pendingAdoption: () => false,
    waitForResume: () => Promise.resolve(),
  });
  const borrowed = createBorrowedThreadHost({
    threads,
    agentManager,
    agentStorage,
    logger,
    serverId: "server",
  });
  const clock = createRunClock({ schedule: () => () => {} });
  const port = createBorrowedThreadPort({
    host: borrowed,
    report: { async briefReceived() {}, async trouble() {} },
    isOpen: async () => true,
    waitForTurn: async () => {},
    onError(_runId, error) {
      throw error;
    },
    schedule: clock.schedule,
    whileGoing: clock.whileGoing,
  });
  onTestFinished(async () => {
    finishActiveTurn.resolve();
    port.close();
    queue.close();
    for (const { id } of agentManager.listAgents()) await agentManager.closeAgent(id);
    await agentManager.flushForShutdown();
    await agentStorage.flush();
    await rm(root, { recursive: true, force: true });
  });

  const agent = await agentManager.createAgent({ provider: "codex", cwd: root }, undefined, {
    workspaceId: undefined,
  });
  const agentId = agent.id;
  const briefId = "graph-run:run-1/0/1/1:brief";
  await borrowed.queue(
    { agentId, fromAgentId: agentId, messageId: briefId, text: "Install the build." },
    new AbortController().signal,
  );
  const claimed = await store.claim(agentId);
  if (claimed?.delivery.status === "dispatching") {
    await store.settle({
      agentId,
      messageId: briefId,
      attemptId: claimed.delivery.attemptId,
      outcome: { status: "accepted", turnId: "turn-1" },
    });
  }

  const firstTurn = agentManager.streamAgent(agentId, "working");
  const firstDone = (async () => {
    for await (const _ of firstTurn) {
      // Drain active turn.
    }
  })();
  await activeTurnRunning.promise;

  // Place the thread under importHold right before steerOrReplaceActiveTurn runs, so the
  // manager's hand-off refuses the steer. tell() must complete cleanly without queueing.
  const hold = { since: "2026-12-25T00:00:00.000Z", modeId: "default" };
  const realSteerOrReplace = agentManager.steerOrReplaceActiveTurn.bind(agentManager);
  let appliedHold = false;
  agentManager.steerOrReplaceActiveTurn = async (id, prompt, options, fallback) => {
    if (!appliedHold && id === agentId) {
      appliedHold = true;
      held = true;
      const live = agentManager.getAgent(agentId);
      if (live) live.config.importHold = hold;
    }
    return realSteerOrReplace(id, prompt, options, fallback);
  };

  const step = stepFor(agentId, agentId, "run-1");
  await port.stop({ ...step, link: { kind: "queue", agentId }, why: "stop" });
  await new Promise((resolve) => setTimeout(resolve, 25));

  expect(appliedHold).toBe(true);
  expect(steeredPrompts).toEqual([]);
  expect((await queue.read(agentId)).items).toEqual([]);
  expect((await queue.read(agentId)).deliveryError).toBeUndefined();
  expect(turnsAfterHold).toEqual([]);

  // Once idle while still held, look() reports the hold, tell() does not enqueue, and
  // queue() refuses new graph messages instead of placing them in the held thread's queue.
  finishActiveTurn.resolve();
  await firstDone;
  expect(await threads.look(agentId)).toEqual({ kind: "held", why: "import hold" });
  await borrowed.tell({
    agentId,
    fromAgentId: agentId,
    messageId: "graph-run:run-2/0/1/1:stopped",
    text: "The step is no longer needed.",
  });
  await expect(
    borrowed.queue(
      {
        agentId,
        fromAgentId: agentId,
        messageId: "graph-run:run-2/0/1/1:reminder-1",
        text: "Please finish the step.",
      },
      new AbortController().signal,
    ),
  ).rejects.toThrow(/held/i);
  await new Promise((resolve) => setTimeout(resolve, 25));
  expect((await queue.read(agentId)).items).toEqual([]);
  expect((await queue.read(agentId)).deliveryError).toBeUndefined();
  expect(turnsAfterHold).toEqual([]);
});

it("does not enqueue a graph brief when the run signal aborts during the unloaded import-hold lookup", async () => {
  const root = await mkdtemp(join(tmpdir(), "thread-host-queue-abort-recheck-"));
  const agentStorage = new AgentStorage(join(root, "agents"), logger);
  await agentStorage.initialize();
  const agentManager = new AgentManager({
    clients: { codex: createTestAgentClient("codex") },
    registry: agentStorage,
    logger,
  });
  const attachments = new QueueAttachmentStore(root);
  const store = new MessageQueueStore(join(root, "queues"));
  const queue = new MessageQueueService(store, attachments);
  agentManager.setMessageQueueControl(queue);
  const threads = createThreadHost({
    create: {
      agentManager,
      agentStorage,
      logger,
      serverId: "server",
      providerSnapshotManager: createProviderSnapshotManagerStub().manager,
    },
    pendingAdoption: () => false,
    waitForResume: () => Promise.resolve(),
  });
  const borrowed = createBorrowedThreadHost({
    threads,
    agentManager,
    agentStorage,
    logger,
    serverId: "server",
  });
  const inHoldLookup = Promise.withResolvers<void>();
  const releaseHoldLookup = Promise.withResolvers<void>();
  onTestFinished(async () => {
    releaseHoldLookup.resolve();
    queue.close();
    for (const { id } of agentManager.listAgents()) await agentManager.closeAgent(id);
    await agentManager.flushForShutdown();
    await agentStorage.flush();
    await rm(root, { recursive: true, force: true });
  });

  const agent = await agentManager.createAgent({ provider: "codex", cwd: root }, undefined, {
    workspaceId: undefined,
  });
  const agentId = agent.id;
  // Unload the thread so assertNotImportHeld() awaits agentStorage.get() during beforeCommit.
  await agentManager.closeAgent(agentId);
  expect(agentManager.getAgent(agentId)).toBeNull();

  const realGet = agentStorage.get.bind(agentStorage);
  let suspended = false;
  agentStorage.get = async (id) => {
    if (!suspended && id === agentId) {
      suspended = true;
      inHoldLookup.resolve();
      await releaseHoldLookup.promise;
    }
    return realGet(id);
  };

  const controller = new AbortController();
  const queued = borrowed.queue(
    {
      agentId,
      fromAgentId: agentId,
      messageId: "graph-run:run-1/0/1/1:brief",
      text: "Install the build.",
    },
    controller.signal,
  );
  await inHoldLookup.promise;
  controller.abort(new Error("run paused"));
  releaseHoldLookup.resolve();

  await expect(queued).rejects.toThrow("run paused");
  expect((await queue.read(agentId)).items).toEqual([]);
});

it("falls back to loading the thread if a retained closed timeline is evicted during readSavedTimelineRows", async () => {
  const root = await mkdtemp(join(tmpdir(), "thread-host-eviction-fallback-"));
  const agentStorage = new AgentStorage(join(root, "agents"), logger);
  await agentStorage.initialize();
  const message = {
    agentId: "",
    fromAgentId: "parent",
    messageId: "graph-run:run-1/0/1/1:stopped",
    text: "The step is no longer needed.",
  };
  let sessionCounter = 0;
  let resumedReads = 0;
  const baseClient = createTestAgentClient("codex");
  const client: AgentClient = {
    provider: baseClient.provider,
    capabilities: baseClient.capabilities,
    createSession: async (config, launchContext) => {
      const session = await baseClient.createSession(config, launchContext);
      sessionCounter += 1;
      const handle = {
        provider: "codex" as const,
        sessionId: `native-codex-${sessionCounter}`,
        nativeHandle: `native-codex-${sessionCounter}`,
      };
      session.describePersistence = () => handle;
      return session;
    },
    resumeSession: async (handle, overrides, launchContext, resumeOptions) => {
      const session = await baseClient.resumeSession(
        handle,
        overrides,
        launchContext,
        resumeOptions,
      );
      session.describePersistence = () => handle;
      session.streamHistory = async function* (): AsyncGenerator<AgentStreamEvent> {
        resumedReads += 1;
        yield {
          type: "timeline",
          provider: "codex",
          item: {
            type: "user_message",
            text: message.text,
            clientMessageId: message.messageId,
          },
        };
      };
      return session;
    },
    fetchCatalog: (opts) => baseClient.fetchCatalog(opts),
    isAvailable: () => baseClient.isAvailable(),
  };

  const agentManager = new AgentManager({
    clients: { codex: client },
    registry: agentStorage,
    logger,
    maxClosedRetainedTimelineAgents: 1,
    maxClosedRetainedTimelineRows: 1000,
  });
  const attachments = new QueueAttachmentStore(root);
  const store = new MessageQueueStore(join(root, "queues"));
  const queue = new MessageQueueService(store, attachments);
  agentManager.setMessageQueueControl(queue);
  const threads = createThreadHost({
    create: {
      agentManager,
      agentStorage,
      logger,
      serverId: "server",
      providerSnapshotManager: createProviderSnapshotManagerStub().manager,
    },
    pendingAdoption: () => false,
    waitForResume: () => Promise.resolve(),
  });
  const borrowed = createBorrowedThreadHost({
    threads,
    agentManager,
    agentStorage,
    logger,
    serverId: "server",
  });
  onTestFinished(async () => {
    queue.close();
    for (const { id } of agentManager.listAgents()) await agentManager.closeAgent(id);
    await agentManager.flushForShutdown();
    await agentStorage.flush();
    await rm(root, { recursive: true, force: true });
  });

  const agentA = await agentManager.createAgent({ provider: "codex", cwd: root }, undefined, {
    workspaceId: undefined,
  });
  const agentB = await agentManager.createAgent({ provider: "codex", cwd: root }, undefined, {
    workspaceId: undefined,
  });
  message.agentId = agentA.id;
  await agentManager.closeAgent(agentA.id);
  expect(agentManager.hasCompleteRetainedTimeline(agentA.id)).toBe(true);

  const realGet = agentStorage.get.bind(agentStorage);
  const realRead = agentManager.readSavedTimelineRows.bind(agentManager);
  let reading = false;
  let evicted = false;
  // Earlier lookups of A must not evict it: the check would then never see a retained timeline.
  agentManager.readSavedTimelineRows = (...args) => {
    reading = true;
    return realRead(...args);
  };
  agentStorage.get = async (id) => {
    if (reading && !evicted && id === agentA.id) {
      evicted = true;
      // Closing B under maxClosedRetainedTimelineAgents=1 evicts A's retained timeline
      // right inside readSavedTimelineRows' registry lookup await.
      await agentManager.closeAgent(agentB.id);
    }
    return realGet(id);
  };

  await expect(borrowed.tell(message)).resolves.toBeUndefined();
  expect(evicted).toBe(true);
  expect(resumedReads).toBe(1);
  expect((await queue.read(agentA.id)).items).toEqual([]);
});
