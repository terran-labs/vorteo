import { MessageCircleQuestion } from "lucide-react-native";
import { Text, View } from "react-native";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import { useIsDockedChrome } from "@/appearance/shape";
import { usePendingArchiveAgentIds } from "@/hooks/use-archive-agent";
import { useSessionStore } from "@/stores/session-store";
import { recordedWorkspaceAgents } from "@/utils/workspace-agent-membership";
import type { Theme } from "@/styles/theme";
import { earlierWait, oldestOwnerWait, useIsLongWait } from "./long-wait";
import { workspaceOpenQuestionCount } from "./model";

export function openQuestionsLabel(count: number, longWait: boolean): string {
  const questions = `${count} open ${count === 1 ? "question" : "questions"} for you`;
  return longWait ? `${questions}, waiting over 30 minutes` : questions;
}

const QuestionIcon = withUnistyles(MessageCircleQuestion);
const iconColor = (theme: Theme) => ({ color: theme.colors.statusWarning });
const iconColorOnFill = (theme: Theme) => ({ color: theme.colors.surfaceSidebar });

export function useWorkspaceOpenQuestionCount(serverId: string, workspaceId: string): number {
  const pending = usePendingArchiveAgentIds(serverId);
  return useSessionStore((state) => {
    const session = state.sessions[serverId];
    if (!session?.serverInfo?.features?.agentQuestions) return 0;
    return workspaceOpenQuestionCount(
      recordedWorkspaceAgents(session.agents, workspaceId),
      workspaceId,
      pending,
    );
  });
}

/** Since when the oldest question that `useWorkspaceOpenQuestionCount` counts has waited. */
export function useWorkspaceOldestQuestion(serverId: string, workspaceId: string): string | null {
  const pending = usePendingArchiveAgentIds(serverId);
  return useSessionStore((state) => {
    const session = state.sessions[serverId];
    if (!session?.serverInfo?.features?.agentQuestions) return null;
    let oldest: string | null = null;
    for (const agent of recordedWorkspaceAgents(session.agents, workspaceId)) {
      if (agent.workspaceId !== workspaceId || agent.archivedAt || pending.has(agent.id)) continue;
      oldest = earlierWait(oldest, oldestOwnerWait(agent.questions));
    }
    return oldest;
  });
}

/**
 * A warm, static marker: it stays until the owner answers, so it never pulses. Once the oldest
 * question has waited 30 minutes the standard themes fill it, so it stands out from a new one.
 */
export function OpenQuestionCountBadge({
  count,
  since,
  slim = false,
  testID,
}: {
  count: number;
  /** Since when the oldest question waits; without it the badge keeps its first look. */
  since?: string | null;
  /** Without padding above and below, for a thread line. */
  slim?: boolean;
  testID?: string;
}) {
  const docked = useIsDockedChrome();
  const filled = useIsLongWait(since) && !docked;
  if (!count) return null;
  return (
    <View
      style={[styles.badge, slim && styles.badgeSlim, filled && styles.badgeFilled]}
      testID={testID}
    >
      <QuestionIcon size={12} uniProps={filled ? iconColorOnFill : iconColor} />
      <Text
        style={[styles.text, filled && styles.textOnFill]}
        accessibilityLabel={openQuestionsLabel(count, filled)}
      >
        {count}
      </Text>
    </View>
  );
}

export function WorkspaceOpenQuestionCount({
  serverId,
  workspaceId,
}: {
  serverId: string;
  workspaceId: string;
}) {
  const count = useWorkspaceOpenQuestionCount(serverId, workspaceId);
  const since = useWorkspaceOldestQuestion(serverId, workspaceId);
  return (
    <OpenQuestionCountBadge
      count={count}
      since={since}
      testID={`workspace-open-questions-${serverId}-${workspaceId}`}
    />
  );
}

const styles = StyleSheet.create((theme) => ({
  badge: {
    flexDirection: "row",
    alignItems: "center",
    gap: 2,
    flexShrink: 0,
    paddingHorizontal: theme.spacing[1],
    paddingVertical: theme.spacing[0.5],
    borderRadius: theme.borderRadius.md,
    backgroundColor: theme.colors.statusWarningTint,
  },
  badgeSlim: { paddingVertical: 0 },
  badgeFilled: { backgroundColor: theme.colors.statusWarning },
  text: { color: theme.colors.statusWarning, fontSize: theme.fontSize.sm },
  textOnFill: { color: theme.colors.surfaceSidebar },
}));
