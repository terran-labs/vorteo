import type { WorkspaceQuotaHold } from "@getpaseo/protocol/usage-limit";
import type { ReactNode } from "react";
import { useShallow } from "zustand/shallow";
import { startedThreadNote, STATUS_EXPLANATION } from "@/components/sidebar/explanations";
import { StatusKey } from "@/components/sidebar/status-key";
import { selectThreadChecklistProgress } from "@/folders-view/state/thread-checklist-progress";
import { usePendingArchiveAgentIds } from "@/hooks/use-archive-agent";
import { useQuotaHoldSummary } from "@/usage-limit/use-quota-hold-summary";
import { useSessionStore } from "@/stores/session-store";
import type { TodoEntry } from "@/types/stream";
import { Text, View } from "react-native";
import { useTranslation } from "react-i18next";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import {
  ChevronRight,
  CirclePause,
  Factory,
  Globe,
  LockKeyhole,
  MessageCircleQuestion,
  Pin,
  Repeat2,
  Server,
} from "lucide-react-native";
import {
  ExecutionEnvironmentIcon,
  useExecutionEnvironmentKind,
} from "@/execution-installation/environment-icon";
import { useHosts } from "@/runtime/host-runtime";
import type { SidebarWorkspaceEntry } from "@/hooks/use-sidebar-workspaces-list";
import {
  MIN_FOLDABLE_THREADS,
  useWorkspaceThreadCount,
} from "@/components/sidebar/workspace-thread-rows";
import { useAppSettings } from "@/hooks/use-settings";
import {
  selectWorkspaceServiceSummary,
  workspaceServiceLabelKey,
} from "@/components/sidebar/workspace-meta-row";
import { StatusMark } from "@/components/status-mark";
import { useWorkspaceQueueCount } from "@/message-queue/workspace-queue-count";
import { useIsLongWait } from "@/open-questions/long-wait";
import {
  useWorkspaceOldestQuestion,
  useWorkspaceOpenQuestionCount,
} from "@/open-questions/workspace-count";
import { useWorkspaceSubagentCount } from "@/subagents/workspace-count";
import {
  ChecklistProgressFlower,
  formatChecklistProgressDetail,
} from "@/task-checklist/progress-flower";
import { reviewWaitSummary } from "@/task-checklist/review-wait";
import { useWorkspaceStatusState } from "@/workspace-status/use-workspace-status-state";
import { useWorkspaceChecklistProgress } from "@/task-checklist/workspace-progress";
import { resolveWorkspaceScriptLink } from "@/utils/workspace-script-links";
import {
  agentStateWord,
  threadRowStateWord,
  type SidebarStatusKeyState,
} from "@/utils/sidebar-agent-state";
import type { StarterNotice } from "@/utils/workspace-agent-activity";
import {
  FACTORY_MANAGED_EXPLANATION,
  useFactoryMembership,
} from "@/workspace/lifecycle/factory-membership";
import { useWorkspaceScheduleState } from "@/workspace/lifecycle/scheduled";
import {
  SYSTEM_MANAGED_EXPLANATION,
  useSystemManaged,
} from "@/workspace/lifecycle/system-membership";
import type { Theme } from "@/styles/theme";

const ThemedCirclePause = withUnistyles(CirclePause);
const ThemedChevronRight = withUnistyles(ChevronRight);
const ThemedFactory = withUnistyles(Factory);
const ThemedGlobe = withUnistyles(Globe);
const ThemedLock = withUnistyles(LockKeyhole);
const ThemedQuestion = withUnistyles(MessageCircleQuestion);
const ThemedPin = withUnistyles(Pin);
const ThemedRepeat = withUnistyles(Repeat2);
const ThemedServer = withUnistyles(Server);

const mutedColor = (theme: Theme) => ({ color: theme.colors.foregroundMuted });
const warningColor = (theme: Theme) => ({ color: theme.colors.statusWarning });
const dangerColor = (theme: Theme) => ({ color: theme.colors.statusDanger });

export interface WorkspaceHoverThreadInfo {
  agentId: string;
  title: string;
  state: SidebarStatusKeyState;
  openQuestions: number;
  questionsSince?: string | null;
  quotaResetsAt?: string | null;
  quotaProvider?: string | null;
  migratedFromDev?: boolean;
  isPinned?: boolean;
  finishedForStarter?: boolean;
  resultSummary?: string;
  starterNotice?: StarterNotice;
}

function IconLegendRow({
  label,
  description,
  testID,
  children,
}: {
  label: string;
  description?: string;
  testID: string;
  children: ReactNode;
}) {
  return (
    <View style={styles.row} testID={testID}>
      <View style={styles.iconSlot}>{children}</View>
      <View style={styles.textColumn}>
        <Text style={styles.text} numberOfLines={2}>
          {label}
        </Text>
        {description ? (
          <Text style={styles.description} numberOfLines={3}>
            {description}
          </Text>
        ) : null}
      </View>
    </View>
  );
}

/** States that explain themselves with a sentence about the thread, when there is one. */
function NotedStatusRow({
  state,
  thread,
}: {
  state: SidebarStatusKeyState;
  thread?: WorkspaceHoverThreadInfo;
}) {
  const { t } = useTranslation();
  const note = startedThreadNote(thread ?? { state });
  // An idle thread with nothing to report keeps its card without a status line.
  if (state === "done" && !note) return null;
  return (
    <IconLegendRow
      label={threadRowStateWord({ state, finishedForStarter: thread?.finishedForStarter }, t)}
      description={note}
      testID={`hover-card-icon-status-${state}`}
    >
      <StatusMark state={state} surface="popover" />
    </IconLegendRow>
  );
}

function StatusIconRow({
  state,
  reviewTasks,
  serverId,
  quotaHold,
  thread,
}: {
  thread?: WorkspaceHoverThreadInfo;
  state: SidebarStatusKeyState;
  reviewTasks: readonly TodoEntry[];
  serverId: string;
  quotaHold?: WorkspaceQuotaHold | null;
}) {
  const { t } = useTranslation();
  const label = agentStateWord(state, t);
  const quotaSummary = useQuotaHoldSummary({
    serverId,
    quotaHold,
    enabled: state === "quota_held",
  });

  if (state === "running") {
    return (
      <IconLegendRow label={label} testID="hover-card-icon-status-running">
        <StatusMark state="running" surface="popover" />
      </IconLegendRow>
    );
  }
  if (state === "needs_input") {
    return (
      <IconLegendRow label={label} testID="hover-card-icon-status-needs-input">
        <StatusMark state="needs_input" surface="popover" />
      </IconLegendRow>
    );
  }
  if (state === "unfinished") {
    return (
      <IconLegendRow
        label={label}
        description={STATUS_EXPLANATION.unfinished}
        testID="hover-card-icon-status-unfinished"
      >
        <StatusMark state="unfinished" surface="popover" />
      </IconLegendRow>
    );
  }
  if (state === "waiting") {
    const summary = reviewWaitSummary(reviewTasks);
    const firstTitle = summary.rows[0]?.title;
    const reviewLabel = firstTitle ? `${summary.heading}: ${firstTitle}` : summary.heading;
    return (
      <IconLegendRow
        label={reviewLabel}
        description={firstTitle ? undefined : STATUS_EXPLANATION.waiting}
        testID="hover-card-icon-status-review"
      >
        <StatusMark state="waiting" surface="popover" />
      </IconLegendRow>
    );
  }
  // A held workspace names the account that ran out and when it resets, as its threads do.
  if (state === "quota_held" && quotaSummary) {
    return (
      <IconLegendRow label={quotaSummary.description} testID="hover-card-icon-status-quota-held">
        <StatusMark state="quota_held" surface="popover" />
      </IconLegendRow>
    );
  }
  if (state === "quota_held") {
    return (
      <IconLegendRow label={label} testID="hover-card-icon-status-quota-held">
        <StatusMark state="quota_held" surface="popover" />
      </IconLegendRow>
    );
  }
  if (state === "attention") {
    return (
      <IconLegendRow label={label} testID="hover-card-icon-status-attention">
        <StatusMark state="attention" surface="popover" />
      </IconLegendRow>
    );
  }
  return <NotedStatusRow state={state} thread={thread} />;
}

/** Explains the row's thread count ("3 ⌄"), drawn as on the row: the count and a caret. */
function ThreadFoldIconRow({ workspace }: { workspace: SidebarWorkspaceEntry }) {
  const { t } = useTranslation();
  const count = useWorkspaceThreadCount(workspace.serverId, workspace.workspaceId);
  if (count < MIN_FOLDABLE_THREADS) return null;
  return (
    <IconLegendRow
      label={t("sidebar.threads.foldHint", { count })}
      testID="hover-card-icon-threads"
    >
      <View style={styles.threadCount}>
        <Text style={styles.threadCountText}>{count}</Text>
        <ThemedChevronRight size={10} uniProps={mutedColor} />
      </View>
    </IconLegendRow>
  );
}

function LifecycleIconRows({ workspace }: { workspace: SidebarWorkspaceEntry }) {
  const scheduled = useWorkspaceScheduleState(workspace.serverId, workspace.workspaceId);
  const membership = useFactoryMembership(workspace.serverId, workspace.workspaceId);
  const systemManaged = useSystemManaged(workspace.serverId, workspace.workspaceId);
  const factory = Boolean(membership);
  const hideFactory = Boolean(
    workspace.factoryMembership?.installationId.startsWith("project-factory:"),
  );
  const locked = workspace.protected && !factory;
  const protectedLabel = systemManaged ? SYSTEM_MANAGED_EXPLANATION : "Protected";

  return (
    <>
      {locked ? (
        <IconLegendRow label={protectedLabel} testID="hover-card-icon-protected">
          <ThemedLock size={12} uniProps={mutedColor} />
        </IconLegendRow>
      ) : null}
      {factory && !hideFactory ? (
        <IconLegendRow label={FACTORY_MANAGED_EXPLANATION} testID="hover-card-icon-factory">
          <ThemedFactory size={12} uniProps={mutedColor} />
        </IconLegendRow>
      ) : null}
      {scheduled === "paused" ? (
        <IconLegendRow label="Paused" testID="hover-card-icon-paused">
          <ThemedCirclePause size={12} uniProps={mutedColor} />
        </IconLegendRow>
      ) : null}
      {scheduled && scheduled !== "paused" ? (
        <IconLegendRow label="Scheduled" testID="hover-card-icon-scheduled">
          <ThemedRepeat size={12} uniProps={mutedColor} />
        </IconLegendRow>
      ) : null}
    </>
  );
}

function ActivityIconRows({
  workspace,
  thread,
}: {
  workspace: SidebarWorkspaceEntry;
  thread?: WorkspaceHoverThreadInfo;
}) {
  const { t } = useTranslation();
  const {
    settings: { sidebarRowItems },
  } = useAppSettings();
  const badgesVisible = sidebarRowItems.activityBadges;
  const workspaceOpenQuestions = useWorkspaceOpenQuestionCount(
    workspace.serverId,
    workspace.workspaceId,
  );
  const openQuestions = thread ? thread.openQuestions : workspaceOpenQuestions;
  const workspaceOldest = useWorkspaceOldestQuestion(workspace.serverId, workspace.workspaceId);
  const longWait = useIsLongWait(thread ? thread.questionsSince : workspaceOldest);
  const queuedMessages = useWorkspaceQueueCount(workspace.serverId, workspace.workspaceId);
  const activeSubagents = useWorkspaceSubagentCount(workspace.serverId, workspace.workspaceId);
  const workspaceChecklistProgress = useWorkspaceChecklistProgress(
    workspace.serverId,
    workspace.workspaceId,
  );
  const pendingArchive = usePendingArchiveAgentIds(workspace.serverId);
  const threadChecklistProgress = useSessionStore(
    useShallow((state) =>
      thread
        ? selectThreadChecklistProgress(state, workspace.serverId, thread.agentId, pendingArchive)
        : null,
    ),
  );
  const checklistProgress = thread ? threadChecklistProgress : workspaceChecklistProgress;

  return (
    <>
      {badgesVisible && openQuestions > 0 ? (
        <IconLegendRow
          label={`${openQuestions} open ${openQuestions === 1 ? "question" : "questions"}`}
          description={longWait ? "Waiting for you for over 30 minutes." : undefined}
          testID="hover-card-icon-open-questions"
        >
          <ThemedQuestion size={12} uniProps={warningColor} />
        </IconLegendRow>
      ) : null}
      {badgesVisible && queuedMessages > 0 ? (
        <IconLegendRow
          label={`${queuedMessages} queued ${queuedMessages === 1 ? "message" : "messages"}`}
          testID="hover-card-icon-queue"
        >
          <View style={styles.codeBadge}>
            <Text style={styles.codeBadgeText}>Q{queuedMessages}</Text>
          </View>
        </IconLegendRow>
      ) : null}
      {badgesVisible && activeSubagents > 0 ? (
        <IconLegendRow
          label={`${activeSubagents} active ${activeSubagents === 1 ? "subagent" : "subagents"}`}
          testID="hover-card-icon-subagents"
        >
          <View style={styles.codeBadge}>
            <Text style={styles.codeBadgeText}>A{activeSubagents}</Text>
          </View>
        </IconLegendRow>
      ) : null}
      {sidebarRowItems.activityBadges && checklistProgress ? (
        <IconLegendRow
          label={formatChecklistProgressDetail(checklistProgress, t)}
          testID="hover-card-icon-checklist"
        >
          <ChecklistProgressFlower {...checklistProgress} size={14} tooltip={false} />
        </IconLegendRow>
      ) : null}
    </>
  );
}

function RunningServiceFallbackRow({ workspace }: { workspace: SidebarWorkspaceEntry }) {
  const { t } = useTranslation();
  const service = selectWorkspaceServiceSummary(workspace.scripts);
  if (!service) return null;
  // WorkspacePreviewRows already renders a Globe row for scripts with public preview links.
  const serviceHasPublicPreview = workspace.scripts.some(
    (script) =>
      script.scriptName === service.name &&
      resolveWorkspaceScriptLink({ script, activeConnection: null }).targets.some(
        (link) => link.kind === "public",
      ),
  );
  if (serviceHasPublicPreview) return null;
  return (
    <IconLegendRow
      label={t(workspaceServiceLabelKey(service), { name: service.name })}
      testID="hover-card-icon-service"
    >
      <ThemedGlobe size={12} uniProps={service.health === "unhealthy" ? dangerColor : mutedColor} />
    </IconLegendRow>
  );
}

/**
 * Renders the environment / host row inside `WorkspaceHoverCard`, using `ExecutionEnvironmentIcon`
 * (monitor-with-key for Host full account access, Box for Dev container) and falling back to
 * `Server` only for non-installation remote hosts.
 */
export function WorkspaceHoverHostRow({ serverId }: { serverId: string }) {
  const hosts = useHosts();
  const host = hosts.find((candidate) => candidate.serverId === serverId);
  const label = host?.label?.trim() || serverId;
  const environmentKind = useExecutionEnvironmentKind(serverId);

  return (
    <View style={styles.row}>
      <View style={styles.iconSlot}>
        {environmentKind ? (
          <ExecutionEnvironmentIcon
            serverId={serverId}
            size={12}
            color="muted"
            keyBackdrop="surface1"
          />
        ) : (
          <ThemedServer size={12} uniProps={mutedColor} />
        )}
      </View>
      <Text style={styles.text} numberOfLines={1} testID="hover-card-workspace-host">
        {label}
      </Text>
    </View>
  );
}

function resolveHoverQuotaHold(
  thread: WorkspaceHoverThreadInfo | undefined,
  workspaceQuotaHold: WorkspaceQuotaHold | null,
): WorkspaceQuotaHold | null {
  if (!thread) return workspaceQuotaHold;
  if (thread.state === "quota_held" && (thread.quotaResetsAt || thread.quotaProvider)) {
    return {
      resetsAt: thread.quotaResetsAt ?? undefined,
      provider: thread.quotaProvider ?? undefined,
    };
  }
  return workspaceQuotaHold;
}

/**
 * Renders one icon-matched explanation row in `WorkspaceHoverCard` for every status, lifecycle,
 * activity, or trailing icon currently shown on the corresponding sidebar workspace row.
 */
export function WorkspaceHoverIconRows({
  workspace,
  loading,
  showPinMarker = false,
  showThreadFold = false,
  hasFactoryReview = false,
  thread,
}: {
  workspace: SidebarWorkspaceEntry;
  loading?: boolean;
  showPinMarker?: boolean;
  /**
   * Whether the row this card belongs to has the thread count that folds its threads out. Only
   * rows in the project list do; a grouped row must not explain a control it lacks.
   */
  showThreadFold?: boolean;
  hasFactoryReview?: boolean;
  thread?: WorkspaceHoverThreadInfo;
}) {
  const { t } = useTranslation();
  const { state, reviewTasks } = useWorkspaceStatusState({
    serverId: workspace.serverId,
    workspaceId: workspace.workspaceId,
    bucket: loading ? "running" : workspace.statusBucket,
    factoryWorker: workspace.factoryIssue !== undefined,
  });
  // The row draws the held clock from the Host's report first; the card follows it.
  const workspaceCurrent = workspace.usageLimitHeld && !loading ? "quota_held" : state;
  const current = thread ? thread.state : workspaceCurrent;
  // The sidebar entry carries only whether it is held; the Host's hold names the account.
  const workspaceQuotaHold = useSessionStore(
    (session) =>
      session.sessions[workspace.serverId]?.workspaces.get(workspace.workspaceId)?.quotaHold ??
      null,
  );
  const quotaHold = resolveHoverQuotaHold(thread, workspaceQuotaHold);
  return (
    <>
      <StatusIconRow
        state={current}
        reviewTasks={reviewTasks}
        serverId={workspace.serverId}
        quotaHold={quotaHold}
        thread={thread}
      />
      {thread?.migratedFromDev ? (
        <IconLegendRow
          label={t("sidebar.threads.migratedFromDevTooltip")}
          testID="hover-card-icon-migrated-from-dev"
        >
          <View style={styles.codeBadge}>
            <Text style={styles.codeBadgeText}>{t("sidebar.threads.migratedFromDevBadge")}</Text>
          </View>
        </IconLegendRow>
      ) : null}
      {showThreadFold ? <ThreadFoldIconRow workspace={workspace} /> : null}
      {showPinMarker ? (
        <IconLegendRow label="Pinned" testID="hover-card-icon-pinned">
          <ThemedPin size={12} uniProps={mutedColor} />
        </IconLegendRow>
      ) : null}
      <LifecycleIconRows workspace={workspace} />
      <ActivityIconRows workspace={workspace} thread={thread} />
      {hasFactoryReview ? (
        <IconLegendRow
          label={t("projectFactory.reviewBadge")}
          testID="hover-card-icon-factory-review"
        >
          <Text style={styles.reviewDot}>●</Text>
        </IconLegendRow>
      ) : null}
      <RunningServiceFallbackRow workspace={workspace} />
      <View style={styles.statusKey}>
        <StatusKey current={current} />
      </View>
    </>
  );
}

const styles = StyleSheet.create((theme) => ({
  row: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[1.5],
    paddingHorizontal: theme.spacing[3],
    paddingBottom: theme.spacing[2],
  },
  statusKey: {
    paddingHorizontal: theme.spacing[3],
    paddingBottom: theme.spacing[2],
  },
  iconSlot: {
    width: 16,
    minHeight: 16,
    alignItems: "center",
    justifyContent: "center",
    flexShrink: 0,
  },
  textColumn: {
    flex: 1,
    minWidth: 0,
    gap: 2,
  },
  text: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
    fontWeight: theme.fontWeight.normal,
  },
  description: {
    color: theme.colors.foregroundExtraMuted,
    fontSize: theme.fontSize.sm,
    lineHeight: theme.fontSize.sm * 1.35,
  },
  threadCount: {
    flexDirection: "row",
    alignItems: "center",
  },
  threadCountText: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
  },
  codeBadge: {
    backgroundColor: theme.colors.surface2,
    borderRadius: theme.borderRadius.sm,
    paddingHorizontal: 3,
    paddingVertical: 0.5,
    alignItems: "center",
    justifyContent: "center",
  },
  codeBadgeText: {
    color: theme.colors.foregroundMuted,
    fontSize: 10,
    lineHeight: 12,
    fontWeight: theme.fontWeight.medium,
  },
  reviewDot: {
    color: theme.colors.foregroundMuted,
    fontSize: 10,
    lineHeight: 12,
  },
}));
