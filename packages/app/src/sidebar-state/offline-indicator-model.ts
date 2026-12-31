import type { HostRuntimeConnectionStatus } from "@/runtime/host-runtime";
import type { SidebarSyncStatus } from "./sync";

/**
 * Delay before surfacing a post-load host disconnect while the device itself is still online,
 * absorbing brief foreground-resume reconnects without flashing the offline cloud icon.
 */
export const OFFLINE_DISCONNECT_GRACE_MS = 2500;

export interface OfflineIndicatorInput {
  demo: boolean;
  deviceOffline: boolean;
  syncStatus: SidebarSyncStatus | "local";
  syncError?: string;
  retrying: boolean;
  /** True once the interface has completed initial load (synced sidebar state or hydrated a host). */
  hasCompletedInitialLoad: boolean;
  /** Live connection status of the sidebar authority host, when known. */
  hostConnectionStatus?: HostRuntimeConnectionStatus;
}

export interface OfflineIndicatorCopy {
  busy: boolean;
  title: string;
  description: string;
  testID: "sidebar-sync-pending" | "sidebar-sync-error";
}

export interface OfflineIndicatorCondition {
  /** True when the indicator should appear once any disconnect grace period settles. */
  active: boolean;
  /** True when the indicator should appear immediately without waiting for the grace period. */
  immediate: boolean;
  copy: OfflineIndicatorCopy | null;
}

const DISCONNECTED_ERROR = "Sidebar host is disconnected";

function isHostUnavailable(status?: HostRuntimeConnectionStatus): boolean {
  return status === "offline" || status === "error";
}

function buildRetryingCopy(deviceOffline: boolean, disconnected: boolean): OfflineIndicatorCopy {
  if (deviceOffline) {
    return {
      busy: true,
      title: "Reconnecting…",
      description: "Device appears offline. Retrying connection.",
      testID: "sidebar-sync-pending",
    };
  }
  if (disconnected) {
    return {
      busy: true,
      title: "Reconnecting to host…",
      description: "Checking host connection and retrying sync.",
      testID: "sidebar-sync-pending",
    };
  }
  return {
    busy: true,
    title: "Retrying sidebar sync…",
    description: "Refreshing your sidebar state.",
    testID: "sidebar-sync-pending",
  };
}

function buildPendingCopy(syncError: string | undefined): OfflineIndicatorCopy {
  if (syncError === DISCONNECTED_ERROR) {
    return {
      busy: false,
      title: "Host unavailable",
      description: "Sidebar sync paused. Tap to retry.",
      testID: "sidebar-sync-error",
    };
  }
  if (syncError) {
    return {
      busy: false,
      title: "Sidebar sync paused",
      description: `${syncError}. Tap to retry.`,
      testID: "sidebar-sync-error",
    };
  }
  return {
    busy: false,
    title: "Sidebar sync paused",
    description: "Tap to retry sidebar sync.",
    testID: "sidebar-sync-error",
  };
}

/**
 * Decides whether the compact offline cloud indicator should be active, whether it bypasses the
 * disconnect grace period, and what tooltip/accessibility copy it displays.
 *
 * Initial-load suppression rule: never surface the indicator during the initial load sequence
 * unless the device itself is genuinely offline (`navigator.onLine === false`) or the user has
 * explicitly triggered a retry. Once the interface has completed initial load, surface it when
 * sidebar sync enters `pending` or the sidebar host drops to `offline` / `error`.
 */
export function resolveOfflineIndicatorCondition(
  input: OfflineIndicatorInput,
): OfflineIndicatorCondition {
  if (input.demo) {
    return { active: false, immediate: false, copy: null };
  }

  const disconnected =
    input.syncError === DISCONNECTED_ERROR || isHostUnavailable(input.hostConnectionStatus);

  if (input.retrying) {
    return {
      active: true,
      immediate: true,
      copy: buildRetryingCopy(input.deviceOffline, disconnected),
    };
  }

  if (input.deviceOffline) {
    return {
      active: true,
      immediate: true,
      copy: {
        busy: false,
        title: "You are offline",
        description: "Host unavailable while offline. Tap to retry.",
        testID: "sidebar-sync-error",
      },
    };
  }

  if (!input.hasCompletedInitialLoad) {
    return { active: false, immediate: false, copy: null };
  }

  if (input.syncStatus === "pending") {
    return {
      active: true,
      immediate: false,
      copy: buildPendingCopy(input.syncError),
    };
  }

  if (isHostUnavailable(input.hostConnectionStatus)) {
    return {
      active: true,
      immediate: false,
      copy: {
        busy: false,
        title: "Host unavailable",
        description: "Connection lost. Tap to retry.",
        testID: "sidebar-sync-error",
      },
    };
  }

  return { active: false, immediate: false, copy: null };
}

export function readDeviceOffline(): boolean {
  return typeof navigator !== "undefined" && navigator.onLine === false;
}

export function subscribeDeviceOffline(listener: () => void): () => void {
  if (typeof window === "undefined" || typeof window.addEventListener !== "function") {
    return () => {};
  }
  window.addEventListener("online", listener);
  window.addEventListener("offline", listener);
  return () => {
    window.removeEventListener("online", listener);
    window.removeEventListener("offline", listener);
  };
}
