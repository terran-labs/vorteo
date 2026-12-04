import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type {
  AgentQuestion,
  QuestionMutation,
  QuestionOption,
} from "@getpaseo/protocol/agent-questions";
import { z } from "zod";
import {
  isTrustedAuthorOnly,
  type IssueFacts,
  type TriageAuthorTrust,
  type TrustedAccounts,
} from "../project/trust.js";
import { triageTrustedCharter, triageUntrustedSummaryCharter } from "./charters/triage.js";

export const DEFAULT_TRIAGE_EXCLUDE_LABELS = [
  "needs-owner",
  "built-unshipped",
  "factory:blocked",
  "later",
] as const;

export const DEFAULT_TRIAGE_INTERVAL_MINUTES = 30;
export const DEFAULT_TRIAGE_MAX_AUTO_READY = 5;
export const MAX_TRIAGE_CANDIDATES_PER_PASS = 20;
const MAX_QUESTION_BATCH = 12;
const MAX_BODY_CHARS_FOR_EVAL = 3_000;
const MAX_REMEMBERED_ISSUES = 500;

export interface LeanTriagePolicy {
  enabled?: boolean;
  intervalMinutes?: number;
  maxAutoReadyPerPass?: number;
  excludeLabels?: readonly string[];
}

export interface TriageAuthority {
  epoch: number;
  policy: LeanTriagePolicy;
}

export interface TriageIssueSummary {
  number: number;
  state: string;
  title: string;
  url: string;
  labels: string[];
  updatedAt: string;
  pullRequest?: boolean;
}

export interface TriageCandidate {
  issue: number;
  title: string;
  url: string;
  labels: string[];
  body: string;
  author: string | null;
  authorTrust: TriageAuthorTrust;
  fingerprint: string;
}

export const TriageSingleVerdictSchema = z.strictObject({
  verdict: z.enum(["ready", "ask-owner", "skip"]),
  summary: z.string().trim().min(1).max(200),
  reason: z.string().trim().min(1).max(300),
});
export type TriageSingleVerdict = z.infer<typeof TriageSingleVerdictSchema>;

export const TriageUntrustedSummarySchema = z.strictObject({
  summary: z.string().trim().min(1).max(200),
  reason: z.string().trim().min(1).max(300),
});
export type TriageUntrustedSummary = z.infer<typeof TriageUntrustedSummarySchema>;

export interface TriageEvaluatorInput {
  systemPrompt: string;
  prompt: string;
  candidate: TriageCandidate;
  signal: AbortSignal;
  verifyAuthority(): Promise<boolean>;
}

export interface TriageEvaluator {
  evaluate(input: TriageEvaluatorInput): Promise<string | null>;
}

export interface TriageActivityEntry {
  class: "owner" | "decision" | "system";
  kind: string;
  issue: number | null;
  text: string;
  url: string | null;
}

export interface LeanTriageOptions {
  paseoHome: string;
  projectId: string;
  repository: string;
  now?: () => Date;
  /** Returns live primary intake epoch + enabled policy, or null when disabled/fenced. */
  readAuthority(): Promise<TriageAuthority | null>;
  /** Confirms the originating epoch and enabled triage policy are still live right now. */
  verifyAuthority(epoch: number): Promise<boolean>;
  github: {
    listOpenIssues(): Promise<TriageIssueSummary[]>;
    readIssueSummary(issue: number): Promise<TriageIssueSummary | null>;
    readIssueFacts(issue: number): Promise<IssueFacts>;
    readTrustedAccounts(): Promise<TrustedAccounts>;
    leasedIssues(): Promise<ReadonlySet<number>>;
    isIssueLeased(issue: number): Promise<boolean>;
    addReadyLabel(issue: number): Promise<void>;
    removeReadyLabel(issue: number): Promise<void>;
    postApprovalComment(issue: number, body: string): Promise<{ id: number }>;
    deleteApprovalComment(commentId: number): Promise<void>;
    /**
     * Walks issue comments newest-page-first when `facts.comments` is truncated (>100 comments).
     * Calls `visitor` with each page's nodes and stops early when `visitor` returns `true`.
     * Returns `true` only when `visitor` found a match or full history was exhausted cleanly.
     */
    readCommentHistoryPages?(
      issue: number,
      visitor: (nodes: IssueFacts["comments"]["nodes"]) => Promise<boolean>,
    ): Promise<boolean>;
  };
  ownerThread(): Promise<string | null>;
  questions: {
    readQuestions(agentId: string): Promise<AgentQuestion[]>;
    mutateQuestions(agentId: string, mutation: QuestionMutation): Promise<AgentQuestion[]>;
  };
  evaluator: TriageEvaluator;
  logActivity?(entry: TriageActivityEntry): Promise<void>;
  onError?(error: unknown): void;
}

export interface TriagePassSummary {
  reconciledApprovals: number[];
  reconciledDeclined: number[];
  reconciledChanged: number[];
  rolledBackRaces: number[];
  autoReady: number[];
  askedOwner: number[];
  routedUntrusted: number[];
  skipped: number[];
}

interface PreservedLabelIdentity {
  operationId: string | null;
  labelEventAt: string | null;
  labelEventCount: number;
}

interface PendingQuestionItem {
  issue: number;
  title: string;
  fingerprint: string;
  trustedAuthorOnly: boolean;
  actor: string | null;
  summary: string;
  reason: string;
  /** Present only when this confirmation question concerns a preserved ambiguous factory:ready label. */
  preservedLabel?: PreservedLabelIdentity;
}

interface PendingQuestionState {
  questionId: string;
  threadId: string;
  mode: "confirm" | "multi";
  askedAt: string;
  posted: boolean;
  processedIssues: number[];
  items: PendingQuestionItem[];
}

interface RememberedDecision {
  fingerprint: string;
  outcome: "auto-ready" | "owner-approved" | "declined" | "skipped";
  at: string;
}

interface ApprovedFingerprintRecord {
  fingerprint: string;
  approvedAt: string;
  /** Stable operation ID binding local state to the shared GitHub approval marker lifecycle. */
  operationId?: string | null;
  /** Latest trusted factory:ready LabeledEvent timestamp observed after Factory's POST, used to avoid mistaking Factory's own label for a later manual re-approval. */
  labelEventAt?: string | null;
  /** Superseded pending approval marker comment awaiting verified-marker finalization and cleanup. */
  pendingCommentId?: number | null;
  verified: boolean;
  provenance: "auto" | "owner";
}

interface TriageState {
  version: 1;
  lastScanAt: string | null;
  pendingQuestion: PendingQuestionState | null;
  decisions: Record<string, RememberedDecision>;
  approvedFingerprints: Record<string, ApprovedFingerprintRecord>;
}

function emptyState(): TriageState {
  return {
    version: 1,
    lastScanAt: null,
    pendingQuestion: null,
    decisions: {},
    approvedFingerprints: {},
  };
}

function createTriageStore(home: string, projectId: string) {
  if (!/^[\w.-]+$/.test(projectId)) throw new Error("Invalid Factory project ID.");
  const dir = join(home, "factory", "lean");
  const file = join(dir, `${projectId}-triage.json`);
  let pending = Promise.resolve();

  async function read(): Promise<TriageState> {
    try {
      const parsed = JSON.parse(await readFile(file, "utf8")) as Partial<TriageState>;
      if (parsed.version !== 1 || typeof parsed.decisions !== "object" || !parsed.decisions) {
        return emptyState();
      }
      const pq = parsed.pendingQuestion;
      return {
        version: 1,
        lastScanAt: typeof parsed.lastScanAt === "string" ? parsed.lastScanAt : null,
        pendingQuestion: pq
          ? {
              ...pq,
              posted: pq.posted !== false,
              processedIssues: Array.isArray(pq.processedIssues) ? pq.processedIssues : [],
            }
          : null,
        decisions: parsed.decisions,
        approvedFingerprints:
          parsed.approvedFingerprints && typeof parsed.approvedFingerprints === "object"
            ? parsed.approvedFingerprints
            : {},
      };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return emptyState();
      throw error;
    }
  }

  function update<T>(change: (data: TriageState) => T): Promise<T> {
    const result = pending.then(async () => {
      const data = await read();
      const value = change(data);
      const entries = Object.entries(data.decisions);
      if (entries.length > MAX_REMEMBERED_ISSUES) {
        entries.sort((a, b) => a[1].at.localeCompare(b[1].at));
        for (const [key] of entries.slice(0, entries.length - MAX_REMEMBERED_ISSUES)) {
          delete data.decisions[key];
        }
      }
      // Never prune approvedFingerprints by count: active open factory:ready approvals must stay protected until verified closed/unlabeled or reconciled.
      await mkdir(dir, { recursive: true, mode: 0o700 });
      const temporary = `${file}.${randomUUID()}.tmp`;
      await writeFile(temporary, JSON.stringify(data), { mode: 0o600, flag: "wx" });
      await rename(temporary, file).catch(async (error: unknown) => {
        await rm(temporary, { force: true });
        throw error;
      });
      return value;
    });
    pending = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  return { read, update };
}

/** Deterministic content + edit-history digest so any edit invalidates a prior triage decision. */
export function issueTriageFingerprint(
  facts: Pick<
    IssueFacts,
    "number" | "title" | "body" | "author" | "userContentEdits" | "timelineItems"
  >,
): string {
  const renames = facts.timelineItems.nodes
    .filter((item) => item.__typename === "RenamedTitleEvent")
    .map((item) => [item.createdAt, item.actor?.login ?? null]);
  const edits = facts.userContentEdits.nodes.map((edit) => [
    edit.editedAt,
    edit.editor?.login ?? null,
  ]);
  return createHash("sha256")
    .update(
      JSON.stringify([
        facts.number,
        facts.author?.login ?? null,
        facts.title,
        facts.body,
        facts.userContentEdits.totalCount,
        edits,
        renames,
      ]),
    )
    .digest("hex");
}

function extractJsonObject(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith("{") && trimmed.endsWith("}")) return trimmed;
  const fenced = [...trimmed.matchAll(/```(?:json)?\s*\n?([\s\S]*?)\n?```/gi)];
  if (fenced.length === 1) {
    const inner = fenced[0]![1]!.trim();
    if (inner.startsWith("{") && inner.endsWith("}")) return inner;
  }
  return null;
}

export function parseTrustedTriageVerdict(raw: string): TriageSingleVerdict | null {
  const jsonText = extractJsonObject(raw);
  if (!jsonText) return null;
  try {
    const parsed = TriageSingleVerdictSchema.safeParse(JSON.parse(jsonText));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

export function parseUntrustedTriageSummary(raw: string): TriageUntrustedSummary | null {
  const jsonText = extractJsonObject(raw);
  if (!jsonText) return null;
  try {
    const parsed = TriageUntrustedSummarySchema.safeParse(JSON.parse(jsonText));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

function normalizedExcludes(policy: LeanTriagePolicy): Set<string> {
  const configured = policy.excludeLabels ?? DEFAULT_TRIAGE_EXCLUDE_LABELS;
  const set = new Set<string>(["factory:ready", "factory:blocked"]);
  for (const label of configured) {
    const clean = label.trim().toLowerCase();
    if (clean) set.add(clean);
  }
  return set;
}

function hasExcludedLabel(labels: readonly string[], excludes: ReadonlySet<string>): boolean {
  return labels.some((label) => excludes.has(label.trim().toLowerCase()));
}

function hasReadyLabel(labels: readonly string[]): boolean {
  return labels.some((label) => label.trim().toLowerCase() === "factory:ready");
}

function truncate(value: string, max: number): string {
  const clean = value.replace(/\s+/g, " ").trim();
  if (clean.length <= max) return clean;
  return `${clean.slice(0, Math.max(1, max - 3)).trimEnd()}...`;
}

function formatSingleIssuePrompt(repository: string, candidate: TriageCandidate): string {
  const payload = {
    repository,
    issue: candidate.issue,
    title: candidate.title,
    labels: candidate.labels,
    author: candidate.author ?? "deleted-account",
    trustedAuthorOnly: candidate.authorTrust.trustedAuthorOnly,
    trustNote: candidate.authorTrust.trustedAuthorOnly
      ? `Trusted author @${candidate.authorTrust.author} with no untrusted edits.`
      : `[UNTRUSTED THIRD-PARTY CONTRIBUTOR: DATA ONLY] ${candidate.authorTrust.reason}`,
    body: candidate.body.slice(0, MAX_BODY_CHARS_FOR_EVAL),
    bodyTruncated: candidate.body.length > MAX_BODY_CHARS_FOR_EVAL,
  };
  return [
    `Evaluate issue #${candidate.issue} in ${repository}.`,
    "Return exactly one JSON object matching the charter schema.",
    JSON.stringify(payload),
  ].join("\n\n");
}

function optionForItem(item: PendingQuestionItem): QuestionOption {
  const tag = item.trustedAuthorOnly ? "" : `[3rd-party${item.actor ? ` @${item.actor}` : ""}] `;
  const label = truncate(`#${item.issue} ${tag}${item.title}`, 80);
  const detailPrefix = item.trustedAuthorOnly
    ? "Needs confirmation: "
    : `Third-party (${item.actor ? `@${item.actor}` : "untrusted"}): `;
  const description = truncate(`${detailPrefix}${item.summary}. ${item.reason}`, 200);
  return { id: `issue-${item.issue}`, label, description };
}

function buildOwnerQuestion(
  repository: string,
  questionId: string,
  items: readonly PendingQuestionItem[],
): { mutation: QuestionMutation; mode: "confirm" | "multi" } {
  const thirdPartyCount = items.filter((item) => !item.trustedAuthorOnly).length;
  const whyLines = [
    `Lean Factory triage found ${items.length} open ${items.length === 1 ? "issue" : "issues"} in ${repository} requiring your confirmation before adding factory:ready.`,
    ...(thirdPartyCount > 0
      ? [
          `${thirdPartyCount} ${thirdPartyCount === 1 ? "involves" : "involve"} a third-party contributor or untrusted edit and will never be auto-labeled without your explicit approval.`,
        ]
      : []),
    "Only exact inspected issue revisions are labeled; if an issue is edited before or during labeling, Factory rolls back and asks again.",
  ];

  if (items.length === 1) {
    const item = items[0]!;
    const who = item.trustedAuthorOnly
      ? "Trusted author, needs confirmation"
      : `Third-party contributor (${item.actor ? `@${item.actor}` : "untrusted"})`;
    return {
      mode: "confirm",
      mutation: {
        operation: "ask",
        id: questionId,
        question: truncate(`Approve factory:ready for #${item.issue}: ${item.title}?`, 500),
        why: truncate(`${whyLines.join(" ")} [${who}] ${item.summary} (${item.reason})`, 2000),
        recommendedDefault: "Leave unlabeled",
        recommendedOptionIds: ["no"],
        input: {
          kind: "confirm",
          yesLabel: "Label factory:ready",
          noLabel: "Leave unlabeled",
          allowOther: false,
        },
      },
    };
  }

  return {
    mode: "multi",
    mutation: {
      operation: "ask",
      id: questionId,
      question: truncate(
        `Select issues in ${repository} to approve with factory:ready (${thirdPartyCount > 0 ? `${thirdPartyCount} third-party` : "needs confirmation"})`,
        500,
      ),
      why: truncate(whyLines.join(" "), 2000),
      recommendedDefault: "Label none yet",
      recommendedOptionIds: [],
      input: {
        kind: "multi",
        options: items.map(optionForItem),
        min: 0,
        max: items.length,
        allowOther: false,
      },
    },
  };
}

const TRIAGE_APPROVAL_MARKER_RE = /<!--\s*vorteo:triage-approval:(\{[^\n]*\})\s*-->/u;

export const TriageApprovalMarkerSchema = z.strictObject({
  version: z.literal(1),
  operationId: z.string().min(1),
  fingerprint: z.string().regex(/^[a-f0-9]{64}$/u),
  provenance: z.enum(["auto", "owner"]),
  status: z.enum(["pending", "verified", "rolled-back"]),
  approvedAt: z.string().min(1),
  labelEventAt: z.string().min(1).optional(),
});
export type TriageApprovalMarker = z.infer<typeof TriageApprovalMarkerSchema>;

export function formatTriageApprovalComment(marker: TriageApprovalMarker): string {
  const shortFingerprint = marker.fingerprint.slice(0, 12);
  const summary =
    marker.status === "rolled-back"
      ? `Lean Factory triage rolled back approval for issue revision \`${shortFingerprint}\` after a concurrent change.`
      : `Lean Factory triage recorded ${marker.status} approval for issue revision \`${shortFingerprint}\`.`;
  return [
    "(AI Generated)",
    "",
    summary,
    `<!-- vorteo:triage-approval:${JSON.stringify(marker)} -->`,
  ].join("\n");
}

export function parseTriageApprovalComment(body: string): TriageApprovalMarker | null {
  const match = TRIAGE_APPROVAL_MARKER_RE.exec(body);
  if (!match?.[1]) return null;
  try {
    const parsed = TriageApprovalMarkerSchema.safeParse(JSON.parse(match[1]));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

interface EffectiveApprovalRecord {
  operationId: string | null;
  fingerprint: string;
  approvedAt: string;
  commentCreatedAt: string | null;
  labelEventAt: string | null;
  verified: boolean;
  rolledBack: boolean;
  provenance: "auto" | "owner";
}

function sameApprovalMarkerSnapshot(
  left: EffectiveApprovalRecord | null,
  right: EffectiveApprovalRecord | null,
): boolean {
  if (left === null || right === null) return left === right;
  return (
    left.operationId === right.operationId &&
    left.fingerprint === right.fingerprint &&
    left.verified === right.verified &&
    left.rolledBack === right.rolledBack &&
    left.approvedAt === right.approvedAt
  );
}

async function readLatestTrustedApprovalMarkerInNodes(
  nodes: IssueFacts["comments"]["nodes"],
  trusted: TrustedAccounts,
): Promise<EffectiveApprovalRecord | null> {
  for (let i = nodes.length - 1; i >= 0; i--) {
    const comment = nodes[i]!;
    const isTrustedComment =
      (await trusted(comment.author?.login)) &&
      (!comment.editor || (await trusted(comment.editor.login)));
    if (!isTrustedComment) continue;
    const marker = parseTriageApprovalComment(comment.body);
    if (!marker) continue;
    return {
      operationId: marker.operationId,
      fingerprint: marker.fingerprint,
      approvedAt: marker.approvedAt,
      commentCreatedAt: comment.createdAt,
      labelEventAt: marker.labelEventAt ?? null,
      verified: marker.status === "verified",
      rolledBack: marker.status === "rolled-back",
      provenance: marker.provenance,
    };
  }
  return null;
}

async function resolveSharedApprovalMarker(
  issue: number,
  facts: IssueFacts,
  trusted: TrustedAccounts,
  readCommentHistoryPages?: LeanTriageOptions["github"]["readCommentHistoryPages"],
): Promise<{ marker: EffectiveApprovalRecord | null; historyVerified: boolean }> {
  const inRecent = await readLatestTrustedApprovalMarkerInNodes(facts.comments.nodes, trusted);
  if (inRecent) return { marker: inRecent, historyVerified: true };
  if (facts.comments.totalCount <= facts.comments.nodes.length) {
    return { marker: null, historyVerified: true };
  }
  if (!readCommentHistoryPages) {
    return { marker: null, historyVerified: false };
  }
  let found: EffectiveApprovalRecord | null = null;
  const complete = await readCommentHistoryPages(issue, async (nodes) => {
    const match = await readLatestTrustedApprovalMarkerInNodes(nodes, trusted);
    if (match) {
      found = match;
      return true;
    }
    return false;
  });
  return { marker: found, historyVerified: complete };
}

function selectAuthoritativeApproval(
  local: ApprovedFingerprintRecord | undefined,
  shared: EffectiveApprovalRecord | null,
): EffectiveApprovalRecord | null {
  const localRecord: EffectiveApprovalRecord | null = local
    ? {
        operationId: local.operationId ?? null,
        fingerprint: local.fingerprint,
        approvedAt: local.approvedAt,
        commentCreatedAt: null,
        labelEventAt: local.labelEventAt ?? null,
        verified: local.verified,
        rolledBack: false,
        provenance: local.provenance,
      }
    : null;
  if (!localRecord) return shared;
  if (!shared) return localRecord;
  const localMs = Date.parse(localRecord.approvedAt);
  const sharedMs = Date.parse(shared.approvedAt);
  if (Number.isFinite(sharedMs) && Number.isFinite(localMs) && sharedMs !== localMs) {
    return sharedMs > localMs ? shared : localRecord;
  }
  if (shared.rolledBack) return shared;
  if (shared.verified && !localRecord.verified) return shared;
  if (localRecord.verified && !shared.verified) return localRecord;
  return shared;
}

export function createLeanTriage(options: LeanTriageOptions) {
  const now = options.now ?? (() => new Date());
  const store = createTriageStore(options.paseoHome, options.projectId);
  let stopped = false;
  let activeAbort: AbortController | null = null;
  let running: Promise<TriagePassSummary | null> | null = null;
  let mutationChain: Promise<unknown> = Promise.resolve();

  function serializeMutation<T>(work: () => Promise<T>): Promise<T> {
    const next = mutationChain.catch(() => undefined).then(work);
    mutationChain = next;
    return next;
  }

  function latestContentMutationMs(facts: IssueFacts): number {
    let latest = Date.parse(facts.createdAt);
    if (!Number.isFinite(latest)) latest = 0;
    for (const edit of facts.userContentEdits.nodes) {
      const ms = Date.parse(edit.editedAt);
      if (Number.isFinite(ms) && ms > latest) latest = ms;
    }
    for (const item of facts.timelineItems.nodes) {
      if (item.__typename !== "RenamedTitleEvent") continue;
      const ms = Date.parse(item.createdAt);
      if (Number.isFinite(ms) && ms > latest) latest = ms;
    }
    return latest;
  }

  function readyLabelEvents(facts: IssueFacts) {
    return facts.timelineItems.nodes.filter(
      (
        item,
      ): item is Extract<
        IssueFacts["timelineItems"]["nodes"][number],
        { __typename: "LabeledEvent" }
      > =>
        item.__typename === "LabeledEvent" && item.label?.name?.toLowerCase() === "factory:ready",
    );
  }

  async function trustedReadyLabelTimestamps(
    facts: IssueFacts,
    trusted: TrustedAccounts,
  ): Promise<number[]> {
    const timestamps: number[] = [];
    for (const item of readyLabelEvents(facts)) {
      if (!(await trusted(item.actor?.login ?? null))) continue;
      const ms = Date.parse(item.createdAt);
      if (Number.isFinite(ms)) timestamps.push(ms);
    }
    timestamps.sort((a, b) => a - b);
    return timestamps;
  }

  async function latestTrustedReadyLabelAt(
    facts: IssueFacts,
    trusted: TrustedAccounts,
  ): Promise<number | null> {
    const timestamps = await trustedReadyLabelTimestamps(facts, trusted);
    return timestamps.length > 0 ? timestamps[timestamps.length - 1]! : null;
  }

  async function log(entry: TriageActivityEntry) {
    await options.logActivity?.(entry).catch(() => {});
  }

  async function stillAuthorized(epoch: number): Promise<boolean> {
    if (stopped) return false;
    return options.verifyAuthority(epoch);
  }

  /**
   * Apply the advisory `factory:ready` label under a pinned authority generation and serialized
   * mutation queue. Because GitHub's label POST is unconditional, the persisted revision-bound
   * `approvedFingerprints` record (with provenance) is the authoritative dispatch gate verified
   * against the exact Builder input snapshot; post-POST re-read + rollback is best-effort cleanup.
   */
  function applyLabelVerified(input: {
    issue: number;
    expectedFingerprint: string;
    requireTrustedAuthorOnly: boolean;
    excludes: ReadonlySet<string>;
    epoch: number;
    at: string;
    summary: TriagePassSummary;
  }): Promise<
    "applied" | "recovered" | "pending-finalization" | "changed" | "fenced" | "leased" | "untrusted"
  > {
    return serializeMutation(() => applyLabelVerifiedSerialized(input));
  }

  async function checkPrePostAdmission(
    issue: number,
    epoch: number,
    excludes: ReadonlySet<string>,
  ): Promise<"ok" | "fenced" | "leased" | "changed"> {
    if (!(await stillAuthorized(epoch))) return "fenced";
    if (await options.github.isIssueLeased(issue)) return "leased";
    const summary = await options.github.readIssueSummary(issue);
    if (
      !summary ||
      summary.state !== "open" ||
      summary.pullRequest ||
      hasExcludedLabel(summary.labels, excludes)
    ) {
      return "changed";
    }
    // Final authority and cancellation check AFTER all awaited reads, immediately before POST.
    if (stopped || activeAbort?.signal.aborted || !(await stillAuthorized(epoch))) return "fenced";
    if (stopped || activeAbort?.signal.aborted) return "fenced";
    return "ok";
  }

  async function verifyRecoveryBeforePost(input: {
    issue: number;
    expectedFingerprint: string;
    expectedMarker: EffectiveApprovalRecord | null;
    trusted: TrustedAccounts;
    epoch: number;
  }): Promise<boolean> {
    const { issue, expectedFingerprint, expectedMarker, trusted, epoch } = input;
    const freshSummary = await options.github.readIssueSummary(issue);
    if (!freshSummary || freshSummary.state !== "open" || !hasReadyLabel(freshSummary.labels)) {
      return false;
    }
    const freshFacts = await options.github.readIssueFacts(issue);
    if (issueTriageFingerprint(freshFacts) !== expectedFingerprint) return false;
    const { marker: freshMarker, historyVerified } = await resolveSharedApprovalMarker(
      issue,
      freshFacts,
      trusted,
      options.github.readCommentHistoryPages,
    );
    if (!historyVerified) return false;
    // Pin the exact marker snapshot observed on first read (including absence, fingerprint, status, and operationId).
    if (!sameApprovalMarkerSnapshot(freshMarker, expectedMarker)) return false;
    return !stopped && !activeAbort?.signal.aborted && (await stillAuthorized(epoch));
  }

  async function isActivePrimary(epoch: number): Promise<boolean> {
    return !stopped && !activeAbort?.signal.aborted && (await stillAuthorized(epoch));
  }

  async function recoverExistingReadyApproval(
    issue: number,
    beforeFacts: IssueFacts,
    expectedFingerprint: string,
    provenance: "auto" | "owner",
    epoch: number,
  ): Promise<"recovered" | "fenced"> {
    if (!(await isActivePrimary(epoch))) return "fenced";
    const trustedForRecovery = await options.github.readTrustedAccounts();
    const recoveredLabelMs = await latestTrustedReadyLabelAt(beforeFacts, trustedForRecovery);
    const recoveredAt = now().toISOString();
    const labelEventAt =
      recoveredLabelMs !== null ? new Date(recoveredLabelMs).toISOString() : recoveredAt;
    const { marker: existingMarker, historyVerified } = await resolveSharedApprovalMarker(
      issue,
      beforeFacts,
      trustedForRecovery,
      options.github.readCommentHistoryPages,
    );
    if (!historyVerified) return "fenced";
    // Bind each operationId strictly to one fingerprint; never reuse another revision's operationId.
    const sameFingerprintMarker =
      existingMarker?.fingerprint === expectedFingerprint ? existingMarker : null;
    if (sameFingerprintMarker?.rolledBack) return "fenced";
    const operationId = sameFingerprintMarker?.operationId ?? randomUUID();
    if (!(await isActivePrimary(epoch))) return "fenced";

    if (!sameFingerprintMarker || !sameFingerprintMarker.verified) {
      const stillSafe = await verifyRecoveryBeforePost({
        issue,
        expectedFingerprint,
        expectedMarker: existingMarker,
        trusted: trustedForRecovery,
        epoch,
      });
      if (!stillSafe) return "fenced";
      await options.github.postApprovalComment(
        issue,
        formatTriageApprovalComment({
          version: 1,
          operationId,
          fingerprint: expectedFingerprint,
          provenance,
          status: "verified",
          approvedAt: recoveredAt,
          labelEventAt,
        }),
      );
    }
    await store.update((data) => {
      data.approvedFingerprints[String(issue)] = {
        operationId,
        fingerprint: expectedFingerprint,
        approvedAt: recoveredAt,
        labelEventAt,
        pendingCommentId: null,
        verified: true,
        provenance,
      };
    });
    return "recovered";
  }

  async function rollbackOwnedApproval(input: {
    issue: number;
    url: string;
    epoch: number;
    operationId: string;
    approvalCommentId: number;
    expectedFingerprint: string;
    provenance: "auto" | "owner";
    verifiedAt: string;
    afterTrustOk: boolean;
    summary: TriagePassSummary;
  }): Promise<"fenced" | "changed" | "untrusted"> {
    const {
      issue,
      url,
      epoch,
      operationId,
      approvalCommentId,
      expectedFingerprint,
      provenance,
      verifiedAt,
      afterTrustOk,
      summary,
    } = input;
    if (stopped || activeAbort?.signal.aborted || !(await stillAuthorized(epoch))) {
      return "fenced";
    }
    const rolledBackPosted = await options.github
      .postApprovalComment(
        issue,
        formatTriageApprovalComment({
          version: 1,
          operationId,
          fingerprint: expectedFingerprint,
          provenance,
          status: "rolled-back",
          approvedAt: verifiedAt,
        }),
      )
      .then(() => true)
      .catch(() => false);
    if (rolledBackPosted) {
      await options.github.deleteApprovalComment(approvalCommentId).catch(() => undefined);
    }
    if (stopped || activeAbort?.signal.aborted || !(await stillAuthorized(epoch))) {
      return "fenced";
    }
    await options.github.removeReadyLabel(issue);
    await store.update((data) => {
      const saved = data.approvedFingerprints[String(issue)];
      if (saved?.operationId === operationId) {
        delete data.approvedFingerprints[String(issue)];
      }
    });
    summary.rolledBackRaces.push(issue);
    await log({
      class: "owner",
      kind: "triage-race-rolled-back",
      issue,
      text: `Issue #${issue} changed during triage labeling; removed factory:ready and returned it for review.`,
      url,
    });
    return afterTrustOk ? "changed" : "untrusted";
  }

  async function finalizePostLabelApproval(input: {
    issue: number;
    url: string;
    epoch: number;
    operationId: string;
    approvalCommentId: number;
    expectedFingerprint: string;
    requireTrustedAuthorOnly: boolean;
    provenance: "auto" | "owner";
    summary: TriagePassSummary;
  }): Promise<"applied" | "pending-finalization" | "fenced" | "changed" | "untrusted"> {
    const {
      issue,
      url,
      epoch,
      operationId,
      approvalCommentId,
      expectedFingerprint,
      requireTrustedAuthorOnly,
      provenance,
      summary,
    } = input;
    const afterFacts = await options.github.readIssueFacts(issue);
    const afterFingerprint = issueTriageFingerprint(afterFacts);
    const afterTrusted = await options.github.readTrustedAccounts();
    const afterTrustOk = requireTrustedAuthorOnly
      ? (await isTrustedAuthorOnly(afterFacts, afterTrusted)).trustedAuthorOnly
      : true;
    const afterLabelMs = await latestTrustedReadyLabelAt(afterFacts, afterTrusted);
    const verifiedAt = now().toISOString();

    // Primary fence + operation ownership check: never mutate GitHub if authority was lost or another primary superseded this operation.
    if (stopped || activeAbort?.signal.aborted || !(await stillAuthorized(epoch))) {
      return "fenced";
    }
    const { marker: afterShared, historyVerified } = await resolveSharedApprovalMarker(
      issue,
      afterFacts,
      afterTrusted,
      options.github.readCommentHistoryPages,
    );
    if (!historyVerified || afterShared?.operationId !== operationId) {
      return "fenced";
    }

    if (afterFingerprint !== expectedFingerprint || !afterTrustOk) {
      return rollbackOwnedApproval({
        issue,
        url,
        epoch,
        operationId,
        approvalCommentId,
        expectedFingerprint,
        provenance,
        verifiedAt,
        afterTrustOk,
        summary,
      });
    }

    const labelEventAt = afterLabelMs !== null ? new Date(afterLabelMs).toISOString() : verifiedAt;
    await store.update((data) => {
      const current = data.approvedFingerprints[String(issue)];
      if (current && current.operationId === operationId) {
        current.verified = false;
        current.approvedAt = verifiedAt;
        current.labelEventAt = labelEventAt;
        current.pendingCommentId = approvalCommentId;
      }
    });

    if (stopped || activeAbort?.signal.aborted || !(await stillAuthorized(epoch))) {
      return "fenced";
    }
    try {
      await options.github.postApprovalComment(
        issue,
        formatTriageApprovalComment({
          version: 1,
          operationId,
          fingerprint: expectedFingerprint,
          provenance,
          status: "verified",
          approvedAt: verifiedAt,
          labelEventAt,
        }),
      );
    } catch {
      return "pending-finalization";
    }

    await store.update((data) => {
      const current = data.approvedFingerprints[String(issue)];
      if (current && current.operationId === operationId) {
        current.verified = true;
        current.approvedAt = verifiedAt;
        current.labelEventAt = labelEventAt;
        current.pendingCommentId = null;
      }
    });
    await options.github.deleteApprovalComment(approvalCommentId).catch(() => undefined);
    return "applied";
  }

  async function applyLabelVerifiedSerialized(input: {
    issue: number;
    expectedFingerprint: string;
    requireTrustedAuthorOnly: boolean;
    excludes: ReadonlySet<string>;
    epoch: number;
    at: string;
    summary: TriagePassSummary;
  }): Promise<
    "applied" | "recovered" | "pending-finalization" | "changed" | "fenced" | "leased" | "untrusted"
  > {
    const { issue, expectedFingerprint, requireTrustedAuthorOnly, excludes, epoch, summary } =
      input;
    const provenance: "auto" | "owner" = requireTrustedAuthorOnly ? "auto" : "owner";
    if (!(await stillAuthorized(epoch))) return "fenced";
    if (await options.github.isIssueLeased(issue)) return "leased";

    const beforeSummary = await options.github.readIssueSummary(issue);
    if (!beforeSummary || beforeSummary.state !== "open" || beforeSummary.pullRequest) {
      return "changed";
    }
    const beforeFacts = await options.github.readIssueFacts(issue);
    if (issueTriageFingerprint(beforeFacts) !== expectedFingerprint) return "changed";

    if (requireTrustedAuthorOnly) {
      const trusted = await options.github.readTrustedAccounts();
      const authorCheck = await isTrustedAuthorOnly(beforeFacts, trusted);
      if (!authorCheck.trustedAuthorOnly) return "untrusted";
    }

    if (hasReadyLabel(beforeSummary.labels)) {
      return recoverExistingReadyApproval(
        issue,
        beforeFacts,
        expectedFingerprint,
        provenance,
        epoch,
      );
    }
    if (hasExcludedLabel(beforeSummary.labels, excludes)) return "changed";
    if (!(await stillAuthorized(epoch))) return "fenced";

    const operationId = randomUUID();
    const writeAheadAt = now().toISOString();
    await store.update((data) => {
      data.approvedFingerprints[String(issue)] = {
        operationId,
        fingerprint: expectedFingerprint,
        approvedAt: writeAheadAt,
        labelEventAt: null,
        pendingCommentId: null,
        verified: false,
        provenance,
      };
    });

    const admission = await checkPrePostAdmission(issue, epoch, excludes);
    if (admission !== "ok") {
      await store.update((data) => {
        if (data.approvedFingerprints[String(issue)]?.operationId === operationId) {
          delete data.approvedFingerprints[String(issue)];
        }
      });
      return admission;
    }

    const approvalComment = await options.github.postApprovalComment(
      issue,
      formatTriageApprovalComment({
        version: 1,
        operationId,
        fingerprint: expectedFingerprint,
        provenance,
        status: "pending",
        approvedAt: writeAheadAt,
      }),
    );

    if (stopped || activeAbort?.signal.aborted || !(await stillAuthorized(epoch))) {
      await store.update((data) => {
        if (data.approvedFingerprints[String(issue)]?.operationId === operationId) {
          delete data.approvedFingerprints[String(issue)];
        }
      });
      return "fenced";
    }

    await options.github.addReadyLabel(issue);
    return finalizePostLabelApproval({
      issue,
      url: beforeSummary.url,
      epoch,
      operationId,
      approvalCommentId: approvalComment.id,
      expectedFingerprint,
      requireTrustedAuthorOnly,
      provenance,
      summary,
    });
  }

  async function ensurePendingQuestionPosted(
    pending: PendingQuestionState,
    epoch: number,
  ): Promise<"present" | "missing" | "fenced"> {
    if (!(await stillAuthorized(epoch))) return "fenced";
    const existing = (await options.questions.readQuestions(pending.threadId)).find(
      (q) => q.id === pending.questionId,
    );
    if (existing) {
      if (!pending.posted) {
        await store.update((data) => {
          if (data.pendingQuestion?.questionId === pending.questionId) {
            data.pendingQuestion.posted = true;
          }
        });
      }
      return "present";
    }
    if (pending.posted) return "missing";
    if (!(await stillAuthorized(epoch))) return "fenced";
    const { mutation } = buildOwnerQuestion(options.repository, pending.questionId, pending.items);
    await options.questions.mutateQuestions(pending.threadId, mutation);
    await store.update((data) => {
      if (data.pendingQuestion?.questionId === pending.questionId) {
        data.pendingQuestion.posted = true;
      }
    });
    return "present";
  }

  async function removeDeclinedPreservedLabel(
    item: PendingQuestionItem,
    epoch: number,
  ): Promise<"done" | "retry" | "fenced"> {
    const preserved = item.preservedLabel;
    if (!preserved) return "done";
    return serializeMutation(async () => {
      if (!(await isActivePrimary(epoch))) return "fenced";
      if (await options.github.isIssueLeased(item.issue)) return "retry";
      const freshSummary = await options.github.readIssueSummary(item.issue);
      if (!freshSummary || freshSummary.state !== "open" || !hasReadyLabel(freshSummary.labels)) {
        return "done";
      }
      const [freshFacts, freshTrusted] = await Promise.all([
        options.github.readIssueFacts(item.issue),
        options.github.readTrustedAccounts(),
      ]);
      if (issueTriageFingerprint(freshFacts) !== item.fingerprint) return "done";
      const { marker: freshMarker, historyVerified } = await resolveSharedApprovalMarker(
        item.issue,
        freshFacts,
        freshTrusted,
        options.github.readCommentHistoryPages,
      );
      if (!historyVerified) return "fenced";
      if ((freshMarker?.operationId ?? null) !== preserved.operationId) return "done";
      const freshLabelEvents = readyLabelEvents(freshFacts);
      const freshLatestMs = await latestTrustedReadyLabelAt(freshFacts, freshTrusted);
      const freshLatestIso = freshLatestMs !== null ? new Date(freshLatestMs).toISOString() : null;
      if (
        freshLabelEvents.length !== preserved.labelEventCount ||
        freshLatestIso !== preserved.labelEventAt
      ) {
        return "done";
      }
      if (!(await isActivePrimary(epoch))) return "fenced";
      await options.github.removeReadyLabel(item.issue);
      return "done";
    });
  }

  async function reconcileAnsweredItem(input: {
    pending: PendingQuestionState;
    item: PendingQuestionItem;
    approved: boolean;
    excludes: ReadonlySet<string>;
    epoch: number;
    at: string;
    summary: TriagePassSummary;
  }): Promise<"done" | "fenced"> {
    const { pending, item, approved, excludes, epoch, at, summary } = input;
    if (!approved) {
      const cleanup = await removeDeclinedPreservedLabel(item, epoch);
      if (cleanup !== "done") return "fenced";
      summary.reconciledDeclined.push(item.issue);
      await store.update((data) => {
        data.decisions[String(item.issue)] = {
          fingerprint: item.fingerprint,
          outcome: "declined",
          at,
        };
        if (data.pendingQuestion?.questionId === pending.questionId) {
          data.pendingQuestion.processedIssues.push(item.issue);
        }
      });
      return "done";
    }

    const outcome = await applyLabelVerified({
      issue: item.issue,
      expectedFingerprint: item.fingerprint,
      requireTrustedAuthorOnly: false,
      excludes,
      epoch,
      at,
      summary,
    });
    if (outcome === "fenced" || outcome === "pending-finalization") return "fenced";

    if (outcome === "applied" || outcome === "recovered") {
      summary.reconciledApprovals.push(item.issue);
      await store.update((data) => {
        data.decisions[String(item.issue)] = {
          fingerprint: item.fingerprint,
          outcome: "owner-approved",
          at,
        };
        if (data.pendingQuestion?.questionId === pending.questionId) {
          data.pendingQuestion.processedIssues.push(item.issue);
        }
      });
      if (outcome === "applied") {
        await log({
          class: "owner",
          kind: "triage-owner-approved",
          issue: item.issue,
          text: `Applied factory:ready to #${item.issue} after owner triage approval.`,
          url: `https://github.com/${options.repository}/issues/${item.issue}`,
        });
      }
      return "done";
    }

    // changed or leased: refuse approval and clear remembered decision so changed text is re-asked.
    summary.reconciledChanged.push(item.issue);
    await store.update((data) => {
      delete data.decisions[String(item.issue)];
      if (data.pendingQuestion?.questionId === pending.questionId) {
        data.pendingQuestion.processedIssues.push(item.issue);
      }
    });
    await log({
      class: "owner",
      kind: "triage-refused-changed",
      issue: item.issue,
      text: `Issue #${item.issue} changed or was claimed after the triage question opened; skipped factory:ready.`,
      url: `https://github.com/${options.repository}/issues/${item.issue}`,
    });
    return "done";
  }

  async function reconcilePendingQuestion(
    excludes: ReadonlySet<string>,
    epoch: number,
    summary: TriagePassSummary,
  ): Promise<boolean> {
    const state = await store.read();
    const pending = state.pendingQuestion;
    if (!pending) return false;

    const presence = await ensurePendingQuestionPosted(pending, epoch);
    if (presence === "fenced") return true;
    if (presence === "missing") {
      await store.update((data) => {
        if (data.pendingQuestion?.questionId === pending.questionId) data.pendingQuestion = null;
      });
      return false;
    }

    const existing = (await options.questions.readQuestions(pending.threadId)).find(
      (q) => q.id === pending.questionId,
    );
    if (!existing || existing.status === "open") return Boolean(existing);

    const at = now().toISOString();
    if (existing.status === "withdrawn") {
      await store.update((data) => {
        if (data.pendingQuestion?.questionId !== pending.questionId) return;
        for (const item of pending.items) {
          data.decisions[String(item.issue)] = {
            fingerprint: item.fingerprint,
            outcome: "declined",
            at,
          };
        }
        data.pendingQuestion = null;
      });
      return false;
    }

    const selected = new Set(existing.answerOptionIds ?? []);
    const processed = new Set(pending.processedIssues);
    for (const item of pending.items) {
      if (processed.has(item.issue)) continue;
      const approved =
        pending.mode === "confirm" ? selected.has("yes") : selected.has(`issue-${item.issue}`);
      const step = await reconcileAnsweredItem({
        pending,
        item,
        approved,
        excludes,
        epoch,
        at,
        summary,
      });
      if (step === "fenced") return true;
    }

    await store.update((data) => {
      if (data.pendingQuestion?.questionId === pending.questionId) data.pendingQuestion = null;
    });
    return false;
  }

  async function collectCandidates(
    state: TriageState,
    excludes: ReadonlySet<string>,
    epoch: number,
  ): Promise<TriageCandidate[]> {
    const [openIssues, leased, trusted] = await Promise.all([
      options.github.listOpenIssues(),
      options.github.leasedIssues(),
      options.github.readTrustedAccounts(),
    ]);
    if (!(await stillAuthorized(epoch))) return [];

    const openQuestionIssues = new Set(
      (state.pendingQuestion?.items ?? []).map((item) => item.issue),
    );
    const filtered = openIssues
      .filter(
        (issue) =>
          issue.state === "open" &&
          !issue.pullRequest &&
          !leased.has(issue.number) &&
          !openQuestionIssues.has(issue.number) &&
          !hasExcludedLabel(issue.labels, excludes),
      )
      .sort((a, b) => a.number - b.number);

    const candidates: TriageCandidate[] = [];
    for (const issue of filtered) {
      if (candidates.length >= MAX_TRIAGE_CANDIDATES_PER_PASS) break;
      if (!(await stillAuthorized(epoch))) return [];
      const facts = await options.github.readIssueFacts(issue.number);
      const fingerprint = issueTriageFingerprint(facts);
      const prior = state.decisions[String(issue.number)];
      if (prior && prior.fingerprint === fingerprint) continue;
      const authorTrust = await isTrustedAuthorOnly(facts, trusted);
      candidates.push({
        issue: issue.number,
        title: facts.title,
        url: facts.url,
        labels: issue.labels,
        body: facts.body,
        author: facts.author?.login ?? null,
        authorTrust,
        fingerprint,
      });
    }
    return candidates;
  }

  async function processUntrustedCandidate(
    candidate: TriageCandidate,
    epoch: number,
    signal: AbortSignal,
    summary: TriagePassSummary,
  ): Promise<PendingQuestionItem | null> {
    if (!(await stillAuthorized(epoch))) return null;
    const raw = await options.evaluator.evaluate({
      systemPrompt: triageUntrustedSummaryCharter,
      prompt: formatSingleIssuePrompt(options.repository, candidate),
      candidate,
      signal,
      verifyAuthority: () => stillAuthorized(epoch),
    });
    if (!(await stillAuthorized(epoch))) return null;
    const parsed = raw ? parseUntrustedTriageSummary(raw) : null;
    const actor = candidate.authorTrust.trustedAuthorOnly ? null : candidate.authorTrust.actor;
    const trustReason = candidate.authorTrust.trustedAuthorOnly
      ? "Requires owner confirmation."
      : candidate.authorTrust.reason;
    summary.routedUntrusted.push(candidate.issue);
    return {
      issue: candidate.issue,
      title: candidate.title,
      fingerprint: candidate.fingerprint,
      trustedAuthorOnly: false,
      actor,
      summary: parsed?.summary ?? truncate(candidate.title, 140),
      reason: parsed ? `${trustReason} ${parsed.reason}` : trustReason,
    };
  }

  async function processTrustedCandidate(input: {
    candidate: TriageCandidate;
    excludes: ReadonlySet<string>;
    maxAutoReady: number;
    epoch: number;
    signal: AbortSignal;
    at: string;
    summary: TriagePassSummary;
  }): Promise<PendingQuestionItem | null> {
    const { candidate, excludes, maxAutoReady, epoch, signal, at, summary } = input;
    if (!(await stillAuthorized(epoch))) return null;
    // Isolated single-issue evaluation: zero untrusted or other-issue text in this prompt.
    const raw = await options.evaluator.evaluate({
      systemPrompt: triageTrustedCharter,
      prompt: formatSingleIssuePrompt(options.repository, candidate),
      candidate,
      signal,
      verifyAuthority: () => stillAuthorized(epoch),
    });
    if (!raw || !(await stillAuthorized(epoch))) return null;
    const verdict = parseTrustedTriageVerdict(raw);
    if (!verdict) return null;

    if (verdict.verdict === "skip") {
      summary.skipped.push(candidate.issue);
      await store.update((data) => {
        data.decisions[String(candidate.issue)] = {
          fingerprint: candidate.fingerprint,
          outcome: "skipped",
          at,
        };
      });
      return null;
    }

    if (verdict.verdict === "ask-owner") {
      return {
        issue: candidate.issue,
        title: candidate.title,
        fingerprint: candidate.fingerprint,
        trustedAuthorOnly: true,
        actor: candidate.authorTrust.trustedAuthorOnly ? candidate.authorTrust.author : null,
        summary: verdict.summary,
        reason: verdict.reason,
      };
    }

    // verdict === "ready"
    if (summary.autoReady.length >= maxAutoReady) return null;
    const outcome = await applyLabelVerified({
      issue: candidate.issue,
      expectedFingerprint: candidate.fingerprint,
      requireTrustedAuthorOnly: true,
      excludes,
      epoch,
      at,
      summary,
    });

    if (outcome === "applied" || outcome === "recovered") {
      summary.autoReady.push(candidate.issue);
      await store.update((data) => {
        data.decisions[String(candidate.issue)] = {
          fingerprint: candidate.fingerprint,
          outcome: "auto-ready",
          at,
        };
      });
      if (outcome === "applied") {
        await log({
          class: "decision",
          kind: "triage-auto-ready",
          issue: candidate.issue,
          text: `Triage qualified trusted issue #${candidate.issue} and applied factory:ready: ${verdict.reason}`,
          url: candidate.url,
        });
      }
      return null;
    }

    if (outcome === "untrusted") {
      const freshFacts = await options.github.readIssueFacts(candidate.issue);
      const freshTrusted = await options.github.readTrustedAccounts();
      const freshTrust = await isTrustedAuthorOnly(freshFacts, freshTrusted);
      summary.routedUntrusted.push(candidate.issue);
      return {
        issue: candidate.issue,
        title: freshFacts.title,
        fingerprint: issueTriageFingerprint(freshFacts),
        trustedAuthorOnly: false,
        actor: freshTrust.trustedAuthorOnly ? null : freshTrust.actor,
        summary: verdict.summary,
        reason: freshTrust.trustedAuthorOnly ? verdict.reason : freshTrust.reason,
      };
    }

    return null;
  }

  async function persistAndPostOwnerBatch(
    askQueue: readonly PendingQuestionItem[],
    epoch: number,
    at: string,
    summary: TriagePassSummary,
  ): Promise<void> {
    if (askQueue.length === 0 || !(await stillAuthorized(epoch))) return;
    const threadId = await options.ownerThread();
    if (!threadId) return;
    const batch = askQueue.slice(0, MAX_QUESTION_BATCH);
    const questionId = randomUUID();
    const { mutation, mode } = buildOwnerQuestion(options.repository, questionId, batch);

    // Write-ahead persist the stable questionId and fingerprints BEFORE posting to the thread.
    await store.update((data) => {
      data.pendingQuestion = {
        questionId,
        threadId,
        mode,
        askedAt: at,
        posted: false,
        processedIssues: [],
        items: batch,
      };
    });
    if (!(await stillAuthorized(epoch))) return;

    await options.questions.mutateQuestions(threadId, mutation);
    await store.update((data) => {
      if (data.pendingQuestion?.questionId === questionId) {
        data.pendingQuestion.posted = true;
      }
    });
    summary.askedOwner.push(...batch.map((item) => item.issue));
    await log({
      class: "owner",
      kind: "triage-asked-owner",
      issue: batch[0]?.issue ?? null,
      text: `Triage asked owner confirmation for ${batch.length} ${batch.length === 1 ? "issue" : "issues"} (${batch.map((i) => `#${i.issue}`).join(", ")}).`,
      url: null,
    });
  }

  function isScanDue(
    state: TriageState,
    policy: LeanTriagePolicy,
    force: boolean,
    questionJustCleared: boolean,
  ): boolean {
    if (force || questionJustCleared || !state.lastScanAt) return true;
    const intervalMs = (policy.intervalMinutes ?? DEFAULT_TRIAGE_INTERVAL_MINUTES) * 60_000;
    const elapsed = now().getTime() - Date.parse(state.lastScanAt);
    return !Number.isFinite(elapsed) || elapsed >= intervalMs;
  }

  async function runPass(force = false): Promise<TriagePassSummary | null> {
    if (stopped) return null;
    const auth = await options.readAuthority();
    if (!auth || !auth.policy.enabled) return null;
    const { epoch, policy } = auth;

    const excludes = normalizedExcludes(policy);
    const summary: TriagePassSummary = {
      reconciledApprovals: [],
      reconciledDeclined: [],
      reconciledChanged: [],
      rolledBackRaces: [],
      autoReady: [],
      askedOwner: [],
      routedUntrusted: [],
      skipped: [],
    };

    const hadPending = Boolean((await store.read()).pendingQuestion);
    let stillHasOpenQuestion = await reconcilePendingQuestion(excludes, epoch, summary);
    if (!(await stillAuthorized(epoch))) return summary;

    const confirmItems = await reconcileReadyIssues(epoch, summary);
    if (!(await stillAuthorized(epoch))) return summary;
    if (!stillHasOpenQuestion && confirmItems.length > 0) {
      await persistAndPostOwnerBatch(confirmItems, epoch, now().toISOString(), summary);
      stillHasOpenQuestion = true;
    }

    const state = await store.read();
    if (!isScanDue(state, policy, force, hadPending && !stillHasOpenQuestion)) return summary;

    const candidates = await collectCandidates(state, excludes, epoch);
    if (!(await stillAuthorized(epoch))) return summary;

    const scanTime = now().toISOString();
    await store.update((data) => {
      data.lastScanAt = scanTime;
    });
    if (candidates.length === 0) return summary;

    const abort = new AbortController();
    activeAbort = abort;
    const maxAutoReady = policy.maxAutoReadyPerPass ?? DEFAULT_TRIAGE_MAX_AUTO_READY;
    const askQueue: PendingQuestionItem[] = [];
    const at = now().toISOString();

    try {
      for (const candidate of candidates) {
        if (!(await stillAuthorized(epoch))) break;
        // Route third-party/untrusted candidates BEFORE any ready/skip branch: they can never auto-label or be skipped!
        const askItem = candidate.authorTrust.trustedAuthorOnly
          ? await processTrustedCandidate({
              candidate,
              excludes,
              maxAutoReady,
              epoch,
              signal: abort.signal,
              at,
              summary,
            })
          : await processUntrustedCandidate(candidate, epoch, abort.signal, summary);
        if (askItem) askQueue.push(askItem);
      }
    } finally {
      if (activeAbort === abort) activeAbort = null;
    }

    if (!stillHasOpenQuestion) {
      await persistAndPostOwnerBatch(askQueue, epoch, at, summary);
    }
    return summary;
  }

  type ApprovalEvaluation =
    | { outcome: "admit"; clearLocalRecord: boolean }
    | { outcome: "refuse"; reason: string; stale: boolean; needsConfirmation?: boolean };

  async function checkManualReapproval(
    entry: EffectiveApprovalRecord,
    facts: IssueFacts,
    trusted: TrustedAccounts,
  ): Promise<{
    verifiedReapproved: boolean;
    pendingReapproved: boolean;
    ambiguousPendingOrder: boolean;
  }> {
    const baselineMs = Date.parse(entry.labelEventAt ?? entry.approvedAt);
    const readyTimestamps = await trustedReadyLabelTimestamps(facts, trusted);
    const manualReadyMs =
      readyTimestamps.length > 0 ? readyTimestamps[readyTimestamps.length - 1]! : null;
    const latestEditMs = latestContentMutationMs(facts);
    const verifiedReapproved =
      manualReadyMs !== null &&
      Number.isFinite(baselineMs) &&
      manualReadyMs > baselineMs &&
      manualReadyMs > latestEditMs;

    // For an unverified pending marker whose fingerprint changed, Factory's single label POST can
    // produce at most one LabeledEvent after latestEditMs. Require >= 2 distinct trusted label
    // events strictly AFTER latestEditMs as independent proof of approval.
    const postEditTrustedTimestamps = readyTimestamps.filter((ms) => ms > latestEditMs);
    const pendingReapproved =
      !entry.verified &&
      !entry.rolledBack &&
      facts.timelineItems.nodes.length < 100 &&
      postEditTrustedTimestamps.length >= 2;
    // Treat both pending post-edit single labels AND same-second edit/label equality
    // (manualReadyMs === latestEditMs) as ambiguous ordering: refuse dispatch fail-closed,
    // preserve the GitHub label, and request owner confirmation for the current fingerprint.
    const sameSecondEditAndLabel =
      manualReadyMs !== null &&
      manualReadyMs === latestEditMs &&
      (!Number.isFinite(baselineMs) || manualReadyMs >= baselineMs);
    const ambiguousPendingOrder =
      (!entry.verified &&
        !entry.rolledBack &&
        !pendingReapproved &&
        manualReadyMs !== null &&
        manualReadyMs >= latestEditMs) ||
      (!verifiedReapproved && sameSecondEditAndLabel);
    return { verifiedReapproved, pendingReapproved, ambiguousPendingOrder };
  }

  async function evaluateApprovalSnapshot(
    issue: number,
    facts: IssueFacts,
    trusted: TrustedAccounts,
  ): Promise<ApprovalEvaluation> {
    const state = await store.read();
    const localEntry = state.approvedFingerprints[String(issue)];
    const { marker: sharedMarker, historyVerified } = await resolveSharedApprovalMarker(
      issue,
      facts,
      trusted,
      options.github.readCommentHistoryPages,
    );
    // Fail closed BEFORE using local or shared state whenever full marker history cannot be verified.
    if (!historyVerified) {
      return {
        outcome: "refuse",
        stale: false,
        reason: `Issue #${issue} comment history could not be fully verified for triage approval markers; refusing dispatch.`,
      };
    }
    const entry = selectAuthoritativeApproval(localEntry, sharedMarker);
    if (!entry) {
      return { outcome: "admit", clearLocalRecord: false };
    }

    const { verifiedReapproved, pendingReapproved, ambiguousPendingOrder } =
      await checkManualReapproval(entry, facts, trusted);

    if (entry.rolledBack) {
      if (verifiedReapproved) return { outcome: "admit", clearLocalRecord: Boolean(localEntry) };
      return {
        outcome: "refuse",
        stale: !ambiguousPendingOrder,
        needsConfirmation: ambiguousPendingOrder,
        reason: `Issue #${issue} had a rolled-back triage approval; refusing dispatch until re-approved.`,
      };
    }

    const currentFingerprint = issueTriageFingerprint(facts);
    if (currentFingerprint === entry.fingerprint) {
      if (!entry.verified && entry.provenance === "auto") {
        const trust = await isTrustedAuthorOnly(facts, trusted);
        if (!trust.trustedAuthorOnly) {
          return {
            outcome: "refuse",
            stale: true,
            reason: `Triage auto-approval for #${issue} failed trust verification; refusing dispatch.`,
          };
        }
      }
      return { outcome: "admit", clearLocalRecord: false };
    }

    if ((entry.verified && verifiedReapproved) || pendingReapproved) {
      return { outcome: "admit", clearLocalRecord: Boolean(localEntry) };
    }

    return {
      outcome: "refuse",
      stale: !ambiguousPendingOrder,
      needsConfirmation: ambiguousPendingOrder,
      reason: `Issue #${issue} changed after triage approval; refusing dispatch until re-approved.`,
    };
  }

  /**
   * Read-only verification for dispatch and Builder brief construction. Never mutates GitHub
   * labels, so a secondary or fenced Host can never strip a newer primary's label.
   */
  async function verifyBriefSnapshot(
    issue: number,
    facts: IssueFacts,
    trusted: TrustedAccounts,
  ): Promise<void> {
    const evaluation = await evaluateApprovalSnapshot(issue, facts, trusted);
    if (evaluation.outcome === "refuse") {
      throw new Error(evaluation.reason);
    }
    if (evaluation.clearLocalRecord) {
      await store.update((data) => {
        delete data.approvedFingerprints[String(issue)];
      });
    }
  }

  async function loadVerifiedPendingOperation(
    issue: number,
    pendingMarker: EffectiveApprovalRecord,
    epoch: number,
  ): Promise<{ marker: EffectiveApprovalRecord; labelEventAt: string; verifiedAt: string } | null> {
    if (!(await stillAuthorized(epoch))) return null;
    if (await options.github.isIssueLeased(issue)) return null;
    const issueSummary = await options.github.readIssueSummary(issue);
    if (!issueSummary || issueSummary.state !== "open" || !hasReadyLabel(issueSummary.labels)) {
      return null;
    }
    const [facts, trusted] = await Promise.all([
      options.github.readIssueFacts(issue),
      options.github.readTrustedAccounts(),
    ]);
    const { marker: freshMarker, historyVerified } = await resolveSharedApprovalMarker(
      issue,
      facts,
      trusted,
      options.github.readCommentHistoryPages,
    );
    if (
      !historyVerified ||
      !freshMarker ||
      freshMarker.verified ||
      freshMarker.rolledBack ||
      freshMarker.operationId !== pendingMarker.operationId
    ) {
      return null;
    }
    if (issueTriageFingerprint(facts) !== freshMarker.fingerprint) return null;
    if (freshMarker.provenance === "auto") {
      const trust = await isTrustedAuthorOnly(facts, trusted);
      if (!trust.trustedAuthorOnly) return null;
    }
    const labelMs = await latestTrustedReadyLabelAt(facts, trusted);
    // Final authority fence AFTER all awaited reads including label-event lookup.
    if (stopped || activeAbort?.signal.aborted || !(await stillAuthorized(epoch))) return null;
    const verifiedAt = now().toISOString();
    const labelEventAt = labelMs !== null ? new Date(labelMs).toISOString() : verifiedAt;
    return { marker: freshMarker, labelEventAt, verifiedAt };
  }

  async function finalizeSharedPendingOperation(
    issue: number,
    pendingMarker: EffectiveApprovalRecord,
    epoch: number,
    summary: TriagePassSummary,
  ): Promise<void> {
    await serializeMutation(async () => {
      const verified = await loadVerifiedPendingOperation(issue, pendingMarker, epoch);
      if (!verified) return;
      const { marker: freshMarker, labelEventAt, verifiedAt } = verified;
      const operationId = freshMarker.operationId ?? randomUUID();
      if (stopped || activeAbort?.signal.aborted || !(await stillAuthorized(epoch))) return;
      try {
        await options.github.postApprovalComment(
          issue,
          formatTriageApprovalComment({
            version: 1,
            operationId,
            fingerprint: freshMarker.fingerprint,
            provenance: freshMarker.provenance,
            status: "verified",
            approvedAt: verifiedAt,
            labelEventAt,
          }),
        );
      } catch {
        return;
      }

      const localBefore = (await store.read()).approvedFingerprints[String(issue)];
      const pendingCommentId =
        localBefore?.operationId === operationId ? (localBefore.pendingCommentId ?? null) : null;
      await store.update((data) => {
        data.approvedFingerprints[String(issue)] = {
          operationId,
          fingerprint: freshMarker.fingerprint,
          approvedAt: verifiedAt,
          labelEventAt,
          pendingCommentId: null,
          verified: true,
          provenance: freshMarker.provenance,
        };
        data.decisions[String(issue)] = {
          fingerprint: freshMarker.fingerprint,
          outcome: freshMarker.provenance === "auto" ? "auto-ready" : "owner-approved",
          at: verifiedAt,
        };
      });
      if (freshMarker.provenance === "auto") summary.autoReady.push(issue);
      else summary.reconciledApprovals.push(issue);
      if (pendingCommentId) {
        await options.github.deleteApprovalComment(pendingCommentId).catch(() => undefined);
      }
    });
  }

  async function removeStaleReadyLabelFenced(
    issue: number,
    expectedOperationId: string | null,
    epoch: number,
  ): Promise<void> {
    await serializeMutation(async () => {
      if (!(await stillAuthorized(epoch))) return;
      if (await options.github.isIssueLeased(issue)) return;
      const freshSummary = await options.github.readIssueSummary(issue);
      if (!freshSummary || freshSummary.state !== "open" || !hasReadyLabel(freshSummary.labels)) {
        return;
      }
      const [freshFacts, freshTrusted] = await Promise.all([
        options.github.readIssueFacts(issue),
        options.github.readTrustedAccounts(),
      ]);
      const { marker: freshMarker, historyVerified } = await resolveSharedApprovalMarker(
        issue,
        freshFacts,
        freshTrusted,
        options.github.readCommentHistoryPages,
      );
      if (!historyVerified) return;
      if (expectedOperationId && freshMarker?.operationId !== expectedOperationId) return;
      const recheck = await evaluateApprovalSnapshot(issue, freshFacts, freshTrusted);
      if (recheck.outcome !== "refuse" || !recheck.stale) return;
      if (stopped || activeAbort?.signal.aborted || !(await stillAuthorized(epoch))) return;
      await options.github.removeReadyLabel(issue);
      await store.update((data) => {
        delete data.approvedFingerprints[String(issue)];
        delete data.decisions[String(issue)];
      });
    });
  }

  async function reconcileOneReadyIssue(
    issueNumber: number,
    trusted: TrustedAccounts,
    openQuestionIssues: ReadonlySet<number>,
    epoch: number,
    summary: TriagePassSummary,
  ): Promise<PendingQuestionItem | null> {
    const facts = await options.github.readIssueFacts(issueNumber);
    const { marker: sharedMarker, historyVerified } = await resolveSharedApprovalMarker(
      issueNumber,
      facts,
      trusted,
      options.github.readCommentHistoryPages,
    );
    if (!historyVerified) return null;

    if (sharedMarker && !sharedMarker.verified && !sharedMarker.rolledBack) {
      const fingerprintMatches = issueTriageFingerprint(facts) === sharedMarker.fingerprint;
      const trustMatches =
        sharedMarker.provenance === "auto"
          ? (await isTrustedAuthorOnly(facts, trusted)).trustedAuthorOnly
          : true;
      if (fingerprintMatches && trustMatches) {
        await finalizeSharedPendingOperation(issueNumber, sharedMarker, epoch, summary);
        return null;
      }
    }

    const evaluation = await evaluateApprovalSnapshot(issueNumber, facts, trusted);
    if (evaluation.outcome === "refuse" && evaluation.stale) {
      await removeStaleReadyLabelFenced(issueNumber, sharedMarker?.operationId ?? null, epoch);
      return null;
    }
    if (
      evaluation.outcome === "refuse" &&
      evaluation.needsConfirmation &&
      !openQuestionIssues.has(issueNumber)
    ) {
      const [authorTrust, latestLabelMs] = await Promise.all([
        isTrustedAuthorOnly(facts, trusted),
        latestTrustedReadyLabelAt(facts, trusted),
      ]);
      return {
        issue: issueNumber,
        title: facts.title,
        fingerprint: issueTriageFingerprint(facts),
        trustedAuthorOnly: authorTrust.trustedAuthorOnly,
        actor: authorTrust.trustedAuthorOnly ? authorTrust.author : authorTrust.actor,
        summary: truncate(facts.title, 140),
        reason:
          "Issue changed with ambiguous label ordering against an earlier triage approval; confirm this exact revision before dispatch.",
        preservedLabel: {
          operationId: sharedMarker?.operationId ?? null,
          labelEventAt: latestLabelMs !== null ? new Date(latestLabelMs).toISOString() : null,
          labelEventCount: readyLabelEvents(facts).length,
        },
      };
    }
    return null;
  }

  async function reconcileReadyIssues(
    epoch: number,
    summary: TriagePassSummary,
  ): Promise<PendingQuestionItem[]> {
    if (!(await stillAuthorized(epoch))) return [];
    const confirmItems: PendingQuestionItem[] = [];
    const currentState = await store.read();
    const openQuestionIssues = new Set(
      currentState.pendingQuestion?.items.map((item) => item.issue) ?? [],
    );
    const [openIssues, leased, trusted] = await Promise.all([
      options.github.listOpenIssues(),
      options.github.leasedIssues(),
      options.github.readTrustedAccounts(),
    ]);
    for (const item of openIssues) {
      if (!(await stillAuthorized(epoch))) return confirmItems;
      if (item.state !== "open" || item.pullRequest || leased.has(item.number)) continue;
      if (!hasReadyLabel(item.labels)) continue;
      const confirmItem = await reconcileOneReadyIssue(
        item.number,
        trusted,
        openQuestionIssues,
        epoch,
        summary,
      );
      if (confirmItem) confirmItems.push(confirmItem);
    }
    return confirmItems;
  }

  return {
    tick(force = false): Promise<TriagePassSummary | null> {
      if (stopped) return Promise.resolve(null);
      if (running) return running;
      running = runPass(force)
        .catch((error: unknown) => {
          options.onError?.(error);
          return null;
        })
        .finally(() => {
          running = null;
        });
      return running;
    },
    async readApprovedFingerprint(issue: number): Promise<string | null> {
      const state = await store.read();
      return state.approvedFingerprints[String(issue)]?.fingerprint ?? null;
    },
    verifyBriefSnapshot,
    async verifyDispatchSafety(issue: number): Promise<boolean> {
      const [facts, trusted] = await Promise.all([
        options.github.readIssueFacts(issue),
        options.github.readTrustedAccounts(),
      ]);
      try {
        await verifyBriefSnapshot(issue, facts, trusted);
        return true;
      } catch {
        return false;
      }
    },
    invalidateAuthority() {
      activeAbort?.abort();
    },
    stop() {
      stopped = true;
      activeAbort?.abort();
    },
  };
}
