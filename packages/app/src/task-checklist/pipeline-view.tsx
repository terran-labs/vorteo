import { useCallback, useMemo } from "react";
import { Text, View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { Archive } from "lucide-react-native";
import type { AgentTaskItem } from "@getpaseo/protocol/agent-types";
import type { ChecklistMutation } from "@getpaseo/protocol/task-checklist";
import { Button } from "@/components/ui/button";
import { PressHighlight } from "@/components/ui/press-highlight";
import { ScrollView } from "@/components/ui/scroll-view";
import { StatusBadge } from "@/components/ui/status-badge";
import { hoverStyle } from "@/styles/hover";
import {
  buildPipelineColumns,
  computeTaskTiming,
  evaluateTaskTelemetry,
  extractLinkedAgentId,
  extractTaskLinks,
  isReadyToValidateTask,
  resolveTaskCategory,
  type LinkedAgentSnapshot,
} from "./monitor-model";
import { TaskLinkedAgentChip, TaskTimingBadge } from "./row-telemetry";
import { TaskLinksMedia } from "./task-links-media";
import { BeforeAfterWipe } from "./before-after-wipe";
import { InlineFactoryActions } from "./row-actions";

interface ChecklistPipelineViewProps {
  serverId: string;
  coordinatorAgentId: string;
  tasks: readonly AgentTaskItem[];
  linkedAgents: ReadonlyMap<string, LinkedAgentSnapshot>;
  awaitingAnswer: ReadonlySet<string>;
  nowMs: number;
  canMutate: boolean;
  supportsArchive: boolean;
  onOpenTask: (task: AgentTaskItem) => void;
  onArchive: (ids: string[], archived: boolean) => void;
  mutate: (input: ChecklistMutation) => void;
}

function PipelineTaskCard({
  serverId,
  coordinatorAgentId,
  task,
  linkedAgents,
  nowMs,
  canMutate,
  supportsArchive,
  onOpenTask,
  onArchive,
  mutate,
}: {
  serverId: string;
  coordinatorAgentId: string;
  task: AgentTaskItem;
  linkedAgents: ReadonlyMap<string, LinkedAgentSnapshot>;
  nowMs: number;
  canMutate: boolean;
  supportsArchive: boolean;
  onOpenTask: (task: AgentTaskItem) => void;
  onArchive: (ids: string[], archived: boolean) => void;
  mutate: (input: ChecklistMutation) => void;
}) {
  const open = useCallback(() => onOpenTask(task), [onOpenTask, task]);
  const archiveOne = useCallback(() => {
    if (task.id) onArchive([task.id], true);
  }, [task.id, onArchive]);

  const linkedId = extractLinkedAgentId(task);
  const linkedAgent = linkedId ? linkedAgents.get(linkedId) : undefined;
  const telemetry = evaluateTaskTelemetry(task, linkedAgent, nowMs);
  const timing = computeTaskTiming(task, nowMs, linkedAgent);
  const category = resolveTaskCategory(task);
  const links = useMemo(() => extractTaskLinks(task), [task]);
  const ready = isReadyToValidateTask(task);
  const beforeUrl = links.latestMedia?.beforeUrl ?? null;
  const afterUrl = links.latestMedia?.url ?? null;
  const displayTitle =
    task.activeForm && task.status === "in_progress" ? task.activeForm : task.text;

  return (
    <View style={styles.card} testID={task.id ? `checklist-pipeline-card-${task.id}` : undefined}>
      <PressHighlight
        onPress={open}
        style={styles.cardPress}
        accessibilityRole="button"
        accessibilityLabel={task.text}
      >
        <View style={styles.cardMetaTop}>
          {category ? <StatusBadge label={category} size="xs" /> : null}
          {task.metadata?.priority === "urgent" ? (
            <StatusBadge label="Urgent" variant="warning" size="xs" />
          ) : null}
          {timing ? <TaskTimingBadge timing={timing} taskId={task.id} /> : null}
        </View>
        <Text style={styles.cardTitle} numberOfLines={2}>
          {displayTitle}
        </Text>
      </PressHighlight>

      {beforeUrl && afterUrl ? (
        <BeforeAfterWipe
          beforeUri={beforeUrl}
          afterUri={afterUrl}
          height={112}
          testID={task.id ? `checklist-pipeline-wipe-${task.id}` : undefined}
        />
      ) : null}

      <View style={styles.cardFooter}>
        <View style={styles.cardFooterLeft}>
          {telemetry ? <TaskLinkedAgentChip telemetry={telemetry} taskId={task.id} /> : null}
          <TaskLinksMedia links={links} taskId={task.id} taskTitle={task.text} />
        </View>

        <View style={styles.cardFooterActions}>
          {ready && supportsArchive && task.id ? (
            <Button
              size="sm"
              variant="secondary"
              disabled={!canMutate}
              onPress={archiveOne}
              leftIcon={Archive}
              testID={`checklist-pipeline-archive-${task.id}`}
            >
              Archive
            </Button>
          ) : null}
          <InlineFactoryActions
            serverId={serverId}
            coordinatorAgentId={coordinatorAgentId}
            task={task}
            linkedAgentId={linkedId}
            canMutate={canMutate}
            mutate={mutate}
          />
        </View>
      </View>
    </View>
  );
}

/**
 * Horizontal Ship-Stage Pipeline View (`Ready to Validate`, `Needs Owner / Blocked`, `In Review`,
 * `Nexus Queue & Run`, `Coding`, `Queued`) with inline Before/After wipe sliders and row actions.
 */
export function ChecklistPipelineView({
  serverId,
  coordinatorAgentId,
  tasks,
  linkedAgents,
  awaitingAnswer,
  nowMs,
  canMutate,
  supportsArchive,
  onOpenTask,
  onArchive,
  mutate,
}: ChecklistPipelineViewProps) {
  const columns = useMemo(
    () => buildPipelineColumns(tasks, awaitingAnswer),
    [tasks, awaitingAnswer],
  );

  if (columns.length === 0) {
    return (
      <View style={styles.empty} testID="checklist-pipeline-empty">
        <Text style={styles.emptyText}>No active or unvalidated tasks in the pipeline.</Text>
      </View>
    );
  }

  return (
    <ScrollView
      horizontal
      showsHorizontalScrollIndicator={false}
      contentContainerStyle={styles.board}
      testID="checklist-pipeline"
    >
      {columns.map((column) => (
        <View
          key={column.key}
          style={styles.column}
          testID={`checklist-pipeline-col-${column.key}`}
        >
          <View style={styles.columnHeader}>
            <View style={styles.columnTitleRow}>
              <View
                style={[
                  styles.colDot,
                  column.tone === "running" && styles.dotRunning,
                  column.tone === "warning" && styles.dotWarning,
                  column.tone === "success" && styles.dotSuccess,
                ]}
              />
              <Text style={styles.columnTitle} numberOfLines={1}>
                {column.label}
              </Text>
            </View>
            <Text style={styles.columnCount}>{column.tasks.length}</Text>
          </View>

          <View style={styles.columnCards}>
            {column.tasks.map((task) => (
              <PipelineTaskCard
                key={task.id ?? task.text}
                serverId={serverId}
                coordinatorAgentId={coordinatorAgentId}
                task={task}
                linkedAgents={linkedAgents}
                nowMs={nowMs}
                canMutate={canMutate}
                supportsArchive={supportsArchive}
                onOpenTask={onOpenTask}
                onArchive={onArchive}
                mutate={mutate}
              />
            ))}
          </View>
        </View>
      ))}
    </ScrollView>
  );
}

const styles = StyleSheet.create((theme) => ({
  empty: {
    paddingHorizontal: theme.spacing[3],
    paddingVertical: theme.spacing[4],
    alignItems: "center",
  },
  emptyText: {
    fontSize: theme.fontSize.sm,
    color: theme.colors.foregroundMuted,
  },
  board: {
    flexDirection: "row",
    alignItems: "flex-start",
    gap: theme.spacing[2],
    paddingHorizontal: theme.spacing[3],
    paddingVertical: theme.spacing[2],
  },
  column: {
    width: 248,
    borderRadius: theme.borderRadius.md,
    backgroundColor: theme.colors.surface1,
    borderWidth: theme.borderWidth[1],
    borderColor: theme.colors.divider,
    padding: theme.spacing[2],
    gap: theme.spacing[2],
  },
  columnHeader: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: theme.spacing[2],
    paddingBottom: theme.spacing[1],
    borderBottomWidth: theme.borderWidth[1],
    borderBottomColor: theme.colors.divider,
  },
  columnTitleRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    flex: 1,
    minWidth: 0,
  },
  colDot: {
    width: 7,
    height: 7,
    borderRadius: 4,
    backgroundColor: theme.colors.foregroundExtraMuted,
  },
  dotRunning: { backgroundColor: theme.colors.statusDotRunning },
  dotWarning: { backgroundColor: theme.colors.statusDotWarning },
  dotSuccess: { backgroundColor: theme.colors.statusDotSuccess },
  columnTitle: {
    fontSize: theme.fontSize.sm,
    fontWeight: theme.fontWeight.medium,
    color: theme.colors.foreground,
  },
  columnCount: {
    fontSize: theme.fontSize.sm,
    color: theme.colors.foregroundMuted,
    fontVariant: ["tabular-nums"],
  },
  columnCards: {
    gap: theme.spacing[2],
  },
  card: {
    borderRadius: theme.borderRadius.md,
    backgroundColor: theme.colors.surface2,
    borderWidth: theme.borderWidth[1],
    borderColor: theme.colors.border,
    padding: theme.spacing[2],
    gap: theme.spacing[1.5],
  },
  cardPress: {
    gap: theme.spacing[1],
    borderRadius: theme.borderRadius.sm,
    ...hoverStyle({ opacity: 0.92 }),
  },
  cardMetaTop: {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    gap: 4,
  },
  cardTitle: {
    fontSize: theme.fontSize.sm,
    color: theme.colors.foreground,
    lineHeight: 18,
  },
  cardFooter: {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 4,
  },
  cardFooterLeft: {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    gap: 4,
    flex: 1,
    minWidth: 0,
  },
  cardFooterActions: {
    flexDirection: "row",
    alignItems: "center",
    gap: 2,
    flexShrink: 0,
  },
}));
