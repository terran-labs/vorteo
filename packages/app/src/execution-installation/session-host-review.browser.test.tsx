import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, test, vi } from "vitest";
import { page } from "vitest/browser";
import type {
  SessionHostJob,
  SessionHostOperation,
} from "@getpaseo/protocol/session-host-maintenance";
import type { InstallationPanelModel } from "./panel-model";
import type { RestartSummary } from "@getpaseo/protocol/execution-installation";
import {
  InstallationControls,
  InstallationRestartBanner,
  InstallationSystemDetails,
} from "./panel";
import { useSessionStore } from "@/stores/session-store";
import { sessionHostJobFixture, sessionHostStatusFixture } from "./session-host-review.fixture";
import { brokerReviewFixture } from "./preview-broker-review.fixture";
import { monitorReviewFixture } from "./preview-monitor-review.fixture";
import { helperReviewFixture } from "./helper-review.fixture";
import { healthCardAnchorId, revealHealthCard } from "./health-cards";
import { systemHealthItems } from "@/screens/settings/system/health-model";
import type { SessionHostAction, SessionHostOverview } from "./session-host-review";

vi.mock("./use-installation-upgrades", () => ({
  useInstallationUpgradeStatus: () => ({ data: null }),
  useAgentActionReceipts: () => ({ data: [] }),
}));
vi.mock("@/contexts/toast-api-context", async (original) => ({
  ...(await original<typeof import("@/contexts/toast-api-context")>()),
  useToast: () => ({ error: vi.fn(), show: vi.fn() }),
}));
vi.mock("@/utils/copy-to-clipboard", () => ({ copyToClipboard: vi.fn() }));

const capture = vi.hoisted(() => ({
  model: undefined as InstallationPanelModel | undefined,
  environments: [] as { kind: string; serverId: string }[],
}));
vi.mock("./panel-model", async (original) => {
  const actual = await original<typeof import("./panel-model")>();
  return {
    ...actual,
    InstallationPanelModel: class extends actual.InstallationPanelModel {
      constructor(...args: ConstructorParameters<typeof actual.InstallationPanelModel>) {
        super(...args);
        capture.model = this;
      }
    },
  };
});
vi.mock("./client", () => ({
  InstallationClient: function InstallationClientFixture() {
    return client;
  },
  OwnerAccessExpired: class extends Error {},
  hasInstallationConnections: () => true,
  requestInstallationOwner: () => {
    throw new Error("Unexpected owner transport");
  },
}));
// Upgrades and snapshots are covered by their own tests and need a query client.
vi.mock("./safety-snapshots", () => ({ SafetySnapshotsCard: () => null }));
vi.mock("./installation-upgrade-card", () => ({
  InstallationUpgradeCard: () => null,
  CoordinatorFollowCard: () => null,
}));
vi.mock("./coordinator-settings-card", () => ({ CoordinatorSettingsCard: () => null }));
vi.mock("./installation-change-card", () => ({ InstallationChangesCard: () => null }));
vi.mock("./source-upgrades-card", () => ({ SourceUpgradesCard: () => null }));
vi.mock("./policy", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./policy")>()),
  readExecutionInstallation: () => ({ environments: capture.environments }),
}));
vi.mock("@/runtime/host-runtime", () => ({
  getHostRuntimeStore: () => ({ getHosts: () => [] }),
  useHostRegistryLoaded: () => true,
}));
vi.mock("expo-router", () => ({
  // The panel's plugin navigation imports these; a missing mock export hangs browser mode.
  router: { push: vi.fn(), replace: vi.fn(), navigate: vi.fn() },
  usePathname: () => "/settings/general",
  useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
  useLocalSearchParams: () => ({}),
  useGlobalSearchParams: () => ({}),
}));
// Supply the absolute-fill constant the shared style stub omits, for disabled-action overlays.
vi.mock("react-native-unistyles", async (original) => {
  const actual = await original<typeof import("react-native-unistyles")>();
  return {
    ...actual,
    StyleSheet: {
      ...actual.StyleSheet,
      absoluteFillObject: { position: "absolute", top: 0, right: 0, bottom: 0, left: 0 },
    },
  };
});

let overview: SessionHostOverview | null = { jobs: [], status: sessionHostStatusFixture };
// Queues the Health Fix case table fills; every other test leaves them empty.
const noQueues = () => ({
  restarts: [] as never[],
  helpers: [] as never[],
  monitors: [] as never[],
  brokers: [] as never[],
  instructions: null as never,
});
let queues = noQueues();
let summary: RestartSummary | null = null;
// Locking ends the server session, so a later refresh must not restore owner access.
let sessionValid = true;
const requests: { operation: SessionHostOperation; reason: string }[] = [];
const decisions: { job: SessionHostJob; decision: SessionHostAction }[] = [];
const forbidden = () => {
  throw new Error("No restart decisions or login in this fixture");
};
const client: ConstructorParameters<typeof InstallationPanelModel>[0] = {
  passwordFile: null,
  sessionsSupported: true,
  restoreSession: vi.fn(async () => sessionValid),
  unlock: vi.fn(forbidden),
  lock: vi.fn(async () => {
    sessionValid = false;
  }),
  restartSummary: vi.fn(async () => summary),
  listRestarts: vi.fn(async () => queues.restarts),
  listHelpers: vi.fn(async () => queues.helpers),
  listMonitors: vi.fn(async () => queues.monitors),
  listBrokers: vi.fn(async () => queues.brokers),
  listInstructionRequests: vi.fn(async () => queues.instructions),
  profileSharingStatus: vi.fn(async () => null),
  resolveProfileConflict: vi.fn(forbidden),
  decide: vi.fn(forbidden),
  decideHelper: vi.fn(forbidden),
  sessionHost: vi.fn(async () => overview),
  requestSessionHost: vi.fn(async (operation: SessionHostOperation, reason: string) => {
    requests.push({ operation, reason });
    const job: SessionHostJob = {
      ...sessionHostJobFixture,
      operation,
      plan: { ...sessionHostJobFixture.plan, operation },
    };
    overview = { ...overview!, jobs: [job] };
    return job;
  }),
  decideSessionHost: vi.fn(async (job: SessionHostJob, decision: SessionHostAction) => {
    decisions.push({ job, decision });
    const result: SessionHostJob = {
      ...job,
      status: decision === "approve" ? "approved" : "rejected",
      stage: decision === "approve" ? "dispatch_pending" : "prepared",
    };
    overview = { ...overview!, jobs: [result] };
    return result;
  }),
};

function assertUnclipped(card: HTMLElement, width: number) {
  const bounds = card.getBoundingClientRect();
  expect(bounds.width).toBeGreaterThan(0);
  expect(bounds.left).toBeGreaterThanOrEqual(0);
  expect(bounds.right).toBeLessThanOrEqual(width);
  expect(card.scrollWidth).toBeLessThanOrEqual(card.clientWidth);
  // Text ranges expose clipped long paths and digests even when the card itself fits.
  const walker = document.createTreeWalker(card, NodeFilter.SHOW_TEXT);
  while (walker.nextNode()) {
    if (!walker.currentNode.textContent?.trim()) continue;
    const range = document.createRange();
    range.selectNodeContents(walker.currentNode);
    for (const rect of range.getClientRects()) {
      expect(rect.left).toBeGreaterThanOrEqual(bounds.left - 1);
      expect(rect.right).toBeLessThanOrEqual(bounds.right + 1);
    }
  }
  for (const button of card.querySelectorAll<HTMLElement>('[role="button"]')) {
    expect(button.getBoundingClientRect().height).toBeGreaterThanOrEqual(width === 390 ? 44 : 32);
  }
}

test("the session host card requests, reviews and decides exact plans at 390px", async () => {
  vi.stubGlobal("React", React);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const container = document.createElement("div");
  container.style.cssText = "max-width:720px;margin:0 auto;padding:16px;box-sizing:border-box";
  document.body.style.margin = "0";
  document.body.append(container);
  const root = createRoot(container);
  const render = (width: number) =>
    act(() =>
      root.render(
        <>
          <InstallationControls key={width} />
          <InstallationSystemDetails target="host" />
        </>,
      ),
    );
  const byTestId = (id: string) => container.querySelector<HTMLElement>(`[data-testid="${id}"]`);
  const disabled = (id: string) => byTestId(id)?.getAttribute("aria-disabled") === "true";
  const press = async (id: string) => {
    await act(async () => {
      await page.getByTestId(id).click();
    });
  };
  try {
    render(1280);
    const model = await vi.waitFor(() => {
      expect(capture.model).toBeDefined();
      return capture.model!;
    });
    await act(() => model.initialize());

    for (const width of [390]) {
      overview = { jobs: [], status: sessionHostStatusFixture };
      requests.length = 0;
      decisions.length = 0;
      await page.viewport(width, 900);
      render(width);
      await act(() => model.refresh());

      const card = byTestId("session-host-card")!;
      expect(card.checkVisibility()).toBe(true);
      for (const line of [
        "Installed: no",
        "Loaded: no",
        "Process: none",
        "Last exit: none",
        "Runs: unknown",
        "Host release: not answering",
        "Hosted sessions: unknown",
        "Durable sessions setting: off",
      ])
        expect(card.textContent).toContain(line);
      expect(disabled("session-host-install")).toBe(false);
      expect(disabled("session-host-remove")).toBe(true);
      assertUnclipped(card, width);

      // Install only prepares a plan; nothing is approved yet.
      await press("session-host-install");
      expect(requests).toEqual([
        {
          operation: "session-host-install",
          reason: "Requested by the owner from Installation controls.",
        },
      ]);
      expect(decisions).toEqual([]);
      const job = overview!.jobs[0]!;
      const row = byTestId(`session-host-request-${job.id}`)!;
      expect(row.textContent).toContain("Install the session host job");
      for (const line of [
        `Label: ${job.plan.label}`,
        `Plist: ${job.plan.plistPath}`,
        `Node: ${job.plan.node}`,
        `Entrypoint: ${job.plan.entrypoint}`,
        `Working directory: ${job.plan.workingDirectory}`,
        `PASEO_HOME: ${job.plan.paseoHome}`,
        `HOME: ${job.plan.environment.HOME}`,
        `PATH: ${job.plan.environment.PATH}`,
        `Log: ${job.plan.logPath}`,
        `Plist SHA-256: ${job.plan.plistSha256}`,
        `Plan: ${job.planSha256}`,
      ])
        expect(row.textContent).toContain(line);
      // A second request cannot be opened while this one awaits a decision.
      expect(disabled("session-host-install")).toBe(true);
      expect(disabled(`session-host-${job.id}-approve`)).toBe(false);
      expect(disabled(`session-host-${job.id}-cancel`)).toBe(false);
      await page.screenshot({
        path: `../../../../output/playwright/session-host-${width}-pending.png`,
        fullPage: true,
      });
      assertUnclipped(row, width);

      await press(`session-host-${job.id}-approve`);
      expect(decisions).toEqual([{ job, decision: "approve" }]);
      // Approved, it no longer waits on the owner and folds into In progress (#656). Open it:
      // waiting for dispatch, there is no second approval and cancellation is still possible.
      // The owner's own decision stays in view as one line, so the tap visibly did something.
      expect(byTestId(`decided-${job.id}`)).not.toBeNull();
      await press("system-in-progress-host-toggle");
      expect(disabled(`session-host-${job.id}-approve`)).toBe(true);
      expect(disabled(`session-host-${job.id}-cancel`)).toBe(false);
    }

    // A coordinator without session host jobs: the card disappears.
    overview = null;
    await act(() => model.refresh());
    expect(byTestId("session-host-card")).toBeNull();
  } finally {
    act(() => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  }
}, 60_000);

test("removal is refused in the card while durable sessions are on or sessions run", async () => {
  vi.stubGlobal("React", React);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const installed = {
    ...sessionHostStatusFixture.detail!,
    plist: "matching" as const,
    loaded: true,
    pid: 4242,
    lastExitStatus: 0,
    runs: 1,
    host: { pid: 4242, release: "0.11.0-beta.3.vorteo.707", sessions: 1 },
    settingEnabled: true,
  };
  overview = { jobs: [], status: { supported: true, installed: true, detail: installed } };
  try {
    act(() =>
      root.render(
        <>
          <InstallationControls key="removal" />
          <InstallationSystemDetails target="host" />
        </>,
      ),
    );
    const model = await vi.waitFor(() => {
      expect(capture.model).toBeDefined();
      return capture.model!;
    });
    await act(() => model.initialize());
    await act(() => model.refresh());
    const remove = container.querySelector<HTMLElement>('[data-testid="session-host-remove"]')!;
    expect(remove.getAttribute("aria-disabled")).toBe("true");
    expect(container.textContent).toContain("Process: 4242");
    expect(container.textContent).toContain("Durable sessions setting: on");
    // The model refuses even if a stale button is pressed, and explains why.
    requests.length = 0;
    await act(() => model.requestSessionHost("session-host-remove"));
    expect(requests).toEqual([]);
    expect(container.textContent).toContain("Turn off durable sessions first");
  } finally {
    act(() => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  }
});

test("an uninspectable session host keeps its jobs reviewable and blocks new requests", async () => {
  vi.stubGlobal("React", React);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const job = sessionHostJobFixture;
  overview = { jobs: [job], status: null };
  try {
    act(() =>
      root.render(
        <>
          <InstallationControls key="unavailable" />
          <InstallationSystemDetails target="host" />
        </>,
      ),
    );
    const model = await vi.waitFor(() => {
      expect(capture.model).toBeDefined();
      return capture.model!;
    });
    await act(() => model.initialize());
    await act(() => model.refresh());
    const attribute = (id: string) =>
      container.querySelector(`[data-testid="${id}"]`)?.getAttribute("aria-disabled");
    expect(container.querySelector('[data-testid="session-host-status"]')?.textContent).toBe(
      "Status unavailable",
    );
    expect(attribute("session-host-install")).toBe("true");
    expect(attribute("session-host-remove")).toBe("true");
    expect(container.textContent).toContain(`Plan: ${job.planSha256}`);
    expect(attribute(`session-host-${job.id}-approve`)).not.toBe("true");
    expect(attribute(`session-host-${job.id}-cancel`)).not.toBe("true");
  } finally {
    act(() => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  }
});

test("a pending upgrade names the Host agents holding the session host", async () => {
  vi.stubGlobal("React", React);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const detail = {
    ...sessionHostStatusFixture.detail!,
    plist: "matching" as const,
    loaded: true,
    pid: 4242,
    lastExitStatus: 0,
    runs: 1,
    host: { pid: 4242, release: "0.11.0-beta.3.vorteo.707", sessions: 2 },
    installedRelease: "0.11.0-beta.3.vorteo.760",
    upgradePending: true,
    settingEnabled: true,
  };
  const agent = (id: string, title: string, overrides: Record<string, unknown>) => ({
    id,
    title,
    hosted: true,
    status: "idle",
    pendingPermissions: [],
    ...overrides,
  });
  const agents = new Map(
    [
      agent("asking", "Release notes", { pendingPermissions: [{ id: "permission-1" }] }),
      agent("quiet", "Idle helper", {}),
    ].map((entry) => [entry.id, entry]),
  );
  const previous = useSessionStore.getState().sessions;
  capture.environments = [{ kind: "host", serverId: "host-1" }];
  // Only the fields the card reads; the rest of a session is irrelevant here.
  useSessionStore.setState({
    sessions: { ...previous, "host-1": { agents } } as unknown as typeof previous,
  });
  overview = { jobs: [], status: { supported: true, installed: true, detail } };
  try {
    act(() =>
      root.render(
        <>
          <InstallationControls key="holders" />
          <InstallationSystemDetails target="host" />
        </>,
      ),
    );
    const model = await vi.waitFor(() => {
      expect(capture.model).toBeDefined();
      return capture.model!;
    });
    await act(() => model.initialize());
    await act(() => model.refresh());
    const holders = await vi.waitFor(() => {
      const element = container.querySelector('[data-testid="session-host-upgrade-holders"]');
      expect(element).not.toBeNull();
      return element!;
    });
    expect(holders.textContent).toContain("Answer their requests");
    expect(holders.textContent).toContain("Release notes: waiting for your answer");
    expect(holders.textContent).not.toContain("Idle helper");

    // Without a pending upgrade the list disappears.
    overview = {
      jobs: [],
      status: { supported: true, installed: true, detail: { ...detail, upgradePending: false } },
    };
    await act(() => model.refresh());
    expect(container.querySelector('[data-testid="session-host-upgrade-holders"]')).toBeNull();
  } finally {
    capture.environments = [];
    useSessionStore.setState({ sessions: previous });
    act(() => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  }
});

// Last: it locks the shared panel model.
test("a pending session host request raises one System notice while controls are locked", async () => {
  vi.stubGlobal("React", React);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const idle = { requested: 0, queued: 0, running: 0 };
  try {
    act(() =>
      root.render(
        <>
          <InstallationControls key="banner" />
          <InstallationSystemDetails target="host" />
        </>,
      ),
    );
    const model = await vi.waitFor(() => {
      expect(capture.model).toBeDefined();
      return capture.model!;
    });
    await act(() => model.initialize());
    await act(() => model.lock());
    // The wide sidebar lists System items in its Questions list; the rail keeps the icon.
    act(() => root.render(<InstallationRestartBanner placement="rail" />));
    const banner = () =>
      container.querySelector<HTMLElement>('[data-testid="installation-restart-banner"]');

    summary = { ...idle, sessionHost: { requested: 1, queued: 0, running: 0 } };
    await act(() => model.refresh());
    expect(banner()?.getAttribute("aria-label")).toBe("System needs attention (1)");
    expect(banner()?.getAttribute("aria-expanded")).toBeNull();

    // Queued work does not need another approval notice.
    summary = { ...idle, sessionHost: { requested: 0, queued: 1, running: 0 } };
    await act(() => model.refresh());
    expect(banner()).toBeNull();

    summary = { ...idle, sessionHost: { requested: 0, queued: 0, running: 0 } };
    await act(() => model.refresh());
    expect(banner()).toBeNull();
  } finally {
    summary = null;
    act(() => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  }
});

// #639: every Health row's Fix lands on its card, in the Details that hold it, with an enabled
// control to focus. The anchor ties the Health row to the card the panel actually renders.
const failed = { status: "failed", detail: "It stopped.", createdAt: "2026-11-14T00:00:00.000Z" };
test.each([
  [
    "session host",
    () => ({ sessionHost: [{ ...sessionHostJobFixture, ...failed, stage: "failed" }] }),
  ],
  ["broker", () => ({ brokers: [{ ...brokerReviewFixture, ...failed }] })],
  ["monitor", () => ({ monitors: [{ ...monitorReviewFixture, ...failed }] })],
  ["helper", () => ({ helpers: [{ ...helperReviewFixture, status: "pending" }] })],
  [
    "instructions",
    () => ({
      instructions: {
        revision: 3,
        appendSystemPrompt: "old",
        requests: [
          {
            id: "6f1c2a8e-8a8b-4d7e-9a43-6f0d1c2b3a4d",
            status: "pending",
            environment: "host",
            requester: "agent",
            reason: "Add a rule",
            baseRevision: 3,
            baseSha256: "a".repeat(64),
            appendSystemPrompt: "new",
            proposedSha256: "b".repeat(64),
            createdAt: failed.createdAt,
            decidedAt: null,
            appliedRevision: null,
            detail: null,
          },
        ],
      },
    }),
  ],
  [
    "failed restart",
    () => ({
      restarts: [
        {
          id: "restart-1",
          revision: "restart-1",
          target: "host",
          requestedBy: "host-agent",
          reason: "Restart",
          createdAt: failed.createdAt,
          expiresAt: "9999-12-31T00:00:00Z",
          status: "failed",
          detail: "It stopped.",
        },
      ],
    }),
  ],
])("the %s Health row's Fix lands on an enabled control in its card", async (_name, fill) => {
  vi.stubGlobal("React", React);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const filled = fill() as Partial<ReturnType<typeof noQueues>> & {
    sessionHost?: SessionHostJob[];
  };
  queues = { ...noQueues(), ...filled };
  overview = { jobs: filled.sessionHost ?? [], status: sessionHostStatusFixture };
  sessionValid = true;
  await page.viewport(390, 900);
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  try {
    act(() => root.render(<InstallationSystemDetails target="host" />));
    const model = await vi.waitFor(() => {
      expect(capture.model).toBeDefined();
      return capture.model!;
    });
    await act(() => model.initialize());
    await act(() => model.refresh());
    const items = systemHealthItems(model.getState());
    expect(items).toHaveLength(1);
    const [item] = items;
    if (!item.cardInSheet) act(() => revealHealthCard(item.card!, item.cardHost!));
    const anchor = await vi.waitFor(() => {
      const element = document.getElementById(healthCardAnchorId(item.cardHost!, item.card!));
      expect(element).not.toBeNull();
      return element!;
    });
    const controls = [...anchor.querySelectorAll<HTMLElement>('[role="button"], button')].filter(
      (control) => control.getAttribute("aria-disabled") !== "true",
    );
    expect(controls.length).toBeGreaterThan(0);
  } finally {
    act(() => root.unmount());
    container.remove();
    queues = noQueues();
    overview = { jobs: [], status: sessionHostStatusFixture };
  }
});

// #656: Host Details opens only what waits on the owner. Many finished records stay folded in
// History until it is expanded, while an approval the owner must give is visible at once.
test("finished records stay folded while a waiting approval is visible", async () => {
  vi.stubGlobal("React", React);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const finished = Array.from({ length: 12 }, (_, index) => ({
    ...brokerReviewFixture,
    id: `00000000-0000-4000-8000-${String(index + 1).padStart(12, "0")}`,
    revision: `00000000-0000-4000-9000-${String(index + 1).padStart(12, "0")}`,
    status: "succeeded",
    createdAt: new Date(Date.UTC(2026, 10, 1, index)).toISOString(),
  }));
  queues = { ...noQueues(), brokers: finished as never[] };
  const waiting = {
    ...sessionHostJobFixture,
    status: "pending" as const,
    stage: "prepared" as const,
  };
  overview = { jobs: [waiting], status: sessionHostStatusFixture };
  sessionValid = true;
  await page.viewport(1280, 900);
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  try {
    act(() => root.render(<InstallationSystemDetails target="host" />));
    const model = await vi.waitFor(() => {
      expect(capture.model).toBeDefined();
      return capture.model!;
    });
    await act(() => model.initialize());
    await act(() => model.refresh());
    const shown = (prefix: string) =>
      container.querySelectorAll(`[data-testid^="${prefix}"]`).length;
    // The waiting session host request is open; no finished broker record is on the page.
    await vi.waitFor(() => expect(shown(`session-host-request-${waiting.id}`)).toBe(1));
    expect(shown("broker-request-")).toBe(0);
    await act(async () => {
      await page.getByTestId("restart-history-toggle").click();
    });
    await vi.waitFor(() => expect(shown("broker-request-")).toBe(finished.length));
  } finally {
    act(() => root.unmount());
    container.remove();
    queues = noQueues();
    overview = { jobs: [], status: sessionHostStatusFixture };
  }
});
