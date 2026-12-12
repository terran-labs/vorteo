import { useCallback, useState } from "react";
import { Text, View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { useSessionStore } from "@/stores/session-store";

interface RecordedContextOfferProps {
  serverId: string;
  agentId: string;
  switchId: string;
}

/**
 * Under a switch that carried the conversation, while the host reports that a turn failed on it
 * before any turn completed. The owner may then continue in a new session from recorded context.
 * Nothing is sent again; the host refuses the request once the offer no longer holds.
 */
export function RecordedContextOffer({ serverId, agentId, switchId }: RecordedContextOfferProps) {
  const { t } = useTranslation();
  const offered = useSessionStore(
    (state) => state.sessions[serverId]?.agents.get(agentId)?.failedCarrySwitchId === switchId,
  );
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const start = useCallback(async () => {
    const session = useSessionStore.getState().sessions[serverId];
    const agent = session?.agents.get(agentId);
    if (!session?.client || !agent) return;
    setBusy(true);
    setError(null);
    try {
      await session.client.switchAgentProfile(agentId, {
        provider: agent.provider,
        profileId: agent.profile?.id,
        model: agent.model,
        thinkingOptionId: agent.thinkingOptionId,
        recordedContext: true,
        expectedSwitchId: switchId,
      });
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(false);
    }
  }, [serverId, agentId, switchId]);
  if (!offered) return null;
  return (
    <View style={styles.offer}>
      <Text style={styles.message}>
        {error ?? t("message.profileSwitch.recordedContext.message")}
      </Text>
      <Button
        variant="outline"
        size="md"
        loading={busy}
        onPress={start}
        style={styles.action}
        testID="continue-with-recorded-context"
      >
        {t("message.profileSwitch.recordedContext.action")}
      </Button>
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  offer: { gap: theme.spacing[2], paddingTop: theme.spacing[3] },
  message: {
    fontFamily: theme.fontFamily.ui,
    fontSize: theme.fontSize.sm,
    color: theme.colors.foregroundMuted,
  },
  action: { alignSelf: "flex-start" },
}));
