import { isAccountOrderHoldError } from "./agent/account-order/hold-error.js";
import { readProfileRouteFacts } from "./agent/account-order/profile-facts.js";
import { readUsageRolloverFile } from "./agent/account-order/usage-rollover-file.js";
import { createRefusedLaunchRecovery } from "./agent/account-order/refused-launch.js";
import { parseGitHubRemoteUrl } from "@getpaseo/protocol/git-remote";
import {
  createDashboardCollector,
  summarizeDashboard,
  summarizeDashboardScopes,
} from "./dashboard-history.js";
import { collectDashboardSources } from "./dashboard-sources.js";
import { createNewsletterAudienceCollector } from "./dashboard-newsletter-audience.js";
import { createDashboardIntervalUsage } from "./dashboard-usage.js";
import { detectReleaseInstallationType } from "./installation-type-runtime.js";
import { loadPersistedConfig } from "./persisted-config.js";
import { isRestartHoldError, RestartHoldError } from "./agent/restart-hold.js";
import { createProseQuestionExtractor } from "./agent/questions/prose-extractor.js";
import { readQuestionExtractionFile } from "./agent/questions/extraction-file.js";
import { readBypassApprovalsFile } from "./agent/bypass-approvals.js";
import { loadQuestionReminderSetting } from "./agent/questions/reminder.js";
import { BlockedTaskReviewService } from "./agent/task-checklist/review-service.js";
import { QuestionDefaultTimes } from "./agent/questions/default-time.js";
import { ChecklistWakeService } from "./agent/task-checklist/wake-service.js";
import { AccountQuotaGate } from "./agent/usage-limit/account-quota-gate.js";
import { SignedOutAccounts, SignedOutAlerts } from "./agent/sign-in/signed-out-accounts.js";
import { isAccountHoldError } from "./agent/sign-in/hold-error.js";
import { createSharedAccountOrder } from "./agent/account-order/shared-order.js";
import { readStartupAccountOrderMoves } from "./agent/account-order/moves-file.js";
import { readStartupPaidUsage } from "./agent/account-order/paid-usage-file.js";
import { isGatewayAccount, mayGoPastPlan } from "./agent/account-order/paid-usage.js";
import { readAccountOrderStatus } from "./agent/account-order/status.js";
import { EndOfOrderWaits } from "./agent/account-order/end-of-order.js";
import {
  type AccountOrderTurnOptions,
  createAccountOrderTurnPreparer,
  accountOrderReservationHold,
  accountOrderTurnAdmits,
  hasAccountOrderCandidate,
  liveView,
  storedView,
} from "./agent/account-order/owner-send.js";
import {
  readingFromProviderUsage,
  UsageLimitResumeService,
} from "./agent/usage-limit/resume-service.js";
import { recordsRecoveryCompletion, usageForRetry } from "./agent/account-pool/model-windows.js";
import {
  createConfiguredBootstrapReview,
  deferBootstrapReview,
} from "./execution-installation/coordinator-bootstrap-launch.js";
import { mountInstallationAccountConsumers } from "./execution-installation/accounts/consumers.js";
import { ScheduleStore } from "./schedule/store.js";
import {
  assertSystemThreadArchiveAllowed,
  assertThreadArchiveAllowed,
  assertWorkspaceArchiveAllowed,
} from "./workspace-lifecycle/policy.js";
import { createWorkspaceLifecycleLock } from "./workspace-lifecycle/lock.js";
import { createRestartRecovery } from "./agent/restart-recovery/index.js";
import { openFinishedHelpers, tellFinishedHelpers } from "./finished-helpers/open.js";
import { NO_FINISHED_HELPERS, type FinishedHelpers } from "./finished-helpers/service.js";
import { createIdleRuntimeCleanup } from "./agent/idle-runtime-cleanup/index.js";
import {
  createFinishSubscriptions,
  createFinishObservation,
  createJsonFinishSubscriptionStore,
} from "./agent/finish-subscriptions/index.js";
import { createWorkspaceRuntimeStore } from "./workspace-runtime-store/index.js";
import type { PluginRegistries } from "@getpaseo/protocol/plugin-registry";
import { effectiveTimeZoneName } from "@getpaseo/protocol/installation-settings";
import { daemonTimeZone } from "./execution-installation/settings/time-zone.js";
import { describeHookWorkspace } from "./plugins/lifecycle/index.js";
import express from "express";
import { createServer as createHTTPServer, type IncomingMessage, type ServerResponse } from "http";
import { constants, existsSync, unlinkSync } from "fs";
import { open, rm, stat } from "fs/promises";
import { randomUUID } from "node:crypto";
import { getHostName } from "./host-name.js";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { Logger } from "pino";
import { z } from "zod";
import { createBranchChangeRouteHandler } from "./script-route-branch-handler.js";

export type ListenTarget =
  | { type: "tcp"; host: string; port: number }
  | { type: "socket"; path: string }
  | { type: "pipe"; path: string };

function resolveBoundListenTarget(
  listenTarget: ListenTarget,
  httpServer: ReturnType<typeof createHTTPServer>,
): ListenTarget {
  if (listenTarget.type !== "tcp") {
    return listenTarget;
  }

  const address = httpServer.address();
  if (!address || typeof address === "string") {
    throw new Error("HTTP server did not expose a TCP address after listening");
  }

  return {
    type: "tcp",
    host: listenTarget.host,
    port: address.port,
  };
}

// Matches a Windows drive-letter path like C:\ or D:\
const WINDOWS_DRIVE_RE = /^[A-Za-z]:\\/;

export function parseListenString(listen: string): ListenTarget {
  // 1. Windows named pipes: \\.\pipe\... or pipe://...
  if (listen.startsWith("\\\\.\\pipe\\") || listen.startsWith("pipe://")) {
    return {
      type: "pipe",
      path: listen.startsWith("pipe://") ? listen.slice("pipe://".length) : listen,
    };
  }
  // 2. Explicit unix:// prefix
  if (listen.startsWith("unix://")) {
    return { type: "socket", path: listen.slice(7) };
  }
  // 3. Reject Windows absolute drive paths — they are not Unix sockets
  if (WINDOWS_DRIVE_RE.test(listen)) {
    throw new Error(`Invalid listen string (Windows path is not a valid listen target): ${listen}`);
  }
  // 4. POSIX absolute path (/ or ~) — Unix socket
  if (listen.startsWith("/") || listen.startsWith("~")) {
    return { type: "socket", path: listen };
  }
  // 5. Pure numeric — TCP port on 127.0.0.1
  const trimmed = listen.trim();
  if (/^\d+$/.test(trimmed)) {
    const port = parseInt(trimmed, 10);
    return { type: "tcp", host: "127.0.0.1", port };
  }
  // 6. host:port — TCP
  if (listen.includes(":")) {
    const lastColonIdx = listen.lastIndexOf(":");
    const host = listen.slice(0, lastColonIdx);
    const portStr = listen.slice(lastColonIdx + 1);
    const parsedPort = parseInt(portStr, 10);
    if (!Number.isFinite(parsedPort)) {
      throw new Error(`Invalid port in listen string: ${listen}`);
    }
    const cleanHost = host.startsWith("[") && host.endsWith("]") ? host.slice(1, -1) : host;
    return { type: "tcp", host: cleanHost || "127.0.0.1", port: parsedPort };
  }
  throw new Error(`Invalid listen string: ${listen}`);
}

export function formatListenTarget(listenTarget: ListenTarget | null): string | null {
  if (!listenTarget) {
    return null;
  }
  if (listenTarget.type === "tcp") {
    return `${formatHostForHttpUrl(listenTarget.host)}:${listenTarget.port}`;
  }
  return listenTarget.path;
}

export async function fanOutReconciledWorkspaceUpdates(input: {
  sessions: Iterable<{
    syncWorkspaceGitObserversForExternalWorkspaceIds(workspaceIds: Iterable<string>): Promise<void>;
    emitWorkspaceUpdatesForExternalWorkspaceIds(workspaceIds: Iterable<string>): Promise<void>;
  }>;
  workspaceIds: readonly string[];
  logger: Pick<Logger, "warn">;
}): Promise<void> {
  await Promise.all(
    Array.from(input.sessions, async (session) => {
      try {
        await session.syncWorkspaceGitObserversForExternalWorkspaceIds(input.workspaceIds);
      } catch (error) {
        input.logger.warn(
          { err: error },
          "Failed to sync workspace Git observers after reconciliation",
        );
      }
      try {
        await session.emitWorkspaceUpdatesForExternalWorkspaceIds(input.workspaceIds);
      } catch (error) {
        input.logger.warn({ err: error }, "Failed to emit workspace updates after reconciliation");
      }
    }),
  );
}

import { VoiceAssistantWebSocketServer } from "./websocket-server.js";
import { loadSharingConfig } from "./sharing/sharing-config.js";
import { WorkspaceSetupRuntime } from "./workspace-setup-runtime.js";
import { createWorkspaceLabelService } from "./workspace-labels/index.js";
import { createGitHubService, supportsGitHubChecklistWake } from "../services/github-service.js";
import { createPaseoWorktree as createRegisteredPaseoWorktree } from "./paseo-worktree-service.js";
import { createWorkspaceProvisioningService } from "./session/workspace-provisioning/workspace-provisioning-service.js";
import { createPaseoWorktreeWorkflow } from "./worktree-session.js";
import { streamMedia } from "./file-download/media.js";
import { DownloadTokenStore } from "./file-download/token-store.js";
import { formatAttachmentContentDisposition } from "./file-download/content-disposition.js";
import type { OpenAiSpeechProviderConfig } from "./speech/providers/openai/config.js";
import type { LocalSpeechProviderConfig } from "./speech/providers/local/config.js";
import type { RequestedSpeechProviders } from "./speech/speech-types.js";
import { createSpeechService } from "./speech/speech-runtime.js";
import { createSpeechSettingsOwner } from "./speech/speech-settings.js";
import { AgentManager } from "./agent/agent-manager.js";
import { AgentStorage } from "./agent/agent-storage.js";
import { migrateMovedPaths } from "./migrations/moved-paths.migration.js";
import { applyPendingDevRegistryImportOnHostStartup } from "./migrations/dev-registry-import.migration.js";
import { reconcileQuotaReserveStartup } from "./agent/quota-reserve/reconcile-startup.js";
import { QuotaReservePolling } from "./agent/quota-reserve/polling.js";
import { ProviderUsageService } from "../services/quota-fetcher/service.js";
import { ResetCreditStore } from "../services/quota-fetcher/reset-store.js";
import { withProvidersOff } from "../services/quota-fetcher/manifest.js";
import { attachAgentStoragePersistence } from "./persistence-hooks.js";
import { createAgentMcpServer, serveStatelessAgentMcpRequest } from "./agent/mcp-server.js";
import {
  createNativePaseoToolCatalog,
  createPaseoAgentToolManifest,
  type PaseoToolHostDependencies,
} from "./agent/tools/paseo-tools.js";
import type { PaseoToolRuntimeContext } from "./agent/tools/types.js";
import { createAgentProviderRuntime, factoryAccountRouting } from "./agent/provider-runtime.js";
import { createSessionHostConnector } from "./session-host/connector.js";
import type { HostedSessionRouting } from "./session-host/hosted-agent-client.js";
import { sessionHostPaths } from "./session-host/host-files.js";
import { DEFAULT_RELEASE_CHECK_MS, readDurableSessionsSettings } from "./session-host/settings.js";
import { createAppliedSeqStore } from "./session-host/applied-store.js";
import { loadAdoptedAgents, planHostedStartup } from "./session-host/boot-attach.js";
import { startHostedIdleRelease } from "./session-host/idle-release.js";
import { startIdleSessionRelease } from "./agent/idle-release.js";
import { ensureAgentLoaded, ensureUnarchivedAgentLoaded } from "./agent/agent-loading.js";
import { createPreviewsRouter } from "./previews/routes.js";
import { PreviewsService } from "./previews/service.js";
import { PreviewStore } from "./previews/store.js";
import { renderThumbnail } from "./previews/thumbnail.js";
import { formatSystemNotificationPrompt } from "./agent/agent-messages/index.js";
import { OwnerCommandLedger } from "./owner-command/owner-command-ledger.js";
import { startAgentRun } from "./agent/agent-prompt.js";
import { switchAgentProfileCommand } from "./agent/profile-switch/command.js";
import { ProjectFactoryService } from "./factory/project/service.js";
import { ProjectFactoryStateStore, projectFactoryStatePath } from "./factory/project/state.js";
import { createFactoryHomeClient } from "./execution-installation/factory-home.js";
import { daemonFactoryAccounts } from "./factory/project/account-choice.js";
import {
  createHostedDeliveryRetention,
  initializeRunnerProvenance,
  createBuilderExecutableResolver,
} from "./factory/lean/runner-provenance.js";
import { createFactoryOrphanRetention } from "./factory/lean/pause.js";
import { createLeanBootstrap, type LeanBootstrapDependencies } from "./factory/lean/bootstrap.js";
import { FACTORY_ACTIONS } from "./factory/lean/practice/one-issue.js";
import { openGraphRuns } from "./runs/daemon/open.js";
import { sameRepository } from "./runs/locks/work-item.js";
import { startManagedLeanOwnerBridge } from "./factory/lean/owner-ingress.js";
import { readProjectPreviews } from "./factory/lean/project-previews.js";
import { createNativeDeliveryProvider } from "./factory/lean/delivery-native.js";
import {
  createManagedHostBuilderPublication,
  loadStandaloneBuilderPublication,
} from "./factory/lean/builder-provisioning.js";
import { createLeanHandlers } from "./factory/lean/handlers.js";
import { pickWorkerAccount } from "./agent/account-pool/worker-account.js";
import { resolveProviderType } from "@getpaseo/protocol/provider-preferences";
import {
  loadNativeGateBootstrap,
  loadNativeArtifactTopology,
  loadNativePrivatePlanPeer,
} from "./factory/lean/machines/native-gate-bootstrap.js";
import { profileProvider, resolveDefaultLaunch } from "./system-project/launch-selection.js";
import type { SessionHostConnector } from "./session-host/connector.js";
import { bootstrapWorkspaceRegistries } from "./workspace-registry-bootstrap.js";
import {
  isInstallationManaged,
  startSystemProjectSeeding,
} from "./system-project/ensure-system-project.js";
import type { SystemEnvironment } from "./system-project/manifest.js";
import { startBuildsAgent } from "./system-project/builds-agent.js";
import { startOptimizerAgent } from "./system-project/optimizer-agent.js";
import { WorkspaceReconciliationService } from "./workspace-reconciliation-service.js";
import {
  FileBackedProjectRegistry,
  FileBackedWorkspaceRegistry,
  type WorkspaceArchiveContext,
} from "./workspace-registry.js";
import {
  findNewProjectRejection,
  projectsFolderPolicyFor,
  setActiveProjectsFolder,
} from "./projects-folder.js";
import { isDaemonStateDirectory } from "./agent/tools/workspace-ownership.js";
import { CheckoutDiffManager } from "./checkout-diff-manager.js";
import { ScheduleService } from "./schedule/service.js";
import { QuotaSchedulePreflight } from "./schedule/quota-preflight.js";
import { ProviderQuotaObservationService } from "../services/quota-fetcher/governor-service.js";
import {
  resolveGovernorDirectory,
  type CreateGovernedScheduleRuntime,
} from "./schedule/governed-runtime.js";
import { createGovernedPlacementValidator } from "./schedule/governed-placement.js";
import { QuotaGovernorStore } from "./agent/quota-reserve/governor-store.js";
import { DaemonConfigStore, type MutableDaemonConfig } from "./daemon-config-store.js";
import { accountIsConfigured, attachHostKeyCleanup } from "./host-keys/host-key-cleanup.js";
import { createHostKeyStore } from "./host-keys/host-key-store.js";
import { createGatewayClient, gatewaySender } from "./gateway/gateway-client.js";
import { createGatewaySource } from "./gateway/gateway-source.js";
import { gatewayAccountsDirectory } from "./gateway/gateway-entry.js";
import { createOrchestrationSkills } from "./orchestration-skills/index.js";
import {
  resolveReloadableConfig,
  type ResolvedDaemonSettings,
  type CliConfigOverrides,
} from "./config.js";
import { resolvePaseoToolPolicy } from "./agent/paseo-tool-policy.js";
import { BrowserToolsBroker } from "./browser-tools/broker.js";
import { ComputerUseBroker } from "./computer-use/broker.js";
import { startEmbeddedHeadlessHost } from "./browser-tools/embedded-headless-host.js";
import { DaemonConfigBrowserToolsPolicy } from "./browser-tools/policy.js";
import { WorkspaceGitServiceImpl } from "./workspace-git-service.js";
import { resolveWorkspaceIdForPath } from "./resolve-workspace-id-for-path.js";
import {
  archiveByScope,
  archivePersistedWorkspaceRecord,
  archiveWorkspaceContents,
  cleanupArchivedWorkspacePreviews,
  killTerminalsForWorkspace,
  type ActiveWorkspaceRef,
} from "./workspace-archive-service.js";
import { setupAutoArchiveOnMerge } from "./auto-archive-on-merge/index.js";
import { openMergedWorktrees } from "./worktree-storage/remove-merged.js";
import { registerThreadArchivedListener } from "./thread-worktree-release/listener.js";
import { releaseWorktreeIfUnused } from "./thread-worktree-release/release.js";
import { wrapSessionMessage, type SessionOutboundMessage } from "./messages.js";
import type { TerminalManager } from "../terminal/terminal-manager.js";
import { startWorkerTerminalManager } from "../terminal/worker-terminal-manager.js";
import { applyTerminalAgentHookSetting } from "../terminal/agent-hooks/terminal-agent-hook-setting.js";
import { loadOrCreateDaemonKeyPair } from "./daemon-keypair.js";
import { createRelayRuntime, type RelayRuntime } from "./relay-runtime.js";
import { admitSecuredRelaySocket } from "./websocket/secure-relay-ingress.js";
import type { PushNotificationSender } from "./push/index.js";
import { getOrCreateServerId } from "./server-id.js";
import { resolveDaemonVersion } from "./daemon-version.js";
import type { AgentClient, AgentProvider } from "./agent/agent-sdk-types.js";
import type {
  AgentProfile,
  AgentSkillSelection,
  FirstAgentContext,
  PluginSource,
  TerminalProfile,
} from "@getpaseo/protocol/messages";
import type {
  AgentProviderRuntimeSettingsMap,
  ProviderOverride,
} from "./agent/provider-launch-config.js";
import { type PersistedConfig } from "./persisted-config.js";
import { createServiceProxySubsystem, type ServiceProxySubsystem } from "./service-proxy.js";
import { releaseWorkspaceServicePortPlan } from "./workspace-service-port-registry.js";
import { getCurrentBranch } from "../utils/checkout-git.js";
import {
  createSurvivingServicesWriter,
  readSurvivorWorkspaces,
  relinkWorkspaceScripts,
  SURVIVING_SERVICES_FILE,
  type SurvivingService,
} from "./workspace-script-relink.js";
import { ScriptHealthMonitor } from "./script-health-monitor.js";
import { createScriptStatusEmitter } from "./script-status-projection.js";
import { installPreviewBrokerRestarter, PreviewBrokerRestarter } from "./preview-broker-restart.js";
import { watchPreviewBrokerStatus } from "./preview-broker-status.js";
import { WorkspaceScriptRuntimeStore } from "./workspace-script-runtime-store.js";
import { createWorkspaceScriptsService } from "./session/workspace-scripts/workspace-scripts-service.js";
import { assertWorkspaceAutomationAllowedForWorkspace } from "./workspace-automation-gate.js";
import {
  readSurvivorScript,
  restoreSurvivingService,
  spawnWorkspaceScript,
} from "./worktree-bootstrap.js";
import {
  createManagedProcessRegistry,
  createSystemManagedProcessTable,
  type ManagedProcessRegistry,
} from "./managed-processes/managed-processes.js";
import { terminateWithTreeKill } from "../utils/tree-kill.js";
import { withTimeout } from "../utils/promise-timeout.js";
import { isHostnameAllowed, type HostnamesConfig } from "./hostnames.js";
import {
  createRequireBearerMiddleware,
  isAgentMcpRequestAuthorized,
  type DaemonAuthConfig,
} from "./auth.js";
import { deleteLocalCredential, writeLocalCredential } from "./local-credential.js";
import { createWebUiMiddleware } from "./web-ui.js";
import { WorkspaceAutoName } from "./workspace-auto-name.js";
import { createGitMutationService } from "./session/git-mutation/git-mutation-service.js";
import { workspaceIdsOnCheckout } from "./workspace-directory.js";
import { configureGitProcessPolicy } from "../utils/run-git-command.js";
import { resolveGitProcessPolicy } from "../utils/git-process-scheduler.js";
import { resolveFirstAgentPromptTitle } from "./agent/create-agent-title.js";
import { loadStartupPresetFencePolicy } from "./agent/lead-launch/fence-policy.js";
import {
  createAgentCommand,
  createSkillRefresher,
  startConfirmedLeadLaunch,
  type CreateAgentCommandDependencies,
} from "./agent/create-agent/create.js";
import { archiveAgentCommand, cancelAgentRunCommand } from "./agent/lifecycle-command.js";
import { CreateAgentLifecycleDispatch } from "./agent/create-agent-lifecycle-dispatch.js";
import {
  HubRelationshipController,
  type HubRelationshipClock,
  type HubRelationshipRetryPolicy,
} from "./hub/relationship-controller.js";
import {
  DirectHubRelationshipRemote,
  type HubRelationshipRemote,
} from "./hub/relationship-remote.js";
import { DaemonExecutions } from "./hub/daemon-executions.js";
import { PluginService } from "./plugins/index.js";

import { BuiltinPluginLoader } from "./plugins/builtin/index.js";
import { ManagedPluginSources } from "./plugins/managed-source.js";
import { assertRepositoryIsolationAtStartup } from "../utils/repository-isolation-startup.js";

const MCP_DEBUG_BATCH_LIMIT = 10;
// Startup waits at most this long to re-link services that survived the previous daemon.
const SURVIVING_SERVICES_RELINK_DEADLINE_MS = 3_000;
const STUCK_INITIALIZING_AGENT_LOG_MS = 600_000;
const MCP_DEBUG_SECRET = "[redacted]";
const DOWNLOAD_OPEN_FLAGS =
  process.platform === "win32" ? constants.O_RDONLY : constants.O_RDONLY | constants.O_NOFOLLOW;

function formatHostForHttpUrl(host: string): string {
  return host.includes(":") && !host.startsWith("[") ? `[${host}]` : host;
}

function resolveAgentMcpClientHost(host: string): string {
  if (host === "0.0.0.0") {
    return "127.0.0.1";
  }
  if (host === "::" || host === "[::]") {
    return "::1";
  }
  return host;
}

function createAgentMcpBaseUrl(listenTarget: ListenTarget | null): string | null {
  if (!listenTarget || listenTarget.type !== "tcp") {
    return null;
  }
  const host = resolveAgentMcpClientHost(listenTarget.host);
  return new URL(
    "/mcp/agents",
    `http://${formatHostForHttpUrl(host)}:${listenTarget.port}`,
  ).toString();
}

function createTerminalActivityUrl(listenTarget: ListenTarget | null): string | null {
  if (!listenTarget || listenTarget.type !== "tcp") {
    return null;
  }
  const host = resolveAgentMcpClientHost(listenTarget.host);
  return new URL(
    "/api/terminal-activity",
    `http://${formatHostForHttpUrl(host)}:${listenTarget.port}`,
  ).toString();
}

const TerminalActivityReportSchema = z.object({
  terminalId: z.string().min(1),
  token: z.string().min(1),
  state: z.enum(["running", "idle", "needs-input"]),
});

const TERMINAL_ACTIVITY_STATE_MAP = {
  running: "working",
  idle: "idle",
  "needs-input": "attention",
} as const;

const LOOPBACK_REMOTE_ADDRESSES = new Set(["127.0.0.1", "::1", "::ffff:127.0.0.1"]);

function isLoopbackRemoteAddress(remoteAddress: string | undefined): boolean {
  return remoteAddress !== undefined && LOOPBACK_REMOTE_ADDRESSES.has(remoteAddress);
}

export function createTerminalActivityRouteHandler(
  terminalManager: TerminalManager,
): express.RequestHandler {
  return async (req, res) => {
    if (!isLoopbackRemoteAddress(req.socket.remoteAddress)) {
      res.status(403).json({ error: "Forbidden" });
      return;
    }

    const parsed = TerminalActivityReportSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: "Invalid terminal activity report" });
      return;
    }

    const validation = terminalManager.validateTerminalActivityToken(
      parsed.data.terminalId,
      parsed.data.token,
    );
    if (validation !== "valid") {
      res.status(403).json({ error: "Forbidden" });
      return;
    }

    try {
      const updated = await terminalManager.setTerminalActivity(
        parsed.data.terminalId,
        TERMINAL_ACTIVITY_STATE_MAP[parsed.data.state],
      );
      if (!updated) {
        res.status(403).json({ error: "Forbidden" });
        return;
      }
      res.status(204).end();
    } catch {
      res.status(500).json({ error: "Failed to update terminal activity" });
    }
  };
}

function describeMcpRequest(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return { shape: value === null ? "null" : typeof value };
  }
  const request = value as Record<string, unknown>;
  return {
    shape: "request",
    ...(typeof request.jsonrpc === "string" ? { jsonrpc: request.jsonrpc } : {}),
    ...(typeof request.method === "string" ? { method: request.method } : {}),
    hasId: "id" in request,
    hasParams: "params" in request,
  };
}

function describeMcpDebugPayload(value: unknown): Record<string, unknown> {
  if (!Array.isArray(value)) return describeMcpRequest(value);
  const sampled = value.slice(0, MCP_DEBUG_BATCH_LIMIT).map(describeMcpRequest);
  return {
    shape: "batch",
    count: value.length,
    sampled,
    ...(sampled.length < value.length ? { skipped: value.length - sampled.length } : {}),
  };
}

export type PaseoOpenAIConfig = OpenAiSpeechProviderConfig;
export type PaseoLocalSpeechConfig = LocalSpeechProviderConfig;

export interface PaseoSpeechSttLanguages {
  dictation: string;
  voice: string;
}

export interface PaseoSpeechConfig {
  providers: RequestedSpeechProviders;
  // Where local models live, whether or not a feature currently uses the local provider.
  localModelsDir: string;
  sttLanguages?: PaseoSpeechSttLanguages;
  local?: PaseoLocalSpeechConfig;
}

export type DaemonLifecycleIntent =
  | {
      type: "shutdown";
      clientId: string;
      requestId: string;
      reason: string;
      keepTerminals: boolean;
    }
  | {
      type: "restart";
      clientId: string;
      requestId: string;
      reason: string;
      keepTerminals: boolean;
    };

export interface PaseoDaemonConfig {
  maintenanceRestart?: import("./maintenance-restart-channel.js").MaintenanceRestartBridge;
  listen: string;
  paseoHome: string;
  daemonVersion?: string;
  desktopManaged?: boolean;
  worktreesRoot?: string;
  /** The installation's Projects folder, when configured. */
  projectsFolder?: import("./projects-folder.js").ProjectsFolderConfig;
  corsAllowedOrigins: string[];
  allowedHosts?: HostnamesConfig;
  hostnames?: HostnamesConfig;
  trustedProxies?: true | string[];
  mcpEnabled?: boolean;
  mcpInjectIntoAgents?: boolean;
  usageEnabled?: boolean;
  browserToolsEnabled?: boolean;
  git?: {
    maxProcessesPerSecond: number;
    maxProcessConcurrency: number;
  };
  autoArchiveAfterMerge?: boolean;
  /** Idle days before a merged worktree is removed. Absent or null removes none. */
  mergedWorktreeIdleDays?: number | null;
  /** `false` stops the Host advertising `threadFolders`. Absent means on. */
  threadFolders?: boolean;
  /** `true` lets the Host run saved graphs. Absent means off. */
  graphRuns?: boolean;
  /** Quiet hours before a finished helper leaves the live list. Absent or null hides none. */
  finishedHelperQuietHours?: number | null;
  enableTerminalAgentHooks?: boolean;
  appendSystemPrompt?: string;
  terminalProfiles?: TerminalProfile[];
  agentProfiles?: AgentProfile[];
  sharedProviderPreferences?: MutableDaemonConfig["sharedProviderPreferences"];
  accountQuotaPolicy?: MutableDaemonConfig["accountQuotaPolicy"];
  installationResourceBindings?: MutableDaemonConfig["installationResourceBindings"];
  installationProjectPolicies?: MutableDaemonConfig["installationProjectPolicies"];
  primaryConnection?: MutableDaemonConfig["primaryConnection"];
  installationPrimaryConnection?: MutableDaemonConfig["installationPrimaryConnection"];
  installationPrimaryConnectionSupported?: boolean;
  installationPrimaryConnectionAutomatic?: boolean;
  timeZone?: MutableDaemonConfig["timeZone"];
  skillSelection?: AgentSkillSelection;
  pluginsEnabled?: boolean;
  /** Seeds the Vorteo System project at startup. Defaults on; test daemons turn it off. */
  systemProjectEnabled?: boolean;
  plugins?: Record<string, PluginSource>;
  pluginRegistries?: PluginRegistries;
  pluginRegistryUrl?: string;
  pluginRegistryEnabled?: boolean;
  staticDir: string;
  mcpDebug: boolean;
  isDev?: boolean;
  agentClients: Partial<Record<AgentProvider, AgentClient>>;
  agentStoragePath: string;
  relayEnabled?: boolean;
  relayEnabledMutable?: boolean;
  relayRequireProtectedSecurity?: boolean;
  relayEndpoint?: string;
  relayPublicEndpoint?: string;
  relayUseTls?: boolean;
  relayPublicUseTls?: boolean;
  serviceProxy?: {
    publicBaseUrl: string | null;
    standaloneListen: string | null;
  };
  webUi?: {
    enabled: boolean;
    distDir: string | null;
  };
  appBaseUrl?: string;
  auth?: DaemonAuthConfig;
  openai?: PaseoOpenAIConfig;
  speech?: PaseoSpeechConfig;
  voiceLlmProvider?: AgentProvider | null;
  voiceLlmProviderExplicit?: boolean;
  voiceLlmModel?: string | null;
  dictationFinalTimeoutMs?: number;
  downloadTokenTtlMs?: number;
  agentProviderSettings?: AgentProviderRuntimeSettingsMap;
  idleRuntimeCleanup?: boolean;
  blockedWorkReview?: boolean;
  resumeOnStartup?: boolean;
  resumePrompt?: string;
  providerCatalogRefreshTimeoutMs?: number;
  metadataGeneration?: {
    providers?: Array<{
      provider: string;
      model?: string;
      thinkingOptionId?: string;
    }>;
  };
  providerOverrides?: Record<string, ProviderOverride>;
  log?: PersistedConfig["log"];
  onLifecycleIntent?: (intent: DaemonLifecycleIntent) => void;
  pushNotificationSender?: PushNotificationSender;
  managedProcesses?: ManagedProcessRegistry;
  configReload?: {
    env: NodeJS.ProcessEnv;
    cli?: CliConfigOverrides;
    overrideControlledPaths: string[];
    relayEnabledFallback: boolean;
    startupPersisted: PersistedConfig;
  };
}

export interface PaseoDaemon {
  config: PaseoDaemonConfig;
  agentManager: AgentManager;
  agentStorage: AgentStorage;
  terminalManager: TerminalManager;
  serviceProxy: ServiceProxySubsystem;
  scriptRuntimeStore: WorkspaceScriptRuntimeStore;
  browserToolsBroker: BrowserToolsBroker;
  computerUseBroker: ComputerUseBroker;
  start(): Promise<void>;
  /** onStep names each awaited shutdown stage. */
  stop(options?: { onStep?: (step: string) => void; keepTerminals?: boolean }): Promise<void>;
  getListenTarget(): ListenTarget | null;
  getServerId(): string;
}

export interface PaseoDaemonDependencies {
  collectDashboardSources?: typeof collectDashboardSources;
  createGovernedScheduleRuntime?: CreateGovernedScheduleRuntime;
  builtinPlugins?: BuiltinPluginLoader;
  createLeanGitHub?: LeanBootstrapDependencies["createGitHub"];
  hubRelationshipRemote?: HubRelationshipRemote;
  hubRelationshipClock?: HubRelationshipClock;
  hubRelationshipRetryPolicy?: HubRelationshipRetryPolicy;
  createHubDaemonId?: () => string;
  serverFeatureOverrides?: {
    daemonStatusRpc?: boolean;
    relayConfig?: boolean;
  };
}

function resolveBuiltinPluginLoader(dependencies: PaseoDaemonDependencies): BuiltinPluginLoader {
  return dependencies.builtinPlugins ?? new BuiltinPluginLoader();
}

function createBootstrapManagedProcessRegistry(
  config: Pick<PaseoDaemonConfig, "paseoHome" | "managedProcesses">,
  logger: Logger,
): ManagedProcessRegistry {
  if (config.managedProcesses) {
    return config.managedProcesses;
  }

  return createManagedProcessRegistry({
    paseoHome: config.paseoHome,
    processTable: createSystemManagedProcessTable(),
    terminateProcess: terminateWithTreeKill,
    logger,
  });
}

async function reconcileManagedProcessLedger(
  managedProcesses: ManagedProcessRegistry,
  logger: Logger,
): Promise<void> {
  const reapResult = await managedProcesses.reapStale();
  if (reapResult.checked > 0 || reapResult.errors.length > 0) {
    logger.info(reapResult, "Managed helper process ledger reconciled");
  }
}

function mountWebUi(app: express.Application, config: PaseoDaemonConfig, logger: Logger): void {
  app.use(
    createWebUiMiddleware({
      enabled: config.webUi?.enabled ?? false,
      distDir: config.webUi?.distDir ?? null,
      label: getHostName(),
      logger,
    }),
  );
}

function resolveExpressTrustProxySetting(config: PaseoDaemonConfig): true | string[] {
  return config.trustedProxies ?? ["loopback"];
}

function createInitialRelayConfig(config: ResolvedDaemonSettings): MutableDaemonConfig["relay"] {
  return {
    enabled: config.relayEnabled ?? true,
    requireProtectedSecurity: config.relayRequireProtectedSecurity ?? false,
  };
}

function resolveReloadEnv(config: PaseoDaemonConfig): NodeJS.ProcessEnv {
  return config.configReload?.env ?? process.env;
}

function createInitialMutableDaemonConfig(config: ResolvedDaemonSettings): MutableDaemonConfig {
  const providers = config.providerOverrides ?? {};

  const initialConfig: MutableDaemonConfig = {
    relay: createInitialRelayConfig(config),
    mcp: {
      enabled: config.mcpEnabled ?? true,
      injectIntoAgents: config.mcpInjectIntoAgents ?? true,
    },
    ...(config.hostnames !== undefined ? { hostnames: config.hostnames } : {}),
    cors: { allowedOrigins: config.corsAllowedOrigins },
    trustedProxies: config.trustedProxies ?? ["loopback"],
    git: config.git ?? resolveGitProcessPolicy({ env: process.env }),
    app: { baseUrl: config.appBaseUrl ?? "https://app.paseo.sh" },
    ...(config.providerCatalogRefreshTimeoutMs !== undefined
      ? { catalogRefreshTimeoutMs: config.providerCatalogRefreshTimeoutMs }
      : {}),
    usage: { enabled: config.usageEnabled !== false },
    browserTools: { enabled: config.browserToolsEnabled ?? false },
    providers,
    metadataGeneration: {
      providers: config.metadataGeneration?.providers ?? [],
    },
    autoArchiveAfterMerge: config.autoArchiveAfterMerge ?? false,
    enableTerminalAgentHooks: config.enableTerminalAgentHooks ?? false,
    idleRuntimeCleanup: config.idleRuntimeCleanup !== false,
    blockedWorkReview: config.blockedWorkReview === true,
    resumeOnStartup: config.resumeOnStartup === true,
    resumePrompt: config.resumePrompt ?? "Resume working.",
    appendSystemPrompt: config.appendSystemPrompt ?? "",
    pluginsEnabled: config.pluginsEnabled ?? false,
    plugins: config.plugins ?? {},
    skills: { selection: config.skillSelection },
    sharedProviderPreferences: config.sharedProviderPreferences,
    accountQuotaPolicy: config.accountQuotaPolicy,
    installationResourceBindings: config.installationResourceBindings,
    installationProjectPolicies: config.installationProjectPolicies,
    primaryConnection: config.primaryConnection,
    installationPrimaryConnection: config.installationPrimaryConnection,
    installationPrimaryConnectionSupported: config.installationPrimaryConnectionSupported,
    installationPrimaryConnectionAutomatic: config.installationPrimaryConnectionAutomatic,
    timeZone: daemonTimeZone(config.timeZone),
  };

  if (config.terminalProfiles !== undefined) {
    initialConfig.terminalProfiles = config.terminalProfiles;
  }

  if (config.agentProfiles !== undefined) {
    initialConfig.agentProfiles = config.agentProfiles;
  }

  return initialConfig;
}

function migrateLegacyProviderPreferences(store: DaemonConfigStore, logger: Logger): void {
  try {
    store.initializeProviderPreferences();
  } catch (error) {
    // Migration failure disables its advertised capability without preventing legacy chat recovery.
    logger.error(
      { err: error },
      "Shared provider preferences migration failed; retaining legacy profiles",
    );
  }
}

function configureDaemonGitPolicy(config: PaseoDaemonConfig): void {
  configureGitProcessPolicy(config.git ?? resolveGitProcessPolicy({ env: process.env }));
}

/** While the host waits to exit for an upgrade, idle hosted sessions are released so it can. */
function startIdleReleaseForUpgrade(
  paseoHome: string,
  manager: AgentManager,
  connector: SessionHostConnector,
  logger: Logger,
) {
  const settings = readDurableSessionsSettings(paseoHome);
  return startHostedIdleRelease({
    manager,
    connector,
    logger: logger.child({ module: "session-host" }),
    idleMs: settings.idleReleaseMs,
    // The same cadence the host uses to look for a newer release.
    intervalMs: settings.releaseCheckMs ?? DEFAULT_RELEASE_CHECK_MS,
  });
}

// Before agent storage and the registries load, so they read the moved paths.
// A failed move keeps the earlier records, which stay usable through their old paths.
async function migrateMovedCheckouts(config: PaseoDaemonConfig, logger: Logger): Promise<void> {
  const moves = config.projectsFolder?.movedPaths;
  if (!moves?.length) return;
  await migrateMovedPaths({
    paseoHome: config.paseoHome,
    agentStoragePath: config.agentStoragePath,
    moves,
    logger,
  }).catch((error: unknown) => {
    logger.warn({ err: error }, "Could not move records for relocated checkouts");
  });
}

async function loadFactoryMachineBootstrap(
  input: Omit<Parameters<typeof loadNativeGateBootstrap>[0], "environment" | "runningRuntime"> & {
    factoryHome: ReturnType<typeof createFactoryHomeClient>;
  },
) {
  const native = {
    ...input,
    environment: input.factoryHome?.environment,
    runningRuntime: fileURLToPath(new URL("../../../../../", import.meta.url)),
  };
  const [gate, privatePlanPeer] = await Promise.all([
    loadNativeGateBootstrap(native),
    loadNativePrivatePlanPeer(native),
  ]);
  let artifactTopology: ReturnType<typeof loadNativeArtifactTopology> | undefined;
  return {
    ...gate,
    privatePlanPeer,
    async authorizeArtifactDirectory(directory: string) {
      const pending = (artifactTopology ??= loadNativeArtifactTopology(native));
      const verify = await pending.catch(() => undefined);
      if (!verify && artifactTopology === pending) artifactTopology = undefined;
      return verify ? verify(directory) : false;
    },
  };
}

function createLeanOnReader(
  paseoHome: string,
  projectRegistry: FileBackedProjectRegistry,
  factoryHome: ReturnType<typeof createFactoryHomeClient>,
): (repository: string) => Promise<boolean> {
  const reader = new ProjectFactoryStateStore(projectFactoryStatePath(paseoHome));
  const environment = factoryHome?.environment;
  return async (repository) => {
    const file = await reader.read();
    for (const [projectId, record] of Object.entries(file.projects)) {
      if (record.mode !== "lean" || (!record.enabled && !record.cleanupPending)) continue;
      if (!sameRepository(record.repository, repository)) continue;
      if (environment && record.home && record.home.environment !== environment) continue;
      if (record.cleanupPending) return true;
      const project = await projectRegistry.get(projectId);
      if (project?.kind === "git" && project.archivedAt === null) return true;
    }
    return false;
  };
}

function leanGuardOf(
  graphRuns: ReturnType<typeof openGraphRuns>,
): NonNullable<ReturnType<typeof openGraphRuns>>["guardLeanTurnOn"] | undefined {
  return graphRuns?.guardLeanTurnOn;
}

export async function createPaseoDaemon(
  config: PaseoDaemonConfig,
  rootLogger: Logger,
  dependencies: PaseoDaemonDependencies = {},
): Promise<PaseoDaemon> {
  // A malformed or contradictory repository isolation setting stops the daemon here.
  const repositoryIsolation = assertRepositoryIsolationAtStartup();
  configureDaemonGitPolicy(config);
  const logger = rootLogger.child({ module: "bootstrap" });
  logger.info(repositoryIsolation, "Repository isolation");
  const obsoleteTimelineDirectory = path.join(config.paseoHome, "agent-timelines");
  await rm(obsoleteTimelineDirectory, { recursive: true, force: true }).catch((error) => {
    logger.warn(
      { err: error, path: obsoleteTimelineDirectory },
      "Failed to remove obsolete agent timeline data",
    );
  });
  const bootstrapStart = performance.now();
  const elapsed = () => `${(performance.now() - bootstrapStart).toFixed(0)}ms`;
  const daemonVersion = config.daemonVersion ?? resolveDaemonVersion(import.meta.url);
  const baseMutableConfig = createInitialMutableDaemonConfig(config);
  const initialMutableConfig = {
    ...baseMutableConfig,
    // Kept outside config.json; see moves-file.ts.
    accountOrderMoves: await readStartupAccountOrderMoves(config.paseoHome, baseMutableConfig),
    // Kept outside config.json; see paid-usage-file.ts.
    paidUsage: await readStartupPaidUsage(config.paseoHome, baseMutableConfig, (message) =>
      logger.warn(message),
    ),
    // Kept outside config.json; see usage-rollover-file.ts.
    usageRollover: await readUsageRolloverFile(config.paseoHome, (message) => logger.warn(message)),
    // Kept outside config.json; see questions/extraction-file.ts.
    questionExtraction: await readQuestionExtractionFile(config.paseoHome, (message) =>
      logger.warn(message),
    ),
    // Kept outside config.json; see agent/bypass-approvals.ts.
    bypassApprovals: await readBypassApprovalsFile(config.paseoHome, (message) =>
      logger.warn(message),
    ),
    // Kept outside config.json; see questions/reminder.ts.
    questionReminder: {
      enabled: (
        await loadQuestionReminderSetting(config.paseoHome, Date.now(), (message) =>
          logger.warn(message),
        )
      ).enabled,
    },
  };
  const speechService = createSpeechService({
    logger,
    openaiConfig: config.openai,
    speechConfig: config.speech,
  });
  logger.info({ elapsed: elapsed() }, "Speech service created");
  const daemonConfigStore = new DaemonConfigStore(config.paseoHome, initialMutableConfig, logger, {
    relayEnabledMutable: config.relayEnabledMutable ?? true,
    startupPersisted: config.configReload?.startupPersisted,
    speech: createSpeechSettingsOwner({
      paseoHome: config.paseoHome,
      env: resolveReloadEnv(config),
      speechService,
    }),
    reloadSource: {
      resolve: (persisted) => {
        const reloaded = resolveReloadableConfig(persisted, {
          env: resolveReloadEnv(config),
          cli: config.configReload?.cli,
          relayEnabledFallback: config.configReload?.relayEnabledFallback,
        });
        return {
          mutable: createInitialMutableDaemonConfig(reloaded),
          overrideControlledPaths: reloaded.overrideControlledPaths,
        };
      },
    },
  });
  migrateLegacyProviderPreferences(daemonConfigStore, logger);
  // Removes the key of every account that is no longer configured, now and after each change.
  // The daemon's one host key store: created once here and passed on, so its lock covers every
  // save, removal and cleanup.
  const hostKeys = createHostKeyStore(config.paseoHome, {
    logger,
    isConfigured: (accountId) => accountIsConfigured(daemonConfigStore.get().providers, accountId),
  });
  attachHostKeyCleanup({ store: daemonConfigStore, keys: hostKeys, logger });
  const gatewaySource = createGatewaySource({
    client: createGatewayClient({ fetch: gatewaySender(fetch) }),
    keys: hostKeys,
  });
  const orchestrationSkills = createOrchestrationSkills(daemonConfigStore);
  void orchestrationSkills.autoUpdate().catch((error) => {
    logger.error({ err: error }, "Failed to maintain orchestration skills at startup");
  });
  const browserToolsPolicy = new DaemonConfigBrowserToolsPolicy(daemonConfigStore);
  const browserToolsBroker = new BrowserToolsBroker({});
  const computerUseBroker = new ComputerUseBroker({ logger });
  // Read at startup; changing daemon.browserTools.headlessHost requires a restart.
  const embeddedHeadlessHost = startEmbeddedHeadlessHost({
    broker: browserToolsBroker,
    persisted: loadPersistedConfig(config.paseoHome),
    logger,
  });
  let projectFactoryService: ProjectFactoryService | null = null;
  let leanFactory: ReturnType<typeof createLeanBootstrap> | null = null;
  let leanOwnerBridge: Awaited<ReturnType<typeof startManagedLeanOwnerBridge>> | null = null;
  let startingLeanOwnerBridge: Promise<void> | undefined;
  const leanHandlers = createLeanHandlers(
    (projectId) => leanFactory?.runtime(projectId) ?? null,
    undefined,
    {
      readShadow: async (projectId) => (await leanFactory?.readShadow(projectId)) ?? null,
      ownerIngressReady: async () => (await leanOwnerBridge?.ready()) === true,
      delivery: (projectId) => leanFactory?.delivery(projectId) ?? null,
      recipeGrantSupported: () => leanFactory?.recipeGrantSupported === true,
      inspectRecipeGrant: (projectId) =>
        leanFactory?.inspectRecipeGrant(projectId) ??
        Promise.resolve({ refused: "Recipe approval is unavailable." }),
      approveRecipeGrant: (input, verifyOwner) =>
        leanFactory?.approveRecipeGrant(input, verifyOwner) ??
        Promise.resolve({ refused: "Recipe approval is unavailable." }),
      readReleaseRecipe: async (projectId) => leanFactory?.readReleaseRecipe(projectId),
      async readViewDetails(projectId) {
        if (!workspaceRegistry) return null;
        return { previews: await readProjectPreviews(projectId, workspaceRegistry) };
      },
      async readSetupConfig(projectId) {
        if (!leanFactory) throw new Error("Factory setup is unavailable.");
        return leanFactory.readSetupConfig(projectId);
      },
      async proposeSetupConfig(input, verifyOwner) {
        if (!leanFactory) throw new Error("Factory setup is unavailable.");
        return leanFactory.proposeSetupConfig(input, verifyOwner);
      },
    },
  );
  // The provider snapshot starts after plugins; until then only the config's switches count.
  let providersOutOfUse = (): readonly string[] =>
    Object.entries(daemonConfigStore.get().providers ?? {})
      .filter(([, provider]) => provider?.enabled === false)
      .map(([providerId]) => providerId);
  const pluginRuntime: PluginService = new PluginService(logger, daemonConfigStore, daemonVersion, {
    providersOutOfUse: () => providersOutOfUse(),
    factoryProject: () => projectFactoryService,
    factoryLean: leanHandlers,
    factoryLeanSetupAvailable: () => leanFactory !== null,
    usageAgents: {
      hasAgent: (id) => agentManager.getAgent(id) !== null,
      usageSession: (id) => agentManager.usageSession(id),
      usageAccount: (id) => agentManager.usageAccount(id),
    },
    managedSources: new ManagedPluginSources(config.paseoHome, {
      enabled: config.pluginRegistryEnabled,
      registries: config.pluginRegistries,
      defaultUrl: config.pluginRegistryUrl,
    }),
    builtinPlugins: resolveBuiltinPluginLoader(dependencies),
    settingsDirectory: path.join(config.paseoHome, "plugin-settings"),
    usageSnapshotPath: path.join(config.paseoHome, "usage", "last-readings.json"),
  });

  const serverId = getOrCreateServerId(config.paseoHome, { logger });
  const coordinatorBootstrap = deferBootstrapReview(() =>
    createConfiguredBootstrapReview(serverId),
  );
  const daemonKeyPair = await loadOrCreateDaemonKeyPair(config.paseoHome, logger);
  const managedProcesses = createBootstrapManagedProcessRegistry(config, logger);
  // Reconcile the helper-process ledger in the background so it never blocks the
  // daemon from coming up; terminating a live leftover can take a few seconds.
  // Best-effort, so a failure is logged here rather than crashing startup.
  void reconcileManagedProcessLedger(managedProcesses, logger).catch((error) => {
    logger.warn({ err: error }, "Failed to reconcile managed helper process ledger");
  });
  let relayRuntime: RelayRuntime | null = null;

  const staticDir = config.staticDir;
  const downloadTokenTtlMs = config.downloadTokenTtlMs ?? 60000;

  const downloadTokenStore = new DownloadTokenStore({
    ttlMs: downloadTokenTtlMs,
  });

  // Capability token authenticating the daemon's own agents to the loopback
  // Agent MCP endpoint (/mcp/agents). Random per daemon run, injected only into
  // local agent configs and the daemon's own MCP client — never sent to remote
  // clients — so it cannot be replayed off-box. This lets the injected MCP
  // authenticate even when the daemon password is set via the app (hash only,
  // no plaintext available). Mirrors the /api/files/download capability-token
  // pattern.
  const agentMcpAuthToken = randomUUID();

  const listenTarget = parseListenString(config.listen);

  const app = express();
  app.set("trust proxy", resolveExpressTrustProxySetting(config));
  daemonConfigStore.onFieldChange("trustedProxies", (value) => {
    app.set("trust proxy", value ?? ["loopback"]);
  });
  let boundListenTarget: ListenTarget | null = null;
  let workspaceRegistry: FileBackedWorkspaceRegistry | null = null;
  const terminalManager = await startWorkerTerminalManager({
    paseoHome: config.paseoHome,
    paseoVersion: daemonVersion,
    logger,
    getTerminalActivityUrl: () => createTerminalActivityUrl(boundListenTarget),
  });
  applyTerminalAgentHookSetting({ store: daemonConfigStore, logger });

  const serviceProxyPublicBaseUrl = config.serviceProxy?.publicBaseUrl
    ? config.serviceProxy.publicBaseUrl
    : null;
  const serviceProxy = createServiceProxySubsystem({
    logger,
    publicBaseUrl: serviceProxyPublicBaseUrl,
  });
  const scriptRuntimeStore = new WorkspaceScriptRuntimeStore();
  const workspaceSetupRuntime = new WorkspaceSetupRuntime();
  let configuredHostnames = config.hostnames ?? config.allowedHosts;
  let appBaseUrl = config.appBaseUrl ?? "https://app.paseo.sh";
  daemonConfigStore.onFieldChange("hostnames", (value) => {
    configuredHostnames = value as HostnamesConfig | undefined;
  });
  daemonConfigStore.onFieldChange("app.baseUrl", (value) => {
    appBaseUrl = typeof value === "string" ? value : "https://app.paseo.sh";
  });
  let wsServer: VoiceAssistantWebSocketServer | null = null;
  let finishedHelpers: FinishedHelpers = NO_FINISHED_HELPERS;
  let serviceProxyListenTarget: ListenTarget | null = null;
  const emitScriptStatus = createScriptStatusEmitter({
    sessions: () =>
      wsServer?.listSessions().map((session) => ({
        emit: (message) => session.emitServerMessage(message),
      })) ?? [],
    serviceProxy,
    runtimeStore: scriptRuntimeStore,
    daemonPort: () => (boundListenTarget?.type === "tcp" ? boundListenTarget.port : null),
    resolveWorkspaceDirectory: async (workspaceId) =>
      (await workspaceRegistry?.get(workspaceId))?.cwd ?? null,
    logger,
    serviceProxyPublicBaseUrl,
    resolveHealth: (hostname) => scriptHealthMonitor.getHealthForHostname(hostname),
  });
  const scriptHealthMonitor = new ScriptHealthMonitor({
    serviceProxy,
    onChange: emitScriptStatus,
  });
  // Managed preview state reaches clients when the broker reports a change or a
  // restart this daemon submitted moves on, not only when a health probe changes.
  installPreviewBrokerRestarter(
    new PreviewBrokerRestarter({
      logger,
      onChange: (workspaceId) => void emitScriptStatus(workspaceId),
    }),
  );
  const stopPreviewBrokerWatch = watchPreviewBrokerStatus({
    onWorkspaceChanged: (workspaceId) => void emitScriptStatus(workspaceId),
  });
  const handleBranchChange = createBranchChangeRouteHandler({
    serviceProxy,
    onRoutesChanged: (workspaceId) => {
      scriptHealthMonitor.invalidateWorkspace(workspaceId);
    },
    logger,
  });

  // Service proxy classifies service hosts before daemon auth/route fallthrough.
  // Registered service hosts proxy directly; known service namespaces without a
  // route return 404 and never reach daemon APIs.
  app.use(serviceProxy.middleware());

  // Host allowlist / DNS rebinding protection (vite-like semantics).
  // For non-TCP (unix sockets), skip host validation.
  if (listenTarget.type === "tcp") {
    app.use((req, res, next) => {
      const hostHeader = typeof req.headers.host === "string" ? req.headers.host : undefined;
      if (!isHostnameAllowed(hostHeader, configuredHostnames)) {
        res.status(403).json({ error: "Invalid Host header" });
        return;
      }
      next();
    });
  }

  // CORS - allow same-origin + configured origins
  const fixedAllowedOrigins = [
    // Packaged desktop renderers use the custom paseo:// protocol scheme.
    "paseo://app",
    // For TCP, add localhost variants
    ...(listenTarget.type === "tcp"
      ? [
          `http://${listenTarget.host}:${listenTarget.port}`,
          `http://localhost:${listenTarget.port}`,
          `http://127.0.0.1:${listenTarget.port}`,
        ]
      : []),
  ];
  const allowedOrigins = new Set([...config.corsAllowedOrigins, ...fixedAllowedOrigins]);
  daemonConfigStore.onFieldChange("cors.allowedOrigins", (value) => {
    allowedOrigins.clear();
    for (const origin of [...((value as string[] | undefined) ?? []), ...fixedAllowedOrigins]) {
      allowedOrigins.add(origin);
    }
  });

  app.use((req, res, next) => {
    const origin = req.headers.origin;
    if (origin && (allowedOrigins.has("*") || allowedOrigins.has(origin))) {
      res.setHeader("Access-Control-Allow-Origin", origin);
      res.setHeader("Access-Control-Allow-Methods", "GET, POST, DELETE, OPTIONS");
      res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization");
      res.setHeader("Access-Control-Allow-Credentials", "true");
    }
    if (req.method === "OPTIONS") {
      res.status(204).end();
      return;
    }
    next();
  });

  // Local, harmless, and token-gated; deliberately skips daemon auth.
  app.post(
    "/api/terminal-activity",
    express.json(),
    createTerminalActivityRouteHandler(terminalManager),
  );

  // Previews gallery: review pages, frozen snapshots and owner annotations. Mounted ahead
  // of daemon auth because every route authenticates itself; see previews/routes.ts.
  const previews = new PreviewsService({
    store: new PreviewStore(path.join(config.paseoHome, "previews")),
    deliver: async (agentId, messageId, text) => {
      await ensureUnarchivedAgentLoaded(agentId, { agentManager, agentStorage, logger });
      await agentManager.queueOwnerMessage(agentId, messageId, text);
    },
    describeAgent: (agentId) => {
      const agent = agentManager.getAgent(agentId);
      if (!agent) return null;
      return {
        ...(agent.config.title ? { title: agent.config.title } : {}),
        ...(agent.workspaceId ? { workspaceId: agent.workspaceId } : {}),
      };
    },
    // Saved workspace membership is available while the thread is unloaded.
    describeStoredAgent: (agentId) => agentStorage.getLoadedRecord(agentId),
    onChanged: (revision) => {
      finishedHelpers.changed("previewing");
      wsServer?.broadcast({
        type: "session",
        message: { type: "previews.changed", payload: { revision } },
      });
    },
    renderThumbnail,
    loopbackBaseUrl: () =>
      boundListenTarget?.type === "tcp" ? `http://127.0.0.1:${boundListenTarget.port}` : null,
    warn: (context, message) => logger.warn(context, message),
  });
  app.use("/api/previews", createPreviewsRouter(previews));

  // Serve the bundled browser web UI when enabled. Mounted after service-proxy
  // classification and host/CORS handling, but before daemon bearer auth, so
  // static app files load without the daemon password while API/WebSocket calls
  // remain protected.
  mountWebUi(app, config, logger);

  let localCredential: string | null = null;
  const daemonAuth = { ...config.auth, localCredential: () => localCredential };
  app.use(
    createRequireBearerMiddleware(daemonAuth, (context) => {
      logger.warn(context, "Rejected HTTP request with invalid daemon password");
    }),
  );

  app.use(express.json());
  // Called only for requests after startup, once the agent manager exists.
  const providerInUse = (providerId: string) => agentManager.isProviderInUse(providerId);
  const accountSessionHooks = mountInstallationAccountConsumers(app, {
    paseoHome: config.paseoHome,
    store: daemonConfigStore,
    hostKeys,
    providerSessionActivity: (providerId) => agentManager.providerSessionActivity(providerId),
    providerBusyTitles: (providerId) => agentManager.providerBusyTitles(providerId),
    providerInUse,
    logger,
    onApplied: (providerId) => {
      void providerSnapshotManager
        .refreshSettingsSnapshot({ providers: [providerId] })
        .catch(() => {
          logger.warn({ providerId }, "Installation account provider catalog refresh is pending");
        });
    },
    // Fires only for requests after startup, once the signed-out accounts exist.
    onSignInReplaced: (providerId) => signedOutAccounts.confirmSignedIn(providerId, "sign-in"),
    // A key delivered again, such as the owner saving it again, reopens a cached rejection here.
    onGatewayKeyDelivered: (providerId) => providerSnapshotManager.gatewayKeyDelivered(providerId),
  });

  // Serve static files from public directory
  app.use("/public", express.static(staticDir));

  // Health check endpoint
  app.get("/api/health", (_req, res) => {
    res.json({ status: "ok", timestamp: new Date().toISOString() });
  });

  app.get("/api/status", (_req, res) => {
    res.json({
      status: "server_info",
      serverId,
      hostname: getHostName(),
      version: daemonVersion,
      listen: formatListenTarget(boundListenTarget ?? listenTarget),
    });
  });

  const handleFileDownload = async (req: express.Request, res: express.Response): Promise<void> => {
    const token =
      typeof req.query.token === "string" && req.query.token.trim().length > 0
        ? req.query.token.trim()
        : null;

    if (!token) {
      res.status(400).json({ error: "Missing download token" });
      return;
    }

    if (req.query.playback === "1") {
      const clip = downloadTokenStore.playbackToken(token);
      if (!clip?.identity) {
        res.sendStatus(403);
        return;
      }
      await streamMedia(req, res, clip.absolutePath, clip.identity, clip.mimeType).catch(() =>
        res.sendStatus(404),
      );
      return;
    }
    const entry = downloadTokenStore.consumeToken(token);
    if (!entry) {
      res.status(403).json({ error: "Invalid or expired token" });
      return;
    }

    let fileHandle: Awaited<ReturnType<typeof open>> | null = null;
    try {
      fileHandle = await open(entry.absolutePath, DOWNLOAD_OPEN_FLAGS);
      const fileStats = await fileHandle.stat();
      if (res.destroyed) {
        return;
      }
      if (!fileStats.isFile()) {
        res.status(404).json({ error: "File not found" });
        return;
      }

      res.setHeader("Content-Type", entry.mimeType);
      res.setHeader("Content-Disposition", formatAttachmentContentDisposition(entry.fileName));
      res.setHeader("Content-Length", fileStats.size.toString());

      const stream = fileHandle.createReadStream();
      fileHandle = null;
      res.once("close", () => stream.destroy());
      stream.on("error", (err) => {
        logger.error({ err }, "Failed to stream download");
        if (!res.headersSent) {
          res.status(500).json({ error: "Failed to read file" });
        } else {
          res.end();
        }
      });
      stream.pipe(res);
    } catch (err) {
      logger.error({ err }, "Failed to download file");
      if (!res.headersSent) {
        res.status(404).json({ error: "File not found" });
      }
    } finally {
      await fileHandle?.close().catch(() => undefined);
    }
  };

  app.get("/api/files/download", (req, res) => {
    void handleFileDownload(req, res);
  });

  const httpServer = createHTTPServer(app);

  // Script proxy WebSocket upgrade handler — must be registered before the
  // VoiceAssistantWebSocketServer attaches its own "upgrade" listener so that
  // script-bound upgrades are forwarded first. The handler is a no-op for
  // requests that don't match a registered script route.
  httpServer.on("upgrade", serviceProxy.upgradeHandler({ passthroughUnknown: true }));

  if (config.serviceProxy?.standaloneListen) {
    serviceProxyListenTarget = parseListenString(config.serviceProxy.standaloneListen);
  }

  await migrateMovedCheckouts(config, logger);
  const agentStorage = new AgentStorage(config.agentStoragePath, logger);
  // Before any registry parses a path, so alias paths load and store in logical form.
  setActiveProjectsFolder(config.projectsFolder);
  await applyPendingDevRegistryImportOnHostStartup(
    config.paseoHome,
    logger,
    config.projectsFolder,
  ).catch((error: unknown) => {
    logger.error({ err: error }, "Failed to apply staged Dev migration import");
  });
  // The same Projects folder rule the add project request applies to agent-registered projects.
  const newProjectPolicy = projectsFolderPolicyFor(config.projectsFolder);
  const projectRegistry = new FileBackedProjectRegistry(
    path.join(config.paseoHome, "projects", "projects.json"),
    logger,
  );
  const archiveScheduleStore = new ScheduleStore(path.join(config.paseoHome, "schedules"), logger);
  const assertArchiveAllowed = async (workspaceId: string): Promise<void> => {
    await assertWorkspaceArchiveAllowed(
      {
        workspaces: archiveWorkspaceRegistry,
        schedules: archiveScheduleStore,
        agents: agentStorage,
      },
      workspaceId,
    );
  };
  const archiveWorkspaceRegistry = new FileBackedWorkspaceRegistry(
    path.join(config.paseoHome, "projects", "workspaces.json"),
    logger,
    { assertArchiveAllowed },
  );
  workspaceRegistry = archiveWorkspaceRegistry;
  const workspaceLock = createWorkspaceLifecycleLock();
  const workspaceLabelService = createWorkspaceLabelService({
    paseoHome: config.paseoHome,
    workspaceRegistry,
  });
  const github = createGitHubService();
  // Working directories of running or starting agents, computed once per synchronous pass: one
  // workspace git activity check asks this for every workspace of a repository.
  let activeAgentCwds: Set<string> | null = null;
  const stuckInitializingAgentIds = new Set<string>();
  const getActiveAgentCwds = (): Set<string> => {
    if (activeAgentCwds) return activeAgentCwds;
    const cwds = new Set<string>();
    const nowMs = Date.now();
    for (const agent of agentManager.listAgents()) {
      if (agent.lifecycle !== "running" && agent.lifecycle !== "initializing") {
        stuckInitializingAgentIds.delete(agent.id);
        continue;
      }
      cwds.add(path.resolve(agent.cwd));
      // An agent stuck initializing keeps its repository on the frequent background fetch.
      if (
        agent.lifecycle === "initializing" &&
        nowMs - agent.updatedAt.getTime() > STUCK_INITIALIZING_AGENT_LOG_MS &&
        !stuckInitializingAgentIds.has(agent.id)
      ) {
        stuckInitializingAgentIds.add(agent.id);
        logger.warn(
          { agentId: agent.id, cwd: agent.cwd, initializingSince: agent.updatedAt.toISOString() },
          "Agent has been initializing for over 10 minutes; its repository stays on the active git fetch schedule",
        );
      }
    }
    activeAgentCwds = cwds;
    queueMicrotask(() => {
      activeAgentCwds = null;
    });
    return cwds;
  };
  const workspaceGitService = new WorkspaceGitServiceImpl({
    logger,
    paseoHome: config.paseoHome,
    worktreesRoot: config.worktreesRoot,
    isWorkspaceActive: (cwd) =>
      getActiveAgentCwds().has(cwd) ||
      (wsServer?.listSessions().some((session) => session.isWorkspaceGitActive(cwd)) ?? false),
    deps: {
      forgeOverrides: { github },
    },
  });
  const workspaceRuntimeStore = createWorkspaceRuntimeStore();
  workspaceGitService.onSnapshotUpdated((snapshot) => workspaceRuntimeStore.set(snapshot));
  workspaceRegistry.subscribeToMutations(async (mutation) => {
    if (mutation.kind === "remove" && mutation.workspace) {
      const cwd = path.resolve(mutation.workspace.cwd);
      const workspaces = await workspaceRegistry.list();
      const hasActiveWorkspace = workspaces.some(
        (workspace) => !workspace.archivedAt && path.resolve(workspace.cwd) === cwd,
      );
      if (!hasActiveWorkspace) workspaceRuntimeStore.remove(cwd);
    }
    if (mutation.kind === "archive" && mutation.workspace) {
      pluginRuntime.emit("workspace.archive.after", {
        workspace: describeHookWorkspace(mutation.workspace),
      });
    }
  });
  const workspaceProvisioning = createWorkspaceProvisioningService({
    lifecycle: pluginRuntime,
    serverId,
    projectRegistry,
    workspaceRegistry,
    workspaceGitService,
    isDirectory: async (target) => (await stat(target).catch(() => null))?.isDirectory() ?? false,
    workspaceLock,
    logger,
  });
  const { connector: sessionHostConnector, routing: sessionHostRouting } =
    createDurableSessionsRouting({ paseoHome: config.paseoHome, logger, release: daemonVersion });
  const factoryHome = createFactoryHomeClient(process.env.VORTEO_INSTALLATION_CLIENT_CONFIG);
  const accountRouting = factoryAccountRouting(
    factoryHome,
    daemonConfigStore,
    config.paseoHome,
    serverId,
    createBuilderExecutableResolver(config.paseoHome, serverId, workspaceRegistry),
  );
  const agentProviderRuntime = await createAgentProviderRuntime({
    paseoHome: config.paseoHome,
    logger,
    snapshotManager: {
      ...accountRouting.snapshotOptions,
      sessionHost: sessionHostRouting,
      hostKeys,
      gatewaySource,
      gatewayAccountsRoot: gatewayAccountsDirectory(config.paseoHome),
      refreshTimeoutMs: config.providerCatalogRefreshTimeoutMs,
      runtimeSettings: config.agentProviderSettings,
      providerOverrides: config.providerOverrides,
      workspaceGitService,
      managedProcesses,
      isDev: config.isDev === true,
      extraClients: config.agentClients,
      isInstallation: () =>
        Boolean(daemonConfigStore.get().sharedProviderPreferences?.installation),
    },
  });
  const providerSnapshotManager = agentProviderRuntime.snapshotManager;
  providersOutOfUse = () => providerSnapshotManager.providersOutOfUse();
  daemonConfigStore.registerProviderDefaults(providerSnapshotManager.listRegisteredProviderIds());
  daemonConfigStore.onFieldChange("catalogRefreshTimeoutMs", (value) => {
    providerSnapshotManager.setRefreshTimeoutMs(typeof value === "number" ? value : undefined);
  });
  daemonConfigStore.onFieldChange("git.maxProcessesPerSecond", () => {
    const git = daemonConfigStore.get().git;
    if (git) configureGitProcessPolicy(git);
  });
  daemonConfigStore.onFieldChange("git.maxProcessConcurrency", () => {
    const git = daemonConfigStore.get().git;
    if (git) configureGitProcessPolicy(git);
  });
  const initialAgentManagerState = providerSnapshotManager.getAgentManagerProviderState();
  const agentManager = new AgentManager({
    getSharedProviderConfig: () => daemonConfigStore.get(),
    isProviderOutOfUse: (provider) => providersOutOfUse().includes(provider),
    assertWorkspaceArchiveAllowed: assertArchiveAllowed,
    workspaceLookup: (workspaceId) => workspaceRegistry.get(workspaceId),
    workspaceLock,
    assertThreadArchiveAllowed: async ({ workspaceId, agentId, running }) => {
      const workspace = await archiveWorkspaceRegistry.get(workspaceId);
      if (workspace?.systemMembership) {
        await assertSystemThreadArchiveAllowed(
          { schedules: archiveScheduleStore },
          { workspace, agentId, running },
        );
        return;
      }
      await assertThreadArchiveAllowed(
        {
          workspaces: archiveWorkspaceRegistry,
          schedules: archiveScheduleStore,
        },
        workspaceId,
        agentId,
      );
    },
    pluginLifecycle: pluginRuntime,
    pluginAgentTools: pluginRuntime,
    clients: initialAgentManagerState.clients,
    providerDefinitions: initialAgentManagerState.providerDefinitions,
    registry: agentStorage,
    appendSystemPrompt: config.appendSystemPrompt,
    ownerTimeZone: effectiveTimeZoneName(config.timeZone),
    installationType: await detectReleaseInstallationType(),
    onWorkspaceStateMayHaveChanged: ({ cwd }) => {
      workspaceGitService.onWorkspaceStateMayHaveChanged(cwd);
    },
    mcpAuthToken: agentMcpAuthToken,
    resolvePaseoToolPolicy: (provider) =>
      resolvePaseoToolPolicy(provider, daemonConfigStore.get().providers),
    holdProviderStart: (provider) => accountSessionHooks.holdProviderStart(provider),
    logger,
  });
  const syncPluginProviders = () => {
    agentManager.updateProviderRegistry(
      providerSnapshotManager.replacePluginProviders(pluginRuntime.getProviderRegistrations()),
    );
    daemonConfigStore.registerProviderDefaults(providerSnapshotManager.listRegisteredProviderIds());
    // Plugin providers can register after clients loaded their threads; a plugin thread fetched
    // before then still says its provider is unavailable.
    void wsServer?.refreshStoredAgentAvailability();
  };
  const unsubscribePluginProviders =
    pluginRuntime.subscribeProviderRegistrations(syncPluginProviders);

  const unsubscribePluginSessionChanges = pluginRuntime.subscribeSessionOpenChanges(() => {
    agentManager.invalidatePluginSessions();
  });

  const detachAgentStoragePersistence = attachAgentStoragePersistence(
    logger,
    agentManager,
    agentStorage,
  );
  // Loaded before any thread is: a thread rebuilt from its provider's history shows an
  // owner command only where this record says the daemon ran one.
  const ownerCommandLedger = new OwnerCommandLedger(config.paseoHome, undefined, logger);
  await ownerCommandLedger.load();
  agentManager.setOwnerCommandRecords(ownerCommandLedger);
  await agentStorage.initialize();
  const openLeanFactory = await initializeRunnerProvenance(
    config.paseoHome,
    agentStorage,
    agentManager,
    archiveWorkspaceRegistry,
    logger,
  ).then(
    () => createLeanBootstrap,
    (err: unknown) => {
      agentManager.setFactoryHostRunnerLookup(async () => null);
      logger.warn({ err }, "Lean Factory disabled because runner provenance recovery failed");
      return () => null;
    },
  );
  const reserveRecoveryStops = await reconcileQuotaReserveStartup(agentStorage);
  logger.info({ reserveRecoveryStops }, "Quota reserve startup reconciliation completed");
  const staleQuotaPausesReleased = await agentManager.releaseStaleQuotaPauses();
  logger.info(
    { staleQuotaPausesReleased },
    "Released quota pauses on accounts that are not limited",
  );
  // Sign-outs seen before the notification sender exists wait here for it.
  const signedOutAlerts = new SignedOutAlerts();
  // The accounts whose sign-in died. Usage checks feed it, and everything that sends work on
  // its own asks it through the quota gate, so one dead sign-in costs one failed turn.
  const signedOutAccounts = await SignedOutAccounts.open({
    file: path.join(config.paseoHome, "signed-out-accounts.json"),
    logger,
    onSignedOut: (account, agentId) => {
      signedOutAlerts.raise({ provider: account.provider, agentId });
      // The next usage check is taken fresh, so it can see the account without its sign-in
      // and later see it work again.
      providerUsageService.invalidate(account.provider);
    },
    onSignedIn: (provider) => {
      providerUsageService.invalidate(provider);
      void accountQuotaGate.recheckWaitingAgents(provider);
      notifyScheduleQuotaRecovered?.(provider);
    },
  });
  const providerUsageService = new ProviderUsageService({
    logger,
    onReadings: (readings) => {
      signedOutAccounts.observeUsage(readings);
      void agentManager.recoverFromEarlyResets(readings).catch((error: unknown) => {
        logger.warn({ err: error }, "Could not end usage stops after an early reset");
      });
    },
    overlay: (reading) => signedOutAccounts.overlay(reading),
    onChanged: () =>
      wsServer?.broadcast({
        type: "session",
        message: { type: "provider.usage.changed", payload: {} },
      }),
    // A provider out of use gets no built-in reader, so its account is never read.
    getProviderConfigs: () =>
      withProvidersOff(
        daemonConfigStore.get().providers,
        providerSnapshotManager.providersOutOfUse(),
      ),
    historyFile: path.join(config.paseoHome, "provider-usage-history.json"),
    lastGoodFile: path.join(config.paseoHome, "provider-usage-last-good.json"),
  });
  providerUsageService.startHistorySampling();
  agentManager.setProseQuestionExtractor(
    createProseQuestionExtractor({
      agentManager,
      providerSnapshotManager,
      readDaemonConfig: () => daemonConfigStore.get(),
      readUsage: () => providerUsageService.peekCachedUsage(),
      logger,
    }),
  );
  let notifyScheduleQuotaRecovered: ((provider: string) => void) | null = null;
  // The owner's one account order: the Settings order and the shared "Move threads in this
  // order" setting.
  const accountOrderStore = createSharedAccountOrder(() => daemonConfigStore.get());
  // Read before any thread is judged, so a restart right after a reset still counts it.
  const resetCredits = new ResetCreditStore(
    path.join(config.paseoHome, "provider-reset-operations"),
  );
  await resetCredits.load();
  const accountQuotaGate = new AccountQuotaGate({
    knownResetAt: (provider) => resetCredits.knownResetAt(provider),
    readCachedUsage: async (options) => {
      if (options?.forceRefresh) {
        return providerUsageService.listUsage({ forceRefresh: true });
      }
      return (
        providerUsageService.peekCachedUsage() ?? {
          fetchedAt: new Date().toISOString(),
          providers: [],
        }
      );
    },
    readHeldThreads: (provider) => agentManager.readHeldThreadsForProvider(provider),
    resolveProviderType: (provider) => agentManager.resolveProviderType(provider),
    onQueueWake: (agentId) => agentManager.wakeMessageQueue(agentId),
    isSignedOut: (provider) => signedOutAccounts.isSignedOut(provider),
    onProviderRecovered: (provider) => {
      notifyScheduleQuotaRecovered?.(provider);
    },
    mayGoPastPlan: ({ provider, providerType, usage, ownerPicked }) =>
      mayGoPastPlan({
        paidUsage: daemonConfigStore.get().paidUsage,
        providerId: provider,
        providerType,
        gateway: isGatewayAccount(provider, daemonConfigStore.get()),
        reading: usage,
        ownerPicked,
      }),
  });
  agentManager.setAccountQuotaGate(
    accountQuotaGate,
    (provider) =>
      daemonConfigStore.get().providers?.[provider]?.autoResumeAfterUsageLimit !== false,
  );
  agentManager.setSignedOutAccounts(signedOutAccounts);
  agentManager.setUsageLimitObserver((provider, stop, model) => {
    providerUsageService.recordUsageLimitStop(provider, stop);
    providerUsageService.checkAgain(provider);
    accountQuotaGate.recordLiveStop(provider, stop, model);
  });
  const quotaReservePolling = new QuotaReservePolling({
    agentManager,
    usageService: providerUsageService,
    logger,
  });
  agentManager.setQuotaReserveObservationReader((provider) =>
    quotaReservePolling.readForAdmission(provider),
  );
  const restartRecovery = createRestartRecovery({
    storage: agentStorage,
    settings: () => ({
      enabled: daemonConfigStore.get().resumeOnStartup === true,
      prompt: daemonConfigStore.get().resumePrompt ?? "Resume working.",
    }),
    eligible: async (record) =>
      !record.config?.quotaPausedAt &&
      !record.queueGoalHold &&
      !(record.config?.usageLimitHold && !record.config.usageLimitHold.releasedAt) &&
      (!record.workspaceId || !(await workspaceRegistry?.get(record.workspaceId))?.archivedAt),
    dispatch: async (agentId, prompt) => {
      const stream = await agentManager.startRestartRecovery(agentId, prompt);
      if (!stream) {
        logger.info(
          { agentId },
          "Automatic restart recovery held; manual resume remains available",
        );
        return;
      }
      // Admission resolves after native dispatch. Draining the resulting turn must
      // not keep other recovery observations or foreground ownership waiting.
      void (async () => {
        for await (const event of stream) void event;
      })().catch((err) => logger.error({ agentId, err }, "Recovered agent turn failed"));
    },
    report: (agentId, err) => logger.error({ agentId, err }, "Agent restart recovery failed"),
  });
  logger.info({ elapsed: elapsed() }, "Agent storage initialized");
  await bootstrapWorkspaceRegistries({
    serverId,
    paseoHome: config.paseoHome,
    projectsFolder: config.projectsFolder,
    agentStorage,
    projectRegistry,
    workspaceRegistry,
    workspaceGitService,
    logger,
  });
  // Run startup recovery preparation AFTER workspace registries are initialized and orphaned
  // workspace agents have been reconciled so running/open-question orphans are inspected intact.
  await restartRecovery.prepareStartup();
  // Settles with the environment once the System project exists; never, when it is off.
  let resolveSystemSeeded: (environment: SystemEnvironment) => void = () => {};
  const systemSeeded = new Promise<SystemEnvironment>((resolve) => {
    resolveSystemSeeded = resolve;
  });
  // Before reconciliation, so system folders exist when it checks for missing directories.
  await startSystemProjectSeeding({
    enabled: config.systemProjectEnabled,
    paseoHome: config.paseoHome,
    serverId,
    sharedProviderPreferences: config.sharedProviderPreferences,
    installationManaged: isInstallationManaged(process.env),
    onBindingChange: (handler) =>
      daemonConfigStore.onFieldChange("sharedProviderPreferences", handler),
    projectRegistry,
    workspaceRegistry: archiveWorkspaceRegistry,
    logger,
    onSeeded: (environment) => resolveSystemSeeded(environment),
  });
  await workspaceLabelService.initialize();
  logger.info({ elapsed: elapsed() }, "Workspace registries bootstrapped");
  const teardownArchivedWorkspaceRuntime = (workspaceId: string): void => {
    scriptRuntimeStore.removeForWorkspace(workspaceId);
    releaseWorkspaceServicePortPlan(workspaceId);
  };
  await relinkSurvivingWorkspaceServices();

  // Services whose terminals outlived the previous daemon get their script state back before
  // this one listens, so nothing (the app, the preview broker) sees them as stopped. Bounded:
  // past the deadline the daemon starts and those services show as stopped. The record of
  // running services is written only after the old one has been read.
  async function relinkSurvivingWorkspaceServices(): Promise<void> {
    const recordPath = path.join(config.paseoHome, SURVIVING_SERVICES_FILE);
    await relinkWorkspaceScripts({
      recordPath,
      terminals: terminalManager,
      readWorkspaces: () => readSurvivorWorkspaces(archiveWorkspaceRegistry),
      readScript: readSurvivorScript,
      readBranch: (cwd) => getCurrentBranch(cwd),
      restore: (decision) =>
        restoreSurvivingService({
          decision,
          serviceProxy,
          serviceProxyPublicBaseUrl,
          runtimeStore: scriptRuntimeStore,
          logger,
          onLifecycleChanged: () => void emitScriptStatus(decision.launch.workspaceId),
        }),
      stopTerminal: (terminalId) => terminalManager.killTerminalAndWait(terminalId),
      deadlineMs: SURVIVING_SERVICES_RELINK_DEADLINE_MS,
      logger,
    }).catch((error: unknown) => {
      logger.warn({ err: error }, "Workspace service re-link failed; continuing startup");
    });
    const writeRecord = createSurvivingServicesWriter({ recordPath, logger });
    scriptRuntimeStore.persistRunningServices((running) => {
      const services: SurvivingService[] = [];
      for (const entry of running) {
        const worker = terminalManager.workerIdentityOf(entry.terminalId);
        if (!worker) continue;
        services.push({ terminalId: entry.terminalId, launchNonce: entry.launchNonce, worker });
      }
      writeRecord(services);
    });
  }
  const workspaceReconciliation = new WorkspaceReconciliationService({
    serverId,
    projectRegistry,
    workspaceRegistry,
    logger,
    workspaceGitService,
    workspaceLock,
    onProjectUpdate: (update) => wsServer?.publishProjectUpdate(update),
    beforeWorkspaceArchived: async (workspaceId) => {
      await assertArchiveAllowed(workspaceId);
      await archiveWorkspaceContents(
        {
          agentManager,
          agentStorage,
          killTerminalsForWorkspace: (id) =>
            killTerminalsForWorkspace({ terminalManager, sessionLogger: logger }, id),
          sessionLogger: logger,
        },
        workspaceId,
      );
    },
    onWorkspaceArchived: async (workspaceId) => {
      teardownArchivedWorkspaceRuntime(workspaceId);
      await cleanupArchivedWorkspacePreviews(
        {
          agentManager,
          sessionLogger: logger,
        },
        [workspaceId],
        `reconcile-${workspaceId}`,
      );
    },
    onWorkspacesChanged: async (workspaceIds) => {
      await fanOutReconciledWorkspaceUpdates({
        sessions: wsServer?.listSessions() ?? [],
        workspaceIds,
        logger,
      });
    },
  });
  await workspaceReconciliation.start();
  void workspaceReconciliation.reconcileNow().catch((error) => {
    logger.warn({ err: error }, "Initial workspace reconciliation failed");
  });
  const checkoutDiffManager = new CheckoutDiffManager({
    logger,
    paseoHome: config.paseoHome,
    workspaceGitService,
    workspaceRuntimeStore,
  });
  const archiveWorkspaceRecordExternal = async (
    workspaceId: string,
    context?: WorkspaceArchiveContext,
  ) => {
    const existingWorkspace = await archivePersistedWorkspaceRecord({
      workspaceId,
      workspaceRegistry,
      context,
    });
    if (!existingWorkspace || existingWorkspace.archivedAt) return;
    teardownArchivedWorkspaceRuntime(workspaceId);
  };
  // external path→workspace adapter, not ownership: archive-by-path requests that
  // arrive with a worktree path and no workspaceId (old clients / CLI).
  const findWorkspaceIdForCwdExternal = async (cwd: string): Promise<string | null> => {
    return resolveWorkspaceIdForPath(cwd, await workspaceRegistry.list());
  };
  const ensureWorkspaceForCreateExternal = async (
    cwd: string,
    firstAgentContext?: FirstAgentContext,
    context?: { callerWorkspaceId?: string; background?: boolean },
  ): Promise<string> => {
    const workspace = await workspaceProvisioning.createWorkspaceForDirectory(
      cwd,
      resolveFirstAgentPromptTitle(firstAgentContext),
      undefined,
      context,
    );
    if (firstAgentContext) {
      workspaceAutoName.scheduleForDirectory({
        workspaceId: workspace.workspaceId,
        cwd: workspace.cwd,
        firstAgentContext,
      });
    }
    return workspace.workspaceId;
  };
  const listActiveWorkspacesExternal = async (): Promise<ActiveWorkspaceRef[]> => {
    const workspaces = await workspaceRegistry.list();
    return workspaces
      .filter((workspace) => !workspace.archivedAt)
      .map((workspace) => ({
        workspaceId: workspace.workspaceId,
        cwd: workspace.cwd,
        kind: workspace.kind,
        worktreeRoot: workspace.worktreeRoot,
        isPaseoOwnedWorktree: workspace.isPaseoOwnedWorktree,
        mainRepoRoot: workspace.mainRepoRoot,
        protected: workspace.protected,
        factoryMembership: workspace.factoryMembership,
      }));
  };
  const listRetainedFactoryWorkspacesExternal = async (): Promise<ActiveWorkspaceRef[]> =>
    (await workspaceRegistry.list()).filter((workspace) => workspace.factoryMembership);
  const markWorkspaceArchivingExternal = (workspaceIds: Iterable<string>, archivingAt: string) => {
    const workspaceIdList = Array.from(workspaceIds);
    for (const session of wsServer?.listSessions() ?? []) {
      session.markWorkspaceArchivingForExternalMutation(workspaceIdList, archivingAt);
    }
  };
  const clearWorkspaceArchivingExternal = (workspaceIds: Iterable<string>) => {
    const workspaceIdList = Array.from(workspaceIds);
    for (const session of wsServer?.listSessions() ?? []) {
      session.clearWorkspaceArchivingForExternalMutation(workspaceIdList);
    }
  };
  const emitWorkspaceUpdatesExternal = async (workspaceIds: Iterable<string>) => {
    const workspaceIdList = Array.from(workspaceIds);
    await Promise.all(
      (wsServer?.listSessions() ?? []).map((session) =>
        session.emitWorkspaceUpdatesForExternalWorkspaceIds(workspaceIdList),
      ),
    );
  };
  const ensureWorkspaceForCreateAndBroadcastExternal = async (
    cwd: string,
    firstAgentContext?: FirstAgentContext,
    context?: { callerWorkspaceId?: string; background?: boolean },
  ): Promise<string> => {
    const workspaceId = await ensureWorkspaceForCreateExternal(cwd, firstAgentContext, context);
    await emitWorkspaceUpdatesExternal([workspaceId]);
    return workspaceId;
  };
  const emitWorkspaceUpdateForCwdExternal = async (cwd: string) => {
    const workspaceIds = workspaceIdsOnCheckout(await workspaceRegistry.list(), cwd);
    await emitWorkspaceUpdatesExternal(workspaceIds);
  };
  const emitExternalSessionMessage = (message: SessionOutboundMessage) => {
    wsServer?.broadcast(wrapSessionMessage(message));
  };
  const workspaceAutoName = new WorkspaceAutoName({
    agentManager,
    workspaceRegistry,
    workspaceGitService,
    providerSnapshotManager,
    readDaemonConfig: () => ({
      metadataGeneration: daemonConfigStore.get().metadataGeneration,
    }),
    gitMutation: createGitMutationService({
      workspaceGitService,
      logger,
    }),
    emitWorkspaceUpdateForCwd: emitWorkspaceUpdateForCwdExternal,
    emitWorkspaceUpdateForWorkspaceId: async (workspaceId) => {
      await emitWorkspaceUpdatesExternal([workspaceId]);
    },
    renameWorkspaceFolder: async (workspace, name) => {
      await wsServer?.renameWorkspaceFolder(workspace, name);
    },
    logger,
  });

  // Both worktree rules follow the Host's `daemon.threadFolders` line, as the capability does.
  const threadFoldersEnabled = () => config.threadFolders !== false;
  setupAutoArchiveOnMerge({
    paseoHome: config.paseoHome,
    paseoWorktreesBaseRoot: config.worktreesRoot,
    daemonConfigStore,
    workspaceGitService,
    github,
    agentManager,
    agentStorage,
    terminalManager,
    logger,
    findWorkspaceIdForCwd: findWorkspaceIdForCwdExternal,
    listActiveWorkspaces: listActiveWorkspacesExternal,
    listRetainedFactoryWorkspaces: listRetainedFactoryWorkspacesExternal,
    getAutoArchivedChangeRequestUrl: async (workspaceId) =>
      (await workspaceRegistry.get(workspaceId))?.autoArchivedChangeRequestUrl ?? null,
    archiveWorkspaceRecord: archiveWorkspaceRecordExternal,
    markWorkspaceArchiving: markWorkspaceArchivingExternal,
    clearWorkspaceArchiving: clearWorkspaceArchivingExternal,
    emitWorkspaceUpdatesForWorkspaceIds: emitWorkspaceUpdatesExternal,
    workspaceLock,
    threadFoldersEnabled,
  });
  const mergedWorktrees = openMergedWorktrees({
    idleDays: config.mergedWorktreeIdleDays,
    paseoHome: config.paseoHome,
    hostId: serverId,
    projects: projectRegistry,
    workspaces: archiveWorkspaceRegistry,
    workspaceLock,
    agentStorage,
    agentManager,
    terminals: terminalManager,
    onRemoved: (removedPath) => {
      workspaceGitService.invalidateWorktrees();
      github.invalidate({ cwd: removedPath });
    },
    logger: logger.child({ module: "merged-worktrees" }),
  });
  registerThreadArchivedListener(agentStorage, (record) => {
    if (!record.workspaceId) return;
    void releaseWorktreeIfUnused({
      workspaceId: record.workspaceId,
      options: {
        paseoHome: config.paseoHome,
        paseoWorktreesBaseRoot: config.worktreesRoot,
        daemonConfigStore,
        workspaceGitService,
        github,
        agentManager,
        agentStorage,
        terminalManager,
        findWorkspaceIdForCwd: findWorkspaceIdForCwdExternal,
        listActiveWorkspaces: listActiveWorkspacesExternal,
        listRetainedFactoryWorkspaces: listRetainedFactoryWorkspacesExternal,
        getAutoArchivedChangeRequestUrl: async (workspaceId) =>
          (await workspaceRegistry.get(workspaceId))?.autoArchivedChangeRequestUrl ?? null,
        archiveWorkspaceRecord: archiveWorkspaceRecordExternal,
        markWorkspaceArchiving: markWorkspaceArchivingExternal,
        clearWorkspaceArchiving: clearWorkspaceArchivingExternal,
        emitWorkspaceUpdatesForWorkspaceIds: emitWorkspaceUpdatesExternal,
        workspaceLock,
        threadFoldersEnabled,
        assertWorkspaceAutomationAllowed: (guardedWorkspaceId) =>
          assertWorkspaceAutomationAllowedForWorkspace(workspaceRegistry, guardedWorkspaceId),
        stopWorkspaceSetup: (workspaceIdToStop) => workspaceSetupRuntime.stop(workspaceIdToStop),
      },
      log: logger.child({ module: "thread-worktree-release" }),
    });
  });

  const createPaseoWorktreeForTools = async (
    input: Parameters<typeof createPaseoWorktreeWorkflow>[1],
    serviceOptions?: Parameters<typeof createPaseoWorktreeWorkflow>[2],
  ) => {
    return createPaseoWorktreeWorkflow(
      {
        paseoHome: config.paseoHome,
        worktreesRoot: config.worktreesRoot,
        createPaseoWorktree: async (workflowInput, workflowOptions) => {
          return createRegisteredPaseoWorktree(workflowInput, {
            lifecycle: pluginRuntime,
            github,
            ...(workflowOptions?.resolveDefaultBranch
              ? {
                  resolveDefaultBranch: workflowOptions.resolveDefaultBranch,
                }
              : {}),
            workspaceGitService,
            workspaceProvisioning,
          });
        },
        warmWorkspaceGitData: async (workspace) => {
          await Promise.all(
            wsServer
              ?.listSessions()
              .map((session) => session.warmWorkspaceGitDataForWorkspace(workspace)) ?? [],
          );
        },
        autoNameWorkspaceBranchForFirstAgent: (autoNameInput) =>
          workspaceAutoName.scheduleForWorktree(autoNameInput),
        emitWorkspaceUpdateForWorkspaceId: async (workspaceId) => {
          await emitWorkspaceUpdatesExternal([workspaceId]);
        },
        cacheWorkspaceSetupSnapshot: () => {},
        startWorkspaceSetup: (workspaceId, operation) =>
          workspaceSetupRuntime.start(workspaceId, operation),
        assertWorkspaceAutomationAllowed: (guardedWorkspaceId) =>
          assertWorkspaceAutomationAllowedForWorkspace(workspaceRegistry, guardedWorkspaceId),
        emit: emitExternalSessionMessage,
        sessionLogger: logger,
        terminalManager,
        serviceProxy,
        scriptRuntimeStore,
        getDaemonTcpPort: () => (boundListenTarget?.type === "tcp" ? boundListenTarget.port : null),
        getDaemonTcpHost: () => (boundListenTarget?.type === "tcp" ? boundListenTarget.host : null),
        serviceProxyPublicBaseUrl,
        onScriptsChanged: null,
      },
      input,
      serviceOptions,
    );
  };

  const createAgentCommandDependencies: CreateAgentCommandDependencies = {
    pickTeamWorkerAccount: async ({ worker, launchModel, requestedProvider, avoidProvider }) => {
      const settings = daemonConfigStore.get();
      const [ready, usage, limits] = await Promise.all([
        providerSnapshotManager.listProviders({ wait: false }),
        providerUsageService
          .listUsage({ forceRefresh: false })
          .catch(() => ({ fetchedAt: "", providers: [] })),
        agentManager.usageLimitsByProvider(),
      ]);
      return pickWorkerAccount({
        settings,
        ready: requestedProvider
          ? ready.filter((entry) => entry.provider === requestedProvider)
          : ready,
        usage,
        providerType: resolveProviderType(worker.provider, settings.providers ?? {}),
        defaultProvider: worker.provider,
        launchModel,
        avoidProvider,
        usageLimitedUntilByProvider: Object.fromEntries(limits),
        priority: "normal",
        nowMs: Date.now(),
      });
    },
    getAgentProfiles: () => daemonConfigStore.get().agentProfiles ?? [],
    getSharedProviderConfig: () => daemonConfigStore.get(),
    validateSharedConfiguration: (selection) =>
      providerSnapshotManager.validateAgentConfiguration(selection),
    // The registry belongs to the websocket server, created further down: read it on use. A
    // confirmed lead launch on a profile with Nodes pins them through this.
    executionNodes: {
      listNodes: async () => {
        if (!wsServer) throw new Error("Execution node registry is unavailable on this daemon.");
        return wsServer.executionNodes.listNodes();
      },
    },
    agentManager,
    agentStorage,
    logger,
    paseoHome: config.paseoHome,
    worktreesRoot: config.worktreesRoot,
    terminalManager,
    providerSnapshotManager,
    createPaseoWorktree: createPaseoWorktreeForTools,
    ensureWorkspaceForCreate: ensureWorkspaceForCreateAndBroadcastExternal,
    getWorkspace: (workspaceId) => workspaceRegistry.get(workspaceId),
  };
  const accountOrderTurns: AccountOrderTurnOptions = {
    store: accountOrderStore,
    getSettings: () => daemonConfigStore.get(),
    readUsage: () => providerUsageService.peekCachedUsage(),
    readProviders: (cwd: string) => providerSnapshotManager.listProviders({ cwd, wait: false }),
    switchDependencies: { ...createAgentCommandDependencies, providerSnapshotManager },
    knownResetAt: (provider) => resetCredits.knownResetAt(provider),
  };
  // New threads on a saved profile (session create requests, agents' helpers and scheduled runs)
  // start where the profile's model order and the owner's account order say; the facts are read
  // separately from the mover's own rows. Having the reader routes nothing by itself: Factory and
  // other daemon callers keep their account (create.ts followsProfileOrder).
  createAgentCommandDependencies.readProfileRouteFacts = async ({
    choices,
    cwd,
    explicitAccount,
    excludedAccounts,
    routableAccounts,
  }) => ({
    ...(await readProfileRouteFacts({
      options: accountOrderTurns,
      choices,
      cwd,
      explicitAccount,
      excludedAccounts,
      routableAccounts,
      // A fresh read when the cache is empty or stale; concurrent launches share the service's
      // in-flight request. The facts reader bounds it and the catalog wait by one deadline.
      readFreshUsage: () => providerUsageService.listUsage(),
      // Waits for the catalogs of only the accounts this profile can use; the mover's own
      // readProviders (accountOrderTurns) stays a no-wait read.
      readCatalog: ({ cwd: catalogCwd, providers }) =>
        providerSnapshotManager.listProviders({ cwd: catalogCwd, providers, wait: true }),
    })),
    timeZone: effectiveTimeZoneName(daemonConfigStore.get().timeZone) ?? undefined,
  });
  // Threads at the end of the order wait and say until when; nothing asks the owner.
  const endOfOrderWaits = new EndOfOrderWaits({
    journal: (agentId, text) => agentManager.appendDaemonJournal(agentId, text),
    async currentProvider(agentId) {
      return (
        agentManager.getAgent(agentId)?.provider ??
        (await agentStorage.get(agentId))?.provider ??
        null
      );
    },
    async listOpenQuestions() {
      return (await agentStorage.list()).flatMap((record) =>
        record.archivedAt
          ? []
          : (record.questions ?? [])
              .filter((question) => question.status === "open")
              .map((question) => ({ agentId: record.id, question })),
      );
    },
    withdraw: (agentId, id) =>
      agentManager.askDaemonQuestion(agentId, { operation: "withdraw", id }),
    timeZone: () => effectiveTimeZoneName(daemonConfigStore.get().timeZone),
    logger,
  });
  accountOrderTurns.endOfOrder = endOfOrderWaits;
  endOfOrderWaits
    .withdrawOlderQuestions()
    .catch((error: unknown) =>
      logger.warn(
        { errorName: error instanceof Error ? error.name : "unknown" },
        "Could not withdraw earlier account-order questions",
      ),
    );
  agentManager.setAccountOrderTurnPreparer(createAccountOrderTurnPreparer(accountOrderTurns), {
    hasCandidate: (record, deferWait) =>
      hasAccountOrderCandidate(accountOrderTurns, record, deferWait),
    admits: (record) => accountOrderTurnAdmits(accountOrderTurns, record),
    load: async (agentId) => {
      await ensureAgentLoaded(agentId, { agentManager, agentStorage, logger });
    },
  });
  // A new thread its account refused for quota before any work follows its profile's route again.
  agentManager.setRefusedLaunchRecovery(
    createRefusedLaunchRecovery(
      accountOrderTurns,
      createAgentCommandDependencies.readProfileRouteFacts,
    ),
  );
  // A queue held on its own account also wakes when the order has a move for its thread.
  accountQuotaGate.setAccountOrderMoveCheck((agentId) => agentManager.hasAccountOrderMove(agentId));
  agentManager.setAccountOrderReservationCheck(
    (agent, starter) => accountOrderReservationHold(accountOrderTurns, liveView(agent), starter),
    (record) => accountOrderReservationHold(accountOrderTurns, storedView(record)),
  );
  accountQuotaGate.setAccountOrderAdmissionCheck((agentId) =>
    agentManager.accountOrderAdmits(agentId),
  );
  const createAgent = (input: Parameters<typeof createAgentCommand>[1]) =>
    createAgentCommand(createAgentCommandDependencies, input);
  // Owner-confirmed lead launches (#360) start through the same create path, which re-checks
  // the claimed record and the binding before registering the thread.
  agentManager.setLeadLauncher((confirmed, record) =>
    startConfirmedLeadLaunch(createAgentCommandDependencies, confirmed, record),
  );
  agentManager.setSkillRefresher(
    // Track built-in release skill changes automatically; shared/personal skill changes stay
    // steady on existing threads until explicitly applied.
    createSkillRefresher(createAgentCommandDependencies, () =>
      orchestrationSkills.releaseChangeGeneration(),
    ),
  );
  agentManager.startLeadLaunchExpiry();
  agentManager.startQuietTurnSweep();
  // The preset fence policy is read once and fixed for this process (#360); see fence-policy.ts.
  await loadStartupPresetFencePolicy(config.paseoHome, logger);
  const archiveWorkspaceByIdExternal = (workspaceId: string, requestId: string) =>
    archiveByScope(
      {
        paseoHome: config.paseoHome,
        paseoWorktreesBaseRoot: config.worktreesRoot,
        github,
        workspaceGitService,
        agentManager,
        agentStorage,
        findWorkspaceIdForCwd: findWorkspaceIdForCwdExternal,
        listActiveWorkspaces: listActiveWorkspacesExternal,
        listRetainedFactoryWorkspaces: listRetainedFactoryWorkspacesExternal,
        getWorkspace: (workspaceIdToGet) => workspaceRegistry.get(workspaceIdToGet),
        archiveWorkspaceRecord: archiveWorkspaceRecordExternal,
        emitWorkspaceUpdatesForWorkspaceIds: emitWorkspaceUpdatesExternal,
        markWorkspaceArchiving: markWorkspaceArchivingExternal,
        clearWorkspaceArchiving: clearWorkspaceArchivingExternal,
        killTerminalsForWorkspace: (workspaceIdToKill) =>
          killTerminalsForWorkspace({ terminalManager, sessionLogger: logger }, workspaceIdToKill),
        stopWorkspaceSetup: (workspaceIdToStop) => workspaceSetupRuntime.stop(workspaceIdToStop),
        assertWorkspaceAutomationAllowed: (guardedWorkspaceId) =>
          assertWorkspaceAutomationAllowedForWorkspace(workspaceRegistry, guardedWorkspaceId),
        workspaceLock,
        sessionLogger: logger,
      },
      { scope: { kind: "workspace", workspaceId }, requestId },
    );
  const hubAgentLifecycle = new CreateAgentLifecycleDispatch({
    paseoHome: config.paseoHome,
    worktreesRoot: config.worktreesRoot,
    agentManager,
    agentStorage,
    github,
    workspaceGitService,
    createPaseoWorktreeWorkflow: createPaseoWorktreeForTools,
    archiveAgentForClose: (agentId) =>
      archiveAgentCommand({ agentManager, agentStorage, logger }, agentId),
    findWorkspaceIdForCwd: findWorkspaceIdForCwdExternal,
    listActiveWorkspaces: listActiveWorkspacesExternal,
    listRetainedFactoryWorkspaces: listRetainedFactoryWorkspacesExternal,
    archiveWorkspaceRecord: archiveWorkspaceRecordExternal,
    emit: emitExternalSessionMessage,
    emitAgentRemove: async () => undefined,
    emitWorkspaceUpdatesForWorkspaceIds: emitWorkspaceUpdatesExternal,
    markWorkspaceArchiving: markWorkspaceArchivingExternal,
    clearWorkspaceArchiving: clearWorkspaceArchivingExternal,
    killTerminalsForWorkspace: (workspaceId) =>
      killTerminalsForWorkspace({ terminalManager, sessionLogger: logger }, workspaceId),
    workspaceLock,
    logger,
  });
  const hubRelationships = new HubRelationshipController({
    paseoHome: config.paseoHome,
    hostname: getHostName(),
    serverId,
    daemonPublicKey: daemonKeyPair.publicKeyB64,
    logger,
    remote: dependencies.hubRelationshipRemote ?? new DirectHubRelationshipRemote(),
    clock: dependencies.hubRelationshipClock,
    retryPolicy: dependencies.hubRelationshipRetryPolicy,
    createDaemonId: dependencies.createHubDaemonId,
    attachSocket: async (socket, options) => {
      if (!wsServer) throw new Error("WebSocket server is not running");
      await wsServer.attachExternalSocket(
        socket,
        { transport: "hub", hubDaemonId: options.daemonId },
        {
          principalId: options.principalId,
          permissions: options.permissions,
          hubExecutionAgents: options.agents,
        },
        options.sessionProtocol === "legacy"
          ? {
              type: "hello",
              clientId: `hub:${options.daemonId}`,
              clientType: "hub",
              protocolVersion: 1,
            }
          : undefined,
      );
    },
    updateAttachedPermissions: (principalId, permissions) => {
      if (!wsServer) throw new Error("WebSocket server is not running");
      wsServer.updatePrincipalPermissions(principalId, permissions);
    },
    createExecutionAgents: (daemonId) =>
      new DaemonExecutions({
        daemonId,
        agentManager,
        agentStorage,
        createAgent,
        interruptAgent: (agentId) => cancelAgentRunCommand({ agentManager, logger }, agentId),
        archiveWorkspace: archiveWorkspaceByIdExternal,
        cleanupFailedCreate: (input) =>
          hubAgentLifecycle.cleanupCreatedWorktreeAfterFailedAgentCreate(input),
      }),
  });

  const createScheduleLocalWorkspaceExternal = async (input: {
    cwd: string;
    firstAgentContext: FirstAgentContext;
  }) => {
    const workspace = await workspaceProvisioning.createWorkspaceForDirectory(
      input.cwd,
      resolveFirstAgentPromptTitle(input.firstAgentContext),
    );
    workspaceAutoName.scheduleForDirectory({
      workspaceId: workspace.workspaceId,
      cwd: workspace.cwd,
      firstAgentContext: input.firstAgentContext,
    });
    await emitWorkspaceUpdatesExternal([workspace.workspaceId]);
    return workspace;
  };
  const createSchedulePaseoWorktreeExternal = async (input: {
    cwd: string;
    firstAgentContext: FirstAgentContext;
  }) => {
    const result = await createPaseoWorktreeForTools({
      cwd: input.cwd,
      firstAgentContext: input.firstAgentContext,
    });
    await emitWorkspaceUpdatesExternal([result.workspace.workspaceId]);
    return result;
  };
  const archiveScheduleWorkspaceExternal = async (workspaceId: string) => {
    await archiveByScope(
      {
        paseoHome: config.paseoHome,
        paseoWorktreesBaseRoot: config.worktreesRoot,
        github,
        workspaceGitService,
        agentManager,
        agentStorage,
        findWorkspaceIdForCwd: findWorkspaceIdForCwdExternal,
        listActiveWorkspaces: listActiveWorkspacesExternal,
        listRetainedFactoryWorkspaces: listRetainedFactoryWorkspacesExternal,
        getWorkspace: (workspaceIdToGet) => workspaceRegistry.get(workspaceIdToGet),
        archiveWorkspaceRecord: archiveWorkspaceRecordExternal,
        emitWorkspaceUpdatesForWorkspaceIds: emitWorkspaceUpdatesExternal,
        markWorkspaceArchiving: markWorkspaceArchivingExternal,
        clearWorkspaceArchiving: clearWorkspaceArchivingExternal,
        killTerminalsForWorkspace: (workspaceIdToKill) =>
          killTerminalsForWorkspace(
            {
              terminalManager,
              sessionLogger: logger,
            },
            workspaceIdToKill,
          ),
        stopWorkspaceSetup: (workspaceIdToStop) => workspaceSetupRuntime.stop(workspaceIdToStop),
        assertWorkspaceAutomationAllowed: (guardedWorkspaceId) =>
          assertWorkspaceAutomationAllowedForWorkspace(workspaceRegistry, guardedWorkspaceId),
        workspaceLock,
        sessionLogger: logger,
      },
      {
        scope: { kind: "workspace", workspaceId },
        requestId: "schedule-run-finish",
      },
    );
  };
  const governorObservations = new ProviderQuotaObservationService({
    getClient: (provider) => agentManager.getQuotaObservationClient(provider),
  });
  // Adoption retains the old ledger without relocating the daemon's identity or agent state.
  const governorDirectory = resolveGovernorDirectory(
    dependencies.createGovernedScheduleRuntime,
    config.paseoHome,
  );
  const governorStore = new QuotaGovernorStore(governorDirectory);
  const governedRuntime = await dependencies.createGovernedScheduleRuntime?.({
    hostId: serverId,
    paseoHome: config.paseoHome,
    store: governorStore,
    governorDirectory,
    readObservation: (provider) => governorObservations.read(provider),
    captureClient: (provider) =>
      agentManager.captureGovernedExecutionClient(
        provider,
        createGovernedPlacementValidator({
          hostId: serverId,
          projects: projectRegistry,
          workspaces: workspaceRegistry,
        }),
      ),
  });
  const quotaPreflight = new QuotaSchedulePreflight({
    readObservation: (provider) =>
      governedRuntime
        ? governedRuntime.readObservation(provider)
        : governorObservations.read(provider),
    execution: governedRuntime,
  });
  const scheduleService = new ScheduleService({
    canStartWork: () => !agentManager.isRestartDraining(),
    quotaRunner: quotaPreflight,
    checkAccountQuota: ({ provider, model }) => agentManager.isAccountQuotaAllowed(provider, model),
    isAgentQueueWaiting: (agentId) => agentManager.hasPendingQueuedMessages(agentId),
    paseoHome: config.paseoHome,
    logger,
    agentManager,
    agentStorage,
    createAgent,
    createDirectoryWorkspace: createScheduleLocalWorkspaceExternal,
    createPaseoWorktreeWorkspace: createSchedulePaseoWorktreeExternal,
    archiveWorkspace: archiveScheduleWorkspaceExternal,
  });
  notifyScheduleQuotaRecovered = (provider) => scheduleService.notifyQuotaRecovered(provider);
  let checklistMonitoring = false;
  const checklistReady = () => checklistMonitoring && !agentManager.isRestartDraining();
  const captureFactoryAuthority = async () => {
    if (!projectFactoryService) throw new Error("Factory pause authority is unavailable");
    return projectFactoryService.captureWakeAuthority();
  };
  const checklistWakes = new ChecklistWakeService({
    agentManager,
    agentStorage,
    logger,
    serverId,
    ready: () => agentManager.supportsChecklistWakeConditions(),
    github: {
      async subscribe(input) {
        const forge = await workspaceGitService.resolveForge(input.cwd);
        if (forge?.forge !== "github" || !supportsGitHubChecklistWake(forge.service)) {
          throw new Error("GitHub wake observation is unavailable for this workspace");
        }
        const subscription = await forge.service.subscribeChecklistWake(input);
        return {
          ...subscription,
          async isCurrentSource() {
            const current = await workspaceGitService.resolveForge(input.cwd);
            return current?.forge === "github" && current.service === forge.service;
          },
        };
      },
    },
    captureFactoryAuthority,
  });
  agentManager.setChecklistWakeConditionsReadiness(checklistReady);
  const monitorAvailable = checklistWakes.isMonitoring.bind(checklistWakes);
  agentManager.setChecklistWakeMonitorAvailability(monitorAvailable);
  const questionDefaultTimes = new QuestionDefaultTimes({
    agentManager,
    agentStorage,
    logger,
    serverId,
    captureFactoryAuthority,
  });
  const blockedTaskReviews = new BlockedTaskReviewService({
    monitorAvailable,
    agentManager,
    agentStorage,
    logger,
    // Read on every scan so the host setting applies without a restart.
    enabled: () => daemonConfigStore.get().blockedWorkReview === true,
    pausedFactoryProjects: async () => {
      const list = await projectFactoryService?.list();
      return new Set(
        (list?.projects ?? [])
          .filter((project) => project.paused || project.drain)
          .map((project) => project.projectId),
      );
    },
    // Only a run that will really happen within a day counts as a wake: a schedule held for
    // quota may never fire, and a weekly one would hide a stalled thread for a week.
    scheduledWakes: async () => {
      const horizon = Date.now() + 24 * 60 * 60_000;
      return new Set(
        (await scheduleService.list()).flatMap((schedule) =>
          schedule.status === "active" &&
          schedule.quotaState?.state !== "held" &&
          schedule.nextRunAt &&
          Date.parse(schedule.nextRunAt) <= horizon &&
          schedule.target.type === "agent"
            ? [schedule.target.agentId]
            : [],
        ),
      );
    },
  });
  const usageLimitResumes = new UsageLimitResumeService({
    agentManager,
    agentStorage,
    logger,
    autoResumeEnabled: (provider) =>
      daemonConfigStore.get().providers?.[provider]?.autoResumeAfterUsageLimit !== false,
    readUsage: async (provider, model, reportedFamily) => {
      const usage = await providerUsageService.listUsage({ forceRefresh: true });
      const entry = usage.providers.find((candidate) => candidate.providerId === provider);
      const providerType = agentManager.resolveProviderType(provider);
      if (!entry) return readingFromProviderUsage(undefined, Date.now());
      // A teammate can inherit the stop from another model family on the same account.
      const scoped = usageForRetry(entry, providerType, model, reportedFamily);
      return readingFromProviderUsage(scoped, Date.now());
    },
    onProviderRecovered: (provider, model) => {
      if (recordsRecoveryCompletion(agentManager.resolveProviderType(provider))) {
        accountQuotaGate.clearLiveStop(provider, model, { recordCompletion: true });
      }
      providerUsageService.checkAgain(provider);
      void accountQuotaGate.recheckWaitingAgents(provider);
      notifyScheduleQuotaRecovered?.(provider);
    },
    recheckWaitingQueues: () => accountQuotaGate.recheckWaitingAgents(),
    knownResetAt: (provider) => resetCredits.knownResetAt(provider),
  });
  quotaReservePolling.start();
  // Hosted sessions still running a turn are attached and registered for adoption before any
  // service can load their agents (the scheduler included), so nobody starts a second provider.
  const hostedPlan = await planHostedStartup({
    routing: sessionHostRouting,
    agents: agentStorage,
    logger,
    isPrivateAcceptance: (agentId) => agentManager.isPrivateFactoryAcceptance(agentId),
    retainHostedDelivery: createHostedDeliveryRetention(
      config.paseoHome,
      serverId,
      workspaceRegistry,
      agentStorage,
      factoryHome,
    ),
    retainFactoryOrphan: createFactoryOrphanRetention(
      config.paseoHome,
      workspaceRegistry,
      factoryHome,
    ),
  }).catch((error: unknown) => {
    logger.warn(
      { err: error, adoptions: sessionHostRouting.adoptions.size },
      "Hosted session startup planning failed; registered sessions load on demand",
    );
    return null;
  });
  // A hosted session that ends with its host continues the way a restart would when it had a turn
  // or background work in progress; an idle one is released and reopens on demand.
  sessionHostRouting.onSessionLost = (agentId, loss, reason) => {
    void agentManager.continueAfterHostedSessionLoss(agentId, loss, reason);
  };
  const hostedIdleRelease = startIdleReleaseForUpgrade(
    config.paseoHome,
    agentManager,
    sessionHostConnector,
    logger,
  );
  const idleSessionRelease = startIdleSessionRelease({
    manager: agentManager,
    logger: logger.child({ module: "idle-session-release" }),
  });
  await scheduleService.start();

  agentManager.setAgentArchivedCallback(async (agentId) => {
    await wsServer?.ownerCommands.stopThread(agentId, "archive");
    try {
      await scheduleService.completeForAgent(agentId);
    } catch (error) {
      logger.warn({ err: error, agentId }, "Failed to complete schedules for archived agent");
    }
  });
  logger.info({ elapsed: elapsed() }, "Schedule service initialized");
  const factoryHosts = () => {
    if (!wsServer) throw new Error("Daemon is not accepting host operations");
    return wsServer.toolHosts();
  };
  const factoryAccounts = daemonFactoryAccounts({
    providers: providerSnapshotManager,
    readUsage: (options) => providerUsageService.listUsage(options),
    getSettings: () => daemonConfigStore.get(),
    hosts: factoryHosts,
    serverId,
    readInstallationSettings: () => daemonConfigStore.readInstallationSettingsAuthority(),
  });
  async function enqueueFactoryMessage(agentId: string, message: string, messageId: string) {
    const stored = await agentStorage.get(agentId);
    if (!stored || stored.archivedAt) return false;
    const agent = await ensureUnarchivedAgentLoaded(agentId, {
      agentManager,
      agentStorage,
      logger,
    });
    const rows = await agentManager.getTimelineRows(agent.id);
    if (
      rows.some(({ item }) => item.type === "user_message" && item.clientMessageId === messageId)
    ) {
      return true;
    }
    if (agentManager.hasInFlightRun(agent.id) || agent.pendingPermissions.size > 0) return false;
    const hold = agent.config.usageLimitHold;
    if (hold && !hold.releasedAt) return false;
    try {
      await startAgentRun(agentManager, agent.id, formatSystemNotificationPrompt(message), logger, {
        runOptions: { origin: "agent", clientMessageId: messageId },
      });
    } catch (error) {
      // Held by the account order or a dead sign-in: not delivered yet, so the sender tries
      // again later.
      if (isAccountHoldError(error)) return false;
      throw error;
    }
    return true;
  }
  async function openFactoryPublishers() {
    const standaloneBuilderPublication = await loadStandaloneBuilderPublication({
      paseoHome: config.paseoHome,
      standalone:
        !process.env.VORTEO_INSTALLATION_CLIENT_CONFIG &&
        !daemonConfigStore.get().sharedProviderPreferences?.installation,
    }).catch((err: unknown) => {
      logger.warn({ err }, "Standalone Factory Builder publication is unavailable");
      return null;
    });
    const managedBuilderPublication = createManagedHostBuilderPublication({
      paseoHome: config.paseoHome,
      identity: factoryHome ? { environment: factoryHome.environment, serverId } : null,
    });
    return {
      standaloneBuilderPublication,
      managedBuilderPublication,
      builderPublication: standaloneBuilderPublication?.forProject,
    };
  }
  const { standaloneBuilderPublication, managedBuilderPublication, builderPublication } =
    await openFactoryPublishers();

  let factoryShutdown: Promise<void> | undefined;
  function stopFactory(step?: (label: string) => void): Promise<void> {
    const settle = (label: string, close: () => Promise<void> | undefined) =>
      withTimeout({
        promise: Promise.resolve().then(close),
        timeoutMs: AGENT_CLOSE_TIMEOUT_MS,
        label,
      }).catch((err: unknown) => {
        logger.warn({ err, label }, "Factory shutdown stage did not finish");
      });
    return (factoryShutdown ??= (async () => {
      step?.("Lean Factory");
      await settle("Lean Factory owner bridge close", async () => {
        await startingLeanOwnerBridge;
        const bridge = leanOwnerBridge;
        leanOwnerBridge = null;
        await bridge?.close();
      });
      await settle("Lean Factory shutdown", () => leanFactory?.shutdown());
      step?.("Factory Builder publishers");
      await Promise.all([
        settle("standalone Factory Builder publisher close", () =>
          standaloneBuilderPublication?.close(),
        ),
        settle("managed Factory Builder publisher close", managedBuilderPublication.close),
      ]);
    })());
  }
  const machineHost = await loadFactoryMachineBootstrap({
    factoryHome,
    paseoHome: config.paseoHome,
    clientConfigFile: process.env.VORTEO_INSTALLATION_CLIENT_CONFIG,
    serverId,
    logger,
  });
  async function openLeanOwnerBridge() {
    if (factoryShutdown) return;
    const clientConfigFile = process.env.VORTEO_INSTALLATION_CLIENT_CONFIG;
    if (factoryHome?.environment !== "host" || !clientConfigFile) return;
    try {
      leanOwnerBridge = await startManagedLeanOwnerBridge({
        clientConfigFile,
        paseoHome: config.paseoHome,
        serverId,
        handlers: leanHandlers,
        async verifyAuthority(scope) {
          const authority = await daemonConfigStore.readInstallationSettingsAuthority();
          return (
            authority?.environment === "host" &&
            authority.installationId === scope.installationId &&
            authority.serverId === scope.serverId
          );
        },
      });
      if (factoryShutdown) {
        const bridge = leanOwnerBridge;
        leanOwnerBridge = null;
        await bridge.close();
      }
    } catch (err) {
      logger.warn({ err }, "Lean Factory verified owner actions are unavailable");
    }
  }
  // Saved graphs run only when the Host's configuration says so. Off, nothing below exists: no
  // tool is offered, no record is read and no thread is watched.
  const graphRuns = openGraphRuns({
    enabled: config.graphRuns,
    paseoHome: config.paseoHome,
    serverId,
    actions: FACTORY_ACTIONS,
    create: createAgentCommandDependencies,
    adoptions: sessionHostRouting.adoptions,
    waitForResume: restartRecovery.waitForResume,
    locks: {
      isLeanOn: createLeanOnReader(config.paseoHome, projectRegistry, factoryHome),
    },
  });
  const recoverGraphRuns = () => void graphRuns?.recover();
  const closeGraphRuns = async () => {
    // Before threads close for the shutdown, or each one would look like a step that failed.
    await graphRuns?.close().catch((error: unknown) => {
      logger.warn({ err: error }, "Graph runs did not close cleanly");
    });
  };
  leanFactory = openLeanFactory({
    graphRuns,
    createGitHub: dependencies.createLeanGitHub,
    async hasFactoryWorkspaces() {
      return (await archiveWorkspaceRegistry.list()).some(
        (workspace) => workspace.factoryMembership,
      );
    },
    async setupRepository(root) {
      const { remoteUrl } = await workspaceGitService.getCheckout(root);
      return remoteUrl ? (parseGitHubRemoteUrl(remoteUrl)?.repo ?? null) : null;
    },
    pauseSessions: sessionHostRouting,
    delivery: createNativeDeliveryProvider({
      paseoHome: config.paseoHome,
      projects: projectRegistry,
      authorizeArtifactDirectory: machineHost.authorizeArtifactDirectory,
      canRun: () => !agentManager.isRestartDraining(),
      async isManagedHost() {
        if (factoryHome?.environment !== "host") return false;
        const authority = await daemonConfigStore.readInstallationSettingsAuthority();
        return authority?.environment === "host" && authority.serverId === serverId;
      },
      async notifyOwner(payload) {
        if (config.pushNotificationSender) return config.pushNotificationSender.send(payload);
        if (!wsServer) throw new Error("The installation push sender is not available.");
        await wsServer.sendPushNotification(payload);
      },
      unavailable(projectId, reason) {
        logger.warn({ projectId, reason }, "Lean Factory native delivery unavailable");
      },
    }),
    builderPublication,
    managedBuilderPublication: managedBuilderPublication.forProject,
    managedBuilderAccount: accountRouting.managedBuilderAccount,
    paseoHome: config.paseoHome,
    serverId,
    logger,
    settings: () => daemonConfigStore.get(),
    readAuthority: () => daemonConfigStore.readInstallationSettingsAuthority(),
    readRecipeAuthority: () => daemonConfigStore.readInstallationSettingsAuthority(),
    factoryAccounts,
    providerSnapshot: () => providerSnapshotManager.listProviders({ wait: false }),
    ...machineHost,
    readUsage: (options) => providerUsageService.listUsage(options),
    runner: {
      agentManager,
      agentStorage,
      createAgent,
      logger,
    },
    get localEnvironment() {
      return factoryHome?.environment;
    },
    async ensureConversation(projectId, kind) {
      return projectFactoryService?.ensureLeanConversation(projectId, kind);
    },
    enqueueConversation: enqueueFactoryMessage,
    workspace: {
      projects: projectRegistry,
      workspaces: workspaceRegistry,
      onWorkspaceChanged: (workspaceId) => void emitWorkspaceUpdatesExternal([workspaceId]),
    },
    operations: {
      questions: {
        readQuestions: (agentId) => agentManager.readQuestions(agentId),
        async mutateQuestions(agentId, mutation) {
          await ensureUnarchivedAgentLoaded(agentId, { agentManager, agentStorage, logger });
          return agentManager.mutateQuestions(agentId, mutation);
        },
      },
      push: {
        async send(payload) {
          if (config.pushNotificationSender) return config.pushNotificationSender.send(payload);
          if (!wsServer) throw new Error("The installation push sender is not available.");
          await wsServer.sendPushNotification(payload);
        },
      },
    },
    async enqueue(runner, message, messageId) {
      if (runner.serverId !== null) return false;
      return enqueueFactoryMessage(runner.agentId, message, messageId);
    },
  });
  projectFactoryService = new ProjectFactoryService({
    paseoHome: config.paseoHome,
    serverId,
    home: factoryHome,
    projects: projectRegistry,
    workspaces: workspaceRegistry,
    agentStorage,
    get lean() {
      return leanFactory?.mode;
    },
    guardLeanTurnOn: leanGuardOf(graphRuns),
    async canOpenLeanConversation(projectId, repository) {
      return (await leanFactory?.canOpenConversation(projectId, repository)) === true;
    },
    createAgent,
    createWorkspace: async (input) => {
      const workspace = await workspaceProvisioning.createWorkspaceForDirectory(
        input.cwd,
        input.title,
        input.projectId,
        { workspaceId: input.workspaceId, expectsInitialAgent: true },
      );
      await emitWorkspaceUpdatesExternal([workspace.workspaceId]);
      return workspace;
    },
    agents: {
      setLabels: async (agentId, labels) => {
        await agentManager.updateAgentMetadata(agentId, { labels });
      },
      setSystemPrompt: (agentId, systemPrompt) =>
        agentManager.setStoredSystemPrompt(agentId, systemPrompt),
      sendPrompt: async (agentId, prompt, options) => {
        const agent = await ensureAgentLoaded(agentId, { agentManager, agentStorage, logger });
        if (!options.steer && agentManager.hasInFlightRun(agent.id)) return "busy";
        // A signed-out account would only fail the turn: busy until it signs in again.
        if (agentManager.isAccountSignedOut(agent.provider)) return "busy";
        try {
          await startAgentRun(
            agentManager,
            agent.id,
            formatSystemNotificationPrompt(prompt),
            logger,
            { replaceRunning: true, activeTurnBehavior: "steer" },
          );
        } catch (error) {
          // Held by the account order: busy for now, like a running turn.
          if (isAccountOrderHoldError(error)) return "busy";
          throw error;
        }
        return "sent";
      },
      switchLaunch: (agentId, launch, standingInstructions) =>
        switchAgentProfileCommand(
          { ...createAgentCommandDependencies, providerSnapshotManager },
          { agentId, provider: launch.provider, profileId: launch.profileId, reason: "manual" },
          { standingInstructions, expectedQuotaModel: launch.expectedQuotaModel },
        ),
    },
    defaultLaunch: () =>
      resolveDefaultLaunch({
        providers: providerSnapshotManager,
        readUsage: (options) => providerUsageService.listUsage(options),
        getSettings: () => daemonConfigStore.get(),
        refreshSupport: () => daemonConfigStore.refreshPrimaryConnectionSupport(),
      }),
    profileProvider: (profileId) => profileProvider(profileId, daemonConfigStore.get()),
    accounts: factoryAccounts,
    schedules: scheduleService,
    onWorkspacesChanged: (workspaceIds) => void emitWorkspaceUpdatesExternal(workspaceIds),
    logger,
  });
  let systemAgents: { stop: () => void } | null = null;
  const startSystemAgents = (environment: SystemEnvironment) => {
    const shared = {
      paseoHome: config.paseoHome,
      environment,
      workspaceRegistry,
      agentStorage,
      providers: providerSnapshotManager,
      readUsage: (options: { forceRefresh: boolean }) => providerUsageService.listUsage(options),
      getSettings: () => daemonConfigStore.get(),
      refreshSupport: () => daemonConfigStore.refreshPrimaryConnectionSupport(),
      // Any settings change, such as a newly connected account or a new default profile.
      onSettingsChange: (handler: () => void) => daemonConfigStore.onChange(() => handler()),
      createAgent,
      logger,
    };
    const optimizer = startOptimizerAgent({ ...shared, schedules: scheduleService });
    const builds = startBuildsAgent(shared);
    return {
      stop: () => {
        optimizer.stop();
        builds.stop();
      },
    };
  };
  const activateSystemAgents = (environment: SystemEnvironment): void => {
    if (systemAgents === null) systemAgents = startSystemAgents(environment);
  };
  logger.info({ elapsed: elapsed() }, "Loading persisted agent registry");
  const measureInterval = createDashboardIntervalUsage();
  const readDashboardSources = dependencies.collectDashboardSources ?? collectDashboardSources;
  const newsletterAudience = createNewsletterAudienceCollector({ paseoHome: config.paseoHome });
  const dashboard = createDashboardCollector(
    config.paseoHome,
    async (_signal, at, lastRecordedAt) => {
      const [projects, workspaces, agents] = await Promise.all([
        projectRegistry.list(),
        archiveWorkspaceRegistry.list(),
        agentStorage.list(),
      ]);
      return {
        values: {
          ...summarizeDashboard(projects, workspaces, agents),
          ...measureInterval(agents, at, lastRecordedAt),
        },
        scopes: summarizeDashboardScopes(workspaces, agents),
      };
    },
    logger,
    async (home, now, values, signal) =>
      readDashboardSources(
        home,
        now,
        values,
        signal,
        await projectRegistry.list(),
        newsletterAudience,
      ),
  );
  const persistedRecords = await agentStorage.list();
  logger.info(
    { elapsed: elapsed() },
    `Agent registry loaded (${persistedRecords.length} record${
      persistedRecords.length === 1 ? "" : "s"
    }); agents will initialize on demand`,
  );
  logger.info(
    "Voice mode configured for agent-scoped resume flow (no dedicated voice assistant provider)",
  );
  logger.info({ elapsed: elapsed() }, "Preparing voice and MCP runtime");

  const finishSubscriptions = createFinishSubscriptions({
    store: createJsonFinishSubscriptionStore(config.paseoHome),
    serverId,
    logger,
    waitForRestartHoldRelease: (signal) => agentManager.waitForRestartHoldRelease(signal),
    // A creator that stops watching a child no longer counts as able to answer its approvals.
    onWatchesChanged: (childAgentId) => agentManager.refreshCreatorWatch(childAgentId),
    captureStopNoticeToken: (starterAgentId) => agentManager.captureStopNoticeToken(starterAgentId),
    onStopNoticeTaken: (childAgentId, starterAgentId, observedAt, capturedToken) => {
      void agentManager
        .noteStopNoticeTaken(
          childAgentId,
          starterAgentId,
          observedAt,
          capturedToken as Parameters<typeof agentManager.noteStopNoticeTaken>[3],
        )
        .catch((error) => {
          logger.warn({ err: error, childAgentId }, "Failed to record that a starter saw a stop");
        });
    },
    messages: () => {
      if (!wsServer) throw new Error("Daemon is not accepting agent messages");
      return wsServer.agentMessages;
    },
    // A quota-latched caller is still active: its notifications wait for the latch to clear
    // instead of being dropped, so a supervisor learns what finished while it was paused.
    callerIsActive: async (agentId) => {
      const record = await agentStorage.get(agentId);
      return record ? !record.archivedAt : Boolean(agentManager.getAgent(agentId));
    },
    callerIsHeld: async (agentId) =>
      Boolean(
        agentManager.getAgent(agentId)?.config.quotaPausedAt ??
        (await agentStorage.get(agentId))?.config?.quotaPausedAt,
      ),
    refuseReportToHeldCaller: async (agentId, worker) => {
      const held =
        agentManager.getAgent(agentId)?.config.importHold ??
        (await agentStorage.get(agentId))?.config?.importHold;
      if (!held) return false;
      await agentManager
        .noteHeldRefusal(agentId, { kind: "worker", id: worker.id, from: worker.title })
        .catch((error: unknown) => {
          logger.warn({ err: error, agentId }, "A held thread's refusal was not counted");
        });
      return true;
    },
    ...createFinishObservation({
      agentManager,
      agentStorage,
      waitForResume: restartRecovery.waitForResume,
      // A hosted turn still running at startup is reported live once adopted, never from the
      // closed status the previous worker stored at shutdown.
      pendingAdoption: (agentId) => sessionHostRouting.adoptions.has(agentId),
      serverId,
      logger,
      messages: () => {
        if (!wsServer) throw new Error("Daemon is not accepting agent messages");
        return wsServer.agentMessages;
      },
      hosts: () => {
        if (!wsServer) throw new Error("Daemon is not accepting host operations");
        return wsServer.toolHosts();
      },
    }),
  });

  agentManager.setCreatorWatchProbe((creatorAgentId, childAgentId) =>
    finishSubscriptions.isWatchedBy(creatorAgentId, childAgentId),
  );
  agentManager.setParentWatches({
    remove: (childAgentId) => finishSubscriptions.removeParentOwned(childAgentId),
    // The record a create registers for its child, so it ends again if the thread is detached.
    restore: async (callerAgentId, childAgentId) => {
      // A watch the parent asked for itself, or one holding an outcome for it, is left as it is.
      if (finishSubscriptions.holdsWatch(callerAgentId, childAgentId)) return;
      await finishSubscriptions.register({
        callerAgentId,
        childAgentId,
        requireParentOwnership: true,
        // No notice is marked as sent: a detach removed the watch that would have reported a
        // thread that finished meanwhile, so the parent hears once that it is at rest. The cost
        // is an occasional repeat for a thread it was already told about.
      });
    },
  });

  const idleRuntimeCleanup = createIdleRuntimeCleanup({
    enabled: daemonConfigStore.get().idleRuntimeCleanup !== false,
    runtimes: () => agentManager.getRuntimeCleanupCandidates(),
    isProtected: (agentId) =>
      finishSubscriptions.hasPendingForCaller(agentId) ||
      finishSubscriptions.hasPendingForChild(agentId) ||
      (wsServer?.ownerCommands.hasRunningCommand(agentId) ?? false) ||
      (wsServer?.agentMessages.hasPending(agentId) ?? false),
    logger,
  });

  const unsubscribeIdleRuntimeCleanup = connectIdleRuntimeCleanupConfig(
    daemonConfigStore,
    idleRuntimeCleanup,
  );

  finishedHelpers = openFinishedHelpers({
    quietHours: config.finishedHelperQuietHours,
    paseoHome: config.paseoHome,
    serverId,
    agentManager,
    agentStorage,
    schedules: archiveScheduleStore,
    workspaces: archiveWorkspaceRegistry,
    previews,
    finishSubscriptions,
    server: () => wsServer,
    announce: (agentIds) => wsServer?.resendThreads(agentIds),
    logger: logger.child({ module: "finished-helpers" }),
  });
  tellFinishedHelpers(finishedHelpers, { schedules: scheduleService, runs: graphRuns });

  const createAgentToolHostDependencies = (
    runtime: PaseoToolRuntimeContext,
  ): PaseoToolHostDependencies => ({
    onRemoteChild: (parentId) => finishedHelpers.noteRemoteChild(parentId),
    finishSubscriptions: () => finishSubscriptions,
    agentMessages: () => {
      if (!wsServer) throw new Error("Daemon is not accepting agent messages");
      return wsServer.agentMessages;
    },
    serverId,
    hosts: () => {
      if (!wsServer) throw new Error("Daemon is not accepting host operations");
      return wsServer.toolHosts();
    },
    executionNodes: () => wsServer?.executionNodes,
    graphRuns,
    agentManager,
    agentStorage,
    terminalManager,
    getDaemonTcpPort: () => (boundListenTarget?.type === "tcp" ? boundListenTarget.port : null),
    scheduleService,
    accountUsage: providerUsageService,
    providerSnapshotManager,
    daemonConfigStore,
    github,
    workspaceGitService,
    findWorkspaceIdForCwd: findWorkspaceIdForCwdExternal,
    listActiveWorkspaces: listActiveWorkspacesExternal,
    listRetainedFactoryWorkspaces: listRetainedFactoryWorkspacesExternal,
    archiveWorkspaceRecord: archiveWorkspaceRecordExternal,
    workspaceLock,
    emitWorkspaceUpdatesForWorkspaceIds: emitWorkspaceUpdatesExternal,
    workspaceRegistry,
    projectRegistry,
    createDirectoryWorkspace: async (cwd, title, projectId, context) => {
      const workspace = await workspaceProvisioning.createWorkspaceForDirectory(
        cwd,
        title,
        projectId,
        context,
      );
      await emitWorkspaceUpdatesExternal([workspace.workspaceId]);
      return workspace;
    },
    registerProjectForDirectory: async (cwd) => {
      // Whatever the Projects folder policy says, the daemon's own state is never a project.
      if (isDaemonStateDirectory(cwd, config.paseoHome)) {
        throw new Error(
          `${cwd} holds or contains this daemon's own state, so it cannot become a project. Pass projectId to file it under an existing project.`,
        );
      }
      const rejection = await findNewProjectRejection(newProjectPolicy, cwd, {
        projectRegistry,
        workspaceRegistry,
      });
      if (rejection) throw rejection;
      return workspaceProvisioning.findOrCreateProjectForDirectory(cwd);
    },
    workspaceScripts: createWorkspaceScriptsService({
      serviceProxy,
      scriptRuntimeStore,
      terminalManager,
      workspaceRegistry,
      projectRegistry,
      workspaceRuntimeStore,
      getDaemonTcpPort: () => (boundListenTarget?.type === "tcp" ? boundListenTarget.port : null),
      getDaemonTcpHost: () => (boundListenTarget?.type === "tcp" ? boundListenTarget.host : null),
      serviceProxyPublicBaseUrl,
      resolveScriptHealth: (hostname) => scriptHealthMonitor.getHealthForHostname(hostname),
      logger,
      emit: (message) => wsServer?.broadcast(wrapSessionMessage(message)),
      publishStatusUpdate: (message) => wsServer?.publishScriptStatusUpdate(message),
      spawnWorkspaceScript,
      assertAutomationAllowed: (workspaceId) =>
        assertWorkspaceAutomationAllowedForWorkspace(workspaceRegistry, workspaceId),
      getGlobalServicePorts: () => daemonConfigStore.readServicePorts(),
    }),
    markWorkspaceArchiving: markWorkspaceArchivingExternal,
    clearWorkspaceArchiving: clearWorkspaceArchivingExternal,
    ensureWorkspaceForCreate: createAgentCommandDependencies.ensureWorkspaceForCreate,
    pickTeamWorkerAccount: createAgentCommandDependencies.pickTeamWorkerAccount,
    readProfileRouteFacts: createAgentCommandDependencies.readProfileRouteFacts,
    createPaseoWorktree: createAgentCommandDependencies.createPaseoWorktree,
    browserToolsEnabled: browserToolsPolicy.isEnabled(),
    browserToolsBroker,
    computerUseBroker,
    paseoToolPolicy:
      runtime.paseoToolPolicy ??
      (runtime.callerAgentId ? agentManager.getPaseoToolPolicy(runtime.callerAgentId) : undefined),
    paseoHome: config.paseoHome,
    worktreesRoot: config.worktreesRoot,
    callerAgentId: runtime.callerAgentId,
    enableVoiceTools: runtime.enableVoiceTools,
    voiceOnly: runtime.voiceOnly,
    resolveSpeakHandler: (agentId) => wsServer?.resolveVoiceSpeakHandler(agentId) ?? null,
    resolveCallerContext: (agentId) => wsServer?.resolveVoiceCallerContext(agentId) ?? null,
    logger,
  });
  const createAgentToolCatalog = (runtime: PaseoToolRuntimeContext) =>
    createNativePaseoToolCatalog(createAgentToolHostDependencies(runtime), leanHandlers);
  const setAgentProviderToolsEnabled = (enabled: boolean) => {
    agentProviderRuntime.setPaseoToolCatalog(
      enabled ? createPaseoAgentToolManifest(createAgentToolHostDependencies({})) : null,
    );
  };
  // Agent tools and client sessions reach the Previews gallery through the manager.
  agentManager.previews = previews;
  agentManager.setPaseoToolCatalogFactory(createAgentToolCatalog);
  agentManager.setPaseoToolsEnabled(config.mcpInjectIntoAgents !== false);
  setAgentProviderToolsEnabled(config.mcpEnabled !== false && config.mcpInjectIntoAgents !== false);

  let mcpEnabled = config.mcpEnabled ?? true;
  let agentMcpBaseUrl: string | null = null;
  {
    const agentMcpRoute = "/mcp/agents";

    // Stateless mode: each HTTP request builds a fresh server + transport that is
    // torn down when the response closes, so no per-session state is retained between
    // requests. The agent control plane only lists and calls tools, neither of which
    // needs cross-request state, so sessions would only pin memory for the life of the
    // daemon (agents that exit without a clean DELETE never get reaped).
    const createAgentMcpSessionServer = (callerAgentId?: string) =>
      createAgentMcpServer(
        createAgentToolHostDependencies({
          callerAgentId,
          paseoToolPolicy: callerAgentId
            ? agentManager.getPaseoToolPolicy(callerAgentId)
            : undefined,
        }),
      );

    const runAgentMcpRequest = async (
      req: express.Request,
      res: express.Response,
    ): Promise<void> => {
      if (!mcpEnabled) {
        res.status(404).json({ error: "Agent MCP endpoint disabled" });
        return;
      }
      // This route is exempt from the global daemon-password middleware, so it
      // authenticates here using the injected capability token (or a valid
      // daemon password). Without this, a password-protected daemon would be
      // wide open on its agent control plane.
      if (
        !(await isAgentMcpRequestAuthorized({
          password: config.auth?.password,
          capabilityToken: agentMcpAuthToken,
          additionalCapabilityTokens: sessionHostConnector.knownMcpTokens(),
          authorizationHeader: req.header("authorization"),
        }))
      ) {
        res.status(401).json({ error: "Unauthorized" });
        return;
      }
      if (config.mcpDebug) {
        logger.debug(
          {
            method: req.method,
            url: req.originalUrl,
            sessionId: req.header("mcp-session-id"),
            authorization: req.header("authorization") ? MCP_DEBUG_SECRET : undefined,
            body: describeMcpDebugPayload(req.body),
          },
          "Agent MCP request",
        );
      }
      try {
        // Stateless: GET (standalone SSE) and DELETE (session termination) have no
        // meaning without sessions. The MCP client tolerates 405 on the GET stream
        // and never issues a DELETE because it is never handed a session id.
        if (req.method !== "POST") {
          res.status(405).json({
            jsonrpc: "2.0",
            error: {
              code: -32000,
              message: "Method not allowed",
            },
            id: null,
          });
          return;
        }
        const callerAgentIdRaw = req.query.callerAgentId;
        let callerAgentId: string | undefined;
        if (typeof callerAgentIdRaw === "string") {
          callerAgentId = callerAgentIdRaw;
        } else if (Array.isArray(callerAgentIdRaw) && typeof callerAgentIdRaw[0] === "string") {
          callerAgentId = callerAgentIdRaw[0];
        }
        await serveStatelessAgentMcpRequest({
          server: await createAgentMcpSessionServer(callerAgentId),
          req: req as unknown as IncomingMessage,
          res: res as unknown as ServerResponse,
          body: req.body,
          logger,
        });
      } catch (err) {
        logger.error({ err }, "Failed to handle Agent MCP request");
        if (!res.headersSent) {
          res.status(500).json({
            jsonrpc: "2.0",
            error: {
              code: -32603,
              message: "Internal MCP server error",
            },
            id: null,
          });
        }
      }
    };

    const handleAgentMcpRequest: express.RequestHandler = (req, res) => {
      void runAgentMcpRequest(req, res);
    };

    app.post(agentMcpRoute, handleAgentMcpRequest);
    app.get(agentMcpRoute, handleAgentMcpRequest);
    app.delete(agentMcpRoute, handleAgentMcpRequest);
    logger.info({ route: agentMcpRoute, enabled: mcpEnabled }, "Agent MCP route mounted");
  }

  logger.info({ elapsed: elapsed() }, "Bootstrap complete, ready to start listening");

  let dashboardStopRequested = false;
  const start = async () => {
    dashboardStopRequested = false;
    let mainStarted = false;
    try {
      localCredential = await writeLocalCredential(config.paseoHome);
      if (serviceProxyListenTarget) {
        const boundServiceProxyTarget = await serviceProxy.startStandalone({
          listenTarget: serviceProxyListenTarget,
        });
        serviceProxyListenTarget = boundServiceProxyTarget;
        logger.info(
          {
            listen: formatListenTarget(serviceProxyListenTarget),
            publicBaseUrl: serviceProxyPublicBaseUrl,
            elapsed: elapsed(),
          },
          "Service proxy listening",
        );
      }

      // Start main HTTP server
      await new Promise<void>((resolve, reject) => {
        const onError = (err: Error) => {
          httpServer.off("listening", onListening);
          reject(err);
        };
        const onListening = () => {
          httpServer.off("error", onError);
          mainStarted = true;
          const logAndResolve = async () => {
            boundListenTarget = resolveBoundListenTarget(listenTarget, httpServer);
            const mcpBaseUrl = createAgentMcpBaseUrl(boundListenTarget);
            agentMcpBaseUrl =
              !mcpEnabled || config.mcpInjectIntoAgents === false ? null : mcpBaseUrl;
            agentManager.setMcpBaseUrl(agentMcpBaseUrl);
            agentManager.setPaseoToolsEnabled(mcpEnabled && config.mcpInjectIntoAgents !== false);
            daemonConfigStore.onFieldChange("mcp.enabled", (value) => {
              mcpEnabled = value !== false;
              const inject = daemonConfigStore.get().mcp.injectIntoAgents !== false;
              agentManager.setMcpBaseUrl(mcpEnabled && inject ? mcpBaseUrl : null);
              agentManager.setPaseoToolsEnabled(mcpEnabled && inject);
              setAgentProviderToolsEnabled(mcpEnabled && inject);
            });
            daemonConfigStore.onFieldChange("mcp.injectIntoAgents", (value) => {
              agentManager.setMcpBaseUrl(mcpEnabled && value ? mcpBaseUrl : null);
              agentManager.setPaseoToolsEnabled(mcpEnabled && value !== false);
              setAgentProviderToolsEnabled(mcpEnabled && value !== false);
            });
            daemonConfigStore.onFieldChange("appendSystemPrompt", (value) => {
              agentManager.setAppendSystemPrompt(typeof value === "string" ? value : "");
            });
            daemonConfigStore.onFieldChange("timeZone", () => {
              agentManager.setOwnerTimeZone(
                effectiveTimeZoneName(daemonConfigStore.get().timeZone),
              );
            });
            const relayEnabled = config.relayEnabled ?? false;
            const relayEndpoint = config.relayEndpoint ?? "relay.paseo.sh:443";
            const relayPublicEndpoint = config.relayPublicEndpoint ?? relayEndpoint;
            const relayUseTls = config.relayUseTls ?? relayEndpoint === "relay.paseo.sh:443";
            const relayPublicUseTls = config.relayPublicUseTls ?? relayUseTls;
            if (boundListenTarget.type === "tcp") {
              logger.info(
                {
                  host: boundListenTarget.host,
                  port: boundListenTarget.port,
                  authRequired: !!config.auth?.password,
                  elapsed: elapsed(),
                },
                `Server listening on http://${boundListenTarget.host}:${boundListenTarget.port}`,
              );
            } else {
              logger.info(
                {
                  path: boundListenTarget.path,
                  authRequired: !!config.auth?.password,
                  elapsed: elapsed(),
                },
                `Server listening on ${boundListenTarget.path}`,
              );
            }
            if (config.auth?.password) {
              logger.info("Daemon password authentication enabled");
            }

            // Off unless the owner wrote a valid file; a bad one never stops the start.
            const sharingConfig = await loadSharingConfig(config.paseoHome, logger);
            wsServer = new VoiceAssistantWebSocketServer(
              httpServer,
              logger,
              serverId,
              agentManager,
              agentStorage,
              downloadTokenStore,
              config.paseoHome,
              daemonConfigStore,
              mcpBaseUrl,
              {
                coordinatorBootstrap,
                ownerCommandLedger,
                workspaceLock,
                maintenanceRestart: config.maintenanceRestart,
                threadFolders: config.threadFolders,
                sharing: sharingConfig,
                finishedHelpers,
                getAllowedOrigins: () => allowedOrigins,
                getHostnames: () => configuredHostnames,
                daemonStatusRpc: dependencies.serverFeatureOverrides?.daemonStatusRpc,
                relayConfig: dependencies.serverFeatureOverrides?.relayConfig,
                startPaused: true,
                readAccountOrderStatus: (model?: string) =>
                  readAccountOrderStatus(accountOrderTurns, model),
                // The owner's app launches route through the session's own create path.
                readProfileRouteFacts: createAgentCommandDependencies.readProfileRouteFacts,
                graphRuns,
                leanFactory,
                worktreeStorage: mergedWorktrees,
                onAccountConnected: (providerId) =>
                  signedOutAccounts.confirmSignedIn(providerId, "sign-in"),
                resetCredits,
              },
              workspaceAutoName,
              workspaceRuntimeStore,
              daemonAuth,
              speechService,
              terminalManager,
              {
                finalTimeoutMs: config.dictationFinalTimeoutMs,
              },
              daemonVersion,
              (intent) => {
                try {
                  config.onLifecycleIntent?.(intent);
                } catch (error) {
                  logger.error({ err: error, intent }, "Failed to handle daemon lifecycle intent");
                }
              },
              projectRegistry,
              workspaceRegistry,
              scheduleService,
              checkoutDiffManager,
              serviceProxy,
              scriptRuntimeStore,
              handleBranchChange,
              () => (boundListenTarget?.type === "tcp" ? boundListenTarget.port : null),
              () => (boundListenTarget?.type === "tcp" ? boundListenTarget.host : null),
              (hostname) => scriptHealthMonitor.getHealthForHostname(hostname),
              workspaceGitService,
              github,
              config.pushNotificationSender,
              providerSnapshotManager,
              {
                listen: formatListenTarget(boundListenTarget ?? listenTarget),
                worktreesRoot: config.worktreesRoot,
                ...(config.projectsFolder ? { projectsFolder: config.projectsFolder } : {}),
                get appBaseUrl() {
                  return appBaseUrl;
                },
                desktopManaged: config.desktopManaged === true,
                getRelayConfig: () => ({
                  ...(relayRuntime?.getConfig() ?? {
                    enabled: daemonConfigStore.get().relay?.enabled ?? relayEnabled,
                    endpoint: relayEndpoint,
                    publicEndpoint: relayPublicEndpoint,
                    useTls: relayUseTls,
                    publicUseTls: relayPublicUseTls,
                  }),
                  requireProtectedSecurity:
                    daemonConfigStore.get().relay?.requireProtectedSecurity === true,
                }),
              },
              serviceProxyPublicBaseUrl,
              browserToolsBroker,
              hubRelationships,
              workspaceSetupRuntime,
              pluginRuntime,
              orchestrationSkills,
              workspaceLabelService,
              providerUsageService,
              governorObservations,
            );
            const alertSender = wsServer;
            signedOutAlerts.ready((alert) => void alertSender.pushAccountSignedOut(alert));
            pluginRuntime.bindPaseoSessionHost(wsServer);
            await pluginRuntime.start();
            await wsServer.startMessageQueue();
            providerSnapshotManager.settlePluginProviders();
            restartRecovery.resumePending();
            await finishSubscriptions.start();
            agentManager.setQuestionEscalationNotifier((notification) => {
              if (!wsServer) return;
              // The supervisor will not see it, so the question goes to the owner.
              const promoteToOwner = () => {
                void agentManager
                  .handleSupervisorNotificationFailure(
                    notification.sourceAgentId,
                    notification.questionId,
                    notification.recipientId,
                  )
                  .catch((escalationError) => {
                    logger.warn(
                      {
                        err: escalationError,
                        recipientId: notification.recipientId,
                        questionId: notification.questionId,
                      },
                      "Auto-promotion after supervisor notification failure failed",
                    );
                  });
              };
              const receipt = wsServer.agentMessages.enqueue({
                recipientId: notification.recipientId,
                messageId: notification.messageId,
                source: {
                  kind: "agent-notification",
                  agentId: notification.sourceAgentId,
                  event: "permission-required",
                  ...(notification.sourceAgentTitle
                    ? { title: notification.sourceAgentTitle }
                    : {}),
                },
                prompt: notification.text,
                activeTurnBehavior: "steer",
                unarchive: false,
                replayedAfterRestart: true,
                onRemovedUnsent: promoteToOwner,
                onDispatch: () => {
                  agentManager.markSupervisorQuestionDispatched(
                    notification.sourceAgentId,
                    notification.questionId,
                    notification.recipientId,
                  );
                },
              });
              receipt.dispatched.catch((error) => {
                logger.warn(
                  {
                    err: error,
                    recipientId: notification.recipientId,
                    messageId: notification.messageId,
                  },
                  "Supervisor question notification dispatch failed",
                );
                if (!isRestartHoldError(error)) {
                  promoteToOwner();
                }
              });
            });
            await agentManager.restoreQuestionEscalationTimers();
            // Not awaited: it reads every thread record and must not delay startup.
            void agentManager.deliverSavedAnswers().catch((error: unknown) => {
              logger.warn({ err: error }, "Saved open question answers were not re-queued");
            });
            startingLeanOwnerBridge = openLeanOwnerBridge();
            await startingLeanOwnerBridge;
            leanFactory?.activate();
            // Not awaited: a slow provider must not delay startup. It reports its own problems.
            recoverGraphRuns();
            void finishedHelpers.start();
            checklistMonitoring = true;
            checklistWakes.start();
            await wsServer.reconcileSidebarState().catch((error: unknown) => {
              logger.warn({ err: error }, "Sidebar state startup reconciliation failed");
            });
            wsServer.beginAcceptingConnections();
            void projectFactoryService
              ?.start()
              .catch((error) => logger.warn({ err: error }, "Per-project Factory did not start"));
            const relaySecurityLogger = logger.child({ module: "relay-security" });
            relayRuntime = createRelayRuntime({
              config: {
                enabled: relayEnabled,
                endpoint: relayEndpoint,
                publicEndpoint: relayPublicEndpoint,
                useTls: relayUseTls,
                publicUseTls: relayPublicUseTls,
              },
              logger,
              attachSocket: (ws, metadata) =>
                admitSecuredRelaySocket(
                  ws,
                  {
                    daemonKeyPair: daemonKeyPair.keyPair,
                    logger: relaySecurityLogger,
                    requireProtectedMode: () =>
                      daemonConfigStore.get().relay?.requireProtectedSecurity === true,
                  },
                  async (secured) => {
                    if (!wsServer) throw new Error("WebSocket server is not ready");
                    await wsServer.attachExternalSocket(secured.socket, {
                      ...metadata,
                      transport: "relay",
                      securityMode: secured.securityMode,
                    });
                  },
                ),
              serverId,
            });
            daemonConfigStore.onFieldChange("relay.enabled", (value) => {
              relayRuntime?.setEnabled(value === true);
            });
            await hubRelationships.start();
          };

          logAndResolve().then(resolve, reject);
        };
        httpServer.once("error", onError);
        httpServer.once("listening", onListening);

        if (listenTarget.type === "tcp") {
          httpServer.listen(listenTarget.port, listenTarget.host);
        } else {
          if (listenTarget.type === "socket" && existsSync(listenTarget.path)) {
            unlinkSync(listenTarget.path);
          }
          httpServer.listen(listenTarget.path);
        }
      });

      if (hostedPlan && hostedPlan.adopted.length > 0) {
        void loadAdoptedAgents({
          routing: sessionHostRouting,
          adopted: hostedPlan.adopted,
          loadAgent: (agentId) =>
            ensureAgentLoaded(agentId, { agentManager, agentStorage, logger }),
          logger,
        }).then(({ attached, total }) =>
          logger.info({ attached, total }, `Hosted sessions attached: ${attached}/${total}`),
        );
      }
      if (hostedPlan && (hostedPlan.closed.length > 0 || hostedPlan.lost.length > 0))
        logger.info(
          { closed: hostedPlan.closed.length, lost: hostedPlan.lost },
          "Hosted sessions reconciled at startup",
        );
      // A session that ended with its host while its turn was running continues like a restart.
      for (const agentId of hostedPlan?.lost ?? []) {
        void agentStorage
          .get(agentId)
          .then((record) =>
            record?.lastStatus === "running" && !record.archivedAt
              ? agentManager.continueAfterHostedSessionLoss(agentId, "turn", "recorded_running")
              : undefined,
          )
          .catch((error: unknown) =>
            logger.warn({ err: error, agentId }, "Could not continue a lost hosted session"),
          );
      }

      // Start speech service after listening so synchronous Sherpa native
      // model loading doesn't block the server from accepting connections.
      speechService.start();
      scriptHealthMonitor.start();
      if (!dashboardStopRequested) dashboard.start();
      blockedTaskReviews.start();
      questionDefaultTimes.start();
      usageLimitResumes.start();
      mergedWorktrees.start();
      // After listening, so the first system agents never delay startup.
      void systemSeeded.then(activateSystemAgents);
    } catch (error) {
      await dashboard.stop();
      checklistMonitoring = false;
      checklistWakes.stop();
      await finishedHelpers.stop();
      await closeGraphRuns();
      blockedTaskReviews.stop();
      questionDefaultTimes.stop();
      usageLimitResumes.stop();
      await mergedWorktrees.stop();
      idleSessionRelease.stop();
      localCredential = null;
      await deleteLocalCredential(config.paseoHome);
      unsubscribePluginProviders();
      quotaPreflight.stop();
      wsServer?.prepareForShutdown();
      agentManager.prepareForShutdown();
      projectFactoryService?.stop();
      await stopFactory();
      await scheduleService.stop().catch(() => undefined);
      const governedFailures: unknown[] = [];
      try {
        await governedRuntime?.stop();
      } catch (failure) {
        governedFailures.push(failure);
        logger.error(
          { err: failure },
          "Governed runtime settlement remains unresolved during startup cleanup",
        );
      }
      await governorObservations.stop();
      await quotaReservePolling.stop();
      await providerUsageService.stopHistorySampling();
      await signedOutAccounts.flush();
      unsubscribePluginSessionChanges();
      await pluginRuntime.stopAllPlugins().catch(() => undefined);
      await serviceProxy.stopStandalone().catch(() => undefined);
      await embeddedHeadlessHost.stop().catch(() => undefined);
      await agentProviderRuntime.shutdown().catch(() => undefined);
      sessionHostConnector.close();
      if (mainStarted) {
        httpServer.closeAllConnections();
        await new Promise<void>((resolve) => httpServer.close(() => resolve()));
      }
      if (governedFailures.length)
        // AggregateError accepts cause in argument three; the lint rule checks argument two.
        // eslint-disable-next-line preserve-caught-error
        throw new AggregateError(
          [error, ...governedFailures],
          "Daemon startup and governed cleanup failed.",
          { cause: error },
        );
      throw error;
    }
  };

  /** onStep names each awaited stage, so a stalled shutdown reports where it stopped. */
  const stop = async (
    options: { onStep?: (step: string) => void; keepTerminals?: boolean } = {},
  ) => {
    // A pending start can finish after shutdown has begun.
    dashboardStopRequested = true;
    const dashboardStopped = dashboard.stop();
    const step = options.onStep ?? (() => {});
    systemAgents?.stop();
    projectFactoryService?.stop();
    // A stopped daemon never starts them later, even if seeding settles now.
    systemAgents = { stop: () => {} };
    checklistMonitoring = false;
    checklistWakes.stop();
    await closeGraphRuns();
    blockedTaskReviews.stop();
    questionDefaultTimes.stop();
    usageLimitResumes.stop();
    await mergedWorktrees.stop();
    quotaPreflight.stop();
    // Close ingress before waiting for metadata processes or other teardown.
    wsServer?.prepareForShutdown();
    agentManager.prepareForShutdown();
    // Revoke remote execution authority before asynchronous fork teardown.
    step("hub relationships");
    try {
      await hubRelationships.stop();
    } finally {
      await stopFactory(step);
      step("dashboard sampling");
      await dashboardStopped;
    }
    step("schedules");
    await scheduleService.stop().catch(() => undefined);
    const governedFailures: unknown[] = [];
    try {
      step("governed runtime");
      await governedRuntime?.stop();
    } catch (failure) {
      governedFailures.push(failure);
      logger.error(
        { err: failure },
        "Governed runtime settlement remains unresolved during shutdown",
      );
    }
    step("governor observations");
    await governorObservations.stop();
    const keepTerminals = options.keepTerminals === true;
    let terminalShutdownError: unknown = null;
    localCredential = null;
    step("local credential");
    await deleteLocalCredential(config.paseoHome);
    // Stop tracking plugin provider registrations before anything tears plugins
    // down, so plugin shutdown cannot withdraw a provider from under an agent
    // that is still open. Plugins themselves are stopped once every session
    // they serve has been closed, further down.
    unsubscribePluginProviders();
    workspaceReconciliation.dispose();
    scriptHealthMonitor.stop();
    stopPreviewBrokerWatch();
    installPreviewBrokerRestarter(null);
    step("quota reserve polling");
    await quotaReservePolling.stop();
    await providerUsageService.stopHistorySampling();
    // A hold recorded moments before shutdown must be on disk, or the restart would release the
    // account's queues and announce the same sign-out a second time.
    await signedOutAccounts.flush();
    hostedIdleRelease.stop();
    idleSessionRelease.stop();
    step("detach hosted sessions");
    // Durably hosted turns keep running in the session host; the next worker takes them over.
    await withTimeout({
      promise: agentManager.detachDurableSessions(),
      timeoutMs: AGENT_CLOSE_TIMEOUT_MS,
      label: "detach hosted sessions",
    }).catch((error) => logger.warn({ err: error }, "Hosted sessions did not detach in time"));
    step("close agents");
    unsubscribePluginSessionChanges();
    unsubscribeIdleRuntimeCleanup();
    await idleRuntimeCleanup.close();
    // Freeze both ingress and registration before taking the agent closure snapshot.
    wsServer?.prepareForShutdown();
    // A finish notification still waiting for its coordinator's turn is refused as a restart hold
    // while its subscription runs, so the subscription stores the outcome and the restarted daemon
    // delivers it once. Settle terminal receipts before cancelling their observers.
    wsServer?.agentMessages.refuseReplayable(new RestartHoldError());
    await finishSubscriptions.close({ settleTerminalDeliveries: true });
    await wsServer?.closeAgentDeliveries();
    agentManager.prepareForShutdown();
    await restartRecovery.captureRunningAgents();
    await closeAllAgents(logger, agentManager);
    step("plugin lifecycle events");
    await withTimeout({
      promise: pluginRuntime.drainEvents(),
      timeoutMs: AGENT_CLOSE_TIMEOUT_MS,
      label: "drain plugin lifecycle events",
    }).catch((error) => logger.warn({ err: error }, "Plugin lifecycle events did not finish"));
    step("flush agents");
    let shutdownFlushTimedOut = false;
    await withTimeout({
      promise: agentManager.flushForShutdown(),
      timeoutMs: AGENT_CLOSE_TIMEOUT_MS,
      label: "flush agent shutdown tasks",
    }).catch((error) => {
      shutdownFlushTimedOut = true;
      logger.warn({ err: error }, "Agent shutdown tasks did not finish before provider shutdown");
    });
    detachAgentStoragePersistence();
    step("agent storage");
    await agentStorage.flush().catch(() => undefined);
    step("provider runtime");
    await agentProviderRuntime.shutdown();
    if (shutdownFlushTimedOut) {
      await withTimeout({
        promise: agentManager.flushForShutdown(),
        timeoutMs: AGENT_CLOSE_TIMEOUT_MS,
        label: "flush agent shutdown tasks after provider shutdown",
      }).catch((error) =>
        logger.warn({ err: error }, "Agent shutdown tasks did not finish after provider shutdown"),
      );
      await agentStorage.flush().catch(() => undefined);
    }
    // After the records are saved: what was seen of a thread belongs to its record as it is now.
    await finishedHelpers.stop();
    // Closing the connection never waits on the host and leaves its sessions running.
    sessionHostConnector.close();
    step("plugins");
    await pluginRuntime.stopAllPlugins();
    step("terminals");
    try {
      if (keepTerminals) {
        await terminalManager.detach();
        logger.info("Terminals left running for the next daemon");
      } else {
        await terminalManager.closeTerminals();
      }
    } catch (error) {
      // Finish the rest of the shutdown, then report it: the supervisor and `daemon stop`
      // retry the cleanup from the record the reaper kept.
      terminalShutdownError = error;
      logger.error({ err: error }, "Terminal shutdown failed");
    }
    step("headless browser host");
    await embeddedHeadlessHost.stop().catch(() => undefined);
    step("speech");
    await speechService.stop();
    step("relay");
    await relayRuntime?.stop().catch(() => undefined);
    if (wsServer) {
      step("websocket server");
      await wsServer.close();
    }
    step("service proxy");
    await serviceProxy.stopStandalone();
    // Force-drop remaining sockets so httpServer.close() resolves promptly.
    // We've already closed wsServer (which sent ws-layer close frames) and
    // stopped every other service, so anything still attached is a TCP
    // socket whose higher-level shutdown hasn't fully released it (e.g.
    // upgraded WS sockets in the closing handshake, or HTTP keep-alive
    // sockets in CLOSE_WAIT). closeIdleConnections() does not catch
    // upgraded sockets, so we use closeAllConnections() here.
    step("http server");
    httpServer.closeAllConnections();
    await new Promise<void>((resolve) => {
      httpServer.close(() => resolve());
    });
    // Clean up socket files
    if (listenTarget.type === "socket" && existsSync(listenTarget.path)) {
      unlinkSync(listenTarget.path);
    }
    if (governedFailures.length)
      throw new AggregateError(governedFailures, "Governed runtime shutdown requires recovery.");
    if (terminalShutdownError) {
      throw terminalShutdownError;
    }
  };

  return {
    config,
    agentManager,
    agentStorage,
    terminalManager,
    serviceProxy,
    scriptRuntimeStore,
    browserToolsBroker,
    computerUseBroker,
    start,
    stop,
    getListenTarget: () => boundListenTarget,
    getServerId: () => serverId,
  };
}

/**
 * Closing an agent asks its provider to close the session and waits for the
 * answer. A provider that never answers must not hold the daemon open, so a
 * close that outlives this deadline is abandoned; `agentProviderRuntime`
 * shutdown runs next and rejects the request that was still pending.
 */
const AGENT_CLOSE_TIMEOUT_MS = 5_000;

async function closeAllAgents(logger: Logger, agentManager: AgentManager): Promise<void> {
  const agents = agentManager.listAgents({ includeInternal: true });
  await Promise.all(
    agents.map(async (agent) => {
      try {
        await withTimeout({
          promise: agentManager.closeAgent(agent.id),
          timeoutMs: AGENT_CLOSE_TIMEOUT_MS,
          label: `close agent ${agent.id}`,
        });
      } catch (err) {
        logger.error({ err, agentId: agent.id }, "Failed to close agent");
      }
    }),
  );
}

/**
 * Durable sessions run eligible provider sessions in the session host when their setting file
 * enables them. The connection is made lazily, so a disabled setting costs nothing, and a worker
 * never waits on an absent host: such sessions simply run in the worker.
 */
function createDurableSessionsRouting(input: {
  paseoHome: string;
  logger: Logger;
  release: string;
}): {
  connector: SessionHostConnector;
  routing: HostedSessionRouting & Required<Pick<HostedSessionRouting, "applied" | "adoptions">>;
} {
  const setting = readDurableSessionsSettings(input.paseoHome);
  if (setting.problem)
    input.logger.warn({ problem: setting.problem }, "Durable sessions setting ignored");
  const paths = sessionHostPaths(input.paseoHome);
  const connector = createSessionHostConnector({
    paths,
    logger: input.logger.child({ module: "session-host" }),
    release: input.release,
  });
  return {
    connector,
    routing: {
      connector,
      isEnabled: () => readDurableSessionsSettings(input.paseoHome).enabled,
      logger: input.logger,
      applied: createAppliedSeqStore(paths),
      adoptions: new Map(),
    },
  };
}

export function connectIdleRuntimeCleanupConfig(
  store: DaemonConfigStore,
  cleanup: Pick<ReturnType<typeof createIdleRuntimeCleanup>, "setEnabled">,
): () => void {
  cleanup.setEnabled(store.get().idleRuntimeCleanup !== false);
  return store.onFieldChange("idleRuntimeCleanup", (value) => cleanup.setEnabled(value !== false));
}
