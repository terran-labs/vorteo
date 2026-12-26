import type { LeanGitHubFacts } from "../../github.js";
import {
  createMergeGate,
  type MergeEvidence,
  type MergeGateDeps,
  type MergeIntent,
} from "../../merge-gate.js";
import { at, claimed, issue, type Event } from "../../practice/test-utils/made-up-issue.js";
import type { VerifiedHostedChecks } from "../../pull-checks.js";
import type { RunnerRef } from "../../types.js";
import type { FactoryActionPorts } from "../ports.js";

/** The made-up issue of practice mode, with Factory's real merge gate in front of its merge. */

export const HEAD = "a".repeat(40);
export const NEXT = "b".repeat(40);
export const MERGE = "c".repeat(40);

type OpenEvidence = Extract<MergeEvidence, { kind: "open" }>;

function runner(agentId: string, role: RunnerRef["role"]): RunnerRef {
  const account = { account: agentId, accountDefinition: agentId, providerType: "codex" };
  return { agentId, role, serverId: null, openedAt: at, attempt: 1, ...account };
}

/** What a test may change, and what the actions did. */
interface World {
  made: ReturnType<typeof claimed>;
  mayAct: boolean;
  merged: LeanGitHubFacts["merged"];
  policy: { sensitivePaths: string[]; recipeFiles: string[] };
  completeChecks: VerifiedHostedChecks | null;
  heavyChecksReady: boolean;
  /** Laid over what the gate finds. */
  evidence: Partial<OpenEvidence>;
  epoch: number | null;
  fenced: boolean;
  submitted: string[];
  recorded: string[];
  happens(...events: Event[]): void;
}

export function liveIssue(...events: Event[]) {
  const made = claimed();
  const here = made.facts.leases[0].installation;
  const world: World = {
    made,
    mayAct: true,
    merged: [],
    policy: { sensitivePaths: ["secrets/**"], recipeFiles: ["scripts/release.sh"] },
    completeChecks: { hosted: "passing", configCommit: "base" },
    heavyChecksReady: true,
    evidence: {},
    epoch: 4,
    fenced: true,
    submitted: [],
    recorded: [],
    happens(...more) {
      for (const event of more) event(made);
    },
  };
  world.happens(...events);

  function openEvidence(): MergeEvidence {
    const [pull] = made.facts.pulls;
    if (!pull) return { kind: "unavailable", reason: "There is no pull request." };
    const { number, head: headSha, checks, branch, sameRepo, mergeable } = pull;
    const mergePull = { number, headSha, checks, branch, sameRepo, targetsDefaultBranch: true };
    if (!pull.changes) return { kind: "queued", pull: mergePull };
    const reviewer = runner("reviewer", "reviewer");
    const session = runner("foreman", "foreman-op");
    const accepted = { outcome: "accepted" as const, improvements: [], session: session.agentId };
    return {
      kind: "open",
      pull: mergePull,
      trust: { trusted: true },
      blocked: false,
      lease: made.facts.leases[0],
      ownerOnly: { checkedHeadSha: headSha, touched: [] },
      checksHeadSha: headSha,
      trustedThreadsOpen: 0,
      mergeable,
      lead: runner("builder", "lead"),
      reviewer,
      verdict: { sha: headSha, approved: true, reviewer, findings: null, source: "local-runner" },
      acceptance: { sha: headSha, ...accepted, source: "local-session", at },
      acceptanceSession: session,
      ...world.evidence,
    };
  }

  let intent: MergeIntent | null = null;
  const gateDeps: MergeGateDeps = {
    here,
    async read() {
      const [merged] = world.merged;
      if (!merged) return openEvidence();
      const branch = made.facts.leases[0].branch;
      const pull = { ...merged.pr, branch, sameRepo: true, targetsDefaultBranch: true };
      return { kind: "merged", pull, mergeSha: merged.mergeSha };
    },
    currentMergeEpoch: async () => world.epoch,
    fenceMerge: async () => world.fenced,
    readIntent: async () => intent,
    async recordIntent(saved) {
      intent = structuredClone(saved);
      return { done: true };
    },
    async submit({ number, headSha }) {
      world.submitted.push(headSha);
      const pr = { number, headSha, checks: "passing" as const };
      world.merged = [{ issue, pr, mergeSha: MERGE }];
      made.facts.pulls = [];
      return { kind: "submitted" };
    },
    complete: async () => ({ done: true }),
  };

  const ports: FactoryActionPorts = {
    here,
    now: () => new Date(at),
    mayAct: async () => world.mayAct,
    readFacts: async () => structuredClone({ ...made.facts, merged: world.merged }),
    readRecord: async () => structuredClone(made.ledger),
    readPolicy: async () => world.policy,
    completeChecks: async () => world.completeChecks,
    heavyChecksReady: async () => world.heavyChecksReady,
    mergeGate: createMergeGate(gateDeps),
    async recordMerge(number, head, mergeSha) {
      world.recorded.push(`#${number} ${head} ${mergeSha}`);
    },
  };
  return { world, ports, gateDeps };
}
