import path from "node:path";
import { access, rm } from "node:fs/promises";
import { z } from "zod";
import { expect, metroTest as test } from "../support/fixtures";
import { gotoAppShell } from "../support/helpers/app";
import { openOwnerHost } from "../support/helpers/owner-host";
import { suggestedAccountName } from "@/provider-usage/account-form";

const HOST_CONFIG = {
  agents: {
    providers: {
      claude: {
        command: [process.execPath, path.resolve(__dirname, "../fixtures/fake-account-login.cjs")],
      },
    },
  },
};

for (const width of [1280, 402]) {
  test(`additional subscription account sign-in and recovery at ${width}px`, async ({ page }) => {
    test.setTimeout(120_000);
    const host = await openOwnerHost(page, HOST_CONFIG);
    const { client } = host;
    try {
      await page.setViewportSize({ width, height: 1000 });
      await gotoAppShell(page);
      await page.goto(`/settings/hosts/${host.serverId}/providers`);
      await page.getByTestId("provider-catalog-search").fill("Claude");
      await expect(page.getByTestId("catalog-provider-claude")).toContainText(
        "Claude Code (Claude account)",
      );
      await page.getByTestId("add-claude-account").click();
      // Managed accounts outlive the test, so the suggestion depends on what earlier runs left.
      await expect(page.getByTestId("claude-account-name")).toHaveValue(
        suggestedAccountName((await client.getDaemonConfig()).config.providers, "claude"),
      );
      const name = `Browser account ${width}`;
      await page.getByTestId("claude-account-name").fill(name);
      await page.getByTestId("claude-account-create").click();
      await expect(page.getByTestId("claude-account-done")).toBeVisible();
      const config = (await client.getDaemonConfig()).config;
      const account = Object.entries(config.providers).find(
        ([, provider]) => provider.label === name,
      );
      if (!account) throw new Error("Created account missing");
      await page.getByTestId("claude-account-done").click();
      await page.getByTestId(`provider-connect-${account[0]}`).click();
      const panel = page.getByTestId("provider-login-panel");
      // The status line reports each step through its tone; the words are copy.
      const status = panel.getByTestId("provider-login-status");
      await panel.getByRole("button", { name: "Sign in", exact: true }).click();
      await expect(page.getByTestId("claude-browser-login")).toBeVisible();
      await page.getByTestId("claude-login-code").fill("incorrect-code");
      await panel.getByRole("button", { name: "Submit code", exact: true }).click();
      await expect(status).toHaveAttribute("data-tone", "error");
      await expect(panel).toContainText("Sign-in did not complete");
      await panel.getByRole("button", { name: "Try again", exact: true }).click();
      await expect(page.getByTestId("claude-login-code")).toHaveValue("");
      await panel.getByRole("button", { name: "Cancel sign-in", exact: true }).click();
      await expect(panel).toContainText("Sign-in cancelled");
      await panel.getByRole("button", { name: "Try again", exact: true }).click();
      await page.getByTestId("claude-login-code").fill("browser-test-code");
      await panel.getByRole("button", { name: "Submit code", exact: true }).click();
      await expect(status).toHaveAttribute("data-tone", "success");
      await expect(panel).not.toContainText("Usage is refreshing");
      await expect(panel).not.toContainText("A code lasts up to 15 minutes");
      // A finished sign-in leaves nothing to do in the panel but close it.
      await expect(page.getByTestId("claude-login-code")).toHaveCount(0);
      expect(account[1].extends).toBe("claude");
      const environment = z.record(z.string(), z.string()).parse(account[1].env);
      expect(environment.CLAUDE_CONFIG_DIR).toContain(account[0]);
      await page.getByTestId("provider-login-done").click();
      await expect(page.getByTestId("provider-reconnect-dialog")).toBeHidden();
      await expect(page.getByTestId(`provider-rename-${account[0]}`)).toBeVisible();
      // The fixture stores auth outside .credentials.json, as macOS Keychain does.
      await expect(
        access(path.join(environment.CLAUDE_CONFIG_DIR, ".credentials.json")),
      ).rejects.toMatchObject({ code: "ENOENT" });
      const usage = await client.listProviderUsage({ forceRefresh: true });
      expect(usage.providers.find((entry) => entry.providerId === account[0])?.status).toBe(
        "unavailable",
      );
      // The usage card repeats the Connect action, so both copies must go.
      await expect(page.getByTestId(`provider-connect-${account[0]}`)).toHaveCount(0);
      await page.reload();
      await expect(page.getByTestId("host-page-providers-card")).toBeVisible();
      await expect(page.getByTestId("catalog-provider-claude")).toBeVisible();
      expect((await client.getDaemonConfig()).config.providers[account[0]].label).toBe(name);
      await expect(page.getByTestId(`provider-connect-${account[0]}`)).toHaveCount(0);
      // A subsequent sign-out must restore the action on the same account. Since 7c8e78ac7 the
      // account signs in with a setup token saved under .vorteo-auth, so removing it signs out.
      await rm(path.join(environment.CLAUDE_CONFIG_DIR, ".vorteo-auth"), {
        recursive: true,
        force: true,
      });
      await client.refreshProvidersSnapshot({ providers: [account[0]] });
      // The usage card repeats the account's Connect action; check the providers card's copy.
      await expect(
        page.getByTestId("host-page-providers-card").getByTestId(`provider-connect-${account[0]}`),
      ).toBeVisible();
    } finally {
      await host.close();
    }
  });
}
