import { expect, test } from "@playwright/test";

test("persists demo edits across reload, updates Changes live and resets only demo data", async ({
  page,
}) => {
  test.setTimeout(90_000);
  await page.setViewportSize({ width: 1800, height: 1000 });
  await page.goto("/?demo=1");
  await page.evaluate(() => sessionStorage.setItem("demo-persistence-control", "untouched"));
  await page.getByTestId("sidebar-workspace-thread-demo-agent-1").click();
  const mac = await page.evaluate(() => /Mac/.test(navigator.platform));
  await page.keyboard.press(mac ? "Meta+Shift+E" : "Control+Shift+E");
  const files = page.getByTestId("file-explorer-tree-scroll").filter({ visible: true });
  await files.getByText("README.md", { exact: true }).click();
  const pane = page.getByTestId("workspace-file-pane").filter({ visible: true });
  await pane.getByRole("radio", { name: "Source", exact: true }).click();
  const editor = pane.locator(".cm-content");
  await expect(editor).toBeVisible();
  await editor.fill("# Atlas\n\nSimulated editor verification.\n");
  await page.keyboard.press(mac ? "Meta+s" : "Control+s");
  await pane.getByRole("radio", { name: "Preview", exact: true }).click();
  await expect(pane.getByText("Simulated editor verification.", { exact: true })).toBeVisible();
  await page.keyboard.press(mac ? "Meta+Shift+G" : "Control+Shift+G");
  await expect(
    page
      .getByTestId("working-diff-panel")
      .filter({ visible: true })
      .getByTestId("changes-file-tree")
      .getByText("README.md", { exact: true }),
  ).toBeVisible();
  await page.keyboard.press(mac ? "Meta+Shift+E" : "Control+Shift+E");
  await files.getByText("package.json", { exact: true }).click();
  await files.getByText("README.md", { exact: true }).click();
  await expect(pane.getByText("Simulated editor verification.", { exact: true })).toBeVisible();
  await page.reload();
  await files.getByText("README.md", { exact: true }).click();
  await expect(pane.getByText("Simulated editor verification.", { exact: true })).toBeVisible();
  await page.getByTestId("demo-reset").click();
  await page.getByTestId("sidebar-workspace-thread-demo-agent-1").click();
  await page.keyboard.press(mac ? "Meta+Shift+E" : "Control+Shift+E");
  await files.getByText("README.md", { exact: true }).click();
  await expect(
    pane.getByText("This workspace contains simulated data only.", { exact: true }),
  ).toBeVisible();
  expect(await page.evaluate(() => sessionStorage.getItem("demo-persistence-control"))).toBe(
    "untouched",
  );
  expect(await page.evaluate(() => sessionStorage.getItem("vorteo:demo:files:v1"))).toBeNull();
});
