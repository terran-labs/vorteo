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

/** The Graphs page as one link, for its row and its icon. It shows only while a Host runs graphs. */
export function useGraphsLink({ onBeforeNavigate }: { onBeforeNavigate?: () => void }): {
  shown: boolean;
  selected: boolean;
  title: string;
  open: () => void;
} {
  const { t } = useTranslation();
  const serverId = useGraphFlowsServerId();
  const selected = /^\/h\/[^/]+\/flows(?:\/|$)/u.test(usePathname());
  const open = useCallback(() => {
    if (!serverId) return;
    onBeforeNavigate?.();
    router.navigate(flowsRoute(serverId));
  }, [onBeforeNavigate, serverId]);
  return { shown: Boolean(serverId), selected, title: t("graphFlows.title"), open };
}

/** Graphs as a page row, after Schedules. */
export function SidebarGraphsPageRow({ onBeforeNavigate }: { onBeforeNavigate?: () => void }) {
  const { shown, selected, title, open } = useGraphsLink({ onBeforeNavigate });
  if (!shown) return null;
  return (
    <SidebarPageRow
      label={title}
      selected={selected}
      onPress={open}
      testID="sidebar-graphs"
      icon={selected ? selectedIcon : calmIcon}
    />
  );
}
