import { router, usePathname } from "expo-router";
import {
  ChartGantt,
  Globe,
  LayoutDashboard,
  MessageCircleCheck,
  Workflow,
  type LucideIcon,
} from "lucide-react-native";
import { useCallback, useContext, useMemo, type ReactNode } from "react";
import { Text, View } from "react-native";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import { useWindowDimensions } from "@/appearance/interface-geometry";
import { useIsDockedChrome } from "@/appearance/shape";
import { useBuildQueueLink } from "@/build-queue/sidebar-row";
import { PressHighlight } from "@/components/ui/press-highlight";
import type { StatusBadgeVariant } from "@/components/ui/status-badge";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { isWeb } from "@/constants/platform";
import { useGraphsLink } from "@/graph-flows/sidebar-row";
import {
  requestGlobalQuestionsModal,
  useQuestionFocusRequest,
} from "@/open-questions/focus-request";
import { useGlobalQuestionsSummary } from "@/open-questions/global-card";
import { useGlobalLivePreviewsSummary } from "@/previews/global-live-previews-card";
import { followRowSurface, hoverStyle, rowSurface } from "@/styles/hover";
import { ICON_SIZE, type Theme } from "@/styles/theme";
import { sidebarContainerRowStyles } from "./container-row";
import { expandGlobalCard, globalCardLayout, SidebarHeightContext } from "./global-card-shell";
import { SIDEBAR_UNIFIED_BUBBLE_STROKE, SIDEBAR_UNIFIED_ICON_STROKE } from "./icon-metrics";
import { useGlobalPinnedItems } from "./global-pinned-card";
import { QuestionsBubbleIcon } from "./questions-bubble-icon";
import { SidebarRailPinnedPopover } from "./rail-pinned-popover";
import { DASHBOARD_TITLE } from "./sidebar-page-grid";

const SELECTED_STATE = { selected: true } as const;
const IDLE_STATE = { selected: false } as const;
const RAIL_ICON_SIZE = ICON_SIZE.md;
const QUESTIONS_BUBBLE_SIZE = RAIL_ICON_SIZE + 2;
// Fixed rail icons (expand, search, questions, schedules, history, footer) plus padding and
// room for at least three project/folder tiles so short windows never squeeze the list out.
const RAIL_BASE_HEIGHT = 472;
const RAIL_BUTTON_HEIGHT = 44;

const ThemedQuestionsBubble = withUnistyles(QuestionsBubbleIcon);
const ThemedQuestionsClear = withUnistyles(MessageCircleCheck);
const THEMED_ICONS = new Map(
  [Workflow, ChartGantt, Globe, LayoutDashboard].map(
    (icon) => [icon, withUnistyles(icon)] as const,
  ),
);
const bubbleMutedColor = (theme: Theme) => ({ color: theme.colors.foregroundMuted });
const bubbleSelectedColor = (theme: Theme) => ({ color: theme.colors.foreground });
const mutedColor = (theme: Theme) => ({
  color: theme.colors.foregroundMuted,
  strokeWidth: theme.docked ? undefined : SIDEBAR_UNIFIED_ICON_STROKE,
});
const selectedColor = (theme: Theme) => ({
  color: theme.colors.foreground,
  strokeWidth: theme.docked ? undefined : SIDEBAR_UNIFIED_ICON_STROKE,
});
const NO_OPEN_ARG = {};

function RailStateDot({ state, testID }: { state: StatusBadgeVariant | null; testID: string }) {
  if (!state) return null;
  return (
    <View style={styles.stateCutout} testID={`${testID}-dot`}>
      <View
        style={[
          styles.state,
          state === "success" && styles.stateSuccess,
          state === "warning" && styles.stateWarning,
          state === "error" && styles.stateError,
        ]}
      />
    </View>
  );
}

function RailTopIconButton({
  active = false,
  state = null,
  label,
  onPress,
  testID,
  tooltipDisabled = false,
  children,
}: {
  active?: boolean;
  state?: StatusBadgeVariant | null;
  label: string;
  onPress: () => void;
  testID: string;
  tooltipDisabled?: boolean;
  children: ReactNode;
}) {
  const hoverable = !active;
  const buttonStyle = useMemo(
    () => [
      styles.button,
      hoverable && styles.buttonHoverable,
      hoverable && styles.buttonTint,
      active && styles.buttonActive,
    ],
    [active, hoverable],
  );
  const button = (
    <PressHighlight
      style={buttonStyle}
      highlightStyle={sidebarContainerRowStyles.rowPressed}
      testID={testID}
      nativeID={testID}
      collapsable={false}
      accessible
      accessibilityLabel={label}
      accessibilityRole="button"
      accessibilityState={active ? SELECTED_STATE : IDLE_STATE}
      onPress={onPress}
    >
      <View style={styles.iconWrap}>
        {children}
        <RailStateDot state={state} testID={testID} />
      </View>
    </PressHighlight>
  );
  return (
    <Tooltip
      delayDuration={300}
      enabledOnDesktop={!tooltipDisabled}
      open={tooltipDisabled ? false : undefined}
    >
      <TooltipTrigger asChild>{button}</TooltipTrigger>
      <TooltipContent side="right" align="center" offset={8} testID={`${testID}-tooltip`}>
        <Text style={styles.tooltipText}>{label}</Text>
      </TooltipContent>
    </Tooltip>
  );
}

function LucideRailIconButton({
  icon: Icon,
  active = false,
  state = null,
  label,
  onPress,
  testID,
}: {
  icon: LucideIcon;
  active?: boolean;
  state?: StatusBadgeVariant | null;
  label: string;
  onPress: () => void;
  testID: string;
}) {
  const docked = useIsDockedChrome();
  const Themed = THEMED_ICONS.get(Icon);
  return (
    <RailTopIconButton
      active={active}
      state={state}
      label={label}
      onPress={onPress}
      testID={testID}
    >
      {isWeb || !Themed ? (
        <Icon
          size={RAIL_ICON_SIZE}
          strokeWidth={docked ? undefined : SIDEBAR_UNIFIED_ICON_STROKE}
          color="currentColor"
        />
      ) : (
        <Themed size={RAIL_ICON_SIZE} uniProps={active ? selectedColor : mutedColor} />
      )}
    </RailTopIconButton>
  );
}

function formatQuestionsRailLabel(count: number, postponed: number, fault: boolean): string {
  const parts: string[] = [];
  if (count > 0) parts.push(`${count} open`);
  if (postponed > 0) parts.push(`${postponed} postponed`);
  if (fault) parts.push("needs attention");
  return parts.length > 0 ? `Questions · ${parts.join(" · ")}` : "Questions";
}

interface OptionalRailIcon {
  key: string;
  icon: LucideIcon;
  active?: boolean;
  state?: StatusBadgeVariant | null;
  label: string;
  onPress: () => void;
  testID: string;
}

function QuestionsRailGlyph({ count, active }: { count: number; active: boolean }) {
  const docked = useIsDockedChrome();
  const iconColor = active ? selectedColor : mutedColor;
  if (count <= 0) {
    return isWeb ? (
      <MessageCircleCheck
        size={RAIL_ICON_SIZE}
        strokeWidth={docked ? undefined : SIDEBAR_UNIFIED_ICON_STROKE}
        color="currentColor"
      />
    ) : (
      <ThemedQuestionsClear size={RAIL_ICON_SIZE} uniProps={iconColor} />
    );
  }
  const bubbleStroke = docked ? 1.3 : SIDEBAR_UNIFIED_BUBBLE_STROKE;
  return isWeb ? (
    <QuestionsBubbleIcon
      count={count}
      size={QUESTIONS_BUBBLE_SIZE}
      strokeWidth={bubbleStroke}
      color="currentColor"
    />
  ) : (
    <ThemedQuestionsBubble
      count={count}
      size={QUESTIONS_BUBBLE_SIZE}
      strokeWidth={bubbleStroke}
      uniProps={active ? bubbleSelectedColor : bubbleMutedColor}
    />
  );
}

function renderPinnedRailTrigger(props: {
  active: boolean;
  state: StatusBadgeVariant | null;
  label: string;
  onPress: () => void;
  glyph: ReactNode;
  tooltipDisabled: boolean;
}) {
  return (
    <RailTopIconButton
      active={props.active}
      state={null}
      label={props.label}
      onPress={props.onPress}
      tooltipDisabled={props.tooltipDisabled}
      testID="sidebar-rail-pinned"
    >
      {props.glyph}
    </RailTopIconButton>
  );
}

/**
 * Top navigation icons in the minimized compact sidebar between Search and Schedules:
 * Questions (always immediately under Search, using the squared speech-bubble count icon when
 * questions are waiting and the rounder checkmark icon at zero),
 * then Pinned (immediately under Questions when items are pinned, opening a floating switcher),
 * then Graphs, then Build queue, Live previews, and Dashboard. Only Questions and Build queue
 * draw status circles on the rail; Pinned, Graphs/Factories, and Live previews stay quiet.
 */
export function SidebarRailTopIcons({
  includeDashboard = true,
  onExpand,
}: {
  /** False when the Home bar already draws Dashboard on the rail. */
  includeDashboard?: boolean;
  onExpand?: () => void;
}) {
  const pathname = usePathname();
  const { height: windowHeight } = useWindowDimensions();
  const railHeight = useContext(SidebarHeightContext) ?? windowHeight;
  const questions = useGlobalQuestionsSummary();
  const pinned = useGlobalPinnedItems(false);
  const graphs = useGraphsLink(NO_OPEN_ARG);
  const buildQueue = useBuildQueueLink(NO_OPEN_ARG);
  const livePreviews = useGlobalLivePreviewsSummary();

  const openQuestions = useCallback(() => {
    requestGlobalQuestionsModal();
  }, []);
  const openDashboard = useCallback(() => {
    router.navigate("/dashboard");
  }, []);
  const openLivePreviews = useCallback(() => {
    expandGlobalCard("globalPreviews", globalCardLayout(railHeight).exclusive);
    onExpand?.();
  }, [onExpand, railHeight]);

  const questionsActive = useQuestionFocusRequest((state) => state.open);
  const questionsLabel = formatQuestionsRailLabel(
    questions.count,
    questions.postponed,
    questions.fault,
  );
  const buildQueueLabel =
    buildQueue.state === "error" ? `${buildQueue.label} · needs attention` : buildQueue.label;
  const livePreviewsLabel =
    livePreviews.runningCount > 0
      ? `Live previews · ${livePreviews.runningCount} live`
      : "Live previews";

  const pinnedReservedHeight = pinned.count > 0 ? RAIL_BUTTON_HEIGHT : 0;
  const optionalSlots = Math.max(
    0,
    Math.floor((railHeight - RAIL_BASE_HEIGHT - pinnedReservedHeight) / RAIL_BUTTON_HEIGHT),
  );
  const optionalIcons: OptionalRailIcon[] = [];
  if (graphs.shown) {
    optionalIcons.push({
      key: "graphs",
      icon: Workflow,
      active: graphs.selected,
      label: graphs.label,
      onPress: graphs.open,
      testID: "sidebar-rail-graphs",
    });
  }
  if (buildQueue.shown) {
    optionalIcons.push({
      key: "build-queue",
      icon: ChartGantt,
      active: buildQueue.selected,
      state: buildQueue.state,
      label: buildQueueLabel,
      onPress: buildQueue.open,
      testID: "sidebar-rail-build-queue",
    });
  }
  if (livePreviews.shown) {
    optionalIcons.push({
      key: "live-previews",
      icon: Globe,
      label: livePreviewsLabel,
      onPress: openLivePreviews,
      testID: "sidebar-rail-live-previews",
    });
  }
  if (includeDashboard) {
    optionalIcons.push({
      key: "dashboard",
      icon: LayoutDashboard,
      active: pathname === "/dashboard",
      label: DASHBOARD_TITLE,
      onPress: openDashboard,
      testID: "sidebar-rail-dashboard",
    });
  }

  return (
    <>
      <RailTopIconButton
        active={questionsActive}
        state={questions.state}
        label={questionsLabel}
        onPress={openQuestions}
        testID="sidebar-rail-questions"
      >
        <QuestionsRailGlyph count={questions.count} active={questionsActive} />
      </RailTopIconButton>
      <SidebarRailPinnedPopover onExpand={onExpand} renderTrigger={renderPinnedRailTrigger} />
      {optionalIcons.slice(0, optionalSlots).map(({ key, ...item }) => (
        <LucideRailIconButton key={key} {...item} />
      ))}
    </>
  );
}

const styles = StyleSheet.create((theme) => ({
  button: {
    width: 44,
    height: 44,
    borderRadius: theme.shape.controlRadius,
    alignItems: "center",
    justifyContent: "center",
    flexShrink: 0,
  },
  buttonHoverable: hoverStyle({
    backgroundColor: theme.colors.surfaceSidebarHover,
    ...rowSurface(theme.colors.surfaceSidebarHover),
  }),
  buttonTint: hoverStyle(
    { color: theme.colors.foreground },
    { color: theme.colors.foregroundMuted },
  ),
  buttonActive: {
    backgroundColor: theme.colors.surfaceSidebarSelected,
    ...rowSurface(theme.colors.surfaceSidebarSelected),
    _web: { color: theme.colors.foreground },
  },
  iconWrap: {
    position: "relative",
    alignItems: "center",
    justifyContent: "center",
  },
  stateCutout: {
    position: "absolute",
    right: -3,
    bottom: -2,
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
  tooltipText: {
    fontSize: theme.fontSize.base,
    color: theme.colors.popoverForeground,
  },
}));
