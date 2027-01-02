import { router, usePathname } from "expo-router";
import { ListChecks } from "lucide-react-native";
import { useCallback } from "react";
import { withUnistyles } from "react-native-unistyles";
import {
  sidebarNavCalmIconProps,
  sidebarNavSelectedIconProps,
} from "@/components/sidebar/icon-metrics";
import { SidebarPageRow } from "@/components/sidebar/sidebar-page-row";

const ThemedTasks = withUnistyles(ListChecks);
const calmIcon = <ThemedTasks uniProps={sidebarNavCalmIconProps} />;
const selectedIcon = <ThemedTasks uniProps={sidebarNavSelectedIconProps} />;

/**
 * Primary sidebar entry for `/tasks` (Global Tasks Command View). Replaces the default
 * Graphs slot while `daemon.graphRuns` is disabled, leaving v3 Graphs untouched if enabled.
 */
export function SidebarTasksPageRow({ onBeforeNavigate }: { onBeforeNavigate?: () => void }) {
  const selected = usePathname() === "/tasks";
  const open = useCallback(() => {
    onBeforeNavigate?.();
    router.navigate("/tasks");
  }, [onBeforeNavigate]);

  return (
    <SidebarPageRow
      label="Tasks"
      accessibilityLabel="Global Tasks"
      selected={selected}
      onPress={open}
      testID="sidebar-tasks"
      icon={selected ? selectedIcon : calmIcon}
    />
  );
}
