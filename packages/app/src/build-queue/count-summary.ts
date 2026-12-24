import type { CardHeaderSummary, CardTriagePill } from "@/agent-stream/card-triage-strip";
import type { BuildQueueView } from "./model";

/** A computer not heard from for this long keeps its rows on the page but leaves the counts. */
const COUNTED_FOR_MS = 60_000;

/**
 * Jobs that can still be called running or waiting. The sidebar row has no room for the time the
 * card shows beside old data, so a computer that went away would otherwise count for good.
 */
export function currentJobCounts(
  view: BuildQueueView | null,
): Pick<BuildQueueView, "runningCount" | "waitingCount"> {
  const counts = { runningCount: 0, waitingCount: 0 };
  for (const { stale, asOf, now, running, waiting } of view?.environments ?? []) {
    if (stale && (asOf === null || now - asOf > COUNTED_FOR_MS)) continue;
    counts.runningCount += running.length;
    counts.waitingCount += waiting.length;
  }
  return counts;
}

/** Running and waiting jobs as the status pills of the thread card and the sidebar row. */
export function buildQueueCountSummary(
  { runningCount, waitingCount }: Pick<BuildQueueView, "runningCount" | "waitingCount">,
  accessibilityLabel: string,
  testIDPrefix: string,
): CardHeaderSummary {
  const pills: CardTriagePill[] = [];
  if (runningCount > 0) {
    pills.push({
      tone: "running",
      mark: "running",
      label: String(runningCount),
      accessibilityLabel: `${runningCount} running`,
      testID: `${testIDPrefix}-running-count`,
    });
  }
  if (waitingCount > 0) {
    pills.push({
      tone: "waiting",
      mark: "waiting",
      label: String(waitingCount),
      accessibilityLabel: `${waitingCount} waiting`,
      testID: `${testIDPrefix}-waiting-count`,
    });
  }
  return { pills, accessibilityLabel };
}
