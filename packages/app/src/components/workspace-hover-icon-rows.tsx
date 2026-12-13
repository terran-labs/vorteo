import type { ReactNode } from "react";
import { StatusKey } from "@/components/sidebar/status-key";
import type { TodoEntry } from "@/types/stream";
import { Text, View } from "react-native";
import { useTranslation } from "react-i18next";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import {
  CircleAlert,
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
import { useAppSettings } from "@/hooks/use-settings";
import { useSidebarWidth } from "@/components/sidebar/sidebar-width";
import {
  selectWorkspaceServiceSummary,
  workspaceServiceLabelKey,
} from "@/components/sidebar/workspace-meta-row";
import { StatusRing } from "@/components/status-ring";
import { useWorkspaceQueueCount } from "@/message-queue/workspace-queue-count";
import { useWorkspaceOpenQuestionCount } from "@/open-questions/workspace-count";
import { useWorkspaceSubagentCount } from "@/subagents/workspace-count";
import {
  ChecklistProgressFlower,
  formatChecklistProgressDetail,
} from "@/task-checklist/progress-flower";
import { reviewWaitSummary, showsReviewWait } from "@/task-checklist/review-wait";
import { ReviewWaitHourglass } from "@/task-checklist/review-wait-hourglass";
import { useWorkspaceReviewTasks } from "@/task-checklist/use-workspace-review-tasks";
import { useWorkspaceChecklistProgress } from "@/task-checklist/workspace-progress";
import { resolveWorkspaceScriptLink } from "@/utils/workspace-script-links";
import { agentStateWord, type SidebarStatusKeyState } from "@/utils/sidebar-agent-state";
import { getStatusDotColor } from "@/utils/status-dot-color";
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

const ThemedCircleAlert = withUnistyles(CircleAlert);
const ThemedCirclePause = withUnistyles(CirclePause);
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
const needsInputAlertColor = (theme: Theme) => ({
  color: theme.colors.surface0,
  fill: getStatusDotColor({ theme, bucket: "needs_input" }) ?? undefined,
});

function IconLegendRow({
  label,
  testID,
  children,
}: {
  label: string;
  testID: string;
  children: ReactNode;
}) {
  return (
    <View style={styles.row} testID={testID}>
      <View style={styles.iconSlot}>{children}</View>
      <Text style={styles.text} numberOfLines={2}>
        {label}
      </Text>
    </View>
  );
}

function StatusIconRow({
  state,
  reviewTasks,
}: {
  state: SidebarStatusKeyState;
  reviewTasks: readonly TodoEntry[];
}) {
  const { t } = useTranslation();
  const label = agentStateWord(state, t);

  if (state === "running") {
    return (
      <IconLegendRow label={label} testID="hover-card-icon-status-running">
        <View style={styles.ringScale}>
          <StatusRing variant="task" tempo="calm" />
        </View>
      </IconLegendRow>
    );
  }
  if (state === "needs_input") {
    return (
      <IconLegendRow label={label} testID="hover-card-icon-status-needs-input">
        <ThemedCircleAlert size={13} uniProps={needsInputAlertColor} />
      </IconLegendRow>
    );
  }
  if (state === "waiting") {
    const summary = reviewWaitSummary(reviewTasks);
    const firstTitle = summary.rows[0]?.title;
    const reviewLabel = firstTitle ? `${summary.heading}: ${firstTitle}` : summary.heading;
    return (
      <IconLegendRow label={reviewLabel} testID="hover-card-icon-status-review">
        <View style={styles.hourglassScale}>
          <ReviewWaitHourglass muted />
        </View>
      </IconLegendRow>
    );
  }
  if (state === "attention") {
    return (
      <IconLegendRow label={label} testID="hover-card-icon-status-attention">
        <View style={styles.attentionDot} />
      </IconLegendRow>
    );
  }
  if (state === "failed") {
    return (
      <IconLegendRow label={label} testID="hover-card-icon-status-failed">
        <View style={styles.failedDot} />
      </IconLegendRow>
    );
  }
  return null;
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

function ActivityIconRows({ workspace }: { workspace: SidebarWorkspaceEntry }) {
  const { t } = useTranslation();
  const {
    settings: { sidebarRowItems },
  } = useAppSettings();
  const width = useSidebarWidth();
  const badgesVisible = sidebarRowItems.activityBadges && width >= 280;
  const openQuestions = useWorkspaceOpenQuestionCount(workspace.serverId, workspace.workspaceId);
  const queuedMessages = useWorkspaceQueueCount(workspace.serverId, workspace.workspaceId);
  const activeSubagents = useWorkspaceSubagentCount(workspace.serverId, workspace.workspaceId);
  const checklistProgress = useWorkspaceChecklistProgress(
    workspace.serverId,
    workspace.workspaceId,
  );

  return (
    <>
      {badgesVisible && openQuestions > 0 ? (
        <IconLegendRow
          label={`${openQuestions} open ${openQuestions === 1 ? "question" : "questions"}`}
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
  const hasPublicPreview = workspace.scripts.some((script) =>
    resolveWorkspaceScriptLink({ script, activeConnection: null }).targets.some(
      (link) => link.kind === "public",
    ),
  );
  if (hasPublicPreview) return null;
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

/**
 * Renders one icon-matched explanation row in `WorkspaceHoverCard` for every status, lifecycle,
 * activity, or trailing icon currently shown on the corresponding sidebar workspace row.
 */
export function WorkspaceHoverIconRows({
  workspace,
  loading,
  showProjectIcon,
  showPinMarker = false,
  hasFactoryReview = false,
}: {
  workspace: SidebarWorkspaceEntry;
  loading?: boolean;
  showProjectIcon?: boolean;
  showPinMarker?: boolean;
  hasFactoryReview?: boolean;
}) {
  const { t } = useTranslation();
  const reviewTasks = useWorkspaceReviewTasks(workspace.serverId, workspace.workspaceId);
  const bucket = loading ? "running" : workspace.statusBucket;
  const waitsForReview = !showProjectIcon && showsReviewWait(bucket, reviewTasks.length);
  const current = waitsForReview ? "waiting" : bucket;
  return (
    <>
      <StatusIconRow state={current} reviewTasks={reviewTasks} />
      {showPinMarker ? (
        <IconLegendRow label="Pinned" testID="hover-card-icon-pinned">
          <ThemedPin size={12} uniProps={mutedColor} />
        </IconLegendRow>
      ) : null}
      <LifecycleIconRows workspace={workspace} />
      <ActivityIconRows workspace={workspace} />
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
  text: {
    flex: 1,
    minWidth: 0,
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
    fontWeight: theme.fontWeight.normal,
  },
  ringScale: {
    transform: [{ scale: 0.65 }],
  },
  hourglassScale: {
    transform: [{ scale: 0.78 }],
  },
  attentionDot: {
    width: 7,
    height: 7,
    borderRadius: theme.borderRadius.full,
    backgroundColor: getStatusDotColor({ theme, bucket: "attention" }) ?? undefined,
  },
  failedDot: {
    width: 7,
    height: 7,
    borderRadius: theme.borderRadius.full,
    backgroundColor: getStatusDotColor({ theme, bucket: "failed" }) ?? undefined,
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
