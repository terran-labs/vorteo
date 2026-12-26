import type { AgentQuestion } from "@getpaseo/protocol/agent-questions";
import { ArrowUpRight } from "lucide-react-native";
import { useCallback, useMemo } from "react";
import { Text, View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { Button } from "@/components/ui/button";
import { isNative, isWeb } from "@/constants/platform";
import { selectPendingArchiveAgentIds, usePendingArchiveState } from "@/hooks/use-archive-agent";
import { ArtifactLinkProvider } from "@/previews/inline-artifact";
import { useSessionStore } from "@/stores/session-store";
import { navigateToAgent } from "@/utils/navigate-to-agent";
import { onOneLine } from "@/utils/one-line";
import { ApprovalItem } from "./approval-item";
import { OpenQuestion, useQuestionAnswer, useQuestionDismiss } from "./card";
import { openConversationTarget } from "./conversation-target";
import type { ExpandedQuestionEntry } from "./expanded-modal";
import {
  collectSubThreadApprovals,
  collectSubThreadQuestions,
  visibleText,
  type SubThreadQuestions,
  type ThreadApproval,
} from "./global-model";
import { isWaitingQuestion } from "./model";
import { setApprovalPostponed } from "./postpone";
import { isPostponedRequest } from "./postponed-store";
import { PostponeButton } from "./postponed-ui";

type SessionState = ReturnType<typeof useSessionStore.getState>;
type HostSession = NonNullable<SessionState["sessions"][string]>;

const NO_SUB_THREADS: SubThreadQuestions[] = [];
const NO_SUB_APPROVALS: ThreadApproval[] = [];
const NO_TASKS: readonly never[] = [];

function sameSubThreads(
  left: readonly SubThreadQuestions[],
  right: readonly SubThreadQuestions[],
): boolean {
  return (
    left.length === right.length &&
    left.every((thread, index) => {
      const other = right[index];
      return (
        thread.agentId === other.agentId &&
        thread.threadTitle === other.threadTitle &&
        thread.source === other.source &&
        thread.tasks === other.tasks
      );
    })
  );
}

/**
 * A store selector for the questions beneath one thread. Stream events rewrite the session store
 * many times a second without touching the agent or workspace maps, so it answers those from its
 * last result, and it keeps that result while no thread beneath has changed, which keeps the card
 * still while unrelated threads run.
 */
function createSubThreadSelector(
  serverId: string,
  agentId: string,
  pendingArchive: ReadonlySet<string>,
): (state: SessionState) => SubThreadQuestions[] {
  let agents: HostSession["agents"] | undefined;
  let workspaces: HostSession["workspaces"] | undefined;
  let supported = false;
  let result = NO_SUB_THREADS;
  return (state) => {
    const session = state.sessions[serverId];
    // The host's features can arrive after its threads, so they count as a change too.
    const nowSupported = session?.serverInfo?.features?.agentQuestions === true;
    if (
      session?.agents === agents &&
      session?.workspaces === workspaces &&
      nowSupported === supported
    ) {
      return result;
    }
    const workspacesChanged = session?.workspaces !== workspaces;
    agents = session?.agents;
    workspaces = session?.workspaces;
    supported = nowSupported;
    const next =
      agents && supported
        ? collectSubThreadQuestions({
            rootAgentId: agentId,
            agents: agents.values(),
            workspaces,
            pendingArchive,
          })
        : NO_SUB_THREADS;
    if (next.length === 0) result = NO_SUB_THREADS;
    else if (workspacesChanged || !sameSubThreads(result, next)) result = next;
    return result;
  };
}

/**
 * The questions of every thread beneath this one, at any depth, for its Questions card. The host
 * already sends every thread's questions, as the global list shows, so nothing is fetched.
 */
export function useSubThreadQuestions(serverId: string, agentId: string): SubThreadQuestions[] {
  const pending = usePendingArchiveState();
  const pendingArchive = useMemo(
    () => selectPendingArchiveAgentIds(pending, serverId),
    [pending, serverId],
  );
  const selector = useMemo(
    () => createSubThreadSelector(serverId, agentId, pendingArchive),
    [agentId, pendingArchive, serverId],
  );
  return useSessionStore(selector);
}

function sameSubThreadApprovals(
  left: readonly ThreadApproval[],
  right: readonly ThreadApproval[],
): boolean {
  return (
    left.length === right.length &&
    left.every((approval, index) => {
      const other = right[index];
      return (
        approval.key === other.key &&
        approval.threadTitle === other.threadTitle &&
        approval.projectLabel === other.projectLabel &&
        approval.modeLabel === other.modeLabel &&
        approval.cwd === other.cwd &&
        approval.request === other.request
      );
    })
  );
}

function createSubThreadApprovalsSelector(
  serverId: string,
  agentId: string,
  pendingArchive: ReadonlySet<string>,
): (state: SessionState) => ThreadApproval[] {
  let agents: HostSession["agents"] | undefined;
  let workspaces: HostSession["workspaces"] | undefined;
  let supported = false;
  let result = NO_SUB_APPROVALS;
  return (state) => {
    const session = state.sessions[serverId];
    const nowSupported = session?.serverInfo?.features?.agentCreatedBy === true;
    if (
      session?.agents === agents &&
      session?.workspaces === workspaces &&
      nowSupported === supported
    ) {
      return result;
    }
    agents = session?.agents;
    workspaces = session?.workspaces;
    supported = nowSupported;
    const next =
      agents && supported
        ? collectSubThreadApprovals({
            serverId,
            rootAgentId: agentId,
            agents: agents.values(),
            workspaces,
            pendingArchive,
            approvalsSupported: true,
          })
        : NO_SUB_APPROVALS;
    if (next.length === 0) result = NO_SUB_APPROVALS;
    else if (!sameSubThreadApprovals(result, next)) result = next;
    return result;
  };
}

/**
 * Owner-facing pending approvals (including bypass safety checks and escalated approvals) of every
 * thread beneath this one, at any depth, for its Questions card.
 */
export function useSubThreadApprovals(serverId: string, agentId: string): ThreadApproval[] {
  const pending = usePendingArchiveState();
  const pendingArchive = useMemo(
    () => selectPendingArchiveAgentIds(pending, serverId),
    [pending, serverId],
  );
  const selector = useMemo(
    () => createSubThreadApprovalsSelector(serverId, agentId, pendingArchive),
    [agentId, pendingArchive, serverId],
  );
  return useSessionStore(selector);
}

function openQuestionInThread(serverId: string, agentId: string, question: AgentQuestion): void {
  openConversationTarget(
    {
      serverId,
      agentId,
      kind: "question",
      id: question.id,
      seq: question.askedSeq ?? null,
      epoch: question.askedEpoch ?? null,
    },
    navigateToAgent,
  );
}

/** The thread beneath that asked a question, and "Open", which lands on it in that thread. */
function SubThreadOrigin({
  serverId,
  agentId,
  threadTitle,
  question,
  onBeforeNavigate,
}: {
  serverId: string;
  agentId: string;
  threadTitle: string;
  question: AgentQuestion;
  onBeforeNavigate?: () => void;
}) {
  const open = useCallback(() => {
    onBeforeNavigate?.();
    openQuestionInThread(serverId, agentId, question);
  }, [agentId, onBeforeNavigate, question, serverId]);
  return (
    <View style={styles.origin} testID={`sub-thread-question-origin-${question.id}`}>
      <Text selectable={isNative || undefined} style={styles.thread} numberOfLines={1}>
        {`From ${threadTitle}`}
      </Text>
      <Button
        variant="ghost"
        size="md"
        leftIcon={ArrowUpRight}
        onPress={open}
        accessibilityLabel={`Open this question in ${threadTitle}`}
        testID={`sub-thread-question-open-${question.id}`}
      >
        Open
      </Button>
    </View>
  );
}

type SubThreadAnswer = ReturnType<typeof useQuestionAnswer>;
type SubThreadDismissal = ReturnType<typeof useQuestionDismiss>;

function SubThreadQuestion({
  serverId,
  thread,
  question,
  first,
  answering,
  dismissal,
  onShowTasks,
}: {
  serverId: string;
  thread: SubThreadQuestions;
  question: AgentQuestion;
  first: boolean;
  answering: SubThreadAnswer;
  dismissal: SubThreadDismissal;
  onShowTasks: () => void;
}) {
  const context = useMemo(
    () => (
      <SubThreadOrigin
        serverId={serverId}
        agentId={thread.agentId}
        threadTitle={thread.threadTitle}
        question={question}
      />
    ),
    [question, serverId, thread.agentId, thread.threadTitle],
  );
  return (
    <OpenQuestion
      serverId={serverId}
      agentId={thread.agentId}
      question={question}
      tasks={thread.tasks}
      first={first}
      canAnswer={answering.canAnswer}
      onAnswer={answering.answer}
      canDismiss={dismissal.canDismiss}
      onDismiss={dismissal.supported ? dismissal.dismiss : undefined}
      onShowTasks={onShowTasks}
      context={context}
      forgeContext={thread.forgeContext}
      testIDPrefix="sub-thread-question"
    />
  );
}

/**
 * One sub-thread's waiting questions inside an ancestor's Questions card. Each is answered and
 * deleted through its own thread, exactly as there: the thread showing it is never messaged.
 */
export function SubThreadOpenQuestions({
  serverId,
  thread,
  first,
}: {
  serverId: string;
  thread: SubThreadQuestions;
  /** Nothing is listed above this thread's first question. */
  first: boolean;
}) {
  const { agentId } = thread;
  const answering = useQuestionAnswer(serverId, agentId, false);
  const dismissal = useQuestionDismiss(serverId, agentId, false);
  const showTasks = useCallback(() => navigateToAgent({ serverId, agentId }), [agentId, serverId]);
  const waiting = useMemo(() => thread.open.filter(isWaitingQuestion), [thread.open]);
  if (waiting.length === 0) return null;
  return (
    <ArtifactLinkProvider serverId={serverId} agentId={agentId} lazy>
      {waiting.map((question, index) => (
        <SubThreadQuestion
          key={question.id}
          serverId={serverId}
          thread={thread}
          question={question}
          first={first && index === 0}
          answering={answering}
          dismissal={dismissal}
          onShowTasks={showTasks}
        />
      ))}
    </ArtifactLinkProvider>
  );
}

/** Sub-thread questions as the full view lists them; each card answers through its own thread. */
export function subThreadModalEntries(
  serverId: string,
  threads: readonly SubThreadQuestions[],
  onBeforeNavigate: () => void,
): ExpandedQuestionEntry[] {
  return threads.flatMap((thread) =>
    thread.open.map((question) => ({
      key: `${thread.agentId}:${question.id}`,
      serverId,
      agentId: thread.agentId,
      question,
      tasks: thread.tasks,
      readOnly: false,
      forgeContext: thread.forgeContext,
      onShowTasks: () => {
        onBeforeNavigate();
        navigateToAgent({ serverId, agentId: thread.agentId });
      },
      context: (
        <SubThreadOrigin
          serverId={serverId}
          agentId={thread.agentId}
          threadTitle={thread.threadTitle}
          question={question}
          onBeforeNavigate={onBeforeNavigate}
        />
      ),
      searchContext: thread.threadTitle,
      railSubtitle: thread.threadTitle,
    })),
  );
}

function SubThreadApprovalRow({ approval, first }: { approval: ThreadApproval; first: boolean }) {
  const itemKey = `approval:${approval.key}`;
  const postpone = useCallback(
    () => setApprovalPostponed(itemKey, approval, true),
    [approval, itemKey],
  );
  return (
    <View>
      <ArtifactLinkProvider serverId={approval.serverId} agentId={approval.agentId} lazy>
        <ApprovalItem approval={approval} first={first} testIDPrefix="sub-thread-approval" />
      </ArtifactLinkProvider>
      <View style={styles.approvalPostpone}>
        <PostponeButton postponed={false} onPress={postpone} />
      </View>
    </View>
  );
}

/** Waiting sub-thread approvals (including bypass safety checks) inside an ancestor's Questions card. */
export function SubThreadOpenApprovals({
  approvals,
  first,
}: {
  approvals: readonly ThreadApproval[];
  /** Nothing is listed above the first approval. */
  first: boolean;
}) {
  if (approvals.length === 0) return null;
  return (
    <>
      {approvals.map((approval, index) => (
        <SubThreadApprovalRow key={approval.key} approval={approval} first={first && index === 0} />
      ))}
    </>
  );
}

function approvalStandInQuestion(key: string, title: string): AgentQuestion {
  return {
    id: key,
    question: title,
    why: title,
    recommendedDefault: title,
    askedAt: new Date(0).toISOString(),
    askedBy: "installation",
    status: "open",
  };
}

/** Sub-thread approvals as the full Questions modal lists them (both waiting and postponed). */
export function subThreadApprovalModalEntries(
  approvals: readonly ThreadApproval[],
  onBeforeNavigate: () => void,
): ExpandedQuestionEntry[] {
  return approvals.map((approval) => {
    const key = `approval:${approval.key}`;
    const title = onOneLine(visibleText(approval.threadTitle));
    const postponed = isPostponedRequest(approval.request);
    return {
      key,
      serverId: "",
      agentId: "",
      question: approvalStandInQuestion(key, title),
      tasks: NO_TASKS,
      readOnly: true,
      standalone: {
        body: (
          <ArtifactLinkProvider serverId={approval.serverId} agentId={approval.agentId} lazy>
            <ApprovalItem
              approval={approval}
              first
              onBeforeNavigate={onBeforeNavigate}
              testIDPrefix="sub-thread-approval"
            />
          </ArtifactLinkProvider>
        ),
        tag: "Approval",
        counts: true,
        postponed,
        onTogglePostponed: () => setApprovalPostponed(key, approval, !postponed),
      },
      railSubtitle: approval.projectLabel ?? undefined,
      searchContext: [approval.projectLabel, approval.request.name, approval.request.description]
        .filter(Boolean)
        .join(" "),
    };
  });
}

/** Answered sub-thread questions, latest first, and the thread each came from by question id. */
export function subThreadAnswered(threads: readonly SubThreadQuestions[]): {
  answered: AgentQuestion[];
  origins: Map<string, string>;
} {
  const origins = new Map<string, string>();
  const answered = threads.flatMap((thread) => {
    for (const question of thread.answered) origins.set(question.id, thread.threadTitle);
    return thread.answered;
  });
  answered.sort((left, right) => (right.answeredAt ?? "").localeCompare(left.answeredAt ?? ""));
  return { answered, origins };
}

const styles = StyleSheet.create((theme) => ({
  origin: { flexDirection: "row", alignItems: "center", gap: theme.spacing[1] },
  approvalPostpone: {
    flexDirection: "row",
    justifyContent: "flex-end",
    paddingHorizontal: theme.spacing[2],
    paddingBottom: theme.spacing[1],
  },
  thread: {
    flex: 1,
    minWidth: 0,
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.base,
    fontWeight: theme.fontWeight.medium,
    ...(isWeb ? { userSelect: "text" as const } : {}),
  },
}));
