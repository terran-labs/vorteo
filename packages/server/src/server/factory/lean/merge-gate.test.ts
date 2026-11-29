import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  createMergeGate,
  recordForeignReview,
  type MergeEvidence,
  type MergeGateDeps,
  type MergeIntent,
} from "./merge-gate.js";
import { createLeanDeliveryHostGate } from "./delivery-host-gate.js";
import {
  readDeliveryRecipeIdentity,
  type StoredDeliveryRecipeGrant,
} from "./delivery-recipe-identity.js";
import { createDeliveryRuntimeRegistry } from "./delivery-runtime.js";
import type { FactoryGitHub } from "../project/claims.js";
import type { IssueLedger } from "./issue-state.js";
import { emptyLedger } from "./state.js";
import type { StepReceipt } from "./delivery/executor.js";
import { LEAN_PROTOCOL_MAJOR, type DeliveryReceipt, type RunnerRef } from "./types.js";
import { hostPlanRevision, type HostSubmissionProof } from "./review-evidence.js";

const headSha = "a".repeat(40);
const nextHead = "b".repeat(40);
const mergeSha = "c".repeat(40);
const here = "server/project";
const now = "2026-11-27T20:00:00Z";

function runner(role: RunnerRef["role"], accountDefinition: string): RunnerRef {
  return {
    agentId: role,
    role,
    serverId: null,
    account: accountDefinition,
    accountDefinition,
    providerType: "codex",
    openedAt: now,
    attempt: 1,
  };
}

function openEvidence(): Extract<MergeEvidence, { kind: "open" }> {
  const reviewer = runner("reviewer", "second");
  const acceptanceSession = runner("foreman-op", "third");
  return {
    kind: "open",
    pull: {
      number: 19,
      headSha,
      checks: "passing",
      branch: "factory/issue-7",
      sameRepo: true,
      targetsDefaultBranch: true,
    },
    trust: { trusted: true },
    blocked: false,
    lease: {
      issue: 7,
      branch: "factory/issue-7",
      installation: here,
      renewedAt: now,
      expiresAt: "2026-11-27T21:00:00Z",
      seenUnchangedSince: now,
      protocol: LEAN_PROTOCOL_MAJOR,
      released: false,
    },
    ownerOnly: { checkedHeadSha: headSha, touched: [] },
    checksHeadSha: headSha,
    trustedThreadsOpen: 0,
    mergeable: true,
    lead: runner("lead", "first"),
    reviewer,
    verdict: { sha: headSha, approved: true, reviewer, findings: null, source: "local-runner" },
    acceptance: {
      sha: headSha,
      outcome: "accepted",
      improvements: [],
      session: acceptanceSession.agentId,
      source: "local-session",
      at: now,
    },
    acceptanceSession,
  };
}

function foreignEvidence(host = false) {
  const open = openEvidence();
  if (!open.lease || !open.reviewer) throw new Error("Missing fixture evidence.");
  const remote = "studio/project";
  open.lease.installation = remote;
  open.reviewer.installation = here;
  if (open.acceptanceSession) open.acceptanceSession.installation = here;
  open.lead = null;
  open.reviewPolicy = { configCommit: nextHead, providerType: "codex", placement: "host" };
  open.foreignReview = {
    submission: {
      installation: remote,
      generation: "7bdf4309-0c14-4791-9b34-6a31dd017a4e",
      head: headSha,
      builderProviderType: "claude",
    },
    launch: {
      issue: 7,
      headSha,
      claimGeneration: "7bdf4309-0c14-4791-9b34-6a31dd017a4e",
      at: now,
      daemonCreated: true,
      clean: true,
      nonChild: true,
      freshSession: true,
      reviewerAgentId: open.reviewer.agentId,
      reviewerAccount: "second",
      reviewerAccountDefinition: "second",
      candidates: [{ accountDefinition: "second", reason: "selected" }],
    },
  };
  if (host) {
    delete open.foreignReview.submission.builderProviderType;
    const hostProof: HostSubmissionProof = {
      repository: "owner/repo",
      issue: 7,
      pullNumber: open.pull.number,
      head: headSha,
      baseSha: nextHead,
      configCommit: nextHead,
      planRevision: "d".repeat(64),
      installation: remote,
      generation: open.foreignReview.submission.generation,
    };
    open.foreignReview.hostProof = hostProof;
    open.foreignReview.launch.hostProof = { ...hostProof };
  }
  saveReview(open);
  return open;
}

function saveReview(open: ReturnType<typeof openEvidence>) {
  const record = recordForeignReview(7, open.pull, open, here);
  if (!open.foreignReview || !record) throw new Error("Missing fixture outcome.");
  open.foreignReview = { ...open.foreignReview, recorded: record };
}

function fixture(open = openEvidence(), requireIndependentHostProof?: true) {
  const state: {
    evidence: MergeEvidence;
    fence: boolean;
    epoch: number | null;
    events: unknown[][];
    intent: MergeIntent | null;
  } = {
    evidence: open,
    fence: true,
    epoch: 4,
    events: [],
    intent: null,
  };
  const merged: MergeEvidence = { kind: "merged", pull: open.pull, mergeSha };
  const deps: MergeGateDeps = {
    here,
    requireIndependentHostProof,
    async read() {
      return state.evidence;
    },
    async currentMergeEpoch() {
      return state.epoch;
    },
    async fenceMerge(epoch) {
      state.events.push(["fence", epoch]);
      return state.fence && epoch === state.epoch;
    },
    async submit(target) {
      state.events.push(["submit", target]);
      state.evidence = merged;
      return { kind: "submitted" };
    },
    async readIntent() {
      return state.intent;
    },
    async recordIntent(intent, epoch) {
      state.events.push(["record-intent", epoch]);
      state.intent = structuredClone(intent);
      return { done: true };
    },
    async complete(target) {
      state.events.push(["complete", target]);
      return { done: true };
    },
  };
  return { open, state, merged, deps, gate: createMergeGate(deps) };
}

describe("foreign merge approvals", () => {
  it("persists signed-provider independence and recovers after the claim disappears", async () => {
    const { open, state, deps, gate } = fixture(foreignEvidence());
    expect(await gate.evaluate(7)).toMatchObject({
      ready: true,
      foreignIndependence: "different-provider",
    });
    const submit = deps.submit;
    deps.submit = async (target, expectedForeign) => {
      expect(expectedForeign).toEqual(open.foreignReview?.submission);
      await submit(target);
      return { kind: "queued" };
    };
    if (!open.verdict || !open.acceptance) throw new Error("Missing fixture approval.");
    expect(await gate.merge(7, open.pull, open.verdict, open.acceptance)).toHaveProperty("refused");
    expect(state.intent?.foreignIndependence).toBe("different-provider");
    expect(await createMergeGate(deps).recoverMerged(7, open.pull)).toEqual({ mergeSha });
    if (state.intent) delete state.intent.foreignIndependence;
    expect(await createMergeGate(deps).recoverMerged(7, open.pull)).toHaveProperty(
      "code",
      "merge-inconsistent",
    );
  });

  it("requires exact-head signed evidence and a Reviewer on the pinned provider", async () => {
    const open = foreignEvidence();
    const foreign = open.foreignReview;
    if (!foreign || !open.reviewPolicy) throw new Error("Missing fixture policy.");
    const { gate } = fixture(open);
    open.foreignReview = undefined;
    expect(await gate.evaluate(7)).toHaveProperty("ready", false);
    open.foreignReview = foreign;
    foreign.submission.head = nextHead;
    expect(await gate.evaluate(7)).toHaveProperty("ready", false);
    foreign.submission.head = headSha;
    open.reviewPolicy.providerType = "claude";
    expect(await gate.evaluate(7)).toHaveProperty("ready", false);
  });

  it("records same-provider foreign independence as unverified with policy and exclusions", async () => {
    const open = foreignEvidence();
    const foreign = open.foreignReview;
    if (!foreign || !open.reviewPolicy) throw new Error("Missing fixture policy.");
    const { gate } = fixture(open);
    foreign.submission.builderProviderType = "codex";
    saveReview(open);
    open.foreignReview = { ...foreign, recorded: open.foreignReview?.recorded };
    expect(await gate.evaluate(7)).toMatchObject({
      ready: true,
      foreignIndependence: "unverified-foreign",
    });
    open.reviewPolicy.allowForeignSameProvider = false;
    expect(await gate.evaluate(7)).toHaveProperty("ready", false);
    open.reviewPolicy.allowForeignSameProvider = true;
    open.foreignReview.launch.candidates = [
      ...foreign.launch.candidates,
      { accountDefinition: "other", reason: "lower-headroom" },
    ];
    expect(await gate.evaluate(7)).toHaveProperty("ready", false);
  });
});

describe("unsigned Host dispatch", () => {
  it("binds approval to the approved proposal content even if comment identity is reused", () => {
    const proposal = {
      commentId: 8,
      postedAt: now,
      files: ["src/a.ts"],
      heavy: false,
      contentDigest: "a".repeat(64),
    };
    expect(hostPlanRevision({ ...proposal, contentDigest: "b".repeat(64) })).not.toBe(
      hostPlanRevision(proposal),
    );
  });

  it("submits and recovers with independent Host proof and unknown independence", async () => {
    const { open, state, deps, gate } = fixture(foreignEvidence(true), true);
    const proof = open.foreignReview?.hostProof;
    if (!proof || !open.verdict || !open.acceptance)
      throw new Error("Missing Host fixture evidence.");
    expect(await gate.evaluate(7)).toMatchObject({
      ready: true,
      foreignIndependence: "unverified-foreign",
    });
    const submit = deps.submit;
    deps.submit = async (target, signed, verified) => {
      expect(signed).toBeUndefined();
      expect(verified).toEqual(proof);
      await submit(target);
      return { kind: "queued" };
    };
    expect(await gate.merge(7, open.pull, open.verdict, open.acceptance)).toHaveProperty("refused");
    expect(state.intent?.approval.foreignReview?.recorded?.independence).toBe("unverified-foreign");
    expect(await createMergeGate(deps).recoverMerged(7, open.pull)).toEqual({ mergeSha });
    expect(state.events.at(-1)).toMatchObject(["complete", { headSha, hostProof: proof }]);
    if (!state.intent?.approval.foreignReview) throw new Error("Missing merge intent.");
    delete state.intent.approval.foreignReview.hostProof;
    expect(await createMergeGate(deps).recoverMerged(7, open.pull)).toHaveProperty(
      "code",
      "merge-inconsistent",
    );
  });

  it("requires primary proof, exact plan identity, explicit placement and a local Reviewer", async () => {
    expect(await fixture(foreignEvidence(), true).gate.evaluate(7)).toHaveProperty("ready", false);
    const open = foreignEvidence(true);
    const foreign = open.foreignReview;
    if (!foreign?.hostProof || !open.reviewer || !open.reviewPolicy || !open.verdict)
      throw new Error("Missing Host fixture evidence.");
    const { gate } = fixture(open, true);
    foreign.hostProof = { ...foreign.hostProof, planRevision: "e".repeat(64) };
    expect(await gate.evaluate(7)).toHaveProperty("ready", false);
    foreign.hostProof = foreign.launch.hostProof;
    delete open.reviewPolicy.placement;
    expect(await gate.evaluate(7)).toHaveProperty("ready", false);
    open.reviewPolicy.placement = "host";
    open.reviewer.serverId = "dev";
    expect(await gate.evaluate(7)).toHaveProperty("ready", false);
    open.reviewer.serverId = null;
    open.verdict.approved = false;
    open.verdict.findings = "Use the approved API.";
    expect(recordForeignReview(7, open.pull, open, here)?.independence).toBe("unverified-foreign");
    expect(await gate.evaluate(7)).toHaveProperty("ready", false);
  });
});

type OpenEvidence = ReturnType<typeof openEvidence>;
const refusals: Array<[string, (evidence: OpenEvidence) => void]> = [
  [
    "untrusted issue",
    (e) => {
      e.trust = { trusted: false, reason: "Reapprove the issue." };
    },
  ],
  [
    "fork",
    (e) => {
      e.pull.sameRepo = false;
    },
  ],
  [
    "wrong claim branch",
    (e) => {
      e.pull.branch = "factory/issue-8";
    },
  ],
  [
    "wrong base",
    (e) => {
      e.pull.targetsDefaultBranch = false;
    },
  ],
  [
    "missing live lease",
    (e) => {
      e.lease = null;
    },
  ],
  [
    "owner-only change",
    (e) => {
      e.ownerOnly.touched = [".github/vorteo-factory.json"];
    },
  ],
  [
    "stale owner-only scan",
    (e) => {
      e.ownerOnly.checkedHeadSha = nextHead;
    },
  ],
  [
    "stale checks",
    (e) => {
      e.checksHeadSha = nextHead;
    },
  ],
  [
    "failing checks",
    (e) => {
      e.pull.checks = "failing";
    },
  ],
  [
    "Factory block",
    (e) => {
      e.blocked = true;
    },
  ],
  [
    "trusted review thread",
    (e) => {
      e.trustedThreadsOpen = 1;
    },
  ],
  [
    "unknown mergeability",
    (e) => {
      e.mergeable = null;
    },
  ],
  [
    "account aliases for the same definition",
    (e) => {
      e.reviewer = {
        ...runner("reviewer", "first"),
        account: "different-local-id",
        serverId: "dev",
      };
    },
  ],
  [
    "unbound reviewer",
    (e) => {
      e.reviewer = { ...runner("reviewer", "second"), agentId: "other" };
    },
  ],
  [
    "unknown reviewer account",
    (e) => {
      e.reviewer = { ...runner("reviewer", "second"), accountDefinition: null };
    },
  ],
  [
    "marker verdict",
    (e) => {
      if (e.verdict) e.verdict.source = { installation: here, commentId: 1 };
    },
  ],
  [
    "stale verdict",
    (e) => {
      if (e.verdict) e.verdict.sha = nextHead;
    },
  ],
  [
    "rejected verdict",
    (e) => {
      if (e.verdict) e.verdict.approved = false;
    },
  ],
  [
    "sent-back acceptance",
    (e) => {
      if (e.acceptance) e.acceptance.outcome = "sent-back";
    },
  ],
  [
    "stale acceptance",
    (e) => {
      if (e.acceptance) e.acceptance.sha = nextHead;
    },
  ],
  [
    "unbound Foreman session",
    (e) => {
      e.acceptanceSession = null;
    },
  ],
  [
    "marker acceptance",
    (e) => {
      if (e.acceptance) e.acceptance.source = { installation: here, commentId: 1 };
    },
  ],
  ...["lead", "reviewer"].map<[string, (evidence: OpenEvidence) => void]>((role) => [
    `Foreman session reused the ${role} agent`,
    (e) => {
      e.acceptanceSession = { ...runner("foreman-op", "third"), agentId: role };
      if (e.acceptance) e.acceptance.session = role;
    },
  ]),
];

describe("Lean Factory merge gate", () => {
  it("accepts a fresh same-account Reviewer only with the recorded exclusion of alternatives", async () => {
    const { open, gate } = fixture();
    const reviewer = runner("reviewer", "first");
    open.reviewer = reviewer;
    open.verdict!.reviewer = reviewer;
    open.reviewAccountSelection = {
      mode: "same-account",
      issue: 7,
      headSha,
      at: now,
      builderAgentId: "lead",
      builderAccount: "first",
      builderAccountDefinition: "first",
      reviewerAgentId: "reviewer",
      reviewerAccount: "first",
      reviewerAccountDefinition: "first",
      daemonCreated: true,
      clean: true,
      nonChild: true,
      freshSession: true,
      candidates: [
        { account: "first", accountDefinition: "first", reason: "selected" },
        { account: "second", accountDefinition: "second", reason: "exhausted" },
      ],
    };
    expect((await gate.evaluate(7)).ready).toBe(true);
    open.reviewAccountSelection.candidates[1].reason = "unknown";
    expect((await gate.evaluate(7)).ready).toBe(false);
    const alternate = open.reviewAccountSelection.candidates[1];
    alternate.reason = "below-floor";
    expect((await gate.evaluate(7)).ready).toBe(false);
    alternate.evidence = {
      provider: "second",
      installationDefinitionId: "second",
      accountRef: "second",
      eligibility: "known-low",
      windows: [],
      floorPct: 25,
      reservedHeadroomPct: 0,
      remainingPct: 20,
      capacity: null,
      readingAgeMs: 0,
      exclusionReason: "quota-below-floor",
      earliestResetAt: null,
    };
    expect((await gate.evaluate(7)).ready).toBe(true);
  });
  it.each(refusals)("refuses %s at evaluation and at execution", async (_name, change) => {
    const { gate, open, state } = fixture();
    const decision = await gate.evaluate(7);
    if (!decision.ready) throw new Error(decision.waitingOn);
    change(open);
    expect(await gate.evaluate(7)).toMatchObject({ ready: false });
    expect(await gate.merge(7, decision.pr, decision.verdict, decision.acceptance)).toHaveProperty(
      "refused",
    );
    expect(state.events).toEqual([]);
  });

  it("pins submission to the exact approved head and fences before each operation", async () => {
    const { gate, state } = fixture();
    const decision = await gate.evaluate(7);
    if (!decision.ready) throw new Error(decision.waitingOn);
    expect(await gate.merge(7, decision.pr, decision.verdict, decision.acceptance)).toEqual({
      mergeSha,
    });
    const target = { issue: 7, number: 19, headSha };
    expect(state.events).toEqual([
      ["fence", 4],
      ["record-intent", 4],
      ["fence", 4],
      ["submit", target],
      ["fence", 4],
      ["complete", { ...target, mergeSha, epoch: 4 }],
    ]);
  });

  it.each(["head moved", "lease lost", "wrong pull request"])(
    "skips submission when %s",
    async (reason) => {
      const { gate, open, state } = fixture();
      const decision = await gate.evaluate(7);
      if (!decision.ready) throw new Error(decision.waitingOn);
      if (reason === "head moved") open.pull.headSha = nextHead;
      if (reason === "lease lost") state.fence = false;
      if (reason === "wrong pull request") open.pull.number += 1;
      expect(
        await gate.merge(7, decision.pr, decision.verdict, decision.acceptance),
      ).toHaveProperty("refused");
      expect(state.events.filter(([name]) => name === "submit")).toEqual([]);
    },
  );

  it("refuses submission when pre-submit intent cannot be persisted", async () => {
    const { deps, state } = fixture();
    deps.recordIntent = async () => ({ done: false, reason: "An approval already exists." });
    const gate = createMergeGate(deps);
    const decision = await gate.evaluate(7);
    if (!decision.ready) throw new Error(decision.waitingOn);
    expect(await gate.merge(7, decision.pr, decision.verdict, decision.acceptance)).toEqual({
      refused: "An approval already exists.",
    });
    expect(state.events).toEqual([["fence", 4]]);
  });

  it.each([
    "missing",
    "wrong issue",
    "wrong PR",
    "wrong head",
    "wrong reviewer",
    "wrong acceptance",
  ])("escalates an already-merged PR with %s durable intent", async (problem) => {
    const { gate, state, deps } = fixture();
    const decision = await gate.evaluate(7);
    if (!decision.ready) throw new Error(decision.waitingOn);
    expect(await gate.merge(7, decision.pr, decision.verdict, decision.acceptance)).toEqual({
      mergeSha,
    });
    const intent = state.intent;
    if (!intent) throw new Error("Expected persisted merge intent.");
    if (problem === "missing") state.intent = null;
    if (problem === "wrong issue") intent.issue += 1;
    if (problem === "wrong PR") intent.number += 1;
    if (problem === "wrong head") intent.headSha = nextHead;
    if (problem === "wrong reviewer") intent.approval.reviewer = null;
    if (problem === "wrong acceptance" && intent.approval.acceptance) {
      intent.approval.acceptance.sha = nextHead;
    }
    state.events.length = 0;
    const restarted = createMergeGate(deps);
    expect(await restarted.recoverMerged(7, decision.pr)).toMatchObject({
      code: "merge-inconsistent",
    });
    expect(
      await restarted.merge(7, decision.pr, decision.verdict, decision.acceptance),
    ).toMatchObject({
      code: "merge-inconsistent",
    });
    expect(state.events).toEqual([]);
  });

  it("waits for the merge queue and recovers the merged head after restart", async () => {
    const { open, state, merged, deps } = fixture();
    deps.submit = async (target) => {
      state.events.push(["submit", target]);
      state.evidence = { kind: "queued", pull: open.pull };
      return { kind: "queued" };
    };
    const gate = createMergeGate(deps);
    const decision = await gate.evaluate(7);
    if (!decision.ready) throw new Error(decision.waitingOn);
    for (let attempt = 0; attempt < 2; attempt++) {
      expect(
        await gate.merge(7, decision.pr, decision.verdict, decision.acceptance),
      ).toHaveProperty("refused");
    }
    expect(state.events).toEqual([
      ["fence", 4],
      ["record-intent", 4],
      ["fence", 4],
      ["submit", { issue: 7, number: 19, headSha }],
    ]);

    state.evidence = merged;
    state.events.length = 0;
    const restarted = createMergeGate(deps);
    expect(await restarted.recoverMerged(7, { ...decision.pr, headSha: nextHead })).toHaveProperty(
      "refused",
    );
    expect(state.events).toEqual([]);
    expect(await restarted.recoverMerged(7, decision.pr)).toEqual({ mergeSha });
    expect(state.events).toEqual([
      ["fence", 4],
      ["complete", { issue: 7, number: 19, headSha, mergeSha, epoch: 4 }],
    ]);
    state.events.length = 0;
    expect(await restarted.merge(7, decision.pr, decision.verdict, decision.acceptance)).toEqual({
      mergeSha,
    });
    expect(state.events).toEqual([
      ["fence", 4],
      ["complete", { issue: 7, number: 19, headSha, mergeSha, epoch: 4 }],
    ]);
  });
});

describe("Lean Factory Host delivery checkpoints", () => {
  const checkpoint = "1".repeat(40);
  const intermediate = "2".repeat(40);
  const target = "3".repeat(40);
  const newest = "4".repeat(40);
  const output = "release-notes/betas.tsv";
  const settings = ".github/vorteo-factory.json";
  const repository = "owner/repo";

  function historyFixture(options: {
    paths: string[];
    fromIntermediate?: boolean;
    configured?: string;
    delivered?: string;
    receiptPaths?: string[];
    noLocalCheckpoint?: boolean;
    laterDelivery?: boolean;
    intermediateSettings?: boolean;
    intermediatePaths?: string[];
    unboundReceipt?: "missing" | "different-checkout";
    recipeAt?(commit: string): {
      deploy?: string;
      absent?: boolean;
      files?: string[];
      inputMode?: string;
      inputSha?: string;
      rawTagOption?: string;
      extraSetting?: boolean;
    };
    branchHead?(): string;
    repositoryId?(): number;
    readRecipeGrant?(): Promise<StoredDeliveryRecipeGrant | null>;
    readCheckoutDigest?(): Promise<string | null>;
    merger?: string;
    addedDelegate?: string;
    historyUnavailable?: () => boolean;
    factoryMerge?: {
      intent: MergeIntent;
      readPrimary: () => Promise<string | null>;
      afterTarget?: { paths: string[] };
    };
  }) {
    const ledger: IssueLedger & {
      mergeIntents?: Record<string, MergeIntent>;
      runtimeMerges?: Record<string, { head: string; mergeSha: string; settled: boolean }>;
    } = emptyLedger();
    const parent = options.fromIntermediate ? intermediate : checkpoint;
    const routes = new Map<string, unknown>();
    const root = `repos/${repository}`;
    function bind(path: string, body: unknown) {
      routes.set(root + path, body);
    }
    function commit(sha: string, before: string | null, baselineCommit?: string) {
      const tree = createHash("sha1").update(`tree:${sha}`).digest("hex");
      const directory = createHash("sha1").update(`directory:${sha}`).digest("hex");
      const recipe = options.recipeAt?.(sha);
      const text = JSON.stringify({
        schema: "vorteo-factory",
        version: 1,
        releaseRecipeFiles: recipe?.files,
        editOutsideRelease: recipe?.extraSetting,
        release: recipe?.absent
          ? undefined
          : {
              baselineCommit,
              checkout: { name: "delivery" },
              identity: "commit",
              records: [output],
              tags: recipe?.rawTagOption ? { rawOption: recipe.rawTagOption } : undefined,
              channels: { beta: { tag: "beta" }, stable: { tag: "stable" } },
              steps: {
                deployBeta: { run: recipe?.deploy ?? "true", where: "host" },
                verifyBeta: { run: "true", where: "host" },
                promote: { run: "true" },
                verifyStable: { run: "true" },
                rollback: { kind: "none" },
              },
              gates: { beta: [], stable: [] },
              trigger: { kind: "every-batch" },
            },
      });
      const blob = createHash("sha1")
        .update(`blob ${Buffer.byteLength(text)}\0`)
        .update(text)
        .digest("hex");
      bind(`/git/commits/${sha}`, {
        sha,
        tree: { sha: tree },
        parents: before ? [{ sha: before }] : [],
      });
      bind(`/git/trees/${tree}`, {
        sha: tree,
        truncated: false,
        tree: [
          { path: ".github", mode: "040000", type: "tree", sha: directory },
          ...(recipe?.inputMode
            ? [
                {
                  path: "ship.sh",
                  mode: recipe.inputMode,
                  type: "blob",
                  sha: recipe.inputSha ?? "f".repeat(40),
                },
              ]
            : []),
        ],
      });
      const entries = [{ path: "vorteo-factory.json", mode: "100644", type: "blob", sha: blob }];
      if (sha === target && options.addedDelegate) {
        const delegates = JSON.stringify({ approvers: [options.addedDelegate] });
        const delegateBlob = createHash("sha1")
          .update(`blob ${Buffer.byteLength(delegates)}\0`)
          .update(delegates)
          .digest("hex");
        entries.push({
          path: "delivery-approvers.json",
          mode: "100644",
          type: "blob",
          sha: delegateBlob,
        });
        bind(`/git/blobs/${delegateBlob}`, {
          sha: delegateBlob,
          encoding: "base64",
          content: Buffer.from(delegates).toString("base64"),
        });
      }
      bind(`/git/trees/${directory}`, {
        sha: directory,
        truncated: false,
        tree: entries,
      });
      bind(`/git/blobs/${blob}`, {
        sha: blob,
        encoding: "base64",
        content: Buffer.from(text).toString("base64"),
      });
      return tree;
    }
    function diff(before: string, after: string, paths: string[]) {
      bind(`/compare/${before}...${after}?per_page=1`, {
        status: "ahead",
        merge_base_commit: { sha: before },
        files: paths.map((filename) => ({ filename, status: "modified" })),
      });
    }
    commit(checkpoint, null);
    commit(intermediate, checkpoint);
    const targetTree = commit(target, parent, options.configured);
    diff(parent, target, options.paths);
    diff(
      checkpoint,
      intermediate,
      options.intermediatePaths ??
        (options.intermediateSettings ? [settings] : ["src/unattributed.ts"]),
    );
    bind("", {
      id: 123,
      full_name: repository,
      default_branch: "main",
      owner: { login: "owner", type: "User" },
    });
    bind("/git/ref/heads/main", { ref: "refs/heads/main", object: { sha: target } });
    bind(`/commits/${target}/pulls?per_page=100`, [{ number: 27, merge_commit_sha: target }]);
    bind("/pulls/27", {
      number: 27,
      merged: true,
      merge_commit_sha: target,
      merged_by: { login: options.merger ?? "owner" },
      base: { ref: "main", repo: { full_name: repository } },
    });
    if (options.intermediateSettings) {
      bind(`/commits/${intermediate}/pulls?per_page=100`, [
        { number: 26, merge_commit_sha: intermediate },
      ]);
      bind("/pulls/26", {
        number: 26,
        merged: true,
        merge_commit_sha: intermediate,
        merged_by: { login: "owner" },
        base: { ref: "main", repo: { full_name: repository } },
      });
    }
    function bindLater() {
      if (!(options.laterDelivery || options.branchHead)) return null;
      const tree = commit(newest, target);
      diff(target, newest, [settings]);
      bind("/git/ref/heads/main", { ref: "refs/heads/main", object: { sha: newest } });
      bind(`/commits/${newest}/pulls?per_page=100`, [{ number: 28, merge_commit_sha: newest }]);
      bind("/pulls/28", {
        number: 28,
        merged: true,
        merge_commit_sha: newest,
        merged_by: { login: "owner" },
        base: { ref: "main", repo: { full_name: repository } },
      });
      return tree;
    }
    const newestTree = bindLater();
    function seedFactoryMerge() {
      if (!options.factoryMerge) return;
      const { intent, afterTarget } = options.factoryMerge;
      const landed = afterTarget ? newest : target;
      const firstParent = afterTarget ? target : parent;
      const landedPaths = afterTarget?.paths ?? options.paths;
      if (afterTarget) {
        diff(target, newest, landedPaths);
        diff(checkpoint, newest, landedPaths);
      }
      const { lead, reviewer, verdict, acceptance, acceptanceSession, reviewAccountSelection } =
        intent.approval;
      if (!lead || !reviewer || !verdict || !acceptance || !acceptanceSession)
        throw new Error("The historical fixture needs the original approved sessions.");
      for (const agent of [lead, reviewer, acceptanceSession]) {
        ledger.runners[agent.agentId] = {
          ...agent,
          issue: intent.issue,
          closedAt: null,
          closeReason: null,
        };
      }
      Object.assign(ledger.runners[reviewer.agentId], { reviewAccountSelection });
      ledger.localVerdicts = { [intent.issue]: verdict };
      ledger.acceptances[intent.issue] = [acceptance];
      ledger.runtimeMerges = {
        [intent.issue]: { head: intent.headSha, mergeSha: landed, settled: true },
      };
      ledger.mergeIntents = {
        [JSON.stringify([intent.issue, intent.number, intent.headSha])]: intent,
      };
      bind(`/git/commits/${intent.headSha}`, {
        sha: intent.headSha,
        tree: { sha: afterTarget ? newestTree : targetTree },
        parents: [{ sha: firstParent }],
      });
      diff(firstParent, intent.headSha, landedPaths);
      bind(`/pulls/${intent.number}`, {
        number: intent.number,
        merged: true,
        merged_at: now,
        merge_commit_sha: landed,
        changed_files: landedPaths.length,
        title: "Accepted by Factory",
        head: {
          sha: intent.headSha,
          ref: `factory/issue-${intent.issue}`,
          repo: { full_name: repository },
        },
        base: { ref: "main", repo: { full_name: repository } },
      });
      bind(
        `/pulls/${intent.number}/files?per_page=100&page=1`,
        landedPaths.map((filename) => ({ filename, status: "modified" })),
      );
    }
    seedFactoryMerge();
    function recordDelivery(receipt: DeliveryReceipt) {
      ledger.delivery.receipts.push(receipt);
      if (options.unboundReceipt === "missing") return;
      const [recipeCommit] = receipt.commits;
      const prepare: StepReceipt = {
        key: "prepare:host",
        attempt: 1,
        where: "git",
        status: "succeeded",
        startedAt: now,
        finishedAt: now,
        exitCode: null,
        pid: null,
        laneEpoch: receipt.laneEpoch,
        outputDigest: null,
        log: null,
        lifecycleRequest: null,
        detail: options.unboundReceipt === "different-checkout" ? intermediate : recipeCommit,
      };
      ledger.delivery.runs ??= {};
      ledger.delivery.runs[receipt.jobId] = {
        id: receipt.jobId,
        seq: ledger.delivery.receipts.length,
        kind: "beta",
        state: "delivered",
        commit: recipeCommit,
        values: {
          version: "2026.11.27",
          commit: recipeCommit,
          artifact: null,
          previousVersion: null,
          targetVersion: null,
          number: null,
          note: null,
          notes: null,
          target: "beta",
          approval: null,
        },
        contents: [],
        gates: [],
        notes: null,
        releaseEventId: null,
        approval: null,
        queuedAt: now,
        notBefore: null,
        noticeSentAt: null,
        receipts: {
          [prepare.key]: prepare,
          deploy: { ...prepare, key: "deploy", where: "host", detail: null, exitCode: 0 },
          verify: { ...prepare, key: "verify", where: "host", detail: null, exitCode: 0 },
        },
        history: [],
        acceptUnknownDeploy: false,
        branch: null,
        records: receipt.records ?? null,
        report: { version: "2026.11.27", commit: recipeCommit, artifact: null },
        failure: null,
        resolutions: [],
        waitingOn: null,
        finishedAt: now,
      };
    }
    function seedDeliveries() {
      if (!options.delivered && !options.receiptPaths) return;
      recordDelivery({
        jobId: "delivery",
        kind: "cut-beta",
        commits: [options.delivered ?? checkpoint],
        target: "beta",
        verifiedAt: now,
        verification: "Exact installed version verified",
        outcome: "delivered",
        laneEpoch: 1,
        notesUrl: null,
        ...(options.receiptPaths
          ? { records: { commit: target, parent, paths: options.receiptPaths } }
          : {}),
      });
      if (options.laterDelivery) {
        recordDelivery({
          ...ledger.delivery.receipts[0],
          jobId: "later-delivery",
          commits: [newest],
        });
      }
    }
    seedDeliveries();
    const github: FactoryGitHub = {
      async rest(method, route) {
        if (method !== "GET") throw new Error("Host gate wrote GitHub");
        if (route === root + `/git/commits/${target}` && options.historyUnavailable?.())
          return { status: 503, body: null };
        if (route === root + "/git/ref/heads/main" && options.branchHead)
          return {
            status: 200,
            body: { ref: "refs/heads/main", object: { sha: options.branchHead() } },
          };
        const body = routes.get(route);
        if (route === root && options.repositoryId)
          return { status: 200, body: { ...(body as object), id: options.repositoryId() } };
        return { status: routes.has(route) ? 200 : 404, body };
      },
    };
    const hostGate = createLeanDeliveryHostGate({
      repository,
      projectId: "project",
      initialDeliveredCommit: options.noLocalCheckpoint ? undefined : checkpoint,
      readPrimary: options.factoryMerge?.readPrimary ?? (async () => here),
      readRecipeGrant: options.readRecipeGrant,
      readCheckoutDigest: options.readCheckoutDigest,
      state: {
        async read() {
          return ledger;
        },
        async mutate() {
          throw new Error("Host gate wrote state");
        },
      },
      github,
    });
    return { ledger, github, hostGate };
  }

  function history(options: Parameters<typeof historyFixture>[0]) {
    return historyFixture(options).hostGate;
  }

  async function recordedIntent() {
    const open = openEvidence();
    open.reviewer!.providerType = "claude";
    open.reviewAccountSelection = {
      mode: "different-account",
      issue: 7,
      headSha,
      at: now,
      builderAgentId: "lead",
      builderAccount: "first",
      builderAccountDefinition: "first",
      reviewerAgentId: "reviewer",
      reviewerAccount: "second",
      reviewerAccountDefinition: "second",
      daemonCreated: true,
      clean: true,
      nonChild: true,
      freshSession: true,
      candidates: [{ account: "second", accountDefinition: "second", reason: "selected" }],
    };
    const { gate, state } = fixture(open);
    const decision = await gate.evaluate(7);
    if (!decision.ready) throw new Error(decision.waitingOn);
    expect(await gate.merge(7, decision.pr, decision.verdict, decision.acceptance)).toEqual({
      mergeSha,
    });
    const intent = state.intent!;
    return intent;
  }

  it("checks a recorded merge against the current verified primary and preserves legacy proofs", async () => {
    const intent = await recordedIntent();
    expect(intent.hostGate?.primary).toBe(here);
    let primary: string | null = here;
    const readPrimary = async () => primary;
    const paths = ["src/accepted.ts"];
    const check = history({ paths, factoryMerge: { intent, readPrimary } });
    expect(await check(target)).toMatchObject({ trust: { passed: true, sha: target } });
    primary = "another/project";
    expect(await check(target)).toMatchObject({ trust: { passed: false, sha: target } });
    primary = null;
    expect(await check(target)).toMatchObject({ trust: { passed: false, sha: target } });
    const legacy = { ...intent, hostGate: undefined };
    expect(
      await history({ paths, factoryMerge: { intent: legacy, readPrimary } })(target),
    ).toMatchObject({ trust: { passed: true, sha: target } });
  });

  it.each([
    { name: "a trusted settings-only PR", paths: [settings], passed: true },
    {
      name: "a daemon-owned delivery record",
      paths: [output],
      receiptPaths: [output],
      passed: true,
    },
    {
      name: "settings plus an unrelated change",
      paths: [settings, "src/hidden.ts"],
      passed: false,
    },
    {
      name: "a settings PR merged by an untrusted account",
      paths: [settings],
      merger: "unknown",
      passed: false,
    },
    {
      name: "a settings PR granting the merger their own trust",
      paths: [".github/delivery-approvers.json"],
      merger: "new-user",
      addedDelegate: "new-user",
      passed: false,
    },
    {
      name: "a delivery output receipt for the wrong paths",
      paths: [output, "src/hidden.ts"],
      receiptPaths: [output],
      passed: false,
    },
  ])("checks $name on first-parent history", async ({ passed, ...options }) => {
    const result = await history(options)(target);
    expect(result?.trust).toEqual({ passed, sha: target });
    expect(result?.ownerOnly.passed).toBe(passed);
    if (!passed) expect(result?.reason).toContain(target.slice(0, 12));
  });

  it("marks an unavailable verified Git read as retryable while the Host gate stays closed", async () => {
    let unavailable = true;
    const read = history({ paths: [settings], historyUnavailable: () => unavailable });
    expect(await read(target)).toMatchObject({
      commit: target,
      retryable: true,
      trust: { passed: false },
      verdict: { passed: false },
      ownerOnly: { passed: false },
    });
    unavailable = false;
    expect(await read(target)).toMatchObject({ trust: { passed: true } });
  });

  it.each([
    { name: "a deploy command", before: {}, after: { deploy: "false" } },
    { name: "the protected recipe files", before: { files: ["ship.sh"] }, after: { files: [] } },
    { name: "a newly configured recipe", before: { absent: true }, after: {} },
    { name: "a removed recipe", before: {}, after: { absent: true } },
  ])("refuses settings-only changes to $name", async ({ before, after }) => {
    const read = history({
      paths: [settings],
      recipeAt: (commit) => (commit === target ? after : before),
    });
    expect(await read(target)).toMatchObject({
      trust: { passed: false, sha: target },
      reason: expect.stringContaining("owner-local recipe approval"),
    });
  });

  it("does not let a repository baseline jump over a recipe change", async () => {
    const read = history({
      paths: [settings],
      configured: intermediate,
      fromIntermediate: true,
      intermediateSettings: true,
      recipeAt: (commit) => ({ deploy: commit === checkpoint ? "true" : "false" }),
    });
    expect(await read(target, intermediate)).toMatchObject({
      trust: { passed: false },
      reason: expect.stringContaining(
        `Commit ${intermediate.slice(0, 12)} changes delivery recipe`,
      ),
    });
  });

  it("parks first delivery with only a repository baseline", async () => {
    const read = history({ paths: [settings], configured: checkpoint, noLocalCheckpoint: true });
    expect(await read(target, checkpoint)).toMatchObject({
      trust: { passed: false, sha: target },
      reason: expect.stringContaining("owner-local recipe approval"),
    });
  });

  const checkoutDigest = "e".repeat(64);

  async function grantAt(github: FactoryGitHub, id = "first"): Promise<StoredDeliveryRecipeGrant> {
    const identity = await readDeliveryRecipeIdentity({ repository, github });
    if (!identity) throw new Error("The fixture must have a recipe.");
    const { repositoryId, branch, revision, recipeDigest } = identity;
    return {
      id,
      approvedAt: now,
      repositoryId,
      repository,
      branch,
      revision,
      recipeDigest,
      primary: here,
      checkoutDigest,
      priorRevisions: [],
    };
  }

  it("verifies raw recipe values and exact input blob modes while ignoring the repository baseline", async () => {
    const fixtures = [
      { files: ["ship.sh"], inputMode: "100644", rawTagOption: "first" },
      { files: ["ship.sh"], inputMode: "100755", rawTagOption: "first" },
      { files: ["ship.sh"], inputMode: "100644", rawTagOption: "second" },
      { files: ["ship.sh"], inputMode: "100644", rawTagOption: "first", inputSha: "a".repeat(40) },
    ];
    const read = (index: number, configured?: string) =>
      readDeliveryRecipeIdentity({
        repository,
        github: historyFixture({ paths: [settings], configured, recipeAt: () => fixtures[index] })
          .github,
      });
    const first = await read(0);
    expect(first?.files).toEqual([{ path: "ship.sh", mode: "100644", sha: "f".repeat(40) }]);
    expect(first?.rawRecipe.tags).toEqual({ rawOption: "first" });
    expect((await read(0, checkpoint))?.recipeDigest).toBe(first?.recipeDigest);
    const other = await Promise.all([1, 2, 3].map((index) => read(index)));
    expect(new Set([first, ...other].map((recipe) => recipe?.recipeDigest))).toHaveProperty(
      "size",
      4,
    );
  });

  it.each([
    { files: ["ship.sh"] },
    { files: ["ship.sh"], inputMode: "120000" },
    { files: ["../ship.sh"], inputMode: "100644" },
    { files: ["SHIP.sh", "ship.sh"], inputMode: "100644" },
  ])("refuses unproved or redirected recipe inputs: %j", async (inputs) => {
    const { github } = historyFixture({ paths: [settings], recipeAt: () => inputs });
    await expect(readDeliveryRecipeIdentity({ github, repository })).rejects.toThrow();
  });

  function grantRuntime(
    { ledger, github, hostGate }: ReturnType<typeof historyFixture>,
    readRecipeGrant: () => Promise<StoredDeliveryRecipeGrant | null>,
    readReleaseEpoch: () => number | null,
  ) {
    let effects = 0;
    const errors: unknown[] = [];
    const runtime = createDeliveryRuntimeRegistry()({
      repository,
      projectId: "project",
      installation: here,
      github,
      state: {
        async read() {
          return structuredClone(ledger);
        },
        async mutate(_id, change) {
          return change(ledger);
        },
      },
      laneEpoch: async (lane) => (lane === "delivery" ? 1 : readReleaseEpoch()),
      readBaseline: async () => null,
      now: () => new Date(now),
      ports: {
        hostGate,
        readRecipeGrant,
        logDir: "/tmp",
        stepTimeoutMs: 1,
        checks: null,
        lifecycle: null,
        deliveryCheckouts: {
          host: {
            path: "/tmp/delivery",
            links: [],
            async prepare() {
              throw new Error("A queued beta must not prepare a checkout.");
            },
            async artifactEvidence() {
              throw new Error("No artifact expected.");
            },
            async tags() {
              throw new Error("No tags expected.");
            },
            async pushTags() {
              throw new Error("No push expected.");
            },
            async blob() {
              throw new Error("No blob read expected.");
            },
            async tag() {
              throw new Error("No tag expected.");
            },
            async commitRecords() {
              throw new Error("No records expected.");
            },
          },
        },
        adapters: {
          host: {
            async run() {
              effects++;
              return null;
            },
          },
        },
        async notify() {},
      },
      onError: (error) => errors.push(error),
    });
    return { runtime, errors, effectCount: () => effects };
  }

  it("queues the accepted first beta at the exact grant head without a repository baseline", async () => {
    const intent = await recordedIntent();
    let head = target;
    let grant: StoredDeliveryRecipeGrant | null = null;
    let releaseEpoch: number | null = null;
    const readRecipeGrant = async () => grant;
    const testHistory = historyFixture({
      paths: ["src/accepted.ts"],
      noLocalCheckpoint: true,
      branchHead: () => head,
      recipeAt: (commit) => ({ deploy: commit === newest ? "false" : "true" }),
      factoryMerge: { intent, readPrimary: async () => here },
      readRecipeGrant,
      readCheckoutDigest: async () => checkoutDigest,
    });
    const { github, ledger } = testHistory;
    const { runtime, errors, effectCount } = grantRuntime(
      testHistory,
      readRecipeGrant,
      () => releaseEpoch,
    );
    await runtime.tick();
    expect(await runtime.owner.executor.list()).toEqual([]);
    grant = await grantAt(github);
    await runtime.tick();
    expect(await runtime.owner.executor.list()).toEqual([]);
    releaseEpoch = 1;
    ledger.runtimeMerges![7]!.settled = false;
    await runtime.tick();
    expect(await runtime.owner.executor.list()).toEqual([]);
    ledger.runtimeMerges![7]!.settled = true;
    await runtime.tick();
    expect(await runtime.owner.executor.list()).toMatchObject([
      { kind: "beta", commit: target, state: "pending", contents: [{ issue: 7, pr: 19 }] },
    ]);
    head = newest;
    await runtime.tick();
    const heldId = (await runtime.owner.executor.list())[0]?.id;
    grant = { ...(await grantAt(github, "replacement")), priorRevisions: [grant.revision] };
    await runtime.tick();
    expect(await runtime.owner.executor.list()).toMatchObject([
      {
        id: heldId,
        state: "pending",
        receipts: {},
      },
    ]);
    expect(errors.map(String)).toEqual([
      expect.stringContaining("No trusted starting commit"),
      expect.stringContaining("default branch recipe changed"),
      expect.stringContaining("selected delivery revision does not match"),
    ]);
    expect(effectCount()).toBe(0);
    runtime.stop();
  });

  it.each([target, newest])(
    "queues a verified merge with recipe approval at %s",
    async (approvedHead) => {
      let head = checkpoint;
      let grant: StoredDeliveryRecipeGrant | null = null;
      const readRecipeGrant = async () => grant;
      const testHistory = historyFixture({
        paths: [settings],
        noLocalCheckpoint: true,
        delivered: checkpoint,
        branchHead: () => head,
        recipeAt: (commit) => ({ deploy: commit === checkpoint ? "true" : "false" }),
        factoryMerge: {
          intent: await recordedIntent(),
          readPrimary: async () => here,
          afterTarget: { paths: ["src/accepted.ts"] },
        },
        readRecipeGrant,
        readCheckoutDigest: async () => checkoutDigest,
      });
      grant = await grantAt(testHistory.github);
      head = approvedHead;
      grant = {
        ...(await grantAt(testHistory.github, "replacement")),
        priorRevisions: [grant.revision],
      };
      head = newest;
      expect(await testHistory.hostGate(target, null, true)).toMatchObject({
        trust: { passed: approvedHead === target },
      });
      testHistory.ledger.runtimeMerges![7]!.settled = false;
      expect(await testHistory.hostGate(newest)).toMatchObject({
        trust: { passed: false },
        reason: expect.stringContaining(newest.slice(0, 12)),
      });
      testHistory.ledger.runtimeMerges![7]!.settled = true;
      expect(await testHistory.hostGate(newest)).toMatchObject({
        trust: { passed: true },
        checkpoint,
      });
      const { runtime, errors, effectCount } = grantRuntime(testHistory, readRecipeGrant, () => 1);
      await runtime.tick();
      expect(
        (await runtime.owner.executor.list()).filter((run) => run.state === "pending"),
      ).toMatchObject([{ kind: "beta", commit: newest, contents: [{ issue: 7, pr: 19 }] }]);
      expect(errors).toEqual([]);
      expect(effectCount()).toBe(0);
      runtime.stop();
    },
  );

  it("does not authorize a code edit through an intermediate recipe file declaration", async () => {
    let head = checkpoint;
    let grant: StoredDeliveryRecipeGrant | null = null;
    const { github, hostGate } = historyFixture({
      paths: [settings],
      noLocalCheckpoint: true,
      delivered: checkpoint,
      fromIntermediate: true,
      intermediatePaths: [settings, "ship.sh"],
      branchHead: () => head,
      recipeAt: (commit) => ({
        deploy: commit === checkpoint ? "true" : "false",
        ...(commit === intermediate && { files: ["ship.sh"], inputMode: "100755" }),
      }),
      factoryMerge: {
        intent: await recordedIntent(),
        readPrimary: async () => here,
        afterTarget: { paths: ["src/accepted.ts"] },
      },
      readRecipeGrant: async () => grant,
      readCheckoutDigest: async () => checkoutDigest,
    });
    grant = await grantAt(github);
    head = newest;
    grant = { ...(await grantAt(github, "replacement")), priorRevisions: [grant.revision] };
    expect(await hostGate(newest)).toMatchObject({
      trust: { passed: false },
      reason: expect.stringContaining(intermediate.slice(0, 12)),
    });
  });

  it.each([
    { name: "an exact script approval", exact: true, passed: true },
    { name: "a later head approving the same script", passed: true },
    { name: "a later head pinning different bytes", differentBlob: true, passed: false },
    { name: "a later head pinning a different mode", differentMode: true, passed: false },
    { name: "a script with an ordinary file edit", extraPath: true, passed: false },
    {
      name: "a script first declared in the edit",
      changepaths: [settings, "ship.sh"],
      lateDeclaration: true,
      passed: false,
    },
    { name: "a script edit before a different grant", olderInterval: true, passed: false },
  ])(
    "checks $name against the reviewed recipe",
    async ({
      exact,
      passed,
      differentBlob,
      differentMode,
      extraPath,
      lateDeclaration,
      olderInterval,
      changepaths,
    }) => {
      let head = checkpoint;
      let grant: StoredDeliveryRecipeGrant | null = null;
      const readRecipeGrant = async () => grant;
      const edit = olderInterval ? intermediate : target;
      const testHistory = historyFixture({
        paths: changepaths ?? (extraPath ? ["ship.sh", "src/unreviewed.ts"] : ["ship.sh"]),
        noLocalCheckpoint: true,
        delivered: checkpoint,
        fromIntermediate: olderInterval,
        intermediatePaths: olderInterval ? ["ship.sh"] : undefined,
        branchHead: () => head,
        recipeAt: (commit) => ({
          files: lateDeclaration && commit === checkpoint ? [] : ["ship.sh"],
          inputMode: differentMode && commit === newest ? "100644" : "100755",
          inputSha:
            commit === checkpoint ||
            (differentBlob && commit === newest) ||
            (olderInterval && commit === target)
              ? "a".repeat(40)
              : "f".repeat(40),
        }),
        factoryMerge: {
          intent: await recordedIntent(),
          readPrimary: async () => here,
          afterTarget: { paths: ["src/accepted.ts"] },
        },
        readRecipeGrant,
        readCheckoutDigest: async () => checkoutDigest,
      });
      grant = await grantAt(testHistory.github);
      head = exact ? target : newest;
      grant = {
        ...(await grantAt(testHistory.github, "replacement")),
        priorRevisions: olderInterval ? [grant.revision, target] : [grant.revision],
      };
      head = newest;
      expect(await testHistory.hostGate(edit, null, true)).toMatchObject({
        trust: { passed: exact === true },
      });
      testHistory.ledger.runtimeMerges![7]!.settled = false;
      expect(await testHistory.hostGate(newest)).toMatchObject({
        trust: { passed: false },
        reason: expect.stringContaining(newest.slice(0, 12)),
      });
      testHistory.ledger.runtimeMerges![7]!.settled = true;
      expect(await testHistory.hostGate(newest)).toMatchObject(
        passed
          ? { trust: { passed: true }, checkpoint }
          : { trust: { passed: false }, reason: expect.stringContaining(edit.slice(0, 12)) },
      );
      const { runtime } = grantRuntime(testHistory, readRecipeGrant, () => 1);
      await runtime.tick();
      const queued = (await runtime.owner.executor.list()).filter((run) => run.state === "pending");
      expect(queued.map(({ commit }) => commit)).toEqual(passed ? [newest] : []);
      runtime.stop();
    },
  );

  it("requires rebaseline of an edited recipe and never restores a superseded recipe from a receipt", async () => {
    let head = target;
    let repoId = 123;
    let localCheckout = checkoutDigest;
    let grant: StoredDeliveryRecipeGrant | null = null;
    const { github, hostGate } = historyFixture({
      paths: [settings],
      delivered: target,
      noLocalCheckpoint: true,
      branchHead: () => head,
      repositoryId: () => repoId,
      recipeAt: (commit) => ({ files: [], deploy: commit === newest ? "false" : "true" }),
      readRecipeGrant: async () => grant,
      readCheckoutDigest: async () => localCheckout,
    });
    grant = await grantAt(github);
    expect(await hostGate(target, null, true)).toMatchObject({ trust: { passed: true } });
    head = newest;
    expect(await hostGate(newest)).toMatchObject({ trust: { passed: false } });
    grant = { ...(await grantAt(github, "replacement")), priorRevisions: [target] };
    expect(await hostGate(newest)).toMatchObject({ trust: { passed: true }, checkpoint: target });
    expect(await hostGate(target, null, true)).toMatchObject({ trust: { passed: false } });
    localCheckout = "f".repeat(64);
    expect(await hostGate(newest)).toMatchObject({ trust: { passed: false } });
    localCheckout = checkoutDigest;
    repoId = 456;
    expect(await hostGate(newest)).toMatchObject({ trust: { passed: false } });
  });

  it.each([undefined, checkpoint])(
    "keeps unreviewed ordinary changes fenced on rebaseline with prior receipt %s",
    async (delivered) => {
      let grant: StoredDeliveryRecipeGrant | null = null;
      let head = checkpoint;
      const { github, hostGate } = historyFixture({
        paths: [settings],
        noLocalCheckpoint: true,
        delivered,
        branchHead: () => head,
        fromIntermediate: true,
        recipeAt: (commit) => ({ files: [], deploy: commit === target ? "false" : "true" }),
        readRecipeGrant: async () => grant,
        readCheckoutDigest: async () => checkoutDigest,
      });
      grant = await grantAt(github);
      head = target;
      grant = { ...(await grantAt(github, "replacement")), priorRevisions: [grant.revision] };
      expect(await hostGate(target)).toMatchObject({
        trust: { passed: false },
        reason: expect.stringContaining(intermediate.slice(0, 12)),
      });
    },
  );

  it("preserves exact historical delivery evidence even after a newer delivery", async () => {
    const read = history({
      paths: [settings],
      delivered: target,
      laterDelivery: true,
      noLocalCheckpoint: true,
    });
    expect(await read(target, newest, true)).toMatchObject({
      checkpoint: target,
      trust: { passed: true },
    });
    expect(await read(target, newest)).toMatchObject({ trust: { passed: false } });
    expect(await read(newest, newest)).toMatchObject({
      checkpoint: newest,
      trust: { passed: true },
    });
  });

  it.each(["missing", "different-checkout"] as const)(
    "rejects a historical receipt with %s execution evidence",
    async (unboundReceipt) => {
      const read = history({
        paths: [settings],
        delivered: target,
        noLocalCheckpoint: true,
        unboundReceipt,
      });
      expect(await read(target, target, true)).toMatchObject({
        trust: { passed: false },
        reason: expect.stringContaining("owner-local recipe approval"),
      });
    },
  );

  it("uses the newer verified delivery checkpoint and disregards repository hints", async () => {
    const newerOwner = history({
      paths: [settings],
      fromIntermediate: true,
      configured: intermediate,
      delivered: checkpoint,
    });
    expect(await newerOwner(target, intermediate)).toMatchObject({
      trust: { passed: false },
    });
    const newerDelivery = history({
      paths: [settings],
      fromIntermediate: true,
      configured: checkpoint,
      delivered: intermediate,
    });
    expect(await newerDelivery(target, checkpoint)).toMatchObject({
      checkpoint: intermediate,
      trust: { passed: true },
    });
    const untrusted = history({
      paths: [settings, "src/hidden.ts"],
      fromIntermediate: true,
      configured: intermediate,
    });
    const blocked = await untrusted(target, intermediate);
    expect(blocked?.trust.passed).toBe(false);
    expect(blocked?.reason).toContain(target.slice(0, 12));
    expect(blocked?.reason).toContain(intermediate.slice(0, 12));
  });

  it("can verify a pinned historical owner recipe without moving the delivery checkpoint", async () => {
    const read = history({ paths: [settings], configured: checkpoint, delivered: target });
    expect(await read(checkpoint, checkpoint)).toMatchObject({ trust: { passed: false } });
    expect(await read(checkpoint, checkpoint, true)).toMatchObject({
      trust: { passed: true, sha: checkpoint },
      checkpoint,
    });
    expect(await read(intermediate, checkpoint, true)).toMatchObject({ trust: { passed: false } });
    expect(await read(target, checkpoint, true)).toMatchObject({ checkpoint: target });
  });
});
