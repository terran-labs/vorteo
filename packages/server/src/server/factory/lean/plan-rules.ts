import { matchesGlob } from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { IssueJudgmentLedger } from "./issue-judgment.js";
import type { Installation, Lease } from "./types.js";

/** Rules about a plan and the files it names, for Factory's passes and for its graph actions. */

export const PLAN_REVIEW_LABEL = "factory:needs-plan-review";

/** The files that the owner's `sensitivePaths` cover. */
export function sensitiveFiles(files: readonly string[], patterns: readonly string[]): string[] {
  return files.filter((file) => patterns.some((pattern) => matchesGlob(file, pattern)));
}

export function sameFiles(left: readonly string[], right: readonly string[]): boolean {
  return isDeepStrictEqual([...left].sort(), [...right].sort());
}

/** Whether somebody has to judge the plan before it may be built. */
export function planNeedsJudgment(plan: {
  labels: readonly string[];
  files: readonly string[];
  sensitivePaths: readonly string[];
}): boolean {
  return (
    plan.labels.includes(PLAN_REVIEW_LABEL) ||
    sensitiveFiles(plan.files, plan.sensitivePaths).length > 0
  );
}

/** The claim of another issue that is being built here and changes one of these files. */
export function overlappingBuild(
  ledger: IssueJudgmentLedger,
  { issue, here, files }: { issue: number; here: Installation; files: readonly string[] },
): Lease | undefined {
  return Object.values(ledger.leases).find((lease) => {
    if (lease.issue === issue || lease.released || lease.installation !== here) return false;
    const other = ledger.runtimeGo?.[lease.issue]?.plan;
    return other?.files.some((file) => files.includes(file));
  });
}
