import type { AgentQuestion } from "@getpaseo/protocol/agent-questions";
import { useCallback, useMemo } from "react";
import { Text, View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { useShallow } from "zustand/shallow";
import { Button } from "@/components/ui/button";
import { isNative, isWeb } from "@/constants/platform";
import {
  canResend,
  unsavedAnswerKey,
  useHeldAnswerStore,
  type AnswerInput,
  type HeldAnswer,
  type UnsavedAnswer,
} from "./held-answers";

/** The threads a view covers; without one it covers every thread on every host. */
export interface AnswerScope {
  serverId: string;
  agentIds: readonly string[];
}

export function useAnswersOnTheirWay(scope?: AnswerScope): HeldAnswer[] {
  return useHeldAnswerStore(
    useShallow((state) =>
      [...state.held.values()].filter(
        (entry) =>
          entry.confirmedAt === null &&
          (!scope || (entry.serverId === scope.serverId && scope.agentIds.includes(entry.agentId))),
      ),
    ),
  );
}

/** Whether this answered question is still waiting for the Host to confirm it. */
export function useIsAnswerOnItsWay(question: AgentQuestion): boolean {
  return useHeldAnswerStore((state) => {
    for (const entry of state.held.values()) {
      if (entry.shown === question) return entry.confirmedAt === null;
    }
    return false;
  });
}

/** One quiet line per answer the Host has not confirmed, under the questions still waiting. */
export function AnswersOnTheirWay({ scope }: { scope?: AnswerScope }) {
  const entries = useAnswersOnTheirWay(scope);
  if (entries.length === 0) return null;
  return (
    <View style={styles.list} accessibilityLiveRegion="polite" testID="open-questions-sending">
      {entries.map((entry) => (
        <View
          key={`${entry.serverId}:${entry.agentId}:${entry.questionId}`}
          style={styles.row}
          testID={`open-question-sending-${entry.questionId}`}
        >
          <Text style={styles.question} numberOfLines={1}>
            {entry.open.question}
          </Text>
          <Text style={styles.answer} numberOfLines={1}>
            {entry.shown ? `${entry.shown.answer} · Sending…` : "Deleting…"}
          </Text>
        </View>
      ))}
    </View>
  );
}

function unsavedMessage({ input, refused, reason }: UnsavedAnswer): string {
  const what = input ? `Your answer “${input.answer}”` : "Deleting this question";
  if (refused) return `${what} ${input ? "was not saved" : "did not work"}. ${reason}`;
  return `${what} was not confirmed, so treat it as not saved. ${reason}`;
}

/** Says an answer was not saved, with the answer itself, and offers to send it again. */
export function UnsavedAnswerNotice({
  serverId,
  question,
  disabled = false,
  onRetryAnswer,
  onRetryDelete,
  testIDPrefix = "open-question",
}: {
  serverId?: string;
  question: AgentQuestion;
  disabled?: boolean;
  onRetryAnswer?: (input: AnswerInput) => void;
  onRetryDelete?: (questionId: string) => void;
  testIDPrefix?: string;
}) {
  const key = useMemo(() => unsavedAnswerKey(serverId, question), [question, serverId]);
  const unsaved = useHeldAnswerStore((state) => state.unsaved.get(key));
  const retry = useCallback(() => {
    if (unsaved?.input) onRetryAnswer?.(unsaved.input);
    else onRetryDelete?.(question.id);
  }, [onRetryAnswer, onRetryDelete, question.id, unsaved]);
  // A reply that came too late can still have saved the answer.
  if (!unsaved || (question.status === "answered" && question.answer === unsaved.input?.answer)) {
    return null;
  }
  const canRetry = canResend(question, unsaved) && Boolean(onRetryAnswer);
  return (
    <View style={styles.notice} testID={`${testIDPrefix}-unsaved-${question.id}`}>
      <Text selectable={isNative || undefined} style={styles.noticeText} accessibilityRole="alert">
        {unsavedMessage(unsaved)}
      </Text>
      {canRetry ? (
        <Button
          variant="secondary"
          size="md"
          disabled={disabled}
          onPress={retry}
          testID={`${testIDPrefix}-retry-${question.id}`}
        >
          Retry
        </Button>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  list: { gap: theme.spacing[1], paddingVertical: theme.spacing[2] },
  row: { paddingHorizontal: theme.spacing[3] },
  question: { color: theme.colors.foregroundMuted, fontSize: theme.fontSize.base },
  answer: { color: theme.colors.foregroundExtraMuted, fontSize: theme.fontSize.base },
  notice: {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    gap: theme.spacing[2],
  },
  noticeText: {
    flexShrink: 1,
    color: theme.colors.foreground,
    fontSize: theme.fontSize.base,
    ...(isWeb ? { userSelect: "text" as const } : {}),
  },
}));
