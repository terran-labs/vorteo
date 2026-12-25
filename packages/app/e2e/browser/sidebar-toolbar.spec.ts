import { expect, test } from "../support/fixtures";
import { seedWorkspace } from "../support/helpers/seed-client";
import { DESKTOP_SETTINGS_URL, gotoAppShell } from "../support/helpers/app";

test("Vorton toolbar keeps navigation and sidebar actions above the projects", async ({ page }) => {
  const seeded = await seedWorkspace({ repoPrefix: "toolbar-layout-" });
  try {
    await page.goto("/open-project");

    const toolbar = page.getByTestId("sidebar-toolbar");
    const more = toolbar.getByTestId("sidebar-footer-overflow");
    await expect(more).toBeVisible();
    const navigationButtons = toolbar.getByTestId(
      /^sidebar-(search|sessions|schedules|settings|footer-overflow)$/,
    );
    await expect(navigationButtons).toHaveCount(5);
    await expect(navigationButtons).toHaveText(["", "", "", "", ""]);
    const names = await navigationButtons.evaluateAll((buttons) =>
      buttons.map((button) => button.getAttribute("aria-label")),
    );
    // Full width: navigation first, then search and settings after the gap (ToolbarOrder, bcd8dda7a).
    expect(names).toEqual(["History", "Schedules", "Search", "Settings", "More sidebar actions"]);
    await toolbar.getByTestId("sidebar-search").click();
    await expect(page.getByTestId("command-center-panel")).toBeVisible();
    await page.keyboard.press("Escape");
    await toolbar.getByTestId("sidebar-settings").click();
    await expect(page).toHaveURL(DESKTOP_SETTINGS_URL);
    await page.getByTestId("settings-back-to-workspace").click();

    await expect(page.getByText("Threads", { exact: true })).toHaveCount(0);
    await toolbar.getByTestId("sidebar-sessions").click();
    await expect(page).toHaveURL(/\/sessions$/);
    await toolbar.getByTestId("sidebar-schedules").click();
    await expect(page).toHaveURL(/\/schedules$/);

    await more.click();
    await expect(page.getByTestId("sidebar-settings")).toBeVisible();
    await expect(page.getByTestId("sidebar-global-new-workspace")).toBeVisible();
    // View preferences are a group in this menu; choosing one keeps the menu open.
    await expect(page.getByTestId("sidebar-help-action")).toHaveCount(0);
    await page.getByTestId("sidebar-display-title-source").click();
    await expect(page.getByTestId("sidebar-workspace-title-source-branch")).toBeVisible();
    await page.getByTestId("sidebar-workspace-title-source-title").click();
    await expect(page.getByTestId("sidebar-workspace-title-source-branch")).toBeVisible();
    await page.keyboard.press("Escape");

    await more.click();
    await page.getByTestId("sidebar-global-new-workspace").click();
    await expect(page).toHaveURL(/\/new(?:\?|$)/);
    await expect(page.getByTestId("sidebar-footer-overflow")).toBeVisible();
    await expect(page.getByText("Threads", { exact: true })).toHaveCount(0);
    await expect(page.getByTestId("sidebar-settings")).toBeVisible();
  } finally {
    await seeded.cleanup();
  }
});

test("compact toolbar keeps every navigation icon and the menu reachable", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.addInitScript(() => {
    const key = "@paseo:create-agent-preferences";
    localStorage.setItem(
      key,
      JSON.stringify({ ...JSON.parse(localStorage.getItem(key) ?? "{}"), vortonMode: true }),
    );
  });
  await gotoAppShell(page);
  await page.getByRole("button", { name: "Open menu", exact: true }).click();
  const toolbar = page.getByTestId("sidebar-toolbar");
  await expect(toolbar.getByTestId("sidebar-sessions")).toBeInViewport();
  await expect(toolbar.getByTestId("sidebar-schedules")).toBeInViewport();
  await expect(toolbar.getByTestId("sidebar-search")).toBeInViewport();
  await expect(toolbar.getByTestId("sidebar-settings")).toBeInViewport();
  await toolbar.getByTestId("sidebar-footer-overflow").click();
  await expect(page.getByTestId("sidebar-display-title-source")).toBeVisible();
  await page.getByTestId("sidebar-display-title-source").click();
  await page.getByTestId("sidebar-workspace-title-source-title").click();
  await page.keyboard.press("Escape");
  await toolbar.getByTestId("sidebar-sessions").click();
  await expect(page).toHaveURL(/\/sessions$/);
  await expect(toolbar).not.toBeVisible();
});

test.describe("macOS Search shortcuts", () => {
  test.use({
    userAgent:
      "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/145.0.0.0 Safari/537.36",
  });

  test("Search tooltip follows the configured command palette shortcut", async ({ page }) => {
    await page.addInitScript(() => {
      const preferencesKey = "@paseo:create-agent-preferences";
      localStorage.setItem(
        preferencesKey,
        JSON.stringify({
          ...JSON.parse(localStorage.getItem(preferencesKey) ?? "{}"),
          vortonMode: true,
        }),
      );
      localStorage.setItem(
        "@paseo:keyboard-shortcut-overrides",
        JSON.stringify({
          "command-center-toggle-cmd-k-mac": "Alt+J",
          "command-center-toggle-ctrl-k-non-mac": "Alt+J",
        }),
      );
    });
    await gotoAppShell(page);
    await expect(page.getByTestId("sidebar-search")).toBeVisible();
    await page.getByTestId("sidebar-search").hover();
    const tooltip = page.getByTestId("sidebar-search-tooltip");
    await expect(tooltip).toBeVisible();
    await expect(tooltip).toContainText("Search");
    await expect(tooltip).toContainText("J");
    await expect(tooltip).toContainText("\u2423");
    await page.keyboard.press("Alt+Space");
    await expect(page.getByTestId("command-center-panel")).toBeVisible();
    await page.keyboard.press("Escape");
    await page.keyboard.press("Alt+j");
    await expect(page.getByTestId("command-center-panel")).toBeVisible();
  });
});
