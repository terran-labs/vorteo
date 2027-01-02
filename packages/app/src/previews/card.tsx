import type { PreviewGallery } from "@getpaseo/protocol/previews";
import {
  Archive,
  BrushCleaning,
  ChevronDown,
  ChevronRight,
  LayoutGrid,
  ListFilter,
  RotateCcw,
  Rows2,
  Search,
  X,
} from "lucide-react-native";
import { useCallback, useEffect, useMemo, useState } from "react";
import { Text, View } from "react-native";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import { useIsDockedChrome } from "@/appearance/shape";
import { CardDisclosure } from "@/agent-stream/card-disclosure";
import { CardTriageStrip, type CardHeaderSummary } from "@/agent-stream/card-triage-strip";
import { TaskCard, TaskCardHeader } from "@/agent-stream/task-card";
import { TaskCardIcon } from "@/agent-stream/task-card-icon";
import { TASK_CARD_BODY_INSET, taskCardStyles } from "@/agent-stream/task-card-styles";
import { useCardDisclosure } from "@/agent-stream/use-card-disclosure";
import { AdaptiveModalSheet } from "@/components/adaptive-modal-sheet";
import { ActionFooter, ActionFooterLeading } from "@/components/ui/action-footer";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { PressHighlight } from "@/components/ui/press-highlight";
import { EditingTextInput } from "@/components/ui/text-input";
import { Tooltip, TooltipContent, TooltipText, TooltipTrigger } from "@/components/ui/tooltip";
import { useSessionStore } from "@/stores/session-store";
import { CAN_HOVER, hoverGroup, revealOnGroupHover } from "@/styles/hover";
import type { Theme } from "@/styles/theme";
import { STATUS_INDICATOR_DOT_SIZE } from "@/utils/status-indicator-geometry";
import { formatTimeAgo } from "@/utils/time";
import {
  collectWorkspaceLivePreviews,
  filterDismissedStoppedPreviews,
  isLivePreviewRunning,
  LivePreviewRow,
  type LivePreviewRowItem,
} from "./live-preview-rows";
import { useLivePreviewCleanupStore } from "./live-preview-cleanup-store";
import {
  groupByLineage,
  scopeVersions,
  sortLineages,
  type PreviewLineage,
  type PreviewScope,
  type PreviewSort,
} from "./model";
import { kindLabel, PreviewThumb } from "./parts";
import { PREVIEW_TILE_HOVER_GROUP, TileRating } from "./tile-rating";
import {
  useArtifactsArchiveSupported,
  useArtifactsV2Supported,
  usePreviewsActions,
  usePreviewsGallery,
  usePreviewsHttpBase,
  usePreviewsSupported,
  type PreviewsActions,
} from "./use-previews";
import { useArtifactReview } from "./use-artifact-review";
import { PreviewZoom } from "./zoom";

type ArtifactViewMode = "cards" | "grid";

const HEADING_ICON = <TaskCardIcon kind="previews" />;
const ThemedClose = withUnistyles(X);
const ThemedSearch = withUnistyles(Search);
const ThemedListFilter = withUnistyles(ListFilter);
const ThemedLayoutGrid = withUnistyles(LayoutGrid);
const ThemedRows2 = withUnistyles(Rows2);
const ThemedArchive = withUnistyles(Archive);
const ThemedBrush = withUnistyles(BrushCleaning);
const ThemedChevronDown = withUnistyles(ChevronDown);
const ThemedChevronRight = withUnistyles(ChevronRight);
const ThemedRotateCcw = withUnistyles(RotateCcw);
const ThemedTextInput = withUnistyles(EditingTextInput, (theme) => ({
  placeholderTextColor: theme.colors.foregroundExtraMuted,
  selectionColor: theme.colors.accent,
}));
const mutedIcon = (theme: Theme) => ({ color: theme.colors.foregroundMuted });
const fgIcon = (theme: Theme) => ({ color: theme.colors.foreground });
const accentIcon = (theme: Theme) => ({ color: theme.colors.accent });
const EMPTY_GALLERY: PreviewGallery = { revision: 0, versions: [], variantSets: [] };

function matchesFilter(query: string, fields: readonly (string | null | undefined)[]): boolean {
  if (!query) return true;
  return fields.some((field) => field?.toLowerCase().includes(query));
}

function filterLineages(lineages: readonly PreviewLineage[], rawQuery: string): PreviewLineage[] {
  const query = rawQuery.trim().toLowerCase();
  if (!query) return [...lineages];
  return lineages.filter((item) =>
    matchesFilter(query, [
      item.newest.title,
      item.newest.description,
      item.newest.note,
      item.newest.lineage,
      item.newest.kind,
      item.newest.agentTitle,
    ]),
  );
}

function filterLiveRows(
  rows: readonly LivePreviewRowItem[],
  rawQuery: string,
): LivePreviewRowItem[] {
  const query = rawQuery.trim().toLowerCase();
  if (!query) return [...rows];
  return rows.filter((row) => matchesFilter(query, [row.title, row.description, row.url]));
}

/**
 * Artifacts card (formerly Previews): pins a single sticky filter/view control bar above the
 * scrollable body, showing live preview rows with instant-spinner controls followed by
 * standalone artifacts (decks, images, web builds, PDFs) with 5-star ratings.
 */
export function PreviewsCard({ serverId, agentId }: { serverId: string; agentId: string }) {
  const supported = usePreviewsSupported(serverId);
  const gallery = usePreviewsGallery(serverId, agentId, supported).data;
  const agentWorkspaceId = useSessionStore((state) => {
    const session = state.sessions[serverId];
    const agent = session?.agentDetails.get(agentId) ?? session?.agents.get(agentId);
    return agent?.workspaceId;
  });
  const workspaceId = gallery?.versions[0]?.workspaceId ?? agentWorkspaceId;
  const workspace = useSessionStore((state) =>
    agentWorkspaceId ? state.sessions[serverId]?.workspaces.get(agentWorkspaceId) : undefined,
  );
  const review = useArtifactReview({ serverId, agentId, workspaceId, gallery });
  const urlVersions = useMemo(
    () => (gallery?.versions ?? []).filter((version) => version.kind === "url"),
    [gallery?.versions],
  );
  const dismissedStopped = useLivePreviewCleanupStore((state) => state.dismissedStopped);
  const liveRows = useMemo(
    () =>
      filterDismissedStoppedPreviews(
        collectWorkspaceLivePreviews({ serverId, workspace, urlVersions }),
        dismissedStopped,
      ),
    [dismissedStopped, serverId, urlVersions, workspace],
  );
  const artifactVersions = useMemo(
    () => (gallery?.versions ?? []).filter((version) => version.kind !== "url"),
    [gallery?.versions],
  );
  if (
    (!supported && liveRows.length === 0) ||
    (liveRows.length === 0 && artifactVersions.length === 0)
  ) {
    return null;
  }
  return (
    <ArtifactsContent
      serverId={serverId}
      agentId={agentId}
      gallery={gallery ?? EMPTY_GALLERY}
      liveRows={liveRows}
      review={review}
    />
  );
}

function ArtifactsContent({
  serverId,
  agentId,
  gallery,
  liveRows,
  review,
}: {
  serverId: string;
  agentId: string;
  gallery: PreviewGallery;
  liveRows: readonly LivePreviewRowItem[];
  review: ReturnType<typeof useArtifactReview>;
}) {
  const [expanded, setExpanded] = useCardDisclosure("previews");
  const toggle = useCallback(() => setExpanded((value) => !value), [setExpanded]);
  const [scope, setScope] = useState<PreviewScope>("thread");
  const [sort, setSort] = useState<PreviewSort>("newest");
  const [viewMode, setViewMode] = useState<ArtifactViewMode>("cards");
  const [filterQuery, setFilterQuery] = useState("");
  const [filterResetKey, setFilterResetKey] = useState(0);
  const [zoomLineage, setZoomLineage] = useState<string | null>(null);
  const [confirmClear, setConfirmClear] = useState(false);
  const [archivedOpen, setArchivedOpen] = useState(false);
  const toggleArchived = useCallback(() => setArchivedOpen((v) => !v), []);
  const httpBase = usePreviewsHttpBase(serverId);
  const actions = usePreviewsActions(serverId, agentId, httpBase);
  const artifactsV2 = useArtifactsV2Supported(serverId);
  const artifactsArchive = useArtifactsArchiveSupported(serverId);
  const docked = useIsDockedChrome();

  const nonUrlVersions = useMemo(
    () => gallery.versions.filter((version) => version.kind !== "url"),
    [gallery.versions],
  );
  const inScope = useMemo(
    () => scopeVersions(nonUrlVersions, scope, agentId),
    [agentId, nonUrlVersions, scope],
  );
  // Group by lineage first so an active lineage with an archived older version never shows in both sections.
  const allScopedLineages = useMemo(() => groupByLineage(inScope), [inScope]);
  const sortedLineages = useMemo(
    () =>
      sortLineages(
        allScopedLineages.filter((lineage) => !lineage.newest.archivedAt),
        sort,
      ),
    [allScopedLineages, sort],
  );
  const archivedLineages = useMemo(
    () =>
      sortLineages(
        allScopedLineages.filter((lineage) => Boolean(lineage.newest.archivedAt)),
        "newest",
      ),
    [allScopedLineages],
  );
  const visibleLineages = useMemo(
    () => filterLineages(sortedLineages, filterQuery),
    [filterQuery, sortedLineages],
  );
  const visibleLiveRows = useMemo(
    () => filterLiveRows(liveRows, filterQuery),
    [filterQuery, liveRows],
  );
  const zoomed =
    sortedLineages.find((item) => item.lineage === zoomLineage) ??
    groupByLineage(nonUrlVersions).find((item) => item.lineage === zoomLineage);
  const closeZoom = useCallback(() => setZoomLineage(null), []);
  // Opening an artifact is reviewing it: its newest version stops waiting, including one the
  // agent publishes while it is open.
  const { markSeen } = review;
  const zoomedNewestId = zoomed?.newest.id;
  useEffect(() => {
    if (zoomedNewestId) markSeen(zoomedNewestId);
  }, [markSeen, zoomedNewestId]);
  const clearFilter = useCallback(() => {
    setFilterQuery("");
    setFilterResetKey((n) => n + 1);
  }, []);

  const totalCount = liveRows.length + sortedLineages.length;
  const unreadCount = useMemo(
    () =>
      review.seen ? sortedLineages.filter((item) => !review.seen!.has(item.newest.id)).length : 0,
    [review.seen, sortedLineages],
  );
  const liveRunningCount = useMemo(() => liveRows.filter(isLivePreviewRunning).length, [liveRows]);

  const handleDismissLiveArtifact = useCallback(
    (versionId: string, lineage?: string) => {
      if (artifactsV2 && lineage) {
        actions.act({ kind: "removeLineage", lineage });
      } else {
        actions.act({ kind: "remove", versionId });
      }
    },
    [actions, artifactsV2],
  );

  const openConfirmClear = useCallback(() => setConfirmClear(true), []);
  const closeConfirmClear = useCallback(() => setConfirmClear(false), []);
  const handleClearAll = useCallback(() => {
    setConfirmClear(false);
    if (artifactsArchive) {
      actions.act({
        kind: "archive",
        scope: scope === "all" ? "workspace" : "thread",
        archived: true,
        includeLiveUrls: false,
      });
      return;
    }
    actions.act({
      kind: "clear",
      scope: scope === "all" ? "workspace" : "thread",
      includeLiveUrls: false,
    });
  }, [actions, artifactsArchive, scope]);
  const handleRestoreLineage = useCallback(
    (lineage: string) => {
      actions.act({ kind: "archive", scope: "lineage", lineage, archived: false });
    },
    [actions],
  );

  const triage = useMemo(() => {
    let summary: CardHeaderSummary;
    if (unreadCount > 0) {
      summary = {
        pills: [
          {
            tone: "attention",
            mark: "attention",
            label: `${unreadCount} new`,
            narrowLabel: docked ? `${unreadCount} new` : String(unreadCount),
            accessibilityLabel: `${unreadCount} new ${unreadCount === 1 ? "artifact" : "artifacts"}`,
            testID: "previews-count",
          },
        ],
        suffix: liveRunningCount > 0 ? `· ${liveRunningCount} live` : null,
        accessibilityLabel:
          liveRunningCount > 0
            ? `${unreadCount} new artifacts, ${liveRunningCount} live`
            : `${unreadCount} new artifacts`,
      };
    } else if (liveRunningCount > 0) {
      summary = {
        pills: [
          {
            tone: "attention",
            mark: "attention",
            label: `${liveRunningCount} live`,
            narrowLabel: String(liveRunningCount),
            accessibilityLabel: `${liveRunningCount} live ${liveRunningCount === 1 ? "preview" : "previews"}`,
            testID: "previews-count",
          },
        ],
        suffix: sortedLineages.length > 0 ? `· ${sortedLineages.length}` : null,
        accessibilityLabel: `${liveRunningCount} live, ${totalCount} total artifacts`,
      };
    } else {
      summary = {
        pills:
          totalCount > 0
            ? [
                {
                  tone: "quiet",
                  mark: null,
                  label: String(totalCount),
                  accessibilityLabel: `${totalCount} ${totalCount === 1 ? "artifact" : "artifacts"}`,
                  testID: "previews-count",
                },
              ]
            : [],
        accessibilityLabel: `${totalCount} ${totalCount === 1 ? "artifact" : "artifacts"}`,
      };
    }
    return <CardTriageStrip summary={summary} />;
  }, [docked, liveRunningCount, sortedLineages.length, totalCount, unreadCount]);

  // Pinned inside TaskCard's fixed header so the single-line toolbar stays on top while scrolling.
  const pinnedToolbar = useMemo(() => {
    if (!expanded) return null;
    return (
      <ArtifactsToolbar
        filterQuery={filterQuery}
        filterResetKey={filterResetKey}
        onFilterChange={setFilterQuery}
        onClearFilter={clearFilter}
        hasArtifacts={nonUrlVersions.length > 0}
        scope={scope}
        onScopeChange={setScope}
        sort={sort}
        onSortChange={setSort}
        viewMode={viewMode}
        onViewModeChange={setViewMode}
        showClear={(artifactsArchive || artifactsV2) && sortedLineages.length > 0}
        artifactsArchive={artifactsArchive}
        clearDisabled={!actions.canAct || actions.pending}
        onOpenConfirmClear={openConfirmClear}
      />
    );
  }, [
    actions.canAct,
    actions.pending,
    artifactsArchive,
    artifactsV2,
    clearFilter,
    expanded,
    filterQuery,
    filterResetKey,
    nonUrlVersions.length,
    openConfirmClear,
    scope,
    sort,
    sortedLineages.length,
    viewMode,
  ]);

  const hasFilter = filterQuery.trim().length > 0;
  const nothingMatched = hasFilter && visibleLiveRows.length === 0 && visibleLineages.length === 0;

  return (
    <TaskCard flushBody testID="previews-card" bodyVisible={expanded} notice={pinnedToolbar}>
      <TaskCardHeader>
        <CardDisclosure
          icon={HEADING_ICON}
          title="Artifacts"
          expanded={expanded}
          onPress={toggle}
          triage={triage}
          testID="previews-toggle"
        />
      </TaskCardHeader>
      {expanded ? (
        <View style={styles.body}>
          {visibleLiveRows.length > 0 ? (
            <View
              style={[styles.liveSection, taskCardStyles.proseInset]}
              testID="artifacts-live-previews"
            >
              <Text style={styles.sectionLabel}>Live previews</Text>
              <View style={styles.liveList}>
                {visibleLiveRows.map((row) => (
                  <LivePreviewRow
                    key={row.key}
                    item={row}
                    onDismissArtifact={handleDismissLiveArtifact}
                    testIDPrefix="artifact-live-preview"
                  />
                ))}
              </View>
            </View>
          ) : null}

          {nothingMatched ? (
            <View style={[styles.emptyRow, taskCardStyles.proseInset]}>
              <Text style={styles.empty}>{`No artifacts match "${filterQuery.trim()}".`}</Text>
              <Button variant="ghost" size="sm" onPress={clearFilter}>
                Clear filter
              </Button>
            </View>
          ) : null}

          {nonUrlVersions.length > 0 && !nothingMatched ? (
            <ArtifactsGridSection
              lineages={visibleLineages}
              hasFilter={hasFilter}
              httpBase={httpBase}
              showAgent={scope === "all"}
              artifactsV2={artifactsV2}
              artifactsArchive={artifactsArchive}
              viewMode={viewMode}
              actions={actions}
              seen={review.seen}
              onOpen={setZoomLineage}
            />
          ) : null}

          {archivedLineages.length > 0 ? (
            <ArchivedArtifactsAccordion
              lineages={archivedLineages}
              expanded={archivedOpen}
              disabled={!actions.canAct || actions.pending}
              onToggle={toggleArchived}
              onOpen={setZoomLineage}
              onRestore={handleRestoreLineage}
            />
          ) : null}

          {httpBase || nonUrlVersions.length === 0 ? null : (
            <Text style={[styles.empty, taskCardStyles.proseInset]}>
              Thumbnails and the artifact viewer need a direct connection to this host. This
              connection goes through a relay or a local socket.
            </Text>
          )}
        </View>
      ) : null}
      {zoomed ? (
        <PreviewZoom
          serverId={serverId}
          agentId={agentId}
          lineage={zoomed}
          httpBase={httpBase}
          actions={actions}
          onClose={closeZoom}
        />
      ) : null}
      <ClearArtifactsModal
        visible={confirmClear}
        scope={scope}
        count={sortedLineages.length}
        hasLivePreviews={liveRows.length > 0}
        artifactsArchive={artifactsArchive}
        disabled={!actions.canAct || actions.pending}
        onCancel={closeConfirmClear}
        onConfirm={handleClearAll}
      />
    </TaskCard>
  );
}

function ArtifactsGridSection({
  lineages,
  hasFilter,
  httpBase,
  showAgent,
  artifactsV2,
  artifactsArchive,
  viewMode,
  actions,
  seen,
  onOpen,
}: {
  lineages: readonly PreviewLineage[];
  hasFilter: boolean;
  httpBase: string | null;
  showAgent: boolean;
  artifactsV2: boolean;
  artifactsArchive: boolean;
  viewMode: ArtifactViewMode;
  actions: PreviewsActions;
  seen: ReadonlySet<string> | undefined;
  onOpen: (lineage: string) => void;
}) {
  if (lineages.length === 0) {
    if (hasFilter) return null;
    return (
      <Text style={[styles.empty, taskCardStyles.proseInset]}>
        This thread has no active artifacts.
      </Text>
    );
  }
  return (
    <View
      style={
        viewMode === "grid" ? styles.gridCompact : [styles.gridCards, taskCardStyles.proseInset]
      }
      testID={`artifacts-list-${viewMode}`}
    >
      {lineages.map((lineage) => (
        <ArtifactTile
          key={lineage.lineage}
          lineage={lineage}
          httpBase={httpBase}
          showAgent={showAgent}
          artifactsV2={artifactsV2}
          artifactsArchive={artifactsArchive}
          compact={viewMode === "grid"}
          actions={actions}
          awaitingReview={seen?.has(lineage.newest.id) === false}
          onOpen={onOpen}
        />
      ))}
    </View>
  );
}

function ArchivedArtifactRow({
  lineage,
  disabled,
  onOpen,
  onRestore,
}: {
  lineage: PreviewLineage;
  disabled: boolean;
  onOpen: (lineage: string) => void;
  onRestore: (lineage: string) => void;
}) {
  const open = useCallback(() => onOpen(lineage.lineage), [lineage.lineage, onOpen]);
  const restore = useCallback(() => onRestore(lineage.lineage), [lineage.lineage, onRestore]);
  return (
    <View style={styles.archivedRow} testID={`artifact-archived-${lineage.lineage}`}>
      <PressHighlight onPress={open} style={styles.archivedMain} accessibilityRole="button">
        <Text style={styles.archivedTitle} numberOfLines={1}>
          {lineage.newest.title}
        </Text>
        <Text style={styles.archivedMeta} numberOfLines={1}>
          {`${kindLabel(lineage.newest.kind)} · v${lineage.newest.number}`}
        </Text>
      </PressHighlight>
      <PressHighlight
        onPress={restore}
        disabled={disabled}
        style={styles.restoreChip}
        accessibilityRole="button"
        accessibilityLabel={`Restore ${lineage.newest.title}`}
        testID={`artifact-restore-${lineage.lineage}`}
      >
        <ThemedRotateCcw size={12} uniProps={mutedIcon} />
        <Text style={styles.restoreChipText}>Restore</Text>
      </PressHighlight>
    </View>
  );
}

function ArchivedArtifactsAccordion({
  lineages,
  expanded,
  disabled,
  onToggle,
  onOpen,
  onRestore,
}: {
  lineages: readonly PreviewLineage[];
  expanded: boolean;
  disabled: boolean;
  onToggle: () => void;
  onOpen: (lineage: string) => void;
  onRestore: (lineage: string) => void;
}) {
  const toggleState = useMemo(() => ({ expanded }), [expanded]);
  return (
    <View
      style={[styles.archivedSection, taskCardStyles.proseInset]}
      testID="artifacts-archived-section"
    >
      <PressHighlight
        onPress={onToggle}
        style={styles.archivedToggle}
        accessibilityRole="button"
        accessibilityLabel={`Archived (${lineages.length})`}
        accessibilityState={toggleState}
        aria-expanded={expanded}
        testID="artifacts-archived-fold"
      >
        {expanded ? (
          <ThemedChevronDown size={14} uniProps={mutedIcon} />
        ) : (
          <ThemedChevronRight size={14} uniProps={mutedIcon} />
        )}
        <Text style={styles.archivedToggleText}>{`Archived (${lineages.length})`}</Text>
      </PressHighlight>
      {expanded
        ? lineages.map((item) => (
            <ArchivedArtifactRow
              key={item.lineage}
              lineage={item}
              disabled={disabled}
              onOpen={onOpen}
              onRestore={onRestore}
            />
          ))
        : null}
    </View>
  );
}

function ArtifactsToolbar({
  filterQuery,
  filterResetKey,
  onFilterChange,
  onClearFilter,
  hasArtifacts,
  scope,
  onScopeChange,
  sort,
  onSortChange,
  viewMode,
  onViewModeChange,
  showClear,
  artifactsArchive,
  clearDisabled,
  onOpenConfirmClear,
}: {
  filterQuery: string;
  filterResetKey: number;
  onFilterChange: (value: string) => void;
  onClearFilter: () => void;
  hasArtifacts: boolean;
  scope: PreviewScope;
  onScopeChange: (value: PreviewScope) => void;
  sort: PreviewSort;
  onSortChange: (value: PreviewSort) => void;
  viewMode: ArtifactViewMode;
  onViewModeChange: (value: ArtifactViewMode) => void;
  showClear: boolean;
  artifactsArchive: boolean;
  clearDisabled: boolean;
  onOpenConfirmClear: () => void;
}) {
  return (
    <View style={[styles.toolbar, taskCardStyles.proseInset]} testID="artifacts-toolbar">
      <View style={styles.filterBox}>
        <ThemedSearch size={13} uniProps={mutedIcon} />
        <ThemedTextInput
          key={filterResetKey}
          initialValue={filterQuery}
          onChangeText={onFilterChange}
          placeholder="Filter…"
          accessibilityLabel="Filter artifacts"
          autoCapitalize="none"
          autoCorrect={false}
          style={styles.filterInput}
          testID="artifacts-filter-input"
        />
        {filterQuery.length > 0 ? (
          <Tooltip enabledOnDesktop enabledOnMobile={false}>
            <TooltipTrigger asChild>
              <PressHighlight
                onPress={onClearFilter}
                style={styles.filterClear}
                accessibilityRole="button"
                accessibilityLabel="Clear filter"
                testID="artifacts-filter-clear"
              >
                <ThemedClose size={12} uniProps={mutedIcon} />
              </PressHighlight>
            </TooltipTrigger>
            <TooltipContent side="top" offset={6}>
              <TooltipText label="Clear filter" />
            </TooltipContent>
          </Tooltip>
        ) : null}
      </View>

      {hasArtifacts ? (
        <View style={styles.toolbarGroup}>
          <FilterMenuButton
            scope={scope}
            onScopeChange={onScopeChange}
            sort={sort}
            onSortChange={onSortChange}
          />
          <ViewModeToggle value={viewMode} onChange={onViewModeChange} />
          {showClear ? (
            <ClearArtifactsButton
              scope={scope}
              artifactsArchive={artifactsArchive}
              disabled={clearDisabled}
              onPress={onOpenConfirmClear}
            />
          ) : null}
        </View>
      ) : null}
    </View>
  );
}

function FilterMenuButton({
  scope,
  onScopeChange,
  sort,
  onSortChange,
}: {
  scope: PreviewScope;
  onScopeChange: (value: PreviewScope) => void;
  sort: PreviewSort;
  onSortChange: (value: PreviewSort) => void;
}) {
  const [open, setOpen] = useState(false);
  const selectThread = useCallback(() => onScopeChange("thread"), [onScopeChange]);
  const selectWorkspace = useCallback(() => onScopeChange("all"), [onScopeChange]);
  const selectNewest = useCallback(() => onSortChange("newest"), [onSortChange]);
  const selectRating = useCallback(() => onSortChange("rating"), [onSortChange]);
  const nonDefault = scope === "all" || sort === "rating";
  const summary = `${scope === "all" ? "This workspace" : "This thread"} · ${sort === "rating" ? "Highest rated" : "Newest"}`;
  return (
    <DropdownMenu open={open} onOpenChange={setOpen}>
      <Tooltip enabledOnDesktop={!open} enabledOnMobile={false}>
        <TooltipTrigger asChild>
          <DropdownMenuTrigger
            style={nonDefault ? styles.toolbarIconButtonActive : styles.toolbarIconButton}
            accessibilityRole="button"
            accessibilityLabel={`Filter and sort artifacts (${summary})`}
            testID="artifacts-filter-menu-trigger"
          >
            <ThemedListFilter size={14} uniProps={nonDefault ? accentIcon : mutedIcon} />
          </DropdownMenuTrigger>
        </TooltipTrigger>
        <TooltipContent side="top" offset={6}>
          <TooltipText label="Filter & sort" description={summary} />
        </TooltipContent>
      </Tooltip>
      <DropdownMenuContent
        align="end"
        width={200}
        sheetTitle="Filter & sort artifacts"
        testID="artifacts-filter-menu"
      >
        <DropdownMenuLabel>Scope</DropdownMenuLabel>
        <DropdownMenuItem
          selected={scope === "thread"}
          showSelectedCheck
          onSelect={selectThread}
          testID="previews-scope-thread"
        >
          This thread
        </DropdownMenuItem>
        <DropdownMenuItem
          selected={scope === "all"}
          showSelectedCheck
          onSelect={selectWorkspace}
          testID="previews-scope-all"
        >
          This workspace
        </DropdownMenuItem>
        <DropdownMenuSeparator />
        <DropdownMenuLabel>Sort by</DropdownMenuLabel>
        <DropdownMenuItem
          selected={sort === "newest"}
          showSelectedCheck
          onSelect={selectNewest}
          testID="previews-sort-newest"
        >
          Newest
        </DropdownMenuItem>
        <DropdownMenuItem
          selected={sort === "rating"}
          showSelectedCheck
          onSelect={selectRating}
          testID="previews-sort-rating"
        >
          Highest rated
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

function ViewModeToggle({
  value,
  onChange,
}: {
  value: ArtifactViewMode;
  onChange: (next: ArtifactViewMode) => void;
}) {
  const selectGrid = useCallback(() => onChange("grid"), [onChange]);
  const selectCards = useCallback(() => onChange("cards"), [onChange]);
  const gridState = useMemo(() => ({ selected: value === "grid" }), [value]);
  const cardsState = useMemo(() => ({ selected: value === "cards" }), [value]);
  return (
    <View
      style={styles.pillTrack}
      accessibilityRole="radiogroup"
      accessibilityLabel="Artifacts layout"
      testID="artifacts-view-toggle"
    >
      <Tooltip enabledOnDesktop enabledOnMobile={false}>
        <TooltipTrigger asChild>
          <PressHighlight
            onPress={selectGrid}
            accessibilityRole="radio"
            accessibilityState={gridState}
            accessibilityLabel="Small thumbnails"
            style={value === "grid" ? styles.iconPillSelected : styles.iconPill}
            testID="artifacts-view-grid"
          >
            <ThemedLayoutGrid size={13} uniProps={value === "grid" ? fgIcon : mutedIcon} />
          </PressHighlight>
        </TooltipTrigger>
        <TooltipContent side="top" offset={6}>
          <TooltipText label="Small thumbnails" description="Compact thumbnail grid" />
        </TooltipContent>
      </Tooltip>
      <Tooltip enabledOnDesktop enabledOnMobile={false}>
        <TooltipTrigger asChild>
          <PressHighlight
            onPress={selectCards}
            accessibilityRole="radio"
            accessibilityState={cardsState}
            accessibilityLabel="Full-width cards"
            style={value === "cards" ? styles.iconPillSelected : styles.iconPill}
            testID="artifacts-view-cards"
          >
            <ThemedRows2 size={13} uniProps={value === "cards" ? fgIcon : mutedIcon} />
          </PressHighlight>
        </TooltipTrigger>
        <TooltipContent side="top" offset={6}>
          <TooltipText label="Full-width cards" description="Large single-column cards" />
        </TooltipContent>
      </Tooltip>
    </View>
  );
}

function clearArtifactsCopy(scope: PreviewScope, artifactsArchive: boolean) {
  if (artifactsArchive) {
    return {
      label:
        scope === "all" ? "Archive artifacts for all threads here" : "Archive thread artifacts",
      title:
        scope === "all" ? "Archive artifacts for all threads here?" : "Archive thread artifacts?",
      confirm: scope === "all" ? "Archive for all threads" : "Archive all",
      description: "Moves saved artifacts into the collapsed Archived section (live previews stay)",
    };
  }
  return {
    label: scope === "all" ? "Clear artifacts for all threads here" : "Clear thread artifacts",
    title: scope === "all" ? "Clear artifacts for all threads here?" : "Clear thread artifacts?",
    confirm: scope === "all" ? "Clear for all threads" : "Clear all",
    description: "Permanently deletes saved artifacts (live previews stay)",
  };
}

function ClearArtifactsButton({
  scope,
  artifactsArchive,
  disabled,
  onPress,
}: {
  scope: PreviewScope;
  artifactsArchive: boolean;
  disabled: boolean;
  onPress: () => void;
}) {
  const { label, description } = clearArtifactsCopy(scope, artifactsArchive);
  return (
    <Tooltip enabledOnDesktop enabledOnMobile={false}>
      <TooltipTrigger asChild>
        <PressHighlight
          onPress={onPress}
          disabled={disabled}
          style={styles.toolbarIconButton}
          accessibilityRole="button"
          accessibilityLabel={label}
          testID={artifactsArchive ? "artifacts-archive-all" : "artifacts-clear-all"}
        >
          {artifactsArchive ? (
            <ThemedArchive size={14} uniProps={mutedIcon} />
          ) : (
            <ThemedBrush size={14} uniProps={mutedIcon} />
          )}
        </PressHighlight>
      </TooltipTrigger>
      <TooltipContent side="top" offset={6}>
        <TooltipText label={label} description={description} />
      </TooltipContent>
    </Tooltip>
  );
}

function ClearArtifactsModal({
  visible,
  scope,
  count,
  hasLivePreviews,
  artifactsArchive,
  disabled,
  onCancel,
  onConfirm,
}: {
  visible: boolean;
  scope: PreviewScope;
  count: number;
  hasLivePreviews: boolean;
  artifactsArchive: boolean;
  disabled: boolean;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  const scopeNoun = scope === "all" ? "this thread and the threads under it" : "this thread";
  const copy = useMemo(
    () => clearArtifactsCopy(scope, artifactsArchive),
    [artifactsArchive, scope],
  );
  const header = useMemo(() => ({ title: copy.title }), [copy.title]);
  const footer = useMemo(
    () => (
      <ActionFooter>
        <ActionFooterLeading>
          <Button variant="ghost" size="md" onPress={onCancel} testID="artifacts-clear-cancel">
            Cancel
          </Button>
        </ActionFooterLeading>
        <Button
          variant={artifactsArchive ? "secondary" : "destructive"}
          size="md"
          disabled={disabled}
          onPress={onConfirm}
          testID="artifacts-clear-confirm"
        >
          {copy.confirm}
        </Button>
      </ActionFooter>
    ),
    [artifactsArchive, copy.confirm, disabled, onCancel, onConfirm],
  );
  return (
    <AdaptiveModalSheet
      visible={visible}
      onClose={onCancel}
      header={header}
      footer={footer}
      desktopMaxWidth={440}
      testID="artifacts-clear-modal"
    >
      <Text style={styles.confirmBody}>
        {artifactsArchive
          ? `Move ${count === 1 ? "1 saved artifact" : `all ${count} saved artifacts`} from ${scopeNoun} into the collapsed Archived section?${hasLivePreviews ? " Active live preview links will remain pinned." : ""}`
          : `Permanently delete ${count === 1 ? "1 saved artifact" : `all ${count} saved artifacts`} from ${scopeNoun}?${hasLivePreviews ? " Active live preview links will remain pinned." : ""}`}
      </Text>
    </AdaptiveModalSheet>
  );
}

function resolveDismissStyle(compact: boolean) {
  if (!CAN_HOVER) return styles.dismissAlways;
  return compact ? styles.dismissCompactOnHover : styles.dismissOnHover;
}

function ArtifactTile({
  lineage,
  httpBase,
  showAgent,
  artifactsV2,
  artifactsArchive,
  compact,
  actions,
  awaitingReview,
  onOpen,
}: {
  lineage: PreviewLineage;
  httpBase: string | null;
  showAgent: boolean;
  artifactsV2: boolean;
  artifactsArchive: boolean;
  compact: boolean;
  actions: PreviewsActions;
  /** Its newest version has not been opened on this device yet. */
  awaitingReview: boolean;
  onOpen: (lineage: string) => void;
}) {
  const version = lineage.newest;
  const open = useCallback(() => onOpen(lineage.lineage), [lineage.lineage, onOpen]);
  const rate = useCallback(
    (rating: number | null) => actions.act({ kind: "rate", versionId: version.id, rating }),
    [actions, version.id],
  );
  const dismiss = useCallback(() => {
    if (artifactsArchive) {
      actions.act({ kind: "archive", scope: "lineage", lineage: lineage.lineage, archived: true });
    } else if (artifactsV2) {
      actions.act({ kind: "removeLineage", lineage: lineage.lineage });
    } else {
      actions.act({ kind: "remove", versionId: version.id });
    }
  }, [actions, artifactsArchive, artifactsV2, lineage.lineage, version.id]);
  const count = lineage.versions.length;
  const meta = [
    kindLabel(version.kind),
    `v${version.number}`,
    count > 1 ? `${count} versions` : null,
    formatTimeAgo(new Date(version.createdAt)),
    showAgent && version.agentTitle ? version.agentTitle : null,
  ]
    .filter(Boolean)
    .join(" · ");
  const dismissStyle = resolveDismissStyle(compact);
  return (
    <View
      style={compact ? styles.tileCompact : styles.tileFull}
      testID={`preview-tile-${lineage.lineage}`}
    >
      <View style={styles.thumbArea}>
        <PressHighlight
          onPress={open}
          accessibilityRole="button"
          accessibilityLabel={
            awaitingReview ? `Open ${version.title}, ready to review` : `Open ${version.title}`
          }
          style={styles.thumbButton}
        >
          <PreviewThumb version={version} httpBase={httpBase} />
          <View style={compact ? styles.captionBarCompact : styles.captionBar} pointerEvents="none">
            <View style={styles.captionTitleRow}>
              {/* Ready to review, in the mark every thread uses, until it is opened here. */}
              {awaitingReview ? (
                <View style={styles.reviewDot} testID={`preview-tile-review-${lineage.lineage}`} />
              ) : null}
              <Text
                style={[compact ? styles.captionTitleCompact : styles.captionTitle, styles.shrink]}
                numberOfLines={1}
              >
                {version.title}
              </Text>
            </View>
            <Text
              style={compact ? styles.captionMetaCompact : styles.captionMeta}
              numberOfLines={1}
            >
              {meta}
            </Text>
          </View>
        </PressHighlight>
        {/* Siblings of the thumbnail button, not children, so rating or dismissing never opens the artifact. */}
        <TileRating
          rating={version.rating}
          disabled={!actions.canAct}
          compact={compact}
          onRate={rate}
          testID={`preview-rating-${lineage.lineage}`}
        />
        <Tooltip enabledOnDesktop enabledOnMobile={false}>
          <TooltipTrigger asChild>
            <PressHighlight
              onPress={dismiss}
              disabled={!actions.canAct || actions.pending}
              style={dismissStyle}
              accessibilityRole="button"
              accessibilityLabel={
                artifactsArchive ? `Archive ${version.title}` : `Remove ${version.title}`
              }
              testID={`artifact-dismiss-${lineage.lineage}`}
            >
              {artifactsArchive ? (
                <ThemedArchive size={compact && CAN_HOVER ? 12 : 14} uniProps={mutedIcon} />
              ) : (
                <ThemedClose size={compact && CAN_HOVER ? 12 : 14} uniProps={mutedIcon} />
              )}
            </PressHighlight>
          </TooltipTrigger>
          <TooltipContent side="top" offset={6}>
            <TooltipText label={artifactsArchive ? "Archive artifact" : "Remove artifact"} />
          </TooltipContent>
        </Tooltip>
      </View>
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  body: { gap: theme.spacing[3], paddingTop: theme.spacing[1], paddingBottom: theme.spacing[2] },
  toolbar: {
    flexDirection: "row",
    flexWrap: "nowrap",
    alignItems: "center",
    gap: theme.spacing[1.5],
    paddingTop: theme.spacing[0.5],
    paddingBottom: theme.spacing[1.5],
  },
  filterBox: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[1],
    flex: 1,
    minWidth: 72,
    maxWidth: 168,
    marginRight: "auto",
    height: 28,
    paddingHorizontal: theme.spacing[2],
    borderRadius: theme.borderRadius.md,
    backgroundColor: theme.colors.surface2,
    borderWidth: 1,
    borderColor: theme.colors.divider,
  },
  filterInput: {
    flex: 1,
    minWidth: 0,
    height: 26,
    paddingVertical: 0,
    color: theme.colors.foreground,
    fontSize: theme.fontSize.sm,
  },
  filterClear: {
    width: 18,
    height: 18,
    borderRadius: theme.borderRadius.full,
    alignItems: "center",
    justifyContent: "center",
  },
  toolbarGroup: {
    flexDirection: "row",
    flexWrap: "nowrap",
    flexShrink: 0,
    alignItems: "center",
    gap: theme.spacing[1],
  },
  pillTrack: {
    flexDirection: "row",
    alignItems: "center",
    backgroundColor: theme.docked ? theme.colors.surface2 : theme.colors.interactionHighlight,
    borderRadius: theme.docked ? theme.borderRadius.md : theme.borderRadius.full,
    borderWidth: theme.docked ? 1 : 0,
    borderColor: theme.docked ? theme.colors.divider : "transparent",
    padding: 2,
    gap: 2,
  },
  iconPill: {
    width: 24,
    height: 22,
    borderRadius: theme.docked ? theme.borderRadius.sm : theme.borderRadius.full,
    alignItems: "center",
    justifyContent: "center",
  },
  iconPillSelected: {
    width: 24,
    height: 22,
    borderRadius: theme.docked ? theme.borderRadius.sm : theme.borderRadius.full,
    alignItems: "center",
    justifyContent: "center",
    backgroundColor: theme.docked ? theme.colors.surface0 : theme.colors.surface4,
    borderWidth: theme.docked ? 1 : 0,
    borderColor: theme.docked ? theme.colors.controlBorder : "transparent",
  },
  toolbarIconButton: {
    width: 28,
    height: 28,
    borderRadius: theme.borderRadius.md,
    borderWidth: 1,
    borderColor: theme.appearance ? "transparent" : theme.colors.divider,
    backgroundColor: theme.colors.surface2,
    alignItems: "center",
    justifyContent: "center",
  },
  toolbarIconButtonActive: {
    width: 28,
    height: 28,
    borderRadius: theme.borderRadius.md,
    borderWidth: 1,
    borderColor: theme.colors.accent,
    backgroundColor: theme.colors.accentSubtle,
    alignItems: "center",
    justifyContent: "center",
  },
  confirmBody: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.base,
    lineHeight: 22,
  },
  liveSection: { gap: theme.spacing[1] },
  sectionLabel: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
    fontWeight: theme.fontWeight.semibold,
    textTransform: "uppercase",
    letterSpacing: 0.4,
  },
  liveList: { gap: 2, marginHorizontal: -theme.spacing[2] },
  gridCards: { flexDirection: "column", gap: theme.spacing[3] },
  // Half-width columns with inner half-gutter padding keep gallery mode at 2 columns even in
  // narrow sidebars while matching proseInset (12px) on both outer edges.
  gridCompact: {
    flexDirection: "row",
    flexWrap: "wrap",
    paddingHorizontal: TASK_CARD_BODY_INSET - theme.spacing[1],
    rowGap: theme.spacing[2],
  },
  tileFull: {
    width: "100%",
    ...hoverGroup(PREVIEW_TILE_HOVER_GROUP),
  },
  tileCompact: {
    width: "50%",
    minWidth: 0,
    paddingHorizontal: theme.spacing[1],
    ...hoverGroup(PREVIEW_TILE_HOVER_GROUP),
  },
  thumbArea: {
    position: "relative",
    borderRadius: theme.borderRadius.md,
    overflow: "hidden",
  },
  thumbButton: {
    borderRadius: theme.borderRadius.md,
    overflow: "hidden",
    position: "relative",
  },
  captionBar: {
    position: "absolute",
    left: 0,
    right: 0,
    bottom: 0,
    backgroundColor: "rgba(10, 10, 12, 0.78)",
    borderTopWidth: 1,
    borderTopColor: "rgba(255, 255, 255, 0.08)",
    paddingHorizontal: theme.spacing[2],
    paddingVertical: theme.spacing[1.5],
    gap: 1,
  },
  captionBarCompact: {
    position: "absolute",
    left: 0,
    right: 0,
    bottom: 0,
    backgroundColor: "rgba(10, 10, 12, 0.8)",
    borderTopWidth: 1,
    borderTopColor: "rgba(255, 255, 255, 0.08)",
    paddingHorizontal: theme.spacing[1.5],
    paddingVertical: theme.spacing[1],
    gap: 1,
  },
  captionTitleRow: { flexDirection: "row", alignItems: "center", gap: theme.spacing[1.5] },
  reviewDot: {
    width: STATUS_INDICATOR_DOT_SIZE,
    height: STATUS_INDICATOR_DOT_SIZE,
    borderRadius: STATUS_INDICATOR_DOT_SIZE / 2,
    backgroundColor: theme.colors.statusDotSuccess,
  },
  shrink: { flexShrink: 1, minWidth: 0 },
  captionTitle: {
    color: "#FFFFFF",
    fontSize: theme.fontSize.sm,
    fontWeight: theme.fontWeight.medium,
  },
  captionTitleCompact: {
    color: "#FFFFFF",
    fontSize: 11,
    fontWeight: theme.fontWeight.medium,
  },
  captionMeta: {
    color: "rgba(255, 255, 255, 0.76)",
    fontSize: 11,
  },
  captionMetaCompact: {
    color: "rgba(255, 255, 255, 0.76)",
    fontSize: 10,
  },
  dismissOnHover: {
    position: "absolute",
    right: theme.spacing[1],
    top: theme.spacing[1],
    width: 28,
    height: 28,
    borderRadius: theme.borderRadius.full,
    backgroundColor: theme.colors.surface0,
    borderWidth: 1,
    borderColor: theme.colors.controlBorder,
    alignItems: "center",
    justifyContent: "center",
    ...theme.shadow.sm,
    ...revealOnGroupHover(PREVIEW_TILE_HOVER_GROUP),
  },
  dismissCompactOnHover: {
    position: "absolute",
    right: theme.spacing[1],
    top: theme.spacing[1],
    width: 22,
    height: 22,
    borderRadius: theme.borderRadius.full,
    backgroundColor: theme.colors.surface0,
    borderWidth: 1,
    borderColor: theme.colors.controlBorder,
    alignItems: "center",
    justifyContent: "center",
    ...theme.shadow.sm,
    ...revealOnGroupHover(PREVIEW_TILE_HOVER_GROUP),
  },
  dismissAlways: {
    position: "absolute",
    right: theme.spacing[1],
    top: theme.spacing[1],
    width: 36,
    height: 36,
    borderRadius: theme.borderRadius.full,
    backgroundColor: theme.colors.surface0,
    borderWidth: 1,
    borderColor: theme.colors.controlBorder,
    alignItems: "center",
    justifyContent: "center",
    ...theme.shadow.sm,
  },
  empty: { color: theme.colors.foregroundMuted, fontSize: theme.fontSize.sm },
  emptyRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: theme.spacing[2],
  },
  archivedSection: {
    borderTopWidth: theme.borderWidth[1],
    borderTopColor: theme.colors.divider,
    paddingTop: theme.spacing[2],
    gap: theme.spacing[1.5],
  },
  archivedToggle: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    paddingVertical: 4,
  },
  archivedToggleText: {
    fontSize: theme.fontSize.sm,
    color: theme.colors.foregroundMuted,
  },
  archivedRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: theme.spacing[2],
    paddingVertical: 4,
  },
  archivedMain: { flex: 1, minWidth: 0, gap: 2 },
  archivedTitle: {
    fontSize: theme.fontSize.sm,
    color: theme.colors.foregroundExtraMuted,
  },
  archivedMeta: {
    fontSize: 11,
    color: theme.colors.foregroundExtraMuted,
  },
  restoreChip: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    paddingHorizontal: 8,
    paddingVertical: 4,
    borderRadius: theme.borderRadius.md,
    backgroundColor: theme.colors.surface2,
  },
  restoreChipText: {
    fontSize: 11,
    color: theme.colors.foregroundMuted,
  },
}));
