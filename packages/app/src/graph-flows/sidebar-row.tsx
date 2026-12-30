import { useCallback, type ReactNode } from "react";
import { router, usePathname } from "expo-router";
import { Workflow } from "lucide-react-native";
import { useTranslation } from "react-i18next";
import { withUnistyles } from "react-native-unistyles";
import { useAllFactoriesLink } from "@/components/sidebar/factory-page-row";
import {
  sidebarNavCalmIconProps,
  sidebarNavSelectedIconProps,
} from "@/components/sidebar/icon-metrics";
import { SidebarPageRow } from "@/components/sidebar/sidebar-page-row";
import type { StatusBadgeVariant } from "@/components/ui/status-badge";
import { useGraphFlowsServerId } from "./availability";
import { flowsRoute } from "./routes";

const ThemedGraphs = withUnistyles(Workflow);
const calmIcon = <ThemedGraphs uniProps={sidebarNavCalmIconProps} />;
const selectedIcon = <ThemedGraphs uniProps={sidebarNavSelectedIconProps} />;

/**
 * The unified Graphs + Factories link, for its sidebar grid cell and sticky icon. Shows whenever
 * either Graphs or Factories is available, carrying the Factory issue count and state.
 */
export function useGraphsLink({ onBeforeNavigate }: { onBeforeNavigate?: () => void }): {
  shown: boolean;
  selected: boolean;
  title: string;
  label: string;
  trailing: ReactNode;
  total: number;
  state: StatusBadgeVariant | null;
  open: () => void;
} {
  const { t } = useTranslation();
  const serverId = useGraphFlowsServerId();
  const factories = useAllFactoriesLink({ onBeforeNavigate });
  const selected = /^\/h\/[^/]+\/flows(?:\/|$)/u.test(usePathname()) || factories.selected;
  const open = useCallback(() => {
    if (serverId) {
      onBeforeNavigate?.();
      router.navigate(flowsRoute(serverId));
      return;
    }
    factories.open();
  }, [factories, onBeforeNavigate, serverId]);
  const title = serverId ? t("graphFlows.title") : factories.title;
  let label = title;
  if (factories.shown && (factories.total > 0 || factories.notOn !== null)) {
    label = serverId ? `${title} · ${factories.label}` : factories.label;
  }
  return {
    shown: Boolean(serverId) || factories.shown,
    selected,
    title,
    label,
    trailing: factories.shown ? factories.status : null,
    total: factories.shown ? factories.total : 0,
    state: factories.shown ? factories.notOn : null,
    open,
  };
}

/** Unified Graphs + Factories page row, after Schedules. Stays a quiet static line-art icon. */
export function SidebarGraphsPageRow({ onBeforeNavigate }: { onBeforeNavigate?: () => void }) {
  const { shown, selected, title, label, open } = useGraphsLink({
    onBeforeNavigate,
  });
  if (!shown) return null;
  return (
    <SidebarPageRow
      label={title}
      accessibilityLabel={label}
      selected={selected}
      onPress={open}
      testID="sidebar-graphs"
      icon={selected ? selectedIcon : calmIcon}
    />
  );
}
