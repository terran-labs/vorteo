import { router } from "expo-router";
import { ArrowUpRight, Maximize2 } from "lucide-react-native";
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Text, View, type GestureResponderEvent } from "react-native";
import { useVortonTouch } from "@/vorton-touch";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import { TaskCardIcon } from "@/agent-stream/task-card-icon";
import { OwnerUnlockDialog } from "@/components/settings/owner-lock";
import { GlobalCard } from "@/components/sidebar/global-card-shell";
import { useSidebarActionSize } from "@/components/sidebar/use-sidebar-action-size";
import { Button } from "@/components/ui/button";
import { FadeText } from "@/components/ui/fade-text";
import { LoadingSpinner } from "@/components/ui/loading-spinner";
import { PressHighlight } from "@/components/ui/press-highlight";
import { Tooltip, TooltipContent, TooltipText, TooltipTrigger } from "@/components/ui/tooltip";
import { useIsCompactFormFactor } from "@/constants/layout";
import { isNative, isWeb } from "@/constants/platform";
import { selectPendingArchiveAgentIds, usePendingArchiveState } from "@/hooks/use-archive-agent";
import { useHosts } from "@/runtime/host-runtime";
import { useShallow } from "zustand/shallow";
import { usePanelStore } from "@/stores/panel-store";
import { SUPPORTING_CARD_DEFAULTS } from "@/stores/panel-store/state";
import { ThreadProjectBadge } from "@/projects/thread-project-badge";
import { useSessionStore } from "@/stores/session-store";
import { ArtifactLinkProvider } from "@/previews/inline-artifact";
import { filledHoverStyle, hoverStyle } from "@/styles/hover";
import type { Theme } from "@/styles/theme";
import { navigateToAgent } from "@/utils/navigate-to-agent";
import type { AgentQuestion } from "@getpaseo/protocol/agent-questions";
import { openConversationTarget } from "./conversation-target";
import { ExpandedOpenQuestionsModal, type ExpandedQuestionEntry } from "./expanded-modal";
import { clearQuestionFocusRequest, useQuestionFocusRequest } from "./focus-request";
import { ApprovalItem } from "./approval-item";
import {
  collectGlobalOpenQuestions,
  collectThreadApprovals,
  collectThreadQuestions,
  globalOpenQuestionCount,
  selectNextGlobalQuestionTarget,
  type NextGlobalQuestionTarget,
  type QuestionHostInput,
  type ThreadApproval,
  type ThreadQuestions,
} from "./global-model";
import {
  InstallationUpdateItem,
  installationUpdateLine,
  installationUpdateWaits,
  useInstallationUpdate,
  type InstallationUpdateState,
} from "./installation-update";
import { onGlobalQuestionsExpanded, onGoToThreadFromGlobal } from "./single-slot";
import { isSystemFaultRow, systemRowLine, type SystemRow } from "./system-rows";
import { useOpenSystemRow, useSystemRows } from "./use-system-rows";

const HEADING_ICON = <TaskCardIcon kind="question" size={14} />;
const FAULT_ICON = <TaskCardIcon kind="systemAttention" size={14} />;
const ThemedMaximize = withUnistyles(Maximize2);
const ThemedArrowUpRight = withUnistyles(ArrowUpRight);
const mutedIcon = (theme: Theme) => ({ color: theme.colors.foregroundMuted });
const ThemedSpinner = withUnistyles(LoadingSpinner);

/**
 * 1-click quick pill rendered as a DOM sibling (never nested inside another button).
 * Jumps directly to the oldest-waiting FIFO question thread and opens its thread question card.
 */
function SidebarNextQuestionPill({
  target,
  onPress,
}: {
  target: NextGlobalQuestionTarget;
  onPress: () => void;
}) {
  const handlePress = useCallback(
    (event: GestureResponderEvent) => {
      event.stopPropagation?.();
      onPress();
    },
    [onPress],
  );
  const label = target.kind === "question" ? "Open next question" : "Open next approval";
  const pillStyle = useMemo(() => [styles.nextQuestionPill, styles.nextQuestionPillHoverable], []);
  return (
    <Tooltip enabledOnDesktop enabledOnMobile={false}>
      <TooltipTrigger asChild>
        <PressHighlight
          onPress={handlePress}
          style={pillStyle}
          accessibilityRole="button"
          accessibilityLabel={`${label}: ${target.threadTitle}`}
          testID="global-open-questions-next"
        >
          <Text style={styles.nextQuestionPillText} numberOfLines={1}>
            Next
          </Text>
          {isWeb ? (
            <ArrowUpRight size={11} color="currentColor" />
          ) : (
            <ThemedArrowUpRight size={11} uniProps={mutedIcon} />
          )}
        </PressHighlight>
      </TooltipTrigger>
      <TooltipContent side="top" offset={6}>
        <TooltipText label={label} description={`${target.threadTitle} — ${target.summary}`} />
      </TooltipContent>
    </Tooltip>
  );
}

/** Compact sidebar-row icon action matching the New Workspace / Focus buttons above. */
function SidebarExpandQuestionsButton({ onPress }: { onPress: () => void }) {
  const actionSize = useSidebarActionSize();
  const handlePress = useCallback(
    (event: GestureResponderEvent) => {
      event.stopPropagation?.();
      onPress();
    },
    [onPress],
  );
  const buttonStyle = useMemo(
    () => [styles.expandActionButton, actionSize, styles.expandActionButtonHoverable],
    [actionSize],
  );
  return (
    <Tooltip enabledOnDesktop enabledOnMobile={false}>
      <TooltipTrigger asChild>
        <PressHighlight
          onPress={handlePress}
          style={buttonStyle}
          accessibilityRole="button"
          accessibilityLabel="Expand all open questions"
          testID="global-open-questions-expand"
        >
          {isWeb ? (
            <Maximize2 size={14} color="currentColor" />
          ) : (
            <ThemedMaximize size={14} uniProps={mutedIcon} />
          )}
        </PressHighlight>
      </TooltipTrigger>
      <TooltipContent side="top" offset={6}>
        <TooltipText
          label="Expand all open questions"
          description="Open in full-screen focus view"
        />
      </TooltipContent>
    </Tooltip>
  );
}

type SessionState = ReturnType<typeof useSessionStore.getState>;
type HostSession = NonNullable<SessionState["sessions"][string]>;
/** Per question-enabled host: its id, agents and workspaces, flattened for a shallow compare. */
type HostQuestionSources = Array<string | HostSession["agents"] | HostSession["workspaces"]>;

// Stream events rewrite the session store many times a second without touching agents or
// workspaces, so the card selects only those maps; an unchanged list keeps the card still.
function selectQuestionSources(state: SessionState): HostQuestionSources {
  const sources: HostQuestionSources = [];
  for (const [serverId, session] of Object.entries(state.sessions)) {
    if (!session?.serverInfo?.features?.agentQuestions) continue;
    sources.push(serverId, session.agents, session.workspaces);
  }
  return sources;
}

/** Every thread's waiting questions on every connected host, answerable without opening it. */
export function useThreadQuestions(): ThreadQuestions[] {
  const sources = useSessionStore(useShallow(selectQuestionSources));
  const hosts = useHosts();
  const pending = usePendingArchiveState();
  return useMemo(() => {
    const labels = new Map(hosts.map((host) => [host.serverId, host.label]));
    const inputs: QuestionHostInput[] = [];
    for (let index = 0; index < sources.length; index += 3) {
      const serverId = sources[index] as string;
      inputs.push({
        serverId,
        hostLabel: labels.get(serverId) ?? serverId,
        agents: (sources[index + 1] as HostSession["agents"]).values(),
        workspaces: sources[index + 2] as HostSession["workspaces"],
        pendingArchive: selectPendingArchiveAgentIds(pending, serverId),
      });
    }
    return collectThreadQuestions(inputs);
  }, [hosts, pending, sources]);
}

// Hosts that record who created each thread; only their approvals can be routed to the owner.
function selectApprovalSources(state: SessionState): HostQuestionSources {
  const sources: HostQuestionSources = [];
  for (const [serverId, session] of Object.entries(state.sessions)) {
    if (!session?.serverInfo?.features?.agentCreatedBy) continue;
    sources.push(serverId, session.agents, session.workspaces);
  }
  return sources;
}

/** Tool approvals no supervising thread can answer, on every connected host (#659). */
export function useThreadApprovals(): ThreadApproval[] {
  const sources = useSessionStore(useShallow(selectApprovalSources));
  const hosts = useHosts();
  const pending = usePendingArchiveState();
  return useMemo(() => {
    const labels = new Map(hosts.map((host) => [host.serverId, host.label]));
    const inputs: QuestionHostInput[] = [];
    for (let index = 0; index < sources.length; index += 3) {
      const serverId = sources[index] as string;
      inputs.push({
        serverId,
        hostLabel: labels.get(serverId) ?? serverId,
        agents: (sources[index + 1] as HostSession["agents"]).values(),
        workspaces: sources[index + 2] as HostSession["workspaces"],
        pendingArchive: selectPendingArchiveAgentIds(pending, serverId),
        approvalsSupported: true,
      });
    }
    return collectThreadApprovals(inputs);
  }, [hosts, pending, sources]);
}

function ModalQuestionContext({
  thread,
  question,
  origin,
  onBeforeNavigate,
}: {
  thread: ThreadQuestions;
  question: AgentQuestion;
  origin: string;
  onBeforeNavigate: () => void;
}) {
  const openInThread = useCallback(
    (target: AgentQuestion) => {
      onGoToThreadFromGlobal();
      onBeforeNavigate();
      openConversationTarget(
        {
          serverId: thread.serverId,
          agentId: thread.agentId,
          kind: "question",
          id: target.id,
          seq: target.askedSeq ?? null,
          epoch: target.askedEpoch ?? null,
        },
        navigateToAgent,
      );
    },
    [onBeforeNavigate, thread.agentId, thread.serverId],
  );
  return (
    <QuestionContext
      question={question}
      threadTitle={thread.threadTitle}
      origin={origin}
      thread={thread}
      onOpen={openInThread}
    />
  );
}

/**
 * Every waiting question, oldest first across threads, and the waiting approvals, as the
 * All open questions modal and the full-page view show them.
 */
export function useGlobalOpenQuestionsFeed(onBeforeNavigate?: () => void): OpenQuestionsFeed {
  const threads = useThreadQuestions();
  const approvals = useThreadApprovals();
  const beforeNavigate = useCallback(() => onBeforeNavigate?.(), [onBeforeNavigate]);
  return useOpenQuestionEntries(threads, approvals, beforeNavigate);
}

interface OpenQuestionsFeed {
  entries: ExpandedQuestionEntry[];
  approvals: ThreadApproval[];
  /** What the view lists above the questions: a waiting update, system items, then approvals. */
  leadingContent: ReactNode;
  /** How many of those wait for the owner; an install in progress is listed but not counted. */
  leadingCount: number;
}

/** A failed automatic update is the one update row that is a fault. */
function updateFailed(update: InstallationUpdateState | null): boolean {
  return update?.entry.kind === "notice" && update.entry.upgrade.status === "failed";
}

function useOpenQuestionEntries(
  threads: readonly ThreadQuestions[],
  approvals: ThreadApproval[],
  beforeNavigate: () => void,
): OpenQuestionsFeed {
  const update = useInstallationUpdate();
  const system = useSystemRows(update);
  const systemOpen = useOpenSystemRow(system.rows, beforeNavigate);
  const entries = useMemo<ExpandedQuestionEntry[]>(
    () =>
      collectGlobalOpenQuestions(threads).map(({ key, thread, question }) => {
        const origin = [thread.projectLabel, thread.hostLabel].filter(Boolean).join(" · ");
        return {
          key,
          serverId: thread.serverId,
          agentId: thread.agentId,
          question,
          tasks: thread.tasks,
          readOnly: false,
          forgeContext: thread.forgeContext,
          onShowTasks: () => {
            beforeNavigate();
            navigateToAgent({ serverId: thread.serverId, agentId: thread.agentId });
          },
          context: (
            <ModalQuestionContext
              thread={thread}
              question={question}
              origin={origin}
              onBeforeNavigate={beforeNavigate}
            />
          ),
          searchContext: `${thread.threadTitle} ${origin}`,
          railSubtitle: [thread.threadTitle, thread.projectLabel].filter(Boolean).join(" · "),
        };
      }),
    [beforeNavigate, threads],
  );
  const leadingContent = useMemo(
    () => (
      <>
        {update ? (
          <View style={styles.modalUpdate}>
            <InstallationUpdateItem {...update} onBeforeNavigate={beforeNavigate} />
          </View>
        ) : null}
        {system.rows.length > 0 ? (
          <View style={styles.modalUpdate}>
            {system.rows.map((row) => (
              <SystemRowItem key={row.key} row={row} onOpen={systemOpen.open} />
            ))}
          </View>
        ) : null}
        <OwnerUnlockDialog visible={systemOpen.unlockVisible} onClose={systemOpen.closeUnlock} />
        {approvals.length > 0 ? (
          <View style={styles.modalApprovals}>
            {approvals.map((approval, index) => (
              <ArtifactLinkProvider
                key={approval.key}
                serverId={approval.serverId}
                agentId={approval.agentId}
                lazy
              >
                <ApprovalItem
                  approval={approval}
                  first={index === 0}
                  onBeforeNavigate={beforeNavigate}
                />
              </ArtifactLinkProvider>
            ))}
          </View>
        ) : null}
      </>
    ),
    [approvals, beforeNavigate, system.rows, systemOpen, update],
  );
  const leadingCount =
    approvals.length + system.count + Number(update ? installationUpdateWaits(update.entry) : 0);
  return { entries, approvals, leadingContent, leadingCount };
}

/** Opens the full-page Open questions view from the modal header. */
function FullPageQuestionsButton({ onPress }: { onPress: () => void }) {
  return (
    <Tooltip enabledOnDesktop enabledOnMobile={false}>
      <TooltipTrigger asChild>
        <Button
          variant="ghost"
          size="sm"
          leftIcon={Maximize2}
          onPress={onPress}
          accessibilityLabel="Open all open questions as a full page"
          testID="global-open-questions-full-page"
        />
      </TooltipTrigger>
      <TooltipContent side="bottom">
        <TooltipText label="Full page" />
      </TooltipContent>
    </Tooltip>
  );
}

/** The All open questions modal over the global list, optionally opened on one question. */
function GlobalOpenQuestionsModal({
  threads,
  approvals,
  visible,
  onClose,
  onBeforeNavigate,
  initialFocusedKey,
}: {
  threads: readonly ThreadQuestions[];
  approvals: ThreadApproval[];
  visible: boolean;
  onClose: () => void;
  onBeforeNavigate?: () => void;
  initialFocusedKey?: string | null;
}) {
  const beforeModalNavigate = useCallback(() => {
    onClose();
    onBeforeNavigate?.();
  }, [onBeforeNavigate, onClose]);
  const { entries, leadingContent, leadingCount } = useOpenQuestionEntries(
    threads,
    approvals,
    beforeModalNavigate,
  );
  const openFullPage = useCallback(() => {
    beforeModalNavigate();
    router.navigate("/questions");
  }, [beforeModalNavigate]);
  const headerActions = useMemo(
    () => <FullPageQuestionsButton onPress={openFullPage} />,
    [openFullPage],
  );
  return (
    <ExpandedOpenQuestionsModal
      visible={visible}
      onClose={onClose}
      title="All open questions"
      entries={entries}
      leadingContent={leadingContent}
      leadingCount={leadingCount}
      initialFocusedKey={initialFocusedKey}
      headerActions={headerActions}
      testID="global-open-questions-modal"
    />
  );
}

function RequestedQuestionModalBody({ focusedKey }: { focusedKey: string }) {
  const threads = useThreadQuestions();
  const approvals = useThreadApprovals();
  return (
    <GlobalOpenQuestionsModal
      threads={threads}
      approvals={approvals}
      visible
      onClose={clearQuestionFocusRequest}
      initialFocusedKey={focusedKey}
    />
  );
}

/**
 * Opens All open questions on the question a notification tap named. Mounted at the app root,
 * because the sidebar card is not rendered on every screen. The list is read only while open.
 */
export function RequestedQuestionModal() {
  const requestedKey = useQuestionFocusRequest((state) => state.requestedKey);
  return requestedKey ? <RequestedQuestionModalBody focusedKey={requestedKey} /> : null;
}

export function GlobalOpenQuestionsCard({ onBeforeNavigate }: { onBeforeNavigate?: () => void }) {
  const threads = useThreadQuestions();
  const approvals = useThreadApprovals();
  const update = useInstallationUpdate();
  // A waiting update is one more question; an install in progress is listed without counting.
  const updateWaits = update ? installationUpdateWaits(update.entry) : false;
  // The installation's own items are rows of this list too, each counted once.
  const system = useSystemRows(update);
  const systemOpen = useOpenSystemRow(system.rows, onBeforeNavigate);
  const count = globalOpenQuestionCount(threads, approvals) + Number(updateWaits) + system.count;
  // Only something broken changes the count's tone; a decision reads as any other question.
  const fault = system.fault || updateFailed(update);
  const isCompact = useIsCompactFormFactor();
  const globalExpanded = usePanelStore(
    (state) =>
      state.supportingCardExpanded.globalQuestions ?? SUPPORTING_CARD_DEFAULTS.globalQuestions,
  );
  const prevGlobalExpandedRef = useRef<boolean | null>(null);
  // Desktop: opening this card closes the thread's question card, so only one stays open.
  useEffect(() => {
    const previous = prevGlobalExpandedRef.current;
    prevGlobalExpandedRef.current = globalExpanded;
    if (previous === false && globalExpanded) {
      onGlobalQuestionsExpanded({ isCompact });
    }
  }, [globalExpanded, isCompact]);
  // `key` is the question the full view opens on; null opens it at the top.
  const [modal, setModal] = useState<{ key: string | null } | null>(null);
  const openModal = useCallback(() => setModal({ key: null }), []);
  const openModalAt = useCallback((key: string) => setModal({ key }), []);
  const closeModal = useCallback(() => setModal(null), []);
  // The oldest waiting question across threads, or else the first waiting approval.
  const openQuestions = useMemo(() => collectGlobalOpenQuestions(threads), [threads]);
  // The full view is for answering questions, so it is offered only while one is waiting; an
  // update is answered there too, and system items are listed there.
  const hasQuestions = openQuestions.length > 0 || Boolean(update) || system.count > 0;
  const nextTarget = useMemo(
    () => selectNextGlobalQuestionTarget(openQuestions, approvals),
    [openQuestions, approvals],
  );
  const openNextQuestion = useCallback(() => {
    if (!nextTarget) return;
    onGoToThreadFromGlobal();
    onBeforeNavigate?.();
    openConversationTarget(
      {
        serverId: nextTarget.serverId,
        agentId: nextTarget.agentId,
        kind: nextTarget.kind,
        id: nextTarget.id,
        seq: nextTarget.seq,
        epoch: nextTarget.epoch,
      },
      navigateToAgent,
    );
  }, [nextTarget, onBeforeNavigate]);
  const headerActions = useMemo(
    () => (
      <>
        {nextTarget ? (
          <SidebarNextQuestionPill target={nextTarget} onPress={openNextQuestion} />
        ) : null}
        {hasQuestions ? <SidebarExpandQuestionsButton onPress={openModal} /> : null}
      </>
    ),
    [hasQuestions, nextTarget, openNextQuestion, openModal],
  );
  if (count === 0 && !update) return null;
  return (
    <>
      <GlobalCard
        kind="globalQuestions"
        title="Questions"
        icon={HEADING_ICON}
        count={count}
        countLabel={questionsCountLabel(
          count,
          approvals.length > 0,
          updateWaits || system.count > 0,
        )}
        countTone={fault ? "attention" : undefined}
        actions={headerActions}
        testID="global-open-questions-card"
      >
        {update ? <InstallationUpdateRow entry={update.entry} onOpen={openModal} /> : null}
        {system.rows.map((row) => (
          <SystemRowItem key={row.key} row={row} onOpen={systemOpen.open} />
        ))}
        {approvals.map((approval, index) => (
          <ArtifactLinkProvider
            key={approval.key}
            serverId={approval.serverId}
            agentId={approval.agentId}
            lazy
          >
            <ApprovalItem
              approval={approval}
              first={index === 0}
              onBeforeNavigate={onBeforeNavigate}
            />
          </ArtifactLinkProvider>
        ))}
        {openQuestions.map(({ key, thread, question }) => (
          <GlobalQuestionRow
            key={key}
            questionKey={key}
            thread={thread}
            question={question}
            onOpen={openModalAt}
            onBeforeNavigate={onBeforeNavigate}
          />
        ))}
      </GlobalCard>
      <GlobalOpenQuestionsModal
        threads={threads}
        approvals={approvals}
        visible={modal !== null}
        onClose={closeModal}
        onBeforeNavigate={onBeforeNavigate}
        initialFocusedKey={modal?.key ?? null}
      />
      <OwnerUnlockDialog visible={systemOpen.unlockVisible} onClose={systemOpen.closeUnlock} />
    </>
  );
}

function questionsCountLabel(count: number, approvals: boolean, installation: boolean): string {
  if (approvals) return `${count} open questions and approvals across all threads`;
  const noun = count === 1 ? "question" : "questions";
  // An update or a system item is the installation's question, not a thread's.
  return installation ? `${count} open ${noun}` : `${count} open ${noun} across all threads`;
}

/**
 * One of the installation's own items as an ordinary row. A decision reads as a question; a
 * fault carries the warning mark and leaves the list when it clears. Pressing it opens the place
 * that resolves it.
 */
function SystemRowItem({ row, onOpen }: { row: SystemRow; onOpen: (row: SystemRow) => void }) {
  const touch = useVortonTouch();
  const line = systemRowLine(row);
  const open = useCallback(() => onOpen(row), [onOpen, row]);
  const rowStyle = useMemo(
    () => [
      styles.questionRow,
      touch ? styles.questionRowTouch : styles.questionRowDesktop,
      styles.questionRowHoverable,
    ],
    [touch],
  );
  return (
    <View style={rowStyle} testID="global-system-row">
      <PressHighlight
        onPress={open}
        style={styles.questionRowMain}
        accessibilityRole="button"
        accessibilityLabel={line}
        testID={`global-system-row-${row.kind}`}
      >
        <Text style={styles.questionRowText} numberOfLines={1}>
          {line}
        </Text>
      </PressHighlight>
      {isSystemFaultRow(row) ? (
        <View aria-hidden importantForAccessibility="no-hide-descendants">
          {FAULT_ICON}
        </View>
      ) : null}
    </View>
  );
}

/**
 * The installation's update as an ordinary row: one line that opens the full view, where its
 * release notes and decisions are. Installing restarts the Host, so the row itself decides
 * nothing.
 */
function InstallationUpdateRow({
  entry,
  onOpen,
}: {
  entry: InstallationUpdateState["entry"];
  onOpen: () => void;
}) {
  const touch = useVortonTouch();
  const line = installationUpdateLine(entry);
  const rowStyle = useMemo(
    () => [
      styles.questionRow,
      touch ? styles.questionRowTouch : styles.questionRowDesktop,
      styles.questionRowHoverable,
    ],
    [touch],
  );
  return (
    <View style={rowStyle} testID="global-installation-update-row">
      <PressHighlight
        onPress={onOpen}
        style={styles.questionRowMain}
        accessibilityRole="button"
        accessibilityLabel={line}
        testID={`global-installation-update-row-${entry.kind}`}
      >
        <Text style={styles.questionRowText} numberOfLines={1}>
          {line}
        </Text>
      </PressHighlight>
      {entry.kind === "progress" ? (
        <View aria-hidden importantForAccessibility="no-hide-descendants">
          <ThemedSpinner size={14} uniProps={mutedIcon} />
        </View>
      ) : null}
    </View>
  );
}

/**
 * One waiting question as an ordinary sidebar row. The row opens the full view on that question;
 * the Thread pill beside it lands on the question where it was asked in its thread.
 */
function GlobalQuestionRow({
  questionKey,
  thread,
  question,
  onOpen,
  onBeforeNavigate,
}: {
  questionKey: string;
  thread: ThreadQuestions;
  question: AgentQuestion;
  onOpen: (key: string) => void;
  onBeforeNavigate?: () => void;
}) {
  const touch = useVortonTouch();
  const open = useCallback(() => onOpen(questionKey), [onOpen, questionKey]);
  // Opens the thread where the question was asked, not at its latest message (#660).
  const openThread = useCallback(
    (event: GestureResponderEvent) => {
      event.stopPropagation?.();
      onGoToThreadFromGlobal();
      onBeforeNavigate?.();
      openConversationTarget(
        {
          serverId: thread.serverId,
          agentId: thread.agentId,
          kind: "question",
          id: question.id,
          seq: question.askedSeq ?? null,
          epoch: question.askedEpoch ?? null,
        },
        navigateToAgent,
      );
    },
    [onBeforeNavigate, question, thread.agentId, thread.serverId],
  );
  const rowStyle = useMemo(
    () => [
      styles.questionRow,
      touch ? styles.questionRowTouch : styles.questionRowDesktop,
      styles.questionRowHoverable,
    ],
    [touch],
  );
  const pillStyle = useMemo(() => [styles.nextQuestionPill, styles.nextQuestionPillHoverable], []);
  return (
    // The row and its pill are siblings, so one button never sits inside another.
    <View style={rowStyle} testID={`global-open-question-row-${question.id}`}>
      <PressHighlight
        onPress={open}
        style={styles.questionRowMain}
        accessibilityRole="button"
        accessibilityLabel={`Answer: ${question.question}`}
        testID={`global-open-question-answer-${question.id}`}
      >
        <Text style={styles.questionRowText} numberOfLines={1}>
          {question.question}
        </Text>
      </PressHighlight>
      <Tooltip enabledOnDesktop enabledOnMobile={false}>
        <TooltipTrigger asChild>
          <PressHighlight
            onPress={openThread}
            style={pillStyle}
            accessibilityRole="button"
            accessibilityLabel={`Open this question in ${thread.threadTitle}`}
            testID={`global-open-question-open-${question.id}`}
          >
            <Text style={styles.nextQuestionPillText} numberOfLines={1}>
              Thread
            </Text>
            {isWeb ? (
              <ArrowUpRight size={11} color="currentColor" />
            ) : (
              <ThemedArrowUpRight size={11} uniProps={mutedIcon} />
            )}
          </PressHighlight>
        </TooltipTrigger>
        <TooltipContent side="top" offset={6}>
          <TooltipText label="Open in thread" description={thread.threadTitle} />
        </TooltipContent>
      </Tooltip>
    </View>
  );
}

/** The thread a question came from, and "Open", which lands on that question in the thread. */
function QuestionContext({
  question,
  threadTitle,
  origin,
  thread,
  onOpen,
}: {
  question: AgentQuestion;
  threadTitle: string;
  origin: string;
  /** The thread that asked, where its Project's badge stands before the origin. */
  thread: ThreadQuestions;
  onOpen: (question: AgentQuestion) => void;
}) {
  const open = useCallback(() => onOpen(question), [onOpen, question]);
  return (
    <View style={styles.origin}>
      <View style={styles.originText}>
        <FadeText selectable={isNative || undefined} style={styles.thread}>
          {threadTitle}
        </FadeText>
        {origin ? (
          <View style={styles.projectLine}>
            <ThreadProjectBadge
              serverId={thread.serverId}
              agentId={thread.agentId}
              testID={`global-open-question-project-${question.id}`}
            />
            <FadeText selectable={isNative || undefined} style={styles.project}>
              {origin}
            </FadeText>
          </View>
        ) : null}
      </View>
      <Button
        variant="ghost"
        size="md"
        leftIcon={ArrowUpRight}
        onPress={open}
        accessibilityLabel={`Open this question in ${threadTitle}`}
        testID={`global-open-question-open-${question.id}`}
      >
        Open
      </Button>
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  nextQuestionPill: {
    flexDirection: "row",
    alignItems: "center",
    gap: 3,
    height: 22,
    paddingHorizontal: theme.spacing[2],
    borderRadius: theme.borderRadius.full,
    borderWidth: theme.borderWidth[1],
    borderColor: theme.colors.controlBorder,
    backgroundColor: theme.colors.surface2,
    flexShrink: 0,
  },
  nextQuestionPillHoverable: filledHoverStyle(theme, theme.colors.surface3, {
    borderColor: theme.colors.controlBorderAccent,
  }),
  nextQuestionPillText: {
    color: theme.colors.foreground,
    fontSize: 11,
    fontWeight: theme.fontWeight.medium,
  },
  origin: { flexDirection: "row", alignItems: "center", gap: theme.spacing[1] },
  originText: { flex: 1, minWidth: 0 },
  thread: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.base,
    fontWeight: theme.fontWeight.medium,
    ...(isWeb ? { userSelect: "text" as const } : {}),
  },
  projectLine: { flexDirection: "row", alignItems: "center", gap: theme.spacing[1] },
  project: {
    flexShrink: 1,
    color: theme.colors.foregroundExtraMuted,
    fontSize: theme.fontSize.base,
    ...(isWeb ? { userSelect: "text" as const } : {}),
  },
  questionRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[2],
    marginHorizontal: theme.spacing[2],
    paddingRight: theme.spacing[2],
    borderRadius: theme.borderRadius.lg,
  },
  questionRowDesktop: { height: 36 },
  questionRowTouch: { height: 44 },
  questionRowHoverable: hoverStyle({ backgroundColor: theme.colors.surfaceSidebarHover }),
  questionRowMain: {
    flex: 1,
    minWidth: 0,
    alignSelf: "stretch",
    justifyContent: "center",
    paddingLeft: theme.spacing[2],
  },
  questionRowText: { color: theme.colors.foreground, fontSize: theme.fontSize.sm },
  modalUpdate: {
    borderRadius: theme.borderRadius.lg,
    backgroundColor: theme.colors.surface1,
    overflow: "hidden",
  },
  modalApprovals: {
    borderRadius: theme.borderRadius.lg,
    borderWidth: 1,
    borderColor: theme.colors.controlBorder,
    backgroundColor: theme.colors.surface1,
    overflow: "hidden",
  },
  // Matches `projectIconActionButton` in sidebar-workspace-list.tsx (24x24 desktop, 44x44 touch).
  expandActionButton: {
    borderRadius: theme.borderRadius.md,
    alignItems: "center",
    justifyContent: "center",
    flexShrink: 0,
  },
  expandActionButtonHoverable: hoverStyle(
    {
      backgroundColor: theme.colors.hoverFill,
      color: theme.colors.foreground,
    },
    { color: theme.colors.foregroundMuted },
  ),
}));
