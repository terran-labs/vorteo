import type { AgentQuestion } from "@getpaseo/protocol/agent-questions";
import { useCallback, useMemo } from "react";
import { Text, View } from "react-native";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import { useShallow } from "zustand/shallow";
import { Button } from "@/components/ui/button";
import { LoadingSpinner } from "@/components/ui/loading-spinner";
import { isNative, isWeb } from "@/constants/platform";
import { hostSupportsFeature } from "@/runtime/host-features";
import { useSessionStore } from "@/stores/session-store";
import type { Theme } from "@/styles/theme";
import {
  canResend,
  unsavedAnswerKey,
  unsavedMessage,
  useHeldAnswerStore,
  type AnswerInput,
  type HeldAnswer,
} from "./held-answers";
import { useIsLongWait } from "./long-wait";
import { answerWhereabouts } from "./model";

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

/** An answer given this long ago stands out while its thread is not running. */
const HELD_ANSWER_MS = 15 * 60_000;

interface AnswerWhereaboutsView {
  text: string | null;
  /** The answer was given 15 minutes ago or more and its thread is not running. */
  stuck: boolean;
  /** The Host itself says where answers are, rather than only recording a delivery. */
  reported: boolean;
}

/** Null until the Host's details load; see `answerWhereabouts`. */
function useMarksWaitingAnswers(serverId: string | undefined): boolean | null {
  return useSessionStore((state) => {
    const info = state.sessions[serverId ?? ""]?.serverInfo;
    return info ? hostSupportsFeature(info, "agentQuestionDelivery") : null;
  });
}

/** How many of these answers the Host says a stopped thread is keeping waiting. */
export function useHeldAnswerCount(
  serverId: string | undefined,
  answered: readonly AgentQuestion[],
): number {
  const marksWaiting = useMarksWaitingAnswers(serverId);
  return answered.filter((question) => answerWhereabouts(question, marksWaiting)?.heldSince).length;
}

/** Where a saved answer is, once it is no longer on its way to the Host. */
export function useAnswerWhereabouts(
  serverId: string | undefined,
  question: AgentQuestion,
): AnswerWhereaboutsView {
  const marksWaiting = useMarksWaitingAnswers(serverId);
  const whereabouts = answerWhereabouts(question, marksWaiting);
  const stuck = useIsLongWait(whereabouts?.heldSince, HELD_ANSWER_MS);
  return { text: whereabouts?.text ?? null, stuck, reported: marksWaiting === true };
}

/** Goes inside the text of an answered question's details line, or on a line of its own. */
export function AnswerWhereaboutsNote({
  text,
  stuck,
  separator = " · ",
}: Pick<AnswerWhereaboutsView, "text" | "stuck"> & { separator?: string }) {
  if (!text) return null;
  return <Text style={stuck && styles.stuck}>{`${separator}${text}`}</Text>;
}

const ThemedSpinner = withUnistyles(LoadingSpinner);
const accentSpinnerColor = (theme: Theme) => ({ color: theme.colors.accent });
const mutedSpinnerColor = (theme: Theme) => ({ color: theme.colors.foregroundMuted });

/** Compact decorative animated spinner shown beside an in-flight status label. */
export function AnswerProgressSpinner({
  size = 12,
  accent = false,
}: {
  size?: number;
  accent?: boolean;
}) {
  return (
    <View
      accessible={false}
      aria-hidden
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
    >
      <ThemedSpinner
        size={size}
        prominent
        uniProps={accent ? accentSpinnerColor : mutedSpinnerColor}
      />
    </View>
  );
}

/** One line per answer the Host has not confirmed, with an animated spinner while in flight. */
export function AnswersOnTheirWay({
  scope,
  centered = false,
}: {
  scope?: AnswerScope;
  /** Renders as calm centered status cards inside an otherwise empty workspace. */
  centered?: boolean;
}) {
  const entries = useAnswersOnTheirWay(scope);
  if (entries.length === 0) return null;
  return (
    <View
      style={[styles.list, centered && styles.listCentered]}
      accessibilityLiveRegion="polite"
      testID="open-questions-sending"
    >
      {entries.map((entry) => {
        const status = progressLabel(entry);
        return (
          <View
            key={`${entry.serverId}:${entry.agentId}:${entry.questionId}`}
            style={[styles.row, centered && styles.rowCentered]}
            testID={`open-question-sending-${entry.questionId}`}
          >
            <View style={styles.spinnerSlot}>
              <AnswerProgressSpinner size={15} accent />
            </View>
            <View style={styles.rowText}>
              <Text style={styles.question} numberOfLines={1}>
                {entry.open.question}
              </Text>
              <Text style={styles.answer} numberOfLines={1}>
                {[status, entry.shown?.answer].filter(Boolean).join(" · ")}
              </Text>
            </View>
          </View>
        );
      })}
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
  list: { gap: theme.spacing[1.5], paddingVertical: theme.spacing[2] },
  listCentered: {
    width: "100%",
    maxWidth: 440,
    paddingTop: theme.spacing[2],
    paddingBottom: 0,
  },
  row: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[3],
    paddingHorizontal: theme.spacing[3],
    paddingVertical: theme.spacing[1.5],
  },
  rowCentered: {
    backgroundColor: theme.colors.surface1,
    borderRadius: theme.borderRadius.lg,
    borderWidth: 1,
    borderColor: theme.appearance ? "transparent" : theme.colors.controlBorder,
    paddingHorizontal: theme.spacing[3.5],
    paddingVertical: theme.spacing[2],
  },
  spinnerSlot: {
    width: 18,
    alignItems: "center",
    justifyContent: "center",
    flexShrink: 0,
  },
  rowText: { flex: 1, minWidth: 0, gap: 2 },
  question: { color: theme.colors.foregroundMuted, fontSize: theme.fontSize.base },
  answer: { color: theme.colors.foregroundExtraMuted, fontSize: theme.fontSize.base },
  notice: {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    gap: theme.spacing[2],
  },
  // The docked themes keep their quiet line, as they do for a question's age.
  stuck: theme.docked ? {} : { color: theme.colors.statusWarning },
  noticeText: {
    flexShrink: 1,
    color: theme.colors.foreground,
    fontSize: theme.fontSize.base,
    ...(isWeb ? { userSelect: "text" as const } : {}),
  },
}));
