import { describe, expect, it } from "vitest";
import {
  OFFLINE_DISCONNECT_GRACE_MS,
  OFFLINE_INITIAL_LOAD_GRACE_MS,
  resolveOfflineIndicatorCondition,
} from "./offline-indicator-model";

describe("resolveOfflineIndicatorCondition", () => {
  it("uses the longer initial-outage grace while initial load is connecting or offline, and stays inactive once idle or online", () => {
    expect(
      resolveOfflineIndicatorCondition({
        demo: false,
        deviceOffline: false,
        syncStatus: "loading",
        retrying: false,
        hasCompletedInitialLoad: false,
        hostConnectionStatus: "idle",
      }),
    ).toEqual({ active: false, graceMs: 0, copy: null });

    expect(
      resolveOfflineIndicatorCondition({
        demo: false,
        deviceOffline: false,
        syncStatus: "loading",
        retrying: false,
        hasCompletedInitialLoad: false,
        hostConnectionStatus: "connecting",
      }),
    ).toEqual({
      active: true,
      graceMs: OFFLINE_INITIAL_LOAD_GRACE_MS,
      copy: {
        busy: false,
        title: "Host unavailable",
        description: "Unable to reach host. Tap to retry.",
        testID: "sidebar-sync-error",
      },
    });

    expect(
      resolveOfflineIndicatorCondition({
        demo: false,
        deviceOffline: false,
        syncStatus: "local",
        retrying: false,
        hasCompletedInitialLoad: false,
        hostConnectionStatus: "offline",
      }),
    ).toEqual({
      active: true,
      graceMs: OFFLINE_INITIAL_LOAD_GRACE_MS,
      copy: {
        busy: false,
        title: "Host unavailable",
        description: "Unable to reach host. Tap to retry.",
        testID: "sidebar-sync-error",
      },
    });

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
    ).toEqual({
      active: true,
      graceMs: OFFLINE_INITIAL_LOAD_GRACE_MS,
      copy: {
        busy: false,
        title: "Host unavailable",
        description: "Sidebar sync paused. Tap to retry.",
        testID: "sidebar-sync-error",
      },
    });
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
      graceMs: 0,
      copy: {
        busy: false,
        title: "You are offline",
        description: "Host unavailable while offline. Tap to retry.",
        testID: "sidebar-sync-error",
      },
    });
  });

  it("surfaces with the shorter disconnect grace when the host becomes unreachable after initial load", () => {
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
      graceMs: OFFLINE_DISCONNECT_GRACE_MS,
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
      graceMs: OFFLINE_DISCONNECT_GRACE_MS,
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
      graceMs: OFFLINE_DISCONNECT_GRACE_MS,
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
    ).toEqual({ active: false, graceMs: 0, copy: null });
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
      graceMs: 0,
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
    ).toEqual({ active: false, graceMs: 0, copy: null });
  });
});
