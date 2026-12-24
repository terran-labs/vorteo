import { expect, test } from "@playwright/test";

test("demo task edits persist and reset at 1800px", async ({ page }, info) => {
  const width = 1800;
  await page.setViewportSize({ width, height: 1000 });
  await page.goto("/?demo=1");
  // The folder sidebar's thread line opens the workspace; its checklist progress sits beside it.
  const workspace = page.getByTestId("sidebar-workspace-thread-demo-agent-1");
  const progress = page.getByTestId("folder-thread-progress-vorteo-demo-demo-agent-1");
  await expect(progress).toHaveAttribute("aria-label", /2\/4 tasks/);
  await workspace.click();
  await page.getByTestId("checklist-edit-mode").click();
  await page.getByRole("checkbox", { name: "Complete Approve release copy", exact: true }).click();
  await expect(
    page.getByRole("checkbox", { name: "Reopen Approve release copy", exact: true }),
  ).toBeChecked();
  await expect(progress).toHaveAttribute("aria-label", /3\/4 tasks/);
  await page.getByRole("button", { name: "Details for Approve release copy", exact: true }).click();
  await page.getByTestId("checklist-title").fill("Approve simulated release copy");
  await page.getByRole("button", { name: "Save task", exact: true }).click();
  await expect(
    page.getByRole("checkbox", { name: "Reopen Approve simulated release copy", exact: true }),
  ).toBeVisible();
  await page.reload();
  await page.getByTestId("checklist-edit-mode").click();
  await expect(
    page.getByRole("checkbox", { name: "Reopen Approve simulated release copy", exact: true }),
  ).toBeChecked();
  await expect(progress).toHaveAttribute("aria-label", /3\/4 tasks/);
  // 2cf5e0cbb made desktop card rows 32px tall to match the sidebar.
  await expect
    .poll(
      async () =>
        (await page.getByTestId("checklist-row-demo-task-1-4").boundingBox())?.height ?? 0,
    )
    .toBeGreaterThanOrEqual(31.9);
  await page.screenshot({ path: info.outputPath("demo-checklist.png"), fullPage: true });
  await page.getByTestId("demo-reset").click();
  await page.getByTestId("sidebar-workspace-thread-demo-agent-1").click();
  await page.getByTestId("checklist-edit-mode").click();
  await expect(
    page.getByRole("checkbox", { name: "Complete Approve release copy", exact: true }),
  ).toBeVisible();
});

test.describe("compact theme surfaces", () => {
  test.use({ hasTouch: true, viewport: { width: 390, height: 844 } });
  // The flow is theme independent; one theme keeps the compact surface covered.
  const theme = "starship-dark";
  test(`task sheets and file cards stay usable in ${theme}`, async ({ page }, info) => {
    await page.goto("/?demo=1");
    await page.getByTestId("menu-button").click();
    await page.getByTestId("sidebar-footer-overflow").click();
    await page.getByTestId(`theme-preview-${theme}`).click();
    const backdrop = page.getByRole("button", { name: "Menu backdrop", exact: true });
    if (await backdrop.isVisible()) await backdrop.click({ position: { x: 5, y: 800 } });
    await expect(page.locator("html")).toHaveAttribute("data-vorteo-appearance", theme);
    await page.getByTestId("sidebar-workspace-thread-demo-agent-1").click();
    await page.getByTestId("checklist-edit-mode").click();
    await page
      .getByRole("button", { name: "Details for Approve release copy", exact: true })
      .click();
    // Focus enters the sheet while it is still below the screen. The browser must not scroll the
    // sheet's container to show it, or the sheet rests too high with a gap under it.
    const sheet = page.getByRole("dialog", { name: "Task details", exact: true });
    await expect(sheet.getByRole("button", { name: "Close", exact: true }).first()).toBeFocused();
    let lastBottom = Number.NaN;
    await expect
      .poll(async () => {
        const box = await sheet.boundingBox();
        const bottom = box ? Math.round(box.y + box.height) : Number.NaN;
        const settled = bottom === lastBottom;
        lastBottom = bottom;
        return settled ? bottom : "moving";
      })
      .toBe(844);
    const title = page.getByTestId("checklist-title");
    await title.fill("");
    await expect(page.getByTestId("checklist-save")).toBeDisabled();
    await title.fill("Review compact theme");
    await page.getByRole("button", { name: "Review", exact: true }).click();
    const save = page.getByTestId("checklist-save");
    await save.scrollIntoViewIfNeeded();
    expect((await save.boundingBox())!.height).toBeGreaterThanOrEqual(44);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(390);
    await page.screenshot({ path: info.outputPath(`${theme}-task-sheet.png`) });
    await save.click();
    await expect(page.getByTestId("checklist-editor")).toBeHidden();
    // The demo's open question also names the task it blocks, so check the checklist row.
    await expect(
      page.getByRole("checkbox", { name: "Complete Review compact theme", exact: true }),
    ).toBeVisible();
    // Phones show Files inline in the conversation since 56b01ba3a.
    const files = page.getByTestId("supporting-card-files").filter({ visible: true });
    await files.scrollIntoViewIfNeeded();
    await expect(files).toBeVisible();
    const disclosure = files.getByTestId("supporting-card-files-toggle");
    if ((await disclosure.getAttribute("aria-expanded")) !== "true") await disclosure.click();
    await files.getByText("README.md", { exact: true }).click();
    await expect(page.getByTestId("explorer-close")).toBeHidden();
    const pane = page.getByTestId("workspace-file-pane").filter({ visible: true });
    await expect(
      pane.getByText("This workspace contains simulated data only.", { exact: true }),
    ).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(390);
    await page.screenshot({ path: info.outputPath(`${theme}-compact-file.png`) });
  });

  test("a finger tap picks the row it touched in a scrolled sheet list", async ({ page }) => {
    await page.addInitScript(() => sessionStorage.setItem("vorteo:demo:owner-unlocked", "1"));
    await page.goto("/settings/system?demo=1&setting=general.installation.timeZone");
    const select = page.getByTestId("settings-time-zone-select");
    await select.tap();
    const firstZone = page.getByRole("button", { name: "Africa/Abidjan", exact: true });
    await firstZone.hover();
    await page.mouse.wheel(0, 2000);
    await expect(firstZone).not.toBeInViewport();
    // The sheet is at its first height, where it holds the list while a finger is down.
    const point = { x: 120, y: 640 };
    const touched = await page.evaluate(
      ({ x, y }) =>
        document.elementFromPoint(x, y)?.closest('[role="button"]')?.getAttribute("aria-label"),
      point,
    );
    expect(touched).toContain("/");
    await page.touchscreen.tap(point.x, point.y);
    await expect(firstZone).toBeHidden();
    await expect(select).toContainText(touched!);
  });
});
