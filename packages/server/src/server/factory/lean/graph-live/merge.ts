import type { RecoverableMergeGate } from "../merge-gate.js";
import type { PullFacts, PullRef } from "../types.js";
import { outOfDate, readIssueNow, whyNotNow, type AtCommit } from "./issue-now.js";
import { failed, waiting, type ActionAnswer, type FactoryActionPorts } from "./ports.js";

/**
 * Merges the commit the step is about through Factory's own merge gate, and in no other way. The
 * gate decides alone: this action hands it only what the gate itself gave out for that commit, and
 * says "merged" only for a merge the gate has confirmed.
 */

/**
 * Makes the change that is handed over, or throws when the step has stopped or run out of time.
 * Once begun, a change is let through to its end, and whoever stops the step waits for it.
 */
export type HandOver = <T>(change: () => Promise<T>) => Promise<T>;

interface MergeOf extends AtCommit {
  handOver: HandOver;
}

type MergeResult = Awaited<ReturnType<RecoverableMergeGate["merge"]>>;

/** GitHub is still at work on it: the checks run, or it has not said whether it can be merged. */
function isUnfinished({ checks, mergeable }: PullFacts): boolean {
  return checks === "pending" || mergeable === null;
}

/** One change: a merge the gate confirms and does not reach Factory's record would be half done. */
async function writtenDown(
  ports: FactoryActionPorts,
  { issue, head }: AtCommit,
  merging: Promise<MergeResult>,
): Promise<MergeResult> {
  const result = await merging;
  if ("mergeSha" in result) await ports.recordMerge(issue, head, result.mergeSha);
  return result;
}

function merged(head: string, mergeSha: string): ActionAnswer {
  const summary = `${head} was merged as ${mergeSha}.`;
  return { kind: "done", outcome: "merged", summary, values: {}, commit: mergeSha };
}

/** GitHub has merged it, as when the daemon stopped before the merge was written down. */
async function takeUpMerged(
  ports: FactoryActionPorts,
  { handOver, ...at }: MergeOf,
  pr: PullRef,
): Promise<ActionAnswer> {
  const { issue, head } = at;
  if (pr.headSha !== head) {
    return failed(`GitHub merged ${pr.headSha}. This step is about ${head}.`);
  }
  const { mergeGate } = ports;
  const result = await handOver(() => writtenDown(ports, at, mergeGate.recoverMerged(issue, pr)));
  if ("mergeSha" in result) return merged(head, result.mergeSha);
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
  about: MergeOf,
): Promise<ActionAnswer> {
  const { handOver, ...at } = about;
  const { issue, head } = at;
  const now = await readIssueNow(ports, issue);
  if (now.kind === "waiting") return now;
  if (now.merged) return takeUpMerged(ports, about, now.merged.pr);
  const notNow = whyNotNow(ports, issue, now);
  if (notNow) return notNow;

  const { mergeGate } = ports;
  const decision = await mergeGate.evaluate(issue);
  if (!decision.ready) return afterRefusal(ports, at, decision.waitingOn);
  const { pr, verdict, acceptance } = decision;
  if (pr.headSha !== head) {
    return afterRefusal(ports, at, `The merge gate approved ${pr.headSha} and not ${head}.`);
  }
  const result = await handOver(() =>
    writtenDown(ports, at, mergeGate.merge(issue, pr, verdict, acceptance)),
  );
  if ("mergeSha" in result) return merged(head, result.mergeSha);
  return afterRefusal(ports, at, result.refused);
}
