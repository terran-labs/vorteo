import { useMemo, useSyncExternalStore } from "react";
import type { SystemHealthItem } from "@/screens/settings/system/health-model";
import type { CoordinatorBootstrapRequestView } from "@getpaseo/protocol/coordinator-bootstrap";
import type { BootstrapPanelModel, BootstrapRecoveryRequest } from "./bootstrap-model";
import {
  getBootstrapPanel,
  getClaimedRecoveryPanel,
  getPreclaimRecoveryPanel,
} from "./bootstrap-panel";
import { coordinatorDecisions } from "./coordinator-decisions";
import {
  coordinatorSetupStatus,
  maintenanceUpdates,
  subscribeCoordinatorSetup,
} from "./coordinator-setup-status";

const NO_SUBSCRIPTION = () => () => {};
const NO_STATE = () => null;

function useRequestList<Request extends CoordinatorBootstrapRequestView | BootstrapRecoveryRequest>(
  model: BootstrapPanelModel<Request> | null,
) {
  const getState = model?.getState ?? NO_STATE;
  return useSyncExternalStore(model?.subscribe ?? NO_SUBSCRIPTION, getState, getState);
}

/** Coordinator work waiting for the owner, for every place that lists what needs them. */
export function useCoordinatorDecisions(): SystemHealthItem[] {
  const hostUpdates = useRequestList(getBootstrapPanel());
  const ownUpdates = useRequestList(maintenanceUpdates);
  const preclaim = useRequestList(getPreclaimRecoveryPanel());
  const claimed = useRequestList(getClaimedRecoveryPanel());
  const setup = useSyncExternalStore(
    subscribeCoordinatorSetup,
    coordinatorSetupStatus,
    coordinatorSetupStatus,
  );
  return useMemo(
    () =>
      coordinatorDecisions({
        updates: hostUpdates,
        maintenanceUpdates: ownUpdates,
        recoveries: [claimed, preclaim],
        maintenanceSetup: setup.maintenance,
        repairSetup: setup.repair,
      }),
    [claimed, hostUpdates, ownUpdates, preclaim, setup],
  );
}
