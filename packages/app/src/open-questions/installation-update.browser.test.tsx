import { act } from "react";
import { createRoot } from "react-dom/client";
import { beforeEach, expect, it, vi } from "vitest";
import { page } from "vitest/browser";
import { SidebarStatusRows } from "@/components/sidebar/status-rows";
import { registerSettingsJump } from "@/screens/settings/settings-jump";

const mocks = vi.hoisted(() => ({
  push: vi.fn(),
  confirm: vi.fn(async () => false),
  decide: vi.fn(),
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
vi.mock("@/utils/navigate-to-agent", () => ({ navigateToAgent: vi.fn() }));
vi.mock("./card", () => ({
  OpenQuestion: () => null,
  useQuestionAnswer: vi.fn(),
  useQuestionDismiss: vi.fn(),
}));
vi.mock("./expanded-modal", () => ({ ExpandedOpenQuestionsModal: () => null }));
vi.mock("@/previews/global-live-previews-card", () => ({ GlobalLivePreviewsCard: () => null }));
vi.mock("@/agent-profiles/model-release-notices", () => ({ ModelReleaseNotices: () => null }));
vi.mock("./approval-item", () => ({ ApprovalItem: () => null }));
vi.mock("expo-router", () => ({ useRouter: () => ({ push: mocks.push }) }));
vi.mock("@/runtime/host-runtime", () => ({ useHosts: () => [] }));
vi.mock("@/stores/session-store", () => ({ useSessionStore: () => [] }));
vi.mock("@/hooks/use-archive-agent", () => ({
  selectPendingArchiveAgentIds: () => [],
  usePendingArchiveState: () => ({}),
}));
vi.mock("@/execution-installation/panel", () => ({
  useInstallationOwnerClient: () => ({}),
  InstallationRestartBanner: () => null,
}));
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
    },
  }),
  useInstallationUpgradeActions: () => ({ decide: { mutate: mocks.decide } }),
}));

beforeEach(() => {
  mocks.push.mockClear();
  mocks.confirm.mockClear();
  mocks.decide.mockClear();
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

it("keeps a running install accessible with no questions, shows a spinner without static rules, and opens status independently of approval", async () => {
  await page.viewport(1280, 800);
  const node = document.createElement("div");
  document.body.append(node);
  const root = createRoot(node);
  const jump = vi.fn();
  const unregister = registerSettingsJump(jump);
  try {
    act(() => root.render(<SidebarStatusRows />));
    await expect
      .element(page.getByRole("button", { name: "Open questions" }))
      .not.toBeInTheDocument();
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
    await status.click();
    expect(mocks.push).toHaveBeenCalledWith("/settings/system?setting=maintenance.updates.status");
    expect(mocks.confirm).not.toHaveBeenCalled();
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
