import {
  questionFingerprint,
  type AgentQuestion,
  type QuestionAnswerUpload,
} from "@getpaseo/protocol/agent-questions";
import { useMutation } from "@tanstack/react-query";
import { ChevronDown, ChevronRight, Clock, ListTodo, Maximize2 } from "lucide-react-native";
import {
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { useConversationHighlight, useConversationTargetStore } from "./conversation-target";
import { Text, View } from "react-native";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import { useShallow } from "zustand/shallow";
import { encodeAttachmentsForSend } from "@/attachments/service";
import type { AttachmentMetadata } from "@/attachments/types";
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
import { isNative, isWeb } from "@/constants/platform";
import { useReportActionError } from "@/hooks/use-action-error";
import { useHostRuntimeClient, useHostRuntimeIsConnected } from "@/runtime/host-runtime";
import type { SupportingCardUpdate } from "@/stores/panel-store/state";
import { useSessionStore } from "@/stores/session-store";
import { SidebarSurfaceContext } from "@/styles/surface-backdrop";
import type { Theme } from "@/styles/theme";
import type { TodoEntry } from "@/types/stream";
import { formatTimeAgo } from "@/utils/time";
import { useVortonTouch } from "@/vorton-touch";
import { QuestionAnswerControls } from "./answer-controls";
import { AnsweredMediaStrip } from "./answer-media-strip";
import { clearQuestionDraftAttachments, questionDraftKey } from "./drafts";
import { QuestionReviewTrail } from "./escalation-ui";
import { ExpandedOpenQuestionsModal, type ExpandedQuestionEntry } from "./expanded-modal";
import { QuestionForgeLinks } from "./forge-links";
import {
  createQuestionForgeShorthand,
  extractQuestionForgeLinks,
  resolveQuestionForgeContext,
  type QuestionForgeContext,
} from "./forge-references";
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
  nextQuestionDisclosureTransition,
  questionDisclosureThreadKey,
  supervisorAnswerLabel,
  triageReviewerLabel,
  type ComposedAnswer,
  type QuestionDisclosureTracker,
} from "./model";
import { QuestionDescription } from "./question-description";
import { QuestionMetaStrip, type QuestionPositionBadge } from "./question-meta";
import { collapseThreadOpenQuestions } from "./single-slot";
import type { SubThreadQuestions } from "./global-model";
import {
  SubThreadOpenQuestions,
  subThreadAnswered,
  subThreadModalEntries,
  useSubThreadQuestions,
} from "./sub-thread-questions";

const EMPTY_QUESTIONS: AgentQuestion[] = [];
const EMPTY_TASKS: TodoEntry[] = [];
const HEADING_ICON = <TaskCardIcon kind="question" />;
/** Shown once every question on the thread has its answer. */
const ANSWERED_ICON = <TaskCardIcon kind="questionsAnswered" />;
const ThemedClockIcon = withUnistyles(Clock);
const mutedTriageIcon = (theme: Theme) => ({ color: theme.colors.foregroundMuted });
const TRIAGE_CLOCK_LEADING = <ThemedClockIcon size={13} uniProps={mutedTriageIcon} />;
const TOUCH_TARGET_BUTTON_STYLE = { minHeight: 44, minWidth: 44 } as const;

export interface AnswerInput extends ComposedAnswer {
  questionId: string;
  /** The version the owner answered, so a question changed meanwhile refuses the answer. */
  shownFingerprint?: string;
  /** The answer box's draft, cleared once the answer is saved. */
  draftKey?: string;
}

export function OpenQuestionsCard({ serverId, agentId }: { serverId: string; agentId: string }) {
  const column = useContext(CardColumnContext);
  const inheritedLayout = useContext(CardDisclosureLayoutContext);
  const layout = inheritedLayout ?? (column ? "sidebar" : "inline");
  const [expanded, setExpanded] = useCardDisclosure("questions");
  const visibleInline = useVisibleInlineQuestionIds(serverId, agentId);
  const dockOverrideIds = useTriageDockOverrideIds(serverId, agentId);
  const { supported, questions, triageQuestions, tasks, readOnly, agent, workspaces } =
    useSessionStore(
      useShallow((state) => {
        const session = state.sessions[serverId];
        const current = session?.agentDetails.get(agentId) ?? session?.agents.get(agentId);
        return {
          supported: session?.serverInfo?.features?.agentQuestions === true,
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
  // Only suppress questions that are already visible inline when this card sits in the
  // bottom-of-conversation ("inline") dock; left and right sidebars always keep the full list.
  const open = useMemo(
    () =>
      layout === "inline" && visibleInline.size > 0
        ? groups.open.filter((question) => !visibleInline.has(question.id))
        : groups.open,
    [groups.open, layout, visibleInline],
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
  // Threads beneath this one lend their questions, so one waiting there opens this card too.
  const subThreads = useSubThreadQuestions(serverId, agentId);
  const subOpenCount = useMemo(
    () => subThreads.reduce((count, thread) => count + thread.open.length, 0),
    [subThreads],
  );
  const activeOpenCount = groups.open.length + triageQuestions.length + subOpenCount;
  // Auto-minimize when arriving on a thread with 0 open questions OR when the last open question
  // finishes (`> 0 -> 0`), and auto-expand when open questions are waiting (`0 -> > 0` or arrival
  // with open questions).
  useEffect(() => {
    const result = nextQuestionDisclosureTransition(disclosureTrackerRef.current, {
      threadKey: questionDisclosureThreadKey(serverId, agentId),
      openCount: activeOpenCount,
      ready: supported && agent !== undefined,
    });
    disclosureTrackerRef.current = result.tracker;
    if (result.action === "collapse") {
      collapseThreadOpenQuestions();
      useConversationTargetStore.getState().clearQuestionHighlight(serverId, agentId);
      setAutoCollapseNonce((count) => count + 1);
    } else if (result.action === "expand") {
      setExpanded(true);
    }
  }, [activeOpenCount, agent, agentId, serverId, setExpanded, supported]);
  const ownCount = open.length + visibleTriage.length + groups.answered.length;
  if (!supported || ownCount + subThreads.length === 0) {
    return null;
  }
  return (
    <OpenQuestionsContent
      serverId={serverId}
      agentId={agentId}
      surface={layout === "inline" ? "dock" : "sidebar"}
      expanded={expanded}
      setExpanded={setExpanded}
      autoCollapseNonce={autoCollapseNonce}
      open={open}
      allOpen={groups.open}
      triageQuestions={visibleTriage}
      answered={groups.answered}
      subThreads={subThreads}
      subOpenCount={subOpenCount}
      tasks={tasks}
      readOnly={readOnly}
      forgeContext={forgeContext}
    />
  );
}

function OpenQuestionsContent({
  serverId,
  agentId,
  surface,
  expanded,
  setExpanded,
  autoCollapseNonce,
  open,
  allOpen,
  triageQuestions,
  answered,
  subThreads,
  subOpenCount,
  tasks,
  readOnly,
  forgeContext,
}: {
  serverId: string;
  agentId: string;
  surface: "dock" | "sidebar";
  expanded: boolean;
  setExpanded: (update: SupportingCardUpdate) => void;
  autoCollapseNonce: number;
  open: AgentQuestion[];
  allOpen: AgentQuestion[];
  triageQuestions: AgentQuestion[];
  answered: AgentQuestion[];
  /** Threads beneath this one with questions; theirs follow this thread's own. */
  subThreads: readonly SubThreadQuestions[];
  subOpenCount: number;
  tasks: TodoEntry[];
  readOnly: boolean;
  forgeContext?: QuestionForgeContext | null;
}) {
  const toggle = useCallback(() => {
    setExpanded(!expanded);
  }, [expanded, setExpanded]);
  const [modalOpen, setModalOpen] = useState(false);
  const openModal = useCallback(() => setModalOpen(true), []);
  const closeModal = useCallback(() => setModalOpen(false), []);
  // "Open" in the global card lands here with its question expanded and highlighted (#660).
  const target = useConversationHighlight(serverId, agentId);
  const rawFocusedId = target?.kind === "question" ? target.id : null;
  const focusedIsOpen =
    rawFocusedId !== null &&
    (allOpen.some((question) => question.id === rawFocusedId) ||
      triageQuestions.some((question) => question.id === rawFocusedId));
  const focusedId = focusedIsOpen ? rawFocusedId : null;
  useEffect(() => {
    if (focusedId) {
      setExpanded(true);
    }
  }, [focusedId, setExpanded]);
  const [showAnswered, setShowAnswered] = useState(false);
  const toggleAnswered = useCallback(() => setShowAnswered((value) => !value), []);
  const lastCollapseNonceRef = useRef(autoCollapseNonce);
  useEffect(() => {
    if (autoCollapseNonce === lastCollapseNonceRef.current) return;
    lastCollapseNonceRef.current = autoCollapseNonce;
    setModalOpen(false);
    setShowAnswered(false);
  }, [autoCollapseNonce]);
  const { canAnswer, pendingId, answer } = useQuestionAnswer(serverId, agentId, readOnly);
  const {
    supported: dismissSupported,
    canDismiss,
    pendingId: dismissingId,
    dismiss,
  } = useQuestionDismiss(serverId, agentId, readOnly);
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
          pending: pendingId === question.id,
          onAnswer: answer,
        },
        dismissState: {
          supported: dismissSupported,
          canDismiss,
          pending: dismissingId === question.id,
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
      dismissingId,
      forgeContext,
      pendingId,
      readOnly,
      serverId,
      tasks,
    ],
  );
  // The full view lists sub-thread questions after this thread's own, and every answered one.
  const modalEntries = useMemo(
    () => [...ownModalEntries, ...subThreadModalEntries(serverId, subThreads, closeModal)],
    [closeModal, ownModalEntries, serverId, subThreads],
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
  const ownerCount = open.length + subOpenCount;
  const unansweredCount = ownerCount + triageQuestions.length;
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
  const triage = useMemo(() => <CardTriageStrip summary={summary} />, [summary]);
  // With nothing waiting there is nothing to unfold: the heading stays, without arrow. Answered
  // questions stay reachable through a quiet heading button that opens the full view on them.
  const hasUnanswered = unansweredCount > 0;
  const bodyVisible = expanded && hasUnanswered;
  let headingAction: ReactNode = null;
  if (hasUnanswered) {
    headingAction = (
      <TaskCardAction
        iconOnly
        leftIcon={Maximize2}
        onPress={openModal}
        accessibilityLabel="Expand open questions"
        tooltipDescription="Open in full-screen focus view"
        testID="open-questions-expand"
      />
    );
  } else if (allAnswered.length > 0) {
    headingAction = (
      <TaskCardAction
        onPress={openModal}
        accessibilityLabel={`Show ${allAnswered.length} answered ${
          allAnswered.length === 1 ? "question" : "questions"
        }`}
        testID="open-questions-answered-open"
      >
        {`Answered (${allAnswered.length})`}
      </TaskCardAction>
    );
  }
  return (
    <>
      <SidebarSurfaceContext.Provider value>
        <TaskCard flushBody testID="open-questions-card" bodyVisible={bodyVisible}>
          <TaskCardHeader>
            <CardDisclosure
              icon={hasUnanswered ? HEADING_ICON : ANSWERED_ICON}
              title="Questions"
              expanded={bodyVisible}
              onPress={toggle}
              fixed={!hasUnanswered}
              count={triage}
              testID="open-questions-toggle"
            />
            {headingAction ? <TaskCardActions>{headingAction}</TaskCardActions> : null}
          </TaskCardHeader>
          {bodyVisible ? (
            <View>
              {open.map((question, index) => (
                <OpenQuestion
                  key={question.id}
                  serverId={serverId}
                  question={question}
                  tasks={tasks}
                  first={index === 0}
                  canAnswer={canAnswer}
                  pending={pendingId === question.id}
                  onAnswer={answer}
                  canDismiss={canDismiss}
                  dismissing={dismissingId === question.id}
                  onDismiss={dismissSupported && !readOnly ? dismiss : undefined}
                  forgeContext={forgeContext}
                  highlighted={question.id === focusedId}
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
                  pending={pendingId === question.id}
                  onAnswer={answer}
                  canDismiss={canDismiss}
                  dismissing={dismissingId === question.id}
                  onDismiss={dismissSupported && !readOnly ? dismiss : undefined}
                  forgeContext={forgeContext}
                  readOnly={readOnly}
                />
              ))}
              {subThreads.map((thread, index) => (
                <SubThreadOpenQuestions
                  key={thread.agentId}
                  serverId={serverId}
                  thread={thread}
                  first={index === 0 && open.length + triageQuestions.length === 0}
                />
              ))}
              {answered.length > 0 ? (
                <AnsweredQuestions
                  serverId={serverId}
                  answered={answered}
                  visible={showAnswered}
                  onToggle={toggleAnswered}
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
        entries={modalEntries}
        answered={allAnswered}
        answeredOrigins={lent.origins}
        answeredOpen={!hasUnanswered}
        initialFocusedKey={focusedId}
      />
    </>
  );
}

const ANSWER_EXT_BY_MIME: Readonly<Record<string, string>> = {
  "image/png": ".png",
  "image/jpeg": ".jpg",
  "image/gif": ".gif",
  "image/webp": ".webp",
  "image/avif": ".avif",
};

function normalizedAnswerUploadFileName(attachment: AttachmentMetadata, mimeType: string): string {
  const mime = mimeType.trim().toLowerCase();
  const ext = ANSWER_EXT_BY_MIME[mime] ?? ".png";
  const raw = attachment.fileName?.trim() || `image-${attachment.id}`;
  const withoutExt = raw.replace(/\.[a-z0-9]+$/i, "");
  return `${withoutExt || "image"}${ext}`;
}

async function uploadAnswerAttachments(
  client: NonNullable<ReturnType<typeof useHostRuntimeClient>>,
  serverId: string,
  attachments: readonly AttachmentMetadata[],
  cache: Map<string, QuestionAnswerUpload>,
): Promise<QuestionAnswerUpload[]> {
  const uploads: QuestionAnswerUpload[] = [];
  for (const attachment of attachments) {
    const cacheKey = `${serverId}:${attachment.id}`;
    const cached = cache.get(cacheKey);
    if (cached) {
      uploads.push(cached);
      continue;
    }
    const encoded = await encodeAttachmentsForSend([attachment]);
    const payload = encoded?.[0];
    if (!payload) {
      throw new Error("An attached photo could not be read for upload.");
    }
    const binary = atob(payload.data);
    const bytes = Uint8Array.from(binary, (character) => character.charCodeAt(0));
    const result = await client.uploadFile({
      fileName: normalizedAnswerUploadFileName(attachment, payload.mimeType),
      mimeType: payload.mimeType,
      bytes,
    });
    if (!result.file) {
      throw new Error(result.error ?? "An attached photo could not be uploaded.");
    }
    const uploaded: QuestionAnswerUpload = {
      id: result.file.id,
      fileName: result.file.fileName,
      mimeType: result.file.mimeType,
      size: result.file.size,
    };
    cache.set(cacheKey, uploaded);
    uploads.push(uploaded);
  }
  return uploads;
}

/**
 * Answers go to the thread that asked; one answer per thread is in flight at a time. A failed
 * answer is reported as a toast and the typed draft stays in place for a retry.
 */
export function useQuestionAnswer(serverId: string, agentId: string, readOnly: boolean) {
  const client = useHostRuntimeClient(serverId);
  const connected = useHostRuntimeIsConnected(serverId);
  const reportError = useReportActionError();
  const uploadedCacheRef = useRef<Map<string, QuestionAnswerUpload>>(new Map());
  const mutation = useMutation({
    mutationFn: async ({
      questionId,
      answer,
      attachments,
      draftKey: _draftKey,
      ...details
    }: AnswerInput) => {
      if (!client || !connected || readOnly)
        throw new Error("Reconnect to an active thread before answering.");
      const uploaded = attachments?.length
        ? await uploadAnswerAttachments(client, serverId, attachments, uploadedCacheRef.current)
        : undefined;
      try {
        return await client.answerAgentQuestion(agentId, questionId, answer, {
          ...details,
          ...(uploaded?.length ? { attachments: uploaded } : {}),
        });
      } catch (error) {
        // Evict cached upload IDs if the server rejected or failed after uploads finished
        // so a retry uploads fresh bytes rather than reusing a missing/rejected upload ID.
        for (const attachment of attachments ?? []) {
          uploadedCacheRef.current.delete(`${serverId}:${attachment.id}`);
        }
        throw error;
      }
    },
    onSuccess: (_questions, variables) => {
      for (const attachment of variables.attachments ?? []) {
        uploadedCacheRef.current.delete(`${serverId}:${attachment.id}`);
      }
      if (variables.draftKey) clearQuestionDraftAttachments(variables.draftKey);
      useConversationTargetStore
        .getState()
        .clearQuestionHighlight(serverId, agentId, variables.questionId);
      useTriageOverrideStore
        .getState()
        .close(inlineVisibilityThreadKey(serverId, agentId), variables.questionId);
    },
    onError: reportError,
    retry: false,
  });
  return {
    canAnswer: connected && !readOnly && !mutation.isPending,
    pendingId: mutation.isPending ? mutation.variables?.questionId : undefined,
    answer: mutation.mutate,
  };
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
  const client = useHostRuntimeClient(serverId);
  const connected = useHostRuntimeIsConnected(serverId);
  const reportError = useReportActionError();
  const mutation = useMutation({
    mutationFn: async (questionId: string) => {
      if (!client || !connected || readOnly)
        throw new Error("Reconnect to an active thread before deleting.");
      return client.dismissAgentQuestion(agentId, questionId);
    },
    onSuccess: (_questions, questionId) => {
      useConversationTargetStore.getState().clearQuestionHighlight(serverId, agentId, questionId);
      useTriageOverrideStore
        .getState()
        .close(inlineVisibilityThreadKey(serverId, agentId), questionId);
    },
    onError: reportError,
    retry: false,
  });
  return {
    supported,
    canDismiss: supported && connected && !readOnly && !mutation.isPending,
    pendingId: mutation.isPending ? mutation.variables : undefined,
    dismiss: mutation.mutateAsync,
  };
}

function DeleteQuestionModal({
  visible,
  question,
  disabled,
  loading,
  onCancel,
  onConfirm,
  testIDPrefix,
}: {
  visible: boolean;
  question: AgentQuestion;
  disabled: boolean;
  loading: boolean;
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
          loading={loading}
          onPress={onConfirm}
          testID={`${testIDPrefix}-delete-confirm-${question.id}`}
        >
          Delete question
        </Button>
      </ActionFooter>
    ),
    [disabled, loading, onCancel, onConfirm, question.id, testIDPrefix],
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
  question,
  tasks,
  first,
  canAnswer,
  pending,
  onAnswer,
  canDismiss = false,
  dismissing = false,
  onDismiss,
  onShowTasks,
  context,
  forgeContext,
  position,
  highlighted = false,
  testIDPrefix = "open-question",
}: {
  serverId?: string;
  question: AgentQuestion;
  tasks: readonly TodoEntry[];
  first: boolean;
  canAnswer: boolean;
  pending: boolean;
  onAnswer: (input: AnswerInput) => void;
  canDismiss?: boolean;
  dismissing?: boolean;
  onDismiss?: (questionId: string) => Promise<unknown>;
  /** Where a blocked task leads; by default, this thread's Tasks card. */
  onShowTasks?: () => void;
  /** Shown above the question when it is listed outside its own thread. */
  context?: ReactNode;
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
  const [confirmDeleteOpen, setConfirmDeleteOpen] = useState(false);
  const openDeleteConfirm = useCallback(() => setConfirmDeleteOpen(true), []);
  const closeDeleteConfirm = useCallback(() => setConfirmDeleteOpen(false), []);
  const confirmDelete = useCallback(async () => {
    if (!onDismiss) return;
    try {
      await onDismiss(question.id);
      clearQuestionDraftAttachments(questionDraftKey(serverId, question));
      setConfirmDeleteOpen(false);
    } catch {
      // useQuestionDismiss reports the error toast; leave the modal open for retry or cancel.
    }
  }, [onDismiss, question, serverId]);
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
      {/* The words keep a readable line in a wide view; everything else uses the full width. */}
      <View style={styles.prose}>
        <QuestionMetaStrip question={question} position={position} testIDPrefix={testIDPrefix} />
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
      <QuestionAnswerControls
        serverId={serverId}
        question={question}
        canAnswer={canAnswer}
        pending={pending}
        onAnswer={answer}
        canDismiss={canDismiss}
        dismissing={dismissing}
        onRequestDismiss={onDismiss ? openDeleteConfirm : undefined}
        shorthand={shorthand}
        testIDPrefix={testIDPrefix}
      />
      {onDismiss ? (
        <DeleteQuestionModal
          visible={confirmDeleteOpen}
          question={question}
          disabled={!canDismiss || pending || dismissing}
          loading={dismissing}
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
  return (
    <View style={styles.blocks}>
      <Text style={styles.blocksLabel}>Blocks</Text>
      {blocks.map((task) => (
        <Button
          key={task.id}
          variant="outline"
          size="md"
          leftIcon={ListTodo}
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
  pending,
  onAnswer,
  canDismiss = false,
  dismissing = false,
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
  pending: boolean;
  onAnswer: (input: AnswerInput) => void;
  canDismiss?: boolean;
  dismissing?: boolean;
  onDismiss?: (questionId: string) => Promise<unknown>;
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
        pending={pending}
        onAnswer={onAnswer}
        canDismiss={canDismiss}
        dismissing={dismissing}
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
    </View>
  );
}

export function AnsweredQuestions({
  serverId,
  answered,
  origins,
  visible,
  onToggle,
}: {
  serverId?: string;
  answered: readonly AgentQuestion[];
  /** The asking thread's title, by question id, for answers lent by a thread beneath. */
  origins?: ReadonlyMap<string, string>;
  visible: boolean;
  onToggle: () => void;
}) {
  return (
    <View style={styles.answered}>
      <Button
        variant="ghost"
        size="md"
        leftIcon={visible ? ChevronDown : ChevronRight}
        onPress={onToggle}
        style={styles.answeredToggle}
        aria-expanded={visible}
        testID="open-questions-answered-toggle"
      >
        {`Answered (${answered.length})`}
      </Button>
      {visible
        ? answered.map((question) => {
            const supervisor = supervisorAnswerLabel(question);
            const origin = origins?.get(question.id);
            return (
              <View
                key={question.id}
                style={[styles.question, taskCardStyles.proseInset]}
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
                  <Text style={styles.label}>
                    {supervisor ? `Answered by ${supervisor}: ` : "Answer: "}
                  </Text>
                  <LinkedText>{question.answer}</LinkedText>
                </Text>
                <AnsweredMediaStrip
                  media={question.answerMedia}
                  serverId={serverId}
                  testIDPrefix={`answered-question-media-${question.id}`}
                />
                {question.answeredAt ? (
                  <Text selectable={isNative || undefined} style={styles.meta}>
                    {answeredMetaText(
                      question,
                      formatTimeAgo(new Date(question.answeredAt ?? question.askedAt)),
                    )}
                  </Text>
                ) : null}
              </View>
            );
          })
        : null}
    </View>
  );
}

const HIGHLIGHTED_STATE = { selected: true };

const styles = StyleSheet.create((theme) => ({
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
    color: theme.colors.foregroundExtraMuted,
    fontSize: theme.fontSize.base,
    ...(isWeb ? { userSelect: "text" as const } : {}),
  },
  blocksLabel: { color: theme.colors.foregroundExtraMuted, fontSize: theme.fontSize.base },
  label: { color: theme.colors.foregroundMuted, fontWeight: theme.fontWeight.medium },
  blocks: {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    gap: theme.spacing[1],
  },
  answered: { paddingTop: theme.spacing[1], alignItems: "flex-start" },
  answeredToggle: { marginLeft: theme.spacing[1] },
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
