import { z } from "zod";
import { withTimeout } from "../../utils/promise-timeout.js";
import { type PreviewBrokerDeploymentJob } from "@getpaseo/protocol/preview-broker-deployment";
import {
  PreviewBrokerDeploymentWorkflow,
  BrokerDeploymentReservationChanged,
  BrokerDeploymentRefused,
  type BrokerDeploymentExecutor,
} from "./preview-broker-deployment-workflow.js";
import {
  PreviewBrokerPreparationSchema,
  PreviewBrokerDecisionSchema,
  PreviewBrokerObservationSchema,
  type PreviewBrokerObservation,
  type PreviewBrokerJob,
  type PreviewBrokerPlan,
} from "@getpaseo/protocol/preview-broker-maintenance";
import { WorkerLaunchVerifiedCauseSchema } from "@getpaseo/protocol/execution-installation";
import { summarizeOperationalQueues } from "./operational-telemetry-queues.js";
import {
  createOperationalActivityBatch,
  type OperationalActivitySink,
} from "./operational-telemetry-activity.js";
import type { OperationalQueueObservation } from "./operational-telemetry-record.js";
import {
  DEFAULT_SHARED_TARGET_MESSAGE,
  RESTART_OPERATIONS,
  automaticPermitted,
  namesOperation,
  planBound,
  type RestartPlanField,
  type ReviewedRestartOperation,
} from "./restart-operations.js";
import {
  delegableUnderGrant,
  delegatedAdmissionStep,
  delegatedApproval,
  type DelegationEvidence,
  type DelegationGrant,
} from "./delegated-admission.js";
import {
  reserveWorkerLaunch,
  progressWorkerLaunch,
  retainedWorkerLaunchForCause,
  workerLaunchRequestCompatible,
} from "./maintenance/worker-launch.js";
import { selectMaintenanceServiceWork } from "./maintenance/service-recovery.js";
import {
  StandingRestartDecisionSchema,
  type StandingRestartDecision,
} from "@getpaseo/protocol/execution-installation";
import {
  PreviewMonitorPreparationSchema,
  PreviewMonitorDecisionSchema,
  type PreviewMonitorJob,
  type PreviewMonitorPlan,
} from "@getpaseo/protocol/preview-monitor-maintenance";
import {
  NativeHelperPreparationSchema,
  NativeHelperRecoveryDecisionSchema,
  NativeHelperInstallerExitSchema,
  NativeHelperProcessIdentitySchema,
  type NativeHelperProcessIdentity,
  type NativeHelperInstallerExit,
  NativeHelperDecisionSchema,
  type NativeHelperJob,
  type NativeHelperPlan,
} from "@getpaseo/protocol/native-helper-maintenance";
import { parseLifecycleJournal, type LifecycleJob } from "./lifecycle-journal.js";
import {
  MaintenanceServiceJobSchema,
  type MaintenanceServiceJob,
} from "@getpaseo/protocol/maintenance-service";
import type { MaintenanceServiceExecutor } from "./maintenance/service-execution.js";
import {
  isMaintenanceService,
  unresolvedMaintenanceService,
  type MaintenanceServiceAdmissionEvidence,
} from "./maintenance/service-admission.js";
import { isDeepStrictEqual } from "node:util";
import {
  approveServiceJob,
  retainServiceRecoveryObservation,
  reserveServiceJob,
  observeServiceJob,
  serviceInspectionProof,
  serviceCheckDue,
  failedServiceCheck,
} from "./maintenance/service-progress.js";
import type { MaintenanceServiceNativeObservation } from "./maintenance/service-execution.js";
import { createHash, randomUUID } from "node:crypto";
import {
  loadRestartProgress,
  recordHoldDeadline,
  recordHolders,
  recordHoldStart,
  recordRestartStep,
  restartProgressReply,
  withHolderSince,
  type RestartProgressRecord,
  type RestartProgressReply,
  type RestartProgressStore,
} from "./restart-progress.js";
import type {
  CooperativeDrainPreparation,
  StandingInterruption,
} from "@getpaseo/protocol/maintenance-interruption";
import {
  SessionHostDecisionSchema,
  SessionHostRequestSchema,
  type SessionHostJob,
  type SessionHostOperation,
  type SessionHostPlan,
} from "@getpaseo/protocol/session-host-maintenance";
import { SessionHostJobError, sessionHostPlanSha256 } from "./session-host-job.js";
import { LaunchctlError } from "../session-host/launchd.js";
import { SessionHostReleaseRefused } from "./release-selection-guard.js";
import type {
  DevRepairCapture,
  RestartImpact,
  RestartDecision,
  RestartJob,
  RestartRequest,
  SourceContribution,
  SourceBatch,
  SourceUpdate,
} from "@getpaseo/protocol/execution-installation";

const HostPhase = z.strictObject({
  id: z.string(),
  revision: z.string(),
  sourceSha256: z.string(),
  phase: z.enum(["validation", "readiness", "publication"]),
  deadline: z.number().int().nonnegative(),
  installed: z.boolean(),
});
type HostPhase = z.infer<typeof HostPhase>;
const HostObservation = HostPhase.pick({
  id: true,
  revision: true,
  sourceSha256: true,
  installed: true,
}).extend({
  holdReleaseAfter: z.number().int().nonnegative().optional(),
});
type HostObservation = z.infer<typeof HostObservation>;

const HostRecovery = HostPhase.pick({
  id: true,
  revision: true,
  sourceSha256: true,
  deadline: true,
});
type HostRecovery = z.infer<typeof HostRecovery>;

export interface InstallUpdateOptions {
  /** Replace the whole service, as an owner approve does, after the turns hold settles. */
  serviceRestart: boolean;
  onPhase?: (phase: "readiness" | "publication") => (() => void) | void;
}

/** A dispatched restart must verify readiness within this, or it fails without replay. */
const DISPATCH_READINESS_DEADLINE_MS = 10 * 60_000;

export interface RestartStartupOptions {
  fenced: boolean;
  /** Operator-visible progress for each dispatch step; never silent for hours. */
  progress?: (message: string, fields: Record<string, unknown>) => void;
  dispatchDeadlineMs?: number;
  hostBuildDeadlineMs?: number;
  hostPhaseState?: {
    read(key: string): unknown;
    write(key: string, receipt: HostPhase | HostObservation | HostRecovery): void;
  };
  /** How long a finish-current-turns hold may wait before applying its deadline policy. */
  finishTurnsDeadlineMs?: number;
  /** Automatic interruption with durable continuation, or an explicit owner decision. */
  afterHoldDeadline?: "auto" | "ask";
  /** Coordinator-private hold start times. Absent keeps them in memory only. */
  holdState?: { read(): unknown; write(value: Record<string, HoldRecord>): void };
  /** Coordinator-private step history (`restart-progress.json`). Absent keeps it in memory only. */
  progressState?: RestartProgressStore;
}

const HoldRecordSchema = z.strictObject({
  startedAt: z.number().int().nonnegative(),
  exceeded: z.boolean(),
  revision: z.string().optional(),
  /** The target told its agents that turns still running at the install deadline are stopped. */
  stops: z.literal(true).optional(),
});
type HoldRecord = z.infer<typeof HoldRecordSchema>;

/** Only a request made by an agent has a requester the system could tell; an owner request has none. */
const REQUESTER_ENVIRONMENT = {
  "host-agent": "host",
  "container-agent": "container",
  owner: null,
} as const;

/** Default deadline before a finish-current-turns hold applies its configured policy. */
export const FINISH_TURNS_DEADLINE_MS = 15 * 60_000;

/**
 * How long an installation waits for current turns once it holds new messages. Agents with a
 * running turn are told the time when the hold begins, and turns still running then are stopped
 * and resumed after the restart. For these holds it replaces the configured finish-turns
 * deadline and its "ask" or "auto" policy, which still govern plain restarts and targets whose
 * daemon cannot stop turns.
 */
export const INSTALL_WIND_DOWN_MS = 10 * 60_000;

/**
 * How long past the wind-down time stopped turns may take to settle before the installation
 * gives up waiting. It covers the daemon's bounded stop, the one-minute notice floor of a turn
 * that began late in the hold, and a few polls.
 */
export const INSTALL_STOP_GRACE_MS = 3 * 60_000;

/** How long an installation keeps trying a hold its target does not accept before it fails. */
export const INSTALL_HOLD_ATTEMPT_LIMIT_MS = 15 * 60_000;

/**
 * How the detail of a job begins when an installation's hold ended it before anything was
 * restarted. Its requester reads this to restore what it had prepared without asking for
 * another restart, which would only hold and stop the same agents again.
 */
export const HOLD_ENDED_UNRESTARTED = "Nothing was restarted.";

/** Whether an installation's hold ended this job before anything was restarted. */
export function endedUnrestarted(job: Pick<RestartJob, "status" | "detail">): boolean {
  return job.status === "failed" && job.detail.startsWith(HOLD_ENDED_UNRESTARTED);
}

/** What a target still reports when an installation gives up waiting for it. */
function leftOnTarget(impact: RestartImpact): string {
  if (impact.error) return `the target could not be inspected (${impact.error})`;
  const left: string[] = [];
  if (impact.agents.length)
    left.push(`${impact.agents.length} turns or sessions were still active`);
  if (impact.pendingStarts) left.push(`${impact.pendingStarts} operations were still starting`);
  return left.join(" and ") || "the target was not ready to restart";
}

/** The requester label of the Host restart a Lab self-update asks for. */
export const LAB_UPDATE_REQUESTER = "Lab self-update";

/**
 * A hold taken for an installation: a source update, which release and source upgrades use, or
 * a Lab update's Host restart. Enrolled standing jobs keep their own native interruption path.
 */
function installHold(job: RestartJob): boolean {
  if (!job.finishCurrentTurns || job.standingDecision) return false;
  return (
    Boolean(job.update) || (job.requestedBy === "owner" && job.requester === LAB_UPDATE_REQUESTER)
  );
}

type NativeMaintenanceJob = NativeHelperJob | PreviewMonitorJob | SessionHostJob;
/** Native maintenance is delegable by default; only OWNER_ONLY_OPERATIONS excludes one. */
const delegableNative = (job: NativeMaintenanceJob) =>
  delegableUnderGrant(`native:${job.operation}`);
/** Broker operation names as OWNER_ONLY_OPERATIONS lists them. */
const brokerOperationPrefix = { deployment: "broker-deployment", rebind: "broker-rebind" } as const;

/** Approval evidence is journal-private; old clients keep their original wire shape. */
function publicNativeJob<T extends NativeMaintenanceJob>(job: T): Omit<T, "delegatedApproval"> {
  const { delegatedApproval: _approval, ...publicJob } = job;
  return structuredClone(publicJob);
}

export interface RestartApprovalPolicy {
  serviceAuthority?: (
    job: MaintenanceServiceJob,
  ) => import("./maintenance/service-admission.js").MaintenanceServiceStandingAuthority | null;
  /** Undefined is verified never-enrolled legacy behavior; null denies enrolled work.
   * Evaluation is policy only. The shared journal must verify each effect admission. */
  standingDecision?: (
    job: RestartJob,
  ) => Omit<StandingRestartDecision, "requestRevision"> | null | undefined;
  /** Binds grants to the installed policy revision and authenticated credential set. */
  authority?: () => string;
  cancellationDelayMs?: number;
  hostRequestsAfter?: string;
  /** Separate protected owner grant, rechecked before every automatic dispatch. */
  maintenanceRequestsAfter?: () => string | null;
  // Undefined retains legacy Host-only policy; null explicitly disables automation.
  daemonRequestsAfter?: (target: RestartJob["target"]) => string | null | undefined;
  /** Controller authority never inherits a daemon or legacy Host grant. */
  supervisorRequestsAfter?: () => string | null;
  /** Owner delegation: automatic Host source updates may replace the supervisor. */
  hostUpdateServiceRestart?: () => boolean;
  /** Private delegated approval evidence for the strict broker queues. Omitted: owner only. */
  brokerDelegationEvidence?: { deployment: DelegationEvidence; rebind: DelegationEvidence };
  /** Daemon targets that exist. Omitted means Host and Dev; Host-only installations pass ["host"]. */
  daemonTargets?: readonly RestartJob["target"][];
}

export interface RestartJournal {
  read(): LifecycleJob[];
  mutate?(
    update: (previous: readonly LifecycleJob[]) => LifecycleJob[],
    evidence?: MaintenanceServiceAdmissionEvidence,
  ): void;
  write(jobs: LifecycleJob[], evidence?: MaintenanceServiceAdmissionEvidence): void;
  admissionAvailable?(): boolean;
  activationChildAdmissionAvailable?(job: RestartJob): boolean;
}

export interface RestartExecutor {
  /** The selected coordinator's existing drain owns activation continuation.
   * Unresolved work blocks ordinary discovery/dispatch; this adds no timer. */
  reconcileInitialHostActivation?(): Promise<"idle" | "verified" | "unresolved">;
  /** Read only a single captured protected native cause while the lifecycle lock
   * is held. Absence supplies no root launch authority. */
  resolveWorkerLaunchCause?: (
    hints: NonNullable<RestartRequest["workerLaunchRequest"]>,
  ) => import("@getpaseo/protocol/execution-installation").WorkerLaunchVerifiedCause | null;
  prepareInterruption?(job: RestartJob): Promise<StandingInterruption>;
  restartHeld?(job: RestartJob): Promise<string>;
  /** Read-only verification of the exact candidate/source and old worker exit.
   * Null retains uncertainty; this must remain available after grant revocation. */
  observeInterruption?(job: RestartJob): Promise<string | null>;
  maintenanceServices?: MaintenanceServiceExecutor;
  /** Read-only construction, retried by existing coordinator reconciliation. */
  discoverMaintenanceServices?(): Promise<MaintenanceServiceExecutor>;
  observeMaintenanceServices?: import("./maintenance/status.js").MaintenanceServiceObservationReader;
  observeRecoveryAccess?: import("./maintenance/recovery-access.js").RecoveryAccessReader;
  inspectMonitor?(): Promise<
    import("@getpaseo/protocol/preview-monitor-maintenance").PreviewMonitorSelection
  >;
  brokerDeployment?: BrokerDeploymentExecutor;
  brokerCompatible?(): Promise<boolean>;
  validateBrokerPlan?(plan: PreviewBrokerPlan): Promise<void>;
  installBroker?(job: PreviewBrokerJob): Promise<string>;
  observeBrokerOutcome?(job: PreviewBrokerJob): Promise<PreviewBrokerObservation>;
  monitorCompatible?(): Promise<boolean>;
  validateMonitorPlan?(plan: PreviewMonitorPlan): Promise<void>;
  installMonitor?(job: PreviewMonitorJob): Promise<string>;
  factoryRuntimePlan?(): string | undefined;
  adoptFactoryRuntime?(job: RestartJob): Promise<string>;
  /** Factory runtime adoption was retired, so no adoption can clear its recovery fence. */
  factoryRuntimeAdoptionRetired?: boolean;
  /** Computes the exact plan for a session host operation from the coordinator's configuration. */
  sessionHostPlan?(operation: SessionHostOperation): Promise<SessionHostPlan>;
  /** Observes the job; detail only for the Host token and owners. */
  inspectSessionHost?(
    detail: boolean,
  ): Promise<import("@getpaseo/protocol/session-host-maintenance").SessionHostStatus>;
  /** Performs an approved session host operation, reporting its stages. */
  applySessionHost?(
    job: SessionHostJob,
    reportStage: (stage: "applying" | "verifying") => void,
  ): Promise<{
    detail: string;
    host?: SessionHostJob["host"];
    previousHost?: SessionHostJob["previousHost"];
    forced?: boolean;
  }>;
  validateHelperRollback?(job: NativeHelperJob, failed: NativeHelperJob): Promise<void>;
  verifyHelperRecovery?(job: NativeHelperJob): Promise<string>;
  validateHelperPlan?(plan: NativeHelperPlan): Promise<void>;
  installHelper?(
    job: NativeHelperJob,
    reportPhase: (stage: "installing" | "verifying") => void,
    recordInstaller: (pid: number) => void,
    recordInstallerExit: (exit: NativeHelperInstallerExit) => void,
    recordPrevious: (previous: NativeHelperProcessIdentity | null) => void,
  ): Promise<string>;
  supervisorPlan?(): string | undefined;
  restartSupervisor?(job: RestartJob): Promise<string>;
  /** Wraps every approved Dev dispatch, for Factory's checks before and after it. */
  guardDevRestart?(job: RestartJob, dispatch: () => Promise<string | null>): Promise<string | null>;
  /** Digest of the one-time Host launcher update, when it is configured and not yet applied. */
  hostLauncherPlan?(): string | undefined;
  updateHostLauncher?(job: RestartJob): Promise<string>;
  /** Digest of the configured Docker engine restart plan, when it is executable. */
  engineRecoveryPlan?(): string | undefined;
  recoverEngine?(job: RestartJob): Promise<string>;
  engineRestartPlan?(): string | undefined;
  restartEngine?(job: RestartJob): Promise<string>;
  /** Digest of the configured Dev boot-entry switch plan, when it is executable. */
  bootEntrySwitchPlan?(): string | undefined;
  switchBootEntry?(job: RestartJob): Promise<string>;
  supportsUpdate?(target: RestartJob["target"]): boolean;
  sourceBase?(target: RestartJob["target"]): string;
  sourceWeb?(target: RestartJob["target"]): string;
  prepareUpdate?(
    contributions: SourceContribution[],
    target: RestartJob["target"],
  ): Promise<{ batch: SourceBatch; update?: SourceUpdate }>;
  captureDevRepair?(contributions: SourceContribution[]): DevRepairCapture;
  prepareDevRepair?(
    capture: DevRepairCapture,
    contributions: SourceContribution[],
  ): Promise<SourceUpdate>;
  prepareCooperativePreparation?(job: RestartJob): Promise<CooperativeDrainPreparation>;
  dispatchCooperativePreparation?(job: RestartJob): Promise<void>;
  observeCooperativePreparation?(job: RestartJob): Promise<CooperativeDrainPreparation>;
  prepareInstallation?(job: RestartJob): Promise<void>;
  verifyPreparedInstallation?(job: RestartJob, options?: { signal?: AbortSignal }): Promise<void>;
  /** Final independent evidence after the locked running reservation. */
  verifyDispatch?(job: RestartJob): Promise<void>;
  installUpdate?(job: RestartJob, options: InstallUpdateOptions): Promise<string>;
  verifyLateHostUpdate?(job: RestartJob): Promise<"installed" | "published">;
  /**
   * keepTerminals is set only by a Host source update whose candidate and previous
   * releases both re-link surviving services; see host-install-terminals.ts.
   */
  restart(
    target: RestartJob["target"],
    options?: {
      keepTerminals?: boolean;
      /** Called with what happened to terminals when keepTerminals was asked for. */
      onTerminals?: (outcome: import("./host-install-terminals.js").KeepTerminalsOutcome) => void;
    },
  ): Promise<string>;
  inspect?(target: RestartJob["target"]): Promise<RestartImpact>;
  restartWhenIdle?(target: RestartJob["target"]): Promise<string | null>;
  /**
   * Holds new messages on the target. With `stopAt`, an installation's deadline in epoch
   * milliseconds, a target that can stop turns tells its running agents that time and answers
   * true; any other answer means it only holds, as before.
   */
  holdCurrentTurns?(
    target: RestartJob["target"],
    requestId: string,
    stopAt?: number,
  ): Promise<boolean | void>;
  /** Stops the turns still running under a hold whose announced stop time has passed. */
  stopHeldTurns?(target: RestartJob["target"], requestId: string): Promise<boolean>;
  /** Independently inspected process birth and boot identity, only for initial migration. */
  initialActivationInstance?(job: RestartJob): Promise<string>;
  releaseCurrentTurns?(target: RestartJob["target"], requestId: string): Promise<void>;
  /** False when the target cannot hold durable continuation, e.g. an older daemon. */
  restartContinuationAvailable?(target: RestartJob["target"]): Promise<boolean>;
  captureRestartContinuation?(target: RestartJob["target"], requestId: string): Promise<void>;
  releaseRestartContinuation?(
    target: RestartJob["target"],
    requestId: string,
    outcome: "ready" | "cancelled",
  ): Promise<boolean>;
}

export function supportsAutomaticMaintenance(executor: RestartExecutor): boolean {
  return Boolean(
    executor.inspect &&
    executor.holdCurrentTurns &&
    executor.releaseCurrentTurns &&
    executor.restartWhenIdle,
  );
}

export class RestartRequestError extends Error {}

/** Messages written for the owner pass through; anything else gets a safe, generic detail. */
const SESSION_HOST_REQUEST_DETAILS: Record<SessionHostOperation, string> = {
  "session-host-install":
    "Review this exact session host job. Installing it never turns the durable sessions setting on.",
  "session-host-remove":
    "Review removing the session host job. Removal is refused while the setting is on or sessions run.",
  "session-host-restart":
    "Review restarting the session host on the installed release. Every hosted turn running at that moment is interrupted and continues on the new host; the job and the setting are unchanged.",
};

function sessionHostFailureDetail(error: unknown): string {
  if (
    error instanceof SessionHostJobError ||
    error instanceof SessionHostReleaseRefused ||
    error instanceof RestartRequestError ||
    error instanceof LaunchctlError
  )
    return error.message;
  return "The session host operation failed. Inspect its status before retrying.";
}

function validateSourceDecision(job: RestartJob, decision: RestartDecision, updateSha256?: string) {
  if ((job.update || job.sourceBatch) && decision !== "reject" && decision !== "cancel") {
    // A single reviewed update may finish current turns first, as automatic Host updates do:
    // that path holds new work, builds the candidate, then restarts when idle. Release upgrades
    // approved to install after current work use it. Combined batches stay immediate.
    const finishUpdate = decision === "finish-current-turns" && !job.sourceBatch;
    if (
      (decision !== "approve" && !finishUpdate) ||
      !job.update ||
      updateSha256 !== job.update.sha256
    )
      throw new RestartRequestError(
        "Review and approve this exact source update. Only single updates can finish current turns first.",
      );
  }
}

/** The coordinator owns this queue, so daemon restarts cannot destroy the receipt. */
function requestPredatesPolicy(
  job: RestartJob,
  threshold: number,
  standing: Omit<StandingRestartDecision, "requestRevision"> | null | undefined,
): boolean {
  return Date.parse(job.createdAt) < threshold && !standing?.activationStep;
}

// Only this closed vocabulary may cross from release errors into receipts.
// Error fields remain untrusted even when they resemble codes or owner actions.
const releaseFailures = [
  "Release timed out.",
  "Release connection refused or unreachable.",
  "Daemon RPC release failed.",
  "Unclassified release failure; consult the coordinator log.",
] as const;
type ReleaseFailure = (typeof releaseFailures)[number];

function releaseFailure(error: unknown): ReleaseFailure {
  const fields = error !== null && typeof error === "object" ? error : {};
  const code = "code" in fields ? fields.code : undefined;
  if (code === "ETIMEDOUT") return releaseFailures[0];
  if (code === "ECONNREFUSED" || code === "ENETUNREACH" || code === "EHOSTUNREACH")
    return releaseFailures[1];
  if ("name" in fields && fields.name === "DaemonRpcError") return releaseFailures[2];
  let message = typeof error === "string" ? error : "";
  if (error instanceof Error) message = error.message;
  // Recognize the client's existing timeout without retaining any message text.
  if (/^Timeout waiting for message \(\d{1,9}ms\)(?:$|[\r\n])/.test(message.slice(0, 4096)))
    return releaseFailures[0];
  return releaseFailures[3];
}

// Reads project old free-text failures without writing or changing the snapshot.
// Retries persist canonical, deduplicated events from the four fixed categories.
function holdReleaseDetail(job: RestartJob, failure?: ReleaseFailure): string {
  const bounded = job.detail.slice(0, 8192);
  const marker =
    /\nHold release (failures:|initially failed(?: \(untrusted daemon diagnostic\))?: )/;
  const match = marker.exec(bounded);
  let outcome = match ? bounded.slice(0, match.index) : job.detail;
  const legacyWaiting = outcome === "Waiting for the environment to release its restart hold.";
  if (!match && failure === undefined) {
    if (legacyWaiting && job.status === "succeeded" && job.holdReleased)
      return "Restart completed and its hold was released.";
    return job.detail;
  }
  if (legacyWaiting && job.status === "succeeded") outcome = "Restart completed.";
  outcome = outcome.slice(0, 1024);
  const failures = new Set<ReleaseFailure>();
  if (match) {
    const history = bounded.slice(match.index + match[0].length);
    if (match[1] === "failures:") {
      for (const line of history.split("\n")) {
        const known = releaseFailures.find((value) => line === value);
        if (known) failures.add(known);
      }
      if (!failures.size) failures.add(releaseFailures[3]);
    } else {
      // Earlier receipts have no trustworthy structure within their diagnostic.
      // Classify only the first failure; never replay apparent embedded events.
      failures.add(releaseFailure(history));
    }
  }
  if (failure !== undefined) failures.add(failure);
  const confirmation =
    job.holdReleased && failure === undefined ? "\nHold release confirmed after retry." : "";
  return `${outcome}\nHold release failures:\n${[...failures].join("\n")}${confirmation}`;
}

export class InstallationRestarts {
  private operationalActivitySink: OperationalActivitySink | null = null;
  private readonly progress: NonNullable<RestartStartupOptions["progress"]>;
  private readonly dispatchDeadlineMs: number;
  private readonly hostPhaseState: RestartStartupOptions["hostPhaseState"];
  private readonly observedFailedAt = new Map<string, number>();
  private readonly memoryRecovery = new Map<string, HostRecovery>();
  private readonly memoryObservations = new Map<string, HostObservation>();
  private readonly memoryPhases = new Map<string, HostPhase>();
  private readonly hostBuildDeadlineMs: number;
  private readonly finishTurnsDeadlineMs: number;
  private readonly afterHoldDeadline: "auto" | "ask";
  private readonly holdState: RestartStartupOptions["holdState"];
  /** Coordinator-private: when each waiting finish-current-turns hold began. */
  private readonly holds = new Map<string, HoldRecord>();
  /** When each installation's hold was first tried without the target accepting it. */
  private readonly holdAttempts = new Map<string, number>();
  /** The last holder set logged per job, so only changes are logged. */
  private readonly loggedHolders = new Map<string, string>();
  private readonly progressState: RestartProgressStore | undefined;
  /** Coordinator-private step history per job, recorded from this coordinator's transitions. */
  private progressRecords = new Map<string, RestartProgressRecord>();
  private progressWriteFailed = false;
  private jobs: RestartJob[];
  private helpers: NativeHelperJob[];
  private monitors: PreviewMonitorJob[];
  private brokers: PreviewBrokerJob[];
  private brokerDeployments: PreviewBrokerDeploymentJob[];
  private sessionHosts: SessionHostJob[];
  private snapshot: LifecycleJob[];
  private active = false;
  private running = false;
  private readonly candidateChecks = new Map<string, AbortController>();
  private readonly brokerObservationAfter = new Map<string, number>();
  private refreshingImpacts = false;
  private preparing = false;
  private readonly impactCache = new Map<RestartJob["target"], RestartImpact>();

  constructor(
    private readonly journal: RestartJournal,
    private readonly executor: RestartExecutor,
    private readonly now: () => number = Date.now,
    private readonly approvalPolicy: RestartApprovalPolicy = {},
    startup: RestartStartupOptions = { fenced: false },
  ) {
    this.progress = startup.progress ?? (() => {});
    this.dispatchDeadlineMs = startup.dispatchDeadlineMs ?? DISPATCH_READINESS_DEADLINE_MS;
    this.hostPhaseState = startup.hostPhaseState;
    this.hostBuildDeadlineMs = startup.hostBuildDeadlineMs ?? 2 * 60 * 60_000;
    this.finishTurnsDeadlineMs = startup.finishTurnsDeadlineMs ?? FINISH_TURNS_DEADLINE_MS;
    this.afterHoldDeadline = startup.afterHoldDeadline ?? "ask";
    this.holdState = startup.holdState;
    try {
      const saved = z.record(z.string(), HoldRecordSchema).safeParse(startup.holdState?.read());
      if (saved.success)
        for (const [id, record] of Object.entries(saved.data)) this.holds.set(id, record);
    } catch {
      // An unreadable record only restarts the deadline from now.
    }
    this.progressState = startup.progressState;
    const loaded = loadRestartProgress(startup.progressState);
    this.progressRecords = loaded.progress;
    if (loaded.discarded)
      this.progress("Restart progress history was unreadable; starting a fresh history", {
        reason: loaded.discarded,
      });
    this.snapshot = journal.read();
    this.jobs = this.snapshot.filter(
      (job): job is RestartJob => job.target === "host" || job.target === "container-daemon",
    );
    this.helpers = this.snapshot.filter(
      (job): job is NativeHelperJob => job.target === "native-helper",
    );
    this.monitors = this.snapshot.filter(
      (job): job is PreviewMonitorJob => job.target === "preview-monitor",
    );
    this.brokers = this.snapshot.filter(
      (job): job is PreviewBrokerJob => job.target === "preview-broker",
    );
    this.brokerDeployments = this.snapshot.filter(
      (job): job is PreviewBrokerDeploymentJob => job.target === "preview-broker-deployment",
    );
    this.sessionHosts = this.snapshot.filter(
      (job): job is SessionHostJob => job.target === "session-host",
    );
    // Jobs already under way get no invented times: see reconstructed histories.
    this.observeProgress(true);
    if (!startup.fenced) this.activate();
  }

  private loadState(): void {
    this.snapshot = this.journal.read();
    this.jobs = this.snapshot.filter(
      (job): job is RestartJob => job.target === "host" || job.target === "container-daemon",
    );
    this.helpers = this.snapshot.filter(
      (job): job is NativeHelperJob => job.target === "native-helper",
    );
    this.monitors = this.snapshot.filter(
      (job): job is PreviewMonitorJob => job.target === "preview-monitor",
    );
    this.brokers = this.snapshot.filter(
      (job): job is PreviewBrokerJob => job.target === "preview-broker",
    );
    this.brokerDeployments = this.snapshot.filter(
      (job): job is PreviewBrokerDeploymentJob => job.target === "preview-broker-deployment",
    );
    this.sessionHosts = this.snapshot.filter(
      (job): job is SessionHostJob => job.target === "session-host",
    );
    this.observeProgress();
  }

  /** Only the verified coordinator handoff releases this startup fence. */
  activate(): void {
    if (this.active) return;
    if (JSON.stringify(this.journal.read()) !== JSON.stringify(this.snapshot))
      throw new RestartRequestError("Restart journal changed while startup was fenced");
    // A coordinator crash leaves execution ambiguous. Never replay a disruptive action.
    const recovered = this.jobs.map((job): RestartJob => {
      if (
        job.status === "running" &&
        (job.standingInterruption || job.workerLaunch || this.canObserveHostUpdate(job))
      )
        return job;
      if (job.status === "pending" && job.devRepairs?.at(-1)?.status === "preparing") {
        return {
          ...job,
          revision: randomUUID(),
          devRepairs: job.devRepairs.map((attempt) =>
            attempt.status === "preparing"
              ? {
                  ...attempt,
                  status: "failed" as const,
                  detail: "Preparation interrupted. Capture a new repair.",
                }
              : attempt,
          ),
          detail:
            "Dev repair preparation interrupted. Capture a new repair; no restart was approved.",
        };
      }
      // Retry inert validation once after a coordinator upgrade. Never carry an
      // approval into a recomputed batch or replay dispatched installation work.
      if (job.status === "pending" && job.sourceBatch?.status === "conflict") {
        return {
          ...job,
          revision: randomUUID(),
          update: undefined,
          sourceBatch: { ...job.sourceBatch, status: "preparing" as const },
          detail: "Rechecking source contributions",
        };
      }
      if (job.status === "approved" && job.updatePreparation === "preparing")
        return {
          ...job,
          status: "failed",
          detail:
            "Source preparation interrupted before activation. Prepare a new update; the running release was not changed.",
        };
      if (job.status === "approved" && job.whenIdle) return job;
      if (job.status !== "running" && job.status !== "approved") return job;
      return {
        ...job,
        ...(job.status === "running" && job.factoryRuntimePlanSha256
          ? { factoryRuntimeRecoveryRequired: true }
          : {}),
        status: "failed",
        detail: "Coordinator interrupted. Inspect target and request a new restart.",
      };
    });
    const helpers = this.helpers.map((job): NativeHelperJob => {
      if (["approved", "running"].includes(job.status))
        return {
          ...job,
          status: "failed",
          stage: "recovery_required",
          detail: "Coordinator interrupted. Inspect helper selection before preparing recovery.",
        };
      if (job.stage === "preparing" && job.status === "pending")
        return {
          ...job,
          status: "failed",
          detail: "Preparation interrupted. Prepare a new helper request.",
        };
      return job;
    });
    const brokers = this.brokers.map((job): PreviewBrokerJob => {
      if (job.status === "approved" || job.status === "running")
        return {
          ...job,
          status: "failed",
          stage: "recovery_required",
          detail:
            "Coordinator interrupted. Inspect retained broker receipt; never replay or roll back automatically.",
        };
      if (job.status === "pending" && job.stage === "preparing")
        return {
          ...job,
          status: "failed",
          detail: "Preparation interrupted. Prepare a new broker request.",
        };
      return job;
    });
    const brokerDeployments = this.brokerDeployments.map((job): PreviewBrokerDeploymentJob => {
      if (job.status === "approved" || job.status === "running")
        return {
          ...job,
          status: "failed",
          stage: "recovery_required",
          detail:
            "Consumer deployment interrupted. Observe retained native receipts; never replay.",
        };
      if (job.status === "pending" && job.stage === "preparing")
        return { ...job, status: "failed", detail: "Consumer preparation interrupted" };
      return job;
    });
    const monitors = this.monitors.map((job): PreviewMonitorJob => {
      if (job.status === "approved" || job.status === "running")
        return {
          ...job,
          status: "failed",
          stage: "recovery_required",
          detail:
            "Coordinator interrupted. Inspect retained monitor receipt; never replay or roll back automatically.",
        };
      if (job.status === "pending" && job.stage === "preparing")
        return {
          ...job,
          status: "failed",
          detail: "Preparation interrupted. Prepare a new monitor request.",
        };
      return job;
    });
    // An interrupted operation is never replayed. Both operations recheck everything they touch,
    // so the owner inspects the status and requests whichever one the job now needs.
    const sessionHosts = this.sessionHosts.map((job): SessionHostJob => {
      if (job.status !== "approved" && job.status !== "running") return job;
      return {
        ...job,
        status: "failed",
        stage: "failed",
        detail:
          "The coordinator restarted before this operation finished. Check the session host status before requesting it again.",
      };
    });
    this.writeState(
      this.retireAdoptionFences(recovered),
      helpers,
      monitors,
      this.listServices(),
      undefined,
      {
        sessionHosts,
        brokers,
        brokerDeployments,
      },
    );
    this.active = true;
    this.reconcilePending();
  }

  private requireActive(): void {
    if (!this.active)
      throw new RestartRequestError("Coordinator startup is fenced for maintenance");
  }

  list(): RestartJob[] {
    this.reconcilePending();
    return structuredClone(
      this.jobs.map((job) => ({
        ...job,
        detail: holdReleaseDetail(job),
        impact: this.impactCache.get(job.target),
      })),
    );
  }

  operationalSummary(): OperationalQueueObservation {
    return summarizeOperationalQueues(this.snapshot);
  }

  setOperationalActivitySink(sink: OperationalActivitySink): void {
    this.operationalActivitySink = sink;
  }

  serviceMaintenanceAvailable(): boolean {
    return Boolean(
      this.executor.maintenanceServices &&
      this.journal.mutate &&
      this.approvalPolicy.serviceAuthority,
    );
  }

  serviceMaintenanceOperations(): MaintenanceServiceJob["operation"][] {
    if (!this.serviceMaintenanceAvailable()) return [];
    return [...new Set(this.executor.maintenanceServices!.operations ?? ["replacement" as const])];
  }

  private hasServiceWork(): boolean {
    return (
      this.serviceMaintenanceAvailable() &&
      this.listServices().some((job) => ["pending", "approved", "running"].includes(job.status))
    );
  }

  requestService(
    proposal: unknown,
    reason: string,
    requestedBy: string,
    requester?: string,
  ): MaintenanceServiceJob {
    this.requireActive();
    if (!this.serviceMaintenanceAvailable())
      throw new RestartRequestError("Native maintenance is unavailable");
    const job = MaintenanceServiceJobSchema.parse({
      id: (proposal as { id?: unknown })?.id,
      revision: randomUUID(),
      target: (proposal as { target?: unknown })?.target,
      operation: (proposal as { operation?: unknown })?.operation,
      proposal,
      reason,
      requester,
      createdAt: new Date(this.now()).toISOString(),
      status: "pending",
      detail: "Native maintenance requested. Verifying source and standing authority.",
      evidence: [],
    });
    if (
      job.proposal.requestedBy !== requestedBy ||
      !this.serviceMaintenanceOperations().includes(job.operation) ||
      (job.operation === "replacement") === Boolean(job.proposal.recoveryOf)
    )
      throw new RestartRequestError(
        "Native maintenance requester or supported operation does not match",
      );
    this.journal.mutate!((previous) => {
      const retained = previous.find((item) => item.id === job.id);
      if (retained) {
        if (
          !isMaintenanceService(retained) ||
          !isDeepStrictEqual(retained.proposal, job.proposal) ||
          retained.reason !== reason ||
          retained.requester !== requester
        )
          throw new RestartRequestError("Request identity belongs to different maintenance");
        return [...previous];
      }
      return [...previous, job];
    });
    return structuredClone(this.listServices().find((item) => item.id === job.id)!);
  }

  cancelService(id: string, revision: string): MaintenanceServiceJob {
    this.requireActive();
    const job = this.listServices().find((item) => item.id === id);
    if (
      !job ||
      job.revision !== revision ||
      !["pending", "approved"].includes(job.status) ||
      job.reservation
    )
      throw new RestartRequestError("Maintenance changed or was already dispatched");
    const next = {
      ...job,
      revision: randomUUID(),
      status: "rejected" as const,
      detail: "Maintenance cancelled before dispatch.",
    };
    this.replaceService(job, next);
    return structuredClone(next);
  }

  // Reporting may read retained receipts without admitting their journal as evaluated state.
  listBrokerDeployments(): PreviewBrokerDeploymentJob[] {
    return structuredClone(
      this.journal
        .read()
        .filter(
          (job): job is PreviewBrokerDeploymentJob => job.target === "preview-broker-deployment",
        ),
    );
  }

  async brokerDeploymentAvailable(): Promise<boolean> {
    return this.executor.brokerDeployment?.brokerDeploymentCompatible() ?? false;
  }

  private deploymentWorkflow(preparation = false): PreviewBrokerDeploymentWorkflow {
    const executor = this.executor.brokerDeployment;
    let reserved = this.snapshot;
    const deployments = (snapshot: readonly LifecycleJob[]) =>
      snapshot.filter(
        (job): job is PreviewBrokerDeploymentJob => job.target === "preview-broker-deployment",
      );
    const retainEvaluatedWrite = ({
      previous,
      committed,
      expected,
      written,
    }: {
      previous: readonly LifecycleJob[];
      committed: LifecycleJob[];
      expected: LifecycleJob | undefined;
      written: PreviewBrokerDeploymentJob | undefined;
    }) => {
      // A no-op bookkeeping mutation cannot import a competing decision or revision.
      if (!written) return;
      if (isDeepStrictEqual(this.snapshot, previous)) {
        this.snapshot = committed;
        this.brokerDeployments = deployments(committed);
        return;
      }
      // Retain only our durable outcome so legacy queue writes cannot revert it. Foreign
      // records and ordering remain unevaluated; full-journal reservations still refuse them.
      const retained = committed.find((job) => job.id === written.id);
      if (!retained || retained.target !== "preview-broker-deployment") return;
      const cached = this.snapshot.find((job) => job.id === written.id);
      if (!expected || !isDeepStrictEqual(cached, expected)) return;
      this.snapshot = this.snapshot.map((job) => (job.id === retained.id ? retained : job));
      this.brokerDeployments = this.brokerDeployments.map((job) =>
        job.id === retained.id && isDeepStrictEqual(job, expected) ? retained : job,
      );
    };
    const current = () => {
      if (!isDeepStrictEqual(this.journal.read(), reserved))
        throw new BrokerDeploymentReservationChanged();
      return reserved;
    };
    return new PreviewBrokerDeploymentWorkflow({
      requireActive: () => this.requireActive(),
      snapshot: current,
      requestExists: (id) => current().some((job) => job.id === id),
      // Fresh receipts are only for preparation resubmission/reporting. Decisions and dispatch
      // use the evaluated reservation, even if a status read has observed newer disk state.
      jobs: () => (preparation ? this.listBrokerDeployments() : deployments(reserved)),
      replace: (job) => {
        if (!this.journal.mutate)
          throw new BrokerDeploymentRefused("Atomic deployment journal is unavailable");
        let committed = reserved;
        const activity = this.operationalActivitySink ? createOperationalActivityBatch() : null;
        this.journal.mutate((previous) => {
          this.requireActive();
          if (!isDeepStrictEqual(previous, reserved))
            throw new BrokerDeploymentReservationChanged();
          const next = previous.some((prior) => prior.id === job.id)
            ? previous.map((prior) => (prior.id === job.id ? job : prior))
            : [...previous, job];
          committed = parseLifecycleJournal(next);
          activity?.change(
            previous.find((prior) => prior.id === job.id),
            job,
          );
          return next;
        });
        retainEvaluatedWrite({
          previous: reserved,
          committed,
          expected: reserved.find((prior) => prior.id === job.id),
          written: job,
        });
        reserved = committed;
        if (activity && this.operationalActivitySink)
          activity.flush(this.operationalActivitySink, this.now);
      },
      refreshPreparation: (job) => {
        const fresh = this.journal.read();
        const retained = fresh.find((item) => item.id === job.id);
        // A competing change to this request cannot acquire a new reservation.
        if (!isDeepStrictEqual(retained, job)) return false;
        reserved = fresh;
        return true;
      },
      failPreparation: (job, reason) => {
        const activity = this.operationalActivitySink ? createOperationalActivityBatch() : null;
        if (!this.journal.mutate)
          throw new BrokerDeploymentRefused("Atomic deployment journal is unavailable");
        let written: PreviewBrokerDeploymentJob | undefined;
        let prior: readonly LifecycleJob[] = [];
        let committed: LifecycleJob[] = [];
        this.journal.mutate((previous) => {
          this.requireActive();
          prior = previous;
          const next = previous.map((retained) => {
            if (
              retained.id !== job.id ||
              retained.target !== "preview-broker-deployment" ||
              retained.revision !== job.revision ||
              retained.planSha256 !== job.planSha256 ||
              !isDeepStrictEqual(retained.plan, job.plan) ||
              retained.reason !== job.reason ||
              retained.status !== "pending" ||
              retained.stage !== "preparing" ||
              retained.approvedAt !== undefined
            )
              return retained;
            const failure = `Consumer preparation refused: ${reason}`;
            const detail =
              retained.detail === job.detail ? failure : `${retained.detail} ${failure}`;
            const failed: PreviewBrokerDeploymentJob = { ...retained, status: "failed", detail };
            written = failed;
            activity?.change(retained, failed);
            return failed;
          });
          committed = parseLifecycleJournal(next);
          return next;
        });
        retainEvaluatedWrite({ previous: prior, committed, expected: job, written });
        if (activity && this.operationalActivitySink)
          activity.flush(this.operationalActivitySink, this.now);
        const retained = this.listBrokerDeployments().find((item) => item.id === job.id);
        if (!retained)
          throw new BrokerDeploymentRefused("Deployment request is no longer retained");
        return retained;
      },
      executor,
      now: this.now,
    });
  }

  async prepareBrokerDeployment(
    input: unknown,
    requestedBy: string,
  ): Promise<PreviewBrokerDeploymentJob> {
    return this.deploymentWorkflow(true).prepare(input, requestedBy);
  }

  decideBrokerDeployment(input: unknown): PreviewBrokerDeploymentJob {
    const job = this.deploymentWorkflow().decide(input);
    // An owner approval replaces any delegated one, so a later revocation cannot cancel it.
    if (job.status === "approved")
      this.approvalPolicy.brokerDelegationEvidence?.deployment.delete(job.id);
    return job;
  }

  async observeBrokerDeployment(id: string): Promise<void> {
    await this.deploymentWorkflow().observe(id);
  }

  listBrokers(): PreviewBrokerJob[] {
    return structuredClone(this.brokers);
  }

  private replaceBroker(next: PreviewBrokerJob): void {
    this.requireActive();
    const brokers = this.brokers.some((job) => job.id === next.id)
      ? this.brokers.map((job) => (job.id === next.id ? next : job))
      : [...this.brokers, next];
    this.writeState(this.jobs, this.helpers, this.monitors, this.listServices(), undefined, {
      brokers,
    });
  }

  async prepareBroker(input: unknown, requestedBy: string): Promise<PreviewBrokerJob> {
    this.requireActive();
    if (requestedBy !== "host-agent")
      throw new RestartRequestError("Broker preparation requires Host access");
    if (
      !this.executor.validateBrokerPlan ||
      !this.executor.installBroker ||
      !(await this.executor.brokerCompatible?.())
    )
      throw new RestartRequestError(
        "Broker maintenance requires compatible selected and recovery coordinators",
      );
    const prepared = PreviewBrokerPreparationSchema.parse(input);
    const planSha256 = createHash("sha256").update(JSON.stringify(prepared.plan)).digest("hex");
    const existing = this.snapshot.find((job) => job.id === prepared.id);
    if (existing) {
      if (
        existing.target !== "preview-broker" ||
        existing.planSha256 !== planSha256 ||
        existing.reason !== prepared.reason
      )
        throw new RestartRequestError("Request identity belongs to different work");
      return structuredClone(existing);
    }
    const job: PreviewBrokerJob = {
      ...prepared,
      target: "preview-broker",
      operation: prepared.plan.operation,
      revision: randomUUID(),
      requestedBy: "host-agent",
      createdAt: new Date(this.now()).toISOString(),
      planSha256,
      status: "pending",
      stage: "preparing",
      detail: "Verifying reviewed broker channel identities and exact config hashes",
    };
    this.replaceBroker(job);
    try {
      await this.executor.validateBrokerPlan(structuredClone(job.plan));
      if (this.brokers.find((item) => item.id === job.id)?.status === "pending")
        this.replaceBroker({
          ...job,
          stage: "prepared",
          detail: "Review this exact broker channel migration. Agents keep running.",
        });
    } catch {
      if (this.brokers.find((item) => item.id === job.id)?.status === "pending")
        this.replaceBroker({
          ...job,
          status: "failed",
          detail: "Broker preparation failed. Inspect artifacts and prepare a new request.",
        });
    }
    return this.listBrokers().find((item) => item.id === job.id)!;
  }

  decideBroker(input: unknown): PreviewBrokerJob {
    const job = this.decideBrokerRecord(input);
    // An owner approval replaces any delegated one, so a later revocation cannot cancel it.
    if (job.status === "approved")
      this.approvalPolicy.brokerDelegationEvidence?.rebind.delete(job.id);
    return job;
  }

  private decideBrokerRecord(input: unknown): PreviewBrokerJob {
    this.requireActive();
    const decision = PreviewBrokerDecisionSchema.parse(input);
    const job = this.brokers.find((item) => item.id === decision.id);
    if (
      !job ||
      job.revision !== decision.revision ||
      job.planSha256 !== decision.planSha256 ||
      createHash("sha256").update(JSON.stringify(job.plan)).digest("hex") !== job.planSha256
    )
      throw new RestartRequestError("Broker request changed. Review its exact revision and bytes.");
    if (decision.decision === "cancel") {
      if (!["pending", "approved"].includes(job.status))
        throw new RestartRequestError("Broker request already dispatched or decided");
      this.replaceBroker({
        ...job,
        status: "rejected",
        detail: "Broker channel migration canceled",
      });
    } else {
      if (job.status !== "pending" || job.stage !== "prepared")
        throw new RestartRequestError("Broker is not ready for approval");
      this.replaceBroker({
        ...job,
        status: "approved",
        approvedAt: new Date(this.now()).toISOString(),
        detail: "Exact broker channel migration approved",
      });
    }
    return this.listBrokers().find((item) => item.id === job.id)!;
  }

  private brokerRecoveryRequired(): boolean {
    return [...this.brokers, ...this.brokerDeployments].some(
      (job) => job.status === "running" || job.stage === "recovery_required",
    );
  }

  private previewRecoveryRequired(): boolean {
    return this.monitorRecoveryRequired() || this.brokerRecoveryRequired();
  }

  private async reconcileBrokerOutcomes(): Promise<void> {
    if (!this.executor.observeBrokerOutcome) return;
    for (const job of this.brokers.filter(
      (item) => item.stage === "recovery_required" && item.approvedAt,
    )) {
      if ((this.brokerObservationAfter.get(job.id) ?? 0) > this.now()) continue;
      // Reuse the existing drain, but bound repeated executable hashing/lock probes.
      this.brokerObservationAfter.set(job.id, this.now() + 30_000);
      try {
        const observation = PreviewBrokerObservationSchema.parse(
          await this.executor.observeBrokerOutcome(structuredClone(job)),
        );
        const current = this.brokers.find((item) => item.id === job.id);
        if (
          !current ||
          current.revision !== job.revision ||
          current.stage !== "recovery_required" ||
          observation.id !== job.id ||
          observation.planSha256 !== job.planSha256
        )
          continue;
        if (JSON.stringify(current.observation) === JSON.stringify(observation)) continue;
        const committed = observation.kind === "committed";
        if (committed) this.brokerObservationAfter.delete(job.id);
        let detail =
          "Broker commitment remains unresolved. Preserve evidence; never replay or roll back automatically.";
        if (committed)
          detail =
            "Shared activation commit verified after an uncertain response. No effect was replayed. Service availability still requires acceptance.";
        else if (observation.kind === "precommit-held")
          detail =
            "Both consumers remain fenced before commitment. Preserve evidence for separately reviewed recovery.";
        this.replaceBroker({
          ...current,
          observation,
          status: committed ? "succeeded" : "failed",
          stage: committed ? "succeeded" : "recovery_required",
          detail,
        });
      } catch {
        // Inability to observe is not permission to change selection or release the fence.
      }
    }
  }

  /**
   * With `delegated`, dispatches a pending request the full grant approved: its record stays
   * pending through validation, so a rolled-back coordinator waits for the owner, and the claim
   * below rechecks the evidence and writes pending straight to running in one journal write. The
   * spent evidence is removed on the next admission pass, once the record is no longer pending.
   */
  private async dispatchBroker(job: PreviewBrokerJob, delegated = false): Promise<void> {
    try {
      if (
        !this.executor.validateBrokerPlan ||
        !this.executor.installBroker ||
        !(await this.executor.brokerCompatible?.())
      )
        throw new Error("Broker execution unavailable");
      if (createHash("sha256").update(JSON.stringify(job.plan)).digest("hex") !== job.planSha256)
        throw new Error("Broker plan changed");
      await this.executor.validateBrokerPlan(structuredClone(job.plan));
      let current = this.brokers.find((item) => item.id === job.id);
      if (!current || current.revision !== job.revision) return;
      if (delegated) {
        // Revoked, rotated or changed during validation: nothing starts.
        if (!this.delegatedBrokerReady("rebind", current)) return;
        // Claimed in memory and written once as running below: no approved record is ever
        // persisted for delegated work, so a crash leaves it pending or running, never replayable.
        current = { ...current, approvedAt: new Date(this.now()).toISOString() };
      } else if (current.status !== "approved") return;
      const dispatched: PreviewBrokerJob = {
        ...current,
        status: "running",
        stage: "dispatch_pending",
        detail: "Migrating approved broker channel identities and verifying shared commitment",
      };
      this.replaceBroker(dispatched); // Durable dispatch intent before any write.
      const detail = await this.executor.installBroker(structuredClone(dispatched));
      this.replaceBroker({
        ...dispatched,
        status: "succeeded",
        stage: "succeeded",
        detail,
      });
    } catch {
      const current = this.brokers.find((item) => item.id === job.id)!;
      if (current.status === "rejected") return;
      this.replaceBroker({
        ...current,
        status: "failed",
        stage: current.status === "running" ? "recovery_required" : "prepared",
        detail:
          current.status === "running"
            ? "Broker outcome is uncertain. Inspect retained bytes and receipt. Never replay or roll back automatically."
            : "Broker validation failed before dispatch. Prepare a new request.",
      });
    }
  }

  listMonitors(): PreviewMonitorJob[] {
    return this.monitors.map(publicNativeJob);
  }

  private replaceMonitor(next: PreviewMonitorJob): void {
    this.requireActive();
    this.writeState(
      this.jobs,
      this.helpers,
      this.monitors.some((job) => job.id === next.id)
        ? this.monitors.map((job) => (job.id === next.id ? next : job))
        : [...this.monitors, next],
    );
  }

  async prepareMonitor(input: unknown, requestedBy: string): Promise<PreviewMonitorJob> {
    this.requireActive();
    if (requestedBy !== "host-agent")
      throw new RestartRequestError("Monitor preparation requires Host access");
    if (
      !this.executor.validateMonitorPlan ||
      !this.executor.installMonitor ||
      !(await this.executor.monitorCompatible?.())
    )
      throw new RestartRequestError(
        "Monitor maintenance requires compatible selected and recovery coordinators",
      );
    const prepared = PreviewMonitorPreparationSchema.parse(input);
    const planSha256 = createHash("sha256").update(JSON.stringify(prepared.plan)).digest("hex");
    const existing = this.snapshot.find((job) => job.id === prepared.id);
    if (existing) {
      if (
        existing.target !== "preview-monitor" ||
        existing.planSha256 !== planSha256 ||
        existing.reason !== prepared.reason
      )
        throw new RestartRequestError("Request identity belongs to different work");
      return publicNativeJob(existing);
    }
    const job: PreviewMonitorJob = {
      ...prepared,
      target: "preview-monitor",
      operation: prepared.plan.operation,
      revision: randomUUID(),
      requestedBy: "host-agent",
      createdAt: new Date(this.now()).toISOString(),
      planSha256,
      status: "pending",
      stage: "preparing",
      detail: "Verifying reviewed monitor bytes and selected ancestry",
    };
    this.replaceMonitor(job);
    try {
      await this.executor.validateMonitorPlan(structuredClone(job.plan));
      if (this.monitors.find((item) => item.id === job.id)?.status === "pending")
        this.replaceMonitor({
          ...job,
          stage: "prepared",
          detail: "Review this exact monitor replacement. Agents keep running.",
        });
    } catch {
      if (this.monitors.find((item) => item.id === job.id)?.status === "pending")
        this.replaceMonitor({
          ...job,
          status: "failed",
          detail: "Monitor preparation failed. Inspect artifacts and prepare a new request.",
        });
    }
    return this.listMonitors().find((item) => item.id === job.id)!;
  }

  decideMonitor(input: unknown): PreviewMonitorJob {
    this.requireActive();
    const decision = PreviewMonitorDecisionSchema.parse(input);
    const job = this.monitors.find((item) => item.id === decision.id);
    if (
      !job ||
      job.revision !== decision.revision ||
      job.planSha256 !== decision.planSha256 ||
      createHash("sha256").update(JSON.stringify(job.plan)).digest("hex") !== job.planSha256
    )
      throw new RestartRequestError(
        "Monitor request changed. Review its exact revision and bytes.",
      );
    if (decision.decision === "cancel") {
      if (!["pending", "approved"].includes(job.status))
        throw new RestartRequestError("Monitor request already dispatched or decided");
      this.replaceMonitor({
        ...job,
        status: "rejected",
        detail: "Monitor replacement canceled",
      });
    } else {
      if (job.status !== "pending" || job.stage !== "prepared")
        throw new RestartRequestError("Monitor is not ready for approval");
      this.replaceMonitor({
        ...job,
        status: "approved",
        approvedAt: new Date(this.now()).toISOString(),
        detail: "Exact monitor replacement approved",
      });
    }
    return this.listMonitors().find((item) => item.id === job.id)!;
  }

  private monitorRecoveryRequired(): boolean {
    return this.monitors.some(
      (job) => job.status === "running" || job.stage === "recovery_required",
    );
  }

  private async dispatchMonitor(job: PreviewMonitorJob): Promise<void> {
    if (!this.delegatedNativeReady(job)) return;
    try {
      if (
        !this.executor.validateMonitorPlan ||
        !this.executor.installMonitor ||
        !(await this.executor.monitorCompatible?.())
      )
        throw new Error("Monitor execution unavailable");
      if (createHash("sha256").update(JSON.stringify(job.plan)).digest("hex") !== job.planSha256)
        throw new Error("Monitor plan changed");
      await this.executor.validateMonitorPlan(structuredClone(job.plan));
      const current = this.monitors.find((item) => item.id === job.id);
      if (current?.status !== "approved" || current.revision !== job.revision) return;
      if (!this.delegatedNativeReady(current)) return;
      const dispatched: PreviewMonitorJob = {
        ...current,
        status: "running",
        stage: "dispatch_pending",
        detail: "Replacing approved monitor and verifying selected pathname",
      };
      this.replaceMonitor(dispatched); // Durable dispatch intent before any write.
      const detail = await this.executor.installMonitor(structuredClone(dispatched));
      this.replaceMonitor({
        ...dispatched,
        status: "succeeded",
        stage: "succeeded",
        detail,
      });
    } catch {
      const current = this.monitors.find((item) => item.id === job.id)!;
      if (current.status === "rejected") return;
      this.replaceMonitor({
        ...current,
        status: "failed",
        stage: current.status === "running" ? "recovery_required" : "prepared",
        detail:
          current.status === "running"
            ? "Monitor outcome is uncertain. Inspect retained bytes and receipt. Never replay or roll back automatically."
            : "Monitor validation failed before dispatch. Prepare a new request.",
      });
    }
  }

  listHelpers(): NativeHelperJob[] {
    return this.helpers.map(publicNativeJob);
  }

  listSessionHosts(): SessionHostJob[] {
    return this.sessionHosts.map(publicNativeJob);
  }

  sessionHostAvailable(): boolean {
    return Boolean(this.executor.sessionHostPlan && this.executor.applySessionHost);
  }

  /**
   * Prepares one session host operation. The coordinator derives the plan itself; the requester
   * supplies only the operation and a reason. One request may be open at a time.
   */
  async requestSessionHost(
    input: unknown,
    requestedBy: SessionHostJob["requestedBy"],
  ): Promise<SessionHostJob> {
    this.requireActive();
    if (!this.executor.sessionHostPlan || !this.executor.applySessionHost)
      throw new RestartRequestError("Session host maintenance is unavailable");
    const request = SessionHostRequestSchema.parse(input);
    const existing = this.snapshot.find((job) => job.id === request.id);
    if (existing) {
      if (
        existing.target !== "session-host" ||
        existing.operation !== request.operation ||
        existing.reason !== request.reason
      )
        throw new RestartRequestError("Request identity already belongs to different work");
      return publicNativeJob(existing);
    }
    const open = () =>
      this.sessionHosts.some((job) => ["pending", "approved", "running"].includes(job.status));
    if (open())
      throw new RestartRequestError(
        "Another session host request is still open. Decide or cancel it first.",
      );
    const plan = await this.executor.sessionHostPlan(request.operation);
    if (open())
      throw new RestartRequestError(
        "Another session host request is still open. Decide or cancel it first.",
      );
    const job: SessionHostJob = {
      target: "session-host",
      operation: request.operation,
      id: request.id,
      revision: randomUUID(),
      requestedBy,
      reason: request.reason,
      createdAt: new Date(this.now()).toISOString(),
      plan,
      planSha256: sessionHostPlanSha256(plan),
      status: "pending",
      stage: "prepared",
      detail: SESSION_HOST_REQUEST_DETAILS[request.operation],
    };
    this.replaceSessionHost(job);
    return publicNativeJob(job);
  }

  /** The owner's decision; it must name the operation and the exact plan it reviewed. */
  decideSessionHost(input: unknown): SessionHostJob {
    this.requireActive();
    const decision = SessionHostDecisionSchema.parse(input);
    const job = this.sessionHosts.find((item) => item.id === decision.id);
    if (
      !job ||
      job.revision !== decision.revision ||
      job.planSha256 !== decision.planSha256 ||
      job.operation !== decision.operation
    )
      throw new RestartRequestError("Session host request changed. Review the exact plan.");
    this.assertSessionHostPlanUnchanged(job);
    if (decision.decision === "cancel") {
      if (job.status !== "pending" && job.status !== "approved")
        throw new RestartRequestError("Session host operation already dispatched or decided");
      this.replaceSessionHost({ ...job, status: "rejected", detail: "Canceled by the owner." });
    } else {
      if (job.status !== "pending" || job.stage !== "prepared")
        throw new RestartRequestError("Session host request is not awaiting approval");
      this.replaceSessionHost({
        ...job,
        status: "approved",
        approvedAt: new Date(this.now()).toISOString(),
        detail:
          "Approved. The operation starts after pending restarts and other lifecycle work finish.",
      });
    }
    return publicNativeJob(this.sessionHosts.find((item) => item.id === job.id)!);
  }

  private assertSessionHostPlanUnchanged(job: SessionHostJob): void {
    if (sessionHostPlanSha256(job.plan) !== job.planSha256 || job.plan.operation !== job.operation)
      throw new RestartRequestError("Session host plan changed. Prepare and review a new request.");
  }

  /**
   * Writes the record before remembering it. A record the journal rejects therefore fails only
   * the operation that produced it; memory keeps the last written state and later writes succeed.
   */
  private replaceSessionHost(next: SessionHostJob): void {
    this.requireActive();
    const sessionHosts = this.sessionHosts.some((job) => job.id === next.id)
      ? this.sessionHosts.map((job) => (job.id === next.id ? next : job))
      : [...this.sessionHosts, next];
    this.writeState(this.jobs, this.helpers, this.monitors, this.listServices(), undefined, {
      sessionHosts,
    });
  }

  /** Runs one approved operation after recomputing its plan; any difference changes nothing. */
  private async dispatchSessionHost(job: SessionHostJob): Promise<void> {
    if (!this.delegatedNativeReady(job)) return;
    if (!this.executor.sessionHostPlan || !this.executor.applySessionHost) return;
    const owns = (candidate: SessionHostJob | undefined, status: SessionHostJob["status"]) =>
      candidate?.status === status && candidate.revision === job.revision;
    try {
      this.assertSessionHostPlanUnchanged(job);
      const fresh = await this.executor.sessionHostPlan(job.operation);
      if (sessionHostPlanSha256(fresh) !== job.planSha256)
        throw new RestartRequestError(
          "The session host plan changed after approval. Nothing was changed; prepare and review a new request.",
        );
      if (
        !owns(
          this.sessionHosts.find((item) => item.id === job.id),
          "approved",
        )
      )
        return;
      if (!this.delegatedNativeReady(job)) return;
      const running: SessionHostJob = {
        ...job,
        status: "running",
        stage: "dispatch_pending",
        detail: "Running the approved session host operation",
      };
      this.replaceSessionHost(running);
      const outcome = await this.executor.applySessionHost(structuredClone(running), (stage) => {
        const executing = this.sessionHosts.find((item) => item.id === job.id);
        if (!owns(executing, "running"))
          throw new RestartRequestError("Session host operation no longer owns its request");
        this.replaceSessionHost({
          ...executing!,
          stage,
          detail:
            stage === "applying"
              ? "Applying the approved session host operation"
              : "Verifying the session host",
        });
      });
      const executing = this.sessionHosts.find((item) => item.id === job.id);
      if (!owns(executing, "running")) return;
      this.replaceSessionHost({
        ...executing!,
        status: "succeeded",
        stage: "succeeded",
        detail: outcome.detail,
        ...(outcome.host ? { host: outcome.host } : {}),
        ...(outcome.previousHost ? { previousHost: outcome.previousHost } : {}),
        ...(outcome.forced ? { forcedStop: true } : {}),
      });
    } catch (error) {
      const current = this.sessionHosts.find((item) => item.id === job.id);
      if (!current || current.revision !== job.revision) return;
      if (current.status !== "approved" && current.status !== "running") return;
      this.replaceSessionHost({
        ...current,
        status: "failed",
        stage: "failed",
        detail: sessionHostFailureDetail(error),
      });
    }
  }

  async prepareHelper(input: unknown, requestedBy: string): Promise<NativeHelperJob> {
    this.requireActive();
    if (requestedBy !== "host-agent")
      throw new RestartRequestError("Helper preparation requires Host access");
    if (!this.executor.validateHelperPlan || !this.executor.installHelper)
      throw new RestartRequestError("Helper installation is unavailable");
    const prepared = NativeHelperPreparationSchema.parse(input);
    const planSha256 = createHash("sha256").update(JSON.stringify(prepared.plan)).digest("hex");
    const existing = this.snapshot.find((job) => job.id === prepared.id);
    if (existing) {
      if (
        existing.target !== "native-helper" ||
        existing.planSha256 !== planSha256 ||
        existing.reason !== prepared.reason
      )
        throw new RestartRequestError("Request identity already belongs to different work");
      return publicNativeJob(existing);
    }
    const job: NativeHelperJob = {
      ...prepared,
      target: "native-helper",
      operation: prepared.plan.operation,
      revision: randomUUID(),
      requestedBy: "host-agent",
      createdAt: new Date(this.now()).toISOString(),
      planSha256,
      status: "pending",
      stage: "preparing",
      detail: "Verifying the prepared helper artifact",
    };
    this.replaceHelper(job);
    try {
      await this.executor.validateHelperPlan(structuredClone(job.plan));
      const current = this.helpers.find((item) => item.id === job.id);
      if (current?.status === "pending" && current.revision === job.revision)
        this.replaceHelper({
          ...job,
          stage: "prepared",
          detail: "Review this exact helper installation. Agent daemons stay running.",
        });
    } catch {
      const current = this.helpers.find((item) => item.id === job.id);
      if (current?.status === "pending" && current.revision === job.revision)
        this.replaceHelper({
          ...job,
          status: "failed",
          detail: "Helper preparation failed. Inspect the artifact and prepare a new request.",
        });
    }
    return publicNativeJob(this.helpers.find((item) => item.id === job.id)!);
  }

  decideHelper(input: unknown): NativeHelperJob {
    this.requireActive();
    const decision = NativeHelperDecisionSchema.parse(input);
    const job = this.helpers.find((item) => item.id === decision.id);
    if (
      !job ||
      job.revision !== decision.revision ||
      job.planSha256 !== decision.planSha256 ||
      job.operation !== decision.operation
    )
      throw new RestartRequestError("Helper request changed. Review the exact prepared artifact.");
    if (decision.decision === "cancel") {
      if (!["pending", "approved"].includes(job.status))
        throw new RestartRequestError("Helper operation already dispatched or decided");
      this.replaceHelper({ ...job, status: "rejected", detail: "Helper installation canceled" });
    } else {
      this.assertHelperPlanUnchanged(job);
      if (job.status !== "pending" || job.stage !== "prepared")
        throw new RestartRequestError("Helper request is not ready for approval");
      this.replaceHelper({
        ...job,
        status: "approved",
        approvedAt: new Date(this.now()).toISOString(),
        detail: "Helper installation approved",
      });
    }
    return publicNativeJob(this.helpers.find((item) => item.id === job.id)!);
  }

  /** Owner-authenticated read-only recovery; never dispatches another install. */
  async verifyHelperRecovery(input: unknown): Promise<NativeHelperJob> {
    this.requireActive();
    const decision = NativeHelperRecoveryDecisionSchema.parse(input);
    if (this.running || this.preparing)
      throw new RestartRequestError("Another lifecycle operation is active");
    if (!this.executor.verifyHelperRecovery)
      throw new RestartRequestError("Helper recovery verification is unavailable");
    const job = this.helpers.find((item) => item.id === decision.id);
    if (
      !job ||
      job.revision !== decision.revision ||
      job.planSha256 !== decision.planSha256 ||
      job.status !== "failed" ||
      job.stage !== "recovery_required"
    )
      throw new RestartRequestError("Recovery request changed. Inspect the current receipt.");
    this.assertHelperPlanUnchanged(job);
    if (
      this.helpers.some(
        (candidate) =>
          (candidate.stage === "recovery_required" || candidate.status === "running") &&
          candidate.plan.recoveryOf?.id === job.id,
      )
    )
      throw new RestartRequestError(
        "Verify the latest failed recovery before its earlier requests",
      );
    const linked = this.recoveryChain(job);
    const before = JSON.stringify(job);
    this.running = true;
    try {
      const detail = await this.executor.verifyHelperRecovery(structuredClone(job));
      const current = this.helpers.find((item) => item.id === job.id);
      if (!current || JSON.stringify(current) !== before)
        throw new RestartRequestError("Helper receipt changed during recovery verification");
      this.recoveryChain(job);
      const recovered: NativeHelperJob = {
        ...current,
        stage: "recovered",
        recoveryVerifiedAt: new Date(this.now()).toISOString(),
        detail,
      };
      this.writeState(
        this.jobs,
        this.helpers.map((item) => {
          if (item.id === recovered.id) return recovered;
          if (linked.some((failed) => item.id === failed.id))
            return {
              ...item,
              stage: "recovered",
              recoveredBy: recovered.id,
              recoveryVerifiedAt: recovered.recoveryVerifiedAt,
              detail: "Recovered by the verified separately approved helper rollback.",
            };
          return item;
        }),
      );
      return publicNativeJob(this.helpers.find((item) => item.id === job.id)!);
    } finally {
      this.running = false;
    }
  }

  private replaceHelper(next: NativeHelperJob): void {
    this.requireActive();
    const exists = this.helpers.some((job) => job.id === next.id);
    this.writeState(
      this.jobs,
      exists
        ? this.helpers.map((job) => (job.id === next.id ? next : job))
        : [...this.helpers, next],
    );
  }

  private assertHelperPlanUnchanged(job: NativeHelperJob): void {
    const digest = createHash("sha256").update(JSON.stringify(job.plan)).digest("hex");
    if (digest !== job.planSha256 || job.operation !== job.plan.operation)
      throw new RestartRequestError("Helper plan changed. Prepare and review a new request.");
  }

  private helperRecoveryRequired(): boolean {
    return this.helpers.some(
      (job) => job.stage === "recovery_required" || job.status === "running",
    );
  }

  private linkedRecovery(job: NativeHelperJob): NativeHelperJob | undefined {
    const reference = job.plan.recoveryOf;
    if (!reference) return undefined;
    const failed = this.helpers.find((item) => item.id === reference.id);
    if (
      job.operation !== "native-helper-rollback" ||
      !failed ||
      failed.status !== "failed" ||
      failed.stage !== "recovery_required" ||
      failed.revision !== reference.revision ||
      failed.planSha256 !== reference.planSha256 ||
      failed.plan.installationId !== job.plan.installationId ||
      failed.plan.destination.application !== job.plan.destination.application ||
      failed.plan.destination.runtime !== job.plan.destination.runtime ||
      !failed.plan.previous ||
      job.plan.candidate.artifactSha256 !== failed.plan.previous.artifactSha256 ||
      job.plan.candidate.sourceCommit !== failed.plan.previous.sourceCommit
    )
      throw new RestartRequestError(
        "Rollback must restore the exact failed request's retained release",
      );
    this.assertHelperPlanUnchanged(failed);
    return failed;
  }

  private recoveryChain(job: NativeHelperJob): NativeHelperJob[] {
    const chain: NativeHelperJob[] = [];
    const seen = new Set([job.id]);
    let failed = this.linkedRecovery(job);
    while (failed) {
      if (seen.has(failed.id))
        throw new RestartRequestError("Helper recovery references form a cycle");
      seen.add(failed.id);
      chain.push(failed);
      failed = this.linkedRecovery(failed);
    }
    return chain;
  }

  private async dispatchHelper(job: NativeHelperJob): Promise<void> {
    if (!this.delegatedNativeReady(job)) return;
    if (!this.executor.validateHelperPlan || !this.executor.installHelper) return;
    try {
      this.assertHelperPlanUnchanged(job);
      const chain = this.recoveryChain(job);
      if (
        this.helpers.some(
          (item) =>
            (item.stage === "recovery_required" || item.status === "running") &&
            !chain.some((failed) => failed.id === item.id),
        )
      )
        throw new RestartRequestError("Another helper failure requires separate recovery");
      const failed = chain[0];
      if (failed) {
        if (!this.executor.validateHelperRollback)
          throw new RestartRequestError("Interrupted helper rollback is unavailable");
        await this.executor.validateHelperRollback(structuredClone(job), structuredClone(failed));
        this.linkedRecovery(job);
      }
      await this.executor.validateHelperPlan(structuredClone(job.plan));
      const current = this.helpers.find((item) => item.id === job.id);
      if (current?.status !== "approved" || current.revision !== job.revision) return;
      if (!this.delegatedNativeReady(current)) return;
      const dispatched: NativeHelperJob = {
        ...job,
        status: "running",
        stage: "dispatch_pending",
        detail: "Installing the approved native helper",
      };
      this.replaceHelper(dispatched);
      const detail = await this.executor.installHelper(
        structuredClone(dispatched),
        (stage) => {
          const executing = this.helpers.find((item) => item.id === job.id);
          if (executing?.status !== "running" || executing.revision !== job.revision)
            throw new RestartRequestError("Helper execution no longer owns its journal request");
          if (executing.stage === "verifying" && stage === "installing")
            throw new RestartRequestError(
              "Helper execution cannot return to installation after verification",
            );
          this.replaceHelper({
            ...executing,
            stage,
            detail:
              stage === "installing"
                ? "Installing the approved native helper"
                : "Verifying the installed native helper",
          });
        },
        (installerPid) => {
          const executing = this.helpers.find((item) => item.id === job.id);
          if (
            executing?.status !== "running" ||
            executing.revision !== job.revision ||
            executing.installerPid !== undefined ||
            !Number.isInteger(installerPid) ||
            installerPid <= 0 ||
            installerPid > 2147483647
          )
            throw new RestartRequestError("Helper installer process cannot claim this request");
          this.replaceHelper({ ...executing, installerPid });
        },
        (exit) => {
          const observed = this.helpers.find((item) => item.id === job.id);
          if (
            !observed ||
            observed.revision !== job.revision ||
            observed.installerPid === undefined ||
            observed.installerExit !== undefined ||
            !(observed.status === "running" || observed.stage === "recovery_required")
          )
            throw new RestartRequestError("Installer exit no longer belongs to this request");
          this.replaceHelper({
            ...observed,
            installerExit: NativeHelperInstallerExitSchema.parse(exit),
          });
        },
        (previous) => {
          const observed = this.helpers.find((item) => item.id === job.id);
          if (
            observed?.status !== "running" ||
            observed.stage !== "dispatch_pending" ||
            observed.revision !== job.revision ||
            observed.previousProcess !== undefined ||
            observed.installerPid !== undefined
          )
            throw new RestartRequestError(
              "Previous helper identity must be recorded before installation",
            );
          this.replaceHelper({
            ...observed,
            previousProcess: NativeHelperProcessIdentitySchema.nullable().parse(previous),
          });
        },
      );
      const completed: NativeHelperJob = {
        ...this.helpers.find((item) => item.id === job.id)!,
        status: "succeeded",
        stage: "succeeded",
        detail,
      };
      // Persist both outcomes together; a failed write must retain the fence.
      this.writeState(
        this.jobs,
        this.helpers.map((item) => {
          if (item.id === completed.id) return completed;
          if (chain.some((ancestor) => item.id === ancestor.id))
            return {
              ...item,
              stage: "recovered",
              recoveredBy: completed.id,
              recoveryVerifiedAt: new Date(this.now()).toISOString(),
              detail: "Recovered by the separately approved helper rollback.",
            };
          return item;
        }),
      );
    } catch {
      const current = this.helpers.find((item) => item.id === job.id);
      if (!current || !["approved", "running"].includes(current.status)) return;
      this.replaceHelper({
        ...current,
        status: "failed",
        stage: current.status === "running" ? "recovery_required" : "prepared",
        detail: "Helper installation failed. Inspect the actual selection before recovery.",
      });
    }
  }

  private validateOwnerApprovalOrigin(
    input: RestartRequest,
    requestedBy: RestartJob["requestedBy"],
  ) {
    if (!input.requireOwnerApproval) return;
    if (requestedBy !== "host-agent")
      throw new RestartRequestError("Explicit owner approval requires trusted Host provenance");
    for (const operation of RESTART_OPERATIONS)
      if (operation.refusesRedundantOwnerApproval && namesOperation(operation, input))
        throw new RestartRequestError(`${operation.label} already requires exact owner review`);
  }

  private sharePlainRequest(active: RestartJob, requireOwnerApproval: boolean): RestartJob {
    if (requireOwnerApproval && (!active.requireOwnerApproval || active.automaticApproval)) {
      if (active.status !== "pending")
        throw new RestartRequestError(
          "An approved request cannot gain an owner-review requirement. Cancel it or wait for its result before submitting a new request.",
        );
      const reviewed = { ...active, requireOwnerApproval: true, revision: randomUUID() };
      this.replace(reviewed);
      return { ...reviewed };
    }
    return { ...active };
  }

  request(
    input: RestartRequest,
    requestedBy: RestartJob["requestedBy"],
    update?: RestartJob["update"],
  ): RestartJob {
    if (
      this.approvalPolicy.daemonTargets &&
      !this.approvalPolicy.daemonTargets.includes(input.target)
    )
      throw new RestartRequestError("This installation has no Dev container");
    if (input.workerLaunchRequest) return this.requestWorkerLaunch(input, requestedBy, update);
    return this.requestRestart(input, requestedBy, update);
  }

  private requestWorkerLaunch(
    input: RestartRequest,
    requestedBy: RestartJob["requestedBy"],
    update?: RestartJob["update"],
  ): RestartJob {
    this.requireActive();
    if (requestedBy !== "container-agent" || !workerLaunchRequestCompatible({ ...input, update }))
      throw new RestartRequestError("Worker launch requires a separate Dev requester scope");
    this.validateOwnerApprovalOrigin(input, requestedBy);
    if (!this.journal.mutate)
      throw new RestartRequestError("Atomic lifecycle journal is unavailable");
    let retained: RestartJob | undefined;
    this.journal.mutate((previous) => {
      const verified = this.executor.resolveWorkerLaunchCause?.(input.workerLaunchRequest!);
      if (verified)
        retained = retainedWorkerLaunchForCause(
          previous,
          WorkerLaunchVerifiedCauseSchema.parse(verified),
        );
      if (!verified)
        retained = previous.find(
          (job): job is RestartJob =>
            (job.target === "host" || job.target === "container-daemon") &&
            !job.workerLaunch &&
            Boolean(job.workerLaunchRequest) &&
            isDeepStrictEqual(job.workerLaunchRequest, input.workerLaunchRequest),
        );
      if (retained) return [...previous];
      if (
        previous.some(
          (job) =>
            (job.target === "host" || job.target === "container-daemon") &&
            this.conflictsWithRequest(job, input),
        )
      )
        throw new RestartRequestError("Worker launch cannot share an ordinary restart approval");
      retained = {
        ...this.newRequest(input, requestedBy),
        detail: "Protected Linux worker launch capability is unavailable; no effect dispatched.",
      };
      return [...previous, retained];
    });
    this.loadState();
    return structuredClone(retained!);
  }

  private requestRestart(
    input: RestartRequest,
    requestedBy: RestartJob["requestedBy"],
    update?: RestartJob["update"],
  ): RestartJob {
    this.requireActive();
    this.validateOwnerApprovalOrigin(input, requestedBy);
    RESTART_OPERATIONS.forEach((operation, index) =>
      this.validateOperationRequest(operation, RESTART_OPERATIONS.slice(0, index), {
        input,
        requestedBy,
        update,
      }),
    );
    if (update && !this.supportsUpdate(input.target))
      throw new RestartRequestError("Source updates are unavailable for this target");
    this.reconcilePending();
    const active = this.jobs.find((job) => this.conflictsWithRequest(job, input));
    if (active?.status === "running")
      throw new RestartRequestError(
        "This target is already restarting. Wait for its result before requesting another restart.",
      );
    if (active && (update || active.update || active.sourceBatch))
      throw new RestartRequestError("A source update cannot share a plain restart approval");
    if (active) assertSameOperationScope(active, input);
    // Only plain restart requests share a target approval. Source approvals stay exact.
    if (active && (active.workerLaunchRequest || input.workerLaunchRequest))
      throw new RestartRequestError("Worker launch cannot share an ordinary restart approval");
    if (active) return this.sharePlainRequest(active, input.requireOwnerApproval === true);
    const job = this.newRequest(input, requestedBy, update);
    this.commit([...this.jobs, job]);
    return { ...job };
  }

  private newRequest(
    input: RestartRequest,
    requestedBy: RestartJob["requestedBy"],
    update?: RestartJob["update"],
  ): RestartJob {
    return {
      ...input,
      ...(update ? { update } : {}),
      id: randomUUID(),
      revision: randomUUID(),
      requestedBy,
      createdAt: new Date(this.now()).toISOString(),
      // COMPAT(restartExpiry): added in v0.11.0-beta.3.vorteo.131; retain this required wire field until older clients are retired.
      expiresAt: "9999-12-31T23:59:59.999Z",
      status: "pending",
      detail: update
        ? `Owner approval required to build and install source on ${input.target === "host" ? "Host and publish the interface" : "Dev"}, and restart its daemon.`
        : "Owner approval required. Running work on the selected daemon may be interrupted.",
    };
  }

  /** Controller-only child bookkeeping under the existing global lifecycle lock.
   * The admission adapter independently rereads the current grant and receipts. */
  reserveWorkerLaunch(input: Parameters<typeof reserveWorkerLaunch>[1]): RestartJob {
    if (!this.journal.mutate)
      throw new RestartRequestError("Atomic lifecycle journal is unavailable");
    let retained: RestartJob | undefined;
    this.journal.mutate((previous) => {
      const result = reserveWorkerLaunch(previous, input);
      retained = result.retained;
      return result.jobs;
    });
    this.loadState();
    return structuredClone(retained!);
  }

  observeWorkerLaunch(
    parentId: string,
    expected: import("@getpaseo/protocol/execution-installation").WorkerLaunch,
    observed: import("@getpaseo/protocol/execution-installation").WorkerLaunch,
  ): void {
    if (!this.journal.mutate)
      throw new RestartRequestError("Atomic lifecycle journal is unavailable");
    this.journal.mutate((previous) => progressWorkerLaunch(previous, parentId, expected, observed));
    this.loadState();
  }

  /** Receipt identity and uploaded metadata never change, even after replacement. */
  contribution(id: string) {
    for (const job of this.jobs) {
      const contribution = job.sourceBatch?.contributions.find((item) => item.id === id);
      if (contribution) return structuredClone({ contribution, batch: job });
    }
    return null;
  }

  contribute(
    input: RestartRequest,
    requestedBy: RestartJob["requestedBy"],
    update: SourceUpdate,
    id: string,
    replaces?: string,
  ) {
    this.requireActive();
    this.validateOwnerApprovalOrigin(input, requestedBy);
    refusePlanBoundContribution(input);
    if (!this.supportsUpdate(input.target) || !this.executor.prepareUpdate)
      throw new RestartRequestError("Source batching unavailable");
    const existing = this.contribution(id);
    if (existing) {
      if (
        existing.batch.target !== input.target ||
        !this.matchesContributionRequest(
          existing.contribution,
          input,
          requestedBy,
          update,
          replaces,
        )
      )
        throw new RestartRequestError("Contribution ID already belongs to a different submission");
      return existing;
    }
    let job = this.jobs.find(
      (item) => item.target === input.target && item.sourceBatch && item.status === "pending",
    );
    const contributions = structuredClone(job?.sourceBatch?.contributions ?? []);
    if (contributions.length >= 100)
      throw new RestartRequestError("Batch contribution limit reached");
    if (replaces)
      this.replaceContribution({
        contributions,
        replaces,
        requestedBy,
        requester: input.requester,
        id,
      });
    contributions.push({
      id,
      update,
      reason: input.reason,
      requester: input.requester,
      requestedBy,
      ...(this.contributionRequiresOwnerApproval(input, replaces)
        ? { requireOwnerApproval: true }
        : {}),
      createdAt: new Date(this.now()).toISOString(),
      replaces,
      status: "queued",
      detail: "Awaiting integration",
    });
    job = {
      ...(job ?? {
        ...input,
        id: randomUUID(),
        requestedBy,
        createdAt: new Date(this.now()).toISOString(),
        expiresAt: "9999-12-31T23:59:59.999Z",
      }),
      requireOwnerApproval:
        contributions.some((item) => item.status !== "superseded" && item.requireOwnerApproval) ||
        undefined,
      revision: randomUUID(),
      status: "pending",
      update: undefined,
      devRepairs: job?.devRepairs?.map((attempt) =>
        attempt.status === "preparing"
          ? {
              ...attempt,
              status: "failed" as const,
              detail: "Source contributions changed. Capture a new repair.",
            }
          : attempt,
      ),
      sourceBatch: { status: "preparing", contributions },
      detail: "Combining submitted source. Approval is unavailable until preparation completes.",
    };
    if (this.jobs.some((item) => item.id === job.id)) this.replace(job);
    else this.commit([...this.jobs, job]);
    return this.contribution(id)!;
  }

  private contributionRequiresOwnerApproval(
    input: RestartRequest,
    replaces: string | undefined,
  ): boolean {
    // Repairs inherit the durable requirement, including across replacement chains.
    // Retry matching uses the same effective value when the submitted field was omitted.
    return Boolean(
      input.requireOwnerApproval ||
      (replaces && this.contribution(replaces)?.contribution.requireOwnerApproval),
    );
  }

  private matchesContributionRequest(
    original: SourceContribution,
    input: RestartRequest,
    requestedBy: RestartJob["requestedBy"],
    update: SourceUpdate,
    replaces: string | undefined,
  ): boolean {
    return (
      JSON.stringify(original.update) === JSON.stringify(update) &&
      original.reason === input.reason &&
      original.requester === input.requester &&
      original.requestedBy === requestedBy &&
      original.replaces === replaces &&
      Boolean(original.requireOwnerApproval) ===
        this.contributionRequiresOwnerApproval(input, replaces)
    );
  }

  private replaceContribution(input: {
    contributions: SourceContribution[];
    replaces: string;
    requestedBy: RestartJob["requestedBy"];
    requester: string | undefined;
    id: string;
  }) {
    const original = input.contributions.find((item) => item.id === input.replaces);
    if (
      !original ||
      original.requestedBy !== input.requestedBy ||
      original.requester !== input.requester ||
      !["conflict", "invalid"].includes(original.status)
    )
      throw new RestartRequestError("Only your conflicted or invalid contribution can be replaced");
    original.status = "superseded";
    original.supersededBy = input.id;
  }

  private conflictsWithRequest(job: RestartJob, input: RestartRequest): boolean {
    if (job.target !== input.target) return false;
    if (job.status === "approved" || job.status === "running") return true;
    if (job.status !== "pending") return false;
    // A reviewed recovery must remain requestable alongside unrelated pending work.
    if (input.factoryRuntimeRecoveryOf) return false;
    // Maintenance must not discard another task's unapproved source contribution.
    const separateMaintenance = planBound(input) && (job.update || job.sourceBatch);
    return !separateMaintenance;
  }

  /** One reviewed operation's request rules; see RESTART_OPERATIONS for the order. */
  private validateOperationRequest(
    operation: ReviewedRestartOperation,
    earlier: readonly ReviewedRestartOperation[],
    request: {
      input: RestartRequest;
      requestedBy: RestartJob["requestedBy"];
      update?: RestartJob["update"];
    },
  ): void {
    const { input, requestedBy, update } = request;
    if (!input[operation.field]) {
      if (operation.ownsFactoryRecovery && input.factoryRuntimeRecoveryOf)
        throw new RestartRequestError("Factory recovery requires an exact adoption plan");
      return;
    }
    if (requestedBy === "container-agent" || input.target !== operation.target)
      throw new RestartRequestError(`${operation.label} requires a trusted Host request`);
    if (
      update ||
      earlier.some((other) => input[other.field]) ||
      (!operation.allowsFactoryRecovery && input.factoryRuntimeRecoveryOf) ||
      (!operation.allowsWorkerLaunch && input.workerLaunchRequest) ||
      !operation.run(this.executor) ||
      input[operation.field] !== operation.plan(this.executor)
    )
      throw new RestartRequestError(`${operation.planLabel} is unavailable or changed`);
    if (operation.ownsFactoryRecovery) this.validateFactoryRecovery(input);
  }

  private supportsUpdate(target: RestartJob["target"]): boolean {
    if (!this.executor.installUpdate) return false;
    return this.executor.supportsUpdate?.(target) ?? target === "host";
  }

  /**
   * Preparation captures source once; it grants no lifecycle approval. The owner's preparation
   * makes the repaired restart owner-approved. A Host agent's, which the caller admits only under
   * the full maintenance grant, leaves the restart's own approval setting, so the repaired restart
   * follows the delegated Dev restart queue with its window, Cancel and dispatch checks.
   */
  requestDevRepair(id: string, revision: string, delegated = false): RestartJob {
    this.requireActive();
    const job = this.jobs.find((item) => item.id === id);
    if (!job || job.revision !== revision)
      throw new RestartRequestError("Restart request is missing or changed");
    if (
      job.target !== "container-daemon" ||
      job.status !== "pending" ||
      job.sourceBatch?.status !== "conflict" ||
      planBound(job)
    )
      throw new RestartRequestError(
        "Only a pending Dev source conflict can be prepared for repair",
      );
    if (!this.executor.captureDevRepair || !this.executor.prepareDevRepair)
      throw new RestartRequestError("Owner Dev repair preparation is unavailable");
    if (job.devRepairs?.at(-1)?.status === "preparing")
      throw new RestartRequestError("Dev repair preparation is already running");
    if ((job.devRepairs?.length ?? 0) >= 100 || job.sourceBatch.contributions.length >= 100)
      throw new RestartRequestError("Repair history limit reached");
    const capture = this.executor.captureDevRepair(structuredClone(job.sourceBatch.contributions));
    const next: RestartJob = {
      ...job,
      revision: randomUUID(),
      requireOwnerApproval: delegated ? job.requireOwnerApproval : true,
      update: undefined,
      devRepairs: [
        ...(job.devRepairs ?? []),
        {
          id: randomUUID(),
          capturedRevision: job.revision,
          createdAt: new Date(this.now()).toISOString(),
          capture,
          status: "preparing",
          detail: "Preparing captured source without restarting Dev",
        },
      ],
      detail: "Preparing Dev repair from captured source. You can cancel before installation.",
    };
    this.replace(next);
    return structuredClone(next);
  }

  private async prepareOwnerDevRepair(job: RestartJob): Promise<void> {
    const attempt = job.devRepairs?.at(-1);
    if (
      !attempt ||
      attempt.status !== "preparing" ||
      !job.sourceBatch ||
      !this.executor.prepareDevRepair
    )
      return;
    try {
      const update = await this.executor.prepareDevRepair(
        structuredClone(attempt.capture),
        structuredClone(job.sourceBatch.contributions),
      );
      const current = this.jobs.find((item) => item.id === job.id);
      if (current?.status !== "pending" || current.revision !== job.revision) return;
      // Retain every original contribution. Normal batch validation proves the
      // new owner source contains them before any exact installation review.
      // A restart that still needs no owner approval was prepared by a Host agent under the full
      // grant (requestDevRepair); the grant is checked again when the repaired restart is approved.
      const delegated = !current.requireOwnerApproval;
      const contribution: SourceContribution = {
        id: attempt.id,
        update,
        reason: "Repair Dev from the captured installed Host source",
        requestedBy: delegated ? "host-agent" : "owner",
        createdAt: attempt.createdAt,
        requireOwnerApproval: !delegated,
        status: "queued",
        detail: "Awaiting integration",
      };
      this.replace({
        ...current,
        revision: randomUUID(),
        devRepairs: current.devRepairs!.map((item) =>
          item.id === attempt.id
            ? Object.assign({}, item, {
                status: "prepared" as const,
                detail: "Captured source prepared for installation review",
              })
            : item,
        ),
        sourceBatch: {
          status: "preparing",
          contributions: [...current.sourceBatch!.contributions, contribution],
        },
        detail: "Checking captured repair source before installation review",
      });
    } catch (error) {
      const current = this.jobs.find((item) => item.id === job.id);
      if (current?.status !== "pending" || current.revision !== job.revision) return;
      const detail = error instanceof Error ? error.message : "Dev repair preparation failed";
      this.replace({
        ...current,
        revision: randomUUID(),
        devRepairs: current.devRepairs!.map((item) =>
          item.id === attempt.id
            ? Object.assign({}, item, { status: "failed" as const, detail })
            : item,
        ),
        detail: `Dev repair preparation failed: ${detail}. Capture a new repair after correcting the cause.`,
      });
    }
  }

  async prepareBatches(): Promise<void> {
    if (!this.active) return;
    if (this.running || this.preparing || !this.executor.prepareUpdate) return;
    if (!this.lifecycleAdmitted()) return;
    this.preparing = true;
    try {
      // Each target owns its pending batch. A Host conflict must not starve Dev.
      const candidates = this.jobs.filter((item) => item.sourceBatch && item.status === "pending");
      for (const job of candidates) await this.prepareBatch(job);
    } finally {
      this.preparing = false;
    }
  }

  private async prepareBatch(job: RestartJob): Promise<void> {
    if (!job.sourceBatch || !this.executor.prepareUpdate) return;
    if (job.devRepairs?.at(-1)?.status === "preparing") {
      await this.prepareOwnerDevRepair(job);
      return;
    }
    const blocked = this.jobs.some(
      (item) =>
        item.id !== job.id &&
        item.target === job.target &&
        ["pending", "approved", "running"].includes(item.status),
    );
    if (blocked) {
      if (job.sourceBatch.status !== "waiting")
        this.replace({
          ...job,
          update: undefined,
          revision: randomUUID(),
          sourceBatch: { ...job.sourceBatch, status: "waiting" },
          detail: "Waiting for the earlier request for this target to finish",
        });
      return;
    }
    if (job.sourceBatch.status === "ready" && this.currentSource(job)) return;
    if (job.sourceBatch.status === "conflict") return;
    const preparing: RestartJob = {
      ...job,
      update: undefined,
      revision: randomUUID(),
      sourceBatch: { ...job.sourceBatch, status: "preparing" },
    };
    this.replace(preparing);
    try {
      const result = await this.executor.prepareUpdate(
        structuredClone(preparing.sourceBatch!.contributions),
        job.target,
      );
      const current = this.jobs.find((item) => item.id === job.id);
      // An upload, cancellation or newer preparation invalidates this result.
      if (current?.status !== "pending" || current.revision !== preparing.revision) return;
      this.replace({
        ...current,
        revision: randomUUID(),
        update: result.update,
        sourceBatch: result.batch,
        detail:
          result.batch.status === "ready"
            ? "Review the combined source before installation"
            : "Contributions need correction before this batch can be approved",
      });
    } catch (error) {
      const current = this.jobs.find((item) => item.id === job.id);
      if (current?.status === "pending" && current.revision === preparing.revision)
        this.replace({
          ...current,
          detail: `Source preparation will retry: ${error instanceof Error ? error.message : "unavailable"}`,
        });
      // Preserve this batch's failure and let the other target prepare independently.
    }
  }

  decide(
    id: string,
    revision: string,
    decision: RestartDecision,
    updateSha256?: string,
    supervisorPlanSha256?: string,
    factoryRuntimePlanSha256?: string,
    engineRestartPlanSha256?: string,
    hostLauncherPlanSha256?: string,
    engineRecoveryPlanSha256?: string,
    bootEntrySwitchPlanSha256?: string,
  ): RestartJob {
    this.requireActive();
    const job = this.jobs.find((candidate) => candidate.id === id);
    if (!job || job.revision !== revision)
      throw new RestartRequestError("Restart request is missing or changed");
    this.validateOperationDecisions(job, decision, {
      supervisorPlanSha256,
      factoryRuntimePlanSha256,
      engineRestartPlanSha256,
      hostLauncherPlanSha256,
      engineRecoveryPlanSha256,
      bootEntrySwitchPlanSha256,
    });
    this.validateDecision(job, decision, updateSha256);
    if (decision === "request-again") {
      if (job.status !== "rejected")
        throw new RestartRequestError("Only cancelled requests can be requested again");
      return this.request(
        {
          target: job.target,
          reason: job.reason,
          requester: job.requester,
          ...operationBindings(job),
        },
        "owner",
      );
    }
    if (decision === "finish-current-turns") return this.approveFinish(job);
    if (decision === "cancel") return this.cancelApprovedRestart(job);
    if (job.status === "approved" && job.whenIdle && decision === "approve") {
      const ownerRevision = randomUUID();
      const next = {
        ...job,
        revision: ownerRevision,
        whenIdle: false,
        automaticApproval: undefined,
        automaticAuthority: undefined,
        automaticDispatchAfter: undefined,
        standingManualApprovals: this.manualStandingApproval(job, "approve", ownerRevision),
        detail: "Owner approved an immediate restart, which may interrupt running tasks.",
      };
      this.replace(next);
      return { ...next };
    }
    if (job.status !== "pending")
      throw new RestartRequestError("Restart request is already decided");
    if (decision === "approve-when-idle" && !this.executor.restartWhenIdle)
      throw new RestartRequestError("Idle restarts are unavailable on this coordinator");
    const next: RestartJob = {
      ...job,
      status: decision === "reject" ? "rejected" : "approved",
      ...(decision !== "reject" ? { approvedAt: new Date(this.now()).toISOString() } : {}),
      ...(decision === "approve-when-idle"
        ? {
            whenIdle: true,
            detail:
              "Approved. Waiting until no agents will be interrupted. You can cancel before dispatch.",
          }
        : {}),
    };
    this.replace(next);
    return { ...next };
  }

  private cancelApprovedRestart(job: RestartJob): RestartJob {
    if (
      job.status !== "approved" ||
      (!job.whenIdle && !job.continuationCaptureRequested && !job.engineRecoveryPlanSha256)
    )
      throw new RestartRequestError("Restart is not waiting or has already dispatched");
    const next = {
      ...job,
      status: "rejected" as const,
      detail: "Queued restart cancelled by owner",
    };
    this.replace(next);
    this.candidateChecks.get(job.id)?.abort();
    // The current pass may be waiting for this job's save, and only a later pass releases finished
    // holds. Release now, which also ends that save. A lost release is retried by a later pass.
    if (next.continuationCaptureRequested && (this.running || this.preparing))
      void this.releaseHoldNow(job.id);
    return { ...next };
  }

  /**
   * Ends the Host restart of an upgrade that was cancelled, as far as its phase allows.
   * Synchronous, so the job is settled before anything else runs.
   * - "queued": not dispatched (waiting, building or holding turns). Rejected, like a cancelled
   *   queued restart; the dispatch path rechecks the status after every await and starts nothing.
   * - "stopped": dispatched, but the installer is still validating. Failed; its next phase check
   *   refuses before the release link switches, so the Host is unchanged.
   * - "activating": the release link has switched, or this dispatch keeps no phase receipt to
   *   tell. The job is left alone. Failing it now would only skip interface publication and
   *   leave a new daemon behind the old interface, so the restart and publication finish on
   *   their own and this request records how they end.
   * - "ended": missing or already finished.
   * Only the caller's own record stops following the job.
   */
  cancelForUpgrade(id: string): "queued" | "stopped" | "activating" | "ended" {
    this.requireActive();
    const job = this.jobs.find((candidate) => candidate.id === id);
    if (!job || !["pending", "approved", "running"].includes(job.status)) return "ended";
    if (job.status !== "running") {
      this.replace({
        ...job,
        status: "rejected",
        detail: "Cancelled with its upgrade before dispatch. The Host was not restarted.",
      });
      this.candidateChecks.get(id)?.abort();
      return "queued";
    }
    if (this.canObserveHostUpdate(job) && this.readPhase(job)?.phase === "validation") {
      this.replace({
        ...job,
        status: "failed",
        detail:
          "Cancelled with its upgrade before the new Host release was selected. The Host was not changed.",
      });
      return "stopped";
    }
    return "activating";
  }

  // The installer swaps the Host itself. Its upgrade journal owns the hold, so
  // requesting a second restart here would replace the Host twice.
  async holdInstallerTurns(id: string, stopAt: number): Promise<boolean> {
    const executor = this.executor;
    if (!executor.holdCurrentTurns || !executor.releaseCurrentTurns)
      throw new RestartRequestError("Host turn admission controls are unavailable");
    const capture =
      executor.captureRestartContinuation &&
      executor.releaseRestartContinuation &&
      (!executor.restartContinuationAvailable ||
        (await executor.restartContinuationAvailable("host")));
    if (capture) await executor.captureRestartContinuation!("host", id);
    // Only announce a stop when the Host can save the interrupted turns.
    const deadline = capture && executor.stopHeldTurns ? stopAt : undefined;
    const accepted = await executor.holdCurrentTurns("host", id, deadline);
    return deadline !== undefined && accepted === true;
  }

  async stopInstallerTurns(id: string): Promise<boolean> {
    return (await this.executor.stopHeldTurns?.("host", id)) === true;
  }

  async releaseInstallerTurns(id: string, outcome: "ready" | "cancelled"): Promise<boolean> {
    if (this.executor.releaseRestartContinuation)
      return this.executor.releaseRestartContinuation("host", id, outcome);
    if (!this.executor.releaseCurrentTurns) return false;
    await this.executor.releaseCurrentTurns("host", id);
    return true;
  }

  /**
   * Releases a job's hold on new messages now, also for a job still activating whose upgrade
   * was cancelled. A drain releases a finished job's hold too, but only when it next starts, and
   * a drain that is still awaiting a dispatch does not start. The wait is bounded so a Host that
   * accepts the connection and then stalls cannot keep a cancel from answering. False when the
   * target has not confirmed; `holdPending` then stays true until a later attempt succeeds.
   */
  async releaseHoldNow(id: string, limitMs = 5000): Promise<boolean> {
    const job = this.jobs.find((candidate) => candidate.id === id);
    if (!job || job.status === "pending" || job.status === "approved") return false;
    if (!this.holdPending(id)) return true;
    await withTimeout(this.releaseCompletedHold(job), limitMs, "Hold release timed out.").catch(
      () => undefined,
    );
    return !this.holdPending(id);
  }

  /** Whether a dispatched or finished job still holds new messages, as far as is confirmed. */
  holdPending(id: string): boolean {
    const job = this.jobs.find((candidate) => candidate.id === id);
    return Boolean(
      job &&
      job.status !== "pending" &&
      job.status !== "approved" &&
      (job.finishCurrentTurns || job.continuationCaptureRequested) &&
      !job.holdReleased,
    );
  }

  private validateOperationDecisions(
    job: RestartJob,
    decision: RestartDecision,
    reviewed: Partial<Record<RestartPlanField, string>>,
  ): void {
    for (const operation of RESTART_OPERATIONS)
      this.validateOperationDecision(operation, job, decision, reviewed[operation.field]);
  }

  /** The approval must name the job's exact plan, which must still be current. */
  private validateOperationDecision(
    operation: ReviewedRestartOperation,
    job: RestartJob,
    decision: RestartDecision,
    reviewed: string | undefined,
  ): void {
    if (!job[operation.field] || ["reject", "cancel", "request-again"].includes(decision)) return;
    if (operation.ownsFactoryRecovery) this.validateFactoryRecovery(job);
    if (reviewed !== job[operation.field] || reviewed !== operation.plan(this.executor))
      throw new RestartRequestError(operation.reviewMessage);
    if (decision === "approve-when-idle" || (operation.immediateOnly && decision !== "approve"))
      throw new RestartRequestError(operation.idleMessage);
  }

  private factoryPlanCurrent(job: RestartJob): boolean {
    return (
      !job.factoryRuntimePlanSha256 ||
      job.factoryRuntimePlanSha256 === this.executor.factoryRuntimePlan?.()
    );
  }

  /**
   * Only a successful Factory adoption cleared an adoption recovery fence. With adoption retired
   * no adoption can succeed, so a fence left from before would block Dev restarts and broker
   * dispatch for good. Clear it at startup and record why on the failed request.
   */
  // COMPAT(retiredFactoryAdoption): added after 26.11.902; remove once every installation has
  // started a release with it, which clears any retained fence on its first activation.
  private retireAdoptionFences(jobs: RestartJob[]): RestartJob[] {
    if (!this.executor.factoryRuntimeAdoptionRetired) return jobs;
    return jobs.map((job) =>
      // Any job factoryRecoveryRequired() would count, provided it is a failed adoption.
      job.factoryRuntimeRecoveryRequired && job.status === "failed" && job.factoryRuntimePlanSha256
        ? {
            ...job,
            factoryRuntimeRecoveryRequired: false,
            detail:
              `${job.detail} Factory adoption was retired with the Factory controller, so this recovery fence no longer applies.`.trim(),
          }
        : job,
    );
  }

  private factoryRecoveryRequired(target: RestartJob["target"]): boolean {
    return this.jobs.some((job) => job.target === target && job.factoryRuntimeRecoveryRequired);
  }

  private validateFactoryRecovery(input: RestartRequest, executingId?: string): RestartJob[] {
    const unresolved = this.jobs.filter(
      (job) =>
        job.id !== executingId && job.target === input.target && job.factoryRuntimeRecoveryRequired,
    );
    const chain: RestartJob[] = [];
    let reference = input.factoryRuntimeRecoveryOf;
    while (reference) {
      const failed = unresolved.find((job) => job.id === reference && job.status === "failed");
      if (!failed || chain.includes(failed))
        throw new RestartRequestError("Factory recovery receipt is missing or changed");
      chain.push(failed);
      reference = failed.factoryRuntimeRecoveryOf;
    }
    if (chain.length !== unresolved.length)
      throw new RestartRequestError(
        "Review a recovery plan for the latest unresolved Factory adoption",
      );
    return chain;
  }

  private factoryDispatchBlocked(job: RestartJob): boolean {
    if (!this.factoryRecoveryRequired(job.target)) return false;
    if (!job.factoryRuntimePlanSha256 || !job.factoryRuntimeRecoveryOf) return true;
    try {
      this.validateFactoryRecovery(job);
      return false;
    } catch {
      return true;
    }
  }

  private finishFactoryAdoption(job: RestartJob, detail: string): void {
    // The executor has verified the exact newly approved recovery plan. Clear
    // only its linked failure chain, atomically with this success receipt.
    const prior = this.validateFactoryRecovery(job, job.id);
    this.writeState(
      this.jobs.map((current) => {
        if (current.id === job.id)
          return { ...job, factoryRuntimeRecoveryRequired: false, status: "succeeded", detail };
        if (prior.some((failed) => failed.id === current.id))
          return {
            ...current,
            factoryRuntimeRecoveryRequired: false,
            factoryRuntimeRecoveredBy: job.id,
          };
        return current;
      }),
      this.helpers,
    );
  }

  private currentSource(job: RestartJob) {
    return (
      job.update?.baseCommit === this.executor.sourceBase?.(job.target) &&
      job.sourceBatch?.webCommit === this.executor.sourceWeb?.(job.target)
    );
  }

  private validateDecision(job: RestartJob, decision: RestartDecision, updateSha256?: string) {
    validateSourceDecision(job, decision, updateSha256);
    if (decision === "reject" || decision === "cancel") return;
    if (this.factoryDispatchBlocked(job))
      throw new RestartRequestError(
        "Factory startup selection requires reconciliation before another target lifecycle approval.",
      );
    if (job.sourceBatch) {
      if (
        job.sourceBatch.status !== "ready" ||
        !job.update ||
        job.update.baseCommit !== this.executor.sourceBase?.(job.target) ||
        job.sourceBatch.webCommit !== this.executor.sourceWeb?.(job.target)
      )
        throw new RestartRequestError(
          "Combined source changed or is not ready. Refresh before approving.",
        );
    }
    if (
      this.jobs.some(
        (other) =>
          other.id !== job.id &&
          other.target === job.target &&
          ["approved", "running"].includes(other.status),
      )
    )
      throw new RestartRequestError("An earlier request is still active for this target");
  }

  private manualStandingApproval(
    job: RestartJob,
    decision: "approve" | "finish-current-turns",
    revision: string,
  ) {
    if (!job.standingDecision) return job.standingManualApprovals;
    const history = job.standingManualApprovals ?? [];
    if (history.length >= 16)
      throw new RestartRequestError("Too many owner revisions; cancel and prepare a fresh request");
    return [
      ...history,
      {
        previousRevision: job.revision,
        revision,
        decision,
        approvedAt: new Date(this.now()).toISOString(),
      },
    ];
  }

  private approveFinish(
    job: RestartJob,
    policyActivatedAt?: string,
    standing?: Omit<StandingRestartDecision, "requestRevision"> | null,
    interruption: "finish" | "immediate" = "finish",
  ): RestartJob {
    if (!["pending", "approved"].includes(job.status))
      throw new RestartRequestError("Restart request is already dispatched or decided");
    if (
      !this.executor.inspect ||
      !this.executor.holdCurrentTurns ||
      !this.executor.releaseCurrentTurns ||
      !this.executor.restartWhenIdle
    )
      throw new RestartRequestError("Update the coordinator to support finishing current turns");
    const revision = randomUUID();
    let detail = policyActivatedAt
      ? "Automatically approved by installation policy. Finishing current turns before restart; cancellation remains available."
      : "Holding new work while current turns finish. You can cancel before restart.";
    if (interruption === "immediate")
      detail =
        "Approved under explicit maintenance delegation. Work interruption is unknown; cancellation remains available before recovery.";
    const next: RestartJob = {
      ...job,
      revision,
      standingDecision: standing
        ? StandingRestartDecisionSchema.parse({ ...standing, requestRevision: revision })
        : job.standingDecision,
      standingManualApprovals: !policyActivatedAt
        ? this.manualStandingApproval(job, "finish-current-turns", revision)
        : job.standingManualApprovals,
      automaticApproval: policyActivatedAt
        ? {
            policyActivatedAt,
            requestRevision: revision,
            ...(job.update ? { sourceSha256: job.update.sha256 } : {}),
          }
        : undefined,
      automaticAuthority: policyActivatedAt
        ? (standing?.authoritySha256 ?? this.approvalPolicy.authority?.())
        : undefined,
      automaticDispatchAfter: policyActivatedAt
        ? new Date(this.now() + (this.approvalPolicy.cancellationDelayMs ?? 0)).toISOString()
        : undefined,
      status: "approved",
      approvedAt: new Date(this.now()).toISOString(),
      whenIdle: interruption === "finish",
      finishCurrentTurns: interruption === "finish",
      detail,
    };
    this.replace(next);
    return { ...next };
  }

  private async captureRestartContinuation(job: RestartJob): Promise<RestartJob> {
    // COMPAT(restartContinuation): old executor adapters retain their existing
    // behavior; remove once every coordinator adapter implements durable capture.
    if (!this.executor.captureRestartContinuation) {
      if (job.continuationCaptureRequested)
        throw new RestartRequestError(
          "Recorded restart continuation requires a compatible executor",
        );
      return job;
    }
    if (!this.executor.releaseRestartContinuation)
      throw new RestartRequestError("Restart continuation release is unavailable");
    const approved = () => {
      this.refreshApprovalPolicy();
      const current = this.jobs.find((item) => item.id === job.id);
      if (current?.status !== "approved" || current.revision !== job.revision)
        throw new RestartRequestError("Restart permission changed before continuation capture");
      return current;
    };
    let current = approved();
    // COMPAT(restartContinuation): an older or unreachable target keeps legacy behavior.
    // Never record intent the target cannot release. Recorded intent stays for release.
    if (
      this.executor.restartContinuationAvailable &&
      !(await this.executor.restartContinuationAvailable(job.target))
    ) {
      if (current.continuationCaptureRequested)
        throw new RestartRequestError("Recorded continuation is no longer supported by the target");
      return approved();
    }
    if (current.continuationCaptureRequested && current.continuationCaptureId) {
      // An earlier idle attempt may have released this cause before its receipt was saved.
      if (!(await this.releaseIdleContinuation(current)))
        throw new RestartRequestError("Waiting for the environment to release its restart hold");
      current = approved();
    }
    if (!current.continuationCaptureRequested) {
      const idleOnly = current.whenIdle && !current.finishCurrentTurns;
      current = {
        ...current,
        continuationCaptureRequested: true,
        continuationCaptureId: idleOnly ? randomUUID() : undefined,
      };
      this.replace(current);
    }
    await this.executor.captureRestartContinuation(job.target, continuationId(current));
    this.refreshApprovalPolicy();
    const acknowledged = this.jobs.find((item) => item.id === job.id);
    if (acknowledged?.status !== "approved" || acknowledged.revision !== job.revision)
      throw new RestartRequestError("Restart permission changed during continuation capture");
    return acknowledged;
  }

  /** Idle-only restarts never hold admission while they wait for idleness. */
  private async releaseIdleContinuation(job: RestartJob): Promise<boolean> {
    try {
      const released = await this.executor.releaseRestartContinuation?.(
        job.target,
        continuationId(job),
        "cancelled",
      );
      if (!released) return false;
    } catch {
      return false;
    }
    const current = this.jobs.find((item) => item.id === job.id);
    if (current?.status === "approved")
      this.replace({ ...withoutCaptureId(current), continuationCaptureRequested: undefined });
    return true;
  }

  private async inspectBeforeRestart(job: RestartJob): Promise<RestartImpact> {
    if (!this.executor.inspect) throw new Error("Idle restart inspection is unavailable");
    if (job.finishCurrentTurns && job.standingDecision) return this.inspectStandingHold(job);
    if (job.finishCurrentTurns) {
      if (!this.executor.holdCurrentTurns) throw new Error("Graceful restart unavailable");
      job = await this.captureRestartContinuation(job);
      await this.holdTurns(job);
      this.markHoldStart(job);
    }
    return this.inspectHeldTarget(job);
  }

  /**
   * Holds new messages on the job's target. An installation's hold also announces when turns
   * still running are stopped: ten minutes after the hold. That start is recorded, privately so
   * it survives a coordinator restart, only once the target has accepted the hold. A hold that
   * keeps failing therefore announces a later time on each attempt instead of using up the
   * agents' ten minutes before any of them was told.
   */
  private async holdTurns(job: RestartJob): Promise<void> {
    const install = installHold(job) && Boolean(this.executor.stopHeldTurns);
    const known = this.holds.get(job.id);
    const saved = known && (!known.revision || known.revision === job.revision) ? known : undefined;
    const startedAt = saved?.startedAt ?? this.now();
    const stops = await this.executor.holdCurrentTurns!(
      job.target,
      job.id,
      install ? startedAt + INSTALL_WIND_DOWN_MS : undefined,
    );
    this.holdAttempts.delete(job.id);
    if (!install || (saved && (saved.stops || stops !== true))) return;
    this.holds.set(job.id, {
      ...(saved ?? { startedAt, exceeded: false, revision: job.revision }),
      ...(stops === true ? { stops: true as const } : {}),
    });
    this.persistHolds();
  }

  /** When this job's still-running turns are stopped, once its target has told its agents. */
  holdStopsAt(job: RestartJob): string | undefined {
    const held = this.holds.get(job.id);
    if (!held?.stops || (held.revision && held.revision !== job.revision)) return undefined;
    if (job.status !== "approved" || !job.whenIdle || job.holdReleased) return undefined;
    return new Date(held.startedAt + INSTALL_WIND_DOWN_MS).toISOString();
  }

  /**
   * The installation's wind-down time ended: stop the turns still running under its hold. The
   * target saved their continuation when the hold began, so they resume after the restart. The
   * next inspection finds the target idle and the restart proceeds. A target that refuses or
   * does not answer is asked again on the next tick, until the settle grace runs out.
   */
  private async stopHeldTurns(job: RestartJob): Promise<void> {
    let detail = "The wind-down time ended. Stopping the turns that are still running.";
    try {
      const idle = await this.executor.stopHeldTurns!(job.target, job.id);
      if (!idle) detail = "The wind-down time ended. Waiting for stopped turns to settle.";
    } catch (error) {
      detail = `The wind-down time ended, but running turns could not be stopped yet: ${restartFailureDetail(job, error)}`;
    }
    const current = this.jobs.find((item) => item.id === job.id);
    if (current?.status === "approved" && current.revision === job.revision)
      if (current.detail !== detail) this.replace({ ...current, detail });
  }

  /**
   * An installation's hold that cannot go on: the target still reports work after the wind-down
   * time and the settle grace, or it never accepted the hold. The wait ends here rather than
   * running on. The job fails with a detail that starts with HOLD_ENDED_UNRESTARTED, so its
   * requester knows nothing was restarted, and the hold is released at once.
   *
   * It does not restart over what is left. The target does not report whether that work has a
   * saved continuation, and restarting a target that is not idle is the owner's decision when
   * requesting the installation again.
   */
  private async endInstallHold(job: RestartJob, reason: string): Promise<void> {
    const failed: RestartJob = {
      ...job,
      status: "failed",
      detail: `${HOLD_ENDED_UNRESTARTED} ${reason} The hold on new messages was released. Request the installation again; choosing Install now restarts without waiting for current turns.`,
    };
    this.replace(failed);
    this.holdAttempts.delete(job.id);
    this.progress("Installation hold ended without a restart; hold released", {
      job: job.id,
      target: job.target,
      reason,
    });
    await this.releaseCompletedHold(failed);
  }

  private async inspectHeldTarget(job: RestartJob): Promise<RestartImpact> {
    if (!this.executor.inspect)
      throw new RestartRequestError("Idle restart inspection is unavailable");
    const impact = await this.executor.inspect(job.target);
    if (this.requiresInterruption(job) && impact.heldIdleRestartSupported !== true)
      throw new RestartRequestError("Update this environment before unattended restarts.");
    return impact;
  }

  private async inspectStandingHold(job: RestartJob): Promise<RestartImpact> {
    if (!this.executor.inspect || !this.executor.holdCurrentTurns || !job.standingDecision)
      throw new RestartRequestError("Standing hold inspection is unavailable");
    let impact = await this.inspectHeldTarget(job);
    if (!impact.restartDrainObservationSupported || impact.restartDrainId === undefined) {
      if (job.standingDecision.activationStep && this.executor.initialActivationInstance)
        return this.inspectInitialLegacyHold(job);
      throw new RestartRequestError("Target must support verified restart hold observation");
    }
    if (!job.standingHold) {
      if (impact.restartDrainId !== null)
        throw new RestartRequestError("Another restart hold requires reconciliation");
      this.refreshApprovalPolicy();
      const current = this.jobs.find((item) => item.id === job.id);
      if (current?.status !== "approved" || current.revision !== job.revision)
        throw new RestartRequestError("Standing permission changed before hold reservation");
      job = {
        ...current,
        standingHold: {
          generation: randomUUID(),
          grantRevision: job.standingDecision.grantRevision,
          decisionSha256: createHash("sha256")
            .update(JSON.stringify(job.standingDecision))
            .digest("hex"),
          reservedAt: new Date(this.now()).toISOString(),
        },
      };
      // The journal's locked admission is the hold dispatch boundary. Revocation
      // after this reservation permits only observation and authorized stabilization.
      this.replace(job);
      job = await this.captureRestartContinuation(job);
      await this.executor.holdCurrentTurns(job.target, job.id);
      this.markHoldStart(job);
      impact = await this.inspectHeldTarget(job);
    }
    if (!impact.restartDrainObservationSupported || impact.restartDrainId !== job.id)
      throw new RestartRequestError(
        "Reserved restart hold is unconfirmed; reconcile without repeating it",
      );
    const current = this.jobs.find((item) => item.id === job.id);
    if (!current?.standingHold || current.standingHold.generation !== job.standingHold?.generation)
      throw new RestartRequestError("Restart hold reservation changed");
    if (!current.standingHold.observedAt)
      this.replace({
        ...current,
        standingHold: { ...current.standingHold, observedAt: new Date(this.now()).toISOString() },
      });
    return impact;
  }

  private async inspectInitialLegacyHold(job: RestartJob): Promise<RestartImpact> {
    const instance = await this.executor.initialActivationInstance!(job);
    if (!job.standingHold) {
      this.refreshApprovalPolicy();
      const current = this.jobs.find((item) => item.id === job.id);
      if (current?.status !== "approved" || current.revision !== job.revision)
        throw new RestartRequestError("Initial permission changed before hold reservation");
      job = {
        ...current,
        standingHold: {
          generation: randomUUID(),
          grantRevision: current.standingDecision!.grantRevision,
          decisionSha256: createHash("sha256")
            .update(JSON.stringify(current.standingDecision))
            .digest("hex"),
          reservedAt: new Date(this.now()).toISOString(),
          initialDaemonInstanceSha256: instance,
        },
      };
      this.replace(job);
      job = await this.captureRestartContinuation(job);
      await this.executor.holdCurrentTurns!(job.target, job.id);
      this.markHoldStart(job);
      if ((await this.executor.initialActivationInstance!(job)) !== instance)
        throw new RestartRequestError("Initial daemon lifetime changed during hold admission");
      const acknowledged = this.jobs.find((item) => item.id === job.id);
      if (acknowledged?.status !== "approved" || acknowledged.revision !== job.revision)
        throw new RestartRequestError("Initial hold requires cancellation reconciliation");
      job = {
        ...acknowledged,
        standingHold: {
          ...job.standingHold!,
          acknowledgedAt: new Date(this.now()).toISOString(),
        },
      };
      this.replace(job);
    }
    if (
      !job.standingHold?.acknowledgedAt ||
      job.standingHold.initialDaemonInstanceSha256 !== instance
    )
      throw new RestartRequestError(
        "Initial restart hold is uncertain; reconcile without repeating it",
      );
    // A drain acknowledgment only closes admission. Preparation continues
    // asynchronously and is accounted for by the actual pending-start inventory.
    return this.executor.inspect!(job.target);
  }

  private approveTrustedHostRequests(): void {
    if (!supportsAutomaticMaintenance(this.executor)) return;
    for (const job of this.jobs) {
      if (!this.automaticApprovalCandidate(job) || !this.lifecycleAdmitted(job)) continue;
      const standing = this.approvalPolicy.standingDecision?.(job);
      const enabledAfter = this.automaticActivation(job);
      if (!enabledAfter) continue;
      const threshold = Date.parse(enabledAfter);
      if (!Number.isFinite(threshold))
        throw new RestartRequestError("Invalid Host approval policy");
      if (requestPredatesPolicy(job, threshold, standing)) continue;
      const batch = job.sourceBatch;
      if (batch) {
        if (batch.status !== "ready" || !job.update) continue;
        const included = batch.contributions.filter((item) => item.status !== "superseded");
        if (
          !included.length ||
          included.some(
            (item) =>
              item.requireOwnerApproval ||
              item.requestedBy === "owner" ||
              (standing === undefined && item.requestedBy !== "host-agent") ||
              item.status !== "included",
          )
        )
          continue;
      }
      try {
        this.validateDecision(job, "approve", job.update?.sha256);
        for (const operation of RESTART_OPERATIONS)
          this.validateOperationDecision(operation, job, "approve", job[operation.field]);
      } catch (error) {
        if (error instanceof RestartRequestError) continue;
        throw error;
      }
      // Keep the normal durable decision path, including the exact recovery interruption mode.
      const immediate = RESTART_OPERATIONS.some(
        (operation) => job[operation.field] && operation.immediateOnly,
      );
      this.approveFinish(job, enabledAfter, standing, immediate ? "immediate" : "finish");
    }
  }

  maintenanceBlocker(target: RestartJob["target"]): string | null {
    if (!this.active) return "Coordinator startup must be verified before maintenance can proceed.";
    if (this.helperRecoveryRequired())
      return "Native helper recovery must finish before maintenance can proceed.";
    if (this.brokerRecoveryRequired())
      return "Broker recovery must finish before maintenance can proceed.";
    if (this.monitorRecoveryRequired())
      return "Preview monitor recovery must finish before maintenance can proceed.";
    if (this.factoryRecoveryRequired(target))
      return "Factory recovery must verify this environment before maintenance can proceed.";
    if (this.supervisorRecoveryRequired(target))
      return "Supervisor maintenance did not verify completion. Review a tracked recovery before automatic maintenance can continue.";
    return null;
  }

  private automaticActivation(job: RestartJob): string | null | undefined {
    const standing = this.approvalPolicy.standingDecision?.(job);
    if (standing !== undefined) return standing?.policyActivatedAt ?? null;
    const maintenance = this.approvalPolicy.maintenanceRequestsAfter?.();
    if (maintenance) return maintenance;
    if (job.supervisorPlanSha256) return this.approvalPolicy.supervisorRequestsAfter?.() ?? null;
    const activation = this.approvalPolicy.daemonRequestsAfter?.(job.target);
    return activation === undefined ? this.approvalPolicy.hostRequestsAfter : activation;
  }

  private supervisorRecoveryRequired(target: RestartJob["target"]): boolean {
    // An explicitly reviewed successful successor closes uncertainty. Pending
    // requests and failed observations never clear the earlier failure.
    return this.jobs.some(
      (job) =>
        job.target === target &&
        job.supervisorPlanSha256 &&
        job.status === "failed" &&
        !job.supervisorRecoveredBy,
    );
  }

  private automaticHostOrigin(job: RestartJob): boolean {
    const standing = this.approvalPolicy.standingDecision?.(job);
    if (standing !== undefined) return standing !== null;
    return (
      job.requestedBy === "host-agent" &&
      (!job.sourceBatch ||
        job.sourceBatch.contributions
          .filter((item) => item.status !== "superseded")
          .every((item) => item.requestedBy === "host-agent"))
    );
  }

  private automaticApprovalCandidate(job: RestartJob): boolean {
    const standing = this.approvalPolicy.standingDecision?.(job);
    return (
      job.status === "pending" &&
      !job.workerLaunchRequest &&
      // Each reviewed plan's own policy: never, only under a standing decision, or allowed.
      automaticPermitted(
        job,
        standing != null,
        RESTART_OPERATIONS,
        Boolean(this.approvalPolicy.maintenanceRequestsAfter?.()),
      ) &&
      this.automaticHostOrigin(job) &&
      !job.requireOwnerApproval &&
      (standing != null ||
        (!this.factoryRecoveryRequired(job.target) && !this.supervisorRecoveryRequired(job.target)))
    );
  }

  /** Revoke only undispatched automatic grants; explicit owner approvals remain exact. */
  refreshApprovalPolicy(): void {
    if (!this.active) return;
    for (const job of this.jobs) {
      if (job.status !== "approved" || !job.automaticApproval) continue;
      const standing = this.approvalPolicy.standingDecision?.(job);
      const authority = standing?.authoritySha256 ?? this.approvalPolicy.authority?.();
      const standingChanged = job.standingDecision
        ? !standing ||
          JSON.stringify(
            StandingRestartDecisionSchema.parse({ ...standing, requestRevision: job.revision }),
          ) !== JSON.stringify(job.standingDecision)
        : standing !== undefined;
      const enabledAfter = this.automaticActivation(job);
      const policyChanged = job.automaticApproval.policyActivatedAt !== enabledAfter;
      const credentialsChanged = authority !== undefined && job.automaticAuthority !== authority;
      const planChanged = RESTART_OPERATIONS.some(
        (operation) =>
          job[operation.field] && job[operation.field] !== operation.plan(this.executor),
      );
      if (
        !standingChanged &&
        !policyChanged &&
        !credentialsChanged &&
        !planChanged &&
        this.automaticHostOrigin(job)
      )
        continue;
      this.decide(job.id, job.revision, "cancel");
    }
  }

  /** Whether broker dispatch must wait: Factory recovery fences and turn holds apply to it. */
  private brokerDispatchFenced(): boolean {
    return (
      this.jobs.some(
        (job) => job.factoryRuntimeRecoveryRequired && !job.factoryRuntimeRecoveredBy,
      ) ||
      this.jobs.some(
        (job) => (job.finishCurrentTurns || job.continuationCaptureRequested) && !job.holdReleased,
      ) ||
      this.brokerRecoveryRequired()
    );
  }

  /** The active full grant as the broker queues see it; null when none applies. */
  private brokerGrant(): DelegationGrant | null {
    const activation = this.approvalPolicy.maintenanceRequestsAfter?.();
    const authority = this.approvalPolicy.authority?.();
    return activation && authority
      ? { policyActivatedAt: activation, authoritySha256: authority }
      : null;
  }

  /**
   * Whether a pending broker request holds a delegated approval that may be claimed now: present,
   * readable evidence for this exact revision and plan under the current grant, after its window.
   * Missing or unreadable evidence never dispatches; the request waits for the owner.
   */
  private delegatedBrokerReady(
    queue: "deployment" | "rebind",
    job: PreviewBrokerJob | PreviewBrokerDeploymentJob,
  ): boolean {
    const store = this.approvalPolicy.brokerDelegationEvidence?.[queue];
    if (!store || job.status !== "pending" || job.stage !== "prepared") return false;
    return (
      delegatedAdmissionStep(
        { ...job, delegatedApproval: store.get(job.id) },
        {
          grant: this.brokerGrant(),
          operations: [`${brokerOperationPrefix[queue]}:${job.operation}`],
          planSha256: job.planSha256,
          now: this.now(),
        },
      ) === "ready"
    );
  }

  /** Approved broker requests, and delegated ones ready to claim, can dispatch now. */
  private brokerDispatchWaiting(): boolean {
    return (
      [...this.brokers, ...this.brokerDeployments].some((job) => job.status === "approved") ||
      this.brokerDeployments.some((job) => this.delegatedBrokerReady("deployment", job)) ||
      this.brokers.some((job) => this.delegatedBrokerReady("rebind", job))
    );
  }

  private async drainBrokers(): Promise<void> {
    if (this.brokerDispatchFenced()) return;
    for (const job of this.brokerDeployments) {
      if (this.brokerRecoveryRequired()) break;
      if (job.status === "approved") await this.deploymentWorkflow().dispatch(job.id);
      else if (this.delegatedBrokerReady("deployment", job))
        // The claim is built in memory: the workflow writes it as running in one journal write.
        await this.deploymentWorkflow().dispatch(job.id, (current) =>
          this.delegatedBrokerReady("deployment", current)
            ? { ...current, approvedAt: new Date(this.now()).toISOString() }
            : null,
        );
    }
    for (const job of this.brokers) {
      if (this.brokerRecoveryRequired()) break;
      if (job.status === "approved") await this.dispatchBroker(job);
      else if (this.delegatedBrokerReady("rebind", job)) await this.dispatchBroker(job, true);
    }
  }

  private async drainMonitors(): Promise<void> {
    // Factory recovery fences apply to all target maintenance, including monitor writes.
    const factoryUncertain = this.jobs.some(
      (job) => job.factoryRuntimeRecoveryRequired && !job.factoryRuntimeRecoveredBy,
    );
    if (
      !factoryUncertain &&
      !this.jobs.some(
        (job) => (job.finishCurrentTurns || job.continuationCaptureRequested) && !job.holdReleased,
      )
    ) {
      for (const job of this.monitors.filter((item) => item.status === "approved")) {
        if (this.monitorRecoveryRequired()) break;
        await this.dispatchMonitor(job);
      }
    }
  }

  private lifecycleAdmitted(job?: RestartJob): boolean {
    if (this.listServices().some(unresolvedMaintenanceService)) return false;
    if (this.jobs.some((item) => item.id !== job?.id && continuationFenced(item))) return false;
    if (this.journal.admissionAvailable?.() !== false) return true;
    return job !== undefined && this.journal.activationChildAdmissionAvailable?.(job) === true;
  }

  private async drainActivationChildren(): Promise<void> {
    this.approveTrustedHostRequests();
    for (const job of this.jobs.filter((item) => item.status === "approved")) {
      if (this.lifecycleAdmitted(job)) await this.dispatch(job);
    }
  }

  private async releaseCompletedHold(job: RestartJob): Promise<void> {
    if (!job.continuationCaptureRequested && !this.executor.releaseCurrentTurns) return;
    try {
      if (job.standingHold && !job.standingHold.releaseRequestedAt) {
        job = {
          ...job,
          standingHold: {
            ...job.standingHold,
            releaseRequestedAt: new Date(this.now()).toISOString(),
          },
        };
        // Invalidate authority before a release can reach the daemon, including
        // when its response is lost. Release retries never authorize a restart.
        this.replace(job);
      }
      if (job.continuationCaptureRequested && this.executor.releaseRestartContinuation) {
        const outcome = job.status === "succeeded" ? "ready" : "cancelled";
        const released = await this.executor.releaseRestartContinuation(
          job.target,
          continuationId(job),
          outcome,
        );
        if (!released) throw new RestartRequestError("Restart continuation remains held");
      } else {
        // COMPAT(restartContinuation): an adapter without continuation release can
        // still clear the legacy hold instead of fencing lifecycle work forever.
        if (!this.executor.releaseCurrentTurns)
          throw new RestartRequestError("Restart continuation release is unavailable");
        await this.executor.releaseCurrentTurns(job.target, job.id);
      }
      const current = this.jobs.find((item) => item.id === job.id);
      if (current?.revision === job.revision) {
        this.replace({
          ...withoutCaptureId(current),
          holdReleased: true,
          detail: holdReleaseDetail({ ...current, holdReleased: true }),
        });
      }
    } catch (error) {
      const detail = (error instanceof Error ? error.message : String(error)).split(
        /\r\n|\r|\n/,
        1,
      )[0];
      this.progress("Restart hold release failed", { jobId: job.id, target: job.target, detail });
      const current = this.jobs.find((item) => item.id === job.id);
      if (current?.revision === job.revision)
        this.replace({
          ...current,
          holdReleased: false,
          detail: holdReleaseDetail(current, releaseFailure(error)),
        });
    }
  }

  private async reconcileBrokerDeploymentOutcomes(): Promise<void> {
    if (this.executor.brokerDeployment) {
      for (const job of this.brokerDeployments.filter(
        (item) => item.stage === "recovery_required",
      )) {
        if ((this.brokerObservationAfter.get(job.id) ?? 0) > this.now()) continue;
        this.brokerObservationAfter.set(job.id, this.now() + 30_000);
        try {
          await this.observeBrokerDeployment(job.id);
        } catch {
          // Observation failure retains uncertainty and never authorizes another effect.
        }
      }
    }
  }

  async drain(): Promise<void> {
    if (!this.active) return;
    this.refreshApprovalPolicy();
    if (this.running || this.preparing) return;
    if (this.executor.prepareUpdate) await this.prepareBatches();
    if (this.running || this.preparing) return;
    this.reconcilePending();
    this.pruneHolds();
    this.running = true;
    try {
      await this.releaseFinishedHolds();
      await this.reconcileBrokerOutcomes();
      await this.reconcileBrokerDeploymentOutcomes();
      if (await this.reconcileRunningRestarts()) return;
      if (this.hasServiceWork()) await this.drainServices();
      if (this.listServices().some(unresolvedMaintenanceService)) return;
      if (!this.lifecycleAdmitted()) {
        await this.drainActivationChildren();
        return;
      }
      // Release completed holds above, but never start another lifecycle operation
      // while the installed helper selection remains ambiguous.
      if (this.previewRecoveryRequired()) return;
      this.approveDelegatedNativeRequests();
      this.approveDelegatedBrokers();
      if (this.helperRecoveryRequired()) {
        const blocked = this.helpers.filter(
          (job) => job.stage === "recovery_required" || job.status === "running",
        );
        const rollback = this.helpers.find(
          (job) =>
            job.status === "approved" &&
            job.operation === "native-helper-rollback" &&
            blocked.some((failed) => job.plan.recoveryOf?.id === failed.id),
        );
        if (rollback) await this.dispatchHelper(rollback);
        return;
      }
      if (this.brokerDispatchWaiting()) await this.drainBrokers();
      if (this.brokerRecoveryRequired()) return;
      if (this.monitors.some((job) => job.status === "approved")) await this.drainMonitors();
      if (this.previewRecoveryRequired()) return;
      this.approveTrustedHostRequests();
      if (await this.dispatchApprovedRestarts()) return;
      if (
        !this.jobs.some(
          (job) =>
            (job.finishCurrentTurns || job.continuationCaptureRequested) && !job.holdReleased,
        )
      )
        await this.dispatchApprovedNativeWork();
    } finally {
      this.running = false;
    }
  }

  /** Helper and session host operations, which run only while no restart holds turns. */
  private replaceDelegatedNativeJob(
    job: NativeHelperJob | PreviewMonitorJob | SessionHostJob,
  ): void {
    switch (job.target) {
      case "native-helper":
        this.replaceHelper(job);
        break;
      case "preview-monitor":
        this.replaceMonitor(job);
        break;
      case "session-host":
        this.replaceSessionHost(job);
        break;
    }
  }

  private delegatedNativeReady(job: NativeHelperJob | PreviewMonitorJob | SessionHostJob): boolean {
    const approval = job.delegatedApproval;
    if (!approval) return true;
    const activation = this.approvalPolicy.maintenanceRequestsAfter?.();
    const authority = this.approvalPolicy.authority?.();
    if (
      !delegableNative(job) ||
      activation !== approval.policyActivatedAt ||
      authority !== approval.authoritySha256 ||
      job.revision !== approval.requestRevision ||
      job.planSha256 !== approval.planSha256
    ) {
      this.replaceDelegatedNativeJob({
        ...job,
        status: "rejected",
        detail: "Delegated approval changed before dispatch. No operation started.",
      });
      return false;
    }
    return this.now() >= Date.parse(approval.dispatchAfter);
  }

  /**
   * Broker deployments and rebinds keep their strict records pending through the cancellation
   * window and hold the delegated approval in private evidence beside them, so a rolled-back
   * coordinator sees a pending request and waits for the owner. When the window ends, the
   * existing owner transition approves the exact revision and plan, and dispatch revalidates
   * the plan as for any approval.
   */
  private approveDelegatedBrokers(): void {
    const evidence = this.approvalPolicy.brokerDelegationEvidence;
    if (!evidence) return;
    const activation = this.approvalPolicy.maintenanceRequestsAfter?.();
    const authority = this.approvalPolicy.authority?.();
    const grant =
      activation && authority
        ? { policyActivatedAt: activation, authoritySha256: authority }
        : null;
    this.admitDelegatedBrokerQueue(grant, {
      store: evidence.deployment,
      jobs: structuredClone(this.brokerDeployments),
      decide: (job, decision) =>
        this.decideBrokerDeployment({
          operation: job.operation,
          id: job.id,
          revision: job.revision,
          planSha256: job.planSha256,
          decision,
        }),
      note: (job, detail) => this.deploymentWorkflow().note(job.id, job.revision, detail),
      operation: (job) => `${brokerOperationPrefix.deployment}:${job.operation}`,
    });
    this.admitDelegatedBrokerQueue(grant, {
      store: evidence.rebind,
      jobs: this.listBrokers(),
      decide: (job, decision) =>
        this.decideBroker({
          operation: job.operation,
          id: job.id,
          revision: job.revision,
          planSha256: job.planSha256,
          decision,
        }),
      note: (job, detail) => this.replaceBroker({ ...job, detail }),
      operation: (job) => `${brokerOperationPrefix.rebind}:${job.operation}`,
    });
  }

  private admitDelegatedBrokerQueue<J extends PreviewBrokerJob | PreviewBrokerDeploymentJob>(
    grant: DelegationGrant | null,
    queue: {
      store: DelegationEvidence;
      jobs: J[];
      decide(job: J, decision: "approve" | "cancel"): unknown;
      note(job: J, detail: string): void;
      operation(job: J): string;
    },
  ): void {
    for (const job of queue.jobs) {
      const approval = queue.store.get(job.id);
      if (job.status !== "pending") {
        // Decided by the owner, management or dispatch: the evidence is spent.
        if (approval) queue.store.delete(job.id);
        continue;
      }
      if (job.stage !== "prepared") continue;
      const step = delegatedAdmissionStep(
        { ...job, delegatedApproval: approval },
        { grant, operations: [queue.operation(job)], planSha256: job.planSha256, now: this.now() },
      );
      try {
        if (step === "attach" && grant) {
          const next = delegatedApproval(grant, {
            requestRevision: job.revision,
            planSha256: job.planSha256,
            now: this.now(),
            cancellationDelayMs: this.approvalPolicy.cancellationDelayMs ?? 30_000,
          });
          queue.store.set(job.id, next);
          queue.note(
            job,
            `Approved under owner maintenance delegation. Starts after ${next.dispatchAfter} unless cancelled.`,
          );
        } else if (step === "invalid") {
          queue.decide(job, "cancel");
          queue.store.delete(job.id);
        }
        // A ready request stays pending; drainBrokers claims it at dispatch.
      } catch {
        // A request that changed meanwhile keeps its own state; the next drain re-reads it.
      }
    }
  }

  private approveDelegatedNativeRequests(): void {
    const activation = this.approvalPolicy.maintenanceRequestsAfter?.();
    const authority = this.approvalPolicy.authority?.();
    for (const job of [...this.helpers, ...this.monitors, ...this.sessionHosts]) {
      if (job.status === "approved") {
        this.delegatedNativeReady(job);
        continue;
      }
      if (
        !activation ||
        !authority ||
        !delegableNative(job) ||
        job.status !== "pending" ||
        job.stage !== "prepared" ||
        job.requestedBy !== "host-agent" ||
        Date.parse(job.createdAt) < Date.parse(activation)
      )
        continue;
      const revision = randomUUID();
      const dispatchAfter = new Date(
        this.now() + (this.approvalPolicy.cancellationDelayMs ?? 30_000),
      ).toISOString();
      this.replaceDelegatedNativeJob({
        ...job,
        revision,
        status: "approved",
        approvedAt: new Date(this.now()).toISOString(),
        delegatedApproval: {
          policyActivatedAt: activation,
          authoritySha256: authority,
          requestRevision: revision,
          planSha256: job.planSha256,
          dispatchAfter,
        },
        detail: `Approved under owner maintenance delegation. Cancellation remains available before ${dispatchAfter}.`,
      });
    }
  }

  private async dispatchApprovedNativeWork(): Promise<void> {
    for (const job of this.helpers.filter((candidate) => candidate.status === "approved")) {
      if (this.helperRecoveryRequired()) break;
      await this.dispatchHelper(job);
    }
    for (const job of this.sessionHosts.filter((candidate) => candidate.status === "approved"))
      await this.dispatchSessionHost(job);
  }

  private async reconcileRunningRestarts(): Promise<boolean> {
    const jobs = this.jobs.filter((job) => job.standingInterruption && job.status === "running");
    for (const job of jobs) await this.observeInterruption(job);
    return jobs.length > 0 || this.recoverHostUpdate();
  }

  private async dispatchApprovedRestarts(): Promise<boolean> {
    for (const job of this.jobs.filter((candidate) => candidate.status === "approved")) {
      await this.dispatch(job);
      if (
        this.jobs.some(
          (candidate) => candidate.status === "running" && candidate.standingInterruption,
        )
      )
        return true;
    }
    return false;
  }

  private async releaseFinishedHolds(): Promise<void> {
    for (const job of this.jobs.filter(
      (candidate) =>
        (candidate.finishCurrentTurns || candidate.continuationCaptureRequested) &&
        !candidate.holdReleased &&
        ["rejected", "failed", "succeeded"].includes(candidate.status),
    ))
      await this.releaseCompletedHold(job);
  }

  private automaticDispatchReady(job: RestartJob): boolean {
    this.refreshApprovalPolicy();
    const admitted = this.jobs.find((item) => item.id === job.id);
    if (admitted?.status !== "approved" || admitted.revision !== job.revision) return false;
    if (job.automaticApproval && this.supervisorRecoveryRequired(job.target)) return false;
    if (job.automaticDispatchAfter && this.now() < Date.parse(job.automaticDispatchAfter)) {
      const detail = `Automatically approved. Cancellation is available before ${job.automaticDispatchAfter}; no restart hold has begun.`;
      if (job.detail !== detail) this.replace({ ...job, detail });
      return false;
    }
    return true;
  }

  private async prepareApprovedUpdate(job: RestartJob): Promise<RestartJob | null> {
    if (
      !job.update ||
      (job.target !== "host" && !job.finishCurrentTurns) ||
      !this.executor.prepareInstallation ||
      job.updatePreparation === "prepared"
    )
      return job;
    this.replace({
      ...job,
      updatePreparation: "preparing",
      detail:
        "Building and validating approved source. Current work remains admissible; cancellation is available.",
    });
    try {
      const preparation = this.executor.prepareInstallation(job);
      if (job.target === "host") {
        await withTimeout(
          preparation,
          this.hostBuildDeadlineMs,
          "The Host build exceeded its deadline before activation.",
        );
      } else await preparation;
    } catch (error) {
      const current = this.jobs.find((item) => item.id === job.id);
      if (current?.status === "approved" && current.revision === job.revision)
        this.replace({
          ...current,
          status: "failed",
          detail: restartFailureDetail(current, error),
        });
      return null;
    }
    this.refreshApprovalPolicy();
    const current = this.jobs.find((item) => item.id === job.id);
    if (current?.status !== "approved" || current.revision !== job.revision) return null;
    const prepared: RestartJob = { ...current, updatePreparation: "prepared" };
    this.replace(prepared);
    return prepared;
  }

  private async readyAfterInspection(job: RestartJob): Promise<boolean> {
    if (!job.whenIdle) return true;
    let impact: RestartImpact;
    try {
      impact = await this.inspectBeforeRestart(job);
    } catch (error) {
      impact = {
        target: job.target,
        agents: [],
        pendingStarts: 0,
        checkedAt: new Date(this.now()).toISOString(),
        idleRestartSupported: false,
        error:
          error instanceof RestartRequestError
            ? error.message
            : "Cannot verify agent activity. Waiting for the target.",
      };
    }
    // Policy and credentials may change while the target is being inspected.
    this.refreshApprovalPolicy();
    const current = this.jobs.find((candidate) => candidate.id === job.id);
    if (current?.status !== "approved" || current.revision !== job.revision) return false;
    const waiting =
      impact.error ||
      !impact.idleRestartSupported ||
      impact.agents.length > 0 ||
      impact.pendingStarts > 0;
    this.logHolders(current, impact);
    if (current.cooperativeDrainPreparation && this.afterHoldDeadline === "auto") {
      const settled = await this.advanceCooperativePreparation(current, impact);
      return settled && !waiting;
    }

    if (waiting) {
      const detail =
        impact.error ||
        (!impact.idleRestartSupported
          ? "Waiting for a daemon update that supports safe idle restarts"
          : `Waiting for ${impact.agents.length} active agents and ${impact.pendingStarts} starting operations`);
      const next = this.holdDeadline(current, detail);
      if (next !== current) this.replace(next);
      return this.afterHoldWait(next, impact);
    }
    return true;
  }

  /** What a waiting hold does once its deadline has passed; false keeps waiting. */
  private async afterHoldWait(job: RestartJob, impact: RestartImpact): Promise<boolean> {
    const held = this.holds.get(job.id);
    if (held?.stops) {
      const overdue = this.now() - held.startedAt - INSTALL_WIND_DOWN_MS;
      if (overdue >= INSTALL_STOP_GRACE_MS) {
        const minutes = Math.round((INSTALL_WIND_DOWN_MS + INSTALL_STOP_GRACE_MS) / 60_000);
        await this.endInstallHold(
          job,
          `${minutes} minutes after new messages were held, ${leftOnTarget(impact)}.`,
        );
      } else if (held.exceeded) await this.stopHeldTurns(job);
      return false;
    }
    if (!held && installHold(job) && this.executor.stopHeldTurns) {
      await this.boundUnacceptedHold(job, impact);
      return false;
    }
    if (this.afterHoldDeadline === "auto" && held?.exceeded)
      return this.advanceCooperativePreparation(job, impact);
    return false;
  }

  /**
   * An installation's hold the target has not accepted has no wind-down clock, so its attempts
   * get their own bound. The target may already hold new messages from the continuation
   * capture, with agents told a time, while the acknowledgement keeps failing. Past the bound
   * the job fails and the hold is released. Counted in this process: a coordinator restart
   * starts it again.
   */
  private async boundUnacceptedHold(job: RestartJob, impact: RestartImpact): Promise<void> {
    const first = this.holdAttempts.get(job.id) ?? this.now();
    this.holdAttempts.set(job.id, first);
    if (this.now() - first < INSTALL_HOLD_ATTEMPT_LIMIT_MS) return;
    const minutes = Math.round(INSTALL_HOLD_ATTEMPT_LIMIT_MS / 60_000);
    await this.endInstallHold(
      job,
      `The target did not accept the hold on new messages within ${minutes} minutes${impact.error ? ` (${impact.error})` : ""}.`,
    );
  }

  private automaticDeadline(job: RestartJob): boolean {
    return (
      job.cooperativeDrainPreparation?.phase === "settled" &&
      job.cooperativeDrainPreparation.intent.approvedRevision === job.revision
    );
  }

  private cooperativeImpactMatches(job: RestartJob, impact: RestartImpact): boolean {
    return (
      !impact.error &&
      impact.idleRestartSupported &&
      impact.pendingStarts === 0 &&
      impact.restartDrainObservationSupported === true &&
      impact.restartDrainId === job.id
    );
  }

  private currentCooperativeJob(job: RestartJob): RestartJob | null {
    const current = this.jobs.find((item) => item.id === job.id);
    return current?.status === "approved" && current.revision === job.revision ? current : null;
  }

  private async advanceCooperativePreparation(
    job: RestartJob,
    impact: RestartImpact,
  ): Promise<boolean> {
    if (!this.cooperativeImpactMatches(job, impact)) return false;
    if (
      !this.executor.prepareCooperativePreparation ||
      !this.executor.dispatchCooperativePreparation ||
      !this.executor.observeCooperativePreparation
    ) {
      this.replace({
        ...job,
        detail:
          "Restart deadline passed. The authenticated cooperative preparation capability is unavailable; work remains held.",
      });
      return false;
    }
    try {
      if (!job.cooperativeDrainPreparation) {
        const phase = await this.executor.prepareCooperativePreparation(job);
        this.refreshApprovalPolicy();
        const current = this.currentCooperativeJob(job);
        if (!current) return false;
        job = {
          ...current,
          cooperativeDrainPreparation: phase,
          detail:
            "Restart deadline passed. Preparing a bounded interruption with saved continuation.",
        };
        this.replace(job);
        // Only the call that created the reservation may attempt dispatch. A
        // reconstructed reservation is observation-only, including after a lost reply.
        await this.executor.dispatchCooperativePreparation(job);
        this.loadState();
        const retained = this.jobs.find((item) => item.id === job.id);
        if (retained?.status !== "approved" || retained.revision !== job.revision) return false;
        job = retained;
      }
      const observed = await this.executor.observeCooperativePreparation(job);
      this.refreshApprovalPolicy();
      const current = this.currentCooperativeJob(job);
      if (!current) return false;
      this.replace({
        ...current,
        cooperativeDrainPreparation: observed,
        detail:
          observed.phase === "settled"
            ? "Automatic deadline preparation settled. Verifying idle source selection."
            : "Automatic deadline preparation is unverified. Observing the same generation without repeating interruption.",
      });
      return (
        observed.phase === "settled" && impact.agents.length === 0 && impact.pendingStarts === 0
      );
    } catch (error) {
      this.loadState();
      const current = this.jobs.find((item) => item.id === job.id);
      if (current?.status === "approved" && current.revision === job.revision)
        this.replace({ ...current, detail: restartFailureDetail(current, error) });
      return false;
    }
  }

  /** Deadline state stays coordinator-private; job approval and continuation stay journaled. */
  private holdDeadline(job: RestartJob, waitingDetail: string): RestartJob {
    if (!job.finishCurrentTurns)
      return job.detail === waitingDetail ? job : { ...job, detail: waitingDetail };
    const saved = this.holds.get(job.id);
    const current = saved && (!saved.revision || saved.revision === job.revision);
    // An installation's clock starts when its target accepts the hold (holdTurns), never while
    // the hold is still failing.
    if (!current && installHold(job) && this.executor.stopHeldTurns)
      return job.detail === waitingDetail ? job : { ...job, detail: waitingDetail };
    const held = current
      ? saved
      : { startedAt: this.now(), exceeded: false, revision: job.revision };
    // An installation whose target stops turns has its own fixed deadline and never asks.
    const stops = held.stops === true;
    const limit = stops ? INSTALL_WIND_DOWN_MS : this.finishTurnsDeadlineMs;
    const exceeded = this.now() - held.startedAt >= limit;
    const minutes = Math.round(limit / 60_000);
    if (exceeded && !held.exceeded) this.logHoldDeadline(job, minutes, stops);
    const deadlineAt = new Date(held.startedAt + limit).toISOString();
    this.updateProgress(job.id, (record) =>
      recordHoldDeadline(record, job, deadlineAt, this.isoNow()),
    );
    if (!this.holds.has(job.id) || saved?.revision !== job.revision || held.exceeded !== exceeded) {
      this.holds.set(job.id, { ...held, exceeded, revision: job.revision });
      this.persistHolds();
    }
    const detail = this.holdWaitDetail(waitingDetail, { stops, exceeded, minutes, deadlineAt });
    return job.detail === detail ? job : { ...job, detail };
  }

  private holdWaitDetail(
    waiting: string,
    hold: { stops: boolean; exceeded: boolean; minutes: number; deadlineAt: string },
  ): string {
    if (hold.stops) return `${waiting}. Turns still running at ${hold.deadlineAt} are stopped.`;
    if (hold.exceeded && this.afterHoldDeadline === "ask")
      return `Current turns have not finished after ${hold.minutes} minutes. ${waiting}. Keep waiting, choose Force restart now to review interrupting current turns, or cancel.`;
    return waiting;
  }

  private logHoldDeadline(job: RestartJob, minutes: number, stops: boolean): void {
    let message = "Restart hold passed its deadline; checking automatic restart admission";
    if (stops) message = "Installation wind-down ended; stopping turns that are still running";
    else {
      this.markRequesterNotTold(job);
      if (this.afterHoldDeadline === "ask")
        message = "Restart hold passed its deadline; owner decision needed";
    }
    this.progress(message, {
      job: job.id,
      target: job.target,
      minutes,
      afterDeadline: stops ? "stop" : this.afterHoldDeadline,
    });
  }

  private isoNow(): string {
    return new Date(this.now()).toISOString();
  }

  /** Records each job's current step after every journal write or reload, and forgets gone jobs. */
  private observeProgress(startup = false): void {
    const at = this.isoNow();
    const ids = new Set(this.jobs.map((job) => job.id));
    let changed = false;
    for (const id of this.progressRecords.keys())
      if (!ids.has(id)) {
        this.progressRecords.delete(id);
        changed = true;
      }
    for (const job of this.jobs) {
      const record = this.progressRecords.get(job.id) ?? (startup ? this.heldSeed(job) : undefined);
      const next = recordRestartStep(record, job, at, startup);
      if (next === this.progressRecords.get(job.id)) continue;
      this.progressRecords.set(job.id, next);
      changed = true;
    }
    if (changed) this.persistProgress();
  }

  private updateProgress(
    id: string,
    change: (record: RestartProgressRecord | undefined) => RestartProgressRecord,
  ): void {
    const record = this.progressRecords.get(id);
    const next = change(record);
    if (next === record) return;
    this.progressRecords.set(id, next);
    this.persistProgress();
  }

  /** History is advisory: a failed write is logged once and never stops a restart. */
  private persistProgress(): void {
    try {
      this.progressState?.write(Object.fromEntries(this.progressRecords));
      this.progressWriteFailed = false;
    } catch (error) {
      if (!this.progressWriteFailed)
        this.progress("Restart progress history could not be saved", { error: String(error) });
      this.progressWriteFailed = true;
    }
  }

  /** The target acknowledged the hold: admission closed now, not when the job was approved. */
  private markHoldStart(job: RestartJob): void {
    this.updateProgress(job.id, (record) => recordHoldStart(record, job, this.isoNow()));
    this.observeProgress();
  }

  /**
   * The hold passed its deadline: record, once, that the requesting agent was not told. There is
   * no scoped service credential for messaging an arbitrary requester's thread, and an owner
   * connection would write the notice as owner evidence and clear that thread's pending
   * permissions, so nothing is delivered; the owner sees the overdue hold instead.
   */
  private markRequesterNotTold(job: RestartJob): void {
    if (!REQUESTER_ENVIRONMENT[job.requestedBy]) return;
    this.updateProgress(job.id, (record) =>
      record?.notice ? record : { ...(record ?? { steps: [] }), notice: { state: "not-notified" } },
    );
  }

  /**
   * A history first seen at startup for a job this coordinator already holds: the private hold
   * record carries its own measured start and deadline, so they are kept rather than guessed.
   */
  private heldSeed(job: RestartJob): RestartProgressRecord | undefined {
    const held = this.holds.get(job.id);
    if (!job.finishCurrentTurns || !held || (held.revision && held.revision !== job.revision))
      return undefined;
    const startedAt = new Date(held.startedAt).toISOString();
    const deadlineAt = new Date(held.startedAt + this.finishTurnsDeadlineMs).toISOString();
    return { steps: [], hold: { revision: job.revision, startedAt, deadlineAt } };
  }

  /** The reply-only progress fields; see `operationProgress`. */
  progressReply(job: RestartJob): RestartProgressReply {
    return restartProgressReply(job, this.progressRecords.get(job.id));
  }

  /** The reply impact with each holder's first sighting; see `operationProgress`. */
  progressImpact(job: RestartJob, impact: RestartJob["impact"]): RestartJob["impact"] {
    return withHolderSince(impact, job, this.progressRecords.get(job.id));
  }

  /** Whether a waiting hold passed its deadline. Reply-only; see `holdDeadlineExceeded`. */
  holdDeadlineExceeded(jobId: string): boolean {
    const held = this.holds.get(jobId);
    // An installation that stops turns at its deadline needs no decision from the owner.
    return this.afterHoldDeadline === "ask" && held?.exceeded === true && !held.stops;
  }

  /** Forgets holds and holder logs of jobs that are no longer approved and waiting. */
  private pruneHolds(): void {
    const waiting = new Set(
      this.jobs.filter((job) => job.status === "approved" && job.whenIdle).map((job) => job.id),
    );
    let changed = false;
    for (const id of this.holds.keys())
      if (!waiting.has(id)) {
        this.holds.delete(id);
        changed = true;
      }
    for (const id of this.loggedHolders.keys()) if (!waiting.has(id)) this.loggedHolders.delete(id);
    for (const id of this.holdAttempts.keys()) if (!waiting.has(id)) this.holdAttempts.delete(id);
    if (changed) this.persistHolds();
  }

  private persistHolds(): boolean {
    try {
      this.holdState?.write(Object.fromEntries(this.holds));
      return true;
    } catch {
      // Waiting can retry its timestamp, but automatic escalation requires a durable cause.
      return false;
    }
  }

  /** Logs each change in what a waiting restart holds for: agent IDs only, never titles. */
  private logHolders(job: RestartJob, impact: RestartImpact): void {
    const agents = impact.agents.map((agent) => agent.id).sort();
    this.updateProgress(job.id, (record) => recordHolders(record, job, agents, this.isoNow()));
    const signature = JSON.stringify([agents, impact.pendingStarts, Boolean(impact.error)]);
    const previous = this.loggedHolders.get(job.id);
    if (previous === signature) return;
    this.loggedHolders.set(job.id, signature);
    // An idle first check holds for nothing; there is no change to report.
    if (previous === undefined && !agents.length && !impact.pendingStarts && !impact.error) return;
    this.progress("Restart hold holders changed", {
      job: job.id,
      target: job.target,
      agents,
      pendingStarts: impact.pendingStarts,
      inspectionFailed: Boolean(impact.error),
    });
  }

  private async standingCandidateReady(job: RestartJob): Promise<boolean> {
    if (!job.standingDecision || !job.update) return true;
    const controller = new AbortController();
    this.candidateChecks.set(job.id, controller);
    try {
      if (!this.executor.verifyPreparedInstallation)
        throw new Error("Standing source updates require built candidate verification");
      await this.executor.verifyPreparedInstallation(job, { signal: controller.signal });
    } catch (error) {
      const current = this.jobs.find((item) => item.id === job.id);
      if (current?.status === "approved" && current.revision === job.revision)
        this.replace({
          ...current,
          status: "failed",
          detail: restartFailureDetail(current, error),
        });
      return false;
    } finally {
      this.candidateChecks.delete(job.id);
    }
    return this.automaticDispatchReady(job);
  }

  private async dispatch(job: RestartJob): Promise<void> {
    if (job.workerLaunchRequest) {
      this.replace({
        ...job,
        detail: "Protected Linux worker launch capability is unavailable; no effect dispatched.",
      });
      return;
    }
    await this.dispatchRestart(job);
  }

  private async prepareRestartContinuation(job: RestartJob): Promise<RestartJob | null> {
    // This separately reviewed operation admits interruption of unknown volatile work.
    // Do not fabricate an idle observation or create a hold on an unavailable daemon.
    if (job.engineRecoveryPlanSha256) return job;
    try {
      return await this.captureRestartContinuation(job);
    } catch (error) {
      const current = this.jobs.find((item) => item.id === job.id);
      if (current?.status === "approved" && current.revision === job.revision)
        this.replace({ ...current, detail: restartFailureDetail(current, error) });
      return null;
    }
  }

  private async dispatchRestart(job: RestartJob): Promise<void> {
    if (!this.lifecycleAdmitted(job) || !this.automaticDispatchReady(job)) return;
    if (!this.interruptionAvailable(job)) {
      this.replace({
        ...job,
        detail:
          "Unattended restart verification is unavailable. Installation maintenance needs an update.",
      });
      return;
    }
    if (this.factoryDispatchBlocked(job)) {
      this.replace({
        ...job,
        detail:
          "Factory startup selection requires reconciliation before another target lifecycle operation.",
      });
      return;
    }
    if (!this.factoryPlanCurrent(job)) {
      this.replace({
        ...job,
        status: "failed",
        detail: "Factory adoption plan changed; no new hold or restart dispatched.",
      });
      return;
    }
    const prepared = await this.prepareApprovedUpdate(job);
    if (!prepared) return;
    job = prepared;
    if (!this.automaticDispatchReady(job)) return;
    if (!(await this.standingCandidateReady(job))) return;
    if (!(await this.readyAfterInspection(job))) return;
    // Inspection may have durably reserved and observed an enrolled hold.
    job = this.jobs.find((item) => item.id === job.id) ?? job;
    const captured = await this.prepareRestartContinuation(job);
    if (!captured) return;
    job = captured;
    const preparedRunning = await this.prepareRunningRestart(job);
    if (!preparedRunning || !this.automaticDispatchReady(job)) return;
    job = preparedRunning;
    // Persist uncertainty before executing any plan code. Coordinator recovery
    // keeps this fence even when the process never returned a phase receipt.
    if (this.canObserveHostUpdate(job)) {
      this.writePhase(job, {
        id: job.id,
        revision: job.revision,
        sourceSha256: job.update!.sha256,
        phase: "validation",
        deadline: this.now() + this.dispatchDeadlineMs,
        installed: false,
      });
      this.replace(job);
      await this.executeHostUpdate(job);
      return;
    }
    this.replace(job);
    await this.executeDispatched(job);
  }

  /** An elapsed readiness window never authorizes another dispatch. */
  private async executeDispatched(job: RestartJob): Promise<void> {
    const fields = { jobId: job.id, target: job.target, revision: job.revision };
    this.progress("Restart dispatched; waiting for verified readiness", fields);
    const execution = this.executeApproved(job);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const expired = new Promise<"expired">((resolve) => {
      timer = setTimeout(() => resolve("expired"), this.dispatchDeadlineMs);
    });
    try {
      const outcome = await Promise.race([execution.then((detail) => ({ detail })), expired]);
      if (outcome === "expired") {
        this.expireDispatch(job, execution);
        return;
      }
      await this.finishRestartDispatch(job, outcome.detail);
      const status = this.jobs.find((item) => item.id === job.id)?.status;
      this.progress("Restart dispatch settled", { ...fields, status });
    } catch (error) {
      const detail = restartFailureDetail(job, error);
      this.replace({
        ...job,
        status: job.standingInterruption ? "running" : "failed",
        detail: job.standingInterruption
          ? "Restart outcome is unverified. Checking the target without restarting it again."
          : detail,
      });
      this.progress("Restart dispatch failed", { ...fields, detail });
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * The job as journaled now, while this dispatch still owns it: same revision and status.
   * Other writers share the journal file. Service maintenance saves its records without this
   * queue's snapshot, so a journal that merely differs from the snapshot is read again instead
   * of ending ownership. Treating any difference as a lost dispatch made every deadline path
   * return early, which left the job running and new messages held with nothing to end either.
   */
  private retainedHostDispatch(job: RestartJob): RestartJob | undefined {
    if (!isDeepStrictEqual(this.journal.read(), this.snapshot)) this.loadState();
    const current = this.jobs.find((item) => item.id === job.id);
    return current?.revision === job.revision && current.status === job.status
      ? current
      : undefined;
  }

  private phaseKey(job: RestartJob): string {
    return createHash("sha256")
      .update(JSON.stringify([job.id, job.revision]))
      .digest("hex");
  }

  private readPhase(job: RestartJob): HostPhase | undefined {
    const key = this.phaseKey(job);
    try {
      const receipt = this.hostPhaseState
        ? HostPhase.parse(this.hostPhaseState.read(key))
        : this.memoryPhases.get(key);
      if (
        receipt?.id === job.id &&
        receipt.revision === job.revision &&
        receipt.sourceSha256 === job.update?.sha256
      )
        return receipt;
    } catch {
      // Legacy and unreadable receipts provide no timing or dispatch authority.
    }
    return undefined;
  }

  private writePhase(job: RestartJob, receipt: HostPhase): void {
    const key = this.phaseKey(job);
    if (this.hostPhaseState) this.hostPhaseState.write(key, receipt);
    else this.memoryPhases.set(key, receipt);
  }

  private hostObservation(job: RestartJob): HostObservation {
    const key = "observation-" + this.phaseKey(job);
    const raw = this.hostPhaseState
      ? this.hostPhaseState.read(key)
      : this.memoryObservations.get(key);
    if (raw === undefined)
      return {
        id: job.id,
        revision: job.revision,
        sourceSha256: job.update!.sha256,
        installed: false,
      };
    const observed = HostObservation.parse(raw);
    if (
      observed.id !== job.id ||
      observed.revision !== job.revision ||
      observed.sourceSha256 !== job.update?.sha256
    )
      throw new RestartRequestError("Host observation belongs to another dispatch.");
    return observed;
  }

  private saveHostObservation(job: RestartJob, observation: HostObservation): void {
    const key = "observation-" + this.phaseKey(job);
    if (this.hostPhaseState) this.hostPhaseState.write(key, observation);
    else this.memoryObservations.set(key, observation);
  }

  verifiedInstalledCommit(job: RestartJob): string | null {
    if (!job.update) return null;
    try {
      if (this.hostObservation(job).installed) return job.update.sourceCommit;
    } catch {
      // Only previously verified evidence for this generation can identify the commit.
    }
    return this.readPhase(job)?.installed ? (job.update?.sourceCommit ?? null) : null;
  }

  private async executeHostUpdate(job: RestartJob): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let expire!: () => void;
    const elapsed = new Promise<null>((resolve) => {
      expire = () => resolve(null);
    });
    const arm = (deadline: number) => {
      clearTimeout(timer);
      timer = setTimeout(expire, Math.max(0, deadline - this.now()));
    };
    const onPhase: NonNullable<InstallUpdateOptions["onPhase"]> = (phase) => {
      const current = this.retainedHostDispatch(job);
      const receipt = this.readPhase(job);
      if (
        !current ||
        !receipt ||
        receipt.phase !== (phase === "readiness" ? "validation" : "readiness") ||
        this.now() >= receipt.deadline
      )
        throw new Error("Host activation phase reservation expired or changed.");
      const deadline = this.now() + this.dispatchDeadlineMs;
      this.writePhase(job, { ...receipt, phase, deadline });
      arm(deadline);
      return () => {
        const active = this.retainedHostDispatch(job);
        const retained = this.readPhase(job);
        if (
          !active ||
          retained?.phase !== phase ||
          retained.deadline !== deadline ||
          this.now() >= deadline
        )
          throw new Error("Host dispatch no longer owns this phase.");
      };
    };
    const initial = this.readPhase(job);
    if (!initial || initial.phase !== "validation" || this.now() >= initial.deadline) return;
    arm(initial.deadline);
    try {
      const result = await Promise.race([this.executeApproved(job, onPhase), elapsed]);
      const current = this.retainedHostDispatch(job);
      if (!current) return;
      const receipt = this.readPhase(job);
      if (result !== null && receipt?.phase === "publication" && this.now() < receipt.deadline)
        await this.finishRestartDispatch(current, result);
      else await this.recoverHostUpdate();
    } catch (error) {
      const current = this.retainedHostDispatch(job);
      if (!current) return;
      if (this.readPhase(job)?.phase === "validation")
        this.replace({ ...current, status: "failed", detail: restartFailureDetail(job, error) });
      else await this.recoverHostUpdate();
    } finally {
      clearTimeout(timer);
    }
  }

  private async observeHost(job: RestartJob, receipt: HostPhase | undefined, limit: number) {
    try {
      const state = await withTimeout(
        this.executor.verifyLateHostUpdate!(job),
        Math.max(1, limit),
        "Host activation verification timed out.",
      );
      if (!this.retainedHostDispatch(job) || !isDeepStrictEqual(this.readPhase(job), receipt))
        return null;
      const observed = this.hostObservation(job);
      if (!observed.installed && (state === "installed" || state === "published"))
        this.saveHostObservation(job, { ...observed, installed: true });
      return state;
    } catch {
      return null;
    }
  }

  private async observeFailedHost(): Promise<void> {
    const job = this.jobs.findLast((item) => item.target === "host");
    if (job?.status !== "failed" || !this.canObserveHostUpdate(job)) return;
    const receipt = this.readPhase(job);
    const now = this.now();
    if (
      !receipt ||
      receipt.phase === "validation" ||
      this.verifiedInstalledCommit(job) ||
      now > receipt.deadline + 2 * this.dispatchDeadlineMs ||
      now < (this.observedFailedAt.get(job.id) ?? 0)
    )
      return;
    this.observedFailedAt.set(job.id, now + 15_000);
    await this.observeHost(job, receipt, this.dispatchDeadlineMs);
  }

  private async releaseExpiredHostHold(job: RestartJob, receipt: HostPhase | undefined) {
    const retained = this.readPhase(job);
    if (
      !this.retainedHostDispatch(job) ||
      retained?.phase !== receipt?.phase ||
      retained?.deadline !== receipt?.deadline
    )
      return undefined;
    if (
      receipt &&
      this.now() >= receipt.deadline &&
      !job.holdReleased &&
      (job.finishCurrentTurns || job.continuationCaptureRequested)
    )
      await this.releaseCompletedHold(job);
    return this.retainedHostDispatch(job);
  }

  // Observation evidence can be unreadable independently of the recovery clock.
  // This receipt only limits read-only recovery of the retained dispatch.
  private untimedRecoveryDeadline(job: RestartJob): number {
    const key = "recovery-" + this.phaseKey(job);
    try {
      const raw = this.hostPhaseState
        ? this.hostPhaseState.read(key)
        : this.memoryRecovery.get(key);
      if (raw !== undefined) {
        const saved = HostRecovery.parse(raw);
        return saved.id === job.id &&
          saved.revision === job.revision &&
          saved.sourceSha256 === job.update?.sha256
          ? saved.deadline
          : this.now();
      }
      let deadline = this.now() + this.dispatchDeadlineMs;
      try {
        deadline = Math.min(deadline, this.hostObservation(job).holdReleaseAfter ?? deadline);
      } catch {
        // An unreadable legacy observation cannot establish installed identity.
      }
      const saved = {
        id: job.id,
        revision: job.revision,
        sourceSha256: job.update!.sha256,
        deadline,
      };
      if (this.hostPhaseState) this.hostPhaseState.write(key, saved);
      else this.memoryRecovery.set(key, saved);
      return deadline;
    } catch {
      // A cutoff that cannot be read or persisted cannot authorize more observation time.
      return this.now();
    }
  }

  private async recoverUntimedHost(job: RestartJob): Promise<void> {
    if (!this.retainedHostDispatch(job)) return;
    const deadline = this.untimedRecoveryDeadline(job);
    const state =
      this.now() < deadline ? await this.observeHost(job, undefined, deadline - this.now()) : null;
    const current = this.retainedHostDispatch(job);
    if (!current || this.readPhase(job)) return;
    const expired = this.now() >= deadline;
    if (!expired && state === "published") {
      this.replace({
        ...current,
        status: "succeeded",
        detail: "Verified the approved running Host and published interface.",
      });
      return;
    }
    const installed = this.verifiedInstalledCommit(job);
    const detail = installed
      ? `Verified installed Host ${installed}. Publication is unconfirmed.`
      : "Host activation and publication are unconfirmed.";
    if (expired) {
      const failed = {
        ...current,
        status: "failed" as const,
        detail: `Recovery expired. ${detail} The dispatch was not replayed.`,
      };
      this.replace(failed);
      if (
        !failed.holdReleased &&
        (failed.finishCurrentTurns || failed.continuationCaptureRequested)
      )
        await this.releaseCompletedHold(failed);
      return;
    }
    if (current.detail !== detail) this.replace({ ...current, detail });
    if (
      installed &&
      !current.holdReleased &&
      (current.finishCurrentTurns || current.continuationCaptureRequested)
    )
      await this.releaseCompletedHold({ ...current, detail });
  }

  private async recoverHostUpdate(): Promise<boolean> {
    const job = this.jobs.find(
      (item) => item.status === "running" && this.canObserveHostUpdate(item),
    );
    if (!job) {
      await this.observeFailedHost();
      return false;
    }
    const receipt = this.readPhase(job);
    if (!receipt) {
      await this.recoverUntimedHost(job);
      return true;
    }
    let current = await this.releaseExpiredHostHold(job, receipt);
    if (!current) return true;
    if (receipt?.phase === "validation") {
      if (this.now() >= receipt.deadline)
        this.replace({
          ...current,
          status: "failed",
          detail: "Host candidate validation expired before activation.",
        });
      return true;
    }
    const remaining =
      receipt && this.now() < receipt.deadline
        ? receipt.deadline - this.now()
        : this.dispatchDeadlineMs;
    const state = await this.observeHost(job, receipt, remaining);
    current = this.retainedHostDispatch(job);
    if (!current) return true;
    if (state === "published") {
      this.replace({
        ...current,
        status: "succeeded",
        detail: "Verified the approved running Host and published interface.",
      });
      return true;
    }
    if (!current.holdReleased) current = await this.releaseExpiredHostHold(current, receipt);
    if (current && receipt && this.now() >= receipt.deadline + this.dispatchDeadlineMs)
      this.replace({
        ...current,
        status: "failed",
        detail:
          "Host activation or interface publication could not be verified before its deadline.",
      });
    return true;
  }

  private canObserveHostUpdate(job: RestartJob): boolean {
    return Boolean(
      job.target === "host" &&
      job.update &&
      !planBound(job) &&
      !job.standingInterruption &&
      this.executor.verifyLateHostUpdate,
    );
  }

  /**
   * Only a legacy automatic Host source update qualifies. It still waits out the
   * cancellation window, prepares and holds turns like any automatic update; the
   * setting is part of the grant authority, so changing it revokes undispatched grants.
   */
  private serviceRestartGranted(job: RestartJob): boolean {
    return Boolean(
      job.target === "host" &&
      job.update &&
      job.automaticApproval &&
      job.whenIdle &&
      !job.standingDecision &&
      !job.standingInterruption &&
      this.approvalPolicy.hostUpdateServiceRestart?.() === true &&
      // The grant must have been issued under the current setting. A change during
      // preparation never upgrades an existing grant to a full service restart.
      job.automaticAuthority !== undefined &&
      job.automaticAuthority === this.approvalPolicy.authority?.(),
    );
  }

  private expireDispatch(job: RestartJob, execution: Promise<string | null>): void {
    const fields = { jobId: job.id, target: job.target, revision: job.revision };
    const minutes = Math.round(this.dispatchDeadlineMs / 60_000);
    const current = this.jobs.find((item) => item.id === job.id);
    // Standing interruptions keep their own native observation of the outcome.
    if (
      current?.status === "running" &&
      current.revision === job.revision &&
      !job.standingInterruption
    )
      this.replace({
        ...current,
        status: "failed",
        detail: `No verified readiness within ${minutes} minutes of dispatch. The restart was not replayed; inspect the target before requesting another.`,
      });
    this.progress("Restart readiness deadline expired", { ...fields, minutes });
    void execution.then(
      (detail) =>
        this.progress("Restart outcome arrived after its deadline and was not applied", {
          ...fields,
          detail,
        }),
      (error: unknown) =>
        this.progress("Restart failed after its deadline", { ...fields, error: String(error) }),
    );
  }

  private requiresInterruption(job: RestartJob): boolean {
    // Native plan executors retain their own exact claims; worker transport does
    // not authorize supervisor replacement or Factory adoption.
    return Boolean(
      job.standingDecision &&
      job.automaticApproval &&
      !job.standingDecision.activationStep &&
      !planBound(job),
    );
  }

  private interruptionAvailable(job: RestartJob): boolean {
    if (!this.requiresInterruption(job)) return true;
    return Boolean(
      this.executor.prepareInterruption &&
      this.executor.restartHeld &&
      this.executor.observeInterruption,
    );
  }

  private async prepareRunningRestart(job: RestartJob): Promise<RestartJob | null> {
    if (!this.requiresInterruption(job)) return runningRestart(job);
    try {
      const intent = await this.serviceCall(() =>
        this.executor.prepareInterruption!(structuredClone(job)),
      );
      return runningRestart({ ...job, standingInterruption: intent });
    } catch {
      const current = this.jobs.find((candidate) => candidate.id === job.id);
      if (current?.status === "approved" && current.revision === job.revision)
        this.replace({
          ...current,
          detail: "Cannot verify current restart evidence. No new restart was dispatched.",
        });
      return null;
    }
  }

  private async finishRestartDispatch(job: RestartJob, detail: string | null): Promise<void> {
    if (job.standingInterruption) {
      this.replace({ ...job, detail: "Restart was dispatched; its outcome is still unverified." });
      await this.observeInterruption(job);
    } else if (detail === null) {
      this.replace({
        ...job,
        status: "approved",
        detail: "Waiting for the daemon to confirm it is idle before restarting.",
      });
      if (!job.finishCurrentTurns && job.continuationCaptureRequested)
        await this.releaseIdleContinuation(job);
    } else if (job.factoryRuntimePlanSha256) this.finishFactoryAdoption(job, detail);
    else if (job.supervisorPlanSha256) this.finishSupervisorMaintenance(job, detail);
    else this.replace({ ...job, status: "succeeded", detail });
  }

  private finishSupervisorMaintenance(job: RestartJob, detail: string): void {
    this.writeState(
      this.jobs.map((current) => {
        if (current.id === job.id) return { ...job, status: "succeeded" as const, detail };
        if (
          current.target === job.target &&
          current.supervisorPlanSha256 &&
          current.status === "failed" &&
          !current.supervisorRecoveredBy
        )
          return { ...current, supervisorRecoveredBy: job.id };
        return current;
      }),
      this.helpers,
    );
  }

  private async executeApproved(
    job: RestartJob,
    onPhase?: InstallUpdateOptions["onPhase"],
  ): Promise<string | null> {
    if (
      job.automaticApproval &&
      (job.automaticApproval.requestRevision !== job.revision ||
        job.automaticApproval.sourceSha256 !== job.update?.sha256)
    )
      throw new RestartRequestError("Automatic approval no longer matches the prepared request");
    if (this.executor.verifyDispatch) await this.executor.verifyDispatch(job);
    const dispatch = () => this.dispatchApproved(job, onPhase);
    if (
      job.target === "container-daemon" &&
      !job.engineRecoveryPlanSha256 &&
      this.executor.guardDevRestart
    )
      return this.executor.guardDevRestart(job, dispatch);
    return dispatch();
  }

  private async dispatchApproved(
    job: RestartJob,
    onPhase?: InstallUpdateOptions["onPhase"],
  ): Promise<string | null> {
    const planned = this.executePlanBound(job);
    if (planned) return planned;
    if (job.update) {
      if (!this.executor.installUpdate) throw new Error("Source update executor unavailable");
      return this.executor.installUpdate(job, {
        serviceRestart: this.serviceRestartGranted(job),
        onPhase,
      });
    }
    if (job.standingInterruption) {
      if (!this.executor.restartHeld)
        throw new RestartRequestError("Acknowledged restart executor is unavailable");
      return this.serviceCall(() => this.executor.restartHeld!(structuredClone(job)));
    }
    if (job.whenIdle) {
      if (!this.executor.restartWhenIdle) throw new Error("Idle restart executor unavailable");
      return this.executor.restartWhenIdle(job.target);
    }
    return this.executor.restart(job.target);
  }

  /** Exact reviewed plans run only through their own executor, never a worker restart. */
  private executePlanBound(job: RestartJob): Promise<string> | null {
    const operation = RESTART_OPERATIONS.find((candidate) => job[candidate.field]);
    if (!operation) return null;
    const run = operation.run(this.executor);
    if (
      (job.automaticApproval &&
        !automaticPermitted(
          job,
          Boolean(job.standingDecision),
          RESTART_OPERATIONS,
          Boolean(this.approvalPolicy.maintenanceRequestsAfter?.()),
        )) ||
      !run ||
      job[operation.field] !== operation.plan(this.executor)
    )
      throw new RestartRequestError(`${operation.planLabel} changed before dispatch`);
    return run(job);
  }

  async refreshImpacts(): Promise<void> {
    if (!this.active) return;
    if (this.refreshingImpacts) return;
    this.refreshingImpacts = true;
    try {
      const impacts = await this.impacts();
      for (const impact of impacts) this.impactCache.set(impact.target, impact);
    } finally {
      this.refreshingImpacts = false;
    }
  }

  async impacts(): Promise<RestartImpact[]> {
    this.requireActive();
    return Promise.all(
      (this.approvalPolicy.daemonTargets ?? (["host", "container-daemon"] as const)).map(
        async (target) => {
          try {
            if (!this.executor.inspect) throw new Error("Agent inspection unavailable");
            return await this.executor.inspect(target);
          } catch {
            return {
              target,
              checkedAt: new Date(this.now()).toISOString(),
              agents: [],
              pendingStarts: 0,
              idleRestartSupported: false,
              error: "Cannot verify agent activity. The target may be offline.",
            };
          }
        },
      ),
    );
  }

  private reconcilePending(): void {
    if (!this.active) return;
    const targets = new Set<RestartJob["target"]>();
    let changed = false;
    const jobs = [...this.jobs];
    for (let index = jobs.length - 1; index >= 0; index--) {
      const job = jobs[index]!;
      if (job.status === "approved" && this.factoryDispatchBlocked(job)) {
        // Revoke an undispatched approval retained by an older coordinator. Keep
        // finishCurrentTurns so the normal durable hold-release path still runs.
        changed = true;
        jobs[index] = {
          ...job,
          revision: randomUUID(),
          status: "failed",
          detail:
            "Approval revoked for Factory recovery. Prepare a new request after reconciliation.",
        };
        continue;
      }
      if (job.status !== "pending" || job.update || job.sourceBatch) continue;
      if (targets.has(job.target)) {
        changed = true;
        jobs[index] = {
          ...job,
          status: "rejected",
          detail: "Superseded by a newer request for this target",
        };
      } else {
        targets.add(job.target);
      }
    }
    if (changed) this.commit(jobs);
  }

  private replace(next: RestartJob): void {
    if (
      next.status === "succeeded" &&
      next.holdReleased &&
      this.automaticDeadline(next) &&
      !next.detail?.startsWith("Restarted automatically after")
    ) {
      next = {
        ...next,
        detail:
          `Restarted automatically after the current-turn deadline. Saved work is queued to continue. ${next.detail ?? ""}`.trim(),
      };
    }
    this.commit(this.jobs.map((job) => (job.id === next.id ? next : job)));
  }

  private commit(jobs: RestartJob[]): void {
    this.requireActive();
    this.writeState(jobs, this.helpers);
  }
  /**
   * Validates and writes the whole journal, then takes the written lists as the new memory. Every
   * list is passed in or defaults to the current one, so nothing is remembered before it is on
   * disk.
   */
  private writeState(
    jobs: RestartJob[],
    helpers: NativeHelperJob[],
    monitors: PreviewMonitorJob[] = this.monitors,
    services: MaintenanceServiceJob[] = this.listServices(),
    evidence?: MaintenanceServiceAdmissionEvidence,
    extra: {
      sessionHosts?: SessionHostJob[];
      brokers?: PreviewBrokerJob[];
      brokerDeployments?: PreviewBrokerDeploymentJob[];
    } = {},
  ): void {
    const sessionHosts = extra.sessionHosts ?? this.sessionHosts;
    const brokers = extra.brokers ?? this.brokers;
    const brokerDeployments = extra.brokerDeployments ?? this.brokerDeployments;
    const remaining = new Map<string, LifecycleJob>(
      [
        ...jobs,
        ...helpers,
        ...monitors,
        ...services,
        ...sessionHosts,
        ...brokers,
        ...brokerDeployments,
      ].map((job) => [job.id, job]),
    );
    const activity = this.operationalActivitySink ? createOperationalActivityBatch() : null;
    const next: LifecycleJob[] = [];
    for (const previous of this.snapshot) {
      const job = remaining.get(previous.id);
      if (job) {
        activity?.change(previous, job);
        next.push(job);
        remaining.delete(previous.id);
      }
    }
    for (const job of remaining.values()) activity?.change(undefined, job);
    next.push(...remaining.values());
    this.journal.write(next, evidence);
    this.snapshot = parseLifecycleJournal(next);
    this.jobs = jobs;
    this.helpers = helpers;
    this.monitors = monitors;
    this.brokers = brokers;
    this.brokerDeployments = brokerDeployments;
    this.sessionHosts = sessionHosts;
    if (activity && this.operationalActivitySink)
      activity.flush(this.operationalActivitySink, this.now);
    this.observeProgress();
  }

  private replaceService(
    previous: MaintenanceServiceJob,
    next: MaintenanceServiceJob,
    evidence?: MaintenanceServiceAdmissionEvidence,
  ): void {
    if (!this.journal.mutate)
      throw new RestartRequestError("Atomic maintenance journal is unavailable");
    this.journal.mutate((jobs) => {
      const retained = jobs.find((job) => job.id === previous.id);
      if (!retained || !isDeepStrictEqual(retained, previous))
        throw new RestartRequestError("Maintenance journal changed; inspect its current receipt");
      return jobs.map((job) => (job.id === previous.id ? next : job));
    }, evidence);
    if (this.operationalActivitySink) {
      const activity = createOperationalActivityBatch();
      activity.change(previous, next);
      activity.flush(this.operationalActivitySink, this.now);
    }
  }

  private async drainServices(): Promise<void> {
    if (!this.serviceMaintenanceAvailable()) return;
    const jobs = this.listServices();
    const job = selectMaintenanceServiceWork(
      jobs,
      (candidate) =>
        candidate.status === "running" ||
        (this.serviceMaintenanceOperations().includes(candidate.operation) &&
          (candidate.status !== "pending" || serviceCheckDue(candidate, this.now()))),
    );
    if (!job) return;
    if (job.status === "running") {
      if (serviceCheckDue(job, this.now())) await this.observeService(job);
      return;
    }
    if (this.jobs.some(continuationFenced)) return;
    // A linked successor must pass the same locked chain/exclusion admission.
    // Its exact uncertain ancestors necessarily make ordinary idle admission false.
    if (!job.proposal.recoveryOf && this.journal.admissionAvailable?.() === false) return;
    try {
      const authority = this.approvalPolicy.serviceAuthority!(job);
      if (!authority) {
        if (job.status === "approved") this.cancelService(job.id, job.revision);
        return;
      }
      if (!serviceCheckDue(job, this.now())) return;
      if (job.status === "approved" && this.now() < Date.parse(job.approval!.dispatchAfter)) return;
      const proof = serviceInspectionProof(
        job,
        await this.serviceCall(() =>
          this.executor.maintenanceServices!.inspect(structuredClone(job)),
        ),
      );
      if (
        !isDeepStrictEqual(
          this.listServices().find((item) => item.id === job.id),
          job,
        )
      )
        return;
      if (job.status === "pending") {
        this.replaceService(job, approveServiceJob(job, authority, proof, this.now()), proof);
        return;
      }
      const reserved = reserveServiceJob(job, proof, this.now());
      this.replaceService(job, reserved, proof);
      await this.executeService(reserved);
    } catch {
      this.recordServiceCheckFailure(job.id);
    }
  }

  private async serviceCall<T>(call: () => Promise<T>): Promise<T> {
    // Select the Node overload even when client ambient timer types are present.
    const scheduleTimeout: (callback: () => void, delay: number) => NodeJS.Timeout = setTimeout;
    let timer: ReturnType<typeof scheduleTimeout> | undefined;
    const deadline = new Promise<never>((_resolve, reject) => {
      timer = scheduleTimeout(
        () =>
          reject(
            new RestartRequestError(
              "Native maintenance response timed out; inspect the retained generation",
            ),
          ),
        30_000,
      );
      timer.unref();
    });
    try {
      return await Promise.race([call(), deadline]);
    } finally {
      clearTimeout(timer);
    }
  }

  private async observeInterruption(job: RestartJob): Promise<void> {
    if (!this.executor.observeInterruption) return;
    if (
      job.interruptionChecks &&
      (job.interruptionChecks.attempts >= 3 ||
        this.now() < Date.parse(job.interruptionChecks.nextCheckAt))
    )
      return;
    let detail: string | null = null;
    try {
      detail = await this.serviceCall(() =>
        this.executor.observeInterruption!(structuredClone(job)),
      );
    } catch {
      // Failed inspection is uncertainty; preserve the same generation.
    }
    const retained = this.journal.read().find((candidate) => candidate.id === job.id);
    if (!retained || (retained.target !== "host" && retained.target !== "container-daemon"))
      throw new RestartRequestError("Retained interruption request is unavailable");
    const current = retained;
    if (
      current?.status !== "running" ||
      current.revision !== job.revision ||
      !isDeepStrictEqual(current.standingInterruption, job.standingInterruption)
    )
      throw new RestartRequestError("Retained interruption generation changed during observation");
    if (detail === null) {
      const attempts = Math.min(3, (current.interruptionChecks?.attempts ?? 0) + 1);
      const delays = [5000, 15000, 60000];
      const checkedAt = this.now();
      this.replace({
        ...current,
        detail:
          attempts === 3
            ? "Restart outcome remains unverified after three checks. Review installation recovery."
            : "Checking whether the approved restart completed. Its outcome is still unverified.",
        interruptionChecks: {
          attempts,
          checkedAt: new Date(checkedAt).toISOString(),
          nextCheckAt: new Date(checkedAt + delays[attempts - 1]).toISOString(),
        },
      });
      return;
    }
    this.replace({ ...current, status: "succeeded", detail });
  }

  private async executeService(job: MaintenanceServiceJob): Promise<void> {
    try {
      // This call is made only on the transition that created the reservation.
      // Reopened or uncertain generations enter observeService exclusively.
      const result = await this.serviceCall(() =>
        this.executor.maintenanceServices!.execute(
          structuredClone(job),
          structuredClone(job.reservation!),
        ),
      );
      this.retainServiceObservation(job, result);
    } catch {
      this.recordServiceCheckFailure(job.id);
    }
  }

  private async observeService(job: MaintenanceServiceJob): Promise<void> {
    try {
      const result = await this.serviceCall(() =>
        this.executor.maintenanceServices!.observe(
          structuredClone(job),
          structuredClone(job.reservation!),
        ),
      );
      this.retainServiceObservation(job, result);
    } catch {
      this.recordServiceCheckFailure(job.id);
    }
  }

  private retainServiceObservation(
    job: MaintenanceServiceJob,
    result: MaintenanceServiceNativeObservation,
  ): void {
    const current = this.listServices().find((item) => item.id === job.id);
    if (
      !current ||
      current.status !== "running" ||
      !isDeepStrictEqual(current.reservation, job.reservation)
    )
      throw new RestartRequestError("Maintenance generation changed during native observation");
    const observed = observeServiceJob(current, result, this.now());
    this.journal.mutate!(
      (jobs) => retainServiceRecoveryObservation(jobs, current, observed.job),
      observed.proof,
    );
  }

  private recordServiceCheckFailure(id: string): void {
    const current = this.listServices().find((item) => item.id === id);
    if (
      current &&
      ["pending", "approved", "running"].includes(current.status) &&
      serviceCheckDue(current, this.now())
    )
      this.replaceService(current, failedServiceCheck(current, this.now()));
  }

  listServices(): MaintenanceServiceJob[] {
    // Factory may have consumed the native intent independently. Preserve that
    // fresh receipt when ordinary daemon progress writes the shared journal.
    return this.journal.read().filter(isMaintenanceService);
  }
}

function continuationId(job: RestartJob): string {
  return job.continuationCaptureId ?? job.id;
}

/** A released capture needs no cause, and v689 strict journals reject the field. */
function withoutCaptureId(job: RestartJob): RestartJob {
  const { continuationCaptureId: _released, ...retained } = job;
  return retained;
}

function refusePlanBoundContribution(input: RestartRequest): void {
  // Factory adoption is checked first, as before, so combined requests name it.
  const ordered = [...RESTART_OPERATIONS].sort(
    (a, b) => Number(Boolean(b.ownsFactoryRecovery)) - Number(Boolean(a.ownsFactoryRecovery)),
  );
  for (const operation of ordered)
    if (namesOperation(operation, input))
      throw new RestartRequestError(
        `${operation.label} cannot be submitted as a source contribution`,
      );
}

/** Two requests for one target must name the same reviewed plans. */
function assertSameOperationScope(active: RestartJob, input: RestartRequest): void {
  const differs = (operation: ReviewedRestartOperation) =>
    active[operation.field] !== input[operation.field] ||
    (operation.ownsFactoryRecovery &&
      active.factoryRuntimeRecoveryOf !== input.factoryRuntimeRecoveryOf);
  if (RESTART_OPERATIONS.some((operation) => !operation.ownedTargetMessage && differs(operation)))
    throw new RestartRequestError(DEFAULT_SHARED_TARGET_MESSAGE);
  for (const operation of RESTART_OPERATIONS)
    if (operation.ownedTargetMessage && differs(operation))
      throw new RestartRequestError(operation.ownedTargetMessage);
}

/** The plan fields a request-again carries, in their original order. */
function operationBindings(job: RestartJob): Partial<RestartRequest> {
  const bindings: Partial<RestartRequest> = {};
  for (const operation of RESTART_OPERATIONS) {
    bindings[operation.field] = job[operation.field];
    if (operation.ownsFactoryRecovery)
      bindings.factoryRuntimeRecoveryOf = job.factoryRuntimeRecoveryOf;
  }
  return bindings;
}

/** Only an undispatched or running continuation fences other lifecycle work. A
 * terminal job keeps retrying its release without blocking unrelated recovery. */
function continuationFenced(job: RestartJob): boolean {
  return Boolean(
    job.continuationCaptureRequested &&
    !job.holdReleased &&
    (job.status === "approved" || job.status === "running"),
  );
}

function runningRestart(job: RestartJob): RestartJob {
  let detail = "Restarting the approved target and checking its identity and readiness";
  if (job.target === "host" && job.updatePreparation === "prepared")
    detail = "Activating the prepared Host release and checking replacement readiness";
  else if (job.update)
    detail = `Building approved source for ${job.target === "host" ? "Host and the interface" : "Dev"}, then verifying replacement readiness`;
  return {
    ...job,
    ...(job.factoryRuntimePlanSha256 ? { factoryRuntimeRecoveryRequired: true } : {}),
    status: "running",
    detail,
  };
}

function restartFailureDetail(job: RestartJob, error: unknown): string {
  if (job.factoryRuntimePlanSha256)
    return "Factory adoption failed. Retained startup selection requires reconciliation.";
  return error instanceof Error ? error.message : "Restart failed";
}
