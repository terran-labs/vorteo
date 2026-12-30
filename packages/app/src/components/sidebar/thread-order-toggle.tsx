import { Clock } from "lucide-react-native";
import { useTranslation } from "react-i18next";
import { withUnistyles } from "react-native-unistyles";
import { MenuItem } from "@/components/ui/menu";
import { useLayoutSetting } from "@/layout-settings/use-layout-setting";
import { useSidebarThreadOrderStore } from "@/stores/sidebar-thread-order-store";
import type { SidebarGroupMode } from "@/stores/sidebar-view-store";
import type { Theme } from "@/styles/theme";
import {
  resolveThreadOrderToggleLabels,
  shouldShowProjectsHeaderThreadOrderToggle,
} from "./thread-order";

const ThemedClock = withUnistyles(Clock);
const mutedColorMapping = (theme: Theme) => ({ color: theme.colors.foregroundMuted });
const CLOCK_ICON = <ThemedClock size={14} uniProps={mutedColorMapping} />;

export function ThreadOrderToggle({ grouping }: { grouping: SidebarGroupMode }) {
  const layout = useLayoutSetting("threadOrder");
  if (layout !== "newest" || !shouldShowProjectsHeaderThreadOrderToggle(grouping)) return null;
  return <ThreadOrderMenuItem />;
}

function ThreadOrderMenuItem() {
  const { t } = useTranslation();
  const mode = useSidebarThreadOrderStore((state) => state.mode);
  const toggle = useSidebarThreadOrderStore((state) => state.toggleMode);
  const { actionKey, currentKey } = resolveThreadOrderToggleLabels(mode);

  return (
    <MenuItem
      leading={CLOCK_ICON}
      description={t(currentKey)}
      onSelect={toggle}
      closeOnSelect={false}
      testID="sidebar-thread-order-toggle"
    >
      {t(actionKey)}
    </MenuItem>
  );
}
