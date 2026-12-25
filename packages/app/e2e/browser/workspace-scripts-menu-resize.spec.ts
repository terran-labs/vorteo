import { test, expect } from "../support/fixtures";
import { createTempGitRepo } from "../support/helpers/workspace";
import {
  connectWorkspaceSetupClient,
  createWorkspaceThroughDaemon,
  openScriptsInWorkspaceMenu,
  seedProjectForWorkspaceSetup,
  waitForWorkspaceSetupProgress,
} from "../support/helpers/workspace-setup";
import { waitForWorkspaceTabsVisible } from "../support/helpers/workspace-tabs";
import { openAgentRoute } from "../support/helpers/mock-agent";

for (const single of [true, false]) {
  test(`scripts menu handles ${single ? "one direct option" : "multiple options"}`, async ({
    page,
  }, info) => {
    const client = await connectWorkspaceSetupClient();
    const repo = await createTempGitRepo("script-menu-resize-", {
      paseoConfig: {
        worktree: {
          setup: ["sh -c 'echo setup complete'"],
        },
        scripts: {
          ...(!single ? { build: { type: "script" as const, command: "echo built" } } : {}),
          web: {
            type: "service",
            command:
              "node -e \"const http = require('http'); const s = http.createServer((q,r) => r.end('ok')); s.listen(process.env.PORT || 3000, () => console.log('listening on ' + s.address().port))\"",
          },
        },
      },
    });

    try {
      await seedProjectForWorkspaceSetup(client, repo.path);
      const completed = waitForWorkspaceSetupProgress(
        client,
        (payload) =>
          payload.status === "completed" &&
          (payload.detail.commands?.some(
            (command) => command.exitCode === 0 && command.log.includes("setup complete"),
          ) ??
            false),
      );
      const workspace = await createWorkspaceThroughDaemon(client, {
        cwd: repo.path,
        worktreeSlug: `script-menu-resize-${Date.now()}`,
      });
      await completed;

      const agent = await client.createAgent({
        provider: "mock",
        cwd: workspace.workspaceDirectory,
        workspaceId: workspace.id,
        title: "Scripts toolbar",
        modeId: "load-test",
        model: "e2e-fast-stream",
      });
      await openAgentRoute(page, { workspaceId: workspace.id, agentId: agent.id });
      await waitForWorkspaceTabsVisible(page);
      // Scripts moved from the toolbar to the ⋮ menu in c0639680b.
      const toolbar = page.getByTestId("workspace-shared-toolbar");
      const toggle = toolbar.getByTestId("workspace-explorer-toggle");
      const menuTrigger = toolbar.getByTestId("workspace-split-pane-menu");
      for (const target of [toggle, menuTrigger]) {
        const bounds = (await target.boundingBox())!;
        expect(bounds.width).toBeGreaterThanOrEqual(40);
        expect(bounds.height).toBeGreaterThanOrEqual(40);
      }
      const row = (name: string) =>
        page.getByTestId(`workspace-scripts-row-${name}`).filter({ visible: true });
      const names = single ? ["web"] : ["build", "web"];
      await openScriptsInWorkspaceMenu(page, "workspace-split-pane-menu");
      for (const name of names) await expect(row(name)).toBeInViewport({ ratio: 1 });
      await row("web").click();
      await expect(row("web")).toHaveCount(0);

      // The running preview's row grows a state line; the menu grows with it instead of clipping.
      await openScriptsInWorkspaceMenu(page, "workspace-split-pane-menu");
      for (const name of names) await expect(row(name)).toBeInViewport({ ratio: 1 });
      await row("web").click();
      await expect(page.getByTestId("workspace-script-web-stop")).toBeVisible();
      await expect(page.getByTestId("workspace-script-web-open")).toBeVisible();
      await page.screenshot({ path: info.outputPath("preview-management.png") });
    } finally {
      await client.close();
      await repo.cleanup();
    }
  });
}
