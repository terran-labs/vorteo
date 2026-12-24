import { groupInstallationProviders } from "../../src/screens/settings/shared-providers-model";
import { waitForSettingsConvergence } from "../support/helpers/settings-convergence";
import type { InstallationProvider } from "@getpaseo/protocol/installation-provider";
import { openSettings } from "../support/helpers/app";
import { completeInstallationSetupGuide } from "../support/helpers/installation-setup-guide";
import {
  openSettingsEnvironmentExceptions,
  revealSettingsLocation,
} from "../support/helpers/settings";
import { helperReviewFixture } from "../../src/execution-installation/helper-review.fixture";
import { NativeHelperJobSchema } from "@getpaseo/protocol/native-helper-maintenance";
import { MaintenanceServiceJobSchema } from "@getpaseo/protocol/maintenance-service";
import { FileBootstrapRequestJournal } from "../../../server/dist/server/server/execution-installation/coordinator-bootstrap-journal";
import {
  AgentCreateResponseSchema,
  AgentCreateFailedStatusPayloadSchema,
  AgentCreateRequestSchema,
  CreateAgentRequestMessageSchema,
} from "@getpaseo/protocol/messages";
import { InstallationProfilesSnapshotSchema } from "@getpaseo/protocol/execution-installation";
import { ProviderOverrideSchema } from "@getpaseo/protocol/provider-config";
import { InstallationSkillPackages } from "../../../server/src/server/execution-installation/settings/skill-packages";
import type { SkillFiles } from "../../../server/src/server/orchestration-skills/internal/inventory";
import { packageHash } from "../../../server/src/server/orchestration-skills/internal/inventory";
import { InstallationSettingsSnapshotSchema } from "@getpaseo/protocol/installation-settings";
import {
  buildHostAgentDetailRoute,
  buildHostWorkspaceOpenRoute,
} from "../../../app/src/utils/host-routes";
import { sidebarProjectForWorkspace } from "../support/helpers/workspace-ui";
import { expectComposerVisible, fillComposerDraft } from "../support/helpers/composer";
import { test as base, expect, type Page, type Request, type TestInfo } from "@playwright/test";
import {
  cp,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  writeFile,
  rm,
  rename,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { pathToFileURL } from "node:url";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { createServer, type Server } from "node:http";
import pino from "pino";
import {
  startIsolatedHostDaemon,
  type IsolatedHostDaemon,
} from "../support/helpers/isolated-host-daemon";
import { hashDaemonPassword } from "../../../server/src/server/auth";
// Keep the native coordinator in its Node build boundary. Expo's global
// environment declarations do not describe its protected subprocess environment.
import { createInstallationServer } from "../../../server/dist/server/server/execution-installation/server";
import {
  connectInstallationDaemon,
  createInstallationRestartExecutor,
} from "../../../server/src/server/execution-installation/daemon";
import {
  createInstallationProfiles,
  startProfileSynchronization,
} from "../../../server/dist/server/server/execution-installation/profiles/runtime";
import {
  createInstallationSettings,
  startSettingsReconciliation,
} from "../../../server/dist/server/server/execution-installation/settings/runtime";
import type { InstallationConfig } from "../../../server/src/server/execution-installation/config";
import { pluginRequirements } from "../support/helpers/plugin-fixture";
import { RestartJobSchema } from "@getpaseo/protocol/execution-installation";

// Measure the first document load in each fresh test context, including failures.
// This is browser load latency, not application readiness or later reload latency.
const test = base.extend<{ firstLoadTiming: void }>({
  // Seed the completed setup guide before any page exists, so the first load, reloads
  // and context.newPage() recovery pages all open without the guide covering Settings.
  context: async ({ context }, provideContext) => {
    await completeInstallationSetupGuide(context, {
      installationId: config.public.installationId,
      origin,
    });
    await provideContext(context);
  },
  firstLoadTiming: [
    async ({ page }, runTest, info) => {
      let startedAt: number | null = null;
      let documentPath: string | null = null;
      let loadMs: number | null = null;
      function onRequest(navigation: Request) {
        const isMainNavigation =
          navigation.isNavigationRequest() && navigation.frame() === page.mainFrame();
        if (startedAt !== null || !isMainNavigation) return;
        startedAt = performance.now();
        documentPath = new URL(navigation.url()).pathname;
      }
      function onLoad() {
        if (startedAt !== null && loadMs === null) loadMs = performance.now() - startedAt;
      }
      page.on("request", onRequest);
      page.once("load", onLoad);
      await runTest();
      page.off("request", onRequest);
      page.off("load", onLoad);
      await info.attach("first-load-timing", {
        body: JSON.stringify({ documentPath, loadMs }),
        contentType: "application/json",
      });
    },
    { auto: true },
  ],
});

async function openSystemPane(page: Page) {
  const restart = page
    .getByTestId("system-restart-host")
    .or(page.getByTestId("system-restart-container-daemon"))
    .filter({ visible: true });
  if (await restart.count()) {
    await page.keyboard.press("Escape");
    await expect(restart).toHaveCount(0);
  }
  // Use Settings' real section jump instead of rebooting the application for each review.
  if (!new URL(page.url()).pathname.startsWith("/settings")) await openSettings(page);
  await revealSettingsLocation(page, "system.overview");
  const pane = page.getByTestId("system-pane").filter({ visible: true });
  await expect(pane).toBeVisible();
  return pane;
}
async function openSystemRestart(page: Page, environment: "Host" | "Dev") {
  const pane = await openSystemPane(page);
  await pane.getByRole("button", { name: `${environment} actions`, exact: true }).click();
  await page.getByRole("menuitem", { name: "Restart…", exact: true }).click();
  return page.getByTestId(`system-restart-${environment === "Host" ? "host" : "container-daemon"}`);
}
async function openSystemDetails(page: Page, environment: "Host" | "Dev") {
  const pane = await openSystemPane(page);
  if (!(await pane.getByText(`${environment} details`, { exact: true }).isVisible()))
    await pane.getByRole("button", { name: environment, exact: true }).click();
  return pane.getByTestId(
    `system-installation-details-${environment === "Host" ? "host" : "container-daemon"}`,
  );
}

let claudeAuthorizationStarts = 0;
const helperInstallations: string[] = [];
const engineRecoveries: string[] = [];
let failEngineRecovery = false;
const helperFailures = new Set<string>();
const helperVerificationFailures = new Set<string>();
let root: string;
let origin: string;
let listener: Server;
let restartTimer: ReturnType<typeof setInterval>;
let config: InstallationConfig;
let historicalRestartId: string;
const stopReconciliation: (() => void)[] = [];
const sharedWorkflowId = "installation-browser-profile";
/** The sidebar's System button: plain while decisions wait, "needs attention" for a fault. */
const SYSTEM_WAITING = /^System(?: needs attention)? \(\d+\)$/;
const daemons: IsolatedHostDaemon[] = [];
const ownerPassword = "installation-browser-owner-password";
const guestToken = "installation-browser-guest-request-token";
const hostToken = "installation-browser-host-request-token";

function phoneUnlockButton(page: Page) {
  return page
    .getByRole("button", { name: /^Unlock / })
    .filter({ visible: true })
    .first();
}

async function openOwnerUnlock(page: Page) {
  await expect(
    page
      .getByTestId("installation-password")
      .or(page.getByTestId("installation-owner-unlock"))
      .or(page.getByTestId("owner-access-owner-unlock"))
      .or(phoneUnlockButton(page))
      .filter({ visible: true })
      .first(),
  ).toBeVisible();
  if (await page.getByTestId("installation-password").isVisible()) return;
  const lockControl = page
    .getByTestId("installation-owner-unlock")
    .or(page.getByTestId("owner-access-owner-unlock"))
    .filter({ visible: true })
    .first();
  if (await lockControl.isVisible()) {
    await lockControl.click();
    return;
  }
  // Phone Settings opens on a detail page without the sidebar lock control. There an owner
  // taps a locked card's Unlock button ("Unlock <section>"), which opens the same password sheet.
  await phoneUnlockButton(page).click();
}

async function connectReadyInstallationDaemon(kind: "host" | "container") {
  let client: Awaited<ReturnType<typeof connectInstallationDaemon>> | undefined;
  await expect
    .poll(
      async () => {
        try {
          client = await connectInstallationDaemon(config, kind);
          return true;
        } catch {
          return false;
        }
      },
      { timeout: 60_000 },
    )
    .toBe(true);
  if (!client) throw new Error("Isolated installation daemon did not become ready");
  return client;
}

async function request(route: string, token: string, body: unknown) {
  return fetch(`${origin}/api/installation/${route}`, {
    method: "POST",
    headers: {
      Origin: origin,
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(body),
  });
}

// Account selection applies its default. A different default makes an ignored profile click observable.
async function withAlternativeMockDefault(page: Page, run: () => Promise<void>) {
  const read = async () => {
    const response = await page.request.post(`${origin}/api/installation/owner/profiles/read`, {
      headers: { Origin: origin },
    });
    expect(response.ok()).toBe(true);
    return InstallationProfilesSnapshotSchema.parse(await response.json());
  };
  const before = await read();
  try {
    const seeded = await page.request.patch(`${origin}/api/installation/owner/profiles`, {
      headers: { Origin: origin },
      data: {
        expectedRevision: before.revision,
        providers: {
          ...before.providers,
          mock: {
            ...before.providers.mock,
            defaultWorkflowId: "selection-baseline",
            workflows: [
              {
                id: "selection-baseline",
                provider: "mock",
                name: "Selection baseline",
                model: "max-only-thinking-stream",
                modeId: "load-test",
              },
              ...before.providers.mock.workflows,
            ],
          },
        },
      },
    });
    expect(seeded.ok()).toBe(true);
    await run();
  } finally {
    const current = await read();
    const restored = await page.request.patch(`${origin}/api/installation/owner/profiles`, {
      headers: { Origin: origin },
      data: { expectedRevision: current.revision, providers: before.providers },
    });
    expect(restored.ok()).toBe(true);
  }
}

test.beforeAll(async () => {
  test.setTimeout(180_000);
  root = await realpath(await mkdtemp(path.join(tmpdir(), "vorteo-installation-browser-")));
  listener = await new Promise((resolve) => {
    const server = createServer();
    server.listen(0, "127.0.0.1", () => resolve(server));
  });
  const address = listener.address();
  if (!address || typeof address === "string") throw new Error("Missing installation test port");
  origin = `http://127.0.0.1:${address.port}`;
  for (const kind of ["container", "host"] as const) {
    const home = await mkdtemp(path.join(tmpdir(), `vorteo-${kind}-browser-`));
    await writeFile(
      path.join(home, "config.json"),
      JSON.stringify({
        daemon: { auth: { password: hashDaemonPassword(`${kind}-test-password`) } },
        agents: {
          providers: {
            mock: {
              label: "Shared fixture provider",
              installationAccountId: "b128cddd-930d-4765-bcae-bd0325d35c1d",
              env: { FIXTURE_LOCATION: kind },
            },
          },
        },
      }),
    );
    const personal = path.join(home, ".agents/skills", `${kind}-personal`);
    await mkdir(personal, { recursive: true });
    await writeFile(
      path.join(personal, "SKILL.md"),
      `---\nname: ${kind}-personal\ndescription: Shared fixture skill\n---\nfixture-content:${kind}\n`,
    );
    const clientConfig = path.join(root, `${kind}-client.json`);
    await writeFile(
      clientConfig,
      JSON.stringify({
        origin,
        token: kind === "host" ? hostToken : guestToken,
        kind: `${kind}-agent`,
      }),
      { mode: 0o600 },
    );
    daemons.push(
      await startIsolatedHostDaemon(`installation-${kind}-${randomUUID()}`, {
        paseoHome: home,
        compiled: kind === "host",
        environment: {
          NODE_ENV: "development",
          HOME: home,
          CODEX_HOME: path.join(home, ".codex"),
          CLAUDE_CONFIG_DIR: path.join(home, ".claude"),
          VORTEO_INSTALLATION_CLIENT_CONFIG: clientConfig,
          ...Object.fromEntries(
            Object.keys(process.env)
              .filter((key) => key.startsWith("PASEO_"))
              .map((key) => [key, undefined]),
          ),
        },
      }),
    );
  }
  const guest = daemons[0]!;
  const host = daemons[1]!;
  const hash = (value: string) => createHash("sha256").update(value).digest("hex");
  config = {
    public: {
      version: 1,
      installationId: randomUUID(),
      origin: "http://127.0.0.1:6770",
      environments: [
        {
          kind: "container",
          serverId: guest.serverId,
          endpoint: `127.0.0.1:${guest.port}`,
          useTls: false,
        },
        {
          kind: "host",
          serverId: host.serverId,
          endpoint: `127.0.0.1:${host.port}`,
          useTls: false,
        },
      ],
    },
    listenPort: 6770,
    webDistDir: path.resolve(__dirname, "../../../server/dist/server/web-ui"),
    stateDir: root,
    ownerPasswordFile: path.join(root, "owner-password"),
    ownerPasswordHash: hashDaemonPassword(ownerPassword),
    hostAgentTokenHash: hash(hostToken),
    containerAgentTokenHash: hash(guestToken),
    host: {
      endpoint: `127.0.0.1:${host.port}`,
      password: "host-test-password",
      launchdService: "gui/501/local.vorteo.test.host",
    },
    container: { endpoint: `127.0.0.1:${guest.port}`, password: "container-test-password" },
  };
  await writeFile(config.ownerPasswordFile!, ownerPassword, { mode: 0o600 });
  config.listenPort = address.port;
  config.public.origin = origin;
  historicalRestartId = randomUUID();
  await writeFile(
    path.join(root, "restart-jobs.json"),
    JSON.stringify([
      {
        id: historicalRestartId,
        revision: randomUUID(),
        target: "host",
        requestedBy: "host-agent",
        reason:
          "(AI Generated).\n\nRestart Host to enable protected workspaces that prevent accidental archiving.\n\nMaintenance requested six days ago",
        createdAt: "2020-01-01T00:00:00.000Z",
        expiresAt: "2020-01-01T00:30:00.000Z",
        status: "pending",
        detail: "Approval required",
      },
    ]),
    { mode: 0o600 },
  );
  const profiles = createInstallationProfiles(config);
  const settings = createInstallationSettings(config);
  const app = createInstallationServer(
    config,
    {
      ...createInstallationRestartExecutor(config),
      // The browser exercises real owner routes; native installation has separate acceptance.
      validateHelperPlan: async () => {},
      installHelper: async (job) => {
        helperInstallations.push(job.id);
        if (helperFailures.has(job.id)) throw new Error("Fixture helper readiness failed");
        return "Fixture helper verified";
      },
      verifyHelperRecovery: async (job) => {
        if (helperVerificationFailures.has(job.id))
          throw new Error("Fixture installed helper is not ready");
        return "Fixture recovery verified";
      },

      engineRecoveryPlan: () => "e".repeat(64),
      recoverEngine: async (job) => {
        engineRecoveries.push(job.id);
        if (failEngineRecovery)
          throw new Error("Fixture recovery remains unverified; inspect retained outcome");
        return "Fixture pinned containers and paused Factory custody verified";
      },
      supervisorPlan: () => "a".repeat(64),
      restartSupervisor: async () => {
        throw new Error("The UI fixture must not dispatch supervisor maintenance");
      },
    },
    pino({ level: "silent" }),
    profiles,
    settings,
    undefined,
    {
      // Authorization is inert here. Owner HTTP, the shared catalog and both daemons
      // remain real; these rendering checks do not claim live provider acceptance.
      read: () => ({
        login: { status: "idle" as const },
        connection: { connected: false, environments: [] },
      }),
      start: async () => {
        claudeAuthorizationStarts++;
        throw new Error("UI inspection must not start authorization");
      },
      submit: async () => {
        throw new Error("No provider authorization in this fixture");
      },
      cancel: async () => ({ status: "idle" as const }),
      signingIn: () => false,
      signOut: async () => {},
      reconcile: async () => {},
      dispose: async () => {},
    },
  );
  listener.on("request", app);
  restartTimer = setInterval(() => {
    void app.drainRestarts();
  }, 100);
  for (const kind of ["host", "container"] as const) {
    const client = await connectReadyInstallationDaemon(kind);
    try {
      const home = kind === "host" ? host.paseoHome : guest.paseoHome;
      const file = path.join(home, "config.json");
      const persisted = JSON.parse(await readFile(file, "utf8"));
      persisted.daemon.cors = { allowedOrigins: [origin] };
      await writeFile(file, JSON.stringify(persisted));
      await client.reloadDaemonConfig();
      expect((await client.getDaemonConfig()).config.cors?.allowedOrigins).toContain(origin);
      await client.patchDaemonConfig({ pluginsEnabled: true });
      const directory = path.join(root, `${kind}-plugin`);
      await mkdir(directory);
      await writeFile(
        path.join(directory, "paseo-plugin.json"),
        JSON.stringify({ id: `${kind}-authority-test`, requirements: pluginRequirements }),
      );
      await writeFile(
        path.join(directory, "index.client.ts"),
        `export default function() { globalThis.__installationPluginKinds = [...(globalThis.__installationPluginKinds ?? []), "${kind}"]; return () => {}; }`,
      );
      await client.installDirectoryPlugin(directory);
      expect(
        (await client.getPluginCatalog()).some(
          (plugin) => plugin.id === `${kind}-authority-test` && Boolean(plugin.clientBundle),
        ),
      ).toBe(true);
    } finally {
      await client.close();
    }
  }
  await profiles.synchronize();
  const initial = profiles.snapshot();
  if (!initial) throw new Error("Shared profiles did not initialize");
  await profiles.patch({
    expectedRevision: initial.revision,
    providers: {
      ...initial.providers,
      mock: {
        defaults: {},
        preferredModels: [],
        preferredThinkingOptions: [],
        defaultWorkflowId: null,
        workflows: [
          {
            id: "handoff",
            provider: "mock",
            name: "Browser handoff",
            model: "ten-second-stream",
            modeId: "load-test",
          },
        ],
      },
      codex: {
        defaults: {},
        preferredModels: [],
        preferredThinkingOptions: [],
        defaultWorkflowId: sharedWorkflowId,
        workflows: [
          { id: sharedWorkflowId, provider: "codex", name: "Installation browser profile" },
        ],
      },
    },
  });
  await profiles.synchronize();
  await settings.reconcile();
  const migrated = settings.snapshot();
  if (!migrated?.conflicts)
    throw new Error("Expected review of distinct fixture directory plugins");
  expect(migrated.conflicts.fields).toEqual(["plugins"]);
  const shared = migrated.conflicts.candidates[host.serverId];
  await settings.update({
    expectedRevision: migrated.revision,
    settings: {
      ...shared,
      resourceExclusions: {
        [host.serverId]: {
          terminalProfileIds: [],
          metadataProviderIds: [],
          pluginIds: ["container-authority-test"],
        },
        [guest.serverId]: {
          terminalProfileIds: [],
          metadataProviderIds: [],
          pluginIds: ["host-authority-test"],
        },
      },
    },
  });
  // Apply the final fixture revision before background polling and agent launches begin.
  const reconciled = await settings.reconcile();
  for (const serverId of [host.serverId, guest.serverId]) {
    expect(reconciled.sources[serverId]).toEqual({
      appliedRevision: reconciled.revision,
      pendingRevision: null,
      error: null,
    });
  }
  stopReconciliation.push(
    startProfileSynchronization(profiles, pino({ level: "silent" })),
    startSettingsReconciliation(settings, pino({ level: "silent" })),
  );
});

test.afterEach(async ({ browserName }, info) => {
  if (info.status === info.expectedStatus) return;
  for (const daemon of daemons) {
    await info.attach(`${browserName}-daemon-${daemon.serverId}`, {
      path: path.join(daemon.paseoHome, "daemon.log"),
      contentType: "text/plain",
    });
  }
});

test.afterAll(async () => {
  clearInterval(restartTimer);
  for (const stop of stopReconciliation) stop();
  for (const daemon of daemons.toReversed()) await daemon.close();
  if (listener) {
    const closed = new Promise<void>((resolve) => listener.close(() => resolve()));
    listener.closeAllConnections();
    await closed;
  }
  if (root) await rm(root, { recursive: true, force: true });
});

/** Expands a provider's details in place in the Accounts & profiles list. */
async function openProviderPage(page: Page, providerType: string) {
  await page.getByTestId(`provider-family-open-${providerType}`).click();
  await expect(page.getByTestId("provider-detail-connections")).toBeVisible();
}

/** Runs one item from a connection's actions menu; `null` targets the first connection. */
async function openConnectionAction(
  page: Page,
  accountId: string | null,
  item: "models" | "rename" | "access" | "keys-menu",
) {
  const menu = accountId
    ? page.getByTestId(`provider-connection-menu-${accountId}`)
    : page.locator('[data-testid^="provider-connection-menu-"]').first();
  await menu.click();
  const action = accountId
    ? page.getByTestId(`provider-connection-${item}-${accountId}`)
    : page.locator(`[data-testid^="provider-connection-${item}-"]`).first();
  await action.click();
}

test("owner maintenance queue shows cancellation failures and cancels the exact request", async ({
  page,
}, testInfo) => {
  const id = randomUUID();
  const job = MaintenanceServiceJobSchema.parse({
    id,
    revision: randomUUID(),
    target: "maintenance-controller",
    operation: "replacement",
    proposal: {
      id,
      installationId: config.public.installationId,
      requestedBy: "host-agent",
      target: "maintenance-controller",
      operation: "replacement",
      identitySha256: "a".repeat(64),
      planSha256: "b".repeat(64),
      repository: "https://example.test/maintenance",
      sourceCommit: "c".repeat(40),
      artifactSha256: "d".repeat(64),
      previous: null,
    },
    reason: "Review the replacement controller",
    createdAt: new Date().toISOString(),
    status: "pending",
    detail: "Awaiting independently verified native evidence.",
    evidence: [],
  });
  const journal = new FileBootstrapRequestJournal(root);
  journal.mutateLifecycle((jobs) => [...jobs, job], undefined);
  await page.goto(`${origin}/settings/general?installation=1`);
  await expect(page.getByTestId("maintenance-request-queue")).toHaveCount(0);
  await expect(page.getByTestId("installation-update-toasts")).not.toContainText(
    "controller or launcher maintenance requests",
  );
  await openOwnerUnlock(page);
  await page.getByTestId("installation-password").fill(ownerPassword);
  await page.getByTestId("installation-unlock").click();
  await openSystemDetails(page, "Host");
  const queue = page.getByTestId("maintenance-request-queue");
  const row = page.getByTestId(`maintenance-request-${id}`);
  await expect(queue).toBeVisible();
  await expect(row).toContainText(job.reason);
  await expect(row).toContainText("Requested");
  await expect(page.getByTestId("installation-update-toasts")).not.toContainText(
    "Controller maintenance",
  );
  if (testInfo.project.name === "desktop")
    await expect(
      page.getByTestId("settings-sidebar").getByTestId("installation-restart-banner"),
    ).toBeVisible();
  await page.route("**/api/installation/owner/maintenance-services/cancel", async (route) =>
    route.fulfill({
      status: 503,
      contentType: "application/json",
      body: JSON.stringify({ error: "Fixture cancellation unavailable" }),
    }),
  );
  await row.getByRole("button", { name: "Cancel maintenance" }).click();
  await expect(queue.getByRole("alert")).toContainText("Fixture cancellation unavailable");
  await expect(row.getByRole("button", { name: "Cancel maintenance" })).toBeDisabled();
  expect(journal.readLifecycle().find((item) => item.id === id)?.status).toBe("pending");
  await page.unroute("**/api/installation/owner/maintenance-services/cancel");
  await queue.getByRole("button", { name: "Refresh requests" }).click();
  await expect(queue.getByRole("alert")).toHaveCount(0);
  await expect(row.getByRole("button", { name: "Cancel maintenance" })).toBeEnabled();
  // Restart requests use one sidebar notice; no per-request alert floats over the queue.
  await expect(
    page
      .getByTestId("installation-update-toasts")
      .getByRole("alert")
      .filter({ hasText: "Restart Host to enable protected workspaces" }),
  ).toHaveCount(0);
  await queue.screenshot({ path: testInfo.outputPath("maintenance-request-queue.png") });
  await row.getByRole("button", { name: "Cancel maintenance" }).click();
  await expect(row).toContainText("Maintenance cancelled before dispatch.");
  await expect(row.getByRole("button", { name: "Cancel maintenance" })).toHaveCount(0);
  expect(journal.readLifecycle().find((item) => item.id === id)?.status).toBe("rejected");
});

test("welcome signs in with the owner password and restores both environments", async ({
  page,
}, testInfo) => {
  await page.goto(origin);
  await expect(page.getByText("Welcome to Vorteo", { exact: true })).toBeVisible();
  await expect(page.getByTestId("welcome-demo")).toBeVisible();
  await expect(page.getByTestId("installation-update-toasts")).toHaveCount(0);
  await expect(page.getByTestId("installation-update-toasts-toggle")).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Review restart", exact: true })).toHaveCount(0);
  const rain = page.getByTestId("welcome-rain");
  await page.emulateMedia({ reducedMotion: "no-preference" });
  await expect(rain).toHaveAttribute("data-motion", "falling");
  await page.emulateMedia({ reducedMotion: "reduce" });
  await expect(rain).toHaveAttribute("data-motion", "still");
  await page.emulateMedia({ reducedMotion: "no-preference" });
  await expect(rain).toHaveAttribute("data-motion", "falling");
  await page.emulateMedia({ reducedMotion: "reduce" });
  await expect(rain).toHaveAttribute("data-motion", "still");
  await page.screenshot({
    path: testInfo.outputPath("welcome-without-notices.png"),
    fullPage: true,
  });
  // The page belongs to a running installation: owner sign-in is inline, with no
  // dialog, and it never offers to create another installation.
  await expect(page.getByTestId("welcome-create-installation")).toHaveCount(0);
  await expect(page.getByTestId("welcome-direct-connection")).toHaveCount(0);
  await expect(page.getByRole("dialog")).toHaveCount(0);
  const form = page.getByTestId("installation-welcome");
  await expect(form).toBeVisible();
  await expect(form.getByText("Find your password", { exact: true })).toBeVisible();
  await page.context().grantPermissions(["clipboard-read", "clipboard-write"]);
  const copyCommand = form.getByTestId("installation-password-copy-command");
  // Observe transient feedback while the click is handled, before it can dismiss itself.
  await Promise.all([
    expect(page.getByTestId("installation-command-copied")).toContainText("Command copied"),
    form.getByTestId("installation-password-command").click(),
  ]);
  await expect(copyCommand).toHaveAccessibleName("Copy command");
  await expect(form.getByTestId("installation-password-command")).toHaveText(
    `pbcopy < '${path.join(root, "owner-password")}'`,
  );
  await expect(page.getByTestId("direct-host-input")).toHaveCount(0);
  await expect(page.getByTestId("welcome-remote-ssh")).toHaveCount(0);
  const password = page.getByRole("textbox", { name: "Owner password" });
  const connect = page.getByRole("button", { name: "Connect", exact: true });
  await expect(connect).toBeDisabled();
  if (testInfo.project.name === "phone") {
    // Wait for the sheet to settle and prove maintenance cannot intercept its fields.
    await expect(async () => {
      const covered = await password.evaluate((node) => {
        const box = node.getBoundingClientRect();
        return document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2) !== node;
      });
      expect(covered).toBe(false);
    }).toPass();
  }
  await page.screenshot({
    path: testInfo.outputPath("owner-welcome.png"),
    fullPage: true,
  });
  await password.fill("container-test-password");
  await connect.click();
  await expect(form.getByRole("alert")).toContainText("Incorrect owner password");
  await expect(connect).toBeEnabled();
  await password.fill(ownerPassword);
  await password.press("Enter");
  await expect(page).not.toHaveURL(/welcome/);
  await expect(
    page.getByTestId("installation-update-toasts").getByTestId("installation-restart-banner"),
  ).toHaveCount(0);
  await expect
    .poll(() =>
      page.evaluate(
        () => JSON.parse(localStorage.getItem("@paseo:daemon-registry") ?? "[]").length,
      ),
    )
    .toBe(2);
  // A valid owner cookie recovers connection registration after browser storage is cleared.
  await page.evaluate(() => localStorage.clear());
  await page.reload();
  await expect
    .poll(() =>
      page.evaluate(
        () => JSON.parse(localStorage.getItem("@paseo:daemon-registry") ?? "[]").length,
      ),
    )
    .toBe(2);
  await expect(page.getByTestId("installation-password")).not.toBeVisible();
  await openSettings(page);
  await revealSettingsLocation(page, "maintenance.installation");
  await expect(
    page.getByTestId("owner-access-lock").filter({ visible: true }).first(),
  ).toBeAttached();
  if (testInfo.project.name === "phone")
    await page.getByRole("button", { name: "Back", exact: true }).first().click();
  const notice = page
    .getByTestId("settings-sidebar")
    .filter({ visible: true })
    .getByTestId("installation-restart-banner");
  await expect(notice).toHaveAccessibleName(SYSTEM_WAITING);
});

test("unavailable coordinator maintenance shows its diagnosis without approval controls", async ({
  page,
}, info) => {
  test.skip(process.platform !== "darwin", "Coordinator maintenance requires native macOS Host");
  const hostId = config.public.environments.find((item) => item.kind === "host")!.serverId;
  const host = daemons.find((daemon) => daemon.serverId === hostId)!;
  const setupFile = path.join(root, "coordinator-bootstrap-runner.json");
  await writeFile(setupFile, "{}", { mode: 0o600 });
  try {
    await host.restart();
    const client = await connectReadyInstallationDaemon("host");
    try {
      const pid = (await client.getDaemonStatus()).pid;
      const sourceRoot = await realpath(path.resolve(__dirname, "../../../.."));
      const observed = JSON.parse(
        execFileSync(
          "/usr/bin/python3",
          [path.join(sourceRoot, "scripts/inspect-coordinator-process.py"), String(pid)],
          { encoding: "utf8" },
        ),
      );
      expect(
        JSON.parse(
          execFileSync(
            process.execPath,
            [
              "--input-type=module",
              "-e",
              `
          import { readFileSync } from "node:fs";
          import { pathToFileURL } from "node:url";
          const input = JSON.parse(readFileSync(0, "utf8"));
          const { verifyRenewalHostProcess } = await import(pathToFileURL(input.module).href);
          console.log(JSON.stringify(verifyRenewalHostProcess(input.identity)));
        `,
            ],
            {
              encoding: "utf8",
              input: JSON.stringify({
                module: path.join(
                  sourceRoot,
                  "packages/server/dist/server/server/execution-installation/coordinator-bootstrap-renewal.js",
                ),
                identity: {
                  observed,
                  pid,
                  node: await realpath(process.execPath),
                  root: sourceRoot,
                  uid: process.getuid!(),
                },
              }),
            },
          ),
        ),
      ).toEqual(observed);
      const features = client.getLastServerInfoMessage()!.features!;
      expect(features.coordinatorBootstrapReview).toBe(false);
      expect(features.coordinatorBootstrapUnavailableReason).toContain(
        "maintenance is unavailable",
      );
    } finally {
      await client.close();
    }
    await page.goto(origin);
    await page.getByRole("textbox", { name: "Owner password" }).fill(ownerPassword);
    await page.getByRole("button", { name: "Connect", exact: true }).click();
    await expect(page).not.toHaveURL(/welcome/);
    await page.goto(`${origin}/settings/general?installation=1`);
    const review = page.getByTestId("coordinator-bootstrap-review");
    await expect(review.getByRole("alert")).toContainText("maintenance is unavailable");
    await expect(review.getByRole("button", { name: "Refresh status" })).toBeVisible();
    await expect(review.getByRole("textbox")).toHaveCount(0);
    await expect(review.getByRole("button")).toHaveCount(1);
    await review.getByRole("button", { name: "Refresh status" }).click();
    await expect(review.getByRole("alert")).toContainText("maintenance is unavailable");
    await page.screenshot({ path: info.outputPath("maintenance-unavailable.png"), fullPage: true });
  } finally {
    await rm(setupFile);
    await host.restart();
  }
});

test("owner connects two environments, prepares host drafts, and approves a verified container restart", async ({
  page,
}, testInfo) => {
  test.setTimeout(240_000);
  await page.addInitScript(() => {
    if (!localStorage.getItem("paseo-drafts"))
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
  await page.goto(origin);
  await expect(page.getByTestId("installation-welcome")).toBeVisible();
  await expect(page).toHaveURL(/welcome/);
  await expect(page.getByTestId("direct-host-input")).toHaveCount(0);
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await page.screenshot({
    path: testInfo.outputPath("installation-owner-access.png"),
    fullPage: true,
  });
  await openOwnerUnlock(page);
  await page.getByTestId("installation-password").fill("incorrect");
  await page.getByTestId("installation-unlock").click();
  await expect(page.getByTestId("installation-welcome").getByRole("alert")).toContainText(
    "Incorrect owner password",
  );
  await openOwnerUnlock(page);
  await page.getByTestId("installation-password").fill(ownerPassword);
  await page.getByTestId("installation-unlock").click();
  await expect(page.getByTestId("installation-password")).not.toBeVisible();
  await expect
    .poll(() =>
      page.evaluate(
        () => JSON.parse(localStorage.getItem("@paseo:daemon-registry") ?? "[]").length,
      ),
    )
    .toBe(2);
  await expect
    .poll(() => page.evaluate(() => Reflect.get(globalThis, "__installationPluginKinds")))
    .toEqual(["host"]);
  await page.goto(`${origin}/settings/system?installation=1`);
  await expect(page.getByTestId("installation-password")).not.toBeVisible();
  await expect
    .poll(async () =>
      (
        await page.request.post(`${origin}/api/installation/owner/session`, {
          headers: { Origin: origin },
        })
      ).json(),
    )
    .toMatchObject({ authenticated: true });
  await expect(page.getByTestId("settings-vorton-mode")).toHaveCount(0);
  await expect(page.getByTestId("installation-controls-open")).toHaveCount(0);
  await expect(page.getByTestId("installation-panel")).toBeVisible();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await page
    .getByTestId("installation-panel")
    .screenshot({ path: testInfo.outputPath("installation-settings.png") });
  await expect(
    page.getByTestId("installation-panel").getByText("Unlocked", { exact: true }),
  ).toBeVisible();
  if (testInfo.project.name === "phone") {
    const lockBox = await page.getByTestId("installation-lock").boundingBox();
    expect(lockBox?.height).toBeGreaterThanOrEqual(44);
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1),
    ).toBe(true);
  }
  await openSystemRestart(page, "Host");
  const oldCard = page
    .locator('[data-testid^="restart-request-"]')
    .filter({ hasText: "Restart Host to enable protected workspaces" });
  let installationCard = page.getByTestId("system-restart-host");
  await expect(installationCard).toHaveCount(1);
  await expect(installationCard.locator('[data-testid^="restart-request-"]')).toHaveCount(1);
  await expect(page.getByTestId("installation-status-host")).toHaveCount(0);
  await expect(page.getByTestId("installation-status-container-daemon")).toHaveCount(0);
  await expect(oldCard).toContainText("Approval needed");
  await expect(oldCard).not.toContainText("Requests do not expire");
  await expect(oldCard).not.toContainText(historicalRestartId);
  await expect(oldCard).not.toContainText("host-agent");
  await expect(oldCard).not.toContainText("AI Generated");
  await expect(oldCard).not.toContainText("Maintenance requested six days ago");
  await oldCard.getByRole("button", { name: "Details", exact: true }).click();
  await expect(oldCard).toContainText("Maintenance requested six days ago");
  await oldCard.getByRole("button", { name: "Details", exact: true }).click();
  await oldCard.getByRole("button", { name: "Cancel", exact: true }).click();
  const hostDetails = await openSystemDetails(page, "Host");
  installationCard = hostDetails.getByTestId("installation-card");
  await hostDetails.getByTestId("restart-history-toggle").click();
  await expect(oldCard).toContainText("Rejected");
  await expect(installationCard.getByTestId("restart-history")).toContainText("Rejected");
  await installationCard.screenshot({ path: testInfo.outputPath("installation-history.png") });
  await page.getByTestId("restart-history-toggle").click();
  await page
    .getByTestId("installation-lock")
    .or(page.getByTestId("owner-access-lock"))
    .filter({ visible: true })
    .first()
    .click();
  await expect(
    page
      .getByTestId("owner-lock-badge")
      .filter({ visible: true })
      .first()
      .getByText("Locked", { exact: true }),
  ).toBeVisible();
  await expect(page.getByTestId("installation-status-host")).toHaveCount(0);
  await openOwnerUnlock(page);
  await expect(page.getByTestId("installation-password-file")).toHaveText(
    path.join(root, "owner-password"),
  );
  await openOwnerUnlock(page);
  await page.getByTestId("installation-password").fill(ownerPassword);
  await page.getByTestId("installation-unlock").click();
  await page.goto(`${origin}/settings/system`);
  await page
    .getByTestId("system-updates-row")
    .getByRole("button", { name: "Updates", exact: true })
    .click();
  await page.getByTestId("vorton-help-update").click();
  await expect(page).toHaveURL(new RegExp(`serverId=${daemons[1]!.serverId}`));
  const composer = page.getByRole("textbox", { name: "Message agent..." });
  await expect(composer).toHaveValue(/trusted native host environment/);
  await composer.fill("Review this update before making changes.");
  expect(
    await page.evaluate(
      () =>
        JSON.parse(localStorage.getItem("paseo-drafts") ?? "{}").state.drafts["new-workspace"].input
          .text,
    ),
  ).toBe("Keep my existing draft");
  await page.goBack();
  await page.getByTestId("system-advanced-toggle").click();
  await page.getByTestId("prepare-upstream-task").click();
  await expect(page).toHaveURL(new RegExp(`serverId=${daemons[1]!.serverId}`));
  await expect(composer).toHaveValue(/weekly upstream synchronization/);
  const native = await connectInstallationDaemon(config, "host");
  try {
    expect((await native.fetchAgents()).entries).toEqual([]);
  } finally {
    await native.close();
  }

  expect((await request("container-agents", guestToken, { operation: "list" })).status).toBe(403);
  const delegated = await request("container-agents", hostToken, { operation: "workspaces" });
  expect(delegated.status).toBe(200);
  expect(await delegated.json()).toMatchObject({
    environment: "container",
    serverId: daemons[0]!.serverId,
  });
  const activity = await connectInstallationDaemon(config, "container");
  const directory = path.join(root, "restart-blocker");
  await mkdir(directory);
  const { workspace } = await activity.createWorkspace({
    source: { kind: "directory", path: directory },
  });
  if (!workspace) throw new Error("Missing restart test workspace");
  const blocker = await activity.createAgent({
    config: {
      provider: "mock",
      cwd: directory,
      title: "Finish before restart",
      model: "thirty-minute-stream",
    },
    workspaceId: workspace.id,
    initialPrompt: "Exercise the idle restart queue",
  });
  await expect
    .poll(async () => (await activity.fetchAgent({ agentId: blocker.id }))?.agent.status)
    .toBe("running");
  const beforePid = (await activity.getDaemonStatus()).pid;
  const job = RestartJobSchema.parse(
    await (
      await request("restart-requests", guestToken, {
        target: "container-daemon",
        reason:
          "The owner requested another restart. The previous request was cancelled. Host already restarted. Dev remains on an older version; this request activates protected workspace controls. It does not reload the coordinator.",
      })
    ).json(),
  );
  expect(
    (
      await request(`owner/restarts/${job.id}/decision`, guestToken, {
        revision: job.revision,
        decision: "approve",
      })
    ).status,
  ).toBe(401);
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await page.goto(`${origin}/settings/system?installation=1`);
  await page
    .getByTestId("installation-lock")
    .or(page.getByTestId("owner-access-lock"))
    .filter({ visible: true })
    .first()
    .click();
  await page.goto(`${origin}/settings/general?installation=1&restart=${job.id}`);
  await openOwnerUnlock(page);
  await expect(page.getByTestId("installation-password")).toBeVisible();
  await expect(page.getByTestId(`restart-queue-${job.id}`)).toHaveCount(0);
  await openOwnerUnlock(page);
  await page.getByTestId("installation-password").fill(ownerPassword);
  await page.getByTestId("installation-unlock").click();
  await expect(page.getByTestId(`restart-queue-${job.id}`)).toBeInViewport();
  const unchanged = await fetch(`${origin}/api/installation/restart-requests/${job.id}`, {
    headers: { Authorization: `Bearer ${guestToken}` },
  }).then((response) => response.json());
  expect(unchanged.status).toBe("pending");
  await expect(page.getByTestId(`restart-request-${job.id}`)).toContainText("Approval needed");
  const card = page.getByTestId(`restart-request-${job.id}`);
  await expect(card).toContainText("Approval needed");
  page.on("dialog", () => {
    throw new Error("Installation controls must not open browser dialogs");
  });
  await expect(card.getByRole("button")).toHaveText([
    "Details",
    "Restart when idle",
    "Finish turns and restart",
    "Cancel",
  ]);
  await expect(card).not.toContainText(blocker.id);
  await expect(card.getByRole("button", { name: "Details", exact: true })).toHaveCount(1);
  await card.screenshot({ path: testInfo.outputPath("installation-inline-review.png") });
  await page.getByTestId(`restart-queue-${job.id}`).click();
  await expect(card).toContainText("Queued until idle");
  await card.getByRole("button", { name: "Details", exact: true }).click();
  await expect(card).toContainText("Waiting 0h");
  expect((await activity.getDaemonStatus()).pid).toBe(beforePid);
  const queuedDetails = await openSystemDetails(page, "Dev");
  await expect(queuedDetails.getByTestId(`restart-request-${job.id}`)).toContainText(
    "Queued until idle",
  );
  await expect(queuedDetails.getByTestId(`restart-request-${job.id}`)).not.toContainText(
    blocker.id,
  );
  const banner = page.getByTestId("installation-restart-banner").filter({ visible: true });
  expect(await banner.count()).toBeLessThanOrEqual(1);
  await page.screenshot({ path: testInfo.outputPath("restart-queued-system.png"), fullPage: true });
  await page.reload();
  await page.getByRole("button", { name: "Dev", exact: true }).click();
  await expect(page.getByTestId(`restart-request-${job.id}`)).toContainText("Queued until idle");
  await activity.cancelAgent(blocker.id);
  await activity.close();
  await expect(queuedDetails.getByTestId(`restart-request-${job.id}`)).toHaveCount(0, {
    timeout: 150_000,
  });
  await queuedDetails.getByTestId("restart-history-toggle").click();
  await expect(card).toContainText("Restarted");
  const completedRestart = await fetch(`${origin}/api/installation/restart-requests/${job.id}`, {
    headers: { Authorization: `Bearer ${guestToken}` },
  }).then((response) => response.json());
  expect(completedRestart.detail).toContain("environment identity verified");
  await expect(card).not.toContainText("environment identity verified");
  await expect(page.getByRole("button", { name: "All restart requests", exact: true })).toHaveCount(
    0,
  );
  await expect(card).not.toContainText("environment identity verified");
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await page.screenshot({ path: testInfo.outputPath("installation-controls.png"), fullPage: true });
});

test("one System notice links pending requests to reviews and queued work stays in System", async ({
  page,
}, testInfo) => {
  test.setTimeout(180_000);
  const width = testInfo.project.name === "phone" ? 390 : 1440;
  await page.setViewportSize({ width, height: 600 });
  await page.goto(`${origin}/settings/general?installation=1`);
  await openOwnerUnlock(page);
  await page.getByTestId("installation-password").fill(ownerPassword);
  await page.getByTestId("installation-unlock").click();
  const pending = RestartJobSchema.array().parse(
    await (await request("owner/restarts/query", ownerPassword, {})).json(),
  );
  for (const job of pending.filter((entry) => entry.status === "pending")) {
    await request(`owner/restarts/${job.id}/decision`, ownerPassword, {
      revision: job.revision,
      decision: "reject",
    });
  }
  const clients: Awaited<ReturnType<typeof connectInstallationDaemon>>[] = [];
  const blockers: { client: (typeof clients)[number]; id: string }[] = [];
  const jobs: string[] = [];
  try {
    for (const kind of ["container", "host"] as const) {
      const client = await connectReadyInstallationDaemon(kind);
      clients.push(client);
      const directory = path.join(root, `banner-${kind}`);
      await mkdir(directory, { recursive: true });
      const { workspace } = await client.createWorkspace({
        source: { kind: "directory", path: directory },
      });
      if (!workspace) throw new Error("Missing banner fixture workspace");
      const createBlocker = () =>
        client.createAgent({
          config: {
            provider: "mock",
            cwd: directory,
            title: "Keep the banner fixture queued",
            model: "thirty-minute-stream",
          },
          workspaceId: workspace.id,
          initialPrompt: "Keep this isolated restart queued during the scroll check",
        });
      // The coordinator may finish its initial settings sync during admission.
      // This exact guard rejects before agent creation, so one retry is safe.
      const blocker = await createBlocker().catch((error: unknown) => {
        if (
          !(error instanceof Error) ||
          error.message !==
            "Local account or settings bindings changed during launch. Retry with the current configuration."
        )
          throw error;
        return createBlocker();
      });
      blockers.push({ client, id: blocker.id });
      await expect
        .poll(async () => (await client.fetchAgent({ agentId: blocker.id }))?.agent.status)
        .toBe("running");
      const target = kind === "host" ? "host" : "container-daemon";
      const job = RestartJobSchema.parse(
        await (
          await request("restart-requests", guestToken, {
            target,
            reason:
              "Activate the prepared daemon update while preserving active work and shared installation settings.",
          })
        ).json(),
      );
      jobs.push(job.id);
      if (jobs.length === 1) {
        if (testInfo.project.name === "phone")
          await page.getByRole("button", { name: "Back", exact: true }).first().click();
        const notice = page
          .getByTestId("settings-sidebar")
          .filter({ visible: true })
          .getByTestId("installation-restart-banner");
        await expect(notice).toHaveCount(1);
        await expect(notice).toHaveAccessibleName(SYSTEM_WAITING);
        await expect(page.getByTestId("installation-update-toasts")).not.toContainText(job.reason);
        await notice.click();
        await expect(page).toHaveURL(/\/settings\/system$/);
        const afterOpen = RestartJobSchema.parse(
          await (
            await fetch(`${origin}/api/installation/restart-requests/${job.id}`, {
              headers: { Authorization: `Bearer ${guestToken}` },
            })
          ).json(),
        );
        expect(afterOpen.status).toBe("pending");
      }
      const response = await request(`owner/restarts/${job.id}/decision`, ownerPassword, {
        revision: job.revision,
        decision: "approve-when-idle",
      });
      expect(response.status).toBe(200);
    }
    if (testInfo.project.name === "phone")
      await page.getByRole("button", { name: "Back", exact: true }).first().click();
    const sidebar = page.getByTestId("settings-sidebar").filter({ visible: true });
    const notice = sidebar.getByTestId("installation-restart-banner");
    expect(await notice.count()).toBeLessThanOrEqual(1);
    await expect(sidebar.locator('[data-testid^="restart-notice-"]')).toHaveCount(0);
    await page.goto(`${origin}/settings/system`);
    const pane = page.getByTestId("system-pane").filter({ visible: true });
    await expect(pane.getByText("Updating", { exact: true })).toHaveCount(2);
    const reviewId = jobs[1]!;
    const controls = await openSystemRestart(page, "Host");
    await controls.getByRole("button", { name: "Cancel", exact: true }).click();
    await expect
      .poll(
        async () =>
          RestartJobSchema.parse(
            await (
              await fetch(`${origin}/api/installation/restart-requests/${reviewId}`, {
                headers: { Authorization: `Bearer ${guestToken}` },
              })
            ).json(),
          ).status,
      )
      .toMatch(/cancelled|rejected/);
    await page.keyboard.press("Escape");
    const details = await openSystemDetails(page, "Dev");
    await expect(details.getByTestId(`restart-request-${jobs[0]}`)).toContainText(
      "Queued until idle",
    );
  } finally {
    for (const id of jobs) {
      const response = await fetch(`${origin}/api/installation/restart-requests/${id}`, {
        headers: { Authorization: `Bearer ${guestToken}` },
      });
      const job = RestartJobSchema.parse(await response.json());
      await request(`owner/restarts/${id}/decision`, ownerPassword, {
        revision: job.revision,
        decision: "cancel",
      });
    }
    for (const { client, id } of blockers) await client.cancelAgent(id);
    for (const client of clients) await client.close();
  }
});

test("delegated requests read as handled by the delegate, with Cancel instead of an approval toast", async ({
  page,
}, testInfo) => {
  test.skip(testInfo.project.name === "phone", "Sidebar placement uses the desktop sidebar.");
  test.setTimeout(120_000);
  await page.setViewportSize({ width: 1440, height: 700 });
  const delegation = path.join(root, "owner-delegation.json");
  await writeFile(
    delegation,
    JSON.stringify({
      version: 1,
      delegatedRequesterPrefixes: ["Nova "],
      hostUpdateServiceRestart: false,
    }),
  );
  await page.goto(`${origin}/settings/general?installation=1`);
  await openOwnerUnlock(page);
  await page.getByTestId("installation-password").fill(ownerPassword);
  await page.getByTestId("installation-unlock").click();
  const pending = RestartJobSchema.array().parse(
    await (await request("owner/restarts/query", ownerPassword, {})).json(),
  );
  for (const job of pending.filter((entry) => entry.status === "pending")) {
    await request(`owner/restarts/${job.id}/decision`, ownerPassword, {
      revision: job.revision,
      decision: "reject",
    });
  }
  const read = async (id: string) =>
    RestartJobSchema.parse(
      await (
        await fetch(`${origin}/api/installation/restart-requests/${id}`, {
          headers: { Authorization: `Bearer ${hostToken}` },
        })
      ).json(),
    );
  let jobId: string | null = null;
  try {
    const job = RestartJobSchema.parse(
      await (
        await request("restart-requests", hostToken, {
          target: "host",
          reason: "Routine Host maintenance prepared and verified by Nova.",
          requester: "Nova integration",
        })
      ).json(),
    );
    jobId = job.id;
    const sidebar = page.getByTestId("settings-sidebar").filter({ visible: true });
    const notice = sidebar.getByTestId("installation-restart-banner");
    await expect(notice).toHaveCount(1);
    await expect(notice).toHaveAccessibleName(SYSTEM_WAITING);
    await expect(page.getByTestId("installation-update-toasts")).not.toContainText(job.reason);
    const details = await openSystemDetails(page, "Host");
    const card = details.getByTestId(`restart-request-${job.id}`);
    await expect(card).toContainText("Being handled by Nova integration");
    await expect(card).toContainText("Routine Host maintenance prepared and verified by Nova.");
    const controls = await openSystemRestart(page, "Host");
    await expect(controls.getByRole("button", { name: "Cancel", exact: true })).toBeVisible();
    await controls.getByRole("button", { name: "Cancel", exact: true }).click();
    await expect.poll(async () => (await read(job.id)).status).toBe("rejected");
  } finally {
    await rm(delegation, { force: true });
    if (jobId) {
      const job = await read(jobId);
      if (job.status === "pending" || job.status === "approved")
        await request(`owner/restarts/${jobId}/decision`, ownerPassword, {
          revision: job.revision,
          decision: job.status === "pending" ? "reject" : "cancel",
        });
    }
  }
});

test("force restart requires an approved queue and operator escalation", async ({
  page,
}, testInfo) => {
  test.setTimeout(180_000);
  await page.clock.install();
  const client = await connectInstallationDaemon(config, "container");
  const directory = path.join(root, "simple-restart-controls");
  await mkdir(directory);
  const { workspace } = await client.createWorkspace({
    source: { kind: "directory", path: directory },
  });
  if (!workspace) throw new Error("Missing restart workspace");
  const createBlocker = () =>
    client.createAgent({
      config: {
        provider: "mock",
        cwd: directory,
        title: "Private task title",
        model: "thirty-minute-stream",
      },
      workspaceId: workspace.id,
      initialPrompt: "Wait for restart test",
    });
  // Settings sync can reject admission before creating an agent, so one exact retry is safe.
  const blocker = await createBlocker().catch((error: unknown) => {
    if (
      !(error instanceof Error) ||
      error.message !==
        "Local account or settings bindings changed during launch. Retry with the current configuration."
    )
      throw error;
    return createBlocker();
  });
  try {
    await expect
      .poll(async () => (await client.fetchAgent({ agentId: blocker.id }))?.agent.status)
      .toBe("running");
    const host = RestartJobSchema.parse(
      await (
        await request("restart-requests", hostToken, {
          target: "host",
          reason: "Activate host changes.",
        })
      ).json(),
    );
    const dev = RestartJobSchema.parse(
      await (
        await request("restart-requests", guestToken, {
          target: "container-daemon",
          reason: "Activate dev changes.",
        })
      ).json(),
    );
    await page.goto(`${origin}/settings/general?installation=1&restart=${dev.id}`);
    await openOwnerUnlock(page);
    await page.getByTestId("installation-password").fill(ownerPassword);
    await page.getByTestId("installation-unlock").click();
    const card = page.getByTestId(`restart-request-${dev.id}`);
    const hostCard = page.getByTestId(`restart-request-${host.id}`);
    await expect(card).toBeVisible();
    // Explanation hit targets have no text and are separate from the labelled restart actions.
    await expect(card.getByRole("button").filter({ hasText: /\S/ })).toHaveText([
      "Details",
      "Restart when idle",
      "Finish turns and restart",
      "Cancel",
    ]);
    await openSystemRestart(page, "Host");
    await expect(hostCard.getByRole("button").filter({ hasText: /\S/ })).toHaveText([
      "Details",
      "Restart when idle",
      "Finish turns and restart",
      "Cancel",
    ]);
    await page.goto(`${origin}/settings/system?restart=${dev.id}`);
    await expect(card).not.toContainText(blocker.id);
    await expect(card).not.toContainText("Private task title");
    await expect(
      page.getByRole("button", { name: "All restart requests", exact: true }),
    ).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Force restart now", exact: true })).toHaveCount(
      0,
    );
    await expect(
      page.getByRole("button", { name: "Restart appears stuck", exact: true }),
    ).toHaveCount(0);
    await card.screenshot({ path: testInfo.outputPath("restart-pending.png") });
    await card.getByRole("button", { name: "Restart when idle", exact: true }).click();
    await expect(card.getByTestId(`restart-force-${dev.id}`)).toHaveCount(0);
    await page.clock.fastForward(60_001);
    await expect(card.getByRole("button").filter({ hasText: /\S/ })).toHaveText([
      "Details",
      "Cancel",
      "Force restart now",
    ]);
    const banner = page.getByTestId("installation-restart-banner").filter({ visible: true });
    // Compact navigation hides the sidebar until opened.
    if (await banner.count()) {
      await expect(banner).toHaveAccessibleName(SYSTEM_WAITING);
      await expect(
        banner.getByRole("button", { name: "Force restart now", exact: true }),
      ).toHaveCount(0);
    }
    await expect(card.getByTestId(`restart-force-${dev.id}`)).toBeVisible();
    page.once("dialog", (dialog) => dialog.dismiss());
    await card.getByTestId(`restart-force-${dev.id}`).click();
    await expect(card).toContainText("Queued until idle");
    await card.screenshot({ path: testInfo.outputPath("restart-queued.png") });
    await card.getByRole("button", { name: "Cancel", exact: true }).click();
    await expect(card).toContainText("Rejected");
    await openSystemRestart(page, "Host");
    await hostCard.getByRole("button", { name: "Cancel", exact: true }).click();
    await expect(hostCard).toHaveCount(0);
    expect((await client.fetchAgent({ agentId: blocker.id }))?.agent.status).toBe("running");
    const retry = RestartJobSchema.parse(
      await (
        await request("restart-requests", guestToken, {
          target: "container-daemon",
          reason: "Activate combined updates.",
        })
      ).json(),
    );
    await page.goto(`${origin}/settings/general?installation=1&restart=${retry.id}`);
    const retryCard = page.getByTestId(`restart-request-${retry.id}`);
    await page.clock.setSystemTime(new Date());
    page.once("dialog", (dialog) => dialog.accept());
    await retryCard.getByRole("button", { name: "Finish turns and restart", exact: true }).click();
    await expect(retryCard).toContainText("Finishing current turns");
    await expect(retryCard.getByRole("button").filter({ hasText: /\S/ })).toHaveText([
      "Details",
      "Cancel",
    ]);
    await expect(retryCard.getByTestId(`restart-force-${retry.id}`)).toHaveCount(0);
    await page.clock.fastForward(60_001);
    page.once("dialog", (dialog) => dialog.accept());
    await retryCard.getByRole("button", { name: "Force restart now", exact: true }).click();
    await expect(retryCard).toContainText("Restarted", { timeout: 150_000 });
    const replacement = await connectReadyInstallationDaemon("container");
    try {
      await expect
        .poll(async () => (await replacement.fetchAgent({ agentId: blocker.id }))?.agent.status)
        .toBe("running");
      await replacement.cancelAgent(blocker.id);
    } finally {
      await replacement.close();
    }
  } finally {
    await client.close();
  }
});

test("restart links keep rejected and missing requests separate from a pending approval", async ({
  page,
}) => {
  const historical = RestartJobSchema.array()
    .parse(await (await request("owner/restarts/query", ownerPassword, {})).json())
    .find((job) => job.id === historicalRestartId);
  if (!historical) throw new Error("Missing historical restart fixture");
  if (historical.status === "pending") {
    await request(`owner/restarts/${historical.id}/decision`, ownerPassword, {
      revision: historical.revision,
      decision: "reject",
    });
  }
  const pending = RestartJobSchema.parse(
    await (
      await request("restart-requests", hostToken, {
        target: "host",
        reason: "Unrelated pending maintenance",
      })
    ).json(),
  );
  await page.goto(`${origin}/settings/general?installation=1&restart=${historicalRestartId}`);
  await expect(page.getByTestId("system-pane").filter({ visible: true })).toBeVisible();
  await expect(page.getByTestId("settings-vorton-mode")).toHaveCount(0);
  await openOwnerUnlock(page);
  await page.getByTestId("installation-password").fill(ownerPassword);
  await page.getByTestId("installation-unlock").click();
  await expect(page.getByTestId(`restart-request-${historicalRestartId}`)).toContainText(
    "Rejected",
  );
  await expect(page.getByTestId(`restart-request-${pending.id}`)).toBeVisible();
  await expect(page.getByTestId(`restart-confirm-${historicalRestartId}`)).toHaveCount(0);
  const historyRegion = page.getByTestId("restart-history-content");
  await expect(historyRegion.getByTestId(`restart-request-${historicalRestartId}`)).toBeVisible();
  await expect(historyRegion).toHaveCSS("border-top-width", "0px");
  await expect(historyRegion.getByTestId(`restart-request-${historicalRestartId}`)).toHaveCSS(
    "border-top-width",
    "0px",
  );
  const historyColor = await historyRegion.evaluate(
    (node) => getComputedStyle(node).backgroundColor,
  );
  expect(historyColor).not.toBe("rgba(0, 0, 0, 0)");
  await page.getByTestId("installation-sharing-toggle").click();
  const sharingRegion = page.getByTestId("installation-sharing-content");
  await expect(sharingRegion).toBeVisible();
  await expect(sharingRegion).toHaveCSS("background-color", historyColor);
  await expect(sharingRegion).toHaveCSS("border-top-width", "0px");

  await page.goto(`${origin}/settings/general?installation=1&restart=${randomUUID()}`);
  await expect(
    page.getByText("This restart request is no longer available.", { exact: true }),
  ).toBeVisible();
  await expect(page.getByTestId(`restart-request-${pending.id}`)).toBeVisible();
  await page.goto(`${origin}/settings/general?installation=1&restart=${pending.id}`);
  await expect(page.getByTestId(`restart-queue-${pending.id}`)).toBeInViewport();
  await page.reload();
  await expect(page.getByTestId(`restart-queue-${pending.id}`)).toBeInViewport();
  await expect(page.getByTestId("settings-vorton-mode")).toHaveCount(0);
  const unchanged = await fetch(`${origin}/api/installation/restart-requests/${pending.id}`, {
    headers: { Authorization: `Bearer ${hostToken}` },
  }).then((response) => response.json());
  expect(unchanged.status).toBe("pending");
});

for (const kind of ["host", "container"] as const) {
  test(`finish current turns can be cancelled and resumes work after a verified ${kind} restart`, async ({
    page,
  }, testInfo) => {
    test.setTimeout(180_000);
    const restartTarget = kind === "host" ? "host" : "container-daemon";
    await page.goto(`${origin}/settings/general?installation=1`);
    await openOwnerUnlock(page);
    await page.getByTestId("installation-password").fill(ownerPassword);
    await page.getByTestId("installation-unlock").click();
    const client = await connectInstallationDaemon(config, kind);
    const directory = path.join(root, "finish-current-turn");
    await mkdir(directory, { recursive: true });
    const { workspace } = await client.createWorkspace({
      source: { kind: "directory", path: directory },
    });
    if (!workspace) throw new Error("Missing workspace");
    try {
      const blocker = await client.createAgent({
        config: {
          provider: "mock",
          cwd: directory,
          title: "Saving current work",
          model: "one-minute-stream",
        },
        workspaceId: workspace.id,
        initialPrompt: "Complete this turn normally before restart.",
      });
      await expect
        .poll(async () => (await client.fetchAgent({ agentId: blocker.id }))?.agent.status)
        .toBe("running");
      const pid = (await client.getDaemonStatus()).pid;
      const job = RestartJobSchema.parse(
        await (
          await request("restart-requests", guestToken, {
            target: restartTarget,
            reason: "Restart Dev to activate shared settings after saving current work.",
          })
        ).json(),
      );
      await page.goto(`${origin}/settings/general?installation=1&restart=${job.id}`);
      const card = page.getByTestId(`restart-request-${job.id}`);
      expect(
        (
          await request(`owner/restarts/${job.id}/decision`, guestToken, {
            revision: job.revision,
            decision: "finish-current-turns",
          })
        ).status,
      ).toBe(401);
      page.once("dialog", (dialog) => dialog.accept());
      await page.getByTestId(`restart-finish-${job.id}`).click();
      await expect(card).toContainText("Finishing current turns");
      await expect(card).not.toContainText("Saving current work");
      await expect(card.getByRole("button")).toHaveText(["Details", "Cancel"]);
      await expect(card.getByTestId(`restart-force-${job.id}`)).toHaveCount(0);
      await expect(client.sendMessage(blocker.id, "Do not start this new task.")).rejects.toThrow();
      expect((await client.getDaemonStatus()).pid).toBe(pid);
      await card.screenshot({ path: testInfo.outputPath("finish-current-turns.png") });
      await card.getByRole("button", { name: "Cancel", exact: true }).click();
      await expect(card).toContainText("Rejected");
      const cancelled = RestartJobSchema.parse(
        await (
          await fetch(`${origin}/api/installation/restart-requests/${job.id}`, {
            headers: { Authorization: `Bearer ${guestToken}` },
          })
        ).json(),
      );
      await request(`owner/restarts/${job.id}/decision`, ownerPassword, {
        revision: cancelled.revision,
        decision: "request-again",
      });
      await expect(
        page.getByRole("button", { name: "All restart requests", exact: true }),
      ).toHaveCount(0);
      const response = await request(
        "owner/restarts/query?gracefulRestarts=1&idleRestarts=1",
        ownerPassword,
        {},
      );
      const retry = RestartJobSchema.array()
        .parse(await response.json())
        .find((item) => item.target === restartTarget && item.status === "pending");
      if (!retry) throw new Error("Missing fresh pending request");
      expect(retry.id).not.toBe(job.id);
      await page.goto(`${origin}/settings/system?restart=${retry.id}`);
      page.once("dialog", (dialog) => dialog.accept());
      await page.getByTestId(`restart-finish-${retry.id}`).click();

      const retryCard = page.getByTestId(`restart-request-${retry.id}`);
      await expect(retryCard).toContainText("Finishing current turns");
      // The real mock-provider turn ends naturally; this test never cancels it.
      await page.goto(`${origin}/settings/general?installation=1&restart=${retry.id}`);
      await expect(page.getByTestId(`restart-request-${retry.id}`)).toContainText("Restarted", {
        timeout: 100_000,
      });
      await client.close();
      const replacement = await connectReadyInstallationDaemon(kind);
      try {
        expect((await replacement.getDaemonStatus()).pid).not.toBe(pid);
        await expect
          .poll(async () => (await replacement.fetchAgent({ agentId: blocker.id }))?.agent.status)
          .toBe("running");
        await expect
          .poll(async () => (await replacement.readMessageQueue(blocker.id)).snapshot?.items.length)
          .toBe(0);
        await replacement.cancelAgent(blocker.id);
      } finally {
        await replacement.close();
      }
    } finally {
      await client.close();
    }
  });
}

async function verifyCrossEnvironmentWorkspaceMove(input: {
  page: Page;
  testInfo: TestInfo;
  sourceClient: Awaited<ReturnType<typeof connectInstallationDaemon>>;
  destinationClient: Awaited<ReturnType<typeof connectInstallationDaemon>>;
  destinationServerId: string;
  workspaceId: string;
  directory: string;
}) {
  const { page, sourceClient, destinationClient, workspaceId, directory, testInfo } = input;
  const targetPath = path.join(root, "Any project");
  await mkdir(targetPath, { recursive: true });
  execFileSync("git", ["init", targetPath]);
  execFileSync("git", [
    "-C",
    targetPath,
    "remote",
    "add",
    "origin",
    "https://github.com/example/any-project.git",
  ]);
  await sourceClient.createWorkspace({ source: { kind: "directory", path: targetPath } });
  const target = (await sourceClient.listProjects()).projects.find(
    (project) => project.projectRootPath === targetPath,
  )!;
  await destinationClient.createAgent({
    config: { provider: "mock", cwd: directory, title: "Another retained chat" },
    workspaceId,
  });
  const chatIds = async () =>
    (await destinationClient.fetchAgents()).entries
      .filter(({ agent }) => agent.workspaceId === workspaceId)
      .map(({ agent }) => agent.id)
      .sort();
  const before = await chatIds();
  expect(before).toHaveLength(2);
  if (testInfo.project.name === "phone")
    await page.getByRole("button", { name: "Open menu", exact: true }).click();
  const key = `${input.destinationServerId}:${workspaceId}`;
  const row = page.getByTestId(`sidebar-workspace-row-${key}`);
  await expect(row).toBeVisible();
  if (testInfo.project.name === "phone") {
    await row.tap();
    await page
      .getByTestId(`workspace-deck-entry-${key}`)
      .getByTestId("workspace-header-menu-trigger")
      .filter({ visible: true })
      .tap();
    await page.getByTestId("workspace-header-move-project").tap();
  } else {
    await row.hover();
    await page.getByTestId(`sidebar-workspace-kebab-${key}`).click();
    await page.getByTestId(`sidebar-workspace-menu-move-project-${key}`).click();
  }
  await page.getByTestId("project-move-project").click();
  await page.getByText(target.projectDisplayName, { exact: true }).last().click();
  await page.screenshot({ path: testInfo.outputPath("workspace-move-review.png"), fullPage: true });
  await page.getByTestId("project-move-confirm").click();
  await expect(page.getByTestId("project-move-modal")).toHaveCount(0);
  if (testInfo.project.name === "phone")
    await page.getByRole("button", { name: "Open menu", exact: true }).click();
  const targetRowId = `sidebar-project-row-${target.projectKey}`;
  await expect.poll(() => sidebarProjectForWorkspace(row)).toBe(targetRowId);
  const moved = (await destinationClient.fetchWorkspaces()).entries.find(
    (item) => item.id === workspaceId,
  )!;
  expect(moved.workspaceDirectory).toBe(directory);
  expect(moved.projectMembership).toEqual({
    key: target.projectKey,
    name: target.projectDisplayName,
  });
  expect(await chatIds()).toEqual(before);
  await page.reload();
  await expectComposerVisible(page, { timeout: 60_000 });
  if (testInfo.project.name === "phone")
    await page.getByRole("button", { name: "Open menu", exact: true }).click();
  await expect(row).toBeVisible();
  await expect.poll(() => sidebarProjectForWorkspace(row)).toBe(targetRowId);
  expect(
    (await destinationClient.fetchWorkspaces()).entries.find((item) => item.id === workspaceId)
      ?.projectMembership,
  ).toEqual(moved.projectMembership);
}

for (const destinationMode of ["existing", "new"] as const) {
  const sourceKind = destinationMode === "new" ? "container" : "host";
  const destinationKind = destinationMode === "new" ? "host" : "container";
  const sourceIndex = destinationMode === "new" ? 0 : 1;
  const destinationIndex = destinationMode === "new" ? 1 : 0;
  test(`environment profile selection keeps its project with ${destinationMode === "existing" ? "an existing" : "a new"} destination directory`, async ({
    page,
  }, testInfo) => {
    const sourceServerId = daemons[sourceIndex]!.serverId;
    const destinationServerId = daemons[destinationIndex]!.serverId;
    const sourcePath = path.join(root, `${sourceKind}-${destinationMode}-workspace`);
    const destinationPath = path.join(root, `${destinationKind}-${destinationMode}-workspace`);
    const sourceClient = await connectInstallationDaemon(config, sourceKind);
    const destinationClient = await connectInstallationDaemon(config, destinationKind);
    try {
      for (const kind of [sourceKind, destinationKind]) {
        const directory = path.join(root, `${kind}-${destinationMode}-workspace`);
        await mkdir(directory, { recursive: true });
        execFileSync("git", ["init", directory]);
        execFileSync("git", [
          "-C",
          directory,
          "remote",
          "add",
          "origin",
          `https://github.com/example/${destinationMode === "new" ? kind : "shared"}-${destinationMode}.git`,
        ]);
      }
      const { workspace: sourceWorkspace } = await sourceClient.createWorkspace({
        source: { kind: "directory", path: sourcePath },
        title: "Source workspace",
      });
      const destinationWorkspace =
        destinationMode === "existing"
          ? (
              await destinationClient.createWorkspace({
                source: { kind: "directory", path: destinationPath },
                title: "Destination workspace",
              })
            ).workspace
          : null;
      if (!sourceWorkspace) throw new Error("Missing source workspace");
      const source = await sourceClient.createAgent({
        config: {
          provider: "mock",
          model: "e2e-fast-stream",
          modeId: "load-test",
          cwd: sourcePath,
          title: "Environment handoff",
        },
        workspaceId: sourceWorkspace.id,
        initialPrompt: "Remember the cross environment handoff acceptance task.",
      });
      await expect
        .poll(async () => (await sourceClient.fetchAgent(source.id))?.agent.status)
        .toBe("idle");
      await page.goto(origin);
      await openOwnerUnlock(page);
      await page.getByTestId("installation-password").fill(ownerPassword);
      await page.getByTestId("installation-unlock").click();
      await expect(page.getByTestId("installation-password")).not.toBeVisible();
      await page.goto(
        `${origin}${buildHostAgentDetailRoute(sourceServerId, source.id, sourceWorkspace.id)}`,
      );
      await expectComposerVisible(page, { timeout: 60_000 });
      // Compact layouts unmount the sidebar while the handoff sheet is open.
      if (testInfo.project.name === "phone")
        await page.getByRole("button", { name: "Open menu", exact: true }).click();
      const currentProject = (await sourceClient.listProjects()).projects.find(
        (project) => project.projectRootPath === sourcePath,
      )!;
      const projectName = await page
        .getByTestId(`sidebar-project-row-${currentProject.projectKey}`)
        .evaluate((element) => element.closest('[role="group"]')?.getAttribute("aria-label"));
      expect(projectName).toBeTruthy();
      if (testInfo.project.name === "phone") await page.getByTestId("sidebar-collapse").click();
      await expect(page.getByTestId("agent-preset-selector")).toBeVisible();
      await page.getByTestId("agent-preset-selector").click();
      if (testInfo.project.name === "phone")
        await page.getByTestId("preset-section-environment").click();
      const picker = page.getByTestId("account-preset-menu").filter({ visible: true });
      await expect(
        picker
          .getByTestId(`preset-environment-${daemons[1]!.serverId}`)
          .getByTestId("execution-environment-host-icon"),
      ).toBeVisible();
      await expect(
        picker
          .getByTestId(`preset-environment-${daemons[0]!.serverId}`)
          .getByTestId("execution-environment-container-icon"),
      ).toBeVisible();
      await page.getByTestId(`preset-environment-${destinationServerId}`).click();
      await page.getByTestId("preset-account-mock").click();
      await page.getByRole("button", { name: "Browser handoff", exact: true }).click();
      await expect(
        picker
          .getByTestId(`execution-environment-${destinationKind}-icon`)
          .first()
          .locator("svg")
          .first(),
      ).toBeVisible();
      await page.screenshot({
        path: testInfo.outputPath("profile-environment-cards.png"),
        fullPage: true,
      });
      await page.getByTestId("preset-use-profile").click();
      await expect(page.getByTestId("preset-handoff-modal")).toBeVisible();
      await expect(page.getByTestId("preset-destination-project")).toHaveCount(0);
      await expect(page.getByTestId("preset-destination-add-project")).toHaveCount(0);
      await page
        .getByTestId("preset-handoff-context")
        .fill("Continue this task in the same project. Preserve the original chat.");
      const directory = page.getByTestId("preset-destination-directory");
      if (destinationMode === "existing") {
        await directory.fill(destinationPath);
      } else {
        await directory.fill(path.join(root, "does-not-exist"));
        await page.getByTestId("preset-handoff-confirm").click();
        await expect(
          page.getByRole("alert").filter({ hasText: "Directory not found:" }),
        ).toBeVisible();
        await directory.fill(destinationPath);
      }
      await expect(page.getByTestId("preset-handoff-confirm")).toBeEnabled();
      await page.screenshot({
        path: testInfo.outputPath("environment-handoff-review.png"),
        fullPage: true,
      });
      await page.getByTestId("preset-handoff-confirm").click();
      await expect(page.getByTestId("preset-handoff-modal")).not.toBeVisible();
      await expect
        .poll(
          async () =>
            (await destinationClient.fetchAgents()).entries.filter(
              ({ agent }) => agent.labels?.["paseo:continued-from"] === source.id,
            ).length,
        )
        .toBe(1);
      const successor = (await destinationClient.fetchAgents()).entries.find(
        ({ agent }) => agent.labels?.["paseo:continued-from"] === source.id,
      )!.agent;
      expect(successor.cwd).toBe(destinationPath);
      if (destinationWorkspace) expect(successor.workspaceId).not.toBe(destinationWorkspace.id);
      const sourceProject = (await sourceClient.listProjects()).projects.find(
        (project) => project.projectRootPath === sourcePath,
      )!;
      const destinationProject = (await destinationClient.listProjects()).projects.find(
        (project) => project.projectRootPath === destinationPath,
      )!;
      if (destinationMode === "new")
        expect(destinationProject.projectKey).not.toBe(sourceProject.projectKey);
      const workspaces = (await destinationClient.fetchWorkspaces()).entries.filter(
        (workspace) => workspace.projectId === destinationProject.projectId,
      );
      expect(workspaces).toHaveLength(destinationWorkspace ? 2 : 1);
      expect(
        workspaces.find((workspace) => workspace.id === successor.workspaceId)?.projectMembership,
      ).toEqual({ key: sourceProject.projectKey, name: projectName });
      expect(successor.labels?.["paseo:continued-from-server"]).toBe(sourceServerId);
      expect((await sourceClient.fetchAgent(source.id))?.agent.cwd).toBe(sourcePath);
      await expect(page).toHaveURL(new RegExp(`/h/${destinationServerId}/workspace/`));
      if (destinationMode === "new")
        await verifyCrossEnvironmentWorkspaceMove({
          page,
          testInfo,
          sourceClient,
          destinationClient,
          destinationServerId,
          workspaceId: successor.workspaceId!,
          directory: destinationPath,
        });
    } finally {
      await sourceClient.close();
      await destinationClient.close();
    }
  });
}

test("shared profile editor renders cross-environment model compatibility", async ({
  page,
}, info) => {
  if (info.project.name === "desktop") await page.setViewportSize({ width: 1440, height: 1000 });
  await page.route("**/*", (route) => {
    const url = new URL(route.request().url());
    return url.hostname === "127.0.0.1" || url.hostname === "localhost"
      ? route.continue()
      : route.abort();
  });
  let unknownDevCatalog = false;
  let nonselectableDevModel = false;
  const observedCatalogs = new Set<string>();
  const savedAliasId = "compatibility-saved-alias";
  const creationError = "Synthetic alias launch captured without running a provider";
  const capturedCreates: {
    environment: string;
    config: ReturnType<typeof AgentCreateRequestSchema.parse>["config"];
  }[] = [];
  await page.routeWebSocket(/\/ws(?:\?|$)/, (socket) => {
    const host = new URL(socket.url()).port === String(daemons[1]!.port);
    // Match the installation's canonical bindings; synthetic models still differ by environment.
    const provider = "claude";
    const server = socket.connectToServer();
    socket.onMessage((message) => {
      if (typeof message === "string") {
        const envelope = JSON.parse(message);
        const createRequest = envelope.message;
        if (
          envelope.type === "session" &&
          (createRequest?.type === "agent.create.request" ||
            createRequest?.type === "create_agent_request")
        ) {
          const parsedCreate =
            createRequest.type === "agent.create.request"
              ? AgentCreateRequestSchema.parse(createRequest)
              : CreateAgentRequestMessageSchema.parse(createRequest);
          capturedCreates.push({
            environment: host ? "host" : "container",
            config: parsedCreate.config,
          });
          const response =
            createRequest.type === "agent.create.request"
              ? AgentCreateResponseSchema.parse({
                  type: "agent.create.response",
                  payload: {
                    requestId: createRequest.requestId,
                    agent: null,
                    error: creationError,
                  },
                })
              : {
                  type: "status",
                  payload: AgentCreateFailedStatusPayloadSchema.parse({
                    status: "agent_create_failed",
                    requestId: createRequest.requestId,
                    error: creationError,
                  }),
                };
          socket.send(JSON.stringify({ ...envelope, message: response }));
          return; // Never forward synthetic Claude creation to a real daemon/provider.
        }
      }
      server.send(message);
    });
    server.onMessage((message) => {
      if (typeof message !== "string") return socket.send(message);
      const envelope = JSON.parse(message);
      if (envelope.type !== "session") return socket.send(message);
      const { type, payload } = envelope.message;
      if (payload?.config?.providers) {
        payload.config.providers[provider] = {
          ...payload.config.providers[provider],
          enabled: true,
        };
      }
      if (type === "get_providers_snapshot_response" || type === "providers_snapshot_update") {
        observedCatalogs.add(host ? "host" : "container");
        delete payload.compactSnapshot;
        delete payload.snapshotHash;
        delete payload.notModified;
        payload.entries = [
          {
            provider,
            enabled: true,
            label: host ? "Fixture Host Claude" : "Fixture Dev Claude",
            status: !host && unknownDevCatalog ? "error" : "ready",
            ...(!host && unknownDevCatalog
              ? { error: "Synthetic catalog unavailable" }
              : {
                  defaultModeId: "default",
                  modes: [{ id: "default", label: "Always Ask" }],
                  models: host
                    ? [
                        {
                          provider,
                          id: "host-only-opus",
                          label: "Host-only Opus",
                          isDefault: true,
                        },
                        { provider, id: "host-opus", label: "Common Opus", aliases: ["opus"] },
                      ]
                    : [
                        {
                          provider,
                          id: "dev-opus",
                          label: "Common Opus",
                          aliases: ["host-opus", "opus"],
                          isSelectable: !nonselectableDevModel,
                          isDefault: true,
                        },
                      ],
                }),
          },
        ];
      }
      socket.send(JSON.stringify(envelope));
    });
  });
  await page.goto(origin);
  await openOwnerUnlock(page);
  await page.getByTestId("installation-password").fill(ownerPassword);
  await page.getByTestId("installation-unlock").click();
  await expect(page.getByTestId("installation-password")).not.toBeVisible();
  const readProfiles = async () => {
    const response = await page.request.post(`${origin}/api/installation/owner/profiles/read`, {
      headers: { Origin: origin },
    });
    expect(response.ok()).toBe(true);
    return response.json();
  };
  const before = await readProfiles();
  const pickerProjects: { kind: "host" | "container"; projectId: string }[] = [];
  try {
    const seeded = await page.request.patch(`${origin}/api/installation/owner/profiles`, {
      headers: { Origin: origin },
      data: {
        expectedRevision: before.revision,
        providers: {
          ...before.providers,
          claude: {
            defaults: {},
            preferredModels: [],
            preferredThinkingOptions: [],
            defaultWorkflowId: "compatibility-baseline",
            workflows: [
              {
                id: "compatibility-baseline",
                provider: "claude",
                name: "Compatibility baseline",
                model: "opus",
                modeId: "default",
              },
              {
                id: savedAliasId,
                provider: "claude",
                name: "Saved alias",
                model: "opus",
                modeId: "default",
              },
            ],
          },
        },
      },
    });
    expect(seeded.ok()).toBe(true);
    await page.goto(`${origin}/settings/accounts/claude`);
    const settings = page.getByTestId("settings-scroll-page").filter({ visible: true });
    const dialog = page.getByTestId("agent-profile-page").filter({ visible: true });
    const model = dialog.getByTestId("agent-profile-model-trigger");
    const modelField = dialog.getByTestId("agent-profile-model-field");
    const capture = async (name: string) => {
      await modelField.scrollIntoViewIfNeeded();
      await page.screenshot({ path: info.outputPath(`${name}.png`) });
    };
    await expect(settings.getByTestId(`agent-profile-edit-${savedAliasId}`)).toBeVisible();
    await settings.getByRole("button", { name: "Add profile", exact: true }).click();
    await expect(dialog).toBeVisible();
    await expect(model).toContainText("Common Opus");
    await expect(dialog).not.toContainText("does not support this model");
    await expect(dialog).not.toContainText("compatibility is unknown");
    expect([...observedCatalogs].sort()).toEqual(["container", "host"]);
    await capture("common-default");

    await model.click();
    await page.getByText("Host-only Opus", { exact: true }).last().click();
    await expect(page.getByText("host-only-opus", { exact: true })).toHaveCount(0);
    await expect(model).toContainText("Host-only Opus");
    await expect(
      modelField.getByText("Dev container does not support this model.", { exact: true }),
    ).toBeVisible();
    await capture("explicit-incompatible");
    await dialog.getByRole("textbox", { name: "Name", exact: true }).fill("Explicit incompatible");
    await page.getByTestId("agent-profile-save-button").click();
    await expect(dialog).not.toBeVisible();
    const saved = await readProfiles();
    const incompatible = saved.providers.claude.workflows.find(
      (profile: { name: string }) => profile.name === "Explicit incompatible",
    );
    expect(incompatible.model).toBe("host-only-opus");
    expect(incompatible.excludedEnvironments ?? []).toEqual([]);
    await settings.getByTestId(`agent-profile-edit-${incompatible.id}`).click();
    await expect(model).toContainText("Host-only Opus");
    await expect(
      modelField.getByText("Dev container does not support this model.", { exact: true }),
    ).toBeVisible();
    await capture("saved-incompatible");
    await page.getByTestId("agent-profile-cancel-button").click();
    await expect(dialog).not.toBeVisible();

    await settings.getByTestId(`agent-profile-edit-${savedAliasId}`).click();
    await expect(model).toHaveText("opus");
    await expect(dialog).not.toContainText("does not support this model");
    await expect(dialog).not.toContainText("compatibility is unknown");
    await capture("saved-alias");
    await dialog.getByRole("textbox", { name: "Name", exact: true }).fill("Saved alias reviewed");
    await page.getByTestId("agent-profile-save-button").click();
    await expect(dialog).not.toBeVisible();
    const aliasSaved = await readProfiles();
    expect(
      aliasSaved.providers.claude.workflows.find(
        (profile: { id: string }) => profile.id === savedAliasId,
      ),
    ).toMatchObject({ model: "opus", modeId: "default" });

    const aliasRow = settings.getByTestId(`agent-profile-row-${savedAliasId}`);
    await expect(aliasRow).not.toContainText("is not offered by this account");
    await aliasRow.scrollIntoViewIfNeeded();
    await page.screenshot({ path: info.outputPath("valid-alias-list.png") });

    unknownDevCatalog = true;
    await page.reload();
    // The section address survives reload; the provider's local expansion does not.
    const providerDetails = settings.getByTestId("provider-family-open-claude");
    await expect(providerDetails).toHaveAttribute("aria-expanded", "false");
    await providerDetails.click();
    await expect(providerDetails).toHaveAttribute("aria-expanded", "true");
    await settings.getByTestId(`agent-profile-edit-${incompatible.id}`).click();
    // An unavailable source catalog may only supply the saved literal reference.
    await expect(model).toHaveText(/^(Host-only Opus|host-only-opus)$/);
    await expect(
      modelField.getByText("Dev container model compatibility is unknown.", { exact: true }),
    ).toBeVisible();
    await expect(dialog).not.toContainText("does not support this model");
    await capture("unknown-included-catalog");
    unknownDevCatalog = false;
    const profileRow = page.getByTestId(`preset-row-shared-profile/claude/${savedAliasId}`);
    const pickerRoutes = new Map<string, string>();
    for (const [index, kind] of [
      [1, "host"],
      [0, "container"],
    ] as const) {
      const client = await connectReadyInstallationDaemon(kind);
      try {
        const directory = path.join(daemons[index]!.paseoHome, "alias-picker-project");
        await mkdir(directory, { recursive: true });
        const created = await client.createWorkspace({
          source: { kind: "directory", path: directory },
          title: "Alias picker fixture",
        });
        if (!created.workspace) throw new Error("Missing isolated alias workspace");
        pickerProjects.push({ kind, projectId: created.workspace.projectId });
        pickerRoutes.set(
          kind,
          `${origin}${buildHostWorkspaceOpenRoute(daemons[index]!.serverId, created.workspace.id, "draft:alias-picker")}`,
        );
      } finally {
        await client.close();
      }
      await page.goto(pickerRoutes.get(kind)!);
      await expectComposerVisible(page, { timeout: 60_000 });
      await expect(page.getByTestId("new-workspace-profile-selector")).toBeVisible();
      if (info.project.name === "phone") await page.getByTestId("preset-section-account").click();
      await page.getByTestId("preset-account-claude").click();
      if (info.project.name === "phone")
        await expect(page.getByTestId("preset-section-profile")).toHaveAttribute(
          "aria-label",
          "3. Profile: Compatibility baseline",
        );
      await expect(profileRow).toBeVisible();
      await profileRow.click();
      if (info.project.name === "phone")
        await expect(page.getByTestId("preset-section-profile")).toHaveAttribute(
          "aria-label",
          "3. Profile: Saved alias reviewed",
        );
      await fillComposerDraft(page, "Verify saved alias launch selection.");
      const send = page.getByRole("button", { name: "Send message", exact: true });
      await expect(send).toBeEnabled();
      const beforeCreate = capturedCreates.length;
      await send.click();
      await expect.poll(() => capturedCreates.length).toBe(beforeCreate + 1);
      expect(capturedCreates[beforeCreate]).toMatchObject({
        environment: kind,
        config: {
          provider: "claude",
          profileId: `shared-profile/claude/${savedAliasId}`,
          model: kind === "host" ? "host-opus" : "dev-opus",
        },
      });
      // Profile launches let the daemon resolve the saved permissions without a draft override.
      expect(capturedCreates[beforeCreate]!.config).not.toHaveProperty("modeId");
      await expect(page.getByText(creationError, { exact: true }).first()).toBeVisible();
      // The intercepted request returned before server.send; the existing workspace has no agents.
      const verify = await connectReadyInstallationDaemon(kind);
      try {
        expect(
          (await verify.fetchAgents()).entries.filter(({ agent }) =>
            agent.cwd.endsWith("alias-picker-project"),
          ),
        ).toHaveLength(0);
      } finally {
        await verify.close();
      }
      await expect(
        page.getByText("The selected account is unavailable. Choose another account.", {
          exact: true,
        }),
      ).toHaveCount(0);
      await page.screenshot({ path: info.outputPath(`valid-alias-${kind}-picker.png`) });
    }
    nonselectableDevModel = true;
    await page.goto(pickerRoutes.get("container")!);
    await expectComposerVisible(page, { timeout: 60_000 });
    await expect(page.getByTestId("new-workspace-profile-selector")).toBeVisible();
    if (info.project.name === "phone") await page.getByTestId("preset-section-account").click();
    await page.getByTestId("preset-account-claude").click();
    await expect(profileRow).toHaveCount(0);
    await page.screenshot({ path: info.outputPath("nonselectable-alias-dev-picker.png") });

    await info.attach("catalog-compatibility-evidence", {
      contentType: "application/json",
      body: JSON.stringify(
        {
          viewport: page.viewportSize(),
          localProviders: ["claude", "claude"],
          commonReference: "host-opus",
          devCanonicalModel: "dev-opus",
          devAliases: ["host-opus", "opus"],
          savedExplicitModel: incompatible.model,
          savedAlias: "opus",
          exclusions: incompatible.excludedEnvironments ?? [],
        },
        null,
        2,
      ),
    });
  } finally {
    // Playwright closes this test's page/context and its WebSocket routes after teardown.
    const current = await readProfiles();
    const restored = await page.request.patch(`${origin}/api/installation/owner/profiles`, {
      headers: { Origin: origin },
      data: { expectedRevision: current.revision, providers: before.providers },
    });
    expect(restored.ok()).toBe(true);
    for (const project of pickerProjects) {
      const client = await connectReadyInstallationDaemon(project.kind);
      try {
        await client.removeProject(project.projectId);
      } finally {
        await client.close();
      }
    }
  }
});

test("profile edits remain shared while environment exclusions change availability", async ({
  page,
}) => {
  // This case edits shared profiles without launching Codex. Report an installed fake catalog
  // through this test's browser connection instead of changing either daemon's CLI command.
  await page.routeWebSocket(/\/ws(?:\?|$)/, (socket) => {
    const server = socket.connectToServer();
    socket.onMessage((message) => server.send(message));
    server.onMessage((message) => {
      if (typeof message !== "string") return socket.send(message);
      const envelope = JSON.parse(message);
      if (envelope.type !== "session") return socket.send(message);
      const { type, payload } = envelope.message;
      if (payload?.config?.providers)
        payload.config.providers.codex = { ...payload.config.providers.codex, enabled: true };
      if (type === "get_providers_snapshot_response" || type === "providers_snapshot_update") {
        delete payload.compactSnapshot;
        delete payload.snapshotHash;
        delete payload.notModified;
        payload.entries = [
          {
            provider: "codex",
            enabled: true,
            status: "ready",
            label: "Fixture Codex",
            defaultModeId: "default",
            modes: [{ id: "default", label: "Default" }],
            models: [
              { provider: "codex", id: "fixture-model", label: "Fixture model", isDefault: true },
            ],
          },
        ];
      }
      socket.send(JSON.stringify(envelope));
    });
  });
  await page.goto(origin);
  await openOwnerUnlock(page);
  await page.getByTestId("installation-password").fill(ownerPassword);
  await page.getByTestId("installation-unlock").click();
  await expect(page.getByTestId("installation-password")).not.toBeVisible();
  const readProfiles = async () => {
    const response = await page.request.post(`${origin}/api/installation/owner/profiles/read`, {
      headers: { Origin: origin },
    });
    expect(response.ok()).toBe(true);
    return response.json();
  };
  const before = await readProfiles();
  // Settings has no environment switches any more; set the exclusion as an older version left it.
  const setExcluded = async (excludedEnvironments: string[]) => {
    const { revision, providers } = await readProfiles();
    const workflows = providers.codex.workflows.map((workflow: { id: string }) =>
      workflow.id === sharedWorkflowId ? { ...workflow, excludedEnvironments } : workflow,
    );
    const response = await page.request.patch(`${origin}/api/installation/owner/profiles`, {
      headers: { Origin: origin },
      data: {
        expectedRevision: revision,
        providers: { ...providers, codex: { ...providers.codex, workflows } },
      },
    });
    expect(response.ok()).toBe(true);
  };
  await setExcluded(["container"]);
  // An installation's profiles are edited in Settings > Profiles since #1122.
  await page.goto(`${origin}/settings/profiles`);
  await expect(page.getByTestId("settings-host-picker")).toHaveCount(0);
  const edit = page.getByTestId(`profile-library-row-shared-profile/codex/${sharedWorkflowId}`);
  await expect(edit).toHaveCount(1);
  const name = page.getByRole("textbox", { name: "Agent profile name", exact: true });
  await edit.click();
  await name.fill("Shared everywhere with one exception");
  const response = page.waitForResponse(`${origin}/api/installation/owner/profiles/library`);
  await page.getByTestId("profile-library-save").click();
  expect((await response).ok()).toBe(true);
  const saved = await readProfiles();
  expect(saved.providers.codex.workflows).toContainEqual(
    expect.objectContaining({
      id: sharedWorkflowId,
      name: "Shared everywhere with one exception",
      excludedEnvironments: ["container"],
    }),
  );
  const stale = await page.request.patch(`${origin}/api/installation/owner/profiles`, {
    headers: { Origin: origin },
    data: { expectedRevision: before.revision, providers: before.providers },
  });
  expect(stale.status()).toBe(409);
  for (const kind of ["host", "container"] as const) {
    const client = await connectReadyInstallationDaemon(kind);
    try {
      await expect
        .poll(
          async () =>
            (await client.getDaemonConfig()).config.sharedProviderPreferences?.providers.codex
              ?.workflows,
        )
        .toEqual(saved.providers.codex.workflows);
    } finally {
      await client.close();
    }
  }
  await page.reload();
  await edit.click();
  await expect(name).toHaveValue("Shared everywhere with one exception");
  await setExcluded([]);
  const restored = await readProfiles();
  expect(
    restored.providers.codex.workflows.find(
      (workflow: { id: string }) => workflow.id === sharedWorkflowId,
    ).excludedEnvironments,
  ).toEqual([]);
});

test("shared instructions save once while daemons reject divergent edits and retain local paths", async ({
  page,
}) => {
  test.setTimeout(300_000);
  const savedInstructions = "Shared instructions from the installation editor";
  await page.goto(origin);
  await openOwnerUnlock(page);
  await page.getByTestId("installation-password").fill(ownerPassword);
  await page.getByTestId("installation-unlock").click();
  await expect(page.getByTestId("installation-password")).not.toBeVisible();
  await page.goto(`${origin}/settings/agents`);
  await page.getByTestId("host-page-append-system-prompt-edit").click();
  await page.getByTestId("host-page-append-system-prompt-input").fill(savedInstructions);
  const saveResponse = page.waitForResponse(
    (response) =>
      response.url() === `${origin}/api/installation/owner/settings` &&
      response.request().method() === "PATCH" &&
      response.request().postDataJSON()?.settings?.appendSystemPrompt === savedInstructions,
  );
  await page.getByTestId("host-page-append-system-prompt-save").click();
  const response = await saveResponse;
  expect(response.ok()).toBe(true);
  const saved = InstallationSettingsSnapshotSchema.parse(await response.json());
  await expect(page.getByTestId("host-page-append-system-prompt-sheet")).not.toBeVisible();
  await waitForSettingsConvergence({
    read: async () =>
      InstallationSettingsSnapshotSchema.parse(
        await (
          await page.request.post(`${origin}/api/installation/owner/settings/read`, {
            headers: { Origin: origin },
            data: {},
          })
        ).json(),
      ),
    poll: expect.poll,
    minimumRevision: saved.revision,
    appendSystemPrompt: savedInstructions,
    serverIds: config.public.environments.map((environment) => environment.serverId),
    timeout: 120_000,
  });
  for (const kind of ["host", "container"] as const) {
    const client = await connectReadyInstallationDaemon(kind);
    try {
      await expect
        .poll(async () => (await client.getDaemonConfig()).config.appendSystemPrompt)
        .toContain(savedInstructions);
      const before = (await client.getDaemonConfig()).config;
      await expect(
        client.patchDaemonConfig({ appendSystemPrompt: "Divergent local policy" }),
      ).rejects.toThrow("installation coordinator");
      expect((await client.getDaemonConfig()).config.appendSystemPrompt).toBe(
        before.appendSystemPrompt,
      );
      const terminals = before.terminalProfiles;
      if (!terminals?.length) throw new Error("Missing projected terminal profiles");
      const localPath = path.join(root, `${kind}-local-terminal`);
      await client.patchDaemonConfig({
        terminalProfiles: terminals.map((profile, index) =>
          index === 0 ? Object.assign({}, profile, { cwd: localPath }) : profile,
        ),
      });
      expect((await client.getDaemonConfig()).config.terminalProfiles?.[0].cwd).toBe(localPath);
    } finally {
      await client.close();
    }
  }
  await page.reload();
  await page.getByTestId("host-page-append-system-prompt-edit").click();
  await expect(page.getByTestId("host-page-append-system-prompt-input")).toHaveValue(
    savedInstructions,
  );
});

test("shared skill selection reviews both environments and preserves the draft when owner access expires", async ({
  page,
}) => {
  await page.goto(origin);
  await openOwnerUnlock(page);
  await page.getByTestId("installation-password").fill(ownerPassword);
  await page.getByTestId("installation-unlock").click();
  await expect(page.getByTestId("installation-password")).not.toBeVisible();
  await page.goto(`${origin}/settings/skills`);
  await page.getByRole("button", { name: "Choose skills", exact: true }).click();
  const sheet = page.getByRole("dialog", { name: "Choose skills", exact: true });
  await expect(sheet).toBeVisible();
  await sheet.getByTestId("skill-selection-all").click();
  const name = "paseo";
  const skill = sheet.getByRole("switch", { name, exact: true });
  await skill.click();
  const cancelled = page.waitForEvent("dialog").then(async (dialog) => {
    const message = dialog.message();
    await dialog.dismiss();
    expect(message).toContain(`Host: ${name}`);
    expect(message).toContain(`Legacy container: ${name}`);
    return message;
  });
  await Promise.all([sheet.getByTestId("skill-selection-save").click(), cancelled]);
  await expect(page.getByTestId("skill-selection-sheet")).toBeVisible();
  for (const daemon of daemons) {
    const file = path.join(daemon.paseoHome, ".agents", "skills", name, "SKILL.md");
    expect((await readFile(file, "utf8")).length).toBeGreaterThan(0);
  }
  const accepted = page.waitForEvent("dialog").then((dialog) => dialog.accept());
  await Promise.all([sheet.getByTestId("skill-selection-save").click(), accepted]);
  await expect(page.getByTestId("skill-selection-sheet")).not.toBeVisible();
  for (const kind of ["host", "container"] as const) {
    const client = await connectReadyInstallationDaemon(kind);
    try {
      await expect
        .poll(async () => {
          const status = await client.getAgentSkillsStatus();
          return (
            status.selection.mode === "custom" &&
            !status.selection.skills.includes(name) &&
            !status.installed.includes(name)
          );
        })
        .toBe(true);
    } finally {
      await client.close();
    }
  }
  await page.getByRole("button", { name: "Choose skills", exact: true }).click();
  await expect(skill).not.toBeChecked();
  await skill.click();
  const expiredRefresh = page.waitForResponse(
    (response) =>
      response.url().endsWith("/api/installation/owner/settings/read") && response.status() === 401,
  );
  const lock = await page.request.post(`${origin}/api/installation/owner/lock`, {
    headers: { Origin: origin },
  });
  expect(lock.ok()).toBe(true);
  await sheet.getByTestId("skill-selection-save").click();
  await expect(
    page
      .getByText("Unlock Installation controls in General settings to continue.", { exact: true })
      .last(),
  ).toBeVisible();
  await expect(page.getByTestId("skill-selection-sheet")).toBeVisible();
  await expiredRefresh;
  await expect(page.getByTestId("skill-selection-sheet")).toBeVisible();
  await expect(skill).toBeChecked();
});

test("shared metadata save failure stays visible and retry updates both environments", async ({
  page,
}) => {
  await page.goto(origin);
  await openOwnerUnlock(page);
  await page.getByTestId("installation-password").fill(ownerPassword);
  await page.getByTestId("installation-unlock").click();
  await expect(page.getByTestId("installation-password")).not.toBeVisible();
  const read = await page.request.post(`${origin}/api/installation/owner/settings/read`, {
    headers: { Origin: origin },
    data: {},
  });
  expect(read.ok()).toBe(true);
  const snapshot = await read.json();
  const providers = [{ provider: "mock", model: "ten-second-stream" }];
  const seed = await page.request.patch(`${origin}/api/installation/owner/settings`, {
    headers: { Origin: origin },
    data: { expectedRevision: snapshot.revision, settings: { metadataGeneration: { providers } } },
  });
  expect(seed.ok()).toBe(true);
  for (const kind of ["host", "container"] as const) {
    const client = await connectReadyInstallationDaemon(kind);
    try {
      await expect
        .poll(async () => (await client.getDaemonConfig()).config.metadataGeneration.providers)
        .toEqual(providers);
    } finally {
      await client.close();
    }
  }
  await page.goto(`${origin}/settings/metadata`);
  await expect(page.getByRole("button", { name: "Manual", exact: true })).toHaveAttribute(
    "aria-selected",
    "true",
  );
  const lock = await page.request.post(`${origin}/api/installation/owner/lock`, {
    headers: { Origin: origin },
  });
  expect(lock.ok()).toBe(true);
  await page.getByRole("button", { name: "Automatic", exact: true }).click();
  await expect(page.getByTestId("app-toast")).toBeVisible();
  await expect(page.getByTestId("app-toast")).toContainText("Unlock Installation controls");
  await expect(page.getByRole("button", { name: "Manual", exact: true })).toHaveAttribute(
    "aria-selected",
    "true",
  );
  for (const kind of ["host", "container"] as const) {
    const client = await connectReadyInstallationDaemon(kind);
    try {
      expect((await client.getDaemonConfig()).config.metadataGeneration.providers).toEqual(
        providers,
      );
    } finally {
      await client.close();
    }
  }
  await page.goto(origin);
  await page.goto(`${origin}/settings`);
  await openOwnerUnlock(page);
  await page.getByTestId("installation-password").fill(ownerPassword);
  await page.getByTestId("installation-unlock").click();
  await expect(page.getByTestId("installation-password")).not.toBeVisible();
  await page.goto(`${origin}/settings/metadata`);
  await page.getByRole("button", { name: "Automatic", exact: true }).click();
  await expect(page.getByRole("button", { name: "Automatic", exact: true })).toHaveAttribute(
    "aria-selected",
    "true",
  );
  await expect(page.getByTestId("app-toast")).not.toBeVisible();
  for (const kind of ["host", "container"] as const) {
    const client = await connectReadyInstallationDaemon(kind);
    try {
      await expect
        .poll(async () => (await client.getDaemonConfig()).config.metadataGeneration.providers)
        .toEqual([]);
    } finally {
      await client.close();
    }
  }
});

test("shared plugins preserve source review on failure and project one catalog to both environments", async ({
  page,
  context,
}, info) => {
  const repository = path.join(root, "shared-browser-plugin");
  await mkdir(repository);
  await writeFile(
    path.join(repository, "paseo-plugin.json"),
    JSON.stringify({ id: "shared-browser", requirements: pluginRequirements }),
  );
  await writeFile(
    path.join(repository, "index.server.ts"),
    `export default function(server) {
  server.registerProvider({ id: "shared-test-runtime", label: "Shared test runtime", async connect() { throw new Error("No agent connection expected"); } });
  return () => {};
}`,
  );
  for (const args of [
    ["init", "-b", "main"],
    ["config", "user.name", "Installation Tests"],
    ["config", "user.email", "installation@example.test"],
    ["add", "."],
    ["commit", "-m", "fixture"],
  ]) {
    execFileSync("git", args, { cwd: repository });
  }
  const source = pathToFileURL(repository).href;
  await page.goto(origin);
  await openOwnerUnlock(page);
  await page.getByTestId("installation-password").fill(ownerPassword);
  await page.getByTestId("installation-unlock").click();
  await expect(page.getByTestId("installation-password")).not.toBeVisible();
  await page.goto(`${origin}/settings/plugins`);
  await expect(page.getByTestId("shared-plugins-page")).toBeVisible();
  await page.getByTestId("shared-plugin-add").click();
  await page.getByTestId("shared-plugin-source").fill(source);
  await page.getByTestId("shared-plugin-prepare").click();
  await expect(page.getByTestId("shared-plugin-save")).toBeEnabled();
  const lock = await page.request.post(`${origin}/api/installation/owner/lock`, {
    headers: { Origin: origin },
  });
  expect(lock.ok()).toBe(true);
  await page.getByTestId("shared-plugin-save").click();
  await expect(
    page
      .getByText("Unlock Installation controls in General settings to continue.", { exact: true })
      .last(),
  ).toBeVisible();
  await expect(page.getByTestId("shared-plugin-source")).toHaveValue(source);
  const unlock = await context.newPage();
  await unlock.goto(`${origin}/settings/general`);
  await openOwnerUnlock(unlock);
  await unlock.getByTestId("installation-password").fill(ownerPassword);
  await unlock.getByTestId("installation-unlock").click();
  await expect(unlock.getByTestId("installation-password")).not.toBeVisible();
  await unlock.close();
  await page.getByTestId("shared-plugin-save").click();
  await expect(page.getByTestId("shared-plugin-form")).not.toBeVisible();
  const card = page.getByTestId("shared-plugin-shared-browser");
  await expect(card).toHaveCount(1);
  await expect
    .poll(
      async () => {
        const response = await page.request.post(`${origin}/api/installation/owner/settings/read`, {
          headers: { Origin: origin },
          data: {},
        });
        const snapshot = await response.json();
        return Object.values(snapshot.sources);
      },
      { timeout: 60_000 },
    )
    .toEqual([
      expect.objectContaining({ pendingRevision: null, error: null }),
      expect.objectContaining({ pendingRevision: null, error: null }),
    ]);
  for (const kind of ["host", "container"] as const) {
    const client = await connectReadyInstallationDaemon(kind);
    try {
      await expect
        .poll(
          async () =>
            (await client.listPlugins()).find((plugin) => plugin.id === "shared-browser")?.status,
        )
        .toBe("running");
    } finally {
      await client.close();
    }
  }
  for (const daemon of daemons) {
    await expect(
      page
        .getByTestId(`shared-plugin-environment-shared-browser-${daemon.serverId}`)
        .getByText("running", { exact: true }),
    ).toBeVisible({ timeout: 30_000 });
  }
  const providerDefinitionId = "plugin/shared-browser/shared-test-runtime";
  await expect
    .poll(
      async () => {
        const response = await page.request.post(`${origin}/api/installation/owner/settings/read`, {
          headers: { Origin: origin },
          data: {},
        });
        const snapshot = InstallationSettingsSnapshotSchema.parse(await response.json());
        return snapshot.settings?.providerDefinitions?.find(
          (entry) => entry.id === providerDefinitionId,
        )?.bindings;
      },
      { timeout: 60_000 },
    )
    .toEqual(Object.fromEntries(daemons.map((daemon) => [daemon.serverId, "shared-test-runtime"])));
  for (const kind of ["host", "container"] as const) {
    const client = await connectReadyInstallationDaemon(kind);
    try {
      await expect
        .poll(
          async () =>
            (await client.getDaemonConfig()).config.providers["shared-test-runtime"]?.enabled,
        )
        .toBe(true);
    } finally {
      await client.close();
    }
  }
  await card.getByRole("switch").click();
  await expect(card.getByRole("switch")).not.toBeChecked();
  for (const kind of ["host", "container"] as const) {
    const client = await connectReadyInstallationDaemon(kind);
    try {
      await expect
        .poll(
          async () =>
            (await client.listPlugins()).find((plugin) => plugin.id === "shared-browser")?.enabled,
        )
        .toBe(false);
    } finally {
      await client.close();
    }
  }
  await card.getByRole("switch").click();
  await expect(card.getByRole("switch")).toBeChecked();
  await expect
    .poll(async () => {
      const response = await page.request.post(`${origin}/api/installation/owner/settings/read`, {
        headers: { Origin: origin },
        data: {},
      });
      const snapshot = await response.json();
      return Object.values(snapshot.sources);
    })
    .toEqual([
      expect.objectContaining({ pendingRevision: null, error: null }),
      expect.objectContaining({ pendingRevision: null, error: null }),
    ]);
  await page.screenshot({ path: info.outputPath("shared-plugins.png"), fullPage: true });
  await page.goto(`${origin}/settings/environments`);
  const dev = daemons[0]!;
  // Per-environment availability lives in the environment dialog's exceptions group.
  const availability = (await openSettingsEnvironmentExceptions(page, dev.serverId)).getByRole(
    "switch",
    { name: "Plugin: shared-browser availability", exact: true },
  );
  await expect(availability).toBeChecked();
  await availability.click();
  await expect(availability).not.toBeChecked();
  for (const kind of ["host", "container"] as const) {
    const client = await connectReadyInstallationDaemon(kind);
    try {
      await expect
        .poll(
          async () =>
            (await client.listPlugins()).find((plugin) => plugin.id === "shared-browser")?.enabled,
        )
        .toBe(kind === "host");
    } finally {
      await client.close();
    }
  }
  await availability.click();
  await expect(availability).toBeChecked();
  const client = await connectReadyInstallationDaemon("container");
  try {
    await expect
      .poll(
        async () =>
          (await client.listPlugins()).find((plugin) => plugin.id === "shared-browser")?.status,
      )
      .toBe("running");
  } finally {
    await client.close();
  }
  await page.goto(`${origin}/settings/providers`);
  await expect(page.getByTestId("provider-family-shared-test-runtime")).toHaveCount(1);
  await openProviderPage(page, "shared-test-runtime");
  const connections = page.getByTestId("provider-detail-connections");
  await expect(connections.getByText("Shared test runtime", { exact: true })).toBeVisible();
  await expect(connections.getByText("Offline", { exact: false })).toHaveCount(0);
  await connections.screenshot({ path: info.outputPath("plugin-provider-shared.png") });
});

test("directory bindings stay local and preserve an excluded plugin through validation failure and activation", async ({
  page,
}, info) => {
  const dev = daemons[0]!;
  const host = daemons[1]!;
  const directory = path.join(root, "dev-local-binding");
  await cp(path.join(root, "host-plugin"), directory, { recursive: true });
  await page.goto(origin);
  await openOwnerUnlock(page);
  await page.getByTestId("installation-password").fill(ownerPassword);
  await page.getByTestId("installation-unlock").click();
  await expect(page.getByTestId("installation-password")).not.toBeVisible();
  await page.goto(`${origin}/settings/environments`);
  const devExceptions = await openSettingsEnvironmentExceptions(page, dev.serverId);
  const row = devExceptions.getByTestId(
    `plugin-directory-binding-${dev.serverId}-host-authority-test`,
  );
  await row.getByRole("button", { name: "Edit directory", exact: true }).click();
  const input = page.getByTestId("plugin-directory-binding-path");
  await input.fill(path.join(root, "missing-directory"));
  await page.getByTestId("plugin-directory-binding-save").click();
  await expect(
    page.getByRole("alert").filter({ hasText: "Plugin manifest is missing" }),
  ).toBeVisible();
  await expect(input).toHaveValue(path.join(root, "missing-directory"));
  await input.fill(directory);
  await page.getByTestId("plugin-directory-binding-save").click();
  await expect(page.getByTestId("plugin-directory-binding-form")).not.toBeVisible();
  await expect(row).toContainText(directory);
  const client = await connectReadyInstallationDaemon("container");
  const hostClient = await connectReadyInstallationDaemon("host");
  try {
    expect(
      (await client.listPlugins()).find((plugin) => plugin.id === "host-authority-test"),
    ).toMatchObject({ path: directory, enabled: false, status: "disabled" });
    expect(
      (await hostClient.listPlugins()).find((plugin) => plugin.id === "host-authority-test"),
    ).toMatchObject({ path: path.join(root, "host-plugin"), enabled: true, status: "running" });
    const response = await page.request.post(`${origin}/api/installation/owner/settings/read`, {
      headers: { Origin: origin },
      data: {},
    });
    expect(response.ok()).toBe(true);
    expect(await response.text()).not.toContain(directory);
    await (
      await openSettingsEnvironmentExceptions(page, dev.serverId)
    )
      .getByRole("switch", { name: "Plugin: host-authority-test availability", exact: true })
      .click();
    await expect
      .poll(
        async () =>
          (await client.listPlugins()).find((plugin) => plugin.id === "host-authority-test")
            ?.status,
        { timeout: 30_000 },
      )
      .toBe("running");
    expect(
      (await hostClient.listPlugins()).find((plugin) => plugin.id === "host-authority-test")?.path,
    ).toBe(path.join(root, "host-plugin"));
    await expect(
      (await openSettingsEnvironmentExceptions(page, host.serverId)).getByTestId(
        `plugin-directory-binding-${host.serverId}-host-authority-test`,
      ),
    ).toContainText(path.join(root, "host-plugin"));
    await openSettingsEnvironmentExceptions(page, dev.serverId);
    await row.scrollIntoViewIfNeeded();
    await page.screenshot({ path: info.outputPath("local-directory-binding.png"), fullPage: true });
  } finally {
    await client.close();
    await hostClient.close();
  }
});

test("a directory plugin is created once with separate environment paths", async ({
  page,
}, info) => {
  const pluginId = "shared-directory";
  const hostServerId = daemons[1]!.serverId;
  await page.goto(origin);
  await openOwnerUnlock(page);
  await page.getByTestId("installation-password").fill(ownerPassword);
  await page.getByTestId("installation-unlock").click();
  await expect(page.getByTestId("installation-password")).not.toBeVisible();
  await page.goto(`${origin}/settings/plugins`);
  await page.getByTestId("shared-plugin-add").click();
  const form = page
    .getByRole("dialog", { name: "Add shared plugin", exact: true })
    .filter({ visible: true });
  await expect(form).toBeVisible();
  await form.getByRole("radio", { name: "Local directories", exact: true }).click();
  await form.getByRole("textbox", { name: "Plugin ID", exact: true }).fill("invalid directory");
  await form.getByRole("button", { name: "Review plugin", exact: true }).click();
  await expect(
    form.getByText(
      "Enter a plugin ID starting with a lowercase letter, followed by lowercase letters, numbers or hyphens.",
      { exact: true },
    ),
  ).toBeVisible();
  await expect(
    form.getByRole("button", { name: "Save shared plugin", exact: true }),
  ).toBeDisabled();
  await form.getByRole("textbox", { name: "Plugin ID", exact: true }).fill(pluginId);
  await form.getByRole("button", { name: "Review plugin", exact: true }).click();
  await expect(form.getByRole("button", { name: "Save shared plugin", exact: true })).toBeEnabled();
  await form.getByRole("button", { name: "Save shared plugin", exact: true }).click();
  await expect(form).not.toBeVisible();
  await page.goto(`${origin}/settings/plugins`);
  await page
    .getByTestId("shared-plugins-list")
    .filter({ visible: true })
    .getByRole("button", { name: "Manage plugins", exact: true })
    .click();
  const pluginsDialog = page
    .getByRole("dialog", { name: "Plugins", exact: true })
    .filter({ visible: true });
  await expect(pluginsDialog).toBeVisible();
  await expect(pluginsDialog.getByTestId(`shared-plugin-${pluginId}`)).toHaveCount(1);
  await pluginsDialog
    .getByTestId(`shared-plugin-${pluginId}`)
    .filter({ visible: true })
    .getByRole("button", { name: "Directories for shared-directory", exact: true })
    .click();
  await expect(page).toHaveURL(`${origin}/settings/hosts/${encodeURIComponent(hostServerId)}/host`);
  await expect(
    page
      .getByRole("dialog")
      .filter({ has: page.getByTestId(`settings-environment-${hostServerId}`) })
      .filter({ visible: true }),
  ).toBeVisible();
  const paths: string[] = [];
  for (const kind of ["host", "container"] as const) {
    const client = await connectReadyInstallationDaemon(kind);
    const directory = path.join(root, `${kind}-shared-directory`);
    paths.push(directory);
    await cp(path.join(root, `${kind}-plugin`), directory, { recursive: true });
    const serverId = kind === "host" ? hostServerId : daemons[0]!.serverId;
    const environment = await openSettingsEnvironmentExceptions(page, serverId);
    const row = environment.getByTestId(`plugin-directory-binding-${serverId}-${pluginId}`);
    await row.getByRole("button", { name: "Edit directory", exact: true }).click();
    const bindingForm = page
      .getByRole("dialog", { name: "Directory for shared-directory", exact: true })
      .filter({ visible: true });
    await expect(bindingForm).toBeVisible();
    await bindingForm
      .getByRole("textbox", { name: "Plugin directory", exact: true })
      .fill(directory);
    await bindingForm.getByRole("button", { name: "Save directory", exact: true }).click();
    await expect(bindingForm).not.toBeVisible();
    await expect(row).toContainText(directory);
    try {
      await expect
        .poll(async () => (await client.listPlugins()).find((plugin) => plugin.id === pluginId))
        .toMatchObject({ id: pluginId, path: directory, enabled: true, status: "running" });
    } finally {
      await client.close();
    }
  }
  const response = await page.request.post(`${origin}/api/installation/owner/settings/read`, {
    headers: { Origin: origin },
    data: {},
  });
  expect(response.ok()).toBe(true);
  const snapshot = await response.json();
  expect(
    snapshot.settings.plugins.filter((plugin: { id: string }) => plugin.id === pluginId),
  ).toEqual([{ id: pluginId, enabled: true, source: { kind: "directory" } }]);
  for (const directory of paths) expect(JSON.stringify(snapshot)).not.toContain(directory);
  await page.goto(`${origin}/settings/plugins`);
  await page
    .getByTestId("shared-plugins-list")
    .filter({ visible: true })
    .getByRole("button", { name: "Manage plugins", exact: true })
    .click();
  await expect(pluginsDialog).toBeVisible();
  for (const daemon of daemons)
    await expect(
      pluginsDialog
        .getByTestId(`shared-plugin-environment-${pluginId}-${daemon.serverId}`)
        .getByText("running", { exact: true }),
    ).toBeVisible({ timeout: 30_000 });
  await pluginsDialog.getByTestId(`shared-plugin-${pluginId}`).scrollIntoViewIfNeeded();
  await page.screenshot({ path: info.outputPath("shared-directory-plugin.png"), fullPage: true });
});

test("personal skill catalog reaches both real environments without exposing package content", async ({
  page,
}) => {
  await page.goto(origin);
  await openOwnerUnlock(page);
  await page.getByTestId("installation-password").fill(ownerPassword);
  await page.getByTestId("installation-unlock").click();
  await expect(page.getByTestId("installation-password")).not.toBeVisible();
  await expect
    .poll(
      async () => {
        const response = await page.request.post(`${origin}/api/installation/owner/settings/read`, {
          headers: { Origin: origin },
          data: {},
        });
        expect(response.ok()).toBe(true);
        const snapshot = InstallationSettingsSnapshotSchema.parse(await response.json());
        if (!snapshot.settings?.skillLibrary)
          throw new Error("Expected shared personal skill definitions");
        expect(snapshot.settings.skillLibrary.map((skill) => skill.name).sort()).toEqual([
          "container-personal",
          "host-personal",
        ]);
        expect(JSON.stringify(snapshot)).not.toContain("fixture-content:");
        expect(JSON.stringify(snapshot)).not.toContain(root);
        return Object.values(snapshot.sources).every(
          (source) => source.pendingRevision === null && source.error === null,
        );
      },
      { timeout: 60_000 },
    )
    .toBe(true);
  for (const kind of ["host", "container"] as const) {
    const client = await connectReadyInstallationDaemon(kind);
    try {
      const result = await client.readSkillLibrary({ kind: "inventory" });
      if (result.kind !== "inventory") throw new Error("Expected skill inventory");
      for (const name of ["container-personal", "host-personal"]) {
        const skills = result.inventory.skills.filter((skill) => skill.name === name);
        expect([...new Set(skills.flatMap((skill) => skill.providers))].sort()).toEqual([
          "claude",
          "codex",
        ]);
        expect([...new Set(skills.map((skill) => skill.sha256))]).toHaveLength(1);
      }
      const selected = result.inventory.skills.find(
        (skill) => skill.name === "host-personal" && skill.providers.includes("codex"),
      );
      if (!selected) throw new Error("Expected shared Codex skill");
      const exported = await client.readSkillLibrary({ kind: "package", id: selected.id });
      if (exported.kind !== "package") throw new Error("Expected exported package");
      const changed = structuredClone(exported.package);
      changed.files[0].content = Buffer.from(
        "---\nname: host-personal\ndescription: Unapproved change\n---\nChanged locally\n",
      ).toString("base64");
      const contents = new Map(
        changed.files.map((file) => [file.path, Buffer.from(file.content, "base64")]),
      );
      changed.sha256 = packageHash(contents);
      const preview = await client.changeSkillLibrary({ kind: "preview_import", package: changed });
      if (preview.kind !== "preview") throw new Error("Expected staged local change");
      await expect(
        client.changeSkillLibrary({ kind: "apply", previewId: preview.preview.id }),
      ).rejects.toThrow("coordinator");
      const retained = await client.readSkillLibrary({ kind: "package", id: selected.id });
      expect(retained).toEqual(exported);
    } finally {
      await client.close();
    }
  }
});

test("personal skill exclusions retain files and recover from expired owner access", async ({
  page,
  context,
}, info) => {
  await page.goto(origin);
  await openOwnerUnlock(page);
  await page.getByTestId("installation-password").fill(ownerPassword);
  await page.getByTestId("installation-unlock").click();
  await expect(page.getByTestId("installation-password")).not.toBeVisible();
  const read = await page.request.post(`${origin}/api/installation/owner/settings/read`, {
    headers: { Origin: origin },
    data: {},
  });
  const initial = InstallationSettingsSnapshotSchema.parse(await read.json());
  const skill = initial.settings?.skillLibrary?.find((entry) => entry.name === "host-personal");
  const dev = config.public.environments.find((environment) => environment.kind === "container");
  const host = config.public.environments.find((environment) => environment.kind === "host");
  if (!skill || !dev || !host) throw new Error("Missing shared skill fixture");
  await page.goto(`${origin}/settings/environments`);
  const available = (await openSettingsEnvironmentExceptions(page, dev.serverId)).getByTestId(
    `resource-availability-${dev.serverId}-skillIdentities-${skill.identity}`,
  );
  await expect(available).toBeChecked();
  const locked = await page.request.post(`${origin}/api/installation/owner/lock`, {
    headers: { Origin: origin },
  });
  expect(locked.ok()).toBe(true);
  await available.click();
  await expect(
    page
      .getByText("Unlock Installation controls in General settings to continue.", { exact: true })
      .last(),
  ).toBeVisible();
  const unlock = await context.newPage();
  await unlock.goto(`${origin}/settings/general`);
  await openOwnerUnlock(unlock);
  await unlock.getByTestId("installation-password").fill(ownerPassword);
  await unlock.getByTestId("installation-unlock").click();
  await expect(unlock.getByTestId("installation-password")).not.toBeVisible();
  await unlock.close();
  await expect(available).toBeChecked();
  await available.click();
  await expect(available).not.toBeChecked();
  const response = await page.request.post(`${origin}/api/installation/owner/settings/read`, {
    headers: { Origin: origin },
    data: {},
  });
  const saved = InstallationSettingsSnapshotSchema.parse(await response.json());
  expect(saved.settings?.resourceExclusions[dev.serverId].skillIdentities).toEqual([
    skill.identity,
  ]);
  expect(saved.settings?.resourceExclusions[host.serverId]?.skillIdentities ?? []).toEqual([]);
  const client = await connectReadyInstallationDaemon("container");
  try {
    const inventory = await client.readSkillLibrary({ kind: "inventory" });
    if (inventory.kind !== "inventory") throw new Error("Expected retained package inventory");
    expect(
      inventory.inventory.skills.some(
        (entry) => entry.identity === skill.identity && entry.sha256 === skill.sha256,
      ),
    ).toBe(true);
    const directory = path.join(root, "skill-admission-workspace");
    await mkdir(directory, { recursive: true });
    const created = await client.createWorkspace({
      source: { kind: "directory", path: directory },
      title: "Skill admission fixture",
    });
    if (!created.workspace) throw new Error("Missing workspace fixture");
    const launch = {
      config: {
        provider: "mock",
        cwd: directory,
        title: "Profileless skill admission",
        modeId: "load-test",
      },
      workspaceId: created.workspace.id,
    };
    const before = (await client.fetchAgents()).entries.map((entry) => entry.agent.id);
    await expect(client.createAgent(launch)).rejects.toThrow("no verified session skill filter");
    expect((await client.fetchAgents()).entries.map((entry) => entry.agent.id)).toEqual(before);
    await available.scrollIntoViewIfNeeded();
    await page.screenshot({ path: info.outputPath("skill-exclusion.png"), fullPage: true });
    await available.click();
    await expect(available).toBeChecked();
    await expect(client.createAgent(launch)).resolves.toMatchObject({ provider: "mock" });
  } finally {
    await client.close();
  }
});

test("shared skill catalog reviews files and preserves drafts through expired owner access", async ({
  page,
  context,
}, info) => {
  const files: SkillFiles = new Map([
    [
      "SKILL.md",
      Buffer.from(
        "---\nname: reviewed-personal\ndescription: Shared review fixture\n---\nReviewed shared instructions\n",
      ),
    ],
    ["run.sh", Buffer.from("echo reviewed\n")],
  ]);
  files.executables = new Set(["run.sh"]);
  const source = {
    repository: "fixture/skills",
    directory: "skills/reviewed-personal",
    revision: "a".repeat(40),
  };
  const store = new InstallationSkillPackages(path.join(root, "shared-settings/skill-packages"));
  let prepared = await store.prepare(source, async () => files);
  // Source transport has dedicated owner-route tests. Keep the browser fixture offline while
  // exercising the real canonical save, private content store, and both daemon projections.
  await page.route("**/api/installation/owner/settings/skills/prepare", async (route) => {
    expect(route.request().postDataJSON()).toEqual({ source: prepared.package.source });
    await route.fulfill({ json: prepared });
  });
  await page.goto(origin);
  await openOwnerUnlock(page);
  await page.getByTestId("installation-password").fill(ownerPassword);
  await page.getByTestId("installation-unlock").click();
  await expect(page.getByTestId("installation-password")).not.toBeVisible();
  await page.goto(`${origin}/settings/skills`);
  await expect(page.getByTestId("shared-skill-host-personal")).toBeVisible();
  await expect(page.getByTestId("shared-skill-container-personal")).toBeVisible();
  await page.getByTestId("shared-skill-add").click();
  await page.getByRole("textbox", { name: "Repository", exact: true }).fill(source.repository);
  await page.getByRole("textbox", { name: "Skill directory", exact: true }).fill(source.directory);
  await page.getByRole("textbox", { name: "Commit SHA", exact: true }).fill(source.revision);
  await expect(page.getByTestId("shared-skill-save")).toBeDisabled();
  await page.getByTestId("shared-skill-prepare").click();
  await expect(page.getByTestId("shared-skill-save")).toBeEnabled();
  await page
    .getByTestId("shared-skill-file-run.sh")
    .getByRole("button", { name: "run.sh", exact: true })
    .click();
  await expect(page.getByText("After: 14 bytes, executable", { exact: true })).toBeVisible();
  await page.screenshot({ path: info.outputPath("shared-skill-review.png"), fullPage: true });
  const locked = await page.request.post(`${origin}/api/installation/owner/lock`, {
    headers: { Origin: origin },
  });
  expect(locked.ok()).toBe(true);
  await page.getByTestId("shared-skill-save").click();
  await expect(
    page
      .getByText("Unlock Installation controls in General settings to continue.", { exact: true })
      .last(),
  ).toBeVisible();
  await expect(page.getByRole("textbox", { name: "Commit SHA", exact: true })).toHaveValue(
    source.revision,
  );
  const unlock = await context.newPage();
  await unlock.goto(`${origin}/settings/general`);
  await openOwnerUnlock(unlock);
  await unlock.getByTestId("installation-password").fill(ownerPassword);
  await unlock.getByTestId("installation-unlock").click();
  await expect(unlock.getByTestId("installation-password")).not.toBeVisible();
  await unlock.close();
  await page.getByTestId("shared-skill-save").click();
  await expect(page.getByTestId("shared-skill-form")).not.toBeVisible();
  await expect(page.getByTestId("shared-skill-reviewed-personal")).toBeVisible();
  for (const kind of ["host", "container"] as const) {
    const client = await connectReadyInstallationDaemon(kind);
    try {
      await expect
        .poll(
          async () => {
            const result = await client.readSkillLibrary({ kind: "inventory" });
            return (
              result.kind === "inventory" &&
              result.inventory.skills.some(
                (skill) =>
                  skill.identity === prepared.definition.identity &&
                  skill.sha256 === prepared.definition.sha256 &&
                  skill.providers.includes("codex"),
              )
            );
          },
          { timeout: 60_000 },
        )
        .toBe(true);
    } finally {
      await client.close();
    }
  }

  const updatedSource = { ...source, revision: "b".repeat(40) };
  const updatedFiles = new Map([
    [
      "SKILL.md",
      Buffer.from(
        "---\nname: reviewed-personal\ndescription: Shared review fixture\n---\nReviewed shared instructions updated\n",
      ),
    ],
  ]);
  prepared = await store.prepare(updatedSource, async () => updatedFiles);
  await page
    .getByTestId("shared-skill-reviewed-personal")
    .getByRole("button", { name: "Update", exact: true })
    .click();
  await expect(page.getByRole("textbox", { name: "Repository", exact: true })).toHaveValue(
    source.repository,
  );
  await page.getByRole("textbox", { name: "Commit SHA", exact: true }).fill(updatedSource.revision);
  await page.getByTestId("shared-skill-prepare").click();
  await expect(
    page.getByTestId("shared-skill-file-run.sh").getByText("Removed", { exact: true }),
  ).toBeVisible();
  await page.getByTestId("shared-skill-save").click();
  await expect(page.getByTestId("shared-skill-form")).not.toBeVisible();
  for (const kind of ["host", "container"] as const) {
    const client = await connectReadyInstallationDaemon(kind);
    try {
      await expect
        .poll(
          async () => {
            const result = await client.readSkillLibrary({ kind: "inventory" });
            if (result.kind !== "inventory") return false;
            const skill = result.inventory.skills.find(
              (entry) => entry.identity === prepared.definition.identity,
            );
            return (
              skill?.sha256 === prepared.definition.sha256 &&
              !skill.files.some((file) => file.path === "run.sh")
            );
          },
          { timeout: 60_000 },
        )
        .toBe(true);
    } finally {
      await client.close();
    }
  }
  await page
    .getByTestId("shared-skill-reviewed-personal")
    .getByRole("button", { name: "Details", exact: true })
    .click();
  await expect(page.getByTestId("shared-skill-package-review")).toBeVisible();
  await page
    .getByTestId("shared-skill-file-SKILL.md")
    .getByRole("button", { name: "SKILL.md", exact: true })
    .click();
  await expect(
    page.getByText("Reviewed shared instructions", { exact: false }).last(),
  ).toBeVisible();
  await page.getByRole("button", { name: "Close", exact: true }).last().click();
  page.once("dialog", (dialog) => {
    void dialog.accept();
  });
  await page
    .getByTestId("shared-skill-reviewed-personal")
    .getByRole("button", { name: "Remove", exact: true })
    .click();
  await expect(page.getByTestId("shared-skill-reviewed-personal")).not.toBeVisible();
  await expect(page.getByTestId("shared-skill-host-personal")).toBeVisible();
  await expect(page.getByTestId("shared-skill-container-personal")).toBeVisible();
  for (const kind of ["host", "container"] as const) {
    const client = await connectReadyInstallationDaemon(kind);
    try {
      const inventory = await client.readSkillLibrary({ kind: "inventory" });
      expect(
        inventory.kind === "inventory" &&
          inventory.inventory.skills.some((skill) => skill.sha256 === prepared.definition.sha256),
      ).toBe(true);
    } finally {
      await client.close();
    }
  }
  await page.screenshot({ path: info.outputPath("shared-skill-catalog.png"), fullPage: true });
});

test("shared provider policy projects through authenticated admission without moving local bindings", async ({
  page,
}) => {
  await page.goto(origin);
  await openOwnerUnlock(page);
  await page.getByTestId("installation-password").fill(ownerPassword);
  await page.getByTestId("installation-unlock").click();
  await expect(page.getByTestId("installation-password")).not.toBeVisible();
  const read = async () =>
    InstallationSettingsSnapshotSchema.parse(
      await (
        await page.request.post(`${origin}/api/installation/owner/settings/read`, {
          headers: { Origin: origin },
          data: {},
        })
      ).json(),
    );
  const initial = await read();
  const definitions = initial.settings?.providerDefinitions;
  const shared = definitions?.find((entry) => entry.providerType === "mock");
  if (!shared || !definitions) throw new Error("Missing shared provider fixture");
  expect(Object.keys(shared.bindings)).toHaveLength(2);
  for (const daemon of daemons)
    expect(
      definitions.some(
        (entry) => entry.providerType === "claude" && entry.bindings[daemon.serverId] === "claude",
      ),
    ).toBe(true);
  const providerDefinitions = definitions.map((entry) =>
    entry.id === shared.id
      ? Object.assign({}, entry, {
          policy: Object.assign({}, entry.policy, { label: "Updated once", enabled: true }),
        })
      : entry,
  );
  const response = await page.request.patch(`${origin}/api/installation/owner/settings`, {
    headers: { Origin: origin },
    data: { expectedRevision: initial.revision, settings: { providerDefinitions } },
  });
  expect(response.ok()).toBe(true);
  const saved = InstallationSettingsSnapshotSchema.parse(await response.json());
  await waitForSettingsConvergence({
    read,
    poll: expect.poll,
    minimumRevision: saved.revision,
    providerDefinitions,
    serverIds: config.public.environments.map((environment) => environment.serverId),
  });
  for (const kind of ["host", "container"] as const) {
    const client = await connectReadyInstallationDaemon(kind);
    try {
      const localConfig = (await client.getDaemonConfig()).config;
      expect(localConfig.providers.mock).toMatchObject({
        label: "Updated once",
        enabled: true,
        env: { FIXTURE_LOCATION: kind },
      });
      await expect(
        client.patchDaemonConfig({ providers: { mock: { label: "Independent" } } }),
      ).rejects.toThrow("installation coordinator");
      await client.patchDaemonConfig({
        providers: { mock: { env: { FIXTURE_LOCATION: kind, LOCAL_ONLY: "retained" } } },
      });
      expect((await client.getDaemonConfig()).config.providers.mock.env).toMatchObject({
        LOCAL_ONLY: "retained",
      });
    } finally {
      await client.close();
    }
  }
  expect(JSON.stringify(saved)).not.toContain("FIXTURE_LOCATION");
});

test("shared account setup preserves the catalog through retries and local removal", async ({
  page,
}, testInfo) => {
  await page.goto(origin);
  const unlock = page.getByTestId("installation-welcome").filter({ visible: true });
  await expect(unlock).toBeVisible();
  const password = unlock.getByLabel("Owner password", { exact: true });
  await password.fill(ownerPassword);
  await unlock.getByRole("button", { name: "Connect", exact: true }).click();
  await expect(password).not.toBeVisible();
  const headers = {
    Origin: origin,
    "X-Vorteo-Provider-Removal": "1",
    "X-Vorteo-Primary-Connection": "1",
  };
  async function read() {
    const snapshot = InstallationSettingsSnapshotSchema.parse(
      await (
        await page.request.post(`${origin}/api/installation/owner/settings/read`, {
          headers,
          data: {},
        })
      ).json(),
    );
    const settings = snapshot.settings;
    const catalog = settings?.providerDefinitions;
    if (!settings || !catalog) throw new Error("Provider catalog is not initialized");
    return { ...snapshot, settings: { ...settings, providerDefinitions: catalog } };
  }
  const initial = await read();
  const creationId = randomUUID();
  const providerId = `codex-account-${creationId}`;
  const definitions = initial.settings.providerDefinitions;
  const baselineCodex = groupInstallationProviders(definitions).find(
    (family) => family.id === "codex",
  );
  if (!baselineCodex) throw new Error("Missing baseline Codex connections");
  expect(baselineCodex.accounts.map((account) => account.id)).toContain("default/codex");
  const providerDefinitions: InstallationProvider[] = [
    ...definitions,
    {
      id: `managed/${creationId}`,
      providerType: "codex",
      accountSetup: { provider: "codex", creationId },
      bindings: Object.fromEntries(daemons.map((daemon) => [daemon.serverId, providerId])),
      policy: { label: "Shared empty account", enabled: true },
    },
  ];
  const creation = await page.request.patch(`${origin}/api/installation/owner/settings`, {
    headers,
    data: {
      expectedRevision: initial.revision,
      settings: {
        providerDefinitions,
      },
    },
  });
  expect(creation.ok()).toBe(true);
  const saved = InstallationSettingsSnapshotSchema.parse(await creation.json());
  await waitForSettingsConvergence({
    read,
    poll: expect.poll,
    minimumRevision: saved.revision,
    providerDefinitions,
    serverIds: config.public.environments.map((environment) => environment.serverId),
  });
  const homes: unknown[] = [];
  for (const kind of ["host", "container"] as const) {
    const client = await connectReadyInstallationDaemon(kind);
    try {
      const localConfig = (await client.getDaemonConfig()).config;
      expect(localConfig.providers[providerId]).toMatchObject({
        extends: "codex",
        label: "Shared empty account",
        enabled: true,
      });
      homes.push(localConfig.providers[providerId].env);
      await expect(client.createCodexAccount(creationId, "Retry name")).resolves.toMatchObject({
        providerId,
        name: "Shared empty account",
      });
      await expect(client.createCodexAccount(randomUUID(), "Independent account")).rejects.toThrow(
        "shared provider catalog",
      );
      expect(
        Object.keys((await client.getDaemonConfig()).config.providers).filter(
          (id) => id === providerId,
        ),
      ).toHaveLength(1);
    } finally {
      await client.close();
    }
  }
  expect(homes[0]).not.toEqual(homes[1]);
  expect(JSON.stringify(await read())).not.toContain("CODEX_HOME");
  const afterRetries = await read();
  expect(afterRetries.settings.providerDefinitions).toEqual(providerDefinitions);
  expect(
    afterRetries.settings.providerDefinitions.filter(
      (entry) => entry.id === `managed/${creationId}`,
    ),
  ).toHaveLength(1);
  const clients: Awaited<ReturnType<typeof connectReadyInstallationDaemon>>[] = [];
  const originals: { client: (typeof clients)[number]; command: string[] }[] = [];
  const failures: unknown[] = [];
  const fixtureCommand = [
    process.execPath,
    path.resolve(__dirname, "../fixtures/catalog-codex.mjs"),
  ];
  try {
    const host = await connectReadyInstallationDaemon("host");
    clients.push(host);
    const container = await connectReadyInstallationDaemon("container");
    clients.push(container);
    for (const client of clients) {
      const localConfig = (await client.getDaemonConfig()).config;
      const binding = ProviderOverrideSchema.parse(localConfig.providers[providerId]);
      const baseProvider = ProviderOverrideSchema.parse(localConfig.providers.codex ?? {});
      const command = [...(binding.command ?? baseProvider.command ?? ["codex"])];
      // Record before patching: even a rejected response can follow an applied write.
      originals.push({ client, command });
      await client.patchDaemonConfig({ providers: { [providerId]: { command: fixtureCommand } } });
      await client.refreshProvidersSnapshot({ providers: [providerId] });
      await expect
        .poll(
          async () =>
            (await client.getProvidersSnapshot()).entries?.find(
              (entry) => entry.provider === providerId,
            ),
          { timeout: 60_000 },
        )
        .toMatchObject({
          provider: providerId,
          source: "custom",
          enabled: true,
          status: "ready",
        });
    }
    await expect
      .poll(
        async () => {
          try {
            await host.previewProviderRemoval(providerId);
            return true;
          } catch (error) {
            if (error instanceof Error && error.message.includes("refresh")) return false;
            throw error;
          }
        },
        { timeout: 60_000 },
      )
      .toBe(true);
    const preview = await host.previewProviderRemoval(providerId);
    const hostConfig = (await host.getDaemonConfig()).config;
    const home = ProviderOverrideSchema.parse(hostConfig.providers[providerId]).env?.CODEX_HOME;
    if (!home) throw new Error("Missing isolated account home");
    await mkdir(home, { recursive: true });
    const auth = path.join(home, "auth.json");
    await writeFile(auth, "fixture credential", { mode: 0o600 });
    await expect(host.removeProvider(providerId, preview.plan.revision)).rejects.toThrow("Exclude");
    expect(await readFile(auth, "utf8")).toBe("fixture credential");
    const containerConfig = (await container.getDaemonConfig()).config;
    const current = await read();
    const primary = current.settings.primaryConnection;
    expect(
      current.settings.providerDefinitions?.find((entry) => entry.id === primary?.providerId)
        ?.providerType,
    ).toBe("mock");
    const hostServerId = config.public.environments.find(
      (entry) => entry.kind === "host",
    )!.serverId;
    await page.goto(`${origin}/settings/providers`);
    const settings = page.getByTestId("settings-scroll-page").filter({ visible: true });
    const family = settings.getByTestId("provider-family-codex").filter({ visible: true });
    const codex = groupInstallationProviders(current.settings.providerDefinitions).find(
      (entry) => entry.id === "codex",
    );
    if (!codex) throw new Error("Missing shared Codex connections");
    expect(codex.accounts.map((account) => account.id)).toEqual([
      ...baselineCodex.accounts.map((account) => account.id),
      `managed/${creationId}`,
    ]);
    expect(codex.accounts).toHaveLength(baselineCodex.accounts.length + 1);
    await family.getByRole("button", { name: /^Codex details, / }).click();
    let connections = family;
    if (codex.accounts.length > 5) {
      await family
        .getByRole("button", {
          name: `Show all ${codex.accounts.length} Codex connections`,
          exact: true,
        })
        .click();
      connections = page.getByRole("dialog", { name: "Codex connections", exact: true });
      await expect(connections).toBeVisible();
    }
    await connections
      .getByRole("button", { name: "Shared empty account actions", exact: true })
      .click();
    await page
      .getByRole("menuitem", { name: "Environment access", exact: true })
      .filter({ visible: true })
      .click();
    const access = page.getByRole("dialog", {
      name: "Shared empty account: environment access",
      exact: true,
    });
    await expect(access).toBeVisible();
    await access.getByRole("button", { name: "Advanced", exact: true }).click();
    const repair = access.getByTestId(
      `shared-provider-repair-managed/${creationId}-${hostServerId}`,
    );
    const remove = repair.getByRole("button", { name: "Remove from Host", exact: true });
    const restore = repair.getByRole("button", { name: "Restore in Host", exact: true });
    await expect(remove).toBeEnabled({ timeout: 60_000 });
    let dialog = page.waitForEvent("dialog");
    let click = remove.click();
    const cancelled = await dialog;
    expect(cancelled.message()).toContain("from Host");
    expect(cancelled.message()).toContain("stays available in other environments");
    await cancelled.dismiss();
    await click;
    expect((await read()).settings.resourceExclusions).toEqual(current.settings.resourceExclusions);
    expect(await readFile(auth, "utf8")).toBe("fixture credential");
    await expect(remove).toBeEnabled();
    const removalReads: Awaited<ReturnType<Page["waitForResponse"]>>[] = [];
    function recordRemovalRead(response: (typeof removalReads)[number]) {
      if (
        response.url() === `${origin}/api/installation/owner/settings/read` &&
        response.request().method() === "POST" &&
        response.ok()
      )
        removalReads.push(response);
    }
    page.on("response", recordRemovalRead);
    dialog = page.waitForEvent("dialog");
    click = remove.click();
    const stale = await dialog.finally(() => page.off("response", recordRemovalRead));
    // The normal settings poll may overlap the action, but every candidate must use one revision.
    expect(removalReads.length).toBeGreaterThan(0);
    const removalSnapshots = await Promise.all(
      removalReads.map(async (response) =>
        InstallationSettingsSnapshotSchema.parse(await response.json()),
      ),
    );
    const removalRevisions = new Set(removalSnapshots.map((snapshot) => snapshot.revision));
    expect(removalRevisions.size).toBe(1);
    const [removalRevision] = removalRevisions;
    const beforeCompetingWrite = await read();
    expect(beforeCompetingWrite.revision).toBe(removalRevision);
    const concurrent = await page.request.patch(`${origin}/api/installation/owner/settings`, {
      headers,
      data: {
        expectedRevision: removalRevision,
        settings: { autoArchiveAfterMerge: !beforeCompetingWrite.settings!.autoArchiveAfterMerge },
      },
    });
    expect(concurrent.ok()).toBe(true);
    const competingSnapshot = InstallationSettingsSnapshotSchema.parse(await concurrent.json());
    expect(competingSnapshot.revision).toBe(removalRevision + 1);
    const refusedPatch = page.waitForResponse(
      (response) =>
        response.url() === `${origin}/api/installation/owner/settings` &&
        response.request().method() === "PATCH" &&
        response.request().postDataJSON().settings.resourceExclusions !== undefined,
    );
    await stale.accept();
    await click;
    const refusal = await refusedPatch;
    expect(refusal.request().postDataJSON().expectedRevision).toBe(removalRevision);
    expect(refusal.status()).toBe(409);
    expect((await read()).settings.resourceExclusions).toEqual(current.settings.resourceExclusions);
    await expect(
      repair.getByTestId(`shared-provider-remove-error-managed/${creationId}-${hostServerId}`),
    ).toContainText("Shared settings changed");
    expect(await readFile(auth, "utf8")).toBe("fixture credential");
    await access.screenshot({ path: testInfo.outputPath("removal-conflict.png") });
    await waitForSettingsConvergence({
      read,
      poll: expect.poll,
      minimumRevision: competingSnapshot.revision,
      providerDefinitions,
      serverIds: config.public.environments.map((environment) => environment.serverId),
    });
    await expect
      .poll(
        async () => {
          try {
            await host.previewProviderRemoval(providerId);
            return true;
          } catch (error) {
            if (error instanceof Error && error.message.includes("refresh")) return false;
            throw error;
          }
        },
        { timeout: 60_000 },
      )
      .toBe(true);

    await expect(remove).toBeEnabled();
    dialog = page.waitForEvent("dialog");
    click = remove.click();
    await (await dialog).accept();
    await click;
    await expect(restore).toBeVisible({ timeout: 60_000 });
    await access.screenshot({ path: testInfo.outputPath("removal-complete.png") });
    await expect
      .poll(async () => (await host.getDaemonConfig()).config.providers[providerId], {
        timeout: 60_000,
      })
      .toMatchObject({
        removed: true,
        enabled: false,
        env: hostConfig.providers[providerId].env,
      });
    await host.refreshProvidersSnapshot({ providers: [providerId] });
    await expect
      .poll(
        async () =>
          (await host.getProvidersSnapshot()).entries?.some(
            (entry) => entry.provider === providerId,
          ),
        { timeout: 60_000 },
      )
      .toBe(false);
    await expect(readFile(auth, "utf8")).rejects.toMatchObject({ code: "ENOENT" });
    expect((await host.getDaemonConfig()).config.providers[providerId]).toMatchObject({
      removed: true,
      enabled: false,
      env: hostConfig.providers[providerId].env,
    });
    await expect
      .poll(async () => (await container.getDaemonConfig()).config.providers[providerId], {
        timeout: 60_000,
      })
      .toEqual(containerConfig.providers[providerId]);
    expect(containerConfig.providers[providerId]).toMatchObject({
      extends: "codex",
      enabled: true,
      env: homes[1],
    });
    expect(containerConfig.providers[providerId].removed).not.toBe(true);
    expect((await read()).settings.providerDefinitions).toEqual(
      saved.settings?.providerDefinitions,
    );
    await expect(host.createCodexAccount(creationId, "Shared empty account")).rejects.toThrow(
      "removed",
    );
    await expect(restore).toBeVisible();
    await restore.click();
    await expect(
      repair.getByTestId(`shared-provider-restore-managed/${creationId}-${hostServerId}`),
    ).not.toBeVisible({ timeout: 60_000 });
    await expect(
      page
        .getByRole("alert")
        .filter({ visible: true })
        .getByText("Connection restored", { exact: false }),
    ).toBeVisible();
    await expect
      .poll(async () => (await host.getDaemonConfig()).config.providers[providerId], {
        timeout: 60_000,
      })
      .toMatchObject({
        removed: false,
        enabled: false,
        extends: "codex",
        env: hostConfig.providers[providerId].env,
      });
    await host.refreshProvidersSnapshot({ providers: [providerId] });
    await expect
      .poll(
        async () =>
          (await host.getProvidersSnapshot()).entries?.find(
            (entry) => entry.provider === providerId,
          ),
        { timeout: 60_000 },
      )
      .toMatchObject({ provider: providerId, source: "custom", enabled: false });
    const restored = (await host.getDaemonConfig()).config.providers[providerId];
    expect(restored).toEqual({
      ...hostConfig.providers[providerId],
      removed: false,
      enabled: false,
    });
    await expect(readFile(auth, "utf8")).rejects.toMatchObject({ code: "ENOENT" });
    expect((await read()).settings.resourceExclusions[hostServerId].providerIds).toContain(
      `managed/${creationId}`,
    );
    await expect
      .poll(async () => (await container.getDaemonConfig()).config.providers[providerId], {
        timeout: 60_000,
      })
      .toEqual(containerConfig.providers[providerId]);
    expect(containerConfig.providers[providerId]).toMatchObject({
      extends: "codex",
      enabled: true,
      env: homes[1],
    });
    expect(containerConfig.providers[providerId].removed).not.toBe(true);
    expect((await read()).settings.providerDefinitions).toEqual(providerDefinitions);
    await expect(
      access.getByRole("switch", { name: "Use Shared empty account in Host", exact: true }),
    ).not.toBeChecked();
    await expect(
      access.getByRole("switch", {
        name: "Use Shared empty account in Dev container",
        exact: true,
      }),
    ).toBeChecked();
    await access.screenshot({ path: testInfo.outputPath("restored-binding.png") });
  } catch (error) {
    failures.push(error);
  } finally {
    // Attempt every restore even if setup stopped midway or another restore fails.
    const restorations = await Promise.allSettled(
      originals.map(async ({ client, command }) => {
        await client.patchDaemonConfig({ providers: { [providerId]: { command } } });
        await client.refreshProvidersSnapshot({ providers: [providerId] });
        const restored = (await client.getDaemonConfig()).config.providers[providerId];
        expect(restored.command).toEqual(command);
        expect(restored.command).not.toEqual(fixtureCommand);
        // Enabled definitions start at loading; only terminal states prove discovery settled.
        await expect
          .poll(
            async () => {
              const snapshot = await client.getProvidersSnapshot();
              if (!snapshot.entries) return false;
              for (const entry of snapshot.entries) {
                if (entry.provider !== providerId) continue;
                if (restored.removed === true) return false;
                return entry.status === "unavailable" || entry.status === "error";
              }
              return restored.removed === true;
            },
            { timeout: 60_000 },
          )
          .toBe(true);
      }),
    );
    const closures = await Promise.allSettled(clients.map((client) => client.close()));
    for (const result of [...restorations, ...closures]) {
      if (result.status === "rejected") failures.push(result.reason);
    }
  }
  if (failures.length === 1) throw failures[0];
  if (failures.length > 1)
    throw new AggregateError(failures, "Account case and runtime cleanup failures");
});

test("Add Account saves one shared definition and opens local sign-in", async ({
  page,
}, testInfo) => {
  await page.goto(origin);
  await openOwnerUnlock(page);
  await page.getByTestId("installation-password").fill(ownerPassword);
  await page.getByTestId("installation-unlock").click();
  await expect(page.getByTestId("installation-password")).not.toBeVisible();
  await page.goto(`${origin}/settings/providers`);
  await page.getByRole("button", { name: "Add provider", exact: true }).click();
  await page.getByTestId("add-codex-account").first().click();
  await page.getByTestId("codex-account-name").fill("Shared form account");
  await page.getByTestId("codex-account-create").click();
  await expect(page.getByTestId("provider-login-panel")).toBeVisible({ timeout: 60_000 });
  await expect(page.getByText("Shared across environments.", { exact: false })).toBeVisible();
  const read = async () =>
    InstallationSettingsSnapshotSchema.parse(
      await (
        await page.request.post(`${origin}/api/installation/owner/settings/read`, {
          headers: { Origin: origin },
          data: {},
        })
      ).json(),
    );
  const snapshot = await read();
  const definitions = snapshot.settings?.providerDefinitions?.filter(
    (definition) => definition.policy.label === "Shared form account",
  );
  expect(definitions).toHaveLength(1);
  const definition = definitions?.[0];
  if (!definition) throw new Error("Account form did not save the shared definition");
  expect(Object.keys(definition.bindings).sort()).toEqual(
    daemons.map((daemon) => daemon.serverId).sort(),
  );
  await expect
    .poll(
      async () =>
        Object.values((await read()).sources).every(
          (status) =>
            status.appliedRevision === snapshot.revision && status.pendingRevision === null,
        ),
      { timeout: 60_000 },
    )
    .toBe(true);
  await page.screenshot({ path: testInfo.outputPath("shared-account-form.png"), fullPage: true });
  await page.getByTestId("codex-account-done").click();
  await expect(page.getByTestId("add-codex-account-dialog")).not.toBeVisible();
});

test("provider environment exceptions disable Host access while retaining Dev and account bindings", async ({
  page,
}, testInfo) => {
  await page.goto(origin);
  await openOwnerUnlock(page);
  await page.getByTestId("installation-password").fill(ownerPassword);
  await page.getByTestId("installation-unlock").click();
  await expect(page.getByTestId("installation-password")).not.toBeVisible();
  const read = async () =>
    InstallationSettingsSnapshotSchema.parse(
      await (
        await page.request.post(`${origin}/api/installation/owner/settings/read`, {
          headers: { Origin: origin },
          data: {},
        })
      ).json(),
    );
  const initial = await read();
  const definition = initial.settings?.providerDefinitions?.find(
    (entry) => entry.providerType === "mock",
  );
  if (!definition) throw new Error("Missing shared provider fixture");
  const host = config.public.environments.find((environment) => environment.kind === "host");
  if (!host) throw new Error("Missing host fixture");
  await page.goto(`${origin}/settings/environments`);
  const hostExceptions = await openSettingsEnvironmentExceptions(page, host.serverId);
  const toggle = hostExceptions.getByRole("switch", {
    name: `Provider: ${definition.policy.label ?? definition.providerType} availability`,
    exact: true,
  });
  await expect(toggle).toBeChecked();
  await toggle.click();
  await expect(toggle).not.toBeChecked();
  await expect
    .poll(async () => (await read()).settings?.resourceExclusions[host.serverId]?.providerIds)
    .toContain(definition.id);
  await expect
    .poll(
      async () =>
        Object.values((await read()).sources).every((status) => status.pendingRevision === null),
      { timeout: 60_000 },
    )
    .toBe(true);
  for (const kind of ["host", "container"] as const) {
    const client = await connectReadyInstallationDaemon(kind);
    try {
      const localConfig = (await client.getDaemonConfig()).config;
      expect(localConfig.providers.mock.enabled !== false).toBe(kind === "container");
      expect(localConfig.providers.mock.env).toMatchObject({ FIXTURE_LOCATION: kind });
    } finally {
      await client.close();
    }
  }
  expect((await read()).settings?.providerDefinitions).toEqual(
    initial.settings?.providerDefinitions,
  );
  await toggle.scrollIntoViewIfNeeded();
  await page.screenshot({
    path: testInfo.outputPath("provider-environment-exception.png"),
    fullPage: true,
  });
  await toggle.click();
  await expect
    .poll(async () => (await read()).settings?.resourceExclusions[host.serverId]?.providerIds ?? [])
    .not.toContain(definition.id);
});

test("custom model edits from a provider sheet update both environments", async ({
  page,
}, testInfo) => {
  await page.goto(origin);
  await openOwnerUnlock(page);
  await page.getByTestId("installation-password").fill(ownerPassword);
  await page.getByTestId("installation-unlock").click();
  await expect(page.getByTestId("installation-password")).not.toBeVisible();
  await page.goto(`${origin}/settings/providers`);
  await openProviderPage(page, "mock");
  await openConnectionAction(page, null, "models");
  await page.getByRole("button", { name: "Add model", exact: true }).click();
  await page.getByTestId("custom-model-id").fill("shared-custom-model");
  await page.getByTestId("custom-model-save").click();
  await expect(page.getByTestId("custom-model-id")).not.toBeVisible();
  const read = async () =>
    InstallationSettingsSnapshotSchema.parse(
      await (
        await page.request.post(`${origin}/api/installation/owner/settings/read`, {
          headers: { Origin: origin },
          data: {},
        })
      ).json(),
    );
  await expect
    .poll(
      async () =>
        (await read()).settings?.providerDefinitions?.find(
          (definition) => definition.providerType === "mock",
        )?.policy.additionalModels,
    )
    .toEqual([{ id: "shared-custom-model", label: "shared-custom-model" }]);
  await expect
    .poll(
      async () =>
        Object.values((await read()).sources).every((status) => status.pendingRevision === null),
      { timeout: 60_000 },
    )
    .toBe(true);
  for (const kind of ["host", "container"] as const) {
    const client = await connectReadyInstallationDaemon(kind);
    try {
      expect((await client.getDaemonConfig()).config.providers.mock.additionalModels).toEqual([
        { id: "shared-custom-model", label: "shared-custom-model" },
      ]);
    } finally {
      await client.close();
    }
  }
  await page.getByTestId("provider-settings-search").fill("shared-custom-model");
  await page.getByRole("button", { name: "Remove shared-custom-model", exact: true }).click();
  await expect
    .poll(
      async () =>
        (await read()).settings?.providerDefinitions?.find(
          (definition) => definition.providerType === "mock",
        )?.policy.additionalModels,
    )
    .toEqual([]);
  await expect
    .poll(
      async () =>
        Object.values((await read()).sources).every((status) => status.pendingRevision === null),
      { timeout: 60_000 },
    )
    .toBe(true);
  await expect(
    page.getByTestId("provider-settings-sheet").getByText("shared-custom-model", { exact: true }),
  ).toHaveCount(0);
  await page.screenshot({ path: testInfo.outputPath("shared-model-editor.png"), fullPage: true });
});

for (const width of [1280, 390]) {
  test(`provider families share controls and reversible removal at ${width}px`, async ({
    page,
  }, testInfo) => {
    await page.setViewportSize({ width, height: 850 });
    await page.goto(origin);
    await openOwnerUnlock(page);
    await page.getByTestId("installation-password").fill(ownerPassword);
    await page.getByTestId("installation-unlock").click();
    await expect(page.getByTestId("installation-password")).not.toBeVisible();
    const read = async () =>
      InstallationSettingsSnapshotSchema.parse(
        await (
          await page.request.post(`${origin}/api/installation/owner/settings/read`, {
            headers: {
              Origin: origin,
              "X-Vorteo-Provider-Removal": "1",
              "X-Vorteo-Primary-Connection": "1",
            },
            data: {},
          })
        ).json(),
      );
    const before = await read();
    const originalDefinitions = before.settings?.providerDefinitions;
    const originalPrimary = before.settings?.primaryConnection;
    if (originalPrimary === undefined) throw new Error("Missing primary connection capability");
    if (!originalDefinitions) throw new Error("Missing provider definitions");
    const originals = originalDefinitions;
    const mockDefinitions = originals.filter((entry) => entry.providerType === "mock");
    expect(mockDefinitions).toHaveLength(1);
    const [mockDefinition] = mockDefinitions;
    if (!mockDefinition?.accountId) throw new Error("Missing shared Mock account fixture");
    const clients: Awaited<ReturnType<typeof connectReadyInstallationDaemon>>[] = [];
    const runtimeOriginals: {
      client: (typeof clients)[number];
      providerId: string;
      mockProviderId: string;
      command: string[];
      status: string;
    }[] = [];
    const fixtureCommand = [
      process.execPath,
      path.resolve(__dirname, "../fixtures/catalog-codex.mjs"),
    ];
    const serverIds = config.public.environments.map((environment) => environment.serverId);
    const failures: unknown[] = [];
    async function collectFailure(operation: () => Promise<void>) {
      try {
        await operation();
      } catch (error) {
        failures.push(error);
      }
    }
    try {
      async function captureCodexBindings() {
        for (const environment of config.public.environments) {
          const client = await connectReadyInstallationDaemon(environment.kind);
          clients.push(client);
          const localConfig = (await client.getDaemonConfig()).config;
          const definitions = originals.filter(
            (entry) =>
              entry.providerType === "codex" && entry.bindings[environment.serverId] === "codex",
          );
          expect(definitions).toHaveLength(1);
          const providerId = definitions[0]?.bindings[environment.serverId];
          if (!providerId) throw new Error("Missing environment Codex binding");
          const binding = ProviderOverrideSchema.parse(localConfig.providers[providerId] ?? {});
          await expect
            .poll(async () => {
              const observed = (await client.getProvidersSnapshot()).entries?.find(
                (entry) => entry.provider === providerId,
              );
              return observed !== undefined && observed.status !== "loading";
            })
            .toBe(true);
          const discovery = (await client.getProvidersSnapshot()).entries?.find(
            (entry) => entry.provider === providerId,
          );
          if (!discovery) throw new Error("Missing original Codex binding discovery");
          // Guard against a fixture runtime override leaking from an earlier case.
          expect(discovery.status).not.toBe("ready");
          const mockProviderId = mockDefinition.bindings[environment.serverId];
          if (!mockProviderId) throw new Error("Missing environment Mock binding");
          runtimeOriginals.push({
            client,
            providerId,
            mockProviderId,
            command: [...(binding.command ?? ["codex"])],
            status: discovery.status,
          });
        }
      }
      async function prepareCodexBindings() {
        for (const { client, providerId } of runtimeOriginals) {
          await client.patchDaemonConfig({
            providers: { [providerId]: { command: fixtureCommand } },
          });
          await client.refreshProvidersSnapshot({ providers: [providerId] });
          await expect
            .poll(async () =>
              (await client.getProvidersSnapshot()).entries?.find(
                (entry) => entry.provider === providerId,
              ),
            )
            .toMatchObject({ provider: providerId, enabled: true, status: "ready" });
        }
      }
      async function expectMockRuntime(enabled: boolean) {
        for (const { client, mockProviderId } of runtimeOriginals) {
          expect((await client.getDaemonConfig()).config.providers[mockProviderId].enabled).toBe(
            enabled,
          );
          await expect
            .poll(async () =>
              (await client.getProvidersSnapshot()).entries?.find(
                (entry) => entry.provider === mockProviderId,
              ),
            )
            .toMatchObject({
              provider: mockProviderId,
              enabled,
              status: enabled ? "ready" : "unavailable",
            });
        }
      }
      async function exerciseFamily() {
        // Keyboard reordering requires installed families in the same enabled group.
        await captureCodexBindings();
        const prepared = await read();
        const setup = await page.request.patch(`${origin}/api/installation/owner/settings`, {
          headers: {
            Origin: origin,
            "X-Vorteo-Provider-Removal": "1",
            "X-Vorteo-Primary-Connection": "1",
          },
          data: {
            expectedRevision: prepared.revision,
            settings: {
              providerDefinitions: originals.map((entry, index) => ({
                ...entry,
                policy: {
                  ...entry.policy,
                  order:
                    ({ mock: 0, codex: 1 } as Record<string, number>)[entry.providerType] ??
                    index + 2,
                  ...(entry.providerType === "codex" &&
                  Object.values(entry.bindings).every((id) => id === "codex")
                    ? { enabled: true }
                    : {}),
                },
              })),
            },
          },
        });
        expect(setup.ok()).toBe(true);
        const setupSnapshot = InstallationSettingsSnapshotSchema.parse(await setup.json());
        const setupDefinitions = setupSnapshot.settings?.providerDefinitions;
        if (!setupDefinitions) throw new Error("Missing provider definitions in setup response");
        await waitForSettingsConvergence({
          read,
          poll: expect.poll,
          minimumRevision: setupSnapshot.revision,
          providerDefinitions: setupDefinitions,
          serverIds,
        });
        await prepareCodexBindings();

        await page.goto(`${origin}/settings/providers`);
        const family = page.getByTestId("provider-family-mock").filter({ visible: true });
        await expect(family).toHaveCount(1);
        await expect(page.locator('[data-testid^="shared-provider-environment-"]')).toHaveCount(0);
        await expect(page.getByTestId("host-page-add-provider-card")).toHaveCount(0);
        const enabled = family.getByRole("switch", { name: "Enable Mock", exact: true });
        await expect(enabled).toBeChecked();
        const codexFamily = page.getByTestId("provider-family-codex").filter({ visible: true });
        await expect(
          codexFamily.getByRole("switch", { name: "Enable Codex", exact: true }),
        ).toBeChecked();
        if (width === 1280) {
          const handle = family.getByTestId("provider-family-drag-mock");
          await handle.focus();
          await page.keyboard.press("Space");
          await expect(handle).toHaveAttribute("aria-pressed", "true");
          await page.keyboard.press("ArrowDown");
          // Wait for this sortable context's accessible target state before dropping.
          await expect(
            family.locator("xpath=../..").locator(':scope > [id^="DndLiveRegion-"]'),
          ).toContainText("over droppable area codex");
          await page.keyboard.press("Space");
          await expect
            .poll(
              async () =>
                (await read()).settings?.providerDefinitions?.find(
                  (entry) => entry.providerType === "mock",
                )?.policy.order,
            )
            .toBe(1);
        }
        const beforeDisable = await read();
        const beforeDisableDefinitions = beforeDisable.settings?.providerDefinitions;
        if (!beforeDisableDefinitions)
          throw new Error("Missing provider definitions before Mock disable");
        const disableResponse = page.waitForResponse(
          (response) =>
            response.url() === `${origin}/api/installation/owner/settings` &&
            response.request().method() === "PATCH",
        );
        const mockIsPrimary = mockDefinitions.some(
          (definition) => definition.id === beforeDisable.settings?.primaryConnection?.providerId,
        );
        if (mockIsPrimary) {
          const confirmation = page.waitForEvent("dialog");
          const disabling = enabled.click();
          const dialog = await confirmation;
          expect(dialog.message()).toMatch(/^Turn off Mock\?/);
          await dialog.accept();
          await disabling;
        } else {
          await enabled.click();
        }
        const disabled = await disableResponse;
        expect(disabled.ok()).toBe(true);
        const disabledSnapshot = InstallationSettingsSnapshotSchema.parse(await disabled.json());
        await waitForSettingsConvergence({
          read,
          poll: expect.poll,
          minimumRevision: disabledSnapshot.revision,
          providerDefinitions: beforeDisableDefinitions.map((entry) =>
            entry.providerType === "mock"
              ? Object.assign({}, entry, {
                  policy: Object.assign({}, entry.policy, { enabled: false }),
                })
              : entry,
          ),
          serverIds,
        });
        await expectMockRuntime(false);
        await expect(enabled).toBeVisible();
        await expect(enabled).not.toBeChecked();
        const enableResponse = page.waitForResponse(
          (response) =>
            response.url() === `${origin}/api/installation/owner/settings` &&
            response.request().method() === "PATCH",
        );
        await enabled.click();
        const reenabled = await enableResponse;
        expect(reenabled.ok()).toBe(true);
        const enabledSnapshot = InstallationSettingsSnapshotSchema.parse(await reenabled.json());
        await waitForSettingsConvergence({
          read,
          poll: expect.poll,
          minimumRevision: enabledSnapshot.revision,
          providerDefinitions: beforeDisableDefinitions.map((entry) =>
            entry.providerType === "mock"
              ? Object.assign({}, entry, {
                  policy: Object.assign({}, entry.policy, { enabled: true }),
                })
              : entry,
          ),
          serverIds,
        });
        await expectMockRuntime(true);
        await expect(enabled).toBeChecked();
        await family.getByTestId("provider-family-open-mock").click();
        const connections = family
          .getByTestId("provider-detail-connections")
          .filter({ visible: true });
        await expect(connections).toBeVisible();
        await connections.getByTestId(`provider-connection-menu-${mockDefinition.id}`).click();
        await page
          .getByRole("menuitem", { name: "Rename", exact: true })
          .filter({ visible: true })
          .click();
        await page
          .getByTestId("shared-provider-rename-dialog-input")
          .filter({ visible: true })
          .fill("Renamed fixture account");
        await page
          .getByTestId("shared-provider-rename-dialog-submit")
          .filter({ visible: true })
          .click();
        await expect(page.getByTestId("shared-provider-rename-dialog")).not.toBeVisible();
        await expect(
          connections.getByText("Renamed fixture account", { exact: true }),
        ).toBeVisible();
        const beforeRemoval = await read();
        expect(
          beforeRemoval.settings?.providerDefinitions?.find(
            (entry) => entry.id === mockDefinition.id,
          )?.policy.label,
        ).toBe("Renamed fixture account");
        const beforeRemovalDefinitions = beforeRemoval.settings?.providerDefinitions;
        if (!beforeRemovalDefinitions)
          throw new Error("Missing provider definitions before removal");
        const expectedRemoved = beforeRemovalDefinitions.map((entry) =>
          entry.providerType === "mock"
            ? Object.assign({}, entry, {
                removed: true,
                policy: Object.assign({}, entry.policy, { enabled: false }),
              })
            : entry,
        );
        const removalResponse = page.waitForResponse(
          (response) =>
            response.url() === `${origin}/api/installation/owner/settings` &&
            response.request().method() === "PATCH",
        );
        const dialog = page.waitForEvent("dialog");
        // Remove provider lives in the provider header's menu.
        await family.getByTestId("provider-family-menu-mock").click();
        const click = page.getByTestId("provider-detail-remove-mock").click();
        const removalDialog = await dialog;
        expect(removalDialog.message()).toMatch(/^Remove Mock from Vorteo\?/);
        await removalDialog.accept();
        await click;
        const removal = await removalResponse;
        expect(removal.ok()).toBe(true);
        const removedSnapshot = InstallationSettingsSnapshotSchema.parse(await removal.json());
        await waitForSettingsConvergence({
          read,
          poll: expect.poll,
          minimumRevision: removedSnapshot.revision,
          providerDefinitions: expectedRemoved,
          serverIds,
        });
        await expect(family).toHaveCount(0);
        const removed = (await read()).settings?.providerDefinitions?.filter(
          (entry) => entry.providerType === "mock",
        );
        expect(removed?.map((entry) => entry.id)).toEqual(
          originals.filter((entry) => entry.providerType === "mock").map((entry) => entry.id),
        );
        expect(removed?.every((entry) => entry.removed && entry.policy.enabled === false)).toBe(
          true,
        );
        await page
          .getByRole("button", { name: "Add provider", exact: true })
          .filter({ visible: true })
          .click();
        const addSheet = page
          .getByRole("dialog", { name: "Add provider", exact: true })
          .filter({ visible: true });
        const restoreResponse = page.waitForResponse(
          (response) =>
            response.url() === `${origin}/api/installation/owner/settings` &&
            response.request().method() === "PATCH",
        );
        await addSheet
          .getByText("Mock", { exact: true })
          .locator("..")
          .getByRole("button", { name: "Restore provider", exact: true })
          .click();
        const restoration = await restoreResponse;
        expect(restoration.ok()).toBe(true);
        const restoredSnapshot = InstallationSettingsSnapshotSchema.parse(await restoration.json());
        await waitForSettingsConvergence({
          read,
          poll: expect.poll,
          minimumRevision: restoredSnapshot.revision,
          providerDefinitions: expectedRemoved.map((entry) =>
            entry.providerType === "mock" ? Object.assign({}, entry, { removed: false }) : entry,
          ),
          serverIds,
        });
        await addSheet.getByRole("button", { name: "Close", exact: true }).click();
        await expect(addSheet).not.toBeVisible();
        await expectMockRuntime(false);
        await expect(enabled).toBeVisible();
        await expect(enabled).not.toBeChecked();
        await page.screenshot({
          path: testInfo.outputPath("provider-families.png"),
          fullPage: true,
        });
      }
      await collectFailure(exerciseFamily);
      async function restoreDefinitions() {
        const latest = await read();
        const cleanup = await page.request.patch(`${origin}/api/installation/owner/settings`, {
          headers: {
            Origin: origin,
            "X-Vorteo-Provider-Removal": "1",
            "X-Vorteo-Primary-Connection": "1",
          },
          data: {
            expectedRevision: latest.revision,
            settings: { providerDefinitions: originals, primaryConnection: originalPrimary },
          },
        });
        expect(cleanup.ok()).toBe(true);
        const cleaned = InstallationSettingsSnapshotSchema.parse(await cleanup.json());
        await waitForSettingsConvergence({
          read,
          poll: expect.poll,
          minimumRevision: cleaned.revision,
          providerDefinitions: originals,
          serverIds,
        });
        expect((await read()).settings?.primaryConnection).toEqual(originalPrimary);
      }
      await collectFailure(restoreDefinitions);
      for (const original of runtimeOriginals) {
        async function restoreCodexCommand() {
          const { client, providerId, command } = original;
          await client.patchDaemonConfig({ providers: { [providerId]: { command } } });
          await expect
            .poll(
              async () => (await client.getDaemonConfig()).config.providers[providerId]?.command,
            )
            .toEqual(command);
        }
        await collectFailure(restoreCodexCommand);
        async function restoreCodexDiscovery() {
          const { client, providerId, status } = original;
          await client.refreshProvidersSnapshot({ providers: [providerId] });
          await expect
            .poll(
              async () =>
                (await client.getProvidersSnapshot()).entries?.find(
                  (entry) => entry.provider === providerId,
                )?.status,
            )
            .toBe(status);
        }
        await collectFailure(restoreCodexDiscovery);
      }
    } catch (error) {
      failures.push(error);
    } finally {
      for (const client of clients) await collectFailure(() => client.close());
    }
    if (failures.length === 1) throw failures[0];
    if (failures.length > 1)
      throw new AggregateError(failures, "Provider family case and cleanup failures");
  });
}

test("catalog enrollment failure stays visible and does not install an independent runtime", async ({
  page,
}, testInfo) => {
  await page.goto(origin);
  await openOwnerUnlock(page);
  await page.getByTestId("installation-password").fill(ownerPassword);
  await page.getByTestId("installation-unlock").click();
  await expect(page.getByTestId("installation-password")).not.toBeVisible();
  await page.goto(`${origin}/settings/providers`);
  await page.getByRole("button", { name: "Add provider", exact: true }).click();
  await page.getByTestId("provider-catalog-search").fill("Auggie");
  const add = page
    .getByTestId("host-page-add-provider-card")
    .getByRole("button", { name: "Add", exact: true });
  await expect(add).toBeEnabled();
  const journal = path.join(root, "shared-settings", "state.json");
  const backup = path.join(root, "shared-settings", "state.enrollment-backup.json");
  await rename(journal, backup);
  await mkdir(journal);
  try {
    await add.click();
    await expect(page.getByTestId("provider-install-error")).toContainText(
      "Unable to access shared installation settings",
    );
    await expect(add).toBeEnabled();
    await add.click();
    await expect(page.getByTestId("provider-install-error")).toBeVisible();
    await expect(add).toBeEnabled();
    const snapshot = InstallationSettingsSnapshotSchema.parse(
      await (
        await page.request.post(`${origin}/api/installation/owner/settings/read`, {
          headers: { Origin: origin },
          data: {},
        })
      ).json(),
    );
    expect(
      snapshot.settings?.providerDefinitions?.filter((entry) => entry.id === "catalog/acp/auggie"),
    ).toEqual([]);
    const client = await connectReadyInstallationDaemon("host");
    try {
      expect((await client.getDaemonConfig()).config.providers.auggie).toBeUndefined();
    } finally {
      await client.close();
    }
    await page.getByTestId("provider-install-error").scrollIntoViewIfNeeded();
    await page.screenshot({ path: testInfo.outputPath("catalog-install-error.png") });
  } finally {
    await rm(journal, { recursive: true });
    await rename(backup, journal);
  }
});

test("catalog runtime enrollment reuses one disabled shared provider across both environments", async ({
  page,
}, testInfo) => {
  await page.goto(origin);
  await openOwnerUnlock(page);
  await page.getByTestId("installation-password").fill(ownerPassword);
  await page.getByTestId("installation-unlock").click();
  await expect(page.getByTestId("installation-password")).not.toBeVisible();
  const read = async () =>
    InstallationSettingsSnapshotSchema.parse(
      await (
        await page.request.post(`${origin}/api/installation/owner/settings/read`, {
          headers: { Origin: origin },
          data: {},
        })
      ).json(),
    );
  const initial = await read();
  const id = "catalog/acp/auggie";
  const created = await page.request.patch(`${origin}/api/installation/owner/settings`, {
    headers: { Origin: origin },
    data: {
      expectedRevision: initial.revision,
      settings: {
        providerDefinitions: [
          ...(initial.settings?.providerDefinitions ?? []),
          {
            id,
            providerType: "auggie",
            bindings: {},
            policy: { label: "Shared catalog runtime", enabled: false },
          },
        ],
      },
    },
  });
  expect(created.ok()).toBe(true);
  await page.goto(`${origin}/settings/providers`);
  await expect(
    page.getByTestId("shared-provider-off-list").getByTestId("provider-family-auggie"),
  ).toBeVisible();
  await page.getByRole("button", { name: "Add provider", exact: true }).click();
  for (const kind of ["host", "container"] as const) {
    // Installs run on Host by default; the Dev container is the explicit exception.
    if (kind === "container")
      await page
        .getByTestId("provider-add-sheet")
        .getByRole("button", { name: "Install in Dev container instead", exact: true })
        .click();
    await page.getByTestId("provider-catalog-search").fill("Auggie");
    const add = page
      .getByTestId("host-page-add-provider-card")
      .getByRole("button", { name: "Add", exact: true });
    await add.click();
    const client = await connectReadyInstallationDaemon(kind);
    try {
      await expect
        .poll(async () => (await client.getDaemonConfig()).config.providers.auggie)
        .toMatchObject({
          extends: "acp",
          label: "Shared catalog runtime",
          enabled: false,
        });
    } finally {
      await client.close();
    }
    await expect(
      page
        .getByTestId("host-page-add-provider-card")
        .getByRole("button", { name: "Adding", exact: true }),
    ).toHaveCount(0);
    await expect(add).toHaveCount(0);
    await expect(page.getByTestId("provider-install-error")).toHaveCount(0);
  }
  const definitions = (await read()).settings?.providerDefinitions?.filter(
    (entry) => entry.id === id,
  );
  expect(definitions).toEqual([
    {
      id,
      providerType: "auggie",
      bindings: Object.fromEntries(daemons.map((daemon) => [daemon.serverId, "auggie"])),
      policy: { label: "Shared catalog runtime", enabled: false },
    },
  ]);
  await page
    .getByTestId("provider-add-sheet")
    .getByRole("button", { name: "Close", exact: true })
    .click();
  await page.getByTestId("provider-family-auggie").scrollIntoViewIfNeeded();
  await page.screenshot({ path: testInfo.outputPath("shared-catalog-enrollment.png") });
});

test("browser tools share one default with explicit environment exceptions", async ({
  page,
}, info) => {
  await page.goto(origin);
  await openOwnerUnlock(page);
  await page.getByTestId("installation-password").fill(ownerPassword);
  await page.getByTestId("installation-unlock").click();
  await expect(page.getByTestId("installation-password")).not.toBeVisible();
  await page.goto(`${origin}/settings/agents`);
  const toggle = page.getByTestId("host-page-browser-tools-switch");
  await expect(toggle).not.toBeChecked();
  await toggle.click();
  await expect(toggle).toBeChecked();
  for (const kind of ["host", "container"] as const) {
    const client = await connectReadyInstallationDaemon(kind);
    try {
      await expect
        .poll(async () => (await client.getDaemonConfig()).config.browserTools.enabled)
        .toBe(true);
      await expect(client.patchDaemonConfig({ browserTools: { enabled: false } })).rejects.toThrow(
        "installation coordinator",
      );
      expect((await client.getDaemonConfig()).config.browserTools.enabled).toBe(true);
    } finally {
      await client.close();
    }
  }
  await page.goto(`${origin}/settings/environments`);
  const dev = daemons[0]!;
  const availability = (await openSettingsEnvironmentExceptions(page, dev.serverId)).getByRole(
    "switch",
    { name: "Browser tools availability", exact: true },
  );
  await expect(availability).toBeChecked();
  await availability.click();
  await expect(availability).not.toBeChecked();
  for (const kind of ["host", "container"] as const) {
    const client = await connectReadyInstallationDaemon(kind);
    try {
      await expect
        .poll(async () => (await client.getDaemonConfig()).config.browserTools.enabled)
        .toBe(kind === "host");
    } finally {
      await client.close();
    }
  }
  await page.screenshot({
    path: info.outputPath("browser-environment-exception.png"),
    fullPage: true,
  });
  await page.goto(`${origin}/settings/agents`);
  await expect(toggle).toBeChecked();
  await page.route(
    "**/api/installation/owner/settings",
    async (route) => {
      if (route.request().method() !== "PATCH") return route.continue();
      const data = route.request().postDataJSON();
      const response = await route.fetch({ postData: { ...data, expectedRevision: 0 } });
      await route.fulfill({ response });
    },
    { times: 1 },
  );
  await toggle.click();
  await expect(page.getByTestId("host-page-browser-tools-error")).toBeVisible();
  await expect(toggle).toBeChecked();
  await toggle.click();
  await expect(toggle).not.toBeChecked();
  await expect(page.getByTestId("host-page-browser-tools-error")).not.toBeVisible();
  for (const kind of ["host", "container"] as const) {
    const client = await connectReadyInstallationDaemon(kind);
    try {
      await expect
        .poll(async () => (await client.getDaemonConfig()).config.browserTools.enabled)
        .toBe(false);
    } finally {
      await client.close();
    }
  }
});

test("shared policy saves preserve drafts and show retryable errors", async ({ page }, info) => {
  await page.goto(origin);
  await openOwnerUnlock(page);
  await page.getByTestId("installation-password").fill(ownerPassword);
  await page.getByTestId("installation-unlock").click();
  await expect(page.getByTestId("installation-password")).not.toBeVisible();
  const rejectNextSave = async () => {
    await page.route(
      "**/api/installation/owner/settings",
      async (route) => {
        if (route.request().method() !== "PATCH") return route.continue();
        const data = route.request().postDataJSON();
        const response = await route.fetch({ postData: { ...data, expectedRevision: 0 } });
        await route.fulfill({ response });
      },
      { times: 1 },
    );
  };
  for (const field of [
    { section: "agents", card: "host-page-inject-mcp-card", property: "mcp" },
    {
      section: "workspaces",
      card: "host-page-auto-archive-merged-workspaces-card",
      property: "autoArchiveAfterMerge",
    },
    {
      // Hooks live in the Agents section's Advanced group, which the metadata pane hosts.
      section: "metadata",
      card: "host-page-terminal-agent-hooks-card",
      property: "enableTerminalAgentHooks",
    },
  ] as const) {
    await page.goto(`${origin}/settings/${field.section}`);
    const card = page.getByTestId(field.card);
    const toggle = card.getByRole("switch");
    await expect(toggle).toBeVisible();
    const before = await toggle.isChecked();
    await rejectNextSave();
    await toggle.click();
    await expect(card.getByRole("alert")).toBeVisible();
    await expect(toggle).toBeChecked({ checked: before });
    await toggle.click();
    await expect(toggle).toBeChecked({ checked: !before });
    await expect(card.getByRole("alert")).not.toBeVisible();
    for (const kind of ["host", "container"] as const) {
      const client = await connectReadyInstallationDaemon(kind);
      try {
        await expect
          .poll(async () => {
            const settings = (await client.getDaemonConfig()).config;
            return field.property === "mcp"
              ? settings.mcp.injectIntoAgents
              : settings[field.property];
          })
          .toBe(!before);
      } finally {
        await client.close();
      }
    }
  }
  await page.goto(`${origin}/settings/agents`);
  await page.getByTestId("host-page-append-system-prompt-edit").click();
  const draft = page.getByTestId("host-page-append-system-prompt-input");
  await draft.fill("Keep my unsaved instructions");
  const response = await page.request.post(`${origin}/api/installation/owner/settings/read`, {
    headers: { Origin: origin },
  });
  const snapshot = await response.json();
  const concurrent = await page.request.patch(`${origin}/api/installation/owner/settings`, {
    headers: { Origin: origin },
    data: {
      expectedRevision: snapshot.revision,
      settings: { appendSystemPrompt: "Concurrent saved instructions" },
    },
  });
  expect(concurrent.ok()).toBe(true);
  await rejectNextSave();
  await page.getByTestId("host-page-append-system-prompt-save").click();
  const sheet = page.getByTestId("host-page-append-system-prompt-sheet");
  await expect(
    page.getByRole("alert").filter({ hasText: "Shared settings changed" }),
  ).toBeVisible();
  await expect(page.getByTestId("host-page-append-system-prompt-card")).toContainText(
    "Concurrent saved instructions",
  );
  await expect(draft).toHaveValue("Keep my unsaved instructions");
  await page.screenshot({
    path: info.outputPath("shared-settings-draft-conflict.png"),
    fullPage: true,
  });
  await page.getByTestId("host-page-append-system-prompt-save").click();
  await expect(sheet).not.toBeVisible();
  for (const kind of ["host", "container"] as const) {
    const client = await connectReadyInstallationDaemon(kind);
    try {
      await expect
        .poll(async () => (await client.getDaemonConfig()).config.appendSystemPrompt)
        .toContain("Keep my unsaved instructions");
    } finally {
      await client.close();
    }
  }
  await page.goto(`${origin}/settings/environments`);
  // Environments lists one row per environment; tabs are gone.
  await expect(page.locator('[data-testid^="settings-environment-row-"]').first()).toBeVisible();
  await expect(page.getByTestId("host-page-restart-button")).toHaveCount(0);
  const details = await openSystemDetails(page, "Dev");
  await expect(details.getByTestId("installation-card")).toBeVisible();
  await expect(page.getByTestId("host-page-restart-button")).toHaveCount(0);
  await expect(page.getByTestId("installation-password")).not.toBeVisible();
});

for (const sourceKind of ["host", "container"] as const) {
  test(`new tasks switch from ${sourceKind} without abandoning the draft or workspace`, async ({
    page,
  }, info) => {
    const sourceIndex = sourceKind === "host" ? 1 : 0;
    const destinationIndex = sourceKind === "host" ? 0 : 1;
    const destinationKind = sourceKind === "host" ? "container" : "host";
    const sourceDaemon = daemons[sourceIndex]!;
    const destinationDaemon = daemons[destinationIndex]!;
    const source = await connectInstallationDaemon(config, sourceKind);
    const destination = await connectInstallationDaemon(config, destinationKind);
    const sourceDirectory = path.join(sourceDaemon.paseoHome, "draft-source");
    const destinationDirectory = path.join(destinationDaemon.paseoHome, "draft-destination");
    await mkdir(sourceDirectory, { recursive: true });
    await mkdir(destinationDirectory, { recursive: true });
    try {
      const created = await source.createWorkspace({
        source: { kind: "directory", path: sourceDirectory },
        title: "Mixed environment work",
      });
      if (!created.workspace) throw new Error(created.error ?? "Missing test workspace");
      const workspace = created.workspace;
      const before = (await destination.fetchWorkspaces()).entries.map((item) => item.id);
      const uploadDirectory = path.join(destinationDaemon.paseoHome, "uploads");
      const previousUploads = await readdir(uploadDirectory, { recursive: true }).catch(
        () => [] as string[],
      );
      await page.goto(origin);
      await openOwnerUnlock(page);
      await page.getByTestId("installation-password").fill(ownerPassword);
      await page.getByTestId("installation-unlock").click();
      await expect(page.getByTestId("installation-password")).not.toBeVisible();
      await withAlternativeMockDefault(page, async () => {
        const openDraft = (id: string) =>
          page.goto(
            `${origin}${buildHostWorkspaceOpenRoute(sourceDaemon.serverId, workspace.id, `draft:${id}`)}`,
          );
        await openDraft(`environment-${sourceKind}`);
        await expectComposerVisible(page, { timeout: 60_000 });
        await fillComposerDraft(page, "Keep this exact draft while switching environments.");
        await page.getByRole("button", { name: "Add attachment", exact: true }).click();
        const chooser = page.waitForEvent("filechooser");
        await page.getByText("Upload file", { exact: true }).click();
        await (
          await chooser
        ).setFiles({
          name: "environment-notes.txt",
          mimeType: "text/plain",
          buffer: Buffer.from("Keep these attachment bytes."),
        });
        await expect(page.getByTestId("composer-file-attachment-pill")).toContainText(
          "environment-notes.txt",
        );
        await expect(page.getByTestId("task-environment")).toHaveCount(0);
        await expect(page.getByTestId("new-workspace-profile-selector")).toBeVisible();
        if (info.project.name === "phone")
          await page.getByTestId("preset-section-environment").click();
        if (destinationKind === "host") page.once("dialog", (dialog) => void dialog.accept());
        await page.getByTestId(`preset-environment-${destinationDaemon.serverId}`).click();
        await expect(
          page.getByText(
            `Choose this workspace's folder in ${destinationKind === "host" ? "Host" : "Dev container"}.`,
          ),
        ).toBeVisible();
        await expect(page.getByTestId("preset-handoff-modal")).toHaveCount(0);
        expect((await destination.fetchWorkspaces()).entries.map((item) => item.id)).toEqual(
          before,
        );
        await page.getByTestId("task-environment-folder").click();
        await page.getByTestId("project-directory-host-path").fill("/missing-task-directory");
        await page.getByTestId("project-directory-open-path").click();
        await expect(page.getByTestId("project-directory-error")).toBeVisible();
        await page.getByRole("button", { name: "Shared folders", exact: true }).click();
        await page.getByTestId("project-directory-root-home").click();
        await page.getByTestId("project-directory-child-draft-destination").click();
        await page.getByRole("button", { name: "Select this folder", exact: true }).click();
        await expect(page.getByTestId("task-environment")).toHaveCount(0);
        await expect(page.getByRole("textbox", { name: "Message agent..." }).first()).toHaveValue(
          "Keep this exact draft while switching environments.",
        );
        await page.screenshot({
          path: info.outputPath("task-environment-draft.png"),
          fullPage: true,
        });
        await expect(page.getByTestId("new-workspace-profile-selector")).toBeVisible();
        if (info.project.name === "desktop") {
          await expect(page.getByTestId("preset-environment-card")).toBeVisible();
        } else {
          await expect(page.getByTestId("preset-section-environment")).toBeVisible();
        }
        if (info.project.name === "phone") await page.getByTestId("preset-section-account").click();
        await page.getByTestId("preset-account-mock").click();
        if (info.project.name === "phone")
          await expect(page.getByTestId("preset-section-profile")).toHaveAttribute(
            "aria-label",
            "3. Profile: Selection baseline",
          );
        await page.getByRole("button", { name: "Browser handoff", exact: true }).click();
        if (info.project.name === "phone")
          await expect(page.getByTestId("preset-section-profile")).toHaveAttribute(
            "aria-label",
            "3. Profile: Browser handoff",
          );
        await page.getByRole("button", { name: "Send message", exact: true }).click();
        await expect
          .poll(async () => {
            let count = 0;
            for (const { agent } of (await destination.fetchAgents()).entries) {
              if (agent.cwd === destinationDirectory) count += 1;
            }
            return count;
          })
          .toBe(1);
        const task = (await destination.fetchAgents()).entries.find(
          ({ agent }) => agent.cwd === destinationDirectory,
        )!.agent;
        expect(task).toMatchObject({
          provider: "mock",
          model: "ten-second-stream",
          currentModeId: "load-test",
          profile: { id: "shared-profile/mock/handoff", name: "Browser handoff" },
        });
        await expect(page.getByTestId("agent-preset-selector")).toHaveAttribute(
          "aria-label",
          /^Profile \(Browser handoff,/,
        );

        const uploadedFiles = (await readdir(uploadDirectory, { recursive: true })).filter(
          (file) => file.endsWith("environment-notes.txt") && !previousUploads.includes(file),
        );
        expect(uploadedFiles).toHaveLength(1);
        expect(await readFile(path.join(uploadDirectory, uploadedFiles[0]!), "utf8")).toBe(
          "Keep these attachment bytes.",
        );
        const companion = (await destination.fetchWorkspaces()).entries.find(
          (item) => item.id === task.workspaceId,
        )!;
        expect(companion.projectMembership?.environmentOwner).toEqual({
          serverId: sourceDaemon.serverId,
          workspaceId: workspace.id,
        });
        await expect(page).toHaveURL(
          new RegExp(`/h/${sourceDaemon.serverId}/workspace/${workspace.id}`),
        );
        await page.reload();
        await expectComposerVisible(page, { timeout: 60_000 });
        if (info.project.name === "desktop") {
          await expect(
            page.getByTestId(`sidebar-workspace-row-${sourceDaemon.serverId}:${workspace.id}`),
          ).toBeVisible();
          await expect(
            page.getByTestId(`sidebar-workspace-row-${destinationDaemon.serverId}:${companion.id}`),
          ).toHaveCount(0);
        }
        await page.screenshot({
          path: info.outputPath("mixed-environment-workspace.png"),
          fullPage: true,
        });
        await openDraft(`second-environment-${sourceKind}`);
        await expectComposerVisible(page, { timeout: 60_000 });
        await expect(page.getByTestId("task-environment")).toHaveCount(0);
        await expect(page.getByTestId("new-workspace-profile-selector")).toBeVisible();
        if (info.project.name === "phone")
          await page.getByTestId("preset-section-environment").click();
        if (destinationKind === "host") page.once("dialog", (dialog) => void dialog.accept());
        await page.getByTestId(`preset-environment-${destinationDaemon.serverId}`).click();
        await expect(page.getByText(destinationDirectory, { exact: true })).toBeVisible();
        await expect(page.getByTestId("task-environment-folder")).toHaveCount(0);
        expect(
          (await destination.fetchWorkspaces()).entries.filter((item) => !before.includes(item.id)),
        ).toHaveLength(1);
        await page.goto(`${origin}/new?serverId=${sourceDaemon.serverId}`);
        await expectComposerVisible(page, { timeout: 60_000 });
        await fillComposerDraft(page, "Keep the new workspace draft too.");
        await expect(page.getByTestId("new-workspace-environment")).toHaveCount(0);
        await expect(page.getByTestId("new-workspace-profile-selector")).toBeVisible();
        if (info.project.name === "phone")
          await page.getByTestId("preset-section-environment").click();
        if (destinationKind === "host") page.once("dialog", (dialog) => void dialog.accept());
        await page.getByTestId(`preset-environment-${destinationDaemon.serverId}`).click();
        await expect(page.getByRole("textbox", { name: "Message agent..." }).first()).toHaveValue(
          "Keep the new workspace draft too.",
        );
        await expect(page.getByTestId("preset-handoff-modal")).toHaveCount(0);
        await expect(page.getByTestId("new-workspace-environment")).toHaveCount(0);
        await expect(
          page.getByRole("button", { name: /^(Send message|Create)$/ }),
        ).toBeInViewport();
        await page.screenshot({
          path: info.outputPath("new-workspace-environment.png"),
          fullPage: true,
        });
      });
    } finally {
      await source.close();
      await destination.close();
    }
  });
}

for (const target of ["host", "container-daemon"]) {
  test(`source batch review for ${target} shows contributions and rejects a changed revision`, async ({
    page,
  }, info) => {
    const id = randomUUID();
    const revision = randomUUID();
    const update = {
      sourceCommit: "a".repeat(40),
      baseCommit: "b".repeat(40),
      sha256: "c".repeat(64),
      bytes: 100,
    };
    const job = {
      id,
      revision,
      target,
      requestedBy: "host-agent",
      reason: "Combined update",
      createdAt: new Date().toISOString(),
      expiresAt: "9999-12-31T23:59:59.999Z",
      status: "pending",
      detail: "Review combined source",
      update,
      sourceBatch: {
        status: "ready",
        contributions: [
          "Superseded sidebar correction",
          "Sidebar correction",
          "Complementary workflow",
        ].map((reason, index) => ({
          id: randomUUID(),
          update,
          reason,
          requestedBy: "container-agent",
          createdAt: new Date().toISOString(),
          status: index === 0 ? "superseded" : "included",
          detail: "Included",
        })),
      },
    };
    await page.route("**/api/installation/owner/restarts/query?*", async (route) => {
      expect(route.request().url()).toContain("sourceBatches=1");
      expect(route.request().url()).toContain("containerSourceUpdates=1");
      await route.fulfill({ json: [job] });
    });
    const decisions: unknown[] = [];
    await page.route(`**/api/installation/owner/restarts/${id}/decision?*`, async (route) => {
      expect(route.request().url()).toContain("containerSourceUpdates=1");
      decisions.push(route.request().postDataJSON());
      await route.fulfill({
        status: 409,
        json: { error: "Restart request is missing or changed" },
      });
    });
    await page.goto(`${origin}/settings/general?installation=1&restart=${id}`);
    await openOwnerUnlock(page);
    await page.getByTestId("installation-password").fill(ownerPassword);
    await page.getByTestId("installation-unlock").click();
    const card = page.getByTestId(`restart-request-${id}`);
    await expect(card.getByRole("button")).toHaveText([
      "Details",
      "Install update and restart",
      "Cancel",
    ]);
    await expect(card).not.toContainText(update.sha256);
    await expect(card).not.toContainText("Complementary workflow");
    await card.getByTestId(`restart-details-${id}`).click();
    await expect(card.getByRole("button")).toHaveText([
      "Details",
      "Previous submissions (1)",
      "Install update and restart",
      "Cancel",
    ]);
    await expect(
      card.getByText("Superseded sidebar correction (superseded)", { exact: true }),
    ).toHaveCount(0);
    await card.getByTestId(`source-history-${id}`).click();
    await expect(
      card.getByText("Superseded sidebar correction (superseded)", { exact: true }),
    ).toBeVisible();
    await card.getByTestId(`source-history-${id}`).click();
    await expect(
      card.getByText("Superseded sidebar correction (superseded)", { exact: true }),
    ).toHaveCount(0);
    await expect(card).toContainText("Sidebar correction");
    await expect(card).toContainText("Complementary workflow");
    await expect(card).toContainText(update.sourceCommit);
    await expect(card).toContainText(update.sha256);
    const scope = target === "host" ? "Install interface and Host daemon" : "Install Dev daemon";
    await expect(card).toContainText(scope);
    await expect(page.getByTestId(`restart-force-${id}`)).toHaveCount(0);
    await card.getByRole("button", { name: "Install update and restart", exact: true }).click();
    await expect(
      page.getByRole("alert").filter({ hasText: "Restart request is missing or changed" }).first(),
    ).toBeVisible();
    expect(decisions).toEqual([{ revision, decision: "approve", updateSha256: update.sha256 }]);
    await card.screenshot({ path: info.outputPath("source-batch-review.png") });
  });
}

test("supervisor maintenance is visible and cancellable without offering an initial force restart", async ({
  page,
}, testInfo) => {
  const created = await request("restart-requests", hostToken, {
    target: "container-daemon",
    reason: "Repair the Dev profile launcher. Dev tasks and terminals will reconnect.",
    supervisorPlanSha256: "a".repeat(64),
  });
  expect(created.status).toBe(201);
  const job = RestartJobSchema.parse(await created.json());
  await page.goto(`${origin}/settings/general?installation=1&restart=${job.id}`);
  await openOwnerUnlock(page);
  await page.getByTestId("installation-password").fill(ownerPassword);
  await page.getByTestId("installation-unlock").click();
  const card = page.getByTestId(`restart-request-${job.id}`);
  await expect(card).toContainText("Dev supervisor");
  await expect(page.getByTestId(`restart-finish-${job.id}`)).toBeEnabled({ timeout: 30_000 });
  await expect(card.getByRole("button")).toHaveText([
    "Details",
    "Finish turns and restart",
    "Cancel",
  ]);
  await expect(page.getByTestId(`restart-force-${job.id}`)).toHaveCount(0);
  await card.getByRole("button", { name: "Details", exact: true }).click();
  await expect(card).toContainText("a".repeat(64));
  await page.screenshot({
    path: testInfo.outputPath("supervisor-maintenance-review.png"),
    fullPage: true,
  });
  await card.getByRole("button", { name: "Cancel", exact: true }).click();
  await expect(
    card.getByRole("button", { name: "Finish turns and restart", exact: true }),
  ).toHaveCount(0);
  const outcome = await fetch(`${origin}/api/installation/restart-requests/${job.id}`, {
    headers: { Authorization: `Bearer ${hostToken}`, Origin: origin },
  });
  expect((await outcome.json()).status).toBe("rejected");
});

test("new shared project workspace follows the existing profile environment selector", async ({
  page,
}, info) => {
  const host = await connectInstallationDaemon(config, "host");
  const dev = await connectInstallationDaemon(config, "container");
  const membership = { key: `shared-project-${randomUUID()}`, name: "Shared creation project" };
  const clients = [dev, host];
  const directories: string[] = [];
  try {
    for (const [index, client] of clients.entries()) {
      const directory = path.join(daemons[index]!.paseoHome, "shared-creation");
      directories.push(directory);
      await mkdir(directory, { recursive: true });
      const created = await client.createWorkspace({
        source: { kind: "directory", path: directory },
        title: "Existing member",
      });
      if (!created.workspace) throw new Error(created.error ?? "Missing member");
      await client.setWorkspaceProject({ workspaceId: created.workspace.id, membership });
    }
    const twin = { key: `aubos-${randomUUID()}`, name: "AubOS fixture" };
    const sibling = await host.createWorkspace({
      source: { kind: "directory", path: directories[1]! },
      title: "Same directory, different project",
    });
    if (!sibling.workspace) throw new Error("Missing sibling");
    await host.setWorkspaceProject({ workspaceId: sibling.workspace.id, membership: twin });
    const remote = { key: `remote-${randomUUID()}`, name: "Remote only project" };
    const remoteDir = path.join(daemons[0]!.paseoHome, "remote-only");
    await mkdir(remoteDir, { recursive: true });
    const remoteWorkspace = await dev.createWorkspace({
      source: { kind: "directory", path: remoteDir },
      title: "Remote member",
    });
    if (!remoteWorkspace.workspace) throw new Error("Missing remote member");
    await dev.setWorkspaceProject({
      workspaceId: remoteWorkspace.workspace.id,
      membership: remote,
    });
    await page.goto(origin);
    await openOwnerUnlock(page);
    await page.getByTestId("installation-password").fill(ownerPassword);
    await page.getByTestId("installation-unlock").click();
    await expect(page.getByTestId("installation-password")).not.toBeVisible();
    await withAlternativeMockDefault(page, async () => {
      await page.goto(`${origin}/new?serverId=${daemons[0]!.serverId}`);
      await expectComposerVisible(page, { timeout: 60_000 });
      await page.getByTestId("new-workspace-project-picker-trigger").click();
      await page.getByTestId(`new-workspace-project-picker-option-${membership.key}`).click();
      await fillComposerDraft(page, "Keep this draft and start it in Host.");
      await expect(page.getByTestId("new-workspace-profile-selector")).toBeVisible();
      if (info.project.name === "phone")
        await page.getByTestId("preset-section-environment").click();
      page.once("dialog", (dialog) => void dialog.accept());
      await page.getByTestId(`preset-environment-${daemons[1]!.serverId}`).click();
      await expect(page.getByTestId("new-workspace-profile-selector")).toBeVisible();
      if (info.project.name === "phone") await page.getByTestId("preset-section-account").click();
      await page.getByTestId("preset-account-mock").click();
      if (info.project.name === "phone")
        await expect(page.getByTestId("preset-section-profile")).toHaveAttribute(
          "aria-label",
          "3. Profile: Selection baseline",
        );
      await page.getByRole("button", { name: "Browser handoff", exact: true }).click();
      if (info.project.name === "phone")
        await expect(page.getByTestId("preset-section-profile")).toHaveAttribute(
          "aria-label",
          "3. Profile: Browser handoff",
        );
      await expect(page.getByRole("textbox", { name: "Message agent..." }).first()).toHaveValue(
        "Keep this draft and start it in Host.",
      );
      await expect(page.getByTestId("new-workspace-project-picker-trigger")).toContainText(
        membership.name,
      );
      await page.getByTestId("new-workspace-project-picker-trigger").click();
      await expect(
        page.getByTestId(`new-workspace-project-picker-option-${remote.key}`),
      ).toBeVisible();
      await page.getByTestId(`new-workspace-project-picker-option-${twin.key}`).click();
      await expect(page.getByTestId("new-workspace-project-picker-trigger")).toContainText(
        twin.name,
      );
      await page.getByTestId("new-workspace-project-picker-trigger").click();
      await page.getByTestId(`new-workspace-project-picker-option-${membership.key}`).click();
      await expect(page.getByTestId("new-workspace-project-picker-trigger")).toContainText(
        membership.name,
      );
      await page.getByRole("button", { name: /^(Send message|Create)$/ }).click();
      await expect
        .poll(async () => {
          let count = 0;
          for (const { agent } of (await host.fetchAgents()).entries) {
            if (agent.cwd === directories[1]) count += 1;
          }
          return count;
        })
        .toBe(1);

      const task = (await host.fetchAgents()).entries.find(
        ({ agent }) => agent.cwd === directories[1],
      )!.agent;
      expect(task).toMatchObject({
        provider: "mock",
        model: "ten-second-stream",
        currentModeId: "load-test",
        profile: { id: "shared-profile/mock/handoff", name: "Browser handoff" },
      });
      await expect(page.getByTestId("agent-preset-selector")).toHaveAttribute(
        "aria-label",
        /^Profile \(Browser handoff,/,
      );
      await expect
        .poll(async () => {
          let count = 0;
          for (const item of (await host.fetchWorkspaces()).entries) {
            if (item.projectMembership?.key === membership.key) count += 1;
          }
          return count;
        })
        .toBe(2);
      expect(
        (await dev.fetchAgents()).entries.filter(({ agent }) => agent.cwd === directories[0]),
      ).toHaveLength(0);
      await page.screenshot({
        path: info.outputPath("shared-project-created.png"),
        fullPage: true,
      });
      await page.goto(`${origin}/new?serverId=${daemons[1]!.serverId}`);
      await expectComposerVisible(page, { timeout: 60_000 });
      await page.getByTestId("new-workspace-project-picker-trigger").click();
      await page.getByTestId(`new-workspace-project-picker-option-${remote.key}`).click();
      await fillComposerDraft(page, "Create the remote project on Host in my chosen folder.");
      await page.getByRole("button", { name: /^(Send message|Create)$/ }).click();
      await expect(page.getByTestId("project-directory-browser")).toBeVisible();
      await page.getByTestId("project-directory-host-path").fill(directories[1]!);
      await page.getByTestId("project-directory-open-path").click();
      await page.getByTestId("project-directory-select").click();
      await expect
        .poll(async () => {
          let count = 0;
          for (const item of (await host.fetchWorkspaces()).entries) {
            if (item.projectMembership?.key === remote.key) count += 1;
          }
          return count;
        })
        .toBe(1);
      await expect
        .poll(async () => {
          let count = 0;
          for (const { agent } of (await host.fetchAgents()).entries) {
            if (agent.cwd === directories[1]) count += 1;
          }
          return count;
        })
        .toBe(2);
    });
  } finally {
    await host.close();
    await dev.close();
  }
});

test("disabled restart explains the correction on hover, focus and touch without approval", async ({
  page,
}, info) => {
  const id = randomUUID();
  const job = {
    id,
    revision: randomUUID(),
    target: "container-daemon",
    requestedBy: "host-agent",
    reason: "Install prepared changes",
    createdAt: new Date().toISOString(),
    expiresAt: "9999-12-31T23:59:59.999Z",
    status: "pending",
    detail: "Existing release notes were edited; resolve explicitly",
    sourceBatch: { status: "conflict", contributions: [] },
  };
  await page.route("**/api/installation/owner/restarts/query?*", (route) =>
    route.fulfill({ json: [job] }),
  );
  const preparations: unknown[] = [];
  let preparingIds: string[] = [];
  await page.route("**/api/installation/owner/dev-repair/query", (route) =>
    route.fulfill({ json: { available: true, preparingIds } }),
  );
  await page.route("**/api/installation/owner/dev-repair/prepare", (route) => {
    preparations.push(route.request().postDataJSON());
    preparingIds = [id];
    return route.fulfill({ status: 202, json: { id, revision: job.revision } });
  });
  const decisions: unknown[] = [];
  await page.route(`**/api/installation/owner/restarts/${id}/decision?*`, (route) => {
    decisions.push(route.request().postDataJSON());
    return route.fulfill({ status: 500, json: { error: "Unexpected approval" } });
  });
  await page.goto(`${origin}/settings/general?installation=1&restart=${id}`);
  await openOwnerUnlock(page);
  await page.getByTestId("installation-password").fill(ownerPassword);
  await page.getByTestId("installation-unlock").click();
  const card = page.getByTestId(`restart-request-${id}`);
  await expect(card).toContainText("Source repair needed");
  await expect(
    page.getByTestId("settings-sidebar").getByTestId("installation-restart-banner"),
  ).toHaveAccessibleName(SYSTEM_WAITING);
  await expect(card).toContainText("Prepare Dev repair captures the installed Host source");
  await expect(card).toContainText("your running version is unchanged");
  await expect(card.getByRole("button", { name: "Cancel update", exact: true })).toBeVisible();
  await expect(
    card.getByText("Existing release notes were edited; resolve explicitly", { exact: true }),
  ).toHaveCount(0);
  await card.screenshot({ path: info.outputPath("update-awaiting-agent-repair.png") });
  const button = page.getByTestId(`restart-install-${id}`);
  const explanation = page.getByTestId(`restart-install-${id}-explanation`);
  const tooltip = page.getByTestId(`restart-install-${id}-tooltip`);
  await expect(button).toBeDisabled();
  if (info.project.name === "phone") {
    await explanation.tap();
  } else {
    await explanation.hover();
  }
  await expect(tooltip).toContainText("reconcile the release-note history and resubmit");
  if (info.project.name === "desktop") {
    await page.mouse.move(0, 0);
    await page.keyboard.press("Tab");
    await explanation.focus();
    await expect(tooltip).toHaveCount(1);
    await expect(tooltip).toBeVisible();
  }
  expect(decisions).toEqual([]);
  await expect(button).toBeDisabled();
  const prepare = page.getByTestId(`dev-repair-${id}`);
  await expect(prepare).toBeEnabled();
  await prepare.click();
  expect(preparations).toEqual([{ id, revision: job.revision }]);
  await expect(prepare).toHaveText("Preparing repair");
  await expect(prepare).toBeDisabled();
  await expect(card.getByRole("button", { name: "Cancel update", exact: true })).toBeEnabled();
  expect(decisions).toEqual([]);
  job.sourceBatch.status = "ready";
  job.revision = randomUUID();
  await expect(
    page.getByTestId("settings-sidebar").getByTestId("installation-restart-banner"),
  ).toHaveAccessibleName(SYSTEM_WAITING);
  expect(decisions).toEqual([]);
});

test("native helper review binds approval and cancellation through real owner routes", async ({
  page,
}, info) => {
  async function prepare(plan = helperReviewFixture.plan) {
    const response = await request("helper-requests", hostToken, {
      id: randomUUID(),
      reason: "Review isolated helper fixture",
      plan,
    });
    expect(response.status).toBe(201);
    return NativeHelperJobSchema.parse(await response.json());
  }
  const canceled = await prepare();
  await page.goto(`${origin}/settings/general?installation=1&restart=${canceled.id}`);
  await openOwnerUnlock(page);
  await page.getByTestId("installation-password").fill(ownerPassword);
  await page.getByTestId("installation-unlock").click();
  const first = page.getByTestId(`helper-request-${canceled.id}`);
  await expect(first).toBeVisible();
  expect(helperInstallations).toEqual([]);
  await first.getByRole("button", { name: "Details", exact: true }).click();
  await expect(first).toContainText(canceled.planSha256);
  await expect(first).toContainText(canceled.plan.candidate.sourceCommit);
  await expect(first).toContainText("Signing: Local identity");
  await expect(first).toContainText("Helper identity: helper");
  await expect(first).toContainText("Client identity: client");
  await expect(first).toContainText(
    "First installation: no previous helper release is available for rollback.",
  );
  await first.screenshot({ path: info.outputPath("helper-exact-review.png") });
  await first.getByTestId(`helper-${canceled.id}-cancel`).click();
  await expect(first).toContainText("Helper installation was canceled.");
  expect(helperInstallations).toEqual([]);
  const previous = {
    ...helperReviewFixture.plan.candidate,
    sourceCommit: "c".repeat(40),
    artifactSha256: "d".repeat(64),
  };
  const approved = await prepare({ ...helperReviewFixture.plan, previous });
  const card = page.getByTestId(`helper-request-${approved.id}`);
  await expect(card).toBeVisible();
  await card.getByRole("button", { name: "Details", exact: true }).click();
  await expect(card).toContainText(`Retained rollback source: ${previous.sourceCommit}`);
  await expect(card).toContainText(`Rollback artifact: ${previous.artifactSha256}`);
  await card.getByTestId(`helper-${approved.id}-approve`).click();
  await expect(card).toContainText("The approved helper is installed and verified.");
  expect(helperInstallations).toEqual([approved.id]);
  await card.screenshot({ path: info.outputPath("helper-installed.png") });
  await page.reload();
  await expect(card).toContainText("The approved helper is installed and verified.");
  expect(helperInstallations).toEqual([approved.id]);
});

test("native helper recovery remains visible through refresh and locked controls", async ({
  page,
}, info) => {
  const id = randomUUID();
  helperFailures.add(id);
  helperVerificationFailures.add(id);
  try {
    const response = await request("helper-requests", hostToken, {
      id,
      reason: "Review isolated failed helper fixture",
      plan: helperReviewFixture.plan,
    });
    expect(response.status).toBe(201);
    await page.goto(`${origin}/settings/general?installation=1&restart=${id}`);
    await openOwnerUnlock(page);
    await page.getByTestId("installation-password").fill(ownerPassword);
    await page.getByTestId("installation-unlock").click();
    const hostDetails = page
      .getByTestId("system-installation-details-host")
      .filter({ visible: true });
    const card = hostDetails.getByTestId(`helper-request-${id}`);
    await card.getByTestId(`helper-${id}-approve`).click();
    await expect(card).toContainText("Needs recovery");
    await expect(card.getByTestId(`helper-${id}-approve`)).toHaveCount(0);
    await card.getByTestId(`helper-${id}-verify-installed`).click();
    const error = page.getByRole("alert").filter({ hasText: "Installation request failed" });
    await expect(error).toBeVisible();
    // Owner requests travel through the daemon socket. Cross the five-second
    // background refresh interval to check that the error survives polling.
    await page.waitForTimeout(6000);
    await expect(error).toBeVisible();
    await error.getByRole("button", { name: "Dismiss", exact: true }).click();
    await expect(error).toHaveCount(0);
    // Keep the recovery link while revealing the owner controls on either width.
    const advanced = page.getByTestId("settings-system-advanced").filter({ visible: true });
    const toggle = advanced.getByTestId("settings-system-advanced-toggle");
    await expect(toggle).toBeVisible();
    if ((await toggle.getAttribute("aria-expanded")) === "false") await toggle.click();
    await expect(toggle).toHaveAttribute("aria-expanded", "true");
    const lock = advanced.getByTestId("installation-lock");
    await expect(lock).toBeVisible();
    await lock.click();
    await expect(advanced.getByTestId("installation-locked")).toBeChecked();
    await expect
      .poll(async () => {
        const summary = await fetch(`${origin}/api/installation/restart-summary`);
        return (await summary.json()).nativeHelper.recovery;
      })
      .toBe(1);
    await expect(hostDetails).toBeVisible();
    await expect(card).toHaveCount(0);
    await advanced.getByTestId("installation-owner-unlock").click();
    await page.getByTestId("installation-password").fill(ownerPassword);
    await page.getByTestId("installation-unlock").click();
    await expect(card).toContainText("Needs recovery");
    await card.screenshot({ path: info.outputPath("helper-needs-recovery.png") });
    helperVerificationFailures.delete(id);
    expect(helperVerificationFailures.has(id)).toBe(false);
    const openHistory = async () => {
      const pane = await openSystemPane(page);
      const hostButton = pane.getByRole("button", { name: "Host", exact: true });
      await expect(hostButton).toBeVisible();
      if ((await hostButton.getAttribute("aria-expanded")) === "false") {
        await hostButton.click();
      }
      await expect(hostDetails).toBeVisible();
      const historyToggle = hostDetails.getByTestId("restart-history-toggle");
      await expect(historyToggle).toBeEnabled();
      if ((await historyToggle.getAttribute("aria-expanded")) === "false") {
        await historyToggle.click();
      }
      await expect(hostDetails.getByTestId("restart-history-content")).toBeVisible();
    };
    await card.getByTestId(`helper-${id}-verify-installed`).click();
    // Once verified, the recovered helper moves from active review into History.
    await openHistory();
    await expect(card).toContainText(
      "The installed helper is verified. The earlier failure remains in history.",
    );
    expect(helperInstallations.filter((value) => value === id)).toHaveLength(1);
    await page.reload();
    await openHistory();
    await expect(card).toContainText(
      "The installed helper is verified. The earlier failure remains in history.",
    );
    expect(helperInstallations.filter((value) => value === id)).toHaveLength(1);
  } finally {
    helperFailures.delete(id);
    helperVerificationFailures.delete(id);
    expect(helperFailures.has(id)).toBe(false);
    expect(helperVerificationFailures.has(id)).toBe(false);
  }
});

for (const width of [1280, 390]) {
  test(`Claude management connects once without environment tabs at ${width}px`, async ({
    page,
  }, info) => {
    await page.setViewportSize({ width, height: 850 });
    await page.goto(origin);
    await openOwnerUnlock(page);
    await page.getByTestId("installation-password").fill(ownerPassword);
    await page.getByTestId("installation-unlock").click();
    await expect(page.getByTestId("installation-password")).not.toBeVisible();
    const headers = {
      Origin: origin,
      "X-Vorteo-Provider-Removal": "1",
      "X-Vorteo-Primary-Connection": "1",
    };
    const read = async () => {
      const response = await page.request.post(`${origin}/api/installation/owner/settings/read`, {
        headers,
        data: {},
      });
      expect(response.ok()).toBe(true);
      return InstallationSettingsSnapshotSchema.parse(await response.json());
    };
    const before = await read();
    const definitions = before.settings?.providerDefinitions;
    const originalPrimary = before.settings?.primaryConnection;
    if (!definitions) throw new Error("Missing shared provider catalog");
    if (originalPrimary === undefined) throw new Error("Missing primary connection capability");
    const creationId = randomUUID();
    const id = `claude-browser-${creationId}`;
    const providerId = `claude-account-${creationId}`;
    const serverIds = config.public.environments.map((environment) => environment.serverId);
    const failures: unknown[] = [];
    async function collectFailure(operation: () => Promise<void>) {
      try {
        await operation();
      } catch (error) {
        failures.push(error);
      }
    }
    const fixture: InstallationProvider = {
      id,
      providerType: "claude",
      accountSetup: { provider: "claude", creationId },
      bindings: Object.fromEntries(daemons.map((daemon) => [daemon.serverId, providerId])),
      policy: { label: "Shared Claude fixture", enabled: true },
    };
    let restoredDefinitions = definitions;
    let restoredPrimary = originalPrimary;
    let restoredRevision = before.revision;
    async function patchFixture(
      current: Awaited<ReturnType<typeof read>>,
      operation: "add" | "remove",
      attempt: "initial" | "conflict-retry" = "initial",
    ): Promise<Awaited<ReturnType<typeof read>>> {
      const currentDefinitions = current.settings?.providerDefinitions;
      const primaryConnection = current.settings?.primaryConnection;
      if (!currentDefinitions) throw new Error("Missing provider catalog during fixture update");
      if (primaryConnection === undefined) throw new Error("Missing primary connection capability");
      const providerDefinitions = currentDefinitions.filter((entry) => entry.id !== id);
      if (operation === "add") providerDefinitions.push(fixture);
      else {
        // Preserve concurrent catalog and primary choices, removing only this case's fixture.
        restoredDefinitions = providerDefinitions;
        restoredPrimary = primaryConnection;
        restoredRevision = current.revision;
      }
      const response = await page.request.patch(`${origin}/api/installation/owner/settings`, {
        headers,
        data: {
          expectedRevision: current.revision,
          settings: { providerDefinitions, primaryConnection },
        },
      });
      // First-load browser settings can win the revision race after our read.
      if (response.status() === 409 && attempt === "initial")
        return patchFixture(await read(), operation, "conflict-retry");
      let diagnostic = `Fixture ${operation} PATCH: HTTP ${response.status()}, expectedRevision ${current.revision}`;
      if (!response.ok()) {
        const body = await response.json().catch(() => null);
        const knownErrors = [
          "Invalid request",
          "Shared settings reference an unknown environment or resource.",
          "A project must stay available in at least one environment, keyed by its absolute root path.",
          "That connection is no longer available.",
          "Choose a time zone from the list.",
          "Reload shared settings and explicitly resolve every initial policy difference.",
          "Read every installation environment before editing shared settings.",
          "Installation request failed",
        ];
        const text = await response.text();
        const accessRefusal = text === "Unauthorized" || text === "Forbidden";
        // Settings errors are fixed messages; never print arbitrary response fields or catalogs.
        const safeBody = {
          error: knownErrors.includes(body?.error) ? body.error : "Unrecognized error omitted",
          reason:
            typeof body?.reason === "string" &&
            /^(environment|provider|provider-binding|plugin|skill|terminal-profile|metadata-provider|installation-instructions|project-policy|primary-connection|primary-connection-unavailable|time-zone)$/.test(
              body.reason,
            )
              ? body.reason
              : null,
          access: accessRefusal ? text : null,
          revision: typeof body?.revision === "number" ? body.revision : null,
        };
        diagnostic += `, body ${JSON.stringify(safeBody)}`;
      }
      expect(response.ok(), diagnostic).toBe(true);
      const accepted = InstallationSettingsSnapshotSchema.parse(await response.json());
      if (operation === "remove") restoredRevision = accepted.revision;
      return accepted;
    }
    try {
      const created = await patchFixture(before, "add");
      const createdDefinitions = created.settings?.providerDefinitions;
      if (!createdDefinitions) throw new Error("Missing fixture provider catalog");
      expect(createdDefinitions.find((entry) => entry.id === id)).toMatchObject({
        accountSetup: { provider: "claude", creationId },
        policy: { label: "Shared Claude fixture", enabled: true },
      });
      await waitForSettingsConvergence({
        read,
        poll: expect.poll,
        minimumRevision: created.revision,
        providerDefinitions: createdDefinitions,
        serverIds,
      });
      expect((await read()).settings?.primaryConnection).toEqual(originalPrimary);
      await page.goto(`${origin}/settings/providers`);
      const settings = page.getByTestId("settings-scroll-page").filter({ visible: true });
      const family = settings.getByTestId("provider-family-claude").filter({ visible: true });
      await family.getByTestId("provider-family-open-claude").click();
      const claude = groupInstallationProviders(createdDefinitions).find(
        (entry) => entry.id === "claude",
      );
      const account = claude?.accounts.find((entry) =>
        entry.definitions.some((definition) => definition.id === id),
      );
      if (!claude || !account) throw new Error("Missing fixture Claude account");
      let connections = family;
      if (claude.accounts.length > 5) {
        await family
          .getByRole("button", {
            name: `Show all ${claude.accounts.length} Claude connections`,
            exact: true,
          })
          .click();
        connections = page
          .getByRole("dialog", { name: "Claude connections", exact: true })
          .filter({ visible: true });
        await expect(connections).toBeVisible();
      }
      await connections
        .getByTestId(`provider-account-${account.id}`)
        .getByRole("button", { name: "Shared Claude fixture: Connect account", exact: true })
        .click();
      // On phone the modal test ID marks only its header, not the sibling scroll body.
      const dialog = page
        .getByRole("dialog", { name: "Connect Shared Claude fixture", exact: true })
        .filter({ visible: true });
      await expect(dialog).toBeVisible();
      const panel = dialog.getByTestId("provider-login-panel");
      await expect(
        panel.getByText(
          "Sign in once. Every environment in this installation uses this connection.",
          {
            exact: true,
          },
        ),
      ).toBeVisible();
      const connect = panel.getByRole("button", { name: "Connect Claude", exact: true });
      await expect(connect).toHaveCount(1);
      await expect(connect).toBeEnabled();
      await expect(dialog.getByRole("tab")).toHaveCount(0);
      await expect(panel.getByText("Not connected", { exact: true })).toBeVisible();
      await connect.scrollIntoViewIfNeeded();
      await expect(connect).toBeInViewport();
      await page.screenshot({ path: info.outputPath(`claude-shared-${width}.png`) });
      // Rendering the connection must not initiate provider authorization.
      const status = await page.request.post(
        `${origin}/api/installation/owner/claude/setup-token/read`,
        {
          headers: { Origin: origin },
          data: { definitionId: id },
        },
      );
      expect(status.ok()).toBe(true);
      const connection = await status.json();
      expect(connection.login.status).toBe("idle");
      expect(connection.connection.connected).toBe(false);
      expect(claudeAuthorizationStarts).toBe(0);
    } catch (error) {
      failures.push(error);
    } finally {
      // Protect partial setup too, and observe restoration even if its PATCH fails.
      await collectFailure(async () => {
        await patchFixture(await read(), "remove");
      });
      await collectFailure(async () => {
        await waitForSettingsConvergence({
          read,
          poll: expect.poll,
          minimumRevision: restoredRevision,
          providerDefinitions: restoredDefinitions,
          serverIds,
        });
      });
      await collectFailure(async () => {
        expect((await read()).settings?.primaryConnection).toEqual(restoredPrimary);
      });
    }
    if (failures.length === 1) throw failures[0];
    if (failures.length > 1)
      throw new AggregateError(failures, "Claude management case and cleanup failures");
  });
}

test("automatic maintenance shows readiness and preserves owner opt-in across reload", async ({
  page,
}, testInfo) => {
  await page.goto(origin);
  await openOwnerUnlock(page);
  await page.getByTestId("installation-password").fill(ownerPassword);
  await page.getByTestId("installation-unlock").click();
  await expect(page.getByTestId("installation-password")).not.toBeVisible();
  await page.goto(`${origin}/settings/general?installation=1`);
  await page.goto(`${origin}/settings/system`);
  await page.getByTestId("system-advanced-toggle").click();
  const control = page.getByTestId("maintenance-permission-host");
  for (const service of ["host", "container-daemon", "coordinator", "supervisor"]) {
    await expect(page.getByTestId(`maintenance-permission-${service}`)).toBeVisible();
    await expect(page.getByTestId(`maintenance-permission-${service}`)).toHaveAttribute(
      "aria-checked",
      "false",
    );
  }
  const info = page.getByTestId("maintenance-info-host");
  if (testInfo.project.name === "phone") await info.click();
  else await info.hover();
  await expect(page.getByTestId("maintenance-info-host-tooltip")).toContainText(
    "Only Host threads that prove their identity qualify",
  );
  await page.keyboard.press("Escape");
  await page.getByText("Full maintenance delegation", { exact: true }).click();
  await expect(control).toBeVisible();
  // Request readiness explains the permissions and stays folded until opened.
  await page.getByTestId("maintenance-readiness-toggle").click();
  await expect(page.getByTestId("maintenance-readiness")).toContainText("Needs your approval");
  await control.click();
  await expect(control).toHaveAttribute("aria-checked", "true");
  for (const service of ["container-daemon", "coordinator", "supervisor"])
    await expect(page.getByTestId(`maintenance-permission-${service}`)).toHaveAttribute(
      "aria-checked",
      "false",
    );
  await page.reload();
  await page.getByTestId("system-advanced-toggle").click();
  await expect(control).toHaveAttribute("aria-checked", "true");
  await page.getByTestId("maintenance-readiness-toggle").click();
  await expect(page.getByTestId("maintenance-readiness")).toContainText("Automatic");
  await page.screenshot({ path: testInfo.outputPath("maintenance-readiness.png"), fullPage: true });
  await control.click();
  await expect(control).toHaveAttribute("aria-checked", "false");
  await expect(page.getByTestId("maintenance-readiness")).toContainText("Needs your approval");
});

for (const failed of [false, true]) {
  test(`degraded recovery exact approval displays ${failed ? "retained failure" : "verified success"} without replay`, async ({
    page,
  }, info) => {
    failEngineRecovery = failed;
    const response = await request("restart-requests?engineRecovery=1", hostToken, {
      target: "container-daemon",
      reason: "Fixture engine unavailable; volatile work unknown",
      engineRecoveryPlanSha256: "e".repeat(64),
    });
    expect(response.status).toBe(201);
    const job = RestartJobSchema.parse(await response.json());
    expect(job.engineRecoveryPlanSha256).toBe("e".repeat(64));
    await page.goto(`${origin}/settings/maintenance?installation=1&restart=${job.id}`);
    await openOwnerUnlock(page);
    await page.getByTestId("installation-password").fill(ownerPassword);
    await page.getByTestId("installation-unlock").click();
    await expect(
      page.getByTestId("owner-access-lock").filter({ visible: true }).first(),
    ).toBeAttached();
    const card = page.getByTestId(`restart-request-${job.id}`);
    await expect(card).toBeVisible();
    await expect(page.getByTestId(`restart-finish-${job.id}`)).toHaveCount(0);
    await expect(page.getByTestId(`restart-queue-${job.id}`)).toHaveCount(0);
    await card.getByRole("button", { name: "Details", exact: true }).click();
    await expect(card).toContainText("Volatile Dev work may be interrupted");
    await page.getByTestId(`restart-recover-${job.id}`).click();
    await expect(card).toContainText(failed ? "Failed" : "Restarted");
    const terminal = await fetch(
      `${origin}/api/installation/restart-requests/${job.id}?engineRecovery=1`,
      { headers: { Authorization: `Bearer ${hostToken}` } },
    );
    expect(terminal.status).toBe(200);
    expect(await terminal.json()).toMatchObject({
      status: failed ? "failed" : "succeeded",
      detail: expect.stringContaining(
        failed
          ? "Fixture recovery remains unverified"
          : "Fixture pinned containers and paused Factory custody verified",
      ),
    });
    expect(engineRecoveries.filter((id) => id === job.id)).toHaveLength(1);
    await page.reload();
    await expect(page.getByTestId(`restart-recover-${job.id}`)).toHaveCount(0);
    expect(engineRecoveries.filter((id) => id === job.id)).toHaveLength(1);
    await page.screenshot({
      path: info.outputPath(`degraded-recovery-${failed ? "failure" : "success"}.png`),
      fullPage: true,
    });
  });
}
