import { sameRepository, type IssueItem, type WorkItem } from "./work-item.js";

/**
 * Keeps Lean Factory and the runs of one Host off the same issue. Lean takes any issue claim of its
 * own Host for its own, so it would push on, renew and give back a claim that a run holds. Between
 * two Hosts the claim itself is enough, and Lean never touches the claim on a job.
 *
 * Whoever supplies `claimsFor` must ask both questions and act on the answer in one turn, so that
 * neither a start of a run nor turning Lean on can come between.
 */

/**
 * Why a run on this Host may not have a claim on this item, or null when it may. Ask when a claim is
 * taken and when a run is resumed, never when one is given back: a run must always be able to let go.
 *
 * `leanIsOn` is about the item's repository on this Host. Lean counts as on while it is paused or
 * only rehearses, and after it was turned off until the last claim it gives back is given back.
 */
export function whyRunMayNotClaim(item: WorkItem, leanIsOn: boolean): string | null {
  if (item.kind !== "issue" || !leanIsOn) return null;
  return `Lean Factory is on for ${item.repository} on this Host, so a run here cannot work on its issues.`;
}

/**
 * Why Lean may not be turned on for this repository on this Host now, or null when it may.
 *
 * `heldByRuns` is every item whose claim may still be a run's: from before the claim is asked for
 * until it is known to be given back or has run out, even if the run itself has ended.
 */
export function whyLeanMayNotTurnOn(
  repository: string,
  heldByRuns: readonly WorkItem[],
): string | null {
  const issues = heldByRuns.filter(
    (item): item is IssueItem =>
      item.kind === "issue" && sameRepository(item.repository, repository),
  );
  if (!issues.length) return null;
  const numbers = issues.map(({ number }) => `#${number}`).join(", ");
  return `Runs on this Host are at work on issues of ${repository}: ${numbers}. Stop them or let them end first.`;
}
