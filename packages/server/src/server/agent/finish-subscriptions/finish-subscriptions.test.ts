import { RestartHoldError } from "../restart-hold.js";
import { createIdleRuntimeCleanup } from "../idle-runtime-cleanup/index.js";
import { HostObservationError } from "../host-operations/index.js";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test } from "vitest";
import type { WaitForFinishResult } from "@getpaseo/client/internal/daemon-client";
import { PARENT_AGENT_ID_LABEL } from "@getpaseo/protocol/agent-labels";
import {
  createAgentMessageDelivery,
  formatAgentMessage,
  type AgentMessageDelivery,
} from "../agent-messages/index.js";
import { buildStoredAgentPayload } from "../agent-projections.js";
import { createTestLogger } from "../../../test-utils/test-logger.js";
import { AgentManager } from "../agent-manager.js";
import { AgentStorage } from "../agent-storage.js";
import { ensureAgentLoaded } from "../agent-loading.js";
import { createTestAgentClient } from "../../test-utils/fake-agent-client.js";
import {
  createFinishObservation,
  createFinishSubscriptions,
  createJsonFinishSubscriptionStore,
  type FinishObservation,
  type FinishSubscriptions,
} from "./index.js";

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}
class Observation implements FinishObservation {
  waits: Array<{ signal: AbortSignal; result: ReturnType<typeof deferred<WaitForFinishResult>> }> =
    [];
  permission = deferred<void>();
  opening: Promise<void> = Promise.resolve();
  openedSignals: AbortSignal[] = [];
  async open(_record: unknown, signal: AbortSignal) {
    this.openedSignals.push(signal);
    await this.opening;
    return { next: () => this.wait(signal), close: async () => {} };
  }
  async wait(signal: AbortSignal) {
    signal.throwIfAborted();
    const result = deferred<WaitForFinishResult>();
    signal.addEventListener("abort", () => result.reject(new Error("Stopped")), { once: true });
    this.waits.push({ signal, result });
    return result.promise;
  }
  afterPermission() {
    return this.permission.promise;
  }
}
class Delivery implements AgentMessageDelivery {
  prompts: string[] = [];
  dispatches: Array<Parameters<AgentMessageDelivery["enqueue"]>[0]["onDispatch"]> = [];
  steersTaken: Array<Parameters<AgentMessageDelivery["enqueue"]>[0]["onSteerTaken"]> = [];
  acknowledgments: Array<ReturnType<typeof deferred<"steered">>> = [];
  enqueue(message: Parameters<AgentMessageDelivery["enqueue"]>[0]) {
    this.prompts.push(String(message.prompt));
    this.dispatches.push(message.onDispatch);
    this.steersTaken.push(message.onSteerTaken);
    const acknowledgment = deferred<"steered">();
    this.acknowledgments.push(acknowledgment);
    return {
      status: "queued" as const,
      messageId: "notification",
      dispatched: acknowledgment.promise,
    };
  }
  async close() {}
  async waitForDispatch() {}
}
const homes: string[] = [];
const services: FinishSubscriptions[] = [];
afterEach(async () => {
  for (const service of services.splice(0)) await service.close();
  await Promise.all(homes.splice(0).map((home) => rm(home, { recursive: true, force: true })));
});
async function scenario(
  directory?: string,
  removalFailures = 0,
  retryDelayMs = 1,
  waitForRestartHoldRelease?: (signal: AbortSignal) => Promise<void>,
  lane?: AgentMessageDelivery,
) {
  const home = directory ?? (await mkdtemp(join(tmpdir(), "finish-recovery-")));
  if (!directory) homes.push(home);
  const durableStore = createJsonFinishSubscriptionStore(home);
  const store = {
    ...durableStore,
    async remove(id: string) {
      if (removalFailures > 0) {
        removalFailures--;
        throw new Error("Subscription removal unavailable");
      }
      await durableStore.remove(id);
    },
  };
  const observation = new Observation();
  const delivery = new Delivery();
  let active = true;
  let held = false;
  let importHeld = false;
  const refusedReports: Array<{ callerAgentId: string; worker: { id: string; title: string } }> =
    [];
  const stopNoticesTaken: string[][] = [];
  const service = createFinishSubscriptions({
    store,
    onStopNoticeTaken: (child, starter, observedAt) =>
      stopNoticesTaken.push([child, starter, observedAt]),
    messages: () => lane ?? delivery,
    open: observation.open.bind(observation),
    callerIsActive: async () => active,
    callerIsHeld: async () => held,
    refuseReportToHeldCaller: async (callerAgentId, worker) => {
      if (!importHeld) return false;
      refusedReports.push({ callerAgentId, worker });
      return true;
    },
    serverId: "origin",
    logger: createTestLogger(),
    retryDelayMs,
    ...(waitForRestartHoldRelease ? { waitForRestartHoldRelease } : {}),
  });
  services.push(service);
  await service.start();
  return {
    home,
    store,
    observation,
    delivery,
    service,
    archive: () => {
      active = false;
    },
    hold: (value: boolean) => {
      held = value;
    },
    importHold: () => {
      importHeld = true;
    },
    refusedReports,
    stopNoticesTaken,
  };
}
const intent = { callerAgentId: "parent", childAgentId: "child" };
function outcome(status: "idle" | "running" | "closed" | "error" = "closed"): WaitForFinishResult {
  return {
    status: status === "error" ? "error" : "idle",
    final: buildStoredAgentPayload(
      {
        id: "child",
        provider: "codex",
        cwd: "/tmp",
        title: "Child",
        createdAt: "2026-01-01T00:00:00Z",
        updatedAt: "2026-01-01T00:00:00Z",
        labels: { "paseo.parent-agent-id": "parent" },
        lastStatus: status,
      },
      ["codex"],
    ),
    lastMessage: "Partial work saved",
    error: null,
  };
}
async function until(check: () => boolean) {
  await expect.poll(check).toBe(true);
}

test("retains intent until parent dispatch acknowledgment, then restart sends nothing", async () => {
  const first = await scenario();
  await first.service.register(intent);
  await until(() => first.observation.waits.length === 1);
  first.observation.waits[0]!.result.resolve(outcome());
  await until(() => first.delivery.prompts.length === 1);
  expect(first.delivery.prompts[0]).toContain("was closed");
  expect(first.delivery.prompts[0]).toContain("Partial work saved");
  expect(await first.store.list()).toHaveLength(1);
  // The starter counts as told only when the report started one of its turns and its delivery was
  // acknowledged: the dispatch is announced before the provider is asked, and a receipt also
  // resolves for a report the recipient skipped.
  first.delivery.dispatches[0]?.("turn_started");
  expect(first.stopNoticesTaken).toEqual([]);
  first.delivery.acknowledgments[0]!.resolve("steered");
  await expect.poll(async () => (await first.store.list()).length).toBe(0);
  expect(first.stopNoticesTaken).toEqual([["child", "parent", "2026-01-01T00:00:00.000Z"]]);
  await first.service.close();
  const restarted = await scenario(first.home);
  expect(restarted.observation.waits).toHaveLength(0);
});

test("a report saved in the starter's queue counts as told once a turn takes it", async () => {
  const daemon = await scenario();
  await daemon.service.register(intent);
  await until(() => daemon.observation.waits.length === 1);
  daemon.observation.waits[0]!.result.resolve(outcome());
  await until(() => daemon.delivery.prompts.length === 1);
  daemon.delivery.acknowledgments[0]!.resolve("steered");
  await expect.poll(async () => (await daemon.store.list()).length).toBe(0);
  expect(daemon.stopNoticesTaken).toEqual([]);
  daemon.delivery.dispatches[0]?.("turn_started");
  expect(daemon.stopNoticesTaken).toEqual([["child", "parent", "2026-01-01T00:00:00.000Z"]]);
});

// At shutdown, agent message delivery refuses a notification still waiting for the coordinator's
// turn as a restart hold. The stored outcome must arrive after restart, not a "not running" notice.
test("a notification refused at shutdown is delivered once after restart with the child's report", async () => {
  const first = await scenario(undefined, 0, 1, async () => {});
  let attempts = 0;
  first.delivery.enqueue = () => {
    attempts++;
    throw new RestartHoldError();
  };
  await first.service.register(intent);
  await until(() => first.observation.waits.length === 1);
  first.observation.waits[0]!.result.resolve(outcome("idle"));
  await until(() => attempts >= 2);
  const writing = deferred<void>();
  const release = deferred<void>();
  const put = first.store.put.bind(first.store);
  first.store.put = async (record) => {
    writing.resolve();
    await release.promise;
    await put(record);
  };
  const registering = first.service.register({ ...intent, childAgentId: "another" }, true);
  await writing.promise;
  const closing = first.service.close();
  const atClose = attempts;
  await new Promise((resolve) => setImmediate(resolve));
  expect(attempts).toBe(atClose);
  release.resolve();
  const registration = await registering;
  await registration.reject();
  await closing;
  const restarted = await scenario(first.home);
  await until(() => restarted.delivery.prompts.length === 1);
  expect(restarted.delivery.prompts[0]).toContain("finished");
  expect(restarted.delivery.prompts[0]).toContain("Partial work saved");
  expect(restarted.observation.waits).toHaveLength(0);
  restarted.delivery.acknowledgments[0]!.resolve("steered");
  await expect.poll(async () => (await restarted.store.list()).length).toBe(0);
});

test.each(["steered", "deferred"] as const)(
  "shutdown settles an in-flight terminal steer returning %s",
  async (disposition) => {
    const started = deferred<void>();
    const dispatched = deferred<"steered" | "deferred">();
    const lane = createAgentMessageDelivery({
      dispatch: async () => {
        started.resolve();
        return dispatched.promise;
      },
      schedule: (_delay, flush) => {
        queueMicrotask(flush);
        return () => {};
      },
      onError: (error) => {
        throw error;
      },
    });
    const first = await scenario(undefined, 0, 1, undefined, lane);
    await first.service.register(intent);
    await until(() => first.observation.waits.length === 1);
    first.observation.waits[0]!.result.resolve(outcome("idle"));
    await started.promise;
    lane.refuseReplayable(new RestartHoldError());
    const closing = first.service.close({ settleTerminalDeliveries: true });
    await new Promise((resolve) => setImmediate(resolve));
    dispatched.resolve(disposition);
    await closing;
    await lane.close();
    const restarted = await scenario(first.home);
    if (disposition === "deferred") {
      await until(() => restarted.delivery.prompts.length === 1);
      expect(restarted.delivery.prompts[0]).toContain("Partial work saved");
      restarted.delivery.acknowledgments[0]!.resolve("steered");
    }
    await expect.poll(async () => (await restarted.store.list()).length).toBe(0);
    expect(restarted.delivery.prompts).toHaveLength(disposition === "deferred" ? 1 : 0);
    expect(restarted.observation.waits).toHaveLength(0);
  },
);

test("restart coalesces predecessor and queued candidate into one settled notification", async () => {
  const first = await scenario();
  await first.service.register(intent);
  await first.service.register(intent, true);
  expect(await first.store.list()).toHaveLength(2);
  await first.service.close();
  const restarted = await scenario(first.home);
  await until(() => restarted.observation.waits.length === 1);
  restarted.observation.waits[0]!.result.resolve(outcome());
  await until(() => restarted.delivery.prompts.length === 1);
  restarted.delivery.acknowledgments[0]!.resolve("steered");
  await expect.poll(async () => (await restarted.store.list()).length).toBe(0);
  expect(restarted.delivery.prompts).toHaveLength(1);
});

test("rejected queued follow-up preserves the predecessor and its buffered finish", async () => {
  const state = await scenario();
  await state.service.register(intent);
  await until(() => state.observation.waits.length === 1);
  const pending = await state.service.register(intent, true);
  state.observation.waits[0]!.result.resolve(outcome("idle"));
  await Promise.resolve();
  expect(state.delivery.prompts).toHaveLength(0);
  await pending.reject();
  await until(() => state.delivery.prompts.length === 1);
  expect(await state.store.list()).toHaveLength(1);
});

test("accepted replacement ignores old idle and stale acknowledgment cannot delete new intent", async () => {
  const state = await scenario();
  await state.service.register(intent);
  await until(() => state.observation.waits.length === 1);
  state.observation.waits[0]!.result.resolve(outcome("idle"));
  await until(() => state.delivery.prompts.length === 1);
  const next = await state.service.register(intent, true);
  next.accept();
  await until(() => state.observation.waits.length === 2);
  state.delivery.acknowledgments[0]!.resolve("steered");
  await expect.poll(async () => (await state.store.list()).length).toBe(1);
  state.observation.waits[1]!.result.resolve(outcome("idle"));
  await until(() => state.delivery.prompts.length === 2);
});

test("shutdown before dispatch acknowledgment leaves intent for recovery", async () => {
  const state = await scenario();
  await state.service.register(intent);
  await until(() => state.observation.waits.length === 1);
  state.observation.waits[0]!.result.resolve(outcome());
  await until(() => state.delivery.prompts.length === 1);
  await state.service.close();
  state.delivery.acknowledgments[0]!.resolve("steered");
  const restarted = await scenario(state.home);
  await until(() => restarted.observation.waits.length === 1);
  restarted.observation.waits[0]!.result.resolve(outcome());
  await until(() => restarted.delivery.prompts.length === 1);
});

test("remote recovery before three failed observations still reports child completion", async () => {
  const first = await scenario();
  await first.service.register({ ...intent, serverId: "remote" });
  await first.service.close();
  const state = await scenario(first.home);
  await until(() => state.observation.waits.length === 1);
  state.observation.waits[0]!.result.reject(new HostObservationError("unreachable"));
  await until(() => state.observation.waits.length === 2);
  expect(await state.store.list()).toHaveLength(1);
  expect(state.delivery.prompts).toHaveLength(0);
  state.observation.waits[1]!.result.resolve(outcome("idle"));
  await until(() => state.delivery.prompts.length === 1);
  expect(state.delivery.prompts[0]).toContain("Server: remote");
});

test("archived parent suppresses delivery and removes obsolete intent", async () => {
  const state = await scenario();
  await state.service.register(intent);
  await until(() => state.observation.waits.length === 1);
  state.archive();
  state.observation.waits[0]!.result.resolve(outcome());
  await expect.poll(async () => (await state.store.list()).length).toBe(0);
  expect(state.delivery.prompts).toHaveLength(0);
});

test("a parent on import hold refuses a worker's report once, and it is not sent later", async () => {
  const state = await scenario();
  await state.service.register(intent);
  await until(() => state.observation.waits.length === 1);
  state.importHold();
  state.observation.waits[0]!.result.resolve(outcome());
  // Counted once for the owner, never offered to the parent, and the subscription ends.
  await expect.poll(async () => (await state.store.list()).length).toBe(0);
  expect(state.refusedReports).toEqual([
    { callerAgentId: "parent", worker: { id: "child", title: "Child" } },
  ]);
  expect(state.delivery.prompts).toHaveLength(0);
});

test("a quota-latched parent keeps the finish notification until the latch clears", async () => {
  const state = await scenario();
  await state.service.register(intent);
  await until(() => state.observation.waits.length === 1);
  // #659: a watching creator counts as told of the child's approvals until the outcome is captured.
  expect(state.service.isWatchedBy("parent", "child")).toBe(true);
  expect(state.service.isWatchedBy("someone-else", "child")).toBe(false);
  state.hold(true);
  state.observation.waits[0]!.result.resolve({
    ...outcome(),
    lastMessage: `Partial work saved ${"x".repeat(5000)}`,
  });
  await new Promise((resolve) => setTimeout(resolve, 50));
  expect(state.delivery.prompts).toHaveLength(0);
  expect(await state.store.list()).toHaveLength(1);
  // The outcome is captured, so the finished child's runtime may go; the caller stays protected.
  expect(state.service.hasPendingForChild("child")).toBe(false);
  expect(state.service.hasPendingForCaller("parent")).toBe(true);
  expect(state.service.isWatchedBy("parent", "child")).toBe(false);
  // A restart while the outcome waits delivers that outcome, without observing the child again.
  await expect.poll(async () => (await state.store.list())[0]?.captured?.status).toBe("idle");
  // The stored copy keeps only what the notice formats and when the child was observed.
  const stored = (await state.store.list())[0]!.captured!;
  expect(stored.lastMessage).toHaveLength(4000);
  expect(Object.keys(stored.final ?? {}).sort()).toEqual([
    "labels",
    "status",
    "title",
    "updatedAt",
  ]);
  await state.service.close();
  const restarted = await scenario(state.home);
  await until(() => restarted.delivery.prompts.length === 1);
  expect(restarted.delivery.prompts[0]).toContain("Partial work saved");
  expect(restarted.observation.openedSignals).toHaveLength(0);
  restarted.delivery.dispatches[0]?.("steered");
  restarted.delivery.acknowledgments[0]!.resolve("steered");
  await expect.poll(async () => (await restarted.store.list()).length).toBe(0);
  // One that joined a running turn ends the subscription at once, but counts when it is taken.
  expect(restarted.stopNoticesTaken).toEqual([]);
  restarted.delivery.steersTaken[0]?.();
  expect(restarted.stopNoticesTaken).toEqual([["child", "parent", "2026-01-01T00:00:00.000Z"]]);
});

test("permission checkpoint retains intent and completion reports after permission clears", async () => {
  const state = await scenario();
  await state.service.register(intent);
  await until(() => state.observation.waits.length === 1);
  const result = outcome("running");
  result.status = "permission";
  result.final!.pendingPermissions = [
    {
      id: "permission",
      name: "Write",
      input: { path: "file" },
      kind: "tool",
    } as (typeof result.final.pendingPermissions)[number],
  ];
  state.observation.waits[0]!.result.resolve(result);
  await until(() => state.delivery.prompts.length === 1);
  expect(state.delivery.prompts[0]).toContain("respond_to_permission");
  expect(await state.store.list()).toHaveLength(1);
  state.delivery.acknowledgments[0]!.resolve("steered");
  state.observation.permission.resolve();
  await until(() => state.observation.waits.length === 2);
  state.observation.waits[1]!.result.resolve(outcome("idle"));
  await until(() => state.delivery.prompts.length === 2);
});

test("coalesced unconditional follow-up survives detachment of a parent-owned creation", async () => {
  const first = await scenario();
  await first.service.register({ ...intent, requireParentOwnership: true });
  await first.service.register(intent, true);
  await first.service.close();
  const restarted = await scenario(first.home);
  await until(() => restarted.observation.waits.length === 1);
  const detached = outcome();
  detached.final!.labels = {};
  restarted.observation.waits[0]!.result.resolve(detached);
  await until(() => restarted.delivery.prompts.length === 1);
});

test("detached child suppresses a parent-owned creation subscription", async () => {
  const state = await scenario();
  await state.service.register({ ...intent, requireParentOwnership: true });
  await until(() => state.observation.waits.length === 1);
  const detached = outcome();
  detached.final!.labels = {};
  state.observation.waits[0]!.result.resolve(detached);
  await expect.poll(async () => (await state.store.list()).length).toBe(0);
  expect(state.delivery.prompts).toHaveLength(0);
});

test("detaching a child removes its parent-owned watch at once", async () => {
  const state = await scenario();
  await state.service.register({ ...intent, requireParentOwnership: true });
  await until(() => state.observation.waits.length === 1);

  await expect(state.service.removeParentOwned("child")).resolves.toBe(true);

  expect(await state.store.list()).toHaveLength(0);
  expect(state.service.isWatchedBy("parent", "child")).toBe(false);
  await expect(state.service.removeParentOwned("child")).resolves.toBe(false);
});

test("dispatch failure retains intent and retries the ordinary finish notification", async () => {
  const state = await scenario();
  await state.service.register(intent);
  await until(() => state.observation.waits.length === 1);
  state.observation.waits[0]!.result.resolve(outcome());
  await until(() => state.delivery.prompts.length === 1);
  state.delivery.acknowledgments[0]!.reject(new Error("Provider unavailable"));
  await until(() => state.delivery.prompts.length === 2);
  expect(await state.store.list()).toHaveLength(1);
  expect(state.observation.waits).toHaveLength(1);
  state.delivery.acknowledgments[1]!.resolve("steered");
  await expect.poll(async () => (await state.store.list()).length).toBe(0);
});

test("a restart hold waits for its release instead of retrying the notification", async () => {
  const release = deferred<void>();
  let waits = 0;
  const state = await scenario(undefined, 0, 1, async () => {
    waits++;
    await release.promise;
  });
  await state.service.register(intent);
  await until(() => state.observation.waits.length === 1);
  state.observation.waits[0]!.result.resolve(outcome());
  await until(() => state.delivery.prompts.length === 1);
  state.delivery.acknowledgments[0]!.reject(new RestartHoldError());
  await until(() => waits === 1);
  // No retry storm while the hold lasts, and the durable intent is kept.
  await new Promise((resolve) => setTimeout(resolve, 50));
  expect(state.delivery.prompts).toHaveLength(1);
  expect(await state.store.list()).toHaveLength(1);
  release.resolve();
  await until(() => state.delivery.prompts.length === 2);
  state.delivery.acknowledgments[1]!.resolve("steered");
  await expect.poll(async () => (await state.store.list()).length).toBe(0);
});

test("error and missing-child notifications never claim successful completion", async () => {
  const state = await scenario();
  await state.service.register(intent);
  await until(() => state.observation.waits.length === 1);
  state.observation.waits[0]!.result.resolve(outcome("error"));
  await until(() => state.delivery.prompts.length === 1);
  expect(state.delivery.prompts[0]).toContain("errored");
  await state.service.register({ ...intent, childAgentId: "missing-child" });
  await until(() => state.observation.waits.length === 2);
  state.observation.waits[1]!.result.resolve({
    status: "error",
    final: null,
    error: "Agent not found: missing-child",
    lastMessage: null,
  });
  await until(() => state.delivery.prompts.length === 2);
  expect(state.delivery.prompts[1]).toContain("is unavailable");
  expect(state.delivery.prompts[1]).not.toContain("finished");
});

test("finish notification limits a long last response and points to activity for the remainder", async () => {
  const state = await scenario();
  await state.service.register(intent);
  await until(() => state.observation.waits.length === 1);
  const result = outcome("idle");
  result.lastMessage = "x".repeat(4100);
  state.observation.waits[0]!.result.resolve(result);
  await until(() => state.delivery.prompts.length === 1);
  expect(state.delivery.prompts[0]).toContain("x".repeat(4000));
  expect(state.delivery.prompts[0]).not.toContain("x".repeat(4001));
  expect(state.delivery.prompts[0]).toContain("get_agent_activity");
});

test("three failed remote observations consume intent only after unavailable-notification acknowledgment", async () => {
  const state = await scenario();
  await state.service.register({ ...intent, serverId: "remote" });
  for (let attempt = 0; attempt < 3; attempt++) {
    await until(() => state.observation.waits.length === attempt + 1);
    expect(state.delivery.prompts).toEqual([]);
    state.observation.waits[attempt]!.result.reject(new HostObservationError("unreachable"));
  }
  await until(() => state.delivery.prompts.length === 1);
  expect(state.delivery.prompts[0]).toContain(
    "Could not observe child agent child on host remote after three failed attempts.",
  );
  expect(state.delivery.prompts[0]).toContain("Status of child agent child (child) is unknown.");
  expect(state.delivery.prompts[0]).not.toContain("finished.");
  expect(await state.store.list()).toHaveLength(1);
  expect(state.observation.waits).toHaveLength(3);
  state.delivery.acknowledgments[0]!.resolve("steered");
  await expect.poll(async () => (await state.store.list()).length).toBe(0);
  await state.service.close();
  const restarted = await scenario(state.home);
  expect(restarted.observation.waits).toEqual([]);
  expect(restarted.delivery.prompts).toEqual([]);
});

test("connecting does not spend the remote failure budget and recovery before three failures still completes", async () => {
  const state = await scenario();
  await state.service.register({ ...intent, serverId: "remote" });
  for (let attempt = 0; attempt < 4; attempt++) {
    await until(() => state.observation.waits.length === attempt + 1);
    expect(state.delivery.prompts).toEqual([]);
    state.observation.waits[attempt]!.result.reject(new HostObservationError("connecting"));
  }
  for (let attempt = 4; attempt < 6; attempt++) {
    await until(() => state.observation.waits.length === attempt + 1);
    expect(state.delivery.prompts).toEqual([]);
    state.observation.waits[attempt]!.result.reject(new HostObservationError("unreachable"));
  }
  await until(() => state.observation.waits.length === 7);
  expect(state.delivery.prompts).toEqual([]);
  state.observation.waits[6]!.result.resolve(outcome("idle"));
  await until(() => state.delivery.prompts.length === 1);
  expect(state.delivery.prompts[0]).toContain("finished.");
});

test("removed-host notice retries parent dispatch without observing again or deleting unacknowledged intent", async () => {
  const state = await scenario();
  await state.service.register({ ...intent, serverId: "remote" });
  await until(() => state.observation.waits.length === 1);
  state.observation.waits[0]!.result.reject(new HostObservationError("removed"));
  await until(() => state.delivery.prompts.length === 1);
  expect(state.delivery.prompts[0]).toContain("Host remote was removed or is unavailable.");
  expect(state.delivery.prompts[0]).toContain("Status of child agent child (child) is unknown.");
  state.delivery.acknowledgments[0]!.reject(new Error("Parent provider unavailable"));
  await until(() => state.delivery.prompts.length === 2);
  expect(state.delivery.prompts[1]).toBe(state.delivery.prompts[0]);
  expect(state.observation.waits).toHaveLength(1);
  expect(await state.store.list()).toHaveLength(1);
  state.delivery.acknowledgments[1]!.resolve("steered");
  await expect.poll(async () => (await state.store.list()).length).toBe(0);
});

test("failed removal after dispatch acknowledgment retries only storage, preserving the accepted outcome", async () => {
  const state = await scenario(undefined, 2, 1000);
  await state.service.register(intent);
  await until(() => state.observation.waits.length === 1);
  state.observation.waits[0]!.result.resolve(outcome("idle"));
  await until(() => state.delivery.prompts.length === 1);
  state.delivery.acknowledgments[0]!.resolve("steered");
  await expect.poll(async () => (await state.store.list()).length, { timeout: 10000 }).toBe(0);
  expect(state.delivery.prompts).toHaveLength(1);
  expect(state.delivery.prompts[0]).toContain("finished.");
  expect(state.observation.waits).toHaveLength(1);
});

test("shutdown during observation setup owns rejection of the already-canceled next result", async () => {
  const state = await scenario();
  const opening = deferred<void>();
  state.observation.opening = opening.promise;
  await state.service.register(intent);
  await until(() => state.observation.openedSignals.length === 1);
  const closing = state.service.close();
  await until(() => state.observation.openedSignals[0]!.aborted);
  opening.resolve();
  await closing;
  expect(await state.store.list()).toHaveLength(1);
  expect(state.delivery.prompts).toEqual([]);
});

test("remote finish intent protects its caller through registration, observation and delivery", async () => {
  const s = await scenario();
  let time = 61 * 60_000;
  let collected = false;
  const runtime = {
    identity: {},
    agentId: "parent",
    parentAgentId: undefined,
    provider: "test",
    sessionId: "parent",
    lastActivityAt: 0,
    isEligible: () => !collected,
    closeIfEligible: async (revalidate: () => boolean) => {
      if (!revalidate()) return false;
      collected = true;
      return true;
    },
  };
  const cleanup = createIdleRuntimeCleanup({
    enabled: true,
    logger: createTestLogger(),
    now: () => time,
    runtimes: () => (collected ? [] : [runtime]),
    isProtected: (agentId) => s.service.hasPendingForCaller(agentId),
    schedule: () => () => {},
  });
  const savedPut = s.store.put.bind(s.store);
  const writing = deferred<void>();
  s.store.put = async (record) => {
    await writing.promise;
    await savedPut(record);
  };
  const registration = s.service.register({ ...intent, serverId: "remote" }, true);
  const protectedDuringRegistration = s.service.hasPendingForCaller?.("parent") ?? false;
  writing.resolve();
  const accepted = await registration;
  expect(protectedDuringRegistration).toBe(true);
  expect((await cleanup.sweep()).collected).toEqual([]);
  expect(s.service.hasPendingForCaller("parent")).toBe(true);
  accepted.accept();
  await until(() => s.observation.waits.length === 1);
  expect(s.service.hasPendingForCaller("parent")).toBe(true);
  s.observation.waits[0]!.result.resolve(outcome());
  await until(() => s.delivery.prompts.length === 1);
  expect(s.service.hasPendingForCaller("parent")).toBe(true);
  s.delivery.acknowledgments[0]!.resolve("steered");
  await until(() => !s.service.hasPendingForCaller("parent"));
  expect(await s.store.list()).toEqual([]);
  time = 62 * 60_000;
  expect((await cleanup.sweep()).collected).toEqual([]);
  time = 122 * 60_000;
  expect((await cleanup.sweep()).collected).toHaveLength(1);
  await cleanup.close();
});

test("finish recovery protects callers before durable intent has loaded", async () => {
  const s = await scenario();
  await s.service.register({ ...intent, serverId: "remote" });
  await s.service.close();
  const loading = deferred<void>();
  const recovered = createFinishSubscriptions({
    store: {
      ...s.store,
      list: async () => {
        await loading.promise;
        return s.store.list();
      },
    },
    messages: () => s.delivery,
    open: s.observation.open.bind(s.observation),
    callerIsActive: async () => true,
    serverId: "origin",
    logger: createTestLogger(),
  });
  services.push(recovered);
  expect(recovered.hasPendingForCaller("parent")).toBe(true);
  const starting = recovered.start();
  expect(recovered.hasPendingForCaller("parent")).toBe(true);
  loading.resolve();
  await starting;
  expect(recovered.hasPendingForCaller("parent")).toBe(true);
  expect(recovered.hasPendingForCaller("unrelated")).toBe(false);
});

/**
 * A daemon restart: the previous worker closed or archived the child at shutdown, and a fresh
 * manager on the same storage restores the durable subscription with the real local observation.
 */
async function restartedDaemon(
  shutdown: "close" | "archive",
  adopting: boolean,
  options: { reopenFails?: boolean; startedByCaller?: boolean; sessionReady?: Promise<void> } = {},
) {
  const home = await mkdtemp(join(tmpdir(), "finish-restart-"));
  homes.push(home);
  const logger = createTestLogger();
  const storage = new AgentStorage(join(home, "agents"), logger);
  const turnHeld = deferred<void>();
  const clients = {
    codex: createTestAgentClient("codex", {
      beforeResumeSession: async () => {
        if (options.reopenFails) throw new Error("Provider unavailable");
      },
      beforeTurnComplete: (prompt) =>
        String(prompt).includes("HOLD") ? turnHeld.promise : Promise.resolve(),
    }),
  };
  if (options.sessionReady) {
    const { sessionReady } = options;
    const resume = clients.codex.resumeSession.bind(clients.codex);
    clients.codex.resumeSession = async (...args) => {
      const session = await resume(...args);
      const modes = session.getAvailableModes.bind(session);
      // A child is loading until its session has answered this.
      session.getAvailableModes = async () => {
        await sessionReady;
        return modes();
      };
      return session;
    };
  }
  const before = new AgentManager({ clients, registry: storage, logger });
  const child = await before.createAgent(
    { provider: "codex", cwd: home, modeId: "full-access" },
    undefined,
    {
      workspaceId: undefined,
      ...(options.startedByCaller ? { labels: { [PARENT_AGENT_ID_LABEL]: "parent" } } : {}),
    },
  );
  await (shutdown === "archive" ? before.archiveAgent(child.id) : before.closeAgent(child.id));
  const store = createJsonFinishSubscriptionStore(home);
  await store.put({ id: "durable", callerAgentId: "parent", childAgentId: child.id });
  const manager = new AgentManager({ clients, registry: storage, logger });
  const adoptions = new Set(adopting ? [child.id] : []);
  const delivery = new Delivery();
  const start = async () => {
    const service = createFinishSubscriptions({
      store,
      messages: () => delivery,
      callerIsActive: async () => true,
      serverId: "origin",
      logger,
      retryDelayMs: 1,
      onStopNoticeTaken: (childAgentId, starterAgentId, observedAt) =>
        void manager.noteStopNoticeTaken(childAgentId, starterAgentId, observedAt),
      ...createFinishObservation({
        agentManager: manager,
        agentStorage: storage,
        waitForResume: async () => {},
        messages: () => delivery,
        hosts: () => {
          throw new Error("No remote hosts");
        },
        pendingAdoption: (agentId) => adoptions.has(agentId),
        serverId: "origin",
        logger,
      }),
    });
    services.push(service);
    await service.start();
    return service;
  };
  // The child's session reopens busy (an adopted turn, or a resume) and its turn completes.
  const finishChildTurn = async () => {
    const reported = delivery.prompts.length;
    await ensureAgentLoaded(child.id, { agentManager: manager, agentStorage: storage, logger });
    const turn = (async () => {
      for await (const _event of manager.streamAgent(child.id, "HOLD work")) {
        /* drain the turn */
      }
    })();
    await until(() => manager.getAgent(child.id)?.lifecycle === "running");
    adoptions.delete(child.id);
    await new Promise((resolve) => setTimeout(resolve, 2 * 250));
    // A busy reopened child reports nothing until its turn really completes.
    expect(delivery.prompts).toHaveLength(reported);
    turnHeld.resolve();
    await turn;
  };
  // The adoption load applies a turn that finished during the restart as history: the child
  // arrives idle and no live turn_completed is emitted.
  const adoptFinished = async () => {
    await ensureAgentLoaded(child.id, { agentManager: manager, agentStorage: storage, logger });
    adoptions.delete(child.id);
  };
  const settle = () => new Promise((resolve) => setTimeout(resolve, 50));
  // The adoption load gave up without loading the child.
  const abandonAdoption = () => adoptions.delete(child.id);
  // When a client's copy of the stored child says its starter was told of its latest stop.
  const starterToldAt = async () => {
    const record = await storage.get(child.id);
    return record ? buildStoredAgentPayload(record, ["codex"]).stopSeenByParentAt : undefined;
  };
  // What the child's queue still holds, read the way the daemon reads it.
  const queue: Array<{ id: string; text: string }> = [];
  manager.setMessageQueueControl({
    read: async () => ({
      agentId: child.id,
      revision: 1,
      paused: false,
      items: queue.map((item) => ({ ...item, delivery: { status: "queued" } })),
    }),
    wake: () => {},
    pause: async () => {},
    acceptedHistory: async () => [],
    recordProviderMessageId: async () => {},
    reconcileHistory: async () => {},
    suppressHistoryRestoration: async () => {},
    queueRestartContinuation: async () => {},
  } as never);
  return {
    child,
    storage,
    logger,
    queue,
    manager,
    store,
    delivery,
    start,
    finishChildTurn,
    adoptFinished,
    abandonAdoption,
    settle,
    starterToldAt,
  };
}

test("guarded archive delivers a terminal close to the worker's finish observer", async () => {
  const home = await mkdtemp(join(tmpdir(), "finish-guarded-archive-"));
  homes.push(home);
  const logger = createTestLogger();
  const storage = new AgentStorage(join(home, "agents"), logger);
  const manager = new AgentManager({
    clients: { codex: createTestAgentClient("codex") },
    registry: storage,
    logger,
  });
  const parent = { serverId: "origin", agentId: "parent" };
  const child = await manager.createAgent({ provider: "codex", cwd: home }, undefined, {
    labels: { [PARENT_AGENT_ID_LABEL]: parent.agentId },
    workspaceId: undefined,
  });
  const delivery = new Delivery();
  const dispatch = deferred<void>();
  delivery.waitForDispatch = () => dispatch.promise;
  const observation = await createFinishObservation({
    agentManager: manager,
    agentStorage: storage,
    waitForResume: async () => {},
    messages: () => delivery,
    hosts: () => {
      throw new Error("No remote hosts");
    },
    serverId: parent.serverId,
    logger,
  }).open(
    { id: "watch", callerAgentId: parent.agentId, childAgentId: child.id },
    AbortSignal.timeout(2_000),
  );
  try {
    await expect(
      manager.archiveAgent(child.id, { parent, workerServerId: parent.serverId }),
    ).resolves.toEqual({ archivedAt: expect.any(String) });
    await expect(observation.next()).resolves.toMatchObject({
      final: { id: child.id, status: "closed" },
    });
  } finally {
    await observation.close();
    dispatch.resolve();
    if (manager.getAgent(child.id)) await manager.closeAgent(child.id);
  }
});

test("a subscription armed before a restart delivers the adopted child's completion once", async () => {
  const daemon = await restartedDaemon("close", true);
  await daemon.start();
  // The shutdown left the child stored as closed; that is not its outcome.
  await daemon.settle();
  expect(daemon.delivery.prompts).toHaveLength(0);
  await daemon.finishChildTurn();
  await until(() => daemon.delivery.prompts.length === 1);
  expect(daemon.delivery.prompts[0]).toContain("finished");
  daemon.delivery.acknowledgments[0]!.resolve("steered");
  await expect.poll(async () => (await daemon.store.list()).length).toBe(0);
  await daemon.settle();
  expect(daemon.delivery.prompts).toHaveLength(1);
});

test("a watch registered for a child already at rest reports it once", async () => {
  // A re-attach restores the parent's watch this way: a child that finished while detached
  // has no one left to report it, so the new watch must.
  const daemon = await restartedDaemon("close", false);
  await daemon.store.remove("durable");
  const service = await daemon.start();
  await daemon.settle();
  expect(daemon.delivery.prompts).toHaveLength(0);
  await service.register({ callerAgentId: "parent", childAgentId: daemon.child.id });
  await until(() => daemon.delivery.prompts.length === 1);
  expect(daemon.delivery.prompts[0]).toContain("is not running");
  daemon.delivery.acknowledgments[0]!.resolve("steered");
  await daemon.settle();
  expect(daemon.delivery.prompts).toHaveLength(1);
});

test("a restart-time close reports the child is not running once and keeps the subscription", async () => {
  const daemon = await restartedDaemon("close", false, { startedByCaller: true });
  const first = await daemon.start();
  await until(() => daemon.delivery.prompts.length === 1);
  expect(daemon.delivery.prompts[0]).toContain("is not running");
  expect(daemon.delivery.prompts[0]).not.toContain("was closed");
  daemon.delivery.steersTaken[0]?.();
  daemon.delivery.acknowledgments[0]!.resolve("steered");
  await expect.poll(async () => (await daemon.store.list())[0]?.notRunningNoticeSent).toBe(true);
  // The starter now counts as told, and clients hear of it. Re-sending the stored child's state
  // for that, or for any other fact such as its unread mark, is not the child's end: the watch
  // stays and nothing more is reported.
  await expect.poll(daemon.starterToldAt).toEqual(expect.any(String));
  await daemon.manager.markAgentUnread(daemon.child.id);
  await daemon.settle();
  expect(daemon.delivery.prompts).toHaveLength(1);
  expect(await daemon.store.list()).toHaveLength(1);
  // Another restart does not repeat the notice.
  await first.close();
  await daemon.start();
  await daemon.settle();
  expect(daemon.delivery.prompts).toHaveLength(1);
  // The armed subscription reports the child's real outcome once its session reopens.
  await daemon.finishChildTurn();
  await until(() => daemon.delivery.prompts.length === 2);
  expect(daemon.delivery.prompts[1]).toContain("finished");
  // Running again took the child past the stop its starter had been told of.
  expect(await daemon.starterToldAt()).toBeUndefined();
  daemon.delivery.steersTaken[1]?.();
  daemon.delivery.acknowledgments[1]!.resolve("steered");
  await expect.poll(async () => (await daemon.store.list()).length).toBe(0);
  await expect.poll(daemon.starterToldAt).toEqual(expect.any(String));
});

test("an archived child still reports closed and ends the subscription", async () => {
  const daemon = await restartedDaemon("archive", false);
  await daemon.start();
  await until(() => daemon.delivery.prompts.length === 1);
  expect(daemon.delivery.prompts[0]).toContain("was closed");
  daemon.delivery.acknowledgments[0]!.resolve("steered");
  await expect.poll(async () => (await daemon.store.list()).length).toBe(0);
});

test("a turn the adoption load applies as history is still reported once", async () => {
  const daemon = await restartedDaemon("close", true);
  await daemon.start();
  await daemon.settle();
  await daemon.adoptFinished();
  await until(() => daemon.delivery.prompts.length === 1);
  expect(daemon.delivery.prompts[0]).toContain("finished");
});

const savedMessage = (agentId: string) => ({
  id: "auto-task",
  text: formatAgentMessage({ id: "task", source: { kind: "agent-message", agentId }, text: "Go" }),
});

// Its earlier reply is not the result of a message that has not gone out.
test.each(["adopted at rest", "still loading", "stored idle by a crash"] as const)(
  "a child %s is not reported while its watcher's message waits in its queue",
  async (state) => {
    const sessionReady = deferred<void>();
    const daemon = await restartedDaemon("close", state === "adopted at rest", {
      sessionReady: sessionReady.promise,
    });
    daemon.queue.push(savedMessage("parent"));
    if (state === "adopted at rest") {
      sessionReady.resolve();
      await daemon.start();
      await daemon.adoptFinished();
    } else if (state === "still loading") {
      const loading = ensureAgentLoaded(daemon.child.id, {
        agentManager: daemon.manager,
        agentStorage: daemon.storage,
        logger: daemon.logger,
      });
      await until(() => daemon.manager.getAgent(daemon.child.id)?.lifecycle === "initializing");
      await daemon.start();
      await daemon.settle();
      sessionReady.resolve();
      await loading;
    } else {
      const stored = await daemon.storage.get(daemon.child.id);
      await daemon.storage.upsert({ ...stored!, lastStatus: "idle" });
      sessionReady.resolve();
      await daemon.start();
    }
    await new Promise((resolve) => setTimeout(resolve, 2 * 250));
    expect(daemon.delivery.prompts).toHaveLength(0);
    daemon.queue.length = 0;
    await daemon.finishChildTurn();
    await until(() => daemon.delivery.prompts.length === 1);
    expect(daemon.delivery.prompts[0]).toContain("finished");
    daemon.delivery.acknowledgments[0]!.resolve("steered");
    await expect.poll(async () => (await daemon.store.list()).length).toBe(0);
  },
);

test("a task that ended during a restart is reported although another thread's message waits", async () => {
  const daemon = await restartedDaemon("close", true);
  daemon.queue.push(savedMessage("someone-else"));
  await daemon.start();
  await daemon.adoptFinished();
  await until(() => daemon.delivery.prompts.length === 1);
  expect(daemon.delivery.prompts[0]).toContain("finished");
});

test("an adoption that cannot be reopened ends the watch with an honest notice", async () => {
  const daemon = await restartedDaemon("close", true, { reopenFails: true });
  const service = await daemon.start();
  await daemon.settle();
  daemon.abandonAdoption();
  await until(() => daemon.delivery.prompts.length === 1);
  expect(daemon.delivery.prompts[0]).toContain("could not be reopened");
  expect(daemon.delivery.prompts[0]).not.toContain(") finished.");
  daemon.delivery.acknowledgments[0]!.resolve("steered");
  await expect.poll(async () => (await daemon.store.list()).length).toBe(0);
  expect(service.hasPendingForChild(daemon.child.id)).toBe(false);
  expect(service.hasPendingForCaller("parent")).toBe(false);
});
