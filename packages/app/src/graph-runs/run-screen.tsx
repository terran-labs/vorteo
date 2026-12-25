import { useEffect, useMemo } from "react";
import { Text, View } from "react-native";
import { useIsFocused } from "expo-router/react-navigation";
import { useTranslation } from "react-i18next";
import { StyleSheet } from "react-native-unistyles";
import { Square } from "lucide-react-native";
import type { GraphRunDetail } from "@getpaseo/protocol/graph-runs";
import { PageLayout } from "@/components/page-layout";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { SegmentedControl } from "@/components/ui/segmented-control";
import { SkeletonRows } from "@/components/ui/skeleton-rows";
import { formatTimeAgo } from "@/utils/time";
import { canStopRun, runWentWrong, seenRunKey } from "./model";
import { GraphRunDiagram } from "./run-diagram";
import { GraphRunDrawing } from "./run-drawing";
import { useRunViewStore, type RunView } from "./run-view";
import { useSeenRunsStore } from "./seen-runs";
import { useGraphRun, type GraphRunState } from "./use-graph-runs";
import { useRunDiagram } from "./use-run-diagram";
import { useStopGraphRun } from "./use-stop-graph-run";
import { runStateWords } from "./words";

/** One run of a graph: how it stands, what it was asked, and its steps as a drawing. */
export function GraphRunScreen({ serverId, runId }: { serverId: string; runId: string }) {
  // Pages stay mounted behind others, and one nobody sees has nothing to follow.
  return useIsFocused() ? <GraphRunPage serverId={serverId} runId={runId} /> : null;
}

function GraphRunPage({ serverId, runId }: { serverId: string; runId: string }) {
  const { t } = useTranslation();
  const shown = useGraphRun(serverId, runId);
  const run = shown.kind === "run" ? shown.run : null;
  const name = run?.name?.trim() || t("graphRuns.untitled");
  const stop = useStopGraphRun({ serverId, runId, name });
  const wentWrong = run !== null && runWentWrong(run);
  const markSeen = useSeenRunsStore((state) => state.markSeen);
  useEffect(() => {
    if (wentWrong) markSeen(seenRunKey(serverId, runId));
  }, [markSeen, runId, serverId, wentWrong]);
  const canStop = run !== null && canStopRun(run.state);
  const stopButton = useMemo(
    () =>
      canStop ? (
        <Button variant="outline" leftIcon={Square} onPress={stop} testID="graph-run-stop">
          {t("graphRuns.stop.action")}
        </Button>
      ) : undefined,
    [canStop, stop, t],
  );
  return (
    <PageLayout title={name} actions={stopButton} wide testID="graph-run-page">
      <GraphRunContent serverId={serverId} shown={shown} />
    </PageLayout>
  );
}

function GraphRunContent({ serverId, shown }: { serverId: string; shown: GraphRunState }) {
  const { t } = useTranslation();
  switch (shown.kind) {
    case "loading":
      return (
        <SkeletonRows
          label={t("graphRuns.untitled")}
          count={5}
          rowStyle={styles.skeletonRow}
          leadingSize={16}
          lineHeights={STEP_LINES}
          testID="graph-run-loading"
        />
      );
    case "unavailable":
      return <Text style={styles.note}>{t("graphRuns.unavailable")}</Text>;
    case "missing":
      return <Text style={styles.note}>{t("graphRuns.missing")}</Text>;
    case "error":
      return (
        <Alert
          variant="error"
          title={t("graphRuns.loadFailed")}
          description={shown.message}
          testID="graph-run-error"
        />
      );
    case "run":
      return <GraphRunBody serverId={serverId} run={shown.run} />;
  }
}

/** A time the host sent, as "2 hours ago", or null when it sent none that can be read. */
function ago(at: string | undefined): string | null {
  const date = at === undefined ? null : new Date(at);
  return date && Number.isFinite(date.getTime()) ? formatTimeAgo(date) : null;
}

function GraphRunBody({ serverId, run }: { serverId: string; run: GraphRunDetail }) {
  const { t } = useTranslation();
  const startedAt = ago(run.startedAt);
  const endedAt = ago(run.endedAt);
  const facts = [
    runStateWords(run, t),
    startedAt && t("graphRuns.startedAt", { time: startedAt }),
    endedAt && t("graphRuns.endedAt", { time: endedAt }),
  ].filter(Boolean);
  const limit = run.spending?.limitTokens;
  const request = run.request?.trim();
  return (
    <View style={styles.body}>
      <View style={styles.summary}>
        <Text style={styles.facts} testID="graph-run-state">
          {facts.join(" · ")}
        </Text>
        {request ? <Text style={styles.request}>{request}</Text> : null}
        {limit === undefined ? null : (
          <Text style={styles.note}>
            {t("graphRuns.limit", { tokens: limit.toLocaleString() })}
          </Text>
        )}
      </View>
      {run.state === "damaged" ? (
        <Alert
          variant="error"
          title={t("graphRuns.damagedTitle")}
          description={t("graphRuns.damagedDescription")}
          testID="graph-run-damaged"
        />
      ) : null}
      <GraphRunSteps serverId={serverId} run={run} />
    </View>
  );
}

/** The steps on the drawing of their flow, or as an outline, which every run has. */
function GraphRunSteps({ serverId, run }: { serverId: string; run: GraphRunDetail }) {
  const { t } = useTranslation();
  const diagram = useRunDiagram(serverId, run);
  const { view, show } = useRunViewStore();
  const options = useMemo(
    () =>
      [
        { value: "flow", label: t("graphFlows.flow"), testID: "graph-run-view-flow" },
        { value: "outline", label: t("graphFlows.outline"), testID: "graph-run-view-outline" },
      ] satisfies { value: RunView; label: string; testID: string }[],
    [t],
  );
  if (!diagram) return <GraphRunDrawing serverId={serverId} run={run} />;
  return (
    <>
      <SegmentedControl
        options={options}
        value={view}
        onValueChange={show}
        size="sm"
        style={styles.switch}
      />
      {view === "flow" ? (
        <GraphRunDiagram serverId={serverId} run={run} diagram={diagram} />
      ) : (
        <GraphRunDrawing serverId={serverId} run={run} />
      )}
    </>
  );
}

// A step: its name over who does it.
const STEP_LINES: readonly number[] = [17, 15];

const styles = StyleSheet.create((theme) => ({
  body: { gap: theme.spacing[4] },
  switch: { alignSelf: "flex-start" },
  summary: { gap: theme.spacing[2], paddingHorizontal: theme.spacing[2] },
  facts: { color: theme.colors.foregroundMuted, fontSize: theme.fontSize.base },
  request: { color: theme.colors.foreground, fontSize: theme.fontSize.base },
  note: { color: theme.colors.foregroundMuted, fontSize: theme.fontSize.sm },
  skeletonRow: {
    minHeight: 44,
    gap: theme.spacing[2],
    paddingHorizontal: theme.spacing[2],
    paddingVertical: theme.spacing[2],
  },
}));
