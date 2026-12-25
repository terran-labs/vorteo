import { PARENT_AGENT_ID_LABEL } from "@getpaseo/protocol/agent-labels";
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { expect, test, type Page } from "../support/fixtures";
import { seedMockAgentWorkspace, openAgentRoute } from "../support/helpers/mock-agent";
import { connectDaemonClient } from "../support/helpers/daemon-client-loader";
import { getServerId } from "../support/helpers/server-id";
import { daemonWsRoutePattern } from "../support/helpers/daemon-port";

/**
 * Escape closes an open tooltip first and the menu on the next press, so keep pressing until
 * no menu backdrop remains.
 */
async function closeMenus(page: Page) {
  const backdrop = page.locator('[aria-label="Menu backdrop"]');
  for (let attempt = 0; attempt < 3 && (await backdrop.count()) > 0; attempt += 1) {
    await page.keyboard.press("Escape");
    await page.waitForTimeout(150);
  }
  await expect(backdrop).toHaveCount(0);
}

/** The labels submenu repeats the workspace menu's toggles; act on the submenu's copy. */
function labelsItem(page: Page, workspaceId: string, item: "protected" | "schedules") {
  return page
    .getByTestId(`sidebar-workspace-menu-content-${getServerId()}:${workspaceId}-workspaceLabels`)
    .getByTestId(`workspace-${item}-${workspaceId}`);
}

async function openMenu(page: Page, workspaceId: string) {
  const key = `${getServerId()}:${workspaceId}`;
  await page.getByTestId(`sidebar-workspace-row-${key}`).first().hover();
  await page.getByTestId(`sidebar-workspace-kebab-${key}`).first().click();
}

test("older environments show disabled built-in protection instead of a custom label", async ({
  page,
}) => {
  test.setTimeout(120_000);
  await page.routeWebSocket(daemonWsRoutePattern(), (browser) => {
    const server = browser.connectToServer();
    browser.onMessage((message) => server.send(message));
    server.onMessage((message) => {
      if (typeof message !== "string") {
        browser.send(message);
        return;
      }
      const envelope = JSON.parse(message) as {
        message?: {
          type?: string;
          payload?: { status?: string; features?: Record<string, unknown> };
        };
      };
      if (
        envelope.message?.type === "status" &&
        envelope.message.payload?.status === "server_info"
      ) {
        envelope.message.payload.features = {
          ...envelope.message.payload.features,
          workspaceLifecycle: false,
        };
      }
      browser.send(JSON.stringify(envelope));
    });
  });
  const agent = await seedMockAgentWorkspace({
    repoPrefix: "standing-old-environment-",
    title: "Protected legacy label",
  });
  try {
    await agent.client.setWorkspaceLabel({
      workspaceId: agent.workspaceId,
      label: { name: "Review", color: "red" },
      assigned: true,
    });
    await openAgentRoute(page, agent);
    await openMenu(page, agent.workspaceId);
    await page
      .getByTestId(`sidebar-workspace-menu-labels-${getServerId()}:${agent.workspaceId}`)
      .click();
    const protection = labelsItem(page, agent.workspaceId, "protected");
    await expect(protection).toHaveText("Protected");
    await expect(protection).toHaveAttribute("aria-disabled", "true");
    await expect(page.getByTestId("workspace-label-picker-row-Review")).toBeVisible();
    await expect(
      page
        .getByTestId(
          `sidebar-workspace-menu-content-${getServerId()}:${agent.workspaceId}-workspaceLabels`,
        )
        .getByText("Update this environment to use Protected."),
    ).toBeVisible();
  } finally {
    await agent.cleanup();
  }
});

test("workspace schedule creation, pause, resume and deletion update the Scheduled badge", async ({
  page,
}) => {
  test.setTimeout(180_000);
  const agent = await seedMockAgentWorkspace({
    repoPrefix: "schedule-membership-",
    title: "Scheduled review",
  });
  const client = await connectDaemonClient<DaemonClient>({ clientIdPrefix: "schedule-membership" });
  let scheduleId: string | undefined;
  try {
    await openAgentRoute(page, agent);
    await openMenu(page, agent.workspaceId);
    await page
      .getByTestId(`sidebar-workspace-menu-labels-${getServerId()}:${agent.workspaceId}`)
      .click();
    await expect(page.getByTestId(`workspace-standing-${agent.workspaceId}`)).toBeHidden();
    const catalog = await client.listWorkspaceLabels();
    await expect(page.getByText("Custom labels", { exact: true })).toHaveCount(
      catalog.labels.length > 0 ? 1 : 0,
    );
    await labelsItem(page, agent.workspaceId, "schedules").click();
    await expect(page.getByText("Thread schedules", { exact: true })).toBeVisible();
    await page.getByTestId("schedules-empty-new").click();
    await page.getByTestId("schedule-name-input").fill("Workspace review");
    await page.getByTestId("schedule-prompt-input").fill("Review pending changes");
    await expect(page.getByTestId("schedule-project-trigger")).toBeHidden();
    await page.getByTestId("schedule-cadence-preset-trigger").click();
    await page.getByTestId("schedule-cadence-preset-daily-9").click();
    await page.getByRole("button", { name: "Create schedule", exact: true }).click();
    await expect(page.getByTestId("schedule-form-sheet")).toBeHidden();
    const schedules = await client.scheduleList();
    const created = schedules.schedules.find((schedule) => schedule.name === "Workspace review");
    expect(created?.target).toEqual({ type: "agent", agentId: agent.agentId });
    if (!created) throw new Error("Expected created workspace schedule");
    scheduleId = created.id;
    await openAgentRoute(page, agent);
    const badge = page.getByTestId(`workspace-scheduled-${agent.workspaceId}`);
    await expect(badge).toHaveAccessibleName(/^Scheduled workspace/);
    await client.schedulePause({ id: scheduleId });
    await expect(badge).toHaveAccessibleName(/^Paused workspace/, { timeout: 25_000 });
    await client.scheduleResume({ id: scheduleId });
    await expect(badge).toHaveAccessibleName(/^Scheduled workspace/, { timeout: 25_000 });
    await client.setWorkspaceLifecycle({ workspaceId: agent.workspaceId, protected: true });
    await client.scheduleDelete({ id: scheduleId });
    scheduleId = undefined;
    await expect(badge).toBeHidden({ timeout: 25_000 });
    await client.setWorkspaceLifecycle({ workspaceId: agent.workspaceId, protected: false });
  } finally {
    if (scheduleId) await client.scheduleDelete({ id: scheduleId });
    await client.setWorkspaceLifecycle({ workspaceId: agent.workspaceId, protected: false });
    await client.close();
    await agent.cleanup();
  }
});

for (const state of ["protected", "scheduled", "paused"] as const) {
  test(`archive stays locked for ${state} until blockers are removed`, async ({ page }) => {
    test.setTimeout(180_000);
    page.setDefaultTimeout(15_000);
    const agent = await seedMockAgentWorkspace({
      repoPrefix: "archive-lock-",
      title: "Archive lock",
    });
    const client = await connectDaemonClient<DaemonClient>({ clientIdPrefix: "archive-lock" });
    const protectedWorkspace = state === "protected";
    const scheduled = state !== "protected";
    const reasons = {
      protected: "Unprotect to archive",
      active: "Remove schedules to archive",
      scheduled: "Remove schedules to archive",
      paused: "Remove schedules to archive",
    };
    const reason = reasons[state];
    let scheduleId: string | undefined;
    try {
      await client.setWorkspaceLifecycle({
        workspaceId: agent.workspaceId,
        protected: protectedWorkspace,
      });
      if (scheduled) {
        const created = await client.scheduleCreate({
          name: "Archive guard schedule",
          prompt: "Review",
          target: { type: "agent", agentId: agent.agentId },
          cadence: { type: "cron", expression: "0 0 1 1 *", timezone: "UTC" },
          runOnCreate: false,
        });
        if (!created.schedule) throw new Error(created.error ?? "Expected schedule");
        scheduleId = created.schedule.id;
        if (state === "paused") await client.schedulePause({ id: scheduleId });
      }
      await openAgentRoute(page, agent);
      const key = `${getServerId()}:${agent.workspaceId}`;
      const row = page.getByTestId(`sidebar-workspace-row-${key}`).first();
      await expect(row).toBeVisible();
      await openMenu(page, agent.workspaceId);
      const archive = page.getByTestId(`sidebar-workspace-menu-archive-${key}`);
      await expect(archive).toBeDisabled();
      await archive.locator("..").hover();
      await expect(page.getByText(reason, { exact: true })).toBeVisible();
      await closeMenus(page);
      await page.keyboard.press("Control+Shift+Backspace");
      await page.keyboard.press("Meta+Shift+Backspace");
      await expect(row).toBeVisible();
      expect((await client.archiveWorkspace(agent.workspaceId)).error).toContain(reason);
      // The context menu uses the same lock and tooltip as the overflow menu.
      await row.click({ button: "right" });
      await expect(archive).toBeDisabled();
      await closeMenus(page);
      if (protectedWorkspace) {
        await openMenu(page, agent.workspaceId);
        await page.getByTestId(`sidebar-workspace-menu-labels-${key}`).click();
        await labelsItem(page, agent.workspaceId, "protected").click();
        await expect(page.getByTestId(`workspace-shield-${agent.workspaceId}`)).toBeHidden();
        await closeMenus(page);
      }
      await openMenu(page, agent.workspaceId);
      if (scheduleId) {
        await expect(archive).toBeDisabled();
        await archive.locator("..").hover();
        await expect(page.getByText("Remove schedules to archive", { exact: true })).toBeVisible();
        const retained = await client.scheduleList();
        expect(retained.schedules.some((schedule) => schedule.id === scheduleId)).toBe(true);
        await client.scheduleDelete({ id: scheduleId });
        scheduleId = undefined;
        await closeMenus(page);
        await expect(page.getByTestId(`workspace-scheduled-${agent.workspaceId}`)).toBeHidden({
          timeout: 30_000,
        });
        await openMenu(page, agent.workspaceId);
      }
      await expect(archive).toBeEnabled({ timeout: 30_000 });
      // The workspace holds a thread, so Archive asks first.
      page.once("dialog", (dialog) => void dialog.accept());
      await archive.click();
      await expect(row).toBeHidden();
    } finally {
      if (scheduleId) await client.scheduleDelete({ id: scheduleId });
      const exists = (await client.fetchWorkspaces()).entries.some(
        (entry) => entry.id === agent.workspaceId,
      );
      if (exists)
        await client.setWorkspaceLifecycle({ workspaceId: agent.workspaceId, protected: false });
      await client.close();
      await agent.cleanup();
    }
  });
}

test.describe("compact archive lock", () => {
  test.use({ hasTouch: true, viewport: { width: 390, height: 844 } });
  test("shows why Archive is locked without hover", async ({ page }) => {
    test.setTimeout(180_000);
    page.setDefaultTimeout(15_000);
    const agent = await seedMockAgentWorkspace({
      repoPrefix: "archive-lock-touch-",
      title: "Protected touch",
    });
    const client = await connectDaemonClient<DaemonClient>({
      clientIdPrefix: "archive-lock-touch",
    });
    try {
      await client.setWorkspaceLifecycle({ workspaceId: agent.workspaceId, protected: true });
      await openAgentRoute(page, agent);
      // Touch rows have no overflow button since 2415534c8; the title menu has the same actions.
      await page.getByTestId("workspace-header-menu-trigger").filter({ visible: true }).tap();
      await expect(page.getByTestId("workspace-header-archive")).toBeDisabled();
      const hint = page.getByText("Unprotect to archive", { exact: true });
      await hint.scrollIntoViewIfNeeded();
      await expect(hint).toBeInViewport({ ratio: 1 });
    } finally {
      await client.setWorkspaceLifecycle({ workspaceId: agent.workspaceId, protected: false });
      await client.close();
      await agent.cleanup();
    }
  });
});

test("sidebar sub-agent badge counts active work and hides finished unarchived workers", async ({
  page,
}) => {
  test.setTimeout(90_000);
  const agent = await seedMockAgentWorkspace({
    repoPrefix: "active-workers-",
    title: "Active worker counts",
  });
  const client = await connectDaemonClient<DaemonClient>({ clientIdPrefix: "active-worker-count" });
  try {
    const child = await client.createAgent({
      provider: "mock",
      labels: { [PARENT_AGENT_ID_LABEL]: agent.agentId },
      workspaceId: agent.workspaceId,
      cwd: agent.cwd,
      title: "Working child",
      model: "ten-second-stream",
      modeId: "load-test",
    });
    await client.createAgent({
      provider: "mock",
      labels: { [PARENT_AGENT_ID_LABEL]: agent.agentId },
      workspaceId: agent.workspaceId,
      cwd: agent.cwd,
      title: "Idle child",
      model: "e2e-fast-stream",
      modeId: "load-test",
    });
    await openAgentRoute(page, agent);
    const badge = page.getByTestId(
      `workspace-subagent-count-${getServerId()}-${agent.workspaceId}`,
    );
    await expect(badge).not.toBeAttached();
    await client.sendAgentMessage(child.id, "Work on the sidebar check.");
    await expect(badge).toHaveText("A1");
    await expect(badge.getByLabel("1 active subagent")).toHaveText("A1");
    await expect(badge).not.toBeAttached({ timeout: 30_000 });
    await page.reload();
    await expect(badge).not.toBeAttached();
  } finally {
    await client.close();
    await agent.cleanup();
  }
});
