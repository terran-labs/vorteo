import { useMutation } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { SettingsSwitch } from "@/components/settings";
import { useDaemonConfig } from "@/hooks/use-daemon-config";
import { useHostRuntimeIsConnected } from "@/runtime/host-runtime";

/** Host-wide and applied live: whether questions an agent only types reach Open questions. */
export function TypedQuestionsCard({ serverId }: { serverId: string }) {
  const { t } = useTranslation();
  const isConnected = useHostRuntimeIsConnected(serverId);
  const { config, patchConfig } = useDaemonConfig(serverId);
  const { mutate, isPending, error } = useMutation({
    mutationFn: async (enabled: boolean) => {
      const updated = await patchConfig({ questionExtraction: { enabled } });
      if (!updated) throw new Error(t("workspace.terminal.hostDisconnected"));
      return updated;
    },
  });
  // COMPAT(questionExtraction): older daemons omit the key and cannot store the choice.
  if (!isConnected || !config?.questionExtraction) return null;
  return (
    <SettingsSwitch
      label={t("settings.host.agents.typedQuestions.title")}
      hint={t("settings.host.agents.typedQuestions.hint")}
      value={config.questionExtraction.enabled}
      disabled={isPending}
      onValueChange={mutate}
      error={error?.message}
      testID="host-page-typed-questions"
    />
  );
}
