import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { beforeEach, expect, it, vi } from "vitest";
import { page } from "vitest/browser";
import { SidebarStatusRows } from "@/components/sidebar/status-rows";
import { publishPromptRow } from "./prompt-rows";
import { registerSettingsJump } from "@/screens/settings/settings-jump";

const mocks = vi.hoisted(() => ({
  push: vi.fn(),
  confirm: vi.fn(async () => false),
  decide: vi.fn(),
  cancelsRunning: undefined as true | undefined,
  docked: false,
  upgrade: {
    id: "sample",
    release: "release-26.12.200-beta",
    status: "running",
    restart: "after-work",
    createdAt: "2026-12-03T12:00:00Z",
    steps: [] as Array<{ name: string; status: string; detail?: string }>,
    detail: undefined as string | undefined,
    automatic: undefined as boolean | undefined,
    acknowledgedAt: undefined as string | undefined,
  },
}));
vi.mock("@/appearance/shape", async (original) => ({
  ...(await original<typeof import("@/appearance/shape")>()),
  useIsDockedChrome: () => mocks.docked,
}));
vi.mock("@/utils/navigate-to-agent", () => ({ navigateToAgent: vi.fn() }));
vi.mock("./card", () => ({
  OpenQuestion: () => null,
  useQuestionAnswer: vi.fn(),
  useQuestionDismiss: vi.fn(),
}));
// The full view, reduced to what this file is about: once open it shows the update's own card
// among its members, as the real one does.
vi.mock("./expanded-modal", () => ({
  ExpandedOpenQuestionsModal: (props: {
    visible: boolean;
    entries: { key: string; standalone?: { body: ReactNode } }[];
  }) =>
    props.visible ? (
      <>
        {props.entries.map((entry) => (
          <div key={entry.key}>{entry.standalone?.body}</div>
        ))}
      </>
    ) : null,
}));
vi.mock("@/build-queue/sidebar-row", () => ({ SidebarBuildQueueRow: () => null }));
vi.mock("@/previews/global-live-previews-card", () => ({ GlobalLivePreviewsCard: () => null }));
vi.mock("@/components/sidebar/global-pinned-card", () => ({ GlobalPinnedCard: () => null }));
vi.mock("@/hooks/use-action-error", () => ({ useReportActionError: () => () => undefined }));
vi.mock("./approval-item", () => ({ ApprovalItem: () => null }));
vi.mock("expo-router", () => ({
  router: { push: mocks.push },
  useRouter: () => ({ push: mocks.push }),
  useLocalSearchParams: () => ({}),
  usePathname: () => "/",
  useSegments: () => [],
}));
vi.mock("@/runtime/host-runtime", () => ({
  getHostRuntimeStore: () => undefined,
  hasConfiguredLocalDaemonOverride: () => false,
  isHostRuntimeConnected: () => true,
  isHostRuntimeDirectoryLoading: () => false,
  useHostConfirmation: () => undefined,
  useHostMutations: () => undefined,
  useHostRegistryLoaded: () => true,
  useHostRegistryStatus: () => undefined,
  useHostRuntimeAgentDirectoryStatus: () => undefined,
  useHostRuntimeClient: () => null,
  useHostRuntimeConnectionStatus: () => "online",
  useHostRuntimeConnectionStatuses: () => new Map(),
  useHostRuntimeIsConnected: () => true,
  useHostRuntimeLastError: () => null,
  useHostRuntimeSnapshot: () => undefined,
  useHosts: () => [],
}));
vi.mock("@/stores/session-store", () => ({ useSessionStore: () => [] }));
vi.mock("@/hooks/use-archive-agent", () => ({
  ARCHIVE_AGENT_PENDING_QUERY_KEY: ["archive-agent-pending"],
  selectPendingArchiveAgentIds: () => [],
  usePendingArchiveState: () => ({}),
}));
vi.mock("@/execution-installation/panel", () => ({
  useInstallationOwnerClient: () => ({}),
  useInstallationOwnerAccess: () => ({ unlocked: true }),
  useInstallationSystemModel: () => null,
  InstallationRestartBanner: () => null,
  SYSTEM_ATTENTION_ICON: null,
  useSystemAttention: () => ({
    items: [],
    count: 0,
    label: "System needs attention (0)",
    locked: false,
  }),
  useOpenSystemHealth: () => () => {},
}));
// The installation's own rows have their own table test; here the list holds only the update.
vi.mock("./use-system-rows", () => ({
  useSystemRows: () => ({ rows: [], count: 0, fault: false }),
  useOpenSystemRow: () => ({ open: () => {}, unlockVisible: false, closeUnlock: () => {} }),
}));
vi.mock("@/components/settings/owner-lock", () => ({ OwnerUnlockDialog: () => null }));
vi.mock("@/execution-installation/maintenance-status", () => ({
  MaintenanceSidebarRow: () => null,
}));
vi.mock("@/sidebar-state/status", () => ({ SidebarSyncNotice: () => null }));
vi.mock("@/utils/confirm-dialog", () => ({ confirmDialog: mocks.confirm }));
vi.mock("@/execution-installation/use-installation-upgrades", () => ({
  useCoordinatorFollowActions: vi.fn(),
  useCoordinatorFollowStatus: vi.fn(),
  useInstallationUpgradeStatus: () => ({
    data: {
      available: true,
      policy: { mode: "automatic", channel: "beta" },
      upgrades: [mocks.upgrade],
      cancelsRunning: mocks.cancelsRunning,
    },
  }),
  useInstallationUpgradeActions: () => ({ decide: { mutate: mocks.decide } }),
}));

/** The sidebar shows the update as one row; its controls are in the full view the row opens. */
async function openUpdate(kind: "question" | "progress" | "notice") {
  await page.getByTestId(`global-installation-update-row-${kind}`).click();
}

beforeEach(() => {
  mocks.push.mockClear();
  // A failed click must not carry an unused one-shot approval into the next test.
  mocks.confirm.mockReset();
  mocks.decide.mockClear();
  mocks.cancelsRunning = undefined;
  mocks.upgrade = {
    id: "sample",
    release: "release-26.12.200-beta",
    status: "running",
    restart: "after-work",
    createdAt: "2026-12-03T12:00:00Z",
    steps: [],
    detail: undefined,
    automatic: undefined,
    acknowledgedAt: undefined,
  };
});

it("lists a running install as one row with no questions, and opens status and decisions from the full view", async () => {
  await page.viewport(1280, 800);
  const node = document.createElement("div");
  document.body.append(node);
  const root = createRoot(node);
  const jump = vi.fn();
  const unregister = registerSettingsJump(jump);
  try {
    act(() => root.render(<SidebarStatusRows />));
    // Installing restarts the Host, so nothing in the sidebar row itself decides anything.
    await expect.element(page.getByRole("button", { name: "View status" })).not.toBeInTheDocument();
    await expect.element(page.getByRole("button", { name: "Install now" })).not.toBeInTheDocument();
    await openUpdate("progress");
    expect(node.querySelector('[data-testid="global-installation-update-rule"]')).toBeNull();
    expect(
      node.querySelector('[data-testid="global-installation-update-progress"]'),
    ).not.toBeNull();
    expect(node.querySelector('[data-testid="global-installation-update-spinner"]')).not.toBeNull();

    const status = page.getByRole("button", { name: "View status" });
    await expect.element(status).toBeVisible();
    act(() => root.render(<SidebarStatusRows surface="phone-settings" />));
    await status.click();
    expect(jump).toHaveBeenCalledWith({
      pane: "system.overview",
      settingId: "maintenance.updates.status",
      focus: true,
    });
    unregister();
    // Going to Settings closes the full view, so each further press opens it from the row again.
    await openUpdate("progress");
    await status.click();
    expect(mocks.push).toHaveBeenCalledWith("/settings/system?setting=maintenance.updates.status");
    expect(mocks.confirm).not.toHaveBeenCalled();
    await openUpdate("progress");
    await page.getByRole("button", { name: "Install now" }).click();
    expect(mocks.confirm).toHaveBeenCalledOnce();
    expect(mocks.decide).not.toHaveBeenCalled();
  } finally {
    unregister();
    act(() => root.unmount());
    node.remove();
  }
});

it("keeps View status and Dismiss usable without a spinner on failed automatic update notices", async () => {
  mocks.upgrade = {
    id: "failed-auto",
    release: "release-26.12.700",
    status: "failed",
    restart: "after-work",
    automatic: true,
    createdAt: "2026-12-07T12:00:00Z",
    detail: "Release conflicts with installed history.",
    steps: [],
    acknowledgedAt: undefined,
  };
  await page.viewport(1280, 800);
  const node = document.createElement("div");
  document.body.append(node);
  const root = createRoot(node);
  const jump = vi.fn();
  const unregister = registerSettingsJump(jump);
  try {
    act(() => root.render(<SidebarStatusRows />));
    await openUpdate("notice");
    expect(node.querySelector('[data-testid="global-installation-update-notice"]')).not.toBeNull();
    expect(node.querySelector('[data-testid="global-installation-update-rule"]')).toBeNull();
    expect(node.querySelector('[data-testid="global-installation-update-spinner"]')).toBeNull();

    const status = page.getByRole("button", { name: "View status" });
    const dismiss = page.getByRole("button", { name: "Dismiss" });
    await expect.element(status).toBeVisible();
    await expect.element(dismiss).toBeVisible();

    await status.click();
    expect(jump).toHaveBeenCalledWith({
      pane: "system.overview",
      settingId: "maintenance.updates.status",
      focus: true,
    });

    // Going to Settings closed the full view; the notice is still listed, so open it again.
    await openUpdate("notice");
    await dismiss.click();
    expect(mocks.decide).toHaveBeenCalledWith({
      upgrade: mocks.upgrade,
      decision: "acknowledge",
    });
  } finally {
    unregister();
    act(() => root.unmount());
    node.remove();
  }
});

it("keeps View status and all pending upgrade decisions accessible in a narrow sidebar", async () => {
  mocks.upgrade = {
    id: "pending-beta",
    release: "release-26.12.800-beta",
    status: "pending",
    restart: "after-work",
    createdAt: "2026-12-08T08:00:00Z",
    steps: [],
    detail: undefined,
    automatic: undefined,
    acknowledgedAt: undefined,
  };
  await page.viewport(1280, 800);
  const node = document.createElement("div");
  node.style.width = "280px";
  document.body.append(node);
  const root = createRoot(node);
  try {
    act(() => root.render(<SidebarStatusRows />));
    await openUpdate("question");
    const card = node.querySelector<HTMLElement>(
      '[data-testid="global-installation-update-question"]',
    );
    expect(card).not.toBeNull();
    await expect.element(page.getByRole("button", { name: "View status" })).toBeVisible();
    await expect
      .element(page.getByRole("button", { name: "Install after current work" }))
      .toBeVisible();
    await expect.element(page.getByRole("button", { name: "Skip this release" })).toBeVisible();
    const installNow = page.getByRole("button", { name: "Install now" });
    await expect.element(installNow).toBeVisible();

    await page.getByRole("button", { name: "Skip this release" }).click();
    expect(mocks.decide).toHaveBeenCalledWith({
      upgrade: mocks.upgrade,
      decision: "reject",
    });
  } finally {
    act(() => root.unmount());
    node.remove();
  }
});

it("confirms cancellation and legacy container deferral separately in a narrow sidebar", async () => {
  Object.assign(mocks.upgrade, {
    safeWait: { step: "dev", reason: "work", since: mocks.upgrade.createdAt },
  });
  const node = document.createElement("div");
  node.style.width = "280px";
  document.body.append(node);
  const root = createRoot(node);
  try {
    act(() => root.render(<SidebarStatusRows />));
    await openUpdate("progress");
    const cancel = page.getByRole("button", { name: "Cancel remaining steps" });
    const defer = page.getByRole("button", { name: "Defer legacy container update" });
    await cancel.click();
    await defer.click();
    expect(mocks.confirm).toHaveBeenCalledTimes(2);
    expect(mocks.decide).not.toHaveBeenCalled();
    mocks.confirm.mockResolvedValueOnce(true);
    await cancel.click();
    expect(mocks.decide).toHaveBeenCalledWith({
      upgrade: mocks.upgrade,
      decision: "cancel-remaining",
    });
    mocks.confirm.mockResolvedValueOnce(true);
    await defer.click();
    expect(mocks.decide).toHaveBeenCalledTimes(2);
    expect(mocks.decide).toHaveBeenLastCalledWith({
      upgrade: mocks.upgrade,
      decision: "defer-dev",
    });
  } finally {
    act(() => root.unmount());
    node.remove();
  }
});

it("offers Cancel install on a running install only when the coordinator supports it", async () => {
  const node = document.createElement("div");
  document.body.append(node);
  const root = createRoot(node);
  const cancel = page.getByRole("button", { name: "Cancel install" });
  try {
    act(() => root.render(<SidebarStatusRows />));
    await openUpdate("progress");
    await expect.element(page.getByRole("button", { name: "View status" })).toBeVisible();
    await expect.element(cancel).not.toBeInTheDocument();
    await expect
      .element(page.getByTestId("installation-upgrade-defer-dev"))
      .not.toBeInTheDocument();

    mocks.cancelsRunning = true;
    act(() => root.render(<SidebarStatusRows surface="phone-settings" />));
    await cancel.click();
    expect(mocks.confirm).toHaveBeenCalledOnce();
    expect(mocks.decide).not.toHaveBeenCalled();
    mocks.confirm.mockResolvedValueOnce(true);
    await cancel.click();
    expect(mocks.decide).toHaveBeenCalledOnce();
    expect(mocks.decide).toHaveBeenCalledWith({
      upgrade: mocks.upgrade,
      decision: "cancel-running",
    });
  } finally {
    act(() => root.unmount());
    node.remove();
  }
});

it("gives an urgent prompt its own button, and Next only opens its card", async () => {
  await page.viewport(1280, 800);
  const node = document.createElement("div");
  document.body.append(node);
  const root = createRoot(node);
  const reload = vi.fn();
  const dismiss = vi.fn();
  const prompt = { stamp: "1", tag: "App", dismissLabel: "Dismiss", onDismiss: dismiss };
  const unpublish = [
    publishPromptRow({
      ...prompt,
      key: "outdated-tab",
      line: "Tab out of date",
      urgent: true,
      openLabel: "Reload",
      onOpen: reload,
    }),
    publishPromptRow({
      ...prompt,
      key: "models",
      line: "New model",
      openLabel: "Review",
      onOpen: vi.fn(),
    }),
  ];
  try {
    act(() => root.render(<SidebarStatusRows />));
    await page.getByRole("button", { name: "Reload", exact: true }).click();
    expect(reload).toHaveBeenCalledOnce();
    expect(dismiss).not.toHaveBeenCalled();
    await expect
      .element(page.getByRole("button", { name: "Review", exact: true }))
      .not.toBeInTheDocument();

    // Next is the docked themes' button. It must never reload a tab the owner is typing in.
    mocks.docked = true;
    act(() => root.render(<SidebarStatusRows key="docked" />));
    await page.getByRole("button", { name: /^Open next item/ }).click();
    await expect.element(page.getByTestId("global-prompt-card").first()).toBeVisible();
    expect(reload).toHaveBeenCalledOnce();
  } finally {
    mocks.docked = false;
    act(() => {
      for (const remove of unpublish) remove();
      root.unmount();
    });
    node.remove();
  }
});
