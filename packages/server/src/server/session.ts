import { heldRequestClassOf, isListedHeldRequest } from "./agent/import-hold.js";
import { answerGatewayTest } from "./gateway/gateway-test.js";
import { readDashboardHistory } from "./dashboard-history.js";
import type { ExecutionNodeRegistry } from "./nodes/registry.js";
import { ExecutionNodeSession } from "./nodes/session.js";
import { readDashboardScopeHistory } from "./dashboard-scope-history.js";
import type { DashboardGetScopedRequest, DashboardSample } from "@getpaseo/protocol/messages";
import { readNewsletterReport } from "./dashboard-newsletter-store.js";
import { isPrivateAcceptanceWorkspace } from "./agent/private-acceptance-workspace.js";
import { randomBytes } from "node:crypto";
import { normalizeGitOptions } from "./worktree-session.js";
import type { AgentQuestion } from "@getpaseo/protocol/agent-questions";
import { hasActiveUsageLimitHold, type UsageLimitHold } from "@getpaseo/protocol/usage-limit";
import { SidebarStructuralPatchError } from "@getpaseo/protocol/sidebar-tree";
import type { SidebarStateStore } from "./sidebar-state/store.js";
import type { AgentProfileSwitchResult, HeldRestart } from "@getpaseo/protocol/messages";
import { previewAutomaticPrimary } from "./system-project/launch-selection.js";
import type { MaintenanceRestartBridge } from "./maintenance-restart-channel.js";
import {
  handleBootstrapReview,
  handlePreclaimRecoveryReview,
  handleClaimedRecoveryReview,
  type BootstrapReviewService,
} from "./execution-installation/coordinator-bootstrap-session.js";
import { assertInstallationProviderRemoval } from "./execution-installation/settings/provider-admission.js";
import { readInstallationProfileConfig } from "./execution-installation/profiles/admission.js";
import {
  assertWorkspaceNotFactoryManaged,
  assertWorkspaceNotSystemManaged,
  assertWorkspaceUnprotected,
  factoryMembershipForDescriptor,
  setWorkspaceLifecycle,
  systemFieldsForDescriptor,
} from "./workspace-lifecycle/policy.js";
import { browseProjectDirectories, projectDirectoryEnvironment } from "./project-directories.js";
import { assertWorkspaceEnvironment } from "./execution-installation/settings/project-policies.js";
import {
  findNewProjectRejection,
  projectsFolderPolicyFor,
  ProjectsFolderError,
  toLogicalProjectsPath,
  projectsFolderLocation,
  type ProjectsFolderConfig,
  type ProjectsFolderPolicy,
} from "./projects-folder.js";
import { setupSystemSource } from "./system-project/setup-source.js";
import {
  planProviderRemoval,
  defaultProviderAccountHomes,
  deleteManagedProviderCredentials,
  ProviderRemovalError,
  signOutClaudeFullSignIn,
  signOutGenericAccount,
} from "../services/provider-login/removal.js";
import { QueueStoreError } from "./message-queue/store.js";
import { answeredQuestionId } from "./agent/questions/model.js";
import type { MessageQueueService } from "./message-queue/service.js";
import type { QueueOperation } from "@getpaseo/protocol/message-queue";
import { setAgentGoalWithContext } from "./agent/agent-goal.js";
import {
  AccountCreationError,
  createCodexAccount,
  createClaudeAccount,
  createGatewayAccount,
  createGenericAccount,
  applyClaudeUpgradeEffects,
  upgradeClaudeAccount,
} from "../services/provider-login/create-account.js";
import {
  checkProviderLaunchAvailable,
  createProviderEnv,
  resolveProviderLaunch,
  type ProviderRuntimeSettings,
} from "./agent/provider-launch-config.js";
import type { ProviderLaunch } from "@getpaseo/plugin/server/provider";
import {
  runsHostDeviceLogin,
  type ProviderLoginService,
} from "../services/provider-login/service.js";
import { WorkspaceTitleSuggestionError } from "./workspace-title-suggestions.js";
import { isAllowedProjectColor, normalizeProjectColorInput } from "./project-color-ring.js";
import type { WorkspaceMatchSuggestions } from "./workspace-match-suggestions.js";
import { type WorkspaceRuntimeStore } from "./workspace-runtime-store/index.js";
import type { AgentMessageDelivery } from "./agent/agent-messages/index.js";
import {
  admitOwnerCommand,
  OwnerCommandRefusal,
  type OwnerCommandService,
} from "./owner-command/owner-command-service.js";
import { AgentDirectory } from "./agent/directory.js";
import { ConnectedHostSession } from "./connected-hosts/index.js";
import type { ConnectedHosts } from "./connected-hosts/index.js";
import { searchTimeline } from "./agent/chat-search/index.js";
import type { BrowserToolsBroker } from "./browser-tools/broker.js";
import { BrowserAutomationHostCapabilitySchema } from "@getpaseo/protocol/browser-automation/capabilities";
import type {
  SessionEventSubscription,
  UsageReportEntry,
  ProviderUsage,
  WorkspaceRecoveryGuard,
} from "@getpaseo/protocol/messages";
import { dirname, relative } from "node:path";
import { isAbsolute } from "node:path";
import { CreationService, type CreatedAgent } from "./creation/index.js";
import type { CreationSnapshot, AgentCreateRequest } from "@getpaseo/protocol/messages";
import type { MessageReceipts } from "./message-receipts/index.js";
import equal from "fast-deep-equal";
import { WorkspaceSetupObservation } from "./workspace-setup-observation.js";
import { SessionDelivery, type OwnedSubscription } from "./session/owned-subscriptions/index.js";
import {
  GraphPracticeSession,
  type SessionGraphPractice,
} from "./session/graph-runs/graph-practice-session.js";
import { GraphRunSession, type SessionGraphRuns } from "./session/graph-runs/graph-run-session.js";
import {
  SavedGraphSession,
  type SessionSavedGraphs,
} from "./session/graph-runs/saved-graph-session.js";
import {
  WorktreeStorageSession,
  type SessionWorktreeStorage,
} from "./session/worktree-storage-session.js";
import { v4 as uuidv4 } from "uuid";
import { lstat, mkdir, mkdtemp, readFile, rename, rm, stat } from "node:fs/promises";
import { basename, join, resolve, sep } from "path";
import { homedir, userInfo } from "node:os";
import { CLIENT_CAPS, type ClientCapability } from "@getpaseo/protocol/client-capabilities";
import { formatPluginSourceReference } from "@getpaseo/protocol/plugin-source-reference";
import {
  serializeAgentStreamEvent,
  type AgentSnapshotPayload,
  type AgentAttachment,
  type FirstAgentContext,
  type SessionInboundMessage,
  type SessionOutboundMessage,
  type ScriptStatusUpdateMessage,
  type StartWorkspaceScriptRequest,
  type WorkspaceScriptListRequest,
  type WorkspaceSharedFilesListRequest,
  type WorkspaceScriptStartRequest,
  type WorkspaceScriptStopRequest,
  type WorkspaceScriptRestartPreviewRequest,
  type AgentOwnerCommandRunRequest,
  type AgentOwnerCommandCancelRequest,
  type CloseItemsRequest,
  type DirectorySuggestionsRequest,
  type ProjectPlacementPayload,
  type WorkspaceSetupSnapshot,
  type WorkspaceDescriptorPayload,
  type AgentImportHostSourceResult,
} from "./messages.js";
import type {
  TerminalManager,
  TerminalWorkspaceContributionChangedEvent,
} from "../terminal/terminal-manager.js";
import { TerminalSessionController } from "../terminal/terminal-session-controller.js";
import type { TerminalActivity } from "@getpaseo/protocol/terminal-activity";
import type { WorkerArchiveMode } from "@getpaseo/protocol/worker-finish";
import type { BinaryFrame } from "@getpaseo/protocol/binary-frames/index";
import {
  encodePluginEventFrame,
  encodePluginOutputFrame,
  FileTransferOpcode,
  PluginFrameOpcode,
} from "@getpaseo/protocol/binary-frames/index";
import { CursorError } from "./pagination/cursor.js";
import { SortablePager, type SortSpec } from "./pagination/sortable-pager.js";
import { matchesAgentHistoryQuery } from "./agent-history-search.js";
import { isClaudeFamily } from "./agent/transcript-search/transcript-file-resolver.js";
import type {
  TranscriptMatchResult,
  TranscriptTextIndex,
} from "./agent/transcript-search/transcript-text-index.js";
import type { SpeechToTextProvider, TextToSpeechProvider } from "./speech/speech-provider.js";
import type { TurnDetectionProvider } from "./speech/turn-detection-provider.js";
import {
  buildConfigOverrides,
  buildSessionConfig,
  isStoredAgentProviderAvailable,
  resolveStoredAgentUpdatedAt,
  toAgentPersistenceHandle,
} from "./persistence-hooks.js";
import { projectQueueGoalState } from "./message-queue/goal-hold.js";
import {
  AgentNotFoundError,
  TimelineHistoryRetryError,
  ensureAgentLoaded,
  ensureAgentLoadedForTimeline,
  ensureUnarchivedAgentLoaded,
  loadTimelineHistory,
} from "./agent/agent-loading.js";
import { withAnswerDelivery } from "./agent/questions/model.js";
import {
  sendPromptToAgent,
  waitForAgentRunStartWithTimeout,
  unarchiveAgentState,
} from "./agent/agent-prompt.js";
import {
  resolveCreateAgentTitles,
  resolveFirstAgentPromptTitle,
} from "./agent/create-agent-title.js";
import { respondToAgentPermission } from "./agent/permission-response.js";
import {
  FOLDER_LISTING_MAX_AGE_MS,
  findFolderConversations,
  importFolderConversations,
  type FolderImportDeps,
  type FolderListing,
} from "./agent/folder-import.js";
import type { VoiceCallerContext, VoiceSpeakHandler } from "./voice-types.js";
import type { ScriptHealthState } from "./script-health-monitor.js";
import { spawnWorkspaceScript } from "./worktree-bootstrap.js";
import type { WorkspaceScriptRuntimeStore } from "./workspace-script-runtime-store.js";
import {
  createWorkspaceScriptsService,
  type WorkspaceScriptsService,
} from "./session/workspace-scripts/workspace-scripts-service.js";
import type { DaemonConfigStore } from "./daemon-config-store.js";
import { releaseWorkspaceServicePortPlan } from "./workspace-service-port-registry.js";
import { getErrorMessage, getErrorMessageOr } from "@getpaseo/protocol/error-utils";
import { getAgentStatusPriority } from "@getpaseo/protocol/agent-state-bucket";
import {
  archiveWorkerRefusalCode,
  type ArchiveWorkerRefusal,
} from "@getpaseo/protocol/archive-worker-refusal";

/** Why Clear finished left a worker, in words a client can show as they are. */
const ARCHIVE_WORKER_REFUSAL_MESSAGES: Record<ArchiveWorkerRefusal, string> = {
  not_finished: "This worker is no longer eligible for Clear finished.",
  needs_you: "Not archived: this worker is waiting for you to answer.",
  working: "Not archived: this worker started working again.",
  failed: "Not archived: this worker failed. Archive it once you have seen what happened.",
  waiting: "Not archived: this worker is waiting on something that will wake it.",
  subagents: "Not archived: a subagent it started has not finished.",
  moved: "Not archived: this worker no longer belongs to this thread.",
  gone: "Not archived: this worker no longer exists.",
};
import { getParentAgentIdFromLabels } from "@getpaseo/protocol/agent-labels";
import type { WorkspaceGitRuntimeSnapshot, WorkspaceGitService } from "./workspace-git-service.js";
import type { ProjectUpdate } from "./workspace-reconciliation-service.js";
import {
  CLIENT_SHUTDOWN_RPC_REASON,
  normalizeClientRestartRpcReason,
} from "./lifecycle-reasons.js";
import {
  DirectorySyncCursorError,
  DirectorySyncService,
  isDirectorySyncPageCursor,
} from "./directory-sync/index.js";
import {
  assertWorkspaceAutomationAllowedForWorkspace,
  clearWorkspaceAutomationBlock,
  formatWorkspaceAutomationBlockedMessage,
} from "./workspace-automation-gate.js";
import {
  WorkspaceLabelError,
  WorkspaceLabelStorageUncertainError,
  type WorkspaceLabelService,
} from "./workspace-labels/index.js";

import {
  AgentManager,
  AgentRunCancellationError,
  isRunQuestion,
  RewindStoppedError,
  type ProviderSubagentHistoryEvent,
} from "./agent/agent-manager.js";
import { isRestartHoldError } from "./agent/restart-hold.js";
import { buildTimelinePromptIndex } from "./agent/timeline-prompt-index.js";
import { buildWorkspaceSharedFileIndex, isExistingFile } from "./agent/timeline-shared-files.js";
import { ProviderSnapshotManager } from "./agent/provider-snapshot-manager.js";
import type {
  AgentManagerEvent,
  AgentMovedEvent,
  AgentTimelineCursor,
  AgentTimelineFetchDirection,
  AgentTimelineFetchOptions,
  AgentTimelineFetchResult,
  ManagedAgent,
  SavedTimelineRows,
} from "./agent/agent-manager.js";
import { createAgentCommand } from "./agent/create-agent/create.js";
import { logLaunchFailure } from "./agent/create-agent/launch-log.js";
import {
  resolveThreadExecutionNodeBinding,
  validateAndPinCreateNodes,
} from "./agent/create-agent/node-request.js";
import {
  effectivePresetFencePolicy,
  readPresetFencePolicyFile,
  writePresetFencePolicyFile,
} from "./agent/lead-launch/fence-policy.js";
import type { ForwardedGovernance, PresetFencePolicy } from "@getpaseo/protocol/messages";
import {
  admitForwardedGovernance,
  assertNoReservedLabels,
  isOwnerAppClient,
  checkPresetFence,
  type PresetFencePath,
  type PresetFenceRequest,
} from "./agent/lead-launch/fence.js";
import {
  explainOutdatedAppRefusal,
  switchAgentProfileCommand,
} from "./agent/profile-switch/command.js";
import { admitOwnerHistoryAnswer } from "./agent/history/owner-answer.js";
import {
  FACTORY_OWNER_ONLY_CODE,
  FactoryRefusal,
  factoryOwnerOnlyFields,
} from "./factory/project/owner-writes.js";
import { isLeanFactoryMethod, type LeanHandlers } from "./factory/lean/handlers.js";
import { normalizeClientMessageId } from "./client-message-id.js";
import { createAgentForMessage, AgentCreationRequestError } from "./agent/create-agent/requests.js";
import { resolveCreateAgentIntent, type CreateAgentIntent } from "./agent/create-agent/intent.js";
import {
  admitSidebarChange,
  assertMayWriteFolderLabel,
  mayWriteOwnerOnlySidebarKeys,
  savedLabelsForFiling,
} from "./agent/thread-folder-filing.js";
import {
  archiveAgentCommand,
  cancelAgentRunCommand,
  closeAgentCommand,
  detachAgentCommand,
  attachAgentCommand,
  setAgentModeCommand,
  updateAgentCommand,
} from "./agent/lifecycle-command.js";
import { moveAgentCommand } from "./agent/move/command.js";
import { AgentMoveRefusal } from "./agent/move/refusal.js";
import { AgentAttachRefusal } from "./agent/agent-attach-refusal.js";
import {
  projectAgentSnapshotSummary,
  storedStopFacts,
  toAgentPayload,
} from "./agent/agent-projections.js";
import { assertPluginTimelineDataSize } from "./agent/agent-timeline-content.js";
import { parsePluginClientId } from "./plugins/plugin-session-identity.js";
import { buildAgentForkContextAttachment } from "./agent/activity-curator.js";
import { buildAgentPrompt } from "./agent/prompt-attachments.js";
import type { StructuredGenerationDaemonConfig } from "./agent/structured-generation-providers.js";
import {
  getAgentStreamEventTurnId,
  type AgentPersistenceHandle,
  type AgentPermissionResponse,
  type AgentProvider,
  type AgentRunOptions,
  type AgentSessionConfig,
} from "./agent/agent-sdk-types.js";
import type { StoredAgentRecord } from "./agent/agent-storage.js";
import type { FinishedHelpers } from "./finished-helpers/service.js";
import type { StoredAgentAvailabilityBatch } from "./agent/stored-agent-availability.js";
import type { AgentStorage } from "./agent/agent-storage.js";
import {
  ImportSessionsRequestError,
  importProviderSession,
  listImportableProviderSessions,
  normalizeImportAgentRequest,
} from "./agent/import-sessions.js";
import {
  CONVERSATION_IMPORT_KEEPALIVE_MS,
  type ConversationImportDeps,
  findImportableConversations,
  importConversations,
  stopConversationImportRun,
  toConversationPayload,
  trackConversationImportRun,
} from "./agent/import-conversations.js";
import { listProjectSuggestions, ProjectSuggestionsRequestError } from "./project-suggestions.js";
import {
  checkoutLiteFromGitSnapshot,
  checkoutFromPersistedWorkspacePlacement,
  deriveWorkspaceDisplayName,
} from "./workspace-registry-model.js";
import { resolveWorkspaceIdForPath } from "./resolve-workspace-id-for-path.js";
import {
  resolveProjectColorPayload,
  resolveProjectDisplayName,
  resolveWorkspaceDisplayName,
  resolveWorkspaceName,
  type PersistedProjectRecord,
  type PersistedWorkspaceRecord,
  type ProjectMutation,
  type ProjectColorChange,
  type ProjectRegistry,
  type WorkspaceMutation,
  type WorkspaceRegistry,
} from "./workspace-registry.js";
import { wrapSpokenInput } from "./voice-config.js";
import { sharedHeavyJobStatusReader } from "./heavy-jobs/status-reader.js";
import { isVoicePermissionAllowed } from "./voice-permission-policy.js";
import {
  ProjectIconReader,
  removeProjectCustomIcon,
  setProjectCustomIcon,
} from "../utils/project-custom-icon.js";
import { VoiceSessions } from "./session/voice/index.js";
import { CheckoutSession } from "./session/checkout/checkout-session.js";
import {
  createWorkspaceGitObserverService,
  type WorkspaceGitObserverService,
} from "./session/workspace-git-observer/workspace-git-observer-service.js";
import {
  createAgentStructuredTextGeneration,
  createGitMetadataGenerator,
} from "./session/checkout/git-metadata-generator.js";
import { ScheduleSession } from "./session/schedule/schedule-session.js";
import { ProviderCatalogSession } from "./session/provider/provider-catalog-session.js";
import { UsageSession } from "./session/usage/usage-session.js";
import {
  SpeechModelsSession,
  type SpeechModelsSessionOptions,
} from "./session/speech/speech-models-session.js";
import { WorkspaceFilesSession } from "./session/files/workspace-files-session.js";
import { AgentConfigSession } from "./session/agent-config/agent-config-session.js";
import { ProjectConfigSession } from "./session/project-config/project-config-session.js";
import { DaemonSession, type DaemonRuntimeConfig } from "./session/daemon/daemon-session.js";
import type { DaemonWebSocketRuntimeDiagnosticSnapshot } from "./session/daemon/diagnostics.js";
import type { HubRelationshipManagement } from "./hub/relationship-controller.js";
import type { ServicePrincipal } from "@getpaseo/protocol/messages";
import { ServicePrincipalError } from "./authorization/service-principals.js";
import {
  isSharingRestrictedPrincipal,
  sessionRestrictionsFor,
} from "./authorization/service-restrictions.js";
import {
  accessDeniedReply,
  PERSON_GROUP_ID,
  PERSON_GROUP_NAME,
  PersonSessionGuard,
  type PersonInboundAllowed,
} from "./sharing/person-session-guard.js";
import {
  PersonDirectory,
  personIdOfPrincipal,
  type PersonSessionSource,
} from "./sharing/person-session-wiring.js";
import type { SharingPolicy } from "./sharing/policy.js";
import type { SharingManagement } from "./sharing/sharing-runtime.js";
import type { SharingManagementRequest } from "@getpaseo/protocol/sharing-management";
import { AGENT_GRANT_OPERATIONS, AgentGrantGuard } from "./authorization/agent-grants.js";
import { projectServiceDirectoryMessage } from "./authorization/service-projections.js";
import type { AgentGrant } from "@getpaseo/protocol/messages";
import { HubExecutionController } from "./hub/execution-controller.js";
import type { HubExecutionAgents } from "./hub/daemon-executions.js";
import { DownloadTokenStore } from "./file-download/token-store.js";
import type { PushNotifications } from "./push/index.js";
import type { WebPush } from "./push/web/index.js";
import {
  archivePersistedWorkspaceRecord,
  archiveWorkspaceContents,
} from "./workspace-archive-service.js";
import {
  AgentArchivedError,
  isWorkspaceArchivedError,
  WorkspaceArchivedError,
  type WorkspaceLifecycleLock,
} from "./workspace-lifecycle/lock.js";
import type { ServiceProxySubsystem } from "./service-proxy.js";
import { renameCurrentBranch as renameCurrentBranchDefault } from "../utils/checkout-git.js";
import {
  createGitMutationService,
  type GitMutationService,
} from "./session/git-mutation/git-mutation-service.js";
import {
  createWorkspaceProvisioningService,
  type WorkspaceProvisioningService,
} from "./session/workspace-provisioning/workspace-provisioning-service.js";
import {
  createWorkspaceRecoveryService,
  unarchiveWorkspaceGuarded,
  type WorkspaceRecoveryService,
} from "./session/workspace-recovery/workspace-recovery-service.js";
import {
  createAgentUpdatesService,
  matchesAgentUpdatesFilter,
  type AgentUpdatesService,
} from "./session/agent-updates/agent-updates-service.js";
import { NovaBridgeListing } from "./session/agent-updates/nova-bridge-listing.js";
import { areEquivalentPaths, expandTilde } from "../utils/path.js";
import {
  searchDirectoryEntries,
  WORKSPACE_SEARCH_HIDDEN_DIRECTORIES,
} from "../utils/directory-suggestions.js";
import type { CheckoutDiffManager } from "./checkout-diff-manager.js";
import type { Resolvable } from "./speech/provider-resolver.js";
import type { SpeechReadinessSnapshot } from "./speech/speech-runtime.js";
import type pino from "pino";
import { ScheduleNotFoundError, ScheduleService } from "./schedule/service.js";
import {
  createGitHubService,
  GitHubAuthenticationError,
  GitHubCliMissingError,
  GitHubCommandError,
  type GitHubService,
} from "../services/github-service.js";
import type { ForgeService } from "../services/forge-service.js";
import type { ProviderUsageService } from "../services/quota-fetcher/service.js";
import type { ProviderQuotaObservationService } from "../services/quota-fetcher/governor-service.js";
import type { ProviderResetService } from "../services/quota-fetcher/reset-service.js";
import type { AccountOrderStatus } from "@getpaseo/protocol/account-order";
import type { ReadProfileRouteFacts } from "./agent/create-agent/profile-route-launch.js";
import {
  activeWorkspaceRecords,
  resolveWorkspaceRootAgent,
  summarizeFetchWorkspacesEntries,
  workspaceIdsOnCheckout,
  WorkspaceDirectory,
  type WorkspaceUpdatesFilter,
} from "./workspace-directory.js";
import { shouldEmitPendingBootstrapUpdate } from "./workspace-bootstrap-dedupe.js";
import {
  createPaseoWorktree,
  type CreatePaseoWorktreeInput,
  type CreatePaseoWorktreeResult,
} from "./paseo-worktree-service.js";
import { pendingFirstThread, type FirstThread, WorkspaceAutoName } from "./workspace-auto-name.js";
import {
  createPaseoWorktreeWorkflow as createWorktreeWorkflow,
  type CreatePaseoWorktreeWorkflowResult,
  handleCreatePaseoWorktreeRequest as handleCreateWorktreeRequest,
  handlePaseoWorktreeArchiveRequest as handleWorktreeArchiveRequest,
  handlePaseoWorktreeListRequest as handleWorktreeListRequest,
  handleWorkspaceSetupStatusRequest as handleWorkspaceSetupStatusRequestMessage,
  handleWorkspaceSetupRunRequest as handleWorkspaceSetupRunRequestMessage,
} from "./worktree-session.js";
import {
  archiveByScope,
  assertNoUnarchivedThreads,
  inspectWorkspaceArchive,
  WorkspaceEmptyCheckUnavailableError,
  WorkspaceNotEmptyError,
  WorktreeLossError,
  type ActiveWorkspaceRef,
} from "./workspace-archive-service.js";
import { NAMES_SHOWN } from "./worktree-loss.js";
import { WorkspaceSetupRuntime } from "./workspace-setup-runtime.js";
import { readWorkspacePreviewOrigin } from "./workspace-preview-origin.js";
import {
  previewBrokerRetireSupport,
  previewServiceKey,
  readPreviewBrokerStatus,
} from "./preview-broker-status.js";
import { admitPreviewRestart, previewBrokerRestarter } from "./preview-broker-restart.js";
import {
  SessionAuthorization,
  type DaemonPermission,
  type SessionCredentialKind,
} from "./authorization/index.js";
import { TaskOwnerEvidenceStore } from "./authorization/task-owner-evidence.js";

function resolveWorkspaceSetupRuntime(
  runtime: WorkspaceSetupRuntime | undefined,
): WorkspaceSetupRuntime {
  return runtime ?? new WorkspaceSetupRuntime();
}
import { WorktreeRequestError, toWorktreeWireError } from "./worktree-errors.js";
import { parseGitRemoteLocation } from "@getpaseo/protocol/git-remote";
import {
  createProjectDirectory,
  ProjectDirectoryRequestError,
} from "./project-directory-service.js";
import { runGitCommand } from "../utils/run-git-command.js";
import { findNativeSessionBusyError, nativeCopyRefusal } from "./agent/native-session-busy.js";
import { CreateAgentLifecycleDispatch } from "./agent/create-agent-lifecycle-dispatch.js";
import { resolveWorktreeSourceCwd } from "./workspace-source.js";

type ProviderSubagentManagerEvent = Extract<
  AgentManagerEvent,
  { type: "provider_subagent" }
>["event"];

// TODO: Remove once all app store clients are on >=0.1.45 and understand arbitrary provider strings.
// Clients before 0.1.45 validate providers with z.enum(["claude", "codex", "opencode"]) and reject
// the entire session message if they encounter an unknown provider.
const LEGACY_PROVIDER_IDS = new Set(["claude", "codex", "opencode"]);
// AgentManager.readStoredSwitchHistory's refusal when a native session replays no history. A
// failed saved read is retried as a TimelineHistoryRetryError with the same message.
const UNREADABLE_TRANSCRIPT_MESSAGE = "The original transcript could not be read.";
// Provider families whose saved transcripts can be read without resuming the thread.
const PASSIVE_HISTORY_PROVIDER_FAMILIES = new Set(["claude", "codex"]);
const MIN_VERSION_ALL_PROVIDERS = "0.1.45";
const MIN_VERSION_EXPLICIT_WORKSPACE_RECOVERY = "0.1.105";
function errorToFriendlyMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === "string") return error;
  return "Unknown error";
}

function isAppVersionAtLeast(appVersion: string | null, minVersion: string): boolean {
  if (!appVersion) return false;
  // Strip prerelease suffix: "0.1.45-beta.4" -> "0.1.45"
  const base = appVersion.replace(/-.*$/, "");
  const parts = base.split(".").map(Number);
  const minParts = minVersion.split(".").map(Number);
  for (let i = 0; i < minParts.length; i++) {
    const a = parts[i] ?? 0;
    const b = minParts[i] ?? 0;
    if (a > b) return true;
    if (a < b) return false;
  }
  return true;
}

function clientSupportsAllProviders(appVersion: string | null): boolean {
  return isAppVersionAtLeast(appVersion, MIN_VERSION_ALL_PROVIDERS);
}

function clientUsesLegacyWorkspaceRestore(appVersion: string | null): boolean {
  return (
    appVersion !== null && !isAppVersionAtLeast(appVersion, MIN_VERSION_EXPLICIT_WORKSPACE_RECOVERY)
  );
}

type DeleteFencedAgentStorage = AgentStorage & {
  beginDelete(agentId: string): void;
};

function beginAgentDeleteIfSupported(agentStorage: AgentStorage, agentId: string): void {
  if ("beginDelete" in agentStorage && typeof agentStorage.beginDelete === "function") {
    (agentStorage as DeleteFencedAgentStorage).beginDelete(agentId);
  }
}

const FETCH_AGENTS_SORT_KEYS = ["status_priority", "created_at", "updated_at", "title"] as const;

export function resolveWaitForFinishError(options: {
  status: "permission" | "error" | "idle";
  final: AgentSnapshotPayload | null;
}): string | null {
  if (options.status !== "error") {
    return null;
  }
  const message = options.final?.lastError;
  return typeof message === "string" && message.trim().length > 0 ? message : "Agent failed";
}

export interface SessionRuntimeMetrics {
  terminalDirectorySubscriptionCount: number;
  terminalSubscriptionCount: number;
  workspaceGitWatchedDirectoryCount: number;
  workspaceGitWorkspaceRecordCount: number;
  workspaceGitSubscriptionCount: number;
  inflightRequests: number;
  peakInflightRequests: number;
}

type FetchAgentsRequestMessage = Extract<SessionInboundMessage, { type: "fetch_agents_request" }>;
type FetchAgentHistoryRequestMessage = Extract<
  SessionInboundMessage,
  { type: "fetch_agent_history_request" }
>;
type AgentDirectoryRequestMessage = FetchAgentsRequestMessage | FetchAgentHistoryRequestMessage;

/** A copy the caller may sort, narrowed when it wants only some of the threads. */
function selectAgents(
  agents: AgentSnapshotPayload[],
  only: ((agent: AgentSnapshotPayload) => boolean) | undefined,
): AgentSnapshotPayload[] {
  return only ? agents.filter(only) : [...agents];
}

/**
 * Only history carries a query. The active-agents directory filters on
 * structure and never ranks, so it always reads as no query at all.
 */
function agentDirectorySearchQuery(request: AgentDirectoryRequestMessage): string {
  if (request.type !== "fetch_agent_history_request") return "";
  return request.search?.trim() ?? "";
}

/**
 * Whether this request asked for message text as well as names. Matching entries keep the
 * requested chronological order either way: the cursor paginates that order, so a relevance
 * re-rank would make the next page unreachable.
 */
function agentDirectorySearchesMessages(request: AgentDirectoryRequestMessage): boolean {
  return (
    request.type === "fetch_agent_history_request" && request.searchScope === "names_and_messages"
  );
}

/**
 * How many sessions one request may read message text for. Each read can open a transcript and
 * parse it, so an unbounded scan would block the daemon on a query that matches few names.
 */
const MESSAGE_SEARCH_SESSION_BUDGET = 150;
/** Stands in for a session the budget stopped us from reading. */
const UNSEARCHED_SESSION: TranscriptMatchResult = { status: "unavailable" };

/** Reported only when something was actually skipped, and never on a names-only reply. */
function optionalSkippedCount(count: number): { messageSearchSkipped?: number } {
  return count > 0 ? { messageSearchSkipped: count } : {};
}

/** Whether a searched candidate belongs in the page, and whether its text was fully read. */
function resolveSearchedEntry(
  row: { entry: FetchAgentsResponseEntry; nameMatch: boolean },
  messageResult: TranscriptMatchResult | null,
): { entry: FetchAgentsResponseEntry | null; notFullySearched: boolean } {
  if (row.nameMatch) return { entry: row.entry, notFullySearched: false };
  if (!messageResult) return { entry: null, notFullySearched: false };
  if (messageResult.status === "match") {
    return { entry: { ...row.entry, messageMatch: messageResult.match }, notFullySearched: false };
  }
  // Searched partially, or not at all: either way this session cannot be claimed to hold no
  // match, so the response counts it as not fully searched.
  return { entry: null, notFullySearched: messageResult.status !== "none" };
}
type FetchAgentsRequestFilter = NonNullable<FetchAgentsRequestMessage["filter"]>;
type FetchAgentsRequestSort = NonNullable<FetchAgentsRequestMessage["sort"]>[number];
type FetchAgentsResponsePayload = Extract<
  SessionOutboundMessage,
  { type: "fetch_agents_response" }
>["payload"];
type FetchAgentsResponseEntry = FetchAgentsResponsePayload["entries"][number];
type FetchAgentsResponsePageInfo = FetchAgentsResponsePayload["pageInfo"];
type AgentUpdatesFilter = FetchAgentsRequestFilter;
type CreateAgentRequestMessage = Extract<SessionInboundMessage, { type: "create_agent_request" }>;

interface ResolvedSessionCreateAgentIntent {
  config: AgentSessionConfig;
  intent: CreateAgentIntent;
  createdDirectoryWorkspace: boolean;
}

type FetchWorkspacesRequestMessage = Extract<
  SessionInboundMessage,
  { type: "fetch_workspaces_request" }
>;
type FetchWorkspacesRequestFilter = NonNullable<FetchWorkspacesRequestMessage["filter"]>;
type FetchWorkspacesResponsePayload = Extract<
  SessionOutboundMessage,
  { type: "fetch_workspaces_response" }
>["payload"];
type FetchWorkspacesResponseEntry = FetchWorkspacesResponsePayload["entries"][number];
type FetchWorkspacesResponsePageInfo = FetchWorkspacesResponsePayload["pageInfo"];
type WorkspaceProjectDescriptorPayload = FetchWorkspacesResponsePayload["emptyProjects"][number];
type WorkspaceGithubSearchRepositoriesResponsePayload = Extract<
  SessionOutboundMessage,
  { type: "workspace.github.search_repositories.response" }
>["payload"];
type WorkspaceUpdatePayload = Extract<
  SessionOutboundMessage,
  { type: "workspace_update" }
>["payload"];
interface WorkspaceUpdatesSubscriptionState {
  subscriptionId: string;
  owner: OwnedSubscription;
  syncEnabled?: boolean;
  filter?: WorkspaceUpdatesFilter;
  isBootstrapping: boolean;
  pendingUpdatesByWorkspaceId: Map<string, WorkspaceUpdatePayload>;
  lastEmittedByWorkspaceId: Map<string, WorkspaceUpdatePayload>;
  visibleEmptyProjectIds?: Set<string>;
}

class SessionRequestError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "SessionRequestError";
  }
}

export interface SessionFileSystem {
  isDirectory(path: string): Promise<boolean>;
}

const nodeSessionFileSystem: SessionFileSystem = {
  async isDirectory(path) {
    const stats = await stat(path).catch(() => null);
    return stats?.isDirectory() ?? false;
  },
};

// Stub types for features under development (modules not yet available)
type AgentMcpTransportFactory = () => Promise<unknown>;

/** Daemon-wide service principal operations; revocation also disconnects the principal. */
export interface ServicePrincipalManagement {
  list(): Promise<ServicePrincipal[]>;
  create(input: {
    label: string;
    permissions: readonly DaemonPermission[];
    grants?: readonly AgentGrant[];
    expiresAt?: string | null;
    issuerPrincipalId: string;
  }): Promise<{ principal: ServicePrincipal; token: string }>;
  revoke(id: string, actorPrincipalId: string): Promise<ServicePrincipal>;
  setGrants(
    id: string,
    grants: readonly AgentGrant[],
    actorPrincipalId: string,
  ): Promise<ServicePrincipal>;
}

export interface SessionOptions {
  maintenanceRestart?: MaintenanceRestartBridge;
  coordinatorBootstrap?: BootstrapReviewService;
  messageQueue?: MessageQueueService;
  connectedHosts?: ConnectedHosts;
  executionNodes?: ExecutionNodeRegistry;
  sourceId?: string;
  routed?: boolean;
  browserToolsBroker?: BrowserToolsBroker | null;
  clientId: string;
  /** From authenticated transport admission, never client request data. */
  principalId?: string | null;
  /** The daemon's sharing state. A `person:` session without it can do nothing. */
  personSessions?: PersonSessionSource;
  /** When a person session signed in, from admission. */
  signedInAt?: Date;
  /** Present only when the owner switched sharing on; answers `sharing.*` requests. */
  sharingManagement?: SharingManagement;
  /** Self-declared in hello; distinguishes owner interfaces from bridges and tools. */
  clientType?: "mobile" | "browser" | "cli" | "mcp" | "hub";
  permissions: readonly DaemonPermission[];
  appVersion?: string | null;
  clientCapabilities?: Record<string, unknown> | null;
  onMessage: (msg: SessionOutboundMessage) => void;
  onMessageToSource?: (source: object, msg: SessionOutboundMessage) => void | Promise<void>;
  onBinaryMessage?: (frame: Uint8Array) => void;
  onBinaryMessageToSource?: (source: object, frame: Uint8Array) => Promise<void>;
  getTransportBufferedAmount?: (source?: object) => number | null;
  getConnectedHostBufferedAmount?: () => number | null;
  onLifecycleIntent?: (intent: SessionLifecycleIntent) => void;
  onWorkspaceRecovered?: (workspace: PersistedWorkspaceRecord) => Promise<void>;
  publishScriptStatusUpdate?: (message: ScriptStatusUpdateMessage) => void;
  logger: pino.Logger;
  downloadTokenStore: DownloadTokenStore;
  pushNotifications: PushNotifications;
  /** Browser push for the owner's devices. Omitted where the daemon does not offer it. */
  webPush?: WebPush;
  paseoHome: string;
  worktreesRoot?: string;
  projectsFolder?: ProjectsFolderConfig;
  agentManager: AgentManager;
  /** Shared message-text index. Omitted in tests and by hosts that do not offer the wider scope. */
  transcriptTextIndex?: TranscriptTextIndex;
  agentStorage: AgentStorage;
  messageReceipts: Pick<MessageReceipts, "send">;
  agentMessages: AgentMessageDelivery;
  ownerCommands?: Pick<
    OwnerCommandService,
    "start" | "cancel" | "closeThread" | "forgetThread" | "reserveIdleThreadForNativeCopy"
  >;
  creationService: Pick<CreationService, "create" | "subscribe">;
  projectRegistry: ProjectRegistry;
  workspaceRegistry: WorkspaceRegistry;
  directorySync?: DirectorySyncService;
  workspaceLabelService?: WorkspaceLabelService;
  filesystem?: SessionFileSystem;
  scheduleService: ScheduleService;
  /** Runs of saved graphs. Null while the Host's configuration leaves them off. */
  graphRuns?: SessionGraphRuns | null;
  /** The saved graphs themselves, and null at the same time. */
  savedGraphs?: SessionSavedGraphs | null;
  /** Practice mode of Factory's projects, and null at the same time. */
  graphPractice?: SessionGraphPractice | null;
  /** Manual worktree storage inspection and owner-selected cleanup. */
  worktreeStorage?: SessionWorktreeStorage | null;
  checkoutDiffManager: CheckoutDiffManager;
  github?: ForgeService;
  createAgentMcpTransport?: AgentMcpTransportFactory;
  // Injected so tests can substitute the git branch rename without module mocks;
  // defaults to the real checkout-git implementation.
  renameCurrentBranch?: typeof renameCurrentBranchDefault;
  workspaceGitService: WorkspaceGitService;
  workspaceRuntimeStore: WorkspaceRuntimeStore;
  workspaceAutoName: WorkspaceAutoName;
  /**
   * Related-workspace suggestions for unsent drafts. WebSocketServer always supplies it; only
   * tests that do not exercise the suggestion construct a session without one.
   */
  workspaceMatchSuggestions?: WorkspaceMatchSuggestions;
  workspaceLock?: WorkspaceLifecycleLock;
  /** Which threads the live list leaves out. */
  finishedHelpers?: Pick<FinishedHelpers, "hiddenSince">;
  sidebarState?: SidebarStateStore;
  daemonConfigStore: DaemonConfigStore;
  pluginRuntime?: {
    wait: import("./plugins/lifecycle/index.js").PluginLifecycle["wait"];
    before: import("./plugins/lifecycle/index.js").PluginLifecycle["before"];
    emit: import("./plugins/lifecycle/index.js").PluginLifecycle["emit"];
    listPlugins(options?: {
      includeBuiltinProviders?: boolean;
    }): Promise<import("@getpaseo/protocol/messages").PluginListItem[]>;
    getLogs(pluginId: string): import("@getpaseo/protocol/messages").PluginLogEntry[];
    installDirectory(input: {
      path: string;
      id?: string;
      binding?: import("@getpaseo/protocol/plugin-installation").PluginDirectoryBinding;
    }): Promise<import("@getpaseo/protocol/messages").PluginListItem>;
    inspectDirectory(path: string): Promise<{ id: string }>;
    installSource(input: {
      source: string;
      id?: string;
      ref?: string;
    }): Promise<import("@getpaseo/protocol/messages").PluginListItem>;
    resolveSource(input: {
      source: string;
      ref?: string;
    }): Promise<import("@getpaseo/protocol/plugin-installation").ResolvedPluginSource>;
    installResolvedSource(input: {
      resolved: import("@getpaseo/protocol/plugin-installation").ResolvedPluginSource;
      id?: string;
      enabled: boolean;
    }): Promise<import("@getpaseo/protocol/messages").PluginListItem>;
    statusSources(
      pluginId?: string,
    ): Promise<import("@getpaseo/protocol/messages").PluginSourceStatusItem[]>;
    previewUpdates(input: {
      pluginId?: string;
      target?: import("@getpaseo/protocol/messages").PluginUpdateSelection;
    }): Promise<import("@getpaseo/protocol/messages").PluginUpdatePreview[]>;
    applyUpdates(
      proposals: import("@getpaseo/protocol/messages").PluginUpdateProposal[],
    ): Promise<import("@getpaseo/protocol/messages").PluginUpdateResult[]>;
    updateSources(
      pluginId?: string,
    ): Promise<import("@getpaseo/protocol/messages").PluginSourceUpdateItem[]>;
    reloadPlugin(pluginId: string): Promise<import("@getpaseo/protocol/messages").PluginListItem>;
    enablePlugin(pluginId: string): Promise<import("@getpaseo/protocol/messages").PluginListItem>;
    disablePlugin(pluginId: string): Promise<import("@getpaseo/protocol/messages").PluginListItem>;
    removePlugin(pluginId: string): Promise<void>;
    subscribe(listener: (pluginId: string) => void): () => void;
    subscribeSettings?(listener: (pluginId: string, settingsId: string) => void): () => void;
    catalog(): Array<{ id: string; clientBundle: string; clientBundleHash?: string }>;
    supportsLeanFactoryReads?(): boolean;
    supportsLeanFactorySetup?(): boolean;
    invokePluginRpc(
      pluginId: string,
      method: string,
      input: unknown,
      caller?: Parameters<LeanHandlers["invokeSocket"]>[2],
    ): Promise<unknown>;
    subscribePluginRpc(
      pluginId: string,
      method: string,
      input: unknown,
    ): import("./plugins/runtime-subscription.js").PluginRuntimeSubscription;
    listUsageReports(options?: {
      forceRefresh?: boolean;
      reportIds?: string[];
    }): Promise<UsageReportEntry[]>;
    listLegacyUsage(): Promise<{ fetchedAt: string; providers: ProviderUsage[] }>;
  };
  orchestrationSkills?: import("./orchestration-skills/index.js").OrchestrationSkills;
  mcpBaseUrl?: string | null;
  stt: Resolvable<SpeechToTextProvider | null>;
  sttLanguage?: string;
  tts: Resolvable<TextToSpeechProvider | null>;
  speechModels?: SpeechModelsSessionOptions["runtime"];
  terminalManager: TerminalManager | null;
  providerSnapshotManager: ProviderSnapshotManager;
  providerUsageService: ProviderUsageService;
  providerQuotaObservationService?: Pick<ProviderQuotaObservationService, "read">;
  providerResetService?: ProviderResetService;
  providerLoginService?: ProviderLoginService;
  /** What the move rule sees for each row of the order; absent on daemons that do not report it. */
  readAccountOrderStatus?: (model?: string) => Promise<AccountOrderStatus>;
  /** Facts for routing the profile of a new thread the owner starts from the app. */
  readProfileRouteFacts?: ReadProfileRouteFacts;
  hubExecutionAgents?: HubExecutionAgents;
  hubRelationships?: HubRelationshipManagement;
  servicePrincipals?: ServicePrincipalManagement;
  /** Resource-scoped agent authority of a service principal. */
  agentGrants?: readonly AgentGrant[];
  /** Display label of a service principal, used for message attribution. */
  principalLabel?: string;
  serviceProxy?: ServiceProxySubsystem;
  scriptRuntimeStore?: WorkspaceScriptRuntimeStore;
  workspaceSetupObservation?: WorkspaceSetupObservation;
  workspaceSetupRuntime?: WorkspaceSetupRuntime;
  onBranchChanged?: (
    workspaceId: string,
    oldBranch: string | null,
    newBranch: string | null,
  ) => void;
  getDaemonTcpPort?: () => number | null;
  getDaemonTcpHost?: () => string | null;
  serviceProxyPublicBaseUrl?: string | null;
  resolveScriptHealth?: (hostname: string) => ScriptHealthState | null;
  voice?: {
    turnDetection?: Resolvable<TurnDetectionProvider | null>;
  };
  voiceBridge?: {
    registerVoiceSpeakHandler?: (agentId: string, handler: VoiceSpeakHandler) => void;
    unregisterVoiceSpeakHandler?: (agentId: string) => void;
    registerVoiceCallerContext?: (agentId: string, context: VoiceCallerContext) => void;
    unregisterVoiceCallerContext?: (agentId: string) => void;
  };
  dictation?: {
    finalTimeoutMs?: number;
    stt?: Resolvable<SpeechToTextProvider | null>;
    sttLanguage?: string;
    getSpeechReadiness?: () => SpeechReadinessSnapshot;
  };
  serverId?: string;
  daemonVersion?: string;
  daemonRuntimeConfig?: DaemonRuntimeConfig;
  getWebSocketRuntimeMetrics?: () => DaemonWebSocketRuntimeDiagnosticSnapshot | null;
}

export type SessionLifecycleIntent =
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

function parseClientCapabilities(
  capabilities: Record<string, unknown> | null | undefined,
): ReadonlySet<ClientCapability> {
  if (!capabilities) {
    return new Set();
  }
  const known = new Set<ClientCapability>(Object.values(CLIENT_CAPS));
  const result: ClientCapability[] = [];
  for (const [key, value] of Object.entries(capabilities)) {
    if (value === true && known.has(key as ClientCapability)) {
      result.push(key as ClientCapability);
    }
  }
  return new Set(result);
}

function sessionRequestId(message: SessionInboundMessage): string | null {
  if ("requestId" in message && typeof message.requestId === "string") {
    return message.requestId;
  }
  if (
    "payload" in message &&
    typeof message.payload === "object" &&
    message.payload !== null &&
    "requestId" in message.payload &&
    typeof message.payload.requestId === "string"
  ) {
    return message.payload.requestId;
  }
  return null;
}

type RegistryTransition = "created" | "unarchived" | "existing";

interface ArchivedRecordSnapshot {
  archivedAt?: string | null;
}

interface WorkspaceUpdateOptions {
  removedProjectId?: string;
  optimisticStatus?: WorkspaceDescriptorPayload["status"];
}

function resolveDirectorySync(service: DirectorySyncService | undefined): DirectorySyncService {
  return service ?? new DirectorySyncService();
}

function describeRegistryTransition(record: ArchivedRecordSnapshot | null): RegistryTransition {
  if (!record) {
    return "created";
  }
  return record.archivedAt ? "unarchived" : "existing";
}

/**
 * Session represents a single connected client session.
 * It owns all state management, orchestration logic, and message processing.
 * Session has no knowledge of WebSockets - it only emits and receives messages.
 */
function resolveWorkspaceLabelService(
  service: WorkspaceLabelService | undefined,
): WorkspaceLabelService | null {
  return service ?? null;
}

function hasInitialCreationPrompt(
  request?: Pick<AgentCreateRequest, "initialPrompt" | "initialGoal" | "images" | "attachments">,
): boolean {
  return Boolean(
    request &&
    (request.initialGoal ||
      buildAgentPrompt(request.initialPrompt?.trim() ?? "", request.images, request.attachments)
        .length),
  );
}

function workspaceLabelErrorCode(error: unknown): string {
  if (
    error instanceof WorkspaceLabelError ||
    error instanceof WorkspaceLabelStorageUncertainError ||
    error instanceof SessionRequestError
  ) {
    return error.code;
  }
  return "workspace_label_failed";
}

interface ClientActivity {
  deviceType: "web" | "mobile";
  focusedAgentId: string | null;
  focusedTerminalId: string | null;
  lastActivityAt: Date;
  appVisible: boolean;
  appVisibilityChangedAt: Date;
  windowFocused: boolean;
  /** When this Host last received a report of new use, on its own clock. */
  usedAtMs: number | null;
}

/** Whether a rollover change turns paid moves (next model and listed gateways) on. */
function raisesPaidMoves(
  current: { nextModel: boolean; gateways: string } | undefined,
  change: { nextModel?: boolean; gateways?: string } | undefined,
): boolean {
  if (!change) return false;
  const after = {
    nextModel: change.nextModel ?? current?.nextModel ?? true,
    gateways: change.gateways ?? current?.gateways ?? "never",
  };
  return allowsPaidMoves(after) && !allowsPaidMoves(current);
}

function allowsPaidMoves(value: { nextModel?: boolean; gateways?: string } | undefined): boolean {
  return value?.nextModel === true && value.gateways === "profile";
}

export class Session {
  private readonly connectedHostSession: ConnectedHostSession | null;
  private readonly executionNodes?: ExecutionNodeRegistry;
  private readonly executionNodeSession: ExecutionNodeSession | null;
  private routed = false;
  private readonly sourceRouted = new WeakMap<object, boolean>();
  isRouted(): boolean {
    return this.routed;
  }
  getHostSourceId(): string {
    return this.hostSourceId;
  }
  private hostSourceId: string;
  setHostSource(sourceId: string): void {
    this.hostSourceId = sourceId;
    this.connectedHostSession?.setSource(sourceId);
  }
  setRouted(routed: boolean): void {
    this.routed = routed;
  }
  setSourceRouted(source: object, routed: boolean): void {
    this.sourceRouted.set(source, routed);
  }
  routedFor(source: object | undefined): boolean {
    if (source && this.sourceRouted.has(source)) {
      return this.sourceRouted.get(source) === true;
    }
    return this.routed;
  }
  /**
   * Per socket, set by the WebSocket server and never from the hello: present only for a socket
   * that is a host-link channel. Kept per socket for the reason credentialFor is (#590): a
   * session can hold a host-link socket and an ordinary one at once. The producer server is what
   * the opener claimed (#525).
   */
  private readonly sourceHostLinks = new WeakMap<object, { producerServerId: string | null }>();
  setSourceHostLink(source: object, link: { producerServerId: string | null } | null): void {
    if (link) this.sourceHostLinks.set(source, link);
    else this.sourceHostLinks.delete(source);
  }
  hostLinkFor(source: object | undefined): { producerServerId: string | null } | null {
    return source ? (this.sourceHostLinks.get(source) ?? null) : null;
  }
  readonly delivery = new SessionDelivery(
    (source, message) => {
      if (!this.permitsOutbound(message)) return;
      if (this.onMessageToSource) return this.onMessageToSource(source, message);
      this.onMessage(message);
    },
    (source, frame) => {
      if (this.sharingRestricted) return;
      if (this.onBinaryMessageToSource) {
        return this.onBinaryMessageToSource(source, frame);
      } else this.emitBinary(frame);
    },
    (source, message) => {
      const adapted = this.workspaceSetupMessageForClient(message, source);
      // Delivery proofs follow the projected object, so projection happens here.
      if (this.sharingRestricted) return this.projectForPerson(adapted);
      return this.isServicePrincipal() ? projectServiceDirectoryMessage(adapted) : adapted;
    },
    (request, message) =>
      this.sessionLogger.warn(
        {
          requestType: request.type,
          messageType: message.type,
          status: message.type === "status" ? message.payload.status : undefined,
        },
        "Unrecognized reply contract; application delivery denied",
      ),
  );
  private readonly browserToolsBroker: SessionOptions["browserToolsBroker"];
  private readonly clientId: string;
  private readonly serverId: string | undefined;
  private readonly authorization: SessionAuthorization;
  private readonly ownerEvidence: TaskOwnerEvidenceStore;
  private readonly principalId: string | null | undefined;
  /** True for a `person:` or `gateway:` principal: the sharing guard alone decides for it. */
  private readonly sharingRestricted: boolean;
  private readonly personSessions: PersonSessionSource | null;
  private readonly personGuard: PersonSessionGuard | null;
  private readonly sharingManagement: SharingManagement | null;
  // Messages the guard produced for this session; only these may reach its sockets.
  private readonly personProjected = new WeakSet<object>();
  private readonly personRefusals = new WeakSet<object>();
  // Inbound messages the guard admitted, on their way through handleRequest.
  private readonly personAdmitted = new WeakSet<object>();
  private personDirectory: PersonDirectory | null = null;
  // A person's open listings, by subscription. Visibility changes are sent through them.
  private readonly personThreadFeeds = new Map<string, OwnedSubscription>();
  private readonly personWorkspaceFeeds = new Map<string, OwnedSubscription>();
  private readonly readProfileRouteFacts: ReadProfileRouteFacts | undefined;
  /** How each socket's own transport admission authenticated it; never request data. */
  private readonly sourceCredentials = new WeakMap<object, SessionCredentialKind | null>();
  private readonly clientType: SessionOptions["clientType"];
  private appVersion: string | null;
  private clientCapabilities: ReadonlySet<ClientCapability>;
  private readonly sessionId: string;
  private readonly onMessage: (msg: SessionOutboundMessage) => void;
  private readonly onMessageToSource:
    | ((source: object, msg: SessionOutboundMessage) => void | Promise<void>)
    | null;
  private readonly onBinaryMessage: ((frame: Uint8Array) => void) | null;
  private readonly onBinaryMessageToSource:
    | ((source: object, frame: Uint8Array) => Promise<void>)
    | null;
  private readonly getTransportBufferedAmount: (source?: object) => number | null;
  private readonly onLifecycleIntent: ((intent: SessionLifecycleIntent) => void) | null;
  private readonly onWorkspaceRecovered:
    | ((workspace: PersistedWorkspaceRecord) => Promise<void>)
    | null;
  private readonly sessionLogger: pino.Logger;
  private readonly paseoHome: string;
  private readonly projectIcons: ProjectIconReader;
  private readonly heavyJobStatus: ReturnType<typeof sharedHeavyJobStatusReader>;
  private readonly worktreesRoot: string | undefined;
  private readonly projectsFolder: ProjectsFolderPolicy | null;
  private readonly rewindInitiators = new Map<string, object | undefined>();

  private agentManager: AgentManager;
  private readonly transcriptTextIndex: TranscriptTextIndex | undefined;
  private readonly agentStorage: AgentStorage;
  private readonly projectRegistry: ProjectRegistry;
  private readonly workspaceRegistry: WorkspaceRegistry;
  private readonly agentDirectory: AgentDirectory;
  private readonly directorySync: DirectorySyncService;
  private readonly filesystem: SessionFileSystem;
  private readonly github: ForgeService;
  private readonly renameCurrentBranch: typeof renameCurrentBranchDefault;
  private readonly workspaceGitService: WorkspaceGitService;
  private readonly workspaceRuntimeStore: WorkspaceRuntimeStore;
  private readonly workspaceAutoName: WorkspaceAutoName;
  private readonly workspaceMatchSuggestions: WorkspaceMatchSuggestions | undefined;
  private readonly gitMutation: GitMutationService;
  private readonly workspaceProvisioning: WorkspaceProvisioningService;
  private readonly workspaceRecovery: WorkspaceRecoveryService;
  private readonly sidebarState: SidebarStateStore | undefined;
  private readonly workspaceLock: WorkspaceLifecycleLock | undefined;
  private readonly finishedHelpers: SessionOptions["finishedHelpers"];
  private readonly daemonConfigStore: DaemonConfigStore;
  private readonly pushNotifications: PushNotifications;
  private readonly webPush: WebPush | undefined;
  private readonly pluginRuntime: SessionOptions["pluginRuntime"];
  private readonly orchestrationSkills: SessionOptions["orchestrationSkills"];
  private readonly messageQueue: MessageQueueService | undefined;
  private readonly queueDownloadTokens: DownloadTokenStore;
  private readonly queueSubscriptions = new Map<
    string,
    { agentId: string; owner: OwnedSubscription; unsubscribe: () => void }
  >();
  private readonly lastActiveProviderSubagentCount = new Map<string, number>();
  private unsubscribeAgentEvents: (() => void) | null = null;
  private unsubscribeProjectMutations: (() => void) | null = null;
  private unsubscribePluginChanges: (() => void) | null = null;
  private unsubscribeWorkspaceMutations: (() => void) | null = null;
  private registryMutationQueue: Promise<void> = Promise.resolve();
  private projectUpdateQueue: Promise<void> = Promise.resolve();
  private isCleanedUp = false;
  private readonly timelineSubscriptions = new Map<
    string,
    { owner: OwnedSubscription; agentIds: Set<string> }
  >();
  private readonly clientSources = new Map<
    object,
    {
      capabilities: ReadonlySet<ClientCapability>;
      appVersion: string | null;
      activity: ClientActivity | null;
      pushToken: string | null;
    }
  >();
  private unsubscribeTerminalWorkspaceContributionEvents: (() => void) | null = null;
  private readonly agentUpdates: AgentUpdatesService;
  private readonly novaBridgeListing: NovaBridgeListing;
  private readonly workspaceUpdatesSubscriptions = new Map<
    string,
    WorkspaceUpdatesSubscriptionState
  >();
  private readonly workspaceLabelService: WorkspaceLabelService | null;
  private readonly eventSubscriptions = new Map<
    string,
    { owner: OwnedSubscription; events: Set<SessionEventSubscription>; notifications: boolean }
  >();
  private readonly workspaceUpdateTails = new Map<string, Promise<void>>();
  private readonly terminalManager: TerminalManager | null;
  private readonly providerSnapshotManager: ProviderSnapshotManager;
  private readonly providerUsageService: ProviderUsageService;
  private readonly serviceProxy: ServiceProxySubsystem | null;
  private readonly scriptRuntimeStore: WorkspaceScriptRuntimeStore | null;
  private readonly getDaemonTcpPort: (() => number | null) | null;
  private readonly getDaemonTcpHost: (() => string | null) | null;
  private readonly serviceProxyPublicBaseUrl: string | null;
  private readonly resolveScriptHealth: ((hostname: string) => ScriptHealthState | null) | null;
  private readonly terminalController: TerminalSessionController;
  private inflightRequests = 0;
  private peakInflightRequests = 0;
  private readonly workspaceSetupObservation: WorkspaceSetupObservation;
  private readonly unsubscribeSetupObservation: () => void;
  private readonly workspaceSetupRuntime: WorkspaceSetupRuntime;
  private readonly workspaceGitObserver: WorkspaceGitObserverService;
  private readonly workspaceDirectory: WorkspaceDirectory;
  private readonly voiceSessions: VoiceSessions;
  private readonly checkoutSession: CheckoutSession;
  private readonly scheduleSession: ScheduleSession;
  private readonly providerCatalogSession: ProviderCatalogSession;
  private readonly assertProviderCanBeRemoved: (providerId: string) => void;
  private readonly usageSession: UsageSession;
  private readonly speechModelsSession: SpeechModelsSession;
  private readonly workspaceFilesSession: WorkspaceFilesSession;
  private readonly agentConfigSession: AgentConfigSession;
  private readonly graphRunSession: GraphRunSession;
  private readonly savedGraphSession: SavedGraphSession;
  private readonly graphPracticeSession: GraphPracticeSession;
  private readonly worktreeStorageSession: WorktreeStorageSession;
  private readonly projectConfigSession: ProjectConfigSession;
  private readonly daemonSession: DaemonSession;
  private readonly hubExecutionController: HubExecutionController | null;
  private readonly servicePrincipals: ServicePrincipalManagement | null;
  private agentGrants: AgentGrantGuard | null = null;
  private readonly principalLabel: string | undefined;
  private readonly workspaceScripts: WorkspaceScriptsService;
  private readonly messageReceipts: Pick<MessageReceipts, "send">;
  private readonly agentMessages: AgentMessageDelivery;
  private readonly ownerCommands: SessionOptions["ownerCommands"];
  private readonly createAgentLifecycleDispatch: CreateAgentLifecycleDispatch;
  private readonly creationService: Pick<CreationService, "create" | "subscribe">;

  private readonly coordinatorBootstrap: BootstrapReviewService | undefined;
  private readonly maintenanceRestart: MaintenanceRestartBridge | undefined;

  constructor(options: SessionOptions) {
    this.sidebarState = options.sidebarState;
    this.workspaceLock = options.workspaceLock;
    this.finishedHelpers = options.finishedHelpers;
    this.coordinatorBootstrap = options.coordinatorBootstrap;
    this.maintenanceRestart = options.maintenanceRestart;
    const {
      clientId,
      permissions,
      appVersion,
      clientCapabilities,
      onMessage,
      onMessageToSource,
      onBinaryMessage,
      onBinaryMessageToSource,
      getTransportBufferedAmount,
      onLifecycleIntent,
      onWorkspaceRecovered,
      publishScriptStatusUpdate,
      logger,
      downloadTokenStore,
      pushNotifications,
      paseoHome,
      worktreesRoot,
      agentManager,
      agentStorage,
      projectRegistry,
      workspaceRegistry,
      directorySync,
      workspaceLabelService,
      filesystem,
      scheduleService,
      checkoutDiffManager,
      github,
      renameCurrentBranch,
      workspaceGitService,
      workspaceRuntimeStore,
      workspaceAutoName,
      workspaceMatchSuggestions,
      daemonConfigStore,
      pluginRuntime,
      orchestrationSkills,
      stt,
      sttLanguage,
      tts,
      speechModels,
      terminalManager,
      providerSnapshotManager,
      providerUsageService,
      providerQuotaObservationService,
      providerResetService,
      providerLoginService,
      readAccountOrderStatus,
      serviceProxy,
      scriptRuntimeStore,
      workspaceSetupObservation,
      workspaceSetupRuntime,
      onBranchChanged,
      getDaemonTcpPort,
      getDaemonTcpHost,
      serviceProxyPublicBaseUrl,
      resolveScriptHealth,
      voice,
      voiceBridge,
      dictation,
      serverId,
      daemonVersion,
      daemonRuntimeConfig,
      getWebSocketRuntimeMetrics,
    } = options;
    this.messageQueue = options.messageQueue;
    this.queueDownloadTokens = downloadTokenStore;
    this.browserToolsBroker = options.browserToolsBroker;
    this.clientId = clientId;
    this.serverId = serverId;
    this.authorization = new SessionAuthorization(
      permissions,
      sessionRestrictionsFor(options.principalId),
    );
    this.servicePrincipals = options.servicePrincipals ?? null;
    this.principalLabel = options.principalLabel;
    this.principalId = options.principalId;
    const sharing = sharingSessionParts(options);
    this.sharingRestricted = sharing.restricted;
    this.personSessions = sharing.personSessions;
    this.personGuard = sharing.personGuard;
    this.sharingManagement = sharing.management;
    this.readProfileRouteFacts = options.readProfileRouteFacts;
    this.clientType = options.clientType;
    this.ownerEvidence = new TaskOwnerEvidenceStore(paseoHome);

    this.appVersion = appVersion ?? null;
    this.clientCapabilities = parseClientCapabilities(clientCapabilities);
    this.sessionId = uuidv4();
    this.hostSourceId = hostSource(options);
    this.connectedHostSession = createHostSession(options, this);
    this.executionNodes = options.executionNodes;
    this.executionNodeSession = createExecutionNodeSession(options.executionNodes, (message) =>
      this.publish(message),
    );
    this.onMessage = onMessage;
    this.onMessageToSource = onMessageToSource
      ? (source, message) => this.observeSourceSend(() => onMessageToSource(source, message))
      : null;
    this.onBinaryMessage = onBinaryMessage ?? null;
    this.onBinaryMessageToSource = onBinaryMessageToSource
      ? (source, frame) => this.observeSourceSend(() => onBinaryMessageToSource(source, frame))
      : null;
    this.getTransportBufferedAmount = getTransportBufferedAmount ?? (() => 0);
    this.onLifecycleIntent = onLifecycleIntent ?? null;
    this.onWorkspaceRecovered = onWorkspaceRecovered ?? null;
    this.pushNotifications = pushNotifications;
    this.webPush = options.webPush;
    this.paseoHome = paseoHome;
    this.messageReceipts = options.messageReceipts;
    this.agentMessages = options.agentMessages;
    this.ownerCommands = options.ownerCommands;
    this.creationService = options.creationService;
    this.projectIcons = new ProjectIconReader(paseoHome);
    // One reader per daemon home, shared by every connection, so a slow disk is read once.
    this.heavyJobStatus = sharedHeavyJobStatusReader(paseoHome);
    this.worktreesRoot = worktreesRoot;
    this.projectsFolder = projectsFolderPolicyFor(options.projectsFolder);
    this.pluginRuntime = pluginRuntime;
    this.orchestrationSkills = orchestrationSkills;
    this.sessionLogger = logger.child({
      module: "session",
      clientId: this.clientId,
      sessionId: this.sessionId,
    });
    this.workspaceFilesSession = new WorkspaceFilesSession({
      host: {
        emit: (msg, source) => this.emitForSource(msg, source),
        emitBinary: (frame, source) => this.emitBinaryReply(frame, source),
        hasBinaryChannel: () => this.onBinaryMessage !== null,
      },
      downloadTokenStore,
      paseoHome,
      logger: this.sessionLogger,
    });
    this.agentManager = agentManager;
    this.transcriptTextIndex = options.transcriptTextIndex;
    this.agentStorage = agentStorage;
    this.setAgentGrants(options.agentGrants);
    this.projectRegistry = projectRegistry;
    this.workspaceRegistry = workspaceRegistry;
    this.directorySync = resolveDirectorySync(directorySync);
    this.workspaceLabelService = resolveWorkspaceLabelService(workspaceLabelService);
    this.filesystem = filesystem ?? nodeSessionFileSystem;
    this.github = github ?? createGitHubService();
    this.renameCurrentBranch = renameCurrentBranch ?? renameCurrentBranchDefault;
    this.workspaceGitService = workspaceGitService;
    this.workspaceRuntimeStore = workspaceRuntimeStore;
    this.gitMutation = createGitMutationService({
      workspaceGitService: this.workspaceGitService,
      logger: this.sessionLogger,
    });
    this.workspaceAutoName = workspaceAutoName;
    this.workspaceMatchSuggestions = workspaceMatchSuggestions;
    this.workspaceProvisioning = createWorkspaceProvisioningService({
      lifecycle: this.pluginRuntime,
      serverId,
      workspaceRegistry: this.workspaceRegistry,
      projectRegistry: this.projectRegistry,
      workspaceGitService: this.workspaceGitService,
      isDirectory: (path) => this.filesystem.isDirectory(path),
      workspaceLock: this.workspaceLock,
      logger: this.sessionLogger,
    });
    this.workspaceRecovery = createWorkspaceRecoveryService({
      serverId,
      paseoHome: this.paseoHome,
      worktreesRoot: this.worktreesRoot,
      getWorkspace: (workspaceId) => this.workspaceRegistry.get(workspaceId),
      getProject: (projectId) => this.projectRegistry.get(projectId),
      isDirectory: (path) => this.filesystem.isDirectory(path),
      unarchiveWorkspace: async (workspace) => {
        await this.workspaceProvisioning.ensureWorkspaceRecordUnarchived(workspace, {
          lockHeld: true,
        });
      },
      unarchiveWorkspaceGuarded: (expected) =>
        unarchiveWorkspaceGuarded(this.workspaceRegistry, expected),
      workspaceLock: this.workspaceLock,
    });
    this.checkoutSession = new CheckoutSession({
      host: {
        emit: (msg) => this.emit(msg),
        emitWorkspaceUpdateForCwd: (cwd) => this.emitWorkspaceUpdateForCwd(cwd),
        handleWorkspaceGitBranchSnapshot: (cwd, branchName) =>
          this.workspaceGitObserver.handleBranchSnapshot(cwd, branchName),
        renameCurrentBranch: (cwd, branch) => this.renameCurrentBranch(cwd, branch),
      },
      gitMutation: this.gitMutation,
      workspaceGitService: this.workspaceGitService,
      github: this.github,
      checkoutDiffManager,
      gitMetadataGenerator: createGitMetadataGenerator({
        workspaceGitService: this.workspaceGitService,
        generation: createAgentStructuredTextGeneration({
          agentManager: this.agentManager,
          providerSnapshotManager,
          readDaemonConfig: () => this.readStructuredGenerationDaemonConfig(),
          getFocusedSelection: (cwd) => this.getFocusedAgentSelectionForCwd(cwd),
          logger: this.sessionLogger,
        }),
        logger: this.sessionLogger,
      }),
      paseoHome: this.paseoHome,
      worktreesRoot: this.worktreesRoot,
      logger: this.sessionLogger,
    });
    this.workspaceGitObserver = createWorkspaceGitObserverService({
      workspaceGitService: this.workspaceGitService,
      emitWorkspaceUpdateForCwd: (cwd) => this.emitWorkspaceUpdateForCwd(cwd),
      emitStatusUpdate: (cwd, snapshot) => this.checkoutSession.emitStatusUpdate(cwd, snapshot),
      onBranchChanged,
      logger: this.sessionLogger,
    });
    this.scheduleSession = new ScheduleSession({
      host: { emit: (msg) => this.emit(msg) },
      scheduleService,
      logger: this.sessionLogger,
    });
    this.scheduleTargetOf = async (scheduleId) => {
      try {
        const { target } = await scheduleService.inspect(scheduleId);
        return target.type === "agent" ? target.agentId : null;
      } catch (error) {
        // No such schedule: its own handler reports that. Any other failure refuses.
        if (error instanceof ScheduleNotFoundError) return null;
        throw error;
      }
    };
    this.assertProviderCanBeRemoved = (providerId) => {
      if (providerSnapshotManager.isProviderRefreshing(providerId)) {
        throw new ProviderRemovalError(
          "Wait for this provider's refresh to finish before deleting the connection.",
        );
      }
      if (this.agentManager.isProviderInUse(providerId)) {
        throw new ProviderRemovalError(
          "Wait for task creation to finish and archive this provider's open tasks before deleting the connection.",
        );
      }
      const login = providerLoginService?.read(providerId);
      if (
        login &&
        (login.status === "starting" || login.status === "waiting" || login.status === "verifying")
      ) {
        throw new ProviderRemovalError(
          "Cancel the active sign-in before deleting this connection.",
        );
      }
    };
    this.providerCatalogSession = new ProviderCatalogSession({
      host: {
        loginRequester: () => ({
          connection: this,
          ownerApp: this.canMutateExecutionNodes(this.delivery.currentSource),
          ownerAppOnHost: this.canRunHostDeviceLogin(this.delivery.currentSource),
        }),
        emit: (msg) => this.emit(msg),
        isProviderVisibleToClient: (provider) => this.isProviderVisibleToClient(provider),
        supportsCustomModeIcons: () => this.supports(CLIENT_CAPS.customModeIcons),
        supportsCompactProviderSnapshots: () => this.supports(CLIENT_CAPS.compactProviderSnapshots),
        publishSnapshot: (project) => {
          const delivered = new Set<object>();
          for (const subscription of this.eventSubscriptions.values()) {
            if (!subscription.events.has("providers_snapshot_update")) continue;
            const message = this.delivery.forSource(subscription.owner.source, project);
            if (message) subscription.owner.emit(message);
            delivered.add(subscription.owner.source);
          }
          // COMPAT(ownedSubscriptions): added in v0.8.0, remove implicit provider delivery after 2027-03-09.
          for (const source of this.clientSources.keys()) {
            if (
              delivered.has(source) ||
              this.delivery.isModern(source) ||
              !this.wantsEvent("providers_snapshot_update", source)
            )
              continue;
            const message = this.delivery.forSource(source, project);
            if (message) this.onMessageToSource?.(source, message);
          }
        },
        supportsProviderSnapshotReferences: () =>
          this.supports(CLIENT_CAPS.providerSnapshotReferences),
        listProviderAvailability: () => this.agentManager.listProviderAvailability(),
        listDraftFeatures: (config) => this.agentManager.listDraftFeatures(config),
        listRunningWorkerCounts: () => this.agentManager.listRunningWorkerCounts(),
        previewAutomaticPrimary: (usage) =>
          previewAutomaticPrimary({
            providers: providerSnapshotManager,
            usage,
            settings: daemonConfigStore.get(),
          }),
      },
      providerSnapshotManager,
      providerUsageService,
      providerQuotaObservationService,
      providerResetService,
      providerLoginService,
      logger: this.sessionLogger,
    });
    this.usageSession = new UsageSession({
      isEnabled: () => daemonConfigStore.get().usage?.enabled !== false,
      emit: (msg) => this.emit(msg),
      runtime: pluginRuntime,
      logger: this.sessionLogger,
      readAccountOrderStatus,
    });
    this.speechModelsSession = new SpeechModelsSession({
      emit: (msg) => this.emit(msg),
      runtime: speechModels,
    });
    this.graphRunSession = new GraphRunSession({
      runs: options.graphRuns,
      reply: (message) => this.delivery.reply(message),
      isOwnerApp: () => this.canUseGraphRuns(this.delivery.currentSource),
      logger: this.sessionLogger,
    });
    this.savedGraphSession = new SavedGraphSession({
      runs: options.savedGraphs,
      reply: (message) => this.delivery.reply(message),
      isOwnerApp: () => this.canUseGraphRuns(this.delivery.currentSource),
      logger: this.sessionLogger,
    });
    this.graphPracticeSession = new GraphPracticeSession({
      practice: options.graphPractice,
      reply: (message) => this.delivery.reply(message),
      isOwnerApp: () => this.canUseGraphRuns(this.delivery.currentSource),
      logger: this.sessionLogger,
    });
    this.worktreeStorageSession = new WorktreeStorageSession({
      storage: options.worktreeStorage,
      reply: (message) => this.delivery.reply(message),
      isOwnerApp: () => this.canUseWorktreeStorage(this.delivery.currentSource),
      logger: this.sessionLogger,
    });
    this.agentConfigSession = new AgentConfigSession({
      host: {
        emit: (msg) => this.emit(msg),
      },
      isOwner: () => this.isOwnerAccountOrderSend(),
      operations: {
        ensureLoaded: async (agentId) => {
          await ensureUnarchivedAgentLoaded(agentId, {
            agentManager,
            agentStorage,
            logger: this.sessionLogger,
          });
        },
        setMode: async (agentId, modeId, edit) =>
          (await setAgentModeCommand({ agentManager }, { agentId, modeId }, edit)).notice,
        setModel: (agentId, modelId, edit) => agentManager.setAgentModel(agentId, modelId, edit),
        setFeature: (agentId, featureId, value, edit) =>
          agentManager.setAgentFeature(agentId, featureId, value, edit),
        setThinking: (agentId, thinkingOptionId, edit) =>
          agentManager.setAgentThinkingOption(agentId, thinkingOptionId, edit),
      },
      logger: this.sessionLogger,
    });
    this.projectConfigSession = new ProjectConfigSession({
      host: {
        emit: (msg) => this.emit(msg),
      },
      projectRegistry: this.projectRegistry,
      logger: this.sessionLogger,
    });
    this.daemonSession = new DaemonSession({
      host: {
        emit: (msg) => this.emit(msg),
        emitLifecycleIntent: (intent) => this.emitLifecycleIntent(intent),
      },
      clientId: this.clientId,
      paseoHome: this.paseoHome,
      serverId,
      daemonVersion,
      daemonRuntimeConfig,
      getWebSocketRuntimeMetrics,
      getObservationMetrics: () => ({
        Registrations: this.delivery.registrationCount,
        "Source registrations": this.delivery.sourceRegistrationCount(),
        "Producer listeners": [
          this.unsubscribeAgentEvents,
          this.unsubscribeProjectMutations,
          this.unsubscribeWorkspaceMutations,
          this.unsubscribePluginChanges,
          this.unsubscribeTerminalWorkspaceContributionEvents,
          this.providerCatalogSession.isObserving,
          this.hubExecutionController?.isObserving,
        ].filter(Boolean).length,
        "Git observations": this.workspaceGitObserver.getMetrics().subscriptionCount,
        "Terminal directories": this.terminalController.getMetrics().directorySubscriptionCount,
        "Terminal output": this.terminalController.getMetrics().streamSubscriptionCount,
      }),
      listProviderAvailability: () => this.agentManager.listProviderAvailability(),
      getTerminalsUnavailable: () => terminalManager?.getUnavailableError?.()?.message ?? null,
      listAgents: () => this.agentManager.listAgents(),
      listProjects: () => this.projectRegistry.list(),
      listWorkspaces: () => this.workspaceRegistry.list(),
      logger: this.sessionLogger,
      hubRelationships: options.hubRelationships,
      reloadConfig: () => daemonConfigStore.reload(),
      originAdmission: daemonConfigStore,
    });
    this.hubExecutionController = options.hubExecutionAgents
      ? new HubExecutionController({
          agents: options.hubExecutionAgents,
          validateAgentConfiguration: (input) =>
            providerSnapshotManager.validateAgentConfiguration(input),
          send: (message) => this.emit(message),
        })
      : null;
    this.daemonConfigStore = daemonConfigStore;
    this.terminalManager = terminalManager;
    this.terminalController = new TerminalSessionController({
      terminalManager,
      emit: (msg) => this.emit(msg),
      hasBinaryChannel: () => this.onBinaryMessage !== null,
      supportsChunkedReplay: (source) =>
        this.supportsForSource(CLIENT_CAPS.terminalChunkedReplay, source),
      isPathWithinRoot: (rootPath, candidatePath) => this.isPathWithinRoot(rootPath, candidatePath),
      sessionLogger: this.sessionLogger,
      listTerminalWorkspaceRefs: () => this.listActiveWorkspaceRefs(),
      getClientBufferedAmount: (source) => this.getTransportBufferedAmount(source),
    });
    this.agentDirectory = new AgentDirectory({
      manager: this.agentManager,
      storage: this.agentStorage,
      workspaces: this.workspaceRegistry,
      projectLive: (agent) => this.buildAgentPayload(agent),
      providers: providerSnapshotManager,
      projectStored: (record, enabled) => this.buildStoredAgentPayload(record, enabled),
      isProviderVisible: (provider) => this.isProviderVisibleToClient(provider),
    });
    this.novaBridgeListing = new NovaBridgeListing(this.clientId);
    this.agentUpdates = createAgentUpdatesService({
      includesWorkspace: (agent, includeBackground) =>
        this.agentDirectory.includes(agent, includeBackground),
      emit: (message) => this.emit(message),
      enrichAgentPayload: (payload) => this.enrichAgentPayload(payload),
      buildStoredAgentPayload: (record, validProviders) =>
        this.buildStoredAgentPayload(record, validProviders),
      refreshPayloadCounts: (payload) => this.attachDerivedFacts(payload),
      isProviderVisibleToClient: (provider) => this.isProviderVisibleToClient(provider),
      buildProjectPlacementForWorkspaceId: (workspaceId) =>
        this.buildProjectPlacementForWorkspaceId(workspaceId),
      emitWorkspaceUpdateForWorkspaceId: (workspaceId) =>
        this.emitWorkspaceUpdateForWorkspaceId(workspaceId),
      sequenceAgentUpdate: (payload, agent, project, agentId, includeSequence, includeBackground) =>
        this.directorySync.sequenceAgentUpdate(
          payload,
          agent && project ? { agent, project } : null,
          agentId,
          includeSequence,
          includeBackground,
        ),
      logger: this.sessionLogger,
    });
    this.createAgentLifecycleDispatch = new CreateAgentLifecycleDispatch({
      paseoHome: this.paseoHome,
      worktreesRoot: this.worktreesRoot,
      agentManager: this.agentManager,
      agentStorage: this.agentStorage,
      github: this.github,
      workspaceGitService: this.workspaceGitService,
      createPaseoWorktreeWorkflow: (input, workflowOptions) =>
        this.createPaseoWorktreeWorkflow(input, workflowOptions),
      archiveAgentForClose: (agentId) => this.archiveAgentForClose(agentId),
      findWorkspaceIdForCwd: (cwd) => this.findWorkspaceIdForCwd(cwd),
      listActiveWorkspaces: () => this.listActiveWorkspaceRefs(),
      listRetainedFactoryWorkspaces: () => this.listRetainedFactoryWorkspaceRefs(),
      archiveWorkspaceRecord: (workspaceId) => this.archiveWorkspaceRecord(workspaceId),
      emit: (message) => this.emit(message),
      emitAgentRemove: (agentId) => this.agentUpdates.removeAgent(agentId),
      emitWorkspaceUpdatesForWorkspaceIds: (workspaceIds) =>
        this.emitWorkspaceUpdatesForWorkspaceIds(workspaceIds),
      markWorkspaceArchiving: (workspaceIds, archivingAt) =>
        this.markWorkspaceArchiving(workspaceIds, archivingAt),
      clearWorkspaceArchiving: (workspaceIds) => this.clearWorkspaceArchiving(workspaceIds),
      killTerminalsForWorkspace: (workspaceId) =>
        this.terminalController.killTerminalsForWorkspace(workspaceId),
      workspaceLock: this.workspaceLock,
      logger: this.sessionLogger,
    });
    this.providerSnapshotManager = providerSnapshotManager;
    this.providerUsageService = providerUsageService;
    this.serviceProxy = serviceProxy ?? null;
    this.scriptRuntimeStore = scriptRuntimeStore ?? null;
    this.workspaceSetupObservation = workspaceSetupObservation ?? new WorkspaceSetupObservation();
    this.unsubscribeSetupObservation = this.workspaceSetupObservation.subscribe(
      (workspaceId, snapshot, statusChanged) => {
        if (statusChanged)
          void this.emitWorkspaceUpdateForWorkspaceId(workspaceId).catch((error) =>
            this.sessionLogger.warn({ err: error, workspaceId }, "Failed to publish setup status"),
          );
        this.emitSubscribedEvent({
          type: "workspace_setup_progress",
          payload: { workspaceId, ...snapshot },
        });
      },
    );
    this.workspaceSetupRuntime = resolveWorkspaceSetupRuntime(workspaceSetupRuntime);
    this.getDaemonTcpPort = getDaemonTcpPort ?? null;
    this.getDaemonTcpHost = getDaemonTcpHost ?? null;
    this.serviceProxyPublicBaseUrl = serviceProxyPublicBaseUrl ?? null;
    this.resolveScriptHealth = resolveScriptHealth ?? null;
    this.workspaceScripts = createWorkspaceScriptsService({
      serviceProxy: this.serviceProxy,
      scriptRuntimeStore: this.scriptRuntimeStore,
      terminalManager: this.terminalManager,
      workspaceRegistry: this.workspaceRegistry,
      projectRegistry: this.projectRegistry,
      workspaceRuntimeStore: this.workspaceRuntimeStore,
      getDaemonTcpPort: this.getDaemonTcpPort,
      getDaemonTcpHost: this.getDaemonTcpHost,
      serviceProxyPublicBaseUrl: this.serviceProxyPublicBaseUrl,
      resolveScriptHealth: this.resolveScriptHealth,
      logger: this.sessionLogger,
      emit: (message) => this.emit(message),
      publishStatusUpdate: (message) => {
        if (publishScriptStatusUpdate) publishScriptStatusUpdate(message);
        else this.emit(message);
      },
      spawnWorkspaceScript,
      assertAutomationAllowed: (workspaceId) =>
        assertWorkspaceAutomationAllowedForWorkspace(this.workspaceRegistry, workspaceId),
      getGlobalServicePorts: () => this.daemonConfigStore.readServicePorts(),
    });
    this.workspaceDirectory = new WorkspaceDirectory({
      logger: this.sessionLogger,
      projectRegistry: this.projectRegistry,
      workspaceRegistry: this.workspaceRegistry,
      listAgentPayloads: (listOptions) =>
        this.listAgentPayloads({
          includeUnavailablePersisted: true,
          includeBackground: true,
          ...(listOptions?.workspaces ? { workspaces: listOptions.workspaces } : {}),
        }),
      workspaceLastUserMessageTimes: () => this.agentDirectory.workspaceLastUserMessageTimes(),
      listProviderSubagentActivity: async () => this.agentManager.listProviderSubagentActivity(),
      listTerminalActivityContributions: () => this.listTerminalActivityContributions(),
      isProviderVisibleToClient: (provider) => this.isProviderVisibleToClient(provider),
      buildWorkspaceDescriptor: (input) => this.buildWorkspaceDescriptor(input),
    });

    this.voiceSessions = new VoiceSessions(
      {
        host: {
          emit: (msg) => this.emit(msg),
          loadAgent: (agentId) =>
            ensureAgentLoaded(agentId, {
              agentManager: this.agentManager,
              agentStorage: this.agentStorage,
              logger: this.sessionLogger,
            }),
          reloadAgentSession: (agentId, overrides) =>
            this.agentManager.reloadAgentSession(agentId, overrides),
          sendSpokenInput: async (agentId, text) => {
            await this.handleSendAgentMessage(
              agentId,
              text,
              undefined,
              undefined,
              undefined,
              undefined,
              { spokenInput: true },
            );
          },
          interruptAgentIfRunning: (agentId) => this.interruptAgentIfRunning(agentId),
          hasActiveAgentRun: (agentId) => this.hasActiveAgentRun(agentId),
        },
        logger: this.sessionLogger,
        sessionId: this.sessionId,
        sttLanguage,
        tts,
        stt,
        voice,
        voiceBridge,
        dictation,
      },
      this.delivery,
      () => this.refreshObservationProducers(),
    );

    this.sessionLogger.trace({}, "agent.session.lifecycle.created");
  }

  updateAppVersion(appVersion: string | null): void {
    if (appVersion && appVersion !== this.appVersion) {
      this.appVersion = appVersion;
    }
  }

  updateClientCapabilities(
    capabilities: Record<string, unknown> | null,
    source?: object,
    appVersion = this.appVersion,
  ): void {
    this.clientCapabilities = parseClientCapabilities(capabilities);
    if (source) {
      this.delivery.attach(source, capabilities?.[CLIENT_CAPS.ownedSubscriptions] === true);
      this.clientSources.set(source, {
        capabilities: this.clientCapabilities,
        appVersion,
        activity: this.clientSources.get(source)?.activity ?? null,
        pushToken: this.clientSources.get(source)?.pushToken ?? null,
      });
      this.refreshObservationProducers();
      // COMPAT(ownedSubscriptions): added in v0.8.0, remove capability-driven legacy host registration after 2027-03-09.
      if (
        !this.delivery.isModern(source) &&
        this.authorization.allowsPermission("workspace.write")
      ) {
        const host = BrowserAutomationHostCapabilitySchema.safeParse(capabilities?.browser_host);
        if (host.success && this.browserToolsBroker) {
          const request = {
            type: "browser.host.register.request" as const,
            requestId: uuidv4(),
            hostKind: host.data.hostKind,
            supportedCommands: host.data.supportedCommands,
          };
          void this.delivery
            .request(source, request, () => this.registerBrowserHost(request, false))
            .catch((error) =>
              this.sessionLogger.warn({ err: error }, "Failed to register legacy browser host"),
            );
        }
      }
    }
  }

  clearAgentTimelineSubscription(source: object): void {
    void this.delivery
      .detach(source)
      .catch((err) => this.sessionLogger.error({ err }, "Failed to release source subscriptions"));
    this.clientSources.delete(source);
    this.refreshObservationProducers();
  }

  private subscribeAgentTimelines(agentIds: string[]): OwnedSubscription {
    const owner = this.delivery.begin("timelines", undefined, (id) => {
      this.timelineSubscriptions.delete(id);
      this.refreshObservationProducers();
    });
    this.timelineSubscriptions.set(owner.id, { owner, agentIds: new Set(agentIds) });
    this.refreshObservationProducers();
    return owner;
  }

  // COMPAT(timelineItemCapabilities): plugin items added in v0.8.0, notifications in v0.7.2.
  // Remove after 2027-03-07 once the supported client floor is >= v0.8.0.
  private supportsTimelineItem(item: { type: string }, source?: object): boolean {
    let capability: ClientCapability;
    if (item.type === "notification") capability = CLIENT_CAPS.timelineNotifications;
    else if (item.type === "plugin") capability = CLIENT_CAPS.pluginTimelineItems;
    else if (item.type === "profile_switch") capability = CLIENT_CAPS.profileSwitchTimeline;
    else return true;
    return source ? this.supportsForSource(capability, source) : this.supports(capability);
  }

  private forwardAgentStream(
    event: Extract<AgentManagerEvent, { type: "agent_stream" }>,
    serializedEvent: Extract<SessionOutboundMessage, { type: "agent_stream" }>["payload"]["event"],
  ): void {
    const attention = serializedEvent.type === "attention_required";
    if (attention) {
      this.emit({
        type: "agent_attention_required",
        payload: {
          agentId: event.agentId,
          reason: serializedEvent.reason,
          timestamp: serializedEvent.timestamp,
          shouldNotify: serializedEvent.shouldNotify,
          ...(serializedEvent.notification ? { notification: serializedEvent.notification } : {}),
        },
      });
    }
    const message: SessionOutboundMessage = {
      type: "agent_stream",
      payload: this.buildAgentStreamPayload(event, serializedEvent),
    };
    for (const subscription of this.timelineSubscriptions.values()) {
      const source = subscription.owner.source;
      if (!subscription.agentIds.has(event.agentId)) continue;
      if (
        attention &&
        (this.delivery.isModern(source) ||
          this.supportsForSource(CLIENT_CAPS.selectiveAgentTimeline, source))
      )
        continue;
      if (
        serializedEvent.type === "timeline" &&
        !this.supportsTimelineItem(serializedEvent.item, source)
      )
        continue;
      subscription.owner.emit(message);
    }
    // COMPAT(ownedSubscriptions): added in v0.8.0, remove implicit timeline delivery after 2027-03-09.
    for (const [source, { capabilities }] of this.clientSources) {
      if (this.delivery.isModern(source) || capabilities.has(CLIENT_CAPS.selectiveAgentTimeline))
        continue;
      if (
        serializedEvent.type === "timeline" &&
        !this.supportsTimelineItem(serializedEvent.item, source)
      )
        continue;
      const alreadyDelivered = [...this.timelineSubscriptions.values()].some(
        (subscription) =>
          subscription.owner.source === source && subscription.agentIds.has(event.agentId),
      );
      if (!alreadyDelivered) this.onMessageToSource?.(source, message);
    }
    if (
      this.clientSources.size === 0 &&
      !this.supports(CLIENT_CAPS.selectiveAgentTimeline) &&
      this.timelineSubscriptions.size === 0
    )
      this.emit(message);
  }

  supports(capability: ClientCapability): boolean {
    const source = this.delivery.currentSource;
    return source
      ? this.supportsForSource(capability, source)
      : this.clientCapabilities.has(capability);
  }

  supportsForSource(capability: ClientCapability, source: object): boolean {
    return (
      this.clientSources.get(source)?.capabilities.has(capability) ??
      this.clientCapabilities.has(capability)
    );
  }

  /**
   * Re-sends stored threads whose provider was turned on or off, so each one's
   * providerUnavailable and persistence match the batch's turned-on providers. One thread's
   * failure does not stop the rest; resolves to the providers whose threads failed to send.
   */
  async emitStoredAgentAvailability(
    batch: StoredAgentAvailabilityBatch,
  ): Promise<ReadonlySet<AgentProvider>> {
    const failed = new Set<AgentProvider>();
    if (!this.agentUpdates.hasSubscription()) return failed;
    for (const listed of batch.records) {
      if (batch.signal.aborted) break;
      const delivered = await this.agentUpdates.emitStoredAvailability({
        agentId: listed.id,
        validProviders: batch.enabledProviders,
        signal: batch.signal,
        current: () => this.currentStoredThreadForAvailability(listed),
        currentWorkspace: (workspaceId) => this.currentActiveWorkspace(workspaceId),
      });
      if (!delivered) failed.add(listed.provider);
    }
    return failed;
  }

  /**
   * The workspace as loaded now, while it is active. A registry that cannot answer without
   * yielding gives null, so no thread is sent as active on a workspace that may be archived.
   */
  private currentActiveWorkspace(workspaceId: string): PersistedWorkspaceRecord | null {
    const workspace = this.workspaceRegistry.getLoadedRecord?.(workspaceId) ?? null;
    return workspace && !workspace.archivedAt ? workspace : null;
  }

  /** The stored thread as it is now, while it is still a closed, active thread on its provider. */
  private currentStoredThreadForAvailability(listed: StoredAgentRecord): StoredAgentRecord | null {
    if (this.agentManager.getAgent(listed.id)) return null;
    const record = this.agentStorage.getLoadedRecord(listed.id);
    if (!record || record.internal || record.archivedAt || record.provider !== listed.provider)
      return null;
    return record;
  }

  emitProjectUpdate(update: ProjectUpdate): Promise<void> {
    if (!this.wantsEvent("project.update")) return Promise.resolve();
    const queued = this.projectUpdateQueue
      .catch(() => undefined)
      .then(() => this.publishProjectUpdate(update));
    this.projectUpdateQueue = queued;
    return queued;
  }

  private async publishProjectUpdate(update: ProjectUpdate): Promise<void> {
    if (!this.wantsEvent("project.update")) return;
    const projectedPayload =
      update.kind === "upsert"
        ? { kind: "upsert" as const, project: await this.buildProjectDescriptor(update.project) }
        : update;
    if (!this.wantsEvent("project.update")) return;
    const message: SessionOutboundMessage = {
      type: "project.update",
      payload: this.directorySync.sequenceProjectUpdate(projectedPayload, true),
    };
    this.emit(message);
  }

  async syncWorkspaceGitObserverForWorkspace(workspace: PersistedWorkspaceRecord): Promise<void> {
    if (this.workspaceUpdatesSubscriptions.size === 0 && !this.wantsEvent("checkout_status_update"))
      return;
    const descriptor = await this.describeWorkspaceRecord(workspace);
    const demanded = [...this.workspaceUpdatesSubscriptions.values()].some((subscription) =>
      this.matchesWorkspaceFilter({ workspace: descriptor, filter: subscription.filter }),
    );
    if (demanded || this.wantsEvent("checkout_status_update"))
      this.workspaceGitObserver.syncObservers([descriptor]);
  }

  async emitWorkspaceUpdateForWorkspaceId(workspaceId: string): Promise<void> {
    await this.emitWorkspaceUpdatesForWorkspaceIds([workspaceId]);
  }

  private async emitCreatedWorkspaceUpdate(
    workspace: WorkspaceDescriptorPayload,
    optimisticStatus?: WorkspaceDescriptorPayload["status"],
  ): Promise<void> {
    if (this.workspaceUpdatesSubscriptions.size > 0) {
      await this.emitWorkspaceUpdatesForWorkspaceIds(
        [workspace.id],
        optimisticStatus ? { optimisticStatus } : undefined,
      );
      return;
    }
    // COMPAT(workspaceCreateCausalUpdate): added in v0.1.106, remove after 2027-01-12.
    // Older clients create before subscribing and require the causal update beside the response.
    if (workspace.background) return;
    this.emit({
      type: "workspace_update",
      payload: {
        kind: "upsert",
        workspace: optimisticStatus ? { ...workspace, status: optimisticStatus } : workspace,
      },
    });
  }

  markWorkspaceArchivingForExternalMutation(
    workspaceIds: Iterable<string>,
    archivingAt: string,
  ): void {
    this.markWorkspaceArchiving(workspaceIds, archivingAt);
  }

  clearWorkspaceArchivingForExternalMutation(workspaceIds: Iterable<string>): void {
    this.clearWorkspaceArchiving(workspaceIds);
  }

  async emitWorkspaceUpdatesForExternalWorkspaceIds(workspaceIds: Iterable<string>): Promise<void> {
    await this.emitWorkspaceUpdatesForWorkspaceIds(workspaceIds);
  }

  async syncWorkspaceGitObserversForExternalWorkspaceIds(
    workspaceIds: Iterable<string>,
  ): Promise<void> {
    if (!this.delivery.hasDemand("workspaces") && !this.wantsEvent("checkout_status_update"))
      return;
    await Promise.all(
      Array.from(new Set(workspaceIds)).map(async (workspaceId) => {
        const workspace = await this.workspaceRegistry.get(workspaceId);
        if (workspace && !workspace.archivedAt) {
          await this.syncWorkspaceGitObserverForWorkspace(workspace);
        }
      }),
    );
  }

  async warmWorkspaceGitDataForWorkspace(workspace: PersistedWorkspaceRecord): Promise<void> {
    await this.syncWorkspaceGitObserverForWorkspace(workspace);
    await this.emitWorkspaceUpdateForWorkspaceId(workspace.workspaceId);
  }

  async refreshRecoveredWorkspaceForExternalMutation(
    workspace: PersistedWorkspaceRecord,
  ): Promise<void> {
    try {
      await this.syncWorkspaceGitObserverForWorkspace(workspace);
      await this.emitWorkspaceUpdateForWorkspaceId(workspace.workspaceId);
    } catch (error) {
      this.sessionLogger.warn(
        { err: error, workspaceId: workspace.workspaceId },
        "Failed to warm git observer after workspace recovery",
      );
      try {
        await this.emitWorkspaceUpdateForWorkspaceId(workspace.workspaceId);
      } catch (emitError) {
        this.sessionLogger.warn(
          { err: emitError, workspaceId: workspace.workspaceId },
          "Failed to emit workspace update after recovery",
        );
      }
    }
  }

  /**
   * Get the client's current activity state
   */
  private currentClientMetadata() {
    const source = this.delivery.currentSource;
    if (!source) throw new Error("Client control has no source");
    let metadata = this.clientSources.get(source);
    if (!metadata) {
      // COMPAT(ownedSubscriptions): added in v0.8.0, remove socketless legacy session adapter after 2027-03-09.
      metadata = {
        capabilities: this.clientCapabilities,
        appVersion: this.appVersion,
        activity: null,
        pushToken: null,
      };
      this.clientSources.set(source, metadata);
    }
    return metadata;
  }

  /** Sidebar subscriptions do not imply that their workspaces are open or focused. */
  public isWorkspaceGitActive(cwd: string): boolean {
    return [...this.clientSources.values()].some(({ activity }) => {
      if (!activity?.appVisible || !activity.focusedAgentId) return false;
      const agent = this.agentManager.getAgent(activity.focusedAgentId);
      return Boolean(agent && resolve(agent.cwd) === resolve(cwd));
    });
  }

  public getClientActivity(source = this.delivery.currentSource): ClientActivity | null {
    return source ? (this.clientSources.get(source)?.activity ?? null) : null;
  }

  private getFocusedAgentSelectionForCwd(cwd: string):
    | {
        provider?: string | null;
        model?: string | null;
        thinkingOptionId?: string | null;
      }
    | undefined {
    const focusedAgentId = this.getClientActivity()?.focusedAgentId;
    if (!focusedAgentId) {
      return undefined;
    }

    const agent = this.agentManager.getAgent(focusedAgentId);
    if (!agent || agent.cwd !== cwd) {
      return undefined;
    }

    return {
      provider: agent.provider,
      model: agent.runtimeInfo?.model ?? agent.config.model ?? null,
      thinkingOptionId:
        agent.runtimeInfo?.thinkingOptionId ?? agent.config.thinkingOptionId ?? null,
    };
  }

  private readStructuredGenerationDaemonConfig(): StructuredGenerationDaemonConfig {
    return {
      metadataGeneration: this.daemonConfigStore.get().metadataGeneration,
    };
  }

  public getRuntimeMetrics(): SessionRuntimeMetrics {
    const terminalMetrics = this.terminalController.getMetrics();
    const workspaceGitMetrics = this.workspaceGitObserver.getMetrics();
    return {
      terminalDirectorySubscriptionCount: terminalMetrics.directorySubscriptionCount,
      terminalSubscriptionCount: terminalMetrics.streamSubscriptionCount,
      workspaceGitWatchedDirectoryCount: workspaceGitMetrics.watchedDirectoryCount,
      workspaceGitWorkspaceRecordCount: workspaceGitMetrics.workspaceRecordCount,
      workspaceGitSubscriptionCount: workspaceGitMetrics.subscriptionCount,
      inflightRequests: this.inflightRequests,
      peakInflightRequests: this.peakInflightRequests,
    };
  }

  public emitServerMessage(message: SessionOutboundMessage): void {
    this.emit(message);
  }

  /**
   * Send initial state to client after connection
   */
  public async sendInitialState(): Promise<void> {
    // No unsolicited agent list hydration. Callers must use fetch_agents_request.
  }

  /**
   * Interrupt the agent's active run so the next prompt starts a fresh turn.
   * Returns once the manager confirms the stream has been cancelled.
   */
  private async interruptAgentIfRunning(agentId: string): Promise<void> {
    const snapshot = this.agentManager.getAgent(agentId);
    if (!snapshot) {
      this.sessionLogger.trace({ agentId }, "agent.session.interrupt.not_found");
      throw new Error(`Agent ${agentId} not found`);
    }

    const hasInFlightRun = this.agentManager.hasInFlightRun(agentId);
    if (!hasInFlightRun) {
      this.sessionLogger.trace(
        {
          agentId,
          provider: snapshot.provider,
          lifecycle: snapshot.lifecycle,
          hasInFlightRun,
        },
        "agent.session.interrupt.skip_not_running",
      );
      return;
    }

    this.sessionLogger.debug(
      { agentId, lifecycle: snapshot.lifecycle, hasInFlightRun },
      "interruptAgentIfRunning: interrupting",
    );

    const t0 = Date.now();
    const cancellation = await this.agentManager.cancelAgentRun(agentId);
    this.sessionLogger.debug(
      { agentId, cancellation: cancellation.status, durationMs: Date.now() - t0 },
      "interruptAgentIfRunning: cancelAgentRun completed",
    );
    if (cancellation.status === "refused") {
      this.sessionLogger.warn(
        { agentId },
        "interruptAgentIfRunning: reported running but no active run was cancelled",
      );
      throw new AgentRunCancellationError(agentId, "stop");
    }
  }

  private hasActiveAgentRun(agentId: string | null): boolean {
    if (!agentId) {
      return false;
    }
    return this.agentManager.hasInFlightRun(agentId);
  }

  private handleAgentRunError(agentId: string, error: unknown, context: string): void {
    const message = errorToFriendlyMessage(error);
    this.sessionLogger.error({ err: error, agentId, context }, `${context} for agent ${agentId}`);
    this.emit({
      type: "activity_log",
      payload: {
        id: uuidv4(),
        timestamp: new Date(),
        type: "error",
        content: `${context}: ${message}`,
      },
    });
  }

  /**
   * Subscribe to AgentManager events and forward them to the client
   */
  private refreshObservationProducers(): void {
    const legacy = this.delivery.hasLegacySources();
    // The owner's project, workspace, terminal and git observers never start for a
    // sharing session, whatever it subscribed to: its workspace feed has a family of
    // its own and carries visibility changes only.
    const workspaces =
      !this.sharingRestricted &&
      (legacy ||
        this.delivery.hasDemand("workspaces") ||
        this.wantsEvent("checkout_status_update"));
    const agents =
      workspaces ||
      this.delivery.hasDemand("agents") ||
      this.delivery.hasDemand("timelines") ||
      this.voiceSessions.hasDemand ||
      this.wantsEvent("agent_attention_required") ||
      this.wantsEvent("agent_permission_request") ||
      this.wantsEvent("agent_permission_resolved") ||
      this.wantsEvent("agent.provider_subagents.update");
    if (agents && !this.unsubscribeAgentEvents) this.subscribeToAgentEvents();
    if (!agents) {
      this.unsubscribeAgentEvents?.();
      this.unsubscribeAgentEvents = null;
    }
    this.refreshWorkspaceProducers(workspaces);
    this.refreshCatalogProducers(legacy);
  }

  private refreshWorkspaceProducers(observing: boolean): void {
    if (observing) {
      this.unsubscribeProjectMutations ??=
        this.projectRegistry.subscribeToMutations?.((mutation) =>
          this.enqueueRegistryMutation(() => this.handleProjectMutation(mutation)),
        ) ?? null;
      this.unsubscribeWorkspaceMutations ??=
        this.workspaceRegistry.subscribeToMutations?.((mutation) =>
          this.enqueueRegistryMutation(() => this.handleWorkspaceMutation(mutation)),
        ) ?? null;
      this.unsubscribeTerminalWorkspaceContributionEvents ??=
        this.terminalManager?.subscribeTerminalWorkspaceContributionChanged((event) => {
          void this.emitWorkspaceUpdateForTerminalContribution(event).catch((error) =>
            this.sessionLogger.warn(
              { err: error, terminalId: event.terminalId },
              "Failed to emit workspace terminal contribution",
            ),
          );
        }) ?? null;
    } else {
      this.unsubscribeProjectMutations?.();
      this.unsubscribeProjectMutations = null;
      this.unsubscribeWorkspaceMutations?.();
      this.unsubscribeWorkspaceMutations = null;
      this.unsubscribeTerminalWorkspaceContributionEvents?.();
      this.unsubscribeTerminalWorkspaceContributionEvents = null;
    }
  }

  private refreshCatalogProducers(legacy: boolean): void {
    this.hubExecutionController?.setObserving(
      legacy ||
        this.wantsEvent("hub.execution.agent.update") ||
        this.wantsEvent("hub.execution.agent.stream"),
    );
    if (this.wantsEvent("providers_snapshot_update")) this.providerCatalogSession.start();
    else this.providerCatalogSession.dispose();
    if (
      legacy ||
      this.wantsEvent("status.plugin_catalog_changed") ||
      this.wantsEvent("status.plugin_settings_changed")
    )
      this.unsubscribePluginChanges ??= this.subscribeToPluginChanges(this.pluginRuntime);
    else {
      this.unsubscribePluginChanges?.();
      this.unsubscribePluginChanges = null;
    }
  }

  private enqueueRegistryMutation(handleMutation: () => Promise<void>): Promise<void> {
    const next = this.registryMutationQueue.then(handleMutation);
    this.registryMutationQueue = next.catch(() => {});
    return next;
  }

  private async handleWorkspaceMutation(mutation: WorkspaceMutation): Promise<void> {
    try {
      if (this.isCleanedUp) {
        return;
      }
      if (
        mutation.kind === "archive" ||
        mutation.kind === "remove" ||
        mutation.workspace?.archivedAt
      ) {
        this.workspaceGitObserver.removeForWorkspaceId(mutation.workspaceId);
      } else {
        await this.syncWorkspaceMutationObserver(mutation);
      }
      if (this.isCleanedUp) {
        return;
      }
      await this.emitWorkspaceUpdatesForWorkspaceIds(
        [mutation.workspaceId],
        mutation.expectsInitialAgent ? { optimisticStatus: "running" } : undefined,
      );
    } catch (error) {
      this.sessionLogger.warn(
        { err: error, workspaceId: mutation.workspaceId, mutationKind: mutation.kind },
        "Failed to apply workspace mutation to session",
      );
    }
  }

  private async syncWorkspaceMutationObserver(mutation: WorkspaceMutation): Promise<void> {
    if (
      !mutation.workspace ||
      (this.workspaceUpdatesSubscriptions.size === 0 && !this.wantsEvent("checkout_status_update"))
    )
      return;
    const descriptorsByWorkspaceId = await this.buildWorkspaceDescriptorMap({
      workspaceIds: [mutation.workspaceId],
      includeGitData: false,
    });
    const descriptor = descriptorsByWorkspaceId.get(mutation.workspaceId);
    if (
      !descriptor ||
      (!this.wantsEvent("checkout_status_update") &&
        ![...this.workspaceUpdatesSubscriptions.values()].some((subscription) =>
          this.matchesWorkspaceFilter({ workspace: descriptor, filter: subscription.filter }),
        ))
    ) {
      this.workspaceGitObserver.removeForWorkspaceId(mutation.workspaceId);
      return;
    }
    const currentWorkspace = await this.workspaceRegistry.get(mutation.workspaceId);
    if (!currentWorkspace || currentWorkspace.archivedAt) {
      this.workspaceGitObserver.removeForWorkspaceId(mutation.workspaceId);
      return;
    }
    await this.syncWorkspaceGitObserverForWorkspace(currentWorkspace);
    if (this.isCleanedUp) {
      this.workspaceGitObserver.removeForWorkspaceId(mutation.workspaceId);
    }
  }

  private async handleProjectMutation(mutation: ProjectMutation): Promise<void> {
    for (const subscription of this.workspaceUpdatesSubscriptions.values()) {
      await this.handleProjectMutationForSubscription(mutation, subscription);
    }
  }

  private async handleProjectMutationForSubscription(
    mutation: ProjectMutation,
    subscription: WorkspaceUpdatesSubscriptionState,
  ): Promise<void> {
    try {
      if (this.isCleanedUp) {
        return;
      }
      const projectWorkspaceIds = (await this.workspaceRegistry.list())
        .filter(
          (workspace) => workspace.projectId === mutation.projectId && !workspace.projectMembership,
        )
        .map((workspace) => workspace.workspaceId);

      if (mutation.kind === "remove") {
        const visibleWorkspaceIds = projectWorkspaceIds.filter((workspaceId) => {
          const lastEmitted = subscription.lastEmittedByWorkspaceId.get(workspaceId);
          return (
            lastEmitted?.kind === "upsert" ||
            (lastEmitted?.kind === "remove" &&
              lastEmitted.emptyProject?.projectId === mutation.projectId)
          );
        });
        let updateIds = visibleWorkspaceIds;
        if (
          updateIds.length === 0 &&
          subscription.visibleEmptyProjectIds?.has(mutation.projectId)
        ) {
          updateIds = [mutation.projectId];
        }
        if (updateIds.length === 0) {
          return;
        }
        for (const workspaceId of projectWorkspaceIds) {
          this.workspaceGitObserver.removeForWorkspaceId(workspaceId);
        }
        await this.enqueueWorkspaceUpdates(new Set(updateIds), subscription, {
          removedProjectId: mutation.projectId,
        });
        return;
      }

      if (mutation.kind === "archive" || mutation.project?.archivedAt) {
        for (const workspaceId of projectWorkspaceIds) {
          this.workspaceGitObserver.removeForWorkspaceId(workspaceId);
        }
      }
      await this.enqueueWorkspaceUpdates(new Set(projectWorkspaceIds), subscription, undefined);
    } catch (error) {
      this.sessionLogger.warn(
        { err: error, projectId: mutation.projectId, mutationKind: mutation.kind },
        "Failed to apply project mutation to session",
      );
    }
  }

  private supportsSubagentTimelineItem(
    item: AgentTimelineFetchResult["rows"][number]["item"],
    source?: object,
  ): boolean {
    // COMPAT(projectedSubagentTimeline): added after v0.8.0, remove gate after 2027-03-14.
    const supportsProjection = source
      ? this.supportsForSource(CLIENT_CAPS.projectedSubagentTimeline, source)
      : this.supports(CLIENT_CAPS.projectedSubagentTimeline);
    return supportsProjection && this.supportsTimelineItem(item, source);
  }

  private forwardProviderSubagentUpdate(
    update: Extract<AgentManagerEvent, { type: "provider_subagent" }>["event"],
  ): void {
    let message: SessionOutboundMessage;
    if (update.type === "upsert") {
      message = {
        type: "agent.provider_subagents.update",
        payload: { kind: "upsert", subagent: update.subagent },
      };
    } else if (update.type === "timeline") {
      message = {
        type: "agent.provider_subagents.update",
        payload: {
          kind: "timeline",
          parentAgentId: update.parentAgentId,
          subagentId: update.subagentId,
          provider: update.provider,
          item: update.row.item,
          timestamp: update.row.timestamp,
          seq: update.row.seq,
          epoch: update.epoch,
        },
      };
    } else {
      message = {
        type: "agent.provider_subagents.update",
        payload: {
          kind: "remove",
          parentAgentId: update.parentAgentId,
          subagentId: update.subagentId,
        },
      };
    }

    const delivered = new Set<object>();
    for (const subscription of this.eventSubscriptions.values()) {
      if (!subscription.events.has("agent.provider_subagents.update")) continue;
      if (
        update.type === "timeline" &&
        !this.supportsSubagentTimelineItem(update.row.item, subscription.owner.source)
      )
        continue;
      subscription.owner.emit(message);
      delivered.add(subscription.owner.source);
    }
    if (this.clientSources.size === 0 || !this.onMessageToSource) {
      if (
        this.supports(CLIENT_CAPS.providerSubagents) &&
        (update.type !== "timeline" || this.supportsSubagentTimelineItem(update.row.item))
      ) {
        this.emit(message);
      }
      return;
    }
    for (const [source, { capabilities }] of this.clientSources) {
      if (
        delivered.has(source) ||
        this.delivery.isModern(source) ||
        !capabilities.has(CLIENT_CAPS.providerSubagents)
      )
        continue;
      if (update.type === "timeline" && !this.supportsSubagentTimelineItem(update.row.item, source))
        continue;
      this.onMessageToSource(source, message);
    }
  }

  private subscribeToAgentEvents(): void {
    if (this.unsubscribeAgentEvents) {
      this.unsubscribeAgentEvents();
    }

    const unsubscribeEvents = this.agentManager.subscribe(
      (event) => {
        if (event.type === "timeline_replacement") {
          this.deliverTimelineReplacement(event.agentId, this.rewindInitiators.get(event.agentId));
          return;
        }

        if (event.type === "agent_removed") {
          this.lastActiveProviderSubagentCount.delete(event.agentId);
          if (event.internal) return;
          void this.agentUpdates
            .removeAgent(event.agentId)
            .then(() => {
              if (event.workspaceId)
                return this.emitWorkspaceUpdateForWorkspaceId(event.workspaceId);
              return undefined;
            })
            .catch((error) => {
              this.sessionLogger.error(
                { err: error, agentId: event.agentId },
                "Failed to emit agent removal",
              );
            });
          return;
        }

        if (event.type === "agent_state") {
          this.sessionLogger.trace(
            {
              agentId: event.agent.id,
              provider: event.agent.provider,
              providerSessionId: event.agent.persistence?.sessionId ?? undefined,
              turnId: event.agent.activeForegroundTurnId ?? undefined,
              lifecycle: event.agent.lifecycle,
            },
            "agent.session.forward_update",
          );
          void this.agentUpdates.forwardLiveAgent(event.agent);
          return;
        }

        if (event.type === "provider_subagent") {
          this.handleProviderSubagentEvent(event.event);
          return;
        }

        if (
          this.voiceSessions.isActiveForAgent(event.agentId) &&
          event.event.type === "permission_requested" &&
          isVoicePermissionAllowed(event.event.request)
        ) {
          const requestId = event.event.request.id;
          // An automatic answer is not the owner's, so a held thread keeps asking him instead.
          void this.agentManager
            .respondToPermission(
              event.agentId,
              requestId,
              { behavior: "allow" },
              { ownerAdmitted: false },
            )
            .catch((error) => {
              this.sessionLogger.warn(
                {
                  err: error,
                  agentId: event.agentId,
                  requestId,
                },
                "Failed to auto-allow speak tool permission in voice mode",
              );
            });
        }

        const serializedEvent = serializeAgentStreamEvent(event.event);
        if (!serializedEvent) {
          return;
        }
        this.sessionLogger.trace(
          {
            agentId: event.agentId,
            provider: event.event.provider,
            turnId: getAgentStreamEventTurnId(event.event),
            seq: event.seq,
            epoch: event.epoch,
            event: event.event,
          },
          "agent.session.forward_stream",
        );

        this.forwardAgentStream(event, serializedEvent);

        // An internal agent streams only to clients subscribed to it by id;
        // session-wide prompts would surface it everywhere.
        const internal = this.agentManager.getAgent(event.agentId)?.internal === true;
        if (event.event.type === "permission_requested" && !internal) {
          this.emit({
            type: "agent_permission_request",
            payload: {
              agentId: event.agentId,
              request: event.event.request,
            },
          });
        } else if (event.event.type === "permission_resolved") {
          // A provider event is not the outcome of whichever request is currently running.
          this.emitSubscribedEvent({
            type: "agent_permission_resolved",
            payload: {
              agentId: event.agentId,
              requestId: event.event.requestId,
              resolution: event.event.resolution,
            },
          });
        }

        // Title updates may be applied asynchronously after agent creation.
      },
      // Internal agents flow through so exact-id subscribers and opted-in
      // listings see them; everything else above filters them out.
      { replayState: false, includeInternal: true },
    );
    const unsubscribeMoves = this.agentManager.onAgentMoved((event) => {
      void this.forwardAgentMove(event);
    });
    const unsubscribeQueueCounts =
      this.messageQueue?.onQueuedCountChanged?.((agentId) => {
        void this.emitBadgeCountAgentUpdate(agentId).catch((error) => {
          this.sessionLogger.error(
            { err: error, agentId },
            "Failed to emit queued message badge count update",
          );
        });
      }) ?? null;
    this.unsubscribeAgentEvents = () => {
      unsubscribeEvents();
      unsubscribeMoves();
      unsubscribeQueueCounts?.();
    };
  }

  private handleProviderSubagentEvent(event: ProviderSubagentManagerEvent): void {
    // The subagents track of an internal parent stays hidden.
    const parentAgentId =
      event.type === "upsert" ? event.subagent.parentAgentId : event.parentAgentId;
    if (this.agentManager.getAgent(parentAgentId)?.internal) return;
    this.emitProviderSubagentWorkspaceUpdate(event);
    this.forwardProviderSubagentUpdate(event);
    if (event.type !== "timeline") {
      this.maybeEmitProviderSubagentBadgeUpdate(parentAgentId);
    }
  }

  private async ensureMessageQueueInitialized(): Promise<void> {
    if (this.messageQueue && typeof this.messageQueue.initialize === "function") {
      await this.messageQueue.initialize();
    }
  }

  private async emitBadgeCountAgentUpdate(agentId: string): Promise<void> {
    if (!this.agentUpdates.hasSubscription()) return;
    const live = this.agentManager.getAgent(agentId);
    if (live) {
      if (live.internal) return;
      await this.agentUpdates.forwardLiveAgent(live);
      return;
    }
    const stored = await this.agentStorage.get(agentId);
    if (!stored || stored.internal) return;
    await this.agentUpdates.emitStoredRecord(stored);
  }

  private maybeEmitProviderSubagentBadgeUpdate(parentAgentId: string): void {
    if (!this.agentUpdates.hasSubscription()) return;
    if (typeof this.agentManager.countActiveProviderSubagents !== "function") return;
    const nextCount = this.agentManager.countActiveProviderSubagents(parentAgentId);
    const previousCount = this.lastActiveProviderSubagentCount.get(parentAgentId);
    if (previousCount === nextCount) return;
    this.lastActiveProviderSubagentCount.set(parentAgentId, nextCount);
    void this.emitBadgeCountAgentUpdate(parentAgentId).catch((error) => {
      this.sessionLogger.error(
        { err: error, parentAgentId },
        "Failed to emit provider subagent badge count update",
      );
    });
  }

  private emitProviderSubagentWorkspaceUpdate(event: ProviderSubagentManagerEvent): void {
    if (event.type === "timeline") {
      return;
    }
    const parentAgentId =
      event.type === "upsert" ? event.subagent.parentAgentId : event.parentAgentId;
    const parent = this.agentManager.getAgent(parentAgentId);
    if (!parent?.workspaceId) {
      return;
    }
    void this.emitWorkspaceUpdateForWorkspaceId(parent.workspaceId).catch((error) => {
      this.sessionLogger.error(
        { err: error, parentAgentId, workspaceId: parent.workspaceId },
        "Failed to emit provider subagent workspace update",
      );
    });
  }

  private buildAgentStreamPayload(
    event: Extract<AgentManagerEvent, { type: "agent_stream" }>,
    serializedEvent: Extract<SessionOutboundMessage, { type: "agent_stream" }>["payload"]["event"],
  ): Extract<SessionOutboundMessage, { type: "agent_stream" }>["payload"] {
    return {
      agentId: event.agentId,
      event: serializedEvent,
      timestamp: event.timestamp ?? new Date().toISOString(),
      ...(typeof event.seq === "number" ? { seq: event.seq } : {}),
      ...(typeof event.epoch === "string" ? { epoch: event.epoch } : {}),
    };
  }

  private computeMismatchedNodeIds(
    attachedNodeIds: readonly string[] | undefined,
    attachedNodeFingerprints: Record<string, string> | undefined,
  ): string[] | undefined {
    if (!this.executionNodes || !attachedNodeIds?.length || !attachedNodeFingerprints) {
      return undefined;
    }
    const getFp = this.executionNodes.getFingerprintSync?.bind(this.executionNodes);
    if (!getFp) return undefined;
    const mismatched: string[] = [];
    for (const id of attachedNodeIds) {
      const pinned = attachedNodeFingerprints[id];
      if (!pinned) continue;
      const liveFp = getFp(id);
      if (liveFp && liveFp !== pinned) {
        mismatched.push(id);
      }
    }
    return mismatched.length > 0 ? mismatched : undefined;
  }

  /** Sends these threads again as they are now, for a fact that is not part of any record. */
  resendThreads(agentIds: readonly string[]): void {
    for (const agentId of agentIds)
      void this.emitBadgeCountAgentUpdate(agentId).catch((error: unknown) => {
        this.sessionLogger.error({ err: error, agentId }, "Failed to send a thread again");
      });
  }

  /** What no record says: badge counts, and whether the live list leaves the thread out. */
  private attachDerivedFacts(payload: AgentSnapshotPayload): void {
    const finishedSince = this.finishedHelpers?.hiddenSince(payload.id);
    if (finishedSince) payload.finishedHelperSince = finishedSince;
    else delete payload.finishedHelperSince;
    if (this.messageQueue && typeof this.messageQueue.queuedCountSync === "function") {
      payload.queuedMessageCount = this.messageQueue.queuedCountSync(payload.id);
    }
    if (payload.questions)
      payload.questions = withAnswerDelivery(payload.questions, {
        status: payload.status,
        archived: Boolean(payload.archivedAt),
        // A thread paused with its team is held by quotaPausedAt alone.
        usageLimited: Boolean(
          payload.quotaPausedAt || (payload.usageLimitHold && !payload.usageLimitHold.releasedAt),
        ),
        queue: this.messageQueue?.queuedAnswersSync?.(payload.id) ?? null,
      });
    if (typeof this.agentManager.countActiveProviderSubagents === "function") {
      const activeCount = this.agentManager.countActiveProviderSubagents(payload.id);
      payload.activeProviderSubagentCount = activeCount;
      this.lastActiveProviderSubagentCount.set(payload.id, activeCount);
    }
  }

  private async enrichAgentPayload(
    payload: AgentSnapshotPayload,
    liveFingerprints?: Record<string, string>,
  ): Promise<AgentSnapshotPayload> {
    if (this.messageQueue && typeof this.messageQueue.initialize === "function") {
      await this.messageQueue.initialize();
    }
    const storedRecord = await this.agentStorage.get(payload.id);
    payload.title = storedRecord?.title ?? null;
    payload.archivedAt = storedRecord?.archivedAt ?? null;
    Object.assign(
      payload,
      storedStopFacts(storedRecord, Boolean(payload.activeTurn) || payload.status === "running"),
    );
    const mismatched = this.computeMismatchedNodeIds(
      payload.attachedNodeIds,
      liveFingerprints ?? storedRecord?.config?.attachedNodeFingerprints,
    );
    if (mismatched) {
      payload.mismatchedNodeIds = mismatched;
    }
    this.attachDerivedFacts(payload);
    return payload;
  }

  private buildAgentPayload(agent: ManagedAgent): Promise<AgentSnapshotPayload> {
    return this.enrichAgentPayload(toAgentPayload(agent), agent.config.attachedNodeFingerprints);
  }

  private buildStoredAgentPayload(
    record: StoredAgentRecord,
    registeredProviderIds: ReadonlySet<AgentProvider> = new Set(
      this.providerSnapshotManager.listRegisteredProviderIds({ enabledOnly: true }),
    ),
  ): AgentSnapshotPayload {
    const payload = this.agentManager.projectStoredAgent(record, registeredProviderIds);
    const mismatched = this.computeMismatchedNodeIds(
      payload.attachedNodeIds,
      record.config?.attachedNodeFingerprints,
    );
    if (mismatched) {
      payload.mismatchedNodeIds = mismatched;
    }
    this.attachDerivedFacts(payload);
    return payload;
  }

  private isProviderVisibleToClient(provider: string): boolean {
    if (
      this.supports(CLIENT_CAPS.allProviders) ||
      clientSupportsAllProviders(
        this.delivery.currentSource
          ? (this.clientSources.get(this.delivery.currentSource)?.appVersion ?? null)
          : this.appVersion,
      )
    ) {
      return true;
    }
    return LEGACY_PROVIDER_IDS.has(provider);
  }

  private async buildProjectPlacementForWorkspace(
    workspace: PersistedWorkspaceRecord,
    projectRecord?: PersistedProjectRecord | null,
  ): Promise<ProjectPlacementPayload> {
    const project = projectRecord ?? (await this.projectRegistry.get(workspace.projectId));
    if (!project) {
      throw new Error(`Project not found for workspace ${workspace.workspaceId}`);
    }
    const snapshot = this.workspaceRuntimeStore.get(workspace.cwd);
    const checkout = checkoutFromPersistedWorkspacePlacement({
      workspace,
      // COMPAT(workspacePlacementBackfill): added in v0.1.107, remove after 2027-01-15.
      // Legacy records can lack branch and worktreeRoot because persisted registries
      // are not migrated in place.
      fallbackBranch: snapshot?.git.currentBranch ?? null,
      fallbackWorktreeRoot: snapshot?.git.repoRoot,
    });
    return {
      projectKey: project.projectId,
      projectName: resolveProjectDisplayName(project),
      workspaceName: resolveWorkspaceDisplayName(workspace),
      checkout,
    };
  }

  private async buildProjectPlacementForWorkspaceId(
    workspaceId: string,
  ): Promise<ProjectPlacementPayload | null> {
    const workspace = await this.workspaceRegistry.get(workspaceId);
    if (!workspace) return null;

    const project = await this.projectRegistry.get(workspace.projectId);
    if (!project) return null;
    return this.buildProjectPlacementForWorkspace(workspace, project);
  }

  /**
   * Main entry point for processing session messages
   */
  public async handleMessage(msg: SessionInboundMessage, source?: object): Promise<void> {
    return this.delivery.request(source, msg, () =>
      this.sharingRestricted
        ? this.handlePersonRequest(msg, source)
        : this.handleRequest(msg, source),
    );
  }

  /**
   * The guard is the only thing that opens an operation to a sharing principal, and its
   * refusal names neither the operation nor whether its target exists.
   */
  private async handlePersonRequest(msg: SessionInboundMessage, source?: object): Promise<void> {
    const decision = await this.personDecision(msg);
    if (!decision) {
      this.refusePerson(msg);
      return;
    }
    // A listing is answered from the person's own reach, never by the owner's handler.
    if (decision.personDirectory) return this.answerPersonDirectory(msg);
    this.personAdmitted.add(msg);
    return this.handleRequest(msg, source);
  }

  /**
   * A sharing session holds one subscription of a family per socket: asking again
   * replaces the earlier one, as a legacy client's slot does. Without this a guest
   * could pile up subscriptions, each fed every update, by repeating one request.
   */
  private async releasePersonSubscriptions(family: string): Promise<void> {
    const source = this.delivery.currentSource;
    if (!this.sharingRestricted || !source) return;
    for (const id of this.delivery.subscriptionIds(source, family)) await this.delivery.release(id);
  }

  /** The person's own listing, built once per session; null without a guard. */
  private personListing(): PersonDirectory | null {
    const personId = personIdOfPrincipal(this.principalId);
    if (!personId || !this.personGuard || !this.personSessions) return null;
    this.personDirectory ??= new PersonDirectory({
      personId,
      source: this.personSessions,
      guard: this.personGuard,
      liveThreads: () => this.agentManager.listAgents(),
      storedThreads: () => this.agentStorage.list(),
      threadPayload: async (threadId) => {
        const live = this.agentManager.getAgent(threadId);
        if (live) return this.buildAgentPayload(live);
        const record = await this.agentStorage.get(threadId);
        return record ? this.buildStoredAgentPayload(record) : null;
      },
      workspacePayload: async (workspaceId) => {
        const record = await this.workspaceRegistry.get(workspaceId);
        return record && !record.archivedAt ? this.describeWorkspaceRecord(record) : null;
      },
      onTruncated: (kind, readable) =>
        this.sessionLogger.warn({ kind, readable }, "Person listing left entries out"),
    });
    return this.personDirectory;
  }

  private async answerPersonDirectory(msg: SessionInboundMessage): Promise<void> {
    const listing = this.personListing();
    try {
      if (listing && msg.type === "fetch_agents_request") {
        await this.listPersonThreads(listing, msg);
        return;
      }
      if (listing && msg.type === "fetch_workspaces_request") {
        await this.listPersonWorkspaces(listing, msg);
        return;
      }
    } catch (error) {
      this.sessionLogger.error({ err: error }, "Failed to answer a person listing");
    }
    // An unknown listing type, or one that failed: the same answer as any refusal.
    this.refusePerson(msg);
  }

  /**
   * A person's thread list: one complete page of what they can read. A subscription
   * joins the session's agent updates, whose every message passes the guard, so a
   * thread created in or moved out of a readable workspace reaches an open list.
   */
  private async listPersonThreads(
    listing: PersonDirectory,
    request: Extract<SessionInboundMessage, { type: "fetch_agents_request" }>,
  ): Promise<void> {
    if (request.subscribe) await this.releasePersonSubscriptions("agents");
    const owner = request.subscribe
      ? this.delivery.begin("agents", request.subscribe.subscriptionId, (id) => {
          this.agentUpdates.clearSubscription(id);
          this.personThreadFeeds.delete(id);
          this.refreshObservationProducers();
        })
      : null;
    try {
      if (owner) {
        this.agentUpdates.beginSubscription({
          subscriptionId: owner.id,
          // The guard replaces the provider, so the client's provider filter has no say.
          isProviderVisible: () => true,
          emit: (message) => {
            if (message.type === "agent_update") owner.emit(message);
          },
        });
        this.personThreadFeeds.set(owner.id, owner);
        this.refreshObservationProducers();
      }
      const agents = await listing.threads();
      this.emit({
        type: "fetch_agents_response",
        payload: {
          requestId: request.requestId,
          ...(owner ? { subscriptionId: owner.responseId } : {}),
          entries: agents.map((agent) => ({ agent, project: PERSON_ENTRY_PLACEMENT })),
          pageInfo: PERSON_ONE_PAGE,
        },
      });
      if (owner) this.agentUpdates.flushBootstrapped(owner.id);
    } catch (error) {
      await owner?.release();
      throw error;
    }
  }

  /**
   * A person's workspace list. Its subscription is held here alone: it joins none of
   * the owner's workspace machinery, so it starts no git observer and builds no
   * installation-wide descriptor. It carries visibility changes only.
   */
  private async listPersonWorkspaces(
    listing: PersonDirectory,
    request: Extract<SessionInboundMessage, { type: "fetch_workspaces_request" }>,
  ): Promise<void> {
    if (request.subscribe) await this.releasePersonSubscriptions(PERSON_WORKSPACE_FEED);
    const owner = request.subscribe
      ? this.delivery.begin(PERSON_WORKSPACE_FEED, request.subscribe.subscriptionId, (id) => {
          this.personWorkspaceFeeds.delete(id);
        })
      : null;
    try {
      if (owner) this.personWorkspaceFeeds.set(owner.id, owner);
      const entries = await listing.workspaces();
      this.emit({
        type: "fetch_workspaces_response",
        payload: {
          requestId: request.requestId,
          ...(owner ? { subscriptionId: owner.responseId } : {}),
          entries,
          emptyProjects: [],
          pageInfo: PERSON_ONE_PAGE,
        },
      });
    } catch (error) {
      await owner?.release();
      throw error;
    }
  }

  /**
   * The sharing state's notice that this person's policy was replaced. Open listings
   * get a removal for what they showed and lost and an upsert for what they gained.
   */
  public personVisibilityChanged(before: SharingPolicy, after: SharingPolicy): void {
    const listing = this.personListing();
    if (!listing) return;
    if (this.personThreadFeeds.size === 0 && this.personWorkspaceFeeds.size === 0) return;
    void listing
      .changes(before, after)
      .then((changes) => {
        for (const owner of this.personThreadFeeds.values()) {
          for (const message of changes.threads) owner.emit(message);
        }
        for (const owner of this.personWorkspaceFeeds.values()) {
          for (const message of changes.workspaces) owner.emit(message);
        }
        return undefined;
      })
      .catch((error: unknown) => {
        this.sessionLogger.error({ err: error }, "Failed to send a person's visibility changes");
      });
  }

  private async handleRequest(msg: SessionInboundMessage, source?: object): Promise<void> {
    this.inflightRequests++;
    if (this.inflightRequests > this.peakInflightRequests) {
      this.peakInflightRequests = this.inflightRequests;
    }
    try {
      // Stringifying a binary plugin input costs its size; test logger stubs lack isLevelEnabled.
      if (this.sessionLogger.isLevelEnabled?.("trace"))
        this.sessionLogger.trace(
          {
            messageType: msg.type,
            payloadBytes: JSON.stringify(msg).length,
          },
          "agent.session.inbound",
        );
      // Only agent grants need an asynchronous lookup; other checks keep dispatch synchronous.
      const allowed = this.allowsInboundMessage(msg);
      if (!(typeof allowed === "boolean" ? allowed : await allowed)) {
        const requestId = sessionRequestId(msg);
        if (requestId) {
          this.emit({
            type: "rpc_error",
            payload: {
              requestId,
              requestType: msg.type,
              error: `Session is not authorized for ${msg.type}`,
              code: msg.type.startsWith("hosts.") ? "permission_denied" : "access_denied",
            },
          });
        }
        return;
      }
      try {
        const pendingDecision = this.heldRequestDecision(msg, source);
        const decision = pendingDecision ? await pendingDecision : null;
        const held = decision?.refusal ?? null;
        if (held) {
          this.emit({
            type: "rpc_error",
            payload: {
              requestId: held.requestId,
              requestType: msg.type,
              error: held.error,
              code: "import_held",
            },
          });
          return;
        }
        const ownerTarget = decision?.ownerAppTarget;
        await (ownerTarget
          ? this.agentManager.runAsOwnerApp(ownerTarget, () =>
              this.dispatchInboundMessage(msg, source),
            )
          : this.dispatchInboundMessage(msg, source));
      } catch (error) {
        const err = error instanceof Error ? error : new Error(String(error));
        this.sessionLogger.error({ err }, "Error handling message");

        const requestId =
          "requestId" in msg && typeof msg.requestId === "string" ? msg.requestId : undefined;
        if (typeof requestId === "string") {
          try {
            this.emit({
              type: "rpc_error",
              payload: {
                requestId,
                requestType: msg.type,
                error: `Request failed: ${err.message}`,
                code: "handler_error",
              },
            });
          } catch (emitError) {
            this.sessionLogger.error({ err: emitError }, "Failed to emit rpc_error");
          }
        }

        this.emit({
          type: "activity_log",
          payload: {
            id: uuidv4(),
            timestamp: new Date(),
            type: "error",
            content: `Error: ${err.message}`,
          },
        });
      }
    } finally {
      this.inflightRequests--;
    }
  }

  public setAgentGrants(grants: readonly AgentGrant[] | undefined): void {
    this.agentGrants = grants?.length
      ? new AgentGrantGuard(grants, async (agentId) => {
          const live = this.agentManager.getAgent(agentId);
          const stored = await this.agentStorage.get(agentId);
          if (!live && !stored) return null;
          return {
            workspaceId: live?.workspaceId ?? stored?.workspaceId,
            internal: live?.internal === true || stored?.internal === true,
            archived: !!stored?.archivedAt,
            toolLess: (await this.agentManager.getToolAccess(agentId)) === "none",
          };
        })
      : null;
    const guard = this.agentGrants;
    this.authorization.setOutboundExtension(
      guard ? (message) => guard.allowsOutbound(message) : null,
    );
  }

  /**
   * Service text reaches the agent with daemon-written attribution, so neither the
   * agent nor the timeline can mistake it for the owner's words.
   */
  private attributeServiceText(text: string): string {
    return attributeServiceMessage(this.principalLabel ?? "service", text);
  }

  /** The principal recorded as issuer of service principals this session creates. */
  private actorPrincipalId(): string {
    return this.principalId ?? "owner";
  }

  private isOwnerAccountOrderSend(): boolean {
    return this.isOwnerAppClientSession() && !this.isServicePrincipal();
  }

  /**
   * A new thread the owner starts from the app: only its account pick counts as the owner's
   * choice (paid usage, and the only account tried). Every create request with a saved profile
   * follows the profile's order (sessionRequest); a request from an agent (local caller or
   * delegated from another daemon), a CLI or a service never claims the owner's pick. Same test
   * as the owner's account-order send.
   */
  private isOwnerAppNewThread(msg: CreateAgentRequestMessage): boolean {
    return !msg.callerAgentId && !msg.origin && this.isOwnerAccountOrderSend();
  }

  /** The owner's app, signed in as the owner: who may file threads and set places. */
  private isOwnerAppAsOwner(): boolean {
    return mayWriteOwnerOnlySidebarKeys({
      clientType: this.currentClientType(),
      principalId: this.principalId,
    });
  }

  private isServicePrincipal(): boolean {
    return this.principalId?.startsWith("service:") === true;
  }

  /** A service or sharing principal: never the owner. Sharing sessions reach no handler yet. */
  private isRestrictedPrincipal(): boolean {
    return this.isServicePrincipal() || isSharingRestrictedPrincipal(this.principalId);
  }

  /** The owner's app by declared client type, which a sharing principal never is. */
  private isOwnerAppClientSession(clientType = this.currentClientType()): boolean {
    return isOwnerAppClient(clientType) && !isSharingRestrictedPrincipal(this.principalId);
  }

  public allowsOutbound(message: SessionOutboundMessage): boolean {
    return this.permitsOutbound(message);
  }

  /**
   * Whether a message may leave this session. For a sharing principal the guard alone
   * decides: permissions give it nothing, and a message that needs no permission would
   * otherwise pass.
   */
  private permitsOutbound(message: SessionOutboundMessage): boolean {
    if (!this.sharingRestricted) return this.authorization.allowsOutbound(message);
    return this.personRefusals.has(message) || this.guardProjection(message) !== null;
  }

  /** The guard's answer for an outbound message; no guard, or a guard that throws, drops it. */
  private guardProjection(message: SessionOutboundMessage): SessionOutboundMessage | null {
    try {
      return this.personGuard?.projectOutbound(message) ?? null;
    } catch (error) {
      this.sessionLogger.error({ err: error }, "Sharing guard failed on an outbound message");
      return null;
    }
  }

  /**
   * The guard's version of an outbound message. A message the guard drops is returned
   * unmarked, and personDelivery refuses everything unmarked.
   */
  private projectForPerson(message: SessionOutboundMessage): SessionOutboundMessage {
    if (this.personRefusals.has(message)) return message;
    const projected = this.guardProjection(message);
    if (!projected) return message;
    this.personProjected.add(projected);
    return projected;
  }

  /**
   * The transport's question for a sharing principal's socket: the message when it is
   * the guard's own refusal or a guard projection that still holds now, otherwise null.
   */
  public personDelivery(message: SessionOutboundMessage): SessionOutboundMessage | null {
    if (this.personRefusals.has(message)) return message;
    if (!this.personProjected.has(message)) return null;
    return this.guardProjection(message) ? message : null;
  }

  /**
   * Decides one inbound message for a sharing principal, on freshly read sharing state.
   * Null is a refusal, including when there is no guard or the guard throws.
   */
  private async personDecision(
    message: SessionInboundMessage,
  ): Promise<PersonInboundAllowed | null> {
    if (!this.personGuard || !this.personSessions) return null;
    try {
      await this.personSessions.refresh();
      const decision = this.personGuard.checkInbound(message);
      return decision.allowed ? decision : null;
    } catch (error) {
      this.sessionLogger.error({ err: error }, "Sharing guard failed on an inbound message");
      return null;
    }
  }

  /**
   * Sends the one refusal a person ever sees. It bypasses the guard's outbound check so
   * a signed-out person gets the same answer as a forbidden one. A gateway gets nothing.
   */
  private refusePerson(message: SessionInboundMessage): void {
    if (personIdOfPrincipal(this.principalId) === null) return;
    const reply = accessDeniedReply(message);
    if (!reply) return;
    this.personRefusals.add(reply);
    this.emit(reply);
  }

  /**
   * How the socket that sent a request was admitted. Kept per socket because a session can
   * hold several sockets at once: a resume adds one without closing the others, so a
   * session-wide value would let an agent's socket borrow the owner app's next password
   * hello. Unknown sources, such as internal calls, have none.
   */
  credentialFor(source: object | undefined): SessionCredentialKind | null {
    return source ? (this.sourceCredentials.get(source) ?? null) : null;
  }

  public setSourceCredential(source: object, credential: SessionCredentialKind | null): void {
    this.sourceCredentials.set(source, credential);
  }

  /**
   * Whether the socket connected directly over local loopback or local IPC without proxy
   * forwarding headers, relay metadata, or host-link routing. Fail-closed (false) when absent.
   */
  private readonly sourceDirectLocal = new WeakMap<object, boolean>();

  public setSourceDirectLocal(source: object, directLocal: boolean): void {
    this.sourceDirectLocal.set(source, directLocal);
  }

  isDirectLocalFor(source: object | undefined): boolean {
    return source ? this.sourceDirectLocal.get(source) === true : false;
  }

  /**
   * The client type the socket that sent a request declared in its own hello. Kept per socket for
   * the reason credentialFor is: a resume adds a socket to a session that another client type
   * opened, so the session-wide type would let a command-line socket pass as the owner's app, or
   * refuse the app on a session a CLI opened. The WebSocket server records it for every socket it
   * attaches; a source it never saw falls back to the type the session was opened with, and no
   * source (an internal call) has none.
   */
  private readonly sourceClientTypes = new WeakMap<object, SessionOptions["clientType"]>();

  public setSourceClientType(source: object, clientType: SessionOptions["clientType"]): void {
    this.sourceClientTypes.set(source, clientType);
  }

  clientTypeFor(source: object | undefined): SessionOptions["clientType"] | undefined {
    if (!source) return undefined;
    if (this.sourceClientTypes.has(source)) return this.sourceClientTypes.get(source);
    return this.clientType;
  }

  /** The client type the socket handling this request declared; the session's own without one. */
  private currentClientType(): SessionOptions["clientType"] {
    const source = this.delivery.currentSource;
    return source ? this.clientTypeFor(source) : this.clientType;
  }

  public setPermissions(permissions: readonly DaemonPermission[]): void {
    this.authorization.replacePermissions(permissions);
    this.connectedHostSession?.revoke();
    if (!this.authorization.allowsPermission("workspace.write")) {
      void this.delivery
        .releaseFamily("browser-host")
        .catch((error) =>
          this.sessionLogger.error({ err: error }, "Failed to release revoked browser hosting"),
        );
    }
    // Binary plugin events skip the outbound permission check, so revocation ends the streams.
    if (!this.authorization.allowsPermission("daemon.manage")) {
      void this.delivery
        .releaseFamily("plugin-rpc")
        .catch((error) =>
          this.sessionLogger.error(
            { err: error },
            "Failed to release revoked plugin subscriptions",
          ),
        );
    }
  }

  public getPermissions(): DaemonPermission[] {
    return this.authorization.listPermissions();
  }

  /**
   * The owner's sharing management (docs/sharing.md). The operation itself refuses every
   * principal but the owner, so the principal goes in exactly as transport admission set
   * it: no fallback to "owner" for a session without one.
   */
  private dispatchSharingManagementMessage(msg: SessionInboundMessage): Promise<void> | undefined {
    if (!isSharingManagementRequest(msg)) return undefined;
    const management = this.sharingManagement;
    if (!management) {
      // Sharing is off: nothing is constructed, so nothing can answer.
      this.emit({
        type: "rpc_error",
        payload: {
          requestId: msg.requestId,
          requestType: msg.type,
          error: "Sharing is not switched on for this daemon",
          code: "sharing_off",
        },
      });
      return Promise.resolve();
    }
    // An invitation lets someone outside read threads, so only the owner's own app, signed
    // in with the daemon password, may manage sharing: the strict rule worktree storage
    // uses. A local process holding the daemon's credential file is admitted as the owner
    // but is not that app, and on a daemon with no password a local process could claim
    // to be a browser, so a passwordless daemon cannot manage sharing at all.
    if (this.principalId === "owner" && !this.isOwnerApp(this.delivery.currentSource)) {
      this.emit({
        type: "rpc_error",
        payload: {
          requestId: msg.requestId,
          requestType: msg.type,
          error: "Only your own app, signed in with this Host's password, can manage sharing",
          code: "access_denied",
        },
      });
      return Promise.resolve();
    }
    return management.answer(this.principalId, msg).then((response) => this.emit(response));
  }

  private dispatchServicePrincipalMessage(msg: SessionInboundMessage): Promise<void> | undefined {
    switch (msg.type) {
      case "access.service_principals.list.request":
      case "access.service_principals.create.request":
      case "access.service_principals.revoke.request":
      case "access.service_principals.set_grants.request":
        return this.handleServicePrincipalRequest(msg);
      default:
        return undefined;
    }
  }

  private async handleServicePrincipalRequest(
    msg: Extract<
      SessionInboundMessage,
      {
        type:
          | "access.service_principals.list.request"
          | "access.service_principals.create.request"
          | "access.service_principals.revoke.request"
          | "access.service_principals.set_grants.request";
      }
    >,
  ): Promise<void> {
    const store = this.servicePrincipals;
    const failure = (error: unknown) =>
      error instanceof ServicePrincipalError ? error.message : "Service principal request failed";
    switch (msg.type) {
      case "access.service_principals.list.request": {
        let principals: ServicePrincipal[] = [];
        let error: string | null = store
          ? null
          : "Service principals are unavailable on this daemon";
        try {
          principals = (await store?.list()) ?? [];
        } catch (caught) {
          error = failure(caught);
        }
        this.emit({
          type: "access.service_principals.list.response",
          payload: { requestId: msg.requestId, principals, error },
        });
        return;
      }
      case "access.service_principals.create.request": {
        let result: {
          principal: ServicePrincipal | null;
          token: string | null;
          error: string | null;
        };
        // An issuer can delegate only authority its own session holds; agent
        // grants need the workspace authority they narrow.
        const exceeding = [
          ...msg.permissions,
          ...(msg.grants?.length ? (["workspace.read", "workspace.write"] as const) : []),
        ].filter((permission) => !this.authorization.allowsPermission(permission));
        if (!store) {
          result = { principal: null, token: null, error: "Service principals are unavailable" };
        } else if (exceeding.length > 0) {
          result = {
            principal: null,
            token: null,
            error: `This session cannot grant ${exceeding.join(", ")}`,
          };
        } else {
          try {
            result = {
              ...(await store.create({
                label: msg.label,
                permissions: msg.permissions,
                grants: msg.grants,
                expiresAt: msg.expiresAt ?? null,
                issuerPrincipalId: this.actorPrincipalId(),
              })),
              error: null,
            };
            this.sessionLogger.info(
              { servicePrincipalId: result.principal?.id, permissions: msg.permissions },
              "Created service principal",
            );
          } catch (error) {
            result = { principal: null, token: null, error: failure(error) };
          }
        }
        this.emit({
          type: "access.service_principals.create.response",
          payload: { requestId: msg.requestId, ...result },
        });
        return;
      }
      case "access.service_principals.set_grants.request":
        return this.handleSetServicePrincipalGrants(msg, store, failure);
      case "access.service_principals.revoke.request":
        return this.handleRevokeServicePrincipal(msg, store, failure);
    }
  }

  private async handleSetServicePrincipalGrants(
    msg: Extract<SessionInboundMessage, { type: "access.service_principals.set_grants.request" }>,
    store: ServicePrincipalManagement | null,
    failure: (error: unknown) => string,
  ): Promise<void> {
    let principal: ServicePrincipal | null = null;
    let error: string | null = null;
    try {
      if (!store) throw new ServicePrincipalError("Service principals are unavailable");
      if (
        msg.grants.length > 0 &&
        !(
          this.authorization.allowsPermission("workspace.read") &&
          this.authorization.allowsPermission("workspace.write")
        )
      )
        throw new ServicePrincipalError("This session cannot grant agent access");
      principal = await store.setGrants(msg.principalId, msg.grants, this.actorPrincipalId());
      this.sessionLogger.info(
        { servicePrincipalId: msg.principalId, grants: msg.grants },
        "Changed service principal grants",
      );
    } catch (caught) {
      error = failure(caught);
    }
    this.emit({
      type: "access.service_principals.set_grants.response",
      payload: { requestId: msg.requestId, principal, error },
    });
  }

  private async handleRevokeServicePrincipal(
    msg: Extract<SessionInboundMessage, { type: "access.service_principals.revoke.request" }>,
    store: ServicePrincipalManagement | null,
    failure: (error: unknown) => string,
  ): Promise<void> {
    let principal: ServicePrincipal | null = null;
    let error: string | null = null;
    try {
      if (!store) throw new ServicePrincipalError("Service principals are unavailable");
      principal = await store.revoke(msg.principalId, this.actorPrincipalId());
      this.sessionLogger.info({ servicePrincipalId: msg.principalId }, "Revoked service principal");
    } catch (caught) {
      error = failure(caught);
    }
    this.emit({
      type: "access.service_principals.revoke.response",
      payload: { requestId: msg.requestId, principal, error },
    });
  }

  private allowsInboundMessage(message: SessionInboundMessage): boolean | Promise<boolean> {
    // Permissions give a sharing principal nothing: only a message its guard admitted passes.
    if (this.sharingRestricted) return this.personAdmitted.has(message);
    if (this.authorization.restrictsOperation(message.type)) return false;
    // Service sessions reach individual agents only through agent grants: daemon-wide
    // workspace.read must not return full snapshots, permission requests or timelines.
    if (
      this.isRestrictedPrincipal() &&
      this.agentGrants === null &&
      AGENT_GRANT_OPERATIONS.has(message.type)
    )
      return false;
    if (this.isRestrictedPrincipal() && this.agentGrants?.handlesInbound(message.type))
      return this.agentGrants.allowsInbound(message);
    if (this.authorization.allowsInbound(message)) return true;
    // Agent grants authorize only their own operations, on resolved exact agent IDs.
    if (this.agentGrants?.handlesInbound(message.type))
      return this.agentGrants.allowsInbound(message);
    return false;
  }

  public allowsInbound(message: SessionInboundMessage): boolean {
    return this.authorization.allowsInbound(message);
  }

  public allowsPermission(permission: DaemonPermission): boolean {
    return this.authorization.allowsPermission(permission);
  }

  public subscribesToAgent(agent: ManagedAgent, source: object): Promise<boolean> {
    return this.agentUpdates.includesLiveAgent(
      agent,
      new Set(this.delivery.subscriptionIds(source, "agents")),
    );
  }

  public subscribesToTerminalDirectory(
    input: {
      cwd: string;
      workspaceId?: string;
    },
    source: object,
  ): Promise<boolean> {
    return this.terminalController.hasDirectorySubscription(input, source);
  }

  public publishToSource(source: object, message: SessionOutboundMessage): void {
    if (!this.permitsOutbound(message)) return;
    this.emitSubscribedEvent(message, source);
  }

  public wantsSourceEvent(source: object, event: SessionEventSubscription): boolean {
    return this.wantsEvent(event, source);
  }

  public wantsSourceNotification(source: object, event: SessionEventSubscription): boolean {
    // COMPAT(ownedSubscriptions): added in v0.8.0, remove legacy notification selection after 2027-03-09.
    if (!this.delivery.isModern(source)) return true;
    return [...this.eventSubscriptions.values()].some(
      (subscription) =>
        subscription.owner.source === source &&
        subscription.notifications &&
        subscription.events.has(event),
    );
  }

  public publish(message: SessionOutboundMessage): void {
    this.emit(message);
  }

  private async registerBrowserHost(
    request: Extract<SessionInboundMessage, { type: "browser.host.register.request" }>,
    respond = true,
  ): Promise<void> {
    if (!this.browserToolsBroker) throw new Error("Browser hosting is unavailable");
    let unregister: (() => void) | undefined;
    const owner = this.delivery.begin("browser-host", undefined, () => unregister?.());
    try {
      unregister = this.browserToolsBroker.registerClient({
        id: owner.id,
        hostKind: request.hostKind,
        supportedCommands: request.supportedCommands,
        sendBrowserAutomationRequest: (message) => owner.emit(message),
      });
      if (respond)
        this.emit({
          type: "browser.host.register.response",
          payload: { requestId: request.requestId, subscriptionId: owner.responseId },
        });
    } catch (error) {
      await owner.release();
      throw error;
    }
  }

  private async subscribeWorkspaceSetup(
    request: Extract<SessionInboundMessage, { type: "workspace.setup.subscribe.request" }>,
  ): Promise<void> {
    if (
      !this.supports(CLIENT_CAPS.workspaceSetupObservation) ||
      !this.delivery.isModern(this.delivery.currentSource)
    )
      throw new Error("Workspace setup observation requires owned subscriptions");
    // Resolve persisted blocked state first. Register and read the current cache in one
    // synchronous turn afterward, so a setup transition during this read cannot be lost.
    let initial: WorkspaceSetupSnapshot | null = null;
    await handleWorkspaceSetupStatusRequestMessage(
      {
        workspaceSetupSnapshots: this.workspaceSetupObservation,
        getWorkspace: (id) => this.workspaceRegistry.get(id),
        emit: (message) => {
          if (message.type === "workspace_setup_status_response")
            initial = message.payload.snapshot;
        },
      },
      { ...request, type: "workspace_setup_status_request" },
    );
    let stop: (() => void) | undefined;
    const owner = this.delivery.begin("workspace-setup", undefined, () => stop?.());
    stop = this.workspaceSetupObservation.subscribe((workspaceId, snapshot) => {
      if (workspaceId === request.workspaceId)
        owner.emit({ type: "workspace_setup_progress", payload: { workspaceId, ...snapshot } });
    });
    this.emit({
      type: "workspace.setup.subscribe.response",
      payload: {
        requestId: request.requestId,
        subscriptionId: owner.responseId,
        workspaceId: request.workspaceId,
        snapshot: this.workspaceSetupObservation.get(request.workspaceId) ?? initial,
      },
    });
  }

  private dispatchSubscriptionMessage(
    msg: SessionInboundMessage,
    source?: object,
  ): Promise<void> | undefined {
    if (msg.type === "workspace.setup.subscribe.request") return this.subscribeWorkspaceSetup(msg);
    if (msg.type === "browser.host.register.request") return this.registerBrowserHost(msg);
    if (msg.type === "browser.automation.execute.response") {
      if (source)
        this.browserToolsBroker?.receiveResponse(
          msg,
          this.delivery.subscriptionIds(source, "browser-host"),
        );
      return Promise.resolve();
    }
    if (msg.type === "subscription.release.request") {
      return this.delivery.release(msg.subscriptionId).then(() => {
        this.emit({
          type: "subscription.release.response",
          payload: { requestId: msg.requestId, subscriptionId: msg.subscriptionId },
        });
        return undefined;
      });
    }
    return undefined;
  }

  private dispatchHostAndNodeMessage(msg: SessionInboundMessage): Promise<void> | undefined {
    return this.connectedHostSession?.dispatch(msg) ?? this.executionNodeSession?.dispatch(msg);
  }

  private async dispatchInboundMessage(msg: SessionInboundMessage, source?: object): Promise<void> {
    const promise =
      this.dispatchHostAndNodeMessage(msg) ??
      this.dispatchSubscriptionMessage(msg, source) ??
      this.dispatchVoiceAndControlMessage(msg) ??
      this.dispatchAgentObservationMessage(msg, source) ??
      this.dispatchHubExecutionMessage(msg) ??
      this.dispatchCreationMessage(msg, source) ??
      this.dispatchAgentLifecycleMessage(msg, source) ??
      this.dispatchAgentConfigMessage(msg, source) ??
      this.dispatchCheckoutMessage(msg) ??
      this.dispatchWorkspaceLifecycleMessage(msg) ??
      this.dispatchWorkspaceFileMessage(msg, source) ??
      this.dispatchProviderMessage(msg) ??
      this.dispatchOrchestrationSkillsMessage(msg) ??
      this.dispatchPluginDirectoryMessage(msg) ??
      this.dispatchPluginMessage(msg) ??
      this.dispatchPluginRpcMessage(msg, source) ??
      this.dispatchHostServiceMessage(msg, source) ??
      this.dispatchWebPushMessage(msg, source) ??
      this.dispatchMiscMessage(msg, source);
    if (promise) await promise;
  }

  private dispatchWebPushMessage(
    msg: SessionInboundMessage,
    source: object | undefined,
  ): Promise<void> | undefined {
    switch (msg.type) {
      case "push.web.subscribe.request":
        this.handlePushWebSubscribeRequest(msg, source);
        return Promise.resolve();
      case "push.web.unsubscribe.request":
        this.handlePushWebUnsubscribeRequest(msg, source);
        return Promise.resolve();
      default:
        return undefined;
    }
  }

  private dispatchSidebarStateMessage(msg: SessionInboundMessage): Promise<void> | undefined {
    switch (msg.type) {
      case "sidebar.state.read.request": {
        if (!this.sidebarState) throw new Error("Sidebar synchronization is unavailable");
        return this.sidebarState.read().then((snapshot) => {
          if (
            msg.ifNoneMatchRevision !== undefined &&
            snapshot.state !== null &&
            snapshot.revision === msg.ifNoneMatchRevision
          ) {
            return this.emit({
              type: "sidebar.state.read.response",
              payload: {
                requestId: msg.requestId,
                snapshot: { revision: snapshot.revision, state: null },
                notModified: true,
              },
            });
          }
          return this.emit({
            type: "sidebar.state.read.response",
            payload: { requestId: msg.requestId, snapshot },
          });
        });
      }
      case "sidebar.state.change.request": {
        if (!this.sidebarState) throw new Error("Sidebar synchronization is unavailable");
        // Places, the folder set-up and folder archives are the owner's (thread-folder-filing.ts).
        const sidebarState = this.sidebarState;
        // A mixed structural patch, or one without an editId, is refused whole and typed, whether
        // the Host's admission or the store finds it.
        const refuse = (error: unknown): void => {
          if (!(error instanceof SidebarStructuralPatchError)) throw error;
          this.emit({
            type: "rpc_error",
            payload: {
              requestId: msg.requestId,
              requestType: msg.type,
              error: error.message,
              code: error.code,
            },
          });
        };
        return Promise.resolve()
          .then(() => admitSidebarChange(msg.change, { ownerApp: this.isOwnerAppAsOwner() }))
          .then((change) => sidebarState.change(change))
          .then(
            (snapshot) =>
              this.emit({
                type: "sidebar.state.change.response",
                payload: { requestId: msg.requestId, snapshot },
              }),
            refuse,
          );
      }
      case "sidebar.state.back_up.request":
      case "project.list_archived.request":
        return this.handleProjectMigrationRequest(msg);
      default:
        return undefined;
    }
  }

  /** What moving projects into folders needs of a Host. Both are the owner's app's alone. */
  private async handleProjectMigrationRequest(
    msg: Extract<
      SessionInboundMessage,
      { type: "sidebar.state.back_up.request" | "project.list_archived.request" }
    >,
  ): Promise<void> {
    if (!this.isOwnerAppAsOwner())
      throw new Error("Only the owner's app can move projects into folders");
    const { requestId } = msg;
    if (msg.type === "sidebar.state.back_up.request") {
      if (!this.sidebarState) throw new Error("Sidebar synchronization is unavailable");
      const fileName = await this.sidebarState.backUpBeforeProjects();
      this.emit({ type: "sidebar.state.back_up.response", payload: { requestId, fileName } });
      return;
    }
    const projects = (await this.projectRegistry.list()).flatMap((project) =>
      project.archivedAt === null
        ? []
        : [
            {
              projectId: project.projectId,
              projectKey: project.projectKey,
              name: project.customName ?? project.displayName,
              rootPath: project.rootPath,
              archivedAt: project.archivedAt,
              internal: Boolean(project.systemProject || project.factoryInstallation),
            },
          ],
    );
    this.emit({ type: "project.list_archived.response", payload: { requestId, projects } });
  }

  private dispatchSystemProjectMessage(msg: SessionInboundMessage): Promise<void> | undefined {
    if (msg.type === "system.source.setup.request") return this.handleSystemSourceSetupRequest(msg);
    return undefined;
  }

  private dispatchAgentObservationMessage(
    msg: SessionInboundMessage,
    source?: object,
  ): Promise<void> | undefined {
    return (
      this.dispatchAgentRewindMessage(msg, source) ??
      this.dispatchAgentRelationshipMessage(msg, source) ??
      this.dispatchAgentTimelineMessage(msg, source) ??
      this.dispatchConversationImportMessage(msg)
    );
  }

  private dispatchConversationImportMessage(msg: SessionInboundMessage): Promise<void> | undefined {
    switch (msg.type) {
      case "agent.import.find_conversations.request":
        return this.handleFindImportConversationsRequest(msg);
      case "agent.import.import_conversations.request":
        return this.handleImportConversationsRequest(msg);
      case "agent.import.cancel_conversations.request":
        return this.handleCancelImportConversationsRequest(msg);
      default:
        return undefined;
    }
  }

  private dispatchHostServiceMessage(
    msg: SessionInboundMessage,
    source?: object,
  ): Promise<void> | undefined {
    if (msg.type === "dashboard.get_metrics.request")
      return this.readDashboardMetrics(msg.requestId);
    if (msg.type === "dashboard.get_scoped_metrics.request")
      return this.readDashboardScopedMetrics(msg);
    return (
      this.dispatchTerminalMessage(msg, source) ??
      this.dispatchScheduleMessage(msg) ??
      this.dispatchGraphRunMessage(msg) ??
      this.dispatchServicePrincipalMessage(msg) ??
      this.dispatchSharingManagementMessage(msg) ??
      this.speechModelsSession.dispatch(msg)
    );
  }

  private dispatchWorkspaceLifecycleMessage(msg: SessionInboundMessage): Promise<void> | undefined {
    return (
      this.dispatchSidebarStateMessage(msg) ??
      this.dispatchWorkspaceStateMessage(msg) ??
      this.dispatchWorkspaceLabelMessage(msg) ??
      this.dispatchWorkspaceSetupMessage(msg) ??
      this.dispatchSystemProjectMessage(msg) ??
      this.dispatchWorkspaceAndProjectMessage(msg)
    );
  }

  private dispatchOrchestrationSkillsMessage(
    msg: SessionInboundMessage,
  ): Promise<void> | undefined {
    if (!this.orchestrationSkills || !msg.type.startsWith("agent.skills.")) return undefined;
    const emitStatus = (
      type:
        | "agent.skills.get_status.response"
        | "agent.skills.reconcile.response"
        | "agent.skills.uninstall.response",
      requestId: string,
      operation: Promise<import("./orchestration-skills/index.js").SkillsSnapshot>,
    ) =>
      operation.then((status) => {
        this.emit({ type, payload: { requestId, ...status } });
        return undefined;
      });
    switch (msg.type) {
      case "agent.skills.library_read.request":
        return this.orchestrationSkills.library.read(msg.request).then((result) => {
          return this.emit({
            type: "agent.skills.library_read.response",
            payload: { requestId: msg.requestId, result },
          });
        });
      case "agent.skills.library_change.request":
        return this.orchestrationSkills.library.change(msg.request).then((result) => {
          return this.emit({
            type: "agent.skills.library_change.response",
            payload: { requestId: msg.requestId, result },
          });
        });
      case "agent.skills.get_status.request":
        return emitStatus(
          "agent.skills.get_status.response",
          msg.requestId,
          this.orchestrationSkills.getStatus(),
        );
      case "agent.skills.reconcile.request":
        return emitStatus(
          "agent.skills.reconcile.response",
          msg.requestId,
          this.orchestrationSkills.reconcile(),
        );
      case "agent.skills.uninstall.request":
        return emitStatus(
          "agent.skills.uninstall.response",
          msg.requestId,
          this.orchestrationSkills.uninstall(),
        );
      case "agent.skills.save_selection.request": {
        const operation = msg.preview
          ? this.orchestrationSkills.previewSelection(msg.selection)
          : this.orchestrationSkills.saveSelection(msg.selection, msg.confirmedRemovals);
        return operation.then((result) => {
          this.emit({
            type: "agent.skills.save_selection.response",
            payload: { requestId: msg.requestId, ...result },
          });
          return undefined;
        });
      }
      case "agent.skills.import_legacy_selection.request":
        return this.orchestrationSkills
          .importLegacySelectionIfUnset(msg.selection)
          .then((result) => {
            this.emit({
              type: "agent.skills.import_legacy_selection.response",
              payload: { requestId: msg.requestId, ...result },
            });
            return undefined;
          });
      default:
        return undefined;
    }
  }

  private dispatchPluginMessage(msg: SessionInboundMessage): Promise<void> | undefined {
    if (msg.type === "plugin.list.request") {
      return (
        this.pluginRuntime?.listPlugins({ includeBuiltinProviders: msg.includeBuiltinProviders }) ??
        Promise.resolve([])
      ).then((plugins) => {
        this.emit({
          type: "plugin.list.response",
          payload: { requestId: msg.requestId, plugins },
        });
        return undefined;
      });
    }
    if (msg.type === "plugin.logs.get.request") {
      if (!this.pluginRuntime) throw new Error("Plugin service is unavailable");
      this.emit({
        type: "plugin.logs.get.response",
        payload: {
          requestId: msg.requestId,
          pluginId: msg.pluginId,
          entries: this.pluginRuntime.getLogs(msg.pluginId),
        },
      });
      return undefined;
    }
    if (msg.type === "plugin.reload.request") {
      if (!this.pluginRuntime) throw new Error("Plugin service is unavailable");
      return this.pluginRuntime.reloadPlugin(msg.pluginId).then((plugin) => {
        this.emit({
          type: "plugin.reload.response",
          payload: { requestId: msg.requestId, plugin },
        });
        return undefined;
      });
    }
    if (msg.type === "plugin.enable.request") {
      if (!this.pluginRuntime) throw new Error("Plugin service is unavailable");
      return this.pluginRuntime.enablePlugin(msg.pluginId).then((plugin) => {
        this.emit({
          type: "plugin.enable.response",
          payload: { requestId: msg.requestId, plugin },
        });
        return undefined;
      });
    }
    if (msg.type === "plugin.disable.request") {
      if (!this.pluginRuntime) throw new Error("Plugin service is unavailable");
      return this.pluginRuntime.disablePlugin(msg.pluginId).then((plugin) => {
        this.emit({
          type: "plugin.disable.response",
          payload: { requestId: msg.requestId, plugin },
        });
        return undefined;
      });
    }
    if (msg.type === "plugin.remove.request") {
      if (!this.pluginRuntime) throw new Error("Plugin service is unavailable");
      return this.pluginRuntime.removePlugin(msg.pluginId).then(() => {
        this.emit({ type: "plugin.remove.response", payload: { requestId: msg.requestId } });
        return undefined;
      });
    }
    if (msg.type === "plugin.catalog.get.request") {
      const cached = new Map(
        msg.cachedClientBundles?.map((entry) => [entry.id, entry.clientBundleHash]),
      );
      const plugins = (this.pluginRuntime?.catalog() ?? []).map(({ clientBundle, ...plugin }) =>
        plugin.clientBundleHash !== undefined && cached.get(plugin.id) === plugin.clientBundleHash
          ? plugin
          : Object.assign(plugin, { clientBundle }),
      );
      this.emit({
        type: "plugin.catalog.get.response",
        payload: { requestId: msg.requestId, plugins },
      });
      return undefined;
    }
    return undefined;
  }

  private dispatchPluginRpcMessage(
    msg: SessionInboundMessage,
    source?: object,
  ): Promise<void> | undefined {
    if (msg.type === "plugin.rpc.invoke.request") {
      if (!this.pluginRuntime) throw new Error("Plugin service is unavailable");
      if (this.refuseFactoryOwnerWrite(msg)) return Promise.resolve();
      const invoked =
        msg.pluginId === "factory" && isLeanFactoryMethod(msg.method)
          ? this.pluginRuntime.invokePluginRpc(msg.pluginId, msg.method, msg.input, {
              principalId: this.principalId,
              credential: this.credentialFor(source),
            })
          : this.pluginRuntime.invokePluginRpc(msg.pluginId, msg.method, msg.input);
      return invoked.then(
        (output) => this.replyPluginRpc(msg, output),
        (error: unknown) => {
          // A coded Factory refusal is an answer, not a failure: the service logged it once.
          if (msg.pluginId !== "factory" || !(error instanceof FactoryRefusal)) throw error;
          this.emit({
            type: "rpc_error",
            payload: {
              requestId: msg.requestId,
              requestType: msg.type,
              error: error.message,
              code: error.code,
            },
          });
        },
      );
    }
    if (msg.type === "plugin.rpc.subscribe.request") return this.subscribePluginRpc(msg);
    return undefined;
  }

  /**
   * Factory role holders and launch presets are the owner's (#360). A non-app client that tries
   * to write them is refused before the service runs. The refusal is logged once, at warn, with
   * the writer and the field names, and answered as an `rpc_error` with the code
   * `factory_owner_only` so the caller can tell it from a failure (the optional `code` field
   * already carries free-form codes, so older clients are unaffected). The client type is
   * self-declared (#525); see factoryOwnerOnlyFields. Returns whether the request was refused.
   */
  private refuseFactoryOwnerWrite(
    msg: Extract<SessionInboundMessage, { type: "plugin.rpc.invoke.request" }>,
  ): boolean {
    if (msg.pluginId !== "factory") return false;
    const fields = factoryOwnerOnlyFields(msg.method, msg.input);
    if (fields.length === 0 || this.isOwnerAppClientSession()) return false;
    const request = (msg.input ?? {}) as { projectId?: unknown; role?: unknown };
    this.sessionLogger.warn(
      {
        code: FACTORY_OWNER_ONLY_CODE,
        writer: `${this.currentClientType() ?? "unknown"}:${this.clientId}`,
        method: msg.method,
        fields,
        projectId: typeof request.projectId === "string" ? request.projectId : null,
        role: typeof request.role === "string" ? request.role : null,
      },
      "Factory setting change refused: owner app only",
    );
    this.emit({
      type: "rpc_error",
      payload: {
        requestId: msg.requestId,
        requestType: msg.type,
        error: `Only the owner's app can change Factory role holders and launch presets (${fields.join(", ")}).`,
        code: FACTORY_OWNER_ONLY_CODE,
      },
    });
    return true;
  }

  private dispatchPluginPinnedMessage(msg: SessionInboundMessage): Promise<void> | undefined {
    if (msg.type === "plugin.source.resolve.request") {
      if (!this.pluginRuntime) throw new Error("Plugin service is unavailable");
      return this.pluginRuntime
        .resolveSource({ source: msg.source, ref: msg.ref })
        .then((resolved) => {
          this.emit({
            type: "plugin.source.resolve.response",
            payload: { requestId: msg.requestId, resolved },
          });
          return undefined;
        });
    }
    if (msg.type === "plugin.source.install_resolved.request") {
      if (!this.pluginRuntime) throw new Error("Plugin service is unavailable");
      return this.pluginRuntime
        .installResolvedSource({ resolved: msg.resolved, id: msg.id, enabled: msg.enabled })
        .then((plugin) => {
          this.emit({
            type: "plugin.source.install_resolved.response",
            payload: { requestId: msg.requestId, plugin },
          });
          return undefined;
        });
    }
    return undefined;
  }

  /** A `Uint8Array` output is the binary form of `plugin.rpc.invoke.response`. */
  private async replyPluginRpc(
    request: Extract<SessionInboundMessage, { type: "plugin.rpc.invoke.request" }>,
    output: unknown,
  ): Promise<void> {
    const response: SessionOutboundMessage = {
      type: "plugin.rpc.invoke.response",
      payload: { requestId: request.requestId, output },
    };
    if (!(output instanceof Uint8Array)) {
      this.emit(response);
      return;
    }
    // The frame is the binary form of the response, so it needs the response's permission.
    if (!this.permitsOutbound(response)) return;
    if (!this.supports(CLIENT_CAPS.pluginBinaryPayloads) || this.onBinaryMessage === null)
      throw new Error(
        `Update Paseo to receive the binary output of plugin RPC ${request.pluginId}.${request.method}`,
      );
    await this.emitBinaryReply(
      encodePluginOutputFrame(request.requestId, output),
      this.delivery.currentSource,
    );
  }

  private async subscribePluginRpc(
    request: Extract<SessionInboundMessage, { type: "plugin.rpc.subscribe.request" }>,
  ): Promise<void> {
    if (!this.pluginRuntime) throw new Error("Plugin service is unavailable");
    const subscription = this.pluginRuntime.subscribePluginRpc(
      request.pluginId,
      request.method,
      request.input,
    );
    const owner = this.delivery.begin("plugin-rpc", undefined, () => subscription.release());
    try {
      await subscription.ready;
    } catch (error) {
      await owner.release();
      throw error;
    }
    if (owner.signal.aborted) return;
    this.emit({
      type: "plugin.rpc.subscribe.response",
      payload: { requestId: request.requestId, subscriptionId: owner.responseId },
    });
    const close = (reason?: string) => {
      owner.emit({
        type: "plugin.rpc.closed",
        payload: {
          subscriptionId: owner.responseId,
          ...(reason === undefined ? {} : { error: reason }),
        },
      });
      void owner.release().catch(() => undefined);
    };
    subscription.attach({
      event: (event) => {
        const message: SessionOutboundMessage = {
          type: "plugin.rpc.event",
          payload: { subscriptionId: owner.responseId, event },
        };
        if (!(event instanceof Uint8Array)) {
          owner.emit(message);
          return;
        }
        if (!this.permitsOutbound(message)) return;
        if (
          !this.supportsForSource(CLIENT_CAPS.pluginBinaryPayloads, owner.source) ||
          this.onBinaryMessage === null
        ) {
          subscription.release();
          close("This connection cannot carry binary plugin events");
          return;
        }
        owner.emitBinary(encodePluginEventFrame(owner.responseId, event));
      },
      closed: close,
    });
  }

  private dispatchPluginDirectoryMessage(msg: SessionInboundMessage): Promise<void> | undefined {
    if (msg.type === "plugin.source.install.request") {
      if (!this.pluginRuntime) throw new Error("Plugin service is unavailable");
      return this.pluginRuntime
        .installSource({
          // COMPAT(plugin-source-path): accepted for v0.7 clients; remove after 2027-09-01.
          source: formatPluginSourceReference(msg.source, msg.pluginPath),
          ...(msg.id ? { id: msg.id } : {}),
          ...(msg.ref ? { ref: msg.ref } : {}),
        })
        .then((plugin) => {
          this.emit({
            type: "plugin.source.install.response",
            payload: { requestId: msg.requestId, plugin },
          });
          return undefined;
        });
    }
    if (msg.type === "plugin.source.status.request") {
      if (!this.pluginRuntime) throw new Error("Plugin service is unavailable");
      return this.pluginRuntime.statusSources(msg.pluginId).then((plugins) => {
        this.emit({
          type: "plugin.source.status.response",
          payload: { requestId: msg.requestId, plugins },
        });
        return undefined;
      });
    }
    if (msg.type === "plugin.source.update.preview.request") {
      if (!this.pluginRuntime) throw new Error("Plugin service is unavailable");
      return this.pluginRuntime
        .previewUpdates({ pluginId: msg.pluginId, target: msg.target })
        .then((plugins) => {
          this.emit({
            type: "plugin.source.update.preview.response",
            payload: { requestId: msg.requestId, plugins },
          });
          return undefined;
        });
    }
    if (msg.type === "plugin.source.update.apply.request") {
      if (!this.pluginRuntime) throw new Error("Plugin service is unavailable");
      return this.pluginRuntime.applyUpdates(msg.proposals).then((plugins) => {
        this.emit({
          type: "plugin.source.update.apply.response",
          payload: { requestId: msg.requestId, plugins },
        });
        return undefined;
      });
    }
    if (msg.type === "plugin.source.update.request") {
      if (!this.pluginRuntime) throw new Error("Plugin service is unavailable");
      return this.pluginRuntime.updateSources(msg.pluginId).then((plugins) => {
        this.emit({
          type: "plugin.source.update.response",
          payload: { requestId: msg.requestId, plugins },
        });
        return undefined;
      });
    }
    if (msg.type === "plugin.directory.install.request") {
      if (!this.pluginRuntime) throw new Error("Plugin service is unavailable");
      return this.pluginRuntime
        .installDirectory({ path: msg.path, id: msg.id, binding: msg.binding })
        .then((plugin) => {
          this.emit({
            type: "plugin.directory.install.response",
            payload: { requestId: msg.requestId, plugin },
          });
          return undefined;
        });
    }
    if (msg.type === "plugin.directory.inspect.request") {
      if (!this.pluginRuntime) throw new Error("Plugin service is unavailable");
      return this.pluginRuntime.inspectDirectory(msg.path).then(({ id }) => {
        this.emit({
          type: "plugin.directory.inspect.response",
          payload: { requestId: msg.requestId, id },
        });
        return undefined;
      });
    }
    return this.dispatchPluginPinnedMessage(msg);
  }

  private subscribeToPluginChanges(
    pluginRuntime: SessionOptions["pluginRuntime"],
  ): (() => void) | null {
    if (!pluginRuntime) return null;
    const catalog = pluginRuntime.subscribe((pluginId) => {
      this.emit({ type: "status", payload: { status: "plugin_catalog_changed", pluginId } });
    });
    const settings = pluginRuntime.subscribeSettings?.((pluginId, settingsId) => {
      this.emit({
        type: "status",
        payload: { status: "plugin_settings_changed", pluginId, settingsId },
      });
    });
    return () => {
      catalog();
      settings?.();
    };
  }

  private dispatchVoiceAndControlMessage(msg: SessionInboundMessage): Promise<void> | undefined {
    switch (msg.type) {
      case "voice_audio_chunk":
      case "abort_request":
      case "audio_played":
      case "set_voice_mode":
      case "dictation_stream_start":
      case "dictation_stream_chunk":
      case "dictation_stream_finish":
      case "dictation_stream_cancel":
        return this.voiceSessions.handleMessage(msg);
      case "restart_server_request":
        return this.handleRestartServerRequest(
          msg.requestId,
          msg.reason,
          msg.idleMode,
          msg.restartDrainId,
          msg.heldRestart,
          msg.restartContinuation,
          { keepTerminals: msg.killTerminals !== true, stopAt: msg.restartDrainStopAt },
        );
      case "shutdown_server_request":
        return this.handleShutdownServerRequest(msg.requestId, {
          keepTerminals: msg.keepTerminals === true,
        });
      case "client_heartbeat":
        this.handleClientHeartbeat(msg);
        return undefined;
      case "ping": {
        const now = Date.now();
        this.emit({
          type: "pong",
          payload: {
            requestId: msg.requestId,
            clientSentAt: msg.clientSentAt,
            serverReceivedAt: now,
            serverSentAt: now,
          },
        });
        return undefined;
      }
      default:
        return undefined;
    }
  }

  private dispatchAgentRewindMessage(
    msg: SessionInboundMessage,
    source?: object,
  ): Promise<void> | undefined {
    switch (msg.type) {
      case "agent.rewind.request":
        return this.handleAgentRewindRequest(msg, source);
      default:
        return undefined;
    }
  }

  private dispatchAgentRelationshipMessage(
    msg: SessionInboundMessage,
    source?: object,
  ): Promise<void> | undefined {
    switch (msg.type) {
      case "agent.detach.request":
        return this.handleDetachAgentRequest(msg.agentId, msg.requestId);
      case "agent.attach.request":
        return this.handleAttachAgentRequest(msg);
      case "agent.native_session.continue_in_copy.request":
        return this.handleContinueInNativeCopyRequest(msg);
      case "agent.move.request":
        return this.handleMoveAgentRequest(msg);
      case "agent.profile.switch.request":
        return this.handleAgentProfileSwitchRequest(msg, source);
      case "agent.profile.apply_updates.request":
        return this.handleAgentProfileApplyUpdatesRequest(msg);
      case "agent.history_lookup.disable.request":
        return this.handleHistoryLookupDisableRequest(msg);
      default:
        return undefined;
    }
  }

  private async setEventSubscription(
    msg: Extract<SessionInboundMessage, { type: "session.events.set_subscription.request" }>,
    source?: object,
  ): Promise<void> {
    await this.releasePersonSubscriptions("events");
    // A sharing session never starts or stops the owner's git observers.
    const observesGit = msg.events.includes("checkout_status_update") && !this.sharingRestricted;
    const owner = this.delivery.begin("events", undefined, async (id) => {
      this.eventSubscriptions.delete(id);
      this.refreshObservationProducers();
      if (observesGit) await this.reconcileWorkspaceGitObservers();
    });
    this.eventSubscriptions.set(owner.id, {
      owner,
      events: new Set(msg.events),
      notifications: msg.notifications === true,
    });
    this.emitForSource(
      {
        type: "session.events.set_subscription.response",
        payload: { requestId: msg.requestId, subscriptionId: owner.responseId },
      },
      source,
    );
    this.refreshObservationProducers();
    if (!observesGit) return;
    await this.reconcileWorkspaceGitObservers().catch(async (error) => {
      await owner.release();
      throw error;
    });
  }

  private dispatchAgentTimelineMessage(
    msg: SessionInboundMessage,
    source?: object,
  ): Promise<void> | undefined {
    switch (msg.type) {
      case "fetch_agent_timeline_request":
        return this.handleFetchAgentTimelineRequest(msg, source);
      case "agent.timeline.append.request":
        return this.handleAgentTimelineAppendRequest(msg);
      case "agent.timeline.search.request":
        return this.handleAgentTimelineSearchRequest(msg, source);
      case "agent.timeline.list_prompts.request":
        return this.handleAgentTimelineListPromptsRequest(msg, source);
      case "agent.provider_subagents.list.request":
        return this.handleProviderSubagentListRequest(msg);
      case "agent.provider_subagents.timeline.get.request":
        return this.handleProviderSubagentTimelineRequest(msg, source);
      case "session.events.set_subscription.request":
        return this.setEventSubscription(msg, source);
      case "agent.timeline.set_subscription.request": {
        const agentIds = [...new Set(msg.agentIds)].sort();
        const owner = this.subscribeAgentTimelines(agentIds);
        this.emitForSource(
          {
            type: "agent.timeline.set_subscription.response",
            payload: { agentIds, requestId: msg.requestId, subscriptionId: owner.responseId },
          },
          source,
        );
        return undefined;
      }
      case "agent.fork_context.request":
        return this.handleAgentForkContextRequest(msg);
      case "agent.import.lift_hold.request":
        return this.handleImportLiftHoldRequest(msg);
      case "agent.delete_check.set.request":
        return this.handleDeleteCheckSetRequest(msg);
      case "agent.import.host_source.find_conversations.request":
        return this.handleHostSourceFindRequest(msg);
      case "agent.import.host_source.import_conversations.request":
        return this.handleHostSourceImportRequest(msg);
      default:
        return undefined;
    }
  }

  private dispatchHubExecutionMessage(msg: SessionInboundMessage): Promise<void> | undefined {
    if (msg.type === "hub.execution.agent.create.request") {
      return this.hubExecutionController?.createAgent(msg);
    }
    if (msg.type === "hub.execution.agent.validate.request") {
      return this.hubExecutionController?.validateAgent(msg);
    }
    if (msg.type === "hub.execution.control.request") {
      return this.hubExecutionController?.controlExecution(msg);
    }
    return undefined;
  }

  private dispatchCreationMessage(
    msg: SessionInboundMessage,
    source?: object,
  ): Promise<void> | undefined {
    switch (msg.type) {
      case "agent.create.request":
        return this.handleAgentCreation(msg, source);
      case "creation.subscribe.request":
        return this.handleCreationSubscription(msg, source);
      case "workspace.create.request":
        return this.handleWorkspaceCreation(msg, source);
      default:
        return undefined;
    }
  }

  private dispatchAgentLifecycleMessage(
    msg: SessionInboundMessage,
    source?: object,
  ): Promise<void> | undefined {
    switch (msg.type) {
      case "fetch_agents_request":
        return this.handleFetchAgents(msg);
      case "fetch_agent_history_request":
        return this.handleFetchAgentHistory(msg);
      case "fetch_recent_provider_sessions_request":
        return this.handleFetchRecentProviderSessions(msg);
      case "fetch_agent_request":
        return this.handleFetchAgent(msg.agentId, msg.requestId);
      case "delete_agent_request":
        return this.handleDeleteAgentRequest(msg.agentId, msg.requestId);
      case "archive_agent_request":
        return this.handleArchiveAgentRequest(
          msg.agentId,
          msg.requestId,
          msg.ifFinishedWorkerOf,
          msg.refuseIfBusy === true,
          msg.workerArchiveMode,
        );
      case "close_items_request":
        return this.handleCloseItemsRequest(msg);
      case "update_agent_request":
        return this.handleUpdateAgentRequest(
          msg.agentId,
          msg.name,
          msg.labels,
          msg.requestId,
          {
            attachedNodeIds: msg.attachedNodeIds,
            primaryNodeId: msg.primaryNodeId,
            hostExcluded: msg.hostExcluded,
            nodePolicy: msg.nodePolicy,
            repinNodeIds: msg.repinNodeIds,
          },
          source,
        );
      case "project.rename.request":
        return this.handleProjectRenameRequest(msg.projectId, msg.customName, msg.requestId);
      case "project.icon.set.request":
        return this.handleProjectIconSetRequest(msg);
      case "send_agent_message_request":
        return this.handleSendAgentMessageRequest(msg);
      case "wait_for_finish_request":
        return this.handleWaitForFinish(msg.agentId, msg.requestId, msg.timeoutMs);
      case "create_agent_request":
        return this.handleCreateAgentRequest(msg, source);
      case "resume_agent_request":
        return this.handleResumeAgentRequest(msg);
      case "import_agent_request":
        return this.handleImportAgentRequest(msg);
      case "refresh_agent_request":
        return this.handleRefreshAgentRequest(msg);
      case "cancel_agent_request":
        return this.handleCancelAgentRequest(msg);
      case "agent_permission_response":
        return this.handleAgentPermissionResponse(msg.agentId, msg.requestId, msg.response);
      case "clear_agent_attention":
        return this.handleClearAgentAttention(msg.agentId, msg.requestId);
      default:
        return undefined;
    }
  }

  private dispatchAccountCreationMessage(msg: SessionInboundMessage): Promise<void> | undefined {
    switch (msg.type) {
      case "provider.codex.create_account.request":
      case "provider.claude.create_account.request": {
        const createAccount =
          msg.type === "provider.claude.create_account.request"
            ? createClaudeAccount
            : createCodexAccount;
        return createAccount({
          paseoHome: this.paseoHome,
          store: this.daemonConfigStore,
          creationId: msg.creationId,
          name: msg.name,
          ...(msg.type === "provider.claude.create_account.request" && msg.signIn
            ? { signIn: msg.signIn }
            : {}),
        }).then((account) => {
          return this.emit({
            type:
              msg.type === "provider.claude.create_account.request"
                ? "provider.claude.create_account.response"
                : "provider.codex.create_account.response",
            payload: { requestId: msg.requestId, ...account },
          });
        });
      }
      case "provider.gateway.create_account.request":
        return createGatewayAccount({
          paseoHome: this.paseoHome,
          store: this.daemonConfigStore,
          creationId: msg.creationId,
          name: msg.name,
          address: msg.address,
          ...(msg.plainHttp ? { plainHttp: true } : {}),
        }).then((account) =>
          this.emit({
            type: "provider.gateway.create_account.response",
            payload: { requestId: msg.requestId, ...account },
          }),
        );
      case "provider.claude.upgrade_account.request":
        return upgradeClaudeAccount({
          paseoHome: this.paseoHome,
          store: this.daemonConfigStore,
          creationId: msg.creationId,
          name: msg.name,
        }).then(({ changed, ...account }) => {
          applyClaudeUpgradeEffects(
            { providerId: account.providerId, changed },
            {
              clearUsage: (providerId) => this.providerUsageService.invalidate(providerId),
              refreshCatalog: (providerId) => {
                void this.providerSnapshotManager
                  .refreshSettingsSnapshot({ providers: [providerId] })
                  .catch((error) => {
                    this.sessionLogger.warn(
                      { error, providerId },
                      "Could not refresh the provider catalog after a Claude sign-in upgrade",
                    );
                  });
              },
              catalogFailed: (providerId) =>
                this.providerSnapshotManager
                  .getCachedGlobalSnapshot?.()
                  ?.records.find((record) => record.entry.provider === providerId)?.entry.status ===
                "error",
            },
          );
          return this.emit({
            type: "provider.claude.upgrade_account.response",
            payload: {
              requestId: msg.requestId,
              providerId: account.providerId,
              name: account.name,
            },
          });
        });
      case "provider.account.create.request":
        return this.handleGenericAccountCreateRequest(msg);
      default:
        return undefined;
    }
  }

  private async handleGenericAccountCreateRequest(
    msg: Extract<SessionInboundMessage, { type: "provider.account.create.request" }>,
  ): Promise<void> {
    const baseProvider = this.providerSnapshotManager.getProviderDefinition?.(msg.baseProviderId);
    if (!baseProvider?.accountSupport || baseProvider.derivedFromProviderId !== null) {
      throw new AccountCreationError(
        `Provider '${msg.baseProviderId}' does not support additional accounts.`,
      );
    }
    const created = await createGenericAccount({
      paseoHome: this.paseoHome,
      store: this.daemonConfigStore,
      baseProviderId: msg.baseProviderId,
      creationId: msg.creationId,
      name: msg.name,
      ...(msg.options !== undefined ? { options: msg.options } : {}),
      accountSupport: baseProvider.accountSupport,
    });
    this.emit({
      type: "provider.account.create.response",
      payload: {
        requestId: msg.requestId,
        providerId: created.providerId,
        name: created.name,
      },
    });
  }

  private dispatchOriginAdmissionMessage(msg: SessionInboundMessage): Promise<void> | undefined {
    switch (msg.type) {
      case "daemon.config.get_origin_admission.request":
        this.daemonSession.handleOriginAdmissionInspectRequest(msg);
        return Promise.resolve();
      case "daemon.config.admit_origin.request":
        this.daemonSession.handleOriginAdmissionRequest(msg);
        return Promise.resolve();
      default:
        return undefined;
    }
  }

  private dispatchAgentConfigMessage(
    msg: SessionInboundMessage,
    source?: object,
  ): Promise<void> | undefined {
    switch (msg.type) {
      case "set_agent_mode_request":
        return this.agentConfigSession.handleSetAgentModeRequest(msg);
      case "set_agent_model_request":
        return this.agentConfigSession.handleSetAgentModelRequest(msg);
      case "set_agent_feature_request":
        return this.agentConfigSession.handleSetAgentFeatureRequest(msg);
      case "set_agent_thinking_request":
        return this.agentConfigSession.handleSetAgentThinkingRequest(msg);
      case "agent.config.apply.request":
        return this.agentConfigSession.handleAgentConfigApplyRequest(msg);
      case "get_daemon_config_request":
        this.emit({
          type: "get_daemon_config_response",
          payload: { requestId: msg.requestId, config: this.daemonConfigStore.get() },
        });
        return undefined;
      case "daemon.get_status.request":
        return this.daemonSession.handleGetStatusRequest(msg);
      case "daemon.get_pairing_offer.request":
        return this.daemonSession.handleGetPairingOfferRequest(msg);
      case "daemon.config.reload.request":
        return this.daemonSession.handleConfigReloadRequest(msg);
      case "hub.management.daemon.connect.request":
      case "hub.management.daemon.get_status.request":
      case "hub.management.daemon.disconnect.request":
      case "hub.management.daemon.permissions.update.request":
        return this.daemonSession.handleHubRelationshipRequest(msg);
      case "diagnostics.request":
        return this.daemonSession.handleDiagnosticsRequest(msg);
      case "daemon.update.request":
        return this.daemonSession.handleUpdateRequest(msg);
      case "set_daemon_config_request":
        return this.setDaemonConfig(msg, source);
      case "read_project_config_request":
        return this.projectConfigSession.handleReadProjectConfigRequest(msg);
      case "write_project_config_request":
        return this.projectConfigSession.handleWriteProjectConfigRequest(msg);
      default:
        return this.dispatchOriginAdmissionMessage(msg) ?? this.dispatchAccountCreationMessage(msg);
    }
  }

  // eslint-disable-next-line complexity
  private dispatchCheckoutMessage(msg: SessionInboundMessage): Promise<void> | undefined {
    switch (msg.type) {
      case "checkout_status_request":
        return this.checkoutSession.handleStatusRequest(msg);
      case "checkout.commits.list.request":
        return this.checkoutSession.handleCommitsListRequest(msg);
      case "checkout.commits.file_diff.request":
        return this.checkoutSession.handleCommitFileDiffRequest(msg, this.delivery.requestSignal);
      case "validate_branch_request":
        return this.checkoutSession.handleValidateBranchRequest(msg);
      case "branch_suggestions_request":
        return this.checkoutSession.handleBranchSuggestionsRequest(msg);
      case "project.directory.browse.request":
        return this.handleProjectDirectoryBrowseRequest(msg);
      case "directory_suggestions_request":
        return this.handleDirectorySuggestionsRequest(msg);
      case "checkout.diff.get.request":
        return this.checkoutSession.handleReadDiffRequest(msg);
      case "subscribe_checkout_diff_request":
        return this.checkoutSession.handleSubscribeDiffRequest(msg, this.delivery);
      case "unsubscribe_checkout_diff_request":
        return this.checkoutSession.handleUnsubscribeDiffRequest(msg, this.delivery);
      case "checkout_switch_branch_request":
        return this.checkoutSession.handleCheckoutSwitchBranchRequest(msg);
      case "checkout.rename_branch.request":
        return this.checkoutSession.handleCheckoutRenameBranchRequest(msg);
      case "checkout_commit_request":
        return this.checkoutSession.handleCheckoutCommitRequest(msg);
      case "checkout_merge_request":
        return this.checkoutSession.handleCheckoutMergeRequest(msg);
      case "checkout_merge_from_base_request":
        return this.checkoutSession.handleCheckoutMergeFromBaseRequest(msg);
      case "checkout_pull_request":
        return this.checkoutSession.handleCheckoutPullRequest(msg);
      case "checkout_push_request":
        return this.checkoutSession.handleCheckoutPushRequest(msg);
      case "checkout.refresh.request":
        return this.checkoutSession.handleRefreshRequest(msg);
      case "checkout.discard_changes.request":
        return this.checkoutSession.handleCheckoutDiscardChangesRequest(msg);
      case "checkout_pr_create_request":
        return this.checkoutSession.handleCheckoutPrCreateRequest(msg);
      case "checkout_pr_merge_request":
        return this.checkoutSession.handleCheckoutPrMergeRequest(msg);
      case "checkout.forge.set_auto_merge.request":
      case "checkout.github.set_auto_merge.request":
        return this.checkoutSession.handleCheckoutForgeSetAutoMergeRequest(msg);
      case "checkout.forge.get_check_details.request":
      case "checkout.github.get_check_details.request":
        return this.checkoutSession.handleCheckoutForgeGetCheckDetailsRequest(msg);
      case "checkout_pr_status_request":
        return this.checkoutSession.handleCheckoutPrStatusRequest(msg);
      case "pull_request_timeline_request":
        return this.checkoutSession.handlePullRequestTimelineRequest(msg);
      case "forge.search.request":
      case "github_search_request":
        return this.checkoutSession.handleForgeSearchRequest(msg);
      case "stash_save_request":
        return this.checkoutSession.handleStashSaveRequest(msg);
      case "stash_pop_request":
        return this.checkoutSession.handleStashPopRequest(msg);
      case "stash_list_request":
        return this.checkoutSession.handleStashListRequest(msg);
      default:
        return undefined;
    }
  }

  // eslint-disable-next-line complexity -- one case per workspace and project request type.
  private dispatchWorkspaceAndProjectMessage(
    msg: SessionInboundMessage,
  ): Promise<void> | undefined {
    switch (msg.type) {
      case "fetch_workspaces_request":
        return this.handleFetchWorkspacesRequest(msg);
      case "project.list.request":
        return this.handleProjectListRequest(msg);
      case "project.suggestions.request":
        return this.handleProjectSuggestionsRequest(msg);
      case "paseo_worktree_list_request":
        return this.handlePaseoWorktreeListRequest(msg);
      case "paseo_worktree_archive_request":
        return this.handlePaseoWorktreeArchiveRequest(msg);
      case "create_paseo_worktree_request":
        return this.handleCreatePaseoWorktreeRequest(msg);
      // COMPAT(desktopEditorBridge): added in v0.1.88, remove after 2026-12-03 once old clients no longer call daemon editor RPCs.
      case "list_available_editors_request":
        return this.handleLegacyListAvailableEditorsRequest(msg);
      case "open_in_editor_request":
        return this.handleLegacyOpenInEditorRequest(msg);
      case "open_project_request":
        return this.handleOpenProjectRequest(msg);
      case "project.add.request":
        return this.handleProjectAddRequest(msg);
      case "project.create_directory.request":
        return this.handleProjectCreateDirectoryRequest(msg);
      case "workspace.github.search_repositories.request":
        return this.handleWorkspaceGithubSearchRepositoriesRequest(msg);
      case "project.github.clone.request":
        return this.handleProjectGithubCloneRequest(msg);
      case "archive_workspace_request":
        return this.handleArchiveWorkspaceRequest(msg);
      case "project.remove.request":
        return this.handleProjectRemoveRequest(msg);
      case "project.color.set.request":
        return this.handleProjectColorSetRequest(msg.projectId, msg.color, msg.requestId);
      case "workspace.title.suggest.request":
        return this.handleWorkspaceTitleSuggestRequest(msg);
      case "workspace.match.suggest.request":
        return this.handleWorkspaceMatchSuggestRequest(msg);
      case "agent.title.suggest.request":
        return this.handleAgentTitleSuggestRequest(msg);
      case "workspace.title.set.request":
        return this.handleWorkspaceTitleSetRequest(msg.workspaceId, msg.title, msg.requestId);
      case "workspace.project.set.request":
        return this.handleWorkspaceProjectSetRequest(msg);
      case "project.sync.list.request":
        return this.handleProjectSyncListRequest(msg.requestId);
      case "project.sync.apply.request":
        return this.handleProjectSyncApplyRequest(msg);
      case "workspace.lifecycle.set.request":
        return this.handleWorkspaceLifecycleSetRequest(msg);
      case "workspace.pin.set.request":
        return this.handleWorkspacePinSetRequest(msg.workspaceId, msg.pinned, msg.requestId);
      default:
        return undefined;
    }
  }

  private dispatchWorkspaceSetupMessage(msg: SessionInboundMessage): Promise<void> | undefined {
    if (msg.type === "workspace_setup_status_request") {
      return this.handleWorkspaceSetupStatusRequest(msg);
    }
    if (msg.type === "workspace.setup.run.request") {
      return this.handleWorkspaceSetupRunRequest(msg);
    }
    return undefined;
  }

  private dispatchWorkspaceLabelMessage(msg: SessionInboundMessage): Promise<void> | undefined {
    switch (msg.type) {
      case "workspace.label.list.request":
        return this.handleWorkspaceLabelList(msg);
      case "workspace.label.assignment.set.request":
        return this.handleWorkspaceLabelAssignment(msg);
      case "workspace.label.update.request":
        return this.handleWorkspaceLabelUpdate(msg);
      case "workspace.label.delete.request":
        return this.handleWorkspaceLabelDelete(msg);
      case "workspace.label.delete.inspect.request":
        return this.handleWorkspaceLabelDeleteInspection(msg);
      case "workspace.archive.inspect.request":
        return this.handleWorkspaceArchiveInspection(msg);
      default:
        return undefined;
    }
  }

  private dispatchWorkspaceFileMessage(
    msg: SessionInboundMessage,
    source?: object,
  ): Promise<void> | undefined {
    switch (msg.type) {
      case "file_explorer_request":
        return this.workspaceFilesSession.handleFileExplorerRequest(msg, source);
      case "fs.file.subscribe.request":
        return this.workspaceFilesSession.handleFileSubscribeRequest(msg, this.delivery);
      case "fs.file.unsubscribe.request":
        return this.workspaceFilesSession.handleFileUnsubscribeRequest(msg, this.delivery);
      case "fs.file.write.request":
        return this.workspaceFilesSession.handleFileWriteRequest(msg);
      case "fs.entry.create.request":
        return this.workspaceFilesSession.handleFileEntryCreateRequest(msg);
      case "fs.entry.rename.request":
        return this.workspaceFilesSession.handleFileEntryRenameRequest(msg);
      case "fs.entry.duplicate.request":
        return this.workspaceFilesSession.handleFileEntryDuplicateRequest(msg);
      case "fs.entry.delete.request":
        return this.workspaceFilesSession.handleFileEntryDeleteRequest(msg);
      case "project_icon_request":
        return this.workspaceFilesSession.handleProjectIconRequest(msg);
      case "project.icon.get.request":
        return this.handleProjectIconGetRequest(msg.projectId, msg.requestId);
      case "file_download_token_request":
        return this.workspaceFilesSession.handleFileDownloadTokenRequest(msg);
      case "file.upload.request":
        this.workspaceFilesSession.handleFileUploadRequest(msg, this.delivery);
        return undefined;
      default:
        return undefined;
    }
  }

  private dispatchWorkspaceStateMessage(msg: SessionInboundMessage): Promise<void> | undefined {
    switch (msg.type) {
      case "workspace.recovery.inspect.request":
        return this.handleWorkspaceRecoveryInspectRequest(msg);
      case "workspace.recovery.restore.request":
        return this.handleWorkspaceRecoveryRestoreRequest(msg);
      case "workspace.clear_attention.request":
        return this.handleWorkspaceClearAttentionRequest(msg);
      case "workspace.mark_unread.request":
        return this.handleWorkspaceMarkUnreadRequest(msg);
      default:
        return undefined;
    }
  }

  private async handleProviderRemoval(
    msg: Extract<
      SessionInboundMessage,
      { type: "provider.connection.preview_remove.request" | "provider.connection.remove.request" }
    >,
  ): Promise<void> {
    if (msg.type === "provider.connection.remove.request") {
      const admission = await this.daemonConfigStore.readInstallationSettingsAuthority();
      if (admission) assertInstallationProviderRemoval(msg.providerId, admission);
    }
    if (!this.providerSnapshotManager.hasProvider(msg.providerId)) {
      throw new ProviderRemovalError(
        "This provider was already removed. Refresh the provider list.",
      );
    }
    const providers = this.daemonConfigStore.get().providers;
    const configured = providers[msg.providerId] ?? {
      label: this.providerSnapshotManager.getProviderLabel(msg.providerId),
    };
    const input = {
      paseoHome: this.paseoHome,
      providers: { ...providers, [msg.providerId]: configured },
      providerId: msg.providerId,
      ...defaultProviderAccountHomes(),
    };
    const previewPlan = planProviderRemoval(input);
    this.assertProviderCanBeRemoved(msg.providerId);
    if (msg.type === "provider.connection.preview_remove.request") {
      this.emit({
        type: "provider.connection.preview_remove.response",
        payload: { requestId: msg.requestId, plan: previewPlan },
      });
    } else {
      // Sign a full sign-in Claude account out first; its grant can outlive the directory.
      let warning: string | null | undefined = await signOutClaudeFullSignIn(input, msg.revision);
      if (warning) {
        this.sessionLogger.warn(
          { providerId: msg.providerId },
          "Claude sign-out failed during account removal",
        );
      } else {
        warning = await this.signOutGenericManagedAccount(
          input,
          msg.providerId,
          providers[msg.providerId],
          msg.revision,
        );
        if (warning) {
          this.sessionLogger.warn(
            { providerId: msg.providerId },
            "Generic account sign-out failed during account removal",
          );
        }
      }
      const plan = deleteManagedProviderCredentials(input, msg.revision);
      await this.daemonConfigStore.patchFromClient(
        this.daemonConfigStore.get().sharedProviderPreferences?.installation ||
          this.providerSnapshotManager.isPluginProvider(msg.providerId)
          ? { providers: { [msg.providerId]: { removed: true, enabled: false } } }
          : { removeProviders: [msg.providerId] },
      );
      this.emit({
        type: "provider.connection.remove.response",
        payload: { requestId: msg.requestId, plan, ...(warning ? { warning } : {}) },
      });
    }
  }

  private resolveGenericSignOutAccountDir(
    providerId: string,
    baseProviderId: string,
    configured: { env?: Record<string, string> } | undefined,
    definition: ReturnType<NonNullable<ProviderSnapshotManager["getProviderDefinition"]>>,
  ): string {
    const configuredHome =
      configured?.env?.HOME?.trim() ||
      definition?.configuration?.runtimeSettings?.env?.HOME?.trim();
    return configuredHome
      ? resolve(configuredHome)
      : join(this.paseoHome, `${baseProviderId}-accounts`, providerId);
  }

  private resolveGenericSignOutTarget(
    providerId: string,
    baseProviderId: string,
    configured: { command?: string[]; env?: Record<string, string> } | undefined,
    definition: ReturnType<NonNullable<ProviderSnapshotManager["getProviderDefinition"]>>,
  ) {
    const baseDefinition = this.providerSnapshotManager.getProviderDefinition?.(baseProviderId);
    const accountSupport = baseDefinition?.accountSupport ?? definition?.accountSupport;
    if (!accountSupport?.signOut) {
      return undefined;
    }
    return {
      accountSupport,
      accountDir: this.resolveGenericSignOutAccountDir(
        providerId,
        baseProviderId,
        configured,
        definition,
      ),
      runtimeSettings: definition?.configuration?.runtimeSettings,
      defaultCommand: baseDefinition?.defaultCommand ?? definition?.defaultCommand,
    };
  }

  private async signOutGenericManagedAccount(
    input: Parameters<typeof planProviderRemoval>[0],
    providerId: string,
    configured: { extends?: string; command?: string[]; env?: Record<string, string> } | undefined,
    expectedRevision: string,
  ): Promise<string | undefined> {
    const definition = this.providerSnapshotManager.getProviderDefinition?.(providerId);
    const baseProviderId = configured?.extends ?? definition?.derivedFromProviderId;
    if (
      !baseProviderId ||
      baseProviderId === "claude" ||
      baseProviderId === "codex" ||
      baseProviderId === "acp"
    ) {
      return undefined;
    }
    const plan = planProviderRemoval(input);
    if (plan.revision !== expectedRevision || plan.credentials !== "managed") {
      return undefined;
    }
    const target = this.resolveGenericSignOutTarget(
      providerId,
      baseProviderId,
      configured,
      definition,
    );
    if (!target) {
      return undefined;
    }
    const launch = await this.resolveGenericAccountLaunch(
      baseProviderId,
      configured,
      target.runtimeSettings,
      target.defaultCommand,
    );
    return await signOutGenericAccount({
      accountSupport: target.accountSupport,
      launch,
      accountDir: target.accountDir,
    });
  }

  private async resolveGenericAccountLaunch(
    baseProviderId: string,
    configured: { command?: string[]; env?: Record<string, string> } | undefined,
    definitionRuntimeSettings: ProviderRuntimeSettings | undefined,
    defaultCommand?: readonly [string, ...string[]],
  ): Promise<ProviderLaunch> {
    const runtimeSettings: ProviderRuntimeSettings | undefined =
      definitionRuntimeSettings ??
      (configured
        ? {
            ...(configured.command?.length
              ? {
                  command: {
                    mode: "replace" as const,
                    argv: configured.command as [string, ...string[]],
                  },
                }
              : {}),
            ...(configured.env ? { env: configured.env } : {}),
          }
        : undefined);
    const env = createProviderEnv({ runtimeSettings });
    const defaultBinary = defaultCommand?.[0] ?? baseProviderId;
    const defaultArgs = defaultCommand ? defaultCommand.slice(1) : [];
    try {
      const launch = await resolveProviderLaunch({
        commandConfig:
          runtimeSettings?.command ??
          (defaultCommand
            ? { mode: "replace", argv: [...defaultCommand] as [string, ...string[]] }
            : undefined),
        defaultBinary,
        env,
        includeFallbackDirs: runtimeSettings?.env?.PATH === undefined,
      });
      const available = await checkProviderLaunchAvailable(launch);
      return {
        command: available.resolvedPath ?? launch.command,
        args: launch.args,
        env,
      };
    } catch {
      return { command: defaultBinary, args: defaultArgs, env };
    }
  }

  private dispatchProviderMessage(msg: SessionInboundMessage): Promise<void> | undefined {
    switch (msg.type) {
      case "provider.connection.preview_remove.request":
      case "provider.connection.remove.request":
        return this.handleProviderRemoval(msg);
      case "list_provider_models_request":
        return this.providerCatalogSession.handleListProviderModelsRequest(msg);
      case "list_provider_modes_request":
        return this.providerCatalogSession.handleListProviderModesRequest(msg);
      case "list_provider_features_request":
        return this.providerCatalogSession.handleListProviderFeaturesRequest(msg);
      case "list_available_providers_request":
        return this.providerCatalogSession.handleListAvailableProvidersRequest(msg);
      case "get_providers_snapshot_request":
        return this.providerCatalogSession.handleGetProvidersSnapshotRequest(msg);
      case "refresh_providers_snapshot_request":
        return this.providerCatalogSession.handleRefreshProvidersSnapshotRequest(msg);
      case "provider_diagnostic_request":
        return this.providerCatalogSession.handleProviderDiagnosticRequest(msg);
      case "provider.usage.list.request":
        return this.providerCatalogSession.handleProviderUsageListRequest(msg);
      case "provider.quota.get_observation.request":
        return this.providerCatalogSession.handleProviderQuotaObservationRequest(msg);
      case "usage.list_reports.request":
        return this.usageSession.handleListReports(msg);
      case "usage.account_order.status.request":
        return this.usageSession.handleAccountOrderStatus(msg);
      default:
        return this.dispatchProviderAccountMessage(msg);
    }
  }

  private dispatchProviderAccountMessage(msg: SessionInboundMessage): Promise<void> | undefined {
    switch (msg.type) {
      case "provider.login.read.request":
      case "provider.login.start.request":
      case "provider.login.cancel.request":
      case "provider.login.submit_code.request":
        return this.providerCatalogSession.handleProviderLoginRequest(msg);
      case "provider.reset.read.request":
      case "provider.reset.prepare.request":
      case "provider.reset.confirm.request":
        return this.providerCatalogSession.handleProviderResetRequest(msg);
      case "provider.gateway.test.request":
        return answerGatewayTest(msg).then((response) => {
          // A confirmed owner Test reopens a cached rejection of the same key.
          if (response.payload.outcome === "ok")
            this.providerSnapshotManager.gatewayKeyAccepted({
              key: msg.key,
              address: msg.address,
              plainHttp: msg.plainHttp === true,
            });
          this.emit(response);
          return undefined;
        });
      default:
        return undefined;
    }
  }

  private dispatchTerminalMessage(
    msg: SessionInboundMessage,
    source?: object,
  ): Promise<void> | undefined {
    switch (msg.type) {
      case "start_workspace_script_request":
        return this.handleStartWorkspaceScriptRequest(msg);
      case "workspace.script.list.request":
        return this.handleWorkspaceScriptListRequest(msg);
      case "workspace.shared_files.list.request":
        return this.handleWorkspaceSharedFilesListRequest(msg);
      case "workspace.script.start.request":
        return this.handleWorkspaceScriptStartRequest(msg);
      case "workspace.script.stop.request":
        return this.handleWorkspaceScriptStopRequest(msg);
      case "workspace.script.restart_preview.request":
        return this.handleWorkspaceScriptRestartPreviewRequest(msg, source);
      case "agent.owner_command.run.request":
        return this.handleOwnerCommandRunRequest(msg, source);
      case "agent.owner_command.cancel.request":
        return this.handleOwnerCommandCancelRequest(msg, source);
      default:
        return this.terminalController.dispatch(msg, this.delivery);
    }
  }

  private dispatchScheduleMessage(msg: SessionInboundMessage): Promise<void> | undefined {
    switch (msg.type) {
      case "schedule/create":
        return this.scheduleSession.handleScheduleCreateRequest(msg);
      case "schedule/list":
        return this.scheduleSession.handleScheduleListRequest(msg);
      case "schedule/inspect":
        return this.scheduleSession.handleScheduleInspectRequest(msg);
      case "schedule/logs":
        return this.scheduleSession.handleScheduleLogsRequest(msg);
      case "schedule/pause":
        return this.scheduleSession.handleSchedulePauseRequest(msg);
      case "schedule/resume":
        return this.scheduleSession.handleScheduleResumeRequest(msg);
      case "schedule/delete":
        return this.scheduleSession.handleScheduleDeleteRequest(msg);
      case "schedule/run-once":
        return this.scheduleSession.handleScheduleRunOnceRequest(msg);
      case "schedule/update":
        return this.scheduleSession.handleScheduleUpdateRequest(msg);
      default:
        return undefined;
    }
  }

  private dispatchGraphRunMessage(msg: SessionInboundMessage): Promise<void> | undefined {
    switch (msg.type) {
      case "graph.run.list.request":
      case "graph.run.get.request":
      case "graph.run.stop.request":
        return this.graphRunSession.handle(msg);
      case "graph.list.request":
      case "graph.get.request":
      case "graph.check.request":
      case "graph.save.request":
      case "graph.get_statistics.request":
        return this.savedGraphSession.handle(msg);
      case "graph.practice.get.request":
      case "graph.practice.set.request":
        return this.graphPracticeSession.handle(msg);
      case "worktree.storage.report.request":
      case "worktree.storage.remove.request":
        return this.worktreeStorageSession.handle(msg);
      default:
        return undefined;
    }
  }

  private dispatchBootstrapMessage(msg: SessionInboundMessage): Promise<void> | undefined {
    switch (msg.type) {
      case "installation.claimed_recovery.list_requests.request":
      case "installation.claimed_recovery.prepare.request":
      case "installation.claimed_recovery.decide.request":
        return handleClaimedRecoveryReview(msg, this.coordinatorBootstrap?.claimedRecovery).then(
          (reply) => {
            this.emit(reply);
            return undefined;
          },
        );
      case "installation.bootstrap_recovery.list_requests.request":
      case "installation.bootstrap_recovery.prepare.request":
      case "installation.bootstrap_recovery.decide.request":
        return handlePreclaimRecoveryReview(msg, this.coordinatorBootstrap?.preclaimRecovery).then(
          (reply) => {
            this.emit(reply);
            return undefined;
          },
        );
      case "installation.bootstrap.list_requests.request":
      case "installation.bootstrap.prepare.request":
      case "installation.bootstrap.decide.request":
      case "installation.bootstrap.reconcile_automatic.request":
        return handleBootstrapReview(msg, this.coordinatorBootstrap).then((reply) => {
          this.emit(reply);
          return undefined;
        });
      default:
        return undefined;
    }
  }

  private async dispatchQuestionMessage(msg: SessionInboundMessage): Promise<void> {
    switch (msg.type) {
      case "agent.questions.answer.request":
        return this.handleQuestionAnswerRequest(msg);
      case "agent.questions.withdraw.request":
        return this.handleQuestionWithdrawRequest(msg);
      case "agent.questions.set_postponed.request":
        return this.handleQuestionSetPostponedRequest(msg);
      default:
        return this.dispatchBootstrapMessage(msg);
    }
  }

  private async dispatchMiscMessage(msg: SessionInboundMessage, source?: object): Promise<void> {
    switch (msg.type) {
      case "agent.queue.attachment.get.request":
        return this.handleQueueAttachmentRequest(msg);
      case "agent.queue.read.request":
      case "agent.queue.mutate.request":
      case "agent.queue.subscribe.request":
        return this.handleMessageQueueRequest(msg);
      case "agent.checklist.get.request":
      case "agent.checklist.mutate.request":
        return this.handleChecklistRequest(msg);
      case "previews.list.request":
      case "previews.action.request":
        return this.handlePreviewsRequest(msg, source);
      case "agent.goal.get.request":
      case "agent.goal.set.request":
      case "agent.goal.clear.request":
        return this.handleAgentGoalRequest(msg);
      case "agent.context.get_breakdown.request":
        return this.handleAgentContextBreakdownRequest(msg);
      case "heavy_jobs.get_status.request":
        return this.handleHeavyJobStatusRequest(msg);
      case "agent.usage_limit.set_resume.request":
        return this.handleAgentUsageLimitResumeRequest(msg);
      case "list_commands_request":
        await this.handleListCommandsRequest(msg);
        return;
      case "register_push_token":
        this.handleRegisterPushToken(msg.token);
        return;
      case "push.unregister.request":
        this.handlePushUnregisterRequest(msg);
        return;
      default:
        return this.dispatchQuestionMessage(msg);
    }
  }

  /**
   * Whether this socket may add or remove a browser push subscription. A subscriber receives the
   * text of every question, so only the owner's app, admitted with the daemon password on a
   * direct connection, qualifies: the same facts as canMutateExecutionNodes, all but `routed`
   * taken from transport admission. Like that gate it is a fence on a passworded Host until
   * #525: a process running as the daemon's OS user can read the password file.
   */
  canManageWebPush(source: object | undefined): boolean {
    return (
      this.webPush !== undefined &&
      isOwnerAppClient(this.clientTypeFor(source)) &&
      this.principalId === "owner" &&
      this.credentialFor(source) === "password" &&
      this.hostLinkFor(source) === null &&
      !this.routedFor(source)
    );
  }

  public getClientId(): string {
    return this.clientId;
  }

  private handlePushWebSubscribeRequest(
    msg: Extract<SessionInboundMessage, { type: "push.web.subscribe.request" }>,
    source: object | undefined,
  ): void {
    const refusalCode =
      this.webPush && this.canManageWebPush(source)
        ? this.webPush.subscribe({
            endpoint: msg.endpoint,
            keys: msg.keys,
            clientId: this.clientId,
          })
        : "owner_app_only";
    this.emit({
      type: "push.web.subscribe.response",
      payload: {
        requestId: msg.requestId,
        accepted: refusalCode === null,
        ...(refusalCode ? { refusalCode } : {}),
      },
    });
  }

  private handlePushWebUnsubscribeRequest(
    msg: Extract<SessionInboundMessage, { type: "push.web.unsubscribe.request" }>,
    source: object | undefined,
  ): void {
    const allowed = this.canManageWebPush(source);
    if (allowed) this.webPush?.unsubscribe(msg.endpoint);
    this.emit({
      type: "push.web.unsubscribe.response",
      payload: {
        requestId: msg.requestId,
        accepted: allowed,
        ...(allowed ? {} : { refusalCode: "owner_app_only" }),
      },
    });
  }

  private handlePushUnregisterRequest(
    msg: Extract<SessionInboundMessage, { type: "push.unregister.request" }>,
  ): void {
    this.pushNotifications.revoke(msg.token);
    if (this.currentClientMetadata().pushToken?.trim() === msg.token.trim()) {
      this.currentClientMetadata().pushToken = null;
    }
    this.emit({
      type: "push.unregister.response",
      payload: { requestId: msg.requestId },
    });
  }

  public resetPeakInflight(): void {
    this.peakInflightRequests = this.inflightRequests;
  }

  public getSessionId(): string {
    return this.sessionId;
  }

  public async handleBinaryFrame(binaryFrame: BinaryFrame, source: object): Promise<void> {
    // No operation open to a sharing principal has a binary form.
    if (this.sharingRestricted) return;
    if (binaryFrame.kind === "host_route") {
      this.connectedHostSession?.binary(binaryFrame.frame, source);
      return;
    }
    if (binaryFrame.kind === "plugin") {
      const frame = binaryFrame.frame;
      // The binary form of plugin.rpc.invoke.request; it authorizes and replies like the JSON form.
      if (frame.opcode !== PluginFrameOpcode.Input) return;
      await this.handleMessage(
        {
          type: "plugin.rpc.invoke.request",
          requestId: frame.requestId,
          pluginId: frame.pluginId,
          method: frame.method,
          input: frame.payload,
        },
        source,
      );
      return;
    }
    if (
      binaryFrame.kind === "file_transfer" &&
      binaryFrame.frame.opcode === FileTransferOpcode.FileCancel
    ) {
      if (!this.authorization.allowsPermission("workspace.read")) {
        return;
      }
      await this.workspaceFilesSession.handleFileTransferFrame(binaryFrame.frame, source);
      return;
    }
    if (!this.authorization.allowsPermission("workspace.write")) {
      return;
    }
    if (binaryFrame.kind === "file_transfer") {
      await this.workspaceFilesSession.handleFileTransferFrame(binaryFrame.frame, source);
      return;
    }
    this.terminalController.handleBinaryFrame(binaryFrame.frame, source);
  }

  private async handleRestartContinuation(input: {
    requestId: string;
    restartDrainId?: string;
    idleMode?: "inspect" | "restart" | "drain" | "cancel-drain" | "stop-drain";
    heldRestart?: HeldRestart;
    restartContinuation: "capture" | "ready" | "cancelled";
  }): Promise<void> {
    const { requestId, restartDrainId, idleMode, heldRestart, restartContinuation } = input;
    const expectedMode = restartContinuation === "capture" ? "drain" : "cancel-drain";
    if (!restartDrainId || idleMode !== expectedMode || heldRestart)
      throw new Error("Restart continuation requires its exact request and control mode");
    let accepted = true;
    if (restartContinuation === "capture")
      await this.agentManager.captureRestartContinuation(restartDrainId);
    else
      accepted = await this.agentManager.releaseRestartContinuation(
        restartDrainId,
        restartContinuation,
      );
    this.emit({
      type: "status",
      payload: {
        status: "restart_requested",
        requestId,
        clientId: this.clientId,
        accepted,
        impact: this.agentManager.getRestartImpact(),
      },
    });
  }

  private async handleRestartServerRequest(
    requestId: string,
    reason?: string,
    idleMode?: "inspect" | "restart" | "drain" | "cancel-drain" | "stop-drain",
    restartDrainId?: string,
    heldRestart?: HeldRestart,
    restartContinuation?: "capture" | "ready" | "cancelled",
    options: { keepTerminals: boolean; stopAt?: number } = { keepTerminals: true },
  ): Promise<void> {
    if (restartContinuation) {
      await this.handleRestartContinuation({
        requestId,
        restartDrainId,
        idleMode,
        heldRestart,
        restartContinuation,
      });
      return;
    }
    if (heldRestart) {
      if (idleMode !== "restart" || restartDrainId !== heldRestart.requestId)
        throw new Error("Acknowledged restart requires the exact held request");
      await this.handleHeldIdleRestart(requestId, heldRestart);
      return;
    }
    if (idleMode === "drain" || idleMode === "cancel-drain" || idleMode === "stop-drain") {
      if (!restartDrainId) throw new Error("Restart hold requires the approved request identity");
      let accepted: boolean;
      if (idleMode === "drain")
        accepted = this.agentManager.beginRestartDrain(restartDrainId, options.stopAt);
      // Not a general interrupt: only the hold this daemon already keeps, announced with a stop
      // time that has passed, is stopped. Anything else is refused inside.
      else if (idleMode === "stop-drain")
        accepted = await this.agentManager.stopRestartDrainTurns(restartDrainId);
      else accepted = this.agentManager.cancelRestartDrain(restartDrainId);
      this.emit({
        type: "status",
        payload: {
          status: "restart_requested",
          requestId,
          clientId: this.clientId,
          accepted,
          impact: this.agentManager.getRestartImpact(),
        },
      });
      return;
    }
    if (idleMode) {
      if (idleMode === "restart" && this.agentManager.isRestartDraining())
        await this.agentManager.checkpointRestartDrain();
      const impact = this.agentManager.getRestartImpact();
      const accepted = idleMode === "restart" && this.agentManager.prepareIdleRestart();
      if (!accepted) {
        this.emit({
          type: "status",
          payload: {
            status: "restart_requested",
            requestId,
            clientId: this.clientId,
            accepted: false,
            impact,
          },
        });
        return;
      }
    }
    const lifecycleReason = normalizeClientRestartRpcReason(reason);
    const payload: { status: string } & Record<string, unknown> = {
      status: "restart_requested",
      ...(idleMode ? { accepted: true } : {}),
      clientId: this.clientId,
    };
    if (reason && reason.trim().length > 0) {
      payload.reason = reason;
    }
    payload.requestId = requestId;

    this.sessionLogger.warn(
      { reason: lifecycleReason, keepTerminals: options.keepTerminals },
      "Restart requested via websocket",
    );
    this.emit({
      type: "status",
      payload,
    });

    this.emitLifecycleIntent({
      type: "restart",
      clientId: this.clientId,
      requestId,
      reason: lifecycleReason,
      keepTerminals: options.keepTerminals,
    });
  }

  private async handleHeldIdleRestart(requestId: string, input: HeldRestart): Promise<void> {
    const held = { ...input };
    const bridge = this.maintenanceRestart;
    if (!bridge?.supported()) throw new Error("Running supervisor lacks held restart support");
    const impact = this.agentManager.getRestartImpact();
    if (impact.workerPid !== held.workerPid || impact.workerInstanceId !== held.workerInstanceId)
      throw new Error("Held restart names a different worker lifetime");
    await this.agentManager.checkpointRestartDrain({
      requestId: held.requestId,
      terminateAt: held.terminateAt,
    });
    if (!bridge.supported() || !this.agentManager.prepareHeldIdleRestart(held))
      throw new Error("Exact held worker is no longer ready for restart");
    const accepted = await bridge.request({
      requestId: held.requestId,
      generation: held.generation,
      workerPid: held.workerPid,
      terminateAt: held.terminateAt,
    });
    if (
      accepted.accepted !== true ||
      accepted.requestId !== held.requestId ||
      accepted.generation !== held.generation ||
      accepted.workerPid !== held.workerPid ||
      accepted.terminateAt !== held.terminateAt
    )
      throw new Error("Supervisor acceptance differs from the reserved restart");
    this.emit({
      type: "status",
      payload: {
        status: "restart_requested",
        requestId,
        clientId: this.clientId,
        accepted: true,
        heldRestart: held,
      },
    });
  }

  private async handleShutdownServerRequest(
    requestId: string,
    options: { keepTerminals: boolean },
  ): Promise<void> {
    const reason = CLIENT_SHUTDOWN_RPC_REASON;
    this.sessionLogger.warn(
      { reason, keepTerminals: options.keepTerminals },
      "Shutdown requested via websocket",
    );
    this.emit({
      type: "status",
      payload: {
        status: "shutdown_requested",
        clientId: this.clientId,
        requestId,
      },
    });

    this.emitLifecycleIntent({
      type: "shutdown",
      clientId: this.clientId,
      requestId,
      reason,
      keepTerminals: options.keepTerminals,
    });
  }

  private emitLifecycleIntent(intent: SessionLifecycleIntent): void {
    if (!this.onLifecycleIntent) {
      return;
    }
    try {
      this.onLifecycleIntent(intent);
    } catch (error) {
      this.sessionLogger.error({ err: error, intent }, "Lifecycle intent handler failed");
    }
  }

  private async handleDeleteAgentRequest(agentId: string, requestId: string): Promise<void> {
    this.sessionLogger.info({ agentId }, `Deleting agent ${agentId} from registry`);

    const knownAgent =
      this.agentManager.getAgent(agentId) ?? (await this.agentStorage.get(agentId));

    const knownWorkspaceId = knownAgent?.workspaceId;

    // System workspace threads are the installation's maintenance history; archive
    // is refused there too, so deletion must not be the way around it.
    if (knownWorkspaceId) {
      const workspace = await this.workspaceRegistry.get(knownWorkspaceId);
      if (workspace) assertWorkspaceNotSystemManaged(workspace);
    }

    // Closed to new commands, then stopped, before the thread closes: its last entry is
    // written while the thread exists, and nothing can start in it from here on.
    const releaseCommands = knownAgent ? await this.ownerCommands?.closeThread(agentId) : undefined;

    try {
      // File-backed storage still needs an early delete fence before closeAgent().
      beginAgentDeleteIfSupported(this.agentStorage, agentId);

      try {
        await closeAgentCommand({ agentManager: this.agentManager }, agentId);
      } catch (error) {
        this.sessionLogger.warn(
          { err: error, agentId },
          `Failed to close agent ${agentId} during delete`,
        );
      }

      // Drain queued persistence from the just-closed agent before removing its
      // durable snapshot, otherwise an in-flight background write can recreate it.
      await this.agentManager.flush();

      try {
        await this.agentStorage.remove(agentId);
        await this.agentManager.deleteAgentState(agentId);
        if (knownAgent) await this.ownerCommands?.forgetThread(agentId);
        // Directory removal is daemon-wide; agent_deleted below stays a source-scoped RPC reply.
        if (knownAgent) this.agentManager.notifyAgentRemoved(knownAgent);
      } catch (error) {
        this.sessionLogger.error(
          { err: error, agentId },
          `Failed to fully delete agent ${agentId}`,
        );
      }
    } finally {
      releaseCommands?.();
    }

    this.emit({
      type: "agent_deleted",
      payload: {
        agentId,
        requestId,
      },
    });
  }

  private async handleArchiveAgentRequest(
    agentId: string,
    requestId: string,
    ifFinishedWorkerOf?: { serverId: string; agentId: string },
    refuseIfBusy = false,
    workerArchiveMode?: WorkerArchiveMode,
  ): Promise<void> {
    this.sessionLogger.info({ agentId }, `Archiving agent ${agentId}`);
    // Decided here, just before the archive, so work that started after the app asked (for
    // example during an Undo window) is never cancelled by it.
    const busy = refuseIfBusy ? await this.agentManager.archiveBusyRefusal(agentId) : null;
    const result = busy
      ? { refused: busy }
      : await this.archiveRequested(agentId, ifFinishedWorkerOf, workerArchiveMode);
    if ("refused" in result) {
      this.emit({
        type: "rpc_error",
        payload: {
          requestId,
          requestType: "archive_agent_request",
          code: archiveWorkerRefusalCode(result.refused),
          error: ARCHIVE_WORKER_REFUSAL_MESSAGES[result.refused],
        },
      });
      return;
    }
    if (ifFinishedWorkerOf)
      await this.emitArchivedAgentRecord(await this.agentStorage.get(agentId));
    this.emit({
      type: "agent_archived",
      payload: { agentId, archivedAt: result.archivedAt, requestId },
    });
  }

  private archiveRequested(
    agentId: string,
    ifFinishedWorkerOf?: { serverId: string; agentId: string },
    mode?: WorkerArchiveMode,
  ) {
    return ifFinishedWorkerOf
      ? this.agentManager.archiveAgent(agentId, {
          parent: ifFinishedWorkerOf,
          workerServerId: this.serverId ?? "",
          ...(mode ? { mode } : {}),
        })
      : this.archiveAgentForClose(agentId);
  }

  private async archiveAgentForClose(
    agentId: string,
  ): Promise<{ agentId: string; archivedAt: string }> {
    const { archivedAt, record: archivedRecord } = await archiveAgentCommand(
      {
        agentManager: this.agentManager,
        agentStorage: this.agentStorage,
        logger: this.sessionLogger,
      },
      agentId,
    );

    await this.emitArchivedAgentRecord(archivedRecord);
    return { agentId, archivedAt };
  }

  private async emitArchivedAgentRecord(record: StoredAgentRecord | null): Promise<void> {
    if (record && this.agentUpdates.hasSubscription()) {
      const payload = await this.agentUpdates.emitStoredRecord(record);
      if (payload.workspaceId) {
        await this.emitWorkspaceUpdateForWorkspaceId(payload.workspaceId);
      }
    }
  }

  /**
   * The owner's answer to a native session another program writes: copy it and continue here.
   * The copy is loaded before answering, so a failure shows on the button that asked for it.
   */
  private async handleContinueInNativeCopyRequest(
    msg: Extract<SessionInboundMessage, { type: "agent.native_session.continue_in_copy.request" }>,
  ): Promise<void> {
    const respond = (agentId: string, error: string | null) =>
      this.emit({
        type: "agent.native_session.continue_in_copy.response",
        payload: { requestId: msg.requestId, agentId, accepted: error === null, error },
      });
    if (this.isRestrictedPrincipal()) {
      // The same scope as an account switch or archive: refused to service principals only.
      respond(msg.agentId, "A service principal cannot continue a thread in a copy.");
      return;
    }
    const resolved = await this.resolveAgentIdentifier(msg.agentId);
    if (!resolved.ok) {
      respond(msg.agentId, resolved.error);
      return;
    }
    let releaseCommands: (() => void) | undefined;
    try {
      // Reserve admission before taking the lifecycle lock. An in-flight command needs the
      // runtime to finish its timeline write, which an archive can be waiting for.
      releaseCommands = this.ownerCommands?.reserveIdleThreadForNativeCopy(resolved.agentId);
      await this.agentManager.continueInNativeCopy(resolved.agentId, {
        expectedSessionId: msg.expectedSessionId,
      });
      await ensureAgentLoaded(resolved.agentId, {
        agentManager: this.agentManager,
        agentStorage: this.agentStorage,
        logger: this.sessionLogger,
      });
      respond(resolved.agentId, null);
    } catch (error) {
      this.sessionLogger.error(
        { err: error, agentId: resolved.agentId },
        "Failed to continue a thread in a native copy",
      );
      respond(
        resolved.agentId,
        findNativeSessionBusyError(error)?.message ?? errorToFriendlyMessage(error),
      );
    } finally {
      releaseCommands?.();
    }
  }

  private async handleDetachAgentRequest(agentId: string, requestId: string): Promise<void> {
    this.sessionLogger.info({ agentId, requestId }, "Detaching agent from parent");

    try {
      const result = await detachAgentCommand({ agentManager: this.agentManager }, agentId);
      const affectedWorkspaceIds = new Set<string>();

      if (!result.live) {
        const payload = await this.agentUpdates.emitStoredRecord(result.record);
        if (payload.workspaceId) {
          affectedWorkspaceIds.add(payload.workspaceId);
        }
      } else if (result.record.workspaceId) {
        affectedWorkspaceIds.add(result.record.workspaceId);
      }

      if (result.previousParentAgentId) {
        const rootWorkspaceId = await this.resolveDelegationRootWorkspaceId(
          result.previousParentAgentId,
        );
        if (rootWorkspaceId) {
          affectedWorkspaceIds.add(rootWorkspaceId);
        }
      }

      await this.emitWorkspaceUpdatesForWorkspaceIds(affectedWorkspaceIds);

      this.emit({
        type: "agent.detach.response",
        payload: {
          requestId,
          agentId,
          accepted: true,
          error: null,
          previousParentAgentId: result.previousParentAgentId,
          removedParentSubscription: result.removedParentSubscription,
        },
      });
    } catch (error) {
      const message = getErrorMessageOr(error, "Failed to detach agent");
      this.sessionLogger.error({ err: error, agentId, requestId }, "Failed to detach agent");
      this.emit({
        type: "agent.detach.response",
        payload: {
          requestId,
          agentId,
          accepted: false,
          error: message,
        },
      });
    }
  }

  private async handleAttachAgentRequest(
    msg: Extract<SessionInboundMessage, { type: "agent.attach.request" }>,
  ): Promise<void> {
    const { agentId, parentAgentId, requestId } = msg;
    this.sessionLogger.info({ agentId, parentAgentId, requestId }, "Attaching agent to parent");
    try {
      const result = await attachAgentCommand(
        { agentManager: this.agentManager, agentStorage: this.agentStorage },
        { agentId, parentAgentId, subscribe: msg.subscribe, serverId: this.serverId },
      );
      if (msg.subscribe && !result.subscribed)
        this.sessionLogger.warn(
          { agentId, parentAgentId, requestId },
          "Thread attached but its parent's finish watch was not restored",
        );
      // The same views a detach refreshes: the thread's workspace and its parent's root.
      const affectedWorkspaceIds = new Set<string>();
      if (!result.live) {
        const payload = await this.agentUpdates.emitStoredRecord(result.record);
        if (payload.workspaceId) affectedWorkspaceIds.add(payload.workspaceId);
      } else if (result.record.workspaceId) {
        affectedWorkspaceIds.add(result.record.workspaceId);
      }
      const rootWorkspaceId = await this.resolveDelegationRootWorkspaceId(parentAgentId);
      if (rootWorkspaceId) affectedWorkspaceIds.add(rootWorkspaceId);
      await this.emitWorkspaceUpdatesForWorkspaceIds(affectedWorkspaceIds);

      this.emit({
        type: "agent.attach.response",
        payload: { requestId, agentId, accepted: true, error: null },
      });
    } catch (error) {
      const refused = error instanceof AgentAttachRefusal;
      if (!refused)
        this.sessionLogger.error({ err: error, agentId, requestId }, "Failed to attach agent");
      this.emit({
        type: "agent.attach.response",
        payload: {
          requestId,
          agentId,
          accepted: false,
          error: getErrorMessageOr(error, "Failed to put this thread back"),
          ...(refused ? { refusal: error.code } : {}),
        },
      });
    }
  }

  private async handleMoveAgentRequest(
    msg: Extract<SessionInboundMessage, { type: "agent.move.request" }>,
  ): Promise<void> {
    const { agentId, workspaceId, requestId } = msg;
    try {
      const moved = await moveAgentCommand(
        {
          agentManager: this.agentManager,
          agentStorage: this.agentStorage,
          workspaceRegistry: this.workspaceRegistry,
          workspaceLock: this.workspaceLock,
          artifacts: this.agentManager.previews,
        },
        {
          agentId,
          workspaceId,
          requester: msg.callerAgentId
            ? { kind: "agent", agentId: msg.callerAgentId }
            : { kind: "owner" },
        },
      );
      if ("failed" in moved.artifacts)
        this.sessionLogger.warn(
          { agentId, requestId, reason: moved.artifacts.failed },
          "Thread moved but its artifacts did not",
        );
      this.emit({
        type: "agent.move.response",
        payload: { requestId, agentId, accepted: true, error: null },
      });
    } catch (error) {
      const refused = error instanceof AgentMoveRefusal;
      if (!refused)
        this.sessionLogger.error({ err: error, agentId, requestId }, "Failed to move agent");
      this.emit({
        type: "agent.move.response",
        payload: {
          requestId,
          agentId,
          accepted: false,
          error: getErrorMessageOr(error, "Failed to move this thread"),
          ...(refused ? { refusal: error.code } : {}),
        },
      });
    }
  }

  /** A moved thread leaves one workspace's list and joins another's; both need a fresh view. */
  private async forwardAgentMove(event: AgentMovedEvent): Promise<void> {
    try {
      if (event.stored) await this.agentUpdates.emitStoredRecord(event.stored);
      const workspaceIds = [event.toWorkspaceId];
      if (event.fromWorkspaceId) workspaceIds.push(event.fromWorkspaceId);
      await this.emitWorkspaceUpdatesForWorkspaceIds(workspaceIds);
    } catch (error) {
      this.sessionLogger.error({ err: error, agentId: event.agentId }, "Failed to emit agent move");
    }
  }

  private async handleCloseItemsRequest(msg: CloseItemsRequest): Promise<void> {
    const archiveResults = await Promise.allSettled(
      msg.agentIds.map((agentId) => this.archiveAgentForClose(agentId)),
    );
    const agents = [];
    for (let i = 0; i < archiveResults.length; i += 1) {
      const result = archiveResults[i];
      if (result.status === "fulfilled") {
        agents.push(result.value);
      } else {
        this.sessionLogger.warn(
          { err: result.reason, agentId: msg.agentIds[i], requestId: msg.requestId },
          "Failed to archive agent during close_items batch",
        );
      }
    }

    const terminals = [];
    for (const terminalId of msg.terminalIds) {
      try {
        terminals.push(this.terminalController.killTerminalForClose(terminalId));
      } catch (error) {
        this.sessionLogger.warn(
          { err: error, terminalId, requestId: msg.requestId },
          "Failed to kill terminal during close_items batch",
        );
        terminals.push({
          terminalId,
          success: false,
        });
      }
    }

    this.emit({
      type: "close_items_response",
      payload: {
        agents,
        terminals,
        requestId: msg.requestId,
      },
    });
  }

  private async unarchiveAgentByHandle(handle: AgentPersistenceHandle): Promise<{
    record: StoredAgentRecord;
    didUnarchive: boolean;
    originalArchivedAt: string | null;
  } | null> {
    const records = await this.agentStorage.listByProviderSession(
      handle.provider,
      handle.sessionId,
    );
    if (
      records.some(
        (record) => record.factoryPrivateAcceptance || isPrivateAcceptanceWorkspace(record.cwd),
      )
    )
      throw new Error(
        "Private Factory Acceptance cannot resume through the public session reader.",
      );
    const matched = records.reduce<StoredAgentRecord | null>((latest, candidate) => {
      if (!latest) {
        return candidate;
      }
      const updatedDelta =
        Date.parse(resolveStoredAgentUpdatedAt(candidate)) -
        Date.parse(resolveStoredAgentUpdatedAt(latest));
      if (updatedDelta !== 0) {
        return updatedDelta > 0 ? candidate : latest;
      }
      return Date.parse(candidate.createdAt) > Date.parse(latest.createdAt) ? candidate : latest;
    }, null);
    if (!matched) {
      return null;
    }
    const didUnarchive = await unarchiveAgentState(
      this.agentStorage,
      this.agentManager,
      matched.id,
    );
    return {
      record: matched,
      didUnarchive,
      originalArchivedAt: matched.archivedAt ?? null,
    };
  }

  /**
   * Per-socket owner gate for live execution-node mutations.
   * Stops CLI local-credential sockets, service principals, plugin sockets, hub/host-linked
   * sockets (`hostLinkFor(source) !== null`), and passwordless (`open`) sessions.
   * Note: `this.routed` comes from the client's `hello` message (only `hostLinkFor(source)` is
   * server-side), and on a passworded Host a process running as the daemon's OS user can still
   * read the owner password file and open a `"browser"` socket. This is therefore a fence on a
   * passworded Host until #525 lands, and refuses live toggling for everyone on passwordless daemons.
   */
  canMutateExecutionNodes(source: object | undefined): boolean {
    return (
      isOwnerAppClient(this.clientTypeFor(source)) &&
      this.principalId === "owner" &&
      this.credentialFor(source) === "password" &&
      this.hostLinkFor(source) === null &&
      !this.routedFor(source)
    );
  }

  /**
   * Per-socket gate for a plugin CLI's own login, which runs a process on this Host and saves
   * the sign-in it completes. It is the execution-node owner fence above, so it shares that
   * fence's limit (#525) and refuses everyone on a passwordless daemon, and it runs only on a
   * daemon bound as the installation's Host. Refused apps show the sign-in command instead.
   */
  canRunHostDeviceLogin(source: object | undefined): boolean {
    return (
      this.canMutateExecutionNodes(source) &&
      runsHostDeviceLogin(
        this.daemonConfigStore.get().sharedProviderPreferences?.installation?.environment,
      )
    );
  }

  /**
   * Attaching Nodes when a thread is created is the same act as attaching them later, so it
   * needs the same caller as update_agent_request. A thread started by another thread is held
   * to that thread's Nodes instead (resolveThreadExecutionNodeBinding). An empty list only
   * narrows, so any caller may send it.
   */
  private assertMayAttachExecutionNodesAtCreate(
    request: {
      callerAgentId?: string;
      attachedNodeIds?: readonly string[];
      primaryNodeId?: string;
    },
    source: object | undefined,
  ): void {
    if (request.callerAgentId) return;
    const asksForNodes =
      (request.attachedNodeIds?.length ?? 0) > 0 || Boolean(request.primaryNodeId?.trim());
    if (!asksForNodes || this.canMutateExecutionNodes(source)) return;
    this.sessionLogger.warn(
      { clientType: this.clientType, nodeCount: request.attachedNodeIds?.length ?? 0 },
      "Refused execution Nodes on thread create from a caller other than the owner's app",
    );
    throw new Error(
      "Only a direct, password-authenticated owner app session can attach execution nodes to a thread.",
    );
  }

  /** Who starts a thread, for its profile's Node selection at create. */
  private createNodeLaunch(
    request: {
      callerAgentId?: string;
      attachedNodeIds?: readonly string[];
      primaryNodeId?: string;
    },
    source: object | undefined,
  ): { explicit: boolean; callerAgentId?: string; ownerApp: boolean; ownerPrincipal: boolean } {
    return {
      explicit: request.attachedNodeIds !== undefined || Boolean(request.primaryNodeId?.trim()),
      ...(request.callerAgentId ? { callerAgentId: request.callerAgentId } : {}),
      ownerApp: !request.callerAgentId && this.canMutateExecutionNodes(source),
      ownerPrincipal: this.principalId === "owner",
    };
  }

  private async handleUpdateAgentRequest(
    agentId: string,
    name: string | undefined,
    labels: Record<string, string> | undefined,
    requestId: string,
    nodeUpdates?: {
      attachedNodeIds?: string[];
      primaryNodeId?: string | null;
      hostExcluded?: boolean;
      nodePolicy?: AgentSnapshotPayload["nodePolicy"];
      repinNodeIds?: string[];
    },
    source?: object,
  ): Promise<void> {
    // Only daemon code sets reserved labels; a CLI or other non-app client cannot (#360).
    if (!this.isOwnerAppClientSession()) assertNoReservedLabels(labels);
    assertMayWriteFolderLabel(labels, this.isOwnerAppAsOwner());
    const cleanedNodeUpdates = extractDefinedNodeUpdates(nodeUpdates);
    if (cleanedNodeUpdates && !this.canMutateExecutionNodes(source)) {
      this.emit({
        type: "update_agent_response",
        payload: {
          requestId,
          agentId,
          accepted: false,
          error:
            "Only a direct, password-authenticated owner app session can change a thread's execution nodes.",
        },
      });
      return;
    }
    this.sessionLogger.info(
      {
        agentId,
        requestId,
        hasName: typeof name === "string",
        labelCount: labels ? Object.keys(labels).length : 0,
        hasNodeUpdates: cleanedNodeUpdates !== null,
      },
      "session: update_agent_request",
    );

    // The connection that sent the request; other tabs can share this session.
    const requester = this.delivery.currentSource;
    try {
      const wasLive = Boolean(this.agentManager.getAgent(agentId));
      const result = await updateAgentCommand(
        {
          agentManager: this.agentManager,
          agentStorage: this.agentStorage,
          executionNodes: this.executionNodes,
        },
        { agentId, name, labels, ...cleanedNodeUpdates },
      );

      if (!result.accepted) {
        this.emit({
          type: "update_agent_response",
          payload: {
            requestId,
            agentId,
            accepted: false,
            error: result.error,
          },
        });
        return;
      }

      for (const pinEvent of result.pinEvents ?? []) {
        this.sessionLogger.info(
          {
            agentId,
            requestId,
            event: pinEvent.kind,
            nodeId: pinEvent.nodeId,
            ...(pinEvent.previousFingerprintPrefix
              ? { previousFingerprintPrefix: pinEvent.previousFingerprintPrefix }
              : {}),
            newFingerprintPrefix: pinEvent.newFingerprintPrefix,
          },
          "session: execution node certificate pin updated",
        );
      }
      if (result.droppedUnknownNodeIds?.length) {
        this.sessionLogger.info(
          { agentId, requestId, droppedUnknownNodeIds: result.droppedUnknownNodeIds },
          "session: dropped removed execution nodes during thread update",
        );
      }

      if (!wasLive && this.agentUpdates.hasSubscription()) {
        const stored = await this.agentStorage.get(agentId);
        if (stored) {
          await this.agentUpdates.emitStoredRecord(stored);
        }
      }

      // A label write that changed nothing was neither saved nor broadcast
      // (AgentManager.writeLabels). The sender's view of the agent is stale, so only the sending
      // connection's agent subscriptions get it back.
      const live = result.labelWriteSkipped ? this.agentManager.getAgent(agentId) : null;
      if (live && requester) {
        void this.agentUpdates.refreshLiveAgent(
          live,
          new Set(this.delivery.subscriptionIds(requester, "agents")),
        );
      }
      this.emit({
        type: "update_agent_response",
        payload: { requestId, agentId, accepted: true, error: null },
      });
    } catch (error) {
      this.sessionLogger.error(
        { err: error, agentId, requestId },
        "session: update_agent_request error",
      );
      this.emit({
        type: "activity_log",
        payload: {
          id: uuidv4(),
          timestamp: new Date(),
          type: "error",
          content: `Failed to update agent: ${getErrorMessage(error)}`,
        },
      });
      this.emit({
        type: "update_agent_response",
        payload: {
          requestId,
          agentId,
          accepted: false,
          error: getErrorMessageOr(error, "Failed to update agent"),
        },
      });
    }
  }

  private async handleProjectRenameRequest(
    projectId: string,
    customName: string | null,
    requestId: string,
  ): Promise<void> {
    this.sessionLogger.info(
      { projectId, requestId, hasCustomName: typeof customName === "string" },
      "session: project.rename.request",
    );

    try {
      const existing = await this.projectRegistry.get(projectId);
      if (!existing) {
        this.emit({
          type: "project.rename.response",
          payload: {
            requestId,
            projectId,
            accepted: false,
            customName: null,
            error: "Project not found",
          },
        });
        return;
      }

      const trimmed = customName?.trim() ?? "";
      const nextCustomName = trimmed.length === 0 ? null : trimmed;

      const updated = {
        ...existing,
        customName: nextCustomName,
        updatedAt: new Date().toISOString(),
      };
      await this.projectRegistry.upsert(updated);

      this.emit({
        type: "project.rename.response",
        payload: {
          requestId,
          projectId,
          accepted: true,
          customName: nextCustomName,
          error: null,
        },
      });

      // Emit a project.update so clients that track the project as an empty
      // project (no workspaces yet) receive the resolved name immediately.
      await this.emitProjectUpdate({ kind: "upsert", project: updated });

      // Re-emit descriptors for every workspace under this project so the new
      // resolved name lands in the UI immediately.
      const workspaces = await this.workspaceRegistry.list();
      const affectedWorkspaceIds = workspaces
        .filter((workspace) => workspace.projectId === existing.projectId)
        .map((workspace) => workspace.workspaceId);
      if (affectedWorkspaceIds.length > 0) {
        await this.emitWorkspaceUpdatesForWorkspaceIds(affectedWorkspaceIds);
      }
    } catch (error) {
      this.sessionLogger.error(
        { err: error, projectId, requestId },
        "session: project.rename.request error",
      );
      this.emit({
        type: "activity_log",
        payload: {
          id: uuidv4(),
          timestamp: new Date(),
          type: "error",
          content: `Failed to rename project: ${getErrorMessage(error)}`,
        },
      });
      this.emit({
        type: "project.rename.response",
        payload: {
          requestId,
          projectId,
          accepted: false,
          customName: null,
          error: getErrorMessageOr(error, "Failed to rename project"),
        },
      });
    }
  }

  private async handleProjectIconSetRequest(
    request: Extract<SessionInboundMessage, { type: "project.icon.set.request" }>,
  ): Promise<void> {
    const { projectId, requestId } = request;
    try {
      const updated = await setProjectCustomIcon({
        paseoHome: this.paseoHome,
        projectId,
        source: request.source,
        projects: this.projectRegistry,
      });

      this.emit({
        type: "project.icon.set.response",
        payload: { requestId, projectId, accepted: true, error: null },
      });
      await this.emitProjectUpdate({ kind: "upsert", project: updated });

      const affectedWorkspaceIds = (await this.workspaceRegistry.list())
        .filter((workspace) => workspace.projectId === projectId)
        .map((workspace) => workspace.workspaceId);
      if (affectedWorkspaceIds.length > 0) {
        await this.emitWorkspaceUpdatesForWorkspaceIds(affectedWorkspaceIds);
      }
    } catch (error) {
      this.emit({
        type: "project.icon.set.response",
        payload: {
          requestId,
          projectId,
          accepted: false,
          error: getErrorMessageOr(error, "Failed to update project icon"),
        },
      });
    }
  }

  private async handleProjectColorSetRequest(
    projectId: string,
    color: string | null,
    requestId: string,
  ): Promise<void> {
    this.sessionLogger.info(
      { projectId, requestId, hasColor: typeof color === "string" },
      "session: project.color.set.request",
    );
    const normalized = normalizeProjectColorInput(color);
    let change: ProjectColorChange | null;
    try {
      if (normalized !== null && !isAllowedProjectColor(normalized)) {
        const current = await this.projectRegistry.get(projectId);
        this.refuseProjectColor(
          requestId,
          projectId,
          `Unsupported project colour: ${normalized}`,
          current,
        );
        return;
      }
      if (!this.projectRegistry.setProjectColor)
        throw new Error("This host cannot save project colours");
      // One write saves the colour and moves any automatic colour it claims, or nothing changes.
      change = await this.projectRegistry.setProjectColor(
        projectId,
        normalized,
        new Date().toISOString(),
      );
    } catch (error) {
      this.sessionLogger.error(
        { err: error, projectId, requestId },
        "session: project.color.set.request error",
      );
      this.refuseProjectColor(
        requestId,
        projectId,
        getErrorMessageOr(error, "Failed to update project colour"),
      );
      return;
    }
    if (!change) {
      this.refuseProjectColor(requestId, projectId, "Project not found");
      return;
    }
    this.emit({
      type: "project.color.set.response",
      payload: {
        requestId,
        projectId,
        accepted: true,
        color: resolveProjectColorPayload(change.project),
        error: null,
      },
    });
    // The colour is saved and answered; a failed update to other views is logged, never a second
    // answer to this request.
    await this.publishProjectColorChange(change).catch((error: unknown) => {
      this.sessionLogger.error(
        { err: error, projectId, requestId },
        "session: project colour publication failed",
      );
    });
  }

  private refuseProjectColor(
    requestId: string,
    projectId: string,
    error: string,
    current: PersistedProjectRecord | null = null,
  ): void {
    this.emit({
      type: "project.color.set.response",
      payload: {
        requestId,
        projectId,
        accepted: false,
        color: current ? resolveProjectColorPayload(current) : null,
        error,
      },
    });
  }

  private async publishProjectColorChange(change: ProjectColorChange): Promise<void> {
    const projects = [change.project, ...change.reassigned];
    for (const project of projects) await this.emitProjectUpdate({ kind: "upsert", project });
    const affectedProjectIds = new Set(projects.map((project) => project.projectId));
    const affectedWorkspaceIds = (await this.workspaceRegistry.list())
      .filter((workspace) => affectedProjectIds.has(workspace.projectId))
      .map((workspace) => workspace.workspaceId);
    if (affectedWorkspaceIds.length > 0)
      await this.emitWorkspaceUpdatesForWorkspaceIds(affectedWorkspaceIds);
  }

  private async handleProjectIconGetRequest(projectId: string, requestId: string): Promise<void> {
    try {
      const project = await this.projectRegistry.get(projectId);
      if (!project) throw new Error("Project not found");

      const icon = await this.projectIcons.read(project);
      this.emit({
        type: "project.icon.get.response",
        payload: { projectId, icon, error: null, requestId },
      });
    } catch (error) {
      this.emit({
        type: "project.icon.get.response",
        payload: { projectId, icon: null, error: getErrorMessage(error), requestId },
      });
    }
  }

  private async handleProjectRemoveRequest(
    request: Extract<SessionInboundMessage, { type: "project.remove.request" }>,
  ): Promise<void> {
    const { projectId, requestId } = request;
    this.sessionLogger.info({ projectId, requestId }, "session: project.remove.request");

    try {
      const project = await this.projectRegistry.get(projectId);
      const resolvedProjectId = project?.projectId ?? projectId;
      const projectWorkspaces = (await this.workspaceRegistry.list()).filter(
        (workspace) => workspace.projectId === resolvedProjectId,
      );
      const activeWorkspaceIds = projectWorkspaces
        .filter((workspace) => !workspace.archivedAt && !workspace.projectMembership)
        .map((workspace) => workspace.workspaceId);

      // Preflight all children before stopping any work in a project removal.
      for (const workspace of projectWorkspaces) {
        assertWorkspaceNotFactoryManaged(workspace);
        if (!workspace.archivedAt && !workspace.projectMembership) {
          await this.agentManager.assertWorkspaceArchiveAllowed?.(workspace.workspaceId);
          assertWorkspaceUnprotected(workspace);
        }
      }
      if (activeWorkspaceIds.length > 0) {
        this.markWorkspaceArchiving(activeWorkspaceIds, new Date().toISOString());
        await this.emitWorkspaceUpdatesForWorkspaceIds(activeWorkspaceIds);
      }

      const removedWorkspaceIds: string[] = [];
      try {
        for (const workspaceId of activeWorkspaceIds) {
          const archiveOne = async () => {
            await archiveWorkspaceContents(
              {
                agentManager: this.agentManager,
                agentStorage: this.agentStorage,
                killTerminalsForWorkspace: (id) =>
                  this.terminalController.killTerminalsForWorkspace(id),
                sessionLogger: this.sessionLogger,
              },
              workspaceId,
            );
            await this.archiveWorkspaceRecord(workspaceId);
          };
          if (this.workspaceLock) {
            await this.workspaceLock.withLock(workspaceId, archiveOne);
          } else {
            await archiveOne();
          }
          removedWorkspaceIds.push(workspaceId);
        }

        const hasAssignedWorkspaces = projectWorkspaces.some(
          (workspace) => !workspace.archivedAt && workspace.projectMembership,
        );
        // A synchronized project keeps an archived record, so installation synchronization
        // reads the removal instead of restoring the project from another host.
        if (hasAssignedWorkspaces || project?.projectKeyPinned) {
          await this.projectRegistry.archive(resolvedProjectId, new Date().toISOString());
        } else {
          await this.projectRegistry.remove(resolvedProjectId);
        }
        await removeProjectCustomIcon({
          paseoHome: this.paseoHome,
          projectId: resolvedProjectId,
        }).catch((error) => {
          this.sessionLogger.warn(
            { err: error, projectId: resolvedProjectId },
            "Failed to clean up removed project icon",
          );
        });
      } finally {
        if (activeWorkspaceIds.length > 0) {
          this.clearWorkspaceArchiving(activeWorkspaceIds);
        }
      }

      const updateIds =
        removedWorkspaceIds.length > 0
          ? removedWorkspaceIds
          : [projectWorkspaces[0]?.workspaceId ?? projectId];
      await this.emitWorkspaceUpdatesForWorkspaceIds(updateIds, {
        removedProjectId: projectId,
      });

      this.emit({
        type: "project.remove.response",
        payload: {
          requestId,
          projectId,
          accepted: true,
          removedWorkspaceIds,
          error: null,
        },
      });
    } catch (error) {
      this.sessionLogger.error(
        { err: error, projectId, requestId },
        "session: project.remove.request error",
      );
      this.emit({
        type: "activity_log",
        payload: {
          id: uuidv4(),
          timestamp: new Date(),
          type: "error",
          content: `Failed to remove project: ${getErrorMessage(error)}`,
        },
      });
      this.emit({
        type: "project.remove.response",
        payload: {
          requestId,
          projectId,
          accepted: false,
          removedWorkspaceIds: [],
          error: getErrorMessageOr(error, "Failed to remove project"),
        },
      });
    }
  }

  /**
   * Related-workspace suggestions for a draft the user has not sent. Advisory, so a failure
   * reports no matches with the reason attached rather than surfacing as a request error.
   */
  private async handleWorkspaceMatchSuggestRequest(
    request: Extract<SessionInboundMessage, { type: "workspace.match.suggest.request" }>,
  ): Promise<void> {
    const { requestId } = request;
    try {
      const matches =
        (await this.workspaceMatchSuggestions?.suggest({
          draft: request.draft,
          projectId: request.projectId,
        })) ?? [];
      this.emit({
        type: "workspace.match.suggest.response",
        payload: { requestId, matches, error: null },
      });
    } catch (error) {
      this.emit({
        type: "workspace.match.suggest.response",
        payload: {
          requestId,
          matches: [],
          error: getErrorMessageOr(error, "Failed to suggest related workspaces"),
        },
      });
    }
  }

  private async handleWorkspaceTitleSuggestRequest(
    request: Extract<SessionInboundMessage, { type: "workspace.title.suggest.request" }>,
  ): Promise<void> {
    const { workspaceId, requestId } = request;
    try {
      const workspace = await this.workspaceRegistry.get(workspaceId);
      if (!workspace) {
        this.emit({
          type: "workspace.title.suggest.response",
          payload: {
            workspaceId,
            requestId,
            titles: [],
            error: "Workspace not found",
          },
        });
        return;
      }
      const { titles, writer } = await this.workspaceAutoName.titleSuggestions.suggestForWorkspace({
        workspaceId,
        cwd: workspace.cwd,
        regenerate: request.regenerate === true,
        providerOf: async (agentId) =>
          this.agentManager.getAgent(agentId)?.provider ??
          (await this.agentStorage.get(agentId))?.provider ??
          null,
      });
      this.emit({
        type: "workspace.title.suggest.response",
        payload: {
          workspaceId,
          requestId,
          titles,
          writer,
          error: null,
        },
      });
    } catch (error) {
      this.emit({
        type: "workspace.title.suggest.response",
        payload: {
          workspaceId,
          requestId,
          titles: [],
          error:
            error instanceof WorkspaceTitleSuggestionError
              ? error.message
              : "Could not generate title suggestions. Check the host's metadata provider and try again.",
        },
      });
    }
  }

  private async handleAgentTitleSuggestRequest(
    request: Extract<SessionInboundMessage, { type: "agent.title.suggest.request" }>,
  ): Promise<void> {
    const { agentId, requestId } = request;
    const reply = (
      titles: string[],
      error: string | null,
      writer: { provider: string; model: string | null } | null = null,
    ) =>
      this.emit({
        type: "agent.title.suggest.response",
        payload: { requestId, agentId, titles, writer, error },
      });
    try {
      const record = await this.agentStorage.get(agentId);
      if (!record || record.internal) {
        reply([], "Agent not found");
        return;
      }
      const { titles, writer } = await this.workspaceAutoName.titleSuggestions.suggestForAgent({
        agentId,
        provider: record.provider,
        cwd: record.cwd,
        regenerate: request.regenerate === true,
      });
      reply(titles, null, writer);
    } catch (error) {
      if (!(error instanceof WorkspaceTitleSuggestionError)) {
        this.sessionLogger.warn({ err: error, agentId }, "Agent name suggestions failed");
      }
      reply(
        [],
        error instanceof WorkspaceTitleSuggestionError
          ? error.message
          : "Could not generate name suggestions. Check the host's metadata provider and try again.",
      );
    }
  }

  private async handleWorkspaceTitleSetRequest(
    workspaceId: string,
    title: string | null,
    requestId: string,
  ): Promise<void> {
    this.sessionLogger.info(
      { workspaceId, requestId, hasTitle: typeof title === "string" },
      "session: workspace.title.set.request",
    );

    try {
      const trimmed = title?.trim() ?? "";
      const nextTitle = trimmed.length === 0 ? null : trimmed;
      const updatedAt = new Date().toISOString();
      const updated = await this.workspaceRegistry.update(workspaceId, (existing) => ({
        ...existing,
        title: nextTitle,
        updatedAt,
      }));
      if (!updated) {
        this.emit({
          type: "workspace.title.set.response",
          payload: {
            requestId,
            workspaceId,
            accepted: false,
            title: null,
            error: "Workspace not found",
          },
        });
        return;
      }

      this.emit({
        type: "workspace.title.set.response",
        payload: {
          requestId,
          workspaceId,
          accepted: true,
          title: nextTitle,
          error: null,
        },
      });

      await this.emitWorkspaceUpdatesForWorkspaceIds([workspaceId]);
    } catch (error) {
      this.sessionLogger.error(
        { err: error, workspaceId, requestId },
        "session: workspace.title.set.request error",
      );
      this.emit({
        type: "activity_log",
        payload: {
          id: uuidv4(),
          timestamp: new Date(),
          type: "error",
          content: `Failed to set workspace title: ${getErrorMessage(error)}`,
        },
      });
      this.emit({
        type: "workspace.title.set.response",
        payload: {
          requestId,
          workspaceId,
          accepted: false,
          title: null,
          error: getErrorMessageOr(error, "Failed to set workspace title"),
        },
      });
    }
  }

  private async handleWorkspaceProjectSetRequest(
    msg: Extract<SessionInboundMessage, { type: "workspace.project.set.request" }>,
  ): Promise<void> {
    let error: string | null = null;
    try {
      // Moving the local project with the group keeps a group from spanning several local
      // projects on one host, which would leave it without a usable folder for new workspaces.
      const target =
        msg.projectId !== undefined ? await this.projectRegistry.get(msg.projectId) : null;
      if (msg.projectId !== undefined) {
        if (!target) throw new Error("That project no longer exists on this host.");
        if (target.archivedAt) throw new Error("Restore that project before moving work into it.");
      }
      const updated = await this.workspaceRegistry.update(msg.workspaceId, (workspace) => {
        assertWorkspaceNotFactoryManaged(workspace);
        if (workspace.archivedAt) throw new Error("Restore this workspace before moving it.");
        // Repository checkouts and worktrees belong to their repository's project, so they move
        // only into it, which repairs one filed elsewhere. Plain folders follow their group.
        if (
          msg.projectId !== undefined &&
          workspace.kind !== "directory" &&
          !(target && isWorkspaceRepositoryProject(workspace, target))
        ) {
          throw new Error(
            "Repository checkouts and worktrees stay with their repository's project.",
          );
        }
        return {
          ...workspace,
          ...(msg.projectId !== undefined ? { projectId: msg.projectId } : {}),
          projectMembership: msg.membership,
          updatedAt: new Date().toISOString(),
        };
      });
      if (!updated) error = "Workspace not found";
    } catch (cause) {
      error = getErrorMessageOr(cause, "Failed to move workspace");
    }
    this.emit({
      type: "workspace.project.set.response",
      payload: {
        requestId: msg.requestId,
        workspaceId: msg.workspaceId,
        accepted: error === null,
        error,
      },
    });
    if (error === null) await this.emitWorkspaceUpdatesForWorkspaceIds([msg.workspaceId]);
  }

  /** Installation project synchronization: this host's projects, as the coordinator plans them. */
  private async handleProjectSyncListRequest(requestId: string): Promise<void> {
    try {
      const folder = this.projectsFolder?.config ?? null;
      const projects = (await this.projectRegistry.list()).map((project) => ({
        projectId: project.projectId,
        projectKey: project.projectKey,
        projectKeyPinned: project.projectKeyPinned === true,
        rootPath: project.rootPath,
        // Kept paths, such as a Factory-bound root, still name a folder inside Projects.
        logicalRootPath: folder
          ? toLogicalProjectsPath({ root: folder.root, aliases: folder.aliases }, project.rootPath)
          : project.rootPath,
        kind: project.kind,
        displayName: project.displayName,
        customName: project.customName,
        archived: project.archivedAt !== null,
        system: project.systemProject !== undefined,
        // COMPAT(retiredFactoryCheckpoint): the field is required on the wire. Only the retired
        // Factory controller's bindings compared a project's key, so no project is pinned now.
        factory: false,
        previousKeys: project.previousProjectKeys?.length ? project.previousProjectKeys : undefined,
        color: resolveProjectColorPayload(project),
        createdAt: project.createdAt,
      }));
      this.emit({
        type: "project.sync.list.response",
        payload: { requestId, projectsRoot: folder?.root ?? null, projects, error: null },
      });
    } catch (error) {
      this.emit({
        type: "project.sync.list.response",
        payload: {
          requestId,
          projectsRoot: null,
          projects: [],
          error: getErrorMessageOr(error, "Failed to list projects"),
        },
      });
    }
  }

  /**
   * Applies the installation's project synchronization changes in order. Each change stands
   * alone, so one refusal, such as a folder missing on this host, leaves the others applied.
   */
  private async handleProjectSyncApplyRequest(
    msg: Extract<SessionInboundMessage, { type: "project.sync.apply.request" }>,
  ): Promise<void> {
    const results: { applied: boolean; projectId: string | null; error: string | null }[] = [];
    const changedProjects = new Set<string>();
    const changedWorkspaces = new Set<string>();
    for (const change of msg.changes) {
      try {
        const projectId = await this.applyProjectSyncChange(change, changedWorkspaces);
        if (projectId) changedProjects.add(projectId);
        results.push({ applied: true, projectId, error: null });
      } catch (error) {
        this.sessionLogger.warn({ err: error, change }, "Project synchronization change refused");
        results.push({
          applied: false,
          projectId: null,
          error: getErrorMessageOr(error, "Project synchronization change failed"),
        });
      }
    }
    this.emit({
      type: "project.sync.apply.response",
      payload: { requestId: msg.requestId, results, error: null },
    });
    for (const projectId of changedProjects) {
      const project = await this.projectRegistry.get(projectId);
      if (project) await this.emitProjectUpdate({ kind: "upsert", project });
    }
    const workspaces = await this.workspaceRegistry.list();
    for (const workspace of workspaces) {
      if (changedProjects.has(workspace.projectId)) changedWorkspaces.add(workspace.workspaceId);
    }
    if (changedWorkspaces.size > 0)
      await this.emitWorkspaceUpdatesForWorkspaceIds([...changedWorkspaces]);
  }

  /**
   * Points matching workspaces' memberships at `to`. Factory-managed workspaces follow too: a
   * membership only groups the sidebar, and Factory binds by project and its own membership.
   */
  private async moveProjectMemberships(
    matches: (workspace: PersistedWorkspaceRecord) => boolean,
    from: string,
    to: string,
    now: string,
    changedWorkspaces: Set<string>,
  ): Promise<void> {
    for (const workspace of await this.workspaceRegistry.list()) {
      if (workspace.projectMembership?.key !== from) continue;
      if (!matches(workspace)) continue;
      await this.workspaceRegistry.update(workspace.workspaceId, (current) =>
        current.projectMembership?.key === from
          ? {
              ...current,
              projectMembership: { ...current.projectMembership, key: to },
              updatedAt: now,
            }
          : current,
      );
      changedWorkspaces.add(workspace.workspaceId);
    }
  }

  private async applyProjectSyncChange(
    change: Extract<
      SessionInboundMessage,
      { type: "project.sync.apply.request" }
    >["changes"][number],
    changedWorkspaces: Set<string>,
  ): Promise<string | null> {
    const setKey = this.projectRegistry.setSynchronizedKey?.bind(this.projectRegistry);
    if (!setKey) throw new Error("Project synchronization is unavailable on this host.");
    const now = new Date().toISOString();
    if (change.kind === "set_key") {
      const before = await this.projectRegistry.get(change.projectId);
      const project = await setKey(change.projectId, change.projectKey, now);
      if (!project) throw new Error("That project no longer exists on this host.");
      // This project's own workspaces follow its new key even when another folder keeps the
      // old one, as when a second clone of a repository gets its own identity.
      const previous = before?.projectKey;
      if (previous && previous !== project.projectKey)
        await this.moveProjectMemberships(
          (workspace) => workspace.projectId === project.projectId,
          previous,
          project.projectKey ?? change.projectKey,
          now,
          changedWorkspaces,
        );
      return project.projectId;
    }
    if (change.kind === "rename_key") {
      await this.moveProjectMemberships(() => true, change.from, change.to, now, changedWorkspaces);
      await this.sidebarState?.renameProjectKey(change.from, change.to);
      return null;
    }
    if (change.kind === "set_color") {
      const updated = await this.projectRegistry.update(change.projectId, (current) => ({
        ...current,
        color: change.color?.name ?? null,
        colorChosen: change.color?.chosen ?? false,
        updatedAt: now,
      }));
      if (!updated) throw new Error("That project no longer exists on this host.");
      return updated.projectId;
    }
    const cwd = expandTilde(change.rootPath);
    if (!(await this.filesystem.isDirectory(cwd).catch(() => false)))
      throw new Error(`Directory not found on this host: ${cwd}`);
    const projects = await this.projectRegistry.list();
    const atRoot = projects.filter((project) => areEquivalentPaths(project.rootPath, cwd));
    // The owner archived it here; synchronization never brings a project back.
    if (atRoot.length > 0 && atRoot.every((project) => project.archivedAt))
      throw new Error("That project is archived on this host.");
    const rejection = await this.rejectNewProjectOutsideProjectsFolder(cwd);
    if (rejection) throw new Error(rejection.message);
    const created = await this.workspaceProvisioning.findOrCreateProjectForDirectory(cwd);
    await this.applyProjectSyncCreateMetadata(created, change, now);
    await setKey(created.projectId, change.projectKey, now);
    return created.projectId;
  }

  private async applyProjectSyncCreateMetadata(
    created: PersistedProjectRecord,
    change: { customName: string | null; color?: { name: string | null; chosen: boolean } | null },
    now: string,
  ): Promise<void> {
    const applyCustomName = Boolean(change.customName && !created.customName);
    const applyColor = Boolean(change.color && !created.colorChosen);
    if (!applyCustomName && !applyColor) return;
    await this.projectRegistry.update(created.projectId, (current) => ({
      ...current,
      ...(applyCustomName ? { customName: change.customName } : {}),
      ...(applyColor
        ? {
            color: change.color?.name ?? current.color ?? null,
            colorChosen: change.color?.chosen ?? false,
          }
        : {}),
      updatedAt: now,
    }));
  }

  private async handleWorkspaceLifecycleSetRequest(
    msg: Extract<SessionInboundMessage, { type: "workspace.lifecycle.set.request" }>,
  ): Promise<void> {
    let error: string | null = null;
    try {
      const updated = await this.workspaceRegistry.update(msg.workspaceId, (workspace) =>
        setWorkspaceLifecycle(workspace, msg),
      );
      if (!updated) error = "Workspace not found";
    } catch (cause) {
      error = getErrorMessageOr(cause, "Failed to update workspace");
    }
    this.emit({
      type: "workspace.lifecycle.set.response",
      payload: {
        requestId: msg.requestId,
        workspaceId: msg.workspaceId,
        accepted: error === null,
        error,
      },
    });
    if (error === null) await this.emitWorkspaceUpdatesForWorkspaceIds([msg.workspaceId]);
  }

  private async handleSystemSourceSetupRequest(
    msg: Extract<SessionInboundMessage, { type: "system.source.setup.request" }>,
  ): Promise<void> {
    let result: { outcome: string; workspaceId: string } | null = null;
    let error: string | null = null;
    try {
      result = await setupSystemSource({
        paseoHome: this.paseoHome,
        projectRegistry: this.projectRegistry,
        workspaceRegistry: this.workspaceRegistry,
        logger: this.sessionLogger,
      });
    } catch (cause) {
      error = getErrorMessageOr(cause, "Failed to set up Vorteo source");
    }
    this.emit({
      type: "system.source.setup.response",
      payload: {
        requestId: msg.requestId,
        accepted: error === null,
        outcome: result?.outcome ?? null,
        workspaceId: result?.workspaceId ?? null,
        error,
      },
    });
    if (result) await this.emitWorkspaceUpdatesForWorkspaceIds([result.workspaceId]);
  }

  private async handleWorkspacePinSetRequest(
    workspaceId: string,
    pinned: boolean,
    requestId: string,
  ): Promise<void> {
    const logContext = { workspaceId, pinned, requestId };
    this.sessionLogger.info(logContext, "session: workspace.pin.set.request");
    const emitResponse = (accepted: boolean, pinnedAt: string | null, error: string | null) => {
      this.emit({
        type: "workspace.pin.set.response",
        payload: { requestId, workspaceId, accepted, pinnedAt, error },
      });
    };

    try {
      const nextPinnedAt = pinned ? new Date().toISOString() : null;
      const updatedAt = new Date().toISOString();
      const updated = await this.workspaceRegistry.update(workspaceId, (existing) => ({
        ...existing,
        pinnedAt: nextPinnedAt,
        updatedAt,
      }));
      if (!updated) {
        emitResponse(false, null, "Workspace not found");
        return;
      }
      emitResponse(true, nextPinnedAt, null);
      await this.emitWorkspaceUpdatesForWorkspaceIds([workspaceId]);
    } catch (error) {
      this.sessionLogger.error(
        { ...logContext, err: error },
        "session: workspace.pin.set.request error",
      );
      this.emit({
        type: "activity_log",
        payload: {
          id: uuidv4(),
          timestamp: new Date(),
          type: "error",
          content: `Failed to pin workspace: ${getErrorMessage(error)}`,
        },
      });
      emitResponse(false, null, getErrorMessageOr(error, "Failed to pin workspace"));
    }
  }

  private async handleWorkspaceRecoveryInspectRequest(
    request: Extract<SessionInboundMessage, { type: "workspace.recovery.inspect.request" }>,
  ): Promise<void> {
    const state = await this.workspaceRecovery.inspect(request.workspaceId);
    this.emit({
      type: "workspace.recovery.inspect.response",
      payload: {
        requestId: request.requestId,
        state,
      },
    });
  }

  private async handleWorkspaceRecoveryRestoreRequest(
    request: Extract<SessionInboundMessage, { type: "workspace.recovery.restore.request" }>,
  ): Promise<void> {
    try {
      await this.restoreWorkspaceAndEmit(request.workspaceId, request.guard);
      this.emit({
        type: "workspace.recovery.restore.response",
        payload: {
          requestId: request.requestId,
          workspaceId: request.workspaceId,
          accepted: true,
          error: null,
        },
      });
    } catch (error) {
      const message = getErrorMessageOr(error, "Failed to recover workspace");
      this.sessionLogger.warn(
        { err: error, workspaceId: request.workspaceId, requestId: request.requestId },
        "session: workspace.recovery.restore.request rejected",
      );
      this.emit({
        type: "workspace.recovery.restore.response",
        payload: {
          requestId: request.requestId,
          workspaceId: request.workspaceId,
          accepted: false,
          error: message,
        },
      });
    }
  }

  /**
   * Handle text message to agent (with optional image attachments)
   */
  private async handleSendAgentMessage(
    agentId: string,
    text: string,
    messageId?: string,
    images?: Array<{ data: string; mimeType: string }>,
    attachments?: AgentAttachment[],
    runOptions?: AgentRunOptions,
    options?: { spokenInput?: boolean },
  ): Promise<{ ok: true } | { ok: false; error: string }> {
    this.sessionLogger.info(
      {
        agentId,
        textPreview: text.substring(0, 50),
        imageCount: images?.length ?? 0,
        attachmentCount: attachments?.length ?? 0,
      },
      `Sending text to agent ${agentId}${
        images && images.length > 0 ? ` with ${images.length} image attachment(s)` : ""
      }${
        attachments && attachments.length > 0
          ? ` and ${attachments.length} structured attachment(s)`
          : ""
      }`,
    );

    try {
      await this.ownerEvidence.record({
        taskId: agentId,
        principalId: this.principalId,
        clientId: this.clientId,
        messageId: messageId ?? uuidv4(),
        text,
      });
      const promptText = options?.spokenInput ? wrapSpokenInput(text) : text;
      const prompt = buildAgentPrompt(promptText, images, attachments);
      await sendPromptToAgent({
        agentManager: this.agentManager,
        agentStorage: this.agentStorage,
        agentId,
        prompt,
        messageId,
        runOptions,
        applyAccountOrder: this.isOwnerAccountOrderSend(),
        // A typed or spoken message from the human answers any permission the
        // agent is blocked on.
        clearPendingPermissions: !this.isRestrictedPrincipal(),
        logger: this.sessionLogger,
      });
      return { ok: true };
    } catch (error) {
      this.handleAgentRunError(agentId, error, "Failed to send agent message");
      return {
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }

  /**
   * Handle create agent request
   */
  private creationUpdate(snapshot: CreationSnapshot): SessionOutboundMessage {
    return {
      type: snapshot.kind === "workspace" ? "workspace.create.update" : "agent.create.update",
      payload: snapshot,
    };
  }

  private async handleCreationSubscription(
    request: Extract<SessionInboundMessage, { type: "creation.subscribe.request" }>,
    source?: object,
  ): Promise<void> {
    let unsubscribe = () => {};
    const owner =
      request.subscribe === false
        ? undefined
        : this.delivery.begin(
            "creation",
            undefined,
            () => unsubscribe(),
            JSON.stringify([request.kind, request.idempotencyKey]),
          );
    try {
      const observation = await this.creationService.subscribe(
        request.kind,
        request.idempotencyKey,
        (snapshot) => owner?.emit(this.creationUpdate(snapshot)),
      );
      unsubscribe = observation.unsubscribe;
      if (!owner || owner.signal.aborted) unsubscribe();
      this.emitForSource(
        {
          type: "creation.subscribe.response",
          payload: {
            requestId: request.requestId,
            subscriptionId: owner?.responseId,
            snapshot: observation.snapshot,
            error: null,
          },
        },
        source,
      );
    } catch (error) {
      await owner?.release();
      this.emitForSource(
        {
          type: "creation.subscribe.response",
          payload: {
            requestId: request.requestId,
            snapshot: null,
            error: error instanceof Error ? error.message : String(error),
          },
        },
        source,
      );
    }
  }

  private creationResourceExists = async (
    kind: "workspace" | "agent",
    id: string,
  ): Promise<boolean> =>
    kind === "workspace"
      ? (await this.workspaceRegistry.get(id)) !== null
      : this.agentManager.getAgent(id) != null || (await this.agentStorage.get(id)) !== null;

  private createRequestedAgent(
    request: AgentCreateRequest,
    observer?: (snapshot: CreationSnapshot) => void,
    source?: object,
  ): Promise<CreationSnapshot> {
    const { requestId, type: _type, subscribe: _subscribe, idempotencyKey, ...intent } = request;
    return this.creationService.create(
      {
        kind: "agent",
        key: idempotencyKey ?? requestId,
        request: intent,
        workspaceId: request.workspaceId,
        agentId: request.agentId,
        hasAgent: true,
        hasPrompt: hasInitialCreationPrompt(request),
        exists: this.creationResourceExists,
        readAgent: async (id) => {
          const record = await this.agentStorage.get(id);
          return record ? this.buildStoredAgentPayload(record) : null;
        },
        createAgent: async (id, _workspace, onReady) => {
          try {
            return await this.createSessionAgent(
              { ...request, type: "create_agent_request" },
              id,
              onReady,
              undefined,
              source,
            );
          } catch (error) {
            throw new WorktreeRequestError(toWorktreeWireError(error));
          }
        },
      },
      observer,
    );
  }

  private async handleAgentCreation(request: AgentCreateRequest, source?: object): Promise<void> {
    const { requestId, subscribe } = request;
    const progress = subscribe
      ? this.delivery.operation(
          (message) =>
            message.type === "workspace.create.update" || message.type === "agent.create.update",
          () => {},
        )
      : undefined;
    try {
      this.assertMayRequestToolAccess(request.config);
      const creation = await this.createRequestedAgent(
        request,
        progress ? (snapshot) => progress.emit(this.creationUpdate(snapshot)) : undefined,
        source,
      );
      this.emitForSource(
        {
          type: "agent.create.response",
          payload: { requestId, agent: creation.agent ?? null, error: creation.error, creation },
        },
        source,
      );
    } catch (error) {
      this.emitForSource(
        {
          type: "agent.create.response",
          payload: {
            requestId,
            agent: null,
            error: error instanceof Error ? error.message : String(error),
          },
        },
        source,
      );
    } finally {
      await progress?.release();
    }
  }

  private async handleWorkspaceCreation(
    request: Extract<SessionInboundMessage, { type: "workspace.create.request" }>,
    source?: object,
  ): Promise<void> {
    const { requestId, subscribe, type: _type, idempotencyKey, ...intent } = request;
    const progress = subscribe
      ? this.delivery.operation(
          (message) =>
            message.type === "workspace.create.update" || message.type === "agent.create.update",
          () => {},
        )
      : undefined;
    let naming: ReturnType<typeof pendingFirstThread> | undefined;
    try {
      if (
        request.agent &&
        !this.authorization.allowsPermission("workspace.write") &&
        !this.authorization.allowsPermission("hub.execute")
      ) {
        throw new Error("Session is not authorized to create an agent");
      }
      const agentInput = request.agent;
      naming = agentInput ? pendingFirstThread() : undefined;
      const creation = await this.creationService.create(
        {
          kind: "workspace",
          key: idempotencyKey ?? requestId,
          request: intent,
          workspaceId: request.workspaceId,
          agentId: agentInput?.agentId,
          hasAgent: Boolean(agentInput),
          hasPrompt: hasInitialCreationPrompt(agentInput),
          exists: this.creationResourceExists,
          provision: async (id) => {
            const descriptor = await this.createRequestedWorkspace(
              {
                ...request,
                firstAgentContext: agentInput
                  ? { prompt: agentInput.initialPrompt, attachments: agentInput.attachments }
                  : request.firstAgentContext,
              },
              id,
              naming?.firstThread,
            );
            const workspace = await this.workspaceRegistry.get(descriptor.id);
            return {
              workspace: descriptor,
              setupSkippedReason: workspace?.untrustedSource
                ? formatWorkspaceAutomationBlockedMessage(workspace.untrustedSource)
                : undefined,
            };
          },
          createAgent: agentInput
            ? async (id, workspace, onReady) => {
                if (!workspace?.workspaceDirectory)
                  throw new Error("Created workspace has no directory");
                const sourceCwd =
                  request.source.kind === "directory"
                    ? request.source.path
                    : await resolveWorktreeSourceCwd(request.source, this.projectRegistry);
                const relativeCwd = relative(resolve(sourceCwd), resolve(agentInput.config.cwd));
                if (
                  relativeCwd === ".." ||
                  relativeCwd.startsWith(`..${sep}`) ||
                  isAbsolute(relativeCwd)
                )
                  throw new Error("Agent directory must be inside the workspace source");
                const created = await this.createSessionAgent(
                  {
                    ...agentInput,
                    type: "create_agent_request",
                    requestId,
                    config: {
                      ...agentInput.config,
                      cwd: resolve(workspace.workspaceDirectory, relativeCwd),
                    },
                    workspaceId: workspace.id,
                  },
                  id,
                  onReady,
                  undefined,
                  source,
                );
                naming?.bind(created.agent);
                return created;
              }
            : undefined,
        },
        progress ? (snapshot) => progress.emit(this.creationUpdate(snapshot)) : undefined,
      );
      this.emitForSource(
        {
          type: "workspace.create.response",
          payload: {
            requestId,
            workspace: creation.workspace ?? null,
            agent: creation.agent,
            creation,
            setupSkippedReason: creation.setupSkippedReason,
            error: creation.error,
            errorCode: creation.errorCode,
            setupTerminalId: null,
          },
        },
        source,
      );
    } catch (error) {
      this.emitForSource(
        {
          type: "workspace.create.response",
          payload: {
            requestId,
            workspace: null,
            error: error instanceof Error ? error.message : String(error),
            errorCode:
              error instanceof Error && "code" in error && typeof error.code === "string"
                ? error.code
                : undefined,
            setupTerminalId: null,
          },
        },
        source,
      );
    } finally {
      naming?.settle();
      await progress?.release();
    }
  }

  /**
   * The owner's answer to the switch confirmation's history-lookup question, when this socket may
   * give one. Any other answer is dropped, so the switch counts as one nobody confirmed.
   */
  private ownerHistoryLookupAnswer(
    msg: Extract<SessionInboundMessage, { type: "agent.profile.switch.request" }>,
    source: object | undefined,
  ): boolean | undefined {
    if (msg.historyLookups === undefined) return undefined;
    if (
      admitOwnerHistoryAnswer({
        principalId: this.principalId,
        credential: this.credentialFor(source),
        routed: this.hostLinkFor(source) !== null,
        callerAgentId: msg.callerAgentId,
      })
    )
      return msg.historyLookups;
    this.sessionLogger.warn(
      { agentId: msg.agentId, requestId: msg.requestId, credential: this.credentialFor(source) },
      "session: history lookup answer ignored; it did not come from the owner's app",
    );
    return undefined;
  }

  private async handleHistoryLookupDisableRequest(
    msg: Extract<SessionInboundMessage, { type: "agent.history_lookup.disable.request" }>,
  ): Promise<void> {
    const { agentId, requestId } = msg;
    try {
      const result = await this.agentManager.disableHistoryLookups(agentId);
      if (!result.live) await this.agentUpdates.emitStoredRecord(result.record);
      this.sessionLogger.info({ agentId }, "session: history lookups turned off");
      this.emit({
        type: "agent.history_lookup.disable.response",
        payload: { requestId, agentId, accepted: true, error: null },
      });
    } catch (error) {
      this.emit({
        type: "agent.history_lookup.disable.response",
        payload: {
          requestId,
          agentId,
          accepted: false,
          error: getErrorMessageOr(error, "Failed to turn off history lookups"),
        },
      });
    }
  }

  private async scheduleOrCancelSwitch(
    msg: Extract<SessionInboundMessage, { type: "agent.profile.switch.request" }>,
    switchProfile: () => Promise<{ outcome: string; error?: string | null }>,
  ): Promise<void> {
    if (
      !this.isOwnerAccountOrderSend() ||
      msg.callerAgentId !== undefined ||
      msg.dryRun ||
      msg.explanation !== undefined ||
      msg.sourceScope ||
      msg.recordedContext ||
      msg.stopTurn ||
      Boolean(msg.cancelAfterTurnId) === Boolean(msg.afterTurnId)
    )
      throw new Error("Only an owner may schedule or cancel a switch for this thread.");
    if (!this.messageQueue) throw new Error("Message queue is unavailable.");
    const { agentId, cancelAfterTurnId, afterTurnId } = msg;
    if (cancelAfterTurnId)
      return this.messageQueue.cancelScheduledSwitch(agentId, cancelAfterTurnId);
    const source = this.agentManager.getAgent(agentId);
    const settled = this.agentManager.profileSwitchBoundary(agentId, afterTurnId!);
    await this.messageQueue.scheduleProfileSwitch(
      agentId,
      msg,
      settled,
      async () => {
        if (!source || this.agentManager.getAgent(agentId)?.session !== source.session)
          throw new Error("This thread changed before switching.");
        const result = await switchProfile();
        if (result.outcome === "refused")
          throw new Error(result.error ?? "Profile switch refused.");
      },
      (err) => this.sessionLogger.error({ err, agentId }, "Scheduled profile switch failed"),
    );
  }

  private async stopAndSwitchProfile<T extends { outcome: string; error?: string | null }>(
    msg: Extract<SessionInboundMessage, { type: "agent.profile.switch.request" }>,
    switchProfile: () => Promise<T>,
  ): Promise<T> {
    if (
      !this.isOwnerAccountOrderSend() ||
      msg.callerAgentId !== undefined ||
      msg.dryRun ||
      msg.explanation !== undefined ||
      msg.sourceScope ||
      msg.recordedContext
    ) {
      throw new Error("Only an owner switching this thread can stop its turn.");
    }
    if (!this.messageQueue) throw new Error("Message queue is unavailable.");
    return this.messageQueue.withProfileSwitch(msg.agentId, async () => {
      await cancelAgentRunCommand(
        { agentManager: this.agentManager, logger: this.sessionLogger },
        msg.agentId,
      );
      const result = await switchProfile();
      if (result.outcome === "refused") throw new Error(result.error ?? "Profile switch refused.");
      return result;
    });
  }

  /** A plain switch; an out-of-date app learns why a busy thread keeps refusing it. */
  private async switchProfileForApp(
    msg: Extract<SessionInboundMessage, { type: "agent.profile.switch.request" }>,
    switchProfile: () => Promise<AgentProfileSwitchResult>,
    socket?: object,
  ): Promise<AgentProfileSwitchResult> {
    const result = await switchProfile();
    if (msg.dryRun || msg.callerAgentId !== undefined) return result;
    return explainOutdatedAppRefusal(result, {
      ownerApp: this.isOwnerAccountOrderSend(),
      stopsTurn: socket
        ? this.supportsForSource(CLIENT_CAPS.profileSwitchStopTurn, socket)
        : this.supports(CLIENT_CAPS.profileSwitchStopTurn),
    });
  }

  private assertProfileSwitchRouteRequest(
    msg: Extract<SessionInboundMessage, { type: "agent.profile.switch.request" }>,
  ): void {
    if (msg.routeProfile || msg.accountChosenByOwner) {
      const ownerSwitch = this.isOwnerAccountOrderSend() && msg.callerAgentId === undefined;
      if (
        !ownerSwitch ||
        !msg.profileId ||
        !msg.routeProfile ||
        !this.readProfileRouteFacts ||
        msg.recordedContext ||
        msg.dryRun
      ) {
        throw new Error("This request cannot use account order to switch profiles.");
      }
    }
  }

  private async handleAgentProfileSwitchRequest(
    msg: Extract<SessionInboundMessage, { type: "agent.profile.switch.request" }>,
    socket?: object,
  ): Promise<void> {
    const { agentId, requestId } = msg;
    const logFields = { agentId, requestId, provider: msg.provider, profileId: msg.profileId };
    this.sessionLogger.info(logFields, "session: agent.profile.switch.request");
    const ownerHistoryLookups = this.ownerHistoryLookupAnswer(msg, socket);
    try {
      this.assertProfileSwitchRouteRequest(msg);
      if (msg.callerAgentId && !msg.dryRun)
        await this.sessionPresetFence("session_switch_agent_profile", msg.callerAgentId, {
          kind: "change",
          targetAgentId: agentId,
          settings: true,
        });
      const actorId = this.actorPrincipalId();
      const sourceScope = msg.sourceScope;
      const actorLabel =
        actorId === "owner"
          ? undefined
          : (await this.servicePrincipals?.list())?.find((principal) => principal.id === actorId)
              ?.label;
      const switchProfile = () =>
        switchAgentProfileCommand(
          {
            agentManager: this.agentManager,
            agentStorage: this.agentStorage,
            logger: this.sessionLogger,
            providerSnapshotManager: this.providerSnapshotManager,
            getWorkspace: (workspaceId) => this.workspaceRegistry.get(workspaceId),
            getAgentProfiles: () => this.daemonConfigStore.get().agentProfiles ?? [],
            getSharedProviderConfig: () => this.daemonConfigStore.get(),
            readProfileRouteFacts: this.readProfileRouteFacts,
            validateSharedConfiguration: (selection) =>
              this.providerSnapshotManager.validateAgentConfiguration(selection),
          },
          msg,
          {
            includeResult: true,
            actor: { kind: "principal", id: actorId, label: actorLabel },
            ...(msg.callerAgentId ? { callerAgentId: msg.callerAgentId } : {}),
            serverId: this.serverId,
            ...(ownerHistoryLookups !== undefined ? { ownerHistoryLookups } : {}),
            // Only requests that carry a source precondition check scope.
            validateScope: sourceScope
              ? async (source) => {
                  if (
                    source.provider !== sourceScope.provider ||
                    source.cwd !== sourceScope.cwd ||
                    source.workspaceId !== sourceScope.workspaceId
                  ) {
                    throw new Error(
                      "Thread no longer matches the selected source account or workspace",
                    );
                  }
                  if (sourceScope.projectId) {
                    const workspace = source.workspaceId
                      ? await this.workspaceRegistry.get(source.workspaceId)
                      : undefined;
                    if (workspace?.projectId !== sourceScope.projectId)
                      throw new Error("Thread no longer belongs to the selected project");
                  }
                }
              : undefined,
          },
        );
      if (msg.afterTurnId || msg.cancelAfterTurnId) {
        await this.scheduleOrCancelSwitch(msg, switchProfile);
        this.emit({
          type: "agent.profile.switch.response",
          payload: { requestId, agentId, accepted: true, error: null },
        });
        return;
      }
      const result = msg.stopTurn
        ? await this.stopAndSwitchProfile(msg, switchProfile)
        : await this.switchProfileForApp(msg, switchProfile, socket);
      this.emit({
        type: "agent.profile.switch.response",
        payload: {
          requestId,
          agentId,
          accepted: result.outcome !== "refused",
          error: result.error ?? null,
          result,
        },
      });
    } catch (error) {
      this.sessionLogger.error({ err: error, ...logFields }, "session: agent.profile.switch error");
      this.emit({
        type: "agent.profile.switch.response",
        payload: {
          requestId,
          agentId,
          accepted: false,
          error: getErrorMessageOr(error, "Failed to switch the thread's account"),
        },
      });
    }
  }

  private async handleAgentProfileApplyUpdatesRequest(
    msg: Extract<SessionInboundMessage, { type: "agent.profile.apply_updates.request" }>,
  ): Promise<void> {
    const { requestId, dryRun = false } = msg;
    try {
      const settings = await readInstallationProfileConfig(this.daemonConfigStore.get());
      const authority = await this.daemonConfigStore.readInstallationSettingsAuthority();
      const installation = authority
        ? {
            definitions: authority.settings.skillLibrary ?? [],
            excludedIdentities:
              authority.settings.resourceExclusions[authority.serverId]?.skillIdentities ?? [],
          }
        : undefined;
      const items = await this.agentManager.applyProfileUpdates({
        profileId: msg.profileId,
        agentIds: msg.agentIds,
        dryRun,
        applyInstructions: msg.applyInstructions,
        applySkills: msg.applySkills,
        applyHelperCaps: msg.applyHelperCaps,
        applyQuotaReserve: msg.applyQuotaReserve,
        applyEffortAndPermissions: msg.applyEffortAndPermissions,
        settings,
        installation,
        ...(this.serverId ? { serverId: this.serverId } : {}),
      });
      this.emit({
        type: "agent.profile.apply_updates.response",
        payload: { requestId, dryRun, items, error: null },
      });
    } catch (error) {
      this.sessionLogger.error(
        { err: error, requestId, profileId: msg.profileId },
        "session: agent.profile.apply_updates error",
      );
      this.emit({
        type: "agent.profile.apply_updates.response",
        payload: {
          requestId,
          dryRun,
          items: [],
          error: getErrorMessageOr(error, "Failed to apply profile updates to threads"),
        },
      });
    }
  }

  /**
   * Only the owner may create a thread with restricted tool access. Checked before any
   * creation record is written; agent creation checks it again.
   */
  private assertMayRequestToolAccess(config: { toolAccess?: "none" }): void {
    if (config.toolAccess !== undefined && this.principalId !== "owner") {
      throw new SessionRequestError(
        "tool_access_forbidden",
        "Only the owner can create a thread without tools.",
      );
    }
  }

  private async handleCreateAgentRequest(
    msg: CreateAgentRequestMessage,
    source?: object,
  ): Promise<void> {
    try {
      this.assertMayRequestToolAccess(msg.config);
      let agent: AgentSnapshotPayload;
      if (msg.idempotencyKey !== undefined) {
        if (msg.initialPrompt !== undefined) {
          throw new Error("Idempotent creation requires sending the initial prompt separately");
        }
        const creation = await this.createRequestedAgent(
          { ...msg, type: "agent.create.request" },
          undefined,
          source,
        );
        if (creation.error || !creation.agent)
          throw new SessionRequestError(
            creation.errorCode ?? "unknown",
            creation.error ?? "Agent creation failed",
          );
        const record = await this.agentStorage.get(creation.agent.id);
        if (!record) throw new Error("Previously created agent no longer exists");
        agent = this.buildStoredAgentPayload(record);
      } else {
        const messageId = normalizeClientMessageId(msg.clientMessageId);
        if (messageId) {
          const { requestId: _requestId, ...payload } = msg;
          const agentId = await createAgentForMessage({
            home: this.paseoHome,
            principal: JSON.stringify([
              this.principalId ?? this.clientId,
              msg.callerAgentId ?? null,
            ]),
            messageId,
            payload,
            create: async (recordCreated) => {
              const created = await this.createSessionAgent(
                msg,
                undefined,
                undefined,
                recordCreated,
                source,
              );
              return created.agent.id;
            },
          });
          const existing = await this.getAgentPayloadById(agentId);
          if (!existing) {
            throw new AgentCreationRequestError(
              "The agent created for this message is no longer available. Submit a new message to start a new task.",
            );
          }
          agent = existing;
        } else {
          ({ agent } = await this.createSessionAgent(msg, undefined, undefined, undefined, source));
        }
      }
      this.emit({
        type: "status",
        payload: {
          status: "agent_created",
          agentId: agent.id,
          requestId: msg.requestId,
          agent,
        },
      });
    } catch (error) {
      const wireError = error instanceof SessionRequestError ? error : toWorktreeWireError(error);
      this.sessionLogger.error({ err: error }, "Failed to create agent");
      this.emit({
        type: "status",
        payload: {
          status: "agent_create_failed",
          requestId: msg.requestId,
          error: wireError.message,
          errorCode: wireError.code,
        },
      });
      this.emit({
        type: "activity_log",
        payload: {
          id: uuidv4(),
          timestamp: new Date(),
          type: "error",
          content: `Failed to create agent: ${wireError.message}`,
        },
      });
    }
  }

  private validatePublicAgentWorkspaceIntent(request: CreateAgentRequestMessage): void {
    if (request.worktree && (request.git !== undefined || request.worktreeName !== undefined))
      throw new Error("create_agent_request worktree cannot be combined with git options");
    if (request.internal)
      throw new Error(
        "Public internal agents were removed; create a background workspace instead.",
      );
    if (
      request.background !== undefined &&
      (request.workspaceId || (request.callerAgentId && !request.worktree))
    ) {
      throw new Error(
        "background is workspace creation intent; configure the selected workspace at creation.",
      );
    }
  }

  private needsRequestedAgentDirectory(
    msg: CreateAgentRequestMessage,
    worktree: CreateAgentRequestMessage["worktree"],
  ): boolean {
    return (
      Boolean(worktree || msg.git || msg.worktreeName) || (!msg.workspaceId && !msg.callerAgentId)
    );
  }

  private async createSessionAgent(
    msg: CreateAgentRequestMessage,
    agentId?: string,
    onAgentReady?: (agent: AgentSnapshotPayload) => Promise<void>,
    recordCreated?: (agentId: string) => Promise<void>,
    /** The socket that sent the request; host-link admission is decided from it alone. */
    source?: object,
  ): Promise<CreatedAgent> {
    const {
      config,
      worktreeName,
      initialPrompt,
      clientMessageId,
      outputSchema,
      worktree,
      autoArchive,
      images,
      attachments,
      env,
    } = msg;
    this.assertMayRequestToolAccess(config);
    this.assertMayAttachExecutionNodesAtCreate(msg, source);
    const forwardedGovernance = this.admitForwardedGovernance(msg, source);
    this.sessionLogger.info(
      { cwd: config.cwd, provider: config.provider, worktreeName },
      `Creating agent in ${config.cwd} (${config.provider})${
        worktreeName ? ` with worktree ${worktreeName}` : ""
      }`,
    );

    let createdWorktreeForCleanup: CreatePaseoWorktreeWorkflowResult | null = null;
    let createdAgentId: string | null = null;
    const naming = pendingFirstThread();
    try {
      const requestedCwd = resolve(config.cwd);
      const needsRequestedDirectory = this.needsRequestedAgentDirectory(msg, worktree);
      if (needsRequestedDirectory && !(await this.filesystem.isDirectory(requestedCwd))) {
        throw new Error(`Working directory does not exist or is not a directory: ${requestedCwd}`);
      }
      this.validatePublicAgentWorkspaceIntent(msg);
      const trimmedPrompt = initialPrompt?.trim();
      const { provisionalTitle } = resolveCreateAgentTitles({
        configTitle: config.title,
        initialPrompt: trimmedPrompt,
      });

      const firstAgentContext: FirstAgentContext = {
        ...(trimmedPrompt ? { prompt: trimmedPrompt } : {}),
        ...(attachments && attachments.length > 0 ? { attachments } : {}),
      };
      const workspacePromptTitle = resolveFirstAgentPromptTitle(firstAgentContext);
      const legacyGit = normalizeGitOptions(msg.git, msg.worktreeName);
      if (legacyGit && !legacyGit.createWorktree) {
        if (legacyGit.createNewBranch) {
          const baseBranch =
            legacyGit.baseBranch ??
            (await this.workspaceGitService.resolveDefaultBranch(config.cwd));
          await this.gitMutation.createBranchFromBase({
            cwd: config.cwd,
            baseBranch,
            newBranchName: legacyGit.newBranchName!,
          });
        } else if (legacyGit.baseBranch) {
          await this.gitMutation.checkoutExistingBranch(config.cwd, legacyGit.baseBranch);
        }
      }
      const createdWorktree = await this.createAgentLifecycleDispatch.createWorktreeForRequest({
        firstThread: naming.firstThread,
        cwd: config.cwd,
        target: worktree,
        git: msg.git,
        worktreeName: msg.worktreeName,
        firstAgentContext,
        background: msg.background,
        callerWorkspaceId: this.getCallerWorkspaceId(msg.callerAgentId),
      });
      createdWorktreeForCleanup = createdWorktree;
      const resolvedIntent = await this.resolveSessionCreateAgentIntent({
        request: msg,
        createdWorktree,
        workspacePromptTitle,
      });
      await this.checkSessionPresetFence(msg.callerAgentId, resolvedIntent, msg.labels);
      const resolvedCwd = resolve(resolvedIntent.config.cwd);
      if (!(await this.filesystem.isDirectory(resolvedCwd))) {
        throw new Error(`Working directory does not exist or is not a directory: ${resolvedCwd}`);
      }

      const { snapshot, liveSnapshot, initialPromptStarted } = await createAgentCommand(
        {
          agentManager: this.agentManager,
          agentStorage: this.agentStorage,
          logger: this.sessionLogger,
          paseoHome: this.paseoHome,
          worktreesRoot: this.worktreesRoot,
          providerSnapshotManager: this.providerSnapshotManager,
          getWorkspace: (workspaceId) => this.workspaceRegistry.get(workspaceId),
          getAgentProfiles: () => this.daemonConfigStore.get().agentProfiles ?? [],
          getSharedProviderConfig: () => this.daemonConfigStore.get(),
          validateSharedConfiguration: (selection) =>
            this.providerSnapshotManager.validateAgentConfiguration(selection),
          readProfileRouteFacts: this.readProfileRouteFacts,
          executionNodes: this.executionNodes,
        },
        {
          kind: "session",
          routeProfile: this.isOwnerAppNewThread(msg),
          sessionRequest: true,
          nodeLaunch: this.createNodeLaunch(msg, source),
          onAgentReady: async (agent) => {
            createdAgentId = agent.id;
            await onAgentReady?.(await this.buildAgentPayload(agent));
          },
          agentId,
          config: resolvedIntent.config,
          onCreated: async ({ agentId: registeredAgentId }) => {
            createdAgentId = registeredAgentId;
            // Before the first prompt, so the thread's first launch is already governed.
            if (forwardedGovernance)
              await this.recordForwardedGovernance(registeredAgentId, forwardedGovernance);
            await recordCreated?.(registeredAgentId);
            if (initialPrompt && !msg.callerAgentId && !msg.origin) {
              await this.ownerEvidence.record({
                taskId: registeredAgentId,
                principalId: this.principalId,
                clientId: this.clientId,
                messageId: clientMessageId ?? msg.requestId ?? uuidv4(),
                text: initialPrompt,
              });
            }
          },
          workspaceId: resolvedIntent.intent.workspaceId,
          initialPrompt,
          initialGoal: msg.initialGoal,
          origin: msg.callerAgentId ? "agent" : msg.origin,
          source: msg.callerAgentId
            ? { kind: "agent-message", agentId: msg.callerAgentId }
            : undefined,
          clientMessageId,
          outputSchema,
          images,
          attachments,
          labels: resolvedIntent.intent.labels,
          env,
          provisionalTitle,
          firstAgentContext,
        },
      );
      createdAgentId = snapshot.id;
      naming.bind(snapshot);
      // `snapshot` predates the initial prompt; subscribers keep the last state they receive.
      await this.agentUpdates.forwardLiveAgent(
        this.agentManager.getAgent(snapshot.id) ?? liveSnapshot,
      );
      if (resolvedIntent.createdDirectoryWorkspace && trimmedPrompt) {
        this.workspaceAutoName.scheduleForDirectory(
          {
            workspaceId: resolvedIntent.intent.workspaceId,
            cwd: resolvedIntent.config.cwd,
            firstAgentContext,
          },
          {
            firstThread: naming.firstThread,
            currentSelection: this.getFocusedAgentSelectionForCwd(resolvedIntent.config.cwd),
          },
        );
      }
      this.scheduleCreatedAgentNaming({
        agentId: snapshot.id,
        provider: snapshot.provider,
        workspaceId: resolvedIntent.intent.workspaceId,
        cwd: resolvedIntent.config.cwd,
        prompt: trimmedPrompt,
        provisionalTitle,
        chosenTitle: config.title,
        request: msg,
      });
      this.createAgentLifecycleDispatch.registerAutoArchiveIfRequested({
        autoArchive,
        agentId: snapshot.id,
        createdWorktree,
      });
      this.sessionLogger.info(
        { agentId: snapshot.id, provider: snapshot.provider },
        "Created agent",
      );
      return { agent: await this.buildAgentPayload(liveSnapshot), initialPromptStarted };
    } catch (error) {
      // Failures inside the create command are already recorded with their stage; this adds the
      // ones before it (directory, workspace intent, Node binding, preset fence).
      logLaunchFailure(
        this.sessionLogger,
        {
          path: "session",
          callerAgentId: msg.callerAgentId,
          profileId: config.profileId,
          provider: config.provider,
          stage: "request",
        },
        error,
      );
      await this.createAgentLifecycleDispatch.cleanupCreatedWorktreeAfterFailedAgentCreate({
        createdWorktree: createdWorktreeForCleanup,
        createdAgentId,
      });
      throw error;
    } finally {
      naming.settle();
    }
  }

  /**
   * Governance a Host forwarded with this create, if this session may supply it (#360 C2). A
   * refused value is dropped and logged; the create itself proceeds unchanged.
   */
  private admitForwardedGovernance(
    msg: CreateAgentRequestMessage,
    source: object | undefined,
  ): ForwardedGovernance | null {
    const decision = admitForwardedGovernance({
      governance: msg.forwardedGovernance,
      hostLink: this.hostLinkFor(source),
      callerAgentId: msg.callerAgentId,
      labels: msg.labels,
      serverId: this.serverId,
    });
    if (decision && "refused" in decision)
      this.sessionLogger.warn(
        {
          code: "forwarded_governance",
          reason: decision.refused,
          clientType: this.currentClientType() ?? null,
          claimed: msg.forwardedGovernance,
        },
        "Forwarded governance ignored",
      );
    return decision && "admitted" in decision ? decision.admitted : null;
  }

  /**
   * Stores admitted governance on the new thread. It only feeds the fence log, so a storage
   * failure is logged and never fails the create it describes.
   */
  private async recordForwardedGovernance(
    agentId: string,
    governance: ForwardedGovernance,
  ): Promise<void> {
    try {
      if (await this.agentStorage.recordForwardedGovernance(agentId, governance)) return;
      this.sessionLogger.warn(
        { code: "forwarded_governance", agentId },
        "Forwarded governance not recorded",
      );
    } catch (error) {
      this.sessionLogger.warn(
        { code: "forwarded_governance", agentId, err: error },
        "Forwarded governance not recorded",
      );
    }
  }

  /** An agent creating through the CLI is held to its worker preset like create_agent (#360). */
  private checkSessionPresetFence(
    callerAgentId: string | undefined,
    resolved: { config: { profileId?: string }; intent: { parentAgentId: string | null } },
    labels: Record<string, string> | undefined,
  ): Promise<void> {
    if (callerAgentId || !this.isOwnerAppClientSession()) assertNoReservedLabels(labels);
    assertMayWriteFolderLabel(labels, this.isOwnerAppAsOwner());
    return this.sessionPresetFence("session_create_agent", callerAgentId, {
      kind: "launch",
      profileId: resolved.config.profileId ?? null,
      detached: !resolved.intent.parentAgentId,
    });
  }

  /**
   * The preset fence for session requests that name their calling agent. The CLI names it from
   * PASEO_AGENT_ID, so a request without one is treated as the owner's (#525).
   */
  private sessionPresetFence(
    path: PresetFencePath,
    callerAgentId: string | undefined,
    request: PresetFenceRequest,
  ): Promise<void> {
    return checkPresetFence(
      {
        logger: this.sessionLogger,
        getAgent: (id) => this.agentManager.getAgent(id),
        getCached: (id) => this.agentStorage.getLoadedRecord(id),
        getStored: (id) => this.agentStorage.get(id),
        serverId: this.serverId,
      },
      path,
      callerAgentId,
      request,
    );
  }

  /**
   * `presetFence` is write-only here (#360). Only an owner app session may send it. It is saved
   * to its own file, never config.json, and takes effect at the next daemon restart, which goes
   * through the tracked restart approval. Every save and every refused attempt is logged with the
   * writer, the policy in force and the stored values before and after. Other settings in the same
   * request are applied as before.
   */
  private async setDaemonConfig(
    msg: Extract<SessionInboundMessage, { type: "set_daemon_config_request" }>,
    source?: object,
  ): Promise<void> {
    const { presetFence, ...rest } = msg.config;
    // Letting an unattended move land on a pay-per-use gateway spends money, so turning that on
    // needs the full owner fence: the owner's app with the daemon password on a direct socket.
    // Paid moves are on when the next model is on and gateways are "profile"; either control can
    // be what turns them on, so the check is on the result, not on one field. Lowering, or
    // sending the choice unchanged, needs only the owner's app below.
    this.refuseUnfencedPaidMoves(rest.usageRollover, source);
    if (!this.isOwnerAppClientSession(this.clientTypeFor(source) ?? this.currentClientType())) {
      if (Object.hasOwn(rest, "accountQuotaPolicy"))
        throw new Error("Only the owner's app can change the account quota policy.");
      // An agent or a command-line client must never switch model moves or gateway spending on.
      if (Object.hasOwn(rest, "usageRollover"))
        throw new Error(
          "Only the owner's app can change what happens when a thread runs out of usage.",
        );
      const changesAutomatic = Object.values(rest.providers ?? {}).some((provider) =>
        Object.hasOwn(provider, "automaticPrimary"),
      );
      const removesAutomatic = rest.removeProviders?.some(
        (id) => this.daemonConfigStore.get().providers[id]?.automaticPrimary !== undefined,
      );
      // The store independently admits full installation projections against coordinator state.
      if (changesAutomatic || removesAutomatic)
        throw new Error("Only the owner's app can change automatic primary account eligibility.");
    }
    if (Object.hasOwn(msg.config, "presetFence")) await this.savePresetFence(presetFence ?? null);
    // The stored choice may have changed while the fence was saved; judge it again just before the
    // write, which does not wait for anything before applying it.
    this.refuseUnfencedPaidMoves(rest.usageRollover, source);
    const config =
      Object.keys(rest).length > 0
        ? await this.daemonConfigStore.patchFromClient(rest)
        : this.daemonConfigStore.get();
    this.emit({
      type: "set_daemon_config_response",
      payload: { requestId: msg.requestId, config },
    });
  }

  private refuseUnfencedPaidMoves(
    change: Parameters<typeof raisesPaidMoves>[1],
    source: object | undefined,
  ): void {
    if (
      raisesPaidMoves(this.daemonConfigStore.get().usageRollover, change) &&
      !this.canMutateExecutionNodes(source)
    )
      throw new Error(
        "Allowing moves onto pay-per-use gateways needs the owner's app connected to the Host with its password.",
      );
  }

  private async savePresetFence(requested: PresetFencePolicy | null): Promise<void> {
    const stored = await readPresetFencePolicyFile(this.paseoHome);
    const fields = {
      code: "preset_fence_setting",
      writer: `${this.currentClientType() ?? "unknown"}:${this.clientId}`,
      inForce: effectivePresetFencePolicy() ?? null,
      before: stored.policy ?? null,
      requested,
    };
    if (!this.isOwnerAppClientSession()) {
      this.sessionLogger.warn(fields, "Preset fence setting change refused");
      throw new Error("Only the owner's app can change the preset fence setting.");
    }
    await writePresetFencePolicyFile(this.paseoHome, requested);
    this.sessionLogger.info(
      fields,
      "Preset fence setting saved; it applies at the next daemon restart",
    );
  }

  private async resolveSessionCreateAgentIntent(input: {
    request: CreateAgentRequestMessage;
    createdWorktree: CreatePaseoWorktreeWorkflowResult | null;
    workspacePromptTitle: string | null;
  }): Promise<ResolvedSessionCreateAgentIntent> {
    const { request, createdWorktree } = input;
    const callerAgent = request.callerAgentId
      ? this.agentManager.getAgent(request.callerAgentId)
      : null;
    if (request.callerAgentId && !callerAgent) {
      throw new Error(`Caller agent ${request.callerAgentId} not found`);
    }

    let config: AgentSessionConfig = request.config;

    const intent = await resolveCreateAgentIntent({
      explicitWorkspaceId: createdWorktree?.workspace.workspaceId ?? request.workspaceId,
      caller: callerAgent
        ? {
            id: callerAgent.id,
            cwd: callerAgent.cwd,
            workspaceId: callerAgent.workspaceId,
            labels: await savedLabelsForFiling(this.agentStorage, callerAgent),
          }
        : null,
      labels: request.labels,
      reuseDirectoryRecord: request.reuseDirectoryRecord,
      resolveWorkspace: async (workspaceId) => {
        if (createdWorktree?.workspace.workspaceId === workspaceId) {
          return { workspaceId, cwd: createdWorktree.workspace.cwd };
        }
        const workspace = await this.workspaceRegistry.get(workspaceId);
        if (!workspace || workspace.archivedAt) {
          throw new Error(`Workspace ${workspaceId} not found`);
        }
        return { workspaceId, cwd: workspace.cwd };
      },
      createWorkspace: async ({ reuseDirectoryRecord }) => ({
        workspaceId: await this.workspaceProvisioning.resolveOrCreateWorkspaceIdForCreateAgent({
          createdWorktree: null,
          cwd: config.cwd,
          initialTitle: input.workspacePromptTitle,
          background: request.background,
          callerWorkspaceId: callerAgent?.workspaceId,
          reuseDirectoryRecord,
        }),
        cwd: config.cwd,
      }),
    });
    config = await this.applyCreateAgentExecutionNodes(
      { ...config, cwd: intent.cwd },
      request,
      callerAgent,
    );

    return {
      config,
      intent,
      createdDirectoryWorkspace: !createdWorktree && !request.workspaceId && !callerAgent,
    };
  }

  private async applyCreateAgentExecutionNodes(
    baseConfig: AgentSessionConfig,
    request: CreateAgentRequestMessage,
    callerAgent: ManagedAgent | null,
  ): Promise<AgentSessionConfig> {
    // Server stays fail-closed on absent attachedNodeIds: threads started by agents,
    // schedules, Factory, CLI, or older clients get zero nodes unless explicitly attached.
    // The owner's app picker sends the explicit node list.
    let config = baseConfig;
    const nodeBinding = resolveThreadExecutionNodeBinding(request, callerAgent?.config);
    const inheritedFromParent = callerAgent !== null && request.attachedNodeIds === undefined;
    let resolvedPrimaryNodeId = nodeBinding.primaryNodeId;
    if (nodeBinding.attachedNodeIds !== undefined) {
      if (nodeBinding.attachedNodeIds.length > 0) {
        if (!this.executionNodes) {
          throw new Error("Execution node registry is unavailable on this daemon.");
        }
        const pinned = await validateAndPinCreateNodes(
          nodeBinding.attachedNodeIds,
          this.executionNodes,
          callerAgent?.config.attachedNodeFingerprints,
          inheritedFromParent,
        );
        config = { ...config, attachedNodeIds: pinned.attachedNodeIds };
        if (Object.keys(pinned.fingerprints).length > 0) {
          config = { ...config, attachedNodeFingerprints: pinned.fingerprints };
        }
        if (resolvedPrimaryNodeId && !pinned.attachedNodeIds.includes(resolvedPrimaryNodeId)) {
          resolvedPrimaryNodeId = undefined;
        }
        if (pinned.droppedUnknownNodeIds.length > 0) {
          this.sessionLogger.info(
            { droppedUnknownNodeIds: pinned.droppedUnknownNodeIds, callerAgentId: callerAgent?.id },
            "session: dropped removed execution nodes inherited from parent on thread create",
          );
        }
        for (const [nodeId, fp] of Object.entries(pinned.fingerprints)) {
          if (!callerAgent?.config.attachedNodeFingerprints?.[nodeId]) {
            this.sessionLogger.info(
              { nodeId, newFingerprintPrefix: fp.slice(0, 12), event: "create_pin" },
              "session: execution node certificate pinned on thread create",
            );
          }
        }
      } else {
        config = { ...config, attachedNodeIds: [] };
      }
    }
    if (resolvedPrimaryNodeId) {
      config = { ...config, primaryNodeId: resolvedPrimaryNodeId };
    }
    if (nodeBinding.hostExcluded) {
      config = { ...config, hostExcluded: true };
    }
    return config;
  }

  private async handleResumeAgentRequest(
    msg: Extract<SessionInboundMessage, { type: "resume_agent_request" }>,
  ): Promise<void> {
    const { handle, overrides, requestId } = msg;
    this.assertMayRequestToolAccess(overrides ?? {});
    if (!handle) {
      this.sessionLogger.warn("Resume request missing persistence handle");
      if (requestId) {
        this.emit({
          type: "rpc_error",
          payload: {
            requestId,
            requestType: msg.type,
            error: "Unable to resume agent: missing persistence handle",
            code: "agent_resume_failed",
          },
        });
      }
      this.emit({
        type: "activity_log",
        payload: {
          id: uuidv4(),
          timestamp: new Date(),
          type: "error",
          content: "Unable to resume agent: missing persistence handle",
        },
      });
      return;
    }
    this.sessionLogger.info(
      { sessionId: handle.sessionId, provider: handle.provider },
      `Resuming agent ${handle.sessionId} (${handle.provider})`,
    );
    try {
      const matched = await this.unarchiveAgentByHandle(handle);
      const recorded = matched?.record.persistence;
      if (
        !recorded ||
        (handle.nativeHandle &&
          handle.nativeHandle !== recorded.nativeHandle &&
          handle.nativeHandle !== recorded.sessionId)
      ) {
        await this.agentManager.assertPublicNativeHistory(handle, overrides?.cwd);
      }
      const effectiveOverrides = matched
        ? { ...buildConfigOverrides(matched.record), ...overrides }
        : overrides;
      let snapshot: ManagedAgent;
      try {
        snapshot = await this.agentManager.resumeAgentFromPersistence(handle, effectiveOverrides);
      } catch (error) {
        if (matched?.didUnarchive && matched.originalArchivedAt) {
          await this.agentManager.archiveSnapshot(matched.record.id, matched.originalArchivedAt);
        }
        throw error;
      }
      await unarchiveAgentState(this.agentStorage, this.agentManager, snapshot.id);
      await this.agentManager.hydrateTimelineFromProvider(snapshot.id);
      await this.agentUpdates.forwardLiveAgent(snapshot);
      const timelineSize = this.agentManager.getTimeline(snapshot.id).length;
      if (requestId) {
        const agentPayload = await this.buildAgentPayload(snapshot);
        this.emit({
          type: "status",
          payload: {
            status: "agent_resumed",
            agentId: snapshot.id,
            requestId,
            timelineSize,
            agent: agentPayload,
          },
        });
      }
    } catch (error) {
      const message = getErrorMessage(error);
      this.sessionLogger.error({ err: error }, "Failed to resume agent");
      if (requestId) {
        this.emit({
          type: "rpc_error",
          payload: {
            requestId,
            requestType: msg.type,
            error: message,
            code: isWorkspaceArchivedError(error) ? error.code : "agent_resume_failed",
          },
        });
      }
      this.emit({
        type: "activity_log",
        payload: {
          id: uuidv4(),
          timestamp: new Date(),
          type: "error",
          content: `Failed to resume agent: ${message}`,
        },
      });
    }
  }

  private async handleImportAgentRequest(
    msg: Extract<SessionInboundMessage, { type: "import_agent_request" }>,
  ): Promise<void> {
    if (!this.isOwnerAppClientSession()) assertNoReservedLabels(msg.labels);
    assertMayWriteFolderLabel(msg.labels, this.isOwnerAppAsOwner());
    const normalized = normalizeImportAgentRequest(msg);
    if ("error" in normalized) {
      this.emit({
        type: "status",
        payload: {
          status: "agent_create_failed",
          requestId: msg.requestId,
          error: normalized.error,
        },
      });
      return;
    }
    const { provider, providerHandleId, requestId } = normalized;
    this.sessionLogger.info(
      { providerHandleId, provider },
      `Importing agent ${providerHandleId} (${provider})`,
    );

    try {
      if (!normalized.cwd) {
        throw new Error("Import requires cwd from the selected provider session");
      }
      const { snapshot, timelineSize, createdWorkspace } = await importProviderSession({
        request: normalized,
        workspaceProvisioning: this.workspaceProvisioning,
        agentManager: this.agentManager,
        agentStorage: this.agentStorage,
        logger: this.sessionLogger,
      });
      if (createdWorkspace) {
        await this.registerWorkspaceForImportedAgent(createdWorkspace);
      }
      const agentPayload = await this.buildAgentPayload(snapshot);
      this.emit({
        type: "status",
        payload: {
          status: "agent_resumed",
          agentId: snapshot.id,
          requestId,
          timelineSize,
          agent: agentPayload,
        },
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.sessionLogger.error({ err: error }, "Failed to import agent");
      this.emit({
        type: "status",
        payload: {
          status: "agent_create_failed",
          requestId,
          error: message,
        },
      });
      this.emit({
        type: "activity_log",
        payload: {
          id: uuidv4(),
          timestamp: new Date(),
          type: "error",
          content: `Failed to import agent: ${message}`,
        },
      });
    }
  }

  private conversationImportDeps(): ConversationImportDeps {
    return {
      agentManager: this.agentManager,
      agentStorage: this.agentStorage,
      workspaceProvisioning: this.workspaceProvisioning,
      workspaceRegistry: this.workspaceRegistry,
      projectRegistry: this.projectRegistry,
      providerLabel: (provider) => this.providerSnapshotManager.getProviderLabel(provider),
      isDirectory: (path) => this.filesystem.isDirectory(path),
      logger: this.sessionLogger,
    };
  }

  private async handleFindImportConversationsRequest(
    msg: Extract<SessionInboundMessage, { type: "agent.import.find_conversations.request" }>,
  ): Promise<void> {
    const deps = this.conversationImportDeps();
    try {
      const found = await findImportableConversations(deps);
      this.emit({
        type: "agent.import.find_conversations.response",
        payload: {
          requestId: msg.requestId,
          conversations: found.conversations.map((conversation) =>
            toConversationPayload(deps, conversation),
          ),
          limitedProviders: found.limitedProviders,
          providerErrors: found.providerErrors,
          error: null,
        },
      });
    } catch (error) {
      this.sessionLogger.error({ err: error }, "Failed to find conversations to import");
      this.emit({
        type: "agent.import.find_conversations.response",
        payload: {
          requestId: msg.requestId,
          conversations: [],
          limitedProviders: [],
          providerErrors: [],
          error: error instanceof Error ? error.message : String(error),
        },
      });
    }
  }

  private async handleImportConversationsRequest(
    msg: Extract<SessionInboundMessage, { type: "agent.import.import_conversations.request" }>,
  ): Promise<void> {
    // A real run can be stopped, from this connection or one that replaced it.
    const run = msg.dryRun ? null : trackConversationImportRun(msg.requestId);
    // A long conversation, or a run waiting behind another batch, sends no results for a while;
    // a client that understands keep-alives hears every minute that the run is still going.
    const progress = { completed: 0, total: 0 };
    const keepAlive =
      run && this.clientCapabilities.has(CLIENT_CAPS.conversationImportKeepAlive)
        ? setInterval(
            () =>
              this.emit({
                type: "agent.import.import_conversations.update",
                payload: { requestId: msg.requestId, ...progress },
              }),
            CONVERSATION_IMPORT_KEEPALIVE_MS,
          )
        : null;
    try {
      const result = await importConversations(this.conversationImportDeps(), msg, {
        onItem: (item, completed, total) => {
          progress.completed = completed;
          progress.total = total;
          this.emit({
            type: "agent.import.import_conversations.update",
            payload: { requestId: msg.requestId, item, completed, total },
          });
        },
        onWorkspaceCreated: (workspace) => this.registerWorkspaceForImportedAgent(workspace),
        ...(run ? { shouldStop: run.shouldStop } : {}),
      });
      this.emit({
        type: "agent.import.import_conversations.response",
        payload: { requestId: msg.requestId, ...result, error: null },
      });
    } catch (error) {
      this.sessionLogger.error({ err: error }, "Failed to import conversations");
      this.emit({
        type: "agent.import.import_conversations.response",
        payload: {
          requestId: msg.requestId,
          dryRun: msg.dryRun === true,
          items: [],
          projects: [],
          otherProjectCount: 0,
          sources: [],
          error: error instanceof Error ? error.message : String(error),
        },
      });
    } finally {
      if (keepAlive) clearInterval(keepAlive);
      run?.release();
    }
  }

  private async handleCancelImportConversationsRequest(
    msg: Extract<SessionInboundMessage, { type: "agent.import.cancel_conversations.request" }>,
  ): Promise<void> {
    this.emit({
      type: "agent.import.cancel_conversations.response",
      payload: {
        requestId: msg.requestId,
        stopping: stopConversationImportRun(msg.importRequestId),
        error: null,
      },
    });
  }

  private async handleRefreshAgentRequest(
    msg: Extract<SessionInboundMessage, { type: "refresh_agent_request" }>,
  ): Promise<void> {
    const { agentId, requestId } = msg;
    this.sessionLogger.info({ agentId }, `Refreshing agent ${agentId} from persistence`);

    try {
      await this.restoreOwningWorkspaceForLegacyAgentRefresh(agentId);
      await unarchiveAgentState(this.agentStorage, this.agentManager, agentId);
      let snapshot: ManagedAgent;
      const existing = this.agentManager.getAgent(agentId);
      if (existing) {
        await this.interruptAgentIfRunning(agentId);
        snapshot = await this.agentManager.reloadAgentSession(agentId, undefined, {
          rehydrateFromDisk: true,
        });
      } else {
        const record = await this.agentStorage.get(agentId);
        if (!record) {
          throw new Error(`Agent not found: ${agentId}`);
        }
        const registeredProviderIds = this.providerSnapshotManager.listRegisteredProviderIds();
        if (!isStoredAgentProviderAvailable(record, registeredProviderIds)) {
          throw new Error(`Agent ${agentId} references unavailable provider '${record.provider}'`);
        }
        if (!toAgentPersistenceHandle(registeredProviderIds, record.persistence)) {
          throw new Error(`Agent ${agentId} cannot be refreshed because it lacks persistence`);
        }
        // Share the loader's per-agent in-flight operation with timeline fetches.
        // Unarchiving publishes the record before provider resume finishes, so
        // the agent pane can otherwise race this request and resume it twice.
        snapshot = await ensureAgentLoaded(agentId, {
          agentManager: this.agentManager,
          agentStorage: this.agentStorage,
          broadcastTimeline: true,
          logger: this.sessionLogger,
        });
      }
      await this.agentManager.hydrateTimelineFromProvider(agentId, { broadcast: true });
      await this.agentUpdates.forwardLiveAgent(snapshot);
      const timelineSize = this.agentManager.getTimeline(agentId).length;
      if (requestId) {
        this.emit({
          type: "status",
          payload: {
            status: "agent_refreshed",
            agentId,
            requestId,
            timelineSize,
          },
        });
      }
    } catch (error) {
      const message = getErrorMessage(error);
      this.sessionLogger.error({ err: error, agentId }, `Failed to refresh agent ${agentId}`);
      if (requestId) {
        let code = "agent_refresh_failed";
        if (isWorkspaceArchivedError(error)) {
          code = error.code;
        } else if (error instanceof WorktreeRequestError) {
          code = error.code;
        }
        this.emit({
          type: "rpc_error",
          payload: {
            requestId,
            requestType: msg.type,
            error: message,
            code,
          },
        });
      }
      this.emit({
        type: "activity_log",
        payload: {
          id: uuidv4(),
          timestamp: new Date(),
          type: "error",
          content: `Failed to refresh agent: ${message}`,
        },
      });
    }
  }

  private async handleCancelAgentRequest({
    agentId,
    requestId,
    rewindId,
    dismissRewindId,
  }: Extract<SessionInboundMessage, { type: "cancel_agent_request" }>): Promise<void> {
    this.sessionLogger.info({ agentId }, `Cancel request received for agent ${agentId}`);

    try {
      if (dismissRewindId) await this.agentManager.dismissRewind(agentId, dismissRewindId);
      else if (rewindId)
        await this.agentManager.cancelAgentRun(agentId, { reason: "manual", rewindId });
      else
        await cancelAgentRunCommand(
          { agentManager: this.agentManager, logger: this.sessionLogger },
          agentId,
        );
      if (requestId) {
        const agent = this.agentManager.getAgent(agentId);
        const payload = agent ? await this.buildAgentPayload(agent) : null;
        this.emit({
          type: "cancel_agent_response",
          payload: {
            requestId,
            agentId,
            agent: payload,
            error: null,
          },
        });
      }
    } catch (error) {
      if (requestId) {
        this.sessionLogger.error(
          { err: error, agentId },
          `Failed to cancel running agent on request for agent ${agentId}`,
        );
        const agent = this.agentManager.getAgent(agentId);
        const payload = agent ? await this.buildAgentPayload(agent) : null;
        this.emit({
          type: "cancel_agent_response",
          payload: {
            requestId,
            agentId,
            agent: payload,
            error: errorToFriendlyMessage(error),
          },
        });
      } else {
        this.handleAgentRunError(agentId, error, "Failed to cancel running agent on request");
      }
    }
  }

  private async handleAgentRewindRequest(
    msg: Extract<SessionInboundMessage, { type: "agent.rewind.request" }>,
    source?: object,
  ): Promise<void> {
    try {
      this.rewindInitiators.set(msg.agentId, source);
      await this.agentManager.rewind(msg.agentId, msg.messageId, msg.mode);
      this.emitForSource(
        {
          type: "agent.rewind.response",
          payload: {
            requestId: msg.requestId,
            agentId: msg.agentId,
            ok: true,
            error: null,
          },
        },
        source,
      );
    } catch (error) {
      this.emitForSource(
        {
          type: "agent.rewind.response",
          payload: {
            requestId: msg.requestId,
            agentId: msg.agentId,
            ok: false,
            ...(error instanceof RewindStoppedError ? { stopped: true } : {}),
            error: error instanceof Error ? error.message : "Failed to rewind agent",
          },
        },
        source,
      );
    } finally {
      this.rewindInitiators.delete(msg.agentId);
    }
  }

  private deliverTimelineReplacement(agentId: string, initiatingSource?: object): void {
    const agent = this.agentManager.getAgent(agentId);
    if (!agent) return;
    const timeline = this.agentManager.fetchTimeline(agentId, { limit: 0 });
    const epoch = timeline.epoch;

    if (this.clientSources.size === 0 || !this.onMessageToSource) {
      if (!this.supports(CLIENT_CAPS.timelineReplacementInvalidation)) {
        this.emitReconstructedTimelineRows(agentId, agent.provider, timeline.rows, epoch);
      }
      return;
    }

    for (const subscription of this.timelineSubscriptions.values()) {
      const source = subscription.owner.source;
      if (!subscription.agentIds.has(agentId)) continue;
      const modern = this.delivery.isModern(source);
      if (
        modern ||
        (source !== initiatingSource &&
          this.supportsForSource(CLIENT_CAPS.timelineReplacementInvalidation, source))
      ) {
        subscription.owner.emit({
          type: "agent.timeline.replacement",
          payload: { agentId, epoch },
        });
      }
    }
    // COMPAT(timelineReplacementInvalidation): added in v0.5.0, remove reconstructed replay after 2027-02-21.
    for (const [source, { capabilities }] of this.clientSources) {
      if (
        !this.delivery.isModern(source) &&
        !capabilities.has(CLIENT_CAPS.timelineReplacementInvalidation)
      ) {
        this.emitReconstructedTimelineRows(agentId, agent.provider, timeline.rows, epoch, source);
      }
    }
  }

  private emitReconstructedTimelineRows(
    agentId: string,
    provider: ManagedAgent["provider"],
    rows: AgentTimelineFetchResult["rows"],
    epoch: string,
    source?: object,
  ): void {
    for (const row of rows) {
      if (!this.supportsTimelineItem(row.item, source)) {
        continue;
      }
      const event = serializeAgentStreamEvent({
        type: "timeline",
        provider,
        item: row.item,
        ...(row.turnId ? { turnId: row.turnId } : {}),
        timestamp: row.timestamp,
      });
      if (!event) continue;
      this.emitForSource(
        {
          type: "agent_stream",
          payload: { agentId, event, timestamp: row.timestamp, seq: row.seq, epoch },
        },
        source,
      );
    }
  }

  private isPathWithinRoot(rootPath: string, candidatePath: string): boolean {
    const resolvedRoot = resolve(rootPath);
    const resolvedCandidate = resolve(candidatePath);
    if (resolvedCandidate === resolvedRoot) {
      return true;
    }
    return resolvedCandidate.startsWith(resolvedRoot + sep);
  }

  /**
   * Handle clearing agent attention flag
   */
  private async handleClearAgentAttention(
    agentId: string | string[],
    requestId?: string,
  ): Promise<void> {
    const agentIds = Array.isArray(agentId) ? agentId : [agentId];

    try {
      // Clearing attention updates an unloaded agent's record without starting its provider.
      await Promise.all(agentIds.map((id) => this.agentManager.clearAgentAttention(id)));
      if (requestId) {
        const agents = (
          await Promise.all(
            agentIds.map(async (id) => {
              const agent = this.agentManager.getAgent(id);
              if (agent) return this.buildAgentPayload(agent);
              const record = await this.agentStorage.get(id);
              return record ? this.buildStoredAgentPayload(record) : null;
            }),
          )
        ).filter((payload): payload is NonNullable<typeof payload> => payload !== null);
        this.emit({
          type: "clear_agent_attention_response",
          payload: {
            requestId,
            agentId,
            agents,
          },
        });
      }
    } catch (error) {
      this.sessionLogger.error({ err: error, agentIds }, "Failed to clear agent attention");
      // Don't throw - this is not critical
    }
  }

  /**
   * Handle client heartbeat for activity tracking
   */
  private handleClientHeartbeat(msg: {
    deviceType: "web" | "mobile";
    focusedAgentId: string | null;
    focusedTerminalId?: string | null;
    lastActivityAt: string;
    appVisible: boolean;
    appVisibilityChangedAt?: string;
    windowFocused?: boolean;
  }): void {
    const focusedTerminalId = msg.focusedTerminalId?.trim() || null;
    const appVisibilityChangedAt = msg.appVisibilityChangedAt
      ? new Date(msg.appVisibilityChangedAt)
      : new Date(msg.lastActivityAt);
    const lastActivityAt = new Date(msg.lastActivityAt);
    const metadata = this.currentClientMetadata();
    const previous = metadata.activity;
    // Apps also report on a timer, so only a changed report means new use, and the first report on
    // a connection proves none. An idle desktop app's time still creeps by up to a second, because
    // the system reports idle time in whole seconds.
    const hasNewUse =
      previous !== null &&
      (previous.focusedAgentId !== msg.focusedAgentId ||
        Math.abs(lastActivityAt.getTime() - previous.lastActivityAt.getTime()) > 1_000);
    metadata.activity = {
      deviceType: msg.deviceType,
      focusedAgentId: msg.focusedAgentId,
      focusedTerminalId,
      lastActivityAt,
      appVisible: msg.appVisible,
      appVisibilityChangedAt,
      // COMPAT(heartbeatWindowFocus): added 2026-12-24, drop the fallback after 2027-06-24 once supported apps report window focus.
      windowFocused: msg.windowFocused ?? true,
      usedAtMs: hasNewUse ? Date.now() : (previous?.usedAtMs ?? null),
    };
    if (msg.appVisible && focusedTerminalId) {
      void this.clearFocusedTerminalAttention(focusedTerminalId);
    }
    if (metadata.pushToken) {
      this.pushNotifications.renew(metadata.pushToken);
    }
  }

  private async clearFocusedTerminalAttention(terminalId: string): Promise<void> {
    const terminalManager = this.terminalManager;
    if (!terminalManager) {
      return;
    }
    try {
      await terminalManager.clearTerminalAttention(terminalId);
    } catch (error) {
      this.sessionLogger.warn({ err: error, terminalId }, "Failed to clear terminal attention");
    }
  }

  /**
   * Handle push token registration
   */
  private handleRegisterPushToken(token: string): void {
    this.currentClientMetadata().pushToken = token;
    this.pushNotifications.renew(token);
    this.sessionLogger.info("Registered push token");
  }

  private async handleQueueAttachmentRequest(
    msg: Extract<SessionInboundMessage, { type: "agent.queue.attachment.get.request" }>,
  ): Promise<void> {
    try {
      if (!this.messageQueue)
        throw new QueueStoreError("missing", "The message queue is unavailable.");
      if (!(await this.agentStorage.get(msg.agentId)))
        throw new QueueStoreError("missing", "The task no longer exists.");
      const captured = await this.messageQueue.attachment(msg);
      const downloadToken = msg.download
        ? this.queueDownloadTokens.issueToken({
            path: captured.path,
            absolutePath: resolve(captured.cwd, captured.path),
            fileName: captured.attachment.fileName,
            mimeType: captured.attachment.mimeType,
            size: captured.attachment.size,
          }).token
        : undefined;
      const file = { ...captured, ...(downloadToken ? { downloadToken } : {}) };
      this.emit({
        type: "agent.queue.attachment.get.response",
        payload: { requestId: msg.requestId, file, error: null },
      });
    } catch (error) {
      const code = error instanceof QueueStoreError ? error.code : "attachment_unavailable";
      const message = error instanceof Error ? error.message : "The attachment could not be read.";
      this.emit({
        type: "agent.queue.attachment.get.response",
        payload: { requestId: msg.requestId, file: null, error: { code, message } },
      });
    }
  }

  private async updateQueueSubscription(agentId: string, subscribed: boolean): Promise<void> {
    const source = this.delivery.currentSource;
    for (const subscription of this.queueSubscriptions.values()) {
      if (subscription.agentId === agentId && subscription.owner.source === source) {
        await subscription.owner.release();
      }
    }
    if (!subscribed || !this.messageQueue) return;
    // Keep the boolean queue API while tying its lifetime and delivery to the requesting socket.
    const owner = this.delivery.begin(
      "message-queue",
      undefined,
      (id) => {
        this.queueSubscriptions.get(id)?.unsubscribe();
        this.queueSubscriptions.delete(id);
      },
      `message-queue:${agentId}`,
    );
    const unsubscribe = this.messageQueue.subscribe(agentId, (snapshot) => {
      owner.emit({ type: "agent.queue.changed", payload: snapshot });
    });
    this.queueSubscriptions.set(owner.id, { agentId, owner, unsubscribe });
  }

  private updateOwnerQueueMark(input: {
    agentId: string;
    operation: QueueOperation;
    fromOwnerApp: boolean;
  }): void {
    const { agentId, operation, fromOwnerApp } = input;
    const removed =
      operation.kind === "delete" ||
      (operation.kind === "resolve" && operation.action === "discard");
    if (removed) this.agentManager.forgetOwnerQueuedMessage(agentId, operation.messageId);
    // The owner's own Send now and Retry also start one turn; automatic delivery never marks.
    const ownerAction =
      operation.kind === "enqueue" ||
      operation.kind === "edit" ||
      operation.kind === "send_now" ||
      (operation.kind === "resolve" && operation.action === "retry");
    if (ownerAction && fromOwnerApp) {
      this.agentManager.noteOwnerQueuedMessage(agentId, operation.messageId);
    }
  }

  private async handleMessageQueueRequest(
    msg: Extract<
      SessionInboundMessage,
      {
        type:
          | "agent.queue.read.request"
          | "agent.queue.mutate.request"
          | "agent.queue.subscribe.request";
      }
    >,
  ): Promise<void> {
    const responseType = {
      "agent.queue.read.request": "agent.queue.read.response",
      "agent.queue.mutate.request": "agent.queue.mutate.response",
      "agent.queue.subscribe.request": "agent.queue.subscribe.response",
    } as const;
    try {
      if (!this.messageQueue)
        throw new QueueStoreError("missing", "The message queue is unavailable.");
      const agent = await this.agentStorage.get(msg.agentId);
      if (!agent) throw new QueueStoreError("missing", "The task no longer exists.");
      if (this.isCleanedUp) return;
      if (msg.type === "agent.queue.mutate.request" && agent.archivedAt) {
        throw new QueueStoreError(
          "delivery_conflict",
          "Restore the task before changing its queue.",
        );
      }
      if (msg.type === "agent.queue.subscribe.request") {
        await this.updateQueueSubscription(msg.agentId, msg.subscribed);
      }
      const fromOwnerApp = this.isOwnerApp(this.delivery.currentSource);
      if (
        msg.type === "agent.queue.mutate.request" &&
        (msg.operation.kind === "set_review" || msg.operation.kind === "set_private") &&
        !fromOwnerApp
      ) {
        // What an agent may read ahead of delivery is the owner's choice alone.
        throw new QueueStoreError(
          "delivery_conflict",
          "Only the owner can change this, from an app signed in with this Host's password.",
        );
      }
      this.assertMayDeleteQueuedAnswer(msg);
      const snapshot =
        msg.type === "agent.queue.mutate.request"
          ? await this.messageQueue.mutate(msg.agentId, msg.operation, {
              beforeCommit: () =>
                this.ownerEvidence.record({
                  taskId: msg.agentId,
                  principalId: this.principalId,
                  clientId: this.clientId,
                  messageId: `queue:${msg.operation.operationId}`,
                  text:
                    msg.operation.kind === "enqueue" || msg.operation.kind === "edit"
                      ? msg.operation.text
                      : "",
                  queueOperation: msg.operation,
                }),
              // Queue review shows only what the owner typed, and is tied to today's account.
              composed:
                fromOwnerApp && (msg.operation.kind === "enqueue" || msg.operation.kind === "edit"),
              reviewScope:
                msg.operation.kind === "set_review"
                  ? (this.agentManager.queueReviewScope(msg.agentId) ?? undefined)
                  : undefined,
              afterCommit: () =>
                this.updateOwnerQueueMark({
                  agentId: msg.agentId,
                  operation: msg.operation,
                  fromOwnerApp,
                }),
            })
          : await this.messageQueue.read(msg.agentId);
      this.emit({
        type: responseType[msg.type],
        payload: { agentId: msg.agentId, requestId: msg.requestId, snapshot, error: null },
      });
    } catch (error) {
      const code = error instanceof QueueStoreError ? error.code : "queue_unavailable";
      const message = error instanceof Error ? error.message : "The queue operation failed.";
      this.emit({
        type: responseType[msg.type],
        payload: {
          agentId: msg.agentId,
          requestId: msg.requestId,
          snapshot: null,
          error: { code, message },
        },
      });
    }
  }

  /**
   * Deleting a queued answer reopens its question and clears the owner's saved answer, so it
   * needs what answering needs: agent bridges, tools and hubs share the daemon credential but
   * never speak for the owner.
   */
  private assertMayDeleteQueuedAnswer(msg: { type: string; operation?: QueueOperation }): void {
    const operation = msg.type === "agent.queue.mutate.request" ? msg.operation : undefined;
    if (operation?.kind !== "delete" || !answeredQuestionId(operation.messageId)) return;
    if (isOwnerAppClient(this.currentClientType())) return;
    throw new QueueStoreError(
      "delivery_conflict",
      "Only the owner's app can delete a queued answer to a question.",
    );
  }

  private async readControlChecklist(agentId: string) {
    if (this.agentManager.getAgent(agentId)) {
      return this.agentManager.readChecklist(agentId);
    }
    const record = await this.agentStorage.get(agentId);
    if (this.agentManager.getAgent(agentId)) {
      return this.agentManager.readChecklist(agentId);
    }
    if (!record) {
      throw new AgentNotFoundError(agentId);
    }
    return structuredClone(record.tasks ?? []);
  }

  private async handleChecklistRequest(
    msg: Extract<
      SessionInboundMessage,
      { type: "agent.checklist.get.request" | "agent.checklist.mutate.request" }
    >,
  ): Promise<void> {
    const type =
      msg.type === "agent.checklist.get.request"
        ? "agent.checklist.get.response"
        : "agent.checklist.mutate.response";
    try {
      if (msg.type === "agent.checklist.get.request") {
        const allTasks = await this.readControlChecklist(msg.agentId);
        const filtered = filterChecklistForGet(allTasks, msg.filter);
        const total = filtered.length;
        const offset = msg.offset ?? 0;
        const limit = msg.limit;
        const tasks =
          limit !== undefined ? filtered.slice(offset, offset + limit) : filtered.slice(offset);
        const hasMore = offset + tasks.length < total;
        this.emit({
          type,
          payload: {
            agentId: msg.agentId,
            requestId: msg.requestId,
            tasks,
            ...(msg.filter !== undefined || msg.offset !== undefined || msg.limit !== undefined
              ? { total, hasMore }
              : {}),
            error: null,
          },
        });
        return;
      }
      await ensureUnarchivedAgentLoaded(msg.agentId, {
        agentManager: this.agentManager,
        agentStorage: this.agentStorage,
        logger: this.sessionLogger,
      });
      const tasks = await this.agentManager.mutateChecklist(msg.agentId, msg.mutation);
      this.emit({
        type,
        payload: { agentId: msg.agentId, requestId: msg.requestId, tasks, error: null },
      });
    } catch (error) {
      this.emit({
        type,
        payload: {
          agentId: msg.agentId,
          requestId: msg.requestId,
          tasks: null,
          error: error instanceof Error ? error.message : "Checklist operation failed",
        },
      });
    }
  }

  /** Per-request authenticated owner check on the exact socket that sent the message. */
  private isAuthenticatedOwnerRequest(source: object | undefined): boolean {
    return (
      isOwnerAppClient(this.clientTypeFor(source)) &&
      this.principalId === "owner" &&
      this.credentialFor(source) === "password"
    );
  }

  private orphanReservationState(entry: { desired?: string; status?: string }): string {
    if (entry.desired !== "running") return "stopped";
    if (entry.status === "ready") return "ready";
    if (entry.status === "pending") return "starting";
    return "not_responding";
  }

  private async loadGlobalLiveBrokerSnapshot(): Promise<{
    brokerSupportsRetire?: boolean;
    brokerCapacity?: import("@getpaseo/protocol/previews").PreviewBrokerCapacity;
    orphanedReservations?: import("@getpaseo/protocol/previews").OrphanedPreviewReservation[];
  }> {
    const brokerStatus = await readPreviewBrokerStatus().catch(() => null);
    // Clients remember a false, so it is sent only when the broker itself says so. Without a
    // usable status the field is left out and the restart handler gives the reason.
    if (!brokerStatus) return {};
    const retireSupport = previewBrokerRetireSupport(brokerStatus);
    const activeWorkspaces = new Set(
      (await this.listActiveWorkspaceRefs()).map((workspace) => workspace.workspaceId),
    );
    const orphanedReservations: import("@getpaseo/protocol/previews").OrphanedPreviewReservation[] =
      [];
    for (const entry of brokerStatus.services.values()) {
      if (activeWorkspaces.has(entry.workspaceId)) continue;
      const origin = await readWorkspacePreviewOrigin(entry.workspaceId, entry.service).catch(
        () => null,
      );
      orphanedReservations.push({
        workspaceId: entry.workspaceId,
        service: entry.service,
        ...(origin ? { origin } : {}),
        state: this.orphanReservationState(entry),
        ...(entry.stopReason ? { stopReason: entry.stopReason } : {}),
        ...(entry.stoppedAt && entry.stoppedAt > 0
          ? { stoppedAt: new Date(entry.stoppedAt * 1000).toISOString() }
          : {}),
        ...(entry.error ? { error: entry.error } : {}),
      });
    }
    return {
      ...(retireSupport === "unknown"
        ? {}
        : { brokerSupportsRetire: retireSupport === "supported" }),
      ...(brokerStatus.capacity ? { brokerCapacity: brokerStatus.capacity } : {}),
      orphanedReservations,
    };
  }

  private projectPreviewsGalleryForClient(
    gallery: Awaited<ReturnType<NonNullable<AgentManager["previews"]>["galleryFor"]>>,
    source?: object,
  ) {
    // COMPAT(previewModels): older clients reject kind "model" in strict PreviewKindSchema.
    const supportsModels = source
      ? this.supportsForSource(CLIENT_CAPS.previewModels, source)
      : this.supports(CLIENT_CAPS.previewModels);
    if (supportsModels || !gallery.versions.some((version) => version.kind === "model")) {
      return gallery;
    }
    const versions = gallery.versions.filter((version) => version.kind !== "model");
    const visible = new Set(versions.map((version) => version.id));
    return {
      revision: gallery.revision,
      versions,
      variantSets: gallery.variantSets
        .filter((set) => set.versionIds.some((id) => visible.has(id)))
        .map((set) =>
          Object.assign({}, set, {
            versionIds: set.versionIds.filter((id) => visible.has(id)),
          }),
        ),
    };
  }

  private async handlePreviewsRequest(
    msg: Extract<
      SessionInboundMessage,
      { type: "previews.list.request" | "previews.action.request" }
    >,
    source?: object,
  ): Promise<void> {
    const previews = this.agentManager.previews;
    try {
      if (!previews) throw new Error("Previews are not available on this daemon.");
      if (msg.type === "previews.list.request") {
        let gallery: Awaited<ReturnType<typeof previews.galleryFor>>;
        if (msg.scope === "globalLiveUrls") {
          gallery = await previews.globalLiveUrls();
        } else if (msg.agentId) {
          gallery = await previews.galleryFor(msg.agentId);
        } else {
          gallery = { revision: 0, versions: [], variantSets: [] };
        }
        const brokerSnapshot =
          msg.scope === "globalLiveUrls" ? await this.loadGlobalLiveBrokerSnapshot() : {};
        this.emit({
          type: "previews.list.response",
          payload: {
            requestId: msg.requestId,
            gallery: this.projectPreviewsGalleryForClient(gallery, source),
            ...brokerSnapshot,
            error: null,
          },
        });
        return;
      }
      // Ratings, picks and pairing tickets are the owner's. Agent bridges, tools and hubs
      // share the daemon credential but never speak for the owner.
      if (!this.isOwnerAppClientSession())
        throw new Error("Rate and review previews from the Vorteo app.");
      const ownerAuthorized = this.isAuthenticatedOwnerRequest(source);
      if (msg.scope === "global") {
        if (!ownerAuthorized) {
          throw new Error(
            "Only an authenticated owner app session can delete artifacts across workspaces.",
          );
        }
        const { gallery } = await previews.actGlobal(msg.action);
        this.emit({
          type: "previews.action.response",
          payload: {
            requestId: msg.requestId,
            gallery: this.projectPreviewsGalleryForClient(gallery, source),
            error: null,
          },
        });
        return;
      }
      if (!msg.agentId) throw new Error("Reload Vorteo to use Previews.");
      const { gallery, ticket } = await previews.act(msg.action, msg.agentId, {
        allowUnloadedAuthorFallback: ownerAuthorized,
      });
      this.emit({
        type: "previews.action.response",
        payload: {
          requestId: msg.requestId,
          gallery: this.projectPreviewsGalleryForClient(gallery, source),
          ...(ticket ? { ticket } : {}),
          error: null,
        },
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : "The preview request failed.";
      this.emit(
        msg.type === "previews.list.request"
          ? {
              type: "previews.list.response",
              payload: { requestId: msg.requestId, gallery: null, error: message },
            }
          : {
              type: "previews.action.response",
              payload: { requestId: msg.requestId, gallery: null, error: message },
            },
      );
    }
  }

  private async handleQuestionAnswerRequest(
    msg: Extract<SessionInboundMessage, { type: "agent.questions.answer.request" }>,
  ): Promise<void> {
    const reply = (questions: AgentQuestion[] | null, error: string | null) =>
      this.emit({
        type: "agent.questions.answer.response",
        payload: { agentId: msg.agentId, requestId: msg.requestId, questions, error },
      });
    let replied = false;
    try {
      const answer = msg.answer.trim();
      if (!answer) throw new Error("Write an answer before sending it.");
      // Agent bridges, tools and hubs share the daemon credential but never speak for the owner.
      if (!this.isOwnerAppClientSession())
        throw new Error("Answer open questions from the Vorteo app.");
      await this.assertMaySettleRunQuestion(msg);
      // The reply goes out as soon as the answer is saved. Loading the thread and queueing the
      // answer for it follow; the owner does not wait for either.
      const questions = await this.agentManager.answerQuestion(
        msg.agentId,
        {
          questionId: msg.questionId,
          answer,
          answeredBy: `${this.currentClientType()}:${this.clientId}`,
          ...(msg.optionIds?.length ? { optionIds: msg.optionIds } : {}),
          ...(msg.note?.trim() ? { note: msg.note } : {}),
          ...(msg.source ? { source: msg.source } : {}),
          ...(msg.attachments?.length
            ? { attachments: msg.attachments, uploadsHome: this.paseoHome }
            : {}),
          ...(msg.shownFingerprint ? { shownFingerprint: msg.shownFingerprint } : {}),
        },
        {
          ensureLoaded: () =>
            ensureUnarchivedAgentLoaded(msg.agentId, {
              agentManager: this.agentManager,
              agentStorage: this.agentStorage,
              logger: this.sessionLogger,
            }),
          onSaved: (saved) => {
            replied = true;
            reply(saved, null);
          },
        },
      );
      if (!replied) reply(questions, null);
    } catch (error) {
      if (replied) {
        // Saved and already acknowledged. The thread's next load or a daemon start queues it.
        this.sessionLogger.warn(
          { err: error, agentId: msg.agentId, questionId: msg.questionId },
          "Open question answer saved; delivery is pending",
        );
        return;
      }
      reply(null, error instanceof Error ? error.message : "The answer could not be saved.");
    }
  }

  /**
   * What is answered to a graph run's question decides what the run does next, and may stop it. The
   * record says the owner decided, so it takes the same connection as Stop does.
   */
  private async assertMaySettleRunQuestion(msg: {
    agentId: string;
    questionId: string;
  }): Promise<void> {
    if (this.canUseGraphRuns(this.delivery.currentSource)) return;
    const questions = await this.agentManager.readQuestions(msg.agentId);
    if (!isRunQuestion(questions.find(({ id }) => id === msg.questionId))) return;
    throw new Error(
      "Only your own app (signed in with this Host's password, or connected directly on this machine to a desktop-managed or passwordless Host) can answer a run's question.",
    );
  }

  private async handleQuestionWithdrawRequest(
    msg: Extract<SessionInboundMessage, { type: "agent.questions.withdraw.request" }>,
  ): Promise<void> {
    const reply = (questions: AgentQuestion[] | null, error: string | null) =>
      this.emit({
        type: "agent.questions.withdraw.response",
        payload: { agentId: msg.agentId, requestId: msg.requestId, questions, error },
      });
    try {
      // Agent bridges, tools and hubs share the daemon credential but never speak for the owner.
      if (!this.isOwnerAppClientSession())
        throw new Error("Delete open questions from the Vorteo app.");
      await this.assertMaySettleRunQuestion(msg);
      await ensureUnarchivedAgentLoaded(msg.agentId, {
        agentManager: this.agentManager,
        agentStorage: this.agentStorage,
        logger: this.sessionLogger,
      });
      reply(await this.agentManager.dismissQuestion(msg.agentId, msg.questionId), null);
    } catch (error) {
      reply(null, error instanceof Error ? error.message : "The question could not be deleted.");
    }
  }

  /** Every client learns of the change from the thread's state; nothing is pushed or announced. */
  private async handleQuestionSetPostponedRequest(
    msg: Extract<SessionInboundMessage, { type: "agent.questions.set_postponed.request" }>,
  ): Promise<void> {
    const { agentId, questionId, postponed, requestId } = msg;
    const reply = (question: AgentQuestion | null, error: string | null) =>
      this.emit({
        type: "agent.questions.set_postponed.response",
        payload: {
          agentId,
          questionId,
          postponed,
          postponedAt: question?.postponedAt ?? null,
          ...(question ? { question } : {}),
          success: question !== null,
          error,
          requestId,
        },
      });
    try {
      // Hiding a question from the owner's list is the owner's choice alone. An agent, a tool or a
      // bridge that could make it would silence its own question or another thread's.
      if (!this.isOwnerAppAsOwner())
        throw new Error("Postpone open questions from the Vorteo app.");
      reply(await this.agentManager.setQuestionPostponed(agentId, { questionId, postponed }), null);
    } catch (error) {
      reply(null, error instanceof Error ? error.message : "The question could not be postponed.");
    }
  }

  private async handleAgentUsageLimitResumeRequest(
    msg: Extract<SessionInboundMessage, { type: "agent.usage_limit.set_resume.request" }>,
  ): Promise<void> {
    const reply = (hold: UsageLimitHold | null, error: string | null) =>
      this.emit({
        type: "agent.usage_limit.set_resume.response",
        payload: { agentId: msg.agentId, requestId: msg.requestId, hold, error },
      });
    try {
      await ensureAgentLoaded(msg.agentId, {
        agentManager: this.agentManager,
        agentStorage: this.agentStorage,
        logger: this.sessionLogger,
      });
      reply(await this.agentManager.setUsageLimitResume(msg.agentId, msg.action), null);
    } catch (error) {
      reply(null, error instanceof Error ? error.message : "The thread could not be updated.");
    }
  }

  private async handleHeavyJobStatusRequest(
    msg: Extract<SessionInboundMessage, { type: "heavy_jobs.get_status.request" }>,
  ): Promise<void> {
    const result = await this.heavyJobStatus.read();
    this.emit({
      type: "heavy_jobs.get_status.response",
      payload: { requestId: msg.requestId, ...result, readAt: Date.now() },
    });
  }

  private async handleAgentContextBreakdownRequest(
    msg: Extract<SessionInboundMessage, { type: "agent.context.get_breakdown.request" }>,
  ): Promise<void> {
    try {
      await ensureAgentLoaded(msg.agentId, {
        agentManager: this.agentManager,
        agentStorage: this.agentStorage,
        logger: this.sessionLogger,
      });
      const breakdown = await this.agentManager.readContextBreakdown(msg.agentId);
      this.emit({
        type: "agent.context.get_breakdown.response",
        payload: { agentId: msg.agentId, requestId: msg.requestId, breakdown, error: null },
      });
    } catch (error) {
      this.emit({
        type: "agent.context.get_breakdown.response",
        payload: {
          agentId: msg.agentId,
          requestId: msg.requestId,
          breakdown: null,
          error: error instanceof Error ? error.message : "Context breakdown unavailable",
        },
      });
    }
  }

  private async readAgentGoalState(
    agentId: string,
  ): Promise<import("@getpaseo/protocol/agent-goals").AgentGoalState> {
    if (this.agentManager.getAgent(agentId)) {
      return this.agentManager.readAgentGoal(agentId);
    }
    const record = await this.agentStorage.get(agentId);
    if (!record) {
      throw new AgentNotFoundError(agentId);
    }
    const providerFamily = this.agentManager.providerFamily?.(record.provider) ?? record.provider;
    if (providerFamily !== "codex") {
      throw new Error("This provider does not support goals");
    }
    if (record.queueGoalHold?.phase === "held") {
      return projectQueueGoalState(
        {
          status: "ready",
          goal: record.queueGoalHold.goal,
          observedAt: resolveStoredAgentUpdatedAt(record),
        },
        record.queueGoalHold,
      );
    }
    if (!record.persistence?.sessionId && !record.queueGoalHold) {
      return {
        status: "ready",
        goal: null,
        observedAt: resolveStoredAgentUpdatedAt(record),
      };
    }
    await ensureAgentLoaded(agentId, {
      agentManager: this.agentManager,
      agentStorage: this.agentStorage,
      logger: this.sessionLogger,
    });
    return this.agentManager.readAgentGoal(agentId);
  }

  private async handleAgentGoalRequest(
    msg: Extract<
      SessionInboundMessage,
      { type: "agent.goal.get.request" | "agent.goal.set.request" | "agent.goal.clear.request" }
    >,
  ): Promise<void> {
    const responseType = {
      "agent.goal.get.request": "agent.goal.get.response",
      "agent.goal.set.request": "agent.goal.set.response",
      "agent.goal.clear.request": "agent.goal.clear.response",
    } as const;
    try {
      let state: import("@getpaseo/protocol/agent-goals").AgentGoalState;
      if (msg.type === "agent.goal.get.request") {
        state = await this.readAgentGoalState(msg.agentId);
      } else {
        await ensureUnarchivedAgentLoaded(msg.agentId, {
          agentManager: this.agentManager,
          agentStorage: this.agentStorage,
          logger: this.sessionLogger,
        });
        if (msg.type === "agent.goal.set.request") {
          state = await this.setAgentGoalWithContext(msg);
        } else {
          state = await this.agentManager.clearAgentGoal(msg.agentId);
        }
      }
      this.emit({
        type: responseType[msg.type],
        payload: { agentId: msg.agentId, requestId: msg.requestId, state, error: null },
      });
    } catch (error) {
      this.emit({
        type: responseType[msg.type],
        payload: {
          agentId: msg.agentId,
          requestId: msg.requestId,
          state: null,
          error: error instanceof Error ? error.message : "Goal operation failed",
        },
      });
    }
  }

  private async setAgentGoalWithContext(
    msg: Extract<SessionInboundMessage, { type: "agent.goal.set.request" }>,
  ): Promise<import("@getpaseo/protocol/agent-goals").AgentGoalState> {
    const hasContext = (msg.images?.length ?? 0) > 0 || (msg.attachments?.length ?? 0) > 0;
    return setAgentGoalWithContext({
      manager: this.agentManager,
      agentId: msg.agentId,
      goal: msg.input,
      clientMessageId: msg.clientMessageId,
      sendContext: hasContext
        ? async () => {
            await sendPromptToAgent({
              agentManager: this.agentManager,
              agentStorage: this.agentStorage,
              agentId: msg.agentId,
              prompt: buildAgentPrompt(msg.input.objective ?? "", msg.images, msg.attachments),
              messageId: msg.clientMessageId ?? uuidv4(),
              // The owner's own goal: no floor holds it, as with any message they send.
              runOptions: { intent: "goal", ownerTurn: this.isOwnerAccountOrderSend() },
              activeTurnBehavior: "steer",
              logger: this.sessionLogger,
            });
          }
        : undefined,
    });
  }

  private buildPassiveCommandConfig(stored: StoredAgentRecord): AgentSessionConfig | null {
    const baseConfig = buildSessionConfig(stored, {
      validProviders: this.providerSnapshotManager.listRegisteredProviderIds({
        enabledOnly: true,
      }),
    });
    if (!baseConfig) {
      return null;
    }
    return {
      ...baseConfig,
      ...(stored.config?.skillSnapshot ? { skillSnapshot: stored.config.skillSnapshot } : {}),
      ...(stored.config?.factoryReviewHead
        ? { factoryReviewHead: stored.config.factoryReviewHead }
        : {}),
      ...(stored.config?.factoryCodexBoundary
        ? { factoryCodexBoundary: stored.config.factoryCodexBoundary }
        : {}),
    };
  }

  private async handleListCommandsRequest(
    msg: Extract<SessionInboundMessage, { type: "list_commands_request" }>,
  ): Promise<void> {
    const { agentId, requestId, draftConfig } = msg;
    this.sessionLogger.debug(
      { agentId, draftConfig },
      `Handling list commands request for agent ${agentId}`,
    );

    try {
      const existing = this.agentManager.getAgent(agentId);
      if (existing) {
        if (existing.session?.listCommands) {
          const commands = dedupeSlashCommands(await existing.session.listCommands());
          if (existing.config) {
            this.agentManager.recordCachedCommands?.(existing.config, commands);
          }
          this.emit({
            type: "list_commands_response",
            payload: {
              agentId,
              commands,
              error: null,
              requestId,
            },
          });
          return;
        }
        this.emit({
          type: "list_commands_response",
          payload: {
            agentId,
            commands: [],
            error: "Agent does not support listing commands",
            requestId,
          },
        });
        return;
      }

      const stored = await this.agentStorage.get(agentId);
      if (stored && !stored.archivedAt) {
        const sessionConfig = this.buildPassiveCommandConfig(stored);
        const commands = sessionConfig
          ? dedupeSlashCommands(await this.agentManager.listPassiveCommands(sessionConfig))
          : [];
        this.emit({
          type: "list_commands_response",
          payload: {
            agentId,
            commands,
            error: null,
            requestId,
          },
        });
        return;
      }

      if (draftConfig) {
        const sessionConfig: AgentSessionConfig = {
          provider: draftConfig.provider,
          cwd: expandTilde(draftConfig.cwd),
          ...(draftConfig.modeId ? { modeId: draftConfig.modeId } : {}),
          ...(draftConfig.model ? { model: draftConfig.model } : {}),
          ...(draftConfig.thinkingOptionId
            ? { thinkingOptionId: draftConfig.thinkingOptionId }
            : {}),
        };

        const commands = dedupeSlashCommands(
          await this.agentManager.listDraftCommands(sessionConfig),
        );
        this.emit({
          type: "list_commands_response",
          payload: {
            agentId,
            commands,
            error: null,
            requestId,
          },
        });
        return;
      }

      this.emit({
        type: "list_commands_response",
        payload: {
          agentId,
          commands: [],
          error: `Agent not found: ${agentId}`,
          requestId,
        },
      });
    } catch (error) {
      this.sessionLogger.error({ err: error, agentId, draftConfig }, "Failed to list commands");
      this.emit({
        type: "list_commands_response",
        payload: {
          agentId,
          commands: [],
          error: getErrorMessage(error),
          requestId,
        },
      });
    }
  }

  /** A named thread's config, loaded or stored; null when no such thread can be found. */
  private async storedConfigOf(identifier: string) {
    // A thread that cannot be found cannot be prompted; the request's own handler says so. A read
    // that fails is not "not found": it throws, and the request is refused.
    const resolved = await this.resolveAgentIdentifier(identifier);
    if (!resolved.ok) return null;
    return (
      this.agentManager.getAgent(resolved.agentId)?.config ??
      (await this.agentStorage.get(resolved.agentId))?.config ??
      null
    );
  }

  /** The thread a schedule prompts, when it targets an existing thread; null otherwise. */
  private readonly scheduleTargetOf: (scheduleId: string) => Promise<string | null>;

  /** The thread a request would make act, for the trust hold; null when it names none. */
  private async heldRequestTarget(msg: SessionInboundMessage): Promise<string | null> {
    if (msg.type === "schedule/create") {
      const target = msg.target as { type: string; agentId?: string };
      return (target.type === "self" || target.type === "agent") && target.agentId
        ? target.agentId
        : null;
    }
    if (
      msg.type === "schedule/update" ||
      msg.type === "schedule/run-once" ||
      msg.type === "schedule/resume"
    ) {
      return this.scheduleTargetOf(msg.scheduleId);
    }
    return "agentId" in msg && typeof msg.agentId === "string" ? msg.agentId : null;
  }

  /** Listings of named folders, by id, for this client; each is used for at most 15 minutes. */
  private readonly folderListings = new Map<string, FolderListing>();

  private folderImportDeps(): FolderImportDeps {
    const stateParent = dirname(this.paseoHome);
    return {
      ...this.conversationImportDeps(),
      installationRefusal: () => this.installationRefusal(),
      agentManager: this.agentManager,
      // The daemon user's home from the user database, never the HOME variable.
      home: userInfo().homedir,
      protectedFolders: async () => [
        this.paseoHome,
        // A managed installation keeps its state at <root>/state/<role>; the whole root is Vorteo's.
        ...(basename(stateParent) === "state" ? [dirname(stateParent)] : []),
      ],
      projectsFolders: async () =>
        this.projectsFolder
          ? [this.projectsFolder.config.root, ...this.projectsFolder.config.aliases]
          : [],
      claudeAccounts: async () =>
        (await this.agentManager.listProviderHomes("claude")).map(({ provider, home }) => ({
          providerId: provider,
          label: this.providerSnapshotManager.getProviderLabel(provider),
          home,
        })),
    };
  }

  /**
   * Until exclusions by the installer's mount record exist, an installation with a Dev container
   * refuses folder import: a Dev agent must never place a conversation that becomes a Host thread.
   * A missing, unreadable or unfamiliar record, or a state folder outside a managed layout, refuses too.
   */
  private async installationRefusal(): Promise<
    "installation_unknown" | "dev_container_present" | null
  > {
    const stateParent = dirname(this.paseoHome);
    // Only a managed installation, whose state sits at <root>/state/<role>, says what it holds.
    if (basename(stateParent) !== "state") return "installation_unknown";
    const file = join(dirname(stateParent), "coordinator.json");
    let text: string;
    try {
      text = await readFile(file, "utf8");
    } catch {
      return "installation_unknown";
    }
    try {
      const record = JSON.parse(text) as {
        public?: { environments?: Array<{ kind?: unknown }> };
      };
      const environments = record.public?.environments;
      if (!Array.isArray(environments) || environments.length === 0) return "installation_unknown";
      return environments.some((environment) => environment.kind !== "host")
        ? "dev_container_present"
        : null;
    } catch {
      return "installation_unknown";
    }
  }

  private forgetOldFolderListings(): void {
    const now = Date.now();
    for (const [id, listing] of this.folderListings) {
      if (now - listing.createdAt > FOLDER_LISTING_MAX_AGE_MS) this.folderListings.delete(id);
    }
  }

  /**
   * Lists a folder the owner named on the Host. Only his own app may ask, checked before any file
   * is touched; the reply goes only to the asking connection, and the log gets a code, not a path.
   */
  private async handleHostSourceFindRequest(
    msg: Extract<
      SessionInboundMessage,
      { type: "agent.import.host_source.find_conversations.request" }
    >,
  ): Promise<void> {
    const reply = (
      payload: Partial<
        Extract<
          SessionOutboundMessage,
          { type: "agent.import.host_source.find_conversations.response" }
        >["payload"]
      >,
    ): void => {
      this.delivery.reply({
        type: "agent.import.host_source.find_conversations.response",
        payload: {
          requestId: msg.requestId,
          listingId: null,
          conversations: [],
          projects: [],
          accounts: [],
          skipped: {},
          notShown: 0,
          stopped: null,
          signInFiles: false,
          code: null,
          error: null,
          ...payload,
        },
      });
    };
    if (!this.isOwnerApp(this.delivery.currentSource)) {
      reply({ code: "owner_only", error: "Only your own app can name a folder to bring in." });
      return;
    }
    try {
      const refusal = await this.installationRefusal();
      if (refusal) {
        reply({
          code: refusal,
          error:
            refusal === "dev_container_present"
              ? "Not available with a Dev container yet."
              : "Not available on this installation: its record could not be read.",
        });
        return;
      }
      const found = await findFolderConversations(this.folderImportDeps(), {
        folder: msg.folder,
      });
      if ("refused" in found) {
        this.sessionLogger.info({ code: found.refused }, "Folder import: folder refused");
        reply({ code: found.refused, error: null });
        return;
      }
      this.forgetOldFolderListings();
      this.folderListings.set(found.listingId, found);
      this.sessionLogger.info(
        { conversations: found.conversations.length, projects: found.projects.length },
        "Folder import: folder listed",
      );
      reply({
        listingId: found.listingId,
        conversations: found.conversations,
        projects: found.projects,
        accounts: found.accounts,
        skipped: found.skipped,
        notShown: found.notShown,
        stopped: found.stopped,
        signInFiles: found.signInFiles,
      });
    } catch (error) {
      this.sessionLogger.warn(
        { errorName: error instanceof Error ? error.name : "unknown" },
        "Folder import: listing failed",
      );
      reply({ code: "failed", error: "The folder could not be read." });
    }
  }

  /** Plans or runs a folder import. Owner only; a dry run changes nothing. */
  private async handleHostSourceImportRequest(
    msg: Extract<
      SessionInboundMessage,
      { type: "agent.import.host_source.import_conversations.request" }
    >,
  ): Promise<void> {
    const dryRun = msg.dryRun === true;
    const reply = (items: AgentImportHostSourceResult[], code: string | null) => {
      this.delivery.reply({
        type: "agent.import.host_source.import_conversations.response",
        payload: { requestId: msg.requestId, dryRun, items, code, error: null },
      });
    };
    if (!this.isOwnerApp(this.delivery.currentSource)) {
      reply([], "owner_only");
      return;
    }
    const listing = this.folderListings.get(msg.listingId);
    if (!listing) {
      reply([], "listing_expired");
      return;
    }
    try {
      // The installation may have changed since the listing: check it again
      // before anything is planned or copied, for a dry run too.
      const refusal = await this.installationRefusal();
      if (refusal) {
        reply([], refusal);
        return;
      }
      const result = await importFolderConversations(
        this.folderImportDeps(),
        listing,
        {
          dryRun,
          conversationIds: msg.conversationIds,
          destinations: msg.destinations,
          settings: msg.settings === "own" ? "own" : "account_default",
        },
        {
          onItem: (item, completed, total) => {
            this.delivery.reply({
              type: "agent.import.host_source.import_conversations.update",
              payload: { requestId: msg.requestId, item, completed, total },
            });
          },
        },
      );
      this.sessionLogger.info(
        {
          dryRun,
          planned: result.items.filter((item) => item.outcome === "will_import").length,
          imported: result.items.filter((item) => item.outcome === "imported").length,
          failed: result.items.filter((item) => item.outcome === "failed").length,
          code: result.code,
        },
        "Folder import: run finished",
      );
      reply(result.items, result.code);
    } catch (error) {
      this.sessionLogger.warn(
        { errorName: error instanceof Error ? error.name : "unknown" },
        "Folder import: run failed",
      );
      reply([], "failed");
    }
  }

  /**
   * The hold's decision for a request, or null, without waiting, when the request cannot reach a
   * held thread, so ordinary requests start as before.
   */
  private heldRequestDecision(msg: SessionInboundMessage, source: object | undefined) {
    const heldClass = heldRequestClassOf(msg.type);
    if (heldClass === "read" || heldClass === "any") return null;
    // Only a listed request, or an unlisted one that names a thread, can reach a held thread.
    const unlistedWithoutThread = !isListedHeldRequest(msg.type) && !("agentId" in msg);
    if (unlistedWithoutThread) return null;
    return this.importHoldDecision(msg, source, heldClass);
  }

  /**
   * While a thread brought in from a folder is held, only the owner's own app may prompt it, queue
   * a message for it or give it a goal. An agent, the command-line tool on the local credential,
   * a service or a routed connection is refused, whatever it says about itself.
   */
  private async importHoldDecision(
    msg: SessionInboundMessage,
    source: object | undefined,
    heldClass: "owner" | "refused",
  ): Promise<{
    refusal: { requestId: string; error: string } | null;
    /** The thread an owner-app request acts on, run in the manager's owner context. */
    ownerAppTarget?: string;
  }> {
    const targetId = await this.heldRequestTarget(msg);
    if (!targetId) return { refusal: null };
    const resolved = await this.resolveAgentIdentifier(targetId).catch(() => null);
    const agentId = resolved?.ok ? resolved.agentId : targetId;
    const requestId = "requestId" in msg && typeof msg.requestId === "string" ? msg.requestId : "";
    const claimedAgent =
      ("sourceAgentId" in msg && typeof msg.sourceAgentId === "string"
        ? msg.sourceAgentId
        : undefined) ??
      ("callerAgentId" in msg && typeof msg.callerAgentId === "string"
        ? msg.callerAgentId
        : undefined);
    const fromAgent = "origin" in msg && msg.origin === "agent";
    const config = await this.storedConfigOf(targetId);
    if (!config?.importHold) return { refusal: null };
    if (heldClass === "refused") {
      // Its text was never checked, so nothing copies it into a thread the hold does not cover.
      return {
        refusal: {
          requestId,
          error:
            "This thread was brought in from outside Vorteo and is held. Its conversation cannot be copied into another thread until you lift the hold.",
        },
      };
    }
    if (!fromAgent && this.isOwnerApp(source, claimedAgent)) {
      // Queue delivery needs a permit for the specific message, not the mutation's async context.
      if (msg.type === "agent.queue.mutate.request") return { refusal: null };
      return { refusal: null, ownerAppTarget: agentId };
    }
    return {
      refusal: {
        requestId,
        error:
          "This thread was brought in from outside Vorteo and is held. Only your own app can send it messages, answer its questions, schedule it or move it to another account until you lift the hold.",
      },
    };
  }

  /**
   * Whether this request comes from the owner's own app, by the rule owner commands and the
   * switch's history-lookup answer use. Requests that touch a folder outside Vorteo's accounts, and
   * answers to a held thread, accept nothing else.
   */
  private isOwnerApp(source: object | undefined, callerAgentId?: string): boolean {
    // The same rule as changing a thread's execution nodes or signing in to a provider: a direct,
    // password-authenticated browser or mobile app, neither routed nor a host link. The
    // command-line tool never counts, even with the daemon password.
    if (!this.canMutateExecutionNodes(source)) return false;
    return admitOwnerHistoryAnswer({
      principalId: this.principalId,
      credential: this.credentialFor(source),
      routed: this.hostLinkFor(source) !== null,
      callerAgentId,
    });
  }

  /**
   * Who may see runs of graphs, stop one, manage saved graphs and practice, and settle a run's
   * questions:
   * 1. The owner's own app signed in with the daemon password, on any network and through the
   *    relay (`isOwnerApp`).
   * 2. The owner's desktop app on a daemon it manages, authenticated with the memory-only spawn
   *    credential (`credential === "desktop"`) over a direct local connection.
   * 3. The owner's own app on a passwordless daemon (`credential === "open"`) over a direct local
   *    connection (loopback or local IPC with no proxy headers).
   *
   * Strictly refused: command-line, MCP, and hub clients, the on-disk local credential file
   * (`credential === "local"`), service principals, plugins, routed or host-linked connections,
   * remote/proxied/relay connections without a password, and calls without a verified socket.
   */
  canUseGraphRuns(source: object | undefined): boolean {
    if (this.isOwnerApp(source)) return true;
    if (!source) return false;
    if (
      !isOwnerAppClient(this.clientTypeFor(source)) ||
      this.principalId !== "owner" ||
      this.hostLinkFor(source) !== null ||
      this.routedFor(source) ||
      !this.isDirectLocalFor(source)
    ) {
      return false;
    }
    const credential = this.credentialFor(source);
    return credential === "desktop" || credential === "open";
  }

  /**
   * Manual worktree storage inspection and deletion stays strictly on the password-authenticated
   * owner app predicate, independent of graph-run access expansion.
   */
  canUseWorktreeStorage(source: object | undefined): boolean {
    return this.isOwnerApp(source);
  }

  /**
   * The owner lifts the trust hold on a thread brought in from a folder. Only his own app may: the
   * check runs before anything else, and the reply goes only to the connection that asked.
   */
  private async handleImportLiftHoldRequest(
    msg: Extract<SessionInboundMessage, { type: "agent.import.lift_hold.request" }>,
  ): Promise<void> {
    const source = this.delivery.currentSource;
    const reply = (lifted: boolean, code: string | null, error: string | null): void => {
      this.delivery.reply({
        type: "agent.import.lift_hold.response",
        payload: { requestId: msg.requestId, agentId: msg.agentId, lifted, code, error },
      });
    };
    if (!this.isOwnerApp(source)) {
      reply(false, "owner_only", "Only your own app can lift this hold.");
      return;
    }
    if (msg.acknowledged !== true) {
      reply(false, "needs_acknowledgement", "Update the app to lift this hold.");
      return;
    }
    try {
      await this.agentManager.liftImportHold(msg.agentId, { acknowledged: true });
      reply(true, null, null);
    } catch (error) {
      reply(false, "failed", getErrorMessage(error));
    }
  }

  /**
   * The owner turns a thread's delete check off or on. Only the owner's own app may, either way: the check
   * runs before anything else, so an agent's tools, the command line, a linked host or a session
   * without the password learns nothing about the thread and changes nothing.
   */
  private async handleDeleteCheckSetRequest(
    msg: Extract<SessionInboundMessage, { type: "agent.delete_check.set.request" }>,
  ): Promise<void> {
    const { agentId, requestId, off } = msg;
    const reply = (accepted: boolean, code: string | null, error: string | null): void => {
      this.delivery.reply({
        type: "agent.delete_check.set.response",
        payload: { requestId, agentId, accepted, code, error },
      });
    };
    if (!this.isOwnerApp(this.delivery.currentSource)) {
      this.sessionLogger.warn({ agentId, off }, "Refused a change of a thread's delete check");
      reply(false, "owner_only", "Only your own app, signed in directly, can change this.");
      return;
    }
    if (off && msg.acknowledged !== true) {
      reply(false, "needs_acknowledgement", "Confirm this in the app first.");
      return;
    }
    try {
      await ensureUnarchivedAgentLoaded(agentId, {
        agentManager: this.agentManager,
        agentStorage: this.agentStorage,
        logger: this.sessionLogger,
      });
      await this.agentManager.setDeleteCheck(agentId, { off });
      reply(true, null, null);
    } catch (error) {
      reply(false, "failed", getErrorMessage(error));
    }
  }

  /**
   * Handle agent permission response from user
   */
  private async handleAgentPermissionResponse(
    agentId: string,
    requestId: string,
    response: AgentPermissionResponse,
  ): Promise<void> {
    try {
      const source = this.delivery.currentSource;
      await respondToAgentPermission({
        agentManager: this.agentManager,
        agentId,
        requestId,
        response,
        ownerAdmitted: this.isOwnerApp(source),
        mayBeOwner: true,
        logger: this.sessionLogger,
      });
      // COMPAT(ownedSubscriptions): added in v0.8.0, remove after 2027-03-09.
      // Legacy clients consume the single domain resolution; modern request outcomes
      // are independent of whether this socket (or its logical Session) observes it.
      if (this.delivery.isModern(this.delivery.currentSource)) {
        this.delivery.reply({
          type: "agent_permission_resolved",
          payload: { agentId, requestId, resolution: response },
        });
      }
    } catch (error) {
      this.sessionLogger.error(
        { err: error, agentId, requestId },
        "Failed to respond to permission",
      );
      this.emit({
        type: "activity_log",
        payload: {
          id: uuidv4(),
          timestamp: new Date(),
          type: "error",
          content: `Failed to respond to permission: ${getErrorMessage(error)}`,
        },
      });
      throw error;
    }
  }

  private async handleProjectDirectoryBrowseRequest(
    msg: Extract<SessionInboundMessage, { type: "project.directory.browse.request" }>,
  ): Promise<void> {
    try {
      const payload = await browseProjectDirectories(
        msg,
        await projectDirectoryEnvironment(await this.projectsFolderBrowseContext()),
      );
      this.emit({ type: "project.directory.browse.response", payload });
    } catch (error) {
      this.sessionLogger.error({ err: error }, "Invalid host filesystem configuration");
      this.emit({
        type: "project.directory.browse.response",
        payload: {
          roots: [],
          directory: null,
          error:
            "Host folder configuration is invalid. Review the installation's shared-folder configuration.",
          errorCode: "configuration_error",
          requestId: msg.requestId,
        },
      });
    }
  }

  private async handleDirectorySuggestionsRequest(msg: DirectorySuggestionsRequest): Promise<void> {
    const { query, limit, requestId, cwd, includeFiles, includeDirectories, matchMode } = msg;

    try {
      const workspaceCwd = cwd?.trim();
      const searchesWorkspace = Boolean(workspaceCwd);
      const homeRoot = process.env.HOME ?? homedir();
      // readdir on TCC-protected folders under ~/Library blocks forever for a process that cannot
      // show a consent prompt, and each blocked call holds a libuv threadpool thread.
      const excludedDiscoveryPaths =
        !searchesWorkspace && process.platform === "darwin" ? [join(homeRoot, "Library")] : [];
      const entries = await searchDirectoryEntries({
        // New projects come from the Projects folder, so searches start there.
        root: workspaceCwd
          ? expandTilde(workspaceCwd)
          : (this.projectsFolder?.config.root ?? process.env.HOME ?? homedir()),
        query,
        pathFormat: searchesWorkspace ? "relative" : "absolute",
        pathQueryPolicy: searchesWorkspace ? "slashes" : "rooted",
        blankQueryBehavior: searchesWorkspace ? "children" : "none",
        rootAliases: searchesWorkspace || this.projectsFolder ? [] : ["~"],
        traversableHiddenDirectoryNames: searchesWorkspace
          ? WORKSPACE_SEARCH_HIDDEN_DIRECTORIES
          : [],
        confidentResultScanThreshold: searchesWorkspace ? undefined : 5_000,
        respectGitIgnore: searchesWorkspace,
        excludedDiscoveryPaths,
        includeFiles,
        includeDirectories,
        matchMode,
        limit,
      });
      const directories = entries
        .filter((entry) => entry.kind === "directory")
        .map((entry) => entry.path);
      this.emit({
        type: "directory_suggestions_response",
        payload: {
          directories,
          entries,
          error: null,
          requestId,
        },
      });
    } catch (error) {
      this.emit({
        type: "directory_suggestions_response",
        payload: {
          directories: [],
          entries: [],
          error: error instanceof Error ? error.message : String(error),
          requestId,
        },
      });
    }
  }

  private async handlePaseoWorktreeListRequest(
    msg: Extract<SessionInboundMessage, { type: "paseo_worktree_list_request" }>,
  ): Promise<void> {
    return handleWorktreeListRequest(
      {
        emit: (message) => this.emit(message),
        paseoHome: this.paseoHome,
        workspaceGitService: this.workspaceGitService,
      },
      msg,
    );
  }

  private async handlePaseoWorktreeArchiveRequest(
    msg: Extract<SessionInboundMessage, { type: "paseo_worktree_archive_request" }>,
  ): Promise<void> {
    return handleWorktreeArchiveRequest(
      {
        paseoHome: this.paseoHome,
        paseoWorktreesBaseRoot: this.worktreesRoot,
        github: this.github,
        workspaceGitService: this.workspaceGitService,
        agentManager: this.agentManager,
        agentStorage: this.agentStorage,
        findWorkspaceIdForCwd: (cwd) => this.findWorkspaceIdForCwd(cwd),
        listActiveWorkspaces: () => this.listActiveWorkspaceRefs(),
        listRetainedFactoryWorkspaces: () => this.listRetainedFactoryWorkspaceRefs(),
        archiveWorkspaceRecord: (workspaceId) => this.archiveWorkspaceRecord(workspaceId),
        emit: (message) => this.emit(message),
        emitWorkspaceUpdatesForWorkspaceIds: (workspaceIds) =>
          this.emitWorkspaceUpdatesForWorkspaceIds(workspaceIds),
        markWorkspaceArchiving: (workspaceIds, archivingAt) =>
          this.markWorkspaceArchiving(workspaceIds, archivingAt),
        clearWorkspaceArchiving: (workspaceIds) => this.clearWorkspaceArchiving(workspaceIds),
        killTerminalsForWorkspace: (workspaceId) =>
          this.terminalController.killTerminalsForWorkspace(workspaceId),
        workspaceLock: this.workspaceLock,
        sessionLogger: this.sessionLogger,
      },
      msg,
    );
  }

  private async listTerminalActivityContributions(): Promise<
    Array<{ cwd: string; workspaceId?: string; activity: TerminalActivity | null }>
  > {
    const terminalManager = this.terminalManager;
    if (!terminalManager) {
      return [];
    }
    const directories = terminalManager.listDirectories();
    const terminalsByDirectory = await Promise.all(
      directories.map((cwd) => terminalManager.getTerminals(cwd)),
    );
    return terminalsByDirectory.flat().map((session) => {
      const contribution: { cwd: string; workspaceId?: string; activity: TerminalActivity | null } =
        {
          cwd: session.cwd,
          activity: session.getActivity(),
        };
      if (session.workspaceId) {
        contribution.workspaceId = session.workspaceId;
      }
      return contribution;
    });
  }

  /**
   * Build the current agent list payload (live + persisted), optionally filtered by labels.
   */
  private listAgentPayloads(
    filter?: Parameters<AgentDirectory["list"]>[0],
  ): Promise<AgentSnapshotPayload[]> {
    return this.agentDirectory.list(filter);
  }

  private async resolveAgentIdentifier(
    identifier: string,
  ): Promise<{ ok: true; agentId: string } | { ok: false; notFound: boolean; error: string }> {
    const trimmed = identifier.trim();
    if (!trimmed) {
      return { ok: false, notFound: false, error: "Agent identifier cannot be empty" };
    }

    // An internal agent, live or recently archived, is addressable by its exact
    // id and nothing else: the caller that created it holds the id, and no
    // listing ever includes it.
    if (this.agentManager.getAgent(trimmed) || this.agentManager.getRetiredInternalAgent(trimmed)) {
      return { ok: true, agentId: trimmed };
    }

    const stored = await this.agentStorage.list();
    const storedRecords = stored.filter((record) => !record.internal);
    const knownIds = new Set<string>();
    for (const record of storedRecords) {
      knownIds.add(record.id);
    }
    for (const agent of this.agentManager.listAgents()) {
      knownIds.add(agent.id);
    }

    if (knownIds.has(trimmed)) {
      return { ok: true, agentId: trimmed };
    }

    const prefixMatches = Array.from(knownIds).filter((id) => id.startsWith(trimmed));
    if (prefixMatches.length === 1) {
      return { ok: true, agentId: prefixMatches[0] };
    }
    if (prefixMatches.length > 1) {
      return {
        ok: false,
        notFound: false,
        error: `Agent identifier "${trimmed}" is ambiguous (${prefixMatches
          .slice(0, 5)
          .map((id) => id.slice(0, 8))
          .join(", ")}${prefixMatches.length > 5 ? ", …" : ""})`,
      };
    }

    const titleMatches = storedRecords.filter((record) => record.title === trimmed);
    if (titleMatches.length === 1) {
      return { ok: true, agentId: titleMatches[0].id };
    }
    if (titleMatches.length > 1) {
      return {
        ok: false,
        notFound: false,
        error: `Agent title "${trimmed}" is ambiguous (${titleMatches
          .slice(0, 5)
          .map((r) => r.id.slice(0, 8))
          .join(", ")}${titleMatches.length > 5 ? ", …" : ""})`,
      };
    }

    return { ok: false, notFound: true, error: `Agent not found: ${trimmed}` };
  }

  /**
   * An agent that is no longer live, in its settled form: the retained snapshot
   * of a recently archived internal agent, else its stored record. Null when
   * neither exists, and for a stored internal record, which is never served.
   */
  private async readSettledAgent(
    agentId: string,
  ): Promise<{ record: StoredAgentRecord; lastMessage: string | null } | null> {
    const retired = this.agentManager.getRetiredInternalAgent(agentId);
    if (retired) {
      return { record: retired.record, lastMessage: retired.lastMessage };
    }
    const record = await this.agentStorage.get(agentId);
    if (!record || record.internal) {
      return null;
    }
    return { record, lastMessage: await this.agentManager.getLastAssistantMessage(agentId) };
  }

  private async getAgentPayloadById(agentId: string): Promise<AgentSnapshotPayload | null> {
    const live = this.agentManager.getAgent(agentId);
    if (live) {
      const payload = await this.buildAgentPayload(live);
      return this.isProviderVisibleToClient(payload.provider) ? payload : null;
    }

    const settled = await this.readSettledAgent(agentId);
    if (!settled) {
      return null;
    }
    const payload = this.buildStoredAgentPayload(settled.record);
    return this.isProviderVisibleToClient(payload.provider) ? payload : null;
  }

  private async resolveDelegationRootWorkspaceId(agentId: string): Promise<string | null> {
    const seen = new Set<string>();
    let currentAgentId = agentId;

    while (true) {
      if (seen.has(currentAgentId)) {
        return null;
      }
      seen.add(currentAgentId);

      const live = this.agentManager.getAgent(currentAgentId);
      const source = live ?? (await this.agentStorage.get(currentAgentId));
      if (!source) {
        return null;
      }
      if ("archivedAt" in source && source.archivedAt) {
        return null;
      }

      const parentAgentId = getParentAgentIdFromLabels(source.labels);
      if (!parentAgentId) {
        return source.workspaceId ?? null;
      }
      currentAgentId = parentAgentId;
    }
  }

  private async buildActiveProjectPlacementsByWorkspaceId(): Promise<
    Map<string, ProjectPlacementPayload>
  > {
    const [persistedWorkspaces, persistedProjects] = await Promise.all([
      this.workspaceRegistry.list(),
      this.projectRegistry.list(),
    ]);
    const projectsById = new Map(
      persistedProjects.map((project) => [project.projectId, project] as const),
    );
    const placementsByWorkspaceId = new Map<string, ProjectPlacementPayload>();

    // Use the same membership policy as the workspace directory: moving a workspace
    // preserves its backing project even when that original project is archived.
    const activeWorkspaces = activeWorkspaceRecords(persistedWorkspaces, persistedProjects);
    const pairs = activeWorkspaces.flatMap((workspace) => {
      const project = projectsById.get(workspace.projectId);
      if (!project) return [];
      return [{ workspace, project }];
    });
    const placements = await Promise.all(
      pairs.map(({ workspace, project }) =>
        this.buildProjectPlacementForWorkspace(workspace, project),
      ),
    );
    for (let i = 0; i < pairs.length; i += 1) {
      placementsByWorkspaceId.set(pairs[i].workspace.workspaceId, placements[i]);
    }

    return placementsByWorkspaceId;
  }

  private async collectFetchAgentsEntries(params: {
    candidates: AgentSnapshotPayload[];
    limit: number;
    getPlacement: (workspaceId: string | undefined) => Promise<ProjectPlacementPayload | null>;
    filter: AgentUpdatesFilter | undefined;
    search?: string;
    messageSearch?: { query: string; index: TranscriptTextIndex };
  }): Promise<{ entries: FetchAgentsResponseEntry[]; messageSearchSkipped: number }> {
    const { candidates, limit, getPlacement, filter, search, messageSearch } = params;
    const matchedEntries: FetchAgentsResponseEntry[] = [];
    let messageSearchSkipped = 0;
    let skippedAtCursor = 0;
    let messageSearchExamined = 0;
    const batchSize = 25;
    for (
      let start = 0;
      start < candidates.length && matchedEntries.length <= limit;
      start += batchSize
    ) {
      const batch = candidates.slice(start, start + batchSize);
      const batchEntries = await Promise.all(
        batch.map(async (agent) => {
          const project = await getPlacement(agent.workspaceId);
          return project ? { agent, project } : null;
        }),
      );
      const rows = batchEntries.flatMap((entry) =>
        entry && matchesAgentUpdatesFilter({ agent: entry.agent, project: entry.project, filter })
          ? [{ entry, nameMatch: !search || matchesAgentHistoryQuery(search, entry) }]
          : [],
      );
      // A query that matches few names would otherwise read every transcript in the history,
      // on the event loop, for one keystroke. Past the budget the remaining sessions are
      // reported as not searched, which the client already surfaces.
      // One pass over the batch's remaining sessions, so reading transcripts overlaps instead
      // of serializing one file at a time behind the rows ahead of it.
      const messageResults = messageSearch
        ? await Promise.all(
            rows.map((row) => {
              if (row.nameMatch) return Promise.resolve(null);
              const { agent } = row.entry;
              if (
                messageSearchExamined >= MESSAGE_SEARCH_SESSION_BUDGET ||
                !agent.persistence?.sessionId ||
                isPrivateAcceptanceWorkspace(agent.cwd) ||
                this.agentManager.isPrivateFactoryAcceptance(agent.id) ||
                !isClaudeFamily(agent.persistence.provider ?? agent.provider, (provider) =>
                  this.agentManager.providerFamily(provider),
                )
              ) {
                return Promise.resolve(UNSEARCHED_SESSION);
              }
              messageSearchExamined += 1;
              return messageSearch.index.match(row.entry.agent, messageSearch.query);
            }),
          )
        : [];
      for (const [index, row] of rows.entries()) {
        const resolved = resolveSearchedEntry(row, messageResults[index] ?? null);
        if (!resolved.entry) {
          if (resolved.notFullySearched) messageSearchSkipped += 1;
          continue;
        }
        matchedEntries.push(resolved.entry);
        if (matchedEntries.length === limit) skippedAtCursor = messageSearchSkipped;
        if (matchedEntries.length > limit) {
          // The next page starts at the cursor and counts the skipped rows in this lookahead.
          return { entries: matchedEntries, messageSearchSkipped: skippedAtCursor };
        }
      }
    }
    return { entries: matchedEntries, messageSearchSkipped };
  }

  /**
   * The message-text search this request asked for, when it asked for one and this session may
   * have it. Absent means names only, which is every `fetch_agents_request`.
   *
   * History needs only `workspace.read`, while reading a conversation needs an `agent.read`
   * grant for that exact agent. Message excerpts are conversation content, so a service session
   * is refused outright rather than handed name-only results it would report as a text search.
   */
  private resolveMessageSearch(
    request: AgentDirectoryRequestMessage,
    search: string,
  ): { query: string; index: TranscriptTextIndex } | undefined {
    if (!agentDirectorySearchesMessages(request)) return undefined;
    if (this.isRestrictedPrincipal()) {
      throw new SessionRequestError(
        "message_search_forbidden",
        "Searching message text needs an agent grant, which daemon-wide workspace access is not.",
      );
    }
    if (!search || !this.transcriptTextIndex) return undefined;
    return { query: search, index: this.transcriptTextIndex };
  }

  private async listFetchAgentsEntries(
    request: AgentDirectoryRequestMessage,
    only?: (agent: AgentSnapshotPayload) => boolean,
  ): Promise<{
    entries: FetchAgentsResponseEntry[];
    pageInfo: FetchAgentsResponsePageInfo;
    searchTruncated?: boolean;
    messageSearchSkipped?: number;
  }> {
    const filter =
      request.type === "fetch_agent_history_request" &&
      request.filter?.includeArchived === undefined
        ? { ...request.filter, includeArchived: true }
        : request.filter;
    const scope = request.type === "fetch_agents_request" ? request.scope : undefined;
    const sort = this.agentsPager.normalizeSort(request.sort);

    let agents = await this.listAgentPayloads({
      labels: filter?.labels,
      includeArchived: filter?.includeArchived,
      includeBackground:
        filter?.includeBackground ||
        (request.type === "fetch_agents_request" && request.includeBackground),
      includeUnavailablePersisted: true,
    });
    const activePlacementsByWorkspaceId =
      scope === "active" ? await this.buildActiveProjectPlacementsByWorkspaceId() : null;
    if (activePlacementsByWorkspaceId) {
      agents = agents.filter(
        (agent) =>
          !agent.archivedAt &&
          agent.workspaceId != null &&
          activePlacementsByWorkspaceId.has(agent.workspaceId),
      );
    }

    const placementByWorkspaceId = new Map<string, Promise<ProjectPlacementPayload | null>>();
    const getPlacement = (
      workspaceId: string | undefined,
    ): Promise<ProjectPlacementPayload | null> => {
      if (!workspaceId) {
        return Promise.resolve(null);
      }
      if (activePlacementsByWorkspaceId) {
        return Promise.resolve(activePlacementsByWorkspaceId.get(workspaceId) ?? null);
      }
      const existing = placementByWorkspaceId.get(workspaceId);
      if (existing) {
        return existing;
      }
      const placementPromise = this.buildProjectPlacementForWorkspaceId(workspaceId);
      placementByWorkspaceId.set(workspaceId, placementPromise);
      return placementPromise;
    };

    const search = agentDirectorySearchQuery(request);
    const messageSearch = this.resolveMessageSearch(request, search);
    let candidates = selectAgents(agents, only);
    candidates.sort((left, right) => this.agentsPager.compare(left, right, sort));
    const cursorToken = request.page?.cursor;
    if (cursorToken) {
      const cursor = this.decodeAgentCursor(cursorToken, sort);
      candidates = candidates.filter(
        (agent) => this.agentsPager.compareWithCursor(agent, cursor, sort) > 0,
      );
    }

    const limit = request.page?.limit ?? 200;

    const { entries: matchedEntries, messageSearchSkipped } = await this.collectFetchAgentsEntries({
      candidates,
      limit,
      getPlacement,
      filter,
      search,
      messageSearch,
    });

    const pagedEntries = matchedEntries.slice(0, limit);
    const hasMore = matchedEntries.length > limit;
    const nextCursor =
      hasMore && pagedEntries.length > 0
        ? this.agentsPager.encode(pagedEntries[pagedEntries.length - 1].agent, sort)
        : null;

    return {
      entries: pagedEntries,
      pageInfo: {
        nextCursor,
        prevCursor: request.page?.cursor ?? null,
        hasMore,
      },
      ...optionalSkippedCount(messageSearchSkipped),
    };
  }

  private readonly agentsPager = new SortablePager<
    AgentSnapshotPayload,
    FetchAgentsRequestSort["key"]
  >({
    validKeys: FETCH_AGENTS_SORT_KEYS,
    defaultSort: [{ key: "updated_at", direction: "desc" }],
    label: "fetch_agents",
    getId: (agent) => agent.id,
    getSortValue: (agent, key): number | string => {
      switch (key) {
        case "status_priority":
          return getAgentStatusPriority({
            status: agent.status,
            pendingPermissionCount: agent.pendingPermissions?.length ?? 0,
            requiresAttention: agent.requiresAttention,
            attentionReason: agent.attentionReason ?? null,
            usageLimitHeld: hasActiveUsageLimitHold({
              usageLimitHold: agent.usageLimitHold,
              quotaPausedAt: agent.quotaPausedAt,
            }),
          });
        case "created_at":
          return Date.parse(agent.createdAt);
        case "updated_at":
          return Date.parse(agent.updatedAt);
        case "title":
          return agent.title?.toLocaleLowerCase() ?? "";
      }
    },
  });

  private decodeAgentCursor(token: string, sort: SortSpec<FetchAgentsRequestSort["key"]>[]) {
    try {
      return this.agentsPager.decode(token, sort);
    } catch (error) {
      if (error instanceof CursorError) {
        throw new SessionRequestError("invalid_cursor", error.message);
      }
      throw error;
    }
  }

  private async describeWorkspaceRecord(
    workspace: PersistedWorkspaceRecord,
    projectRecord?: PersistedProjectRecord | null,
  ): Promise<WorkspaceDescriptorPayload> {
    const resolvedProjectRecord =
      projectRecord ?? (await this.projectRegistry.get(workspace.projectId));

    let diffStat: { additions: number; deletions: number } | null = null;
    const snapshot = this.workspaceRuntimeStore.get(workspace.cwd);
    if (snapshot?.git.diffStat) {
      diffStat = snapshot.git.diffStat;
    }

    const worktreeSlug =
      workspace.isPaseoOwnedWorktree && workspace.worktreeRoot
        ? basename(workspace.worktreeRoot)
        : undefined;

    const projectColor = resolveProjectColorPayload(resolvedProjectRecord);
    return {
      id: workspace.workspaceId,
      projectId: workspace.projectId,
      projectMembership: workspace.projectMembership,
      ...factoryMembershipForDescriptor({ workspace, serverId: this.serverId }),
      ...systemFieldsForDescriptor(workspace, resolvedProjectRecord),
      projectDisplayName: resolvedProjectRecord
        ? resolveProjectDisplayName(resolvedProjectRecord)
        : workspace.projectId,
      projectCustomName: resolvedProjectRecord?.customName ?? null,
      projectCustomIconRevision: resolvedProjectRecord?.customIconRevision ?? null,
      ...(projectColor ? { projectColor } : {}),
      projectRootPath: resolvedProjectRecord?.rootPath ?? workspace.cwd,
      workspaceDirectory: workspace.cwd,
      setupStatus: this.workspaceSetupObservation.status(workspace),
      worktreeSlug,
      projectKind: (resolvedProjectRecord?.kind ?? "directory") === "git" ? "git" : "non_git",
      workspaceKind: workspace.kind,
      name: resolveWorkspaceDisplayName(workspace),
      title: workspace.title,
      pinnedAt: workspace.pinnedAt,
      protected: workspace.protected === true,
      ...(workspace.labels && workspace.labels.length > 0 ? { labels: workspace.labels } : {}),
      background: workspace.background,
      archivingAt: null,
      status: "done",
      statusEnteredAt: null,
      activityAt: null,
      createdAt: workspace.createdAt,
      diffStat,
      scripts: await this.buildWorkspaceScriptPayloadSnapshot(workspace, resolvedProjectRecord),
      ...(resolvedProjectRecord
        ? {
            project: await this.buildProjectPlacementForWorkspace(workspace, resolvedProjectRecord),
          }
        : {}),
    };
  }

  private buildWorkspaceGitRuntimePayload(
    snapshot: WorkspaceGitRuntimeSnapshot,
  ): NonNullable<WorkspaceDescriptorPayload["gitRuntime"]> | null {
    if (!snapshot.git.isGit) {
      return null;
    }

    return {
      currentBranch: snapshot.git.currentBranch,
      remoteUrl: snapshot.git.remoteUrl,
      isPaseoOwnedWorktree: snapshot.git.isPaseoOwnedWorktree,
      isDirty: snapshot.git.isDirty,
      aheadBehind: snapshot.git.aheadBehind,
      aheadOfOrigin: snapshot.git.aheadOfOrigin,
      behindOfOrigin: snapshot.git.behindOfOrigin,
    };
  }

  private buildWorkspaceGitHubRuntimePayload(
    snapshot: WorkspaceGitRuntimeSnapshot,
  ): NonNullable<WorkspaceDescriptorPayload["githubRuntime"]> {
    return {
      featuresEnabled: snapshot.forge.featuresEnabled,
      pullRequest: snapshot.forge.pullRequest,
      error: snapshot.forge.error,
    };
  }

  private async describeWorkspaceRecordWithGitData(
    workspace: PersistedWorkspaceRecord,
    projectRecord?: PersistedProjectRecord | null,
  ): Promise<WorkspaceDescriptorPayload> {
    const base = await this.describeWorkspaceRecord(workspace, projectRecord);
    const snapshot = this.workspaceRuntimeStore.get(workspace.cwd);
    if (!snapshot) {
      return base;
    }

    const checkout = checkoutLiteFromGitSnapshot(workspace.cwd, snapshot.git);
    const displayName = deriveWorkspaceDisplayName({ cwd: workspace.cwd, checkout });

    return {
      ...base,
      name: resolveWorkspaceName({ title: workspace.title, derivedDisplayName: displayName }),
      diffStat: snapshot.git.diffStat ?? null,
      gitRuntime: this.buildWorkspaceGitRuntimePayload(snapshot) ?? undefined,
      githubRuntime: this.buildWorkspaceGitHubRuntimePayload(snapshot),
      // Reuse the forge already resolved on the snapshot (probe-aware; GitHub-only
      // resolves to "github") so the sidebar/hover-card brand mark matches the
      // status projection without a second resolve.
      forge: snapshot.forge.forge,
    };
  }

  private async describeCreatedWorktreeWorkspace(
    result: CreatePaseoWorktreeResult,
  ): Promise<WorkspaceDescriptorPayload> {
    const projectRecord = await this.projectRegistry.get(result.workspace.projectId);
    const projectColor = resolveProjectColorPayload(projectRecord);
    return {
      id: result.workspace.workspaceId,
      projectId: result.workspace.projectId,
      projectMembership: result.workspace.projectMembership,
      projectDisplayName: projectRecord
        ? resolveProjectDisplayName(projectRecord)
        : result.workspace.projectId,
      projectCustomName: projectRecord?.customName ?? null,
      projectCustomIconRevision: projectRecord?.customIconRevision ?? null,
      ...(projectColor ? { projectColor } : {}),
      projectRootPath: projectRecord?.rootPath ?? result.repoRoot,
      workspaceDirectory: result.workspace.cwd,
      setupStatus: this.workspaceSetupObservation.status(result.workspace),
      worktreeSlug: basename(result.worktree.worktreePath),
      projectKind: projectRecord?.kind ?? "git",
      workspaceKind: result.workspace.kind,
      background: result.workspace.background,
      name: resolveWorkspaceName({
        title: result.workspace.title,
        derivedDisplayName: result.worktree.branchName || result.workspace.displayName,
      }),
      title: result.workspace.title,
      pinnedAt: result.workspace.pinnedAt,
      protected: result.workspace.protected === true,
      ...(result.workspace.labels && result.workspace.labels.length > 0
        ? { labels: result.workspace.labels }
        : {}),
      archivingAt: null,
      status: "done",
      statusEnteredAt: result.workspace.createdAt,
      activityAt: null,
      createdAt: result.workspace.createdAt,
      lastUserMessageAt: null,
      diffStat: { additions: 0, deletions: 0 },
      scripts: [],
      gitRuntime: {
        currentBranch: result.worktree.branchName || null,
        remoteUrl: null,
        isPaseoOwnedWorktree: true,
        isDirty: false,
        aheadBehind: null,
        aheadOfOrigin: null,
        behindOfOrigin: null,
      },
      githubRuntime: null,
    };
  }

  private async buildWorkspaceDescriptor(input: {
    workspace: PersistedWorkspaceRecord;
    projectRecord?: PersistedProjectRecord | null;
    includeGitData: boolean;
  }): Promise<WorkspaceDescriptorPayload> {
    if (input.includeGitData && input.workspace.kind !== "directory") {
      return this.describeWorkspaceRecordWithGitData(input.workspace, input.projectRecord);
    }
    return this.describeWorkspaceRecord(input.workspace, input.projectRecord);
  }

  markWorkspaceArchiving(workspaceIds: Iterable<string>, archivingAt: string): void {
    this.workspaceDirectory.markArchiving(workspaceIds, archivingAt);
  }

  clearWorkspaceArchiving(workspaceIds: Iterable<string>): void {
    this.workspaceDirectory.clearArchiving(workspaceIds);
  }

  private async buildWorkspaceDescriptorMap(options: {
    includeGitData: boolean;
    workspaceIds?: Iterable<string>;
  }): Promise<Map<string, WorkspaceDescriptorPayload>> {
    return this.workspaceDirectory.buildDescriptorMap(options);
  }

  // external path→workspace adapter, not ownership. Used by archive-by-path flows
  // where the request carries a worktree path (unique to one workspace) rather
  // than a workspaceId. This is a directory lookup for an archive target, not a
  // status/ownership attribution.
  private async findWorkspaceIdForCwd(cwd: string): Promise<string | null> {
    const workspaces = await this.workspaceRegistry.list();
    return resolveWorkspaceIdForPath(cwd, workspaces);
  }

  private matchesWorkspaceFilter(input: {
    workspace: WorkspaceDescriptorPayload;
    filter: FetchWorkspacesRequestFilter | undefined;
  }): boolean {
    return this.workspaceDirectory.matchesFilter(input);
  }

  private async listFetchWorkspacesEntries(
    request: Extract<SessionInboundMessage, { type: "fetch_workspaces_request" }>,
  ): Promise<{
    entries: FetchWorkspacesResponseEntry[];
    emptyProjects: WorkspaceProjectDescriptorPayload[];
    pageInfo: FetchWorkspacesResponsePageInfo;
  }> {
    try {
      return await this.workspaceDirectory.listFetchEntries({
        ...request,
        filter: {
          ...request.filter,
          ...(request.includeBackground ? { includeBackground: true } : {}),
        },
      });
    } catch (error) {
      if (error instanceof CursorError) {
        throw new SessionRequestError("invalid_cursor", error.message);
      }
      throw error;
    }
  }

  private bufferOrEmitWorkspaceUpdate(
    subscription: WorkspaceUpdatesSubscriptionState,
    payload: WorkspaceUpdatePayload,
  ): void {
    if (this.workspaceUpdatesSubscriptions.get(subscription.subscriptionId) !== subscription)
      return;
    if (payload.kind === "upsert") {
      subscription.visibleEmptyProjectIds?.delete(payload.workspace.projectId);
    } else {
      if (payload.emptyProject) {
        subscription.visibleEmptyProjectIds?.add(payload.emptyProject.projectId);
      }
      if (payload.removedProjectId) {
        subscription.visibleEmptyProjectIds?.delete(payload.removedProjectId);
      }
    }
    if (subscription.isBootstrapping) {
      const workspaceId = payload.kind === "upsert" ? payload.workspace.id : payload.id;
      subscription.pendingUpdatesByWorkspaceId.set(workspaceId, payload);
      return;
    }
    const workspaceId = payload.kind === "upsert" ? payload.workspace.id : payload.id;
    subscription.lastEmittedByWorkspaceId.set(workspaceId, payload);
    subscription.owner.emit({ type: "workspace_update", payload });
  }

  private flushBootstrappedWorkspaceUpdates(
    subscription: WorkspaceUpdatesSubscriptionState,
    options?: {
      snapshotByWorkspaceId?: Map<
        string,
        { status: string; statusEnteredAt: string | null; activityAtMs: number | null }
      >;
    },
  ): void {
    if (
      this.workspaceUpdatesSubscriptions.get(subscription.subscriptionId) !== subscription ||
      !subscription.isBootstrapping
    ) {
      return;
    }

    subscription.isBootstrapping = false;
    const pending = Array.from(subscription.pendingUpdatesByWorkspaceId.values());
    subscription.pendingUpdatesByWorkspaceId.clear();

    for (const payload of pending) {
      if (payload.kind === "upsert") {
        const snapshot = options?.snapshotByWorkspaceId?.get(payload.workspace.id);
        const updateActivityAtMs = payload.workspace.activityAt
          ? Date.parse(payload.workspace.activityAt)
          : null;
        const shouldEmit = shouldEmitPendingBootstrapUpdate({
          snapshot: snapshot
            ? {
                status: snapshot.status,
                statusEnteredAt: snapshot.statusEnteredAt,
                activityAtMs: snapshot.activityAtMs,
              }
            : null,
          update: {
            status: payload.workspace.status,
            statusEnteredAt: payload.workspace.statusEnteredAt ?? null,
            activityAtMs: Number.isNaN(updateActivityAtMs) ? null : updateActivityAtMs,
          },
        });
        if (!shouldEmit) {
          continue;
        }
      }
      const workspaceId = payload.kind === "upsert" ? payload.workspace.id : payload.id;
      subscription.lastEmittedByWorkspaceId.set(workspaceId, payload);
      subscription.owner.emit({ type: "workspace_update", payload });
    }
  }

  private async buildProjectDescriptor(
    project: PersistedProjectRecord,
  ): Promise<WorkspaceProjectDescriptorPayload> {
    const icon = await this.projectIcons.snapshot(project);
    const projectColor = resolveProjectColorPayload(project);
    return {
      projectId: project.projectId,
      ...(project.projectKey ? { projectKey: project.projectKey } : {}),
      projectDisplayName: resolveProjectDisplayName(project),
      projectCustomName: project.customName ?? null,
      projectCustomIconRevision: project.customIconRevision ?? null,
      ...(projectColor ? { projectColor } : {}),
      projectIconRevision: icon.revision,
      projectRootPath: project.rootPath,
      projectKind: project.kind,
    };
  }

  private async restoreWorkspaceAndEmit(
    workspaceId: string,
    guard?: WorkspaceRecoveryGuard,
  ): Promise<void> {
    await this.workspaceRecovery.restore(workspaceId, guard);
    const workspace = await this.workspaceRegistry.get(workspaceId);
    if (!workspace) {
      throw new Error(`Recovered workspace record not found: ${workspaceId}`);
    }
    if (this.onWorkspaceRecovered) {
      try {
        await this.onWorkspaceRecovered(workspace);
        return;
      } catch (error) {
        this.sessionLogger.warn(
          { err: error, workspaceId },
          "Failed to publish workspace recovery to active sessions",
        );
      }
    }
    await this.refreshRecoveredWorkspaceForExternalMutation(workspace);
  }

  private async restoreOwningWorkspaceForLegacyAgentRefresh(agentId: string): Promise<void> {
    // COMPAT(worktreeRestore): clients older than v0.1.105 used refresh_agent_request
    // as their explicit recovery RPC. Remove after 2027-01-11.
    if (!clientUsesLegacyWorkspaceRestore(this.appVersion)) {
      return;
    }
    const record = await this.agentStorage.get(agentId);
    if (!record?.workspaceId) {
      return;
    }
    const recovery = await this.workspaceRecovery.inspect(record.workspaceId);
    if (recovery.kind !== "recoverable") {
      return;
    }
    await this.restoreWorkspaceAndEmit(record.workspaceId);
  }

  private async createPaseoWorktree(
    input: CreatePaseoWorktreeInput,
    options?: {
      resolveDefaultBranch?: (repoRoot: string) => Promise<string>;
    },
  ): Promise<CreatePaseoWorktreeResult> {
    const result = await createPaseoWorktree(input, {
      lifecycle: this.pluginRuntime,
      github: this.github,
      ...(options?.resolveDefaultBranch
        ? { resolveDefaultBranch: options.resolveDefaultBranch }
        : {}),
      workspaceGitService: this.workspaceGitService,
      workspaceProvisioning: this.workspaceProvisioning,
    });
    void Promise.all([
      this.gitMutation.notifyGitMutation(input.cwd, "create-worktree"),
      this.gitMutation.notifyGitMutation(result.worktree.worktreePath, "create-worktree"),
    ]).catch((error) => {
      this.sessionLogger.warn(
        { err: error, cwd: input.cwd, worktreePath: result.worktree.worktreePath },
        "Failed to warm git snapshots after creating worktree",
      );
    });
    return result;
  }

  private async listActiveWorkspaceRefs(): Promise<ActiveWorkspaceRef[]> {
    const workspaces = await this.workspaceRegistry.list();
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
  }

  private async listRetainedFactoryWorkspaceRefs(): Promise<ActiveWorkspaceRef[]> {
    // Includes archived members. Their backing paths remain lifecycle-owned.
    return (await this.workspaceRegistry.list()).filter((workspace) => workspace.factoryMembership);
  }

  private async archiveWorkspaceRecord(workspaceId: string, archivedAt?: string): Promise<void> {
    const archiveTimestamp = archivedAt ?? new Date().toISOString();
    const existingWorkspace = await archivePersistedWorkspaceRecord({
      workspaceId,
      archivedAt: archiveTimestamp,
      workspaceRegistry: this.workspaceRegistry,
    });
    if (!existingWorkspace) {
      this.workspaceGitObserver.removeForWorkspaceId(workspaceId);
      return;
    }

    if (!existingWorkspace.archivedAt) {
      const activeSiblings = (await this.workspaceRegistry.list()).filter(
        (workspace) => workspace.projectId === existingWorkspace.projectId && !workspace.archivedAt,
      );
      this.sessionLogger.info(
        {
          workspaceId,
          workspaceCwd: existingWorkspace.cwd,
          projectId: existingWorkspace.projectId,
          projectArchived: activeSiblings.length === 0,
          archivedAt: archiveTimestamp,
        },
        "Workspace archived",
      );
    }

    await this.teardownArchivedWorkspace(existingWorkspace.workspaceId);
  }

  private async teardownArchivedWorkspace(workspaceId: string): Promise<void> {
    this.workspaceGitObserver.removeForWorkspaceId(workspaceId);
    this.scriptRuntimeStore?.removeForWorkspace(workspaceId);
    releaseWorkspaceServicePortPlan(workspaceId);
  }

  private async emitWorkspaceUpdatesForWorkspaceIds(
    workspaceIds: Iterable<string>,
    options?: WorkspaceUpdateOptions,
  ): Promise<void> {
    const uniqueWorkspaceIds = new Set(workspaceIds);
    if (uniqueWorkspaceIds.size === 0) return;
    for (const subscription of this.workspaceUpdatesSubscriptions.values()) {
      await this.enqueueWorkspaceUpdates(uniqueWorkspaceIds, subscription, options);
    }
  }

  private enqueueWorkspaceUpdates(
    workspaceIds: ReadonlySet<string>,
    subscription: WorkspaceUpdatesSubscriptionState,
    options: WorkspaceUpdateOptions | undefined,
  ): Promise<void> {
    const previous = Array.from(workspaceIds, (workspaceId) =>
      (this.workspaceUpdateTails.get(workspaceId) ?? Promise.resolve()).catch(() => undefined),
    );
    const next = Promise.all(previous).then(() =>
      this.delivery.forSource(subscription.owner.source, () =>
        this.emitWorkspaceUpdateBatch(workspaceIds, subscription, options),
      ),
    );
    for (const workspaceId of workspaceIds) {
      this.workspaceUpdateTails.set(workspaceId, next);
    }

    const clearTail = () => {
      for (const workspaceId of workspaceIds) {
        if (this.workspaceUpdateTails.get(workspaceId) === next) {
          this.workspaceUpdateTails.delete(workspaceId);
        }
      }
    };
    void next.then(clearTail, clearTail);
    return next;
  }

  private async emitWorkspaceUpdateBatch(
    workspaceIds: ReadonlySet<string>,
    subscription: WorkspaceUpdatesSubscriptionState,
    options: WorkspaceUpdateOptions | undefined,
  ): Promise<void> {
    if (this.workspaceUpdatesSubscriptions.get(subscription.subscriptionId) !== subscription) {
      return;
    }

    const descriptorsByWorkspaceId = await this.buildWorkspaceDescriptorMap({
      workspaceIds,
      includeGitData: true,
    });

    for (const workspaceId of workspaceIds) {
      if (this.workspaceUpdatesSubscriptions.get(subscription.subscriptionId) !== subscription) {
        return;
      }
      const workspace = descriptorsByWorkspaceId.get(workspaceId);
      const filteredWorkspace =
        workspace && this.matchesWorkspaceFilter({ workspace, filter: subscription.filter })
          ? workspace
          : null;
      const nextWorkspace = this.applyOptimisticWorkspaceStatus(
        filteredWorkspace,
        options?.optimisticStatus,
      );
      const lastEmitted = subscription.lastEmittedByWorkspaceId.get(workspaceId);
      this.workspaceGitObserver.recordDescriptorState(workspaceId, nextWorkspace);
      if (!nextWorkspace) {
        if (this.shouldSkipWorkspaceRemoval(lastEmitted, options?.removedProjectId)) {
          continue;
        }
        if (this.workspaceUpdatesSubscriptions.get(subscription.subscriptionId) !== subscription) {
          return;
        }
        subscription.lastEmittedByWorkspaceId.delete(workspaceId);
        const removePayload = await this.buildWorkspaceRemoveUpdatePayload(
          workspaceId,
          options?.removedProjectId,
        );
        this.bufferOrEmitWorkspaceUpdate(
          subscription,
          this.directorySync.sequenceWorkspaceUpdate(
            removePayload,
            workspace ?? null,
            workspaceId,
            subscription.syncEnabled === true,
            subscription.filter?.includeBackground,
          ),
        );
        continue;
      }

      const nextPayload: WorkspaceUpdatePayload = this.directorySync.sequenceWorkspaceUpdate(
        { kind: "upsert", workspace: nextWorkspace },
        workspace ?? null,
        workspaceId,
        subscription.syncEnabled === true,
        subscription.filter?.includeBackground,
      );

      if (
        lastEmitted &&
        lastEmitted.kind === "upsert" &&
        equal(lastEmitted.workspace, nextWorkspace)
      ) {
        continue;
      }

      this.bufferOrEmitWorkspaceUpdate(subscription, nextPayload);
    }
  }

  private applyOptimisticWorkspaceStatus(
    workspace: WorkspaceDescriptorPayload | null,
    optimisticStatus: WorkspaceDescriptorPayload["status"] | undefined,
  ): WorkspaceDescriptorPayload | null {
    if (!workspace || !optimisticStatus) {
      return workspace;
    }
    return { ...workspace, status: optimisticStatus };
  }

  private shouldSkipWorkspaceRemoval(
    lastEmitted: WorkspaceUpdatePayload | undefined,
    removedProjectId: string | undefined,
  ): boolean {
    if (lastEmitted?.kind === "remove") {
      return !removedProjectId || lastEmitted.removedProjectId === removedProjectId;
    }
    return !lastEmitted && !removedProjectId;
  }

  private async buildWorkspaceRemoveUpdatePayload(
    workspaceId: string,
    removedProjectId?: string,
  ): Promise<WorkspaceUpdatePayload> {
    if (removedProjectId) {
      return { kind: "remove", id: workspaceId, removedProjectId };
    }
    return {
      kind: "remove",
      id: workspaceId,
      ...(await this.resolveProjectWithoutActiveWorkspacesForArchivedWorkspace(workspaceId)),
    };
  }

  // When a workspace is archived its project may have no active workspaces left.
  // Resolve that project parent so the `remove` update can carry it, keeping the
  // sidebar in sync without a full re-hydration.
  private async resolveProjectWithoutActiveWorkspacesForArchivedWorkspace(
    workspaceId: string,
  ): Promise<{ emptyProject: WorkspaceProjectDescriptorPayload } | null> {
    const archivedWorkspace = await this.workspaceRegistry.get(workspaceId);
    if (!archivedWorkspace) {
      return null;
    }
    const projectWithoutActiveWorkspaces = (await this.workspaceDirectory.listEmptyProjects()).find(
      (project) => project.projectId === archivedWorkspace.projectId,
    );
    return projectWithoutActiveWorkspaces ? { emptyProject: projectWithoutActiveWorkspaces } : null;
  }

  private async emitWorkspaceUpdateForTerminalContribution(
    event: TerminalWorkspaceContributionChangedEvent,
  ): Promise<void> {
    // A terminal's activity contributes only to the workspace it carries. A
    // terminal with no workspaceId attributes to nothing — status is per-id.
    if (!event.workspaceId) {
      return;
    }
    await this.emitWorkspaceUpdatesForWorkspaceIds([event.workspaceId]);
  }

  // A git fact (branch, diff, dirty, PR) changed at `cwd`. Every workspace whose
  // OWN cwd is this folder re-derives its git facts from that folder (id → cwd)
  // and emits its own per-id descriptor. This is a deliberate same-folder fan,
  // not a cwd → id ownership lookup: git never resolves which workspace owns a
  // path. See `workspaceIdsOnCheckout`.
  private async emitWorkspaceUpdateForCwd(cwd: string, options?: {}): Promise<void> {
    if (this.workspaceUpdatesSubscriptions.size === 0) return;
    const workspaceIds = workspaceIdsOnCheckout(await this.workspaceRegistry.list(), cwd);
    if (workspaceIds.length === 0) {
      return;
    }
    await this.emitWorkspaceUpdatesForWorkspaceIds(workspaceIds, options);
  }

  private async handleFetchAgents(
    request: Extract<SessionInboundMessage, { type: "fetch_agents_request" }>,
  ): Promise<void> {
    const owner = request.subscribe
      ? this.delivery.begin("agents", request.subscribe.subscriptionId, (id) => {
          this.agentUpdates.clearSubscription(id);
          this.refreshObservationProducers();
        })
      : null;
    const subscriptionId = owner?.responseId;
    try {
      if (owner) {
        this.agentUpdates.beginSubscription({
          subscriptionId: owner.id,
          isProviderVisible: (provider) =>
            this.delivery.forSource(owner.source, () => this.isProviderVisibleToClient(provider)),
          filter: {
            ...request.filter,
            ...(request.includeBackground ? { includeBackground: true } : {}),
          },
          syncEnabled: Boolean(request.sync),
          projection: request.projection ?? "full",
          waitingAnswers: () =>
            this.supportsForSource(CLIENT_CAPS.waitingQuestionAnswers, owner.source),
          emit: (message) => {
            if (message.type === "agent_update") owner.emit(message);
          },
        });
        this.refreshObservationProducers();
      }

      await this.ensureMessageQueueInitialized();
      const rawPayload =
        request.sync || isDirectorySyncPageCursor(request.page?.cursor)
          ? await this.readAgentDirectorySync(request)
          : // COMPAT(novaBridgeListing): added 2026-12-24, remove after 2027-06-24 once supported
            // Nova bridges ask for changes themselves, in a request field or by capability.
            // Installed bridges advertise nothing and send the same request as other callers, so
            // their client name is the only signal. Every other caller gets the full list.
            await this.novaBridgeListing.answer({
              request,
              clientType: this.currentClientType(),
              source: this.delivery.currentSource,
              list: (only) => this.listFetchAgentsEntries(request, only),
            });
      let payload = rawPayload;
      if (request.projection === "summary") {
        const options = { waitingAnswers: this.supports(CLIENT_CAPS.waitingQuestionAnswers) };
        const entries: FetchAgentsResponseEntry[] = [];
        for (const entry of rawPayload.entries) {
          entries.push({ ...entry, agent: projectAgentSnapshotSummary(entry.agent, options) });
        }
        payload = { ...rawPayload, entries };
      }

      this.emit({
        type: "fetch_agents_response",
        payload: {
          requestId: request.requestId,
          ...(subscriptionId ? { subscriptionId } : {}),
          ...payload,
        },
      });

      if (subscriptionId) {
        this.agentUpdates.flushBootstrapped(owner!.id, payload.entries);
      }
    } catch (error) {
      if (subscriptionId) {
        await owner?.release();
      }
      const code = error instanceof SessionRequestError ? error.code : "fetch_agents_failed";
      const message = error instanceof Error ? error.message : "Failed to fetch agents";
      this.sessionLogger.error({ err: error }, "Failed to handle fetch_agents_request");
      this.emit({
        type: "rpc_error",
        payload: {
          requestId: request.requestId,
          requestType: request.type,
          error: message,
          code,
        },
      });
    }
  }

  private async handleFetchAgentHistory(
    request: Extract<SessionInboundMessage, { type: "fetch_agent_history_request" }>,
  ): Promise<void> {
    try {
      const payload = await this.listFetchAgentsEntries(request);
      this.emit({
        type: "fetch_agent_history_response",
        payload: {
          requestId: request.requestId,
          ...payload,
        },
      });
    } catch (error) {
      const code = error instanceof SessionRequestError ? error.code : "fetch_agent_history_failed";
      const message = error instanceof Error ? error.message : "Failed to fetch agent history";
      this.sessionLogger.error({ err: error }, "Failed to handle fetch_agent_history_request");
      this.emit({
        type: "rpc_error",
        payload: {
          requestId: request.requestId,
          requestType: request.type,
          error: message,
          code,
        },
      });
    }
  }

  private async handleFetchRecentProviderSessions(
    request: Extract<SessionInboundMessage, { type: "fetch_recent_provider_sessions_request" }>,
  ): Promise<void> {
    try {
      const result = await listImportableProviderSessions({
        request,
        agentManager: this.agentManager,
        agentStorage: this.agentStorage,
        providerSnapshotManager: this.providerSnapshotManager,
      });
      this.emit({
        type: "fetch_recent_provider_sessions_response",
        payload: {
          requestId: request.requestId,
          entries: result.entries,
          ...(result.filteredAlreadyImportedCount > 0
            ? { filteredAlreadyImportedCount: result.filteredAlreadyImportedCount }
            : {}),
          ...(result.providerErrors.length > 0 ? { providerErrors: result.providerErrors } : {}),
        },
      });
    } catch (error) {
      const code =
        error instanceof ImportSessionsRequestError
          ? error.code
          : "fetch_recent_provider_sessions_failed";
      const message =
        error instanceof Error ? error.message : "Failed to fetch recent provider sessions";
      this.sessionLogger.error(
        { err: error },
        "Failed to handle fetch_recent_provider_sessions_request",
      );
      this.emit({
        type: "rpc_error",
        payload: {
          requestId: request.requestId,
          requestType: request.type,
          error: message,
          code,
        },
      });
    }
  }

  private async handleFetchWorkspacesRequest(
    request: Extract<SessionInboundMessage, { type: "fetch_workspaces_request" }>,
  ): Promise<void> {
    const owner = request.subscribe
      ? this.delivery.begin("workspaces", request.subscribe.subscriptionId, async (id) => {
          this.workspaceUpdatesSubscriptions.delete(id);
          this.refreshObservationProducers();
          await this.reconcileWorkspaceGitObservers();
        })
      : null;
    const subscriptionId = owner?.responseId;
    const subscription: WorkspaceUpdatesSubscriptionState | null = owner
      ? {
          subscriptionId: owner.id,
          owner,
          syncEnabled: Boolean(request.sync),
          filter: {
            ...request.filter,
            ...(request.includeBackground ? { includeBackground: true } : {}),
          },
          isBootstrapping: true,
          pendingUpdatesByWorkspaceId: new Map(),
          lastEmittedByWorkspaceId: new Map(),
          visibleEmptyProjectIds: new Set(),
        }
      : null;
    if (subscription) {
      this.workspaceUpdatesSubscriptions.set(subscription.subscriptionId, subscription);
      this.refreshObservationProducers();
    }
    try {
      this.sessionLogger.debug(
        {
          requestId: request.requestId,
          subscribeRequested: Boolean(request.subscribe),
          filter: request.filter ?? null,
          sort: request.sort ?? null,
          page: request.page ?? null,
        },
        "fetch_workspaces_request_received",
      );
      const payload = request.sync
        ? await this.readWorkspaceDirectorySync(request)
        : await this.listFetchWorkspacesEntries(request);

      this.sessionLogger.debug(
        {
          requestId: request.requestId,
          subscriptionId,
          pageInfo: payload.pageInfo,
          payload: summarizeFetchWorkspacesEntries(payload.entries),
        },
        "fetch_workspaces_response_ready",
      );
      const snapshot = this.buildBootstrapSnapshot(payload.entries);
      if (subscription) {
        this.seedWorkspaceSubscriptionSnapshot(
          subscription,
          payload.entries,
          payload.emptyProjects,
        );
      }

      this.emit({
        type: "fetch_workspaces_response",
        payload: {
          requestId: request.requestId,
          ...(subscriptionId ? { subscriptionId } : {}),
          ...payload,
        },
      });

      if (subscription) {
        await this.reconcileWorkspaceGitObservers();
        this.flushBootstrappedWorkspaceUpdates(subscription, snapshot);
      }
    } catch (error) {
      await owner?.release();
      const code = error instanceof SessionRequestError ? error.code : "fetch_workspaces_failed";
      const message = error instanceof Error ? error.message : "Failed to fetch workspaces";
      this.sessionLogger.error({ err: error }, "Failed to handle fetch_workspaces_request");
      this.emit({
        type: "rpc_error",
        payload: {
          requestId: request.requestId,
          requestType: request.type,
          error: message,
          code,
        },
      });
    }
  }

  private async handleProjectListRequest(
    request: Extract<SessionInboundMessage, { type: "project.list.request" }>,
  ): Promise<void> {
    try {
      const projects = await Promise.all(
        (await this.projectRegistry.list())
          .filter((project) => !project.archivedAt)
          .map((project) => this.buildProjectDescriptor(project)),
      );
      const synchronized = request.sync
        ? this.directorySync.synchronizeProjects(projects, request.sync)
        : null;
      this.emit({
        type: "project.list.response",
        payload: {
          requestId: request.requestId,
          ...(synchronized ?? { projects }),
        },
      });
    } catch (error) {
      this.sessionLogger.error({ err: error }, "Failed to handle project.list.request");
      this.emit({
        type: "rpc_error",
        payload: {
          requestId: request.requestId,
          requestType: "project.list.request",
          error: error instanceof Error ? error.message : "Failed to list projects",
          code: "project_list_failed",
        },
      });
    }
  }

  private async handleProjectSuggestionsRequest(
    request: Extract<SessionInboundMessage, { type: "project.suggestions.request" }>,
  ): Promise<void> {
    try {
      const result = await listProjectSuggestions({
        request,
        agentManager: this.agentManager,
        projectRegistry: this.projectRegistry,
        workspaceGitService: this.workspaceGitService,
      });
      this.emit({
        type: "project.suggestions.response",
        payload: { requestId: request.requestId, ...result },
      });
    } catch (error) {
      this.sessionLogger.error({ err: error }, "Failed to handle project.suggestions.request");
      this.emit({
        type: "rpc_error",
        payload: {
          requestId: request.requestId,
          requestType: request.type,
          error: error instanceof Error ? error.message : "Failed to list project suggestions",
          code:
            error instanceof ProjectSuggestionsRequestError
              ? error.code
              : "project_suggestions_failed",
        },
      });
    }
  }

  private requireWorkspaceLabels(): WorkspaceLabelService {
    if (!this.workspaceLabelService) {
      throw new SessionRequestError("workspace_labels_unavailable", "Workspace labels unavailable");
    }
    return this.workspaceLabelService;
  }

  private emitWorkspaceLabelError(
    request: { requestId: string; type: string },
    error: unknown,
  ): void {
    this.emit({
      type: "rpc_error",
      payload: {
        requestId: request.requestId,
        requestType: request.type,
        code: workspaceLabelErrorCode(error),
        error: error instanceof Error ? error.message : "Workspace label operation failed",
      },
    });
  }

  private async handleWorkspaceLabelList(
    request: Extract<SessionInboundMessage, { type: "workspace.label.list.request" }>,
  ): Promise<void> {
    const service = this.requireWorkspaceLabels();
    if (!request.subscribe) {
      this.emit({
        type: "workspace.label.list.response",
        payload: { requestId: request.requestId, ...(await service.list(request.sync)) },
      });
      return;
    }
    let bootstrap: ReturnType<typeof service.subscribe> | undefined;
    const owner = this.delivery.begin("labels", request.subscribe.subscriptionId, async () => {
      await bootstrap?.then(
        (subscription) => subscription.unsubscribe(),
        () => undefined,
      );
    });
    try {
      type LiveChange = Parameters<Parameters<typeof service.subscribe>[0]["onChange"]>[0];
      const pending = new Map<string, LiveChange>();
      let ready = false;
      const emitChange = (change: LiveChange): void => {
        owner.emit({
          type: "workspace.label.update",
          payload: change,
        });
      };
      bootstrap = service.subscribe({
        cursor: request.sync,
        onChange: (change) => {
          if (owner.signal.aborted) return;
          if (!ready)
            pending.set(change.kind === "upsert" ? change.label.name : change.name, change);
          else emitChange(change);
        },
      });
      const subscription = await bootstrap;
      if (owner.signal.aborted) return;
      this.emit({
        type: "workspace.label.list.response",
        payload: {
          requestId: request.requestId,
          subscriptionId: owner.responseId,
          ...subscription.snapshot,
        },
      });
      ready = true;
      for (const change of pending.values()) {
        if (change.seq > subscription.snapshot.sync.headSeq) emitChange(change);
      }
      pending.clear();
    } catch (error) {
      await owner.release();
      this.emitWorkspaceLabelError(request, error);
    }
  }

  private async handleWorkspaceLabelAssignment(
    request: Extract<SessionInboundMessage, { type: "workspace.label.assignment.set.request" }>,
  ): Promise<void> {
    try {
      const result = await this.requireWorkspaceLabels().setAssignment(request);
      this.emit({
        type: "workspace.label.assignment.set.response",
        payload: { requestId: request.requestId, ...result },
      });
    } catch (error) {
      this.emitWorkspaceLabelError(request, error);
    }
  }

  private async handleWorkspaceLabelUpdate(
    request: Extract<SessionInboundMessage, { type: "workspace.label.update.request" }>,
  ): Promise<void> {
    try {
      const result = await this.requireWorkspaceLabels().update(request);
      this.emit({
        type: "workspace.label.update.response",
        payload: { requestId: request.requestId, ...result },
      });
    } catch (error) {
      this.emitWorkspaceLabelError(request, error);
    }
  }

  private async handleWorkspaceLabelDelete(
    request: Extract<SessionInboundMessage, { type: "workspace.label.delete.request" }>,
  ): Promise<void> {
    try {
      const result = await this.requireWorkspaceLabels().delete(request.name);
      this.emit({
        type: "workspace.label.delete.response",
        payload: { requestId: request.requestId, ...result },
      });
    } catch (error) {
      this.emitWorkspaceLabelError(request, error);
    }
  }

  private async handleWorkspaceLabelDeleteInspection(
    request: Extract<SessionInboundMessage, { type: "workspace.label.delete.inspect.request" }>,
  ): Promise<void> {
    try {
      const affectedWorkspaceCount = await this.requireWorkspaceLabels().countAffectedWorkspaces(
        request.name,
      );
      this.emit({
        type: "workspace.label.delete.inspect.response",
        payload: { requestId: request.requestId, affectedWorkspaceCount },
      });
    } catch (error) {
      this.emitWorkspaceLabelError(request, error);
    }
  }

  private async readAgentDirectorySync(
    request: Extract<SessionInboundMessage, { type: "fetch_agents_request" }>,
  ) {
    if (request.scope !== "active" || request.filter) {
      throw new SessionRequestError(
        "invalid_request",
        "Sequenced agent directory reads require scope=active and no filter.",
      );
    }
    const snapshot = await this.listFetchAgentsEntries({
      ...request,
      includeBackground: true,
      page: { limit: Number.MAX_SAFE_INTEGER },
    });
    const visibleIds = new Set<string>();
    await Promise.all(
      snapshot.entries.map(async (entry) => {
        if (await this.agentDirectory.includes(entry.agent, request.includeBackground)) {
          visibleIds.add(entry.agent.id);
        }
      }),
    );
    try {
      return this.directorySync.synchronizeAgents(
        snapshot.entries,
        request.sync,
        request.includeBackground,
        request.page,
        (entry) => visibleIds.has(entry.agent.id),
      );
    } catch (error) {
      if (error instanceof DirectorySyncCursorError) {
        throw new SessionRequestError("invalid_cursor", error.message);
      }
      throw error;
    }
  }

  private async readWorkspaceDirectorySync(
    request: Extract<SessionInboundMessage, { type: "fetch_workspaces_request" }>,
  ) {
    if (request.filter)
      throw new SessionRequestError(
        "invalid_request",
        "Sequenced workspace directory reads do not support filters.",
      );
    const result = this.directorySync.synchronizeWorkspaces(
      await this.workspaceDirectory.listDescriptors(),
      request.sync ?? {},
      request.includeBackground,
    );
    return {
      ...result,
      entries: result.entries.filter(
        (workspace) => request.includeBackground || !workspace.background,
      ),
    };
  }

  // Build the bootstrap snapshot used by `flushBootstrappedWorkspaceUpdates`
  // to decide which pending updates to drop. Captures the status,
  // statusEnteredAt, and activityAt (parsed to ms) for each workspace entry
  // so a status-only change (e.g. the unmask case), a statusEnteredAt-only
  // change (e.g. a fresh unmask time), AND a fresher activity all still
  // ship to the client.
  private buildBootstrapSnapshot(entries: FetchWorkspacesResponseEntry[]): {
    snapshotByWorkspaceId: Map<
      string,
      { status: string; statusEnteredAt: string | null; activityAtMs: number | null }
    >;
  } {
    const snapshotByWorkspaceId = new Map<
      string,
      { status: string; statusEnteredAt: string | null; activityAtMs: number | null }
    >();
    for (const entry of entries) {
      const parsedActivity = entry.activityAt ? Date.parse(entry.activityAt) : null;
      snapshotByWorkspaceId.set(entry.id, {
        status: entry.status,
        statusEnteredAt: entry.statusEnteredAt ?? null,
        activityAtMs: Number.isNaN(parsedActivity) ? null : parsedActivity,
      });
    }
    return { snapshotByWorkspaceId };
  }

  private async reconcileWorkspaceGitObservers(): Promise<void> {
    const all = this.wantsEvent("checkout_status_update")
      ? await this.workspaceDirectory.listObservationTargets()
      : [];
    const entries = [...this.workspaceUpdatesSubscriptions.values()].flatMap((subscription) =>
      [...subscription.lastEmittedByWorkspaceId.values()].flatMap((update) =>
        update.kind === "upsert" ? [update.workspace] : [],
      ),
    );
    this.workspaceGitObserver.reconcileObservers(
      this.wantsEvent("checkout_status_update") ? [...entries, ...all] : entries,
    );
  }

  private seedWorkspaceSubscriptionSnapshot(
    subscription: WorkspaceUpdatesSubscriptionState,
    entries: FetchWorkspacesResponseEntry[],
    emptyProjects: WorkspaceProjectDescriptorPayload[],
  ): void {
    if (this.workspaceUpdatesSubscriptions.get(subscription.subscriptionId) !== subscription)
      return;
    for (const entry of entries) {
      subscription.lastEmittedByWorkspaceId.set(entry.id, {
        kind: "upsert",
        workspace: entry,
      });
    }
    for (const project of emptyProjects) {
      subscription.visibleEmptyProjectIds?.add(project.projectId);
    }
  }

  private async registerWorkspaceForImportedAgent(
    workspace: PersistedWorkspaceRecord,
  ): Promise<void> {
    try {
      await this.syncWorkspaceGitObserverForWorkspace(workspace);
      await this.describeWorkspaceRecord(workspace);
      await this.emitWorkspaceUpdateForWorkspaceId(workspace.workspaceId);
    } catch (error) {
      this.sessionLogger.warn(
        { err: error, workspaceId: workspace.workspaceId, cwd: workspace.cwd },
        "Failed to register workspace for imported agent",
      );
    }
  }

  private getCallerWorkspaceId(callerAgentId?: string): string | undefined {
    if (!callerAgentId) return undefined;
    const caller = this.agentManager.getAgent(callerAgentId);
    if (!caller) throw new Error(`Caller agent ${callerAgentId} not found`);
    return caller.workspaceId;
  }

  private async createRequestedWorkspace(
    request: Extract<SessionInboundMessage, { type: "workspace.create.request" }>,
    workspaceId?: string,
    firstThread?: Promise<FirstThread | undefined>,
  ): Promise<WorkspaceDescriptorPayload> {
    if (request.internal)
      throw new Error(
        "Public internal workspaces were removed; use background workspace creation.",
      );
    if (request.agent?.background !== undefined)
      throw new Error("Configure background on the workspace, not its initial agent.");
    let creationRequest = request;
    // Hooks belong to the operation: retries fingerprint the caller's input
    // and must not rerun hooks or compare their potentially changing output.
    if (this.pluginRuntime) {
      const { type, requestId, ...input } = request;
      const transformed = await this.pluginRuntime.before("workspace.create.before", input);
      creationRequest = { ...transformed, type, requestId };
    }
    return creationRequest.source.kind === "directory"
      ? this.handleWorkspaceCreateLocal(creationRequest, workspaceId, firstThread)
      : this.handleWorkspaceCreateWorktree(creationRequest, workspaceId, firstThread);
  }

  private async handleWorkspaceCreateLocal(
    request: Extract<SessionInboundMessage, { type: "workspace.create.request" }>,
    workspaceId?: string,
    firstThread?: Promise<FirstThread | undefined>,
  ): Promise<WorkspaceDescriptorPayload> {
    if (request.source.kind !== "directory") {
      throw new Error("Unexpected workspace source");
    }

    const cwd = expandTilde(request.source.path);
    const directoryExists = await this.filesystem.isDirectory(cwd).catch(() => false);
    if (!directoryExists) {
      throw new SessionRequestError("directory_not_found", `Directory not found: ${cwd}`);
    }
    await assertWorkspaceEnvironment(this.daemonConfigStore.get(), cwd);

    const explicitTitle = request.title?.trim() || null;
    const promptTitle = resolveFirstAgentPromptTitle(request.firstAgentContext);
    const workspace = await this.workspaceProvisioning.createWorkspaceForDirectory(
      cwd,
      explicitTitle ?? promptTitle,
      request.source.projectId,
      {
        expectsInitialAgent: Boolean(request.firstAgentContext),
        workspaceId,
        projectMembership: request.projectMembership,
        background: request.background,
        callerWorkspaceId: this.getCallerWorkspaceId(request.callerAgentId),
      },
    );
    await this.syncWorkspaceGitObserverForWorkspace(workspace);
    const descriptor = await this.describeWorkspaceRecord(workspace);
    await this.emitCreatedWorkspaceUpdate(
      descriptor,
      request.firstAgentContext ? "running" : undefined,
    );
    void this.workspaceGitService
      .getSnapshot(workspace.cwd, { force: true, includeForge: true, reason: "open_project" })
      .catch((error) => {
        this.sessionLogger.warn(
          { err: error, cwd: workspace.cwd },
          "Background snapshot refresh failed after workspace.create",
        );
      });
    if (request.firstAgentContext) {
      const firstAgentContext = request.firstAgentContext;
      this.workspaceAutoName.scheduleForDirectory(
        {
          workspaceId: workspace.workspaceId,
          cwd: workspace.cwd,
          firstAgentContext,
        },
        { firstThread, currentSelection: this.getFocusedAgentSelectionForCwd(workspace.cwd) },
      );
    }
    return descriptor;
  }

  private async handleWorkspaceCreateWorktree(
    request: Extract<SessionInboundMessage, { type: "workspace.create.request" }>,
    workspaceId?: string,
    firstThread?: Promise<FirstThread | undefined>,
  ): Promise<WorkspaceDescriptorPayload> {
    if (request.source.kind !== "worktree") {
      throw new Error("Unexpected workspace source");
    }

    const source = request.source;

    if (!source.cwd && !source.projectId) {
      throw new SessionRequestError(
        "source_required",
        "cwd or projectId is required for a worktree-backed workspace",
      );
    }

    const sourceCwd = await resolveWorktreeSourceCwd(source, this.projectRegistry);
    await assertWorkspaceEnvironment(this.daemonConfigStore.get(), sourceCwd);

    const result = await this.createPaseoWorktreeWorkflow(
      {
        cwd: sourceCwd,
        workspaceId,
        projectId: source.projectId,
        projectMembership: request.projectMembership,
        worktreeSlug: source.worktreeSlug,
        action: source.action,
        refName: source.refName,
        branchName: source.branchName,
        checkoutSource: source.checkoutSource,
        githubPrNumber: source.githubPrNumber,
        firstAgentContext: request.firstAgentContext,
        title: request.title,
        background: request.background,
        callerWorkspaceId: this.getCallerWorkspaceId(request.callerAgentId),
      },
      {
        firstThread,
        resolveDefaultBranch: source.baseBranch
          ? async () => source.baseBranch as string
          : undefined,
      },
    );

    const descriptor = await this.describeCreatedWorktreeWorkspace(result);
    await this.emitCreatedWorkspaceUpdate(
      descriptor,
      request.firstAgentContext ? "running" : undefined,
    );
    return descriptor;
  }

  private async handleOpenProjectRequest(
    request: Extract<SessionInboundMessage, { type: "open_project_request" }>,
  ): Promise<void> {
    const requestedCwd = request.cwd;
    const cwd = expandTilde(requestedCwd);
    const directoryExists = await this.filesystem.isDirectory(cwd).catch(() => false);
    if (!directoryExists) {
      this.sessionLogger.info(
        { requestedCwd, resolvedCwd: cwd, reason: "directory_not_found" },
        "Open project rejected",
      );
      this.emit({
        type: "open_project_response",
        payload: {
          requestId: request.requestId,
          workspace: null,
          error: `Directory not found: ${cwd}`,
          errorCode: "directory_not_found",
        },
      });
      return;
    }
    const rejection = await this.rejectNewProjectOutsideProjectsFolder(cwd);
    if (rejection) {
      this.sessionLogger.info({ requestedCwd, reason: rejection.code }, "Open project rejected");
      this.emit({
        type: "open_project_response",
        payload: {
          requestId: request.requestId,
          workspace: null,
          error: rejection.message,
          errorCode: rejection.code,
        },
      });
      return;
    }

    try {
      const projectsBefore = new Map<string, PersistedProjectRecord>();
      for (const project of await this.projectRegistry.list()) {
        projectsBefore.set(project.projectId, project);
      }
      const workspacesBefore = new Map<string, PersistedWorkspaceRecord>();
      for (const workspaceRecord of await this.workspaceRegistry.list()) {
        workspacesBefore.set(workspaceRecord.workspaceId, workspaceRecord);
      }
      const workspace = await this.workspaceProvisioning.findOrCreateWorkspaceForDirectory(cwd);
      const project = await this.projectRegistry.get(workspace.projectId);
      await this.syncWorkspaceGitObserverForWorkspace(workspace);
      const descriptor = await this.describeWorkspaceRecord(workspace);
      await this.emitWorkspaceUpdateForWorkspaceId(workspace.workspaceId);
      this.sessionLogger.info(
        {
          requestedCwd,
          resolvedCwd: cwd,
          workspaceCwd: workspace.cwd,
          workspaceId: workspace.workspaceId,
          workspaceKind: workspace.kind,
          workspaceTransition: describeRegistryTransition(
            workspacesBefore.get(workspace.workspaceId) ?? null,
          ),
          projectId: workspace.projectId,
          projectKind: project?.kind ?? null,
          projectTransition: describeRegistryTransition(
            projectsBefore.get(workspace.projectId) ?? null,
          ),
        },
        "Project opened",
      );
      this.emit({
        type: "open_project_response",
        payload: {
          requestId: request.requestId,
          workspace: descriptor,
          error: null,
        },
      });
      void this.workspaceGitService
        .getSnapshot(workspace.cwd, {
          force: true,
          includeForge: true,
          reason: "open_project",
        })
        .catch((error) => {
          this.sessionLogger.warn(
            { err: error, cwd: workspace.cwd },
            "Background snapshot refresh failed after open_project",
          );
        });
    } catch (error) {
      const message = error instanceof Error ? error.message : "Failed to open project";
      this.sessionLogger.error({ err: error, cwd }, "Failed to open project");
      this.emit({
        type: "open_project_response",
        payload: {
          requestId: request.requestId,
          workspace: null,
          error: message,
        },
      });
    }
  }

  /**
   * Null when `cwd` may become a project here. With a Projects folder, a directory that is
   * not already registered must be strictly inside it; registered ones keep working.
   */
  private async rejectNewProjectOutsideProjectsFolder(
    cwd: string,
  ): Promise<ProjectsFolderError | null> {
    return findNewProjectRejection(this.projectsFolder, cwd, {
      projectRegistry: this.projectRegistry,
      workspaceRegistry: this.workspaceRegistry,
    });
  }

  private async projectsFolderBrowseContext(): Promise<{
    projectsRoot?: string;
    projectIdsByPath?: ReadonlyMap<string, string>;
  }> {
    if (!this.projectsFolder) return {};
    const projects = await this.projectRegistry.list();
    return {
      projectsRoot: this.projectsFolder.config.root,
      projectIdsByPath: new Map(
        projects
          .filter((project) => !project.archivedAt)
          .map((project) => [resolve(project.rootPath), project.projectId] as const),
      ),
    };
  }

  private async handleProjectAddRequest(
    request: Extract<SessionInboundMessage, { type: "project.add.request" }>,
  ): Promise<void> {
    const requestedCwd = request.cwd;
    const cwd = expandTilde(requestedCwd);
    const directoryExists = await this.filesystem.isDirectory(cwd).catch(() => false);
    if (!directoryExists) {
      this.sessionLogger.info(
        { requestedCwd, resolvedCwd: cwd, reason: "directory_not_found" },
        "Add project rejected",
      );
      this.emit({
        type: "project.add.response",
        payload: {
          requestId: request.requestId,
          project: null,
          error: `Directory not found: ${cwd}`,
          errorCode: "directory_not_found",
        },
      });
      return;
    }
    const rejection = await this.rejectNewProjectOutsideProjectsFolder(cwd);
    if (rejection) {
      this.sessionLogger.info({ requestedCwd, reason: rejection.code }, "Add project rejected");
      this.emit({
        type: "project.add.response",
        payload: {
          requestId: request.requestId,
          project: null,
          error: rejection.message,
          errorCode: rejection.code,
        },
      });
      return;
    }

    try {
      const projectsBefore = new Map<string, PersistedProjectRecord>();
      for (const project of await this.projectRegistry.list()) {
        projectsBefore.set(project.projectId, project);
      }
      const project = await this.workspaceProvisioning.findOrCreateProjectForDirectory(cwd);
      this.sessionLogger.info(
        {
          requestedCwd,
          resolvedCwd: cwd,
          projectId: project.projectId,
          projectKind: project.kind,
          projectTransition: describeRegistryTransition(
            projectsBefore.get(project.projectId) ?? null,
          ),
        },
        "Project added",
      );
      this.emit({
        type: "project.add.response",
        payload: {
          requestId: request.requestId,
          project: await this.buildProjectDescriptor(project),
          error: null,
        },
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : "Failed to add project";
      this.sessionLogger.error({ err: error, cwd }, "Failed to add project");
      this.emit({
        type: "project.add.response",
        payload: {
          requestId: request.requestId,
          project: null,
          error: message,
        },
      });
    }
  }

  private async handleProjectCreateDirectoryRequest(
    request: Extract<SessionInboundMessage, { type: "project.create_directory.request" }>,
  ): Promise<void> {
    try {
      const result = await createProjectDirectory(
        { parentPath: request.parentPath, name: request.name },
        {
          // Only a folder inside the Projects folder can be created; it is then a new project.
          assertParentDirectory: this.projectsFolder
            ? (parentPath) => this.projectsFolder!.assertParentDirectory(parentPath)
            : undefined,
          registerProject:
            request.register === false
              ? null
              : (directoryPath) =>
                  this.workspaceProvisioning.findOrCreateProjectForDirectory(directoryPath),
        },
      );
      this.emit({
        type: "project.create_directory.response",
        payload: {
          requestId: request.requestId,
          directoryPath: result.directoryPath,
          project: result.project ? await this.buildProjectDescriptor(result.project) : null,
          error: null,
          errorCode: null,
        },
      });
    } catch (error) {
      const requestError = toProjectDirectoryRequestError(error);
      this.sessionLogger.error(
        {
          err: error,
          parentPath: request.parentPath,
          name: request.name,
          errorCode: requestError.code,
        },
        "Failed to create project directory",
      );
      this.emit({
        type: "project.create_directory.response",
        payload: {
          requestId: request.requestId,
          directoryPath: requestError.directoryPath,
          project: null,
          error: requestError.message,
          errorCode: requestError.code,
        },
      });
    }
  }

  private async handleWorkspaceGithubSearchRepositoriesRequest(
    request: Extract<
      SessionInboundMessage,
      { type: "workspace.github.search_repositories.request" }
    >,
  ): Promise<void> {
    try {
      const searchRepositories = (this.github as Partial<GitHubService>).searchRepositories;
      if (!searchRepositories) {
        throw new Error("GitHub repository search is unavailable");
      }
      const repositories = await searchRepositories.call(this.github, {
        cwd: homedir(),
        query: request.query,
        limit: request.limit,
      });
      this.emit({
        type: "workspace.github.search_repositories.response",
        payload: {
          requestId: request.requestId,
          repositories,
          status: "success",
          available: true,
          error: null,
        },
      });
    } catch (error) {
      const missing = error instanceof GitHubCliMissingError;
      const unauthenticated = error instanceof GitHubAuthenticationError;
      const commandError = error instanceof GitHubCommandError ? error.stderr.trim() : "";
      let message: string;
      if (missing) {
        message = "GitHub CLI (gh) is not installed or not in PATH";
      } else if (unauthenticated) {
        message = "GitHub CLI is not authenticated. Run gh auth login on the host.";
      } else if (commandError) {
        message = commandError;
      } else {
        message = error instanceof Error ? error.message : "GitHub search failed";
      }
      let payload: WorkspaceGithubSearchRepositoriesResponsePayload;
      if (missing) {
        payload = {
          status: "unavailable",
          requestId: request.requestId,
          repositories: [],
          reason: "gh_missing",
          available: false,
          error: message,
        };
      } else if (unauthenticated) {
        payload = {
          status: "unauthenticated",
          requestId: request.requestId,
          repositories: [],
          available: false,
          error: message,
        };
      } else {
        payload = {
          status: "error",
          requestId: request.requestId,
          repositories: [],
          available: true,
          error: message,
        };
      }
      this.sessionLogger.warn({ err: error }, "GitHub repository search failed");
      this.emit({
        type: "workspace.github.search_repositories.response",
        payload,
      });
    }
  }

  private async handleProjectGithubCloneRequest(
    request: Extract<SessionInboundMessage, { type: "project.github.clone.request" }>,
  ): Promise<void> {
    let normalizedRepo = request.repo;
    let checkoutPath: string | null = null;
    try {
      const repo = normalizeCloneRepository({
        repo: request.repo,
        cloneProtocol: request.cloneProtocol,
      });
      normalizedRepo = repo.displayName;
      const targetParent = resolve(expandTilde(request.targetDirectory.trim()));
      checkoutPath = resolve(targetParent, repo.name);
      if (!this.isPathWithinRoot(targetParent, checkoutPath)) {
        throw new Error("Resolved checkout path must stay inside the target directory");
      }
      // Checked before any folder is created, through the deepest existing ancestor.
      await this.projectsFolder?.assertParentDirectory(targetParent);
      await this.projectsFolder?.assertNewProjectDirectory(checkoutPath, { paths: [] });

      await mkdir(targetParent, { recursive: true });
      try {
        await lstat(checkoutPath);
        throw new Error(`Checkout path already exists: ${checkoutPath}`);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
          throw error;
        }
      }

      const cloneStagingPath = await mkdtemp(resolve(targetParent, ".paseo-clone-"));
      try {
        await runGitCommand(["clone", repo.cloneUrl, cloneStagingPath], {
          cwd: targetParent,
          timeout: 5 * 60 * 1000,
          maxOutputBytes: 1024 * 1024,
          logger: this.sessionLogger,
        });
        await rename(cloneStagingPath, checkoutPath);
      } catch (error) {
        await rm(cloneStagingPath, { recursive: true, force: true }).catch((cleanupError) => {
          this.sessionLogger.warn(
            { err: cleanupError, cloneStagingPath },
            "Failed to clean up partial GitHub clone",
          );
        });
        throw error;
      }

      const project =
        await this.workspaceProvisioning.findOrCreateProjectForDirectory(checkoutPath);

      this.emit({
        type: "project.github.clone.response",
        payload: {
          requestId: request.requestId,
          repo: repo.displayName,
          checkoutPath,
          project: await this.buildProjectDescriptor(project),
          error: null,
        },
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : "Failed to clone GitHub repo";
      this.sessionLogger.error(
        { err: error, repo: request.repo, targetDirectory: request.targetDirectory },
        "Failed to clone GitHub project",
      );
      this.emit({
        type: "project.github.clone.response",
        payload: {
          requestId: request.requestId,
          repo: normalizedRepo,
          checkoutPath,
          project: null,
          error: message,
        },
      });
    }
  }

  // Named accessor: the workspace descriptor builder and the git-watch test both read a workspace's
  // scripts snapshot through here; the workspace-scripts module owns the payload assembly.
  private buildWorkspaceScriptPayloadSnapshot(
    workspace: PersistedWorkspaceRecord,
    project: PersistedProjectRecord | null,
  ): Promise<WorkspaceDescriptorPayload["scripts"]> {
    return this.workspaceScripts.buildSnapshot(workspace, project);
  }

  private handleStartWorkspaceScriptRequest(request: StartWorkspaceScriptRequest): Promise<void> {
    return this.workspaceScripts.start(request);
  }

  private async *sharedFilePages(workspaceId: string, coverage: { incomplete: boolean }) {
    const records = await this.agentStorage.listByWorkspace(workspaceId);
    for (const record of records) {
      if (
        record.archivedAt ||
        record.internal ||
        record.factoryPrivateAcceptance ||
        isPrivateAcceptanceWorkspace(record.cwd)
      )
        continue;
      try {
        yield* this.threadFilePages(record);
      } catch (err) {
        coverage.incomplete = true;
        this.sessionLogger.debug(
          { err, agentId: record.id },
          "Shared files skipped unavailable history",
        );
      }
    }
  }

  private async *threadFilePages(record: StoredAgentRecord) {
    const agentId = record.id;
    const cwd = record.cwd;
    const persistence = record.persistence?.sessionId ? record.persistence : null;
    // Native replay materializes one transcript. Read it once, then discard it before
    // moving to the next thread. Never resume a provider just to show this panel.
    const rows = await this.agentManager.readUnpagedHistory(agentId, async () => {
      if (persistence && !this.readsHistoryPassively(persistence.provider)) {
        throw new Error("This provider does not support passive history reads.");
      }
      return this.agentManager.readStoredSwitchHistory(
        persistence ? record : { ...record, persistence: null },
        persistence
          ? this.providerSnapshotManager.readSessionHistory(persistence, {
              ...buildConfigOverrides(record),
              provider: record.provider,
              cwd,
            })
          : (async function* () {})(),
      );
    });
    if (rows) {
      for (let offset = 0; offset < rows.length; offset += 128) {
        yield { agentId, cwd, rows: rows.slice(offset, offset + 128) };
      }
      return;
    }
    let cursor: AgentTimelineCursor | undefined;
    for (;;) {
      const page = await this.agentManager.fetchSavedTimeline(
        agentId,
        {
          direction: cursor ? "before" : "tail",
          cursor,
          limit: 128,
        },
        undefined,
        { useRetainedTimeline: true },
      );
      if (
        cursor &&
        (page.epoch !== cursor.epoch || (page.startSeq !== null && page.startSeq >= cursor.seq))
      ) {
        throw new Error("Thread history changed. Refresh shared files.");
      }
      yield { agentId, cwd, rows: page.rows.map((row) => ({ ...row, seq: row.seqEnd })) };
      if (!page.hasOlder || page.startSeq === null) break;
      cursor = { epoch: page.epoch, seq: page.startSeq };
    }
  }

  private async handleWorkspaceSharedFilesListRequest(
    request: WorkspaceSharedFilesListRequest,
  ): Promise<void> {
    try {
      // Workspace-wide service access does not grant access to every thread's timeline.
      if (this.isRestrictedPrincipal()) throw new Error("Shared files require a user session.");
      const coverage = { incomplete: false };
      const index = await buildWorkspaceSharedFileIndex({
        threads: this.sharedFilePages(request.workspaceId, coverage),
        isFile: isExistingFile,
      });
      this.emit({
        type: "workspace.shared_files.list.response",
        payload: {
          requestId: request.requestId,
          workspaceId: request.workspaceId,
          ...index,
          ...coverage,
          error: null,
        },
      });
    } catch (error) {
      this.sessionLogger.error(
        { err: error, workspaceId: request.workspaceId },
        "Failed to handle workspace.shared_files.list.request",
      );
      this.emit({
        type: "workspace.shared_files.list.response",
        payload: {
          requestId: request.requestId,
          workspaceId: request.workspaceId,
          files: [],
          truncated: false,
          error: error instanceof Error ? error.message : String(error),
        },
      });
    }
  }

  private async handleWorkspaceScriptListRequest(
    request: WorkspaceScriptListRequest,
  ): Promise<void> {
    try {
      const scripts = await this.workspaceScripts.list(request.workspaceId);
      this.emit({
        type: "workspace.script.list.response",
        payload: {
          requestId: request.requestId,
          workspaceId: request.workspaceId,
          scripts,
          error: null,
        },
      });
    } catch (error) {
      this.emit({
        type: "workspace.script.list.response",
        payload: {
          requestId: request.requestId,
          workspaceId: request.workspaceId,
          scripts: [],
          error: error instanceof Error ? error.message : "Failed to list workspace scripts",
        },
      });
    }
  }

  private async handleWorkspaceScriptStartRequest(
    request: WorkspaceScriptStartRequest,
  ): Promise<void> {
    try {
      const script = await this.workspaceScripts.launch(request);
      this.emit({
        type: "workspace.script.start.response",
        payload: {
          requestId: request.requestId,
          workspaceId: request.workspaceId,
          scriptName: request.scriptName,
          script,
          error: null,
        },
      });
    } catch (error) {
      this.emit({
        type: "workspace.script.start.response",
        payload: {
          requestId: request.requestId,
          workspaceId: request.workspaceId,
          scriptName: request.scriptName,
          script: null,
          error: error instanceof Error ? error.message : "Failed to start workspace script",
        },
      });
    }
  }

  private async handleWorkspaceScriptStopRequest(
    request: WorkspaceScriptStopRequest,
  ): Promise<void> {
    try {
      const script = await this.workspaceScripts.stop(request);
      this.emit({
        type: "workspace.script.stop.response",
        payload: {
          requestId: request.requestId,
          workspaceId: request.workspaceId,
          scriptName: request.scriptName,
          script,
          error: null,
        },
      });
    } catch (error) {
      this.emit({
        type: "workspace.script.stop.response",
        payload: {
          requestId: request.requestId,
          workspaceId: request.workspaceId,
          scriptName: request.scriptName,
          script: null,
          error: error instanceof Error ? error.message : "Failed to stop workspace script",
        },
      });
    }
  }

  private async executePreviewRetire(
    restarter: NonNullable<ReturnType<typeof previewBrokerRestarter>>,
    workspaceId: string,
    scriptName: string,
  ): Promise<{
    accepted: boolean;
    error: string | null;
    outcome: "retired" | "failed" | "unconfirmed";
  }> {
    const terminal = await restarter.submitAndWait(
      workspaceId,
      scriptName,
      "retire",
      this.getSessionId(),
    );
    if (terminal.status === "retired") {
      return { accepted: true, error: null, outcome: "retired" };
    }
    if (terminal.status === "failed") {
      return {
        accepted: false,
        error: terminal.error ?? "Could not retire preview reservation",
        outcome: "failed",
      };
    }
    return {
      accepted: false,
      error: "Preview retirement was not confirmed by the broker",
      outcome: "unconfirmed",
    };
  }

  private async handleWorkspaceScriptRestartPreviewRequest(
    request: WorkspaceScriptRestartPreviewRequest,
    source?: object,
  ): Promise<void> {
    const { requestId, workspaceId, scriptName } = request;
    const respond = (
      accepted: boolean,
      refusalCode: string | null,
      error: string | null,
      outcome?: "retired" | "failed" | "unconfirmed",
    ) =>
      this.emit({
        type: "workspace.script.restart_preview.response",
        payload: {
          requestId,
          workspaceId,
          scriptName,
          accepted,
          refusalCode,
          ...(outcome ? { outcome } : {}),
          error,
        },
      });
    try {
      const mode = request.mode ?? "start";
      if (mode === "retire" && !this.isAuthenticatedOwnerRequest(source)) {
        respond(false, "owner_app_only", "Only the owner's app can retire a preview here");
        return;
      }
      const restarter = previewBrokerRestarter();
      const brokerStatus = await readPreviewBrokerStatus();
      const refusal = admitPreviewRestart({
        credential: this.credentialFor(source),
        restarter,
        brokerAvailable: (await restarter?.available()) ?? false,
        brokerRetireSupport: previewBrokerRetireSupport(brokerStatus),
        workspace: (await this.workspaceRegistry.get(workspaceId)) ?? null,
        hasReservation: (await readWorkspacePreviewOrigin(workspaceId, scriptName)) !== null,
        broker: brokerStatus?.services.get(previewServiceKey(workspaceId, scriptName)) ?? null,
        workspaceId,
        scriptName,
        requester: this.getSessionId(),
        mode,
      });
      if (refusal || !restarter) {
        respond(false, refusal?.code ?? "broker_unavailable", refusal?.message ?? null);
        return;
      }
      if (mode === "retire") {
        const result = await this.executePreviewRetire(restarter, workspaceId, scriptName);
        respond(result.accepted, null, result.error, result.outcome);
        return;
      }
      await restarter.submit(workspaceId, scriptName, mode, this.getSessionId());
      respond(true, null, null);
    } catch (error) {
      respond(
        false,
        null,
        error instanceof Error ? error.message : "Failed to restart the preview",
      );
    }
  }

  /**
   * Null when this socket may run an owner command. Every input is the socket's own: the
   * credential its hello proved and whether it is a channel another daemon opened. The
   * session-wide routed flag comes from a hello, which any socket resuming this client's
   * session can send, so it is not consulted.
   */
  ownerCommandRefusal(source: object | undefined): OwnerCommandRefusal | null {
    return admitOwnerCommand({
      principalId: this.principalId,
      credential: this.credentialFor(source),
      routed: this.hostLinkFor(source) !== null,
    });
  }

  private async handleOwnerCommandRunRequest(
    request: AgentOwnerCommandRunRequest,
    source?: object,
  ): Promise<void> {
    const { requestId } = request;
    const respond = (agentId: string, commandId: string | null, refusal?: unknown) => {
      const failure = refusal instanceof Error ? refusal.message : "Failed to run the command";
      this.emit({
        type: "agent.owner_command.run.response",
        payload: {
          requestId,
          agentId,
          accepted: commandId !== null && refusal === undefined,
          commandId,
          refusalCode: refusal instanceof OwnerCommandRefusal ? refusal.code : null,
          error: commandId !== null && refusal === undefined ? null : failure,
        },
      });
    };
    // Checked before the thread is looked up, so a refused caller learns nothing about it.
    const refusal = this.ownerCommandRefusal(source);
    if (refusal || !this.ownerCommands) {
      respond(request.agentId, null, refusal ?? new Error("Owner commands are not available"));
      return;
    }
    const resolved = await this.resolveAgentIdentifier(request.agentId);
    if (!resolved.ok) {
      respond(request.agentId, null, new Error(resolved.error));
      return;
    }
    try {
      const { commandId } = await this.ownerCommands.start({
        agentId: resolved.agentId,
        command: request.command,
        submissionKey: request.submissionKey,
        caller: { clientId: this.clientId, credential: this.credentialFor(source) ?? undefined },
        ...(request.origin === "reply" ? { origin: "reply" as const } : {}),
        // Written before the command starts: the receipt shows the daemon saw this command
        // from a password-admitted owner session, and a command with no receipt never runs.
        recordReceipt: (id, text) =>
          this.ownerEvidence.record({
            taskId: resolved.agentId,
            principalId: this.principalId,
            clientId: this.clientId,
            messageId: id,
            text,
          }),
      });
      respond(resolved.agentId, commandId);
    } catch (error) {
      respond(
        resolved.agentId,
        error instanceof OwnerCommandRefusal ? (error.commandId ?? null) : null,
        error,
      );
    }
  }

  private async handleOwnerCommandCancelRequest(
    request: AgentOwnerCommandCancelRequest,
    source?: object,
  ): Promise<void> {
    const { requestId, commandId } = request;
    const respond = (agentId: string, canceled: boolean, error: string | null) =>
      this.emit({
        type: "agent.owner_command.cancel.response",
        payload: { requestId, agentId, commandId, canceled, error },
      });
    const refusal = this.ownerCommandRefusal(source);
    if (refusal || !this.ownerCommands) {
      respond(request.agentId, false, refusal?.message ?? "Owner commands are not available");
      return;
    }
    const resolved = await this.resolveAgentIdentifier(request.agentId);
    if (!resolved.ok) {
      respond(request.agentId, false, resolved.error);
      return;
    }
    try {
      respond(
        resolved.agentId,
        this.ownerCommands.cancel({ agentId: resolved.agentId, commandId }),
        null,
      );
    } catch (error) {
      respond(
        resolved.agentId,
        false,
        error instanceof Error ? error.message : "The command could not be stopped.",
      );
    }
  }

  // COMPAT(desktopEditorBridge): added in v0.1.88, remove after 2026-12-03 once old clients no longer call daemon editor RPCs.
  private async handleLegacyListAvailableEditorsRequest(
    request: Extract<SessionInboundMessage, { type: "list_available_editors_request" }>,
  ): Promise<void> {
    this.emit({
      type: "list_available_editors_response",
      payload: {
        requestId: request.requestId,
        editors: [],
        error: "Editor opening moved to the desktop app and is no longer supported by the daemon",
      },
    });
  }

  private async handleLegacyOpenInEditorRequest(
    request: Extract<SessionInboundMessage, { type: "open_in_editor_request" }>,
  ): Promise<void> {
    this.emit({
      type: "open_in_editor_response",
      payload: {
        requestId: request.requestId,
        error: "Editor opening moved to the desktop app and is no longer supported by the daemon",
      },
    });
  }

  private async handleCreatePaseoWorktreeRequest(
    request: Extract<SessionInboundMessage, { type: "create_paseo_worktree_request" }>,
  ): Promise<void> {
    return handleCreateWorktreeRequest(
      {
        paseoHome: this.paseoHome,
        worktreesRoot: this.worktreesRoot,
        describeWorkspaceRecord: (result) => this.describeCreatedWorktreeWorkspace(result),
        emit: (message) => this.emit(message),
        sessionLogger: this.sessionLogger,
        createPaseoWorktreeWorkflow: (input) => this.createPaseoWorktreeWorkflow(input),
      },
      request,
    );
  }

  private async createPaseoWorktreeWorkflow(
    input: CreatePaseoWorktreeInput,
    options?: {
      firstThread?: Promise<FirstThread | undefined>;
      resolveDefaultBranch?: (repoRoot: string) => Promise<string>;
    },
  ): Promise<CreatePaseoWorktreeWorkflowResult> {
    return createWorktreeWorkflow(
      {
        paseoHome: this.paseoHome,
        worktreesRoot: this.worktreesRoot,
        createPaseoWorktree: (workflowInput, serviceOptions) =>
          this.createPaseoWorktree(workflowInput, serviceOptions),
        warmWorkspaceGitData: (workspace) => this.warmWorkspaceGitDataForWorkspace(workspace),
        autoNameWorkspaceBranchForFirstAgent: (autoNameInput) =>
          this.workspaceAutoName.scheduleForWorktree(autoNameInput, {
            firstThread: options?.firstThread,
            currentSelection: this.getFocusedAgentSelectionForCwd(autoNameInput.workspace.cwd),
          }),
        startWorkspaceSetup: (workspaceId, operation) =>
          this.workspaceSetupRuntime.start(workspaceId, operation),
        assertWorkspaceAutomationAllowed: (workspaceId) =>
          assertWorkspaceAutomationAllowedForWorkspace(this.workspaceRegistry, workspaceId),
        emitWorkspaceUpdateForWorkspaceId: (workspaceId) =>
          this.emitWorkspaceUpdateForWorkspaceId(workspaceId),
        cacheWorkspaceSetupSnapshot: (workspaceId, snapshot) => {
          this.workspaceSetupObservation.cache(workspaceId, snapshot);
        },
        emit: (message) => this.emit(message),
        sessionLogger: this.sessionLogger,
        terminalManager: this.terminalManager,
        serviceProxy: this.serviceProxy,
        scriptRuntimeStore: this.scriptRuntimeStore,
        getDaemonTcpPort: this.getDaemonTcpPort,
        getDaemonTcpHost: this.getDaemonTcpHost,
        serviceProxyPublicBaseUrl: this.serviceProxyPublicBaseUrl,
        onScriptsChanged: (workspaceId, workspaceDirectory) => {
          this.workspaceScripts.emitStatusUpdate(workspaceId, workspaceDirectory);
        },
      },
      input,
      options,
    );
  }

  private async handleWorkspaceSetupStatusRequest(
    request: Extract<SessionInboundMessage, { type: "workspace_setup_status_request" }>,
  ): Promise<void> {
    return handleWorkspaceSetupStatusRequestMessage(
      {
        emit: (message) => this.emit(message),
        workspaceSetupSnapshots: this.workspaceSetupObservation,
        getWorkspace: (workspaceId) => this.workspaceRegistry.get(workspaceId),
      },
      request,
    );
  }

  private async handleWorkspaceSetupRunRequest(
    request: Extract<SessionInboundMessage, { type: "workspace.setup.run.request" }>,
  ): Promise<void> {
    return handleWorkspaceSetupRunRequestMessage(
      {
        getWorkspace: (workspaceId) => this.workspaceRegistry.get(workspaceId),
        clearAutomationBlock: (workspaceId) =>
          clearWorkspaceAutomationBlock(this.workspaceRegistry, workspaceId),
        startWorkspaceSetup: (workspaceId, operation) =>
          this.workspaceSetupRuntime.start(workspaceId, operation),
        paseoHome: this.paseoHome,
        worktreesRoot: this.worktreesRoot,
        emitWorkspaceUpdateForWorkspaceId: (workspaceId) =>
          this.emitWorkspaceUpdateForWorkspaceId(workspaceId),
        cacheWorkspaceSetupSnapshot: (workspaceId, snapshot) =>
          this.workspaceSetupObservation.cache(workspaceId, snapshot),
        emit: (message) => this.emit(message),
        sessionLogger: this.sessionLogger,
        terminalManager: this.terminalManager,
        serviceProxy: this.serviceProxy,
        scriptRuntimeStore: this.scriptRuntimeStore,
        getDaemonTcpPort: this.getDaemonTcpPort,
        getDaemonTcpHost: this.getDaemonTcpHost,
        serviceProxyPublicBaseUrl: this.serviceProxyPublicBaseUrl,
        onScriptsChanged: (workspaceId, workspaceDirectory) =>
          this.workspaceScripts.emitStatusUpdate(workspaceId, workspaceDirectory),
      },
      request,
    );
  }

  // A failure answers with rpc_error; the client treats that as "could not be checked".
  private async handleWorkspaceArchiveInspection(
    request: Extract<SessionInboundMessage, { type: "workspace.archive.inspect.request" }>,
  ): Promise<void> {
    const loss = await inspectWorkspaceArchive(
      {
        paseoHome: this.paseoHome,
        paseoWorktreesBaseRoot: this.worktreesRoot,
        getWorkspace: (workspaceId) => this.workspaceRegistry.get(workspaceId),
        listActiveWorkspaces: () => this.listActiveWorkspaceRefs(),
        sessionLogger: this.sessionLogger,
      },
      request.workspaceId,
    );
    this.emit({
      type: "workspace.archive.inspect.response",
      payload: {
        requestId: request.requestId,
        loss: loss && {
          changedFiles: loss.changedFiles.slice(0, NAMES_SHOWN),
          changedFileCount: loss.changedFiles.length,
          ignoredFiles: loss.ignoredFiles.slice(0, NAMES_SHOWN),
          ignoredFileCount: loss.ignoredFiles.length,
          detachedCommitCount: loss.detachedCommits,
          incomplete: loss.incomplete,
        },
      },
    });
  }

  private async handleArchiveWorkspaceRequest(
    request: Extract<SessionInboundMessage, { type: "archive_workspace_request" }>,
  ): Promise<void> {
    try {
      const existing = await this.workspaceRegistry.get(request.workspaceId);
      if (!existing) {
        throw new Error(`Workspace not found: ${request.workspaceId}`);
      }
      const requireEmpty = request.requireEmpty === true;
      if (requireEmpty) {
        // The check is atomic only under the record's lifecycle lock; refuse without one.
        if (!this.workspaceLock) {
          throw new WorkspaceEmptyCheckUnavailableError(existing.workspaceId);
        }
        // Refuse before setup is stopped; the same check repeats inside the lock below.
        await assertNoUnarchivedThreads(this.agentStorage, existing.workspaceId);
      }

      const { directoryLeftBehind } = await archiveByScope(
        {
          paseoHome: this.paseoHome,
          paseoWorktreesBaseRoot: this.worktreesRoot,
          github: this.github,
          workspaceGitService: this.workspaceGitService,
          agentManager: this.agentManager,
          agentStorage: this.agentStorage,
          findWorkspaceIdForCwd: (cwd) => this.findWorkspaceIdForCwd(cwd),
          getWorkspace: (workspaceId) => this.workspaceRegistry.get(workspaceId),
          listActiveWorkspaces: () => this.listActiveWorkspaceRefs(),
          listRetainedFactoryWorkspaces: () => this.listRetainedFactoryWorkspaceRefs(),
          archiveWorkspaceRecord: (workspaceId) => this.archiveWorkspaceRecord(workspaceId),
          emitWorkspaceUpdatesForWorkspaceIds: (workspaceIds) =>
            this.emitWorkspaceUpdatesForWorkspaceIds(workspaceIds),
          markWorkspaceArchiving: (workspaceIds, archivingAt) =>
            this.markWorkspaceArchiving(workspaceIds, archivingAt),
          clearWorkspaceArchiving: (workspaceIds) => this.clearWorkspaceArchiving(workspaceIds),
          assertWorkspaceAutomationAllowed: (workspaceId) =>
            assertWorkspaceAutomationAllowedForWorkspace(this.workspaceRegistry, workspaceId),
          killTerminalsForWorkspace: (workspaceId) =>
            this.terminalController.killTerminalsForWorkspace(workspaceId),
          stopWorkspaceSetup: (workspaceId) => this.workspaceSetupRuntime.stop(workspaceId),
          workspaceLock: this.workspaceLock,
          sessionLogger: this.sessionLogger,
        },
        {
          scope: { kind: "workspace", workspaceId: existing.workspaceId },
          requestId: request.requestId,
          worktreeFiles: request.worktreeFiles,
          ...(requireEmpty
            ? {
                assertNoThreads: (workspaceId: string) =>
                  assertNoUnarchivedThreads(this.agentStorage, workspaceId),
              }
            : {}),
        },
      );

      const archivedWorkspace = await this.workspaceRegistry.get(request.workspaceId);
      const archivedAt = archivedWorkspace?.archivedAt ?? new Date().toISOString();
      this.emit({
        type: "archive_workspace_response",
        payload: {
          requestId: request.requestId,
          workspaceId: request.workspaceId,
          archivedAt,
          error: null,
          ...(directoryLeftBehind ? { directoryLeftBehind } : {}),
        },
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : "Failed to archive workspace";
      if (
        error instanceof WorkspaceNotEmptyError ||
        error instanceof WorkspaceEmptyCheckUnavailableError ||
        error instanceof WorktreeLossError
      ) {
        // An expected refusal, not a failure.
        this.sessionLogger.info(
          { workspaceId: request.workspaceId, reason: error.code },
          "Workspace archive refused",
        );
      } else {
        this.sessionLogger.error(
          { err: error, workspaceId: request.workspaceId },
          "Failed to archive workspace",
        );
      }
      this.emit({
        type: "archive_workspace_response",
        payload: {
          requestId: request.requestId,
          workspaceId: request.workspaceId,
          archivedAt: null,
          error: message,
          ...(error instanceof WorkspaceNotEmptyError
            ? { errorCode: "record_not_empty" as const }
            : {}),
        },
      });
    }
  }

  private async handleWorkspaceClearAttentionRequest(
    request: Extract<SessionInboundMessage, { type: "workspace.clear_attention.request" }>,
  ): Promise<void> {
    const { requestId, workspaceId } = request;
    const requestedWorkspaceIds = Array.isArray(workspaceId) ? workspaceId : [workspaceId];
    let agents: AgentSnapshotPayload[];
    try {
      agents = await this.listAgentPayloads({ includeBackground: true });
    } catch (error) {
      const message = getErrorMessage(error);
      const results = requestedWorkspaceIds.map((requestedWorkspaceId) => ({
        workspaceId: requestedWorkspaceId,
        clearedAgentIds: [],
        success: false,
        error: message,
      }));
      this.emit({
        type: "workspace.clear_attention.response",
        payload: {
          requestId,
          workspaceId,
          clearedAgentIds: [],
          results,
          success: false,
          error: message,
        },
      });
      return;
    }
    const results: Array<{
      workspaceId: string;
      clearedAgentIds: string[];
      success: boolean;
      error: string | null;
    }> = [];

    for (const requestedWorkspaceId of requestedWorkspaceIds) {
      const clearedAgentIds: string[] = [];
      try {
        const workspace = await this.workspaceRegistry.get(requestedWorkspaceId);
        if (!workspace || workspace.archivedAt) {
          throw new Error(`Workspace not found: ${requestedWorkspaceId}`);
        }

        // Clearing attention is scoped to the workspace that OWNS the agent, by
        // workspaceId — never by comparing cwd strings. A sibling workspace
        // sharing the same directory keeps its own agents' attention.
        const clearableAgentIds = agents
          .filter((agent) => !agent.archivedAt)
          .filter((agent) => agent.workspaceId === workspace.workspaceId)
          .filter((agent) => agent.requiresAttention === true)
          .filter((agent) => (agent.pendingPermissions?.length ?? 0) === 0)
          .filter((agent) => agent.attentionReason !== "permission")
          .map((agent) => agent.id);

        for (const agentId of clearableAgentIds) {
          const liveAgent = this.agentManager.getAgent(agentId);
          if (liveAgent) {
            await this.agentManager.clearAgentAttention(agentId);
            clearedAgentIds.push(agentId);
            continue;
          }

          const record = await this.agentStorage.get(agentId);
          if (
            !record ||
            record.internal ||
            record.archivedAt ||
            record.requiresAttention !== true
          ) {
            continue;
          }
          const nextRecord: StoredAgentRecord = {
            ...record,
            updatedAt: new Date().toISOString(),
            requiresAttention: false,
            attentionReason: null,
            attentionTimestamp: null,
          };
          await this.agentStorage.upsert(nextRecord);
          const agent = this.buildStoredAgentPayload(nextRecord);
          const project = await this.buildProjectPlacementForWorkspace(workspace);
          this.emit({
            type: "agent_update",
            payload: {
              kind: "upsert",
              agent,
              project,
            },
          });
          clearedAgentIds.push(agentId);
        }

        await this.emitWorkspaceUpdateForWorkspaceId(workspace.workspaceId);
        results.push({
          workspaceId: requestedWorkspaceId,
          clearedAgentIds,
          success: true,
          error: null,
        });
      } catch (error) {
        const message = getErrorMessage(error);
        this.sessionLogger.error(
          { err: error, workspaceId: requestedWorkspaceId },
          "Failed to clear workspace attention",
        );
        results.push({
          workspaceId: requestedWorkspaceId,
          clearedAgentIds,
          success: false,
          error: message,
        });
      }
    }

    const clearedAgentIds = results.flatMap((result) => result.clearedAgentIds);
    const failedResults = results.filter((result) => !result.success);
    this.emit({
      type: "workspace.clear_attention.response",
      payload: {
        requestId,
        workspaceId,
        clearedAgentIds,
        results,
        success: failedResults.length === 0,
        error:
          failedResults.length === 0
            ? null
            : failedResults
                .map((result) => result.error)
                .filter((error) => error !== null)
                .join("; "),
      },
    });
  }

  private async handleWorkspaceMarkUnreadRequest(
    request: Extract<SessionInboundMessage, { type: "workspace.mark_unread.request" }>,
  ): Promise<void> {
    const { requestId, workspaceId } = request;
    let markedAgentId: string | null = null;
    try {
      const workspace = await this.workspaceRegistry.get(workspaceId);
      if (!workspace || workspace.archivedAt) {
        throw new Error(`Workspace not found: ${workspaceId}`);
      }

      const agents = (await this.listAgentPayloads({ includeBackground: true })).filter((agent) =>
        this.isProviderVisibleToClient(agent.provider),
      );
      const agentsById = new Map(agents.map((agent) => [agent.id, agent] as const));
      const candidates = agents
        .filter((agent) => !agent.archivedAt && agent.workspaceId === workspace.workspaceId)
        .filter((agent) => resolveWorkspaceRootAgent(agent, agentsById)?.id === agent.id)
        .filter((agent) => agent.status === "idle" || agent.status === "closed")
        .filter((agent) => agent.requiresAttention !== true)
        .filter((agent) => (agent.pendingPermissions?.length ?? 0) === 0)
        .sort(
          (left, right) =>
            right.updatedAt.localeCompare(left.updatedAt) || left.id.localeCompare(right.id),
        );
      const candidate = candidates[0];
      if (!candidate) {
        throw new Error(`Workspace has no finished agent to mark unread: ${workspaceId}`);
      }

      await this.agentManager.markAgentUnread(candidate.id);
      markedAgentId = candidate.id;
      this.emit({
        type: "workspace.mark_unread.response",
        payload: {
          requestId,
          workspaceId,
          markedAgentId,
          success: true,
          error: null,
        },
      });
    } catch (error) {
      const message = getErrorMessage(error);
      this.sessionLogger.error({ err: error, workspaceId }, "Failed to mark workspace unread");
      this.emit({
        type: "workspace.mark_unread.response",
        payload: {
          requestId,
          workspaceId,
          markedAgentId,
          success: false,
          error: message,
        },
      });
    }
  }

  private async readDashboardMetrics(requestId: string): Promise<void> {
    try {
      const samples = await readDashboardHistory(this.paseoHome);
      const latest = samples.at(-1);
      if (latest) {
        // Send the durable portfolio once, without multiplying it by the hourly sample count.
        try {
          latest.newsletter = await readNewsletterReport(this.paseoHome);
        } catch {
          latest.unavailable.push("Saved newsletter report could not be read.");
        }
      }
      this.emit({
        type: "dashboard.get_metrics.response",
        payload: { requestId, samples, error: null },
      });
    } catch {
      this.emit({
        type: "dashboard.get_metrics.response",
        payload: { requestId, samples: [], error: "Dashboard history could not be read." },
      });
    }
  }

  private async readDashboardScopedMetrics({
    requestId,
    scope,
    hours,
  }: DashboardGetScopedRequest): Promise<void> {
    const signal = this.delivery.requestSignal;
    let samples: DashboardSample[] = [];
    let error: string | null = null;
    try {
      samples = await readDashboardScopeHistory({ home: this.paseoHome, scope, hours, signal });
    } catch {
      error = "Scoped dashboard history could not be read.";
    }
    if (signal.aborted) return;
    this.emit({
      type: "dashboard.get_scoped_metrics.response",
      payload: { requestId, samples, error },
    });
  }

  private async handleFetchAgent(agentIdOrIdentifier: string, requestId: string): Promise<void> {
    // An unknown agent is a null agent, not an error. Errors are for empty or ambiguous identifiers.
    const resolved = await this.resolveAgentIdentifier(agentIdOrIdentifier);
    if (!resolved.ok) {
      this.emit({
        type: "fetch_agent_response",
        payload: {
          requestId,
          agent: null,
          project: null,
          error: resolved.notFound ? null : resolved.error,
        },
      });
      return;
    }

    const agent = await this.getAgentPayloadById(resolved.agentId);
    if (!agent) {
      this.emit({
        type: "fetch_agent_response",
        payload: { requestId, agent: null, project: null, error: null },
      });
      return;
    }

    const project = agent.workspaceId
      ? await this.buildProjectPlacementForWorkspaceId(agent.workspaceId)
      : null;
    this.emit({
      type: "fetch_agent_response",
      payload: { requestId, agent, project, error: null },
    });
  }

  /**
   * True for providers in the Claude and Codex families, whose native transcripts replay in
   * full without resuming the thread. OpenCode refuses passive reads, and plugin and ACP
   * providers may replay nothing, which the saved path reports as an unreadable transcript.
   */
  private readsHistoryPassively(provider: string): boolean {
    const { providerDefinitions } = this.providerSnapshotManager.getAgentManagerProviderState();
    const seen = new Set<string>();
    let current = provider;
    while (!seen.has(current)) {
      seen.add(current);
      const base = providerDefinitions[current]?.derivedFromProviderId;
      if (!base) break;
      current = base;
    }
    return PASSIVE_HISTORY_PROVIDER_FAMILIES.has(current);
  }

  private shouldFallbackFromUnreadableSavedTimeline(
    error: unknown,
    record: StoredAgentRecord,
    registeredProviders: readonly AgentSnapshotPayload["provider"][],
  ): boolean {
    const unreadable =
      error instanceof Error && error.message.startsWith(UNREADABLE_TRANSCRIPT_MESSAGE);
    return unreadable && isStoredAgentProviderAvailable(record, registeredProviders);
  }

  private buildSavedTimelineSource(
    agentId: string,
    saved: StoredAgentRecord,
    retryHistory: boolean,
    polling = false,
  ): {
    loadLegacyRows: () => Promise<
      import("./agent/agent-timeline-store-types.js").AgentTimelineRow[]
    >;
    useRetainedTimeline: boolean;
  } {
    const persistence = saved.persistence?.sessionId ? saved.persistence : null;
    return {
      loadLegacyRows: () =>
        loadTimelineHistory(
          this.agentManager,
          agentId,
          "saved",
          async () => {
            const children: ProviderSubagentHistoryEvent[] = [];
            const rows = await this.agentManager.readStoredSwitchHistory(
              persistence ? saved : { ...saved, persistence: null },
              persistence
                ? this.providerSnapshotManager.readSessionHistory(persistence, {
                    ...buildConfigOverrides(saved),
                    provider: saved.provider,
                    cwd: saved.cwd,
                  })
                : (async function* () {})(),
              (event) => children.push(event),
            );
            this.agentManager.restoreSavedProviderSubagents(agentId, children);
            return rows;
          },
          retryHistory,
          { polling, version: saved.updatedAt },
        ),
      // A thread closed in this process (idle release, upgrade drain) still holds its complete
      // timeline. Serving it keeps the epoch clients follow and the one the thread resumes
      // with; a transcript read would answer in a row-hash epoch and reset every client.
      useRetainedTimeline:
        (!persistence && !saved.profileSwitches?.length) ||
        this.agentManager.hasCompleteRetainedTimeline(agentId),
    };
  }

  private async resolveControlTimeline<T>(params: {
    agentId: string;
    retryHistory: boolean;
    readSaved: (
      saved: StoredAgentRecord,
      registeredProviders: readonly AgentSnapshotPayload["provider"][],
      polling: boolean,
    ) => Promise<T>;
    readLive: (agent: ManagedAgent) => Promise<T>;
  }): Promise<T> {
    const { agentId, retryHistory, readSaved, readLive } = params;
    // Read before the first await, while the request's source is current. A bridge or tool that
    // keeps asking for a history that cannot be read is refused for longer each time.
    const polling = !isOwnerAppClient(this.currentClientType());
    const { live, record } = await this.readControlTimelineSource(agentId);
    const registeredProviders = this.providerSnapshotManager.listRegisteredProviderIds({
      enabledOnly: true,
    });
    // Reading history never resumes a thread. A resumed thread stays registered with its
    // whole history resident, so a client paging every saved thread could exhaust the heap.
    // Sending a message or another interactive request loads it. Providers without a reliable
    // passive history reader keep loading through the provider until they gain one, unless
    // this process still holds the closed thread's complete retained timeline.
    const loadsForHistory =
      !live &&
      record?.persistence?.sessionId &&
      isStoredAgentProviderAvailable(record, registeredProviders) &&
      !this.readsHistoryPassively(record.persistence.provider) &&
      !this.agentManager.hasCompleteRetainedTimeline(agentId);
    if (this.sharingRestricted) {
      const loads = Boolean(loadsForHistory);
      return this.readTimelinePassively({
        agentId,
        live,
        record,
        loads,
        polling,
        readSaved,
        readLive,
      });
    }
    if (!live && record && !loadsForHistory) {
      try {
        return await readSaved(record, registeredProviders, polling);
      } catch (error) {
        // A thread created and never prompted, or whose transcript is gone, replays nothing.
        // The saved reader refuses that so an account switch never treats a lost transcript
        // as empty; a timeline read loads such a thread instead, as before 26.11.1600.
        if (!this.shouldFallbackFromUnreadableSavedTimeline(error, record, registeredProviders)) {
          throw error;
        }
      }
    }

    const load = () =>
      ensureAgentLoadedForTimeline(agentId, {
        agentManager: this.agentManager,
        agentStorage: this.agentStorage,
        logger: this.sessionLogger,
      });
    const needsHistory = live ? this.agentManager.needsTimelineHydration(agentId) : Boolean(record);
    // The stored record names the thread's state whether or not it is loaded, so a load or an
    // idle release does not restart the growing wait.
    const agent = needsHistory
      ? await loadTimelineHistory(this.agentManager, agentId, "native", load, retryHistory, {
          polling,
          version: (record ?? (await this.agentStorage.get(agentId)))?.updatedAt,
        })
      : await load();
    if (!agent) {
      const latest = await this.agentStorage.get(agentId);
      if (!latest) throw new AgentNotFoundError(agentId);
      return readSaved(latest, registeredProviders, polling);
    }
    return readLive(agent);
  }

  /**
   * A sharing principal never starts or resumes a provider: it reads a hydrated running
   * thread or a saved or retained timeline, and every path that would load is refused.
   */
  private async readTimelinePassively<T>(params: {
    agentId: string;
    live: ManagedAgent | null | undefined;
    record: StoredAgentRecord | null | undefined;
    /** True when the saved thread could only be read by loading it through its provider. */
    loads: boolean;
    polling: boolean;
    readSaved: (
      saved: StoredAgentRecord,
      registeredProviders: readonly AgentSnapshotPayload["provider"][],
      polling: boolean,
    ) => Promise<T>;
    readLive: (agent: ManagedAgent) => Promise<T>;
  }): Promise<T> {
    const { agentId, live, record, loads, polling, readSaved, readLive } = params;
    if (live) {
      if (this.agentManager.needsTimelineHydration(agentId)) throw new PersonAccessRefused();
      return readLive(live);
    }
    if (!record || loads) throw new PersonAccessRefused();
    try {
      const registeredProviders = this.providerSnapshotManager.listRegisteredProviderIds({
        enabledOnly: true,
      });
      return await readSaved(record, registeredProviders, polling);
    } catch {
      throw new PersonAccessRefused();
    }
  }

  private async fetchControlTimeline(
    agentId: string,
    options: AgentTimelineFetchOptions,
    retryHistory: boolean,
    includeAgent = true,
  ): Promise<{
    agentPayload: AgentSnapshotPayload | null;
    provider: AgentSnapshotPayload["provider"];
    fetchedControlTimeline: AgentTimelineFetchResult;
  }> {
    return this.resolveControlTimeline({
      agentId,
      retryHistory,
      readSaved: async (saved, registeredProviders, polling) => {
        const startedAt = performance.now();
        const agentPayload = includeAgent
          ? this.buildStoredAgentPayload(saved, new Set(registeredProviders))
          : null;
        const savedSource = this.buildSavedTimelineSource(agentId, saved, retryHistory, polling);
        const fetchedControlTimeline = await this.agentManager.fetchSavedTimeline(
          agentId,
          options,
          savedSource.loadLegacyRows,
          { useRetainedTimeline: savedSource.useRetainedTimeline },
        );
        // An owner opening history can read the transcript without a provider resume.
        if (!polling && options.direction !== "before") {
          const loadMs = Math.round(performance.now() - startedAt);
          this.sessionLogger.info(
            { agentId, loadMs, retained: savedSource.useRetainedTimeline },
            "Owner read saved timeline",
          );
        }
        return { agentPayload, provider: saved.provider, fetchedControlTimeline };
      },
      readLive: async (agent) => ({
        agentPayload: includeAgent ? await this.buildAgentPayload(agent) : null,
        provider: agent.provider,
        fetchedControlTimeline: this.agentManager.fetchTimeline(agentId, options),
      }),
    });
  }

  private async readControlTimelineSource(agentId: string) {
    const current = this.agentManager.getAgent(agentId);
    const record = current ? null : await this.agentStorage.get(agentId);
    const live = current ?? this.agentManager.getAgent(agentId);
    const cwd = live?.cwd ?? record?.cwd;
    if (record?.factoryPrivateAcceptance || (cwd && isPrivateAcceptanceWorkspace(cwd)))
      throw new Error("The private Factory Acceptance transcript is unavailable.");
    return { live, record };
  }

  private async handleFetchAgentTimelineRequest(
    msg: Extract<SessionInboundMessage, { type: "fetch_agent_timeline_request" }>,
    source?: object,
  ): Promise<void> {
    const direction: AgentTimelineFetchDirection = msg.direction ?? (msg.cursor ? "after" : "tail");
    const projection = "projected" as const;
    const cursor: AgentTimelineCursor | undefined = msg.cursor
      ? {
          epoch: msg.cursor.epoch,
          seq: msg.cursor.seq,
        }
      : undefined;

    try {
      const includeAgent = msg.includeAgent !== false;
      const { agentPayload, provider, fetchedControlTimeline } = await this.fetchControlTimeline(
        msg.agentId,
        {
          direction,
          cursor,
          limit: msg.limit,
          wholeTurns: msg.wholeTurns,
        },
        msg.retryHistory === true,
        includeAgent,
      );
      const selectedTimeline = {
        timeline: fetchedControlTimeline,
        entries: fetchedControlTimeline.rows,
        startSeq: fetchedControlTimeline.startSeq,
        endSeq: fetchedControlTimeline.endSeq,
        hasOlder: fetchedControlTimeline.hasOlder,
        hasNewer: fetchedControlTimeline.hasNewer,
      };
      const startCursor =
        selectedTimeline.startSeq !== null
          ? { epoch: selectedTimeline.timeline.epoch, seq: selectedTimeline.startSeq }
          : null;
      const endCursor =
        selectedTimeline.endSeq !== null
          ? { epoch: selectedTimeline.timeline.epoch, seq: selectedTimeline.endSeq }
          : null;
      const entries = selectedTimeline.entries.filter((entry) =>
        this.supportsTimelineItem(entry.item, source),
      );

      this.emitForSource(
        {
          type: "fetch_agent_timeline_response",
          payload: {
            requestId: msg.requestId,
            agentId: msg.agentId,
            agent: includeAgent ? agentPayload : null,
            direction,
            projection,
            epoch: selectedTimeline.timeline.epoch,
            reset: fetchedControlTimeline.reset,
            staleCursor: fetchedControlTimeline.staleCursor,
            gap: fetchedControlTimeline.gap,
            window: selectedTimeline.timeline.window,
            startCursor,
            endCursor,
            hasOlder: selectedTimeline.hasOlder,
            hasNewer: selectedTimeline.hasNewer,
            ...(msg.mergeWindow === true ? { mergeWindow: true } : {}),
            entries: entries.map((entry) => {
              const payloadEntry = {
                provider,
                item: entry.item,
                timestamp: entry.timestamp,
                seqStart: entry.seqStart,
                seqEnd: entry.seqEnd,
                sourceSeqRanges: entry.sourceSeqRanges,
                turnId: undefined as string | undefined,
                collapsed: (
                  source
                    ? this.supportsForSource(CLIENT_CAPS.reasoningMergeEnum, source)
                    : this.supports(CLIENT_CAPS.reasoningMergeEnum)
                )
                  ? entry.collapsed
                  : entry.collapsed.filter((value) => value !== "reasoning_merge"),
              };
              payloadEntry.turnId = entry.turnId;
              return payloadEntry;
            }),
            error: null,
          },
        },
        source,
      );
    } catch (error) {
      if (error instanceof PersonAccessRefused) {
        this.refusePerson(msg);
        return;
      }
      if (!(error instanceof TimelineHistoryRetryError)) {
        this.sessionLogger.error(
          { err: error, agentId: msg.agentId },
          "Failed to handle fetch_agent_timeline_request",
        );
      }
      this.emitForSource(
        {
          type: "fetch_agent_timeline_response",
          payload: {
            requestId: msg.requestId,
            agentId: msg.agentId,
            agent: null,
            direction,
            projection,
            epoch: "",
            reset: false,
            staleCursor: false,
            gap: false,
            window: { minSeq: 0, maxSeq: 0, nextSeq: 0 },
            startCursor: null,
            endCursor: null,
            hasOlder: false,
            hasNewer: false,
            ...(msg.mergeWindow === true ? { mergeWindow: true } : {}),
            entries: [],
            error: error instanceof Error ? error.message : String(error),
          },
        },
        source,
      );
    }
  }

  private async handleAgentTimelineAppendRequest(
    msg: Extract<SessionInboundMessage, { type: "agent.timeline.append.request" }>,
  ): Promise<void> {
    const pluginId = parsePluginClientId(this.clientId);
    if (!pluginId) throw new Error("Only plugin sessions can append plugin timeline items");
    assertPluginTimelineDataSize(msg.item.data);
    const { seq, epoch } = await this.agentManager.appendTimelineItem(msg.agentId, {
      ...msg.item,
      pluginId,
    });
    this.emit({
      type: "agent.timeline.append.response",
      payload: { requestId: msg.requestId, seq, epoch },
    });
  }

  private async handleAgentTimelineSearchRequest(
    msg: Extract<SessionInboundMessage, { type: "agent.timeline.search.request" }>,
    source?: object,
  ): Promise<void> {
    try {
      const { epoch, rows } = await this.readControlTimelineRows(msg.agentId);
      const result = await searchTimeline({ rows, query: msg.query, cursor: msg.cursor });
      const liveAfter = this.agentManager.getAgent(msg.agentId);
      if (
        liveAfter &&
        !this.agentManager.needsTimelineHydration(msg.agentId) &&
        this.agentManager.fetchTimeline(msg.agentId, { direction: "tail", limit: 1 }).epoch !==
          epoch
      ) {
        throw new Error("History changed; search again");
      }
      this.emitForSource(
        {
          type: "agent.timeline.search.response",
          payload: {
            requestId: msg.requestId,
            agentId: msg.agentId,
            epoch,
            ...result,
            error: null,
          },
        },
        source,
      );
    } catch (error) {
      if (error instanceof PersonAccessRefused) {
        this.refusePerson(msg);
        return;
      }
      this.emitForSource(
        {
          type: "agent.timeline.search.response",
          payload: {
            requestId: msg.requestId,
            agentId: msg.agentId,
            epoch: "",
            locations: [],
            nextCursor: null,
            error: error instanceof Error ? error.message : String(error),
          },
        },
        source,
      );
    }
  }

  private async readControlTimelineRows(agentId: string): Promise<SavedTimelineRows> {
    return this.resolveControlTimeline({
      agentId,
      retryHistory: false,
      readSaved: async (saved) => {
        const savedSource = this.buildSavedTimelineSource(agentId, saved, false);
        return this.agentManager.readSavedTimelineRows(agentId, savedSource.loadLegacyRows, {
          useRetainedTimeline: savedSource.useRetainedTimeline,
        });
      },
      readLive: async () => {
        const rows = await this.agentManager.getTimelineRows(agentId);
        const timeline = this.agentManager.fetchTimeline(agentId, {
          direction: "tail",
          limit: 1,
        });
        return { epoch: timeline.epoch, rows };
      },
    });
  }

  private async handleAgentTimelineListPromptsRequest(
    msg: Extract<SessionInboundMessage, { type: "agent.timeline.list_prompts.request" }>,
    source?: object,
  ): Promise<void> {
    try {
      const { epoch, rows } = await this.readControlTimelineRows(msg.agentId);
      const index = buildTimelinePromptIndex(epoch, rows, msg.afterSeq);
      this.emitForSource(
        {
          type: "agent.timeline.list_prompts.response",
          payload: {
            requestId: msg.requestId,
            agentId: msg.agentId,
            ...index,
            error: null,
          },
        },
        source,
      );
    } catch (error) {
      if (error instanceof PersonAccessRefused) {
        this.refusePerson(msg);
        return;
      }
      if (!(error instanceof TimelineHistoryRetryError)) {
        this.sessionLogger.error(
          { err: error, agentId: msg.agentId },
          "Failed to handle agent.timeline.list_prompts.request",
        );
      }
      this.emitForSource(
        {
          type: "agent.timeline.list_prompts.response",
          payload: {
            requestId: msg.requestId,
            agentId: msg.agentId,
            epoch: "",
            prompts: [],
            error: error instanceof Error ? error.message : String(error),
          },
        },
        source,
      );
    }
  }

  private async handleProviderSubagentListRequest(
    msg: Extract<SessionInboundMessage, { type: "agent.provider_subagents.list.request" }>,
  ): Promise<void> {
    try {
      // Reads may come from the sidebar. Use in-memory descriptors, including those already
      // restored from saved history, without starting or resuming a provider session.
      const record = await this.agentStorage.get(msg.parentAgentId);
      if (record?.archivedAt) {
        throw new Error(`Agent is archived: ${msg.parentAgentId}`);
      }
      const loaded = this.agentManager.getAgent(msg.parentAgentId) !== null;
      if (!loaded && !record) {
        throw new AgentNotFoundError(msg.parentAgentId);
      }
      if (!loaded && record?.internal) {
        // Matches the loaded path, which hides internal agents from this list.
        throw new Error(`Unknown agent '${msg.parentAgentId}'`);
      }
      this.emit({
        type: "agent.provider_subagents.list.response",
        payload: {
          requestId: msg.requestId,
          parentAgentId: msg.parentAgentId,
          subagents: this.agentManager.listProviderSubagents(msg.parentAgentId, record),
          error: null,
        },
      });
    } catch (error) {
      this.emit({
        type: "agent.provider_subagents.list.response",
        payload: {
          requestId: msg.requestId,
          parentAgentId: msg.parentAgentId,
          subagents: [],
          error: error instanceof Error ? error.message : String(error),
        },
      });
    }
  }

  private async handleProviderSubagentTimelineRequest(
    msg: Extract<SessionInboundMessage, { type: "agent.provider_subagents.timeline.get.request" }>,
    source?: object,
  ): Promise<void> {
    const direction: AgentTimelineFetchDirection = msg.direction ?? (msg.cursor ? "after" : "tail");
    try {
      await ensureUnarchivedAgentLoaded(msg.parentAgentId, {
        agentManager: this.agentManager,
        agentStorage: this.agentStorage,
        logger: this.sessionLogger,
      });
      const descriptor = this.agentManager.getProviderSubagent(msg.parentAgentId, msg.subagentId);
      if (!descriptor) {
        throw new Error("Provider subagent not found");
      }
      // COMPAT(projectedSubagentTimeline): added after v0.8.0, remove after 2027-03-14.
      const supportsProjection = source
        ? this.supportsForSource(CLIENT_CAPS.projectedSubagentTimeline, source)
        : this.supports(CLIENT_CAPS.projectedSubagentTimeline);
      const timeline = this.agentManager.fetchProviderSubagentTimeline(
        msg.parentAgentId,
        msg.subagentId,
        {
          direction,
          cursor: msg.cursor,
          limit: msg.limit ?? (direction === "after" ? 0 : 200),
        },
      );
      const rows = timeline.rows.filter((row) => this.supportsTimelineItem(row.item, source));
      this.emitForSource(
        {
          type: "agent.provider_subagents.timeline.get.response",
          payload: {
            requestId: msg.requestId,
            parentAgentId: msg.parentAgentId,
            subagentId: msg.subagentId,
            provider: descriptor.provider,
            direction,
            epoch: timeline.epoch,
            projection: "projected",
            startCursor:
              timeline.startSeq === null ? null : { epoch: timeline.epoch, seq: timeline.startSeq },
            endCursor:
              timeline.endSeq === null ? null : { epoch: timeline.epoch, seq: timeline.endSeq },
            reset: timeline.reset,
            staleCursor: timeline.staleCursor,
            gap: timeline.gap,
            window: timeline.window,
            hasOlder: supportsProjection && timeline.hasOlder,
            hasNewer: supportsProjection && timeline.hasNewer,
            rows: supportsProjection
              ? rows.map((row) => ({
                  item: row.item,
                  timestamp: row.timestamp,
                  seq: row.seqEnd,
                  seqStart: row.seqStart,
                  seqEnd: row.seqEnd,
                  sourceSeqRanges: row.sourceSeqRanges,
                }))
              : [
                  {
                    seq: timeline.window.maxSeq,
                    timestamp: new Date().toISOString(),
                    item: {
                      type: "assistant_message",
                      text: "Please upgrade the Vorteo app to view this subagent conversation.",
                    },
                  },
                ],
            error: null,
          },
        },
        source,
      );
    } catch (error) {
      this.emitForSource(
        {
          type: "agent.provider_subagents.timeline.get.response",
          payload: {
            requestId: msg.requestId,
            parentAgentId: msg.parentAgentId,
            subagentId: msg.subagentId,
            provider: null,
            direction,
            epoch: "",
            reset: false,
            staleCursor: false,
            gap: false,
            window: { minSeq: 0, maxSeq: 0, nextSeq: 0 },
            hasOlder: false,
            hasNewer: false,
            rows: [],
            error: error instanceof Error ? error.message : String(error),
          },
        },
        source,
      );
    }
  }

  private async handleAgentForkContextRequest(
    msg: Extract<SessionInboundMessage, { type: "agent.fork_context.request" }>,
  ): Promise<void> {
    try {
      const snapshot = await ensureAgentLoaded(msg.agentId, {
        agentManager: this.agentManager,
        agentStorage: this.agentStorage,
        logger: this.sessionLogger,
      });
      // Its history was not written in Vorteo; a fork would carry it into a thread nobody holds.
      if (snapshot.config.importHold) {
        throw new Error(
          "This thread was brought in from outside Vorteo; lift the hold before forking it.",
        );
      }
      const agentPayload = await this.buildAgentPayload(snapshot);
      const timeline = this.agentManager.fetchTimeline(msg.agentId, {
        direction: "tail",
        limit: 0,
      });
      const forkContext = buildAgentForkContextAttachment({
        rows: timeline.rows,
        cursorBoundary: msg.boundaryCursor
          ? { timelineEpoch: timeline.epoch, cursor: msg.boundaryCursor }
          : null,
        boundaryMessageId: msg.boundaryMessageId,
        agentTitle: agentPayload.title,
        cwd: snapshot.cwd,
      });

      this.emit({
        type: "agent.fork_context.response",
        payload: {
          requestId: msg.requestId,
          agentId: msg.agentId,
          attachment: forkContext.attachment,
          itemCount: forkContext.itemCount,
          boundaryCursor: forkContext.boundaryCursor,
          boundaryMessageId: forkContext.boundaryMessageId,
          error: null,
        },
      });
    } catch (error) {
      this.sessionLogger.error(
        { err: error, agentId: msg.agentId },
        "Failed to handle agent.fork_context.request",
      );
      this.emit({
        type: "agent.fork_context.response",
        payload: {
          requestId: msg.requestId,
          agentId: msg.agentId,
          attachment: null,
          itemCount: 0,
          boundaryCursor: msg.boundaryCursor ?? null,
          boundaryMessageId: msg.boundaryMessageId ?? null,
          error: error instanceof Error ? error.message : String(error),
        },
      });
    }
  }

  /**
   * A person's new thread with no chosen title is named from its first message. It also names
   * its workspace while that workspace has no title and no other messaged thread, such as an
   * empty workspace getting its first thread from the draft tab. A later thread never renames
   * the workspace (#1779 keeps that), and one created with its prompt names itself.
   */
  private scheduleCreatedAgentNaming(input: {
    agentId: string;
    provider: AgentProvider;
    workspaceId: string;
    cwd: string;
    prompt: string | undefined;
    provisionalTitle: string | null;
    chosenTitle: string | null | undefined;
    request: { callerAgentId?: string | null; origin?: string | null };
  }): void {
    // Only a person's own request: not another agent, daemon or service.
    const startedByPerson = !input.request.callerAgentId && !input.request.origin;
    if (!input.prompt || !startedByPerson || input.chosenTitle?.trim()) return;
    this.workspaceAutoName.titleSuggestions.scheduleForAgent({
      agentId: input.agentId,
      provider: input.provider,
      workspaceId: input.workspaceId,
      cwd: input.cwd,
      text: input.prompt,
      provisionalTitle: input.provisionalTitle,
    });
  }

  private async prepareAgentMessage(
    agentId: string,
    text: string,
    origin?: string | null,
  ): Promise<void> {
    await ensureAgentLoaded(agentId, {
      agentManager: this.agentManager,
      agentStorage: this.agentStorage,
      logger: this.sessionLogger,
    });
    const stored = await this.agentStorage.get(agentId);
    if (!stored || stored.title || stored.lastUserMessageAt) return;
    const { provisionalTitle } = resolveCreateAgentTitles({ initialPrompt: text });
    // A rename made at the same moment wins over the first-line title and the name after it.
    if (!provisionalTitle || !(await this.agentManager.setTitleIfUnset(agentId, provisionalTitle)))
      return;
    // The first message a person typed into a thread that already existed names it, and its
    // workspace while that has no title and no other thread. Relayed messages carry an origin.
    if (!stored.internal && !origin) {
      this.workspaceAutoName.titleSuggestions.scheduleForAgent({
        agentId,
        provider: stored.provider,
        workspaceId: stored.workspaceId ?? null,
        cwd: stored.cwd,
        text,
        provisionalTitle,
      });
    }
  }

  private async handleSendAgentMessageRequest(
    msg: Extract<SessionInboundMessage, { type: "send_agent_message_request" }>,
  ): Promise<void> {
    const resolved = await this.resolveAgentIdentifier(msg.agentId);
    if (!resolved.ok) {
      this.emit({
        type: "send_agent_message_response",
        payload: {
          requestId: msg.requestId,
          agentId: msg.agentId,
          accepted: false,
          error: resolved.error,
        },
      });
      return;
    }

    try {
      const agentId = resolved.agentId;

      const recordOwnerMessage = async () => {
        // Service principals never acquire owner provenance for their messages.
        if (!msg.origin && !msg.sourceAgentId && !this.isRestrictedPrincipal()) {
          await this.ownerEvidence.record({
            taskId: agentId,
            principalId: this.principalId,
            clientId: this.clientId,
            messageId: msg.messageId ?? msg.requestId,
            text: msg.text,
          });
        }
      };
      // Only steering is open to services (agent grants); a sharing principal gets no more.
      const activeTurnBehavior = isSharingRestrictedPrincipal(this.principalId)
        ? "steer"
        : (msg.activeTurnBehavior ?? (msg.sourceAgentId ? "steer" : "interrupt"));
      const prompt = buildAgentPrompt(
        this.isRestrictedPrincipal() ? this.attributeServiceText(msg.text) : msg.text,
        msg.images,
        msg.attachments,
      );
      this.sessionLogger.trace(
        {
          agentId,
          messageId: msg.messageId,
          activeTurnBehavior: msg.activeTurnBehavior,
          textPrefix: msg.text.slice(0, 80),
        },
        "agent.session.send_agent_message",
      );
      let queued!: () => void;
      const admitted = new Promise<void>((acceptAdmission) => {
        queued = acceptAdmission;
      });
      let deliveryStatus: "queued" | undefined;
      const send = async () => {
        if (msg.sourceAgentId) {
          await this.assertAgentMessageTargetAvailable(agentId);
          const receipt = this.agentMessages.enqueue({
            recipientId: agentId,
            messageId: msg.messageId,
            prompt,
            source: {
              kind: "agent-message",
              agentId: msg.sourceAgentId,
              serverId: msg.sourceAgentServerId,
              title: !msg.sourceAgentServerId
                ? (this.agentManager.getAgent(msg.sourceAgentId)?.config.title ?? undefined)
                : undefined,
            },
            activeTurnBehavior,
            sessionMode: msg.sessionMode,
            clearPendingPermissions: false,
          });
          deliveryStatus = "queued";
          queued();
          await receipt.dispatched;
          return;
        }
        const result = await sendPromptToAgent({
          agentManager: this.agentManager,
          agentStorage: this.agentStorage,
          agentId,
          prompt,
          messageId: msg.messageId,
          activeTurnBehavior,
          runOptions: msg.origin ? { origin: msg.origin } : undefined,
          sessionMode: msg.sessionMode,
          applyAccountOrder: !msg.origin && this.isOwnerAccountOrderSend(),
          // A service message must not answer the owner's pending approvals for them.
          clearPendingPermissions: !this.isRestrictedPrincipal(),
          logger: this.sessionLogger,
        });
        // The owner's account order held the send: it waits in the thread's queue.
        if (result.disposition === "queued") deliveryStatus = "queued";
        if (result.disposition === "turn_started") {
          await waitForAgentRunStartWithTimeout(
            this.agentManager,
            agentId,
            this.delivery.requestSignal,
          );
        }
      };
      const sent = msg.messageId
        ? this.messageReceipts.send({
            agentId,
            messageId: msg.messageId,
            request: {
              prompt,
              ...(msg.origin ? { origin: msg.origin } : {}),
              sourceAgentId: msg.sourceAgentId,
              sourceAgentServerId: msg.sourceAgentServerId,
              sessionMode: msg.sessionMode,
              activeTurnBehavior,
            },
            prepare: async () => {
              // Service messages neither title the agent nor count as owner evidence.
              if (!msg.sourceAgentId && !this.isRestrictedPrincipal()) {
                await this.prepareAgentMessage(agentId, msg.text, msg.origin);
                await recordOwnerMessage();
              }
            },
            send,
          })
        : (async () => {
            if (!msg.sourceAgentId) await recordOwnerMessage();
            await send();
          })();
      void sent.catch((error) => {
        if (deliveryStatus === "queued") {
          this.handleAgentRunError(agentId, error, "Failed to dispatch queued agent message");
        }
      });
      await Promise.race([sent, admitted]);

      this.emit({
        type: "send_agent_message_response",
        payload: {
          requestId: msg.requestId,
          agentId,
          accepted: true,
          ...(deliveryStatus ? { deliveryStatus } : {}),
          error: null,
        },
      });
    } catch (error) {
      if (this.delivery.requestSignal.aborted) return;
      this.handleAgentRunError(resolved.agentId, error, "Failed to send agent message");
      const busy = findNativeSessionBusyError(error);
      // A copy is offered only where the copy request would be accepted.
      const copyAllowed =
        busy?.canContinueInCopy === true &&
        (await this.agentStorage.get(resolved.agentId).then(
          (record) => (record ? nativeCopyRefusal(record) === null : false),
          () => false,
        ));
      this.emit({
        type: "send_agent_message_response",
        payload: {
          requestId: msg.requestId,
          agentId: resolved.agentId,
          accepted: false,
          error: busy?.message ?? errorToFriendlyMessage(error),
          // Additive: older apps read only `error` and keep showing the generic failure.
          ...(isRestartHoldError(error) ? { errorCode: "restart_hold" as const } : {}),
          ...(busy
            ? {
                refusal: {
                  kind: "native_session_busy",
                  sessionId: busy.sessionId,
                  holder: busy.holder,
                  canContinueInCopy: copyAllowed,
                },
              }
            : {}),
        },
      });
    }
  }

  private async assertAgentMessageTargetAvailable(agentId: string): Promise<void> {
    const liveTarget = this.agentManager.getAgent(agentId);
    const storedTarget = liveTarget ? null : await this.agentStorage.get(agentId);
    if (!storedTarget?.archivedAt) return;
    if (storedTarget.workspaceId) {
      const targetWorkspace = await this.workspaceRegistry.get(storedTarget.workspaceId);
      if (!targetWorkspace || targetWorkspace.archivedAt) {
        throw new WorkspaceArchivedError(storedTarget.workspaceId, agentId);
      }
    }
    throw new AgentArchivedError(agentId);
  }

  private async handleWaitForFinish(
    agentIdOrIdentifier: string,
    requestId: string,
    timeoutMs?: number,
  ): Promise<void> {
    const sourceSignal = this.delivery.requestSignal;
    sourceSignal.throwIfAborted();
    const resolved = await this.resolveAgentIdentifier(agentIdOrIdentifier);
    if (!resolved.ok) {
      this.emit({
        type: "wait_for_finish_response",
        payload: {
          requestId,
          status: "error",
          final: null,
          error: resolved.error,
          lastMessage: null,
        },
      });
      return;
    }

    const agentId = resolved.agentId;
    const abortController = new AbortController();
    const hasTimeout = typeof timeoutMs === "number" && timeoutMs > 0;
    const timeoutHandle = hasTimeout
      ? setTimeout(() => {
          abortController.abort("timeout");
        }, timeoutMs)
      : null;

    try {
      await this.agentMessages.waitForDispatch(
        agentId,
        AbortSignal.any([abortController.signal, sourceSignal]),
      );

      const live = this.agentManager.getAgent(agentId);
      if (!live) {
        const settled = await this.readSettledAgent(agentId);
        if (!settled) {
          this.emit({
            type: "wait_for_finish_response",
            payload: {
              requestId,
              status: "error",
              final: null,
              error: `Agent not found: ${agentId}`,
              lastMessage: null,
            },
          });
          return;
        }
        const { record, lastMessage } = settled;
        const final = this.buildStoredAgentPayload(record);
        let status: "permission" | "error" | "idle";
        if (record.attentionReason === "permission") {
          status = "permission";
        } else if (record.lastStatus === "error") {
          status = "error";
        } else {
          status = "idle";
        }
        const error = resolveWaitForFinishError({ status, final });
        this.emit({
          type: "wait_for_finish_response",
          payload: { requestId, status, final, error, lastMessage },
        });
        return;
      }

      let result = await this.agentManager.waitForAgentEvent(agentId, {
        signal: AbortSignal.any([abortController.signal, sourceSignal]),
        waitForActive: true,
      });
      let final = await this.getAgentPayloadById(agentId);
      if (!final) {
        throw new Error(`Agent ${agentId} disappeared while waiting`);
      }

      let status: "permission" | "error" | "idle";
      if (result.permission) {
        status = "permission";
      } else if (result.status === "error") {
        status = "error";
      } else {
        status = "idle";
      }
      const error = resolveWaitForFinishError({ status, final });

      this.emit({
        type: "wait_for_finish_response",
        payload: { requestId, status, final, error, lastMessage: result.lastMessage },
      });
    } catch (error) {
      if (sourceSignal.aborted) return;
      const isAbort =
        error instanceof Error &&
        (error.name === "AbortError" || error.message.toLowerCase().includes("aborted"));
      if (!isAbort) {
        const message = errorToFriendlyMessage(error);
        this.sessionLogger.error({ err: error, agentId }, "wait_for_finish_request failed");
        const final = await this.getAgentPayloadById(agentId);
        this.emit({
          type: "wait_for_finish_response",
          payload: {
            requestId,
            status: "error",
            final,
            error: message,
            lastMessage: null,
          },
        });
        return;
      }

      const final = await this.getAgentPayloadById(agentId);
      if (!final) {
        throw new Error(`Agent ${agentId} disappeared while waiting`, { cause: error });
      }
      this.emit({
        type: "wait_for_finish_response",
        payload: { requestId, status: "timeout", final, error: null, lastMessage: null },
      });
    } finally {
      if (timeoutHandle) {
        clearTimeout(timeoutHandle);
      }
    }
  }

  /**
   * Emit a message to the client
   */
  // COMPAT(explicitEventSubscriptions): added in v0.8.0, remove legacy broadcasts after 2027-03-08.
  private wantsEvent(event: SessionEventSubscription, source?: object): boolean {
    // COMPAT(workspaceSetupObservation): added in v0.12.0, remove global setup delivery after 2027-04-19 once client floor >= v0.12.0.
    if (
      event === "workspace_setup_progress" &&
      source &&
      this.supportsForSource(CLIENT_CAPS.workspaceSetupObservation, source)
    )
      return false;
    for (const subscription of this.eventSubscriptions.values()) {
      if (
        (!source || subscription.owner.source === source) &&
        subscription.events.has(event) &&
        !(
          event === "workspace_setup_progress" &&
          this.supportsForSource(CLIENT_CAPS.workspaceSetupObservation, subscription.owner.source)
        )
      )
        return true;
    }
    if (!source && this.clientSources.size > 0) {
      return [...this.clientSources.keys()].some((candidate) => this.wantsEvent(event, candidate));
    }
    if (source && this.delivery.isModern(source)) return false;
    if (!source && !this.delivery.hasLegacySources()) return false;
    // COMPAT(ownedSubscriptions): added in v0.8.0, remove implicit event delivery after 2027-03-09.
    const capabilities = source
      ? (this.clientSources.get(source)?.capabilities ?? this.clientCapabilities)
      : this.clientCapabilities;
    return legacyWantsEvent(event, capabilities);
  }

  private emitEventToOwner(
    subscription: { owner: OwnedSubscription; notifications: boolean },
    message: SessionOutboundMessage,
    notified: Set<object>,
  ): void {
    if (
      message.type !== "agent_attention_required" &&
      message.type !== "terminal_attention_required"
    ) {
      subscription.owner.emit(message);
      return;
    }
    const shouldNotify =
      message.payload.shouldNotify &&
      subscription.notifications &&
      !notified.has(subscription.owner.source);
    subscription.owner.emit(
      message.type === "agent_attention_required"
        ? { ...message, payload: { ...message.payload, shouldNotify } }
        : { ...message, payload: { ...message.payload, shouldNotify } },
    );
    if (shouldNotify) notified.add(subscription.owner.source);
  }

  /** One session can hold several connections, and not each of them may see graph runs. */
  private mayHearEvent(event: SessionEventSubscription, source: object): boolean {
    return !OWNER_APP_EVENTS.has(event) || this.canUseGraphRuns(source);
  }

  private emitSubscribedEvent(message: SessionOutboundMessage, onlySource?: object): boolean {
    const event = sessionEventCategory(message);
    if (!event) return false;
    if (!this.permitsOutbound(message)) return true;
    const delivered = new Set<object>();
    const notified = new Set<object>();
    for (const subscription of this.eventSubscriptions.values()) {
      if (
        !subscription.events.has(event) ||
        (event === "workspace_setup_progress" &&
          this.supportsForSource(
            CLIENT_CAPS.workspaceSetupObservation,
            subscription.owner.source,
          )) ||
        (onlySource && subscription.owner.source !== onlySource) ||
        !this.mayHearEvent(event, subscription.owner.source)
      )
        continue;
      this.emitEventToOwner(subscription, message, notified);
      delivered.add(subscription.owner.source);
    }
    this.emitToOlderClients(message, event, delivered, onlySource);
    return true;
  }

  // COMPAT(ownedSubscriptions): added in v0.8.0, remove implicit event delivery after 2027-03-09.
  private emitToOlderClients(
    message: SessionOutboundMessage,
    event: SessionEventSubscription,
    delivered: ReadonlySet<object>,
    onlySource?: object,
  ): void {
    // Nothing here asks who may hear these, and no older client knows of them.
    if (OWNER_APP_EVENTS.has(event)) return;
    if (this.onMessageToSource && this.clientSources.size > 0) {
      for (const source of this.clientSources.keys()) {
        if (
          (!onlySource || source === onlySource) &&
          !delivered.has(source) &&
          !this.delivery.isModern(source) &&
          this.wantsEvent(event, source)
        )
          this.onMessageToSource(source, this.workspaceSetupMessageForClient(message, source));
      }
    } else if (delivered.size === 0 && this.wantsEvent(event)) this.onMessage(message);
  }

  private emit(msg: SessionOutboundMessage): void {
    if (!this.permitsOutbound(msg)) return;
    if (msg.type === "workspace_setup_progress") {
      const { workspaceId, subscriptionId: _subscriptionId, ...snapshot } = msg.payload;
      this.workspaceSetupObservation.publish(workspaceId, snapshot);
      return;
    }
    if (this.delivery.reply(msg)) return;
    if (this.emitSubscribedEvent(msg)) return;
    // JSON.stringify(msg) is only computed when trace is enabled — it runs for
    // every outbound message otherwise, and trace is disabled by default.
    // Optional-chained because test logger stubs don't implement isLevelEnabled.
    if (this.sessionLogger.isLevelEnabled?.("trace")) {
      this.sessionLogger.trace(
        {
          messageType: msg.type,
          payloadBytes: JSON.stringify(msg).length,
        },
        "agent.session.outbound",
      );
    }
    if (msg.type === "workspace_setup_status_response") {
      if (this.clientSources.size > 0 && this.onMessageToSource) {
        for (const [source] of this.clientSources) {
          this.onMessageToSource(source, this.workspaceSetupMessageForClient(msg, source));
        }
        return;
      }
      msg = this.workspaceSetupMessageForClient(msg);
    }
    this.onMessage(msg);
  }

  // COMPAT(workspaceSetupBlocked): added in v0.8.0, remove after 2027-03-07 once client floor >= v0.8.0.
  private workspaceSetupMessageForClient(
    message: SessionOutboundMessage,
    source?: object,
  ): SessionOutboundMessage {
    if (
      message.type !== "workspace_setup_progress" &&
      message.type !== "workspace_setup_status_response"
    )
      return message;
    const supportsBlocked = source
      ? this.supportsForSource(CLIENT_CAPS.workspaceSetupBlocked, source)
      : this.supports(CLIENT_CAPS.workspaceSetupBlocked);
    const snapshot =
      message.type === "workspace_setup_progress" ? message.payload : message.payload.snapshot;
    if (supportsBlocked || snapshot?.status !== "blocked") return message;
    const legacySnapshot = {
      ...snapshot,
      status: "failed" as const,
      error:
        "Workspace setup is blocked pending approval of code from a fork pull request. Update Vorteo to review and run setup.",
    };
    return message.type === "workspace_setup_progress"
      ? { ...message, payload: { ...message.payload, ...legacySnapshot } }
      : { ...message, payload: { ...message.payload, snapshot: legacySnapshot } };
  }

  private emitBinary(frame: Uint8Array): void {
    if (!this.onBinaryMessage || this.sharingRestricted) {
      return;
    }
    try {
      this.onBinaryMessage(frame);
    } catch (error) {
      this.sessionLogger.error({ err: error }, "Failed to emit binary frame");
    }
  }

  private async emitBinaryReply(frame: Uint8Array, source?: object): Promise<void> {
    if (this.sharingRestricted) return;
    if (source && this.onBinaryMessageToSource) {
      this.delivery.authorizeBinaryReply(frame, source);
      await this.onBinaryMessageToSource(source, frame);
      return;
    }
    this.emitBinary(frame);
  }

  private observeSourceSend(send: () => void | Promise<void>): Promise<void> {
    let pending: Promise<void>;
    try {
      pending = Promise.resolve(send());
    } catch (error) {
      pending = Promise.reject(error);
    }
    // Legacy producers fire and forget; owned streams await the same failure.
    void pending.catch((error) =>
      this.sessionLogger.warn({ err: error }, "Failed to emit source frame"),
    );
    return pending;
  }

  private emitForSource(msg: SessionOutboundMessage, source?: object): void {
    if (source && this.onMessageToSource) {
      msg = this.delivery.authorizeReply(msg, source);
      this.onMessageToSource(source, msg);
      return;
    }
    this.emit(msg);
  }

  /**
   * Clean up session resources
   */
  public async cleanup(): Promise<void> {
    this.sessionLogger.trace({}, "agent.session.lifecycle.cleanup");
    this.isCleanedUp = true;
    this.unsubscribeSetupObservation();
    await this.delivery.close();

    if (this.unsubscribeAgentEvents) {
      this.unsubscribeAgentEvents();
      this.unsubscribeAgentEvents = null;
    }
    this.unsubscribeProjectMutations?.();
    this.unsubscribeProjectMutations = null;
    this.unsubscribePluginChanges?.();
    this.unsubscribePluginChanges = null;
    this.unsubscribeWorkspaceMutations?.();
    this.unsubscribeWorkspaceMutations = null;
    this.agentUpdates.dispose();
    await this.hubExecutionController?.cleanup();
    if (this.unsubscribeTerminalWorkspaceContributionEvents) {
      this.unsubscribeTerminalWorkspaceContributionEvents();
      this.unsubscribeTerminalWorkspaceContributionEvents = null;
    }
    this.providerCatalogSession.dispose();

    this.terminalController.dispose();

    this.workspaceFilesSession.dispose();

    this.checkoutSession.cleanup();

    this.workspaceGitObserver.dispose();
  }
}

interface CloneRepositoryInput {
  name: string;
  displayName: string;
  cloneUrl: string;
}

function normalizeCloneRepository(input: {
  repo: string;
  cloneProtocol?: "https" | "ssh";
}): CloneRepositoryInput {
  const trimmed = input.repo.trim();
  if (!trimmed) {
    throw new Error("Repository is required");
  }

  const remote = parseGitRemoteLocation(trimmed);
  if (remote) {
    const segments = remote.path.split("/").filter(Boolean);
    const name = segments.at(-1);
    if (!name || !isValidGitHubRepoSegment(name)) {
      throw new Error("Repository name contains invalid characters");
    }
    return { name, displayName: remote.path, cloneUrl: trimmed };
  }

  const [owner, rawName, ...extra] = trimmed.split("/");
  if (!owner || !rawName || extra.length > 0) {
    throw new Error("Repository must use owner/repo format or a git remote URL");
  }
  const name = rawName.endsWith(".git") ? rawName.slice(0, -4) : rawName;
  if (!isValidGitHubRepoSegment(owner) || !isValidGitHubRepoSegment(name)) {
    throw new Error("Repository contains invalid characters");
  }
  if (!input.cloneProtocol) {
    throw new Error("Clone protocol is required for owner/repo repository names");
  }
  const cloneUrl =
    input.cloneProtocol === "ssh"
      ? `git@github.com:${owner}/${name}.git`
      : `https://github.com/${owner}/${name}.git`;
  return {
    name,
    displayName: `${owner}/${name}`,
    cloneUrl,
  };
}

function isValidGitHubRepoSegment(value: string): boolean {
  return /^[A-Za-z0-9._-]+$/u.test(value);
}

const DIRECT_SESSION_EVENT_CATEGORIES = new Set<SessionEventSubscription>([
  "project.update",
  "providers_snapshot_update",
  "agent_attention_required",
  "agent_permission_request",
  "agent_permission_resolved",
  "checkout_status_update",
  "script_status_update",
  "workspace_setup_progress",
  "agent.provider_subagents.update",
  "terminal_attention_required",
  "activity_log",
  "hub.execution.agent.update",
  "hub.execution.agent.stream",
  "sidebar.state.changed",
  "schedule.changed",
  "previews.changed",
  "provider.usage.changed",
  "graph.run.changed",
  "graph.changed",
  "graph.practice.changed",
]);

/** Told only to a connection that `canUseGraphRuns` admits. */
const OWNER_APP_EVENTS: ReadonlySet<SessionEventSubscription> = new Set([
  "graph.run.changed",
  "graph.changed",
  "graph.practice.changed",
]);

const STATUS_SESSION_EVENT_CATEGORIES: Readonly<Record<string, SessionEventSubscription>> = {
  server_info: "status.server_info",
  daemon_config_changed: "status.daemon_config_changed",
  plugin_catalog_changed: "status.plugin_catalog_changed",
  plugin_settings_changed: "status.plugin_settings_changed",
};

function sessionEventCategory(message: SessionOutboundMessage): SessionEventSubscription | null {
  if (message.type === "status") {
    return STATUS_SESSION_EVENT_CATEGORIES[message.payload.status] ?? null;
  }
  return DIRECT_SESSION_EVENT_CATEGORIES.has(message.type as SessionEventSubscription)
    ? (message.type as SessionEventSubscription)
    : null;
}

// COMPAT(ownedSubscriptions): added in v0.8.0, remove implicit event delivery after 2027-03-09.
function legacyWantsEvent(
  event: SessionEventSubscription,
  capabilities: ReadonlySet<ClientCapability>,
): boolean {
  if (event === "project.update" && !capabilities.has(CLIENT_CAPS.projectUpdates)) return false;
  switch (event) {
    case "project.update":
    case "providers_snapshot_update":
    case "agent_attention_required":
    case "agent_permission_request":
    case "agent_permission_resolved":
      return !capabilities.has(CLIENT_CAPS.explicitEventSubscriptions);
    case "agent.provider_subagents.update":
      return capabilities.has(CLIENT_CAPS.providerSubagents);
    case "sidebar.state.changed":
    case "schedule.changed":
    case "provider.usage.changed":
    case "graph.run.changed":
    case "graph.changed":
    case "graph.practice.changed":
      return false;
    default:
      return true;
  }
}

function toProjectDirectoryRequestError(error: unknown): ProjectDirectoryRequestError {
  if (error instanceof ProjectDirectoryRequestError) return error;
  if (error instanceof ProjectsFolderError) {
    return new ProjectDirectoryRequestError("outside_projects_folder", error.message);
  }
  return new ProjectDirectoryRequestError(
    "registration_failed",
    error instanceof Error ? error.message : "Failed to create project directory",
  );
}
function createHostSession(options: SessionOptions, session: Session): ConnectedHostSession | null {
  if (!options.connectedHosts) return null;
  return new ConnectedHostSession(
    options.connectedHosts,
    session.delivery,
    { sourceId: options.sourceId ?? "owner", manageSources: false },
    () => session.getPermissions(),
    (message) => session.publish(message),
    () => session.isRouted(),
    session.getSessionId(),
    () => options.getConnectedHostBufferedAmount?.() ?? 0,
  );
}

function hostSource(options: SessionOptions): string {
  return options.sourceId ?? "owner";
}

/** The placement a person's listing entry carries until the guard writes its own over it. */
const PERSON_ENTRY_PLACEMENT: ProjectPlacementPayload = {
  projectKey: PERSON_GROUP_ID,
  projectName: PERSON_GROUP_NAME,
  workspaceName: null,
  checkout: {
    cwd: "",
    isGit: false,
    currentBranch: null,
    remoteUrl: null,
    worktreeRoot: null,
    isPaseoOwnedWorktree: false,
    mainRepoRoot: null,
  },
};

/** A person's listing is always complete, so it never has another page. */
const PERSON_ONE_PAGE = { nextCursor: null, prevCursor: null, hasMore: false };

/** Thrown inside a handler to answer a sharing principal with the guard's opaque refusal. */
class PersonAccessRefused extends Error {}

/**
 * What a session holds for a sharing principal. Without a person ID, the sharing state
 * and a sign-in time there is no guard, and a sharing principal without a guard sends
 * and receives nothing.
 */
/**
 * The subscription family of a guest's workspace list. Not "workspaces": that family
 * is what turns on the owner's workspace observers.
 */
const PERSON_WORKSPACE_FEED = "person_workspaces";

function isSharingManagementRequest(msg: SessionInboundMessage): msg is SharingManagementRequest {
  return msg.type.startsWith("sharing.");
}

function sharingSessionParts(
  options: Pick<
    SessionOptions,
    "principalId" | "personSessions" | "signedInAt" | "sharingManagement"
  >,
): {
  restricted: boolean;
  personSessions: PersonSessionSource | null;
  personGuard: PersonSessionGuard | null;
  management: SharingManagement | null;
} {
  const personId = personIdOfPrincipal(options.principalId);
  const personSessions = options.personSessions ?? null;
  const personGuard =
    personId && personSessions && options.signedInAt
      ? new PersonSessionGuard({
          personId,
          signedInAt: options.signedInAt,
          current: () => personSessions.viewFor(personId),
        })
      : null;
  return {
    restricted: isSharingRestrictedPrincipal(options.principalId),
    personSessions,
    personGuard,
    management: options.sharingManagement ?? null,
  };
}

/**
 * Wraps service text in daemon-written markers carrying a random per-message tag,
 * so text cannot imitate either marker. The label loses control, format (including
 * zero-width and direction marks), line-separator, quote and bracket characters.
 * `@` mentions are neutralized because Claude expands `@path` into file contents
 * without a tool call.
 */
export function attributeServiceMessage(label: string, text: string): string {
  const safeLabel =
    label.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\u0085"[\]]/gu, " ").trim() || "service";
  const tag = randomBytes(4).toString("hex");
  const header = `[Message ${tag} from service credential "${safeLabel}", not from the owner]`;
  const body = text.replace(/(^|[^\p{L}\p{N}_.+-])@(?=[^\s@])/gu, "$1\uFF20");
  return `${header}\n\n${body}\n\n[End of service credential message ${tag}]`;
}

/** Whether a checkout or worktree belongs in `project`: the project's folder is its repository. */
function isWorkspaceRepositoryProject(
  workspace: PersistedWorkspaceRecord,
  project: PersistedProjectRecord,
): boolean {
  const repositoryRoot = workspace.mainRepoRoot ?? workspace.worktreeRoot;
  return (
    repositoryRoot !== null &&
    areEquivalentPaths(
      projectsFolderLocation(repositoryRoot),
      projectsFolderLocation(project.rootPath),
    )
  );
}

function dedupeSlashCommands<T extends { name: string }>(commands: readonly T[]): T[] {
  const seen = new Set<string>();
  const unique: T[] = [];
  for (const command of commands) {
    if (seen.has(command.name)) continue;
    seen.add(command.name);
    unique.push(command);
  }
  return unique;
}

function createExecutionNodeSession(
  registry: ExecutionNodeRegistry | undefined,
  emit: (message: SessionOutboundMessage) => void,
): ExecutionNodeSession | null {
  return registry ? new ExecutionNodeSession(registry, emit) : null;
}

function extractDefinedNodeUpdates(nodeUpdates?: {
  attachedNodeIds?: string[];
  primaryNodeId?: string | null;
  hostExcluded?: boolean;
  nodePolicy?: AgentSnapshotPayload["nodePolicy"];
  repinNodeIds?: string[];
}): {
  attachedNodeIds?: string[];
  primaryNodeId?: string | null;
  hostExcluded?: boolean;
  nodePolicy?: AgentSnapshotPayload["nodePolicy"];
  repinNodeIds?: string[];
} | null {
  if (!nodeUpdates) return null;
  const out: {
    attachedNodeIds?: string[];
    primaryNodeId?: string | null;
    hostExcluded?: boolean;
    nodePolicy?: AgentSnapshotPayload["nodePolicy"];
    repinNodeIds?: string[];
  } = {};
  let hasAny = false;
  if (nodeUpdates.nodePolicy !== undefined) {
    out.nodePolicy = nodeUpdates.nodePolicy;
    hasAny = true;
  }
  if (nodeUpdates.attachedNodeIds !== undefined) {
    out.attachedNodeIds = nodeUpdates.attachedNodeIds;
    hasAny = true;
  }
  if (nodeUpdates.primaryNodeId !== undefined) {
    out.primaryNodeId = nodeUpdates.primaryNodeId;
    hasAny = true;
  }
  if (nodeUpdates.hostExcluded !== undefined) {
    out.hostExcluded = nodeUpdates.hostExcluded;
    hasAny = true;
  }
  if (nodeUpdates.repinNodeIds && nodeUpdates.repinNodeIds.length > 0) {
    out.repinNodeIds = nodeUpdates.repinNodeIds;
    hasAny = true;
  }
  return hasAny ? out : null;
}

function filterChecklistForGet(
  tasks: import("@getpaseo/protocol/agent-types").AgentTaskItem[],
  filter: import("@getpaseo/protocol/task-checklist").ChecklistGetFilter | undefined,
): import("@getpaseo/protocol/agent-types").AgentTaskItem[] {
  if (!filter || filter === "all") return tasks;
  if (filter === "archived") return tasks.filter((task) => Boolean(task.archivedAt));
  if (filter === "completed") {
    return tasks.filter(
      (task) => !task.archivedAt && (task.completed || task.status === "completed"),
    );
  }
  return tasks.filter((task) => !task.archivedAt && !task.completed && task.status !== "completed");
}

export { resolveThreadExecutionNodeBinding };
