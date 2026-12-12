import type { AgentBackgroundWorkItem } from "@getpaseo/protocol/agent-background-work";
import type { SidebarStateBucket } from "@/utils/sidebar-agent-state";

/** What the app knows how to name. A newer daemon's kind or status falls back to `other`. */
export type BackgroundWorkKind = "command" | "monitor" | "other";
export type BackgroundWorkStatus =
  | "running"
  | "completed"
  | "failed"
  | "stopped"
  | "lost"
  | "other";

const KINDS = new Set(["command", "monitor"]);
const STATUSES = new Set(["running", "completed", "failed", "stopped", "lost"]);

export function backgroundWorkKind(item: AgentBackgroundWorkItem): BackgroundWorkKind {
  return KINDS.has(item.kind) ? (item.kind as BackgroundWorkKind) : "other";
}

export function backgroundWorkStatus(item: AgentBackgroundWorkItem): BackgroundWorkStatus {
  return STATUSES.has(item.status) ? (item.status as BackgroundWorkStatus) : "other";
}

/**
 * The status mark, in the vocabulary every other status icon in the app uses: the turning ring
 * for work in flight, the failed mark for work that did not finish, and the finished dot. Lost
 * work was cut off when the thread's runtime closed; it asks nothing of the owner, so it takes
 * the failed mark, not the needs-input alert. A stopped row carries no mark, because nothing is
 * wrong and nothing is moving.
 */
export function backgroundWorkStatusBucket(
  status: BackgroundWorkStatus,
): SidebarStateBucket | null {
  switch (status) {
    case "running":
      return "running";
    case "failed":
    case "lost":
      return "failed";
    case "completed":
      return "attention";
    default:
      return null;
  }
}

/**
 * Running work first in the order it started, then what has ended, most recently ended first: a
 * long-running task that has just failed belongs at the top of the ended rows, not the bottom.
 */
export function orderBackgroundWork(
  items: readonly AgentBackgroundWorkItem[],
): AgentBackgroundWorkItem[] {
  const running = items.filter((item) => item.status === "running");
  const endedAt = (item: AgentBackgroundWorkItem) => item.endedAt ?? item.startedAt;
  const ended = items
    .filter((item) => item.status !== "running")
    .toSorted((a, b) => endedAt(b).localeCompare(endedAt(a)));
  return [...running, ...ended];
}

export function countRunningBackgroundWork(items: readonly AgentBackgroundWorkItem[]): number {
  return items.filter((item) => item.status === "running").length;
}
