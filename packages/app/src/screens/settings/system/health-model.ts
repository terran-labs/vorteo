import type { InstallationUpgrade, UpgradeStatus } from "@getpaseo/protocol/installation-upgrades";
import {
  failedUpgradeResolution,
  failedUpgradeTitle,
} from "@/execution-installation/installation-upgrades-model";
import {
  byTarget,
  byTargetAndOperation,
  instructionRequestIsStale,
  recordsNeedingReview,
  upgradeTarget,
  withDismissals,
  type ReviewableRecord,
  type TargetKey,
} from "@/execution-installation/failure-review";
import type { HealthDismissalQueue } from "@getpaseo/protocol/health-dismissals";
import type { HealthCard, HealthCardHost } from "@/execution-installation/health-cards";
import { helperVerificationSuperseded } from "@/execution-installation/helper-review";
import { restartOwnerState } from "@/execution-installation/owner-waiting";
import { sessionHostFailureResolved } from "@/execution-installation/session-host-review";
import { currentSystemRestarts, type InstallationSystemState } from "./system-adapter-model";

/**
 * One problem in the System health list: what is wrong, where it stands now, and the setting
 * that resolves it. `count` is how many requests the row stands for, so the rows add up to the
 * number on the "System needs attention" button.
 */
export interface SystemHealthItem {
  id: string;
  label: string;
  status: string;
  count: number;
  recoveryStep?: RecoveryStep;
  jobCounts?: JobCounts;
  /** Catalog entry whose row the Fix button jumps to. */
  settingId?: string;
  /** Pane the Fix button jumps to when no single row owns the fix. */
  pane: string;
  /** The request card Fix opens, expanding the section that holds it. Wins over settingId. */
  card?: HealthCard;
  /** The collapsed section holding `card`. */
  cardHost?: HealthCardHost;
  /** The card renders only with owner access, so Fix asks to unlock first. */
  needsUnlock?: boolean;
  /** The card opens as a sheet, such as restart approvals, so Fix does not scroll the page. */
  cardInSheet?: boolean;
  /** An update item: at least one of its updates failed. A coordinator item: it is broken. */
  failed?: boolean;
}

type ReviewableJob = ReviewableRecord;
type RecoveryStep = "verify" | "rollback-waiting" | "rollback-approved" | "checking" | "host-agent";

function recoveryInstruction(step: RecoveryStep, count: number): string {
  switch (step) {
    case "verify":
      return "Verify the installed helper";
    case "rollback-waiting":
      return "Review the prepared rollback";
    case "rollback-approved":
      return "A rollback is approved";
    case "checking":
      return "Vorteo is checking whether the change took effect";
    case "host-agent":
      return `Ask a Host agent to review ${count === 1 ? "it" : "them"}`;
  }
}

function helperRecoveryStep(state: InstallationSystemState): RecoveryStep | undefined {
  let step: RecoveryStep | undefined;
  for (const failed of state.helperJobs) {
    if (failed.stage !== "recovery_required" || failed.status !== "failed") continue;
    const rollbacks = state.helperJobs.filter(
      (candidate) =>
        candidate.operation === "native-helper-rollback" &&
        candidate.plan.recoveryOf?.id === failed.id,
    );
    const superseded = helperVerificationSuperseded(failed, state.helperJobs);
    if (
      !superseded &&
      rollbacks.some((job) => job.status === "pending" && job.stage === "prepared")
    )
      return "rollback-waiting";
    if (rollbacks.some((job) => job.status === "approved" || job.status === "running"))
      step ??= "rollback-approved";
    else if (!superseded) step = "verify";
  }
  return step;
}

function brokerRecoveryStep(state: InstallationSystemState): RecoveryStep | undefined {
  let step: RecoveryStep | undefined;
  for (const job of state.brokerJobs) {
    if (job.stage !== "recovery_required") continue;
    if (
      !job.approvedAt ||
      job.observation?.kind === "precommit-held" ||
      job.observation?.kind === "unresolved"
    )
      return "host-agent";
    step = "checking";
  }
  return step;
}

function plural(count: number, noun: string): string {
  return `${count} ${noun}${count === 1 ? "" : "s"}`;
}

interface JobCounts {
  recovery: number;
  preparing: number;
  waiting: number;
  failed: number;
}

function countJobs(jobs: readonly ReviewableJob[]): JobCounts {
  const counts = { recovery: 0, preparing: 0, waiting: 0, failed: 0 };
  for (const job of jobs) {
    if (job.stage === "recovery_required") counts.recovery++;
    else if (job.status === "pending" && job.stage === "preparing") counts.preparing++;
    else if (job.status === "pending") counts.waiting++;
    else counts.failed++;
  }
  return counts;
}

function jobStatus(counts: JobCounts, recoveryStep?: RecoveryStep): string {
  const parts = [
    counts.recovery ? recoveryStatus(counts.recovery) : null,
    counts.preparing ? `${counts.preparing} preparing` : null,
    counts.waiting ? `${counts.waiting} waiting for approval` : null,
    counts.failed ? `${counts.failed} failed` : null,
  ];
  const status = parts.filter(Boolean).join(", ");
  if (!recoveryStep) return status;
  const clears = counts.recovery === 1 ? "it clears" : "they clear";
  return `${status}. ${recoveryInstruction(recoveryStep, counts.recovery)}; restarts wait until ${clears}.`;
}

function recoveryStatus(count: number): string {
  return `${count} ${count === 1 ? "needs" : "need"} recovery`;
}

interface QueueDefinition {
  id: string;
  noun: string;
  jobs: (state: InstallationSystemState) => readonly ReviewableJob[];
  /**
   * Which records replace each other. Restarts, broker, monitor, helper and service jobs are
   * keyed by the service they act on, session host jobs by service and operation; instruction requests have no target, so a
   * pending one counts until it is decided or goes stale.
   */
  targetKey: TargetKey<ReviewableJob>;
  /** Where the owner's dismissals of this queue's failures are recorded. */
  dismissalQueue?: HealthDismissalQueue;
  recoveryStep?: (state: InstallationSystemState) => RecoveryStep | undefined;
  card: HealthCard;
  pane: string;
}

const noTarget = () => null;

/** Pending requests written against the current instructions. Stale ones cannot be applied. */
function currentInstructionRequests(state: InstallationSystemState): ReviewableJob[] {
  const overview = state.instructionRequests;
  if (!overview) return [];
  return overview.requests.filter(
    (request) => !instructionRequestIsStale(request, overview.revision),
  );
}

const QUEUES: readonly QueueDefinition[] = [
  {
    id: "restarts",
    dismissalQueue: "restart",
    noun: "restart request",
    // A pending restart another agent handles, or recorded policy will approve, is not
    // waiting on the owner: it counts nowhere, matching Details and the Host card (#656).
    jobs: (state) =>
      currentSystemRestarts(state).filter(
        (job) => job.status !== "pending" || restartOwnerState(job) === "waiting",
      ),
    targetKey: byTarget as TargetKey<ReviewableJob>,
    card: "restarts",
    pane: "system.overview",
  },
  {
    id: "helper",
    dismissalQueue: "native-helper",
    noun: "native helper request",
    jobs: (state) => state.helperJobs,
    targetKey: byTarget as TargetKey<ReviewableJob>,
    card: "helper",
    pane: "system.overview",
    recoveryStep: helperRecoveryStep,
  },
  {
    id: "broker",
    dismissalQueue: "preview-broker",
    noun: "preview broker request",
    jobs: (state) => state.brokerJobs,
    targetKey: byTarget as TargetKey<ReviewableJob>,
    card: "broker",
    pane: "system.overview",
    recoveryStep: brokerRecoveryStep,
  },
  {
    id: "monitor",
    dismissalQueue: "preview-monitor",
    noun: "preview monitor request",
    jobs: (state) => state.monitorJobs,
    targetKey: byTarget as TargetKey<ReviewableJob>,
    card: "monitor",
    pane: "system.overview",
    recoveryStep: (state) =>
      state.monitorJobs.some((job) => job.stage === "recovery_required") ? "host-agent" : undefined,
  },
  {
    id: "services",
    dismissalQueue: "maintenance-service",
    noun: "service maintenance request",
    jobs: (state) => state.serviceQueue?.jobs ?? [],
    targetKey: byTarget as TargetKey<ReviewableJob>,
    card: "services",
    pane: "system.overview",
  },
  {
    id: "session-host",
    dismissalQueue: "session-host",
    noun: "session host request",
    // A failure the live status shows was resolved without a new request no longer counts.
    jobs: (state) =>
      (state.sessionHost?.jobs ?? []).filter(
        (job) => !sessionHostFailureResolved(job, state.sessionHost?.status),
      ),
    targetKey: byTargetAndOperation as TargetKey<ReviewableJob>,
    card: "session-host",
    pane: "system.overview",
  },
  {
    id: "instructions",
    noun: "agent instruction change",
    jobs: currentInstructionRequests,
    targetKey: noTarget,
    card: "instructions",
    pane: "system.overview",
  },
];

/** Restarts open on the environment they target; every other card lives in Host's Details. */
function queueCardHost(queue: QueueDefinition, jobs: readonly ReviewableJob[]): HealthCardHost {
  if (queue.id !== "restarts") return "host";
  // An approval to give wins over a failure to read.
  const job = jobs.find((entry) => entry.status !== "failed") ?? jobs[0];
  const target = (job as { target?: string } | undefined)?.target;
  return target === "container-daemon" ? "container-daemon" : "host";
}

/** Pending upgrades, and failed ones the owner has not dismissed and no later upgrade replaced. */
export function upgradesNeedingReview(
  upgrades: readonly InstallationUpgrade[],
): InstallationUpgrade[] {
  return recordsNeedingReview(upgrades, upgradeTarget);
}

/**
 * The Health row for upgrades that need the owner. One failed update names its release and what
 * clears it, as its card does; several are counted by status.
 */
function upgradeItem(
  upgrades: readonly InstallationUpgrade[],
  upgradeStatus: UpgradeStatus | null | undefined,
): SystemHealthItem | null {
  const open = upgradesNeedingReview(upgrades);
  if (!open.length) return null;
  const failure = open.length === 1 && open[0].status === "failed" ? open[0] : null;
  return {
    id: "upgrades",
    label: failure ? failedUpgradeTitle(failure) : plural(open.length, "Vorteo update"),
    status: failure ? failedUpgradeResolution(failure, upgradeStatus) : jobStatus(countJobs(open)),
    count: open.length,
    pane: "system.overview",
    card: "upgrades",
    cardHost: "updates",
    needsUnlock: true,
    failed: open.some((candidate) => candidate.status === "failed"),
  };
}

type PublicSummary = NonNullable<InstallationSystemState["restartSummary"]>;

const PUBLIC_SERVICES: ReadonlyArray<{
  key: keyof PublicSummary;
  label: string;
  card: HealthCard;
}> = [
  { key: "serviceMaintenance", label: "Service maintenance", card: "services" },
  { key: "nativeHelper", label: "Native helper", card: "helper" },
  { key: "previewBroker", label: "Preview broker", card: "broker" },
  { key: "previewBrokerDeployment", label: "Preview broker deployment", card: "broker" },
  { key: "previewMonitor", label: "Preview monitor", card: "monitor" },
  { key: "sessionHost", label: "Session host", card: "session-host" },
];

/** While locked only the public summary counts are known, so the rows say so. */
function lockedItems(summary: PublicSummary | null | undefined): SystemHealthItem[] {
  if (!summary) return [];
  const items: SystemHealthItem[] = [];
  if (summary.requested > 0)
    items.push({
      id: "restarts",
      label: plural(summary.requested, "restart request"),
      status: "Waiting for approval. Unlock to review.",
      count: summary.requested,
      pane: "system.overview",
      card: "restarts",
      cardHost: "host",
      needsUnlock: true,
      cardInSheet: true,
    });
  for (const { key, label, card } of PUBLIC_SERVICES) {
    const service = summary[key] as Record<string, unknown> | null | undefined;
    if (!service || typeof service !== "object") continue;
    const number = (field: string) =>
      typeof service[field] === "number" ? (service[field] as number) : 0;
    const requested = number("requested");
    const recovery = number("recovery");
    const attention = number("attention");
    const count = requested + recovery + attention;
    if (!count) continue;
    const parts = [
      requested ? `${requested} requested` : null,
      recovery ? recoveryStatus(recovery) : null,
      attention ? `${attention} need attention` : null,
    ].filter(Boolean);
    items.push({
      id: `service-${String(key)}`,
      label,
      status: `${parts.join(", ")}. Unlock to review.`,
      count,
      pane: "system.overview",
      card,
      cardHost: "host",
      needsUnlock: true,
    });
  }
  return items;
}

/**
 * Everything the installation reports as needing the owner, item by item: the same rules as
 * the former `systemAttentionCount`. The Health list and the "System needs attention" button both
 * show one row per item, so the button's number is the number of rows.
 */
/**
 * Whether a System health item is a real fault rather than a decision waiting for the owner. A
 * waiting update, a restart or an instruction to approve, and a job list with nothing failed or
 * in recovery are decisions; everything else, including any item kind not named here, is a fault,
 * so nothing we cannot name is ever shown as calm.
 */
export function isSystemHealthFault(item: SystemHealthItem): boolean {
  if (item.jobCounts) return item.jobCounts.failed > 0 || item.jobCounts.recovery > 0;
  if (item.id === "upgrades" || item.card === "coordinator") return item.failed === true;
  return item.id !== "instructions" && item.id !== "restarts";
}

/**
 * The System button's state: hidden at zero, calm "System" while every item is a waiting
 * decision, "System needs attention" when anything is a fault. Rows the Health list published
 * but this list does not name (`extras`) count as faults.
 */
export function systemAttentionSummary(
  items: readonly SystemHealthItem[],
  extras: number,
): { count: number; fault: boolean; title: string; label: string } {
  const count = items.length + extras;
  const fault = extras > 0 || items.some(isSystemHealthFault);
  const title = fault ? "System needs attention" : "System";
  return { count, fault, title, label: `${title} (${count})` };
}

export function systemHealthItems(
  state: InstallationSystemState | null,
  upgrades: readonly InstallationUpgrade[] = [],
  /** The upgrade status the upgrades came from, so a lone failure can say what clears it. */
  upgradeStatus?: UpgradeStatus | null,
): SystemHealthItem[] {
  if (!state) return [];
  if (!state.unlocked) return lockedItems(state.restartSummary);
  const items: SystemHealthItem[] = [];
  for (const queue of QUEUES) {
    const records = withDismissals(
      queue.jobs(state) as (ReviewableJob & { id: string })[],
      state.healthDismissals,
      queue.dismissalQueue,
    );
    const jobs = recordsNeedingReview(records, queue.targetKey);
    if (!jobs.length) continue;
    const recoveryStep = queue.recoveryStep?.(state);
    const jobCounts = countJobs(jobs);
    items.push({
      id: queue.id,
      label: plural(jobs.length, queue.noun),
      status: jobStatus(jobCounts, recoveryStep),
      jobCounts,
      ...(recoveryStep ? { recoveryStep } : {}),
      count: jobs.length,
      pane: queue.pane,
      card: queue.card,
      cardHost: queueCardHost(queue, jobs),
      needsUnlock: true,
      // Restart approvals live in the environment's Restart sheet; a failed one is in History.
      cardInSheet: queue.id === "restarts" && jobs.some((job) => job.status !== "failed"),
    });
  }
  const upgrade = upgradeItem(upgrades, upgradeStatus);
  if (upgrade) items.push(upgrade);
  for (const service of state.enrollmentStatus?.services ?? []) {
    if (service.readiness !== "blocked") continue;
    items.push({
      id: `blocked-${service.target}`,
      label: `${service.target} is blocked`,
      status: service.reason || "Blocked",
      count: 1,
      pane: "system.overview",
      card: "dashboard",
      cardHost: "host",
      needsUnlock: true,
    });
  }
  if (state.enrollmentStatus?.activation === "recovery-required")
    items.push({
      id: "activation",
      label: "Installation activation",
      status: "Needs recovery",
      count: 1,
      pane: "system.overview",
      card: "dashboard",
      cardHost: "host",
      needsUnlock: true,
    });
  const live = liveDevHealthItem(state.liveDev);
  if (live) items.push(live);
  return items;
}

/** A Lab that cannot run live mode at all is as much a fault as a failed dev server. */
function liveDevHealthItem(liveDev: InstallationSystemState["liveDev"]): SystemHealthItem | null {
  if (liveDev?.mode !== "live") return null;
  if (liveDev.available && liveDev.server.state !== "failed") return null;
  return {
    id: "live-dev",
    label: liveDev.available ? "Live development server" : "Live development",
    status: liveDev.available ? "Failed" : "Unavailable",
    count: 1,
    settingId: "maintenance.installation.deliveryMode",
    pane: "system.overview",
  };
}
