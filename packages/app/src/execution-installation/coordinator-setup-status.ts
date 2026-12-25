import { BootstrapClaimedRepairStatusSchema } from "@getpaseo/protocol/coordinator-bootstrap";
import { isWeb } from "@/constants/platform";
import { isDemoSession } from "@/demo/mode";
import { startPolling } from "@/runtime/polling";
import {
  bootstrapNeedsAttention,
  bootstrapRequiresOwnerAction,
  BootstrapPanelModel,
} from "./bootstrap-model";
import {
  maintenanceSetupWaits,
  type MaintenanceSetupStatus,
  type RepairSetupStatus,
} from "./coordinator-decisions";
import { MaintenanceClient, MaintenanceGoneError } from "./maintenance-client";
import { readExecutionInstallation } from "./policy";

/**
 * Whether the installation's two protected setup steps wait for the owner. Several surfaces list
 * what needs the owner, so they share one reader, which asks only while one of them is mounted.
 */
export interface CoordinatorSetupStatus {
  maintenance: MaintenanceSetupStatus | null;
  repair: RepairSetupStatus | null;
}

const NOTHING: CoordinatorSetupStatus = { maintenance: null, repair: null };
/** Most installations have neither service; one with something to decide is followed closely. */
const QUIET_CADENCE = { activeMs: 60_000, idleMs: 300_000 };
const WAITING_CADENCE = { activeMs: 15_000, idleMs: 60_000 };

let status = NOTHING;
let client: MaintenanceClient | null = null;
let clientInstallationId: string | null = null;
let stop: (() => void) | null = null;
const listeners = new Set<() => void>();

/** One client for each installation, shared by the setup card and this reader. */
export function maintenanceClient(installationId: string): MaintenanceClient {
  if (!client || clientInstallationId !== installationId) {
    clientInstallationId = installationId;
    client = new MaintenanceClient(installationId, {
      fetch: (url, init) => fetch(url, init),
      now: Date.now,
    });
  }
  return client;
}

/**
 * The update the maintenance service holds. The setup card decides through this same model, so a
 * decision made there is known here at once.
 */
export const maintenanceUpdates = new BootstrapPanelModel(() => client);

function eligibleInstallationId(): string | null {
  if (!isWeb || isDemoSession()) return null;
  const installation = readExecutionInstallation();
  return installation?.origin === window.location.origin ? installation.installationId : null;
}

function publish(patch: Partial<CoordinatorSetupStatus>): void {
  const next = { ...status, ...patch };
  if (JSON.stringify(next) === JSON.stringify(status)) return;
  status = next;
  for (const listener of listeners) listener();
}

async function readMaintenance(installationId: string): Promise<void> {
  let maintenance: MaintenanceSetupStatus | null;
  try {
    maintenance = await maintenanceClient(installationId).status();
  } catch (error) {
    // A service that is gone asks for nothing; one that failed to answer keeps its last status.
    if (error instanceof MaintenanceGoneError) publish({ maintenance: null });
    return;
  }
  publish({ maintenance });
  if (maintenance && maintenance.requests > 0) await maintenanceUpdates.refresh(true);
}

async function readRepair(installationId: string): Promise<void> {
  const response = await fetch("/api/installation/claimed-repair/status", {
    credentials: "same-origin",
    cache: "no-store",
    redirect: "error",
  });
  const json = response.headers.get("content-type")?.includes("application/json");
  if (response.status === 404 || (response.ok && !json)) {
    publish({ repair: null });
    return;
  }
  if (!response.ok) return;
  const repair = BootstrapClaimedRepairStatusSchema.parse(await response.json());
  if (repair.installationId === installationId) publish({ repair });
}

/** Reads both again, such as right after the owner enabled one. A failed read keeps the last. */
export async function refreshCoordinatorSetup(): Promise<void> {
  const installationId = eligibleInstallationId();
  if (!installationId) return;
  await Promise.allSettled([readMaintenance(installationId), readRepair(installationId)]);
}

function cadence() {
  const waiting =
    status.repair?.provisioning !== undefined ||
    maintenanceSetupWaits(status.maintenance) ||
    ((status.maintenance?.requests ?? 0) > 0 &&
      maintenanceUpdates
        .getState()
        .requests.some(
          (request) => bootstrapNeedsAttention(request) && bootstrapRequiresOwnerAction(request),
        ));
  return waiting ? WAITING_CADENCE : QUIET_CADENCE;
}

export function subscribeCoordinatorSetup(listener: () => void): () => void {
  listeners.add(listener);
  if (!stop && eligibleInstallationId()) {
    void refreshCoordinatorSetup();
    stop = startPolling(() => void refreshCoordinatorSetup(), cadence);
  }
  return () => {
    listeners.delete(listener);
    if (listeners.size > 0) return;
    stop?.();
    stop = null;
  };
}

export function coordinatorSetupStatus(): CoordinatorSetupStatus {
  return status;
}
