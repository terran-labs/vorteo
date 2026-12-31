import type { WebSocketRoute } from "@playwright/test";
import { expect, test } from "../support/fixtures";
import { gotoAppShell } from "../support/helpers/app";
import { getE2EDaemonPort } from "../support/helpers/daemon-port";
import { seedWorkspace } from "../support/helpers/seed-client";
import { waitForSidebarHydration } from "../support/helpers/workspace-ui";

for (const width of [1400, 390]) {
  test(`compact offline cloud icon appears in footer or hidden-sidebar header and clears on recovery at ${width}px`, async ({
    page,
  }) => {
    const project = await seedWorkspace({ repoPrefix: "sidebar-connection-" });
    let offline = false;
    let clientSocket: WebSocketRoute | undefined;
    let serverSocket: WebSocketRoute | undefined;
    await page.routeWebSocket(
      (url) => url.port === String(getE2EDaemonPort()),
      async (socket) => {
        if (offline) {
          await socket.close({ code: 1013, reason: "Test connection outage" });
          return;
        }
        clientSocket = socket;
        serverSocket = socket.connectToServer();
      },
    );
    try {
      await page.setViewportSize({ width, height: 900 });
      await gotoAppShell(page);
      if (width < 720) await page.getByRole("button", { name: "Open menu", exact: true }).click();
      await waitForSidebarHydration(page);
      await expect
        .poll(async () => (await project.client.readSidebarState()).snapshot.state !== null)
        .toBe(true);
      offline = true;
      await Promise.all([clientSocket?.close(), serverSocket?.close()]);

      const footerNotice = page
        .getByTestId("sidebar-identity-footer")
        .getByTestId("sidebar-sync-error")
        .filter({ visible: true });
      await expect(footerNotice).toBeVisible({ timeout: 20000 });
      await expect(footerNotice).toHaveAttribute("aria-label", /Host unavailable/);
      await expect(footerNotice).toHaveText("");
      await expect(
        page.getByTestId("installation-update-toasts").getByTestId("sidebar-sync-error"),
      ).toHaveCount(0);
      await footerNotice.click();
      await expect(footerNotice).toBeVisible();

      if (width >= 720) {
        // Move away from the clicked spot so post-click hover suppression clears before hovering.
        await page.mouse.move(600, 400);
        await footerNotice.hover();
        await expect(page.getByText("Host unavailable", { exact: true })).toBeVisible();
        await page.mouse.move(600, 400);

        await page.getByTestId("sidebar-collapse").click();
        const railNotice = page.getByTestId("sidebar-sync-error").filter({ visible: true });
        await expect(railNotice).toBeVisible();
        await expect(railNotice).toHaveAttribute("aria-label", /Host unavailable/);
        await expect(railNotice).toHaveText("");
        await page.mouse.move(600, 400);
        await railNotice.hover();
        await expect(page.getByText("Host unavailable", { exact: true })).toBeVisible();
        await page.mouse.move(600, 400);
      } else {
        // Closing the mobile drawer hides the footer and reveals the compact header fallback.
        await page.getByTestId("sidebar-collapse").click();
        const headerNotice = page.getByTestId("sidebar-sync-error").filter({ visible: true });
        await expect(headerNotice).toHaveCount(1);
        await expect(headerNotice).toHaveAttribute("aria-label", /Host unavailable/);
        await expect(headerNotice).toHaveText("");
      }

      offline = false;
      await expect(page.getByTestId("sidebar-sync-error")).toHaveCount(0, { timeout: 30000 });
    } finally {
      offline = false;
      await project.cleanup();
    }
  });
}

test("cold-start with an already-unreachable host stays quiet initially, then surfaces the offline cloud icon and recovers", async ({
  page,
}) => {
  const project = await seedWorkspace({ repoPrefix: "sidebar-cold-outage-" });
  let offline = false;
  await page.routeWebSocket(
    (url) => url.port === String(getE2EDaemonPort()),
    async (socket) => {
      if (offline) {
        await socket.close({ code: 1013, reason: "Test cold-start outage" });
        return;
      }
      socket.connectToServer();
    },
  );
  try {
    await page.setViewportSize({ width: 1400, height: 900 });
    // First load registers the host profile and cached startup snapshot.
    await gotoAppShell(page);
    await waitForSidebarHydration(page);

    // Reload while the Host is already unreachable from the first byte.
    offline = true;
    await page.reload({ waitUntil: "domcontentloaded" });

    // During initial load, the offline cloud icon must not flash right away.
    await expect(page.getByTestId("sidebar-identity-footer")).toBeVisible({ timeout: 15000 });
    await expect(page.getByTestId("sidebar-sync-error")).toHaveCount(0);

    // Once the Host remains unreachable past the initial-load grace, the compact cloud icon appears.
    const footerNotice = page
      .getByTestId("sidebar-identity-footer")
      .getByTestId("sidebar-sync-error")
      .filter({ visible: true });
    await expect(footerNotice).toBeVisible({ timeout: 25000 });
    await expect(footerNotice).toHaveAttribute("aria-label", /Host unavailable/);

    offline = false;
    await footerNotice.click();
    await expect(page.getByTestId("sidebar-sync-error")).toHaveCount(0, { timeout: 30000 });
  } finally {
    offline = false;
    await project.cleanup();
  }
});
