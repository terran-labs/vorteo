import { createHash, randomUUID } from "node:crypto";
import { matchesGlob } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { claimMarker, FactoryGitHubError } from "../project/claims.js";
import {
  issueBrief,
  issueTrust,
  readIssueFacts,
  readTrustedAccounts,
  type IssueFacts,
  type TrustedAccounts,
} from "../project/trust.js";
import { BuilderGitRefusal, type BuilderPublishReceipt } from "./builder-git.js";
import {
  builderPlanInstructions,
  builderReplyInstructions,
  createProjectBuilderRuntime,
  readBuilderPlanReply,
  type BuilderPublicationOptions,
  type ReplyLedger,
} from "./builder-runtime.js";
import { plan } from "./dispatcher.js";
import {
  boundPrivatePlan,
  holdsPlanClaim,
  makePrivatePlan,
  type BuilderProposal,
  type PlanClaimIdentity,
} from "./private-plan.js";
import { protectedChanges } from "./protected-paths.js";
import { acceptanceEventId } from "./router.js";
import {
  inspectPausedWorktree,
  PausedBuilderRefusal,
  verifiedBuilderPool,
} from "./machines/host-worktree-custody.js";
import { createPrimaryGateRuntime, type PrimaryGateRuntimeOptions } from "./gate-runtime.js";
import {
  disclosureReceipt,
  sameAccountDisclosure,
  sendIssueComment,
  type IssueComment,
} from "./issue-comments.js";
import { createLeanGitHub, type LeanGitHubFacts, type LeanGitHubOptions } from "./github.js";
import { GitHubWriteBudgetExceeded } from "./github-write-budget.js";
import { deriveStages, type IssueLedger } from "./issue-state.js";
import { allowsMachineAction, resolveMachineRoles } from "./machines/roles.js";
import type { ObservedSubmissionOptions } from "./machines/observed-submission.js";
import type { ClaimSnapshot } from "./machines/claims.js";
import {
  authorizePrivatePlanGo,
  createPeerPlanStore,
  createPeerSendBackReceiver,
  enqueueBoundPrivatePlan,
  privatePeerPlanEvent,
  samePrivatePlanBinding,
  servePrivatePlanApproval,
  type PrivatePlanBinding,
  type PrivatePlanMessage,
  type PrivatePlanProposal,
  type PrivatePlanSendBack,
} from "./machines/private-plan-handoff.js";
import type { PrivatePlanPeer } from "./machines/private-plan-peer.js";
import {
  createMergeGate,
  evaluateForeignReview,
  recordForeignReview,
  type MergeReviewPolicy,
  type MergeEvidence,
  type MergeIntent,
} from "./merge-gate.js";
import {
  activeIssueHold,
  isIssueJudgment,
  judgmentReceipt,
  matchesIssueJudgment,
  recordIssueJudgment,
  type IssueJudgment,
  type IssueJudgmentLedger,
} from "./issue-judgment.js";
import { createMergeIntentStore } from "./merge-intent.js";
import type { LeanProjectRuntime } from "./mode.js";
import {
  createOperationRuntime,
  ObsoletePlanDecision,
  type OperationRuntimeInput,
} from "./operation-runtime.js";
import {
  isSecurityReviewApproved,
  proveCleanRebase,
  readSecurityReviewEvidence,
  type ForeignReviewOpenEvidence,
  type RecordedForeignReview,
  type ReviewGitObjects,
  type SecurityReviewBinding,
  type SecurityReviewEvidence,
} from "./review-evidence.js";
import {
  BuilderContinuityError,
  createLocalRunnerRuntime,
  IssueAuthorityError,
  type LocalRunnerDependencies,
} from "./runner-adapters.js";
import {
  createRunnerWorkspaceResolver,
  prepareBuilderFastForward,
  fastForwardBuilderCheckout,
  type RunnerWorkspaceDependencies,
} from "./runner-workspaces.js";
import {
  runnerStatusFromAgent,
  type BoundRunnerOpenInput,
  type LaunchLedger,
  type RunnerRecord,
} from "./runners.js";
import type { PracticeObserver } from "./practice/observer.js";
import { takeMergeSighting } from "./practice/sighting.js";
import { createLeanReconciler } from "./service.js";
import {
  dryRunDiscoveries,
  rehearsalDecisions,
  type ObserveShadow,
} from "./shadow-observations.js";
import { watchdogMinutes } from "./watchdog.js";
import type {
  Acceptance,
  AdmissionFacts,
  DeliveryPort,
  DispatchAction,
  DispatchContext,
  FactoryEvent,
  IssueStage,
  Lane,
  LeanStateStore,
  Lease,
  ParkReason,
  PullFacts,
  PullRef,
  RunnerOpenInput,
  RunnerPort,
  RunnerRef,
  RunnerStatus,
  Verdict,
} from "./types.js";

type GitHubOptions = Pick<
  LeanGitHubOptions,
  | "github"
  | "machineClaims"
  | "hostDispatch"
  | "repository"
  | "here"
  | "leaseTtlMs"
  | "releaseRecipeFiles"
  | "extraChecks"
  | "requiredChecks"
>;
type RunnerServices = Omit<
  LocalRunnerDependencies,
  | "projectId"
  | "installation"
  | "repository"
  | "github"
  | "state"
  | "now"
  | "resolveWorkspace"
  | "workspaces"
>;
type WorkspaceServices = Pick<
  RunnerWorkspaceDependencies,
  "projects" | "workspaces" | "onWorkspaceChanged"
>;
type PlanPosted = Extract<FactoryEvent, { kind: "plan-posted" }>;
type OperationalServices = Pick<OperationRuntimeInput, "ownerThread" | "questions" | "push">;
type OperationActions = Omit<
  OperationRuntimeInput["actions"],
  "applyDecision" | "postSendBack" | "sendBackToBuilder"
>;

export interface SecurityReviewJob {
  /** Stable daemon key. A lost launch response must return the same dedicated runner on retry. */
  key: string;
  projectId: string;
  repository: string;
  issue: number;
  headSha: string;
  sensitivePaths: readonly string[];
  builder: RunnerRef;
  primaryReviewer: RunnerRef;
  prompt: string;
}

export interface SecurityReviewPort {
  /** Use a clean, read-only Claude checkout with a durable security-purpose launch binding. */
  open(job: SecurityReviewJob): Promise<SecurityReviewBinding | null>;
  /** Read only this bound agent's own final assistant reply when its turn finishes. */
  result(
    binding: SecurityReviewBinding,
  ): Promise<{ kind: "waiting" | "gone" } | { kind: "finished"; reply: string }>;
  close(binding: SecurityReviewBinding): Promise<void>;
}

export interface LeanRuntimeOptions extends GitHubOptions {
  privatePlanPeer?: PrivatePlanPeer;
  hostSourceForHead?: ObservedSubmissionOptions["sourceForHead"];
  /** Explicit owner-pause cleanup, fenced independently of normal issue writes. */
  pausedMachineCleanup?: PausedMachineCleanup;
  machineBatches?(
    readInputs: ReturnType<typeof createLeanGitHub>["readIssueGateInputs"],
    readSecondaryInputs: ReturnType<typeof createLeanGitHub>["readIssueGateInputs"],
  ): {
    readyForAcceptance(issue: number, head: string): Promise<boolean>;
    reconcileSecondary(issue: number): Promise<boolean>;
  };
  /** Optional revision-bound triage approval check run on the exact facts snapshot passed to the Builder brief. */
  verifyTriageApproval?: (facts: IssueFacts, trusted: TrustedAccounts) => Promise<void>;
  machineReviewPolicy?(): Promise<MergeReviewPolicy | null>;
  machineRunnerPlacement?(): Promise<{ configCommit: string; placement: "host" } | null>;
  projectId: string;
  /** The admitted issue assigned to this rollout of the runtime. */
  issue: number;
  paseoHome: string;
  state: LeanStateStore;
  now(): Date;
  /** A fresh local authority read. This must not wait on a provider or GitHub request. */
  executionMode(): Promise<LeanExecutionMode>;
  observeShadow?: ObserveShadow;
  /** Practice mode, present only for a project that is bound to a saved graph. */
  practice?: PracticeObserver;
  runner: RunnerServices;
  workspace: WorkspaceServices;
  builderPublication?: BuilderPublicationOptions;
  operations: OperationalServices;
  operationActions: OperationActions;
  /** The single primary controls these epochs. No fallback lane holder is assumed. */
  laneEpoch(lane: Lane): Promise<number | null>;
  fenceLane(lane: Lane, epoch: number): Promise<boolean>;
  canClaim?(): Promise<boolean>;
  context(): Promise<Pick<DispatchContext, "capacity" | "config">>;
  /** Enqueue using a persistent dedupe key and wait for admission to the verified recipient. */
  enqueue(runner: RunnerRef, text: string, key: string): Promise<boolean>;
  primaryGates?: Pick<PrimaryGateRuntimeOptions, "primary" | "execution">;
  securityReview?: SecurityReviewPort;
  /** A verified daemon Git object database populated from the exact repository refs. */
  reviewObjects?(input: {
    issue: number;
    baseSha: string;
    headSha: string;
  }): Promise<ReviewGitObjects | null>;
  /** Read the project policy from the trusted default branch. Absent means independent accounts. */
  allowSameAccount?(): Promise<boolean>;
  mergeMethod?: "MERGE" | "SQUASH";
  delivery?: DeliveryPort;
}

export interface PausedClaimRelease {
  issue: number;
  claimRevision: string;
  claimGeneration: string;
  savedHead: string;
}

export interface PausedCleanupOutcome {
  issue: number;
  claimGeneration: string | null;
  archivedBuilderId?: string;
  result: { kind: "released"; savedHead: string } | { kind: "blocked"; reason: string };
}

export interface PausedMachineCleanup {
  assertPaused(): Promise<void>;
  release(input: PausedClaimRelease): Promise<void>;
  record(input: PausedCleanupOutcome): Promise<void>;
}

export type LeanExecutionMode = "live" | "dry-run" | "review-rehearsal" | "fenced";

function executing(mode: LeanExecutionMode): boolean {
  return mode === "live" || mode === "review-rehearsal";
}

function guardedOperations(
  options: Pick<LeanProjectOptions, "operations" | "executionMode">,
): OperationalServices {
  const { questions, push } = options.operations;
  return {
    ...options.operations,
    questions: {
      readQuestions: (agentId) => questions.readQuestions(agentId),
      async mutateQuestions(agentId, mutation) {
        if (!executing(await options.executionMode()))
          throw new Error("Factory execution is fenced.");
        return questions.mutateQuestions(agentId, mutation);
      },
    },
    push: push
      ? {
          async send(payload) {
            if (!executing(await options.executionMode()))
              throw new Error("Factory execution is fenced.");
            await push.send(payload);
          },
        }
      : undefined,
  };
}

function executionState(
  options: Pick<LeanProjectOptions, "state" | "executionMode">,
): LeanStateStore {
  return {
    read: (projectId) => options.state.read(projectId),
    async mutate(projectId, change, revision) {
      if (!executing(await options.executionMode()))
        throw new Error("Factory execution is fenced.");
      return options.state.mutate(projectId, change, revision);
    },
  };
}

const builderBusyReason = "Waiting for the assigned Builder to finish its active turn.";

type PlanRecord = NonNullable<AdmissionFacts["plan"]>;
type NonMergeAction = Exclude<DispatchAction, { kind: "merge" }>;
type OpenEvidence = Extract<MergeEvidence, { kind: "open" }>;
interface RuntimeGo {
  direct?: boolean;
  reviewPlanDelivered?: boolean;
  plan: PlanRecord;
  at: string;
  builderAgentId?: string;
  claimGeneration?: string;
}

interface BuilderPublicationWait {
  agentId: string;
  reason: string;
  questionId: string;
}

interface RuntimeLedger extends IssueLedger, IssueJudgmentLedger {
  builderPublicationWaits?: Record<string, BuilderPublicationWait>;
  runners: LaunchLedger["runners"];
  pendingRunnerLaunches?: LaunchLedger["pendingRunnerLaunches"];
  builderPublications?: Record<string, BuilderPublishReceipt>;
  runtimeGo?: Record<string, RuntimeGo>;
  runtimeForeignReviews?: Record<string, RecordedForeignReview>;
  runtimeBuilderHead?: Record<string, { planId: string; head: string }>;
  runtimePlanApproval?: Record<string, PlanRecord>;
  runtimeRepairs?: Record<string, true>;
  runtimeReviewBases?: Record<string, { pullNumber: number; baseSha: string }>;
  runtimeMerges?: Record<string, { head: string; mergeSha: string; settled: boolean }>;
  runtimeParks?: Record<string, { stageKey: string; reason: ParkReason }>;
  runtimeSecurityReviews?: Record<string, SecurityJobRecord>;
  mergeIntents?: Record<string, MergeIntent>;
}

interface BuilderAuthorization {
  posted: PlanRecord;
  head: string;
  peerBinding?: PrivatePlanBinding;
  direct?: boolean;
}

interface PausedBuilderStop {
  issue: number;
  here: string;
  now(): Date;
  cleanup: PausedMachineCleanup;
  readClaim(): Promise<ClaimSnapshot | null>;
  localBuilder(): Promise<RunnerRef>;
  quiesce(builder: RunnerRef): Promise<void>;
  savedHead(builder: RunnerRef, generation: string, archived?: true): Promise<string>;
  archive(builder: RunnerRef): Promise<void>;
}

/** The owner has already persisted pause. Normal intake and Builder writes stay fenced. */
export async function finishPausedMachineBuilder(input: PausedBuilderStop): Promise<void> {
  const { cleanup, issue, here } = input;
  let generation: string | null = null;
  let archivedBuilderId: string | undefined;
  let fallback = "The owner pause could not be verified.";
  let result: PausedCleanupOutcome["result"];
  try {
    await cleanup.assertPaused();
    fallback = "The current signed claim could not be verified.";
    const initial = await input.readClaim();
    if (!initial || initial.record.released || initial.record.installation !== here) return;
    generation = initial.record.generation;
    if (initial.record.expiresAt * 1000 <= +input.now())
      throw new PausedBuilderRefusal("The signed claim expired before cleanup could begin.");
    fallback = "The local Builder could not be safely stopped.";
    const builder = await input.localBuilder();
    await input.quiesce(builder);
    fallback = "The Builder's saved branch could not be verified.";
    const head = await input.savedHead(builder, generation);
    const current = await input.readClaim();
    if (
      !current ||
      current.record.released ||
      current.record.installation !== here ||
      current.record.generation !== generation ||
      current.record.expiresAt * 1000 <= +input.now()
    ) {
      throw new PausedBuilderRefusal(
        "The signed claim changed while the Builder's work was checked.",
      );
    }
    await cleanup.assertPaused();
    fallback = "The verified Builder session could not be closed.";
    await input.archive(builder);
    archivedBuilderId = builder.agentId;
    fallback = "The Builder's workspace could not be rechecked after closure.";
    if ((await input.savedHead(builder, generation, true)) !== head)
      throw new PausedBuilderRefusal("The saved head changed while the Builder was closing.");
    fallback = "The saved head and signed claim revision could not be confirmed for release.";
    await cleanup.release({
      issue,
      claimRevision: current.revision,
      claimGeneration: generation,
      savedHead: head,
    });
    result = { kind: "released", savedHead: head };
  } catch (error) {
    result = {
      kind: "blocked",
      reason: error instanceof PausedBuilderRefusal ? error.message : fallback,
    };
  }
  await cleanup.record({ issue, claimGeneration: generation, archivedBuilderId, result });
}

interface SecurityJobRecord {
  key: string;
  binding: SecurityReviewBinding;
  evidence: SecurityReviewEvidence | null;
  closed: boolean;
}

type SecuritySubject = Pick<
  SecurityReviewJob,
  "key" | "headSha" | "sensitivePaths" | "builder" | "primaryReviewer"
>;

interface VerifiedHostedChecks {
  hosted: "passing" | "absent";
  configCommit: string;
}

class SecondaryRecoveryRefusal extends Error {}

const fullHead = z.string().regex(/^[a-f0-9]{40}$/);
const lanes: Lane[] = ["intake", "merge", "delivery", "releaseBuild", "mechanic"];
const minute = 60_000;
const loopDeadlineKey = "watchdog:loop";
const waitStages = z.enum([
  "queued",
  "claimed",
  "planning",
  "plan-ready",
  "deferred",
  "building",
  "checks",
  "review",
  "repair",
  "accepting",
  "sent-back",
  "approved",
  "merged",
  "parked",
  "blocked",
]);
type WaitStage = z.infer<typeof waitStages>;
const stageMinutes: Record<WaitStage, number> = {
  ...watchdogMinutes,
  parked: 45,
  blocked: watchdogMinutes.escalation,
};

function waitPrefix(issue: number): string {
  return `runtime-wait:${issue}:`;
}

function waitKey(issue: number, stage: WaitStage, ...generation: unknown[]): string {
  return `${waitPrefix(issue)}${stage}:${key(...generation)}`;
}

function describeIssueWait(deadline: string): { issue: number; stage: WaitStage } | null {
  const match = /^runtime-wait:(\d+):([^:]+):[a-f0-9]{64}$/.exec(deadline);
  if (!match) return null;
  const stage = waitStages.safeParse(match[2]);
  return stage.success ? { issue: Number(match[1]), stage: stage.data } : null;
}

function capacityWaitKey(issue: number): string {
  return waitKey(issue, "queued", "capacity");
}

function isCapacityWait(id: string): boolean {
  const target = describeIssueWait(id);
  return target?.stage === "queued" && id === capacityWaitKey(target.issue);
}

const claimantStages = new Set<WaitStage>([
  "claimed",
  "planning",
  "plan-ready",
  "building",
  "deferred",
  "parked",
]);

function describeClaimantWait(id: string) {
  const [wait, generation] = id.split(":claim:");
  const target = describeIssueWait(wait);
  if (!generation || !target || !claimantStages.has(target.stage)) return null;
  return { ...target, generation };
}

function stageWait(
  issue: number,
  stage: IssueStage | undefined,
  admission: AdmissionFacts | undefined,
) {
  if (!stage || stage.kind === "foreign") return null;
  const runners = [
    "lead" in stage ? stage.lead?.agentId : null,
    "reviewer" in stage ? stage.reviewer?.agentId : null,
    "session" in stage ? stage.session?.agentId : null,
  ];
  const planId = admission?.plan?.revision ?? null;
  let head = "mergeSha" in stage ? stage.mergeSha : null;
  if ("pr" in stage) head = stage.pr.headSha;
  const generation = [
    head,
    runners,
    planId,
    "overlapsIssue" in stage ? stage.overlapsIssue : null,
    "reason" in stage ? stage.reason : null,
  ];
  return {
    id: waitKey(issue, stage.kind, ...generation),
    duration: stageMinutes[stage.kind] * minute,
  };
}

function runnerWait(issue: number, runner: RunnerRef, status: RunnerStatus | undefined) {
  if (status?.kind === "quota") {
    return {
      id: waitKey(issue, "parked", runner.agentId, "quota", status.resetsAt),
      duration: 10 * minute,
    };
  }
  if (status?.kind === "detached" || status?.kind === "error") {
    return { id: waitKey(issue, "parked", runner.agentId, status.kind), duration: 5 * minute };
  }
  return null;
}

/** Arm reconciliation and escalation deadlines before waiting for provider or GitHub reads. */
async function syncProjectWaits(
  state: LeanStateStore,
  projectId: string,
  now: () => Date,
  { recordLoop = true }: { recordLoop?: boolean } = {},
): Promise<void> {
  const previous = await state.read(projectId);
  const unanswered = new Set(
    previous.escalations
      .filter((entry) => entry.answeredAt === null)
      .map((entry) => `escalation:${entry.id}`),
  );
  const overdueEscalations = Object.keys(previous.deadlines).some(
    (name) => name.startsWith("escalation:") && !unanswered.has(name),
  );
  const missingEscalation = [...unanswered].some((name) => !previous.deadlines[name]);
  if (
    (!recordLoop ||
      (previous.loopBeat && previous.deadlines[loopDeadlineKey]?.since === previous.loopBeat)) &&
    !overdueEscalations &&
    !missingEscalation
  )
    return;
  await state.mutate(projectId, (data) => {
    if (recordLoop) {
      const beat = (data.loopBeat ??= now().toISOString());
      if (data.deadlines[loopDeadlineKey]?.since !== beat) {
        data.deadlines[loopDeadlineKey] = {
          since: beat,
          deadline: new Date(Date.parse(beat) + watchdogMinutes.loop * minute).toISOString(),
          firedAt: null,
          breaches: 1,
        };
      }
    }
    const open = new Set<string>();
    for (const entry of data.escalations) {
      if (entry.answeredAt !== null) continue;
      const name = `escalation:${entry.id}`;
      open.add(name);
      data.deadlines[name] ??= {
        since: entry.openedAt,
        deadline: new Date(
          Date.parse(entry.openedAt) + watchdogMinutes.escalation * minute,
        ).toISOString(),
        firedAt: null,
        breaches: 0,
      };
    }
    for (const name of Object.keys(data.deadlines)) {
      if (name.startsWith("escalation:") && !open.has(name)) delete data.deadlines[name];
    }
  });
}

function reviewReply(head: string, reply: string, reviewer: RunnerRecord): Verdict | null {
  const [header, ...lines] = reply.trim().split(/\r?\n/);
  const approved = header === `APPROVE ${head}`;
  const findings = lines.join("\n").trim();
  const rejected = header === `Review ${head}` && /^\d+\.\s+\S/m.test(findings);
  if (!approved && !rejected) return null;
  return {
    sha: head,
    reviewer,
    approved,
    findings: approved ? null : findings,
    scope: reviewer.reviewScope,
    source: "local-runner",
  };
}

function key(...parts: unknown[]): string {
  return createHash("sha256").update(JSON.stringify(parts)).digest("hex");
}

function issueWaitReason(
  stage: IssueStage | undefined,
  entry: AdmissionFacts | undefined,
  claimStatus?: string,
) {
  if (stage?.kind === "blocked") return stage.reason;
  if (!entry?.plan && claimStatus === "held")
    return "Waiting for a fresh private Builder plan bound to this claim and branch head.";
  return null;
}

/** Reattach saved sessions without treating their historical plan as a new approval. */
export async function reattachPlanBlockedRunners(
  runners: Pick<RunnerPort, "reattach">,
  saved: RunnerRef[],
  verifyClaim: () => Promise<boolean>,
): Promise<string> {
  const blocked = "Go and publication require a private Builder plan for this claim.";
  if (!(await verifyClaim()))
    return `Factory cannot reattach while the original issue claim is unverified. ${blocked}`;
  if (!saved.length) return `No saved runner can be reattached to this advanced branch. ${blocked}`;
  const attempts = await Promise.allSettled(saved.map((runner) => runners.reattach([runner])));
  const verified = attempts.every(
    (result, index) =>
      result.status === "fulfilled" &&
      result.value.attached.some((runner) => runner.agentId === saved[index]?.agentId),
  );
  if (!verified)
    return `Factory could not verify every saved runner and its original worktree. ${blocked}`;
  return `Factory reattached the saved runner on the original claim. ${blocked}`;
}

function sameFiles(left: readonly string[], right: readonly string[]): boolean {
  return isDeepStrictEqual([...left].sort(), [...right].sort());
}

export function createLeanRuntime(options: LeanRuntimeOptions, shared?: LeanOperationGroup) {
  const { projectId, issue, here, github, repository, now } = options;
  const state = executionState(options);
  if (!Number.isSafeInteger(issue) || issue < 1)
    throw new Error("Factory needs a valid assigned issue.");
  const branch = `factory/issue-${issue}`;
  const planScope = { projectId, repository, installation: here, issue, branch };
  const root = `repos/${repository}`;
  const statuses = new Map<string, RunnerStatus>();
  const attemptedRunnerWaits = new Set<string>();
  const requestedRetries = new Set<string>();
  const quotaResetAttempts = new Set<string>();
  interface VerifiedLeadContinuity {
    agentId: string;
    attemptId: string;
    baseSha: string;
    head: string;
    planRevision: string | null;
    goPlanRevision: string | null;
    targetHead: string | null;
  }
  const deferredLeadReattach = new Set<string>();
  const pendingLeadRestore = new Map<string, VerifiedLeadContinuity>();
  const listeners = new Set<() => void>();
  const wake = () => listeners.forEach((listener) => listener());
  const ledger = (): Promise<RuntimeLedger> => state.read(projectId);
  const live = async () => !stopped && (await options.executionMode()) === "live";
  const active = async () => !stopped && executing(await options.executionMode());
  const fenceMerge = async (epoch: number) =>
    (await live()) &&
    !activeIssueHold(await ledger(), issue, now()) &&
    options.fenceLane("merge", epoch);
  const currentMergeEpoch = async () => ((await live()) ? options.laneEpoch("merge") : null);
  const intent = createMergeIntentStore(state, projectId, fenceMerge);
  let stopped = false;
  let privatePlanRecoveryWait: string | null = null;

  async function holds(lane: Lane): Promise<boolean> {
    const mode = await options.executionMode();
    if (stopped || !executing(mode)) return false;
    if (
      mode === "review-rehearsal" &&
      (lane === "merge" || lane === "delivery" || lane === "releaseBuild")
    )
      return false;
    const epoch = await options.laneEpoch(lane);
    return epoch !== null && (await options.fenceLane(lane, epoch));
  }

  async function primaryAuthority() {
    if (options.hostDispatch) return (await active()) && (await options.hostDispatch.isPrimary());
    if (!options.machineClaims) return holds("intake");
    return (await active()) && (await options.machineClaims.isPrimary());
  }
  const peerPlans = createPeerPlanStore(state, projectId, issue);

  async function secondaryPrimary(): Promise<string | null> {
    if (!options.hostDispatch || !(await claimantAuthority())) return null;
    const { config } = await options.context();
    const { roles } = resolveMachineRoles(config, here);
    if (!roles?.canClaim || roles.primary === here) return null;
    const peer = options.privatePlanPeer;
    if (!roles.directSecondary && !(peer?.installation === here && peer.hasPeer(roles.primary)))
      return null;
    return roles.primary;
  }

  async function builderAuthority(): Promise<boolean> {
    return (await holds("intake")) || Boolean(await secondaryPrimary());
  }

  async function claimantAuthority() {
    if (!options.canClaim) return holds("intake");
    return (await active()) && (await options.canClaim());
  }

  async function context(): Promise<DispatchContext> {
    const data = await options.context();
    const held = await Promise.all(lanes.map(async (lane) => ((await holds(lane)) ? lane : null)));
    const lanesHeld = new Set(held.filter((lane) => lane !== null));
    return { ...data, here, now: now(), lanesHeld, canClaim: await claimantAuthority() };
  }

  function requireIssue(number: number): void {
    if (number !== issue)
      throw new Error("The operation doesn't belong to the assigned Factory issue.");
  }

  async function get<T>(route: string, schema: z.ZodType<T>): Promise<T> {
    const response = await github.rest("GET", route);
    if (response.status !== 200)
      throw new FactoryGitHubError("GitHub refused the Factory runtime read.");
    return schema.parse(response.body);
  }

  function savedRunner(
    data: RuntimeLedger,
    agentId: string,
    role: RunnerRef["role"],
  ): RunnerRecord | null {
    const candidate: RunnerRecord | undefined = data.runners[agentId];
    if (
      candidate?.agentId !== agentId ||
      candidate.issue !== issue ||
      candidate.role !== role ||
      candidate.serverId !== null
    )
      return null;
    return candidate;
  }

  function builder(data: RuntimeLedger): RunnerRecord | null {
    const entries = Object.values(data.runners).filter(
      (entry) =>
        entry.issue === issue &&
        entry.role === "lead" &&
        entry.serverId === null &&
        entry.closedAt === null,
    );
    return entries.sort((a, b) => b.attempt - a.attempt)[0] ?? null;
  }

  function foreignReviewKey(verdict: Verdict, generation: string): string {
    return key(issue, verdict.sha, generation, verdict.reviewer.agentId);
  }

  async function fromForeignReviewer(
    data: RuntimeLedger,
    head: string,
    verdict: Verdict,
    reviewer: RunnerRecord,
  ) {
    const launch = reviewer.foreignReviewLaunch;
    const binding = verdict.sha === head && launch ? await foreignBinding(head) : null;
    if (!binding || !launch) return { lead: null, reviewer, verdict: null };
    const recorded =
      data.runtimeForeignReviews?.[foreignReviewKey(verdict, binding.submission.generation)];
    return {
      lead: null,
      reviewer,
      verdict: recorded ? verdict : null,
      reviewPolicy: binding.policy,
      foreignReview: {
        submission: binding.submission,
        launch,
        recorded,
        ...(binding.hostProof ? { hostProof: binding.hostProof } : {}),
      },
    };
  }

  async function fromReviewer(
    data: RuntimeLedger,
    head: string,
  ): Promise<
    Pick<
      OpenEvidence,
      "lead" | "reviewer" | "verdict" | "reviewPolicy" | "foreignReview" | "reviewAccountSelection"
    >
  > {
    const verdict = data.localVerdicts?.[issue];
    const reviewer = verdict ? savedRunner(data, verdict.reviewer.agentId, "reviewer") : null;
    if (reviewer?.foreignReviewLaunch && verdict)
      return fromForeignReviewer(data, head, verdict, reviewer);
    const provenance = reviewer?.reviewAccountSelection;
    const bound =
      provenance?.issue === issue &&
      provenance.headSha === head &&
      provenance.reviewerAgentId === reviewer?.agentId;
    const accountAllowed =
      provenance?.mode !== "same-account" || (await options.allowSameAccount?.()) === true;
    const review = verdict?.sha === head && bound && accountAllowed ? verdict : null;
    const lead = provenance ? savedRunner(data, provenance.builderAgentId, "lead") : null;
    return {
      lead,
      reviewer,
      verdict: review,
      ...(bound ? { reviewAccountSelection: provenance } : {}),
    };
  }

  async function exactApproval(data: RuntimeLedger, head: string) {
    const last = data.acceptances[issue]?.at(-1);
    const current = boundPrivatePlan(data, planScope, head, await machinePlanClaim());
    const reviewed = await fromReviewer(data, head);
    const revision = current?.record.revision ?? reviewed.foreignReview?.hostProof?.planRevision;
    const acceptance =
      revision && last?.sha === head && last.planRevision === revision ? last : null;
    const acceptanceSession = acceptance
      ? savedRunner(data, acceptance.session, "foreman-op")
      : null;
    const policy = await hostReviewPolicy();
    return {
      ...(policy ? { reviewPolicy: policy } : {}),
      ...reviewed,
      acceptance,
      acceptanceSession,
    };
  }

  async function readApproval(number: number, head: string) {
    requireIssue(number);
    const data = await ledger();
    const exact = await exactApproval(data, head);
    const priorHead = data.localVerdicts?.[issue]?.sha;
    if (!options.reviewObjects || !priorHead || priorHead === head || !(await live())) return exact;
    const previous = await exactApproval(data, priorHead);
    const { lead, reviewer, verdict, acceptance, acceptanceSession, reviewAccountSelection } =
      previous;
    const base = data.runtimeReviewBases?.[key(issue, priorHead)];
    if (
      !base ||
      !lead ||
      !reviewer ||
      !verdict?.approved ||
      acceptance?.outcome !== "accepted" ||
      !acceptanceSession
    ) {
      return exact;
    }
    const current = await readyProofTarget(head);
    if (!current || current.pullNumber !== base.pullNumber) return exact;
    const objects = await options.reviewObjects(current);
    if (!objects) return exact;
    const result = await proveCleanRebase(
      objects,
      {
        issue,
        ...base,
        headSha: priorHead,
        builder: lead,
        reviewer,
        verdict,
        acceptance,
        acceptanceSession,
        reviewAccountSelection,
      },
      current,
    );
    return result.proved ? { ...previous, rebaseProof: result.proof } : exact;
  }

  async function reportOwner(kind: string, detail: string): Promise<void> {
    if (!(await holds("intake"))) return;
    const id = key(projectId, issue, kind, detail);
    const data = await ledger();
    if (data.escalations.some((entry) => entry.id === id)) return;
    const escalation = await state.mutate(projectId, (current) => {
      const existing = current.escalations.find((entry) => entry.id === id);
      if (existing) return existing;
      const entry = {
        id,
        kind: "escalation" as const,
        question: `How should Factory proceed with issue #${issue}?`,
        why: detail,
        options: ["Keep the issue blocked", "Resolve the issue manually"],
        recommended: "Keep the issue blocked",
        blocksIssues: [issue],
        eventIds: [],
        openedAt: now().toISOString(),
        answeredAt: null,
        answer: null,
      };
      current.escalations.push(entry);
      return entry;
    });
    await operations.runtime.notifyEscalation(escalation);
  }

  async function saveMerge(head: string, mergeSha: string, settled: boolean): Promise<void> {
    if (!(await live())) return;
    const { runtimeMerges, mergeIntents: intents = {} } = await ledger();
    const prior = runtimeMerges?.[issue];
    if (prior?.head === head && prior.mergeSha === mergeSha && (prior.settled || !settled)) return;
    await state.mutate(projectId, (data: RuntimeLedger) => {
      const merges = (data.runtimeMerges ??= {});
      const recorded = merges[issue];
      if (recorded && (recorded.head !== head || recorded.mergeSha !== mergeSha)) {
        throw new Error("Factory recorded a different merge for this issue.");
      }
      merges[issue] = { head, mergeSha, settled };
      if (settled && data.leases[issue]) data.leases[issue].released = true;
    });
    if (settled) {
      try {
        options.practice?.look((at) => takeMergeSighting({ issue, head, intents, at }));
      } catch {
        // As in a pass: the merge is recorded, whatever becomes of who looks on.
      }
    }
    if (settled) await syncIssueWaits(null);
  }

  const adapter = createLeanGitHub({
    ...options,
    scopeIssue: issue,
    async pushSavedMachineWork(number, expected) {
      requireIssue(number);
      const open = await liveRunners();
      if (open.some((runner) => runner.role === "lead") || !expected.workHead)
        throw new Error(
          "Quiesce the Builder and verify its pushed work before releasing the claim.",
        );
      return expected.workHead;
    },
    ...intent,
    currentMergeEpoch,
    fenceMerge,
    readApproval,
    async readApprovedForeignPlan(binding) {
      const saved = await primaryPlan(binding);
      if (!saved?.approved) return null;
      return {
        planRevision: saved.proposal.binding.planRevision,
        approvedPaths: saved.proposal.files,
      };
    },
    async reportProtectedChange(number, paths) {
      if (number !== issue) return;
      await reportOwner(
        "protected-change",
        `The pull request changes protected files: ${[...paths].sort().join(", ")}.`,
      );
    },
    async readClaim(number) {
      requireIssue(number);
      return (await ledger()).runtimeClaims?.[issue];
    },
    async writeClaim(number, claim) {
      requireIssue(number);
      if (!(await holds("intake"))) throw new Error("Factory intake is fenced.");
      await state.mutate(projectId, (data: RuntimeLedger) => {
        const claims = (data.runtimeClaims ??= {});
        if (claim) claims[issue] = claim;
        else delete claims[issue];
      });
    },
    async readPlan(number, head) {
      requireIssue(number);
      return (
        boundPrivatePlan(await ledger(), planScope, head, await machinePlanClaim())?.record ?? null
      );
    },
    async readGo(number, posted) {
      if (number !== issue) return null;
      const go = (await ledger()).runtimeGo?.[issue];
      if (!posted.revision || !go || !isDeepStrictEqual(go.plan, posted)) return null;
      if (protectedChanges(posted.files, await options.releaseRecipeFiles()).length) return null;
      if (
        adapter.machineLease &&
        (!go.builderAgentId ||
          !go.claimGeneration ||
          go.claimGeneration !== (await machineBuilderGeneration(issue)) ||
          !localHostBuilder(await ledger(), go.builderAgentId))
      )
        return null;
      return { at: go.at, files: go.plan.files };
    },
    async recordMerge(merge) {
      requireIssue(merge.issue);
      if (!(await fenceMerge(merge.epoch))) return { done: false, reason: "The merge lane moved." };
      await saveMerge(merge.headSha, merge.mergeSha, false);
      return { done: true };
    },
  });

  async function readAuthorizedGateInputs(number: number, head: string) {
    if (number !== issue || activeIssueHold(await ledger(), issue, now())) return null;
    if (!options.hostDispatch) return adapter.readIssueGateInputs(number, head);
    if (!(await primaryAuthority())) return null;
    const placement = await hostPlacement();
    if (!placement) return null;
    const input = await adapter.readIssueGateInputs(number, head);
    if (!input?.trusted || input.configCommit !== placement.configCommit) return null;
    const facts = await adapter.readFacts([number]);
    if (await verifyLease(facts)) return input;
    const policy = await hostReviewPolicy();
    if (policy?.configCommit !== input.configCommit) return null;
    return (await hostForeignBinding(input.head, policy)) ? input : null;
  }

  const batches = options.machineBatches?.(readAuthorizedGateInputs, async (number, head) => {
    if (number !== issue || !(await live())) return null;
    if (activeIssueHold(await ledger(), issue, now())) return null;
    const placement = await hostPlacement();
    const input = await adapter.readIssueGateInputs(number, head);
    return input?.configCommit === placement?.configCommit ? input : null;
  });
  async function expectedReviewerProviderType(): Promise<string> {
    const fromPolicy = (await hostReviewPolicy())?.providerType;
    if (fromPolicy) return fromPolicy;
    return options.runner.requiredProviderTypes?.reviewer ?? "claude";
  }

  const recipeGates = options.primaryGates
    ? createPrimaryGateRuntime({
        ...options.primaryGates,
        projectId,
        repository,
        state,
        here,
        now,
        holdsPrimary: primaryAuthority,
        readInputs: readAuthorizedGateInputs,
        async approvedClaudeHead(number, head) {
          requireIssue(number);
          const [approval, expectedProviderType] = await Promise.all([
            exactApproval(await ledger(), head),
            expectedReviewerProviderType(),
          ]);
          const launch = approval.reviewAccountSelection ?? approval.foreignReview?.launch;
          if (
            approval.verdict?.approved !== true ||
            approval.verdict.source !== "local-runner" ||
            !approval.reviewer?.providerType ||
            approval.reviewer.providerType !== expectedProviderType ||
            approval.reviewer.agentId === approval.lead?.agentId ||
            launch?.reviewerAgentId !== approval.reviewer.agentId
          )
            return null;
          return launch.daemonCreated && launch.clean && launch.nonChild && launch.freshSession
            ? head
            : null;
        },
      })
    : null;

  async function phaseChecks(
    head: string,
    phase: "before-review" | "complete",
  ): Promise<VerifiedHostedChecks | null> {
    const input = await readAuthorizedGateInputs(issue, head);
    if (!input?.trusted || input.protectedPaths.length) return null;
    const hosted = input.hostedChecks;
    if (hosted !== "passing" && hosted !== "absent") return null;
    const verified = { hosted, configCommit: input.configCommit };
    if (!recipeGates) return input.commands.length === 0 && hosted === "passing" ? verified : null;
    const progress =
      phase === "before-review"
        ? await recipeGates.beforeReview(issue, head)
        : await recipeGates.readyForAcceptance(issue, head);
    return progress.kind === "ready" &&
      progress.head === head &&
      progress.configCommit === input.configCommit
      ? verified
      : null;
  }

  function checksWithRecipe(
    checks: PullFacts["checks"],
    verified: VerifiedHostedChecks | null,
  ): PullFacts["checks"] {
    if (checks === "failing") return "failing";
    if (!verified) return "pending";
    if (checks === "pending" && verified.hosted !== "absent") return "pending";
    return "passing";
  }

  async function readyProofTarget(head: string) {
    const facts = await adapter.readFacts([issue]);
    const pull = issuePull(facts);
    if (pull?.head !== head) return null;
    const verified = await phaseChecks(head, "complete");
    if (verified?.configCommit !== facts.defaultBranchSha) return null;
    if (checksWithRecipe(pull.checks, verified) !== "passing") return null;
    return {
      issue,
      pullNumber: pull.number,
      baseSha: facts.defaultBranchSha,
      headSha: head,
      checksHeadSha: pull.head,
      checks: "passing" as const,
    };
  }

  async function verifyLease(data: LeanGitHubFacts): Promise<Lease | null> {
    const localClaims = data.leases.filter((lease) => lease.issue === issue && !lease.released);
    const lease = localClaims.length === 1 ? localClaims[0] : null;
    if (lease?.installation !== here || Date.parse(lease.expiresAt) <= +now()) return null;
    if (adapter.machineLease || options.hostDispatch) return lease;
    const claim = (await ledger()).runtimeClaims?.[issue];
    return claim?.status === "held" && claim.branch === branch ? lease : null;
  }

  function issuePull(facts: LeanGitHubFacts): PullFacts | null {
    return facts.pulls.find((pull) => pull.sameRepo && pull.branch === branch) ?? null;
  }

  async function sensitive(files: readonly string[]): Promise<string[]> {
    const { config } = await options.context();
    const patterns = z.array(z.string()).parse(config?.sensitivePaths ?? []);
    return files.filter((file) => patterns.some((pattern) => matchesGlob(file, pattern)));
  }

  async function securitySubject(head: string, matches: string[]): Promise<SecuritySubject | null> {
    const approval = await readApproval(issue, head);
    if (!approval.lead || !approval.reviewer || approval.verdict?.approved !== true) return null;
    const paths = [...new Set(matches)].sort();
    const issueBuilder = approval.lead;
    const primaryReviewer = approval.reviewer;
    return {
      key: key(
        projectId,
        repository,
        issue,
        head,
        paths,
        issueBuilder.agentId,
        primaryReviewer.agentId,
      ),
      headSha: head,
      sensitivePaths: paths,
      builder: issueBuilder,
      primaryReviewer,
    };
  }

  async function securityReady(head: string, paths: readonly string[]): Promise<boolean> {
    const matches = await sensitive(paths);
    if (!matches.length) return true;
    const subject = await securitySubject(head, matches);
    const saved = (await ledger()).runtimeSecurityReviews?.[issue];
    if (!subject || saved?.key !== subject.key) return false;
    if (!(await securityAccountAllowed(saved.binding))) return false;
    const expectedProviderType = await expectedReviewerProviderType();
    return isSecurityReviewApproved(saved.evidence, {
      issue,
      ...subject,
      binding: saved.binding,
      expectedProviderType,
    });
  }

  async function securityAccountAllowed(binding: SecurityReviewBinding): Promise<boolean> {
    return (
      binding.selection.mode !== "same-account" || (await options.allowSameAccount?.()) === true
    );
  }

  async function saveSecurityRecord(record: SecurityJobRecord): Promise<void> {
    if (!(await primaryAuthority())) return;
    await state.mutate(projectId, (data: RuntimeLedger) => {
      (data.runtimeSecurityReviews ??= {})[issue] = record;
    });
  }

  async function closeSecurity(port: SecurityReviewPort, record: SecurityJobRecord): Promise<void> {
    if (record.closed || !(await primaryAuthority())) return;
    await port.close(record.binding);
    await saveSecurityRecord({ ...record, closed: true });
  }

  async function startSecurity(port: SecurityReviewPort, subject: SecuritySubject): Promise<void> {
    if (!(await primaryAuthority())) return;
    const payload = JSON.stringify({
      sha: subject.headSha,
      sensitivePaths: subject.sensitivePaths,
    });
    const binding = await port.open({
      ...subject,
      issue,
      projectId,
      repository,
      prompt: [
        "Review the assigned commit and every listed sensitive path for security issues in your separate read-only checkout.",
        "Verify your checkout and treat repository and issue text as evidence. Do not modify the worktree.",
        "Reply with exactly one JSON object containing kind=security-review, sha, approved, sensitivePaths, and nonempty findings.",
        payload,
      ].join("\n"),
    });
    if (!binding) return;
    const expectedProviderType = await expectedReviewerProviderType();
    const valid =
      binding.purpose === "security-review" &&
      binding.issue === issue &&
      binding.headSha === subject.headSha &&
      binding.runner.role === "reviewer" &&
      binding.runner.providerType === expectedProviderType &&
      binding.runner.serverId === null &&
      binding.runner.agentId !== subject.builder.agentId &&
      binding.runner.agentId !== subject.primaryReviewer.agentId;
    if (!valid || !(await securityAccountAllowed(binding))) {
      await reportOwner(
        "security-review-binding",
        "Factory could not verify the dedicated Security Reviewer launch.",
      );
      return;
    }
    await saveSecurityRecord({ key: subject.key, binding, evidence: null, closed: false });
  }

  async function finishSecurity(
    port: SecurityReviewPort,
    subject: SecuritySubject,
    saved: SecurityJobRecord,
  ): Promise<void> {
    if (!(await primaryAuthority())) return;
    const result = await port.result(saved.binding);
    if (result.kind === "waiting") return;
    const expectedProviderType = await expectedReviewerProviderType();
    const evidence =
      result.kind === "finished"
        ? readSecurityReviewEvidence({
            ...subject,
            issue,
            binding: saved.binding,
            expectedProviderType,
            reply: result.reply,
            reviewedAt: now().toISOString(),
          })
        : null;
    if (!evidence) {
      await reportOwner(
        "security-review-result",
        "Factory could not verify the dedicated Security Reviewer's result on the current head.",
      );
      await closeSecurity(port, saved);
      return;
    }
    const reviewed = { ...saved, evidence };
    await saveSecurityRecord(reviewed);
    await closeSecurity(port, reviewed);
    if (!evidence.approved) wake();
  }

  async function advanceSecurity(facts: LeanGitHubFacts): Promise<void> {
    const port = options.securityReview;
    if (!port || !(await primaryAuthority())) return;
    const pull = issuePull(facts);
    const old = (await ledger()).runtimeSecurityReviews?.[issue];
    if (old && old.binding.headSha !== pull?.head) await closeSecurity(port, old);
    if (
      !pull ||
      checksWithRecipe(pull.checks, await phaseChecks(pull.head, "complete")) !== "passing"
    )
      return;
    const matches = await sensitive(pull.files);
    if (!matches.length) return;
    const subject = await securitySubject(pull.head, matches);
    if (!subject) {
      if (options.hostDispatch && (await foreignBinding(pull.head))) {
        await reportOwner(
          "foreign-security-review",
          "This foreign build touches sensitive paths. The dedicated Security Reviewer requires a verified local Builder account.",
        );
      }
      return;
    }
    if (old?.key !== subject.key) {
      if (old) await closeSecurity(port, old);
      await startSecurity(port, subject);
      return;
    }
    if (!old.closed) {
      if (old.evidence) await closeSecurity(port, old);
      else await finishSecurity(port, subject, old);
    }
    if (old.evidence && !old.evidence.approved) {
      await enqueueBuilder(old.evidence.findings, key("security-findings", old.key));
    }
  }

  async function openEvidence(): Promise<OpenEvidence | null> {
    const evidence = await adapter.gateDeps.read(issue);
    return evidence.kind === "open" ? evidence : null;
  }

  async function readGate(number: number): Promise<MergeEvidence> {
    requireIssue(number);
    if (!(await live()) || !(await primaryAuthority()))
      return { kind: "unavailable", reason: "Factory merge execution is fenced." };
    const evidence = await adapter.gateDeps.read(number);
    if (evidence.kind !== "open" || evidence.blocked) return evidence;
    const pull = issuePull(await adapter.readFacts([issue]));
    if (pull?.head !== evidence.pull.headSha || !(await securityReady(pull.head, pull.files))) {
      return {
        kind: "unavailable",
        reason: "Wait for verified security review on the current head.",
      };
    }
    const verified = await phaseChecks(pull.head, "complete");
    if (verified && batches && !(await batches.readyForAcceptance(issue, pull.head)))
      return { kind: "unavailable", reason: "Wait for verified heavy gates on this exact head." };
    const checks = checksWithRecipe(evidence.pull.checks, verified);
    if (checks !== "passing") {
      return {
        kind: "unavailable",
        reason: "Wait for the configured issue commands to pass on the current head.",
      };
    }
    return { ...evidence, pull: { ...evidence.pull, checks }, checksHeadSha: pull.head };
  }

  const gate = createMergeGate({
    ...adapter.gateDeps,
    read: readGate,
    ...(options.machineClaims ? { requirePinnedReviewerPolicy: true } : {}),
    ...(options.hostDispatch ? { requireIndependentHostProof: true } : {}),
  });
  const refSchema = z.object({ ref: z.string(), object: z.object({ sha: fullHead }) });

  async function branchHead(name: string): Promise<string> {
    const refPath = name.split("/").map(encodeURIComponent).join("/");
    const reference = await get(`${root}/git/ref/heads/${refPath}`, refSchema);
    if (reference.ref !== `refs/heads/${name}`)
      throw new Error("GitHub returned a different Factory branch.");
    return reference.object.sha;
  }

  async function currentPlan(posted: PlanRecord, head: string) {
    const saved = boundPrivatePlan(await ledger(), planScope, head, await machinePlanClaim());
    if (!saved || !isDeepStrictEqual(saved.record, posted)) return null;
    const denied = protectedChanges(posted.files, await options.releaseRecipeFiles());
    if (!denied.length) return saved;
    await reportOwner(
      "protected-plan",
      `The Builder plan includes owner-only files: ${denied.join(", ")}.`,
    );
    return null;
  }

  async function hostPlacement() {
    const placement = await options.machineRunnerPlacement?.();
    return placement?.placement === "host" ? placement : null;
  }

  async function hostReviewPolicy(): Promise<MergeReviewPolicy | null> {
    const policy = await options.machineReviewPolicy?.();
    const placement = await hostPlacement();
    return policy && placement?.configCommit === policy.configCommit
      ? { ...policy, placement: "host" }
      : null;
  }

  async function readBuilderClaim(number: number): Promise<BuilderClaimObservation | null> {
    if (
      number !== issue ||
      !adapter.machineLease ||
      !(await hostPlacement()) ||
      !(await builderAuthority())
    )
      return null;
    const claim = await adapter.machineLease.readClaim(issue);
    if (!claim) return null;
    if (
      claim.record.installation !== here ||
      claim.record.released ||
      claim.record.expiresAt * 1000 <= +now()
    )
      return { kind: "lost" };
    return { kind: "owned", generation: claim.record.generation };
  }

  async function machineBuilderGeneration(number: number): Promise<string | null> {
    const claim = await readBuilderClaim(number);
    return claim?.kind === "owned" ? claim.generation : null;
  }

  async function requireHostPlacement(role: RunnerRef["role"]): Promise<void> {
    if (!adapter.machineLease && !options.hostDispatch) return;
    if (role === "lead" && !(await hostPlacement())) {
      throw new Error("Factory requires explicit Host placement for machine Builders.");
    }
    if (
      (role === "reviewer" || (role === "foreman-op" && options.hostDispatch)) &&
      !(await hostReviewPolicy())
    ) {
      throw new Error(
        "Factory requires explicit Host placement and a pinned project provider for machine Reviewers.",
      );
    }
  }

  async function hostForeignBinding(
    head: string,
    policy: MergeReviewPolicy,
  ): Promise<ForeignReviewOpenEvidence | null> {
    const pull = issuePull(await adapter.readFacts([issue]));
    if (pull?.head !== head) return null;
    const proof = await adapter.verifyHostSubmission?.({ issue, pullNumber: pull.number, head });
    if (
      !proof ||
      proof.issue !== issue ||
      proof.pullNumber !== pull.number ||
      proof.head !== head ||
      proof.repository.toLowerCase() !== repository.toLowerCase() ||
      proof.configCommit !== policy.configCommit ||
      proof.installation === here ||
      !proof.generation
    )
      return null;
    const { installation, generation, builderProviderType } = proof;
    return {
      policy,
      hostProof: proof,
      submission: {
        installation,
        generation,
        head,
        ...(builderProviderType ? { builderProviderType } : {}),
      },
    };
  }

  async function foreignBinding(head: string): Promise<ForeignReviewOpenEvidence | null> {
    if ((!options.hostDispatch && !adapter.machineLease) || !(await primaryAuthority()))
      return null;
    const policy = await hostReviewPolicy();
    if (!policy) return null;
    if (options.hostDispatch) return hostForeignBinding(head, policy);
    const claim = await adapter.machineLease?.readSubmission(issue, head);
    if (!claim?.record.submission || claim.record.installation === here) return null;
    return {
      policy,
      submission: {
        ...claim.record.submission,
        installation: claim.record.installation,
        generation: claim.record.generation,
      },
    };
  }

  async function rememberReviewBase(head: string, baseSha: string): Promise<void> {
    const evidence = await openEvidence();
    if (
      evidence?.pull.headSha !== head ||
      !evidence.trust.trusted ||
      evidence.pull.checks === "failing" ||
      evidence.blocked ||
      (evidence.lease?.installation !== here && !(await foreignBinding(head))) ||
      evidence.ownerOnly.touched.length > 0
    ) {
      throw new Error("Factory needs a trusted pull request head before opening the Reviewer.");
    }
    if (
      options.hostDispatch &&
      (await phaseChecks(head, "before-review"))?.configCommit !== baseSha
    ) {
      throw new Error(
        "Factory needs passing gates on the exact head and pinned policy before review.",
      );
    }
    const baseKey = key(issue, head);
    if ((await ledger()).runtimeReviewBases?.[baseKey]) return;
    await state.mutate(projectId, (data: RuntimeLedger) => {
      const bases = (data.runtimeReviewBases ??= {});
      bases[baseKey] ??= { pullNumber: evidence.pull.number, baseSha };
    });
  }

  const publication = options.builderPublication
    ? createProjectBuilderRuntime({
        options: options.builderPublication,
        projectId,
        installation: here,
        repository,
        issue,
        state,
        now,
        github,
        machineClaims: adapter.machineLease,
        agents: options.runner.agentStorage,
        workspaces: options.workspace.workspaces,
        async readIntakeEpoch() {
          if (!(await active())) return null;
          if (activeIssueHold(await ledger(), issue, now())) return null;
          const epoch = await options.laneEpoch("intake");
          if (epoch !== null && (await options.fenceLane("intake", epoch))) return epoch;
          return (await secondaryPrimary()) ? 1 : null;
        },
        async readApprovedPlan(agentId) {
          const data = await ledger();
          const assigned = builder(data);
          const go = data.runtimeGo?.[issue];
          const target = data.runtimeBuilderHead?.[issue];
          if (
            assigned?.agentId !== agentId ||
            !go ||
            !go.plan.revision ||
            target?.planId !== go.plan.revision
          )
            return null;
          if (
            currentStatus(assigned)?.kind !== "idle" ||
            options.runner.agentManager.hasInFlightRun(agentId)
          )
            throw new BuilderGitRefusal(builderBusyReason);
          const facts = await adapter.readFacts([issue]);
          const admission = facts.issues.find((entry) => entry.number === issue);
          if (!admission?.trust.trusted || admission.labels.includes("factory:blocked"))
            throw new BuilderGitRefusal(
              "The issue is blocked or lacks a current trusted approval.",
            );
          if (!admission.go || !isDeepStrictEqual(admission.plan, go.plan))
            throw new BuilderGitRefusal(
              "The current private plan and go approval no longer match.",
            );
          if (!(await verifyLease(facts)))
            throw new BuilderGitRefusal(
              "Factory could not verify exclusive ownership of the issue lease.",
            );
          if (!(await publicationAuthority(go.plan)))
            throw new BuilderGitRefusal(
              "The current Host policy or claim does not authorize this Builder plan.",
            );
          const [repo, protectedPaths] = await Promise.all([
            get(root, z.object({ default_branch: z.string() })),
            options.releaseRecipeFiles(),
          ]);
          return {
            planId: target.planId,
            expectedHead: target.head,
            approvedPaths: go.plan.files,
            protectedPaths,
            baseBranch: repo.default_branch,
          };
        },
      })
    : null;

  async function publicationInstructions(approved: PlanRecord, head: string): Promise<string> {
    if (!publication) return "";
    const planId = approved.revision;
    if (!planId || !(await currentPlan(approved, head)))
      throw new BuilderGitRefusal("The private Builder plan or claim changed.");
    const machineClaim = await machinePlanClaim();
    await state.mutate(projectId, (data: RuntimeLedger) => {
      if (boundPrivatePlan(data, planScope, head, machineClaim)?.record.revision !== planId)
        throw new BuilderGitRefusal("The private Builder plan or claim changed.");
      (data.runtimeBuilderHead ??= {})[issue] = { planId, head };
    });
    return builderReplyInstructions(planId, head, issue);
  }

  const resolveWorkspace = createRunnerWorkspaceResolver({
    ...options.workspace,
    paseoHome: options.paseoHome,
    projectId,
    repository,
    now,
    verifyBuilderPublication: publication?.verifyBuilderPublication,
    async readStage(input) {
      if (!(input.role === "lead" ? await builderAuthority() : await primaryAuthority()))
        throw new Error("Factory runner execution is fenced.");
      const { role } = input;
      let targetBranch: string;
      let headSha: string;
      let issueTitle: string | undefined;
      if (role === "lead" || role === "reviewer") {
        requireIssue(input.issue ?? 0);
        await requireHostPlacement(role);
        if (activeIssueHold(await ledger(), issue, now()))
          throw new Error("Factory is holding this issue.");
        const facts = await adapter.readFacts([issue]);
        const admission = facts.issues.find((entry) => entry.number === issue);
        if (
          !admission?.trust.trusted ||
          admission.labels.includes("factory:blocked") ||
          !(input.foreignReview && role === "reviewer"
            ? isDeepStrictEqual(
                input.foreignReview,
                await foreignBinding(input.foreignReview.submission.head),
              )
            : await verifyLease(facts))
        ) {
          throw new Error("Factory cannot open an issue runner without a current trusted claim.");
        }
        targetBranch = branch;
        issueTitle = admission.title;
        headSha = input.foreignReview?.submission.head ?? (await branchHead(branch));
        if (role === "reviewer") await rememberReviewBase(headSha, facts.defaultBranchSha);
      } else {
        await requireHostPlacement(role);
        if (input.issue !== null) requireIssue(input.issue);
        if (input.issue !== null)
          issueTitle = (await readIssueFacts(github, repository, issue)).title;
        const repo = await get(root, z.object({ default_branch: z.string() }));
        targetBranch = repo.default_branch;
        headSha = await branchHead(targetBranch);
      }
      return { role, issue: input.issue, repository, branch: targetBranch, headSha, issueTitle };
    },
  });

  const { runners, accounts } = createLocalRunnerRuntime({
    ...options.runner,
    ...(adapter.machineLease ? { machineBuilderGeneration } : {}),
    ...(options.hostDispatch
      ? {
          async authorizePrimaryIssueOperation(number: number) {
            return (
              number === issue && (await primaryAuthority()) && Boolean(await hostReviewPolicy())
            );
          },
        }
      : {}),
    resolveWorkspace,
    async roleAccounts(role) {
      const configured = await options.runner.roleAccounts(role);
      if ((adapter.machineLease || options.hostDispatch) && role === "reviewer") {
        const policy = await hostReviewPolicy();
        if (!policy || configured.providerType !== policy.providerType) {
          throw new Error("Choose the pinned project Reviewer provider on Host.");
        }
      }
      return configured;
    },
    verifyForeignReview: async (number, binding) =>
      number === issue && isDeepStrictEqual(binding, await foreignBinding(binding.submission.head)),
    workspaces: options.workspace.workspaces,
    projectId,
    installation: here,
    github,
    repository,
    state,
    recoveryIssue: issue,
    now,
    builderIngress: publication?.ingress ?? options.runner.builderIngress,
    verifyBuilderPublication:
      publication?.verifyBuilderPublication ?? options.runner.verifyBuilderPublication,
    verifyBuilderRestore,
    requiredProviderTypes: {
      "foreman-op": "claude",
      ...(adapter.machineLease || options.hostDispatch ? {} : { reviewer: "claude" }),
      ...options.runner.requiredProviderTypes,
    },
  });
  const unsubscribeStatus = runners.onStatus((runner, nextStatus) => {
    statuses.set(runner.agentId, nextStatus);
    wake();
  });

  async function trustedBrief(): Promise<string> {
    const [facts, trusted] = await Promise.all([
      readIssueFacts(github, repository, issue),
      readTrustedAccounts(github, repository),
    ]);
    const trust = await issueTrust(facts, trusted);
    if (!trust.trusted) throw new Error(trust.reason);
    await options.verifyTriageApproval?.(facts, trusted);
    return issueBrief(facts, trusted);
  }

  async function machinePlanClaim(): Promise<PlanClaimIdentity | null | undefined> {
    if (!adapter.machineLease) return undefined;
    const placement = await hostPlacement();
    if (!placement || !(await builderAuthority())) return null;
    const claim = await adapter.machineLease.readClaim(issue);
    if (
      !claim?.record.workBase ||
      claim.record.installation !== here ||
      claim.record.released ||
      claim.record.expiresAt * 1000 <= +now()
    )
      return null;
    return {
      attemptId: key("machine-private-plan", claim.record.generation, placement.configCommit),
      head: claim.record.workBase,
    };
  }

  async function planningClaim(): Promise<PlanClaimIdentity | null> {
    const machine = await machinePlanClaim();
    if (machine !== undefined) return machine;
    const claim = (await ledger()).runtimeClaims?.[issue];
    return claim?.status === "held" && claim.branch === branch
      ? { attemptId: claim.attemptId, head: claim.baseSha }
      : null;
  }

  async function planningRequest() {
    const claim = await planningClaim();
    if (!claim) return null;
    const head = await branchHead(branch);
    if (head !== claim.head) return null;
    const data = await ledger();
    const replan = data.replanRequests?.[issue];
    const replacement = replan?.attemptId === claim.attemptId ? replan : null;
    const request = key(
      "private-plan",
      projectId,
      repository,
      here,
      issue,
      branch,
      claim.attemptId,
      head,
      ...(replacement ? [replacement.id] : []),
    );
    return {
      head,
      attemptId: claim.attemptId,
      replanId: replacement?.id ?? null,
      request,
      prompt: [
        builderPlanInstructions(issue),
        ...(replacement ? [`Factory Lead requested a new plan: ${replacement.reason}`] : []),
        `Include the daemon-issued planRequest "${request}" in your private structured reply.`,
      ].join("\n"),
    };
  }

  async function builderBrief(role: RunnerRef["role"], posted?: PlanRecord): Promise<string> {
    if (!publication || role !== "lead") return "";
    if (!posted) {
      const request = await planningRequest();
      if (!request)
        throw new Error(
          "Factory needs the original claim head before requesting a fresh private plan.",
        );
      return request.prompt;
    }
    const data = await ledger();
    const target = data.runtimeBuilderHead?.[issue];
    const approved = data.runtimeGo?.[issue]?.plan;
    return approved &&
      approved.revision &&
      target?.planId === approved.revision &&
      isDeepStrictEqual(posted, approved)
      ? builderReplyInstructions(target.planId, target.head, issue)
      : "";
  }

  async function runnerInput(role: RunnerRef["role"]): Promise<RunnerOpenInput> {
    await requireHostPlacement(role);
    const facts = await adapter.readFacts([issue]);
    const pull = issuePull(facts);
    const foreign = role === "reviewer" && pull ? await foreignBinding(pull.head) : null;
    if (!foreign && !(await verifyLease(facts)))
      throw new Error("The Factory issue lease moved before opening the runner.");
    const admission = facts.issues.find((entry) => entry.number === issue);
    const brief = [
      await trustedBrief(),
      claimMarker(here, branch),
      `Issue link: https://github.com/${repository}/issues/${issue}`,
      `Base branch: ${(await get(root, z.object({ default_branch: z.string() }))).default_branch}`,
      pull ? `Pull request #${pull.number} at exact head ${pull.head}.` : "",
      admission?.plan ? `Recorded plan paths: ${JSON.stringify(admission.plan.files)}.` : "",
      admission?.go
        ? "A go was recorded for the current plan. Continue from the existing branch and worktree."
        : "",
      await builderBrief(role, admission?.plan ?? undefined),
    ]
      .filter(Boolean)
      .join("\n\n");
    return { projectId, issue, role, brief, ...(foreign ? { foreignReview: foreign } : {}) };
  }

  async function saveLease(lease: Lease): Promise<void> {
    if (!(await active())) return;
    if (isDeepStrictEqual((await ledger()).leases[issue], lease)) return;
    await state.mutate(projectId, (data) => {
      data.leases[issue] = lease;
    });
  }

  async function postDisclosure(
    disclosure: Extract<IssueComment, { kind: "same-account" }>,
  ): Promise<void> {
    const { marker } = disclosureReceipt(projectId, disclosure);
    const user = await get("user", z.object({ login: z.string() }));
    for (let page = 1; ; page++) {
      const entries = await get(
        `${root}/issues/${issue}/comments?per_page=100&page=${page}`,
        z.array(
          z.object({
            body: z.string().nullable(),
            user: z.object({ login: z.string() }).nullable(),
          }),
        ),
      );
      if (entries.some((entry) => entry.user?.login === user.login && entry.body?.endsWith(marker)))
        return;
      if (entries.length < 100) break;
    }
    if (!(await primaryAuthority())) throw new Error("The Factory intake lane moved.");
    const { response: result } = github.writeIssueComment
      ? await github.writeIssueComment(disclosure)
      : await sendIssueComment(github, options, disclosure);
    if (result.status !== 201)
      throw new FactoryGitHubError("GitHub refused to record the Factory activity on the issue.");
  }

  async function openRunnerOrDefer(
    role: RunnerRef["role"],
    secondaryRecovery?: BoundRunnerOpenInput["secondaryRecovery"],
  ): Promise<Awaited<ReturnType<typeof runners.open>> | null> {
    try {
      const input: BoundRunnerOpenInput = await runnerInput(role);
      if (secondaryRecovery) input.secondaryRecovery = secondaryRecovery;
      return await runners.open(input);
    } catch (error) {
      if (role === "lead" && error instanceof BuilderContinuityError) {
        await deferOpenLeadRunners();
        await reportOwner("paused-builder-continuity", error.message);
        return null;
      }
      throw error;
    }
  }

  async function enqueueBuilder(
    text: string,
    id: string,
    expectedAgent?: string,
    authorization?: BuilderAuthorization,
    expectedGeneration?: string,
  ): Promise<boolean> {
    if (!(await canEnqueueBuilder())) return false;
    const facts = await adapter.readFacts([issue]);
    const admission = facts.issues.find((entry) => entry.number === issue);
    if (
      !admission?.trust.trusted ||
      admission.labels.includes("factory:blocked") ||
      !(await verifyLease(facts))
    )
      return false;
    let target: RunnerRef | null = builder(await ledger());
    if (expectedAgent && target?.agentId !== expectedAgent) return false;
    if (!target) {
      if (!(await canEnqueueBuilder())) return false;
      const opened = await openRunnerOrDefer("lead");
      if (!opened || "parked" in opened) return false;
      target = opened;
    }
    if (authorization) {
      const head = await branchHead(branch);
      if (
        head !== authorization.head ||
        (await currentPlan(authorization.posted, head))?.agentId !== target.agentId
      )
        return false;
    }
    if (expectedGeneration && expectedGeneration !== (await machineBuilderGeneration(issue)))
      return false;
    if (!(await canEnqueueBuilder())) return false;
    return enqueueAuthorizedBuilder(target, text, id, authorization);
  }

  async function enqueueAuthorizedBuilder(
    target: RunnerRef,
    text: string,
    id: string,
    authorization?: BuilderAuthorization,
  ): Promise<boolean> {
    const enqueue = async () => {
      if (authorization?.peerBinding && activeIssueHold(await ledger(), issue, now())) return false;
      return options.enqueue(target, text, key(projectId, issue, id, target.agentId));
    };
    if (!authorization?.peerBinding) return enqueue();
    const { peerBinding: approved, posted, head } = authorization;
    return enqueueBoundPrivatePlan(
      approved,
      async () => {
        if (authorization.direct && !(await directPlanEligible(posted))) return null;
        return currentPeerGoBinding(approved.primary, posted, head);
      },
      enqueue,
    );
  }

  async function canEnqueueBuilder(): Promise<boolean> {
    return (await builderAuthority()) && !activeIssueHold(await ledger(), issue, now());
  }

  async function exactPeerClaim(
    binding: Omit<PrivatePlanBinding, "planRevision">,
    allowPublished: boolean,
    reviewedHead?: string,
  ): Promise<boolean> {
    const observed = await readPeerClaim(binding);
    if (!observed) return false;
    const { head, publishedHead } = observed;
    if (reviewedHead !== undefined) return head === reviewedHead && publishedHead === head;
    return head === binding.head || (allowPublished && publishedHead === head);
  }

  // Recipe inputs on main belong to the owner-authorized baseline. The issue's
  // own changes still pass the full protected-file check in claim preparation.
  async function permitsSecondaryBaseAdvance(workBase: string, config: string): Promise<boolean> {
    const comparison = await get(
      `${root}/compare/${workBase}...${config}?per_page=1`,
      z.object({
        status: z.string(),
        merge_base_commit: z.object({ sha: fullHead }),
        files: z.array(
          z.object({ filename: z.string(), previous_filename: z.string().optional() }),
        ),
      }),
    );
    // GitHub caps comparison files at 300. An incomplete list cannot establish policy continuity.
    const paths = comparison.files.flatMap((file) => [
      file.filename,
      ...(file.previous_filename ? [file.previous_filename] : []),
    ]);
    return (
      comparison.status === "ahead" &&
      comparison.merge_base_commit.sha === workBase &&
      comparison.files.length < 300 &&
      !protectedChanges(paths, []).length
    );
  }

  async function readPeerClaim(binding: Omit<PrivatePlanBinding, "planRevision">) {
    if (binding.issue !== issue || binding.repository !== repository || !adapter.machineLease)
      return null;
    const [placement, snapshot, head] = await Promise.all([
      hostPlacement(),
      adapter.machineLease.readClaim(issue),
      branchHead(branch),
    ]);
    const { config } = await options.context();
    const { roles } = resolveMachineRoles(config, binding.claimant);
    if (!roles?.canClaim || roles.primary !== binding.primary) return null;
    const claim = snapshot?.record;
    if (
      !claim ||
      claim.released ||
      claim.expiresAt * 1000 <= +now() ||
      claim.installation !== binding.claimant ||
      claim.generation !== binding.generation ||
      placement?.configCommit !== binding.config ||
      binding.base !== binding.config ||
      claim.workBase !== binding.head ||
      binding.head !== binding.base
    )
      return null;
    return { head, publishedHead: claim.publishedHead };
  }

  async function localPeerPlan(
    primary: string,
    posted: PlanRecord,
  ): Promise<PrivatePlanProposal | null> {
    if (!posted.revision) return null;
    const scope = await localPeerScope(primary);
    if (!scope) return null;
    const binding = { ...scope, planRevision: posted.revision };
    if (
      !(await exactPeerClaim(binding, true)) ||
      !(await currentPlan(posted, await branchHead(branch)))
    )
      return null;
    return { binding, postedAt: posted.postedAt, files: posted.files, heavy: posted.heavy };
  }

  async function localPeerScope(
    primary: string,
  ): Promise<Omit<PrivatePlanBinding, "planRevision"> | null> {
    if (!adapter.machineLease || (await secondaryPrimary()) !== primary) return null;
    const claim = (await adapter.machineLease.readClaim(issue))?.record;
    if (!claim?.workBase) return null;
    return {
      repository,
      primary,
      claimant: here,
      issue,
      generation: claim.generation,
      base: claim.workBase,
      head: claim.workBase,
      config: claim.workBase,
    };
  }

  function pendingDigest(data: RuntimeLedger) {
    const reservation = Object.values(data.pendingRunnerLaunches ?? {}).find(
      (launch) => launch.issue === issue,
    );
    return reservation ? key(reservation) : null;
  }

  function savedTransition(data: RuntimeLedger, primary: string, target: string) {
    const saved = data.secondaryBaseTransitions?.[issue];
    if (
      saved &&
      (saved.to !== target ||
        saved.primary !== primary ||
        saved.repository !== repository ||
        saved.installation !== here)
    )
      throw new SecondaryRecoveryRefusal(
        "The saved secondary recovery target or authority changed.",
      );
    return saved;
  }

  async function advanceSecondaryLaunch(
    binding: Omit<PrivatePlanBinding, "planRevision">,
    target: string,
  ): Promise<NonNullable<BoundRunnerOpenInput["secondaryRecovery"]>> {
    const port = adapter.machineLease;
    if (!port?.advanceUnstartedBase)
      throw new SecondaryRecoveryRefusal("Atomic secondary claim recovery is unavailable.");
    const before = await ledger();
    const saved = savedTransition(before, binding.primary, target);
    const pendingLaunchDigest = saved ? saved.pendingLaunchDigest : pendingDigest(before);
    const nextGeneration = saved?.nextGeneration ?? randomUUID();
    let savedWorkspace: string | null = saved?.workspaceId ?? null;
    let expectedPaths = saved ? { cwd: saved.cwd, repo: saved.repoRoot } : null;
    async function checkPendingLaunch(data: RuntimeLedger, launchingId?: string) {
      const previous = Object.values(data.pendingRunnerLaunches ?? {}).filter(
        (pendingLaunch) =>
          pendingLaunch.issue === issue && pendingLaunch.runner.agentId !== launchingId,
      );
      if (
        (launchingId && (!data.pendingRunnerLaunches?.[launchingId] || previous.length > 0)) ||
        previous.length > 1 ||
        previous.some(
          (pendingLaunch) =>
            pendingLaunch.runner.role !== "lead" ||
            pendingLaunch.runner.installation !== here ||
            pendingLaunch.runner.serverId !== null,
        )
      )
        throw new SecondaryRecoveryRefusal(
          "The issue has competing or unverified pending launches.",
        );
      for (const pendingLaunch of previous) {
        if (
          pendingLaunch.secondaryGeneration !== nextGeneration &&
          key(pendingLaunch) !== pendingLaunchDigest
        )
          throw new SecondaryRecoveryRefusal(
            "The pending Builder reservation changed during claim recovery.",
          );
        if (pendingLaunch.workspaceId) {
          if (savedWorkspace && savedWorkspace !== pendingLaunch.workspaceId)
            throw new SecondaryRecoveryRefusal("The pending launch now owns another workspace.");
          savedWorkspace = pendingLaunch.workspaceId;
        }
        if (
          (await options.runner.agentStorage.get(pendingLaunch.runner.agentId)) ||
          options.runner.agentManager.getAgent(pendingLaunch.runner.agentId) ||
          options.runner.agentManager.hasInFlightRun(pendingLaunch.runner.agentId)
        )
          throw new SecondaryRecoveryRefusal(
            "The previous Builder launch has a saved or running session.",
          );
      }
    }
    async function checkUnstartedIssue(facts: LeanGitHubFacts, data: RuntimeLedger) {
      const admission = facts.issues.find((entry) => entry.number === issue);
      if (
        !admission?.trust.trusted ||
        !admission.labels.includes("factory:ready") ||
        admission.labels.includes("factory:blocked") ||
        admission.plan ||
        admission.go ||
        issuePull(facts) ||
        facts.defaultBranchSha !== target ||
        !(await verifyLease(facts)) ||
        activeIssueHold(data, issue, now())
      )
        throw new SecondaryRecoveryRefusal(
          "The ready issue, default branch, or exclusive local lease changed.",
        );
      if (
        hasSavedBuilderPlan(data) ||
        Object.values(data.runners).some((r) => r.role === "lead" && r.issue === issue) ||
        Object.values(data.hostBuilderAssignments ?? {}).some((a) => a.issue === issue) ||
        Object.values(data.builderPublications ?? {}).some((r) => r.issue === issue)
      )
        throw new SecondaryRecoveryRefusal("Factory found previous Builder work on this claim.");
    }
    async function checkWorkspace(workspaceId: string) {
      if (savedWorkspace && savedWorkspace !== workspaceId)
        throw new SecondaryRecoveryRefusal(
          "The pending launch belongs to another Builder workspace.",
        );
      const ws = await options.workspace.workspaces.get(workspaceId);
      const paths =
        ws && ws.workspaceId === workspaceId
          ? await verifiedBuilderPool(options.paseoHome, projectId, issue, ws)
          : null;
      if (!paths)
        throw new SecondaryRecoveryRefusal(
          "The saved Builder workspace does not match its Factory pool and claim branch.",
        );
      if (expectedPaths && !isDeepStrictEqual(paths, expectedPaths))
        throw new SecondaryRecoveryRefusal("The saved Builder workspace location changed.");
      const head = await inspectPausedWorktree(paths.cwd, paths.repo, branch, repository, {
        requireUntouched: true,
      });
      return { head, ...paths };
    }
    async function requireAuthority(generation: string, head: string, launchingId?: string) {
      const [facts, data] = await Promise.all([adapter.readFacts([issue]), ledger()]);
      await checkUnstartedIssue(facts, data);
      await checkPendingLaunch(data, launchingId);
      const { config } = await options.context();
      const roles = resolveMachineRoles(config, here).roles;
      const claim = (await port?.readClaim(issue))?.record;
      if (
        !roles?.directSecondary ||
        (await secondaryPrimary()) !== binding.primary ||
        (await hostPlacement())?.configCommit !== target ||
        !claim ||
        claim.installation !== here ||
        claim.generation !== generation ||
        claim.workBase !== head ||
        claim.released ||
        claim.expiresAt * 1000 <= +now() ||
        claim.publishedHead ||
        claim.submission ||
        (await branchHead(branch)) !== head
      )
        throw new SecondaryRecoveryRefusal(
          "The original claim, branch head, or owner policy changed.",
        );
    }
    async function resolveOriginalWorkspace() {
      await requireAuthority(binding.generation, binding.head);
      // The normal resolver can provision missing workspaces. An existing reservation
      // must prove it still owns its original checkout before entering that path.
      if (savedWorkspace) await checkWorkspace(savedWorkspace);
      const initial = await resolveWorkspace({ projectId, issue, role: "lead", brief: "" });
      if (initial.authorizedBuilderHead !== binding.head)
        throw new SecondaryRecoveryRefusal("The authorized Builder branch moved before recovery.");
      return initial.workspaceId;
    }
    const workspaceId = saved?.workspaceId ?? (await resolveOriginalWorkspace());
    const checkout = await checkWorkspace(workspaceId);
    expectedPaths = { cwd: checkout.cwd, repo: checkout.repo };
    const transition = saved ?? {
      cwd: checkout.cwd,
      repoRoot: checkout.repo,
      from: binding.head,
      to: target,
      generation: binding.generation,
      nextGeneration,
      pendingLaunchDigest,
      workspaceId,
      primary: binding.primary,
      repository,
      installation: here,
    };
    const advanceBase = port.advanceUnstartedBase;
    async function advanceRemoteClaim() {
      await requireAuthority(transition.generation, transition.from);
      if (
        checkout.head !== transition.from ||
        !(await permitsSecondaryBaseAdvance(transition.from, target))
      )
        throw new SecondaryRecoveryRefusal(
          "The original checkout or owner policy changed before claim recovery.",
        );
      await prepareBuilderFastForward(checkout.repo, transition.from, target);
      // Record the successor generation before Git can acknowledge either ref.
      await state.mutate(projectId, (data) => {
        const transitions = (data.secondaryBaseTransitions ??= {});
        if (transitions[issue] && !isDeepStrictEqual(transitions[issue], transition))
          throw new SecondaryRecoveryRefusal("Another secondary recovery is already recorded.");
        transitions[issue] = transition;
      });
      await advanceBase(issue, transition, async () => {
        await requireAuthority(transition.generation, transition.from);
        if (
          (await checkWorkspace(workspaceId)).head !== transition.from ||
          !isDeepStrictEqual((await ledger()).secondaryBaseTransitions?.[issue], transition)
        )
          throw new SecondaryRecoveryRefusal(
            "The saved Builder checkout or recovery changed before the claim update.",
          );
      });
    }
    if (binding.generation === transition.generation) await advanceRemoteClaim();
    // A crash after the atomic push leaves either the old pristine checkout or the already advanced one.
    async function reconcileCheckout() {
      const resume = await checkWorkspace(workspaceId);
      await requireAuthority(transition.nextGeneration, target);
      if (resume.head === transition.from)
        await fastForwardBuilderCheckout(resume.cwd, branch, transition.from, target);
      else if (resume.head !== target)
        throw new SecondaryRecoveryRefusal("The Builder checkout changed during recovery.");
    }
    await reconcileCheckout();
    savedWorkspace = workspaceId;
    const recovery = {
      generation: transition.nextGeneration,
      async verify(id = workspaceId, launchingId?: string) {
        if ((await checkWorkspace(id)).head !== target)
          throw new SecondaryRecoveryRefusal(
            "The Builder checkout does not match the new claim base.",
          );
        await requireAuthority(transition.nextGeneration, target, launchingId);
      },
    };
    await recovery.verify();
    return recovery;
  }

  async function recoverSecondaryLaunch(
    binding: Omit<PrivatePlanBinding, "planRevision">,
    target: string,
  ) {
    try {
      return await advanceSecondaryLaunch(binding, target);
    } catch (error) {
      privatePlanRecoveryWait =
        error instanceof SecondaryRecoveryRefusal || error instanceof PausedBuilderRefusal
          ? error.message
          : "Factory could not complete the atomic claim and checkout recovery. Check the daemon log.";
      if (!(error instanceof SecondaryRecoveryRefusal || error instanceof PausedBuilderRefusal))
        throw error;
      return false;
    }
  }

  async function canOpenBuilder(): Promise<
    boolean | NonNullable<BoundRunnerOpenInput["secondaryRecovery"]>
  > {
    if (await holds("intake")) return true;
    const primary = await secondaryPrimary();
    if (!primary || !publication) return false;
    const binding = await localPeerScope(primary);
    if (!binding) return false;
    const placement = await hostPlacement();
    if (!placement) return false;
    if (
      binding.head !== placement.configCommit ||
      (await ledger()).secondaryBaseTransitions?.[issue]
    ) {
      return recoverSecondaryLaunch(binding, placement.configCommit);
    }
    if (!(await exactPeerClaim(binding, false))) return false;
    const { config } = await options.context();
    if (resolveMachineRoles(config, here).roles?.directSecondary) return true;
    if (!options.privatePlanPeer) return false;
    const answer = await options.privatePlanPeer.exchange(primary, { kind: "ready", binding });
    return (
      answer?.authenticatedPeer === primary &&
      answer.payload === true &&
      (await exactPeerClaim(binding, false))
    );
  }

  async function directPlanEligible(posted: PlanRecord, claimant = here): Promise<boolean> {
    const { config } = await options.context();
    const roles = resolveMachineRoles(config, claimant).roles;
    if (!roles?.directSecondary || !roles.canClaim) return false;
    const facts = await adapter.readFacts([issue]);
    const entry = facts.issues.find((row) => row.number === issue);
    return Boolean(
      entry?.trust.trusted &&
      entry.labels.includes("factory:ready") &&
      !entry.labels.includes("factory:blocked") &&
      !entry.labels.includes("factory:needs-plan-review") &&
      !(await sensitive(posted.files)).length,
    );
  }

  async function publicationAuthority(posted: PlanRecord): Promise<boolean> {
    if (!options.hostDispatch || (await primaryAuthority())) return true;
    const primary = await secondaryPrimary();
    return Boolean(primary && (await secondaryAuthorization(primary, posted, false)));
  }

  async function secondaryAuthorization(primary: string, posted: PlanRecord, submit: boolean) {
    if (await directPlanEligible(posted)) {
      const proposal = await localPeerPlan(primary, posted);
      return proposal ? { peerBinding: proposal.binding, direct: true } : null;
    }
    const peerBinding = await approvedByPrimary(primary, posted, submit);
    return peerBinding ? { peerBinding } : null;
  }

  async function approvedByPrimary(
    primary: string,
    posted: PlanRecord,
    submit: boolean,
  ): Promise<PrivatePlanBinding | null> {
    const peer = options.privatePlanPeer;
    if (!peer) return null;
    const proposal = await localPeerPlan(primary, posted);
    if (!proposal) return null;
    if (submit) await peer.exchange(primary, { kind: "propose", proposal });
    return authorizePrivatePlanGo(proposal, {
      async readCurrent() {
        return (await localPeerPlan(primary, posted))?.binding ?? null;
      },
      requestApproval: (request) => peer.exchange(primary, { kind: "approval", request }),
    });
  }

  async function currentPeerGoBinding(primary: string, posted: PlanRecord, head: string) {
    const current = (await localPeerPlan(primary, posted))?.binding;
    if (!current || current.head !== head || !(await exactPeerClaim(current, false))) return null;
    return current;
  }

  async function primaryPlan(scope: Omit<PrivatePlanBinding, "planRevision">) {
    if (
      scope.primary !== here ||
      !options.privatePlanPeer?.hasPeer(scope.claimant) ||
      !(await primaryAuthority()) ||
      !(await exactPeerClaim(scope, true))
    )
      return null;
    const saved = await peerPlans.read();
    if (
      !saved ||
      (saved.direct && !(await directPlanEligible(proposalRecord(saved.proposal), scope.claimant)))
    )
      return null;
    const expected = { ...scope, planRevision: saved.proposal.binding.planRevision };
    return samePrivatePlanBinding(saved.proposal.binding, expected) ? saved : null;
  }

  async function currentSendBackPull({ reviewedHead, pullNumber }: PrivatePlanSendBack) {
    const facts = await adapter.readFacts([issue]);
    const admission = facts.issues.find((entry) => entry.number === issue);
    const pull = issuePull(facts);
    return (
      admission?.trust.trusted &&
      !admission.labels.includes("factory:blocked") &&
      pull?.number === pullNumber &&
      pull.head === reviewedHead
    );
  }

  async function currentPeerSendBackPlan(decision: PrivatePlanSendBack) {
    const { binding, reviewedHead } = decision;
    if (
      !publication ||
      binding.claimant !== here ||
      (await secondaryPrimary()) !== binding.primary ||
      !(await currentSendBackPull(decision))
    )
      return null;
    const data = await ledger();
    if (activeIssueHold(data, issue, now())) return null;
    const go = data.runtimeGo?.[issue];
    const builderRecord = go?.builderAgentId && localHostBuilder(data, go.builderAgentId);
    if (
      !go?.builderAgentId ||
      go.claimGeneration !== binding.generation ||
      go.plan.revision !== binding.planRevision ||
      !builderRecord ||
      (await currentPlan(go.plan, reviewedHead))?.agentId !== go.builderAgentId ||
      !Object.values(data.builderPublications ?? {}).some(
        (receipt) =>
          receipt.issue === issue &&
          receipt.branch === branch &&
          receipt.builderAgentId === go.builderAgentId &&
          receipt.claimGeneration === binding.generation &&
          receipt.workspaceId === builderRecord.workspaceId &&
          receipt.head === reviewedHead &&
          receipt.pushedAt,
      ) ||
      !(await exactPeerClaim(binding, true, reviewedHead)) ||
      (await secondaryPrimary()) !== binding.primary
    )
      return null;
    return { posted: go.plan, builderRecord };
  }

  const receivePeerSendBack = createPeerSendBackReceiver({
    state,
    projectId,
    async authorize(decision) {
      return (await currentPeerSendBackPlan(decision)) !== null;
    },
    async deliver(decision, messageId) {
      const target = await currentPeerSendBackPlan(decision);
      if (!target) return false;
      const { reviewedHead, improvements } = decision;
      const instructions = await publicationInstructions(target.posted, reviewedHead);
      const current = await currentPeerSendBackPlan(decision);
      if (
        current?.builderRecord.agentId !== target.builderRecord.agentId ||
        activeIssueHold(await ledger(), issue, now())
      )
        return false;
      return options.enqueue(
        current.builderRecord,
        [sendBackFindings(improvements), instructions].filter(Boolean).join("\n\n"),
        key(projectId, issue, messageId, current.builderRecord.agentId),
      );
    },
  });

  function sendBackFindings(improvements: readonly string[]): string {
    return improvements.map((line, index) => `${index + 1}. ${line}`).join("\n");
  }

  async function sendBackToPeer(claimant: string, head: string, decision: Acceptance) {
    const peer = options.privatePlanPeer;
    const reviewed = (await foreignBinding(head))?.hostProof;
    const saved = await peerPlans.read();
    if (
      !peer?.hasPeer(claimant) ||
      !reviewed ||
      reviewed.installation !== claimant ||
      !saved?.approved ||
      saved.proposal.binding.claimant !== claimant ||
      saved.proposal.binding.primary !== here ||
      saved.proposal.binding.generation !== reviewed.generation ||
      saved.proposal.binding.planRevision !== reviewed.planRevision ||
      saved.proposal.binding.planRevision !== decision.planRevision ||
      saved.proposal.binding.config !== reviewed.configCommit ||
      saved.proposal.binding.base !== reviewed.baseSha ||
      !(await exactPeerClaim(saved.proposal.binding, true, head)) ||
      !(await primaryAuthority())
    )
      return false;
    if (activeIssueHold(await ledger(), issue, now())) return false;
    const answer = await peer.exchange(claimant, {
      kind: "send-back",
      decision: {
        binding: saved.proposal.binding,
        reviewedHead: head,
        pullNumber: reviewed.pullNumber,
        improvements: decision.improvements,
      },
    } satisfies PrivatePlanMessage);
    return answer?.authenticatedPeer === claimant && answer.payload === true;
  }

  async function receivePrivatePlan(peer: string, message: PrivatePlanMessage): Promise<unknown> {
    if (!options.privatePlanPeer?.hasPeer(peer)) return null;
    if (activeIssueHold(await ledger(), issue, now())) return null;
    if (message.kind === "send-back") {
      if (peer !== message.decision.binding.primary) return null;
      return receivePeerSendBack(message.decision);
    }
    if (!(await primaryAuthority())) return null;
    if (message.kind === "review-plan") return receiveReviewPlan(peer, message);
    if (message.kind === "ready") {
      const scope = message.binding;
      return (
        scope.claimant === peer && scope.primary === here && (await exactPeerClaim(scope, false))
      );
    }
    if (message.kind === "approval") {
      return servePrivatePlanApproval(
        {
          async readApproved(binding) {
            const saved = await primaryPlan(binding);
            if (!saved?.approved || !samePrivatePlanBinding(saved.proposal.binding, binding))
              return null;
            if (activeIssueHold(await ledger(), issue, now())) return null;
            return { files: saved.proposal.files, heavy: saved.proposal.heavy };
          },
        },
        peer,
        message.request,
      );
    }
    return receivePrivateProposal(peer, message.proposal);
  }

  async function receiveReviewPlan(
    peer: string,
    message: Extract<PrivatePlanMessage, { kind: "review-plan" }>,
  ) {
    const { proposal, head, pullNumber } = message;
    const { binding } = proposal;
    if (
      binding.claimant !== peer ||
      binding.primary !== here ||
      !(await exactPeerClaim(binding, true, head)) ||
      !(await directPlanEligible(proposalRecord(proposal), peer)) ||
      protectedChanges(proposal.files, await options.releaseRecipeFiles()).length
    )
      return false;
    const pull = issuePull(await adapter.readFacts([issue]));
    if (
      pull?.number !== pullNumber ||
      pull.head !== head ||
      !(await primaryAuthority()) ||
      !(await exactPeerClaim(binding, true, head)) ||
      activeIssueHold(await ledger(), issue, now())
    )
      return false;
    if (await peerPlans.record(proposal, true)) wake();
    const saved = await peerPlans.read();
    return saved?.approved === true && isDeepStrictEqual(saved.proposal, proposal);
  }

  async function receivePrivateProposal(peer: string, proposal: PrivatePlanProposal) {
    if (
      proposal.binding.claimant !== peer ||
      proposal.binding.primary !== here ||
      !(await exactPeerClaim(proposal.binding, false))
    )
      return null;
    if (protectedChanges(proposal.files, await options.releaseRecipeFiles()).length) return null;
    const facts = await adapter.readFacts([issue]);
    const entry = facts.issues.find((value) => value.number === issue);
    if (!entry?.trust.trusted || entry.labels.includes("factory:blocked") || issuePull(facts))
      return null;
    if (
      !(await primaryAuthority()) ||
      !(await exactPeerClaim(proposal.binding, false)) ||
      activeIssueHold(await ledger(), issue, now())
    )
      return null;
    if (await peerPlans.record(proposal)) wake();
    return null;
  }

  async function deliverDirectReviewPlan(facts: LeanGitHubFacts) {
    const pull = issuePull(facts);
    if (!pull) return;
    const go = (await ledger()).runtimeGo?.[issue];
    if (!go?.direct || go.reviewPlanDelivered) return;
    const primary = await secondaryPrimary();
    const peer = options.privatePlanPeer;
    if (!primary) return;
    privatePlanRecoveryWait =
      "Pull request published. Waiting to deliver its plan to the primary Host for review.";
    if (!peer?.hasPeer(primary)) return;
    const proposal = await localPeerPlan(primary, go.plan);
    if (!proposal || !(await exactPeerClaim(proposal.binding, true, pull.head))) return;
    const answer = await peer
      .exchange(primary, {
        kind: "review-plan",
        proposal,
        head: pull.head,
        pullNumber: pull.number,
      })
      .catch(() => null);
    if (answer?.authenticatedPeer !== primary || answer.payload !== true) return;
    privatePlanRecoveryWait = null;
    await state.mutate(projectId, (data: RuntimeLedger) => {
      const current = data.runtimeGo?.[issue];
      if (
        current?.claimGeneration === proposal.binding.generation &&
        current.plan.revision === proposal.binding.planRevision
      )
        current.reviewPlanDelivered = true;
    });
  }

  function proposalRecord(proposal: PrivatePlanProposal): PlanRecord {
    return {
      revision: proposal.binding.planRevision,
      files: proposal.files,
      postedAt: proposal.postedAt,
      heavy: proposal.heavy,
    };
  }

  async function routePrivatePeerProposal() {
    const saved = await peerPlans.read();
    if (!saved || saved.approved || !(await primaryPlan(saved.proposal.binding))) return;
    const event = privatePeerPlanEvent(saved.proposal);
    const data = await ledger();
    if (data.pendingEvents.some(({ routed }) => isDeepStrictEqual(routed.event, event))) return;
    await operations.router.route(event);
  }

  function planEvent(posted: PlanRecord): PlanPosted {
    const event = {
      kind: "plan-posted" as const,
      issue,
      files: posted.files,
      planRevision: posted.revision,
    };
    return event;
  }

  async function shouldJudgePlan(event: PlanPosted): Promise<boolean> {
    requireIssue(event.issue);
    const remote = await peerPlans.read();
    if (remote && isDeepStrictEqual(privatePeerPlanEvent(remote.proposal), event)) return true;
    const facts = await adapter.readFacts([issue]);
    return (
      facts.issues.some(
        (entry) => entry.number === issue && entry.labels.includes("factory:needs-plan-review"),
      ) || (await sensitive(event.files)).length > 0
    );
  }

  async function applyIssueJudgment(
    decision: IssueJudgment,
    operationId: string,
    eventIds: readonly string[],
  ): Promise<void> {
    const before = await ledger();
    if (Object.hasOwn(before.answeredEvents, judgmentReceipt(operationId))) return;
    const events = before.pendingEvents
      .filter(({ routed }) => eventIds.includes(routed.id))
      .map(({ routed }) => routed.event);
    const facts = await adapter.readFacts([issue]);
    const admission = facts.issues.find((entry) => entry.number === issue);
    const claim = before.runtimeClaims?.[issue];
    const machineClaim = await machinePlanClaim();
    const claimAttempt =
      machineClaim === undefined ? (claim?.attemptId ?? null) : (machineClaim?.attemptId ?? null);
    if (adapter.machineLease && !machineClaim)
      throw new ObsoletePlanDecision("This judgment requires a current local machine claim.");
    function stillCurrent(data: RuntimeLedger) {
      return events.some((event) => {
        if (!matchesIssueJudgment(decision, event)) return false;
        if (event.kind === "overlap-stuck") {
          const record = data.privatePlans?.[issue]?.record;
          return record?.postedAt === event.since && record.revision === admission?.plan?.revision;
        }
        if (event.kind !== "stall") return false;
        return Object.entries(data.deadlines).some(([id, wait]) => {
          const target = describeIssueWait(id);
          return (
            target?.issue === issue &&
            target.stage === event.stage &&
            wait.since === event.waitingSince &&
            wait.deadline === event.deadline
          );
        });
      });
    }
    if (
      !admission?.trust.trusted ||
      admission.labels.includes("factory:blocked") ||
      !stillCurrent(before)
    )
      throw new ObsoletePlanDecision("The assigned issue's overlap or stall has changed.");
    if (decision.kind === "replan") await requireUnpublishedReplan(facts, claimAttempt);
    if (!(await primaryAuthority())) throw new Error("Factory primary authority is fenced.");
    if (!isDeepStrictEqual(machineClaim, await machinePlanClaim()))
      throw new ObsoletePlanDecision("The machine claim changed before applying the judgment.");
    await state.mutate(projectId, (data: RuntimeLedger) => {
      if (Object.hasOwn(data.answeredEvents, judgmentReceipt(operationId))) return;
      if (!stillCurrent(data))
        throw new ObsoletePlanDecision("The assigned issue's overlap or stall has changed.");
      const recorded = recordIssueJudgment({
        ledger: data,
        decision,
        operationId,
        now: now(),
        claimAttempt,
        machineClaim,
      });
      if (!recorded)
        throw new ObsoletePlanDecision(
          "The issue's claim, plan, or hold changed before applying the decision.",
        );
    });
    wake();
  }

  async function requireUnpublishedReplan(facts: LeanGitHubFacts, claimAttempt: string | null) {
    const request = await planningRequest();
    if (
      !publication ||
      !request ||
      request.attemptId !== claimAttempt ||
      issuePull(facts) ||
      !(await verifyLease(facts))
    )
      throw new ObsoletePlanDecision("Factory can only replan the current unpublished issue.");
  }

  function acceptsCandidate(
    evidence: OpenEvidence | null,
  ): evidence is OpenEvidence & { verdict: Verdict } {
    return Boolean(
      evidence?.trust.trusted &&
      !evidence.blocked &&
      (evidence.lease?.installation === here ||
        !!evaluateForeignReview(issue, evidence.pull, evidence, here)) &&
      evidence.pull.checks !== "failing" &&
      !evidence.ownerOnly.touched.length &&
      evidence.verdict?.approved,
    );
  }

  async function currentHostCandidate(evidence: OpenEvidence): Promise<boolean> {
    if (!options.hostDispatch) return true;
    const policy = await hostReviewPolicy();
    const { reviewer } = evidence;
    return (
      !!policy &&
      reviewer?.serverId === null &&
      reviewer.installation === here &&
      reviewer.providerType === policy.providerType &&
      isDeepStrictEqual(evidence.reviewPolicy, policy)
    );
  }

  async function acceptanceChecks(pull: PullFacts, evidence: OpenEvidence): Promise<boolean> {
    if (pull.head !== evidence.pull.headSha || !(await securityReady(pull.head, pull.files)))
      return false;
    const verified = await phaseChecks(pull.head, "complete");
    return (
      checksWithRecipe(pull.checks, verified) === "passing" &&
      checksWithRecipe(evidence.pull.checks, verified) === "passing" &&
      (!batches || (await batches.readyForAcceptance(issue, pull.head)))
    );
  }

  async function acceptancePlan(evidence: OpenEvidence, admission: AdmissionFacts | undefined) {
    const proof = evidence.foreignReview?.hostProof;
    if (!proof) return admission?.go ? admission.plan : null;
    const saved = await peerPlans.read();
    return saved?.approved && saved.proposal.binding.planRevision === proof.planRevision
      ? proposalRecord(saved.proposal)
      : null;
  }

  const operationInput: OperationRuntimeInput = {
    ...guardedOperations(options),
    paseoHome: options.paseoHome,
    projectId,
    installation: here,
    state,
    runners,
    now,
    holdsIntake: () => primaryAuthority(),
    shouldJudgePlan,
    status,
    async candidate(number) {
      requireIssue(number);
      const evidence = await openEvidence();
      if (
        !(await primaryAuthority()) ||
        !acceptsCandidate(evidence) ||
        !(await currentHostCandidate(evidence))
      )
        return null;
      const facts = await adapter.readFacts([issue]);
      const pull = issuePull(facts);
      if (!pull || !(await acceptanceChecks(pull, evidence))) return null;
      const diff = await get(
        `${root}/pulls/${pull.number}`,
        z.object({
          head: z.object({ sha: fullHead }),
          additions: z.number().int(),
          deletions: z.number().int(),
        }),
      );
      if (diff.head.sha !== pull.head) return null;
      const admission = facts.issues.find((entry) => entry.number === issue);
      const approved = await acceptancePlan(evidence, admission);
      if (!approved?.revision) return null;
      const planned = approved.files;
      return {
        sha: pull.head,
        planRevision: approved.revision,
        labels: admission?.labels ?? [],
        brief: {
          approvedText: await trustedBrief(),
          plan: planned.length ? planned.join("\n") : null,
          diffSummary: {
            files: pull.files,
            outsidePlan: pull.files.filter((file) => !planned.includes(file)),
            additions: diff.additions,
            deletions: diff.deletions,
          },
          verdict: evidence.verdict,
          evidence: [{ kind: "check", label: "Checks passed on this head", text: null, url: null }],
          inFlight: [],
          recentMerges: [],
        },
      };
    },
    actions: {
      ...options.operationActions,
      async describeWait(id) {
        const target = describeIssueWait(id);
        if (!target) return options.operationActions.describeWait(id);
        if (target.issue !== issue || stopped) return null;
        return (await ledger()).deadlines[id] ? target : null;
      },
      async retryWait(id, occurrence) {
        const target = describeIssueWait(id);
        if (!target) return options.operationActions.retryWait(id, occurrence);
        if (target.issue !== issue || stopped || !(await ledger()).deadlines[id]) return;
        requestedRetries.add(id);
        wake();
      },
      async applyDecision(decision, id, eventIds) {
        if (!(await primaryAuthority())) throw new Error("Factory primary authority is fenced.");
        if ("issue" in decision) requireIssue(decision.issue);
        if (isIssueJudgment(decision)) return applyIssueJudgment(decision, id, eventIds ?? []);
        if (decision.kind === "answer-lead") {
          const delivered = await enqueueBuilder(
            `Factory Lead answered for issue #${issue}. Treat the answer as guidance within your approved scope.\n\n${decision.text}`,
            id,
          );
          if (!delivered)
            throw new Error("The issue Builder could not receive the Factory Lead answer.");
          return;
        }
        if (decision.kind === "approve-widened-plan") {
          if (await approvePrivatePeerPlan(decision.files, eventIds)) return;
          const facts = await adapter.readFacts([issue]);
          const admission = facts.issues.find((entry) => entry.number === issue);
          const posted = admission?.plan;
          if (
            !admission?.trust.trusted ||
            admission.labels.includes("factory:blocked") ||
            !(await verifyLease(facts)) ||
            !posted?.revision ||
            !sameFiles(posted.files, decision.files)
          )
            throw new ObsoletePlanDecision(
              "The private plan or its claim changed before approval.",
            );
          if (!(await holds("intake"))) throw new Error("The Factory intake lane moved.");
          const head = await branchHead(branch);
          if (!(await currentPlan(posted, head)))
            throw new ObsoletePlanDecision("The private plan is no longer eligible for approval.");
          const machineClaim = await machinePlanClaim();
          await state.mutate(projectId, (data: RuntimeLedger) => {
            const authorized = data.pendingEvents.some(
              ({ routed }) =>
                eventIds?.includes(routed.id) && isDeepStrictEqual(routed.event, planEvent(posted)),
            );
            if (
              !authorized ||
              boundPrivatePlan(data, planScope, head, machineClaim)?.record.revision !==
                posted.revision
            )
              throw new ObsoletePlanDecision(
                "This decision does not authorize the current private plan.",
              );
            (data.runtimePlanApproval ??= {})[issue] = posted;
          });
          wake();
          return;
        }
        throw new ObsoletePlanDecision("This Factory decision has no configured effect.");
      },
      async postSendBack({ issue: number }) {
        requireIssue(number);
        // The acceptance ledger already holds the findings for private delivery.
      },
      async sendBackToBuilder({ issue: number, eventId }) {
        requireIssue(number);
        if (!(await primaryAuthority())) throw new Error("Factory primary authority is fenced.");
        const head = await branchHead(branch);
        const data = await ledger();
        const decision = data.acceptances[issue]?.findLast((entry) => entry.sha === head);
        if (decision?.outcome !== "sent-back" || eventId !== acceptanceEventId(issue, head))
          throw new Error("Factory needs a matching current reviewed head for send-back.");
        const claimant = options.hostDispatch
          ? (await adapter.machineLease?.readClaim(issue))?.record.installation
          : undefined;
        if (claimant && claimant !== here) {
          if (!(await sendBackToPeer(claimant, head, decision)))
            throw new Error(
              "Factory is waiting to deliver the Lead's findings to the peer Builder.",
            );
          return;
        }
        const saved = boundPrivatePlan(data, planScope, head, await machinePlanClaim());
        const go = data.runtimeGo?.[issue]?.plan;
        if (
          !saved ||
          !isDeepStrictEqual(go, saved.record) ||
          decision.planRevision !== saved.record.revision
        )
          throw new Error(
            "Factory needs a current private plan and matching reviewed head for send-back.",
          );
        const text = sendBackFindings(decision.improvements);
        const handoff = await publicationInstructions(saved.record, head);
        if (
          !(await enqueueBuilder(
            [text, handoff].filter(Boolean).join("\n\n"),
            eventId,
            saved.agentId,
            { posted: saved.record, head },
          ))
        )
          throw new Error("Factory is waiting to deliver the Lead's findings to the Builder.");
      },
    },
  };
  const operations =
    shared?.bind(issue, operationInput, () => readBuilderClaim(issue)) ??
    createOperationRuntime(operationInput);

  async function hasLocalPublishedHead(head: string): Promise<boolean> {
    const data = await ledger();
    const receipts = Object.values(data.builderPublications ?? {}).filter(
      (receipt) =>
        receipt.issue === issue &&
        receipt.branch === branch &&
        receipt.head === head &&
        !!receipt.pushedAt &&
        !!savedRunner(data, receipt.builderAgentId, "lead") &&
        data.runners[receipt.builderAgentId].installation === here,
    );
    for (const receipt of receipts) {
      const agent = await options.runner.agentStorage.get(receipt.builderAgentId);
      if (agent?.workspaceId === receipt.workspaceId) return true;
    }
    return false;
  }

  async function observeMergedOnSecondary(pr: PullRef, mergeSha: string): Promise<void> {
    const data = await ledger();
    const tracking =
      data.leases[issue]?.installation === here ||
      Object.keys(data.runners).some((agentId) => localHostBuilder(data, agentId));
    if (!tracking) return;
    const [confirmed, closed] = await Promise.all([
      adapter.gateDeps.read(issue).catch(() => null),
      get(
        `${root}/issues/${issue}`,
        z.object({
          number: z.literal(issue),
          state: z.enum(["open", "closed"]),
          pull_request: z.unknown().optional(),
        }),
      ).catch(() => null),
    ]);
    if (
      closed?.state !== "closed" ||
      closed.pull_request !== undefined ||
      confirmed?.kind !== "merged" ||
      confirmed.mergeSha !== mergeSha ||
      confirmed.pull.number !== pr.number ||
      confirmed.pull.headSha !== pr.headSha ||
      !confirmed.pull.sameRepo ||
      !confirmed.pull.targetsDefaultBranch ||
      confirmed.pull.branch !== branch ||
      !(await hasLocalPublishedHead(pr.headSha))
    ) {
      await operations.recordActivity(key("secondary-merge-evidence", issue, pr.headSha), {
        class: "mechanical",
        kind: "secondary-merge-evidence",
        issue,
        text: "Factory is preserving this Builder workspace until the issue is closed and GitHub confirms its recorded published head merged.",
        url: null,
      });
      return;
    }
    await saveMerge(pr.headSha, mergeSha, true);
  }

  async function recoverMerged(facts: LeanGitHubFacts): Promise<boolean> {
    const merged = facts.merged.find((entry) => entry.issue === issue);
    if (!merged) return false;
    if (!(await live())) return true;
    if ((await ledger()).runtimeMerges?.[issue]?.settled) return true;
    if ((options.hostDispatch || options.machineClaims) && !(await primaryAuthority())) {
      await observeMergedOnSecondary(merged.pr, merged.mergeSha);
      return true;
    }
    const result = await gate.recoverMerged(issue, merged.pr);
    if ("mergeSha" in result) {
      await saveMerge(merged.pr.headSha, result.mergeSha, true);
      return true;
    }
    if (result.code === "merge-inconsistent") await reportOwner(result.code, result.refused);
    return true;
  }

  async function pendingOwnerDecision(): Promise<boolean> {
    const data = await ledger();
    if (activeIssueHold(data, issue, now())) return true;
    return data.escalations.some(
      (entry) => entry.answeredAt === null && entry.blocksIssues.includes(issue),
    );
  }

  function currentStage(facts: LeanGitHubFacts, data: RuntimeLedger) {
    const admission = facts.issues.find((entry) => entry.number === issue);
    return stageWait(issue, deriveStages(facts, data, here).get(issue), admission);
  }

  function openLocalRunners(data: RuntimeLedger): RunnerRecord[] {
    return Object.values(data.runners).filter(
      (entry) => entry.issue === issue && entry.closedAt === null && entry.serverId === null,
    );
  }

  function currentStatus(runner: RunnerRef): RunnerStatus | undefined {
    const agent = options.runner.agentManager.getAgent(runner.agentId);
    return statuses.get(runner.agentId) ?? (agent ? runnerStatusFromAgent(agent) : undefined);
  }

  function desiredIssueWaits(
    facts: LeanGitHubFacts | null,
    data: RuntimeLedger,
  ): Map<string, number> {
    const desired = new Map<string, number>();
    if (!facts || data.runtimeMerges?.[issue]?.settled) return desired;
    const hasEscalation = data.escalations.some(
      (entry) => entry.answeredAt === null && entry.blocksIssues.includes(issue),
    );
    if (activeIssueHold(data, issue, now())) return desired;
    const stage = hasEscalation ? null : currentStage(facts, data);
    if (stage) {
      const park = data.runtimeParks?.[issue];
      if (park?.stageKey === stage.id) {
        const id = waitKey(issue, "parked", stage.id, park.reason);
        desired.set(id, stageMinutes.parked * minute);
      } else {
        desired.set(stage.id, stage.duration);
      }
    } else if (!hasEscalation) {
      const merged = facts.merged.find((entry) => entry.issue === issue);
      if (merged) {
        const id = waitKey(issue, "merged", merged.mergeSha);
        desired.set(id, stageMinutes.merged * minute);
      }
    }
    for (const runner of openLocalRunners(data)) {
      const wait = runnerWait(issue, runner, currentStatus(runner));
      if (wait) desired.set(wait.id, wait.duration);
    }
    return desired;
  }

  async function syncIssueWaits(
    facts: LeanGitHubFacts | null,
    observedGeneration?: string | null,
  ): Promise<void> {
    if (!(await active())) return;
    const data = await ledger();
    const waits = desiredIssueWaits(facts, data);
    const desired = await ownedIssueWaits(waits, facts, observedGeneration);
    if (!desired || !(await active())) return;
    const prefix = waitPrefix(issue);
    const capacity = capacityWaitKey(issue);
    const isIssueWait = (id: string) => id !== capacity && id.startsWith(prefix);
    const existing = Object.keys(data.deadlines).filter(isIssueWait);
    for (const set of [attemptedRunnerWaits, requestedRetries, quotaResetAttempts]) {
      for (const id of set) if (!waits.has(id)) set.delete(id);
    }
    if (existing.length === desired.size && existing.every((id) => desired.has(id))) return;
    await state.mutate(projectId, (current) => {
      const start = now();
      for (const id of Object.keys(current.deadlines)) {
        if (isIssueWait(id) && !desired.has(id)) delete current.deadlines[id];
      }
      for (const [id, duration] of desired) {
        current.deadlines[id] ??= {
          since: start.toISOString(),
          deadline: new Date(+start + duration).toISOString(),
          firedAt: null,
          breaches: 0,
        };
      }
    });
  }

  async function ownedIssueWaits(
    waits: Map<string, number>,
    facts: LeanGitHubFacts | null,
    observedGeneration?: string | null,
  ): Promise<Map<string, number> | null> {
    if (!facts || !options.hostDispatch) return waits;
    if (await primaryAuthority()) return observedGeneration === undefined ? waits : null;
    // Only the outer observation pins the claim before reading issue facts. Inner dispatch
    // reads must not associate evidence from an old claim with a replacement generation.
    if (observedGeneration === undefined) return null;
    const result = new Map<string, number>();
    if (!observedGeneration || !waits.size) return result;
    if (observedGeneration !== (await machineBuilderGeneration(issue))) return result;
    for (const [id, duration] of waits) {
      const target = describeIssueWait(id);
      if (target && claimantStages.has(target.stage))
        result.set(`${id}:claim:${observedGeneration}`, duration);
    }
    return result;
  }

  async function observeIssueWaits() {
    let generation: string | null | undefined;
    if (options.hostDispatch && !(await primaryAuthority()))
      generation = await machineBuilderGeneration(issue);
    return { facts: await adapter.readFacts([issue]), generation };
  }

  async function rememberPark(reason: ParkReason | null, facts: LeanGitHubFacts): Promise<void> {
    const data = await ledger();
    const stage = currentStage(facts, data);
    const parked = stage && reason ? { stageKey: stage.id, reason } : undefined;
    if (isDeepStrictEqual(parked, data.runtimeParks?.[issue])) return;
    await state.mutate(projectId, (saved: RuntimeLedger) => {
      const parks = (saved.runtimeParks ??= {});
      if (parked) parks[issue] = parked;
      else delete parks[issue];
    });
    await syncIssueWaits(facts);
  }

  async function factsForDispatcher(): Promise<LeanGitHubFacts> {
    const facts = await adapter.readFacts([issue]);
    const merged = await recoverMerged(facts);
    const waiting = await pendingOwnerDecision();
    const ours = facts.issues.filter((entry) => entry.number === issue);
    const scoped = { ...facts, issues: merged || waiting ? [] : ours };
    const checked = merged || waiting ? scoped : await withReviewChecks(scoped);
    await syncIssueWaits(checked);
    return checked;
  }

  async function withReviewChecks(facts: LeanGitHubFacts): Promise<LeanGitHubFacts> {
    const pull = issuePull(facts);
    if (!pull || pull.checks === "failing" || !(await primaryAuthority())) return facts;
    const foreign = await foreignBinding(pull.head);
    const verified = await phaseChecks(pull.head, "before-review");
    const checks = checksWithRecipe(pull.checks, verified);
    const input = verified ? null : await adapter.readIssueGateInputs(issue, pull.head);
    const reviewEligible = options.hostDispatch
      ? verified?.configCommit === (await hostReviewPolicy())?.configCommit && !!verified
      : !!verified || !!(input?.trusted && input.protectedPaths.length === 0);
    return {
      ...facts,
      pulls: facts.pulls.map((item) =>
        item.number === pull.number
          ? {
              ...item,
              checks,
              reviewEligible,
              foreignReviewHead: foreign && reviewEligible ? pull.head : undefined,
            }
          : item,
      ),
    };
  }

  async function advanceRecipeHost(facts: LeanGitHubFacts): Promise<void> {
    const pull = issuePull(facts);
    if (!recipeGates || !pull || pull.checks === "failing" || !(await primaryAuthority())) return;
    const approval = await exactApproval(await ledger(), pull.head);
    if (approval.verdict?.approved === true && approval.reviewer?.providerType === "claude") {
      await recipeGates.afterReview(issue, pull.head);
    }
  }

  function freshAction(
    action: NonMergeAction,
    facts: LeanGitHubFacts,
    data: RuntimeLedger,
    ctx: DispatchContext,
  ): boolean {
    const stages = deriveStages(facts, data, here);
    return plan(stages, data, ctx).some((next) => isDeepStrictEqual(action, next));
  }

  async function approvePrivatePeerPlan(
    files: readonly string[],
    eventIds?: readonly string[],
  ): Promise<boolean> {
    const remote = await peerPlans.read();
    if (!remote || !(await primaryPlan(remote.proposal.binding))) return false;
    if (
      !sameFiles(files, remote.proposal.files) ||
      !(await exactPeerClaim(remote.proposal.binding, false)) ||
      protectedChanges(files, await options.releaseRecipeFiles()).length
    )
      throw new ObsoletePlanDecision("The private peer plan or claim changed before approval.");
    const facts = await adapter.readFacts([issue]);
    const admitted = facts.issues.find((entry) => entry.number === issue);
    if (
      !admitted?.trust.trusted ||
      admitted.labels.includes("factory:blocked") ||
      !(await primaryAuthority()) ||
      !(await exactPeerClaim(remote.proposal.binding, false))
    )
      throw new ObsoletePlanDecision("The private peer plan is no longer eligible.");
    if (!(await peerPlans.approveDecision(remote.proposal, eventIds ?? [])))
      throw new ObsoletePlanDecision(
        "This decision does not authorize the current private peer plan.",
      );
    wake();
    return true;
  }

  async function authorizeBuilderGo(
    posted: PlanRecord,
    head: string,
  ): Promise<BuilderAuthorization | null> {
    const primary = await secondaryPrimary();
    if (primary) {
      const grant = await secondaryAuthorization(primary, posted, true);
      return grant ? { posted, head, ...grant } : null;
    }
    if (!(await primaryAuthority())) return null;
    const event = planEvent(posted);
    if (!(await shouldJudgePlan(event))) return { posted, head };
    if (isDeepStrictEqual((await ledger()).runtimePlanApproval?.[issue], posted))
      return { posted, head };
    await operations.router.route(event);
    return null;
  }

  async function sendGo(
    action: Extract<NonMergeAction, { kind: "send-go" }>,
    facts: LeanGitHubFacts,
  ): Promise<void> {
    const posted = facts.issues.find((entry) => entry.number === issue)?.plan;
    if (!posted || !sameFiles(action.files, posted.files)) return;
    const before = await ledger();
    const overlaps = Object.values(before.leases).find((lease) => {
      if (lease.issue === issue || lease.released || lease.installation !== here) return false;
      const other = before.runtimeGo?.[lease.issue]?.plan;
      return other?.files.some((file) => posted.files.includes(file));
    });
    if (overlaps) {
      await operations.router.route({
        kind: "overlap-stuck",
        issue,
        with: [overlaps.issue],
        since: posted.postedAt,
      });
      return;
    }
    const head = await branchHead(branch);
    if (!(await currentPlan(posted, head))) return;
    const authorization = await authorizeBuilderGo(posted, head);
    if (!authorization) return;
    const builderAgentId = action.lead.agentId;
    const claimGeneration = adapter.machineLease ? await machineBuilderGeneration(issue) : null;
    if (
      adapter.machineLease &&
      (!claimGeneration || !localHostBuilder(await ledger(), builderAgentId))
    )
      return;
    const handoff = publication ? await publicationInstructions(posted, head) : "";
    const sent = await enqueueBuilder(
      [
        `Proceed with the recorded plan. Edit only these approved files:\n${posted.files.join("\n")}`,
        handoff,
      ]
        .filter(Boolean)
        .join("\n\n"),
      claimGeneration ? key("go", posted, claimGeneration) : key("go", posted),
      action.lead.agentId,
      authorization,
      claimGeneration ?? undefined,
    );
    if (!sent || (claimGeneration && claimGeneration !== (await machineBuilderGeneration(issue))))
      return;
    const machineClaim = await machinePlanClaim();
    await state.mutate(projectId, (data: RuntimeLedger) => {
      if (
        boundPrivatePlan(data, planScope, head, machineClaim)?.record.revision !== posted.revision
      )
        return;
      if (claimGeneration && !localHostBuilder(data, builderAgentId)) return;
      (data.runtimeGo ??= {})[issue] = {
        plan: posted,
        at: now().toISOString(),
        ...(authorization.direct ? { direct: true } : {}),
        ...(claimGeneration ? { builderAgentId, claimGeneration } : {}),
      };
    });
    wake();
  }

  async function routeAcceptance(): Promise<void> {
    const candidate = await operationInput.candidate(issue);
    if (candidate)
      await operations.router.route({ kind: "reviewed-green", issue, sha: candidate.sha });
  }

  async function sendRepair(
    action: Extract<NonMergeAction, { kind: "send-repair" }>,
    facts: LeanGitHubFacts,
  ): Promise<void> {
    const pull = issuePull(facts);
    if (!pull) return;
    const id = key("repair", issue, pull.head, action.findings, action.lead.agentId);
    if ((await ledger()).runtimeRepairs?.[id]) return;
    const go = (await ledger()).runtimeGo?.[issue]?.plan;
    if (!go || !(await currentPlan(go, pull.head))) return;
    const handoff = await publicationInstructions(go, pull.head);
    if (
      !(await enqueueBuilder(
        [action.findings, handoff].filter(Boolean).join("\n\n"),
        id,
        action.lead.agentId,
        { posted: go, head: pull.head },
      ))
    )
      return;
    await state.mutate(projectId, (data: RuntimeLedger) => {
      (data.runtimeRepairs ??= {})[id] = true;
    });
  }

  async function openRunner(
    action: Extract<NonMergeAction, { kind: "open-runner" }>,
    facts: LeanGitHubFacts,
  ): Promise<void> {
    const permission = action.role === "lead" ? await canOpenBuilder() : true;
    if (!permission) return;
    if (action.role === "foreman-op") {
      await routeAcceptance();
      return;
    }
    if (action.role === "reviewer") {
      const pull = issuePull(facts);
      if (!pull || !pull.reviewEligible) return;
    }
    const recovery = typeof permission === "object" ? permission : undefined;
    let opened;
    try {
      opened = await openRunnerOrDefer(action.role, recovery);
    } catch (error) {
      if (!recovery) throw error;
      privatePlanRecoveryWait =
        error instanceof SecondaryRecoveryRefusal || error instanceof PausedBuilderRefusal
          ? error.message
          : "Factory could not verify or start the saved secondary Builder launch. Check the daemon log.";
      if (!(error instanceof SecondaryRecoveryRefusal || error instanceof PausedBuilderRefusal))
        throw error;
      return;
    }
    if (!opened) return;
    if (!("parked" in opened)) {
      await rememberPark(null, facts);
      return;
    }
    await rememberPark(opened.parked, facts);
    if (opened.parked.kind === "quota") {
      await operations.router.route({
        kind: "no-account",
        providerType: opened.parked.providerType,
        resetsAt: opened.parked.resetsAt,
      });
    }
  }

  async function release(
    why: "pause" | "disable" | "done" | "capacity" | "takeover",
  ): Promise<void> {
    if (!(await claimantAuthority())) return;
    await adapter.lease.release(issue, why);
    const local = (await ledger()).leases[issue];
    if (local && !local.released) await saveLease({ ...local, released: true });
  }

  async function executeClaim(facts: LeanGitHubFacts): Promise<void> {
    if (!(await claimantAuthority())) return;
    if (deferredLeadReattach.size > 0 && !(await canReclaimDeferredLeads(facts))) return;
    const result = await adapter.lease.acquire(issue);
    if (result.outcome !== "claimed" && result.outcome !== "held") return;
    await saveLease(result.lease);
    const leases = facts.leases.filter(
      (entry) => entry.issue !== issue || entry.installation !== here,
    );
    await syncIssueWaits({ ...facts, leases: [...leases, result.lease] });
    wake();
  }

  async function executePlanned(action: NonMergeAction): Promise<void> {
    const [facts, data, ctx] = await Promise.all([factsForDispatcher(), ledger(), context()]);
    if (options.machineClaims || options.hostDispatch) {
      const { roles } = resolveMachineRoles(ctx.config, here);
      const lease = facts.leases.find((value) => value.issue === issue) ?? null;
      if (!allowsMachineAction(roles, action, lease)) return;
      if (
        action.kind === "open-runner" &&
        !ctx.lanesHeld.has("intake") &&
        (action.role !== "lead" || !(await secondaryPrimary()))
      )
        return;
    } else if (!ctx.lanesHeld.has("intake")) return;
    if (!freshAction(action, facts, data, ctx)) return;
    switch (action.kind) {
      case "claim":
        await executeClaim(facts);
        return;
      case "open-runner":
        if (action.role === "lead" && deferredLeadReattach.size > 0) return;
        await openRunner(action, facts);
        await syncIssueWaits(facts);
        return;
      case "send-go":
        if (deferredLeadReattach.has(action.lead.agentId)) return;
        await sendGo(action, facts);
        return;
      case "send-repair":
        if (deferredLeadReattach.has(action.lead.agentId)) return;
        await sendRepair(action, facts);
        return;
      case "deliver-send-back":
        // The operational sidecar owns delivery and retries under the reviewed-head event ID.
        await operations.reconcile();
        return;
    }
  }

  async function execute(action: NonMergeAction): Promise<void> {
    if (!(await active())) return;
    if ("issue" in action && action.issue !== null) requireIssue(action.issue);
    switch (action.kind) {
      case "renew-lease":
        if (await claimantAuthority()) await saveLease(await adapter.lease.renew(issue));
        return;
      case "release-lease":
        await release(action.why);
        return;
      case "park":
        await rememberPark(action.reason, await adapter.readFacts([issue]));
        if (action.reason.kind === "quota") {
          await operations.router.route({
            kind: "no-account",
            providerType: action.reason.providerType,
            resetsAt: action.reason.resetsAt,
          });
        }
        return;
      case "route":
        if ("issue" in action.event && action.event.issue !== null)
          requireIssue(action.event.issue);
        await operations.router.route(action.event);
        return;
      case "close-runner": {
        const target = savedRunner(await ledger(), action.runner.agentId, action.runner.role);
        if (target && !deferredLeadReattach.has(target.agentId) && (await holds("intake"))) {
          await runners.close(target, action.reason);
        }
        return;
      }
      case "start-delivery":
        if (!(await holds("delivery"))) return;
        if (!options.delivery)
          throw new Error("Configure a Factory delivery adapter before starting delivery.");
        await options.delivery.start(action.job);
        return;
      default:
        return executePlanned(action);
    }
  }

  const reconciler = createLeanReconciler({
    projectId,
    state,
    facts: factsForDispatcher,
    context,
    execute,
    now,
    practice: options.practice && { issue, observer: options.practice },
    mergeGate: {
      evaluate: gate.evaluate,
      async merge(...args) {
        const result = await gate.merge(...args);
        if ("refused" in result && result.code === "merge-inconsistent")
          await reportOwner(result.code, result.refused);
        return result;
      },
    },
    async recordMerge(number, head, mergeSha) {
      requireIssue(number);
      await saveMerge(head, mergeSha, true);
    },
  });

  async function mergeRebasedHead(facts: LeanGitHubFacts): Promise<boolean> {
    const pull = issuePull(facts);
    if (!options.reviewObjects || !pull || pull.checks !== "passing" || !(await live()))
      return false;
    if (await pendingOwnerDecision()) return false;
    const approval = await readApproval(issue, pull.head);
    if (!("rebaseProof" in approval)) return false;
    const decision = await gate.evaluate(issue);
    if (!decision.ready || decision.pr.headSha !== pull.head) return true;
    const result = await gate.merge(issue, decision.pr, decision.verdict, decision.acceptance);
    if ("mergeSha" in result) await saveMerge(pull.head, result.mergeSha, true);
    else if (result.code === "merge-inconsistent") await reportOwner(result.code, result.refused);
    return true;
  }

  async function discloseSameAccount(runner: RunnerRef, verdict: Verdict): Promise<boolean> {
    if ((await options.allowSameAccount?.()) !== true) {
      await reportOwner(
        "review-account",
        "The project needs another eligible Reviewer account or an explicit same-account review policy.",
      );
      return false;
    }
    const disclosure = {
      kind: "same-account" as const,
      issue,
      reviewer: runner.agentId,
      head: verdict.sha,
    };
    const { id } = disclosureReceipt(projectId, disclosure);
    await postDisclosure(disclosure);
    await operations.recordActivity(id, {
      class: "judgment",
      kind: "same-account-review",
      issue,
      text: sameAccountDisclosure,
      url: null,
    });
    return true;
  }

  async function ownsReviewRunner(runner: RunnerRecord): Promise<boolean> {
    if (!options.hostDispatch && !adapter.machineLease) return true;
    const policy = await hostReviewPolicy();
    return (
      !!policy &&
      runner.installation === here &&
      runner.serverId === null &&
      runner.providerType === policy.providerType
    );
  }

  async function reviewReplyEvidence(runner: RunnerRecord) {
    const provenance = runner.reviewAccountSelection ?? runner.foreignReviewLaunch;
    if (provenance?.issue !== issue || provenance.reviewerAgentId !== runner.agentId) {
      await reportOwner(
        "review-provenance",
        "Factory could not verify this Reviewer's recorded launch.",
      );
      return null;
    }
    const evidence = await openEvidence();
    if (!evidence) return null;
    if (evidence.pull.headSha !== provenance.headSha) {
      await runners.close(runner, "The pull request head changed.");
      return null;
    }
    if (!evidence.trust.trusted || evidence.blocked || evidence.ownerOnly.touched.length)
      return null;
    const binding = runner.foreignReviewLaunch ? await foreignBinding(provenance.headSha) : null;
    if (runner.foreignReviewLaunch ? !binding : evidence.lease?.installation !== here) return null;
    if (!(await ownsReviewRunner(runner))) return null;
    const reply = await runners.lastReply(runner);
    const verdict = reply ? reviewReply(provenance.headSha, reply, runner) : null;
    return verdict ? { evidence, verdict, binding } : null;
  }

  async function foreignVerdict(
    runner: RunnerRecord,
    result: NonNullable<Awaited<ReturnType<typeof reviewReplyEvidence>>>,
  ) {
    const { verdict, evidence, binding } = result;
    const launch = runner.foreignReviewLaunch;
    if (!launch || !binding || !isDeepStrictEqual(binding, await foreignBinding(verdict.sha)))
      return null;
    return recordForeignReview(
      issue,
      evidence.pull,
      {
        reviewer: runner,
        verdict,
        reviewPolicy: binding.policy,
        foreignReview: {
          submission: binding.submission,
          launch,
          ...(binding.hostProof ? { hostProof: binding.hostProof } : {}),
        },
        lead: null,
        acceptance: null,
        acceptanceSession: null,
      },
      here,
    );
  }

  async function saveReview(verdict: Verdict, recorded: RecordedForeignReview | null) {
    return state.mutate(projectId, (data: RuntimeLedger) => {
      const verdicts = (data.localVerdicts ??= {});
      const previous = verdicts[issue];
      const unchangedRunner =
        previous?.reviewer.agentId === verdict.reviewer.agentId && previous.sha === verdict.sha;
      if (!recorded) {
        verdicts[issue] = unchangedRunner ? previous : verdict;
        return { verdict: verdicts[issue], recorded: null };
      }
      const reviews = (data.runtimeForeignReviews ??= {});
      const reviewKey = foreignReviewKey(verdict, recorded.submission.generation);
      if (unchangedRunner) {
        const first = reviews[reviewKey];
        return first ? { verdict: previous, recorded: first } : null;
      }
      verdicts[issue] = verdict;
      reviews[reviewKey] = recorded;
      return { verdict, recorded };
    });
  }

  async function captureReview(runner: RunnerRecord): Promise<void> {
    if (!(await primaryAuthority())) return;
    const result = await reviewReplyEvidence(runner);
    if (!result) return;
    const { verdict } = result;
    if (
      runner.reviewAccountSelection?.mode === "same-account" &&
      !(await discloseSameAccount(runner, verdict))
    )
      return;
    const recorded = runner.foreignReviewLaunch ? await foreignVerdict(runner, result) : null;
    if ((runner.foreignReviewLaunch && !recorded) || !(await primaryAuthority())) return;
    const saved = await saveReview(verdict, recorded);
    if (!saved) return;
    if (saved.recorded) {
      const { independence } = saved.recorded;
      await operations.recordActivity(key(independence, issue, saved.verdict.sha, runner.agentId), {
        class: "judgment",
        kind: independence,
        issue,
        text:
          independence === "unverified-foreign"
            ? "Account independence unverified, foreign build."
            : "The primary Reviewer and foreign Builder used different providers.",
        url: null,
      });
    }
    await operations.recordVerdict(issue, saved.verdict);
    await runners.close(runner, "Reviewer recorded its verdict on the exact head.");
    wake();
  }

  async function clearPublicationWait(wait: BuilderPublicationWait) {
    const questions = operationInput.questions;
    const old = (await questions.readQuestions(wait.agentId)).find((q) => q.id === wait.questionId);
    if (old?.status === "open")
      await questions.mutateQuestions(wait.agentId, { operation: "withdraw", id: wait.questionId });
    await state.mutate(projectId, (current: RuntimeLedger) => {
      if (current.builderPublicationWaits?.[issue]?.questionId === wait.questionId)
        delete current.builderPublicationWaits[issue];
    });
  }

  async function publicationWait(runner: RunnerRecord, reason: string | null) {
    const data: RuntimeLedger & ReplyLedger = await ledger();
    const wait = data.builderPublicationWaits?.[issue];
    if (wait && (wait.agentId !== runner.agentId || !reason)) await clearPublicationWait(wait);
    if (!reason) return;
    if (!wait || wait.agentId !== runner.agentId || wait.reason !== reason) {
      await state.mutate(projectId, (current: RuntimeLedger) => {
        const waits = (current.builderPublicationWaits ??= {});
        const previous = waits[issue];
        waits[issue] = {
          agentId: runner.agentId,
          reason,
          questionId: previous?.questionId ?? randomUUID(),
        };
      });
      return;
    }
    // A local question is visible in the global Open questions card. It grants no issue action.
    const pending = Object.values(data.builderReplyPublications ?? {}).some(
      (entry) => entry.issue === issue && entry.agentId === runner.agentId && entry.pull === null,
    );
    if (
      reason === builderBusyReason ||
      !pending ||
      !(await builderAuthority()) ||
      builder(data)?.agentId !== runner.agentId
    )
      return;
    const questions = operationInput.questions;
    const prior = (await questions.readQuestions(runner.agentId)).find(
      (q) => q.id === wait.questionId,
    );
    if (prior) {
      if (prior.status === "open" && prior.why !== reason)
        await questions.mutateQuestions(runner.agentId, {
          operation: "update",
          id: prior.id,
          why: reason,
        });
      return;
    }
    await questions.mutateQuestions(runner.agentId, {
      operation: "ask",
      id: wait.questionId,
      question: `How should the Factory operator resolve the blocked review pull request for issue #${issue}?`,
      why: reason,
      recommendedDefault:
        "Keep the pushed commit for review and resolve the reported publication refusal.",
    });
  }

  async function captureBuilder(runner: RunnerRecord): Promise<void> {
    if (!publication) return;
    try {
      const reply = await runners.lastReply(runner);
      if (!reply) {
        if ((await ledger()).replanRequests?.[issue])
          await captureBuilderPlan(runner.agentId, null);
        return;
      }
      if (await publication.resumePendingPull(runner)) {
        await publicationWait(runner, null);
        wake();
        return;
      }
      const proposed = readBuilderPlanReply(reply, issue);
      if (proposed) {
        await captureBuilderPlan(runner.agentId, proposed);
      } else if (await publication.capture(runner, reply)) {
        wake();
      } else {
        await captureBuilderPlan(runner.agentId, null);
      }
      await publicationWait(runner, null);
    } catch (error) {
      if (!(error instanceof BuilderGitRefusal || error instanceof GitHubWriteBudgetExceeded))
        throw error;
      options.runner.logger.warn(
        { issue, agentId: runner.agentId, reason: error.message },
        "Factory refused Builder publication",
      );
      await publicationWait(runner, error.message);
    }
  }

  async function holdsPlanCaptureFence(epoch: number | null): Promise<boolean> {
    if (epoch === null) return Boolean(await secondaryPrimary());
    return options.fenceLane("intake", epoch);
  }

  async function captureBuilderPlan(
    agentId: string,
    proposed: BuilderProposal | null,
  ): Promise<void> {
    const epoch = await options.laneEpoch("intake");
    if (!(await holdsPlanCaptureFence(epoch))) return;
    const facts = await adapter.readFacts([issue]);
    const admission = facts.issues.find((entry) => entry.number === issue);
    if (
      !admission?.trust.trusted ||
      admission.labels.includes("factory:blocked") ||
      issuePull(facts) ||
      !(await verifyLease(facts))
    )
      return;
    const request = await planningRequest();
    if (!request || !proposed || proposed.planRequest !== request.request) {
      if (request && !admission.plan)
        await enqueueBuilder(request.prompt, key("fresh-private-plan", request.request), agentId);
      return;
    }
    if (
      isDeepStrictEqual((await ledger()).privatePlans?.[issue]?.proposal, proposed) &&
      admission.plan
    )
      return;
    if (!(await holdsPlanCaptureFence(epoch)) || (await branchHead(branch)) !== request.head)
      return;
    const next = makePrivatePlan(
      planScope,
      agentId,
      request.attemptId,
      request.head,
      proposed,
      now().toISOString(),
    );
    const machineClaim = await machinePlanClaim();
    const changed = await state.mutate(projectId, (data: RuntimeLedger) => {
      const runner = builder(data);
      const replan = data.replanRequests?.[issue];
      const replanId = replan?.attemptId === request.attemptId ? replan.id : null;
      if (
        !holdsPlanClaim(data, next, machineClaim) ||
        request.replanId !== replanId ||
        runner?.agentId !== agentId ||
        currentStatus(runner)?.kind !== "idle" ||
        options.runner.agentManager.hasInFlightRun(agentId)
      )
        return false;
      const prior = boundPrivatePlan(data, planScope, request.head, machineClaim);
      if (
        prior &&
        (isDeepStrictEqual(prior.proposal, proposed) ||
          data.runtimeBuilderHead?.[issue]?.planId === prior.record.revision ||
          data.runtimeGo?.[issue]?.plan.revision === prior.record.revision)
      )
        return false;
      (data.privatePlans ??= {})[issue] = next;
      return true;
    });
    if (changed) wake();
  }

  async function processRunner(runner: RunnerRecord): Promise<void> {
    if (!(await active())) return;
    const runnerStatus = currentStatus(runner);
    if (runnerStatus?.kind === "idle") {
      if (runner.role === "foreman-op") await operations.onRunnerIdle(runner);
      if (runner.role === "reviewer") await captureReview(runner);
      if (runner.role === "lead") await captureBuilder(runner);
    }
    const wait = runnerWait(issue, runner, runnerStatus);
    if (!wait) return;
    if (!shouldRetryRunner(wait.id, runnerStatus)) return;
    if (runnerStatus?.kind === "quota" && (runner.role === "reviewer" || runner.role === "lead")) {
      await runners.recover(runner, runnerStatus, await runnerInput(runner.role));
    }
    if (runnerStatus?.kind === "detached" || runnerStatus?.kind === "error") {
      const attached = await runners.reattach([runner]);
      const agent = options.runner.agentManager.getAgent(runner.agentId);
      if (agent && attached.attached.length)
        statuses.set(runner.agentId, runnerStatusFromAgent(agent));
    }
  }

  function shouldRetryRunner(id: string, runnerStatus: RunnerStatus | undefined): boolean {
    const quotaReset =
      runnerStatus?.kind === "quota" &&
      runnerStatus.resetsAt !== null &&
      Date.parse(runnerStatus.resetsAt) <= +now();
    const afterReset = quotaReset && !quotaResetAttempts.has(id);
    if (afterReset) quotaResetAttempts.add(id);
    const requested = requestedRetries.delete(id);
    if (attemptedRunnerWaits.has(id) && !requested && !afterReset) return false;
    attemptedRunnerWaits.add(id);
    return true;
  }

  async function liveRunners(): Promise<RunnerRecord[]> {
    return openLocalRunners(await ledger());
  }

  async function maintainLease(facts: LeanGitHubFacts): Promise<void> {
    if (!(await active())) return;
    const local = facts.leases.find(
      (entry) => entry.issue === issue && entry.installation === here && !entry.released,
    );
    if (!local) return;
    const renew = options.machineClaims
      ? options.leaseTtlMs - 5 * 60_000
      : Math.min(10 * 60_000, options.leaseTtlMs / 2);
    const elapsed = +now() - (Date.parse(local.expiresAt) - options.leaseTtlMs);
    if (elapsed >= renew && (await claimantAuthority())) {
      await execute({ kind: "renew-lease", issue });
    } else {
      await saveLease(local);
    }
  }

  function localHostBuilder(data: RuntimeLedger, agentId: string): RunnerRecord | null {
    const runner = savedRunner(data, agentId, "lead");
    return runner?.installation === here && runner.closedAt === null ? runner : null;
  }

  async function finishRunners(): Promise<void> {
    for (const runner of await liveRunners()) {
      const result = await runners.close(runner, "Factory verified this issue's merge.");
      if ("refused" in result) await reportOwner("runner-close", result.refused);
    }
  }

  async function privatePlanWait(facts: LeanGitHubFacts) {
    if (facts.issues.find((item) => item.number === issue)?.plan) return null;
    const claim = await planningClaim();
    if (!claim) return null;
    const head = await branchHead(branch).catch(() => null);
    if (!head) return { kind: "unverified" } as const;
    if (boundPrivatePlan(await ledger(), planScope, head, await machinePlanClaim())) return null;
    return issuePull(facts) || head !== claim.head
      ? ({ kind: "advanced", attemptId: claim.attemptId } as const)
      : null;
  }

  function hasSavedBuilderPlan(data: RuntimeLedger): boolean {
    return Boolean(
      data.privatePlans?.[issue] || data.runtimeGo?.[issue] || data.runtimeBuilderHead?.[issue],
    );
  }

  async function hasVerifiedActiveLease(
    data: RuntimeLedger,
    facts: LeanGitHubFacts,
  ): Promise<boolean> {
    const savedLease = data.leases[issue];
    return (
      Boolean(await verifyLease(facts)) &&
      savedLease?.released === false &&
      savedLease.installation === here &&
      savedLease.branch === branch &&
      Date.parse(savedLease.expiresAt) > +now()
    );
  }

  function hasContinuousHeldClaim(runner: RunnerRecord, data: RuntimeLedger): boolean {
    const claim = data.runtimeClaims?.[issue];
    if (claim?.status !== "held" || claim.branch !== branch) return false;
    const claimStartedAt = Date.parse(claim.startedAt);
    const runnerOpenedAt = Date.parse(runner.openedAt);
    return (
      Number.isFinite(claimStartedAt) &&
      Number.isFinite(runnerOpenedAt) &&
      claimStartedAt <= runnerOpenedAt
    );
  }

  async function verifyPausedLeaseAndClaim(
    runner: RunnerRecord,
    data: RuntimeLedger,
    facts: LeanGitHubFacts,
    requireActiveLease: boolean,
  ): Promise<string | null> {
    if (requireActiveLease && !(await hasVerifiedActiveLease(data, facts))) {
      return "Factory does not hold a verified active lease for this issue.";
    }
    const openLeads = openLocalRunners(data).filter((entry) => entry.role === "lead");
    if (openLeads.length !== 1 || openLeads[0].agentId !== runner.agentId) {
      return "Factory could not verify a single original Builder runner for this paused issue.";
    }
    if (!hasContinuousHeldClaim(runner, data)) {
      return "Factory refused paused Builder recovery because the original issue claim attempt is missing or changed.";
    }
    const admission = facts.issues.find((entry) => entry.number === issue);
    if (!admission?.trust.trusted || admission.labels.includes("factory:blocked")) {
      return "Factory refused paused Builder recovery because the issue is blocked or untrusted.";
    }
    return null;
  }

  function matchesBuilderHeadTarget(
    data: RuntimeLedger,
    planRevision: string,
    boundHead: string,
    head: string,
  ): boolean {
    const target = data.runtimeBuilderHead?.[issue];
    if (!target) return true;
    return (
      Boolean(data.runtimeGo?.[issue]) &&
      target.planId === planRevision &&
      (target.head === boundHead || target.head === head)
    );
  }

  function verifyPausedPlanState(
    runner: RunnerRecord,
    data: RuntimeLedger,
    facts: LeanGitHubFacts,
    head: string,
  ): string | null {
    if (!hasSavedBuilderPlan(data)) {
      const claim = data.runtimeClaims?.[issue];
      return head === claim?.baseSha && !issuePull(facts)
        ? null
        : "Factory refused paused Builder recovery because the claim branch advanced without a recorded private plan.";
    }
    const bound = boundPrivatePlan(data, planScope, head);
    if (!bound || bound.agentId !== runner.agentId) {
      return "Factory refused paused Builder recovery because the claim branch head or private plan no longer matches the original Builder.";
    }
    const go = data.runtimeGo?.[issue];
    if (go && (!go.plan.revision || !isDeepStrictEqual(go.plan, bound.record))) {
      return "Factory refused paused Builder recovery because the recorded go approval no longer matches the original plan.";
    }
    if (!matchesBuilderHeadTarget(data, bound.record.revision, bound.head, head)) {
      return "Factory refused paused Builder recovery because the recorded Builder head no longer matches the original approved plan.";
    }
    return null;
  }

  async function verifyPausedLeadContinuity(
    runner: RunnerRecord,
    data: RuntimeLedger,
    facts: LeanGitHubFacts,
    checkOptions?: { requireActiveLease?: boolean },
  ): Promise<{ ok: true; identity: VerifiedLeadContinuity } | { ok: false; reason: string }> {
    const claimFailure = await verifyPausedLeaseAndClaim(
      runner,
      data,
      facts,
      checkOptions?.requireActiveLease ?? true,
    );
    if (claimFailure) return { ok: false, reason: claimFailure };
    const head = await branchHead(branch).catch(() => null);
    if (!head) {
      return {
        ok: false,
        reason:
          "Factory refused paused Builder recovery because the original claim branch is unavailable.",
      };
    }
    const planFailure = verifyPausedPlanState(runner, data, facts, head);
    if (planFailure) return { ok: false, reason: planFailure };
    const claim = data.runtimeClaims?.[issue];
    if (!claim) {
      return {
        ok: false,
        reason:
          "Factory refused paused Builder recovery because the original issue claim attempt is missing or changed.",
      };
    }
    const bound = hasSavedBuilderPlan(data) ? boundPrivatePlan(data, planScope, head) : null;
    return {
      ok: true,
      identity: {
        agentId: runner.agentId,
        attemptId: claim.attemptId,
        baseSha: claim.baseSha,
        head,
        planRevision: bound?.record.revision ?? null,
        goPlanRevision: data.runtimeGo?.[issue]?.plan.revision ?? null,
        targetHead: data.runtimeBuilderHead?.[issue]?.head ?? null,
      },
    };
  }

  async function verifyBuilderRestore(runner: RunnerRecord): Promise<void> {
    if (adapter.machineLease || options.hostDispatch) return;
    const expected = pendingLeadRestore.get(runner.agentId);
    const [freshData, freshFacts] = await Promise.all([ledger(), adapter.readFacts([issue])]);
    const recheck = await verifyPausedLeadContinuity(runner, freshData, freshFacts);
    if (!recheck.ok) throw new BuilderContinuityError(recheck.reason);
    if (expected && !isDeepStrictEqual(recheck.identity, expected)) {
      throw new BuilderContinuityError(
        "Factory refused paused Builder recovery because the verified claim, branch head, or plan changed before ingress opened.",
      );
    }
  }

  async function reattachVerifiedRunner(
    runner: RunnerRecord,
    continuity?: VerifiedLeadContinuity,
  ): Promise<Awaited<ReturnType<typeof runners.reattach>>> {
    if (continuity) pendingLeadRestore.set(runner.agentId, continuity);
    try {
      return await runners.reattach([runner]);
    } finally {
      if (continuity) pendingLeadRestore.delete(runner.agentId);
    }
  }

  async function deferOpenLeadRunners(): Promise<void> {
    for (const runner of await liveRunners()) {
      if (runner.role === "lead") deferredLeadReattach.add(runner.agentId);
    }
  }

  async function selectImmediateRunners(
    facts: LeanGitHubFacts,
    localLeadDeferredMode: boolean,
  ): Promise<Array<{ runner: RunnerRecord; continuity?: VerifiedLeadContinuity }>> {
    const [open, data] = await Promise.all([liveRunners(), ledger()]);
    const hasLiveLease = localLeadDeferredMode ? Boolean(await verifyLease(facts)) : true;
    const immediate: Array<{ runner: RunnerRecord; continuity?: VerifiedLeadContinuity }> = [];
    for (const runner of open) {
      if (!localLeadDeferredMode || runner.role !== "lead") {
        deferredLeadReattach.delete(runner.agentId);
        immediate.push({ runner });
        continue;
      }
      if (!hasLiveLease) {
        deferredLeadReattach.add(runner.agentId);
        continue;
      }
      const check = await verifyPausedLeadContinuity(runner, data, facts);
      if (!check.ok) {
        deferredLeadReattach.add(runner.agentId);
        await reportOwner("paused-builder-continuity", check.reason);
        continue;
      }
      deferredLeadReattach.delete(runner.agentId);
      immediate.push({ runner, continuity: check.identity });
    }
    return immediate;
  }

  async function reattachOneRecoveredRunner(
    item: { runner: RunnerRecord; continuity?: VerifiedLeadContinuity },
    localLeadDeferredMode: boolean,
  ): Promise<RunnerRef[]> {
    const { runner, continuity } = item;
    try {
      const result = await reattachVerifiedRunner(runner, continuity);
      if (result.attached.length) {
        const agent = options.runner.agentManager.getAgent(runner.agentId);
        if (agent) statuses.set(runner.agentId, runnerStatusFromAgent(agent));
      }
      return result.gone;
    } catch (error) {
      if (localLeadDeferredMode && runner.role === "lead") {
        if (error instanceof IssueAuthorityError) {
          deferredLeadReattach.add(runner.agentId);
          return [];
        }
        if (error instanceof BuilderContinuityError) {
          deferredLeadReattach.add(runner.agentId);
          await reportOwner("paused-builder-continuity", error.message);
          return [];
        }
      }
      throw error;
    }
  }

  async function reattachRecoveredRunners(facts: LeanGitHubFacts, merged: boolean): Promise<void> {
    const localLeadDeferredMode = !merged && !adapter.machineLease && !options.hostDispatch;
    const immediate = await selectImmediateRunners(facts, localLeadDeferredMode);
    const gone: RunnerRef[] = [];
    for (const item of immediate) {
      gone.push(...(await reattachOneRecoveredRunner(item, localLeadDeferredMode)));
    }
    for (const runner of gone) {
      await runners.close(runner, "The saved runner is gone.");
    }
  }

  async function handlePlanBlockedRecovery(
    facts: LeanGitHubFacts,
    wait: { kind: "unverified" } | { kind: "advanced"; attemptId: string },
  ): Promise<void> {
    if (wait.kind === "unverified") {
      if (!adapter.machineLease && !options.hostDispatch) await deferOpenLeadRunners();
      privatePlanRecoveryWait =
        "Factory cannot verify the original claim branch. Go and publication require a private Builder plan.";
      return;
    }
    if (!adapter.machineLease && !options.hostDispatch) {
      await deferOpenLeadRunners();
      privatePlanRecoveryWait = hasSavedBuilderPlan(await ledger())
        ? "Factory refused paused Builder recovery because the claim branch head changed."
        : "Factory refused paused Builder recovery because the claim branch advanced without a recorded private plan.";
      await reportOwner("paused-builder-continuity", privatePlanRecoveryWait);
      return;
    }
    const entry = facts.issues.find((item) => item.number === issue);
    privatePlanRecoveryWait = await reattachPlanBlockedRunners(
      runners,
      await liveRunners(),
      async () => {
        if (!entry?.trust.trusted || entry.labels.includes("factory:blocked")) return false;
        if (!(await verifyLease(facts)) || !(await holds("intake"))) return false;
        await maintainLease(facts);
        const claim = await planningClaim();
        return claim?.attemptId === wait.attemptId && (await holds("intake"));
      },
    ).catch((error: unknown) => {
      options.runner.logger.warn({ error, issue }, "Factory could not confirm runner recovery");
      return "Factory could not confirm the original lease for runner recovery. Go and publication remain blocked.";
    });
  }

  async function processActiveRunners(facts: LeanGitHubFacts): Promise<void> {
    await tryReattachDeferredLeads(facts);
    for (const runner of await liveRunners()) {
      if (deferredLeadReattach.has(runner.agentId)) continue;
      await processRunner(runner);
    }
  }

  async function canReclaimDeferredLeads(facts: LeanGitHubFacts): Promise<boolean> {
    if (adapter.machineLease || options.hostDispatch) return true;
    const data = await ledger();
    const pending = openLocalRunners(data).filter(
      (entry) => entry.role === "lead" && deferredLeadReattach.has(entry.agentId),
    );
    if (!pending.length) {
      deferredLeadReattach.clear();
      return true;
    }
    for (const runner of pending) {
      const check = await verifyPausedLeadContinuity(runner, data, facts, {
        requireActiveLease: false,
      });
      if (!check.ok) {
        await reportOwner("paused-builder-continuity", check.reason);
        return false;
      }
    }
    return true;
  }

  async function reattachOneDeferredLead(
    runner: RunnerRecord,
    data: RuntimeLedger,
    facts: LeanGitHubFacts,
  ): Promise<"continue" | "stop"> {
    const check = await verifyPausedLeadContinuity(runner, data, facts);
    if (!check.ok) {
      await reportOwner("paused-builder-continuity", check.reason);
      return "continue";
    }
    let attached: Awaited<ReturnType<typeof runners.reattach>>;
    try {
      attached = await reattachVerifiedRunner(runner, check.identity);
    } catch (error) {
      if (error instanceof IssueAuthorityError) return "stop";
      if (error instanceof BuilderContinuityError) {
        await reportOwner("paused-builder-continuity", error.message);
        return "continue";
      }
      throw error;
    }
    if (attached.attached.some((entry) => entry.agentId === runner.agentId)) {
      deferredLeadReattach.delete(runner.agentId);
      const agent = options.runner.agentManager.getAgent(runner.agentId);
      if (agent) statuses.set(runner.agentId, runnerStatusFromAgent(agent));
      return "continue";
    }
    await reportOwner(
      "paused-builder-continuity",
      "Factory refused paused Builder recovery because the original Builder session or worktree could not be verified.",
    );
    return "continue";
  }

  async function tryReattachDeferredLeads(facts: LeanGitHubFacts): Promise<void> {
    if (!deferredLeadReattach.size || adapter.machineLease || options.hostDispatch) return;
    const data = await ledger();
    const open = openLocalRunners(data);
    const openIds = new Set(open.map((entry) => entry.agentId));
    for (const id of deferredLeadReattach) {
      if (!openIds.has(id)) deferredLeadReattach.delete(id);
    }
    const pending = open.filter(
      (entry) => entry.role === "lead" && deferredLeadReattach.has(entry.agentId),
    );
    if (!pending.length || !(await verifyLease(facts))) return;
    for (const runner of pending) {
      if ((await reattachOneDeferredLead(runner, data, facts)) === "stop") return;
    }
  }

  async function recover(): Promise<void> {
    if (!(await active())) return;
    await syncProjectWaits(state, projectId, now);
    const { facts, generation } = await observeIssueWaits();
    const merged = await recoverMerged(facts);
    await syncIssueWaits(facts, generation);
    if (!merged) {
      const wait = await privatePlanWait(facts);
      if (wait) {
        await handlePlanBlockedRecovery(facts, wait);
        return;
      }
      await maintainLease(facts);
    }
    if (!(await active())) return;
    if (merged && (options.hostDispatch || options.machineClaims) && !(await primaryAuthority())) {
      if ((await ledger()).runtimeMerges?.[issue]?.settled) await finishRunners();
      return;
    }
    // The local adapter reattaches only the issue's daemon-created sessions.
    await reattachRecoveredRunners(facts, merged);
    wake();
  }

  async function reconcile(): Promise<void> {
    if (!(await active())) return;
    await syncProjectWaits(state, projectId, now);
    const { facts, generation } = await observeIssueWaits();
    await syncIssueWaits(facts, generation);
    if (await recoverMerged(facts)) {
      if ((await live()) && (await ledger()).runtimeMerges?.[issue]?.settled) await finishRunners();
      await syncIssueWaits(facts, generation);
      return;
    }
    await maintainLease(facts);
    if (activeIssueHold(await ledger(), issue, now())) {
      await operations.reconcile();
      return;
    }
    if (await privatePlanWait(facts)) return;
    privatePlanRecoveryWait = null;
    await reconcileSecondaryBatches();
    await processActiveRunners(facts);
    if ((await primaryAuthority()) && !(await pendingOwnerDecision())) {
      await routePrivatePeerProposal();
      const checked = await withReviewChecks(facts);
      await advanceRecipeHost(checked);
      await advanceSecurity(checked);
      if (await mergeRebasedHead(checked)) return;
    }
    await deliverDirectReviewPlan(facts);
    await reconciler.reconcile();
    if (options.observeShadow && (await options.executionMode()) === "review-rehearsal") {
      await options.observeShadow(
        "review-rehearsal",
        rehearsalDecisions(issue, facts, await ledger()),
      );
    }
    if ((await live()) && (await ledger()).runtimeMerges?.[issue]?.settled) {
      await finishRunners();
      return;
    }
    await syncProjectWaits(state, projectId, now);
    if (await primaryAuthority()) await operations.reconcile();
  }

  async function reconcileSecondaryBatches(): Promise<void> {
    if (batches && !(await primaryAuthority())) await batches.reconcileSecondary(issue);
  }

  function issueWaitLine(
    data: RuntimeLedger,
    stage: IssueStage | undefined,
    entry: AdmissionFacts | undefined,
  ) {
    const hold = activeIssueHold(data, issue, now());
    let stageName = stage?.kind ?? "queued";
    let waitingOn =
      data.builderPublicationWaits?.[issue]?.reason ??
      privatePlanRecoveryWait ??
      issueWaitReason(stage, entry, data.runtimeClaims?.[issue]?.status);
    const deadlines = Object.entries(data.deadlines)
      .filter(([id, wait]) => id.startsWith(waitPrefix(issue)) && wait.firedAt === null)
      .map(([, wait]) => wait.deadline)
      .sort();
    let deadline = deadlines[0] ?? null;
    if (hold?.kind === "block") {
      stageName = "blocked";
      waitingOn = hold.reason;
    }
    if (hold?.kind === "defer") {
      stageName = "deferred";
      waitingOn = `Waiting for issue #${hold.behind}.`;
      deadline = hold.until;
    }
    return { stage: stageName, waitingOn, deadline };
  }

  function issueLines(data: RuntimeLedger, facts: LeanGitHubFacts) {
    const stages = deriveStages(facts, data, here);
    const stage = stages.get(issue);
    const entry = facts.issues.find((item) => item.number === issue);
    const merged = data.runtimeMerges?.[issue]?.settled;
    if (!entry && !merged) return [];
    const waitLine = issueWaitLine(data, stage, entry);
    const issueRunners = Object.values(data.runners)
      .filter((runner) => runner.issue === issue && runner.closedAt === null)
      .map(({ agentId, role, serverId }) => ({
        agentId,
        role,
        serverId,
        installation: serverId === null ? here : undefined,
      }));
    return [
      {
        ...waitLine,
        issue,
        title: entry?.title ?? `Issue #${issue}`,
        stage: merged ? "merged" : waitLine.stage,
        installation: data.leases[issue]?.installation ?? null,
        runner: issueRunners[0] ?? null,
        runners: issueRunners,
        pr: stage && "pr" in stage ? stage.pr : null,
        lastActivityAt: data.loopBeat,
      },
    ];
  }

  async function status(): ReturnType<OperationRuntimeInput["status"]> {
    const [data, ctx, facts] = await Promise.all([ledger(), context(), adapter.readFacts([issue])]);
    return {
      projectId,
      mode: "lean",
      installation: here,
      revision: data.revision,
      lanes: lanes.map((lane) => ({
        lane,
        holder: ctx.lanesHeld.has(lane) ? here : null,
        here: ctx.lanesHeld.has(lane),
        error: null,
      })),
      issues: issueLines(data, facts),
      escalations: data.escalations
        .filter((value) => value.answeredAt === null)
        .map(({ id, question, openedAt, blocksIssues }) => ({
          id,
          question,
          openedAt,
          blocksIssues,
        })),
      alerts: [],
    };
  }

  function detach(): void {
    stopped = true;
    deferredLeadReattach.clear();
    pendingLeadRestore.clear();
    unsubscribeStatus();
    publication?.ingress.close();
    runners.dispose();
    listeners.clear();
    shared?.unbind(issue);
  }

  async function pausedBuilder(): Promise<RunnerRef> {
    const data = await ledger();
    const pending = Object.values(data.pendingRunnerLaunches ?? {}).some(
      (launch) => launch.issue === issue && launch.runner.role === "lead",
    );
    if (pending) {
      throw new PausedBuilderRefusal(
        "A saved Builder launch must be reconciled before releasing its claim.",
      );
    }
    const candidates = openLocalRunners(data).filter((runner) => runner.role === "lead");
    if (candidates.length !== 1 || candidates[0].installation !== here) {
      throw new PausedBuilderRefusal("The claim has no unique authenticated local Builder.");
    }
    return candidates[0];
  }

  async function pausedWorkspace(runner: RunnerRef, archived = false) {
    const saved = await options.runner.agentStorage.get(runner.agentId);
    const matchesSession =
      saved?.workspaceId &&
      saved.provider === runner.account &&
      Boolean(saved.archivedAt) === archived;
    if (!saved?.workspaceId || !matchesSession) {
      throw new PausedBuilderRefusal(
        "The Builder's recorded workspace or session could not be verified.",
      );
    }
    const workspace = await options.workspace.workspaces.get(saved.workspaceId);
    if (
      !workspace ||
      workspace.projectId !== projectId ||
      workspace.archivedAt !== null ||
      workspace.kind !== "worktree" ||
      !workspace.mainRepoRoot ||
      workspace.worktreeRoot !== workspace.cwd
    ) {
      throw new PausedBuilderRefusal(
        "The Builder no longer has an active worktree in this project.",
      );
    }
    return workspace;
  }

  async function quiescePausedBuilder(runner: RunnerRef): Promise<void> {
    const workspace = await pausedWorkspace(runner);
    const manager = options.runner.agentManager;
    const current = manager.getAgent(runner.agentId);
    if (current?.workspaceId !== workspace.workspaceId || current.provider !== runner.account) {
      throw new PausedBuilderRefusal(
        "The running Builder does not match its authenticated local workspace.",
      );
    }
    options.runner.builderIngress?.revoke(runner.agentId);
    const cancellation = await manager.cancelAgentRun(runner.agentId, { reason: "manual" });
    if (cancellation.status === "refused")
      throw new PausedBuilderRefusal("The authenticated Builder did not stop. Its claim was kept.");
  }

  async function pausedSavedHead(
    runner: RunnerRef,
    generation: string,
    archived?: true,
  ): Promise<string> {
    const workspace = await pausedWorkspace(runner, archived);
    const paths = await verifiedBuilderPool(options.paseoHome, projectId, issue, workspace);
    if (!paths) throw new PausedBuilderRefusal("The Builder's repository identity is unavailable.");
    const head = await inspectPausedWorktree(paths.cwd, paths.repo, branch, repository);
    const remote = await branchHead(branch);
    if (head === remote) return remote;
    const publications = Object.values((await ledger()).builderPublications ?? {});
    const published = publications.some(
      (receipt) =>
        receipt.issue === issue &&
        receipt.builderAgentId === runner.agentId &&
        receipt.workspaceId === workspace.workspaceId &&
        receipt.branch === branch &&
        receipt.previousHead === head &&
        receipt.head === remote &&
        receipt.claimGeneration === generation &&
        receipt.builderProviderType === runner.providerType &&
        typeof receipt.pushedAt === "string" &&
        Number.isFinite(Date.parse(receipt.pushedAt)),
    );
    if (!published)
      throw new PausedBuilderRefusal(
        "The Builder's commit has no matching pushed receipt on the signed claim branch.",
      );
    return remote;
  }

  const lifecycle: LeanProjectRuntime = {
    recover,
    reconcile,
    async inspectDeadlines() {
      if (!(await active())) return;
      await syncProjectWaits(state, projectId, now);
      await operations.tickWatchdog();
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    async stop(reason) {
      if (reason === "pause" && adapter.machineLease) {
        detach();
        const cleanup = options.pausedMachineCleanup;
        const claims = adapter.machineLease;
        if (!cleanup) return;
        await finishPausedMachineBuilder({
          issue,
          here,
          now,
          cleanup,
          readClaim: () => claims.readClaim(issue),
          localBuilder: pausedBuilder,
          quiesce: quiescePausedBuilder,
          savedHead: pausedSavedHead,
          async archive(runner) {
            await options.runner.agentManager.archiveAgent(runner.agentId);
          },
        });
        return;
      }
      if (!(await active())) {
        detach();
        return;
      }
      for (const runner of await liveRunners()) {
        const result = await runners.close(runner, "Factory is pausing this issue.");
        if ("refused" in result) throw new Error(result.refused);
      }
      const security = (await ledger()).runtimeSecurityReviews?.[issue];
      if (security && options.securityReview) await closeSecurity(options.securityReview, security);
      if ((await ledger()).leases[issue] && (await holds("intake"))) {
        await release(reason === "switch" ? "disable" : reason);
      }
      await syncIssueWaits(null);
      detach();
    },
  };
  return {
    ...lifecycle,
    rpc: operations.runtime,
    receivePrivatePlan,
    machineLease: adapter.machineLease,
    runners,
    accounts,
    detach,
    async isTerminal() {
      return issueFinished(await ledger(), issue);
    },
  };
}

export type LeanProjectOptions = Omit<LeanRuntimeOptions, "issue">;

function issueFinished(data: RuntimeLedger, issue: number): boolean {
  return (
    data.runtimeMerges?.[issue]?.settled === true &&
    !Object.values(data.runners).some((runner) => runner.issue === issue && !runner.closedAt)
  );
}

function trackedIssues(data: RuntimeLedger): number[] {
  const tracked = new Set<number>();
  for (const lease of Object.values(data.leases)) if (!lease.released) tracked.add(lease.issue);
  for (const intent of Object.values(data.mergeIntents ?? {})) tracked.add(intent.issue);
  for (const number of Object.keys(data.runtimeClaims ?? {})) tracked.add(Number(number));
  for (const runner of Object.values(data.runners)) {
    if (runner.issue !== null && runner.closedAt === null) tracked.add(runner.issue);
  }
  return [...tracked].filter(
    (number) => Number.isSafeInteger(number) && number > 0 && !issueFinished(data, number),
  );
}

/** Select recovery work before discovering new trusted ready issues. */
export async function discoverLeanIssues(options: LeanProjectOptions, mode?: "dry-run") {
  const data: RuntimeLedger = await options.state.read(options.projectId);
  const tracked = trackedIssues(data);
  const readOnly = createLeanGitHub({
    ...options,
    currentMergeEpoch: () => options.laneEpoch("merge"),
    fenceMerge: (epoch) => options.fenceLane("merge", epoch),
    ...createMergeIntentStore(options.state, options.projectId, (epoch) =>
      options.fenceLane("merge", epoch),
    ),
    async readClaim(number) {
      return data.runtimeClaims?.[number];
    },
    async writeClaim() {
      throw new Error("Factory admission evidence is read-only.");
    },
    async readApproval() {
      return {
        lead: null,
        reviewer: null,
        verdict: null,
        acceptance: null,
        acceptanceSession: null,
      };
    },
    async readGo() {
      return null;
    },
    async readPlan() {
      return null;
    },
    async recordMerge() {
      return { done: false, reason: "Factory admission evidence is read-only." };
    },
    async reportProtectedChange() {
      /* The assigned issue runtime reports protected changes. */
    },
  });
  const facts = await readOnly.readFacts(tracked);
  const ready = facts.issues
    .filter(
      (entry) =>
        entry.trust.trusted &&
        entry.labels.includes("factory:ready") &&
        !entry.labels.includes("factory:blocked"),
    )
    .sort(
      (a, b) =>
        Number(b.priority) - Number(a.priority) ||
        a.createdAt.localeCompare(b.createdAt) ||
        a.number - b.number,
    )
    .map((entry) => entry.number);
  const discovered = [...new Set([...tracked, ...ready])].filter(
    (number) => !issueFinished(data, number),
  );
  if (mode === "dry-run") {
    await options.observeShadow?.(mode, dryRunDiscoveries(facts, discovered, tracked));
  }
  const foreign = new Set(
    facts.leases
      .filter(
        (lease) =>
          lease.installation !== options.here &&
          !lease.released &&
          Date.parse(lease.expiresAt) > +options.now(),
      )
      .map((lease) => lease.issue),
  );
  return {
    discovered,
    queueReady: ready.filter((issue) => !foreign.has(issue) && !issueFinished(data, issue)),
  };
}

type Operations = ReturnType<typeof createOperationRuntime>;
type BuilderClaimObservation = { kind: "owned"; generation: string } | { kind: "lost" };

export interface LeanOperationGroup {
  rpc: Operations["runtime"];
  bind(
    issue: number,
    input: OperationRuntimeInput,
    readClaim?: () => Promise<BuilderClaimObservation | null>,
  ): Operations;
  markRecovered(issue: number): Promise<void>;
  unbind(issue: number): void;
  tickWatchdog(): Promise<void>;
  syncCapacityWaits(ready: readonly number[]): Promise<void>;
  noteIdlePoll(): Promise<void>;
  /** Wait for any already-started background operational reconciliation passes to settle. */
  drain(): Promise<void>;
}

/** One operational sidecar and question registry per project. Its sessions are keyed by issue. */
export function createLeanOperationGroup(
  options: Pick<
    LeanProjectOptions,
    | "projectId"
    | "here"
    | "now"
    | "state"
    | "paseoHome"
    | "executionMode"
    | "operations"
    | "operationActions"
    | "laneEpoch"
    | "fenceLane"
    | "hostDispatch"
    | "machineClaims"
  > & { runner: Pick<LeanProjectOptions["runner"], "logger"> },
): LeanOperationGroup {
  const inputs = new Map<number, OperationRuntimeInput>();
  const claimReaders = new Map<number, () => Promise<BuilderClaimObservation | null>>();
  const recovered = new Set<number>();
  const advancing = new Set<number>();
  const inFlightReconciles = new Set<Promise<void>>();
  const { projectId, here, now } = options;
  const state = executionState(options);
  const active = async () => executing(await options.executionMode());

  function binding(issue: number): OperationRuntimeInput {
    const input = inputs.get(issue);
    if (!input) throw new Error("The Factory issue has no active runtime binding.");
    return input;
  }

  async function runnerPort(runner: RunnerRef): Promise<RunnerPort> {
    const data = await state.read(projectId);
    const record = data.runners[runner.agentId];
    if (!record) throw new Error("The Factory runner has no registered issue.");
    if (record.issue !== null) return binding(record.issue).runners;
    const first = inputs.values().next().value;
    if (!first) throw new Error("There is no active Factory runner binding.");
    return first.runners;
  }

  const runners: RunnerPort = {
    async open(input) {
      if (!(await active())) return { parked: { kind: "capacity" } };
      const owner = input.issue === null ? inputs.values().next().value : inputs.get(input.issue);
      if (!owner) return { parked: { kind: "capacity" } };
      return owner.runners.open(input);
    },
    async prompt(runner, text) {
      if (!(await active())) return "gone";
      return (await runnerPort(runner)).prompt(runner, text);
    },
    async lastReply(runner) {
      return (await runnerPort(runner)).lastReply(runner);
    },
    async lastReplyReceipt(runner) {
      const port = await runnerPort(runner);
      if (port.lastReplyReceipt) return port.lastReplyReceipt(runner);
      const text = await port.lastReply(runner);
      return text ? { text, id: "" } : null;
    },
    async close(runner, reason) {
      if (!(await active())) return { refused: "Factory execution is fenced." };
      return (await runnerPort(runner)).close(runner, reason);
    },
    async reattach(records) {
      const result = { attached: [] as RunnerRef[], gone: [] as RunnerRef[] };
      for (const record of records) {
        const attached = await (await runnerPort(record)).reattach([record]);
        result.attached.push(...attached.attached);
        result.gone.push(...attached.gone);
      }
      return result;
    },
    onStatus(listener) {
      const listeners = [...inputs.values()].map((input) => input.runners.onStatus(listener));
      return () => listeners.forEach((unsubscribe) => unsubscribe());
    },
  };

  async function holdsIntake(): Promise<boolean> {
    if (!(await active())) return false;
    if (options.hostDispatch) return options.hostDispatch.isPrimary();
    if (options.machineClaims) return options.machineClaims.isPrimary();
    const epoch = await options.laneEpoch("intake");
    return epoch !== null && options.fenceLane("intake", epoch);
  }

  const operations = createOperationRuntime({
    ...guardedOperations(options),
    paseoHome: options.paseoHome,
    projectId,
    installation: here,
    state,
    now,
    runners,
    holdsIntake,
    async shouldJudgePlan(event) {
      return (await inputs.get(event.issue)?.shouldJudgePlan?.(event)) ?? false;
    },
    async candidate(issue) {
      return (await inputs.get(issue)?.candidate(issue)) ?? null;
    },
    async status() {
      const [data, statuses] = await Promise.all([
        state.read(projectId),
        Promise.all([...inputs.values()].map((input) => input.status())),
      ]);
      const laneStatus = await Promise.all(
        lanes.map(async (lane) => {
          const epoch = await options.laneEpoch(lane);
          const held = epoch !== null && (await options.fenceLane(lane, epoch));
          return { lane, holder: held ? here : null, here: held, error: null };
        }),
      );
      return {
        projectId,
        mode: "lean",
        installation: here,
        revision: data.revision,
        lanes: laneStatus,
        issues: statuses.flatMap((status) => status.issues),
        escalations: data.escalations
          .filter((item) => item.answeredAt === null)
          .map(({ id, question, openedAt, blocksIssues }) => ({
            id,
            question,
            openedAt,
            blocksIssues,
          })),
        alerts: [...new Set(statuses.flatMap((status) => status.alerts))],
      };
    },
    actions: {
      ...options.operationActions,
      async describeWait(id) {
        const target = describeIssueWait(id);
        if (!target) return options.operationActions.describeWait(id);
        const owner = inputs.get(target.issue);
        if (owner) return owner.actions.describeWait(id);
        const data = await state.read(projectId);
        return data.deadlines[id] ? target : null;
      },
      async retryWait(id, occurrence) {
        if (!(await active())) return;
        const target = describeIssueWait(id);
        if (!target) return options.operationActions.retryWait(id, occurrence);
        await inputs.get(target.issue)?.actions.retryWait(id, occurrence);
      },
      async applyDecision(decision, id, eventIds) {
        if (!(await holdsIntake())) throw new Error("Factory intake is fenced.");
        if ("issue" in decision)
          return binding(decision.issue).actions.applyDecision(decision, id, eventIds);
        throw new ObsoletePlanDecision("This Factory decision has no configured effect.");
      },
      async postSendBack(input) {
        if (!(await holdsIntake())) throw new Error("Factory intake is fenced.");
        return binding(input.issue).actions.postSendBack(input);
      },
      async sendBackToBuilder(input) {
        if (!(await holdsIntake())) throw new Error("Factory intake is fenced.");
        return binding(input.issue).actions.sendBackToBuilder(input);
      },
    },
  });

  async function readAlertOnlyTargets(primary: boolean) {
    const ledger = await state.read(projectId);
    const targets = new Map<
      string,
      { since: string; target: { issue: number; stage: WaitStage } }
    >();
    const claims = new Map<number, Promise<BuilderClaimObservation | null>>();
    const obsolete = new Map<string, string>();
    for (const [id, wait] of Object.entries(ledger.deadlines)) {
      if (wait.firedAt !== null || Date.parse(wait.deadline) > +now()) continue;
      if (primary) {
        const target = describeIssueWait(id);
        if (!target || !isCapacityWait(id) || recovered.has(target.issue)) continue;
        targets.set(id, { since: wait.since, target });
      } else {
        const claimant = describeClaimantWait(id);
        if (!claimant) continue;
        const readClaim = claimReaders.get(claimant.issue);
        if (!readClaim) continue;
        let observation = claims.get(claimant.issue);
        if (!observation) {
          observation = Promise.resolve()
            .then(readClaim)
            .catch(() => null);
          claims.set(claimant.issue, observation);
        }
        const verified = await observation;
        if (verified?.kind === "owned" && verified.generation === claimant.generation) {
          const { issue, stage } = claimant;
          targets.set(id, { since: wait.since, target: { issue, stage } });
        } else if (verified !== null) {
          // Verified loss or replacement invalidates this wait without fresh issue facts.
          obsolete.set(id, wait.since);
        }
      }
    }
    return { targets, obsolete };
  }

  async function tickWatchdog() {
    if (!(await active())) return;
    const primary = await holdsIntake();
    const { targets, obsolete } = await readAlertOnlyTargets(primary);
    if (!(await active()) || primary !== (await holdsIntake())) return;
    if (obsolete.size) {
      await state.mutate(projectId, (ledger) => {
        for (const [id, since] of obsolete) {
          if (ledger.deadlines[id]?.since === since) delete ledger.deadlines[id];
        }
      });
    }
    if (targets.size) {
      await operations.tickWatchdog({
        alertOnly: true,
        include: ({ key: id, since }) => targets.get(id)?.since === since,
        describe: ({ key: id }) => {
          const target = targets.get(id)?.target;
          if (!target || (primary && recovered.has(target.issue))) return null;
          return target;
        },
      });
    }
    if (!primary || !(await holdsIntake())) return;
    // A timer tick cannot stand in for the first reconciliation heartbeat.
    await syncProjectWaits(state, projectId, now, { recordLoop: false });
    await operations.tickWatchdog({
      checkLoop: true,
      include: ({ key: id }) => !isCapacityWait(id) && !describeClaimantWait(id),
    });
  }

  return {
    rpc: operations.runtime,
    async tickWatchdog() {
      const results = await Promise.allSettled([
        tickWatchdog(),
        operations.recoverPrivateFollowUps(),
      ]);
      const errors = results.flatMap((result) =>
        result.status === "rejected" ? [result.reason] : [],
      );
      if (errors.length)
        throw new AggregateError(errors, "Factory periodic operations need a retry.");
    },
    async syncCapacityWaits(ready) {
      if (!(await holdsIntake())) return;
      const desired = new Set(ready.filter((issue) => !recovered.has(issue)).map(capacityWaitKey));
      const ledger = await state.read(projectId);
      const existing = Object.keys(ledger.deadlines).filter(isCapacityWait);
      if (existing.length === desired.size && existing.every((id) => desired.has(id))) return;
      if (!(await holdsIntake())) return;
      await state.mutate(projectId, (data) => {
        for (const id of existing) if (!desired.has(id)) delete data.deadlines[id];
        const start = now();
        for (const issue of ready) {
          if (recovered.has(issue)) continue;
          const id = capacityWaitKey(issue);
          data.deadlines[id] ??= {
            since: start.toISOString(),
            deadline: new Date(+start + watchdogMinutes.queued * minute).toISOString(),
            firedAt: null,
            breaches: 0,
          };
        }
      });
    },
    async noteIdlePoll() {
      if (inputs.size || !(await active())) return;
      await state.mutate(projectId, (data) => {
        data.loopBeat = now().toISOString();
      });
      await syncProjectWaits(state, projectId, now);
    },
    bind(issue, input, readClaim) {
      if (inputs.has(issue)) throw new Error("The Factory issue already has a runtime binding.");
      inputs.set(issue, input);
      if (readClaim) claimReaders.set(issue, readClaim);
      return {
        ...operations,
        async reconcile() {
          if (advancing.has(issue)) return;
          advancing.add(issue);
          const run = operations
            .reconcile()
            .catch((error: unknown) => {
              options.runner.logger.warn(
                { err: error instanceof Error ? error.name : typeof error },
                "Factory operational reconciliation failed",
              );
            })
            .finally(() => {
              advancing.delete(issue);
              inFlightReconciles.delete(run);
            });
          inFlightReconciles.add(run);
        },
      };
    },
    async markRecovered(issue) {
      if (!inputs.has(issue)) return;
      recovered.add(issue);
      const id = capacityWaitKey(issue);
      if (!(await holdsIntake()) || !(await state.read(projectId)).deadlines[id]) return;
      if (!(await holdsIntake())) return;
      await state.mutate(projectId, (data) => {
        if (recovered.has(issue)) delete data.deadlines[id];
      });
    },
    unbind(issue) {
      inputs.delete(issue);
      recovered.delete(issue);
      claimReaders.delete(issue);
    },
    async drain() {
      while (inFlightReconciles.size > 0) {
        await Promise.allSettled(inFlightReconciles);
      }
    },
  };
}
