import type { PullFacts, PullRef } from "../types.js";
import { outOfDate, readIssueNow, whyNotNow, type AtCommit } from "./issue-now.js";
import { failed, waiting, type ActionAnswer, type FactoryActionPorts } from "./ports.js";

/**
 * Merges the commit the step is about through Factory's own merge gate, and in no other way. The
 * gate decides alone: this action hands it only what the gate itself gave out for that commit, and
 * says "merged" only for a merge the gate has confirmed.
 */

interface MergeOf extends AtCommit {
  /** Aborted once the step is to stop. A merge not yet handed to the gate is then not made. */
  signal: AbortSignal;
}

/** GitHub is still at work on it: the checks run, or it has not said whether it can be merged. */
function isUnfinished({ checks, mergeable }: PullFacts): boolean {
  return checks === "pending" || mergeable === null;
}

async function writeDown(
  ports: FactoryActionPorts,
  { issue, head }: AtCommit,
  mergeSha: string,
): Promise<ActionAnswer> {
  await ports.recordMerge(issue, head, mergeSha);
  const summary = `${head} was merged as ${mergeSha}.`;
  return { kind: "done", outcome: "merged", summary, values: {}, commit: mergeSha };
}

/** GitHub has merged it, as when the daemon stopped before the merge was written down. */
async function takeUpMerged(
  ports: FactoryActionPorts,
  at: AtCommit,
  merged: PullRef,
): Promise<ActionAnswer> {
  if (merged.headSha !== at.head) {
    return failed(`GitHub merged ${merged.headSha}. This step is about ${at.head}.`);
  }
  const result = await ports.mergeGate.recoverMerged(at.issue, merged);
  if ("mergeSha" in result) return writeDown(ports, at, result.mergeSha);
  return result.code ? failed(result.refused) : waiting(result.refused);
}

/** The gate said no. Whether that is the end of it depends on what GitHub has now. */
async function afterRefusal(
  ports: FactoryActionPorts,
  { issue, head }: AtCommit,
  refused: string,
): Promise<ActionAnswer> {
  const now = await readIssueNow(ports, issue);
  if (now.kind === "waiting") return now;
  // The next look takes the merge up, and asks the gate to confirm it.
  if (now.merged) return waiting(refused);
  const { pull } = now;
  if (!pull) return failed(refused);
  if (pull.head !== head) return outOfDate(pull, head);
  return isUnfinished(pull) ? waiting(refused) : failed(refused);
}

export async function mergeThroughGate(
  ports: FactoryActionPorts,
  { signal, ...at }: MergeOf,
): Promise<ActionAnswer> {
  const { issue, head } = at;
  const now = await readIssueNow(ports, issue);
  if (now.kind === "waiting") return now;
  if (now.merged) return takeUpMerged(ports, at, now.merged.pr);
  const notNow = whyNotNow(ports, issue, now);
  if (notNow) return notNow;

  const decision = await ports.mergeGate.evaluate(issue);
  if (!decision.ready) return afterRefusal(ports, at, decision.waitingOn);
  const { pr, verdict, acceptance } = decision;
  if (pr.headSha !== head) {
    return afterRefusal(ports, at, `The merge gate approved ${pr.headSha} and not ${head}.`);
  }
  if (signal.aborted) return waiting("The step was stopped before the merge.");
  const result = await ports.mergeGate.merge(issue, pr, verdict, acceptance);
  if ("mergeSha" in result) return writeDown(ports, at, result.mergeSha);
  return afterRefusal(ports, at, result.refused);
}
