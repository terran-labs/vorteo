import { useCallback, useState } from "react";
import {
  SettingsCard,
  SettingsSection,
  SettingsSelect,
  SettingsSwitch,
} from "@/components/settings";
import { useAppSettings } from "@/hooks/use-settings";
import { isConnectionError, toErrorMessage } from "@/utils/error-messages";
import { useReportActionError } from "@/hooks/use-action-error";
import { useFormPreferences } from "@/hooks/use-form-preferences";
import type { NewThreadProvider } from "@/create-agent-preferences/preferences";

const NEW_THREAD_PROVIDER_OPTIONS: { value: NewThreadProvider; label: string }[] = [
  { value: "overall", label: "Last used overall" },
  { value: "subscription", label: "Last used subscription" },
];

/**
 * Where new threads open (overall vs subscription-only to skip pay-per-use gateways).
 * Lives under AI › Accounts alongside Rollover & Spending.
 */
export function NewThreadProviderSection() {
  const [problem, setProblem] = useState<string | null>(null);
  const { preferences, updatePreferences } = useFormPreferences();
  const changeNewThreadProvider = useCallback(
    (newThreadProvider: NewThreadProvider) => {
      setProblem(null);
      updatePreferences((current) => ({ ...current, newThreadProvider })).catch((error) =>
        setProblem(toErrorMessage(error)),
      );
    },
    [updatePreferences],
  );
  return (
    <SettingsSection title="New threads" status={problem}>
      <SettingsCard>
        <SettingsSelect
          label="New threads open on"
          hint="A model gateway is paid per use. Choose Last used subscription to skip it when opening new threads."
          value={preferences.newThreadProvider ?? "overall"}
          options={NEW_THREAD_PROVIDER_OPTIONS}
          onValueChange={changeNewThreadProvider}
        />
      </SettingsCard>
    </SettingsSection>
  );
}

/**
 * Workspace defaults under Work › Projects.
 *
 * KNOWN-LIMITATION(workspace-default-environment-retired): "Default environment" is retired
 * because primary sessions always live on Home. Any stored `workspaceDefaults.environment`
 * value is left untouched on disk, so an older build still reads it.
 *
 * No default account: a new thread follows the account order and "New threads open on".
 * A stored one stays untouched for older builds; KNOWN-LIMITATION(workspace-default-account-ignored)
 * is at the draft's read in agent-controls.
 * No default profile per account either: an account starts on the library's default profile, or
 * the first that fits. Stored ones stay untouched; KNOWN-LIMITATION(account-default-profiles-ignored)
 * is at providerDefaultProfile in agent-controls.
 */
export function WorkspaceDefaultsSection() {
  const { settings, updateSettings } = useAppSettings();
  const [pending, setPending] = useState(false);
  // A refused save shows in the section header, next to the choices, rather than a toast.
  const [problem, setProblem] = useState<string | null>(null);
  const reportActionError = useReportActionError();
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
    <SettingsSection title="Thread defaults" status={problem}>
      <SettingsCard>
        <SettingsSwitch
          label="Suggest an existing thread"
          hint="Compare unsent drafts with existing work. A compatible metadata model can receive draft text, project names, thread titles, labels and recent activity. Otherwise, matching stays local."
          value={settings.suggestRelatedWorkspaces}
          onValueChange={changeSuggestRelated}
          disabled={pending}
          testID="settings-suggest-related-workspaces"
        />
      </SettingsCard>
    </SettingsSection>
  );
}
