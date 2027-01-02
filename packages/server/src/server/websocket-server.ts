import { isIPv4 } from "node:net";
import { getHeapSpaceStatistics } from "node:v8";
import { SidebarStateStore, type SidebarStateChangedSnapshot } from "./sidebar-state/store.js";
import {
  AgentArchivedError,
  isAgentArchivedError,
  isWorkspaceArchivedError,
  WorkspaceArchivedError,
  type WorkspaceLifecycleLock,
} from "./workspace-lifecycle/lock.js";
import { cachedPreviewBrokerSupportsRetire } from "./preview-broker-status.js";
import { resolveBuildRevision, type BuildRevision } from "./build-revision.js";
import { dashboardScopedHistoryAvailable } from "./dashboard-scope-history.js";
import { bootstrapReviewFeatures } from "./execution-installation/coordinator-bootstrap-session.js";
import { serializeLegacyChecklistMessage } from "./agent/task-checklist/compatibility.js";
import { QueueAttachmentStore } from "./message-queue/attachments.js";
import { createAgentQueueDelivery } from "./message-queue/agent-delivery.js";
import { MessageQueueService } from "./message-queue/service.js";
import { MessageQueueStore } from "./message-queue/store.js";
import {
  CLAUDE_START_FAILURE,
  CODEX_START_FAILURE,
  ProviderLoginService,
} from "../services/provider-login/service.js";
import {
  ChunkedTransport,
  ChunkedTransportProtocolError,
} from "@getpaseo/protocol/chunked-transport";
import { type WorkspaceRuntimeStore } from "./workspace-runtime-store/index.js";
import {
  createAgentMessageDelivery,
  type AgentMessageDelivery,
} from "./agent/agent-messages/index.js";
import {
  type PromptDispatchDisposition,
  sendPreparedPromptToAgent,
  waitForAgentRunStartWithTimeout,
} from "./agent/agent-prompt.js";
import { ensureAgentLoaded } from "./agent/agent-loading.js";
import {
  OwnerCommandService,
  ownerCommandAccount,
  ownerCommandEnvOverrides,
} from "./owner-command/owner-command-service.js";
import { OwnerCommandLedger } from "./owner-command/owner-command-ledger.js";
import { createToolHosts } from "./agent/host-operations/index.js";
import { HOST_ROUTE_OPCODE } from "@getpaseo/protocol/binary-frames/index";
import { DaemonLinkEndpoint, VirtualHostSocket } from "./connected-hosts/index.js";
import { ConnectedHosts } from "./connected-hosts/index.js";
import { ExecutionNodeRegistry } from "./nodes/registry.js";
import { stat } from "node:fs/promises";
import type { CreationSnapshot } from "@getpaseo/protocol/messages";
import { CreationService } from "./creation/index.js";
import { MessageReceipts } from "./message-receipts/index.js";
import { type WebSocket, WebSocketServer } from "ws";
import type { IncomingMessage, Server as HTTPServer } from "http";
import { basename, join } from "path";
import { getHostName } from "./host-name.js";
import { randomUUID } from "node:crypto";
import { monitorEventLoopDelay } from "node:perf_hooks";
import type {
  AgentManager,
  AgentMetricsSnapshot,
  QuestionAskedCallback,
} from "./agent/agent-manager.js";
import { isQuotaAdmissionRefusal } from "./agent/agent-manager.js";
import { HELD_MESSAGE_REFUSAL, ImportHoldError } from "./agent/import-hold.js";
import { assertQuestionReviewDelivered } from "./agent/questions/escalation.js";
import {
  loadQuestionReminderSetting,
  reminderThreadsLine,
  remindWaitingQuestions,
} from "./agent/questions/reminder.js";
import { TranscriptTextIndex } from "./agent/transcript-search/transcript-text-index.js";
import { createTranscriptFileResolver } from "./agent/transcript-search/transcript-file-resolver.js";
import { isRestartHoldError } from "./agent/restart-hold.js";
import type { AgentStorage } from "./agent/agent-storage.js";
import type { DownloadTokenStore } from "./file-download/token-store.js";
import type { TerminalManager } from "../terminal/terminal-manager.js";
import type pino from "pino";
import type {
  PersistedWorkspaceRecord,
  ProjectRegistry,
  WorkspaceRegistry,
} from "./workspace-registry.js";
import { treeFolderIdForSpace } from "@getpaseo/protocol/sidebar-tree";
import type { ProjectUpdate } from "./workspace-reconciliation-service.js";
import type { ScheduleService } from "./schedule/service.js";
import type { GraphRunSummary } from "@getpaseo/protocol/graph-runs";
import type { GraphSummary } from "@getpaseo/protocol/graphs";
import type { PracticeControl } from "./factory/lean/practice/control.js";
import type { SessionWorktreeStorage } from "./session/worktree-storage-session.js";
import type { RunService } from "./runs/service.js";
import { openRunFeed } from "./runs/view/run-feed.js";
import type { ScheduleChangeEvent } from "./schedule/store.js";
import type { FinishedHelpers } from "./finished-helpers/service.js";
import type { CheckoutDiffManager, CheckoutDiffMetrics } from "./checkout-diff-manager.js";
import type { DaemonConfigStore, MutableDaemonConfig } from "./daemon-config-store.js";
import { isAccountOrderHoldError } from "./agent/account-order/hold-error.js";
import { automaticQueueItemId } from "./message-queue/automatic-items.js";
import { accountLabel } from "./agent/account-order/owner-send.js";
import {
  type ServerInfoStatusPayload,
  type ScriptStatusUpdateMessage,
  type SessionOutboundMessage,
  type WSHelloMessage,
  type WSInboundMessage,
  WSInboundMessageSchema,
  type ServerCapabilityState,
  type ServerCapabilities,
  type WSOutboundMessage,
  wrapSessionMessage,
} from "./messages.js";
import { asUint8Array, decodeBinaryFrame } from "@getpaseo/protocol/binary-frames/index";
import type { TerminalActivity } from "@getpaseo/protocol/terminal-activity";
import { MAX_WEBSOCKET_MESSAGE_BYTES } from "@getpaseo/protocol/websocket-message-limit";
import type { HostnamesConfig } from "./hostnames.js";
import { isHostnameAllowed } from "./hostnames.js";
import { isSharingRestrictedPrincipal } from "./authorization/service-restrictions.js";
import {
  PERSON_LIMITS,
  personIdOfPrincipal,
  SharingBudgets,
  SharingState,
  type SharingPrincipalBudget,
} from "./sharing/person-session-wiring.js";
import type { SharingConfig } from "./sharing/sharing-config.js";
import { createSharingRuntime, type SharingRuntime } from "./sharing/sharing-runtime.js";
import {
  Session,
  type SessionLifecycleIntent,
  type SessionOptions,
  type SessionRuntimeMetrics,
} from "./session.js";
import type { HubRelationshipManagement } from "./hub/relationship-controller.js";
import { WorkspaceSetupObservation } from "./workspace-setup-observation.js";
import { WorkspaceSetupRuntime } from "./workspace-setup-runtime.js";
import type { HubExecutionAgents } from "./hub/daemon-executions.js";
import type { AgentPromptInput, AgentProvider } from "./agent/agent-sdk-types.js";
import { ProviderSnapshotManager } from "./agent/provider-snapshot-manager.js";
import {
  createStoredAgentAvailability,
  type StoredAgentAvailability,
  type StoredAgentAvailabilityBatch,
} from "./agent/stored-agent-availability.js";
import { attachMutableProviderConfigOwner } from "./agent/mutable-provider-config-owner.js";
import type {
  WorkspaceGitRuntimeSnapshot,
  WorkspaceGitService,
  WorkspaceGitServiceMetrics,
} from "./workspace-git-service.js";
import type { GitCommandRuntimeMetricsSnapshot } from "../utils/git-command-runtime-metrics.js";
import { snapshotGitCommandRuntimeMetrics } from "../utils/run-git-command.js";
import { createPluginClientId, isPluginClientId } from "./plugins/plugin-session-identity.js";
import type { WorkspaceAutoName } from "./workspace-auto-name.js";
import { WorkspaceMatchSuggestions } from "./workspace-match-suggestions.js";
import { deriveProjectSlug } from "./workspace-git-metadata.js";
import {
  createPushNotifications,
  type PushNotifications,
  type PushNotificationSender,
} from "./push/index.js";
import {
  clipNotificationText,
  createWebPush,
  pushTopicFor,
  type WebPush,
} from "./push/web/index.js";
import type { ScriptHealthState } from "./script-health-monitor.js";
import type { ServiceProxySubsystem } from "./service-proxy.js";
import type { WorkspaceScriptRuntimeStore } from "./workspace-script-runtime-store.js";
import type { SpeechReadinessSnapshot, SpeechService } from "./speech/speech-runtime.js";
import type { VoiceCallerContext, VoiceSpeakHandler } from "./voice-types.js";
import {
  computeNotificationPlan,
  isPushEligibleAttentionReason,
  PRESENCE_THRESHOLD_MS,
  type ClientPresenceState,
} from "./agent-attention-policy.js";
import {
  buildAgentAttentionNotificationPayload,
  findLatestPermissionRequest,
} from "@getpaseo/protocol/agent-attention-notification";
import { createGitHubService } from "../services/github-service.js";
import type { ForgeService } from "../services/forge-service.js";
import {
  extractHttpBearerToken,
  extractWsBearerProtocol,
  extractWsBearerToken,
  isBearerTokenValidAsync,
  type DaemonAuthConfig,
} from "./auth.js";
import { resolveSessionAdmission } from "./session-admission-auth.js";
import {
  WebSocketRuntimeMetricsWindow,
  type PhysicalTrafficOutcome,
  type WebSocketRuntimeCounters,
  type WebSocketRuntimeDiagnosticSnapshot,
} from "./websocket/runtime-metrics.js";
import { ProviderUsageService } from "../services/quota-fetcher/service.js";
import type { ProviderQuotaObservationService } from "../services/quota-fetcher/governor-service.js";
import { ProviderResetService } from "../services/quota-fetcher/reset-service.js";
import type { AccountOrderStatus } from "@getpaseo/protocol/account-order";
import { ResetCreditStore } from "../services/quota-fetcher/reset-store.js";
import { getProcessMemoryDiagnostics, getProcessUptimeSeconds } from "./process-diagnostics.js";
import {
  CLIENT_SHUTDOWN_RPC_REASON,
  normalizeClientRestartRpcReason,
} from "./lifecycle-reasons.js";
import { CLIENT_CAPS } from "@getpaseo/protocol/client-capabilities";

import type { SecurityMode } from "@getpaseo/relay/e2ee";
import type { BrowserToolsBroker } from "./browser-tools/broker.js";
import type { DaemonRuntimeConfig } from "./session/daemon/daemon-session.js";
import { DirectorySyncService } from "./directory-sync/index.js";
import {
  OWNER_PERMISSIONS,
  type DaemonPermission,
  type SessionCredentialKind,
} from "./authorization/index.js";
import {
  ServicePrincipalError,
  ServicePrincipalStore,
  servicePrincipalSessionId,
} from "./authorization/service-principals.js";
import type { ServicePrincipalManagement } from "./session.js";
import type { AgentGrant } from "@getpaseo/protocol/messages";
import type { WorkspaceLabelService } from "./workspace-labels/index.js";
import {
  APPLICATION_SOCKET_LEASE_CHECK_INTERVAL_MS,
  ApplicationSocketLease,
  MAX_PHYSICAL_SOCKET_BUFFERED_BYTES,
  OutboundFrameQueue,
  outboundFrameByteLength,
  physicalSocketHasCapacity,
  sendBoundedPhysicalFrameOrWait,
  sendBoundedPhysicalFrame,
  type OutboundFramePriority,
} from "./websocket/physical-socket.js";

const WS_CLOSE_DAEMON_AUTH_FAILED = 4401;

export interface ExternalSocketMetadata {
  transport: "relay" | "hub";
  externalSessionKey?: string;
  relayConnectionId?: string;
  /** Negotiated endpoint security for relay-carried sockets. */
  securityMode?: SecurityMode;
  hubDaemonId?: string;
}

export interface SessionAdmission {
  principalId: string;
  permissions: readonly DaemonPermission[];
  credential?: SessionCredentialKind;
  /** Resource-scoped agent authority held by a service principal. */
  agentGrants?: readonly AgentGrant[];
  principalLabel?: string;
  /** When a service principal's token expires; its sessions end then. */
  expiresAt?: string | null;
  /** When a `person:` principal signed in. Without it the session can do nothing. */
  signedInAt?: Date;
  hubExecutionAgents?: HubExecutionAgents;
}

interface PendingConnection {
  connectionLogger: pino.Logger;
  helloTimeout: ReturnType<typeof setTimeout> | null;
  identity: WebSocketConnectionIdentity;
  admission: SessionAdmission | null;
  authenticating: boolean;
}

interface WebSocketConnectionIdentity {
  connectionId: string;
  transport: "direct" | "relay" | "hub";
  peer: "loopback" | "local_ipc" | "external";
  /** True only for a real direct loopback/IPC HTTP upgrade with no proxy forwarding headers. */
  directLocal: boolean;
  browserOrigin: boolean;
  host?: string;
  origin?: string;
  userAgent?: string;
  remoteAddress?: string;
  relayConnectionId?: string;
  securityMode?: SecurityMode;
  hubDaemonId?: string;
  clientId?: string;
  sessionId?: string;
  appVersion?: string;
}

/** The daemon's own store when it has one, so its quota checks and this service agree. */
function resetCreditsFor(wsConfig: WebSocketServerConfig, paseoHome: string): ResetCreditStore {
  return (
    wsConfig.resetCredits ?? new ResetCreditStore(join(paseoHome, "provider-reset-operations"))
  );
}

function ownerCommandLedgerFor(config: WebSocketServerConfig, paseoHome: string) {
  return config.ownerCommandLedger ?? new OwnerCommandLedger(paseoHome);
}

interface FactoryWithPractice {
  practice: PracticeControl | null;
}

interface WebSocketServerConfig {
  /** From `loadSharingConfig` at daemon start. Absent or null: sharing is off. */
  sharing?: SharingConfig | null;
  /** Loaded by the daemon before any thread is shown; a server built without one starts empty. */
  ownerCommandLedger?: OwnerCommandLedger;
  workspaceLock?: WorkspaceLifecycleLock;
  maintenanceRestart?: SessionOptions["maintenanceRestart"];
  /** The Host's `daemon.threadFolders` line. `false` withholds the capability; absent means on. */
  threadFolders?: boolean;
  /** Which threads are finished helpers, unless the Host turned that off. */
  finishedHelpers?: Pick<FinishedHelpers, "enabled" | "hiddenSince" | "stirred">;
  coordinatorBootstrap?: SessionOptions["coordinatorBootstrap"];
  allowedOrigins?: Set<string>;
  hostnames?: HostnamesConfig;
  getAllowedOrigins?: () => Set<string>;
  getHostnames?: () => HostnamesConfig | undefined;
  daemonStatusRpc?: boolean;
  relayConfig?: boolean;
  startPaused?: boolean;
  readAccountOrderStatus?: (model?: string) => Promise<AccountOrderStatus>;
  readProfileRouteFacts?: SessionOptions["readProfileRouteFacts"];
  /** Runs of saved graphs. Null while the Host's `daemon.graphRuns` line leaves them off. */
  graphRuns?: RunService | null;
  /** Null when Lean Factory could not open. Its practice mode is null while graph runs are off. */
  leanFactory?: FactoryWithPractice | null;
  /** Manual worktree storage inspection and owner-selected cleanup. */
  worktreeStorage?: SessionWorktreeStorage | null;
  /** A sign-in started from this daemon finished on the account. */
  onAccountConnected?: (providerId: string) => void;
  /** Loaded by the daemon, whose quota checks read the same resets. */
  resetCredits?: ResetCreditStore;
}

type WebSocketRuntimeMetrics = SessionRuntimeMetrics & CheckoutDiffMetrics;
interface GitRuntimeMetrics {
  commands: GitCommandRuntimeMetricsSnapshot;
  workspaceService: WorkspaceGitServiceMetrics;
}
type WebSocketRuntimeDiagnosticPayload = WebSocketRuntimeDiagnosticSnapshot<
  WebSocketRuntimeMetrics,
  AgentMetricsSnapshot,
  GitRuntimeMetrics
>;
type WebSocketRuntimeMetricsLogPayload = Omit<WebSocketRuntimeDiagnosticPayload, "collectedAt">;

type TerminalAttentionReason = "finished" | "needs_input";

function resolveTerminalAttentionReason(input: {
  attentionReason?: TerminalActivity["attentionReason"];
  previousState: "working" | "idle" | "attention" | null;
  state: "working" | "idle" | "attention" | null;
}): TerminalAttentionReason | null {
  if (input.attentionReason === "finished") return "finished";
  if (input.attentionReason === "needs_input") return "needs_input";
  if (input.state === "attention") return "needs_input";
  if (input.previousState === "working" && input.state === "idle") return "finished";
  return null;
}

function terminalAttentionTitle(reason: TerminalAttentionReason): string {
  return reason === "needs_input" ? "Terminal needs input" : "Terminal finished";
}

function createFallbackWorkspaceGitSnapshot(cwd: string): WorkspaceGitRuntimeSnapshot {
  return {
    cwd,
    git: {
      isGit: false,
      repoRoot: null,
      mainRepoRoot: null,
      currentBranch: null,
      remoteUrl: null,
      isPaseoOwnedWorktree: false,
      isDirty: null,
      baseRef: null,
      aheadBehind: null,
      upstreamRef: null,
      aheadOfOrigin: null,
      behindOfOrigin: null,
      hasRemote: false,
      diffStat: null,
    },
    forge: {
      featuresEnabled: false,
      authState: "no_remote",
      pullRequest: null,
      error: null,
    },
  };
}

function createFallbackWorkspaceGitService(): WorkspaceGitService {
  return {
    registerWorkspace: () => ({
      unsubscribe: () => {},
    }),
    onSnapshotUpdated: () => ({
      unsubscribe: () => {},
    }),
    getCheckout: async (cwd: string) => ({
      cwd,
      isGit: false,
      currentBranch: null,
      remoteUrl: null,
      worktreeRoot: null,
      isPaseoOwnedWorktree: false,
      mainRepoRoot: null,
    }),
    getSnapshot: async (cwd: string) => createFallbackWorkspaceGitSnapshot(cwd),
    resolveForge: async () => null,
    getCheckoutDiff: async () => ({ diff: "" }),
    validateBranchRef: async () => ({ kind: "not-found" }),
    hasLocalBranch: async () => false,
    suggestBranchesForCwd: async () => [],
    listStashes: async () => [],
    listWorktrees: async () => [],
    invalidateWorktrees: () => {},
    getProjectSlug: async (cwd: string) => {
      const snapshot = createFallbackWorkspaceGitSnapshot(cwd);
      return deriveProjectSlug(cwd, snapshot.git.isGit ? snapshot.git.remoteUrl : null);
    },
    resolveRepoRoot: async (cwd: string) => cwd,
    resolveDefaultBranch: async () => "main",
    resolveRepoRemoteUrl: async () => null,
    refresh: async () => {},
    requestWorkingTreeWatch: async () => ({
      repoRoot: null,
      unsubscribe: () => {},
    }),
    scheduleRefreshForCwd: () => {},
    onWorkspaceStateMayHaveChanged: () => {},
    invalidateForge: () => {},
    getMetrics: () => ({
      workspaceTargetCount: 0,
      workspaceListenerCount: 0,
      repositoryTargetCount: 0,
      repositoryWorkspaceLinkCount: 0,
      workingTreeWatchTargetCount: 0,
      workingTreeWatchListenerCount: 0,
      workspaceObservationSetupInFlightCount: 0,
      workingTreeWatchSetupInFlightCount: 0,
      workspaceRefreshInFlightCount: 0,
      workspaceRefreshQueuedCount: 0,
      workspaceRefreshAdmissionActiveCount: 0,
      workspaceRefreshAdmissionPendingCount: 0,
      workspaceObservationSetupAdmissionActiveCount: 0,
      workspaceObservationSetupAdmissionPendingCount: 0,
      fetchInFlightCount: 0,
      snapshotUpdatedListenerCount: 0,
      watcherErrorCallbackCount: 0,
      fileObserver: {
        activeObservationCount: 0,
        nativeHandleCount: 0,
        nativeTrackedFileCount: 0,
        pendingEventCount: 0,
        pendingReconciliationWorkCount: 0,
        pendingClassificationCount: 0,
        reconciliationInFlightCount: 0,
        reconciliationCount: 0,
        scopedReconciliationCount: 0,
        fullReconciliationCount: 0,
        reconciliationFailureCount: 0,
        observerFailureCount: 0,
        directoryLimitFailureCount: 0,
        nativeEventCount: 0,
        nativeChangeEventCount: 0,
        nativeRenameEventCount: 0,
        nativePathlessEventCount: 0,
        nativeClassificationCount: 0,
        nativeShallowScanCount: 0,
        lastReconciliationDurationMs: 0,
        maxReconciliationDurationMs: 0,
      },
    }),
    dispose: async () => {},
  };
}

function createNoopProjectRegistry(): ProjectRegistry {
  return {
    initialize: async () => {},
    existsOnDisk: async () => true,
    list: async () => [],
    get: async () => null,
    getOrCreateActiveByRoot: async (input) => ({
      projectId: "prj_noop",
      rootPath: input.rootPath,
      kind: input.kind,
      displayName: input.displayName,
      projectKey: input.projectKey ?? null,
      customName: null,
      customIconRevision: null,
      createdAt: input.timestamp,
      updatedAt: input.timestamp,
      archivedAt: null,
    }),
    upsert: async () => {},
    update: async () => null,
    archive: async () => {},
    remove: async () => {},
  };
}

/**
 * Built once per server from dependencies it already holds, so every connection shares one
 * suggestion cache instead of asking the model again per device.
 */
function createWorkspaceMatchSuggestions(deps: {
  agentManager: AgentManager;
  agentStorage: AgentStorage;
  workspaceRegistry: WorkspaceRegistry;
  projectRegistry: ProjectRegistry;
  providerSnapshotManager: ProviderSnapshotManager;
  daemonConfigStore: DaemonConfigStore;
  logger: pino.Logger;
}): WorkspaceMatchSuggestions {
  return new WorkspaceMatchSuggestions({
    agentManager: deps.agentManager,
    agentStorage: deps.agentStorage,
    workspaceRegistry: deps.workspaceRegistry,
    projectRegistry: deps.projectRegistry,
    providerSnapshotManager: deps.providerSnapshotManager,
    readDaemonConfig: () => ({
      metadataGeneration: deps.daemonConfigStore.get().metadataGeneration,
    }),
    logger: deps.logger,
  });
}

function createNoopWorkspaceRegistry(): WorkspaceRegistry {
  return {
    initialize: async () => {},
    existsOnDisk: async () => true,
    list: async () => [],
    get: async () => null,
    update: async () => null,
    upsert: async () => {},
    archive: async () => false,
    remove: async () => {},
  };
}

function toServerCapabilityState(params: {
  state: SpeechReadinessSnapshot["dictation"];
  reason: string;
}): ServerCapabilityState {
  const { state, reason } = params;
  return {
    enabled: state.enabled,
    reason,
  };
}

function resolveCapabilityReason(params: {
  state: SpeechReadinessSnapshot["dictation"];
  readiness: SpeechReadinessSnapshot;
}): string {
  const { state, readiness } = params;
  if (state.available) {
    return "";
  }

  if (readiness.voiceFeature.reasonCode === "model_download_in_progress") {
    const baseMessage = readiness.voiceFeature.message.trim();
    if (baseMessage.includes("Try again in a few minutes")) {
      return baseMessage;
    }
    return `${baseMessage} Try again in a few minutes.`;
  }

  return state.message;
}

function buildServerCapabilities(params: {
  readiness: SpeechReadinessSnapshot | null;
}): ServerCapabilities | undefined {
  const readiness = params.readiness;
  if (!readiness) {
    return undefined;
  }
  return {
    voice: {
      dictation: toServerCapabilityState({
        state: readiness.dictation,
        reason: resolveCapabilityReason({
          state: readiness.dictation,
          readiness,
        }),
      }),
      voice: toServerCapabilityState({
        state: readiness.realtimeVoice,
        reason: resolveCapabilityReason({
          state: readiness.realtimeVoice,
          readiness,
        }),
      }),
    },
  };
}

function areServerCapabilitiesEqual(
  current: ServerCapabilities | undefined,
  next: ServerCapabilities | undefined,
): boolean {
  return JSON.stringify(current ?? null) === JSON.stringify(next ?? null);
}

type InboundFrameData = Buffer | ArrayBuffer | Buffer[] | string;

// The first byte of a chunked transport frame (OPCODE in the protocol package's
// chunked-transport.ts, which does not export it).
const CHUNK_FRAME_OPCODE = 0x31;

/** A frame's size without copying it. */
function inboundFrameBytes(data: InboundFrameData): number {
  if (typeof data === "string") return Buffer.byteLength(data, "utf8");
  if (Array.isArray(data)) return data.reduce((total, part) => total + part.byteLength, 0);
  return data.byteLength;
}

/** True for a chunked transport frame, read from the first byte the way the transport does. */
function isChunkFrame(data: InboundFrameData): boolean {
  if (typeof data === "string") return false;
  const first = Array.isArray(data) ? data.find((part) => part.byteLength > 0) : data;
  if (!first) return false;
  const bytes = Buffer.isBuffer(first) ? first : new Uint8Array(first);
  return bytes[0] === CHUNK_FRAME_OPCODE;
}

function bufferFromWsData(data: InboundFrameData): Buffer {
  if (typeof data === "string") return Buffer.from(data, "utf8");
  if (Array.isArray(data)) {
    return Buffer.concat(
      data.map((item) => (Buffer.isBuffer(item) ? item : Buffer.from(item as ArrayBuffer))),
    );
  }
  if (Buffer.isBuffer(data)) return data;
  return Buffer.from(data);
}

export interface WebSocketLike {
  maxFrameBytes?: number;
  readyState: number;
  bufferedAmount?: number;
  send: (
    data: string | Uint8Array | ArrayBuffer,
    callback?: (error?: Error) => void,
  ) => void | Promise<void>;
  close: (code?: number, reason?: string) => void;
  terminate?: () => void;
  on: (event: "message" | "close" | "error", listener: (...args: unknown[]) => void) => void;
  once: (event: "close" | "error", listener: (...args: unknown[]) => void) => void;
}

interface SessionConnectionBase {
  hubExecutionAgents?: HubExecutionAgents;
  permissionCeiling?: readonly DaemonPermission[];
  session: Session;
  principalId: string;
  sessionKey: string;
  clientId: string;
  clientType?: WSHelloMessage["clientType"];
  appVersion: string | null;
  clientCapabilities: Record<string, unknown> | null;
  connectionLogger: pino.Logger;
  sockets: Set<WebSocketLike>;
}

interface ReconnectableSessionConnection extends SessionConnectionBase {
  lifecycle: "reconnectable";
  externalDisconnectCleanupTimeout: ReturnType<typeof setTimeout> | null;
}

interface PluginSessionConnection extends SessionConnectionBase {
  lifecycle: "ephemeral-plugin";
  pluginId: string;
}

type SessionConnection = ReconnectableSessionConnection | PluginSessionConnection;

interface SocketSessionOptions {
  principalId?: string | null;
  signedInAt?: Date;
  clientType?: WSHelloMessage["clientType"];
  sourceId?: string;
  clientId: string;
  appVersion: string | null;
  clientCapabilities: Record<string, unknown> | null;
  permissions: readonly DaemonPermission[];
  connectionLogger: pino.Logger;
  onMessage: (message: SessionOutboundMessage) => void;
  onMessageToSource?: (source: object, message: SessionOutboundMessage) => void | Promise<void>;
  onBinaryMessage?: (frame: Uint8Array) => void;
  onBinaryMessageToSource?: (source: object, frame: Uint8Array) => Promise<void>;
  getTransportBufferedAmount?: (source?: object) => number | null;
  onLifecycleIntent?: (intent: SessionLifecycleIntent) => void;
  hubExecutionAgents?: HubExecutionAgents;
  hubRelationships?: HubRelationshipManagement;
  servicePrincipals?: ServicePrincipalManagement;
  agentGrants?: readonly AgentGrant[];
  principalLabel?: string;
}

interface ClosePhysicalSocketParams {
  ws: WebSocketLike;
  logMessage: string;
  logFields?: Record<string, unknown>;
}

const SLOW_REQUEST_THRESHOLD_MS = 500;
export const EXTERNAL_SESSION_DISCONNECT_GRACE_MS = 90_000;
// Owner interactive app sessions (mobile PWA / browser) stay resumable across typical 10-30
// minute pocket or lid-close absences so returns land as `resumed: true` instead of rebuilding
// session state from scratch.
export const OWNER_INTERACTIVE_DISCONNECT_GRACE_MS = 30 * 60_000;

export function resolveDisconnectGraceMs(params: {
  principalId: string;
  clientType?: WSHelloMessage["clientType"];
}): number {
  if (
    !isSharingRestrictedPrincipal(params.principalId) &&
    !params.principalId.startsWith("service:") &&
    (params.clientType === "mobile" || params.clientType === "browser")
  ) {
    return OWNER_INTERACTIVE_DISCONNECT_GRACE_MS;
  }
  return EXTERNAL_SESSION_DISCONNECT_GRACE_MS;
}
const HELLO_TIMEOUT_MS = 15_000;
const WS_CLOSE_HELLO_TIMEOUT = 4001;
const WS_CLOSE_INVALID_HELLO = 4002;
const WS_CLOSE_INCOMPATIBLE_PROTOCOL = 4003;
const WS_CLOSE_SERVER_SHUTDOWN = 1001;
/** A peer that never answers the close frame would otherwise hold shutdown for ws's 30 s timeout. */
export const WS_SHUTDOWN_CLOSE_TIMEOUT_MS = 1_000;
const WS_PROTOCOL_VERSION = 1;
const WS_RUNTIME_METRICS_FLUSH_MS = 30_000;
/** How often stored questions are checked for the 30-minute reminder. */
const QUESTION_REMINDER_CHECK_MS = 60_000;
const OWNER_SESSION_ADMISSION: SessionAdmission = {
  principalId: "owner",
  permissions: OWNER_PERMISSIONS,
};

/**
 * Closes with the shutdown code so clients can tell a restart from a lost network, and drops a
 * peer that does not complete the close handshake in time: a stalled close kept the old worker,
 * and with it the replacement, waiting.
 */
function closeForShutdown(ws: WebSocketLike): Promise<void> {
  // WebSocket.CLOSED = 3
  if (ws.readyState === 3) return Promise.resolve();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const closed = new Promise<void>((resolve) => {
    ws.once("close", () => resolve());
    ws.close(WS_CLOSE_SERVER_SHUTDOWN, "Server shutting down");
  });
  const expired = new Promise<void>((resolve) => {
    timer = setTimeout(() => {
      ws.terminate?.();
      resolve();
    }, WS_SHUTDOWN_CLOSE_TIMEOUT_MS);
  });
  return Promise.race([closed, expired]).finally(() => clearTimeout(timer));
}

/** Only owner sends follow the account order, so only they are ever held into the queue. */
function agentMessageDisposition(
  disposition: PromptDispatchDisposition | "queued" | "deferred",
): PromptDispatchDisposition | "deferred" {
  if (disposition === "queued") throw new Error("An agent message was held unexpectedly.");
  return disposition;
}

/**
 * A message whose recipient's connection is at its owner's floor reached no provider. A floor can
 * last days, so its text goes to the recipient's saved queue, which survives a restart and sends
 * it once the order moves the thread on or the limit resets. What the queue cannot carry waits in
 * memory and is tried again. Any other failure stays a failure.
 */
function keptAtFloor(
  messageQueue: Pick<MessageQueueService, "queueFollowedMessage">,
  batch: {
    recipientId: string;
    prompt: AgentPromptInput;
    lastAttempt: boolean;
    onDispatch?: (disposition: PromptDispatchDisposition, acceptanceToken?: unknown) => void;
  },
  logger: Pick<pino.Logger, "warn">,
) {
  return async (
    error: unknown,
  ): Promise<
    | { disposition: "deferred"; skipped?: true }
    | { savedInQueue: Promise<boolean>; takeAcceptanceToken?: () => unknown }
  > => {
    if (!isAccountOrderHoldError(error) || error.billingCause !== "floor") throw error;
    if (typeof batch.prompt === "string") {
      try {
        let initialToken: unknown;
        const { savedInQueue } = await messageQueue.queueFollowedMessage(
          batch.recipientId,
          automaticQueueItemId(),
          batch.prompt,
          batch.onDispatch
            ? {
                onAccepted: (token) => {
                  initialToken = token;
                },
                onRetryAccepted: (token) => batch.onDispatch?.("turn_started", token),
              }
            : undefined,
        );
        return {
          savedInQueue,
          takeAcceptanceToken: () => {
            const token = initialToken;
            initialToken = undefined;
            return token;
          },
        };
      } catch (saveError) {
        logger.warn(
          { err: saveError, agentId: batch.recipientId },
          "A message held at an account floor could not be saved in the queue",
        );
      }
    }
    if (batch.lastAttempt) throw error;
    return { disposition: "deferred" };
  };
}

export class MissingDaemonVersionError extends Error {
  constructor() {
    super("VoiceAssistantWebSocketServer requires a non-empty daemonVersion.");
    this.name = "MissingDaemonVersionError";
  }
}

interface RequiredWebSocketServices {
  scheduleService: ScheduleService;
  checkoutDiffManager: CheckoutDiffManager;
}

function requireWebSocketServices(params: {
  scheduleService?: ScheduleService;
  checkoutDiffManager?: CheckoutDiffManager;
}): RequiredWebSocketServices {
  const { scheduleService, checkoutDiffManager } = params;
  if (!scheduleService) {
    throw new Error("VoiceAssistantWebSocketServer requires a schedule service.");
  }
  if (!checkoutDiffManager) {
    throw new Error("VoiceAssistantWebSocketServer requires a checkout diff manager.");
  }
  return { scheduleService, checkoutDiffManager };
}

/**
 * WebSocket server that only accepts sockets + parses/forwards messages to the session layer.
 */
function requireDaemonVersion(version: string | undefined): string {
  if (typeof version !== "string" || version.trim().length === 0)
    throw new MissingDaemonVersionError();
  return version.trim();
}

export class VoiceAssistantWebSocketServer {
  private readonly logger: pino.Logger;
  private readonly wss: WebSocketServer;
  private readonly hostLinks = new Map<WebSocketLike, DaemonLinkEndpoint>();
  private readonly pendingConnections: Map<WebSocketLike, PendingConnection> = new Map();
  private readonly sessions: Map<WebSocketLike, SessionConnection> = new Map();
  private readonly socketIdentities: Map<WebSocketLike, WebSocketConnectionIdentity> = new Map();
  private readonly externalSessionsByKey: Map<string, ReconnectableSessionConnection> = new Map();
  private readonly pluginSocketIds = new WeakMap<WebSocketLike, string>();
  private readonly pluginSocketCleanup = new WeakMap<WebSocketLike, () => void>();
  private readonly serverId: string;
  private readonly daemonVersion: string;
  // Read once at startup; a client that connects first sees no build, as on older daemons.
  private buildRevision: BuildRevision | null = null;
  private readonly daemonRuntimeConfig: DaemonRuntimeConfig | undefined;
  private readonly agentManager: AgentManager;
  /** Shared across sessions: one copy of a session's message text serves every connected client. */
  private readonly transcriptTextIndex: TranscriptTextIndex;
  private readonly messageQueue: MessageQueueService;
  private readonly queueAttachments: QueueAttachmentStore;
  private unsubscribeQueueEvents: (() => void) | null = null;
  private readonly agentStorage: AgentStorage;
  private readonly messageReceipts: MessageReceipts;
  readonly agentMessages: AgentMessageDelivery;
  readonly ownerCommands: OwnerCommandService;
  private readonly creationService: CreationService;
  private readonly projectRegistry: ProjectRegistry;
  private readonly workspaceRegistry: WorkspaceRegistry;
  private readonly workspaceLabelService: WorkspaceLabelService | null;
  private readonly scheduleService: ScheduleService;
  private readonly checkoutDiffManager: CheckoutDiffManager;
  private readonly github: ForgeService;
  private readonly workspaceGitService: WorkspaceGitService;
  private readonly workspaceAutoName: WorkspaceAutoName;
  private readonly downloadTokenStore: DownloadTokenStore;
  private readonly sidebarState: SidebarStateStore;
  private readonly workspaceLock: WorkspaceLifecycleLock | undefined;
  private readonly paseoHome: string;
  private readonly connectedHosts: ConnectedHosts;
  readonly executionNodes: ExecutionNodeRegistry;
  private readonly servicePrincipals: ServicePrincipalStore;
  /**
   * The daemon's one sharing state and store. Whatever admits people must use this
   * store and no other. Created with this server, which the daemon builds once, after
   * its supervisor took the process lock; it reads nothing until a person session exists.
   */
  readonly sharing: SharingState;
  // Null unless the owner switched sharing on (sharing/sharing-config.ts).
  private readonly sharingRuntime: SharingRuntime | null;
  // The purpose-built server_info written to a sharing principal's socket at hello.
  private readonly sharingHandshakes = new WeakSet<object>();
  private readonly sharingBudgets = new SharingBudgets();
  // Present only for a sharing principal's socket, from the moment it is attached, and
  // shared by all of that principal's sockets; absent means unlimited.
  private readonly sharingSocketBudgets = new WeakMap<WebSocketLike, SharingPrincipalBudget>();
  private readonly personSessionReleases = new WeakMap<SessionConnection, () => void>();
  private readonly servicePrincipalManagement: ServicePrincipalManagement;

  toolHosts() {
    return createToolHosts(this.connectedHosts);
  }
  private readonly passwordHash: string | undefined;
  private readonly credentialSource: DaemonAuthConfig | undefined;
  private readonly worktreesRoot: string | undefined;
  private readonly daemonConfigStore: DaemonConfigStore;
  private readonly pushNotifications: PushNotifications;
  private readonly webPush: WebPush | null;
  private readonly pushNotificationSender: PushNotificationSender;
  sendPushNotification(payload: Parameters<PushNotificationSender["send"]>[0]): Promise<void> {
    return this.pushNotificationSender.send(payload);
  }
  private readonly mcpBaseUrl: string | null;
  private speech!: SpeechService | null;
  private terminalManager!: TerminalManager | null;
  private serviceProxy!: ServiceProxySubsystem | null;
  private scriptRuntimeStore!: WorkspaceScriptRuntimeStore | null;
  private getDaemonTcpPort!: (() => number | null) | null;
  private getDaemonTcpHost!: (() => string | null) | null;
  private serviceProxyPublicBaseUrl!: string | null;
  private resolveScriptHealth!: ((hostname: string) => ScriptHealthState | null) | null;
  private dictation!: {
    finalTimeoutMs?: number;
  } | null;
  private readonly voiceSpeakHandlers = new Map<string, VoiceSpeakHandler>();
  private readonly voiceCallerContexts = new Map<string, VoiceCallerContext>();
  private readonly workspaceSetupObservation = new WorkspaceSetupObservation();
  private readonly workspaceSetupRuntime: WorkspaceSetupRuntime;
  private readonly providerSnapshotManager: ProviderSnapshotManager;
  private readonly storedAgentAvailability: StoredAgentAvailability;
  /** Related-workspace suggestions, shared by every connection so its cache is daemon-wide. */
  private workspaceMatchSuggestionsInstance: WorkspaceMatchSuggestions | null = null;
  private onLifecycleIntent!: ((intent: SessionLifecycleIntent) => void) | null;
  private onBranchChanged!:
    | ((workspaceId: string, oldBranch: string | null, newBranch: string | null) => void)
    | null;
  private serverCapabilities: ServerCapabilities | undefined;
  private readonly coordinatorBootstrap: SessionOptions["coordinatorBootstrap"];
  private readonly maintenanceRestart: SessionOptions["maintenanceRestart"];
  private readonly threadFoldersConfigured: boolean;
  private readonly finishedHelpers: WebSocketServerConfig["finishedHelpers"];
  private readonly readAccountOrderStatus:
    | ((model?: string) => Promise<AccountOrderStatus>)
    | undefined;
  private readonly readProfileRouteFacts: SessionOptions["readProfileRouteFacts"];
  private readonly runtimeMetrics = new WebSocketRuntimeMetricsWindow();
  private lastRuntimeMetricsSnapshot: WebSocketRuntimeDiagnosticPayload | null = null;
  private runtimeMetricsInterval: ReturnType<typeof setInterval> | null = null;
  private applicationSocketLeaseInterval: ReturnType<typeof setInterval> | null = null;
  private questionReminderInterval: ReturnType<typeof setInterval> | null = null;
  private questionReminderPass: Promise<void> | null = null;
  private questionReminderUnreadable = false;
  private readonly applicationSocketLease = new ApplicationSocketLease<WebSocketLike>();
  private eventLoopDelayMonitor: ReturnType<typeof monitorEventLoopDelay> | null = null;
  private unsubscribeSpeechReadiness: (() => void) | null = null;
  private unsubscribeBootstrapAvailability: (() => void) | null = null;
  private unsubscribeLeanAvailability: (() => void) | null = null;
  private unsubscribeDaemonConfigChange: (() => void) | null = null;
  private readonly providerUsageService: ProviderUsageService;
  private readonly providerLoginService: ProviderLoginService;
  private readonly providerResetService: ProviderResetService;
  private unsubscribeTerminalActivity: (() => void) | null = null;
  private unsubscribeScheduleChanges: (() => void) | null = null;
  private readonly graphRuns: RunService | null | undefined;
  private readonly leanFactory: FactoryWithPractice | null | undefined;
  private readonly worktreeStorage: SessionWorktreeStorage | null | undefined;
  private readonly closeRunFeed: (() => void) | undefined;
  private readonly browserToolsBroker: BrowserToolsBroker | null;
  private readonly hubRelationships: HubRelationshipManagement | null;
  private connectionLifecycle: "starting" | "accepting" | "stopping" = "accepting";
  private readonly advertiseDaemonStatusRpc: boolean;
  private readonly advertiseRelayConfig: boolean;
  private readonly directorySync = new DirectorySyncService();
  private readonly pluginRuntime: SessionOptions["pluginRuntime"];
  private readonly orchestrationSkills: SessionOptions["orchestrationSkills"];

  private async validateCompletedCreation(snapshot: CreationSnapshot): Promise<void> {
    if (snapshot.workspace && snapshot.kind === "workspace") {
      const workspace = await this.workspaceRegistry.get(snapshot.workspace.id);
      if (!workspace) throw new Error("Previously created workspace no longer exists");
      const directory = await stat(workspace.cwd).catch(() => null);
      if (!directory?.isDirectory())
        throw Object.assign(new Error(`Directory not found: ${workspace.cwd}`), {
          code: "directory_not_found",
        });
    }
    if (
      snapshot.agentId &&
      !this.agentManager.getAgent(snapshot.agentId) &&
      !(await this.agentStorage.get(snapshot.agentId))
    ) {
      throw new Error("Previously created agent no longer exists");
    }
  }

  constructor(
    server: HTTPServer,
    logger: pino.Logger,
    serverId: string,
    agentManager: AgentManager,
    agentStorage: AgentStorage,
    downloadTokenStore: DownloadTokenStore,
    paseoHome: string,
    daemonConfigStore: DaemonConfigStore,
    mcpBaseUrl: string | null,
    wsConfig: WebSocketServerConfig,
    workspaceAutoName: WorkspaceAutoName,
    private readonly workspaceRuntimeStore: WorkspaceRuntimeStore,
    auth?: DaemonAuthConfig,
    speech?: SpeechService | null,
    terminalManager?: TerminalManager | null,
    dictation?: {
      finalTimeoutMs?: number;
    },
    daemonVersion?: string,
    onLifecycleIntent?: (intent: SessionLifecycleIntent) => void,
    projectRegistry?: ProjectRegistry,
    workspaceRegistry?: WorkspaceRegistry,
    scheduleService?: ScheduleService,
    checkoutDiffManager?: CheckoutDiffManager,
    serviceProxy?: ServiceProxySubsystem | null,
    scriptRuntimeStore?: WorkspaceScriptRuntimeStore | null,
    onBranchChanged?: (
      workspaceId: string,
      oldBranch: string | null,
      newBranch: string | null,
    ) => void,
    getDaemonTcpPort?: () => number | null,
    getDaemonTcpHost?: () => string | null,
    resolveScriptHealth?: (hostname: string) => ScriptHealthState | null,
    workspaceGitService?: WorkspaceGitService,
    github?: ForgeService,
    pushNotificationSender?: PushNotificationSender,
    providerSnapshotManager?: ProviderSnapshotManager,
    daemonRuntimeConfig?: DaemonRuntimeConfig,
    serviceProxyPublicBaseUrl?: string | null,
    browserToolsBroker?: BrowserToolsBroker | null,
    hubRelationships?: HubRelationshipManagement | null,
    workspaceSetupRuntime: WorkspaceSetupRuntime = new WorkspaceSetupRuntime(),
    pluginRuntime?: SessionOptions["pluginRuntime"],
    orchestrationSkills?: SessionOptions["orchestrationSkills"],
    workspaceLabelService?: WorkspaceLabelService,
    providerUsageService?: ProviderUsageService,
    private readonly providerQuotaObservationService?: Pick<
      ProviderQuotaObservationService,
      "read"
    >,
  ) {
    this.logger = logger.child({ module: "websocket-server" });
    this.workspaceSetupRuntime = workspaceSetupRuntime;
    this.workspaceLock = wsConfig.workspaceLock;
    this.coordinatorBootstrap = wsConfig.coordinatorBootstrap;
    this.maintenanceRestart = wsConfig.maintenanceRestart;
    this.threadFoldersConfigured = wsConfig.threadFolders !== false;
    this.finishedHelpers = wsConfig.finishedHelpers;
    this.readAccountOrderStatus = wsConfig.readAccountOrderStatus;
    this.readProfileRouteFacts = wsConfig.readProfileRouteFacts;
    this.graphRuns = wsConfig.graphRuns;
    this.leanFactory = wsConfig.leanFactory;
    this.worktreeStorage = wsConfig.worktreeStorage;
    this.closeRunFeed = this.followGraphRuns();
    this.advertiseDaemonStatusRpc = wsConfig.daemonStatusRpc !== false;
    this.advertiseRelayConfig = wsConfig.relayConfig !== false;
    this.connectionLifecycle = wsConfig.startPaused === true ? "starting" : "accepting";
    this.serverId = serverId;
    this.daemonVersion = requireDaemonVersion(daemonVersion);
    void resolveBuildRevision().then((revision) => {
      this.buildRevision = revision;
      return undefined;
    });
    this.credentialSource = auth;
    this.daemonRuntimeConfig = daemonRuntimeConfig;
    this.browserToolsBroker = browserToolsBroker ?? null;
    this.hubRelationships = hubRelationships ?? null;
    this.pluginRuntime = pluginRuntime;
    this.orchestrationSkills = orchestrationSkills;
    this.agentManager = agentManager;
    this.transcriptTextIndex = new TranscriptTextIndex({
      resolve: createTranscriptFileResolver({
        providerFamily: (provider) => this.agentManager.providerFamily(provider),
        providerConfiguredEnv: (provider) => this.agentManager.providerConfiguredEnv(provider),
      }),
      onError: (err, context) => {
        this.logger.debug({ err, ...context }, "Failed to read a session transcript for search");
      },
    });
    this.queueAttachments = new QueueAttachmentStore(paseoHome);
    this.messageQueue = new MessageQueueService(
      new MessageQueueStore(join(paseoHome, "message-queues")),
      this.queueAttachments,
    );
    this.messageQueue.onQueuedCountChanged((agentId) => this.finishedHelpers?.stirred(agentId));
    this.agentStorage = agentStorage;
    const ownerCommandLedger = ownerCommandLedgerFor(wsConfig, paseoHome);
    agentManager.setOwnerCommandRecords(ownerCommandLedger);
    this.agentMessages = createAgentMessageDelivery({
      dispatch: async (batch) => {
        // A turn on a signed-out account would only fail, so messages already accepted for it
        // wait and are tried again. A batch carrying the owner's own command still goes: an
        // owner send is never held, and one completing is how the account proves it is back.
        if (batch.ownerCommandIds.length === 0) {
          // Nothing retries once the daemon is stopping, so the sender gets the refusal now.
          if (batch.lastAttempt) agentManager.assertAgentAccountSignedIn(batch.recipientId);
          else if (agentManager.isAgentAccountSignedOut(batch.recipientId)) return "deferred";
        }
        // Owner messages go first at a turn boundary. Without this, a coordinator with busy
        // children starts a new turn for every child message and its owner queue, which only
        // delivers to an idle thread, can wait for hours. A batch yields once, then goes next.
        if (
          batch.yieldToOwner &&
          !batch.yieldedToOwner &&
          this.atTurnBoundary(batch.recipientId) &&
          (await this.messageQueue.hasPendingItems(batch.recipientId))
        )
          return "yield_to_owner";
        const sent = await sendPreparedPromptToAgent({
          agentManager,
          agentStorage,
          agentId: batch.recipientId,
          prompt: batch.prompt,
          activeTurnBehavior: batch.activeTurnBehavior,
          sessionMode: batch.sessionMode,
          clearPendingPermissions: batch.clearPendingPermissions,
          unarchive: batch.unarchive,
          deferWhenBusy: batch.deferWhenBusy,
          runOptions: {
            clientMessageId: batch.messageIds[0],
            // The only place a delivery permit is made: this batch came from the daemon's
            // own queue, and its owner command sources were set by the daemon's own service.
            ...(batch.ownerCommandIds.length > 0
              ? {
                  ownerCommandDelivery: ownerCommandLedger.permitDelivery(
                    batch.recipientId,
                    batch.ownerCommandIds,
                    batch.onOwnerCommandSettled,
                  ),
                }
              : {}),
          },
          onDispatch: batch.onDispatch,
          onSteerTaken: batch.onSteerTaken,
          logger: this.logger,
        }).catch(keptAtFloor(this.messageQueue, batch, this.logger));
        if ("savedInQueue" in sent) return sent;
        const { skipped } = sent;
        const disposition = agentMessageDisposition(sent.disposition);
        if (skipped && batch.hasAgentMessages) {
          const storedTarget = await agentStorage.get(batch.recipientId);
          if (storedTarget?.archivedAt) {
            if (storedTarget.workspaceId && workspaceRegistry) {
              const targetWorkspace = await workspaceRegistry.get(storedTarget.workspaceId);
              if (!targetWorkspace || targetWorkspace.archivedAt) {
                throw new WorkspaceArchivedError(storedTarget.workspaceId, batch.recipientId);
              }
            }
            throw new AgentArchivedError(batch.recipientId);
          }
        }
        assertQuestionReviewDelivered(batch, skipped);
        if (disposition === "turn_started" && !skipped)
          await waitForAgentRunStartWithTimeout(agentManager, batch.recipientId);
        return disposition;
      },
      admit: (recipientId, source) => {
        // A held thread refuses another thread's message before anything is prepared; its owner
        // sees who sent it and how often, never the message.
        const held =
          agentManager.getAgent(recipientId)?.config.importHold ??
          agentStorage.getLoadedRecord(recipientId)?.config?.importHold;
        if (held) {
          if (source.kind === "agent-message") {
            void agentManager
              .noteHeldRefusal(recipientId, {
                kind: "thread",
                id: source.agentId,
                from: source.title ?? "",
              })
              .catch((error: unknown) => {
                this.logger.warn(
                  { err: error, agentId: recipientId },
                  "A held refusal was not counted",
                );
              });
          }
          throw new ImportHoldError(HELD_MESSAGE_REFUSAL);
        }
        agentManager.assertNoQuotaLatch(recipientId);
        agentManager.assertAgentAccountSignedIn(recipientId);
      },
      isRefusal: (error) =>
        error instanceof ImportHoldError ||
        isQuotaAdmissionRefusal(error) ||
        isWorkspaceArchivedError(error) ||
        isAgentArchivedError(error),
      onError: (err, batch) =>
        isRestartHoldError(err)
          ? this.logger.info(
              { agentId: batch.recipientId, messageIds: batch.messageIds },
              "Agent message waits for the restart hold to end",
            )
          : this.logger.error(
              { err, agentId: batch.recipientId, messageIds: batch.messageIds },
              "Agent message batch dispatch failed",
            ),
    });
    this.ownerCommands = new OwnerCommandService({
      ledger: ownerCommandLedger,
      threadRecord: (agentId) =>
        agentManager.getAgent(agentId)?.internal ? null : agentStorage.getLoadedRecord(agentId),
      resolveCwd: async (agentId) =>
        (await ensureAgentLoaded(agentId, { agentManager, agentStorage, logger: this.logger })).cwd,
      appendTimelineItem: (agentId, item) => agentManager.appendTimelineItem(agentId, item),
      appendFinalTimelineItem: async (agentId, item) => {
        if (!agentManager.getAgent(agentId)) {
          await ensureAgentLoaded(agentId, { agentManager, agentStorage, logger: this.logger });
        }
        return agentManager.appendTimelineItem(agentId, item);
      },
      emitLiveTimelineItem: (agentId, item) => agentManager.emitLiveTimelineItem(agentId, item),
      // A steer: the record joins a running turn, or starts one when the thread is idle. It
      // never brings back a thread the owner archived while the command ran.
      deliver: (message) =>
        this.agentMessages.enqueue({ ...message, activeTurnBehavior: "steer", unarchive: false })
          .dispatched,
      logger: this.logger.child({ module: "owner-command" }),
      envOverrides: ownerCommandEnvOverrides(process.env),
    });
    this.messageReceipts = new MessageReceipts(join(paseoHome, "agent-requests"));
    this.creationService = new CreationService(
      join(paseoHome, "creations"),
      this.logger.child({ module: "creation" }),
      (snapshot) => this.validateCompletedCreation(snapshot),
      join(paseoHome, "agent-requests"),
    );
    this.projectRegistry = projectRegistry ?? createNoopProjectRegistry();
    this.workspaceRegistry = workspaceRegistry ?? createNoopWorkspaceRegistry();
    this.workspaceLabelService = workspaceLabelService ?? null;
    const requiredServices = requireWebSocketServices({
      scheduleService,
      checkoutDiffManager,
    });
    this.scheduleService = requiredServices.scheduleService;
    this.unsubscribeScheduleChanges = this.scheduleService.onChange((change) =>
      this.publishScheduleChanged(change),
    );
    this.checkoutDiffManager = requiredServices.checkoutDiffManager;
    this.github = github ?? createGitHubService();
    this.workspaceGitService = workspaceGitService ?? createFallbackWorkspaceGitService();
    this.workspaceAutoName = workspaceAutoName;
    this.downloadTokenStore = downloadTokenStore;
    this.paseoHome = paseoHome;
    this.sidebarState = new SidebarStateStore(join(paseoHome, "sidebar-state.json"), {
      projectsFolder: daemonRuntimeConfig?.projectsFolder,
      logger: this.logger.child({ module: "sidebar-state" }),
      onChanged: (snapshot) => this.publishSidebarStateChanged(snapshot),
    });
    this.connectedHosts = new ConnectedHosts(paseoHome, { serverId, label: getHostName() });
    this.executionNodes = new ExecutionNodeRegistry(
      paseoHome,
      { serverId, label: getHostName() },
      this.logger,
    );
    this.executionNodes.startHeartbeat();
    this.servicePrincipals = new ServicePrincipalStore(paseoHome);
    this.sharing = new SharingState({
      paseoHome,
      threads: {
        live: (threadId) => agentManager.getAgent(threadId),
        // Storage refuses lookups until it has loaded; an unknown thread is nobody's.
        stored: (threadId) => {
          try {
            return agentStorage.getLoadedRecord(threadId);
          } catch {
            return null;
          }
        },
      },
      onError: (err) => this.logger.warn({ err }, "Sharing state check failed"),
    });
    this.sharingRuntime = createSharingRuntime(wsConfig.sharing, {
      paseoHome,
      state: this.sharing,
      attach: (ws, metadata, admission) => this.attachExternalSocket(ws, metadata, admission),
      logger: this.logger,
    });
    this.servicePrincipalManagement = {
      list: () => this.servicePrincipals.list(),
      create: async (input) => {
        // Without a password every unauthenticated client is owner, so a scoped
        // credential would promise a boundary the daemon cannot enforce.
        if (!this.passwordHash)
          throw new ServicePrincipalError(
            "Set a daemon password before issuing service credentials",
          );
        return this.servicePrincipals.create(input);
      },
      setGrants: async (id, grants, actor) => {
        const principal = await this.servicePrincipals.setGrants(id, grants, actor);
        // Reconnecting picks up the new grants; narrowing must not wait for that.
        this.disconnectPrincipal(servicePrincipalSessionId(id));
        return principal;
      },
      revoke: async (id, actor) => {
        const principal = await this.servicePrincipals.revoke(id, actor);
        this.disconnectPrincipal(servicePrincipalSessionId(id));
        return principal;
      },
    };
    this.passwordHash = auth?.password;
    this.worktreesRoot = daemonRuntimeConfig?.worktreesRoot;
    this.daemonConfigStore = daemonConfigStore;
    this.mcpBaseUrl = mcpBaseUrl;
    this.assignOptionalServices({
      speech,
      terminalManager,
      dictation,
      onLifecycleIntent,
      serviceProxy,
      scriptRuntimeStore,
      onBranchChanged,
      getDaemonTcpPort,
      getDaemonTcpHost,
      serviceProxyPublicBaseUrl,
      resolveScriptHealth,
    });
    if (!providerSnapshotManager) {
      throw new Error("providerSnapshotManager is required");
    }
    this.providerSnapshotManager = providerSnapshotManager;
    this.storedAgentAvailability = createStoredAgentAvailability({
      listEnabledProviderIds: () =>
        this.providerSnapshotManager.listRegisteredProviderIds({ enabledOnly: true }),
      listStoredRecords: () => this.agentStorage.list(),
      isLive: (agentId) => this.agentManager.getAgent(agentId) !== null,
      publish: (batch) => this.publishStoredAgentAvailability(batch),
      logger: this.logger,
    });
    this.serverCapabilities = buildServerCapabilities({
      readiness: this.speech?.getReadiness() ?? null,
    });
    this.unsubscribeSpeechReadiness =
      this.speech?.onReadinessChange((snapshot) => {
        this.publishSpeechReadiness(snapshot);
      }) ?? null;
    const unsubscribeProviderConfig = attachMutableProviderConfigOwner({
      store: this.daemonConfigStore,
      providerSnapshotManager: this.providerSnapshotManager,
      updateProviderRegistry: (state) => this.agentManager.updateProviderRegistry(state),
    });
    // Registered after the provider config owner, whose change listener commits the new
    // providers first, so the refresh reads the providers that are turned on now.
    const unsubscribeChange = this.daemonConfigStore.onChange((config) => {
      this.broadcastDaemonConfigChanged(config);
      void this.storedAgentAvailability.refresh();
    });
    this.unsubscribeDaemonConfigChange = () => {
      unsubscribeProviderConfig();
      unsubscribeChange();
    };

    const pushLogger = this.logger.child({ module: "push" });
    this.pushNotifications = createPushNotifications({
      logger: pushLogger,
      filePath: join(paseoHome, "push-tokens.json"),
    });
    this.pushNotificationSender = pushNotificationSender ?? this.pushNotifications;
    this.webPush = this.loadWebPush(pushLogger, paseoHome);
    this.agentManager.setQuestionAskedCallback((params) => {
      void this.pushQuestionToBrowsers(params).catch((err) => {
        this.logger.warn({ err, agentId: params.agentId }, "Failed to push question");
      });
    });

    this.agentManager.setAgentAttentionCallback((params) => {
      void this.broadcastAgentAttention(params).catch((err) => {
        this.logger.warn({ err, agentId: params.agentId }, "Failed to broadcast agent attention");
      });
    });

    this.providerUsageService =
      providerUsageService ??
      new ProviderUsageService({
        logger: this.logger,
        getProviderConfigs: () => this.daemonConfigStore.get().providers,
      });
    this.providerLoginService = new ProviderLoginService({
      logger: this.logger,
      startFailureMessage: (providerId) => {
        const snapshotDefinition = this.providerSnapshotManager.getProviderDefinition?.(providerId);
        const stateDefinition =
          this.providerSnapshotManager.getAgentManagerProviderState().providerDefinitions[
            providerId
          ];
        const baseProviderId =
          snapshotDefinition?.derivedFromProviderId ?? stateDefinition?.derivedFromProviderId;
        const kind = baseProviderId ?? providerId;
        if (kind === "claude") return CLAUDE_START_FAILURE;
        if (kind === "codex") return CODEX_START_FAILURE;
        const baseDefinition = baseProviderId
          ? this.providerSnapshotManager.getProviderDefinition?.(baseProviderId)
          : undefined;
        return (
          snapshotDefinition?.accounts?.startFailureMessage ??
          baseDefinition?.accounts?.startFailureMessage
        );
      },
      getClient: (providerId) => {
        const state = this.providerSnapshotManager.getAgentManagerProviderState();
        if (state.providerDefinitions[providerId]?.enabled !== true) return null;
        return state.clients[providerId] ?? null;
      },
      onConnected: (providerId) => {
        this.providerUsageService.invalidate(providerId);
        wsConfig.onAccountConnected?.(providerId);
        void this.providerSnapshotManager
          .refreshSettingsSnapshot({ providers: [providerId] })
          .catch((error) => {
            this.logger.warn(
              { error, providerId },
              "Could not refresh the provider catalog after sign-in",
            );
          });
      },
    });
    this.providerResetService = new ProviderResetService({
      logger: this.logger,
      store: resetCreditsFor(wsConfig, paseoHome),
      getClient: (providerId) => {
        const state = this.providerSnapshotManager.getAgentManagerProviderState();
        if (state.providerDefinitions[providerId]?.enabled !== true) return null;
        return state.clients[providerId] ?? null;
      },
      onResetApplied: (providerId, resetAt, clears) =>
        this.agentManager.recoverQuotaAfterReset(providerId, resetAt, clears),
      refreshUsage: (providerId, clears) =>
        this.providerUsageService.refreshAfterReset(providerId, clears),
    });

    this.wss = this.createWebSocketServer(server, wsConfig, auth);
    this.subscribeCapabilityAvailability();
    this.startRuntimeMetricsInterval();
    this.startApplicationSocketLeaseInterval();
    this.startQuestionReminderInterval();

    this.logger.info("WebSocket server initialized on /ws");
    this.openSharingLink();
  }

  private assignOptionalServices(params: {
    speech: SpeechService | null | undefined;
    terminalManager: TerminalManager | null | undefined;
    dictation: { finalTimeoutMs?: number } | undefined;
    onLifecycleIntent: ((intent: SessionLifecycleIntent) => void) | undefined;
    serviceProxy: ServiceProxySubsystem | null | undefined;
    scriptRuntimeStore: WorkspaceScriptRuntimeStore | null | undefined;
    onBranchChanged:
      | ((workspaceId: string, oldBranch: string | null, newBranch: string | null) => void)
      | undefined;
    getDaemonTcpPort: (() => number | null) | undefined;
    getDaemonTcpHost: (() => string | null) | undefined;
    serviceProxyPublicBaseUrl: string | null | undefined;
    resolveScriptHealth: ((hostname: string) => ScriptHealthState | null) | undefined;
  }): void {
    this.speech = params.speech ?? null;
    this.terminalManager = params.terminalManager ?? null;
    if (this.terminalManager) {
      this.unsubscribeTerminalActivity = this.terminalManager.subscribeTerminalActivity((event) => {
        const reason = resolveTerminalAttentionReason({
          attentionReason: event.activity?.attentionReason,
          previousState: event.previous?.state ?? null,
          state: event.activity?.state ?? null,
        });
        if (!reason) {
          return;
        }
        void this.broadcastTerminalAttention({
          terminalId: event.terminalId,
          cwd: event.cwd,
          ...(event.workspaceId ? { workspaceId: event.workspaceId } : {}),
          terminalName: event.name,
          reason,
        }).catch((err) => {
          this.logger.warn(
            { err, terminalId: event.terminalId },
            "Failed to broadcast terminal attention",
          );
        });
      });
    }
    this.dictation = params.dictation ?? null;
    this.onLifecycleIntent = params.onLifecycleIntent ?? null;
    this.serviceProxy = params.serviceProxy ?? null;
    this.scriptRuntimeStore = params.scriptRuntimeStore ?? null;
    this.onBranchChanged = params.onBranchChanged ?? null;
    this.getDaemonTcpPort = params.getDaemonTcpPort ?? null;
    this.getDaemonTcpHost = params.getDaemonTcpHost ?? null;
    this.serviceProxyPublicBaseUrl = params.serviceProxyPublicBaseUrl ?? null;
    this.resolveScriptHealth = params.resolveScriptHealth ?? null;
  }

  private createWebSocketServer(
    server: HTTPServer,
    wsConfig: WebSocketServerConfig,
    auth: DaemonAuthConfig | undefined,
  ): WebSocketServer {
    const password = auth?.password;
    const wss = new WebSocketServer({
      server,
      path: "/ws",
      maxPayload: MAX_WEBSOCKET_MESSAGE_BYTES,
      perMessageDeflate: {
        threshold: 1024,
        zlibDeflateOptions: { level: 1 },
        serverNoContextTakeover: true,
        clientNoContextTakeover: true,
        concurrencyLimit: 10,
      },
      handleProtocols: (protocols) => selectWebSocketProtocol(protocols, password),
      verifyClient: ({ req }, callback) => {
        this.verifyWsUpgrade(
          req,
          wsConfig.getAllowedOrigins?.() ?? wsConfig.allowedOrigins ?? new Set(),
          wsConfig.getHostnames?.() ?? wsConfig.hostnames,
          callback,
        );
      },
    });
    wss.on("connection", (ws, request) => {
      void this.attachAuthenticatedSocket(ws, request, password);
    });
    return wss;
  }

  private startRuntimeMetricsInterval(): void {
    this.eventLoopDelayMonitor = monitorEventLoopDelay({ resolution: 10 });
    this.eventLoopDelayMonitor.enable();
    const runtimeMetricsInterval = setInterval(() => {
      this.flushRuntimeMetrics();
    }, WS_RUNTIME_METRICS_FLUSH_MS);
    this.runtimeMetricsInterval = runtimeMetricsInterval;
    (runtimeMetricsInterval as unknown as { unref?: () => void }).unref?.();
  }

  private startApplicationSocketLeaseInterval(): void {
    const interval = setInterval(() => {
      for (const ws of this.applicationSocketLease.listExpired()) {
        this.closePhysicalSocket({
          ws,
          logMessage: "Closing physical WebSocket with expired application lease",
        });
      }
    }, APPLICATION_SOCKET_LEASE_CHECK_INTERVAL_MS);
    this.applicationSocketLeaseInterval = interval;
    (interval as unknown as { unref?: () => void }).unref?.();
  }

  // Main-loop stall visibility: terminal frames and agent traffic share one event
  // loop, so delay percentiles here are the ground truth for "the daemon is busy".
  private snapshotEventLoopDelay(): { p50Ms: number; p99Ms: number; maxMs: number } | null {
    const monitor = this.eventLoopDelayMonitor;
    if (!monitor) {
      return null;
    }
    const toMs = (nanoseconds: number): number => Math.round(nanoseconds / 1e5) / 10;
    const snapshot = {
      p50Ms: toMs(monitor.percentile(50)),
      p99Ms: toMs(monitor.percentile(99)),
      maxMs: toMs(monitor.max),
    };
    monitor.reset();
    return snapshot;
  }

  private verifyWsUpgrade(
    req: IncomingMessage,
    allowedOrigins: Set<string>,
    hostnames: HostnamesConfig | undefined,
    callback: (res: boolean, code?: number, message?: string) => void,
  ): void {
    if (this.connectionLifecycle !== "accepting") {
      callback(false, 503, "Server not ready");
      return;
    }

    const requestMetadata = extractSocketRequestMetadata(req);
    const origin = requestMetadata.origin;
    const requestHost = requestMetadata.host ?? null;
    if (requestHost && !isHostnameAllowed(requestHost, hostnames)) {
      this.incrementRuntimeCounter("hostRejected");
      this.logger.warn(
        { ...requestMetadata, host: requestHost },
        "Rejected connection from disallowed host",
      );
      callback(false, 403, "Host not allowed");
      return;
    }
    const sameOrigin = isWebSocketSameOrigin(origin, requestHost);

    if (!origin || allowedOrigins.has("*") || allowedOrigins.has(origin) || sameOrigin) {
      callback(true);
    } else {
      this.incrementRuntimeCounter("originRejected");
      this.logger.warn({ ...requestMetadata, origin }, "Rejected connection from origin");
      callback(false, 403, "Origin not allowed");
    }
  }

  private async attachAuthenticatedSocket(
    ws: WebSocket,
    request: IncomingMessage,
    password: string | undefined,
  ): Promise<void> {
    // Header validation is asynchronous. Buffer frames until the socket has a
    // pending hello handler so an eager client cannot lose its first message.
    ws.pause();
    try {
      // COMPAT(headerAuth): added in v0.9.1, remove after 2027-03-24.
      const protocol = extractWsBearerProtocol(request.headers["sec-websocket-protocol"]);
      const token =
        extractHttpBearerToken(request.headers.authorization) ?? extractWsBearerToken(protocol);
      const hasHeaderCredential = token !== null;
      if (password && hasHeaderCredential) {
        const requestMetadata = extractSocketRequestMetadata(request);
        const isAuthorized = await isBearerTokenValidAsync({ password, token });
        if (!isAuthorized) {
          const reason = "Incorrect password";
          this.logger.warn(
            { ...requestMetadata, hasToken: true },
            "Rejected WebSocket connection with invalid daemon password",
          );
          ws.close(WS_CLOSE_DAEMON_AUTH_FAILED, reason);
          return;
        }
      }

      await this.attachSocket(
        ws,
        request,
        undefined,
        false,
        hasHeaderCredential
          ? { ...OWNER_SESSION_ADMISSION, credential: password ? "password" : "open" }
          : null,
      );
    } finally {
      ws.resume();
    }
  }

  public broadcast(message: WSOutboundMessage): void {
    // External setup producers (MCP and schedules) publish once, including when no
    // clients are connected. Session-owned observers perform the source routing.
    if (message.type === "session" && message.message.type === "workspace_setup_progress") {
      const { workspaceId, subscriptionId: _subscriptionId, ...snapshot } = message.message.payload;
      this.workspaceSetupObservation.publish(workspaceId, snapshot);
      return;
    }
    if (message.type === "session") {
      for (const connection of new Set(this.sessions.values())) {
        connection.session.publish(message.message);
      }
      return;
    }
    this.sendMessageToSockets(this.sessions.keys(), message);
  }

  /**
   * Re-sends stored threads whose provider was turned on or off since the last check, such as
   * plugin providers that finished registering after clients loaded their threads.
   */
  public refreshStoredAgentAvailability(): Promise<void> {
    return this.storedAgentAvailability.refresh();
  }

  private async publishStoredAgentAvailability(
    batch: StoredAgentAvailabilityBatch,
  ): Promise<ReadonlySet<AgentProvider>> {
    const failed = new Set<AgentProvider>();
    await Promise.all(
      this.listSessions().map(async (session) => {
        try {
          for (const provider of await session.emitStoredAgentAvailability(batch))
            failed.add(provider);
        } catch (error) {
          this.logger.warn({ err: error }, "Failed to refresh stored thread availability");
          for (const record of batch.records) failed.add(record.provider);
        }
      }),
    );
    return failed;
  }

  private hidesFinishedHelpers(): boolean {
    return this.finishedHelpers?.enabled === true;
  }

  /** Sends these threads again to every client, from what is true of them now. */
  public resendThreads(agentIds: readonly string[]): void {
    for (const session of this.listSessions()) session.resendThreads(agentIds);
  }

  public queuedMessageCount(agentId: string): number {
    return this.messageQueue.queuedCountSync(agentId);
  }

  public listSessions(): Session[] {
    return Array.from(
      new Set(
        [...this.sessions.values(), ...this.externalSessionsByKey.values()].map(
          (connection) => connection.session,
        ),
      ),
    );
  }

  public publishProjectUpdate(update: ProjectUpdate): void {
    for (const session of this.listSessions()) {
      void session
        .emitProjectUpdate(update)
        .catch((error) => this.logger.warn({ err: error }, "Failed to publish project update"));
    }
  }

  public publishScriptStatusUpdate(message: ScriptStatusUpdateMessage): void {
    for (const session of this.listSessions()) {
      session.emitServerMessage(message);
    }
  }

  public publishSidebarStateChanged(snapshot: SidebarStateChangedSnapshot): void {
    if (!this.supportsSidebarState()) return;
    const message: SessionOutboundMessage = {
      type: "sidebar.state.changed",
      payload: { revision: snapshot.revision, state: snapshot.state },
    };
    for (const session of this.listSessions()) {
      session.emitServerMessage(message);
    }
  }

  public publishScheduleChanged(change: ScheduleChangeEvent): void {
    const message: SessionOutboundMessage = {
      type: "schedule.changed",
      payload: { scheduleId: change.scheduleId, kind: change.kind },
    };
    for (const session of this.listSessions()) {
      session.emitServerMessage(message);
    }
  }

  /** Tells every session about each change to a run or a saved graph. Returns what ends that. */
  private followGraphRuns(): (() => void) | undefined {
    if (!this.graphRuns) return undefined;
    const stopGraphs = this.graphRuns.onGraphSaved((graph) => this.publishGraphChanged(graph));
    const stopRuns = openRunFeed({
      runs: this.graphRuns,
      publish: (run) => this.publishGraphRunChanged(run),
      onProblem: (runId, error) =>
        this.logger.warn({ err: error, runId }, "A change to a graph run could not be told"),
    });
    const stopPractice = this.graphPractice?.onChange((projectId) =>
      this.publishPracticeChanged(projectId),
    );
    return () => {
      stopGraphs();
      stopRuns();
      stopPractice?.();
    };
  }

  /** Only while the Host's configuration has graph runs on, to a connection that may use them. */
  private offersGraphRuns(session: Session, socket: WebSocketLike): boolean {
    return Boolean(this.graphRuns) && session.canUseGraphRuns(socket);
  }

  private get graphPractice(): PracticeControl | null | undefined {
    return this.leanFactory?.practice;
  }

  private offersGraphPractice(session: Session, socket: WebSocketLike): boolean {
    return Boolean(this.graphPractice) && this.offersGraphRuns(session, socket);
  }

  private offersWorktreeStorage(session: Session, socket: WebSocketLike): boolean {
    return Boolean(this.worktreeStorage) && session.canUseWorktreeStorage(socket);
  }

  private publishGraphRunChanged(run: GraphRunSummary): void {
    for (const session of this.listSessions()) {
      session.emitServerMessage({ type: "graph.run.changed", payload: { run } });
    }
  }

  private publishGraphChanged(graph: GraphSummary): void {
    for (const session of this.listSessions()) {
      session.emitServerMessage({ type: "graph.changed", payload: { graph } });
    }
  }

  private publishPracticeChanged(projectId: string): void {
    for (const session of this.listSessions()) {
      session.emitServerMessage({ type: "graph.practice.changed", payload: { projectId } });
    }
  }

  public publishSpeechReadiness(readiness: SpeechReadinessSnapshot | null): void {
    this.updateServerCapabilities(buildServerCapabilities({ readiness }));
  }

  public updateServerCapabilities(capabilities: ServerCapabilities | null | undefined): void {
    const next = capabilities ?? undefined;
    if (areServerCapabilitiesEqual(this.serverCapabilities, next)) {
      return;
    }
    this.serverCapabilities = next;
    this.broadcastCapabilitiesUpdate();
  }

  public async attachExternalSocket(
    ws: WebSocketLike,
    metadata?: ExternalSocketMetadata,
    admission: SessionAdmission | null = null,
    initialHello?: WSHelloMessage,
  ): Promise<void> {
    if (metadata?.transport === "relay") {
      this.incrementRuntimeCounter("relayExternalSocketAttached");
    }
    await this.attachSocket(ws, undefined, metadata, false, admission, initialHello);
  }

  public async attachPluginSocket(
    pluginId: string,
    ws: WebSocketLike,
  ): Promise<{ closed: Promise<void> }> {
    if (this.connectionLifecycle === "stopping") {
      throw new Error(`Cannot attach plugin session while shutting down: ${pluginId}`);
    }
    let resolve: () => void = () => undefined;
    const closed = new Promise<void>((finish) => {
      resolve = finish;
    });
    this.pluginSocketIds.set(ws, pluginId);
    this.pluginSocketCleanup.set(ws, resolve);
    try {
      await this.attachSocket(ws, undefined, undefined, true, {
        ...OWNER_SESSION_ADMISSION,
        credential: "plugin",
      });
    } catch (error) {
      this.pluginSocketIds.delete(ws);
      this.finishPluginSocketCleanup(ws);
      throw error;
    }
    return { closed };
  }

  public updatePrincipalPermissions(
    principalId: string,
    permissions: readonly DaemonPermission[],
  ): void {
    for (const [socket, link] of this.hostLinks) {
      if (this.sessions.get(socket)?.principalId === principalId) {
        link.close("permission_denied");
        this.hostLinks.delete(socket);
      }
    }
    for (const pending of this.pendingConnections.values()) {
      if (pending.admission?.principalId === principalId) {
        pending.admission = { ...pending.admission, permissions };
      }
    }
    for (const connection of new Set(this.externalSessionsByKey.values())) {
      if (connection.principalId === principalId) {
        connection.session.setPermissions(
          connection.permissionCeiling
            ? permissions.filter((permission) => connection.permissionCeiling!.includes(permission))
            : permissions,
        );
      }
    }
  }

  /**
   * Final outbound check for service sessions. Some session paths deliver without
   * the session's own filter; this transport boundary covers every one of them.
   */
  private serviceDelivery(
    connection: SessionConnection,
    msg: SessionOutboundMessage,
  ): SessionOutboundMessage | null {
    // A sharing principal receives exactly what its guard projected, or nothing.
    if (isSharingRestrictedPrincipal(connection.principalId))
      return connection.session.personDelivery(msg);
    if (!connection.principalId.startsWith("service:")) return msg;
    // The handshake server_info is written directly to the socket, not through here.
    // Directory projection happens in session delivery, before delivery proofs attach.
    return connection.session.allowsOutbound(msg) ? msg : null;
  }

  /** Ends a service principal's sessions when its token expires, not only at its next connect. */
  private scheduleAdmissionExpiry(admission: SessionAdmission): void {
    if (!admission.expiresAt) return;
    const expiresAt = Date.parse(admission.expiresAt);
    // setTimeout overflows past about 24.8 days, so long expiries re-arm in steps.
    const MAX_STEP = 20 * 24 * 60 * 60 * 1000;
    const arm = () => {
      const remaining = expiresAt - Date.now();
      const timer =
        remaining > MAX_STEP
          ? setTimeout(arm, MAX_STEP)
          : setTimeout(
              () => this.disconnectPrincipal(admission.principalId),
              Math.max(0, remaining),
            );
      timer.unref?.();
    };
    arm();
  }

  /** Removes all authority from a principal's live sessions and closes their sockets. */
  private disconnectPrincipal(principalId: string): void {
    this.updatePrincipalPermissions(principalId, []);
    for (const [ws, pending] of this.pendingConnections) {
      if (pending.admission?.principalId === principalId) {
        this.clearPendingConnection(ws);
        this.closePhysicalSocket({ ws, logMessage: "Closed pending socket of revoked principal" });
      }
    }
    for (const connection of new Set(this.externalSessionsByKey.values())) {
      if (connection.principalId !== principalId) continue;
      for (const ws of connection.sockets) {
        this.closePhysicalSocket({ ws, logMessage: "Closed socket of revoked principal" });
      }
    }
  }

  public prepareForShutdown(): void {
    this.connectionLifecycle = "stopping";
    this.messageQueue.close();
    this.unsubscribeQueueEvents?.();
    this.unsubscribeQueueEvents = null;
  }

  public async startMessageQueue(): Promise<void> {
    this.agentManager.setMessageQueueControl(this.messageQueue);
    const signatures = new Map<string, string>();
    this.unsubscribeQueueEvents = this.agentManager.subscribe((event) => {
      if (event.type === "agent_removed") {
        signatures.delete(event.agentId);
        return;
      }
      if (event.type !== "agent_state") return;
      const agent = event.agent;
      const signature = JSON.stringify([
        agent.lifecycle,
        agent.activeTurnId,
        agent.pendingPermissions.size,
        agent.provider,
        agent.config.usageLimitHold,
        agent.config.quotaReserve,
        agent.config.quotaPausedAt,
        agent.goalState?.status,
        agent.goalState?.goal?.objective,
        agent.goalState?.goal?.status,
      ]);
      if (signatures.get(agent.id) === signature) return;
      if (agent.lifecycle === "closed") signatures.delete(agent.id);
      else signatures.set(agent.id, signature);
      this.messageQueue.wake(agent.id);
      // A turn boundary lets agent messages that waited for the running turn go out.
      this.agentMessages.retry(agent.id);
    });
    await this.messageQueue.startDelivery(
      createAgentQueueDelivery({
        attachments: this.queueAttachments,
        agentManager: this.agentManager,
        agentStorage: this.agentStorage,
        logger: this.logger,
        providerSnapshotManager: this.providerSnapshotManager,
      }),
    );
  }

  /** True when the agent's next message would start a turn rather than join or replace one. */
  private atTurnBoundary(agentId: string): boolean {
    const agent = this.agentManager.getAgent(agentId);
    // A released session reopens on demand; the queue worker loads it for the owner's message.
    if (!agent) return true;
    return (
      agent.lifecycle === "idle" &&
      agent.activeTurnId === null &&
      !this.agentManager.hasInFlightRun(agentId)
    );
  }

  public beginAcceptingConnections(): void {
    if (this.connectionLifecycle === "starting") {
      this.connectionLifecycle = "accepting";
      this.openSharingLink();
    }
  }

  /**
   * Opens the gateway link once connections are accepted, and not before: a channel
   * attached while the server is starting would be closed as a shutdown. Does nothing
   * with sharing off.
   */
  private openSharingLink(): void {
    if (this.connectionLifecycle === "accepting") void this.sharingRuntime?.start();
  }

  /** Owner commands stop first, so none finishes into a delivery queue that is closing. */
  public async closeAgentDeliveries(): Promise<void> {
    await this.ownerCommands.close();
    await this.agentMessages.close();
    await this.ownerCommands.flushDeliveryWrites();
  }

  public async close(): Promise<void> {
    // Before anything else closes: no stored-thread refresh reads storage or sends from here on.
    this.storedAgentAvailability.close();
    // The gateway link ends first, so no channel outlives the state it is decided against.
    const sharingLinkClosed = this.sharingRuntime?.close();
    this.sharing.close();
    this.prepareForShutdown();
    await sharingLinkClosed;
    await this.closeAgentDeliveries();
    await this.connectedHosts.close();
    this.executionNodes.close();
    this.unsubscribeSpeechReadiness?.();
    this.unsubscribeSpeechReadiness = null;
    this.unsubscribeBootstrapAvailability?.();
    this.unsubscribeBootstrapAvailability = null;
    this.unsubscribeLeanAvailability?.();
    this.unsubscribeLeanAvailability = null;
    this.unsubscribeDaemonConfigChange?.();
    this.unsubscribeDaemonConfigChange = null;
    this.unsubscribeTerminalActivity?.();
    this.unsubscribeTerminalActivity = null;
    this.unsubscribeScheduleChanges?.();
    this.unsubscribeScheduleChanges = null;
    this.closeRunFeed?.();
    if (this.runtimeMetricsInterval) {
      clearInterval(this.runtimeMetricsInterval);
      this.runtimeMetricsInterval = null;
    }
    if (this.applicationSocketLeaseInterval) {
      clearInterval(this.applicationSocketLeaseInterval);
      this.applicationSocketLeaseInterval = null;
    }
    if (this.questionReminderInterval) {
      clearInterval(this.questionReminderInterval);
      this.questionReminderInterval = null;
    }
    this.applicationSocketLease.clear();
    this.flushRuntimeMetrics({ final: true });
    this.eventLoopDelayMonitor?.disable();
    this.eventLoopDelayMonitor = null;

    const uniqueConnections = new Set<SessionConnection>([
      ...this.sessions.values(),
      ...this.externalSessionsByKey.values(),
    ]);

    const pendingSockets = new Set<WebSocketLike>(this.pendingConnections.keys());
    for (const pending of this.pendingConnections.values()) {
      if (pending.helloTimeout) {
        clearTimeout(pending.helloTimeout);
        pending.helloTimeout = null;
      }
    }

    const cleanupPromises: Promise<void>[] = [];
    for (const connection of uniqueConnections) {
      if (connection.lifecycle === "reconnectable" && connection.externalDisconnectCleanupTimeout) {
        clearTimeout(connection.externalDisconnectCleanupTimeout);
        connection.externalDisconnectCleanupTimeout = null;
      }

      cleanupPromises.push(Promise.resolve(connection.session.cleanup()));
      for (const ws of connection.sockets) cleanupPromises.push(closeForShutdown(ws));
    }

    for (const ws of pendingSockets) cleanupPromises.push(closeForShutdown(ws));

    await Promise.all(cleanupPromises);
    await this.providerLoginService.dispose();
    this.providerSnapshotManager.destroy();
    this.checkoutDiffManager.dispose();
    await this.workspaceGitService.dispose();
    this.pendingConnections.clear();
    this.sessions.clear();
    this.socketIdentities.clear();
    this.runtimeMetrics.traffic.dispose();
    this.externalSessionsByKey.clear();
    this.wss.close();
  }

  private sendToClient(ws: WebSocketLike, message: WSOutboundMessage): void {
    this.sendMessageToSockets([ws], message, true);
  }

  private sendMessageToSockets(
    sockets: Iterable<WebSocketLike>,
    message: WSOutboundMessage,
    reportRejection = false,
  ): void {
    const prepared = this.prepareJsonDelivery(sockets, message, reportRejection);
    if (!prepared) return;
    for (const ws of prepared.sockets) {
      const session = this.sessions.get(ws)?.session;
      const blocked = session?.supportsForSource(CLIENT_CAPS.checklistBlockedStatus, ws) === true;
      const review = session?.supportsForSource(CLIENT_CAPS.checklistReviewStatus, ws) === true;
      const payload =
        !blocked || !review
          ? serializeLegacyChecklistMessage(message, prepared.payload, { blocked, review })
          : prepared.payload;
      this.sendFrameToClient(
        ws,
        payload,
        outboundFrameByteLength(payload),
        () => {
          this.runtimeMetrics.recordOutboundMessage(message, ws.bufferedAmount);
        },
        message,
      );
    }
  }

  private prepareJsonDelivery(
    sockets: Iterable<WebSocketLike>,
    message: WSOutboundMessage,
    reportRejection: boolean,
  ): { sockets: WebSocketLike[]; payload: string; bytes: number } | null {
    const candidates = [...sockets];
    this.runtimeMetrics.traffic.publication(candidates.length);
    const writableSockets = candidates.filter((ws) => {
      // Every JSON write passes here, including broadcasts that skip serviceDelivery.
      if (!this.sharingSocketPermits(ws, message)) return false;
      if (
        message.type === "session" &&
        this.sessions.get(ws)?.session.delivery.permits(ws, message.message) !== true
      ) {
        this.incrementRuntimeCounter("applicationJsonRejected");
        this.runtimeMetrics.traffic.rejectBeforeSerialization();
        // Legacy broadcasts intentionally exclude modern sockets. Targeted failures are bugs.
        if (reportRejection)
          this.logger.warn(
            {
              messageType: message.message.type,
              status:
                message.message.type === "status" ? message.message.payload.status : undefined,
            },
            "ws_application_delivery_denied",
          );
        return false;
      }
      const writable = this.ensureOutboundCapacity(ws, 0);
      if (!writable) this.runtimeMetrics.traffic.rejectBeforeSerialization();
      return writable;
    });
    if (writableSockets.length === 0) {
      return null;
    }

    let payload: string;
    try {
      payload = JSON.stringify(message);
    } catch (err) {
      for (const _ws of writableSockets) this.runtimeMetrics.traffic.rejectBeforeSerialization();
      this.logger.warn({ err }, "ws_serialize_failed");
      return null;
    }

    return { sockets: writableSockets, payload, bytes: outboundFrameByteLength(payload) };
  }

  /**
   * The last check before a JSON frame is written. A sharing principal's socket gets
   * transport frames, its handshake, and session messages its guard produced.
   */
  private sharingSocketPermits(ws: WebSocketLike, message: WSOutboundMessage): boolean {
    const connection = this.sessions.get(ws);
    if (!connection || !isSharingRestrictedPrincipal(connection.principalId)) return true;
    if (message.type !== "session") return true;
    return (
      this.sharingHandshakes.has(message.message) ||
      connection.session.personDelivery(message.message) !== null
    );
  }

  /**
   * server_info for a sharing principal: enough to speak the protocol and nothing about
   * the Host. No hostname, version, build, paths, account or permission list, and only
   * the transport features its hello was required to support. `features.sharing` is
   * not advertised until the sharing client ships.
   */
  private createSharingServerInfoMessage(): WSOutboundMessage {
    const message: SessionOutboundMessage = {
      type: "status",
      payload: {
        status: "server_info",
        protocolVersion: WS_PROTOCOL_VERSION,
        serverId: this.serverId,
        permissions: [],
        features: { ownedSubscriptions: true, binaryChunkingV1: true },
      },
    };
    this.sharingHandshakes.add(message);
    return wrapSessionMessage(message);
  }

  private sendHelloResponse(
    ws: WebSocketLike,
    connection: SessionConnection,
    hello: WSHelloMessage,
  ): void {
    const { session } = connection;
    const sharing = isSharingRestrictedPrincipal(connection.principalId);
    // The peer learns our support from this ordinary response before receiving chunks.
    this.sendToClient(
      ws,
      sharing ? this.createSharingServerInfoMessage() : this.createServerInfoMessage(session, ws),
    );
    // A sharing socket is a text-only link channel: chunked frames are binary, so the
    // transport stays off whatever its hello claims.
    this.chunkedSocket(ws).enabled =
      !sharing && hello.capabilities?.[CLIENT_CAPS.binaryChunkingV1] === true;
  }

  private readonly chunkedSockets = new WeakMap<WebSocketLike, ChunkedTransport>();
  private outboundQueues?: WeakMap<WebSocketLike, OutboundFrameQueue>;

  private outboundQueue(ws: WebSocketLike): OutboundFrameQueue {
    const queues = (this.outboundQueues ??= new WeakMap<WebSocketLike, OutboundFrameQueue>());
    let queue = queues.get(ws);
    if (!queue) {
      queue = new OutboundFrameQueue();
      queues.set(ws, queue);
    }
    return queue;
  }

  private outboundPriorityForMessage(message?: WSOutboundMessage): OutboundFramePriority {
    if (message?.type === "pong") {
      return "control";
    }
    if (message?.type === "session") {
      if (message.message.type === "pong") {
        return "control";
      }
      if (message.message.type === "status" && message.message.payload.status === "server_info") {
        return "control";
      }
    }
    return "normal";
  }

  private chunkedSocket(ws: WebSocketLike): ChunkedTransport {
    let transport = this.chunkedSockets.get(ws);
    if (!transport) {
      transport = new ChunkedTransport({
        frameBytes: ws.maxFrameBytes ?? 32 * 1024 * 1024,
        onFailure: (err) =>
          this.closePhysicalSocket({
            ws,
            logMessage: "Closing physical WebSocket after outbound framing failure",
            logFields: { err },
          }),
        send: (frame, waitForDrain) => {
          const params = {
            socket: ws,
            frame,
            onHighWater: () => this.closeAtOutboundHighWater(ws),
            observe: (outcome: PhysicalTrafficOutcome, bytes: number) =>
              this.runtimeMetrics.traffic.physical({
                connectionId: this.socketIdentities.get(ws)?.connectionId,
                routed: ws instanceof VirtualHostSocket,
                outcome,
                bytes,
              }),
          };
          if (waitForDrain) return sendBoundedPhysicalFrameOrWait(params);
          if (!sendBoundedPhysicalFrame(params)) throw new Error("Source is closed");
        },
        deliver: (frame) =>
          this.handleRawMessage(ws, typeof frame === "string" ? frame : Buffer.from(frame)),
      });
      this.chunkedSockets.set(ws, transport);
    }
    return transport;
  }

  private socketBufferedAmount(ws: WebSocketLike): number | null {
    const queued =
      (this.chunkedSockets.get(ws)?.queuedByteLength ?? 0) +
      (this.outboundQueues?.get(ws)?.queuedByteLength ?? 0);
    if (typeof ws.bufferedAmount === "number") return ws.bufferedAmount + queued;
    return queued > 0 ? queued : null;
  }

  private sendSocketFrame(
    ws: WebSocketLike,
    frame: string | Uint8Array,
    bytes: number,
    waitForDrain = false,
    message?: WSOutboundMessage,
  ): Promise<void> {
    const connectionId = this.socketIdentities.get(ws)?.connectionId;
    this.runtimeMetrics.traffic.attempt({ connectionId, message, bytes });
    this.runtimeMetrics.traffic.sample({ connectionId, message, frame, bytes });
    const transport = this.chunkedSocket(ws);
    const queue = this.outboundQueue(ws);
    const priority = this.outboundPriorityForMessage(message);
    const admittedBytes =
      queue.isDraining || transport.isWriting
        ? bytes
        : Math.min(bytes, ws.maxFrameBytes ?? 32 * 1024 * 1024);
    if (!this.ensureOutboundCapacity(ws, admittedBytes)) {
      this.runtimeMetrics.traffic.outcome("synchronousRejection", bytes);
      return Promise.reject(new Error("Source is closed"));
    }
    const waitForPhysicalDrain = waitForDrain || priority === "normal";
    let sending: Promise<void>;
    try {
      sending = queue.enqueue({
        priority,
        frameBytes: bytes,
        send: () => {
          const sent = transport.send(frame, {
            waitForDrain: waitForPhysicalDrain,
            byteLength: bytes,
          });
          return transport.isWriting ? sent : undefined;
        },
      });
    } catch (error) {
      this.runtimeMetrics.traffic.outcome("synchronousRejection", bytes);
      throw error;
    }
    // Framing promises conflate admission failures with failures after admission.
    // Fulfillment is also not a transport completion or client receipt guarantee.
    void sending
      .then(
        () => this.runtimeMetrics.traffic.outcome("fulfilled", bytes),
        () => this.runtimeMetrics.traffic.outcome("rejectedOrFailed", bytes),
      )
      .catch(() => undefined);
    return sending;
  }

  private async sendMessageToClientAndWait(
    ws: WebSocketLike,
    message: WSOutboundMessage,
  ): Promise<void> {
    const prepared = this.prepareJsonDelivery([ws], message, true);
    if (!prepared) throw new Error("Source message delivery unavailable");
    try {
      await this.sendSocketFrame(ws, prepared.payload, prepared.bytes, true, message);
      this.runtimeMetrics.recordOutboundMessage(message, ws.bufferedAmount);
    } catch (err) {
      this.logger.warn({ err }, "ws_send_failed");
      throw err;
    }
  }

  private sendBinaryToClient(ws: WebSocketLike, frame: Uint8Array, reportRejection = true): void {
    if (reportRejection) this.runtimeMetrics.traffic.publication(1);
    if (this.isSharingSocket(ws)) return;
    if (!this.sessions.get(ws)?.session.delivery.permitsBinary(ws, frame)) {
      this.incrementRuntimeCounter("applicationBinaryRejected");
      this.runtimeMetrics.traffic.rejectBeforeSerialization();
      if (reportRejection)
        this.logger.warn({ bytes: frame.byteLength }, "ws_application_binary_delivery_denied");
      return;
    }
    this.sendFrameToClient(ws, frame, outboundFrameByteLength(frame), () => {
      this.runtimeMetrics.recordOutboundBinaryFrame(ws.bufferedAmount);
    });
  }

  /** A sharing principal's socket carries no application binary frame in either direction. */
  private isSharingSocket(ws: WebSocketLike): boolean {
    return isSharingRestrictedPrincipal(this.sessions.get(ws)?.principalId);
  }

  private async sendBinaryToClientAndWait(ws: WebSocketLike, frame: Uint8Array): Promise<void> {
    this.runtimeMetrics.traffic.publication(1);
    if (this.isSharingSocket(ws)) return;
    if (!this.sessions.get(ws)?.session.delivery.permitsBinary(ws, frame)) {
      this.incrementRuntimeCounter("applicationBinaryRejected");
      this.runtimeMetrics.traffic.rejectBeforeSerialization();
      this.logger.warn({ bytes: frame.byteLength }, "ws_application_binary_delivery_denied");
      return;
    }
    try {
      await this.sendSocketFrame(ws, frame, frame.byteLength, true);
      this.runtimeMetrics.recordOutboundBinaryFrame(ws.bufferedAmount);
    } catch (err) {
      this.logger.warn({ err }, "ws_send_failed");
      throw err;
    }
  }

  private sendFrameToClient(
    ws: WebSocketLike,
    frame: string | Uint8Array,
    frameBytes: number,
    recordSent: () => void,
    message?: WSOutboundMessage,
  ): void {
    try {
      void this.sendSocketFrame(ws, frame, frameBytes, false, message)
        .then(recordSent, (err) => {
          this.logger.warn({ err }, "ws_send_failed");
        })
        .catch(() => undefined);
    } catch (err) {
      this.logger.warn({ err }, "ws_send_failed");
    }
  }

  private ensureOutboundCapacity(ws: WebSocketLike, frameBytes: number): boolean {
    if (ws.readyState !== 1) return false;
    if (
      physicalSocketHasCapacity(
        { bufferedAmount: this.socketBufferedAmount(ws) ?? undefined },
        frameBytes,
      )
    )
      return true;

    this.closeAtOutboundHighWater(ws);
    return false;
  }

  private closeAtOutboundHighWater(ws: WebSocketLike): void {
    this.closePhysicalSocket({
      ws,
      logMessage: "Closing physical WebSocket at outbound high-water mark",
      logFields: {
        bufferedAmount: ws.bufferedAmount,
        maxBufferedBytes: MAX_PHYSICAL_SOCKET_BUFFERED_BYTES,
      },
    });
  }

  private closePhysicalSocket(params: ClosePhysicalSocketParams): void {
    const { ws, logMessage, logFields } = params;
    this.applicationSocketLease.release(ws);
    this.outboundQueues?.get(ws)?.dispose();
    if (ws.readyState !== 1) {
      return;
    }
    const identity = this.socketIdentities.get(ws);
    this.logger.warn(
      {
        ...(identity ? toConnectionLogFields(identity) : {}),
        ...logFields,
      },
      logMessage,
    );
    try {
      // A close frame queues behind application data, so it cannot enforce a
      // hard memory cutoff. Production transports expose terminate().
      if (ws.terminate) {
        ws.terminate();
      } else {
        ws.close();
      }
    } catch (err) {
      this.logger.warn(
        { err, ...(identity ? toConnectionLogFields(identity) : {}) },
        "ws_close_failed",
      );
    }
  }

  private sendToConnection(connection: SessionConnection, message: WSOutboundMessage): void {
    this.sendMessageToSockets(connection.sockets, message);
  }

  private sendBinaryToConnection(connection: SessionConnection, frame: Uint8Array): void {
    this.runtimeMetrics.traffic.publication(connection.sockets.size);
    for (const ws of connection.sockets) {
      this.sendBinaryToClient(ws, frame, false);
    }
  }

  private async attachSocket(
    ws: WebSocketLike,
    request?: unknown,
    metadata?: ExternalSocketMetadata,
    allowDuringStartup = false,
    admission: SessionAdmission | null = null,
    initialHello?: WSHelloMessage,
  ): Promise<void> {
    if (
      this.connectionLifecycle === "stopping" ||
      (this.connectionLifecycle === "starting" && !allowDuringStartup)
    ) {
      try {
        ws.close(WS_CLOSE_SERVER_SHUTDOWN, "Server shutting down");
      } catch {
        // ignore close errors
      }
      return;
    }

    const requestMetadata = extractSocketRequestMetadata(request);
    const identity = createWebSocketConnectionIdentity(requestMetadata, metadata);
    this.socketIdentities.set(ws, identity);
    const connectionLogger = this.logger.child(toConnectionLogFields(identity));

    const pending: PendingConnection = {
      connectionLogger,
      helloTimeout: null,
      identity,
      admission,
      authenticating: false,
    };
    const timeout = setTimeout(() => {
      if (this.pendingConnections.get(ws) !== pending) {
        return;
      }
      pending.helloTimeout = null;
      this.pendingConnections.delete(ws);
      pending.connectionLogger.warn(
        { ...toConnectionLogFields(identity), timeoutMs: HELLO_TIMEOUT_MS },
        "Closing connection due to missing hello",
      );
      try {
        ws.close(WS_CLOSE_HELLO_TIMEOUT, "Hello timeout");
      } catch {
        // ignore close errors
      }
    }, HELLO_TIMEOUT_MS);
    pending.helloTimeout = timeout;
    (timeout as unknown as { unref?: () => void }).unref?.();

    this.pendingConnections.set(ws, pending);
    this.incrementRuntimeCounter("connectedAwaitingHello");
    this.bindSocketHandlers(ws);
    const trafficTransport =
      identity.transport === "direct" && request === undefined
        ? "externalAdapter"
        : identity.transport;
    this.runtimeMetrics.traffic.open({
      connectionId: identity.connectionId,
      transport: trafficTransport,
      peer: identity.peer,
      browserOrigin: identity.browserOrigin,
    });
    if (ws.readyState !== 1) this.runtimeMetrics.traffic.close(identity.connectionId);
    if (!this.limitSharingSocket(ws, admission)) return;

    try {
      pending.connectionLogger.info(
        {
          ...toConnectionLogFields(identity),
          totalPendingConnections: this.pendingConnections.size,
        },
        "Client connected; awaiting hello",
      );
      if (initialHello) await this.handleHelloSafely({ ws, message: initialHello, pending });
    } catch (error) {
      this.runtimeMetrics.traffic.close(identity.connectionId);
      throw error;
    }
  }

  private createSessionConnection(params: {
    sessionKey: string;
    ws: WebSocketLike;
    clientId: string;
    appVersion: string | null;
    clientCapabilities: Record<string, unknown> | null;
    connectionLogger: pino.Logger;
    lifecycle: { kind: "reconnectable" } | { kind: "ephemeral-plugin"; pluginId: string };
    admission: SessionAdmission;
    clientType: WSHelloMessage["clientType"];
    directLocal: boolean;
  }): SessionConnection {
    const { ws, clientId, appVersion, clientCapabilities, connectionLogger, lifecycle, admission } =
      params;
    let connection: SessionConnection | null = null;

    const session = this.createSocketSession({
      clientId,
      clientType: params.clientType,
      principalId: lifecycle.kind === "reconnectable" ? admission.principalId : null,
      signedInAt: admission.signedInAt,
      appVersion,
      clientCapabilities,
      permissions: admission.permissions,
      sourceId:
        lifecycle.kind === "ephemeral-plugin"
          ? `plugin:${lifecycle.pluginId}`
          : admission.principalId,
      connectionLogger,
      onMessage: (msg) => {
        if (!connection) {
          return;
        }
        const delivered = this.serviceDelivery(connection, msg);
        if (!delivered) return;
        this.sendToConnection(connection, wrapSessionMessage(delivered));
      },
      onMessageToSource: async (source, msg) => {
        if (!connection || !connection.sockets.has(source as WebSocketLike)) {
          return;
        }
        const delivered = this.serviceDelivery(connection, msg);
        if (!delivered) return;
        await this.sendMessageToClientAndWait(
          source as WebSocketLike,
          wrapSessionMessage(delivered),
        );
      },
      onBinaryMessage: (frame) => {
        if (!connection) {
          return;
        }
        this.sendBinaryToConnection(connection, frame);
      },
      onBinaryMessageToSource: async (source, frame) => {
        if (!connection || !connection.sockets.has(source as WebSocketLike)) {
          throw new Error("File transfer source socket is no longer attached");
        }
        await this.sendBinaryToClientAndWait(source as WebSocketLike, frame);
      },
      getTransportBufferedAmount: (source) => {
        if (!connection) {
          return null;
        }
        if (source) return this.socketBufferedAmount(source as WebSocketLike);
        // Relay-attached sockets are a WebSocketLike that doesn't expose
        // bufferedAmount. Return null when no socket gives a signal so the
        // terminal fallback can't mistake "no signal" for "client keeping up";
        // a direct ws reports its real buffered bytes (0 when drained).
        let maxBuffered: number | null = null;
        for (const socket of connection.sockets) {
          const buffered = this.socketBufferedAmount(socket);
          if (buffered !== null) maxBuffered = Math.max(maxBuffered ?? 0, buffered);
        }
        return maxBuffered;
      },
      onLifecycleIntent: (intent) => {
        this.onLifecycleIntent?.(intent);
      },
      hubExecutionAgents: admission.hubExecutionAgents,
      hubRelationships: this.hubRelationships ?? undefined,
      servicePrincipals: this.servicePrincipalManagement,
      agentGrants: admission.agentGrants,
      principalLabel: admission.principalLabel,
    });
    session.setSourceCredential(ws, admission.credential ?? null);
    session.setSourceDirectLocal(ws, params.directLocal);
    session.setSourceClientType(ws, params.clientType);

    const base: SessionConnectionBase = {
      session,
      principalId: admission.principalId,
      hubExecutionAgents: admission.hubExecutionAgents,
      sessionKey: params.sessionKey,
      clientId,
      clientType: params.clientType,
      appVersion,
      clientCapabilities,
      connectionLogger,
      sockets: new Set([ws]),
    };
    connection =
      lifecycle.kind === "ephemeral-plugin"
        ? { ...base, lifecycle: "ephemeral-plugin", pluginId: lifecycle.pluginId }
        : { ...base, lifecycle: "reconnectable", externalDisconnectCleanupTimeout: null };
    session.updateClientCapabilities(clientCapabilities, ws, appVersion);
    this.registerSharingConnection(connection, admission);
    return connection;
  }

  /**
   * Registers a person's session so that it is closed the moment that person is
   * disabled, removed or signed out.
   */
  private registerSharingConnection(
    connection: SessionConnection,
    admission: SessionAdmission,
  ): void {
    if (!isSharingRestrictedPrincipal(connection.principalId)) return;
    const personId = personIdOfPrincipal(connection.principalId);
    if (!personId || !admission.signedInAt) return;
    const release = this.sharing.attach({
      personId,
      signedInAt: admission.signedInAt,
      // The same close as a revoked service principal's, for this one session.
      close: () => {
        for (const ws of connection.sockets) {
          this.closePhysicalSocket({ ws, logMessage: "Closed socket of signed-out person" });
        }
      },
      changed: (before, after) => connection.session.personVisibilityChanged(before, after),
    });
    this.personSessionReleases.set(connection, release);
  }

  private releaseSharingConnection(connection: SessionConnection): void {
    this.personSessionReleases.get(connection)?.();
    this.personSessionReleases.delete(connection);
  }

  /**
   * Puts a sharing principal's socket on that principal's budget: at attach when the
   * admission is known by then, so before its first frame, and otherwise at its hello.
   * False when the principal, or all sharing principals
   * together, already hold as many sockets as allowed; the socket is then closed. Every
   * other socket gets no budget and is never limited here.
   */
  private limitSharingSocket(ws: WebSocketLike, admission: SessionAdmission | null): boolean {
    const principalId = admission?.principalId;
    if (!principalId || !isSharingRestrictedPrincipal(principalId)) return true;
    if (this.sharingSocketBudgets.has(ws)) return true;
    const budget = this.sharingBudgets.openSocket(principalId);
    if (!budget) {
      this.closePhysicalSocket({ ws, logMessage: "Refused sharing socket over the socket limit" });
      return false;
    }
    this.sharingSocketBudgets.set(ws, budget);
    return true;
  }

  /** Gives back the socket counted by `limitSharingSocket`. Safe to call twice. */
  private releaseSharingSocket(ws: WebSocketLike): void {
    const budget = this.sharingSocketBudgets.get(ws);
    if (!budget) return;
    this.sharingSocketBudgets.delete(ws);
    this.sharingBudgets.closeSocket(budget);
  }

  /**
   * The size and frame budget, asked before a frame is unchunked or parsed. A socket
   * without a budget, which is every owner, plugin, Hub and service socket, is always
   * served. An oversized frame or a chunk closes a sharing socket: no enabled request
   * comes near the size limit, and reassembly would let small frames build a large one.
   * The transport has already buffered the frame by now, so the size limit bounds what
   * is copied and parsed on the event loop, not what one frame can make the daemon hold.
   */
  private admitsSharingFrame(ws: WebSocketLike, data: InboundFrameData): boolean {
    const budget = this.sharingSocketBudgets.get(ws);
    if (!budget) return true;
    if (inboundFrameBytes(data) > PERSON_LIMITS.frameBytes || isChunkFrame(data)) {
      this.closePhysicalSocket({ ws, logMessage: "Closed sharing socket over its frame limit" });
      return false;
    }
    const verdict = budget.admitFrame();
    if (verdict === "close") {
      this.closePhysicalSocket({ ws, logMessage: "Closed sharing socket over its rate limit" });
    }
    return verdict === "serve";
  }

  /** A sharing principal's request, within that principal's budget or dropped unanswered. */
  private async serveSharingRequest(
    budget: SharingPrincipalBudget,
    ws: WebSocketLike,
    connection: SessionConnection,
    message: Extract<WSInboundMessage, { type: "session" }>,
  ): Promise<void> {
    if (!budget.begin(message.message.type)) return;
    try {
      await connection.session.handleMessage(message.message, ws);
    } finally {
      budget.end();
    }
  }

  private filesThreadsInFolders(): boolean {
    return this.supportsSidebarState() && this.threadFoldersConfigured;
  }

  private supportsSidebarState(): boolean {
    return (
      this.daemonConfigStore.get().sharedProviderPreferences?.installation?.environment !==
      "container"
    );
  }

  /** Built on first use from dependencies this server already holds, then shared by every session. */
  private getWorkspaceMatchSuggestions(): WorkspaceMatchSuggestions {
    this.workspaceMatchSuggestionsInstance ??= createWorkspaceMatchSuggestions({
      agentManager: this.agentManager,
      agentStorage: this.agentStorage,
      workspaceRegistry: this.workspaceRegistry,
      projectRegistry: this.projectRegistry,
      providerSnapshotManager: this.providerSnapshotManager,
      daemonConfigStore: this.daemonConfigStore,
      logger: this.logger,
    });
    return this.workspaceMatchSuggestionsInstance;
  }

  async reconcileSidebarState(): Promise<void> {
    if (!this.supportsSidebarState()) return;
    const [projects, workspaces, retiredServerIds] = await Promise.all([
      this.projectRegistry.list(),
      this.workspaceRegistry.list(),
      this.connectedHosts.retiredServerIds(),
    ]);
    await this.sidebarState.reconcileWithRegistries({
      serverId: this.serverId,
      projects,
      workspaces,
      retiredServerIds,
    });
  }

  /**
   * Gives the sidebar folder the set-up made for a workspace the workspace's new automatic name.
   * A folder whose name is not one the set-up derives was named by a person and keeps it.
   */
  // KNOWN-LIMITATION(space-folder-name-across-daemons): a folder made for a workspace of a daemon that does not keep the sidebar keeps its first name; accepted because that daemon has no sidebar state to write; to close: send the rename to the daemon that keeps the sidebar.
  async renameWorkspaceFolder(workspace: PersistedWorkspaceRecord, name: string): Promise<void> {
    if (!this.supportsSidebarState()) return;
    await this.sidebarState.renameSpaceFolder({
      folderId: treeFolderIdForSpace(this.serverId, workspace.workspaceId),
      derivedNames: [
        workspace.displayName,
        workspace.branch,
        basename(workspace.worktreeRoot ?? workspace.cwd),
        basename(workspace.cwd),
      ].filter((derived) => derived !== null),
      name,
    });
  }

  private createSocketSession(options: SocketSessionOptions): Session {
    return new Session({
      sidebarState: this.supportsSidebarState() ? this.sidebarState : undefined,
      workspaceLock: this.workspaceLock,
      finishedHelpers: this.finishedHelpers,
      coordinatorBootstrap: this.coordinatorBootstrap,
      maintenanceRestart: this.maintenanceRestart,
      connectedHosts: this.connectedHosts,
      executionNodes: this.executionNodes,
      getConnectedHostBufferedAmount: () => {
        let total = 0;
        for (const socket of this.sessions.keys()) {
          if (socket instanceof VirtualHostSocket) continue;
          const buffered = this.socketBufferedAmount(socket);
          if (buffered === null) return null;
          total += buffered;
        }
        return total;
      },
      sourceId: options.sourceId,
      transcriptTextIndex: this.transcriptTextIndex,
      browserToolsBroker: this.browserToolsBroker,
      clientId: options.clientId,
      clientType: options.clientType,
      principalId: options.principalId,
      personSessions: this.sharing,
      ...(this.sharingRuntime ? { sharingManagement: this.sharingRuntime } : {}),
      signedInAt: options.signedInAt,
      appVersion: options.appVersion,
      clientCapabilities: options.clientCapabilities,
      permissions: options.permissions,
      onMessage: options.onMessage,
      onMessageToSource: options.onMessageToSource,
      onBinaryMessage: options.onBinaryMessage,
      onBinaryMessageToSource: options.onBinaryMessageToSource,
      getTransportBufferedAmount: options.getTransportBufferedAmount,
      onLifecycleIntent: options.onLifecycleIntent,
      logger: options.connectionLogger.child({ module: "session" }),
      onWorkspaceRecovered: async (workspace) => {
        await Promise.all(
          this.listSessions().map((activeSession) =>
            activeSession.refreshRecoveredWorkspaceForExternalMutation(workspace),
          ),
        );
      },
      publishScriptStatusUpdate: (message) => this.publishScriptStatusUpdate(message),
      downloadTokenStore: this.downloadTokenStore,
      pushNotifications: this.pushNotifications,
      webPush: this.webPush ?? undefined,
      paseoHome: this.paseoHome,
      worktreesRoot: this.worktreesRoot,
      ...(this.daemonRuntimeConfig?.projectsFolder
        ? { projectsFolder: this.daemonRuntimeConfig.projectsFolder }
        : {}),
      agentManager: this.agentManager,
      messageQueue: this.messageQueue,
      agentStorage: this.agentStorage,
      messageReceipts: this.messageReceipts,
      agentMessages: this.agentMessages,
      ownerCommands: this.ownerCommands,
      creationService: this.creationService,
      projectRegistry: this.projectRegistry,
      workspaceRegistry: this.workspaceRegistry,
      workspaceLabelService: this.workspaceLabelService ?? undefined,
      directorySync: this.directorySync,
      scheduleService: this.scheduleService,
      checkoutDiffManager: this.checkoutDiffManager,
      github: this.github,
      workspaceGitService: this.workspaceGitService,
      workspaceRuntimeStore: this.workspaceRuntimeStore,
      workspaceAutoName: this.workspaceAutoName,
      workspaceMatchSuggestions: this.getWorkspaceMatchSuggestions(),
      daemonConfigStore: this.daemonConfigStore,
      pluginRuntime: this.pluginRuntime,
      orchestrationSkills: this.orchestrationSkills,
      mcpBaseUrl: this.mcpBaseUrl,
      stt: () => this.speech?.resolveStt() ?? null,
      sttLanguage: this.speech?.resolveSttLanguage() ?? "en",
      tts: () => this.speech?.resolveTts() ?? null,
      speechModels: this.speech,
      terminalManager: this.terminalManager,
      providerSnapshotManager: this.providerSnapshotManager,
      providerUsageService: this.providerUsageService,
      providerQuotaObservationService: this.providerQuotaObservationService,
      providerResetService: this.providerResetService,
      providerLoginService: this.providerLoginService,
      readAccountOrderStatus: this.readAccountOrderStatus,
      readProfileRouteFacts: this.readProfileRouteFacts,
      graphRuns: this.graphRuns,
      savedGraphs: this.graphRuns,
      graphPractice: this.graphPractice,
      worktreeStorage: this.worktreeStorage,
      hubExecutionAgents: options.hubExecutionAgents,
      hubRelationships: options.hubRelationships,
      servicePrincipals: options.servicePrincipals,
      agentGrants: options.agentGrants,
      principalLabel: options.principalLabel,
      serviceProxy: this.serviceProxy ?? undefined,
      scriptRuntimeStore: this.scriptRuntimeStore ?? undefined,
      workspaceSetupObservation: this.workspaceSetupObservation,
      workspaceSetupRuntime: this.workspaceSetupRuntime,
      onBranchChanged: this.onBranchChanged ?? undefined,
      getDaemonTcpPort: this.getDaemonTcpPort ?? undefined,
      getDaemonTcpHost: this.getDaemonTcpHost ?? undefined,
      serviceProxyPublicBaseUrl: this.serviceProxyPublicBaseUrl,
      resolveScriptHealth: this.resolveScriptHealth ?? undefined,
      voice: {
        turnDetection: () => this.speech?.resolveTurnDetection() ?? null,
      },
      voiceBridge: {
        registerVoiceSpeakHandler: (agentId, handler) => {
          if (this.voiceSpeakHandlers.has(agentId))
            throw new Error("Voice mode is already active for this agent");
          this.voiceSpeakHandlers.set(agentId, handler);
        },
        unregisterVoiceSpeakHandler: (agentId) => {
          this.voiceSpeakHandlers.delete(agentId);
        },
        registerVoiceCallerContext: (agentId, context) => {
          this.voiceCallerContexts.set(agentId, context);
        },
        unregisterVoiceCallerContext: (agentId) => {
          this.voiceCallerContexts.delete(agentId);
        },
      },
      dictation:
        this.dictation || this.speech
          ? {
              finalTimeoutMs: this.dictation?.finalTimeoutMs,
              stt: () => this.speech?.resolveDictationStt() ?? null,
              sttLanguage: this.speech?.resolveDictationSttLanguage() ?? "en",
              getSpeechReadiness: () => this.speech!.getReadiness(),
            }
          : undefined,
      serverId: this.serverId,
      daemonVersion: this.daemonVersion,
      daemonRuntimeConfig: this.daemonRuntimeConfig,
      getWebSocketRuntimeMetrics: () => this.lastRuntimeMetricsSnapshot,
    });
  }

  private clearPendingConnection(ws: WebSocketLike): PendingConnection | null {
    const pending = this.pendingConnections.get(ws);
    if (!pending) {
      return null;
    }
    if (pending.helloTimeout) {
      clearTimeout(pending.helloTimeout);
      pending.helloTimeout = null;
    }
    this.pendingConnections.delete(ws);
    return pending;
  }

  private async handleHello(params: {
    ws: WebSocketLike;
    message: WSHelloMessage;
    pending: PendingConnection;
  }): Promise<void> {
    const { ws, message, pending } = params;

    if (message.protocolVersion < 1) {
      this.clearPendingConnection(ws);
      pending.connectionLogger.warn(
        {
          receivedProtocolVersion: message.protocolVersion,
          expectedProtocolVersion: WS_PROTOCOL_VERSION,
        },
        "Rejected hello due to protocol version mismatch",
      );
      await this.rejectHello(ws, message, "incompatible_protocol");
      return;
    }

    pending.authenticating = true;
    if (!pending.admission && !(await this.admitPendingHello(ws, message, pending))) return;

    const clientId = message.clientId.trim();
    if (clientId.length === 0) {
      this.clearPendingConnection(ws);
      pending.connectionLogger.warn("Rejected hello with empty clientId");
      try {
        ws.close(WS_CLOSE_INVALID_HELLO, "Invalid hello");
      } catch {
        // ignore close errors
      }
      return;
    }

    const pluginId = this.pluginSocketIds.get(ws);
    const expectedPluginClientId = pluginId ? createPluginClientId(pluginId) : null;
    if (
      (expectedPluginClientId !== null && clientId !== expectedPluginClientId) ||
      (expectedPluginClientId === null && isPluginClientId(clientId))
    ) {
      this.clearPendingConnection(ws);
      pending.connectionLogger.warn({ clientId }, "Rejected reserved plugin clientId");
      ws.close(WS_CLOSE_INVALID_HELLO, "Invalid plugin clientId");
      return;
    }

    this.clearPendingConnection(ws);
    let admitted = pending.admission;
    if (!admitted) throw new Error("Admitted hello has no session admission");
    if (message.sessionPermissions)
      admitted = {
        ...admitted,
        permissions: admitted.permissions.filter((permission) =>
          message.sessionPermissions!.includes(permission),
        ),
      };
    pending.admission = admitted;
    pending.identity.clientId = clientId;
    if (message.appVersion) {
      pending.identity.appVersion = message.appVersion;
    }
    const sessionKey = sessionConnectionKey(
      admitted.principalId,
      clientId,
      message.sessionPermissions,
      admitted.signedInAt,
    );
    const existing = pluginId ? undefined : this.externalSessionsByKey.get(sessionKey);
    this.runtimeMetrics.traffic.hello({
      connectionId: pending.identity.connectionId,
      continuityKey: sessionKey,
      clientType: message.clientType,
      resumed: existing !== undefined,
      routed: message.routed === true,
    });
    if (existing) {
      this.resumeSession({ ws, message, pending, existing });
      return;
    }

    this.openNewSession({ ws, message, pending, admitted, clientId, sessionKey, pluginId });
  }

  /** The rest of a hello that resumes nothing: a new session, unless the principal is full. */
  private openNewSession(params: {
    ws: WebSocketLike;
    message: WSHelloMessage;
    pending: PendingConnection;
    admitted: SessionAdmission;
    clientId: string;
    sessionKey: string;
    pluginId: string | undefined;
  }): void {
    const { ws, message, pending, admitted, clientId, sessionKey, pluginId } = params;
    if (this.sharingSessionsFull(admitted.principalId)) {
      this.closePhysicalSocket({
        ws,
        logMessage: "Refused sharing session over the session limit",
      });
      return;
    }

    const connectionLogger = pending.connectionLogger.child({ clientId });
    this.incrementRuntimeCounter("helloNew");
    const connection = this.createSessionConnection({
      sessionKey,
      ws,
      clientId,
      appVersion: message.appVersion ?? null,
      clientCapabilities: message.capabilities ?? null,
      connectionLogger,
      lifecycle: pluginId ? { kind: "ephemeral-plugin", pluginId } : { kind: "reconnectable" },
      admission: admitted,
      clientType: message.clientType,
      directLocal: pending.identity.directLocal,
    });
    connection.permissionCeiling = message.sessionPermissions;
    connection.session.setRouted(message.routed === true);
    connection.session.setSourceRouted(ws, message.routed === true);
    connection.session.setSourceHostLink(ws, hostLinkOf(ws, message));
    this.assignHostSource(connection, message, admitted.principalId, pluginId);
    this.sessions.set(ws, connection);
    if (connection.lifecycle === "reconnectable") {
      this.externalSessionsByKey.set(sessionKey, connection);
    }
    pending.identity.sessionId = connection.session.getSessionId();
    this.sendHelloResponse(ws, connection, message);
    connection.connectionLogger.info(
      {
        ...toConnectionLogFields(pending.identity),
        resumed: false,
        totalSessions: this.sessions.size,
      },
      "Client connected via hello",
    );
  }

  /**
   * True when a sharing principal already holds as many sessions as allowed, counting
   * those waiting out their reconnect grace. The session key includes the client ID,
   * which the guest chooses, so a new ID per hello would otherwise leave a session
   * behind each time. A hello that resumes an existing session is never refused.
   */
  private sharingSessionsFull(principalId: string): boolean {
    if (!isSharingRestrictedPrincipal(principalId)) return false;
    let held = 0;
    for (const connection of this.externalSessionsByKey.values()) {
      if (connection.principalId === principalId) held += 1;
    }
    return held >= PERSON_LIMITS.sessions;
  }

  private handleHelloSafely(params: {
    ws: WebSocketLike;
    message: WSHelloMessage;
    pending: PendingConnection;
  }): Promise<void> {
    return this.handleHello(params).catch((error: unknown) => {
      try {
        this.handleRawMessageError({
          ws: params.ws,
          data: "",
          error,
          log: params.pending.connectionLogger,
        });
      } catch {
        // The error reporter must not turn a connection failure into a process failure.
      } finally {
        try {
          params.ws.close(WS_CLOSE_INVALID_HELLO, "Invalid hello");
        } catch {
          // The transport may already be closed.
        }
      }
    });
  }

  private async admitPendingHello(
    ws: WebSocketLike,
    message: WSHelloMessage,
    pending: PendingConnection,
  ): Promise<boolean> {
    if (pending.admission) return true;
    try {
      const resolved = await resolveSessionAdmission({
        credential: message.auth,
        passwordHash: this.passwordHash,
        localCredential: this.credentialSource?.localCredential?.() ?? null,
        desktopCredential: this.credentialSource?.desktopCredential?.() ?? null,
        directLocal: pending.identity.directLocal,
        servicePrincipals: this.servicePrincipals,
      });
      if (this.pendingConnections.get(ws) !== pending) return false;
      if ("rejection" in resolved) {
        this.clearPendingConnection(ws);
        await this.rejectHello(ws, message, resolved.rejection);
        return false;
      }
      if (!servicesHelloIsCompatible(resolved.admission, message)) {
        this.clearPendingConnection(ws);
        await this.rejectHello(ws, message, "incompatible_protocol");
        return false;
      }
      pending.admission = resolved.admission;
      this.scheduleAdmissionExpiry(resolved.admission);
      // An admission that arrives with the hello is counted here; one known at attach
      // was counted there. A refused socket is closed, which ends this hello.
      return this.limitSharingSocket(ws, resolved.admission);
    } catch (error) {
      pending.connectionLogger.error({ err: error }, "Failed to resolve hello credential");
      if (this.pendingConnections.get(ws) === pending) {
        this.clearPendingConnection(ws);
        await this.rejectHello(ws, message, "incorrect_password");
      }
      return false;
    }
  }

  private async rejectHello(
    ws: WebSocketLike,
    hello: WSHelloMessage,
    reason: "password_required" | "incorrect_password" | "incompatible_protocol",
  ): Promise<void> {
    // Older clients discard unknown frames, then use the close code and reason.
    // They never send hello.auth, so avoid sending an unknown envelope to them.
    if (hello.auth || hello.capabilities?.[CLIENT_CAPS.helloRejection] === true) {
      try {
        const payload = JSON.stringify({ type: "hello.rejected", reason, accepts: ["password"] });
        await this.outboundQueue(ws).enqueue({
          priority: "control",
          frameBytes: outboundFrameByteLength(payload),
          send: () => ws.send(payload),
        });
      } catch {
        // The close reason remains the compatibility signal.
      }
    }
    const closeReason = {
      password_required: "Password required",
      incorrect_password: "Incorrect password",
      incompatible_protocol: "Incompatible protocol version",
    }[reason];
    try {
      ws.close(
        reason === "incompatible_protocol"
          ? WS_CLOSE_INCOMPATIBLE_PROTOCOL
          : WS_CLOSE_DAEMON_AUTH_FAILED,
        closeReason,
      );
    } catch {
      // Ignore a transport that closed while the rejection was sent.
    }
  }

  private resumeSession(params: {
    ws: WebSocketLike;
    message: WSHelloMessage;
    pending: PendingConnection;
    existing: ReconnectableSessionConnection;
  }): void {
    const { ws, message, pending, existing } = params;
    this.incrementRuntimeCounter("helloResumed");
    if (existing.externalDisconnectCleanupTimeout) {
      clearTimeout(existing.externalDisconnectCleanupTimeout);
      existing.externalDisconnectCleanupTimeout = null;
    }
    for (const socket of existing.sockets) {
      this.hostLinks.get(socket)?.close("permission_denied");
      this.hostLinks.delete(socket);
    }
    existing.permissionCeiling = message.sessionPermissions;
    existing.session.setPermissions(pending.admission!.permissions);
    existing.session.setAgentGrants(pending.admission!.agentGrants);
    // Per socket: sockets already on the session keep the kind their own hello proved.
    existing.session.setSourceCredential(ws, pending.admission!.credential ?? null);
    existing.session.setSourceDirectLocal(ws, pending.identity.directLocal);
    // The resuming socket's own declared type, not the type of the socket that opened the session.
    existing.clientType = message.clientType;
    existing.session.setSourceClientType(ws, message.clientType);
    existing.session.setSourceRouted(ws, message.routed === true);
    existing.session.setSourceHostLink(ws, hostLinkOf(ws, message));
    this.assignHostSource(existing, message, pending.admission!.principalId);
    const newAppVersion = message.appVersion ?? null;
    if (newAppVersion && newAppVersion !== existing.appVersion) {
      existing.appVersion = newAppVersion;
      existing.session.updateAppVersion(newAppVersion);
    }
    const newClientCapabilities = message.capabilities ?? null;
    // COMPAT(selectiveAgentTimeline): added in v0.1.106. Every capable resumed
    // hello resets membership before server_info so stale retained-session
    // state cannot leak. Remove after 2027-01-12.
    existing.session.updateClientCapabilities(newClientCapabilities, ws, newAppVersion);
    if (
      JSON.stringify(existing.clientCapabilities ?? null) !==
      JSON.stringify(newClientCapabilities ?? null)
    ) {
      existing.clientCapabilities = newClientCapabilities;
    }
    existing.sockets.add(ws);
    this.sessions.set(ws, existing);
    pending.identity.sessionId = existing.session.getSessionId();
    this.sendHelloResponse(ws, existing, message);
    pending.connectionLogger.info(
      {
        ...toConnectionLogFields(pending.identity),
        resumed: true,
        totalSessions: this.sessions.size,
      },
      "Client connected via hello",
    );
  }

  private assignHostSource(
    connection: SessionConnection,
    hello: WSHelloMessage,
    principalId: string,
    pluginId?: string,
  ): void {
    if (pluginId) return;
    const producer = hello.producer;
    const sourceId =
      hello.routed && producer
        ? `route:${[principalId, producer.serverId, producer.sourceId].map(encodeURIComponent).join(":")}`
        : principalId;
    connection.session.setHostSource(sourceId);
  }

  private previewControlFeatures(): Record<string, boolean> {
    if (!this.passwordHash) return {};
    return {
      previewRestart: true,
      previewStop: true,
      previewStopOutcome: true,
      ...(cachedPreviewBrokerSupportsRetire() ? { previewRetire: true } : {}),
    };
  }

  /**
   * Offered, with the account's name, only to a connection that could run a command: the
   * owner's app, signed in with the daemon password, connected directly.
   */
  private ownerCommandOffer(
    session: Session,
    socket: WebSocketLike,
  ): {
    account: { ownerCommandAccount?: string };
    feature: { ownerCommand?: true; ownerCommandOrigin?: true; ownerCommandSubmissionKey?: true };
  } {
    const offered =
      !!this.passwordHash &&
      session.allowsPermission("workspace.write") &&
      session.ownerCommandRefusal(socket) === null;
    if (!offered) return { account: {}, feature: {} };
    return {
      account: { ownerCommandAccount: ownerCommandAccount() },
      feature: { ownerCommand: true, ownerCommandOrigin: true, ownerCommandSubmissionKey: true },
    };
  }

  private webPushFeatures(session: Session, socket: WebSocketLike) {
    // COMPAT(webPush): added 2026-12-15, remove gate after 2027-06-15.
    return this.webPush && session.canManageWebPush(socket)
      ? { webPush: true, webPushPublicKey: this.webPush.publicKey }
      : {};
  }

  private sharingFeatures(): { sharing?: true } {
    return this.sharingRuntime ? { sharing: true } : {};
  }

  private buildExecutionNodeFeatures(session: Session, socket: WebSocketLike) {
    const liveAttachAllowed = session.canMutateExecutionNodes(socket);
    return {
      // COMPAT(executionNodes): added in 26.12.1302, remove after 2027-06-15 once daemon floor >= 26.12.1302.
      executionNodes: true,
      // COMPAT(executionNodesLiveAttach): added in 26.12.1500, remove after 2027-06-15 once daemon floor >= 26.12.1500.
      executionNodesLiveAttach: true,
      // COMPAT(workerNodeSharing): added 2026-12-15, remove gate after 2027-06-15 when all supported Hosts advertise it.
      workerNodeSharing: true,
      // COMPAT(workerNodeSharingDefault): added 2026-12-23, remove gate after 2027-06-23 when all supported Hosts advertise it.
      workerNodeSharingDefault: true,
      // COMPAT(agentFeatureKeepProfile): added 2026-12-23, remove gate after 2027-06-23 when all supported Hosts advertise it.
      agentFeatureKeepProfile: true,
      // COMPAT(agentProfileNodeAccess): added 2026-12-19, remove gate after 2027-06-19 when all supported Hosts advertise it.
      agentProfileNodeAccess: true,
      // COMPAT(executionNodesLiveAttach): added in 26.12.1500, remove after 2027-06-15 once daemon floor >= 26.12.1500.
      executionNodesLiveAttachAllowed: liveAttachAllowed,
      // COMPAT(executionNodesLiveAttach): added in 26.12.1500, remove after 2027-06-15 once daemon floor >= 26.12.1500.
      ...(!liveAttachAllowed
        ? {
            executionNodesLiveAttachReason: !this.passwordHash
              ? ("password_not_configured" as const)
              : ("session_not_eligible" as const),
          }
        : {}),
      // COMPAT(executionNodeUpdate): added in 26.12.1500, remove after 2027-06-15 once daemon floor >= 26.12.1500.
      executionNodeUpdate: true,
      // COMPAT(executionNodeRename): added in 26.12.2401, remove after 2027-06-24 once daemon floor >= 26.12.2401.
      executionNodeRename: true,
    };
  }

  /** Plugin providers whose own CLI login this socket may start; empty where the gate refuses. */
  private pluginDeviceLoginProviders(session: Session, socket: WebSocketLike): string[] {
    if (!session.canRunHostDeviceLogin(socket)) return [];
    return this.providerSnapshotManager.deviceLoginProviders();
  }

  private buildServerInfoStatusPayload(
    session: Session,
    socket: WebSocketLike,
  ): ServerInfoStatusPayload {
    const leanAvailable = this.pluginRuntime?.supportsLeanFactoryReads?.() === true;
    const ownerCommand = this.ownerCommandOffer(session, socket);
    return {
      status: "server_info",
      protocolVersion: WS_PROTOCOL_VERSION,
      serverId: this.serverId,
      hostname: getHostName(),
      version: this.daemonVersion,
      // COMPAT(serverBuildRevision): added 2026-12-23; display only.
      ...(this.buildRevision ? { build: this.buildRevision } : {}),
      sourceId: session.getHostSourceId(),
      permissions: session.getPermissions(),
      // COMPAT(desktopManaged): added in v0.1.X, remove optional parsing after 2027-01-16.
      desktopManaged: this.daemonRuntimeConfig?.desktopManaged === true,
      // COMPAT(projectsRoot): added 2026-10-22, remove gate after 2027-04-22.
      ...(this.daemonRuntimeConfig?.projectsFolder
        ? { projectsRoot: this.daemonRuntimeConfig.projectsFolder.root }
        : {}),
      ...(this.serverCapabilities ? { capabilities: this.serverCapabilities } : {}),
      ...ownerCommand.account,
      features: {
        // COMPAT(workspaceTitleSuggestions): added in v0.7.2, remove gate after 2027-03-10.
        // Advertise RPC support independently of catalog freshness.
        workspaceTitleSuggestions: true,
        // COMPAT(agentTitleSuggestions): added 2026-12-19, remove gate after 2027-06-19.
        agentTitleSuggestions: true,
        ...(leanAvailable ? { factoryLean: true } : {}),
        ...(this.pluginRuntime?.supportsLeanFactorySetup?.() ? { factoryLeanSetup: true } : {}),
        // COMPAT(workspaceMatchSuggestions): added in v26.11, remove gate after 2027-06-30.
        workspaceMatchSuggestions: true,
        connectedHosts: true,
        hostMultiplexing: true,
        ...this.buildExecutionNodeFeatures(session, socket),
        ...this.webPushFeatures(session, socket),
        // COMPAT(sharing): added in 26.12.2401, remove gate after 2027-06-24 once daemon floor >= 26.12.2401.
        // Advertised only when the owner switched sharing on.
        ...this.sharingFeatures(),
        // COMPAT(servicePrincipals): added 2026-11-03, remove gate after 2027-05-03.
        servicePrincipals: true,
        // COMPAT(serviceAgentGrants): added 2026-11-03, remove gate after 2027-05-03.
        serviceAgentGrants: true,
        agentToolAccess: true,
        // COMPAT(relayProtectedSecurity): added in v0.13.0, remove gate after 2027-04-21.
        relayProtectedSecurity: true,
        usageSetting: true,
        usageSources: true,
        ownedSubscriptions: true,
        binaryChunkingV1: true,
        agentRequestReceipts: true,
        workspaceRequestReceipts: true,
        creationLifecycle: true,
        hubAgentRpc: true,
        backgroundWorkspaces: true,
        // COMPAT(directorySync): added in v0.3.x, remove gate after 2027-02-12.
        directorySync: true,
        // COMPAT(directorySyncPagination): added 2026-11-30, remove gate after 2027-05-30.
        directorySyncPagination: true,
        // COMPAT(agentDirectorySummary): added 2026-11-30, remove gate after 2027-05-30.
        agentDirectorySummary: true,
        // COMPAT(timelineOmitAgent): added 2026-11-30, remove gate after 2027-05-30.
        timelineOmitAgent: true,
        // COMPAT(workspaceLabels): added in v0.5.0, remove after 2027-08-14.
        ...(this.workspaceLabelService
          ? { workspaceLabels: true, workspaceLabelNeutralColors: true }
          : {}),
        // COMPAT(workspaceSetupRun): added in v0.7.3, remove gate after 2027-09-02.
        workspaceSetupRun: true,
        // COMPAT(localProjectConfig): added in Vorteo 2026-10, remove gate after 2027-04-22.
        localProjectConfig: true,
        // COMPAT(previewStatus): added in Vorteo 2026-11, remove gate after 2027-05-23.
        previewStatus: true,
        // COMPAT(previewRestart): added in Vorteo 2026-11, remove gate after 2027-05-23.
        // Restart accepts only password-admitted sessions, so a daemon without a password
        // has no session that could use it.
        // COMPAT(previewStopOutcome): added in Vorteo 2026-11, remove gate after 2027-05-23.
        // Outcomes name their mode, so a client can word a failed stop as a stop.
        // COMPAT(previewRetire): added in Vorteo 2026-12, remove gate after 2027-06-30.
        // Advertised only when the running broker consumer positively reports `capabilities.retire`.
        ...this.previewControlFeatures(),
        // COMPAT(ownerCommand): added in Vorteo 2026-12, remove gate after 2027-06-05.
        ...ownerCommand.feature,
        workspaceSetupObservation: true,
        workspaceSortTimes: true,
        // COMPAT(providersSnapshot): keep optional until all clients rely on snapshot flow.
        providersSnapshot: true,
        // COMPAT(providerQuotaObservation): added in v0.7.2, remove gate after 2027-03-14.
        providerQuotaObservation: true,
        // COMPAT(gatewayTest): added 2026-12-09, remove gate after 2027-06-09.
        gatewayTest: true,
        scheduleConfigurationRevision: true,
        // Policy-aware scheduling fails closed when its execution backend is unavailable.
        scheduleQuotaPolicy: true,
        // COMPAT(scheduleProfileId): added 2026-12-20, remove gate after 2027-06-20 when all supported Hosts advertise it.
        scheduleProfileId: true,
        estimatedHourlyQuota: true,
        prepaidQuotaAuthorization: true,
        // COMPAT(providersSnapshotCwd): added in v0.3.2, remove gate after 2027-02-10.
        providersSnapshotCwd: true,
        // COMPAT(checkoutForgeSetAutoMerge): added in v0.2.0-beta.1. Remove the
        // feature gate and legacy fallback after 2027-01-17 once the supported
        // daemon floor is >= v0.2.0.
        checkoutForgeSetAutoMerge: true,
        // COMPAT(checkoutGithubSetAutoMerge): added in v0.1.75 and retained as
        // the fallback for checkoutForgeSetAutoMerge. Stop advertising it after
        // 2027-01-17 once supported floors are >= v0.2.0.
        checkoutGithubSetAutoMerge: true,
        // COMPAT(githubCheckDetails): added in v0.1.92 and retained as the
        // fallback for forgeCheckDetails. Stop advertising it after 2027-01-17
        // once supported floors are >= v0.2.0.
        githubCheckDetails: true,
        // COMPAT(forgeCheckDetails): added in v0.2.0-beta.1. Remove the feature
        // gate and legacy fallback after 2027-01-17 once the supported daemon
        // floor is >= v0.2.0.
        forgeCheckDetails: true,
        // COMPAT(forgeSearch): added in v0.2.0-beta.1. Remove the feature gate
        // and legacy fallback after 2027-01-17 once the supported daemon floor
        // is >= v0.2.0.
        forgeSearch: true,
        // COMPAT(daemonStatusRpc): added in v0.1.76, remove gate after 2026-11-18.
        dashboardMetrics: true,
        dashboardScopedMetrics: dashboardScopedHistoryAvailable,
        // COMPAT(dashboardNamedSources): added 2026-12-12; samples carry `namedSources`.
        dashboardNamedSources: true,
        ...(this.advertiseDaemonStatusRpc ? { daemonStatusRpc: true } : {}),
        // COMPAT(daemonConfigReload): added in v0.4.0, remove gate after 2027-02-14.
        daemonConfigReload: true,
        guardedOriginAdmission: Boolean(
          this.serverId && this.daemonConfigStore.hasOriginAdmissionOwner(),
        ),
        // COMPAT(speechSettings): added in v0.12.0, remove gate after 2027-04-18.
        speechSettings: true,
        // COMPAT(relayConfig): added in v0.2.6, remove gate after 2027-01-31.
        ...(this.advertiseRelayConfig ? { relayConfig: true } : {}),
        // COMPAT(pushTokenRevocation): added in v0.3.2, remove gate after 2027-02-10.
        pushTokenRevocation: true,
        // COMPAT(plugins): added in v0.3.0, remove gate after 2027-08-07.
        plugins: true,
        pluginManagement: true,
        pluginGitManagement: true,
        pluginSourceInstallation: true,
        pluginPinnedInstallation: true,
        pluginBuiltinProviders: true,
        pluginDirectoryBindings: true,
        pluginSourceUpdates: true,
        pluginLogs: true,
        // COMPAT(pluginThemes): added in v0.5.0, remove gate after 2027-08-20.
        pluginThemes: true,
        pluginSettings: true,
        pluginTimelineItems: true,
        // COMPAT(pluginSubscriptions): added in v0.15.0, remove gate after 2027-05-02.
        pluginSubscriptions: true,
        // COMPAT(skillManagement): added in v0.4.0, remove gate after 2027-08-16.
        skillManagement: true,
        skillSelectionPreview: true,
        skillLibrary: true,
        skillPackageTransfer: true,
        // COMPAT(idleRuntimeCleanupSetting): added in v0.13.0, remove gate after 2027-04-26.
        idleRuntimeCleanupSetting: true,
        // COMPAT(blockedWorkReviewSetting): added 2026-11-09, remove gate after 2027-05-09.
        blockedWorkReviewSetting: true,
        // COMPAT(accountQuotaPolicy): added 2026-11-20, retain until 2027-05-20. Storage only.
        accountQuotaPolicy: true,
        // COMPAT(claudeModelFamilyLimits): added 2026-12-07, retain until 2027-06-07. Holds and
        // the account gate scope a Claude limit to the model family it names.
        claudeModelFamilyLimits: true,
        // COMPAT(presetFenceSetting): added 2026-11-23, retain until 2027-05-23. The daemon reads
        // `presetFence` and accepts changes only from the owner's app.
        presetFenceSetting: true,
        // COMPAT(forwardedGovernance): added 2026-11-23, retain until 2027-05-23. This daemon
        // stores the governance a Host forwards on a host-link create (#360 C2).
        forwardedGovernance: true,
        // COMPAT(checklistWakeConditions): added 2026-11-18, retain until 2027-05-18.
        checklistWakeConditions: this.agentManager.supportsChecklistWakeConditions(),
        resumeOnStartupSetting: true,
        // COMPAT(terminalRestoreModes): added in v0.1.81, remove gate after 2026-11-23.
        "terminal-restore-modes": true,
        // COMPAT(terminalInputModeReplay): added in v0.2.6, remove gate after 2027-02-02.
        "terminal-input-mode-replay": true,
        // COMPAT(terminalSizeOwnership): added in v0.2.6, remove gate after 2027-02-02.
        "terminal-size-ownership": true,
        // COMPAT(terminalGraphemeWidths): added in v0.15.0, remove gate after 2027-05-01.
        "terminal-grapheme-widths": true,
        workspaceTerminals: true,
        // COMPAT(rewind): added in v0.1.X, drop the gate when floor >= v0.1.X.
        rewind: true,
        // COMPAT(rewindProgress): added 2026-12-19, remove after 2027-06-19 once all supported daemons advertise it.
        rewindProgress: true,
        // COMPAT(agentTimelinePromptIndex): added in v0.2.X, drop the gate when floor >= v0.2.X.
        agentTimelinePromptIndex: true,
        // COMPAT(agentTimelinePromptIndexAfterSeq): added in v0.11.0, remove gate after 2027-04-29.
        agentTimelinePromptIndexAfterSeq: true,
        // COMPAT(agentHistorySearch): added in v0.3.0, remove gate after 2027-02-07.
        agentHistorySearch: true,
        // COMPAT(agentHistoryMessageSearch): added in v26.12, remove gate after 2027-06-08.
        agentHistoryMessageSearch: true,
        // COMPAT(checkoutRefresh): added in v0.1.86, remove gate after 2026-11-29.
        checkoutRefresh: true,
        // COMPAT(workspaceMultiplicity): added in v0.1.97, drop the gate when floor >= v0.1.97
        workspaceMultiplicity: true,
        workspaceProjectMembership: true,
        // COMPAT(workspaceSharedFiles): added in v0.15.0, remove gate after 2027-05-18.
        workspaceSharedFiles: true,
        workspaceProjectPlacement: true,
        projectSync: true,
        workspaceCreateProjectMembership: true,
        workspaceTaskEnvironments: true,
        idleRestart: true,
        gracefulRestart: true,
        restartDrainObservation: true,
        restartContinuation: this.agentManager.supportsRestartContinuation(),
        heldIdleRestart: this.maintenanceRestart?.supported() === true,
        restartDrainStop: true,
        restartImpactTurnStart: true,
        // COMPAT(projectRemove): added in v0.1.97, drop the gate when floor >= v0.1.97.
        projectRemove: true,
        // COMPAT(projectAdd): added in v0.1.97, drop the gate when floor >= v0.1.97.
        projectAdd: true,
        projectDirectoryBrowsing: true,
        // COMPAT(projectsRoot): added 2026-10-22, remove gate after 2027-04-22.
        projectsRoot: this.daemonRuntimeConfig?.projectsFolder !== undefined,
        // COMPAT(projectList): added in v0.2.4, drop the gate when floor >= v0.2.4.
        projectList: true,
        // COMPAT(projectSuggestions): added in v0.14.1, remove gate after 2027-05-01.
        projectSuggestions: true,
        // COMPAT(worktreeRestore): keep through 2027-01-11 for clients older than v0.1.105.
        worktreeRestore: true,
        // COMPAT(workspaceRecovery): added in v0.1.105, remove after 2027-01-11 once daemon floor >= v0.1.105.
        workspaceRecovery: true,
        workspaceRecoveryGuard: true,
        // COMPAT(workspaceFileEditing): added in v0.2.0, remove after 2027-01-18 once daemon floor >= v0.2.0.
        workspaceFileEditing: true,
        // COMPAT(fileByteWrites): added in v0.13.0, remove gate after 2027-04-20.
        fileByteWrites: true,
        // COMPAT(fileTransferCancel): added 2027-01-01, remove gate after 2027-07-01.
        fileTransferCancel: true,
        // COMPAT(providerUsageList): added in v0.1.98, drop the gate when daemon floor >= v0.1.98.
        providerUsageList: true,
        // COMPAT(foundAccounts): added 2026-12-12; a found sign-in nobody chose that is not ready
        // is published as unavailable and off with `detected`, and nothing reads its login.
        foundAccounts: true,
        providerResetManagement: true,
        providerResetCreditSelection: true,
        // COMPAT(accountOrderStatus): added 2026-12-09, remove gate after 2027-06-09.
        accountOrderStatus: this.readAccountOrderStatus !== undefined,
        // COMPAT(accountOrderFloor): added 2026-12-24, remove gate after 2027-06-24.
        accountOrderFloor: true,
        codexAccountCreation: true,
        claudeAccountCreation: true,
        gatewayAccountCreation: true,
        installationGatewayAccounts: true,
        // COMPAT(genericAccountCreation): added after v26.12.1401; older daemons omit it and older apps ignore it.
        genericAccountCreation: true,
        claudeFullSignIn: true,
        // COMPAT(claudeSignInUpgrade): added after v26.11.206, remove gate after 2027-05-02.
        claudeSignInUpgrade: true,
        codexInstallationSignIn: true,
        // COMPAT(codexAccountAdoption): added after v26.11.2100, remove gate after 2027-05-24.
        codexAccountAdoption: true,
        // COMPAT(codexLegacyPinByPath): added after v26.11.2100, remove gate after 2027-05-25.
        codexLegacyPinByPath: true,
        // COMPAT(codexLegacySessionHold): added after v26.11.2100, remove gate after 2027-05-26.
        codexLegacySessionHold: true,
        providerSecretDelivery: true,
        speechSecretDelivery: true,
        gatewayKeyDelivery: true,
        providerCredentialRemoval: true,
        providerOrdering: true,
        // COMPAT(pluginDeviceLogin): added 2026-12-19. Apps without it show the sign-in command.
        pluginDeviceLogin: this.pluginDeviceLoginProviders(session, socket),
        // COMPAT(providerLoginOwnerApp): added 2026-12-19. Apps without it see the refusal error.
        providerLoginAllowed: session.canMutateExecutionNodes(socket),
        providerAccountLogin: Object.values(
          this.providerSnapshotManager.getAgentManagerProviderState().clients,
        ).some((client) => Boolean(client?.openAccountLoginSession)),
        // COMPAT(agentDetach): added in v0.1.98, remove gate after 2026-12-19 once daemon floor >= v0.1.98.
        agentDetach: true,
        guardedWorkerArchive: true,
        finishedWorkerArchive: true,
        // COMPAT(archiveRefuseIfBusy): added 2026-12-19, remove after 2027-06-19.
        archiveRefuseIfBusy: true,
        // COMPAT(bulkWorkerArchive): added 2026-12-19, remove after 2027-06-19.
        bulkWorkerArchive: true,
        // COMPAT(agentMove): added 2026-12-08; gate moving a thread to another workspace.
        agentMove: true,
        // COMPAT(agentAttach): added 2026-12-23, remove the gate after 2027-06-23.
        agentAttach: true,
        agentGoals: true,
        agentContextBreakdown: true,
        heavyJobStatus: session.getPermissions().includes("daemon.read"),
        // COMPAT(graphRuns): added 2026-12-24; retain gate through 2027-06-24.
        graphRuns: this.offersGraphRuns(session, socket),
        usageLimitResume: true,
        signedOutAccountHold: true,
        // COMPAT(savedGraphs): added 2026-12-24; retain gate through 2027-06-24.
        savedGraphs: this.offersGraphRuns(session, socket),
        // COMPAT(graphPractice): added 2026-12-25; retain gate through 2027-06-25.
        graphPractice: this.offersGraphPractice(session, socket),
        // COMPAT(worktreeStorage): added 2026-12-27; retain gate through 2027-06-27.
        worktreeStorage: this.offersWorktreeStorage(session, socket),
        // COMPAT(providerUsageForecast): added 2026-12-06, remove gate after 2027-06-06.
        providerUsageForecast: true,
        // COMPAT(providerUsageRecentHistory): added 2026-12-23, remove gate after 2027-06-23.
        providerUsageRecentHistory: true,
        ...bootstrapReviewFeatures(this.coordinatorBootstrap),
        durableMessageQueue: true,
        // COMPAT(messageQueueEditHold): added 2026-11-27, remove gate after 2027-05-27.
        messageQueueEditHold: true,
        // COMPAT(messageQueueReview): added 2026-12-23, remove gate after 2027-06-23.
        messageQueueReview: true,
        // COMPAT(agentThinkingUpdate): added in v0.2.4, remove gate after 2027-01-28.
        agentThinkingUpdate: true,
        // COMPAT(daemonDiagnostics): added in v0.1.100, remove gate after 2026-12-25 once daemon floor >= v0.1.100.
        daemonDiagnostics: true,
        // COMPAT(daemonSelfUpdate): added in v0.1.93, remove gate after 2026-12-13.
        daemonSelfUpdate: this.daemonRuntimeConfig?.desktopManaged !== true,
        // COMPAT(terminalsSurviveRestart): added in v0.12.0, remove gate after 2027-04-21.
        terminalsSurviveRestart: true,
        // COMPAT(agentForkContext): added in v0.1.102, remove gate after 2026-12-28.
        agentForkContext: true,
        // COMPAT(agentForkContextCursor): added in v0.1.108, remove gate after 2027-01-14.
        agentForkContextCursor: true,
        // COMPAT(providerSubagents): added in v0.1.107, remove gate after 2027-01-12.
        providerSubagents: true,
        restoredProviderSubagentLists: true,
        agentTaskSnapshots: true,
        // COMPAT(agentBackgroundWork): added December 2026; agent snapshots carry backgroundWork.
        agentBackgroundWork: true,
        // COMPAT(agentSnapshotBadgeCounts): added 2026-12-15; agent snapshots carry
        // queuedMessageCount and activeProviderSubagentCount.
        agentSnapshotBadgeCounts: true,
        // COMPAT(agentStopSeen): added 2026-12-24; agent snapshots carry stopSeenByParentAt and
        // stopHandledByParentAt.
        agentStopSeen: true,
        // COMPAT(agentResultSummary): added 2026-12-24; agent snapshots carry resultSummary.
        agentResultSummary: true,
        // COMPAT(agentQuietSince): added 2026-12-24; agent snapshots carry quietSince.
        agentQuietSince: true,
        // COMPAT(workspaceTerminalFinished): added 2026-12-24; workspace descriptors carry
        // terminalFinished.
        workspaceTerminalFinished: true,
        agentChecklistMutations: true,
        checklistBlockedStatus: true,
        sidebarState: this.supportsSidebarState(),
        // COMPAT(sidebarStateEvents): added 2026-11-30; retain until the client floor includes it.
        sidebarStateEvents: this.supportsSidebarState(),
        // COMPAT(sidebarStateConditionalRead): added 2026-11-30; retain until the client floor includes it.
        sidebarStateConditionalRead: this.supportsSidebarState(),
        sidebarFolders: this.supportsSidebarState(),
        // COMPAT(sidebarPlacement): added 2026-11-03; retain until the client floor includes it.
        sidebarPlacement: this.supportsSidebarState(),
        // COMPAT(threadFolders): added 2026-12-19; retain until the client floor includes it.
        threadFolders: this.filesThreadsInFolders(),
        // COMPAT(finishedHelpers): added 2026-12-24, remove gate after 2027-06-24.
        finishedHelpers: this.hidesFinishedHelpers(),
        // COMPAT(threadSpots): added 2026-12-22; retain until the client floor includes it.
        threadSpots: this.filesThreadsInFolders(),
        // COMPAT(folderPlacesPerMachine): added 2026-12-23; retain until the client floor includes it; drop after 2027-06-23.
        folderPlacesPerMachine: this.filesThreadsInFolders(),
        // COMPAT(projectMigration): added 2026-12-24; retain until the client floor includes it; drop after 2027-06-24.
        projectMigration: this.filesThreadsInFolders(),
        // COMPAT(archiveLossCheck): added 2026-12-22; retain until the client floor includes it.
        archiveLossCheck: true,
        // COMPAT(scheduleEvents): added 2026-11-30; retain until the client floor includes it.
        scheduleEvents: true,
        checklistReviewStatus: true,
        checklistProgress: true,
        // COMPAT(checklistValidation): added 2027-01-01; retain until the client floor includes it.
        checklistValidation: true,
        // COMPAT(globalTasksProjection): added 2027-01-01; lean summary tasks and paginated history RPC.
        globalTasksProjection: true,
        agentJournal: true,
        // COMPAT(agentReplyModel): added in Vorteo 2026-12; retain until the client floor includes it,
        // revisit after 2027-06-05.
        agentReplyModel: true,
        // COMPAT(agentDefaultModel): added 2026-12-08; retain until the client floor includes it, after 2027-06-08.
        agentDefaultModel: true,
        // COMPAT(agentImportHold): added 2026-12-19; retain until the client floor includes it, after 2027-06-19.
        agentImportHold: true,
        // COMPAT(agentDeleteCheck): added 2026-12-24; retain until the client floor includes it, after 2027-06-24.
        agentDeleteCheck: true,
        // COMPAT(hostConversationSources): added 2026-12-19; retain until the client floor includes it, after 2027-06-19.
        hostConversationSources: true,
        // COMPAT(heldRefusalNotice): added 2026-12-19; retain until the client floor includes it, after 2027-06-19.
        heldRefusalNotice: true,
        // COMPAT(agentQuestions): added in v0.11.0-beta.3.vorteo.690; retain until the client floor includes it.
        agentQuestions: true,
        // COMPAT(agentQuestionInputs): added November 2026; retain until the client floor includes it.
        agentQuestionInputs: true,
        // COMPAT(agentQuestionMedia): added December 2026; retain until the client floor includes it.
        agentQuestionMedia: true,
        // COMPAT(agentQuestionReopen): added December 2026; retain until the client floor includes it.
        agentQuestionReopen: true,
        // COMPAT(agentQuestionAnswerMedia): added December 2026; retain until the client floor includes it.
        agentQuestionAnswerMedia: this.agentManager.previews !== null,
        // COMPAT(agentQuestionDismiss): added December 2026; retain until the client floor includes it.
        agentQuestionDismiss: true,
        // COMPAT(agentQuestionPostpone): added 2026-12-24; retain until the client floor includes it, after 2027-06-24.
        agentQuestionPostpone: true,
        // COMPAT(agentQuestionEscalation): added December 2026; retain until the client floor includes it.
        agentQuestionEscalation: true,
        // COMPAT(agentQuestionDefaultWake): added 2026-12-24; retain until the client floor includes it, after 2027-06-24.
        agentQuestionDefaultWake: true,
        // COMPAT(agentQuestionDelivery): added December 2026; retain until the client floor includes it.
        agentQuestionDelivery: true,
        // COMPAT(agentCreatedBy): added November 2026; retain until the client floor includes it.
        agentCreatedBy: true,
        // COMPAT(previews): added November 2026; retain until the client floor includes it.
        previews: this.agentManager.previews !== null,
        // COMPAT(artifactsV2): added December 2026; retain until the client floor includes it.
        artifactsV2: this.agentManager.previews !== null,
        // COMPAT(artifactsArchive): added 2027-01-01; retain until the client floor includes it.
        artifactsArchive: this.agentManager.previews !== null,
        // COMPAT(previewModels): added 2027-01-01; retain until the client floor includes it.
        previewModels: this.agentManager.previews !== null,
        // COMPAT(previewsChangedEvents): added December 2026; retain until the client floor includes it.
        previewsChangedEvents: this.agentManager.previews !== null,
        // COMPAT(providerUsageChangedEvents): added 2026-12-24; retain until the client floor includes it.
        providerUsageChangedEvents: true,
        // COMPAT(previewsGlobalDelete): added December 2026; requires password-authenticated owner authority.
        previewsGlobalDelete: this.agentManager.previews !== null && Boolean(this.passwordHash),
        // COMPAT(projectedSubagentTimeline): added after v0.8.0, remove gates after 2027-03-14; retain advertisement.
        projectedSubagentTimeline: true,
        wholeTurnTimeline: true,
        agentTimelineHistoryRetry: true,
        // COMPAT(providerSubagentNesting): added in v0.7, remove gate after 2027-03-04.
        providerSubagentNesting: true,
        // COMPAT(workspacePinning): added in v0.1.107, remove gate after 2027-01-12.
        workspacePinning: true,
        workspaceLifecycle: true,
        factoryWorkspaceMembership: true,
        systemProject: true,
        systemProjectSource: true,
        // COMPAT(workspaceMarkUnread): added in v0.5.0, remove after 2027-08-20.
        workspaceMarkUnread: true,
        // COMPAT(hubRelationship): added in v0.1.X, drop the gate when floor >= v0.1.X.
        hubRelationship: true,
        // COMPAT(projectGithubClone): added in v0.1.108, remove gate after 2027-01-15.
        projectGithubClone: true,
        // COMPAT(workspaceGithubRepositorySearch): added in v0.1.108, remove gate after 2027-01-15.
        workspaceGithubRepositorySearch: true,
        // COMPAT(projectCreateDirectory): added in v0.1.108, remove gate after 2027-01-15.
        projectCreateDirectory: true,
        // COMPAT(commitsList): added in v0.1.110, remove gate after 2027-01-16.
        commitsList: true,
        // COMPAT(commitBaseClassification): added in v0.2.0, remove gate after 2027-01-23.
        commitBaseClassification: true,
        // COMPAT(providerRemoval): added in v0.1.105, drop the gate when floor >= v0.1.105.
        providerRemoval: true,
        hopliteProvider: this.providerSnapshotManager.supportsConfigRequiredProvider("hoplite"),
        // COMPAT(importSessionWorkspaceTarget): added in v0.1.110, remove gate after 2027-01-16.
        importSessionWorkspaceTarget: true,
        // COMPAT(importSessionSearch): added in v0.7.3, remove gate after 2027-03-02.
        importSessionSearch: true,
        // COMPAT(forgeProviders): added in v0.2.0-beta.1. Drop the gate after
        // 2027-01-17 once the supported daemon floor is >= v0.2.0.
        forgeProviders: true,
        // COMPAT(selectiveAgentTimeline): added in v0.1.106, remove after 2027-01-12.
        selectiveAgentTimeline: true,
        explicitEventSubscriptions: true,
        // COMPAT(canonicalSubmittedPrompts): added in v0.2.6, remove gate after 2027-01-30.
        canonicalSubmittedPrompts: true,
        agentMessageProvenance: true,
        agentMessageBatching: true,
        // COMPAT(stableProjectIdentity): added in v0.1.109, remove gate after 2027-01-15.
        stableProjectIdentity: true,
        // COMPAT(workspaceScriptManagement): added in v0.1.105, remove gate after 2027-01-10.
        workspaceScriptManagement: true,
        // COMPAT(projectCustomIcon): added in v0.2.0, remove after 2027-01-20.
        projectCustomIcon: true,
        // COMPAT(projectColors): added 2026-12-19, remove after 2027-06-19.
        projectColors: true,
        // COMPAT(fsEntryOps): added in v0.3.0, remove gate after 2027-02-08.
        fsEntryOps: true,
        // COMPAT(fsEntryDuplicate): added in v0.3.0, remove gate after 2027-02-09.
        fsEntryDuplicate: true,
        // COMPAT(checkoutDiscardChanges): added in v0.3.0, remove gate after 2027-02-08.
        checkoutDiscardChanges: true,
        checkoutDiffAll: true,
        // COMPAT(agentProfiles): added in v0.3.2, remove gate after 2027-02-11.
        agentProfiles: true,
        agentProfileLaunch: true,
        sharedProviderPreferences: Boolean(this.daemonConfigStore.get().sharedProviderPreferences),
        accountIndependentProfiles: Boolean(this.daemonConfigStore.get().sharedProviderPreferences),
        explicitWorkerAccounts: true,
        workerTeams: true,
        // COMPAT(workerFreeChoice): an empty list of worker links means free choice, and only
        // a profile's `delegation: "off"` stops its threads starting workers.
        workerFreeChoice: true,
        uncappedManagedWorkers: true,
        profileWorkflowAliases: Boolean(this.daemonConfigStore.get().sharedProviderPreferences),
        installationProfileAuthority: Boolean(
          this.daemonConfigStore.get().sharedProviderPreferences,
        ),
        profileLibrary: true,
        installationResourceBindings: true,
        // COMPAT(projectPolicies): added 2026-10-22, remove gate after 2027-04-22.
        installationProjectPolicies: true,
        // COMPAT(primaryConnection): added 2026-11-05, remove gate after 2027-05-05.
        primaryConnectionSetting: true,
        // COMPAT(primaryConnectionAutomatic): added 2026-11-25, remove gate after 2027-05-25.
        primaryConnectionAutomatic: true,
        // COMPAT(timeZoneSetting): added 2026-11-13, remove gate after 2027-05-13.
        timeZoneSetting: true,
        installationSettingsAuthority: true,
        installationProviderRemoval: true,
        // COMPAT(agentConfigApply): added in v0.3.2, remove gate after 2027-02-11.
        agentConfigApply: true,
        // COMPAT(agentProfileSwitch): added in Vorteo 2026-10, remove gate after 2027-04-22.
        agentProfileSwitch: true,
        // COMPAT(agentProfileSwitchRoute): added 2026-12-19, remove gate after 2027-06-19.
        agentProfileSwitchRoute: this.readProfileRouteFacts !== undefined,
        // COMPAT(agentProfileSwitchPreview): added 2026-11-17; retain gate through 2027-05-17.
        agentProfileSwitchPreview: true,
        // COMPAT(agentProfileSwitchRecordedContext): added 2026-12-05.
        agentProfileSwitchRecordedContext: true,
        agentProfileSwitchStopTurn: true,
        agentProfileSwitchAfterTurn: true,
        // COMPAT(agentProfileSwitchFullerRecord): added 2026-12-12.
        agentProfileSwitchFullerRecord: true,
        // COMPAT(agentProfileApplyUpdates): added 2026-12-19; retain gate through 2027-06-19.
        agentProfileApplyUpdates: true,
        // COMPAT(agentHistoryLookup): added 2026-12-06; retain the gate through 2027-06-06.
        agentHistoryLookup: true,
        // COMPAT(conversationImport): added 2026-12-07; retain gate through 2027-06-07.
        conversationImport: true,
        // COMPAT(conversationImportCancel): added 2026-12-07; retain gate through 2027-06-07.
        conversationImportCancel: true,
        // COMPAT(agentProviderRecovery): added in Vorteo 2026-10, remove gate after 2027-04-28.
        agentProviderRecovery: true,
        // COMPAT(agentNativeSessionCopy): added 2026-12-07, remove gate after 2027-06-07.
        agentNativeSessionCopy: true,
      },
    };
  }

  private createServerInfoMessage(session: Session, socket: WebSocketLike): WSOutboundMessage {
    return {
      type: "session",
      message: {
        type: "status",
        payload: this.buildServerInfoStatusPayload(session, socket),
      },
    };
  }

  private createDaemonConfigChangedMessage(config: MutableDaemonConfig): WSOutboundMessage {
    return wrapSessionMessage({
      type: "status",
      payload: {
        status: "daemon_config_changed",
        config,
      },
    });
  }

  private subscribeCapabilityAvailability(): void {
    this.unsubscribeBootstrapAvailability =
      this.coordinatorBootstrap?.subscribeAvailability?.(() =>
        this.broadcastCapabilitiesUpdate(),
      ) ?? null;
    this.unsubscribeLeanAvailability =
      this.pluginRuntime?.subscribe((id) => {
        if (id === "factory") this.broadcastCapabilitiesUpdate();
      }) ?? null;
  }

  private broadcastCapabilitiesUpdate(): void {
    // Sockets sharing a session can have different credentials and command offers.
    for (const [socket, { session }] of this.sessions) {
      if (!session.wantsSourceEvent(socket, "status.server_info")) continue;
      session.publishToSource(socket, {
        type: "status",
        payload: this.buildServerInfoStatusPayload(session, socket),
      });
    }
  }

  private broadcastDaemonConfigChanged(config: MutableDaemonConfig): void {
    this.broadcast(this.createDaemonConfigChangedMessage(config));
  }

  private bindSocketHandlers(ws: WebSocketLike): void {
    ws.on("message", (...args: unknown[]) => {
      const data = args[0] as InboundFrameData;
      if (!this.admitsSharingFrame(ws, data)) return;
      try {
        this.chunkedSocket(ws).receive(typeof data === "string" ? data : bufferFromWsData(data));
      } catch (error) {
        if (!(error instanceof ChunkedTransportProtocolError)) throw error;
        ws.close(1002, "Invalid chunked transport");
      }
    });

    ws.on("close", async (...args: unknown[]) => {
      this.outboundQueues?.get(ws)?.dispose();
      this.chunkedSockets.get(ws)?.close();
      const code = args[0];
      const reason = args[1];
      await this.detachSocket(ws, {
        code: typeof code === "number" ? code : undefined,
        reason,
      });
    });

    ws.on("error", async (...args: unknown[]) => {
      const error = args[0];
      const err = error instanceof Error ? error : new Error(String(error));
      const active = this.sessions.get(ws);
      const pending = this.pendingConnections.get(ws);
      const log = active?.connectionLogger ?? pending?.connectionLogger ?? this.logger;
      log.error({ err }, "Client error");
      await this.detachSocket(ws, { error: err });
    });
  }

  public resolveVoiceSpeakHandler(callerAgentId: string): VoiceSpeakHandler | null {
    return this.voiceSpeakHandlers.get(callerAgentId) ?? null;
  }

  public resolveVoiceCallerContext(callerAgentId: string): VoiceCallerContext | null {
    return this.voiceCallerContexts.get(callerAgentId) ?? null;
  }

  private async detachSocket(
    ws: WebSocketLike,
    details: {
      code?: number;
      reason?: unknown;
      error?: Error;
    },
  ): Promise<void> {
    this.outboundQueues?.get(ws)?.dispose();
    this.hostLinks.get(ws)?.close();
    this.hostLinks.delete(ws);
    this.releaseSharingSocket(ws);

    this.applicationSocketLease.release(ws);
    const identity = this.socketIdentities.get(ws);
    this.runtimeMetrics.traffic.close(identity?.connectionId);
    const identityFields = identity ? toConnectionLogFields(identity) : {};
    const pending = this.clearPendingConnection(ws);
    if (pending) {
      this.incrementRuntimeCounter("pendingDisconnected");
      pending.connectionLogger.info(
        {
          ...identityFields,
          code: details.code,
          reason: stringifyCloseReason(details.reason),
        },
        "Pending client disconnected",
      );
      this.socketIdentities.delete(ws);
      this.finishPluginSocketCleanup(ws);
      return;
    }

    const connection = this.sessions.get(ws);
    if (!connection) {
      if (identity) {
        this.logger.info(
          {
            ...identityFields,
            code: details.code,
            reason: stringifyCloseReason(details.reason),
          },
          "Client socket closed without active session",
        );
        this.socketIdentities.delete(ws);
      }
      this.finishPluginSocketCleanup(ws);
      return;
    }

    this.sessions.delete(ws);
    connection.sockets.delete(ws);
    connection.session.clearAgentTimelineSubscription(ws);
    this.socketIdentities.delete(ws);

    if (connection.sockets.size === 0) {
      if (connection.lifecycle === "ephemeral-plugin") {
        this.pluginSocketIds.delete(ws);
        await this.cleanupConnection(connection, "Plugin session disconnected");
        this.finishPluginSocketCleanup(ws);
        return;
      }
      if (connection.session.isRouted()) {
        await this.cleanupConnection(connection, "Routed session disconnected");
        return;
      }
      this.incrementRuntimeCounter("sessionDisconnectedWaitingReconnect");
      if (connection.externalDisconnectCleanupTimeout) {
        clearTimeout(connection.externalDisconnectCleanupTimeout);
      }
      const reconnectGraceMs = resolveDisconnectGraceMs({
        principalId: connection.principalId,
        clientType: connection.clientType,
      });
      const timeout = setTimeout(() => {
        if (connection.externalDisconnectCleanupTimeout !== timeout) {
          return;
        }
        connection.externalDisconnectCleanupTimeout = null;
        void this.cleanupConnection(connection, "Client disconnected (grace timeout)");
      }, reconnectGraceMs);
      connection.externalDisconnectCleanupTimeout = timeout;

      connection.connectionLogger.info(
        {
          ...identityFields,
          code: details.code,
          reason: stringifyCloseReason(details.reason),
          reconnectGraceMs,
        },
        "Client disconnected; waiting for reconnect",
      );
      return;
    }

    if (connection.sockets.size > 0) {
      this.incrementRuntimeCounter("sessionSocketDisconnectedAttached");
      connection.connectionLogger.info(
        {
          ...identityFields,
          remainingSockets: connection.sockets.size,
          code: details.code,
          reason: stringifyCloseReason(details.reason),
        },
        "Client socket disconnected; session remains attached",
      );
      return;
    }

    await this.cleanupConnection(connection, "Client disconnected");
    this.finishPluginSocketCleanup(ws);
  }

  private finishPluginSocketCleanup(ws: WebSocketLike): void {
    const resolve = this.pluginSocketCleanup.get(ws);
    if (!resolve) return;
    this.pluginSocketCleanup.delete(ws);
    resolve();
  }

  private async cleanupConnection(
    connection: SessionConnection,
    logMessage: string,
  ): Promise<void> {
    this.incrementRuntimeCounter("sessionCleanup");
    if (connection.lifecycle === "reconnectable" && connection.externalDisconnectCleanupTimeout) {
      clearTimeout(connection.externalDisconnectCleanupTimeout);
      connection.externalDisconnectCleanupTimeout = null;
    }

    for (const socket of connection.sockets) {
      this.runtimeMetrics.traffic.close(this.socketIdentities.get(socket)?.connectionId);
      this.sessions.delete(socket);
      this.socketIdentities.delete(socket);
    }
    connection.sockets.clear();
    if (connection.lifecycle === "reconnectable") {
      const existing = this.externalSessionsByKey.get(connection.sessionKey);
      if (existing === connection) {
        this.externalSessionsByKey.delete(connection.sessionKey);
      }
    }

    connection.connectionLogger.trace(
      { clientId: connection.clientId, totalSessions: this.sessions.size },
      logMessage,
    );
    // A CLI's own login dies with the connection that started it, after the reconnect grace.
    // Stopping it never holds up the session's own cleanup; shutdown disposes any still running.
    void this.providerLoginService.disconnect(connection.session).catch(() => undefined);
    this.releaseSharingConnection(connection);
    await connection.session.cleanup();
  }

  private handleInvalidInboundMessage(args: {
    ws: WebSocketLike;
    parsed: unknown;
    parsedMessage: { success: false; error: { message: string } } & Record<string, unknown>;
    pendingConnection: PendingConnection | undefined;
    activeConnection: SessionConnection | undefined;
    log: pino.Logger;
  }): void {
    const { ws, parsed, parsedMessage, pendingConnection, activeConnection, log } = args;
    this.incrementRuntimeCounter("validationFailed");
    if (pendingConnection) {
      pendingConnection.connectionLogger.warn(
        { error: parsedMessage.error.message },
        "Rejected pending message before hello",
      );
      this.clearPendingConnection(ws);
      try {
        ws.close(WS_CLOSE_INVALID_HELLO, "Invalid hello");
      } catch {
        // ignore close errors
      }
      return;
    }

    const requestInfo = extractRequestInfoFromUnknownWsInbound(parsed);
    const isUnknownSchema =
      requestInfo?.requestId != null &&
      typeof parsed === "object" &&
      parsed != null &&
      "type" in parsed &&
      (parsed as { type?: unknown }).type === "session";

    log.warn(
      {
        clientId: activeConnection?.clientId,
        requestId: requestInfo?.requestId,
        requestType: requestInfo?.requestType,
        error: parsedMessage.error.message,
      },
      "WS inbound message validation failed",
    );

    activeConnection?.session.delivery.protocolFailure(ws, {
      ...requestInfo,
      error: isUnknownSchema
        ? `Unknown request, try upgrading the daemon (currently v${this.daemonVersion})`
        : `Invalid message: ${parsedMessage.error.message}`,
      code: isUnknownSchema ? "unknown_schema" : "invalid_message",
    });
  }

  private maybeHandleBinaryFrame(params: {
    ws: WebSocketLike;
    buffer: Buffer;
    activeConnection: SessionConnection | undefined;
    log: pino.Logger;
  }): boolean {
    const { ws, buffer, activeConnection, log } = params;
    const asBytes = asUint8Array(buffer);
    if (!asBytes) {
      return false;
    }
    const decodedFrame = decodeBinaryFrame(asBytes);
    if (asBytes[0] === HOST_ROUTE_OPCODE && !decodedFrame) {
      ws.close(1008, "Invalid host routing frame");
      return true;
    }
    if (decodedFrame?.kind === "host_route" && this.hostLinks.get(ws)?.binary(decodedFrame.frame))
      return true;
    if (!decodedFrame) {
      return false;
    }
    if (!activeConnection) {
      this.incrementRuntimeCounter("binaryBeforeHelloRejected");
      log.warn("Rejected binary frame before hello");
      this.clearPendingConnection(ws);
      try {
        ws.close(WS_CLOSE_INVALID_HELLO, "Session message before hello");
      } catch {
        // ignore close errors
      }
      return true;
    }
    // Dropped, not answered: a binary frame names no request to refuse.
    if (isSharingRestrictedPrincipal(activeConnection.principalId)) return true;
    void Promise.resolve(activeConnection.session.handleBinaryFrame(decodedFrame, ws)).catch(
      (error: unknown) => {
        this.handleRawMessageError({
          ws,
          data: buffer,
          error,
          log: activeConnection.connectionLogger,
        });
      },
    );
    return true;
  }

  private handlePendingConnectionMessage(params: {
    ws: WebSocketLike;
    message: WSInboundMessage;
    pendingConnection: PendingConnection;
  }): void {
    const { ws, message, pendingConnection } = params;
    if (message.type === "hello" && !pendingConnection.authenticating) {
      void this.handleHelloSafely({
        ws,
        message,
        pending: pendingConnection,
      });
      return;
    }

    pendingConnection.connectionLogger.warn(
      {
        messageType: message.type,
      },
      "Rejected pending message before hello",
    );
    this.incrementRuntimeCounter("pendingMessageRejectedBeforeHello");
    this.clearPendingConnection(ws);
    try {
      ws.close(WS_CLOSE_INVALID_HELLO, "Session message before hello");
    } catch {
      // ignore close errors
    }
  }

  private handleRawMessage(
    ws: WebSocketLike,
    data: Buffer | ArrayBuffer | Buffer[] | string,
  ): void {
    if (
      this.connectionLifecycle === "stopping" ||
      (this.connectionLifecycle === "starting" && !this.pluginSocketIds.has(ws))
    ) {
      return;
    }

    this.applicationSocketLease.renew(ws);

    const activeConnection = this.sessions.get(ws);
    const pendingConnection = this.pendingConnections.get(ws);
    const log =
      activeConnection?.connectionLogger ?? pendingConnection?.connectionLogger ?? this.logger;

    try {
      const buffer = bufferFromWsData(data);
      const binaryHandled = this.maybeHandleBinaryFrame({
        ws,
        buffer,
        activeConnection,
        log,
      });
      if (binaryHandled) {
        return;
      }

      const parsed = JSON.parse(buffer.toString());
      const parsedMessage = WSInboundMessageSchema.safeParse(parsed);
      if (!parsedMessage.success) {
        this.handleInvalidInboundMessage({
          ws,
          parsed,
          parsedMessage,
          pendingConnection,
          activeConnection,
          log,
        });
        return;
      }

      const message = parsedMessage.data;
      this.recordInboundMessageType(message.type);

      if (message.type === "ping" && activeConnection) {
        // A plugin socket is IPC to a child this daemon already supervises, not
        // an abandonable application socket.
        if (!this.pluginSocketIds.has(ws)) {
          this.applicationSocketLease.claim(ws);
        }
        this.sendToClient(ws, { type: "pong" });
        return;
      }

      if (pendingConnection) {
        this.handlePendingConnectionMessage({
          ws,
          message,
          pendingConnection,
        });
        return;
      }

      if (message.type === "recording_state") {
        return;
      }

      if (!activeConnection) {
        this.incrementRuntimeCounter("missingConnectionForMessage");
        this.logger.error("No connection found for websocket");
        return;
      }

      if (message.type === "hello") {
        this.incrementRuntimeCounter("unexpectedHelloOnActiveConnection");
        activeConnection.connectionLogger.warn("Received hello on active connection");
        try {
          ws.close(WS_CLOSE_INVALID_HELLO, "Unexpected hello");
        } catch {
          // ignore close errors
        }
        return;
      }

      if (message.type === "session") {
        void this.dispatchSessionMessage(ws, activeConnection, message).catch((error: unknown) => {
          this.handleRawMessageError({ ws, data, error, log: activeConnection.connectionLogger });
        });
      }
    } catch (error) {
      this.handleRawMessageError({ ws, data, error, log });
    }
  }

  private hostLink(ws: WebSocketLike, connection: SessionConnection): DaemonLinkEndpoint {
    let link = this.hostLinks.get(ws);
    if (!link) {
      link = new DaemonLinkEndpoint({
        identity: JSON.stringify([connection.principalId, connection.clientId]),
        permissions: () => connection.session.getPermissions(),
        routed: () => connection.session.isRouted(),
        bufferedAmount: () => this.socketBufferedAmount(ws),
        delivery: connection.session.delivery,
        admit: (socket, permissions) =>
          this.attachSocket(socket, undefined, undefined, false, {
            principalId: connection.principalId,
            permissions,
            // A routed session proves no more than the connection that carries it.
            ...(connection.session.credentialFor(ws)
              ? { credential: connection.session.credentialFor(ws)! }
              : {}),
          }),
      });
      this.hostLinks.set(ws, link);
    }
    return link;
  }

  private async dispatchSessionMessage(
    ws: WebSocketLike,
    activeConnection: SessionConnection,
    message: Extract<WSInboundMessage, { type: "session" }>,
  ): Promise<void> {
    const budget = this.sharingSocketBudgets.get(ws);
    if (budget) return this.serveSharingRequest(budget, ws, activeConnection, message);
    // A sharing socket always holds a budget; one without is served nothing.
    if (isSharingRestrictedPrincipal(activeConnection.principalId)) return;
    // A sharing principal opens no host link: its link frames reach the session, whose
    // guard refuses them like any other operation.
    const link = isSharingRestrictedPrincipal(activeConnection.principalId)
      ? null
      : this.hostLink(ws, activeConnection);
    // Unauthorized link frames fall through so the session answers with its rpc_error.
    if (link?.handles(message.message) && activeConnection.session.allowsInbound(message.message)) {
      await activeConnection.session.delivery.request(ws, message.message, () =>
        link.dispatch(message.message),
      );
      return;
    }
    this.recordInboundSessionRequestType(message.message.type);
    const controlRpc = getControlRpcLogInfo(message.message);
    if (controlRpc) {
      const identity = this.socketIdentities.get(ws);
      let connectionFields: Record<string, unknown>;
      if (identity) {
        connectionFields = toConnectionLogFields(identity);
      } else {
        connectionFields = { clientId: activeConnection.clientId };
      }
      activeConnection.connectionLogger.warn(
        {
          ...connectionFields,
          ...controlRpc,
        },
        "ws_control_rpc_received",
      );
    }
    const startMs = performance.now();
    await activeConnection.session.handleMessage(message.message, ws);
    const durationMs = performance.now() - startMs;
    this.recordRequestLatency(message.message.type, durationMs);

    if (durationMs >= SLOW_REQUEST_THRESHOLD_MS) {
      activeConnection.connectionLogger.warn(
        {
          requestType: message.message.type,
          durationMs: Math.round(durationMs),
          inflightRequests: activeConnection.session.getRuntimeMetrics().inflightRequests,
        },
        "ws_slow_request",
      );
    }
  }

  private handleRawMessageError(params: {
    ws: WebSocketLike;
    data: Buffer | ArrayBuffer | Buffer[] | string;
    error: unknown;
    log: pino.Logger;
  }): void {
    const { ws, data, error, log } = params;
    const err = error instanceof Error ? error : new Error(String(error));
    // Inbound frames can contain hello.auth.password or session secrets.
    log.error({ errorName: err.name }, "Failed to parse/handle message");

    if (this.pendingConnections.has(ws)) {
      this.clearPendingConnection(ws);
      try {
        ws.close(WS_CLOSE_INVALID_HELLO, "Invalid hello");
      } catch {
        // ignore close errors
      }
      return;
    }

    const requestInfo = extractRequestInfoFromUnknownWsInbound(
      this.decodeRawMessagePayloadForError(data),
    );
    this.sessions.get(ws)?.session.delivery.protocolFailure(ws, {
      ...requestInfo,
      error: `Invalid message: ${err.message}`,
      code: "invalid_message",
    });
  }

  private decodeRawMessagePayloadForError(data: Buffer | ArrayBuffer | Buffer[] | string): unknown {
    try {
      return JSON.parse(bufferFromWsData(data).toString());
    } catch {
      return null;
    }
  }

  private incrementRuntimeCounter(counter: keyof WebSocketRuntimeCounters): void {
    this.runtimeMetrics.incrementCounter(counter);
  }

  private recordInboundMessageType(type: string): void {
    this.runtimeMetrics.recordInboundMessage(type);
  }

  private recordInboundSessionRequestType(type: string): void {
    this.runtimeMetrics.recordInboundSessionRequest(type);
  }

  private recordRequestLatency(type: string, durationMs: number): void {
    this.runtimeMetrics.recordRequestLatency(type, durationMs);
  }

  private collectSessionRuntimeMetrics(): WebSocketRuntimeMetrics {
    const uniqueConnections = new Set<SessionConnection>(this.externalSessionsByKey.values());
    let terminalDirectorySubscriptionCount = 0;
    let terminalSubscriptionCount = 0;
    let workspaceGitWatchedDirectoryCount = 0;
    let workspaceGitWorkspaceRecordCount = 0;
    let workspaceGitSubscriptionCount = 0;
    let inflightRequests = 0;
    let peakInflightRequests = 0;

    for (const connection of uniqueConnections) {
      const sessionMetrics = connection.session.getRuntimeMetrics();
      terminalDirectorySubscriptionCount += sessionMetrics.terminalDirectorySubscriptionCount;
      terminalSubscriptionCount += sessionMetrics.terminalSubscriptionCount;
      workspaceGitWatchedDirectoryCount += sessionMetrics.workspaceGitWatchedDirectoryCount;
      workspaceGitWorkspaceRecordCount += sessionMetrics.workspaceGitWorkspaceRecordCount;
      workspaceGitSubscriptionCount += sessionMetrics.workspaceGitSubscriptionCount;
      inflightRequests += sessionMetrics.inflightRequests;
      peakInflightRequests = Math.max(peakInflightRequests, sessionMetrics.peakInflightRequests);
      connection.session.resetPeakInflight();
    }

    return {
      ...this.checkoutDiffManager.getMetrics(),
      terminalDirectorySubscriptionCount,
      terminalSubscriptionCount,
      workspaceGitWatchedDirectoryCount,
      workspaceGitWorkspaceRecordCount,
      workspaceGitSubscriptionCount,
      inflightRequests,
      peakInflightRequests,
    };
  }

  private flushRuntimeMetrics(options?: { final?: boolean }): void {
    const runtimeMetrics = this.runtimeMetrics.snapshotAndReset();
    const activeConnections = new Set<SessionConnection>(this.sessions.values()).size;
    const activeSockets = this.sessions.size;
    const pendingConnections = this.pendingConnections.size;
    const reconnectGraceSessions = [...this.externalSessionsByKey.values()].filter(
      (connection) =>
        connection.sockets.size === 0 && connection.externalDisconnectCleanupTimeout !== null,
    ).length;
    const sessionMetrics = this.collectSessionRuntimeMetrics();
    const agentSnapshot = this.agentManager.getMetricsSnapshot();
    const gitCommandMetrics = snapshotGitCommandRuntimeMetrics();
    const loggedMetrics = {
      traffic: runtimeMetrics.traffic,
      windowMs: runtimeMetrics.windowMs,
      final: Boolean(options?.final),
      sessions: {
        activeConnections,
        externalSessionKeys: this.externalSessionsByKey.size,
        reconnectGraceSessions,
      },
      sockets: {
        activeSockets,
        pendingConnections,
      },
      counters: runtimeMetrics.counters,
      inboundMessageTypesTop: runtimeMetrics.inboundMessageTypesTop,
      inboundSessionRequestTypesTop: runtimeMetrics.inboundSessionRequestTypesTop,
      outboundMessageTypesTop: runtimeMetrics.outboundMessageTypesTop,
      outboundSessionMessageTypesTop: runtimeMetrics.outboundSessionMessageTypesTop,
      outboundAgentStreamTypesTop: runtimeMetrics.outboundAgentStreamTypesTop,
      outboundAgentStreamAgentsTop: runtimeMetrics.outboundAgentStreamAgentsTop,
      outboundBinaryFrameTypesTop: runtimeMetrics.outboundBinaryFrameTypesTop,
      bufferedAmount: runtimeMetrics.bufferedAmount,
      eventLoopDelay: this.snapshotEventLoopDelay(),
      uptimeSeconds: getProcessUptimeSeconds(),
      memory: getProcessMemoryDiagnostics(),
      runtime: sessionMetrics,
      latency: runtimeMetrics.latency,
      agents: agentSnapshot,
      git: {
        commands: gitCommandMetrics,
        workspaceService: this.workspaceGitService.getMetrics(),
      },
    } satisfies WebSocketRuntimeMetricsLogPayload;

    this.lastRuntimeMetricsSnapshot = {
      collectedAt: new Date().toISOString(),
      ...loggedMetrics,
    };
    // Keep V8's version-dependent space names out of the client diagnostics snapshot.
    const v8HeapSpaces = Object.fromEntries(
      getHeapSpaceStatistics().map((space) => [
        space.space_name,
        {
          sizeBytes: space.space_size,
          usedBytes: space.space_used_size,
          physicalBytes: space.physical_space_size,
        },
      ]),
    );
    this.logger.info({ ...loggedMetrics, v8HeapSpaces }, "ws_runtime_metrics");
  }

  private getClientActivityState(session: Session, source: object): ClientPresenceState {
    const activity = session.getClientActivity(source);
    if (!activity) {
      return {
        appVisible: false,
        focusedAgentId: null,
        focusedTerminalId: null,
        lastActivityAtMs: null,
      };
    }

    return {
      appVisible: activity.appVisible,
      focusedAgentId: activity.focusedAgentId,
      focusedTerminalId: activity.focusedTerminalId,
      lastActivityAtMs: activity.lastActivityAt.getTime(),
    };
  }

  /**
   * Browser push is optional: an unreadable or damaged key file turns it off with a warning and
   * must never stop the daemon, which owns every running agent.
   */
  private loadWebPush(logger: pino.Logger, directory: string): WebPush | null {
    try {
      return createWebPush({ logger, directory });
    } catch (err) {
      logger.warn({ err }, "Browser push is off: its key file could not be loaded");
      return null;
    }
  }

  /**
   * Tells every device the owner has that an account signed out, at the highest priority an
   * ordinary app gets. No device is skipped for having the app open: a dead sign-in stops work
   * in threads the owner is not looking at. The caller sends this once per sign-out.
   */
  async pushAccountSignedOut(params: { provider: string; agentId: string | null }): Promise<void> {
    const label = accountLabel(this.daemonConfigStore.get(), params.provider);
    const title = clipNotificationText(`${label} signed out`, 120);
    const body = "Vorteo stopped sending it work. Sign in again to resume its threads.";
    const data = {
      serverId: this.serverId,
      ...(params.agentId ? { agentId: params.agentId } : {}),
    };
    const sends = [this.pushNotificationSender.send({ title, body, data, urgent: true })];
    if (this.webPush) {
      const tag = `signed-out:${params.provider}`;
      sends.push(
        this.webPush.send(
          { title, body, tag, data, requireInteraction: true },
          { topic: pushTopicFor(tag) },
        ),
      );
    }
    const results = await Promise.allSettled(sends);
    for (const result of results) {
      if (result.status === "rejected")
        this.logger.warn(
          { err: result.reason, provider: params.provider },
          "Failed to send the signed-out account notification",
        );
    }
  }

  /**
   * Whether the owner has this thread on screen on any connected device: the app is visible and
   * has focus, the thread is the focused one, and the device was used within the presence window.
   * The Host times that window itself, so a wrong device clock cannot move or stretch it.
   */
  private isThreadOnOwnerScreen(agentId: string): boolean {
    const nowMs = Date.now();
    for (const [ws, connection] of this.sessions) {
      // Presence is the client's own claim, so only a socket that could subscribe to question
      // notifications may silence them.
      if (!connection.session.canManageWebPush(ws)) continue;
      const activity = connection.session.getClientActivity(ws);
      if (
        activity?.appVisible &&
        activity.windowFocused &&
        activity.focusedAgentId === agentId &&
        activity.usedAtMs !== null &&
        // Absolute, so setting the Host's clock back cannot stretch the window either.
        Math.abs(nowMs - activity.usedAtMs) <= PRESENCE_THRESHOLD_MS
      )
        return true;
    }
    return false;
  }

  /**
   * Announces a new question to every browser the owner subscribed, also one showing another
   * thread. Nobody is told while the asking thread itself is on the owner's screen somewhere.
   */
  private async pushQuestionToBrowsers(
    params: Parameters<QuestionAskedCallback>[0],
  ): Promise<void> {
    if (!this.webPush || this.isThreadOnOwnerScreen(params.agentId)) return;
    await this.webPush.send(
      {
        title: clipNotificationText(params.threadTitle ?? "Vorteo question", 120),
        body: clipNotificationText(params.question.question, 300),
        tag: `question:${params.question.id}`,
        data: {
          serverId: this.serverId,
          agentId: params.agentId,
          questionId: params.question.id,
        },
      },
      { topic: params.question.id.replaceAll("-", "") },
    );
  }

  private startQuestionReminderInterval(): void {
    // Without browser push there is nowhere to send a reminder, and nothing is marked reminded.
    if (!this.webPush) return;
    const interval = setInterval(() => {
      // One pass at a time: a slow pass is not joined by the next tick.
      this.questionReminderPass ??= this.remindOwnerOfWaitingQuestions()
        .catch((err) => {
          this.logger.warn({ err }, "Failed to check for questions that need a reminder");
        })
        .finally(() => {
          this.questionReminderPass = null;
        });
    }, QUESTION_REMINDER_CHECK_MS);
    this.questionReminderInterval = interval;
    (interval as unknown as { unref?: () => void }).unref?.();
  }

  /** Sends the owner the one reminder for each stored question that has waited long enough. */
  private remindOwnerOfWaitingQuestions(): Promise<void> {
    return remindWaitingQuestions({
      setting: () =>
        loadQuestionReminderSetting(this.paseoHome, Date.now(), (message) => {
          if (!this.questionReminderUnreadable) this.logger.warn(message);
          this.questionReminderUnreadable = true;
        }),
      records: () => this.agentStorage.list(),
      threadOnScreen: (agentId) => this.isThreadOnOwnerScreen(agentId),
      claim: (agentId, questionId, now, since) =>
        this.agentStorage.claimQuestionReminder(agentId, questionId, now, since),
      send: async ({ agentId, threadTitle, question }) => {
        await this.webPush?.send(
          {
            title: clipNotificationText(threadTitle ?? "Vorteo question", 120),
            body: clipNotificationText(question.question, 300),
            // Its own tag, so a device still showing the first notice alerts again; the app
            // closes every notice whose tag starts with "question:" once the question is seen.
            tag: `question:${question.id}:reminder`,
            data: { serverId: this.serverId, agentId, questionId: question.id },
          },
          // The first notice's topic: a device that never received it gets the reminder only.
          { topic: question.id.replaceAll("-", "") },
        );
      },
      sendTogether: async (reminders) => {
        const longestWaiting = reminders[0]!;
        // Its own tag and topic, like a single reminder's: a device still showing an earlier
        // combined notice alerts again, and one that was offline gets both. The app clears it,
        // because the tag starts with "question:".
        const tag = `question:reminders:${longestWaiting.question.id}`;
        await this.webPush?.send(
          {
            title: `${reminders.length} questions are waiting`,
            body: clipNotificationText(reminderThreadsLine(reminders), 300),
            tag,
            // A tap opens All open questions on the one that has waited longest.
            data: {
              serverId: this.serverId,
              agentId: longestWaiting.agentId,
              questionId: longestWaiting.question.id,
            },
          },
          { topic: pushTopicFor(tag) },
        );
      },
      now: () => Date.now(),
      warn: (err, agentId) => {
        this.logger.warn({ err, agentId }, "Failed to remind the owner of a waiting question");
      },
      // Closing clears the timer; a pass still running then stops before its next question.
      stopped: () => this.questionReminderInterval === null,
    });
  }

  private async broadcastAgentAttention(params: {
    agentId: string;
    provider: AgentProvider;
    reason: "finished" | "error" | "permission";
  }): Promise<void> {
    const agent = this.agentManager.getAgent(params.agentId);
    if (!agent?.workspaceId) {
      return;
    }
    const clientEntries: Array<{
      ws: WebSocketLike;
      state: ClientPresenceState;
    }> = [];

    for (const [ws, connection] of this.sessions) {
      if (
        connection.session.delivery.isModern(ws)
          ? !connection.session.wantsSourceEvent(ws, "agent_attention_required")
          : !(await connection.session.subscribesToAgent(agent, ws))
      )
        continue;
      clientEntries.push({
        ws,
        state: this.getClientActivityState(connection.session, ws),
      });
    }

    const notificationEntries = clientEntries.filter(({ ws }) =>
      this.sessions.get(ws)?.session.wantsSourceNotification(ws, "agent_attention_required"),
    );
    const allStates = notificationEntries.map((e) => e.state);
    const nowMs = Date.now();
    const assistantMessage = await this.agentManager.getLastAssistantMessage(params.agentId);
    const notification = buildAgentAttentionNotificationPayload({
      reason: params.reason,
      serverId: this.serverId,
      workspaceId: agent.workspaceId,
      agentId: params.agentId,
      assistantMessage,
      permissionRequest: findLatestPermissionRequest(agent.pendingPermissions),
    });

    const plan = computeNotificationPlan({
      allStates,
      focusTarget: { kind: "agent", id: params.agentId },
      pushEligible: isPushEligibleAttentionReason(params.reason),
      nowMs,
    });

    if (plan.shouldPush) {
      void this.pushNotificationSender.send(notification).catch((err) => {
        this.logger.warn({ err, agentId: params.agentId }, "Failed to send push notification");
      });
    }

    for (const { ws } of clientEntries) {
      const shouldNotify =
        plan.inAppRecipientIndex !== null &&
        notificationEntries[plan.inAppRecipientIndex]?.ws === ws;
      const timestamp = new Date().toISOString();
      const connection = this.sessions.get(ws);
      const attentionPayload = {
        agentId: params.agentId,
        reason: params.reason,
        timestamp,
        shouldNotify,
        notification,
      };
      const message = wrapSessionMessage(
        connection?.session.delivery.isModern(ws) ||
          connection?.session.supportsForSource(CLIENT_CAPS.selectiveAgentTimeline, ws)
          ? {
              type: "agent_attention_required",
              payload: attentionPayload,
            }
          : {
              type: "agent_stream",
              payload: {
                agentId: params.agentId,
                event: {
                  type: "attention_required",
                  provider: params.provider,
                  reason: params.reason,
                  timestamp,
                  shouldNotify,
                  notification,
                },
                timestamp,
              },
            },
      );

      if (message.type === "session" && this.sessions.get(ws)?.session.delivery.isModern(ws))
        this.sessions.get(ws)!.session.publishToSource(ws, message.message);
      else this.sendToClient(ws, message);
    }
  }

  private async broadcastTerminalAttention(params: {
    terminalId: string;
    cwd: string;
    workspaceId?: string;
    terminalName: string;
    reason: TerminalAttentionReason;
  }): Promise<void> {
    const clientEntries: Array<{
      ws: WebSocketLike;
      state: ClientPresenceState;
    }> = [];

    for (const [ws, connection] of this.sessions) {
      if (
        connection.session.delivery.isModern(ws)
          ? !connection.session.wantsSourceEvent(ws, "terminal_attention_required")
          : !(await connection.session.subscribesToTerminalDirectory(
              {
                cwd: params.cwd,
                ...(params.workspaceId ? { workspaceId: params.workspaceId } : {}),
              },
              ws,
            ))
      ) {
        continue;
      }
      clientEntries.push({
        ws,
        state: this.getClientActivityState(connection.session, ws),
      });
    }

    const notificationEntries = clientEntries.filter(({ ws }) =>
      this.sessions.get(ws)?.session.wantsSourceNotification(ws, "terminal_attention_required"),
    );
    const allStates = notificationEntries.map((e) => e.state);
    const nowMs = Date.now();
    const workspaceId = params.workspaceId;

    const plan = computeNotificationPlan({
      allStates,
      focusTarget: { kind: "terminal", id: params.terminalId },
      pushEligible: true,
      nowMs,
    });

    const title = terminalAttentionTitle(params.reason);
    const body = params.terminalName;

    if (plan.shouldPush) {
      void this.pushNotificationSender
        .send({
          title,
          body,
          data: {
            serverId: this.serverId,
            terminalId: params.terminalId,
            cwd: params.cwd,
            ...(workspaceId ? { workspaceId } : {}),
          },
        })
        .catch((err) => {
          this.logger.warn(
            { err, terminalId: params.terminalId },
            "Failed to send push notification",
          );
        });
    }

    for (const { ws } of clientEntries) {
      const shouldNotify =
        plan.inAppRecipientIndex !== null &&
        notificationEntries[plan.inAppRecipientIndex]?.ws === ws;
      const message = wrapSessionMessage({
        type: "terminal_attention_required",
        payload: {
          serverId: this.serverId,
          terminalId: params.terminalId,
          cwd: params.cwd,
          ...(workspaceId ? { workspaceId } : {}),
          reason: params.reason,
          title,
          body,
          shouldNotify,
        },
      });
      if (message.type === "session" && this.sessions.get(ws)?.session.delivery.isModern(ws))
        this.sessions.get(ws)!.session.publishToSource(ws, message.message);
      else this.sendToClient(ws, message);
    }
  }
}

export interface SocketRequestMetadata {
  host?: string;
  origin?: string;
  userAgent?: string;
  remoteAddress?: string;
  isLocalIpc?: boolean;
  hasRequest?: boolean;
  hasProxyHeaders?: boolean;
}

const PROXY_FORWARDING_HEADERS = new Set([
  "x-forwarded-for",
  "x-forwarded-host",
  "x-real-ip",
  "forwarded",
  "cf-connecting-ip",
  "tailscale-user-login",
]);

function isLoopbackHostHeader(host: string): boolean {
  const trimmed = host.trim().toLowerCase();
  if (!trimmed) return false;
  if (trimmed.startsWith("[")) {
    const close = trimmed.indexOf("]");
    if (close === -1) return false;
    const inside = trimmed.slice(1, close);
    const rest = trimmed.slice(close + 1);
    return (rest === "" || /^:\d+$/.test(rest)) && isLoopbackAddress(inside);
  }
  const hostname = trimmed.replace(/:\d+$/, "");
  return (
    hostname === "localhost" ||
    /^[a-z0-9-]+(\.[a-z0-9-]+)*\.localhost$/.test(hostname) ||
    isLoopbackIPv4(hostname)
  );
}

/**
 * True only when the connection arrived on a real direct local socket (Unix socket, Windows
 * named pipe, or TCP loopback with a loopback Host header) and carries neither relay/external
 * metadata nor reverse-proxy forwarding headers.
 */
export function isDirectLocalPeer(
  requestMetadata: SocketRequestMetadata,
  metadata: ExternalSocketMetadata | undefined,
): boolean {
  if (metadata !== undefined || !requestMetadata.hasRequest || requestMetadata.hasProxyHeaders) {
    return false;
  }
  if (requestMetadata.isLocalIpc === true && !requestMetadata.remoteAddress) {
    return !requestMetadata.host || isLoopbackHostHeader(requestMetadata.host);
  }
  if (!requestMetadata.remoteAddress || !isLoopbackAddress(requestMetadata.remoteAddress)) {
    return false;
  }
  return Boolean(requestMetadata.host) && isLoopbackHostHeader(requestMetadata.host!);
}

function createWebSocketConnectionIdentity(
  requestMetadata: SocketRequestMetadata,
  metadata: ExternalSocketMetadata | undefined,
): WebSocketConnectionIdentity {
  return {
    connectionId: `conn_${randomUUID().replaceAll("-", "")}`,
    transport: metadata?.transport ?? "direct",
    peer: resolveConnectionPeer(requestMetadata, metadata),
    directLocal: isDirectLocalPeer(requestMetadata, metadata),
    browserOrigin: requestMetadata.origin !== undefined,
    ...(requestMetadata.host ? { host: requestMetadata.host } : {}),
    ...(requestMetadata.origin ? { origin: requestMetadata.origin } : {}),
    ...(requestMetadata.userAgent ? { userAgent: requestMetadata.userAgent } : {}),
    ...(requestMetadata.remoteAddress ? { remoteAddress: requestMetadata.remoteAddress } : {}),
    ...(metadata?.relayConnectionId ? { relayConnectionId: metadata.relayConnectionId } : {}),
    ...(metadata?.securityMode ? { securityMode: metadata.securityMode } : {}),
    ...(metadata?.hubDaemonId ? { hubDaemonId: metadata.hubDaemonId } : {}),
  };
}

/**
 * Service sessions receive only replies and owned subscriptions, so they must use
 * the source-owned delivery contract and selective timelines.
 */
function servicesHelloIsCompatible(
  admission: SessionAdmission | null | undefined,
  hello: WSHelloMessage,
): boolean {
  if (
    !admission?.principalId.startsWith("service:") &&
    !isSharingRestrictedPrincipal(admission?.principalId)
  )
    return true;
  return (
    hello.capabilities?.[CLIENT_CAPS.ownedSubscriptions] === true &&
    hello.capabilities?.[CLIENT_CAPS.selectiveAgentTimeline] === true
  );
}

function sessionConnectionKey(
  principalId: string,
  clientId: string,
  ceiling: readonly DaemonPermission[] | undefined,
  signedInAt?: Date,
): string {
  // A later sign-in never resumes an earlier one's session, whose sign-in time is fixed.
  if (signedInAt) return JSON.stringify([principalId, clientId, signedInAt.toISOString()]);
  // Authorization covers the whole session, including request and response delivery.
  // Only resume an owner session with the same permission ceiling as the original hello.
  if (principalId === "owner" && ceiling) {
    return JSON.stringify([principalId, clientId, [...new Set(ceiling)].sort()]);
  }
  return JSON.stringify([principalId, clientId]);
}

function toConnectionLogFields(identity: WebSocketConnectionIdentity): Record<string, string> {
  return {
    connectionId: identity.connectionId,
    transport: identity.transport,
    peer: identity.peer,
    ...(identity.host ? { host: identity.host } : {}),
    ...(identity.origin ? { origin: identity.origin } : {}),
    ...(identity.userAgent ? { userAgent: identity.userAgent } : {}),
    ...(identity.remoteAddress ? { remoteAddress: identity.remoteAddress } : {}),
    ...(identity.relayConnectionId ? { relayConnectionId: identity.relayConnectionId } : {}),
    ...(identity.securityMode ? { securityMode: identity.securityMode } : {}),
    ...(identity.hubDaemonId ? { hubDaemonId: identity.hubDaemonId } : {}),
    ...(identity.clientId ? { clientId: identity.clientId } : {}),
    ...(identity.sessionId ? { sessionId: identity.sessionId } : {}),
    ...(identity.appVersion ? { appVersion: identity.appVersion } : {}),
  };
}

function resolveConnectionPeer(
  requestMetadata: SocketRequestMetadata,
  metadata: ExternalSocketMetadata | undefined,
): WebSocketConnectionIdentity["peer"] {
  if (metadata !== undefined) return "external";
  if (!requestMetadata.remoteAddress) return "local_ipc";
  return isLoopbackAddress(requestMetadata.remoteAddress) ? "loopback" : "external";
}

function isLoopbackIPv4(address: string): boolean {
  return isIPv4(address) && address.startsWith("127.");
}

function isLoopbackAddress(address: string): boolean {
  const normalized = address.toLowerCase();
  if (normalized === "::1" || normalized === "0:0:0:0:0:0:0:1") return true;
  if (normalized.startsWith("::ffff:")) {
    return isLoopbackIPv4(normalized.slice("::ffff:".length));
  }
  return isLoopbackIPv4(normalized);
}

function hasLocalIpcServerAddress(
  socket: { server?: { address?: () => unknown } } | undefined,
): boolean {
  if (typeof socket?.server?.address !== "function") return false;
  try {
    const address = socket.server.address();
    return typeof address === "string" && address.length > 0;
  } catch {
    return false;
  }
}

export function extractSocketRequestMetadata(request: unknown): SocketRequestMetadata {
  if (!request || typeof request !== "object") {
    return {};
  }

  const record = request as {
    headers?: Record<string, unknown>;
    url?: unknown;
    socket?: {
      remoteAddress?: unknown;
      server?: {
        address?: () => unknown;
      };
    };
  };

  const headers = record.headers;
  const host = typeof headers?.host === "string" ? headers.host : undefined;
  const origin = typeof headers?.origin === "string" ? headers.origin : undefined;
  const userAgent = typeof headers?.["user-agent"] === "string" ? headers["user-agent"] : undefined;
  const hasProxyHeaders =
    headers !== undefined &&
    typeof headers === "object" &&
    Object.entries(headers).some(
      ([key, value]) => value !== undefined && PROXY_FORWARDING_HEADERS.has(key.toLowerCase()),
    );
  const remoteAddress =
    typeof record.socket?.remoteAddress === "string" ? record.socket.remoteAddress : undefined;
  const isLocalIpc = hasLocalIpcServerAddress(record.socket);

  return {
    hasRequest: true,
    ...(hasProxyHeaders ? { hasProxyHeaders: true } : {}),
    ...(isLocalIpc ? { isLocalIpc: true } : {}),
    ...(host ? { host } : {}),
    ...(origin ? { origin } : {}),
    ...(userAgent ? { userAgent } : {}),
    ...(remoteAddress ? { remoteAddress } : {}),
  };
}

interface HostAuthority {
  hostname: string;
  port: string | null;
}

function stripIpv6Brackets(hostname: string): string {
  return hostname.startsWith("[") && hostname.endsWith("]") ? hostname.slice(1, -1) : hostname;
}

function parseHostAuthority(host: string): HostAuthority | null {
  const trimmed = host.trim();
  if (!trimmed) {
    return null;
  }

  if (trimmed.startsWith("[")) {
    const end = trimmed.indexOf("]");
    if (end === -1) {
      return null;
    }
    const hostname = stripIpv6Brackets(trimmed.slice(0, end + 1)).toLowerCase();
    const rest = trimmed.slice(end + 1);
    if (!rest) {
      return { hostname, port: null };
    }
    if (!rest.startsWith(":")) {
      return null;
    }
    const port = rest.slice(1);
    return port ? { hostname, port } : null;
  }

  const firstColon = trimmed.indexOf(":");
  if (firstColon === -1) {
    return { hostname: trimmed.toLowerCase(), port: null };
  }
  if (trimmed.indexOf(":", firstColon + 1) !== -1) {
    return { hostname: trimmed.toLowerCase(), port: null };
  }
  const hostname = trimmed.slice(0, firstColon).toLowerCase();
  const port = trimmed.slice(firstColon + 1);
  return hostname && port ? { hostname, port } : null;
}

function defaultPortForOriginProtocol(protocol: string): string | null {
  if (protocol === "http:") {
    return "80";
  }
  if (protocol === "https:") {
    return "443";
  }
  return null;
}

function isLoopbackAlias(hostname: string): boolean {
  const normalized = stripIpv6Brackets(hostname).toLowerCase();
  if (normalized === "localhost" || normalized.endsWith(".localhost")) {
    return true;
  }
  if (normalized === "::1" || normalized === "0:0:0:0:0:0:0:1") {
    return true;
  }
  return /^127(?:\.\d{1,3}){3}$/.test(normalized);
}

export function isWebSocketSameOrigin(
  origin: string | undefined,
  requestHost: string | null,
): boolean {
  if (!origin || !requestHost) {
    return false;
  }

  if (origin === `http://${requestHost}` || origin === `https://${requestHost}`) {
    return true;
  }

  let originUrl: URL;
  try {
    originUrl = new URL(origin);
  } catch {
    return false;
  }
  const originPort = originUrl.port || defaultPortForOriginProtocol(originUrl.protocol);
  if (!originPort) {
    return false;
  }

  const requestAuthority = parseHostAuthority(requestHost);
  if (!requestAuthority) {
    return false;
  }
  const requestPort = requestAuthority.port || defaultPortForOriginProtocol(originUrl.protocol);
  if (originPort !== requestPort) {
    return false;
  }

  return isLoopbackAlias(originUrl.hostname) && isLoopbackAlias(requestAuthority.hostname);
}

function selectWebSocketProtocol(
  protocols: Set<string>,
  password: string | undefined,
): string | false {
  if (!password) {
    return protocols.values().next().value ?? false;
  }

  for (const protocol of protocols) {
    const token = extractWsBearerToken(protocol);
    if (token !== null) {
      return protocol;
    }
  }

  return false;
}

function stringifyCloseReason(reason: unknown): string | null {
  if (typeof reason === "string") {
    return reason.length > 0 ? reason : null;
  }
  if (Buffer.isBuffer(reason)) {
    const text = reason.toString();
    return text.length > 0 ? text : null;
  }
  if (reason == null) {
    return null;
  }
  const text = String(reason);
  return text.length > 0 ? text : null;
}

function getControlRpcLogInfo(
  message: Extract<WSInboundMessage, { type: "session" }>["message"],
): { requestType: string; requestId: string; reason?: string } | null {
  if (message.type === "shutdown_server_request") {
    return {
      requestType: message.type,
      requestId: message.requestId,
      reason: CLIENT_SHUTDOWN_RPC_REASON,
    };
  }
  if (message.type === "restart_server_request") {
    const reason = normalizeClientRestartRpcReason(message.reason);
    return {
      requestType: message.type,
      requestId: message.requestId,
      reason,
    };
  }
  if (message.type === "daemon.update.request") {
    return {
      requestType: message.type,
      requestId: message.requestId,
      reason: "daemon_update",
    };
  }
  return null;
}

function extractRequestInfoFromUnknownWsInbound(
  payload: unknown,
): { requestId: string; requestType?: string } | null {
  if (!payload || typeof payload !== "object") {
    return null;
  }

  const record = payload as {
    type?: unknown;
    requestId?: unknown;
    message?: unknown;
  };

  // Session-wrapped messages
  if (record.type === "session" && record.message && typeof record.message === "object") {
    const msg = record.message as { requestId?: unknown; type?: unknown };
    if (typeof msg.requestId === "string") {
      return {
        requestId: msg.requestId,
        ...(typeof msg.type === "string" ? { requestType: msg.type } : {}),
      };
    }
  }

  // Non-session messages (future-proof)
  if (typeof record.requestId === "string") {
    return {
      requestId: record.requestId,
      ...(typeof record.type === "string" ? { requestType: record.type } : {}),
    };
  }

  return null;
}

/**
 * A host-link session: its socket is a channel this daemon opened for `hosts.link.open.request`,
 * which only a connection holding this daemon's credentials can send. The hello's own `routed`
 * flag is client-declared, so it is not used here. The producer server is the opener's claim.
 */
function hostLinkOf(
  ws: WebSocketLike,
  hello: WSHelloMessage,
): { producerServerId: string | null } | null {
  return ws instanceof VirtualHostSocket
    ? { producerServerId: hello.producer?.serverId ?? null }
    : null;
}
