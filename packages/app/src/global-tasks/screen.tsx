import {
  Activity,
  Archive,
  Eye,
  GanttChart,
  Layers,
  LayoutGrid,
  ListChecks,
  Search,
} from "lucide-react-native";
import { useCallback, useEffect, useMemo, useState } from "react";
import { ActivityIndicator, Text, View, useWindowDimensions } from "react-native";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import { AdaptiveModalSheet } from "@/components/adaptive-modal-sheet";
import { Button } from "@/components/ui/button";
import { PressHighlight } from "@/components/ui/press-highlight";
import { ScrollView } from "@/components/ui/scroll-view";
import { SegmentedControl, type SegmentedControlOption } from "@/components/ui/segmented-control";
import { EditingTextInput } from "@/components/ui/text-input";
import { useIsCompactFormFactor } from "@/constants/layout";
import { collectGlobalOpenQuestions, collectThreadQuestions } from "@/open-questions/global-model";
import type { Theme } from "@/styles/theme";
import { CATEGORY_ALL_KEY, type TaskStageKind } from "@/task-checklist/monitor-model";
import { QuotaNodeStrip } from "@/task-checklist/quota-node-strip";
import { navigateToAgent } from "@/utils/navigate-to-agent";
import { GlobalTasksBridgeView } from "./bridge-view";
import { FactoryWireTicker } from "./factory-wire-ticker";
import { GlobalTasksGanttView } from "./gantt-view";
import {
  GLOBAL_ALL_KEY,
  filterGlobalTaskRows,
  type GlobalProjectSummary,
  type GlobalTaskRow,
  type GlobalTaskSourceScope,
  type GlobalTaskViewMode,
} from "./model";
import {
  useArchivedTasksLoader,
  useGlobalTaskActions,
  useGlobalTasks,
  type ArchivedTaskEntry,
} from "./use-global-tasks";
import { GlobalTasksWallboardView } from "./wallboard-view";

const ThemedSearch = withUnistyles(Search);
const ThemedTextInput = withUnistyles(EditingTextInput, (theme: Theme) => ({
  placeholderTextColor: theme.colors.foregroundExtraMuted,
  selectionColor: theme.colors.accent,
}));
const mutedIcon = (theme: Theme) => ({ color: theme.colors.foregroundMuted });
const EMPTY_PENDING_ARCHIVE: ReadonlySet<string> = new Set();

const VIEW_OPTIONS: SegmentedControlOption<GlobalTaskViewMode>[] = [
  {
    value: "bridge",
    label: "Bridge",
    icon: ({ color, size }) => <ListChecks color={color} size={size} />,
    testID: "global-tasks-mode-bridge",
  },
  {
    value: "wallboard",
    label: "Wallboard",
    icon: ({ color, size }) => <LayoutGrid color={color} size={size} />,
    testID: "global-tasks-mode-wallboard",
  },
  {
    value: "gantt",
    label: "Gantt",
    icon: ({ color, size }) => <GanttChart color={color} size={size} />,
    testID: "global-tasks-mode-gantt",
  },
];

function ProjectPill({
  projectKey,
  label,
  count,
  selected,
  isSystem,
  onSelect,
}: {
  projectKey: string;
  label: string;
  count: number;
  selected: boolean;
  isSystem?: boolean;
  onSelect: (key: string) => void;
}) {
  const press = useCallback(() => onSelect(projectKey), [onSelect, projectKey]);
  const a11yState = useMemo(() => ({ selected }), [selected]);
  return (
    <PressHighlight
      onPress={press}
      style={[styles.projectPill, selected && styles.projectPillSelected]}
      accessibilityRole="button"
      accessibilityLabel={`${label} (${count})`}
      accessibilityState={a11yState}
      testID={`global-tasks-project-${projectKey}`}
    >
      <Text style={[styles.projectText, selected && styles.projectTextSelected]} numberOfLines={1}>
        {label}
      </Text>
      {isSystem ? <Text style={styles.systemBadge}>SYS</Text> : null}
      <Text style={[styles.projectCount, selected && styles.projectTextSelected]}>{count}</Text>
    </PressHighlight>
  );
}

function GlobalTasksTopBar({
  totalCount,
  projects,
  selectedProject,
  onSelectProject,
  viewMode,
  onViewModeChange,
  sourceScope,
  onToggleSourceScope,
  needsEyesOnly,
  needsEyesCount,
  onToggleNeedsEyes,
  showQuotaStrip,
  onToggleQuotaStrip,
  archivableReadyCount,
  bulkArchiving,
  onRequestArchiveValidated,
  searchQuery,
  onSearchChange,
  compact,
}: {
  totalCount: number;
  projects: readonly GlobalProjectSummary[];
  selectedProject: string;
  onSelectProject: (key: string) => void;
  viewMode: GlobalTaskViewMode;
  onViewModeChange: (mode: GlobalTaskViewMode) => void;
  sourceScope: GlobalTaskSourceScope;
  onToggleSourceScope: () => void;
  needsEyesOnly: boolean;
  needsEyesCount: number;
  onToggleNeedsEyes: () => void;
  showQuotaStrip: boolean;
  onToggleQuotaStrip: () => void;
  archivableReadyCount: number;
  bulkArchiving: boolean;
  onRequestArchiveValidated: () => void;
  searchQuery: string;
  onSearchChange: (value: string) => void;
  compact: boolean;
}) {
  return (
    <View style={styles.header}>
      <View style={styles.headerRow}>
        <Text style={styles.title}>Global Tasks</Text>
        <SegmentedControl
          size="sm"
          hideLabels={compact}
          options={VIEW_OPTIONS}
          value={viewMode}
          onValueChange={onViewModeChange}
          testID="global-tasks-view-mode"
          accessibilityLabel="Global tasks view mode"
        />
        <View style={styles.headerActions}>
          <Button
            size="sm"
            variant={needsEyesOnly ? "secondary" : "ghost"}
            leftIcon={Eye}
            onPress={onToggleNeedsEyes}
            accessibilityLabel={`Needs my eyes (${needsEyesCount})`}
            testID="global-tasks-needs-eyes"
          >
            {compact ? String(needsEyesCount) : `Needs my eyes (${needsEyesCount})`}
          </Button>
          <Button
            size="sm"
            variant={sourceScope === "all" ? "secondary" : "ghost"}
            leftIcon={Layers}
            onPress={onToggleSourceScope}
            accessibilityLabel={
              sourceScope === "managed" ? "Task source: Managed" : "Task source: All sources"
            }
            testID="global-tasks-source-scope"
          >
            {sourceScope === "managed" ? "Managed" : "All sources"}
          </Button>
          <Button
            size="sm"
            variant={showQuotaStrip ? "secondary" : "ghost"}
            leftIcon={Activity}
            onPress={onToggleQuotaStrip}
            accessibilityLabel={showQuotaStrip ? "Hide quota and nodes" : "Show quota and nodes"}
            testID="global-tasks-quota-toggle"
          >
            {compact ? undefined : "Quota"}
          </Button>
          {archivableReadyCount > 0 ? (
            <Button
              size="sm"
              variant="secondary"
              leftIcon={Archive}
              disabled={bulkArchiving}
              onPress={onRequestArchiveValidated}
              accessibilityLabel={`Archive validated tasks (${archivableReadyCount})`}
              testID="global-tasks-header-archive-validated"
            >
              {compact
                ? String(archivableReadyCount)
                : `Archive validated (${archivableReadyCount})`}
            </Button>
          ) : null}
        </View>
      </View>

      <View style={styles.filterBar}>
        <ScrollView
          horizontal
          showsHorizontalScrollIndicator={false}
          contentContainerStyle={styles.projectStrip}
        >
          <ProjectPill
            projectKey={GLOBAL_ALL_KEY}
            label="All"
            count={totalCount}
            selected={selectedProject === GLOBAL_ALL_KEY}
            onSelect={onSelectProject}
          />
          {projects.map((project) => (
            <ProjectPill
              key={project.key}
              projectKey={project.key}
              label={project.label}
              count={project.count}
              selected={selectedProject === project.key}
              isSystem={project.isSystemManaged}
              onSelect={onSelectProject}
            />
          ))}
        </ScrollView>
        <View style={styles.searchWrap}>
          <ThemedSearch size={13} uniProps={mutedIcon} />
          <ThemedTextInput
            initialValue={searchQuery}
            onChangeText={onSearchChange}
            placeholder="Filter tasks..."
            accessibilityLabel="Filter tasks"
            style={styles.searchInput}
            testID="global-tasks-search"
          />
        </View>
      </View>
    </View>
  );
}

function resolveEmptyStateMessage(hostsCount: number, isLoading: boolean, rowCount: number) {
  if (hostsCount === 0) return "No host connected. Connect a Vorteo Host to view live tasks.";
  if (isLoading && rowCount === 0) return "Loading tasks from connected hosts…";
  return "No tasks match the current filters.";
}

function BulkArchiveConfirmModal({
  count,
  bulkArchiving,
  onCancel,
  onConfirm,
}: {
  count: number;
  bulkArchiving: boolean;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  const plural = count === 1 ? "" : "s";
  const header = useMemo(
    () => ({ title: `Archive ${count} validated task${plural}?` }),
    [count, plural],
  );
  return (
    <AdaptiveModalSheet
      visible={count > 0}
      onClose={onCancel}
      header={header}
      desktopMaxWidth={440}
      testID="global-tasks-archive-confirm-modal"
    >
      <View style={styles.confirmBody}>
        <Text style={styles.confirmCopy}>
          {`Moves ${count} completed task${plural} into the collapsed Archived section. You can restore them anytime.`}
        </Text>
        <View style={styles.confirmActions}>
          <Button size="sm" variant="ghost" onPress={onCancel}>
            Cancel
          </Button>
          <Button
            size="sm"
            variant="secondary"
            leftIcon={Archive}
            disabled={bulkArchiving}
            onPress={onConfirm}
            testID="global-tasks-archive-confirm-submit"
          >
            Archive validated
          </Button>
        </View>
      </View>
    </AdaptiveModalSheet>
  );
}

function GlobalTasksBodyContent({
  showEmptyShell,
  hostsCount,
  isLoading,
  emptyStateMessage,
  viewMode,
  filteredRows,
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
  filteredArchivedCount,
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
  sessions,
  nowMs,
  compact,
  wide,
}: {
  showEmptyShell: boolean;
  hostsCount: number;
  isLoading: boolean;
  emptyStateMessage: string;
  viewMode: GlobalTaskViewMode;
  filteredRows: readonly GlobalTaskRow[];
  categories: ReturnType<typeof useGlobalTasks>["state"]["categories"];
  stages: ReturnType<typeof useGlobalTasks>["state"]["stages"];
  providers: ReturnType<typeof useGlobalTasks>["state"]["providers"];
  selectedCategory: string;
  selectedStage: TaskStageKind | "all";
  selectedProvider: string;
  onSelectCategory: (key: string) => void;
  onSelectStage: (kind: TaskStageKind | "all") => void;
  onSelectProvider: (key: string) => void;
  archivedOpen: boolean;
  filteredArchivedCount: number;
  archivedEntries: readonly ArchivedTaskEntry[];
  archivedLoading: boolean;
  archivedLoadingMore: boolean;
  archivedHasMore: boolean;
  archivedError: string | null;
  onToggleArchived: (open: boolean) => void;
  onLoadMoreArchived: () => void;
  onSelectThread: (serverId: string, agentId: string) => void;
  onArchiveOne: (row: GlobalTaskRow) => void;
  onArchiveValidatedAll: (rows: readonly GlobalTaskRow[]) => void;
  bulkArchiving: boolean;
  onRestoreOne: (entry: ArchivedTaskEntry) => void;
  pendingKeys: ReadonlySet<string>;
  openQuestions: ReturnType<typeof collectGlobalOpenQuestions>;
  sessions: ReturnType<typeof useGlobalTasks>["sessions"];
  nowMs: number;
  compact: boolean;
  wide: boolean;
}) {
  if (showEmptyShell) {
    return (
      <View
        style={styles.fullEmptyState}
        testID={hostsCount === 0 ? "global-tasks-no-host" : "global-tasks-loading"}
      >
        {isLoading && hostsCount > 0 ? <ActivityIndicator size="small" /> : null}
        <Text style={styles.fullEmptyText}>{emptyStateMessage}</Text>
      </View>
    );
  }
  if (viewMode === "bridge") {
    return (
      <GlobalTasksBridgeView
        rows={filteredRows}
        categories={categories}
        stages={stages}
        providers={providers}
        selectedCategory={selectedCategory}
        selectedStage={selectedStage}
        selectedProvider={selectedProvider}
        onSelectCategory={onSelectCategory}
        onSelectStage={onSelectStage}
        onSelectProvider={onSelectProvider}
        archivedOpen={archivedOpen}
        archivedCount={filteredArchivedCount}
        archivedEntries={archivedEntries}
        archivedLoading={archivedLoading}
        archivedLoadingMore={archivedLoadingMore}
        archivedHasMore={archivedHasMore}
        archivedError={archivedError}
        onToggleArchived={onToggleArchived}
        onLoadMoreArchived={onLoadMoreArchived}
        onSelectThread={onSelectThread}
        onArchiveOne={onArchiveOne}
        onArchiveValidatedAll={onArchiveValidatedAll}
        bulkArchiving={bulkArchiving}
        onRestoreOne={onRestoreOne}
        pendingKeys={pendingKeys}
        openQuestions={openQuestions}
        emptyMessage={emptyStateMessage}
        compact={compact}
        wide={wide}
      />
    );
  }
  if (viewMode === "wallboard") {
    return (
      <GlobalTasksWallboardView
        rows={filteredRows}
        pendingKeys={pendingKeys}
        bulkArchiving={bulkArchiving}
        onSelectThread={onSelectThread}
        onArchiveOne={onArchiveOne}
        onArchiveValidatedAll={onArchiveValidatedAll}
      />
    );
  }
  return (
    <GlobalTasksGanttView
      rows={filteredRows}
      sessions={sessions}
      categories={categories}
      selectedCategory={selectedCategory}
      onSelectCategory={onSelectCategory}
      nowMs={nowMs}
      compact={compact}
      onSelectThread={onSelectThread}
    />
  );
}

/**
 * Unified `/tasks` Global Tasks Command View offering Bridge, Wallboard, and Gantt modes
 * over one multi-host `GlobalTaskRow[]` store with live Factory Wire and Global Open Questions.
 */
export function GlobalTasksScreen() {
  const compact = useIsCompactFormFactor();
  const { width } = useWindowDimensions();
  const wide = width >= 1220;

  const [viewMode, setViewMode] = useState<GlobalTaskViewMode>("bridge");
  // Guard 2: default to managed (`source: "vorteo"`) coordinator tasks.
  const [sourceScope, setSourceScope] = useState<GlobalTaskSourceScope>("managed");
  const [selectedProject, setSelectedProject] = useState<string>(GLOBAL_ALL_KEY);
  const [selectedCategory, setSelectedCategory] = useState<string>(CATEGORY_ALL_KEY);
  const [selectedStage, setSelectedStage] = useState<TaskStageKind | "all">("all");
  const [selectedProvider, setSelectedProvider] = useState<string>(GLOBAL_ALL_KEY);
  const [needsEyesOnly, setNeedsEyesOnly] = useState(false);
  const [showQuotaStrip, setShowQuotaStrip] = useState(true);
  const [searchQuery, setSearchQuery] = useState("");
  const [archivedOpen, setArchivedOpen] = useState(false);
  const [pendingBulkRows, setPendingBulkRows] = useState<readonly GlobalTaskRow[] | null>(null);

  const { state, sessions, nowMs, primaryServerId, hostsCount, isLoading } =
    useGlobalTasks(sourceScope);
  const { pendingKeys, bulkArchiving, archiveOne, restoreOne, archiveValidatedBatch } =
    useGlobalTaskActions();

  // Filter archived sources & count by the selected project so Bridge matches active filters.
  const filteredArchivedSources = useMemo(
    () =>
      selectedProject === GLOBAL_ALL_KEY
        ? state.archivedSources
        : state.archivedSources.filter((src) => src.projectKey === selectedProject),
    [selectedProject, state.archivedSources],
  );
  const filteredArchivedCount = useMemo(
    () => filteredArchivedSources.reduce((sum, src) => sum + src.archivedCount, 0),
    [filteredArchivedSources],
  );
  const {
    entries: archivedEntries,
    loading: archivedLoading,
    loadingMore: archivedLoadingMore,
    hasMore: archivedHasMore,
    errorSummary: archivedError,
    sourcesSignature: archivedSignature,
    loadArchived,
    loadMoreArchived,
    removeEntry: removeArchivedEntry,
  } = useArchivedTasksLoader(filteredArchivedSources);

  // Refresh archived tasks whenever the accordion is open and the underlying counts change.
  useEffect(() => {
    if (!archivedOpen) return;
    void archivedSignature;
    void loadArchived();
  }, [archivedOpen, archivedSignature, loadArchived]);

  // Derived from the same reference-stable session slices so streaming text never triggers updates.
  const openQuestions = useMemo(() => {
    const hostInputs = sessions.map((session) => ({
      serverId: session.serverId,
      hostLabel: session.hostLabel,
      agents: session.agents.values(),
      workspaces: session.workspaces as ReadonlyMap<
        string,
        Pick<
          import("@/stores/session-store").WorkspaceDescriptor,
          "name" | "title" | "projectDisplayName" | "projectCustomName"
        >
      >,
      pendingArchive: EMPTY_PENDING_ARCHIVE,
    }));
    return collectGlobalOpenQuestions(collectThreadQuestions(hostInputs));
  }, [sessions]);

  const filteredRows = useMemo(
    () =>
      filterGlobalTaskRows(state.rows, {
        sourceScope,
        projectKey: selectedProject,
        categoryKey: selectedCategory,
        stageKind: selectedStage,
        providerKey: selectedProvider,
        needsEyesOnly,
        searchQuery,
      }),
    [
      needsEyesOnly,
      searchQuery,
      selectedCategory,
      selectedProject,
      selectedProvider,
      selectedStage,
      sourceScope,
      state.rows,
    ],
  );

  const archivableReadyRows = useMemo(
    () =>
      filteredRows.filter(
        (row) => row.readyToValidate && row.supportsArchive && Boolean(row.task.id),
      ),
    [filteredRows],
  );

  const handleSelectThread = useCallback((serverId: string, agentId: string) => {
    navigateToAgent({ serverId, agentId });
  }, []);
  const toggleSourceScope = useCallback(
    () => setSourceScope((prev) => (prev === "managed" ? "all" : "managed")),
    [],
  );
  const toggleNeedsEyes = useCallback(() => setNeedsEyesOnly((v) => !v), []);
  const toggleQuotaStrip = useCallback(() => setShowQuotaStrip((v) => !v), []);
  const handleRequestArchiveRows = useCallback((rowsToArchive: readonly GlobalTaskRow[]) => {
    const eligible = rowsToArchive.filter(
      (row) => row.readyToValidate && row.supportsArchive && Boolean(row.task.id),
    );
    if (eligible.length > 0) setPendingBulkRows(eligible);
  }, []);
  const handleRequestHeaderArchive = useCallback(
    () => handleRequestArchiveRows(archivableReadyRows),
    [archivableReadyRows, handleRequestArchiveRows],
  );
  const handleCancelBulkArchive = useCallback(() => setPendingBulkRows(null), []);
  const handleConfirmBulkArchive = useCallback(() => {
    const target = pendingBulkRows;
    setPendingBulkRows(null);
    if (target && target.length > 0) {
      void archiveValidatedBatch(target);
    }
  }, [archiveValidatedBatch, pendingBulkRows]);
  const handleRestoreOne = useCallback(
    (entry: ArchivedTaskEntry) => restoreOne(entry, removeArchivedEntry),
    [removeArchivedEntry, restoreOne],
  );

  const emptyStateMessage = resolveEmptyStateMessage(hostsCount, isLoading, state.rows.length);
  const showEmptyShell = hostsCount === 0 || (isLoading && state.rows.length === 0);
  const showTopWire = viewMode !== "wallboard" && state.wireEvents.length > 0;
  const showBottomWire = viewMode === "wallboard" && state.wireEvents.length > 0;

  return (
    <View style={styles.page} testID="global-tasks-screen">
      <GlobalTasksTopBar
        totalCount={state.rows.length}
        projects={state.projects}
        selectedProject={selectedProject}
        onSelectProject={setSelectedProject}
        viewMode={viewMode}
        onViewModeChange={setViewMode}
        sourceScope={sourceScope}
        onToggleSourceScope={toggleSourceScope}
        needsEyesOnly={needsEyesOnly}
        needsEyesCount={state.needsEyesCount}
        onToggleNeedsEyes={toggleNeedsEyes}
        showQuotaStrip={showQuotaStrip}
        onToggleQuotaStrip={toggleQuotaStrip}
        archivableReadyCount={archivableReadyRows.length}
        bulkArchiving={bulkArchiving}
        onRequestArchiveValidated={handleRequestHeaderArchive}
        searchQuery={searchQuery}
        onSearchChange={setSearchQuery}
        compact={compact}
      />

      {showQuotaStrip && primaryServerId ? <QuotaNodeStrip serverId={primaryServerId} /> : null}

      {showTopWire ? (
        <FactoryWireTicker
          events={state.wireEvents}
          onSelectThread={handleSelectThread}
          position="top"
        />
      ) : null}

      <View style={styles.body}>
        <GlobalTasksBodyContent
          showEmptyShell={showEmptyShell}
          hostsCount={hostsCount}
          isLoading={isLoading}
          emptyStateMessage={emptyStateMessage}
          viewMode={viewMode}
          filteredRows={filteredRows}
          categories={state.categories}
          stages={state.stages}
          providers={state.providers}
          selectedCategory={selectedCategory}
          selectedStage={selectedStage}
          selectedProvider={selectedProvider}
          onSelectCategory={setSelectedCategory}
          onSelectStage={setSelectedStage}
          onSelectProvider={setSelectedProvider}
          archivedOpen={archivedOpen}
          filteredArchivedCount={filteredArchivedCount}
          archivedEntries={archivedEntries}
          archivedLoading={archivedLoading}
          archivedLoadingMore={archivedLoadingMore}
          archivedHasMore={archivedHasMore}
          archivedError={archivedError}
          onToggleArchived={setArchivedOpen}
          onLoadMoreArchived={loadMoreArchived}
          onSelectThread={handleSelectThread}
          onArchiveOne={archiveOne}
          onArchiveValidatedAll={handleRequestArchiveRows}
          bulkArchiving={bulkArchiving}
          onRestoreOne={handleRestoreOne}
          pendingKeys={pendingKeys}
          openQuestions={openQuestions}
          sessions={sessions}
          nowMs={nowMs}
          compact={compact}
          wide={wide}
        />
      </View>

      {showBottomWire ? (
        <FactoryWireTicker
          events={state.wireEvents}
          onSelectThread={handleSelectThread}
          position="bottom"
        />
      ) : null}

      <BulkArchiveConfirmModal
        count={pendingBulkRows?.length ?? 0}
        bulkArchiving={bulkArchiving}
        onCancel={handleCancelBulkArchive}
        onConfirm={handleConfirmBulkArchive}
      />
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  page: {
    flex: 1,
    minHeight: 0,
    backgroundColor: theme.colors.surface0,
  },
  header: {
    paddingHorizontal: theme.spacing[3],
    paddingTop: theme.spacing[3],
    paddingBottom: theme.spacing[2],
    gap: theme.spacing[2],
    borderBottomWidth: theme.borderWidth[1],
    borderBottomColor: theme.colors.divider,
    backgroundColor: theme.colors.surface1,
  },
  headerRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    flexWrap: "wrap",
    gap: theme.spacing[2],
  },
  title: {
    fontSize: theme.fontSize.lg,
    fontWeight: theme.fontWeight.bold,
    color: theme.colors.foreground,
  },
  headerActions: {
    flexDirection: "row",
    alignItems: "center",
    flexWrap: "wrap",
    gap: theme.spacing[1.5],
  },
  filterBar: {
    flexDirection: "row",
    alignItems: "center",
    flexWrap: "wrap",
    gap: theme.spacing[2],
  },
  projectStrip: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
  },
  projectPill: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
    paddingHorizontal: 10,
    paddingVertical: 5,
    borderRadius: theme.borderRadius.full,
    backgroundColor: theme.colors.surface2,
  },
  projectPillSelected: {
    backgroundColor: theme.colors.accentSubtle,
  },
  projectText: {
    fontSize: 12,
    color: theme.colors.foregroundMuted,
    maxWidth: 160,
  },
  projectTextSelected: {
    color: theme.colors.accent,
    fontWeight: theme.fontWeight.semibold,
  },
  projectCount: {
    fontSize: 11,
    color: theme.colors.foregroundExtraMuted,
    fontVariant: ["tabular-nums"],
  },
  systemBadge: {
    fontSize: 9,
    fontWeight: theme.fontWeight.bold,
    color: theme.colors.accent,
  },
  searchWrap: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    paddingHorizontal: 10,
    paddingVertical: 5,
    borderRadius: theme.borderRadius.md,
    backgroundColor: theme.colors.surface2,
    minWidth: 160,
    flexShrink: 1,
    maxWidth: "100%",
  },
  searchInput: {
    flex: 1,
    minWidth: 0,
    fontSize: 12,
    color: theme.colors.foreground,
    paddingVertical: 0,
  },
  body: {
    flex: 1,
    minHeight: 0,
  },
  fullEmptyState: {
    flex: 1,
    alignItems: "center",
    justifyContent: "center",
    gap: theme.spacing[2],
    padding: theme.spacing[6],
  },
  fullEmptyText: {
    fontSize: theme.fontSize.sm,
    color: theme.colors.foregroundMuted,
    textAlign: "center",
  },
  confirmBody: {
    padding: theme.spacing[4],
    gap: theme.spacing[4],
  },
  confirmCopy: {
    fontSize: theme.fontSize.sm,
    color: theme.colors.foregroundMuted,
    lineHeight: 20,
  },
  confirmActions: {
    flexDirection: "row",
    justifyContent: "flex-end",
    gap: theme.spacing[2],
  },
}));
