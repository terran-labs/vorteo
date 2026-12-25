import { useCallback } from "react";
import { router, usePathname } from "expo-router";
import { Workflow } from "lucide-react-native";
import { useTranslation } from "react-i18next";
import { withUnistyles } from "react-native-unistyles";
import { SidebarPageRow } from "@/components/sidebar/sidebar-page-row";
import type { Theme } from "@/styles/theme";
import { useGraphFlowsServerId } from "./availability";
import { flowsRoute } from "./routes";

const ThemedGraphs = withUnistyles(Workflow);
const calmIconColor = (theme: Theme) => ({ color: theme.colors.foregroundExtraMuted });
const selectedIconColor = (theme: Theme) => ({ color: theme.colors.foreground });
const calmIcon = <ThemedGraphs size={14} uniProps={calmIconColor} />;
const selectedIcon = <ThemedGraphs size={14} uniProps={selectedIconColor} />;

/** Graphs as a page row, after Schedules. It shows only while a Host runs graphs. */
export function SidebarGraphsPageRow({ onBeforeNavigate }: { onBeforeNavigate?: () => void }) {
  const serverId = useGraphFlowsServerId();
  return serverId ? <GraphsRow serverId={serverId} onBeforeNavigate={onBeforeNavigate} /> : null;
}

function GraphsRow({
  serverId,
  onBeforeNavigate,
}: {
  serverId: string;
  onBeforeNavigate?: () => void;
}) {
  const { t } = useTranslation();
  const selected = /^\/h\/[^/]+\/flows(?:\/|$)/u.test(usePathname());
  const open = useCallback(() => {
    onBeforeNavigate?.();
    router.navigate(flowsRoute(serverId));
  }, [onBeforeNavigate, serverId]);
  return (
    <SidebarPageRow
      label={t("graphFlows.title")}
      selected={selected}
      onPress={open}
      testID="sidebar-graphs"
      icon={selected ? selectedIcon : calmIcon}
    />
  );
}
