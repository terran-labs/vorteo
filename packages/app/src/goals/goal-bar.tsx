import { useCardDisclosure } from "@/agent-stream/use-card-disclosure";
import { CardDisclosure, CollapsibleCardBody } from "@/agent-stream/card-disclosure";
import { CardTriageStrip, type CardHeaderSummary } from "@/agent-stream/card-triage-strip";
import { TaskCardIcon } from "@/agent-stream/task-card-icon";
import {
  TaskCard,
  TaskCardHeader,
  TaskCardActions,
  TaskCardAction,
} from "@/agent-stream/task-card";
import { useVortonTouch } from "@/vorton-touch";
import { useGoalElapsed } from "./use-goal-elapsed";
import { Text, View } from "react-native";
import { useCallback, useMemo, useState } from "react";
import {
  Archive,
  ChevronDown,
  ChevronRight,
  Pause,
  Pencil,
  Play,
  RotateCcw,
} from "lucide-react-native";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import { Button } from "@/components/ui/button";
import { LinkedText } from "@/components/ui/linked-text";
import { PressHighlight } from "@/components/ui/press-highlight";
import { useIsCompactFormFactor } from "@/constants/layout";
import type { Theme } from "@/styles/theme";
import { formatTimeAgo } from "@/utils/time";
import { goalStatusLabel, isGoalContinuationEnabled, formatGoalElapsed } from "./goal-presentation";
import { useArchivedGoals, type ArchivedGoalEntry } from "./goal-history";
import type { AgentGoalControl } from "./use-agent-goal";
import type { GoalQueueNotice } from "./goal-presentation";

const ThemedChevronDown = withUnistyles(ChevronDown);
const ThemedChevronRight = withUnistyles(ChevronRight);
const ThemedRotateCcw = withUnistyles(RotateCcw);
const mutedIcon = (theme: Theme) => ({ color: theme.colors.foregroundMuted });

interface GoalBarProps {
  control: AgentGoalControl;
  onExpand: () => void;
  queueNotice?: GoalQueueNotice | null;
  onReviewMessages?: () => void;
}

function buildGoalElapsedSummary(
  elapsed: number,
  goalStatus: string | undefined,
  paused: boolean,
  needsAttention: boolean,
): CardHeaderSummary {
  const formatted = formatGoalElapsed(elapsed);
  const narrow = formatGoalElapsed(elapsed, true);
  if (needsAttention) {
    return {
      pills: [
        {
          tone: "needs_input",
          mark: "needs_input",
          label: formatted,
          narrowLabel: narrow,
          accessibilityLabel: `Goal needs attention: ${formatted}`,
          testID: "agent-goal-elapsed",
        },
      ],
      accessibilityLabel: `Goal needs attention: ${formatted}`,
    };
  }
  if (goalStatus === "complete") {
    return {
      pills: [
        {
          tone: "quiet",
          mark: null,
          label: formatted,
          narrowLabel: narrow,
          accessibilityLabel: `Goal complete: ${formatted}`,
          testID: "agent-goal-elapsed",
        },
      ],
      accessibilityLabel: `Goal complete: ${formatted}`,
    };
  }
  if (paused) {
    return {
      pills: [
        {
          tone: "waiting",
          mark: "waiting",
          label: `Paused · ${formatted}`,
          narrowLabel: narrow,
          accessibilityLabel: `Goal paused: ${formatted}`,
          testID: "agent-goal-elapsed",
        },
      ],
      accessibilityLabel: `Goal paused: ${formatted}`,
    };
  }
  return {
    pills: [
      {
        tone: "running",
        mark: "running",
        label: formatted,
        narrowLabel: narrow,
        accessibilityLabel: `Goal elapsed time: ${formatted}`,
        testID: "agent-goal-elapsed",
      },
    ],
    accessibilityLabel: `Goal elapsed time: ${formatted}`,
  };
}

function GoalBarBody({
  control,
  paused,
  compact,
  archivedEntries,
  archivedOpen,
  archivedPending,
  onToggleArchived,
  onArchiveGoal,
  onRestoreGoal,
}: {
  control: AgentGoalControl;
  paused: boolean;
  compact: boolean;
  archivedEntries: readonly ArchivedGoalEntry[];
  archivedOpen: boolean;
  archivedPending: boolean;
  onToggleArchived: () => void;
  onArchiveGoal: () => void;
  onRestoreGoal: (entry: ArchivedGoalEntry) => void;
}) {
  const goal = control.state?.goal;
  return (
    <>
      {goal && !paused ? (
        <Text style={styles.help}>Pause goal prevents the goal from continuing automatically.</Text>
      ) : null}
      {goal?.objective ? (
        <LinkedText style={styles.objective} selectable>
          {goal.objective}
        </LinkedText>
      ) : null}
      {control.error ? (
        <View style={styles.errorRow}>
          <Text accessibilityRole="alert" style={styles.error}>
            {control.error}
          </Text>
          <Button
            variant="ghost"
            size="sm"
            disabled={!control.connected || control.refreshing}
            onPress={control.refresh}
          >
            Refresh
          </Button>
        </View>
      ) : null}
      {compact && goal ? (
        <GoalArchiveAction onArchive={onArchiveGoal} disabled={!control.canMutate} labeled />
      ) : null}
      {archivedEntries.length > 0 ? (
        <ArchivedGoalsAccordion
          entries={archivedEntries}
          expanded={archivedOpen}
          disabled={!control.canMutate || archivedPending}
          onToggle={onToggleArchived}
          onRestore={onRestoreGoal}
        />
      ) : null}
    </>
  );
}

export function GoalBar({ control, onExpand, queueNotice, onReviewMessages }: GoalBarProps) {
  const compact = useIsCompactFormFactor();
  const [expanded, setExpanded] = useCardDisclosure("goal");
  const toggleExpanded = useCallback(() => setExpanded((value) => !value), [setExpanded]);
  const elapsed = useGoalElapsed(control.state, control.connected);
  const notice = control.connected && !control.error ? queueNotice : null;
  const fixedNotice = useMemo(
    () => (
      <GoalQueueExplanation
        visible={expanded}
        notice={notice}
        onExpand={onExpand}
        onReviewMessages={onReviewMessages}
      />
    ),
    [expanded, notice, onExpand, onReviewMessages],
  );
  const goal = control.state?.goal;
  const hasGoal = !!goal;
  const paused = !isGoalContinuationEnabled(control.state);
  const elapsedTriage = useMemo(() => {
    if (!hasGoal) return null;
    const needsAttention = Boolean(notice?.action) || goal?.status === "blocked";
    const summary = buildGoalElapsedSummary(elapsed, goal?.status, paused, needsAttention);
    return <CardTriageStrip summary={summary} />;
  }, [elapsed, goal?.status, hasGoal, notice?.action, paused]);
  const [archivedOpen, setArchivedOpen] = useState(false);
  const toggleArchived = useCallback(() => setArchivedOpen((v) => !v), []);
  const archivedHistory = useArchivedGoals(control.serverId, control.agentId);

  const handleArchiveGoal = useCallback(() => {
    const current = control.state?.goal;
    void (async () => {
      if (current?.objective) {
        await archivedHistory.pushArchived({
          objective: current.objective,
          status: current.status,
        });
      }
      await control.mutate({ kind: "clear" });
    })().catch(() => {});
  }, [archivedHistory, control]);

  const handleRestoreGoal = useCallback(
    (entry: ArchivedGoalEntry) => {
      void (async () => {
        await control.mutate({
          kind: "set",
          input: { objective: entry.objective, status: "active" },
        });
        await archivedHistory.removeArchived(entry.id);
      })().catch(() => {});
    },
    [archivedHistory, control],
  );

  if (!control.supported) return null;
  if (!goal && !control.error && !queueNotice && archivedHistory.entries.length === 0) return null;
  const label = notice || !goal ? "Goal" : goalBarLabel(control);

  return (
    <TaskCard testID="agent-goal-bar" bodyVisible={expanded} notice={fixedNotice}>
      <TaskCardHeader>
        <CardDisclosure
          icon={HEADING_ICON}
          title={label}
          status={goalNoticeStatus(notice)}
          expanded={expanded}
          onPress={toggleExpanded}
          triage={elapsedTriage}
          wideTriage
          testID="agent-goal-toggle"
        />
        <GoalActions
          control={control}
          onExpand={onExpand}
          onArchive={handleArchiveGoal}
          compact={compact}
        />
      </TaskCardHeader>

      <CollapsibleCardBody expanded={expanded} testID="agent-goal-body">
        <GoalBarBody
          control={control}
          paused={paused}
          compact={compact}
          archivedEntries={archivedHistory.entries}
          archivedOpen={archivedOpen}
          archivedPending={archivedHistory.pending}
          onToggleArchived={toggleArchived}
          onArchiveGoal={handleArchiveGoal}
          onRestoreGoal={handleRestoreGoal}
        />
      </CollapsibleCardBody>
    </TaskCard>
  );
}

function goalNoticeStatus(notice: GoalQueueNotice | null | undefined) {
  return notice?.action ? notice.status : undefined;
}

function GoalQueueExplanation({
  visible,
  notice,
  onExpand,
  onReviewMessages,
}: {
  visible: boolean;
  notice: GoalQueueNotice | null | undefined;
  onExpand: () => void;
  onReviewMessages?: () => void;
}) {
  const touch = useVortonTouch();
  if (!visible || !notice) return null;
  return (
    <View testID="agent-goal-notice" style={[styles.errorRow, styles.notice]}>
      <Text
        accessibilityRole={notice.action ? "alert" : undefined}
        style={notice.action ? styles.error : styles.help}
      >
        {notice.message}
      </Text>
      {notice.action ? (
        <Button
          variant="ghost"
          size="sm"
          style={[styles.recoveryAction, touch && styles.touch]}
          testID="agent-goal-review"
          onPress={notice.action === "goal" ? onExpand : onReviewMessages}
        >
          {notice.action === "goal" ? "Review goal" : "Review queued messages"}
        </Button>
      ) : null}
    </View>
  );
}

function GoalActions({
  control,
  onExpand,
  onArchive,
  compact,
}: Pick<GoalBarProps, "control" | "onExpand"> & {
  onArchive: () => void;
  compact: boolean;
}) {
  const goal = control.state?.goal;
  const paused = !isGoalContinuationEnabled(control.state);
  const action = paused ? "Resume goal" : "Pause goal";
  const pauseHint = "Prevents the goal from continuing automatically.";
  const mutate = control.mutate;
  const toggle = useCallback(() => {
    const status = isGoalContinuationEnabled(control.state) ? "paused" : "active";
    void mutate({ kind: "set", input: { status } }).catch(() => {});
  }, [mutate, control.state]);
  return (
    <TaskCardActions>
      {!compact && goal ? (
        <GoalArchiveAction onArchive={onArchive} disabled={!control.canMutate} />
      ) : null}
      <TaskCardAction
        iconOnly
        accessibilityLabel="Edit goal"
        testID="agent-goal-expand"
        leftIcon={Pencil}
        onPress={onExpand}
      />
      <TaskCardAction
        iconOnly
        accessibilityLabel={action}
        accessibilityHint={paused ? "Allows the goal to continue automatically." : pauseHint}
        testID="agent-goal-pause-resume"
        leftIcon={paused ? Play : Pause}
        disabled={!control.canMutate || !goal}
        loading={control.pending}
        onPress={toggle}
      />
    </TaskCardActions>
  );
}

function GoalArchiveAction({
  onArchive,
  disabled,
  labeled = false,
}: {
  onArchive: () => void;
  disabled: boolean;
  labeled?: boolean;
}) {
  return (
    <TaskCardAction
      iconOnly={!labeled}
      disabled={disabled}
      accessibilityLabel="Archive goal"
      testID="agent-goal-archive"
      leftIcon={Archive}
      accessibilityHint="Moves the current goal into the collapsed Archived history section so you can restore it later."
      onPress={onArchive}
    >
      {labeled ? "Archive goal" : null}
    </TaskCardAction>
  );
}

function ArchivedGoalRow({
  entry,
  disabled,
  onRestore,
}: {
  entry: ArchivedGoalEntry;
  disabled: boolean;
  onRestore: (entry: ArchivedGoalEntry) => void;
}) {
  const restore = useCallback(() => onRestore(entry), [entry, onRestore]);
  return (
    <View style={styles.archivedGoalRow} testID={`goal-archived-${entry.id}`}>
      <View style={styles.archivedGoalBody}>
        <Text style={styles.archivedGoalText} numberOfLines={2}>
          {entry.objective}
        </Text>
        <Text style={styles.archivedGoalMeta}>
          {`Archived ${formatTimeAgo(new Date(entry.archivedAt))}`}
        </Text>
      </View>
      <PressHighlight
        onPress={restore}
        disabled={disabled}
        style={styles.restoreButton}
        accessibilityRole="button"
        accessibilityLabel={`Restore goal: ${entry.objective}`}
        testID={`goal-restore-${entry.id}`}
      >
        <ThemedRotateCcw size={12} uniProps={mutedIcon} />
        <Text style={styles.restoreButtonText}>Restore</Text>
      </PressHighlight>
    </View>
  );
}

function ArchivedGoalsAccordion({
  entries,
  expanded,
  disabled,
  onToggle,
  onRestore,
}: {
  entries: readonly ArchivedGoalEntry[];
  expanded: boolean;
  disabled: boolean;
  onToggle: () => void;
  onRestore: (entry: ArchivedGoalEntry) => void;
}) {
  return (
    <View style={styles.archivedSection} testID="goal-archived-section">
      <PressHighlight
        onPress={onToggle}
        style={styles.archivedToggle}
        accessibilityRole="button"
        accessibilityLabel={`Archived (${entries.length})`}
        testID="goal-archived-fold"
      >
        {expanded ? (
          <ThemedChevronDown size={13} uniProps={mutedIcon} />
        ) : (
          <ThemedChevronRight size={13} uniProps={mutedIcon} />
        )}
        <Text style={styles.archivedTitle}>{`Archived (${entries.length})`}</Text>
      </PressHighlight>
      {expanded
        ? entries.map((entry) => (
            <ArchivedGoalRow
              key={entry.id}
              entry={entry}
              disabled={disabled}
              onRestore={onRestore}
            />
          ))
        : null}
    </View>
  );
}

function goalBarLabel(control: AgentGoalControl): string {
  if (!control.connected) return "Goal offline";
  if (control.error) return "Goal needs attention";
  return goalStatusLabel(control.state);
}

const styles = StyleSheet.create((theme) => ({
  help: { color: theme.colors.foregroundMuted, fontSize: theme.fontSize.sm },
  objective: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
  },
  touch: { minWidth: 44, minHeight: 44 },
  errorRow: { alignItems: "flex-start", gap: theme.spacing[1] },
  notice: { paddingHorizontal: 12, paddingBottom: 4 },
  recoveryAction: { alignSelf: "flex-end" },
  error: {
    alignSelf: "stretch",
    color: theme.colors.destructive,
    fontSize: theme.fontSize.sm,
  },
  archivedSection: {
    marginTop: theme.spacing[1.5],
    paddingTop: theme.spacing[1.5],
    borderTopWidth: theme.borderWidth[1],
    borderTopColor: theme.colors.divider,
    gap: theme.spacing[1],
  },
  archivedToggle: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
    paddingVertical: 2,
  },
  archivedTitle: {
    fontSize: theme.fontSize.sm,
    color: theme.colors.foregroundMuted,
  },
  archivedGoalRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: theme.spacing[2],
    paddingVertical: 4,
  },
  archivedGoalBody: { flex: 1, minWidth: 0, gap: 2 },
  archivedGoalText: {
    fontSize: theme.fontSize.sm,
    color: theme.colors.foregroundExtraMuted,
  },
  archivedGoalMeta: {
    fontSize: 11,
    color: theme.colors.foregroundExtraMuted,
  },
  restoreButton: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    paddingHorizontal: 8,
    paddingVertical: 4,
    borderRadius: theme.borderRadius.md,
    backgroundColor: theme.colors.surface2,
  },
  restoreButtonText: {
    fontSize: 11,
    color: theme.colors.foregroundMuted,
  },
}));

const HEADING_ICON = <TaskCardIcon kind="goal" />;
