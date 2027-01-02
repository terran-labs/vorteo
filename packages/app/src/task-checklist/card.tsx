import { TaskCardRow, TaskCardRowAction, TaskCardRowIcon } from "@/agent-stream/task-card-row";
import { TruncatedText } from "@/components/ui/truncated-text";
import { useCardDisclosure } from "@/agent-stream/use-card-disclosure";
import { CardDisclosure } from "@/agent-stream/card-disclosure";
import { useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { StyleSheet as RNStyleSheet, Text, View, type LayoutChangeEvent } from "react-native";
import {
  Activity,
  Archive,
  BrushCleaning,
  Check,
  CheckCheck,
  ChevronDown,
  ChevronRight,
  Circle,
  CircleAlert,
  Columns3,
  Eye,
  GanttChart,
  Layers,
  List,
  Pencil,
  Plus,
  RotateCcw,
} from "lucide-react-native";
import { useMutation } from "@tanstack/react-query";
import { useShallow } from "zustand/shallow";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import type { AgentTaskItem } from "@getpaseo/protocol/agent-types";
import type { ChecklistMutation } from "@getpaseo/protocol/task-checklist";
import { useSessionStore } from "@/stores/session-store";
import { useHostRuntimeClient, useHostRuntimeIsConnected } from "@/runtime/host-runtime";
import { useVortonTouch } from "@/vorton-touch";
import { useReportActionError } from "@/hooks/use-action-error";
import { useToast } from "@/contexts/toast-context";
import { isNative } from "@/constants/platform";
import { useIsCompactFormFactor } from "@/constants/layout";
import { LIST_ROW_ACTION_SIZE, LIST_ROW_TOUCH_ACTION_SIZE } from "@/styles/list-row-metrics";
import { StatusRing } from "@/components/status-ring";
import type { Theme } from "@/styles/theme";
import { ReviewTaskBadge } from "@/task-checklist/review-badge";
import { BlockedTaskBadge } from "@/task-checklist/blocked-badge";
import { Button } from "@/components/ui/button";
import { CountBadge } from "@/components/ui/count-badge";
import { SegmentedControl, type SegmentedControlOption } from "@/components/ui/segmented-control";
import { DraggableList, type DraggableRenderItemInfo } from "@/components/draggable-list";
import { ListDragRow } from "@/components/list-drag-handle";
import { QueueDragScrollContext } from "@/message-queue/drag-scroll";
import { AgentTaskList } from "@/composer/task-list";
import {
  TaskCard,
  TaskCardHeader,
  TaskCardAction,
  TaskCardActions,
} from "@/agent-stream/task-card";
import { taskCardStyles } from "@/agent-stream/task-card-styles";
import { ChecklistProgressFlower } from "./progress-flower";
import {
  taskProgressDescription,
  taskProgressLabel,
  taskProgressSummary,
} from "./task-progress-summary";
import { checklistProgress } from "./progress";
import { canClearTask, clearCompletedTasks } from "./clear-completed";
import { confirmDialog } from "@/utils/confirm-dialog";
import { ChecklistEditor } from "./editor";
import { arrangeChecklist, stepsAwaitingAnswers } from "./plan-order";
import { PressHighlight } from "@/components/ui/press-highlight";
import { hoverStyle } from "@/styles/hover";
import {
  CATEGORY_ALL_KEY,
  computeTaskTiming,
  countNeedsOwnerEyes,
  deriveTaskStage,
  evaluateTaskTelemetry,
  extractLinkedAgentId,
  extractTaskLinks,
  filterTasksByCategory,
  groupActiveTasksByCategory,
  groupCompletedHistory,
  isArchivedTask,
  isReadyToValidateTask,
  needsOwnerEyes,
  summarizeTaskCategories,
  type CategoryTaskGroup,
  type LinkedAgentSnapshot,
} from "./monitor-model";
import { useElapsedClock, useLinkedTaskAgents } from "./use-linked-telemetry";
import { TaskLinkedAgentChip, TaskStagePill, TaskTimingBadge } from "./row-telemetry";
import { QuotaNodeStrip } from "./quota-node-strip";
import { ChecklistWaterfall } from "./waterfall-view";
import { CategoryRail } from "./category-rail";
import { TaskLinksMedia } from "./task-links-media";
import { InlineFactoryActions } from "./row-actions";
import { ChecklistPipelineView } from "./pipeline-view";

interface ChecklistCardProps {
  serverId: string;
  agentId: string;
  tasks: AgentTaskItem[] | undefined;
}
type EditorState = { open: false } | { open: true; task: AgentTaskItem | null };
type MonitorViewMode = "list" | "waterfall" | "pipeline";

const EMPTY_TASKS: AgentTaskItem[] = [];
const TASK_STATUS_ICON_SIZE = 12;
const CATEGORY_RAIL_MIN_CARD_WIDTH = 480;
const compactRingSheet = RNStyleSheet.create({ ring: { transform: [{ scale: 0.8 }] } });
const TASK_RUNNING_ICON = (
  <View style={compactRingSheet.ring}>
    <StatusRing variant="task" />
  </View>
);
const COMPACT_COLUMN_DATA = { vortonRowHandle: "true" };
type StatusGlyph = typeof Circle;
const sizedGlyph = (Glyph: StatusGlyph) => (color: string) => (
  <Glyph color={color} size={TASK_STATUS_ICON_SIZE} />
);
const CHECK_ICON = sizedGlyph(Check);
const BLOCKED_ICON = sizedGlyph(CircleAlert);
const REVIEW_ICON = sizedGlyph(Eye);
const PENDING_ICON = sizedGlyph(Circle);
const ThemedCheck = withUnistyles(Check);
const ThemedCircle = withUnistyles(Circle);
const ThemedCircleAlert = withUnistyles(CircleAlert);
const ThemedEye = withUnistyles(Eye);
const ThemedChevronDown = withUnistyles(ChevronDown);
const ThemedChevronRight = withUnistyles(ChevronRight);
const mutedIconMapping = (theme: Theme) => ({ color: theme.colors.foregroundMuted });

const VIEW_MODE_OPTIONS: SegmentedControlOption<MonitorViewMode>[] = [
  {
    value: "list",
    label: "List",
    icon: ({ color, size }) => <List color={color} size={size} />,
    testID: "checklist-view-list",
  },
  {
    value: "waterfall",
    label: "Waterfall",
    icon: ({ color, size }) => <GanttChart color={color} size={size} />,
    testID: "checklist-view-waterfall",
  },
  {
    value: "pipeline",
    label: "Pipeline",
    icon: ({ color, size }) => <Columns3 color={color} size={size} />,
    testID: "checklist-view-pipeline",
  },
];

function inactiveTaskIcon(status: AgentTaskItem["status"]) {
  if (status === "blocked") return BLOCKED_ICON;
  if (status === "review") return REVIEW_ICON;
  return PENDING_ICON;
}
const taskKey = (task: AgentTaskItem, index: number) =>
  `${task.source ?? "provider"}:${task.id ?? index}`;

function canArchiveCompletedTask(task: AgentTaskItem): boolean {
  return canClearTask(task) && !isArchivedTask(task);
}

function needsEyesButtonLabel(compact: boolean, count: number): string {
  if (compact) return count > 0 ? String(count) : "";
  return count > 0 ? `Needs my eyes (${count})` : "Needs my eyes";
}

function MonitorToolbar({
  viewMode,
  onViewModeChange,
  compact,
  needsEyesOnly,
  needsEyesCount,
  onToggleNeedsEyes,
  showInnerGroupToggle,
  groupCategoriesInAll,
  onToggleGroupCategories,
  showTelemetryStrip,
  onToggleTelemetryStrip,
}: {
  viewMode: MonitorViewMode;
  onViewModeChange: (value: MonitorViewMode) => void;
  compact: boolean;
  needsEyesOnly: boolean;
  needsEyesCount: number;
  onToggleNeedsEyes: () => void;
  showInnerGroupToggle: boolean;
  groupCategoriesInAll: boolean;
  onToggleGroupCategories: () => void;
  showTelemetryStrip: boolean;
  onToggleTelemetryStrip: () => void;
}) {
  return (
    <View style={styles.monitorBar} testID="checklist-monitor-bar">
      <SegmentedControl
        size="sm"
        hideLabels={compact}
        options={VIEW_MODE_OPTIONS}
        value={viewMode}
        onValueChange={onViewModeChange}
        testID="checklist-view-mode"
        accessibilityLabel="Checklist view mode"
      />
      <View style={styles.monitorControls}>
        <Button
          size="sm"
          variant={needsEyesOnly ? "secondary" : "ghost"}
          onPress={onToggleNeedsEyes}
          leftIcon={Eye}
          testID="checklist-needs-my-eyes"
          accessibilityLabel={`Needs my eyes filter (${needsEyesCount})`}
        >
          {needsEyesButtonLabel(compact, needsEyesCount)}
        </Button>
        {showInnerGroupToggle ? (
          <Button
            size="sm"
            variant={groupCategoriesInAll ? "secondary" : "ghost"}
            onPress={onToggleGroupCategories}
            leftIcon={Layers}
            testID="checklist-group-categories"
            accessibilityLabel={
              groupCategoriesInAll ? "Show flat task list" : "Group tasks into category accordions"
            }
          >
            {compact ? "" : "Group"}
          </Button>
        ) : null}
        <Button
          size="sm"
          variant={showTelemetryStrip ? "secondary" : "ghost"}
          onPress={onToggleTelemetryStrip}
          leftIcon={Activity}
          testID="checklist-telemetry-toggle"
          accessibilityLabel={
            showTelemetryStrip
              ? "Hide account quota and node load strip"
              : "Show account quota and node load strip"
          }
        >
          {compact ? "" : "Quota"}
        </Button>
      </View>
    </View>
  );
}

function useChecklistMutations({
  client,
  connected,
  readOnly,
  agentId,
  allTasks,
  supportsArchive,
}: {
  client: ReturnType<typeof useHostRuntimeClient>;
  connected: boolean;
  readOnly: boolean;
  agentId: string;
  allTasks: AgentTaskItem[];
  supportsArchive: boolean;
}) {
  const reportError = useReportActionError();
  const mutation = useMutation({
    mutationFn: async (input: ChecklistMutation) => {
      if (!client || !connected || readOnly)
        throw new Error("Reconnect to an active thread before editing its checklist.");
      return client.mutateAgentChecklist(agentId, input);
    },
    onError: reportError,
    retry: false,
  });
  const clearMutation = useMutation({
    mutationFn: async (snapshot: AgentTaskItem[]) => {
      if (!client || !connected || readOnly)
        throw new Error("Reconnect to an active thread before editing its checklist.");
      await clearCompletedTasks(snapshot, (input) => client.mutateAgentChecklist(agentId, input));
    },
    onError: reportError,
    retry: false,
  });
  const { mutate: clearTasks } = clearMutation;
  const { mutate: sendMutation } = mutation;
  const [clearing, setClearing] = useState<ReadonlySet<string> | null>(null);
  const tasks = useMemo(
    () =>
      clearing
        ? allTasks.filter((task) => !(task.source === "vorteo" && clearing.has(task.id ?? "")))
        : allTasks,
    [allTasks, clearing],
  );

  const archiveOrClearCompleted = useCallback(() => {
    if (supportsArchive) {
      const ids = allTasks
        .filter(canArchiveCompletedTask)
        .flatMap((task) => (task.id ? [task.id] : []));
      if (ids.length === 0) return;
      sendMutation({ operation: "archive", ids, archived: true });
      return;
    }
    const ids = allTasks.filter(canClearTask).flatMap((task) => (task.id ? [task.id] : []));
    if (ids.length === 0) return;
    void (async () => {
      const confirmed = await confirmDialog({
        title:
          ids.length === 1 ? "Delete 1 completed task?" : `Delete ${ids.length} completed tasks?`,
        message:
          "They are removed from this checklist for good. Unfinished and provider-managed tasks remain.",
        confirmLabel: "Delete",
        destructive: true,
      });
      if (!confirmed) return;
      setClearing(new Set(ids));
      clearTasks(allTasks, { onSettled: () => setClearing(null) });
    })().catch(reportError);
  }, [supportsArchive, allTasks, sendMutation, clearTasks, reportError]);

  const canMutate = connected && !readOnly && !mutation.isPending && !clearMutation.isPending;
  const pending = clearMutation.isPending || mutation.isPending;

  return {
    mutation,
    tasks,
    canMutate,
    pending,
    sendMutation,
    archiveOrClearCompleted,
  };
}

function ChecklistExpandedShell({
  serverId,
  agentId,
  tasks,
  archivedHistoryCount,
  editing,
  compact,
  canMutate,
  supportsArchive,
  viewMode,
  onViewModeChange,
  needsEyesOnly,
  needsEyesCount,
  onToggleNeedsEyes,
  showInnerGroupToggle,
  groupCategoriesInAll,
  onToggleGroupCategories,
  showTelemetryStrip,
  onToggleTelemetryStrip,
  categories,
  hasCategories,
  activeCategoryKey,
  onSelectCategory,
  horizontalRail,
  onBodyLayout,
  awaitingAnswer,
  linkedAgents,
  nowMs,
  open,
  sendMutation,
  reorder,
}: {
  serverId: string;
  agentId: string;
  tasks: AgentTaskItem[];
  archivedHistoryCount: number;
  editing: boolean;
  compact: boolean;
  canMutate: boolean;
  supportsArchive: boolean;
  viewMode: MonitorViewMode;
  onViewModeChange: (value: MonitorViewMode) => void;
  needsEyesOnly: boolean;
  needsEyesCount: number;
  onToggleNeedsEyes: () => void;
  showInnerGroupToggle: boolean;
  groupCategoriesInAll: boolean;
  onToggleGroupCategories: () => void;
  showTelemetryStrip: boolean;
  onToggleTelemetryStrip: () => void;
  categories: ReturnType<typeof summarizeTaskCategories>;
  hasCategories: boolean;
  activeCategoryKey: string;
  onSelectCategory: (key: string) => void;
  horizontalRail: boolean;
  onBodyLayout: (event: LayoutChangeEvent) => void;
  awaitingAnswer: ReadonlySet<string>;
  linkedAgents: ReadonlyMap<string, LinkedAgentSnapshot>;
  nowMs: number;
  open: (task: AgentTaskItem) => void;
  sendMutation: (input: ChecklistMutation) => void;
  reorder: (input: ChecklistMutation) => Promise<unknown>;
}) {
  const showSideRail = !editing && hasCategories && !horizontalRail;
  const showTopRail = !editing && hasCategories && horizontalRail;

  return (
    <View onLayout={onBodyLayout}>
      {!editing ? (
        <MonitorToolbar
          viewMode={viewMode}
          onViewModeChange={onViewModeChange}
          compact={compact}
          needsEyesOnly={needsEyesOnly}
          needsEyesCount={needsEyesCount}
          onToggleNeedsEyes={onToggleNeedsEyes}
          showInnerGroupToggle={showInnerGroupToggle}
          groupCategoriesInAll={groupCategoriesInAll}
          onToggleGroupCategories={onToggleGroupCategories}
          showTelemetryStrip={showTelemetryStrip}
          onToggleTelemetryStrip={onToggleTelemetryStrip}
        />
      ) : null}

      {!editing && showTelemetryStrip ? <QuotaNodeStrip serverId={serverId} /> : null}

      {showTopRail ? (
        <CategoryRail
          categories={categories}
          selectedKey={activeCategoryKey}
          onSelect={onSelectCategory}
          horizontal
        />
      ) : null}

      <View style={showSideRail ? styles.splitBody : undefined}>
        {showSideRail ? (
          <CategoryRail
            categories={categories}
            selectedKey={activeCategoryKey}
            onSelect={onSelectCategory}
            horizontal={false}
          />
        ) : null}

        <View style={styles.mainPane}>
          <ChecklistBody
            serverId={serverId}
            coordinatorAgentId={agentId}
            tasks={tasks}
            archivedHistoryCount={archivedHistoryCount}
            viewMode={editing ? "list" : viewMode}
            selectedCategory={activeCategoryKey}
            groupCategoriesInAll={groupCategoriesInAll && showInnerGroupToggle}
            needsEyesOnly={!editing && needsEyesOnly}
            canMutate={canMutate}
            supportsArchive={supportsArchive}
            editing={editing}
            compact={compact}
            awaitingAnswer={awaitingAnswer}
            linkedAgents={linkedAgents}
            nowMs={nowMs}
            open={open}
            sendMutation={sendMutation}
            reorder={reorder}
          />
        </View>
      </View>
    </View>
  );
}

function ChecklistHeaderActions({
  editing,
  canMutate,
  readOnly,
  supportsArchive,
  hasArchivableCompleted,
  pending,
  onAdd,
  onArchiveOrClear,
  onToggleEditMode,
}: {
  editing: boolean;
  canMutate: boolean;
  readOnly: boolean;
  supportsArchive: boolean;
  hasArchivableCompleted: boolean;
  pending: boolean;
  onAdd: () => void;
  onArchiveOrClear: () => void;
  onToggleEditMode: () => void;
}) {
  return (
    <TaskCardActions>
      {editing ? (
        <TaskCardAction
          iconOnly
          disabled={!canMutate}
          onPress={onAdd}
          testID="checklist-add"
          accessibilityLabel="Add task"
          leftIcon={Plus}
        />
      ) : null}
      <ArchiveCompletedButton
        supportsArchive={supportsArchive}
        available={hasArchivableCompleted}
        pending={pending}
        disabled={!canMutate}
        onPress={onArchiveOrClear}
      />
      <TaskCardAction
        iconOnly
        selected={editing}
        disabled={readOnly}
        onPress={onToggleEditMode}
        testID="checklist-edit-mode"
        accessibilityLabel={editing ? "Done editing tasks" : "Edit tasks"}
        accessibilityHint={
          editing
            ? "Returns the checklist to agent management."
            : "Shows edit buttons and completion toggles for each task."
        }
        leftIcon={Pencil}
      />
    </TaskCardActions>
  );
}

function selectChecklistFeatures(
  session: ReturnType<typeof useSessionStore.getState>["sessions"][string] | undefined,
) {
  const features = session?.serverInfo?.features;
  return {
    supported: features?.agentChecklistMutations === true,
    supportsBlocked: features?.checklistBlockedStatus === true,
    supportsReview: features?.checklistReviewStatus === true,
    supportsArchive: features?.checklistValidation === true,
  };
}

export function ChecklistCard({
  serverId,
  agentId,
  tasks: allTasks = EMPTY_TASKS,
}: ChecklistCardProps) {
  const { t } = useTranslation();
  const client = useHostRuntimeClient(serverId);
  const connected = useHostRuntimeIsConnected(serverId);
  const compact = useIsCompactFormFactor();
  const [expanded, setExpanded] = useCardDisclosure("tasks");
  const toggleExpanded = useCallback(() => setExpanded((value) => !value), [setExpanded]);
  const [editor, setEditor] = useState<EditorState>({ open: false });
  const [editMode, setEditMode] = useState(false);
  const toggleEditMode = useCallback(() => setEditMode((value) => !value), []);
  const [viewMode, setViewMode] = useState<MonitorViewMode>("list");
  const [selectedCategory, setSelectedCategory] = useState<string>(CATEGORY_ALL_KEY);
  const [groupCategoriesInAll, setGroupCategoriesInAll] = useState(false);
  const toggleGroupCategories = useCallback(() => setGroupCategoriesInAll((v) => !v), []);
  const [needsEyesOnly, setNeedsEyesOnly] = useState(false);
  const toggleNeedsEyes = useCallback(() => setNeedsEyesOnly((v) => !v), []);
  const [telemetryStripChoice, setTelemetryStripChoice] = useState<boolean | null>(null);
  const [bodyWidth, setBodyWidth] = useState(0);

  const onBodyLayout = useCallback((event: LayoutChangeEvent) => {
    const width = event.nativeEvent.layout.width;
    if (width > 0) setBodyWidth(width);
  }, []);

  const {
    supported,
    supportsBlocked,
    supportsReview,
    supportsArchive,
    readOnly,
    questions,
    archivedHistoryCount,
  } = useSessionStore(
    useShallow((state) => {
      const session = state.sessions[serverId];
      const agent = session?.agents.get(agentId) ?? session?.agentDetails.get(agentId);
      return {
        ...selectChecklistFeatures(session),
        readOnly: !agent || agent.archivedAt != null,
        questions: agent?.questions,
        archivedHistoryCount: agent?.taskHistoryCounts?.archived ?? 0,
      };
    }),
  );

  const { mutation, tasks, canMutate, pending, sendMutation, archiveOrClearCompleted } =
    useChecklistMutations({
      client,
      connected,
      readOnly,
      agentId,
      allTasks,
      supportsArchive,
    });

  const editing = editMode && !readOnly;
  const awaitingAnswer = useMemo(() => stepsAwaitingAnswers(questions), [questions]);
  const progress = checklistProgress(tasks);

  const linkedAgents = useLinkedTaskAgents(serverId, tasks);
  const nowMs = useElapsedClock(expanded && (progress.active > 0 || viewMode === "waterfall"));

  const categories = useMemo(
    () => summarizeTaskCategories(tasks, linkedAgents, nowMs),
    [tasks, linkedAgents, nowMs],
  );
  const hasCategories = categories.length > 1;
  const activeCategoryKey =
    hasCategories && categories.some((category) => category.key === selectedCategory)
      ? selectedCategory
      : CATEGORY_ALL_KEY;

  const needsEyesCount = useMemo(
    () => countNeedsOwnerEyes(tasks, awaitingAnswer, linkedAgents, nowMs),
    [tasks, awaitingAnswer, linkedAgents, nowMs],
  );

  const defaultTelemetryStrip = linkedAgents.size > 0 || tasks.length >= 6;
  const showTelemetryStrip = telemetryStripChoice ?? defaultTelemetryStrip;
  const toggleTelemetryStrip = useCallback(
    () => setTelemetryStripChoice((prev) => !(prev ?? defaultTelemetryStrip)),
    [defaultTelemetryStrip],
  );

  const headingIcon = useMemo(
    () => (
      <ChecklistProgressFlower
        completed={progress.completed}
        active={progress.active}
        blocked={progress.blocked}
        credit={progress.credit}
        total={progress.total}
        testID="checklist-progress"
        tooltip={expanded}
      />
    ),
    [
      progress.completed,
      progress.active,
      progress.blocked,
      progress.credit,
      progress.total,
      expanded,
    ],
  );
  const countBadge = useMemo(() => {
    const remaining = Math.max(0, progress.total - progress.completed);
    return (
      <CountBadge
        count={progress.total}
        label={`${progress.completed} / ${progress.total}`}
        narrowLabel={String(remaining > 0 ? remaining : progress.completed)}
        accessibilityLabel={t("message.todo.tasksProgress", {
          completed: progress.completed,
          total: progress.total,
        })}
        testID="checklist-count"
      />
    );
  }, [progress.completed, progress.total, t]);

  const open = useCallback((task: AgentTaskItem | null) => setEditor({ open: true, task }), []);
  const close = useCallback(() => setEditor({ open: false }), []);
  const add = useCallback(() => open(null), [open]);

  if (tasks.length === 0 && archivedHistoryCount === 0) return null;
  if (!supported) return <AgentTaskList inline tasks={tasks} />;

  const horizontalRail = compact || (bodyWidth > 0 && bodyWidth < CATEGORY_RAIL_MIN_CARD_WIDTH);
  const showInnerGroupToggle =
    hasCategories && activeCategoryKey === CATEGORY_ALL_KEY && viewMode === "list";
  const hasArchivableCompleted = supportsArchive
    ? allTasks.some(canArchiveCompletedTask)
    : allTasks.some(canClearTask);

  return (
    <>
      <TaskCard flushBody testID="agent-task-progress-card" bodyVisible={expanded}>
        <TaskCardHeader>
          <CardDisclosure
            icon={headingIcon}
            title="Tasks"
            expanded={expanded}
            onPress={toggleExpanded}
            count={countBadge}
            testID="checklist-toggle"
          />
          <ChecklistHeaderActions
            editing={editing}
            canMutate={canMutate}
            readOnly={readOnly}
            supportsArchive={supportsArchive}
            hasArchivableCompleted={hasArchivableCompleted}
            pending={pending}
            onAdd={add}
            onArchiveOrClear={archiveOrClearCompleted}
            onToggleEditMode={toggleEditMode}
          />
        </TaskCardHeader>

        {expanded ? (
          <ChecklistExpandedShell
            serverId={serverId}
            agentId={agentId}
            tasks={tasks}
            archivedHistoryCount={archivedHistoryCount}
            editing={editing}
            compact={compact}
            canMutate={canMutate}
            supportsArchive={supportsArchive}
            viewMode={viewMode}
            onViewModeChange={setViewMode}
            needsEyesOnly={needsEyesOnly}
            needsEyesCount={needsEyesCount}
            onToggleNeedsEyes={toggleNeedsEyes}
            showInnerGroupToggle={showInnerGroupToggle}
            groupCategoriesInAll={groupCategoriesInAll}
            onToggleGroupCategories={toggleGroupCategories}
            showTelemetryStrip={showTelemetryStrip}
            onToggleTelemetryStrip={toggleTelemetryStrip}
            categories={categories}
            hasCategories={hasCategories}
            activeCategoryKey={activeCategoryKey}
            onSelectCategory={setSelectedCategory}
            horizontalRail={horizontalRail}
            onBodyLayout={onBodyLayout}
            awaitingAnswer={awaitingAnswer}
            linkedAgents={linkedAgents}
            nowMs={nowMs}
            open={open}
            sendMutation={sendMutation}
            reorder={mutation.mutateAsync}
          />
        ) : null}
      </TaskCard>
      {editor.open ? (
        <ChecklistEditor
          supportsBlocked={supportsBlocked}
          supportsReview={supportsReview}
          task={editor.task}
          tasks={tasks}
          canMutate={canMutate}
          pending={mutation.isPending}
          mutate={mutation.mutateAsync}
          onClose={close}
        />
      ) : null}
    </>
  );
}

function ArchiveCompletedButton({
  supportsArchive,
  available,
  pending,
  disabled,
  onPress,
}: {
  supportsArchive: boolean;
  available: boolean;
  pending: boolean;
  disabled: boolean;
  onPress: () => void;
}) {
  if (!available && !pending) return null;
  if (supportsArchive) {
    return (
      <TaskCardAction
        onPress={onPress}
        disabled={disabled}
        loading={pending}
        testID="checklist-archive-completed"
        accessibilityLabel="Archive completed tasks"
        accessibilityHint="Moves completed Vorteo tasks into the collapsed Archived accordion without deleting them."
        iconOnly
        leftIcon={Archive}
      />
    );
  }
  return (
    <TaskCardAction
      onPress={onPress}
      disabled={disabled}
      loading={pending}
      testID="checklist-clear-completed"
      accessibilityLabel="Clear completed tasks"
      accessibilityHint="Deletes completed Vorteo tasks from this checklist. Unfinished and provider-managed tasks remain."
      iconOnly
      leftIcon={BrushCleaning}
    />
  );
}

function CategoryAccordionSection({
  group,
  isOpen,
  onToggleKey,
  renderRow,
}: {
  group: CategoryTaskGroup;
  isOpen: boolean;
  onToggleKey: (key: string) => void;
  renderRow: (info: DraggableRenderItemInfo<AgentTaskItem>) => React.ReactElement;
}) {
  const handleToggle = useCallback(() => onToggleKey(group.key), [group.key, onToggleKey]);
  const groupLabel =
    group.spinning > 0
      ? `${group.label} (${group.tasks.length} · ${group.spinning} active)`
      : `${group.label} (${group.tasks.length})`;
  return (
    <View testID={`checklist-accordion-${group.key}`}>
      <HistoryFoldRow
        label={groupLabel}
        expanded={isOpen}
        stallSeverity={group.stallSeverity}
        onPress={handleToggle}
        testID={`checklist-accordion-toggle-${group.key}`}
      />
      {isOpen ? (
        <DraggableList
          data={group.tasks}
          keyExtractor={taskKey}
          renderItem={renderRow}
          onDragEnd={ignoreDrop}
          scrollEnabled={false}
          useDragHandle
        />
      ) : null}
    </View>
  );
}

function ChecklistHistorySections({
  today,
  yesterday,
  earlier,
  archived,
  archivedCount,
  archivedLoading,
  todayOpen,
  yesterdayOpen,
  earlierOpen,
  archivedOpen,
  toggleToday,
  toggleYesterday,
  toggleEarlier,
  toggleArchived,
  renderRow,
}: {
  today: AgentTaskItem[];
  yesterday: AgentTaskItem[];
  earlier: AgentTaskItem[];
  archived: AgentTaskItem[];
  archivedCount: number;
  archivedLoading: boolean;
  todayOpen: boolean;
  yesterdayOpen: boolean;
  earlierOpen: boolean;
  archivedOpen: boolean;
  toggleToday: () => void;
  toggleYesterday: () => void;
  toggleEarlier: () => void;
  toggleArchived: () => void;
  renderRow: (info: DraggableRenderItemInfo<AgentTaskItem>) => React.ReactElement;
}) {
  const hasToday = today.length > 0;
  const hasYesterday = yesterday.length > 0;
  const hasEarlier = earlier.length > 0;
  const effectiveArchivedCount = Math.max(archived.length, archivedCount);
  const hasArchived = effectiveArchivedCount > 0;
  const todayTestId =
    !hasEarlier && !hasYesterday ? "checklist-done-fold" : "checklist-history-today";
  const yesterdayTestId = !hasEarlier ? "checklist-done-fold" : "checklist-history-yesterday";

  return (
    <>
      {hasToday ? (
        <>
          <HistoryFoldRow
            label={`Today (${today.length})`}
            expanded={todayOpen}
            onPress={toggleToday}
            testID={todayTestId}
          />
          {todayOpen ? (
            <DraggableList
              data={today}
              keyExtractor={taskKey}
              renderItem={renderRow}
              onDragEnd={ignoreDrop}
              scrollEnabled={false}
              useDragHandle
            />
          ) : null}
        </>
      ) : null}

      {hasYesterday ? (
        <>
          <HistoryFoldRow
            label={`Yesterday (${yesterday.length})`}
            expanded={yesterdayOpen}
            onPress={toggleYesterday}
            testID={yesterdayTestId}
          />
          {yesterdayOpen ? (
            <DraggableList
              data={yesterday}
              keyExtractor={taskKey}
              renderItem={renderRow}
              onDragEnd={ignoreDrop}
              scrollEnabled={false}
              useDragHandle
            />
          ) : null}
        </>
      ) : null}

      {hasEarlier ? (
        <>
          <HistoryFoldRow
            label={`Earlier (${earlier.length})`}
            expanded={earlierOpen}
            onPress={toggleEarlier}
            testID="checklist-done-fold"
          />
          {earlierOpen ? (
            <DraggableList
              data={earlier}
              keyExtractor={taskKey}
              renderItem={renderRow}
              onDragEnd={ignoreDrop}
              scrollEnabled={false}
              useDragHandle
            />
          ) : null}
        </>
      ) : null}

      {hasArchived ? (
        <View style={styles.archivedSection} testID="checklist-archived-section">
          <HistoryFoldRow
            label={`Archived (${effectiveArchivedCount})`}
            expanded={archivedOpen}
            onPress={toggleArchived}
            testID="checklist-archived-fold"
          />
          {archivedOpen && archivedLoading && archived.length === 0 ? (
            <View style={styles.emptyInbox}>
              <Text style={styles.emptyInboxText}>Loading archived tasks…</Text>
            </View>
          ) : null}
          {archivedOpen && archived.length > 0 ? (
            <DraggableList
              data={archived}
              keyExtractor={taskKey}
              renderItem={renderRow}
              onDragEnd={ignoreDrop}
              scrollEnabled={false}
              useDragHandle
            />
          ) : null}
        </View>
      ) : null}
    </>
  );
}

function ReadyToValidateSection({
  tasks,
  supportsArchive,
  canMutate,
  onArchiveAll,
  renderRow,
}: {
  tasks: AgentTaskItem[];
  supportsArchive: boolean;
  canMutate: boolean;
  onArchiveAll: () => void;
  renderRow: (info: DraggableRenderItemInfo<AgentTaskItem>) => React.ReactElement;
}) {
  if (tasks.length === 0) return null;
  return (
    <View style={styles.validateSection} testID="checklist-ready-to-validate">
      <View style={styles.sectionHeader}>
        <View style={styles.sectionTitleRow}>
          <View style={styles.validateDot} />
          <Text style={styles.sectionTitle} numberOfLines={1}>
            Ready to validate ({tasks.length})
          </Text>
        </View>
        {supportsArchive ? (
          <Button
            size="sm"
            variant="secondary"
            disabled={!canMutate}
            onPress={onArchiveAll}
            leftIcon={Archive}
            testID="checklist-archive-validated"
            accessibilityLabel="Archive all validated tasks"
          >
            Archive validated
          </Button>
        ) : null}
      </View>
      <DraggableList
        data={tasks}
        keyExtractor={taskKey}
        renderItem={renderRow}
        onDragEnd={ignoreDrop}
        scrollEnabled={false}
        useDragHandle
      />
    </View>
  );
}

function selectVisibleChecklistTasks({
  nonArchivedTasks,
  editing,
  selectedCategory,
  needsEyesOnly,
  linkedAgents,
  awaitingAnswer,
  nowMs,
}: {
  nonArchivedTasks: AgentTaskItem[];
  editing: boolean;
  selectedCategory: string;
  needsEyesOnly: boolean;
  linkedAgents: ReadonlyMap<string, LinkedAgentSnapshot>;
  awaitingAnswer: ReadonlySet<string>;
  nowMs: number;
}): AgentTaskItem[] {
  if (editing) return nonArchivedTasks;
  const byCategory = filterTasksByCategory(nonArchivedTasks, selectedCategory);
  if (!needsEyesOnly) return byCategory;
  return byCategory.filter((task) => {
    const linkedId = extractLinkedAgentId(task);
    const linkedAgent = linkedId ? linkedAgents.get(linkedId) : undefined;
    const awaiting = Boolean(task.id && task.source === "vorteo" && awaitingAnswer.has(task.id));
    return needsOwnerEyes(task, { awaitingOwnerAnswer: awaiting, linkedAgent, nowMs });
  });
}

function useArchivedChecklistTasks({
  client,
  coordinatorAgentId,
  archivedTasks,
  archivedHistoryCount,
  canMutate,
  supportsArchive,
  reorder,
}: {
  client: ReturnType<typeof useHostRuntimeClient>;
  coordinatorAgentId: string;
  archivedTasks: AgentTaskItem[];
  archivedHistoryCount: number;
  canMutate: boolean;
  supportsArchive: boolean;
  reorder: (input: ChecklistMutation) => Promise<unknown>;
}) {
  const [remoteArchived, setRemoteArchived] = useState<AgentTaskItem[]>([]);
  const [archivedLoading, setArchivedLoading] = useState(false);
  const [archiveRefreshEpoch, setArchiveRefreshEpoch] = useState(0);
  const [archivedOpen, setArchivedOpen] = useState(false);
  const toggleArchived = useCallback(() => setArchivedOpen((v) => !v), []);

  const archiveIds = useCallback(
    (ids: string[], archived = true) => {
      if (ids.length === 0 || !canMutate || !supportsArchive) return;
      void reorder({ operation: "archive", ids, archived })
        .then(() => {
          setArchiveRefreshEpoch((n) => n + 1);
          return undefined;
        })
        .catch(() => undefined);
    },
    [canMutate, supportsArchive, reorder],
  );

  // Clear cached archived tasks and collapse the accordion once nothing remains archived.
  useEffect(() => {
    if (archivedHistoryCount === 0 && archivedTasks.length === 0) {
      setRemoteArchived([]);
      setArchivedOpen(false);
    }
  }, [archivedHistoryCount, archivedTasks.length]);

  // Load archived tasks on demand when the collapsed Archived section is expanded, and refresh
  // after archive/restore actions or archived-count updates from the Host.
  useEffect(() => {
    if (!archivedOpen || !client || typeof client.getAgentChecklistPage !== "function") return;
    if (archivedHistoryCount === 0 && archivedTasks.length === 0) {
      setRemoteArchived([]);
      return;
    }
    let cancelled = false;
    setArchivedLoading(true);
    void client
      .getAgentChecklistPage(coordinatorAgentId, {
        filter: "archived",
        offset: 0,
        limit: 100,
      })
      .then((page) => {
        if (!cancelled) setRemoteArchived(page.tasks.filter(isArchivedTask));
        return undefined;
      })
      .catch(() => undefined)
      .finally(() => {
        if (!cancelled) setArchivedLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [
    archivedOpen,
    archivedHistoryCount,
    archivedTasks.length,
    archiveRefreshEpoch,
    client,
    coordinatorAgentId,
  ]);

  const combinedArchived = useMemo(() => {
    if (remoteArchived.length === 0) return archivedTasks;
    const byId = new Map<string, AgentTaskItem>();
    for (const item of remoteArchived) {
      if (item.id) byId.set(item.id, item);
    }
    for (const item of archivedTasks) {
      if (item.id) byId.set(item.id, item);
    }
    return Array.from(byId.values());
  }, [archivedTasks, remoteArchived]);

  return {
    combinedArchived,
    archivedLoading,
    archivedOpen,
    toggleArchived,
    archiveIds,
  };
}

const EMPTY_HISTORY_GROUPS = {
  today: EMPTY_TASKS,
  yesterday: EMPTY_TASKS,
  earlier: EMPTY_TASKS,
};

function resolveArchivedView(
  editing: boolean,
  combinedArchived: AgentTaskItem[],
  selectedCategory: string,
  archivedHistoryCount: number,
) {
  const filteredArchived = editing
    ? combinedArchived
    : filterTasksByCategory(combinedArchived, selectedCategory);
  const totalArchivedBadgeCount =
    editing || selectedCategory === CATEGORY_ALL_KEY
      ? Math.max(filteredArchived.length, archivedHistoryCount)
      : filteredArchived.length;
  return { filteredArchived, totalArchivedBadgeCount };
}

function ChecklistBody({
  serverId,
  coordinatorAgentId,
  tasks,
  archivedHistoryCount,
  viewMode,
  selectedCategory,
  groupCategoriesInAll,
  needsEyesOnly,
  canMutate,
  supportsArchive,
  editing,
  compact,
  awaitingAnswer,
  linkedAgents,
  nowMs,
  open,
  sendMutation,
  reorder,
}: {
  serverId: string;
  coordinatorAgentId: string;
  tasks: AgentTaskItem[];
  archivedHistoryCount: number;
  viewMode: MonitorViewMode;
  selectedCategory: string;
  groupCategoriesInAll: boolean;
  needsEyesOnly: boolean;
  canMutate: boolean;
  supportsArchive: boolean;
  editing: boolean;
  compact: boolean;
  awaitingAnswer: ReadonlySet<string>;
  linkedAgents: ReadonlyMap<string, LinkedAgentSnapshot>;
  nowMs: number;
  open: (task: AgentTaskItem) => void;
  sendMutation: (input: ChecklistMutation) => void;
  reorder: (input: ChecklistMutation) => Promise<unknown>;
}) {
  const client = useHostRuntimeClient(serverId);
  const managed = useMemo(
    () => tasks.filter((task) => task.source === "vorteo" && task.id && !isArchivedTask(task)),
    [tasks],
  );
  const onDragActive = useContext(QueueDragScrollContext);
  const startedTasks = useRef(tasks);
  const toast = useToast();
  const release = useCallback(() => onDragActive(false), [onDragActive]);
  useEffect(() => release, [release]);
  const begin = useCallback(() => {
    startedTasks.current = tasks;
    onDragActive(true);
  }, [tasks, onDragActive]);
  const drop = useCallback(
    (rows: AgentTaskItem[]) => {
      release();
      if (!canMutate) return;
      const before = startedTasks.current.map(taskKey).join("\n");
      if (tasks.map(taskKey).join("\n") !== before) {
        toast.error("Tasks changed while dragging. Try again.");
        return;
      }
      const ids = rows
        .filter((task) => task.source === "vorteo")
        .flatMap((task) => (task.id ? [task.id] : []));
      if (ids.join("\n") !== managed.map((task) => task.id).join("\n")) {
        return reorder({ operation: "reorder", ids });
      }
    },
    [release, canMutate, tasks, managed, reorder, toast],
  );

  const archivedTasks = useMemo(() => tasks.filter((task) => isArchivedTask(task)), [tasks]);
  const nonArchivedTasks = useMemo(() => tasks.filter((task) => !isArchivedTask(task)), [tasks]);

  const visibleTasks = useMemo(
    () =>
      selectVisibleChecklistTasks({
        nonArchivedTasks,
        editing,
        selectedCategory,
        needsEyesOnly,
        linkedAgents,
        awaitingAnswer,
        nowMs,
      }),
    [
      editing,
      nonArchivedTasks,
      selectedCategory,
      needsEyesOnly,
      linkedAgents,
      awaitingAnswer,
      nowMs,
    ],
  );

  const arranged = useMemo(
    () => arrangeChecklist(visibleTasks, awaitingAnswer),
    [visibleTasks, awaitingAnswer],
  );
  const readyToValidate = useMemo(
    () => arranged.done.filter(isReadyToValidateTask),
    [arranged.done],
  );
  const historyDone = useMemo(
    () => arranged.done.filter((task) => !isReadyToValidateTask(task)),
    [arranged.done],
  );
  const historyGroups = useMemo(
    () => groupCompletedHistory(historyDone, nowMs),
    [historyDone, nowMs],
  );
  const activeRows = useMemo(
    () => (editing ? nonArchivedTasks : [...arranged.needsYou, ...arranged.ahead]),
    [editing, nonArchivedTasks, arranged.needsYou, arranged.ahead],
  );
  const activeCategoryGroups = useMemo(
    () =>
      !editing && groupCategoriesInAll
        ? groupActiveTasksByCategory(activeRows, linkedAgents, nowMs)
        : [],
    [editing, groupCategoriesInAll, activeRows, linkedAgents, nowMs],
  );

  const [todayOpen, setTodayOpen] = useState(true);
  const [yesterdayOpen, setYesterdayOpen] = useState(false);
  const [earlierOpen, setEarlierOpen] = useState(false);
  const [collapsedCategories, setCollapsedCategories] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const [waterfallIncludeEarlier, setWaterfallIncludeEarlier] = useState(false);

  const toggleToday = useCallback(() => setTodayOpen((v) => !v), []);
  const toggleYesterday = useCallback(() => setYesterdayOpen((v) => !v), []);
  const toggleEarlier = useCallback(() => setEarlierOpen((v) => !v), []);
  const toggleWaterfallEarlier = useCallback(() => setWaterfallIncludeEarlier((v) => !v), []);
  const toggleCategoryGroup = useCallback((key: string) => {
    setCollapsedCategories((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  }, []);

  const { combinedArchived, archivedLoading, archivedOpen, toggleArchived, archiveIds } =
    useArchivedChecklistTasks({
      client,
      coordinatorAgentId,
      archivedTasks,
      archivedHistoryCount,
      canMutate,
      supportsArchive,
      reorder,
    });

  const archiveAllValidated = useCallback(() => {
    const ids = readyToValidate.flatMap((task) => (task.id ? [task.id] : []));
    archiveIds(ids, true);
  }, [readyToValidate, archiveIds]);

  const renderRow = useCallback(
    (info: DraggableRenderItemInfo<AgentTaskItem>) => (
      <ChecklistRow
        serverId={serverId}
        coordinatorAgentId={coordinatorAgentId}
        info={info}
        compact={compact}
        canMutate={canMutate}
        canReorder={editing && canMutate && managed.length > 1}
        editing={editing}
        supportsArchive={supportsArchive}
        awaitingAnswer={awaitingAnswer}
        linkedAgents={linkedAgents}
        nowMs={nowMs}
        open={open}
        mutate={sendMutation}
        mutateAsync={reorder}
        onArchive={archiveIds}
      />
    ),
    [
      serverId,
      coordinatorAgentId,
      compact,
      canMutate,
      editing,
      managed.length,
      supportsArchive,
      awaitingAnswer,
      linkedAgents,
      nowMs,
      open,
      sendMutation,
      reorder,
      archiveIds,
    ],
  );

  const waterfallTasks = useMemo(() => {
    const primary = [
      ...arranged.needsYou,
      ...arranged.ahead,
      ...readyToValidate,
      ...historyGroups.today,
    ];
    if (waterfallIncludeEarlier || primary.length === 0) {
      return [...primary, ...historyGroups.yesterday, ...historyGroups.earlier];
    }
    return primary;
  }, [
    arranged.needsYou,
    arranged.ahead,
    readyToValidate,
    historyGroups.today,
    historyGroups.yesterday,
    historyGroups.earlier,
    waterfallIncludeEarlier,
  ]);

  if (!editing && viewMode === "pipeline") {
    return (
      <ChecklistPipelineView
        serverId={serverId}
        coordinatorAgentId={coordinatorAgentId}
        tasks={visibleTasks}
        linkedAgents={linkedAgents}
        awaitingAnswer={awaitingAnswer}
        nowMs={nowMs}
        canMutate={canMutate}
        supportsArchive={supportsArchive}
        onOpenTask={open}
        onArchive={archiveIds}
        mutate={sendMutation}
      />
    );
  }

  if (!editing && viewMode === "waterfall") {
    const hiddenEarlierCount = historyGroups.yesterday.length + historyGroups.earlier.length;
    return (
      <>
        <ChecklistWaterfall
          tasks={waterfallTasks}
          linkedAgents={linkedAgents}
          awaitingAnswer={awaitingAnswer}
          nowMs={nowMs}
          compact={compact}
          onOpenTask={open}
        />
        {hiddenEarlierCount > 0 ? (
          <HistoryFoldRow
            label={
              waterfallIncludeEarlier
                ? `Hide earlier (${hiddenEarlierCount})`
                : `Include earlier (${hiddenEarlierCount})`
            }
            expanded={waterfallIncludeEarlier}
            onPress={toggleWaterfallEarlier}
            testID="checklist-waterfall-earlier-toggle"
          />
        ) : null}
      </>
    );
  }

  const showGroupedActive = !editing && groupCategoriesInAll && activeCategoryGroups.length > 0;
  const showFlatActive = !showGroupedActive && activeRows.length > 0;
  const { filteredArchived, totalArchivedBadgeCount } = resolveArchivedView(
    editing,
    combinedArchived,
    selectedCategory,
    archivedHistoryCount,
  );
  const historyToShow = editing ? EMPTY_HISTORY_GROUPS : historyGroups;

  if (!editing && visibleTasks.length === 0 && totalArchivedBadgeCount === 0) {
    return (
      <View style={styles.emptyInbox} testID="checklist-empty-filter">
        <Text style={styles.emptyInboxText}>
          {needsEyesOnly
            ? "All clear. Nothing needs your eyes right now."
            : "No tasks in this category."}
        </Text>
      </View>
    );
  }

  return (
    <>
      {showGroupedActive
        ? activeCategoryGroups.map((group) => (
            <CategoryAccordionSection
              key={group.key}
              group={group}
              isOpen={!collapsedCategories.has(group.key)}
              onToggleKey={toggleCategoryGroup}
              renderRow={renderRow}
            />
          ))
        : null}

      {showFlatActive ? (
        <DraggableList
          data={activeRows}
          keyExtractor={taskKey}
          renderItem={renderRow}
          onDragBegin={begin}
          onDragEnd={drop}
          onDragRelease={release}
          scrollEnabled={false}
          useDragHandle
          touchActivation="hold"
        />
      ) : null}

      {!editing ? (
        <ReadyToValidateSection
          tasks={readyToValidate}
          supportsArchive={supportsArchive}
          canMutate={canMutate}
          onArchiveAll={archiveAllValidated}
          renderRow={renderRow}
        />
      ) : null}

      <ChecklistHistorySections
        today={historyToShow.today}
        yesterday={historyToShow.yesterday}
        earlier={historyToShow.earlier}
        archived={filteredArchived}
        archivedCount={totalArchivedBadgeCount}
        archivedLoading={archivedLoading}
        todayOpen={todayOpen}
        yesterdayOpen={yesterdayOpen}
        earlierOpen={earlierOpen}
        archivedOpen={archivedOpen}
        toggleToday={toggleToday}
        toggleYesterday={toggleYesterday}
        toggleEarlier={toggleEarlier}
        toggleArchived={toggleArchived}
        renderRow={renderRow}
      />
    </>
  );
}

const ignoreDrop = () => {};

function HistoryFoldRow({
  label,
  expanded,
  stallSeverity,
  onPress,
  testID,
}: {
  label: string;
  expanded: boolean;
  stallSeverity?: "red" | "amber" | null;
  onPress: () => void;
  testID?: string;
}) {
  const accessibilityState = useMemo(() => ({ expanded }), [expanded]);
  const Chevron = expanded ? ThemedChevronDown : ThemedChevronRight;
  return (
    <PressHighlight
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityState={accessibilityState}
      aria-expanded={expanded}
      testID={testID}
      onPress={onPress}
      style={styles.doneFoldButton}
      highlightStyle={styles.active}
    >
      <TaskCardRow>
        <TaskCardRowIcon>
          <Chevron size={TASK_STATUS_ICON_SIZE + 2} uniProps={mutedIconMapping} />
        </TaskCardRowIcon>
        {stallSeverity ? (
          <View
            style={[
              styles.foldStallDot,
              stallSeverity === "red" ? styles.foldStallRed : styles.foldStallAmber,
            ]}
          />
        ) : null}
        <Text style={[taskCardStyles.rowText, styles.doneFold]} numberOfLines={1}>
          {label}
        </Text>
      </TaskCardRow>
    </PressHighlight>
  );
}

function taskProgressTooltip(task: AgentTaskItem): string | undefined {
  const summary = taskProgressSummary(task);
  return summary ? taskProgressDescription(summary) : undefined;
}

function ChecklistRowProgress({ task }: { task: AgentTaskItem }) {
  const summary = taskProgressSummary(task);
  if (!summary) return null;
  return (
    <Text style={styles.progress} testID={`checklist-progress-${task.id}`}>
      {taskProgressLabel(summary)}
    </Text>
  );
}

function checklistRowTooltip(task: AgentTaskItem, title: string): string {
  return [
    title !== task.text ? title : undefined,
    taskProgressTooltip(task),
    task.description,
    task.owner,
  ]
    .filter(Boolean)
    .join("\n\n");
}

function ChecklistRowBadges({
  task,
  editing,
  readyToValidate,
  blocked,
  review,
  linkedAgent,
  awaitingOwnerAnswer,
  nowMs,
  links,
}: {
  task: AgentTaskItem;
  editing: boolean;
  readyToValidate: boolean;
  blocked: boolean;
  review: boolean;
  linkedAgent: LinkedAgentSnapshot | undefined;
  awaitingOwnerAnswer: boolean;
  nowMs: number;
  links: ReturnType<typeof extractTaskLinks>;
}) {
  const telemetry = evaluateTaskTelemetry(task, linkedAgent, nowMs);
  const timing = !editing ? computeTaskTiming(task, nowMs, linkedAgent) : null;
  const stage = !editing
    ? deriveTaskStage(task, { awaitingOwnerAnswer, isReadyToValidate: readyToValidate })
    : null;
  const showStagePill =
    stage !== null &&
    !(stage.kind === "blocked" && blocked) &&
    !(stage.kind === "in_review" && review);

  return (
    <>
      {!editing ? <TaskLinksMedia links={links} taskId={task.id} taskTitle={task.text} /> : null}
      {timing ? <TaskTimingBadge timing={timing} taskId={task.id} /> : null}
      {showStagePill && stage ? <TaskStagePill stage={stage} taskId={task.id} /> : null}
      {!editing && telemetry ? (
        <TaskLinkedAgentChip telemetry={telemetry} taskId={task.id} />
      ) : null}
      <ChecklistRowProgress task={task} />
      {blocked ? <BlockedTaskBadge task={task} /> : null}
      {review ? <ReviewTaskBadge task={task} /> : null}
    </>
  );
}

function ChecklistRowActionButtons({
  serverId,
  coordinatorAgentId,
  task,
  editing,
  canMutate,
  supportsArchive,
  readyToValidate,
  archived,
  running,
  linkedId,
  hasLinks,
  mutate,
  mutateAsync,
  onArchiveOne,
  onRestoreOne,
  onDetails,
  holdToDrag,
}: {
  serverId: string;
  coordinatorAgentId: string;
  task: AgentTaskItem;
  editing: boolean;
  canMutate: boolean;
  supportsArchive: boolean;
  readyToValidate: boolean;
  archived: boolean;
  running: boolean;
  linkedId: string | null;
  hasLinks: boolean;
  mutate: (input: ChecklistMutation) => void;
  mutateAsync?: (input: ChecklistMutation) => Promise<unknown>;
  onArchiveOne: () => void;
  onRestoreOne: () => void;
  onDetails: () => void;
  holdToDrag?: () => void;
}) {
  const managed = task.source === "vorteo" && Boolean(task.id);
  const showInlineControls =
    !editing &&
    !archived &&
    managed &&
    (Boolean(linkedId) || running || readyToValidate || hasLinks);

  return (
    <>
      {readyToValidate && supportsArchive && task.id ? (
        <TaskCardRowAction
          accessibilityLabel={`Archive validated ${task.text}`}
          tooltip="Validate and archive"
          disabled={!canMutate}
          onPress={onArchiveOne}
          testID={`checklist-validate-${task.id}`}
          leftIcon={CheckCheck}
        />
      ) : null}
      {archived && supportsArchive && task.id ? (
        <TaskCardRowAction
          accessibilityLabel={`Restore ${task.text}`}
          tooltip="Restore from Archived"
          disabled={!canMutate}
          onPress={onRestoreOne}
          testID={`checklist-restore-${task.id}`}
          leftIcon={RotateCcw}
        />
      ) : null}
      {showInlineControls ? (
        <InlineFactoryActions
          serverId={serverId}
          coordinatorAgentId={coordinatorAgentId}
          task={task}
          linkedAgentId={linkedId}
          canMutate={canMutate}
          mutate={mutate}
          mutateAsync={mutateAsync}
        />
      ) : null}
      {editing ? (
        <TaskCardRowAction
          accessibilityLabel={`Details for ${task.text}`}
          onPress={onDetails}
          onLongPress={holdToDrag}
          leftIcon={Pencil}
        />
      ) : null}
    </>
  );
}

function ChecklistRowExtras({
  serverId,
  coordinatorAgentId,
  task,
  editing,
  canMutate,
  supportsArchive,
  readyToValidate,
  archived,
  blocked,
  review,
  running,
  linkedId,
  linkedAgent,
  awaitingOwnerAnswer,
  nowMs,
  mutate,
  mutateAsync,
  onArchiveOne,
  onRestoreOne,
  onDetails,
  holdToDrag,
}: {
  serverId: string;
  coordinatorAgentId: string;
  task: AgentTaskItem;
  editing: boolean;
  canMutate: boolean;
  supportsArchive: boolean;
  readyToValidate: boolean;
  archived: boolean;
  blocked: boolean;
  review: boolean;
  running: boolean;
  linkedId: string | null;
  linkedAgent: LinkedAgentSnapshot | undefined;
  awaitingOwnerAnswer: boolean;
  nowMs: number;
  mutate: (input: ChecklistMutation) => void;
  mutateAsync?: (input: ChecklistMutation) => Promise<unknown>;
  onArchiveOne: () => void;
  onRestoreOne: () => void;
  onDetails: () => void;
  holdToDrag?: () => void;
}) {
  const links = useMemo(() => extractTaskLinks(task), [task]);
  const hasLinks = Boolean(links.issue || links.pr || links.previewUrl);

  return (
    <>
      <ChecklistRowBadges
        task={task}
        editing={editing}
        readyToValidate={readyToValidate}
        blocked={blocked}
        review={review}
        linkedAgent={linkedAgent}
        awaitingOwnerAnswer={awaitingOwnerAnswer}
        nowMs={nowMs}
        links={links}
      />
      <ChecklistRowActionButtons
        serverId={serverId}
        coordinatorAgentId={coordinatorAgentId}
        task={task}
        editing={editing}
        canMutate={canMutate}
        supportsArchive={supportsArchive}
        readyToValidate={readyToValidate}
        archived={archived}
        running={running}
        linkedId={linkedId}
        hasLinks={hasLinks}
        mutate={mutate}
        mutateAsync={mutateAsync}
        onArchiveOne={onArchiveOne}
        onRestoreOne={onRestoreOne}
        onDetails={onDetails}
        holdToDrag={holdToDrag}
      />
    </>
  );
}

function resolveRowFlags(
  task: AgentTaskItem,
  editing: boolean,
  awaitingAnswer: ReadonlySet<string>,
) {
  const completed = task.completed || task.status === "completed";
  const blocked = !completed && task.status === "blocked";
  const review = !completed && task.status === "review";
  const running = !completed && task.status === "in_progress";
  const title = running && task.activeForm ? task.activeForm : task.text;
  const managed = task.source === "vorteo" && Boolean(task.id);
  const readyToValidate = !editing && isReadyToValidateTask(task);
  const archived = isArchivedTask(task);
  const awaitingOwnerAnswer = Boolean(managed && task.id && awaitingAnswer.has(task.id));
  return {
    completed,
    blocked,
    review,
    running,
    title,
    managed,
    readyToValidate,
    archived,
    awaitingOwnerAnswer,
  };
}

function ChecklistRow({
  serverId,
  coordinatorAgentId,
  info,
  compact,
  canMutate,
  canReorder,
  editing,
  supportsArchive,
  awaitingAnswer,
  linkedAgents,
  nowMs,
  open,
  mutate,
  mutateAsync,
  onArchive,
}: {
  serverId: string;
  coordinatorAgentId: string;
  info: DraggableRenderItemInfo<AgentTaskItem>;
  compact: boolean;
  canMutate: boolean;
  canReorder: boolean;
  editing: boolean;
  supportsArchive: boolean;
  awaitingAnswer: ReadonlySet<string>;
  linkedAgents: ReadonlyMap<string, LinkedAgentSnapshot>;
  nowMs: number;
  open: (task: AgentTaskItem) => void;
  mutate: (input: ChecklistMutation) => void;
  mutateAsync?: (input: ChecklistMutation) => Promise<unknown>;
  onArchive: (ids: string[], archived: boolean) => void;
}) {
  const task = info.item;
  const flags = resolveRowFlags(task, editing, awaitingAnswer);
  const linkedId = extractLinkedAgentId(task);
  const linkedAgent = linkedId ? linkedAgents.get(linkedId) : undefined;

  const details = useCallback(() => open(task), [open, task]);
  const archiveOne = useCallback(() => {
    if (task.id) onArchive([task.id], true);
  }, [task.id, onArchive]);
  const restoreOne = useCallback(() => {
    if (task.id) onArchive([task.id], false);
  }, [task.id, onArchive]);

  const dragDisabled = !flags.managed || !canReorder || flags.archived;
  const holdToDrag = isNative && !dragDisabled ? info.drag : undefined;

  const extras = (
    <ChecklistRowExtras
      serverId={serverId}
      coordinatorAgentId={coordinatorAgentId}
      task={task}
      editing={editing}
      canMutate={canMutate}
      supportsArchive={supportsArchive}
      readyToValidate={flags.readyToValidate}
      archived={flags.archived}
      blocked={flags.blocked}
      review={flags.review}
      running={flags.running}
      linkedId={linkedId}
      linkedAgent={linkedAgent}
      awaitingOwnerAnswer={flags.awaitingOwnerAnswer}
      nowMs={nowMs}
      mutate={mutate}
      mutateAsync={mutateAsync}
      onArchiveOne={archiveOne}
      onRestoreOne={restoreOne}
      onDetails={details}
      holdToDrag={holdToDrag}
    />
  );

  return (
    <ListDragRow info={info} disabled={dragDisabled} testID={`checklist-drag-${task.id}`}>
      <View style={compact ? styles.compactRowWrap : undefined} testID={`checklist-row-${task.id}`}>
        <TaskCardRow style={info.isActive && styles.active}>
          <TaskCardRowIcon>
            {editing ? (
              <ChecklistCheckbox
                task={task}
                completed={flags.completed}
                running={flags.running}
                disabled={!flags.managed || !canMutate}
                mutate={mutate}
                onLongPress={holdToDrag}
              />
            ) : (
              <ChecklistStatusIcon
                task={task}
                completed={flags.completed}
                running={flags.running}
              />
            )}
          </TaskCardRowIcon>
          <TruncatedText
            numberOfLines={compact ? 2 : 1}
            tooltipLabel={task.text}
            tooltipDescription={checklistRowTooltip(task, flags.title)}
            style={[
              taskCardStyles.rowText,
              styles.title,
              flags.running && styles.running,
              flags.completed && !flags.readyToValidate && styles.completed,
              flags.readyToValidate && styles.readyTitle,
            ]}
          >
            {flags.title}
          </TruncatedText>
          {!compact ? extras : null}
        </TaskCardRow>
        {compact ? <View style={styles.compactExtrasRow}>{extras}</View> : null}
      </View>
    </ListDragRow>
  );
}

function ChecklistStatusIcon({
  task,
  completed,
  running,
}: {
  task: AgentTaskItem;
  completed: boolean;
  running: boolean;
}) {
  if (running) return TASK_RUNNING_ICON;
  if (completed) return <ThemedCheck size={TASK_STATUS_ICON_SIZE} uniProps={mutedIconMapping} />;
  if (task.status === "blocked")
    return <ThemedCircleAlert size={TASK_STATUS_ICON_SIZE} uniProps={mutedIconMapping} />;
  if (task.status === "review")
    return <ThemedEye size={TASK_STATUS_ICON_SIZE} uniProps={mutedIconMapping} />;
  return <ThemedCircle size={TASK_STATUS_ICON_SIZE} uniProps={mutedIconMapping} />;
}

function ChecklistCheckbox({
  task,
  completed,
  running,
  disabled,
  mutate,
  onLongPress,
}: {
  task: AgentTaskItem;
  completed: boolean;
  running: boolean;
  disabled: boolean;
  mutate: (input: ChecklistMutation) => void;
  onLongPress?: () => void;
}) {
  const touch = useVortonTouch();
  const toggle = useCallback(() => {
    if (!task.id) return;
    mutate({
      operation: "update",
      id: task.id,
      expectedTask: task,
      status: completed ? "pending" : "completed",
    });
  }, [task, completed, mutate]);
  const checkboxState = useMemo(() => ({ checked: completed, disabled }), [completed, disabled]);
  const incompleteIcon = running ? TASK_RUNNING_ICON : inactiveTaskIcon(task.status);
  return (
    <Button
      variant="ghost"
      size="sm"
      style={[styles.checkbox, touch && styles.touchCheckbox]}
      accessibilityRole="checkbox"
      aria-checked={completed}
      accessibilityState={checkboxState}
      accessibilityLabel={`${completed ? "Reopen" : "Complete"} ${task.text}`}
      disabled={disabled}
      onPress={toggle}
      onLongPress={onLongPress}
      dataSet={COMPACT_COLUMN_DATA}
      leftIcon={completed ? CHECK_ICON : incompleteIcon}
    />
  );
}

const styles = StyleSheet.create((theme) => ({
  monitorBar: {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    justifyContent: "space-between",
    gap: theme.spacing[2],
    paddingHorizontal: theme.spacing[3],
    paddingTop: theme.spacing[1],
    paddingBottom: theme.spacing[1.5],
    borderBottomWidth: theme.borderWidth[1],
    borderBottomColor: theme.colors.divider,
  },
  monitorControls: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[1],
    flexShrink: 0,
  },
  splitBody: {
    flexDirection: "row",
    alignItems: "flex-start",
  },
  mainPane: {
    flex: 1,
    minWidth: 0,
  },
  emptyInbox: {
    paddingHorizontal: theme.spacing[3],
    paddingVertical: theme.spacing[4],
    alignItems: "center",
  },
  emptyInboxText: {
    fontSize: theme.fontSize.sm,
    color: theme.colors.foregroundMuted,
  },
  validateSection: {
    marginTop: theme.spacing[1],
    paddingTop: theme.spacing[1.5],
    borderTopWidth: theme.borderWidth[1],
    borderTopColor: theme.colors.divider,
  },
  archivedSection: {
    marginTop: theme.spacing[1],
    borderTopWidth: theme.borderWidth[1],
    borderTopColor: theme.colors.divider,
  },
  sectionHeader: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: theme.spacing[2],
    paddingHorizontal: theme.spacing[3],
    paddingBottom: theme.spacing[1],
  },
  sectionTitleRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    flex: 1,
    minWidth: 0,
  },
  validateDot: {
    width: 7,
    height: 7,
    borderRadius: 4,
    backgroundColor: theme.colors.statusDotSuccess,
    flexShrink: 0,
  },
  sectionTitle: {
    fontSize: theme.fontSize.sm,
    fontWeight: theme.fontWeight.medium,
    color: theme.colors.statusSuccess,
  },
  foldStallDot: {
    width: 6,
    height: 6,
    borderRadius: 3,
    flexShrink: 0,
  },
  foldStallAmber: {
    backgroundColor: theme.colors.statusDotWarning,
  },
  foldStallRed: {
    backgroundColor: theme.colors.statusDotDanger,
  },
  title: { flex: 1, minWidth: 0 },
  compactRowWrap: { width: "100%" },
  compactExtrasRow: {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    gap: 6,
    paddingLeft: 34,
    paddingRight: theme.spacing[3],
    paddingBottom: theme.spacing[1.5],
  },
  readyTitle: { color: theme.colors.foreground },
  progress: {
    flexShrink: 0,
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
    fontVariant: ["tabular-nums"],
  },
  running: { color: theme.colors.foreground },
  doneFoldButton: {
    borderRadius: theme.borderRadius.md,
    ...hoverStyle({ backgroundColor: theme.colors.hoverFillSubtle }),
  },
  doneFold: { flex: 1, minWidth: 0, color: theme.colors.foregroundMuted },
  completed: { color: theme.colors.foregroundExtraMuted, textDecorationLine: "line-through" },
  active: { backgroundColor: theme.colors.surface2, borderRadius: theme.borderRadius.md },
  checkbox: {
    width: "100%",
    height: LIST_ROW_ACTION_SIZE,
    minHeight: LIST_ROW_ACTION_SIZE,
    paddingHorizontal: 0,
    paddingVertical: 0,
    borderRadius: theme.borderRadius.md,
  },
  touchCheckbox: { height: LIST_ROW_TOUCH_ACTION_SIZE, minHeight: LIST_ROW_TOUCH_ACTION_SIZE },
}));
