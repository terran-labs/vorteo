import { useCallback, useMemo, useState, type ReactElement } from "react";
import { Text, View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { useTranslation } from "react-i18next";
import { AdaptiveModalSheet } from "@/components/adaptive-modal-sheet";
import { ActionFooter, ActionFooterLeading } from "@/components/ui/action-footer";
import { Bullet, BulletList } from "@/components/ui/bullet-list";
import { Button } from "@/components/ui/button";
import { useToast } from "@/contexts/toast-context";
import { useSessionStore } from "@/stores/session-store";
import { toErrorMessage } from "@/utils/error-messages";
import { BYPASS_MODE, DELETE_CHECK_OFF_ENTRY, withDeleteCheckEntry } from "./delete-check-entry";
import type { AgentModeControlValue } from "./mode-control";

/**
 * Adds "Bypass, no delete check" after Bypass in a live thread's modes, when its host offers it.
 * Choosing it asks once; choosing ordinary Bypass turns the check on again. Neither is saved as
 * the mode for new threads.
 */
export function useDeleteCheckEntry(
  serverId: string,
  agentId: string,
  control: AgentModeControlValue | null,
): { control: AgentModeControlValue | null; sheet: ReactElement | null } {
  const { t } = useTranslation();
  const toast = useToast();
  const [confirming, setConfirming] = useState(false);
  const client = useSessionStore((state) => state.sessions[serverId]?.client ?? null);
  const supported = useSessionStore(
    (state) => state.sessions[serverId]?.serverInfo?.features?.agentDeleteCheck === true,
  );
  const off = useSessionStore(
    (state) => state.sessions[serverId]?.agents?.get(agentId)?.deleteCheckOff === true,
  );
  // A thread shown before its host has answered still shows that its check is off.
  const offered =
    (supported || off) && Boolean(control?.modeOptions.some(({ id }) => id === BYPASS_MODE));
  const close = useCallback(() => setConfirming(false), []);
  const turnOff = useCallback(async () => {
    if (!client) throw new Error(t("agentControls.deleteCheck.disconnected"));
    await client.setAgentDeleteCheck(agentId, true);
  }, [agentId, client, t]);
  const select = useCallback(
    (modeId: string) => {
      if (modeId === DELETE_CHECK_OFF_ENTRY) {
        if (!off) setConfirming(true);
      } else if (off && modeId === BYPASS_MODE) {
        client
          ?.setAgentDeleteCheck(agentId, false)
          .catch((error: unknown) => toast.error(toErrorMessage(error)));
      } else control?.onSelectMode(modeId);
    },
    [agentId, client, control, off, toast],
  );
  const value = useMemo(
    () =>
      control && offered
        ? {
            ...control,
            modeOptions: withDeleteCheckEntry(control.modeOptions, {
              bypass: t("agentControls.deleteCheck.bypass"),
              label: t("agentControls.deleteCheck.label"),
              description: t("agentControls.deleteCheck.description"),
            }),
            selectedModeId: off ? DELETE_CHECK_OFF_ENTRY : control.selectedModeId,
            onSelectMode: select,
          }
        : control,
    [control, off, offered, select, t],
  );
  return {
    control: value,
    sheet: confirming ? <DeleteCheckOffSheet onConfirm={turnOff} onClose={close} /> : null,
  };
}

/** Asks once before the owner turns the check off for a thread. Closes only when it is off. */
export function DeleteCheckOffSheet({
  onConfirm,
  onClose,
}: {
  onConfirm: () => Promise<void>;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const [state, setState] = useState<{ pending: boolean; error: string | null }>({
    pending: false,
    error: null,
  });
  const header = useMemo(() => ({ title: t("agentControls.deleteCheck.confirm.title") }), [t]);
  const confirm = useCallback(() => {
    setState({ pending: true, error: null });
    onConfirm().then(onClose, (error: unknown) =>
      setState({ pending: false, error: toErrorMessage(error) }),
    );
  }, [onClose, onConfirm]);
  const footer = useMemo(
    () => (
      <ActionFooter>
        <ActionFooterLeading>
          <Button variant="secondary" size="sm" onPress={onClose} testID="delete-check-off-cancel">
            {t("common.actions.cancel")}
          </Button>
        </ActionFooterLeading>
        <Button
          variant="destructive"
          size="sm"
          onPress={confirm}
          disabled={state.pending}
          testID="delete-check-off-confirm"
        >
          {t("agentControls.deleteCheck.confirm.action")}
        </Button>
      </ActionFooter>
    ),
    [confirm, onClose, state.pending, t],
  );
  return (
    <AdaptiveModalSheet
      header={header}
      visible
      onClose={onClose}
      testID="delete-check-off"
      footer={footer}
    >
      <View style={styles.body}>
        <Text style={styles.lead}>{t("agentControls.deleteCheck.confirm.risk")}</Text>
        <BulletList>
          <Bullet>{t("agentControls.deleteCheck.confirm.questions")}</Bullet>
          <Bullet>{t("agentControls.deleteCheck.confirm.scope")}</Bullet>
          <Bullet>{t("agentControls.deleteCheck.confirm.until")}</Bullet>
        </BulletList>
        {state.error ? <Text style={styles.error}>{state.error}</Text> : null}
      </View>
    </AdaptiveModalSheet>
  );
}

const styles = StyleSheet.create((theme) => ({
  body: { gap: theme.spacing[3] },
  lead: { color: theme.colors.foreground, fontSize: theme.fontSize.base, lineHeight: 22 },
  error: { color: theme.colors.destructive, fontSize: theme.fontSize.base },
}));
