import type { GraphRunSummary } from "@getpaseo/protocol/graph-runs";
import type { TFunction } from "i18next";
import { useCallback, useMemo } from "react";
import { Text, View } from "react-native";
import { useTranslation } from "react-i18next";
import { StyleSheet } from "react-native-unistyles";
import { StatusMark } from "@/components/status-mark";
import { ExternalLink } from "@/components/ui/external-link";
import { PressHighlight } from "@/components/ui/press-highlight";
import { StatusBadge, type StatusBadgeVariant } from "@/components/ui/status-badge";
import { runWentWrong } from "@/graph-runs/model";
import { openGraphRun } from "@/graph-runs/routes";
import { useGraphRunRequest } from "@/graph-runs/use-graph-runs";
import { runStateWords } from "@/graph-runs/words";
import { useTimeAgo } from "@/hooks/use-time-ago";
import { factoryAgentMarkState, factoryAgentStatusKey } from "@/screens/factory/queue";
import { useSessionStore } from "@/stores/session-store";
import { hoverStyle } from "@/styles/hover";
import { navigateToAgent } from "@/utils/navigate-to-agent";
import { openExternalUrl } from "@/utils/open-external-url";
import { stripeStyles, type ColumnTone } from "./column-tone";
import type { FlowTask } from "./tasks";

const CHECKS_VARIANT: Record<"pending" | "passing" | "failing", StatusBadgeVariant> = {
  pending: "muted",
  passing: "success",
  failing: "error",
};

/** One task of a flow, drawn like a card on Factory's board. */
export function TaskCard({
  task,
  tone,
  serverId,
}: {
  task: FlowTask;
  tone: ColumnTone;
  /** The host whose flow this is; a thread without a host of its own runs there. */
  serverId: string;
}) {
  const { url, run } = task;
  const runId = run?.runId;
  const open = useCallback(() => {
    if (runId) openGraphRun({ serverId, runId });
    else if (url) void openExternalUrl(url).catch(console.error);
  }, [runId, serverId, url]);
  const opens = Boolean(url || runId);
  const titleStyle = [styles.title, opens ? styles.titleLink : null];
  return (
    <View style={[styles.card, stripeStyles[tone]]} testID={`flow-task-${task.key}`}>
      <PressHighlight
        onPress={open}
        disabled={!opens}
        accessibilityRole={opens ? "link" : undefined}
        style={styles.titleRow}
      >
        {task.label ? <Text style={styles.label}>{task.label}</Text> : null}
        <Text style={titleStyle} numberOfLines={2}>
          {run ? <RunTitle run={run} title={task.title} serverId={serverId} /> : task.title}
        </Text>
      </PressHighlight>
      {run ? <RunFacts run={run} /> : null}
      <Reason task={task} elsewhere={tone === "elsewhere"} serverId={serverId} />
      <Meta task={task} />
      {task.threads.length ? (
        <View style={styles.row}>
          {task.threads.map((thread) => (
            <ThreadChip key={thread.agentId} thread={thread} serverId={serverId} />
          ))}
        </View>
      ) : null}
    </View>
  );
}

/** What the run was asked to do. One that ended is asked for it only once its card shows. */
function RunTitle({
  run,
  title,
  serverId,
}: {
  run: GraphRunSummary;
  title: string | null;
  serverId: string;
}) {
  const { t } = useTranslation();
  const request = useGraphRunRequest(serverId, run.state === "ended" ? run.runId : null);
  return request ?? title ?? t("graphRuns.untitled");
}

/** How a run stands, and since when. */
function RunFacts({ run }: { run: GraphRunSummary }) {
  const { t } = useTranslation();
  const { startedAt, endedAt } = run;
  const at = endedAt ?? startedAt;
  const date = useMemo(() => {
    const time = Date.parse(at ?? "");
    return Number.isFinite(time) ? new Date(time) : null;
  }, [at]);
  const time = useTimeAgo(date);
  const words = runStateWords(run, t);
  // Its column says it needs input, and "Ended 5m ago" says a plain end.
  const said =
    run.state === "needs-input" || (date !== null && words === t("graphRuns.state.ended"));
  return (
    <View style={styles.row}>
      {words && !said ? (
        <StatusBadge size="xs" variant={runWentWrong(run) ? "error" : "muted"} label={words} />
      ) : null}
      {date ? (
        <Text style={styles.pull}>
          {t(endedAt ? "graphRuns.endedAt" : "graphRuns.startedAt", { time })}
        </Text>
      ) : null}
    </View>
  );
}

function reasonWords({ reason, at }: FlowTask, t: TFunction): string | null {
  switch (reason?.kind) {
    case "said":
      return reason.text;
    case "review":
      return t("flowBoard.reviewReason");
    case "asks":
      return reason.step ? t("flowBoard.asksAt", { step: reason.step }) : t("flowBoard.asks");
    case "room":
      return t("flowBoard.waitsForRoom", { step: reason.step });
    case "also":
      return t("flowBoard.alsoAt", { steps: reason.steps.join(", ") });
    case "damaged":
      return t("graphRuns.damagedTitle");
    case "unread":
      return t("flowBoard.stepUnread");
    default:
      return at === "needs-input" ? t("flowBoard.noReason") : null;
  }
}

/** The question a run asks, once this app has loaded the thread it is asked in. */
function useRunQuestion({ reason, run }: FlowTask, serverId: string): string | null {
  const questionId = reason?.kind === "asks" ? reason.questionId : null;
  const agentId = run?.startedByAgentId;
  return useSessionStore((state) => {
    if (!questionId || !agentId) return null;
    const questions = state.sessions[serverId]?.agents.get(agentId)?.questions;
    return questions?.find(({ id }) => id === questionId)?.question ?? null;
  });
}

function Reason({
  task,
  elsewhere,
  serverId,
}: {
  task: FlowTask;
  /** The flow has no column for the step the task is at. */
  elsewhere: boolean;
  serverId: string;
}) {
  const { t } = useTranslation();
  const { at } = task;
  const question = useRunQuestion(task, serverId);
  const gone =
    elsewhere && typeof at === "object" ? t("flowBoard.stepGone", { step: at.step }) : null;
  const lines = [gone, reasonWords(task, t), question].filter(Boolean);
  return lines.length ? (
    <Text style={styles.reason} numberOfLines={5}>
      {lines.join("\n")}
    </Text>
  ) : null;
}

function Meta({ task }: { task: FlowTask }) {
  const { t } = useTranslation();
  const { machine, pull } = task;
  if (!machine && !pull) return null;
  const pullLabel = pull ? t("projectFactory.pullRequest", { number: pull.number }) : "";
  return (
    <View style={styles.row}>
      {machine ? <StatusBadge size="xs" label={machine} /> : null}
      {pull?.url ? <ExternalLink href={pull.url} label={pullLabel} /> : null}
      {pull && !pull.url ? <Text style={styles.pull}>{pullLabel}</Text> : null}
      {pull?.checks ? (
        <StatusBadge
          size="xs"
          variant={CHECKS_VARIANT[pull.checks]}
          label={t(`projectFactory.board.checks.${pull.checks}`)}
        />
      ) : null}
    </View>
  );
}

function ThreadChip({
  thread,
  serverId,
}: {
  thread: FlowTask["threads"][number];
  serverId: string;
}) {
  const { t } = useTranslation();
  const { agentId, serverId: host } = thread;
  const open = useCallback(
    () => navigateToAgent({ serverId: host ?? serverId, agentId }),
    [agentId, host, serverId],
  );
  const role = t(`projectFactory.agents.${thread.role}`);
  const status = t(factoryAgentStatusKey(thread.status));
  const reachable = host !== null;
  return (
    <PressHighlight
      onPress={open}
      disabled={!reachable}
      accessibilityRole="button"
      accessibilityLabel={t("projectFactory.board.openAgent", { role, status })}
      style={[styles.chip, reachable ? styles.chipHover : null]}
      hitSlop={6}
    >
      <StatusMark state={factoryAgentMarkState(thread.status)} surface="surface2" />
      <Text style={styles.chipRole}>{role}</Text>
      <Text style={styles.chipStatus}>{status}</Text>
    </PressHighlight>
  );
}

const styles = StyleSheet.create((theme) => ({
  card: {
    borderWidth: 1,
    borderLeftWidth: 3,
    borderColor: theme.colors.controlBorder,
    borderRadius: 10,
    backgroundColor: theme.colors.surface2,
    paddingVertical: theme.spacing[2],
    paddingHorizontal: 10,
    gap: theme.spacing[2],
    ...hoverStyle({ borderColor: theme.colors.controlBorderAccent }),
  },
  titleRow: { flexDirection: "row", gap: theme.spacing[1.5], alignItems: "flex-start" },
  label: {
    color: theme.colors.foregroundExtraMuted,
    fontSize: theme.fontSize.sm,
    fontVariant: ["tabular-nums"],
    lineHeight: 19,
  },
  title: {
    flex: 1,
    color: theme.colors.foreground,
    fontSize: theme.fontSize.base,
    fontWeight: theme.fontWeight.medium,
    lineHeight: 19,
  },
  titleLink: hoverStyle({ color: theme.colors.accentBright }),
  reason: { color: theme.colors.foregroundMuted, fontSize: theme.fontSize.sm, lineHeight: 18 },
  row: {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    gap: theme.spacing[1.5],
  },
  pull: { color: theme.colors.foregroundMuted, fontSize: theme.fontSize.sm },
  chip: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[1],
    borderRadius: theme.borderRadius.full,
    borderWidth: 1,
    borderColor: theme.colors.controlBorder,
    paddingHorizontal: theme.spacing[2],
    paddingVertical: 2,
  },
  chipHover: hoverStyle({ backgroundColor: theme.colors.interactionHighlight }),
  chipRole: { color: theme.colors.foreground, fontSize: theme.fontSize.sm },
  chipStatus: { color: theme.colors.foregroundMuted, fontSize: theme.fontSize.sm },
}));
