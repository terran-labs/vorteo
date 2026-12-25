import { SidebarBuildQueuePageRow } from "@/build-queue/sidebar-row";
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
} from "@/components/sidebar/global-card-shell";
import { SidebarHeaderRow } from "@/components/sidebar/sidebar-header-row";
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
const calmIconColor = (theme: Theme) => ({ color: theme.colors.foregroundExtraMuted });
const selectedIconColor = (theme: Theme) => ({ color: theme.colors.foreground });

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

/**
 * Any configured plugin header items as rows, then the global dashboard, history, schedules,
 * unified Graphs + Factories, build queue, and collapsed Pinned/Questions links as a grid.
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
  const links = docked ? (
    pageLinks
  ) : (
    <SidebarPageGrid>
      {pageLinks}
      <SidebarGraphsPageRow onBeforeNavigate={onBeforeNavigate} />
      <SidebarBuildQueuePageRow onBeforeNavigate={onBeforeNavigate} />
      <CollapsedGridCards />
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

const ThemedChevronRight = withUnistyles(ChevronRight);
const ThemedMaximize = withUnistyles(Maximize2);
const mutedIconColor = (theme: Theme) => ({ color: theme.colors.foregroundMuted });
const COLLAPSED_A11Y_STATE = { expanded: false } as const;

function CollapsedGridCards() {
  const entries = useCollapsedGridCards((state) => state.entries);
  return (
    <>
      {COLLAPSED_GRID_CARD_ORDER.map((kind) => {
        const entry = entries[kind];
        return entry ? <CollapsedGridCardRow key={kind} entry={entry} /> : null;
      })}
    </>
  );
}

function CollapsedGridCardRow({ entry }: { entry: CollapsedGridCardEntry }) {
  const touch = useVortonTouch();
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
  const isQuestions = Boolean(entry.onExpandInline);
  const cellChevronStyle = useMemo(
    () => [
      gridCardStyles.cellIconButton,
      touch && gridCardStyles.iconButtonTouch,
      gridCardStyles.discreteChevronHoverable,
    ],
    [touch],
  );
  const fullChevronStyle = useMemo(
    () => [
      gridCardStyles.fullIconButton,
      touch && gridCardStyles.iconButtonTouch,
      gridCardStyles.discreteChevronHoverable,
    ],
    [touch],
  );
  const cellExpandStyle = useMemo(
    () => [
      gridCardStyles.cellIconButton,
      touch && gridCardStyles.iconButtonTouch,
      gridCardStyles.expandAllHoverable,
    ],
    [touch],
  );
  const fullExpandStyle = useMemo(
    () => [
      gridCardStyles.fullIconButton,
      touch && gridCardStyles.iconButtonTouch,
      gridCardStyles.expandAllHoverable,
    ],
    [touch],
  );
  const cellChevron = useMemo(
    () =>
      isQuestions ? (
        <Tooltip enabledOnDesktop enabledOnMobile={false}>
          <TooltipTrigger asChild>
            <PressHighlight
              onPress={handleExpandInline}
              style={cellChevronStyle}
              accessibilityRole="button"
              accessibilityLabel={`Expand ${entry.title}`}
              aria-expanded={false}
              accessibilityState={COLLAPSED_A11Y_STATE}
              testID={`${entry.testID}-toggle`}
            >
              {isWeb ? (
                <ChevronRight size={13} color="currentColor" />
              ) : (
                <ThemedChevronRight size={13} uniProps={calmIconColor} />
              )}
            </PressHighlight>
          </TooltipTrigger>
          <TooltipContent side="top" offset={6}>
            <TooltipText label={`Expand ${entry.title}`} />
          </TooltipContent>
        </Tooltip>
      ) : null,
    [cellChevronStyle, entry.testID, entry.title, handleExpandInline, isQuestions],
  );
  const fullChevron = useMemo(
    () =>
      isQuestions ? (
        <Tooltip enabledOnDesktop enabledOnMobile={false}>
          <TooltipTrigger asChild>
            <PressHighlight
              onPress={handleExpandInline}
              style={fullChevronStyle}
              accessibilityRole="button"
              accessibilityLabel={`Expand ${entry.title}`}
              aria-expanded={false}
              accessibilityState={COLLAPSED_A11Y_STATE}
              testID={`${entry.testID}-toggle`}
            >
              {isWeb ? (
                <ChevronRight size={15} color="currentColor" />
              ) : (
                <ThemedChevronRight size={15} uniProps={calmIconColor} />
              )}
            </PressHighlight>
          </TooltipTrigger>
          <TooltipContent side="top" offset={6}>
            <TooltipText label={`Expand ${entry.title}`} />
          </TooltipContent>
        </Tooltip>
      ) : null,
    [entry.testID, entry.title, fullChevronStyle, handleExpandInline, isQuestions],
  );
  const cellExpandAll = useMemo(
    () =>
      isQuestions ? (
        <Tooltip enabledOnDesktop enabledOnMobile={false}>
          <TooltipTrigger asChild>
            <PressHighlight
              onPress={handleOpenAll}
              style={cellExpandStyle}
              accessibilityRole="button"
              accessibilityLabel="Expand all open questions"
              testID={`${entry.testID}-expand-grid`}
            >
              {isWeb ? (
                <Maximize2 size={12} color="currentColor" />
              ) : (
                <ThemedMaximize size={12} uniProps={mutedIconColor} />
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
    [cellExpandStyle, entry.testID, handleOpenAll, isQuestions],
  );
  const fullExpandAll = useMemo(
    () =>
      isQuestions ? (
        <Tooltip enabledOnDesktop enabledOnMobile={false}>
          <TooltipTrigger asChild>
            <PressHighlight
              onPress={handleOpenAll}
              style={fullExpandStyle}
              accessibilityRole="button"
              accessibilityLabel="Expand all open questions"
              testID={`${entry.testID}-expand-grid`}
            >
              {isWeb ? (
                <Maximize2 size={14} color="currentColor" />
              ) : (
                <ThemedMaximize size={14} uniProps={mutedIconColor} />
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
    [entry.testID, fullExpandStyle, handleOpenAll, isQuestions],
  );
  const gridActions = useMemo(
    () =>
      isQuestions ? (
        <View style={gridCardStyles.cellActions}>
          {cellChevron}
          {cellExpandAll}
        </View>
      ) : null,
    [cellChevron, cellExpandAll, isQuestions],
  );
  // Counts drop when a 1-column row is too narrow; discrete chevron (after title) + Expand-all stay.
  const fullRowCounts = useMemo(
    () => (
      <View style={gridCardStyles.fullRowTrailing}>
        {entry.badge}
        {entry.fullRowActions}
      </View>
    ),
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
      afterTitle={fullChevron}
      trailing={fullRowCounts}
      persistentTrailing={fullExpandAll}
      gridActions={gridActions}
      hoverGroupName={isQuestions ? QUESTIONS_ROW_HOVER_GROUP : undefined}
      fullWidth={isQuestions && !questionsFitsCell}
      total={entry.count}
      state={entry.state ?? null}
    />
  );
}

const gridCardStyles = StyleSheet.create((theme) => ({
  cellActions: {
    flexDirection: "row",
    alignItems: "center",
    gap: 0,
    flexShrink: 0,
  },
  fullRowTrailing: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[1.5],
    flexShrink: 0,
  },
  cellIconButton: {
    width: 20,
    height: LIST_ROW_HEIGHT,
    borderRadius: theme.borderRadius.md,
    alignItems: "center",
    justifyContent: "center",
    flexShrink: 0,
  },
  fullIconButton: {
    width: 32,
    height: LIST_ROW_HEIGHT,
    borderRadius: theme.borderRadius.md,
    alignItems: "center",
    justifyContent: "center",
    flexShrink: 0,
  },
  iconButtonTouch: {
    width: 44,
    height: LIST_ROW_TOUCH_HEIGHT,
  },
  discreteChevronHoverable: hoverGroup(QUESTIONS_DISCRETE_HOVER_GROUP, {
    color: theme.colors.foregroundExtraMuted,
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
