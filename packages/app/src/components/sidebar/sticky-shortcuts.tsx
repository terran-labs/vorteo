import { router, usePathname } from "expo-router";
import {
  CalendarClock,
  ChartGantt,
  Globe,
  History,
  LayoutDashboard,
  MessageCircleQuestion,
  Pin,
  Workflow,
  type LucideIcon,
} from "lucide-react-native";
import { useCallback, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { Text, View, type LayoutChangeEvent } from "react-native";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import {
  SIDEBAR_TOUCH_CONTROL_HEIGHT,
  useIsHairlineAffordance,
  useThemeDimension,
} from "@/appearance/shape";
import { useBuildQueueLink } from "@/build-queue/sidebar-row";
import { PressHighlight } from "@/components/ui/press-highlight";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { isWeb } from "@/constants/platform";
import { useGraphsLink } from "@/graph-flows/sidebar-row";
import { builtinSidebarNavLabelKey } from "@/sidebar-nav/model";
import { hoverStyle } from "@/styles/hover";
import type { Theme } from "@/styles/theme";
import { inlineUnistylesStyle } from "@/styles/unistyles-inline-style";
import { panelSpacingForWidth } from "@/styles/use-panel-spacing";
import { buildSchedulesRoute, buildSessionsRoute } from "@/utils/host-routes";
import { useVortonTouch } from "@/vorton-touch";
import { sidebarContainerRowStyles } from "./container-row";
import {
  GLOBAL_CARD_KINDS,
  expandGlobalCard,
  useGlobalCardsPresence,
  type GlobalCardKind,
} from "./global-card-shell";
import { useSidebarScrollTop } from "./list-reach";
import { useSidebarPageRows, type SidebarPageId } from "./sidebar-nav-rows";
import { useSidebarWidth } from "./sidebar-width";

const MIN_DESKTOP_BUTTON_SIZE = 28;
const PAGE_ICONS: Record<SidebarPageId, LucideIcon> = {
  dashboard: LayoutDashboard,
  history: History,
  schedules: CalendarClock,
};
const SECTION_ICONS: Partial<Record<GlobalCardKind, LucideIcon>> = {
  globalPinned: Pin,
  globalPreviews: Globe,
  globalQuestions: MessageCircleQuestion,
};
const GRAPHS_ICON = Workflow;
const BUILD_QUEUE_ICON = ChartGantt;
const THEMED_ICONS = new Map(
  [
    ...Object.values(PAGE_ICONS),
    GRAPHS_ICON,
    BUILD_QUEUE_ICON,
    ...Object.values(SECTION_ICONS),
  ].map((icon) => [icon, withUnistyles(icon)] as const),
);
const SELECTED = { selected: true } as const;
const mutedColor = (theme: Theme) => ({ color: theme.colors.foregroundMuted });
const selectedColor = (theme: Theme) => ({ color: theme.colors.foreground });

interface ButtonMetrics {
  size: number;
  radius: number;
  iconSize: number;
  hairline: boolean;
}

function resolveButtonMetrics(input: {
  rowWidth: number;
  itemCount: number;
  maxSize: number;
  minSize: number;
  controlRadius: number;
  hairline: boolean;
}): { metrics: ButtonMetrics; wraps: boolean } {
  const { rowWidth, itemCount, maxSize, minSize, controlRadius, hairline } = input;
  const available = rowWidth > 0 && itemCount > 0 ? Math.floor(rowWidth / itemCount) : maxSize;
  const size = Math.max(minSize, Math.min(maxSize, available));
  // Keep a rounded-rectangle silhouette like the upper toolbar even when shrunk on narrow sidebars.
  const radius = Math.min(controlRadius, Math.round(size * 0.36));
  const iconSize = size >= 40 ? 16 : 14;
  const wraps = rowWidth > 0 && itemCount > 0 && size * itemCount > rowWidth;
  return { metrics: { size, radius, iconSize, hairline }, wraps };
}

function ShortcutButton({
  icon,
  label,
  selected = false,
  onPress,
  metrics,
  testID,
}: {
  icon: LucideIcon;
  label: string;
  selected?: boolean;
  onPress: () => void;
  metrics: ButtonMetrics;
  testID: string;
}) {
  const sizeStyle = useMemo(
    () =>
      inlineUnistylesStyle({
        width: metrics.size,
        height: metrics.size,
        borderRadius: metrics.radius,
      }),
    [metrics.radius, metrics.size],
  );
  const buttonStyle = useMemo(
    () => [
      styles.button,
      sizeStyle,
      metrics.hairline && styles.buttonHairline,
      selected ? styles.buttonSelected : styles.buttonIdle,
    ],
    [metrics.hairline, selected, sizeStyle],
  );
  // On web the glyph strokes with the button's CSS color, which brightens on hover.
  const Icon = icon;
  const Themed = THEMED_ICONS.get(icon);
  const glyph =
    isWeb || !Themed ? (
      <Icon size={metrics.iconSize} color="currentColor" />
    ) : (
      <Themed size={metrics.iconSize} uniProps={selected ? selectedColor : mutedColor} />
    );
  return (
    <Tooltip delayDuration={300}>
      <TooltipTrigger asChild>
        <PressHighlight
          accessible
          accessibilityRole="button"
          accessibilityLabel={label}
          accessibilityState={selected ? SELECTED : undefined}
          onPress={onPress}
          style={buttonStyle}
          highlightStyle={sidebarContainerRowStyles.rowPressed}
          testID={testID}
        >
          {glyph}
        </PressHighlight>
      </TooltipTrigger>
      <TooltipContent side="bottom" align="center" offset={8}>
        <Text style={styles.tooltipText}>{label}</Text>
      </TooltipContent>
    </Tooltip>
  );
}

function PageShortcut({
  page,
  toTop,
  metrics,
}: {
  page: SidebarPageId;
  toTop: () => void;
  metrics: ButtonMetrics;
}) {
  const { t } = useTranslation();
  const pathname = usePathname();
  const open = useCallback(() => {
    toTop();
    if (page === "dashboard") router.navigate("/dashboard");
    else if (page === "history") router.push(buildSessionsRoute());
    else router.push(buildSchedulesRoute());
  }, [page, toTop]);
  let label = "Dashboard";
  let selected = pathname === "/dashboard";
  if (page === "history") {
    label = t(builtinSidebarNavLabelKey("history"));
    selected = pathname.includes("/sessions");
  } else if (page === "schedules") {
    label = t(builtinSidebarNavLabelKey("schedules"));
    selected = pathname.includes("/schedules");
  }
  return (
    <ShortcutButton
      icon={PAGE_ICONS[page]}
      label={label}
      selected={selected}
      onPress={open}
      metrics={metrics}
      testID={`sidebar-shortcut-${page}`}
    />
  );
}

function SectionShortcut({
  kind,
  icon,
  toTop,
  metrics,
}: {
  kind: GlobalCardKind;
  icon: LucideIcon;
  toTop: () => void;
  metrics: ButtonMetrics;
}) {
  const { t } = useTranslation();
  const open = useCallback(() => {
    toTop();
    expandGlobalCard(kind, useGlobalCardsPresence.getState().exclusive);
  }, [kind, toTop]);
  let label = t("sidebar.pinned.title");
  if (kind === "globalPreviews") label = "Live previews";
  else if (kind === "globalQuestions") label = "Questions";
  return (
    <ShortcutButton
      icon={icon}
      label={label}
      onPress={open}
      metrics={metrics}
      testID={`sidebar-shortcut-${kind}`}
    />
  );
}

/** The page rows and global sections the pinned icon row stands in for. */
function useStickyShortcutItems() {
  const pages = useSidebarPageRows();
  const shown = useGlobalCardsPresence((state) => state.shown);
  return useMemo(() => {
    const sections = GLOBAL_CARD_KINDS.filter((kind) => shown.has(kind) && SECTION_ICONS[kind]);
    return { pages, sections };
  }, [pages, shown]);
}

/** Whether the pinned icon row leads back to the sidebar's very top, as a page or section does. */
export function useHasStickyShortcuts(): boolean {
  const { pages, sections } = useStickyShortcutItems();
  return pages.length + sections.length > 0;
}

/**
 * A fixed row of icons for the page rows and global sections that scroll with the sidebar.
 * Buttons match the upper toolbar's rounded-rectangle size whenever room allows, shrinking only
 * as much as needed on narrow sidebars to keep outer-edge alignment and uniform spacing.
 */
export function SidebarStickyShortcuts() {
  const pastTopBlock = useSidebarScrollTop((state) => state.pastTopBlock);
  const scrollToTop = useSidebarScrollTop((state) => state.scrollToTop);
  const items = useStickyShortcutItems();
  const toTop = useCallback(() => scrollToTop?.(), [scrollToTop]);
  const graphs = useGraphsLink({ onBeforeNavigate: toTop });
  const buildQueue = useBuildQueueLink({ onBeforeNavigate: toTop });
  const touch = useVortonTouch();
  const hairline = useIsHairlineAffordance();
  const sidebarControlHeight = useThemeDimension("sidebarControlHeight");
  const controlRadius = useThemeDimension("controlRadius");
  const sidebarWidth = useSidebarWidth();
  const [measuredWidth, setMeasuredWidth] = useState(0);
  const handleLayout = useCallback((event: LayoutChangeEvent) => {
    const next = Math.round(event.nativeEvent.layout.width);
    if (next > 0) setMeasuredWidth((current) => (current === next ? current : next));
  }, []);

  const itemCount =
    items.pages.length +
    (graphs.shown ? 1 : 0) +
    (buildQueue.shown ? 1 : 0) +
    items.sections.length;
  const fallbackWidth = Number.isFinite(sidebarWidth)
    ? Math.max(0, sidebarWidth - 2 * panelSpacingForWidth(sidebarWidth))
    : 0;
  const rowWidth = measuredWidth > 0 ? measuredWidth : fallbackWidth;
  const { metrics, wraps } = useMemo(
    () =>
      resolveButtonMetrics({
        rowWidth,
        itemCount,
        maxSize: touch ? SIDEBAR_TOUCH_CONTROL_HEIGHT : sidebarControlHeight,
        minSize: touch ? SIDEBAR_TOUCH_CONTROL_HEIGHT : MIN_DESKTOP_BUTTON_SIZE,
        controlRadius,
        hairline,
      }),
    [controlRadius, hairline, itemCount, rowWidth, sidebarControlHeight, touch],
  );

  if (!pastTopBlock || itemCount === 0) return null;
  return (
    <View style={styles.bar} pointerEvents="box-none" testID="sidebar-sticky-shortcuts">
      <View style={[styles.row, wraps && styles.rowWrapped]} onLayout={handleLayout}>
        {items.pages.map((page) => (
          <PageShortcut key={page} page={page} toTop={toTop} metrics={metrics} />
        ))}
        {graphs.shown ? (
          <ShortcutButton
            icon={GRAPHS_ICON}
            label={graphs.label}
            selected={graphs.selected}
            onPress={graphs.open}
            metrics={metrics}
            testID="sidebar-shortcut-graphs"
          />
        ) : null}
        {buildQueue.shown ? (
          <ShortcutButton
            icon={BUILD_QUEUE_ICON}
            label={buildQueue.label}
            selected={buildQueue.selected}
            onPress={buildQueue.open}
            metrics={metrics}
            testID="sidebar-shortcut-build-queue"
          />
        ) : null}
        {items.sections.map((kind) => (
          <SectionShortcut
            key={kind}
            kind={kind}
            icon={SECTION_ICONS[kind] ?? Pin}
            toTop={toTop}
            metrics={metrics}
          />
        ))}
      </View>
      <View pointerEvents="none" style={styles.fade} />
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  bar: {
    position: "absolute",
    top: 0,
    left: 0,
    right: 0,
    zIndex: 2,
  },
  row: {
    flexDirection: "row",
    flexWrap: "nowrap",
    alignItems: "center",
    justifyContent: "space-between",
    paddingBottom: theme.spacing[1],
    backgroundColor: theme.colors.surfaceSidebar,
  },
  rowWrapped: {
    flexWrap: "wrap",
    justifyContent: "flex-start",
    gap: theme.spacing[1],
  },
  fade: {
    height: 16,
    _web: {
      backgroundImage: `linear-gradient(to bottom, ${theme.colors.surfaceSidebar} 0%, transparent 100%)`,
    },
  },
  button: {
    alignItems: "center",
    justifyContent: "center",
    flexShrink: 0,
  },
  buttonHairline: {
    borderWidth: theme.borderWidth[1],
    borderColor: theme.colors.controlBorder,
  },
  buttonIdle: hoverStyle(
    { backgroundColor: theme.colors.surfaceSidebarHover, color: theme.colors.foreground },
    { color: theme.colors.foregroundMuted },
  ),
  buttonSelected: {
    backgroundColor: theme.colors.surfaceSidebarSelected,
    _web: { color: theme.colors.foreground },
  },
  tooltipText: {
    fontSize: theme.fontSize.base,
    color: theme.colors.popoverForeground,
  },
}));
