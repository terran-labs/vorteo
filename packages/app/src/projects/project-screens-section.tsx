import { useCallback, useState } from "react";
import { SettingsCard, SettingsSection, SettingsSwitch } from "@/components/settings";
import { useAppSettings } from "@/hooks/use-settings";
import { toErrorMessage } from "@/utils/error-messages";

/**
 * The one switch behind which the screens that name projects wait: the Projects list here, the
 * project choice in New thread, and project grouping and filtering in the sidebar. Off by default.
 * Turning it on changes nothing that is stored; it only shows those screens again on this device.
 */
export function ProjectScreensSection() {
  const { settings, updateSettings } = useAppSettings();
  const [problem, setProblem] = useState<string | null>(null);
  const change = useCallback(
    (value: boolean) => {
      setProblem(null);
      updateSettings({ showProjectScreens: value }).catch((error) =>
        setProblem(toErrorMessage(error)),
      );
    },
    [updateSettings],
  );
  return (
    <SettingsSection title="Project screens" status={problem}>
      <SettingsCard>
        <SettingsSwitch
          label="Show project screens"
          hint="Folders now do what projects did. Turn this on to bring back the Projects list, the project choice in New thread, and project grouping in the sidebar on this device. Nothing stored changes either way."
          value={settings.showProjectScreens}
          onValueChange={change}
          testID="settings-show-project-screens"
        />
      </SettingsCard>
    </SettingsSection>
  );
}
