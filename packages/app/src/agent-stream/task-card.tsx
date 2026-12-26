import {
  CardGridContext,
  CardGridLayoutContext,
  CardGridInsetContext,
  CardTileContext,
  cardGridCollapsedStyle,
  cardGridExpandedStyle,
} from "./card-grid";
import { TruncatedText } from "@/components/ui/truncated-text";
import {
  CardPaneDividerContext,
  ScrollDividerContext,
  useScrollDivider,
} from "@/components/use-scroll-divider";
import { panelHeaderInset, usePanelSpacing } from "@/styles/use-panel-spacing";
import { inlineUnistylesStyle } from "@/styles/unistyles-inline-style";
import { useVortonTouch } from "@/vorton-touch";
import { isWeb } from "@/constants/platform";
import {
  Children,
  createContext,
  isValidElement,
  useCallback,
  useContext,
  useId,
  useLayoutEffect,
  useMemo,
  useState,
  type ReactNode,
  type ComponentProps,
  type Ref,
} from "react";
import { View, type StyleProp, type ViewStyle } from "react-native";
import { ScrollView } from "@/components/ui/scroll-view";
import { useWindowDimensions } from "@/appearance/interface-geometry";
import { QueueDragScrollContext, useQueueDragScroll } from "@/message-queue/drag-scroll";
import Animated, {
  Easing,
  FadeIn,
  FadeOut,
  useAnimatedStyle,
  withTiming,
  ReduceMotion,
} from "react-native-reanimated";
import { withUnistyles } from "react-native-unistyles";
import { CardColumnContext } from "./columns/card-column";
import { useRetainedPanelActive } from "@/components/retained-panel";
import { Button } from "@/components/ui/button";
import { Info } from "lucide-react-native";
import { Tooltip, TooltipTrigger, TooltipContent, TooltipText } from "@/components/ui/tooltip";
import { DraggedCardHeightHandle, useDraggedCardHeight } from "@/components/card-height-handle";
import {
  TASK_CARD_BODY_INSET,
  TASK_CARD_TOUCH_ROW_HEIGHT,
  TASK_CARD_BOTTOM_INSET,
  TaskCardHeaderHoverContext,
  taskCardDepthSurfaceStyle,
  taskCardStyles,
} from "./task-card-styles";
import type { SurfaceDepthLevel } from "@/styles/depth";
import { useIsDepthDeclared, useIsDockedChrome, useIsHairlineAffordance } from "@/appearance/shape";

/** Horizontal inset passed from TaskCard into TaskCardHeader so the header hover fills edge-to-edge. */
const TaskCardHeaderInsetContext = createContext(0);

/**
 * Holds a card's header and notice. A floating card passes its inset into the header, whose hover
 * then fills edge to edge; a docked card insets the header itself, so the highlight sits inside.
 */
function cardHeaderFrame(docked: boolean, inset: number) {
  if (!docked) return { style: taskCardStyles.fixedHeader, contentInset: inset };
  return {
    style: [
      taskCardStyles.fixedHeader,
      inlineUnistylesStyle({
        paddingHorizontal: inset,
        paddingVertical: panelHeaderInset(inset),
      }),
    ],
    contentInset: 0,
  };
}

function CardSurfaceContext({
  report,
  tile,
  children,
}: {
  report: React.ContextType<typeof ScrollDividerContext>;
  tile: React.ContextType<typeof CardTileContext>;
  children: ReactNode;
}) {
  return (
    <ScrollDividerContext value={report}>
      <CardTileContext value={tile}>{children}</CardTileContext>
    </ScrollDividerContext>
  );
}

function CardBodyBoundary({ children }: { children: ReactNode }) {
  return (
    <CardGridContext value={false}>
      <CardColumnContext value={null}>{children}</CardColumnContext>
    </CardGridContext>
  );
}

function useCardTile(bodyVisible: boolean) {
  const grid = useContext(CardGridContext);
  const [width, setWidth] = useState(Infinity);
  const column = useContext(CardColumnContext);
  const compact = grid && !bodyVisible && !column?.allCollapsed;
  const tile = useMemo(() => ({ compact, width }), [compact, width]);
  const id = useId();
  const layout = useContext(CardGridLayoutContext);
  const active = useRetainedPanelActive();
  const register = grid ? layout?.register : undefined;
  const forget = grid ? layout?.forget : undefined;
  useLayoutEffect(() => {
    register?.(id, active ? compact : null);
  }, [register, id, compact, active]);
  useLayoutEffect(
    () => () => {
      register?.(id, null);
      forget?.(id);
    },
    [register, forget, id],
  );
  const basis = layout?.widths.get(id);
  const rootStyle = [
    grid && cardGridExpandedStyle,
    compact && cardGridCollapsedStyle,
    compact && basis !== undefined && { flexBasis: basis },
  ];
  const reportLayout = grid ? layout?.onTileLayout : undefined;
  const onOrderLayout = useCallback(
    (event: import("react-native").LayoutChangeEvent) => {
      reportLayout?.(id, event);
    },
    [reportLayout, id],
  );
  return { tile, setWidth, rootStyle, onOrderLayout };
}

/** Every tile reports, so a resize anywhere re-measures the collapsed rows it may have moved. */
function useTileLayout(id: string) {
  const tileLayout = useContext(CardColumnContext)?.onTileLayout;
  return useCallback(
    (event: import("react-native").LayoutChangeEvent) => tileLayout?.(id, event),
    [tileLayout, id],
  );
}

function cardHeight({
  column,
  compact,
  id,
  naturalHeight,
  viewportHeight,
}: {
  column: React.ContextType<typeof CardColumnContext>;
  compact: boolean;
  id: string;
  naturalHeight: number;
  viewportHeight: number;
}) {
  if (compact) return naturalHeight;
  if (column) return column.heights.get(id) ?? naturalHeight;
  return Math.min(naturalHeight, viewportHeight / 2);
}

function visibleBodySpace(
  bodyVisible: boolean,
  panelDemand: number | undefined,
  bodyHeight: number,
) {
  return bodyVisible ? (panelDemand ?? bodyHeight) : 0;
}

function isOpenColumnCard(
  column: React.ContextType<typeof CardColumnContext>,
  bodyVisible: boolean,
  compact: boolean,
) {
  // Dragging splits vertical space between open cards; a lone open card sizes automatically.
  return Boolean(column) && (column?.openCount ?? 0) > 1 && bodyVisible && !compact;
}

function useFixedFooter(fixedFooter: ReactNode, spacingInset: number) {
  const [measuredFooter, setMeasuredFooter] = useState(0);
  const footerHeight = fixedFooter ? measuredFooter : 0;
  const onFooterLayout = useCallback((event: import("react-native").LayoutChangeEvent) => {
    const { height } = event.nativeEvent.layout;
    if (height > 0) setMeasuredFooter(height);
  }, []);
  const footer = fixedFooter ? (
    <View
      onLayout={onFooterLayout}
      style={[
        taskCardStyles.bodyContent,
        inlineUnistylesStyle({
          flexShrink: 0,
          paddingHorizontal: TASK_CARD_BODY_INSET + spacingInset,
          paddingBottom: TASK_CARD_BOTTOM_INSET,
        }),
      ]}
    >
      {fixedFooter}
    </View>
  ) : null;
  return { footerHeight, footer };
}

/** A docked card rules off the header while its body is open; standard floating themes rely on scroll edge fades. */
function showHeaderDivider(bodyVisible: boolean, docked: boolean): boolean {
  return bodyVisible && docked;
}

function TaskCardNotice({ notice, inset }: { notice: ReactNode; inset: number }) {
  if (!notice) return null;
  return <View style={inlineUnistylesStyle({ paddingHorizontal: inset })}>{notice}</View>;
}

/** Fit sidebar cards to their shared height budget; embedded cards cap at half the viewport. */
function TaskCardView({
  insets = 0,
  flushBody = false,
  bodyVisible = true,
  bodyRef,
  panelHeight,
  notice,
  fixedFooter,
  children,
  testID,
  style,
  depth,
}: {
  insets?: number;
  /** The card's level when the theme declares depth, `card` by default; a card inside a card is `subagent`. */
  depth?: SurfaceDepthLevel;
  /** List rows own their horizontal alignment with header actions. */
  flushBody?: boolean;
  bodyVisible?: boolean;
  bodyRef?: Ref<ScrollView>;
  /** Panels such as file trees own their scrolling and need a bounded viewport. */
  panelHeight?: number | "fill";
  notice?: ReactNode;
  /** Keep permission actions outside the scrollable details of a bounded inline card. */
  fixedFooter?: ReactNode;
  children: ReactNode;
  testID?: string;
  style?: StyleProp<ViewStyle>;
}) {
  const { tile, setWidth, rootStyle, onOrderLayout } = useCardTile(bodyVisible);
  const depthDeclared = useIsDepthDeclared();
  const liftOverflow = isWeb && depthDeclared ? ("visible" as const) : ("hidden" as const);
  const docked = useIsDockedChrome();
  const compact = tile.compact;
  const divider = useScrollDivider();
  const { inset: panelInset, onLayout: onPanelLayout } = usePanelSpacing();
  const grid = useContext(CardGridContext);
  const gridInset = useContext(CardGridInsetContext);
  // A tile changing width must not change the height of its header row.
  const spacingInset = grid ? gridInset : panelInset;
  const onLayout = useCallback(
    (event: import("react-native").LayoutChangeEvent) => {
      onPanelLayout(event);
      if (event.nativeEvent.layout.width > 0) setWidth(event.nativeEvent.layout.width);
    },
    [onPanelLayout, setWidth],
  );
  const paneDivider = useMemo(
    () => ({ scrolled: divider.scrolled, inset: spacingInset }),
    [divider.scrolled, spacingInset],
  );
  const column = useContext(CardColumnContext);
  const retainedActive = useRetainedPanelActive();

  const id = useId();
  const [headerHeight, setHeaderHeight] = useState(32);
  const [bodyHeight, setBodyHeight] = useState(0);
  const { footerHeight, footer } = useFixedFooter(fixedFooter, spacingInset);
  const headerFrame = cardHeaderFrame(docked, spacingInset);
  const measure = column?.measure;
  const { height: viewportHeight } = useWindowDimensions();
  const panelDemand = panelHeight === "fill" ? viewportHeight : panelHeight;
  const bodySpace = visibleBodySpace(bodyVisible, panelDemand, bodyHeight);
  // Expanded column cards can be dragged taller or shorter; the test ID names the card.
  const contentHeight = headerHeight + insets + bodySpace + footerHeight;
  const dragged = useDraggedCardHeight(testID, isOpenColumnCard(column, bodyVisible, compact));
  const fixed = dragged.height !== undefined;
  // A dragged height replaces the content's demand, so the column honors it first.
  const naturalHeight = dragged.height ?? contentHeight;
  useLayoutEffect(() => {
    measure?.(
      id,
      retainedActive ? naturalHeight : null,
      compact,
      bodyVisible,
      fixed,
      fixed ? contentHeight : undefined,
    );
  }, [measure, id, naturalHeight, contentHeight, retainedActive, compact, bodyVisible, fixed]);
  useLayoutEffect(() => () => measure?.(id, null), [measure, id]);
  const onHeaderLayout = useCallback((event: import("react-native").LayoutChangeEvent) => {
    const { height } = event.nativeEvent.layout;
    if (height > 0) setHeaderHeight(height);
  }, []);
  const onBodySize = useCallback((width: number, measuredHeight: number) => {
    // Hidden retained cards can report an empty layout. Keep the last real
    // demand so returning to a workspace does not animate from a collapsed card.
    if (width > 0) setBodyHeight(measuredHeight);
  }, []);
  const parts = Children.toArray(children);
  const isHeader = (part: ReactNode) => isValidElement(part) && part.type === TaskCardHeader;
  const header = parts.find(isHeader);
  const body = parts.filter((part) => !isHeader(part));
  const dragging = dragged.dragging;
  const allocated = cardHeight({ column, compact, id, naturalHeight, viewportHeight });
  // On short windows let the thread scroll rather than clipping wrapped actions. Leave
  // at least one row of the details visible while the prompt is expanded.
  const maxHeight = fixedFooter
    ? Math.max(
        allocated,
        headerHeight + insets + footerHeight + Math.min(bodySpace, TASK_CARD_TOUCH_ROW_HEIGHT),
      )
    : allocated;
  // Animate only height. Positional layout transitions treat a retained hidden
  // card's zero DOM rect as its origin and fly it across the page on reactivation.
  const animationStyle = useAnimatedStyle(
    () => ({
      height: withTiming(maxHeight, {
        // Follow the pointer exactly while the owner drags the card's height.
        duration: dragging ? 0 : 220,
        easing,
        reduceMotion: ReduceMotion.System,
      }),
      flexShrink: 0,
      // A declared depth lifts light cards with a shadow outside the card; on web the card's own
      // surface clips its content, so the animated wrapper must not clip that lift away.
      overflow: liftOverflow,
    }),
    [maxHeight, dragging, liftOverflow],
  );
  const reportGridLayout = useTileLayout(id);
  const onGridLayout = useCallback(
    (event: import("react-native").LayoutChangeEvent) => {
      reportGridLayout(event);
      onOrderLayout(event);
    },
    [reportGridLayout, onOrderLayout],
  );
  const parentDrag = useContext(QueueDragScrollContext);
  const { scrollEnabled, onDragActive } = useQueueDragScroll(true);
  const setDragging = useCallback(
    (active: boolean) => {
      onDragActive(active);
      parentDrag(active);
    },
    [onDragActive, parentDrag],
  );
  return (
    <CardSurfaceContext report={divider.report} tile={tile}>
      <Animated.View
        entering={cardEnter}
        exiting={cardExit}
        style={[animationStyle, rootStyle]}
        onLayout={onGridLayout}
      >
        <View
          ref={divider.ref}
          testID={testID}
          onLayout={onLayout}
          style={[
            taskCardStyles.surface,
            taskCardDepthSurfaceStyle(depth, depthDeclared),
            style,
            { minHeight: 0, flex: 1, overflow: "hidden" },
          ]}
        >
          <View style={taskCardStyles.scrollContent}>
            <View
              testID={testID ? `${testID}-header` : undefined}
              style={headerFrame.style}
              onLayout={onHeaderLayout}
            >
              <TaskCardHeaderInsetContext.Provider value={headerFrame.contentInset}>
                {header}
              </TaskCardHeaderInsetContext.Provider>
              <TaskCardNotice notice={notice} inset={headerFrame.contentInset} />
              <View
                pointerEvents="none"
                testID={testID ? `${testID}-scroll-divider` : undefined}
                style={[
                  taskCardStyles.headerDivider,
                  {
                    opacity: showHeaderDivider(bodyVisible, docked) ? 1 : 0,
                  },
                ]}
              />
            </View>
            {panelHeight !== undefined ? (
              <View
                style={[
                  inlineUnistylesStyle({
                    height: Math.max(0, maxHeight - headerHeight - insets - footerHeight),
                    minHeight: 0,
                    paddingHorizontal: spacingInset,
                    paddingBottom: TASK_CARD_BOTTOM_INSET,
                  }),
                  !bodyVisible && taskCardStyles.hiddenBody,
                ]}
              >
                <CardPaneDividerContext.Provider value={paneDivider}>
                  <CardBodyBoundary>{body}</CardBodyBoundary>
                </CardPaneDividerContext.Provider>
              </View>
            ) : (
              <ScrollView
                ref={bodyRef}
                onContentSizeChange={onBodySize}
                onScroll={divider.onScroll}
                scrollEventThrottle={16}
                testID={testID ? `${testID}-body-scroll` : undefined}
                style={[taskCardStyles.scrollBody, !bodyVisible && taskCardStyles.hiddenBody]}
                contentContainerStyle={[
                  taskCardStyles.bodyContent,
                  flushBody && taskCardStyles.flushBody,
                  inlineUnistylesStyle({
                    paddingHorizontal: (flushBody ? 0 : TASK_CARD_BODY_INSET) + spacingInset,
                    paddingTop: 2,
                    paddingBottom: TASK_CARD_BOTTOM_INSET,
                  }),
                ]}
                nestedScrollEnabled
                scrollEnabled={scrollEnabled}
                keyboardShouldPersistTaps="handled"
              >
                <QueueDragScrollContext.Provider value={setDragging}>
                  <CardBodyBoundary>{body}</CardBodyBoundary>
                </QueueDragScrollContext.Provider>
              </ScrollView>
            )}
            {footer}
          </View>
        </View>
        <DraggedCardHeightHandle
          card={dragged}
          cardKey={testID}
          height={maxHeight}
          maxHeight={viewportHeight}
        />
      </Animated.View>
    </CardSurfaceContext>
  );
}

const BoundedTaskCard = withUnistyles(TaskCardView, (theme) => ({
  insets: theme.appearance !== null ? 0 : theme.borderWidth[1] * 2,
}));

type TaskCardProps = ComponentProps<typeof BoundedTaskCard> & {
  /** Question forms scroll with the conversation, without a nested viewport. */
  scrollBody?: boolean;
  /** A flush sidebar section spans its navigation card edge-to-edge without extra frame padding. */
  flushFrame?: boolean;
};

export function TaskCard({ scrollBody = true, flushFrame = false, ...props }: TaskCardProps) {
  return scrollBody ? (
    <BoundedTaskCard {...props} />
  ) : (
    <ContentTaskCard {...props} flushFrame={flushFrame} />
  );
}

/** The width-adaptive horizontal inset around a content card's body, for full-bleed dividers. */
export const TaskCardBodyInsetContext = createContext(0);

function ContentTaskCard({
  children,
  testID,
  style,
  flushBody,
  flushFrame,
  bodyVisible = true,
  depth,
}: TaskCardProps) {
  const { inset, onLayout } = usePanelSpacing();
  const depthDeclared = useIsDepthDeclared();
  const docked = useIsDockedChrome();
  const headerFrame = cardHeaderFrame(docked, flushFrame ? 0 : inset);
  const bodyInset = flushFrame ? 0 : (flushBody ? 0 : TASK_CARD_BODY_INSET) + inset;
  const parts = Children.toArray(children);
  const isHeader = (part: ReactNode) => isValidElement(part) && part.type === TaskCardHeader;
  return (
    <Animated.View entering={cardEnter} exiting={cardExit} style={contentCardStyle}>
      <View
        testID={testID}
        onLayout={onLayout}
        style={[taskCardStyles.surface, taskCardDepthSurfaceStyle(depth, depthDeclared), style]}
      >
        <View testID={testID ? `${testID}-header` : undefined} style={headerFrame.style}>
          <TaskCardHeaderInsetContext.Provider value={headerFrame.contentInset}>
            {parts.filter(isHeader)}
          </TaskCardHeaderInsetContext.Provider>
          {docked && bodyVisible && !flushFrame && parts.some(isHeader) ? (
            <View pointerEvents="none" style={taskCardStyles.headerDivider} />
          ) : null}
        </View>
        <View
          testID={testID ? `${testID}-body` : undefined}
          style={[
            taskCardStyles.bodyContent,
            inlineUnistylesStyle({
              paddingHorizontal: bodyInset,
              paddingTop: flushFrame ? 0 : 2,
              paddingBottom: flushFrame ? 0 : TASK_CARD_BOTTOM_INSET,
            }),
            !bodyVisible && taskCardStyles.hiddenBody,
          ]}
        >
          <CardColumnContext.Provider value={null}>
            <TaskCardBodyInsetContext.Provider value={bodyInset}>
              {parts.filter((part) => !isHeader(part))}
            </TaskCardBodyInsetContext.Provider>
          </CardColumnContext.Provider>
        </View>
      </View>
    </Animated.View>
  );
}
const contentCardStyle = { flexShrink: 0 } as const;

function resolveHeaderInsetStyle(headerInset: number, flushRightAction: boolean) {
  if (headerInset <= 0) return null;
  return inlineUnistylesStyle(
    flushRightAction
      ? { paddingLeft: headerInset, paddingRight: 0 }
      : { paddingHorizontal: headerInset },
  );
}

function resolveHeaderHeightStyle(
  compactRow: boolean,
  docked: boolean,
  touch: boolean,
  stacked: boolean,
) {
  if (stacked) return { height: "auto" as const, minHeight: 44 };
  if (touch) return taskCardStyles.touchHeader;
  if (docked) return taskCardStyles.dockedHeader;
  if (compactRow) return taskCardStyles.compactRowHeader;
  return null;
}

/** Compact tiles reveal their actions by opening the full-width card. */
export function TaskCardHeader({
  children,
  testID,
  hoverless = false,
  compactRow = false,
}: {
  children: ReactNode;
  testID?: string;
  /** Suppresses the header's own full-width hover pill when a nested row owns hover (e.g. GlobalCard). */
  hoverless?: boolean;
  /** Uses sidebar single-line row height on desktop so collapsible sidebar headers never shift vertically. */
  compactRow?: boolean;
}) {
  const touch = useVortonTouch();
  const docked = useIsDockedChrome();
  const tile = useContext(CardTileContext);
  const headerInset = useContext(TaskCardHeaderInsetContext);
  const stacked = tile.compact && tile.width < 100;
  const parts = Children.toArray(children);
  const staticHeading = parts.some(
    (child) => isValidElement(child) && child.type === TaskCardTitle,
  );
  const fullWidthHover = !staticHeading && !hoverless;
  const flushRightAction =
    !docked && !staticHeading && parts.length > 1 && !(tile.compact && tile.width < 320);
  const headerInsetStyle = resolveHeaderInsetStyle(headerInset, flushRightAction);
  const heightStyle = resolveHeaderHeightStyle(compactRow, docked, touch, stacked);
  return (
    <TaskCardHeaderHoverContext.Provider value={fullWidthHover}>
      <View
        testID={testID}
        style={[
          taskCardStyles.header,
          headerInsetStyle,
          heightStyle,
          fullWidthHover && taskCardStyles.headerInteractive,
          fullWidthHover && taskCardStyles.headerHoverable,
          staticHeading && [taskCardStyles.staticHeader, touch && taskCardStyles.touchStaticHeader],
        ]}
      >
        {children}
      </View>
    </TaskCardHeaderHoverContext.Provider>
  );
}

export function TaskCardTitle({ children }: { children: string }) {
  return (
    <TruncatedText style={[taskCardStyles.heading, taskCardStyles.title]} numberOfLines={1}>
      {children}
    </TruncatedText>
  );
}

export function TaskCardActions({ children, testID }: { children: ReactNode; testID?: string }) {
  const tile = useContext(CardTileContext);
  const touch = useVortonTouch();
  const hairline = useIsHairlineAffordance();
  if (tile.compact && tile.width < 320) return null;
  return (
    <View
      testID={testID}
      style={[taskCardStyles.actions, hairline && !touch && taskCardStyles.hairlineActions]}
    >
      {children}
    </View>
  );
}

interface TaskCardActionProps extends Omit<
  ComponentProps<typeof Button>,
  "variant" | "size" | "style" | "textStyle"
> {
  iconOnly?: boolean;
  tooltipDescription?: ReactNode;
  /** Renders a toggle that stays pushed in while its mode is on. */
  selected?: boolean;
}

/** One heading action's look, for the triggers that cannot be a `TaskCardAction`. */
export function taskCardActionStyle({
  iconOnly,
  docked,
  hairline,
  touch,
  selected,
}: {
  iconOnly: boolean;
  docked: boolean;
  hairline: boolean;
  touch: boolean;
  selected: boolean | undefined;
}) {
  const pointerIcon = iconOnly && !touch;
  return [
    taskCardStyles.headingAction,
    docked && !touch && taskCardStyles.dockedHeadingAction,
    iconOnly && taskCardStyles.iconAction,
    pointerIcon && docked && taskCardStyles.dockedIconAction,
    pointerIcon && hairline && taskCardStyles.hairlineIconAction,
    iconOnly && touch && taskCardStyles.touchAction,
    selected && taskCardStyles.selectedAction,
  ];
}

/** Heading actions share one visual contract; callers supply behavior and content only. */
export function TaskCardAction({
  iconOnly = false,
  tooltipDescription,
  selected,
  ...props
}: TaskCardActionProps) {
  const touch = useVortonTouch();
  const docked = useIsDockedChrome();
  const hairline = useIsHairlineAffordance();
  const tile = useContext(CardTileContext);
  if (tile.compact && tile.width < 320) return null;
  const toggle = selected !== undefined;
  const button = (
    <Button
      {...props}
      aria-pressed={toggle ? selected : undefined}
      variant={selected ? "secondary" : "ghost"}
      size={touch ? "md" : "sm"}
      style={taskCardActionStyle({ iconOnly, docked, hairline, touch, selected })}
      textStyle={taskCardStyles.headingActionText}
    />
  );
  if (!iconOnly || !props.accessibilityLabel) return button;
  return (
    <Tooltip enabledOnDesktop enabledOnMobile>
      <TooltipTrigger asChild>{button}</TooltipTrigger>
      <TooltipContent side="top" offset={8}>
        <TooltipText
          label={props.accessibilityLabel}
          description={tooltipDescription ?? props.accessibilityHint}
        />
      </TooltipContent>
    </Tooltip>
  );
}

export function TaskCardInfo({
  label,
  testID,
  children,
}: {
  label: string;
  testID?: string;
  children: ReactNode;
}) {
  return (
    <TaskCardAction
      iconOnly
      leftIcon={Info}
      accessibilityLabel={label}
      testID={testID}
      tooltipDescription={children}
    />
  );
}

// Ease-out exponential approximation supported by both native and web layout transitions.
const easing = Easing.bezier(0.16, 1, 0.3, 1);
const cardEnter = FadeIn.duration(180).easing(easing).reduceMotion(ReduceMotion.System);
const cardExit = FadeOut.duration(160).easing(easing).reduceMotion(ReduceMotion.System);
