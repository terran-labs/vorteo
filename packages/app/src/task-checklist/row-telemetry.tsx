import { Text, View } from "react-native";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import { AlertTriangle, Clock } from "lucide-react-native";
import { StatusBadge } from "@/components/ui/status-badge";
import { Tooltip, TooltipContent, TooltipText, TooltipTrigger } from "@/components/ui/tooltip";
import type { Theme } from "@/styles/theme";
import {
  formatCompactDuration,
  type TaskAgentTelemetry,
  type TaskStageDescriptor,
  type TaskTimingSummary,
} from "./monitor-model";

const ThemedClock = withUnistyles(Clock);
const ThemedAlertTriangle = withUnistyles(AlertTriangle);

const mutedClockProps = (theme: Theme) => ({ color: theme.colors.foregroundMuted });
const amberClockProps = (theme: Theme) => ({ color: theme.colors.statusWarning });
const redClockProps = (theme: Theme) => ({ color: theme.colors.statusDanger });
const DRIFT_WARNING_ICON = <ThemedAlertTriangle size={10} uniProps={amberClockProps} />;
const DRIFT_ERROR_ICON = <ThemedAlertTriangle size={10} uniProps={redClockProps} />;

export function TaskTimingBadge({
  timing,
  taskId,
}: {
  timing: TaskTimingSummary;
  taskId?: string;
}) {
  let clockProps = mutedClockProps;
  if (timing.severity === "red") clockProps = redClockProps;
  else if (timing.severity === "amber") clockProps = amberClockProps;

  const pillStyle = [
    styles.timingPill,
    timing.severity === "amber" && styles.timingAmber,
    timing.severity === "red" && styles.timingRed,
  ];
  const textStyle = [
    styles.timingText,
    timing.severity === "amber" && styles.timingTextAmber,
    timing.severity === "red" && styles.timingTextRed,
  ];
  const description =
    timing.idleMs >= 60_000
      ? `Elapsed ${formatCompactDuration(timing.elapsedMs)} · Last update ${formatCompactDuration(timing.idleMs)} ago`
      : `Elapsed ${formatCompactDuration(timing.elapsedMs)} · Updated recently`;

  return (
    <Tooltip enabledOnDesktop enabledOnMobile>
      <TooltipTrigger
        accessibilityRole="text"
        accessibilityLabel={`Elapsed ${timing.label}`}
        testID={taskId ? `checklist-timing-${taskId}` : undefined}
      >
        <View style={pillStyle}>
          <ThemedClock size={10} uniProps={clockProps} />
          <Text style={textStyle} numberOfLines={1}>
            {timing.label}
          </Text>
        </View>
      </TooltipTrigger>
      <TooltipContent maxWidth={300}>
        <TooltipText label="Task timing" description={description} />
      </TooltipContent>
    </Tooltip>
  );
}

export function TaskStagePill({ stage, taskId }: { stage: TaskStageDescriptor; taskId?: string }) {
  return (
    <View testID={taskId ? `checklist-stage-${taskId}` : undefined} style={styles.stageWrap}>
      <StatusBadge label={stage.label} variant={stage.variant} size="xs" />
    </View>
  );
}

export function TaskLinkedAgentChip({
  telemetry,
  taskId,
}: {
  telemetry: TaskAgentTelemetry;
  taskId?: string;
}) {
  const dotStyle = [
    styles.statusDot,
    telemetry.status === "running" && styles.dotRunning,
    telemetry.status === "idle" && styles.dotIdle,
    telemetry.status === "waiting" && styles.dotWaiting,
    telemetry.status === "error" && styles.dotError,
  ];
  const ctxTextStyle = [
    styles.metaText,
    telemetry.contextPct !== null && telemetry.contextPct >= 70 && styles.ctxWarning,
    telemetry.contextPct !== null && telemetry.contextPct > 90 && styles.ctxDanger,
  ];
  const tooltipDetails = [
    telemetry.title ? `Thread: ${telemetry.title}` : null,
    `Provider: ${telemetry.providerLabel}`,
    `Status: ${telemetry.status}`,
    telemetry.contextPct !== null ? `Context window: ${telemetry.contextPct}%` : null,
    telemetry.driftReason,
  ]
    .filter(Boolean)
    .join("\n");

  const driftLeading = telemetry.status === "error" ? DRIFT_ERROR_ICON : DRIFT_WARNING_ICON;

  return (
    <View
      style={styles.telemetryGroup}
      testID={taskId ? `checklist-telemetry-${taskId}` : undefined}
    >
      <Tooltip enabledOnDesktop enabledOnMobile>
        <TooltipTrigger accessibilityRole="text" accessibilityLabel={tooltipDetails}>
          <View style={styles.agentChip}>
            <View style={dotStyle} />
            <Text style={styles.metaText} numberOfLines={1}>
              {telemetry.providerLabel}
            </Text>
            {telemetry.contextPct !== null ? (
              <Text style={ctxTextStyle} numberOfLines={1}>
                {telemetry.contextPct}%
              </Text>
            ) : null}
          </View>
        </TooltipTrigger>
        <TooltipContent maxWidth={320}>
          <TooltipText label="Linked thread telemetry" description={tooltipDetails} />
        </TooltipContent>
      </Tooltip>
      {telemetry.hasDrift ? (
        <Tooltip enabledOnDesktop enabledOnMobile>
          <TooltipTrigger
            accessibilityRole="text"
            accessibilityLabel={`Drift warning: ${telemetry.driftReason ?? "Thread state diverged"}`}
            testID={taskId ? `checklist-drift-${taskId}` : undefined}
          >
            <StatusBadge
              label="Drift"
              variant={telemetry.status === "error" ? "error" : "warning"}
              size="xs"
              leading={driftLeading}
            />
          </TooltipTrigger>
          <TooltipContent maxWidth={320}>
            <TooltipText
              label="Checklist drift detected"
              description={telemetry.driftReason ?? "Linked thread is no longer actively running."}
            />
          </TooltipContent>
        </Tooltip>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  stageWrap: {
    flexShrink: 0,
  },
  timingPill: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    paddingHorizontal: theme.spacing[1.5],
    paddingVertical: 1,
    borderRadius: theme.borderRadius.full,
    backgroundColor: theme.colors.surface2,
    flexShrink: 0,
  },
  timingAmber: {
    backgroundColor: theme.colors.statusWarningTint,
  },
  timingRed: {
    backgroundColor: theme.colors.statusDangerTint,
  },
  timingText: {
    fontSize: theme.fontSize.sm,
    color: theme.colors.foregroundMuted,
    fontVariant: ["tabular-nums"],
  },
  timingTextAmber: {
    color: theme.colors.statusWarning,
    fontWeight: theme.fontWeight.medium,
  },
  timingTextRed: {
    color: theme.colors.statusDanger,
    fontWeight: theme.fontWeight.medium,
  },
  telemetryGroup: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[1],
    flexShrink: 0,
  },
  agentChip: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
    paddingHorizontal: theme.spacing[1.5],
    paddingVertical: 1,
    borderRadius: theme.borderRadius.full,
    backgroundColor: theme.colors.surface2,
    flexShrink: 0,
  },
  statusDot: {
    width: 6,
    height: 6,
    borderRadius: 3,
    flexShrink: 0,
  },
  dotRunning: {
    backgroundColor: theme.colors.statusDotRunning,
  },
  dotIdle: {
    backgroundColor: theme.colors.foregroundExtraMuted,
  },
  dotWaiting: {
    backgroundColor: theme.colors.statusDotWarning,
  },
  dotError: {
    backgroundColor: theme.colors.statusDotDanger,
  },
  metaText: {
    fontSize: theme.fontSize.sm,
    color: theme.colors.foregroundMuted,
    fontVariant: ["tabular-nums"],
    maxWidth: 96,
  },
  ctxWarning: {
    color: theme.colors.statusWarning,
  },
  ctxDanger: {
    color: theme.colors.statusDanger,
  },
}));
