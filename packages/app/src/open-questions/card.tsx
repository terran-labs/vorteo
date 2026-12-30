import { questionFingerprint, type AgentQuestion } from "@getpaseo/protocol/agent-questions";
import { ChevronDown, ChevronRight, Clock, ListTodo, Maximize2 } from "lucide-react-native";
import {
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { useConversationHighlight, useConversationTargetStore } from "./conversation-target";
import { type LayoutChangeEvent, Text, View } from "react-native";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import { useShallow } from "zustand/shallow";
import { resolveAgentLabel } from "@/agent-presentation";
import { CardColumnContext } from "@/agent-stream/columns/card-column";
import { CardDisclosure } from "@/agent-stream/card-disclosure";
import { CardTriageStrip, type CardHeaderSummary } from "@/agent-stream/card-triage-strip";
import {
  TaskCard,
  TaskCardAction,
  TaskCardActions,
  TaskCardHeader,
} from "@/agent-stream/task-card";
import { TaskCardIcon } from "@/agent-stream/task-card-icon";
import { taskCardStyles } from "@/agent-stream/task-card-styles";
import { CardDisclosureLayoutContext, useCardDisclosure } from "@/agent-stream/use-card-disclosure";
import { AdaptiveModalSheet } from "@/components/adaptive-modal-sheet";
import { ActionFooter, ActionFooterLeading } from "@/components/ui/action-footer";
import { Button } from "@/components/ui/button";
import { LinkedText } from "@/components/ui/linked-text";
import { StatusBadge } from "@/components/ui/status-badge";
import { Tooltip, TooltipContent, TooltipText, TooltipTrigger } from "@/components/ui/tooltip";
import { useIsDockedChrome } from "@/appearance/shape";
import { DOCKED_CARD_ACTION_SIZE, FLOATING_PANEL_CONTROL_HEIGHT } from "@/styles/floating-panel";
import { useIsCompactFormFactor } from "@/constants/layout";
import { isNative, isWeb } from "@/constants/platform";
import { useReportActionError } from "@/hooks/use-action-error";
import {
  getHostRuntimeStore,
  useHostRuntimeClient,
  useHostRuntimeIsConnected,
} from "@/runtime/host-runtime";
import type { SupportingCardUpdate } from "@/stores/panel-store/state";
import { useSessionStore } from "@/stores/session-store";
import { SidebarSurfaceContext } from "@/styles/surface-backdrop";
import { hoverStyle } from "@/styles/hover";
import type { Theme } from "@/styles/theme";
import { useIsStrataTheme } from "@/styles/use-is-strata-theme";
import type { TodoEntry } from "@/types/stream";
import { storeFetchedAgentDetail } from "@/utils/fetched-agent-detail";
import { formatTimeAgo } from "@/utils/time";
import { useVortonTouch } from "@/vorton-touch";
import { QuestionAnswerControls } from "./answer-controls";
import { AnsweredMediaStrip, AnsweredOptionMediaStrip } from "./answer-media-strip";
import {
  AnswerProgressSpinner,
  AnswersOnTheirWay,
  UnsavedAnswerNotice,
  AnswerWhereaboutsNote,
  useAnswerProgress,
  useAnswerWhereabouts,
  useHeldAnswerCount,
  useAnswersOnTheirWay,
  type AnswerScope,
} from "./answer-status";
import { questionDraftKey } from "./drafts";
import { QuestionReviewTrail } from "./escalation-ui";
import { ExpandedOpenQuestionsModal, type ExpandedQuestionEntry } from "./expanded-modal";
import { QuestionForgeLinks } from "./forge-links";
import {
  createQuestionForgeShorthand,
  extractQuestionForgeLinks,
  resolveQuestionForgeContext,
  type QuestionForgeContext,
} from "./forge-references";
import type { AnswerInput } from "./held-answers";
import {
  inlineVisibilityThreadKey,
  useTriageDockOverrideIds,
  useTriageOverrideOwner,
  useTriageOverrideStore,
  useVisibleInlineQuestionIds,
  type TriageOverrideSurface,
} from "./inline-visibility";
import {
  answeredMetaText,
  blockedTasks,
  groupQuestions,
  isPostponed,
  isWaitingQuestion,
  nextQuestionDisclosureTransition,
  questionDisclosureThreadKey,
  supervisorAnswerLabel,
  triageReviewerLabel,
  type ComposedAnswer,
  type QuestionDisclosureTracker,
} from "./model";
import { useToggleQuestionPostponed } from "./postpone";
import { isPostponedRequest } from "./postponed-store";
import { PostponeButton } from "./postponed-ui";
import { QuestionDescription } from "./question-description";
import { QuestionMetaStrip, type QuestionPositionBadge } from "./question-meta";
import { OfflineQuestionOutboxBanner } from "@/offline-outbox/outbox-banner";
import { useOfflineOutboxStore } from "@/offline-outbox/store";
import { markQuestionsRead, questionReadKey, questionReadStamp } from "./read-store";
import {
  deleteQuestion,
  queueOfflineQuestionAnswer,
  sendQuestionAnswer,
  type AnswerTarget,
} from "./send-answer";
import { collapseThreadOpenQuestions } from "./single-slot";
import type { SubThreadQuestions, ThreadApproval } from "./global-model";
import {
  SubThreadOpenApprovals,
  SubThreadOpenQuestions,
  subThreadAnswered,
  subThreadApprovalModalEntries,
  subThreadModalEntries,
  useSubThreadApprovals,
  useSubThreadQuestions,
} from "./sub-thread-questions";

const EMPTY_QUESTIONS: AgentQuestion[] = [];
const EMPTY_TASKS: TodoEntry[] = [];
const flushServerOfflineOutbox = (targetServerId: string) => {
  getHostRuntimeStore().flushOfflineOutbox(targetServerId);
};
const HEADING_ICON = <TaskCardIcon kind="question" />;
/** Shown once every question on the thread has its answer. */
const ANSWERED_ICON = <TaskCardIcon kind="questionsAnswered" />;
const SENDING_ACTION_ICON = <AnswerProgressSpinner size={12} accent />;
const ThemedClockIcon = withUnistyles(Clock);
const mutedTriageIcon = (theme: Theme) => ({ color: theme.colors.foregroundMuted });
const TRIAGE_CLOCK_LEADING = <ThemedClockIcon size={13} uniProps={mutedTriageIcon} />;
const TOUCH_TARGET_BUTTON_STYLE = { minHeight: 44, minWidth: 44 } as const;

export function OpenQuestionsCard({ serverId, agentId }: { serverId: string; agentId: string }) {
  const column = useContext(CardColumnContext);
  const inheritedLayout = useContext(CardDisclosureLayoutContext);
  const layout = inheritedLayout ?? (column ? "sidebar" : "inline");
  const [expanded, setExpanded] = useCardDisclosure("questions");
  const visibleInline = useVisibleInlineQuestionIds(serverId, agentId);
  const dockOverrideIds = useTriageDockOverrideIds(serverId, agentId);
  const {
    supported,
    approvalsSupported,
    questions,
    triageQuestions,
    tasks,
    readOnly,
    agent,
    workspaces,
  } = useSessionStore(
    useShallow((state) => {
      const session = state.sessions[serverId];
      const current = session?.agentDetails.get(agentId) ?? session?.agents.get(agentId);
      return {
        supported: session?.serverInfo?.features?.agentQuestions === true,
        approvalsSupported: session?.serverInfo?.features?.agentCreatedBy === true,
        questions: current?.questions ?? EMPTY_QUESTIONS,
        triageQuestions: current?.triageQuestions ?? EMPTY_QUESTIONS,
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
  const groups = useMemo(() => groupQuestions(questions), [questions]);
  // Waiting questions render in the main list; postponed questions fold into the Postponed
  // accordion below. Also suppress questions already visible inline when docked below chat.
  const waiting = useMemo(() => groups.open.filter(isWaitingQuestion), [groups.open]);
  const open = useMemo(
    () =>
      layout === "inline" && visibleInline.size > 0
        ? waiting.filter((question) => !visibleInline.has(question.id))
        : waiting,
    [layout, visibleInline, waiting],
  );
  // Keep a docked triage row mounted while the owner has its early-answer composer open in the
  // dock so scrolling the inline timeline into view never drops the active form or focus.
  const visibleTriage = useMemo(
    () =>
      layout === "inline" && visibleInline.size > 0
        ? triageQuestions.filter(
            (question) => !visibleInline.has(question.id) || dockOverrideIds.has(question.id),
          )
        : triageQuestions,
    [dockOverrideIds, layout, triageQuestions, visibleInline],
  );
  // Register only when a bottom-docked ("inline") card is mounted, supported, and expanded so
  // inline visibility handoffs never transfer ownership to an absent or collapsed dock.
  useEffect(() => {
    if (layout !== "inline" || !supported || !expanded) return;
    const threadKey = inlineVisibilityThreadKey(serverId, agentId);
    useTriageOverrideStore.getState().registerDock(threadKey);
    return () => {
      useTriageOverrideStore.getState().unregisterDock(threadKey);
    };
  }, [agentId, expanded, layout, serverId, supported]);
  // Retire override entries whenever authoritative thread state removes a question from triage
  // (resolution, promotion, withdrawal, deletion, or archiving) without disturbing scroll handoffs.
  useEffect(() => {
    const threadKey = inlineVisibilityThreadKey(serverId, agentId);
    const activeIds = readOnly
      ? new Set<string>()
      : new Set(triageQuestions.map((question) => question.id));
    useTriageOverrideStore.getState().pruneThread(threadKey, activeIds);
  }, [agentId, readOnly, serverId, triageQuestions]);
  const disclosureTrackerRef = useRef<QuestionDisclosureTracker | null>(null);
  const [autoCollapseNonce, setAutoCollapseNonce] = useState(0);
  // Threads beneath this one lend their questions and owner-facing approvals (including safety
  // stops), so anything waiting there opens this card too.
  const subThreads = useSubThreadQuestions(serverId, agentId);
  const subApprovals = useSubThreadApprovals(serverId, agentId);
  const subOpenCount = useMemo(
    () =>
      subThreads.reduce((count, thread) => count + thread.open.filter(isWaitingQuestion).length, 0),
    [subThreads],
  );
  const subWaitingApprovals = useMemo(
    () => subApprovals.filter((approval) => !isPostponedRequest(approval.request)),
    [subApprovals],
  );
  // A question or approval the owner put off neither opens the card nor keeps it open.
  const activeOpenCount =
    groups.open.filter(isWaitingQuestion).length +
    triageQuestions.length +
    subOpenCount +
    subWaitingApprovals.length;
  // Auto-minimize before paint when arriving on a thread with 0 open questions OR when the last
  // open question finishes (`> 0 -> 0`) so answered questions never flash open, and auto-expand
  // when open questions are waiting (`0 -> > 0` or arrival with open questions).
  useLayoutEffect(() => {
    const threadKey = questionDisclosureThreadKey(serverId, agentId);
    const previousTracker = disclosureTrackerRef.current;
    const isArrival = !previousTracker || previousTracker.threadKey !== threadKey;
    const result = nextQuestionDisclosureTransition(previousTracker, {
      threadKey,
      openCount: activeOpenCount,
      ready: (supported || approvalsSupported) && agent !== undefined,
    });
    disclosureTrackerRef.current = result.tracker;
    if (result.action === "collapse") {
      collapseThreadOpenQuestions();
      const highlight = useConversationTargetStore.getState().highlight;
      const keepsPostponedHighlight =
        isArrival &&
        highlight?.kind === "question" &&
        highlight.serverId === serverId &&
        highlight.agentId === agentId &&
        groups.open.some((question) => question.id === highlight.id && isPostponed(question));
      if (!keepsPostponedHighlight) {
        useConversationTargetStore.getState().clearQuestionHighlight(serverId, agentId);
        setAutoCollapseNonce((count) => count + 1);
      }
    } else if (result.action === "expand") {
      setExpanded(true);
    }
  }, [
    activeOpenCount,
    agent,
    agentId,
    approvalsSupported,
    groups.open,
    serverId,
    setExpanded,
    supported,
  ]);
  const isHostOnline = useHostRuntimeIsConnected(serverId);
  const offlineQuestionCount = useOfflineOutboxStore(
    (state) =>
      state.entries.filter(
        (entry) =>
          entry.kind === "question_answer" &&
          entry.serverId === serverId &&
          entry.agentId === agentId,
      ).length,
  );
  const ownCount = groups.open.length + visibleTriage.length + groups.answered.length;
  const totalCount = ownCount + subThreads.length + subApprovals.length;
  if (
    (!supported && subApprovals.length === 0 && offlineQuestionCount === 0) ||
    (totalCount === 0 && offlineQuestionCount === 0)
  ) {
    return null;
  }
  if (totalCount === 0 && offlineQuestionCount > 0) {
    return (
      <OfflineQuestionOutboxBanner
        serverId={serverId}
        agentId={agentId}
        isOnline={isHostOnline}
        onRetry={flushServerOfflineOutbox}
      />
    );
  }
  const hiddenInline =
    visibleTriage.length < triageQuestions.length || open.length < waiting.length;
  const threadTitle = resolveAgentLabel(agent?.title) ?? undefined;
  return (
    <OpenQuestionsContent
      serverId={serverId}
      agentId={agentId}
      threadTitle={threadTitle}
      surface={layout === "inline" ? "dock" : "sidebar"}
      expanded={expanded}
      setExpanded={setExpanded}
      autoCollapseNonce={autoCollapseNonce}
      hiddenInline={hiddenInline}
      open={open}
      allOpen={groups.open}
      triageQuestions={visibleTriage}
      answered={groups.answered}
      subThreads={subThreads}
      subOpenCount={subOpenCount}
      subApprovals={subApprovals}
      subWaitingApprovals={subWaitingApprovals}
      tasks={tasks}
      readOnly={readOnly}
      forgeContext={forgeContext}
    />
  );
}

function QuestionsExpandAction({ onPress }: { onPress: () => void }) {
  const touch = useVortonTouch();
  const docked = useIsDockedChrome();
  const buttonStyle = useMemo(
    () => [
      styles.expandButton,
      styles.expandButtonHover,
      docked && !touch && styles.expandButtonDocked,
      touch && styles.expandButtonTouch,
    ],
    [docked, touch],
  );
  const button = (
    <Button
      variant="ghost"
      size={touch ? "md" : "sm"}
      leftIcon={Maximize2}
      onPress={onPress}
      accessibilityLabel="Expand open questions"
      style={buttonStyle}
      textStyle={styles.expandButtonText}
      testID="open-questions-expand"
    >
      Expand
    </Button>
  );
  return (
    <Tooltip enabledOnDesktop enabledOnMobile={false}>
      <TooltipTrigger asChild>{button}</TooltipTrigger>
      <TooltipContent side="top" offset={8}>
        <TooltipText label="Expand open questions" description="Open in full-screen focus view" />
      </TooltipContent>
    </Tooltip>
  );
}

function buildQuestionsHeadingAction(input: {
  hasUnanswered: boolean;
  bodyVisible: boolean;
  postponedCount: number;
  answeredCount: number;
  sendingCount: number;
  onOpenModal: () => void;
}): ReactNode {
  if (input.hasUnanswered || input.bodyVisible) {
    return <QuestionsExpandAction onPress={input.onOpenModal} />;
  }
  if (input.postponedCount > 0) {
    return (
      <TaskCardAction
        onPress={input.onOpenModal}
        leftIcon={input.sendingCount > 0 ? SENDING_ACTION_ICON : undefined}
        accessibilityLabel={`Show ${input.postponedCount} postponed ${
          input.postponedCount === 1 ? "question" : "questions"
        }`}
        testID="open-questions-postponed-open"
      >
        {input.sendingCount > 0 ? "Sending…" : `Postponed (${input.postponedCount})`}
      </TaskCardAction>
    );
  }
  if (input.answeredCount > 0) {
    return (
      <TaskCardAction
        onPress={input.onOpenModal}
        leftIcon={input.sendingCount > 0 ? SENDING_ACTION_ICON : undefined}
        accessibilityLabel={`Show ${input.answeredCount} answered ${
          input.answeredCount === 1 ? "question" : "questions"
        }`}
        testID="open-questions-answered-open"
      >
        {input.sendingCount > 0 ? "Sending…" : `Answered (${input.answeredCount})`}
      </TaskCardAction>
    );
  }
  return null;
}

/** Inline Postponed accordion inside the Questions card, matching AnsweredQuestions below it. */
function PostponedQuestionsSection({
  serverId,
  agentId,
  readOnly,
  ownPostponed,
  postponedSubApprovals,
  postponedSubThreads,
  tasks,
  canAnswer,
  onAnswer,
  canDismiss,
  onDismiss,
  forgeContext,
  count,
  visible,
  onToggle,
}: {
  serverId: string;
  agentId: string;
  readOnly: boolean;
  ownPostponed: readonly AgentQuestion[];
  postponedSubApprovals: readonly ThreadApproval[];
  postponedSubThreads: readonly SubThreadQuestions[];
  tasks: readonly TodoEntry[];
  canAnswer: boolean;
  onAnswer: (input: AnswerInput) => void;
  canDismiss: boolean;
  onDismiss?: (questionId: string) => void;
  forgeContext?: QuestionForgeContext | null;
  count: number;
  visible: boolean;
  onToggle: () => void;
}) {
  const docked = useIsDockedChrome();
  return (
    <View style={styles.answered} testID="open-questions-postponed-section">
      <Button
        variant="ghost"
        size={docked ? "md" : "sm"}
        leftIcon={visible ? ChevronDown : ChevronRight}
        onPress={onToggle}
        style={styles.answeredToggle}
        textStyle={docked ? undefined : taskCardStyles.heading}
        aria-expanded={visible}
        testID="open-questions-postponed-toggle"
      >
        {`Postponed (${count})`}
      </Button>
      {visible ? (
        <View style={styles.postponedList}>
          {ownPostponed.map((question, index) => (
            <OpenQuestion
              key={question.id}
              serverId={serverId}
              agentId={readOnly ? undefined : agentId}
              question={question}
              tasks={tasks}
              first={index === 0}
              canAnswer={canAnswer}
              onAnswer={onAnswer}
              canDismiss={canDismiss}
              onDismiss={onDismiss}
              forgeContext={forgeContext}
            />
          ))}
          <SubThreadOpenApprovals
            approvals={postponedSubApprovals}
            postponed
            first={ownPostponed.length === 0}
          />
          {postponedSubThreads.map((thread, index) => (
            <SubThreadOpenQuestions
              key={thread.agentId}
              serverId={serverId}
              thread={thread}
              postponedOnly
              first={index === 0 && ownPostponed.length + postponedSubApprovals.length === 0}
            />
          ))}
        </View>
      ) : null}
    </View>
  );
}

/**
 * Handles one-shot question deep links for a thread: expands the card for waiting/triage questions,
 * keyed by `requestId` so expiry and repeat clicks never re-trigger. Postponed questions stay on the
 * conversation for Open links from outside the thread, and open the full view only when the caller
 * explicitly requests it (such as pressing the question's own inline anchor row).
 */
function useQuestionDeepLink({
  serverId,
  agentId,
  open,
  triageQuestions,
  allOpen,
  setExpanded,
  onOpenPostponed,
}: {
  serverId: string;
  agentId: string;
  open: readonly AgentQuestion[];
  triageQuestions: readonly AgentQuestion[];
  allOpen: readonly AgentQuestion[];
  setExpanded: (update: SupportingCardUpdate) => void;
  onOpenPostponed: (questionId: string) => void;
}): { focusedCardId: string | null; focusedModalKey: string | null } {
  const target = useConversationHighlight(serverId, agentId);
  const rawFocusedId = target?.kind === "question" ? target.id : null;
  const focusedIsCardOpen =
    rawFocusedId !== null &&
    (open.some((question) => question.id === rawFocusedId) ||
      triageQuestions.some((question) => question.id === rawFocusedId));
  const focusedIsPostponed =
    rawFocusedId !== null &&
    allOpen.some((question) => question.id === rawFocusedId && isPostponed(question));
  const handledRequestIdRef = useRef<number | null>(null);
  useEffect(() => {
    if (!target || target.kind !== "question") return;
    if (handledRequestIdRef.current === target.requestId) return;
    if (focusedIsCardOpen) {
      handledRequestIdRef.current = target.requestId;
      setExpanded(true);
    } else if (focusedIsPostponed && target.opensFullView) {
      handledRequestIdRef.current = target.requestId;
      onOpenPostponed(target.id);
    }
  }, [focusedIsCardOpen, focusedIsPostponed, onOpenPostponed, setExpanded, target]);
  return {
    focusedCardId: focusedIsCardOpen ? rawFocusedId : null,
    focusedModalKey: focusedIsCardOpen || focusedIsPostponed ? rawFocusedId : null,
  };
}

function OpenQuestionsContent({
  serverId,
  agentId,
  threadTitle,
  surface,
  expanded,
  setExpanded,
  autoCollapseNonce,
  hiddenInline,
  open,
  allOpen,
  triageQuestions,
  answered,
  subThreads,
  subOpenCount,
  subApprovals,
  subWaitingApprovals,
  tasks,
  readOnly,
  forgeContext,
}: {
  serverId: string;
  agentId: string;
  threadTitle?: string;
  surface: "dock" | "sidebar";
  expanded: boolean;
  setExpanded: (update: SupportingCardUpdate) => void;
  autoCollapseNonce: number;
  /** True when the bottom dock hid one or more triage/waiting questions already visible inline. */
  hiddenInline: boolean;
  open: AgentQuestion[];
  allOpen: AgentQuestion[];
  triageQuestions: AgentQuestion[];
  answered: AgentQuestion[];
  /** Threads beneath this one with questions; theirs follow this thread's own. */
  subThreads: readonly SubThreadQuestions[];
  subOpenCount: number;
  /** Owner-facing approvals (including safety stops) from threads beneath this one. */
  subApprovals: readonly ThreadApproval[];
  subWaitingApprovals: readonly ThreadApproval[];
  tasks: TodoEntry[];
  readOnly: boolean;
  forgeContext?: QuestionForgeContext | null;
}) {
  const [modalOpen, setModalOpen] = useState(false);
  const [modalFocusedKey, setModalFocusedKey] = useState<string | null>(null);
  const docked = useIsDockedChrome();
  const openPostponedInModal = useCallback((questionId: string) => {
    setModalFocusedKey(questionId);
    setModalOpen(true);
  }, []);
  // "Open" in the global card lands here with waiting questions expanded and highlighted (#660),
  // and keeps postponed deep links on the thread conversation unless the inline row opens the modal.
  const { focusedCardId, focusedModalKey } = useQuestionDeepLink({
    serverId,
    agentId,
    open,
    triageQuestions,
    allOpen,
    setExpanded,
    onOpenPostponed: openPostponedInModal,
  });
  const openModal = useCallback(() => {
    setModalFocusedKey(focusedModalKey);
    setModalOpen(true);
  }, [focusedModalKey]);
  const closeModal = useCallback(() => {
    if (modalFocusedKey) {
      useConversationTargetStore
        .getState()
        .clearQuestionHighlight(serverId, agentId, modalFocusedKey);
    }
    setModalOpen(false);
    setModalFocusedKey(null);
  }, [agentId, modalFocusedKey, serverId]);
  const [postponedOverride, setPostponedOverride] = useState<boolean | null>(null);
  const [answeredOverride, setAnsweredOverride] = useState<boolean | null>(null);
  const [openedWhileHiddenInline, setOpenedWhileHiddenInline] = useState(false);
  const lastCollapseNonceRef = useRef(autoCollapseNonce);
  useEffect(() => {
    if (autoCollapseNonce === lastCollapseNonceRef.current) return;
    lastCollapseNonceRef.current = autoCollapseNonce;
    setModalOpen(false);
    setModalFocusedKey(null);
    setPostponedOverride(null);
    setAnsweredOverride(null);
    setOpenedWhileHiddenInline(false);
  }, [autoCollapseNonce]);
  const { canAnswer, answer } = useQuestionAnswer(serverId, agentId, readOnly);
  const {
    supported: dismissSupported,
    canDismiss,
    dismiss,
  } = useQuestionDismiss(serverId, agentId, readOnly);
  const scope = useMemo<AnswerScope>(
    () => ({ serverId, agentIds: [agentId, ...subThreads.map((thread) => thread.agentId)] }),
    [agentId, serverId, subThreads],
  );
  const sendingCount = useAnswersOnTheirWay(scope).length;
  const ownModalEntries = useMemo<ExpandedQuestionEntry[]>(
    () =>
      allOpen.map((question) => ({
        key: question.id,
        serverId,
        agentId,
        question,
        tasks,
        readOnly,
        forgeContext,
        answerState: {
          canAnswer,
          onAnswer: answer,
        },
        dismissState: {
          supported: dismissSupported,
          canDismiss,
          onDismiss: dismiss,
        },
      })),
    [
      agentId,
      allOpen,
      answer,
      canAnswer,
      canDismiss,
      dismiss,
      dismissSupported,
      forgeContext,
      readOnly,
      serverId,
      tasks,
    ],
  );
  // The full view lists sub-thread approvals and questions after this thread's own, and every
  // answered one.
  const modalEntries = useMemo(
    () => [
      ...ownModalEntries,
      ...subThreadApprovalModalEntries(subApprovals, closeModal),
      ...subThreadModalEntries(serverId, subThreads, closeModal),
    ],
    [closeModal, ownModalEntries, serverId, subApprovals, subThreads],
  );
  const lent = useMemo(() => subThreadAnswered(subThreads), [subThreads]);
  const allAnswered = useMemo(
    () =>
      lent.answered.length > 0
        ? [...answered, ...lent.answered].sort((left, right) =>
            (right.answeredAt ?? "").localeCompare(left.answeredAt ?? ""),
          )
        : answered,
    [answered, lent.answered],
  );
  const ownPostponed = useMemo(() => allOpen.filter(isPostponed), [allOpen]);
  const postponedSubApprovals = useMemo(
    () => subApprovals.filter((approval) => isPostponedRequest(approval.request)),
    [subApprovals],
  );
  const postponedSubThreads = useMemo(
    () => subThreads.filter((thread) => thread.open.some(isPostponed)),
    [subThreads],
  );
  const ownerCount = open.length + subOpenCount + subWaitingApprovals.length;
  const postponedCount =
    ownPostponed.length +
    subThreads.reduce((count, thread) => count + thread.open.filter(isPostponed).length, 0) +
    postponedSubApprovals.length;
  const unansweredCount =
    open.length + triageQuestions.length + subOpenCount + subWaitingApprovals.length;
  const waitingSubThreads = useMemo(
    () => subThreads.filter((thread) => thread.open.some(isWaitingQuestion)),
    [subThreads],
  );
  const summary = useMemo<CardHeaderSummary>(() => {
    // Amber means it waits for the owner; a question another thread reviews does not, yet.
    if (ownerCount > 0) {
      return {
        pills: [
          {
            tone: "needs_input",
            mark: "needs_input",
            label: String(ownerCount),
            accessibilityLabel: `${ownerCount} open questions`,
            testID: "open-questions-count",
          },
        ],
        accessibilityLabel: `${ownerCount} open questions`,
      };
    }
    return { pills: [], accessibilityLabel: "0 open questions" };
  }, [ownerCount]);
  const triage = useMemo(
    () => (summary.pills.length > 0 ? <CardTriageStrip summary={summary} /> : null),
    [summary],
  );
  const hasUnanswered = unansweredCount > 0;
  // When every active question in this dock is already visible inline in the chat above, keep the
  // dock collapsed while scrolling instead of popping open answered/postponed rows, while still
  // letting the owner open the card manually.
  const hiddenInlineOnly = !hasUnanswered && hiddenInline;
  useEffect(() => {
    if (!hiddenInlineOnly) setOpenedWhileHiddenInline(false);
  }, [hiddenInlineOnly]);
  const hasBodyContent = hasUnanswered || postponedCount > 0 || allAnswered.length > 0;
  const isExpanded = hiddenInlineOnly ? openedWhileHiddenInline : expanded;
  const bodyVisible = isExpanded && hasBodyContent;
  // Seeing a thread's open questions inline marks them read in the global unread tracker.
  useEffect(() => {
    if (!bodyVisible || !serverId || !agentId || open.length === 0) return;
    markQuestionsRead(
      open.map((question) => ({
        key: questionReadKey(serverId, agentId, question.id),
        stamp: questionReadStamp(question),
      })),
    );
  }, [agentId, bodyVisible, open, serverId]);
  const toggle = useCallback(() => {
    if (hiddenInlineOnly) setOpenedWhileHiddenInline((value) => !value);
    else setExpanded(!expanded);
  }, [expanded, hiddenInlineOnly, setExpanded]);
  const showPostponed = postponedOverride ?? false;
  const togglePostponed = useCallback(
    () => setPostponedOverride((current) => !(current ?? false)),
    [],
  );
  const defaultAnsweredOpen = !hasUnanswered && postponedCount === 0;
  const showAnswered = answeredOverride ?? defaultAnsweredOpen;
  const toggleAnswered = useCallback(
    () => setAnsweredOverride((current) => !(current ?? defaultAnsweredOpen)),
    [defaultAnsweredOpen],
  );
  // TaskCardActions hides itself automatically when the collapsed card shrinks into a compact
  // tile (width < 320), while full-width collapsed rows keep their right-hand modal button.
  const headingAction = buildQuestionsHeadingAction({
    hasUnanswered,
    bodyVisible,
    postponedCount,
    answeredCount: allAnswered.length,
    sendingCount,
    onOpenModal: openModal,
  });
  return (
    <>
      <SidebarSurfaceContext.Provider value>
        <TaskCard flushBody testID="open-questions-card" bodyVisible={bodyVisible}>
          <TaskCardHeader>
            <CardDisclosure
              icon={hasUnanswered || postponedCount > 0 ? HEADING_ICON : ANSWERED_ICON}
              title="Questions"
              expanded={bodyVisible}
              onPress={toggle}
              fixed={!hasBodyContent}
              count={triage}
              testID="open-questions-toggle"
            />
            {headingAction ? <TaskCardActions>{headingAction}</TaskCardActions> : null}
          </TaskCardHeader>
          <OfflineQuestionOutboxBanner
            serverId={serverId}
            agentId={agentId}
            isOnline={canAnswer}
            onRetry={flushServerOfflineOutbox}
          />
          {bodyVisible ? (
            <View>
              {open.map((question, index) => (
                <OpenQuestion
                  key={question.id}
                  serverId={serverId}
                  agentId={readOnly ? undefined : agentId}
                  question={question}
                  tasks={tasks}
                  first={index === 0}
                  canAnswer={canAnswer}
                  onAnswer={answer}
                  canDismiss={canDismiss}
                  onDismiss={dismissSupported && !readOnly ? dismiss : undefined}
                  forgeContext={forgeContext}
                  highlighted={question.id === focusedCardId}
                />
              ))}
              {triageQuestions.map((question, index) => (
                <TriageQuestionItem
                  key={question.id}
                  serverId={serverId}
                  agentId={agentId}
                  surface={surface}
                  question={question}
                  tasks={tasks}
                  first={open.length === 0 && index === 0}
                  canAnswer={canAnswer}
                  onAnswer={answer}
                  canDismiss={canDismiss}
                  onDismiss={dismissSupported && !readOnly ? dismiss : undefined}
                  forgeContext={forgeContext}
                  readOnly={readOnly}
                />
              ))}
              <SubThreadOpenApprovals
                approvals={subWaitingApprovals}
                first={open.length + triageQuestions.length === 0}
              />
              {waitingSubThreads.map((thread, index) => (
                <SubThreadOpenQuestions
                  key={thread.agentId}
                  serverId={serverId}
                  thread={thread}
                  first={
                    index === 0 &&
                    open.length + triageQuestions.length + subWaitingApprovals.length === 0
                  }
                />
              ))}
              {postponedCount > 0 ? (
                <PostponedQuestionsSection
                  serverId={serverId}
                  agentId={agentId}
                  readOnly={readOnly}
                  ownPostponed={ownPostponed}
                  postponedSubApprovals={postponedSubApprovals}
                  postponedSubThreads={postponedSubThreads}
                  tasks={tasks}
                  canAnswer={canAnswer}
                  onAnswer={answer}
                  canDismiss={canDismiss}
                  onDismiss={dismissSupported && !readOnly ? dismiss : undefined}
                  forgeContext={forgeContext}
                  count={postponedCount}
                  visible={showPostponed}
                  onToggle={togglePostponed}
                />
              ) : null}
              <AnswersOnTheirWay scope={scope} />
              {allAnswered.length > 0 ? (
                <AnsweredQuestions
                  serverId={serverId}
                  answered={allAnswered}
                  origins={lent.origins}
                  visible={showAnswered}
                  onToggle={toggleAnswered}
                  compactHeading
                />
              ) : null}
            </View>
          ) : null}
        </TaskCard>
      </SidebarSurfaceContext.Provider>
      <ExpandedOpenQuestionsModal
        visible={modalOpen}
        onClose={closeModal}
        serverId={serverId}
        threadTitle={threadTitle}
        entries={modalEntries}
        answered={allAnswered}
        answeredOrigins={lent.origins}
        postponedOpen={false}
        answeredOpen={docked && !hasUnanswered && postponedCount === 0}
        sendingScope={scope}
        initialFocusedKey={modalFocusedKey}
      />
    </>
  );
}

/** Where this thread's answers go; null while the Host cannot be reached or the thread is closed. */
function useAnswerTarget(
  serverId: string,
  agentId: string,
  readOnly: boolean,
): { target: AnswerTarget | null; reportError: (error: unknown) => void } {
  const client = useHostRuntimeClient(serverId);
  const connected = useHostRuntimeIsConnected(serverId);
  const reportError = useReportActionError();
  const target = useMemo<AnswerTarget | null>(() => {
    if (!client || !connected || readOnly) return null;
    return {
      serverId,
      agentId,
      client,
      onFailed: reportError,
      refresh: async () => {
        const result = await client.fetchAgent({ agentId });
        // A thread that is gone has no questions left.
        if (!result) return {};
        return storeFetchedAgentDetail({
          serverId,
          result,
          acceptAgent: (agent) => getHostRuntimeStore().acceptAgentSnapshot(serverId, agent),
        });
      },
    };
  }, [agentId, client, connected, readOnly, reportError, serverId]);
  return { target, reportError };
}

function clearAnsweredMarks(serverId: string, agentId: string, questionId: string): void {
  useConversationTargetStore.getState().clearQuestionHighlight(serverId, agentId, questionId);
  useTriageOverrideStore.getState().close(inlineVisibilityThreadKey(serverId, agentId), questionId);
}

/**
 * Answers go to the thread that asked, and show as answered at once. If the Host does not save
 * one, the question opens again with everything typed still in place and says so.
 */
export function useQuestionAnswer(serverId: string, agentId: string, readOnly: boolean) {
  const { target, reportError } = useAnswerTarget(serverId, agentId, readOnly);
  const canQueueOffline = !readOnly && serverId.length > 0 && agentId.length > 0;
  const answer = useCallback(
    (input: AnswerInput) => {
      if (!target) {
        if (canQueueOffline && !input.attachments?.length) {
          clearAnsweredMarks(serverId, agentId, input.questionId);
          void queueOfflineQuestionAnswer({ serverId, agentId, onFailed: reportError }, input);
          return;
        }
        reportError(new Error("Reconnect to an active thread before answering."));
        return;
      }
      clearAnsweredMarks(serverId, agentId, input.questionId);
      void sendQuestionAnswer(target, input);
    },
    [agentId, canQueueOffline, reportError, serverId, target],
  );
  return { canAnswer: target !== null || canQueueOffline, answer };
}

/**
 * Deletes an open question without answering or delivering a message to the thread.
 * Gated on the daemon advertising `agentQuestionDismiss`.
 */
export function useQuestionDismiss(serverId: string, agentId: string, readOnly: boolean) {
  // COMPAT(agentQuestionDismiss): added December 2026; hide/disable on older daemons.
  const supported = useSessionStore(
    (state) => state.sessions[serverId]?.serverInfo?.features?.agentQuestionDismiss === true,
  );
  const { target, reportError } = useAnswerTarget(serverId, agentId, readOnly);
  const dismiss = useCallback(
    (questionId: string) => {
      if (!target) {
        reportError(new Error("Reconnect to an active thread before deleting."));
        return;
      }
      clearAnsweredMarks(serverId, agentId, questionId);
      void deleteQuestion(target, questionId);
    },
    [agentId, reportError, serverId, target],
  );
  return { supported, canDismiss: supported && target !== null, dismiss };
}

function DeleteQuestionModal({
  visible,
  question,
  disabled,
  onCancel,
  onConfirm,
  testIDPrefix,
}: {
  visible: boolean;
  question: AgentQuestion;
  disabled: boolean;
  onCancel: () => void;
  onConfirm: () => void;
  testIDPrefix: string;
}) {
  const header = useMemo(() => ({ title: "Delete question?" }), []);
  const footer = useMemo(
    () => (
      <ActionFooter>
        <ActionFooterLeading>
          <Button
            variant="ghost"
            size="md"
            onPress={onCancel}
            testID={`${testIDPrefix}-delete-cancel-${question.id}`}
          >
            Cancel
          </Button>
        </ActionFooterLeading>
        <Button
          variant="destructive"
          size="md"
          disabled={disabled}
          onPress={onConfirm}
          testID={`${testIDPrefix}-delete-confirm-${question.id}`}
        >
          Delete question
        </Button>
      </ActionFooter>
    ),
    [disabled, onCancel, onConfirm, question.id, testIDPrefix],
  );
  return (
    <AdaptiveModalSheet
      visible={visible}
      onClose={onCancel}
      header={header}
      footer={footer}
      desktopMaxWidth={440}
      testID={`${testIDPrefix}-delete-modal-${question.id}`}
    >
      <View style={styles.confirmContent}>
        <Text selectable={isNative || undefined} style={styles.confirmQuestion}>
          {question.question}
        </Text>
        <Text selectable={isNative || undefined} style={styles.confirmBody}>
          Delete this open question without answering? The thread will not receive a response.
        </Text>
      </View>
    </AdaptiveModalSheet>
  );
}

export function OpenQuestion({
  serverId,
  agentId,
  question,
  tasks,
  first,
  canAnswer,
  onAnswer,
  canDismiss = false,
  onDismiss,
  onShowTasks,
  context,
  hidePostpone = false,
  forgeContext,
  position,
  highlighted = false,
  testIDPrefix = "open-question",
}: {
  serverId?: string;
  /** The thread that asked. With it the owner can put the question off, or bring it back. */
  agentId?: string;
  question: AgentQuestion;
  tasks: readonly TodoEntry[];
  first: boolean;
  canAnswer: boolean;
  onAnswer: (input: AnswerInput) => void;
  canDismiss?: boolean;
  onDismiss?: (questionId: string) => void;
  /** Where a blocked task leads; by default, this thread's Tasks card. */
  onShowTasks?: () => void;
  /** Shown above the question when it is listed outside its own thread. */
  context?: ReactNode;
  /** Suppresses the standalone Postpone row when `context` already renders Postpone beside Open. */
  hidePostpone?: boolean;
  /** Optional GitHub/forge repo and active pull request context for the asking thread. */
  forgeContext?: QuestionForgeContext | null;
  /** Optional queue position indicator (`1 / N`) shown in the Expanded focus modal. */
  position?: QuestionPositionBadge;
  /** Marks the question "Open" in the global card landed on. */
  highlighted?: boolean;
  /** Keeps test IDs unique when the same question also shows in its thread's card. */
  testIDPrefix?: string;
}) {
  const blocks = useMemo(() => blockedTasks(question, tasks), [question, tasks]);
  const forgeLinks = useMemo(
    () => extractQuestionForgeLinks(question, forgeContext),
    [question, forgeContext],
  );
  const shorthand = useMemo(() => createQuestionForgeShorthand(forgeContext), [forgeContext]);
  const togglePostponed = useToggleQuestionPostponed(serverId, agentId, question);
  const [confirmDeleteOpen, setConfirmDeleteOpen] = useState(false);
  const openDeleteConfirm = useCallback(() => setConfirmDeleteOpen(true), []);
  const closeDeleteConfirm = useCallback(() => setConfirmDeleteOpen(false), []);
  const confirmDelete = useCallback(() => {
    setConfirmDeleteOpen(false);
    onDismiss?.(question.id);
  }, [onDismiss, question.id]);
  const answer = useCallback(
    (composed: ComposedAnswer) =>
      onAnswer({
        questionId: question.id,
        shownFingerprint: questionFingerprint(question),
        draftKey: questionDraftKey(serverId, question),
        ...composed,
      }),
    [onAnswer, question, serverId],
  );
  return (
    <View
      style={[
        styles.question,
        taskCardStyles.proseInset,
        !first && taskCardStyles.separator,
        highlighted && styles.highlighted,
      ]}
      testID={`${testIDPrefix}-${question.id}`}
      accessibilityState={highlighted ? HIGHLIGHTED_STATE : undefined}
    >
      {context}
      <View style={styles.topRow}>
        <View style={styles.topMeta}>
          <QuestionMetaStrip question={question} position={position} testIDPrefix={testIDPrefix} />
        </View>
        {serverId && agentId && !hidePostpone ? (
          <PostponeButton
            postponed={isPostponed(question)}
            onPress={togglePostponed}
            testID={`${testIDPrefix}-postpone-${question.id}`}
          />
        ) : null}
      </View>
      {/* The words keep a readable line in a wide view; everything else uses the full width. */}
      <View style={styles.prose}>
        <QuestionReviewTrail question={question} testIDPrefix={testIDPrefix} />
        <LinkedText selectable={isNative || undefined} style={styles.title} shorthand={shorthand}>
          {question.question}
        </LinkedText>
        <QuestionForgeLinks links={forgeLinks} testIDPrefix={testIDPrefix} />
        <QuestionDescription
          why={question.why}
          shorthand={shorthand}
          testID={`${testIDPrefix}-why-${question.id}`}
        />
        {blocks.length > 0 ? (
          <BlockedTasks blocks={blocks} onShowTasks={onShowTasks} testIDPrefix={testIDPrefix} />
        ) : null}
      </View>
      <UnsavedAnswerNotice
        serverId={serverId}
        question={question}
        disabled={!canAnswer}
        onRetryAnswer={onAnswer}
        onRetryDelete={onDismiss}
        testIDPrefix={testIDPrefix}
      />
      <QuestionAnswerControls
        serverId={serverId}
        question={question}
        canAnswer={canAnswer}
        onAnswer={answer}
        canDismiss={canDismiss}
        onRequestDismiss={onDismiss ? openDeleteConfirm : undefined}
        shorthand={shorthand}
        testIDPrefix={testIDPrefix}
      />
      {onDismiss ? (
        <DeleteQuestionModal
          visible={confirmDeleteOpen}
          question={question}
          disabled={!canDismiss}
          onCancel={closeDeleteConfirm}
          onConfirm={confirmDelete}
          testIDPrefix={testIDPrefix}
        />
      ) : null}
    </View>
  );
}

function BlockedTasks({
  blocks,
  onShowTasks,
  testIDPrefix,
}: {
  blocks: { id: string; text: string }[];
  onShowTasks?: () => void;
  testIDPrefix: string;
}) {
  const [, setTasksExpanded] = useCardDisclosure("tasks");
  const expandTasks = useCallback(() => setTasksExpanded(true), [setTasksExpanded]);
  const showTasks = onShowTasks ?? expandTasks;
  // On a phone a long task name wraps inside the card instead of running off its edge. The Strata
  // themes keep their own chip.
  const strata = useIsStrataTheme();
  const wraps = useIsCompactFormFactor() && !strata;
  return (
    <View style={styles.blocks}>
      <Text style={styles.blocksLabel}>Blocks</Text>
      {blocks.map((task) => (
        <Button
          key={task.id}
          variant="outline"
          size="md"
          leftIcon={ListTodo}
          style={wraps ? styles.wrappingTask : undefined}
          textStyle={wraps ? styles.wrappingTaskText : undefined}
          onPress={showTasks}
          accessibilityHint={onShowTasks ? "Opens the thread" : "Opens the Tasks card"}
          testID={`${testIDPrefix}-task-${task.id}`}
        >
          {task.text}
        </Button>
      ))}
    </View>
  );
}

/**
 * Calm in-chat presentation for a subagent's question currently climbing through supervisors.
 * Keeps the chat quiet by default while offering an optional early "Answer now" override.
 */
export function TriageQuestionItem({
  serverId,
  agentId,
  surface = "sidebar",
  question,
  tasks,
  first,
  canAnswer,
  onAnswer,
  canDismiss = false,
  onDismiss,
  forgeContext,
  readOnly = false,
  testIDPrefix = "triage-question",
}: {
  serverId?: string;
  agentId?: string;
  surface?: TriageOverrideSurface;
  question: AgentQuestion;
  tasks: readonly TodoEntry[];
  first: boolean;
  canAnswer: boolean;
  onAnswer: (input: AnswerInput) => void;
  canDismiss?: boolean;
  onDismiss?: (questionId: string) => void;
  forgeContext?: QuestionForgeContext | null;
  readOnly?: boolean;
  testIDPrefix?: string;
}) {
  const isTouch = useVortonTouch();
  const reviewerTitle = useSessionStore((state) =>
    serverId && question.reviewerAgentId
      ? (state.sessions[serverId]?.agents.get(question.reviewerAgentId)?.title ?? null)
      : null,
  );
  const pillLabel = triageReviewerLabel(reviewerTitle);
  const threadKey = inlineVisibilityThreadKey(serverId ?? "", agentId ?? "");
  const overrideOwner = useTriageOverrideOwner(serverId, agentId, question.id);
  const openOverride = useCallback(() => {
    useTriageOverrideStore.getState().open(threadKey, question.id, surface);
  }, [question.id, surface, threadKey]);
  const closeOverride = useCallback(() => {
    useTriageOverrideStore.getState().close(threadKey, question.id);
  }, [question.id, threadKey]);

  const isExpanded = overrideOwner === surface && !readOnly;

  useEffect(() => {
    if (readOnly && overrideOwner) {
      closeOverride();
    }
  }, [closeOverride, overrideOwner, readOnly]);

  const shorthand = useMemo(() => createQuestionForgeShorthand(forgeContext), [forgeContext]);
  const actionButtonStyle = isTouch ? TOUCH_TARGET_BUTTON_STYLE : undefined;
  const overrideContext = useMemo(
    () => (
      <View style={styles.triageOverrideHeader}>
        <View style={styles.triageHeaderRow}>
          <View style={styles.triagePillSlot} testID={`${testIDPrefix}-pill-${question.id}`}>
            <StatusBadge label={pillLabel} variant="muted" leading={TRIAGE_CLOCK_LEADING} />
          </View>
          <Button
            variant="ghost"
            size="md"
            style={actionButtonStyle}
            onPress={closeOverride}
            testID={`${testIDPrefix}-hide-${question.id}`}
          >
            Hide
          </Button>
        </View>
        <Text selectable={isNative || undefined} style={styles.triageOverrideHint}>
          Answering now sends your answer straight to this thread.
        </Text>
      </View>
    ),
    [actionButtonStyle, closeOverride, pillLabel, question.id, testIDPrefix],
  );

  if (isExpanded) {
    return (
      <OpenQuestion
        serverId={serverId}
        question={question}
        tasks={tasks}
        first={first}
        canAnswer={canAnswer}
        onAnswer={onAnswer}
        canDismiss={canDismiss}
        onDismiss={onDismiss}
        context={overrideContext}
        forgeContext={forgeContext}
        testIDPrefix={testIDPrefix}
      />
    );
  }

  return (
    <View
      style={[styles.triageRow, taskCardStyles.proseInset, !first && taskCardStyles.separator]}
      testID={`${testIDPrefix}-${question.id}`}
    >
      <View style={styles.triageHeaderRow}>
        <View style={styles.triagePillSlot} testID={`${testIDPrefix}-pill-${question.id}`}>
          <StatusBadge label={pillLabel} variant="muted" leading={TRIAGE_CLOCK_LEADING} />
        </View>
        {!readOnly ? (
          <Button
            variant="ghost"
            size="md"
            style={actionButtonStyle}
            onPress={openOverride}
            accessibilityLabel={`Answer now: ${question.question}`}
            testID={`${testIDPrefix}-answer-now-${question.id}`}
          >
            Answer now
          </Button>
        ) : null}
      </View>
      <LinkedText
        selectable={isNative || undefined}
        style={styles.triageTitle}
        shorthand={shorthand}
      >
        {question.question}
      </LinkedText>
      <QuestionReviewTrail question={question} testIDPrefix={testIDPrefix} />
      <UnsavedAnswerNotice
        serverId={serverId}
        question={question}
        disabled={!canAnswer}
        onRetryAnswer={onAnswer}
        onRetryDelete={onDismiss}
        testIDPrefix={testIDPrefix}
      />
    </View>
  );
}

const ANSWERED_PAGE_SIZE = 50;

export function AnsweredQuestions({
  serverId,
  serverIds,
  answered,
  origins,
  visible,
  onToggle,
  compactHeading = false,
  activeQuestionId,
  onRegisterRow,
  onLayoutRow,
}: {
  serverId?: string;
  /** Per-question host id for multi-host answered lists (e.g. All open questions modal). */
  serverIds?: ReadonlyMap<string, string>;
  answered: readonly AgentQuestion[];
  /** The asking thread's title, by question id, for answers lent by a thread beneath. */
  origins?: ReadonlyMap<string, string>;
  visible: boolean;
  onToggle: () => void;
  /** Matches the inline Questions card heading size on standard themes; modal stays md. */
  compactHeading?: boolean;
  activeQuestionId?: string | null;
  onRegisterRow?: (questionId: string, node: View | null) => void;
  onLayoutRow?: (questionId: string, y: number, height: number) => void;
}) {
  const heldCount = useHeldAnswerCount(serverId, answered, serverIds);
  const docked = useIsDockedChrome();
  const useCompactHeading = compactHeading && !docked;
  const [shownLimit, setShownLimit] = useState(ANSWERED_PAGE_SIZE);
  useEffect(() => {
    if (!visible) setShownLimit(ANSWERED_PAGE_SIZE);
  }, [visible]);
  const showMore = useCallback(() => setShownLimit((limit) => limit + ANSWERED_PAGE_SIZE), []);
  const visibleAnswered = visible ? answered.slice(0, shownLimit) : [];
  const remaining = Math.max(0, answered.length - visibleAnswered.length);
  return (
    <View style={styles.answered}>
      <Button
        variant="ghost"
        size={useCompactHeading ? "sm" : "md"}
        leftIcon={visible ? ChevronDown : ChevronRight}
        onPress={onToggle}
        style={styles.answeredToggle}
        textStyle={useCompactHeading ? taskCardStyles.heading : undefined}
        aria-expanded={visible}
        testID="open-questions-answered-toggle"
      >
        {heldCount > 0
          ? `Answered (${answered.length}), ${heldCount} held up`
          : `Answered (${answered.length})`}
      </Button>
      {visible
        ? visibleAnswered.map((question, index) => (
            <AnsweredQuestionRow
              key={question.id}
              serverId={serverIds?.get(question.id) ?? serverId}
              question={question}
              origin={origins?.get(question.id)}
              active={activeQuestionId === question.id}
              deferPreviews={index >= 6}
              onRegisterRow={onRegisterRow}
              onLayoutRow={onLayoutRow}
            />
          ))
        : null}
      {visible && remaining > 0 ? (
        <Button
          variant="ghost"
          size="sm"
          onPress={showMore}
          style={styles.answeredToggle}
          testID="open-questions-answered-show-more"
        >
          {`Show ${Math.min(ANSWERED_PAGE_SIZE, remaining)} more (${remaining} remaining)`}
        </Button>
      ) : null}
    </View>
  );
}

function AnsweredQuestionRow({
  serverId,
  question,
  origin,
  active = false,
  deferPreviews = false,
  onRegisterRow,
  onLayoutRow,
}: {
  serverId?: string;
  question: AgentQuestion;
  /** The asking thread's title, for an answer lent by a thread beneath. */
  origin?: string;
  active?: boolean;
  deferPreviews?: boolean;
  onRegisterRow?: (questionId: string, node: View | null) => void;
  onLayoutRow?: (questionId: string, y: number, height: number) => void;
}) {
  const progress = useAnswerProgress(question);
  const whereabouts = useAnswerWhereabouts(serverId, question);
  const supervisor = supervisorAnswerLabel(question);
  const answeredText = question.answeredAt
    ? answeredMetaText(question, formatTimeAgo(new Date(question.answeredAt)))
    : null;
  const meta = progress ?? answeredText;
  const setNode = useCallback(
    (node: View | null) => onRegisterRow?.(question.id, node),
    [onRegisterRow, question.id],
  );
  const handleLayout = useCallback(
    (event: LayoutChangeEvent) => {
      const { y, height } = event.nativeEvent.layout;
      onLayoutRow?.(question.id, y, height);
    },
    [onLayoutRow, question.id],
  );
  return (
    <View
      ref={setNode}
      onLayout={handleLayout}
      style={[
        styles.question,
        taskCardStyles.proseInset,
        styles.answeredRow,
        active && styles.answeredRowActive,
      ]}
      testID={`answered-question-${question.id}`}
    >
      {origin ? (
        <Text selectable={isNative || undefined} style={styles.meta} numberOfLines={1}>
          {`From ${origin}`}
        </Text>
      ) : null}
      <LinkedText selectable={isNative || undefined} style={styles.answeredTitle}>
        {question.question}
      </LinkedText>
      <Text selectable={isNative || undefined} style={styles.muted}>
        <Text style={styles.label}>{supervisor ? `Answered by ${supervisor}: ` : "Answer: "}</Text>
        <LinkedText>{question.answer}</LinkedText>
      </Text>
      <AnsweredOptionMediaStrip
        question={question}
        serverId={serverId}
        deferPreviews={deferPreviews}
        testIDPrefix={`answered-question-option-media-${question.id}`}
      />
      <AnsweredMediaStrip
        media={question.answerMedia}
        serverId={serverId}
        testIDPrefix={`answered-question-media-${question.id}`}
      />
      {meta ? (
        <View style={styles.metaRow}>
          {progress ? <AnswerProgressSpinner size={12} accent /> : null}
          <Text selectable={isNative || undefined} style={styles.meta}>
            {meta}
            {progress ? null : <AnswerWhereaboutsNote {...whereabouts} />}
          </Text>
        </View>
      ) : null}
      <UnsavedAnswerNotice serverId={serverId} question={question} />
    </View>
  );
}

const HIGHLIGHTED_STATE = { selected: true };

const styles = StyleSheet.create((theme) => ({
  expandButton: {
    height: FLOATING_PANEL_CONTROL_HEIGHT,
    minHeight: FLOATING_PANEL_CONTROL_HEIGHT,
    paddingHorizontal: theme.spacing[3],
    paddingVertical: 0,
    gap: theme.spacing[1.5],
    marginLeft: theme.spacing[1.5],
    borderRadius: theme.shape.panelRadius,
    flexShrink: 0,
  },
  expandButtonHover: hoverStyle({
    backgroundColor: theme.colors.interactionHighlight,
    color: theme.colors.foreground,
  }),
  expandButtonDocked: {
    height: DOCKED_CARD_ACTION_SIZE,
    minHeight: DOCKED_CARD_ACTION_SIZE,
    paddingHorizontal: theme.spacing[2],
    borderRadius: theme.shape.controlRadius,
  },
  expandButtonTouch: {
    height: 44,
    minHeight: 44,
    paddingHorizontal: theme.spacing[3.5],
  },
  expandButtonText: {
    fontSize: theme.fontSize.sm,
    fontWeight: theme.fontWeight.medium,
  },
  topRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: theme.spacing[2],
    width: "100%",
  },
  topMeta: { flex: 1, minWidth: 0 },
  question: { gap: theme.spacing[1.5], paddingVertical: theme.spacing[2] },
  prose: { gap: theme.spacing[1.5], width: "100%", maxWidth: 760 },
  highlighted: { backgroundColor: theme.colors.accentSubtle },
  title: {
    color: theme.colors.foreground,
    fontSize: theme.fontSize.base,
    fontWeight: theme.fontWeight.medium,
    ...(isWeb ? { userSelect: "text" as const } : {}),
  },
  // Every line in this card is something the owner needs to read, so none of it is small print.
  answeredTitle: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.base,
    ...(isWeb ? { userSelect: "text" as const } : {}),
  },
  muted: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.base,
    ...(isWeb ? { userSelect: "text" as const } : {}),
  },
  meta: {
    flexShrink: 1,
    color: theme.colors.foregroundExtraMuted,
    fontSize: theme.fontSize.base,
    ...(isWeb ? { userSelect: "text" as const } : {}),
  },
  metaRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[1.5],
  },
  blocksLabel: { color: theme.colors.foregroundExtraMuted, fontSize: theme.fontSize.base },
  label: { color: theme.colors.foregroundMuted, fontWeight: theme.fontWeight.medium },
  blocks: {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    gap: theme.spacing[1],
  },
  wrappingTask: { flexShrink: 1, maxWidth: "100%" },
  wrappingTaskText: { flexShrink: 1 },
  answered: { paddingTop: theme.spacing[1], alignItems: "flex-start" },
  answeredToggle: { marginLeft: theme.spacing[1] },
  postponedList: { width: "100%" },
  answeredRow: {
    width: "100%",
    borderRadius: theme.borderRadius.md,
  },
  answeredRowActive: {
    backgroundColor: theme.colors.surface1,
  },
  triageRow: { gap: theme.spacing[1], paddingVertical: theme.spacing[2] },
  triageHeaderRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: theme.spacing[2],
    flexWrap: "wrap",
  },
  triagePillSlot: {
    flexShrink: 1,
  },
  triageTitle: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.base,
    ...(isWeb ? { userSelect: "text" as const } : {}),
  },
  triageOverrideHeader: {
    gap: theme.spacing[1],
  },
  triageOverrideHint: {
    color: theme.colors.foregroundExtraMuted,
    fontSize: theme.fontSize.sm,
    ...(isWeb ? { userSelect: "text" as const } : {}),
  },
  confirmContent: { gap: theme.spacing[2] },
  confirmQuestion: {
    color: theme.colors.foreground,
    fontSize: theme.fontSize.base,
    fontWeight: theme.fontWeight.medium,
    ...(isWeb ? { userSelect: "text" as const } : {}),
  },
  confirmBody: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.base,
    lineHeight: 20,
    ...(isWeb ? { userSelect: "text" as const } : {}),
  },
}));
