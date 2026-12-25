import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pino from "pino";
import { expect, it, vi } from "vitest";
import type { AgentManager } from "../agent/agent-manager.js";
import type { AgentStorage } from "../agent/agent-storage.js";
import type { QueueSnapshot } from "@getpaseo/protocol/message-queue";
import { QueueAttachmentStore } from "./attachments.js";
import { MessageQueueStore } from "./store.js";
import { createAgentQueueDelivery } from "./agent-delivery.js";
import { MessageQueueService } from "./service.js";
import {
  pauseGoalForQueue,
  resumeGoalAfterQueue,
  type QueueGoalHold,
  type QueueGoalPort,
} from "./goal-hold.js";
import type { AgentGoal } from "@getpaseo/protocol/agent-goals";

it("shares committed changes across subscribers and preserves the queue after they close", async () => {
  const root = await mkdtemp(join(tmpdir(), "paseo-queue-service-"));
  try {
    const service = new MessageQueueService(
      new MessageQueueStore(root),
      new QueueAttachmentStore(root),
    );
    const first: QueueSnapshot[] = [];
    const second: QueueSnapshot[] = [];
    const closeFirst = service.subscribe("agent", (snapshot) => first.push(snapshot));
    const closeSecond = service.subscribe("agent", (snapshot) => second.push(snapshot));
    await service.mutate("agent", {
      kind: "enqueue",
      operationId: "add",
      messageId: "message",
      text: "continue",
      attachments: [],
    });
    expect(first).toHaveLength(1);
    expect(second).toEqual(first);
    closeFirst();
    closeSecond();
    const restarted = new MessageQueueService(
      new MessageQueueStore(root),
      new QueueAttachmentStore(root),
    );
    expect((await restarted.read("agent")).items).toMatchObject([
      { id: "message", text: "continue" },
    ]);
    await restarted.mutate("agent", {
      kind: "edit",
      operationId: "edit",
      messageId: "message",
      expectedRevision: 0,
      text: "new content",
      attachments: [],
    });
    expect(first).toHaveLength(1);
    expect(second).toHaveLength(1);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it("reconciles unfinished delivery before exposing a restarted queue", async () => {
  const root = await mkdtemp(join(tmpdir(), "paseo-queue-recovery-"));
  try {
    const store = new MessageQueueStore(root);
    await store.mutate("agent", {
      kind: "enqueue",
      operationId: "add",
      messageId: "message",
      text: "continue",
      attachments: [],
    });
    await store.claim("agent");
    const restarted = new MessageQueueService(
      new MessageQueueStore(root),
      new QueueAttachmentStore(root),
    );
    expect((await restarted.read("agent")).items[0].delivery.status).toBe("uncertain");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it("retries and clears an empty queue's persisted completion error", async () => {
  const root = await mkdtemp(join(tmpdir(), "paseo-queue-completion-retry-"));
  const store = new MessageQueueStore(root);
  const service = new MessageQueueService(store, new QueueAttachmentStore(root));
  try {
    await store.setDeliveryError("agent", "Goal confirmation pending");
    let blocked = true;
    let observedBlock = false;
    await service.startDelivery({
      prepare: async () => true,
      load: async (item) => item.text,
      start: () => null,
      complete: async () => {
        if (blocked) throw new Error("Goal confirmation pending");
      },
      failed: () => {
        observedBlock = true;
      },
    });
    await expect.poll(() => observedBlock).toBe(true);
    expect((await service.read("agent")).deliveryError).toBe("Goal confirmation pending");
    blocked = false;
    const snapshot = await service.read("agent");
    await service.mutate("agent", {
      kind: "pause",
      operationId: "retry",
      paused: false,
      expectedRevision: snapshot.revision,
    });
    await expect.poll(async () => (await service.read("agent")).deliveryError).toBeUndefined();
  } finally {
    service.close();
    await rm(root, { recursive: true, force: true });
  }
});

it.each(["queue pause", "lifecycle suspension"] as const)(
  "%s during native goal suspension preserves the correct continuation owner",
  async (action) => {
    const root = await mkdtemp(join(tmpdir(), "paseo-queue-goal-race-"));
    const store = new MessageQueueStore(root);
    const service = new MessageQueueService(store, new QueueAttachmentStore(root));
    let hold: QueueGoalHold | undefined;
    let goal: AgentGoal = {
      threadId: "thread",
      objective: "Finish",
      status: "active",
      tokenBudget: null,
      tokensUsed: 0,
      timeUsedSeconds: 0,
      createdAt: 1,
      updatedAt: 1,
    };
    let releasePause!: () => void;
    const pausePending = new Promise<void>((resolve) => {
      releasePause = resolve;
    });
    let enteredPause!: () => void;
    const pauseEntered = new Promise<void>((resolve) => {
      enteredPause = resolve;
    });
    let starts = 0;
    const errors: unknown[] = [];
    const read: QueueGoalPort["read"] = async () => ({
      status: "ready",
      goal,
      observedAt: new Date(0).toISOString(),
    });
    const base = {
      hold: () => hold,
      persist: async (value: QueueGoalHold | undefined) => {
        hold = value;
      },
      read,
      set: async (status: "active" | "paused" | "blocked") => {
        if (status === "blocked") {
          enteredPause();
          await pausePending;
        }
        goal = { ...goal, status, updatedAt: goal.updatedAt + 1 };
        return read();
      },
    };
    try {
      await service.mutate("agent", {
        kind: "enqueue",
        operationId: "enqueue",
        messageId: "message",
        text: "Inspect",
        attachments: [],
      });
      await service.startDelivery({
        needsCompletion: () => !!hold,
        abandonGoal: async () => {
          hold = undefined;
        },
        prepare: async (_id, _item, canStart, canHoldGoal = canStart) => {
          await pauseGoalForQueue({
            ...base,
            canPause: canHoldGoal,
            mayResume: async () => false,
            mayRemainActive: async () => false,
          });
          return canStart();
        },
        complete: async (_id, allowed, canContinue = () => true) => {
          await resumeGoalAfterQueue({
            ...base,
            canPause: canContinue,
            mayResume: allowed,
            mayRemainActive: allowed,
          });
        },
        load: async (item) => item.text,
        start: () => {
          starts++;
          return null;
        },
        failed: (error) => {
          errors.push(error);
        },
      });
      await pauseEntered;
      if (action === "lifecycle suspension") await service.pause("agent");
      else
        await service.mutate("agent", {
          kind: "pause",
          operationId: "pause",
          paused: true,
          expectedRevision: (await service.read("agent")).revision,
        });
      releasePause();
      await expect
        .poll(
          () =>
            hold === undefined && goal.status === (action === "queue pause" ? "active" : "blocked"),
        )
        .toBe(true);
      expect(starts).toBe(0);
      expect((await service.read("agent")).items).toMatchObject([
        { id: "message", delivery: { status: "queued" } },
      ]);
      expect((await service.read("agent")).paused).toBe(true);
      expect(errors).toEqual([]);
    } finally {
      releasePause();
      service.close();
      await rm(root, { recursive: true, force: true });
    }
  },
);

it("allows goal continuation after restarting with a paused nonempty queue", async () => {
  const root = await mkdtemp(join(tmpdir(), "paseo-paused-goal-restart-"));
  const store = new MessageQueueStore(root);
  const service = new MessageQueueService(
    new MessageQueueStore(root),
    new QueueAttachmentStore(root),
  );
  try {
    const queued = await store.mutate("agent", {
      kind: "enqueue",
      operationId: "add",
      messageId: "message",
      text: "Later",
      attachments: [],
    });
    await store.mutate("agent", {
      kind: "pause",
      operationId: "pause",
      paused: true,
      expectedRevision: queued.revision,
    });
    let canResume = false;
    let starts = 0;
    await service.startDelivery({
      prepare: async () => true,
      load: async (item) => item.text,
      start: () => {
        starts++;
        return null;
      },
      complete: async (_agent, eligible, canContinue) => {
        canResume = !!canContinue?.() && (await eligible());
      },
      failed: (error) => {
        throw error;
      },
    });
    await expect.poll(() => canResume).toBe(true);
    expect(starts).toBe(0);
    expect((await service.read("agent")).items).toHaveLength(1);
  } finally {
    service.close();
    await rm(root, { recursive: true, force: true });
  }
});

it("recovers held goals without a stored message queue after daemon replacement", async () => {
  const root = await mkdtemp(join(tmpdir(), "paseo-held-goal-recovery-"));
  const service = new MessageQueueService(
    new MessageQueueStore(root),
    new QueueAttachmentStore(root),
  );
  const recovered: string[] = [];
  try {
    await service.startDelivery({
      recoveryAgentIds: async () => ["held-goal"],
      prepare: async () => true,
      load: async (item) => item.text,
      start: () => null,
      complete: async (id, eligible) => {
        if (await eligible()) recovered.push(id);
      },
      failed: (error) => {
        throw error;
      },
    });
    await expect.poll(() => recovered).toEqual(["held-goal"]);
  } finally {
    service.close();
    await rm(root, { recursive: true, force: true });
  }
});

it("queues one usage-limit continuation, survives restart and leaves paused queues alone", async () => {
  const root = await mkdtemp(join(tmpdir(), "paseo-usage-limit-continuation-"));
  const service = new MessageQueueService(
    new MessageQueueStore(root),
    new QueueAttachmentStore(root),
  );
  try {
    expect(await service.queueUsageLimitContinuation("thread", "stop-0", "Continue.")).toBe(
      "queued",
    );
    // Queued work already continues the thread, so a second release adds nothing.
    expect(await service.queueUsageLimitContinuation("thread", "stop-1", "Continue.")).toBe(
      "existing",
    );
    await service.pause("paused-thread");
    expect(await service.queueUsageLimitContinuation("paused-thread", "stop-0", "Continue.")).toBe(
      "paused",
    );
    service.close();
    const recovered = new MessageQueueService(
      new MessageQueueStore(root),
      new QueueAttachmentStore(root),
    );
    expect((await recovered.read("thread")).items.map((item) => item.text)).toEqual(["Continue."]);
    expect((await recovered.read("paused-thread")).items).toHaveLength(0);
    recovered.close();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it("persists one restart continuation and respects a manually paused queue", async () => {
  const root = await mkdtemp(join(tmpdir(), "paseo-restart-continuation-"));
  const service = new MessageQueueService(
    new MessageQueueStore(root),
    new QueueAttachmentStore(root),
  );
  try {
    await service.queueRestartContinuation("thread", "restart");
    await service.queueRestartContinuation("thread", "restart");
    await service.pause("paused-thread");
    await service.queueRestartContinuation("paused-thread", "restart");
    // A turn an installation stopped: its continuation is reworded, twice without conflict; an
    // agent with other queued work gets one at the front; a paused queue promises nothing.
    const stopped = () => service.queueStoppedRestartContinuation("thread", "restart");
    expect([await stopped(), await stopped()]).toEqual(["queued", "queued"]);
    await service.queueOwnerMessage("busy-thread", "earlier", "Earlier work");
    expect(await service.queueStoppedRestartContinuation("busy-thread", "restart")).toBe("queued");
    expect((await service.read("busy-thread")).items.map((item) => item.id)).toEqual([
      "restart-restart-busy-thread",
      "earlier",
    ]);
    expect(await service.queueStoppedRestartContinuation("paused-thread", "restart")).toBe(
      "paused",
    );
    expect((await service.read("thread")).items[0]?.text).toContain("stopped for an installation");
    service.close();
    const recovered = new MessageQueueService(
      new MessageQueueStore(root),
      new QueueAttachmentStore(root),
    );
    expect((await recovered.read("thread")).items).toHaveLength(1);
    expect((await recovered.read("paused-thread")).items).toHaveLength(0);
    const attempted: string[] = [];
    let held = true;
    await recovered.startDelivery({
      canStartWork: () => !held,
      prepare: async () => true,
      load: async (item) => item.text,
      start: (id) => {
        attempted.push(id);
        return null;
      },
      failed: (error) => {
        throw error;
      },
    });
    expect(attempted).toEqual([]);
    held = false;
    recovered.wake("thread");
    await expect.poll(() => attempted).toEqual(["thread"]);
    // A start that returns no run hands the item back; let that write land before cleanup.
    await expect
      .poll(async () => (await recovered.read("thread")).items[0]?.delivery.status)
      .toBe("queued");
    recovered.close();
  } finally {
    service.close();
    await rm(root, { recursive: true, force: true });
  }
});

it.each(["pause", "enqueue", "restart hold", "close"] as const)(
  "withdraws automatic review admission when %s arrives during preparation",
  async (action) => {
    const root = await mkdtemp(join(tmpdir(), "paseo-review-race-"));
    const service = new MessageQueueService(
      new MessageQueueStore(root),
      new QueueAttachmentStore(root),
    );
    try {
      const entered = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      const admission = service.withIdleQueue("agent", async (canStart) => {
        expect(canStart()).toBe(true);
        entered.resolve();
        await release.promise;
        return canStart();
      });
      await entered.promise;
      let mutation: Promise<unknown>;
      if (action === "pause") mutation = service.pause("agent");
      else if (action === "restart hold")
        mutation = service.captureRestartContinuation("agent", "exact-restart");
      else if (action === "enqueue")
        mutation = service.mutate("agent", {
          kind: "enqueue",
          operationId: "owner-add",
          messageId: "owner-message",
          text: "Keep this owner message",
          attachments: [],
        });
      else {
        service.close();
        mutation = Promise.resolve();
      }
      release.resolve();
      expect(await admission).toBe(false);
      await mutation;
      expect(await service.withIdleQueue("agent", async () => "started")).toBe(null);
      if (action === "restart hold") {
        expect(await service.restartContinuationHeld("agent")).toBe(true);
        await service.releaseRestartContinuation("unrelated-restart", "cancelled");
        expect(await service.restartContinuationHeld("agent")).toBe(true);
        await service.releaseRestartContinuation("exact-restart", "cancelled");
        expect(await service.withIdleQueue("agent", async () => "started")).toBe("started");
      }
      if (action === "enqueue") {
        expect((await service.read("agent")).items).toMatchObject([
          { id: "owner-message", text: "Keep this owner message" },
        ]);
      }
    } finally {
      service.close();
      await rm(root, { recursive: true, force: true });
    }
  },
);

it("holds automatic review while an empty queue has an unresolved delivery error", async () => {
  const root = await mkdtemp(join(tmpdir(), "paseo-review-error-"));
  const store = new MessageQueueStore(root);
  const service = new MessageQueueService(store, new QueueAttachmentStore(root));
  try {
    await service.initialize();
    await store.setDeliveryError("agent", "Delivery confirmation unresolved");
    expect(await service.withIdleQueue("agent", async () => "started")).toBe(null);
    expect((await service.read("agent")).deliveryError).toBe("Delivery confirmation unresolved");
  } finally {
    service.close();
    await rm(root, { recursive: true, force: true });
  }
});

it.each(["ready", "cancelled"] as const)(
  "holds persisted restart continuation until a replacement releases its exact cause as %s",
  async (outcome) => {
    const root = await mkdtemp(join(tmpdir(), "paseo-restart-release-"));
    const original = new MessageQueueService(
      new MessageQueueStore(root),
      new QueueAttachmentStore(root),
    );
    let recovered: MessageQueueService | undefined;
    try {
      await original.captureRestartContinuation("agent", "restart");
      await original.queueRestartContinuation("agent", "restart");
      original.close();
      recovered = new MessageQueueService(
        new MessageQueueStore(root),
        new QueueAttachmentStore(root),
      );
      const received: string[] = [];
      await recovered.startDelivery({
        prepare: async () => true,
        load: async (item) => item.text,
        start: (_agentId, item) =>
          (async function* () {
            received.push(item.id);
            yield { type: "turn_started", provider: "codex", turnId: "resumed" };
          })(),
        failed: (error) => {
          throw error;
        },
      });
      expect(await recovered.releaseRestartContinuation("other", "ready")).toBe(true);
      expect(received).toEqual([]);
      expect(await recovered.releaseRestartContinuation("restart", outcome)).toBe(true);
      await expect.poll(() => received).toEqual(["restart-restart-agent"]);
      expect(await recovered.releaseRestartContinuation("restart", "ready")).toBe(true);
      recovered.wake("agent");
      expect(await recovered.read("agent")).toMatchObject({ items: [] });
      expect(received).toHaveLength(1);
    } finally {
      original.close();
      recovered?.close();
      await rm(root, { recursive: true, force: true });
    }
  },
);

it("knows an earlier process's restart records without rereading every queue", async () => {
  const root = await mkdtemp(join(tmpdir(), "paseo-restart-records-"));
  const attachments = new QueueAttachmentStore(root);
  const original = new MessageQueueService(new MessageQueueStore(root), attachments);
  const store = new MessageQueueStore(root);
  const replacement = new MessageQueueService(store, attachments);
  try {
    for (const id of ["held", "closed"]) await original.pause(id);
    await original.captureRestartContinuation("held", "restart");
    original.close();
    await replacement.initialize();
    const reads = vi.spyOn(store, "listAgentIds");
    expect(await replacement.restartContinuationReleased("restart")).toBe(false);
    expect(await replacement.releaseRestartContinuation("restart", "ready")).toBe(true);
    expect(await replacement.restartContinuationHeld("held")).toBe(false);
    expect(await replacement.restartContinuationReleased("restart")).toBe(true);
    await replacement.captureRestartContinuation("closed", "next");
    expect(await replacement.releaseRestartContinuation("next", "cancelled")).toBe(true);
    expect(await replacement.restartContinuationHeld("closed")).toBe(false);
    expect(reads).not.toHaveBeenCalled();
  } finally {
    original.close();
    replacement.close();
    await rm(root, { recursive: true, force: true });
  }
});

it("keeps pause and manual stop authoritative through ready release and repeated capture", async () => {
  const root = await mkdtemp(join(tmpdir(), "paseo-restart-stop-"));
  const service = new MessageQueueService(
    new MessageQueueStore(root),
    new QueueAttachmentStore(root),
  );
  try {
    for (const id of ["paused", "stopped"]) {
      await service.captureRestartContinuation(id, "request");
      await service.queueRestartContinuation(id, "request");
    }
    await service.pause("paused");
    await service.abandonRestartContinuation("stopped");
    const starts: string[] = [];
    await service.startDelivery({
      prepare: async () => true,
      load: async (item) => item.text,
      start: (id) =>
        (async function* () {
          starts.push(id);
          yield { type: "turn_started", provider: "codex", turnId: "unexpected" };
        })(),
      failed: (error) => {
        throw error;
      },
    });
    expect(await service.releaseRestartContinuation("request", "ready")).toBe(true);
    for (const id of ["paused", "stopped"]) {
      await service.captureRestartContinuation(id, "request");
      await service.queueRestartContinuation(id, "request");
      service.wake(id);
    }
    expect((await service.read("paused")).paused).toBe(true);
    expect((await service.read("stopped")).items).toEqual([]);
    expect(starts).toEqual([]);
  } finally {
    service.close();
    await rm(root, { recursive: true, force: true });
  }
});

it("allows lifetime-owned cancellation but fences conflicting and stale restart causes", async () => {
  const root = await mkdtemp(join(tmpdir(), "paseo-restart-cause-"));
  const service = new MessageQueueService(
    new MessageQueueStore(root),
    new QueueAttachmentStore(root),
  );
  try {
    await service.captureRestartContinuation("agent", "first");
    await expect(service.captureRestartContinuation("agent", "second")).rejects.toThrow(
      "Another restart",
    );
    expect(await service.releaseRestartContinuation("first", "cancelled")).toBe(true);
    await service.captureRestartContinuation("agent", "second");
    expect(await service.releaseRestartContinuation("first", "ready")).toBe(true);
    expect(await service.restartContinuationHeld("agent")).toBe(true);
    expect(await service.releaseRestartContinuation("second", "ready")).toBe(true);
    expect(await service.restartContinuationHeld("agent")).toBe(false);
  } finally {
    service.close();
    await rm(root, { recursive: true, force: true });
  }
});

it("delivers answers once in order behind existing follow-ups", async () => {
  const root = await mkdtemp(join(tmpdir(), "paseo-question-order-"));
  const service = new MessageQueueService(
    new MessageQueueStore(root),
    new QueueAttachmentStore(root),
  );
  try {
    await service.mutate("agent", {
      kind: "enqueue",
      operationId: "follow-up-1",
      messageId: "follow-up-1",
      text: "Regular follow-up 1",
      attachments: [],
    });
    await service.mutate("agent", {
      kind: "enqueue",
      operationId: "follow-up-2",
      messageId: "follow-up-2",
      text: "Regular follow-up 2",
      attachments: [],
    });

    await service.queueQuestionAnswer("agent", "q-1", "Answer to question 1");
    await service.queueQuestionAnswer("agent", "q-2", "Answer to question 2");
    await service.queueQuestionAnswer("agent", "q-1", "Answer to question 1");
    expect((await service.read("agent")).items.map((item) => item.id)).toEqual([
      "follow-up-1",
      "follow-up-2",
      "question-answer-q-1",
      "question-answer-q-2",
    ]);

    const delivered: string[] = [];
    await service.startDelivery({
      prepare: async () => true,
      load: async (item) => item.text,
      start: (_agentId, item) =>
        (async function* () {
          delivered.push(item.text);
          yield { type: "turn_started", provider: "codex", turnId: `turn-${delivered.length}` };
        })(),
      failed: (error) => {
        throw error;
      },
    });
    // The queue is empty only once the last delivery is saved; its folder is deleted below.
    await expect.poll(async () => (await service.read("agent")).items.length).toBe(0);
    expect(delivered).toEqual([
      "Regular follow-up 1",
      "Regular follow-up 2",
      "Answer to question 1",
      "Answer to question 2",
    ]);
  } finally {
    service.close();
    await rm(root, { recursive: true, force: true });
  }
});

it("holds a backlog across stop and switch, preserving order and a pause after failure", async () => {
  const root = await mkdtemp(join(tmpdir(), "paseo-switch-queue-"));
  const service = new MessageQueueService(
    new MessageQueueStore(root),
    new QueueAttachmentStore(root),
  );
  const ids = Array.from({ length: 36 }, (_, i) => "message-" + i);
  const delivered: string[] = [];
  let provider = "old";
  let idle = false;
  try {
    await service.startDelivery({
      prepare: async () => idle,
      load: async (item) => item.text,
      start: (_, item) =>
        (async function* () {
          delivered.push(provider + item.id);
          yield { type: "turn_started", provider: "codex", turnId: item.id };
        })(),
      failed: (error) => {
        throw error;
      },
    });
    for (const id of ids) await service.queueOwnerMessage("agent", id, id);
    const after = { provider: "new" };
    const fail = (error: unknown) => {
      throw error;
    };
    await service.scheduleProfileSwitch(
      "agent",
      after,
      new Promise<void>(() => {}),
      async () => {
        provider = "unexpected";
      },
      fail,
    );
    const pending = (await service.read("agent")).pendingProfileSwitch!;
    expect(pending.provider).toBe("new");
    await expect(service.cancelScheduledSwitch("agent", "stale")).rejects.toThrow();
    await service.cancelScheduledSwitch("agent", pending.id);
    expect(provider).toBe("old");
    expect((await service.read("agent")).pendingProfileSwitch).toBeUndefined();
    const store = new MessageQueueStore(root);
    await store.setProfileSwitch("interrupted", { id: "scheduled", provider: "new" });
    expect(await store.recover("interrupted")).toMatchObject({
      paused: true,
      deliveryError: expect.any(String),
    });
    // An agent's own switch is dropped instead: nobody may be there to resume its queue.
    const asked = { id: "asked", provider: "new" };
    await store.setProfileSwitch("unattended", asked, { askedByAgent: true });
    const restarted = new MessageQueueStore(root);
    const dropped: string[] = [];
    restarted.onSwitchDropped = (agentId) => dropped.push(agentId);
    await restarted.recover("interrupted");
    const recovered = await restarted.recover("unattended");
    expect(dropped).toEqual(["unattended"]);
    expect(recovered.paused).toBe(false);
    expect(recovered.pendingProfileSwitch).toBeUndefined();
    let settle!: () => void;
    const waiting = new Promise<void>((resolve) => {
      settle = resolve;
    });
    await service.scheduleProfileSwitch(
      "agent",
      after,
      waiting,
      async () => {
        expect(delivered).toEqual([]);
        provider = "next";
      },
      fail,
    );
    idle = true;
    service.wake("agent");
    expect(await store.claim("agent")).toBeNull();
    idle = false;
    settle();
    await expect
      .poll(async () => (await service.read("agent")).pendingProfileSwitch)
      .toBeUndefined();
    expect(provider).toBe("next");
    const errors: unknown[] = [];
    await service.scheduleProfileSwitch(
      "failed",
      after,
      Promise.resolve(),
      async () => {
        throw new Error("target unavailable");
      },
      (error) => errors.push(error),
    );
    await expect.poll(async () => (await service.read("failed")).paused).toBe(true);
    expect(errors).toHaveLength(1);
    expect((await service.read("failed")).deliveryError).toBeTruthy();
    await expect(
      service.withProfileSwitch("agent", async () => {
        idle = true;
        service.wake("agent");
        await service.queueOwnerMessage("agent", "last", "last");
        throw new Error("target unavailable");
      }),
    ).rejects.toThrow("target unavailable");
    const paused = await service.read("agent");
    expect(paused.paused).toBe(true);
    expect(paused.items.map((item) => item.id)).toEqual([...ids, "last"]);
    await service.withProfileSwitch("agent", async () => {
      provider = "retry";
    });
    expect((await service.read("agent")).paused).toBe(true);
    await service.withProfileSwitch("agent", async () => {
      await service.mutate("agent", {
        kind: "pause",
        operationId: "resume",
        paused: false,
        expectedRevision: (await service.read("agent")).revision,
      });
      service.wake("agent");
      await service.queueOwnerMessage("agent", "tail", "tail");
      expect(delivered).toEqual([]);
      provider = "new";
    });
    // Every message is synced to disk several times, so 38 of them take longer than a poll's second.
    await expect
      .poll(async () => (await service.read("agent")).items.length, { timeout: 20_000 })
      .toBe(0);
    expect(delivered).toEqual([...ids, "last", "tail"].map((id) => "new" + id));
  } finally {
    service.close();
    await rm(root, { recursive: true, force: true });
  }
}, 30_000);

it("lets the agent take a message beside an answer joining its turn, and none once Stop is pressed", async () => {
  const root = await mkdtemp(join(tmpdir(), "paseo-pickup-join-"));
  const service = new MessageQueueService(
    new MessageQueueStore(root),
    new QueueAttachmentStore(root),
  );
  let saveStop!: () => void;
  const stopSaving = new Promise<void>((resolve) => {
    saveStop = resolve;
  });
  const received: string[] = [];
  service.onMessageAccepted((_agentId, item) => received.push(item.text));
  const gate = { provider: "codex", turnId: "turn" };
  const take = (messageId: string) =>
    service.pickup("agent", { messageId, reason: "It bears on this turn.", gate });
  try {
    await service.startDelivery({
      prepare: async () => false,
      load: async (item) => item.text,
      start: () => null,
      canJoin: () => true,
      turnRunning: () => true,
      join: async () => ({ turnId: "turn" }),
      abandonGoal: () => stopSaving,
      failed: (error) => {
        throw error;
      },
    });
    const questionId = "3f0c1c52-8a55-4a55-9b7e-6a0c0c6f2d11";
    await service.queueQuestionAnswer("agent", questionId, "The answer");
    await vi.waitFor(async () =>
      expect((await service.read("agent")).items[0]?.delivery.status).toBe("dispatching"),
    );
    const answerId = (await service.read("agent")).items[0]!.id;
    for (const id of ["first", "second", "third"])
      await service.mutate(
        "agent",
        { kind: "enqueue", operationId: id, messageId: id, text: id, attachments: [] },
        { composed: true },
      );
    await service.mutate(
      "agent",
      {
        kind: "set_review",
        operationId: "review",
        enabled: true,
        expectedRevision: (await service.read("agent")).revision,
      },
      { reviewScope: { provider: "codex" } },
    );

    // The answer is on its way to the agent already, so it is neither shown nor taken twice.
    const shown = await service.reviewQueue("agent", gate);
    expect(shown.available && shown.messages.map((message) => message.id)).toEqual([
      "first",
      "second",
      "third",
    ]);
    await expect(take(answerId)).rejects.toMatchObject({ code: "delivery_conflict" });
    await take("second");
    await service.steerSettled("agent", answerId, "started");
    expect(received).toEqual(["second", "The answer"]);
    expect((await service.read("agent")).items.map((item) => item.id)).toEqual(["first", "third"]);

    // The turn is ending although the queue is not saved as paused yet.
    const stopping = service.pause("agent");
    expect((await service.read("agent")).paused).toBe(false);
    await expect(take("first")).rejects.toMatchObject({ code: "delivery_conflict" });
    saveStop();
    await stopping;
    expect(await service.read("agent")).toMatchObject({
      paused: true,
      items: [{ id: "first" }, { id: "third" }],
    });

    // Resumed, then shutting down: nothing leaves the queue any more.
    await service.mutate("agent", {
      kind: "pause",
      operationId: "resume",
      paused: false,
      expectedRevision: (await service.read("agent")).revision,
    });
    service.close();
    await expect(take("first")).rejects.toMatchObject({ code: "delivery_conflict" });
  } finally {
    service.close();
    await rm(root, { recursive: true, force: true });
  }
});

it("follows a saved message until a turn takes it or it is removed unsent", async () => {
  const root = await mkdtemp(join(tmpdir(), "paseo-queue-followed-"));
  try {
    const store = new MessageQueueStore(root);
    const service = new MessageQueueService(store, new QueueAttachmentStore(root));
    const outcomes: string[] = [];
    const first = await service.queueFollowedMessage("agent", "sent", "sent");
    void first.savedInQueue.then((started) => outcomes.push(`sent ${started}`));
    const removed = await service.queueFollowedMessage("agent", "removed", "removed");
    await service.mutate("agent", {
      kind: "delete",
      operationId: "delete",
      messageId: "removed",
      expectedRevision: 0,
    });
    expect(await removed.savedInQueue).toBe(false);
    expect(outcomes).toEqual([]);
    const item = await store.claim("agent");
    if (item?.delivery.status !== "dispatching") throw new Error("The message was not claimed");
    await store.settle({
      agentId: "agent",
      messageId: "sent",
      attemptId: item.delivery.attemptId,
      outcome: { status: "accepted", turnId: "turn" },
    });
    expect(await first.savedInQueue).toBe(true);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it.each(["switch first", "floor first"])(
  "a message held by a waiting switch and a floor goes out once, in order, after both (%s)",
  async (order) => {
    const root = await mkdtemp(join(tmpdir(), "paseo-queue-switch-floor-"));
    const service = new MessageQueueService(
      new MessageQueueStore(root),
      new QueueAttachmentStore(root),
    );
    let atFloor = true;
    let provider = "old";
    const delivered: string[] = [];
    try {
      const agent = { lifecycle: "idle", pendingPermissions: new Map(), session: {} };
      await service.startDelivery(
        createAgentQueueDelivery({
          attachments: { prompt: async (item: { text: string }) => item.text } as never,
          agentManager: {
            isRestartDraining: () => false,
            getAgent: () => agent,
            needsTimelineHydration: () => false,
            canJoinQueuedAnswer: () => false,
            hasInFlightRun: () => false,
            prepareAccountOrderTurn: async () => (atFloor ? "floor-wait" : "ready"),
            holdForAccountOrder: () => {},
            prepareQuotaReserveAdmission: async () => {},
            admitQueuedMessageQuota: async () => true,
            startQueuedMessage: (_id: string, prompt: string) =>
              (async function* () {
                delivered.push(`${provider} ${prompt}`);
                yield { type: "turn_started", provider: "codex", turnId: prompt };
              })(),
          } as unknown as AgentManager,
          agentStorage: {
            get: async () => ({ id: "agent" }),
            list: async () => [],
          } as unknown as AgentStorage,
          logger: pino({ level: "silent" }),
        }),
      );
      let endTurn!: () => void;
      const turnEnds = new Promise<void>((resolve) => {
        endTurn = resolve;
      });
      await service.scheduleProfileSwitch(
        "agent",
        { provider: "new", askedByAgent: true },
        turnEnds,
        async () => {
          provider = "new";
        },
        (error) => {
          throw error;
        },
      );
      const first = await service.queueFollowedMessage("agent", "auto-first", "first");
      const second = await service.queueFollowedMessage("agent", "auto-second", "second");
      const switchEnds = async () => {
        endTurn();
        await expect
          .poll(async () => (await service.read("agent")).pendingProfileSwitch)
          .toBeUndefined();
      };
      // The order wakes the thread's queue when its account has room again.
      const floorLifts = () => {
        atFloor = false;
        service.wake("agent");
      };
      if (order === "switch first") await switchEnds();
      else floorLifts();
      // One hold is gone and the other still stands: nothing goes out.
      service.wake("agent");
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(delivered).toEqual([]);
      expect((await service.read("agent")).items).toHaveLength(2);
      if (order === "switch first") floorLifts();
      else await switchEnds();
      expect(await Promise.all([first.savedInQueue, second.savedInQueue])).toEqual([true, true]);
      service.wake("agent");
      await expect.poll(async () => (await service.read("agent")).items).toEqual([]);
      expect(delivered).toEqual(["new first", "new second"]);
    } finally {
      service.close();
      await rm(root, { recursive: true, force: true });
    }
  },
);
