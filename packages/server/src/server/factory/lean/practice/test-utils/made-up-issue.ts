import { deriveStages } from "../../issue-state.js";
import { emptyLedger } from "../../state.js";
import type { Acceptance, GitHubFacts, PullFacts, RunnerRef } from "../../types.js";
import type { SeenLedger } from "../sighting.js";

/** One made-up issue on its way through Factory, changed by one event at a time. */

const here = "host/project";
export const issue = 7;
const branch = `factory/issue-${issue}`;
export const at = "2026-12-24T00:00:00.000Z";
export const SENSITIVE = "secrets/key.ts";
export const TEST = "src/login.test.ts";

function runner(agentId: string, role: RunnerRef["role"]) {
  const account = { serverId: null, account: null, accountDefinition: null, providerType: null };
  const life = { openedAt: at, attempt: 1, closedAt: null, closeReason: null };
  return { agentId, role, issue, ...account, ...life };
}
const reviewer = runner("reviewer", "reviewer");

/** An issue as Factory has it in GitHub and in its record, claimed and with nothing done yet. */
export function claimed() {
  const lease = { issue, branch, installation: here, protocol: 1, released: false };
  const times = { renewedAt: at, expiresAt: at, seenUnchangedSince: at };
  const facts: GitHubFacts = {
    issues: [
      {
        number: issue,
        title: "Fix the login page",
        labels: ["factory:ready"],
        trust: { trusted: true },
        heavy: false,
        priority: false,
        createdAt: at,
        plan: null,
        go: null,
        questions: [],
        sendBacks: [],
      },
    ],
    pulls: [],
    leases: [{ ...lease, ...times }],
    verdicts: [],
    acceptances: [],
    defaultBranchSha: "base",
    readAt: at,
  };
  const ledger: SeenLedger = {
    ...emptyLedger(),
    runners: {
      builder: runner("builder", "lead"),
      reviewer,
      foreman: runner("foreman", "foreman-op"),
    },
  };
  const merged = null as { head: string; carriedOver: boolean } | null;
  return { facts, ledger, merged };
}
type Issue = ReturnType<typeof claimed>;
export type Event = (made: Issue) => void;

function pullOf({ facts }: Issue): PullFacts {
  const [pull] = facts.pulls;
  if (!pull) throw new Error("Nothing was built yet.");
  return pull;
}

export const plans =
  (revision: string, files = ["src/login.ts"]): Event =>
  ({ facts, ledger }) => {
    facts.issues[0].plan = { revision, files, heavy: false, postedAt: at };
    delete ledger.runtimePlanApproval;
  };
export const asksForNewPlan: Event = ({ facts }) => {
  facts.issues[0].plan = null;
};
export const approvesPlan: Event = ({ facts, ledger }) => {
  ledger.runtimePlanApproval = { [issue]: facts.issues[0].plan! };
};
export const go: Event = ({ facts, ledger }) => {
  const [admission] = facts.issues;
  ledger.runtimeGo = { [issue]: { plan: admission.plan!, at } };
  admission.go = { at, files: admission.plan!.files };
};
export const builds =
  (head: string, files = ["src/login.ts"]): Event =>
  (made) => {
    const pull = { number: 9, head, branch, sameRepo: true, files, checks: "pending" as const };
    const rest = { mergeable: true, trustedThreadsOpen: 0, labels: [] };
    const changes = files.map((path) => ({ path, previousPath: null, status: "modified" }));
    made.facts.pulls = [{ ...pull, ...rest, changes }];
  };
export const checks =
  (result: PullFacts["checks"]): Event =>
  (made) => {
    pullOf(made).checks = result;
  };
export const reviews =
  (approved: boolean): Event =>
  (made) => {
    const findings = approved ? null : "Handle an empty name.";
    const verdict = { sha: pullOf(made).head, approved, reviewer, findings };
    made.ledger.localVerdicts = { [issue]: { ...verdict, source: "local-runner" } };
  };
export const reviewsSecurity =
  (approved: boolean): Event =>
  (made) => {
    const binding = { headSha: pullOf(made).head };
    const evidence = { approved, reviewer: runner("security", "reviewer") };
    made.ledger.runtimeSecurityReviews = { [issue]: { binding, evidence } };
  };
/** Every check has passed, and the Foreman is told that the commit can be judged. */
const allChecked: Event = (made) => {
  const event = { kind: "reviewed-green" as const, issue, sha: pullOf(made).head };
  const routed = { id: event.sha, at, class: "judgment" as const, event, issue };
  made.ledger.pendingEvents.push({ routed, queuedAt: at, deliveredAt: null });
};
export const judges =
  (outcome: Acceptance["outcome"]): Event =>
  (made) => {
    const judged = { sha: pullOf(made).head, outcome, improvements: [], session: "foreman", at };
    (made.ledger.acceptances[issue] ??= []).push({ ...judged, source: "local-session" });
  };
export const merges: Event = (made) => {
  made.merged = { head: pullOf(made).head, carriedOver: false };
};
/** The approvals of the commit before count for this one, since only its base has changed. */
export const mergesRebased: Event = (made) => {
  made.merged = { head: pullOf(made).head, carriedOver: true };
};
/** GitHub's merge queue runs the checks again, and its files are not read meanwhile. */
export const waitsInMergeQueue: Event = (made) => {
  const pull = pullOf(made);
  Object.assign(pull, { checks: "pending", reviewEligible: true, files: [] });
  delete pull.changes;
};

export const planned = [plans("plan-1"), go];
export const checked = [checks("passing"), reviews(true), allChecked];
export const ready = (head: string) => [builds(head), ...checked];
export const accepted = [judges("accepted"), merges];

/** What a pass of Factory has in front of it now. */
export function passOf({ facts, ledger }: Issue) {
  return { issue, here, facts, ledger, stages: deriveStages(facts, ledger, here) };
}
