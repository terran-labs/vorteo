import {
  DevEnvironmentChangeSchema,
  type DevMigrationProgress,
} from "@getpaseo/protocol/dev-environment";
import {
  allowDevChangeRequest,
  createDevEnvironmentManagement,
} from "./dev-environment-management.js";
import { DevEnvironmentConflict } from "./dev-environment-lifecycle.js";
import { readDevEnvironmentRecord } from "./dev-environment-state.js";
import { ClaudeOAuthRecoveryRequestSchema } from "./accounts/claude-oauth-recovery.js";
import { forwardLeanOwnerAction, leanOwnerSocketPath } from "../factory/lean/owner-ingress.js";
import { InstallationManagement } from "./management.js";
import {
  BootstrapAdmissionSetupSchema,
  inspectBootstrapWritableMountRoots,
  readPrivateBootstrapConfiguration,
} from "./coordinator-bootstrap-host.js";
import { createNativeBootstrapServiceReader } from "./coordinator-bootstrap-service.js";
import { totalmem } from "node:os";
import { isDeepStrictEqual } from "node:util";
import {
  assertBootstrapPathsProtected,
  readBootstrapPreparedFile,
  readProtectedDocument,
} from "./coordinator-bootstrap-artifact.js";
import { monitorCommand, verifyExecutable } from "./preview-monitor-executor.js";
import {
  BrokerDeploymentRefused,
  BrokerDeploymentPersistenceUncertain,
} from "./preview-broker-deployment-workflow.js";
import { coordinatorDispatchStatuses } from "./coordinator-bootstrap-dispatch-status.js";
import { installationAgentPrincipal, matchesToken } from "./agent-principal.js";
import { localInstallationOrigin, localInstallationEnvironments } from "./local-access.js";
import {
  AgentActionRequestSchema,
  QueuedAgentActionDecisionSchema,
  type QueuedAgentAction,
  CoordinatorFollowAgentRequestSchema,
  CoordinatorFollowDecisionSchema,
  CoordinatorFollowRequestSchema,
  CoordinatorSettingsDecisionSchema,
  CoordinatorSettingsRequestSchema,
  SnapshotRestoreRequestSchema,
  SourceUpgradeDecisionSchema,
  SourceUpgradeRequestSchema,
  SourceUpgradeRollbackRequestSchema,
  UpgradeDecisionSchema,
  UpgradeRequestSchema,
  UpdatePolicyChangeSchema,
} from "@getpaseo/protocol/installation-upgrades";
import { createReleaseUpgradeRuntime } from "./release-upgrade-runtime.js";
import { createAgentActions } from "./agent-actions.js";
import { createQueuedAgentActions, type QueuedAgentActions } from "./queued-agent-actions.js";
import { installationChangeDefinitions } from "./queued-agent-action-definitions.js";
import { installationHealth, originCertificate } from "./origin-reachability.js";
import { COORDINATOR_SETTINGS, createCoordinatorSettings } from "./coordinator-settings.js";
import {
  createDelegationEvidence,
  delegableUnderGrant,
  type DelegationGrant,
} from "./delegated-admission.js";
import {
  coordinatorRestartBlocker,
  coordinatorRestartState,
  type CoordinatorRestart,
} from "./coordinator-restart-guard.js";
import {
  lookupWorkerLaunch,
  parseWorkerLaunchLookupQuery,
  WorkerLaunchLookupError,
} from "./maintenance/worker-launch-lookup.js";
import {
  legacyOperationReplies,
  operationFor,
  reviewedPlanCapabilities,
  type ReviewedRestartOperation,
} from "./restart-operations.js";
import { DaemonAutomation } from "./daemon-automation.js";
import { createRecoveryAccessStatusReader } from "./maintenance/recovery-access.js";
import { MaintenanceServiceCancellationSchema } from "@getpaseo/protocol/maintenance-service-status";
import { MaintenanceServiceProposalSchema } from "@getpaseo/protocol/maintenance-service";
import type { SessionHostStatus } from "@getpaseo/protocol/session-host-maintenance";
import { ensureSessionHostReleaseGuard } from "./release-selection-guard.js";
import { maintenanceServiceView } from "./maintenance/service-view.js";
import { FileEnrollmentJournal } from "./maintenance/authorization.js";
import {
  projectEnrollmentStatus,
  readMaintenanceServiceObservations,
} from "./maintenance/status.js";
import { createDaemonStandingRuntime } from "./maintenance/daemon-standing-runtime.js";
import {
  coordinatorAutomaticStatus,
  BootstrapRequestConflict,
  openBootstrapRequests,
  type BootstrapReconciliationLedger,
} from "./coordinator-bootstrap.js";
import { mountClaudeSetupRoutes } from "./accounts/claude-setup-routes.js";
import { mountClaudeOAuthRoutes } from "./accounts/claude-oauth-routes.js";
import type { ClaudeOAuthRuntime } from "./accounts/claude-oauth-runtime.js";
import type { ClaudeSetupRuntime } from "./accounts/claude-setup-runtime.js";
import { mountProviderSecretsRoutes } from "./accounts/provider-secrets-routes.js";
import type { ProviderSecretsRuntime } from "./accounts/provider-secrets-runtime.js";
import { mountCodexSignInRoutes } from "./accounts/codex-signin-routes.js";
import type { CodexSignInRuntime } from "./accounts/codex-signin-runtime.js";
import {
  SkillSourceSchema,
  InstallationSkillSchema,
  SkillPackageSchema,
} from "@getpaseo/protocol/skill-library";
import { InstallationSkillPackages } from "./settings/skill-packages.js";
import {
  PluginSourceResolutionInputSchema,
  ResolvedPluginSourceSchema,
} from "@getpaseo/protocol/plugin-installation";
import { OwnerSessions, OWNER_SESSION_MAX_AGE } from "./owner-sessions.js";
import { createLiveDev, LiveDevUnavailable } from "./live-dev/service.js";
import { OWNER_KNOWN_COOKIE } from "./live-dev/proxy.js";
import { liveDevIndicatorHtml } from "./live-dev/indicator.js";
import {
  createCustomDomain,
  CustomDomainConflict,
  CustomDomainUnavailable,
} from "./custom-domain.js";
import { launchHandoff } from "./coordinator-handoff.js";
import { liveBlocker } from "./live-dev/readiness.js";
import { LiveDevStateError } from "./live-dev/state.js";
import { createInstallationProfiles } from "./profiles/runtime.js";
import { createInstallationNameStore } from "./installation-name.js";
import {
  changeInstallationType,
  InstallationTypeStateError,
  readInstallationType,
  reportedInstallationType,
} from "./installation-type.js";
import { createLabSelfUpdateRuntime } from "./lab-self-update-runtime.js";
import { LabUpdateCancelSchema, LabUpdateRequestSchema } from "@getpaseo/protocol/lab-self-update";
import { ProfileSaveRefused, ProfileSharingConflict } from "./profiles/merge.js";
import {
  ProfileLibraryInvalid,
  ProfileListNotSaved,
  ProfileListUnavailable,
  ProfileSaveUnfinished,
} from "./profiles/library.js";
import { ProviderPreferencesValidationError } from "../agent/provider-preferences/validation.js";
import type { InstallationProfiles } from "./profiles/service.js";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, realpathSync } from "node:fs";
import { RESTART_PROGRESS_FILE, type RestartProgressStore } from "./restart-progress.js";
export { hostPhaseState } from "./source-updates.js";
import { writePrivateFileAtomicSync } from "../private-files.js";
import path from "node:path";
import express, {
  type ErrorRequestHandler,
  type NextFunction,
  type Request,
  type Response,
} from "express";
import type { Logger } from "pino";
import { z } from "zod";
import {
  DaemonAutomationChangeSchema,
  type InstallationMaintenanceStatus,
  SourceUpdateSchema,
  type RestartJob,
  type RestartImpact,
  type SourceContribution,
  RestartRequestSchema,
  RestartDecisionSchema,
  InstallationProfilesPatchSchema,
  InstallationProfileLibraryPatchSchema,
  ProfileDeleteRequestSchema,
  ProfileDeleteConfirmationSchema,
  ProfileDeleteUndoSchema,
  type InstallationProfilesSnapshot,
} from "@getpaseo/protocol/execution-installation";
import { extractHttpBearerToken, isBearerTokenValidAsync } from "../auth.js";
import { createWebUiMiddleware, INJECTED_BODY_HTML } from "../web-ui.js";
import {
  InstallationRestarts,
  RestartRequestError,
  supportsAutomaticMaintenance,
  type RestartExecutor,
} from "./restarts.js";
import {
  daemonTargets,
  requireEnvironmentDaemon,
  restartHoldDeadlineMs,
  type InstallationConfig,
} from "./config.js";
import {
  connectInstallationDaemon,
  submitInstallationCoordinator,
  reconcileInstallationCoordinator,
  inspectInstallationCoordinator,
} from "./daemon.js";
import { CoordinatorBootstrapPreparationSchema } from "@getpaseo/protocol/coordinator-bootstrap";
import { ProviderGatewayTestRequestSchema } from "@getpaseo/protocol/provider-gateway-test";
import {
  ContainerAdmissionRefused,
  delegateToContainer,
  DelegationRequestSchema,
} from "./delegation.js";
import {
  InstallationSettingsUpdateSchema,
  UNSET_ACCOUNT_ORDER_MOVES,
  UNSET_PAID_USAGE,
  UNSET_TIME_ZONE,
  type InstallationSettings,
  type InstallationSettingsSnapshot,
} from "@getpaseo/protocol/installation-settings";
import { AgentSkillSelectionSchema } from "@getpaseo/protocol/messages";
import {
  createInstallationSettings,
  installationHostInstructions,
  resolveInstallationPluginSource,
  type InstallationPluginSourceResolver,
} from "./settings/runtime.js";
import {
  InstallationSettingsConflict,
  InstallationSettingsInvalidUpdate,
  InstallationSettingsNotInitialized,
  type InstallationSettingsService,
} from "./settings/service.js";
import type { InstructionRequestEnvironment } from "@getpaseo/protocol/instruction-requests";
import { InstructionRequestError, InstructionRequests } from "./settings/instruction-requests.js";
import { HealthDismissalError, HealthDismissalStore } from "./health-dismissals.js";
import type { HealthDismissal, HealthDismissalQueue } from "@getpaseo/protocol/health-dismissals";
import type { LiveDevStatus } from "@getpaseo/protocol/live-dev";

import { inspectContainerSource } from "./container-updates.js";
import { RestartTargetSchema } from "@getpaseo/protocol/execution-installation";
import { restoreHostReleasesAtStart } from "./host-release-retention.js";
import { hostPhaseState, InstallationSourceUpdates } from "./source-updates.js";
import {
  InstallationOverviewReader,
  productionOverviewDependencies,
  type InstallationOverview,
  type OverviewDependencies,
} from "./overview.js";
import { ServicePrincipalStore } from "../authorization/service-principals.js";
import { FactoryGate, factoryRestartClass } from "./factory-gate.js";
import {
  FACTORY_HOME_ROUTE,
  FactoryHomeRequestSchema,
  createFactoryHomeAuthority,
  readDaemonFactoryList,
} from "./factory-home.js";
import {
  delegatedHandler,
  changeMaintenanceDelegation,
  maintenanceDelegationStatus,
  maintenanceDelegationActivation,
  readOwnerDelegation,
  type OwnerDelegation,
} from "./owner-delegation.js";

/**
 * Status answers are reused this long unless a session host job changes. Each answer greets the
 * host, which records the greeting, and Installation controls refresh every five seconds.
 */
const SESSION_HOST_STATUS_CACHE_MS = 30_000;

// COMPAT(providerRemovalOwner): added in v155, remove after legacy strict catalog clients are unsupported.
function ownerSettingsSnapshot(
  snapshot: InstallationSettingsSnapshot,
  client: {
    removalAware: boolean;
    projectPoliciesAware: boolean;
    primaryConnectionAware: boolean;
    timeZoneAware: boolean;
    automaticPrimaryAware: boolean;
    accountOrderMovesAware: boolean;
    paidUsageAware: boolean;
    gatewayAccountsAware: boolean;
    accountOrderFloorAware: boolean;
  },
) {
  const catalogs = [snapshot.settings, ...Object.values(snapshot.conflicts?.candidates ?? {})];
  for (const catalog of catalogs) {
    if (!catalog) continue;
    if (!client.removalAware)
      for (const provider of catalog.providerDefinitions ?? []) delete provider.removed;
    // COMPAT(projectPolicies): added 2026-10-22, remove after 2027-04-22. Older strict clients
    // reject the key; newer ones read its presence as the capability.
    if (client.projectPoliciesAware) catalog.projectPolicies ??= {};
    else delete catalog.projectPolicies;
    // COMPAT(primaryConnection): added 2026-11-05, remove after 2027-05-05. Older strict clients
    // reject the key. Newer ones read its presence, even as null, as the coordinator's support.
    if (client.primaryConnectionAware) catalog.primaryConnection ??= null;
    else delete catalog.primaryConnection;
    // COMPAT(timeZoneSetting): added 2026-11-13, remove after 2027-05-13. Same strict clients;
    // newer ones read the key's presence as the coordinator's support.
    if (client.timeZoneAware) catalog.timeZone ??= { ...UNSET_TIME_ZONE };
    else delete catalog.timeZone;
    // COMPAT(accountOrderMoves): added 2026-12-09, remove after 2027-06-09. Same strict clients;
    // newer ones read the key's presence as the coordinator's support.
    if (client.accountOrderMovesAware)
      catalog.accountOrderMoves ??= { ...UNSET_ACCOUNT_ORDER_MOVES };
    else delete catalog.accountOrderMoves;
    // COMPAT(paidUsage): added 2026-12-11, remove after 2027-06-11. Same strict clients; newer
    // ones read the key's presence as the coordinator's support.
    if (client.paidUsageAware) catalog.paidUsage ??= structuredClone(UNSET_PAID_USAGE);
    else delete catalog.paidUsage;
    withoutUnreadPolicyKeys(catalog, client);
    if (!client.gatewayAccountsAware) withoutGatewayAccounts(catalog);
  }
  return snapshot;
}

// COMPAT(primaryConnectionAutomatic): added 2026-11-25, remove after 2027-05-25. Older strict
// readers reject the Automatic policy key on provider definitions.
function withoutAutomaticPolicy(catalog: InstallationSettings) {
  for (const provider of catalog.providerDefinitions ?? []) delete provider.policy.automaticPrimary;
}

// COMPAT(accountOrderFloor): added 2026-12-24, remove after 2027-06-24. Older strict readers
// reject an account's floor on provider definitions.
function withoutAccountFloors(catalog: InstallationSettings) {
  for (const provider of catalog.providerDefinitions ?? []) delete provider.policy.moveOnAtPct;
}

/** Drops the policy keys this reader has not said it reads. */
function withoutUnreadPolicyKeys(
  catalog: InstallationSettings,
  client: { automaticPrimaryAware: boolean; accountOrderFloorAware: boolean },
) {
  if (!client.automaticPrimaryAware) withoutAutomaticPolicy(catalog);
  if (!client.accountOrderFloorAware) withoutAccountFloors(catalog);
}

function withoutGatewayAccounts(catalog: InstallationSettings) {
  if (catalog.providerDefinitions)
    catalog.providerDefinitions = catalog.providerDefinitions.filter(
      (provider) => provider.accountSetup?.provider !== "gateway",
    );
}

function withoutHostOnlyAccounts(catalog: InstallationSettings) {
  if (catalog.providerDefinitions)
    catalog.providerDefinitions = catalog.providerDefinitions.filter(
      (provider) =>
        provider.accountSetup?.provider !== "gateway" &&
        provider.accountSetup?.provider !== "generic",
    );
}

function ownerSettingsClient(req: Request) {
  return {
    removalAware: req.get("X-Vorteo-Provider-Removal") === "1",
    projectPoliciesAware: req.get("X-Vorteo-Project-Policies") === "1",
    primaryConnectionAware: req.get("X-Vorteo-Primary-Connection") === "1",
    timeZoneAware: req.get("X-Vorteo-Time-Zone") === "1",
    automaticPrimaryAware: req.get("X-Vorteo-Automatic-Primary") === "1",
    accountOrderMovesAware: req.get("X-Vorteo-Account-Order-Moves") === "1",
    paidUsageAware: req.get("X-Vorteo-Paid-Usage") === "1",
    gatewayAccountsAware: req.get("X-Vorteo-Gateway-Accounts") === "1",
    accountOrderFloorAware: req.get("X-Vorteo-Account-Order-Floor") === "1",
  };
}

function pendingUpdateDetail(job: RestartJob, pendingDetail: string) {
  return job.status === "pending" ? pendingDetail : job.detail;
}

/**
 * Only a ready batch needs a newer client to review it. While a batch is preparing or a
 * contribution conflicts, the coordinator's own detail says so; a reload would not help.
 */
function legacyBatchDetail(job: RestartJob) {
  return job.sourceBatch?.status === "ready"
    ? pendingUpdateDetail(job, "Source batch pending. Reload Vorteo to review contributions.")
    : job.detail;
}

// COMPAT(requireOwnerApproval): v311; legacy strict contribution decoders omit this field until 2027-04-11.
function contributionReply(contribution: SourceContribution, requireOwnerApproval: boolean) {
  if (requireOwnerApproval) return contribution;
  const { requireOwnerApproval: _required, ...legacy } = contribution;
  return legacy;
}

// COMPAT(requireOwnerApproval): v311; legacy strict receipts omit requirements until 2027-04-11.
function ownerApprovalReply(job: RestartJob, enabled: boolean | undefined): RestartJob {
  if (enabled) return job;
  const { requireOwnerApproval: _requirement, ...compatible } = job;
  if (job.sourceBatch) {
    compatible.sourceBatch = {
      ...job.sourceBatch,
      contributions: job.sourceBatch.contributions.map((item) => contributionReply(item, false)),
    };
  }
  return compatible;
}

// COMPAT(delegatedRequests): added in v0.11.0-beta.3.vorteo.695; only clients that ask receive delegatedTo.
function withDelegation(reply: RestartJob, job: RestartJob, delegation: OwnerDelegation | null) {
  const handler = delegation ? delegatedHandler(job, delegation, Date.now()) : null;
  if (handler?.state === "handling") return { ...reply, delegatedTo: handler.requester };
  if (handler?.state === "overdue") return { ...reply, delegationOverdue: handler.requester };
  return reply;
}

/** Coordinator-private restart hold starts: the copy main.ts read at startup, and the writer. */
export const RESTART_HOLDS_FILE = "restart-holds.json";
function restartHoldState(stateDir: string, initial: unknown) {
  return {
    read: (): unknown => initial ?? {},
    write: (value: unknown) =>
      writePrivateFileAtomicSync(
        path.join(stateDir, RESTART_HOLDS_FILE),
        `${JSON.stringify(value)}\n`,
      ),
  };
}

/** main.ts passes this when the restart progress file exists but cannot be read or parsed. */
export const RESTART_PROGRESS_UNREADABLE = Symbol("restart-progress-unreadable");

/** Coordinator-private restart step history: the copy main.ts read at startup, and the writer.
 * An unreadable copy is thrown, so the coordinator logs once and starts a fresh history. */
function restartProgressState(stateDir: string, initial: unknown): RestartProgressStore {
  return {
    read: (): unknown => {
      if (initial === RESTART_PROGRESS_UNREADABLE) throw new Error("Restart progress unreadable");
      return initial;
    },
    write: (value) =>
      writePrivateFileAtomicSync(
        path.join(stateDir, RESTART_PROGRESS_FILE),
        `${JSON.stringify(value)}\n`,
      ),
  };
}

// COMPAT(operationProgress): added 2026-11-28; only clients that send operationProgress=1 receive
// the step, timing and requester-notice fields, kept in coordinator-private restart-progress.json.
// Remove the gate once every owner client floor includes them.
function withOperationProgress(
  reply: RestartJob,
  job: RestartJob,
  restarts: InstallationRestarts,
  requested: boolean,
): RestartJob {
  if (!requested) return reply;
  const impact = reply.impact ? { impact: restarts.progressImpact(job, reply.impact) } : {};
  return { ...reply, ...restarts.progressReply(job), ...impact };
}

// COMPAT(restartHoldDeadline): added 2026-11-11; only clients that send restartHoldDeadline=1
// receive holdDeadlineExceeded, which lives in coordinator-private state, not the journal.
function withHoldDeadline(reply: RestartJob, exceeded: boolean, requested: boolean): RestartJob {
  return requested && exceeded ? { ...reply, holdDeadlineExceeded: true } : reply;
}

// COMPAT(holdStopsAt): added 2026-12-14; only clients that send holdStopsAt=1 receive the time
// an installation's hold stops running turns, kept in coordinator-private state.
function withHoldStop(reply: RestartJob, stopsAt: string | undefined, requested: boolean) {
  return requested && stopsAt ? { ...reply, holdStopsAt: stopsAt } : reply;
}

function requestedDelegation(stateDir: string, requested: boolean): OwnerDelegation | null {
  return requested ? readOwnerDelegation(stateDir) : null;
}

// COMPAT(idleRestart): added in v0.11.0-beta.3.vorteo.131; keep old open tabs' strict restart decoders working until they reload.
function restartReply(
  job: RestartJob,
  details: boolean,
  graceful = false,
  sourceUpdates = false,
  sourceBatches = false,
  containerSourceUpdates = false,
  supervisorMaintenance = false,
  hostAutomaticRestarts = false,
  factoryRuntimeAdoption?: boolean,
  requireOwnerApproval?: boolean,
  engineRestart?: boolean,
  hostLauncherUpdate?: boolean,
  engineRecovery?: boolean,
  bootEntrySwitch?: boolean,
) {
  // Captures are retained in the protected journal, not sent to legacy strict clients.
  // COMPAT(workerLaunchReply): added in v674; remove after 2027-04-17 once requester floor >= v674.
  const {
    supervisorEffect: _supervisorEffect,
    workerLaunch: _workerLaunch,
    workerLaunchRequest: _workerLaunchRequest,
    standingDecision: _standingDecision,
    standingHold: _standingHold,
    standingInterruption: _standingInterruption,
    cooperativeDrainPreparation: _cooperativeDrainPreparation,
    interruptionChecks: _interruptionChecks,
    standingManualApprovals: _standingManualApprovals,
    updatePreparation: _preparation,
    devRepairs: _devRepairs,
    automaticAuthority: _authority,
    supervisorRecoveredBy: _supervisorRecovery,
    automaticDispatchAfter: _dispatchAfter,
    // COMPAT(restartContinuation): coordinator-internal; strict v689 clients reject it.
    continuationCaptureId: _captureId,
    ...publicJob
  } = job;
  job = ownerApprovalReply(publicJob, requireOwnerApproval);
  // COMPAT projections for reviewed plans; each entry in restart-operations.ts says when.
  job = legacyOperationReplies(job, {
    factoryRuntimeAdoption,
    engineRestart,
    hostLauncherUpdate,
    engineRecovery,
    bootEntrySwitch,
  });
  if (!hostAutomaticRestarts) {
    const { automaticApproval: _approval, ...compatible } = job;
    job = compatible;
  }
  // COMPAT(supervisorMaintenance): keep strict old clients readable, but never accept their approval.
  if (job.supervisorPlanSha256 && !supervisorMaintenance) {
    const { supervisorPlanSha256: _plan, ...compatible } = job;
    return restartReply(
      {
        ...compatible,
        reason: "Dev supervisor maintenance. Reload Vorteo to review the exact operation.",
        detail: "Reload to review supervisor maintenance. Cancellation remains available.",
      },
      details,
      graceful,
    );
  }
  // COMPAT(containerSourceUpdates): v189; old owner tabs must reload before reviewing Dev builds.
  if (
    job.target === "container-daemon" &&
    (job.update || job.sourceBatch) &&
    !containerSourceUpdates
  ) {
    const { update: _update, sourceBatch: _batch, ...compatible } = job;
    return restartReply(
      {
        ...compatible,
        detail: pendingUpdateDetail(
          job,
          "Dev source update pending. Reload Vorteo to review and approve its installation.",
        ),
      },
      details,
      graceful,
    );
  }
  if (job.sourceBatch && !sourceBatches) {
    const { sourceBatch: _batch, ...compatible } = job;
    return restartReply(
      {
        ...compatible,
        detail: legacyBatchDetail(job),
      },
      details,
      graceful,
      sourceUpdates,
    );
  }
  // COMPAT(sourceUpdates): added in v177; retain until older restart-only clients are retired.
  if (job.update && !sourceUpdates) {
    const { update: _update, ...restart } = job;
    return restartReply(
      {
        ...restart,
        detail: pendingUpdateDetail(
          job,
          "Source update pending. Reload Vorteo to review installation details.",
        ),
      },
      details,
      graceful,
    );
  }
  // COMPAT(gracefulRestart): v162 owner clients opt in; older strict decoders omit these fields.
  const {
    finishCurrentTurns: _finishCurrentTurns,
    holdReleased: _holdReleased,
    ...compatible
  } = job;
  if (details) return graceful ? job : compatible;
  const {
    whenIdle: _whenIdle,
    approvedAt: _approvedAt,
    impact: _impact,
    requester: _requester,
    ...legacy
  } = compatible;
  return { ...legacy, expiresAt: "9999-12-31T23:59:59.999Z" };
}

export interface InstallationStartupFence {
  generation: string;
  released(): boolean;
}

/** Match the authenticated daemon to the selected worker and retained release marker. */
export async function observeHostWorker(input: {
  status(): Promise<{ serverId: string; pid: number; nodePath: string; version?: string | null }>;
  inspect(
    pid: number,
  ): Promise<{ uid: number; pid: number; executable: string; argumentsSha256: string }>;
  uid: number;
  serverId: string;
  link: string;
  release: string;
  commit: string;
  sourceUpdate: boolean;
}) {
  const status = await input.status();
  const worker = await input.inspect(status.pid);
  const entry = path.join(input.release, "packages/server/dist/server/server/daemon-worker.js");
  // The production supervisor may size the worker heap at one quarter of
  // available memory, capped at 12 GiB. Both commands name the exact entry.
  const memory = Math.min(totalmem(), process.constrainedMemory?.() || Infinity);
  const heapMb = Math.min(12288, Math.floor(memory / (4 * 1024 * 1024)));
  const commands = [
    [status.nodePath, entry],
    [status.nodePath, `--max-old-space-size=${heapMb}`, entry],
  ];
  const matchingArguments = commands.some(
    (args) =>
      createHash("sha256").update(JSON.stringify(args)).digest("hex") === worker.argumentsSha256,
  );
  const marker = path.join(
    input.release,
    input.sourceUpdate ? ".installation-source.json" : ".installer-release.json",
  );
  const receipt = JSON.parse((await readProtectedDocument(marker)).toString("utf8"));
  const sourceCommit = input.sourceUpdate ? receipt.sourceCommit : receipt.revision;
  const current = await input.status();
  if (
    status.serverId !== input.serverId ||
    !status.version ||
    current.serverId !== status.serverId ||
    current.pid !== status.pid ||
    current.version !== status.version ||
    current.nodePath !== status.nodePath ||
    !isDeepStrictEqual(worker, await input.inspect(status.pid)) ||
    worker.uid !== input.uid ||
    worker.pid !== status.pid ||
    worker.executable !== status.nodePath ||
    !matchingArguments ||
    sourceCommit !== input.commit ||
    realpathSync(input.link) !== input.release
  )
    throw new RestartRequestError("The running Host worker differs from the approved release.");
  return { release: input.release, sourceCommit: input.commit, version: status.version };
}

async function loadedDaemonVersion(
  config: InstallationConfig,
  kind: "host" | "container",
): Promise<string | null> {
  const client = await connectInstallationDaemon(config, kind);
  try {
    return (await client.getDaemonStatus({ timeout: 15_000 })).version ?? null;
  } finally {
    await client.close();
  }
}

/** What differs between Host-only and Host-and-Dev installations, decided once. */
function installationShape(config: InstallationConfig) {
  const dev = config.container;
  return {
    factoryGate: dev?.factoryGate,
    restartPolicy: dev ? {} : { daemonTargets: daemonTargets(config) },
    // Dev in gate mode reaches agent routes through the gate's named route.
    gateAuthority: dev ? config.access?.gateRoute?.authority : undefined,
    agentRequesters: dev ? (["host-agent", "container-agent"] as const) : (["host-agent"] as const),
  };
}

function optionalReleaseRuntime(
  files: InstallationFiles | undefined,
  input: Omit<Parameters<typeof createReleaseUpgradeRuntime>[0], "configFile">,
) {
  return files ? createReleaseUpgradeRuntime({ ...input, configFile: files.configFile }) : null;
}

/** The private configuration file and the hash of the bytes the coordinator started with. */
interface InstallationFiles {
  configFile: string;
  startupSha256?: string;
}

export function createSourceInstallAdapter(
  config: InstallationConfig,
  forTarget: (target: RestartJob["target"]) => InstallationSourceUpdates,
  executor: RestartExecutor,
  assertUpdateReadiness: (target: RestartJob["target"]) => void,
  verifySelection: (job: RestartJob) => Promise<void>,
): NonNullable<RestartExecutor["installUpdate"]> {
  return (job, options) =>
    forTarget(job.target).install(
      job,
      async (target, restartOptions) => {
        assertUpdateReadiness(target);
        if (job.standingInterruption) {
          if (!executor.restartHeld)
            throw new RestartRequestError("Acknowledged restart executor is unavailable");
          return executor.restartHeld(job);
        }
        // An owner approve, or an owner-delegated automatic update, replaces the service.
        // Held and idle restarts already keep terminals; only this one is asked to.
        if (!job.whenIdle || options.serviceRestart)
          return executor.restart(target, restartOptions);
        if (!executor.restartWhenIdle)
          throw new RestartRequestError("Safe update admission is unavailable");
        const detail = await executor.restartWhenIdle(target);
        if (detail === null)
          throw new RestartRequestError(
            "Target admitted new work before replacement. No restart dispatched.",
          );
        return detail;
      },
      () => verifySelection(job),
      // Readiness is already proven; an unreadable version only means unknown.
      job.target === "host"
        ? () => loadedDaemonVersion(config, "host").catch(() => null)
        : undefined,
      options.onPhase,
    );
}

export function createHostReleaseObserver(
  config: InstallationConfig,
  files: InstallationFiles | undefined,
  hostUpdates: () => InstallationSourceUpdates,
  native: {
    mountRoots: typeof inspectBootstrapWritableMountRoots;
    reader(input: Parameters<typeof createNativeBootstrapServiceReader>[0]): Promise<{
      inspectRunningProcess: Parameters<typeof observeHostWorker>[0]["inspect"];
    }>;
  } = {
    mountRoots: inspectBootstrapWritableMountRoots,
    reader: createNativeBootstrapServiceReader,
  },
) {
  return async function verifyRunningHost(commit: string, job?: RestartJob) {
    const uid = process.getuid?.();
    const host = config.public.environments.find((item) => item.kind === "host");
    const link = config.sourceUpdates?.currentReleaseLink ?? config.deployment?.hostReleaseLink;
    if (!files || !host || !link || uid === undefined)
      throw new RestartRequestError("Native Host identity verification is unavailable.");
    const anchor = path.join(path.dirname(files.configFile), "coordinator-bootstrap-runner.json");
    const runner = z
      .object({
        daemonId: z.literal(host.serverId),
        admissionSetupFile: z.string().startsWith("/"),
      })
      .parse(readPrivateBootstrapConfiguration(anchor, uid));
    const setup = BootstrapAdmissionSetupSchema.parse(
      readPrivateBootstrapConfiguration(runner.admissionSetupFile, uid),
    );
    if (setup.configurationFile !== files.configFile)
      throw new RestartRequestError("Host inspection belongs to another installation.");
    const roots = await native.mountRoots(setup);
    await assertBootstrapPathsProtected(
      [anchor, runner.admissionSetupFile, files.configFile],
      roots,
    );
    const reader = await native.reader({
      ...setup,
      writableMountRoots: roots,
    });
    const release = realpathSync(link);
    const workerEntry = path.join(release, "packages/server/dist/server/server/daemon-worker.js");
    const marker = path.join(
      release,
      job ? ".installation-source.json" : ".installer-release.json",
    );
    await assertBootstrapPathsProtected([release, workerEntry, marker], roots);
    const observe = async () => {
      const client = await connectInstallationDaemon(config, "host");
      try {
        return await observeHostWorker({
          status: () => client.getDaemonStatus({ timeout: 15_000 }),
          inspect: (pid) => reader.inspectRunningProcess(pid),
          uid,
          serverId: host.serverId,
          link,
          release,
          commit,
          sourceUpdate: Boolean(job),
        });
      } finally {
        await client.close();
      }
    };
    const state = job
      ? await hostUpdates().verifyLateHostUpdate(job, roots, observe)
      : await observe().then(() => "installed" as const);
    if (!isDeepStrictEqual(roots, await native.mountRoots(setup)) || realpathSync(link) !== release)
      throw new RestartRequestError(
        "Host selection or writable mounts changed during observation.",
      );
    return state;
  };
}

/** Registered coordinator.json changes restart the coordinator; one restart runs at a time. */
function serverCoordinatorSettings(
  config: InstallationConfig,
  files: InstallationFiles | undefined,
  releaseRuntime: ReturnType<typeof optionalReleaseRuntime>,
  input: {
    restartBlocker: () => string | null;
    delegationGrant: () => DelegationGrant | null;
    logger: Logger;
  },
) {
  return createCoordinatorSettings({
    delegationGrant: input.delegationGrant,
    config,
    configFile: files?.configFile,
    startupSha256: files?.startupSha256,
    conflict: input.restartBlocker,
    followJob: (id) => releaseRuntime?.coordinatorFollow.job(id) ?? null,
    warn: (message) => input.logger.warn(message),
  });
}

/**
 * A settings or profile save that saving again cannot fix answers 400 with the reason; 409
 * stays for a stale revision only.
 */
function refusedSaveBody(
  error: unknown,
): { status: 400 | 503; body: Record<string, string> } | null {
  if (error instanceof ProfileLibraryInvalid)
    return { status: 400, body: { error: error.message, profileId: error.profileId } };
  if (error instanceof ProfileSaveRefused || error instanceof ProfileListUnavailable)
    return { status: 400, body: { error: error.message, code: error.code } };
  // The reason lets clients tell a stale primary connection choice from other refusals.
  if (error instanceof InstallationSettingsInvalidUpdate)
    return { status: 400, body: { error: error.message, reason: error.reason } };
  // Saving again can succeed once the coordinator can write its state folder.
  if (error instanceof ProfileListNotSaved || error instanceof ProfileSaveUnfinished)
    return { status: 503, body: { error: error.message, code: error.code } };
  return null;
}

function mountAccountSignInRoutes(
  app: express.Express,
  runtimes: {
    claudeSetup?: ClaudeSetupRuntime;
    claudeOAuth?: ClaudeOAuthRuntime;
    codexSignIn?: CodexSignInRuntime;
  },
): void {
  if (runtimes.claudeSetup) mountClaudeSetupRoutes(app, runtimes.claudeSetup);
  if (runtimes.claudeOAuth) mountClaudeOAuthRoutes(app, runtimes.claudeOAuth);
  if (runtimes.codexSignIn) mountCodexSignInRoutes(app, runtimes.codexSignIn);
}

export function createInstallationServer(
  config: InstallationConfig,
  executor: RestartExecutor & {
    inspectPreviewMounts?: typeof inspectBootstrapWritableMountRoots;
  },
  logger: Logger,
  profiles: InstallationProfiles = createInstallationProfiles(config),
  settings: InstallationSettingsService = createInstallationSettings(config),
  resolvePluginSource: InstallationPluginSourceResolver = (input) =>
    resolveInstallationPluginSource(config, input),
  claudeSetup?: ClaudeSetupRuntime,
  startupFence?: InstallationStartupFence,
  coordinatorRequests?: BootstrapReconciliationLedger,
  claudeOAuth?: ClaudeOAuthRuntime,
  providerSecrets?: ProviderSecretsRuntime,
  // The private configuration file, captured by safety snapshots. Omitted in tests.
  files?: InstallationFiles,
  codexSignIn?: CodexSignInRuntime,
  overviewDependencies?: OverviewDependencies,
  /** The private restart hold record, read by main.ts at startup. Omitted in tests. */
  restartHolds?: unknown,
  /** The private restart progress history, read by main.ts at startup. Omitted in tests. */
  restartProgress?: unknown,
) {
  mkdirSync(config.stateDir, { recursive: true, mode: 0o700 });
  const instructionRequests = new InstructionRequests(
    path.join(config.stateDir, "shared-settings"),
    settings,
    () => new Date(),
    (message) => logger.warn(message),
  );
  const updates = {
    host: config.sourceUpdates ? new InstallationSourceUpdates(config) : null,
    "container-daemon": config.containerSourceUpdates
      ? new InstallationSourceUpdates(config, "container-daemon", (target) =>
          standingRuntime.assertRegistrationReadiness(target),
        )
      : null,
  };
  restoreHostReleasesAtStart(config.sourceUpdates, logger);
  const forTarget = (target: RestartJob["target"]) => {
    const updater = updates[target];
    if (!updater)
      throw new RestartRequestError("Source updates require installation setup for this target");
    return updater;
  };
  const standingRuntime = createDaemonStandingRuntime(config, updates);
  const verifyRunningHost = createHostReleaseObserver(config, files, () => forTarget("host"));
  function assertUpdateReadiness(target: RestartJob["target"]): void {
    standingRuntime.assertRegistrationReadiness(target);
    if (target === "container-daemon" && config.container?.persistentRegistration)
      throw new RestartRequestError(
        "Dev source updates require independently verified transition-phase readiness",
      );
  }
  // Factory's read-only checks around every Dev worker replacement, once configured.
  const shape = installationShape(config);
  const factoryGate = shape.factoryGate ? new FactoryGate(shape.factoryGate) : null;
  const restartExecutor: RestartExecutor = {
    ...executor,
    ...(factoryGate
      ? {
          async guardDevRestart(job, dispatch) {
            await factoryGate.before(job.id);
            let detail: string | null;
            try {
              detail = await dispatch();
            } catch (error) {
              await factoryGate.discard(job.id);
              throw error;
            }
            // Not idle yet: keep the baseline for the next attempt.
            if (detail === null) return null;
            return `${detail} ${await factoryGate.after(job.id, factoryRestartClass(job))}`;
          },
        }
      : {}),
    supportsUpdate: (target) => updates[target] !== null,
    sourceBase: (target) => forTarget(target).source().baseCommit,
    sourceWeb: (target) => forTarget(target).source().webCommit,
    prepareUpdate: (items, target) => {
      assertUpdateReadiness(target);
      return forTarget(target).prepare(items);
    },
    captureDevRepair: (items) => {
      assertUpdateReadiness("container-daemon");
      return forTarget("container-daemon").captureDevRepair(items);
    },
    prepareDevRepair: (capture, items) => {
      assertUpdateReadiness("container-daemon");
      return forTarget("container-daemon").prepareDevRepair(capture, items);
    },
    prepareInstallation: (job) => {
      assertUpdateReadiness(job.target);
      return forTarget(job.target).prepareInstallation(job);
    },
    verifyPreparedInstallation: async (job, options) => {
      await forTarget(job.target).verifyPreparedInstallation(job, options);
      await standingRuntime.refresh([job], true);
    },
    initialActivationInstance: (job) => standingRuntime.initialActivationInstance(job),
    prepareInterruption: (job) => standingRuntime.prepareInterruption(job),
    prepareCooperativePreparation: (job) => standingRuntime.prepareCooperativePreparation(job),
    dispatchCooperativePreparation: (job) => standingRuntime.dispatchCooperativePreparation(job),
    observeCooperativePreparation: (job) =>
      standingRuntime.observeCooperativePreparation(job, executor),
    observeInterruption: (job) => standingRuntime.observeInterruption(job),
    verifyDispatch: (job) => standingRuntime.verifySelection(job, executor),
    verifyLateHostUpdate: (job) => verifyRunningHost(job.update!.sourceCommit, job),
    installUpdate: createSourceInstallAdapter(
      config,
      forTarget,
      executor,
      assertUpdateReadiness,
      (job) => standingRuntime.verifySelection(job, executor),
    ),
  };
  const daemonAutomation = new DaemonAutomation(
    config.stateDir,
    Boolean(config.restartApprovalPolicy),
    config.restartApprovalPolicy?.hostRequestsAfter,
    daemonTargets(config),
  );
  // Host release selection runs only through this queue, so it never starts unguarded.
  ensureSessionHostReleaseGuard(config);
  // Binds automatic and delegated approvals to the installation credentials and, when the full
  // maintenance grant is active, to its epoch and the owner credential.
  const approvalAuthority = () =>
    createHash("sha256")
      .update(
        JSON.stringify({
          installation: config.public.installationId,
          host: config.hostAgentTokenHash,
          container: config.containerAgentTokenHash,
          policy: "host-only-service-permissions-v2",
          ...(maintenanceDelegationActivation(config.stateDir)
            ? {
                maintenanceApprovedAfter: maintenanceDelegationActivation(config.stateDir),
                owner: config.ownerPasswordHash,
              }
            : {}),
          // Absent when off, so existing grants keep their authority.
          ...(readOwnerDelegation(config.stateDir).hostUpdateServiceRestart
            ? { hostUpdateServiceRestart: true }
            : {}),
        }),
      )
      .digest("hex");
  /** The full maintenance grant, read fresh. Enrolled installations never use it. */
  const delegationGrant = (): DelegationGrant | null => {
    try {
      if (!daemonAutomation.legacyPolicyAvailable()) return null;
    } catch {
      return null;
    }
    const policyActivatedAt = maintenanceDelegationActivation(config.stateDir);
    return policyActivatedAt ? { policyActivatedAt, authoritySha256: approvalAuthority() } : null;
  };
  const agentActions = createAgentActions({ stateDir: config.stateDir, grant: delegationGrant });
  // Created once its owner operations exist, below; the drain and management read it after.
  let queuedActions: QueuedAgentActions | undefined;
  const restarts = new InstallationRestarts(
    standingRuntime.journal,
    restartExecutor,
    Date.now,
    {
      ...config.restartApprovalPolicy,
      standingDecision: standingRuntime.standingDecision,
      serviceAuthority: standingRuntime.serviceAuthority,
      daemonRequestsAfter: (target) => daemonAutomation.activation(target),
      maintenanceRequestsAfter: () =>
        daemonAutomation.legacyPolicyAvailable()
          ? maintenanceDelegationActivation(config.stateDir)
          : null,
      supervisorRequestsAfter: () => daemonAutomation.activation("supervisor") ?? null,
      cancellationDelayMs: 30_000,
      hostUpdateServiceRestart: () => readOwnerDelegation(config.stateDir).hostUpdateServiceRestart,
      // Beside the strict broker records, which older coordinators read; see DelegationEvidence.
      brokerDelegationEvidence: {
        deployment: createDelegationEvidence(
          path.join(config.stateDir, "preview-broker-deployment", "delegation-evidence.json"),
        ),
        rebind: createDelegationEvidence(
          path.join(config.stateDir, "preview-broker-rebind", "delegation-evidence.json"),
        ),
      },
      ...shape.restartPolicy,
      authority: approvalAuthority,
    },
    {
      fenced: startupFence !== undefined,
      hostPhaseState: hostPhaseState(config.stateDir),
      progress: (message, fields) => logger.info(fields, message),
      finishTurnsDeadlineMs: restartHoldDeadlineMs(config),
      afterHoldDeadline: config.restartHoldAfterDeadline,
      holdState: restartHoldState(config.stateDir, restartHolds),
      progressState: restartProgressState(config.stateDir, restartProgress),
    },
  );
  const releaseRuntime = optionalReleaseRuntime(files, {
    config,
    restarts,
    hostUpdates: updates.host,
    verifyRunningHost: async (commit) => {
      await verifyRunningHost(commit);
    },
    logger,
    // The jobs these checks read are created below; they exist before any upgrade runs.
    conflict: () => restartBlocker("upgrade"),
    coordinatorFollowConflict: () => restartBlocker("follow"),
    delegationGrant,
  });
  const requireReleaseRuntime = () => {
    if (!releaseRuntime) throw new RestartRequestError("Upgrades and snapshots are unavailable");
    return releaseRuntime;
  };
  const coordinatorSettings = serverCoordinatorSettings(config, files, releaseRuntime, {
    restartBlocker: () => restartBlocker("settings"),
    delegationGrant,
    logger,
  });
  // One check for every coordinator restart, at request, approval and dispatch.
  let devEnvironment: ReturnType<typeof createDevEnvironmentManagement> | undefined;
  const restartState = coordinatorRestartState({
    devEnvironmentChanging: () => Boolean(devEnvironment?.busy()),
    upgradeActive: () =>
      Boolean(releaseRuntime?.upgrades?.active() ?? releaseRuntime?.sourceUpgrades?.active()),
    followDispatching: () => Boolean(releaseRuntime?.coordinatorFollow.dispatching()),
    settingsDispatching: () => coordinatorSettings.dispatching() !== null,
    customDomainRunning: () => customDomain.running(),
    hostJobBusy: () =>
      restarts
        .list()
        .some((job) => job.target === "host" && ["approved", "running"].includes(job.status)),
    coordinatorRequestOpen: () =>
      coordinatorRequests !== undefined &&
      openBootstrapRequests(coordinatorRequests.list()).length > 0,
    labUpdateActive: () => labRuntime.updates.blocksCoordinatorRestart(),
  });
  const restartBlocker = (self: CoordinatorRestart) =>
    coordinatorRestartBlocker(restartState, self);
  // Lab self-updates and release upgrades both replace the Host and coordinator releases.
  const labRuntime = createLabSelfUpdateRuntime({
    config,
    restarts,
    logger,
    conflict: () => {
      if (releaseRuntime?.upgrades?.active())
        return "Wait for the release upgrade to finish before a lab self-update.";
      if (releaseRuntime?.sourceUpgrades?.active())
        return "Wait for the source upgrade to finish before a lab self-update.";
      if (releaseRuntime?.coordinatorFollow.dispatching())
        return "Wait for the coordinator update to finish before a lab self-update.";
      if (coordinatorSettings.dispatching())
        return "Wait for the coordinator settings change to finish before a lab self-update.";
      if (customDomain.running())
        return "Wait for the custom domain change to finish before a lab self-update.";
      return null;
    },
  });
  const labJournalReady = labRuntime.updates.active().catch((error) => {
    logger.warn({ err: error }, "Lab update journal is unavailable");
  });
  /**
   * Why a source upgrade cannot be requested or approved now, beyond the job checks: only a
   * Stable installation takes one, and never beside a lab self-update.
   */
  const sourceUpgradeBlocker = async (): Promise<string | null> => {
    if (!releaseRuntime?.sourceUpgrades)
      return releaseRuntime?.sourceUpgradeStatus().detail ?? "Source upgrades are unavailable";
    try {
      if ((await readInstallationType(config.stateDir)).type !== "stable")
        return "Source upgrades are for Stable installations. A Lab installation updates through lab self-updates.";
    } catch (error) {
      if (error instanceof InstallationTypeStateError)
        return "The installation type is unreadable, so source upgrades are refused.";
      throw error;
    }
    if (await labRuntime.updates.active())
      return "Wait for the lab self-update to finish before a source upgrade.";
    return null;
  };
  const startupReleased = () => {
    if (startupFence && !startupFence.released()) return false;
    restarts.activate();
    return true;
  };
  let coordinatorReconciliation: Promise<void> | null = null;
  let drainInProgress = false;
  let serviceDiscovery: Promise<void> | null = null;
  let nextServiceDiscovery = 0;
  function discoverMaintenanceServices(): void {
    const discover = executor.discoverMaintenanceServices;
    if (
      !discover ||
      restartExecutor.maintenanceServices ||
      serviceDiscovery ||
      Date.now() < nextServiceDiscovery
    )
      return;
    let expired = false;
    const expiresAt = Date.now() + 25_000;
    const deadline = setTimeout(() => {
      expired = true;
    }, 25_000);
    deadline.unref();
    // Construction is observation only. Keep the original attempt in flight
    // after expiry so a hung native read cannot multiply concurrent attempts.
    serviceDiscovery = Promise.resolve()
      .then(() => discover())
      .then(
        (native) => {
          if (!expired && Date.now() < expiresAt) restartExecutor.maintenanceServices = native;
          return undefined;
        },
        () => undefined,
      )
      .finally(() => {
        clearTimeout(deadline);
        nextServiceDiscovery = Date.now() + 5000;
        serviceDiscovery = null;
      });
  }
  // A Host install that selects a new release leaves coordinator updates
  // prepared for the old one unverifiable. Cancel them rather than leave them
  // waiting for the owner; a renewal prepared on the new release is kept.
  function cancelStaleCoordinatorUpdates() {
    const hostSourceUpdates = config.sourceUpdates;
    if (!coordinatorRequests || !hostSourceUpdates) return;
    try {
      const canceled = coordinatorRequests.cancelForReplacedHostRelease(
        realpathSync(hostSourceUpdates.currentReleaseLink),
        realpathSync(hostSourceUpdates.releaseRoot),
      );
      if (canceled.length)
        logger.info(
          { canceled },
          "Canceled coordinator updates prepared for a replaced Host release",
        );
    } catch {
      logger.warn("Stale coordinator update check is pending");
    }
  }
  const drainRestarts = async () => {
    if (drainInProgress || devEnvironment?.fenced()) return;
    drainInProgress = true;
    try {
      if (startupReleased()) {
        // Keep the actual callback owned until settlement. Another timer or
        // caller must not bypass a slow activation into discovery or dispatch.
        if (restartExecutor.reconcileInitialHostActivation) {
          if (serviceDiscovery) return;
          const progress = await restartExecutor.reconcileInitialHostActivation().catch(() => {
            logger.warn("Initial Host activation remains unconfirmed");
            return "unresolved";
          });
          if (progress !== "idle" && progress !== "verified") return;
        }
        coordinatorRequests?.revokeAutomatic();
        cancelStaleCoordinatorUpdates();
        discoverMaintenanceServices();
        await standingRuntime.refresh(restarts.list());
        await labJournalReady;
        await restarts.drain();
        // An installation from before the installer moves to its layout after a Host update.
        releaseRuntime?.adoptAfterSourceUpdate();
        // Upgrades wait on long builds and on Host update jobs this drain advances,
        // so they run beside it under their own guard.
        void releaseRuntime?.upgrades
          ?.drain()
          .catch((error) => logger.error({ err: error }, "Installation upgrade failed"));
        void releaseRuntime?.sourceUpgrades
          ?.drain()
          .catch((error) => logger.error({ err: error }, "Installation source upgrade failed"));
        // Moving the coordinator onto the Host release restarts this process; the next one
        // resumes the job from its journal here.
        releaseRuntime?.coordinatorFollow.drain();
        // A settings change also restarts this process and resumes here; a linked approval
        // advances once the coordinator update above succeeds. Broker settings hash their
        // files again before dispatch, so it runs beside the drain under its own guard.
        void coordinatorSettings
          .drain()
          .catch((error) => logger.error({ err: error }, "Coordinator settings change failed"));
        // Installation changes, including a custom domain change resumed after its restart.
        void queuedActions
          ?.drain()
          .catch((error) => logger.error({ err: error }, "Installation change failed"));
        // Lab builds run for minutes; like upgrades they advance beside the drain.
        void labRuntime.updates
          .drain()
          .catch((error) => logger.error({ err: error }, "Lab self-update failed"));
        if (coordinatorRequests && !coordinatorReconciliation) {
          coordinatorReconciliation = reconcileInstallationCoordinator(config, coordinatorRequests)
            .catch(() => logger.warn("Automatic coordinator reconciliation remains unconfirmed"))
            .finally(() => {
              coordinatorReconciliation = null;
            });
        }
      }
    } catch {
      logger.error("Installation restart journal or startup fence failed");
    } finally {
      drainInProgress = false;
    }
  };
  const sessions = new OwnerSessions(path.join(config.stateDir, "owner-sessions.json"));
  const secureCookies = new URL(config.public.origin).protocol === "https:";
  const publicCookieName = secureCookies ? "__Host-vorteo-owner" : "vorteo-owner";
  const localOrigin = (req: Request) => localInstallationOrigin(config, req);
  const sessionOrigin = (req: Request) => localOrigin(req) ?? undefined;
  const cookieName = (req: Request) =>
    localOrigin(req) ? `vorteo-owner-local-${config.listenPort}` : publicCookieName;
  const cookieOptions = (req: Request) => ({
    httpOnly: true,
    secure: localOrigin(req) ? false : secureCookies,
    sameSite: "strict" as const,
    path: "/",
  });
  const sessionToken = (req: Request): string | undefined =>
    req.headers.cookie
      ?.split(";")
      .map((part) => part.trim())
      .find((part) => part.startsWith(`${cookieName(req)}=`))
      ?.slice(cookieName(req).length + 1);
  const hasKnownOwnerHint = (req: Request): boolean =>
    req.headers.cookie?.split(";").some((part) => part.trim() === `${OWNER_KNOWN_COOKIE}=1`) ===
    true;
  const setKnownOwnerHintCookie = (req: Request, res: Response): void => {
    if (localOrigin(req) || hasKnownOwnerHint(req)) return;
    res.cookie(OWNER_KNOWN_COOKIE, "1", {
      ...cookieOptions(req),
      maxAge: OWNER_SESSION_MAX_AGE * 1000,
    });
  };
  const renewOwnerCookie = (req: Request, res: Response): string | null => {
    const token = sessionToken(req);
    const renewed = sessions.renew(token, sessionOrigin(req));
    if (!renewed) return null;
    if (renewed.renewed && token) {
      res.cookie(cookieName(req), token, {
        ...cookieOptions(req),
        maxAge: OWNER_SESSION_MAX_AGE * 1000,
      });
    }
    setKnownOwnerHintCookie(req, res);
    return renewed.expiresAt;
  };
  const configuredPasswordFile =
    config.ownerPasswordFile ?? path.resolve(config.stateDir, "../..", "owner-password");
  const configFile = files?.configFile;
  const customDomain = createCustomDomain({
    config,
    configFile,
    logger,
    ports: {
      connect: (kind) => connectInstallationDaemon(config, kind),
      launch: launchHandoff,
      now: () => new Date(),
    },
    restartBlocker: () => restartBlocker("custom-domain"),
  });
  const liveDev = createLiveDev({
    config,
    logger,
    ownerSession: (cookie) => {
      const token = cookie
        ?.split(";")
        .map((part) => part.trim())
        .find((part) => part.startsWith(`${publicCookieName}=`))
        ?.slice(publicCookieName.length + 1);
      return Boolean(sessions.expiresAt(token));
    },
    onOwnerPage: (req, res) => {
      renewOwnerCookie(req, res);
    },
    secureCookies,
  });
  devEnvironment = createDevEnvironmentManagement({
    config,
    configFile,
    conflict: () => restartBlocker("dev-environment"),
    assertIdle() {
      if (
        drainInProgress ||
        serviceDiscovery ||
        [
          ...restarts.list(),
          ...restarts.listBrokers(),
          ...restarts.listBrokerDeployments(),
          ...restarts.listMonitors(),
          ...restarts.listHelpers(),
          ...restarts.listSessionHosts(),
          ...restarts.listServices(),
        ].some((job) => job.status === "running" || job.status === "approved")
      ) {
        throw new RestartRequestError(
          "Installation maintenance is in progress. Retry when it finishes.",
        );
      }
    },
  });
  const app = express();
  app.disable("x-powered-by");
  app.set("trust proxy", "loopback");
  const canonicalHost = new URL(config.public.origin).host;
  const recoveryHost = config.recoveryOrigin ? new URL(config.recoveryOrigin).host : null;
  const isRecoveryRequest = (req: Request) =>
    recoveryHost !== null && req.headers.host === recoveryHost;
  const ownerOriginMatches = (req: Request) =>
    req.header("origin") ===
    (localOrigin(req) ?? (isRecoveryRequest(req) ? config.recoveryOrigin : config.public.origin));
  // Dev in gate mode reaches agent routes through the gate's named route. That
  // authority never serves the owner interface, owner routes or HTML.
  const gateAuthority = shape.gateAuthority;
  const isGateRouteRequest = (req: Request) =>
    gateAuthority !== undefined &&
    req.headers.host === gateAuthority &&
    req.path.startsWith("/api/installation/") &&
    !req.path.startsWith("/api/installation/owner");
  const redirectHosts = new Set(
    (config.redirectOrigins ?? []).map((origin) => new URL(origin).host),
  );
  app.use((req, res, next) => {
    const host = req.headers.host ?? "";
    const legacyHost = host !== canonicalHost && host !== recoveryHost && redirectHosts.has(host);
    if (legacyHost) {
      res.setHeader("Cache-Control", "no-store");
      const navigation = req.method === "GET" || req.method === "HEAD";
      if (!navigation || req.path.startsWith("/api/")) {
        res.sendStatus(403);
        return;
      }
      res.redirect(302, `${config.public.origin}${req.originalUrl}`);
      return;
    }
    const allowedHosts = new Set([
      canonicalHost,
      ...(recoveryHost ? [recoveryHost] : []),
      `127.0.0.1:${config.listenPort}`,
      `localhost:${config.listenPort}`,
    ]);
    const isLocalHost =
      host === `127.0.0.1:${config.listenPort}` || host === `localhost:${config.listenPort}`;
    const refused = !allowedHosts.has(host) || (isLocalHost && !localOrigin(req));
    if (refused && !isGateRouteRequest(req)) {
      res.setHeader("Cache-Control", "no-store");
      res.sendStatus(403);
      return;
    }
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("X-Frame-Options", "DENY");
    res.setHeader("Referrer-Policy", "no-referrer");
    res.setHeader("Cache-Control", "no-store");
    next();
  });
  app.use((req, res, next) => {
    if (devEnvironment?.fenced() && !allowDevChangeRequest(req.method, req.path)) {
      res.status(503).json({ error: "The coordinator is applying a Dev environment change." });
      return;
    }
    next();
  });
  // Resolve retained child state before startup activation can rewrite the queue.
  app.get("/api/installation/worker-launch-lookup", authenticateUpdate, (req, res, next) => {
    if (res.locals.updateRequester !== "container-agent") {
      res.sendStatus(403);
      return;
    }
    try {
      const lookup = parseWorkerLaunchLookupQuery(req.query, req.originalUrl);
      const receipt = lookupWorkerLaunch(config, lookup);
      if (!receipt) {
        res.sendStatus(404);
        return;
      }
      res.json(receipt);
    } catch (error) {
      if (error instanceof WorkerLaunchLookupError) {
        res.status(error.status).json({ error: error.message });
        return;
      }
      next(error);
    }
  });
  app.use((req, res, next) => {
    try {
      if (startupReleased()) return next();
      if (req.method === "GET" && req.path === "/api/installation/health") {
        res.json({
          installationId: config.public.installationId,
          bootstrap: { generation: startupFence!.generation, pid: process.pid, fenced: true },
        });
        return;
      }
      res
        .status(503)
        .json({ error: "Coordinator maintenance is verifying startup. Try again shortly." });
    } catch {
      res.status(503).json({ error: "Coordinator startup requires installation recovery." });
    }
  });
  let uploads = 0;
  // Either agent credential resolves to exactly one environment and its server id, in one
  // place. A Host-only installation's unused Dev credential never authenticates.
  const agentPrincipal = (req: Request) =>
    installationAgentPrincipal(config, extractHttpBearerToken(req.header("authorization")));
  const agentRequesters = shape.agentRequesters;
  function authenticateUpdate(req: Request, res: Response, next: NextFunction) {
    const agent = agentPrincipal(req);
    if (!agent) {
      res.sendStatus(401);
      return;
    }
    res.locals.updateRequester = agent.requester;
    next();
  }
  // Full maintenance delegation implies cancellation-only management; it never approves.
  const management = new InstallationManagement(
    config.stateDir,
    restarts,
    coordinatorRequests,
    () => ({
      installationId: config.public.installationId,
      hostAgentTokenHash: config.hostAgentTokenHash,
      containerAgentTokenHash: config.containerAgentTokenHash,
      ownerPasswordHash: config.ownerPasswordHash,
    }),
    {
      follow: () => releaseRuntime?.coordinatorFollow ?? null,
      settings: coordinatorSettings,
      installationChanges: () => queuedActions ?? null,
      labUpdates: () => labRuntime.updates,
      sourceUpgrades: () => releaseRuntime?.sourceUpgrades ?? null,
      releaseUpgrades: () => releaseRuntime?.upgrades ?? null,
    },
  );
  function requireManagementHost(_req: Request, res: Response, next: NextFunction) {
    if (res.locals.updateRequester !== "host-agent" || !management.authority()) {
      res.status(403).json({
        error: "Full maintenance delegation is required for Host installation management",
      });
      return;
    }
    next();
  }
  app.get(
    "/api/installation/management/requests",
    authenticateUpdate,
    requireManagementHost,
    (_req, res, next) => {
      void management.snapshot().then((snapshot) => res.json(snapshot), next);
    },
  );
  app.get(
    "/api/installation/management/receipts/:id",
    authenticateUpdate,
    requireManagementHost,
    (req, res) => res.json(management.receipt(req.params.id)),
  );
  app.post(
    "/api/installation/management/cancel",
    authenticateUpdate,
    requireManagementHost,
    express.json({ limit: "16kb" }),
    (req, res, next) => {
      void management.cancel(req.body).then((receipt) => {
        res.json(receipt);
        return drainRestarts();
      }, next);
    },
  );
  async function updateCapability(target: RestartJob["target"]) {
    try {
      standingRuntime.assertRegistrationReadiness(target);
      if (target === "container-daemon" && config.container?.persistentRegistration)
        return {
          available: false,
          reason: "Dev source updates require independently verified transition-phase readiness.",
        };
      forTarget(target).source();
      if (target === "container-daemon" && config.containerSourceUpdates)
        await inspectContainerSource(config.containerSourceUpdates);
      return { available: true };
    } catch {
      return {
        available: false,
        reason: `The ${target === "host" ? "Host" : "Dev"} source updater is not ready. Bootstrap or repair its installation configuration and managed release receipt on Host.`,
      };
    }
  }
  function supervisorMaintenanceStatus(
    impacts: RestartImpact[],
  ): NonNullable<InstallationMaintenanceStatus["services"]>[number] {
    const devImpact = impacts.find((item) => item.target === "container-daemon");
    let supervisorBlocker = restarts.maintenanceBlocker("container-daemon");
    if (!supervisorBlocker && (!executor.supervisorPlan?.() || !executor.restartSupervisor))
      supervisorBlocker = "Prepare and validate the protected supervisor maintenance plan on Host.";
    if (
      !supervisorBlocker &&
      (!supportsAutomaticMaintenance(executor) ||
        !devImpact?.idleRestartSupported ||
        devImpact.error)
    )
      supervisorBlocker = "Cannot verify safe Dev admission for supervisor maintenance.";
    return {
      service: "supervisor",
      readiness: supervisorBlocker ? "blocked" : "ready",
      reason:
        supervisorBlocker ??
        "The protected supervisor plan is available through the tracked queue. A separate supervisor permission or explicit full maintenance delegation can authorize it automatically.",
    };
  }
  async function coordinatorCapability() {
    const unavailable = { available: false, automaticAvailable: false };
    if (!coordinatorRequests)
      return {
        ...unavailable,
        // The ledger binds the launchd Host service; systemd Hosts have no coordinator maintenance yet.
        reason:
          "systemdService" in config.host
            ? "Coordinator maintenance is not available on a systemd Host yet."
            : "Update the coordinator to expose its durable maintenance ledger.",
      };
    try {
      const open = openBootstrapRequests(coordinatorRequests.list());
      const awaitingRecovery =
        open.length > 0 &&
        open.every((request) => request.execution?.stage === "recovery_required");
      if (open.length > 0 && !awaitingRecovery)
        return {
          ...unavailable,
          reason: "Inspect the retained coordinator request before preparing another operation.",
        };
      const capability = await inspectInstallationCoordinator(config);
      if (awaitingRecovery)
        return {
          ...capability,
          automaticAvailable: false,
          reason:
            "Coordinator recovery requires an exact manually reviewed successor. Inspect the retained failure before preparing it.",
        };
      const reason = capability.automaticAvailable
        ? "Tracked coordinator maintenance and independent recovery are available."
        : "Update the Host to support authenticated coordinator submission and independent recovery.";
      return { ...capability, reason };
    } catch {
      return {
        ...unavailable,
        reason:
          "Coordinator ledger inspection failed. Inspect Installation controls before preparing maintenance.",
      };
    }
  }
  async function coordinatorMaintenanceStatus(): Promise<
    NonNullable<InstallationMaintenanceStatus["services"]>[number]
  > {
    const capability = await coordinatorCapability();
    return {
      service: "coordinator",
      readiness: capability.automaticAvailable ? "ready" : "blocked",
      reason: capability.reason,
    };
  }
  async function maintenanceStatus(): Promise<InstallationMaintenanceStatus> {
    const preference = daemonAutomation.read();
    const impacts = await restarts.impacts();
    const paths: InstallationMaintenanceStatus["paths"] = [];
    const executorReady = supportsAutomaticMaintenance(executor);
    for (const target of daemonTargets(config)) {
      const sourceUpdate = await updateCapability(target);
      const selectedSource = sourceUpdate.available ? forTarget(target).source().baseCommit : null;
      const impact = impacts.find((item) => item.target === target);
      const recoveryBlocker = restarts.maintenanceBlocker(target);
      for (const requester of agentRequesters) {
        const automatic =
          requester === "host-agent" &&
          Boolean(
            daemonAutomation.effectiveActivation(target) ||
            (daemonAutomation.legacyPolicyAvailable() &&
              maintenanceDelegationActivation(config.stateDir)),
          );
        for (const operation of ["restart", "source-update"] as const) {
          let blocker: string | null = null;
          if (recoveryBlocker) blocker = recoveryBlocker;
          else if (!executorReady)
            blocker = "Update the coordinator to support safe maintenance admission.";
          else if (!impact || impact.error || !impact.idleRestartSupported)
            blocker =
              "Cannot verify safe admission. Check the target daemon's connection and compatibility.";
          else if (operation === "source-update" && !sourceUpdate.available)
            blocker = "Repair the target source updater before submitting an update.";
          const authorization = automatic ? "automatic" : "manual";
          const readiness = blocker ? "blocked" : "ready";
          const reason =
            blocker ??
            (automatic
              ? "Fresh routine requests may be approved automatically. Current turns finish before dispatch."
              : "An exact owner approval is required. Maintenance policy does not authorize this requester.");
          paths.push({
            requester,
            target,
            operation,
            authorization,
            readiness,
            reason,
            selectedSource,
          });
        }
      }
    }
    const services: NonNullable<InstallationMaintenanceStatus["services"]> = daemonTargets(
      config,
    ).map((target) => {
      const entries = paths.filter(
        (item) => item.target === target && item.requester === "host-agent",
      );
      const blocked = entries.find((item) => item.readiness === "blocked");
      return {
        service: target as "host" | "container-daemon",
        readiness: blocked ? "blocked" : "ready",
        reason:
          blocked?.reason ??
          "Routine updates and restarts are available through the tracked queue.",
      };
    });
    services.push(await coordinatorMaintenanceStatus(), supervisorMaintenanceStatus(impacts));
    return { version: 1, checkedAt: new Date().toISOString(), preference, paths, services };
  }
  app.get("/api/installation/maintenance-status", authenticateUpdate, (_req, res, next) => {
    void maintenanceStatus().then((status) => res.json(status), next);
  });
  app.get("/api/installation/capabilities", authenticateUpdate, (req, res, next) => {
    const host = matchesToken(
      extractHttpBearerToken(req.header("authorization")),
      config.hostAgentTokenHash,
    );
    const devReady = standingRuntime.registrationReadiness().available;
    // Host plans need only a Host caller; Dev plans also need a ready, unregistered Dev.
    const advertisedPlan = (operation: ReviewedRestartOperation) =>
      host &&
      (operation.target === "host" || (devReady && !config.container?.persistentRegistration))
        ? operation.plan(executor)
        : undefined;
    const supervisorPlan = advertisedPlan(operationFor("supervisorPlanSha256"));
    const permissions = daemonAutomation.servicePermissions();
    const delegatedMaintenance =
      host &&
      daemonAutomation.legacyPolicyAvailable() &&
      maintenanceDelegationActivation(config.stateDir) !== null;
    const managementCapability = {
      available: host && management.available(),
      enabled: host && management.authority() !== null,
      cancellation: true,
      approval: false,
    };
    const automaticSupported = supportsAutomaticMaintenance(executor);
    // COMPAT(hostAutomaticRestarts): per-target permissions added v543; retain
    // the conservative aggregate until legacy capability clients retire after 2027-04-15.
    const automaticHost = Boolean(
      (delegatedMaintenance || (permissions.host && permissions["container-daemon"])) &&
      automaticSupported &&
      devReady,
    );
    // Under the full grant an operation is delegated unless OWNER_ONLY_OPERATIONS names it.
    // A coordinator settings change is delegated only when every key it may change is.
    const ownerApprovalRequired = (operations: readonly string[]) =>
      !(delegatedMaintenance && operations.every((operation) => delegableUnderGrant(operation)));
    const settingsOperations = COORDINATOR_SETTINGS.map(({ key }) => `coordinator-settings:${key}`);
    const coordinatorFollowAvailable = host && releaseRuntime !== null;
    const coordinatorSettingsAvailable = host && coordinatorSettings.status().available;
    void (async () => {
      const brokerDeploymentAvailable = host && (await restarts.brokerDeploymentAvailable());
      const labSelfUpdateAvailable = host && (await labRuntime.blocker()) === null;
      const sourceUpgradeAvailable = host && (await sourceUpgradeBlocker()) === null;
      const brokerCompatible = host ? ((await executor.brokerCompatible?.()) ?? false) : false;
      const monitorCompatible = host ? ((await executor.monitorCompatible?.()) ?? false) : false;
      const coordinator = await coordinatorCapability();
      const brokerAvailable = Boolean(
        host && executor.validateBrokerPlan && executor.installBroker && brokerCompatible,
      );
      return Promise.all(
        daemonTargets(config).map(async (target) => ({
          target,
          restart: target === "host" || devReady,
          ownerApprovalRequired: !(
            host &&
            (permissions[target] || delegatedMaintenance) &&
            automaticSupported &&
            (target === "host" || devReady)
          ),
          hostAutomaticRestarts: Boolean(
            (permissions[target] || delegatedMaintenance) &&
            automaticSupported &&
            (target === "host" || devReady),
          ),
          sourceUpdate: await updateCapability(target),
        })),
      ).then(
        (targets) =>
          res.json({
            version: 1,
            targets,
            // No protected per-worker native launch capability has been installed.
            workerLaunch: { available: false },
            ownerApprovalRequired: !automaticHost || !host,
            hostAutomaticRestarts: automaticHost,
            requireOwnerApproval: host,
            installationManagement: managementCapability,
            maintenanceDelegation: {
              available: host && daemonAutomation.legacyPolicyAvailable(),
              enabled: delegatedMaintenance,
            },
            maintenanceServices: {
              available: host && restarts.serviceMaintenanceAvailable(),
              operations: host ? restarts.serviceMaintenanceOperations() : [],
            },
            coordinatorMaintenance: {
              ...coordinator,
              ownerApprovalRequired: !(
                host &&
                (daemonAutomation.activation("coordinator") || delegatedMaintenance)
              ),
            },
            // Optional: older coordinators omit them, so a missing field means unavailable.
            coordinatorFollow: {
              available: coordinatorFollowAvailable,
              ownerApprovalRequired: ownerApprovalRequired(["coordinator-follow"]),
            },
            coordinatorSettings: {
              available: coordinatorSettingsAvailable,
              ownerApprovalRequired: ownerApprovalRequired(settingsOperations),
            },
            previewBrokerDeployment: {
              available: brokerDeploymentAvailable,
              ownerApprovalRequired: ownerApprovalRequired([
                "broker-deployment:preview-broker-consumer-deployment",
              ]),
            },
            previewBroker: {
              available: brokerAvailable,
              ownerApprovalRequired: ownerApprovalRequired([
                "broker-rebind:preview-broker-channel-rebind",
              ]),
            },
            previewMonitor: {
              available: Boolean(
                host &&
                executor.validateMonitorPlan &&
                executor.installMonitor &&
                monitorCompatible,
              ),
              ownerApprovalRequired: !delegatedMaintenance,
            },
            nativeHelper: {
              available: Boolean(
                host &&
                executor.validateHelperPlan &&
                executor.installHelper &&
                executor.verifyHelperRecovery,
              ),
              ownerApprovalRequired: !delegatedMaintenance,
            },
            // Lab self-updates are approved by the Lab installation type, never by request.
            labSelfUpdate: {
              available: labSelfUpdateAvailable,
              ownerApprovalRequired: false,
            },
            // Source upgrades of a Stable installation are always the owner's decision. Only the
            // owner routes under /api/installation/owner/source-upgrades start them.
            sourceUpgrade: {
              available: sourceUpgradeAvailable,
              // A Host agent's request under the full grant starts after its window.
              ownerApprovalRequired: ownerApprovalRequired(["source-upgrade"]),
            },
            sessionHostJob: {
              available: host && restarts.sessionHostAvailable(),
              ownerApprovalRequired: !delegatedMaintenance,
              // COMPAT(sessionHostRestart): clients send the restart operation only when this is set.
              restart: true,
            },
            supervisorMaintenance: {
              available: Boolean(supervisorPlan && executor.restartSupervisor),
              ownerApprovalRequired: !(
                host &&
                (daemonAutomation.activation("supervisor") || delegatedMaintenance) &&
                supportsAutomaticMaintenance(executor)
              ),
              ...(supervisorPlan ? { sha256: supervisorPlan } : {}),
            },
            // Exact plans retain manual review unless the owner grants full delegation.
            ...reviewedPlanCapabilities(advertisedPlan, executor, delegatedMaintenance),
          }),
        next,
      );
    })().then(undefined, next);
  });
  const updateTarget = (req: Request) => RestartTargetSchema.parse(req.query.target ?? "host");
  function requireUpdate(req: Request, res: Response, next: NextFunction) {
    const target = updateTarget(req);
    void (async () => {
      try {
        const capability = await updateCapability(target);
        if (!capability.available) res.status(503).json({ error: capability.reason });
        else next();
      } catch (error) {
        next(error);
      }
    })();
  }
  app.get("/api/installation/update-source", authenticateUpdate, requireUpdate, (req, res) => {
    const target = updateTarget(req);
    const source = forTarget(target).source();
    const previousBases = restarts
      .list()
      .filter(
        (job) =>
          job.target === target &&
          job.update &&
          ["approved", "running", "succeeded", "failed"].includes(job.status),
      )
      .toReversed()
      .map((job) => job.update!.baseCommit);
    res.json({
      ...source,
      target,
      baseCandidates: [...new Set([source.baseCommit, ...previousBases])],
    });
  });
  app.post(
    "/api/installation/source-update-requests",
    authenticateUpdate,
    requireUpdate,
    (req, res, next) => {
      const batching = req.query.sourceBatches === "1";
      if (uploads >= 2) {
        res.status(429).json({ error: "Upload capacity reached. Retry the same contribution ID." });
        return;
      }
      const active = restarts
        .list()
        .some(
          (job) =>
            job.target === updateTarget(req) &&
            ["pending", "approved", "running"].includes(job.status),
        );
      if (!batching && (uploads > 0 || active)) {
        res
          .status(409)
          .json({ error: "A request for this target or source upload is already active" });
        return;
      }
      uploads++;
      let released = false;
      const release = () => {
        if (!released) {
          released = true;
          uploads--;
        }
      };
      res.once("finish", release);
      res.once("close", release);
      next();
    },
    express.raw({ type: "application/octet-stream", limit: "128mb" }),
    (req, res) => {
      const metadata = req.header("x-vorteo-update");
      if (!metadata || metadata.length > 16000 || !Buffer.isBuffer(req.body)) {
        res.sendStatus(400);
        return;
      }
      const input = z
        .strictObject({
          request: RestartRequestSchema,
          update: SourceUpdateSchema,
          contributionId: z.string().uuid().optional(),
          replaces: z.string().uuid().optional(),
        })
        .parse(JSON.parse(Buffer.from(metadata, "base64").toString("utf8")));
      if (input.request.target !== updateTarget(req)) {
        res.sendStatus(400);
        return;
      }
      // A plain restart may have arrived while the upload was streaming.
      const active = restarts
        .list()
        .some(
          (job) =>
            job.target === updateTarget(req) &&
            ["pending", "approved", "running"].includes(job.status),
        );
      const batching = req.query.sourceBatches === "1";
      if (batching && !input.contributionId) {
        res.status(400).json({ error: "Contribution ID required" });
        return;
      }
      if (active && !batching) {
        res.sendStatus(409);
        return;
      }
      forTarget(input.request.target).stage(input.update, req.body, batching);
      const requester = z.enum(["host-agent", "container-agent"]).parse(res.locals.updateRequester);
      if (batching && input.contributionId) {
        const receipt = restarts.contribute(
          input.request,
          requester,
          input.update,
          input.contributionId,
          input.replaces,
        );
        res.status(201).json({
          ...receipt,
          contribution: contributionReply(
            receipt.contribution,
            req.query.requireOwnerApproval === "1",
          ),
          batch: restartReply(
            receipt.batch,
            true,
            true,
            true,
            true,
            true,
            true,
            req.query.hostAutomaticRestarts === "1",
            req.query.factoryRuntimeAdoption === "1",
            req.query.requireOwnerApproval === "1",
            req.query.engineRestart === "1",
            req.query.hostLauncherUpdate === "1",
            req.query.engineRecovery === "1",
            req.query.bootEntrySwitch === "1",
          ),
        });
        void drainRestarts();
      } else
        res
          .status(201)
          .json(
            restartReply(
              restarts.request(input.request, requester, input.update),
              true,
              true,
              true,
              true,
              true,
              true,
              req.query.hostAutomaticRestarts === "1",
              true,
              req.query.requireOwnerApproval === "1",
              req.query.engineRestart === "1",
              req.query.hostLauncherUpdate === "1",
              req.query.engineRecovery === "1",
              req.query.bootEntrySwitch === "1",
            ),
          );
    },
  );
  app.get("/api/installation/source-contributions/:id", authenticateUpdate, (req, res) => {
    const receipt = restarts.contribution(req.params.id);
    if (!receipt) {
      res.sendStatus(404);
      return;
    }
    res.json({
      ...receipt,
      contribution: contributionReply(receipt.contribution, req.query.requireOwnerApproval === "1"),
      batch: restartReply(
        receipt.batch,
        true,
        true,
        true,
        true,
        true,
        true,
        req.query.hostAutomaticRestarts === "1",
        undefined,
        req.query.requireOwnerApproval === "1",
        req.query.engineRestart === "1",
        req.query.hostLauncherUpdate === "1",
        req.query.engineRecovery === "1",
        req.query.bootEntrySwitch === "1",
      ),
    });
  });
  app.use(express.json({ limit: "1mb" }));
  // The pid lets the coordinator handoff helper tell a restarted coordinator from the old one.
  app.get("/api/installation/health", (_req, res) =>
    res.json({
      installationId: config.public.installationId,
      pid: process.pid,
      devEnabled: Boolean(config.container),
    }),
  );

  // Only counts are public. Reasons and task identities require owner access.
  app.get("/api/installation/restart-summary", (_req, res) => {
    const jobs = restarts.list();
    const delegation = readOwnerDelegation(config.stateDir);
    const now = Date.now();
    const delegated = (job: RestartJob) =>
      delegatedHandler(job, delegation, now)?.state === "handling";
    const helpers = restarts.listHelpers();
    const monitors = restarts.listMonitors();
    const brokers = restarts.listBrokers();
    const brokerDeployments = restarts.listBrokerDeployments();
    const services = restarts.listServices();
    const sessionHosts = restarts.listSessionHosts();
    res.json({
      ...(sessionHosts.length
        ? {
            sessionHost: {
              requested: sessionHosts.filter((job) => job.status === "pending").length,
              queued: sessionHosts.filter((job) => job.status === "approved").length,
              running: sessionHosts.filter((job) => job.status === "running").length,
            },
          }
        : {}),
      ...(services.length
        ? {
            serviceMaintenance: {
              requested: services.filter((job) => job.status === "pending").length,
              queued: services.filter((job) => job.status === "approved").length,
              unverified: services.filter((job) => job.status === "running").length,
              attention: services.filter(
                (job) =>
                  ["pending", "approved", "running"].includes(job.status) &&
                  job.reconciliation?.attempts === 3,
              ).length,
            },
          }
        : {}),
      ...(brokerDeployments.length
        ? {
            previewBrokerDeployment: {
              requested: brokerDeployments.filter((job) => job.status === "pending").length,
              queued: brokerDeployments.filter((job) => job.status === "approved").length,
              running: brokerDeployments.filter((job) => job.status === "running").length,
              recovery: brokerDeployments.filter((job) => job.stage === "recovery_required").length,
            },
          }
        : {}),
      ...(brokers.length
        ? {
            previewBroker: {
              requested: brokers.filter((j) => j.status === "pending").length,
              queued: brokers.filter((j) => j.status === "approved").length,
              running: brokers.filter((j) => j.status === "running").length,
              recovery: brokers.filter((j) => j.stage === "recovery_required").length,
            },
          }
        : {}),
      ...(monitors.length
        ? {
            previewMonitor: {
              requested: monitors.filter((j) => j.status === "pending").length,
              queued: monitors.filter((j) => j.status === "approved").length,
              running: monitors.filter((j) => j.status === "running").length,
              recovery: monitors.filter((j) => j.stage === "recovery_required").length,
            },
          }
        : {}),
      ...(helpers.length
        ? {
            nativeHelper: {
              requested: helpers.filter((job) => job.status === "pending").length,
              queued: helpers.filter((job) => job.status === "approved").length,
              running: helpers.filter((job) => job.status === "running").length,
              recovery: helpers.filter((job) => job.stage === "recovery_required").length,
            },
          }
        : {}),
      // A delegated request needs no owner prompt; it stays visible as queued work.
      requested: jobs.filter((job) => job.status === "pending" && !delegated(job)).length,
      queued: jobs.filter(
        (job) => job.status === "approved" || (job.status === "pending" && delegated(job)),
      ).length,
      running: jobs.filter((job) => job.status === "running").length,
    });
  });

  app
    .route("/api/installation/claude/oauth/recovery")
    .all((req, res, next) => {
      res.setHeader("Cache-Control", "no-store");
      const agent = agentPrincipal(req);
      if (!agent) {
        res.sendStatus(401);
        return;
      }
      res.locals.recoveryEnvironment = agent.kind;
      next();
    })
    .get((req, res) => {
      if (res.locals.recoveryEnvironment === "host" && typeof req.query.providerId === "string") {
        try {
          res.json({ signedIn: claudeOAuth?.hostSignedIn(req.query.providerId) ?? false });
        } catch {
          res.sendStatus(503);
        }
        return;
      }
      res.json({ available: claudeOAuth !== undefined });
    })
    .post((req, res) => {
      const input = ClaudeOAuthRecoveryRequestSchema.safeParse(req.body);
      if (!input.success) {
        res.sendStatus(400);
        return;
      }
      if (!claudeOAuth) {
        res.sendStatus(503);
        return;
      }
      const kind = z.enum(["host", "container"]).parse(res.locals.recoveryEnvironment);
      void claudeOAuth.recover(kind, input.data).then(
        (hostGrantExpiresAt) => {
          return res.json({ completed: true, hostGrantExpiresAt });
        },
        () => {
          res.status(409).json({ error: "Account recovery is unavailable." });
        },
      );
    });

  app.get("/api/installation/profiles/admission", (req, res) => {
    const agent = agentPrincipal(req);
    if (!agent) {
      res.sendStatus(401);
      return;
    }
    if (!profiles.snapshot()) {
      res.sendStatus(503);
      return;
    }
    res.setHeader("Cache-Control", "no-store");
    // COMPAT(profileLibrary): added 2026-12-09. Older daemons parse admission strictly. No
    // list while the stored one is unreadable; the daemon then resolves by the groups.
    const library =
      req.query.profileLibrary === "1" ? profiles.profileLibrary(agent.serverId) : undefined;
    res.json({
      installationId: config.public.installationId,
      environment: agent.kind,
      serverId: agent.serverId,
      preferences: profiles.admission(agent.serverId),
      ...(library ? { profileLibrary: library } : {}),
    });
  });

  app.get("/api/installation/settings/admission", (req, res) => {
    const agent = agentPrincipal(req);
    if (!agent) {
      res.sendStatus(401);
      return;
    }
    const kind = agent.kind;
    const snapshot = settings.snapshot();
    if (!snapshot.settings) {
      res.sendStatus(503);
      return;
    }
    // COMPAT(projectPolicies): added 2026-10-22, remove after 2027-04-22. Older daemons parse
    // admission strictly, so only readers that ask receive project policies.
    if (req.query.projectPolicies !== "1") delete snapshot.settings.projectPolicies;
    // COMPAT(primaryConnection): added 2026-11-05, remove after 2027-05-05. Same strict readers.
    if (req.query.primaryConnection !== "1") delete snapshot.settings.primaryConnection;
    // Present, even as null, so the daemon can tell this coordinator supports the setting.
    else snapshot.settings.primaryConnection ??= null;
    // COMPAT(timeZoneSetting): added 2026-11-13, remove after 2027-05-13. Same strict readers.
    if (req.query.timeZone !== "1") delete snapshot.settings.timeZone;
    else snapshot.settings.timeZone ??= { ...UNSET_TIME_ZONE };
    // COMPAT(accountOrderMoves): added 2026-12-09, remove after 2027-06-09. Same strict readers.
    if (req.query.accountOrderMoves !== "1") delete snapshot.settings.accountOrderMoves;
    else snapshot.settings.accountOrderMoves ??= { ...UNSET_ACCOUNT_ORDER_MOVES };
    // COMPAT(paidUsage): added 2026-12-11, remove after 2027-06-11. Same strict readers.
    if (req.query.paidUsage !== "1") delete snapshot.settings.paidUsage;
    else snapshot.settings.paidUsage ??= structuredClone(UNSET_PAID_USAGE);
    const automaticAware = req.query.automaticPrimary === "1";
    if (!automaticAware) withoutAutomaticPolicy(snapshot.settings);
    // COMPAT(accountOrderFloor): added 2026-12-24, remove after 2027-06-24. Same strict readers.
    if (req.query.accountOrderFloor !== "1") withoutAccountFloors(snapshot.settings);
    if (kind !== "host") withoutHostOnlyAccounts(snapshot.settings);
    else if (req.query.gatewayAccounts !== "1") withoutGatewayAccounts(snapshot.settings);
    res.json({
      installationId: config.public.installationId,
      serverId: agent.serverId,
      environment: kind,
      revision: snapshot.revision,
      settings: snapshot.settings,
      installationInstructions: kind === "host" ? installationHostInstructions(config) : "",
      ...(automaticAware ? { primaryConnectionAutomatic: true } : {}),
    });
  });

  // One environment per repository runs Factory; see factory-home.ts.
  const factoryHome = createFactoryHomeAuthority({
    environments: config.public.environments.map((environment) => environment.kind),
    read: async (kind) => readDaemonFactoryList(await connectInstallationDaemon(config, kind)),
  });
  app.post(FACTORY_HOME_ROUTE, (req, res, next) => {
    const agent = agentPrincipal(req);
    if (!agent) {
      res.sendStatus(401);
      return;
    }
    const kind = agent.kind;
    const request = FactoryHomeRequestSchema.safeParse(req.body);
    if (!request.success) {
      res.sendStatus(400);
      return;
    }
    res.setHeader("Cache-Control", "no-store");
    factoryHome.decide(kind, request.data).then((answer) => res.json(answer), next);
  });

  // Agents may propose shared agent instructions. Request-only credentials never apply them.
  const instructionRequester = (req: Request): InstructionRequestEnvironment | null =>
    agentPrincipal(req)?.kind ?? null;
  app.post("/api/installation/instruction-requests", (req, res) => {
    const environment = instructionRequester(req);
    if (!environment) {
      res.sendStatus(401);
      return;
    }
    res.status(201).json(instructionRequests.submit(req.body, environment));
  });
  app.get("/api/installation/instruction-requests/:id", (req, res) => {
    const environment = instructionRequester(req);
    if (!environment) {
      res.sendStatus(401);
      return;
    }
    const request = instructionRequests.get(req.params.id, environment);
    if (!request) {
      res.sendStatus(404);
      return;
    }
    res.json(request);
  });
  app.post("/api/installation/instruction-requests/:id/cancel", (req, res) => {
    const environment = instructionRequester(req);
    if (!environment) {
      res.sendStatus(401);
      return;
    }
    res.json(instructionRequests.cancel(req.params.id, environment));
  });

  app.get("/api/installation/monitor-selection", (req, res, next) => {
    if (
      !matchesToken(extractHttpBearerToken(req.header("authorization")), config.hostAgentTokenHash)
    ) {
      res.sendStatus(401);
      return;
    }
    if (!executor.inspectMonitor) {
      res.status(503).json({ error: "Monitor preparation inspection unavailable" });
      return;
    }
    void executor.inspectMonitor().then((state) => res.json(state), next);
  });
  app.get("/api/installation/broker-deployment-requests/:id", (req, res) => {
    if (
      !matchesToken(extractHttpBearerToken(req.header("authorization")), config.hostAgentTokenHash)
    ) {
      res.sendStatus(401);
      return;
    }
    const job = restarts.listBrokerDeployments().find((item) => item.id === req.params.id);
    if (!job) {
      res.sendStatus(404);
      return;
    }
    res.json(job);
  });
  app.post("/api/installation/broker-deployment-requests", (req, res, next) => {
    if (
      !matchesToken(extractHttpBearerToken(req.header("authorization")), config.hostAgentTokenHash)
    ) {
      res.sendStatus(401);
      return;
    }
    void restarts
      .prepareBrokerDeployment(req.body, "host-agent")
      .then((job) => res.status(201).json(job), next);
  });
  app.get("/api/installation/broker-rebind-requests/:id", (req, res) => {
    if (
      !matchesToken(extractHttpBearerToken(req.header("authorization")), config.hostAgentTokenHash)
    ) {
      res.sendStatus(401);
      return;
    }
    const job = restarts.listBrokers().find((j) => j.id === req.params.id);
    if (!job) {
      res.sendStatus(404);
      return;
    }
    res.json(job);
  });
  app.post("/api/installation/broker-rebind-requests", (req, res, next) => {
    if (
      !matchesToken(extractHttpBearerToken(req.header("authorization")), config.hostAgentTokenHash)
    ) {
      res.sendStatus(401);
      return;
    }
    if (!executor.validateBrokerPlan || !executor.installBroker || !executor.brokerCompatible) {
      res.status(503).json({ error: "Preview broker channel maintenance unavailable" });
      return;
    }
    void restarts
      .prepareBroker(req.body, "host-agent")
      .then((job) => res.status(201).json(job), next);
  });
  app.get("/api/installation/monitor-requests/:id", (req, res) => {
    if (
      !matchesToken(extractHttpBearerToken(req.header("authorization")), config.hostAgentTokenHash)
    ) {
      res.sendStatus(401);
      return;
    }
    const job = restarts.listMonitors().find((j) => j.id === req.params.id);
    if (!job) {
      res.sendStatus(404);
      return;
    }
    res.json(job);
  });
  app.post("/api/installation/monitor-requests", (req, res, next) => {
    if (
      !matchesToken(extractHttpBearerToken(req.header("authorization")), config.hostAgentTokenHash)
    ) {
      res.sendStatus(401);
      return;
    }
    if (!executor.validateMonitorPlan || !executor.installMonitor || !executor.monitorCompatible) {
      res.status(503).json({ error: "Preview monitor maintenance unavailable" });
      return;
    }
    void restarts
      .prepareMonitor(req.body, "host-agent")
      .then((job) => res.status(201).json(job), next);
  });
  // Request-only credentials never authorize login, approval, delegation, or another daemon.
  app.get("/api/installation/service-maintenance-requests/:id", authenticateUpdate, (req, res) => {
    if (res.locals.updateRequester !== "host-agent") {
      res.sendStatus(403);
      return;
    }
    const job = restarts.listServices().find((item) => item.id === req.params.id);
    if (!job) {
      res.sendStatus(404);
      return;
    }
    res.json(maintenanceServiceView(job));
  });
  app.post("/api/installation/service-maintenance-requests", authenticateUpdate, (req, res) => {
    if (res.locals.updateRequester !== "host-agent") {
      res.sendStatus(403);
      return;
    }
    if (!restarts.serviceMaintenanceAvailable()) {
      res.status(503).json({ error: "Native maintenance is unavailable" });
      return;
    }
    const input = z
      .strictObject({
        proposal: MaintenanceServiceProposalSchema,
        reason: z.string().min(1).max(4096),
        requester: z.string().min(1).max(256).optional(),
      })
      .parse(req.body);
    if (input.proposal.installationId !== config.public.installationId)
      throw new RestartRequestError("Maintenance proposal belongs to another installation");
    const job = restarts.requestService(
      input.proposal,
      input.reason,
      "host-agent",
      input.requester,
    );
    res.status(201).json(maintenanceServiceView(job));
  });
  app.get("/api/installation/helper-requests/:id", (req, res) => {
    const token = extractHttpBearerToken(req.header("authorization"));
    if (!matchesToken(token, config.hostAgentTokenHash)) {
      res.sendStatus(401);
      return;
    }
    const job = restarts.listHelpers().find((entry) => entry.id === req.params.id);
    if (!job) {
      res.sendStatus(404);
      return;
    }
    res.json(job);
  });
  // Status asks the host only when detail is wanted, and briefly reuses the answer, so status
  // checks never flood the host's audit log.
  let sessionHostStatusCache: {
    key: string;
    at: number;
    value: Promise<SessionHostStatus>;
  } | null = null;
  function sessionHostStatus(detail: boolean): Promise<SessionHostStatus> {
    if (!executor.inspectSessionHost)
      return Promise.reject(new RestartRequestError("Session host maintenance is unavailable"));
    const now = Date.now();
    const key = JSON.stringify([
      detail,
      restarts.listSessionHosts().map((job) => [job.id, job.status, job.stage]),
    ]);
    const cached = sessionHostStatusCache;
    if (cached && cached.key === key && now - cached.at < SESSION_HOST_STATUS_CACHE_MS)
      return cached.value;
    const value = executor.inspectSessionHost(detail);
    sessionHostStatusCache = { key, at: now, value };
    value.catch(() => {
      if (sessionHostStatusCache?.value === value) sessionHostStatusCache = null;
    });
    return value;
  }
  app.get("/api/installation/session-host", authenticateUpdate, (_req, res, next) => {
    void sessionHostStatus(res.locals.updateRequester === "host-agent").then(
      (status) => res.json(status),
      next,
    );
  });
  app.get("/api/installation/session-host-requests/:id", (req, res) => {
    const token = extractHttpBearerToken(req.header("authorization"));
    if (!matchesToken(token, config.hostAgentTokenHash)) {
      res.sendStatus(401);
      return;
    }
    const job = restarts.listSessionHosts().find((entry) => entry.id === req.params.id);
    if (!job) {
      res.sendStatus(404);
      return;
    }
    res.json(job);
  });
  app.post("/api/installation/session-host-requests", (req, res, next) => {
    const token = extractHttpBearerToken(req.header("authorization"));
    if (!matchesToken(token, config.hostAgentTokenHash)) {
      res.sendStatus(401);
      return;
    }
    if (!restarts.sessionHostAvailable()) {
      res.status(503).json({ error: "Session host maintenance is unavailable" });
      return;
    }
    void restarts
      .requestSessionHost(req.body, "host-agent")
      .then((job) => res.status(201).json(job), next);
  });
  app.post("/api/installation/helper-requests", (req, res, next) => {
    const token = extractHttpBearerToken(req.header("authorization"));
    if (!matchesToken(token, config.hostAgentTokenHash)) {
      res.sendStatus(401);
      return;
    }
    if (!executor.validateHelperPlan || !executor.installHelper || !executor.verifyHelperRecovery) {
      res.status(503).json({ error: "Native helper maintenance is unavailable" });
      return;
    }
    void restarts
      .prepareHelper(req.body, "host-agent")
      .then((job) => res.status(201).json(job), next);
  });

  // Host agents (Builds) propose registered coordinator.json changes; the owner approves them.
  app.get(
    "/api/installation/coordinator-settings",
    authenticateUpdate,
    requireHostAgent,
    (_req, res) => res.json(coordinatorSettings.base()),
  );
  app.post(
    "/api/installation/coordinator-settings-requests",
    authenticateUpdate,
    requireHostAgent,
    (req, res, next) => {
      void Promise.resolve()
        .then(() => coordinatorSettings.request(CoordinatorSettingsRequestSchema.parse(req.body)))
        .then((job) => res.status(201).json(job), next);
    },
  );
  app.get(
    "/api/installation/coordinator-settings-requests/:id",
    authenticateUpdate,
    requireHostAgent,
    (req, res) => {
      const job = coordinatorSettings.get(z.string().uuid().parse(req.params.id));
      if (!job) {
        res.sendStatus(404);
        return;
      }
      res.json(job);
    },
  );
  app.get("/api/installation/coordinator-requests/:id", authenticateUpdate, (req, res) => {
    const id = z.string().uuid().parse(req.params.id);
    try {
      if (!coordinatorRequests) throw new Error("Coordinator ledger unavailable");
      const request = coordinatorRequests.list().find((item) => item.id === id);
      if (!request) {
        res.status(404).json({
          error: "Coordinator request not found. Inspect Installation controls before retrying.",
        });
        return;
      }
      const approvalUrl = new URL("/settings/general", config.public.origin);
      approvalUrl.searchParams.set("installation", "1");
      approvalUrl.searchParams.set("bootstrap", id);
      res.json({
        id: request.id,
        revision: request.revision,
        status: request.status,
        createdAt: request.createdAt,
        decisionAt: request.decisionAt,
        execution: request.execution,
        automaticStatus: coordinatorAutomaticStatus(request, Date.now()),
        dispatchStatus: coordinatorDispatchStatuses({
          requests: [request],
          readLifecycle: () => {
            if (!coordinatorRequests.readLifecycle) throw new Error("Lifecycle unavailable");
            return coordinatorRequests.readLifecycle();
          },
          now: Date.now(),
        }).get(request.id),
        approvalUrl: approvalUrl.toString(),
      });
    } catch {
      res.status(503).json({
        error: "Coordinator status is unavailable. Inspect Installation controls before retrying.",
      });
    }
  });
  app.post("/api/installation/coordinator-requests", authenticateUpdate, (req, res) => {
    const input = z
      .strictObject({
        preparation: CoordinatorBootstrapPreparationSchema,
        requireOwnerApproval: z.boolean().optional(),
      })
      .parse(req.body);
    const requester = z.enum(["host-agent", "container-agent"]).parse(res.locals.updateRequester);
    void submitInstallationCoordinator({
      config,
      input: input.preparation,
      requester,
      requireOwnerApproval: input.requireOwnerApproval === true,
    }).then(
      (receipt) => res.status(201).json(receipt),
      () =>
        res.status(503).json({
          error:
            "Coordinator preparation is unconfirmed. Check Installation controls and Host compatibility before retrying the same request.",
        }),
    );
  });

  app.post("/api/installation/restart-requests", (req, res) => {
    const agent = agentPrincipal(req);
    if (!agent) {
      res.sendStatus(401);
      return;
    }
    const requestedBy = agent.requester;
    const input = RestartRequestSchema.parse(req.body);
    if (input.workerLaunchRequest && req.query.workerLaunch !== "1") {
      res
        .status(409)
        .json({ error: "Worker launch requires explicit compatible requester negotiation" });
      return;
    }
    const job = restarts.request(input, requestedBy);
    if (input.workerLaunchRequest) {
      res.status(201).json({
        id: job.id,
        revision: job.revision,
        status: job.status,
        detail: job.detail,
        workerLaunch: job.workerLaunch ?? null,
      });
      return;
    }
    res
      .status(201)
      .json(
        restartReply(
          job,
          true,
          true,
          true,
          true,
          true,
          true,
          req.query.hostAutomaticRestarts === "1",
          true,
          req.query.requireOwnerApproval === "1",
          req.query.engineRestart === "1",
          req.query.hostLauncherUpdate === "1",
          req.query.engineRecovery === "1",
          req.query.bootEntrySwitch === "1",
        ),
      );
  });

  app.get("/api/installation/restart-requests/:id", (req, res) => {
    if (!agentPrincipal(req)) {
      res.sendStatus(401);
      return;
    }
    // Both installation credentials can request either target and share its queue.
    // A caller joining an existing request must be able to observe that receipt.
    const job = restarts.list().find((candidate) => candidate.id === req.params.id);
    if (!job) {
      res.sendStatus(404);
      return;
    }
    if (req.query.workerLaunch === "1") {
      res.json({
        id: job.id,
        revision: job.revision,
        status: job.status,
        detail: job.detail,
        workerLaunch: job.workerLaunch ?? null,
      });
      return;
    }
    res.json(
      restartReply(
        job,
        true,
        true,
        true,
        req.query.sourceBatches === "1",
        true,
        true,
        req.query.hostAutomaticRestarts === "1",
        true,
        req.query.requireOwnerApproval === "1",
        req.query.engineRestart === "1",
        req.query.hostLauncherUpdate === "1",
        req.query.engineRecovery === "1",
        req.query.bootEntrySwitch === "1",
      ),
    );
  });

  // Host agents may request a lab self-update; the Lab installation type approves it.
  const isHostAgent = (req: Request) =>
    matchesToken(extractHttpBearerToken(req.header("authorization")), config.hostAgentTokenHash);
  app.post("/api/installation/lab-update-requests", (req, res, next) => {
    if (!isHostAgent(req)) {
      res.sendStatus(401);
      return;
    }
    const input = LabUpdateRequestSchema.parse(req.body ?? {});
    void labRuntime.updates.request(input, "host-agent").then((update) => {
      res.status(201).json(update);
      return drainRestarts();
    }, next);
  });
  app.get("/api/installation/lab-update-requests/:id", (req, res, next) => {
    if (!isHostAgent(req)) {
      res.sendStatus(401);
      return;
    }
    void labRuntime.updates.get(req.params.id).then((update) => {
      if (!update) return res.sendStatus(404);
      return res.json(update);
    }, next);
  });

  app.post("/api/installation/container-agents", (req, res, next) => {
    void (async () => {
      const token = extractHttpBearerToken(req.header("authorization"));
      if (!matchesToken(token, config.hostAgentTokenHash)) {
        res.sendStatus(403);
        return;
      }
      try {
        const request = DelegationRequestSchema.parse(req.body);
        if (request.operation === "create" || request.operation === "send") {
          res.status(410).json({
            error:
              "New container work is retired. Start a Host thread or migrate existing work in Settings > System > Nodes.",
          });
          return;
        }
        const client = await connectInstallationDaemon(config, "container");
        try {
          const result = await delegateToContainer(client, request);
          const environment = config.public.environments.find(
            (candidate) => candidate.kind === "container",
          );
          res.json({
            environment: "container",
            serverId: environment?.serverId,
            untrustedTaskData: result,
          });
        } finally {
          await client.close();
        }
      } catch (error) {
        next(error);
      }
    })();
  });

  // Read-only overview of every environment. Observer tokens are coordinator-issued
  // service principals; they authorize this route and nothing else.
  const observers = new ServicePrincipalStore(config.stateDir, "overview-observers.json");
  const overview = new InstallationOverviewReader(
    config,
    overviewDependencies ?? productionOverviewDependencies(config),
  );
  let overviewCache: {
    at: number;
    settled: boolean;
    value: Promise<InstallationOverview>;
  } | null = null;
  const OVERVIEW_CACHE_MS = 5_000;
  app.get("/api/installation/overview", (req, res, next) => {
    void (async () => {
      try {
        const token = extractHttpBearerToken(req.header("authorization"));
        const observer = token ? await observers.authenticate(token) : null;
        if (!matchesToken(token, config.hostAgentTokenHash) && !observer) {
          res.sendStatus(401);
          return;
        }
        // Coalesce polling clients so each daemon sees at most one read per interval.
        // A read still in flight is always reused: overlapping reads would share one
        // daemon client ID and displace each other's session.
        if (
          !overviewCache ||
          (overviewCache.settled && Date.now() - overviewCache.at > OVERVIEW_CACHE_MS)
        ) {
          const entry = { at: Date.now(), settled: false, value: overview.read() };
          overviewCache = entry;
          entry.value.then(
            () => {
              entry.settled = true;
              entry.at = Date.now();
              return undefined;
            },
            () => {
              if (overviewCache === entry) overviewCache = null;
            },
          );
        }
        res.json(await overviewCache.value);
      } catch (error) {
        next(error);
      }
    })();
  });
  function requireHostAgent(req: Request, res: Response, next: NextFunction) {
    if (
      !matchesToken(extractHttpBearerToken(req.header("authorization")), config.hostAgentTokenHash)
    ) {
      res.sendStatus(403);
      return;
    }
    next();
  }
  app.get("/api/installation/overview/observers", requireHostAgent, (_req, res, next) => {
    observers.list().then((list) => res.json({ observers: list }), next);
  });
  app.post("/api/installation/overview/observers", requireHostAgent, (req, res) => {
    const label = typeof req.body?.label === "string" ? req.body.label : "";
    observers
      .create({ label, permissions: ["workspace.read"], issuerPrincipalId: "host-agent" })
      .then(
        (created) => res.json(created),
        (error: unknown) =>
          res
            .status(400)
            .json({ error: error instanceof Error ? error.message : "Invalid observer" }),
      );
  });
  app.post("/api/installation/overview/observers/:id/revoke", requireHostAgent, (req, res) => {
    observers.revoke(String(req.params.id), "host-agent").then(
      (observer) => res.json({ observer }),
      (error: unknown) =>
        res
          .status(404)
          .json({ error: error instanceof Error ? error.message : "Unknown observer" }),
    );
  });

  // Public setup metadata contains a recovery path, never credentials or connection secrets.
  app.get("/api/installation/owner-access", (req, res) =>
    res.json({
      sessions: true,
      passwordFile: existsSync(configuredPasswordFile) ? configuredPasswordFile : null,
      // Opt in because older interfaces strictly parse owner-access metadata.
      ...(req.query.liveDevFallback === "1" && {
        liveDevMode: liveDev.isLiveMode() ? "live" : "reliable",
      }),
    }),
  );
  app.post("/api/installation/owner/session", (req, res) => {
    if (!ownerOriginMatches(req)) {
      res.sendStatus(403);
      return;
    }
    const expiresAt = sessions.expiresAt(sessionToken(req), sessionOrigin(req));
    res.json({
      authenticated: expiresAt !== null,
      expiresAt,
      // Opt in because existing interfaces strictly parse the original session response.
      ...(req.body?.factoryLeanAnswerBinding === true && { factoryLeanAnswerBinding: true }),
      ...(req.body?.factoryLeanRecipeGrant === true && { factoryLeanRecipeGrant: true }),
    });
  });
  app.use("/api/installation/owner", (req, res, next) => {
    void (async () => {
      try {
        if (req.path === "/bootstrap" || req.path === "/boot-status/query") {
          res.setHeader("Cache-Control", "no-store");
        }
        // Origin checking is independent of bearer authentication. Agent request keys
        // are deliberately not accepted, even on loopback.
        if (!ownerOriginMatches(req)) {
          res.sendStatus(403);
          return;
        }
        const token = extractHttpBearerToken(req.header("authorization"));
        if (
          !sessions.expiresAt(sessionToken(req), sessionOrigin(req)) &&
          !(await isBearerTokenValidAsync({ password: config.ownerPasswordHash, token }))
        ) {
          res.sendStatus(401);
          return;
        }
        next();
      } catch (error) {
        next(error);
      }
    })();
  });
  app.post("/api/installation/owner/maintenance-services/query", (_req, res) => {
    res.json({
      installationId: config.public.installationId,
      available: restarts.serviceMaintenanceAvailable(),
      jobs: restarts
        .listServices()
        .map((job) =>
          maintenanceServiceView(
            job,
            _req.query.operationProgress === "1",
            _req.query.recoveryLink === "1",
          ),
        ),
    });
  });
  app.post("/api/installation/owner/maintenance-services/cancel", (req, res) => {
    const input = MaintenanceServiceCancellationSchema.parse(req.body);
    res.json(maintenanceServiceView(restarts.cancelService(input.id, input.revision)));
  });
  app.post("/api/installation/owner/broker-deployments/query", (_req, res) =>
    res.json({ jobs: restarts.listBrokerDeployments() }),
  );
  app.post("/api/installation/owner/broker-deployments/decision", (req, res) => {
    res.json(restarts.decideBrokerDeployment(req.body));
    void restarts.drain().catch(() => logger.error("Consumer deployment journal failed"));
  });
  app.post("/api/installation/owner/broker-deployments/observe", (req, res, next) => {
    const input = z.strictObject({ id: z.string().uuid() }).parse(req.body);
    void restarts
      .observeBrokerDeployment(input.id)
      .then(() => res.json({ jobs: restarts.listBrokerDeployments() }), next);
  });
  app.post("/api/installation/owner/broker-rebinds/query", (_req, res) =>
    res.json({ jobs: restarts.listBrokers() }),
  );
  app.post("/api/installation/owner/preview-reservations/release", (req, res) => {
    const binding = z.strictObject({
      workspaceId: z.string().regex(/^wks_[a-zA-Z0-9_-]{1,80}$/),
      service: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/),
      cwd: z.string().startsWith("/").max(4096),
      fingerprint: z.string().regex(/^[0-9a-f]{64}$/),
      origin: z.string().startsWith("https://").max(512),
      generation: z.union([z.uuid(), z.string().regex(/^[0-9a-f]{64}$/)]),
      stoppedAt: z.number().positive(),
    });
    const release = z
      .strictObject({ decision: z.literal("release"), reservation: binding })
      .safeParse(req.body);
    if (!release.success) {
      res.status(400).json({ error: "Invalid reservation release" });
      return;
    }
    const pins = config.previewBroker;
    const home = config.deployment?.hostHome;
    if (!pins || !home) {
      res.sendStatus(409);
      return;
    }
    void (async () => {
      const inspectMounts = executor.inspectPreviewMounts ?? inspectBootstrapWritableMountRoots;
      const mounts = await inspectMounts(pins);
      await verifyExecutable(pins.python, mounts);
      await assertBootstrapPathsProtected(pins.configPaths, mounts);
      const native: string[] = [];
      for (const file of pins.configPaths) {
        const brokerConfig = JSON.parse((await readProtectedDocument(file)).toString("utf8"));
        if (
          brokerConfig.runtime === "native" &&
          brokerConfig.daemonHome === home &&
          brokerConfig.deployment === path.dirname(file)
        )
          native.push(file);
      }
      if (native.length !== 1) throw new Error("Native broker configuration is ambiguous");
      const file = native[0]!;
      const directory = path.dirname(file);
      await assertBootstrapPathsProtected([directory], mounts);
      const modules = [];
      for (const name of ["channel_identity", "host_config", "https_broker"]) {
        const filename = path.join(directory, name + ".py");
        const matches = pins.consumerFiles.filter((pin) => pin.path === filename);
        if (matches.length !== 1) throw new Error("Missing broker consumer pin");
        const source = await readBootstrapPreparedFile(matches[0]!, mounts);
        modules.push({ name, filename, source: source.toString("utf8") });
      }
      const program = [
        "import sys,types,json",
        "request=json.load(sys.stdin)",
        "for module in request['modules']:",
        "    m=types.ModuleType(module['name'])",
        "    m.__file__=module['filename']",
        "    sys.modules[m.__name__]=m",
        "    exec(compile(module['source'],m.__file__,'exec'),m.__dict__)",
        "def load():",
        "    config=m.load(request['file'],protected=True)",
        "    if config['deployment']!=request['directory']: raise ValueError('Deployment changed')",
        "    return config",
        "def issue_release(runtime_factory=m.runtime_for):",
        "    b=m.Broker(load(),reload_config=load,runtime_factory=runtime_factory)",
        "    return b.review_reservation('release',request['reservation'],request['home'])",
        "if __name__=='__main__': print(json.dumps(issue_release()))",
      ].join("\n");
      const result = await monitorCommand({
        executable: pins.python.path,
        args: ["-I", "-B", "-c", program],
        env: { PATH: "/usr/bin:/bin:/usr/sbin:/sbin", LANG: "C" },
        input: JSON.stringify({
          modules,
          file,
          directory,
          home,
          reservation: release.data.reservation,
        }),
      });
      res.json({ released: JSON.parse(result) });
    })().catch(() => {
      res.status(409).json({ error: "Could not verify the reservation release" });
    });
  });
  app.post("/api/installation/owner/broker-rebinds/decision", (req, res) => {
    const job = restarts.decideBroker(req.body);
    res.json(job);
    void restarts.drain().catch(() => logger.error("Broker lifecycle journal failed"));
  });
  app.post("/api/installation/owner/monitors/query", (_req, res) =>
    res.json({ jobs: restarts.listMonitors() }),
  );
  app.post("/api/installation/owner/monitors/decision", (req, res) => {
    const job = restarts.decideMonitor(req.body);
    res.json(job);
    void restarts.drain().catch(() => logger.error("Monitor lifecycle journal failed"));
  });
  // The owner's dismissals of failed maintenance records. Owner session only: front-door.ts lists
  // the write as owner-only, so no agent door or maintenance grant reaches it.
  const dismissibleRecords: Record<
    HealthDismissalQueue,
    () => readonly { id: string; status: string; stage?: string }[]
  > = {
    "preview-broker": () => [...restarts.listBrokers(), ...restarts.listBrokerDeployments()],
    "preview-monitor": () => restarts.listMonitors(),
    "native-helper": () => restarts.listHelpers(),
    "session-host": () => restarts.listSessionHosts(),
    "maintenance-service": () => restarts.listServices(),
    restart: () => restarts.list(),
  };
  const healthDismissals = HealthDismissalStore.open(config.stateDir, {
    lookup: (queue, id) => dismissibleRecords[queue]().find((record) => record.id === id),
    warn: (message) => logger.warn(message),
  });
  app.post("/api/installation/owner/health-dismissals/query", (_req, res, next) => {
    void healthDismissals.then((store) => res.json(store.list()), next);
  });
  app.post("/api/installation/owner/health-dismissals", (req, res, next) => {
    void healthDismissals
      .then((store) => store.dismiss(req.body))
      .then((dismissals) => res.json(dismissals), next);
  });
  app.post("/api/installation/owner/instruction-requests/query", (_req, res) => {
    res.json(instructionRequests.ownerView());
  });
  app.post("/api/installation/owner/instruction-requests/decision", (req, res, next) => {
    void instructionRequests.decide(req.body).then((request) => res.json(request), next);
  });
  app.post("/api/installation/owner/helpers/query", (_req, res) => {
    res.json({ jobs: restarts.listHelpers() });
  });
  app.post("/api/installation/owner/helpers/decision", (req, res) => {
    const job = restarts.decideHelper(req.body);
    res.json(job);
    void restarts.drain().catch(() => logger.error("Helper lifecycle journal failed"));
  });
  // Host agents run the same read-only verification under the full maintenance grant, with a
  // receipt in Installation controls. It never installs, so it runs at once.
  app.post(
    "/api/installation/helpers/verify-installed",
    authenticateUpdate,
    requireHostAgent,
    (req, res, next) => {
      const { requester, ...decision } = (req.body ?? {}) as Record<string, unknown>;
      const request = AgentActionRequestSchema.parse({ requester });
      void agentActions
        .run("request-helper-verification", request.requester, async () => {
          const job = await restarts.verifyHelperRecovery(decision);
          return { result: job, detail: `Verified helper recovery ${job.id}: ${job.detail}` };
        })
        .then(({ result, receipt }) => res.json({ job: result, receipt }), next);
    },
  );
  app.post("/api/installation/owner/helpers/verify-installed", (req, res, next) => {
    void restarts.verifyHelperRecovery(req.body).then((job) => res.json(job), next);
  });
  app.post("/api/installation/owner/session-host/query", (req, res) => {
    const jobs = restarts.listSessionHosts();
    if (!restarts.sessionHostAvailable()) {
      res.status(404).json({ error: "Session host maintenance is unavailable" });
      return;
    }
    // COMPAT(sessionHostRestart, hostedIndicator, sessionHostUpgrade): apps before v762 parse this
    // response strictly, so anything added after v712 is sent only to an app that declares it
    // understands it. A client sending {} gets the v712 shape: no restart jobs, no previousHost,
    // no installed release or provider counts, no pending upgrade. Apps from v762 ignore unknown
    // keys, so later additions need no flag for them. Remove once every interface in use is v762
    // or newer.
    const body = (req.body ?? {}) as { restart?: unknown; indicator?: unknown; upgrade?: unknown };
    const wantsRestart = body.restart === true;
    const visible = { indicator: body.indicator === true, upgrade: body.upgrade === true };
    const visibleJobs = wantsRestart
      ? jobs
      : jobs
          .filter((job) => job.operation !== "session-host-restart")
          .map(({ previousHost: _previousHost, ...job }) => job);
    const extra = wantsRestart ? { restartSupported: true } : {};
    void sessionHostStatus(true).then(
      (status) =>
        res.json({
          jobs: visibleJobs,
          status: visibleStatus(status, visible),
          ...extra,
        }),
      () => res.json({ jobs: visibleJobs, status: null, ...extra }),
    );
  });
  /**
   * The status as the client can parse it: without the installed release and per-provider counts
   * unless it declares the indicator (v760), and without the pending upgrade unless it declares
   * upgrades (v762).
   */
  function visibleStatus(
    status: SessionHostStatus,
    flags: { indicator: boolean; upgrade: boolean },
  ): SessionHostStatus {
    if (!status.detail || (flags.indicator && flags.upgrade)) return status;
    const { installedRelease, upgradePending, host, ...detail } = status.detail;
    const visible: SessionHostStatus["detail"] = { ...detail, host };
    if (flags.indicator) {
      if (installedRelease !== undefined) visible.installedRelease = installedRelease;
    } else if (host) {
      visible.host = (({ providers: _providers, ...rest }) => rest)(host);
    }
    if (flags.upgrade && upgradePending !== undefined) visible.upgradePending = upgradePending;
    return { ...status, detail: visible };
  }
  app.post("/api/installation/owner/session-host/request", (req, res, next) => {
    void restarts
      .requestSessionHost(req.body, "owner")
      .then((job) => res.status(201).json(job), next);
  });
  app.post("/api/installation/owner/session-host/decision", (req, res) => {
    const job = restarts.decideSessionHost(req.body);
    res.json(job);
    sessionHostStatusCache = null;
    void restarts.drain().catch(() => logger.error("Session host lifecycle journal failed"));
  });
  mountAccountSignInRoutes(app, { claudeSetup, claudeOAuth, codexSignIn });
  if (providerSecrets)
    mountProviderSecretsRoutes(app, providerSecrets, (req) => {
      const kind = instructionRequester(req);
      // Each role token belongs to one configured environment. Never trust the pushed serverId.
      const environment = config.public.environments.find((item) => item.kind === kind);
      return kind && environment ? { kind, serverId: environment.serverId } : null;
    });
  app.post("/api/installation/owner/lock", (req, res) => {
    sessions.revoke(sessionToken(req), sessionOrigin(req));
    res.clearCookie(cookieName(req), cookieOptions(req));
    res.json({ locked: true });
  });
  const environments = (req: Request) =>
    localOrigin(req) ? localInstallationEnvironments(config) : config.public.environments;
  const sendConnections = (req: Request, res: Response) => {
    const connections = environments(req).map((environment) => ({
      kind: environment.kind,
      serverId: environment.serverId,
      endpoint: environment.endpoint,
      useTls: environment.useTls,
      password: requireEnvironmentDaemon(config, environment.kind).password,
    }));
    res.json({ installationId: config.public.installationId, connections });
  };
  app.post("/api/installation/owner/connections", sendConnections);
  app.post("/api/installation/owner/bootstrap", (req, res) => {
    res.setHeader("Cache-Control", "no-store");
    // Match /api/installation/owner/session semantics: only a live origin-bound owner session
    // cookie authenticates browser bootstrap, never a bearer password without a live cookie.
    const expiresAt = renewOwnerCookie(req, res);
    if (expiresAt === null) {
      res.sendStatus(401);
      return;
    }
    const connections = environments(req).map((environment) => ({
      kind: environment.kind,
      serverId: environment.serverId,
      endpoint: environment.endpoint,
      useTls: environment.useTls,
      password: requireEnvironmentDaemon(config, environment.kind).password,
    }));
    res.json({
      sessions: true,
      passwordFile: existsSync(configuredPasswordFile) ? configuredPasswordFile : null,
      authenticated: true,
      expiresAt,
      installationId: config.public.installationId,
      connections,
    });
  });
  app.post("/api/installation/owner/boot-status/query", (_req, res, next) => {
    res.setHeader("Cache-Control", "no-store");
    void (async () => {
      try {
        const dismissalStore = await healthDismissals;
        let liveDevStatus: LiveDevStatus | null = null;
        let liveDevError: string | undefined;
        try {
          liveDevStatus = await liveDev.status();
        } catch (error) {
          if (error instanceof LiveDevStateError || error instanceof LiveDevUnavailable) {
            liveDevError = error.message;
          } else {
            logger.error({ err: error }, "Live development status failed");
            liveDevError = "Live development status is unavailable";
          }
        }
        const dismissals = dismissalStore.list().dismissals;
        const sessionHostJobs = restarts.listSessionHosts();
        const needsSessionHostStatus = hasFailedSessionHostInstall(sessionHostJobs, dismissals);
        const liveSessionHostStatus = needsSessionHostStatus ? await sessionHostStatus(true) : null;
        const hasAttention = computeBootAttention({
          dismissals,
          restarts: restarts.list(),
          helpers: restarts.listHelpers(),
          brokers: [...restarts.listBrokerDeployments(), ...restarts.listBrokers()],
          monitors: restarts.listMonitors(),
          services: restarts.listServices(),
          sessionHosts: sessionHostJobs,
          sessionHostStatus: liveSessionHostStatus,
          instructionRequests: instructionRequests.ownerView(),
        });
        res.json({
          hasAttention,
          ...(liveDevError !== undefined ? { liveDevError } : { liveDev: liveDevStatus }),
        });
      } catch (error) {
        next(error);
      }
    })();
  });
  app.post("/api/installation/owner/unlock", (req, res) => {
    sessions.revoke(sessionToken(req), sessionOrigin(req));
    res.cookie(cookieName(req), sessions.create(sessionOrigin(req)), {
      ...cookieOptions(req),
      maxAge: OWNER_SESSION_MAX_AGE * 1000,
    });
    setKnownOwnerHintCookie(req, res);
    sendConnections(req, res);
  });
  app.post("/api/installation/owner/profiles/query", (_req, res) => res.json(profiles.status()));
  const ownerGatewayTestInput = ProviderGatewayTestRequestSchema.pick({
    address: true,
    key: true,
    plainHttp: true,
  }).strict();
  /** Answers once and never rejects: every failure becomes "unreachable". */
  async function testOwnerGateway(
    input: z.infer<typeof ownerGatewayTestInput>,
    res: Response,
  ): Promise<void> {
    try {
      const host = await connectInstallationDaemon(config, "host");
      try {
        if (host.getLastServerInfoMessage()?.features?.gatewayTest !== true) {
          res.status(409).json({ outcome: "update_required" });
          return;
        }
        res.json(await host.testGateway(input));
      } finally {
        await host.close();
      }
    } catch {
      if (!res.headersSent) res.json({ outcome: "unreachable" });
    }
  }
  app.post("/api/installation/owner/gateway/test", (req, res) => {
    res.setHeader("Cache-Control", "no-store");
    const input = ownerGatewayTestInput.safeParse(req.body);
    if (!input.success) {
      res.status(400).json({ outcome: "refused" });
      return;
    }
    void testOwnerGateway(input.data, res);
  });
  // A body that is not valid JSON can carry the typed key, and the parser keeps its raw text on the
  // error. Answer here, before the final handler logs the error, as the key routes do.
  const gatewayTestParseFailure: ErrorRequestHandler = (_error, _req, res, _next) => {
    res.status(400).json({ outcome: "refused" });
  };
  app.use("/api/installation/owner/gateway/test", gatewayTestParseFailure);
  /**
   * The gateway headers of an owner settings answer, read or save alike, so a save's answer never
   * drops the paused notice. COMPAT(gatewayDefinitionsPaused): added 2026-12-10. A header, never a
   * body field, so a strict older reader is unaffected; only aware clients get it.
   */
  const setGatewaySettingsHeaders = (
    res: Response,
    client: ReturnType<typeof ownerSettingsClient>,
  ) => {
    // COMPAT(accountOrderFloor): added 2026-12-24. Tells an aware client this coordinator stores
    // an account's floor; a header, so a strict older reader is unaffected.
    if (client.accountOrderFloorAware) res.setHeader("X-Vorteo-Account-Order-Floor", "1");
    if (!client.gatewayAccountsAware) return;
    res.setHeader("X-Vorteo-Gateway-Accounts", "1");
    if (settings.gatewayDefinitionsUnavailable())
      res.setHeader("X-Vorteo-Gateway-Definitions-Unavailable", "1");
  };
  app.post("/api/installation/owner/settings/read", (req, res) => {
    const client = ownerSettingsClient(req);
    setGatewaySettingsHeaders(res, client);
    res.json(ownerSettingsSnapshot(settings.snapshot(), client));
  });
  app.post("/api/installation/owner/factory/lean", (req, res, next) => {
    // The common owner middleware also accepts the installation password. This route
    // forwards only a current owner session so the Host can verify it independently.
    const ownerSession = sessionToken(req);
    const localOwnerOrigin = sessionOrigin(req);
    if (!ownerSession || !sessions.expiresAt(ownerSession, localOwnerOrigin)) {
      res.status(401).json({ error: "Unlock the installation owner session first." });
      return;
    }
    const host = config.public.environments.find(({ kind }) => kind === "host");
    const home = config.host.startupValidation?.home;
    if (!host || !home) {
      res.status(503).json({ error: "The managed Host owner transport is unavailable." });
      return;
    }
    void forwardLeanOwnerAction({
      socketPath: leanOwnerSocketPath(home),
      ownerSession,
      localOrigin: localOwnerOrigin,
      installationId: config.public.installationId,
      serverId: host.serverId,
      action: req.body,
    }).then((result) => res.status(result.status).json(result.body), next);
  });
  app.post("/api/installation/owner/settings/plugins/resolve", (req, res, next) => {
    const input = PluginSourceResolutionInputSchema.parse(req.body);
    void resolvePluginSource(input)
      .then((resolved) => ResolvedPluginSourceSchema.parse(resolved))
      .then((resolved) => res.json(resolved), next);
  });
  app.post("/api/installation/owner/settings/skills/package", (req, res) => {
    const input = z.strictObject({ definition: InstallationSkillSchema }).parse(req.body);
    const packages = new InstallationSkillPackages(
      path.join(config.stateDir, "shared-settings/skill-packages"),
    );
    res.json({ package: packages.read(input.definition) });
  });
  app.post("/api/installation/owner/settings/skills/prepare", (req, res, next) => {
    const input = z.strictObject({ source: SkillSourceSchema }).parse(req.body);
    const packages = new InstallationSkillPackages(
      path.join(config.stateDir, "shared-settings/skill-packages"),
    );
    void packages
      .prepare(input.source)
      .then((prepared) =>
        z
          .strictObject({
            definition: InstallationSkillSchema,
            package: SkillPackageSchema,
          })
          .parse(prepared),
      )
      .then((prepared) => res.json(prepared), next);
  });
  app.post("/api/installation/owner/settings/skills/preview", (req, res, next) => {
    const input = z.strictObject({ selection: AgentSkillSelectionSchema }).parse(req.body);
    void settings.previewSkills(input.selection).then((sources) => res.json({ sources }), next);
  });
  const installationName = createInstallationNameStore(config.stateDir);
  // Installation changes a Host agent requests: each pending and cancellable, approved by the
  // owner or, after its window, by the full maintenance grant.
  queuedActions = createQueuedAgentActions({
    stateDir: config.stateDir,
    grant: delegationGrant,
    definitions: installationChangeDefinitions({
      name: installationName,
      // Delivery mode changes write the installation type, so they share its serialization.
      liveDev: {
        ...liveDev,
        change(input) {
          const change = installationTypeChanges.then(() => liveDev.change(input));
          installationTypeChanges = change.catch(() => undefined);
          return change;
        },
      },
      installationType: {
        read: () => readInstallationType(config.stateDir),
        // Serialized with the owner's own changes, as in the owner route.
        change(input) {
          const change = installationTypeChanges.then(() =>
            changeInstallationType(config.stateDir, input),
          );
          installationTypeChanges = change.catch(() => undefined);
          return change;
        },
      },
      settings,
      customDomain,
      publicOrigin: config.public.origin,
      health: (origin) => installationHealth(origin, config.public.installationId),
      certificate: originCertificate,
      sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    }),
  });
  const publicQueuedAction = ({ previous: _previous, ...job }: QueuedAgentAction) => job;
  app.post(
    "/api/installation/installation-changes",
    authenticateUpdate,
    requireHostAgent,
    (req, res) => {
      const body = z
        .strictObject({
          action: z.string().min(1).max(64),
          request: z.unknown(),
          requester: z.string().min(1).max(256).optional(),
        })
        .parse(req.body);
      const job = queuedActions!.request(body.action, body.request, body.requester);
      void queuedActions!
        .drain()
        .catch((error) => logger.error({ err: error }, "Installation change failed"));
      res.status(201).json(publicQueuedAction(job));
    },
  );
  app.get(
    "/api/installation/installation-changes/:id",
    authenticateUpdate,
    requireHostAgent,
    (req, res) => {
      const job = queuedActions!.get(z.string().uuid().parse(req.params.id));
      if (!job) {
        res.sendStatus(404);
        return;
      }
      res.json(publicQueuedAction(job));
    },
  );
  app.post("/api/installation/owner/queued-actions/query", (_req, res) =>
    res.json({ jobs: queuedActions!.list().map(publicQueuedAction) }),
  );
  app.post("/api/installation/owner/queued-actions/:id/decision", (req, res) => {
    const decision = QueuedAgentActionDecisionSchema.parse(req.body);
    const job = queuedActions!.decide(
      z.string().uuid().parse(req.params.id),
      decision.revision,
      decision.decision,
    );
    void queuedActions!
      .drain()
      .catch((error) => logger.error({ err: error }, "Installation change failed"));
    res.json(publicQueuedAction(job));
  });
  app.patch("/api/installation/owner/name", (req, res) => {
    const input = z.strictObject({ name: z.string().nullable() }).parse(req.body);
    // An empty name restores the default rather than saving a blank title.
    const name = installationName.write(input.name?.trim() ? input.name : null);
    res.json({ name: name ?? null });
  });
  app.patch("/api/installation/owner/settings", (req, res, next) => {
    const input = InstallationSettingsUpdateSchema.parse(req.body);
    const client = ownerSettingsClient(req);
    const current = settings.snapshot();
    // The guards below judge the catalog this client could see: a gateway-unaware client never
    // saw gateway entries, and its save puts them back as they are, markers included.
    const visible = (current.settings?.providerDefinitions ?? []).filter(
      (provider) => client.gatewayAccountsAware || provider.accountSetup?.provider !== "gateway",
    );
    if (
      !client.removalAware &&
      input.settings.providerDefinitions &&
      (input.settings.providerDefinitions.some((provider) => provider.removed !== undefined) ||
        visible.some((provider) => provider.removed))
    )
      throw new InstallationSettingsConflict(current.revision);
    // COMPAT(primaryConnectionAutomatic): added 2026-11-25, remove after 2027-05-25. An older
    // client never saw the Automatic switches, so replacing definitions would clear them.
    if (
      !client.automaticPrimaryAware &&
      input.settings.providerDefinitions &&
      visible.some((provider) => provider.policy.automaticPrimary !== undefined)
    )
      throw new InstallationSettingsConflict(current.revision);
    // COMPAT(accountOrderFloor): added 2026-12-24, remove after 2027-06-24. An older client
    // never saw the floors, so replacing definitions would clear them.
    if (
      !client.accountOrderFloorAware &&
      input.settings.providerDefinitions &&
      visible.some((provider) => provider.policy.moveOnAtPct !== undefined)
    )
      throw new InstallationSettingsConflict(current.revision);
    // COMPAT(gatewayAccounts): added 2026-12-09. Older clients read the catalog without gateway
    // entries; their saves keep the hidden entries in place instead of deleting them.
    void settings
      .update(input, { gatewayAccountsHidden: !client.gatewayAccountsAware })
      .then((snapshot) => {
        setGatewaySettingsHeaders(res, client);
        return res.json(ownerSettingsSnapshot(snapshot, client));
      }, next);
  });
  // COMPAT(profileLibrary): added 2026-12-09. Only clients that send this header see the
  // version 2 list; older clients keep editing the per-provider groups.
  const withProfileLibrary = (
    req: Request,
    res: Response,
    snapshot: InstallationProfilesSnapshot,
  ) => {
    if (req.get("X-Vorteo-Profile-Library") !== "1") return snapshot;
    const library = profiles.ownerProfileLibrary();
    res.setHeader("X-Vorteo-Profile-Library", "1");
    return library ? { ...snapshot, profileLibrary: library } : snapshot;
  };
  const readProfiles = (req: Request, res: Response) => {
    const snapshot = profiles.snapshot();
    if (!snapshot) {
      res.sendStatus(503);
      return;
    }
    res.setHeader("Cache-Control", "no-store");
    res.json(withProfileLibrary(req, res, snapshot));
  };
  app.get("/api/installation/owner/profiles", readProfiles);
  app.post("/api/installation/owner/profiles/read", readProfiles);
  app.patch("/api/installation/owner/profiles", (req, res, next) => {
    const input = InstallationProfilesPatchSchema.parse(req.body);
    if (!profiles.snapshot()) {
      res.sendStatus(503);
      return;
    }
    void profiles
      .patch(input)
      .then((snapshot) => res.json(withProfileLibrary(req, res, snapshot)), next);
  });
  // COMPAT(profileLibrary): added 2026-12-09. Only clients that read the list save it.
  app.put("/api/installation/owner/profiles/library", (req, res, next) => {
    const input = InstallationProfileLibraryPatchSchema.parse(req.body);
    if (!profiles.snapshot()) {
      res.sendStatus(503);
      return;
    }
    void profiles.patchLibrary(input).then((snapshot) => {
      const library = profiles.ownerProfileLibrary();
      res.setHeader("X-Vorteo-Profile-Library", "1");
      return res.json(library ? { ...snapshot, profileLibrary: library } : snapshot);
    }, next);
  });
  // COMPAT(profileUnlink): owner-only actions, advertised on the list snapshot.
  app.post("/api/installation/owner/profiles/delete-preview", (req, res, next) => {
    const input = ProfileDeleteRequestSchema.parse(req.body);
    res.setHeader("Cache-Control", "no-store");
    void profiles.previewDeletion(input).then((impact) => res.json(impact), next);
  });
  app.post("/api/installation/owner/profiles/delete", (req, res, next) => {
    const input = ProfileDeleteConfirmationSchema.parse(req.body);
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("X-Vorteo-Profile-Library", "1");
    void profiles.deleteProfile(input).then((snapshot) => res.json(snapshot), next);
  });
  app.post("/api/installation/owner/profiles/undo-delete", (req, res, next) => {
    const input = ProfileDeleteUndoSchema.parse(req.body);
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("X-Vorteo-Profile-Library", "1");
    void profiles.undoDeletion(input).then((snapshot) => res.json(snapshot), next);
  });
  app.post("/api/installation/owner/profiles/synchronize", (_req, res, next) => {
    void profiles.synchronize().then(() => res.json(profiles.status()), next);
  });
  app.post("/api/installation/owner/profiles/resolve", (req, res, next) => {
    const input = z
      .strictObject({
        serverId: z.string().min(1),
        expectedRevision: z.number().int().positive(),
        choice: z.enum(["shared", "environment"]),
      })
      .parse(req.body);
    void profiles.resolve(input).then(() => res.json(profiles.status()), next);
  });
  app.post("/api/installation/owner/maintenance-status/query", (_req, res, next) => {
    void maintenanceStatus().then((status) => res.json(status), next);
  });
  async function enrollmentStatus() {
    const journal = new FileEnrollmentJournal(config.stateDir);
    const state = journal.read();
    const native =
      state.status === "enrolled"
        ? await readMaintenanceServiceObservations(executor.observeMaintenanceServices)
        : [];
    // Read authority after asynchronous native inspection so a concurrent
    // revocation is reflected without discarding independently verified health.
    return projectEnrollmentStatus({
      installationId: config.public.installationId,
      state: journal.read(),
      checkedAt: new Date().toISOString(),
      observations: [...standingRuntime.observations(), ...native],
      freshnessMs: 30_000,
    });
  }
  const recoveryAccessStatus = createRecoveryAccessStatusReader({
    installationId: config.public.installationId,
    read: executor.observeRecoveryAccess,
  });
  app.post("/api/installation/owner/recovery-access/query", (_req, res, next) => {
    void recoveryAccessStatus().then((status) => res.json(status), next);
  });
  app.post("/api/installation/owner/enrollment/query", (_req, res, next) => {
    void enrollmentStatus().then((status) => res.json(status), next);
  });
  const legacyAutomation = () => {
    const { services: _services, ...legacy } = daemonAutomation.read();
    return legacy;
  };
  app.post("/api/installation/owner/maintenance-permissions/query", (_req, res) => {
    res.json({ ...daemonAutomation.read(), services: daemonAutomation.servicePermissions() });
  });
  app.post("/api/installation/owner/maintenance-permissions/change", (req, res) => {
    const change = DaemonAutomationChangeSchema.parse(req.body);
    if (!change.service) throw new RestartRequestError("Choose the service permission to change");
    const preference = daemonAutomation.change(change);
    coordinatorRequests?.revokeAutomatic();
    restarts.refreshApprovalPolicy();
    res.json({ ...preference, services: daemonAutomation.servicePermissions() });
    void drainRestarts();
  });
  app.post("/api/installation/owner/custom-domain/query", (_req, res, next) => {
    void customDomain.status().then((status) => res.json(status), next);
  });
  app.post("/api/installation/owner/custom-domain/change", (req, res, next) => {
    void customDomain.change(req.body).then((status) => res.json(status), next);
  });
  app.post("/api/installation/owner/live-dev/query", (_req, res, next) => {
    void liveDev.status().then((status) => res.json(status), next);
  });
  app.post("/api/installation/owner/live-dev/change", (req, res, next) => {
    // The legacy delivery mode route writes the installation type, so it shares that queue.
    const change = installationTypeChanges.then(() => liveDev.change(req.body));
    installationTypeChanges = change.catch(() => undefined);
    void change.then((status) => res.json(status), next);
  });
  const installationTypeStatus = async () => {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      await liveDev.sync();
      const live = await liveDev.status();
      const reason = await labRuntime.blocker();
      const record = await reportedInstallationType(config.stateDir);
      if (record.revision !== live.revision) continue;
      return {
        liveBlocker: live.requirements ? liveBlocker(live.requirements) : null,
        type: record.type,
        revision: record.revision,
        changedAt: record.changedAt,
        labUpdateAvailable: reason === null,
        labUpdateReason: reason,
        releaseChannel: record.releaseChannel,
      };
    }
    throw new RestartRequestError(
      "The installation type changed while reading its status. Try again.",
    );
  };
  // Polls and duplicate submissions read the same operation. Keep a bounded
  // window so another change cannot immediately evict the previous result.
  interface MigrationJob {
    progress?: DevMigrationProgress;
    request: string;
    outcome?: { status: unknown } | { error: unknown };
  }
  const migrationJobs = new Map<string, MigrationJob>();
  app.post("/api/installation/owner/dev-environment/query", (_req, res, next) => {
    if (!devEnvironment) return void res.sendStatus(404);
    const id = _req.body?.migrationJobId;
    if (id !== undefined) {
      const migrationJob = migrationJobs.get(id);
      if (!migrationJob)
        return void res.status(409).json({
          error:
            "The Dev operation is no longer tracked. Reopen the wizard to check the saved result.",
        });
      const outcome = migrationJob.outcome;
      if (!outcome)
        return void res.status(202).json({ migrationJobId: id, progress: migrationJob.progress });
      if ("error" in outcome) return next(outcome.error);
      return void res.json(outcome.status);
    }
    void devEnvironment.status().then((status) => res.json(status), next);
  });
  app.post("/api/installation/owner/dev-environment/change", (req, res, next) => {
    if (!devEnvironment) return void res.sendStatus(404);
    const change = DevEnvironmentChangeSchema.parse(req.body);
    const id = change.migrationJobId;
    if (id) {
      const request = JSON.stringify(change);
      const existing = migrationJobs.get(id);
      if (existing) {
        if (existing.request !== request)
          throw new RestartRequestError(
            "This Dev operation has different settings. Refresh before continuing.",
          );
        return void res.status(202).json({ migrationJobId: id });
      }
      if (devEnvironment.busy())
        throw new RestartRequestError("A Dev operation is already running.");
      const job: MigrationJob = { request };
      if (migrationJobs.size >= 8) migrationJobs.delete(migrationJobs.keys().next().value!);
      migrationJobs.set(id, job);
      void devEnvironment
        .change(change, (progress) => {
          job.progress = progress;
        })
        .then(
          (status) => Object.assign(job, { outcome: { status } }),
          (error) => Object.assign(job, { outcome: { error } }),
        );
      return void res.status(202).json({ migrationJobId: id });
    }
    void devEnvironment.change(change).then((status) => res.json(status), next);
  });
  app.post("/api/installation/owner/installation-type/query", (_req, res, next) => {
    void installationTypeStatus().then((status) => res.json(status), next);
  });
  // Owner changes run one at a time, so compare-and-set cannot interleave.
  let installationTypeChanges: Promise<unknown> = Promise.resolve();
  app.post("/api/installation/owner/installation-type/change", (req, res, next) => {
    const change = installationTypeChanges.then(() =>
      changeInstallationType(config.stateDir, req.body),
    );
    installationTypeChanges = change.catch(() => undefined);
    void change.then(installationTypeStatus).then((status) => res.json(status), next);
  });
  app.post("/api/installation/owner/lab-updates/query", (_req, res, next) => {
    void labRuntime.status().then((status) => res.json(status), next);
  });
  app.post("/api/installation/owner/lab-updates", (req, res, next) => {
    const input = LabUpdateRequestSchema.parse(req.body ?? {});
    void labRuntime.updates.request(input, "owner").then((update) => {
      res.status(201).json(update);
      return drainRestarts();
    }, next);
  });
  app.post("/api/installation/owner/lab-updates/cancel", (req, res, next) => {
    const input = LabUpdateCancelSchema.parse(req.body);
    void labRuntime.updates.cancel(input.id, input.revision).then((update) => {
      res.json(update);
      return drainRestarts();
    }, next);
  });
  app.post("/api/installation/owner/maintenance-delegation/query", (req, res) => {
    const available = daemonAutomation.legacyPolicyAvailable();
    const status = maintenanceDelegationStatus(config.stateDir);
    res.json({
      ...status,
      available,
      enabled: available && status.enabled,
      activatedAt: available ? status.activatedAt : null,
      ...(req.query.management === "1"
        ? {
            managementAvailable: available && management.available(),
            managementEnabled: available && management.authority() !== null,
          }
        : {}),
    });
  });
  app.post("/api/installation/owner/maintenance-delegation/change", (req, res) => {
    if (!daemonAutomation.legacyPolicyAvailable())
      throw new RestartRequestError(
        "Enrolled installations require their exact standing maintenance grant.",
      );
    // COMPAT(separateInstallationManagement): an older client's `management` field is
    // ignored; the response reports management derived from the full grant.
    const status = changeMaintenanceDelegation(config.stateDir, req.body);
    coordinatorRequests?.revokeAutomatic();
    restarts.refreshApprovalPolicy();
    res.json({
      available: true,
      ...status,
      ...(req.query.management === "1"
        ? {
            managementAvailable: management.available(),
            managementEnabled: management.authority() !== null,
          }
        : {}),
    });
    void drainRestarts();
  });
  app.post("/api/installation/owner/daemon-automation/query", (_req, res) => {
    res.json(legacyAutomation());
  });
  app.post("/api/installation/owner/daemon-automation/change", (req, res) => {
    const change = DaemonAutomationChangeSchema.parse(req.body);
    const executorReady = supportsAutomaticMaintenance(executor);
    if (change.enabled && !executorReady) {
      throw new RestartRequestError(
        "Update the coordinator before enabling automatic daemon maintenance",
      );
    }
    daemonAutomation.change(change);
    coordinatorRequests?.revokeAutomatic();
    restarts.refreshApprovalPolicy();
    res.json(legacyAutomation());
    void drainRestarts();
  });
  app.post("/api/installation/owner/dev-repair/query", (_req, res) => {
    res.json({
      available: Boolean(updates["container-daemon"] && updates.host),
      preparingIds: restarts
        .list()
        .filter((job) => job.status === "pending" && job.devRepairs?.at(-1)?.status === "preparing")
        .map((job) => job.id),
    });
  });
  // Host agents prepare the same repair under the full maintenance grant. Preparation restarts
  // nothing; the repaired Dev restart then follows the delegated restart queue.
  app.post(
    "/api/installation/dev-repair/prepare",
    authenticateUpdate,
    requireHostAgent,
    (req, res, next) => {
      const input = z
        .strictObject({
          id: z.string().uuid(),
          revision: z.string().uuid(),
          requester: z.string().min(1).max(256).optional(),
        })
        .parse(req.body);
      void agentActions
        .run("request-dev-repair", input.requester, async () => {
          const job = restarts.requestDevRepair(input.id, input.revision, true);
          return { result: job, detail: `Started Dev repair preparation for restart ${job.id}.` };
        })
        .then(({ result }) => {
          void restarts
            .prepareBatches()
            .catch((error) => logger.error({ err: error }, "Dev repair preparation failed"));
          return res.status(202).json({ id: result.id, revision: result.revision });
        }, next);
    },
  );
  app.post("/api/installation/owner/dev-repair/prepare", (req, res) => {
    const input = z
      .strictObject({ id: z.string().uuid(), revision: z.string().uuid() })
      .parse(req.body);
    const job = restarts.requestDevRepair(input.id, input.revision);
    // Durable capture is visible before asynchronous object preparation starts.
    res.status(202).json({ id: job.id, revision: job.revision });
    void restarts
      .prepareBatches()
      .catch((error) => logger.error({ err: error }, "Dev repair preparation failed"));
  });
  app.post("/api/installation/owner/restarts/impact", (_req, res, next) => {
    void restarts.impacts().then((impacts) => res.json(impacts), next);
  });
  app.post("/api/installation/owner/restarts/query", (req, res) => {
    const delegation = requestedDelegation(config.stateDir, req.query.delegatedRequests === "1");
    const operationProgress = req.query.operationProgress === "1";
    res.json(
      restarts
        .list()
        .map((job) => ({
          job,
          reply: withDelegation(
            restartReply(
              job,
              req.query.idleRestarts === "1",
              req.query.gracefulRestarts === "1",
              req.query.sourceUpdates === "1",
              req.query.sourceBatches === "1",
              req.query.containerSourceUpdates === "1",
              req.query.supervisorMaintenance === "1",
              req.query.hostAutomaticRestarts === "1",
              req.query.factoryRuntimeAdoption === "1",
              req.query.requireOwnerApproval === "1",
              req.query.engineRestart === "1",
              req.query.hostLauncherUpdate === "1",
              req.query.engineRecovery === "1",
              req.query.bootEntrySwitch === "1",
            ),
            job,
            delegation,
          ),
        }))
        .map(({ job, reply }) =>
          withOperationProgress(
            withHoldStop(
              withHoldDeadline(
                reply,
                restarts.holdDeadlineExceeded(reply.id),
                req.query.restartHoldDeadline === "1",
              ),
              restarts.holdStopsAt(job),
              req.query.holdStopsAt === "1",
            ),
            job,
            restarts,
            operationProgress,
          ),
        ),
    );
    void restarts
      .refreshImpacts()
      .catch((error) => logger.error({ err: error }, "Restart impact refresh failed"));
  });
  app.post("/api/installation/owner/restarts", (req, res) =>
    res
      .status(201)
      .json(
        restartReply(
          restarts.request(RestartRequestSchema.parse(req.body), "owner"),
          req.query.idleRestarts === "1",
          req.query.gracefulRestarts === "1",
        ),
      ),
  );
  app.post("/api/installation/owner/restarts/:id/decision", (req, res) => {
    const decision = RestartDecisionSchema.parse(req.body);
    const reviewed = restarts.list().find((item) => item.id === req.params.id);
    if (
      reviewed?.target === "container-daemon" &&
      (reviewed.update || reviewed.sourceBatch) &&
      req.query.containerSourceUpdates !== "1" &&
      decision.decision !== "reject" &&
      decision.decision !== "cancel"
    )
      throw new RestartRequestError(
        "Reload Vorteo to review Dev source installation before approval",
      );
    if (
      reviewed?.sourceBatch &&
      req.query.sourceBatches !== "1" &&
      decision.decision !== "reject" &&
      decision.decision !== "cancel"
    )
      throw new RestartRequestError(
        "Reload Vorteo to review all source contributions before approval",
      );
    const job = restarts.decide(
      req.params.id,
      decision.revision,
      decision.decision,
      decision.updateSha256,
      decision.supervisorPlanSha256,
      decision.factoryRuntimePlanSha256,
      decision.engineRestartPlanSha256,
      decision.hostLauncherPlanSha256,
      decision.engineRecoveryPlanSha256,
      decision.bootEntrySwitchPlanSha256,
    );
    res.json(
      withDelegation(
        restartReply(
          job,
          req.query.idleRestarts === "1",
          req.query.gracefulRestarts === "1",
          req.query.sourceUpdates === "1",
          req.query.sourceBatches === "1",
          req.query.containerSourceUpdates === "1",
          req.query.supervisorMaintenance === "1",
          req.query.hostAutomaticRestarts === "1",
          req.query.factoryRuntimeAdoption === "1",
          req.query.requireOwnerApproval === "1",
          req.query.engineRestart === "1",
          req.query.hostLauncherUpdate === "1",
          req.query.engineRecovery === "1",
          req.query.bootEntrySwitch === "1",
        ),
        job,
        requestedDelegation(config.stateDir, req.query.delegatedRequests === "1"),
      ),
    );
    void restarts
      .drain()
      .catch((error) => logger.error({ err: error }, "Installation restart journal failed"));
  });
  app.post("/api/installation/owner/snapshots/query", (_req, res) =>
    res.json(requireReleaseRuntime().snapshotList()),
  );
  app.post("/api/installation/owner/snapshots", (_req, res, next) => {
    void requireReleaseRuntime()
      .takeSnapshot()
      .then((snapshot) => res.status(201).json(snapshot), next);
  });
  // Host agents take the same safety snapshot under the full maintenance grant. It is a
  // non-disruptive copy, so it runs at once and leaves a receipt in Installation controls.
  app.post(
    "/api/installation/snapshots",
    authenticateUpdate,
    requireHostAgent,
    (req, res, next) => {
      const { requester } = AgentActionRequestSchema.parse(req.body ?? {});
      void agentActions
        .run("request-snapshot", requester, async () => {
          // Never prunes: an agent's snapshot never removes an existing rollback point.
          const snapshot = await requireReleaseRuntime().takeSnapshot({ prune: false });
          return { result: snapshot, detail: `Took safety snapshot ${snapshot.id}.` };
        })
        .then(({ result, receipt }) => res.status(201).json({ snapshot: result, receipt }), next);
    },
  );
  app.post("/api/installation/owner/agent-actions/query", (_req, res) =>
    res.json({ receipts: agentActions.list() }),
  );
  app.post("/api/installation/owner/snapshots/restore", (req, res, next) => {
    const request = SnapshotRestoreRequestSchema.parse(req.body);
    void requireReleaseRuntime()
      .restore(request)
      .then((status) => res.status(202).json(status), next);
  });
  app.post("/api/installation/owner/upgrades/query", (_req, res) =>
    res.json(requireReleaseRuntime().upgradeStatus()),
  );
  const requireUpgrades = () => {
    const upgrades = requireReleaseRuntime().upgrades;
    if (!upgrades) throw new RestartRequestError(requireReleaseRuntime().upgradeStatus().detail);
    return upgrades;
  };
  app.post("/api/installation/owner/upgrades", (req, res, next) => {
    const { release } = UpgradeRequestSchema.parse(req.body);
    void labRuntime.updates
      .active()
      .then((active) => {
        if (active)
          throw new RestartRequestError("Wait for the lab self-update to finish before upgrading.");
        return requireUpgrades().request(release);
      })
      .then((upgrade) => res.status(201).json(upgrade), next);
  });
  app.post("/api/installation/owner/upgrades/:id/decision", (req, res, next) => {
    const decision = UpgradeDecisionSchema.parse(req.body);
    if (decision.decision === "cancel-running") {
      // Cancel install ends the Host job and releases its hold before it answers.
      void requireUpgrades()
        .cancelRunning(req.params.id, "the owner")
        .then((upgrade) => {
          void drainRestarts();
          return res.json(upgrade);
        }, next);
      return;
    }
    res.json(requireUpgrades().decide(req.params.id, decision.revision, decision.decision));
    void drainRestarts();
  });
  app.post("/api/installation/owner/source-upgrades/query", (_req, res) =>
    res.json(requireReleaseRuntime().sourceUpgradeStatus()),
  );
  const requireSourceUpgrades = async () => {
    const blocker = await sourceUpgradeBlocker();
    if (blocker) throw new RestartRequestError(blocker);
    const sourceUpgrades = requireReleaseRuntime().sourceUpgrades;
    if (!sourceUpgrades) throw new RestartRequestError("Source upgrades are unavailable");
    return sourceUpgrades;
  };
  app.post("/api/installation/owner/source-upgrades", (req, res, next) => {
    const request = SourceUpgradeRequestSchema.parse(req.body);
    void requireSourceUpgrades()
      .then((sourceUpgrades) =>
        sourceUpgrades.request({ ...request, requestedBy: "Installation owner" }),
      )
      .then((upgrade) => res.status(201).json(upgrade), next);
  });
  // Builds requests the same source upgrade. The owner decides it in Installation controls, or
  // the full maintenance grant starts it after the cancellation window. Rollback stays owner-only.
  app.post(
    "/api/installation/source-upgrades",
    authenticateUpdate,
    requireHostAgent,
    (req, res, next) => {
      const { requester, ...body } = (req.body ?? {}) as Record<string, unknown>;
      const request = SourceUpgradeRequestSchema.parse(body);
      const label = AgentActionRequestSchema.parse({ requester }).requester;
      void requireSourceUpgrades()
        .then((sourceUpgrades) =>
          sourceUpgrades.request({
            ...request,
            requestedBy: label ? `Host agent ${label}` : "Host agent",
            hostAgent: true,
          }),
        )
        .then((upgrade) => res.status(201).json(upgrade), next);
    },
  );
  app.get(
    "/api/installation/source-upgrades/:id",
    authenticateUpdate,
    requireHostAgent,
    (req, res) => {
      const id = z.string().uuid().parse(req.params.id);
      const upgrade = requireReleaseRuntime()
        .sourceUpgrades?.list()
        .find((job) => job.id === id);
      if (!upgrade) {
        res.sendStatus(404);
        return;
      }
      res.json(upgrade);
    },
  );
  app.post("/api/installation/owner/source-upgrades/rollback", (req, res, next) => {
    const { upgradeId } = SourceUpgradeRollbackRequestSchema.parse(req.body);
    void requireSourceUpgrades()
      .then((sourceUpgrades) => sourceUpgrades.requestRollback(upgradeId, "Installation owner"))
      .then((upgrade) => res.status(201).json(upgrade), next);
  });
  app.post("/api/installation/owner/source-upgrades/:id/decision", (req, res, next) => {
    const decision = SourceUpgradeDecisionSchema.parse(req.body);
    const id = z.string().uuid().parse(req.params.id);
    const approving = decision.decision === "approve" || decision.decision === "approve-after-work";
    // Rejecting or cancelling never needs the checks that approval repeats.
    void (
      approving ? requireSourceUpgrades() : Promise.resolve(requireReleaseRuntime().sourceUpgrades)
    )
      .then((sourceUpgrades) => {
        if (!sourceUpgrades) throw new RestartRequestError("Source upgrades are unavailable");
        if (decision.decision === "cancel-running")
          return sourceUpgrades.cancelRunning(id, "the owner");
        return sourceUpgrades.decide(id, decision.revision, decision.decision);
      })
      .then((upgrade) => {
        void drainRestarts();
        return res.json(upgrade);
      }, next);
  });
  app.post("/api/installation/owner/coordinator-follow/query", (_req, res) =>
    res.json(requireReleaseRuntime().coordinatorFollow.status()),
  );
  // Lab self-updates also replace the coordinator release; one replacement runs at a time.
  const refuseDuringLabUpdate = async () => {
    if (await labRuntime.updates.active())
      throw new RestartRequestError(
        "Wait for the lab self-update to finish before updating the coordinator.",
      );
  };
  app.post("/api/installation/owner/coordinator-follow", (req, res, next) => {
    const request = CoordinatorFollowRequestSchema.parse(req.body);
    void refuseDuringLabUpdate()
      .then(() => requireReleaseRuntime().coordinatorFollow.request(request.next))
      .then((job) => res.status(201).json(job), next);
  });
  // Host agents (Builds) request the same coordinator update. The owner decides it in
  // Installation controls, or the full maintenance grant approves it after the cancellation window.
  app.post(
    "/api/installation/coordinator-follow",
    authenticateUpdate,
    requireHostAgent,
    (req, res, next) => {
      const request = CoordinatorFollowAgentRequestSchema.parse(req.body);
      void refuseDuringLabUpdate()
        .then(() =>
          requireReleaseRuntime().coordinatorFollow.request(request.next, {
            requestedBy: "host-agent",
            requester: request.requester,
          }),
        )
        .then((job) => {
          void drainRestarts();
          return res.status(201).json(job);
        }, next);
    },
  );
  app.get(
    "/api/installation/coordinator-follow/:id",
    authenticateUpdate,
    requireHostAgent,
    (req, res) => {
      const job = requireReleaseRuntime().coordinatorFollow.job(
        z.string().uuid().parse(req.params.id),
      );
      if (!job) {
        res.sendStatus(404);
        return;
      }
      res.json(job);
    },
  );
  app.post("/api/installation/owner/coordinator-follow/:id/decision", (req, res, next) => {
    const decision = CoordinatorFollowDecisionSchema.parse(req.body);
    void (decision.decision === "approve" ? refuseDuringLabUpdate() : Promise.resolve())
      .then(() =>
        requireReleaseRuntime().coordinatorFollow.decide(
          req.params.id,
          decision.revision,
          decision.decision,
        ),
      )
      .then((job) => {
        void drainRestarts();
        return res.json(job);
      }, next);
  });
  app.post("/api/installation/owner/coordinator-settings/query", (_req, res) =>
    res.json(coordinatorSettings.status()),
  );
  app.post("/api/installation/owner/coordinator-settings/:id/decision", (req, res, next) => {
    const decision = CoordinatorSettingsDecisionSchema.parse(req.body);
    const id = z.string().uuid().parse(req.params.id);
    void (decision.decision === "approve" ? refuseDuringLabUpdate() : Promise.resolve())
      .then(() => {
        const { follow } = decision;
        const client = { reviewedFields: decision.reviewedFields === true };
        if (decision.decision !== "approve" || !follow)
          return coordinatorSettings.decide(id, decision.revision, decision.decision, client);
        // One owner decision: the coordinator update first, then these settings on it.
        return coordinatorSettings.approveWithFollow(
          id,
          decision.revision,
          () =>
            requireReleaseRuntime().coordinatorFollow.decide(follow.id, follow.revision, "approve"),
          client,
        );
      })
      .then((job) => {
        void drainRestarts();
        return res.json(job);
      }, next);
  });
  const requireUpdates = () => {
    const releaseUpdates = requireReleaseRuntime().updates;
    if (!releaseUpdates)
      throw new RestartRequestError(requireReleaseRuntime().upgradeStatus().detail);
    return releaseUpdates;
  };
  // The status after a check; an upgrade the check approved advances at once.
  const statusAfterCheck = async () => {
    await requireUpdates().checkAgain();
    void drainRestarts();
    return requireReleaseRuntime().upgradeStatus();
  };
  // The owner's update policy. A changed policy runs a check at once, so switching channel
  // or mode offers or approves the matching release without waiting for the hourly check.
  app.post("/api/installation/owner/update-policy", (req, res, next) => {
    const change = UpdatePolicyChangeSchema.parse(req.body);
    void requireUpdates()
      .changePolicy(change)
      .then(statusAfterCheck)
      .then((status) => res.json(status), next);
  });
  app.post("/api/installation/owner/update-check", (_req, res, next) => {
    void statusAfterCheck().then((status) => res.json(status), next);
  });
  // Read-only for agents: the Mechanic reports stale offers and Builds plans drains from it.
  app.get("/api/installation/update-status", authenticateUpdate, (_req, res) => {
    res.json({
      ...requireUpdates().agentStatus(),
      ...(releaseRuntime
        ? {
            current: releaseRuntime.upgradeStatus().current,
            coordinatorFollow: releaseRuntime.coordinatorFollow.agentStatus(),
          }
        : {}),
      coordinatorSettings: coordinatorSettings.status(),
    });
  });
  // Only the canonical origin's boot page links to the private recovery origin; the recovery
  // and local origins are already the way around the canonical gateway.
  const recoveryLink = (origin: string) =>
    config.recoveryOrigin && origin === config.public.origin
      ? { recoveryOrigin: config.recoveryOrigin }
      : {};
  // Once Dev is retired, `effectiveInstallationConfig` projects `config.public.environments`
  // to Host-only. Expose the retired container's serverId beside the strict descriptor so every
  // client browser can drop stale saved profiles even if it missed the pre-retirement window.
  const retiredEnvironment = (): { retiredEnvironmentId?: string } => {
    try {
      const retiredId = readDevEnvironmentRecord(
        config.stateDir,
        config.public.installationId,
      )?.environmentId;
      if (
        !retiredId ||
        config.public.environments.some(
          (entry) => entry.kind === "host" && entry.serverId === retiredId,
        )
      )
        return {};
      return { retiredEnvironmentId: retiredId };
    } catch {
      return {};
    }
  };
  const webUi = (origin: string, local = false) =>
    createWebUiMiddleware({
      enabled: true,
      distDir: config.webDistDir,
      label: "Vorteo",
      logger,
      installation: () => ({
        ...config.public,
        name: installationName.read(),
        origin,
        environments: local ? localInstallationEnvironments(config) : config.public.environments,
        profileSharing: true,
        idleRestarts: Boolean(executor.inspect && executor.restartWhenIdle),
        gracefulRestarts: Boolean(executor.holdCurrentTurns && executor.releaseCurrentTurns),
        ...(local ? {} : recoveryLink(origin)),
        ...retiredEnvironment(),
      }),
    });
  const canonicalWebUi = webUi(config.public.origin);
  /** The interface config Live dev presents on `origin`. */
  const liveDevConfigFor = (origin: string) => () => ({
    ...config.public,
    name: installationName.read(),
    origin,
    environments: config.public.environments,
    profileSharing: true,
    idleRestarts: Boolean(executor.inspect && executor.restartWhenIdle),
    gracefulRestarts: Boolean(executor.holdCurrentTurns && executor.releaseCurrentTurns),
    ...recoveryLink(origin),
    ...retiredEnvironment(),
  });
  const liveDevWebUi = liveDev.middleware(liveDevConfigFor(config.public.origin));
  const recoveryWebUi = config.recoveryOrigin ? webUi(config.recoveryOrigin) : canonicalWebUi;
  // The custom domain follows Live dev too, presenting its own origin to the interface.
  // `?interface=safe` on either address still serves the published interface. A nested
  // function keeps this branch out of createInstallationServer's complexity budget.
  const recoveryLiveDevWebUi = () => {
    const origin = config.recoveryOrigin;
    return origin ? liveDev.middleware(liveDevConfigFor(origin), origin) : null;
  };
  const recoveryLiveWebUi = recoveryLiveDevWebUi();
  const localWebUi = new Map<string, ReturnType<typeof webUi>>();
  const prepareLocalLabIndicator = (req: Request, res: Response, origin: string) => {
    if (
      !liveDev.isLiveMode() ||
      (req.method !== "GET" && req.method !== "HEAD") ||
      req.path.startsWith("/api/") ||
      req.path === "/api" ||
      /\.[a-z0-9]+$/i.test(req.path) ||
      !(req.headers.accept ?? "").includes("text/html")
    ) {
      return;
    }
    if (!sessions.expiresAt(sessionToken(req), origin)) return;
    renewOwnerCookie(req, res);
    res.locals[INJECTED_BODY_HTML] = liveDevIndicatorHtml("local", null, {
      httpsOrigin: config.public.origin,
    });
  };
  app.use((req, res, next) => {
    const origin = localOrigin(req);
    if (origin) {
      let middleware = localWebUi.get(origin);
      if (!middleware) {
        middleware = webUi(origin, true);
        localWebUi.set(origin, middleware);
      }
      prepareLocalLabIndicator(req, res, origin);
      middleware(req, res, next);
      return;
    }
    if (isRecoveryRequest(req)) {
      if (recoveryLiveWebUi) recoveryLiveWebUi(req, res, () => recoveryWebUi(req, res, next));
      else recoveryWebUi(req, res, next);
      return;
    }
    // Local origins always serve the static interface, and `?interface=safe` does on every
    // origin, so a broken live edit can never take every route to Installation controls.
    liveDevWebUi(req, res, () => canonicalWebUi(req, res, next));
  });
  app.use((error: unknown, _req: Request, res: Response, _next: NextFunction) => {
    if (error instanceof z.ZodError) {
      res.status(400).json({ error: "Invalid request" });
      return;
    }
    if (error instanceof ProviderPreferencesValidationError) {
      res.status(400).json({ error: error.message, reference: error.reference });
      return;
    }
    if (error instanceof InstructionRequestError || error instanceof HealthDismissalError) {
      res.status(error.status).json({ error: error.message });
      return;
    }
    if (error instanceof CustomDomainConflict || error instanceof CustomDomainUnavailable) {
      res.status(409).json({ error: error.message });
      return;
    }
    if (
      error instanceof DevEnvironmentConflict ||
      error instanceof LiveDevStateError ||
      error instanceof LiveDevUnavailable ||
      error instanceof InstallationTypeStateError
    ) {
      res.status(409).json({ error: error.message });
      return;
    }
    if (error instanceof BrokerDeploymentPersistenceUncertain) {
      // Additive HTTP error details; legacy clients retain the error string.
      res.status(503).json({
        error: error.message,
        code: error.code,
        outcome: error.outcome,
        requestId: error.requestId,
        preparationReason: error.preparationReason,
        persistenceReason: error.persistenceReason,
      });
      return;
    }
    // Dev answered with a cause the owner can act on; relay it instead of a bare 500.
    if (error instanceof ContainerAdmissionRefused) {
      res.status(502).json({ error: error.message });
      return;
    }
    const refusal = refusedSaveBody(error);
    if (refusal) {
      res.status(refusal.status).json(refusal.body);
      return;
    }
    if (
      error instanceof InstallationSettingsConflict ||
      error instanceof InstallationSettingsNotInitialized
    ) {
      res.status(409).json({ error: error.message });
      return;
    }
    if (
      error instanceof ProfileSharingConflict ||
      error instanceof RestartRequestError ||
      error instanceof BrokerDeploymentRefused ||
      error instanceof BootstrapRequestConflict
    ) {
      res.status(409).json({ error: error.message });
      return;
    }
    logger.error({ err: error }, "Installation request failed");
    res.status(500).json({ error: "Installation request failed" });
  });
  return Object.assign(app, {
    drainRestarts,
    /** Runs the release update check, then advances an upgrade it approved automatically. */
    checkReleases: async () => {
      if (!releaseRuntime?.updates) return;
      await releaseRuntime.updates.check();
      void drainRestarts();
    },
    /** Fast Refresh socket for live dev mode; true when handled. */
    handleLiveDevUpgrade: liveDev.upgrade,
    stopLiveDev: liveDev.stop,
    operationalQueueSummary: () => restarts.operationalSummary(),
    setOperationalActivitySink: restarts.setOperationalActivitySink.bind(restarts),
    assertRegistrationReadiness: standingRuntime.assertRegistrationReadiness,
    registrationReadiness: standingRuntime.registrationReadiness,
  });
}

interface BootAttentionRecord {
  id: string;
  status: string;
  stage?: string;
  createdAt?: string;
  target?: string;
  operation?: string;
  resolvedBy?: { requestId: string };
}

interface AttentionQueue {
  records: readonly BootAttentionRecord[];
  dismissedIds: ReadonlySet<string>;
  targetKey: (record: BootAttentionRecord) => string | null;
}

function recordListHasAttention({ records, dismissedIds, targetKey }: AttentionQueue): boolean {
  for (const record of records) {
    if (
      record.stage === "recovery_required" ||
      record.status === "pending" ||
      record.status === "approved" ||
      record.status === "running"
    ) {
      return true;
    }
    if (record.status !== "failed") continue;
    if (record.stage === "recovered" || record.resolvedBy || dismissedIds.has(record.id)) {
      continue;
    }
    const createdAt = record.createdAt ? Date.parse(record.createdAt) : Number.NaN;
    const key = targetKey(record);
    const superseded =
      !Number.isNaN(createdAt) &&
      key !== null &&
      records.some((other) => {
        if (other === record || other.status !== "succeeded") return false;
        const otherAt = other.createdAt ? Date.parse(other.createdAt) : Number.NaN;
        return !Number.isNaN(otherAt) && otherAt > createdAt && targetKey(other) === key;
      });
    if (!superseded) return true;
  }
  return false;
}

function sessionHostFailureResolved(
  job: Pick<BootAttentionRecord, "status" | "operation" | "createdAt">,
  status: SessionHostStatus | null | undefined,
): boolean {
  const detail = status?.detail;
  if (
    job.status !== "failed" ||
    job.operation !== "session-host-install" ||
    !status ||
    !detail ||
    !job.createdAt
  ) {
    return false;
  }
  return (
    Date.parse(detail.observedAt) > Date.parse(job.createdAt) &&
    status.installed &&
    detail.plist === "matching" &&
    detail.loaded &&
    detail.pid !== null &&
    detail.host?.pid === detail.pid
  );
}

type DismissalKey = Pick<HealthDismissal, "queue" | "id">;

interface InstructionRequestAttention {
  status: string;
  baseRevision: number;
  stale?: boolean;
}

export interface BootAttentionInput {
  dismissals: readonly DismissalKey[];
  restarts: readonly BootAttentionRecord[];
  helpers: readonly BootAttentionRecord[];
  brokers: readonly BootAttentionRecord[];
  monitors: readonly BootAttentionRecord[];
  services: readonly BootAttentionRecord[];
  sessionHosts: readonly BootAttentionRecord[];
  sessionHostStatus?: SessionHostStatus | null;
  instructionRequests: {
    revision: number;
    requests: readonly InstructionRequestAttention[];
  };
}

function hasFailedSessionHostInstall(
  sessionHosts: readonly BootAttentionRecord[],
  dismissals: readonly DismissalKey[],
): boolean {
  const dismissedIds = new Set(
    dismissals.filter((entry) => entry.queue === "session-host").map((entry) => entry.id),
  );
  return sessionHosts.some(
    (job) =>
      job.status === "failed" &&
      job.operation === "session-host-install" &&
      !job.resolvedBy &&
      !dismissedIds.has(job.id),
  );
}

export function computeBootAttention(input: BootAttentionInput): boolean {
  const dismissedByQueue = new Map<string, Set<string>>();
  for (const entry of input.dismissals) {
    let set = dismissedByQueue.get(entry.queue);
    if (!set) {
      set = new Set();
      dismissedByQueue.set(entry.queue, set);
    }
    set.add(entry.id);
  }
  const dismissed = (queue: HealthDismissalQueue): ReadonlySet<string> =>
    dismissedByQueue.get(queue) ?? new Set();
  const byTarget = (record: BootAttentionRecord) => record.target ?? null;
  const byTargetAndOp = (record: BootAttentionRecord) =>
    record.target && record.operation ? `${record.target}:${record.operation}` : null;

  if (
    recordListHasAttention({
      records: input.restarts,
      dismissedIds: dismissed("restart"),
      targetKey: byTarget,
    })
  )
    return true;
  if (
    recordListHasAttention({
      records: input.helpers,
      dismissedIds: dismissed("native-helper"),
      targetKey: byTarget,
    })
  )
    return true;
  if (
    recordListHasAttention({
      records: input.brokers,
      dismissedIds: dismissed("preview-broker"),
      targetKey: byTarget,
    })
  )
    return true;
  if (
    recordListHasAttention({
      records: input.monitors,
      dismissedIds: dismissed("preview-monitor"),
      targetKey: byTarget,
    })
  )
    return true;
  if (
    recordListHasAttention({
      records: input.services,
      dismissedIds: dismissed("maintenance-service"),
      targetKey: byTarget,
    })
  ) {
    return true;
  }
  const unresolvedSessionHosts = input.sessionHosts.filter(
    (job) => !sessionHostFailureResolved(job, input.sessionHostStatus),
  );
  if (
    recordListHasAttention({
      records: unresolvedSessionHosts,
      dismissedIds: dismissed("session-host"),
      targetKey: byTargetAndOp,
    })
  ) {
    return true;
  }
  return input.instructionRequests.requests.some((request) => {
    if (request.status !== "pending") return false;
    const stale =
      typeof request.stale === "boolean"
        ? request.stale
        : request.baseRevision !== input.instructionRequests.revision;
    return !stale;
  });
}
