import type { AgentBackgroundWorkItem } from "@getpaseo/protocol/agent-background-work";
import { Eye, SquareTerminal, Workflow } from "lucide-react-native";
import { memo, useCallback, useEffect, useMemo, useState } from "react";
import { Text, View } from "react-native";
import { useTranslation } from "react-i18next";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import { useShallow } from "zustand/shallow";
import { CardDisclosure } from "@/agent-stream/card-disclosure";
import { TaskCard, TaskCardActions, TaskCardHeader, TaskCardInfo } from "@/agent-stream/task-card";
import { TaskCardIcon } from "@/agent-stream/task-card-icon";
import { TaskCardRow, TaskCardRowIcon } from "@/agent-stream/task-card-row";
import { taskCardStyles } from "@/agent-stream/task-card-styles";
import { useCardDisclosure } from "@/agent-stream/use-card-disclosure";
import { StatusIcon } from "@/components/status-icon";
import { CountBadge } from "@/components/ui/count-badge";
import { Tooltip, TooltipContent, TooltipText, TooltipTrigger } from "@/components/ui/tooltip";
import { useSessionStore } from "@/stores/session-store";
import { CODE_SURFACE_DATASET } from "@/styles/code-surface";
import type { Theme } from "@/styles/theme";
import { formatDuration } from "@/utils/duration";
import {
  backgroundWorkKind,
  backgroundWorkStatus,
  backgroundWorkStatusBucket,
  countRunningBackgroundWork,
  orderBackgroundWork,
  type BackgroundWorkKind,
} from "./model";

const KIND_ICONS = {
  command: withUnistyles(SquareTerminal),
  monitor: withUnistyles(Eye),
  other: withUnistyles(Workflow),
} satisfies Record<BackgroundWorkKind, unknown>;
const mutedIcon = (theme: Theme) => ({ color: theme.colors.foregroundMuted });
/** Elapsed times read in whole minutes once past the first, so a slow tick is enough. */
const CLOCK_TICK_MS = 10_000;

/**
 * Commands and monitors the agent left running after its turn ended. Shown only while the
 * provider reports any, so a thread that never backgrounds work never sees the card.
 */
export function BackgroundWorkCard({ serverId, agentId }: { serverId: string; agentId: string }) {
  const { supported, items } = useSessionStore(
    useShallow((state) => {
      const session = state.sessions[serverId];
      const agent = session?.agents.get(agentId) ?? session?.agentDetails.get(agentId);
      return {
        // COMPAT(agentBackgroundWork): older daemons never send the list.
        supported: session?.serverInfo?.features?.agentBackgroundWork === true,
        items: agent?.backgroundWork,
      };
    }),
  );
  if (!supported || !items?.length) return null;
  return <BackgroundWorkContent items={items} />;
}

function useClock(active: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active) return undefined;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), CLOCK_TICK_MS);
    return () => clearInterval(timer);
  }, [active]);
  return now;
}

function BackgroundWorkContent({ items }: { items: AgentBackgroundWorkItem[] }) {
  const { t } = useTranslation();
  const [expanded, setExpanded] = useCardDisclosure("backgroundWork");
  const toggle = useCallback(() => setExpanded((value) => !value), [setExpanded]);
  const rows = useMemo(() => orderBackgroundWork(items), [items]);
  const running = countRunningBackgroundWork(items);
  const now = useClock(expanded && running > 0);
  const title = t("backgroundWork.title");
  const status = running > 0 ? t("backgroundWork.runningCount", { count: running }) : undefined;
  const badge = useMemo(
    () => (
      <CountBadge
        label={String(items.length)}
        accessibilityLabel={title}
        testID="background-work-count"
      />
    ),
    [items.length, title],
  );
  return (
    <TaskCard flushBody testID="background-work-card" bodyVisible={expanded}>
      <TaskCardHeader>
        <CardDisclosure
          icon={HEADING_ICON}
          title={title}
          status={status}
          expanded={expanded}
          onPress={toggle}
          count={badge}
          testID="background-work-toggle"
        />
        <TaskCardActions>
          <TaskCardInfo label={t("settings.groupInfo", { title })} testID="background-work-info">
            {t("backgroundWork.info")}
          </TaskCardInfo>
        </TaskCardActions>
      </TaskCardHeader>
      {expanded ? (
        <View>
          {rows.map((item) => (
            <BackgroundWorkRow key={item.id} item={item} now={now} />
          ))}
        </View>
      ) : null}
    </TaskCard>
  );
}

const BackgroundWorkRow = memo(function BackgroundWorkRow({
  item,
  now,
}: {
  item: AgentBackgroundWorkItem;
  now: number;
}) {
  const { t } = useTranslation();
  const kind = backgroundWorkKind(item);
  const status = backgroundWorkStatus(item);
  const Icon = KIND_ICONS[kind];
  const kindLabel = t(`backgroundWork.kind.${kind}`);
  const statusLabel = t(`backgroundWork.status.${status}`);
  const title = item.title ?? item.detail ?? kindLabel;
  const elapsed =
    status === "running"
      ? formatElapsed(Math.max(0, now - Date.parse(item.startedAt)))
      : statusLabel;
  // The explanation says what the row is, what will happen next and what the command was, so
  // none of it has to be printed on a one-line row.
  const explanation = [
    t(`backgroundWork.explain.${status === "running" ? `${kind}Running` : status}`),
    item.summary,
  ]
    .filter(Boolean)
    .join("\n\n");
  return (
    <TaskCardRow testID={`background-work-row-${item.id}`}>
      <Tooltip delayDuration={250} enabledOnDesktop enabledOnMobile>
        <TooltipTrigger
          accessibilityRole="button"
          style={styles.main}
          accessibilityLabel={`${title}, ${kindLabel}, ${statusLabel}`}
          testID={`background-work-details-${item.id}`}
        >
          <TaskCardRowIcon testID={`background-work-icon-${item.id}`}>
            <StatusIcon
              statusBucket={backgroundWorkStatusBucket(status)}
              size={14}
              backdrop="surfaceSidebar"
            >
              <Icon size={14} uniProps={mutedIcon} />
            </StatusIcon>
          </TaskCardRowIcon>
          <Text style={[taskCardStyles.rowText, styles.title]} numberOfLines={1}>
            {title}
          </Text>
        </TooltipTrigger>
        <TooltipContent maxWidth={440} testID={`background-work-tooltip-${item.id}`}>
          <TooltipText label={`${kindLabel} · ${statusLabel}`} description={explanation} />
          {/* Marked as a code surface so the interface font, which draws `--` as a dash, stays off. */}
          {item.detail ? (
            <Text dataSet={CODE_SURFACE_DATASET} style={styles.command} numberOfLines={6}>
              {item.detail}
            </Text>
          ) : null}
        </TooltipContent>
      </Tooltip>
      <Text style={styles.trailing} numberOfLines={1} testID={`background-work-status-${item.id}`}>
        {elapsed}
      </Text>
    </TaskCardRow>
  );
});

/** Whole minutes past the first, so a ten-second tick never shows a stale seconds figure. */
function formatElapsed(durationMs: number): string {
  return durationMs < 60_000
    ? formatDuration(durationMs)
    : formatDuration(Math.floor(durationMs / 60_000) * 60_000);
}

const styles = StyleSheet.create((theme) => ({
  // Icon and title together open the explanation, so they share one flexible column.
  main: {
    flexGrow: 1,
    flexShrink: 1,
    flexBasis: "auto",
    minWidth: 0,
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[1],
  },
  title: { flexGrow: 1, flexShrink: 1, flexBasis: "auto", minWidth: 0 },
  command: {
    marginTop: theme.spacing[2],
    color: theme.colors.foregroundMuted,
    fontFamily: theme.fontFamily.mono,
    fontSize: theme.fontSize.code,
    // A command is read character by character: `--port` must not be joined into a dash.
    fontVariant: ["no-common-ligatures", "no-contextual"],
    textAlign: "center",
  },
  trailing: {
    flexShrink: 0,
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
    fontVariant: ["tabular-nums"],
  },
}));

const HEADING_ICON = <TaskCardIcon kind="backgroundWork" />;
