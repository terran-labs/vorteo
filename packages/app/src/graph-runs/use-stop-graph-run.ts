import { useCallback } from "react";
import { useTranslation } from "react-i18next";
import { useOptionalToast } from "@/contexts/toast-context";
import { getHostRuntimeStore } from "@/runtime/host-runtime";
import { confirmDialog } from "@/utils/confirm-dialog";
import { toErrorMessage } from "@/utils/error-messages";

/** Stops a run after the owner's yes, and says why when the host did not stop it. */
export function useStopGraphRun(input: {
  serverId: string;
  runId: string;
  name: string;
}): () => void {
  const { serverId, runId, name } = input;
  const { t } = useTranslation();
  const toast = useOptionalToast();
  return useCallback(() => {
    void (async () => {
      const confirmed = await confirmDialog({
        title: t("graphRuns.stop.title", { name }),
        message: t("graphRuns.stop.message"),
        confirmLabel: t("graphRuns.stop.confirm"),
        cancelLabel: t("graphRuns.stop.keep"),
        destructive: true,
      });
      if (!confirmed) return;
      try {
        const client = getHostRuntimeStore().getClient(serverId);
        if (!client) throw new Error(t("workspace.terminal.hostDisconnected"));
        const { accepted, error } = await client.stopGraphRun(runId);
        if (!accepted) throw new Error(error ?? t("graphRuns.stop.noReason"));
      } catch (error) {
        toast?.error(t("graphRuns.stop.failed", { reason: toErrorMessage(error) }));
      }
    })();
  }, [name, runId, serverId, t, toast]);
}
