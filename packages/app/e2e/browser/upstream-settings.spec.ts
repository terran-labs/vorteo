import type { Page } from "@playwright/test";
import { expect, test } from "../support/fixtures";
import { revealSettingsLocation } from "../support/helpers/settings";
import record from "../../src/vorton-updates/upstream-sync.json";
import { UPSTREAM_UPDATE_PROMPT } from "../../src/vorton-updates/upstream";

// Upstream merges show on the Development page, which only a Lab installation has.
const SYSTEM_ON_INSTALLATION = "/settings/system?demo=1";
const week = 7 * 24 * 60 * 60 * 1000;
const mergedAt = Date.parse(record.mergedAt);

/** The demo's simulated installation does not say what kind it is; answer as a Lab one. */
async function actAsLabInstallation(page: Page) {
  await page.addInitScript(() => {
    let installed = window.fetch;
    Object.defineProperty(window, "fetch", {
      configurable: true,
      get() {
        const send = installed;
        return async (input: RequestInfo | URL, init?: RequestInit) => {
          const response = await send.call(window, input as RequestInfo, init);
          const url = input instanceof Request ? input.url : String(input);
          if (!url.includes("/api/installation/owner-access") || !response.ok) return response;
          return Response.json({ ...(await response.json()), liveDevMode: "live" });
        };
      },
      set(next: typeof window.fetch) {
        installed = next;
      },
    });
  });
}

async function openDevelopment(page: Page) {
  await revealSettingsLocation(page, "development.development");
  await expect(page.getByTestId("settings-development").filter({ visible: true })).toBeAttached();
}

for (const width of [1280, 390]) {
  test(`Settings contains About and a copyable overdue upstream task at ${width}px`, async ({
    page,
    context,
  }, testInfo) => {
    await page.setViewportSize({ width, height: 1000 });
    await page.emulateMedia({ reducedMotion: "reduce" });
    await context.grantPermissions(["clipboard-read", "clipboard-write"]);
    await page.addInitScript(() => {
      const key = "@paseo:create-agent-preferences";
      localStorage.setItem(
        key,
        JSON.stringify({ ...JSON.parse(localStorage.getItem(key) ?? "{}"), vortonMode: true }),
      );
    });
    await actAsLabInstallation(page);
    await page.goto(SYSTEM_ON_INSTALLATION);
    // Let startup finish on the real clock before mounting the dated upstream section.
    await expect(page.locator("#boot-overlay")).toHaveCount(0);
    await page.clock.setFixedTime(new Date(mergedAt + week + 1));
    await expect(page).toHaveURL(/\/settings\/system(?:\?demo=1)?$/);
    await openDevelopment(page);
    const section = page.getByTestId("upstream-updates-section");
    await section.scrollIntoViewIfNeeded();
    await expect(page.getByTestId("upstream-merge-date")).toHaveText(
      `Last upstream merge: ${new Date(record.mergedAt).toLocaleDateString("en", { year: "numeric", month: "long", day: "numeric" })}`,
    );
    await expect(page.getByTestId("upstream-update-overdue")).toBeVisible();
    await page.getByTestId("copy-upstream-prompt").click();
    await expect(page.getByTestId("app-toast-message")).toHaveText(
      "Prompt copied. Paste it into a thread on your host.",
    );
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(UPSTREAM_UPDATE_PROMPT);
    await page.getByTestId("toggle-upstream-prompt").click();
    await expect(page.getByTestId("upstream-host-prompt")).toHaveText(UPSTREAM_UPDATE_PROMPT);
    await page.getByTestId("toggle-upstream-prompt").click();
    await expect(page.getByTestId("upstream-host-prompt")).toHaveCount(0);
    await revealSettingsLocation(page, "about");
    await expect(page.getByText("This device", { exact: true }).first()).toBeAttached();
    await expect(page.getByText("App version", { exact: true })).toBeVisible();
    await page.screenshot({ path: testInfo.outputPath("general-upstream.png") });
  });
}

test("the weekly highlight expires while Development is open without an alternate product switch", async ({
  page,
}) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.addInitScript(() => {
    const key = "@paseo:create-agent-preferences";
    localStorage.setItem(
      key,
      JSON.stringify({ ...JSON.parse(localStorage.getItem(key) ?? "{}"), vortonMode: true }),
    );
  });
  // The section reads the time when it is drawn, so start on another one.
  await actAsLabInstallation(page);
  await page.goto("/settings/profiles?demo=1");
  await expect(page.locator("#boot-overlay")).toHaveCount(0);
  // Virtual time belongs to the weekly boundary, after the real startup handoff.
  await page.clock.install({ time: new Date(mergedAt + week - 60_000) });
  await openDevelopment(page);
  await expect(page.getByTestId("upstream-updates-section")).toHaveCount(1);
  await expect(page.getByTestId("upstream-update-overdue")).toHaveCount(0);
  await page.clock.fastForward(120_000);
  await expect(page.getByTestId("upstream-update-overdue")).toHaveCount(1);
  await revealSettingsLocation(page, "system");
  // Updates Details is unrelated to the weekly timer and stays closed until its own checks.
  await page
    .getByTestId("system-updates-row")
    .getByRole("button", { name: "Updates", exact: true })
    .click();
  await expect(page.getByTestId("settings-vorton-mode")).toHaveCount(0);
  await expect(page.getByTestId("vorton-updates-section")).toHaveCount(1);
  await revealSettingsLocation(page, "about");
  await expect(page.getByText("This device", { exact: true }).first()).toBeAttached();
  await expect(
    page.getByTestId("settings-sidebar").getByRole("button", { name: "About", exact: true }),
  ).toHaveCount(0);
});
