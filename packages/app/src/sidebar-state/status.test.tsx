// @vitest-environment jsdom
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  OFFLINE_DISCONNECT_GRACE_MS,
  OFFLINE_INITIAL_LOAD_GRACE_MS,
} from "./offline-indicator-model";
import { SidebarSurfaceVisibleProvider } from "./sidebar-surface-visibility";
import {
  SidebarOfflineHeaderFallback,
  SidebarSyncNotice,
  resetOfflineIndicatorGraceForTest,
} from "./status";
import { useSidebarSyncStatus } from "./use-sidebar-sync";

vi.hoisted(async () => {
  globalThis.React = await import("react");
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
});

vi.mock("lucide-react-native", () => ({
  CloudOff: () => <span data-testid="sidebar-sync-offline-icon" />,
}));

const hostMock = vi.hoisted(() => ({
  connectionStatus: "offline" as "online" | "offline" | "connecting",
  reconnectHost: vi.fn<(serverId: string) => Promise<boolean>>(),
  listeners: new Set<() => void>(),
}));

vi.mock("@/runtime/host-runtime", () => ({
  getHostRuntimeStore: () => ({
    getSnapshot: () => ({
      client: hostMock.connectionStatus === "online" ? {} : null,
      connectionStatus: hostMock.connectionStatus,
    }),
    subscribe: (_serverId: string, listener: () => void) => {
      hostMock.listeners.add(listener);
      return () => hostMock.listeners.delete(listener);
    },
    reconnectHost: hostMock.reconnectHost,
  }),
  useHosts: () => [],
  useHostRegistryLoaded: () => true,
}));

vi.mock("@/stores/session-store", () => ({
  useSessionStore: (selector: (state: { sessions: Record<string, unknown> }) => unknown) =>
    selector({ sessions: {} }),
}));

vi.mock("@/components/sidebar/sidebar-separator", () => ({
  SidebarSeparator: () => null,
}));

vi.mock("@/components/ui/loading-spinner", () => ({
  LoadingSpinner: () => <span data-testid="sidebar-sync-spinner" />,
}));

vi.mock("@/components/ui/press-highlight", () => ({
  PressHighlight: ({
    children,
    onPress,
    disabled,
    accessibilityLabel,
    testID,
  }: {
    children?: React.ReactNode | ((state: { pressed: boolean }) => React.ReactNode);
    onPress?: () => void;
    disabled?: boolean;
    accessibilityLabel?: string;
    testID?: string;
  }) => (
    <button
      type="button"
      data-testid={testID}
      aria-label={accessibilityLabel}
      disabled={disabled}
      onClick={disabled ? undefined : onPress}
    >
      {typeof children === "function" ? children({ pressed: false }) : children}
    </button>
  ),
}));

vi.mock("@/components/ui/icon-button-chrome", () => ({
  iconButtonChromeGlyphSize: () => 20,
  iconButtonHairlineFrameStyle: () => ({}),
  mutedIconColorMapping: () => ({}),
  useIconButtonChromeScope: () => "default",
  useIconButtonChromeStyle: () => ({}),
}));

vi.mock("@/components/ui/tooltip", () => ({
  Tooltip: ({ children }: { children: React.ReactNode }) => children,
  TooltipTrigger: ({ children }: { children: React.ReactNode }) => children,
  TooltipContent: ({ children }: { children: React.ReactNode }) => (
    <span data-testid="sidebar-sync-tooltip">{children}</span>
  ),
}));

let container: HTMLDivElement;
let root: Root;
let queryClient: QueryClient;

function setNavigatorOnline(online: boolean) {
  Object.defineProperty(window.navigator, "onLine", {
    configurable: true,
    value: online,
  });
}

function notifyHostListeners() {
  for (const listener of hostMock.listeners) listener();
}

beforeEach(() => {
  vi.useFakeTimers();
  resetOfflineIndicatorGraceForTest();
  setNavigatorOnline(true);
  hostMock.connectionStatus = "offline";
  hostMock.listeners.clear();
  hostMock.reconnectHost.mockReset();
  useSidebarSyncStatus.setState({
    status: "pending",
    error: "Sidebar host is disconnected",
    retrying: false,
    serverId: "srv_host",
    foldersSupported: false,
    placementSupport: "unknown",
    hostSnapshotApplied: true,
    hasSyncedOnce: true,
  });
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  queryClient = new QueryClient();
});

afterEach(() => {
  act(() => {
    root.unmount();
  });
  container.remove();
  queryClient.clear();
  resetOfflineIndicatorGraceForTest();
  setNavigatorOnline(true);
  vi.useRealTimers();
});

function renderNotice(compact = false) {
  act(() => {
    root.render(
      <QueryClientProvider client={queryClient}>
        <SidebarSyncNotice compact={compact} />
      </QueryClientProvider>,
    );
  });
}

it("stays hidden during initial load while online, appears immediately if the device goes offline, and surfaces after the prolonged initial-outage grace if the host remains unreachable", () => {
  useSidebarSyncStatus.setState({
    status: "pending",
    error: "Sidebar host is disconnected",
    hostSnapshotApplied: false,
    hasSyncedOnce: false,
  });

  renderNotice();
  // Normal initial load window stays silent well past the post-load disconnect grace.
  act(() => {
    vi.advanceTimersByTime(OFFLINE_DISCONNECT_GRACE_MS + 500);
  });
  expect(container.querySelector('[data-testid="sidebar-sync-error"]')).toBeNull();

  // Genuine device offline appears immediately without waiting for the initial-outage timer.
  act(() => {
    setNavigatorOnline(false);
    window.dispatchEvent(new Event("offline"));
  });

  const button = container.querySelector(
    '[data-testid="sidebar-sync-error"]',
  ) as HTMLElement | null;
  expect(button).not.toBeNull();
  expect(button?.getAttribute("aria-label")).toContain("You are offline");
  expect(container.querySelector('[data-testid="sidebar-sync-tooltip"]')?.textContent).toContain(
    "You are offline",
  );

  // Returning online while still inside the initial-load grace hides it again until the 12s limit elapses.
  act(() => {
    setNavigatorOnline(true);
    window.dispatchEvent(new Event("online"));
  });
  expect(container.querySelector('[data-testid="sidebar-sync-error"]')).toBeNull();

  // If the Host stays unreachable past the initial-outage limit, the offline icon surfaces.
  act(() => {
    vi.advanceTimersByTime(OFFLINE_INITIAL_LOAD_GRACE_MS);
  });
  const prolongedButton = container.querySelector(
    '[data-testid="sidebar-sync-error"]',
  ) as HTMLElement | null;
  expect(prolongedButton).not.toBeNull();
  expect(prolongedButton?.getAttribute("aria-label")).toContain("Host unavailable");
});

it("waits for the disconnect grace period after load, shows a compact icon with tooltip, coalesces double-taps, and settles on failure", async () => {
  let resolveReconnect!: (online: boolean) => void;
  hostMock.reconnectHost.mockImplementation(
    () =>
      new Promise<boolean>((resolve) => {
        resolveReconnect = resolve;
      }),
  );

  renderNotice();

  // Brief disconnect blip stays hidden until the grace window elapses.
  expect(container.querySelector('[data-testid="sidebar-sync-error"]')).toBeNull();
  act(() => {
    vi.advanceTimersByTime(OFFLINE_DISCONNECT_GRACE_MS);
  });

  const initialButton = container.querySelector(
    '[data-testid="sidebar-sync-error"]',
  ) as HTMLElement | null;
  expect(initialButton).not.toBeNull();
  expect(initialButton?.textContent).toBe("");
  expect(initialButton?.getAttribute("aria-label")).toContain("Host unavailable");
  expect(container.querySelector('[data-testid="sidebar-sync-tooltip"]')?.textContent).toContain(
    "Host unavailable",
  );

  act(() => {
    initialButton?.click();
  });

  expect(container.querySelector('[data-testid="sidebar-sync-spinner"]')).not.toBeNull();
  expect(container.querySelector('[data-testid="sidebar-sync-pending"]')).not.toBeNull();
  expect(container.querySelector('[data-testid="sidebar-sync-tooltip"]')?.textContent).toContain(
    "Reconnecting to host…",
  );

  // Second tap while in flight must coalesce rather than starting a duplicate reconnect.
  act(() => {
    (
      container.querySelector('[data-testid="sidebar-sync-pending"]') as HTMLElement | null
    )?.click();
  });

  await act(async () => {
    await Promise.resolve();
  });
  expect(hostMock.reconnectHost).toHaveBeenCalledTimes(1);
  expect(hostMock.reconnectHost).toHaveBeenCalledWith("srv_host");

  await act(async () => {
    resolveReconnect(false);
    await Promise.resolve();
  });

  expect(container.querySelector('[data-testid="sidebar-sync-spinner"]')).toBeNull();
  expect(container.querySelector('[data-testid="sidebar-sync-error"]')).not.toBeNull();
  expect(container.querySelector('[data-testid="sidebar-sync-tooltip"]')?.textContent).toContain(
    "Host unavailable",
  );
});

it("clears immediately on recovery and preserves settled visibility across rail/header surface switches", async () => {
  hostMock.reconnectHost.mockImplementation(async () => {
    hostMock.connectionStatus = "online";
    notifyHostListeners();
    useSidebarSyncStatus.setState({ status: "synced", error: undefined });
    return true;
  });

  renderNotice(false);
  act(() => {
    vi.advanceTimersByTime(OFFLINE_DISCONNECT_GRACE_MS);
  });
  expect(container.querySelector('[data-testid="sidebar-sync-error"]')).not.toBeNull();

  // Switching to collapsed rail or closed-sidebar header fallback keeps the settled icon immediately.
  renderNotice(true);
  expect(container.querySelector('[data-testid="sidebar-sync-error"]')).not.toBeNull();

  act(() => {
    root.render(
      <QueryClientProvider client={queryClient}>
        <SidebarSurfaceVisibleProvider value={false}>
          <SidebarOfflineHeaderFallback />
        </SidebarSurfaceVisibleProvider>
      </QueryClientProvider>,
    );
  });
  const headerButton = container.querySelector(
    '[data-testid="sidebar-sync-error"]',
  ) as HTMLElement | null;
  expect(headerButton).not.toBeNull();

  // Opening the sidebar hides the header fallback so the icon never duplicates.
  act(() => {
    root.render(
      <QueryClientProvider client={queryClient}>
        <SidebarSurfaceVisibleProvider value>
          <SidebarOfflineHeaderFallback />
        </SidebarSurfaceVisibleProvider>
      </QueryClientProvider>,
    );
  });
  expect(container.querySelector('[data-testid="sidebar-sync-error"]')).toBeNull();

  // Re-hide sidebar and click retry to confirm recovery clears the notice.
  act(() => {
    root.render(
      <QueryClientProvider client={queryClient}>
        <SidebarSurfaceVisibleProvider value={false}>
          <SidebarOfflineHeaderFallback />
        </SidebarSurfaceVisibleProvider>
      </QueryClientProvider>,
    );
  });
  await act(async () => {
    (container.querySelector('[data-testid="sidebar-sync-error"]') as HTMLElement | null)?.click();
    await Promise.resolve();
    await Promise.resolve();
  });

  expect(hostMock.reconnectHost).toHaveBeenCalledWith("srv_host");
  expect(container.querySelector('[data-testid="sidebar-sync-error"]')).toBeNull();
  expect(container.querySelector('[data-testid="sidebar-sync-pending"]')).toBeNull();
});

it("recovers after a rejected reconnect attempt and updates tooltip copy for non-disconnect sync errors", async () => {
  hostMock.reconnectHost
    .mockRejectedValueOnce(new Error("Network unreachable"))
    .mockImplementationOnce(async () => {
      hostMock.connectionStatus = "online";
      notifyHostListeners();
      useSidebarSyncStatus.setState({ status: "synced", error: undefined });
      return true;
    });

  renderNotice(true);
  act(() => {
    vi.advanceTimersByTime(OFFLINE_DISCONNECT_GRACE_MS);
  });

  const compactButton = container.querySelector(
    '[data-testid="sidebar-sync-error"]',
  ) as HTMLElement | null;
  expect(compactButton).not.toBeNull();
  expect(compactButton?.textContent).toBe("");

  await act(async () => {
    compactButton?.click();
    await Promise.resolve();
    await Promise.resolve();
  });

  expect(useSidebarSyncStatus.getState().retrying).toBe(false);
  expect(useSidebarSyncStatus.getState().error).toBe("Network unreachable");
  expect(container.querySelector('[data-testid="sidebar-sync-tooltip"]')?.textContent).toContain(
    "Network unreachable. Tap to retry.",
  );

  await act(async () => {
    (container.querySelector('[data-testid="sidebar-sync-error"]') as HTMLElement | null)?.click();
    await Promise.resolve();
    await Promise.resolve();
  });

  expect(hostMock.reconnectHost).toHaveBeenCalledTimes(2);
  expect(container.querySelector('[data-testid="sidebar-sync-error"]')).toBeNull();
});
