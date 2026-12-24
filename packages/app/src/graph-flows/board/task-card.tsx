import { useCallback } from "react";
import { Text, View } from "react-native";
import { useTranslation } from "react-i18next";
import { StyleSheet } from "react-native-unistyles";
import { StatusMark } from "@/components/status-mark";
import { ExternalLink } from "@/components/ui/external-link";
import { PressHighlight } from "@/components/ui/press-highlight";
import { StatusBadge, type StatusBadgeVariant } from "@/components/ui/status-badge";
import { factoryAgentMarkState, factoryAgentStatusKey } from "@/screens/factory/queue";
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
  const { url } = task;
  const open = useCallback(() => {
    if (url) void openExternalUrl(url).catch(console.error);
  }, [url]);
  return (
    <View style={[styles.card, stripeStyles[tone]]} testID={`flow-task-${task.key}`}>
      <PressHighlight
        onPress={open}
        disabled={!url}
        accessibilityRole={url ? "link" : undefined}
        style={styles.titleRow}
      >
        {task.label ? <Text style={styles.label}>{task.label}</Text> : null}
        <Text style={[styles.title, url ? styles.titleLink : null]} numberOfLines={2}>
          {task.title}
        </Text>
      </PressHighlight>
      <Reason task={task} />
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

function Reason({ task }: { task: FlowTask }) {
  const { t } = useTranslation();
  const { reason, at } = task;
  if (!reason && at !== "needs-input") return null;
  let text = t("flowBoard.noReason");
  if (reason?.kind === "review") text = t("flowBoard.reviewReason");
  else if (reason) text = reason.text;
  return (
    <Text style={styles.reason} numberOfLines={5}>
      {text}
    </Text>
  );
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
