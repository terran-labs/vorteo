import type { AgentQuestion } from "@getpaseo/protocol/agent-questions";
import {
  ArrowUpRight,
  ChevronDown,
  ChevronRight,
  MessageCircleQuestion,
} from "lucide-react-native";
import {
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
  type RefObject,
} from "react";
import { Text, View } from "react-native";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import { useShallow } from "zustand/shallow";
import { LinkedText } from "@/components/ui/linked-text";
import { PressHighlight } from "@/components/ui/press-highlight";
import { useIsCompactFormFactor } from "@/constants/layout";
import { isNative, isWeb } from "@/constants/platform";
import { usePanelStore } from "@/stores/panel-store";
import { useSessionStore } from "@/stores/session-store";
import { hoverStyle } from "@/styles/hover";
import type { Theme } from "@/styles/theme";
import type { TodoEntry } from "@/types/stream";
import { formatTimeAgo } from "@/utils/time";
import { AnsweredMediaStrip, AnsweredOptionMediaStrip } from "./answer-media-strip";
import {
  AnswerProgressSpinner,
  AnswerWhereaboutsNote,
  UnsavedAnswerNotice,
  useAnswerProgress,
  useAnswerWhereabouts,
} from "./answer-status";
import { TriageQuestionItem, useQuestionAnswer, useQuestionDismiss } from "./card";
import {
  openConversationTarget,
  useConversationHighlight,
  useConversationTargetStore,
} from "./conversation-target";
import { resolveQuestionForgeContext } from "./forge-references";
import {
  inlineVisibilityThreadKey,
  useInlineQuestionVisibilityStore,
  useTriageOverrideStore,
} from "./inline-visibility";
import { answeredMetaText, answeredRowSummary, isPostponed, supervisorAnswerLabel } from "./model";

const EMPTY_QUESTIONS: AgentQuestion[] = [];
const EMPTY_TASKS: TodoEntry[] = [];
const ThemedQuestionIcon = withUnistyles(MessageCircleQuestion);
const ThemedArrowUpRight = withUnistyles(ArrowUpRight);
const ThemedChevronDown = withUnistyles(ChevronDown);
const ThemedChevronRight = withUnistyles(ChevronRight);
const accentTextIcon = (theme: Theme) => ({ color: theme.colors.accentText });
const mutedIcon = (theme: Theme) => ({ color: theme.colors.foregroundMuted });

function formatInlineAnsweredSummary(question: AgentQuestion, relativeTime?: string): string {
  const base = answeredRowSummary(question, relativeTime);
  const mediaCount = question.answerMedia?.length ?? 0;
  if (mediaCount === 0) return base;
  const mediaLabel = mediaCount === 1 ? "1 image" : `${mediaCount} images`;
  return relativeTime
    ? base.replace(` · ${relativeTime}`, ` · ${mediaLabel} · ${relativeTime}`)
    : `${base} · ${mediaLabel}`;
}

/**
 * Tracks local expand/collapse state for an inline answered question and clears any stale
 * highlight as soon as an open question finishes (`open -> answered/withdrawn`).
 */
function useInlineAnsweredExpansion(
  serverId: string,
  agentId: string,
  questionId: string,
  question: AgentQuestion | null,
  highlighted: boolean,
) {
  const questionStatus = question?.status ?? null;
  const [expandedAnswered, setExpandedAnswered] = useState(false);
  const prevStatusRef = useRef<{ key: string; status: AgentQuestion["status"] } | null>(null);
  useEffect(() => {
    const key = `${serverId}\0${agentId}\0${questionId}`;
    if (!questionStatus) {
      prevStatusRef.current = null;
      return;
    }
    const previous = prevStatusRef.current;
    prevStatusRef.current = { key, status: questionStatus };
    if (
      previous &&
      previous.key === key &&
      previous.status === "open" &&
      questionStatus !== "open"
    ) {
      setExpandedAnswered(false);
      useConversationTargetStore.getState().clearQuestionHighlight(serverId, agentId, questionId);
    }
  }, [agentId, questionId, questionStatus, serverId]);
  const toggleAnswered = useCallback(() => {
    if (highlighted) {
      useConversationTargetStore.getState().clearQuestionHighlight(serverId, agentId, questionId);
      setExpandedAnswered(false);
      return;
    }
    setExpandedAnswered((value) => !value);
  }, [agentId, highlighted, questionId, serverId]);
  return { expandedAnswered, toggleAnswered };
}

const NOOP_NAVIGATE = () => undefined;

/** Opens the thread's question card and highlights the question the inline anchor points at. */
function focusThreadQuestionCard({
  serverId,
  agentId,
  question,
}: {
  serverId: string;
  agentId: string;
  question: AgentQuestion | null;
}) {
  if (!question) return;
  usePanelStore.getState().setSupportingCardExpanded("questions", true, "sidebar");
  openConversationTarget(
    {
      serverId,
      agentId,
      kind: "question",
      id: question.id,
      seq: question.askedSeq ?? null,
      epoch: question.askedEpoch ?? null,
      opensFullView: true,
    },
    NOOP_NAVIGATE,
  );
}

function useInlineQuestionViewportVisibility({
  containerRef,
  serverId,
  agentId,
  questionId,
  isTriage,
  readOnly,
  shouldObserveVisibility,
}: {
  containerRef: RefObject<View | null>;
  serverId: string;
  agentId: string;
  questionId: string;
  isTriage: boolean;
  readOnly: boolean;
  shouldObserveVisibility: boolean;
}) {
  useEffect(() => {
    if (isTriage && !readOnly) return;
    useTriageOverrideStore
      .getState()
      .close(inlineVisibilityThreadKey(serverId, agentId), questionId);
  }, [agentId, isTriage, questionId, readOnly, serverId]);

  useEffect(() => {
    if (!shouldObserveVisibility) return;
    const threadKey = inlineVisibilityThreadKey(serverId, agentId);
    const store = useInlineQuestionVisibilityStore.getState();
    const node =
      isWeb && typeof IntersectionObserver !== "undefined"
        ? (containerRef.current as unknown as Element | null)
        : null;
    if (!node || typeof node.getBoundingClientRect !== "function") {
      if (isTriage) {
        return () => {
          useTriageOverrideStore.getState().transferToDock(threadKey, questionId);
        };
      }
      store.setVisible(threadKey, questionId, true);
      return () => {
        useInlineQuestionVisibilityStore.getState().setVisible(threadKey, questionId, false);
      };
    }
    const observer = new IntersectionObserver(
      (entries) => {
        const entry = entries[0];
        useInlineQuestionVisibilityStore
          .getState()
          .setVisible(threadKey, questionId, Boolean(entry?.isIntersecting));
      },
      { threshold: 0.1 },
    );
    observer.observe(node);
    return () => {
      observer.disconnect();
      useInlineQuestionVisibilityStore.getState().setVisible(threadKey, questionId, false);
    };
  }, [agentId, containerRef, isTriage, questionId, serverId, shouldObserveVisibility]);
}

function classifyInlineQuestion(question: AgentQuestion | null): {
  isTriage: boolean;
  shouldObserveVisibility: boolean;
} {
  if (!question || question.status !== "open") {
    return { isTriage: false, shouldObserveVisibility: false };
  }
  const isTriage = question.audience === "supervisor";
  return { isTriage, shouldObserveVisibility: isTriage };
}

/**
 * Renders an Open Question inline in the conversation stream at the position where it was asked.
 * Open questions (and the question explicitly opened from the sidebar) render expanded with
 * interactive options and clickable preview media tiles; answered questions collapse cleanly
 * into a 1-2 line summary row unless expanded, keeping long threads fast.
 */
export const InlineTimelineQuestion = memo(function InlineTimelineQuestion({
  serverId,
  agentId,
  questionId,
  children,
}: {
  serverId: string;
  agentId: string;
  questionId: string;
  children?: ReactNode;
}) {
  const { question, tasks, readOnly, agent, workspaces } = useSessionStore(
    useShallow((state) => {
      const session = state.sessions[serverId];
      const current = session?.agentDetails.get(agentId) ?? session?.agents.get(agentId);
      const questions = current?.questions ?? EMPTY_QUESTIONS;
      const triageQuestions = current?.triageQuestions ?? EMPTY_QUESTIONS;
      return {
        question:
          questions.find((item) => item.id === questionId) ??
          triageQuestions.find((item) => item.id === questionId) ??
          null,
        tasks: current?.tasks ?? EMPTY_TASKS,
        readOnly: !current || current.archivedAt != null,
        agent: current,
        workspaces: session?.workspaces,
      };
    }),
  );
  const forgeContext = useMemo(
    () => resolveQuestionForgeContext(agent, workspaces),
    [agent, workspaces],
  );
  const highlight = useConversationHighlight(serverId, agentId);
  const highlighted = highlight?.kind === "question" && highlight.id === questionId;
  const { expandedAnswered, toggleAnswered } = useInlineAnsweredExpansion(
    serverId,
    agentId,
    questionId,
    question,
    highlighted,
  );
  const isCompact = useIsCompactFormFactor();
  const { canAnswer, answer } = useQuestionAnswer(serverId, agentId, readOnly);
  const {
    supported: dismissSupported,
    canDismiss,
    dismiss,
  } = useQuestionDismiss(serverId, agentId, readOnly);
  const containerRef = useRef<View>(null);

  // Report viewport visibility for triage questions so the bottom-docked card avoids duplicating a
  // question that is already visible right above it. Open questions render as calm 1-line anchors
  // that hand answering to the thread's question card, so they never suppress the dock.
  const { isTriage, shouldObserveVisibility } = classifyInlineQuestion(question);
  useInlineQuestionViewportVisibility({
    containerRef,
    serverId,
    agentId,
    questionId,
    isTriage,
    readOnly,
    shouldObserveVisibility,
  });

  const handleFocusThreadCard = useCallback(() => {
    focusThreadQuestionCard({ serverId, agentId, question });
  }, [agentId, question, serverId]);

  if (!question || question.status === "withdrawn") return children ?? null;

  const onDismiss = dismissSupported && !readOnly ? dismiss : undefined;
  const containerStyle = highlighted
    ? [styles.container, styles.containerHighlighted]
    : styles.container;

  if (isTriage) {
    return (
      <View ref={containerRef} style={styles.container} testID={`inline-question-${question.id}`}>
        <TriageQuestionItem
          serverId={serverId}
          agentId={agentId}
          surface="inline"
          question={question}
          tasks={tasks}
          first
          canAnswer={canAnswer}
          onAnswer={answer}
          canDismiss={canDismiss}
          onDismiss={onDismiss}
          forgeContext={forgeContext}
          readOnly={readOnly}
          testIDPrefix="inline-triage-question"
        />
      </View>
    );
  }

  if (question.status === "answered") {
    return (
      <View ref={containerRef} style={containerStyle} testID={`inline-question-${question.id}`}>
        <InlineAnsweredQuestion
          serverId={serverId}
          question={question}
          expanded={expandedAnswered || highlighted}
          onToggle={toggleAnswered}
        />
      </View>
    );
  }

  return (
    <View ref={containerRef} style={containerStyle} testID={`inline-question-${question.id}`}>
      <InlineOpenQuestionAnchor
        question={question}
        isCompact={isCompact}
        onPress={handleFocusThreadCard}
      />
    </View>
  );
});

/**
 * Calm 1-line chronological anchor shown inline in chat for an open question, so the full
 * interactive form lives only in the thread's question card instead of being duplicated here.
 */
function InlineOpenQuestionAnchor({
  question,
  isCompact,
  onPress,
}: {
  question: AgentQuestion;
  isCompact: boolean;
  onPress: () => void;
}) {
  const actionLabel = isCompact || isPostponed(question) ? "View question" : "Answer on right";
  const rowStyle = useMemo(() => [styles.anchorRow, styles.anchorRowHoverable], []);
  return (
    <PressHighlight
      onPress={onPress}
      style={rowStyle}
      accessibilityRole="button"
      accessibilityLabel={`${actionLabel}: ${question.question}`}
      testID={`inline-open-question-anchor-${question.id}`}
    >
      <ThemedQuestionIcon size={15} uniProps={accentTextIcon} />
      <View style={styles.anchorBody}>
        <Text style={styles.anchorQuestion} numberOfLines={1}>
          {question.question}
        </Text>
      </View>
      <View style={styles.anchorAction}>
        <Text style={styles.anchorActionText} numberOfLines={1}>
          {actionLabel}
        </Text>
        <ThemedArrowUpRight size={13} uniProps={accentTextIcon} />
      </View>
    </PressHighlight>
  );
}

function InlineAnsweredQuestion({
  serverId,
  question,
  expanded,
  onToggle,
}: {
  serverId: string;
  question: AgentQuestion;
  expanded: boolean;
  onToggle: () => void;
}) {
  const progress = useAnswerProgress(question);
  const whereabouts = useAnswerWhereabouts(serverId, question);
  const answeredAgo = question.answeredAt
    ? formatTimeAgo(new Date(question.answeredAt))
    : undefined;
  const relativeTime = progress ?? answeredAgo;
  const heldNote = whereabouts.stuck && !progress ? `${whereabouts.text}. ` : "";
  if (!expanded) {
    return (
      <PressHighlight
        onPress={onToggle}
        style={styles.answeredRow}
        accessibilityRole="button"
        accessibilityLabel={`Answered question: ${question.question}. ${heldNote}Tap to expand.`}
      >
        <ThemedChevronRight size={16} uniProps={mutedIcon} />
        <View style={styles.answeredBody}>
          <Text style={styles.answeredQuestion} numberOfLines={1}>
            {question.question}
          </Text>
          <View style={styles.answeredAnswerRow}>
            {progress ? <AnswerProgressSpinner size={12} accent /> : null}
            <Text style={styles.answeredAnswer} numberOfLines={1}>
              {formatInlineAnsweredSummary(question, relativeTime)}
            </Text>
          </View>
          {heldNote ? (
            <Text style={styles.answeredAnswer}>
              <AnswerWhereaboutsNote {...whereabouts} separator="" />
            </Text>
          ) : null}
        </View>
      </PressHighlight>
    );
  }
  const supervisor = supervisorAnswerLabel(question);
  return (
    <View style={styles.answeredExpanded}>
      <PressHighlight
        onPress={onToggle}
        style={styles.answeredHeader}
        accessibilityRole="button"
        accessibilityLabel="Collapse answered question"
      >
        <ThemedChevronDown size={16} uniProps={mutedIcon} />
        <Text style={styles.answeredQuestion}>{question.question}</Text>
      </PressHighlight>
      <Text selectable={isNative || undefined} style={styles.answeredAnswerSelectable}>
        {supervisor ? `Answered by ${supervisor}: ` : "Answer: "}
        <LinkedText>{question.answer ?? ""}</LinkedText>
      </Text>
      <AnsweredOptionMediaStrip
        question={question}
        serverId={serverId}
        testIDPrefix={`inline-answered-option-media-${question.id}`}
      />
      <AnsweredMediaStrip
        media={question.answerMedia}
        serverId={serverId}
        testIDPrefix={`inline-answered-media-${question.id}`}
      />
      {progress ? <Text style={styles.answeredMeta}>{progress}</Text> : null}
      {!progress && answeredAgo && (supervisor || (whereabouts.reported && whereabouts.text)) ? (
        <Text selectable={isNative || undefined} style={styles.answeredMeta}>
          {answeredMetaText(question, answeredAgo)}
          <AnswerWhereaboutsNote {...whereabouts} />
        </Text>
      ) : null}
      <UnsavedAnswerNotice serverId={serverId} question={question} />
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  container: {
    borderRadius: theme.borderRadius.md,
    borderWidth: 1,
    borderColor: theme.colors.controlBorder,
    backgroundColor: theme.colors.surface1,
    overflow: "hidden",
    marginVertical: theme.spacing[1.5],
  },
  containerHighlighted: {
    borderColor: theme.colors.accent,
  },
  answeredRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[2],
    paddingHorizontal: theme.spacing[3],
    paddingVertical: theme.spacing[2],
    minHeight: 44,
  },
  answeredBody: { flex: 1, minWidth: 0, gap: 2 },
  answeredQuestion: {
    color: theme.colors.foreground,
    fontSize: theme.fontSize.sm,
    fontWeight: theme.fontWeight.medium,
  },
  answeredAnswerRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[1.5],
  },
  answeredAnswer: {
    flexShrink: 1,
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
  },
  answeredAnswerSelectable: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
    ...(isWeb ? { userSelect: "text" as const } : {}),
  },
  answeredMeta: {
    color: theme.colors.foregroundExtraMuted,
    fontSize: theme.fontSize.sm,
    ...(isWeb ? { userSelect: "text" as const } : {}),
  },
  answeredExpanded: {
    padding: theme.spacing[3],
    gap: theme.spacing[1.5],
  },
  answeredHeader: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[1.5],
    minHeight: 32,
  },
  anchorRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[2],
    paddingHorizontal: theme.spacing[3],
    paddingVertical: theme.spacing[2],
    minHeight: 44,
    backgroundColor: theme.colors.accentSubtle,
  },
  anchorRowHoverable: hoverStyle({
    backgroundColor: theme.colors.hoverFill,
  }),
  anchorBody: {
    flex: 1,
    minWidth: 0,
  },
  anchorQuestion: {
    color: theme.colors.foreground,
    fontSize: theme.fontSize.sm,
    fontWeight: theme.fontWeight.medium,
  },
  anchorAction: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    flexShrink: 0,
  },
  anchorActionText: {
    color: theme.colors.accentText,
    fontSize: theme.fontSize.sm,
    fontWeight: theme.fontWeight.semibold,
  },
}));
