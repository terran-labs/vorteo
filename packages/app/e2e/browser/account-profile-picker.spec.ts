import { getServerId } from "../support/helpers/server-id";
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { connectDaemonClient } from "../support/helpers/daemon-client-loader";
import { daemonWsRoutePattern } from "../support/helpers/daemon-port";
import { seedWorkspace } from "../support/helpers/seed-client";
import { expect, test } from "../support/fixtures";
import {
  chooseNewTaskForProfile,
  chooseProfile,
  openProfilePicker,
  openProviderProfiles,
  profilePickerRow,
} from "../support/helpers/model-profile";
import { expectRememberedProfile } from "../support/helpers/model-memory";
import { seedAgentProfiles } from "../support/helpers/agent-profiles";
import { expectComposerVisible } from "../support/helpers/composer";
import { openAgentRoute, seedMockAgentWorkspace } from "../support/helpers/mock-agent";
import { resizeAndSettle } from "../support/helpers/viewport";

const medium = {
  id: "account-medium",
  name: "Astra Medium",
  provider: "mock",
  model: "ten-second-stream",
  modeId: "load-test",
  instructions: "Review the project instructions before making changes.\n".repeat(40),
};
const ultra = { ...medium, id: "account-ultra", name: "Astra Ultra", modeId: "approval-test" };

test("choosing another profile offers a new thread instead, at desktop and phone width", async ({
  page,
}) => {
  test.setTimeout(120_000);
  const seed = await seedAgentProfiles([medium, ultra], true);
  const workspace = await seedMockAgentWorkspace({
    repoPrefix: "account-picker-",
    title: "Account picker",
    model: "e2e-fast-stream",
    initialPrompt: "Remember the profile picker acceptance task.",
  });
  try {
    await workspace.client.waitForAgentUpsert(
      workspace.agentId,
      (agent) => agent.status === "idle",
      15_000,
    );
    await openAgentRoute(page, workspace);
    await expectComposerVisible(page);
    for (const viewport of [
      { width: 1280, height: 720 },
      { width: 390, height: 844 },
    ]) {
      await resizeAndSettle(page, viewport);
      await openProfilePicker(page);
      await profilePickerRow(page, { provider: "mock", profileId: ultra.id }).click();
      await chooseNewTaskForProfile(page);
      // The switch sheet can stay open beneath the handoff and has its own Cancel.
      // On phones the sheet's buttons sit outside its content, so start from Start successor.
      const confirm = page.getByTestId("preset-handoff-confirm").filter({ visible: true });
      await expect(confirm).toBeVisible();
      await confirm
        .locator("xpath=ancestor::*[.//*[text()='Cancel']][1]")
        .getByRole("button", { name: "Cancel", exact: true })
        .click();
      await expect(page.getByTestId("preset-handoff-modal")).toHaveCount(0);
      await expect(page.getByTestId("agent-preset-selector")).toBeVisible();
    }
  } finally {
    await workspace.cleanup();
    await seed.restore();
  }
});

test("picker marks the thread's active profile", async ({ page }) => {
  test.setTimeout(120_000);
  const seed = await seedAgentProfiles([medium, ultra], true);
  const workspace = await seedWorkspace({ repoPrefix: "active-profile-picker-" });
  try {
    const agent = await workspace.client.createAgent({
      provider: "mock",
      cwd: workspace.repoPath,
      workspaceId: workspace.workspaceId,
      profileId: "shared-workflow/mock/account-medium",
    });
    await openAgentRoute(page, { ...workspace, agentId: agent.id });
    await expectComposerVisible(page);
    await expect(page.getByTestId("agent-preset-selector")).toHaveAccessibleName(/Astra Medium/);
    await openProfilePicker(page);
    const active = (profileId: string) =>
      profilePickerRow(page, { provider: "mock", profileId }).getByTestId(
        "unified-profile-active-check",
      );
    await expect(active(medium.id)).toBeVisible();
    await expect(active(ultra.id)).toHaveCount(0);
  } finally {
    await workspace.cleanup();
    await seed.restore();
  }
});

test("picker opens while usage is still loading and shows it once it arrives", async ({ page }) => {
  test.setTimeout(120_000);
  const seed = await seedAgentProfiles([medium, ultra], true);
  const workspace = await seedMockAgentWorkspace({
    repoPrefix: "instant-picker-",
    title: "Instant picker",
    model: "e2e-fast-stream",
    initialPrompt: "Remember the instant picker test.",
  });
  const pending: Array<() => void> = [];
  let hold = true;
  await page.routeWebSocket(daemonWsRoutePattern(), (socket) => {
    const server = socket.connectToServer();
    socket.onMessage((message) => server.send(message));
    server.onMessage((message) => {
      if (typeof message !== "string") return socket.send(message);
      const envelope = JSON.parse(message);
      if (
        envelope.type === "session" &&
        envelope.message?.type === "provider.usage.list.response"
      ) {
        envelope.message.payload.providers = [
          {
            providerId: "mock",
            displayName: "Mock",
            status: "available",
            planLabel: null,
            windows: [
              {
                id: "weekly",
                label: "Weekly",
                remainingPct: 8,
                resetsAt: new Date(Date.now() + 3.5 * 86_400_000).toISOString(),
              },
            ],
          },
        ];
        const deliver = () => socket.send(JSON.stringify(envelope));
        if (hold) pending.push(deliver);
        else deliver();
        return;
      }
      socket.send(message);
    });
  });
  try {
    await workspace.client.waitForAgentUpsert(
      workspace.agentId,
      (agent) => agent.status === "idle",
      15_000,
    );
    await openAgentRoute(page, workspace);
    await expectComposerVisible(page);
    await expect.poll(() => pending.length).toBeGreaterThan(0);
    await page.getByTestId("agent-preset-selector").click();
    await expect(page.getByTestId("unified-composer-popover")).toBeVisible({ timeout: 1000 });
    await openProfilePicker(page);
    await expect(profilePickerRow(page, { provider: "mock", profileId: ultra.id })).toBeVisible();
    expect(pending.length).toBeGreaterThan(0);
    await expect(page.getByTestId("composer-usage-capsule")).toHaveCount(0);
    hold = false;
    pending.splice(0).forEach((deliver) => deliver());
    await expect(page.getByTestId("composer-usage-capsule")).toBeVisible();
    await expect(profilePickerRow(page, { provider: "mock", profileId: ultra.id })).toBeVisible();
  } finally {
    hold = false;
    pending.splice(0).forEach((deliver) => deliver());
    await workspace.cleanup();
    await seed.restore();
  }
});

test("a profile the account cannot run is not selectable, and Manage profiles says why", async ({
  page,
}) => {
  test.setTimeout(120_000);
  const incompatible = {
    ...medium,
    id: "unsupported-model",
    name: "Unsupported model",
    model: "not-in-account-catalog",
  };
  const reasoning = {
    ...medium,
    id: "unsupported-reasoning",
    name: "Unsupported reasoning",
    thinkingOptionId: "not-in-model-catalog",
  };
  const seed = await seedAgentProfiles([incompatible, medium, reasoning], true);
  const workspace = await seedMockAgentWorkspace({
    repoPrefix: "profile-compatibility-",
    title: "Profile compatibility",
    model: "e2e-fast-stream",
  });
  try {
    await openAgentRoute(page, workspace);
    await expectComposerVisible(page);
    await openProfilePicker(page);
    const row = (profileId: string) => profilePickerRow(page, { provider: "mock", profileId });
    await expect(row(medium.id)).toBeEnabled();
    await expect(row(incompatible.id)).toBeDisabled();
    await expect(row(reasoning.id)).toBeDisabled();
    await page.getByTestId("preset-manage-profiles").click();
    await openProviderProfiles(page, "Mock Load Test");
    await expect(page.getByTestId("agent-profile-row-unsupported-model")).toContainText(
      "Model not-in-account-catalog is not offered by this account.",
    );
    await expect(page.getByTestId("agent-profile-row-unsupported-reasoning")).toContainText(
      "Reasoning level not-in-model-catalog is not offered",
    );
  } finally {
    await workspace.cleanup();
    await seed.restore();
  }
});

test("a failed model list makes profiles unselectable until it loads", async ({ page }) => {
  test.setTimeout(120_000);
  const seed = await seedAgentProfiles([medium], true);
  const workspace = await seedMockAgentWorkspace({
    repoPrefix: "profile-catalog-retry-",
    title: "Catalog retry",
  });
  let failCatalog = true;
  await page.routeWebSocket(daemonWsRoutePattern(), (socket) => {
    const server = socket.connectToServer();
    socket.onMessage((message) => server.send(message));
    server.onMessage((message) => {
      if (!failCatalog || typeof message !== "string") return socket.send(message);
      const envelope = JSON.parse(message);
      const type = envelope.message?.type;
      if (
        envelope.type === "session" &&
        (type === "get_providers_snapshot_response" || type === "providers_snapshot_update")
      ) {
        const payload = envelope.message.payload;
        delete payload.compactSnapshot;
        delete payload.snapshotHash;
        delete payload.notModified;
        payload.entries = [
          { provider: "mock", enabled: true, status: "error", error: "Catalog discovery failed" },
        ];
        return socket.send(JSON.stringify(envelope));
      }
      socket.send(message);
    });
  });
  try {
    await openAgentRoute(page, workspace);
    await expectComposerVisible(page);
    const row = profilePickerRow(page, { provider: "mock", profileId: medium.id });
    await openProfilePicker(page);
    await expect(row).toBeDisabled();
    failCatalog = false;
    await page.reload();
    await expectComposerVisible(page);
    await openProfilePicker(page);
    await expect(row).toBeEnabled({ timeout: 30_000 });
  } finally {
    await workspace.cleanup();
    await seed.restore();
  }
});

test("one saved profile is listed once across accounts and needs one that can run it", async ({
  page,
}) => {
  test.setTimeout(120_000);
  const client = await connectDaemonClient<DaemonClient>({
    clientIdPrefix: "profile-account-selection",
  });
  const model = {
    id: "shared-model",
    label: "Shared model",
    thinkingOptions: [{ id: "high", label: "High" }],
  };
  const account = (label: string, models: Array<typeof model>) => ({
    extends: "codex",
    label,
    enabled: true,
    command: ["node"],
    models,
  });
  await client.patchDaemonConfig({
    providers: {
      "profile-one": account("Account one", [model]),
      "profile-two": account("Account two", [model]),
      "profile-limited": account("Limited account", [{ ...model, thinkingOptions: [] }]),
    },
  });
  const seed = await seedAgentProfiles(
    [
      {
        id: "review",
        name: "Shared review",
        provider: "codex",
        model: "shared-model",
        thinkingOptionId: "high",
      },
    ],
    true,
  );
  const workspace = await seedMockAgentWorkspace({
    repoPrefix: "shared-profile-account-",
    title: "Shared profile account",
  });
  try {
    await openAgentRoute(page, workspace);
    await expectComposerVisible(page);
    await openProfilePicker(page);
    const row = profilePickerRow(page, { provider: "codex", profileId: "review" });
    await expect(row).toHaveCount(1);
    await expect(row).toBeEnabled();
    await client.patchDaemonConfig({ removeProviders: ["profile-one"] });
    await expect(row).toHaveCount(1);
    await expect(row).toBeEnabled();
    // Only the account without this reasoning level is left.
    await client.patchDaemonConfig({ removeProviders: ["profile-two"] });
    await expect(row).toBeDisabled({ timeout: 30_000 });
  } finally {
    await workspace.cleanup();
    await seed.restore();
    await client.patchDaemonConfig({
      removeProviders: ["profile-one", "profile-two", "profile-limited"],
    });
    await client.close();
  }
});

test("new workspace starts with the chosen profile", async ({ page }) => {
  test.setTimeout(120_000);
  const seed = await seedAgentProfiles([medium, ultra], true);
  const workspace = await seedWorkspace({ repoPrefix: "inline-profile-picker-" });
  const existing = new Set(
    (await workspace.client.fetchWorkspaces()).entries.map((entry) => entry.id),
  );
  try {
    await page.goto(`/new?serverId=${getServerId()}&projectId=${workspace.projectId}`);
    await chooseProfile(page, { provider: "mock", profileId: ultra.id });
    await expectRememberedProfile(page, { provider: "mock", profileId: ultra.id });
    await resizeAndSettle(page, { width: 390, height: 844 });
    await chooseProfile(page, { provider: "mock", profileId: medium.id });
    await page
      .getByRole("textbox", { name: "Message agent..." })
      .fill("Verify the selected workspace profile.");
    await page.getByTestId("workspace-create-submit").click();
    await expect(page).toHaveURL(/\/workspace\//, { timeout: 30_000 });
    await expect(page.getByTestId("agent-preset-selector")).toHaveAccessibleName(/Astra Medium/);
  } finally {
    // The new workspace is this test's own. An archive is refused while its thread is busy, so
    // keep asking until it is gone, then remove the project.
    await expect
      .poll(
        async () => {
          const { entries } = await workspace.client.fetchWorkspaces();
          const created = entries.filter((entry) => !existing.has(entry.id));
          for (const entry of created) {
            await workspace.client.archiveWorkspace(entry.id).catch(() => undefined);
          }
          return created.length;
        },
        { timeout: 45_000 },
      )
      .toBe(0);
    await workspace.cleanup();
    await seed.restore();
  }
});
