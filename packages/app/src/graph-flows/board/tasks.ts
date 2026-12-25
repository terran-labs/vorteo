import type { FactoryIssue } from "@/screens/factory/overview-model";

/** Where a task is: outside the flow's steps, or at one step, named as the flow names it. */
export type TaskPlace = "needs-input" | "waiting" | "finished" | { step: string };

/** Why a task waits: a sentence its runner wrote, or a review only the owner can give. */
export type TaskReason = { kind: "said"; text: string } | { kind: "review" };

/** One task a flow processes, whatever runs it. Every source answers with these. */
export interface FlowTask {
  key: string;
  /** Short label before the title, such as "#418". */
  label: string | null;
  title: string;
  at: TaskPlace;
  reason: TaskReason | null;
  /** The machine working on it, when known. */
  machine: string | null;
  /** The threads working on it. A null `serverId` is a host this app cannot reach. */
  threads: FactoryIssue["agents"];
  pull: Pick<NonNullable<FactoryIssue["pr"]>, "number" | "url" | "checks"> | null;
  /** What opens when the card is tapped; null when there is nothing to open. */
  url: string | null;
}

/** The answer of a task source: the tasks of one flow and how fresh they are. */
export interface FlowTaskList {
  status: "loading" | "ready" | "failed";
  tasks: readonly FlowTask[];
  /** False while the queue has not been read: what waits in it is then unknown, not nothing. */
  waitingKnown: boolean;
  /** Why the read failed. Tasks from an earlier read can still show beside it. */
  message: string | null;
  updatedAt: string | null;
  retry: () => void;
}
