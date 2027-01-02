import type { AgentTaskItem } from "@getpaseo/protocol/agent-types";
import { useCallback, useMemo, useState } from "react";
import { Text, View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { Button } from "@/components/ui/button";
import { PressHighlight } from "@/components/ui/press-highlight";
import { ScrollView } from "@/components/ui/scroll-view";
import { CategoryRail } from "@/task-checklist/category-rail";
import type { CategorySummary } from "@/task-checklist/monitor-model";
import { ChecklistWaterfall } from "@/task-checklist/waterfall-view";
import {
  buildGlobalGanttSwimlanes,
  type GlobalGanttSwimlane,
  type GlobalSessionSource,
  type GlobalTaskRow,
} from "./model";

function GanttSwimlaneCard({
  lane,
  nowMs,
  compact,
  onSelectThread,
}: {
  lane: GlobalGanttSwimlane;
  nowMs: number;
  compact: boolean;
  onSelectThread: (serverId: string, agentId: string) => void;
}) {
  const openThread = useCallback(
    () => onSelectThread(lane.serverId, lane.agentId),
    [lane.agentId, lane.serverId, onSelectThread],
  );
  const openTask = useCallback(
    (_task: AgentTaskItem) => onSelectThread(lane.serverId, lane.agentId),
    [lane.agentId, lane.serverId, onSelectThread],
  );

  return (
    <View style={styles.laneCard} testID={`global-gantt-lane-${lane.key}`}>
      <PressHighlight onPress={openThread} style={styles.laneHeader} accessibilityRole="button">
        <View style={styles.laneTitleRow}>
          <Text style={styles.laneProject} numberOfLines={1}>
            {lane.projectName}
          </Text>
          <Text style={styles.laneTitle} numberOfLines={1}>
            · {lane.agentTitle}
          </Text>
          {lane.isSystemManaged ? (
            <View style={styles.systemPill}>
              <Text style={styles.systemText}>System</Text>
            </View>
          ) : null}
          {lane.showHostBadge ? (
            <View style={lane.trust === "dev" ? styles.devPill : styles.hostPill}>
              <Text style={lane.trust === "dev" ? styles.devText : styles.hostText}>
                {lane.trust === "dev" ? `${lane.hostLabel} · Dev` : lane.hostLabel}
              </Text>
            </View>
          ) : null}
        </View>
        <Text style={styles.laneCount}>{`${lane.tasks.length} tasks`}</Text>
      </PressHighlight>

      <ChecklistWaterfall
        tasks={lane.tasks}
        linkedAgents={lane.linkedAgents}
        awaitingAnswer={lane.awaitingAnswer}
        nowMs={nowMs}
        compact={compact}
        onOpenTask={openTask}
      />
    </View>
  );
}

/**
 * Guard 4: Critical-Path Gantt Waterfall view partitioned into strictly intra-thread
 * swimlanes (`${serverId}:${agentId}`) so `blockedBy` arrows never cross thread boundaries.
 */
const INITIAL_GANTT_LANES = 16;

export function GlobalTasksGanttView({
  rows,
  sessions,
  categories,
  selectedCategory,
  onSelectCategory,
  nowMs,
  compact,
  onSelectThread,
}: {
  rows: readonly GlobalTaskRow[];
  sessions: readonly GlobalSessionSource[];
  categories: readonly CategorySummary[];
  selectedCategory: string;
  onSelectCategory: (key: string) => void;
  nowMs: number;
  compact: boolean;
  onSelectThread: (serverId: string, agentId: string) => void;
}) {
  const [laneLimit, setLaneLimit] = useState(INITIAL_GANTT_LANES);
  const swimlanes = useMemo(() => buildGlobalGanttSwimlanes(rows, sessions), [rows, sessions]);
  const displayedLanes = useMemo(() => swimlanes.slice(0, laneLimit), [laneLimit, swimlanes]);
  const remainingLanes = Math.max(0, swimlanes.length - displayedLanes.length);
  const showMoreLanes = useCallback(() => setLaneLimit((prev) => prev + INITIAL_GANTT_LANES), []);

  return (
    <View style={styles.root} testID="global-tasks-gantt">
      {compact ? (
        <CategoryRail
          categories={categories}
          selectedKey={selectedCategory}
          onSelect={onSelectCategory}
          horizontal
        />
      ) : null}
      <View style={styles.split}>
        {!compact ? (
          <View style={styles.rail}>
            <CategoryRail
              categories={categories}
              selectedKey={selectedCategory}
              onSelect={onSelectCategory}
              horizontal={false}
            />
          </View>
        ) : null}
        <ScrollView style={styles.lanesPane} contentContainerStyle={styles.lanesContent}>
          {displayedLanes.length === 0 ? (
            <View style={styles.empty}>
              <Text style={styles.emptyText}>No active tasks to plot on the timeline.</Text>
            </View>
          ) : (
            <>
              {displayedLanes.map((lane) => (
                <GanttSwimlaneCard
                  key={lane.key}
                  lane={lane}
                  nowMs={nowMs}
                  compact={compact}
                  onSelectThread={onSelectThread}
                />
              ))}
              {remainingLanes > 0 ? (
                <Button size="sm" variant="ghost" onPress={showMoreLanes}>
                  {`Show more threads (${remainingLanes} remaining)`}
                </Button>
              ) : null}
            </>
          )}
        </ScrollView>
      </View>
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  root: { flex: 1, minHeight: 0 },
  split: { flex: 1, flexDirection: "row", minHeight: 0 },
  rail: {
    width: 220,
    borderRightWidth: theme.borderWidth[1],
    borderRightColor: theme.colors.divider,
  },
  lanesPane: { flex: 1, minWidth: 0 },
  lanesContent: { padding: theme.spacing[3], gap: theme.spacing[3] },
  laneCard: {
    borderRadius: theme.borderRadius.lg,
    backgroundColor: theme.colors.surface1,
    borderWidth: theme.borderWidth[1],
    borderColor: theme.colors.divider,
    overflow: "hidden",
  },
  laneHeader: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: theme.spacing[2],
    paddingHorizontal: theme.spacing[3],
    paddingVertical: theme.spacing[2],
    borderBottomWidth: theme.borderWidth[1],
    borderBottomColor: theme.colors.divider,
    backgroundColor: theme.colors.surface2,
  },
  laneTitleRow: { flexDirection: "row", alignItems: "center", gap: 6, flex: 1, minWidth: 0 },
  laneProject: {
    fontSize: theme.fontSize.sm,
    fontWeight: theme.fontWeight.semibold,
    color: theme.colors.foreground,
  },
  laneTitle: { fontSize: theme.fontSize.sm, color: theme.colors.foregroundMuted, flexShrink: 1 },
  laneCount: {
    fontSize: 11,
    color: theme.colors.foregroundExtraMuted,
    fontVariant: ["tabular-nums"],
  },
  systemPill: {
    paddingHorizontal: 6,
    paddingVertical: 1,
    borderRadius: 4,
    backgroundColor: theme.colors.accentSubtle,
  },
  systemText: { fontSize: 10, fontWeight: theme.fontWeight.semibold, color: theme.colors.accent },
  devPill: {
    paddingHorizontal: 6,
    paddingVertical: 1,
    borderRadius: 4,
    backgroundColor: "rgba(245, 158, 11, 0.16)",
  },
  devText: {
    fontSize: 10,
    fontWeight: theme.fontWeight.semibold,
    color: theme.colors.statusWarning,
  },
  hostPill: {
    paddingHorizontal: 6,
    paddingVertical: 1,
    borderRadius: 4,
    backgroundColor: theme.colors.surface1,
  },
  hostText: { fontSize: 10, color: theme.colors.foregroundExtraMuted },
  empty: { paddingVertical: theme.spacing[8], alignItems: "center" },
  emptyText: { fontSize: theme.fontSize.sm, color: theme.colors.foregroundMuted },
}));
