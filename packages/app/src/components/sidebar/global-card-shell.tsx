import { inlineUnistylesStyle } from "@/styles/unistyles-inline-style";
import { SidebarSurfaceContext } from "@/styles/surface-backdrop";
import { SidebarDisclosureBody } from "./disclosure-body";
import {
  createContext,
  useCallback,
  useContext,
  useId,
  useLayoutEffect,
  useMemo,
  useState,
  type ComponentProps,
  type ReactNode,
} from "react";
import { Text, View, type GestureResponderEvent, type LayoutChangeEvent } from "react-native";
import { ChevronDown, ChevronRight } from "lucide-react-native";
import { ScrollView } from "@/components/ui/scroll-view";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import { create } from "zustand";
import { useWindowDimensions } from "@/appearance/interface-geometry";
import { useIsDockedChrome } from "@/appearance/shape";
import { DraggedCardHeightHandle, useDraggedCardHeight } from "@/components/card-height-handle";
import { CardDisclosure, type DisclosureTitleTag } from "@/agent-stream/card-disclosure";
import { CardTriageStrip, type CardTriageTone } from "@/agent-stream/card-triage-strip";
import { TaskCard, TaskCardHeader } from "@/agent-stream/task-card";
import { CountBadge } from "@/components/ui/count-badge";
import { FadingSingleLineText } from "@/components/ui/fading-single-line-text";
import { PressHighlight } from "@/components/ui/press-highlight";
import type { StatusBadgeVariant } from "@/components/ui/status-badge";
import { isWeb } from "@/constants/platform";
import { usePanelStore } from "@/stores/panel-store";
import { SUPPORTING_CARD_DEFAULTS } from "@/stores/panel-store/state";
import { CAN_HOVER, hoverGroup, hoverSurface } from "@/styles/hover";
import { LIST_ROW_HEIGHT, LIST_ROW_TOUCH_HEIGHT } from "@/styles/list-row-metrics";
import { useVortonTouch } from "@/vorton-touch";
import { sidebarContainerRowStyles } from "./container-row";
import { SIDEBAR_INDENT_UNIT, SIDEBAR_ROW_INSET } from "./indent";
import { SidebarLeadingSlot } from "./leading-slot";
import { SidebarInsetContext, SidebarSectionRule } from "./sidebar-separator";
import { SidebarRowFullHeightActions } from "./trailing-actions";
import { computeGlobalCardBudget, type GlobalCardAllocation } from "./global-card-budget";

const ThemedChevronDown = withUnistyles(ChevronDown, (theme) => ({
  color: theme.colors.foregroundExtraMuted,
}));
const ThemedChevronRight = withUnistyles(ChevronRight, (theme) => ({
  color: theme.colors.foregroundExtraMuted,
}));

/** CSS hover group on the Questions header/cell; hovering it highlights Expand-all unless over a discrete button. */
export const QUESTIONS_ROW_HOVER_GROUP = "questions-row";
/** CSS hover group on discrete buttons inside Questions (accordion chevron, and Next on Strata). */
export const QUESTIONS_DISCRETE_HOVER_GROUP = "questions-discrete";

/** Highlights the Expand-all button when its Questions row/cell is hovered outside discrete buttons. */
export function questionsDefaultExpandHoverStyle(theme: {
  colors: { surfaceSidebarSelected: string; foreground: string; foregroundMuted: string };
}) {
  if (!CAN_HOVER) {
    return { _web: { color: theme.colors.foregroundMuted } };
  }
  const selector = `_is(.vorteo-hover-${QUESTIONS_ROW_HOVER_GROUP}:hover:not(:has(.vorteo-hover-${QUESTIONS_DISCRETE_HOVER_GROUP}:hover)) *)`;
  return {
    _web: {
      color: theme.colors.foregroundMuted,
      _hover: {
        backgroundColor: theme.colors.surfaceSidebarSelected,
        color: theme.colors.foreground,
      },
      [selector]: {
        backgroundColor: theme.colors.surfaceSidebarSelected,
        color: theme.colors.foreground,
      },
    },
  };
}

export type CollapsedGridCardKind = "globalQuestions" | "globalPreviews" | "globalPinned";
export const COLLAPSED_GRID_CARD_ORDER: readonly CollapsedGridCardKind[] = [
  "globalQuestions",
  "globalPreviews",
  "globalPinned",
];

export interface CollapsedGridCardEntry {
  kind: CollapsedGridCardKind;
  title: string;
  icon: ReactNode;
  badge: ReactNode;
  count: number;
  countLabel: string;
  state?: StatusBadgeVariant | null;
  onPress: () => void;
  /** When provided (Questions), clicking the discrete chevron expands inline while clicking the row calls `onPress`. */
  onExpandInline?: () => void;
  /** Extra trailing controls shown in 1-column full-width mode (e.g., postponed count). */
  fullRowActions?: ReactNode;
  testID: string;
}

type CollapsedGridCardsMap = Partial<Record<CollapsedGridCardKind, CollapsedGridCardEntry>>;

export const useCollapsedGridCards = create<{ entries: CollapsedGridCardsMap }>(() => ({
  entries: {},
}));

const collapsedGridReports = new Map<CollapsedGridCardKind, Map<string, CollapsedGridCardEntry>>();

export function reportCollapsedGridCard(
  kind: CollapsedGridCardKind,
  reporter: string,
  entry: CollapsedGridCardEntry | null,
): void {
  let byReporter = collapsedGridReports.get(kind);
  if (!byReporter) {
    byReporter = new Map();
    collapsedGridReports.set(kind, byReporter);
  }
  if (entry) byReporter.set(reporter, entry);
  else byReporter.delete(reporter);
  const next: CollapsedGridCardsMap = {};
  for (const candidate of COLLAPSED_GRID_CARD_ORDER) {
    const map = collapsedGridReports.get(candidate);
    const latest = map ? [...map.values()].at(-1) : undefined;
    if (latest) next[candidate] = latest;
  }
  useCollapsedGridCards.setState({ entries: next });
}

export interface GlobalCardStateSummary {
  state: StatusBadgeVariant | null;
  label: string;
  count?: number;
}

type GlobalCardStatesMap = Partial<Record<GlobalCardKind, GlobalCardStateSummary>>;

/** Latest attention tone and spoken summary per global section, for pinned sticky shortcut icons. */
export const useGlobalCardStates = create<{ states: GlobalCardStatesMap }>(() => ({
  states: {},
}));

const globalCardStateReports = new Map<GlobalCardKind, Map<string, GlobalCardStateSummary>>();
const globalCardModalOpeners = new Map<GlobalCardKind, Map<string, () => void>>();

function reportGlobalCardModalOpener(
  kind: GlobalCardKind,
  reporter: string,
  opener: (() => void) | undefined,
): void {
  let byReporter = globalCardModalOpeners.get(kind);
  if (!byReporter) {
    byReporter = new Map();
    globalCardModalOpeners.set(kind, byReporter);
  }
  if (opener === undefined) byReporter.delete(reporter);
  else byReporter.set(reporter, opener);
}

/**
 * Opens the modal owned by a mounted global section (such as All open questions) without
 * scrolling the sidebar. Returns false when the section has no modal action.
 */
export function openGlobalCardModal(kind: GlobalCardKind): boolean {
  const opener = [...(globalCardModalOpeners.get(kind)?.values() ?? [])].at(-1);
  if (!opener) return false;
  opener();
  return true;
}

function reportGlobalCardState(
  kind: GlobalCardKind,
  reporter: string,
  summary: GlobalCardStateSummary | undefined,
): void {
  let byReporter = globalCardStateReports.get(kind);
  if (!byReporter) {
    byReporter = new Map();
    globalCardStateReports.set(kind, byReporter);
  }
  if (summary === undefined) byReporter.delete(reporter);
  else byReporter.set(reporter, summary);
  const next: GlobalCardStatesMap = {};
  for (const candidate of GLOBAL_CARD_KINDS) {
    const map = globalCardStateReports.get(candidate);
    const latest = map ? [...map.values()].at(-1) : undefined;
    if (latest) next[candidate] = latest;
  }
  useGlobalCardStates.setState({ states: next });
}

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
  "globalQuestions",
  "globalPreviews",
  "globalPinned",
  "globalQuota",
];
const DOCKED_GLOBAL_CARD_KINDS: readonly GlobalCardKind[] = [
  "globalSystem",
  "globalPinned",
  "globalPreviews",
  "globalQuestions",
  "globalQuota",
];

/** Visual section order: standard themes place Questions above Pinned; docked (Strata) keeps its order. */
export function globalCardKinds(docked: boolean): readonly GlobalCardKind[] {
  return docked ? DOCKED_GLOBAL_CARD_KINDS : GLOBAL_CARD_KINDS;
}

/** Below this height, one card opens at a time so the workspace list keeps its room. */
const EXCLUSIVE_HEIGHT = 720;

interface GlobalCardLayout {
  exclusive: boolean;
  maxBodyHeight: number;
  /** Cards currently shown; a hidden card never closes a visible one. */
  shown: ReadonlySet<GlobalCardKind>;
  setShown: (kind: GlobalCardKind, shown: boolean) => void;
  /** Cards whose header only opens a modal and cannot expand inline. */
  nonExpandable: ReadonlySet<GlobalCardKind>;
  reportModalOnly: (kind: GlobalCardKind, modalOnly: boolean) => void;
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
  nonExpandable: new Set(),
  reportModalOnly: () => {},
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
  nonExpandable?: ReadonlySet<GlobalCardKind>,
  order: readonly GlobalCardKind[] = GLOBAL_CARD_KINDS,
): boolean {
  if (nonExpandable?.has(kind)) return false;
  const open = (card: GlobalCardKind) =>
    !nonExpandable?.has(card) &&
    (state.supportingCardExpanded[card] ?? SUPPORTING_CARD_DEFAULTS[card]);
  if (!open(kind)) return false;
  // Choices saved on a taller screen may leave several open; the first in order wins here.
  return (
    !exclusive ||
    order.slice(0, order.indexOf(kind)).every((card) => !shown.has(card) || !open(card))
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

/** Whether another sibling global section (such as Questions) is currently shown and expanded. */
export function useIsGlobalSectionExpanded(kind: GlobalCardKind): boolean {
  const docked = useIsDockedChrome();
  const order = globalCardKinds(docked);
  const { exclusive, shown, nonExpandable } = useContext(GlobalCardLayoutContext);
  return usePanelStore(
    (state) =>
      shown.has(kind) && isSectionExpanded(state, kind, exclusive, shown, nonExpandable, order),
  );
}

/** The device remembers each card's state; small screens close the others when one opens. */
export function useGlobalCardDisclosure(kind: GlobalCardKind) {
  const docked = useIsDockedChrome();
  const order = globalCardKinds(docked);
  const { exclusive, shown, setShown, nonExpandable } = useContext(GlobalCardLayoutContext);
  useLayoutEffect(() => {
    setShown(kind, true);
    return () => setShown(kind, false);
  }, [kind, setShown]);
  const expanded = usePanelStore((state) =>
    isSectionExpanded(state, kind, exclusive, shown, nonExpandable, order),
  );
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

const EXPANDED_A11Y_STATE = { expanded: true } as const;
const COLLAPSED_A11Y_STATE = { expanded: false } as const;

/** Registers a collapsed floating section in the top page grid, clearing on expand or unmount. */
function useCollapsedGridRegistration(input: {
  enabled: boolean;
  kind: GlobalCardKind;
  title: string;
  icon: ReactNode;
  badge: ReactNode;
  count: number;
  countLabel: string;
  state: StatusBadgeVariant | null;
  onRowPress: (() => void) | undefined;
  allowInlineExpand?: boolean;
  toggle: () => void;
  fullRowActions: ReactNode;
  testID: string;
}): boolean {
  const {
    enabled,
    kind,
    title,
    icon,
    badge,
    count,
    countLabel,
    state,
    onRowPress,
    allowInlineExpand = true,
    toggle,
    fullRowActions,
    testID,
  } = input;
  const reporter = useId();
  const gridKind =
    kind === "globalPinned" || kind === "globalQuestions" || kind === "globalPreviews"
      ? kind
      : null;
  const stacked = Boolean(enabled && gridKind);
  useLayoutEffect(() => {
    if (!gridKind) return;
    if (!stacked) {
      reportCollapsedGridCard(gridKind, reporter, null);
      return;
    }
    reportCollapsedGridCard(gridKind, reporter, {
      kind: gridKind,
      title,
      icon,
      badge,
      count,
      countLabel,
      state,
      onPress: onRowPress ?? toggle,
      onExpandInline: onRowPress && allowInlineExpand ? toggle : undefined,
      fullRowActions,
      testID,
    });
    return () => reportCollapsedGridCard(gridKind, reporter, null);
  }, [
    allowInlineExpand,
    badge,
    count,
    countLabel,
    fullRowActions,
    gridKind,
    icon,
    onRowPress,
    reporter,
    stacked,
    state,
    testID,
    title,
    toggle,
  ]);
  return stacked;
}

function DiscreteSectionTitle({
  docked,
  title,
  testID,
}: {
  docked: boolean;
  title: string;
  testID: string;
}) {
  if (docked) {
    return (
      <Text style={styles.discreteTitle} numberOfLines={1} testID={`${testID}-toggle-title`}>
        {title}
      </Text>
    );
  }
  return (
    <FadingSingleLineText
      containerStyle={styles.discreteTitleClip}
      style={styles.discreteTitle}
      testID={`${testID}-toggle-title`}
    >
      {title}
    </FadingSingleLineText>
  );
}

/**
 * The one heading row of every foldable sidebar section: the disclosure, then whatever trails it,
 * inside one full-width hover fill. When `onRowPress` is set (Questions), clicking the row runs
 * `onRowPress` (Expand all) and hovering the row highlights that button; only the discrete chevron
 * icon button toggles expanded/collapsed.
 */
export function GlobalSectionHeader({
  testID,
  trailing,
  hasTrailingActions = false,
  onRowPress,
  modalOnly = false,
  rowAccessibilityLabel,
  ...disclosure
}: Pick<
  ComponentProps<typeof CardDisclosure>,
  "icon" | "title" | "expanded" | "onPress" | "count" | "countPlacement" | "titleTag"
> & {
  /** The section's test ID; the row and its button derive theirs from it. */
  testID: string;
  trailing?: ReactNode;
  /** True when `trailing` ends with right-edge action buttons that should fill full row height. */
  hasTrailingActions?: boolean;
  onRowPress?: () => void;
  /** When true, hide the inline expand/collapse chevron so the row only triggers `onRowPress`. */
  modalOnly?: boolean;
  rowAccessibilityLabel?: string;
}) {
  const touch = useVortonTouch();
  const docked = useIsDockedChrome();
  const fillTrailingActions = hasTrailingActions && !touch && !docked;
  const handleChevronPress = useCallback(
    (event: GestureResponderEvent) => {
      event.stopPropagation?.();
      disclosure.onPress();
    },
    [disclosure],
  );
  if (onRowPress) {
    const ChevronIcon = disclosure.expanded ? ChevronDown : ChevronRight;
    const ThemedChevron = disclosure.expanded ? ThemedChevronDown : ThemedChevronRight;
    return (
      <View
        style={[
          styles.headerRow,
          touch ? styles.headerRowTouch : styles.headerRowDesktop,
          styles.headerRowHoverable,
          styles.questionsRowGroup,
        ]}
        testID={`${testID}-header-row`}
      >
        <PressHighlight
          onPress={onRowPress}
          style={styles.discreteTitleHit}
          highlightStyle={sidebarContainerRowStyles.rowPressed}
          accessibilityRole="button"
          accessibilityLabel={
            rowAccessibilityLabel ?? `Expand all ${disclosure.title.toLowerCase()}`
          }
          testID={`${testID}-open-all`}
        >
          <SidebarLeadingSlot chevron={null}>{disclosure.icon}</SidebarLeadingSlot>
          <DiscreteSectionTitle docked={docked} title={disclosure.title} testID={testID} />
        </PressHighlight>
        {modalOnly ? null : (
          <PressHighlight
            onPress={handleChevronPress}
            style={[
              styles.discreteChevron,
              touch ? styles.discreteChevronTouch : styles.discreteChevronDesktop,
              styles.discreteChevronHoverable,
            ]}
            highlightStyle={sidebarContainerRowStyles.rowPressed}
            accessibilityRole="button"
            accessibilityLabel={
              disclosure.expanded ? `Collapse ${disclosure.title}` : `Expand ${disclosure.title}`
            }
            aria-expanded={disclosure.expanded}
            accessibilityState={disclosure.expanded ? EXPANDED_A11Y_STATE : COLLAPSED_A11Y_STATE}
            testID={`${testID}-toggle`}
          >
            {isWeb ? <ChevronIcon size={15} color="currentColor" /> : <ThemedChevron size={15} />}
          </PressHighlight>
        )}
        <PressHighlight
          onPress={onRowPress}
          style={styles.discreteSpacerHit}
          accessible={false}
          aria-hidden
          accessibilityElementsHidden
          importantForAccessibility="no-hide-descendants"
          tabIndex={-1}
        />
        {trailing ? <View style={styles.questionsHeaderTrailing}>{trailing}</View> : null}
      </View>
    );
  }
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
      {trailing ? (
        <View style={[styles.headerTrailing, fillTrailingActions && styles.headerTrailingActions]}>
          {fillTrailingActions ? (
            <SidebarRowFullHeightActions>{trailing}</SidebarRowFullHeightActions>
          ) : (
            trailing
          )}
        </View>
      ) : null}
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

function buildTriageSummary(
  count: number,
  countLabel: string,
  countTone: Exclude<CardTriageTone, "quiet">,
  testID: string,
) {
  return {
    pills: [
      {
        tone: countTone,
        // The held-on-usage tone draws the Waiting mark until it has a mark of its own.
        mark: countTone === "quota_held" ? ("waiting" as const) : countTone,
        label: String(count),
        accessibilityLabel: countLabel,
        testID: `${testID}-count`,
      },
    ],
    accessibilityLabel: countLabel,
  };
}

function buildSectionBadge(input: {
  count: number;
  countLabel: string;
  countTone: Exclude<CardTriageTone, "quiet"> | undefined;
  testID: string;
}): ReactNode {
  const { count, countLabel, countTone, testID } = input;
  if (countTone && count > 0) {
    const summary = buildTriageSummary(count, countLabel, countTone, testID);
    return <CardTriageStrip compact={false} summary={summary} />;
  }
  return (
    <CountBadge
      count={count}
      label={String(count)}
      accessibilityLabel={countLabel}
      testID={`${testID}-count`}
    />
  );
}

function hasScrollingPredecessor(
  kind: GlobalCardKind,
  shown: ReadonlySet<GlobalCardKind>,
  scrolling: ReadonlySet<GlobalCardKind>,
  order: readonly GlobalCardKind[],
): boolean {
  const shownOrdered = order.filter((candidate) => shown.has(candidate));
  const position = shownOrdered.indexOf(kind);
  const previousKind = position > 0 ? shownOrdered[position - 1] : undefined;
  return previousKind !== undefined && scrolling.has(previousKind);
}

function computeSectionHeights(input: {
  sidebarHeight: number;
  shownCount: number;
  maxBodyHeight: number;
  maxBodyShare: number | undefined;
  allocation: GlobalCardAllocation | undefined;
  touch: boolean;
}) {
  const fallbackBudget = computeGlobalCardBudget({
    sidebarHeight: input.sidebarHeight,
    shownCount: Math.max(1, input.shownCount),
  });
  const ownMaxBodyHeight = input.maxBodyShare
    ? Math.max(input.maxBodyHeight, Math.round(input.sidebarHeight * input.maxBodyShare))
    : input.maxBodyHeight;
  const effectiveMaxHeight = input.allocation ? input.allocation.maxHeight : fallbackBudget;
  const maxDraggableHeight = input.allocation ? input.allocation.maxDraggable : fallbackBudget;
  const minBodyHeight = SECTION_MIN_ROWS * (input.touch ? TOUCH_ROW_HEIGHT : DESKTOP_ROW_HEIGHT);
  return { ownMaxBodyHeight, effectiveMaxHeight, maxDraggableHeight, minBodyHeight };
}

function resolveRowAccessibilityLabel(input: {
  hideCount: boolean;
  onRowPress: (() => void) | undefined;
  title: string;
  countLabel: string;
}): string | undefined {
  return input.hideCount && input.onRowPress
    ? `Expand all ${input.title.toLowerCase()}, ${input.countLabel}`
    : undefined;
}

function useGlobalCardReporting(input: {
  kind: GlobalCardKind;
  gridState: StatusBadgeVariant | null;
  countLabel: string;
  count: number;
  onRowPress: (() => void) | undefined;
  modalOnly: boolean;
  draggedHeight: number | undefined;
  maxBodyShare: number | undefined;
  bodyOverflows: boolean;
  layout: Pick<
    GlobalCardLayout,
    | "reportModalOnly"
    | "reportDraggedHeight"
    | "reportContentHeight"
    | "reportBodyShare"
    | "setScrolling"
  >;
}) {
  const {
    kind,
    gridState,
    countLabel,
    count,
    onRowPress,
    modalOnly,
    draggedHeight,
    maxBodyShare,
    bodyOverflows,
    layout,
  } = input;
  const {
    reportModalOnly,
    reportDraggedHeight,
    reportContentHeight,
    reportBodyShare,
    setScrolling,
  } = layout;
  const stateReporter = useId();
  useLayoutEffect(() => {
    reportGlobalCardState(kind, stateReporter, { state: gridState, label: countLabel, count });
    return () => reportGlobalCardState(kind, stateReporter, undefined);
  }, [count, countLabel, gridState, kind, stateReporter]);
  useLayoutEffect(() => {
    reportGlobalCardModalOpener(kind, stateReporter, onRowPress);
    return () => reportGlobalCardModalOpener(kind, stateReporter, undefined);
  }, [kind, onRowPress, stateReporter]);
  useLayoutEffect(() => {
    reportModalOnly(kind, modalOnly);
    return () => reportModalOnly(kind, false);
  }, [kind, modalOnly, reportModalOnly]);
  useLayoutEffect(() => {
    reportDraggedHeight(kind, draggedHeight);
    return () => reportDraggedHeight(kind, undefined);
  }, [draggedHeight, kind, reportDraggedHeight]);
  useLayoutEffect(() => {
    return () => reportContentHeight(kind, undefined);
  }, [kind, reportContentHeight]);
  useLayoutEffect(() => {
    reportBodyShare(kind, maxBodyShare);
    return () => reportBodyShare(kind, undefined);
  }, [kind, maxBodyShare, reportBodyShare]);
  useLayoutEffect(() => {
    setScrolling(kind, bodyOverflows);
    return () => setScrolling(kind, false);
  }, [bodyOverflows, kind, setScrolling]);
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
  hideCount = false,
  countPlacement = "trailing",
  actions,
  actionsOnlyWhenExpanded = false,
  foldedTag,
  maxBodyShare,
  onRowPress,
  modalOnly = false,
  gridStackable = false,
  gridState = null,
  gridFullRowActions,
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
  /** Omits the visual count badge on both expanded headers and collapsed grid tiles. */
  hideCount?: boolean;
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
  /** Default press action for the header row (outside discrete buttons); turns the chevron into a discrete icon button. */
  onRowPress?: () => void;
  /** Disable inline expand/collapse so tapping the row always invokes `onRowPress` directly. */
  modalOnly?: boolean;
  /** When collapsed in a floating sidebar, stack this section into the top page grid instead of below it. */
  gridStackable?: boolean;
  /** Optional status dot tone shown on the collapsed grid cell and sticky shortcut icon. */
  gridState?: StatusBadgeVariant | null;
  /** Optional trailing controls shown when a stacked collapsed card spans 1 column. */
  gridFullRowActions?: ReactNode;
  testID: string;
  children: ReactNode;
}) {
  const [expanded, toggle] = useGlobalCardDisclosure(kind);
  const effectiveExpanded = modalOnly ? false : expanded;
  const docked = useIsDockedChrome();
  const badge = useMemo(
    () => (hideCount ? null : buildSectionBadge({ count, countLabel, countTone, testID })),
    [count, countLabel, countTone, hideCount, testID],
  );
  const stackedInGrid = useCollapsedGridRegistration({
    enabled: gridStackable && !docked && !effectiveExpanded,
    kind,
    title,
    icon,
    badge,
    count: hideCount ? 0 : count,
    countLabel,
    state: gridState,
    onRowPress,
    allowInlineExpand: !modalOnly,
    toggle,
    fullRowActions: gridFullRowActions,
    testID,
  });
  const touch = useVortonTouch();
  const layout = useContext(GlobalCardLayoutContext);
  const sidebarHeight = useContext(SidebarHeightContext);
  // Draw a top cut line only when the global section directly above this one is scrolling.
  const showTopCutLine = hasScrollingPredecessor(
    kind,
    layout.shown,
    layout.scrolling,
    globalCardKinds(docked),
  );
  const { height: windowHeight } = useWindowDimensions();
  const dragged = useDraggedCardHeight(testID);
  const [bodyHeight, setBodyHeight] = useState(0);
  const [bodyContentHeight, setBodyContentHeight] = useState(0);
  const bodyOverflows = effectiveExpanded && bodyHeight > 0 && bodyContentHeight > bodyHeight + 1;

  useGlobalCardReporting({
    kind,
    gridState,
    countLabel,
    count,
    onRowPress,
    modalOnly,
    draggedHeight: dragged.height,
    maxBodyShare,
    bodyOverflows,
    layout,
  });

  const { ownMaxBodyHeight, effectiveMaxHeight, maxDraggableHeight, minBodyHeight } =
    computeSectionHeights({
      sidebarHeight: sidebarHeight ?? windowHeight,
      shownCount: layout.shown.size,
      maxBodyHeight: layout.maxBodyHeight,
      maxBodyShare,
      allocation: layout.allocations[kind],
      touch,
    });
  const resizable = effectiveExpanded;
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
  const { reportContentHeight } = layout;
  const onBodyContentSizeChange = useCallback(
    (_width: number, height: number) => {
      setBodyContentHeight(height);
      if (height > 0) reportContentHeight(kind, Math.round(height));
    },
    [kind, reportContentHeight],
  );
  const showActions = Boolean(actions && (!actionsOnlyWhenExpanded || effectiveExpanded));
  const countBeforeArrow = countPlacement === "beforeArrow";
  const header = headerParts({
    showActions,
    countBeforeArrow,
    badge,
    actions,
  });
  if (stackedInGrid) return null;
  return (
    <View style={styles.sectionContainer} testID={`${testID}-section`}>
      <SidebarSectionRule testID={`${testID}-rule`} lineHidden={!showTopCutLine} />
      <SidebarSurfaceContext.Provider value>
        <TaskCard scrollBody={false} flushBody flushFrame testID={testID} style={styles.section}>
          <TaskCardHeader hoverless compactRow>
            <GlobalSectionHeader
              icon={icon}
              title={title}
              expanded={effectiveExpanded}
              onPress={toggle}
              onRowPress={onRowPress}
              modalOnly={modalOnly}
              rowAccessibilityLabel={resolveRowAccessibilityLabel({
                hideCount,
                onRowPress,
                title,
                countLabel,
              })}
              count={header.disclosureCount}
              countPlacement={countPlacement}
              titleTag={effectiveExpanded ? undefined : foldedTag}
              trailing={header.trailing}
              hasTrailingActions={showActions}
              testID={testID}
            />
          </TaskCardHeader>
          <SidebarDisclosureBody expanded={effectiveExpanded} immediate={dragged.dragging}>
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
            maxHeight={Math.max(
              minBodyHeight,
              bodyContentHeight > 0
                ? Math.min(maxDraggableHeight, bodyContentHeight)
                : maxDraggableHeight,
            )}
            minHeight={minBodyHeight}
          />
        </View>
      ) : null}
    </View>
  );
}

const SECTION_MIN_ROWS = 1;
const DESKTOP_ROW_HEIGHT = 36;
const TOUCH_ROW_HEIGHT = 44;

/**
 * The open body's height rule. Every expanded section can resize from its bottom edge down to one
 * row and never stretches past what it holds; automatic sizing stays bounded by the shared budget.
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
  const contentCap =
    input.contentHeight > 0 ? Math.min(input.draggedMax, input.contentHeight) : input.draggedMax;
  const ceiling = Math.max(minBodyHeight, contentCap);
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
  const docked = useIsDockedChrome();
  const scrollStyle = useMemo(
    () => [style, styles.flushScroll, inlineUnistylesStyle({ marginHorizontal: -sidebarInset })],
    [sidebarInset, style],
  );
  return (
    <ScrollView
      style={scrollStyle}
      contentContainerStyle={!docked ? styles.bodyIndented : undefined}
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
    height: LIST_ROW_HEIGHT,
  },
  headerRowTouch: {
    height: LIST_ROW_TOUCH_HEIGHT,
  },
  headerRowHoverable: hoverSurface(theme.colors.surfaceSidebar, theme.colors.surfaceSidebarHover),
  questionsRowGroup: hoverGroup(QUESTIONS_ROW_HOVER_GROUP),
  discreteTitleHit: {
    flexDirection: "row",
    alignItems: "center",
    alignSelf: "stretch",
    paddingLeft: SIDEBAR_ROW_INSET,
    paddingRight: theme.spacing[1],
    gap: theme.spacing[2],
    flexShrink: 1,
    minWidth: 0,
    borderRadius: theme.borderRadius.lg,
  },
  discreteSpacerHit: {
    flex: 1,
    alignSelf: "stretch",
    minWidth: 4,
  },
  discreteTitleClip: {
    flexShrink: 1,
    minWidth: 0,
  },
  discreteTitle: {
    color: theme.colors.foregroundExtraMuted,
    fontSize: theme.fontSize.base,
    fontWeight: theme.fontWeight.normal,
    flexShrink: 1,
    minWidth: 0,
  },
  discreteChevron: {
    borderRadius: theme.borderRadius.lg,
    alignItems: "center",
    justifyContent: "center",
    flexShrink: 0,
  },
  discreteChevronDesktop: { width: 32, height: LIST_ROW_HEIGHT },
  discreteChevronTouch: { width: 44, height: LIST_ROW_TOUCH_HEIGHT },
  discreteChevronHoverable: {
    ...hoverGroup(QUESTIONS_DISCRETE_HOVER_GROUP, {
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
  },
  // Places the count badge to the left of right-hand header controls, matching Tasks and Queue cards.
  headerTrailing: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[1.5],
    marginLeft: theme.spacing[1],
    paddingRight: theme.spacing[2],
    flexShrink: 0,
  },
  headerTrailingActions: {
    alignSelf: "stretch",
    paddingRight: 0,
  },
  questionsHeaderTrailing: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[1.5],
    marginLeft: theme.spacing[1],
    paddingRight: 0,
    flexShrink: 0,
  },
  flushScroll: { flexShrink: 1, minHeight: 0 },
  bodyIndented: { paddingLeft: SIDEBAR_INDENT_UNIT },
  // Room for the resize grip under the section it sizes.
  gripSlot: { height: 8, flexShrink: 0 },
}));
