import {
  closeSettingsDialog,
  settingsEnvironmentDetails,
  revealSettingsLocation,
} from "../support/helpers/settings";
import type { Page } from "@playwright/test";
import { test, expect } from "../support/fixtures";
import {
  buildHostWorkspaceRoute,
  buildOpenProjectRoute,
  buildSettingsRoute,
  buildSettingsSectionRoute,
} from "@/utils/host-routes";
import { DESKTOP_SETTINGS_URL, gotoAppShell, openSettings } from "../support/helpers/app";
import { getE2EDaemonPort } from "../support/helpers/daemon-port";
import {
  closeCompactSettings,
  scrollSettingsSidebarToEnd,
  revealSettingsSidebarSection,
  expectSettingsSidebarScrollSettled,
  scrollSettingsSidebarUp,
  expectSettingsSidebarStillScrolled,
  changeSettingsInterfaceFontSize,
  selectSettingsHostSectionsRapidly,
  expectSettingsSidebarScrollOffset,
  scrollSettingsDetailDown,
  expectSettingsDetailScrollOffset,
  openSettingsSection,
  expectSettingsHeader,
  openAddHostFlow,
  selectHostConnectionType,
  toggleHostAdvanced,
  openCompactSettings,
  expectCompactSettingsList,
  expectSettingsSidebarVisible,
  expectSettingsSidebarHidden,
  expectSettingsSidebarSections,
  goBackInSettings,
  expectSettingsBackButton,
  clickSettingsBackToWorkspace,
  verifyLegacyHostSettingsRedirect,
  openCompactSettingsHost,
  expectAddHostMethodOptions,
  fillDirectHostUri,
  expectDirectHostFormValues,
  expectDirectHostSslEnabled,
  expectDirectHostSslDisabled,
  fillDirectHostAddress,
  toggleDirectHostSsl,
  expectDirectHostUriValue,
  expectDirectHostUriHidden,
  expectDiagnosticsContent,
  expectAboutContent,
  expectAppearanceContent,
  seedSavedSettingsHosts,
  openSettingsHostSection,
  removeCurrentHostFromSettings,
} from "../support/helpers/settings";
import { getServerId } from "../support/helpers/server-id";
import { expectAppRoute } from "../support/helpers/route-assertions";
import { clickNewChat, gotoWorkspace } from "../support/helpers/launcher";
import { openAgentRoute, seedMockAgentWorkspace } from "../support/helpers/mock-agent";

for (const width of [1280, 390]) {
  test(`Help stays reachable in Settings at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 });
    await gotoAppShell(page);
    await openSettings(page);
    await revealSettingsLocation(page, "general.about");
    const help = page.getByTestId("settings-help");
    await expect(help).toBeVisible();
    await expect(help.getByTestId("settings-help-discord")).toHaveAccessibleName(/Discord/);
    await expect(help.getByTestId("settings-help-github")).toHaveAccessibleName(
      /Create GitHub issue/,
    );
    await help.getByTestId("settings-help-diagnostics").click();
    await expect(page.getByTestId("app-diagnostic-sheet")).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(page.getByTestId("app-diagnostic-sheet")).not.toBeVisible();
    await expect(help).toBeVisible();
  });
}

async function openWorkspace(
  page: import("@playwright/test").Page,
  workspace: { workspaceId: string },
) {
  await page.goto(buildHostWorkspaceRoute(getServerId(), workspace.workspaceId));
  await expect(page.getByTestId("menu-button")).toBeVisible();
}

// Short enough that the sidebar's eleven sections overflow by more than 60px. A click scrolls a hidden
// section into view, so these tests open sections that show at the current end of the list.
// Wide enough that Profiles, where Settings opens, keeps the section list beside it.
const SHORT_SETTINGS_VIEWPORT = { width: 1200, height: 500 };

/** Opens Settings from the sidebar's menu while a sheet still covers it. */
async function dispatchSidebarSettings(page: Page): Promise<void> {
  const menu = page.getByTestId("sidebar-footer-overflow").filter({ visible: true }).first();
  const settings = page.getByTestId("sidebar-settings").first();
  // The sidebar is still sliding in, and a menu opened from a moving button closes again.
  await expect(async () => {
    if ((await settings.count()) === 0) await menu.dispatchEvent("click");
    await expect(settings).toBeVisible({ timeout: 2_000 });
  }).toPass();
  await settings.dispatchEvent("click");
}

test.describe("Settings sidebar scroll position", () => {
  test.use({ viewport: SHORT_SETTINGS_VIEWPORT });

  test("clamps after resizing and starts a fresh visit at the top", async ({ page }) => {
    await gotoAppShell(page);
    await openSettings(page);
    await scrollSettingsSidebarToEnd(page);
    await page.setViewportSize({ width: 1200, height: 1100 });
    await expectSettingsSidebarScrollOffset(page, 0);
    await page.setViewportSize(SHORT_SETTINGS_VIEWPORT);
    await openSettingsHostSection(page, getServerId(), "providers");
    await expectSettingsSidebarScrollOffset(page, 0);
    await scrollSettingsSidebarToEnd(page);
    await clickSettingsBackToWorkspace(page);
    await openSettings(page);
    await expectSettingsSidebarScrollOffset(page, 0);
  });

  test("keeps the sidebar position through interface font changes", async ({ page }) => {
    await gotoAppShell(page);
    await openSettings(page);
    await openSettingsSection(page, "appearance");
    const offset = await scrollSettingsSidebarToEnd(page);
    await changeSettingsInterfaceFontSize(page, 20);
    // The rows take their new height first; a click in that instant scrolls to the old position.
    await expectSettingsSidebarScrollSettled(page, offset);
    // Larger rows can leave the section partly hidden, and a click then reveals it. The list
    // must not jump back to the top.
    await openSettingsHostSection(page, getServerId(), "connections");
    await expectSettingsSidebarStillScrolled(page);
  });

  test("scrolls the sidebar and detail pane independently", async ({ page }) => {
    await gotoAppShell(page);
    await openSettings(page);
    const sidebarOffset = await scrollSettingsSidebarToEnd(page);
    // Each section is its own page now, so scroll one that is longer than the window.
    await openSettingsSection(page, "appearance");
    await expect(page.getByTestId("settings-page-section-appearance")).toBeVisible();
    const detailOffset = await scrollSettingsDetailDown(page);
    await expectSettingsSidebarScrollOffset(page, sidebarOffset);

    await scrollSettingsSidebarUp(page, 60);
    await expectSettingsSidebarScrollOffset(page, sidebarOffset - 60);
    await expectSettingsDetailScrollOffset(page, detailOffset);
  });

  test("keeps the sidebar position after rapid consecutive selections", async ({ page }) => {
    await gotoAppShell(page);
    await openSettings(page);

    const scrollTop = await scrollSettingsSidebarToEnd(page);

    await selectSettingsHostSectionsRapidly(page);
    await expectSettingsSidebarScrollOffset(page, scrollTop);

    await expectSettingsSidebarScrollSettled(page, scrollTop);
  });

  test("keeps the sidebar position when switching between app and host sections", async ({
    page,
  }) => {
    await gotoAppShell(page);
    await openSettings(page);

    const hostScrollTop = await scrollSettingsSidebarToEnd(page);
    await expect(page.getByTestId("settings-section-system")).toBeInViewport();

    for (let round = 0; round < 3; round += 1) {
      await openSettingsHostSection(page, getServerId(), "connections");
      await expect(page.getByTestId("settings-page-section-connection")).toBeVisible();
      await expectSettingsSidebarScrollOffset(page, hostScrollTop);
      await openSettingsSection(page, "appearance");
      await expect(page.getByTestId("settings-page-section-appearance")).toBeVisible();
      await expectSettingsSidebarScrollOffset(page, hostScrollTop);
    }

    const sidebar = page.getByTestId("settings-sidebar");
    const appScrollTop = await revealSettingsSidebarSection(page, "diagnostics");
    await expect(
      sidebar.getByRole("button", { name: "Host & Updates", exact: true }),
    ).toBeInViewport();

    await openSettingsSection(page, "about");
    await expectAboutContent(page);
    await expectSettingsSidebarScrollOffset(page, appScrollTop);

    await openSettingsSection(page, "diagnostics");
    await expectDiagnosticsContent(page);
    await expectSettingsSidebarScrollOffset(page, appScrollTop);
  });
});

test.describe("Settings sidebar navigation", () => {
  test("opening Settings closes the composer model selector until it is opened again", async ({
    page,
    withWorkspace,
  }, testInfo) => {
    const workspace = await withWorkspace({ prefix: "settings-model-selector-" });
    await gotoWorkspace(page, workspace.workspaceId);
    await clickNewChat(page);

    const selector = page.getByTestId("combined-model-selector").filter({ visible: true });
    const popover = page.getByTestId("combobox-desktop-container");
    await selector.click();
    await expect(popover).toBeVisible();

    const modifier = process.platform === "darwin" ? "Meta" : "Control";
    await page.keyboard.press(`${modifier}+,`);
    await expect(page).toHaveURL(DESKTOP_SETTINGS_URL);
    await page.screenshot({ path: testInfo.outputPath("settings-after-model-selector.png") });
    await expect(popover).toHaveCount(0);

    await clickSettingsBackToWorkspace(page);
    await expect(selector).toBeVisible();
    await expect(popover).toHaveCount(0);

    await selector.click();
    await expect(popover).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(popover).toHaveCount(0);
  });

  test("opening Settings closes an existing chat's model selector until it is opened again", async ({
    page,
  }, testInfo) => {
    const workspace = await seedMockAgentWorkspace({
      repoPrefix: "settings-existing-model-",
      title: "Settings model selector",
    });
    try {
      await openAgentRoute(page, {
        workspaceId: workspace.workspaceId,
        agentId: workspace.agentId,
      });

      const selector = page.getByTestId("combined-model-selector").filter({ visible: true });
      const popover = page.getByTestId("combobox-desktop-container");
      await selector.click();
      await expect(popover).toBeVisible();

      const modifier = process.platform === "darwin" ? "Meta" : "Control";
      await page.keyboard.press(`${modifier}+,`);
      await expect(page).toHaveURL(DESKTOP_SETTINGS_URL);
      await page.screenshot({
        path: testInfo.outputPath("settings-after-existing-model-selector.png"),
      });
      await expect(popover).toHaveCount(0);

      await clickSettingsBackToWorkspace(page);
      await expect(selector).toBeVisible();
      await expect(popover).toHaveCount(0);

      await selector.click();
      await expect(popover).toBeVisible();
      await page.keyboard.press("Escape");
      await expect(popover).toHaveCount(0);
    } finally {
      await workspace.cleanup();
    }
  });

  test("clicking a sidebar section updates the URL and renders the section", async ({ page }) => {
    await gotoAppShell(page);
    await openSettings(page);

    const sidebar = page.getByTestId("settings-sidebar");
    const sections = sidebar.locator('[data-testid^="settings-section-"]');
    const ids = await sections.evaluateAll((nodes) => {
      const sectionIds: Array<string | null> = [];
      for (const node of nodes) sectionIds.push(node.getAttribute("data-testid"));
      return sectionIds;
    });
    expect(ids).toEqual([
      "settings-section-profiles",
      "settings-section-accounts",
      "settings-section-voice",
      "settings-section-nodes",
      "settings-section-projects",
      "settings-section-tools",
      "settings-section-appearance",
      "settings-section-chat",
      "settings-section-connection",
      "settings-section-about",
      "settings-section-system",
    ]);
    await expect(sidebar.getByTestId("settings-section-pair-device")).toHaveCount(0);
    // Sections of one group sit close together.
    const profilesBox = await sidebar.getByTestId("settings-section-profiles").boundingBox();
    const accountsBox = await sidebar.getByTestId("settings-section-accounts").boundingBox();
    expect(accountsBox!.y - profilesBox!.y - profilesBox!.height).toBeLessThanOrEqual(8);
    await openSettingsSection(page, "editor");
    await expect(page.getByText(/Press i to enter Insert mode/)).toBeVisible();
    await expect(page.getByTestId("settings-pane-chat.sending")).toHaveCount(1);

    await revealSettingsLocation(page, "general.hosts");
    await expectSettingsHeader(page, "Connected hosts");

    await openSettingsSection(page, "diagnostics");
    await expectDiagnosticsContent(page);
    await openSettingsSection(page, "system");
    await expect(page.getByTestId("settings-pane-system.health")).toHaveCount(1);

    // General is gone; its old address opens Profiles.
    await openSettingsSection(page, "general");
    await expectSettingsHeader(page, "Profiles");
    await openSettingsSection(page, "about");
    await expectAboutContent(page);

    await openSettingsSection(page, "appearance");
    // The Appearance pane opens on its Theme group and carries no "Appearance" heading of its own.
    await expect(
      page.getByTestId("settings-pane-appearance.appearance").filter({ visible: true }).first(),
    ).toBeInViewport();
    await expectAppearanceContent(page);

    const back = page.getByTestId("settings-back-to-workspace");
    await page.mouse.move(0, 0);
    await expect(back).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
    await expect(back).toHaveCSS("border-top-color", "rgba(0, 0, 0, 0)");
    await back.hover();
    await expect(back).not.toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
    await page.screenshot({
      path: test.info().outputPath("settings-back-hover.png"),
    });
    await clickSettingsBackToWorkspace(page);
    await expect(page).not.toHaveURL(/\/settings(\/|$)/);
  });

  test("/h/[serverId]/settings redirects to the host connections section", async ({ page }) => {
    await gotoAppShell(page);
    await verifyLegacyHostSettingsRedirect(page);
  });

  test("direct connection advanced URI round-trips SSL and password into the form", async ({
    page,
  }) => {
    await gotoAppShell(page);
    await openSettings(page);
    await openAddHostFlow(page);
    await expectAddHostMethodOptions(page);
    await selectHostConnectionType(page, "direct");

    await fillDirectHostAddress(page, "example.paseo.test", "7443");
    await expectDirectHostSslDisabled(page);
    await toggleDirectHostSsl(page);
    await expectDirectHostSslEnabled(page);
    await toggleHostAdvanced(page);
    await expectDirectHostUriValue(page, "tcp://example.paseo.test:7443?ssl=true");
    await toggleHostAdvanced(page);
    await toggleDirectHostSsl(page);
    await expectDirectHostSslDisabled(page);

    await toggleHostAdvanced(page);
    await fillDirectHostUri(page, "tcp://example.paseo.test:7443?ssl=true&password=shared-secret");
    await toggleHostAdvanced(page);

    await expectDirectHostFormValues(page, {
      host: "example.paseo.test",
      port: "7443",
      password: "shared-secret",
    });
    await expectDirectHostSslEnabled(page);
    await expectDirectHostUriHidden(page);

    await toggleHostAdvanced(page);
    await expectDirectHostUriValue(
      page,
      "tcp://example.paseo.test:7443?ssl=true&password=shared-secret",
    );
    await toggleHostAdvanced(page);
    await expectDirectHostUriHidden(page);
  });

  test("Escape lets settings dropdowns and modals close before leaving settings", async ({
    page,
  }) => {
    await gotoAppShell(page);
    await openSettings(page);

    await test.step("a dropdown owns Escape", async () => {
      await openSettingsSection(page, "appearance");
      await page.getByLabel(/Highlight theme:/).click();
      await expect(page.getByRole("menuitem", { name: "GitHub", exact: true })).toBeVisible();

      await page.keyboard.press("Escape");

      await expect(page.getByRole("menuitem", { name: "GitHub", exact: true })).toHaveCount(0);
      await expect(page).toHaveURL(/\/settings(\/|$)/);
    });

    await test.step("a modal owns Escape", async () => {
      await openAddHostFlow(page);
      await expect(page.getByRole("dialog").filter({ hasText: "Add connection" })).toBeVisible();

      await page.keyboard.press("Escape");

      await expect(page.getByRole("dialog").filter({ hasText: "Add connection" })).toHaveCount(0);
      await expect(page).toHaveURL(/\/settings(\/|$)/);
    });

    await page.keyboard.press("Escape");
    await expect(page).not.toHaveURL(/\/settings(\/|$)/);
  });
});

test.describe("Settings — compact master-detail", () => {
  test.use({ viewport: { width: 390, height: 844 } });

  test("the compact tab switcher reopens after Settings hides its workspace", async ({ page }) => {
    const workspace = await seedMockAgentWorkspace({
      repoPrefix: "settings-tab-switcher-",
      title: "Compact tab switcher",
    });
    try {
      await openAgentRoute(page, {
        workspaceId: workspace.workspaceId,
        agentId: workspace.agentId,
      });

      const switcher = page.getByTestId("workspace-tab-switcher-trigger").filter({ visible: true });
      const newAgent = page.getByTestId("workspace-tab-switcher-new-agent");
      await switcher.click();
      await expect(newAgent).toBeInViewport();

      // Navigate without dismissing the sheet through its backdrop first.
      await page
        .getByTestId("menu-button")
        .filter({ visible: true })
        .first()
        .dispatchEvent("click");
      await dispatchSidebarSettings(page);
      await expectAppRoute(page, buildSettingsRoute());
      await expect(newAgent).toHaveCount(0);

      await closeCompactSettings(page);
      await expect(switcher).toBeVisible();
      await expect(newAgent).toHaveCount(0);
      await switcher.click();
      await expect(newAgent).toBeInViewport();
    } finally {
      await workspace.cleanup();
    }
  });

  test("opens compact app and host details and returns through the settings list", async ({
    page,
  }) => {
    await gotoAppShell(page);
    await openCompactSettings(page, buildOpenProjectRoute());

    await expectSettingsSidebarSections(page, ["general", "diagnostics"]);
    await expectCompactSettingsList(page);

    await test.step("open app details and return to the list", async () => {
      // Diagnostics lives in About & Help since d5c427131.
      await openSettingsSection(page, "diagnostics");
      await expectAppRoute(page, buildSettingsSectionRoute("about"));
      await expectDiagnosticsContent(page);
      await expectSettingsSidebarHidden(page);
      await expectSettingsBackButton(page);
      await goBackInSettings(page);
      await expectCompactSettingsList(page);
    });

    await test.step("open host details and return through the list", async () => {
      await openCompactSettingsHost(page);
      await expectSettingsBackButton(page);
      await expectSettingsSidebarHidden(page);
      await goBackInSettings(page);
      await expectAppRoute(page, buildSettingsRoute());
      await expectSettingsSidebarVisible(page);
      await expectSettingsBackButton(page);
      await goBackInSettings(page);
      await expect(page).not.toHaveURL(/\/settings(\/|$)/);
    });
  });

  test("environment settings returns through the settings list to the original workspace", async ({
    page,
    withWorkspace,
  }) => {
    const workspace = await withWorkspace({
      prefix: "host-picker-settings-back-",
    });
    const workspaceRoute = buildHostWorkspaceRoute(getServerId(), workspace.workspaceId);

    await openWorkspace(page, workspace);
    await openCompactSettings(page, workspaceRoute);
    await openSettingsHostSection(page, getServerId(), "host");
    // Nodes lists the environments, and each one edits in its own dialog.
    await expectAppRoute(page, buildSettingsSectionRoute("nodes"));
    await expect(settingsEnvironmentDetails(page, getServerId())).toBeVisible();

    await closeSettingsDialog(page);
    await goBackInSettings(page);
    await expectCompactSettingsList(page);

    await goBackInSettings(page);
    await expectAppRoute(page, workspaceRoute);
  });

  test("one Connections section displays both environments without a host picker", async ({
    page,
  }) => {
    const primaryServerId = getServerId();
    const secondaryServerId = "srv_e2e_settings_secondary";
    const secondaryHostLabel = "Stable horse";
    const endpoint = `127.0.0.1:${getE2EDaemonPort()}`;

    await seedSavedSettingsHosts(page, [
      { serverId: primaryServerId, label: "First horse", endpoint },
      { serverId: secondaryServerId, label: secondaryHostLabel, endpoint },
    ]);
    await gotoAppShell(page);
    await openCompactSettings(page, buildOpenProjectRoute());

    await expect(page.getByTestId("settings-host-picker")).toHaveCount(0);

    await expectAppRoute(page, buildSettingsRoute());
    await expectSettingsSidebarVisible(page);

    await openSettingsHostSection(page, secondaryServerId, "connections");
    const connections = page.getByTestId("settings-pane-environments.connections");
    await expect(connections.getByTestId(`settings-environment-${primaryServerId}`)).toContainText(
      "First horse",
    );
    await expect(
      connections.getByTestId(`settings-environment-${secondaryServerId}`),
    ).toContainText(secondaryHostLabel);
  });

  test("removing the last active host returns to welcome after settings closes", async ({
    page,
    withWorkspace,
  }) => {
    const workspace = await withWorkspace({ prefix: "remove-host-compact-" });

    await openWorkspace(page, workspace);
    await openCompactSettings(page, buildHostWorkspaceRoute(getServerId(), workspace.workspaceId));
    await openSettingsHostSection(page, getServerId(), "host");
    await removeCurrentHostFromSettings(page);
    await closeCompactSettings(page);

    await expect(page).toHaveURL(/\/welcome$/);
    await expect(page.getByTestId("welcome-direct-connection")).toBeVisible();
  });
});

async function measureDockedNavigation(page: import("@playwright/test").Page, width: number) {
  await page.setViewportSize({ width, height: 951 });
  const history = page.getByRole("button", { name: /^History/ }).filter({ visible: true });
  const settings = page
    .getByRole("button", { name: "Settings", exact: true })
    .filter({ visible: true });
  await expect(history).toBeVisible();
  await expect(settings).toBeVisible();
  return {
    width,
    history: await history.evaluate((el) => el.getBoundingClientRect().height),
    settings: await settings.evaluate((el) => el.getBoundingClientRect().height),
  };
}

async function measureSettingsSplit(page: import("@playwright/test").Page, width: number) {
  await page.setViewportSize({ width, height: 951 });
  const sidebar = page.getByTestId("settings-sidebar");
  const detail = page.getByTestId("settings-detail-pane");
  await expect(sidebar).toBeVisible();
  await expect(detail).toBeVisible();
  return {
    width,
    sidebar: await sidebar.evaluate((el) => el.getBoundingClientRect().width),
    detail: await detail.evaluate((el) => el.getBoundingClientRect().width),
  };
}

async function expectConsistentDockedNavigation(page: import("@playwright/test").Page) {
  const wide = await measureDockedNavigation(page, 951);
  for (const width of [600, 669, 719, 720]) {
    const narrow = await measureDockedNavigation(page, width);
    expect
      .soft(narrow.history, `History keeps its wide-layout density at ${width}`)
      .toBeCloseTo(wide.history, 0);
    expect
      .soft(narrow.settings, `Settings keeps its wide-layout density at ${width}`)
      .toBeCloseTo(wide.settings, 0);
  }
}

async function expectSettingsDetailKeepsReadingWidth(page: import("@playwright/test").Page) {
  const reference = await measureSettingsSplit(page, 720);
  for (const width of [600, 669, 719]) {
    const narrow = await measureSettingsSplit(page, width);
    expect
      .soft(narrow.detail, `Settings preserves its detail budget at ${width}`)
      .toBeGreaterThanOrEqual(reference.detail);
    expect
      .soft(narrow.sidebar, `Settings navigation yields width at ${width}`)
      .toBeLessThan(reference.sidebar);
  }
  const wide = await measureSettingsSplit(page, 951);
  expect(wide.sidebar).toBeCloseTo(reference.sidebar, 0);
  expect(wide.detail).toBeGreaterThan(reference.detail);
}

test("docked navigation keeps its density and Settings preserves reading width", async ({
  page,
  withWorkspace,
}) => {
  const workspace = await withWorkspace({ prefix: "narrow-wide-layout-" });
  await gotoWorkspace(page, workspace.workspaceId);
  await expectConsistentDockedNavigation(page);
  await openSettings(page);
  await openSettingsSection(page, "appearance");
  await expectAppearanceContent(page);
  await expectSettingsDetailKeepsReadingWidth(page);
  await page.setViewportSize({ width: 599, height: 951 });
  await expectSettingsSidebarHidden(page);
  await expectAppearanceContent(page);
});

for (const width of [1280, 390]) {
  test(`Settings search stays in the top bar and closes Command Center at ${width}px`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height: 844 });
    await gotoAppShell(page);
    if (width === 390)
      await page.getByTestId("menu-button").filter({ visible: true }).first().click();
    await page.getByTestId("sidebar-search").filter({ visible: true }).first().click();
    await expect(page.getByTestId("command-center-panel")).toBeVisible();
    // Exercise navigation while the overlay still owns input, as a sidebar action can do.
    if (width === 390)
      await page
        .getByTestId("menu-button")
        .filter({ visible: true })
        .first()
        .dispatchEvent("click");
    await dispatchSidebarSettings(page);
    await expect(page.getByTestId("command-center-panel")).not.toBeVisible();
    const input = page.getByTestId("settings-search-input").filter({ visible: true });
    await expect(input).toHaveCount(1);
    const top = await input.boundingBox();
    expect(top!.y).toBeLessThan(80);
    if (width === 390) {
      const sidebar = page.getByTestId("settings-sidebar");
      await expect(sidebar).toBeVisible();
      await expect(sidebar).toHaveCSS("border-top-width", "0px");
      await expect(sidebar).toHaveCSS("box-shadow", "none");
      await page.getByTestId("settings-section-appearance").click();
      await expect(input).toBeVisible();
      await page.getByTestId("settings-scroll-page").hover();
      await page.mouse.wheel(0, 700);
      await expect.poll(async () => (await input.boundingBox())!.y).toBe(top!.y);
    } else {
      const back = await page.getByTestId("settings-back-to-workspace").boundingBox();
      expect(Math.abs(back!.y + back!.height / 2 - top!.y - top!.height / 2)).toBeLessThan(8);
    }
    await page.screenshot({ path: test.info().outputPath(`settings-header-${width}.png`) });
    await page.keyboard.press("/");
    await expect(input).toBeFocused();
    await input.fill("vim");
    await expect(page.getByTestId("settings-search-results")).toBeVisible();
    await expect(input).toBeFocused();
    await input.press("Enter");
    await expect(input).toHaveValue("");
    // The result lands on its pane, with focus on the row's own control.
    await expect(
      page.getByTestId("settings-pane-chat.editor").filter({ visible: true }).first(),
    ).toBeInViewport();
    await expect(page.locator('[data-testid="settings-pane-chat.editor"] :focus')).toHaveCount(1);
  });
}
