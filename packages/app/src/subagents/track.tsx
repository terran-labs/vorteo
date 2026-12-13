import { cardGridGroupStyle } from "@/agent-stream/card-grid";
import { TaskCardRowIcon, useTaskCardRowActionStyle } from "@/agent-stream/task-card-row";
import { TruncatedText } from "@/components/ui/truncated-text";
import { useCardDisclosure } from "@/agent-stream/use-card-disclosure";
import { CARD_GAP } from "@/agent-stream/columns/geometry";
import { CardDisclosure } from "@/agent-stream/card-disclosure";
import { TaskCardIcon } from "@/agent-stream/task-card-icon";
import {
  TaskCard,
  TaskCardHeader,
  TaskCardAction,
  TaskCardActions,
  TaskCardInfo,
} from "@/agent-stream/task-card";
import { CountBadge } from "@/components/ui/count-badge";
import { LoadingSpinner } from "@/components/ui/loading-spinner";
import { taskCardStyles } from "@/agent-stream/task-card-styles";
import { useVortonTouch } from "@/vorton-touch";
import { useCallback, useMemo, useState, type ReactNode, type ReactElement } from "react";
import { Pressable, Text, View } from "react-native";
import type { AgentAddress } from "@getpaseo/protocol/addresses";

import { useTranslation } from "react-i18next";
import { BrushCleaning, Archive, ChevronDown, ChevronRight, Unlink, X } from "lucide-react-native";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import { useProviderIcon } from "@/components/provider-icons";
import { useHosts } from "@/runtime/host-runtime";
import {
  COMPOSER_TRACK_ROW_HOVER_GROUP,
  ComposerTrackPill,
  ComposerTrackRow,
} from "@/composer/tracks";
import {
  Tooltip,
  TooltipContent,
  TooltipText,
  TooltipTrigger,
  useTooltipTouchInteraction,
} from "@/components/ui/tooltip";
import { mutedIconColorMapping } from "@/components/ui/icon-button-chrome";
import { SubagentRowStatusKey } from "./row-status-key";
import { paneContentToolbarIconSize } from "@/components/ui/pane-content-toolbar";
import { useIsCompactFormFactor } from "@/constants/layout";
import { isNative, isWeb } from "@/constants/platform";
import {
  WorkspaceTabIcon,
  type WorkspaceTabPresentation,
} from "@/screens/workspace/workspace-tab-presentation";
import { groupHoverStyle, hoverStyle, revealOnGroupHover } from "@/styles/hover";
import type { Theme } from "@/styles/theme";

import { getPanelManifest } from "@/panels/panel-manifest";
import { useSheetPanePage } from "@/screens/workspace/sheet-pane";
import type { SheetTab } from "@/stores/workspace-layout-store";
import { isActiveSubagent, type SubagentRow } from "./select";
import { isFinishedSubagent } from "./archive-finished";
import { confirmDialog } from "@/utils/confirm-dialog";
import { useProviderSubagentStore } from "./provider-store";
import type { ArchiveFinishedStatus } from "./use-archive-finished";
import {
  buildSubagentPillPresentation,
  buildSubagentRowDetails,
  buildSubagentRowPresentationData,
  countFinishedSubagents,
  pageSubagentRows,
  groupSubagentRows,
  subagentRowGroup,
  type SubagentRowGroup,
} from "./track-presentation";

const ThemedX = withUnistyles(X);
const ThemedArchive = withUnistyles(Archive);
const ThemedUnlink = withUnistyles(Unlink);
const ThemedLoadingSpinner = withUnistyles(LoadingSpinner);
const ThemedChevronDown = withUnistyles(ChevronDown);
const ThemedChevronRight = withUnistyles(ChevronRight);

const foregroundColorMapping = (theme: Theme) => ({ color: theme.colors.foreground });
const foregroundMutedColorMapping = (theme: Theme) => ({
  color: theme.colors.foregroundMuted,
});
// On web an icon inherits its wrapper's CSS color, so browser-owned hover can brighten it.
const inheritedIconColorMapping = isWeb
  ? () => ({ color: "currentColor" })
  : foregroundMutedColorMapping;
// Finished rows sit one step quieter than working ones, and so do their marks and actions.
const quietIconColorMapping = isWeb
  ? () => ({ color: "currentColor" })
  : (theme: Theme) => ({ color: theme.colors.foregroundExtraMuted });

export interface SubagentsTrackProps {
  inline?: boolean;
  serverId: string;
  rows: SubagentRow[];
  onOpenSubagent: (address: AgentAddress) => void;
  onOpenProviderSubagent: (parentAgentId: string, subagentId: string) => void;
  /**
   * The sheet a row opens, or null when it opens as a tab. A sheet replaces the list in place and
   * Back returns to it; a tab replaces the list's pane, so choosing it ends the list.
   */
  sheetTabFor?: (row: SubagentRow) => SheetTab | null;
  onArchiveSubagent: (address: AgentAddress) => void;
  onArchiveFinished?: (addresses: readonly AgentAddress[]) => void;
  archiveFinishedStatus?: ArchiveFinishedStatus;
  onDetachSubagent?: (address: AgentAddress) => void;
}

const IDLE_ARCHIVE_FINISHED_STATUS: ArchiveFinishedStatus = { kind: "idle" };

const ROW_ICON_SIZE = 14;
const NO_SHEET = () => null;

function useRowPresentation(row: SubagentRow, serverId: string): WorkspaceTabPresentation {
  const icon = useProviderIcon(row.provider, serverId);
  const data = buildSubagentRowPresentationData(row);
  return {
    ...data,
    tooltip: data.label,
    modified: false,
    showCloseButton: getPanelManifest(data.kind).showCloseButton,
    icon,
  };
}

export function SubagentsTrack({
  inline = false,
  serverId,
  rows,
  onOpenSubagent,
  onOpenProviderSubagent,
  sheetTabFor = NO_SHEET,
  onArchiveSubagent,
  onArchiveFinished,
  archiveFinishedStatus = IDLE_ARCHIVE_FINISHED_STATUS,
  onDetachSubagent,
}: SubagentsTrackProps): ReactElement | null {
  const { t } = useTranslation();
  const sheetPanePage = useSheetPanePage();
  if (rows.length === 0 && archiveFinishedStatus.kind === "idle") return null;

  const groups = (["paseo", "provider"] as const).map((kind) => (
    <SubagentsGroup
      key={kind}
      kind={kind}
      cardTestID={
        kind === "paseo" || !rows.some((row) => row.kind === "paseo")
          ? "subagents-card"
          : "provider-subagents-card"
      }
      inline={inline}
      serverId={serverId}
      rows={rows.filter((row) => row.kind === kind)}
      sheetTabFor={sheetTabFor}
      onOpenSubagent={onOpenSubagent}
      onOpenProviderSubagent={onOpenProviderSubagent}
      onArchiveSubagent={onArchiveSubagent}
      onDetachSubagent={onDetachSubagent}
      onArchiveFinished={onArchiveFinished}
      archiveFinishedStatus={archiveFinishedStatus}
    />
  ));
  if (inline) {
    return <View style={cardGridGroupStyle}>{groups}</View>;
  }
  const sheets = rows.map(sheetTabFor);
  const pages = sheets.flatMap((sheet) => (sheet ? [sheetPanePage(sheet)] : []));
  const pill = buildSubagentPillPresentation(t, rows);
  return (
    <ComposerTrackPill
      pages={pages}
      testID="subagents-track-header"
      segments={pill.segments}
      accessibilityLabel={pill.accessibilityLabel}
      panelTitle={t("subagents.title")}
    >
      {groups}
    </ComposerTrackPill>
  );
}

interface SubagentsGroupProps extends SubagentsTrackProps {
  kind: SubagentRow["kind"];
  cardTestID: string;
}

function SubagentsGroup({
  kind,
  cardTestID,
  inline,
  serverId,
  rows,
  onArchiveFinished,
  archiveFinishedStatus = IDLE_ARCHIVE_FINISHED_STATUS,
  ...rowActions
}: SubagentsGroupProps): ReactElement | null {
  const { t } = useTranslation();
  const [expanded, setExpanded] = useCardDisclosure(
    kind === "paseo" ? "subagents" : "providerSubagents",
  );
  const toggleExpanded = useCallback(() => setExpanded((value) => !value), [setExpanded]);
  const [visibleCount, setVisibleCount] = useState(24);
  const showMore = useCallback(() => setVisibleCount((count) => count + 24), []);
  const status = kind === "paseo" ? archiveFinishedStatus : IDLE_ARCHIVE_FINISHED_STATUS;
  const archiveCount = countFinishedSubagents(rows);
  const clearFinished = useCallback(async () => {
    if (kind === "paseo") {
      const addresses = rows.flatMap((row) =>
        row.kind === "paseo" && isFinishedSubagent(row) ? [{ ...row.address }] : [],
      );
      if (
        addresses.length > 1 &&
        !(await confirmDialog({
          title: `Archive ${addresses.length} finished subagents?`,
          message: "This archives the finished threads belonging to this parent.",
          confirmLabel: "Archive finished",
          cancelLabel: t("common.actions.cancel"),
        }))
      )
        return;
      onArchiveFinished?.(addresses);
      return;
    }
    const idsByParent = new Map<string, string[]>();
    for (const row of rows) {
      if (row.kind === "provider" && isFinishedSubagent(row)) {
        const ids = idsByParent.get(row.parentAgentId) ?? [];
        ids.push(row.id);
        idsByParent.set(row.parentAgentId, ids);
      }
    }
    for (const [parentId, ids] of idsByParent) {
      useProviderSubagentStore.getState().hideFromTrack(serverId, parentId, ids);
    }
  }, [kind, onArchiveFinished, rows, serverId, t]);
  const title = kind === "paseo" ? t("subagents.workersTitle") : t("subagents.providerTitle");
  const groups = useMemo(() => groupSubagentRows(rows), [rows]);
  const [finishedOpen, setFinishedOpen] = useState(false);
  const toggleFinished = useCallback(() => setFinishedOpen((value) => !value), []);
  // Finished over total, the way the Tasks card counts: a bare total cannot say how many are live.
  // The same rows the fold names, so a failed worker is never counted as finished.
  const finishedCount = groups.finished.length;
  const countBadge = useMemo(() => {
    const total =
      rows.length === 1
        ? t("subagents.pillLabelOne")
        : t("subagents.pillLabelMany", { count: rows.length });
    return (
      <CountBadge
        count={rows.length}
        label={`${finishedCount} / ${rows.length}`}
        accessibilityLabel={`${t("subagents.finishedCount", { count: finishedCount })}, ${total}`}
        testID={`subagents-group-${kind}-count`}
      />
    );
  }, [finishedCount, kind, rows.length, t]);
  const activeCount = groups.working.filter(isActiveSubagent).length;
  const activityIndicator = useMemo(
    () => (activeCount > 0 ? <SubagentActivityRing count={activeCount} label={title} /> : null),
    [activeCount, title],
  );
  if (rows.length === 0 && status.kind === "idle") return null;
  const canClear = kind === "provider" || Boolean(onArchiveFinished);
  const header = (
    <>
      <CardDisclosure
        icon={HEADING_ICON}
        title={title}
        expanded={expanded}
        onPress={toggleExpanded}
        testID={`subagents-group-${kind}-toggle`}
        count={countBadge}
        compactIndicator={activityIndicator}
      />
      <TaskCardActions>
        <TaskCardInfo
          label={t("settings.groupInfo", { title })}
          testID={`subagents-group-${kind}-info`}
        >
          {kind === "paseo" ? t("subagents.workersInfo") : t("subagents.providerInfo")}
        </TaskCardInfo>
        {canClear ? (
          <ArchiveFinishedRow
            inline
            eligibleCount={archiveCount}
            status={status}
            disabled={status.kind === "archiving" || archiveCount === 0}
            onPress={clearFinished}
          />
        ) : null}
      </TaskCardActions>
    </>
  );
  const renderRow = (row: SubagentRow) => (
    <SubagentsTrackRow
      key={row.kind === "paseo" ? `row:${row.address.serverId}:${row.id}` : `row:${row.id}`}
      inline={inline}
      row={row}
      serverId={serverId}
      sheetTabId={inline ? null : (rowActions.sheetTabFor?.(row)?.tab.tabId ?? null)}
      {...rowActions}
    />
  );
  // Ordered by what the reader would do about a row: act on it, watch it, or ignore it.
  const page = pageSubagentRows(groups, visibleCount, finishedOpen);
  // Keep all visible worker rows in one keyed list as they move between groups.
  const body = expanded ? (
    <View>
      {[
        ...page.live.map(renderRow),
        page.showFold && (
          <FinishedFoldRow
            key="finished-fold"
            inline={inline}
            count={groups.finished.length}
            expanded={finishedOpen}
            onPress={toggleFinished}
          />
        ),
        ...page.finished.map(renderRow),
      ]}
      {page.remaining > 0 && (
        <ComposerTrackRow
          accessibilityLabel="Show more subagents"
          onPress={showMore}
          closeOnSelect={false}
          inline={inline}
        >
          <Text style={styles.rowLabel}>Show more ({page.remaining})</Text>
        </ComposerTrackRow>
      )}
    </View>
  ) : null;
  return (
    <View testID={`subagents-group-${kind}`} style={inline && cardGridGroupStyle}>
      {inline ? (
        <TaskCard flushBody bodyVisible={expanded} testID={cardTestID}>
          <TaskCardHeader>{header}</TaskCardHeader>

          {body}
        </TaskCard>
      ) : (
        <>
          <TaskCardHeader>{header}</TaskCardHeader>
          {body}
        </>
      )}
    </View>
  );
}

/**
 * The line finished rows fold behind while something is still live. It is a row, not a divider:
 * it sits on the same rail and opens the rows in place.
 */
function FinishedFoldRow({
  inline,
  count,
  expanded,
  onPress,
}: {
  inline?: boolean;
  count: number;
  expanded: boolean;
  onPress: () => void;
}): ReactElement {
  const { t } = useTranslation();
  const label = t("subagents.finishedCount", { count });
  const Chevron = expanded ? ThemedChevronDown : ThemedChevronRight;
  const chevron = <Chevron size={ROW_ICON_SIZE} uniProps={quietIconColorMapping} />;
  return (
    <ComposerTrackRow
      accessibilityLabel={label}
      expanded={expanded}
      inline={inline}
      // The rows it reveals land inside the panel, so choosing it keeps the panel open.
      closeOnSelect={false}
      testID="subagents-track-finished-fold"
      onPress={onPress}
    >
      {inline ? (
        <TaskCardRowIcon style={styles.quietIconColor}>{chevron}</TaskCardRowIcon>
      ) : (
        <View style={styles.quietIconColor}>{chevron}</View>
      )}
      <Text
        style={[styles.rowLabel, inline && taskCardStyles.rowText, styles.labelFinished]}
        numberOfLines={1}
      >
        {label}
      </Text>
    </ComposerTrackRow>
  );
}

const ACTIVITY_RING_SIZE = 28;

/** A collapsed tile shows working subagents as their count inside a spinning ring. */
function SubagentActivityRing({ count, label }: { count: number; label: string }): ReactElement {
  return (
    <View style={styles.activityRing} testID="subagents-activity-ring">
      <ThemedLoadingSpinner
        size={ACTIVITY_RING_SIZE}
        style={styles.activitySpinner}
        uniProps={foregroundMutedColorMapping}
      />
      <Text style={styles.activityCount} accessibilityLabel={label} numberOfLines={1}>
        {count}
      </Text>
    </View>
  );
}

/**
 * Bulk archive, as a row above the list rather than an icon next to the count. The pill has no
 * header to hang an icon off, and a destructive-ish action reads better with its name attached.
 */
export function ArchiveFinishedRow({
  inline,
  eligibleCount,
  status,
  disabled,
  onPress,
}: {
  inline?: boolean;
  eligibleCount: number;
  status: ArchiveFinishedStatus;
  disabled: boolean;
  onPress: () => void;
}): ReactElement {
  const { t } = useTranslation();

  const renderRow = useCallback(
    () => (
      <>
        {inline ? (
          <TaskCardRowIcon style={styles.rowIconColor}>
            <ThemedArchive size={ROW_ICON_SIZE} uniProps={inheritedIconColorMapping} />
          </TaskCardRowIcon>
        ) : (
          <View style={styles.rowIconColor}>
            <ThemedArchive size={ROW_ICON_SIZE} uniProps={inheritedIconColorMapping} />
          </View>
        )}
        <TruncatedText
          style={[styles.rowLabel, inline && taskCardStyles.rowText]}
          numberOfLines={1}
        >
          {t("subagents.archiveFinishedAction")}
        </TruncatedText>
        {status.kind === "archiving" ? (
          <Text style={styles.rowTrailing} testID="subagents-track-archive-progress">
            {status.completedCount}/{status.totalCount}
          </Text>
        ) : null}
        {status.kind === "failed" ? (
          <Text style={styles.rowTrailing} testID="subagents-track-archive-failed">
            {t("subagents.archiveFinishedRetry", {
              failed: status.failedCount,
              total: status.totalCount,
            })}
          </Text>
        ) : null}
      </>
    ),
    [inline, status, t],
  );

  let actionLabel = `${t("subagents.archiveFinishedAction")} (${eligibleCount})`;
  if (status.kind === "archiving")
    actionLabel = `Clearing ${status.completedCount}/${status.totalCount}`;
  if (status.kind === "failed") actionLabel = "Retry cleanup";
  if (inline) {
    return (
      <TaskCardAction
        onPress={onPress}
        disabled={disabled}
        loading={status.kind === "archiving"}
        testID="subagents-track-archive-finished"
        leftIcon={BrushCleaning}
        tooltipDescription={`${actionLabel}. Clears finished sub-agents from this track. Running sub-agents remain.`}
        accessibilityLabel={
          status.kind === "failed"
            ? "Retry clearing finished"
            : t("subagents.archiveFinishedAction")
        }
      >
        {actionLabel}
      </TaskCardAction>
    );
  }

  return (
    <ComposerTrackRow
      accessibilityLabel={t("subagents.archiveFinishedAction")}
      inline={inline}
      testID="subagents-track-archive-finished"
      disabled={disabled}
      // Progress and the retry count land on this row, so the panel is where the result of
      // pressing it shows up. Dismissing would hide the thing the press produces.
      closeOnSelect={false}
      onPress={onPress}
    >
      {renderRow}
    </ComposerTrackRow>
  );
}

interface SubagentsTrackRowProps {
  inline?: boolean;
  serverId: string;
  row: SubagentRow;
  onOpenSubagent: (address: AgentAddress) => void;
  onOpenProviderSubagent: (parentAgentId: string, subagentId: string) => void;
  /** The sheet page the row opens in place of the list, when it opens in a sheet. */
  sheetTabId: string | null;
  onArchiveSubagent: (address: AgentAddress) => void;
  onDetachSubagent?: (address: AgentAddress) => void;
}

export function SubagentsTrackRow({
  inline,
  serverId,
  row,
  onOpenSubagent,
  onOpenProviderSubagent,
  sheetTabId,
  onArchiveSubagent,
  onDetachSubagent,
}: SubagentsTrackRowProps): ReactElement {
  const { t } = useTranslation();
  const isCompact = useIsCompactFormFactor();
  const touchDetails = useTooltipTouchInteraction();
  const rowServerId = row.kind === "paseo" ? row.address.serverId : serverId;
  // A subagent on another host names that host, so a row never passes for a local one.
  const hosts = useHosts();
  const remoteHostLabel =
    rowServerId === serverId
      ? null
      : (hosts.find((host) => host.serverId === rowServerId)?.label ?? rowServerId);
  const presentation = useRowPresentation(row, rowServerId);
  const displayLabel =
    presentation.titleState === "loading" ? t("common.states.loading") : presentation.label;
  const details = buildSubagentRowDetails(t, row);
  const group = subagentRowGroup(row);
  const [detailsOpen, setDetailsOpen] = useState(false);
  // On touch, the first tap on a row shows its details and the next tap opens it. Native
  // tooltips dismiss through a modal that swallows that next tap, so the reveal outlives it.
  const [revealed, setRevealed] = useState(false);
  const changeDetailsOpen = useCallback((next: boolean) => {
    setDetailsOpen(next);
    if (!next && isWeb) setRevealed(false);
  }, []);
  const handlePress = useCallback(() => {
    if (touchDetails && !revealed) {
      setRevealed(true);
      setDetailsOpen(true);
      return;
    }
    const openRow = () => {
      if (row.kind === "provider") {
        onOpenProviderSubagent(row.parentAgentId, row.id);
      } else {
        onOpenSubagent(row.address);
      }
    };
    if (!detailsOpen) {
      setRevealed(false);
      openRow();
      return;
    }
    // A hidden parent view stops committing updates, which would strand its tooltip over the
    // opened thread. Close the tooltip while the parent is visible, then open the row.
    setRevealed(false);
    setDetailsOpen(false);
    requestAnimationFrame(openRow);
  }, [detailsOpen, onOpenProviderSubagent, onOpenSubagent, revealed, row, touchDetails]);
  const handleArchivePress = useCallback(() => {
    if (row.kind === "provider") {
      useProviderSubagentStore.getState().hideFromTrack(serverId, row.parentAgentId, [row.id]);
      return;
    }
    onArchiveSubagent(row.address);
  }, [onArchiveSubagent, row, serverId]);
  const handleDetachPress = useCallback(() => {
    if (row.kind === "paseo") onDetachSubagent?.(row.address);
  }, [onDetachSubagent, row]);
  const actionsAlwaysVisible = inline || isNative || isCompact;
  const canArchive = row.kind === "paseo" || isFinishedSubagent(row);
  const canDetach = row.kind === "paseo" && Boolean(onDetachSubagent);
  const detailsText = details.join("\n");
  const statusKey = useMemo(() => <SubagentRowStatusKey row={row} />, [row]);

  const renderRow = useCallback(
    // On web the status knockout follows the row's CSS hover fill through ROW_SURFACE_VAR, so
    // the token is the rest surface; `pressed` keeps native's pressed fill matched. The actions
    // reveal with CSS group hover.
    ({ pressed }: { pressed: boolean }) => {
      const icon = (
        <WorkspaceTabIcon
          presentation={presentation}
          active={group === "needsYou"}
          iconColor={group === "finished" ? styles.finishedTone.color : undefined}
          backdrop={pressed && !inline ? "surface2" : "surface1"}
        />
      );
      return (
        <Tooltip
          open={detailsOpen}
          onOpenChange={changeDetailsOpen}
          delayDuration={250}
          enabledOnDesktop
          enabledOnMobile
        >
          {/* The status icon and title reveal everything the row no longer prints. */}
          <TooltipTrigger asChild>
            <View
              style={[styles.rowMain, inline && styles.rowMainInline]}
              testID={`subagents-track-details-${row.id}`}
            >
              {inline ? (
                <TaskCardRowIcon testID={`subagents-track-icon-${row.id}`}>{icon}</TaskCardRowIcon>
              ) : (
                icon
              )}
              <Text
                style={[styles.rowLabel, inline && taskCardStyles.rowText, labelStyleFor(group)]}
                numberOfLines={1}
                testID={`subagents-track-label-${row.id}`}
              >
                {displayLabel}
              </Text>
              {remoteHostLabel ? (
                <Text
                  style={styles.rowTrailing}
                  numberOfLines={1}
                  testID={`subagents-track-host-${row.id}`}
                >
                  {remoteHostLabel}
                </Text>
              ) : null}
            </View>
          </TooltipTrigger>
          <TooltipContent maxWidth={440} testID={`subagents-track-tooltip-${row.id}`}>
            <TooltipText label={displayLabel} description={detailsText || undefined} />
            {statusKey}
          </TooltipContent>
        </Tooltip>
      );
    },
    [
      inline,
      changeDetailsOpen,
      detailsOpen,
      detailsText,
      displayLabel,
      group,
      presentation,
      remoteHostLabel,
      row.id,
      statusKey,
    ],
  );

  const trailingActions = useMemo(
    () =>
      canArchive ? (
        <SubagentRowActions
          compact={isCompact}
          inline={inline}
          rowId={row.id}
          displayLabel={displayLabel}
          revealOnHover={!actionsAlwaysVisible}
          quiet={group === "finished"}
          onDetachPress={canDetach ? handleDetachPress : undefined}
          onArchivePress={handleArchivePress}
          providerNative={row.kind === "provider"}
        />
      ) : undefined,
    [
      actionsAlwaysVisible,
      canArchive,
      canDetach,
      displayLabel,
      group,
      handleArchivePress,
      handleDetachPress,
      inline,
      isCompact,
      row.id,
      row.kind,
    ],
  );

  return (
    <ComposerTrackRow
      accessibilityLabel={displayLabel}
      accessibilityHint={detailsText || undefined}
      inline={inline}
      // A reveal tap keeps the popover open so its details stay visible.
      closeOnSelect={!touchDetails || revealed}
      testID={`subagents-track-row-${row.id}`}
      opensPage={sheetTabId ?? undefined}
      onPress={handlePress}
      trailing={trailingActions}
    >
      {renderRow}
    </ComposerTrackRow>
  );
}

/** The same facts line the agent's sheet shows when it opens without its composer. */

function SubagentRowActions({
  inline,
  rowId,
  displayLabel,
  compact,
  revealOnHover,
  quiet,
  onDetachPress,
  onArchivePress,
  providerNative,
}: {
  inline?: boolean;
  rowId: string;
  displayLabel: string;
  compact: boolean;
  /** Keep the actions invisible until the row is hovered or focused. */
  revealOnHover: boolean;
  /** Rest one step dimmer, for a finished row. */
  quiet: boolean;
  onDetachPress?: () => void;
  onArchivePress: () => void;
  providerNative: boolean;
}): ReactElement {
  const { t } = useTranslation();
  const iconSize = paneContentToolbarIconSize(compact);
  return (
    <View
      style={
        revealOnHover ? [styles.actionCluster, styles.actionClusterReveal] : styles.actionCluster
      }
    >
      {onDetachPress ? (
        <SubagentActionButton
          accessibilityLabel={t("subagents.detachAction", { label: displayLabel })}
          tooltipLabel={t("subagents.detachTooltip")}
          inline={inline}
          quiet={quiet}
          icon="detach"
          onPress={onDetachPress}
          testID={`subagents-track-detach-${rowId}`}
        >
          <ThemedUnlink size={iconSize} uniProps={mutedIconColorMapping} />
        </SubagentActionButton>
      ) : null}
      <SubagentActionButton
        accessibilityLabel={
          providerNative
            ? t("subagents.dismissAction", { label: displayLabel })
            : t("subagents.archiveAction", { label: displayLabel })
        }
        tooltipLabel={
          providerNative ? t("subagents.dismissTooltip") : t("subagents.archiveTooltip")
        }
        inline={inline}
        quiet={quiet}
        icon={providerNative ? "dismiss" : "archive"}
        onPress={onArchivePress}
        testID={`subagents-track-archive-${rowId}`}
      >
        <ThemedArchive size={iconSize} uniProps={mutedIconColorMapping} />
      </SubagentActionButton>
    </View>
  );
}

type SubagentActionIcon = "archive" | "detach" | "dismiss";

function renderSubagentActionIcon(
  icon: SubagentActionIcon,
  pressed: boolean,
  size: number,
  quiet: boolean,
): ReactElement {
  // Hover brightens through the button's CSS color (`actionButton`); press stays in JS.
  const restMapping = quiet ? quietIconColorMapping : inheritedIconColorMapping;
  const uniProps = pressed ? foregroundColorMapping : restMapping;
  if (icon === "dismiss") return <ThemedX size={size} uniProps={uniProps} />;
  if (icon === "detach") {
    return <ThemedUnlink size={size} uniProps={uniProps} />;
  }
  return <ThemedArchive size={size} uniProps={uniProps} />;
}

function SubagentActionButton({
  inline,
  accessibilityLabel,
  testID,
  tooltipLabel,
  icon,
  quiet,
  onPress,
}: {
  accessibilityLabel: string;
  tooltipLabel: string;
  inline?: boolean;
  quiet: boolean;
  icon: SubagentActionIcon;
  onPress: () => void;
  testID: string;
  children: ReactNode;
}): ReactElement {
  const touch = useVortonTouch();
  const rowActionStyle = useTaskCardRowActionStyle();
  return (
    <Tooltip delayDuration={0} enabledOnDesktop enabledOnMobile={false}>
      <TooltipTrigger asChild>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={accessibilityLabel}
          testID={testID}
          onPress={onPress}
          style={[
            quiet ? styles.actionButtonQuiet : styles.actionButton,
            inline ? rowActionStyle : touch && styles.touchAction,
          ]}
          hitSlop={inline ? undefined : 8}
        >
          {({ pressed }) => renderSubagentActionIcon(icon, pressed, ROW_ICON_SIZE, quiet)}
        </Pressable>
      </TooltipTrigger>
      <TooltipContent side="top" align="center" offset={8}>
        <Text style={styles.tooltipText}>{tooltipLabel}</Text>
      </TooltipContent>
    </Tooltip>
  );
}

const styles = StyleSheet.create((theme) => ({
  // Icon and title together trigger the details tooltip, so they share one flexible column.
  rowMain: {
    flexGrow: 1,
    flexShrink: 1,
    flexBasis: "auto",
    minWidth: 0,
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[2],
  },
  // The card icon slot carries part of the icon-to-text gap itself.
  rowMainInline: { gap: theme.spacing[1] },
  groups: { gap: CARD_GAP },
  // `flexBasis: "auto"` rather than `flex: 1`: a zero-basis label contributes nothing to the row's
  // intrinsic width, so the panel measures itself at its floor and truncates every label at once.
  rowLabel: {
    flexGrow: 1,
    flexShrink: 1,
    flexBasis: "auto",
    minWidth: 0,
    fontSize: theme.fontSize.base,
    color: theme.colors.foreground,
  },
  // Three levels, one per group: bright asks for you, normal is working, quiet is finished. A
  // finished row lifts back to normal under the pointer, because it is still a link.
  labelNeedsYou: { color: theme.colors.foreground },
  labelWorking: { color: theme.colors.foregroundMuted },
  labelFinished: {
    color: theme.colors.foregroundExtraMuted,
    ...groupHoverStyle(COMPOSER_TRACK_ROW_HOVER_GROUP, { color: theme.colors.foregroundMuted }),
  },
  finishedTone: { color: theme.colors.foregroundExtraMuted },
  quietIconColor: groupHoverStyle(
    COMPOSER_TRACK_ROW_HOVER_GROUP,
    { color: theme.colors.foregroundMuted },
    { color: theme.colors.foregroundExtraMuted },
  ),
  // Title over facts. The facts sit under the title rather than beside it, so a long task name
  // keeps the row's full width and neither line truncates the other.
  rowText: {
    flexGrow: 1,
    flexShrink: 1,
    flexBasis: "auto",
    minWidth: 0,
  },
  rowTitle: {
    fontSize: theme.fontSize.base,
    color: theme.colors.foreground,
  },
  rowFacts: {
    fontSize: theme.fontSize.sm,
    color: theme.colors.foregroundMuted,
  },
  // Progress on the archive row. It shrinks twice as fast as the label, so a long retry count
  // gives way first instead of squeezing the thing that names the row.
  rowTrailing: {
    flexShrink: 2,
    minWidth: 0,
    fontSize: theme.fontSize.sm,
    color: theme.colors.foregroundMuted,
  },
  actionCluster: {
    flexShrink: 0,
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[1],
  },
  actionClusterReveal: revealOnGroupHover(COMPOSER_TRACK_ROW_HOVER_GROUP),
  rowIconColor: groupHoverStyle(
    COMPOSER_TRACK_ROW_HOVER_GROUP,
    { color: theme.colors.foreground },
    { color: theme.colors.foregroundMuted },
  ),
  touchAction: { minWidth: 44, minHeight: 44 },
  actionButton: {
    padding: theme.spacing[1],
    alignItems: "center",
    justifyContent: "center",
    ...hoverStyle({ color: theme.colors.foreground }, { color: theme.colors.foregroundMuted }),
  },
  actionButtonQuiet: {
    padding: theme.spacing[1],
    alignItems: "center",
    justifyContent: "center",
    ...hoverStyle({ color: theme.colors.foreground }, { color: theme.colors.foregroundExtraMuted }),
  },
  tooltipText: {
    fontSize: theme.fontSize.sm,
    color: theme.colors.foreground,
  },
  activityRing: {
    width: ACTIVITY_RING_SIZE,
    height: ACTIVITY_RING_SIZE,
    flexShrink: 0,
    alignItems: "center",
    justifyContent: "center",
  },
  activitySpinner: { position: "absolute", top: 0, right: 0, bottom: 0, left: 0 },
  activityCount: { color: theme.colors.foregroundMuted, fontSize: theme.fontSize.sm },
}));

const HEADING_ICON = <TaskCardIcon kind="subagents" />;

/** Read during render, so the colour follows the active theme. */
function labelStyleFor(group: SubagentRowGroup) {
  if (group === "needsYou") return styles.labelNeedsYou;
  return group === "working" ? styles.labelWorking : styles.labelFinished;
}
