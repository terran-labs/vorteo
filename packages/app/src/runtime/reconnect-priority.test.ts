import { afterEach, describe, expect, it, vi } from "vitest";
import { ReconnectPriorityCoordinator } from "./reconnect-priority";

describe("ReconnectPriorityCoordinator", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("defaults to deferred-ready when no critical reconnect window is active", () => {
    const coordinator = new ReconnectPriorityCoordinator();
    expect(coordinator.isDeferredReady("srv_idle")).toBe(true);
    const ran = vi.fn();
    coordinator.scheduleAfterCriticalHydration("srv_idle", ran);
    expect(ran).toHaveBeenCalledTimes(1);
  });

  it("holds deferred work during critical hydration and releases shortly after directory settles", async () => {
    vi.useFakeTimers();
    const coordinator = new ReconnectPriorityCoordinator({
      maxWaitMs: 1_200,
      settleDelayMs: 50,
    });
    const listener = vi.fn();
    const unsub = coordinator.subscribe("srv_1", listener);

    coordinator.beginCriticalHydration("srv_1", "1:1");
    expect(coordinator.isDeferredReady("srv_1")).toBe(false);

    const deferredTask = vi.fn();
    coordinator.scheduleAfterCriticalHydration("srv_1", deferredTask);
    expect(deferredTask).not.toHaveBeenCalled();

    coordinator.markCriticalDirectoryReady("srv_1");
    expect(deferredTask).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(49);
    expect(deferredTask).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(1);
    expect(coordinator.isDeferredReady("srv_1")).toBe(true);
    expect(deferredTask).toHaveBeenCalledTimes(1);
    expect(listener).toHaveBeenCalledTimes(2);
    unsub();
  });

  it("releases deferred work at the bounded ceiling even if critical sync stalls", async () => {
    vi.useFakeTimers();
    const coordinator = new ReconnectPriorityCoordinator({
      maxWaitMs: 1_200,
      settleDelayMs: 50,
    });

    coordinator.beginCriticalHydration("srv_slow", "1:1");
    const deferredTask = vi.fn();
    coordinator.scheduleAfterCriticalHydration("srv_slow", deferredTask);

    await vi.advanceTimersByTimeAsync(1_199);
    expect(deferredTask).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(1);
    expect(coordinator.isDeferredReady("srv_slow")).toBe(true);
    expect(deferredTask).toHaveBeenCalledTimes(1);
  });

  it("cancels queued deferred work when the host disconnects before settlement", async () => {
    vi.useFakeTimers();
    const coordinator = new ReconnectPriorityCoordinator({
      maxWaitMs: 1_200,
      settleDelayMs: 50,
    });

    coordinator.beginCriticalHydration("srv_drop", "1:1");
    const deferredTask = vi.fn();
    coordinator.scheduleAfterCriticalHydration("srv_drop", deferredTask);

    coordinator.markHostDisconnected("srv_drop");
    await vi.advanceTimersByTimeAsync(2_000);
    expect(deferredTask).not.toHaveBeenCalled();
  });
});
