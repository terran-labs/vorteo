import { useMutation } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { SettingsSwitch } from "@/components/settings";
import { useDaemonConfig } from "@/hooks/use-daemon-config";
import { useHostRuntimeIsConnected } from "@/runtime/host-runtime";

/** Host-wide and applied live: whether harmless commands in Bypass mode run without a prompt. */
export function BypassApprovalsCard({ serverId }: { serverId: string }) {
  const { t } = useTranslation();
  const isConnected = useHostRuntimeIsConnected(serverId);
  const { config, patchConfig } = useDaemonConfig(serverId);
  const { mutate, isPending, error } = useMutation({
    mutationFn: async (enabled: boolean) => {
      const updated = await patchConfig({ bypassApprovals: { enabled } });
      if (!updated) throw new Error(t("workspace.terminal.hostDisconnected"));
      return updated;
    },
  });
  // COMPAT(bypassApprovals): older daemons omit the key and cannot store the choice.
  if (!isConnected || !config?.bypassApprovals) return null;
  return (
    <SettingsSwitch
      label={t("settings.host.agents.bypassApprovals.title")}
      hint={t("settings.host.agents.bypassApprovals.hint")}
      value={config.bypassApprovals.enabled}
      disabled={isPending}
      onValueChange={mutate}
      error={error?.message}
      testID="host-page-bypass-approvals"
    />
  );
}
