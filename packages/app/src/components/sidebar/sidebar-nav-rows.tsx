import { SidebarBuildQueuePageRow } from "@/build-queue/sidebar-row";
import { useOpenNewWorkspace } from "@/hooks/use-open-new-workspace";
import { useLayoutSetting } from "@/layout-settings/use-layout-setting";
import { resolveHomeLinksParts } from "@/components/sidebar/home-links";
import { router, usePathname } from "expo-router";
import { CalendarClock, History, Plus, Search } from "lucide-react-native";
import { memo, useCallback, useMemo, useRef, type ComponentType, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { View, type StyleProp, type ViewStyle } from "react-native";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import { SidebarAllFactoriesPageRow } from "@/components/sidebar/factory-page-row";
import { SidebarHeaderRow } from "@/components/sidebar/sidebar-header-row";
import { SidebarDashboardIcon } from "@/components/sidebar/leading-slot";
import { SidebarPageRow } from "@/components/sidebar/sidebar-page-row";
import { useIsDockedChrome } from "@/appearance/shape";
import type { Theme } from "@/styles/theme";
import { useShortcutKeys } from "@/hooks/use-shortcut-keys";
import { PluginSidebarItem } from "@/plugins/sidebar-items";
import {
  builtinSidebarNavLabelKey,
  builtinSidebarNavShortcutAction,
  type BuiltinSidebarNavId,
} from "@/sidebar-nav/model";
import { useSidebarNavItems } from "@/sidebar-nav/use-sidebar-nav-items";
import { useKeyboardShortcutsStore } from "@/stores/keyboard-shortcuts-store";
import { buildSchedulesRoute, buildSessionsRoute } from "@/utils/host-routes";

const ThemedHistory = withUnistyles(History);
const ThemedCalendarClock = withUnistyles(CalendarClock);
const calmIconColor = (theme: Theme) => ({ color: theme.colors.foregroundExtraMuted });
const selectedIconColor = (theme: Theme) => ({ color: theme.colors.foreground });

interface SidebarNavRowProps {
  onBeforeNavigate?: () => void;
}

interface SidebarNavRowsProps extends SidebarNavRowProps {
  /** Style for the group wrapper, which the sidebar owns. */
  style?: StyleProp<ViewStyle>;
  /** Sits to the right of the first row, which shrinks to make room. */
  firstRowTrailing?: ReactNode;
}

export type SidebarPageId = "dashboard" | "history" | "schedules";

/** The global page rows the sidebar lists, in order. */
export function useSidebarPageRows(): readonly SidebarPageId[] {
  const { items } = useSidebarNavItems("header");
  // A docked frame keeps History and Schedules in its toolbar.
  const docked = useIsDockedChrome();
  // With Home links as icons, Dashboard, History and Schedules are icons in the Home bar.
  const { dashboardRow } = resolveHomeLinksParts({ homeLinks: useLayoutSetting("homeLinks") });
  return useMemo(() => {
    if (!dashboardRow) return [];
    const hidden = (id: BuiltinSidebarNavId) =>
      items.some((item) => item.kind === "builtin" && item.id === id && !item.visible);
    const pages: SidebarPageId[] = ["dashboard"];
    if (!docked && !hidden("history")) pages.push("history");
    if (!docked && !hidden("schedules")) pages.push("schedules");
    return pages;
  }, [dashboardRow, docked, items]);
}

const PAGE_ROWS: Record<SidebarPageId, ComponentType<SidebarNavRowProps>> = {
  dashboard: DashboardSidebarRow,
  history: HistoryPageRow,
  schedules: SchedulesPageRow,
};

/**
 * Global dashboard, history, schedules, build queue and Factory navigation plus any configured
 * plugin header items. The build queue and the Factories are labelled rows with Home links as icons
 * too: they come and go with their work and carry its counts, which an icon in the Home bar has no
 * room for. A docked frame lists them with the global sections and the threads instead.
 */
export function SidebarNavRows({ style, onBeforeNavigate, firstRowTrailing }: SidebarNavRowsProps) {
  const { items } = useSidebarNavItems("header");
  const pages = useSidebarPageRows();
  const docked = useIsDockedChrome();
  const workRows = docked ? null : (
    <>
      <SidebarBuildQueuePageRow onBeforeNavigate={onBeforeNavigate} />
      <SidebarAllFactoriesPageRow onBeforeNavigate={onBeforeNavigate} />
    </>
  );

  const visibleItems = useMemo(
    () => items.filter((item) => item.visible && !(item.kind === "builtin")),
    [items],
  );
  const groupRef = useRef<View | null>(null);

  const rows = visibleItems.map((item) => {
    if (item.kind === "plugin") {
      return (
        <PluginSidebarItem
          key={item.key}
          group={item.group}
          section="header"
          fallbackAnchorRef={groupRef}
          onBeforeNavigate={onBeforeNavigate}
        />
      );
    }
    const Row = BUILTIN_ROWS[item.id];
    return <Row key={item.key} onBeforeNavigate={onBeforeNavigate} />;
  });
  for (const page of pages) {
    const Row = PAGE_ROWS[page];
    rows.push(<Row key={page} onBeforeNavigate={onBeforeNavigate} />);
  }
  // Alone, they need no group: an empty one would leave a gap while neither has anything to show.
  if (rows.length === 0) return workRows;
  const [firstRow, ...restRows] = rows;

  return (
    <View ref={groupRef} collapsable={false} style={style}>
      {firstRowTrailing ? (
        <View style={styles.firstRow}>
          <View style={styles.firstRowItem}>{firstRow}</View>
          {firstRowTrailing}
        </View>
      ) : (
        firstRow
      )}
      {restRows}
      {workRows}
    </View>
  );
}

function DashboardSidebarRow({ onBeforeNavigate }: SidebarNavRowProps) {
  const selected = usePathname() === "/dashboard";
  const navigate = useCallback(() => {
    onBeforeNavigate?.();
    router.navigate("/dashboard");
  }, [onBeforeNavigate]);
  return (
    <SidebarPageRow
      label="Dashboard"
      selected={selected}
      onPress={navigate}
      testID="sidebar-dashboard"
      icon={dashboardIcon}
    />
  );
}

function HistoryPageRow({ onBeforeNavigate }: SidebarNavRowProps) {
  const { t } = useTranslation();
  const selected = usePathname().includes("/sessions");
  const navigate = useCallback(() => {
    onBeforeNavigate?.();
    router.push(buildSessionsRoute());
  }, [onBeforeNavigate]);
  return (
    <SidebarPageRow
      label={t(builtinSidebarNavLabelKey("history"))}
      selected={selected}
      onPress={navigate}
      testID="sidebar-sessions"
      icon={selected ? historySelectedIcon : historyCalmIcon}
    />
  );
}

function SchedulesPageRow({ onBeforeNavigate }: SidebarNavRowProps) {
  const { t } = useTranslation();
  const selected = usePathname().includes("/schedules");
  const navigate = useCallback(() => {
    onBeforeNavigate?.();
    router.push(buildSchedulesRoute());
  }, [onBeforeNavigate]);
  return (
    <SidebarPageRow
      label={t(builtinSidebarNavLabelKey("schedules"))}
      selected={selected}
      onPress={navigate}
      testID="sidebar-schedules"
      icon={selected ? schedulesSelectedIcon : schedulesCalmIcon}
    />
  );
}

const dashboardIcon = <SidebarDashboardIcon calm cssHover />;
const historyCalmIcon = <ThemedHistory size={14} uniProps={calmIconColor} />;
const historySelectedIcon = <ThemedHistory size={14} uniProps={selectedIconColor} />;
const schedulesCalmIcon = <ThemedCalendarClock size={14} uniProps={calmIconColor} />;
const schedulesSelectedIcon = <ThemedCalendarClock size={14} uniProps={selectedIconColor} />;

const SidebarNewWorkspaceRow = memo(function SidebarNewWorkspaceRow({
  onBeforeNavigate,
}: SidebarNavRowProps) {
  const { t } = useTranslation();
  const shortcutKeys = useShortcutKeys(builtinSidebarNavShortcutAction("new-workspace"));
  const handlePress = useOpenNewWorkspace(onBeforeNavigate);

  return (
    <SidebarHeaderRow
      icon={Plus}
      label={t(builtinSidebarNavLabelKey("new-workspace"))}
      onPress={handlePress}
      testID="sidebar-global-new-workspace"
      variant="compact"
      shortcutKeys={shortcutKeys}
    />
  );
});

function SidebarHistoryRow({ onBeforeNavigate }: SidebarNavRowProps) {
  const { t } = useTranslation();
  const pathname = usePathname();
  const handlePress = useCallback(() => {
    onBeforeNavigate?.();
    router.push(buildSessionsRoute());
  }, [onBeforeNavigate]);

  return (
    <SidebarHeaderRow
      icon={History}
      label={t(builtinSidebarNavLabelKey("history"))}
      onPress={handlePress}
      isActive={pathname.includes("/sessions")}
      testID="sidebar-sessions"
      variant="compact"
    />
  );
}

function SidebarSearchRow() {
  const { t } = useTranslation();
  const shortcutKeys = useShortcutKeys(builtinSidebarNavShortcutAction("search"));
  const setCommandCenterOpen = useKeyboardShortcutsStore((state) => state.setCommandCenterOpen);
  const handlePress = useCallback(() => {
    setCommandCenterOpen(true);
  }, [setCommandCenterOpen]);

  return (
    <SidebarHeaderRow
      icon={Search}
      label={t(builtinSidebarNavLabelKey("search"))}
      onPress={handlePress}
      testID="sidebar-search"
      variant="compact"
      shortcutKeys={shortcutKeys}
    />
  );
}

function SidebarSchedulesRow({ onBeforeNavigate }: SidebarNavRowProps) {
  const { t } = useTranslation();
  const pathname = usePathname();
  const handlePress = useCallback(() => {
    onBeforeNavigate?.();
    router.push(buildSchedulesRoute());
  }, [onBeforeNavigate]);

  return (
    <SidebarHeaderRow
      icon={CalendarClock}
      label={t(builtinSidebarNavLabelKey("schedules"))}
      onPress={handlePress}
      isActive={pathname.includes("/schedules")}
      testID="sidebar-schedules"
      variant="compact"
    />
  );
}

const BUILTIN_ROWS: Record<BuiltinSidebarNavId, ComponentType<SidebarNavRowProps>> = {
  "new-workspace": SidebarNewWorkspaceRow,
  history: SidebarHistoryRow,
  search: SidebarSearchRow,
  schedules: SidebarSchedulesRow,
};

const styles = StyleSheet.create({
  firstRow: {
    flexDirection: "row",
    alignItems: "center",
  },
  firstRowItem: {
    flex: 1,
    minWidth: 0,
  },
});
