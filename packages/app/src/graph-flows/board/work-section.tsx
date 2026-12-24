import { useMemo, useState, type ReactNode } from "react";
import { Text, View } from "react-native";
import { useTranslation } from "react-i18next";
import { StyleSheet } from "react-native-unistyles";
import { SettingsSection } from "@/components/settings";
import { Button } from "@/components/ui/button";
import { StatusBadge } from "@/components/ui/status-badge";
import { PLUGIN_SURFACE_MESSAGES } from "@/plugins/surface-contribution";
import { SampleTag, SnapshotAge } from "@/screens/factory/overview-kit";
import type { SavedGraph } from "../model/engine";
import { FACTORY_ONE_ISSUE_ID } from "../model/starters";
import { flowSteps } from "../model/steps";
import { useBoardProject } from "./board-project";
import { useFactoryTasks } from "./factory-source";
import { useGraphRunTasks } from "./graph-run-source";
import type { FlowStep } from "./placement";
import { ProjectPicker } from "./project-picker";
import { sampleTaskList } from "./sample-tasks";
import { TaskBoard } from "./task-board";
import type { FlowTaskList } from "./tasks";

export interface FlowSectionProps {
  serverId: string;
  flow: SavedGraph;
  /** Reads only while its page is in front. */
  active: boolean;
}

/** The work of one flow: every task it processes, in the column of the step it is at. */
export function FlowWorkSection(props: FlowSectionProps) {
  return props.flow.id === FACTORY_ONE_ISSUE_ID ? (
    <FactoryWork {...props} />
  ) : (
    <GraphRunWork {...props} />
  );
}

function useSteps(flow: SavedGraph): FlowStep[] {
  return useMemo(() => flowSteps(flow).map(({ place, name }) => ({ id: place, name })), [flow]);
}

function GraphRunWork({ serverId, flow }: FlowSectionProps) {
  const { t } = useTranslation();
  const steps = useSteps(flow);
  const list = useGraphRunTasks(flow.id);
  return (
    <WorkFrame list={list}>
      {list.tasks.length === 0 ? <Text style={styles.text}>{t("flowBoard.noTasks")}</Text> : null}
      <TaskBoard steps={steps} tasks={list.tasks} serverId={serverId} />
    </WorkFrame>
  );
}

function FactoryWork({ serverId, flow, active }: FlowSectionProps) {
  const { t } = useTranslation();
  const steps = useSteps(flow);
  const project = useBoardProject(serverId, active);
  const { chosen } = project;
  const lead = (
    <>
      <Text style={styles.text}>{t("flowBoard.fixedOrder")}</Text>
      <ProjectPicker serverId={serverId} project={project} />
    </>
  );
  if (!chosen) {
    return (
      <WorkFrame list={null} lead={lead}>
        <Text style={styles.text}>{t("projectFactory.loading")}</Text>
      </WorkFrame>
    );
  }
  if (chosen.kind === "sample") {
    return <SampleWork serverId={serverId} steps={steps} lead={lead} />;
  }
  return (
    <ProjectWork
      key={chosen.projectId}
      serverId={serverId}
      projectId={chosen.projectId}
      steps={steps}
      active={active}
      lead={lead}
    />
  );
}

interface WorkProps {
  serverId: string;
  steps: readonly FlowStep[];
  /** What the section says before its board. */
  lead: ReactNode;
}

const SAMPLE_BADGE = <SampleTag />;

function SampleWork({ serverId, steps, lead }: WorkProps) {
  const { t } = useTranslation();
  const [openedAt] = useState(() => Date.now());
  const list = useMemo(() => sampleTaskList(serverId, openedAt), [openedAt, serverId]);
  return (
    <WorkFrame list={list} lead={lead} badge={SAMPLE_BADGE}>
      <Text style={styles.text}>{t("flowBoard.sampleNotice")}</Text>
      <TaskBoard steps={steps} tasks={list.tasks} serverId={serverId} />
    </WorkFrame>
  );
}

function ProjectWork({
  serverId,
  projectId,
  steps,
  active,
  lead,
}: WorkProps & { projectId: string; active: boolean }) {
  const { t } = useTranslation();
  const { list, state, availability } = useFactoryTasks({ serverId, projectId, active });
  const stopped = state && state.state !== "on" ? state.state : null;
  const badge = useMemo(
    () =>
      stopped ? (
        <StatusBadge label={t(`projectFactory.states.${stopped}`)} variant="warning" />
      ) : null,
    [stopped, t],
  );
  const missing = !state && availability !== "ready" && availability !== "loading";
  let content = <TaskBoard steps={steps} tasks={list.tasks} serverId={serverId} />;
  if (missing) {
    const words =
      availability === "offline"
        ? PLUGIN_SURFACE_MESSAGES.offline
        : t("projectFactory.states.unavailable");
    content = <Text style={styles.text}>{words}</Text>;
  } else if (state?.state === "off") {
    content = <Text style={styles.text}>{t("flowBoard.factoryOff")}</Text>;
  } else if (list.tasks.length === 0 && list.status !== "ready") {
    // A failed first read says so above; an empty board would look like an empty queue.
    content = (
      <Text style={styles.text}>
        {list.status === "loading" ? t("projectFactory.loading") : t("flowBoard.notRead")}
      </Text>
    );
  }
  return (
    <WorkFrame list={list} lead={lead} badge={badge}>
      {content}
    </WorkFrame>
  );
}

/** The section heading, how fresh the tasks are, and a failed read with its retry. */
function WorkFrame({
  list,
  lead,
  badge,
  children,
}: {
  list: FlowTaskList | null;
  lead?: ReactNode;
  badge?: ReactNode;
  children: ReactNode;
}) {
  const { t } = useTranslation();
  const updatedAt = list?.updatedAt ?? null;
  const trailing = useMemo(
    () => (
      <View style={styles.meta}>
        <SnapshotAge at={updatedAt} />
        {badge}
      </View>
    ),
    [badge, updatedAt],
  );
  return (
    <SettingsSection
      title={t("flowBoard.work")}
      trailing={trailing}
      testID="flow-work-section"
      flush
    >
      <View style={styles.block}>
        {lead}
        {list?.message ? (
          <View style={styles.failed}>
            <Text style={styles.error} accessibilityRole="alert">
              {list.message}
            </Text>
            <Button variant="outline" size="sm" onPress={list.retry}>
              {t("common.actions.retry")}
            </Button>
          </View>
        ) : null}
        {children}
      </View>
    </SettingsSection>
  );
}

const styles = StyleSheet.create((theme) => ({
  block: { gap: theme.spacing[3] },
  text: { color: theme.colors.foregroundMuted, fontSize: theme.fontSize.base },
  meta: { flexDirection: "row", alignItems: "center", gap: theme.spacing[3], flexWrap: "wrap" },
  failed: { alignItems: "flex-start", gap: theme.spacing[2] },
  error: { color: theme.colors.statusDanger, fontSize: theme.fontSize.base },
}));
