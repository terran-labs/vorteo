import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { page } from "vitest/browser";
import { View } from "react-native";
import { i18n } from "@/i18n/i18next";
import { SidebarIdentityFooter } from "@/components/sidebar-identity-footer";
import { CompactHeader } from "@/components/headers/compact-header";
import { ScreenHeader } from "@/components/headers/screen-header";
import { SidebarInsetContext } from "@/components/sidebar/sidebar-separator";
import { SidebarSurfaceVisibleProvider } from "@/sidebar-state/sidebar-surface-visibility";
import { resetOfflineIndicatorGraceForTest } from "@/sidebar-state/status";
import { OFFLINE_DISCONNECT_GRACE_MS } from "@/sidebar-state/offline-indicator-model";
import { useSidebarSyncStatus } from "@/sidebar-state/use-sidebar-sync";

void i18n;

const hostMock = vi.hoisted(() => ({
  connectionStatus: "online" as "online" | "offline",
  reconnectHost: vi.fn<(serverId: string) => Promise<boolean>>(async () => false),
  listeners: new Set<() => void>(),
}));

vi.mock("expo-router", () => ({
  router: {
    push: vi.fn(),
    back: vi.fn(),
  },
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
  useHostRuntimeClient: () => (hostMock.connectionStatus === "online" ? {} : null),
  useHostRuntimeIsConnected: () => hostMock.connectionStatus === "online",
  useHosts: () => [],
  useHostRegistryLoaded: () => true,
}));

vi.mock("@/stores/session-store", () => ({
  useSessionStore: (selector: (state: { sessions: Record<string, unknown> }) => unknown) =>
    selector({ sessions: {} }),
}));

vi.mock("@/provider-usage/footer-quota", () => ({
  SidebarFooterQuota: () => null,
}));

vi.mock("@/execution-installation/maintenance-status", () => ({
  MaintenancePhoneBar: () => null,
}));

vi.mock("@/components/headers/sidebar-menu-toggle", () => ({
  SidebarMenuToggle: () => <div data-testid="mock-menu-toggle">Menu</div>,
}));

vi.mock("@/execution-installation/use-live-dev-mark", () => ({
  useLiveDevMark: () => null,
}));

vi.mock("@/execution-installation/installation-name", () => ({
  useInstallationName: () => "Vorteo",
}));

vi.mock("@/components/sidebar/footer-rules", () => ({
  useFooterLeadingRule: () => false,
}));

const SIDEBAR_CONTAINER_STYLE = { width: 268 } as const;
const MOCK_HEADER_ACTION = <div data-testid="mock-header-action">⋮</div>;
const MOCK_HOME_LEFT = <div>Home</div>;
const MOCK_RIGHT_SLOT = <div data-testid="right-slot">R</div>;

function setNavigatorOnline(online: boolean) {
  Object.defineProperty(window.navigator, "onLine", {
    configurable: true,
    value: online,
  });
}

describe("compact offline cloud icon placement (browser)", () => {
  let container: HTMLDivElement;
  let root: Root;
  let queryClient: QueryClient;

  beforeEach(() => {
    resetOfflineIndicatorGraceForTest();
    setNavigatorOnline(true);
    hostMock.connectionStatus = "online";
    hostMock.listeners.clear();
    hostMock.reconnectHost.mockClear();
    useSidebarSyncStatus.setState({
      status: "synced",
      error: undefined,
      retrying: false,
      serverId: "srv_host",
      foldersSupported: true,
      threadFoldersSupported: true,
      folderPlacesPerMachine: "supported",
      threadSpotSupport: "supported",
      placementSupport: "supported",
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
  });

  it("places the compact cloud icon inside SidebarIdentityFooter without increasing footer height", async () => {
    await page.viewport(1280, 800);
    act(() => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <View style={SIDEBAR_CONTAINER_STYLE}>
            <SidebarInsetContext.Provider value={4}>
              <SidebarIdentityFooter />
            </SidebarInsetContext.Provider>
          </View>
        </QueryClientProvider>,
      );
    });

    const footer = container.querySelector(
      '[data-testid="sidebar-identity-footer"]',
    ) as HTMLElement;
    expect(footer).not.toBeNull();
    const onlineHeight = footer.getBoundingClientRect().height;
    expect(container.querySelector('[data-testid="sidebar-sync-error"]')).toBeNull();

    // Go genuinely offline so the indicator renders immediately without waiting on wall-clock grace.
    act(() => {
      setNavigatorOnline(false);
      window.dispatchEvent(new Event("offline"));
    });

    await vi.waitFor(() => {
      expect(container.querySelector('[data-testid="sidebar-sync-error"]')).not.toBeNull();
    });

    const iconButton = container.querySelector('[data-testid="sidebar-sync-error"]') as HTMLElement;
    expect(iconButton.textContent).toBe("");
    const footerRect = footer.getBoundingClientRect();
    const iconRect = iconButton.getBoundingClientRect();
    const versionRect = (
      container.querySelector('[data-testid="sidebar-version"]') as HTMLElement
    ).getBoundingClientRect();

    // Same row: zero vertical height jump, icon sits to the right of the Vorteo identity block.
    expect(Math.abs(footerRect.height - onlineHeight)).toBeLessThanOrEqual(2);
    expect(iconRect.left).toBeGreaterThanOrEqual(versionRect.right - 1);
    expect(iconRect.right).toBeLessThanOrEqual(footerRect.right + 1);
  });

  it("renders the header fallback in CompactHeader at mobile portrait width when sidebar is closed and hides it when sidebar opens", async () => {
    await page.viewport(390, 844);
    setNavigatorOnline(false);

    const renderCompact = (sidebarVisible: boolean) => {
      act(() => {
        root.render(
          <QueryClientProvider client={queryClient}>
            <SidebarSurfaceVisibleProvider value={sidebarVisible}>
              <CompactHeader navigation="menu" title="Redwood Homes" actions={MOCK_HEADER_ACTION} />
            </SidebarSurfaceVisibleProvider>
          </QueryClientProvider>,
        );
      });
    };

    renderCompact(false);

    await vi.waitFor(() => {
      expect(container.querySelector('[data-testid="sidebar-sync-error"]')).not.toBeNull();
    });

    const iconRect = (
      container.querySelector('[data-testid="sidebar-sync-error"]') as HTMLElement
    ).getBoundingClientRect();
    const actionRect = (
      container.querySelector('[data-testid="mock-header-action"]') as HTMLElement
    ).getBoundingClientRect();

    expect(iconRect.width).toBeGreaterThan(0);
    expect(iconRect.right).toBeLessThanOrEqual(actionRect.left + 2);

    // Opening the sidebar hides the header fallback so only the footer icon shows.
    renderCompact(true);
    expect(container.querySelector('[data-testid="sidebar-sync-error"]')).toBeNull();
  });

  it("renders the header fallback in ScreenHeader when desktop sidebar is hidden and suppresses initial load online", async () => {
    await page.viewport(1280, 800);
    hostMock.connectionStatus = "offline";
    useSidebarSyncStatus.setState({
      status: "pending",
      error: "Sidebar host is disconnected",
      hostSnapshotApplied: false,
      hasSyncedOnce: false,
    });

    const renderScreen = (sidebarVisible: boolean) => {
      act(() => {
        root.render(
          <QueryClientProvider client={queryClient}>
            <SidebarSurfaceVisibleProvider value={sidebarVisible}>
              <ScreenHeader left={MOCK_HOME_LEFT} right={MOCK_RIGHT_SLOT} />
            </SidebarSurfaceVisibleProvider>
          </QueryClientProvider>,
        );
      });
    };

    // Initial load while online: suppressed even when sidebar is hidden.
    renderScreen(false);
    expect(container.querySelector('[data-testid="sidebar-sync-error"]')).toBeNull();

    // Once genuinely offline (or after post-load grace), fallback renders inside ScreenHeader.
    act(() => {
      setNavigatorOnline(false);
      window.dispatchEvent(new Event("offline"));
    });
    await vi.waitFor(() => {
      expect(container.querySelector('[data-testid="sidebar-sync-error"]')).not.toBeNull();
    });

    // When the desktop sidebar becomes visible, ScreenHeader hides the fallback.
    renderScreen(true);
    expect(container.querySelector('[data-testid="sidebar-sync-error"]')).toBeNull();
    expect(OFFLINE_DISCONNECT_GRACE_MS).toBeGreaterThan(0);
  });
});
