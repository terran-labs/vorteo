import type { Agent } from "@/stores/session-store";

/** Archived threads and finished helpers are in History, not in the live list. */
export function isInLiveList(agent: Pick<Agent, "archivedAt" | "finishedHelperSince">): boolean {
  return !agent.archivedAt && !agent.finishedHelperSince;
}
