import { TaskCardRow, TaskCardRowAction, TaskCardRowIcon } from "@/agent-stream/task-card-row";
import { TruncatedText } from "@/components/ui/truncated-text";
import { useCardDisclosure } from "@/agent-stream/use-card-disclosure";
import { CardDisclosure } from "@/agent-stream/card-disclosure";
import { useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { StyleSheet as RNStyleSheet, Text, View } from "react-native";
import {
  BrushCleaning,
  Check,
  ChevronDown,
  ChevronRight,
  Circle,
  CircleAlert,
  Eye,
  Pencil,
  Plus,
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
import { LIST_ROW_ACTION_SIZE, LIST_ROW_TOUCH_ACTION_SIZE } from "@/styles/list-row-metrics";
import { StatusRing } from "@/components/status-ring";
import type { Theme } from "@/styles/theme";
import { ReviewTaskBadge } from "@/task-checklist/review-badge";
import { BlockedTaskBadge } from "@/task-checklist/blocked-badge";
import { Button } from "@/components/ui/button";
import { CountBadge } from "@/components/ui/count-badge";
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
import { arrangeChecklist, foldsDoneSteps, stepsAwaitingAnswers } from "./plan-order";
import { PressHighlight } from "@/components/ui/press-highlight";
import { hoverStyle } from "@/styles/hover";

interface ChecklistCardProps {
  serverId: string;
  agentId: string;
  tasks: AgentTaskItem[] | undefined;
}
type EditorState = { open: false } | { open: true; task: AgentTaskItem | null };
const EMPTY_TASKS: AgentTaskItem[] = [];
// Task status glyphs run smaller than the Button's default icon so the checklist matches the
// sidebar's compact status column: a 12px Lucide circle draws a 10px ring, the same footprint
// as the status ring scaled to 80%.
const TASK_STATUS_ICON_SIZE = 12;
// A plain React Native sheet with no theme reads, so this static element is safe at module
// scope. Its name deliberately avoids the `*Styles` suffix the Unistyles module-scope rule flags.
const compactRingSheet = RNStyleSheet.create({ ring: { transform: [{ scale: 0.8 }] } });
const TASK_RUNNING_ICON = (
  <View style={compactRingSheet.ring}>
    <StatusRing variant="task" />
  </View>
);
const COMPACT_COLUMN_DATA = { vortonRowHandle: "true" };
type StatusGlyph = typeof Circle;
// Button calls a one-argument function with its themed icon color, which lets us pick the size.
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
function inactiveTaskIcon(status: AgentTaskItem["status"]) {
  if (status === "blocked") return BLOCKED_ICON;
  if (status === "review") return REVIEW_ICON;
  return PENDING_ICON;
}
const taskKey = (task: AgentTaskItem, index: number) =>
  `${task.source ?? "provider"}:${task.id ?? index}`;

export function ChecklistCard({
  serverId,
  agentId,
  tasks: allTasks = EMPTY_TASKS,
}: ChecklistCardProps) {
  const { t } = useTranslation();
  const client = useHostRuntimeClient(serverId);
  const connected = useHostRuntimeIsConnected(serverId);
  const [expanded, setExpanded] = useCardDisclosure("tasks");
  const toggleExpanded = useCallback(() => setExpanded((value) => !value), [setExpanded]);
  const [editor, setEditor] = useState<EditorState>({ open: false });
  // Agents manage the checklist; adding, editing, completion toggles and reordering wait for this mode.
  const [editMode, setEditMode] = useState(false);
  const toggleEditMode = useCallback(() => setEditMode((value) => !value), []);
  const { supported, supportsBlocked, supportsReview, readOnly, questions } = useSessionStore(
    useShallow((state) => {
      const session = state.sessions[serverId];
      const agent = session?.agents.get(agentId) ?? session?.agentDetails.get(agentId);
      return {
        supported: session?.serverInfo?.features?.agentChecklistMutations === true,
        supportsBlocked: session?.serverInfo?.features?.checklistBlockedStatus === true,
        supportsReview: session?.serverInfo?.features?.checklistReviewStatus === true,
        readOnly: !agent || agent.archivedAt != null,
        questions: agent?.questions,
      };
    }),
  );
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
  // Deletes run one at a time because each one rewrites dependency links, so hide the whole
  // batch at once instead of letting each broadcast remove one row. Anything left after an
  // error reappears with the error.
  const [clearing, setClearing] = useState<ReadonlySet<string> | null>(null);
  const tasks = useMemo(
    () =>
      clearing
        ? allTasks.filter((task) => !(task.source === "vorteo" && clearing.has(task.id ?? "")))
        : allTasks,
    [allTasks, clearing],
  );
  const clearCompleted = useCallback(() => {
    const ids = allTasks.filter(canClearTask).flatMap((task) => (task.id ? [task.id] : []));
    if (ids.length === 0) return;
    // Clearing deletes for good, so it asks first, as deleting one task in the editor does.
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
  }, [clearTasks, allTasks, reportError]);
  const canMutate = connected && !readOnly && !mutation.isPending && !clearMutation.isPending;
  const editing = editMode && !readOnly;
  const awaitingAnswer = useMemo(() => stepsAwaitingAnswers(questions), [questions]);
  const progress = checklistProgress(tasks);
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
  if (tasks.length === 0) return null;
  if (!supported) return <AgentTaskList inline tasks={tasks} />;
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
          <TaskCardActions>
            {editing ? (
              <TaskCardAction
                iconOnly
                disabled={!canMutate}
                onPress={add}
                testID="checklist-add"
                accessibilityLabel="Add task"
                leftIcon={Plus}
              />
            ) : null}
            <ClearCompletedButton
              available={allTasks.some(canClearTask)}
              pending={clearMutation.isPending}
              disabled={!canMutate}
              onPress={clearCompleted}
            />
            <TaskCardAction
              iconOnly
              selected={editing}
              disabled={readOnly}
              onPress={toggleEditMode}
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
        </TaskCardHeader>

        {expanded && tasks.length > 0 ? (
          <ChecklistRows
            tasks={tasks}
            canMutate={canMutate}
            editing={editing}
            awaitingAnswer={awaitingAnswer}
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

function ClearCompletedButton({
  available,
  pending,
  disabled,
  onPress,
}: {
  available: boolean;
  pending: boolean;
  disabled: boolean;
  onPress: () => void;
}) {
  if (!available && !pending) return null;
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

function ChecklistRows({
  tasks,
  canMutate,
  editing,
  awaitingAnswer,
  open,
  sendMutation,
  reorder,
}: {
  tasks: AgentTaskItem[];
  canMutate: boolean;
  editing: boolean;
  /** Steps an open question is holding up; they lead the list outside edit mode. */
  awaitingAnswer: ReadonlySet<string>;
  open: (task: AgentTaskItem) => void;
  sendMutation: (input: ChecklistMutation) => void;
  reorder: (input: ChecklistMutation) => Promise<unknown>;
}) {
  const managed = useMemo(
    () => tasks.filter((task) => task.source === "vorteo" && task.id),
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
      // Do not overwrite a newer order or membership received during the gesture.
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
  const renderRow = useCallback(
    (info: DraggableRenderItemInfo<AgentTaskItem>) => (
      <ChecklistRow
        info={info}
        canMutate={canMutate}
        canReorder={editing && canMutate && managed.length > 1}
        editing={editing}
        open={open}
        mutate={sendMutation}
      />
    ),
    [canMutate, editing, managed.length, open, sendMutation],
  );

  // Outside edit mode the list reads as a plan: a step waiting on the owner's answer first, the
  // steps still to do in their order, and done steps folded behind one line. Editing shows the
  // plain order, so a drag moves a step exactly where the owner sees it.
  const arranged = useMemo(() => arrangeChecklist(tasks, awaitingAnswer), [tasks, awaitingAnswer]);
  const folds = !editing && foldsDoneSteps(arranged);
  const [doneOpen, setDoneOpen] = useState(false);
  const toggleDone = useCallback(() => setDoneOpen((value) => !value), []);
  const shown = useMemo(() => {
    if (editing) return tasks;
    return [...arranged.needsYou, ...arranged.ahead, ...(folds ? [] : arranged.done)];
  }, [arranged, editing, folds, tasks]);

  return (
    <>
      <DraggableList
        data={shown}
        keyExtractor={taskKey}
        renderItem={renderRow}
        onDragBegin={begin}
        onDragEnd={drop}
        onDragRelease={release}
        scrollEnabled={false}
        // The whole row is the activator: pointers drag after a short move, fingers after a
        // short hold, so taps on its buttons and card scrolling keep working.
        useDragHandle
        touchActivation="hold"
      />
      {folds ? (
        <DoneStepsFold count={arranged.done.length} expanded={doneOpen} onPress={toggleDone} />
      ) : null}
      {folds && doneOpen ? (
        <DraggableList
          data={arranged.done}
          keyExtractor={taskKey}
          renderItem={renderRow}
          // Done steps are only reordered in edit mode, which shows the plain list.
          onDragEnd={ignoreDrop}
          scrollEnabled={false}
          useDragHandle
        />
      ) : null}
    </>
  );
}

const ignoreDrop = () => {};

/** The line done steps fold behind while some of the plan is still to do. It opens them in place. */
function DoneStepsFold({
  count,
  expanded,
  onPress,
}: {
  count: number;
  expanded: boolean;
  onPress: () => void;
}) {
  const label = `${count} done`;
  const accessibilityState = useMemo(() => ({ expanded }), [expanded]);
  const Chevron = expanded ? ThemedChevronDown : ThemedChevronRight;
  return (
    <PressHighlight
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityState={accessibilityState}
      aria-expanded={expanded}
      testID="checklist-done-fold"
      onPress={onPress}
      style={styles.doneFoldButton}
      highlightStyle={styles.active}
    >
      <TaskCardRow>
        <TaskCardRowIcon>
          <Chevron size={TASK_STATUS_ICON_SIZE + 2} uniProps={mutedIconMapping} />
        </TaskCardRowIcon>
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

/** A muted percentage for partly done work; nothing for finished or untracked items. */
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

function ChecklistRow({
  info,
  canMutate,
  canReorder,
  editing,
  open,
  mutate,
}: {
  info: DraggableRenderItemInfo<AgentTaskItem>;
  canMutate: boolean;
  canReorder: boolean;
  editing: boolean;
  open: (task: AgentTaskItem) => void;
  mutate: (input: ChecklistMutation) => void;
}) {
  const task = info.item;
  const completed = task.completed || task.status === "completed";
  const blocked = !completed && task.status === "blocked";
  const review = !completed && task.status === "review";
  const running = !completed && task.status === "in_progress";
  const title = running && task.activeForm ? task.activeForm : task.text;
  const managed = task.source === "vorteo" && Boolean(task.id);
  const details = useCallback(() => open(task), [open, task]);
  const dragDisabled = !managed || !canReorder;
  // Native buttons own their touches, so they forward a hold to the row's drag.
  const holdToDrag = isNative && !dragDisabled ? info.drag : undefined;
  return (
    <ListDragRow info={info} disabled={dragDisabled} testID={`checklist-drag-${task.id}`}>
      <TaskCardRow style={info.isActive && styles.active} testID={`checklist-row-${task.id}`}>
        <TaskCardRowIcon>
          {editing ? (
            <ChecklistCheckbox
              task={task}
              completed={completed}
              running={running}
              disabled={!managed || !canMutate}
              mutate={mutate}
              onLongPress={holdToDrag}
            />
          ) : (
            <ChecklistStatusIcon task={task} completed={completed} running={running} />
          )}
        </TaskCardRowIcon>
        <TruncatedText
          numberOfLines={1}
          tooltipLabel={task.text}
          tooltipDescription={checklistRowTooltip(task, title)}
          style={[
            taskCardStyles.rowText,
            styles.title,
            running && styles.running,
            completed && styles.completed,
          ]}
        >
          {title}
        </TruncatedText>
        <ChecklistRowProgress task={task} />
        {blocked ? <BlockedTaskBadge task={task} /> : null}
        {review ? <ReviewTaskBadge task={task} /> : null}
        {editing ? (
          <TaskCardRowAction
            accessibilityLabel={`Details for ${task.text}`}
            onPress={details}
            onLongPress={holdToDrag}
            leftIcon={Pencil}
          />
        ) : null}
      </TaskCardRow>
    </ListDragRow>
  );
}

/** Outside edit mode the status is passive, matching the checkbox glyph without a press target. */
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

/** The check mark fills the leading icon column, beside its text like a sidebar status circle. */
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
      // Touch keeps the 44px height but the narrower leading column, like a row handle.
      dataSet={COMPACT_COLUMN_DATA}
      leftIcon={completed ? CHECK_ICON : incompleteIcon}
    />
  );
}

const styles = StyleSheet.create((theme) => ({
  title: { flex: 1, minWidth: 0 },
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
