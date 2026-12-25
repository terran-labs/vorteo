import type { GraphPracticeProject } from "@getpaseo/protocol/graph-practice";
import { useCallback, useMemo } from "react";
import { Text, View } from "react-native";
import { useTranslation } from "react-i18next";
import { StyleSheet } from "react-native-unistyles";
import { SettingsCard, SettingsRow, SettingsSection } from "@/components/settings";
import { Button } from "@/components/ui/button";
import { SkeletonRows } from "@/components/ui/skeleton-rows";
import { Switch } from "@/components/ui/switch";
import { useStartTime } from "@/hooks/use-time-ago";
import { useGraphPracticeOffered } from "../availability";
import { useFlows } from "../use-flows";
import { practiceStanding } from "./practice-model";
import { PracticeReport } from "./practice-report";
import { refusalWords, standingWords } from "./practice-words";
import { usePractice } from "./use-practice";
import { usePracticeChange } from "./use-practice-change";
import type { FlowSectionProps } from "./work-section";

interface PracticeSectionProps extends FlowSectionProps {
  /** The newest version the Host holds, which is the one to practice with. Null when never saved. */
  newest: number | null;
}

/** Which Factory projects a flow looks on at, and whether it would have done their work the same. */
export function FlowPracticeSection(props: PracticeSectionProps) {
  const offered = useGraphPracticeOffered(props.serverId);
  return offered ? <Practice key={`${props.serverId}:${props.flow.id}`} {...props} /> : null;
}

function Practice({ serverId, flow, newest, active }: PracticeSectionProps) {
  const { t } = useTranslation();
  const { projects, connected, message, retry } = usePractice(serverId, flow.id, active);
  let content = null;
  if (projects && projects.length > 0) {
    content = (
      <>
        {newest === null ? (
          <Text style={styles.text} testID="flow-practice-save-first">
            {t("flowBoard.practice.saveFirst")}
          </Text>
        ) : null}
        <Projects
          serverId={serverId}
          flowId={flow.id}
          newest={newest}
          projects={projects}
          connected={connected}
          active={active}
        />
      </>
    );
  } else if (connected && !message) {
    content = projects ? (
      <Text style={styles.text}>{t("flowBoard.practice.noProjects")}</Text>
    ) : (
      <SkeletonRows label={t("flowBoard.practice.title")} count={2} />
    );
  }
  return (
    <SettingsSection title={t("flowBoard.practice.title")} testID="flow-practice" flush>
      <View style={styles.block}>
        <Text style={styles.text}>{t("flowBoard.practice.intro")}</Text>
        {message ? (
          <View style={styles.failed} testID="flow-practice-problem">
            <Text style={styles.error} accessibilityRole="alert">
              {message}
            </Text>
            <Button variant="outline" size="sm" onPress={retry}>
              {t("common.actions.retry")}
            </Button>
          </View>
        ) : null}
        {connected ? null : (
          <Text style={styles.text}>{t("workspace.terminal.hostDisconnected")}</Text>
        )}
        {content}
      </View>
    </SettingsSection>
  );
}

/** Every project with its switch, then a report for each that practices with this flow. */
function Projects({
  serverId,
  flowId,
  newest,
  projects,
  connected,
  active,
}: {
  serverId: string;
  flowId: string;
  newest: number | null;
  projects: readonly GraphPracticeProject[];
  connected: boolean;
  active: boolean;
}) {
  const otherChosen = projects.some(({ graph }) => graph && graph.graphId !== flowId);
  // Only another flow's name has to be looked up.
  const { data: flows } = useFlows(serverId, otherChosen);
  const nameOf = useCallback(
    (graphId: string) => flows?.find(({ id }) => id === graphId)?.name || graphId,
    [flows],
  );
  const reported = projects.filter(
    ({ graph, report, reportError }) => graph?.graphId === flowId && (report || reportError),
  );
  return (
    <>
      <SettingsCard>
        {projects.map((project) => (
          <ProjectRow
            key={project.projectId}
            serverId={serverId}
            flowId={flowId}
            newest={newest}
            project={project}
            connected={connected}
            nameOf={nameOf}
            active={active}
          />
        ))}
      </SettingsCard>
      {reported.map((project) => (
        <PracticeReport key={project.projectId} project={project} />
      ))}
    </>
  );
}

interface ProjectRowProps {
  serverId: string;
  flowId: string;
  newest: number | null;
  project: GraphPracticeProject;
  connected: boolean;
  nameOf: (graphId: string) => string;
  active: boolean;
}

/** One project: how it stands, its switch, and the way to a newer version of the flow. */
function ProjectRow({
  serverId,
  flowId,
  newest,
  project,
  connected,
  nameOf,
  active,
}: ProjectRowProps) {
  const { t } = useTranslation();
  const { projectId, repository } = project;
  const standing = practiceStanding(project, { id: flowId, newest });
  const { turnOn, turnOff, busy, wanted, error } = usePracticeChange({
    serverId,
    flowId,
    newest,
    project,
    nameOf,
    active,
  });
  const change = useCallback((on: boolean) => (on ? turnOn() : turnOff()), [turnOff, turnOn]);
  const chosen = standing.kind === "here";
  const isOn = wanted ? wanted === "on" : chosen;
  const blocked = !connected || busy || standing.kind === "unknown" || (!chosen && newest === null);
  const hint = useMemo(
    () => <Standing project={project} flowId={flowId} newest={newest} nameOf={nameOf} />,
    [flowId, nameOf, newest, project],
  );
  return (
    <SettingsRow
      label={repository}
      hint={hint}
      error={error ?? undefined}
      testID={`flow-practice-project-${projectId}`}
    >
      <View style={styles.controls}>
        {chosen && standing.behind ? (
          <Button
            variant="outline"
            size="sm"
            onPress={turnOn}
            disabled={blocked}
            testID={`flow-practice-newer-${projectId}`}
          >
            {t("flowBoard.practice.useNewer", { version: newest })}
          </Button>
        ) : null}
        <Switch
          value={isOn}
          onValueChange={change}
          disabled={blocked}
          aria-busy={busy}
          accessibilityLabel={t("flowBoard.practice.switch", { project: repository })}
          testID={`flow-practice-switch-${projectId}`}
        />
      </View>
    </SettingsRow>
  );
}

function Standing({
  project,
  flowId,
  newest,
  nameOf,
}: Pick<ProjectRowProps, "project" | "flowId" | "newest" | "nameOf">) {
  const { t } = useTranslation();
  const standing = practiceStanding(project, { id: flowId, newest });
  const time = Date.parse(project.since ?? "");
  const since = useStartTime(Number.isFinite(time) ? new Date(time) : null).full;
  const refusal = refusalWords(project);
  return (
    <View>
      <Text style={styles.hint}>{standingWords(standing, { since, nameOf }, t)}</Text>
      {refusal ? <Text style={styles.refusal}>{refusal}</Text> : null}
      {standing.kind === "here" && standing.behind ? (
        <Text style={styles.hint}>{t("flowBoard.practice.newer")}</Text>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  block: { gap: theme.spacing[3] },
  text: { color: theme.colors.foregroundMuted, fontSize: theme.fontSize.base },
  failed: { alignItems: "flex-start", gap: theme.spacing[2] },
  error: { color: theme.colors.statusDanger, fontSize: theme.fontSize.base },
  controls: { flexDirection: "row", alignItems: "center", gap: theme.spacing[3] },
  hint: { color: theme.colors.foregroundMuted, fontSize: theme.fontSize.sm },
  refusal: { color: theme.colors.statusWarning, fontSize: theme.fontSize.sm },
}));
