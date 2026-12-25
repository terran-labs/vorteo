import { expect, type BrowserContext, type Locator, type Page } from "@playwright/test";
import type { CreateAgentRequestMessage, SessionInboundMessage } from "@getpaseo/protocol/messages";
import type { DaemonClient as InternalDaemonClient } from "@getpaseo/client/internal/daemon-client";
import { decodeWorkspaceIdFromPathSegment } from "@/utils/host-routes";
import { connectDaemonClient, loadProtocolSchemas } from "./daemon-client-loader";
import { daemonWsRoutePattern } from "./daemon-port";
import { closeComposerPicker, openComposerPicker } from "./model-profile";
import { projectEquivalenceViewKey } from "./project-view-key";
import { expectWorkspaceHeader } from "./workspace-ui";
import { withProjectOwnership } from "./project-ownership";

type NewWorkspaceDaemonClient = Pick<
  InternalDaemonClient,
  | "archivePaseoWorktree"
  | "archiveWorkspace"
  | "checkoutRefresh"
  | "close"
  | "connect"
  | "createPaseoWorktree"
  | "createWorkspace"
  | "fetchAgents"
  | "fetchWorkspaces"
  | "getPaseoWorktreeList"
  | "getDaemonConfig"
  | "installDirectoryPlugin"
  | "installPluginSource"
  | "disablePlugin"
  | "enablePlugin"
  | "inspectWorkspaceRecovery"
  | "listProjects"
  | "listTerminals"
  | "on"
  | "patchDaemonConfig"
  | "removeProject"
  | "removePlugin"
  | "reloadPlugin"
  | "setWorkspaceTitle"
>;

type CreateWorkspacePayload = Awaited<ReturnType<NewWorkspaceDaemonClient["createWorkspace"]>>;
type WorkspacePayload = Pick<CreateWorkspacePayload, "error" | "workspace">;
type WorkspaceDescriptor = NonNullable<CreateWorkspacePayload["workspace"]>;

export interface OpenedProject {
  workspaceId: string;
  projectId: string;
  projectKey: string;
  projectDisplayName: string;
  workspaceName: string;
  workspaceDirectory: string;
}

function requireWorkspace(payload: WorkspacePayload) {
  if (payload.error) {
    throw new Error(payload.error);
  }
  if (!payload.workspace) {
    throw new Error("workspace.create returned no workspace.");
  }
  return payload.workspace;
}

async function openedProjectFromWorkspace(
  client: NewWorkspaceDaemonClient,
  workspace: WorkspaceDescriptor,
): Promise<OpenedProject> {
  const payload = await client.listProjects();
  const project = payload.projects.find((candidate) => candidate.projectId === workspace.projectId);
  if (!project?.projectKey) {
    throw new Error(`Project ${workspace.projectId} has no project key`);
  }
  return {
    workspaceId: workspace.id,
    projectId: workspace.projectId,
    projectKey: project.projectKey,
    projectDisplayName: workspace.projectDisplayName,
    workspaceName: workspace.name,
    workspaceDirectory: workspace.workspaceDirectory,
  };
}

async function fetchWorkspaceById(
  client: NewWorkspaceDaemonClient,
  workspaceId: string,
): Promise<WorkspaceDescriptor | null> {
  const payload = await client.fetchWorkspaces();
  return payload.entries.find((entry) => entry.id === workspaceId) ?? null;
}

async function waitForWorkspaceDescriptor(
  client: NewWorkspaceDaemonClient,
  workspaceId: string,
): Promise<WorkspaceDescriptor> {
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    const workspace = await fetchWorkspaceById(client, workspaceId);
    if (workspace) {
      return workspace;
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error(`Workspace descriptor not found: ${workspaceId}`);
}

function parseWorkspaceIdFromPageUrl(page: Page, serverId: string): string | null {
  const pathname = new URL(page.url()).pathname;
  const match = pathname.match(
    new RegExp(`^/h/${serverId.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}/workspace/([^/?#]+)`),
  );
  if (!match?.[1]) {
    return null;
  }
  return decodeWorkspaceIdFromPathSegment(match[1]);
}

export async function connectNewWorkspaceDaemonClient(options?: {
  port?: number;
  ownProjects?: boolean;
}): Promise<NewWorkspaceDaemonClient> {
  const client = await connectDaemonClient<NewWorkspaceDaemonClient>({
    clientIdPrefix: "app-e2e-new-workspace",
    port: options?.port,
  });
  if (options?.ownProjects === false) return client;

  return withProjectOwnership(client);
}

export async function openProjectViaDaemon(
  client: NewWorkspaceDaemonClient,
  repoPath: string,
): Promise<OpenedProject> {
  const workspace = requireWorkspace(
    await client.createWorkspace({
      source: { kind: "directory", path: repoPath },
    }),
  );
  return openedProjectFromWorkspace(client, workspace);
}

export async function archiveWorkspaceFromDaemon(
  client: NewWorkspaceDaemonClient,
  workspaceDirectory: string,
  options?: { scope?: "workspace" | "worktree" },
): Promise<void> {
  const payload = await client.archivePaseoWorktree({
    worktreePath: workspaceDirectory,
    ...(options?.scope !== undefined ? { scope: options.scope } : {}),
  });
  if (payload.error) {
    throw new Error(payload.error.message);
  }
  if (!payload.success) {
    throw new Error(`Failed to archive workspace: ${workspaceDirectory}`);
  }
}

export async function archiveLocalWorkspaceFromDaemon(
  client: NewWorkspaceDaemonClient,
  workspaceId: string,
): Promise<void> {
  const payload = await client.archiveWorkspace(workspaceId);
  if (payload.error) {
    throw new Error(payload.error);
  }
  if (!payload.archivedAt) {
    throw new Error(`Failed to archive workspace: ${workspaceId}`);
  }
}

export async function createWorktreeViaDaemon(
  client: NewWorkspaceDaemonClient,
  input: { cwd: string; slug: string },
): Promise<OpenedProject> {
  const payload = await client.createPaseoWorktree({
    cwd: input.cwd,
    worktreeSlug: input.slug,
  });
  const workspace = requireWorkspace(payload);
  return openedProjectFromWorkspace(client, workspace);
}

export async function openNewWorkspaceComposer(
  page: Page,
  input: { projectKey: string; projectDisplayName: string },
): Promise<void> {
  const projectViewKey = projectEquivalenceViewKey(input.projectKey);
  const projectRow = page.getByTestId(`sidebar-project-row-${projectViewKey}`).first();
  await expect(projectRow).toBeVisible({ timeout: 30_000 });
  await projectRow.hover();

  const button = page.getByTestId(`sidebar-project-new-worktree-${projectViewKey}`).first();
  await expect(button).toBeVisible({ timeout: 30_000 });
  await button.click();

  await expect(page).toHaveURL(/\/new(?:\?.*)?$/, {
    timeout: 30_000,
  });
}

export async function openGlobalNewWorkspaceComposer(page: Page): Promise<void> {
  // The shell keeps a hidden copy of the other layout's sidebar mounted. New workspace is an
  // optional sidebar row; by default it lives in the sidebar's overflow menu.
  const row = page.locator('[data-testid="sidebar-global-new-workspace"]:visible').first();
  if (!(await row.isVisible())) {
    await page.locator('[data-testid="sidebar-footer-overflow"]:visible').first().click();
  }
  await row.click();

  await expect(page).toHaveURL(/\/new(?:\?.*)?$/, {
    timeout: 30_000,
  });
}

export async function openMissingProjectNewWorkspaceComposer(
  page: Page,
  input: { serverId: string; projectId: string; sourceDirectory: string },
): Promise<void> {
  const query = new URLSearchParams({
    serverId: input.serverId,
    projectId: input.projectId,
    dir: input.sourceDirectory,
    name: "Missing project",
  });
  await page.goto(`/new?${query.toString()}`);
  await expect(page).toHaveURL(/\/new\?.*projectId=/u, { timeout: 30_000 });
}

/**
 * New thread's directory control. A thread starts in a directory, and its project is whichever is
 * rooted there (309a16562); the control names the directory, which is also a seeded project's name.
 */
export function newWorkspaceStartPicker(page: Page): Locator {
  return page.getByRole("button", { name: "Starts in", exact: true });
}

export async function expectNewWorkspaceControlsEnabled(page: Page): Promise<void> {
  await expect(newWorkspaceStartPicker(page)).toBeEnabled({ timeout: 30_000 });
  await expect(page.getByRole("textbox", { name: "Message agent..." })).toBeEditable({
    timeout: 30_000,
  });
}

/** The shortcut opens the first place control: the folder where one is offered, else the directory. */
export async function openNewWorkspacePlacePickerWithShortcut(page: Page): Promise<void> {
  const folder = page.getByRole("button", { name: "Folder", exact: true });
  await expect(newWorkspaceStartPicker(page)).toBeEnabled({ timeout: 30_000 });
  const placeholder = (await folder.isVisible()) ? "Search folders" : "Search directories";
  await page.keyboard.press("ControlOrMeta+P");

  const searchInput = page.getByPlaceholder(placeholder);
  await expect(searchInput).toBeVisible({ timeout: 30_000 });
  await expect(searchInput).toBeFocused();
}

export async function expectNewWorkspaceProjectSelected(
  page: Page,
  projectDisplayName: string,
): Promise<void> {
  const start = newWorkspaceStartPicker(page);
  await expect(start).toBeVisible({ timeout: 30_000 });
  await expect(start).toContainText(projectDisplayName);
}

/**
 * Turns on "Show project screens" (Settings, Threads) for this device, which gives New thread its
 * project picker back. Call it before the page's first visit.
 */
export async function showProjectScreens(page: Page): Promise<void> {
  await page.addInitScript(() => {
    const key = "@paseo:app-settings";
    const stored = JSON.parse(localStorage.getItem(key) ?? "{}");
    const settings = { chatDisplay: "full", ...stored, showProjectScreens: true };
    localStorage.setItem(key, JSON.stringify(settings));
  });
}

/** New thread's project picker, shown only with {@link showProjectScreens}. */
export function newWorkspaceProjectPicker(page: Page): Locator {
  return page.getByRole("button", { name: "Thread project", exact: true });
}

export async function expectNewWorkspacePickedProject(
  page: Page,
  projectDisplayName: string,
): Promise<void> {
  const picker = newWorkspaceProjectPicker(page);
  await expect(picker).toBeVisible({ timeout: 30_000 });
  await expect(picker).toContainText(projectDisplayName);
}

/** Picks a project in New thread's project picker, shown only with {@link showProjectScreens}. */
export async function pickNewWorkspaceProject(
  page: Page,
  input: { projectKey: string; projectDisplayName: string; projectViewKey?: string },
): Promise<void> {
  await newWorkspaceProjectPicker(page).click({ timeout: 30_000 });

  const projectViewKey = input.projectViewKey ?? projectEquivalenceViewKey(input.projectKey);
  const option = page.getByTestId(`new-workspace-project-picker-option-${projectViewKey}`);
  await expect(option).toBeVisible({ timeout: 30_000 });
  await option.click();

  await expectNewWorkspacePickedProject(page, input.projectDisplayName);
}

export async function fillNewWorkspaceDraft(page: Page, draft: string): Promise<void> {
  const composer = page.getByRole("textbox", { name: "Message agent..." });
  await expect(composer).toBeVisible({ timeout: 30_000 });
  await composer.fill(draft);
}

export async function expectNewWorkspaceDraft(page: Page, draft: string): Promise<void> {
  await expect(page.getByRole("textbox", { name: "Message agent..." })).toHaveValue(draft);
}

/** Every host New thread offers, in the open composer picker's Nodes column. */
export function newWorkspaceHostTiles(page: Page): Locator {
  return page
    .getByTestId("unified-nodes-column")
    .locator('[data-testid^="preset-environment-"]')
    .filter({ has: page.getByRole("button") });
}

/** One host in the open composer picker's Nodes column, named by its label. */
export function newWorkspaceHostTile(page: Page, hostLabel: string): Locator {
  return newWorkspaceHostTiles(page).filter({
    has: page.getByRole("button", { name: hostLabel, exact: true }),
  });
}

/** Checks which host New thread will use; the composer picker marks it. */
export async function expectNewWorkspaceHost(
  page: Page,
  hostLabel: string,
  options: { timeout?: number } = {},
): Promise<void> {
  await openComposerPicker(page);
  await expect(
    newWorkspaceHostTile(page, hostLabel).getByTestId(/^preset-environment-check-/u),
  ).toBeVisible({ timeout: options.timeout ?? 30_000 });
  await closeComposerPicker(page);
}

export async function selectNewWorkspaceHost(page: Page, hostLabel: string): Promise<void> {
  await openComposerPicker(page);
  await newWorkspaceHostTile(page, hostLabel)
    .getByRole("button", { name: hostLabel, exact: true })
    .click();
  await expectNewWorkspaceHost(page, hostLabel);
}

export async function submitNewWorkspacePrompt(
  page: Page,
  prompt = "Hello from e2e",
): Promise<void> {
  const composer = page.getByRole("textbox", { name: "Message agent..." });
  await expect(composer).toBeVisible({ timeout: 30_000 });
  await composer.fill(prompt);
  const createButton = page
    .getByTestId("message-input-root")
    .getByRole("button", { name: "Create" });
  await expect(createButton).toBeVisible({ timeout: 30_000 });
  await createButton.click();
}

export async function clickNewWorkspaceButton(
  page: Page,
  input: { projectKey: string; projectDisplayName: string; prompt?: string },
): Promise<void> {
  await openNewWorkspaceComposer(page, input);
  await submitNewWorkspacePrompt(page, input.prompt);
}

/** Starts the thread in a project's directory, chosen by name from the directories the host knows. */
export async function selectNewWorkspaceProject(
  page: Page,
  input: { projectDisplayName: string },
): Promise<void> {
  await newWorkspaceStartPicker(page).click({ timeout: 30_000 });
  const search = page.getByPlaceholder("Search directories");
  await expect(search).toBeVisible({ timeout: 30_000 });
  await search.fill(input.projectDisplayName);
  const option = page
    .getByTestId("combobox-desktop-container")
    .filter({ visible: true })
    .getByRole("button", { name: input.projectDisplayName, exact: true });
  await expect(option).toHaveCount(1, { timeout: 30_000 });
  await option.click();

  await expect(search).toHaveCount(0);
  await expectNewWorkspaceProjectSelected(page, input.projectDisplayName);
}

// The isolation trigger renders the active isolation's label ("Local" / "New
// worktree"), so asserting its text proves what the screen currently remembers.
const ISOLATION_TRIGGER_LABEL: Record<"local" | "worktree", string> = {
  local: "Local",
  worktree: "New worktree",
};

export async function expectWorkspaceIsolationSelected(
  page: Page,
  isolation: "local" | "worktree",
): Promise<void> {
  const trigger = page.getByRole("button", { name: "Thread isolation" });
  await expect(trigger).toBeVisible({ timeout: 30_000 });
  await expect(trigger).toContainText(ISOLATION_TRIGGER_LABEL[isolation]);
}

export async function selectWorkspaceIsolation(
  page: Page,
  isolation: "local" | "worktree",
): Promise<void> {
  const trigger = page.getByTestId("workspace-create-isolation-trigger");
  await expect(trigger).toBeVisible({ timeout: 30_000 });
  await trigger.click();

  // Isolation options are derived from project capability. Wait for the option
  // so this helper also covers route-to-project reconciliation.
  const option = page.getByTestId(`workspace-create-isolation-${isolation}`);
  await expect(option).toBeVisible({ timeout: 30_000 });
  await option.click();
}

export async function submitNewWorkspaceEmpty(page: Page): Promise<void> {
  const createButton = page
    .getByTestId("message-input-root")
    .getByRole("button", { name: "Create" });
  await expect(createButton).toBeVisible({ timeout: 30_000 });
  await createButton.click();
}

export async function openStartingRefPicker(page: Page): Promise<void> {
  const trigger = page.getByTestId("new-workspace-ref-picker-trigger");
  await expect(trigger).toBeVisible({ timeout: 30_000 });
  await trigger.click();
}

export async function selectBranchInPicker(page: Page, name: string): Promise<void> {
  const branchRow = page.getByTestId(`new-workspace-ref-picker-branch-${name}`);
  await expect(branchRow).toBeVisible({ timeout: 30_000 });
  await branchRow.click();
}

export async function searchAndSelectBranchInPicker(page: Page, name: string): Promise<void> {
  const searchInput = page.getByPlaceholder("Search branches and PRs");
  await expect(searchInput).toBeVisible({ timeout: 30_000 });
  await searchInput.fill(name);
  await selectBranchInPicker(page, name);
}

// Ref picker rows are named for a user: "main, origin branch" is the upstream copy and
// "main, local branch, 2 commits ahead of origin main" is the local one.
export function startingRefRow(page: Page, accessibleName: string) {
  return page.getByRole("button", { name: accessibleName, exact: true });
}

export async function expectStartingRefRows(page: Page, accessibleNames: string[]): Promise<void> {
  for (const name of accessibleNames) {
    await expect(startingRefRow(page, name)).toBeVisible({ timeout: 30_000 });
  }
}

export async function captureStartingRefPicker(page: Page, screenshotPath: string): Promise<void> {
  await expect(page.getByTestId("combobox-desktop-container")).toBeVisible({ timeout: 30_000 });
  await page.getByTestId("combobox-desktop-container").screenshot({ path: screenshotPath });
}

export async function selectGitHubPrInPicker(page: Page, number: number): Promise<void> {
  const prRow = page.getByTestId(`new-workspace-ref-picker-pr-${number}`);
  await expect(prRow).toBeVisible({ timeout: 30_000 });
  await prRow.click();
}

export async function expectStartingRefPickerTriggerPr(
  page: Page,
  input: { number: number; title: string; headRef: string },
): Promise<void> {
  const trigger = page.getByRole("button", { name: "Starting ref" });
  await expect(trigger).toContainText(`#${input.number}`);
  await expect(trigger).toContainText(input.title);
  await expect(trigger).not.toContainText(input.headRef);
}

export async function openBranchPicker(page: Page): Promise<void> {
  const trigger = page.getByRole("button", { name: "Starting ref" });
  await expect(trigger).toBeVisible({ timeout: 30_000 });
  await trigger.click();
}

export async function selectPickerOptionByKeyboard(page: Page, label: string): Promise<void> {
  const searchInput = page.getByPlaceholder("Search branches and PRs");
  await expect(searchInput).toBeFocused({ timeout: 30_000 });
  await page.keyboard.type(label);
  await expect(searchInput).toHaveValue(label);
  // The unfiltered list already shows this branch, so wait until the filter leaves only it.
  const branches = page.getByTestId(/^new-workspace-ref-picker-branch-/).filter({ visible: true });
  await expect(branches).toHaveCount(1, { timeout: 10_000 });
  await expect(page.getByTestId(`new-workspace-ref-picker-branch-${label}`)).toBeVisible();
  await page.keyboard.press("Enter");
}

export async function closeBranchPicker(page: Page): Promise<void> {
  await page.keyboard.press("Escape");
}

export async function expectPickerOpen(page: Page): Promise<void> {
  await expect(page.getByTestId("combobox-desktop-container")).toBeVisible({ timeout: 30_000 });
}

export async function expectPickerClosed(page: Page): Promise<void> {
  await expect(page.getByTestId("combobox-desktop-container")).not.toBeVisible({
    timeout: 30_000,
  });
}

export async function expectPickerSelected(page: Page, label: string): Promise<void> {
  const trigger = page.getByRole("button", { name: "Starting ref" });
  await expect(trigger).toContainText(label);
}

export async function expectComposerGithubAttachmentPill(
  page: Page,
  input: { number: number; title: string },
): Promise<void> {
  const pills = page.getByTestId("composer-github-attachment-pill");
  await expect(pills).toHaveCount(1);
  await expect(pills.first()).toContainText(`#${input.number}`);
  await expect(pills.first()).toContainText(input.title);
}

export async function pasteGithubPrUrl(
  page: Page,
  context: BrowserContext,
  url: string,
): Promise<void> {
  const composer = page.getByRole("textbox", { name: "Message agent..." });
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  await page.evaluate((value) => navigator.clipboard.writeText(value), url);
  await composer.focus();
  await page.keyboard.press("ControlOrMeta+V");
}

export async function assertNewWorkspaceSidebarAndHeader(
  page: Page,
  input: {
    serverId: string;
    client: NewWorkspaceDaemonClient;
    previousWorkspaceId: string;
    projectDisplayName: string;
    assertSidebarRow?: boolean;
    assertHeader?: boolean;
  },
): Promise<{ workspaceId: string; workspaceName: string; workspaceDirectory: string }> {
  // URL is the source of truth so concurrent sidebar rows cannot satisfy this.
  await expect
    .poll(
      () => {
        const workspaceId = parseWorkspaceIdFromPageUrl(page, input.serverId);
        return workspaceId && workspaceId !== input.previousWorkspaceId ? workspaceId : null;
      },
      { timeout: 60_000 },
    )
    .not.toBeNull();

  const workspaceId = parseWorkspaceIdFromPageUrl(page, input.serverId);
  if (!workspaceId || workspaceId === input.previousWorkspaceId) {
    throw new Error(`Expected URL to redirect to a new workspace.\nCurrent URL: ${page.url()}`);
  }

  const workspace = await waitForWorkspaceDescriptor(input.client, workspaceId);

  if (input.assertSidebarRow !== false) {
    const createdWorkspaceRow = page.getByTestId(
      `sidebar-workspace-row-${input.serverId}:${workspace.id}`,
    );
    await expect(createdWorkspaceRow.first()).toBeVisible({ timeout: 30_000 });
  }

  if (input.assertHeader !== false) {
    await expectWorkspaceHeader(page, {
      title: workspace.name,
      subtitle: input.projectDisplayName,
    });
  }

  return {
    workspaceId: workspace.id,
    workspaceName: workspace.name,
    workspaceDirectory: workspace.workspaceDirectory,
  };
}

type WebSocketMessage = string | Buffer;

function parseWebSocketJson(message: WebSocketMessage): unknown {
  const rawMessage = typeof message === "string" ? message : message.toString("utf8");
  try {
    return JSON.parse(rawMessage);
  } catch {
    return null;
  }
}

export async function loadSessionMessageReaders() {
  // Use the same ESM module instance as the dynamically loaded daemon client.
  const { WSInboundMessageSchema, WSOutboundMessageSchema } = await loadProtocolSchemas();
  return {
    client(message: WebSocketMessage) {
      const parsed = WSInboundMessageSchema.safeParse(parseWebSocketJson(message));
      return parsed.success && parsed.data.type === "session" ? parsed.data.message : null;
    },
    server(message: WebSocketMessage) {
      const parsed = WSOutboundMessageSchema.safeParse(parseWebSocketJson(message));
      return parsed.success && parsed.data.type === "session" ? parsed.data.message : null;
    },
  };
}

export interface AgentCreatedDelayControl {
  release(): void;
  waitForCreateRequest(): Promise<void>;
  waitForDelayedCreatedStatus(): Promise<void>;
  expectSingleWorkspaceIntent(): void;
}

export async function delayBrowserAgentCreatedStatus(
  page: Page,
): Promise<AgentCreatedDelayControl> {
  const frames = await loadSessionMessageReaders();
  const daemonPortPattern = daemonWsRoutePattern();
  const createRequestIds = new Set<string>();
  const creationRequests: SessionInboundMessage[] = [];
  const delayedForwards: Array<() => void> = [];
  let releaseRequested = false;
  let resolveCreateRequest: (() => void) | null = null;
  let resolveDelayedCreatedStatus: (() => void) | null = null;
  const createRequestSeen = new Promise<void>((resolve) => {
    resolveCreateRequest = resolve;
  });
  const delayedCreatedStatusSeen = new Promise<void>((resolve) => {
    resolveDelayedCreatedStatus = resolve;
  });

  await page.routeWebSocket(daemonPortPattern, (ws) => {
    const server = ws.connectToServer();

    ws.onMessage((message) => {
      const sessionMessage = frames.client(message);
      if (sessionMessage?.type === "send_agent_message_request")
        creationRequests.push(sessionMessage);
      if (
        sessionMessage?.type === "create_agent_request" ||
        sessionMessage?.type === "agent.create.request" ||
        sessionMessage?.type === "workspace.create.request"
      ) {
        creationRequests.push(sessionMessage);
        createRequestIds.add(sessionMessage.requestId);
        resolveCreateRequest?.();
      }
      server.send(message);
    });

    server.onMessage((message) => {
      const sessionMessage = frames.server(message);
      const isCreated =
        (sessionMessage?.type === "status" && sessionMessage.payload.status === "agent_created") ||
        sessionMessage?.type === "agent.create.response" ||
        sessionMessage?.type === "workspace.create.response";
      if (
        isCreated &&
        typeof sessionMessage.payload.requestId === "string" &&
        createRequestIds.has(sessionMessage.payload.requestId)
      ) {
        resolveDelayedCreatedStatus?.();
        if (releaseRequested) {
          ws.send(message);
          return;
        }
        delayedForwards.push(() => ws.send(message));
        return;
      }

      ws.send(message);
    });
  });

  return {
    release() {
      releaseRequested = true;
      for (const forward of delayedForwards.splice(0)) {
        forward();
      }
    },

    expectSingleWorkspaceIntent() {
      expect(creationRequests).toHaveLength(1);
      expect(creationRequests[0]).toMatchObject({
        type: "workspace.create.request",
        agent: { initialPrompt: expect.any(String) },
      });
    },
    waitForCreateRequest: () => createRequestSeen,
    waitForDelayedCreatedStatus: () => delayedCreatedStatusSeen,
  };
}

type AgentCreationIntent = Pick<
  CreateAgentRequestMessage,
  "config" | "initialPrompt" | "attachments"
>;

export interface WorkspaceCreatedDelayControl {
  agentRequests: readonly AgentCreationIntent[];
  release(): void;
  waitForCreateRequest(): Promise<void>;
}

/**
 * Holds workspace readiness events and responses so a test can act while the daemon is still
 * running `git worktree add` — most importantly, navigate somewhere else.
 */
export async function delayBrowserWorkspaceCreatedResponse(
  page: Page,
): Promise<WorkspaceCreatedDelayControl> {
  const frames = await loadSessionMessageReaders();
  const daemonPortPattern = daemonWsRoutePattern();
  const agentRequests: AgentCreationIntent[] = [];
  const creationKeys = new Set<string>();
  const createRequestIds = new Set<string>();
  const delayedForwards: Array<() => void> = [];
  let releaseRequested = false;
  let resolveCreateRequest: (() => void) | null = null;
  const createRequestSeen = new Promise<void>((resolve) => {
    resolveCreateRequest = resolve;
  });

  await page.routeWebSocket(daemonPortPattern, (ws) => {
    const server = ws.connectToServer();

    ws.onMessage((message) => {
      const sessionMessage = frames.client(message);
      if (sessionMessage?.type === "create_agent_request") agentRequests.push(sessionMessage);
      if (sessionMessage?.type === "workspace.create.request") {
        createRequestIds.add(sessionMessage.requestId);
        if (sessionMessage.idempotencyKey) creationKeys.add(sessionMessage.idempotencyKey);
        if (sessionMessage.agent) agentRequests.push(sessionMessage.agent);
        resolveCreateRequest?.();
      }
      server.send(message);
    });

    server.onMessage((message) => {
      const sessionMessage = frames.server(message);
      const isCreation =
        (sessionMessage?.type === "workspace.create.response" &&
          createRequestIds.has(sessionMessage.payload.requestId)) ||
        (sessionMessage?.type === "workspace.create.update" &&
          creationKeys.has(sessionMessage.payload.idempotencyKey));
      if (isCreation && !releaseRequested) {
        delayedForwards.push(() => ws.send(message));
        return;
      }

      ws.send(message);
    });
  });

  return {
    agentRequests,
    release() {
      releaseRequested = true;
      for (const forward of delayedForwards.splice(0)) {
        forward();
      }
    },
    waitForCreateRequest: () => createRequestSeen,
  };
}

type WorkspaceEntry = Awaited<
  ReturnType<NewWorkspaceDaemonClient["fetchWorkspaces"]>
>["entries"][number];

/**
 * Waits for a workspace the caller did not already know about, and returns it. Tests that create a
 * workspace without navigating to it have no route to assert on, so the daemon's own list is the
 * signal that creation finished.
 */
export async function waitForCreatedWorkspace(
  client: NewWorkspaceDaemonClient,
  knownWorkspaceIds: ReadonlySet<string>,
  options?: { timeout?: number },
): Promise<WorkspaceEntry> {
  let created: WorkspaceEntry | undefined;
  await expect
    .poll(
      async () => {
        const payload = await client.fetchWorkspaces();
        created = payload.entries.find((entry) => !knownWorkspaceIds.has(entry.id));
        return created !== undefined;
      },
      { timeout: options?.timeout ?? 60_000 },
    )
    .toBe(true);
  if (!created) {
    throw new Error("Workspace list reported a new workspace but it could not be read back");
  }
  return created;
}

export async function countWorkspaceAgents(
  client: NewWorkspaceDaemonClient,
  workspaceId: string,
): Promise<number> {
  const payload = await client.fetchAgents({ filter: { includeArchived: true } });
  return payload.entries.filter((entry) => entry.agent.workspaceId === workspaceId).length;
}

export async function countWorkspaceTerminals(
  client: NewWorkspaceDaemonClient,
  workspaceId: string,
): Promise<number> {
  const payload = await client.listTerminals(undefined, undefined, { workspaceId });
  return payload.terminals.length;
}
