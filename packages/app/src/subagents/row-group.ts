import { workerHoldOf, type WorkerHold } from "@getpaseo/protocol/worker-finish";
import type { Agent } from "@/stores/session-store";
import type { SidebarStateBucket, SidebarStatusKeyState } from "@/utils/sidebar-agent-state";
import { deriveSidebarStateBucket } from "@/utils/sidebar-agent-state";
import { providerSubagentLifecycleStatus } from "./provider-store";
import type { BulkArchiveMode } from "./archive-finished";
import type { PaseoSubagentRow, SubagentRow } from "./select";

/** What the reader would do about a row, which is how the card orders, counts and clears it. */
export type SubagentRowGroup = "needsYou" | "working" | "finished";

/**
 * The facts about a managed worker that decide its group, from a row or a store snapshot. The
 * question box and the record arrive summarised (`openQuestionCount`, `recordedWait`); the rule
 * that reads them is the protocol's `workerHoldOf`, which the daemon's guard also uses.
 */
export type ManagedWorkerFacts = Pick<PaseoSubagentRow, "status" | "turn"> & {
  lastError?: string | null;
  pendingPermissionCount?: number;
  openQuestionCount?: number;
  recordedWait?: boolean;
  /** Its checklist's state: a confirmed wait, open tasks with none, or nothing open. */
  taskState?: PaseoSubagentRow["taskState"];
  usageLimitHeld?: boolean;
  /** Concise reason why this worker is held in a waiting state (for row tooltips). */
  waitReason?: string | null;
  /** A worker it started, which an archive of it would take along, is not finished. */
  unfinishedBelow?: boolean;
  /** A descendant that archiving this worker would take along is still running or needs input. */
  hasRunningBelow?: boolean;
  /** Its host does not advertise the shared rule, so the card judges it by main's rule. */
  mainFinishRule?: boolean;
};

/** A turn has ended and none is starting. */
export function hasFinishedTurn(agent: Pick<Agent, "status" | "turn">): boolean {
  return (
    agent.status !== "initializing" && agent.status !== "running" && agent.turn.phase === "idle"
  );
}

/** The worker's own hold by the shared rule, not counting the workers below it. */
export function managedWorkerHold(worker: ManagedWorkerFacts): WorkerHold | null {
  return workerHoldOf({
    status: worker.status,
    turnOpen: worker.turn.phase === "open",
    lastError: worker.lastError,
    pendingPermissionCount: worker.pendingPermissionCount ?? 0,
    openQuestionCount: worker.openQuestionCount ?? 0,
    recordedWait: worker.recordedWait ?? false,
    usageLimitHeld: worker.usageLimitHeld,
  });
}

/**
 * One of its tasks waits, on an open question or a review, and no permission is pending. Every list
 * shows that as Waiting, so its questions do not make it Needs input.
 */
function waitsForTaskAnswer(worker: ManagedWorkerFacts): boolean {
  return worker.taskState === "waiting" && (worker.pendingPermissionCount ?? 0) === 0;
}

export function managedWorkerBucket(worker: ManagedWorkerFacts): SidebarStatusKeyState {
  const answersTask = waitsForTaskAnswer(worker);
  const hold = managedWorkerHold(answersTask ? { ...worker, openQuestionCount: 0 } : worker);
  if (hold === "needs_you") return "needs_input";
  // A worker keeps the error of a failed turn after its idle session is released (`closed`).
  if (hold === "failed") return "failed";
  if (hold === "working" && worker.turn.phase === "open") return "running";
  if (hold === "waiting" && worker.usageLimitHeld) return "quota_held";
  // A blocked task keeps the worker's record from being archived, but proves no wait: unless an
  // owner question blocks it, the worker reads as Unfinished. Its group is unchanged.
  if (
    hold === "waiting" &&
    worker.taskState === "unfinished" &&
    isTaskOnlyWait(worker.waitReason)
  ) {
    return "unfinished";
  }
  if (hold === "waiting" || (hold === null && (worker.unfinishedBelow || answersTask))) {
    return "waiting";
  }
  // Nothing holds it and nothing will wake it, but its checklist still has open tasks.
  if (hold === null && worker.taskState === "unfinished") return "unfinished";
  return deriveSidebarStateBucket({
    status: worker.status === "running" ? "idle" : worker.status,
    requiresAttention: false,
  });
}

/** The wait reason a blocked task alone gives (`describeOwnWaitReason`); a Review item waits. */
function isTaskOnlyWait(reason: string | null | undefined): boolean {
  return reason === "blocked task";
}

export function managedWorkerGroup(worker: ManagedWorkerFacts): SubagentRowGroup {
  const hold = managedWorkerHold(worker);
  if (hold === "needs_you" || hold === "failed") return "needsYou";
  // Working, starting, or waiting on something recorded that will wake it: not finished.
  if (hold) return "working";
  // Archiving a worker archives the workers it started, so it is finished only when they are:
  // a builder waiting on its running reviewer is still at work.
  return worker.unfinishedBelow ? "working" : "finished";
}

// COMPAT(finishedWorkerArchive): added in Unreleased after 26.12.1006. A host without it keeps
// main's grouping (a worker is finished once its turn ended, a released one included) and main's
// plain archive. Clear takes that same finished group, so failed workers stay there too. Remove
// when the minimum supported daemon advertises the feature.
function mainManagedBucket(worker: ManagedWorkerFacts): SidebarStateBucket {
  let status: PaseoSubagentRow["status"] = worker.status === "running" ? "idle" : worker.status;
  if (worker.turn.phase === "open") status = "running";
  return deriveSidebarStateBucket({
    status,
    pendingPermissionCount: worker.pendingPermissionCount,
    requiresAttention: false,
  });
}

function groupOfBucket(bucket: SidebarStatusKeyState, finished: boolean): SubagentRowGroup {
  if (bucket === "needs_input" || bucket === "failed") return "needsYou";
  if (bucket === "running" || bucket === "waiting") return "working";
  return finished ? "finished" : "working";
}

/** A managed worker's group by the rule its host uses. */
export function managedWorkerGroupOnHost(worker: ManagedWorkerFacts): SubagentRowGroup {
  if (!worker.mainFinishRule) return managedWorkerGroup(worker);
  return groupOfBucket(mainManagedBucket(worker), hasFinishedTurn(worker));
}

function mainRowBucket(row: SubagentRow): SidebarStateBucket {
  if (row.kind === "paseo") return mainManagedBucket(row);
  return deriveSidebarStateBucket({
    status: providerSubagentLifecycleStatus(row.status),
    pendingPermissionCount: 0,
    requiresAttention: false,
  });
}

export function subagentRowBucket(row: SubagentRow): SidebarStatusKeyState {
  if (row.mainFinishRule) return mainRowBucket(row);
  if (row.kind === "paseo") return managedWorkerBucket(row);
  return deriveSidebarStateBucket({
    status: providerSubagentLifecycleStatus(row.status),
    requiresAttention: false,
  });
}

export function subagentRowGroup(row: SubagentRow): SubagentRowGroup {
  const bucket = subagentRowBucket(row);
  if (row.kind === "paseo") {
    const group = managedWorkerGroupOnHost(row);
    // A row that reads Unfinished is not counted, folded or cleared as finished.
    return group === "finished" && bucket === "unfinished" ? "working" : group;
  }
  // Main counts a failed provider row as finished too, but its bucket puts it under needs you.
  const finished = row.mainFinishRule
    ? row.status === "completed" || row.status === "failed" || row.status === "canceled"
    : row.status === "completed" || row.status === "canceled";
  return groupOfBucket(bucket, finished);
}

/**
 * Clear finished archives, or for provider rows hides, exactly the rows the card counts as
 * finished, so the badge, the fold, the button and the confirmation show one number.
 */
export function isClearableSubagent(row: SubagentRow): boolean {
  // Clear finished archives this thread's own finished workers, never another thread that only
  // shares the workspace.
  if (row.kind === "paseo" && row.ownWorker === false) return false;
  return subagentRowGroup(row) === "finished";
}

/** A row's place on the card, as the Threads card marks it (`select.ts`). */
interface BulkArchiveRowFacts extends ManagedWorkerFacts {
  /** False for another thread of the workspace that is not this thread's worker. */
  ownWorker?: boolean;
  /** True for the thread the card belongs to. */
  current?: boolean;
}

/**
 * Whether a worker may be archived by an explicit, confirmed bulk sweep ("Archive failed" or
 * "Archive all stopped"). An allow list: every condition must hold, and anything not named here
 * keeps the worker. Bulk archive takes the workers below a worker without checking them, so a
 * worker with anything unfinished below it is kept.
 */
export function isManagedWorkerBulkArchivable(
  worker: BulkArchiveRowFacts,
  mode: BulkArchiveMode,
): boolean {
  if (worker.ownWorker === false || worker.current === true) return false;
  if (worker.turn.phase === "open" || worker.hasRunningBelow || worker.unfinishedBelow) {
    return false;
  }
  const hold = managedWorkerHold(worker);
  if (mode === "failed") return hold === "failed";
  return hold === null || hold === "failed";
}

/** Rows "Archive failed" may archive, or provider rows "Hide failed" may hide. */
export function isBulkArchivableFailedSubagent(row: SubagentRow): boolean {
  if (row.kind === "provider") return row.status === "failed";
  return isManagedWorkerBulkArchivable(row, "failed");
}

/** Rows "Archive all stopped" may archive: finished or failed workers of this thread only. */
export function isBulkArchivableStoppedSubagent(row: SubagentRow): boolean {
  if (row.kind === "provider") {
    return row.status === "completed" || row.status === "failed" || row.status === "canceled";
  }
  return isManagedWorkerBulkArchivable(row, "stopped");
}
