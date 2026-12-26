import { matchesGlob } from "node:path";
import type { IssueJudgmentLedger } from "../issue-judgment.js";
import type { IssueLedger } from "../issue-state.js";
import type { MergeIntent } from "../merge-gate.js";
import type { SecurityReviewEvidence } from "../review-evidence.js";
import type {
  Acceptance,
  AdmissionFacts,
  GitHubFacts,
  Installation,
  IssueStage,
  IssueStageKind,
  LeanLedger,
  Lease,
  PullFacts,
} from "../types.js";
import { existingTestsTouched } from "./test-files.js";

/**
 * What Factory had in front of it at one moment, copied so that nothing later can change it or
 * reach back through it. Taking one asks nobody anything.
 */

export interface SeenPull {
  head: string;
  checks: PullFacts["checks"];
  /** A Reviewer may read this commit, with its checks passed or still at work. */
  reviewable: boolean;
  sensitiveFiles: string[];
  /** Existing test files the pull request touches. Null when its files were not read. */
  changedTests: string[] | null;
}

/** One pass of Factory over one issue. */
export interface PassSighting {
  kind: "pass";
  at: string;
  issue: number;
  /** Names Factory's present hold on the issue. Null when Factory gives it no name. */
  claim: string | null;
  /** Factory's own word for where the issue stands. Compared with, and never evidence. */
  stage: IssueStageKind | null;
  /**
   * This Host has claimed the issue and not given it back. What another Host does on an issue is
   * not on record here, so such an issue is never followed.
   */
  held: boolean;
  /** The issue was given back without a merge. */
  givenBack: boolean;
  /** Factory looks away from the issue while it waits for an answer or a hold to end. */
  onHold: boolean;
  plan: { id: string; files: string[]; needsJudgment: boolean } | null;
  approvedPlan: string | null;
  buildsPlan: string | null;
  builder: string | null;
  pull: SeenPull | null;
  verdict: { head: string; approved: boolean; reviewer: string } | null;
  security: { head: string; approved: boolean; reviewer: string } | null;
  /** Commits that reached the security review or the acceptance, which come after every check. */
  fullyChecked: string[];
  acceptances: Pick<Acceptance, "sha" | "outcome" | "session">[];
}

/** Factory has written down that the issue is merged. */
export interface MergeSighting {
  kind: "merge";
  at: string;
  issue: number;
  head: string;
  /** The commit is a clean rebase of the approved one, whose approvals count for it. */
  carriedOver: boolean;
}

export type Sighting = PassSighting | MergeSighting;

/** The parts of the record that count as evidence, with the names Factory gives them. */
export interface SeenLedger extends IssueLedger, IssueJudgmentLedger {
  runtimeMerges?: Record<string, { settled: boolean }>;
  runtimeSecurityReviews?: Record<
    string,
    {
      binding: { headSha: string };
      evidence: Pick<SecurityReviewEvidence, "approved" | "reviewer"> | null;
    }
  >;
}

interface PassInput {
  issue: number;
  here: Installation;
  facts: GitHubFacts;
  ledger: SeenLedger;
  stages: ReadonlyMap<number, IssueStage>;
  sensitivePaths: readonly string[];
  at: string;
}

type Plan = NonNullable<AdmissionFacts["plan"]>;

function planId(plan: Plan): string {
  return plan.revision ?? plan.postedAt;
}

function currentBuilder(ledger: LeanLedger, issue: number): string | null {
  const builders = Object.values(ledger.runners).filter(
    (runner) => runner.issue === issue && runner.role === "lead",
  );
  const atWork = builders.find((runner) => runner.closedAt === null);
  return (atWork ?? builders.at(-1))?.agentId ?? null;
}

function sensitiveFiles(files: readonly string[], patterns: readonly string[]): string[] {
  return files.filter((file) => patterns.some((pattern) => matchesGlob(file, pattern)));
}

function plansSeen(
  { issue, ledger, sensitivePaths }: PassInput,
  admission: AdmissionFacts | undefined,
): Pick<PassSighting, "plan" | "approvedPlan" | "buildsPlan"> {
  const plan = admission?.plan;
  const approved = ledger.runtimePlanApproval?.[issue];
  // The record keeps a Go given to an earlier plan. Only a Go for this plan reaches the facts.
  const go = admission?.go ? ledger.runtimeGo?.[issue] : undefined;
  const ids = {
    approvedPlan: approved ? planId(approved) : null,
    buildsPlan: go ? planId(go.plan) : null,
  };
  if (!admission || !plan) return { plan: null, ...ids };
  const needsJudgment =
    admission.labels.includes("factory:needs-plan-review") ||
    sensitiveFiles(plan.files, sensitivePaths).length > 0;
  return { plan: { id: planId(plan), files: [...plan.files], needsJudgment }, ...ids };
}

function pullSeen({ facts, sensitivePaths }: PassInput, lease: Lease | undefined): SeenPull | null {
  const pull = facts.pulls.find((entry) => entry.sameRepo && entry.branch === lease?.branch);
  if (!pull) return null;
  return {
    head: pull.head,
    checks: pull.checks,
    reviewable: pull.reviewEligible === true,
    sensitiveFiles: sensitiveFiles(pull.files, sensitivePaths),
    changedTests: pull.changes ? existingTestsTouched(pull.changes) : null,
  };
}

function decisionsSeen({
  issue,
  ledger,
}: PassInput): Pick<PassSighting, "verdict" | "security" | "fullyChecked" | "acceptances"> {
  const verdict = ledger.localVerdicts?.[issue];
  const security = ledger.runtimeSecurityReviews?.[issue];
  const inSecurity = security?.binding.headSha;
  const evidence = security?.evidence;
  const acceptances = ledger.acceptances[issue] ?? [];
  const reviewedGreen = ledger.pendingEvents.flatMap(({ routed: { event } }) =>
    event.kind === "reviewed-green" && event.issue === issue ? [event.sha] : [],
  );
  return {
    verdict:
      verdict?.source === "local-runner"
        ? { head: verdict.sha, approved: verdict.approved, reviewer: verdict.reviewer.agentId }
        : null,
    security:
      inSecurity && evidence
        ? { head: inSecurity, approved: evidence.approved, reviewer: evidence.reviewer.agentId }
        : null,
    fullyChecked: [
      ...reviewedGreen,
      ...(inSecurity ? [inSecurity] : []),
      ...acceptances.map(({ sha }) => sha),
    ],
    acceptances: acceptances.map(({ sha, outcome, session }) => ({ sha, outcome, session })),
  };
}

export function takePassSighting(input: PassInput): PassSighting {
  const { issue, here, facts, ledger, stages, at } = input;
  const admission = facts.issues.find((entry) => entry.number === issue);
  const lease = facts.leases.find((entry) => entry.issue === issue && !entry.released);
  const isMerged = ledger.runtimeMerges?.[issue]?.settled === true;
  return {
    kind: "pass",
    at,
    issue,
    claim: ledger.runtimeClaims?.[issue]?.attemptId ?? null,
    stage: stages.get(issue)?.kind ?? null,
    held: lease?.installation === here,
    givenBack: ledger.leases[issue]?.released === true && !isMerged,
    onHold: admission === undefined,
    builder: currentBuilder(ledger, issue),
    pull: pullSeen(input, lease),
    ...plansSeen(input, admission),
    ...decisionsSeen(input),
  };
}

export function takeMergeSighting(input: {
  issue: number;
  head: string;
  intents: Readonly<Record<string, MergeIntent>>;
  at: string;
}): MergeSighting {
  const { issue, head, intents, at } = input;
  const intent = Object.values(intents).find(
    (entry) => entry.issue === issue && entry.headSha === head,
  );
  const carriedOver = intent?.approval.rebaseProof !== undefined;
  return { kind: "merge", at, issue, head, carriedOver };
}
