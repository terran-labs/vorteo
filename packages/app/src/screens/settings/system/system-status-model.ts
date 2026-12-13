import type { LiveDevStatus } from "@getpaseo/protocol/live-dev";
import type { RestartJob, RestartSummary } from "@getpaseo/protocol/execution-installation";
import type { InstallationEnrollmentStatus } from "@getpaseo/protocol/installation-enrollment";
import type { InstallationUpgrade } from "@getpaseo/protocol/installation-upgrades";
import type { MaintenanceServiceQueueStatus } from "@getpaseo/protocol/maintenance-service-status";
import type { HostRuntimeSnapshot } from "@/runtime/host-runtime";
import { maintenanceHeadline } from "@/execution-installation/maintenance-dashboard-model";
import { restartOwnerState, restartProgressLine } from "@/execution-installation/owner-waiting";
import { isSupersededFailure, upgradeTarget } from "@/execution-installation/failure-review";

export type SystemStatus = "healthy" | "updating" | "attention";
export interface SystemAction {
  kind: "approve-restart" | "approve-upgrade" | "reconnect" | "update";
  label: string;
  id?: string;
  mode?: "finish-current-turns";
}
type UpgradeSummary = Pick<
  InstallationUpgrade,
  "id" | "status" | "release" | "automatic" | "acknowledgedAt"
> & { createdAt?: string };

/** An automatic upgrade that failed and still needs the owner: not dismissed, not superseded. */
function failedAutomaticUpgrade(
  upgrades: readonly UpgradeSummary[] = [],
): UpgradeSummary | undefined {
  return upgrades.find(
    (entry) =>
      entry.status === "failed" &&
      entry.automatic &&
      !entry.acknowledgedAt &&
      !isSupersededFailure(entry, upgrades, upgradeTarget),
  );
}

export interface SystemEnvironmentInput {
  target: "host" | "container-daemon";
  connection: Pick<HostRuntimeSnapshot, "connectionStatus" | "lastError">;
  enrollment?: InstallationEnrollmentStatus | null;
  liveDev?: LiveDevStatus | null;
  restartJobs?: readonly Pick<
    RestartJob,
    | "id"
    | "target"
    | "status"
    | "reason"
    | "supervisorPlanSha256"
    | "engineRecoveryPlanSha256"
    | "impact"
    | "delegatedTo"
    | "delegationOverdue"
    | "automaticApproval"
    | "automaticDispatchAfter"
    | "holdDeadlineExceeded"
    | "update"
    | "sourceBatch"
  >[];
  upgrades?: readonly UpgradeSummary[];
  serviceQueue?: Pick<MaintenanceServiceQueueStatus, "jobs">;
  /** Public counts are installation-wide and cannot safely be attributed to one target. */
  locked?: boolean;
  restartSummary?: RestartSummary;
  reconnectingAfterAction?: boolean;
  availableVersion?: string | null;
}
// oxlint-disable-next-line complexity -- Enumerates independent public status signals in precedence order.
export function deriveSystemEnvironment(input: SystemEnvironmentInput): {
  status: SystemStatus;
  action: SystemAction | null;
  reason?: string;
} {
  const { connection, enrollment } = input;
  const offline = ["offline", "error", "idle"].includes(connection.connectionStatus);
  const jobs = input.locked
    ? []
    : (input.restartJobs ?? []).filter((job) => job.target === input.target);
  const upgrades = input.locked ? [] : (input.upgrades ?? []);
  // Only a restart that waits on the owner asks for approval; one another agent or the
  // installation's policy will approve shows a plain line instead (#656).
  const waiting = jobs.find(
    (job) => job.status === "pending" && restartOwnerState(job) === "waiting",
  );
  const handled = jobs.find((job) => job.status === "pending" && job !== waiting);
  const recovery =
    waiting?.target === "container-daemon" &&
    Boolean(
      waiting.engineRecoveryPlanSha256 || (waiting.supervisorPlanSha256 && waiting.impact?.error),
    );
  const upgrade = upgrades.find((job) => job.status === "pending");
  const counts = input.locked ? input.restartSummary : undefined;
  const activeJob = jobs.find((job) => job.status === "approved" || job.status === "running");
  // Installation upgrades cover Host and Dev; restart jobs are filtered by target above.
  const activeUpgrade = upgrades.some(
    (job) => job.status === "approved" || job.status === "running",
  );
  const activeWork = Boolean(activeJob) || activeUpgrade || input.reconnectingAfterAction === true;
  const live = input.liveDev?.mode === "live" ? input.liveDev : null;
  const attention =
    ((offline || Boolean(connection.lastError)) && !activeWork) ||
    enrollment?.activation === "recovery-required" ||
    enrollment?.services.some(
      (service) => service.target === input.target && service.readiness === "blocked",
    ) ||
    Boolean(waiting) ||
    jobs.some((job) => job.status === "failed") ||
    Boolean(upgrade) ||
    Boolean(live?.server.state === "failed") ||
    live?.available === false ||
    Boolean(failedAutomaticUpgrade(upgrades)) ||
    Boolean(counts?.requested) ||
    (Boolean(input.availableVersion) && !activeWork);
  const updating =
    live?.server.state === "starting" ||
    input.reconnectingAfterAction ||
    activeWork ||
    input.serviceQueue?.jobs.some((job) => job.status === "running") ||
    Boolean(counts && (counts.queued || counts.running));
  let action: SystemAction | null = null;
  if (activeWork) action = null;
  else if (recovery) action = { kind: "approve-restart", id: waiting!.id, label: "Repair Dev" };
  else if (offline) action = { kind: "reconnect", label: "Reconnect" };
  else if (waiting)
    action = {
      kind: "approve-restart",
      id: waiting.id,
      label: "Approve restart",
      mode: "finish-current-turns",
    };
  else if (upgrade)
    action = {
      kind: "approve-upgrade",
      id: upgrade.id,
      label: "Approve update",
      mode: "finish-current-turns",
    };
  else if (input.availableVersion)
    action = { kind: "update", label: `Update to ${input.availableVersion}` };
  let status: SystemStatus = "healthy";
  if (updating) status = "updating";
  if (attention) status = "attention";
  const reason =
    waiting?.reason ||
    (handled ? handledLine(handled) : undefined) ||
    // A running request keeps its purpose; its progress shows in full below the row (#720).
    activeJob?.reason ||
    (upgrade ? `Update to ${upgrade.release}` : undefined) ||
    live?.server.detail ||
    (status === "attention" ? attentionReason(input) : undefined);
  return { status, action, ...(reason ? { reason } : {}) };
}

/** A pending restart the owner need not approve, in one plain line without its reason. */
function handledLine(
  job: Parameters<typeof restartProgressLine>[0] & { delegatedTo?: string },
): string | undefined {
  if (job.delegatedTo) return `Being handled by ${job.delegatedTo}`;
  return restartProgressLine(job) ?? undefined;
}

/** Hidden when ready; maintenance authority and service health remain separate. */
export function deriveSystemServices(
  enrollment: InstallationEnrollmentStatus,
): SystemStatus | null {
  const headline = maintenanceHeadline(enrollment);
  if (headline.label === "Ready") return null;
  // Muted states (not activated, paused, revoked) are the owner's own choice to leave optional
  // unattended maintenance off. That is not a problem, so it carries no status at all (#639).
  if (headline.variant === "muted") return null;
  return headline.variant === "error" ? "attention" : "updating";
}

function liveDevAttentionReason(liveDev: LiveDevStatus | null | undefined): string | undefined {
  if (liveDev?.mode !== "live") return undefined;
  if (!liveDev.available)
    return "This Lab cannot serve the live interface. Open Details for the reason.";
  if (liveDev.server.state === "failed")
    return "The live development server failed. Open Details to review its status.";
  return undefined;
}

/** Reasons use the same evidence as the badge without exposing protected target details. */
function attentionReason(input: SystemEnvironmentInput): string | undefined {
  if (input.connection.lastError && !input.reconnectingAfterAction)
    return input.connection.lastError;
  if (["offline", "error", "idle"].includes(input.connection.connectionStatus))
    return "This environment is not connected.";
  if (input.locked) return lockedAttentionReason(input);
  if (input.enrollment?.activation === "recovery-required")
    return maintenanceHeadline(input.enrollment).explanation;
  const blocked = input.enrollment?.services.find(
    (service) => service.target === input.target && service.readiness === "blocked",
  );
  if (blocked) return blocked.reason || "This environment's service reports a readiness problem.";
  const failed = input.restartJobs?.find(
    (job) => job.target === input.target && job.status === "failed",
  );
  if (failed)
    return `The latest restart failed. ${failed.reason || "Open Details to review its result."}`;
  const upgrade = failedAutomaticUpgrade(input.upgrades);
  if (upgrade)
    return `The automatic update to ${upgrade.release} failed. Open Details to review its result.`;
  const live = liveDevAttentionReason(input.liveDev);
  if (live) return live;
  if (input.availableVersion) return `Vorteo ${input.availableVersion} is available.`;
  return "A request needs review. Open Details for the recorded reason.";
}

function lockedAttentionReason(input: SystemEnvironmentInput): string | undefined {
  if (input.restartSummary?.requested)
    return "The installation has requests awaiting approval. Unlock System controls to review the affected environments.";
  if (input.availableVersion) return `Vorteo ${input.availableVersion} is available.`;
  return undefined;
}
