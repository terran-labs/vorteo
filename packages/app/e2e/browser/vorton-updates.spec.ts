import { expect, test, type Page } from "../support/fixtures";
const API = "https://api.github.com/repos/terran-labs/vorteo";
const latestCommit = "b".repeat(40);

/** System > Updates keeps the Vorteo update check behind its Details disclosure (90ea0adb4). */
async function openUpdateDetails(page: Page): Promise<void> {
  const details = page
    .getByTestId("system-updates-row")
    .getByRole("button", { name: "Updates", exact: true });
  if ((await details.getAttribute("aria-expanded")) !== "true") await details.click();
  await expect(page.getByTestId("vorton-updates-section")).toBeVisible();
}

test("Vorteo checks the latest release and requires a connected installation host before preparing an update", async ({
  page,
}) => {
  let requests = 0;
  await page.route(`${API}/**`, async (route) => {
    requests += 1;
    const url = route.request().url();
    let body: object = { status: "ahead", ahead_by: 3 };
    if (url.endsWith("/releases/latest")) body = { tag_name: "release-26.10.3002" };
    else if (url.includes("/commits/")) body = { sha: latestCommit };
    await route.fulfill({ json: body });
  });
  await page.addInitScript(() => {
    const key = "@paseo:create-agent-preferences";
    const preferences = JSON.parse(localStorage.getItem(key) ?? "{}");
    localStorage.setItem(key, JSON.stringify({ ...preferences, vortonMode: false }));
    localStorage.setItem(
      "paseo-drafts",
      JSON.stringify({
        version: 5,
        state: {
          drafts: {
            "new-workspace": {
              input: { text: "Keep my existing draft", attachments: [] },
              lifecycle: "active",
              updatedAt: Date.now(),
              version: 1,
            },
          },
          createModalDraft: null,
        },
      }),
    );
  });
  await page.goto("/settings/about");
  await expect(
    page
      .getByTestId("settings-pane-general.about")
      .getByText("This device", { exact: true })
      .first(),
  ).toBeVisible();
  // A saved legacy false value no longer disables the Vorteo interface.
  await expect(page.getByTestId("settings-vorton-mode")).toHaveCount(0);
  await expect(page.getByTestId("settings-sidebar-version")).toHaveCount(1);
  // Leave the section, so the version footer has somewhere to move to.
  await page.getByTestId("settings-section-profiles").click();
  await expect(page).toHaveURL(/\/settings\/profiles$/);
  await page.getByTestId("settings-sidebar-version").click();
  await expect(page).toHaveURL(/\/settings\/system$/);
  await expect(page.getByTestId("system-updates-row")).toHaveCount(1);
  await openUpdateDetails(page);
  await expect(page.getByTestId("vorton-update-status")).toHaveText(
    "release-26.10.3002 is available with 3 new commits.",
  );
  expect(requests).toBeGreaterThan(0);
  // Without a connected Host, the add-a-Host card replaces the update task button.
  await expect(page.getByTestId("vorton-legacy-installation")).toBeVisible();
  await expect(page.getByTestId("vorton-help-update")).toHaveCount(0);
  await expect(page).toHaveURL(/\/settings\/system$/);
  const oldDraft = await page.evaluate(
    () =>
      JSON.parse(localStorage.getItem("paseo-drafts") ?? "{}").state.drafts["new-workspace"].input
        .text,
  );
  expect(oldDraft).toBe("Keep my existing draft");
});

test("a failed update check exposes a retry and recovers", async ({ page }) => {
  let fail = true;
  await page.addInitScript(() => {
    const key = "@paseo:create-agent-preferences";
    localStorage.setItem(
      key,
      JSON.stringify({ ...JSON.parse(localStorage.getItem(key) ?? "{}"), vortonMode: true }),
    );
  });
  await page.route(`${API}/**`, async (route) => {
    if (fail) {
      await route.fulfill({ status: 403, json: { message: "Rate limit exceeded" } });
      return;
    }
    // No stable release is published yet, so the check follows main.
    if (route.request().url().endsWith("/releases/latest")) {
      await route.fulfill({ status: 404, json: { message: "Not Found" } });
      return;
    }
    await route.fulfill({
      json: route.request().url().includes("/commits/")
        ? { sha: latestCommit }
        : { status: "behind", ahead_by: 0 },
    });
  });
  await page.goto("/settings/system");
  await openUpdateDetails(page);
  await expect(page.getByTestId("vorton-update-status")).toContainText(
    "GitHub limited update checks",
  );
  fail = false;
  await page.getByTestId("vorton-check-update").click();
  await expect(page.getByTestId("vorton-update-status")).toHaveText(
    "This interface was built after main.",
  );
});

test("manual checks show lasting feedback and the version footer starts a fresh check", async ({
  page,
}) => {
  let requests = 0;
  await page.addInitScript(() => {
    const key = "@paseo:create-agent-preferences";
    localStorage.setItem(
      key,
      JSON.stringify({ ...JSON.parse(localStorage.getItem(key) ?? "{}"), vortonMode: true }),
    );
  });
  await page.route(`${API}/**`, async (route) => {
    requests += 1;
    if (route.request().url().endsWith("/releases/latest")) {
      await route.fulfill({ status: 404, json: { message: "Not Found" } });
      return;
    }
    await route.fulfill({
      json: route.request().url().includes("/commits/")
        ? { sha: latestCommit }
        : { status: "identical", ahead_by: 0 },
    });
  });
  await page.goto("/settings/system");
  await openUpdateDetails(page);
  await expect(page.getByTestId("vorton-update-status")).toHaveText(
    "This interface is up to date with main.",
  );
  const button = page.getByTestId("vorton-check-update");
  await page.getByTestId("vorton-updates-section").scrollIntoViewIfNeeded();
  await button.click();
  await expect(button).toBeDisabled();
  await expect(button).toHaveText("Checking GitHub...");
  await expect(page.getByTestId("vorton-check-success")).toHaveText("You're up to date");
  await expect(button).toBeEnabled();
  await expect(page.getByTestId("vorton-check-success")).toHaveCount(0);
  await page.getByTestId("settings-sidebar").getByText("Profiles", { exact: true }).click();
  const before = requests;
  await page.getByTestId("settings-sidebar-version").click();
  await expect(page).toHaveURL(/\/settings\/system$/);
  await expect.poll(() => requests).toBeGreaterThan(before);
  // Leaving the section closed the details, which hold the check's result.
  await openUpdateDetails(page);
  await expect(page.getByTestId("vorton-check-success")).toHaveText("You're up to date");
});
