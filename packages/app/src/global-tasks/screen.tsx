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
import { useCallback, useMemo, useState } from "react";
import { Text, View, useWindowDimensions } from "react-native";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import { Button } from "@/components/ui/button";
import { PressHighlight } from "@/components/ui/press-highlight";
import { ScrollView } from "@/components/ui/scroll-view";
import { SegmentedControl, type SegmentedControlOption } from "@/components/ui/segmented-control";
import { EditingTextInput } from "@/components/ui/text-input";
import { useIsCompactFormFactor } from "@/constants/layout";
import { collectGlobalOpenQuestions, collectThreadQuestions } from "@/open-questions/global-model";
import { useSessionStore } from "@/stores/session-store";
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
  return (
    <PressHighlight
      onPress={press}
      style={[styles.projectPill, selected && styles.projectPillSelected]}
      accessibilityRole="button"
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
  readyCount,
  onArchiveValidated,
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
  readyCount: number;
  onArchiveValidated: () => void;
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
            testID="global-tasks-needs-eyes"
          >
            {compact ? String(needsEyesCount) : `Needs my eyes (${needsEyesCount})`}
          </Button>
          <Button
            size="sm"
            variant={sourceScope === "all" ? "secondary" : "ghost"}
            leftIcon={Layers}
            onPress={onToggleSourceScope}
            testID="global-tasks-source-scope"
          >
            {sourceScope === "managed" ? "Managed" : "All sources"}
          </Button>
          <Button
            size="sm"
            variant={showQuotaStrip ? "secondary" : "ghost"}
            leftIcon={Activity}
            onPress={onToggleQuotaStrip}
            testID="global-tasks-quota-toggle"
          >
            {compact ? "" : "Quota"}
          </Button>
          {readyCount > 0 ? (
            <Button
              size="sm"
              variant="secondary"
              leftIcon={Archive}
              onPress={onArchiveValidated}
              testID="global-tasks-header-archive-validated"
            >
              {compact ? String(readyCount) : `Archive validated (${readyCount})`}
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
            style={styles.searchInput}
            testID="global-tasks-search"
          />
        </View>
      </View>
    </View>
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

  const { state, sessions, nowMs, primaryServerId } = useGlobalTasks(sourceScope);
  const { pendingKeys, archiveOne, restoreOne, archiveValidatedBatch } = useGlobalTaskActions();
  const archivedLoader = useArchivedTasksLoader(state.archivedSources);

  const rawSessions = useSessionStore((store) => store.sessions);
  const openQuestions = useMemo(() => {
    const hostInputs = sessions.map((session) => {
      const live = rawSessions[session.serverId];
      return {
        serverId: session.serverId,
        hostLabel: session.hostLabel,
        agents: live?.agents.values() ?? [],
        workspaces: live?.workspaces ?? new Map(),
        pendingArchive: EMPTY_PENDING_ARCHIVE,
      };
    });
    return collectGlobalOpenQuestions(collectThreadQuestions(hostInputs));
  }, [rawSessions, sessions]);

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

  const handleSelectThread = useCallback((serverId: string, agentId: string) => {
    navigateToAgent({ serverId, agentId });
  }, []);
  const toggleSourceScope = useCallback(
    () => setSourceScope((prev) => (prev === "managed" ? "all" : "managed")),
    [],
  );
  const toggleNeedsEyes = useCallback(() => setNeedsEyesOnly((v) => !v), []);
  const toggleQuotaStrip = useCallback(() => setShowQuotaStrip((v) => !v), []);
  const handleArchiveFilteredValidated = useCallback(
    () => archiveValidatedBatch(filteredRows),
    [archiveValidatedBatch, filteredRows],
  );
  const handleExpandArchived = useCallback(() => {
    if (!archivedLoader.loadedOnce && !archivedLoader.loading) {
      void archivedLoader.loadArchived();
    }
  }, [archivedLoader]);
  const handleRestoreOne = useCallback(
    (entry: ArchivedTaskEntry) => restoreOne(entry, archivedLoader.removeEntry),
    [archivedLoader.removeEntry, restoreOne],
  );

  const filteredReadyCount = useMemo(
    () => filteredRows.filter((row) => row.readyToValidate).length,
    [filteredRows],
  );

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
        readyCount={filteredReadyCount}
        onArchiveValidated={handleArchiveFilteredValidated}
        searchQuery={searchQuery}
        onSearchChange={setSearchQuery}
        compact={compact}
      />

      {showQuotaStrip && primaryServerId ? <QuotaNodeStrip serverId={primaryServerId} /> : null}

      {viewMode !== "wallboard" ? (
        <FactoryWireTicker
          events={state.wireEvents}
          onSelectThread={handleSelectThread}
          position="top"
        />
      ) : null}

      <View style={styles.body}>
        {viewMode === "bridge" ? (
          <GlobalTasksBridgeView
            rows={filteredRows}
            categories={state.categories}
            stages={state.stages}
            providers={state.providers}
            selectedCategory={selectedCategory}
            selectedStage={selectedStage}
            selectedProvider={selectedProvider}
            onSelectCategory={setSelectedCategory}
            onSelectStage={setSelectedStage}
            onSelectProvider={setSelectedProvider}
            archivedCount={state.archivedCount}
            archivedEntries={archivedLoader.entries}
            archivedLoading={archivedLoader.loading}
            onExpandArchived={handleExpandArchived}
            onSelectThread={handleSelectThread}
            onArchiveOne={archiveOne}
            onArchiveValidatedAll={archiveValidatedBatch}
            onRestoreOne={handleRestoreOne}
            pendingKeys={pendingKeys}
            openQuestions={openQuestions}
            compact={compact}
            wide={wide}
          />
        ) : null}

        {viewMode === "wallboard" ? (
          <GlobalTasksWallboardView
            rows={filteredRows}
            pendingKeys={pendingKeys}
            onSelectThread={handleSelectThread}
            onArchiveOne={archiveOne}
            onArchiveValidatedAll={archiveValidatedBatch}
          />
        ) : null}

        {viewMode === "gantt" ? (
          <GlobalTasksGanttView
            rows={filteredRows}
            sessions={sessions}
            categories={state.categories}
            selectedCategory={selectedCategory}
            onSelectCategory={setSelectedCategory}
            nowMs={nowMs}
            compact={compact}
            onSelectThread={handleSelectThread}
          />
        ) : null}
      </View>

      {viewMode === "wallboard" ? (
        <FactoryWireTicker
          events={state.wireEvents}
          onSelectThread={handleSelectThread}
          position="bottom"
        />
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  page: {
    flex: 1,
    backgroundColor: theme.colors.surface0,
  },
  header: {
    paddingHorizontal: theme.spacing[3],
    paddingTop: theme.spacing[2],
    paddingBottom: theme.spacing[2],
    gap: theme.spacing[2],
    borderBottomWidth: theme.borderWidth[1],
    borderBottomColor: theme.colors.divider,
    backgroundColor: theme.colors.surface1,
  },
  headerRow: {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    justifyContent: "space-between",
    gap: theme.spacing[2],
  },
  title: {
    fontSize: theme.fontSize.lg,
    fontWeight: theme.fontWeight.semibold,
    color: theme.colors.foreground,
  },
  headerActions: {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    gap: theme.spacing[1.5],
  },
  filterBar: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: theme.spacing[2],
    flexWrap: "wrap",
  },
  projectStrip: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[1.5],
  },
  projectPill: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
    paddingHorizontal: 9,
    paddingVertical: 4,
    borderRadius: theme.borderRadius.full,
    backgroundColor: theme.colors.surface2,
  },
  projectPillSelected: {
    backgroundColor: theme.colors.accentSubtle,
  },
  projectText: {
    fontSize: theme.fontSize.sm,
    color: theme.colors.foregroundMuted,
  },
  projectTextSelected: {
    color: theme.colors.accent,
    fontWeight: theme.fontWeight.semibold,
  },
  systemBadge: {
    fontSize: 9,
    fontWeight: theme.fontWeight.bold,
    color: theme.colors.accent,
    letterSpacing: 0.4,
  },
  projectCount: {
    fontSize: 11,
    color: theme.colors.foregroundExtraMuted,
    fontVariant: ["tabular-nums"],
  },
  searchWrap: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    paddingHorizontal: theme.spacing[2],
    height: 30,
    minWidth: 180,
    borderRadius: theme.borderRadius.md,
    backgroundColor: theme.colors.surface2,
  },
  searchInput: {
    flex: 1,
    fontSize: theme.fontSize.sm,
    color: theme.colors.foreground,
    paddingVertical: 0,
  },
  body: {
    flex: 1,
    minHeight: 0,
  },
}));
