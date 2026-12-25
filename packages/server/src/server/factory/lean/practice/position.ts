import type { IssueStageKind } from "../types.js";
import type { OneIssueStep } from "./one-issue.js";
import type { PassSighting } from "./sighting.js";

/**
 * The steps the graph may be at while Factory has the issue at a stage. This is the second of two
 * comparisons: the deeds show that both took the same steps in the same order, and this shows that
 * both now wait for the same thing.
 */
const STEPS_AT: Partial<Record<IssueStageKind, readonly OneIssueStep[]>> = {
  // Factory also calls an issue claimed while it opens a Builder again that was lost at work.
  claimed: ["Plan", "Judge the plan", "Clear to build", "Build"],
  planning: ["Plan"],
  "plan-ready": ["Judge the plan", "Clear to build"],
  deferred: ["Judge the plan", "Clear to build"],
  building: ["Build"],
  checks: ["Checks"],
  review: ["Review"],
  repair: ["Build"],
  "sent-back": ["Build"],
  accepting: ["Checks after review", "Security review", "Accept"],
  approved: ["Merge"],
};

/**
 * Once a commit is approved, Factory calls it "checks" whenever a check of it is at work again, as
 * in GitHub's merge queue. Only a check that fails sends the graph back.
 */
const STEPS_AFTER_APPROVAL: readonly OneIssueStep[] = [
  "Checks after review",
  "Security review",
  "Accept",
  "Merge",
];

/** Null when Factory's stage says nothing about the next step, as when the issue is blocked. */
export function stepsAllowed(seen: PassSighting): readonly OneIssueStep[] | null {
  const { stage, security, pull, acceptances, verdict } = seen;
  if (stage === null) return null;
  // Findings of the security review go to the Builder, and Factory's stage does not show it.
  const repairsSecurity = security?.approved === false && security.head === pull?.head;
  if (stage === "accepting" && repairsSecurity) return ["Build"];
  const isApproved = verdict?.approved === true && verdict.head === pull?.head;
  if (stage === "checks" && isApproved) return STEPS_AFTER_APPROVAL;
  const last = acceptances.at(-1);
  const asksOwner = last?.outcome === "escalated" && last.sha === pull?.head;
  if (stage === "blocked" && asksOwner) return ["Your decision"];
  return STEPS_AT[stage] ?? null;
}
