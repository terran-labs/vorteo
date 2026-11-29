import { createHash } from "node:crypto";
import { matchesGlob } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { FactoryConfigV1Schema, type DeliveryRecipeGrant } from "@getpaseo/server/factory-lean";
import { z } from "zod";
import { OWNER_ONLY_FILES, type FactoryGitHub } from "../project/claims.js";
import { DELEGATES_FILE, readTrustedAccounts } from "../project/trust.js";
import {
  DeliveryRecipeSourceUnavailable,
  readDeliveryRecipeBranch,
  readDeliveryRecipeIdentity,
  type StoredDeliveryRecipeGrant,
} from "./delivery-recipe-identity.js";
import type { HostGateRecord } from "./delivery/executor.js";
import type { IssueLedger } from "./issue-state.js";
import { createMergeGate, type MergeEvidence, type MergeIntent } from "./merge-gate.js";
import {
  isSecurityReviewApproved,
  proveCleanRebase,
  type CleanRebaseProof,
  type ReviewGitObjects,
  type ReviewLaunchEvidence,
  type SecurityReviewBinding,
  type SecurityReviewEvidence,
} from "./review-evidence.js";
import type { DeliveryReceipt, LeanStateStore, RunnerRef } from "./types.js";

const oid = z.string().regex(/^[0-9a-f]{40}$/u);
const object = z.object({ sha: oid });
const branch = z.object({ ref: z.string(), object });
const repositoryInfo = z.object({ full_name: z.string(), default_branch: z.string().min(1) });
const commitInfo = object.extend({ tree: object, parents: z.array(object) });
const repo = z.object({ full_name: z.string() });
const mergedPull = z.object({
  number: z.number().int().positive(),
  merged: z.literal(true),
  merged_at: z.iso.datetime({ offset: true }),
  merge_commit_sha: oid,
  changed_files: z.number().int().positive(),
  head: z.object({ sha: oid, ref: z.string(), repo }),
  base: z.object({ ref: z.string(), repo }),
});
const changedFile = z.object({
  filename: z.string().min(1),
  previous_filename: z.string().min(1).optional(),
  status: z.string(),
});
const comparison = z.object({
  status: z.literal("ahead"),
  merge_base_commit: object,
  files: z.array(changedFile),
});
const treeEntries = object.extend({
  truncated: z.literal(false),
  tree: z.array(object.extend({ path: z.string(), mode: z.string(), type: z.string() })),
});
const blobContents = object.extend({ encoding: z.literal("base64"), content: z.string() });
const configPath = ".github/vorteo-factory.json";
const config = FactoryConfigV1Schema.extend({
  version: z.literal(1),
  scratch: z.boolean().optional(),
  providers: z
    .object({
      builder: z.string().min(1).optional(),
      reviewer: z.string().min(1).optional(),
      acceptance: z.string().min(1).optional(),
    })
    .optional(),
  checks: z.array(z.string().min(1)).optional(),
  releaseRecipeFiles: z.array(z.string().min(1)).optional(),
  review: z.object({ allowSameAccount: z.boolean().optional() }).optional(),
});
const settingsSchemas = new Map<string, z.ZodType>([
  [configPath, config],
  [
    ".github/factory.json",
    z.strictObject({
      version: z.literal(1),
      triage: z.string().min(1).optional(),
      releases: z.string().min(1).optional(),
    }),
  ],
  [DELEGATES_FILE, z.object({ approvers: z.array(z.string().min(1)) })],
]);
const settingsPull = z.object({
  number: z.number().int().positive(),
  merged: z.boolean(),
  merge_commit_sha: oid.nullable(),
  merged_by: z.object({ login: z.string().min(1) }).nullable(),
  base: z.object({ ref: z.string(), repo }),
});
const associatedPulls = z.array(
  z.object({
    number: z.number().int().positive(),
    merge_commit_sha: oid.nullable(),
  }),
);
const protectedFiles = new Set([...OWNER_ONLY_FILES, configPath]);
const historyLimit = 256;
type Commit = z.infer<typeof commitInfo>;
type RecipeIdentity = NonNullable<Awaited<ReturnType<typeof readDeliveryRecipeIdentity>>>;
type RecipeApproval = "exact" | { scripts?: RecipeIdentity["files"] };

export interface DeliveryHostGateRecord extends HostGateRecord {
  reason?: string;
  /** First-parent checkpoint used for a passing result. */
  checkpoint?: string;
  grantId?: string;
}

export type ReadDeliveryHostGate = (
  commit: string,
  /** Kept for the runtime's repository hint. It cannot authorize a checkpoint. */
  configuredBaseline?: string | null,
  historicalRecipe?: boolean,
) => Promise<DeliveryHostGateRecord | null>;

interface DeliveryLedger extends IssueLedger {
  mergeIntents?: Record<string, MergeIntent>;
  runtimeMerges?: Record<string, { head: string; mergeSha: string; settled: boolean }>;
  runtimeSecurityReviews?: Record<
    string,
    { binding: SecurityReviewBinding; evidence: SecurityReviewEvidence | null }
  >;
}

export interface DeliveryHostPolicy {
  sensitivePaths: readonly string[];
  releaseRecipeFiles: readonly string[];
  allowSameAccount: boolean;
}

export interface DeliveryHostGateOptions {
  projectId: string;
  repository: string;
  state: LeanStateStore;
  /** The shared authenticated, budgeted GitHub client for this installation. */
  github: FactoryGitHub;
  /** Resolve the currently authorized native primary from the live owner policy. */
  readPrimary?(): Promise<string | null>;
  readRecipeGrant?(): Promise<StoredDeliveryRecipeGrant | null>;
  readCheckoutDigest?(): Promise<string | null>;
  /** Override only with an authenticated policy reader pinned to the named commit. */
  readPolicy?(commit: string): Promise<DeliveryHostPolicy | null>;
  /** Explicitly trusted installed commit for a project with no successful delivery receipt. */
  initialDeliveredCommit?: string;
  /** Needed for a rebased approval. Use only the daemon's verified object database for this repo. */
  reviewObjects?(proof: CleanRebaseProof): Promise<ReviewGitObjects | null>;
}

function verifiedRecipeCommit(
  ledger: Pick<DeliveryLedger, "delivery">,
  receipt: DeliveryReceipt,
): string | null {
  if (
    receipt.outcome !== "delivered" ||
    receipt.commits.length !== 1 ||
    !receipt.verification.trim() ||
    !Number.isFinite(Date.parse(receipt.verifiedAt))
  )
    return null;
  const commit = oid.safeParse(receipt.commits[0]).data;
  const run = ledger.delivery.runs?.[receipt.jobId];
  if (
    !commit ||
    run?.id !== receipt.jobId ||
    run.state !== "delivered" ||
    run.commit !== commit ||
    run.receipts.verify?.status !== "succeeded"
  )
    return null;
  // Older receipts can name an accepted commit while the process ran in a newer checkout.
  const host = run.receipts["prepare:host"];
  const container = run.receipts["prepare:container"];
  if (
    host?.status !== "succeeded" ||
    host.detail !== commit ||
    (container?.detail && container.detail !== commit)
  )
    return null;
  return commit;
}

export function deliveryCheckpoint(
  ledger: Pick<DeliveryLedger, "delivery">,
  installed: string | undefined,
  historical: string | null,
): string | undefined {
  const recipes = ledger.delivery.receipts.map((receipt) => verifiedRecipeCommit(ledger, receipt));
  if (historical && (installed === historical || recipes.includes(historical))) return historical;
  return recipes.findLast(Boolean) ?? installed;
}

function recipeInputs(settings: z.infer<typeof config> | null) {
  const release = settings?.release ? { ...settings.release } : null;
  if (release) delete release.baselineCommit;
  return { release, paths: [...(settings?.releaseRecipeFiles ?? [])].sort() };
}

function sameRunner(left: RunnerRef, right: RunnerRef): boolean {
  return (
    left.agentId === right.agentId &&
    left.role === right.role &&
    left.serverId === right.serverId &&
    left.providerType === right.providerType &&
    left.account === right.account &&
    left.accountDefinition === right.accountDefinition &&
    left.openedAt === right.openedAt &&
    left.attempt === right.attempt
  );
}

function pathsOf(files: z.infer<typeof changedFile>[]): string[] | null {
  if (
    new Set(files.map((file) => file.filename)).size !== files.length ||
    files.some((file) => file.status === "renamed" && !file.previous_filename)
  )
    return null;
  return [
    ...new Set(
      files.flatMap(({ filename, previous_filename }) =>
        previous_filename ? [filename, previous_filename] : [filename],
      ),
    ),
  ];
}

function matchingSelection(
  selection: ReviewLaunchEvidence,
  issue: number,
  head: string,
  lead: RunnerRef,
  reviewer: RunnerRef,
  allowSameAccount: boolean,
): boolean {
  return (
    selection.issue === issue &&
    selection.headSha === head &&
    selection.builderAgentId === lead.agentId &&
    selection.builderAccount === lead.account &&
    selection.builderAccountDefinition === lead.accountDefinition &&
    selection.reviewerAgentId === reviewer.agentId &&
    selection.reviewerAccount === reviewer.account &&
    selection.reviewerAccountDefinition === reviewer.accountDefinition &&
    selection.daemonCreated === true &&
    selection.clean === true &&
    selection.nonChild === true &&
    selection.freshSession === true &&
    Number.isFinite(Date.parse(selection.at)) &&
    (lead.accountDefinition === reviewer.accountDefinition
      ? allowSameAccount && selection.mode === "same-account"
      : selection.mode === "different-account")
  );
}

function exactLocalReview(ledger: DeliveryLedger, intent: MergeIntent, policy: DeliveryHostPolicy) {
  const { issue, approval } = intent;
  const { lead, reviewer, verdict, acceptance, acceptanceSession, reviewAccountSelection } =
    approval;
  const head = approval.rebaseProof?.prior.headSha ?? intent.headSha;
  if (
    !lead ||
    !reviewer ||
    !verdict ||
    !acceptance ||
    !acceptanceSession ||
    !reviewAccountSelection
  )
    return null;

  const isBoundVerdict = (candidate: typeof verdict | undefined) =>
    candidate?.source === "local-runner" &&
    candidate.approved === true &&
    candidate.sha === head &&
    sameRunner(candidate.reviewer, reviewer);
  if (
    reviewer.providerType !== "claude" ||
    ![verdict, ledger.localVerdicts?.[issue]].every(isBoundVerdict)
  )
    return null;
  const allBound = [lead, reviewer, acceptanceSession].every((runner) => {
    const saved = ledger.runners[runner.agentId];
    return saved?.issue === issue && runner.serverId === null && sameRunner(saved, runner);
  });
  const recorded: RunnerRef & { reviewAccountSelection?: ReviewLaunchEvidence } =
    ledger.runners[reviewer.agentId];
  if (
    !allBound ||
    !isDeepStrictEqual(reviewAccountSelection, recorded.reviewAccountSelection) ||
    !matchingSelection(
      reviewAccountSelection,
      issue,
      head,
      lead,
      reviewer,
      policy.allowSameAccount,
    ) ||
    !ledger.acceptances[issue]?.some((entry) => isDeepStrictEqual(entry, acceptance))
  )
    return null;
  return {
    lead,
    reviewer,
    acceptanceSession,
    acceptedAt: Date.parse(acceptance.at),
    selectedAt: Date.parse(reviewAccountSelection.at),
  };
}

function settledIntent(
  ledger: DeliveryLedger,
  landed: z.infer<typeof commitInfo>,
): MergeIntent | null {
  const records = Object.entries(ledger.runtimeMerges ?? {}).filter(
    ([, saved]) => saved.settled === true && saved.mergeSha === landed.sha,
  );
  if (records.length !== 1 || landed.parents.length > 2) return null;
  const [[issueKey, saved]] = records;
  const issue = Number(issueKey);
  if (!Number.isSafeInteger(issue) || issue < 1 || !oid.safeParse(saved.head).success) return null;
  const intents = Object.values(ledger.mergeIntents ?? {}).filter(
    (intent) => intent.issue === issue && intent.headSha === saved.head,
  );
  if (intents.length !== 1) return null;
  const [intent] = intents;
  const intentKey = JSON.stringify([issue, intent.number, intent.headSha]);
  if (
    !Number.isSafeInteger(intent.number) ||
    intent.number < 1 ||
    ledger.mergeIntents?.[intentKey] !== intent ||
    (landed.parents.length === 2 && landed.parents[1].sha !== intent.headSha)
  )
    return null;
  return intent;
}

function securityPassed(
  ledger: DeliveryLedger,
  intent: MergeIntent,
  policy: DeliveryHostPolicy,
  local: NonNullable<ReturnType<typeof exactLocalReview>>,
  paths: string[],
  mergedBefore: number,
): boolean {
  const sensitivePaths = paths.filter((file) =>
    policy.sensitivePaths.some((pattern) => matchesGlob(file, pattern)),
  );
  if (!sensitivePaths.length) return true;
  const security = ledger.runtimeSecurityReviews?.[intent.issue];
  return Boolean(
    security &&
    Date.parse(security.evidence?.reviewedAt ?? "") < mergedBefore &&
    security.binding.runner.agentId !== local.acceptanceSession.agentId &&
    (security.binding.selection.mode !== "same-account" || policy.allowSameAccount) &&
    isSecurityReviewApproved(security.evidence, {
      issue: intent.issue,
      headSha: intent.headSha,
      sensitivePaths,
      builder: local.lead,
      primaryReviewer: local.reviewer,
      binding: security.binding,
    }),
  );
}

/** Reuse the merge gate's approval rules with the historical evidence and no write ports. */
async function validatedIntent(
  intent: MergeIntent,
  evidence: Extract<MergeEvidence, { kind: "merged" }>,
  primary: string | null,
) {
  if (intent.hostGate && (!primary || intent.hostGate.primary !== primary)) return false;
  const result = await createMergeGate({
    here: primary ?? "",
    read: async () => evidence,
    currentMergeEpoch: async () => 1,
    fenceMerge: async () => true,
    readIntent: async (target) =>
      target.issue === intent.issue &&
      target.number === intent.number &&
      target.headSha === intent.headSha
        ? intent
        : null,
    recordIntent: async () => {
      throw new Error("The delivery gate cannot record a merge intent.");
    },
    submit: async () => {
      throw new Error("The delivery gate cannot submit a merge.");
    },
    complete: async () => ({ done: true }),
  }).recoverMerged(intent.issue, evidence.pull);
  return "mergeSha" in result && result.mergeSha === evidence.mergeSha;
}

export function createLeanDeliveryHostGate(options: DeliveryHostGateOptions): ReadDeliveryHostGate {
  const { state, projectId, repository, github } = options;
  if (!/^[a-z\d][a-z\d-]*\/[a-z\d_.-]+$/iu.test(repository))
    throw new Error("Delivery requires a valid GitHub repository.");
  const sameRepository = (name: string) => name.toLowerCase() === repository.toLowerCase();
  class HistoryUnavailable extends Error {}
  class RecipeApprovalRequired extends Error {}

  function evidenceRefused(error: unknown): false {
    if (error instanceof HistoryUnavailable || error instanceof RecipeApprovalRequired) throw error;
    return false;
  }

  async function get<T>(path: string, schema: z.ZodType<T>): Promise<T> {
    const route = `repos/${repository}` + (path ? `/${path}` : "");
    const response = await github.rest("GET", route).catch((cause: unknown) => {
      throw new HistoryUnavailable("GitHub could not read the delivery history.", { cause });
    });
    if (response.status !== 200)
      throw new HistoryUnavailable("GitHub could not verify the delivery history.");
    return schema.parse(response.body);
  }

  async function defaultBranch() {
    const info = await get("", repositoryInfo);
    if (!sameRepository(info.full_name)) throw new Error("The delivery repository changed.");
    const name = info.default_branch;
    const ref = await get(
      `git/ref/heads/${name.split("/").map(encodeURIComponent).join("/")}`,
      branch,
    );
    if (ref.ref !== `refs/heads/${name}`) throw new Error("The delivery branch changed.");
    return { name, head: ref.object.sha };
  }

  async function readCommit(sha: string) {
    const result = await get(`git/commits/${sha}`, commitInfo);
    if (result.sha !== sha) throw new Error("GitHub returned the wrong commit.");
    return result;
  }

  async function treeEntry(treeOid: string, path: string) {
    const tree = await get(`git/trees/${treeOid}`, treeEntries);
    const matches = tree.tree.filter((candidate) => candidate.path === path);
    if (tree.sha !== treeOid || matches.length > 1)
      throw new Error("GitHub returned ambiguous delivery settings.");
    return matches[0] ?? null;
  }

  async function readSettingsBlob(commit: Commit, path: string) {
    const directory = await treeEntry(commit.tree.sha, ".github");
    if (!directory) return null;
    if (directory.type !== "tree" || directory.mode !== "040000")
      throw new Error("The .github path is not a directory.");
    const file = await treeEntry(directory.sha, path.slice(".github/".length));
    if (!file) return null;
    if (file.type !== "blob" || file.mode !== "100644")
      throw new Error("Delivery settings must be regular files.");
    const blob = await get(`git/blobs/${file.sha}`, blobContents);
    const bytes = Buffer.from(blob.content, "base64");
    const actual = createHash("sha1").update(`blob ${bytes.length}\0`).update(bytes).digest("hex");
    if (blob.sha !== file.sha || actual !== file.sha)
      throw new Error("GitHub returned different delivery settings bytes.");
    return blob;
  }

  async function readSettings<T>(commit: Commit, path: string, schema: z.ZodType<T>) {
    const blob = await readSettingsBlob(commit, path);
    return blob
      ? schema.parse(JSON.parse(Buffer.from(blob.content, "base64").toString("utf8")))
      : null;
  }

  function canonicalSettings(commit: Commit) {
    return readSettings(commit, configPath, config);
  }

  async function readPolicy(commit: string): Promise<DeliveryHostPolicy | null> {
    if (options.readPolicy) return options.readPolicy(commit);
    const policy = await canonicalSettings(await readCommit(commit));
    if (!policy) return null;
    return {
      sensitivePaths: policy.sensitivePaths ?? [],
      releaseRecipeFiles: policy.releaseRecipeFiles ?? [],
      allowSameAccount: policy.review?.allowSameAccount === true,
    };
  }

  async function pullPaths(pull: z.infer<typeof mergedPull>) {
    if (pull.changed_files >= 3000) return null; // GitHub truncates the pull files endpoint at 3000.
    const files: z.infer<typeof changedFile>[] = [];
    for (let page = 1; files.length < pull.changed_files; page++) {
      const rows = await get(
        `pulls/${pull.number}/files?per_page=100&page=${page}`,
        z.array(changedFile),
      );
      if (rows.length !== Math.min(100, pull.changed_files - files.length)) return null;
      files.push(...rows);
    }
    return pathsOf(files);
  }

  async function boundPull(
    intent: MergeIntent,
    landed: z.infer<typeof commitInfo>,
    baseBranch: string,
  ) {
    const [pull, reviewed] = await Promise.all([
      get(`pulls/${intent.number}`, mergedPull),
      readCommit(intent.headSha),
    ]);
    if (
      pull.number !== intent.number ||
      pull.merge_commit_sha !== landed.sha ||
      pull.head.sha !== intent.headSha ||
      pull.head.ref !== `factory/issue-${intent.issue}` ||
      pull.base.ref !== baseBranch ||
      !sameRepository(pull.head.repo.full_name) ||
      !sameRepository(pull.base.repo.full_name) ||
      reviewed.tree.sha !== landed.tree.sha
    )
      return null;
    return pull;
  }

  async function verifyRebase(intent: MergeIntent, firstParent: string, landedTree: string) {
    const proof = intent.approval.rebaseProof;
    if (!proof) return true;
    if (proof.current.baseSha !== firstParent || proof.resultingTree !== landedTree) return false;
    const objects = await options.reviewObjects?.(proof);
    if (!objects) return false;
    const result = await proveCleanRebase(objects, proof.prior, proof.current);
    return result.proved && isDeepStrictEqual(result.proof, proof);
  }

  async function changedPaths(pull: z.infer<typeof mergedPull>, firstParent: string) {
    const [landedPaths, files] = await Promise.all([
      firstParentPaths(firstParent, pull.head.sha),
      pullPaths(pull),
    ]);
    // The identical trees and verified ancestor make this range the landed first-parent delta.
    return landedPaths && files ? [...new Set([...files, ...landedPaths])].sort() : null;
  }

  async function firstParentPaths(parent: string, sha: string): Promise<string[] | null> {
    const diff = await get(`compare/${parent}...${sha}?per_page=1`, comparison);
    if (diff.merge_base_commit.sha !== parent || diff.files.length >= 300) return null;
    const paths = pathsOf(diff.files);
    return paths?.length ? paths.sort() : null;
  }

  async function settingsMergedByTrustedAccount(
    ledger: DeliveryLedger,
    landed: Commit,
    parent: Commit,
    baseBranch: string,
  ) {
    const pulls = await get(`commits/${landed.sha}/pulls?per_page=100`, associatedPulls);
    const matches = pulls.filter((entry) => entry.merge_commit_sha === landed.sha);
    if (pulls.length >= 100 || matches.length !== 1) return false;
    const [{ number }] = matches;
    if (Object.values(ledger.mergeIntents ?? {}).some((intent) => intent.number === number))
      return false;
    const pull = await get(`pulls/${number}`, settingsPull);
    if (
      pull.number !== number ||
      !pull.merged ||
      pull.merge_commit_sha !== landed.sha ||
      !pull.merged_by ||
      pull.base.ref !== baseBranch ||
      !sameRepository(pull.base.repo.full_name)
    )
      return false;

    // The result may change the delegate list. The merger must have been trusted by its parent.
    const scoped: FactoryGitHub = {
      async rest(method, route, body) {
        if (method === "GET" && route === `repos/${repository}/contents/${DELEGATES_FILE}`) {
          const blob = await readSettingsBlob(parent, DELEGATES_FILE);
          return blob ? { status: 200, body: blob } : { status: 404, body: null };
        }
        return github.rest(method, route, body);
      },
    };
    const trusted = await readTrustedAccounts(scoped, repository);
    // GitHub vouches for the account. A shared owner credential cannot identify its human operator.
    return trusted(pull.merged_by.login);
  }

  async function ownerSettings(
    ledger: DeliveryLedger,
    landed: Commit,
    parent: Commit,
    baseBranch: string,
    paths: string[],
  ) {
    if (!paths.every((file) => settingsSchemas.has(file))) return false;
    if (Object.values(ledger.runtimeMerges ?? {}).some((entry) => entry.mergeSha === landed.sha))
      return false;
    const [before, after] = await Promise.all([
      canonicalSettings(parent),
      canonicalSettings(landed),
    ]);
    if (!isDeepStrictEqual(recipeInputs(before), recipeInputs(after))) {
      throw new RecipeApprovalRequired(
        `Commit ${landed.sha.slice(0, 12)} changes delivery recipe inputs and needs owner-local recipe approval.`,
      );
    }
    const recipePaths = new Set([
      ...(before?.releaseRecipeFiles ?? []),
      ...(after?.releaseRecipeFiles ?? []),
    ]);
    if (paths.some((file) => recipePaths.has(file))) return false;
    for (const file of paths) {
      const schema = settingsSchemas.get(file);
      if (!schema || (await readSettings(landed, file, schema)) === null) return false;
    }
    return settingsMergedByTrustedAccount(ledger, landed, parent, baseBranch);
  }

  async function deliveryRecord(
    ledger: DeliveryLedger,
    landed: Commit,
    parent: Commit,
    paths: string[],
  ) {
    const matching = ledger.delivery.receipts.filter(
      (entry) => entry.outcome === "delivered" && entry.records?.commit === landed.sha,
    );
    if (matching.length !== 1 || landed.parents.length !== 1) return false;
    const [receipt] = matching;
    const record = receipt.records;
    const deployed = oid.safeParse(receipt.commits[0]);
    if (
      !record ||
      record.parent !== parent.sha ||
      !receipt.verification.trim() ||
      !Number.isFinite(Date.parse(receipt.verifiedAt)) ||
      receipt.commits.length !== 1 ||
      !deployed.success ||
      !isDeepStrictEqual([...record.paths].sort(), paths)
    )
      return false;
    const [policy, executed] = await Promise.all([
      canonicalSettings(parent),
      canonicalSettings(await readCommit(deployed.data)),
    ]);
    const protectedPaths = new Set(
      [...(policy?.releaseRecipeFiles ?? []), ...(executed?.releaseRecipeFiles ?? [])].map((file) =>
        file.toLowerCase(),
      ),
    );
    const declared = new Set(executed?.release?.records ?? []);
    return paths.every(
      (file) =>
        declared.has(file) &&
        !file.toLowerCase().startsWith(".github/") &&
        !protectedPaths.has(file.toLowerCase()),
    );
  }

  async function recipeOnlyRebaseline(landed: Commit, parent: Commit, paths: string[]) {
    const raw = z.record(z.string(), z.json());
    const [before, after] = await Promise.all([
      readSettings(parent, configPath, raw),
      readSettings(landed, configPath, raw),
    ]);
    if (!after) return false;
    const declarations = z.array(z.string()).optional();
    const declared = new Set(declarations.parse(after.releaseRecipeFiles) ?? []);
    const { release: oldRelease, releaseRecipeFiles: oldFiles, ...previousSettings } = before ?? {};
    const { release: nextRelease, releaseRecipeFiles: nextFiles, ...nextSettings } = after;
    return (
      isDeepStrictEqual(previousSettings, nextSettings) &&
      paths.every((path) => path === configPath || declared.has(path)) &&
      (!isDeepStrictEqual(oldRelease, nextRelease) ||
        !isDeepStrictEqual(oldFiles, nextFiles) ||
        paths.some((path) => declared.has(path)))
    );
  }

  async function historicalScriptEdit(
    landed: Commit,
    parent: Commit,
    paths: string[],
    approvedFiles: RecipeIdentity["files"],
  ) {
    const approved = new Map(approvedFiles.map((file) => [file.path, file]));
    if (
      paths.some((path) => {
        const folded = path.toLowerCase();
        return (
          protectedFiles.has(folded) ||
          folded.startsWith(".github/workflows/") ||
          approved.get(path)?.mode !== "100755"
        );
      })
    )
      return false;
    const [before, after] = await Promise.all([
      readDeliveryRecipeIdentity({ ...source, commit: parent.sha }),
      readDeliveryRecipeIdentity({ ...source, commit: landed.sha }),
    ]);
    return Boolean(
      before &&
      after &&
      paths.every(
        (path) =>
          before.files.some((file) => file.path === path && file.mode === "100755") &&
          isDeepStrictEqual(
            after.files.find((file) => file.path === path),
            approved.get(path),
          ),
      ),
    );
  }

  async function acceptedCommit(
    ledger: DeliveryLedger,
    landed: Commit,
    baseBranch: string,
    recipeApproval?: RecipeApproval,
  ) {
    // A malformed recorded Factory merge must fail its approval gate rather than use an exception.
    if (Object.values(ledger.runtimeMerges ?? {}).some((entry) => entry.mergeSha === landed.sha))
      return checkMerge(ledger, landed, baseBranch);
    const parentSha = landed.parents[0]?.sha;
    if (!parentSha || landed.parents.length > 2) return false;
    const paths = await firstParentPaths(parentSha, landed.sha);
    if (!paths) return false;
    const parent = await readCommit(parentSha);
    const historical = typeof recipeApproval === "object" ? recipeApproval : undefined;
    const approvedRecipeEdit =
      recipeApproval === "exact" || (historical && paths.length === 1 && paths[0] === configPath);
    if (approvedRecipeEdit && (await recipeOnlyRebaseline(landed, parent, paths))) return true;
    if (
      historical?.scripts &&
      (await historicalScriptEdit(landed, parent, paths, historical.scripts))
    )
      return true;
    if (paths.every((file) => settingsSchemas.has(file)))
      return ownerSettings(ledger, landed, parent, baseBranch, paths);
    return deliveryRecord(ledger, landed, parent, paths);
  }

  async function deliveryRange(head: string, checkpoint: string) {
    const history: Commit[] = [];
    let next = head;
    for (let count = 0; count <= historyLimit; count++) {
      if (next === checkpoint) return history;
      if (count === historyLimit) break;
      const current = await readCommit(next);
      const parent = current.parents[0]?.sha;
      if (!parent) break;
      history.push(current);
      next = parent;
    }
    return null;
  }

  async function checkMerge(
    ledger: DeliveryLedger,
    landed: z.infer<typeof commitInfo>,
    baseBranch: string,
  ): Promise<boolean> {
    const firstParent = landed.parents[0]?.sha;
    const intent = settledIntent(ledger, landed);
    if (!intent || !firstParent) return false;
    const [policy, pull] = await Promise.all([
      readPolicy(firstParent),
      boundPull(intent, landed, baseBranch),
    ]);
    if (!pull || !policy) return false;
    const local = exactLocalReview(ledger, intent, policy);
    // GitHub omits sub-second precision on merge timestamps.
    const mergedBefore = Date.parse(pull.merged_at) + 1000;
    if (
      !local ||
      ![
        Date.parse(local.acceptanceSession.openedAt),
        Date.parse(local.reviewer.openedAt),
        local.selectedAt,
      ].every((start) => start <= local.acceptedAt && local.acceptedAt < mergedBefore)
    )
      return false;
    const primary = intent.hostGate ? ((await options.readPrimary?.()) ?? null) : null;
    const approved = await validatedIntent(
      intent,
      {
        kind: "merged",
        mergeSha: landed.sha,
        pull: {
          number: intent.number,
          headSha: intent.headSha,
          checks: "pending",
          sameRepo: true,
          targetsDefaultBranch: true,
          branch: pull.head.ref,
        },
      },
      primary,
    );
    if (!approved || !(await verifyRebase(intent, firstParent, landed.tree.sha))) return false;
    const paths = await changedPaths(pull, firstParent);
    if (
      !paths ||
      paths.some(
        (file) =>
          protectedFiles.has(file) ||
          file.startsWith(".github/workflows/") ||
          policy.releaseRecipeFiles.includes(file),
      )
    )
      return false;
    return securityPassed(ledger, intent, policy, local, paths, mergedBefore);
  }

  const installed = oid.safeParse(options.initialDeliveredCommit).data;
  const source = { github, repository };

  async function grantAuthority(grant: StoredDeliveryRecipeGrant, commit: string) {
    const current = await readDeliveryRecipeIdentity(source);
    if (!current || !matchesGrant(grant, current))
      throw new RecipeApprovalRequired(
        "The default branch recipe changed. Review it for owner-local approval.",
      );
    if (!(await localGrantMatches(grant)))
      throw new RecipeApprovalRequired(
        "The owner recipe approval does not match this primary or private checkout.",
      );
    const target =
      commit === current.revision
        ? current
        : await readDeliveryRecipeIdentity({ ...source, commit });
    if (!target || !matchesGrant(grant, target))
      throw new RecipeApprovalRequired(
        "The selected delivery revision does not match the current owner recipe approval.",
      );
    const reviewed =
      [current, target].find(({ revision }) => revision === grant.revision) ??
      (await readDeliveryRecipeIdentity({ ...source, commit: grant.revision }));
    if (!reviewed || !matchesGrant(grant, reviewed))
      throw new RecipeApprovalRequired(
        "The owner recipe approval does not match its reviewed revision.",
      );
    const throughGrant = await deliveryRange(current.revision, grant.revision);
    if (!throughGrant)
      throw new RecipeApprovalRequired(
        "The owner recipe approval is outside the default branch's verified history.",
      );
    const anchor = grant.priorRevisions[0] ?? grant.revision;
    const lineage = await deliveryRange(grant.revision, anchor);
    const positions = new Map(lineage?.map((item, index) => [item.sha, index]));
    if (
      !lineage ||
      grant.priorRevisions.slice(1).some((revision, index) => {
        const previous = grant.priorRevisions[index]!;
        return (
          (positions.get(revision) ?? -1) >= (positions.get(previous) ?? lineage.length) ||
          !positions.has(revision)
        );
      })
    )
      throw new RecipeApprovalRequired(
        "The owner recipe approvals are outside verified first-parent history.",
      );
    return { current, reviewed, throughGrant };
  }

  function matchesGrant(grant: DeliveryRecipeGrant, recipe: RecipeIdentity) {
    return (
      grant.repository === recipe.repository &&
      grant.repositoryId === recipe.repositoryId &&
      grant.branch === recipe.branch &&
      grant.recipeDigest === recipe.recipeDigest
    );
  }

  async function localGrantMatches(grant: DeliveryRecipeGrant) {
    const [primary, checkoutDigest] = await Promise.all([
      options.readPrimary?.(),
      options.readCheckoutDigest?.(),
    ]);
    return primary === grant.primary && checkoutDigest === grant.checkoutDigest;
  }

  async function grantedHistory(
    ledger: DeliveryLedger,
    grant: StoredDeliveryRecipeGrant,
    commit: string,
    historical: boolean,
  ) {
    const { current, reviewed, throughGrant } = await grantAuthority(grant, commit);
    const exactReceipt = historical && deliveryCheckpoint(ledger, installed, commit) === commit;
    const afterGrant =
      commit === grant.revision || throughGrant.some((item) => item.sha === commit);
    if (!afterGrant && !exactReceipt)
      throw new RecipeApprovalRequired(
        "Choose a delivery revision covered by the current owner recipe approval.",
      );
    const checkpoint = exactReceipt
      ? commit
      : (deliveryCheckpoint(ledger, installed, null) ?? grant.priorRevisions[0] ?? grant.revision);
    const history = await deliveryRange(current.revision, checkpoint);
    if (!history)
      throw new RecipeApprovalRequired(
        "The verified delivery checkpoint is outside default branch history.",
      );
    const target = history.findIndex((item) => item.sha === commit);
    if (target < 0 && commit !== checkpoint)
      throw new RecipeApprovalRequired(
        "The selected revision predates the verified delivery checkpoint.",
      );
    const batch = target < 0 ? [] : history.slice(target);
    if (commit === checkpoint && installed !== commit) batch.push(await readCommit(commit));
    return { batch, checkpoint, current, reviewed };
  }

  async function checkGranted(
    ledger: DeliveryLedger,
    grant: StoredDeliveryRecipeGrant,
    commit: string,
    historical: boolean,
  ) {
    const { batch, checkpoint, current, reviewed } = await grantedHistory(
      ledger,
      grant,
      commit,
      historical,
    );
    const approvedRevisions = new Set([...grant.priorRevisions, grant.revision]);
    let enclosingApproval: string | undefined;
    for (const landed of batch) {
      const exact = approvedRevisions.has(landed.sha);
      const scripts = enclosingApproval === grant.revision ? reviewed.files : undefined;
      const historicalApproval = enclosingApproval ? { scripts } : undefined;
      const recipeApproval = exact ? "exact" : historicalApproval;
      if (
        !(await acceptedCommit(ledger, landed, current.branch, recipeApproval).catch(
          evidenceRefused,
        ))
      ) {
        throw new RecipeApprovalRequired(
          `Host delivery is waiting for verified commits. Review ${landed.sha.slice(0, 12)}.`,
        );
      }
      // A prior approval starts a different interval. Its stored revision has no script evidence.
      if (exact) enclosingApproval = landed.sha;
    }
    const latest = await readDeliveryRecipeBranch(source);
    if (
      latest.revision !== current.revision ||
      latest.repositoryId !== current.repositoryId ||
      latest.branch !== current.branch ||
      !(await localGrantMatches(grant)) ||
      !isDeepStrictEqual(grant, await options.readRecipeGrant?.())
    )
      throw new RecipeApprovalRequired(
        "Delivery authority changed while Factory verified the recipe.",
      );
    const passed = { passed: true, sha: commit };
    return {
      commit,
      trust: passed,
      verdict: passed,
      ownerOnly: passed,
      checkpoint,
      grantId: grant.id,
    };
  }

  function park(commit: string, reason: string, retryable?: true): DeliveryHostGateRecord {
    const failed = { passed: false, sha: commit };
    return {
      commit,
      trust: failed,
      verdict: failed,
      ownerOnly: failed,
      reason,
      ...(retryable && { retryable }),
    };
  }

  async function checkLegacy(ledger: DeliveryLedger, commit: string, historicalRecipe: boolean) {
    const checkpoint = deliveryCheckpoint(ledger, installed, historicalRecipe ? commit : null);
    if (!checkpoint)
      return park(
        commit,
        "Host delivery needs owner-local recipe approval or a verified recipe checkpoint.",
      );
    const initial = await defaultBranch();
    const history = await deliveryRange(initial.head, checkpoint);
    if (!history)
      return park(commit, "Factory could not verify a delivery checkpoint on the default branch.");
    const target = history.findIndex(({ sha }) => sha === commit);
    if (target < 0 && commit !== checkpoint)
      return park(
        commit,
        `Commit ${commit.slice(0, 12)} is outside the verified first-parent delivery range.`,
      );
    const batch = target < 0 ? [] : history.slice(target);
    if (commit === checkpoint && installed !== commit) {
      // A prior run binds a recipe, but its exact commit still needs current Host proof.
      batch.push(await readCommit(commit));
    }
    const blocked: string[] = [];
    for (const landed of batch) {
      if (!(await acceptedCommit(ledger, landed, initial.name).catch(evidenceRefused)))
        blocked.push(landed.sha.slice(0, 12));
    }
    if (blocked.length) {
      const listed = blocked.slice(0, 12).join(", ");
      const extra = blocked.length > 12 ? ` and ${blocked.length - 12} more` : "";
      return park(
        commit,
        `Host delivery is waiting for verified commits. Review ${listed}${extra}.`,
      );
    }
    if (!isDeepStrictEqual(initial, await defaultBranch()))
      return park(
        commit,
        "The default branch changed while Factory checked the delivery history.",
        true,
      );
    const passed = { passed: true, sha: commit };
    return {
      commit,
      trust: passed,
      verdict: passed,
      ownerOnly: passed,
      checkpoint,
    };
  }

  return async (commit, _configuredBaseline, historicalRecipe = false) => {
    if (!oid.safeParse(commit).success) return null;
    try {
      const ledger: DeliveryLedger = await state.read(projectId);
      const grant = await options.readRecipeGrant?.();
      return grant
        ? await checkGranted(ledger, grant, commit, historicalRecipe)
        : await checkLegacy(ledger, commit, historicalRecipe);
    } catch (error) {
      if (error instanceof RecipeApprovalRequired) return park(commit, error.message);
      // Failed GitHub reads, malformed ledger evidence, and policy failures all deny execution.
      return park(
        commit,
        "Factory could not read the trusted first-parent delivery history.",
        error instanceof HistoryUnavailable || error instanceof DeliveryRecipeSourceUnavailable
          ? true
          : undefined,
      );
    }
  };
}
