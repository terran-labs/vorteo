import {
  Archive,
  CheckCheck,
  ChevronDown,
  ChevronRight,
  Circle,
  CircleAlert,
  Eye,
  HelpCircle,
  RotateCcw,
} from "lucide-react-native";
import { memo, useCallback, useMemo, useState } from "react";
import { ActivityIndicator, Text, View } from "react-native";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import { Button } from "@/components/ui/button";
import { PressHighlight } from "@/components/ui/press-highlight";
import { ScrollView } from "@/components/ui/scroll-view";
import { StatusRing } from "@/components/status-ring";
import { requestGlobalQuestionsModal, requestQuestionFocus } from "@/open-questions/focus-request";
import type { GlobalOpenQuestion } from "@/open-questions/global-model";
import { CategoryRail } from "@/task-checklist/category-rail";
import {
  TaskLinkedAgentChip,
  TaskStagePill,
  TaskTimingBadge,
} from "@/task-checklist/row-telemetry";
import { TaskLinksMedia } from "@/task-checklist/task-links-media";
import type { CategorySummary, TaskStageKind } from "@/task-checklist/monitor-model";
import type { Theme } from "@/styles/theme";
import type { GlobalProviderSummary, GlobalStageSummary, GlobalTaskRow } from "./model";
import { GLOBAL_ALL_KEY } from "./model";
import type { ArchivedTaskEntry } from "./use-global-tasks";

const ThemedCheckCheck = withUnistyles(CheckCheck);
const ThemedChevronDown = withUnistyles(ChevronDown);
const ThemedChevronRight = withUnistyles(ChevronRight);
const ThemedCircle = withUnistyles(Circle);
const ThemedCircleAlert = withUnistyles(CircleAlert);
const ThemedEye = withUnistyles(Eye);
const ThemedHelp = withUnistyles(HelpCircle);
const ThemedRotateCcw = withUnistyles(RotateCcw);
const mutedIcon = (theme: Theme) => ({ color: theme.colors.foregroundMuted });
const successIcon = (theme: Theme) => ({ color: theme.colors.statusSuccess });
const accentIcon = (theme: Theme) => ({ color: theme.colors.accent });

const INITIAL_VISIBLE_ACTIVE = 60;
const INITIAL_VISIBLE_READY = 40;
const INITIAL_VISIBLE_ARCHIVED = 40;

function RowStatusDot({ row }: { row: GlobalTaskRow }) {
  if (row.task.status === "in_progress") {
    return (
      <View style={styles.ringBox}>
        <StatusRing variant="task" />
      </View>
    );
  }
  if (row.readyToValidate) {
    return <ThemedCheckCheck size={14} uniProps={successIcon} />;
  }
  if (row.task.status === "blocked") {
    return <ThemedCircleAlert size={14} uniProps={mutedIcon} />;
  }
  if (row.task.status === "review") {
    return <ThemedEye size={14} uniProps={mutedIcon} />;
  }
  return <ThemedCircle size={13} uniProps={mutedIcon} />;
}

function BridgeRowOriginBadges({ row }: { row: GlobalTaskRow }) {
  return (
    <>
      <View style={styles.projectPill}>
        <Text style={styles.projectPillText} numberOfLines={1}>
          {row.projectName}
        </Text>
      </View>
      {row.isSystemManaged ? (
        <View style={styles.systemPill}>
          <Text style={styles.systemPillText}>System</Text>
        </View>
      ) : null}
      {row.showHostBadge ? (
        <View style={row.trust === "dev" ? styles.devTrustPill : styles.hostTrustPill}>
          <Text style={row.trust === "dev" ? styles.devTrustText : styles.hostTrustText}>
            {row.trust === "dev" ? `${row.hostLabel} · Dev` : row.hostLabel}
          </Text>
        </View>
      ) : null}
    </>
  );
}

const BridgeTaskRow = memo(function BridgeTaskRow({
  row,
  compact,
  pending,
  onSelectThread,
  onArchiveOne,
}: {
  row: GlobalTaskRow;
  compact: boolean;
  pending: boolean;
  onSelectThread: (serverId: string, agentId: string) => void;
  onArchiveOne: (row: GlobalTaskRow) => void;
}) {
  const openThread = useCallback(
    () => onSelectThread(row.serverId, row.agentId),
    [onSelectThread, row.agentId, row.serverId],
  );
  const archive = useCallback(() => onArchiveOne(row), [onArchiveOne, row]);
  const title =
    row.task.status === "in_progress" && row.task.activeForm ? row.task.activeForm : row.task.text;
  const subline =
    row.task.activeForm && row.task.activeForm !== row.task.text
      ? row.task.text
      : row.task.description?.split("\n")[0];
  const canArchive = row.readyToValidate && row.supportsArchive && Boolean(row.task.id);

  return (
    <View
      style={[styles.rowCard, compact && styles.rowCardCompact]}
      testID={`global-task-row-${row.key}`}
    >
      <PressHighlight
        onPress={openThread}
        style={compact ? styles.rowMainCompact : styles.rowMain}
        accessibilityRole="button"
        accessibilityLabel={`${row.projectName}: ${title}`}
      >
        <View style={styles.rowStatusCol}>
          <RowStatusDot row={row} />
        </View>
        <View style={styles.rowBody}>
          <View style={[styles.rowTopLine, compact && styles.rowTopLineCompact]}>
            <Text style={styles.rowTitle} numberOfLines={compact ? 2 : 1}>
              {title}
            </Text>
            <BridgeRowOriginBadges row={row} />
          </View>
          <View style={styles.rowSubLine}>
            <Text style={styles.threadLabel} numberOfLines={1}>
              {row.agentTitle}
            </Text>
            {subline ? (
              <Text style={styles.subText} numberOfLines={1}>
                · {subline}
              </Text>
            ) : null}
          </View>
        </View>
      </PressHighlight>

      <View style={[styles.rowMeta, compact && styles.rowMetaCompact]}>
        <TaskLinksMedia links={row.links} taskId={row.task.id} taskTitle={row.task.text} />
        {row.telemetry ? (
          <TaskLinkedAgentChip telemetry={row.telemetry} taskId={row.task.id} />
        ) : null}
        <TaskStagePill stage={row.stage} taskId={row.task.id} />
        {row.timing ? <TaskTimingBadge timing={row.timing} taskId={row.task.id} /> : null}
        {canArchive ? (
          <PressHighlight
            onPress={archive}
            disabled={pending}
            style={styles.validateBtn}
            accessibilityRole="button"
            accessibilityLabel={`Archive validated ${row.task.text}`}
            testID={`global-archive-validated-${row.key}`}
          >
            <ThemedCheckCheck size={15} uniProps={successIcon} />
          </PressHighlight>
        ) : null}
      </View>
    </View>
  );
});

function StageFilterPill({
  item,
  selected,
  onSelect,
}: {
  item: GlobalStageSummary;
  selected: boolean;
  onSelect: (kind: TaskStageKind | "all") => void;
}) {
  const handlePress = useCallback(
    () => onSelect(selected ? "all" : item.kind),
    [item.kind, onSelect, selected],
  );
  const a11yState = useMemo(() => ({ selected }), [selected]);
  return (
    <PressHighlight
      onPress={handlePress}
      style={[styles.railItem, selected && styles.railItemSelected]}
      accessibilityRole="button"
      accessibilityLabel={`${item.label} (${item.count})`}
      accessibilityState={a11yState}
    >
      <Text
        style={[styles.railItemLabel, selected && styles.railItemLabelSelected]}
        numberOfLines={1}
      >
        {item.label}
      </Text>
      <Text style={styles.railCount}>{item.count}</Text>
    </PressHighlight>
  );
}

function ProviderFilterPill({
  item,
  selected,
  onSelect,
}: {
  item: GlobalProviderSummary;
  selected: boolean;
  onSelect: (key: string) => void;
}) {
  const handlePress = useCallback(
    () => onSelect(selected ? GLOBAL_ALL_KEY : item.key),
    [item.key, onSelect, selected],
  );
  const a11yState = useMemo(() => ({ selected }), [selected]);
  return (
    <PressHighlight
      onPress={handlePress}
      style={[styles.providerChip, selected && styles.providerChipSelected]}
      accessibilityRole="button"
      accessibilityLabel={`${item.label} (${item.count})`}
      accessibilityState={a11yState}
    >
      <Text style={[styles.providerChipText, selected && styles.providerChipTextSelected]}>
        {item.label} {item.count}
      </Text>
    </PressHighlight>
  );
}

function OpenQuestionDockItem({
  item,
  onJumpThread,
}: {
  item: GlobalOpenQuestion;
  onJumpThread: (serverId: string, agentId: string) => void;
}) {
  const openModal = useCallback(() => {
    requestQuestionFocus({
      serverId: item.thread.serverId,
      agentId: item.thread.agentId,
      questionId: item.question.id,
    });
  }, [item.question.id, item.thread.agentId, item.thread.serverId]);
  const jump = useCallback(
    () => onJumpThread(item.thread.serverId, item.thread.agentId),
    [item.thread.agentId, item.thread.serverId, onJumpThread],
  );
  return (
    <View style={styles.questionCard}>
      <Text style={styles.questionMeta} numberOfLines={1}>
        {item.thread.projectLabel ?? item.thread.threadTitle}
      </Text>
      <Text style={styles.questionTitle} numberOfLines={2}>
        {item.question.question}
      </Text>
      <Text style={styles.questionWhy} numberOfLines={2}>
        {item.question.recommendedDefault}
      </Text>
      <View style={styles.questionActions}>
        <Button size="sm" variant="secondary" onPress={openModal}>
          Review
        </Button>
        <Button size="sm" variant="ghost" onPress={jump}>
          Thread
        </Button>
      </View>
    </View>
  );
}

function ArchivedRow({
  entry,
  pending,
  onRestore,
  onSelectThread,
}: {
  entry: ArchivedTaskEntry;
  pending: boolean;
  onRestore: (entry: ArchivedTaskEntry) => void;
  onSelectThread: (serverId: string, agentId: string) => void;
}) {
  const restore = useCallback(() => onRestore(entry), [entry, onRestore]);
  const open = useCallback(
    () => onSelectThread(entry.serverId, entry.agentId),
    [entry.agentId, entry.serverId, onSelectThread],
  );
  return (
    <View style={styles.archivedRow}>
      <PressHighlight onPress={open} style={styles.archivedMain} accessibilityRole="button">
        <Text style={styles.archivedText} numberOfLines={1}>
          {entry.task.text}
        </Text>
        <Text style={styles.archivedSub} numberOfLines={1}>
          {entry.projectName} · {entry.agentTitle}
        </Text>
      </PressHighlight>
      {entry.supportsArchive && entry.task.id ? (
        <PressHighlight
          onPress={restore}
          disabled={pending}
          style={styles.restoreBtn}
          accessibilityRole="button"
          accessibilityLabel={`Restore ${entry.task.text}`}
          testID={`global-restore-${entry.key}`}
        >
          <ThemedRotateCcw size={13} uniProps={mutedIcon} />
          <Text style={styles.restoreText}>Restore</Text>
        </PressHighlight>
      ) : null}
    </View>
  );
}

function BridgeArchivedSection({
  archivedOpen,
  archivedCount,
  displayedArchived,
  remainingLocalArchived,
  archivedLoading,
  archivedLoadingMore,
  archivedHasMore,
  archivedError,
  pendingKeys,
  onToggle,
  onShowMore,
  onRestoreOne,
  onSelectThread,
}: {
  archivedOpen: boolean;
  archivedCount: number;
  displayedArchived: readonly ArchivedTaskEntry[];
  remainingLocalArchived: number;
  archivedLoading: boolean;
  archivedLoadingMore: boolean;
  archivedHasMore: boolean;
  archivedError: string | null;
  pendingKeys: ReadonlySet<string>;
  onToggle: () => void;
  onShowMore: () => void;
  onRestoreOne: (entry: ArchivedTaskEntry) => void;
  onSelectThread: (serverId: string, agentId: string) => void;
}) {
  const archivedA11yState = useMemo(() => ({ expanded: archivedOpen }), [archivedOpen]);
  if (archivedCount <= 0) return null;
  let loadMoreLabel = "Load more archived";
  if (archivedLoadingMore) loadMoreLabel = "Loading more archived…";
  else if (remainingLocalArchived > 0) {
    loadMoreLabel = `Show more archived (${remainingLocalArchived} loaded)`;
  }

  return (
    <View style={styles.archivedSection} testID="global-tasks-archived-accordion">
      <PressHighlight
        onPress={onToggle}
        style={styles.archivedToggle}
        accessibilityRole="button"
        accessibilityLabel={`Archived (${archivedCount})`}
        accessibilityState={archivedA11yState}
        testID="global-tasks-archived-toggle"
      >
        {archivedOpen ? (
          <ThemedChevronDown size={14} uniProps={mutedIcon} />
        ) : (
          <ThemedChevronRight size={14} uniProps={mutedIcon} />
        )}
        <Text style={styles.archivedToggleText}>{`Archived (${archivedCount})`}</Text>
      </PressHighlight>
      {archivedOpen && archivedError ? (
        <Text style={styles.archivedErrorText}>{archivedError}</Text>
      ) : null}
      {archivedOpen && archivedLoading ? (
        <View style={styles.archivedLoader}>
          <ActivityIndicator size="small" />
          <Text style={styles.emptyText}>Loading archived history…</Text>
        </View>
      ) : null}
      {archivedOpen && !archivedLoading
        ? displayedArchived.map((entry) => (
            <ArchivedRow
              key={entry.key}
              entry={entry}
              pending={pendingKeys.has(entry.key)}
              onRestore={onRestoreOne}
              onSelectThread={onSelectThread}
            />
          ))
        : null}
      {archivedOpen && !archivedLoading && (remainingLocalArchived > 0 || archivedHasMore) ? (
        <Button
          size="sm"
          variant="ghost"
          disabled={archivedLoadingMore}
          onPress={onShowMore}
          testID="global-tasks-archived-load-more"
        >
          {loadMoreLabel}
        </Button>
      ) : null}
    </View>
  );
}

export function GlobalTasksBridgeView({
  rows,
  categories,
  stages,
  providers,
  selectedCategory,
  selectedStage,
  selectedProvider,
  onSelectCategory,
  onSelectStage,
  onSelectProvider,
  archivedOpen,
  archivedCount,
  archivedEntries,
  archivedLoading,
  archivedLoadingMore,
  archivedHasMore,
  archivedError,
  onToggleArchived,
  onLoadMoreArchived,
  onSelectThread,
  onArchiveOne,
  onArchiveValidatedAll,
  bulkArchiving,
  onRestoreOne,
  pendingKeys,
  openQuestions,
  emptyMessage,
  compact,
  wide,
}: {
  rows: readonly GlobalTaskRow[];
  categories: readonly CategorySummary[];
  stages: readonly GlobalStageSummary[];
  providers: readonly GlobalProviderSummary[];
  selectedCategory: string;
  selectedStage: TaskStageKind | "all";
  selectedProvider: string;
  onSelectCategory: (key: string) => void;
  onSelectStage: (kind: TaskStageKind | "all") => void;
  onSelectProvider: (key: string) => void;
  archivedOpen: boolean;
  archivedCount: number;
  archivedEntries: readonly ArchivedTaskEntry[];
  archivedLoading: boolean;
  archivedLoadingMore: boolean;
  archivedHasMore: boolean;
  archivedError: string | null;
  onToggleArchived: (nextOpen: boolean) => void;
  onLoadMoreArchived: () => void;
  onSelectThread: (serverId: string, agentId: string) => void;
  onArchiveOne: (row: GlobalTaskRow) => void;
  onArchiveValidatedAll: (rows: readonly GlobalTaskRow[]) => void;
  bulkArchiving: boolean;
  onRestoreOne: (entry: ArchivedTaskEntry) => void;
  pendingKeys: ReadonlySet<string>;
  openQuestions: readonly GlobalOpenQuestion[];
  emptyMessage: string;
  compact: boolean;
  wide: boolean;
}) {
  const [visibleLimit, setVisibleLimit] = useState(INITIAL_VISIBLE_ACTIVE);
  const [readyLimit, setReadyLimit] = useState(INITIAL_VISIBLE_READY);
  const [archivedLimit, setArchivedLimit] = useState(INITIAL_VISIBLE_ARCHIVED);
  const readyRows = useMemo(() => rows.filter((row) => row.readyToValidate), [rows]);
  const archivableReadyRows = useMemo(
    () => readyRows.filter((row) => row.supportsArchive && Boolean(row.task.id)),
    [readyRows],
  );
  const displayedReady = useMemo(() => readyRows.slice(0, readyLimit), [readyLimit, readyRows]);
  const remainingReady = Math.max(0, readyRows.length - displayedReady.length);

  const activeRows = useMemo(() => rows.filter((row) => !row.readyToValidate), [rows]);
  const displayedActive = useMemo(
    () => activeRows.slice(0, visibleLimit),
    [activeRows, visibleLimit],
  );
  const remainingActive = Math.max(0, activeRows.length - displayedActive.length);

  const displayedArchived = useMemo(
    () => archivedEntries.slice(0, archivedLimit),
    [archivedEntries, archivedLimit],
  );
  const remainingLocalArchived = Math.max(0, archivedEntries.length - displayedArchived.length);

  const handleLoadMore = useCallback(() => setVisibleLimit((prev) => prev + 60), []);
  const handleLoadMoreReady = useCallback(() => setReadyLimit((prev) => prev + 40), []);
  const handleShowMoreArchived = useCallback(() => {
    if (remainingLocalArchived > 0) setArchivedLimit((prev) => prev + 40);
    else onLoadMoreArchived();
  }, [onLoadMoreArchived, remainingLocalArchived]);
  const handleArchiveAll = useCallback(
    () => onArchiveValidatedAll(archivableReadyRows),
    [archivableReadyRows, onArchiveValidatedAll],
  );
  const handleToggleArchived = useCallback(
    () => onToggleArchived(!archivedOpen),
    [archivedOpen, onToggleArchived],
  );
  const handleOpenAllQuestions = useCallback(() => requestGlobalQuestionsModal(), []);

  return (
    <View style={styles.root}>
      {compact ? (
        <CategoryRail
          categories={categories}
          selectedKey={selectedCategory}
          onSelect={onSelectCategory}
          horizontal
        />
      ) : null}

      <View style={styles.columns}>
        {!compact ? (
          <View style={styles.leftRail}>
            <ScrollView showsVerticalScrollIndicator={false}>
              <CategoryRail
                categories={categories}
                selectedKey={selectedCategory}
                onSelect={onSelectCategory}
                horizontal={false}
                embedded
              />
              {stages.length > 0 ? (
                <View style={styles.railSection}>
                  <Text style={styles.railHeading}>SHIP STAGE</Text>
                  {stages.map((item) => (
                    <StageFilterPill
                      key={item.kind}
                      item={item}
                      selected={selectedStage === item.kind}
                      onSelect={onSelectStage}
                    />
                  ))}
                </View>
              ) : null}
              {providers.length > 0 ? (
                <View style={styles.railSection}>
                  <Text style={styles.railHeading}>PROVIDERS</Text>
                  <View style={styles.providerGrid}>
                    {providers.map((item) => (
                      <ProviderFilterPill
                        key={item.key}
                        item={item}
                        selected={selectedProvider === item.key}
                        onSelect={onSelectProvider}
                      />
                    ))}
                  </View>
                </View>
              ) : null}
            </ScrollView>
          </View>
        ) : null}

        <ScrollView style={styles.centerPane} contentContainerStyle={styles.centerContent}>
          {readyRows.length > 0 ? (
            <View style={styles.section} testID="global-tasks-ready-section">
              <View style={styles.sectionHeader}>
                <View style={styles.sectionTitleRow}>
                  <View style={styles.readyDot} />
                  <Text style={styles.sectionHeading}>READY TO VALIDATE ({readyRows.length})</Text>
                </View>
                {archivableReadyRows.length > 0 ? (
                  <Button
                    size="sm"
                    variant="secondary"
                    leftIcon={Archive}
                    disabled={bulkArchiving}
                    onPress={handleArchiveAll}
                    testID="global-tasks-archive-validated"
                  >
                    {`Archive validated (${archivableReadyRows.length})`}
                  </Button>
                ) : null}
              </View>
              {displayedReady.map((row) => (
                <BridgeTaskRow
                  key={row.key}
                  row={row}
                  compact={compact}
                  pending={pendingKeys.has(row.key)}
                  onSelectThread={onSelectThread}
                  onArchiveOne={onArchiveOne}
                />
              ))}
              {remainingReady > 0 ? (
                <Button size="sm" variant="ghost" onPress={handleLoadMoreReady}>
                  {`Show more ready (${remainingReady} remaining)`}
                </Button>
              ) : null}
            </View>
          ) : null}

          <View style={styles.section} testID="global-tasks-active-section">
            <View style={styles.sectionHeader}>
              <Text style={styles.sectionHeadingMuted}>
                {`ACTIVE ENGINEERING & PIPELINE (${activeRows.length})`}
              </Text>
            </View>
            {displayedActive.length === 0 && readyRows.length === 0 ? (
              <View style={styles.emptyState}>
                <Text style={styles.emptyText}>{emptyMessage}</Text>
              </View>
            ) : (
              displayedActive.map((row) => (
                <BridgeTaskRow
                  key={row.key}
                  row={row}
                  compact={compact}
                  pending={pendingKeys.has(row.key)}
                  onSelectThread={onSelectThread}
                  onArchiveOne={onArchiveOne}
                />
              ))
            )}
            {remainingActive > 0 ? (
              <Button size="sm" variant="ghost" onPress={handleLoadMore}>
                {`Show more (${remainingActive} remaining)`}
              </Button>
            ) : null}
          </View>

          <BridgeArchivedSection
            archivedOpen={archivedOpen}
            archivedCount={archivedCount}
            displayedArchived={displayedArchived}
            remainingLocalArchived={remainingLocalArchived}
            archivedLoading={archivedLoading}
            archivedLoadingMore={archivedLoadingMore}
            archivedHasMore={archivedHasMore}
            archivedError={archivedError}
            pendingKeys={pendingKeys}
            onToggle={handleToggleArchived}
            onShowMore={handleShowMoreArchived}
            onRestoreOne={onRestoreOne}
            onSelectThread={onSelectThread}
          />
        </ScrollView>

        {wide ? (
          <View style={styles.questionsDock} testID="global-tasks-questions-dock">
            <View style={styles.dockHeader}>
              <View style={styles.dockTitleRow}>
                <ThemedHelp size={15} uniProps={accentIcon} />
                <Text style={styles.dockTitle}>Global Open Questions</Text>
              </View>
              <Button size="sm" variant="ghost" onPress={handleOpenAllQuestions}>
                {`${openQuestions.length} open`}
              </Button>
            </View>
            <ScrollView
              showsVerticalScrollIndicator={false}
              contentContainerStyle={styles.dockList}
            >
              {openQuestions.length === 0 ? (
                <Text style={styles.emptyText}>No open questions waiting on you.</Text>
              ) : (
                openQuestions
                  .slice(0, 12)
                  .map((item) => (
                    <OpenQuestionDockItem
                      key={item.key}
                      item={item}
                      onJumpThread={onSelectThread}
                    />
                  ))
              )}
            </ScrollView>
          </View>
        ) : null}
      </View>
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  root: { flex: 1, minHeight: 0 },
  columns: { flex: 1, flexDirection: "row", minHeight: 0 },
  leftRail: {
    width: 224,
    borderRightWidth: theme.borderWidth[1],
    borderRightColor: theme.colors.divider,
    paddingBottom: theme.spacing[4],
  },
  railSection: {
    paddingHorizontal: theme.spacing[2],
    paddingTop: theme.spacing[3],
    gap: 2,
  },
  railHeading: {
    fontSize: 10,
    fontWeight: theme.fontWeight.bold,
    color: theme.colors.foregroundExtraMuted,
    letterSpacing: 0.6,
    paddingHorizontal: theme.spacing[2],
    paddingBottom: 4,
  },
  railItem: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    paddingHorizontal: theme.spacing[2],
    paddingVertical: 6,
    borderRadius: theme.borderRadius.md,
  },
  railItemSelected: {
    backgroundColor: theme.colors.accentSubtle,
  },
  railItemLabel: {
    fontSize: theme.fontSize.sm,
    color: theme.colors.foregroundMuted,
    flex: 1,
  },
  railItemLabelSelected: {
    color: theme.colors.accent,
    fontWeight: theme.fontWeight.semibold,
  },
  railCount: {
    fontSize: 11,
    color: theme.colors.foregroundExtraMuted,
    fontVariant: ["tabular-nums"],
  },
  providerGrid: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: 6,
    paddingHorizontal: theme.spacing[1.5],
  },
  providerChip: {
    paddingHorizontal: 8,
    paddingVertical: 4,
    borderRadius: theme.borderRadius.full,
    backgroundColor: theme.colors.surface2,
  },
  providerChipSelected: {
    backgroundColor: theme.colors.accentSubtle,
  },
  providerChipText: {
    fontSize: 11,
    color: theme.colors.foregroundMuted,
  },
  providerChipTextSelected: {
    color: theme.colors.accent,
    fontWeight: theme.fontWeight.semibold,
  },
  centerPane: { flex: 1, minWidth: 0 },
  centerContent: { padding: theme.spacing[3], gap: theme.spacing[4] },
  section: { gap: theme.spacing[1.5] },
  sectionHeader: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    flexWrap: "wrap",
    gap: theme.spacing[2],
    paddingBottom: 4,
  },
  sectionTitleRow: { flexDirection: "row", alignItems: "center", gap: 6, flexShrink: 1 },
  readyDot: {
    width: 7,
    height: 7,
    borderRadius: 4,
    backgroundColor: theme.colors.statusDotSuccess,
  },
  sectionHeading: {
    fontSize: 11,
    fontWeight: theme.fontWeight.bold,
    color: theme.colors.statusSuccess,
    letterSpacing: 0.5,
    flexShrink: 1,
  },
  sectionHeadingMuted: {
    fontSize: 11,
    fontWeight: theme.fontWeight.bold,
    color: theme.colors.foregroundMuted,
    letterSpacing: 0.5,
    flexShrink: 1,
  },
  rowCard: {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    justifyContent: "space-between",
    gap: theme.spacing[2],
    paddingHorizontal: theme.spacing[3],
    paddingVertical: theme.spacing[2],
    borderRadius: theme.borderRadius.md,
    backgroundColor: theme.colors.surface1,
    borderWidth: theme.borderWidth[1],
    borderColor: theme.colors.divider,
  },
  rowCardCompact: {
    flexDirection: "column",
    alignItems: "stretch",
  },
  rowMain: {
    flex: 1,
    flexBasis: 240,
    minWidth: 200,
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[2],
  },
  // Stacked on a phone, a flex basis would set the height instead of the width.
  rowMainCompact: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[2],
  },
  rowStatusCol: { width: 18, alignItems: "center", justifyContent: "center" },
  ringBox: { transform: [{ scale: 0.8 }] },
  rowBody: { flex: 1, minWidth: 0, gap: 2 },
  rowTopLine: { flexDirection: "row", alignItems: "center", gap: 6, flexWrap: "nowrap" },
  rowTopLineCompact: { flexWrap: "wrap" },
  rowTitle: {
    fontSize: theme.fontSize.sm,
    fontWeight: theme.fontWeight.medium,
    color: theme.colors.foreground,
    flexShrink: 1,
  },
  projectPill: {
    paddingHorizontal: 6,
    paddingVertical: 1,
    borderRadius: 4,
    backgroundColor: theme.colors.surface2,
    flexShrink: 0,
  },
  projectPillText: { fontSize: 11, color: theme.colors.foregroundMuted },
  systemPill: {
    paddingHorizontal: 6,
    paddingVertical: 1,
    borderRadius: 4,
    backgroundColor: theme.colors.accentSubtle,
    flexShrink: 0,
  },
  systemPillText: {
    fontSize: 10,
    fontWeight: theme.fontWeight.semibold,
    color: theme.colors.accent,
  },
  hostTrustPill: {
    paddingHorizontal: 6,
    paddingVertical: 1,
    borderRadius: 4,
    backgroundColor: theme.colors.surface2,
    flexShrink: 0,
  },
  hostTrustText: { fontSize: 10, color: theme.colors.foregroundExtraMuted },
  devTrustPill: {
    paddingHorizontal: 6,
    paddingVertical: 1,
    borderRadius: 4,
    backgroundColor: "rgba(245, 158, 11, 0.16)",
    flexShrink: 0,
  },
  devTrustText: {
    fontSize: 10,
    fontWeight: theme.fontWeight.semibold,
    color: theme.colors.statusWarning,
  },
  rowSubLine: { flexDirection: "row", alignItems: "center", gap: 4 },
  threadLabel: { fontSize: 11, color: theme.colors.foregroundExtraMuted, flexShrink: 0 },
  subText: { fontSize: 11, color: theme.colors.foregroundMuted, flexShrink: 1 },
  rowMeta: {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    gap: 6,
    flexShrink: 1,
  },
  rowMetaCompact: {
    flexWrap: "wrap",
    flexShrink: 1,
    paddingLeft: 26,
  },
  archivedErrorText: {
    fontSize: 11,
    color: theme.colors.statusWarning,
    paddingHorizontal: 4,
  },
  validateBtn: {
    width: 28,
    height: 28,
    borderRadius: theme.borderRadius.md,
    alignItems: "center",
    justifyContent: "center",
    backgroundColor: "rgba(34, 197, 94, 0.14)",
  },
  archivedSection: {
    marginTop: theme.spacing[2],
    paddingTop: theme.spacing[2],
    borderTopWidth: theme.borderWidth[1],
    borderTopColor: theme.colors.divider,
    gap: theme.spacing[1.5],
  },
  archivedToggle: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    paddingVertical: 6,
    paddingHorizontal: 4,
    borderRadius: theme.borderRadius.md,
  },
  archivedToggleText: {
    fontSize: theme.fontSize.sm,
    fontWeight: theme.fontWeight.medium,
    color: theme.colors.foregroundMuted,
  },
  archivedLoader: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[2],
    padding: theme.spacing[2],
  },
  archivedRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: theme.spacing[2],
    paddingHorizontal: theme.spacing[2],
    paddingVertical: 6,
    borderRadius: theme.borderRadius.md,
    backgroundColor: theme.colors.surface1,
  },
  archivedMain: { flex: 1, minWidth: 0, gap: 2 },
  archivedText: {
    fontSize: theme.fontSize.sm,
    color: theme.colors.foregroundExtraMuted,
    textDecorationLine: "line-through",
  },
  archivedSub: { fontSize: 11, color: theme.colors.foregroundExtraMuted },
  restoreBtn: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    paddingHorizontal: 8,
    paddingVertical: 4,
    borderRadius: theme.borderRadius.md,
    backgroundColor: theme.colors.surface2,
  },
  restoreText: { fontSize: 11, color: theme.colors.foregroundMuted },
  emptyState: { paddingVertical: theme.spacing[6], alignItems: "center" },
  emptyText: { fontSize: theme.fontSize.sm, color: theme.colors.foregroundMuted },
  questionsDock: {
    width: 320,
    borderLeftWidth: theme.borderWidth[1],
    borderLeftColor: theme.colors.divider,
    backgroundColor: theme.colors.surface1,
  },
  dockHeader: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    paddingHorizontal: theme.spacing[3],
    paddingVertical: theme.spacing[2],
    borderBottomWidth: theme.borderWidth[1],
    borderBottomColor: theme.colors.divider,
  },
  dockTitleRow: { flexDirection: "row", alignItems: "center", gap: 6 },
  dockTitle: {
    fontSize: theme.fontSize.sm,
    fontWeight: theme.fontWeight.semibold,
    color: theme.colors.foreground,
  },
  dockList: { padding: theme.spacing[2], gap: theme.spacing[2] },
  questionCard: {
    padding: theme.spacing[2],
    borderRadius: theme.borderRadius.md,
    backgroundColor: theme.colors.surface2,
    gap: 6,
  },
  questionMeta: { fontSize: 11, color: theme.colors.foregroundExtraMuted },
  questionTitle: {
    fontSize: theme.fontSize.sm,
    fontWeight: theme.fontWeight.semibold,
    color: theme.colors.foreground,
  },
  questionWhy: { fontSize: 11, color: theme.colors.foregroundMuted },
  questionActions: { flexDirection: "row", alignItems: "center", gap: 6, paddingTop: 2 },
}));
