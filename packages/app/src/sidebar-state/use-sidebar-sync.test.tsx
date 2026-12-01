/** @vitest-environment jsdom */
import React, { type ReactNode } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { emptySidebarState, type SidebarState } from "@getpaseo/protocol/sidebar-state";
import type { SessionOutboundMessage } from "@getpaseo/protocol/messages";
import { useSidebarSync, useSidebarSyncStatus } from "./use-sidebar-sync";

interface Observer {
  snapshot: (snapshot: unknown) => void;
  update: (message: SessionOutboundMessage) => void;
}

const mocks = vi.hoisted(() => ({
  connected: false,
  sidebarStateEvents: true,
  observer: null as Observer | null,
  observeEvents: vi.fn(),
  release: vi.fn(async () => undefined),
  readSidebarState: vi.fn(),
  changeSidebarState: vi.fn(),
  applyLocalSidebar: vi.fn(),
  localState: null as SidebarState | null,
  lastQueryOptions: null as { refetchInterval?: number | false } | null,
}));

vi.mock("@/demo/mode", () => ({ isDemoSession: () => false }));
vi.mock("@/demo/preview", () => ({ isIsolatedDemoPreview: false }));
vi.mock("@/execution-installation/policy", () => ({ readExecutionInstallation: () => null }));
vi.mock("@/storage/app-storage", () => ({
  default: {
    getItem: vi.fn(async () => null),
    setItem: vi.fn(async () => undefined),
  },
}));
vi.mock("@/stores/sidebar-order-store", () => ({
  useSidebarOrderStore: { persist: { hasHydrated: () => true, onFinishHydration: () => () => {} } },
}));
vi.mock("@/stores/sidebar-view-store", () => ({
  useSidebarViewStore: { persist: { hasHydrated: () => true, onFinishHydration: () => () => {} } },
}));
vi.mock("@/stores/sidebar-collapsed-sections-store", () => ({
  useSidebarCollapsedSectionsStore: {
    persist: { hasHydrated: () => true, onFinishHydration: () => () => {} },
  },
}));
vi.mock("@/sidebar-folders/store", () => ({
  useSidebarFolderStore: {
    persist: { hasHydrated: () => true, onFinishHydration: () => () => {} },
  },
}));
vi.mock("./local", () => ({
  readLocalSidebar: () => mocks.localState ?? emptySidebarState(),
  applyLocalSidebar: (state: SidebarState) => {
    mocks.localState = state;
    mocks.applyLocalSidebar(state);
  },
}));
vi.mock("./changes", () => ({
  subscribeSidebarChanges: () => () => {},
}));

const mockClient = {
  readSidebarState: (options?: { ifNoneMatchRevision?: number }) => mocks.readSidebarState(options),
  changeSidebarState: (change: unknown) => mocks.changeSidebarState(change),
  observeEvents: (events: string[]) => {
    mocks.observeEvents(events);
    return {
      subscriptionId: "sub-sidebar",
      ready: Promise.resolve({ requestId: "req", subscriptionId: "sub-sidebar" }),
      subscribe: (observer: Observer) => {
        mocks.observer = observer;
        observer.snapshot({ requestId: "req", subscriptionId: "sub-sidebar" });
        return () => {
          if (mocks.observer === observer) mocks.observer = null;
        };
      },
      release: mocks.release,
    };
  },
};

vi.mock("@/runtime/host-runtime", () => ({
  useHosts: () => [{ serverId: "host-1" }],
  useHostRegistryLoaded: () => true,
  useHostRuntimeClient: () => mockClient,
  useHostRuntimeIsConnected: () => mocks.connected,
  getHostRuntimeStore: () => ({
    getSnapshot: () => ({
      client: mockClient,
      connectionStatus: mocks.connected ? "online" : "offline",
    }),
  }),
}));

vi.mock("@/stores/session-store", () => ({
  useSessionStore: (selector: (state: unknown) => unknown) =>
    selector({
      sessions: {
        "host-1": {
          serverInfo: {
            features: {
              sidebarState: true,
              sidebarStateEvents: mocks.sidebarStateEvents,
              sidebarStateConditionalRead: true,
            },
          },
        },
      },
    }),
}));

vi.mock("@/data/query", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/data/query")>();
  return {
    ...actual,
    useFetchQuery: (input: { refetchInterval?: number | false }) => {
      mocks.lastQueryOptions = input;
      return actual.useFetchQuery(input as never);
    },
  };
});

describe("useSidebarSync", () => {
  let queryClient: QueryClient;

  function wrapper({ children }: { children: ReactNode }) {
    return <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>;
  }

  beforeEach(() => {
    vi.stubGlobal("React", React);
    queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    mocks.connected = false;
    mocks.sidebarStateEvents = true;
    mocks.observer = null;
    mocks.localState = emptySidebarState();
    mocks.lastQueryOptions = null;
    mocks.observeEvents.mockClear();
    mocks.release.mockClear();
    mocks.readSidebarState.mockReset();
    mocks.changeSidebarState.mockReset();
    mocks.applyLocalSidebar.mockClear();
  });

  afterEach(() => {
    cleanup();
  });

  it("refreshes immediately on cold-start connect and reconnect instead of waiting 60s", async () => {
    const rev1 = { ...emptySidebarState(), projectOrder: ["first"] };
    const rev2 = { ...emptySidebarState(), projectOrder: ["second", "first"] };
    let serverRevision = 1;
    let serverState = rev1;
    mocks.readSidebarState.mockImplementation(
      async (options?: { ifNoneMatchRevision?: number }) => {
        if (options?.ifNoneMatchRevision === serverRevision) {
          return {
            requestId: "req",
            snapshot: { revision: serverRevision, state: null },
            notModified: true,
          };
        }
        return {
          requestId: "req",
          snapshot: { revision: serverRevision, state: serverState },
        };
      },
    );

    // Cold start while offline: initial query fails before connection comes up.
    const { rerender } = renderHook(() => useSidebarSync(), { wrapper });
    await waitFor(() => expect(mocks.lastQueryOptions?.refetchInterval).toBe(60_000));
    expect(mocks.readSidebarState).not.toHaveBeenCalled();

    // Host comes online: refresh runs immediately without waiting for the 60s timer.
    mocks.connected = true;
    rerender();
    await waitFor(() => expect(mocks.readSidebarState).toHaveBeenCalledTimes(1));
    expect(mocks.readSidebarState).toHaveBeenLastCalledWith(undefined);
    expect(mocks.localState?.projectOrder).toEqual(["first"]);
    expect(mocks.observeEvents).toHaveBeenCalledWith(["sidebar.state.changed"]);

    // Disconnect and reconnect while a remote change happened during the outage.
    mocks.connected = false;
    rerender();
    await waitFor(() => expect(mocks.release).toHaveBeenCalledTimes(1));

    serverRevision = 2;
    serverState = rev2;
    mocks.connected = true;
    rerender();
    await waitFor(() => expect(mocks.readSidebarState).toHaveBeenCalledTimes(2));
    expect(mocks.readSidebarState).toHaveBeenLastCalledWith({ ifNoneMatchRevision: 1 });
    expect(mocks.localState?.projectOrder).toEqual(["second", "first"]);

    // Live push updates local state immediately without another read.
    const rev3 = { ...emptySidebarState(), projectOrder: ["pushed", "second", "first"] };
    act(() => {
      mocks.observer?.update({
        type: "sidebar.state.changed",
        payload: { subscriptionId: "sub-sidebar", revision: 3, state: rev3 },
      });
    });
    expect(mocks.localState?.projectOrder).toEqual(["pushed", "second", "first"]);
    expect(mocks.readSidebarState).toHaveBeenCalledTimes(2);
  });

  it("reports Sidebar host is disconnected immediately on disconnect even after a transport error", async () => {
    let rejectInFlight: ((error: Error) => void) | null = null;
    mocks.connected = true;
    mocks.readSidebarState.mockImplementationOnce(async () => ({
      requestId: "req-1",
      snapshot: { revision: 1, state: { ...emptySidebarState(), projectOrder: ["first"] } },
    }));

    const { rerender } = renderHook(() => useSidebarSync(), { wrapper });
    await waitFor(() => expect(useSidebarSyncStatus.getState().status).toBe("synced"));

    // Simulate an in-flight refresh that fails with Transport closed just as the host disconnects.
    mocks.readSidebarState.mockImplementationOnce(
      () =>
        new Promise((_, reject) => {
          rejectInFlight = reject;
        }),
    );
    act(() => {
      void queryClient.invalidateQueries({ queryKey: ["sidebar-state", "host-1"] });
    });
    await waitFor(() => expect(rejectInFlight).not.toBeNull());

    mocks.connected = false;
    rerender();
    act(() => {
      rejectInFlight?.(new Error("Transport closed (code 0)"));
    });

    await waitFor(() => {
      expect(useSidebarSyncStatus.getState().status).toBe("pending");
      expect(useSidebarSyncStatus.getState().error).toBe("Sidebar host is disconnected");
    });
  });
});
