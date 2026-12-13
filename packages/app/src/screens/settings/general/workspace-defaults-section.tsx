import { useCallback, useState } from "react";
import {
  SettingsCard,
  SettingsSection,
  SettingsSelect,
  SettingsSwitch,
} from "@/components/settings";
import { useAppSettings } from "@/hooks/use-settings";
import type { WorkspaceDefaults } from "@/hooks/use-settings/storage";
import { useHosts } from "@/runtime/host-runtime";
import {
  readExecutionInstallation,
  installationDefaultServerId,
} from "@/execution-installation/policy";
import { useDaemonConfig } from "@/hooks/use-daemon-config";
import { useProvidersSnapshot } from "@/hooks/use-providers-snapshot";
import { useAgentProfiles } from "@/agent-profiles/internal/use-agent-profiles";
import { installationProviderReference } from "@getpaseo/protocol/installation-settings";
import { resolveProviderType } from "@getpaseo/protocol/provider-preferences";
import { isConnectionError, toErrorMessage } from "@/utils/error-messages";
import { useReportActionError } from "@/hooks/use-action-error";

export function WorkspaceDefaultsSection() {
  const { settings, updateSettings } = useAppSettings();
  const defaults = settings.workspaceDefaults;
  const hosts = useHosts();
  const installation = readExecutionInstallation();
  const environments = installation
    ? installation.environments.map((environment) => ({
        value: environment.serverId,
        label: environment.kind === "host" ? "Host" : "Dev container",
      }))
    : hosts.map((host) => ({ value: host.serverId, label: host.label }));
  const serverId =
    defaults.environment ?? installationDefaultServerId(installation) ?? hosts[0]?.serverId ?? null;
  const { config } = useDaemonConfig(serverId);
  const { entries } = useProvidersSnapshot(serverId);
  const { profiles } = useAgentProfiles(serverId);
  const [pending, setPending] = useState(false);
  const providers = config?.providers ?? {};
  // Accounts that are not installed cannot start a workspace, so they get no default row.
  const accounts = (entries ?? [])
    .filter((entry) => entry.enabled && entry.status !== "unavailable")
    .map((entry) => ({
      value: installationProviderReference(entry.provider, providers),
      label: entry.label ?? entry.provider,
      provider: entry.provider,
    }));
  // A refused save shows in the section header, next to the choices, rather than a toast.
  const [problem, setProblem] = useState<string | null>(null);
  const reportActionError = useReportActionError();
  const save = useCallback(
    async (change: Partial<WorkspaceDefaults>) => {
      setPending(true);
      setProblem(null);
      try {
        await updateSettings((current) => ({
          workspaceDefaults: { ...current.workspaceDefaults, ...change },
        }));
        setPending(false);
      } catch (error) {
        const connectionLost = isConnectionError(error);
        if (connectionLost) reportActionError(error);
        else setProblem(toErrorMessage(error));
        setPending(false);
      }
    },
    [updateSettings, reportActionError],
  );
  const changeEnvironment = useCallback(
    (value: string) => void save({ environment: value || null }),
    [save],
  );
  const changeAccount = useCallback(
    (value: string) => void save({ account: value || null }),
    [save],
  );
  const changeSuggestRelated = useCallback(
    async (value: boolean) => {
      setPending(true);
      setProblem(null);
      try {
        await updateSettings(() => ({ suggestRelatedWorkspaces: value }));
      } catch (error) {
        if (isConnectionError(error)) reportActionError(error);
        else setProblem(toErrorMessage(error));
      } finally {
        setPending(false);
      }
    },
    [reportActionError, updateSettings],
  );
  return (
    <SettingsSection
      title="New workspace"
      status={problem}
      info="Choose the environment and account for new workspaces, and a default profile for each account. Explicit workspace selections take precedence."
    >
      <SettingsCard>
        <SettingsSelect
          label="Default environment"
          value={defaults.environment ?? ""}
          options={[{ value: "", label: "Automatic" }, ...environments]}
          onValueChange={changeEnvironment}
          disabled={pending}
        />
        <SettingsSelect
          label="Default account"
          value={defaults.account ?? ""}
          options={[{ value: "", label: "Automatic" }, ...accounts]}
          onValueChange={changeAccount}
          disabled={pending}
        />
        <SettingsSwitch
          label="Suggest an existing workspace"
          hint="Compare unsent drafts with existing work. A compatible metadata model can receive draft text, project names, workspace and chat titles, labels and recent activity. Otherwise, matching stays local."
          value={settings.suggestRelatedWorkspaces}
          onValueChange={changeSuggestRelated}
          disabled={pending}
          testID="settings-suggest-related-workspaces"
        />
        {accounts.map((account) => {
          const type = resolveProviderType(account.provider, providers);
          const choices = (profiles ?? [])
            .filter((profile) => profile.provider === type || profile.provider === account.provider)
            .map((profile) => ({ value: profile.id, label: profile.name }));
          return (
            <AccountProfileDefault
              key={account.value}
              account={account.value}
              label={account.label}
              choices={choices}
              defaults={defaults}
              save={save}
              disabled={pending}
            />
          );
        })}
      </SettingsCard>
    </SettingsSection>
  );
}

interface AccountProfileDefaultProps {
  account: string;
  label: string;
  choices: { value: string; label: string }[];
  defaults: WorkspaceDefaults;
  save: (change: Partial<WorkspaceDefaults>) => Promise<void>;
  disabled: boolean;
}
function AccountProfileDefault({
  account,
  label,
  choices,
  defaults,
  save,
  disabled,
}: AccountProfileDefaultProps) {
  const change = useCallback(
    (value: string) =>
      void save({
        profilesByAccount: { ...defaults.profilesByAccount, [account]: value },
      }),
    [save, defaults.profilesByAccount, account],
  );
  return (
    <SettingsSelect
      label={`${label} default profile`}
      value={defaults.profilesByAccount[account] ?? ""}
      options={[{ value: "", label: "Provider default" }, ...choices]}
      onValueChange={change}
      disabled={disabled}
    />
  );
}
