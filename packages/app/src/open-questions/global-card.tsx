import { ArrowUpRight, Maximize2 } from "lucide-react-native";
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Text, View, type GestureResponderEvent } from "react-native";
import { useVortonTouch } from "@/vorton-touch";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import { useIsDockedChrome } from "@/appearance/shape";
import { TaskCardIcon } from "@/agent-stream/task-card-icon";
import { OwnerUnlockDialog } from "@/components/settings/owner-lock";
import {
  GlobalCard,
  QUESTIONS_DISCRETE_HOVER_GROUP,
  questionsDefaultExpandHoverStyle,
} from "@/components/sidebar/global-card-shell";
import {
  SIDEBAR_UNIFIED_ICON_STROKE,
  SIDEBAR_UNIFIED_TRAILING_SIZE,
} from "@/components/sidebar/icon-metrics";
import { QuestionsBubbleIcon } from "@/components/sidebar/questions-bubble-icon";
import { Button } from "@/components/ui/button";
import { FadeText } from "@/components/ui/fade-text";
import { LoadingSpinner } from "@/components/ui/loading-spinner";
import { PressHighlight } from "@/components/ui/press-highlight";
import { Tooltip, TooltipContent, TooltipText, TooltipTrigger } from "@/components/ui/tooltip";
import { useIsCompactFormFactor } from "@/constants/layout";
import { i18n } from "@/i18n/i18next";
import { isNative, isWeb } from "@/constants/platform";
import { selectPendingArchiveAgentIds, usePendingArchiveState } from "@/hooks/use-archive-agent";
import { useReportActionError } from "@/hooks/use-action-error";
import { hostSupportsEffectiveFeature } from "@/runtime/host-features";
import { OfflineQuestionOutboxBanner } from "@/offline-outbox/outbox-banner";
import { useOfflineOutboxStore } from "@/offline-outbox/store";
import { getHostRuntimeStore, useHosts } from "@/runtime/host-runtime";
import { useShallow } from "zustand/shallow";
import { usePanelStore } from "@/stores/panel-store";
import { SUPPORTING_CARD_DEFAULTS } from "@/stores/panel-store/state";
import { ThreadProjectBadge } from "@/projects/thread-project-badge";
import { useSessionStore } from "@/stores/session-store";
import { ArtifactLinkProvider } from "@/previews/inline-artifact";
import { filledHoverStyle, hoverGroup, hoverStyle } from "@/styles/hover";
import { LIST_ROW_HEIGHT, LIST_ROW_TOUCH_HEIGHT } from "@/styles/list-row-metrics";
import type { Theme } from "@/styles/theme";
import { navigateToAgent } from "@/utils/navigate-to-agent";
import { onOneLine } from "@/utils/one-line";
import type { AgentQuestion } from "@getpaseo/protocol/agent-questions";
import { openConversationTarget } from "./conversation-target";
import { ExpandedOpenQuestionsModal, type ExpandedQuestionEntry } from "./expanded-modal";
import { clearQuestionFocusRequest, useQuestionFocusRequest } from "./focus-request";
import { ApprovalItem } from "./approval-item";
import {
  buildGlobalQuestionList,
  collectGlobalAnsweredQuestions,
  collectGlobalOpenQuestions,
  collectThreadApprovals,
  collectThreadQuestions,
  globalListSummary,
  isPostponedMember,
  nextGlobalMember,
  type GlobalAnsweredQuestions,
  type GlobalListItem,
  type GlobalOpenQuestion,
  type StandaloneQuestionItem,
  type QuestionHostInput,
  type ThreadApproval,
  type ThreadQuestions,
  visibleText,
} from "./global-model";
import {
  InstallationUpdateItem,
  installationUpdateLine,
  installationUpdateWaits,
  useInstallationUpdate,
  type InstallationUpdateState,
} from "./installation-update";
import {
  setApprovalPostponed,
  setQuestionPostponed,
  toggleItemPostponed,
  useForgetGonePostponed,
  useToggleQuestionPostponed,
} from "./postpone";
import { isPostponed } from "./model";
import { isKeptPostponed, isPostponedRequest, usePostponedStore } from "./postponed-store";
import {
  PostponableRow,
  PostponeButton,
  PostponedCount,
  postponedCountLabel,
} from "./postponed-ui";
import { usePromptRows, type PromptRow } from "./prompt-rows";
import {
  countUnreadQuestions,
  globalListMemberReadMark,
  markQuestionsRead,
  useQuestionsReadStore,
  type ReadQuestionMark,
} from "./read-store";
import { onGlobalQuestionsExpanded, onGoToThreadFromGlobal } from "./single-slot";
import { isSystemFaultRow, systemRowLine, type SystemRow } from "./system-rows";
import { useOpenSystemRow, useSystemRows } from "./use-system-rows";

const HEADING_ICON = <TaskCardIcon kind="question" size={14} />;
const ANSWERED_ICON = <TaskCardIcon kind="questionsAnswered" sidebar />;
const FAULT_ICON = <TaskCardIcon kind="systemAttention" sidebar />;
const ThemedMaximize = withUnistyles(Maximize2);
const ThemedArrowUpRight = withUnistyles(ArrowUpRight);
const ThemedQuestionsBubble = withUnistyles(QuestionsBubbleIcon);
const mutedIcon = (theme: Theme) => ({ color: theme.colors.foregroundMuted });
const expandQuestionsIconProps = (theme: Theme) =>
  theme.docked
    ? { size: 14, color: theme.colors.foregroundMuted }
    : {
        size: SIDEBAR_UNIFIED_TRAILING_SIZE,
        strokeWidth: SIDEBAR_UNIFIED_ICON_STROKE,
        color: theme.colors.foregroundMuted,
      };
const questionsBubbleIconProps = (theme: Theme) => ({
  color: theme.colors.foregroundMuted,
  strokeColor: theme.docked ? theme.colors.foregroundExtraMuted : theme.colors.foregroundMuted,
});
const ThemedSpinner = withUnistyles(LoadingSpinner);

/**
 * 1-click quick pill rendered as a DOM sibling (never nested inside another button).
 * Jumps directly to the oldest-waiting FIFO question thread and opens its thread question card.
 */
function SidebarNextQuestionPill({ target, onPress }: { target: NextTarget; onPress: () => void }) {
  const handlePress = useCallback(
    (event: GestureResponderEvent) => {
      event.stopPropagation?.();
      onPress();
    },
    [onPress],
  );
  const { label } = target;
  const pillStyle = useMemo(
    () => [styles.nextQuestionPill, styles.nextQuestionPillHoverable, styles.discreteActionGroup],
    [],
  );
  return (
    <Tooltip enabledOnDesktop enabledOnMobile={false}>
      <TooltipTrigger asChild>
        <PressHighlight
          onPress={handlePress}
          style={pillStyle}
          accessibilityRole="button"
          accessibilityLabel={`${label}: ${target.title}`}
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
        <TooltipText label={label} description={target.description} />
      </TooltipContent>
    </Tooltip>
  );
}

/** Full-height sidebar-row icon action for opening all questions in focus view. */
function SidebarExpandQuestionsButton({ onPress }: { onPress: () => void }) {
  const touch = useVortonTouch();
  const docked = useIsDockedChrome();
  const handlePress = useCallback(
    (event: GestureResponderEvent) => {
      event.stopPropagation?.();
      onPress();
    },
    [onPress],
  );
  const buttonStyle = useMemo(
    () => [
      styles.expandActionButton,
      touch ? styles.expandActionButtonTouch : styles.expandActionButtonDesktop,
      styles.expandActionButtonHoverable,
    ],
    [touch],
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
            <Maximize2
              size={docked ? 14 : SIDEBAR_UNIFIED_TRAILING_SIZE}
              strokeWidth={docked ? undefined : SIDEBAR_UNIFIED_ICON_STROKE}
              color="currentColor"
            />
          ) : (
            <ThemedMaximize uniProps={expandQuestionsIconProps} />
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
    if (!hostSupportsEffectiveFeature(session, "agentQuestions")) continue;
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
    if (!hostSupportsEffectiveFeature(session, "agentCreatedBy")) continue;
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
  const togglePostponed = useToggleQuestionPostponed(thread.serverId, thread.agentId, question);
  const postponeButton = useMemo(
    () => (
      <PostponeButton
        postponed={isPostponed(question)}
        onPress={togglePostponed}
        size="md"
        testID={`modal-open-question-postpone-${question.id}`}
      />
    ),
    [question, togglePostponed],
  );
  return (
    <QuestionContext
      question={question}
      threadTitle={thread.threadTitle}
      origin={origin}
      thread={thread}
      onOpen={openInThread}
      postpone={postponeButton}
    />
  );
}

const NOOP_NAVIGATE = () => {};
const flushServerOfflineOutbox = (targetServerId: string) => {
  getHostRuntimeStore().flushOfflineOutbox(targetServerId);
};

/** Compact open-question count and unread attention state for the minimized sidebar rail and toolbars. */
export function useGlobalQuestionsSummary(): {
  count: number;
  unreadCount: number;
  fault: boolean;
  postponed: number;
  state: "error" | "success" | null;
} {
  const threads = useThreadQuestions();
  const approvals = useThreadApprovals();
  const readEntries = useQuestionsReadStore((state) => state.entries);
  const { list, count, fault, postponed } = useGlobalQuestionList(
    threads,
    approvals,
    NOOP_NAVIGATE,
  );
  const unreadCount = useMemo(() => countUnreadQuestions(readEntries, list), [list, readEntries]);
  let state: "error" | "success" | null = null;
  if (fault) state = "error";
  else if (unreadCount > 0) state = "success";
  return { count, unreadCount, fault, postponed, state };
}

/**
 * Everything waiting for the owner, in the one order every surface uses, as the All open
 * questions modal and the full-page view show it.
 */
export function useGlobalOpenQuestionsFeed(onBeforeNavigate?: () => void): OpenQuestionsFeed {
  const threads = useThreadQuestions();
  const approvals = useThreadApprovals();
  const beforeNavigate = useCallback(() => onBeforeNavigate?.(), [onBeforeNavigate]);
  const { entries, overlay } = useGlobalQuestionList(threads, approvals, beforeNavigate);
  return { entries, approvals, leadingContent: overlay, leadingCount: 0 };
}

interface OpenQuestionsFeed {
  /** Every member of the list: thread questions and what waits beside them. */
  entries: ExpandedQuestionEntry[];
  approvals: ThreadApproval[];
  /** Dialogs the list's members open; nothing is listed here. */
  leadingContent: ReactNode;
  leadingCount: number;
}

/** A failed automatic update is the one update row that is a fault. */
function updateFailed(update: InstallationUpdateState | null): boolean {
  return update?.entry.kind === "notice" && update.entry.upgrade.status === "failed";
}

const INSTALLATION_UPDATE_KEY = "installation:update";
const NO_TASKS: readonly never[] = [];

/** What a member that no thread asked draws in each place, and what opening it does. */
interface StandaloneView {
  item: StandaloneQuestionItem;
  /** Its card in the full view. */
  body: ReactNode;
  /** The short tag on its thumbnail, where a question says what kind of answer it takes. */
  tag: string;
  /** The mark its row carries, repeated on its thumbnail: the warning mark on a fault. */
  icon?: ReactNode;
  /** The line under its title in the thumbnail bar. */
  railSubtitle?: string;
  /** Extra text the search matches, beside its title. */
  searchContext?: string;
  /** Its row in the sidebar section, with the row's extra button when it has one. */
  row: (action: ReactNode) => ReactNode;
  /** Puts it off, or brings it back when it is postponed. */
  toggle: () => void;
  /** What Next does when this is the first member. */
  open: () => void;
}

/** What Next opens: the first member of the list. */
interface NextTarget {
  label: string;
  title: string;
  description: string;
  open: () => void;
}

/**
 * The thumbnail bar, pager, search and filters read a question, so a member that is not one
 * carries a stand-in that says the same thing. It is never sent anywhere.
 */
function standInQuestion(item: StandaloneQuestionItem): AgentQuestion {
  return {
    id: item.key,
    question: item.title,
    why: item.title,
    recommendedDefault: item.title,
    askedAt: new Date(0).toISOString(),
    askedBy: "installation",
    status: "open",
  };
}

function openQuestionInThread(entry: GlobalOpenQuestion, beforeNavigate: () => void): void {
  onGoToThreadFromGlobal();
  beforeNavigate();
  openConversationTarget(
    {
      serverId: entry.thread.serverId,
      agentId: entry.thread.agentId,
      kind: "question",
      id: entry.question.id,
      seq: entry.question.askedSeq ?? null,
      epoch: entry.question.askedEpoch ?? null,
    },
    navigateToAgent,
  );
}

function openApprovalInThread(approval: ThreadApproval, beforeNavigate: () => void): void {
  // Request metadata is untyped; only a real position is passed on.
  const askedSeq = approval.request.metadata?.askedSeq;
  const askedEpoch = approval.request.metadata?.askedEpoch;
  onGoToThreadFromGlobal();
  beforeNavigate();
  openConversationTarget(
    {
      serverId: approval.serverId,
      agentId: approval.agentId,
      kind: "permission",
      id: approval.request.id,
      seq: typeof askedSeq === "number" ? askedSeq : null,
      epoch: typeof askedEpoch === "string" ? askedEpoch : null,
    },
    navigateToAgent,
  );
}

/**
 * The global Questions list with what each member draws: built once from the shared model, so
 * the sidebar section, the full view and Next cannot hold different members.
 *
 * `openAt` opens the full view on a member; the full view itself has no use for it.
 */
function useGlobalQuestionList(
  threads: readonly ThreadQuestions[],
  approvals: readonly ThreadApproval[],
  beforeNavigate: () => void,
  openAt?: (key: string) => void,
): {
  list: GlobalListItem[];
  views: ReadonlyMap<string, StandaloneView>;
  entries: ExpandedQuestionEntry[];
  count: number;
  fault: boolean;
  /** How many the owner put off; they are in no other count. */
  postponed: number;
  next: NextTarget | null;
  /** The unlock dialog a locked System row opens. */
  overlay: ReactNode;
} {
  const update = useInstallationUpdate();
  const system = useSystemRows(update);
  const marks = usePostponedStore((state) => state.entries);
  const systemKeys = useMemo(() => system.rows.map((row) => row.key), [system.rows]);
  // While locked, or before the lists load, an item that is not listed has not gone.
  useForgetGonePostponed(systemKeys, system.settled);
  const systemOpen = useOpenSystemRow(system.rows, beforeNavigate);
  const openSystemRow = systemOpen.open;
  const questions = useMemo(() => collectGlobalOpenQuestions(threads), [threads]);
  const prompts = usePromptRows();
  const openUpdate = useCallback(() => openAt?.(INSTALLATION_UPDATE_KEY), [openAt]);
  const views = useMemo(() => {
    const map = new Map<string, StandaloneView>();
    if (update) {
      const waits = installationUpdateWaits(update.entry);
      const stamp = `${update.entry.kind}|${update.entry.upgrade.id}`;
      const postponed = waits && isKeptPostponed(marks, INSTALLATION_UPDATE_KEY, stamp);
      map.set(INSTALLATION_UPDATE_KEY, {
        toggle: () => toggleItemPostponed(INSTALLATION_UPDATE_KEY, stamp, postponed),
        item: {
          key: INSTALLATION_UPDATE_KEY,
          kind: "update",
          title: installationUpdateLine(update.entry),
          fault: updateFailed(update),
          counts: waits,
          postponed,
        },
        body: <InstallationUpdateItem {...update} onBeforeNavigate={beforeNavigate} />,
        tag: "Update",
        icon: updateFailed(update) ? FAULT_ICON : undefined,
        row: (action) => (
          <InstallationUpdateRow entry={update.entry} onOpen={openUpdate} action={action} />
        ),
        open: openUpdate,
      });
    }
    for (const row of system.rows) {
      const fault = isSystemFaultRow(row);
      // A fault with another reason is another fault.
      const stamp = `${row.kind}|${row.label}|${row.count}|${fault ? row.status : ""}`;
      const postponed = isKeptPostponed(marks, row.key, stamp);
      map.set(row.key, {
        toggle: () => toggleItemPostponed(row.key, stamp, postponed),
        item: {
          key: row.key,
          kind: "system",
          title: systemRowLine(row),
          fault,
          counts: true,
          postponed,
        },
        body: <SystemRowItem row={row} onOpen={openSystemRow} />,
        tag: fault ? "Needs attention" : "System",
        icon: fault ? FAULT_ICON : undefined,
        row: (action) => <SystemRowItem row={row} onOpen={openSystemRow} action={action} />,
        open: () => openSystemRow(row),
      });
    }
    for (const prompt of prompts) {
      const { key, stamp } = prompt;
      const { fault = false, counts = true } = prompt;
      const postponed = counts && isKeptPostponed(marks, key, stamp);
      map.set(key, {
        toggle: () => toggleItemPostponed(key, stamp, postponed),
        item: {
          key,
          kind: "prompt",
          title: prompt.line,
          fault,
          counts,
          postponed,
        },
        body: <PromptCard prompt={prompt} onBeforeOpen={beforeNavigate} />,
        tag: prompt.tag,
        icon: fault ? FAULT_ICON : undefined,
        row: (action) => <PromptRowItem prompt={prompt} onOpenCard={openAt} action={action} />,
        searchContext: prompt.detail,
        open: prompt.card ? () => openAt?.(key) : prompt.onOpen,
      });
    }
    // The first one still listed as a card; what is above it draws its own line.
    const firstShown = approvals.find((approval) => !isPostponedRequest(approval.request));
    for (const approval of approvals) {
      const key = `approval:${approval.key}`;
      // `first` leaves out the line above: only a later row in the section has one above it.
      const card = (first: boolean) => (
        <ArtifactLinkProvider serverId={approval.serverId} agentId={approval.agentId} lazy>
          <ApprovalItem approval={approval} first={first} onBeforeNavigate={beforeNavigate} />
        </ArtifactLinkProvider>
      );
      const title = onOneLine(visibleText(approval.threadTitle));
      const postponed = isPostponedRequest(approval.request);
      map.set(key, {
        toggle: () => setApprovalPostponed(key, approval, !postponed),
        item: {
          key,
          kind: "approval",
          title,
          fault: false,
          counts: true,
          postponed,
        },
        body: card(true),
        tag: "Approval",
        railSubtitle: approval.projectLabel ?? undefined,
        searchContext: [approval.projectLabel, approval.request.name, approval.request.description]
          .filter(Boolean)
          .join(" "),
        // Its row is a whole card with buttons of its own, so Postpone stands with them.
        row: () => (
          <View>
            {card(approval === firstShown)}
            <PostponeApproval itemKey={key} approval={approval} />
          </View>
        ),
        open: () => openApprovalInThread(approval, beforeNavigate),
      });
    }
    return map;
  }, [
    approvals,
    beforeNavigate,
    marks,
    openAt,
    openSystemRow,
    openUpdate,
    prompts,
    system.rows,
    update,
  ]);
  const list = useMemo(
    () =>
      buildGlobalQuestionList({
        questions,
        standalone: [...views.values()].map((view) => view.item),
      }),
    [questions, views],
  );
  const entries = useMemo<ExpandedQuestionEntry[]>(
    () =>
      list.map((member) => {
        if (member.source === "standalone") {
          const view = views.get(member.key);
          return {
            key: member.key,
            serverId: "",
            agentId: "",
            question: standInQuestion(member.item),
            tasks: NO_TASKS,
            readOnly: true,
            standalone: {
              body: view?.body ?? null,
              tag: view?.tag ?? "",
              icon: view?.icon,
              counts: member.item.counts,
              postponed: member.item.postponed === true,
              onTogglePostponed: member.item.counts ? view?.toggle : undefined,
            },
            railSubtitle: view?.railSubtitle,
            searchContext: view?.searchContext,
          };
        }
        const { key, thread, question } = member.entry;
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
          contextIncludesPostpone: true,
          searchContext: `${thread.threadTitle} ${origin}`,
          railSubtitle: [thread.threadTitle, thread.projectLabel].filter(Boolean).join(" · "),
        };
      }),
    [beforeNavigate, list, views],
  );
  const next = useMemo<NextTarget | null>(() => {
    const first = nextGlobalMember(list);
    if (!first) return null;
    if (first.source === "question") {
      const { thread, question } = first.entry;
      return {
        label: "Open next question",
        title: thread.threadTitle,
        description: `${thread.threadTitle} — ${question.question}`,
        open: () => openQuestionInThread(first.entry, beforeNavigate),
      };
    }
    const view = views.get(first.key);
    if (!view) return null;
    return {
      label: first.item.kind === "approval" ? "Open next approval" : "Open next item",
      title: first.item.title,
      description: first.item.title,
      open: view.open,
    };
  }, [beforeNavigate, list, views]);
  const overlay = useMemo(
    () => <OwnerUnlockDialog visible={systemOpen.unlockVisible} onClose={systemOpen.closeUnlock} />,
    [systemOpen.closeUnlock, systemOpen.unlockVisible],
  );
  return { list, views, entries, ...globalListSummary(list), next, overlay };
}

const EMPTY_GLOBAL_ANSWERED: GlobalAnsweredQuestions = {
  answered: [],
  origins: new Map(),
  serverIds: new Map(),
};

/** Every thread's answered questions across connected hosts, collected only while the modal is open. */
function useGlobalAnsweredQuestions(enabled: boolean): GlobalAnsweredQuestions {
  const sources = useSessionStore(useShallow(selectQuestionSources));
  const hosts = useHosts();
  const pending = usePendingArchiveState();
  return useMemo(() => {
    if (!enabled) return EMPTY_GLOBAL_ANSWERED;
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
    return collectGlobalAnsweredQuestions(inputs);
  }, [enabled, hosts, pending, sources]);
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
  const docked = useIsDockedChrome();
  const { entries, overlay } = useGlobalQuestionList(threads, approvals, beforeModalNavigate);
  // Strata (docked) keeps its original global modal without an Answered section.
  const { answered, origins, serverIds } = useGlobalAnsweredQuestions(visible && !docked);
  return (
    <ExpandedOpenQuestionsModal
      visible={visible}
      onClose={onClose}
      title="All open questions"
      compactTitle="All questions"
      entries={entries}
      answered={answered}
      answeredOrigins={origins}
      answeredServerIds={serverIds}
      postponedOpen={false}
      answeredOpen={false}
      leadingContent={overlay}
      initialFocusedKey={initialFocusedKey}
      testID="global-open-questions-modal"
    />
  );
}

function RequestedQuestionModalBody({ focusedKey }: { focusedKey: string | null }) {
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
 * Opens All open questions from anywhere in the app (such as the collapsed sidebar rail or a
 * notification tap). Mounted at the app root, because the sidebar card is not rendered on every
 * screen. The list is read only while open.
 */
export function RequestedQuestionModal() {
  const open = useQuestionFocusRequest((state) => state.open);
  const requestedKey = useQuestionFocusRequest((state) => state.requestedKey);
  return open ? <RequestedQuestionModalBody focusedKey={requestedKey} /> : null;
}

export function GlobalOpenQuestionsCard({ onBeforeNavigate }: { onBeforeNavigate?: () => void }) {
  const threads = useThreadQuestions();
  const approvals = useThreadApprovals();
  // `key` is the member the full view opens on; null opens it at the top.
  const [modal, setModal] = useState<{ key: string | null } | null>(null);
  const openModal = useCallback(() => setModal({ key: null }), []);
  const openModalAt = useCallback((key: string) => setModal({ key }), []);
  const closeModal = useCallback(() => setModal(null), []);
  const beforeNavigate = useCallback(() => onBeforeNavigate?.(), [onBeforeNavigate]);
  const { list, views, count, fault, postponed, next, overlay } = useGlobalQuestionList(
    threads,
    approvals,
    beforeNavigate,
    openModalAt,
  );
  const isCompact = useIsCompactFormFactor();
  const docked = useIsDockedChrome();
  const touch = useVortonTouch();
  const readEntries = useQuestionsReadStore((state) => state.entries);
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
  // Expanding the inline global list (Strata) shows the waiting questions, marking them read.
  useEffect(() => {
    if (!docked || !globalExpanded) return;
    const marks: ReadQuestionMark[] = [];
    for (const member of list) {
      const mark = globalListMemberReadMark(member);
      if (mark) marks.push(mark);
    }
    markQuestionsRead(marks);
  }, [docked, globalExpanded, list]);
  const hasMembers = list.length > 0;
  const active = list.filter((member) => !isPostponedMember(member));
  const openNext = next?.open;
  // Standard themes keep the sidebar Questions row clean: tapping the row opens the full-screen
  // modal directly, so the zoom button, postponed counter, and Next pill stay on Strata only.
  const headerActions = useMemo(
    () =>
      docked ? (
        <>
          <PostponedCount count={postponed} />
          {next && openNext ? <SidebarNextQuestionPill target={next} onPress={openNext} /> : null}
          {hasMembers ? <SidebarExpandQuestionsButton onPress={openModal} /> : null}
        </>
      ) : null,
    [docked, hasMembers, next, openModal, openNext, postponed],
  );
  // The last item leaving takes the full view with it; without this it would open again by itself
  // when something else is asked.
  useEffect(() => {
    if (!hasMembers) setModal(null);
  }, [hasMembers]);
  const unreadCount = useMemo(() => countUnreadQuestions(readEntries, list), [list, readEntries]);
  let gridState: "error" | "success" | null = null;
  if (fault) gridState = "error";
  else if (unreadCount > 0) gridState = "success";
  const leadingIcon = useMemo(() => {
    if (docked) return HEADING_ICON;
    if (count <= 0) return ANSWERED_ICON;
    return (
      <ThemedQuestionsBubble
        count={count}
        size={19}
        state={gridState}
        countTestID="global-open-questions-card-count"
        uniProps={questionsBubbleIconProps}
      />
    );
  }, [count, docked, gridState]);
  const hasOfflineAnswers = useOfflineOutboxStore((state) =>
    state.entries.some((entry) => entry.kind === "question_answer"),
  );
  if (!hasMembers && !hasOfflineAnswers) return null;
  if (!hasMembers && hasOfflineAnswers) {
    return <OfflineQuestionOutboxBanner onRetry={flushServerOfflineOutbox} />;
  }
  return (
    <>
      <GlobalCard
        kind="globalQuestions"
        title="Questions"
        icon={leadingIcon}
        count={count}
        countLabel={questionsCountLabel(count, active)}
        countTone={fault ? "attention" : undefined}
        hideCount={!docked}
        actions={headerActions}
        onRowPress={openModal}
        modalOnly={!docked}
        gridStackable
        gridState={gridState}
        testID="global-open-questions-card"
      >
        <OfflineQuestionOutboxBanner onRetry={flushServerOfflineOutbox} />
        {active.map((member) => (
          <ActiveMemberRow
            key={member.key}
            member={member}
            view={views.get(member.key)}
            onOpen={openModalAt}
            onBeforeNavigate={onBeforeNavigate}
          />
        ))}
        {/* Postponed items live in the expanded modal only; keep a one-line doorway when none wait. */}
        {active.length === 0 && postponed > 0 ? (
          <PressHighlight
            onPress={openModal}
            style={[
              styles.questionRow,
              touch ? styles.questionRowTouch : styles.questionRowDesktop,
              styles.questionRowHoverable,
            ]}
            accessibilityRole="button"
            accessibilityLabel={`${postponedCountLabel(postponed)}. Open full view`}
            testID="global-questions-postponed-open"
          >
            <View style={styles.questionRowMain}>
              <Text style={styles.postponedOnlyHint} numberOfLines={1}>
                {`${postponedCountLabel(postponed)} · Open full view`}
              </Text>
            </View>
          </PressHighlight>
        ) : null}
      </GlobalCard>
      <GlobalOpenQuestionsModal
        threads={threads}
        approvals={approvals}
        visible={modal !== null}
        onClose={closeModal}
        onBeforeNavigate={onBeforeNavigate}
        initialFocusedKey={modal?.key ?? null}
      />
      {overlay}
    </>
  );
}

function PostponeApproval({ itemKey, approval }: { itemKey: string; approval: ThreadApproval }) {
  const postpone = useCallback(
    () => setApprovalPostponed(itemKey, approval, true),
    [approval, itemKey],
  );
  return (
    <View style={styles.approvalPostpone}>
      <PostponeButton postponed={false} onPress={postpone} />
    </View>
  );
}

function memberTitle(member: GlobalListItem): string {
  return member.source === "question" ? member.entry.question.question : member.item.title;
}

/** Puts a member off, or brings it back, wherever its mark is kept. */
function useToggleMember(member: GlobalListItem, view: StandaloneView | undefined): () => void {
  const reportError = useReportActionError();
  return useCallback(() => {
    if (member.source === "standalone") {
      view?.toggle();
      return;
    }
    const { thread, question } = member.entry;
    setQuestionPostponed(
      { serverId: thread.serverId, agentId: thread.agentId, question },
      !isPostponedMember(member),
    ).catch(reportError);
  }, [member, reportError, view]);
}

function ActiveMemberRow({
  member,
  view,
  onOpen,
  onBeforeNavigate,
}: {
  member: GlobalListItem;
  view: StandaloneView | undefined;
  onOpen: (key: string) => void;
  onBeforeNavigate?: () => void;
}) {
  const postpone = useToggleMember(member, view);
  const row = useCallback(
    (action: ReactNode) =>
      member.source === "question" ? (
        <GlobalQuestionRow
          questionKey={member.key}
          thread={member.entry.thread}
          question={member.entry.question}
          onOpen={onOpen}
          onBeforeNavigate={onBeforeNavigate}
          action={action}
        />
      ) : (
        view?.row(action)
      ),
    [member, onBeforeNavigate, onOpen, view],
  );
  const canPostpone = member.source === "question" || member.item.counts;
  return (
    <PostponableRow
      title={memberTitle(member)}
      row={row}
      onPostpone={canPostpone ? postpone : undefined}
      yieldsSpace={member.source === "standalone" && member.item.kind === "prompt"}
    />
  );
}

/** The count in words, for the members it counts: what is postponed is in neither. */
function questionsCountLabel(count: number, active: readonly GlobalListItem[]): string {
  const others = active.flatMap((member) => (member.source === "standalone" ? [member.item] : []));
  const faults = others.filter((item) => item.fault).length;
  // A fault is in the count but is not a question, so the label names it apart.
  if (faults > 0) {
    return i18n.t("sidebar.questions.countWithFaults", {
      count,
      faults: i18n.t("sidebar.questions.faults", { count: faults }),
    });
  }
  if (others.some((item) => item.kind === "approval")) {
    return `${count} open questions and approvals across all threads`;
  }
  const noun = count === 1 ? "question" : "questions";
  // An update or a system item is the installation's question, not a thread's.
  return others.length > 0 ? `${count} open ${noun}` : `${count} open ${noun} across all threads`;
}

/**
 * One of the installation's own items as an ordinary row. A decision reads as a question; a
 * fault carries the warning mark and leaves the list when it clears. Pressing it opens the place
 * that resolves it.
 */
function SystemRowItem({
  row,
  onOpen,
  action,
}: {
  row: SystemRow;
  onOpen: (row: SystemRow) => void;
  action?: ReactNode;
}) {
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
      {action}
      {isSystemFaultRow(row) ? (
        <View aria-hidden importantForAccessibility="no-hide-descendants">
          {FAULT_ICON}
        </View>
      ) : null}
    </View>
  );
}

/** A prompt in the full view. It closes first, so what the prompt opens is not left behind it. */
function PromptCard({ prompt, onBeforeOpen }: { prompt: PromptRow; onBeforeOpen: () => void }) {
  const buttonSize = useVortonTouch() ? "md" : "sm";
  const onOpen = prompt.card ? undefined : prompt.onOpen;
  const open = useCallback(() => {
    onBeforeOpen();
    onOpen?.();
  }, [onBeforeOpen, onOpen]);
  if (prompt.card) return prompt.card(onBeforeOpen);
  return (
    <View style={styles.promptCard} testID="global-prompt-card">
      <Text style={styles.promptCardText}>{prompt.line}</Text>
      {prompt.detail ? <Text style={styles.promptCardDetail}>{prompt.detail}</Text> : null}
      <View style={styles.promptCardActions}>
        <Button size={buttonSize} variant="outline" onPress={open}>
          {prompt.openLabel}
        </Button>
        <Button size={buttonSize} variant="ghost" onPress={prompt.onDismiss}>
          {prompt.dismissLabel}
        </Button>
      </View>
    </View>
  );
}

/**
 * A prompt as an ordinary row. Its line does what the prompt's main button did, with Dismiss
 * beside it; one that has more to read opens its card instead, which has its buttons.
 */
function PromptRowItem({
  prompt,
  onOpenCard,
  action,
}: {
  prompt: PromptRow;
  onOpenCard?: (key: string) => void;
  action?: ReactNode;
}) {
  const touch = useVortonTouch();
  const open = useCallback(() => {
    if (prompt.card) onOpenCard?.(prompt.key);
    else prompt.onOpen();
  }, [onOpenCard, prompt]);
  const rowStyle = useMemo(
    () => [
      styles.questionRow,
      touch ? styles.questionRowTouch : styles.questionRowDesktop,
      styles.questionRowHoverable,
    ],
    [touch],
  );
  return (
    <View style={rowStyle} testID="global-prompt-row">
      <PressHighlight
        onPress={open}
        style={styles.questionRowMain}
        accessibilityRole="button"
        accessibilityLabel={prompt.card ? prompt.line : `${prompt.line} ${prompt.openLabel}`}
      >
        <Text style={styles.questionRowText} numberOfLines={1}>
          {prompt.line}
        </Text>
      </PressHighlight>
      {action}
      {prompt.card ? null : (
        <Button size={touch ? "md" : "sm"} variant="ghost" onPress={prompt.onDismiss}>
          {prompt.dismissLabel}
        </Button>
      )}
      {prompt.counts === false ? (
        <View aria-hidden importantForAccessibility="no-hide-descendants">
          <ThemedSpinner size={14} uniProps={mutedIcon} />
        </View>
      ) : null}
      {prompt.fault ? (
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
  action,
}: {
  entry: InstallationUpdateState["entry"];
  onOpen: () => void;
  action?: ReactNode;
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
      {action}
      {entry.kind === "progress" ? (
        <View aria-hidden importantForAccessibility="no-hide-descendants">
          <ThemedSpinner size={14} uniProps={mutedIcon} />
        </View>
      ) : null}
      {entry.kind === "notice" && entry.upgrade.status === "failed" ? (
        <View aria-hidden importantForAccessibility="no-hide-descendants">
          {FAULT_ICON}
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
  action,
}: {
  questionKey: string;
  thread: ThreadQuestions;
  question: AgentQuestion;
  onOpen: (key: string) => void;
  onBeforeNavigate?: () => void;
  action?: ReactNode;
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
  const pillStyle = useMemo(
    () => [styles.nextQuestionPill, styles.nextQuestionPillHoverable, styles.discreteActionGroup],
    [],
  );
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
      {action}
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
  postpone,
}: {
  question: AgentQuestion;
  threadTitle: string;
  origin: string;
  /** The thread that asked, where its Project's badge stands before the origin. */
  thread: ThreadQuestions;
  onOpen: (question: AgentQuestion) => void;
  /** Optional Postpone / Bring back button rendered directly to the left of Open. */
  postpone?: ReactNode;
}) {
  const isCompact = useIsCompactFormFactor();
  const open = useCallback(() => onOpen(question), [onOpen, question]);
  return (
    <View style={isCompact ? styles.originCompact : styles.origin}>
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
      <View style={[styles.originActions, isCompact && styles.originActionsCompact]}>
        {postpone}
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
  origin: { flexDirection: "row", alignItems: "center", gap: theme.spacing[2] },
  originCompact: { flexDirection: "column", alignItems: "stretch", gap: theme.spacing[1.5] },
  originText: { flex: 1, minWidth: 0 },
  originActions: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[1],
    flexShrink: 0,
  },
  originActionsCompact: {
    justifyContent: "flex-end",
  },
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
  approvalPostpone: {
    flexDirection: "row",
    justifyContent: "flex-end",
    paddingHorizontal: theme.spacing[2],
    paddingBottom: theme.spacing[1],
  },
  questionRowText: { color: theme.colors.foreground, fontSize: theme.fontSize.sm },
  postponedOnlyHint: { color: theme.colors.foregroundMuted, fontSize: theme.fontSize.sm },
  promptCard: { gap: theme.spacing[3], padding: theme.spacing[4] },
  promptCardText: { color: theme.colors.foreground, fontSize: theme.fontSize.base },
  promptCardDetail: { color: theme.colors.foregroundMuted, fontSize: theme.fontSize.sm },
  promptCardActions: { flexDirection: "row", alignItems: "center", gap: theme.spacing[2] },
  discreteActionGroup: hoverGroup(QUESTIONS_DISCRETE_HOVER_GROUP),
  expandActionButton: {
    borderRadius: theme.borderRadius.lg,
    alignItems: "center",
    justifyContent: "center",
    flexShrink: 0,
  },
  expandActionButtonDesktop: { width: LIST_ROW_HEIGHT, height: LIST_ROW_HEIGHT },
  expandActionButtonTouch: { width: 44, height: LIST_ROW_TOUCH_HEIGHT },
  expandActionButtonHoverable: questionsDefaultExpandHoverStyle(theme),
}));
