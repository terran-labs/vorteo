import type { PullFacts } from "./types.js";

/** How Factory reads the checks of a pull request, for its passes and for its graph actions. */

/** The checks on GitHub and the owner's own commands, verified for one commit. */
export interface VerifiedHostedChecks {
  hosted: "passing" | "absent";
  configCommit: string;
}

export function checksWithRecipe(
  checks: PullFacts["checks"],
  verified: VerifiedHostedChecks | null,
): PullFacts["checks"] {
  if (checks === "failing") return "failing";
  if (!verified) return "pending";
  if (checks === "pending" && verified.hosted !== "absent") return "pending";
  return "passing";
}

/** A Reviewer may read the commit, with its checks passed or, where that is allowed, still at work. */
export function isReviewable(pull: Pick<PullFacts, "checks" | "reviewEligible">): boolean {
  return pull.checks === "passing" || pull.reviewEligible === true;
}
