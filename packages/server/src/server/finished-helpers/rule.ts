import type { AgentGoalState } from "@getpaseo/protocol/agent-goals";
import type { WorkerHold } from "@getpaseo/protocol/worker-finish";

/**
 * A finished helper leaves the live list after some quiet hours. This decides which thread is one,
 * from plain data. Hiding a thread somebody still needs costs more than one row too many, so a
 * fact that is not known keeps the thread listed.
 */
export interface HelperThread {
  /** Who started it: a thread here that the record proves, or why nobody can say so. */
  startedBy: "thread" | "thread-elsewhere" | "unproven" | "nobody";
  /** The owner wrote, answered or set a goal in it, as far as that is stored. */
  ownerTookPart: boolean;
  /** Vorteo's shared rule for a finished worker, as Clear finished uses it. */
  hold: WorkerHold | null;
  /** The thread that started it handled its result. See `resultHandled` for what counts. */
  resultHandled: boolean;
  /** How its last turn ended. Undefined when this daemon did not see it end. */
  lastTurn: "completed" | "canceled" | "failed" | undefined;
  /** Undefined when nobody knows. */
  goal: "none" | NonNullable<AgentGoalState["goal"]>["status"] | undefined;
  openTasks: number;
  /** Something that will wake the thread or still waits for it. */
  waitedOn: boolean;
  hasLivePreview: boolean;
  pinned: boolean;
  openInTab: boolean;
  /** A lasting role, a protected workspace, or a name in a saved graph. */
  reserved: boolean;
  /** A listed thread that it started is not finished. */
  hasUnfinishedChild: boolean;
  /** It started a thread on another machine, or may have. Nobody here knows when that is done. */
  mayHaveRemoteChild: boolean;
  /** When the outermost run ended, for each run it works for or started. Null: not ended. */
  runEnds: readonly (number | null)[];
}

export type KeepReason =
  | "not-a-helper"
  | "owner-took-part"
  | "not-finished"
  | "result-open"
  | "turn-not-completed"
  | "open-tasks"
  | "open-goal"
  | "live-run"
  | "waited-on"
  | "live-preview"
  | "pinned"
  | "open-in-tab"
  | "reserved"
  | "unfinished-child"
  | "remote-child";

/**
 * Why the thread stays listed, or null when it is a finished helper. The service adds what no
 * single thread can say: the quiet hours, and that its workspace still shows another thread.
 */
export function reasonToKeep(thread: HelperThread): KeepReason | null {
  if (thread.startedBy !== "thread") return "not-a-helper";
  if (thread.ownerTookPart) return "owner-took-part";
  if (thread.hold !== null) return "not-finished";
  if (!thread.resultHandled) return "result-open";
  if (thread.lastTurn !== "completed") return "turn-not-completed";
  if (thread.openTasks > 0) return "open-tasks";
  if (thread.goal !== "none" && thread.goal !== "complete") return "open-goal";
  if (thread.runEnds.includes(null)) return "live-run";
  if (thread.waitedOn) return "waited-on";
  if (thread.hasLivePreview) return "live-preview";
  if (thread.pinned) return "pinned";
  if (thread.openInTab) return "open-in-tab";
  if (thread.reserved) return "reserved";
  if (thread.hasUnfinishedChild) return "unfinished-child";
  return thread.mayHaveRemoteChild ? "remote-child" : null;
}
