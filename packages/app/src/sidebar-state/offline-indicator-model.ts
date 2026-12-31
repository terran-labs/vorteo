import type { HostRuntimeConnectionStatus } from "@/runtime/host-runtime";
import type { SidebarSyncStatus } from "./sync";

/**
 * Delay before surfacing a post-load host disconnect while the device itself is still online,
 * absorbing brief foreground-resume reconnects without flashing the offline cloud icon.
 */
export const OFFLINE_DISCONNECT_GRACE_MS = 2500;

/**
 * Longer delay before surfacing an offline icon when the app opens while the Host is already
 * unreachable and the device itself is online: stays silent throughout normal initial loading,
 * but still alerts the owner if a real Host outage persists past initial boot.
 */
export const OFFLINE_INITIAL_LOAD_GRACE_MS = 12_000;

export interface OfflineIndicatorInput {
  demo: boolean;
  deviceOffline: boolean;
  syncStatus: SidebarSyncStatus | "local";
  syncError?: string;
  retrying: boolean;
  /** True once the interface has completed initial load (synced sidebar state or hydrated a host). */
  hasCompletedInitialLoad: boolean;
  /** Live connection status of the sidebar authority host (or aggregate configured hosts), when known. */
  hostConnectionStatus?: HostRuntimeConnectionStatus;
}

export interface OfflineIndicatorCopy {
  busy: boolean;
  title: string;
  description: string;
  testID: "sidebar-sync-pending" | "sidebar-sync-error";
}

export interface OfflineIndicatorCondition {
  /** True when the indicator should appear once `graceMs` elapses. */
  active: boolean;
  /** Delay in milliseconds before showing (0 = immediate). */
  graceMs: number;
  copy: OfflineIndicatorCopy | null;
}

const DISCONNECTED_ERROR = "Sidebar host is disconnected";

/**
 * True when a configured host is actively not connected (`connecting`, `offline`, or `error`).
 * Including `connecting` keeps the grace timer monotonic while the runtime retries an outage
 * instead of resetting the timer each time a reconnect attempt starts.
 */
export function isHostNotOnlineStatus(status?: HostRuntimeConnectionStatus): boolean {
  return status === "connecting" || status === "offline" || status === "error";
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
 * Decides whether the compact offline cloud indicator should be active, how long it waits before
 * surfacing (`graceMs`), and what tooltip/accessibility copy it displays.
 *
 * - Device genuinely offline (`navigator.onLine === false`) or user retry: immediate (`0 ms`).
 * - Post-load outage (`hasCompletedInitialLoad === true`): short grace (`2500 ms`) to absorb quick
 *   foreground-resume reconnects while staying monotonic across reconnect retries.
 * - Initial-load outage (`hasCompletedInitialLoad === false`, host not yet `online` or sync
 *   `pending`): longer grace (`12000 ms`) so normal initial loading stays completely silent while
 *   a persistent Host outage still alerts the owner instead of showing stale cache forever.
 */
export function resolveOfflineIndicatorCondition(
  input: OfflineIndicatorInput,
): OfflineIndicatorCondition {
  if (input.demo) {
    return { active: false, graceMs: 0, copy: null };
  }

  const hostNotOnline = isHostNotOnlineStatus(input.hostConnectionStatus);
  const disconnected = input.syncError === DISCONNECTED_ERROR || hostNotOnline;

  if (input.retrying) {
    return {
      active: true,
      graceMs: 0,
      copy: buildRetryingCopy(input.deviceOffline, disconnected),
    };
  }

  if (input.deviceOffline) {
    return {
      active: true,
      graceMs: 0,
      copy: {
        busy: false,
        title: "You are offline",
        description: "Host unavailable while offline. Tap to retry.",
        testID: "sidebar-sync-error",
      },
    };
  }

  const graceMs = input.hasCompletedInitialLoad
    ? OFFLINE_DISCONNECT_GRACE_MS
    : OFFLINE_INITIAL_LOAD_GRACE_MS;

  if (input.syncStatus === "pending") {
    return {
      active: true,
      graceMs,
      copy: buildPendingCopy(input.syncError),
    };
  }

  if (hostNotOnline) {
    return {
      active: true,
      graceMs,
      copy: {
        busy: false,
        title: "Host unavailable",
        description: input.hasCompletedInitialLoad
          ? "Connection lost. Tap to retry."
          : "Unable to reach host. Tap to retry.",
        testID: "sidebar-sync-error",
      },
    };
  }

  return { active: false, graceMs: 0, copy: null };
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
