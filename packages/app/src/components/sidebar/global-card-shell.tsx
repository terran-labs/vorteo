import { inlineUnistylesStyle } from "@/styles/unistyles-inline-style";
import { SidebarSurfaceContext } from "@/styles/surface-backdrop";
import { SidebarDisclosureBody } from "./disclosure-body";
import {
  createContext,
  useCallback,
  useContext,
  useLayoutEffect,
  useMemo,
  useState,
  type ComponentProps,
  type ReactNode,
} from "react";
import { View, type LayoutChangeEvent } from "react-native";
import { ScrollView } from "@/components/ui/scroll-view";
import { StyleSheet } from "react-native-unistyles";
import { create } from "zustand";
import { useWindowDimensions } from "@/appearance/interface-geometry";
import { DraggedCardHeightHandle, useDraggedCardHeight } from "@/components/card-height-handle";
import { CardDisclosure, type DisclosureTitleTag } from "@/agent-stream/card-disclosure";
import { CardTriageStrip, type CardTriageTone } from "@/agent-stream/card-triage-strip";
import { TaskCard, TaskCardHeader } from "@/agent-stream/task-card";
import { CountBadge } from "@/components/ui/count-badge";
import { usePanelStore } from "@/stores/panel-store";
import { SUPPORTING_CARD_DEFAULTS } from "@/stores/panel-store/state";
import { hoverStyle } from "@/styles/hover";
import { useVortonTouch } from "@/vorton-touch";
import { SidebarInsetContext, SidebarSectionRule } from "./sidebar-separator";
import { computeGlobalCardBudget, type GlobalCardAllocation } from "./global-card-budget";

/** Measured height of the containing left sidebar (null falls back to window height). */
export const SidebarHeightContext = createContext<number | null>(null);

/** Cards that span every thread and account, as opposed to the focused tab's right-hand cards. */
export type GlobalCardKind =
  | "globalSystem"
  | "globalPinned"
  | "globalPreviews"
  | "globalQuestions"
  | "globalQuota";
export const GLOBAL_CARD_KINDS: readonly GlobalCardKind[] = [
  "globalSystem",
  "globalPinned",
  "globalPreviews",
  "globalQuestions",
  "globalQuota",
];

/** Below this height, one card opens at a time so the workspace list keeps its room. */
const EXCLUSIVE_HEIGHT = 720;

interface GlobalCardLayout {
  exclusive: boolean;
  maxBodyHeight: number;
  /** Cards currently shown; a hidden card never closes a visible one. */
  shown: ReadonlySet<GlobalCardKind>;
  setShown: (kind: GlobalCardKind, shown: boolean) => void;
  /** Expanded cards whose body currently overflows and scrolls. */
  scrolling: ReadonlySet<GlobalCardKind>;
  setScrolling: (kind: GlobalCardKind, scrolling: boolean) => void;
  /** A card's own cap as a share of the sidebar height, replacing the default share. */
  reportBodyShare: (kind: GlobalCardKind, share: number | undefined) => void;
  /** Per-card allocated height ceiling and drag limit from the shared sidebar budget. */
  allocations: Partial<Record<GlobalCardKind, GlobalCardAllocation>>;
  reportDraggedHeight: (kind: GlobalCardKind, height: number | undefined) => void;
  reportContentHeight: (kind: GlobalCardKind, height: number | undefined) => void;
}
export const GlobalCardLayoutContext = createContext<GlobalCardLayout>({
  exclusive: false,
  maxBodyHeight: 240,
  shown: new Set(),
  setShown: () => {},
  scrolling: new Set(),
  setScrolling: () => {},
  reportBodyShare: () => {},
  allocations: {},
  reportDraggedHeight: () => {},
  reportContentHeight: () => {},
});

/** Each card body is capped so the cards never take more than about half of the sidebar. */
export function globalCardLayout(
  windowHeight: number,
): Pick<GlobalCardLayout, "exclusive" | "maxBodyHeight"> {
  const exclusive = windowHeight < EXCLUSIVE_HEIGHT;
  const share = exclusive ? 0.4 : 0.25;
  return { exclusive, maxBodyHeight: Math.max(120, Math.round(windowHeight * share)) };
}

type PanelState = ReturnType<typeof usePanelStore.getState>;

/** Whether `kind` renders open, given the saved choices and the layout. */
export function isSectionExpanded(
  state: PanelState,
  kind: GlobalCardKind,
  exclusive: boolean,
  shown: ReadonlySet<GlobalCardKind>,
): boolean {
  const open = (card: GlobalCardKind) =>
    state.supportingCardExpanded[card] ?? SUPPORTING_CARD_DEFAULTS[card];
  if (!open(kind)) return false;
  // Choices saved on a taller screen may leave several open; the first in order wins here.
  return (
    !exclusive ||
    GLOBAL_CARD_KINDS.slice(0, GLOBAL_CARD_KINDS.indexOf(kind)).every(
      (card) => !shown.has(card) || !open(card),
    )
  );
}

/** Opens `kind`; small screens close the others when one opens. */
export function expandGlobalCard(kind: GlobalCardKind, exclusive: boolean): void {
  const store = usePanelStore.getState();
  store.setSupportingCardExpanded(kind, true, "sidebar");
  if (!exclusive) return;
  for (const other of GLOBAL_CARD_KINDS) {
    if (other !== kind) store.setSupportingCardExpanded(other, false, "sidebar");
  }
}

interface GlobalCardsPresence {
  shown: ReadonlySet<GlobalCardKind>;
  exclusive: boolean;
}
const NOTHING_SHOWN: GlobalCardsPresence = { shown: new Set(), exclusive: false };

/** The sections the mounted sidebar currently shows, for controls outside their layout context. */
export const useGlobalCardsPresence = create<GlobalCardsPresence>(() => NOTHING_SHOWN);

const presenceReports = new Map<string, GlobalCardsPresence>();

/**
 * One mounted set of sections says what it shows, or null as it leaves. The loading sidebar still
 * fades out while the loaded one is up, so each takes back only its own word and the newest counts.
 */
export function reportGlobalCardsPresence(reporter: string, presence: GlobalCardsPresence | null) {
  if (presence) presenceReports.set(reporter, presence);
  else presenceReports.delete(reporter);
  useGlobalCardsPresence.setState([...presenceReports.values()].at(-1) ?? NOTHING_SHOWN);
}

/** The device remembers each card's state; small screens close the others when one opens. */
export function useGlobalCardDisclosure(kind: GlobalCardKind) {
  const { exclusive, shown, setShown } = useContext(GlobalCardLayoutContext);
  useLayoutEffect(() => {
    setShown(kind, true);
    return () => setShown(kind, false);
  }, [kind, setShown]);
  const expanded = usePanelStore((state) => isSectionExpanded(state, kind, exclusive, shown));
  const toggle = useCallback(() => {
    if (expanded) usePanelStore.getState().setSupportingCardExpanded(kind, false, "sidebar");
    else expandGlobalCard(kind, exclusive);
  }, [exclusive, expanded, kind]);
  return [expanded, toggle] as const;
}

/**
 * Where a section header puts its count: inside the disclosure, or at the trailing edge with
 * the header actions.
 */
function headerParts(input: {
  showActions: boolean;
  countBeforeArrow: boolean;
  badge: ReactNode;
  actions: ReactNode | undefined;
}): { disclosureCount: ReactNode | undefined; trailing: ReactNode | null } {
  if (!input.showActions) return { disclosureCount: input.badge, trailing: null };
  return {
    disclosureCount: input.countBeforeArrow ? input.badge : undefined,
    trailing: (
      <>
        {input.countBeforeArrow ? null : input.badge}
        {input.actions}
      </>
    ),
  };
}

/**
 * The one heading row of every foldable sidebar section: the disclosure, then whatever trails it,
 * inside one full-width hover fill.
 */
export function GlobalSectionHeader({
  testID,
  trailing,
  ...disclosure
}: Pick<
  ComponentProps<typeof CardDisclosure>,
  "icon" | "title" | "expanded" | "onPress" | "count" | "countPlacement" | "titleTag"
> & {
  /** The section's test ID; the row and its button derive theirs from it. */
  testID: string;
  trailing?: ReactNode;
}) {
  const touch = useVortonTouch();
  return (
    <View
      style={[
        styles.headerRow,
        touch ? styles.headerRowTouch : styles.headerRowDesktop,
        styles.headerRowHoverable,
      ]}
      testID={`${testID}-header-row`}
    >
      <CardDisclosure {...disclosure} sidebarRow hoverless testID={`${testID}-toggle`} />
      {trailing ? <View style={styles.headerTrailing}>{trailing}</View> : null}
    </View>
  );
}

const SectionContext = createContext(false);

/**
 * Horizontal divider bleed inside a footer section. Global sections now span the navigation card
 * edge-to-edge in both collapsed and expanded states, so dividers inside their body already reach
 * both edges without extra negative margins.
 */
export function useSectionDividerBleed(): number {
  useContext(SectionContext);
  return 0;
}

/** Margin and padding that carry a top divider to the card edges; `padding` is the content's own. */
export function sectionDividerBleedStyle(bleed: number, padding = 0) {
  return bleed > 0 ? { marginHorizontal: -bleed, paddingHorizontal: padding + bleed } : null;
}

/**
 * A collapsible section of the sidebar footer block. It sits inside the navigation card without
 * its own card chrome, below a partial-width rule. While open, that rule is the section's resize
 * grip: dragging it up grows the body, and a double press returns to automatic height.
 */
export function GlobalCard({
  kind,
  title,
  icon,
  count,
  countLabel,
  countTone,
  countPlacement = "trailing",
  actions,
  actionsOnlyWhenExpanded = false,
  foldedTag,
  maxBodyShare,
  testID,
  children,
}: {
  kind: GlobalCardKind;
  title: string;
  icon: ReactNode;
  count: number;
  countLabel: string;
  /** Semantic triage tone rendered as a matching StatusMark pill instead of a neutral badge. */
  countTone?: Exclude<CardTriageTone, "quiet">;
  /** Places the count badge at the trailing edge (default) or left of the accordion arrow. */
  countPlacement?: "trailing" | "beforeArrow";
  actions?: ReactNode;
  /** Only render header action buttons while the section accordion is expanded. */
  actionsOnlyWhenExpanded?: boolean;
  /**
   * A tag after the title while the section is folded, such as "Update ready"; its short wording
   * shows when the header is too narrow for it and the whole title.
   */
  foldedTag?: DisclosureTitleTag;
  /** Lets the open body grow to this share of the sidebar height instead of the default. */
  maxBodyShare?: number;
  testID: string;
  children: ReactNode;
}) {
  const [expanded, toggle] = useGlobalCardDisclosure(kind);
  const touch = useVortonTouch();
  const {
    maxBodyHeight,
    shown,
    scrolling,
    setScrolling,
    allocations,
    reportDraggedHeight,
    reportContentHeight,
    reportBodyShare,
  } = useContext(GlobalCardLayoutContext);
  const sidebarHeight = useContext(SidebarHeightContext);
  // Draw a top cut line only when the global section directly above this one is scrolling.
  const shownOrdered = GLOBAL_CARD_KINDS.filter((candidate) => shown.has(candidate));
  const position = shownOrdered.indexOf(kind);
  const previousKind = position > 0 ? shownOrdered[position - 1] : undefined;
  const showTopCutLine = previousKind !== undefined && scrolling.has(previousKind);
  const triageSummary = useMemo(
    () =>
      countTone && count > 0
        ? {
            pills: [
              {
                tone: countTone,
                // The held-on-usage tone draws the Waiting mark until it has a mark of its own.
                mark: countTone === "quota_held" ? "waiting" : countTone,
                label: String(count),
                accessibilityLabel: countLabel,
                testID: `${testID}-count`,
              },
            ],
            accessibilityLabel: countLabel,
          }
        : null,
    [count, countLabel, countTone, testID],
  );
  const badge = useMemo(() => {
    if (triageSummary) {
      return <CardTriageStrip compact={false} summary={triageSummary} />;
    }
    return (
      <CountBadge
        count={count}
        label={String(count)}
        accessibilityLabel={countLabel}
        testID={`${testID}-count`}
      />
    );
  }, [count, countLabel, testID, triageSummary]);
  const { height: windowHeight } = useWindowDimensions();
  const dragged = useDraggedCardHeight(testID);
  const [bodyHeight, setBodyHeight] = useState(0);
  const [bodyContentHeight, setBodyContentHeight] = useState(0);

  useLayoutEffect(() => {
    reportDraggedHeight(kind, dragged.height);
    return () => reportDraggedHeight(kind, undefined);
  }, [dragged.height, kind, reportDraggedHeight]);

  useLayoutEffect(() => {
    return () => reportContentHeight(kind, undefined);
  }, [kind, reportContentHeight]);

  useLayoutEffect(() => {
    reportBodyShare(kind, maxBodyShare);
    return () => reportBodyShare(kind, undefined);
  }, [kind, maxBodyShare, reportBodyShare]);

  const bodyOverflows = expanded && bodyHeight > 0 && bodyContentHeight > bodyHeight + 1;
  useLayoutEffect(() => {
    setScrolling(kind, bodyOverflows);
    return () => setScrolling(kind, false);
  }, [bodyOverflows, kind, setScrolling]);

  const fallbackBudget = computeGlobalCardBudget({
    sidebarHeight: sidebarHeight ?? windowHeight,
    shownCount: Math.max(1, shown.size),
  });
  const ownMaxBodyHeight = maxBodyShare
    ? Math.max(maxBodyHeight, Math.round((sidebarHeight ?? windowHeight) * maxBodyShare))
    : maxBodyHeight;
  const allocation = allocations[kind];
  const effectiveMaxHeight = allocation ? allocation.maxHeight : fallbackBudget;
  const maxDraggableHeight = allocation ? allocation.maxDraggable : fallbackBudget;

  // A section always shows up to three ordinary rows. Only content taller than that can be
  // resized, so only then does the section carry a grip.
  const minBodyHeight = SECTION_MIN_ROWS * (touch ? TOUCH_ROW_HEIGHT : DESKTOP_ROW_HEIGHT);
  const resizable = expanded && bodyContentHeight > minBodyHeight + 1;
  // Shared clamping across all open global sections guarantees the top workspace list keeps >=25%.
  const bodyStyle = useMemo(
    () =>
      sectionBodyStyle({
        resizable,
        minBodyHeight,
        contentHeight: bodyContentHeight,
        draggedHeight: dragged.height,
        automaticMax: Math.min(ownMaxBodyHeight, effectiveMaxHeight),
        draggedMax: effectiveMaxHeight,
      }),
    [
      bodyContentHeight,
      dragged.height,
      effectiveMaxHeight,
      minBodyHeight,
      ownMaxBodyHeight,
      resizable,
    ],
  );
  const onBodyLayout = useCallback((event: LayoutChangeEvent) => {
    setBodyHeight(event.nativeEvent.layout.height);
  }, []);
  const onBodyContentSizeChange = useCallback(
    (_width: number, height: number) => {
      setBodyContentHeight(height);
      if (height > 0) reportContentHeight(kind, Math.round(height));
    },
    [kind, reportContentHeight],
  );
  const showActions = Boolean(actions && (!actionsOnlyWhenExpanded || expanded));
  const countBeforeArrow = countPlacement === "beforeArrow";
  const header = headerParts({
    showActions,
    countBeforeArrow,
    badge,
    actions,
  });
  return (
    <View style={styles.sectionContainer} testID={`${testID}-section`}>
      <SidebarSectionRule testID={`${testID}-rule`} lineHidden={!showTopCutLine} />
      <SidebarSurfaceContext.Provider value>
        <TaskCard scrollBody={false} flushBody flushFrame testID={testID} style={styles.section}>
          <TaskCardHeader hoverless>
            <GlobalSectionHeader
              icon={icon}
              title={title}
              expanded={expanded}
              onPress={toggle}
              count={header.disclosureCount}
              countPlacement={countPlacement}
              titleTag={expanded ? undefined : foldedTag}
              trailing={header.trailing}
              testID={testID}
            />
          </TaskCardHeader>
          <SidebarDisclosureBody expanded={expanded} immediate={dragged.dragging}>
            <SectionBody
              style={bodyStyle}
              onLayout={onBodyLayout}
              onContentSizeChange={onBodyContentSizeChange}
              testID={`${testID}-body-scroll`}
            >
              {children}
            </SectionBody>
          </SidebarDisclosureBody>
        </TaskCard>
      </SidebarSurfaceContext.Provider>
      {resizable ? (
        <View style={styles.gripSlot}>
          <DraggedCardHeightHandle
            card={dragged}
            cardKey={testID}
            height={bodyHeight}
            maxHeight={Math.max(minBodyHeight, Math.min(maxDraggableHeight, bodyContentHeight))}
            minHeight={minBodyHeight}
            grip
          />
        </View>
      ) : null}
    </View>
  );
}

const SECTION_MIN_ROWS = 3;
const DESKTOP_ROW_HEIGHT = 36;
const TOUCH_ROW_HEIGHT = 44;

/**
 * The open body's height rule. Content of up to three rows shows whole and ignores any saved
 * drag. Taller content keeps at least three rows and never stretches past what it holds.
 */
export function sectionBodyStyle(input: {
  resizable: boolean;
  minBodyHeight: number;
  contentHeight: number;
  draggedHeight: number | undefined;
  automaticMax: number;
  draggedMax: number;
}): { maxHeight: number } | { height: number } {
  const { minBodyHeight } = input;
  if (!input.resizable) return { maxHeight: minBodyHeight + 1 };
  if (input.draggedHeight === undefined)
    return { maxHeight: Math.max(minBodyHeight, input.automaticMax) };
  const ceiling = Math.max(minBodyHeight, Math.min(input.draggedMax, input.contentHeight));
  return { height: Math.min(Math.max(input.draggedHeight, minBodyHeight), ceiling) };
}

/**
 * The scrolling body bleeds through the sidebar inset to span the navigation card edge-to-edge
 * (so internal dividers reach both card edges without clipping), while each child row keeps its
 * own `proseInset` horizontal padding and the header stays aligned with sidebar rows above.
 */
function SectionBody({
  style,
  onLayout,
  onContentSizeChange,
  testID,
  children,
}: {
  style: { maxHeight: number } | { height: number };
  onLayout: (event: LayoutChangeEvent) => void;
  onContentSizeChange: (width: number, height: number) => void;
  testID: string;
  children: ReactNode;
}) {
  const sidebarInset = useContext(SidebarInsetContext);
  const scrollStyle = useMemo(
    () => [style, styles.flushScroll, inlineUnistylesStyle({ marginHorizontal: -sidebarInset })],
    [sidebarInset, style],
  );
  return (
    <ScrollView
      style={scrollStyle}
      onLayout={onLayout}
      onContentSizeChange={onContentSizeChange}
      nestedScrollEnabled
      keyboardShouldPersistTaps="handled"
      testID={testID}
    >
      <SectionContext.Provider value>{children}</SectionContext.Provider>
    </ScrollView>
  );
}

// The navigation card supplies the surface; a section only contributes its rule and content.
const styles = StyleSheet.create((theme) => ({
  sectionContainer: { flexShrink: 1, minHeight: 0 },
  section: {
    flexShrink: 1,
    minHeight: 0,
    backgroundColor: "transparent",
    borderWidth: 0,
    borderRadius: 0,
  },
  // Full-width row highlight encompasses the disclosure trigger, trailing action icons, and count badge.
  headerRow: {
    flex: 1,
    minWidth: 0,
    flexDirection: "row",
    alignItems: "center",
    borderRadius: theme.borderRadius.lg,
  },
  headerRowDesktop: {
    height: 36,
  },
  headerRowTouch: {
    height: 44,
  },
  headerRowHoverable: hoverStyle({ backgroundColor: theme.colors.surfaceSidebarHover }),
  // Places the count badge to the left of right-hand header controls, matching Tasks and Queue cards.
  headerTrailing: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[1.5],
    marginLeft: theme.spacing[1],
    paddingRight: theme.spacing[2],
    flexShrink: 0,
  },
  flushScroll: { flexShrink: 1, minHeight: 0 },
  // Room for the resize grip under the section it sizes.
  gripSlot: { height: 8, flexShrink: 0 },
}));
