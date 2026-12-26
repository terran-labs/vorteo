import type { WorkspaceQuotaHold } from "@getpaseo/protocol/usage-limit";
import { StatusHint } from "./status-key";
import { getStatusBucketLabel } from "@/hooks/sidebar-status-view-model";
import { useQuotaHoldSummary } from "@/usage-limit/use-quota-hold-summary";
import { useSessionStore } from "@/stores/session-store";
import { STATUS_EXPLANATION, WORKSPACE_BUSY_EXPLANATION } from "./explanations";
import { WorkspaceStatusLine } from "./factory-status";
import { useTranslation } from "react-i18next";
import { useProjectFactory } from "./factory-instructions";
import { isSystemFactoryRole } from "@/workspace/lifecycle/system-workspace";
import { SIDEBAR_OPTIONAL_MARKS_WIDTH, useSidebarWidth } from "./sidebar-width";
import { WorkspaceLifecycleIndicators } from "@/workspace/lifecycle/indicators";
import {
  ExecutionEnvironmentIcon,
  useHasExecutionEnvironment,
  useExecutionEnvironmentKind,
} from "@/execution-installation/environment-icon";
import {
  WorkspaceChecklistProgress,
  useWorkspaceChecklistProgress,
} from "@/task-checklist/workspace-progress";
import { ReviewWaitIndicator } from "@/task-checklist/review-wait-indicator";
import {
  useWorkspaceNamedState,
  useWorkspaceStatusState,
} from "@/workspace-status/use-workspace-status-state";
import type { SidebarStatusKeyState } from "@/utils/sidebar-agent-state";
import { WorkspaceQueueCount } from "@/message-queue/workspace-queue-count";
import { WorkspaceOpenQuestionCount } from "@/open-questions/workspace-count";
import { WorkspaceSubagentCount } from "@/subagents/workspace-count";

import { memo, useContext, useMemo, useState, type ReactElement, type ReactNode } from "react";
import { Text, View, type ViewStyle } from "react-native";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import { Pin } from "lucide-react-native";
import { sidebarIndent } from "@/components/sidebar/indent";
import { ProjectStatusIndicator } from "@/components/sidebar/project-leading-visual";
import type { SidebarSurfaceBackdrop } from "@/styles/surface-backdrop";
import {
  WorkspaceMetaRow,
  ServiceItem,
  selectWorkspaceServiceSummary,
  type WorkspaceServiceSummary,
} from "@/components/sidebar/workspace-meta-row";
import { WorkspaceHoverCard } from "@/components/workspace-hover-card";
import type { HostBadgeModel } from "@/hosts/appearance";
import type { SidebarWorkspaceEntry } from "@/hooks/use-sidebar-workspaces-list";
import {
  hasSidebarWorkspaceTrailing,
  type SidebarWorkspaceTrailing,
} from "@/components/sidebar/workspace-trailing";
import { useAppSettings } from "@/hooks/use-settings";
import { densityIconBox } from "@/styles/density";
import { isWeb } from "@/constants/platform";
import { LIST_ROW_ICON_TEXT_GAP } from "@/styles/list-row-metrics";
import { inlineUnistylesStyle } from "@/styles/unistyles-inline-style";
import { ICON_SIZE, type Theme } from "@/styles/theme";
import { shouldRenderSyncedStatusLoader } from "@/utils/status-loader";
import { StatusMark } from "@/components/status-mark";
import { FadingSingleLineText } from "@/components/ui/fading-single-line-text";
import { useLayoutSetting } from "@/layout-settings/use-layout-setting";
import { resolveSidebarWorkspacePrimaryLabel } from "@/components/sidebar/sidebar-workspace-title";
import { WorkspaceLabelChip } from "@/workspace-labels/chip";
import { useWorkspaceLabelDefinitions } from "@/workspace-labels";
import { SIDEBAR_TRAILING_ICON_SLOT } from "./trailing-icon-slot";
import { SIDEBAR_LIT_OPACITY, SidebarRowToneContext, useSidebarRowTone } from "./row-tone";

import { useWorkspaceScheduleState } from "@/workspace/lifecycle/scheduled";
import {
  FACTORY_MANAGED_EXPLANATION,
  useFactoryMembership,
} from "@/workspace/lifecycle/factory-membership";
import {
  SYSTEM_MANAGED_EXPLANATION,
  useSystemManaged,
} from "@/workspace/lifecycle/system-membership";
import {
  resolveWorkspaceRowBudget,
  SidebarProjectDepthContext,
  SidebarWorkspaceBudgetContext,
  SidebarWorkspaceMetricsContext,
  useSidebarWorkspaceBudget,
  useWorkspaceRowMode,
} from "./workspace-row-budget";
import { SidebarWorkspaceTrailingMarks } from "./workspace-menu-reveal";

export { SIDEBAR_WORKSPACE_HOVER_GROUP, SIDEBAR_CALM_OPACITY } from "./row-tone";
export {
  SidebarWorkspaceMenuReveal,
  SidebarWorkspaceTrailingActionSlot,
} from "./workspace-menu-reveal";

/** Rows stay at full strength only when they want the owner's eye. */
const ATTENTION_BUCKETS = new Set<SidebarStatusKeyState>([
  "needs_input",
  "attention",
  "failed",
  "stalled",
]);

/**
 * The sidebar's calm look: a row that is not open, not hovered and not asking for anything
 * takes muted text and icons, so the rows that need attention stand out.
 * Workspace rows pass `hovered: false` and lift the calm look with CSS group hover instead, so it
 * settles when the list moves under a resting cursor.
 */
export function isSidebarRowCalm(input: {
  selected?: boolean;
  hovered: boolean;
  bucket?: SidebarStatusKeyState | null;
}): boolean {
  if (input.selected || input.hovered) return false;
  return !(input.bucket && ATTENTION_BUCKETS.has(input.bucket));
}

// The pin marker beside a pinned workspace in its home location.
const foregroundMutedColorMapping = (theme: Theme) => ({
  color: theme.colors.foregroundMuted,
});
const ThemedPin = withUnistyles(Pin);

/**
 * Wraps a workspace row in its hover card and owns its context-menu state. The row's fill, title
 * strength, calm-tone lift, knockout backdrops and kebab reveal all follow CSS hover, so nothing
 * here tracks the pointer.
 */
export function SidebarWorkspaceRowFrame({
  workspace,
  loading,
  isDragging = false,
  showPinMarker = false,
  indentLevel = 0,
  showThreadFold = false,
  children,
}: {
  workspace: SidebarWorkspaceEntry;
  loading?: boolean;
  isDragging?: boolean;
  showPinMarker?: boolean;
  /** Whether this row has the thread count that folds its threads out (project list rows). */
  showThreadFold?: boolean;
  children: (input: {
    contextMenuOpen: boolean;
    onContextMenuOpenChange: (open: boolean) => void;
    indentLevel: number;
    rowInset: number;
  }) => ReactNode;
  indentLevel?: number;
}) {
  const [contextMenuOpen, setContextMenuOpen] = useState(false);
  const { t } = useTranslation();
  const width = useSidebarWidth();
  const { fontSize, statusWidth } = useContext(SidebarWorkspaceMetricsContext);
  const mode = useWorkspaceRowMode();
  const rootDepth = useContext(SidebarProjectDepthContext);
  const scheduled = Boolean(useWorkspaceScheduleState(workspace.serverId, workspace.workspaceId));
  const membership = useFactoryMembership(workspace.serverId, workspace.workspaceId);
  const systemManaged = useSystemManaged(workspace.serverId, workspace.workspaceId);
  const host = useExecutionEnvironmentKind(workspace.serverId) === "host";
  const factoryReview = useFactoryReviewMark(workspace);
  const protection = membership
    ? !workspace.factoryMembership?.installationId.startsWith("project-factory:")
    : workspace.protected === true;
  const {
    settings: { sidebarRowItems },
  } = useAppSettings();
  const service = selectWorkspaceServiceSummary(workspace.scripts);
  const optional = width >= SIDEBAR_OPTIONAL_MARKS_WIDTH;
  const checklist = useWorkspaceChecklistProgress(
    workspace.serverId,
    workspace.workspaceId,
    sidebarRowItems.activityBadges,
  );
  const checklistShown = sidebarRowItems.activityBadges && checklist && checklist.total > 0;
  const optionalWidth = optional ? [service, checklistShown].filter(Boolean).length * 24 : 0;
  const depth = rootDepth.logical + indentLevel;
  const layout = useMemo(
    () =>
      resolveWorkspaceRowBudget({
        width,
        fontSize,
        depth,
        mode,
        statusWidth,
        scheduled,
        info: { pin: showPinMarker, protection, host, factoryReview },
        optionalWidth,
      }),
    [
      width,
      fontSize,
      depth,
      mode,
      statusWidth,
      scheduled,
      showPinMarker,
      protection,
      host,
      factoryReview,
      optionalWidth,
    ],
  );
  const systemProtectionLabel = systemManaged ? SYSTEM_MANAGED_EXPLANATION : "Protected thread";
  const protectionLabel = membership ? FACTORY_MANAGED_EXPLANATION : systemProtectionLabel;
  const budget = useMemo(() => {
    const infoLabels = {
      pin: t("sidebar.pinned.title"),
      protection: protectionLabel,
      factoryReview: t("projectFactory.reviewBadge"),
    };
    const hiddenLabels = layout.hidden
      .filter((mark) => mark !== "host")
      .map((mark) => infoLabels[mark]);
    return { layout, hiddenLabels, checklistProgress: checklist };
  }, [checklist, layout, protectionLabel, t]);

  return (
    <SidebarWorkspaceBudgetContext.Provider value={budget}>
      <WorkspaceHoverCard
        workspace={workspace}
        loading={loading}
        prHint={workspace.prHint}
        isDragging={isDragging}
        disabled={contextMenuOpen}
        showPinMarker={showPinMarker}
        showThreadFold={showThreadFold}
      >
        {children({
          contextMenuOpen,
          onContextMenuOpenChange: setContextMenuOpen,
          indentLevel: Math.max(0, layout.depth - rootDepth.applied),
          rowInset: layout.rowInset,
        })}
      </WorkspaceHoverCard>
    </SidebarWorkspaceBudgetContext.Provider>
  );
}

function WorkspaceActivityBadges({
  serverId,
  workspaceId,
  visible,
}: {
  serverId: string;
  workspaceId: string;
  visible: boolean;
}) {
  if (!visible) return null;
  return (
    <>
      <WorkspaceOpenQuestionCount serverId={serverId} workspaceId={workspaceId} />
      <WorkspaceQueueCount serverId={serverId} workspaceId={workspaceId} />
      <WorkspaceSubagentCount serverId={serverId} workspaceId={workspaceId} />
    </>
  );
}

function visibleHostBadge(installedEnvironment: boolean, badge: HostBadgeModel | null | undefined) {
  return installedEnvironment ? null : (badge ?? null);
}

export const SidebarWorkspaceRowContent = memo(function SidebarWorkspaceRowContent({
  workspace,
  hostBadge,
  leadingProjectName = null,
  leadingProjectIconDataUri = null,
  backdrop,
  isLoading,
  isCreating = false,
  shortcutNumber = null,
  showShortcutBadge = false,
  reserveIdleStatusIndicatorSpace = true,
  selected = false,
  children,
}: {
  /** The open workspace keeps full strength. */
  selected?: boolean;
  workspace: SidebarWorkspaceEntry;
  hostBadge?: HostBadgeModel | null;
  /** Hoisted rows use their project icon as the leading visual because no project row contains them. */
  leadingProjectName?: string | null;
  leadingProjectIconDataUri?: string | null;
  serviceSummary?: WorkspaceServiceSummary | null;
  /** The row's resting background, so the project status badge can knock out of it. */
  backdrop: SidebarSurfaceBackdrop;
  isLoading: boolean;
  isCreating?: boolean;
  shortcutNumber?: number | null;
  showShortcutBadge?: boolean;
  /** Keep the empty leading slot when the workspace has no active status. */
  reserveIdleStatusIndicatorSpace?: boolean;
  children?: ReactNode;
}) {
  const {
    settings: { workspaceTitleSource, workspaceStatusLine },
  } = useAppSettings();
  const workspaceLabel = resolveSidebarWorkspacePrimaryLabel({
    workspace,
    workspaceTitleSource,
  });

  const installedEnvironment = useHasExecutionEnvironment(workspace.serverId);
  const width = useSidebarWidth();
  // Bright text and icons mean something to review, so hover never brightens a row.
  const namedState = useWorkspaceNamedState(workspace);
  const calm = isSidebarRowCalm({ selected, hovered: false, bucket: namedState });
  const layout = useSidebarWorkspaceBudget()?.layout;
  const titleWidth = layout?.titleWidth ?? 48;
  const titleGap = layout && inlineUnistylesStyle({ gap: layout.titleGap });
  const reservedTitleWidth = titleWidth + (layout?.titleGap ?? LIST_ROW_ICON_TEXT_GAP);
  const rowRightStyle = useMemo(
    () => [
      sidebarWorkspaceRowStyles.rowRight,
      styles.alignedActions,
      // Beside a long title the counts keep their width until the title is down to its minimum.
      isWeb && inlineUnistylesStyle({ maxWidth: webCalc(`100% - ${reservedTitleWidth}px`) }),
    ],
    [reservedTitleWidth],
  );
  // Thread rows as marks also fade a long Space name at its edge instead of an ellipsis.
  const fadeTitle = useLayoutSetting("sidebarRows") === "mark";
  const workspaceBranchTitleClipStyle = useMemo(
    () => [styles.workspaceBranchTitleClip, inlineUnistylesStyle({ minWidth: titleWidth })],
    [titleWidth],
  );
  const workspaceBranchTextStyle = useMemo(
    () => [
      styles.workspaceBranchText,
      isCreating && styles.workspaceBranchTextCreating,
      calm && styles.managedText,
    ],
    [isCreating, calm],
  );

  return (
    <SidebarRowToneContext.Provider value={calm ? "calm" : "lit"}>
      <View style={styles.workspaceRowContent}>
        <View style={[styles.workspaceRowMain, styles.alignedRow, titleGap]}>
          {leadingProjectName ? (
            <WorkspaceProjectIcon
              workspace={workspace}
              projectName={leadingProjectName}
              iconDataUri={leadingProjectIconDataUri}
              backdrop={backdrop}
              loading={isLoading}
            />
          ) : (
            <WorkspaceRowStatus
              usageLimitHeld={workspace.usageLimitHeld === true}
              serverId={workspace.serverId}
              workspaceId={workspace.workspaceId}
              bucket={workspace.statusBucket}
              factoryWorker={workspace.factoryIssue !== undefined}
              surface={backdrop}
              loading={isLoading}
              reserveIdleSpace={reserveIdleStatusIndicatorSpace}
              muted={calm}
              lit={!calm}
              explain
              focusPassiveMarks={width >= SIDEBAR_OPTIONAL_MARKS_WIDTH}
            />
          )}
          <View style={styles.workspaceContentColumn}>
            <View style={[styles.workspaceTitleRow, styles.alignedRow, titleGap]}>
              {fadeTitle ? (
                <FadingSingleLineText
                  containerStyle={workspaceBranchTitleClipStyle}
                  style={[workspaceBranchTitleClipStyle, workspaceBranchTextStyle]}
                  testID={`sidebar-workspace-title-${workspace.workspaceKey}`}
                >
                  {workspaceLabel}
                </FadingSingleLineText>
              ) : (
                <Text
                  style={[workspaceBranchTitleClipStyle, workspaceBranchTextStyle]}
                  numberOfLines={1}
                >
                  {workspaceLabel}
                </Text>
              )}
              <View style={rowRightStyle}>{children}</View>
            </View>
            <WorkspaceStatusLine workspace={workspace} enabled={workspaceStatusLine === "always"} />
            <WorkspaceMetaRow
              currentBranch={workspace.currentBranch}
              projectName={leadingProjectName}
              hostBadge={visibleHostBadge(installedEnvironment, hostBadge)}
              prHint={workspace.prHint}
              serviceSummary={null}
            />
          </View>
        </View>
        {showShortcutBadge && shortcutNumber !== null ? (
          <View style={styles.shortcutBadgeOverlay} pointerEvents="none">
            <SidebarWorkspaceShortcutBadge number={shortcutNumber} />
          </View>
        ) : null}
      </View>
    </SidebarRowToneContext.Provider>
  );
});

/** The usage-limit hold the Host reports for a workspace; read only while a hint needs it. */
function useWorkspaceQuotaHold(
  serverId: string,
  workspaceId: string,
  enabled: boolean,
): WorkspaceQuotaHold | null {
  return useSessionStore((state) =>
    enabled ? (state.sessions[serverId]?.workspaces.get(workspaceId)?.quotaHold ?? null) : null,
  );
}

/** What hovering a workspace's mark says: busy, the held account and its reset, or the state. */
function resolveWorkspaceStatusHint(input: {
  loading: boolean;
  bucket: SidebarStatusKeyState;
  quotaSummary: ReturnType<typeof useQuotaHoldSummary>;
  t: ReturnType<typeof useTranslation>["t"];
}) {
  if (input.loading) {
    return {
      state: "running" as const,
      label: getStatusBucketLabel("running", input.t),
      description: WORKSPACE_BUSY_EXPLANATION,
    };
  }
  return {
    state: input.bucket,
    label: input.quotaSummary?.heading ?? getStatusBucketLabel(input.bucket, input.t),
    description: input.quotaSummary?.description ?? STATUS_EXPLANATION[input.bucket],
  };
}

/** Names the account a held workspace waits on and when it resets, as thread rows do. */
function useWorkspaceStatusHint(input: {
  serverId: string;
  workspaceId: string;
  loading: boolean;
  bucket: SidebarStatusKeyState;
  explain: boolean;
}) {
  const { t } = useTranslation();
  const held = input.explain && !input.loading && input.bucket === "quota_held";
  const quotaHold = useWorkspaceQuotaHold(input.serverId, input.workspaceId, held);
  const quotaSummary = useQuotaHoldSummary({
    serverId: input.serverId,
    quotaHold,
    enabled: held,
  });
  return resolveWorkspaceStatusHint({
    loading: input.loading,
    bucket: input.bucket,
    quotaSummary,
    t,
  });
}

/**
 * An idle workspace whose root thread waits on a usage limit: the held clock. Hovering it names
 * the account and when it resets. It continues by itself when the account resets, so the row
 * stays calm.
 */
function HeldWorkspaceStatus({
  serverId,
  workspaceId,
  surface,
}: {
  serverId: string;
  workspaceId: string;
  surface: SidebarSurfaceBackdrop;
}) {
  const hint = useWorkspaceStatusHint({
    serverId,
    workspaceId,
    loading: false,
    bucket: "quota_held",
    explain: true,
  });
  return (
    <StatusHint {...hint}>
      <StatusMark state="quota_held" surface={surface} testID="workspace-status-indicator-held" />
    </StatusHint>
  );
}

/**
 * The project's icon on a row that stands outside its project. Its corner carries the state the
 * plain mark would show, so it agrees with the status group the row stands in.
 */
function WorkspaceProjectIcon({
  workspace,
  projectName,
  iconDataUri,
  backdrop,
  loading,
}: {
  workspace: SidebarWorkspaceEntry;
  projectName: string;
  iconDataUri: string | null;
  backdrop: SidebarSurfaceBackdrop;
  loading: boolean;
}) {
  const { state } = useWorkspaceStatusState({
    serverId: workspace.serverId,
    workspaceId: workspace.workspaceId,
    bucket: workspace.statusBucket,
    factoryWorker: workspace.factoryIssue !== undefined,
  });
  return (
    <ProjectStatusIndicator
      iconDataUri={iconDataUri}
      displayName={projectName}
      projectViewKey={workspace.projectViewKey}
      statusBucket={workspace.usageLimitHeld ? "quota_held" : state}
      backdrop={backdrop}
      loading={loading}
      explain
      testID={`sidebar-row-project-icon-${workspace.workspaceKey}`}
    />
  );
}

/** A workspace row's own status: the held clock, or the ordinary indicator. */
function WorkspaceRowStatus({
  usageLimitHeld,
  ...props
}: Parameters<typeof WorkspaceStatusIndicator>[0] & { usageLimitHeld: boolean }) {
  if (usageLimitHeld && !props.loading)
    return (
      <HeldWorkspaceStatus
        serverId={props.serverId}
        workspaceId={props.workspaceId}
        surface={props.surface ?? "surfaceSidebar"}
      />
    );
  return <WorkspaceStatusIndicator {...props} />;
}

export function WorkspaceStatusIndicator({
  serverId,
  workspaceId,
  bucket: statusBucket,
  factoryWorker,
  surface = "surfaceSidebar",
  loading = false,
  reserveIdleSpace = true,
  muted = false,
  lit = false,
  explain = false,
  focusPassiveMarks = true,
}: {
  /** Name the status on hover. Off where the surrounding control already has a tooltip. */
  explain?: boolean;
  serverId: string;
  workspaceId: string;
  bucket: SidebarWorkspaceEntry["statusBucket"];
  /** Every agent in the workspace works one Factory issue. */
  factoryWorker?: boolean;
  surface?: SidebarSurfaceBackdrop;
  loading?: boolean;
  reserveIdleSpace?: boolean;
  muted?: boolean;
  /** A row that wants attention: neutral icons take the title's color and strength. */
  lit?: boolean;
  focusPassiveMarks?: boolean;
}) {
  const litStyle = lit ? styles.litIcon : undefined;
  const { state, reviewTasks } = useWorkspaceStatusState({
    serverId,
    workspaceId,
    bucket: statusBucket,
    factoryWorker,
  });
  // Waiting draws the review hourglass below; every other state draws its own mark.
  const bucket = state === "waiting" ? statusBucket : state;
  const hint = useWorkspaceStatusHint({ serverId, workspaceId, loading, bucket, explain });
  // The review-wait hourglass explains itself; every other mark gets its status's name.
  const named = (mark: ReactElement) =>
    explain ? <StatusHint {...hint}>{mark}</StatusHint> : mark;
  // Busy is the only status that moves, and it is the ring rather than a dot for the same
  // reason it is a dot elsewhere: every status in the sidebar sits in this one slot, so busy
  // has to fill it without displacing anything. A row starting up and a row working are both
  // busy, so they share the ring and differ only in testID. Sidebar rows always use the quiet
  // foreground ring, not the colored agent ring: a list full of working agents should hum, not
  // blink blue at you.
  if (loading) {
    return named(<WorkspaceStatusRing testID="workspace-status-indicator-loading" muted={muted} />);
  }

  if (shouldRenderSyncedStatusLoader({ bucket })) {
    return named(
      <WorkspaceStatusRing
        testID="workspace-status-indicator-running"
        muted={muted}
        lit={lit}
        takesLitStrength
      />,
    );
  }

  const mark = (
    <View style={styles.workspaceStatusDot} testID={`workspace-status-indicator-${bucket}`}>
      <StatusMark state={bucket} surface={surface} tone={muted ? "calm" : undefined} />
    </View>
  );

  if (bucket === "needs_input") return named(mark);

  // An idle thread waiting on a Review item, such as a Builds delivery, is not ready yet.
  if (state === "waiting") {
    // On web the calm hourglass paints `currentColor`, which this wrapper sets (see row-tone).
    return (
      <View style={[litStyle, muted && styles.calmIconColor]}>
        <ReviewWaitIndicator
          tasks={reviewTasks}
          focusable={focusPassiveMarks}
          muted={muted}
          slotStyle={styles.workspaceStatusDot}
        />
      </View>
    );
  }

  // An idle row still gets its faint dot rather than an empty slot. Nested rows are marked as
  // workspaces by indentation alone, and with nothing in the leading slot the rail has no edge to
  // read against — a workspace carrying its own glyph starts looking like a project header.
  if (bucket === "done" && !reserveIdleSpace) return null;

  // Ready to review, Failed and Idle: the shared mark, as every other surface draws it.
  return named(mark);
}

/**
 * The busy ring, in the row's own tone: the calm color on a calm row, the title's color and
 * strength on a lit one, turning at the sidebar's slower tempo so a list of working rows stays
 * quiet.
 */
function WorkspaceStatusRing({
  testID,
  muted,
  lit = false,
  takesLitStrength = false,
}: {
  testID: string;
  muted: boolean;
  lit?: boolean;
  takesLitStrength?: boolean;
}) {
  return (
    <View style={styles.workspaceStatusDot} testID={testID}>
      <View style={[styles.workspaceStatusRing, takesLitStrength && lit && styles.litIcon]}>
        <StatusMark state="running" tone={muted ? "calm" : "lit"} />
      </View>
    </View>
  );
}

export const sidebarWorkspaceRowStyles = StyleSheet.create((theme) => ({
  // Project children sit one hierarchy level inside the project heading. Keep the
  // full-width row background while making the parent-child hierarchy visible.
  projectIndented: { paddingLeft: sidebarIndent(1) },
  // How far a workspace row sits inside the group header above it — a project row or a
  // status group header. Both groupings share this one indent, so every grouped workspace row
  // in the sidebar sits on the same rail regardless of how the list is grouped. Pinned rows
  // indent from the Pinned header the same way.
  //
  // It is row padding rather than a margin on the list, because the row's hover and selected
  // backgrounds have to keep spanning the group's full width. Indenting the container instead
  // pulls the highlight in with the content and the row stops lining up with its header.
  rowIndented: {
    paddingLeft: theme.spacing[2] + theme.spacing[2],
  },
  rowRight: {
    flexDirection: "row",
    alignItems: "flex-start",
    gap: theme.spacing[2],
    // Let the label rail give up its intrinsic width before the title truncates.
    flexShrink: 1000,
    minWidth: "auto",
  },
  shortcutBadge: {
    minWidth: 18,
    height: 18,
    paddingHorizontal: theme.spacing[1],
    alignItems: "center",
    justifyContent: "center",
    borderRadius: theme.borderRadius.sm,
    borderWidth: 1,
    borderColor: theme.appearance ? "transparent" : theme.colors.surface2,
    backgroundColor: theme.colors.surface0,
    flexShrink: 0,
  },
  shortcutBadgeText: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
    fontWeight: theme.fontWeight.medium,
    lineHeight: 14,
  },
  hidden: { opacity: 0 },
}));

export function SidebarWorkspaceShortcutBadge({ number }: { number: number }) {
  return (
    <View style={sidebarWorkspaceRowStyles.shortcutBadge}>
      <Text style={sidebarWorkspaceRowStyles.shortcutBadgeText}>{number}</Text>
    </View>
  );
}

export type SidebarWorkspaceTrailingPresentation = "visible" | "hidden" | "absent";

/**
 * Shared visibility for project and status grouping. `showKebab` means the row offers the kebab;
 * `SidebarWorkspaceMenuReveal` gives it a dedicated slot after the trailing marks.
 */
export function resolveTrailingActionVisibility({
  workspace,
  trailing,
  hasArchiveAction,
  isTouchPlatform,
  showShortcut,
}: {
  workspace: SidebarWorkspaceEntry;
  trailing: SidebarWorkspaceTrailing;
  hasArchiveAction: boolean;
  isTouchPlatform: boolean;
  showShortcut: boolean;
}): {
  trailingPresentation: SidebarWorkspaceTrailingPresentation;
  showKebab: boolean;
  /** The row keeps the kebab's place at its edge, so its marks never move. */
  reserveMenuSpace: boolean;
  renderSlot: boolean;
} {
  const hasTrailing = hasSidebarWorkspaceTrailing({ workspace, trailing });
  const reserveMenuSpace = hasArchiveAction && !isTouchPlatform;
  const showKebab = reserveMenuSpace && !showShortcut;
  let trailingPresentation: SidebarWorkspaceTrailingPresentation = "absent";
  if (hasTrailing) trailingPresentation = showShortcut ? "hidden" : "visible";
  return {
    trailingPresentation,
    showKebab,
    reserveMenuSpace,
    renderSlot: true,
  };
}

export function SidebarWorkspaceTrailingDetails({
  workspace,
  showPinMarker = false,
}: {
  workspace: SidebarWorkspaceEntry;
  /** Marks a pinned workspace in its home location; its copy under Pinned needs no marker. */
  showPinMarker?: boolean;
}) {
  const {
    settings: { sidebarRowItems },
  } = useAppSettings();
  const width = useSidebarWidth();
  const budget = useSidebarWorkspaceBudget();
  const layout = budget?.layout;
  const pin = layout?.info.pin ?? showPinMarker;
  const showOptionalMarks = width >= SIDEBAR_OPTIONAL_MARKS_WIDTH;
  const { activityBadges, labels: showLabels } = sidebarRowItems;
  const { serverId, workspaceId, workspaceKey, scripts } = workspace;
  const checklist = budget?.checklistProgress;
  const labels = useWorkspaceLabelDefinitions(workspace.serverId, workspace.labels);
  const leading = useMemo(
    () =>
      pin ? (
        <View style={styles.fixedMark} testID={`sidebar-workspace-pin-marker-${workspaceKey}`}>
          <ThemedPin size={ICON_SIZE.sm} uniProps={foregroundMutedColorMapping} />
        </View>
      ) : null,
    [pin, workspaceKey],
  );
  const showActivityBadges = activityBadges && showOptionalMarks;
  const activity = useMemo(
    () =>
      showActivityBadges ? (
        <WorkspaceActivityBadges serverId={serverId} workspaceId={workspaceId} visible />
      ) : null,
    [serverId, showActivityBadges, workspaceId],
  );
  const labelChips = useMemo(
    () =>
      showLabels && labels.length > 0
        ? labels.map((label) => <WorkspaceLabelChip key={label.name} label={label} />)
        : null,
    [labels, showLabels],
  );
  const showFactoryReview = layout?.info.factoryReview === true;
  const trailing = useMemo(
    () => (showFactoryReview ? <FactoryReviewBadge /> : null),
    [showFactoryReview],
  );
  const optionalTrailing = useMemo(() => {
    if (!showOptionalMarks) return null;
    const service = selectWorkspaceServiceSummary(scripts);
    return (
      <>
        {service ? <ServiceItem summary={service} iconOnly /> : null}
        {activityBadges && checklist ? (
          <WorkspaceChecklistProgress
            serverId={serverId}
            workspaceId={workspaceId}
            progress={checklist}
          />
        ) : null}
      </>
    );
  }, [activityBadges, checklist, scripts, serverId, showOptionalMarks, workspaceId]);

  return (
    <SidebarWorkspaceTrailingMarks
      leading={leading}
      activity={activity}
      labels={labelChips}
      trailing={trailing}
      optionalTrailing={optionalTrailing}
    >
      {layout?.info.host !== false ? (
        <ExecutionEnvironmentIcon
          serverId={workspace.serverId}
          hostOnly
          columnWidth={SIDEBAR_TRAILING_ICON_SLOT}
        />
      ) : null}
      <WorkspaceLifecycleIndicators
        workspace={workspace}
        focusPassiveMarks={showOptionalMarks}
        showProtection={layout?.info.protection ?? true}
        hideFactory={Boolean(
          workspace.factoryMembership?.installationId.startsWith("project-factory:"),
        )}
      />
    </SidebarWorkspaceTrailingMarks>
  );
}

export function SidebarWorkspaceTrailingActionBase({
  presentation,
  children,
}: {
  presentation: SidebarWorkspaceTrailingPresentation;
  children: ReactNode;
}) {
  const lit = useSidebarRowTone() === "lit";
  if (presentation === "absent") return null;
  return (
    <View
      style={[
        styles.trailingContent,
        lit && styles.litIcon,
        presentation === "hidden" && sidebarWorkspaceRowStyles.hidden,
      ]}
    >
      {children}
    </View>
  );
}

function useFactoryReviewMark(workspace: SidebarWorkspaceEntry) {
  const state = useProjectFactory(
    workspace.serverId,
    workspace.projectId ?? "",
    Boolean(
      workspace.factoryMembership?.installationId.startsWith("project-factory:") ||
      isSystemFactoryRole(workspace.systemMembership?.role),
    ),
  );
  const role = state.data?.roles.find(
    (candidate) => candidate.workspaceId === workspace.workspaceId,
  );
  return Boolean(role?.instructions && role.instructions.review !== "none");
}

function FactoryReviewBadge() {
  const { t } = useTranslation();
  return (
    <View style={styles.fixedMark}>
      <Text accessibilityLabel={t("projectFactory.reviewBadge")}>●</Text>
    </View>
  );
}

/** Browsers accept `calc()` for a width, which React Native's types leave out. */
function webCalc(expression: string) {
  return `calc(${expression})` as unknown as ViewStyle["maxWidth"];
}

// The status dot centres on the title's first line, so both share its line height.
const TITLE_LINE_HEIGHT = 20;

const styles = StyleSheet.create((theme) => ({
  alignedRow: { alignItems: "center" },
  alignedActions: { alignItems: "center", gap: 4 },
  // Counts and last activity. On web the labels and then the title give up space first; these clip
  // last, before a control is pushed out.
  trailingContent: { flexShrink: isWeb ? 1 : 1000, minWidth: 0, overflow: "hidden" },
  fixedMark: { width: SIDEBAR_TRAILING_ICON_SLOT, flexShrink: 0, alignItems: "center" },
  serviceSlot: {
    alignItems: "center",
    justifyContent: "center",
    flexShrink: 0,
  },
  workspaceRowContent: {
    position: "relative",
  },
  workspaceRowMain: {
    flexDirection: "row",
    alignItems: "flex-start",
    gap: theme.spacing[2],
    width: "100%",
  },
  workspaceContentColumn: {
    flex: 1,
    minWidth: 0,
  },
  workspaceTitleRow: {
    flexDirection: "row",
    alignItems: "flex-start",
    justifyContent: "space-between",
    gap: theme.spacing[2],
  },
  shortcutBadgeOverlay: {
    position: "absolute",
    top: 1,
    right: 0,
  },
  workspaceStatusDot: {
    position: "relative",
    width: densityIconBox("md"),
    height: TITLE_LINE_HEIGHT,
    borderRadius: theme.borderRadius.full,
    flexShrink: 0,
    alignItems: "center",
    justifyContent: "center",
  },
  // Shrinks the shared status ring for the dense sidebar list without changing its geometry
  // elsewhere (tabs, composer, checklist), where it keeps its full size.
  workspaceStatusRing: {
    transform: [{ scale: 0.8 }],
  },
  // The Space title's share of its row. The text always carries it, since native draws the fading
  // title as plain text; on web the fading title's clip carries it too.
  workspaceBranchTitleClip: {
    flexGrow: 1,
    flexShrink: 1,
    flexBasis: "auto",
    minWidth: 0,
  },
  workspaceBranchText: {
    color: theme.colors.foreground,
    fontSize: theme.fontSize.base,
    fontWeight: "400",
    lineHeight: TITLE_LINE_HEIGHT,
    opacity: 0.76,
  },
  workspaceBranchTextCreating: {
    opacity: 0.92,
  },
  managedText: { color: theme.colors.foregroundExtraMuted, opacity: 1 },
  litIcon: { opacity: SIDEBAR_LIT_OPACITY },
  // A hovered calm row takes the lit look through CSS group hover, matching what the lit styles
  // above paint at rest: the title's color and strength, and the lit icon opacity.
  /** The CSS color a calm `currentColor` icon paints with on web; native colors come from props. */
  calmIconColor: { _web: { color: theme.colors.foregroundExtraMuted } },
}));
