import { useOwnerAccess } from "./owner-access";
import { useCallback, useEffect } from "react";
import { useQueryClient, type Query, type QueryClient } from "@tanstack/react-query";
import {
  InstallationSettingsSnapshotSchema,
  type InstallationSettingsSnapshot,
  type InstallationSettingsUpdate,
} from "@getpaseo/protocol/installation-settings";
import { useFetchQuery } from "@/data/query";
import { pollingInterval } from "@/runtime/polling";
import { readExecutionInstallation } from "./policy";
import { OwnerAccessExpired } from "./client";
import { PrimaryConnectionUnavailableError } from "./primary-connection-error";
import {
  GATEWAY_SETTINGS_READER_HEADERS,
  gatewayDefinitionsPaused,
  supportsManagedGatewaySettings,
} from "@/provider-gateway/managed-gateway-adapter";

type InstallationSettingsListener = (snapshot: InstallationSettingsSnapshot) => void;
const installationSettingsListeners = new Set<InstallationSettingsListener>();

function publishInstallationSettingsSnapshot(snapshot: InstallationSettingsSnapshot): void {
  for (const listener of installationSettingsListeners) {
    listener(snapshot);
  }
}

/** Merge a newer shared settings snapshot into React Query without regressing to an older revision. */
export function syncInstallationSettingsCache(
  queryClient: Pick<QueryClient, "setQueryData">,
  installationId: string | undefined,
  snapshot: InstallationSettingsSnapshot,
): void {
  if (!installationId) return;
  queryClient.setQueryData<InstallationSettingsSnapshot>(
    ["installation-settings", installationId],
    (previous) => (previous && previous.revision > snapshot.revision ? previous : snapshot),
  );
}

/** Another owner saved shared settings first. Read them again before retrying. */
export class InstallationSettingsConflictError extends Error {
  constructor() {
    super("Shared settings changed. Reload and review the current values before saving.");
    this.name = "InstallationSettingsConflictError";
  }
}

export type GatewayAwareInstallationSettings = InstallationSettingsSnapshot & {
  gatewayAccountsSupported?: true;
  /** Saved gateways are paused until the coordinator restarts with a readable definitions file. */
  gatewayDefinitionsPaused?: true;
  /** COMPAT(accountOrderFloor): the coordinator stores a floor on a connection's policy. */
  accountOrderFloorSupported?: true;
};

/** Whether this installation stores account order floors, so the control has somewhere to save. */
export function supportsAccountOrderFloor(snapshot: InstallationSettingsSnapshot): boolean {
  return "accountOrderFloorSupported" in snapshot && snapshot.accountOrderFloorSupported === true;
}

export async function requestInstallationSettings(
  update?: InstallationSettingsUpdate,
): Promise<GatewayAwareInstallationSettings> {
  const response = await fetch(`/api/installation/owner/${update ? "settings" : "settings/read"}`, {
    method: update ? "PATCH" : "POST",
    credentials: "same-origin",
    cache: "no-store",
    redirect: "error",
    signal: AbortSignal.timeout(10000),
    headers: {
      "Content-Type": "application/json",
      "X-Vorteo-Provider-Removal": "1",
      "X-Vorteo-Project-Policies": "1",
      "X-Vorteo-Primary-Connection": "1",
      "X-Vorteo-Time-Zone": "1",
      "X-Vorteo-Account-Order-Moves": "1",
      // COMPAT(paidUsage): "When a plan runs out" (Settings › Accounts).
      "X-Vorteo-Paid-Usage": "1",
      "X-Vorteo-Automatic-Primary": "1",
      // COMPAT(accountOrderFloor): a connection's "Move threads on at" floor.
      "X-Vorteo-Account-Order-Floor": "1",
      ...GATEWAY_SETTINGS_READER_HEADERS,
    },
    body: JSON.stringify(update ?? {}),
  }).catch((error: unknown) => {
    if (error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError"))
      throw new Error(
        "Could not confirm the settings operation within 10 seconds. It may have saved. Reload Settings to check before retrying.",
      );
    throw error;
  });
  if (response.status === 401)
    throw new OwnerAccessExpired("Unlock Installation controls in General settings to continue.");
  if (response.status === 409) throw new InstallationSettingsConflictError();
  if (response.status === 400) throw await readRefusal(response);
  if (!response.ok) throw new Error("Unable to access shared installation settings.");
  const parsed = InstallationSettingsSnapshotSchema.parse(await response.json());
  const snapshot = withGatewaySettings(parsed, response.headers);
  if (update) {
    publishInstallationSettingsSnapshot(snapshot);
  }
  return snapshot;
}

/** Marks a snapshot from a coordinator that speaks gateway settings, and whether gateways are paused. */
function withGatewaySettings(
  snapshot: InstallationSettingsSnapshot,
  headers: Headers,
): GatewayAwareInstallationSettings {
  const floors: GatewayAwareInstallationSettings =
    headers.get("X-Vorteo-Account-Order-Floor") === "1"
      ? { ...snapshot, accountOrderFloorSupported: true }
      : snapshot;
  if (!supportsManagedGatewaySettings(headers)) return floors;
  return gatewayDefinitionsPaused(headers)
    ? { ...floors, gatewayAccountsSupported: true, gatewayDefinitionsPaused: true }
    : { ...floors, gatewayAccountsSupported: true };
}

async function readRefusal(response: Response): Promise<Error> {
  const body: unknown = await response.json().catch(() => null);
  const read = (key: string) =>
    typeof body === "object" && body !== null ? Reflect.get(body, key) : null;
  const error = read("error");
  const message = typeof error === "string" ? error : "Shared settings refused this change.";
  if (read("reason") === "primary-connection-unavailable")
    return new PrimaryConnectionUnavailableError(message);
  return new Error(message);
}

/** Just past the coordinator's next pass after a save. */
const SKILL_REVIEW_RECHECK_MS = 6_000;

function holdsSkillReview(snapshot: InstallationSettingsSnapshot): boolean {
  return Object.values(snapshot.sources).some(
    (source) => source.error === "skill_removal_review_required",
  );
}

function isInstallationSettingsSyncPending(
  snapshot: InstallationSettingsSnapshot | undefined,
): boolean {
  if (!snapshot) return false;
  if (snapshot.settings === null && !snapshot.conflicts) return true;
  // A change held for the owner's skill review is not syncing: it moves only when they decide,
  // so it must not keep every open app on the fast poll.
  return Object.values(snapshot.sources).some(
    (source) => source.pendingRevision !== null && source.error !== "skill_removal_review_required",
  );
}

export function useInstallationSettings(enabled = true) {
  const owner = useOwnerAccess();
  const installation = readExecutionInstallation();
  const queryClient = useQueryClient();
  const installationId = installation?.installationId;
  const query = useFetchQuery({
    queryKey: ["installation-settings", installationId],
    queryFn: async () => {
      const snapshot = await requestInstallationSettings();
      if (!installationId) return snapshot;
      const cached = queryClient.getQueryData<InstallationSettingsSnapshot>([
        "installation-settings",
        installationId,
      ]);
      return cached && cached.revision > snapshot.revision ? cached : snapshot;
    },
    enabled: enabled && installation !== null && owner.status === "unlocked",
    refetchInterval: pollingInterval(
      (
        current: Query<
          InstallationSettingsSnapshot,
          Error,
          InstallationSettingsSnapshot,
          readonly unknown[]
        >,
      ) => ({
        activeMs: isInstallationSettingsSyncPending(current.state.data) ? 5_000 : 60_000,
        idleMs: 60_000,
      }),
    ),
    retry: false,
    dataShape: "value",
    staleTimeMs: 5000,
  });
  useEffect(() => {
    if (!installationId || owner.status !== "unlocked") return;
    const listener: InstallationSettingsListener = (snapshot) => {
      syncInstallationSettingsCache(queryClient, installationId, snapshot);
    };
    installationSettingsListeners.add(listener);
    return () => {
      installationSettingsListeners.delete(listener);
    };
  }, [installationId, owner.status, queryClient]);
  const save = useCallback(
    async (update: InstallationSettingsUpdate) => {
      try {
        const saved = await requestInstallationSettings(update);
        syncInstallationSettingsCache(queryClient, installationId, saved);
        // Confirming a review without changing the selection comes back still held; the
        // coordinator clears it on its next pass, which the slow poll would miss for a minute.
        if (holdsSkillReview(saved)) {
          setTimeout(() => {
            void queryClient.invalidateQueries({
              queryKey: ["installation-settings", installationId],
            });
          }, SKILL_REVIEW_RECHECK_MS);
        }
        return saved;
      } catch (error) {
        if (error instanceof InstallationSettingsConflictError) {
          void queryClient.invalidateQueries({
            queryKey: ["installation-settings", installationId],
          });
        }
        throw error;
      }
    },
    [queryClient, installationId],
  );
  return { ...query, installation, save };
}
