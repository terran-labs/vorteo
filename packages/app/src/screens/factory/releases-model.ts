import {
  factoryLeanDeliveryResolve,
  factoryLeanReleasesList,
  factoryLeanReleasesPromote,
  factoryLeanReleasesRollback,
  factoryLeanDeliveryRecipeApprove,
  factoryLeanDeliveryRecipeInspect,
  factoryLeanView,
  type FactoryReleaseEvent,
} from "../../../../../plugins/factory/shared/lean";
import { z } from "zod";
import { OwnerAccessExpired, type InstallationClientPorts } from "@/execution-installation/client";
import type { OwnerAccess } from "@/execution-installation/owner-access";
import type { FactoryInvoke } from "./queue";

export type ReleaseAction =
  | { kind: "promote"; event: FactoryReleaseEvent; expectedProduction: string | null }
  | { kind: "rollback"; event: FactoryReleaseEvent; expectedProduction: string };

export async function loadLeanReleases(invoke: FactoryInvoke, projectId: string) {
  const input = { projectId };
  const [listReply, viewReply] = await Promise.all([
    invoke(factoryLeanReleasesList.name, input),
    invoke(factoryLeanView.name, input),
  ]);
  const history = factoryLeanReleasesList.output.parse(listReply);
  const view = factoryLeanView.output.parse(viewReply);
  return {
    ...history,
    previews: view.previews,
    deliveryRecovery: view.delivery?.runnerRecovery
      ? { ...view.delivery.runnerRecovery, jobId: view.delivery.jobId, action: view.delivery.kind }
      : null,
    actionsReady: view.readiness?.deliveryActions === true,
    failedDelivery: failedDelivery(view.delivery),
    // COMPAT(factoryLeanRecipeGrant): older Hosts omit owner recipe approval support.
    recipeGrantReady: view.readiness?.ownerRecipeGrant === true,
  };
}

export type DeliveryResolveAction = "rerun" | "verify-only" | "abandon";

type ViewDelivery = NonNullable<ReturnType<typeof factoryLeanView.output.parse>["delivery"]>;

/**
 * The actions the daemon projects for this run (`delivery.resolve`), in display order: Retry,
 * Verify only, Abandon. Absent on an older daemon, which returns undefined; all flags false (as
 * while a timed-out runner's closure is unknown) means no action is eligible now.
 */
function projectedActions(delivery: ViewDelivery): DeliveryResolveAction[] | undefined {
  // COMPAT(factoryLeanDeliveryResolve): older daemons omit the owner resolve projection.
  const flags = delivery.resolve;
  if (!flags) return undefined;
  return [
    ...(flags.rerun ? (["rerun"] as const) : []),
    ...(flags.verifyOnly ? (["verify-only"] as const) : []),
    ...(flags.abandon ? (["abandon"] as const) : []),
  ];
}

/**
 * A stopped delivery the owner may settle, pinned to its run. A daemon that projects
 * `delivery.resolve` decides exactly which actions apply, including after a succeeded deploy and
 * while a runner's closure is uncertain. An older daemon gets a conservative fallback for a failed,
 * uncancelled run: Retry and Abandon, and Verify only when the outcome is unknown; its server still
 * refuses anything ineligible. An active run offers nothing.
 */
export function failedDelivery(
  delivery: ReturnType<typeof factoryLeanView.output.parse>["delivery"],
) {
  if (!delivery || delivery.state !== "failed" || delivery.failureKind === "cancelled") return null;
  const actions = projectedActions(delivery) ?? [
    "rerun",
    ...(delivery.failureKind === "unknown" ? (["verify-only"] as const) : []),
    "abandon",
  ];
  return {
    jobId: delivery.jobId,
    kind: delivery.kind,
    version: delivery.version,
    reason: delivery.failureReason ?? null,
    actions,
  };
}

/** A server refusal of an owner action, already written for the owner. */
export class OwnerActionRefused extends Error {}

/** The server's refusal of a delivery resolve. */
export class DeliveryResolveRefused extends OwnerActionRefused {}

/** Settles the pinned run through the verified installation owner channel. */
export async function resolveLeanDelivery(
  requestOwner: InstallationClientPorts["request"],
  projectId: string,
  jobId: string,
  action: DeliveryResolveAction,
): Promise<void> {
  const input = factoryLeanDeliveryResolve.input.parse({ projectId, jobId, action });
  const reply = await requestOwner("factory/lean", "", {
    method: factoryLeanDeliveryResolve.name,
    input,
  });
  const { output } = z.object({ output: factoryLeanDeliveryResolve.output }).parse(reply);
  if ("refused" in output) throw new DeliveryResolveRefused(output.refused);
}

function expireOwner(owner: Pick<OwnerAccess, "expire" | "lock">): void {
  if (owner.expire) owner.expire();
  else void owner.lock().catch(() => undefined);
}

export type DeliveryResolveFailure =
  | { kind: "refused"; message: string }
  | { kind: "expired" }
  | { kind: "unavailable" };

/**
 * Classifies a failed resolve. An expired owner session also expires the shared session, so
 * Unlock is offered at once; a source without local expiry falls back to lock().
 */
export function afterResolveError(
  error: unknown,
  owner: Pick<OwnerAccess, "expire" | "lock">,
): DeliveryResolveFailure {
  if (error instanceof OwnerActionRefused) return { kind: "refused", message: error.message };
  if (error instanceof OwnerAccessExpired) {
    expireOwner(owner);
    return { kind: "expired" };
  }
  return { kind: "unavailable" };
}

export function releaseAction(
  event: FactoryReleaseEvent,
  production: FactoryReleaseEvent | null,
  productionBetaAt?: string | null,
): ReleaseAction | null {
  const eventTime = Date.parse(event.at);
  const productionTime = production ? Date.parse(production.at) : -Infinity;
  const buildTime = production ? Date.parse(productionBetaAt ?? "") : -Infinity;
  if (event.kind === "beta" && event.artifact !== null && eventTime > buildTime) {
    return { kind: "promote", event, expectedProduction: production?.id ?? null };
  }
  if (!production || event.id === production.id || event.version === production.version) {
    return null;
  }
  const acceptedProduction = event.kind === "promote" || event.kind === "rollback";
  const earlierBeta = event.kind === "beta" && event.artifact !== null && eventTime < buildTime;
  if ((acceptedProduction && eventTime <= productionTime) || earlierBeta) {
    return { kind: "rollback", event, expectedProduction: production.id };
  }
  return null;
}

export async function submitLeanRelease(
  requestOwner: InstallationClientPorts["request"],
  projectId: string,
  action: ReleaseAction,
  words: string,
): Promise<void> {
  const contract =
    action.kind === "promote" ? factoryLeanReleasesPromote : factoryLeanReleasesRollback;
  const target =
    action.kind === "promote" ? { eventId: action.event.id } : { targetEventId: action.event.id };
  const input = {
    ...contract.input.parse({
      projectId,
      expectedProduction: action.expectedProduction,
      ...target,
    }),
    version: action.event.version,
    words,
  };
  const reply = await requestOwner("factory/lean", "", { method: contract.name, input });
  const { output } = z.object({ output: contract.output }).parse(reply);
  if ("refused" in output) throw new Error(output.refused);
}

/*
 * Delivery recipe grant. Before Lean Factory delivers a project for the first time, or after its
 * recipe changes, the owner reviews the exact recipe the Host resolved at one commit and approves
 * that review. Both calls use the verified installation owner cookie route; the recipe never
 * crosses the password WebSocket.
 */
const inspectReply = z.strictObject({ output: factoryLeanDeliveryRecipeInspect.output });
const approveReply = z.strictObject({ output: factoryLeanDeliveryRecipeApprove.output });
export type RecipePreview = Extract<
  z.infer<typeof inspectReply>["output"],
  { preview: unknown }
>["preview"];

/** The owner session route reports recipe grants only to a client that opts in. */
const recipeGrantSession = z.strictObject({
  authenticated: z.boolean(),
  expiresAt: z.string().nullable(),
  factoryLeanRecipeGrant: z.literal(true).optional(),
});

/** The coordinator does not report recipe grant support; it must follow the Host first. */
export class RecipeGrantUnsupported extends Error {}

/**
 * Reads the Host's recipe proposal for the project's bound repository. The coordinator must
 * report support on the owner session first; an older one would refuse the action anyway.
 */
export async function inspectRecipeGrant(
  requestOwner: InstallationClientPorts["request"],
  projectId: string,
): Promise<RecipePreview> {
  const session = recipeGrantSession.parse(
    await requestOwner("session", "", { factoryLeanRecipeGrant: true }),
  );
  if (!session.authenticated) throw new OwnerAccessExpired();
  if (session.factoryLeanRecipeGrant !== true) throw new RecipeGrantUnsupported();
  const input = factoryLeanDeliveryRecipeInspect.input.parse({ projectId });
  const { output } = inspectReply.parse(
    await requestOwner("factory/lean", "", {
      method: factoryLeanDeliveryRecipeInspect.name,
      input,
    }),
  );
  if ("refused" in output) throw new OwnerActionRefused(output.refused);
  return output.preview;
}

/**
 * Approves exactly the proposal the owner viewed: its binding and the grant it replaces. The Host
 * refuses when anything changed since; a grant for any other binding is not accepted here.
 */
export async function approveRecipeGrant(
  requestOwner: InstallationClientPorts["request"],
  projectId: string,
  preview: RecipePreview,
) {
  const input = factoryLeanDeliveryRecipeApprove.input.parse({
    projectId,
    binding: preview.binding,
    expectedGrantId: preview.expectedGrantId,
  });
  const { output } = approveReply.parse(
    await requestOwner("factory/lean", "", {
      method: factoryLeanDeliveryRecipeApprove.name,
      input,
    }),
  );
  if ("refused" in output) throw new OwnerActionRefused(output.refused);
  const { id, approvedAt, ...granted } = output.grant;
  // Both bindings come from the same strict schema, so their keys share one order.
  if (JSON.stringify(granted) !== JSON.stringify(input.binding))
    throw new Error("The Host approved a different recipe.");
  return { id, approvedAt };
}

/** What the owner sees: the canonical raw recipe when the Host provides it, else the decoded one. */
export function recipeText(preview: RecipePreview): string {
  return JSON.stringify(preview.rawRecipe ?? preview.recipe, null, 2);
}

export type RecipeGrantFailure = DeliveryResolveFailure | { kind: "unsupported" };

/** Classifies a failed inspect or approve, expiring the shared session like a resolve does. */
export function afterRecipeGrantError(
  error: unknown,
  owner: Pick<OwnerAccess, "expire" | "lock">,
): RecipeGrantFailure {
  if (error instanceof RecipeGrantUnsupported) return { kind: "unsupported" };
  return afterResolveError(error, owner);
}
