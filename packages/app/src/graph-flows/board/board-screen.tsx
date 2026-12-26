import { router } from "expo-router";
import { useIsFocused } from "expo-router/react-navigation";
import { useCallback, useMemo } from "react";
import { Text, View } from "react-native";
import { useTranslation } from "react-i18next";
import { StyleSheet } from "react-native-unistyles";
import { PageLayout } from "@/components/page-layout";
import { Button } from "@/components/ui/button";
import { useDirectoryDemand } from "@/hooks/use-directory-demand";
import { GraphFlowsGate } from "../gate";
import { flowRoute } from "../routes";
import { useFlowsOutOfReach, useNewestFlow } from "../use-flows";
import { FlowPracticeSection } from "./practice-section";
import { FlowStatisticsSection } from "./statistics-section";
import { FlowWorkSection } from "./work-section";

/** One flow's work, practice and statistics on a page of their own, so a board can be linked. */
export function FlowBoardScreen(props: { serverId: string; flowId: string }) {
  return (
    <GraphFlowsGate serverId={props.serverId}>
      <BoardPage {...props} />
    </GraphFlowsGate>
  );
}

function BoardPage({ serverId, flowId }: { serverId: string; flowId: string }) {
  const { t } = useTranslation();
  const focused = useIsFocused();
  useDirectoryDemand(focused ? serverId : null);
  const flow = useNewestFlow(serverId, flowId, focused);
  const outOfReach = useFlowsOutOfReach(serverId);
  const openFlow = useCallback(
    () => router.navigate(flowRoute(serverId, flowId)),
    [flowId, serverId],
  );
  const graph = flow.data?.graph;
  const version = flow.data?.version ?? null;
  const actions = useMemo(
    () =>
      graph ? (
        <Button variant="ghost" size="sm" onPress={openFlow} testID="flow-board-open-flow">
          {t("flowBoard.openFlow")}
        </Button>
      ) : undefined,
    [graph, openFlow, t],
  );
  let problem = flow.error?.message ?? null;
  if (graph === null) problem ??= t("flowBoard.notFound");
  if (!graph && outOfReach) problem = t("workspace.terminal.hostDisconnected");
  return (
    <PageLayout
      title={graph?.name ?? t("flowBoard.title")}
      testID="flow-board-page"
      actions={actions}
      wide
      headerTitle
      fullWidth
    >
      {graph ? (
        <View style={styles.sections}>
          <FlowWorkSection serverId={serverId} flow={graph} active={focused} />
          <FlowPracticeSection serverId={serverId} flow={graph} newest={version} active={focused} />
          <FlowStatisticsSection serverId={serverId} flow={graph} active={focused} />
        </View>
      ) : null}
      {problem ? <Text style={styles.text}>{problem}</Text> : null}
    </PageLayout>
  );
}

const styles = StyleSheet.create((theme) => ({
  sections: { gap: theme.spacing[6] },
  text: { color: theme.colors.foregroundMuted, fontSize: theme.fontSize.base },
}));
