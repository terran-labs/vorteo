import type { ReactElement } from "react";
import { Text, View } from "react-native";
import { useTranslation } from "react-i18next";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import { CircleAlert, Hourglass } from "lucide-react-native";
import { StatusRing } from "@/components/status-ring";
import { MARK_HINT_DELAY_MS, type MarkExplanation } from "@/components/ui/mark-hint";
import { Tooltip, TooltipContent, TooltipText, TooltipTrigger } from "@/components/ui/tooltip";
import { useInsideWorkspaceHoverCard } from "@/components/workspace-hover-card-scope";
import type { Theme } from "@/styles/theme";
import {
  agentStateWord,
  statusKeyEntries,
  type SidebarStatusKeyState,
} from "@/utils/sidebar-agent-state";
import { getStatusDotColor } from "@/utils/status-dot-color";
import { STATUS_INDICATOR_ALERT_SIZE } from "@/utils/status-indicator-geometry";

const ThemedCircleAlert = withUnistyles(CircleAlert);
const ThemedHourglass = withUnistyles(Hourglass);
const needsInputMapping = (theme: Theme) => ({
  color: theme.colors.popover,
  fill: getStatusDotColor({ theme, bucket: "needs_input" }) ?? undefined,
});
const mutedMapping = (theme: Theme) => ({ color: theme.colors.foregroundMuted });

/** Each state's mark as a sidebar row draws it, at the key's size. */
function KeyMark({ state }: { state: SidebarStatusKeyState }) {
  if (state === "needs_input") {
    return <ThemedCircleAlert size={STATUS_INDICATOR_ALERT_SIZE} uniProps={needsInputMapping} />;
  }
  if (state === "running") {
    return (
      <View style={styles.ring}>
        <StatusRing variant="task" tempo="calm" />
      </View>
    );
  }
  if (state === "waiting") return <ThemedHourglass size={10} uniProps={mutedMapping} />;
  if (state === "failed") return <View style={[styles.dot, styles.failed]} />;
  if (state === "attention") return <View style={[styles.dot, styles.attention]} />;
  return <View style={[styles.dot, styles.quiet]} />;
}

/**
 * The key to the sidebar's status marks, shown under a status mark's own explanation: every
 * state a row can be in, with the one being pointed at picked out. It puts the legend where the
 * question arises, so no mark has to be learned from memory.
 */
export function StatusKey({ current }: { current: SidebarStatusKeyState }) {
  const { t } = useTranslation();
  return (
    <View style={styles.key} testID="sidebar-status-key">
      {statusKeyEntries(current).map((entry) => (
        <View
          key={entry.state}
          style={styles.entry}
          testID={`sidebar-status-key-${entry.state}`}
          aria-current={entry.current ? "true" : undefined}
        >
          <View style={[styles.mark, !entry.current && styles.otherMark]}>
            <KeyMark state={entry.state} />
          </View>
          <Text style={[styles.label, entry.current && styles.currentLabel]}>
            {agentStateWord(entry.state, t)}
          </Text>
        </View>
      ))}
    </View>
  );
}

/**
 * Explains a status mark on hover: the status's name, one line about it, then the key. With
 * `asChild` the child must be a host view and becomes the hover target.
 */
export function StatusHint({
  state,
  label,
  description,
  asChild = false,
  children,
}: MarkExplanation & {
  state: SidebarStatusKeyState;
  asChild?: boolean;
  children: ReactElement;
}) {
  const insideHoverCard = useInsideWorkspaceHoverCard();
  if (insideHoverCard) return asChild ? children : <View>{children}</View>;
  return (
    <Tooltip delayDuration={MARK_HINT_DELAY_MS}>
      <TooltipTrigger asChild passive>
        {asChild ? children : <View>{children}</View>}
      </TooltipTrigger>
      <TooltipContent>
        <TooltipText label={label} description={description} />
        <StatusKey current={state} />
      </TooltipContent>
    </Tooltip>
  );
}

const styles = StyleSheet.create((theme) => ({
  key: {
    flexDirection: "row",
    flexWrap: "wrap",
    rowGap: theme.spacing[1],
    marginTop: theme.spacing[2],
    paddingTop: theme.spacing[2],
    borderTopWidth: theme.borderWidth[1],
    borderTopColor: theme.colors.border,
    minWidth: 232,
  },
  entry: {
    width: "50%",
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[2],
  },
  mark: { width: 14, height: 14, alignItems: "center", justifyContent: "center" },
  otherMark: { opacity: 0.75 },
  ring: { transform: [{ scale: 0.8 }] },
  dot: { width: 6, height: 6, borderRadius: theme.borderRadius.full },
  failed: { backgroundColor: getStatusDotColor({ theme, bucket: "failed" }) ?? undefined },
  attention: { backgroundColor: getStatusDotColor({ theme, bucket: "attention" }) ?? undefined },
  quiet: { backgroundColor: theme.colors.foregroundExtraMuted, opacity: 0.3 },
  label: {
    flexShrink: 1,
    color: theme.colors.foregroundExtraMuted,
    fontFamily: theme.fontFamily.ui,
    fontSize: theme.fontSize.sm,
  },
  currentLabel: { color: theme.colors.foreground, fontWeight: theme.fontWeight.semibold },
}));
