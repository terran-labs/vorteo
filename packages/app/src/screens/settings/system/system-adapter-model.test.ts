import { expect, it } from "vitest";
import type { RestartJob } from "@getpaseo/protocol/execution-installation";
import type { InstallationClient } from "@/execution-installation/client";
import { InstallationPanelModel } from "@/execution-installation/panel-model";
import {
  selectSystemEnvironments,
  currentSystemRestarts,
  systemEnvironmentState,
  systemServicesState,
  type InstallationSystemState,
} from "./system-adapter-model";
import { systemHealthItems } from "./health-model";
const empty = new InstallationPanelModel({} as InstallationClient).getState();
const job = (id: string, status: RestartJob["status"], createdAt = id): RestartJob => ({
  id,
  revision: id,
  target: "host",
  requestedBy: "host-agent",
  reason: id,
  createdAt,
  expiresAt: "9999-12-31T00:00:00Z",
  status,
  detail: "",
});
// The installation's share of the "System needs attention" count: one Health row per item.
const systemAttentionCount = (
  state: InstallationSystemState,
  upgrades?: Parameters<typeof systemHealthItems>[1],
) => systemHealthItems(state, upgrades).length;
const snapshot = { connectionStatus: "online", lastError: null } as NonNullable<
  Parameters<typeof systemEnvironmentState>[0]["snapshot"]
>;
it("ignores old failures after a successful restart and superseded pending requests", () => {
  const old = job("1", "failed");
  const done = job("2", "succeeded");
  const superseded = job("0", "pending");
  const state = { ...empty, unlocked: true, jobs: [old, done, superseded] };
  expect(currentSystemRestarts(state)).toEqual([]);
  expect(systemEnvironmentState({ target: "host", snapshot, installation: state }).status).toBe(
    "healthy",
  );
  const current = job("3", "pending");
  expect(
    currentSystemRestarts({ ...state, jobs: [...state.jobs, current], pendingJobs: [current] }),
  ).toEqual([current]);
});
it("uses only public receipts while locked, even if private data remains cached", () => {
  const state = {
    ...empty,
    jobs: [job("1", "running")],
    pendingJobs: [job("2", "pending")],
    restartSummary: { requested: 2, queued: 0, running: 0 },
  };
  expect(currentSystemRestarts(state)).toEqual([]);
  // Two requested restarts are one row.
  expect(systemAttentionCount(state)).toBe(1);
  expect(
    systemEnvironmentState({ target: "host", snapshot, installation: state }).action,
  ).toBeNull();
  expect(systemServicesState(state)).toBeNull();
});
it("retains protected status through a failed poll without deriving an error from stale receipts", () => {
  const active = job("1", "running");
  const state = { ...empty, unlocked: true, jobs: [active], error: "Last known data" };
  const offline = { ...snapshot, connectionStatus: "offline" as const, lastError: "Disconnected" };
  expect(
    systemEnvironmentState({ target: "host", snapshot: offline, installation: state }),
  ).toMatchObject({ status: "updating", action: null });
  expect(
    systemEnvironmentState({ target: "container-daemon", snapshot: offline, installation: state })
      .action?.kind,
  ).toBe("reconnect");
});
it("combines restart, upgrade, recovery and readiness attention in one count", () => {
  const pending = job("1", "pending");
  const enrollmentStatus = {
    activation: "recovery-required",
    services: [{ target: "host", readiness: "blocked" }],
  } as InstallationSystemState["enrollmentStatus"];
  const state = {
    ...empty,
    unlocked: true,
    jobs: [pending],
    pendingJobs: [pending],
    enrollmentStatus,
  };
  expect(
    systemAttentionCount(state, [{ status: "pending" }] as unknown as Parameters<
      typeof systemAttentionCount
    >[1]),
  ).toBe(4);
  expect(systemServicesState(state)).toBe("attention");
});
it("uses version and transport alone without an installation", () => {
  expect(
    systemEnvironmentState({ target: "host", snapshot, installation: null, availableVersion: "v2" })
      .action?.label,
  ).toBe("Update to v2");
  expect(
    systemEnvironmentState({
      target: "host",
      snapshot: { ...snapshot, connectionStatus: "offline" },
      installation: null,
    }).action?.kind,
  ).toBe("reconnect");
});
it("includes public System services requests and recovery in the locked notice", () => {
  expect(
    systemAttentionCount({
      ...empty,
      restartSummary: {
        requested: 1,
        queued: 5,
        running: 0,
        nativeHelper: { requested: 2, queued: 0, recovery: 1 },
      } as InstallationSystemState["restartSummary"],
    }),
    // One row for restarts and one for the native helper.
  ).toBe(2);
});

it("respects explicit, installation, selected and first-host precedence", () => {
  const hosts = [{ serverId: "first" }, { serverId: "selected" }];
  const installation = {
    environments: [
      { kind: "host", serverId: "installation-host" },
      { kind: "container", serverId: "installation-dev" },
    ],
  } as NonNullable<Parameters<typeof selectSystemEnvironments>[0]>;
  expect(selectSystemEnvironments(installation, hosts, "explicit", "selected")).toEqual({
    hostId: "explicit",
    devId: "installation-dev",
  });
  expect(selectSystemEnvironments(installation, hosts, undefined, "selected")).toEqual({
    hostId: "installation-host",
    devId: "installation-dev",
  });
  expect(selectSystemEnvironments(null, hosts, undefined, "selected").hostId).toBe("selected");
  expect(selectSystemEnvironments(null, hosts, undefined, "removed").hostId).toBe("first");
});

it("reports a failed live interface through Host status and the single notice, excluding locked data", () => {
  const liveDev = {
    available: true,
    mode: "live" as const,
    reason: null,
    revision: "r",
    changedAt: null,
    checkout: null,
    server: { state: "failed" as const, detail: "Live interface stopped" },
  };
  const state = { ...empty, unlocked: true, liveDev };
  expect(systemEnvironmentState({ target: "host", snapshot, installation: state }).status).toBe(
    "attention",
  );
  expect(
    systemEnvironmentState({ target: "container-daemon", snapshot, installation: state }).status,
  ).toBe("healthy");
  expect(systemAttentionCount(state)).toBe(1);
  expect(systemAttentionCount({ ...state, unlocked: false })).toBe(0);
  // A Lab with no address the dev server admits is a fault too, though nothing ever started.
  const unavailable = {
    ...liveDev,
    available: false,
    reason: "Live dev mode needs the installation's private .ts.net HTTPS address.",
    server: { state: "stopped" as const, detail: null },
  };
  const stranded = { ...state, liveDev: unavailable };
  expect(systemAttentionCount(stranded)).toBe(1);
  expect(systemEnvironmentState({ target: "host", snapshot, installation: stranded }).status).toBe(
    "attention",
  );
});

// #639: a failure counts until a later success on the same target or the owner's dismissal.
// The failure that is the latest state of its target always counts.
const record = (status: string, createdAt: string, extra: Record<string, unknown> = {}) => ({
  id: `${status}-${createdAt}`,
  status,
  createdAt,
  ...extra,
});
const broker = (status: string, createdAt: string, extra?: Record<string, unknown>) =>
  record(status, createdAt, { target: "preview-broker", ...extra });
const host = (status: string, createdAt: string, extra?: Record<string, unknown>) =>
  record(status, createdAt, { target: "session-host", ...extra });
/** What the coordinator observed about the session host: installed and answering, or not. */
const sessionHostStatus = (
  installed: boolean,
  plist: "absent" | "matching" | "different",
  observedAt: string,
  answeringPid = 4242,
) => ({
  supported: true,
  installed,
  detail: {
    label: "fixture.session-host",
    plist,
    loaded: installed,
    pid: installed ? 4242 : null,
    lastExitStatus: null,
    runs: null,
    host: installed ? { pid: answeringPid, sessions: 0 } : null,
    settingEnabled: true,
    observedAt,
  },
});
it.each([
  [
    "broker failure superseded by a later success",
    { brokerJobs: [broker("failed", "1"), broker("succeeded", "2")] },
    [],
    [],
  ],
  [
    "broker failure after a success",
    { brokerJobs: [broker("succeeded", "1"), broker("failed", "2")] },
    [],
    ["broker"],
  ],
  [
    "success on another target does not supersede",
    {
      brokerJobs: [
        broker("failed", "1"),
        broker("succeeded", "2", { target: "preview-broker-deployment" }),
      ],
    },
    [],
    ["broker"],
  ],
  [
    "failed session host install, then a successful restart",
    {
      sessionHost: {
        jobs: [
          host("failed", "2026-11-14T00:00:00Z", { operation: "session-host-install" }),
          host("succeeded", "2026-11-14T00:00:00.500Z", { operation: "session-host-restart" }),
        ],
        status: null,
      },
    },
    [],
    ["session-host"],
  ],
  [
    // As strings, "…00.500Z" sorts before "…00Z"; parsed, it is half a second later.
    "failed session host install, then a successful install half a second later",
    {
      sessionHost: {
        jobs: [
          host("failed", "2026-11-14T00:00:00Z", { operation: "session-host-install" }),
          host("succeeded", "2026-11-14T00:00:00.500Z", { operation: "session-host-install" }),
        ],
        status: null,
      },
    },
    [],
    [],
  ],
  // A failure whose cause went away without a new record: the coordinator already holds the
  // evidence, so it stops counting without a click.
  [
    "helper failure the owner verified as recovered",
    {
      helperJobs: [
        record("failed", "1", {
          target: "native-helper",
          stage: "recovered",
          recoveryVerifiedAt: "2026-12-07T00:00:00Z",
        }),
      ],
    },
    [],
    [],
  ],
  [
    "helper failure that still needs review",
    { helperJobs: [record("failed", "1", { target: "native-helper", stage: "prepared" })] },
    [],
    ["helper"],
  ],
  [
    "failed session host install, now observed installed and answering",
    {
      sessionHost: {
        jobs: [host("failed", "2026-12-07T00:00:00Z", { operation: "session-host-install" })],
        status: sessionHostStatus(true, "matching", "2026-12-07T00:05:00Z"),
      },
    },
    [],
    [],
  ],
  [
    "failed session host install, observed before job creation",
    {
      sessionHost: {
        jobs: [host("failed", "2026-12-07T00:00:00Z", { operation: "session-host-install" })],
        status: sessionHostStatus(true, "matching", "2026-12-06T23:59:00Z"),
      },
    },
    [],
    ["session-host"],
  ],
  [
    "failed session host install, latest observation is from the request instant",
    {
      sessionHost: {
        jobs: [host("failed", "2026-12-07T00:00:00Z", { operation: "session-host-install" })],
        status: sessionHostStatus(true, "matching", "2026-12-07T00:00:00Z"),
      },
    },
    [],
    ["session-host"],
  ],
  [
    "failed session host install, a different process answers",
    {
      sessionHost: {
        jobs: [host("failed", "2026-12-07T00:00:00Z", { operation: "session-host-install" })],
        status: sessionHostStatus(true, "matching", "2026-12-07T00:05:00Z", 4343),
      },
    },
    [],
    ["session-host"],
  ],
  [
    "failed session host install, still not installed",
    {
      sessionHost: {
        jobs: [host("failed", "2026-12-07T00:00:00Z", { operation: "session-host-install" })],
        status: sessionHostStatus(false, "absent", "2026-12-07T00:05:00Z"),
      },
    },
    [],
    ["session-host"],
  ],
  [
    "failed session host removal, job absent but cleanup unverified",
    {
      sessionHost: {
        jobs: [host("failed", "2026-12-07T00:00:00Z", { operation: "session-host-remove" })],
        status: sessionHostStatus(false, "absent", "2026-12-07T00:05:00Z"),
      },
    },
    [],
    ["session-host"],
  ],
  [
    "failed session host restart, which the live status cannot prove",
    {
      sessionHost: {
        jobs: [host("failed", "2026-12-07T00:00:00Z", { operation: "session-host-restart" })],
        status: sessionHostStatus(true, "matching", "2026-12-07T00:05:00Z"),
      },
    },
    [],
    ["session-host"],
  ],
  [
    "broker failure the owner dismissed on the coordinator",
    {
      brokerJobs: [broker("failed", "1")],
      healthDismissals: {
        dismissals: [{ queue: "preview-broker", id: "failed-1", dismissedAt: "2" }],
      },
    },
    [],
    [],
  ],
  [
    "a dismissal recorded for another queue does not hide a broker failure",
    {
      brokerJobs: [broker("failed", "1")],
      healthDismissals: {
        dismissals: [{ queue: "session-host", id: "failed-1", dismissedAt: "2" }],
      },
    },
    [],
    ["broker"],
  ],
  [
    "latest failed restart the owner dismissed",
    {
      jobs: [job("r1", "failed", "2026-11-14T00:00:00Z")],
      healthDismissals: { dismissals: [{ queue: "restart", id: "r1", dismissedAt: "2" }] },
    },
    [],
    [],
    "healthy",
  ],
  [
    "a pending restart another agent is handling",
    {
      jobs: [{ ...job("r2", "pending", "2026-11-14T00:00:00Z"), delegatedTo: "Builds" }],
      pendingJobs: [{ ...job("r2", "pending", "2026-11-14T00:00:00Z"), delegatedTo: "Builds" }],
    },
    [],
    [],
    "healthy",
  ],
  [
    "latest failed restart",
    { jobs: [job("r1", "failed", "2026-11-14T00:00:00Z")] },
    [],
    ["restarts"],
    "attention",
  ],
  [
    "dismissed session host failure",
    { sessionHost: { jobs: [host("failed", "1", { acknowledgedAt: "2" })], status: null } },
    [],
    [],
  ],
  [
    "failed upgrade, not automatic, superseded",
    {},
    [record("failed", "1"), record("succeeded", "2")],
    [],
  ],
  [
    "dismissed upgrade failure",
    {},
    [record("failed", "1", { automatic: true, acknowledgedAt: "2" })],
    [],
  ],
  ["latest upgrade failed", {}, [record("succeeded", "1"), record("failed", "2")], ["upgrades"]],
  [
    "stale instruction request",
    {
      instructionRequests: {
        revision: 2,
        appendSystemPrompt: "",
        requests: [record("pending", "1", { baseRevision: 1 })],
      },
    },
    [],
    [],
  ],
  [
    "current instruction request",
    {
      instructionRequests: {
        revision: 2,
        appendSystemPrompt: "",
        requests: [record("pending", "1", { baseRevision: 2 })],
      },
    },
    [],
    ["instructions"],
  ],
  [
    // The coordinator judges staleness by the instructions text; another setting moved the revision.
    "instruction request the coordinator reports current",
    {
      instructionRequests: {
        revision: 3,
        appendSystemPrompt: "",
        requests: [record("pending", "1", { baseRevision: 2, stale: false })],
      },
    },
    [],
    ["instructions"],
  ],
  [
    "instruction request the coordinator reports stale",
    {
      instructionRequests: {
        revision: 2,
        appendSystemPrompt: "",
        requests: [record("pending", "1", { baseRevision: 2, stale: true })],
      },
    },
    [],
    [],
  ],
] as [string, object, object[], string[], string?][])(
  "Health counting: %s",
  (_name, fields, upgrades, rows, hostStatus) => {
    const state = { ...empty, unlocked: true, ...fields } as unknown as InstallationSystemState;
    expect(
      systemHealthItems(state, upgrades as unknown as Parameters<typeof systemHealthItems>[1]).map(
        (item) => item.id,
      ),
    ).toEqual(rows);
    // The Host card reads the same restarts, so it agrees with the Health list and its badge.
    if (hostStatus)
      expect(systemEnvironmentState({ target: "host", snapshot, installation: state }).status).toBe(
        hostStatus,
      );
  },
);

it("counts only unresolved service failures after a reviewed recovery", () => {
  const recoveryId = "00000000-0000-4000-8000-000000000001";
  const recovery = record("failed", "3", { id: recoveryId, target: "maintenance-controller" });
  const jobs = [
    record("failed", "1", {
      target: "maintenance-controller",
      resolvedBy: { requestId: recoveryId },
    }),
    record("failed", "2", {
      target: "maintenance-controller",
      resolvedBy: { requestId: recoveryId },
    }),
    recovery,
  ];
  const counts = (serviceJobs: typeof jobs) => {
    const state = {
      ...empty,
      unlocked: true,
      serviceQueue: { jobs: serviceJobs },
    } as unknown as InstallationSystemState;
    return systemHealthItems(state).map(({ id, count }) => ({ id, count }));
  };
  expect(counts(jobs)).toEqual([{ id: "services", count: 1 }]);
  const unrelated = record("failed", "4", { target: "recovery-launcher" });
  expect(counts([...jobs, unrelated])).toEqual([{ id: "services", count: 2 }]);
});
