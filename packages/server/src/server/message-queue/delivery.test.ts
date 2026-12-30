import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentStreamEvent } from "../agent/agent-sdk-types.js";
import { expect, it, vi } from "vitest";
import pino from "pino";
import type { AgentManager } from "../agent/agent-manager.js";
import type { AgentStorage, StoredAgentRecord } from "../agent/agent-storage.js";
import type { ProviderSnapshotManager } from "../agent/provider-snapshot-manager.js";
import { QUEUE_EDIT_HOLD_EXPIRED_CODE } from "@getpaseo/protocol/message-queue";
import { SessionHostFrameTooLargeError } from "../session-host/client.js";
import { createAgentQueueDelivery } from "./agent-delivery.js";
import type { QueueAttachmentStore } from "./attachments.js";
import {
  EDIT_HELD_MESSAGE,
  EDIT_HOLD_EXPIRED_MESSAGE,
  EDIT_HOLD_MAX_MS,
  EDIT_HOLD_MS,
  MessageQueueStore,
  UNCONFIRMED_DELIVERY_REASON,
} from "./store.js";
import {
  JOIN_REPORT_GRACE_MS,
  QueueDeliveryWorker,
  UNCONFIRMED_DELIVERY_BOUND_MS,
  type QueueDeliveryPort,
} from "./delivery.js";

it("holds a restarted claim until provider identity confirms acceptance, then advances without replay", async () => {
  const root = await mkdtemp(join(tmpdir(), "paseo-delivery-restart-"));
  try {
    const original = new MessageQueueStore(root);
    for (const id of ["unconfirmed", "next"])
      await original.mutate("agent", {
        kind: "enqueue",
        operationId: id,
        messageId: id,
        text: "The same prompt",
        attachments: [],
      });
    // Model a crash after the durable claim and before the acceptance receipt.
    await original.claim("agent");
    const restarted = new MessageQueueStore(root);
    await restarted.recover("agent");
    const received: string[] = [];
    let confirmed = false;
    const worker = new QueueDeliveryWorker(restarted, {
      history: async () => [
        {
          type: "timeline",
          provider: "codex",
          turnId: "original-turn",
          item: {
            type: "user_message",
            messageId: "native-message",
            ...(confirmed ? { clientMessageId: "unconfirmed" } : {}),
            text: "The same prompt",
          },
        },
      ],
      prepare: async () => true,
      load: async (item) => item.text,
      start: (_agentId, item) =>
        (async function* () {
          received.push(item.id);
          yield { type: "turn_started", provider: "codex", turnId: item.id };
        })(),
      changed: () => {},
      failed: (error) => {
        throw error;
      },
    });
    await worker.wake("agent");
    await worker.wake("agent");
    expect(received).toEqual([]);
    expect((await restarted.read("agent")).items.map((item) => item.delivery.status)).toEqual([
      "uncertain",
      "queued",
    ]);
    confirmed = true;
    await worker.wake("agent");
    expect(received).toEqual(["next"]);
    expect((await restarted.read("agent")).items).toEqual([]);
    const again = new MessageQueueStore(root);
    expect((await again.acceptedHistory("agent")).map((entry) => entry.item.id)).toEqual([
      "unconfirmed",
      "next",
    ]);
    worker.close();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it("admits send now while an earlier queued turn is still streaming", async () => {
  const root = await mkdtemp(join(tmpdir(), "paseo-delivery-immediate-"));
  let finishFirst!: () => void;
  const firstGate = new Promise<void>((resolve) => {
    finishFirst = resolve;
  });
  let signalStreaming!: () => void;
  const streaming = new Promise<void>((resolve) => {
    signalStreaming = resolve;
  });
  const received: string[] = [];
  try {
    const store = new MessageQueueStore(root);
    await store.mutate("agent", {
      kind: "enqueue",
      operationId: "first",
      messageId: "first",
      text: "first",
      attachments: [],
    });
    const worker = new QueueDeliveryWorker(store, {
      prepare: async () => true,
      load: async (item) => item.text,
      start: (_agentId, item) =>
        (async function* () {
          received.push(item.id);
          if (item.id === "selected") finishFirst();
          yield { type: "turn_started", provider: "codex", turnId: item.id };
          if (item.id === "first") {
            signalStreaming();
            await firstGate;
          }
          yield { type: "turn_completed", provider: "codex", turnId: item.id };
        })(),
      changed: () => {},
      failed: (error) => {
        throw error;
      },
    });
    const firstRun = worker.wake("agent");
    await streaming;
    await store.mutate("agent", {
      kind: "enqueue",
      operationId: "selected",
      messageId: "selected",
      text: "selected",
      attachments: [],
    });
    await store.mutate("agent", {
      kind: "send_now",
      operationId: "send",
      messageId: "selected",
      expectedRevision: 0,
      expectedTurnId: "first",
    });
    await worker.wakeImmediate("agent");
    await firstRun;
    expect(received).toEqual(["first", "selected"]);
    expect((await store.read("agent")).items).toEqual([]);
    worker.close();
  } finally {
    finishFirst();
    await rm(root, { recursive: true, force: true });
  }
});

it("retains a wake received while a completed pump reports an admission error", async () => {
  const root = await mkdtemp(join(tmpdir(), "paseo-delivery-wake-"));
  try {
    const store = new MessageQueueStore(root);
    await store.mutate("agent", {
      kind: "enqueue",
      operationId: "add",
      messageId: "message",
      text: "continue",
      attachments: [],
    });
    let ready = false;
    const received: string[] = [];
    const errors: unknown[] = [];
    const failure = new Error("Admission state unavailable");
    const worker = new QueueDeliveryWorker(store, {
      load: async (item) => item.text,
      prepare: async () => {
        if (!ready) throw failure;
        return true;
      },
      start: (_agentId, item) =>
        (async function* () {
          received.push(item.id);
          yield { type: "turn_started", provider: "codex", turnId: item.id };
        })(),
      changed: () => {},
      failed: (error, agentId) => {
        errors.push(error);
        ready = true;
        void worker.wake(agentId);
      },
    });
    await worker.wake("agent");
    expect(errors).toEqual([failure]);
    expect(received).toEqual(["message"]);
    expect((await store.read("agent")).items).toEqual([]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it("delivers in order without clients and retains accepted content for timeline recovery", async () => {
  const root = await mkdtemp(join(tmpdir(), "paseo-delivery-"));
  try {
    const store = new MessageQueueStore(root);
    for (const id of ["first", "second"])
      await store.mutate("agent", {
        kind: "enqueue",
        operationId: id,
        messageId: id,
        text: id,
        attachments: [],
      });
    const received: string[] = [];
    const port: QueueDeliveryPort = {
      load: async (item) => item.text,
      prepare: async () => true,
      start: (_agentId, item) =>
        (async function* () {
          received.push(item.id);
          yield { type: "turn_started", provider: "codex", turnId: item.id };
          yield { type: "turn_completed", provider: "codex", turnId: item.id };
        })(),
      changed: () => {},
      failed: (error) => {
        throw error;
      },
    };
    const worker = new QueueDeliveryWorker(store, port);
    await Promise.all([worker.wake("agent"), worker.wake("agent")]);
    expect(received).toEqual(["first", "second"]);
    expect((await store.read("agent")).items).toEqual([]);
    expect(await store.acceptedHistory("agent")).toHaveLength(2);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it.each([
  { ending: "the hold expires", delivered: ["held", "next"] },
  { ending: "the holder saves its edit", delivered: ["held, edited", "next"] },
  { ending: "renewals reach the 30 minute cap", delivered: ["held", "next"] },
  { ending: "a long-lapsed hold is held again and expires", delivered: ["held", "next"] },
])(
  "holds a message open for editing, and the messages behind it, until $ending",
  async ({ ending, delivered }) => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const root = await mkdtemp(join(tmpdir(), "paseo-delivery-edit-hold-"));
    let now = Date.parse("2026-11-27T18:24:17Z");
    const clock = () => now;
    try {
      const store = new MessageQueueStore(root, clock);
      for (const id of ["held", "next"])
        await store.mutate("agent", {
          kind: "enqueue",
          operationId: id,
          messageId: id,
          text: id,
          attachments: [],
        });
      const { revision } = await store.read("agent");
      await store.mutate("agent", {
        kind: "hold_edit",
        operationId: "hold",
        messageId: "held",
        expectedRevision: 0,
        holderId: "editor",
      });
      // A hold leaves the queue revision alone, so another client's reorder still applies.
      await store.mutate("agent", {
        kind: "reorder",
        operationId: "reorder",
        messageIds: ["held", "next"],
        expectedRevision: revision,
      });
      const received: string[] = [];
      const worker = new QueueDeliveryWorker(
        store,
        {
          load: async (item) => item.text,
          prepare: async () => true,
          start: (_agentId, item) =>
            (async function* () {
              received.push(item.text);
              yield { type: "turn_started", provider: "codex", turnId: item.id };
            })(),
          changed: () => {},
          failed: (error) => {
            throw error;
          },
        },
        clock,
      );
      await worker.wake("agent");
      expect(received).toEqual([]);
      // The hold survives a daemon restart. Another window can neither take it nor send the text now.
      const restarted = new MessageQueueStore(root, clock);
      const refused = { code: "delivery_conflict", message: EDIT_HELD_MESSAGE };
      await expect(
        restarted.mutate("agent", {
          kind: "hold_edit",
          operationId: "other-hold",
          messageId: "held",
          expectedRevision: 0,
          holderId: "other",
        }),
      ).rejects.toMatchObject(refused);
      await expect(
        restarted.mutate("agent", {
          kind: "send_now",
          operationId: "other-send",
          messageId: "held",
          expectedRevision: 0,
          expectedTurnId: null,
        }),
      ).rejects.toMatchObject(refused);
      if (ending === "the holder saves its edit") {
        // The edit clears the hold in the same commit, so the edited text is what sends.
        await restarted.mutate("agent", {
          kind: "edit",
          operationId: "edit",
          messageId: "held",
          expectedRevision: 0,
          text: "held, edited",
          attachments: [],
        });
        await worker.wake("agent");
      } else {
        if (ending === "renewals reach the 30 minute cap") {
          const renew = (operationId: string) =>
            restarted.mutate("agent", {
              kind: "hold_edit",
              operationId,
              messageId: "held",
              expectedRevision: 0,
              holderId: "editor",
            });
          for (let minute = 1; minute < 30; minute += 1) {
            now += 60_000;
            await renew(`renew-${minute}`);
          }
          now += 60_000;
          await expect(renew("renew-30")).rejects.toMatchObject({
            code: QUEUE_EDIT_HOLD_EXPIRED_CODE,
            message: EDIT_HOLD_EXPIRED_MESSAGE,
          });
          expect(received).toEqual([]);
        }
        if (ending === "a long-lapsed hold is held again and expires") {
          // Lapsed past a hold period the message was free to send, so the cap starts again.
          now += EDIT_HOLD_MAX_MS;
          const snapshot = await restarted.mutate("agent", {
            kind: "hold_edit",
            operationId: "hold-again",
            messageId: "held",
            expectedRevision: 0,
            holderId: "editor",
          });
          expect(snapshot.items[0]?.editHold?.heldSince).toBe(new Date(now).toISOString());
        }
        now += EDIT_HOLD_MS;
        await vi.advanceTimersByTimeAsync(EDIT_HOLD_MS + 10);
      }
      await vi.waitFor(() => expect(received).toEqual(delivered));
      // The hold's expiry timer started this delivery; let it finish before the folder is removed.
      await worker.wake("agent");
      worker.close();
    } finally {
      vi.useRealTimers();
      await rm(root, { recursive: true, force: true });
    }
  },
);

const oversized = new SessionHostFrameTooLargeError(37 * 1024 * 1024, 32 * 1024 * 1024);

it.each([
  {
    outcome: "provider ambiguity",
    error: new Error("Provider connection lost before acknowledgement"),
    delivery: { status: "uncertain", reason: "Provider connection lost before acknowledgement" },
  },
  {
    outcome: "a prompt refused for size before sending",
    error: oversized,
    delivery: { status: "failed", reason: oversized.message },
  },
])("does not retry $outcome or advance to a dependent message", async ({ error, delivery }) => {
  const root = await mkdtemp(join(tmpdir(), "paseo-delivery-uncertain-"));
  try {
    const store = new MessageQueueStore(root);
    for (const id of ["first", "second"])
      await store.mutate("agent", {
        kind: "enqueue",
        operationId: id,
        messageId: id,
        text: id,
        attachments: [],
      });
    let starts = 0;
    const worker = new QueueDeliveryWorker(store, {
      load: async (item) => item.text,
      prepare: async () => true,
      start: () =>
        (async function* () {
          starts += 1;
          yield await Promise.reject<AgentStreamEvent>(error);
        })(),
      changed: () => {},
      failed: (failure) => {
        throw failure;
      },
    });
    await worker.wake("agent");
    await worker.wake("agent");
    expect(starts).toBe(1);
    const snapshot = await store.read("agent");
    expect(snapshot.items[0]?.delivery).toMatchObject(delivery);
    expect(snapshot.items[1]?.delivery.status).toBe("queued");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it("honors a stop received while admission preparation is pending", async () => {
  const root = await mkdtemp(join(tmpdir(), "paseo-delivery-stop-"));
  try {
    const store = new MessageQueueStore(root);
    await store.mutate("agent", {
      kind: "enqueue",
      operationId: "add",
      messageId: "message",
      text: "continue",
      attachments: [],
    });
    let allowPreparation!: (ready: boolean) => void;
    let entered!: () => void;
    const preparing = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const gate = new Promise<boolean>((resolve) => {
      allowPreparation = resolve;
    });
    let started = false;
    const worker = new QueueDeliveryWorker(store, {
      load: async (item) => item.text,
      prepare: () => {
        entered();
        return gate;
      },
      start: () => {
        started = true;
        return null;
      },
      changed: () => {},
      failed: (error) => {
        throw error;
      },
    });
    const delivery = worker.wake("agent");
    await preparing;
    worker.halt("agent");
    allowPreparation(true);
    await delivery;
    expect(started).toBe(false);
    expect((await store.read("agent")).items[0].delivery.status).toBe("queued");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it("persists admission blocks without claiming and clears them after successful admission", async () => {
  const root = await mkdtemp(join(tmpdir(), "paseo-delivery-block-"));
  try {
    const store = new MessageQueueStore(root);
    await store.mutate("agent", {
      kind: "enqueue",
      operationId: "add",
      messageId: "message",
      text: "work",
      attachments: [],
    });
    let blocked = true;
    let starts = 0;
    const worker = new QueueDeliveryWorker(store, {
      prepare: async () => {
        if (blocked) throw new Error("Quota reserve is paused");
        return true;
      },
      load: async (item) => item.text,
      start: () =>
        (async function* () {
          starts++;
          yield { type: "turn_started" as const, provider: "codex" as const, turnId: "turn" };
        })(),
      changed: () => {},
      failed: () => {},
    });
    await worker.wake("agent");
    const snapshot = await new MessageQueueStore(root).read("agent");
    expect(snapshot.deliveryError).toBe("Quota reserve is paused");
    expect(snapshot.items[0].delivery.status).toBe("queued");
    expect(starts).toBe(0);
    await worker.wake("agent");
    expect((await store.read("agent")).revision).toBe(snapshot.revision);
    blocked = false;
    await worker.wake("agent");
    expect(starts).toBe(1);
    expect((await store.read("agent")).deliveryError).toBeUndefined();
    worker.close();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it("keeps goal completion errors visible even when the message queue is empty", async () => {
  const root = await mkdtemp(join(tmpdir(), "paseo-delivery-goal-block-"));
  try {
    const store = new MessageQueueStore(root);
    const worker = new QueueDeliveryWorker(store, {
      prepare: async () => true,
      load: async (item) => item.text,
      start: () => null,
      complete: async () => {
        throw new Error("Review the unconfirmed goal resume");
      },
      changed: () => {},
      failed: () => {},
    });
    await worker.wake("agent");
    expect(await new MessageQueueStore(root).read("agent")).toMatchObject({
      items: [],
      deliveryError: "Review the unconfirmed goal resume",
    });
    worker.close();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it("restart admission holds queued work without marking it failed or manually paused", async () => {
  const root = await mkdtemp(join(tmpdir(), "paseo-restart-admission-"));
  try {
    const store = new MessageQueueStore(root);
    await store.mutate("agent", {
      kind: "enqueue",
      operationId: "enqueue",
      messageId: "message",
      text: "Continue",
      attachments: [],
    });
    let open = false;
    let starts = 0;
    const worker = new QueueDeliveryWorker(store, {
      canStartWork: () => open,
      prepare: async () => true,
      load: async (item) => item.text,
      start: () =>
        (async function* () {
          starts++;
          yield { type: "turn_started", provider: "codex", turnId: "turn" } as const;
        })(),
      changed() {},
      failed(error) {
        throw error;
      },
    });
    await worker.wake("agent");
    expect(starts).toBe(0);
    expect((await store.read("agent")).items[0]?.delivery.status).toBe("queued");
    expect((await store.read("agent")).paused).toBe(false);
    open = true;
    await worker.wake("agent");
    expect(starts).toBe(1);
    expect((await store.read("agent")).items).toHaveLength(0);
    worker.close();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it("retains dependent messages after an authentication failure and recovers without replay", async () => {
  const root = await mkdtemp(join(tmpdir(), "paseo-delivery-auth-"));
  try {
    const store = new MessageQueueStore(root);
    for (const id of ["first", "second"])
      await store.mutate("agent", {
        kind: "enqueue",
        operationId: id,
        messageId: id,
        text: id,
        attachments: [],
      });
    let ready = true;
    const received: string[] = [];
    const failures: unknown[] = [];
    const worker = new QueueDeliveryWorker(store, {
      prepare: async () => ready,
      load: async (item) => item.text,
      start: (_agentId, item) =>
        (async function* () {
          received.push(item.id);
          yield { type: "turn_started", provider: "claude", turnId: item.id };
          if (item.id === "first") {
            ready = false;
            yield { type: "turn_failed", provider: "claude", error: "OAuth token revoked" };
          } else yield { type: "turn_completed", provider: "claude", turnId: item.id };
        })(),
      changed: () => {},
      failed: (error) => {
        failures.push(error);
      },
    });
    await worker.wake("agent");
    await worker.wake("agent");
    expect(received).toEqual(["first"]);
    expect((await store.read("agent")).items.map((item) => item.id)).toEqual(["second"]);
    expect((await store.read("agent")).deliveryError).toBe("OAuth token revoked");
    expect(failures).toHaveLength(1);
    ready = true;
    await worker.wake("agent");
    expect(received).toEqual(["first", "second"]);
    expect((await store.acceptedHistory("agent")).map((entry) => entry.item.id)).toEqual([
      "first",
      "second",
    ]);
    worker.close();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it("marks an uncertain message unconfirmed after the bound, only from a complete history read", async () => {
  const root = await mkdtemp(join(tmpdir(), "paseo-delivery-unconfirmed-"));
  try {
    const original = new MessageQueueStore(root);
    await original.mutate("agent", {
      kind: "enqueue",
      operationId: "lost",
      messageId: "lost",
      text: "Canceled before its turn started",
      attachments: [],
    });
    await original.claim("agent");
    const store = new MessageQueueStore(root);
    await store.recover("agent");
    const [item] = (await store.read("agent")).items;
    if (item?.delivery.status !== "uncertain") throw new Error("Expected an uncertain item");
    let now = Date.parse(item.delivery.startedAt) + UNCONFIRMED_DELIVERY_BOUND_MS + 1;
    let reads = 0;
    let available = false;
    const worker = new QueueDeliveryWorker(
      store,
      {
        history: async () => {
          reads += 1;
          return available ? [] : null;
        },
        prepare: async () => true,
        load: async (entry) => entry.text,
        start: () => {
          throw new Error("An unconfirmed message must not be sent");
        },
        changed: () => {},
        failed: (error) => {
          throw error;
        },
      },
      () => now,
    );
    // No complete history: the item stays uncertain however old it is.
    await worker.wake("agent");
    expect((await store.read("agent")).items[0]?.delivery.status).toBe("uncertain");
    available = true;
    now = Date.parse(item.delivery.startedAt) + 60_000;
    await worker.wake("agent");
    expect((await store.read("agent")).items[0]?.delivery.status).toBe("uncertain");
    now += UNCONFIRMED_DELIVERY_BOUND_MS;
    await worker.wake("agent");
    expect((await store.read("agent")).items[0]?.delivery).toEqual({
      status: "failed",
      attemptId: item.delivery.attemptId,
      reason: UNCONFIRMED_DELIVERY_REASON,
    });
    // Neither delivered nor dropped, and no further history reads.
    const settledReads = reads;
    await worker.wake("agent");
    expect(reads).toBe(settledReads);
    worker.close();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it("reads a closed thread's saved history for an uncertain message without loading it", async () => {
  const record = {
    id: "agent",
    provider: "claude",
    cwd: "/work",
    archivedAt: null,
    persistence: { provider: "claude", sessionId: "native" },
  } as unknown as StoredAgentRecord;
  const saved: AgentStreamEvent = {
    type: "timeline",
    provider: "claude",
    item: { type: "assistant_message", text: "Saved answer" },
  };
  const agentManager = new Proxy(
    { getAgent: () => null },
    {
      get(target, property) {
        if (property in target) return target[property as keyof typeof target];
        throw new Error(`Settling must not touch the agent manager's ${String(property)}`);
      },
    },
  ) as unknown as AgentManager;
  const delivery = createAgentQueueDelivery({
    attachments: {} as QueueAttachmentStore,
    agentManager,
    agentStorage: { get: async () => record } as unknown as AgentStorage,
    logger: pino({ level: "silent" }),
    providerSnapshotManager: {
      getAgentManagerProviderState: () =>
        ({ providerDefinitions: {} }) as ReturnType<
          ProviderSnapshotManager["getAgentManagerProviderState"]
        >,
      readSessionHistory: async function* () {
        yield saved;
      },
    },
  });
  expect(await delivery.history?.("agent")).toEqual([saved]);
});

it("requeues unproductive quota_exhausted rejections without deliveryError and delivers productive retries cleanly", async () => {
  const root = await mkdtemp(join(tmpdir(), "paseo-delivery-quota-requeue-"));
  try {
    const store = new MessageQueueStore(root);
    await store.mutate("agent", {
      kind: "enqueue",
      operationId: "q1",
      messageId: "msg-1",
      text: "Do work",
      attachments: [],
    });
    await store.mutate("agent", {
      kind: "enqueue",
      operationId: "q2",
      messageId: "msg-2",
      text: "Follow up",
      attachments: [],
    });
    let quotaBlocked = false;
    const seenClientIds: Array<string | undefined> = [];
    const worker = new QueueDeliveryWorker(store, {
      prepare: async () => !quotaBlocked,
      load: async (entry) => entry.text,
      start: (_agentId, item, _prompt, _canStart, clientMessageId) =>
        (async function* () {
          seenClientIds.push(clientMessageId);
          yield {
            type: "turn_started",
            provider: "antigravity",
            turnId: `t-${seenClientIds.length}`,
          };
          if (item.id === "msg-1" && seenClientIds.length === 1) {
            quotaBlocked = true;
            yield {
              type: "turn_failed",
              provider: "antigravity",
              code: "quota_exhausted",
              error: "Individual quota reached.",
              usageLimit: { unproductive: true },
            };
            return;
          }
          yield {
            type: "turn_completed",
            provider: "antigravity",
            turnId: `t-${seenClientIds.length}`,
          };
        })(),
      changed: () => {},
      failed: (error) => {
        throw error;
      },
    });

    await worker.wake("agent");
    const held = await store.read("agent");
    expect(held.items.map((entry) => entry.id)).toEqual(["msg-1", "msg-2"]);
    expect(held.deliveryError).toBeUndefined();
    expect(held.paused).toBe(false);
    expect(await store.acceptedHistory("agent")).toEqual([]);
    expect(seenClientIds).toEqual(["msg-1"]);

    quotaBlocked = false;
    await worker.wake("agent");
    const drained = await store.read("agent");
    expect(drained.items).toEqual([]);
    expect(seenClientIds).toEqual(["msg-1", "msg-1:retry:1", "msg-2"]);
    expect((await store.acceptedHistory("agent")).map((entry) => entry.item.id)).toEqual([
      "msg-1",
      "msg-2",
    ]);
    worker.close();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it("keeps a message accepted without deliveryError when quota_exhausted happens after a tool call", async () => {
  const root = await mkdtemp(join(tmpdir(), "paseo-delivery-quota-productive-"));
  try {
    const store = new MessageQueueStore(root);
    await store.mutate("agent", {
      kind: "enqueue",
      operationId: "p1",
      messageId: "msg-1",
      text: "Run command",
      attachments: [],
    });
    await store.mutate("agent", {
      kind: "enqueue",
      operationId: "p2",
      messageId: "msg-2",
      text: "Next step",
      attachments: [],
    });
    let quotaBlocked = false;
    const worker = new QueueDeliveryWorker(store, {
      prepare: async () => !quotaBlocked,
      load: async (entry) => entry.text,
      start: (_agentId, item) =>
        (async function* () {
          yield { type: "turn_started", provider: "claude", turnId: item.id };
          if (item.id === "msg-1") {
            yield {
              type: "timeline",
              provider: "claude",
              item: {
                type: "tool_call",
                id: "tc-1",
                name: "Bash",
                status: "completed",
                error: null,
              },
            };
            quotaBlocked = true;
            yield {
              type: "turn_failed",
              provider: "claude",
              code: "quota_exhausted",
              error: "Rate limit hit",
              usageLimit: { unproductive: true },
            };
          }
        })(),
      changed: () => {},
      failed: (error) => {
        throw error;
      },
    });

    await worker.wake("agent");
    const snapshot = await store.read("agent");
    expect(snapshot.items.map((entry) => entry.id)).toEqual(["msg-2"]);
    expect(snapshot.deliveryError).toBeUndefined();
    expect((await store.acceptedHistory("agent")).map((entry) => entry.item.id)).toEqual(["msg-1"]);
    worker.close();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it("reports failure when requeueQuotaRejected refuses at the 100-item capacity", async () => {
  const root = await mkdtemp(join(tmpdir(), "paseo-queue-requeue-overflow-"));
  try {
    const store = new MessageQueueStore(root);
    for (let i = 0; i < 100; i += 1) {
      await store.mutate("agent", {
        kind: "enqueue",
        operationId: `init-${i}`,
        messageId: `item-${i}`,
        text: `Item ${i}`,
        attachments: [],
      });
    }
    const failures: string[] = [];
    const worker = new QueueDeliveryWorker(store, {
      prepare: async () => true,
      load: async (entry) => entry.text,
      start: (_agentId, item) =>
        (async function* () {
          yield { type: "turn_started", provider: "antigravity", turnId: item.id };
          // Fill the freed 100th queue slot while item-0 is accepted.
          await store.mutate("agent", {
            kind: "enqueue",
            operationId: "fill-100",
            messageId: "item-100",
            text: "Item 100",
            attachments: [],
          });
          yield {
            type: "turn_failed",
            provider: "antigravity",
            code: "quota_exhausted",
            error: "Individual quota reached",
            usageLimit: { unproductive: true },
          };
        })(),
      changed: () => {},
      failed: (error) => {
        failures.push(error instanceof Error ? error.message : String(error));
      },
    });

    await worker.wake("agent");
    expect(failures).toEqual(["Individual quota reached"]);
    const snapshot = await store.read("agent");
    expect(snapshot.items).toHaveLength(100);
    expect(snapshot.deliveryError).toBe("Individual quota reached");
    worker.close();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it("a connection's floor holds what Vorteo queued until the owner's own words join the queue", async () => {
  const root = await mkdtemp(join(tmpdir(), "paseo-delivery-floor-"));
  try {
    const store = new MessageQueueStore(root);
    const add = (id: string) =>
      store.mutate("agent", {
        kind: "enqueue",
        operationId: id,
        messageId: id,
        text: id,
        attachments: [],
      });
    const agent = { lifecycle: "idle", pendingPermissions: new Map(), session: {} };
    const started: string[] = [];
    const port = createAgentQueueDelivery({
      attachments: { prompt: async (item: { text: string }) => item.text } as never,
      agentManager: {
        isRestartDraining: () => false,
        getAgent: () => agent,
        needsTimelineHydration: () => false,
        prepareAccountOrderTurn: async () => "floor-wait",
        holdForAccountOrder: () => {},
        prepareQuotaReserveAdmission: async () => {},
        admitQueuedMessageQuota: async () => true,
        startQueuedMessage: (_id: string, prompt: string) => {
          started.push(prompt);
          return (async function* () {})();
        },
      } as unknown as AgentManager,
      agentStorage: { get: async () => ({ id: "agent" }) } as unknown as AgentStorage,
      logger: pino({ level: "silent" }),
    });
    const worker = new QueueDeliveryWorker(store, { ...port, changed: () => {} });
    await add("auto-notice");
    await add("graph-run:run-1/0/1/1:brief");
    await worker.wake("agent");
    expect(started).toEqual([]);
    expect((await store.read("agent")).deliveryError).toBeUndefined();
    await add("from-the-owner");
    await worker.wake("agent");
    expect(started[0]).toBe("auto-notice");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it("keeps an answer handed to the running turn claimed until the provider reports on it", async () => {
  const root = await mkdtemp(join(tmpdir(), "paseo-delivery-join-"));
  try {
    const store = new MessageQueueStore(root);
    const add = (messageId: string) =>
      store.mutate("agent", {
        kind: "enqueue",
        operationId: messageId,
        messageId,
        text: messageId,
        attachments: [],
      });
    const queue = async () =>
      (await store.read("agent")).items.map((item) => [item.id, item.delivery.status]);
    await add("earlier");
    await add("answer");
    const outcomes: Array<{ turnId: string } | null | Error> = [null];
    const joined: string[] = [];
    const started: string[] = [];
    let reportEarly = false;
    let clock = 1_000_000;
    let turnRunning = true;
    let pauseWhileLoading = false;
    const worker = new QueueDeliveryWorker(
      store,
      {
        load: async (item) => {
          if (pauseWhileLoading) await store.pause("agent");
          return item.text;
        },
        // The turn is running, so ordinary delivery starts nothing.
        prepare: async () => false,
        start: (_agentId, item) => {
          started.push(item.id);
          return null;
        },
        canJoin: () => true,
        turnRunning: () => turnRunning,
        join: async (_agentId, item) => {
          joined.push(item.id);
          if (reportEarly) await worker.steerSettled("agent", item.id, "withdrawn");
          // A planned null is a refusal; with nothing planned the turn takes the message.
          const planned = outcomes.shift();
          const outcome = planned === undefined ? { turnId: "running" } : planned;
          if (outcome instanceof Error) throw outcome;
          return outcome;
        },
        changed: () => {},
        failed: () => {},
      },
      () => clock,
    );

    // A message queued earlier keeps its turn: the answer behind it is not handed over.
    expect(await worker.joinRunningTurn("agent", "answer")).toBe(false);
    expect(joined).toEqual([]);
    await store.mutate("agent", {
      kind: "delete",
      operationId: "drop",
      messageId: "earlier",
      expectedRevision: 0,
    });

    // Refused by the provider: still plainly queued, never failed.
    expect(await worker.joinRunningTurn("agent", "answer")).toBe(false);
    expect(await queue()).toEqual([["answer", "queued"]]);

    // A pause that lands after the claim takes it back before the provider is asked.
    pauseWhileLoading = true;
    expect(await worker.joinRunningTurn("agent", "answer")).toBe(false);
    expect(joined).toEqual(["answer"]);
    expect(await queue()).toEqual([["answer", "queued"]]);
    pauseWhileLoading = false;
    const paused = await store.read("agent");
    await store.mutate("agent", {
      kind: "pause",
      operationId: "resume",
      paused: false,
      expectedRevision: paused.revision,
    });

    // Handed over is not delivered: the item stays claimed and nothing is recorded.
    expect(await worker.joinRunningTurn("agent", "answer")).toBe(true);
    expect(await queue()).toEqual([["answer", "dispatching"]]);
    expect(await store.acceptedHistory("agent")).toEqual([]);
    // Taken back unread, as when the owner stops the turn: queued again, where it was.
    await worker.steerSettled("agent", "answer", "withdrawn");
    expect(await queue()).toEqual([["answer", "queued"]]);

    // Handed over again, and delivered only when the model has started it.
    expect(await worker.joinRunningTurn("agent", "answer")).toBe(true);
    await worker.steerSettled("agent", "someone-else", "started");
    expect(await queue()).toEqual([["answer", "dispatching"]]);
    // The second hand-over has an ID of its own, so its timeline row can show edited text.
    await worker.steerSettled("agent", "answer", "started");
    expect(await queue()).toEqual([["answer", "dispatching"]]);
    await worker.steerSettled("agent", "answer:retry:1", "started");
    expect(await queue()).toEqual([]);
    expect((await store.acceptedHistory("agent")).map((entry) => entry.item.id)).toEqual([
      "answer",
    ]);
    // A repeat of the same answer is a no-op, so the thread never receives it twice.
    await add("answer");
    expect(await worker.joinRunningTurn("agent", "answer")).toBe(false);
    expect(joined).toEqual(["answer", "answer", "answer"]);

    // The turn ends with no report: after a short wait the attempt is left uncertain for the
    // existing history check, and is never handed over a second time.
    await add("unreported");
    expect(await worker.joinRunningTurn("agent", "unreported")).toBe(true);
    turnRunning = false;
    await worker.wake("agent");
    expect(await queue()).toEqual([["unreported", "dispatching"]]);
    clock += JOIN_REPORT_GRACE_MS + 1;
    await worker.wake("agent");
    expect(await queue()).toEqual([["unreported", "uncertain"]]);
    expect(await worker.joinRunningTurn("agent", "unreported")).toBe(false);
    // A late report from the provider still settles it.
    await worker.steerSettled("agent", "unreported", "started");
    expect(await queue()).toEqual([]);

    turnRunning = true;
    await add("second-answer");
    // A failure after the provider gave the message back leaves it queued, not uncertain.
    reportEarly = true;
    outcomes.push(new Error("connection lost"));
    expect(await worker.joinRunningTurn("agent", "second-answer")).toBe(false);
    expect(await queue()).toEqual([["second-answer", "queued"]]);
    reportEarly = false;
    // A failure after the provider was asked, with no report, is uncertain at once.
    outcomes.push(new Error("connection lost"));
    expect(await worker.joinRunningTurn("agent", "second-answer")).toBe(false);
    expect(await queue()).toEqual([["second-answer", "uncertain"]]);
    expect(await worker.joinRunningTurn("agent", "second-answer")).toBe(false);
    expect(joined).toEqual([
      "answer",
      "answer",
      "answer",
      "unreported",
      "second-answer",
      "second-answer",
    ]);
    await worker.steerSettled("agent", "second-answer:retry:1", "started");
    expect(await queue()).toEqual([]);

    // Two answers miss their moment: the first is refused while the provider compacts, and the
    // second waits behind it. Each joins the same turn as soon as it can.
    joined.length = 0;
    const [first, second] = ["question-answer-first", "question-answer-second"];
    await add(first);
    await add(second);
    outcomes.push(null);
    const refused = worker.joinRunningTurn("agent", first);
    // The compaction ends while that refusal is still being saved.
    await worker.joinWaitingAnswer("agent");
    expect(await refused).toBe(false);
    await expect.poll(queue).toEqual([
      [first, "dispatching"],
      [second, "queued"],
    ]);
    // One hand-over at a time: nothing overtakes the first.
    await expect.poll(() => joined).toEqual([first, first]);
    await worker.joinWaitingAnswer("agent");
    expect(joined).toEqual([first, first]);
    await worker.steerSettled("agent", first, "started");
    await expect.poll(() => joined).toEqual([first, first, second]);
    await worker.steerSettled("agent", second, "started");
    await expect.poll(queue).toEqual([]);
    // An ordinary message at the front keeps waiting for the turn to end, and so does what is
    // behind it.
    await add("follow-up");
    await add("question-answer-third");
    await worker.joinWaitingAnswer("agent");
    expect(joined).toEqual([first, first, second]);
    expect(started).toEqual([]);
    worker.close();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it("does not start a queued graph reminder if admission is revoked during the stop-mark lookup", async () => {
  const root = await mkdtemp(join(tmpdir(), "paseo-delivery-reminder-revoke-"));
  try {
    const store = new MessageQueueStore(root);
    const reminderId = "graph-run:run-1/0/1/1:reminder-1";
    await store.mutate("agent", {
      kind: "enqueue",
      operationId: reminderId,
      messageId: reminderId,
      text: "Please finish the step.",
      attachments: [],
    });
    const agent = { lifecycle: "idle", pendingPermissions: new Map(), session: {} };
    const started: string[] = [];
    let accountOrderCalls = 0;
    const inStartStopCheck = Promise.withResolvers<void>();
    const releaseStopCheck = Promise.withResolvers<void>();
    const port = createAgentQueueDelivery({
      attachments: { prompt: async (item: { text: string }) => item.text } as never,
      agentManager: {
        isRestartDraining: () => false,
        getAgent: () => agent,
        needsTimelineHydration: () => false,
        prepareAccountOrderTurn: async () => {
          accountOrderCalls += 1;
          return "proceed";
        },
        holdForAccountOrder: () => {},
        prepareQuotaReserveAdmission: async () => {},
        admitQueuedMessageQuota: async () => true,
        startQueuedMessage: (_id: string, prompt: string) => {
          started.push(prompt);
          return (async function* () {})();
        },
      } as unknown as AgentManager,
      agentStorage: {
        get: async () => {
          if (accountOrderCalls >= 2) {
            inStartStopCheck.resolve();
            await releaseStopCheck.promise;
          }
          return { id: "agent" };
        },
      } as unknown as AgentStorage,
      logger: pino({ level: "silent" }),
    });
    const worker = new QueueDeliveryWorker(store, { ...port, changed: () => {} });
    const wake = worker.wake("agent");
    await inStartStopCheck.promise;
    const resume = worker.suspend("agent");
    await store.pause("agent");
    resume();
    releaseStopCheck.resolve();
    await wake;
    worker.close();

    expect(started).toEqual([]);
    const snapshot = await store.read("agent");
    expect(snapshot.paused).toBe(true);
    expect(snapshot.items.map((item) => [item.id, item.delivery.status])).toEqual([
      [reminderId, "queued"],
    ]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
