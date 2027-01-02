import { SidebarBuildQueuePageRow } from "@/build-queue/sidebar-row";
import { SidebarTasksPageRow } from "@/global-tasks/sidebar-row";
import { SidebarGraphsPageRow } from "@/graph-flows/sidebar-row";
import { useOpenNewWorkspace } from "@/hooks/use-open-new-workspace";
import { useLayoutSetting } from "@/layout-settings/use-layout-setting";
import { resolveHomeLinksParts } from "@/components/sidebar/home-links";
import { router, usePathname } from "expo-router";
import { CalendarClock, ChevronRight, History, Maximize2, Plus, Search } from "lucide-react-native";
import { memo, useCallback, useMemo, useRef, type ComponentType } from "react";
import { useTranslation } from "react-i18next";
import { View, type GestureResponderEvent, type StyleProp, type ViewStyle } from "react-native";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import { PressHighlight } from "@/components/ui/press-highlight";
import { Tooltip, TooltipContent, TooltipText, TooltipTrigger } from "@/components/ui/tooltip";
import {
  COLLAPSED_GRID_CARD_ORDER,
  QUESTIONS_DISCRETE_HOVER_GROUP,
  QUESTIONS_ROW_HOVER_GROUP,
  questionsDefaultExpandHoverStyle,
  useCollapsedGridCards,
  type CollapsedGridCardEntry,
  type CollapsedGridCardKind,
} from "@/components/sidebar/global-card-shell";
import { SidebarHeaderRow } from "@/components/sidebar/sidebar-header-row";
import {
  SIDEBAR_UNIFIED_ICON_STROKE,
  SIDEBAR_UNIFIED_TRAILING_SIZE,
  sidebarNavCalmIconProps,
  sidebarNavSelectedIconProps,
} from "@/components/sidebar/icon-metrics";
import { SidebarDashboardIcon } from "@/components/sidebar/leading-slot";
import {
  DASHBOARD_TITLE,
  SidebarPageGrid,
  useSidebarQuestionsFitsCell,
} from "@/components/sidebar/sidebar-page-grid";
import { SidebarPageRow } from "@/components/sidebar/sidebar-page-row";
import { useIsDockedChrome } from "@/appearance/shape";
import { isWeb } from "@/constants/platform";
import { CAN_HOVER, hoverGroup } from "@/styles/hover";
import { LIST_ROW_HEIGHT, LIST_ROW_TOUCH_HEIGHT } from "@/styles/list-row-metrics";
import type { Theme } from "@/styles/theme";
import { useVortonTouch } from "@/vorton-touch";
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

interface SidebarNavRowProps {
  onBeforeNavigate?: () => void;
}

interface SidebarNavRowsProps extends SidebarNavRowProps {
  /** Style for the group wrapper, which the sidebar owns. */
  style?: StyleProp<ViewStyle>;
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

const QUESTIONS_GRID_KINDS: readonly CollapsedGridCardKind[] = ["globalQuestions"];
const TRAILING_GRID_KINDS: readonly CollapsedGridCardKind[] = ["globalPreviews", "globalPinned"];

/**
 * Any configured plugin header items as rows, then the top sidebar links in order:
 * Dashboard, Questions, Graphs, Schedules, (History if enabled), Build queue, Previews, Pinned.
 */
export function SidebarNavRows({ style, onBeforeNavigate }: SidebarNavRowsProps) {
  const { items } = useSidebarNavItems("header");
  const pages = useSidebarPageRows();
  const docked = useIsDockedChrome();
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
  const pageLinks = pages.map((page) => {
    const Row = PAGE_ROWS[page];
    return <Row key={page} onBeforeNavigate={onBeforeNavigate} />;
  });
  const hasDashboard = pages.includes("dashboard");
  const hasSchedules = pages.includes("schedules");
  const hasHistory = pages.includes("history");
  const links = docked ? (
    <>
      {pageLinks}
      <SidebarTasksPageRow onBeforeNavigate={onBeforeNavigate} />
    </>
  ) : (
    <SidebarPageGrid>
      {hasDashboard ? <DashboardSidebarRow onBeforeNavigate={onBeforeNavigate} /> : null}
      <CollapsedGridCards kinds={QUESTIONS_GRID_KINDS} />
      <SidebarTasksPageRow onBeforeNavigate={onBeforeNavigate} />
      <SidebarGraphsPageRow onBeforeNavigate={onBeforeNavigate} />
      {hasSchedules ? <SchedulesPageRow onBeforeNavigate={onBeforeNavigate} /> : null}
      {hasHistory ? <HistoryPageRow onBeforeNavigate={onBeforeNavigate} /> : null}
      <SidebarBuildQueuePageRow onBeforeNavigate={onBeforeNavigate} />
      <CollapsedGridCards kinds={TRAILING_GRID_KINDS} />
    </SidebarPageGrid>
  );
  // The build queue and the Factories alone need no group: an empty one would leave a gap while
  // neither has anything to show.
  if (rows.length + pages.length === 0) return docked ? null : links;

  return (
    <View ref={groupRef} collapsable={false} style={style}>
      {rows}
      {links}
    </View>
  );
}

function DashboardSidebarRow({ onBeforeNavigate }: SidebarNavRowProps) {
  const docked = useIsDockedChrome();
  const selected = usePathname() === "/dashboard";
  const navigate = useCallback(() => {
    onBeforeNavigate?.();
    router.navigate("/dashboard");
  }, [onBeforeNavigate]);
  return (
    <SidebarPageRow
      label={DASHBOARD_TITLE}
      selected={selected}
      onPress={navigate}
      testID="sidebar-dashboard"
      icon={selected && !docked ? dashboardSelectedIcon : dashboardIcon}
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

const ThemedChevronRight = withUnistyles(ChevronRight);
const ThemedMaximize = withUnistyles(Maximize2);
const chevronIconProps = (theme: Theme) =>
  theme.docked
    ? { size: 15, color: theme.colors.foregroundExtraMuted }
    : {
        size: SIDEBAR_UNIFIED_TRAILING_SIZE,
        strokeWidth: SIDEBAR_UNIFIED_ICON_STROKE,
        color: theme.colors.foregroundMuted,
      };
const expandIconProps = (theme: Theme) =>
  theme.docked
    ? { size: 14, color: theme.colors.foregroundMuted }
    : {
        size: SIDEBAR_UNIFIED_TRAILING_SIZE,
        strokeWidth: SIDEBAR_UNIFIED_ICON_STROKE,
        color: theme.colors.foregroundMuted,
      };
const COLLAPSED_A11Y_STATE = { expanded: false } as const;

function CollapsedGridCards({
  kinds = COLLAPSED_GRID_CARD_ORDER,
}: {
  kinds?: readonly CollapsedGridCardKind[];
}) {
  const entries = useCollapsedGridCards((state) => state.entries);
  return (
    <>
      {kinds.map((kind) => {
        const entry = entries[kind];
        return entry ? <CollapsedGridCardRow key={kind} entry={entry} /> : null;
      })}
    </>
  );
}

function CollapsedGridCardRow({ entry }: { entry: CollapsedGridCardEntry }) {
  const touch = useVortonTouch();
  const docked = useIsDockedChrome();
  const questionsFitsCell = useSidebarQuestionsFitsCell();
  const handleExpandInline = useCallback(
    (event: GestureResponderEvent) => {
      event.stopPropagation?.();
      entry.onExpandInline?.();
    },
    [entry],
  );
  const handleOpenAll = useCallback(
    (event: GestureResponderEvent) => {
      event.stopPropagation?.();
      entry.onPress();
    },
    [entry],
  );
  const isQuestions = entry.kind === "globalQuestions";
  const canExpandInline = Boolean(entry.onExpandInline);
  const chevronStyle = useMemo(
    () => [
      gridCardStyles.chevronIconButton,
      touch && gridCardStyles.iconButtonTouch,
      gridCardStyles.discreteChevronHoverable,
    ],
    [touch],
  );
  const expandStyle = useMemo(
    () => [
      gridCardStyles.expandIconButton,
      touch && gridCardStyles.iconButtonTouch,
      gridCardStyles.expandAllHoverable,
    ],
    [touch],
  );
  const chevronButton = useMemo(
    () =>
      canExpandInline ? (
        <Tooltip enabledOnDesktop enabledOnMobile={false}>
          <TooltipTrigger asChild>
            <PressHighlight
              onPress={handleExpandInline}
              style={chevronStyle}
              accessibilityRole="button"
              accessibilityLabel={`Expand ${entry.title}`}
              aria-expanded={false}
              accessibilityState={COLLAPSED_A11Y_STATE}
              testID={`${entry.testID}-toggle`}
            >
              {isWeb ? (
                <ChevronRight
                  size={docked ? 15 : SIDEBAR_UNIFIED_TRAILING_SIZE}
                  strokeWidth={docked ? undefined : SIDEBAR_UNIFIED_ICON_STROKE}
                  color="currentColor"
                />
              ) : (
                <ThemedChevronRight uniProps={chevronIconProps} />
              )}
            </PressHighlight>
          </TooltipTrigger>
          <TooltipContent side="top" offset={6}>
            <TooltipText label={`Expand ${entry.title}`} />
          </TooltipContent>
        </Tooltip>
      ) : null,
    [canExpandInline, chevronStyle, docked, entry.testID, entry.title, handleExpandInline],
  );
  // Standard themes omit the zoom full-screen button on the sidebar Questions row because tapping
  // the row itself opens the full-screen Questions modal; Strata (docked) keeps it.
  const expandAllButton = useMemo(
    () =>
      docked && isQuestions ? (
        <Tooltip enabledOnDesktop enabledOnMobile={false}>
          <TooltipTrigger asChild>
            <PressHighlight
              onPress={handleOpenAll}
              style={expandStyle}
              accessibilityRole="button"
              accessibilityLabel="Expand all open questions"
              testID={`${entry.testID}-expand-grid`}
            >
              {isWeb ? (
                <Maximize2 size={14} color="currentColor" />
              ) : (
                <ThemedMaximize uniProps={expandIconProps} />
              )}
            </PressHighlight>
          </TooltipTrigger>
          <TooltipContent side="top" offset={6}>
            <TooltipText
              label="Expand all open questions"
              description="Open in full-screen focus view"
            />
          </TooltipContent>
        </Tooltip>
      ) : null,
    [docked, entry.testID, expandStyle, handleOpenAll, isQuestions],
  );
  // Counts drop when a 1-column row is too narrow; discrete chevron (after title) + Expand-all stay.
  const fullRowCounts = useMemo(
    () =>
      entry.badge || entry.fullRowActions ? (
        <View style={gridCardStyles.fullRowTrailing}>
          {entry.badge}
          {entry.fullRowActions}
        </View>
      ) : null,
    [entry.badge, entry.fullRowActions],
  );
  return (
    <SidebarPageRow
      label={entry.title}
      accessibilityLabel={entry.countLabel}
      accessibilityState={isQuestions ? undefined : COLLAPSED_A11Y_STATE}
      selected={false}
      onPress={entry.onPress}
      testID={`${entry.testID}-grid-row`}
      icon={entry.icon}
      afterTitle={chevronButton}
      cellAfterTitle={chevronButton}
      trailing={fullRowCounts}
      persistentTrailing={expandAllButton}
      cellTrailing={expandAllButton}
      hoverGroupName={docked && isQuestions ? QUESTIONS_ROW_HOVER_GROUP : undefined}
      fullWidth={isQuestions && !questionsFitsCell}
      total={entry.count}
      // Questions draws its own count bubble and status dot inside `entry.icon`.
      state={isQuestions ? null : (entry.state ?? null)}
    />
  );
}

const gridCardStyles = StyleSheet.create((theme) => ({
  fullRowTrailing: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[1.5],
    flexShrink: 0,
  },
  chevronIconButton: {
    width: LIST_ROW_HEIGHT,
    height: LIST_ROW_HEIGHT,
    borderRadius: theme.borderRadius.lg,
    alignItems: "center",
    justifyContent: "center",
    flexShrink: 0,
  },
  expandIconButton: {
    width: LIST_ROW_HEIGHT,
    height: LIST_ROW_HEIGHT,
    borderRadius: theme.borderRadius.lg,
    alignItems: "center",
    justifyContent: "center",
    flexShrink: 0,
  },
  iconButtonTouch: {
    width: 44,
    height: LIST_ROW_TOUCH_HEIGHT,
  },
  discreteChevronHoverable: hoverGroup(QUESTIONS_DISCRETE_HOVER_GROUP, {
    color: theme.docked ? theme.colors.foregroundExtraMuted : theme.colors.foregroundMuted,
    ...(CAN_HOVER
      ? {
          _hover: {
            backgroundColor: theme.colors.surfaceSidebarSelected,
            color: theme.colors.foreground,
          },
        }
      : null),
  }),
  expandAllHoverable: questionsDefaultExpandHoverStyle(theme),
}));

const dashboardIcon = <SidebarDashboardIcon calm cssHover />;
const dashboardSelectedIcon = <SidebarDashboardIcon selected cssHover />;
const historyCalmIcon = <ThemedHistory uniProps={sidebarNavCalmIconProps} />;
const historySelectedIcon = <ThemedHistory uniProps={sidebarNavSelectedIconProps} />;
const schedulesCalmIcon = <ThemedCalendarClock uniProps={sidebarNavCalmIconProps} />;
const schedulesSelectedIcon = <ThemedCalendarClock uniProps={sidebarNavSelectedIconProps} />;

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
