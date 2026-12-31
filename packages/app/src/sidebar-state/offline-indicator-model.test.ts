import { describe, expect, it } from "vitest";
import { resolveOfflineIndicatorCondition } from "./offline-indicator-model";

describe("resolveOfflineIndicatorCondition", () => {
  it("suppresses offline notices during initial load when the device is online", () => {
    expect(
      resolveOfflineIndicatorCondition({
        demo: false,
        deviceOffline: false,
        syncStatus: "pending",
        syncError: "Sidebar host is disconnected",
        retrying: false,
        hasCompletedInitialLoad: false,
        hostConnectionStatus: "offline",
      }),
    ).toEqual({ active: false, immediate: false, copy: null });

    expect(
      resolveOfflineIndicatorCondition({
        demo: false,
        deviceOffline: false,
        syncStatus: "loading",
        retrying: false,
        hasCompletedInitialLoad: false,
        hostConnectionStatus: "connecting",
      }),
    ).toEqual({ active: false, immediate: false, copy: null });
  });

  it("surfaces immediately during initial load when the device itself is offline", () => {
    expect(
      resolveOfflineIndicatorCondition({
        demo: false,
        deviceOffline: true,
        syncStatus: "loading",
        retrying: false,
        hasCompletedInitialLoad: false,
        hostConnectionStatus: "connecting",
      }),
    ).toEqual({
      active: true,
      immediate: true,
      copy: {
        busy: false,
        title: "You are offline",
        description: "Host unavailable while offline. Tap to retry.",
        testID: "sidebar-sync-error",
      },
    });
  });

  it("surfaces with a grace delay when the host becomes unreachable after initial load", () => {
    expect(
      resolveOfflineIndicatorCondition({
        demo: false,
        deviceOffline: false,
        syncStatus: "pending",
        syncError: "Sidebar host is disconnected",
        retrying: false,
        hasCompletedInitialLoad: true,
        hostConnectionStatus: "offline",
      }),
    ).toEqual({
      active: true,
      immediate: false,
      copy: {
        busy: false,
        title: "Host unavailable",
        description: "Sidebar sync paused. Tap to retry.",
        testID: "sidebar-sync-error",
      },
    });

    expect(
      resolveOfflineIndicatorCondition({
        demo: false,
        deviceOffline: false,
        syncStatus: "synced",
        retrying: false,
        hasCompletedInitialLoad: true,
        hostConnectionStatus: "offline",
      }),
    ).toEqual({
      active: true,
      immediate: false,
      copy: {
        busy: false,
        title: "Host unavailable",
        description: "Connection lost. Tap to retry.",
        testID: "sidebar-sync-error",
      },
    });
  });

  it("formats non-disconnect sync errors and hides normal online syncing", () => {
    expect(
      resolveOfflineIndicatorCondition({
        demo: false,
        deviceOffline: false,
        syncStatus: "pending",
        syncError: "Network unreachable",
        retrying: false,
        hasCompletedInitialLoad: true,
        hostConnectionStatus: "online",
      }),
    ).toEqual({
      active: true,
      immediate: false,
      copy: {
        busy: false,
        title: "Sidebar sync paused",
        description: "Network unreachable. Tap to retry.",
        testID: "sidebar-sync-error",
      },
    });

    expect(
      resolveOfflineIndicatorCondition({
        demo: false,
        deviceOffline: false,
        syncStatus: "syncing",
        retrying: false,
        hasCompletedInitialLoad: true,
        hostConnectionStatus: "online",
      }),
    ).toEqual({ active: false, immediate: false, copy: null });
  });

  it("shows retrying feedback immediately and never renders in demo mode", () => {
    expect(
      resolveOfflineIndicatorCondition({
        demo: false,
        deviceOffline: false,
        syncStatus: "pending",
        syncError: "Sidebar host is disconnected",
        retrying: true,
        hasCompletedInitialLoad: true,
        hostConnectionStatus: "offline",
      }),
    ).toEqual({
      active: true,
      immediate: true,
      copy: {
        busy: true,
        title: "Reconnecting to host…",
        description: "Checking host connection and retrying sync.",
        testID: "sidebar-sync-pending",
      },
    });

    expect(
      resolveOfflineIndicatorCondition({
        demo: true,
        deviceOffline: true,
        syncStatus: "pending",
        syncError: "Sidebar host is disconnected",
        retrying: false,
        hasCompletedInitialLoad: true,
        hostConnectionStatus: "offline",
      }),
    ).toEqual({ active: false, immediate: false, copy: null });
  });
});
