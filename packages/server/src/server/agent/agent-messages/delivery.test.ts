import { expect, test } from "vitest";
import { createAgentMessageDelivery, parseAgentMessages } from "./index.js";
import { AGENT_MESSAGE_DEFER_RETRY_MS } from "./delivery.js";
import type { AgentPromptInput } from "../agent-sdk-types.js";
import {
  AgentArchivedError,
  isAgentArchivedError,
  isWorkspaceArchivedError,
  WorkspaceArchivedError,
} from "../../workspace-lifecycle/lock.js";

function createClock() {
  let now = 0;
  const jobs = new Map<() => void, number>();
  return {
    now: () => now,
    schedule(delayMs: number, callback: () => void) {
      jobs.set(callback, now + delayMs);
      return () => {
        jobs.delete(callback);
      };
    },
    advance(ms: number) {
      now += ms;
      for (const [callback, deadline] of jobs) {
        if (deadline > now) continue;
        jobs.delete(callback);
        callback();
      }
    },
  };
}

test("a queued child report and completion reach the recipient in one steer after two quiet seconds", async () => {
  const clock = createClock();
  const sent: Array<{ recipientId: string; prompt: AgentPromptInput; unarchive: boolean }> = [];
  const delivery = createAgentMessageDelivery({
    schedule: clock.schedule,
    dispatch: async (batch) => {
      sent.push(batch);
      return "steered";
    },
    onError: (error) => {
      throw error;
    },
  });
  const receipt = delivery.enqueue({
    recipientId: "parent",
    messageId: "report",
    prompt: "Results <ready>",
    source: { kind: "agent-message", agentId: "worker" },
  });
  expect(receipt).toMatchObject({ status: "queued", messageId: "report" });
  expect(sent).toEqual([]);
  clock.advance(1000);
  delivery.enqueue({
    recipientId: "parent",
    messageId: "finish",
    prompt: "Worker finished",
    source: { kind: "agent-notification", agentId: "worker", event: "finished" },
  });
  clock.advance(1999);
  expect(sent).toEqual([]);
  clock.advance(1);
  await delivery.close();
  expect(sent[0]?.unarchive).toBe(false);
  expect(
    sent.map((batch) => ({
      recipientId: batch.recipientId,
      messages: parseAgentMessages(String(batch.prompt)),
    })),
  ).toEqual([
    {
      recipientId: "parent",
      messages: [
        {
          id: "report",
          source: { kind: "agent-message", agentId: "worker" },
          text: "Results <ready>",
        },
        {
          id: "finish",
          source: { kind: "agent-notification", agentId: "worker", event: "finished" },
          text: "Worker finished",
        },
      ],
    },
  ]);
});

test("a message sent with an empty identifier cannot spoil the batch it shares", async () => {
  const clock = createClock();
  const sent: Array<{ prompt: AgentPromptInput; ownerCommandIds: readonly string[] }> = [];
  const delivery = createAgentMessageDelivery({
    schedule: clock.schedule,
    dispatch: async (batch) => {
      sent.push(batch);
      return "steered";
    },
    onError: (error) => {
      throw error;
    },
  });
  // An agent chooses its own message's identifier; the owner's command record rides with it.
  const receipt = delivery.enqueue({
    recipientId: "parent",
    messageId: "",
    prompt: "From a worker",
    source: { kind: "agent-message", agentId: "worker" },
  });
  delivery.enqueue({
    recipientId: "parent",
    messageId: "command-1",
    prompt: "output",
    source: { kind: "owner-command", command: "ls", outcome: "exited", exitCode: 0 },
  });
  clock.advance(2000);
  await delivery.close();
  expect(receipt.messageId).not.toBe("");
  expect(sent).toHaveLength(1);
  // Every part of the batch is a well-formed envelope, so the record is read as one.
  expect(parseAgentMessages(String(sent[0]!.prompt))).toMatchObject([
    { source: { kind: "agent-message" } },
    { id: "command-1", source: { kind: "owner-command" } },
  ]);
  expect(sent[0]!.ownerCommandIds).toEqual(["command-1"]);
});

test("recipient timers are independent, later messages form another batch, and close flushes pending work", async () => {
  const clock = createClock();
  const sent: string[] = [];
  const delivery = createAgentMessageDelivery({
    schedule: clock.schedule,
    dispatch: async (request) => {
      sent.push(`${request.recipientId}:${request.messageIds.join(",")}`);
      return "steered";
    },
    onError: (error) => {
      throw error;
    },
  });
  const source = { kind: "agent-message" as const, agentId: "worker" };
  const a = delivery.enqueue({ recipientId: "a", messageId: "first", source, prompt: "one" });
  clock.advance(1000);
  const b = delivery.enqueue({ recipientId: "b", messageId: "independent", source, prompt: "two" });
  clock.advance(1000);
  await a.dispatched;
  expect(sent).toEqual(["a:first"]);
  delivery.enqueue({ recipientId: "a", messageId: "later", source, prompt: "three" });
  clock.advance(1000);
  await b.dispatched;
  expect(sent).toEqual(["a:first", "b:independent"]);
  await delivery.close();
  expect(sent).toEqual(["a:first", "b:independent", "a:later"]);
  expect(() => delivery.enqueue({ recipientId: "a", source, prompt: "closed" })).toThrow("closed");
});

test("explicit interrupt and conflicting session modes retain ordered dispatch boundaries", async () => {
  const sent: Array<{
    activeTurnBehavior: string;
    sessionMode?: string;
    messageIds: readonly string[];
  }> = [];
  const delivery = createAgentMessageDelivery({
    dispatch: async (request) => {
      sent.push(request);
      request.onDispatch("steered");
      return "steered";
    },
    onError: (error) => {
      throw error;
    },
  });
  const source = { kind: "agent-message" as const, agentId: "worker" };
  delivery.enqueue({
    recipientId: "parent",
    source,
    prompt: "interrupt",
    messageId: "interrupt",
    activeTurnBehavior: "interrupt",
  });
  delivery.enqueue({
    recipientId: "parent",
    source,
    prompt: "review",
    messageId: "review",
    sessionMode: "plan",
  });
  delivery.enqueue({
    recipientId: "parent",
    source,
    prompt: "execute",
    messageId: "execute",
    sessionMode: "full-access",
  });
  delivery.enqueue({
    recipientId: "parent",
    source: { kind: "agent-notification", agentId: "worker", event: "finished" },
    prompt: "done",
    messageId: "finished",
  });
  await delivery.close();
  expect(
    sent.map(({ activeTurnBehavior, sessionMode, messageIds }) => ({
      activeTurnBehavior,
      sessionMode,
      messageIds,
    })),
  ).toEqual([
    { activeTurnBehavior: "interrupt", sessionMode: undefined, messageIds: ["interrupt"] },
    { activeTurnBehavior: "steer", sessionMode: "plan", messageIds: ["review"] },
    {
      activeTurnBehavior: "steer",
      sessionMode: "full-access",
      messageIds: ["execute", "finished"],
    },
  ]);
});

test("dispatch failures reject waits, report the refusal to the sender, and do not poison later messages", async () => {
  const clock = createClock();
  const failed = new Error("Quota exhausted. This task is paused.");
  const errors: unknown[] = [];
  const sent: Array<{ recipientId: string; prompt: AgentPromptInput }> = [];
  const delivery = createAgentMessageDelivery({
    schedule: clock.schedule,
    dispatch: async (request) => {
      if (request.messageIds.includes("bad")) throw failed;
      if (request.messageIds.includes("slow")) {
        // The provider has the prompt; only the run-start wait failed afterwards.
        request.onDispatch("turn_started");
        throw new Error("Timed out waiting for the run to start");
      }
      sent.push(request);
      return "steered";
    },
    onError: (error) => {
      errors.push(error);
    },
    // Every failure counts as a refusal here, so only the handoff decides what is reported.
    isRefusal: () => true,
    admit: (recipientId) => {
      if (recipientId === "latched") throw new Error("Quota exhausted.");
    },
  });
  // A recipient known to be paused refuses at send time instead of returning a queued receipt.
  expect(() =>
    delivery.enqueue({
      recipientId: "latched",
      source: { kind: "agent-message", agentId: "worker" },
      prompt: "report",
    }),
  ).toThrow("Quota exhausted.");
  const message = {
    recipientId: "parent",
    source: { kind: "agent-message" as const, agentId: "worker" },
    prompt: "report",
  };
  const bad = delivery.enqueue({ ...message, messageId: "bad" });
  const before = expect(
    delivery.waitForDispatch("parent", new AbortController().signal),
  ).rejects.toBe(failed);
  clock.advance(2000);
  const after = expect(
    delivery.waitForDispatch("parent", new AbortController().signal),
  ).rejects.toBe(failed);
  await Promise.all([before, after, expect(bad.dispatched).rejects.toBe(failed)]);
  const slow = delivery.enqueue({ ...message, recipientId: "sibling", messageId: "slow" });
  clock.advance(2000);
  await expect(slow.dispatched).rejects.toThrow("Timed out");
  const next = delivery.enqueue({ ...message, messageId: "next" });
  await delivery.close();
  await expect(next.dispatched).resolves.toBe("steered");
  expect(errors).toEqual([failed, expect.any(Error)]);
  // Only the refusal before handoff is reported; the handed-off "slow" message is not.
  expect(sent.filter((request) => request.recipientId === "worker")).toHaveLength(1);
  const report = sent.find((request) => request.recipientId === "worker");
  expect(parseAgentMessages(String(report?.prompt))).toEqual([
    {
      id: expect.any(String),
      source: { kind: "agent-notification", agentId: "parent", event: "errored" },
      text: "Your message bad was not delivered. Quota exhausted. This task is paused.",
    },
  ]);
});

test("canceling a completion wait leaves queued delivery intact", async () => {
  const clock = createClock();
  const delivery = createAgentMessageDelivery({
    schedule: clock.schedule,
    dispatch: async () => "steered",
    onError: (error) => {
      throw error;
    },
  });
  const receipt = delivery.enqueue({
    recipientId: "parent",
    source: { kind: "agent-message", agentId: "worker" },
    prompt: "report",
  });
  const controller = new AbortController();
  const wait = delivery.waitForDispatch("parent", controller.signal);
  controller.abort();
  await expect(wait).rejects.toMatchObject({ name: "AbortError" });
  await delivery.close();
  await expect(receipt.dispatched).resolves.toBe("steered");
});

test("batches retain each sender's attachment context and image order", async () => {
  let prompt: AgentPromptInput = "";
  const delivery = createAgentMessageDelivery({
    dispatch: async (request) => {
      prompt = request.prompt;
      return "steered";
    },
    onError: (error) => {
      throw error;
    },
  });
  const firstImage = { type: "image" as const, data: "Zmlyc3Q=", mimeType: "image/png" };
  const secondImage = { type: "image" as const, data: "c2Vjb25k", mimeType: "image/png" };
  delivery.enqueue({
    recipientId: "parent",
    messageId: "first",
    source: { kind: "agent-message", agentId: "one" },
    prompt: [{ type: "text", text: "First" }, firstImage],
  });
  delivery.enqueue({
    recipientId: "parent",
    messageId: "second",
    source: { kind: "agent-message", agentId: "two" },
    prompt: [
      { type: "text", text: "Second" },
      {
        type: "github_issue",
        mimeType: "application/github-issue",
        number: 42,
        title: "Context",
        url: "https://example.com/42",
        body: "Attached",
      },
      secondImage,
    ],
  });
  await delivery.close();
  expect(prompt).toEqual([
    {
      type: "text",
      text: '<paseo-system version="1" kind="agent-message" source-agent-id="one" message-id="first">\nFirst\n</paseo-system>',
    },
    firstImage,
    {
      type: "text",
      text: '<paseo-system version="1" kind="agent-message" source-agent-id="two" message-id="second">\nSecond\n\nGitHub Issue #42: Context\nhttps://example.com/42\n\nAttached\n</paseo-system>',
    },
    secondImage,
  ]);
  expect(
    parseAgentMessages(
      (prompt as Exclude<AgentPromptInput, string>)
        .flatMap((block) => (block.type === "text" ? [block.text] : []))
        .join("\n"),
    )?.map((message) => message.source?.agentId),
  ).toEqual(["one", "two"]);
});

test("runtime safety sees queued messages until provider dispatch settles", async () => {
  const clock = createClock();
  let release!: () => void;
  const dispatched = new Promise<void>((resolve) => {
    release = resolve;
  });
  const delivery = createAgentMessageDelivery({
    schedule: clock.schedule,
    dispatch: async () => {
      await dispatched;
      return "steered";
    },
    onError: (error) => {
      throw error;
    },
  });
  expect(delivery.hasPending("parent")).toBe(false);
  delivery.enqueue({
    recipientId: "parent",
    prompt: "finished",
    source: { kind: "agent-message", agentId: "child" },
  });
  expect(delivery.hasPending("parent")).toBe(true);
  clock.advance(2000);
  expect(delivery.hasPending("parent")).toBe(true);
  release();
  await delivery.close();
  expect(delivery.hasPending("parent")).toBe(false);
});

async function settle(): Promise<void> {
  for (let index = 0; index < 20; index += 1) await new Promise((resolve) => setImmediate(resolve));
}

// Regression: a coordinator whose provider cannot steer mid-turn (ACP Antigravity) had every
// child message cancel its running turn, and its owner queue, which delivers only to an idle
// thread, waited hours. Child messages now wait for the turn boundary and yield once to the owner.
test("a busy coordinator drains a dozen owner messages under continuous child traffic without losing a turn", async () => {
  const clock = createClock();
  const owner = Array.from({ length: 12 }, (_, index) => `owner-${index}`);
  const turns: string[] = [];
  const childDeliveries: string[] = [];
  let running = false;
  let replaced = 0;
  const delivery = createAgentMessageDelivery({
    schedule: clock.schedule,
    now: clock.now,
    dispatch: async (batch) => {
      if (batch.deferWhenBusy && !batch.yieldedToOwner && !running && owner.length)
        return "yield_to_owner";
      if (running) {
        if (batch.deferWhenBusy) return "deferred";
        replaced += 1;
      }
      running = true;
      turns.push("child");
      childDeliveries.push(...batch.messageIds);
      return "turn_started";
    },
    onError: (error) => {
      throw error;
    },
  });
  // The owner queue worker starts its head whenever it finds the thread idle.
  const ownerQueueWakes = () => {
    if (running || !owner.length) return;
    running = true;
    turns.push(owner.shift()!);
  };
  const sent: string[] = [];
  for (let step = 0; step < 30; step += 1) {
    const id = `child-${step}`;
    sent.push(id);
    delivery.enqueue({
      recipientId: "coordinator",
      messageId: id,
      prompt: `Report ${step}`,
      source: { kind: "agent-notification", agentId: `worker-${step % 5}`, event: "finished" },
    });
    clock.advance(2000);
    await settle();
    // The running turn ends. Child retries race the queue worker and get the first chance.
    running = false;
    delivery.retry("coordinator");
    await settle();
    ownerQueueWakes();
    clock.advance(5000);
    await settle();
  }
  running = false;
  await delivery.close();

  expect(owner).toEqual([]);
  expect(replaced).toBe(0);
  // Every child message arrives exactly once, in the order it was sent.
  expect(childDeliveries).toEqual(sent);
  // Owner and child turns alternate; neither side waits behind all of the other's work.
  expect(turns.filter((turn) => turn.startsWith("owner"))).toHaveLength(12);
  expect(turns.slice(0, 24).filter((turn) => turn.startsWith("owner"))).toHaveLength(12);
});

// Live, a 15-minute fallback replaced a coordinator's long working turn and put a worker message
// ahead of queued owner messages. A deferred steer now waits for the turn boundary however long.
test("a deferred message never replaces a long turn and goes at its boundary", async () => {
  const clock = createClock();
  const requests: Array<{ ids: string[]; deferWhenBusy: boolean }> = [];
  let busy = true;
  const delivery = createAgentMessageDelivery({
    schedule: clock.schedule,
    now: clock.now,
    dispatch: async (batch) => {
      requests.push({ ids: [...batch.messageIds], deferWhenBusy: batch.deferWhenBusy });
      return busy && batch.deferWhenBusy ? "deferred" : "turn_started";
    },
    onError: (error) => {
      throw error;
    },
  });
  const receipt = delivery.enqueue({
    recipientId: "coordinator",
    messageId: "report",
    prompt: "Report",
    source: { kind: "agent-message", agentId: "worker" },
  });
  clock.advance(2000);
  await settle();
  // An hour of a running turn: every retry still defers, none replaces it.
  for (let waited = 0; waited < 60 * 60_000; waited += AGENT_MESSAGE_DEFER_RETRY_MS) {
    clock.advance(AGENT_MESSAGE_DEFER_RETRY_MS);
    await settle();
  }
  expect(requests.every((request) => request.deferWhenBusy)).toBe(true);
  expect(delivery.hasPending("coordinator")).toBe(true);
  busy = false;
  delivery.retry("coordinator");
  await settle();
  await expect(receipt.dispatched).resolves.toBe("turn_started");
  expect(delivery.hasPending("coordinator")).toBe(false);
});

test("shutdown refuses both new replayable messages and an in-flight steer returning deferred", async () => {
  const clock = createClock();
  const prompts: string[][] = [];
  let release!: (value: "deferred") => void;
  const delivery = createAgentMessageDelivery({
    schedule: clock.schedule,
    dispatch: async (batch) => {
      prompts.push([...batch.messageIds]);
      if (batch.messageIds.includes("finish"))
        return new Promise<"deferred">((resolve) => {
          release = resolve;
        });
      return "turn_started";
    },
    onError: (error) => {
      throw error;
    },
  });
  const finish = {
    recipientId: "parent",
    messageId: "finish",
    prompt: "Finished",
    source: { kind: "agent-notification", agentId: "child", event: "finished" } as const,
    replayedAfterRestart: true,
  };
  const receipt = delivery.enqueue(finish);
  clock.advance(2000);
  await settle();
  const refusal = new Error("shutdown hold");
  delivery.refuseReplayable(refusal);
  expect(() => delivery.enqueue(finish)).toThrow(refusal);
  release("deferred");
  await expect(receipt.dispatched).rejects.toBe(refusal);
  await settle();
  expect(delivery.hasPending("parent")).toBe(false);
  const ordinary = delivery.enqueue({
    ...finish,
    messageId: "ordinary",
    replayedAfterRestart: false,
  });
  clock.advance(2001);
  await expect(ordinary.dispatched).resolves.toBe("turn_started");
  expect(prompts).toEqual([["finish"], ["ordinary"]]);
});

test("shutdown delivers deferred messages once and in order, and refuses replayable ones", async () => {
  const clock = createClock();
  const requests: Array<{ ids: string[]; deferWhenBusy: boolean }> = [];
  const delivery = createAgentMessageDelivery({
    schedule: clock.schedule,
    now: clock.now,
    dispatch: async (batch) => {
      requests.push({ ids: [...batch.messageIds], deferWhenBusy: batch.deferWhenBusy });
      return batch.deferWhenBusy ? "deferred" : "turn_started";
    },
    onError: (error) => {
      throw error;
    },
  });
  const first = delivery.enqueue({
    recipientId: "coordinator",
    messageId: "first",
    prompt: "First",
    source: { kind: "agent-message", agentId: "worker" },
  });
  clock.advance(2000);
  await settle();
  const second = delivery.enqueue({
    recipientId: "coordinator",
    messageId: "second",
    prompt: "Second",
    source: { kind: "agent-message", agentId: "worker" },
  });
  // A finish notification is replayed by its saved subscription after restart.
  const replayable = delivery.enqueue({
    recipientId: "coordinator",
    messageId: "finished",
    prompt: "Worker finished",
    source: { kind: "agent-notification", agentId: "worker", event: "finished" },
    replayedAfterRestart: true,
  });
  clock.advance(2000);
  await settle();
  // A completion wait started now covers every message admitted so far, including deferred ones.
  let waited = false;
  void delivery
    .waitForDispatch("coordinator", new AbortController().signal)
    .catch(() => undefined)
    .finally(() => {
      waited = true;
    });
  await settle();
  expect(waited).toBe(false);
  await delivery.close();
  await settle();
  expect(waited).toBe(true);
  await expect(first.dispatched).resolves.toBe("turn_started");
  await expect(second.dispatched).resolves.toBe("turn_started");
  await expect(replayable.dispatched).rejects.toThrow("replays it after restart");
  expect(requests.filter((request) => !request.deferWhenBusy)).toEqual([
    { ids: ["first", "second"], deferWhenBusy: false },
  ]);
  expect(delivery.hasPending("coordinator")).toBe(false);
});

test("steady child traffic cannot postpone a deferred message's retry, and later steers never overtake it", async () => {
  const clock = createClock();
  const requests: string[][] = [];
  let busy = true;
  const delivery = createAgentMessageDelivery({
    schedule: clock.schedule,
    now: clock.now,
    dispatch: async (batch) => {
      requests.push([...batch.messageIds]);
      return busy && batch.deferWhenBusy ? "deferred" : "turn_started";
    },
    onError: (error) => {
      throw error;
    },
  });
  const first = delivery.enqueue({
    recipientId: "coordinator",
    messageId: "a",
    prompt: "A",
    source: { kind: "agent-message", agentId: "worker" },
  });
  clock.advance(2000);
  await settle();
  // A child message every second for longer than the retry interval.
  for (let second = 0; second < AGENT_MESSAGE_DEFER_RETRY_MS / 1000 + 5; second += 1) {
    delivery.enqueue({
      recipientId: "coordinator",
      messageId: `tick-${second}`,
      prompt: "Tick",
      source: { kind: "agent-message", agentId: "worker" },
    });
    clock.advance(1000);
    await settle();
  }
  // The deferred batch retried on its own timer despite the traffic.
  expect(requests.filter((ids) => ids[0] === "a").length).toBeGreaterThan(1);
  busy = false;
  delivery.retry("coordinator");
  await settle();
  await expect(first.dispatched).resolves.toBe("turn_started");
  const delivered = requests.slice(-2).flat();
  expect(delivered[0]).toBe("a");
  expect(delivered[1]).toBe("tick-0");
  expect(delivery.hasPending("coordinator")).toBe(false);
  await delivery.close();
});

// Messages that arrive while an earlier steer attempt is still in flight must neither strand it
// nor overtake it once it defers (independent review of the first fix).
test("a steer that defers while later messages are pending keeps retrying and keeps its place", async () => {
  const clock = createClock();
  const delivered: string[] = [];
  const attempts: string[][] = [];
  let busy = true;
  let gate: (() => void) | null = null;
  const delivery = createAgentMessageDelivery({
    schedule: clock.schedule,
    now: clock.now,
    dispatch: async (batch) => {
      attempts.push([...batch.messageIds]);
      if (batch.messageIds[0] === "a" && attempts.length === 1)
        await new Promise<void>((resolve) => (gate = resolve));
      if (busy && batch.deferWhenBusy) return "deferred";
      delivered.push(...batch.messageIds);
      return "turn_started";
    },
    onError: (error) => {
      throw error;
    },
  });
  const send = (id: string) =>
    delivery.enqueue({
      recipientId: "coordinator",
      messageId: id,
      prompt: id,
      source: { kind: "agent-message", agentId: "worker" },
    });
  const a = send("a");
  clock.advance(2000);
  await settle();
  expect(gate).not.toBeNull();
  // B is flushed onto the dispatch chain behind A; C waits in a fresh batch.
  send("b");
  clock.advance(2000);
  await settle();
  send("c");
  await settle();
  gate!();
  await settle();
  // Steady traffic and turn-boundary wakes while the turn stays busy: A keeps being retried.
  for (let second = 0; second < AGENT_MESSAGE_DEFER_RETRY_MS / 1000 + 5; second += 1) {
    send(`tick-${second}`);
    delivery.retry("coordinator");
    clock.advance(1000);
    await settle();
  }
  expect(attempts.filter((ids) => ids.includes("a")).length).toBeGreaterThan(2);
  expect(delivered).toEqual([]);
  busy = false;
  delivery.retry("coordinator");
  await settle();
  await expect(a.dispatched).resolves.toBe("turn_started");
  expect(delivered.slice(0, 3)).toEqual(["a", "b", "c"]);
  await delivery.close();
  expect(delivery.hasPending("coordinator")).toBe(false);
});

// Independent review reproduced reordering when later batches were already flushed, or a wake
// arrived, while an earlier steer attempt was deciding and the turn ended just as it deferred.
// One lane per recipient keeps admission order.
test.each([{ wakeBeforeDefer: false }, { wakeBeforeDefer: true }])(
  "steers flushed during an in-flight attempt are delivered in admission order (wake before defer: $wakeBeforeDefer)",
  async ({ wakeBeforeDefer }) => {
    const clock = createClock();
    const delivered: string[] = [];
    let gate: (() => void) | null = null;
    let attempts = 0;
    const delivery = createAgentMessageDelivery({
      schedule: clock.schedule,
      now: clock.now,
      dispatch: async (batch) => {
        attempts += 1;
        if (attempts === 1) {
          // A's attempt finds the turn busy; the turn ends right after it decides.
          await new Promise<void>((resolve) => (gate = resolve));
          return "deferred";
        }
        delivered.push(...batch.messageIds);
        return "turn_started";
      },
      onError: (error) => {
        throw error;
      },
    });
    const send = (id: string) =>
      delivery.enqueue({
        recipientId: "coordinator",
        messageId: id,
        prompt: id,
        source: { kind: "agent-message", agentId: "worker" },
      });
    send("a");
    clock.advance(2000);
    await settle();
    // B and C each flush on their own timer while A's attempt is still deciding; D waits.
    send("b");
    clock.advance(2000);
    await settle();
    send("c");
    clock.advance(2000);
    await settle();
    send("d");
    await settle();
    if (wakeBeforeDefer) delivery.retry("coordinator");
    gate!();
    await settle();
    delivery.retry("coordinator");
    clock.advance(AGENT_MESSAGE_DEFER_RETRY_MS);
    await settle();
    await delivery.close();
    expect(delivered).toEqual(["a", "b", "c", "d"]);
  },
);

test("an interrupt overtakes a deferred steer, and a completion wait ignores later messages", async () => {
  const clock = createClock();
  const delivered: string[] = [];
  let busy = true;
  let gate: (() => void) | null = null;
  const delivery = createAgentMessageDelivery({
    schedule: clock.schedule,
    now: clock.now,
    dispatch: async (batch) => {
      if (batch.messageIds.includes("late")) await new Promise<void>((resolve) => (gate = resolve));
      if (busy && batch.deferWhenBusy) return "deferred";
      delivered.push(...batch.messageIds);
      return "turn_started";
    },
    onError: (error) => {
      throw error;
    },
  });
  const steer = delivery.enqueue({
    recipientId: "coordinator",
    messageId: "steer",
    prompt: "Steer",
    source: { kind: "agent-message", agentId: "worker" },
  });
  clock.advance(2000);
  await settle();
  const interrupt = delivery.enqueue({
    recipientId: "coordinator",
    messageId: "interrupt",
    prompt: "Interrupt",
    source: { kind: "agent-message", agentId: "worker" },
    activeTurnBehavior: "interrupt",
  });
  clock.advance(2000);
  await settle();
  await expect(interrupt.dispatched).resolves.toBe("turn_started");
  expect(delivered).toEqual(["interrupt"]);
  busy = false;
  delivery.retry("coordinator");
  await settle();
  await expect(steer.dispatched).resolves.toBe("turn_started");
  // A wait covers what was admitted before it, not a slow message sent afterwards.
  delivery.enqueue({
    recipientId: "coordinator",
    messageId: "before",
    prompt: "Before",
    source: { kind: "agent-message", agentId: "worker" },
  });
  let waited = false;
  void delivery.waitForDispatch("coordinator", new AbortController().signal).finally(() => {
    waited = true;
  });
  clock.advance(2000);
  await settle();
  delivery.enqueue({
    recipientId: "coordinator",
    messageId: "late",
    prompt: "Late",
    source: { kind: "agent-message", agentId: "worker" },
  });
  clock.advance(2000);
  await settle();
  expect(waited).toBe(true);
  gate!();
  await delivery.close();
});

// The daemon turns away every agent message for a thread on a signed-out account until the owner
// signs it in again. These dispatchers do the same, with a ceiling on attempts so a regression
// fails the test instead of spinning.
function heldRecipient(maxAttempts: number) {
  const state = { held: true, attempts: [] as string[][], lastAttempts: [] as boolean[] };
  const dispatch = async (batch: { messageIds: readonly string[]; lastAttempt: boolean }) => {
    state.attempts.push([...batch.messageIds]);
    state.lastAttempts.push(batch.lastAttempt);
    if (state.attempts.length > maxAttempts) throw new Error("dispatch attempts exceeded");
    return state.held ? ("deferred" as const) : ("turn_started" as const);
  };
  return { state, dispatch };
}

test("an interrupt turned away by a held recipient stays queued and goes once the hold ends", async () => {
  const clock = createClock();
  const { state, dispatch } = heldRecipient(10);
  const delivery = createAgentMessageDelivery({
    schedule: clock.schedule,
    now: clock.now,
    dispatch,
    onError: (error) => {
      throw error;
    },
  });
  const send = (
    recipientId: string,
    messageId: string,
    activeTurnBehavior: "steer" | "interrupt",
  ) =>
    delivery.enqueue({
      recipientId,
      messageId,
      prompt: messageId,
      source: { kind: "agent-message", agentId: "worker" },
      activeTurnBehavior,
    });
  // A standalone interrupt turned away under a hold is tried once and waits in its lane.
  const solo = send("solo", "solo-interrupt", "interrupt");
  clock.advance(2000);
  await settle();
  expect(state.attempts).toEqual([["solo-interrupt"]]);
  expect(delivery.hasPending("solo")).toBe(true);
  // An interrupt that overtakes a waiting steer and is turned away too must not be dropped.
  const steer = send("held", "steer", "steer");
  clock.advance(2000);
  await settle();
  const interrupt = send("held", "interrupt", "interrupt");
  clock.advance(2000);
  await settle();
  expect(state.attempts).toEqual([["solo-interrupt"], ["steer"], ["steer"], ["interrupt"]]);
  expect(delivery.hasPending("held")).toBe(true);
  state.held = false;
  delivery.retry("solo");
  delivery.retry("held");
  await expect(solo.dispatched).resolves.toBe("turn_started");
  await expect(steer.dispatched).resolves.toBe("turn_started");
  await expect(interrupt.dispatched).resolves.toBe("turn_started");
  expect(state.attempts.slice(4)).toEqual([["solo-interrupt"], ["steer"], ["interrupt"]]);
  expect(delivery.hasPending("solo")).toBe(false);
  expect(delivery.hasPending("held")).toBe(false);
  await delivery.close();
});

test("shutdown refuses a message its recipient still turns away instead of retrying without end", async () => {
  const clock = createClock();
  const { state, dispatch } = heldRecipient(8);
  const failures: unknown[] = [];
  const delivery = createAgentMessageDelivery({
    schedule: clock.schedule,
    now: clock.now,
    dispatch,
    onError: (error) => failures.push(error),
  });
  const receipts = (["steer", "interrupt"] as const).map((activeTurnBehavior) =>
    delivery.enqueue({
      recipientId: "held",
      messageId: activeTurnBehavior,
      prompt: activeTurnBehavior,
      source: { kind: "agent-message", agentId: "worker" },
      activeTurnBehavior,
    }),
  );
  clock.advance(2000);
  await settle();
  const before = state.attempts.length;
  expect(state.lastAttempts.every((flag) => !flag)).toBe(true);
  await delivery.close();
  for (const receipt of receipts)
    await expect(receipt.dispatched).rejects.toThrow("before the daemon stopped");
  // One last attempt each, flagged as final, then the sender is told.
  expect(state.attempts.slice(before)).toEqual([["steer"], ["interrupt"]]);
  expect(state.lastAttempts.slice(before)).toEqual([true, true]);
  expect(failures).toHaveLength(2);
  expect(delivery.hasPending("held")).toBe(false);
});

test("a message that sets the recipient's mode is never deferred but still yields to the owner", async () => {
  const clock = createClock();
  const requests: Array<{ ids: string[]; deferWhenBusy: boolean }> = [];
  let ownerWaiting = true;
  const delivery = createAgentMessageDelivery({
    schedule: clock.schedule,
    now: clock.now,
    dispatch: async (batch) => {
      // An idle boundary with an owner message queued: a non-interrupt batch yields once.
      if (batch.yieldToOwner && !batch.yieldedToOwner && ownerWaiting) {
        ownerWaiting = false;
        return "yield_to_owner";
      }
      requests.push({ ids: [...batch.messageIds], deferWhenBusy: batch.deferWhenBusy });
      return batch.deferWhenBusy ? "deferred" : "steered";
    },
    onError: (error) => {
      throw error;
    },
  });
  const receipt = delivery.enqueue({
    recipientId: "coordinator",
    messageId: "switch",
    prompt: "Switch to plan",
    source: { kind: "agent-message", agentId: "worker" },
    sessionMode: "plan",
  });
  clock.advance(2000);
  await settle();
  expect(requests).toEqual([]);
  clock.advance(5000);
  await settle();
  await expect(receipt.dispatched).resolves.toBe("steered");
  expect(requests).toEqual([{ ids: ["switch"], deferWhenBusy: false }]);
  await delivery.close();
});

test("a recipient archived during the coalesce window refuses agent-message batches back to the sender while notification-only batches skip silently", async () => {
  const clock = createClock();
  const delivered: Array<{
    recipientId: string;
    hasAgentMessages: boolean;
    prompt: AgentPromptInput;
  }> = [];
  let recipientArchived: "none" | "agent" | "workspace" = "none";

  const delivery = createAgentMessageDelivery({
    schedule: clock.schedule,
    now: clock.now,
    isRefusal: (error) => isWorkspaceArchivedError(error) || isAgentArchivedError(error),
    dispatch: async (batch) => {
      if (batch.recipientId === "worker" && recipientArchived !== "none") {
        if (batch.hasAgentMessages) {
          throw recipientArchived === "workspace"
            ? new WorkspaceArchivedError("wks_archived", "worker")
            : new AgentArchivedError("worker");
        }
        return "turn_started";
      }
      delivered.push({
        recipientId: batch.recipientId,
        hasAgentMessages: batch.hasAgentMessages,
        prompt: batch.prompt,
      });
      return "steered";
    },
    onError: () => {},
  });

  // Case 1: agent-message enqueued while live; target thread archived before 2s window expires.
  const agentMsgReceipt = delivery.enqueue({
    recipientId: "worker",
    messageId: "msg-1",
    prompt: "Please continue",
    source: { kind: "agent-message", agentId: "coordinator" },
  });
  const capturedAgentErr = agentMsgReceipt.dispatched.then(
    () => null,
    (err: unknown) => err,
  );
  recipientArchived = "agent";
  clock.advance(2000);
  await settle();
  expect(await capturedAgentErr).toMatchObject({ code: "agent_archived" });

  // Refusal notification is enqueued back to the sender after 2s.
  clock.advance(2000);
  await settle();
  expect(delivered).toHaveLength(1);
  expect(delivered[0]).toMatchObject({ recipientId: "coordinator", hasAgentMessages: false });
  expect(String(delivered[0]?.prompt)).toContain("archived thread worker");

  // Case 2: workspace archived during coalesce window also refuses and reports back.
  const wsMsgReceipt = delivery.enqueue({
    recipientId: "worker",
    messageId: "msg-2",
    prompt: "Retry after archive",
    source: { kind: "agent-message", agentId: "coordinator" },
  });
  const capturedWsErr = wsMsgReceipt.dispatched.then(
    () => null,
    (err: unknown) => err,
  );
  recipientArchived = "workspace";
  clock.advance(2000);
  await settle();
  expect(await capturedWsErr).toMatchObject({ code: "agent_workspace_archived" });
  clock.advance(2000);
  await settle();
  expect(delivered).toHaveLength(2);
  expect(String(delivered[1]?.prompt)).toContain("wks_archived");

  // Case 3: notification-only batch to an archived recipient skips silently without refusal.
  const notifReceipt = delivery.enqueue({
    recipientId: "worker",
    messageId: "notif-1",
    prompt: "Child finished",
    source: { kind: "agent-notification", agentId: "child", event: "finished" },
  });
  clock.advance(2000);
  await settle();
  await expect(notifReceipt.dispatched).resolves.toBe("turn_started");
  clock.advance(2000);
  await settle();
  expect(delivered).toHaveLength(2);

  await delivery.close();
});

test.each([true, false])(
  "a message saved in the recipient's queue is not reported as started before it goes out (%s)",
  async (sent) => {
    const clock = createClock();
    let settleQueue!: (started: boolean) => void;
    const savedInQueue = new Promise<boolean>((resolve) => {
      settleQueue = resolve;
    });
    let attempts = 0;
    const reported: string[] = [];
    const delivery = createAgentMessageDelivery({
      schedule: clock.schedule,
      dispatch: async () => {
        attempts += 1;
        return { savedInQueue };
      },
      onError: (error) => {
        throw error;
      },
    });
    const receipt = delivery.enqueue({
      recipientId: "worker",
      messageId: "task",
      prompt: "Do this",
      source: { kind: "agent-message", agentId: "coordinator" },
      onDispatch: () => reported.push("started"),
      onRemovedUnsent: () => reported.push("removed"),
    });
    // Joined before the save, as a sender that waits for the result does.
    const wait = delivery.waitForDispatch("worker", new AbortController().signal).then(
      () => reported.push("wait over"),
      () => reported.push("wait refused"),
    );
    clock.advance(2000);
    await receipt.dispatched;
    clock.advance(AGENT_MESSAGE_DEFER_RETRY_MS);
    // Shutdown does not wait for the queue, which sends the text after the restart.
    await delivery.close();
    expect(attempts).toBe(1);
    expect(reported).toEqual([]);
    settleQueue(sent);
    await wait;
    expect(reported).toEqual(sent ? ["started", "wait over"] : ["removed", "wait refused"]);
  },
);
