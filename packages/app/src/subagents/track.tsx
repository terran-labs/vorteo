import { cardGridGroupStyle } from "@/agent-stream/card-grid";
import { TaskCardRowIcon, useTaskCardRowActionStyle } from "@/agent-stream/task-card-row";
import { useCardDisclosure } from "@/agent-stream/use-card-disclosure";
import { CardDisclosure } from "@/agent-stream/card-disclosure";
import { CardTriageStrip } from "@/agent-stream/card-triage-strip";
import { TaskCardIcon } from "@/agent-stream/task-card-icon";
import {
  TaskCard,
  TaskCardHeader,
  TaskCardAction,
  TaskCardActions,
  TaskCardInfo,
  taskCardActionStyle,
} from "@/agent-stream/task-card";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { taskCardStyles } from "@/agent-stream/task-card-styles";
import { useVortonTouch } from "@/vorton-touch";
import { useIsDockedChrome, useIsHairlineAffordance } from "@/appearance/shape";
import { memo, useCallback, useMemo, useState, type ReactElement } from "react";
import { Pressable, Text, View } from "react-native";
import { useTranslation } from "react-i18next";
import { Archive, ChevronDown, ChevronRight, MoreVertical, RotateCcw } from "lucide-react-native";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import { PressHighlight } from "@/components/ui/press-highlight";
import { useProviderIcon } from "@/components/provider-icons";
import { COMPOSER_TRACK_ROW_HOVER_GROUP, ComposerTrackRow } from "@/composer/tracks";
import {
  Tooltip,
  TooltipContent,
  TooltipText,
  TooltipTrigger,
  useTooltipTouchInteraction,
} from "@/components/ui/tooltip";
import { isWeb } from "@/constants/platform";
import {
  WorkspaceTabIcon,
  type WorkspaceTabPresentation,
} from "@/screens/workspace/workspace-tab-presentation";
import { groupHoverStyle, hoverStyle } from "@/styles/hover";
import type { Theme } from "@/styles/theme";

import { getPanelManifest } from "@/panels/panel-manifest";
import type { ProviderSubagentRow, SubagentRow } from "./select";
import { providerSubagentKey, useProviderSubagentStore } from "./provider-store";
import { isBulkArchivableFailedSubagent, isClearableSubagent } from "./row-group";
import {
  buildSubagentHeaderSummary,
  buildSubagentRowDetails,
  buildSubagentRowPresentationData,
  pageSubagentRows,
  groupSubagentRows,
  resolveRowLabel,
  retainSubagentEnteredAt,
  subagentRowBand,
  subagentRowGroup,
  subagentRowKey,
  type SubagentEnteredAt,
  type SubagentRowGroup,
} from "./track-presentation";
import { useBandChangeTints } from "@/card-list/band-change";
import { useRetainedPanelActive } from "@/components/retained-panel";
import { CardRowTint } from "@/card-list/row-tint";

const ThemedArchive = withUnistyles(Archive);
const ThemedRotateCcw = withUnistyles(RotateCcw);
const ThemedChevronDown = withUnistyles(ChevronDown);
const ThemedChevronRight = withUnistyles(ChevronRight);
const ThemedMoreVertical = withUnistyles(MoreVertical);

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

const EMPTY_ARCHIVED_ROWS: ProviderSubagentRow[] = [];

export interface SubagentsTrackProps {
  serverId: string;
  /** Explicit parent thread ID so archived sub-agents remain reachable even after remounting with zero visible rows. */
  parentAgentId?: string;
  rows: ProviderSubagentRow[];
  onOpenProviderSubagent: (parentAgentId: string, subagentId: string) => void;
}

const ROW_ICON_SIZE = 14;

function useRowPresentation(row: ProviderSubagentRow, serverId: string): WorkspaceTabPresentation {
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

/** Hides rows from their parents' lists until the app reloads. Their sessions are not touched. */
function hideRows(serverId: string, rows: readonly ProviderSubagentRow[]): void {
  const idsByParent = new Map<string, string[]>();
  for (const row of rows) {
    const ids = idsByParent.get(row.parentAgentId) ?? [];
    ids.push(row.id);
    idsByParent.set(row.parentAgentId, ids);
  }
  for (const [parentId, ids] of idsByParent) {
    useProviderSubagentStore.getState().hideFromTrack(serverId, parentId, ids);
  }
}

function restoreRow(serverId: string, parentAgentId: string, subagentId: string): void {
  useProviderSubagentStore.getState().restoreToTrack(serverId, parentAgentId, [subagentId]);
}

function ArchivedSubagentRow({
  serverId,
  row,
  onOpen,
  onRestore,
}: {
  serverId: string;
  row: ProviderSubagentRow;
  onOpen: (parentAgentId: string, subagentId: string) => void;
  onRestore: (parentAgentId: string, subagentId: string) => void;
}) {
  const presentation = useRowPresentation(row, serverId);
  const label = resolveRowLabel(presentation.label);
  const handleOpen = useCallback(
    () => onOpen(row.parentAgentId, row.id),
    [onOpen, row.id, row.parentAgentId],
  );
  const handleRestore = useCallback(
    () => onRestore(row.parentAgentId, row.id),
    [onRestore, row.id, row.parentAgentId],
  );
  return (
    <View style={styles.archivedSubRow} testID={`subagents-archived-row-${row.id}`}>
      <PressHighlight
        onPress={handleOpen}
        style={styles.archivedSubMain}
        accessibilityRole="button"
      >
        <Text style={[styles.rowLabel, styles.archivedSubLabel]} numberOfLines={1}>
          {label}
        </Text>
      </PressHighlight>
      <PressHighlight
        onPress={handleRestore}
        style={styles.restoreChip}
        accessibilityRole="button"
        accessibilityLabel={`Restore ${label}`}
        testID={`subagents-restore-${row.id}`}
      >
        <ThemedRotateCcw size={12} uniProps={foregroundMutedColorMapping} />
        <Text style={styles.restoreChipText}>Restore</Text>
      </PressHighlight>
    </View>
  );
}

/**
 * The helpers a provider helper started, and the others its own call started, shown in that helper's
 * activity: they are not threads, so the sidebar has no row for them, and no launch row opens them.
 */
export function SubagentsTrack({
  serverId,
  parentAgentId,
  rows,
  onOpenProviderSubagent,
}: SubagentsTrackProps): ReactElement | null {
  const { t } = useTranslation();
  const [expanded, setExpanded] = useCardDisclosure("providerSubagents");
  const toggleExpanded = useCallback(() => setExpanded((value) => !value), [setExpanded]);
  const [visibleCount, setVisibleCount] = useState(24);
  const showMore = useCallback(() => setVisibleCount((count) => count + 24), []);
  const parentIdsKey = useMemo(() => {
    const ids = new Set<string>();
    if (parentAgentId) ids.add(parentAgentId);
    for (const row of rows) ids.add(row.parentAgentId);
    return Array.from(ids).sort().join("\n");
  }, [parentAgentId, rows]);
  const archivedRows = useProviderSubagentStore(
    useCallback(
      (state) => {
        if (!parentIdsKey || state.hiddenFromTrack.size === 0) return EMPTY_ARCHIVED_ROWS;
        const allowed = new Set(parentIdsKey.split("\n"));
        const out: ProviderSubagentRow[] = [];
        for (const descriptor of state.descriptors.values()) {
          if (!allowed.has(descriptor.parentAgentId)) continue;
          const key = providerSubagentKey(serverId, descriptor.parentAgentId, descriptor.id);
          if (!state.hiddenFromTrack.has(key)) continue;
          out.push({
            kind: "provider",
            id: descriptor.id,
            parentAgentId: descriptor.parentAgentId,
            provider: descriptor.provider,
            title: descriptor.title ?? null,
            description: descriptor.description ?? null,
            subtitle: descriptor.subtitle ?? null,
            status: descriptor.status,
            requiresAttention: false,
            createdAt: new Date(descriptor.createdAt),
            updatedAt: descriptor.updatedAt ? new Date(descriptor.updatedAt) : undefined,
          });
        }
        return out.length === 0 ? EMPTY_ARCHIVED_ROWS : out;
      },
      [parentIdsKey, serverId],
    ),
  );
  const [archivedOpen, setArchivedOpen] = useState(false);
  const toggleArchived = useCallback(() => setArchivedOpen((v) => !v), []);
  const archivedA11yState = useMemo(() => ({ expanded: archivedOpen }), [archivedOpen]);
  const handleRestore = useCallback(
    (ownerAgentId: string, subagentId: string) => restoreRow(serverId, ownerAgentId, subagentId),
    [serverId],
  );
  const enteredAt = useRetainedSubagentEnteredAt(rows);
  const groups = useMemo(() => groupSubagentRows(rows, enteredAt), [rows, enteredAt]);
  const finishedRows = useMemo(() => rows.filter(isClearableSubagent), [rows]);
  const failedRows = useMemo(() => rows.filter(isBulkArchivableFailedSubagent), [rows]);
  const hideFinished = useCallback(
    () => hideRows(serverId, finishedRows),
    [finishedRows, serverId],
  );
  const hideFailed = useCallback(() => hideRows(serverId, failedRows), [failedRows, serverId]);
  const [finishedOpen, setFinishedOpen] = useState(false);
  // Ordered by what the reader would do about a row: act on it, watch it, or ignore it.
  const page = pageSubagentRows(groups, visibleCount, finishedOpen);
  // A hidden thread is not watched: on web it is frozen, so its moves are not tinted on return.
  const panelActive = useRetainedPanelActive();
  const { tints, foldTintId, newestFinishedLabel } = useSubagentGroupMotion(
    rows,
    groups,
    page.showFold && !finishedOpen,
    expanded && panelActive,
  );
  const toggleFinished = useCallback(() => setFinishedOpen((value) => !value), []);
  const triageStrip = useMemo(
    () => (
      <CardTriageStrip
        summary={buildSubagentHeaderSummary(t, rows, "provider")}
        testID="subagents-group-provider-triage"
      />
    ),
    [rows, t],
  );
  if (rows.length === 0 && archivedRows.length === 0) return null;
  const title = t("subagents.providerTitle");
  const renderRow = (row: SubagentRow) =>
    row.kind === "provider" ? (
      <SubagentsTrackRow
        key={subagentRowKey(row)}
        row={row}
        tintId={tints.get(subagentRowKey(row)) ?? null}
        serverId={serverId}
        onOpenProviderSubagent={onOpenProviderSubagent}
      />
    ) : null;
  return (
    <View testID="subagents-group-provider" style={cardGridGroupStyle}>
      <TaskCard depth="subagent" flushBody bodyVisible={expanded} testID="subagents-card">
        <TaskCardHeader>
          <CardDisclosure
            icon={HEADING_ICON}
            title={title}
            expanded={expanded}
            onPress={toggleExpanded}
            testID="subagents-group-provider-toggle"
            triage={triageStrip}
          />
          <TaskCardActions testID="subagents-group-provider-actions">
            <TaskCardInfo
              label={t("settings.groupInfo", { title })}
              testID="subagents-group-provider-info"
            >
              {t("subagents.providerInfo")}
            </TaskCardInfo>
            <TaskCardAction
              iconOnly
              onPress={hideFinished}
              disabled={finishedRows.length === 0}
              testID="subagents-track-archive-finished"
              leftIcon={Archive}
              accessibilityLabel={`${t("subagents.archiveFinishedAction")} (${finishedRows.length})`}
              tooltipDescription="Moves finished sub-agents into the collapsed Archived section for this session (resets on reload)."
            />
            {failedRows.length > 0 ? (
              <HideHelpersMenu
                finishedCount={finishedRows.length}
                failedCount={failedRows.length}
                onHideFinished={hideFinished}
                onHideFailed={hideFailed}
              />
            ) : null}
          </TaskCardActions>
        </TaskCardHeader>
        {/* Keep all visible rows in one keyed list as they move between groups. */}
        {expanded ? (
          <View>
            {[
              ...page.live.map(renderRow),
              page.showFold && (
                <FinishedFoldRow
                  key="finished-fold"
                  count={groups.finished.length}
                  newestLabel={newestFinishedLabel}
                  tintId={foldTintId}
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
                inline
              >
                <Text style={styles.rowLabel}>Show more ({page.remaining})</Text>
              </ComposerTrackRow>
            )}
            {archivedRows.length > 0 ? (
              <View style={styles.archivedSection} testID="subagents-archived-section">
                <PressHighlight
                  onPress={toggleArchived}
                  style={styles.archivedToggle}
                  accessibilityRole="button"
                  accessibilityLabel={`Archived (${archivedRows.length})`}
                  accessibilityState={archivedA11yState}
                  aria-expanded={archivedOpen}
                  testID="subagents-archived-fold"
                >
                  {archivedOpen ? (
                    <ThemedChevronDown
                      size={ROW_ICON_SIZE}
                      uniProps={foregroundMutedColorMapping}
                    />
                  ) : (
                    <ThemedChevronRight
                      size={ROW_ICON_SIZE}
                      uniProps={foregroundMutedColorMapping}
                    />
                  )}
                  <Text style={styles.archivedToggleLabel}>
                    {`Archived (${archivedRows.length})`}
                  </Text>
                </PressHighlight>
                {archivedOpen
                  ? archivedRows.map((row) => (
                      <ArchivedSubagentRow
                        key={row.id}
                        serverId={serverId}
                        row={row}
                        onOpen={onOpenProviderSubagent}
                        onRestore={handleRestore}
                      />
                    ))
                  : null}
              </View>
            ) : null}
          </View>
        ) : null}
      </TaskCard>
    </View>
  );
}

/**
 * The time the card kept for each row's entry into its state, carried forward while the row stays
 * in that state, so a rename or a progress report cannot move it.
 */
function useRetainedSubagentEnteredAt(rows: readonly SubagentRow[]): SubagentEnteredAt {
  const [kept, setKept] = useState(() => ({
    rows,
    enteredAt: retainSubagentEnteredAt(new Map(), rows),
  }));
  if (kept.rows === rows) return kept.enteredAt;
  const enteredAt = retainSubagentEnteredAt(kept.enteredAt, rows);
  setKept({ rows, enteredAt });
  return enteredAt;
}

/**
 * A row that moves to another group while the card is open is tinted for a moment, so the eye can
 * follow it; a row that moves out of sight into the folded finished rows tints the fold line
 * instead, and the fold line names the row that finished last. Each move has its own number, so
 * a later move starts the tint again.
 */
function useSubagentGroupMotion(
  rows: readonly SubagentRow[],
  groups: ReturnType<typeof groupSubagentRows>,
  foldHidesFinished: boolean,
  visible: boolean,
) {
  const bands = useMemo(
    () => new Map(rows.map((row) => [subagentRowKey(row), subagentRowBand(row)])),
    [rows],
  );
  const tints = useBandChangeTints(bands, visible);
  let foldTintId: number | null = null;
  if (foldHidesFinished) {
    for (const row of groups.finished) {
      const move = tints.get(subagentRowKey(row));
      if (move !== undefined && (foldTintId === null || move > foldTintId)) foldTintId = move;
    }
  }
  const newestFinished = groups.finished[0];
  const newestFinishedLabel = newestFinished
    ? resolveRowLabel(buildSubagentRowPresentationData(newestFinished).label)
    : null;
  return { tints, foldTintId, newestFinishedLabel };
}

/**
 * The line finished rows fold behind while something is still live. It is a row, not a divider:
 * it sits on the same rail and opens the rows in place.
 */
function FinishedFoldRow({
  count,
  newestLabel,
  tintId,
  expanded,
  onPress,
}: {
  count: number;
  /** The finished row that finished last, so the folded line says what just ended. */
  newestLabel?: string | null;
  /** The latest move into the folded rows, while its tint lasts. */
  tintId?: number | null;
  expanded: boolean;
  onPress: () => void;
}): ReactElement {
  const { t } = useTranslation();
  const countLabel = t("subagents.finishedCount", { count });
  const label = newestLabel ? `${countLabel} · ${newestLabel}` : countLabel;
  const underlay = useMemo(
    () => (tintId == null ? undefined : <CardRowTint key={tintId} bucket="done" />),
    [tintId],
  );
  const Chevron = expanded ? ThemedChevronDown : ThemedChevronRight;
  const chevron = <Chevron size={ROW_ICON_SIZE} uniProps={quietIconColorMapping} />;
  return (
    <ComposerTrackRow
      accessibilityLabel={label}
      expanded={expanded}
      inline
      // The rows it reveals land inside the panel, so choosing it keeps the panel open.
      closeOnSelect={false}
      testID="subagents-track-finished-fold"
      onPress={onPress}
      underlay={underlay}
    >
      <TaskCardRowIcon style={styles.quietIconColor}>{chevron}</TaskCardRowIcon>
      <Text
        style={[styles.rowLabel, taskCardStyles.rowText, styles.labelFinished]}
        numberOfLines={1}
      >
        {label}
      </Text>
    </ComposerTrackRow>
  );
}

/** Offered once a helper failed: finished ones have their own button, and failed ones stay. */
function HideHelpersMenu({
  finishedCount,
  failedCount,
  onHideFinished,
  onHideFailed,
}: {
  finishedCount: number;
  failedCount: number;
  onHideFinished: () => void;
  onHideFailed: () => void;
}): ReactElement {
  const { t } = useTranslation();
  const touch = useVortonTouch();
  const docked = useIsDockedChrome();
  const hairline = useIsHairlineAffordance();
  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        style={[
          taskCardActionStyle({ iconOnly: true, docked, hairline, touch, selected: undefined }),
          styles.bulkTrigger,
        ]}
        accessibilityRole="button"
        accessibilityLabel="More hide options"
        testID="subagents-group-provider-bulk-menu-trigger"
      >
        <ThemedMoreVertical size={ROW_ICON_SIZE} uniProps={inheritedIconColorMapping} />
      </DropdownMenuTrigger>
      <DropdownMenuContent
        align="end"
        width={240}
        sheetTitle="Archive sub-agents"
        testID="subagents-group-provider-bulk-menu"
      >
        <DropdownMenuItem
          disabled={finishedCount === 0}
          onSelect={onHideFinished}
          testID="subagents-group-provider-bulk-clear-finished"
        >
          {`${t("subagents.clearFinishedProvider")} (${finishedCount})`}
        </DropdownMenuItem>
        <DropdownMenuSeparator />
        <DropdownMenuItem
          onSelect={onHideFailed}
          testID="subagents-group-provider-bulk-archive-failed"
        >
          {`${t("subagents.clearFailedProvider")} (${failedCount})`}
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

interface SubagentsTrackRowProps {
  serverId: string;
  row: ProviderSubagentRow;
  onOpenProviderSubagent: (parentAgentId: string, subagentId: string) => void;
  /** The move that just took the row to another group; it washes briefly so the eye can follow. */
  tintId?: number | null;
}

const SubagentsTrackRow = memo(function SubagentsTrackRow({
  serverId,
  row,
  tintId = null,
  onOpenProviderSubagent,
}: SubagentsTrackRowProps): ReactElement {
  const { t } = useTranslation();
  const touchDetails = useTooltipTouchInteraction();
  const presentation = useRowPresentation(row, serverId);
  const displayLabel =
    presentation.titleState === "loading" ? t("common.states.loading") : presentation.label;
  const detailsText = buildSubagentRowDetails(t, row).join("\n");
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
    const openRow = () => onOpenProviderSubagent(row.parentAgentId, row.id);
    setRevealed(false);
    if (!detailsOpen) {
      openRow();
      return;
    }
    // A hidden parent view stops committing updates, which would strand its tooltip over the
    // opened activity. Close the tooltip while the parent is visible, then open the row.
    setDetailsOpen(false);
    requestAnimationFrame(openRow);
  }, [detailsOpen, onOpenProviderSubagent, revealed, row.id, row.parentAgentId, touchDetails]);
  const handleDismiss = useCallback(() => hideRows(serverId, [row]), [row, serverId]);

  const renderRow = useCallback(
    // On web the status knockout follows the row's CSS hover fill through ROW_SURFACE_VAR, so
    // the token is the rest surface.
    () => (
      <Tooltip
        open={detailsOpen}
        onOpenChange={changeDetailsOpen}
        delayDuration={250}
        enabledOnDesktop
        enabledOnMobile
      >
        {/* The status icon and title reveal everything the row no longer prints. */}
        <TooltipTrigger asChild>
          <View style={styles.rowMain} testID={`subagents-track-details-${row.id}`}>
            <TaskCardRowIcon testID={`subagents-track-icon-${row.id}`}>
              <WorkspaceTabIcon
                presentation={presentation}
                active={group === "needsYou"}
                iconColor={group === "finished" ? styles.finishedTone.color : undefined}
                backdrop="surface1"
              />
            </TaskCardRowIcon>
            <Text
              style={[styles.rowLabel, taskCardStyles.rowText, labelStyleFor(group)]}
              numberOfLines={1}
              testID={`subagents-track-label-${row.id}`}
            >
              {displayLabel}
            </Text>
          </View>
        </TooltipTrigger>
        <TooltipContent maxWidth={440} testID={`subagents-track-tooltip-${row.id}`}>
          <TooltipText label={displayLabel} description={detailsText || undefined} />
        </TooltipContent>
      </Tooltip>
    ),
    [changeDetailsOpen, detailsOpen, detailsText, displayLabel, group, presentation, row.id],
  );

  // A row can be dismissed once its helper has stopped, failed included.
  const canDismiss = row.status !== "running";
  const dismissButton = useMemo(
    () =>
      canDismiss ? (
        <DismissButton
          accessibilityLabel={t("subagents.dismissAction", { label: displayLabel })}
          tooltipLabel={t("subagents.dismissTooltip")}
          quiet={group === "finished"}
          onPress={handleDismiss}
          testID={`subagents-track-archive-${row.id}`}
        />
      ) : undefined,
    [canDismiss, displayLabel, group, handleDismiss, row.id, t],
  );

  const statusBucket = presentation.statusBucket;
  const underlay = useMemo(
    () => (tintId === null ? undefined : <CardRowTint key={tintId} bucket={statusBucket} />),
    [statusBucket, tintId],
  );

  return (
    <ComposerTrackRow
      accessibilityLabel={displayLabel}
      accessibilityHint={detailsText || undefined}
      inline
      // A reveal tap keeps the popover open so its details stay visible.
      closeOnSelect={!touchDetails || revealed}
      testID={`subagents-track-row-${row.id}`}
      onPress={handlePress}
      trailing={dismissButton}
      underlay={underlay}
    >
      {renderRow}
    </ComposerTrackRow>
  );
});

function DismissButton({
  accessibilityLabel,
  tooltipLabel,
  quiet,
  onPress,
  testID,
}: {
  accessibilityLabel: string;
  tooltipLabel: string;
  /** Rest one step dimmer, for a finished row. */
  quiet: boolean;
  onPress: () => void;
  testID: string;
}): ReactElement {
  const rowActionStyle = useTaskCardRowActionStyle();
  // Hover brightens through the button's CSS color (`actionButton`); press stays in JS.
  const restMapping = quiet ? quietIconColorMapping : inheritedIconColorMapping;
  return (
    <Tooltip delayDuration={0} enabledOnDesktop enabledOnMobile={false}>
      <TooltipTrigger asChild>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={accessibilityLabel}
          testID={testID}
          onPress={onPress}
          style={[quiet ? styles.actionButtonQuiet : styles.actionButton, rowActionStyle]}
        >
          {({ pressed }) => (
            <ThemedArchive
              size={ROW_ICON_SIZE}
              uniProps={pressed ? foregroundColorMapping : restMapping}
            />
          )}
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
    // The card icon slot carries part of the icon-to-text gap itself.
    gap: theme.spacing[1],
  },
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
  bulkTrigger: {
    alignItems: "center",
    justifyContent: "center",
    ...hoverStyle(
      { backgroundColor: theme.colors.surfaceSidebarHover, color: theme.colors.foreground },
      { color: theme.colors.foregroundMuted },
    ),
  },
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
  archivedSection: {
    marginTop: theme.spacing[1],
    paddingTop: theme.spacing[1],
    borderTopWidth: theme.borderWidth[1],
    borderTopColor: theme.colors.divider,
  },
  archivedToggle: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    paddingHorizontal: theme.spacing[3],
    paddingVertical: theme.spacing[1.5],
  },
  archivedToggleLabel: {
    fontSize: theme.fontSize.sm,
    color: theme.colors.foregroundMuted,
  },
  archivedSubRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: theme.spacing[2],
    paddingHorizontal: theme.spacing[3],
    paddingVertical: theme.spacing[1],
  },
  archivedSubMain: { flex: 1, minWidth: 0 },
  archivedSubLabel: {
    fontSize: theme.fontSize.sm,
    color: theme.colors.foregroundExtraMuted,
  },
  restoreChip: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    paddingHorizontal: 8,
    paddingVertical: 3,
    borderRadius: theme.borderRadius.md,
    backgroundColor: theme.colors.surface2,
  },
  restoreChipText: {
    fontSize: 11,
    color: theme.colors.foregroundMuted,
  },
}));

const HEADING_ICON = <TaskCardIcon kind="subagents" />;

/** Read during render, so the colour follows the active theme. */
function labelStyleFor(group: SubagentRowGroup) {
  if (group === "needsYou") return styles.labelNeedsYou;
  return group === "working" ? styles.labelWorking : styles.labelFinished;
}
