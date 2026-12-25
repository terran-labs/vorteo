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
  unsavedMessage,
  useHeldAnswerStore,
  type AnswerInput,
  type HeldAnswer,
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
          entry.state !== "saved" &&
          (!scope || (entry.serverId === scope.serverId && scope.agentIds.includes(entry.agentId))),
      ),
    ),
  );
}

function progressLabel({ shown, state }: HeldAnswer): string | null {
  if (state === "saved") return null;
  if (state === "checking") return "Not confirmed yet, checking…";
  return shown ? "Sending…" : "Deleting…";
}

/** Where this answer has got to; null once the Host has confirmed it. */
export function useAnswerProgress(question: AgentQuestion): string | null {
  return useHeldAnswerStore((state) => {
    for (const entry of state.held.values()) {
      if (entry.shown === question) return progressLabel(entry);
    }
    return null;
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
            {[entry.shown?.answer, progressLabel(entry)].filter(Boolean).join(" · ")}
          </Text>
        </View>
      ))}
    </View>
  );
}

/** Says an answer was not saved or confirmed, with the answer itself, and offers to send it again. */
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
  const what = unsaved.input ? `Your answer “${unsaved.input.answer}”` : "Deleting this question";
  return (
    <View style={styles.notice} testID={`${testIDPrefix}-unsaved-${question.id}`}>
      <Text selectable={isNative || undefined} style={styles.noticeText} accessibilityRole="alert">
        {unsavedMessage(what, unsaved)}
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
