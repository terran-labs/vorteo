import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { expect, test } from "../support/fixtures";
import { seedMockAgentWorkspace } from "../support/helpers/mock-agent";
import { connectDaemonClient } from "../support/helpers/daemon-client-loader";

const SCREENSHOT_DIR = process.env.GLOBAL_TASKS_SCREENSHOT_DIR;

test("direct /tasks load keeps sidebar, shows seeded tasks, navigates to thread and back, and stays overflow-free at 390px", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1400, height: 900 });
  await page.emulateMedia({ reducedMotion: "reduce" });

  const agent = await seedMockAgentWorkspace({
    repoPrefix: "global-tasks-e2e-",
    title: "Factory Coordinator",
  });
  const client = await connectDaemonClient<DaemonClient>({ clientIdPrefix: "global-tasks-e2e" });

  try {
    await client.mutateAgentChecklist(agent.agentId, {
      operation: "create",
      id: "task-ready",
      text: "Verify vehicle preview build",
      category: "Local Previews",
      metadata: {
        previewUrl: "https://preview.example.ts.net/vehicle-lab",
        pr: "https://github.com/terran-labs/vorteo/pull/1288",
      },
    });
    await client.mutateAgentChecklist(agent.agentId, {
      operation: "update",
      id: "task-ready",
      status: "completed",
    });

    await client.mutateAgentChecklist(agent.agentId, {
      operation: "create",
      id: "task-active",
      text: "Implement Global Tasks monitor",
      category: "Platform & Vorteo",
      activeForm: "Wiring /tasks directory hydration",
      checks: [
        { text: "Sidebar stays visible", done: true },
        { text: "No overflow at 390px", done: false },
      ],
    });
    await client.mutateAgentChecklist(agent.agentId, {
      operation: "update",
      id: "task-active",
      status: "in_progress",
    });

    await client.mutateAgentChecklist(agent.agentId, {
      operation: "create",
      id: "task-blocked",
      text: "Ship production install",
      category: "Releases & Trains",
      blockedBy: ["task-active"],
      wakeCondition: {
        kind: "deadline",
        at: new Date(Date.now() + 45 * 60_000).toISOString(),
      },
    });
    await client.mutateAgentChecklist(agent.agentId, {
      operation: "update",
      id: "task-blocked",
      status: "blocked",
    });

    // 1. Direct cold load of /tasks keeps sidebar chrome and hydrates seeded tasks via directory demand.
    await page.goto("/tasks");
    await expect(page.getByTestId("global-tasks-screen")).toBeVisible();
    await expect(page.getByTestId("sidebar-tasks")).toBeVisible();
    await expect(
      page
        .getByTestId("global-tasks-ready-section")
        .getByText("Verify vehicle preview build", { exact: true }),
    ).toBeVisible({ timeout: 15_000 });
    await expect(
      page
        .getByTestId("global-tasks-active-section")
        .getByText("Wiring /tasks directory hydration", { exact: true }),
    ).toBeVisible();

    if (SCREENSHOT_DIR) {
      await page.screenshot({ path: `${SCREENSHOT_DIR}/tasks-bridge-desktop.png` });
    }

    // Switch to Wallboard and Gantt views on desktop.
    await page.getByTestId("global-tasks-mode-wallboard").click();
    await expect(page.getByTestId("global-tasks-wallboard")).toBeVisible();
    if (SCREENSHOT_DIR) {
      await page.screenshot({ path: `${SCREENSHOT_DIR}/tasks-wallboard-desktop.png` });
    }

    await page.getByTestId("global-tasks-mode-gantt").click();
    await expect(page.getByTestId("global-tasks-gantt")).toBeVisible();
    if (SCREENSHOT_DIR) {
      await page.screenshot({ path: `${SCREENSHOT_DIR}/tasks-gantt-desktop.png` });
    }

    // Back to Bridge, navigate to the thread by clicking the seeded task, verify Tasks card.
    await page.getByTestId("global-tasks-mode-bridge").click();
    await page
      .getByTestId("global-tasks-active-section")
      .getByText("Wiring /tasks directory hydration", { exact: true })
      .click();
    await expect(page.getByTestId("agent-task-progress-card")).toBeVisible({ timeout: 15_000 });
    await expect(page.getByTestId("checklist-row-task-active")).toBeVisible();
    if (SCREENSHOT_DIR) {
      await page.screenshot({ path: `${SCREENSHOT_DIR}/thread-tasks-card-desktop.png` });
    }

    // Verify Tasks card at 390px phone width has no horizontal overflow.
    await page.setViewportSize({ width: 390, height: 844 });
    await expect(page.getByTestId("checklist-row-task-active")).toBeVisible();
    const threadOverflow = await page.evaluate(
      () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
    );
    expect(threadOverflow).toBeLessThanOrEqual(1);
    if (SCREENSHOT_DIR) {
      await page.screenshot({ path: `${SCREENSHOT_DIR}/thread-tasks-card-390px.png` });
    }

    // Return to /tasks directly at 390px phone width and verify zero horizontal overflow across all 3 views.
    await page.goto("/tasks");
    await expect(page.getByTestId("global-tasks-screen")).toBeVisible();
    await expect(
      page
        .getByTestId("global-tasks-ready-section")
        .getByText("Verify vehicle preview build", { exact: true }),
    ).toBeVisible({ timeout: 15_000 });

    const bridgeOverflow = await page.evaluate(
      () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
    );
    expect(bridgeOverflow).toBeLessThanOrEqual(1);
    // Rows stay as tall as their content instead of stretching into mostly empty cards.
    const rowBox = await page
      .getByTestId("global-tasks-ready-section")
      .getByTestId(/^global-task-row-/)
      .first()
      .boundingBox();
    expect(rowBox?.height).toBeLessThan(180);
    if (SCREENSHOT_DIR) {
      await page.screenshot({ path: `${SCREENSHOT_DIR}/tasks-bridge-390px.png` });
    }

    await page.getByTestId("global-tasks-mode-wallboard").click();
    await expect(page.getByTestId("global-tasks-wallboard")).toBeVisible();
    const wallboardOverflow = await page.evaluate(
      () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
    );
    expect(wallboardOverflow).toBeLessThanOrEqual(1);
    if (SCREENSHOT_DIR) {
      await page.screenshot({ path: `${SCREENSHOT_DIR}/tasks-wallboard-390px.png` });
    }

    await page.getByTestId("global-tasks-mode-gantt").click();
    await expect(page.getByTestId("global-tasks-gantt")).toBeVisible();
    const ganttOverflow = await page.evaluate(
      () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
    );
    expect(ganttOverflow).toBeLessThanOrEqual(1);
    if (SCREENSHOT_DIR) {
      await page.screenshot({ path: `${SCREENSHOT_DIR}/tasks-gantt-390px.png` });
    }
  } finally {
    await client.close();
    await agent.cleanup();
  }
});
