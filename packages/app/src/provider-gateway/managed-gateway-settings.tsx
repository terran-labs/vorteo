import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { Text, View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import type { InstallationEnvironment } from "@getpaseo/protocol/execution-installation";
import type { InstallationSettingsUpdate } from "@getpaseo/protocol/installation-settings";
import { SettingsCard, SettingsRow } from "@/components/settings";
import { SettingsSectionHeaderActions } from "@/screens/settings/section-header-host";
import { settingsStyles } from "@/styles/settings";
import { Button } from "@/components/ui/button";
import { useFetchQuery } from "@/data/query";
import { requestProviderSecrets } from "@/execution-installation/provider-secrets";
import { readExecutionInstallation } from "@/execution-installation/policy";
import { useOwnerAccess } from "@/execution-installation/owner-access";
import type { GatewayAwareInstallationSettings } from "@/execution-installation/settings";
import { useProvidersSnapshot } from "@/hooks/use-providers-snapshot";
import { useHostFeature } from "@/runtime/host-features";
import { useHostRuntimeIsConnected } from "@/runtime/host-runtime";
import { confirmDialog } from "@/utils/confirm-dialog";
import { AddGatewaySheet } from "./add-gateway-sheet";
import type { GatewayAccount, GatewayFormSnapshot } from "./gateway-form";
import {
  createManagedGatewayAdapter,
  gatewayAccount,
  gatewaySectionActions,
} from "./managed-gateway-adapter";
import {
  createGatewayOwnerTransport,
  gatewayReadback,
  isManagedGatewayDefinition,
  type GatewayEnvironmentRuntime,
} from "./owner-gateway-transport";
import { pollingInterval } from "@/runtime/polling";

interface ManagedGatewaySettingsProps {
  snapshot: GatewayAwareInstallationSettings;
  environments: readonly InstallationEnvironment[];
  save(update: InstallationSettingsUpdate): Promise<GatewayAwareInstallationSettings>;
}

function useGatewayRuntime(
  environment: InstallationEnvironment | undefined,
  ownerUnlocked: boolean,
) {
  const id = environment?.serverId ?? "";
  const creation = useHostFeature(id, "gatewayAccountCreation");
  const installationAccounts = useHostFeature(id, "installationGatewayAccounts");
  const test = useHostFeature(id, "gatewayTest");
  const connected = useHostRuntimeIsConnected(id);
  const delivery = useHostFeature(id, "gatewayKeyDelivery");
  const supported = creation && installationAccounts && delivery;
  const kind: GatewayEnvironmentRuntime["kind"] = "host";
  const { entries } = useProvidersSnapshot(id || null, {
    enabled: ownerUnlocked && supported && connected,
  });
  return useMemo(
    () => (id ? { serverId: id, kind, supported, connected, test, entries } : null),
    [id, kind, supported, connected, test, entries],
  );
}

export function ManagedGatewaySettings({
  snapshot,
  environments,
  save,
}: ManagedGatewaySettingsProps) {
  const ownerUnlocked = useOwnerAccess().status === "unlocked";
  const host = useGatewayRuntime(
    environments.find((item) => item.kind === "host"),
    ownerUnlocked,
  );
  const [form, setForm] = useState<GatewayFormSnapshot | null>(null);
  const runtimes = useMemo(() => (host ? [host] : []), [host]);
  const coordinatorSupported = snapshot.gatewayAccountsSupported === true;
  const paused = snapshot.gatewayDefinitionsPaused === true;
  const hostSupported = host?.connected === true && host.supported && host.test;
  const queryClient = useQueryClient();
  const installationId = readExecutionInstallation()?.installationId;
  const queryKey = useMemo(
    () => ["installation-provider-secrets", installationId, "gateway"],
    [installationId],
  );
  const delivery = useFetchQuery({
    queryKey,
    queryFn: () => requestProviderSecrets("read", { kind: "gateway" }),
    enabled: ownerUnlocked && coordinatorSupported && hostSupported,
    refetchInterval: pollingInterval({ activeMs: 5000, idleMs: 60_000 }),
    retry: false,
    dataShape: "value",
    staleTimeMs: 5000,
  });
  const refreshSecrets = useCallback(() => {
    void queryClient.invalidateQueries({ queryKey });
  }, [queryClient, queryKey]);
  const scope = useMemo(
    () => ({
      support: { ownerUnlocked, coordinatorSupported, hostSupported },
      runtimes,
      save,
      refreshSecrets,
    }),
    [ownerUnlocked, coordinatorSupported, hostSupported, runtimes, save, refreshSecrets],
  );
  const current = useRef(scope);
  useEffect(() => {
    current.current = scope;
  }, [scope]);
  const [adapter] = useState(() =>
    createManagedGatewayAdapter(
      () => current.current.support,
      createGatewayOwnerTransport({
        runtimes: () => current.current.runtimes,
        save: (update) => current.current.save(update),
        readSecretStatus: async (definitionId) => {
          const { definitions } = await requestProviderSecrets("read", {
            kind: "gateway",
            definitionId,
          });
          return definitions.find((entry) => entry.definitionId === definitionId);
        },
        refreshSecretStatus: () => current.current.refreshSecrets(),
      }),
    ),
  );
  const accounts = useMemo(
    () =>
      (snapshot.settings?.providerDefinitions ?? [])
        .filter(isManagedGatewayDefinition)
        .filter((definition) => !definition.removed)
        .map((definition) =>
          gatewayAccount(
            gatewayReadback(
              snapshot,
              definition,
              runtimes,
              delivery.data?.definitions.find((status) => status.definitionId === definition.id),
            ),
          ),
        ),
    [snapshot, runtimes, delivery.data],
  );
  const add = useCallback(
    () => setForm({ mode: "add", creationId: globalThis.crypto.randomUUID() }),
    [],
  );
  const edit = useCallback((account: GatewayAccount) => setForm({ mode: "update", account }), []);
  const close = useCallback(() => setForm(null), []);
  const [removalProblem, setRemovalProblem] = useState<string | null>(null);
  const remove = useCallback(
    (account: GatewayAccount) => {
      const run = async () => {
        const confirmed = await confirmDialog({
          title: `Remove ${account.name}?`,
          message:
            "Threads can no longer use this gateway. Its key is removed from this Host when Vorteo next reaches it, so if the Host is offline now it loses the key when it reconnects. To use the gateway again, or at a new address, add it again with its key.",
          confirmLabel: "Remove",
          destructive: true,
        });
        if (!confirmed) return;
        setRemovalProblem(null);
        const result = await adapter.remove(account);
        if (result.outcome !== "removed") setRemovalProblem(REMOVAL_PROBLEMS[result.outcome]);
      };
      run().catch(() => setRemovalProblem(REMOVAL_PROBLEMS.unconfirmed));
    },
    [adapter],
  );

  const actions = gatewaySectionActions({
    ownerUnlocked,
    coordinatorSupported,
    hostSupported: hostSupported === true,
    paused,
  });
  let addReason: string | undefined;
  if (paused) addReason = GATEWAYS_PAUSED_ADD_REASON;
  else if (actions.hostOffline) addReason = HOST_OFFLINE_REASON;
  const addAction = useMemo(
    () => (
      <Button
        variant="outline"
        onPress={add}
        disabled={!actions.canAdd}
        accessibilityHint={addReason}
        testID="add-managed-gateway"
      >
        Add model gateway
      </Button>
    ),
    [add, actions.canAdd, addReason],
  );
  // Saved gateways, the paused notice and Remove need only the coordinator, so they show while
  // the Host is away; adding and updating wait for the Host.
  if (!actions.visible) return null;
  const hasBody = paused || actions.hostOffline || accounts.length > 0 || removalProblem !== null;
  return (
    <View style={hasBody ? styles.body : undefined} testID="managed-gateways">
      {/* The button joins Add provider on the page's title row; the list needs no heading. */}
      <SettingsSectionHeaderActions inlineStyle={styles.compactActions}>
        {addAction}
      </SettingsSectionHeaderActions>
      {removalProblem ? <Text style={settingsStyles.rowError}>{removalProblem}</Text> : null}
      {paused ? (
        // Always shown in full, at every width: the disabled button has no hover-only reason.
        <SettingsCard testID="managed-gateways-paused">
          <SettingsRow label="Your saved model gateways are paused" hint={GATEWAYS_PAUSED_HINT} />
        </SettingsCard>
      ) : null}
      {actions.hostOffline && !paused ? (
        <SettingsCard testID="managed-gateways-host-offline">
          <SettingsRow label="The Host is not connected" hint={HOST_OFFLINE_REASON} />
        </SettingsCard>
      ) : null}
      {accounts.length ? (
        <SettingsCard>
          {accounts.map((account) => (
            <ManagedGatewayRow
              key={account.definitionId}
              account={account}
              onEdit={actions.canUpdate ? edit : undefined}
              onRemove={remove}
            />
          ))}
        </SettingsCard>
      ) : null}
      {form ? (
        <AddGatewaySheet
          snapshot={form}
          ports={adapter.ports}
          selectableModels={false}
          visible
          onClose={close}
        />
      ) : null}
    </View>
  );
}

const REMOVAL_PROBLEMS = {
  conflict: "Settings changed while you were looking. Check the gateway and remove it again.",
  owner_required: "Unlock Installation controls in General settings to remove a gateway.",
  update_required: "Update Vorteo's coordinator to remove a gateway here.",
  unconfirmed:
    "Vorteo could not confirm the removal. Reload Settings to check before trying again.",
} as const;

const HOST_OFFLINE_REASON =
  "Saved gateways can still be removed; adding or updating one waits until the Host is connected, because Vorteo tests the gateway through it.";

const GATEWAYS_PAUSED_ADD_REASON =
  "Adding a gateway is turned off until your saved gateways are back.";

const GATEWAYS_PAUSED_HINT = [
  "Vorteo could not read the file that stores them when it last started, so they are hidden here. Their keys are still in place.",
  GATEWAYS_PAUSED_ADD_REASON,
  "To bring them back: stop Vorteo's coordinator, fix the cause the coordinator log names, rename the moved file the log names (normally gateway-definitions.json.unreadable) back to gateway-definitions.json, then start the coordinator again.",
].join(" ");

function ManagedGatewayRow({
  account,
  onEdit,
  onRemove,
}: {
  account: GatewayAccount;
  /** Absent while the Host is offline: updating tests the gateway through it. */
  onEdit?(account: GatewayAccount): void;
  onRemove(account: GatewayAccount): void;
}) {
  const open = useCallback(() => onEdit?.(account), [account, onEdit]);
  const remove = useCallback(() => onRemove(account), [account, onRemove]);
  const host = account.environments.find((environment) => environment.kind === "host");
  const hint =
    host?.state === "ready"
      ? `Model gateway · ${account.address} · ${host.modelCount} ${host.modelCount === 1 ? "model" : "models"}`
      : `Model gateway · ${account.address}`;
  return (
    <SettingsRow label={account.name} hint={hint}>
      <View style={styles.rowActions}>
        <Button
          variant="outline"
          onPress={open}
          disabled={!onEdit}
          accessibilityLabel={`Update ${account.name}`}
        >
          Update
        </Button>
        <Button variant="outline" onPress={remove} accessibilityLabel={`Remove ${account.name}`}>
          Remove
        </Button>
      </View>
    </SettingsRow>
  );
}

const styles = StyleSheet.create((theme) => ({
  rowActions: {
    flexDirection: "row",
    gap: theme.spacing[2],
  },
  compactActions: {
    flexDirection: "row",
    justifyContent: "flex-end",
    marginBottom: theme.spacing[3],
  },
  body: { gap: theme.spacing[2], marginBottom: theme.spacing[4] },
}));
