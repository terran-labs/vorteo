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
import { useCallback, useMemo, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { Text, View, type LayoutChangeEvent } from "react-native";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import {
  SIDEBAR_TOUCH_CONTROL_HEIGHT,
  useIsDockedChrome,
  useIsHairlineAffordance,
  useThemeDimension,
} from "@/appearance/shape";
import { useBuildQueueLink } from "@/build-queue/sidebar-row";
import { PressHighlight } from "@/components/ui/press-highlight";
import type { StatusBadgeVariant } from "@/components/ui/status-badge";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { isWeb } from "@/constants/platform";
import { useGraphsLink } from "@/graph-flows/sidebar-row";
import { builtinSidebarNavLabelKey } from "@/sidebar-nav/model";
import { followRowSurface, hoverStyle, rowSurface } from "@/styles/hover";
import type { Theme } from "@/styles/theme";
import { inlineUnistylesStyle } from "@/styles/unistyles-inline-style";
import { panelSpacingForWidth } from "@/styles/use-panel-spacing";
import { buildSchedulesRoute, buildSessionsRoute } from "@/utils/host-routes";
import { useVortonTouch } from "@/vorton-touch";
import { sidebarContainerRowStyles } from "./container-row";
import {
  GLOBAL_CARD_KINDS,
  expandGlobalCard,
  openGlobalCardModal,
  useGlobalCardStates,
  useGlobalCardsPresence,
  type GlobalCardKind,
} from "./global-card-shell";
import { useSidebarScrollTop } from "./list-reach";
import { QuestionsBubbleIcon } from "./questions-bubble-icon";
import { useSidebarPageRows, type SidebarPageId } from "./sidebar-nav-rows";
import { useSidebarWidth } from "./sidebar-width";

const MIN_DESKTOP_BUTTON_SIZE = 28;
const UPPER_TOOLBAR_ICON_SIZE = 16;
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
const ThemedQuestionsBubble = withUnistyles(QuestionsBubbleIcon);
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

function edgeInsetFor(maxSize: number, size: number, iconSize: number): number {
  const upperIconInset = (maxSize - UPPER_TOOLBAR_ICON_SIZE) / 2;
  const ownIconInset = (size - iconSize) / 2;
  return Math.max(0, Math.round(upperIconInset - ownIconInset));
}

function resolveButtonMetrics(input: {
  rowWidth: number;
  itemCount: number;
  maxSize: number;
  minSize: number;
  controlRadius: number;
  hairline: boolean;
}): { metrics: ButtonMetrics; edgeInset: number; wraps: boolean } {
  const { rowWidth, itemCount, maxSize, minSize, controlRadius, hairline } = input;
  let size = maxSize;
  if (rowWidth > 0 && itemCount > 0 && maxSize * itemCount > rowWidth) {
    // Shrink only as needed, keeping outer icon glyphs aligned with the upper toolbar buttons.
    let candidate = Math.max(minSize, Math.floor(rowWidth / itemCount));
    for (let step = 0; step < 3; step += 1) {
      const iconSize = candidate >= 40 ? 16 : 14;
      const inset = edgeInsetFor(maxSize, candidate, iconSize);
      const next = Math.max(minSize, Math.floor((rowWidth - 2 * inset) / itemCount));
      if (next >= candidate) break;
      candidate = next;
    }
    size = Math.min(maxSize, candidate);
  }
  const iconSize = size >= 40 ? 16 : 14;
  // Keep a rounded-rectangle silhouette like the upper toolbar even when shrunk on narrow sidebars.
  const radius = Math.min(controlRadius, Math.round(size * 0.36));
  const wraps = rowWidth > 0 && itemCount > 0 && size * itemCount > rowWidth;
  const maxInset =
    rowWidth > 0 && itemCount > 0 ? Math.max(0, Math.floor((rowWidth - size * itemCount) / 2)) : 0;
  const edgeInset = wraps ? 0 : Math.min(edgeInsetFor(maxSize, size, iconSize), maxInset);
  return { metrics: { size, radius, iconSize, hairline }, edgeInset, wraps };
}

function ShortcutButton({
  icon,
  customIcon,
  customIconSize,
  label,
  selected = false,
  state = null,
  hidden = false,
  onPress,
  metrics,
  testID,
}: {
  icon: LucideIcon;
  /** Optional custom icon element replacing the Lucide icon (e.g. Questions count bubble). */
  customIcon?: ReactNode;
  customIconSize?: number;
  label: string;
  selected?: boolean;
  state?: StatusBadgeVariant | null;
  hidden?: boolean;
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
  const resolvedIconSize = customIconSize ?? metrics.iconSize;
  const iconBoxStyle = useMemo(
    () => inlineUnistylesStyle({ width: resolvedIconSize, height: resolvedIconSize }),
    [resolvedIconSize],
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
    customIcon ??
    (isWeb || !Themed ? (
      <Icon size={metrics.iconSize} color="currentColor" />
    ) : (
      <Themed size={metrics.iconSize} uniProps={selected ? selectedColor : mutedColor} />
    ));
  const dot = state ? (
    <View style={styles.stateCutout}>
      <View
        style={[
          styles.state,
          state === "success" && styles.stateSuccess,
          state === "warning" && styles.stateWarning,
          state === "error" && styles.stateError,
        ]}
      />
    </View>
  ) : null;
  return (
    <Tooltip delayDuration={300}>
      <TooltipTrigger asChild>
        <PressHighlight
          accessible={!hidden}
          accessibilityRole="button"
          accessibilityLabel={label}
          accessibilityState={selected ? SELECTED : undefined}
          tabIndex={hidden ? -1 : undefined}
          onPress={onPress}
          style={buttonStyle}
          highlightStyle={sidebarContainerRowStyles.rowPressed}
          testID={testID}
        >
          <View style={[styles.iconWrap, iconBoxStyle]}>
            {glyph}
            {dot}
          </View>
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
  hidden,
  metrics,
}: {
  page: SidebarPageId;
  toTop: () => void;
  hidden: boolean;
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
      hidden={hidden}
      onPress={open}
      metrics={metrics}
      testID={`sidebar-shortcut-${page}`}
    />
  );
}

function SectionShortcut({
  kind,
  icon,
  count,
  state,
  detailLabel,
  toTop,
  hidden,
  metrics,
}: {
  kind: GlobalCardKind;
  icon: LucideIcon;
  count?: number;
  state: StatusBadgeVariant | null;
  detailLabel?: string;
  toTop: () => void;
  hidden: boolean;
  metrics: ButtonMetrics;
}) {
  const { t } = useTranslation();
  const docked = useIsDockedChrome();
  const open = useCallback(() => {
    if (openGlobalCardModal(kind)) return;
    toTop();
    expandGlobalCard(kind, useGlobalCardsPresence.getState().exclusive);
  }, [kind, toTop]);
  const bubbleSize = metrics.iconSize + 2;
  const customIcon = useMemo(() => {
    if (kind !== "globalQuestions" || docked) return undefined;
    return isWeb ? (
      <QuestionsBubbleIcon
        count={count ?? 0}
        size={bubbleSize}
        color="currentColor"
        countTestID="sidebar-shortcut-globalQuestions-count"
      />
    ) : (
      <ThemedQuestionsBubble
        count={count ?? 0}
        size={bubbleSize}
        uniProps={mutedColor}
        countTestID="sidebar-shortcut-globalQuestions-count"
      />
    );
  }, [bubbleSize, count, docked, kind]);
  let baseLabel = t("sidebar.pinned.title");
  if (kind === "globalPreviews") baseLabel = "Live previews";
  else if (kind === "globalQuestions") baseLabel = "Questions";
  const label = state && detailLabel ? `${baseLabel} · ${detailLabel}` : baseLabel;
  return (
    <ShortcutButton
      icon={icon}
      customIcon={customIcon}
      customIconSize={customIcon ? bubbleSize : undefined}
      label={label}
      state={state}
      hidden={hidden}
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
 * Slides smoothly in from the top once the top block scrolls past, matches the upper toolbar's
 * rounded-rectangle buttons and outer icon alignment, and carries attention dots when needed.
 */
export function SidebarStickyShortcuts() {
  const pastTopBlock = useSidebarScrollTop((state) => state.pastTopBlock);
  const scrollToTop = useSidebarScrollTop((state) => state.scrollToTop);
  const items = useStickyShortcutItems();
  const cardStates = useGlobalCardStates((state) => state.states);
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
  const { metrics, edgeInset, wraps } = useMemo(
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
  const rowInsetStyle = useMemo(
    () => (edgeInset > 0 ? inlineUnistylesStyle({ paddingHorizontal: edgeInset }) : null),
    [edgeInset],
  );

  if (itemCount === 0) return null;
  if (!isWeb && !pastTopBlock) return null;
  const hidden = !pastTopBlock;
  return (
    <View
      style={styles.clip}
      pointerEvents={pastTopBlock ? "box-none" : "none"}
      aria-hidden={hidden || undefined}
      accessibilityElementsHidden={hidden}
      importantForAccessibility={hidden ? "no-hide-descendants" : "auto"}
      testID={pastTopBlock ? "sidebar-sticky-shortcuts" : undefined}
    >
      <View
        style={[styles.bar, pastTopBlock ? styles.barVisible : styles.barHidden]}
        pointerEvents={pastTopBlock ? "box-none" : "none"}
        onLayout={handleLayout}
      >
        <View style={[styles.row, wraps && styles.rowWrapped, rowInsetStyle]}>
          {items.pages.map((page) => (
            <PageShortcut key={page} page={page} toTop={toTop} hidden={hidden} metrics={metrics} />
          ))}
          {graphs.shown ? (
            <ShortcutButton
              icon={GRAPHS_ICON}
              label={graphs.label}
              selected={graphs.selected}
              state={graphs.state}
              hidden={hidden}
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
              hidden={hidden}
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
              count={cardStates[kind]?.count}
              state={cardStates[kind]?.state ?? null}
              detailLabel={cardStates[kind]?.label}
              toTop={toTop}
              hidden={hidden}
              metrics={metrics}
            />
          ))}
        </View>
        <View pointerEvents="none" style={styles.fade} />
      </View>
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  // 4px bleed on top and sides keeps the keyboard focus ring (2px ring + 2px offset) unclipped.
  clip: {
    position: "absolute",
    top: -4,
    left: -4,
    right: -4,
    paddingTop: 4,
    paddingLeft: 4,
    paddingRight: 4,
    zIndex: 2,
    overflow: "hidden",
  },
  bar: {
    _web: {
      transitionProperty: "transform, opacity, visibility",
      transitionTimingFunction: "cubic-bezier(0.22, 1, 0.36, 1)",
      willChange: "transform, opacity",
    },
  },
  barVisible: {
    opacity: 1,
    transform: [{ translateY: 0 }],
    _web: {
      visibility: "visible",
      transitionDuration: "180ms, 180ms, 0ms",
      transitionDelay: "0ms, 0ms, 0ms",
    },
  },
  barHidden: {
    opacity: 0,
    transform: [{ translateY: -64 }],
    _web: {
      visibility: "hidden",
      transitionDuration: "180ms, 180ms, 0ms",
      transitionDelay: "0ms, 0ms, 180ms",
    },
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
  iconWrap: {
    position: "relative",
    alignItems: "center",
    justifyContent: "center",
  },
  stateCutout: {
    position: "absolute",
    right: -3,
    bottom: -3,
    padding: 1.5,
    borderRadius: theme.borderRadius.full,
    ...followRowSurface(theme.colors.surfaceSidebar),
  },
  state: {
    width: 6,
    height: 6,
    borderRadius: theme.borderRadius.full,
    backgroundColor: theme.colors.foregroundMuted,
  },
  stateSuccess: { backgroundColor: theme.colors.statusSuccess },
  stateWarning: { backgroundColor: theme.colors.statusWarning },
  stateError: { backgroundColor: theme.colors.statusDanger },
  buttonHairline: {
    borderWidth: theme.borderWidth[1],
    borderColor: theme.colors.controlBorder,
  },
  buttonIdle: hoverStyle(
    {
      backgroundColor: theme.colors.surfaceSidebarHover,
      color: theme.colors.foreground,
      ...rowSurface(theme.colors.surfaceSidebarHover),
    },
    { color: theme.colors.foregroundMuted },
  ),
  buttonSelected: {
    backgroundColor: theme.colors.surfaceSidebarSelected,
    ...rowSurface(theme.colors.surfaceSidebarSelected),
    _web: { color: theme.colors.foreground },
  },
  tooltipText: {
    fontSize: theme.fontSize.base,
    color: theme.colors.popoverForeground,
  },
}));
