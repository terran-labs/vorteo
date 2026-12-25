import { useMemo, useState } from "react";
import { Text, View } from "react-native";
import { useTranslation } from "react-i18next";
import { StyleSheet } from "react-native-unistyles";
import { SettingsSection } from "@/components/settings";
import type { ProjectFactoryState } from "@/components/sidebar/factory-state";
import { ColumnChart, Panel, SampleTag, StatTile } from "@/screens/factory/overview-kit";
import {
  dayLabels,
  factoryUsage,
  formatCompact,
  formatHours,
  formatPercent,
  formatUsd,
  median,
  type FactoryAgentLookup,
  type UsageTotals,
} from "@/screens/factory/overview-model";
import {
  sampleAgentLookup,
  sampleFactory,
  SAMPLE_HISTORY,
} from "@/screens/factory/overview-sample";
import { useFactoryAgentsByHost } from "@/screens/factory/session-reads";
import { FACTORY_ONE_ISSUE_ID } from "../model/starters";
import { useBoardProject } from "./board-project";
import { useFactoryTasks } from "./factory-source";
import { factoryIssues, type FactoryReads } from "./factory-tasks";
import { sampleTaskList } from "./sample-tasks";
import {
  countFinishedPerDay,
  flowStatistics,
  issuesInRepair,
  type FlowStatistics,
} from "./statistics-model";
import type { FlowSectionProps } from "./work-section";

/** How a flow is doing, in the figures Factory's overview uses. */
export function FlowStatisticsSection(props: FlowSectionProps) {
  const { t } = useTranslation();
  if (props.flow.id === FACTORY_ONE_ISSUE_ID) return <FactoryStatistics {...props} />;
  return (
    <SettingsSection title={t("flowBoard.statistics.title")} testID="flow-statistics" flush>
      <Text style={styles.text}>{t("flowBoard.statistics.notYet")}</Text>
    </SettingsSection>
  );
}

function FactoryStatistics({ serverId, active }: FlowSectionProps) {
  const { chosen } = useBoardProject(serverId, active);
  if (!chosen) return null;
  if (chosen.kind === "sample") return <SampleStatistics serverId={serverId} />;
  return (
    <ProjectStatistics
      key={chosen.projectId}
      serverId={serverId}
      projectId={chosen.projectId}
      active={active}
    />
  );
}

function SampleStatistics({ serverId }: { serverId: string }) {
  const [now] = useState(() => Date.now());
  const { figures, usage } = useMemo(() => {
    const issues = sampleFactory(serverId, now).entry.issues ?? [];
    return {
      figures: flowStatistics({
        tasks: sampleTaskList(serverId, now).tasks,
        waitingKnown: true,
        repairing: issues.filter((issue) => issue.stage === "repair").length,
        finishedPerDay: SAMPLE_HISTORY.mergedPerDay,
        hoursPerTask: SAMPLE_HISTORY.cycleHours,
      }),
      usage: factoryUsage(issues, [], sampleAgentLookup(now), serverId).total,
    };
  }, [now, serverId]);
  return <Statistics figures={figures} usage={usage} now={now} sample />;
}

function ProjectStatistics({
  serverId,
  projectId,
  active,
}: {
  serverId: string;
  projectId: string;
  active: boolean;
}) {
  const { list, reads, state } = useFactoryTasks({ serverId, projectId, active });
  const usage = useOpenThreadUsage(reads, state, serverId);
  const [openedAt] = useState(() => Date.now());
  // The clock moves with the reads, so the days hold still between them.
  const now = list.updatedAt ? Date.parse(list.updatedAt) : openedAt;
  const figures = useMemo(
    () =>
      reads &&
      flowStatistics({
        tasks: list.tasks,
        waitingKnown: list.waitingKnown,
        repairing: issuesInRepair(reads),
        finishedPerDay: countFinishedPerDay(reads.view?.betas, now),
        hoursPerTask: null,
      }),
    [list.tasks, list.waitingKnown, now, reads],
  );
  // The work section above says why there is nothing to show.
  return figures ? <Statistics figures={figures} usage={usage} now={now} /> : null;
}

/** Usage of the threads now open, as Factory's overview counts it. */
function useOpenThreadUsage(
  reads: FactoryReads | null,
  state: ProjectFactoryState | null,
  serverId: string,
): UsageTotals {
  const agentsByHost = useFactoryAgentsByHost();
  return useMemo(() => {
    const lookup: FactoryAgentLookup = (agentId, host) => {
      const agents = Object.hasOwn(agentsByHost, host) ? agentsByHost[host] : undefined;
      const agent = agents?.get(agentId);
      if (!agent) return undefined;
      return { provider: agent.provider, usage: agent.lastUsage, createdAt: agent.createdAt };
    };
    const roles = (state?.roles ?? []).map(({ role, agentId }) => ({ serverId, role, agentId }));
    return factoryUsage(reads ? factoryIssues(reads) : [], roles, lookup, serverId).total;
  }, [agentsByHost, reads, serverId, state]);
}

const SAMPLE_BADGE = <SampleTag />;

function Statistics({
  figures,
  usage,
  now,
  sample = false,
}: {
  figures: FlowStatistics;
  usage: UsageTotals;
  now: number;
  sample?: boolean;
}) {
  const { t } = useTranslation();
  const { checks, finishedPerDay: perDay, hoursPerTask, waiting } = figures;
  const notRecorded = t("flowBoard.statistics.notRecorded");
  return (
    <SettingsSection
      title={t("flowBoard.statistics.title")}
      trailing={sample ? SAMPLE_BADGE : undefined}
      testID="flow-statistics"
      flush
    >
      <View style={styles.block}>
        <View style={styles.tiles}>
          <StatTile
            label={t("flowBoard.statistics.finished")}
            value={perDay ? String(sum(perDay.slice(-7))) : "—"}
            detail={perDay ? t("flowBoard.statistics.finishedDetail") : notRecorded}
          />
          <StatTile
            label={t("flowBoard.statistics.waiting")}
            value={waiting === null ? "—" : String(waiting)}
            detail={
              waiting === null
                ? t("flowBoard.notKnown")
                : t("flowBoard.statistics.waitingDetail", { number: figures.needsInput })
            }
          />
          <StatTile
            label={t("flowBoard.statistics.inProgress")}
            value={String(figures.inProgress)}
            detail={t("flowBoard.statistics.inProgressDetail")}
          />
          <StatTile
            label={t("flowBoard.statistics.perIssue")}
            value={hoursPerTask ? formatHours(median(hoursPerTask)) : "—"}
            detail={hoursPerTask ? t("projectFactory.reports.kpi.cycleTimeDetail") : notRecorded}
          />
          <StatTile
            label={t("flowBoard.statistics.repairing")}
            value={String(figures.repairing)}
            detail={t("flowBoard.statistics.repairingDetail")}
          />
          <StatTile
            label={t("projectFactory.reports.kpi.passRate")}
            value={formatPercent(checks.finished ? checks.passing / checks.finished : null)}
            detail={t("projectFactory.reports.kpi.passRateDetail", { count: checks.finished })}
          />
          <StatTile
            label={t("projectFactory.reports.kpi.tokens")}
            value={formatCompact(usage.tokens)}
            detail={t("projectFactory.reports.kpi.tokensDetail", {
              cached: formatCompact(usage.cachedTokens),
            })}
          />
          <StatTile
            label={t("projectFactory.reports.kpi.spend")}
            value={formatUsd(usage.costUsd)}
            detail={t("projectFactory.reports.apiEquivalent")}
          />
        </View>
        {perDay ? <PerDay perDay={perDay} now={now} sample={sample} /> : null}
      </View>
    </SettingsSection>
  );
}

function PerDay({
  perDay,
  now,
  sample,
}: {
  perDay: readonly number[];
  now: number;
  sample: boolean;
}) {
  const { t } = useTranslation();
  const labels = useMemo(() => dayLabels(perDay.length, now), [now, perDay.length]);
  return (
    <Panel title={t("flowBoard.statistics.perDay")} sample={sample}>
      <ColumnChart
        values={perDay}
        labels={labels}
        accessibilityLabel={t("flowBoard.statistics.perDayLabel", {
          days: perDay.length,
          total: sum(perDay),
        })}
      />
    </Panel>
  );
}

function sum(values: readonly number[]): number {
  return values.reduce((total, value) => total + value, 0);
}

const styles = StyleSheet.create((theme) => ({
  block: { gap: theme.spacing[3] },
  tiles: { flexDirection: "row", flexWrap: "wrap", gap: theme.spacing[2] },
  text: { color: theme.colors.foregroundMuted, fontSize: theme.fontSize.base },
}));
