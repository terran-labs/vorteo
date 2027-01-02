import { useCallback, useMemo, useState } from "react";
import { Text, View, type LayoutChangeEvent } from "react-native";
import Svg, { Line, Path, Polygon } from "react-native-svg";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import type { AgentTaskItem } from "@getpaseo/protocol/agent-types";
import { PressHighlight } from "@/components/ui/press-highlight";
import { TruncatedText } from "@/components/ui/truncated-text";
import { hoverStyle } from "@/styles/hover";
import type { Theme } from "@/styles/theme";
import { isDoneTask } from "./plan-order";
import { evaluateTaskTelemetry, type LinkedAgentSnapshot } from "./monitor-model";
import { buildWaterfallModel, type WaterfallEdge, type WaterfallTaskRow } from "./waterfall-model";

const ROW_HEIGHT_DESKTOP = 30;
const ROW_HEIGHT_COMPACT = 44;
const BAR_HEIGHT = 12;
const LABEL_WIDTH_DESKTOP = 168;
const LABEL_WIDTH_COMPACT = 120;
const MIN_BAR_PX = 8;

interface ChecklistWaterfallProps {
  tasks: readonly AgentTaskItem[];
  linkedAgents: ReadonlyMap<string, LinkedAgentSnapshot>;
  awaitingAnswer: ReadonlySet<string>;
  nowMs: number;
  compact: boolean;
  onOpenTask: (task: AgentTaskItem) => void;
}

interface WaterfallBarColors {
  statusSuccess: string;
  statusWarning: string;
  statusDotRunning: string;
  accent: string;
  accentBright: string;
  surface4: string;
  foregroundMuted: string;
  foregroundExtraMuted: string;
}

function mapWaterfallColors(theme: Theme): { colors: WaterfallBarColors } {
  return {
    colors: {
      statusSuccess: theme.colors.statusSuccess,
      statusWarning: theme.colors.statusWarning,
      statusDotRunning: theme.colors.statusDotRunning,
      accent: theme.colors.accent,
      accentBright: theme.colors.accentBright,
      surface4: theme.colors.surface4,
      foregroundMuted: theme.colors.foregroundMuted,
      foregroundExtraMuted: theme.colors.foregroundExtraMuted,
    },
  };
}

function barColorForRow(row: WaterfallTaskRow, colors: WaterfallBarColors): string {
  if (isDoneTask(row.task)) return colors.statusSuccess;
  if (row.task.status === "blocked") return colors.statusWarning;
  if (row.task.status === "in_progress") return colors.statusDotRunning;
  if (row.task.status === "review") return colors.accent;
  return colors.surface4;
}

function WaterfallDurationBar({
  row,
  barStartPx,
  barWidthPx,
  colors,
}: {
  row: WaterfallTaskRow;
  barStartPx: number;
  barWidthPx: number;
  colors: WaterfallBarColors;
}) {
  const fillColor = barColorForRow(row, colors);
  const progressPct =
    typeof row.task.progress === "number" && !isDoneTask(row.task)
      ? Math.max(0, Math.min(100, row.task.progress))
      : null;
  return (
    <View
      style={[
        styles.bar,
        {
          left: barStartPx,
          width: barWidthPx,
          backgroundColor: fillColor,
          borderColor: row.isCritical ? colors.statusWarning : "transparent",
          borderWidth: row.isCritical ? 1.5 : 0,
        },
      ]}
      testID={`checklist-waterfall-bar-${row.id}`}
    >
      {progressPct !== null && progressPct > 0 ? (
        <View
          style={[
            styles.progressFill,
            { width: `${progressPct}%`, backgroundColor: colors.accentBright },
          ]}
        />
      ) : null}
    </View>
  );
}

function WaterfallRowTrack({
  row,
  nowFrac,
  trackWidth,
  colors,
}: {
  row: WaterfallTaskRow;
  nowFrac: number;
  trackWidth: number;
  colors: WaterfallBarColors;
}) {
  const hasBar = row.hasRealStart && row.startFrac !== null && row.endFrac !== null;
  const barStartPx = hasBar
    ? Math.round(row.startFrac! * trackWidth)
    : Math.round(nowFrac * trackWidth);
  const barEndPx = hasBar
    ? Math.max(barStartPx + MIN_BAR_PX, Math.round(row.endFrac! * trackWidth))
    : barStartPx;
  const barWidthPx = hasBar ? Math.max(MIN_BAR_PX, barEndPx - barStartPx) : 0;
  const etaEndPx =
    row.etaFrac !== null ? Math.max(barEndPx, Math.round(row.etaFrac * trackWidth)) : null;

  return (
    <View style={styles.trackCell}>
      {hasBar ? (
        <WaterfallDurationBar
          row={row}
          barStartPx={barStartPx}
          barWidthPx={barWidthPx}
          colors={colors}
        />
      ) : (
        <Text
          pointerEvents="none"
          style={[
            styles.noStartText,
            { left: Math.max(4, Math.min(trackWidth - 74, barStartPx + 4)) },
          ]}
          numberOfLines={1}
          testID={`checklist-waterfall-nostart-${row.id}`}
        >
          No start time
        </Text>
      )}

      {etaEndPx !== null && hasBar && etaEndPx > barEndPx + 4 ? (
        <View
          pointerEvents="none"
          style={[
            styles.etaSegment,
            {
              left: barEndPx,
              width: etaEndPx - barEndPx,
              borderColor: row.isCritical ? colors.statusWarning : colors.foregroundExtraMuted,
            },
          ]}
        />
      ) : null}

      {row.etaLabel && etaEndPx !== null && etaEndPx + 54 <= trackWidth ? (
        <Text
          pointerEvents="none"
          style={[styles.etaText, { left: etaEndPx + 6 }]}
          numberOfLines={1}
        >
          {row.etaLabel}
        </Text>
      ) : null}
    </View>
  );
}

function WaterfallRowView({
  row,
  rowHeight,
  nowFrac,
  labelWidth,
  trackWidth,
  linkedAgents,
  nowMs,
  colors,
  onOpenTask,
}: {
  row: WaterfallTaskRow;
  rowHeight: number;
  nowFrac: number;
  labelWidth: number;
  trackWidth: number;
  linkedAgents: ReadonlyMap<string, LinkedAgentSnapshot>;
  nowMs: number;
  colors: WaterfallBarColors;
  onOpenTask: (task: AgentTaskItem) => void;
}) {
  const handlePress = useCallback(() => onOpenTask(row.task), [onOpenTask, row.task]);
  const linked = row.linkedAgentId ? linkedAgents.get(row.linkedAgentId) : undefined;
  const telemetry = evaluateTaskTelemetry(row.task, linked, nowMs);
  const tooltip = [
    row.stage ? `Stage: ${row.stage.label}` : null,
    row.isCritical ? "On critical dependency path" : null,
    row.etaLabel,
    !row.hasRealStart ? "No recorded start time" : null,
    telemetry?.driftReason,
  ]
    .filter(Boolean)
    .join("\n");

  return (
    <PressHighlight
      onPress={handlePress}
      style={[styles.taskRow, { height: rowHeight }]}
      testID={`checklist-waterfall-row-${row.id}`}
      accessibilityRole="button"
      accessibilityLabel={`${row.task.text}${row.isCritical ? ", critical path" : ""}${row.etaLabel ? `, ${row.etaLabel}` : ""}`}
    >
      <View style={[styles.labelCell, { width: labelWidth }]}>
        {telemetry ? (
          <View
            style={[
              styles.agentDot,
              telemetry.status === "running" && styles.dotRunning,
              telemetry.status === "error" && styles.dotDanger,
              telemetry.hasDrift && styles.dotWarning,
            ]}
          />
        ) : null}
        <TruncatedText
          numberOfLines={1}
          tooltipLabel={row.task.text}
          tooltipDescription={tooltip}
          style={[
            styles.rowTitle,
            row.isCritical && styles.rowTitleCritical,
            isDoneTask(row.task) && styles.rowTitleDone,
          ]}
        >
          {row.task.text}
        </TruncatedText>
      </View>

      <WaterfallRowTrack row={row} nowFrac={nowFrac} trackWidth={trackWidth} colors={colors} />
    </PressHighlight>
  );
}

function WaterfallOverlaySvg({
  rows,
  edges,
  rowHeight,
  nowX,
  labelWidth,
  trackWidth,
  totalHeight,
  colors,
}: {
  rows: readonly WaterfallTaskRow[];
  edges: readonly WaterfallEdge[];
  rowHeight: number;
  nowX: number;
  labelWidth: number;
  trackWidth: number;
  totalHeight: number;
  colors: WaterfallBarColors;
}) {
  return (
    <View
      pointerEvents="none"
      style={[styles.svgOverlay, { left: labelWidth, width: trackWidth, height: totalHeight }]}
    >
      <Svg width={trackWidth} height={totalHeight}>
        <Line
          x1={nowX}
          y1={0}
          x2={nowX}
          y2={totalHeight}
          stroke={colors.accent}
          strokeWidth={1}
          strokeDasharray="3,3"
          opacity={0.75}
        />

        {rows.map((row) => {
          if (row.etaFrac === null) return null;
          const cx = Math.round(row.etaFrac * trackWidth);
          const cy = row.rowIndex * rowHeight + rowHeight / 2;
          const points = `${cx},${cy - 4} ${cx + 4},${cy} ${cx},${cy + 4} ${cx - 4},${cy}`;
          return (
            <Polygon
              key={`eta-${row.id}`}
              points={points}
              fill={row.isCritical ? colors.statusWarning : colors.foregroundMuted}
            />
          );
        })}

        {edges.map((edge) => {
          const x1 = Math.round(edge.fromFrac * trackWidth);
          const y1 = edge.fromRowIndex * rowHeight + rowHeight / 2;
          const x2 = Math.round(edge.toFrac * trackWidth);
          const y2 = edge.toRowIndex * rowHeight + rowHeight / 2;
          const midX = x2 > x1 + 8 ? Math.round((x1 + x2) / 2) : Math.max(4, x1 - 6);
          const d = `M ${x1} ${y1} L ${midX} ${y1} L ${midX} ${y2} L ${x2} ${y2}`;
          const color = edge.isCritical ? colors.statusWarning : colors.foregroundExtraMuted;
          return (
            <Path
              key={edge.id}
              d={d}
              fill="none"
              stroke={color}
              strokeWidth={edge.isCritical ? 1.5 : 1}
              opacity={edge.isCritical ? 0.95 : 0.6}
            />
          );
        })}
      </Svg>
    </View>
  );
}

function ChecklistWaterfallInner({
  tasks,
  linkedAgents,
  awaitingAnswer,
  nowMs,
  compact,
  onOpenTask,
  colors,
}: ChecklistWaterfallProps & { colors: WaterfallBarColors }) {
  const [trackWidth, setTrackWidth] = useState(240);
  const labelWidth = compact ? LABEL_WIDTH_COMPACT : LABEL_WIDTH_DESKTOP;

  const onTrackLayout = useCallback((event: LayoutChangeEvent) => {
    const width = event.nativeEvent.layout.width;
    if (width > 0) setTrackWidth(width);
  }, []);

  const model = useMemo(
    () => buildWaterfallModel(tasks, linkedAgents, awaitingAnswer, nowMs),
    [tasks, linkedAgents, awaitingAnswer, nowMs],
  );

  if (model.rows.length === 0) {
    return (
      <View style={styles.empty} testID="checklist-waterfall-empty">
        <Text style={styles.emptyText}>No active or recent tasks to plot.</Text>
      </View>
    );
  }

  const rowHeight = compact ? ROW_HEIGHT_COMPACT : ROW_HEIGHT_DESKTOP;
  const totalHeight = model.rows.length * rowHeight;
  const nowX = Math.round(model.nowFrac * trackWidth);
  const visibleTicks = compact
    ? [model.ticks[0], model.ticks[Math.floor(model.ticks.length / 2)], model.ticks.at(-1)].filter(
        (tick): tick is NonNullable<typeof tick> => Boolean(tick),
      )
    : model.ticks;
  const hasAnyEta = model.rows.some((row) => row.etaFrac !== null);

  return (
    <View style={styles.container} testID="checklist-waterfall">
      <View style={styles.headerRow}>
        <View style={[styles.labelCell, { width: labelWidth }]}>
          <Text style={styles.axisLabel}>Task</Text>
        </View>
        <View style={styles.axisTrack} onLayout={onTrackLayout}>
          {visibleTicks.map((tick) => {
            const left = Math.max(
              0,
              Math.min(trackWidth - 42, Math.round(tick.frac * trackWidth) - 14),
            );
            return (
              <Text key={tick.key} style={[styles.tickLabel, { left }]} numberOfLines={1}>
                {tick.label}
              </Text>
            );
          })}
        </View>
      </View>

      <View style={[styles.body, { height: totalHeight }]}>
        {model.rows.map((row) => (
          <WaterfallRowView
            key={row.id}
            row={row}
            rowHeight={rowHeight}
            nowFrac={model.nowFrac}
            labelWidth={labelWidth}
            trackWidth={trackWidth}
            linkedAgents={linkedAgents}
            nowMs={nowMs}
            colors={colors}
            onOpenTask={onOpenTask}
          />
        ))}
        <WaterfallOverlaySvg
          rows={model.rows}
          edges={model.edges}
          rowHeight={rowHeight}
          nowX={nowX}
          labelWidth={labelWidth}
          trackWidth={trackWidth}
          totalHeight={totalHeight}
          colors={colors}
        />
      </View>

      <View style={styles.legendRow}>
        <View style={styles.legendItem}>
          <View style={[styles.legendSwatch, styles.swatchRunning]} />
          <Text style={styles.legendText}>Active</Text>
        </View>
        {model.criticalIds.size > 0 ? (
          <View style={styles.legendItem}>
            <View style={[styles.legendSwatch, styles.swatchCritical]} />
            <Text style={styles.legendText}>Critical path</Text>
          </View>
        ) : null}
        {hasAnyEta ? (
          <View style={styles.legendItem}>
            <View style={styles.legendDiamond} />
            <Text style={styles.legendText}>ETA / est.</Text>
          </View>
        ) : null}
      </View>
    </View>
  );
}

export const ChecklistWaterfall = withUnistyles(ChecklistWaterfallInner, mapWaterfallColors);

const styles = StyleSheet.create((theme) => ({
  container: {
    paddingHorizontal: theme.spacing[3],
    paddingTop: theme.spacing[1],
    paddingBottom: theme.spacing[2],
    gap: theme.spacing[1],
  },
  empty: {
    paddingHorizontal: theme.spacing[3],
    paddingVertical: theme.spacing[4],
    alignItems: "center",
  },
  emptyText: {
    fontSize: theme.fontSize.sm,
    color: theme.colors.foregroundMuted,
  },
  noStartText: {
    position: "absolute",
    fontSize: 10,
    color: theme.colors.foregroundExtraMuted,
  },
  headerRow: {
    flexDirection: "row",
    alignItems: "center",
    height: 20,
    borderBottomWidth: theme.borderWidth[1],
    borderBottomColor: theme.colors.divider,
  },
  axisLabel: {
    fontSize: theme.fontSize.sm,
    color: theme.colors.foregroundExtraMuted,
    fontWeight: theme.fontWeight.medium,
  },
  axisTrack: {
    flex: 1,
    height: 20,
    position: "relative",
    overflow: "hidden",
  },
  tickLabel: {
    position: "absolute",
    top: 2,
    fontSize: theme.fontSize.sm,
    color: theme.colors.foregroundExtraMuted,
    fontVariant: ["tabular-nums"],
  },
  body: {
    position: "relative",
  },
  taskRow: {
    flexDirection: "row",
    alignItems: "center",
    height: ROW_HEIGHT_DESKTOP,
    borderRadius: theme.borderRadius.sm,
    ...hoverStyle({ backgroundColor: theme.colors.hoverFillSubtle }),
  },
  labelCell: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
    paddingRight: theme.spacing[2],
    flexShrink: 0,
  },
  agentDot: {
    width: 6,
    height: 6,
    borderRadius: 3,
    backgroundColor: theme.colors.foregroundExtraMuted,
    flexShrink: 0,
  },
  dotRunning: {
    backgroundColor: theme.colors.statusDotRunning,
  },
  dotWarning: {
    backgroundColor: theme.colors.statusDotWarning,
  },
  dotDanger: {
    backgroundColor: theme.colors.statusDotDanger,
  },
  rowTitle: {
    flex: 1,
    minWidth: 0,
    fontSize: theme.fontSize.sm,
    color: theme.colors.foreground,
  },
  rowTitleCritical: {
    fontWeight: theme.fontWeight.medium,
  },
  rowTitleDone: {
    color: theme.colors.foregroundExtraMuted,
  },
  trackCell: {
    flex: 1,
    height: "100%",
    position: "relative",
    justifyContent: "center",
  },
  bar: {
    position: "absolute",
    height: BAR_HEIGHT,
    borderRadius: theme.borderRadius.sm,
    overflow: "hidden",
  },
  progressFill: {
    height: "100%",
    opacity: 0.45,
  },
  etaSegment: {
    position: "absolute",
    height: 0,
    borderTopWidth: 1.5,
    borderStyle: "dashed",
  },
  etaText: {
    position: "absolute",
    fontSize: theme.fontSize.sm,
    color: theme.colors.foregroundExtraMuted,
    fontVariant: ["tabular-nums"],
  },
  svgOverlay: {
    position: "absolute",
    top: 0,
  },
  legendRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[3],
    paddingTop: theme.spacing[1],
  },
  legendItem: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
  },
  legendSwatch: {
    width: 10,
    height: 6,
    borderRadius: 2,
  },
  swatchRunning: {
    backgroundColor: theme.colors.statusDotRunning,
  },
  swatchCritical: {
    backgroundColor: "transparent",
    borderWidth: 1.5,
    borderColor: theme.colors.statusWarning,
  },
  legendDiamond: {
    width: 6,
    height: 6,
    backgroundColor: theme.colors.foregroundMuted,
    transform: [{ rotate: "45deg" }],
  },
  legendText: {
    fontSize: theme.fontSize.sm,
    color: theme.colors.foregroundExtraMuted,
  },
}));
