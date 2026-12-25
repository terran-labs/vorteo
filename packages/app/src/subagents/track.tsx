import { cardGridGroupStyle } from "@/agent-stream/card-grid";
import { TaskCardRowIcon, useTaskCardRowActionStyle } from "@/agent-stream/task-card-row";
import { TruncatedText } from "@/components/ui/truncated-text";
import { useCardDisclosure } from "@/agent-stream/use-card-disclosure";
import { CARD_GAP } from "@/agent-stream/columns/geometry";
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
import { memo, useCallback, useMemo, useState, type ReactNode, type ReactElement } from "react";
import { Pressable, Text, View } from "react-native";
import type { AgentAddress } from "@getpaseo/protocol/addresses";

import { useTranslation } from "react-i18next";
import {
  BrushCleaning,
  Archive,
  ChevronDown,
  ChevronRight,
  MoreVertical,
  Unlink,
  X,
} from "lucide-react-native";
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
import { type SubagentRow } from "./select";
import { confirmDialog } from "@/utils/confirm-dialog";
import {
  waitingQuestionsUnderAddresses,
  withWaitingQuestionsWarning,
} from "@/open-questions/archive-questions";
import { useProviderSubagentStore } from "./provider-store";
import {
  isBulkArchivableFailedSubagent,
  isBulkArchivableStoppedSubagent,
  isClearableSubagent,
} from "./row-group";
import { bulkArchiveMessage, describeArchiveFinishedResult } from "./archive-finished";
import type {
  ArchiveFinishedResult,
  ArchiveFinishedStatus,
  BulkArchiveMode,
} from "./use-archive-finished";
import {
  buildSubagentHeaderSummary,
  buildSubagentPillPresentation,
  buildSubagentRowDetails,
  buildSubagentRowPresentationData,
  pageSubagentRows,
  showsSubagentsGroup,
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

const ThemedX = withUnistyles(X);
const ThemedArchive = withUnistyles(Archive);
const ThemedUnlink = withUnistyles(Unlink);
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
  onArchiveBulkStopped?: (mode: BulkArchiveMode, addresses: readonly AgentAddress[]) => void;
  archiveFinishedStatus?: ArchiveFinishedStatus;
  /**
   * False while the host's handshake is missing (connecting or reconnecting): which archive Clear
   * may use is unknown, so it waits.
   */
  archiveFinishedReady?: boolean;
  /** What the last Clear kept or could not archive, until it is dismissed. */
  archiveFinishedResult?: ArchiveFinishedResult | null;
  onDismissArchiveFinishedResult?: () => void;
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
  onArchiveBulkStopped,
  archiveFinishedStatus = IDLE_ARCHIVE_FINISHED_STATUS,
  archiveFinishedReady = true,
  archiveFinishedResult = null,
  onDismissArchiveFinishedResult,
  onDetachSubagent,
}: SubagentsTrackProps): ReactElement | null {
  const { t } = useTranslation();
  const sheetPanePage = useSheetPanePage();
  const shows = showsSubagentsGroup({
    kind: "paseo",
    rowCount: rows.length,
    clearing: archiveFinishedStatus.kind !== "idle",
    hasResult: archiveFinishedResult !== null,
  });
  if (!shows) return null;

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
      onArchiveBulkStopped={onArchiveBulkStopped}
      archiveFinishedStatus={archiveFinishedStatus}
      archiveFinishedReady={archiveFinishedReady}
      archiveFinishedResult={archiveFinishedResult}
      onDismissArchiveFinishedResult={onDismissArchiveFinishedResult}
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

/** Clear waits for the host's handshake, for a Clear in progress, and for something to clear. */
function canPressClear(ready: boolean, status: ArchiveFinishedStatus, count: number): boolean {
  return ready && status.kind !== "archiving" && count > 0;
}

/** The "Current" mark for the thread the card is shown in; nothing for any other row. */
function currentThreadLabel(row: SubagentRow, label: string): string | null {
  return row.kind === "paseo" && row.current === true ? label : null;
}

function useClearFinishedSubagents({
  clearable,
  kind,
  onArchiveFinished,
  serverId,
  cancelLabel,
}: {
  clearable: SubagentRow[];
  kind: SubagentRow["kind"];
  onArchiveFinished: SubagentsTrackProps["onArchiveFinished"];
  serverId: string;
  cancelLabel: string;
}): () => Promise<void> {
  return useCallback(async () => {
    if (kind === "paseo") {
      const addresses = clearable.flatMap((row) =>
        row.kind === "paseo" ? [{ ...row.address }] : [],
      );
      // One finished thread goes without asking, unless questions still wait on it.
      const waiting = waitingQuestionsUnderAddresses(addresses);
      if (
        (addresses.length > 1 || waiting > 0) &&
        !(await confirmDialog(
          withWaitingQuestionsWarning(
            {
              title:
                addresses.length === 1
                  ? "Archive this finished subagent?"
                  : `Archive ${addresses.length} finished subagents?`,
              message: "This archives the finished threads belonging to this parent.",
              confirmLabel: "Archive finished",
              cancelLabel,
            },
            waiting,
          ),
        ))
      )
        return;
      onArchiveFinished?.(addresses);
      return;
    }
    const idsByParent = new Map<string, string[]>();
    for (const row of clearable) {
      if (row.kind === "provider") {
        const ids = idsByParent.get(row.parentAgentId) ?? [];
        ids.push(row.id);
        idsByParent.set(row.parentAgentId, ids);
      }
    }
    for (const [parentId, ids] of idsByParent) {
      useProviderSubagentStore.getState().hideFromTrack(serverId, parentId, ids);
    }
  }, [cancelLabel, clearable, kind, onArchiveFinished, serverId]);
}

const SUBAGENT_GROUP_COPY = {
  paseo: {
    disclosureKey: "subagents",
    titleKey: "subagents.workersTitle",
    infoKey: "subagents.workersInfo",
  },
  provider: {
    disclosureKey: "providerSubagents",
    titleKey: "subagents.providerTitle",
    infoKey: "subagents.providerInfo",
  },
} as const;

function bulkArchiveAddresses(targets: readonly SubagentRow[]): AgentAddress[] {
  return targets.flatMap((row) => (row.kind === "paseo" ? [{ ...row.address }] : []));
}

function useSubagentBulkSweep({
  kind,
  rows,
  serverId,
  onArchiveBulkStopped,
  cancelLabel,
}: {
  kind: SubagentRow["kind"];
  rows: readonly SubagentRow[];
  serverId: string;
  onArchiveBulkStopped: SubagentsTrackProps["onArchiveBulkStopped"];
  cancelLabel: string;
}) {
  const bulkFailedRows = useMemo(() => rows.filter(isBulkArchivableFailedSubagent), [rows]);
  const bulkStoppedRows = useMemo(() => rows.filter(isBulkArchivableStoppedSubagent), [rows]);
  const handleBulkFailed = useCallback(async () => {
    if (kind === "provider") {
      const idsByParent = new Map<string, string[]>();
      for (const row of bulkFailedRows) {
        if (row.kind === "provider") {
          const ids = idsByParent.get(row.parentAgentId) ?? [];
          ids.push(row.id);
          idsByParent.set(row.parentAgentId, ids);
        }
      }
      for (const [parentId, ids] of idsByParent) {
        useProviderSubagentStore.getState().hideFromTrack(serverId, parentId, ids);
      }
      return;
    }
    const targets = bulkFailedRows.filter((row) => row.kind === "paseo");
    if (targets.length === 0) return;
    const noun = targets.length === 1 ? "sub-agent" : "sub-agents";
    const confirmed = await confirmDialog({
      title: `Archive ${targets.length} failed ${noun}?`,
      message: bulkArchiveMessage(targets, "Working, waiting and needs-input sub-agents stay."),
      confirmLabel: `Archive ${targets.length} failed`,
      cancelLabel,
      destructive: true,
    });
    if (!confirmed) return;
    onArchiveBulkStopped?.("failed", bulkArchiveAddresses(targets));
  }, [bulkFailedRows, cancelLabel, kind, onArchiveBulkStopped, serverId]);
  const handleBulkStopped = useCallback(async () => {
    if (kind !== "paseo") return;
    const targets = bulkStoppedRows.filter((row) => row.kind === "paseo");
    if (targets.length === 0) return;
    const noun = targets.length === 1 ? "sub-agent" : "sub-agents";
    const confirmed = await confirmDialog({
      title: `Archive ${targets.length} stopped ${noun}?`,
      message: bulkArchiveMessage(
        targets,
        "Working, waiting and needs-input sub-agents, and any with unfinished sub-agents below, stay.",
      ),
      confirmLabel: `Archive ${targets.length} stopped`,
      cancelLabel,
      destructive: true,
    });
    if (!confirmed) return;
    onArchiveBulkStopped?.("stopped", bulkArchiveAddresses(targets));
  }, [bulkStoppedRows, cancelLabel, kind, onArchiveBulkStopped]);
  const showStoppedOption =
    kind === "paseo" && bulkStoppedRows.some((row) => !isClearableSubagent(row));
  const canBulkSweep =
    kind === "provider"
      ? bulkFailedRows.length > 0
      : Boolean(onArchiveBulkStopped) && (bulkFailedRows.length > 0 || showStoppedOption);
  return {
    canBulkSweep,
    showStoppedOption,
    failedCount: bulkFailedRows.length,
    stoppedCount: bulkStoppedRows.length,
    handleBulkFailed,
    handleBulkStopped,
  };
}

function SubagentsGroup({
  kind,
  cardTestID,
  inline,
  serverId,
  rows,
  onArchiveFinished,
  onArchiveBulkStopped,
  archiveFinishedStatus = IDLE_ARCHIVE_FINISHED_STATUS,
  archiveFinishedReady = true,
  archiveFinishedResult = null,
  onDismissArchiveFinishedResult,
  ...rowActions
}: SubagentsGroupProps): ReactElement | null {
  const { t } = useTranslation();
  const copy = SUBAGENT_GROUP_COPY[kind];
  const [expanded, setExpanded] = useCardDisclosure(copy.disclosureKey);
  const toggleExpanded = useCallback(() => setExpanded((value) => !value), [setExpanded]);
  const [visibleCount, setVisibleCount] = useState(24);
  const showMore = useCallback(() => setVisibleCount((count) => count + 24), []);
  const status = kind === "paseo" ? archiveFinishedStatus : IDLE_ARCHIVE_FINISHED_STATUS;
  const enteredAt = useRetainedSubagentEnteredAt(rows);
  const groups = useMemo(() => groupSubagentRows(rows, enteredAt), [rows, enteredAt]);
  // On a host with the shared rule the button and the confirmation count the finished group, as
  // the heading and the fold do; on an older host they count main's rule, as main does.
  const clearable = useMemo(() => rows.filter(isClearableSubagent), [rows]);
  const archiveCount = clearable.length;
  const cancelLabel = t("common.actions.cancel");
  const clearFinished = useClearFinishedSubagents({
    clearable,
    kind,
    onArchiveFinished,
    serverId,
    cancelLabel,
  });
  const bulk = useSubagentBulkSweep({
    kind,
    rows,
    serverId,
    onArchiveBulkStopped,
    cancelLabel,
  });
  const title = t(copy.titleKey);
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

  const headerSummary = useMemo(() => buildSubagentHeaderSummary(t, rows, kind), [kind, rows, t]);
  const triageStrip = useMemo(
    () => <CardTriageStrip summary={headerSummary} testID={`subagents-group-${kind}-triage`} />,
    [headerSummary, kind],
  );
  const shows = showsSubagentsGroup({
    kind,
    rowCount: rows.length,
    clearing: status.kind !== "idle",
    hasResult: archiveFinishedResult !== null,
  });
  if (!shows) return null;
  const canClear = kind === "provider" || Boolean(onArchiveFinished);
  const clearDisabled = !canPressClear(archiveFinishedReady, status, archiveCount);
  const bulkDisabled = !archiveFinishedReady || status.kind === "archiving";
  const header = (
    <>
      <CardDisclosure
        icon={HEADING_ICON}
        title={title}
        expanded={expanded}
        onPress={toggleExpanded}
        testID={`subagents-group-${kind}-toggle`}
        triage={triageStrip}
      />
      <TaskCardActions testID={`subagents-group-${kind}-actions`}>
        <TaskCardInfo
          label={t("settings.groupInfo", { title })}
          testID={`subagents-group-${kind}-info`}
        >
          {t(copy.infoKey)}
        </TaskCardInfo>
        {canClear ? (
          <ArchiveFinishedRow
            inline
            eligibleCount={archiveCount}
            status={status}
            disabled={clearDisabled}
            onPress={clearFinished}
          />
        ) : null}
        {bulk.canBulkSweep ? (
          <SubagentBulkSweepMenu
            kind={kind}
            archiveCount={archiveCount}
            clearDisabled={clearDisabled}
            bulkDisabled={bulkDisabled}
            failedCount={bulk.failedCount}
            stoppedCount={bulk.stoppedCount}
            showStoppedOption={bulk.showStoppedOption}
            onClearFinished={clearFinished}
            onArchiveFailed={bulk.handleBulkFailed}
            onArchiveAllStopped={bulk.handleBulkStopped}
          />
        ) : null}
      </TaskCardActions>
    </>
  );
  const renderRow = (row: SubagentRow) => (
    <SubagentsTrackRow
      key={subagentRowKey(row)}
      inline={inline}
      row={row}
      tintId={tints.get(subagentRowKey(row)) ?? null}
      serverId={serverId}
      sheetTabId={inline ? null : (rowActions.sheetTabFor?.(row)?.tab.tabId ?? null)}
      {...rowActions}
    />
  );
  const resultLine = resultLineFor(kind, archiveFinishedResult, onDismissArchiveFinishedResult);
  // Keep all visible worker rows in one keyed list as they move between groups.
  const body = expanded ? (
    <View>
      {resultLine}
      {[
        ...page.live.map(renderRow),
        page.showFold && (
          <FinishedFoldRow
            key="finished-fold"
            inline={inline}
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
        <TaskCard
          depth="subagent"
          flushBody
          bodyVisible={expanded || Boolean(resultLine)}
          testID={cardTestID}
        >
          <TaskCardHeader>{header}</TaskCardHeader>

          {body ?? resultLine}
        </TaskCard>
      ) : (
        <>
          <TaskCardHeader>{header}</TaskCardHeader>
          {body ?? resultLine}
        </>
      )}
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
  inline,
  count,
  newestLabel,
  tintId,
  expanded,
  onPress,
}: {
  inline?: boolean;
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
      inline={inline}
      // The rows it reveals land inside the panel, so choosing it keeps the panel open.
      closeOnSelect={false}
      testID="subagents-track-finished-fold"
      onPress={onPress}
      underlay={underlay}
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

/** The result line belongs to the managed card; provider rows are only hidden, never kept. */
function resultLineFor(
  kind: SubagentRow["kind"],
  result: ArchiveFinishedResult | null,
  onDismiss: (() => void) | undefined,
): ReactElement | null {
  if (kind !== "paseo" || !result) return null;
  return <ArchiveFinishedResultLine result={result} onDismiss={onDismiss} />;
}

/**
 * What the last Clear kept or could not archive, and why. It stays when other rows change and
 * goes on dismiss, on the next Clear, or when the thread is left.
 */
function ArchiveFinishedResultLine({
  result,
  onDismiss,
}: {
  result: ArchiveFinishedResult;
  onDismiss?: () => void;
}): ReactElement {
  const { t } = useTranslation();
  return (
    <View style={styles.resultLine} testID="subagents-track-archive-result">
      <Text style={styles.resultText}>{describeArchiveFinishedResult(result)}</Text>
      {onDismiss ? (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={t("common.actions.dismiss")}
          onPress={onDismiss}
          hitSlop={8}
          style={styles.resultDismiss}
          testID="subagents-track-archive-result-dismiss"
        >
          <ThemedX size={ROW_ICON_SIZE} uniProps={foregroundMutedColorMapping} />
        </Pressable>
      ) : null}
    </View>
  );
}

function SubagentBulkSweepMenu({
  kind,
  archiveCount,
  clearDisabled,
  bulkDisabled,
  failedCount,
  stoppedCount,
  showStoppedOption,
  onClearFinished,
  onArchiveFailed,
  onArchiveAllStopped,
}: {
  kind: SubagentRow["kind"];
  archiveCount: number;
  clearDisabled: boolean;
  bulkDisabled: boolean;
  failedCount: number;
  stoppedCount: number;
  showStoppedOption: boolean;
  onClearFinished: () => void;
  onArchiveFailed: () => void;
  onArchiveAllStopped: () => void;
}): ReactElement {
  const { t } = useTranslation();
  const touch = useVortonTouch();
  const docked = useIsDockedChrome();
  const hairline = useIsHairlineAffordance();
  const triggerDisabled = bulkDisabled && clearDisabled;
  const isProvider = kind === "provider";
  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        disabled={triggerDisabled}
        style={[
          taskCardActionStyle({ iconOnly: true, docked, hairline, touch, selected: undefined }),
          styles.bulkTrigger,
          triggerDisabled && styles.bulkTriggerDisabled,
        ]}
        accessibilityRole="button"
        accessibilityLabel={isProvider ? "More hide options" : "More archive options"}
        testID={`subagents-group-${kind}-bulk-menu-trigger`}
      >
        <ThemedMoreVertical size={ROW_ICON_SIZE} uniProps={inheritedIconColorMapping} />
      </DropdownMenuTrigger>
      <DropdownMenuContent
        align="end"
        width={240}
        sheetTitle={isProvider ? "Hide sub-agents" : "Archive sub-agents"}
        testID={`subagents-group-${kind}-bulk-menu`}
      >
        <DropdownMenuItem
          disabled={clearDisabled}
          onSelect={onClearFinished}
          testID={`subagents-group-${kind}-bulk-clear-finished`}
        >
          {`${t("subagents.archiveFinishedAction")} (${archiveCount})`}
        </DropdownMenuItem>
        <DropdownMenuSeparator />
        {failedCount > 0 ? (
          <DropdownMenuItem
            disabled={bulkDisabled}
            onSelect={onArchiveFailed}
            testID={`subagents-group-${kind}-bulk-archive-failed`}
          >
            {kind === "provider"
              ? `Hide failed (${failedCount})`
              : `Archive failed (${failedCount})…`}
          </DropdownMenuItem>
        ) : null}
        {showStoppedOption ? (
          <DropdownMenuItem
            disabled={bulkDisabled}
            onSelect={onArchiveAllStopped}
            testID={`subagents-group-${kind}-bulk-archive-stopped`}
          >
            {`Archive all stopped (${stoppedCount})…`}
          </DropdownMenuItem>
        ) : null}
      </DropdownMenuContent>
    </DropdownMenu>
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
      </>
    ),
    [inline, status, t],
  );

  let actionLabel = `${t("subagents.archiveFinishedAction")} (${eligibleCount})`;
  if (status.kind === "archiving")
    actionLabel = `Clearing ${status.completedCount}/${status.totalCount}`;
  if (inline) {
    // In the card heading the action is its icon alone, so the card's name keeps its room. The
    // tooltip carries the label and count, as the heading's other icon buttons do.
    return (
      <TaskCardAction
        iconOnly
        onPress={onPress}
        disabled={disabled}
        loading={status.kind === "archiving"}
        testID="subagents-track-archive-finished"
        leftIcon={BrushCleaning}
        accessibilityLabel={actionLabel}
        tooltipDescription={
          status.kind === "archiving"
            ? "Archiving finished sub-agents from this track."
            : "Clears finished sub-agents from this track. Running sub-agents remain."
        }
      />
    );
  }

  return (
    <ComposerTrackRow
      accessibilityLabel={t("subagents.archiveFinishedAction")}
      inline={inline}
      testID="subagents-track-archive-finished"
      disabled={disabled}
      // Progress lands on this row and the result line under it, so the panel is where the result
      // of pressing it shows up. Dismissing would hide the thing the press produces.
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
  /** The move that just took the row to another group; it washes briefly so the eye can follow. */
  tintId?: number | null;
}

export const SubagentsTrackRow = memo(function SubagentsTrackRow({
  inline,
  serverId,
  row,
  tintId = null,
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
  // The thread this card is shown in, named so the list reads the same from every thread.
  const currentLabel = currentThreadLabel(row, t("subagents.currentThread"));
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
  // A provider row can be dismissed from its own row once it has stopped, failed included.
  // Another thread of the workspace is listed here to be opened; archiving or detaching it is
  // done from that thread, not from this one's card.
  const ownWorker = row.kind !== "paseo" || row.ownWorker !== false;
  const canArchive =
    (row.kind === "paseo" && ownWorker) ||
    (row.kind === "provider" &&
      (row.status === "completed" || row.status === "failed" || row.status === "canceled"));
  const canDetach = row.kind === "paseo" && ownWorker && Boolean(onDetachSubagent);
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
              {currentLabel ? (
                <Text
                  // Never shrinks: a long title gives way, not the word that marks the row.
                  style={styles.currentBadge}
                  numberOfLines={1}
                  testID={`subagents-track-current-${row.id}`}
                >
                  {currentLabel}
                </Text>
              ) : null}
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
      currentLabel,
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

  const statusBucket = presentation.statusBucket;
  // The open thread's row is filled and edged in the accent, the way a selected card is, so
  // the list shows which thread you are in at a glance. A move's passing tint goes over it.
  const underlay = useMemo(
    () => (
      <>
        {currentLabel ? (
          <View style={styles.currentRow} testID={`subagents-track-current-mark-${row.id}`} />
        ) : null}
        {tintId === null ? null : <CardRowTint key={tintId} bucket={statusBucket} />}
      </>
    ),
    [currentLabel, row.id, statusBucket, tintId],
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
      underlay={underlay}
    >
      {renderRow}
    </ComposerTrackRow>
  );
});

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
  currentRow: {
    position: "absolute",
    top: 0,
    right: 0,
    bottom: 0,
    left: 0,
    borderRadius: theme.borderRadius.lg,
    borderWidth: 1,
    borderColor: theme.colors.accent,
    backgroundColor: theme.colors.accentSubtle,
    pointerEvents: "none",
  },
  currentBadge: {
    flexShrink: 0,
    fontSize: theme.fontSize.sm,
    fontWeight: theme.fontWeight.medium,
    color: theme.colors.accent,
  },
  rowTrailing: {
    flexShrink: 2,
    minWidth: 0,
    fontSize: theme.fontSize.sm,
    color: theme.colors.foregroundMuted,
  },
  resultLine: {
    flexDirection: "row",
    alignItems: "flex-start",
    gap: theme.spacing[2],
    paddingHorizontal: theme.spacing[3],
    paddingVertical: theme.spacing[1],
  },
  resultText: {
    flexGrow: 1,
    flexShrink: 1,
    minWidth: 0,
    fontSize: theme.fontSize.sm,
    color: theme.colors.foregroundMuted,
  },
  resultDismiss: { flexShrink: 0, paddingTop: 2 },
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
  bulkTrigger: {
    alignItems: "center",
    justifyContent: "center",
    ...hoverStyle(
      { backgroundColor: theme.colors.surfaceSidebarHover, color: theme.colors.foreground },
      { color: theme.colors.foregroundMuted },
    ),
  },
  bulkTriggerDisabled: { opacity: 0.45 },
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
}));

const HEADING_ICON = <TaskCardIcon kind="subagents" />;

/** Read during render, so the colour follows the active theme. */
function labelStyleFor(group: SubagentRowGroup) {
  if (group === "needsYou") return styles.labelNeedsYou;
  return group === "working" ? styles.labelWorking : styles.labelFinished;
}
