import { TaskCardRow } from "@/agent-stream/task-card-row";
import { useCallback, useMemo, useState, type ReactElement, type ReactNode } from "react";
import { Pressable, Text, View, type StyleProp, type ViewStyle } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import {
  MENU_ITEM_HEIGHT,
  MenuRoot,
  MenuSeparator,
  MenuSurface,
  MenuTrigger,
  useMenuContext,
  useMenuDepth,
  type MenuPageDefinition,
  type MenuTriggerState,
} from "@/components/ui/menu";
import { StatusRing } from "@/components/status-ring";
import { STATUS_RING_HALO_INSET } from "@/components/status-ring/geometry";
import { isWeb } from "@/constants/platform";
import { hoverGroup, hoverStyle, hoverSurface, rowSurface } from "@/styles/hover";
import { getStatusDotColor } from "@/utils/status-dot-color";
import { STATUS_INDICATOR_FILLED_DOT_SIZE } from "@/utils/status-indicator-geometry";
import type { SidebarStateBucket } from "@/utils/sidebar-agent-state";
import { COMPOSER_PILL_CLEARANCE, composerPillStyles } from "./pill-styles";

/**
 * The strip of pills where a pane's ambient trackers and plugin actions live.
 *
 * Trackers expose a count and a detail panel; plugin actions expose their own icon and text.
 * Trackers used to be stacked cards, so every one of them pushed the composer further down the
 * pane. Built-in and contributed pills share this one-line rail and its deterministic geometry
 * on every platform.
 *
 * The bar floats over the transcript with no background, so content remains visible underneath.
 * Its host gives the scroll viewport a small bottom inset only when the bar exists; that keeps
 * the final footer clear without turning the overlay into a layout band.
 */
export function ComposerTrackBar({ children }: { children: ReactNode }): ReactElement {
  return (
    <View style={styles.bar} pointerEvents="box-none">
      <View style={styles.track} pointerEvents="box-none">
        {children}
      </View>
    </View>
  );
}

export interface ComposerTrackPillSegment {
  /** Leading mark — a dot, or the running ring. `null` draws the text on its own. */
  bucket: SidebarStateBucket | null;
  /** Short enough to stay on one line alongside its siblings: "1 failed", "2/7 tasks", "3". */
  text: string;
}

export interface ComposerTrackPillProps {
  /**
   * The whole pill, left to right, at most one segment per state. One segment is the common case;
   * a tracker whose children are in several states at once gives each state its own mark so none
   * of them is hidden behind the others.
   */
  segments: readonly ComposerTrackPillSegment[];
  /** Sheet header on compact. Popovers never show one. */
  panelTitle: string;
  testID: string;
  /** Spell out anything the segments abbreviate — a bare count reads as nothing out loud. */
  accessibilityLabel?: string;
  /** Panel body. Rendered into a popover on wide screens and a sheet on compact ones. */
  children: ReactNode;
  /** Pages a row can open in place of the list (`ComposerTrackRow` `opensPage`). */
  pages?: readonly MenuPageDefinition[];
}

/**
 * Size of the panel, not the pill: the pill is as wide as its label, the panel is not. The
 * ceiling is generous because the rows carry real content — a subagent's task description, a
 * task's active form — and there is nothing above the composer competing for the space. The
 * surface still shrinks to its content and clamps to the viewport.
 */
const PANEL_MIN_WIDTH = 280;
const PANEL_MAX_WIDTH = 620;
const PANEL_MAX_HEIGHT = 440;
/**
 * Gap between the pill and its panel. Wider than a dropdown's, because the panel is not a menu
 * hanging off a control — it is a surface parked over the composer, and it needs to read as
 * separate from the pill that opened it.
 */
const PANEL_OFFSET = 12;

export function ComposerTrackPill({
  segments,
  panelTitle,
  testID,
  accessibilityLabel,
  children,
  pages,
}: ComposerTrackPillProps): ReactElement {
  return (
    <MenuRoot compactMode="sheet">
      <ComposerTrackPillTrigger
        segments={segments}
        testID={testID}
        accessibilityLabel={accessibilityLabel ?? segments.map((segment) => segment.text).join(" ")}
      />
      <MenuSurface
        side="top"
        align="start"
        offset={PANEL_OFFSET}
        sheetTitle={panelTitle}
        pages={pages}
        minWidth={PANEL_MIN_WIDTH}
        maxWidth={PANEL_MAX_WIDTH}
        maxHeight={PANEL_MAX_HEIGHT}
        scrollable
        testID={`${testID}-panel`}
      >
        {children}
      </MenuSurface>
    </MenuRoot>
  );
}

function ComposerTrackPillTrigger({
  segments,
  testID,
  accessibilityLabel,
}: {
  segments: readonly ComposerTrackPillSegment[];
  testID: string;
  accessibilityLabel: string;
}): ReactElement {
  const { open } = useMenuContext("ComposerTrackPill");
  const accessibilityState = useMemo(() => ({ expanded: open }), [open]);
  // React Native Web does not map `accessibilityState.expanded` to `aria-expanded`, so the web
  // attribute is set by hand — the same workaround header toggles use.
  const ariaExpandedProps = isWeb ? { "aria-expanded": open } : null;
  const pillStyle = useCallback(
    ({ pressed, open: isOpen }: MenuTriggerState) => [
      composerPillStyles.body,
      styles.pillHoverable,
      (pressed || isOpen) && composerPillStyles.bodyActive,
    ],
    [],
  );
  const labelStyle = useMemo(
    () => [composerPillStyles.label, open && composerPillStyles.labelActive],
    [open],
  );

  return (
    <MenuTrigger
      testID={testID}
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel}
      accessibilityState={accessibilityState}
      {...ariaExpandedProps}
      style={pillStyle}
    >
      <View style={styles.segments}>
        {segments.map((segment, index) => (
          <View
            key={segment.bucket ?? "plain"}
            style={styles.segment}
            testID={`${testID}-segment-${index}`}
          >
            <ComposerTrackMark bucket={segment.bucket} />
            <Text style={labelStyle} numberOfLines={1}>
              {segment.text}
            </Text>
          </View>
        ))}
      </View>
    </MenuTrigger>
  );
}

/**
 * Actions that apply to the whole panel rather than one row — bulk archive today. Still rows:
 * they live on a menu surface, and a bordered button inside a list of menu items reads as a
 * foreign object. The divider is what separates them from the list, not their chrome.
 *
 * They go above the rows because the pointer arrives from the pill below. Reaching a bulk action
 * means travelling past every row it affects, which is the right price for it, and it cannot sit
 * under a thumb that was aiming for the nearest subagent.
 */
export function ComposerTrackActions({
  children,
  /** False when the list below is empty — a divider with nothing under it separates nothing. */
  divided = true,
}: {
  children: ReactNode;
  divided?: boolean;
}): ReactElement {
  return (
    <>
      {children}
      {divided ? <MenuSeparator /> : null}
    </>
  );
}

export interface ComposerTrackRowProps {
  /**
   * A function child receives the row's press state. Hover is CSS only: style descendants with
   * `groupHoverStyle(COMPOSER_TRACK_ROW_HOVER_GROUP, ...)` or
   * `revealOnGroupHover(COMPOSER_TRACK_ROW_HOVER_GROUP)`. Knockout marks follow the row's fill
   * through `ROW_SURFACE_VAR` on web, so pass them the rest backdrop and use `pressed` for native.
   */
  children: ReactNode | ((state: { pressed: boolean }) => ReactNode);
  /** Inline cards use ordinary navigation; popover rows select and dismiss their menu. */
  inline?: boolean;
  /** Rows that open something are pressable and fill on press or hover. A read-only row is not. */
  onPress?: () => void;
  /**
   * Dismiss the panel when this row is chosen. Same name, same default as `MenuItem`, because it
   * is the same decision: a row that navigates away is done with the panel, a row whose result
   * lands inside the panel is not.
   */
  closeOnSelect?: boolean;
  /** Extra spoken context, such as details a row shows only in its tooltip. */
  accessibilityHint?: string;
  /**
   * A page of the panel this row opens in place of the list, instead of running `onPress`. The
   * panel stays open: Back returns to the list.
   */
  opensPage?: string;
  /**
   * Trailing interactive controls rendered as siblings beside the row's Pressable inside the same
   * row frame and hover group, so action buttons never nest inside a `<button>` element.
   */
  trailing?: ReactNode;
  disabled?: boolean;
  /** Set on a row that folds other rows, so assistive technology hears whether they are shown. */
  expanded?: boolean;
  accessibilityLabel?: string;
  testID?: string;
}

/**
 * One line in a track panel. Every track uses it, so a subagent and a task sit on the same rail
 * and the same rhythm however different their contents are — the panels are one surface family,
 * not one design per tracker.
 *
 * Hover lives on the outer plain View and press on the inner Pressable, per docs/hover.md: rows
 * carry action buttons, and a Pressable tracking its own hover fights every Pressable inside it.
 * The row fill is browser-owned CSS hover (`hoverSurface`), which also publishes the row's surface
 * for status-ring halos, so nothing tracks hover in JS.
 *
 * A press is a menu selection, not a bare callback: the panel is a menu surface, so dismissal —
 * and on iOS the wait for UIKit to finish tearing the sheet down before the action runs — belongs
 * to the engine that opened it. The row only decides whether choosing it ends the panel.
 */
/** Hover group on every pressable track row, for descendants that react to the row's hover. */
export const COMPOSER_TRACK_ROW_HOVER_GROUP = "track-row";

export function ComposerTrackRow(props: ComposerTrackRowProps): ReactElement {
  return props.inline ? <TrackRowContent {...props} /> : <MenuTrackRow {...props} />;
}

function MenuTrackRow(props: ComposerTrackRowProps): ReactElement {
  const { selectItem, openSub } = useMenuContext("ComposerTrackRow");
  const depth = useMenuDepth();
  const onPress = useCallback(() => {
    if (props.opensPage) {
      selectItem(() => openSub({ id: props.opensPage!, depth }), false);
      return;
    }
    selectItem(props.onPress, props.closeOnSelect ?? true);
  }, [selectItem, openSub, depth, props.onPress, props.closeOnSelect, props.opensPage]);
  return (
    <TrackRowContent {...props} onPress={props.onPress || props.opensPage ? onPress : undefined} />
  );
}

function TrackRowContent({
  children,
  trailing,
  onPress,
  inline,
  opensPage,
  disabled = false,
  expanded,
  accessibilityLabel,
  accessibilityHint,
  testID,
}: ComposerTrackRowProps): ReactElement {
  const [trailingPressed, setTrailingPressed] = useState(false);
  const handlePressIn = useCallback(() => setTrailingPressed(true), []);
  const handlePressOut = useCallback(() => setTrailingPressed(false), []);

  const renderRow = useCallback(
    (pressed: boolean, hoverable: boolean) => {
      const content = typeof children === "function" ? children({ pressed }) : children;
      if (inline) {
        return (
          <TaskCardRow>
            {content}
            {trailing}
          </TaskCardRow>
        );
      }
      let rowStyle: StyleProp<ViewStyle> = styles.row;
      if (pressed) rowStyle = [styles.rowActive, styles.rowPressedSurface];
      else if (hoverable) rowStyle = [styles.row, styles.rowHoverable];
      return (
        <View style={rowStyle}>
          {content}
          {trailing}
        </View>
      );
    },
    [children, inline, trailing],
  );
  const renderPressed = useCallback(
    ({ pressed }: { pressed: boolean }) => renderRow(pressed, true),
    [renderRow],
  );

  // Native reads the state object; web needs the attribute, as on the pill's trigger.
  const accessibilityState = useMemo(
    () => (expanded === undefined ? undefined : { expanded }),
    [expanded],
  );
  const menuDataSet = useMemo(
    () => (inline ? undefined : { menuItem: "true", menuDisabled: disabled ? "true" : "false" }),
    [inline, disabled],
  );
  if (!onPress && !opensPage) {
    return <View accessibilityLabel={accessibilityLabel}>{renderRow(false, false)}</View>;
  }

  if (trailing) {
    const content =
      typeof children === "function" ? children({ pressed: trailingPressed }) : children;
    const trigger = (
      <Pressable
        accessibilityRole={inline ? "button" : "menuitem"}
        dataSet={menuDataSet}
        accessibilityLabel={accessibilityLabel}
        accessibilityHint={accessibilityHint}
        testID={testID}
        disabled={disabled}
        onPress={onPress}
        onPressIn={handlePressIn}
        onPressOut={handlePressOut}
        style={styles.rowPressTarget}
      >
        {content}
      </Pressable>
    );
    if (inline) {
      return (
        <View style={styles.rowHoverGroup}>
          <TaskCardRow>
            {trigger}
            {trailing}
          </TaskCardRow>
        </View>
      );
    }
    const rowStyle: StyleProp<ViewStyle> = trailingPressed
      ? [styles.rowActive, styles.rowPressedSurface]
      : [styles.row, styles.rowHoverable];
    return (
      <View style={styles.rowHoverGroup}>
        <View style={rowStyle}>
          {trigger}
          {trailing}
        </View>
      </View>
    );
  }

  return (
    <View style={styles.rowHoverGroup}>
      <Pressable
        accessibilityRole={inline ? "button" : "menuitem"}
        dataSet={menuDataSet}
        accessibilityLabel={accessibilityLabel}
        accessibilityHint={accessibilityHint}
        accessibilityState={accessibilityState}
        aria-expanded={expanded}
        testID={testID}
        disabled={disabled}
        onPress={onPress}
      >
        {renderPressed}
      </Pressable>
    </View>
  );
}

/**
 * A segment's state mark. Running is the ring every other running indicator in the app uses; the
 * rest are the dot it grows from.
 *
 * Each one is sized to the glyph you can see rather than to a slot wide enough for the largest of
 * them. The mark leads the pill, so a box wider than its glyph is padding on both sides at once:
 * it holds the dot off the pill's leading edge while the label runs flush to the trailing one, and
 * it opens a gap to its own label as wide as the gap to the next segment. The ring's halo is
 * knockout for marks that sit on top of an icon, and nothing sits under this one, so it comes off
 * too — leaving every mark's visible edge on the same rail whatever state it is in.
 */
export function ComposerTrackMark({
  bucket,
}: {
  bucket: SidebarStateBucket | null;
}): ReactElement | null {
  if (!bucket) {
    return null;
  }
  if (bucket === "running") {
    return (
      <View style={styles.ringMark}>
        <StatusRing />
      </View>
    );
  }
  return <View style={dotColorStyle(bucket)} />;
}

function dotColorStyle(bucket: Exclude<SidebarStateBucket, "running">) {
  switch (bucket) {
    case "needs_input":
      return styles.dotNeedsInput;
    case "failed":
      return styles.dotFailed;
    case "attention":
      return styles.dotAttention;
    case "done":
      return styles.dotDone;
  }
}

const styles = StyleSheet.create((theme) => {
  // Colours come from the one bucket-to-colour map so the pill cannot drift from the status dots
  // everywhere else, and are baked into each variant so the style prop stays a stable object.
  const statusDot = (bucket: Exclude<SidebarStateBucket, "running">) => ({
    width: STATUS_INDICATOR_FILLED_DOT_SIZE,
    height: STATUS_INDICATOR_FILLED_DOT_SIZE,
    borderRadius: theme.borderRadius.full,
    backgroundColor: getStatusDotColor({ theme, bucket, showDoneAsInactive: true }) ?? undefined,
  });

  // The rail every panel row sits on: inset from the panel edge so the fill is a rounded block
  // inside it, and tall enough that revealing an action button cannot resize the row.
  //
  // Compact and desktop differ here and only here. A finger needs the taller row a menu row gets
  // on compact; a pointer does not, and the popover keeps its density.
  const trackRow = {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[2],
    minHeight: { xs: MENU_ITEM_HEIGHT.xs, md: 32 },
    marginHorizontal: theme.spacing[1],
    paddingHorizontal: theme.spacing[2],
    paddingVertical: { xs: theme.spacing[2], md: theme.spacing[1] },
    borderRadius: theme.borderRadius.md,
  } as const;

  return {
    bar: {
      position: "absolute",
      left: 0,
      right: 0,
      bottom: 0,
      alignItems: "center",
      paddingHorizontal: theme.spacing[4],
      paddingBottom: {
        xs: COMPOSER_PILL_CLEARANCE.compact,
        md: COMPOSER_PILL_CLEARANCE.wide,
      },
    },
    track: {
      width: "100%",
      maxWidth: theme.contentMaxWidth,
      flexDirection: "row",
      alignItems: "center",
      gap: theme.spacing[1],
    },
    row: trackRow,
    rowActive: { ...trackRow, backgroundColor: theme.colors.surface2 },
    // Rows sit on the menu surface (surface1). Publishing it lets status-ring halos follow hover.
    rowHoverable: hoverSurface(theme.colors.surface1, theme.colors.surface2),
    rowPressedSurface: rowSurface(theme.colors.surface2),
    rowHoverGroup: hoverGroup(COMPOSER_TRACK_ROW_HOVER_GROUP),
    rowPressTarget: {
      flexGrow: 1,
      flexShrink: 1,
      flexBasis: "auto",
      minWidth: 0,
      flexDirection: "row",
      alignItems: "center",
      alignSelf: "stretch",
    },
    // Matches `composerPillStyles.bodyActive`; browser-owned so it clears when the pill moves.
    pillHoverable: hoverStyle({ backgroundColor: theme.colors.surface2 }),
    // Segments sit twice as far apart as a mark sits from its own text, so a count reads as
    // belonging to the mark on its left rather than to the words on its right.
    segments: {
      flexDirection: "row",
      alignItems: "center",
      flexShrink: 1,
      minWidth: 0,
      gap: theme.spacing[4],
    },
    segment: {
      flexDirection: "row",
      alignItems: "center",
      flexShrink: 1,
      minWidth: 0,
      gap: theme.spacing[2],
    },
    // Trims the ring's halo so the circle you can see is the box, like the dot's box is the dot.
    ringMark: {
      margin: -STATUS_RING_HALO_INSET,
    },
    dotNeedsInput: statusDot("needs_input"),
    dotFailed: statusDot("failed"),
    dotAttention: statusDot("attention"),
    dotDone: statusDot("done"),
  };
});
