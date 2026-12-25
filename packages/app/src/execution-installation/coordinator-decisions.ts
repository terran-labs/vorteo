import type {
  BootstrapClaimedRepairStatusSchema,
  CoordinatorBootstrapRequestView,
  CoordinatorMaintenanceStatusSchema,
} from "@getpaseo/protocol/coordinator-bootstrap";
import type { z } from "zod";
import type { SystemHealthItem } from "@/screens/settings/system/health-model";
import {
  bootstrapNeedsAttention,
  bootstrapRequiresOwnerAction,
  bootstrapStatus,
  currentBootstrapRequests,
  HOST_UNREACHABLE,
  preclaimRecoveryNeedsAttention,
  preclaimRecoveryStatus,
  REFRESH_FAILED,
  type BootstrapRecoveryRequest,
} from "./bootstrap-model";

export type MaintenanceSetupStatus = z.infer<typeof CoordinatorMaintenanceStatusSchema>;
export type RepairSetupStatus = z.infer<typeof BootstrapClaimedRepairStatusSchema>;

/** The part of a request list's state that says whether something in it waits for the owner. */
interface RequestList<Request> {
  requests: readonly Request[];
  busy: boolean;
  error: string | null;
}

export interface CoordinatorDecisionInput {
  /** Coordinator updates as the Host lists them. */
  updates: RequestList<CoordinatorBootstrapRequestView> | null;
  /** The same requests as the maintenance service last listed them, which can be older. */
  maintenanceUpdates: RequestList<CoordinatorBootstrapRequestView> | null;
  recoveries: readonly (RequestList<BootstrapRecoveryRequest> | null)[];
  maintenanceSetup: MaintenanceSetupStatus | null;
  repairSetup: RepairSetupStatus | null;
}

/** A status that could not be read passes by itself; any other error is about the owner's request. */
function lastingError(list: RequestList<unknown>): string | null {
  return list.error === REFRESH_FAILED || list.error === HOST_UNREACHABLE ? null : list.error;
}

function coordinatorItem(
  id: string,
  label: string,
  status: string,
  failed: boolean,
): SystemHealthItem {
  return {
    id: `coordinator:${id}`,
    label,
    status,
    failed,
    count: 1,
    pane: "system.overview",
    card: "coordinator",
    cardHost: "host",
  };
}

function updateFault(request: CoordinatorBootstrapRequestView): boolean {
  return (
    request.execution?.stage === "recovery_required" ||
    request.dispatchStatus?.stalled !== undefined ||
    request.automaticStatus?.state === "launch-unconfirmed"
  );
}

/** Items by request, and the updates a recovery or repair setup listed here already asks about. */
interface Collected {
  items: Map<string, SystemHealthItem>;
  covered: Set<string>;
}

function collectRecoveries(list: RequestList<BootstrapRecoveryRequest>, found: Collected): void {
  const error = lastingError(list);
  for (const request of list.requests) {
    if (!preclaimRecoveryNeedsAttention(request)) continue;
    const stopped = request.execution?.stage === "recovery_required";
    const waiting = !request.execution && request.status === "pending";
    // An approved recovery that never started covers nothing, so a stalled update still shows.
    if (request.execution || waiting) found.covered.add(request.plan.original.id);
    if (!stopped && (!waiting || list.busy)) continue;
    const status = error ?? preclaimRecoveryStatus(request);
    const failed = stopped || error !== null;
    found.items.set(
      request.id,
      coordinatorItem(request.id, "Coordinator recovery", status, failed),
    );
  }
}

function collectRepairSetup(setup: RepairSetupStatus | null, found: Collected): void {
  if (!setup?.provisioning) return;
  const { admissionSha256: id, originalId } = setup.provisioning;
  found.covered.add(originalId);
  const status = "Waiting for you to enable them";
  found.items.set(id, coordinatorItem(id, "Coordinator repair controls", status, false));
}

/**
 * The maintenance service's list, held to the one request its status says it has: the list is
 * read separately and can outlive the setup it came from.
 */
function currentMaintenanceUpdates(input: CoordinatorDecisionInput) {
  const setup = input.maintenanceSetup;
  if (!setup || setup.requests === 0 || !input.maintenanceUpdates) return null;
  const { requestId } = setup.provisioning;
  const requests = input.maintenanceUpdates.requests.filter((request) => request.id === requestId);
  return { ...input.maintenanceUpdates, requests };
}

function isStale(list: RequestList<unknown>): boolean {
  return list.error !== null && lastingError(list) === null;
}

/** Requests only move forward, so of two copies the one further along is the newer. */
function isFurther(
  request: CoordinatorBootstrapRequestView,
  than: CoordinatorBootstrapRequestView,
): boolean {
  if (request.execution && than.execution)
    return Date.parse(request.execution.updatedAt) > Date.parse(than.execution.updatedAt);
  if (request.execution || than.execution) return request.execution !== undefined;
  return request.status !== "pending" && than.status === "pending";
}

/**
 * Both services read the same requests, so one copy alone says where a request stands: the one
 * further along. Of two equal copies it is the Host's, which is read more often, unless the
 * Host could not be read and the other service could.
 */
function collectUpdates(input: CoordinatorDecisionInput, found: Collected): void {
  const lists = [input.updates, currentMaintenanceUpdates(input)]
    .filter((list) => list !== null)
    .sort((left, right) => Number(isStale(left)) - Number(isStale(right)));
  const known = new Map<string, CoordinatorBootstrapRequestView>();
  for (const { requests } of lists)
    for (const request of requests) {
      const other = known.get(request.id);
      if (!other || isFurther(request, other)) known.set(request.id, request);
    }

  for (const request of currentBootstrapRequests([...known.values()])) {
    // A canceled request, even one whose start failed, has nothing left to decide.
    if (!bootstrapNeedsAttention(request) || !bootstrapRequiresOwnerAction(request)) continue;
    if (found.covered.has(request.id)) continue;
    // The owner can decide through either service, and the other one does not hear of it yet.
    const holders = lists.filter((list) => list.requests.some(({ id }) => id === request.id));
    const fault = updateFault(request);
    if (!fault && holders.some((list) => list.busy)) continue;
    const error = holders.map(lastingError).find((message) => message !== null) ?? null;
    const status = error ?? bootstrapStatus(request);
    const failed = fault || error !== null;
    found.items.set(request.id, coordinatorItem(request.id, "Coordinator update", status, failed));
  }
}

/** Whether the setup step itself waits: once it holds a request, that request is the decision. */
export function maintenanceSetupWaits(setup: MaintenanceSetupStatus | null): boolean {
  if (!setup || setup.requests > 0) return false;
  // Validating is running and ready is done.
  return setup.phase === "unprovisioned" || setup.phase === "unavailable";
}

function collectMaintenanceSetup(setup: MaintenanceSetupStatus | null, found: Collected): void {
  if (!setup || !maintenanceSetupWaits(setup)) return;
  if (found.items.has(setup.provisioning.requestId)) return;
  const failed = setup.phase === "unavailable";
  const id = setup.provisioning.admissionSha256;
  const status = failed ? "Unavailable; review the setup" : "Waiting for you to enable them";
  found.items.set(id, coordinatorItem(id, "Coordinator maintenance controls", status, failed));
}

/**
 * The coordinator's own work that cannot continue without the owner, as System items. An item
 * exists only while a decision is needed: work that is running, finished or canceled has none,
 * and neither has a request whose decision is being processed. An error alone lists nothing; it
 * makes the decision it belongs to a fault.
 *
 * Each request counts once, although two services can list it and a recovery repeats its update.
 */
export function coordinatorDecisions(input: CoordinatorDecisionInput): SystemHealthItem[] {
  const found: Collected = { items: new Map(), covered: new Set() };
  for (const list of input.recoveries) if (list) collectRecoveries(list, found);
  collectRepairSetup(input.repairSetup, found);
  collectUpdates(input, found);
  collectMaintenanceSetup(input.maintenanceSetup, found);
  return [...found.items.values()];
}
