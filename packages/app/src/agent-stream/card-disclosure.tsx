import { Tooltip, TooltipTrigger, TooltipContent, TooltipText } from "@/components/ui/tooltip";
import { CardTileContext } from "./card-grid";
import {
  CompactCountBadgeContext,
  type CompactCountBadgeLayout,
} from "@/components/ui/count-badge";
import { DISCLOSURE_TITLE_AND_CHROME_RESERVE } from "./card-triage-strip";
import { TruncatedText } from "@/components/ui/truncated-text";
import { SidebarSurfaceContext } from "@/styles/surface-backdrop";
import { useCallback, useMemo, useState, useContext, useEffect, type ReactNode } from "react";
import { Pressable, Text, View, type LayoutChangeEvent } from "react-native";
import { ChevronDown, ChevronRight } from "lucide-react-native";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import { useVortonTouch } from "@/vorton-touch";
import { useIsDockedChrome } from "@/appearance/shape";
import { SIDEBAR_ROW_INSET } from "@/components/sidebar/indent";
import { isWeb } from "@/constants/platform";
import { hoverStyle, rowSurface } from "@/styles/hover";
import {
  TASK_CARD_ICON_CENTER,
  TASK_CARD_TOUCH_ICON_CENTER,
  TaskCardHeaderHoverContext,
  taskCardStyles,
} from "./task-card-styles";

const Down = withUnistyles(ChevronDown, (theme) => ({ color: theme.colors.foregroundMuted }));
const Right = withUnistyles(ChevronRight, (theme) => ({ color: theme.colors.foregroundMuted }));
const DownCalm = withUnistyles(ChevronDown, (theme) => ({
  color: theme.colors.foregroundExtraMuted,
}));
const RightCalm = withUnistyles(ChevronRight, (theme) => ({
  color: theme.colors.foregroundExtraMuted,
}));

function renderDisclosureArrow(expanded: boolean, sidebarRow?: boolean) {
  if (expanded) return sidebarRow ? <DownCalm size={16} /> : <Down size={16} />;
  return sidebarRow ? <RightCalm size={16} /> : <Right size={16} />;
}

function renderTrailing(trailing: ReactNode, compact: boolean) {
  return compact ? null : trailing;
}

function CardDisclosureHint({
  enabled,
  label,
  children,
}: {
  enabled: boolean;
  label: string;
  children: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const reveal = useCallback(() => setOpen(true), []);
  useEffect(() => {
    if (!enabled) setOpen(false);
  }, [enabled]);
  return (
    <Tooltip
      open={enabled && open}
      onOpenChange={setOpen}
      enabledOnDesktop={enabled}
      enabledOnMobile={enabled}
    >
      <TooltipTrigger asChild passive onLongPress={reveal}>
        {children}
      </TooltipTrigger>
      <TooltipContent side="top" offset={8}>
        <TooltipText label={label} />
      </TooltipContent>
    </Tooltip>
  );
}

/** A tag after the title, in a full and a short wording; `measure` is the full one, unlabelled. */
export interface DisclosureTitleTag {
  full: ReactNode;
  short: ReactNode;
  measure: ReactNode;
}

type TagSize = "natural" | "actual" | "full" | "slot";

/**
 * Whether the short tag shows: only when the whole title and the full tag cannot share the room
 * that the title and the tag's slot take together, so the tag shortens before the title truncates.
 */
function useTitleTagFit(active: boolean) {
  const [sizes, setSizes] = useState<Record<TagSize, number>>({
    natural: 0,
    actual: 0,
    full: 0,
    slot: 0,
  });
  const on = useMemo(() => {
    const report = (key: TagSize) => (event: LayoutChangeEvent) => {
      const width = event.nativeEvent.layout.width;
      setSizes((current) => (current[key] === width ? current : { ...current, [key]: width }));
    };
    return {
      natural: report("natural"),
      actual: report("actual"),
      full: report("full"),
      slot: report("slot"),
    };
  }, []);
  const measured = sizes.natural > 0 && sizes.actual > 0 && sizes.full > 0 && sizes.slot > 0;
  const short = measured && sizes.natural + sizes.full > sizes.actual + sizes.slot + 0.5;
  return { on, onActual: active ? on.actual : undefined, short };
}

/** The tag after the title, with an unseen copy of the title and full tag to measure them. */
function TitleTag({
  tag,
  title,
  titleStyle,
  fit,
}: {
  tag: DisclosureTitleTag | undefined;
  title: string;
  titleStyle: ReturnType<typeof titleTextStyle>;
  fit: ReturnType<typeof useTitleTagFit>;
}) {
  if (!tag) return null;
  return (
    <>
      <View style={styles.titleTag} onLayout={fit.on.slot}>
        {fit.short ? tag.short : tag.full}
      </View>
      <View
        style={styles.measure}
        pointerEvents="none"
        aria-hidden
        accessibilityElementsHidden
        importantForAccessibility="no-hide-descendants"
      >
        <View style={styles.measureRow}>
          <Text
            style={[titleStyle, styles.measureItem]}
            numberOfLines={1}
            onLayout={fit.on.natural}
          >
            {title}
          </Text>
          <View style={styles.measureItem} onLayout={fit.on.full}>
            {tag.measure}
          </View>
        </View>
      </View>
    </>
  );
}

function titleTextStyle(sidebarRow: boolean | undefined) {
  return [taskCardStyles.heading, sidebarRow && styles.sidebarRowTitle];
}

/** Minimum disclosure width required before trailing metadata is hidden completely. */
const MIN_METADATA_DISCLOSURE_WIDTH = 56;
/** Width threshold below which non-tile headers tighten horizontal padding and gap. */
const TIGHT_HEADER_WIDTH = 220;
/** Horizontal chrome inside a compact collapsed tile (icon + padding + gap, no chevron). */
const COMPACT_TILE_CHROME_WIDTH = 42;
/** Approximate width per character of the compact tile title at sm/medium weight. */
const COMPACT_TILE_CHAR_WIDTH = 7.2;
/** Room a folded tile keeps after its whole title for the arrow and a trailing chip. */
const FULL_TITLE_TRAILING_RESERVE = 60;
/** Extra width required in a compact tile to show a trailing count chip beside the title. */
const COMPACT_TILE_CHIP_RESERVE = 40;

/** A docked frame hides a compact tile's title and arrow together, and keeps its count chip. */
function dockedDisclosureLayout(
  tile: React.ContextType<typeof CardTileContext>,
  width: number,
  metadataWidth: number,
) {
  const compact = tile.compact
    ? tile.width < 190
    : width < DISCLOSURE_TITLE_AND_CHROME_RESERVE + metadataWidth;
  return {
    hideTitle: compact,
    hideArrow: compact,
    showTileTitle: false,
    tight: !tile.compact && width < TIGHT_HEADER_WIDTH,
    stacked: tile.compact && tile.width < 100,
    hideMetadata: !tile.compact && width < MIN_METADATA_DISCLOSURE_WIDTH,
    compactTile: tile.compact && compact,
  };
}

function disclosureLayout(
  tile: React.ContextType<typeof CardTileContext>,
  width: number,
  metadataWidth: number,
  displayTitle: string,
  hasCompactIndicator: boolean,
  hasMetadata: boolean,
) {
  const tileCompact = tile.compact && tile.width < 190;
  const minWidthForTitle =
    COMPACT_TILE_CHROME_WIDTH + Math.ceil(displayTitle.length * COMPACT_TILE_CHAR_WIDTH);
  // In narrow collapsed tiles, a primary actionable number takes priority over the card word,
  // and icon + number stay side-by-side on one horizontal line (never stacked vertically).
  const showTileTitle =
    tileCompact &&
    !hasCompactIndicator &&
    (hasMetadata
      ? tile.width >= minWidthForTitle + COMPACT_TILE_CHIP_RESERVE
      : tile.width >= minWidthForTitle);
  const hideTitle = tile.compact
    ? tileCompact && !showTileTitle
    : width < DISCLOSURE_TITLE_AND_CHROME_RESERVE + metadataWidth;
  const hideArrow = tileCompact || hideTitle;
  const tight = !tile.compact && width < TIGHT_HEADER_WIDTH;
  return {
    hideTitle,
    hideArrow,
    showTileTitle,
    tight,
    stacked: false,
    // Driven strictly by the container width (never by metadataWidth) so hiding metadata can
    // never collapse `metadataWidth` to 0 and oscillate back to visible.
    hideMetadata: tile.compact ? false : width < MIN_METADATA_DISCLOSURE_WIDTH,
    compactTile: tileCompact,
  };
}

function resolveDisclosureLayout(input: {
  docked: boolean;
  tile: React.ContextType<typeof CardTileContext>;
  width: number;
  metadataWidth: number;
  displayTitle: string;
  hasCompactIndicator: boolean;
  hasMetadata: boolean;
}) {
  return input.docked
    ? dockedDisclosureLayout(input.tile, input.width, input.metadataWidth)
    : disclosureLayout(
        input.tile,
        input.width,
        input.metadataWidth,
        input.displayTitle,
        input.hasCompactIndicator,
        input.hasMetadata,
      );
}

function triggerStyle({
  sidebarRow,
  hoverless,
  touch,
  tight,
  compactTile,
  stacked,
  docked = false,
}: {
  sidebarRow?: boolean;
  hoverless?: boolean;
  touch: boolean;
  tight?: boolean;
  compactTile: boolean;
  stacked: boolean;
  docked?: boolean;
}) {
  return [
    taskCardStyles.accordionTrigger,
    docked && !touch && !sidebarRow && taskCardStyles.dockedAccordionTrigger,
    styles.trigger,
    sidebarRow && !touch && styles.sidebarRowTrigger,
    !hoverless && styles.hoverable,
    touch && taskCardStyles.touchAccordionTrigger,
    touch && styles.touchTrigger,
    tight && !sidebarRow && styles.tightTrigger,
    compactTile && styles.compactTrigger,
    stacked && styles.stackedTrigger,
  ];
}

function renderCountBadge(count: ReactNode, countLayout: CompactCountBadgeLayout) {
  return count ? (
    <CompactCountBadgeContext value={countLayout}>{count}</CompactCountBadgeContext>
  ) : null;
}

function CardDisclosureTrailingMetadata({
  trailing,
  count,
  countLayout,
  compact,
  compactTile,
  stacked,
  hideMetadata,
  testID,
  onLayout,
}: {
  trailing: ReactNode;
  count: ReactNode;
  countLayout: CompactCountBadgeLayout;
  compact: boolean;
  compactTile: boolean;
  stacked: boolean;
  hideMetadata: boolean;
  testID: string;
  onLayout: (event: LayoutChangeEvent) => void;
}) {
  if (!count && !trailing) return null;
  return (
    <View
      onLayout={onLayout}
      style={[
        styles.metadata,
        compact && !compactTile && styles.compactRowMetadata,
        compactTile && styles.compactMetadata,
        stacked && styles.stackedMetadata,
        hideMetadata && styles.collapsed,
      ]}
      testID={`${testID}-metadata`}
    >
      {renderTrailing(trailing, compactTile)}
      {renderCountBadge(count, countLayout)}
    </View>
  );
}

function resolveDisclosureBadges({
  triage,
  count,
  compactIndicator,
  compactTile,
  countPlacement,
}: {
  triage: ReactNode;
  count: ReactNode;
  compactIndicator: ReactNode;
  compactTile: boolean;
  countPlacement: "trailing" | "beforeArrow";
}) {
  const badge = triage ?? count;
  const indicator = compactTile && !triage ? compactIndicator : null;
  return {
    indicator,
    beforeArrowCount: !indicator && countPlacement === "beforeArrow" ? badge : null,
    trailingCount: !indicator && countPlacement !== "beforeArrow" ? badge : null,
  };
}

function buildDisclosureCountLayout({
  tileCompact,
  showTileTitle,
  compactTile,
  plain,
  tight,
  width,
}: {
  tileCompact: boolean;
  showTileTitle: boolean;
  compactTile: boolean;
  plain: boolean;
  tight: boolean;
  width: number;
}): CompactCountBadgeLayout {
  const fixedChromeOverhead = tight ? 40 : 48;
  const finiteWidth = !tileCompact && Number.isFinite(width);
  return {
    compact: tileCompact && !showTileTitle,
    narrow: compactTile,
    plain,
    availableWidth: finiteWidth ? Math.max(0, width - fixedChromeOverhead) : undefined,
    disclosureWidth: finiteWidth ? width : undefined,
  };
}

/**
 * The title a card shows. The short one is for a folded card squeezed beside others; with a row
 * to itself, or otherwise room for it, the card shows its whole title.
 */
function resolveDisplayTitle(input: {
  title: string;
  collapsedTitle: string | undefined;
  expanded: boolean;
  docked: boolean;
  tile: React.ContextType<typeof CardTileContext>;
}): string {
  const { title, collapsedTitle, tile } = input;
  if (input.docked || input.expanded || !collapsedTitle || !tile.compact) return title;
  const roomForTitle =
    tile.width >=
    COMPACT_TILE_CHROME_WIDTH +
      Math.ceil(title.length * COMPACT_TILE_CHAR_WIDTH) +
      FULL_TITLE_TRAILING_RESERVE;
  return roomForTitle ? title : collapsedTitle;
}

/** A hint that only repeats the title on show says nothing, so it is left out. */
function disclosureHintEnabled(input: {
  expanded: boolean;
  hideTitle: boolean;
  displayTitle: string;
  title: string;
}): boolean {
  if (input.expanded) return false;
  return input.hideTitle || input.displayTitle !== input.title;
}

/** Counts stay at the trailing edge inside the complete heading hover target, highlighted by CSS hover. */
/** A fixed heading has nothing to unfold; an action-only heading opens another view without folding. */
function disclosurePressConfig(
  expanded: boolean,
  fixed: boolean | undefined,
  actionOnly: boolean | undefined,
) {
  if (fixed) {
    return {
      pressProps: { accessibilityRole: "header" as const, disabled: true },
      hidesArrow: true,
    };
  }
  if (actionOnly) {
    return {
      pressProps: { accessibilityRole: "button" as const, disabled: false },
      hidesArrow: true,
    };
  }
  return {
    pressProps: {
      accessibilityRole: "button" as const,
      "aria-expanded": expanded,
      accessibilityState: { expanded },
      disabled: false,
    },
    hidesArrow: false,
  };
}

export function CardDisclosure({
  title,
  collapsedTitle,
  status,
  expanded,
  onPress,
  count,
  triage,
  countPlacement = "trailing",
  testID,
  icon,
  trailing,
  compactIndicator,
  sidebarRow,
  hoverless,
  titleTag,
  fixed,
  actionOnly,
}: {
  title: string;
  /** A heading with nothing to unfold: no arrow, no press and no hover fill. */
  fixed?: boolean;
  /** A clickable heading that opens another view instead of folding a body: no arrow, no aria-expanded. */
  actionOnly?: boolean;
  /** Shorter title used while collapsed (for example, "Skills" for "Setup & skills"). */
  collapsedTitle?: string;
  status?: string;
  expanded: boolean;
  onPress: () => void;
  count?: ReactNode;
  /** Shared semantic triage strip rendered identically in expanded headers and compact tiles. */
  triage?: ReactNode;
  /** Places the count badge at the trailing edge (default) or immediately left of the chevron. */
  countPlacement?: "trailing" | "beforeArrow";
  testID: string;
  icon: ReactNode;
  trailing?: ReactNode;
  /** Replaces the icon and count in a collapsed tile, for example to show live activity. */
  compactIndicator?: ReactNode;
  /** Uses sidebar row hover margins and height inside a 44px footer accordion band. */
  sidebarRow?: boolean;
  /** Suppresses the trigger's own hover fill when a full-width parent row owns the hover pill. */
  hoverless?: boolean;
  /** A tag after the title that shortens before the title truncates, such as "Update ready". */
  titleTag?: DisclosureTitleTag;
}) {
  const touch = useVortonTouch();
  const docked = useIsDockedChrome();
  const tile = useContext(CardTileContext);
  const parentOwnsHover = useContext(TaskCardHeaderHoverContext);
  const [width, setWidth] = useState(Infinity);
  const [metadataWidth, setMetadataWidth] = useState(0);
  const measure = useCallback((event: LayoutChangeEvent) => {
    if (event.nativeEvent.layout.width > 0) setWidth(event.nativeEvent.layout.width);
  }, []);
  const displayTitle = resolveDisplayTitle({ title, collapsedTitle, expanded, docked, tile });
  // Reserve the icon, insets and gaps before admitting text or trailing chips.
  const {
    hideTitle,
    hideArrow: layoutHidesArrow,
    showTileTitle,
    tight,
    stacked,
    hideMetadata,
    compactTile,
  } = resolveDisclosureLayout({
    docked,
    tile,
    width,
    metadataWidth,
    displayTitle,
    hasCompactIndicator: Boolean(compactIndicator && !triage),
    hasMetadata: Boolean(triage || count),
  });
  const { pressProps, hidesArrow } = useMemo(
    () => disclosurePressConfig(expanded, fixed, actionOnly),
    [actionOnly, expanded, fixed],
  );
  const hideArrow = layoutHidesArrow || hidesArrow;
  const measureMetadata = useCallback(
    (event: LayoutChangeEvent) => {
      if (hideMetadata) return;
      const next = event.nativeEvent.layout.width;
      if (next > 0) setMetadataWidth((current) => (Math.abs(current - next) < 1 ? current : next));
    },
    [hideMetadata],
  );
  const activeTitleTag = hideTitle ? undefined : titleTag;
  const tagFit = useTitleTagFit(Boolean(activeTitleTag));
  const countLayout = useMemo(
    () =>
      buildDisclosureCountLayout({
        tileCompact: tile.compact,
        showTileTitle,
        compactTile,
        plain: !docked && !sidebarRow,
        tight,
        width,
      }),
    [tile.compact, showTileTitle, compactTile, docked, sidebarRow, tight, width],
  );
  const label = status ? `${title} (${status})` : title;
  const hintEnabled = disclosureHintEnabled({ expanded, hideTitle, displayTitle, title });
  const { indicator, beforeArrowCount, trailingCount } = resolveDisclosureBadges({
    triage,
    count,
    compactIndicator,
    compactTile,
    countPlacement,
  });
  return (
    <View style={styles.hoverTarget} onLayout={measure} testID={`${testID}-container`}>
      <CardDisclosureHint enabled={hintEnabled} label={label}>
        <Pressable
          style={triggerStyle({
            sidebarRow,
            hoverless: hoverless || parentOwnsHover || pressProps.disabled,
            touch,
            tight,
            compactTile,
            stacked,
            docked,
          })}
          accessibilityLabel={label}
          {...pressProps}
          onPress={onPress}
          testID={testID}
        >
          {indicator ?? icon}
          <TruncatedText
            tooltipLabel={expanded ? label : ""}
            style={[
              taskCardStyles.heading,
              sidebarRow && styles.sidebarRowTitle,
              compactTile && !docked && styles.compactTileTitle,
              styles.title,
              hideTitle && styles.collapsed,
            ]}
            numberOfLines={1}
            onLayout={tagFit.onActual}
            testID={`${testID}-title`}
          >
            {displayTitle}
            {status ? (
              <Text style={styles.status} testID={`${testID}-status`}>
                {" "}
                ({status})
              </Text>
            ) : null}
          </TruncatedText>
          {beforeArrowCount ? (
            <View style={hideTitle && styles.collapsed}>
              {renderCountBadge(beforeArrowCount, countLayout)}
            </View>
          ) : null}
          <View testID={`${testID}-arrow`} style={[styles.arrow, hideArrow && styles.collapsed]}>
            {renderDisclosureArrow(expanded, sidebarRow)}
          </View>
          <TitleTag
            tag={activeTitleTag}
            title={displayTitle}
            titleStyle={titleTextStyle(sidebarRow)}
            fit={tagFit}
          />
          {indicator ? null : (
            <CardDisclosureTrailingMetadata
              trailing={trailing}
              count={trailingCount}
              countLayout={countLayout}
              compact={hideTitle}
              compactTile={compactTile}
              stacked={stacked}
              hideMetadata={hideMetadata}
              testID={testID}
              onLayout={measureMetadata}
            />
          )}
        </Pressable>
      </CardDisclosureHint>
    </View>
  );
}

// React Native Web drops `accessibilityState.selected` on a button, so web announces the open page
// with `aria-current`.
const CURRENT_PAGE = {
  accessibilityState: { selected: true },
  ...(isWeb ? { "aria-current": "page" as const } : null),
};

/**
 * Non-expanding sidebar footer section row that matches `GlobalCard` / `CardDisclosure`
 * (`Live previews`, `Open questions`) in leading icon size and alignment, left-aligned muted
 * title, right-aligned count badge, row height, and hover highlight, without an accordion toggle.
 * A right-facing arrow sits where a section's fold arrow would, marking it as navigation.
 * `selected` marks the row while the page it opens is on screen.
 */
export function SidebarSectionButton({
  title,
  icon,
  count,
  accessibilityLabel,
  accessibilityHint,
  selected = false,
  onPress,
  testID,
}: {
  title: string;
  icon: ReactNode;
  count?: ReactNode;
  accessibilityLabel: string;
  accessibilityHint?: string;
  selected?: boolean;
  onPress: () => void;
  testID: string;
}) {
  const touch = useVortonTouch();
  const docked = useIsDockedChrome();
  return (
    <SidebarSurfaceContext.Provider value>
      <View
        style={[
          taskCardStyles.header,
          docked && !touch && taskCardStyles.dockedHeader,
          touch && taskCardStyles.touchHeader,
        ]}
      >
        <View style={styles.hoverTarget}>
          <Pressable
            {...(selected ? CURRENT_PAGE : null)}
            style={[
              triggerStyle({
                sidebarRow: true,
                hoverless: selected,
                touch,
                compactTile: false,
                stacked: false,
              }),
              selected && styles.selectedRow,
            ]}
            accessibilityRole="button"
            accessibilityLabel={accessibilityLabel}
            accessibilityHint={accessibilityHint}
            onPress={onPress}
            testID={testID}
          >
            {icon}
            <TruncatedText
              tooltipLabel={title}
              style={[
                taskCardStyles.heading,
                styles.sidebarRowTitle,
                styles.title,
                selected && styles.selectedRowTitle,
              ]}
              numberOfLines={1}
              testID={`${testID}-title`}
            >
              {title}
            </TruncatedText>
            <View testID={`${testID}-arrow`} style={styles.arrow}>
              <RightCalm size={16} />
            </View>
            {count ? (
              <View style={styles.metadata} testID={`${testID}-metadata`}>
                {count}
              </View>
            ) : null}
          </Pressable>
        </View>
      </View>
    </SidebarSurfaceContext.Provider>
  );
}

/** Keep local drafts and row state mounted while the card is folded. */
export function CollapsibleCardBody({
  expanded,
  testID,
  children,
}: {
  expanded: boolean;
  testID: string;
  children: ReactNode;
}) {
  return (
    <View style={[styles.body, !expanded && styles.collapsed]} testID={testID}>
      {children}
    </View>
  );
}
const styles = StyleSheet.create((theme) => ({
  hoverTarget: { flex: 1, minWidth: 0, overflow: "hidden" },
  trigger: {
    // Card headers hover like sidebar rows: the same quiet fill and row radius.
    width: "100%",
    maxWidth: "100%",
    overflow: "hidden",
    borderRadius: theme.borderRadius.lg,
    paddingLeft: TASK_CARD_ICON_CENTER - 10,
    paddingRight: theme.spacing[2],
  },
  tightTrigger: {
    gap: theme.spacing[1],
    paddingRight: theme.spacing[1],
  },
  // Fits inside a 44px accordion band with 4px top/bottom margin so the rounded hover pill
  // matches the sidebar rows above without growing the space between section rules.
  sidebarRowTrigger: {
    height: 36,
    paddingLeft: theme.docked ? theme.spacing[2] : SIDEBAR_ROW_INSET,
    paddingRight: theme.spacing[2],
  },
  // A docked frame keeps the card heading's own size.
  sidebarRowTitle: {
    color: theme.colors.foregroundExtraMuted,
    fontSize: theme.docked ? theme.fontSize.sm : theme.fontSize.base,
    lineHeight: theme.docked
      ? Math.max(16, Math.round(theme.fontSize.sm * 1.4))
      : Math.max(18, Math.round(theme.fontSize.base * 1.4)),
    fontWeight: theme.fontWeight.normal,
  },
  selectedRow: {
    backgroundColor: theme.colors.surfaceSidebarSelected,
    ...rowSurface(theme.colors.surfaceSidebarSelected),
  },
  selectedRowTitle: { color: theme.colors.foreground },
  touchTrigger: { paddingLeft: TASK_CARD_TOUCH_ICON_CENTER - 10 },
  metadata: {
    marginLeft: "auto",
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[2],
    minWidth: 0,
    overflow: "hidden",
    flexShrink: 0,
  },
  compactRowMetadata: {
    minWidth: 0,
    flexShrink: 1,
    overflow: "hidden",
  },
  compactTrigger: {
    justifyContent: "center",
    paddingHorizontal: theme.docked ? 2 : theme.spacing[2],
    gap: theme.docked ? 4 : 6,
  },
  stackedTrigger: {
    flexDirection: "column",
    height: "auto",
    minHeight: 44,
    paddingVertical: 2,
    gap: 2,
  },
  compactMetadata: { marginLeft: 0, minWidth: 0, flexShrink: 1 },
  stackedMetadata: { maxWidth: "100%", justifyContent: "center", flexWrap: "wrap", gap: 2 },
  compactTileTitle: {
    color: theme.colors.foregroundMuted,
    fontWeight: theme.fontWeight.normal,
  },
  hoverable: hoverStyle({ backgroundColor: theme.colors.surfaceSidebarHover }),
  status: {
    fontSize: Math.round(theme.fontSize.sm * 0.8),
    fontWeight: theme.fontWeight.normal,
    color: theme.colors.foregroundMuted,
  },
  title: { flexShrink: 1, minWidth: 0 },
  // Fills the room up to the count, so its width tells how much a longer tag could take.
  titleTag: { flexGrow: 1, flexShrink: 0, flexDirection: "row", alignItems: "center" },
  measure: {
    position: "absolute",
    left: 0,
    top: 0,
    width: 0,
    height: 0,
    overflow: "hidden",
    opacity: 0,
  },
  measureRow: {
    position: "absolute",
    left: 0,
    top: 0,
    width: 4000,
    flexDirection: "row",
    alignItems: "flex-start",
  },
  measureItem: { flexShrink: 0 },
  arrow: { width: 16, height: 16, flexShrink: 0 },
  body: { gap: theme.spacing[1] },
  collapsed: { display: "none" },
}));
