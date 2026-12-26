import { pressedAccount, withPressedAccount } from "./internal/owner-account-choice";
import { isProviderSelectable, areProvidersDetecting } from "./provider-availability";
import { resolveProviderType } from "@getpaseo/protocol/provider-preferences";
import { profileLaunchSummary, sharedChoiceState } from "./shared-choices";
import { libraryStartProfile } from "./internal/default-profile";
import { useLibraryStart } from "@/execution-installation/library-start";
import {
  isSharedWorkflowProfile,
  sharedWorkflowProfileId,
} from "@getpaseo/protocol/provider-preferences";
import { useDaemonConfig } from "@/hooks/use-daemon-config";
import { useCallback, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { useAgentProfiles } from "./internal/use-agent-profiles";
import { useProvidersSnapshot } from "@/hooks/use-providers-snapshot";
import { useHostRuntimeIsConnected, useHosts } from "@/runtime/host-runtime";
import { readExecutionInstallation } from "@/execution-installation/policy";
import {
  isEnvironmentAllowed,
  isProfileAllowed,
  readProjectPolicy,
} from "@/projects/project-policy";
import { AccountPresetMenu, type PresetEnvironment } from "./account-preset-menu";
import { accountPresets } from "./account-presets";
import { useProviderSettingsStore } from "@/stores/provider-settings-store";
import {
  formatLocalEndpointSummary,
  formatWorkerActivity,
} from "@/provider-usage/local-endpoint-summary";
import { AccountUsageBadge, AccountUsageDetails } from "./account-usage";
import { PresetUsageCorner, PresetUsageRail } from "./preset-usage-rail";
import { usePresetData } from "./use-preset-data";
import type {
  AgentProfilePicker,
  AgentProfilePickerRow,
} from "./internal/use-agent-profile-picker";
import type { LaunchChoices } from "./shared-choices";
import { useHostRuntimeConnectionStatuses } from "@/runtime/host-runtime";

interface EnvironmentPresetMenuProps {
  inline?: boolean;
  /** One short line under the accounts, for a standing pay-per-use choice (a new thread). */
  accountNote?: string;
  serverId: string | null;
  profiles: AgentProfilePicker;
  selectedId?: string;
  activeProfileId?: string;
  compact: boolean;
  disabled: boolean;
  now: number;
  currentProvider?: string;
  currentModel?: string | null;
  currentThinkingOptionId?: string | null;
  onApply: (id: string, choices?: LaunchChoices) => void;
  onClose: () => void;
  onSaveOwnSettings?: () => void;
}
function supportsEnvironmentSelection(profiles: AgentProfilePicker): boolean {
  return Boolean(profiles.selectEnvironment || profiles.applyDestinationProfile);
}

export function EnvironmentPresetMenu(props: EnvironmentPresetMenuProps) {
  const { t } = useTranslation();
  const libraryStart = useLibraryStart();
  const [inspectedServerId, setServerId] = useState(props.serverId);
  const serverId = props.profiles.selectEnvironment ? props.serverId : inspectedServerId;
  const selectEnvironment = useCallback(
    (id: string) => {
      if (props.profiles.selectEnvironment) props.profiles.selectEnvironment(id);
      else setServerId(id);
    },
    [props.profiles],
  );
  const [inspectedByServer, setInspectedByServer] = useState<Record<string, string>>({});
  const [accountByServer, setAccountByServer] = useState<Record<string, string>>({});
  const { config } = useDaemonConfig(serverId);
  const hosts = useHosts();
  const connected = useHostRuntimeIsConnected(serverId ?? "");
  const installation = readExecutionInstallation();
  const serverIds = useMemo(
    () =>
      installation?.environments.map((item) => item.serverId) ?? hosts.map((host) => host.serverId),
    [installation, hosts],
  );
  const statuses = useHostRuntimeConnectionStatuses(serverIds);
  const projectPolicy = useMemo(
    () => readProjectPolicy(config, props.profiles.projectPath),
    [config, props.profiles.projectPath],
  );
  const canChangeEnvironment = supportsEnvironmentSelection(props.profiles);
  const environments = useMemo<PresetEnvironment[]>(() => {
    if (installation) {
      const hasHost = installation.environments.some((item) => item.kind === "host");
      return [...installation.environments]
        .filter((item) => !hasHost || item.kind === "host" || item.serverId === props.serverId)
        .filter((item) => isEnvironmentAllowed(projectPolicy, item.kind))
        .filter((item) => canChangeEnvironment || item.serverId === props.serverId)
        .sort((a, b) => Number(b.kind === "host") - Number(a.kind === "host"))
        .map((item) => ({
          serverId: item.serverId,
          label: item.kind === "host" ? "Host" : "Legacy container",
          description: item.kind === "host" ? "Full host access" : "Safer isolated thread",
          available: statuses.get(item.serverId) === "online",
        }));
    }
    return hosts
      .filter((host) => canChangeEnvironment || host.serverId === props.serverId)
      .map((host) => ({
        serverId: host.serverId,
        label: host.label,
        available: statuses.get(host.serverId) === "online",
      }));
  }, [installation, hosts, statuses, projectPolicy, canChangeEnvironment, props.serverId]);
  const { profiles: definitions, isSupported, accountIndependent } = useAgentProfiles(serverId);
  const { entries, isLoading, error, refresh, isRefreshing } = useProvidersSnapshot(serverId, {
    cwd: null,
  });
  const environmentKind = installation?.environments.find(
    (item) => item.serverId === serverId,
  )?.kind;
  const rows = useMemo<AgentProfilePickerRow[]>(
    () =>
      (definitions ?? [])
        .filter(
          (profile) => !environmentKind || !profile.excludedEnvironments?.includes(environmentKind),
        )
        .filter((profile) => isProfileAllowed(projectPolicy, profile))
        .filter((profile) => {
          const entry = entries?.find((item) => item.provider === profile.provider);
          return accountIndependent || !entry || isProviderSelectable(entry);
        })
        .map((profile) => {
          const entry = entries?.find((item) => item.provider === profile.provider);
          const model = entry?.models?.find((item) => item.id === profile.model);
          return {
            id: profile.id,
            provider: profile.provider,
            modelId: profile.model ?? "",
            name: profile.name,
            summary: profileLaunchSummary({ entry, profile }),
            icon: profile.icon ?? "",
            color: profile.color ?? "",
            unavailable: entry?.status !== "ready" || !entry.enabled,
            localEndpoint: model?.localEndpoint,
          };
        }),
    [definitions, entries, accountIndependent, environmentKind, projectPolicy],
  );
  const { view, resetLoadingProviders } = usePresetData(serverId, true);
  const sameEnvironment = serverId === props.serverId;
  const accounts = useMemo(
    () =>
      accountPresets({
        rows,
        definitions: definitions ?? [],
        entries,
        query: "",
        providers: config?.providers,
        accountIndependent,
        currentProvider: sameEnvironment ? props.currentProvider : undefined,
      }).filter((account) =>
        isProfileAllowed(projectPolicy, { id: "", provider: account.provider }),
      ),
    [
      rows,
      definitions,
      entries,
      config,
      accountIndependent,
      projectPolicy,
      props.currentProvider,
      sameEnvironment,
    ],
  );
  // Accounts a new thread may start on with the account's own default model and settings.
  const accountDefaultsReady = useMemo(
    () =>
      (entries ?? [])
        .filter(
          (entry) =>
            sameEnvironment &&
            definitions !== null &&
            !isLoading &&
            !error &&
            isSupported &&
            isEnvironmentAllowed(projectPolicy, environmentKind) &&
            entry.enabled &&
            entry.status === "ready" &&
            isProfileAllowed(projectPolicy, {
              id: "",
              provider: entry.provider,
            }),
        )
        .map((entry) => entry.provider),
    [
      entries,
      definitions,
      projectPolicy,
      isLoading,
      error,
      isSupported,
      environmentKind,
      sameEnvironment,
    ],
  );
  // Of those, the accounts whose type has no saved profile at all: they offer only their defaults.
  const defaultProviders = useMemo(
    () =>
      accountDefaultsReady.filter((provider) => {
        const type = resolveProviderType(provider, config?.providers ?? {});
        return !(definitions ?? []).some(
          (profile) => profile.provider === type || profile.provider === provider,
        );
      }),
    [accountDefaultsReady, config, definitions],
  );
  const selectedId = sameEnvironment ? props.selectedId : undefined;
  const inspectedId = inspectedByServer[serverId ?? ""] ?? selectedId;
  const inspectedProvider =
    accountByServer[serverId ?? ""] ?? (sameEnvironment ? props.currentProvider : undefined);
  const inspect = useCallback(
    (id: string) => setInspectedByServer((current) => ({ ...current, [serverId ?? ""]: id })),
    [serverId],
  );
  // The account the owner pressed in this menu, if any. A profile applied on that account (the
  // account menu's Activate, or a press in the inline list) is the owner's choice of account.
  const pressedProvider = pressedAccount(accountByServer, serverId);
  const apply = useCallback(
    (id: string, choices?: LaunchChoices) => {
      if (sameEnvironment) {
        props.onApply(id, withPressedAccount(choices, pressedProvider));
        return;
      }
      const profile = definitions?.find((item) => item.id === id);
      if (profile && serverId && props.profiles.applyDestinationProfile) {
        // The owner's-choice mark belongs to this draft's launch, not to a profile.
        const { chosenByOwner: _chosen, ...overrides } = choices ?? {};
        props.profiles.applyDestinationProfile(serverId, {
          ...profile,
          ...overrides,
        });
        props.onClose();
      }
    },
    [sameEnvironment, props, definitions, serverId, pressedProvider],
  );
  // Pressing "Use account defaults" is the owner choosing that account for this thread.
  const { applyAccountDefaults } = props.profiles;
  const applyOwnDefaults = useCallback(
    (provider: string) => applyAccountDefaults?.(provider, { chosenByOwner: true }),
    [applyAccountDefaults],
  );
  const inspectAccount = useCallback(
    (provider: string) => {
      setAccountByServer((current) => ({
        ...current,
        [serverId ?? ""]: provider,
      }));
      if (props.inline) {
        const account = accounts.find((item) => item.provider === provider);
        const entry = entries?.find((item) => item.provider === provider);
        const compatible = (definitions ?? []).filter(
          (profile) =>
            account?.rows.some((row) => row.id === profile.id) &&
            !sharedChoiceState({ profile, choices: {}, entry }).unavailable,
        );
        // The shared list's one default when it fits this account, else the first that fits in
        // the list's order; never a per-provider group default (libraryStartProfile).
        // KNOWN-LIMITATION(account-default-profiles-ignored): a stored per-account default is
        // ignored; see providerDefaultProfile in composer/agent-controls.
        const profile = libraryStartProfile(compatible, libraryStart);
        // The owner pressed this account: mark it so the launch carries the choice.
        if (profile) apply(profile.id, { provider, chosenByOwner: true });
        // No saved profile fits this account (a gateway whose catalog lacks their models, say):
        // pressing it still selects it, on the account's own defaults.
        else if (accountDefaultsReady.includes(provider))
          props.profiles.applyAccountDefaults?.(provider, { chosenByOwner: true });
      } else if (!accountIndependent) {
        const account = accounts.find((item) => item.provider === provider);
        const matchingId =
          inspectedId && isSharedWorkflowProfile(inspectedId)
            ? sharedWorkflowProfileId(provider, decodeURIComponent(inspectedId.split("/")[2]))
            : undefined;
        const row = account?.rows.find((item) => item.id === matchingId) ?? account?.rows[0];
        if (row)
          setInspectedByServer((current) => ({
            ...current,
            [serverId ?? ""]: row.id,
          }));
      }
    },
    [
      serverId,
      accounts,
      accountIndependent,
      inspectedId,
      props.inline,
      entries,
      definitions,
      accountDefaultsReady,
      libraryStart,
      props.profiles,
      apply,
    ],
  );
  const inspectProfile = useCallback(
    (id: string) => {
      if (props.disabled) return;
      if (props.inline) apply(id, { provider: inspectedProvider ?? accounts[0]?.provider });
      else inspect(id);
    },
    [props.disabled, props.inline, apply, inspectedProvider, accounts, inspect],
  );
  const { onClose } = props;
  const manage = useCallback(() => {
    const account = accounts.find((item) => item.provider === inspectedProvider) ?? accounts[0];
    if (!serverId || !account) return;
    onClose();
    useProviderSettingsStore
      .getState()
      .open({ serverId, provider: account.provider, tab: "profiles" });
  }, [accounts, inspectedProvider, serverId, onClose]);
  const retry = useCallback(() => {
    const account = accounts.find((item) => item.provider === inspectedProvider) ?? accounts[0];
    void refresh(account ? [account.provider] : undefined).catch(() => undefined);
  }, [accounts, inspectedProvider, refresh]);
  const renderRail = useCallback(
    (row: AgentProfilePickerRow, options?: { stacked?: boolean }) =>
      options?.stacked ? (
        <PresetUsageCorner
          view={view}
          now={props.now}
          localStatus={
            row.localEndpoint
              ? (formatLocalEndpointSummary(row.localEndpoint, props.now) ?? "Local endpoint")
              : undefined
          }
          providerId={row.provider}
          model={row.modelId}
        />
      ) : (
        <PresetUsageRail
          view={view}
          showConnectionActions={false}
          showResetControl={false}
          now={props.now}
          localStatus={
            row.localEndpoint
              ? `${formatLocalEndpointSummary(row.localEndpoint, props.now)?.replace(
                  "Local endpoint",
                  "Local",
                )} · ${formatWorkerActivity(
                  view.kind === "ready" ? view.payload.workerActivity : undefined,
                  row.provider,
                  props.now,
                )
                  .replace("running provider workers", "workers running")
                  .replace("running provider worker", "worker running")}`
              : undefined
          }
          serverId={serverId}
          providerId={row.provider}
          name={row.name}
          model={row.modelId}
        />
      ),
    [view, serverId, props.now],
  );
  const renderBadge = useCallback(
    (row: AgentProfilePickerRow) =>
      row.localEndpoint ? null : (
        <AccountUsageBadge
          view={view}
          providerId={row.provider}
          now={props.now}
          compact={props.inline}
        />
      ),
    [view, props.now, props.inline],
  );
  const isAccountLoading = useCallback(
    (row: AgentProfilePickerRow) =>
      !row.localEndpoint &&
      (view.kind === "loading" ||
        (view.kind === "ready" && view.isRefreshing) ||
        resetLoadingProviders.has(row.provider)),
    [view, resetLoadingProviders],
  );
  const renderAccountDetails = useCallback(
    (row: AgentProfilePickerRow) => (
      <AccountUsageDetails
        view={view}
        providerId={row.provider}
        now={props.now}
        serverId={serverId}
        name={row.name}
        localStatus={
          row.localEndpoint
            ? (formatLocalEndpointSummary(row.localEndpoint, props.now) ?? "Local endpoint")
            : undefined
        }
      />
    ),
    [view, props.now, serverId],
  );
  let availabilityError = error;
  if (!connected) availabilityError = t("agentControls.offline");
  else if (!isSupported && !isLoading)
    availabilityError = "This environment does not support profiles";
  return (
    <AccountPresetMenu
      inline={props.inline}
      serverId={serverId}
      activeAgentId={props.profiles.activeAgentId}
      environments={environments}
      onEnvironment={selectEnvironment}
      accounts={accounts}
      defaultProviders={defaultProviders}
      onAccountDefaults={props.profiles.applyAccountDefaults ? applyOwnDefaults : undefined}
      definitions={definitions ?? []}
      entries={entries}
      activeProfileId={props.activeProfileId}
      activeServerId={props.serverId}
      inspectedId={inspectedId}
      inspectedProvider={inspectedProvider}
      onAccount={inspectAccount}
      compact={props.compact}
      disabled={props.disabled || !connected}
      loading={isPresetListLoading(
        isLoading,
        definitions === null,
        accounts.length,
        areProvidersDetecting(entries),
      )}
      error={availabilityError}
      currentProvider={sameEnvironment ? props.currentProvider : undefined}
      accountNote={onlyHere(sameEnvironment, props.accountNote)}
      currentModel={sameEnvironment ? props.currentModel : undefined}
      currentThinkingOptionId={sameEnvironment ? props.currentThinkingOptionId : undefined}
      onInspect={inspectProfile}
      onApply={apply}
      onManage={manage}
      onSaveOwnSettings={props.onSaveOwnSettings}
      onRetry={retry}
      retrying={isRefreshing}
      renderRail={renderRail}
      renderBadge={renderBadge}
      renderAccountDetails={renderAccountDetails}
      isAccountLoading={isAccountLoading}
    />
  );
}

function isPresetListLoading(
  initialLoading: boolean,
  profilesLoading: boolean,
  accountCount: number,
  detecting: boolean,
): boolean {
  return initialLoading || profilesLoading || (accountCount === 0 && detecting);
}

/** A value about the draft's own environment, hidden while another environment is inspected. */
function onlyHere<T>(sameEnvironment: boolean, value: T | undefined): T | undefined {
  return sameEnvironment ? value : undefined;
}
