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
import { confirmDialog } from "@/utils/confirm-dialog";
import { useGraphPracticeOffered } from "../availability";
import { useFlows, useFlowVersions } from "../use-flows";
import { practiceStanding, type PracticeChoice, type PracticeStanding } from "./practice-model";
import { PracticeReport } from "./practice-report";
import { refusalWords, standingWords } from "./practice-words";
import { usePractice, useSetPractice } from "./use-practice";
import type { FlowSectionProps } from "./work-section";

/** Which Factory projects a flow looks on at, and whether it would have done their work the same. */
export function FlowPracticeSection(props: FlowSectionProps) {
  const offered = useGraphPracticeOffered(props.serverId);
  return offered ? <Practice key={props.flow.id} {...props} /> : null;
}

function Practice({ serverId, flow, active }: FlowSectionProps) {
  const { t } = useTranslation();
  const { projects, connected, message, retry } = usePractice(serverId, flow.id, active);
  const { newest, neverSaved, notRead, readAgain } = useNewestVersion(serverId, flow.id);
  const problem = message ?? notRead;
  const tryAgain = useCallback(() => {
    retry();
    readAgain();
  }, [readAgain, retry]);
  let content = null;
  if (projects && projects.length > 0) {
    content = (
      <>
        {neverSaved ? (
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
        />
      </>
    );
  } else if (connected && !problem) {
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
        {problem ? (
          <View style={styles.failed} testID="flow-practice-problem">
            <Text style={styles.error} accessibilityRole="alert">
              {problem}
            </Text>
            <Button variant="outline" size="sm" onPress={tryAgain}>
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

/** The newest version the Host holds, which is the one a project can start to practice with. */
function useNewestVersion(serverId: string, flowId: string) {
  const { data, error, refetch } = useFlowVersions(serverId, flowId);
  const readAgain = useCallback(() => void refetch(), [refetch]);
  return {
    newest: data?.at(-1) ?? null,
    neverSaved: data?.length === 0,
    notRead: error?.message ?? null,
    readAgain,
  };
}

/** Every project with its switch, then a report for each that practices with this flow. */
function Projects({
  serverId,
  flowId,
  newest,
  projects,
  connected,
}: {
  serverId: string;
  flowId: string;
  newest: number | null;
  projects: readonly GraphPracticeProject[];
  connected: boolean;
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
  /** The newest version the Host holds. Null for a flow that was never saved, or not read yet. */
  newest: number | null;
  project: GraphPracticeProject;
  connected: boolean;
  nameOf: (graphId: string) => string;
}

/** One project: how it stands, its switch, and the way to a newer version of the flow. */
function ProjectRow({ serverId, flowId, newest, project, connected, nameOf }: ProjectRowProps) {
  const { t } = useTranslation();
  const { projectId, repository } = project;
  const standing = practiceStanding(project, { id: flowId, newest });
  const { mutate, isPending, variables, error } = useSetPractice(serverId, projectId);
  const turnOn = useTurnOn({ flowId, newest, repository, standing, nameOf, mutate });
  const change = useCallback(
    (on: boolean) => (on ? turnOn() : mutate({ mode: "off", graphId: flowId })),
    [flowId, mutate, turnOn],
  );
  const chosen = standing.kind === "here";
  const isOn = isPending ? variables.mode === "practice" : chosen;
  // What was wrong with one version says nothing about the next.
  const outdated = variables?.mode === "practice" && variables.version !== newest;
  const blocked =
    !connected || isPending || standing.kind === "unknown" || (!chosen && newest === null);
  const hint = useMemo(
    () => <Standing project={project} flowId={flowId} newest={newest} nameOf={nameOf} />,
    [flowId, nameOf, newest, project],
  );
  return (
    <SettingsRow
      label={repository}
      hint={hint}
      error={error && !outdated ? error.message : undefined}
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
          aria-busy={isPending}
          accessibilityLabel={t("flowBoard.practice.switch", { project: repository })}
          testID={`flow-practice-switch-${projectId}`}
        />
      </View>
    </SettingsRow>
  );
}

/** Turns practice mode on, and asks first when that ends what the project practices with now. */
function useTurnOn(input: {
  flowId: string;
  newest: number | null;
  repository: string;
  standing: PracticeStanding;
  nameOf: (graphId: string) => string;
  mutate: (choice: PracticeChoice) => void;
}): () => void {
  const { flowId, newest: version, repository: project, standing, nameOf, mutate } = input;
  const { t } = useTranslation();
  const other = standing.kind === "elsewhere" ? nameOf(standing.graphId) : null;
  const present = standing.kind === "here" ? standing.version : null;
  return useCallback(() => {
    if (version === null) return;
    const choose = () => mutate({ mode: "practice", graphId: flowId, version });
    const chooseAfter = (question: Parameters<typeof confirmDialog>[0]) =>
      void confirmDialog(question).then((yes) => (yes ? choose() : undefined));
    if (other !== null) {
      chooseAfter({
        title: t("flowBoard.practice.replaceTitle"),
        message: t("flowBoard.practice.replaceMessage", { project, flow: other }),
        confirmLabel: t("flowBoard.practice.replaceConfirm"),
        cancelLabel: t("flowBoard.practice.keepOther"),
      });
    } else if (present !== null) {
      chooseAfter({
        title: t("flowBoard.practice.newerTitle", { version }),
        message: t("flowBoard.practice.newerMessage"),
        confirmLabel: t("flowBoard.practice.useNewer", { version }),
        cancelLabel: t("flowBoard.practice.keepVersion", { version: present }),
      });
    } else choose();
  }, [flowId, mutate, other, present, project, t, version]);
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
