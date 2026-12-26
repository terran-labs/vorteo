import type { factoryLeanDecide } from "@getpaseo/server/factory-lean";
import type { PlanClaimIdentity, PlanLedger } from "./private-plan.js";
import type { AdmissionFacts, FactoryEvent } from "./types.js";
import { watchdogMinutes } from "./watchdog.js";

type Decision = ReturnType<typeof factoryLeanDecide.input.parse>["decision"];
export type IssueJudgment = Extract<Decision, { kind: "block" | "defer" | "replan" }>;

export const resumeIssueChoice = "Resume Factory work";

type IssueHold =
  | { kind: "block"; reason: string; escalationId: string }
  | { kind: "defer"; behind: number; dependencyPlan: string; until: string };

type Plan = NonNullable<AdmissionFacts["plan"]>;

export interface IssueJudgmentLedger extends PlanLedger {
  issueHolds?: Record<string, IssueHold>;
  replanRequests?: Record<string, { id: string; attemptId: string; reason: string }>;
  runtimeGo?: Record<string, { plan: Plan; at: string }>;
  runtimePlanApproval?: Record<string, Plan>;
  runtimeBuilderHead?: Record<string, { planId: string; head: string }>;
}

export function isIssueJudgment(decision: Decision): decision is IssueJudgment {
  return decision.kind === "block" || decision.kind === "defer" || decision.kind === "replan";
}

export function matchesIssueJudgment(decision: IssueJudgment, event: FactoryEvent): boolean {
  if (event.kind === "overlap-stuck") {
    return (
      event.issue === decision.issue &&
      (decision.kind !== "defer" || event.with.includes(decision.behind))
    );
  }
  return event.kind === "stall" && event.issue === decision.issue && decision.kind !== "defer";
}

export function activeIssueHold(
  ledger: IssueJudgmentLedger,
  issue: number,
  now: Date,
): IssueHold | null {
  const hold = ledger.issueHolds?.[issue];
  if (!hold) return null;
  if (hold.kind === "block") {
    const answer = ledger.escalations.find(({ id }) => id === hold.escalationId);
    return answer?.answer === resumeIssueChoice ? null : hold;
  }
  const lease = ledger.leases[hold.behind];
  const plan = ledger.runtimeGo?.[hold.behind]?.plan;
  if (
    Date.parse(hold.until) <= +now ||
    !lease ||
    lease.released ||
    Date.parse(lease.expiresAt) <= +now ||
    plan?.revision !== hold.dependencyPlan
  )
    return null;
  return hold;
}

/** Factory leaves an issue alone while a hold on it lasts or a question about it is open. */
export function isOnHold(ledger: IssueJudgmentLedger, issue: number, now: Date): boolean {
  if (activeIssueHold(ledger, issue, now)) return true;
  return ledger.escalations.some(
    (entry) => entry.answeredAt === null && entry.blocksIssues.includes(issue),
  );
}

export function judgmentReceipt(operationId: string): string {
  return `issue-judgment:${operationId}`;
}

export function isIssueBlockQuestion(id: string): boolean {
  return id.startsWith(judgmentReceipt(""));
}

export function recordIssueJudgment(input: {
  ledger: IssueJudgmentLedger;
  operationId: string;
  decision: IssueJudgment;
  now: Date;
  claimAttempt: string | null;
  machineClaim?: PlanClaimIdentity | null;
}): boolean {
  const { ledger, operationId, decision, now } = input;
  const { issue } = decision;
  const receipt = judgmentReceipt(operationId);
  if (Object.hasOwn(ledger.answeredEvents, receipt)) return true;
  if (activeIssueHold(ledger, issue, now)) return false;
  if (decision.kind === "defer") {
    const lease = ledger.leases[decision.behind];
    const revision = ledger.runtimeGo?.[decision.behind]?.plan.revision;
    if (
      decision.behind === issue ||
      !revision ||
      !lease ||
      lease.released ||
      Date.parse(lease.expiresAt) <= +now
    )
      return false;
    (ledger.issueHolds ??= {})[issue] = {
      kind: "defer",
      behind: decision.behind,
      dependencyPlan: revision,
      until: new Date(+now + watchdogMinutes.deferred * 60_000).toISOString(),
    };
  } else if (decision.kind === "block") {
    (ledger.issueHolds ??= {})[issue] = {
      kind: "block",
      reason: decision.reason,
      escalationId: receipt,
    };
    ledger.escalations.push({
      id: receipt,
      kind: "escalation",
      question: `Should Factory resume work on issue #${issue}?`,
      why: `${decision.reason}\n\nLeave this question open to keep the issue blocked.`,
      options: [resumeIssueChoice],
      recommended: resumeIssueChoice,
      blocksIssues: [issue],
      eventIds: [],
      openedAt: now.toISOString(),
      answeredAt: null,
      answer: null,
    });
  } else if (!recordReplacementPlan(input)) return false;
  ledger.answeredEvents[receipt] = now.toISOString();
  return true;
}

function recordReplacementPlan(input: Parameters<typeof recordIssueJudgment>[0]): boolean {
  const { ledger, operationId, claimAttempt, machineClaim, decision } = input;
  if (decision.kind !== "replan") return false;
  const { issue, reason } = decision;
  const claim = ledger.runtimeClaims?.[issue];
  let attempt = machineClaim?.attemptId ?? null;
  if (machineClaim === undefined && claim?.status === "held") attempt = claim.attemptId;
  if (attempt === null || attempt !== claimAttempt || ledger.runtimeGo?.[issue]) return false;
  if (ledger.privatePlans) delete ledger.privatePlans[issue];
  if (ledger.runtimePlanApproval) delete ledger.runtimePlanApproval[issue];
  if (ledger.runtimeBuilderHead) delete ledger.runtimeBuilderHead[issue];
  (ledger.replanRequests ??= {})[issue] = { id: operationId, attemptId: attempt, reason };
  return true;
}
