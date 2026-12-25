import { router } from "expo-router";
import { useIsFocused } from "expo-router/react-navigation";
import { useCallback, useMemo } from "react";
import { Text, View } from "react-native";
import { useTranslation } from "react-i18next";
import { StyleSheet } from "react-native-unistyles";
import { PageLayout } from "@/components/page-layout";
import { Button } from "@/components/ui/button";
import { useFetchQuery } from "@/data/query";
import { useDirectoryDemand } from "@/hooks/use-directory-demand";
import { GraphFlowsGate } from "../gate";
import { flowRoute } from "../routes";
import { useFlowStore } from "../use-flows";
import { FlowStatisticsSection } from "./statistics-section";
import { FlowWorkSection } from "./work-section";

/** One flow's work and statistics on a page of their own, so a board can be linked. */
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
  const store = useFlowStore(serverId);
  const flow = useFetchQuery({
    dataShape: "value",
    queryKey: ["graphFlow", "board", serverId, flowId],
    // The editor saves to the same store, so every visit reads the newest version.
    staleTimeMs: 0,
    enabled: focused,
    queryFn: () => store.get(flowId),
  });
  const openFlow = useCallback(
    () => router.navigate(flowRoute(serverId, flowId)),
    [flowId, serverId],
  );
  const graph = flow.data;
  const actions = useMemo(
    () =>
      graph ? (
        <Button variant="ghost" size="sm" onPress={openFlow} testID="flow-board-open-flow">
          {t("flowBoard.openFlow")}
        </Button>
      ) : undefined,
    [graph, openFlow, t],
  );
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
          <FlowStatisticsSection serverId={serverId} flow={graph} active={focused} />
        </View>
      ) : null}
      {graph === null || flow.error ? (
        <Text style={styles.text}>{flow.error?.message ?? t("flowBoard.notFound")}</Text>
      ) : null}
    </PageLayout>
  );
}

const styles = StyleSheet.create((theme) => ({
  sections: { gap: theme.spacing[6] },
  text: { color: theme.colors.foregroundMuted, fontSize: theme.fontSize.base },
}));
