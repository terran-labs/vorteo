import { router } from "expo-router";
import { Maximize2 } from "lucide-react-native";
import { useCallback, useMemo, useState } from "react";
import { Text, View, type LayoutChangeEvent } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { useTranslation } from "react-i18next";
import { CardDisclosure } from "@/agent-stream/card-disclosure";
import { CardTriageStrip } from "@/agent-stream/card-triage-strip";
import {
  TaskCard,
  TaskCardAction,
  TaskCardActions,
  TaskCardHeader,
} from "@/agent-stream/task-card";
import { TaskCardIcon } from "@/agent-stream/task-card-icon";
import { TaskCardRow, TaskCardRowIcon } from "@/agent-stream/task-card-row";
import { TASK_CARD_BODY_INSET, taskCardStyles } from "@/agent-stream/task-card-styles";
import { useCardDisclosure } from "@/agent-stream/use-card-disclosure";
import { ComposerTrackMark, ComposerTrackRow } from "@/composer/tracks";
import { useRetainedPanelActive } from "@/components/retained-panel";
import { ThreadProjectBadge } from "@/projects/thread-project-badge";
import {
  IDENTITY_COLOR_NAMES,
  identityForeground,
  identityTint,
  type IdentityColorName,
} from "@/styles/identity-colors";
import { useThemeUsesColorProjectIcons } from "@/styles/project-colors";
import { inlineUnistylesStyle } from "@/styles/unistyles-inline-style";
import { formatTimeOfDay } from "@/utils/time";
import { navigateToAgent } from "@/utils/navigate-to-agent";
import { buildQueueCountSummary } from "./count-summary";
import type {
  BuildQueueCapacity,
  BuildQueueEnvironment,
  BuildQueueRow,
  BuildQueueView,
  BuildQueueWait,
} from "./model";
import { useBuildQueue } from "./use-build-queue";

const MINUTE = 60_000;
/** Share of the track kept right of "now" for expected ends. Tags have their own column. */
const AHEAD_SHARE = 0.18;
/** Tick labels closer than this, in pixels, are dropped so they never overlap. */
const TICK_SPACING = 48;
/** The job and thread column's width on a narrow card, and the most it widens to on a wide one. */
const LABEL_MIN = 112;
const LABEL_MAX = 160;
/** The timeline never shrinks below this to widen that column. */
const MIN_TRACK = 160;

/**
 * The column and the timeline share what the row leaves them; the column takes what the
 * timeline can spare. Every row and the axis use the same width so their times line up.
 */
function labelWidthFor(shared: number): number {
  return Math.max(LABEL_MIN, Math.min(LABEL_MAX, shared - MIN_TRACK));
}

/**
 * Every connected environment's heavy-job queue as a timeline: running jobs on a shaded band,
 * the waiting line below a dashed divider, each job in its thread's colour. Hidden when nothing
 * runs, waits or was refused anywhere.
 */
export function BuildQueueCard({ serverId, agentId }: { serverId: string; agentId: string }) {
  const active = useRetainedPanelActive();
  const [expanded, setExpanded] = useCardDisclosure("buildQueue");
  const view = useBuildQueue({
    viewerServerId: serverId,
    viewerAgentId: agentId,
    active,
    expanded,
  });
  const toggle = useCallback(() => setExpanded((value) => !value), [setExpanded]);
  if (!view) return null;
  return <BuildQueueCardContent view={view} expanded={expanded} onToggle={toggle} />;
}

function BuildQueueCardContent({
  view,
  expanded,
  onToggle,
}: {
  view: BuildQueueView;
  expanded: boolean;
  onToggle: () => void;
}) {
  const { t } = useTranslation();
  const openFullPage = useCallback(() => router.navigate("/build-queue"), []);
  const countsText = t("buildQueue.counts", {
    running: view.runningCount,
    waiting: view.waitingCount,
  });
  const { runningCount, waitingCount } = view;
  const summary = useMemo(
    () => buildQueueCountSummary({ runningCount, waitingCount }, countsText, "build-queue"),
    [countsText, runningCount, waitingCount],
  );
  const triage = useMemo(
    () => <CardTriageStrip summary={summary} testID="build-queue-count" />,
    [summary],
  );
  return (
    <TaskCard flushBody testID="build-queue-card" bodyVisible={expanded}>
      <TaskCardHeader>
        <CardDisclosure
          icon={HEADING_ICON}
          title={t("buildQueue.title")}
          expanded={expanded}
          onPress={onToggle}
          triage={triage}
          testID="build-queue-toggle"
        />
        <TaskCardActions>
          <TaskCardAction
            iconOnly
            leftIcon={Maximize2}
            onPress={openFullPage}
            accessibilityLabel={t("buildQueue.fullPage")}
            tooltipDescription={t("buildQueue.fullPage")}
            testID="build-queue-full-page"
          />
        </TaskCardActions>
      </TaskCardHeader>
      {expanded ? <BuildQueueEnvironmentList view={view} /> : null}
    </TaskCard>
  );
}

/**
 * Every environment's running and waiting jobs as timelines, with the scope line above them.
 * Shared by the thread card's body and the full-page `/build-queue` view.
 */
export function BuildQueueEnvironmentList({ view }: { view: BuildQueueView }) {
  const { t } = useTranslation();
  return (
    <View style={styles.body}>
      {/* Every other card here belongs to the open thread; this one is the whole computer's. */}
      <Text style={[taskCardStyles.rowText, styles.inset]} testID="build-queue-scope">
        {view.environments.length > 1 ? t("buildQueue.scopeMany") : t("buildQueue.scope")}
      </Text>
      {view.environments.map((environment) => (
        <EnvironmentSection key={environment.serverId} environment={environment} />
      ))}
    </View>
  );
}

function environmentFacts(t: Translate, environment: BuildQueueEnvironment): string {
  const { capacity } = environment;
  const idle = environment.running.length + environment.waiting.length === 0;
  if (idle) return environment.error ? "" : t("buildQueue.idleLine");
  if (!capacity || capacity.usedPercent === null) return "";
  const free = Math.max(0, capacity.roomCores ?? 0);
  return t(free === 1 ? "buildQueue.usageOneFree" : "buildQueue.usage", {
    used: Math.round(capacity.usedPercent),
    target: capacity.targetPercent,
    free: formatCores(free),
  });
}

function EnvironmentSection({ environment }: { environment: BuildQueueEnvironment }) {
  const { t } = useTranslation();
  const facts = environmentFacts(t, environment);
  const asOf =
    environment.asOf !== null
      ? t("buildQueue.asOf", { time: formatTimeOfDay(new Date(environment.asOf)) })
      : null;
  const busy = environment.running.length + environment.waiting.length > 0;
  return (
    <View style={styles.environment} testID={`build-queue-environment-${environment.serverId}`}>
      <View style={styles.inset}>
        <View style={styles.environmentHead}>
          <Text style={styles.environmentName} numberOfLines={1}>
            {environment.label}
          </Text>
          <Text style={styles.environmentFacts} numberOfLines={1}>
            {[facts, asOf].filter(Boolean).join(" · ")}
          </Text>
        </View>
        {environment.error ? (
          <Text style={styles.error} testID="build-queue-error">
            {environment.error}
          </Text>
        ) : null}
        {environment.capacity && busy ? <CapacityBar capacity={environment.capacity} /> : null}
        {environment.hold ? (
          <Text style={styles.hold} testID="build-queue-hold">
            {holdText(t, environment.hold.kind, environment.hold.until)}
          </Text>
        ) : null}
      </View>
      {busy ? <Timeline environment={environment} /> : null}
    </View>
  );
}

/** A thread's own colour, "neutral" where its Project's badge carries the colour, null for none. */
type JobColorName = IdentityColorName | "neutral" | null;

function useJobColorName(): (colorIndex: number | null | undefined) => JobColorName {
  const projectsHaveColors = useThemeUsesColorProjectIcons();
  return (colorIndex) => {
    if (colorIndex === null || colorIndex === undefined) return null;
    return projectsHaveColors
      ? "neutral"
      : IDENTITY_COLOR_NAMES[colorIndex % IDENTITY_COLOR_NAMES.length];
  };
}

function CapacityBar({ capacity }: { capacity: BuildQueueCapacity }) {
  const colorName = useJobColorName();
  const share = (cores: number) => percent(Math.min(100, (cores / capacity.cores) * 100));
  return (
    <View style={styles.bar} testID="build-queue-capacity">
      {capacity.segments.map((segment) => (
        <View
          key={segment.jobId}
          style={[
            styles.segment,
            styles.threadFill(colorName(segment.colorIndex)),
            inlineUnistylesStyle({ width: share(segment.cores) }),
          ]}
        />
      ))}
      <View
        style={[
          styles.segment,
          styles.otherSegment,
          inlineUnistylesStyle({ width: share(capacity.otherCores) }),
        ]}
      />
      <View
        style={[styles.target, inlineUnistylesStyle({ left: percent(capacity.targetPercent) })]}
      />
    </View>
  );
}

interface TimelineWindow {
  from: number;
  to: number;
  now: number;
  tickMinutes: number;
  spanMinutes: number;
}

function tickFor(minutes: number): number {
  if (minutes <= 20) return 5;
  return minutes <= 60 ? 10 : 30;
}

/** The stretch of time the rows need, in whole ticks, with room after "now" for expected ends. */
function timelineWindow(environment: BuildQueueEnvironment): TimelineWindow {
  const now = environment.now;
  const starts = [
    ...environment.running.map((row) => row.startedAt ?? row.arrivedAt),
    ...environment.waiting.map((row) => row.arrivedAt),
  ].filter((value): value is number => typeof value === "number");
  const oldest = starts.length ? Math.min(...starts) : now;
  const needed = Math.max(10, Math.min(120, Math.ceil((now - oldest) / MINUTE)));
  const tickMinutes = tickFor(needed);
  const spanMinutes = Math.ceil(needed / tickMinutes) * tickMinutes;
  const from = now - spanMinutes * MINUTE;
  const to = now + ((spanMinutes * MINUTE) / (1 - AHEAD_SHARE)) * AHEAD_SHARE;
  return { from, to, now, tickMinutes, spanMinutes };
}

/** A time's position across the track, in percent. */
function positionOf(window: TimelineWindow, time: number): number {
  const clamped = Math.max(window.from, Math.min(window.to, time));
  return ((clamped - window.from) / (window.to - window.from)) * 100;
}

function percent(value: number) {
  return `${value}%` as const;
}

/** Ticks from the oldest to "now", dropping any that would sit too close to the one before. */
function visibleTicks(window: TimelineWindow, trackWidth: number): number[] {
  const ticks: number[] = [];
  let lastX = -Infinity;
  for (let minutes = window.spanMinutes; minutes >= 0; minutes -= window.tickMinutes) {
    const x = (positionOf(window, window.now - minutes * MINUTE) / 100) * trackWidth;
    if (minutes === 0) {
      // "now" always shows; it displaces a tick that would crowd it.
      if (x - lastX < TICK_SPACING) ticks.pop();
      ticks.push(0);
    } else if (x - lastX >= TICK_SPACING) {
      ticks.push(minutes);
      lastX = x;
    }
  }
  return ticks;
}

function Timeline({ environment }: { environment: BuildQueueEnvironment }) {
  const { t } = useTranslation();
  const window = useMemo(() => timelineWindow(environment), [environment]);
  const [columns, setColumns] = useState({ track: 0, label: LABEL_MIN });
  const onTrackLayout = useCallback((event: LayoutChangeEvent) => {
    const measured = event.nativeEvent.layout.width;
    setColumns((current) => {
      // Column and track share a fixed width, so the next layout confirms this and stops.
      const label = labelWidthFor(measured + current.label);
      const track = measured + current.label - label;
      return label === current.label && track === current.track ? current : { track, label };
    });
  }, []);
  const trackWidth = columns.track;
  const labelWidth = columns.label;
  const ticks = trackWidth > 0 ? visibleTicks(window, trackWidth) : [];
  const first = environment.waiting[0];
  return (
    <View testID="build-queue-timeline">
      {/* The same columns as a row, so the ticks sit over the bars. */}
      <TaskCardRow style={styles.axis}>
        <TaskCardRowIcon />
        <View style={styles.labelColumn(labelWidth)} />
        <View style={styles.axisTrack} onLayout={onTrackLayout}>
          {ticks.map((minutes) => (
            <Text
              key={minutes}
              style={[
                styles.tick,
                inlineUnistylesStyle({
                  left: percent(positionOf(window, window.now - minutes * MINUTE)),
                }),
              ]}
              numberOfLines={1}
            >
              {minutes === 0 ? t("buildQueue.now") : t("buildQueue.minutesAgo", { n: minutes })}
            </Text>
          ))}
        </View>
        <View style={styles.tagColumn} />
      </TaskCardRow>
      {environment.running.length > 0 ? (
        <View style={styles.runningGroup} testID="build-queue-running">
          <View style={[styles.groupHead, styles.inset]}>
            <Text style={styles.groupTitle}>{t("buildQueue.running")}</Text>
            <Text style={taskCardStyles.rowText}>{environment.running.length}</Text>
          </View>
          {environment.running.map((row) => (
            <TimelineRow key={row.id} row={row} window={window} labelWidth={labelWidth} />
          ))}
        </View>
      ) : null}
      {environment.running.length > 0 && first ? <View style={styles.divider} /> : null}
      {first ? (
        <View testID="build-queue-waiting">
          <View style={[styles.groupHead, styles.inset]}>
            <Text style={styles.groupTitle}>{t("buildQueue.waiting")}</Text>
            <Text style={taskCardStyles.rowText}>{environment.waiting.length}</Text>
            {environment.heldThreads > 0 ? (
              <Text style={taskCardStyles.rowText} testID="build-queue-held">
                {environment.heldThreads === 1
                  ? t("buildQueue.holdsUpOne")
                  : t("buildQueue.holdsUp", { n: environment.heldThreads })}
              </Text>
            ) : null}
          </View>
          <Text
            style={[styles.firstReason, styles.inset]}
            numberOfLines={1}
            testID="build-queue-first-reason"
          >
            {firstReason(t, first.wait, environment)}
          </Text>
          {environment.waiting.map((row) => (
            <TimelineRow key={row.id} row={row} window={window} labelWidth={labelWidth} />
          ))}
        </View>
      ) : null}
      <View style={[styles.legend, styles.inset]}>
        <View style={[styles.legendSwatch, styles.legendRunning]} />
        <Text style={taskCardStyles.rowText}>{t("buildQueue.legendRunning")}</Text>
        <View style={[styles.legendSwatch, styles.legendWaiting]} />
        <Text style={taskCardStyles.rowText}>{t("buildQueue.legendWaiting")}</Text>
        <View style={[styles.legendSwatch, styles.legendUnknown]} />
        <Text style={taskCardStyles.rowText}>{t("buildQueue.legendUnknownEnd")}</Text>
      </View>
    </View>
  );
}

/** Solid from start to now, then a dashed outline to the usual end, or a stub when unknown. */
function RunningBar({ row, window }: { row: BuildQueueRow; window: TimelineWindow }) {
  const name = useJobColorName()(row.thread?.colorIndex);
  const start = row.startedAt ?? row.arrivedAt ?? window.now;
  const end = row.typicalSeconds ? start + row.typicalSeconds * 1000 : null;
  const nowX = positionOf(window, window.now);
  const startX = positionOf(window, start);
  const ahead = end !== null && end > window.now;
  return (
    <>
      <View
        style={[
          styles.runBar,
          styles.threadFill(name),
          inlineUnistylesStyle({
            left: percent(startX),
            width: percent(Math.max(0.8, nowX - startX)),
          }),
        ]}
      />
      <View
        style={[
          ahead ? styles.expectedBar : styles.unknownEnd,
          styles.threadBorder(name),
          inlineUnistylesStyle(
            ahead
              ? { left: percent(nowX), width: percent(positionOf(window, end) - nowX) }
              : { left: percent(nowX) },
          ),
        ]}
      />
    </>
  );
}

/** An outlined, tinted bar from arrival to now: how long the job has waited. */
function WaitingBar({ row, window }: { row: BuildQueueRow; window: TimelineWindow }) {
  const name = useJobColorName()(row.thread?.colorIndex);
  const nowX = positionOf(window, window.now);
  const sinceX = positionOf(window, row.arrivedAt ?? window.now);
  return (
    <View
      style={[
        styles.waitBar,
        styles.threadBorder(name),
        styles.threadTint(name),
        inlineUnistylesStyle({
          left: percent(sinceX),
          width: percent(Math.max(0.8, nowX - sinceX)),
        }),
      ]}
    />
  );
}

function coresText(t: Translate, cores: number): string {
  return cores === 1 ? t("buildQueue.coresOne") : t("buildQueue.cores", { n: formatCores(cores) });
}

/** "yours" on the viewer's own job, "next" on the first in line, cores on a running job. */
function rowTag(t: Translate, row: BuildQueueRow): string {
  if (row.mine) return t("buildQueue.yours");
  if (row.state === "running") return row.cores ? coresText(t, row.cores) : "";
  return row.position === 1 ? t("buildQueue.next") : "";
}

/** Everything the row shows, in reading order, for screen readers. */
function rowLabel(t: Translate, row: BuildQueueRow, threadName: string | null): string {
  const parts = [row.label];
  if (row.state === "running") {
    parts.push(t("buildQueue.spoken.running"));
    if (row.cores) parts.push(coresText(t, row.cores));
  } else {
    parts.push(t("buildQueue.spoken.position", { n: row.position ?? 0 }));
    if (row.position === 1) parts.push(t("buildQueue.next"));
  }
  if (row.mine) parts.push(t("buildQueue.yours"));
  parts.push(
    threadName
      ? t("buildQueue.spoken.startedBy", { thread: threadName })
      : t("buildQueue.spoken.noThread"),
  );
  return parts.join(", ");
}

function TimelineRow({
  row,
  window,
  labelWidth,
}: {
  row: BuildQueueRow;
  window: TimelineWindow;
  labelWidth: number;
}) {
  const { t } = useTranslation();
  const { thread } = row;
  const open = useCallback(() => {
    if (thread) navigateToAgent({ serverId: thread.serverId, agentId: thread.agentId });
  }, [thread]);
  const name = useJobColorName()(thread?.colorIndex);
  const nowX = positionOf(window, window.now);
  let threadName: string | null = null;
  if (row.hasThread) threadName = thread?.title ?? t("buildQueue.unknownThread");
  const label = rowLabel(t, row, threadName);
  return (
    <ComposerTrackRow
      inline
      onPress={thread ? open : undefined}
      accessibilityLabel={thread ? label : undefined}
      accessibilityHint={thread ? t("buildQueue.spoken.opens") : undefined}
      testID={`build-queue-open-${row.id}`}
    >
      {/* The shared row passes its test id only when it is pressable, so the row carries its own.
          A row with no thread to open is not a button, so it is one labelled picture instead. */}
      <View
        style={[styles.row, row.mine && styles.rowMine]}
        testID={`build-queue-row-${row.id}`}
        accessible={!thread}
        accessibilityRole={thread ? undefined : "image"}
        accessibilityLabel={thread ? undefined : label}
      >
        <TaskCardRowIcon>
          {row.state === "running" ? (
            <ComposerTrackMark bucket="running" />
          ) : (
            <Text style={[taskCardStyles.rowText, row.position === 1 && styles.firstPosition]}>
              {row.position}
            </Text>
          )}
        </TaskCardRowIcon>
        <View style={styles.labelColumn(labelWidth)}>
          <Text style={styles.jobLabel} numberOfLines={1}>
            {row.label}
          </Text>
          <View style={styles.threadLine}>
            {thread ? (
              <ThreadProjectBadge
                serverId={thread.serverId}
                agentId={thread.agentId}
                testID={`build-queue-project-${row.id}`}
              />
            ) : null}
            <Text style={[styles.threadName, styles.threadText(name)]} numberOfLines={2}>
              {threadName ?? t("buildQueue.noThread")}
            </Text>
          </View>
        </View>
        <View style={styles.track}>
          <View style={[styles.nowLine, inlineUnistylesStyle({ left: percent(nowX) })]} />
          {row.state === "running" ? (
            <RunningBar row={row} window={window} />
          ) : (
            <WaitingBar row={row} window={window} />
          )}
        </View>
        <View style={styles.tagColumn}>
          <Text
            style={[
              taskCardStyles.rowText,
              row.mine && styles.tagMine,
              row.position === 1 && !row.mine && styles.firstPosition,
            ]}
            numberOfLines={1}
            testID={row.mine ? `build-queue-mine-${row.id}` : undefined}
          >
            {rowTag(t, row)}
          </Text>
        </View>
      </View>
    </ComposerTrackRow>
  );
}

type Translate = ReturnType<typeof useTranslation>["t"];

function formatCores(cores: number): string {
  return Number.isInteger(cores) ? String(cores) : cores.toFixed(1);
}

function firstReason(
  t: Translate,
  wait: BuildQueueWait | null,
  environment: BuildQueueEnvironment,
): string {
  if (!wait) return "";
  switch (wait.kind) {
    case "room":
      return wait.needCores === 1 || wait.needCores === null
        ? t("buildQueue.reason.roomOne")
        : t("buildQueue.reason.room", { n: formatCores(wait.needCores) });
    case "outside":
      return t("buildQueue.reason.outside");
    case "slot": {
      const holder = environment.running.find((row) => row.id === wait.behindId);
      return t("buildQueue.reason.slot", { job: holder?.label ?? "" });
    }
    case "starting":
      return t("buildQueue.reason.starting");
    case "memory":
    case "restart":
    case "measuring":
      return t(`buildQueue.reason.${wait.kind}`);
    default:
      return "";
  }
}

function holdText(t: Translate, kind: BuildQueueWait["kind"], until: number | null) {
  const reason =
    kind === "memory" || kind === "restart" || kind === "measuring"
      ? t(`buildQueue.reason.${kind}`)
      : t("buildQueue.reason.held");
  return until
    ? t("buildQueue.holdUntil", { reason, time: formatTimeOfDay(new Date(until)) })
    : reason;
}

const HEADING_ICON = <TaskCardIcon kind="buildQueue" />;

const styles = StyleSheet.create((theme) => {
  const threadColor = (name: JobColorName) => {
    if (name === "neutral") return theme.colors.foregroundMuted;
    return name ? identityForeground(name, theme.colorScheme) : theme.colors.foregroundExtraMuted;
  };
  return {
    body: { gap: theme.spacing[3], paddingBottom: theme.spacing[2] },
    inset: { paddingHorizontal: TASK_CARD_BODY_INSET },
    environment: { gap: theme.spacing[1] },
    environmentHead: { flexDirection: "row", alignItems: "baseline", gap: theme.spacing[2] },
    environmentName: {
      color: theme.colors.foregroundMuted,
      fontSize: theme.fontSize.sm,
      fontWeight: theme.fontWeight.medium,
      textTransform: "uppercase",
      flexShrink: 0,
    },
    environmentFacts: {
      flex: 1,
      textAlign: "right",
      color: theme.colors.foregroundMuted,
      fontSize: theme.fontSize.sm,
      fontVariant: ["tabular-nums"],
    },
    error: { color: theme.colors.statusDanger, fontSize: theme.fontSize.sm },
    hold: { color: theme.colors.statusWarning, fontSize: theme.fontSize.sm },
    bar: {
      height: theme.spacing[1.5],
      borderRadius: theme.borderRadius.sm,
      overflow: "hidden",
      flexDirection: "row",
      backgroundColor: theme.colors.surface2,
      marginTop: theme.spacing[1],
    },
    segment: { height: "100%", borderRightWidth: 1, borderRightColor: theme.colors.surfaceSidebar },
    otherSegment: { backgroundColor: theme.colors.borderAccent },
    target: {
      position: "absolute",
      top: 0,
      bottom: 0,
      width: 2,
      marginLeft: -1,
      backgroundColor: theme.colors.foreground,
    },
    axis: { marginTop: theme.spacing[1], minHeight: theme.spacing[4] },
    axisTrack: { flex: 1, alignSelf: "stretch", position: "relative" },
    tick: {
      position: "absolute",
      top: 0,
      width: TICK_SPACING,
      marginLeft: -TICK_SPACING / 2,
      textAlign: "center",
      color: theme.colors.foregroundExtraMuted,
      fontSize: theme.fontSize.sm,
    },
    runningGroup: {
      backgroundColor: theme.colors.surface2,
      borderRadius: theme.borderRadius.lg,
      paddingBottom: theme.spacing[1],
    },
    divider: {
      height: 0,
      borderWidth: 1,
      borderStyle: "dashed",
      borderColor: theme.colors.border,
      marginVertical: theme.spacing[2],
      marginHorizontal: TASK_CARD_BODY_INSET,
    },
    groupHead: {
      flexDirection: "row",
      alignItems: "center",
      gap: theme.spacing[1.5],
      paddingTop: theme.spacing[1],
    },
    groupTitle: {
      color: theme.colors.foregroundMuted,
      fontSize: theme.fontSize.sm,
      fontWeight: theme.fontWeight.medium,
    },
    firstReason: { color: theme.colors.statusWarning, fontSize: theme.fontSize.sm },
    // Two-line rows keep balanced vertical padding inside the row's hover fill.
    row: {
      flex: 1,
      flexDirection: "row",
      alignItems: "center",
      paddingTop: theme.spacing[2],
      paddingBottom: theme.spacing[2],
      borderRadius: theme.borderRadius.md,
    },
    rowMine: { backgroundColor: theme.colors.surface3 },
    firstPosition: { color: theme.colors.statusWarning },
    labelColumn: (width: number) => ({
      width,
      paddingRight: theme.spacing[2],
      justifyContent: "center",
    }),
    jobLabel: { color: theme.colors.foreground, fontSize: theme.fontSize.sm },
    threadLine: { flexDirection: "row", alignItems: "center", gap: theme.spacing[1] },
    threadName: { flexShrink: 1, fontSize: theme.fontSize.sm },
    threadText: (name: JobColorName) => ({ color: threadColor(name) }),
    threadFill: (name: JobColorName) => ({ backgroundColor: threadColor(name) }),
    threadBorder: (name: JobColorName) => ({ borderColor: threadColor(name) }),
    threadTint: (name: JobColorName) => ({
      backgroundColor: name && name !== "neutral" ? identityTint(name) : theme.colors.surface2,
    }),
    track: { flex: 1, alignSelf: "stretch", position: "relative", overflow: "hidden" },
    nowLine: {
      position: "absolute",
      top: 0,
      bottom: 0,
      width: 1,
      backgroundColor: theme.colors.foregroundExtraMuted,
    },
    runBar: {
      position: "absolute",
      top: "22%",
      height: "56%",
      minWidth: theme.spacing[1],
      borderRadius: theme.borderRadius.sm,
    },
    expectedBar: {
      position: "absolute",
      top: "22%",
      height: "56%",
      borderWidth: 1,
      borderStyle: "dashed",
      borderLeftWidth: 0,
      borderTopRightRadius: theme.borderRadius.sm,
      borderBottomRightRadius: theme.borderRadius.sm,
    },
    unknownEnd: {
      position: "absolute",
      top: "22%",
      height: "56%",
      width: theme.spacing[2],
      borderWidth: 1,
      borderStyle: "dashed",
      borderLeftWidth: 0,
      borderTopRightRadius: theme.borderRadius.sm,
      borderBottomRightRadius: theme.borderRadius.sm,
    },
    waitBar: {
      position: "absolute",
      top: "36%",
      height: "28%",
      minWidth: theme.spacing[1],
      borderRadius: theme.borderRadius.sm,
      borderWidth: 1,
    },
    tagColumn: { width: 64, paddingLeft: theme.spacing[1.5], justifyContent: "center" },
    tagMine: { color: theme.colors.foreground, fontWeight: theme.fontWeight.medium },
    legend: {
      flexDirection: "row",
      flexWrap: "wrap",
      alignItems: "center",
      gap: theme.spacing[1],
      marginTop: theme.spacing[2],
    },
    legendSwatch: {
      width: theme.spacing[2],
      height: theme.spacing[1.5],
      borderRadius: theme.borderRadius.sm,
      marginLeft: theme.spacing[1],
    },
    legendRunning: { backgroundColor: theme.colors.foregroundMuted },
    legendWaiting: {
      borderWidth: 1,
      borderColor: theme.colors.foregroundMuted,
      backgroundColor: theme.colors.surface2,
    },
    legendUnknown: {
      borderWidth: 1,
      borderStyle: "dashed",
      borderColor: theme.colors.foregroundMuted,
    },
  };
});
