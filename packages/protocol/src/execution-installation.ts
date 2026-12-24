import { z } from "zod";
import { ProfileLibrarySchema } from "./agent-profile.js";
import {
  StandingInterruptionSchema,
  CooperativeDrainPreparationSchema,
} from "./maintenance-interruption.js";
import {
  ProviderPreferencesSchema,
  SharedProviderPreferencesSchema,
} from "./provider-preferences.js";

export const ExecutionEnvironmentKindSchema = z.enum(["container", "host"]);
export type ExecutionEnvironmentKind = z.infer<typeof ExecutionEnvironmentKindSchema>;

export const FactoryRuntimeAdoptionConfigurationSchema = z.strictObject({
  node: z.string().startsWith("/"),
  script: z.string().startsWith("/"),
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
});

const ContainerIdSchema = z.string().regex(/^[a-f0-9]{64}$/);

/** Factory's read-only lock acceptance script, pinned by path and digest. */
export const FactoryVerifyConfigurationSchema = z.strictObject({
  script: z.string().startsWith("/"),
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
  lockInode: z.number().int().positive(),
  ownerMode: z.enum(["paused", "running"]),
});
export type FactoryVerifyConfiguration = z.infer<typeof FactoryVerifyConfigurationSchema>;

/**
 * Operator-prepared plan for a tracked Docker Desktop restart under Dev. Every
 * container is pinned by full ID and must come back under that same ID.
 */
export const EngineRestartConfigurationSchema = z.strictObject({
  docker: z.string().startsWith("/"),
  /** Docker socket path, without a `unix://` prefix. */
  socket: z.string().startsWith("/"),
  containers: z.strictObject({
    dev: ContainerIdSchema,
    gatewayTailscale: ContainerIdSchema,
    gatewayCaddy: ContainerIdSchema,
  }),
  /** Factory's read-only lock acceptance check, run before and after the restart. */
  factoryVerify: FactoryVerifyConfigurationSchema.optional(),
  /** Bound on the engine restart and readiness checks. */
  deadlineSeconds: z.number().int().min(60).max(1800).optional(),
});
export type EngineRestartConfiguration = z.infer<typeof EngineRestartConfigurationSchema>;

/** Separately reviewed emergency scope. The retained baseline is evidence from a
 * healthy boot, not a claim that unavailable work is currently idle. */
export const EngineRecoveryConfigurationSchema = EngineRestartConfigurationSchema.extend({
  dockerSha256: z.string().regex(/^[a-f0-9]{64}$/),
  /** Combined engine command budget; leaves 180 s for native daemon verification and receipts. */
  deadlineSeconds: z.number().int().min(60).max(420),
  factoryVerify: FactoryVerifyConfigurationSchema.extend({ ownerMode: z.literal("paused") }),
  baseline: z.strictObject({
    observedAt: z.string().datetime(),
    evidenceSha256: z.string().regex(/^[a-f0-9]{64}$/),
    startedAt: z.strictObject({
      dev: z.string().datetime(),
      gatewayTailscale: z.string().datetime(),
      gatewayCaddy: z.string().datetime(),
    }),
    factory: z.strictObject({
      epoch: z.number().int().nonnegative(),
      supervisorPid: z.number().int().positive(),
      ownerMode: z.literal("paused"),
      ownerSequence: z.number().int().nonnegative(),
      custodyCount: z.number().int().nonnegative(),
      custodyDigest: z.string().regex(/^[a-f0-9]{64}$/),
      // COMPAT(bootEntrySwitch): added 2026-11-04; absent means Dev booted through the launcher.
      bootForm: z.enum(["launcher", "plain"]).optional(),
    }),
  }),
});
export type EngineRecoveryConfiguration = z.infer<typeof EngineRecoveryConfigurationSchema>;

/** An already provisioned private HTTPS route to the native coordinator. */
export const RecoveryOriginSchema = z.url().refine((value) => {
  const url = new URL(value);
  return url.protocol === "https:" && url.origin === value;
}, "Recovery origin must be an exact HTTPS origin");

/** Factory's check around Dev source updates: before the first effect and after the new worker. */
export const FactoryGateConfigurationSchema = z.strictObject({
  docker: z.string().startsWith("/"),
  /** Docker socket path, without a `unix://` prefix. */
  socket: z.string().startsWith("/"),
  container: ContainerIdSchema,
  verify: FactoryVerifyConfigurationSchema,
});
export type FactoryGateConfiguration = z.infer<typeof FactoryGateConfigurationSchema>;

/**
 * Operator-prepared Host launchd plist: the live one plus exactly the managed release
 * link and root, so worker-only restarts load the selected release.
 */
export const HostLauncherUpdateConfigurationSchema = z.strictObject({
  candidate: z.string().startsWith("/"),
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
});
export type HostLauncherUpdateConfiguration = z.infer<typeof HostLauncherUpdateConfigurationSchema>;

/** A protected Host Node script that repairs the Dev supervisor. The coordinator
 * runs the exact verified bytes once per approved tracked request. */
export const SupervisorMaintenanceConfigurationSchema = z.strictObject({
  node: z.string().startsWith("/"),
  script: z.string().startsWith("/"),
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
});
export type SupervisorMaintenanceConfiguration = z.infer<
  typeof SupervisorMaintenanceConfigurationSchema
>;
const Sha256Schema = z.string().regex(/^[a-f0-9]{64}$/);
const PinnedFileSchema = z.strictObject({ path: z.string().startsWith("/"), sha256: Sha256Schema });

/**
 * Operator-prepared switch of Dev's daemon boot entry (`/etc/paseo-server-entry` names the
 * module `node` runs at container start). One reviewed plan moves the pointer from the
 * current entry to the target entry and restarts Dev's supervisor program so the entry is
 * re-read. The same shape rolls back: a target that already exists in Dev (no `source`)
 * is selected again. Every file is pinned by digest; any difference refuses before effect.
 */
export const BootEntrySwitchConfigurationSchema = z.strictObject({
  docker: z.string().startsWith("/"),
  /** Docker socket path, without a `unix://` prefix. */
  socket: z.string().startsWith("/"),
  container: ContainerIdSchema,
  /** The pointer file and the entry it must name before the switch. */
  current: z.strictObject({
    pointer: PinnedFileSchema,
    entry: PinnedFileSchema,
  }),
  /**
   * The entry selected after the switch. With `source`, a pinned Host file is copied to
   * `path` (root-owned, 0644) first; without it, `path` must already hold `sha256`.
   */
  target: z.strictObject({
    path: z.string().startsWith("/"),
    sha256: Sha256Schema,
    source: z.string().startsWith("/").optional(),
  }),
  /** The node and supervisor entry the target execs; the new supervisor must run exactly these. */
  node: PinnedFileSchema,
  supervisorEntry: PinnedFileSchema,
  /** The supervisord program that runs the boot entry. */
  supervisor: z.strictObject({
    config: z.string().startsWith("/"),
    program: z.string().regex(/^[a-z][a-z0-9-]{0,31}$/),
  }),
  /** Which boot form Factory's check must report afterwards: no launcher, or the launcher. */
  expectBootForm: z.enum(["plain", "launcher"]),
  /**
   * Factory's read-only check (version 4 or later), run before and after; its boot form must
   * change as expected. Required: without it nothing proves the boot form changed, and the
   * coordinator's Factory gates must already pin the same script.
   */
  factoryVerify: FactoryVerifyConfigurationSchema,
  /** Bound on the supervisor restart and readiness checks. */
  deadlineSeconds: z.number().int().min(60).max(1800).optional(),
});
export type BootEntrySwitchConfiguration = z.infer<typeof BootEntrySwitchConfigurationSchema>;

export const InstallationEnvironmentSchema = z.strictObject({
  kind: ExecutionEnvironmentKindSchema,
  serverId: z.string().min(1),
  endpoint: z.string().min(1),
  useTls: z.boolean(),
});
export type InstallationEnvironment = z.infer<typeof InstallationEnvironmentSchema>;

/** An owner-chosen display name; the interface falls back to "Vorteo". */
export const InstallationNameSchema = z.string().trim().min(1).max(40);

// This descriptor comes from the installed UI origin, never from an agent daemon.
// Credentials are exchanged only after owner authentication, not in the HTML.
// A Host-only installation lists exactly one environment, the Host. An installation
// with a Dev container lists the Host and Dev; validateExecutionInstallation checks kinds.
export const ExecutionInstallationSchema = z.strictObject({
  version: z.literal(1),
  installationId: z.string().uuid(),
  name: InstallationNameSchema.optional(),
  profileSharing: z.boolean().optional(),
  idleRestarts: z.boolean().optional(),
  gracefulRestarts: z.boolean().optional(),
  origin: z.url(),
  environments: z.array(InstallationEnvironmentSchema).min(1).max(2),
});
export type ExecutionInstallation = z.infer<typeof ExecutionInstallationSchema>;

export const InstallationConnectionSchema = InstallationEnvironmentSchema.extend({
  password: z.string().min(1),
});
export const InstallationUnlockSchema = z.strictObject({
  installationId: z.string().uuid(),
  connections: z.array(InstallationConnectionSchema).min(1).max(2),
});
export type InstallationUnlock = z.infer<typeof InstallationUnlockSchema>;

export const RestartTargetSchema = z.enum(["host", "container-daemon"]);
/** Send only to coordinators advertising workerLaunch.available.
 * Hints are never retained authority or an executable launch specification. */
export const WorkerLaunchCauseHintSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("predecessor"), generation: z.string().uuid() }),
  z.strictObject({ kind: z.literal("startup"), registrationGeneration: z.string().uuid() }),
]);
export const WorkerLaunchCauseSchema = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("predecessor"),
    generation: z.string().uuid(),
    settlementSha256: z.string().regex(/^[a-f0-9]{64}$/),
  }),
  z.strictObject({
    kind: z.literal("startup"),
    registrationGeneration: z.string().uuid(),
    registrationSha256: z.string().regex(/^[a-f0-9]{64}$/),
  }),
]);
export const WorkerLaunchRequestSchema = z.strictObject({
  profileSha256: z.string().regex(/^[a-f0-9]{64}$/),
  supervisorPid: z.number().int().positive(),
  cause: WorkerLaunchCauseHintSchema,
});
export type WorkerLaunchRequest = z.infer<typeof WorkerLaunchRequestSchema>;

export const WorkerLaunchNativeIdentitySchema = z.strictObject({
  pid: z.number().int().positive(),
  parentPid: z.number().int().nonnegative(),
  uid: z.number().int().nonnegative(),
  bootId: z.string().min(1).max(200),
  // Linux start ticks. Mac birth timestamps require a different native verifier.
  startTicks: z.string().regex(/^[0-9]+$/),
});
export const WorkerLaunchBindingSchema = z.strictObject({
  requestId: z.string().uuid(),
  approvalRevision: z.string().uuid(),
  generation: z.string().uuid(),
  grantId: z.string().uuid(),
  grantRevision: z.string().uuid(),
  manifestSha256: z.string().regex(/^[a-f0-9]{64}$/),
  profileSha256: z.string().regex(/^[a-f0-9]{64}$/),
  targetIdentitySha256: z.string().regex(/^[a-f0-9]{64}$/),
  sourceCommit: z.string().regex(/^[a-f0-9]{40}$/),
  artifactSha256: z.string().regex(/^[a-f0-9]{64}$/),
  publicationSha256: z.string().regex(/^[a-f0-9]{64}$/),
  cause: WorkerLaunchCauseSchema,
  supervisor: WorkerLaunchNativeIdentitySchema,
});
export const WorkerLaunchVerifiedCauseSchema = WorkerLaunchBindingSchema.pick({
  supervisor: true,
  cause: true,
  profileSha256: true,
  targetIdentitySha256: true,
});
export type WorkerLaunchVerifiedCause = z.infer<typeof WorkerLaunchVerifiedCauseSchema>;
const workerLaunchRecord = {
  binding: WorkerLaunchBindingSchema,
  reservedAt: z.string().datetime(),
};
/** Controller-owned suboperation, never accepted as a requester payload. */
export const WorkerLaunchSchema = z.discriminatedUnion("phase", [
  z.strictObject({ ...workerLaunchRecord, phase: z.literal("reserved") }),
  z.strictObject({
    ...workerLaunchRecord,
    phase: z.literal("consumed"),
    consumedAt: z.string().datetime(),
  }),
  z.strictObject({
    ...workerLaunchRecord,
    phase: z.literal("uncertain"),
    consumedAt: z.string().datetime(),
  }),
  z.strictObject({
    ...workerLaunchRecord,
    phase: z.literal("settled"),
    consumedAt: z.string().datetime(),
    observedAt: z.string().datetime(),
    observationSha256: z.string().regex(/^[a-f0-9]{64}$/),
  }),
]);
export type WorkerLaunch = z.infer<typeof WorkerLaunchSchema>;
export type WorkerLaunchBinding = z.infer<typeof WorkerLaunchBindingSchema>;

export const RestartRequestSchema = z.strictObject({
  // COMPAT(requireOwnerApproval): optional in v311; project out for clients until 2027-04-11.
  requireOwnerApproval: z.boolean().optional(),
  workerLaunchRequest: WorkerLaunchRequestSchema.optional(),
  factoryRuntimeRecoveryOf: z.string().uuid().optional(),
  // COMPAT(factoryRuntimeAdoption): optional in v285; remove legacy projection after 2027-04-10.
  factoryRuntimePlanSha256: z
    .string()
    .regex(/^[a-f0-9]{64}$/)
    .optional(),
  // COMPAT(supervisorMaintenance): optional exact-plan binding; old approvals cannot authorize it.
  supervisorPlanSha256: z
    .string()
    .regex(/^[a-f0-9]{64}$/)
    .optional(),
  // COMPAT(engineRestart): optional exact-plan binding for a Docker engine restart under Dev.
  // Projected out for clients that do not negotiate it; their approvals cannot authorize it.
  // COMPAT(engineRecovery): added 2026-10-28; project out until client floor supports recovery review.
  engineRecoveryPlanSha256: z
    .string()
    .regex(/^[a-f0-9]{64}$/)
    .optional(),
  engineRestartPlanSha256: z
    .string()
    .regex(/^[a-f0-9]{64}$/)
    .optional(),
  // COMPAT(hostLauncherUpdate): optional exact-plan binding for the one-time Host launcher update.
  // Projected out for clients that do not negotiate it; their approvals cannot authorize it.
  hostLauncherPlanSha256: z
    .string()
    .regex(/^[a-f0-9]{64}$/)
    .optional(),
  // COMPAT(bootEntrySwitch): added 2026-11-04; optional exact-plan binding for the Dev boot-entry
  // switch. Projected out for clients that do not negotiate it; their approvals cannot authorize it.
  bootEntrySwitchPlanSha256: z
    .string()
    .regex(/^[a-f0-9]{64}$/)
    .optional(),
  target: RestartTargetSchema,
  reason: z.string().trim().min(1).max(2000),
  requester: z.string().trim().min(1).max(200).optional(),
});
export type RestartRequest = z.infer<typeof RestartRequestSchema>;

export const RestartSummarySchema = z.object({
  serviceMaintenance: z
    .object({
      requested: z.number().int().nonnegative(),
      queued: z.number().int().nonnegative(),
      unverified: z.number().int().nonnegative(),
      attention: z.number().int().nonnegative(),
    })
    .optional(),
  // COMPAT(previewMonitorMaintenance): older clients ignore distinct monitor counts.
  previewBrokerDeployment: z
    .object({
      requested: z.number().int().nonnegative(),
      queued: z.number().int().nonnegative(),
      running: z.number().int().nonnegative(),
      recovery: z.number().int().nonnegative(),
    })
    .optional(),
  previewBroker: z
    .object({
      requested: z.number().int().nonnegative(),
      queued: z.number().int().nonnegative(),
      running: z.number().int().nonnegative(),
      recovery: z.number().int().nonnegative(),
    })
    .optional(),
  previewMonitor: z
    .object({
      requested: z.number().int().nonnegative(),
      queued: z.number().int().nonnegative(),
      running: z.number().int().nonnegative(),
      recovery: z.number().int().nonnegative(),
    })
    .optional(),
  // COMPAT(nativeHelperMaintenance): older clients ignore helper-only counts.
  nativeHelper: z
    .object({
      requested: z.number().int().nonnegative(),
      queued: z.number().int().nonnegative(),
      running: z.number().int().nonnegative(),
      recovery: z.number().int().nonnegative(),
    })
    .optional(),
  // Session host job counts. Optional, so older clients still parse the summary.
  sessionHost: z
    .object({
      requested: z.number().int().nonnegative(),
      queued: z.number().int().nonnegative(),
      running: z.number().int().nonnegative(),
    })
    .optional(),
  requested: z.number().int().nonnegative(),
  queued: z.number().int().nonnegative(),
  running: z.number().int().nonnegative(),
});
export type RestartSummary = z.infer<typeof RestartSummarySchema>;

export const RestartImpactSchema = z.object({
  target: RestartTargetSchema,
  checkedAt: z.string().datetime(),
  agents: z.array(
    z.object({
      id: z.string(),
      title: z.string(),
      status: z.string(),
      // COMPAT(operationProgress): optional, so older daemons and clients simply omit them.
      /** When the agent's current turn started, as its daemon reports it. */
      turnStartedAt: z.string().datetime().optional(),
      /** When the coordinator first saw this agent holding this job. Reply-only. */
      waitingSince: z.string().datetime().optional(),
    }),
  ),
  pendingStarts: z.number().int().nonnegative(),
  idleRestartSupported: z.boolean(),
  gracefulRestartSupported: z.boolean().optional(),
  restartDrainObservationSupported: z.boolean().optional(),
  restartDrainId: z.string().uuid().nullable().optional(),
  workerInstanceId: z.string().uuid().optional(),
  workerPid: z.number().int().positive().optional(),
  heldIdleRestartSupported: z.boolean().optional(),
  error: z.string().nullable(),
});
export type RestartImpact = z.infer<typeof RestartImpactSchema>;

export const SourceUpdateSchema = z.strictObject({
  sourceCommit: z.string().regex(/^[a-f0-9]{40}$/),
  baseCommit: z.string().regex(/^[a-f0-9]{40}$/),
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
  bytes: z
    .number()
    .int()
    .positive()
    .max(128 * 1024 * 1024),
});
export type SourceUpdate = z.infer<typeof SourceUpdateSchema>;

// COMPAT(sourceBatches): opt-in metadata; old strict clients receive legacy job fields only.
export const SourceContributionSchema = z.strictObject({
  requireOwnerApproval: z.boolean().optional(),
  id: z.string().uuid(),
  update: SourceUpdateSchema,
  reason: z.string(),
  requester: z.string().optional(),
  requestedBy: z.enum(["owner", "host-agent", "container-agent"]),
  createdAt: z.string().datetime(),
  replaces: z.string().uuid().optional(),
  supersededBy: z.string().uuid().optional(),
  status: z.enum(["queued", "included", "conflict", "invalid", "superseded"]),
  detail: z.string(),
});
export type SourceContribution = z.infer<typeof SourceContributionSchema>;
export const SourceBatchSchema = z.strictObject({
  webCommit: z
    .string()
    .regex(/^[a-f0-9]{40}$/)
    .optional(),
  status: z.enum(["preparing", "waiting", "ready", "conflict"]),
  contributions: z.array(SourceContributionSchema),
});
export type SourceBatch = z.infer<typeof SourceBatchSchema>;

// COMPAT(hostAutomaticRestarts): v224; returned only to clients opting into this receipt.
export const AutomaticRestartApprovalSchema = z.strictObject({
  policyActivatedAt: z.string().datetime(),
  requestRevision: z.string().uuid(),
  sourceSha256: z
    .string()
    .regex(/^[a-f0-9]{64}$/)
    .optional(),
});

// COMPAT(devSourceRepair): retained privately; legacy replies omit repair captures.
export const DevRepairCaptureSchema = z.strictObject({
  hostReleaseDirectory: z.string().startsWith("/"),
  baseCommit: SourceUpdateSchema.shape.baseCommit,
  sourceCommit: SourceUpdateSchema.shape.sourceCommit,
  integrationRef: z.string().startsWith("refs/heads/"),
  contributionCommits: z.array(SourceUpdateSchema.shape.sourceCommit).max(100),
});
export type DevRepairCapture = z.infer<typeof DevRepairCaptureSchema>;
export const DevRepairAttemptSchema = z.strictObject({
  id: z.string().uuid(),
  capturedRevision: z.string().uuid(),
  createdAt: z.string().datetime(),
  capture: DevRepairCaptureSchema,
  status: z.enum(["preparing", "prepared", "failed"]),
  detail: z.string(),
});

// Protected standing decisions are exposed only through negotiated maintenance views.
export const StandingRestartDecisionSchema = z.strictObject({
  activationStep: z
    .strictObject({
      stepId: z.string().uuid(),
      generation: z.string().uuid(),
      candidateArtifactSha256: z.string().regex(/^[a-f0-9]{64}$/),
    })
    .optional(),
  grantId: z.string().uuid(),
  grantRevision: z.string().uuid(),
  manifestSha256: z.string().regex(/^[a-f0-9]{64}$/),
  planSha256: z.string().regex(/^[a-f0-9]{64}$/),
  targetIdentitySha256: z.string().regex(/^[a-f0-9]{64}$/),
  authoritySha256: z.string().regex(/^[a-f0-9]{64}$/),
  policyActivatedAt: z.string().datetime(),
  requestRevision: z.string().uuid(),
});
export type StandingRestartDecision = z.infer<typeof StandingRestartDecisionSchema>;
export const StandingRestartHoldSchema = z.strictObject({
  generation: z.string().uuid(),
  grantRevision: z.string().uuid(),
  decisionSha256: z.string().regex(/^[a-f0-9]{64}$/),
  reservedAt: z.string().datetime(),
  observedAt: z.string().datetime().optional(),
  /** Only the reserved initial migration may use an acknowledged legacy drain.
   * It remains bound to one independently inspected daemon lifetime. */
  initialDaemonInstanceSha256: z
    .string()
    .regex(/^[a-f0-9]{64}$/)
    .optional(),
  acknowledgedAt: z.string().datetime().optional(),
  releaseRequestedAt: z.string().datetime().optional(),
});

const supervisorEffectDigest = z.string().regex(/^[a-f0-9]{64}$/);
export const SupervisorEffectExecutorSchema = z.strictObject({
  pid: z.number().int().positive(),
  parentPid: z.number().int().nonnegative(),
  uid: z.number().int().nonnegative(),
  bootId: z.string().min(1).max(100),
  startIdentity: z.string().min(1).max(200),
  argumentsSha256: supervisorEffectDigest,
  auditToken: z.array(z.number().int().min(0).max(0xffffffff)).length(8),
  executable: z.strictObject({ path: z.string().startsWith("/"), sha256: supervisorEffectDigest }),
  entrypoint: z.strictObject({ path: z.string().startsWith("/"), sha256: supervisorEffectDigest }),
  artifactSha256: supervisorEffectDigest,
});
export const SupervisorEffectBindingSchema = z.strictObject({
  requestId: z.uuid(),
  requestRevision: z.uuid(),
  approvedAt: z.string().datetime(),
  decisionSha256: supervisorEffectDigest,
  requestPlanSha256: supervisorEffectDigest,
  supervisorPlanSha256: supervisorEffectDigest,
  registrationPlanSha256: supervisorEffectDigest,
  operation: z.enum(["replace", "rollback"]),
  preparationNonce: z.uuid(),
  original: z.strictObject({ requestId: z.uuid(), claimSha256: supervisorEffectDigest }).nullable(),
  generation: z.uuid(),
  candidateSha256: supervisorEffectDigest,
  grantId: z.uuid(),
  grantRevision: z.uuid(),
  manifestSha256: supervisorEffectDigest,
  stepId: z.uuid(),
  activationGeneration: z.uuid(),
  sourceCommit: z.string().regex(/^[a-f0-9]{40}$/),
  artifactSha256: supervisorEffectDigest,
  nativeIdentitySha256: supervisorEffectDigest,
  preconditionSha256: supervisorEffectDigest,
  settlementSha256: supervisorEffectDigest,
  controller: SupervisorEffectExecutorSchema,
});
export const SupervisorEffectObservationSchema = z.strictObject({
  observedAt: z.string().datetime(),
  evidenceSha256: supervisorEffectDigest,
  outcome: z.enum(["unresolved", "stopped", "candidate-ready-unpublished", "published"]),
  /** Both the exact executor and the affected workload must be independently settled. */
  settled: z.boolean(),
  publication: z
    .strictObject({
      receiptSha256: supervisorEffectDigest,
      configurationSha256: supervisorEffectDigest,
    })
    .nullable(),
});
const supervisorEffectRecord = {
  binding: SupervisorEffectBindingSchema,
  reservedAt: z.string().datetime(),
};
export const SupervisorEffectChildSchema = z.strictObject({
  reservationSha256: supervisorEffectDigest,
  executor: SupervisorEffectExecutorSchema,
  acknowledgedAt: z.string().datetime(),
});
export const SupervisorEffectSchema = z.discriminatedUnion("phase", [
  z.strictObject({ ...supervisorEffectRecord, phase: z.literal("reserved") }),
  z.strictObject({
    ...supervisorEffectRecord,
    phase: z.literal("consumed"),
    consumedAt: z.string().datetime(),
    child: SupervisorEffectChildSchema,
  }),
  z.strictObject({
    ...supervisorEffectRecord,
    phase: z.literal("uncertain"),
    consumedAt: z.string().datetime().nullable(),
    child: SupervisorEffectChildSchema.nullable(),
  }),
  z.strictObject({
    ...supervisorEffectRecord,
    phase: z.literal("observed"),
    consumedAt: z.string().datetime().nullable(),
    child: SupervisorEffectChildSchema.nullable(),
    observation: SupervisorEffectObservationSchema,
  }),
]);
export type SupervisorEffect = z.infer<typeof SupervisorEffectSchema>;
export type SupervisorEffectBinding = z.infer<typeof SupervisorEffectBindingSchema>;
export type SupervisorEffectExecutor = z.infer<typeof SupervisorEffectExecutorSchema>;
export type SupervisorEffectChild = z.infer<typeof SupervisorEffectChildSchema>;
export type SupervisorEffectObservation = z.infer<typeof SupervisorEffectObservationSchema>;

/**
 * COMPAT(operationProgress): present only when this protocol build's `RestartJobSchema` (below) and
 * `MaintenanceServiceViewSchema` (in `maintenance-service-status`) both define the optional
 * `operationProgress=1` reply fields. A client sends `operationProgress=1` only when this export
 * exists, so it never asks for fields its own strict schemas would reject. Never add it ahead of
 * those fields; remove it together with the request gate.
 */
export const OPERATION_PROGRESS_REPLY = 1;

/**
 * COMPAT(holdStopsAt): added 2026-12-14. Present only when this protocol build's
 * `RestartJobSchema` defines the reply-only `holdStopsAt`. A client sends `holdStopsAt=1` only
 * when this export exists, so it never asks for a field its own strict schema would reject.
 * Remove it together with the request gate, after 2027-06-14.
 */
export const HOLD_STOPS_AT_REPLY = 1;

/**
 * COMPAT(serviceRecoveryLink): present only when this protocol build's `MaintenanceServiceViewSchema`
 * defines the optional `resolvedBy` reply field. A client sends `recoveryLink=1` only when this
 * export exists, so it never asks for a field its own strict schema would reject. Remove it
 * together with the request gate.
 */
export const SERVICE_RECOVERY_LINK_REPLY = 1;

export const RestartJobSchema = RestartRequestSchema.extend({
  // Protected ledger metadata only; legacy restart replies omit this one-use claim.
  supervisorEffect: SupervisorEffectSchema.optional(),
  workerLaunch: WorkerLaunchSchema.optional(),
  standingDecision: StandingRestartDecisionSchema.optional(),
  standingHold: StandingRestartHoldSchema.optional(),
  standingInterruption: StandingInterruptionSchema.optional(),
  /** Coordinator-private native preparation; stripped from every owner/legacy reply. */
  cooperativeDrainPreparation: CooperativeDrainPreparationSchema.optional(),
  interruptionChecks: z
    .strictObject({
      attempts: z.number().int().min(0).max(3),
      checkedAt: z.string().datetime(),
      nextCheckAt: z.string().datetime(),
    })
    .optional(),
  standingManualApprovals: z
    .array(
      z.strictObject({
        previousRevision: z.string().uuid(),
        revision: z.string().uuid(),
        approvedAt: z.string().datetime(),
        decision: z.enum(["approve", "finish-current-turns"]),
      }),
    )
    .max(16)
    .optional(),
  updatePreparation: z.enum(["preparing", "prepared"]).optional(),
  // Protected ledger metadata; legacy HTTP receipts omit it.
  supervisorRecoveredBy: z.string().uuid().optional(),
  // Protected ledger metadata; projected out of legacy HTTP receipts.
  automaticAuthority: z
    .string()
    .regex(/^[a-f0-9]{64}$/)
    .optional(),
  automaticDispatchAfter: z.string().datetime().optional(),
  devRepairs: z.array(DevRepairAttemptSchema).max(100).optional(),
  factoryRuntimeRecoveryRequired: z.boolean().optional(),
  factoryRuntimeRecoveredBy: z.string().uuid().optional(),
  automaticApproval: AutomaticRestartApprovalSchema.optional(),
  update: SourceUpdateSchema.optional(),
  sourceBatch: SourceBatchSchema.optional(),
  id: z.string().uuid(),
  revision: z.string().uuid(),
  requestedBy: z.enum(["owner", "host-agent", "container-agent"]),
  createdAt: z.string().datetime(),
  expiresAt: z.string().datetime(),
  status: z.enum(["pending", "approved", "running", "succeeded", "failed", "rejected"]),
  detail: z.string(),
  whenIdle: z.boolean().optional(),
  finishCurrentTurns: z.boolean().optional(),
  holdReleased: z.boolean().optional(),
  continuationCaptureRequested: z.boolean().optional(),
  // COMPAT(delegatedRequests): reply-only, sent only to clients that request it; never journaled.
  delegatedTo: z.string().max(200).optional(),
  /** A delegated request still unapproved after its grace window; the owner is prompted. */
  delegationOverdue: z.string().max(200).optional(),
  // Idle-only restarts capture under a fresh cause per dispatch attempt, so a
  // released attempt never fences a later one. Absent means the job id.
  continuationCaptureId: z.string().uuid().optional(),
  approvedAt: z.string().datetime().optional(),
  // COMPAT(restartHoldDeadline): added 2026-11-11; reply-only, sent only to clients that request
  // it and never journaled, so strict older clients and rollback coordinators never see it.
  // Remove the request gate once every owner client floor includes it.
  /** The finish-current-turns hold outlasted its deadline; the owner must restart now or cancel. */
  holdDeadlineExceeded: z.boolean().optional(),
  // COMPAT(operationProgress): added 2026-11-28; reply-only, sent only to clients that request
  // operationProgress=1 and never journaled: the coordinator keeps them in its private
  // restart-progress.json, so strict older clients and rollback coordinators never see them.
  // Remove the request gate once every owner client floor includes these fields.
  /**
   * The history began after the job was already under way, at a coordinator startup without a
   * record of it, so its earlier times are unknown rather than measured. Exclude it from estimates.
   */
  progressReconstructed: z.literal(true).optional(),
  /** When the coordinator first acted on the approved job. */
  startedAt: z.string().datetime().optional(),
  /** The current step, recorded from the coordinator's own transitions. A string, so it can grow. */
  step: z.string().min(1).max(64).optional(),
  stepStartedAt: z.string().datetime().optional(),
  /**
   * Recorded steps, oldest first, at most 16; the current one has a null finishedAt. A null
   * startedAt is unknown: the step was already under way when the history began.
   */
  steps: z
    .array(
      z.strictObject({
        step: z.string().min(1).max(64),
        startedAt: z.string().datetime().nullable(),
        finishedAt: z.string().datetime().nullable(),
      }),
    )
    .max(16)
    .optional(),
  /** When the target acknowledged the finish-current-turns hold, closing admission. */
  holdStartedAt: z.string().datetime().optional(),
  /** When the hold's deadline falls, as the coordinator actually applies it. */
  holdDeadlineAt: z.string().datetime().optional(),
  holdReleasedAt: z.string().datetime().optional(),
  // COMPAT(holdStopsAt): added 2026-12-14; reply-only, sent only to clients that request
  // holdStopsAt=1 and never journaled: the coordinator keeps it in its private hold record.
  /** An installation's hold: agents were told that turns still running at this time are stopped. */
  holdStopsAt: z.string().datetime().optional(),
  finishedAt: z.string().datetime().optional(),
  /**
   * The hold passed its deadline and the agent that requested it was not told by the system;
   * the system has no scoped credential to message another agent's thread. Absent otherwise.
   */
  requesterNotice: z.literal("not-notified").optional(),
  impact: RestartImpactSchema.optional(),
});
export type RestartJob = z.infer<typeof RestartJobSchema>;

export const RestartDecisionSchema = z.strictObject({
  hostLauncherPlanSha256: z
    .string()
    .regex(/^[a-f0-9]{64}$/)
    .optional(),
  // COMPAT(bootEntrySwitch): added 2026-11-04; optional exact-plan binding for the Dev boot-entry
  // switch. Projected out for clients that do not negotiate it; their approvals cannot authorize it.
  bootEntrySwitchPlanSha256: z
    .string()
    .regex(/^[a-f0-9]{64}$/)
    .optional(),
  // COMPAT(engineRecovery): added 2026-10-28; project out until client floor supports recovery review.
  engineRecoveryPlanSha256: z
    .string()
    .regex(/^[a-f0-9]{64}$/)
    .optional(),
  engineRestartPlanSha256: z
    .string()
    .regex(/^[a-f0-9]{64}$/)
    .optional(),
  factoryRuntimePlanSha256: z
    .string()
    .regex(/^[a-f0-9]{64}$/)
    .optional(),
  supervisorPlanSha256: z
    .string()
    .regex(/^[a-f0-9]{64}$/)
    .optional(),
  updateSha256: z
    .string()
    .regex(/^[a-f0-9]{64}$/)
    .optional(),
  revision: z.string().uuid(),
  decision: z.enum([
    "approve",
    "reject",
    "approve-when-idle",
    "finish-current-turns",
    "request-again",
    "cancel",
  ]),
});

export type RestartDecision = z.infer<typeof RestartDecisionSchema>["decision"];

export const EXECUTION_ENVIRONMENT_LABELS: Record<ExecutionEnvironmentKind, string> = {
  container: "Legacy container",
  host: "Host: full account access",
};

/** True when the installation includes a Dev container beside the Host. */
export function installationHasContainer(
  installation: Pick<ExecutionInstallation, "environments">,
): boolean {
  return installation.environments.some((environment) => environment.kind === "container");
}

export function validateExecutionInstallation(input: unknown): ExecutionInstallation {
  const installation = ExecutionInstallationSchema.parse(input);
  const origin = new URL(installation.origin);
  if (origin.origin !== installation.origin)
    throw new Error("Installation origin must be an origin");
  const isLoopback = origin.hostname === "localhost" || origin.hostname === "127.0.0.1";
  if (origin.protocol !== "https:" && !(origin.protocol === "http:" && isLoopback)) {
    throw new Error("Remote installation connections require HTTPS");
  }
  const count = installation.environments.length;
  const kinds = new Set(installation.environments.map((environment) => environment.kind));
  const ids = new Set(installation.environments.map((environment) => environment.serverId));
  const endpoints = new Set(installation.environments.map((environment) => environment.endpoint));
  if (kinds.size !== count || ids.size !== count || endpoints.size !== count) {
    throw new Error("Installation requires distinct host and container identities and endpoints");
  }
  if (!kinds.has("host")) throw new Error("Installation requires a Host environment");
  for (const environment of installation.environments) {
    const endpoint = new URL(`https://${environment.endpoint}`);
    if (endpoint.host !== environment.endpoint || endpoint.username || endpoint.password) {
      throw new Error("Environment endpoint must contain only a host and optional port");
    }
    const local = endpoint.hostname === "localhost" || endpoint.hostname === "127.0.0.1";
    if (!environment.useTls && !local)
      throw new Error("Remote environment connections require TLS");
  }
  return installation;
}

export const ProfileSharingStatusSchema = z.object({
  version: z.literal(1),
  revision: z.number().int().positive(),
  sources: z.record(
    z.string(),
    z.object({
      error: z.string().nullable(),
      conflicts: z.array(z.string()),
      conflictValues: z.array(
        z.object({
          field: z.string(),
          sharedValue: z.string(),
          environmentValue: z.string(),
        }),
      ),
    }),
  ),
});
export type ProfileSharingStatus = z.infer<typeof ProfileSharingStatusSchema>;

// COMPAT(profileUnlink): added 2026-12-19. Keep the gate until all list writers support unlink.
export const ProfileDeleteRequestSchema = z.strictObject({
  expectedRevision: z.number().int().positive(),
  profileId: z.string().min(1),
  // COMPAT(profileReassign): added 2026-12-23. Older coordinators refuse the unknown key, so
  // only send it when the list snapshot advertises `profileReassign`.
  replacementProfileId: z.string().min(1).optional(),
});
export const ProfileDeleteConfirmationSchema = ProfileDeleteRequestSchema.extend({
  confirmation: z.string().length(64),
});
export const ProfileDeleteUndoSchema = z.strictObject({
  expectedRevision: z.number().int().positive(),
  operationId: z.string().uuid(),
});
const ProfileNameSchema = z.object({ id: z.string(), name: z.string() });
const ProfileDefaultChangeSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("installation"),
    previous: ProfileNameSchema.nullable(),
    replacement: ProfileNameSchema.nullable(),
  }),
  z.object({
    kind: z.literal("provider"),
    provider: z.string(),
    previous: ProfileNameSchema.nullable(),
    replacement: ProfileNameSchema.nullable(),
  }),
  z.object({
    kind: z.literal("helpers"),
    provider: z.string(),
    previous: z.array(ProfileNameSchema),
    replacement: z.array(ProfileNameSchema),
  }),
]);
export type ProfileDefaultChange = z.infer<typeof ProfileDefaultChangeSchema>;
export const ProfileDeleteImpactSchema = z.object({
  revision: z.number().int().positive(),
  target: ProfileNameSchema,
  affected: z.array(ProfileNameSchema.extend({ remaining: z.array(ProfileNameSchema) })),
  providerDefaults: z.array(z.string()),
  defaultChanged: z.boolean(),
  // COMPAT(profileUnlink): confirm every deletion by name. False means no additional link or default impact.
  defaultChanges: z.array(ProfileDefaultChangeSchema).optional(),
  requiresConfirmation: z.boolean().optional(),
  outgoingHelpers: z.array(ProfileNameSchema).optional(),
  nextDefault: ProfileNameSchema.nullable(),
  // COMPAT(profileReassign): the profile that takes over everything that named the deleted one.
  replacement: ProfileNameSchema.optional(),
  movedEarlierIds: z.array(z.string()).optional(),
  // The replacement cannot be a helper, so links to the deleted profile are removed instead.
  helperLinksRemoved: z.boolean().optional(),
  confirmation: z.string(),
});
export type ProfileDeleteImpact = z.infer<typeof ProfileDeleteImpactSchema>;
export type ProfileDeleteRequest = z.infer<typeof ProfileDeleteRequestSchema>;
export type ProfileDeleteConfirmation = z.infer<typeof ProfileDeleteConfirmationSchema>;
export type ProfileDeleteUndo = z.infer<typeof ProfileDeleteUndoSchema>;

export const InstallationProfilesSnapshotSchema = ProfileSharingStatusSchema.extend({
  preserveWorkerSettings: z.boolean().optional(),
  profileUnlink: z.boolean().optional(),
  // COMPAT(profileReassign): added 2026-12-23. Deleting can move references to another profile.
  profileReassign: z.boolean().optional(),
  profileUndo: z.object({ operationId: z.string().uuid(), target: ProfileNameSchema }).optional(),
  workerAccounts: z.boolean().optional(),
  // COMPAT(workerTeams): older installation authorities do not store worker teams.
  workerTeams: z.boolean().optional(),
  uncappedManagedWorkers: z.boolean().optional(),
  providers: z.record(z.string(), ProviderPreferencesSchema),
  /**
   * COMPAT(profileLibrary): added 2026-12-09. Only for owner clients that send
   * `X-Vorteo-Profile-Library: 1`; older clients edit `providers` and the coordinator
   * merges their saves back into this list.
   */
  profileLibrary: ProfileLibrarySchema.optional(),
});
export type InstallationProfilesSnapshot = z.infer<typeof InstallationProfilesSnapshotSchema>;

export const InstallationProfilesPatchSchema = z.strictObject({
  expectedRevision: z.number().int().positive(),
  providers: z.record(z.string(), ProviderPreferencesSchema),
});
export type InstallationProfilesPatch = z.infer<typeof InstallationProfilesPatchSchema>;

/** COMPAT(profileLibrary): added 2026-12-09. A save from a client that reads the version 2 list. */
export const InstallationProfileLibraryPatchSchema = z.strictObject({
  expectedRevision: z.number().int().positive(),
  library: ProfileLibrarySchema,
  preserveWorkerSettings: z.boolean().optional(),
});
export type InstallationProfileLibraryPatch = z.infer<typeof InstallationProfileLibraryPatchSchema>;

export const InstallationProfilesAdmissionSchema = z.strictObject({
  installationId: z.string().uuid(),
  environment: ExecutionEnvironmentKindSchema,
  serverId: z.string().min(1),
  preferences: SharedProviderPreferencesSchema,
  /**
   * COMPAT(profileLibrary): added 2026-12-09. Sent only to daemons that ask with
   * `?profileLibrary=1`; older daemons parse this schema strictly and never receive it.
   */
  profileLibrary: ProfileLibrarySchema.optional(),
});
export type InstallationProfilesAdmission = z.infer<typeof InstallationProfilesAdmissionSchema>;

export const MaintenanceServiceSchema = z.enum([
  "host",
  "container-daemon",
  "coordinator",
  "supervisor",
]);
export type MaintenanceService = z.infer<typeof MaintenanceServiceSchema>;
export const MaintenanceServicePermissionsSchema = z.object({
  host: z.string().datetime().nullable(),
  "container-daemon": z.string().datetime().nullable(),
  coordinator: z.string().datetime().nullable(),
  supervisor: z.string().datetime().nullable(),
});

// Owner-authenticated HTTP preference; old coordinators return 404 without changing policy.
export const DaemonAutomationPreferenceSchema = z.strictObject({
  revision: z.string().uuid().nullable(),
  enabled: z.boolean(),
  enabledAfter: z.string().datetime().nullable(),
  legacyHostOnly: z.boolean(),
  services: MaintenanceServicePermissionsSchema.optional(),
});
export type DaemonAutomationPreference = z.infer<typeof DaemonAutomationPreferenceSchema>;
export const DaemonAutomationChangeSchema = z.strictObject({
  expectedRevision: z.string().uuid().nullable(),
  enabled: z.boolean(),
  service: MaintenanceServiceSchema.optional(),
});

// COMPAT(maintenanceStatus): separate versioned route; older coordinators return 404.
export const InstallationMaintenanceStatusSchema = z.object({
  version: z.literal(1),
  checkedAt: z.string().datetime(),
  preference: DaemonAutomationPreferenceSchema,
  services: z
    .array(
      z.object({
        service: MaintenanceServiceSchema,
        readiness: z.enum(["ready", "blocked"]),
        reason: z.string(),
      }),
    )
    .optional(),
  paths: z.array(
    z.object({
      requester: z.enum(["host-agent", "container-agent"]),
      target: RestartTargetSchema,
      operation: z.enum(["restart", "source-update"]),
      authorization: z.enum(["automatic", "manual"]),
      readiness: z.enum(["ready", "blocked"]),
      reason: z.string(),
      selectedSource: z
        .string()
        .regex(/^[a-f0-9]{40}$/)
        .nullable(),
    }),
  ),
});
export type InstallationMaintenanceStatus = z.infer<typeof InstallationMaintenanceStatusSchema>;
