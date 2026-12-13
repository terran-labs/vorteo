import { ChevronDown, ChevronRight } from "lucide-react-native";
import { memo, useCallback, useMemo } from "react";
import { useTranslation } from "react-i18next";
import { Text, View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { Button } from "@/components/ui/button";
import { useHostFeature } from "@/runtime/host-features";
import { requestProfilePicker } from "./picker-request";
import { usageLimitLineLabel, type UsageLimitStopRun } from "@/usage-limit/model";

interface QuotaNoticeProps {
  /** The first stop's row id, which names its line. */
  hostId: string;
  /** The run of stops this line stands for; a lone stop when the presentation has none. */
  run?: UsageLimitStopRun;
  /** When the stop was recorded. */
  at: Date;
  /** Opens or closes the rows a repeated run folds. */
  onExpandedChange?: (hostId: string, expanded: boolean) => void;
  onSwitchAccount?: () => void;
}

/** Older hosts can switch accounts even when they cannot populate the active quota card. */
export function useLegacyQuotaRecovery(
  serverId: string,
  agentId: string,
): (() => void) | undefined {
  const canSwitch = useHostFeature(serverId, "agentProfileSwitch");
  const hasActiveQuotaCard = useHostFeature(serverId, "usageLimitResume");
  const switchAccount = useCallback(
    () => requestProfilePicker({ serverId, agentId }),
    [serverId, agentId],
  );
  if (canSwitch && !hasActiveQuotaCard) return switchAccount;
  return undefined;
}

/** Shows a run of stops in history, with account recovery on older hosts. */
export const QuotaNotice = memo(function QuotaNotice({
  hostId,
  run,
  at,
  onExpandedChange,
  onSwitchAccount,
}: QuotaNoticeProps) {
  const { t } = useTranslation();
  const label = usageLimitLineLabel(run ?? { count: 1, firstAt: at, lastAt: at }, {
    now: new Date(),
  });
  const expanded = run?.expanded === true;
  const opens = run !== undefined && run.count > 1 && onExpandedChange !== undefined;
  const toggle = useCallback(
    () => onExpandedChange?.(hostId, !expanded),
    [expanded, hostId, onExpandedChange],
  );
  const accessibilityState = useMemo(() => ({ expanded }), [expanded]);
  return (
    <View style={styles.container} testID="usage-limit-marker">
      <View style={styles.line} />
      {opens ? (
        <Button
          variant="ghost"
          size="md"
          leftIcon={expanded ? ChevronDown : ChevronRight}
          accessibilityLabel={label}
          accessibilityState={accessibilityState}
          onPress={toggle}
          style={styles.trigger}
          textStyle={styles.text}
          testID="usage-limit-marker-toggle"
        >
          {label}
        </Button>
      ) : (
        <Text style={styles.text}>{label}</Text>
      )}
      <View style={styles.line} />
      {onSwitchAccount ? (
        <Button variant="outline" size="sm" onPress={onSwitchAccount} testID="quota-switch-account">
          {t("message.profileSwitch.quota.action")}
        </Button>
      ) : null}
    </View>
  );
});

// Matches the compaction and account-switch markers, the conversation's other boundaries.
const styles = StyleSheet.create((theme) => ({
  container: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[2],
    paddingVertical: theme.spacing[3],
    paddingHorizontal: theme.spacing[4],
  },
  line: { flex: 1, height: 1, backgroundColor: theme.colors.border },
  trigger: { flexShrink: 1 },
  text: {
    flexShrink: 1,
    fontFamily: theme.fontFamily.ui,
    fontSize: theme.fontSize.sm,
    color: theme.colors.foregroundMuted,
  },
}));
