import { ActionFooter } from "@/components/ui/action-footer";
import { type ReactNode, useCallback } from "react";
import { Import, Plus } from "lucide-react-native";
import { useTranslation } from "react-i18next";
import { Text, View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { Button } from "@/components/ui/button";
import { isWeb } from "@/constants/platform";
import { SidebarAgentListSkeleton } from "@/components/sidebar-agent-list-skeleton";
import { useSidebarModel } from "@/components/sidebar/sidebar-model";
import { useHosts } from "@/runtime/host-runtime";
import { showThreadSection, useSidebarViewStore } from "@/stores/sidebar-view-store";

function SidebarEmptyStateCard({
  testID,
  title,
  description,
  children,
}: {
  testID: string;
  title: string;
  description: string;
  children: ReactNode;
}) {
  return (
    <View style={styles.card} testID={testID}>
      <View style={styles.copy}>
        <Text style={styles.title}>{title}</Text>
        <Text style={styles.description}>{description}</Text>
      </View>
      <ActionFooter style={styles.actions}>{children}</ActionFooter>
    </View>
  );
}

/**
 * The two things the sidebar's workspace list says when it has no rows.
 *
 * Both are bodies, not screens: a list mode renders one where its groups would go, inside its own
 * scroll and below the section header it already owns. The header carries the display menu's
 * trigger, and an empty state that replaces the list rather than its body takes the header with
 * it — which is how filtering the last row away used to close the menu you were filtering from.
 */
export function SidebarFilterEmptyState() {
  const { t } = useTranslation();
  const clearLabelFilter = useSidebarViewStore((state) => state.clearLabelFilter);
  const clearProjectFilters = useSidebarViewStore((state) => state.clearProjectFilters);
  // Clears every filter that can empty the list, not just the one that did. The card names no
  // filter, so a Clear that undid only one of two active filters would leave it on screen looking
  // like it had failed.
  const clearFilters = useCallback(() => {
    clearLabelFilter();
    clearProjectFilters();
  }, [clearLabelFilter, clearProjectFilters]);

  return (
    <SidebarEmptyStateCard
      testID="sidebar-filter-empty-state"
      title={t("sidebar.filterEmpty.title")}
      description={t("sidebar.filterEmpty.description")}
    >
      <Button
        variant="secondary"
        size="sm"
        style={styles.action}
        textStyle={styles.actionText}
        onPress={clearFilters}
      >
        {t("sidebar.filterEmpty.clear")}
      </Button>
    </SidebarEmptyStateCard>
  );
}

/** Shown in Active threads on standard themes when every thread is idle. */
export function SidebarActiveEmptyState() {
  const showAll = useCallback(() => {
    showThreadSection("all");
  }, []);
  return (
    <SidebarEmptyStateCard
      testID="sidebar-active-empty-state"
      title="No active threads"
      description="No active threads here right now. Switch to All to see idle threads."
    >
      <Button
        variant="secondary"
        size="sm"
        style={styles.action}
        textStyle={styles.actionText}
        onPress={showAll}
        testID="sidebar-active-show-all"
      >
        Show all threads
      </Button>
    </SidebarEmptyStateCard>
  );
}

// The host picker stays mounted during a filtered load so an offline host can be deselected.
function HostFilterEmptyState({ hostIds }: { hostIds: string[] }) {
  const { t } = useTranslation();
  const { isInitialLoad } = useSidebarModel();
  const hosts = useHosts();
  const clearHostFilters = useSidebarViewStore((state) => state.clearHostFilters);
  if (isInitialLoad) return <SidebarAgentListSkeleton />;

  const names = hosts
    .filter((host) => hostIds.includes(host.serverId))
    .map((host) => host.label?.trim() || host.serverId);
  return (
    <SidebarEmptyStateCard
      testID="sidebar-host-filter-empty-state"
      title={t("sidebar.filterEmpty.title")}
      description={names.join(", ") || t("sidebar.filterEmpty.description")}
    >
      <Button
        variant="secondary"
        size="sm"
        style={styles.action}
        textStyle={styles.actionText}
        onPress={clearHostFilters}
      >
        {t("sidebar.display.hostFilter.all")}
      </Button>
    </SidebarEmptyStateCard>
  );
}

export function SidebarProjectEmptyState({
  onAddProject,
  onImportSession,
}: {
  onAddProject?: () => void;
  onImportSession?: () => void;
}) {
  const { t } = useTranslation();

  const hostIds = useSidebarViewStore((state) => state.hostFilters);
  if (hostIds.length > 0) return <HostFilterEmptyState hostIds={hostIds} />;

  return (
    <SidebarEmptyStateCard
      testID="sidebar-project-empty-state"
      title={t("sidebar.project.empty.title")}
      description={t("sidebar.project.empty.description")}
    >
      <Button
        variant="secondary"
        size="sm"
        leftIcon={Plus}
        style={styles.action}
        textStyle={styles.actionText}
        onPress={onAddProject}
      >
        {t("sidebar.actions.addProject")}
      </Button>
      <Button
        variant="outline"
        size="sm"
        leftIcon={Import}
        style={styles.action}
        textStyle={styles.actionText}
        onPress={onImportSession}
      >
        {t("importSession.title")}
      </Button>
    </SidebarEmptyStateCard>
  );
}

const styles = StyleSheet.create((theme) => ({
  card: {
    marginTop: theme.spacing[3],
    padding: theme.spacing[4],
    borderWidth: 1,
    borderColor: theme.appearance ? "transparent" : theme.colors.controlBorder,
    backgroundColor: theme.appearance ? theme.colors.surface2 : "transparent",
    borderRadius: theme.borderRadius.lg,
  },
  copy: {
    gap: theme.spacing[1],
  },
  actions: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: theme.spacing[2],
    marginTop: theme.spacing[4],
  },
  action: {
    maxWidth: "100%",
  },
  actionText: {
    flexShrink: 1,
    minWidth: 0,
    ...(isWeb ? { overflowWrap: "anywhere" as const } : {}),
  },
  title: {
    color: theme.colors.foreground,
    fontSize: theme.fontSize.sm,
    fontWeight: theme.fontWeight.normal,
  },
  description: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
  },
}));
