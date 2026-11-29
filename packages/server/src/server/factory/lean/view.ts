import {
  FactoryLeanViewSchema,
  type FactoryLeanStatus,
  type FactoryLeanView,
  type FactoryShadowObservation,
} from "@getpaseo/server/factory-lean";
import type { LeanLedger } from "./types.js";
import { productionBetaAt } from "./state.js";

export interface LeanViewReadiness {
  /** Installation ingress can verify owner sessions and this project's intake lane can act. */
  ownerActions: boolean;
  /** The same verified ingress has a live, authorized delivery delegate for this project. */
  deliveryActions: boolean;
  ownerAnswerRevision?: boolean;
  ownerPrivateFollowUps?: true;
  ownerRecipeGrant?: true;
}

export type LeanViewDetails = Partial<Pick<FactoryLeanView, "machines" | "previews" | "recipe">>;

/** Read-only subset of DeliveryExecutor.snapshot(). Private receipts and approval text stay local. */
export interface LeanDeliveryRun {
  id: string;
  kind: string;
  state: string;
  values: { version: string | null };
  notBefore: string | null;
  held?: boolean;
  approvalUrl?: string | null;
  waitingOn: string | null;
  failure: { kind: string; reason: string } | null;
}

export interface LeanDeliverySnapshot {
  pendingBeta: LeanDeliveryRun | null;
  active: LeanDeliveryRun | null;
  needsOwner: LeanDeliveryRun | null;
  queued: readonly LeanDeliveryRun[];
  resolve?: NonNullable<FactoryLeanView["delivery"]>["resolve"];
  runnerRecovery?: { jobId: string; commit: string; stage: "creation" | "first-turn" };
}

function deliveryQueueLine(run: LeanDeliveryRun) {
  return {
    jobId: run.id,
    kind: run.kind === "beta" ? "cut-beta" : run.kind,
    state: run.state,
    version: run.values.version,
    waitingOn: run.waitingOn,
  };
}

function deliveryLine(run: LeanDeliveryRun, snapshot: LeanDeliverySnapshot | null | undefined) {
  const recovery = snapshot?.runnerRecovery;
  return {
    ...deliveryQueueLine(run),
    approvalUrl: run.approvalUrl ?? null,
    failureKind: run.failure?.kind ?? null,
    failureReason: run.failure?.reason ?? null,
    ...(snapshot?.resolve && { resolve: snapshot.resolve }),
    ...(recovery?.jobId === run.id && {
      runnerRecovery: { commit: recovery.commit, stage: recovery.stage },
    }),
  };
}

function describePendingBeta(pending: LeanDeliveryRun | null | undefined) {
  if (!pending?.notBefore) return null;
  return {
    eventId: pending.id,
    version: pending.values.version,
    shipsAt: pending.notBefore,
    held: pending.held ?? false,
  };
}

type ViewLedger = Pick<LeanLedger, "delivery" | "releases">;

export function describeReleaseHistory(ledger: ViewLedger, details?: LeanViewDetails | null) {
  const { releases } = ledger;
  // The executor treats the last appended production event as live, even with equal timestamps.
  const production =
    releases.findLast((event) => event.kind === "promote" || event.kind === "rollback") ?? null;
  const events = releases
    .toReversed()
    .sort((first, second) => Date.parse(second.at) - Date.parse(first.at));
  const recipe = details?.recipe ?? {
    valid: false,
    error: "A release recipe has not been verified on this daemon.",
  };
  return {
    production,
    events,
    recipe,
    productionBetaAt: production ? productionBetaAt(ledger, production) : null,
  };
}

function describeDeliveryLock(lock: ViewLedger["delivery"]["lock"], installation: string) {
  if (!lock) return null;
  const { holder } = lock;
  const holderInfo =
    "kind" in holder
      ? { kind: "executor" as const, installationId: holder.installation }
      : {
          kind: "runner" as const,
          agentId: holder.agentId,
          ...(holder.serverId === null ? { installationId: installation } : {}),
        };
  return {
    holder: holderInfo.kind === "executor" ? holderInfo.installationId : holderInfo.agentId,
    holderInfo,
    batch: lock.job.id,
    expiresAt: lock.expiresAt,
  };
}

export function createLeanView(input: {
  status: FactoryLeanStatus;
  ledger: ViewLedger;
  readiness: LeanViewReadiness;
  details?: LeanViewDetails | null;
  deliverySnapshot?: LeanDeliverySnapshot | null;
  shadow?: readonly FactoryShadowObservation[];
}): FactoryLeanView {
  const { status, ledger, details, readiness, deliverySnapshot, shadow } = input;
  const run =
    deliverySnapshot?.needsOwner ?? deliverySnapshot?.active ?? deliverySnapshot?.queued[0];
  const delivery = run ? deliveryLine(run, deliverySnapshot) : null;
  const { production, events, recipe } = describeReleaseHistory(ledger, details);
  const betas = events.filter((event) => event.channel === "beta" && event.kind === "beta");
  const earlier = events.filter(
    (event) => event !== production && !(event.channel === "beta" && event.kind === "beta"),
  );
  const deliveryLock = describeDeliveryLock(ledger.delivery.lock, status.installation);
  return FactoryLeanViewSchema.parse({
    readiness,
    shadow,
    pendingBeta: describePendingBeta(deliverySnapshot?.pendingBeta),
    delivery,
    deliveryQueue: deliverySnapshot?.queued.map(deliveryQueueLine) ?? [],
    production,
    betas,
    earlier,
    inFlight: status.issues.filter(({ stage }) => stage !== "merged"),
    machines: details?.machines ?? [],
    previews: details?.previews ?? [],
    health: { alerts: status.alerts, deliveryLock },
    recipe,
  });
}
