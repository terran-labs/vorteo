import { DraggableList, type DraggableRenderItemInfo } from "@/components/draggable-list";
import type { DraggableListDragHandleProps } from "@/components/draggable-list.types";
import { useInstallationAccountEmail } from "@/provider-usage/use-provider-login";
import { useRetainedUsage } from "@/components/settings/use-retained-usage";
import { useToast } from "@/contexts/toast-context";
import { SettingsStatusLine } from "@/components/settings/settings-status-line";
/**
 * One provider's details, expanded in place under its row in Accounts &
 * profiles.
 *
 * A connection belongs to the installation, not to an environment: rows show
 * one combined status ("Ready everywhere") and environments only appear when
 * something differs or the owner opens Environment access. A row never opens:
 * its usage shows as small rings and its actions live in its menu. Dragging the
 * rows sets the account order. One line under the connections says how many
 * profiles use the provider. Model upgrades, model defaults and removing the
 * provider open from the provider header's menu. Spacing, not rules, sets the
 * groups apart. The row above keeps the provider's
 * name and its on and off switch.
 */
import { useCallback, useEffect, useMemo, useState, type ComponentProps } from "react";
import { Text, View, type LayoutChangeEvent, type PressableStateCallbackType } from "react-native";
import { CONTROL_HEIGHTS } from "@/components/ui/control-geometry";
import { SettingsExpansionHeader } from "@/components/settings/settings-expansion";
import { SettingsAdvancedGroup } from "@/components/settings/advanced-group";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import { useMutation } from "@tanstack/react-query";
import { MoreHorizontal, Plus } from "lucide-react-native";
import { AGENT_PROVIDER_DEFINITIONS } from "@getpaseo/protocol/provider-manifest";
import type { InstallationProvider } from "@getpaseo/protocol/installation-provider";
import type { ProviderAccountMetadata } from "@getpaseo/protocol/provider-login";
import type { InstallationEnvironment } from "@getpaseo/protocol/execution-installation";
import type {
  InstallationSettings,
  InstallationSettingsSnapshot,
  InstallationSettingsUpdate,
} from "@getpaseo/protocol/installation-settings";
import { SharedProviderSection } from "@/agent-profiles/settings/shared-provider-section";
import { AdaptiveModalSheet } from "@/components/adaptive-modal-sheet";
import { AdaptiveRenameModal } from "@/components/rename-modal";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { StatusBadge } from "@/components/ui/status-badge";
import { Switch } from "@/components/ui/switch";
import { AccountOrderFloorRow } from "./account-order-floor";
import { AutomaticEligibilityRow } from "./automatic-primary";
import {
  canMakePrimary as offersMakePrimary,
  confirmDisablePrimary,
  confirmPrimaryConnection,
  isPrimaryConnection,
  usePrimaryConnection,
} from "@/execution-installation/primary-connection";
import { selectProfileCatalogSources } from "@/execution-installation/profile-catalog";
import {
  requestInstallationSettings,
  useInstallationSettings,
} from "@/execution-installation/settings";
import { useDaemonConfig } from "@/hooks/use-daemon-config";
import { useProvidersSnapshot } from "@/hooks/use-providers-snapshot";
import {
  ProviderReconnectControl,
  type ReconnectTrigger,
} from "@/provider-usage/reconnect-control";
import { ProviderLoginPanel } from "@/provider-usage/login-panel";
import { snapshotAccounts } from "@/provider-usage/existing-connection";
import { useProviderUsage } from "@/provider-usage/use-provider-usage";
import { useHostFeature } from "@/runtime/host-features";
import { useHostRuntimeClient, useHostRuntimeIsConnected } from "@/runtime/host-runtime";
import { useProviderSettingsStore } from "@/stores/provider-settings-store";
import {
  describeSecretDelivery,
  useProviderSecrets,
} from "@/execution-installation/provider-secrets";
import type { ProviderSecretsStatus } from "@getpaseo/protocol/provider-secrets";
import { SettingsInput } from "@/components/settings";
import { settingsStyles } from "@/styles/settings";
import { useAccountOrderReasons } from "./account-order-settings";
import { inSettingsOrder, moveAccount, reorderAccounts } from "./account-order-model";
import { ConnectionQuotaRings } from "./connection-quota-rings";
import type { ProviderUsageWindow } from "@/provider-usage/types";
import { ReorderHandle } from "./reorder-handle";
import { PressHighlight } from "@/components/ui/press-highlight";
import { useSessionStore } from "@/stores/session-store";
import { hoverStyle } from "@/styles/hover";
import { isWeb } from "@/constants/platform";
import type { Theme } from "@/styles/theme";
import { confirmDialog } from "@/utils/confirm-dialog";
import { isConnectionError, toErrorMessage } from "@/utils/error-messages";
import { useReportActionError } from "@/hooks/use-action-error";
import { ProvidersSection } from "./providers-section";
import {
  classifyEnvironment,
  describeConnectionStatus,
  environmentLabel,
  needsAttention,
  type EnvironmentState,
} from "./provider-connection-status";
import {
  groupInstallationProviders,
  type ProviderAccount,
  type ProviderDetectionSource,
  type ProviderFamily,
} from "./shared-providers-model";
import { useProviderDetection } from "./use-provider-detection";

const ThemedMore = withUnistyles(MoreHorizontal);
const ThemedPlus = withUnistyles(Plus);

const mutedColor = (theme: Theme) => ({ color: theme.colors.foregroundMuted });
const foregroundColor = (theme: Theme) => ({ color: theme.colors.foreground });
// On web the icon inherits the menu button's CSS color, so browser-owned :hover brightens it.
const inheritedIconColor = isWeb ? () => ({ color: "currentColor" }) : mutedColor;

/** Lost connections are reported as toasts, so only host rejections stay on the page. */
export function hostRejection(error: Error | null): Error | null {
  if (!error || isConnectionError(error)) return null;
  return error;
}

/** Report mutation failures without inserting feedback into the page. */
export function useConnectionLostReporter() {
  const reportActionError = useReportActionError();
  const toast = useToast();
  return useCallback(
    (failure: Error) => {
      if (isConnectionError(failure)) reportActionError(failure);
      else toast.error(toErrorMessage(failure));
    },
    [reportActionError, toast],
  );
}

export function providerTypeLabel(type: string): string {
  return AGENT_PROVIDER_DEFINITIONS.find((manifest) => manifest.id === type)?.label ?? type;
}

export function providerName(provider: InstallationProvider) {
  return provider.policy.label ?? providerTypeLabel(provider.providerType);
}

/** Removal needs every environment to understand shared removal before it is offered. */
export function useProviderRemovalCapability(environments: InstallationEnvironment[]) {
  const hostId = environments.find((environment) => environment.kind === "host")?.serverId ?? null;
  const devId =
    environments.find((environment) => environment.kind === "container")?.serverId ?? null;
  const hostRemoval = useHostFeature(hostId, "installationProviderRemoval");
  const devRemoval = useHostFeature(devId, "installationProviderRemoval");
  return hostRemoval && (!devId || devRemoval);
}

function isExcluded(settings: InstallationSettings, serverId: string, providerId: string) {
  return settings.resourceExclusions[serverId]?.providerIds?.includes(providerId) ?? false;
}

// ---------------------------------------------------------------------------
// Environment state for one connection
// ---------------------------------------------------------------------------

/**
 * One environment's view of a connection. Called once for Host and once for
 * the Dev container so hook order stays fixed; a missing environment reports
 * `none` and is left out of the combined status.
 */
function useEnvironmentState(
  provider: InstallationProvider,
  environment: InstallationEnvironment | undefined,
  settings: InstallationSettings,
  on: boolean,
): EnvironmentState | null {
  const serverId = environment?.serverId ?? null;
  const localId = serverId ? provider.bindings[serverId] : undefined;
  const connected = useHostRuntimeIsConnected(serverId ?? "");
  const catalog = useProvidersSnapshot(localId ? serverId : null);
  const usageSupported = useHostFeature(serverId, "providerUsageList");
  const { view } = useProviderUsage(serverId, {
    enabled: Boolean(localId && connected),
  });
  if (!environment) return null;
  const usage =
    view.kind === "ready"
      ? view.payload.providers.find((item) => item.providerId === localId)
      : undefined;
  const entry = catalog.entries?.find((item) => item.provider === localId);
  return {
    environment,
    usage,
    usageSupported: Boolean(localId && usageSupported),
    usageFailed: view.kind === "error" || (view.kind === "ready" && Boolean(view.refreshError)),
    ...classifyEnvironment({
      on,
      bound: Boolean(localId),
      excluded: isExcluded(settings, environment.serverId, provider.id),
      connected,
      needsSignIn: Boolean(usage?.authRecovery),
      credentialsMissing: usage?.credentialsMissing,
      entry,
      settled: !catalog.isLoading,
    }),
  };
}

// ---------------------------------------------------------------------------
// Details
// ---------------------------------------------------------------------------

/** Rendered inside the provider list, which already waits for installation settings. */
export function ProviderDetail({
  providerType,
  request = null,
  onRequestHandled,
}: {
  providerType: string;
  /** A dialog the provider's header menu asked for: model upgrades or model defaults. */
  request?: ProviderCardRequest | null;
  onRequestHandled?: () => void;
}) {
  const { data, installation, save } = useInstallationSettings();
  const environments = useMemo(() => installation?.environments ?? [], [installation]);
  const reportConnectionLost = useConnectionLostReporter();
  const change = useMutation({
    mutationFn: save,
    onError: reportConnectionLost,
  });
  const definitions = useMemo(
    () =>
      (change.isPending ? change.variables?.settings.providerDefinitions : undefined) ??
      data?.settings?.providerDefinitions ??
      null,
    [data, change.isPending, change.variables],
  );
  const detection = useProviderDetection(environments);
  const family = useMemo(
    () =>
      groupInstallationProviders(inSettingsOrder(definitions ?? []), "active", detection).find(
        (entry) => entry.id === providerType,
      ),
    [definitions, providerType, detection],
  );
  if (!data?.settings || !definitions)
    return (
      <View style={reservedLayout1}>
        <SettingsStatusLine message="Loading provider settings..." />
      </View>
    );
  if (!family) {
    const removed = groupInstallationProviders(definitions, "removed").some(
      (entry) => entry.id === providerType,
    );
    return (
      <Alert
        description={
          removed
            ? `${providerTypeLabel(
                providerType,
              )} was removed. Restore it from Add provider in Accounts & profiles.`
            : `${providerTypeLabel(
                providerType,
              )} is not in this installation. Add it from Accounts & profiles.`
        }
      />
    );
  }
  const snapshot = data as InstallationSettingsSnapshot & {
    settings: InstallationSettings;
  };
  // Each group below is a run of rows inside the provider's own card: no inner cards or rules.
  return (
    <View>
      <ConnectionsSection
        family={family}
        snapshot={snapshot}
        environments={environments}
        detection={detection}
        busy={change.isPending}
        save={change.mutate}
        saveAsync={change.mutateAsync}
        saving={change.isPending}
      />
      <ProviderProfiles
        providerType={providerType}
        environments={environments}
        request={request}
        onRequestHandled={onRequestHandled}
      />
    </View>
  );
}

// ---------------------------------------------------------------------------
// Connections
// ---------------------------------------------------------------------------

type SettingsSave = ReturnType<typeof useInstallationSettings>["save"];

function ConnectionsSection({
  family,
  snapshot,
  environments,
  detection,
  busy,
  save,
  saveAsync,
  saving,
}: {
  family: ProviderFamily;
  snapshot: InstallationSettingsSnapshot & { settings: InstallationSettings };
  environments: InstallationEnvironment[];
  detection: readonly ProviderDetectionSource[];
  busy: boolean;
  save(update: InstallationSettingsUpdate): void;
  saveAsync: SettingsSave;
  saving: boolean;
}) {
  const [adding, setAdding] = useState(false);
  const [renaming, setRenaming] = useState<ProviderAccount | null>(null);
  const [details, setDetails] = useState<ProviderAccount | null>(null);
  const [keys, setKeys] = useState<ProviderAccount | null>(null);
  const secrets = useProviderSecrets();
  const primary = usePrimaryConnection();
  const toast = useToast();
  const { choose } = primary;
  const makePrimary = useCallback(
    (account: ProviderAccount, name: string) =>
      void confirmPrimaryConnection({
        name,
        providerId: primaryDefinition(account, environments).id,
        confirm: confirmDialog,
        choose,
        toast,
        describeError: toErrorMessage,
      }),
    [choose, environments, toast],
  );
  const closeKeys = useCallback(() => setKeys(null), []);
  const openAdd = useCallback(() => setAdding(true), []);
  const closeAdd = useCallback(() => setAdding(false), []);
  const closeRename = useCallback(() => setRenaming(null), []);
  const closeDetails = useCallback(() => setDetails(null), []);
  const rename = useCallback(
    async (name: string) => {
      if (!renaming) return;
      const ids = new Set(renaming.definitions.map((entry) => entry.id));
      await saveAsync({
        expectedRevision: snapshot.revision,
        settings: {
          providerDefinitions: snapshot.settings.providerDefinitions?.map((provider) =>
            ids.has(provider.id)
              ? {
                  ...provider,
                  policy: { ...provider.policy, label: name.trim() },
                }
              : provider,
          ),
        },
      });
    },
    [renaming, saveAsync, snapshot],
  );
  const [showingAll, setShowingAll] = useState(false);
  // A dialog opened from the full list replaces it, so two sheets never stack (iOS shows only one).
  const renameFromList = useCallback((account: ProviderAccount) => {
    setShowingAll(false);
    setRenaming(account);
  }, []);
  const detailsFromList = useCallback((account: ProviderAccount) => {
    setShowingAll(false);
    setDetails(account);
  }, []);
  const keysFromList = useCallback((account: ProviderAccount) => {
    setShowingAll(false);
    setKeys(account);
  }, []);
  const showAll = useCallback(() => setShowingAll(true), []);
  const closeAll = useCallback(() => setShowingAll(false), []);
  const allHeader = useMemo(() => ({ title: `${family.name} connections` }), [family.name]);
  // Details always reads the latest definitions, not the copy captured when opened.
  const currentDetails = details
    ? family.accounts.find((account) => account.id === details.id)
    : undefined;
  // A handful of connections stay inline. A long list keeps the card short and opens in full.
  const overflow = family.accounts.length > CONNECTION_PREVIEW_LIMIT;
  const inline = useMemo(
    () => (overflow ? family.accounts.slice(0, CONNECTION_PREVIEW_LIMIT - 1) : family.accounts),
    [overflow, family.accounts],
  );
  const hostId = environments.find((environment) => environment.kind === "host")?.serverId ?? null;
  const orderReason = useAccountOrderReasons(family, snapshot, hostId);
  // The rows' order is the one account order: the picker lists accounts in it and rollover
  // moves follow it. A drag saves the list it happened in; the menu moves one place.
  const reorder = useCallback(
    (ordered: ProviderAccount[]) => {
      const providerDefinitions = reorderAccounts(
        snapshot.settings.providerDefinitions ?? [],
        family.id,
        ordered.map((account) => account.id),
        detection,
      );
      if (!providerDefinitions) return undefined;
      // The page's save mutation already reports a failed save.
      return saveAsync({
        expectedRevision: snapshot.revision,
        settings: { providerDefinitions },
      }).catch(() => undefined);
    },
    [detection, family.id, saveAsync, snapshot],
  );
  const move = useCallback(
    (accountId: string, offset: -1 | 1) => {
      const providerDefinitions = moveAccount(
        snapshot.settings.providerDefinitions ?? [],
        family.id,
        accountId,
        offset,
        detection,
      );
      if (providerDefinitions)
        save({ expectedRevision: snapshot.revision, settings: { providerDefinitions } });
    },
    [detection, family.id, save, snapshot],
  );
  const sortable = family.accounts.length > 1;
  const renderRow = useCallback(
    ({ item: account, drag, dragHandleProps }: DraggableRenderItemInfo<ProviderAccount>) => {
      const place = family.accounts.indexOf(account);
      return (
        <ConnectionRow
          account={account}
          snapshot={snapshot}
          environments={environments}
          busy={busy}
          save={save}
          onRename={renameFromList}
          onDetails={detailsFromList}
          onKeys={keysFromList}
          onAdd={openAdd}
          secrets={secrets.byDefinition.get(primaryDefinition(account, environments).id)}
          primary={
            primary.loaded ? isPrimaryConnection(primary.primary, account.definitions) : null
          }
          automaticSupported={primary.automatic.supported}
          onMakePrimary={makePrimary}
          orderReason={orderReason(account)}
          drag={sortable ? drag : undefined}
          dragHandleProps={dragHandleProps}
          onMove={sortable ? move : undefined}
          canMoveUp={place > 0}
          canMoveDown={place >= 0 && place < family.accounts.length - 1}
        />
      );
    },
    [
      family.accounts,
      snapshot,
      environments,
      busy,
      save,
      renameFromList,
      detailsFromList,
      keysFromList,
      openAdd,
      secrets.byDefinition,
      primary.loaded,
      primary.primary,
      primary.automatic.supported,
      makePrimary,
      orderReason,
      sortable,
      move,
    ],
  );
  const orderInfo = sortable
    ? " Drag a connection by its grip, or use Move up and Move down in its menu, to set the account order: the account picker lists accounts in this order, and moves to another account when a plan runs out follow it."
    : "";
  return (
    <View testID="provider-detail-connections">
      <SettingsExpansionHeader
        title="Connections"
        status={saving ? "Saving..." : null}
        info={
          environments.length > 1
            ? `A connection works in every environment. Use Environment access only to keep it out of a specific environment.${orderInfo}`
            : `Connections live on this Host. Use a row's menu to sign in again, manage API keys, rename, or set your primary account.${orderInfo}`
        }
        testID="provider-detail-connections-header"
      />
      {inline.length === 0 ? (
        <View style={settingsStyles.row} testID="provider-detail-no-connections">
          <Text style={settingsStyles.rowHint}>
            {`No connections yet. Add a connection, or sign in to ${family.name} on Host.`}
          </Text>
        </View>
      ) : null}
      {inline.length === 0 ? null : (
        <View style={styles.connections} testID={`settings-account-order-${family.id}`}>
          <DraggableList
            data={inline}
            keyExtractor={accountKey}
            renderItem={renderRow}
            onDragEnd={reorder}
            scrollEnabled={false}
            useDragHandle
            testID="provider-detail-connection-list"
          />
        </View>
      )}
      {overflow ? (
        <View style={settingsStyles.row}>
          <Text style={[settingsStyles.rowHint, styles.overflowHint]}>
            {`${family.accounts.length - inline.length} more`}
          </Text>
          <Button
            {...OPENS_DIALOG}
            variant="outline"
            onPress={showAll}
            accessibilityLabel={`Show all ${family.accounts.length} ${family.name} connections`}
            testID="provider-detail-all-connections"
          >{`Show all ${family.accounts.length}`}</Button>
        </View>
      ) : null}
      <View style={styles.connections}>
        <PressHighlight
          onPress={openAdd}
          accessibilityRole="button"
          style={styles.addConnection}
          testID="provider-detail-add-connection"
        >
          <ThemedPlus size={16} uniProps={inheritedIconColor} />
          <Text style={styles.addConnectionText}>Add connection</Text>
        </PressHighlight>
      </View>
      {showingAll ? (
        <AdaptiveModalSheet
          compactFullScreen
          testID="provider-all-connections-sheet"
          visible
          onClose={closeAll}
          header={allHeader}
        >
          <DraggableList
            data={family.accounts}
            keyExtractor={accountKey}
            renderItem={renderRow}
            onDragEnd={reorder}
            scrollEnabled={false}
            useDragHandle
            testID="provider-all-connection-list"
          />
        </AdaptiveModalSheet>
      ) : null}
      <AddConnectionSheet visible={adding} environments={environments} onClose={closeAdd} />
      {currentDetails ? (
        <EnvironmentAccessSheet
          account={currentDetails}
          snapshot={snapshot}
          environments={environments}
          busy={busy}
          save={save}
          onClose={closeDetails}
        />
      ) : null}
      {keys ? (
        <ApiKeysSheet
          name={keys.name}
          definitionId={primaryDefinition(keys, environments).id}
          status={secrets.byDefinition.get(primaryDefinition(keys, environments).id)}
          environments={environments}
          setSecret={secrets.setSecret}
          clearSecret={secrets.clearSecret}
          onClose={closeKeys}
        />
      ) : null}
      {renaming ? (
        <AdaptiveRenameModal
          key={renaming.id}
          visible
          title="Rename connection"
          initialValue={renaming.name}
          onClose={closeRename}
          onSubmit={rename}
          testID="shared-provider-rename-dialog"
        />
      ) : null}
    </View>
  );
}

/** Tells screen readers on web that the button opens a dialog. */
const OPENS_DIALOG = isWeb ? ({ "aria-haspopup": "dialog" } as object) : {};

function accountKey(account: ProviderAccount) {
  return account.id;
}

/** Up to this many connections show inline; more open the full list in a sheet. */
const CONNECTION_PREVIEW_LIMIT = 5;

function primaryDefinition(account: ProviderAccount, environments: InstallationEnvironment[]) {
  const host = environments.find((environment) => environment.kind === "host");
  return (
    (host && account.definitions.find((entry) => entry.bindings[host.serverId])) ??
    account.definitions[0]!
  );
}

function isUsageValid(state: EnvironmentState | undefined): boolean {
  return Boolean(state && state.kind !== "attention" && !state.usageFailed);
}

/** The usage windows and the plan the account reports, such as "Max"; none while it reports none. */
function usageFacts(
  usage: { windows: ProviderUsageWindow[]; planLabel: string | null } | undefined,
) {
  return { windows: usage?.windows ?? [], plan: usage?.planLabel ?? null };
}

/** Everything one connection row reads about its environments, usage and sign-in. */
function useConnectionState(
  account: ProviderAccount,
  environments: InstallationEnvironment[],
  settings: InstallationSettings,
) {
  const provider = primaryDefinition(account, environments);
  const host = environments.find((environment) => environment.kind === "host");
  const dev = environments.find((environment) => environment.kind === "container");
  const hostState = useEnvironmentState(provider, host, settings, account.enabled);
  const devState = useEnvironmentState(provider, dev, settings, account.enabled);
  const states = [hostState, devState].filter((state): state is EnvironmentState => !!state);
  // An off connection shows no usage, so none is read for its row.
  const usageState = states.find(
    (state) => state.kind !== "none" && state.kind !== "excluded" && state.kind !== "off",
  );
  const usageServerId = usageState?.environment.serverId;
  const { usage } = useRetainedUsage({
    identity: JSON.stringify([
      account.id,
      provider.id,
      usageServerId,
      provider.bindings[usageServerId ?? ""],
    ]),
    supported: Boolean(usageState?.usageSupported),
    valid: isUsageValid(usageState),
    latest: usageState?.usage,
  });
  // Sign-ins run on Host; the Dev container receives access from there.
  const signInEnvironment =
    host && provider.bindings[host.serverId] ? host : states[0]?.environment;
  return {
    states,
    status: describeConnectionStatus(states, account.enabled),
    attention: needsAttention(states),
    error: states.find((state) => state.error)?.error ?? null,
    ...usageFacts(usage),
    name:
      account.name === "Default connection" ? `${providerName(provider)} on Host` : account.name,
    signInEnvironment,
    // Where an enabled connection's sign-in email is read from; an off connection reads none.
    emailServerId: signInEnvironment?.serverId ?? null,
    emailProviderId:
      account.enabled && signInEnvironment
        ? provider.bindings[signInEnvironment.serverId]
        : undefined,
    signInId: signInEnvironment ? provider.bindings[signInEnvironment.serverId] : undefined,
    signInUsage: states.find((state) => state.environment === signInEnvironment)?.usage,
    signInCatchingUp: Boolean(
      states.find((state) => state.environment === signInEnvironment)?.catchingUp,
    ),
  };
}

function resolveInteractiveGenericLogin({
  baseProviderType,
  entries,
  signInEnvironment,
  signInId,
  name,
}: {
  baseProviderType: string;
  entries: ReturnType<typeof useProvidersSnapshot>["entries"];
  signInEnvironment: InstallationEnvironment | undefined;
  signInId: string | undefined;
  name: string;
}): ConnectionLogin | null {
  if (baseProviderType === "claude" || baseProviderType === "codex") return null;
  if (!signInEnvironment || !signInId || signInId === baseProviderType) return null;
  const baseSnapshotEntry =
    entries?.find((entry) => entry.provider === baseProviderType) ??
    entries?.find((entry) => entry.provider === signInId);
  const baseAccounts = snapshotAccounts(baseSnapshotEntry);
  if (!baseAccounts || baseAccounts.loginMode === "none") return null;
  return {
    serverId: signInEnvironment.serverId,
    providerId: signInId,
    name,
    provider: baseProviderType,
    providerLabel: baseSnapshotEntry?.label,
    accounts: baseAccounts,
  };
}

/** The sign-in panel a connection with its own interactive login opens from its menu. */
interface ConnectionLogin {
  serverId: string;
  providerId: string;
  name: string;
  provider: string;
  providerLabel?: string;
  accounts: ProviderAccountMetadata;
}

/**
 * One connection as a fixed row: a grip to drag it, its name, then two lines. The first holds
 * its status and sign-in email with the switch and menu; the second holds its usage rings.
 * Nothing opens under the row. Text wraps instead of cutting off, and on a narrow page the two
 * lines move under the name.
 */
function ConnectionRow({
  account,
  snapshot,
  environments,
  busy,
  save,
  onRename,
  onDetails,
  onKeys,
  onAdd,
  secrets,
  primary,
  automaticSupported,
  onMakePrimary,
  orderReason,
  drag,
  dragHandleProps,
  onMove,
  canMoveUp,
  canMoveDown,
}: {
  account: ProviderAccount;
  snapshot: InstallationSettingsSnapshot & { settings: InstallationSettings };
  environments: InstallationEnvironment[];
  busy: boolean;
  save(update: InstallationSettingsUpdate): void;
  onRename(account: ProviderAccount): void;
  onDetails(account: ProviderAccount): void;
  onKeys(account: ProviderAccount): void;
  /** Opens the provider's Add connection dialog. */
  onAdd(): void;
  secrets: ProviderSecretsStatus | undefined;
  /** Whether this is the primary connection; null where the setting is unavailable. */
  primary: boolean | null;
  /** Clearing the primary connection leaves system threads on Automatic. */
  automaticSupported: boolean;
  onMakePrimary(account: ProviderAccount, name: string): void;
  /** Why rollover moves skip this account, when the owner can change it. */
  orderReason: string | null;
  /** Starts a drag; undefined where there is no other connection to reorder against. */
  drag?: () => void;
  dragHandleProps?: DraggableListDragHandleProps;
  /** Moves the connection one place up (-1) or down (1) in the account order. */
  onMove?(accountId: string, offset: -1 | 1): void;
  canMoveUp: boolean;
  canMoveDown: boolean;
}) {
  const connection = useConnectionState(account, environments, snapshot.settings);
  const { states, name, signInEnvironment, signInId } = connection;
  const baseProviderType = primaryDefinition(account, environments).providerType;
  const signInCatalog = useProvidersSnapshot(signInEnvironment?.serverId ?? null);
  const interactiveGenericLogin = resolveInteractiveGenericLogin({
    baseProviderType,
    entries: signInCatalog.entries,
    signInEnvironment,
    signInId,
    name,
  });
  const openModels = useProviderSettingsStore((state) => state.open);
  const showModels = useCallback(() => {
    if (signInEnvironment && signInId)
      openModels({ serverId: signInEnvironment.serverId, provider: signInId });
  }, [openModels, signInEnvironment, signInId]);
  const rename = useCallback(() => onRename(account), [onRename, account]);
  const details = useCallback(() => onDetails(account), [onDetails, account]);
  const keys = useCallback(() => onKeys(account), [onKeys, account]);
  const canMakePrimary = offersMakePrimary({ primary, enabled: account.enabled, states });
  const makePrimary = useCallback(
    () => onMakePrimary(account, name),
    [onMakePrimary, account, name],
  );
  const moveBy = useCallback(
    (offset: -1 | 1) => onMove?.(account.id, offset),
    [onMove, account.id],
  );
  const moveUp = useCallback(() => moveBy(-1), [moveBy]);
  const moveDown = useCallback(() => moveBy(1), [moveBy]);
  const toggle = useCallback(
    async (enabled: boolean) => {
      if (
        !enabled &&
        primary === true &&
        !(await confirmDisablePrimary(name, confirmDialog, automaticSupported))
      )
        return;
      const ids = new Set(account.definitions.map((entry) => entry.id));
      save({
        expectedRevision: snapshot.revision,
        settings: {
          providerDefinitions: snapshot.settings.providerDefinitions?.map((entry) =>
            ids.has(entry.id) ? { ...entry, policy: { ...entry.policy, enabled } } : entry,
          ),
        },
      });
    },
    [account, snapshot, save, primary, name, automaticSupported],
  );
  // Errors, undelivered keys and pending sign-ins ask something of the owner, so they always show,
  // except on a connection the owner has switched off: it asks for nothing until switched on.
  const notices = account.enabled
    ? {
        error: connection.error,
        delivery: describeSecretDelivery(secrets),
        signIns: pendingSignIns(secrets, states),
      }
    : { error: null, delivery: null, signIns: [] };
  let cliLoginProvider: string | null = null;
  if (account.id === "default/claude") cliLoginProvider = "Claude";
  else if (account.id === "default/antigravity") cliLoginProvider = "Antigravity";
  const cliLogin = account.enabled ? cliLoginProvider : null;
  // A provider with its own interactive login signs in from the menu, in a dialog.
  const login: ConnectionLogin | null = account.enabled ? (interactiveGenericLogin ?? null) : null;
  const [signingIn, setSigningIn] = useState(false);
  const openSignIn = useCallback(() => setSigningIn(true), []);
  const closeSignIn = useCallback(() => setSigningIn(false), []);
  const signInHeader = useMemo(() => ({ title: `Sign in to ${name}` }), [name]);
  // The switch and menu, led by Connect or Reconnect only while the account cannot be used
  // without it. An open connection's dialog stays in the menu.
  const renderControls = useCallback(
    (trigger: ReconnectTrigger | "add-account" | null) => {
      const needed = trigger !== null && trigger !== "add-account" && trigger.needed;
      return (
        <>
          {needed ? (
            <Button
              size="sm"
              onPress={trigger.open}
              accessibilityLabel={`${trigger.label} ${name}`}
              testID={`provider-${trigger.label.toLowerCase()}-${signInId ?? account.id}`}
            >
              {trigger.label}
            </Button>
          ) : null}
          <Switch
            value={account.enabled}
            onValueChange={toggle}
            disabled={busy}
            accessibilityLabel={`Enable ${name}`}
          />
          <ConnectionMenu
            name={name}
            accountId={account.id}
            connection={trigger === "add-account" || needed ? null : trigger}
            onAdd={trigger === "add-account" ? onAdd : undefined}
            // The connection dialog already holds this sign-in when it is offered.
            onSignIn={
              login && (trigger === null || trigger === "add-account") ? openSignIn : undefined
            }
            onModels={signInId ? showModels : undefined}
            onRename={rename}
            onDetails={details}
            onKeys={keys}
            onMakePrimary={canMakePrimary ? makePrimary : undefined}
            onMoveUp={onMove && canMoveUp ? moveUp : undefined}
            onMoveDown={onMove && canMoveDown ? moveDown : undefined}
          />
        </>
      );
    },
    [
      name,
      account.id,
      account.enabled,
      toggle,
      busy,
      onAdd,
      login,
      openSignIn,
      signInId,
      showModels,
      rename,
      details,
      keys,
      canMakePrimary,
      makePrimary,
      onMove,
      canMoveUp,
      canMoveDown,
      moveUp,
      moveDown,
    ],
  );
  const { compact, measure, tileStyle, factsStyle, identityStyle } = useCompactTile();
  // A connection the owner has switched off reads nothing about its sign-in.
  const signInServerId =
    account.enabled && signInEnvironment && signInId ? signInEnvironment.serverId : null;
  const offersConnection = signInServerId !== null && !connection.signInCatchingUp;
  const renderTrigger = useCallback(
    (trigger: ReconnectTrigger | null) => renderControls(offersConnection ? trigger : null),
    [offersConnection, renderControls],
  );
  const facts = (
    <View style={factsStyle}>
      <View style={identityStyle}>
        <ConnectionStatus
          accountId={account.id}
          status={connection.status}
          attention={connection.attention}
          plan={connection.plan}
        />
        <ConnectionEmail
          accountId={account.id}
          serverId={connection.emailServerId}
          providerType={baseProviderType}
          providerId={connection.emailProviderId}
        />
        <ConnectionThreads account={account} environments={environments} />
      </View>
      <ConnectionQuotaRings accountId={account.id} windows={connection.windows} />
      {cliLogin ? (
        <Text style={styles.status}>{`Uses the existing ${cliLogin} CLI login.`}</Text>
      ) : null}
    </View>
  );
  return (
    <View style={tileStyle} onLayout={measure} testID={`provider-account-${account.id}`}>
      <View style={styles.connectionMain}>
        {drag ? (
          <ReorderHandle
            name={name}
            busy={busy}
            drag={drag}
            dragHandleProps={dragHandleProps}
            onMove={moveBy}
            testID={`provider-connection-drag-${account.id}`}
          />
        ) : (
          <View style={styles.noHandle} />
        )}
        <View style={styles.connectionBody}>
          <View style={styles.connectionTitle}>
            <Text style={[settingsStyles.rowTitle, styles.connectionName]}>{name}</Text>
            {primary === true ? (
              <View testID={`provider-connection-primary-${account.id}`}>
                <StatusBadge label="Primary" size="xs" variant="success" />
              </View>
            ) : null}
          </View>
          {compact ? null : facts}
        </View>
        <View style={styles.controls}>
          {/* Always here, even with no connection to offer: moving the switch and menu elsewhere
              would close a menu the owner has just opened. */}
          <ProviderReconnectControl
            serverId={signInServerId}
            providerId={signInId}
            name={name}
            usage={connection.signInUsage}
            renderTrigger={renderTrigger}
          />
        </View>
      </View>
      {compact ? facts : null}
      <ConnectionNotices accountId={account.id} {...notices} orderReason={orderReason} />
      <ConnectionSignInSheet
        login={signingIn ? login : null}
        header={signInHeader}
        onClose={closeSignIn}
      />
    </View>
  );
}

function ConnectionSignInSheet({
  login,
  header,
  onClose,
}: {
  login: ComponentProps<typeof ProviderLoginPanel> | null | undefined;
  header: ComponentProps<typeof AdaptiveModalSheet>["header"];
  onClose: () => void;
}) {
  if (!login) return null;
  return (
    <AdaptiveModalSheet
      compactFullScreen
      testID="provider-connection-sign-in-sheet"
      visible
      onClose={onClose}
      header={header}
    >
      <ProviderLoginPanel
        serverId={login.serverId}
        providerId={login.providerId}
        name={login.name}
        provider={login.provider}
        providerLabel={login.providerLabel}
        accounts={login.accounts}
      />
    </AdaptiveModalSheet>
  );
}

/** Below this width the status and usage lines get a line of their own under the name. */
const COMPACT_TILE_WIDTH = 520;

function useCompactTile() {
  const [compact, setCompact] = useState(false);
  const measure = useCallback((event: LayoutChangeEvent) => {
    setCompact(event.nativeEvent.layout.width < COMPACT_TILE_WIDTH);
  }, []);
  return {
    compact,
    measure,
    tileStyle: compact ? styles.connectionCompact : styles.connection,
    factsStyle: compact ? styles.connectionFactsBelow : styles.connectionFacts,
    identityStyle: compact ? styles.identityCompact : styles.identity,
  };
}

/** The combined status, then the plan the account reports. */
function ConnectionStatus({
  accountId,
  status,
  attention,
  plan,
}: {
  accountId: string;
  status: string;
  attention: boolean;
  plan: string | null;
}) {
  return (
    <>
      <Text
        style={attention ? styles.statusAttention : styles.status}
        testID={`provider-connection-status-${accountId}`}
      >
        {status}
      </Text>
      {plan ? (
        <Text style={styles.status} testID={`provider-connection-plan-${accountId}`}>
          {plan}
        </Text>
      ) : null}
    </>
  );
}

/** "3 threads": how many open threads run on the account; nothing when none do. */
function ConnectionThreads({
  account,
  environments,
}: {
  account: ProviderAccount;
  environments: InstallationEnvironment[];
}) {
  const threads = useOpenThreadCount(account, environments);
  if (threads === 0) return null;
  return (
    <Text style={styles.status} testID={`provider-connection-threads-${account.id}`}>
      {threads === 1 ? "1 thread" : `${threads} threads`}
    </Text>
  );
}

/** Open threads running on this account, in every environment it is bound in. */
function useOpenThreadCount(
  account: ProviderAccount,
  environments: InstallationEnvironment[],
): number {
  const bindings = useMemo(
    () =>
      environments.flatMap((environment) =>
        account.definitions.flatMap((definition) => {
          const localId = definition.bindings[environment.serverId];
          return localId ? [{ serverId: environment.serverId, localId }] : [];
        }),
      ),
    [account.definitions, environments],
  );
  return useSessionStore((state) => {
    let count = 0;
    for (const { serverId, localId } of bindings) {
      for (const agent of state.sessions[serverId]?.agents?.values() ?? []) {
        if (agent.provider === localId && !agent.archivedAt) count += 1;
      }
    }
    return count;
  });
}

/** The email a Claude or Codex connection is signed in as; nothing where it is not known. */
function ConnectionEmail({
  accountId,
  serverId,
  providerType,
  providerId,
}: {
  accountId: string;
  serverId: string | null;
  providerType: string;
  providerId: string | undefined;
}) {
  const email = useInstallationAccountEmail(serverId, providerType, providerId);
  if (!email) return null;
  return (
    <Text style={styles.email} selectable testID={`provider-connection-email-${accountId}`}>
      {email}
    </Text>
  );
}

/** What the owner must act on, always under the row's lines. */
function ConnectionNotices({
  accountId,
  error,
  delivery,
  signIns,
  orderReason,
}: {
  accountId: string;
  error: string | null;
  delivery: string | null;
  signIns: string[];
  orderReason: string | null;
}) {
  if (!error && !delivery && !signIns.length && !orderReason) return null;
  return (
    <View style={styles.connectionNotices} testID={`provider-connection-notices-${accountId}`}>
      {error ? <Text style={settingsStyles.rowError}>{error}</Text> : null}
      {delivery ? <Text style={settingsStyles.rowHint}>{delivery}</Text> : null}
      {signIns.length ? (
        <Text style={settingsStyles.rowHint}>
          {`${signIns.join(" · ")}. Sign in separately in each environment.`}
        </Text>
      ) : null}
      {orderReason ? (
        <Text style={settingsStyles.rowHint} testID={`settings-account-order-reason-${accountId}`}>
          {orderReason}
        </Text>
      ) : null}
    </View>
  );
}

/** Environments a Codex-style sign-in still has to reach, read from the coordinator's hint. */
function pendingSignIns(
  secrets: ProviderSecretsStatus | undefined,
  states: readonly EnvironmentState[],
): string[] {
  return (secrets?.accountSignIn?.environments ?? [])
    .filter((environment) => environment.kind === "host")
    .filter((environment) =>
      states.some(
        (state) =>
          state.environment.serverId === environment.serverId &&
          (state.kind === "attention" || state.kind === "none"),
      ),
    )
    .map((environment) => `Sign in on ${environment.label}`);
}

/**
 * Every action a connection has. The connection dialog leads when the account needs it;
 * Move up and Move down set the same order as dragging the row.
 */
function ConnectionMenu({
  name,
  accountId,
  connection,
  onAdd,
  onSignIn,
  onModels,
  onRename,
  onDetails,
  onKeys,
  onMakePrimary,
  onMoveUp,
  onMoveDown,
}: {
  name: string;
  accountId: string;
  /** Connect, Reconnect, or the open connection's dialog. */
  connection: ReconnectTrigger | null;
  onAdd?: () => void;
  onSignIn?: () => void;
  onModels?: () => void;
  onRename(): void;
  onDetails(): void;
  onKeys(): void;
  onMakePrimary?: () => void;
  onMoveUp?: () => void;
  onMoveDown?: () => void;
}) {
  const triggerStyle = useCallback(
    ({ open }: PressableStateCallbackType & { open?: boolean }) => [
      styles.menuButton,
      open && styles.menuButtonHovered,
    ],
    [],
  );
  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        hitSlop={8}
        style={triggerStyle}
        accessibilityRole="button"
        accessibilityLabel={`${name} actions`}
        testID={`provider-connection-menu-${accountId}`}
      >
        {({ open }) => (
          <ThemedMore size={16} uniProps={open ? foregroundColor : inheritedIconColor} />
        )}
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" width={220}>
        {connection ? (
          <DropdownMenuItem
            onSelect={connection.open}
            testID={`provider-connection-dialog-${accountId}`}
          >
            {connection.label}
          </DropdownMenuItem>
        ) : null}
        {onSignIn ? (
          <DropdownMenuItem onSelect={onSignIn} testID={`provider-connection-sign-in-${accountId}`}>
            Sign in
          </DropdownMenuItem>
        ) : null}
        {onAdd ? (
          <DropdownMenuItem onSelect={onAdd} testID={`provider-connection-add-${accountId}`}>
            Add account
          </DropdownMenuItem>
        ) : null}
        {onModels ? (
          <DropdownMenuItem onSelect={onModels} testID={`provider-connection-models-${accountId}`}>
            Models
          </DropdownMenuItem>
        ) : null}
        <DropdownMenuItem onSelect={onKeys} testID={`provider-connection-keys-menu-${accountId}`}>
          API keys
        </DropdownMenuItem>
        <DropdownMenuItem onSelect={onRename} testID={`provider-connection-rename-${accountId}`}>
          Rename
        </DropdownMenuItem>
        <DropdownMenuItem onSelect={onDetails} testID={`provider-connection-access-${accountId}`}>
          Environment access
        </DropdownMenuItem>
        {onMakePrimary ? (
          <DropdownMenuItem
            onSelect={onMakePrimary}
            testID={`provider-connection-make-primary-${accountId}`}
          >
            Make primary
          </DropdownMenuItem>
        ) : null}
        {onMoveUp ? (
          <DropdownMenuItem onSelect={onMoveUp} testID={`settings-account-order-up-${accountId}`}>
            Move up
          </DropdownMenuItem>
        ) : null}
        {onMoveDown ? (
          <DropdownMenuItem
            onSelect={onMoveDown}
            testID={`settings-account-order-down-${accountId}`}
          >
            Move down
          </DropdownMenuItem>
        ) : null}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/** Account creation starts on Host and shares the connection with the installation. */
function AddConnectionSheet({
  visible,
  environments,
  onClose,
}: {
  visible: boolean;
  environments: InstallationEnvironment[];
  onClose(): void;
}) {
  const host = environments.find((environment) => environment.kind === "host");
  const dev = environments.find((environment) => environment.kind === "container");
  const target = host ?? dev;
  const header = useMemo(() => ({ title: "Add connection" }), []);
  return (
    <AdaptiveModalSheet
      compactFullScreen
      testID="provider-add-connection-sheet"
      visible={visible}
      onClose={onClose}
      header={header}
    >
      <Text style={settingsStyles.rowHint}>
        {environments.length > 1
          ? "Sign in once. Vorteo shares the connection with every environment."
          : "Sign in once on this Host."}
      </Text>
      {target ? <ProvidersSection serverId={target.serverId} runtimeOnly /> : null}
    </AdaptiveModalSheet>
  );
}

// ---------------------------------------------------------------------------
// API keys, stored once by the coordinator and delivered everywhere
// ---------------------------------------------------------------------------

const SECRET_STATUS_LABEL = {
  delivered: "Has the current keys",
  pending: "Receiving keys",
  failed: "Not delivered",
  excluded: "Off here",
} as const;

function ApiKeysSheet({
  name,
  definitionId,
  status,
  environments,
  setSecret,
  clearSecret,
  onClose,
}: {
  name: string;
  definitionId: string;
  status: ProviderSecretsStatus | undefined;
  environments: InstallationEnvironment[];
  setSecret(definitionId: string, name: string, value: string): Promise<void>;
  clearSecret(definitionId: string, name: string): Promise<void>;
  onClose(): void;
}) {
  const header = useMemo(() => ({ title: `${name}: API keys` }), [name]);
  const [keyName, setKeyName] = useState(status?.secrets[0]?.name ?? "");
  const [value, setValue] = useState("");
  const [formKey, setFormKey] = useState(0);
  const reportConnectionLost = useConnectionLostReporter();
  const saving = useMutation({
    mutationFn: () => setSecret(definitionId, keyName.trim(), value),
    onError: reportConnectionLost,
    onSuccess: () => {
      setValue("");
      setFormKey((key) => key + 1);
    },
  });
  const clearing = useMutation({
    mutationFn: (secretName: string) => clearSecret(definitionId, secretName),
    onError: reportConnectionLost,
  });
  const save = useCallback(() => saving.mutate(), [saving]);
  const labelFor = useCallback(
    (serverId: string) => {
      const environment = environments.find((entry) => entry.serverId === serverId);
      return environment ? environmentLabel(environment) : serverId;
    },
    [environments],
  );
  return (
    <AdaptiveModalSheet
      compactFullScreen
      testID="provider-keys-sheet"
      visible
      onClose={onClose}
      header={header}
    >
      <Text style={settingsStyles.rowHint}>
        Save a key once. Vorteo stores it on Host. Saved values are never shown again.
      </Text>

      {status?.conflicts.map((conflict) => (
        <Alert
          key={conflict.name}
          description={`${conflict.name} has different values in ${conflict.serverIds
            .map(labelFor)
            .join(" and ")}. Set it here to use one value everywhere.`}
        />
      ))}
      {status?.secrets.length ? (
        <View style={settingsStyles.card}>
          {status.secrets.map((secret, index) => (
            <SecretRow
              key={secret.name}
              name={secret.name}
              detail={`${secret.last4 ? `Ends in ${secret.last4} · ` : ""}${
                secret.source === "imported" ? "Imported" : "Saved"
              } ${new Date(secret.updatedAt).toLocaleString()}`}
              first={index === 0}
              busy={clearing.isPending}
              onClear={clearing.mutate}
            />
          ))}
        </View>
      ) : null}
      <View style={settingsStyles.card} key={formKey}>
        <SettingsInput
          label="Key name"
          hint="Environment variable, ending in _KEY, _TOKEN, _SECRET or _PASSWORD"
          initialValue={keyName}
          onChangeText={setKeyName}
          placeholder="ZAI_API_KEY"
        />
        <SettingsInput
          label="Value"
          initialValue=""
          onChangeText={setValue}
          placeholder="Paste the key"
          secureTextEntry
        />
      </View>
      <Button
        onPress={save}
        variant="default"
        loading={saving.isPending}
        disabled={saving.isPending || !keyName.trim() || !value}
        testID="provider-keys-save"
      >
        {saving.isPending ? "Saving..." : "Save key"}
      </Button>
      {status?.environments.length ? (
        <KeyDelivery
          environments={status.environments.filter((entry) =>
            environments.some((env) => env.serverId === entry.serverId),
          )}
          labelFor={labelFor}
        />
      ) : null}
    </AdaptiveModalSheet>
  );
}

/**
 * Where saved keys have reached. While any environment is still waiting or failed, the list shows
 * in the sheet, since it asks the owner to act; once every environment has the keys it folds
 * under Advanced.
 */
function KeyDelivery({
  environments,
  labelFor,
}: {
  environments: ProviderSecretsStatus["environments"];
  labelFor(serverId: string): string;
}) {
  const card = (
    <View style={settingsStyles.card}>
      {environments.map((environment, index) => (
        <View
          key={environment.serverId}
          style={[settingsStyles.row, index > 0 && settingsStyles.rowBorder]}
        >
          <View style={settingsStyles.rowContent}>
            <Text style={settingsStyles.rowTitle}>{labelFor(environment.serverId)}</Text>
            <Text
              style={
                environment.status === "failed" ? settingsStyles.rowError : settingsStyles.rowHint
              }
            >
              {environment.message ?? SECRET_STATUS_LABEL[environment.status]}
            </Text>
          </View>
        </View>
      ))}
    </View>
  );
  const waiting = environments.some(
    (environment) => environment.status === "failed" || environment.status === "pending",
  );
  if (waiting) return card;
  return (
    <SettingsAdvancedGroup title="Delivery details" testID="provider-keys-delivery">
      {card}
    </SettingsAdvancedGroup>
  );
}

function SecretRow({
  name,
  detail,
  first,
  busy,
  onClear,
}: {
  name: string;
  detail: string;
  first: boolean;
  busy: boolean;
  onClear(name: string): void;
}) {
  const clear = useCallback(async () => {
    const confirmed = await confirmDialog({
      title: `Remove ${name}?`,
      message: "Vorteo removes this key from every environment it delivered it to.",
      confirmLabel: "Remove key",
      destructive: true,
    });
    if (confirmed) onClear(name);
  }, [name, onClear]);
  const onPress = useCallback(() => {
    void clear();
  }, [clear]);
  return (
    <View style={[settingsStyles.row, !first && settingsStyles.rowBorder]}>
      <View style={settingsStyles.rowContent}>
        <Text style={settingsStyles.rowTitle}>{name}</Text>
        <Text style={settingsStyles.rowHint}>{detail}</Text>
      </View>
      <Button
        variant="outline"
        onPress={onPress}
        disabled={busy}
        accessibilityLabel={`Remove ${name}`}
      >
        Remove
      </Button>
    </View>
  );
}

// ---------------------------------------------------------------------------
// Environment access (the rare per-environment view)
// ---------------------------------------------------------------------------

function EnvironmentAccessSheet({
  account,
  snapshot,
  environments,
  busy,
  save,
  onClose,
}: {
  account: ProviderAccount;
  snapshot: InstallationSettingsSnapshot & { settings: InstallationSettings };
  environments: InstallationEnvironment[];
  busy: boolean;
  save(update: InstallationSettingsUpdate): void;
  onClose(): void;
}) {
  const provider = primaryDefinition(account, environments);
  const header = useMemo(() => ({ title: `${account.name}: environment access` }), [account.name]);
  return (
    <AdaptiveModalSheet
      compactFullScreen
      testID="provider-manage-sheet"
      visible
      onClose={onClose}
      header={header}
    >
      <Text style={settingsStyles.rowHint}>
        Connections are shared by every environment. Turn one off here only when an environment must
        not use it.
      </Text>
      <View style={settingsStyles.card}>
        {environments.map((environment, index) => (
          <EnvironmentAccessRow
            key={environment.serverId}
            provider={provider}
            environment={environment}
            on={account.enabled}
            snapshot={snapshot}
            first={index === 0}
            busy={busy}
            save={save}
          />
        ))}
      </View>
      <AutomaticEligibilityRow account={account} snapshot={snapshot} busy={busy} save={save} />
      <AccountOrderFloorRow account={account} snapshot={snapshot} busy={busy} save={save} />
      {/* Removing a connection from one environment, or restoring it there, is rare repair work. */}
      <SettingsAdvancedGroup testID="provider-manage-advanced">
        <View style={settingsStyles.card}>
          {environments.map((environment, index) => (
            <EnvironmentRepairRow
              key={environment.serverId}
              provider={provider}
              environment={environment}
              first={index === 0}
            />
          ))}
        </View>
      </SettingsAdvancedGroup>
    </AdaptiveModalSheet>
  );
}

/** One environment's removal and restore actions, under Advanced in Environment access. */
function EnvironmentRepairRow({
  provider,
  environment,
  first,
}: {
  provider: InstallationProvider;
  environment: InstallationEnvironment;
  first: boolean;
}) {
  const localId = provider.bindings[environment.serverId];
  const catalog = useProvidersSnapshot(localId ? environment.serverId : null);
  const entry = catalog.entries?.find((item) => item.provider === localId);
  return (
    <View
      style={[settingsStyles.row, !first && settingsStyles.rowBorder, styles.connection]}
      testID={`shared-provider-repair-${provider.id}-${environment.serverId}`}
    >
      <Text style={settingsStyles.rowTitle}>{environmentLabel(environment)}</Text>
      {localId ? (
        <ProviderConnectionActions
          provider={provider}
          environment={environment}
          name={providerName(provider)}
          canRemove={entry?.source === "custom"}
          fallback="Nothing to remove or restore here"
        />
      ) : (
        <Text style={settingsStyles.rowHint}>Not set up here</Text>
      )}
    </View>
  );
}

function EnvironmentAccessRow({
  provider,
  environment,
  on,
  snapshot,
  first,
  busy,
  save,
}: {
  provider: InstallationProvider;
  environment: InstallationEnvironment;
  /** Whether the connection's own switch reads on. */
  on: boolean;
  snapshot: InstallationSettingsSnapshot & { settings: InstallationSettings };
  first: boolean;
  busy: boolean;
  save(update: InstallationSettingsUpdate): void;
}) {
  const state = useEnvironmentState(provider, environment, snapshot.settings, on);
  const localId = provider.bindings[environment.serverId];
  const excluded = isExcluded(snapshot.settings, environment.serverId, provider.id);
  const location = environmentLabel(environment);
  const toggle = useCallback(
    (included: boolean) => {
      const settings = snapshot.settings;
      const previous = settings.resourceExclusions[environment.serverId];
      const ids = new Set(previous?.providerIds ?? []);
      if (included) ids.delete(provider.id);
      else ids.add(provider.id);
      save({
        expectedRevision: snapshot.revision,
        settings: {
          resourceExclusions: {
            ...settings.resourceExclusions,
            [environment.serverId]: {
              ...previous,
              terminalProfileIds: previous?.terminalProfileIds ?? [],
              metadataProviderIds: previous?.metadataProviderIds ?? [],
              providerIds: [...ids],
            },
          },
        },
      });
    },
    [snapshot, environment.serverId, provider.id, save],
  );
  return (
    <View
      style={[settingsStyles.row, !first && settingsStyles.rowBorder, styles.environment]}
      testID={`shared-provider-environment-${provider.id}-${environment.serverId}`}
    >
      <View style={styles.environmentHeading}>
        <View style={settingsStyles.rowContent}>
          <Text style={settingsStyles.rowTitle}>{location}</Text>
          {/* A connection switched off has no per-environment status; its row says "Off". */}
          {state?.kind === "off" ? null : (
            <Text style={settingsStyles.rowHint}>{state?.label ?? "Checking"}</Text>
          )}
          <SettingsStatusLine message={!excluded ? state?.error : null} />
        </View>
        <View style={styles.controls}>
          <Switch
            value={!excluded}
            onValueChange={toggle}
            disabled={busy || !localId}
            accessibilityLabel={`Use ${providerName(provider)} in ${location}`}
          />
        </View>
      </View>
    </View>
  );
}

function ProviderConnectionActions({
  provider,
  environment,
  name,
  canRemove,
  fallback,
}: {
  provider: InstallationProvider;
  environment: InstallationEnvironment;
  name: string;
  canRemove: boolean;
  /** Shown when this environment has nothing to remove or restore. */
  fallback?: string;
}) {
  const client = useHostRuntimeClient(environment.serverId);
  const connected = useHostRuntimeIsConnected(environment.serverId);
  const supported = useHostFeature(environment.serverId, "providerCredentialRemoval");
  const { save } = useInstallationSettings();
  const location = environmentLabel(environment);
  const { config } = useDaemonConfig(environment.serverId);
  const retainedId = provider.bindings[environment.serverId];
  const removed = config?.providers[retainedId]?.removed === true;
  const reportConnectionLost = useConnectionLostReporter();
  const restoration = useMutation({
    mutationFn: async () => {
      if (!client || !connected) throw new Error(`Reconnect to ${location} and try again.`);
      await client.patchDaemonConfig({
        providers: { [retainedId]: { removed: false, enabled: false } },
      });
    },
    onError: reportConnectionLost,
  });
  const toast = useToast();
  useEffect(() => {
    if (restoration.isSuccess)
      toast.show("Connection restored. Sign in if needed, then turn it back on.");
  }, [restoration.isSuccess, toast]);
  const { mutate: restoreBinding } = restoration;
  const restore = useCallback(() => restoreBinding(), [restoreBinding]);
  const removal = useMutation({
    mutationFn: async () => {
      if (!client || !connected) throw new Error(`Reconnect to ${location} and try again.`);
      const snapshot = await requestInstallationSettings();
      const settings = snapshot.settings;
      const definition = settings?.providerDefinitions?.find((entry) => entry.id === provider.id);
      const localId = definition?.bindings[environment.serverId];
      if (!settings || !localId)
        throw new Error("This connection changed. Reload Settings before removing it.");
      const { plan } = await client.previewProviderRemoval(localId);
      let credentials = "Credentials stored by an external CLI will remain.";
      if (plan.credentials === "managed")
        credentials =
          "Its managed account directory, including credentials stored there, will be permanently deleted. Local connection settings remain for recovery.";
      else if (plan.credentials === "shared")
        credentials = `Credentials shared with ${plan.sharedWith.join(", ")} will remain.`;
      const confirmed = await confirmDialog({
        title: `Remove ${name} from ${location}?`,
        message: `${credentials} The connection stays available in other environments. It will be turned off in ${location}.`,
        confirmLabel: "Remove connection",
        destructive: true,
      });
      if (!confirmed) return;
      restoration.reset();
      const previous = settings.resourceExclusions[environment.serverId];
      await save({
        expectedRevision: snapshot.revision,
        settings: {
          resourceExclusions: {
            ...settings.resourceExclusions,
            [environment.serverId]: {
              ...previous,
              terminalProfileIds: previous?.terminalProfileIds ?? [],
              metadataProviderIds: previous?.metadataProviderIds ?? [],
              providerIds: [...new Set([...(previous?.providerIds ?? []), provider.id])],
            },
          },
        },
      });
      await client.removeProvider(localId, plan.revision);
    },
    onError: reportConnectionLost,
  });
  const { mutate } = removal;
  const remove = useCallback(() => mutate(), [mutate]);
  const error = hostRejection(removal.error ?? restoration.error);
  if (!canRemove && !removed)
    return fallback ? <Text style={settingsStyles.rowHint}>{fallback}</Text> : null;
  return (
    <View>
      <SettingsStatusLine
        testID={`shared-provider-remove-error-${provider.id}-${environment.serverId}`}
        message={error ? toErrorMessage(error) : null}
      />
      <View style={styles.removal}>
        {removed && supported ? (
          <Button
            variant="outline"
            disabled={!connected || restoration.isPending}
            onPress={restore}
            testID={`shared-provider-restore-${provider.id}-${environment.serverId}`}
          >
            {restoration.isPending ? "Restoring..." : `Restore in ${location}`}
          </Button>
        ) : null}
        {canRemove && supported ? (
          <Button
            variant="outline"
            disabled={!connected || removal.isPending}
            onPress={remove}
            testID={`shared-provider-remove-${provider.id}-${environment.serverId}`}
          >
            {removal.isPending ? "Removing..." : `Remove from ${location}`}
          </Button>
        ) : null}
      </View>
    </View>
  );
}

// ---------------------------------------------------------------------------
// Profiles, defaults and removal
// ---------------------------------------------------------------------------

function ProviderProfiles({
  providerType,
  environments,
  request,
  onRequestHandled,
}: {
  providerType: string;
  environments: InstallationEnvironment[];
  request: ProviderCardRequest | null;
  onRequestHandled?: () => void;
}) {
  const hostId = environments.find((environment) => environment.kind === "host")?.serverId ?? null;
  const devId =
    environments.find((environment) => environment.kind === "container")?.serverId ?? null;
  const hostCatalog = useProvidersSnapshot(hostId);
  const devCatalog = useProvidersSnapshot(devId);
  const { config: hostConfig } = useDaemonConfig(hostId);
  const { config: devConfig } = useDaemonConfig(devId);
  // Profiles read models from whichever environment has this provider ready.
  const target =
    selectProfileCatalogSources([
      {
        serverId: hostId,
        entries: hostCatalog.entries,
        providers: hostConfig?.providers,
      },
      {
        serverId: devId,
        entries: devCatalog.entries,
        providers: devConfig?.providers,
      },
    ]).get(providerType) ?? (hostId ? { serverId: hostId, provider: providerType } : null);
  if (!target) return null;
  return (
    <SharedProviderSection
      serverId={target.serverId}
      provider={target.provider}
      listProviderType={providerType}
      embedded
      request={request}
      onRequestHandled={onRequestHandled}
    />
  );
}

/** A dialog a provider's header menu opens inside its card. */
export type ProviderCardRequest = "upgrades" | "defaults";

/**
 * The provider header's menu: the rarely used actions that are about the whole provider, so the
 * card under it holds only connections and its profiles line.
 */
export function ProviderFamilyMenu({
  id,
  name,
  disabled,
  onRequest,
  onRemove,
}: {
  id: string;
  name: string;
  disabled: boolean;
  onRequest(request: ProviderCardRequest): void;
  /** Undefined where an environment cannot yet remove a provider. */
  onRemove?: () => void;
}) {
  const triggerStyle = useCallback(
    ({ open }: PressableStateCallbackType & { open?: boolean }) => [
      styles.menuButton,
      open && styles.menuButtonHovered,
    ],
    [],
  );
  const upgrades = useCallback(() => onRequest("upgrades"), [onRequest]);
  const defaults = useCallback(() => onRequest("defaults"), [onRequest]);
  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        hitSlop={8}
        style={triggerStyle}
        disabled={disabled}
        accessibilityRole="button"
        accessibilityLabel={`${name} actions`}
        testID={`provider-family-menu-${id}`}
      >
        {({ open }) => (
          <ThemedMore size={16} uniProps={open ? foregroundColor : inheritedIconColor} />
        )}
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" width={220}>
        <DropdownMenuItem onSelect={upgrades} testID={`provider-family-upgrades-${id}`}>
          Model upgrades
        </DropdownMenuItem>
        <DropdownMenuItem onSelect={defaults} testID="shared-provider-edit-defaults">
          Model defaults
        </DropdownMenuItem>
        {onRemove ? (
          <DropdownMenuItem onSelect={onRemove} testID={`provider-detail-remove-${id}`}>
            Remove provider
          </DropdownMenuItem>
        ) : null}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

const styles = StyleSheet.create((theme) => ({
  // The list's inset matches the group headers, so the tiles line up under "Connections".
  connections: { paddingHorizontal: theme.spacing[2] },
  // A connection is a tile one surface tier above its card: spacing sets the rows apart.
  connection: {
    gap: theme.spacing[2],
    marginBottom: theme.spacing[1],
    paddingVertical: theme.spacing[2],
    paddingRight: theme.spacing[2],
    borderRadius: theme.borderRadius.lg,
    backgroundColor: theme.colors.surface2,
  },
  connectionMain: { flexDirection: "row", alignItems: "flex-start", gap: theme.spacing[1] },
  // Holds the name's inset where there is no grip to drag.
  noHandle: { width: theme.spacing[2] },
  // The name, then the two lines. They sit side by side while there is room and stack when
  // there is not, so nothing has to be cut short.
  connectionBody: {
    flex: 1,
    minWidth: 0,
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "flex-start",
    columnGap: theme.spacing[4],
    rowGap: theme.spacing[1],
  },
  connectionTitle: {
    flexGrow: 1,
    flexShrink: 1,
    flexBasis: 160,
    minWidth: 0,
    minHeight: CONTROL_HEIGHTS.md,
    flexDirection: "row",
    flexWrap: "wrap",
    alignContent: "center",
    alignItems: "center",
    columnGap: theme.spacing[2],
  },
  connectionName: { flexShrink: 1, minWidth: 0 },
  connectionFacts: {
    flexGrow: 3,
    flexShrink: 1,
    flexBasis: 260,
    minWidth: 0,
    gap: theme.spacing[1],
  },
  // On a narrow tile: the full width under the name, clear of the controls.
  connectionFactsBelow: { paddingLeft: theme.spacing[3], gap: theme.spacing[2] },
  // Text lines only: no control-height box to pad them out.
  identityCompact: {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    columnGap: theme.spacing[3],
    rowGap: theme.spacing[1],
  },
  connectionCompact: {
    gap: theme.spacing[1],
    marginBottom: theme.spacing[1],
    paddingTop: theme.spacing[1],
    paddingBottom: theme.spacing[3],
    paddingRight: theme.spacing[2],
    borderRadius: theme.borderRadius.lg,
    backgroundColor: theme.colors.surface2,
  },
  // Status and email share a line and wrap between them; a long address wraps inside itself.
  identity: {
    minHeight: CONTROL_HEIGHTS.md,
    flexDirection: "row",
    flexWrap: "wrap",
    alignContent: "center",
    alignItems: "center",
    columnGap: theme.spacing[3],
  },
  status: { flexShrink: 1, color: theme.colors.foregroundMuted, fontSize: theme.fontSize.sm },
  statusAttention: { flexShrink: 1, color: theme.colors.statusDanger, fontSize: theme.fontSize.sm },
  email: {
    flexShrink: 1,
    minWidth: 0,
    color: theme.colors.foreground,
    fontSize: theme.fontSize.sm,
  },
  // The last tile in the list: quieter than a connection, with no surface until hovered.
  addConnection: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[2],
    minHeight: CONTROL_HEIGHTS.md,
    paddingHorizontal: theme.spacing[3],
    borderRadius: theme.borderRadius.lg,
    ...hoverStyle(
      { backgroundColor: theme.colors.interactionHighlight, color: theme.colors.foreground },
      { color: theme.colors.foregroundMuted },
    ),
  },
  addConnectionText: { color: theme.colors.foregroundMuted, fontSize: theme.fontSize.sm },
  // One environment's row in the Environment access dialog.
  environment: { flexDirection: "column", alignItems: "stretch", gap: theme.spacing[2] },
  environmentHeading: { flexDirection: "row", alignItems: "center", gap: theme.spacing[2] },
  // Under the two lines, on the name's inset.
  connectionNotices: { gap: theme.spacing[1], paddingLeft: theme.spacing[3] },
  controls: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[2],
    minHeight: CONTROL_HEIGHTS.md,
  },
  overflowHint: { flex: 1, marginTop: 0 },
  removal: {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    gap: theme.spacing[2],
  },
  // An icon-only control the same height as the buttons and switch beside it: 32px where a
  // pointer drives it and a full 44px touch target in the compact layout.
  menuButton: {
    width: CONTROL_HEIGHTS.md,
    height: CONTROL_HEIGHTS.md,
    borderRadius: theme.borderRadius.full,
    alignItems: "center",
    justifyContent: "center",
    ...hoverStyle(
      { backgroundColor: theme.colors.interactionHighlight, color: theme.colors.foreground },
      { color: theme.colors.foregroundMuted },
    ),
  },
  menuButtonHovered: { backgroundColor: theme.colors.interactionHighlight },
}));

const reservedLayout1 = { minHeight: 240 } as const;
