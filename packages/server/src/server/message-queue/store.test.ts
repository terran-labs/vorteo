import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { MessageQueueStore } from "./store.js";

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

it("refuses queue visibility when ingress evidence cannot be retained", async () => {
  const root = await mkdtemp(join(tmpdir(), "paseo-queue-ingress-"));
  roots.push(root);
  const store = new MessageQueueStore(root);
  const operation = {
    kind: "enqueue" as const,
    operationId: "add",
    messageId: "message",
    text: "Draft only",
    attachments: [],
  };
  await expect(
    store.mutate("agent", operation, async () => {
      throw new Error("evidence unavailable");
    }),
  ).rejects.toThrow("evidence unavailable");
  expect((await store.read("agent")).items).toEqual([]);
  let calls = 0;
  await store.mutate("agent", operation, async () => {
    calls++;
  });
  await new MessageQueueStore(root).mutate("agent", operation, async () => {
    throw new Error("replay must retain original attribution");
  });
  expect(calls).toBe(1);
  expect((await store.read("agent")).items).toHaveLength(1);
});

it("reconciles an uncertain attempt only from provider identity and retains its captured content", async () => {
  const root = await mkdtemp(join(tmpdir(), "paseo-queue-evidence-"));
  roots.push(root);
  const store = new MessageQueueStore(root);
  await store.mutate("agent", {
    kind: "enqueue",
    operationId: "add",
    messageId: "message",
    text: "Inspect",
    attachments: [],
  });
  await store.claim("agent");
  await store.recover("agent");
  expect((await store.reconcileHistory("agent", [])).changed).toBe(false);
  const result = await store.reconcileHistory("agent", [
    {
      type: "timeline",
      provider: "codex",
      turnId: "turn",
      item: {
        type: "user_message",
        clientMessageId: "message",
        messageId: "native",
        text: "Provider-rendered prompt",
      },
    },
  ]);
  expect(result.changed).toBe(true);
  expect(result.snapshot.items).toEqual([]);
  const restarted = new MessageQueueStore(root);
  expect(await restarted.acceptedHistory("agent")).toMatchObject([
    { item: { id: "message", text: "Inspect" }, providerMessageId: "native", turnId: "turn" },
  ]);
});

it("prioritizes send now without resuming the queue and clears its intent on stop", async () => {
  const root = await mkdtemp(join(tmpdir(), "paseo-queue-send-now-"));
  roots.push(root);
  const store = new MessageQueueStore(root);
  for (const id of ["first", "selected"])
    await store.mutate("agent", {
      kind: "enqueue",
      operationId: id,
      messageId: id,
      text: id,
      attachments: [],
    });
  await store.pause("agent");
  const request = {
    kind: "send_now" as const,
    operationId: "send",
    messageId: "selected",
    expectedRevision: 0,
    expectedTurnId: "observed-turn",
  };
  const sent = await store.mutate("agent", request);
  expect(sent.paused).toBe(true);
  expect(sent.items.map((item) => item.id)).toEqual(["selected", "first"]);
  expect((await store.mutate("agent", request)).revision).toBe(sent.revision);
  const claimed = await store.claim("agent");
  expect(claimed?.sendNow).toEqual({ expectedTurnId: "observed-turn" });
  if (!claimed) throw new Error("Expected the selected message claim");
  await store.pause("agent");
  await store.release("agent", claimed);
  expect((await store.read("agent")).items[0].sendNow).toBeUndefined();
  expect(await store.claim("agent")).toBeNull();
});

it("preserves context-only queued messages across restart", async () => {
  const root = await mkdtemp(join(tmpdir(), "paseo-queue-context-"));
  roots.push(root);
  const store = new MessageQueueStore(root);
  const context = [
    {
      type: "text" as const,
      mimeType: "text/plain" as const,
      text: "Captured selection",
      title: "Selection",
    },
  ];
  await store.mutate("agent", {
    kind: "enqueue",
    operationId: "add",
    messageId: "message",
    text: "",
    context,
    attachments: [],
  });
  const restarted = new MessageQueueStore(root);
  expect((await restarted.read("agent")).items[0].context).toEqual(context);
});

it("serializes concurrent edits and does not resurrect a deleted message on retry", async () => {
  const root = await mkdtemp(join(tmpdir(), "paseo-queue-"));
  roots.push(root);
  const store = new MessageQueueStore(root);
  const enqueue = {
    kind: "enqueue" as const,
    operationId: "add",
    messageId: "message",
    text: "original",
    attachments: [],
  };
  await store.mutate("agent", enqueue);
  const edit = {
    kind: "edit" as const,
    messageId: "message",
    expectedRevision: 0,
    attachments: [],
  };
  const outcomes = await Promise.allSettled([
    store.mutate("agent", { ...edit, operationId: "edit-a", text: "first" }),
    store.mutate("agent", { ...edit, operationId: "edit-b", text: "second" }),
  ]);
  expect(outcomes[0].status).toBe("fulfilled");
  expect(outcomes[1]).toMatchObject({ status: "rejected", reason: { code: "revision_conflict" } });
  await store.mutate("agent", {
    kind: "delete",
    operationId: "delete",
    messageId: "message",
    expectedRevision: 1,
  });
  const restarted = new MessageQueueStore(root);
  expect((await restarted.mutate("agent", enqueue)).items).toEqual([]);
  await expect(
    restarted.mutate("agent", { ...enqueue, operationId: "new-add" }),
  ).rejects.toMatchObject({ code: "message_conflict" });
});

it("preserves acknowledged messages and enqueue receipts across restart", async () => {
  const root = await mkdtemp(join(tmpdir(), "paseo-queue-"));
  roots.push(root);
  const operation = {
    operationId: "op-1",
    kind: "enqueue" as const,
    messageId: "message-1",
    text: "Continue the investigation",
    attachments: [],
  };
  const store = new MessageQueueStore(root);
  const accepted = await store.mutate("agent-1", operation);
  const restarted = new MessageQueueStore(root);
  expect(await restarted.read("agent-1")).toEqual(accepted);
  expect(await restarted.mutate("agent-1", operation)).toEqual(accepted);
  expect(accepted.items).toHaveLength(1);
  await expect(
    restarted.mutate("agent-1", { ...operation, text: "different intent" }),
  ).rejects.toMatchObject({ code: "operation_conflict" });
});

it("persists a delivery claim and blocks retry after an ambiguous restart", async () => {
  const root = await mkdtemp(join(tmpdir(), "paseo-queue-"));
  roots.push(root);
  const store = new MessageQueueStore(root);
  await store.mutate("agent", {
    kind: "enqueue",
    operationId: "add",
    messageId: "message",
    text: "run once",
    attachments: [],
  });
  const attempt = await store.claim("agent");
  expect(attempt).toMatchObject({ id: "message", delivery: { status: "dispatching" } });
  expect(await store.claim("agent")).toBeNull();
  const restarted = new MessageQueueStore(root);
  const recovered = await restarted.recover("agent");
  expect(recovered.items[0].delivery).toMatchObject({ status: "uncertain" });
  expect(await restarted.claim("agent")).toBeNull();
  await expect(
    restarted.mutate("agent", {
      kind: "delete",
      operationId: "delete",
      messageId: "message",
      expectedRevision: recovered.items[0].revision,
    }),
  ).rejects.toMatchObject({ code: "delivery_conflict" });
});

it("retains accepted payload for timeline repair and rejects stale delivery results", async () => {
  const root = await mkdtemp(join(tmpdir(), "paseo-queue-"));
  roots.push(root);
  const store = new MessageQueueStore(root);
  await store.mutate("agent", {
    kind: "enqueue",
    operationId: "add",
    messageId: "message",
    text: "run once",
    attachments: [],
  });
  const item = await store.claim("agent");
  if (!item || item.delivery.status !== "dispatching")
    throw new Error("Expected a claimed message");
  await expect(
    store.settle({
      agentId: "agent",
      messageId: "message",
      attemptId: "wrong-attempt",
      outcome: { status: "accepted", turnId: "turn" },
    }),
  ).rejects.toMatchObject({ code: "delivery_conflict" });
  const restarted = new MessageQueueStore(root);
  await restarted.recover("agent");
  const accepted = await restarted.settle({
    agentId: "agent",
    messageId: "message",
    attemptId: item.delivery.attemptId,
    outcome: { status: "accepted", turnId: "turn" },
  });
  expect(accepted.items).toEqual([]);
  expect(await restarted.acceptedHistory("agent")).toMatchObject([
    { item: { id: "message", text: "run once" }, turnId: "turn" },
  ]);
  expect(await new MessageQueueStore(root).acceptedHistory("agent")).toHaveLength(1);
  expect(
    (
      await restarted.settle({
        agentId: "agent",
        messageId: "message",
        attemptId: item.delivery.attemptId,
        outcome: { status: "accepted", turnId: "turn" },
      })
    ).items,
  ).toEqual([]);
});

it("persists pause and order, and requires explicit resolution before retrying uncertain delivery", async () => {
  const root = await mkdtemp(join(tmpdir(), "paseo-queue-"));
  roots.push(root);
  const store = new MessageQueueStore(root);
  for (const id of ["a", "b"])
    await store.mutate("agent", {
      kind: "enqueue",
      operationId: `add-${id}`,
      messageId: id,
      text: id,
      attachments: [],
    });
  await store.mutate("agent", {
    kind: "reorder",
    operationId: "order",
    messageIds: ["b", "a"],
    expectedRevision: 2,
  });
  await store.mutate("agent", {
    kind: "pause",
    operationId: "pause",
    paused: true,
    expectedRevision: 3,
  });
  const restarted = new MessageQueueStore(root);
  expect(await restarted.claim("agent")).toBeNull();
  await restarted.mutate("agent", {
    kind: "pause",
    operationId: "resume",
    paused: false,
    expectedRevision: 4,
  });
  const first = await restarted.claim("agent");
  if (!first || first.delivery.status !== "dispatching") throw new Error("Expected claimed head");
  expect(first.id).toBe("b");
  const recovery = await restarted.recover("agent");
  await restarted.mutate("agent", {
    kind: "resolve",
    operationId: "retry",
    messageId: "b",
    expectedRevision: recovery.items[0].revision,
    action: "retry",
  });
  const second = await restarted.claim("agent");
  if (!second || second.delivery.status !== "dispatching") throw new Error("Expected retry");
  expect(second.delivery.attemptId).not.toBe(first.delivery.attemptId);
  await expect(
    restarted.settle({
      agentId: "agent",
      messageId: "b",
      attemptId: first.delivery.attemptId,
      outcome: { status: "accepted", turnId: "old" },
    }),
  ).rejects.toMatchObject({ code: "delivery_conflict" });
});

it("persists rewind suppression without erasing delivery receipts or earlier history", async () => {
  const root = await mkdtemp(join(tmpdir(), "paseo-queue-rewind-"));
  roots.push(root);
  const store = new MessageQueueStore(root);
  for (const id of ["earlier", "rewound"]) {
    await store.mutate("agent", {
      kind: "enqueue",
      operationId: id,
      messageId: id,
      text: id,
      attachments: [],
    });
    const item = await store.claim("agent");
    if (item?.delivery.status !== "dispatching") throw new Error("Expected claim");
    await store.settle({
      agentId: "agent",
      messageId: id,
      attemptId: item.delivery.attemptId,
      outcome: { status: "accepted", turnId: id },
    });
    await store.recordProviderMessageId({
      agentId: "agent",
      messageId: id,
      providerMessageId: `native-${id}`,
    });
  }
  await store.suppressHistoryRestoration("agent", ["native-rewound"]);
  const restarted = new MessageQueueStore(root);
  const history = await restarted.acceptedHistory("agent");
  expect(history[0].restoreMissing).toBeUndefined();
  expect(history[1].restoreMissing).toBe(false);
  await restarted.mutate("agent", {
    kind: "enqueue",
    operationId: "rewound",
    messageId: "rewound",
    text: "rewound",
    attachments: [],
  });
  expect((await restarted.read("agent")).items).toEqual([]);
});

it("retains an uncertain dispatch behind restart readiness without replay or idle admission", async () => {
  const root = await mkdtemp(join(tmpdir(), "paseo-queue-restart-uncertain-"));
  roots.push(root);
  const store = new MessageQueueStore(root);
  await store.mutate("agent", {
    kind: "enqueue",
    operationId: "enqueue",
    messageId: "message",
    text: "Existing work",
    attachments: [],
  });
  expect(await store.claim("agent")).not.toBeNull();
  const owner = "8eebd9f4-90f5-4f69-a5ce-6db9891642f2";
  await store.captureRestartContinuation("agent", "request", owner);
  const reopened = new MessageQueueStore(root);
  await reopened.recover("agent");
  expect(await reopened.withIdleQueue("agent", async () => "unexpected")).toBeNull();
  expect(await reopened.claim("agent")).toBeNull();
  const replacement = "b15ea011-654a-48b1-85d4-ea05c46e8946";
  // A replacement lifetime recaptures the same held cause without claiming its owner.
  await reopened.captureRestartContinuation("agent", "request", replacement);
  expect(await reopened.restartContinuation("agent")).toMatchObject({ owner, phase: "held" });
  await expect(reopened.captureRestartContinuation("agent", "other", replacement)).rejects.toThrow(
    "Another restart",
  );
  // A replacement lifetime may cancel the dead owner's cause; that only releases admission.
  const release = { requestId: "request", owner: replacement, keepContinuation: false };
  await reopened.releaseRestartContinuation("agent", { ...release, outcome: "cancelled" });
  await reopened.releaseRestartContinuation("agent", { ...release, outcome: "ready" });
  expect((await reopened.read("agent")).items[0].delivery.status).toBe("uncertain");
  expect(await reopened.claim("agent")).toBeNull();
  await reopened.captureRestartContinuation("agent", "request", owner);
  expect(await reopened.restartContinuation("agent")).toMatchObject({
    phase: "cancelled",
    requestId: "request",
  });
});

it.each([
  ["same-lifetime cancellation", "cancelled", true, false, 0],
  ["steered same-lifetime cancellation", "cancelled", true, true, 1],
  ["replacement cancellation", "cancelled", false, false, 1],
  ["same-lifetime readiness", "ready", true, false, 1],
] as const)(
  "%s keeps or drops the queued continuation nudge",
  async (_case, outcome, sameOwner, keepContinuation, remaining) => {
    const root = await mkdtemp(join(tmpdir(), "paseo-queue-restart-nudge-"));
    roots.push(root);
    const store = new MessageQueueStore(root);
    const owner = "8eebd9f4-90f5-4f69-a5ce-6db9891642f2";
    await store.captureRestartContinuation("agent", "request", owner);
    await store.mutate("agent", {
      kind: "enqueue",
      operationId: "restart-request-agent",
      messageId: "restart-request-agent",
      text: "Continue the work you saved",
      attachments: [],
    });
    await store.releaseRestartContinuation("agent", {
      requestId: "request",
      owner: sameOwner ? owner : "b15ea011-654a-48b1-85d4-ea05c46e8946",
      outcome,
      keepContinuation,
    });
    expect((await store.read("agent")).items).toHaveLength(remaining);
    expect(await store.restartContinuation("agent")).toMatchObject({ phase: outcome });
  },
);

it("requeues an unproductive quota-rejected message at the head with a fresh retry clientMessageId", async () => {
  const root = await mkdtemp(join(tmpdir(), "paseo-queue-quota-requeue-"));
  roots.push(root);
  const store = new MessageQueueStore(root);
  await store.mutate("agent", {
    kind: "enqueue",
    operationId: "op-1",
    messageId: "msg-1",
    text: "First prompt",
    attachments: [],
  });
  await store.mutate("agent", {
    kind: "enqueue",
    operationId: "op-2",
    messageId: "msg-2",
    text: "Second prompt",
    attachments: [],
  });
  await store.mutate("agent", {
    kind: "send_now",
    operationId: "op-now",
    messageId: "msg-1",
    expectedRevision: 0,
    expectedTurnId: null,
  });

  expect(await store.dispatchClientMessageId("agent", "msg-1")).toBe("msg-1");
  const claimed = await store.claim("agent");
  if (!claimed || claimed.delivery.status !== "dispatching") throw new Error("expected claim");
  const attemptId = claimed.delivery.attemptId;
  await store.settle({
    agentId: "agent",
    messageId: "msg-1",
    attemptId,
    outcome: { status: "accepted", turnId: "turn-1" },
  });
  await store.recordProviderMessageId({
    agentId: "agent",
    messageId: "msg-1",
    providerMessageId: "native-1",
  });

  const requeued = await store.requeueQuotaRejected({
    agentId: "agent",
    messageId: "msg-1",
    attemptId,
  });
  expect(requeued?.items.map((item) => item.id)).toEqual(["msg-1", "msg-2"]);
  expect(requeued?.items[0]?.sendNow).toBeUndefined();
  expect(requeued?.items[0]?.delivery).toEqual({ status: "queued" });
  expect(await store.acceptedHistory("agent")).toEqual([]);
  expect(await store.dispatchClientMessageId("agent", "msg-1")).toBe("msg-1:retry:1");

  // Idempotent if called twice for the same attemptId.
  expect(
    await store.requeueQuotaRejected({ agentId: "agent", messageId: "msg-1", attemptId }),
  ).toBeNull();

  // Retry acceptance can record provider identity via the retry clientMessageId and reconciles uncertain retries.
  const retryClaim = await store.claim("agent");
  if (!retryClaim || retryClaim.delivery.status !== "dispatching")
    throw new Error("expected retry claim");
  await new Promise((resolve) => setTimeout(resolve, 2));
  const reopened = new MessageQueueStore(root);
  await reopened.recover("agent");
  const reconciled = await reopened.reconcileHistory("agent", [
    {
      type: "timeline",
      provider: "codex",
      turnId: "turn-retry-1",
      timestamp: new Date().toISOString(),
      item: {
        type: "user_message",
        messageId: "native-retry-1",
        clientMessageId: "msg-1:retry:1",
        text: "First prompt",
      },
    },
  ]);
  expect(reconciled.changed).toBe(true);
  expect(reconciled.snapshot.items.map((item) => item.id)).toEqual(["msg-2"]);
  expect(await reopened.acceptedHistory("agent")).toMatchObject([
    {
      item: { id: "msg-1" },
      turnId: "turn-retry-1",
      providerMessageId: "native-retry-1",
      clientMessageId: "msg-1:retry:1",
    },
  ]);

  // Refuses requeueQuotaRejected without corrupting record if 100 other items are already queued.
  const fullStore = new MessageQueueStore(root);
  for (let i = 0; i < 100; i += 1) {
    await fullStore.mutate("full-agent", {
      kind: "enqueue",
      operationId: `op-${i}`,
      messageId: `item-${i}`,
      text: `Prompt ${i}`,
      attachments: [],
    });
  }
  const fullClaim = await fullStore.claim("full-agent");
  if (!fullClaim || fullClaim.delivery.status !== "dispatching") throw new Error("expected claim");
  await fullStore.settle({
    agentId: "full-agent",
    messageId: fullClaim.id,
    attemptId: fullClaim.delivery.attemptId,
    outcome: { status: "accepted", turnId: "turn-full" },
  });
  await fullStore.mutate("full-agent", {
    kind: "enqueue",
    operationId: "op-fill",
    messageId: "item-100",
    text: "Prompt 100",
    attachments: [],
  });
  expect(
    await fullStore.requeueQuotaRejected({
      agentId: "full-agent",
      messageId: fullClaim.id,
      attemptId: fullClaim.delivery.attemptId,
    }),
  ).toBeNull();
  const persisted = await fullStore.read("full-agent");
  expect(persisted.items).toHaveLength(100);
});

it("keeps a prioritized restart continuation behind a claimed or explicitly expedited message", async () => {
  const root = await mkdtemp(join(tmpdir(), "paseo-queue-front-"));
  roots.push(root);
  const store = new MessageQueueStore(root);
  for (const id of ["in-flight", "queued-later"]) {
    await store.mutate("agent-2", {
      kind: "enqueue",
      operationId: id,
      messageId: id,
      text: id,
      attachments: [],
    });
  }
  const claimed = await store.claim("agent-2");
  expect(claimed?.id).toBe("in-flight");
  await store.mutate(
    "agent-2",
    {
      kind: "enqueue",
      operationId: "restart-3",
      messageId: "restart-3",
      text: "Resume after restart",
      attachments: [],
    },
    undefined,
    { insertAtFront: true },
  );
  expect((await store.read("agent-2")).items.map((item) => item.id)).toEqual([
    "in-flight",
    "restart-3",
    "queued-later",
  ]);

  // An explicit send_now item at index 0 also stays ahead of a restart continuation.

  for (const id of ["later-1", "urgent"]) {
    await store.mutate("agent-3", {
      kind: "enqueue",
      operationId: id,
      messageId: id,
      text: id,
      attachments: [],
    });
  }
  await store.mutate("agent-3", {
    kind: "send_now",
    operationId: "send-urgent",
    messageId: "urgent",
    expectedRevision: 0,
    expectedTurnId: "turn-1",
  });
  await store.mutate(
    "agent-3",
    {
      kind: "enqueue",
      operationId: "restart-4",
      messageId: "restart-4",
      text: "Resume after restart",
      attachments: [],
    },
    undefined,
    { insertAtFront: true },
  );
  expect((await store.read("agent-3")).items.map((item) => item.id)).toEqual([
    "urgent",
    "restart-4",
    "later-1",
  ]);
});

async function reviewQueueFixture(count: number) {
  const root = await mkdtemp(join(tmpdir(), "paseo-queue-review-"));
  roots.push(root);
  const store = new MessageQueueStore(root);
  for (let index = 1; index <= count; index += 1) {
    await store.mutate(
      "agent",
      {
        kind: "enqueue",
        operationId: `add-${index}`,
        messageId: `m${index}`,
        text: `Message ${index}`,
        attachments: [],
      },
      undefined,
      { composed: true },
    );
  }
  const gate = { provider: "codex", profileId: "work", turnId: "turn-1" };
  const enable = async () =>
    store.mutate(
      "agent",
      {
        kind: "set_review",
        operationId: `review-${Math.random()}`,
        enabled: true,
        expectedRevision: (await store.read("agent")).revision,
      },
      undefined,
      { reviewScope: { provider: "codex", profileId: "work" } },
    );
  return { root, store, gate, enable };
}

it.each([36, 100])(
  "queue review is off until enabled, shows bounded excerpts of %i messages and takes one without moving the rest",
  async (count) => {
    const { root, store, gate, enable } = await reviewQueueFixture(count);
    expect(await store.reviewQueue("agent", gate)).toEqual({
      available: false,
      reason: "Queue review is off for this thread.",
    });
    await expect(
      store.pickup("agent", { messageId: "m30", reason: "Relevant", gate }),
    ).rejects.toMatchObject({ code: "delivery_conflict" });

    await enable();
    // Not shown yet: an agent cannot take a message it has not reviewed.
    await expect(
      store.pickup("agent", { messageId: "m30", reason: "Relevant", gate }),
    ).rejects.toMatchObject({ code: "revision_conflict" });

    const review = await store.reviewQueue("agent", gate);
    if (!review.available) throw new Error(review.reason);
    expect(review.messages).toHaveLength(20);
    expect(review.more).toBe(count - 20);
    expect(review.messages[0]).toMatchObject({ id: "m1", position: 1, excerpt: "Message 1" });
    // Beyond the bound: never shown, so it cannot be taken either.
    await expect(
      store.pickup("agent", { messageId: "m30", reason: "Relevant", gate }),
    ).rejects.toMatchObject({ code: "revision_conflict" });
    await expect(
      store.pickup("agent", { messageId: "m7", reason: "  ", gate }),
    ).rejects.toMatchObject({ code: "missing" });

    const taken = await store.pickup("agent", {
      messageId: "m7",
      reason: "It corrects the file I am editing now.",
      gate,
    });
    expect(taken.item.text).toBe("Message 7");
    const expectedOrder = Array.from({ length: count }, (_, index) => `m${index + 1}`).filter(
      (id) => id !== "m7",
    );
    // The receipt and the order survive a restart, and the taken message is history, not queue.
    const restarted = new MessageQueueStore(root);
    const snapshot = await restarted.recover("agent");
    expect(snapshot.items.map((item) => item.id)).toEqual(expectedOrder);
    expect(snapshot.review?.pickups).toEqual([
      expect.objectContaining({
        messageId: "m7",
        reason: "It corrects the file I am editing now.",
        turnId: "turn-1",
      }),
    ]);
    expect((await restarted.acceptedHistory("agent")).map((entry) => entry.item.id)).toEqual([
      "m7",
    ]);
    // Taken once: neither a second pickup nor ordinary delivery can send it again.
    await expect(
      restarted.pickup("agent", { messageId: "m7", reason: "Again", gate }),
    ).rejects.toMatchObject({ code: "missing" });
    expect((await restarted.claim("agent"))?.id).toBe("m1");

    // A restart leaves that delivery uncertain. It stays where it is for the owner to resolve,
    // is not offered for review, and does not stop a later message from being taken.
    const afterCrash = new MessageQueueStore(root);
    expect((await afterCrash.recover("agent")).items[0]?.delivery.status).toBe("uncertain");
    const again = await afterCrash.reviewQueue("agent", gate);
    if (!again.available) throw new Error(again.reason);
    expect(again.messages[0]).toMatchObject({ id: "m2", position: 2 });
    await afterCrash.pickup("agent", { messageId: "m2", reason: "Relevant", gate });
    expect((await afterCrash.read("agent")).items.map((item) => item.id)).toEqual(
      expectedOrder.filter((id) => id !== "m2"),
    );
  },
);

it("a message the agent cannot act on as text, or whose turn Send now is ending, is not taken", async () => {
  const { store, gate, enable } = await reviewQueueFixture(1);
  const long = "é".repeat(4001);
  for (const [id, text] of [
    ["command", " /compact"],
    ["long", long],
  ])
    await store.mutate(
      "agent",
      { kind: "enqueue", operationId: id!, messageId: id!, text: text!, attachments: [] },
      undefined,
      { composed: true },
    );
  await enable();
  const review = await store.reviewQueue("agent", gate);
  // A long message can be read ahead, with the reason it cannot be taken. A command is withheld.
  expect(review).toMatchObject({
    messages: [{ id: "m1" }, { id: "long", notTakeable: expect.stringMatching(/too long/i) }],
    withheld: 1,
  });
  const take = (messageId: string) =>
    store.pickup("agent", { messageId, reason: "Relevant", gate });
  await expect(take("command")).rejects.toMatchObject({ code: "delivery_conflict" });
  await expect(take("long")).rejects.toThrow(/too long/i);

  await store.mutate("agent", {
    kind: "send_now",
    operationId: "now",
    messageId: "long",
    expectedRevision: 0,
    expectedTurnId: "turn-1",
  });
  await expect(take("m1")).rejects.toMatchObject({ code: "delivery_conflict" });
  expect((await store.reviewQueue("agent", gate)).available).toBe(false);
  expect((await store.read("agent")).items.map((item) => item.id)).toEqual([
    "long",
    "m1",
    "command",
  ]);
});

it("queue review withholds private, edited, uncomposed and attached messages and stops on pause or a switch", async () => {
  const { store, gate, enable } = await reviewQueueFixture(4);
  await store.mutate("agent", {
    kind: "enqueue",
    operationId: "add-feedback",
    messageId: "feedback",
    text: "Preview feedback, not typed in the composer",
    attachments: [],
  });
  await enable();
  await store.mutate("agent", {
    kind: "set_private",
    operationId: "private-2",
    messageId: "m2",
    expectedRevision: 0,
    private: true,
  });
  const shown = async () => {
    const review = await store.reviewQueue("agent", gate);
    return review.available ? review.messages.map((message) => message.id) : review.reason;
  };
  expect(await shown()).toEqual(["m1", "m3", "m4"]);

  // An edit after review: the reviewed revision can no longer be taken.
  await store.mutate(
    "agent",
    {
      kind: "edit",
      operationId: "edit-3",
      messageId: "m3",
      expectedRevision: 0,
      text: "Message 3, changed",
      attachments: [],
    },
    undefined,
    { composed: true },
  );
  await expect(
    store.pickup("agent", { messageId: "m3", reason: "Relevant", gate }),
  ).rejects.toMatchObject({ code: "revision_conflict" });
  // A private or uncomposed message stays out even when named directly.
  for (const messageId of ["m2", "feedback"]) {
    await expect(
      store.pickup("agent", { messageId, reason: "Relevant", gate }),
    ).rejects.toMatchObject({ code: "delivery_conflict" });
  }
  // A message being edited in the app is withheld until the editor lets go.
  await store.mutate("agent", {
    kind: "hold_edit",
    operationId: "hold-4",
    messageId: "m4",
    expectedRevision: 0,
    holderId: "editor",
  });
  expect(await shown()).toEqual(["m1", "m3"]);

  // Another account, an idle thread, a pause and a waiting switch each close review entirely.
  for (const other of [
    { ...gate, profileId: "personal" },
    { ...gate, provider: "claude" },
    { ...gate, turnId: null },
  ]) {
    expect((await store.reviewQueue("agent", other)).available).toBe(false);
    await expect(
      store.pickup("agent", { messageId: "m1", reason: "Relevant", gate: other }),
    ).rejects.toMatchObject({ code: "delivery_conflict" });
  }
  await store.setProfileSwitch("agent", { id: "switch", provider: "claude" });
  expect(await shown()).toMatch(/profile switch/);
  await store.setProfileSwitch("agent", undefined);
  await store.pause("agent");
  expect(await shown()).toMatch(/paused/);
  await expect(
    store.pickup("agent", { messageId: "m1", reason: "Relevant", gate }),
  ).rejects.toMatchObject({ code: "delivery_conflict" });
  // Nothing left the queue through any refusal.
  expect((await store.read("agent")).items.map((item) => item.id)).toEqual([
    "m1",
    "m2",
    "m3",
    "m4",
    "feedback",
  ]);
});

it("reads only a proven plain delete as removed, and a late delete misses the replacement", async () => {
  const root = await mkdtemp(join(tmpdir(), "paseo-queue-removed-"));
  roots.push(root);
  const store = new MessageQueueStore(root);
  const add = (messageId: string, operationId = messageId, fromQueue = false) =>
    store.mutate(
      "agent",
      { kind: "enqueue", operationId, messageId, text: messageId, attachments: [] },
      undefined,
      fromQueue ? { revisionFromQueue: true } : undefined,
    );
  const revisionOf = async (messageId: string) =>
    (await store.read("agent")).items.find((item) => item.id === messageId)!.revision;

  // Discarded after an unconfirmed attempt: it may have arrived, so it is never "removed".
  await add("discarded");
  await store.claim("agent");
  await store.recover("agent");
  await store.mutate("agent", {
    kind: "resolve",
    operationId: "discard",
    messageId: "discarded",
    expectedRevision: await revisionOf("discarded"),
    action: "discard",
  });
  expect(await store.removedMessage("agent", "discarded")).toBeNull();
  // The same in a file from before discards were recorded, where only the receipt can tell.
  const file = (await readdir(root)).find((name) => name.endsWith(".json"));
  const { resolved, ...older } = JSON.parse(await readFile(join(root, file!), "utf8"));
  expect(resolved).toEqual(["discarded"]);
  await writeFile(join(root, file!), JSON.stringify(older));
  expect(await new MessageQueueStore(root).removedMessage("agent", "discarded")).toBeNull();

  // Deleted while plainly queued, in a file from before removals were recorded: the receipt
  // proves it, and the time is saved so a second read reports the same removal.
  await add("legacy");
  await store.mutate("agent", {
    kind: "delete",
    operationId: "drop-legacy",
    messageId: "legacy",
    expectedRevision: 0,
  });
  const legacy = await store.removedMessage("agent", "legacy");
  expect(legacy).not.toBeNull();
  expect(await new MessageQueueStore(root).removedMessage("agent", "legacy")).toEqual(legacy);

  // A recorded delete keeps the ID used until the sender clears it, so nothing can queue the
  // deleted message again in between.
  await add("answer", "answer", true);
  const lateDelete = {
    kind: "delete" as const,
    operationId: "phone-delete",
    messageId: "answer",
    expectedRevision: await revisionOf("answer"),
  };
  await store.mutate("agent", { ...lateDelete, operationId: "desktop-delete" }, undefined, {
    recordRemoval: true,
  });
  await expect(add("answer", "answer-again", true)).rejects.toMatchObject({
    code: "message_conflict",
  });
  await store.clearRemovedMessage("agent", "answer");

  // The replacement uses the same ID. A delete saved on a second device for the old message
  // names a revision the replacement never had, so it cannot remove the new answer.
  await add("answer", "answer", true);
  await expect(
    store.mutate("agent", lateDelete, undefined, { recordRemoval: true }),
  ).rejects.toMatchObject({ code: "revision_conflict" });
  expect((await store.read("agent")).items.map((item) => item.id)).toEqual(["answer"]);
  expect(await store.removedMessage("agent", "answer")).toBeNull();
});
