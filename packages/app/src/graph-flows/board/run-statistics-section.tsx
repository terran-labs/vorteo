import type { GraphStatistics, GraphStepStatistics } from "@getpaseo/protocol/graphs";
import { useMemo, type ReactNode } from "react";
import { Text, View } from "react-native";
import { useTranslation } from "react-i18next";
import { StyleSheet } from "react-native-unistyles";
import { SettingsSection } from "@/components/settings";
import { Button } from "@/components/ui/button";
import { SkeletonRows } from "@/components/ui/skeleton-rows";
import {
  useGraphRunsOfHost,
  useGraphStatistics,
  type GraphStatisticsRead,
} from "@/graph-runs/use-graph-runs";
import { runStateWords } from "@/graph-runs/words";
import { Panel, StatTile } from "@/screens/factory/overview-kit";
import { formatDuration } from "@/utils/duration";
import { PerDay } from "./per-day";
import { countEnds, listedRunFigures } from "./run-statistics";
import { runsOfFlow } from "./run-tasks";
import type { FlowSectionProps } from "./work-section";

/** How a flow's runs have gone, as its Host counted them. */
export function RunStatistics({
  serverId,
  flow,
  active,
  beside = false,
}: FlowSectionProps & {
  /** Beside Factory's own figures. It then shows only when there is something to say. */
  beside?: boolean;
}) {
  const { t } = useTranslation();
  const read = useGraphStatistics(serverId, flow.id, active);
  const { statistics } = read;
  const counted = statistics !== null && statistics.runs.started > 0;
  if (beside && !counted && read.status !== "failed") return null;
  return (
    <SettingsSection
      title={t(beside ? "flowBoard.statistics.ofRuns" : "flowBoard.statistics.title")}
      testID={beside ? "flow-run-statistics" : "flow-statistics"}
      flush
    >
      <View style={styles.block}>
        {read.message ? (
          <View style={styles.failed}>
            <Text style={styles.error} accessibilityRole="alert">
              {read.message}
            </Text>
            <Button variant="outline" size="sm" onPress={read.retry}>
              {t("common.actions.retry")}
            </Button>
          </View>
        ) : null}
        {counted ? (
          <Figures serverId={serverId} flowId={flow.id} active={active} statistics={statistics} />
        ) : (
          <NothingCounted read={read} />
        )}
      </View>
    </SettingsSection>
  );
}

function NothingCounted({ read: { status, statistics } }: { read: GraphStatisticsRead }) {
  const { t } = useTranslation();
  if (statistics) return <Text style={styles.text}>{t("flowBoard.noRuns")}</Text>;
  switch (status) {
    case "loading":
      return <SkeletonRows label={t("flowBoard.statistics.title")} count={2} />;
    case "offline":
      return <Text style={styles.text}>{t("workspace.terminal.hostDisconnected")}</Text>;
    case "unavailable":
      return <Text style={styles.text}>{t("flowBoard.statistics.unavailable")}</Text>;
    default:
      return null;
  }
}

function Figures({
  serverId,
  flowId,
  active,
  statistics,
}: {
  serverId: string;
  flowId: string;
  active: boolean;
  statistics: GraphStatistics;
}) {
  const { t } = useTranslation();
  const { runs, steps, questionsAsked } = statistics;
  const { done, failed, stopped } = countEnds(runs.ended);
  const list = useGraphRunsOfHost(serverId, active);
  const listed = useMemo(() => {
    const now = Date.now();
    return { now, ...listedRunFigures(runsOfFlow(list.runs, flowId).ended, now) };
  }, [flowId, list.runs]);
  const { middleMs, timed, perDay, now } = listed;
  let perRunDetail: string | undefined;
  if (middleMs !== null) perRunDetail = t("flowBoard.statistics.perRunDetail", { number: timed });
  else if (done === 0) perRunDetail = t("flowBoard.statistics.perRunNone");
  return (
    <>
      <View style={styles.tiles}>
        <StatTile
          label={t("flowBoard.statistics.runsFinished")}
          value={String(done)}
          detail={t("flowBoard.statistics.runsStarted", { number: runs.started })}
        />
        <StatTile
          label={t("flowBoard.statistics.runsInProgress")}
          value={String(runs.underWay)}
          detail={t("flowBoard.statistics.waitingDetail", { number: runs.needsInput })}
        />
        <StatTile
          label={t("flowBoard.statistics.failedOrStopped")}
          value={String(failed + stopped)}
          detail={t("flowBoard.statistics.failedOrStoppedDetail", { failed, stopped })}
        />
        <StatTile
          label={t("flowBoard.statistics.perRun")}
          value={middleMs === null ? "—" : formatDuration(middleMs)}
          detail={perRunDetail}
        />
        <StatTile
          label={t("flowBoard.statistics.questions")}
          value={String(questionsAsked)}
          detail={t("flowBoard.statistics.questionsDetail")}
        />
        {runs.damaged > 0 ? (
          <StatTile
            label={t("flowBoard.statistics.damaged")}
            value={String(runs.damaged)}
            detail={t("flowBoard.statistics.damagedDetail")}
            tone="danger"
          />
        ) : null}
        <StatTile
          label={t("flowBoard.statistics.tokens")}
          value="—"
          detail={t("flowBoard.statistics.tokensDetail")}
        />
      </View>
      {list.status === "ready" && !list.truncated ? (
        <PerDay perDay={perDay} now={now} label="flowBoard.statistics.runsPerDayLabel" />
      ) : null}
      {list.truncated ? (
        <Text style={styles.text}>{t("flowBoard.statistics.runsPerDayHidden")}</Text>
      ) : null}
      {runs.ended.length ? <Ends ended={runs.ended} /> : null}
      {steps.length ? <Steps steps={steps} /> : null}
    </>
  );
}

function Ends({ ended }: { ended: GraphStatistics["runs"]["ended"] }) {
  const { t } = useTranslation();
  return (
    <Panel title={t("flowBoard.statistics.ends")}>
      {ended.map(({ end, kind, runs }) => (
        <Row
          key={`${kind}:${end}`}
          name={runStateWords({ state: "ended", end, endKind: kind }, t)}
          facts={String(runs)}
        />
      ))}
    </Panel>
  );
}

function Steps({ steps }: { steps: readonly GraphStepStatistics[] }) {
  const { t } = useTranslation();
  return (
    <Panel title={t("flowBoard.statistics.steps")} testID="flow-step-statistics">
      {steps.map((step) => (
        <StepRow key={step.name} step={step} />
      ))}
      <Text style={styles.note}>{t("flowBoard.statistics.stepsNote")}</Text>
    </Panel>
  );
}

function StepRow({
  step: { name, ran, ranAgain, mostTries, took },
}: {
  step: GraphStepStatistics;
}) {
  const { t } = useTranslation();
  const facts = [t("flowBoard.statistics.stepRan", { number: ran })];
  if (ranAgain > 0) {
    facts.push(t("flowBoard.statistics.stepAgain", { number: ranAgain, tries: mostTries }));
  }
  if (took) {
    const middle = formatDuration(took.middleMs);
    facts.push(
      t("flowBoard.statistics.stepTook", { middle, slowest: formatDuration(took.slowestMs) }),
    );
  } else if (ran > 0) {
    facts.push(t("flowBoard.statistics.stepNever"));
  }
  return <Row name={name} facts={facts.join(" · ")} />;
}

function Row({ name, facts }: { name: ReactNode; facts: string }) {
  return (
    <View style={styles.row}>
      <Text style={styles.name}>{name}</Text>
      <Text style={styles.facts}>{facts}</Text>
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  block: { gap: theme.spacing[3] },
  tiles: { flexDirection: "row", flexWrap: "wrap", gap: theme.spacing[2] },
  text: { color: theme.colors.foregroundMuted, fontSize: theme.fontSize.base },
  failed: { alignItems: "flex-start", gap: theme.spacing[2] },
  error: { color: theme.colors.statusDanger, fontSize: theme.fontSize.base },
  row: {
    flexDirection: "row",
    flexWrap: "wrap",
    justifyContent: "space-between",
    columnGap: theme.spacing[3],
    rowGap: 2,
  },
  name: {
    color: theme.colors.foreground,
    fontSize: theme.fontSize.base,
    fontWeight: theme.fontWeight.medium,
  },
  facts: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
    fontVariant: ["tabular-nums"],
  },
  note: { color: theme.colors.foregroundExtraMuted, fontSize: theme.fontSize.sm },
}));
