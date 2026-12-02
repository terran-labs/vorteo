/** @vitest-environment jsdom */
import React from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, render, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import type { SessionOutboundMessage } from "@getpaseo/protocol/messages";
import { ScheduledWorkspaceProvider } from "./scheduled";

interface Observer {
  snapshot: (snapshot: unknown) => void;
  update: (message: SessionOutboundMessage) => void;
}

interface MockHost {
  observer: Observer | null;
  observeEvents: Mock<(events: string[]) => void>;
  release: Mock<() => Promise<undefined>>;
  scheduleList: Mock<() => Promise<{ requestId: string; schedules: never[]; error: null }>>;
  client: {
    scheduleList: () => Promise<{ requestId: string; schedules: never[]; error: null }>;
    observeEvents: (events: string[]) => {
      subscriptionId: string;
      ready: Promise<{ requestId: string; subscriptionId: string }>;
      subscribe: (observer: Observer) => () => void;
      release: () => Promise<undefined>;
    };
  };
}

function createMockHost(serverId: string): MockHost {
  const host: MockHost = {
    observer: null,
    observeEvents: vi.fn(),
    release: vi.fn(async () => undefined),
    scheduleList: vi.fn(async () => ({ requestId: `req-${serverId}`, schedules: [], error: null })),
    client: null as unknown as MockHost["client"],
  };
  host.client = {
    scheduleList: () => host.scheduleList(),
    observeEvents: (events: string[]) => {
      host.observeEvents(events);
      return {
        subscriptionId: `sub-${serverId}`,
        ready: Promise.resolve({ requestId: "req", subscriptionId: `sub-${serverId}` }),
        subscribe: (observer: Observer) => {
          host.observer = observer;
          observer.snapshot({ requestId: "req", subscriptionId: `sub-${serverId}` });
          return () => {
            if (host.observer === observer) host.observer = null;
          };
        },
        release: () => host.release(),
      };
    },
  };
  return host;
}

const state = vi.hoisted(() => ({
  hosts: [{ serverId: "host-1" }],
  statuses: new Map<string, string>([["host-1", "online"]]),
  scheduleEvents: new Map<string, boolean>([["host-1", true]]),
  active: true,
  clients: new Map<string, MockHost>(),
  lastFetchInputs: [] as Array<{ refetchInterval: number | false }>,
}));

vi.mock("@/data/query", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/data/query")>();
  return {
    ...actual,
    useFetchQueries: (inputs: Array<{ refetchInterval: number | false }>) => {
      state.lastFetchInputs = inputs;
      return actual.useFetchQueries(inputs as never);
    },
  };
});

vi.mock("@/runtime/host-runtime", () => ({
  useHosts: () => state.hosts,
  useHostRuntimeConnectionStatuses: () => state.statuses,
  getHostRuntimeStore: () => ({
    getClient: (serverId: string) => state.clients.get(serverId)?.client ?? null,
  }),
}));

vi.mock("@/stores/session-store", () => ({
  useSessionStore: (selector: (value: unknown) => unknown) =>
    selector({
      sessions: Object.fromEntries(
        state.hosts.map((host) => [
          host.serverId,
          {
            agents: new Map(),
            serverInfo: {
              features: { scheduleEvents: state.scheduleEvents.get(host.serverId) ?? false },
            },
          },
        ]),
      ),
    }),
}));

vi.mock("@/components/retained-panel", () => ({
  useRetainedPanelActive: () => state.active,
}));

describe("ScheduledWorkspaceProvider", () => {
  beforeEach(() => {
    vi.stubGlobal("React", React);
    state.hosts = [{ serverId: "host-1" }];
    state.statuses = new Map([["host-1", "online"]]);
    state.scheduleEvents = new Map([["host-1", true]]);
    state.active = true;
    state.clients = new Map([["host-1", createMockHost("host-1")]]);
    state.lastFetchInputs = [];
  });

  afterEach(() => {
    cleanup();
  });

  it("subscribes to schedule.changed, raises polling to 60s, and invalidates on push events", async () => {
    const host1 = state.clients.get("host-1")!;
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={queryClient}>
        <ScheduledWorkspaceProvider>
          <div />
        </ScheduledWorkspaceProvider>
      </QueryClientProvider>,
    );

    await waitFor(() => expect(host1.scheduleList).toHaveBeenCalledTimes(1));
    expect(host1.observeEvents).toHaveBeenCalledWith(["schedule.changed"]);
    expect(state.lastFetchInputs[0]?.refetchInterval).toBe(60_000);

    act(() => {
      host1.observer?.update({
        type: "schedule.changed",
        payload: { subscriptionId: "sub-host-1", scheduleId: "sched-1", kind: "upsert" },
      });
    });

    await waitFor(() => expect(host1.scheduleList).toHaveBeenCalledTimes(2));
  });

  it("falls back to 15s polling without subscribing on older daemons without scheduleEvents", async () => {
    const host1 = state.clients.get("host-1")!;
    state.scheduleEvents.set("host-1", false);
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={queryClient}>
        <ScheduledWorkspaceProvider>
          <div />
        </ScheduledWorkspaceProvider>
      </QueryClientProvider>,
    );

    await waitFor(() => expect(host1.scheduleList).toHaveBeenCalledTimes(1));
    expect(host1.observeEvents).not.toHaveBeenCalled();
    expect(state.lastFetchInputs[0]?.refetchInterval).toBe(15_000);
  });

  it("keeps unaffected host subscriptions stable and invalidates a host immediately after brief disconnect or deactivation", async () => {
    const host1 = createMockHost("host-1");
    const host2 = createMockHost("host-2");
    state.hosts = [{ serverId: "host-1" }, { serverId: "host-2" }];
    state.statuses = new Map([
      ["host-1", "online"],
      ["host-2", "online"],
    ]);
    state.scheduleEvents = new Map([
      ["host-1", true],
      ["host-2", true],
    ]);
    state.clients = new Map([
      ["host-1", host1],
      ["host-2", host2],
    ]);

    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const view = render(
      <QueryClientProvider client={queryClient}>
        <ScheduledWorkspaceProvider>
          <div />
        </ScheduledWorkspaceProvider>
      </QueryClientProvider>,
    );

    await waitFor(() => {
      expect(host1.scheduleList).toHaveBeenCalledTimes(1);
      expect(host2.scheduleList).toHaveBeenCalledTimes(1);
    });
    expect(host1.observeEvents).toHaveBeenCalledTimes(1);
    expect(host2.observeEvents).toHaveBeenCalledTimes(1);

    // Toggling host-2 offline then online within staleTimeMs must not churn host-1 and must refresh host-2.
    state.statuses = new Map([
      ["host-1", "online"],
      ["host-2", "offline"],
    ]);
    view.rerender(
      <QueryClientProvider client={queryClient}>
        <ScheduledWorkspaceProvider>
          <div />
        </ScheduledWorkspaceProvider>
      </QueryClientProvider>,
    );
    expect(host1.release).not.toHaveBeenCalled();
    expect(host2.release).toHaveBeenCalledTimes(1);

    state.statuses = new Map([
      ["host-1", "online"],
      ["host-2", "online"],
    ]);
    view.rerender(
      <QueryClientProvider client={queryClient}>
        <ScheduledWorkspaceProvider>
          <div />
        </ScheduledWorkspaceProvider>
      </QueryClientProvider>,
    );
    expect(host1.observeEvents).toHaveBeenCalledTimes(1);
    expect(host1.release).not.toHaveBeenCalled();
    expect(host2.observeEvents).toHaveBeenCalledTimes(2);
    await waitFor(() => expect(host2.scheduleList).toHaveBeenCalledTimes(2));

    // Brief deactivation and reactivation within staleTimeMs invalidates both hosts immediately.
    state.active = false;
    view.rerender(
      <QueryClientProvider client={queryClient}>
        <ScheduledWorkspaceProvider>
          <div />
        </ScheduledWorkspaceProvider>
      </QueryClientProvider>,
    );
    expect(host1.release).toHaveBeenCalledTimes(1);
    expect(host2.release).toHaveBeenCalledTimes(2);

    state.active = true;
    view.rerender(
      <QueryClientProvider client={queryClient}>
        <ScheduledWorkspaceProvider>
          <div />
        </ScheduledWorkspaceProvider>
      </QueryClientProvider>,
    );
    await waitFor(() => {
      expect(host1.scheduleList).toHaveBeenCalledTimes(2);
      expect(host2.scheduleList).toHaveBeenCalledTimes(3);
    });
  });
});
