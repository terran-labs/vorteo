import type { GraphRunSummary } from "@getpaseo/protocol/graph-runs";
import type { FactoryIssue } from "@/screens/factory/overview-model";

/**
 * Where a task is: outside the flow's steps, or at one step, named as the flow names it. `place`
 * is the step's place in the flow, for a flow with two steps of one name.
 */
export type TaskPlace =
  | "needs-input"
  | "waiting"
  | "finished"
  | "unknown"
  | { step: string; place?: string };

/** Why a task stands where it does. */
export type TaskReason =
  /** A sentence its runner wrote. */
  | { kind: "said"; text: string }
  /** A review only the owner can give. */
  | { kind: "review" }
  /** A run asks the owner something, at a step when that is known. */
  | { kind: "asks"; step: string | null; questionId: string | null }
  | { kind: "room"; step: string }
  /** A run is at more steps than the one it is shown at. */
  | { kind: "also"; steps: readonly string[] }
  | { kind: "damaged" }
  | { kind: "unread" };

/** One task a flow processes, whatever runs it. Every source answers with these. */
export interface FlowTask {
  key: string;
  /** Short label before the title, such as "#418". */
  label: string | null;
  /** Null for a run that does not say what it is. */
  title: string | null;
  at: TaskPlace;
  reason: TaskReason | null;
  /** The machine working on it, when known. */
  machine: string | null;
  /** The threads working on it. A null `serverId` is a host this app cannot reach. */
  threads: FactoryIssue["agents"];
  pull: Pick<NonNullable<FactoryIssue["pr"]>, "number" | "url" | "checks"> | null;
  /** What opens when the card is tapped; null when there is nothing to open. */
  url: string | null;
  /** The graph run this task is, whose page opens instead. */
  run: GraphRunSummary | null;
}

/** The answer of a task source: the tasks of one flow and how fresh they are. */
export interface FlowTaskList {
  status: "loading" | "ready" | "failed";
  tasks: readonly FlowTask[];
  /** False while the queue has not been read: what waits in it is then unknown, not nothing. */
  waitingKnown: boolean;
  /** Older finished tasks are left out. */
  moreFinished: boolean;
  /** Why the read failed. Tasks from an earlier read can still show beside it. */
  message: string | null;
  updatedAt: string | null;
  retry: () => void;
}
