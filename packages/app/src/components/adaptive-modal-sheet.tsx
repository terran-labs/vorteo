import { useOverlayRegistration, type KeyboardInputEvent } from "@/keyboard";
import { useCallback, useEffect, useMemo, useState } from "react";
import type { ComponentProps, ReactNode, RefObject } from "react";
import { createPortal } from "react-dom";
import { useTranslation } from "react-i18next";
import { Keyboard, Pressable, Text, View } from "react-native";
import type {
  DimensionValue,
  StyleProp,
  ViewProps,
  ViewStyle,
  ScrollViewProps,
} from "react-native";
import { StyleSheet, useUnistyles, withUnistyles } from "react-native-unistyles";
import { useIsCompactFormFactor } from "@/constants/layout";
import { getOverlayRoot, OverlayLayerProvider, useGlobalOverlayLayer } from "../lib/overlay-root";
import {
  BottomSheetHandle,
  useBottomSheetGestureHandlers,
  type BottomSheetBackgroundProps,
} from "@gorhom/bottom-sheet";
import { Gesture, GestureDetector } from "react-native-gesture-handler";
import Animated from "react-native-reanimated";
import { ArrowLeft, Search, X, type LucideIcon } from "lucide-react-native";
import {
  IsolatedBottomSheetModal,
  SheetVisibleFrame,
  type ContextBridge,
  useIsolatedBottomSheetVisibility,
} from "@/components/ui/isolated-bottom-sheet-modal";
import { useFullScreenSheet } from "@/components/ui/isolated-bottom-sheet-modal/use-full-screen-sheet";
import { useIsInsideFullScreenSheet } from "@/components/ui/bottom-sheet-scope";
import { getCompactSheetSafeAreaPadding } from "@/components/adaptive-modal-sheet-layout";
import { ScrollView } from "@/components/ui/scroll-view";
import { isWeb } from "@/constants/platform";
import { useKeyboardVisibility } from "@/hooks/use-keyboard-visibility";
import { SafeAreaInsetsContext, useSafeAreaInsets } from "react-native-safe-area-context";
import { AdaptiveTextInput } from "@/components/adaptive-text-input";
import { FixedActionFooterContext } from "@/components/ui/action-footer";
import { inlineUnistylesStyle } from "@/styles/unistyles-inline-style";
export { AdaptiveTextInput, type AdaptiveTextInputProps } from "@/components/adaptive-text-input";

// Horizontal indent token shared by the sheet header (title, back arrow,
// leading icon, search input icon) and any row primitive rendered inside the
// sheet body. Rows whose leading icon should line up with the header must
// match this padding.
export const SHEET_HORIZONTAL_PADDING_SCALE = 6;

// The header's close button grows outward from its glyph, so the glyph's
// trailing rail is the content inset plus this padding. Rows whose trailing
// glyph should line up with the X must reach the same rail.
export const SHEET_HEADER_CLOSE_PADDING_SCALE = 2;

/** The one height a sheet takes when it shows a whole pane rather than sizing to its content. */
export const FULL_SHEET_SNAP_POINTS = ["92%"];

export interface SheetHeaderSearch {
  onChange: (value: string) => void;
  onFocus?: () => void;
  onBlur?: () => void;
  resetKey?: string | number;
  placeholder?: string;
  autoFocus?: boolean;
  testID?: string;
}

export interface SheetHeaderBack {
  onPress: () => void;
  label?: string;
  accessibilityLabel?: string;
}

export interface SheetHeader {
  title: string;
  subtitle?: ReactNode;
  back?: SheetHeaderBack;
  leading?: ReactNode;
  actions?: ReactNode;
  search?: SheetHeaderSearch;
  /** How far through a multi-step sheet the owner is, from 0 to 1, drawn as a thin bar. */
  progress?: number;
  /**
   * The sheet refuses to close for now, while a save runs. A full-screen sheet has no other way
   * out to try, so its Close button shows as busy until the sheet can close again.
   */
  closeBusy?: boolean;
  /**
   * "compact" keeps the whole header to one row for sheets whose body needs the height: the
   * subtitle sits beside the title, `inline` content fills the middle, and search folds into an
   * icon that swaps the title for the field while it is open.
   */
  layout?: "default" | "compact";
  /** Compact layout only: content between the title and the trailing actions, such as filters. */
  inline?: ReactNode;
}

const SCROLL_CONTENT_GROW = { flexGrow: 1 };
const BUSY_BUTTON_STATE = { busy: true, disabled: true };
const ABSOLUTE_FILL_STYLE = { ...StyleSheet.absoluteFill };
const NATIVE_DIALOG_SNAP_POINTS = ["100%"];

const styles = StyleSheet.create((theme) => ({
  nativeDialogSurface: {
    flex: 1,
  },
  nativeDialogBackground: {
    backgroundColor: "transparent",
  },
  desktopOverlay: {
    ...StyleSheet.absoluteFill,
    backgroundColor: "rgba(0,0,0,0.55)",
    justifyContent: "center",
    alignItems: "center",
    padding: theme.spacing[6],
    pointerEvents: "auto" as const,
  },
  desktopOverlayCompact: {
    padding: theme.spacing[3],
  },
  desktopOverlayEnd: {
    alignItems: "flex-end",
    justifyContent: "flex-start",
    padding: theme.spacing[2],
  },
  desktopCardEnd: {
    height: "100%",
    maxHeight: "100%",
  },
  desktopCard: {
    // A focus scope, not a control: focusing it programmatically draws no ring.
    outlineWidth: 0,
    overflow: "hidden",
    width: "100%",
    maxWidth: 520,
    maxHeight: "85%",
    flexShrink: 1,
    minHeight: 0,
    backgroundColor: theme.colors.surface0,
    borderRadius: theme.borderRadius.xl,
    borderWidth: 1,
    borderColor: theme.appearance ? "transparent" : theme.colors.surface2,
  },
  headerContainer: {
    flexShrink: 0,
    borderBottomWidth: theme.docked ? 1 : 0,
    borderBottomColor: theme.colors.divider,
  },
  headerRow: {
    paddingHorizontal: theme.spacing[SHEET_HORIZONTAL_PADDING_SCALE],
    paddingVertical: theme.spacing[4],
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[2],
  },
  headerBackButton: {
    borderRadius: theme.borderRadius.lg,
  },
  // The compact header is one row whose height its icon buttons set: 44px where a finger
  // drives it, through the touch floor on buttons, and their 32px glyph box under a pointer.
  compactHeaderRow: {
    paddingLeft: theme.spacing[4],
    paddingRight: theme.spacing[2],
    paddingVertical: theme.spacing[1],
    minHeight: 44,
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[2],
  },
  compactTitleGroup: {
    flexDirection: "row",
    alignItems: "baseline",
    gap: theme.spacing[2],
    flexShrink: 1,
    minWidth: 0,
  },
  compactTitle: {
    flexShrink: 1,
  },
  compactSubtitle: {
    flexShrink: 1,
    minWidth: 0,
  },
  compactInline: {
    flex: 1,
    minWidth: 0,
    flexDirection: "row",
    alignItems: "center",
  },
  compactSearchField: {
    flex: 1,
    minWidth: 0,
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[2],
  },
  compactSearchInput: {
    flex: 1,
    minWidth: 0,
    paddingVertical: theme.spacing[1.5],
    color: theme.colors.foreground,
    fontSize: theme.fontSize.base,
  },
  headerLeadingSlot: {
    alignItems: "center",
    justifyContent: "center",
  },
  headerTitleGroup: {
    flex: 1,
    gap: theme.spacing[1],
    minWidth: 0,
  },
  title: {
    fontSize: theme.fontSize.base,
    fontWeight: theme.fontWeight.medium,
  },
  subtitle: {
    fontSize: theme.fontSize.sm,
    color: theme.colors.foregroundMuted,
  },
  headerActions: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[2],
  },
  progressTrack: {
    height: 4,
    marginHorizontal: theme.spacing[SHEET_HORIZONTAL_PADDING_SCALE],
    marginBottom: theme.spacing[3],
    borderRadius: theme.borderRadius.full,
    backgroundColor: theme.colors.surface2,
    overflow: "hidden",
  },
  progressFill: {
    height: "100%",
    borderRadius: theme.borderRadius.full,
    backgroundColor: theme.colors.accent,
  },
  closeButton: {
    padding: theme.spacing[SHEET_HEADER_CLOSE_PADDING_SCALE],
    borderRadius: theme.borderRadius.lg,
    // Touch layouts raise every button to 44px; the glyph stays in the middle of that target.
    alignItems: "center",
    justifyContent: "center",
  },
  // A full-screen sheet's header buttons are finger-sized everywhere, native apps included.
  fullScreenHeaderButton: {
    minWidth: 44,
    minHeight: 44,
  },
  busyHeaderButton: {
    opacity: theme.opacity[50],
  },
  // Without a header the close button floats over the card's top-right corner.
  floatingClose: {
    position: "absolute",
    top: theme.spacing[4],
    right: theme.spacing[4],
  },
  // On a full-screen sheet it sits where a header would have put it.
  fullScreenFloatingClose: {
    top: theme.spacing[1],
    right: theme.spacing[2],
  },
  searchRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[2],
    paddingHorizontal: theme.spacing[SHEET_HORIZONTAL_PADDING_SCALE],
    paddingBottom: theme.spacing[3],
  },
  // Inline variants for InlineHeaderView inside the desktop Combobox popover.
  // Horizontal padding matches the model picker's row indent: the picker uses
  // children mode (desktopChildrenScrollContent, no scroll padding), so the
  // row content starts at item.paddingHorizontal = spacing[3].
  // The search row below owns the gap under the title: the input already
  // carries its own vertical padding, so a paddingBottom here would stack on
  // top of two more and push the title far off the field.
  inlineHeaderRow: {
    paddingHorizontal: theme.spacing[3],
    paddingTop: theme.spacing[2],
    paddingBottom: 0,
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[2],
  },
  inlineSearchRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[2],
    paddingHorizontal: theme.spacing[3],
    paddingVertical: theme.spacing[2],
    borderBottomWidth: theme.docked ? 1 : 0,
    borderBottomColor: theme.colors.divider,
  },
  inlineTitle: {
    flex: 1,
    fontSize: theme.fontSize.base,
    fontWeight: theme.fontWeight.medium,
    color: theme.colors.foreground,
  },
  searchInput: {
    flex: 1,
    paddingVertical: theme.spacing[2],
    color: theme.colors.foreground,
    fontSize: theme.fontSize.base,
  },
  desktopScrollContainer: {
    // Grows only when the card has an explicit `desktopHeight`; a content-sized
    // card has nothing to grow into. Without it a fixed-height card with short
    // content leaves the footer stranded in the middle.
    flexGrow: 1,
    flexShrink: 1,
    minHeight: 0,
    position: "relative",
  },
  desktopScroll: {
    flexShrink: 1,
    minHeight: 0,
  },
  // The sheet's content inset — one definition for every presentation, always
  // applied through <SheetContent />.
  sheetContent: {
    padding: theme.spacing[SHEET_HORIZONTAL_PADDING_SCALE],
    gap: theme.spacing[4],
  },
  contentGrow: {
    flexGrow: 1,
  },
  // Wraps the visible frame without taking part in its sizing.
  compactDialog: {
    minHeight: 0,
    flexShrink: 1,
    // A focus scope, not a control: focusing it programmatically draws no ring.
    outlineStyle: "none",
  } as object,
  compactStaticContent: {
    flex: 1,
    minHeight: 0,
  },
  bottomSheetVisibleScroll: {
    flex: 1,
    minHeight: 0,
  },
  desktopStaticContent: {
    flexShrink: 1,
    minHeight: 0,
  },
  footer: {
    flexShrink: 0,
    paddingHorizontal: theme.spacing[SHEET_HORIZONTAL_PADDING_SCALE],
    paddingVertical: theme.spacing[3],
    borderTopWidth: 1,
    borderTopColor: theme.colors.divider,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "flex-end",
    gap: theme.spacing[2],
  },
}));

const WEB_EXIT_DURATION_MS = 160;

function sheetPartTestID(testID: string | undefined, part: string) {
  return `${testID ?? "modal"}-${part}`;
}

/** The compact sheet's surface: Gorhom's `backgroundComponent` for every bottom sheet. */
export function SheetBackground({ style }: BottomSheetBackgroundProps) {
  const { theme } = useUnistyles();
  const combinedStyle = useMemo(
    () => [
      style,
      {
        backgroundColor: theme.colors.surface0,
        borderTopLeftRadius: theme.borderRadius["2xl"],
        borderTopRightRadius: theme.borderRadius["2xl"],
      },
    ],
    [style, theme.colors.surface0, theme.borderRadius],
  );
  return <Animated.View pointerEvents="none" style={combinedStyle} />;
}

const ThemedBottomSheetHandle = withUnistyles(BottomSheetHandle, (theme) => ({
  indicatorStyle: { backgroundColor: theme.colors.palette.zinc[600] },
}));

/** The compact sheet's drag handle: Gorhom's `handleComponent` for every bottom sheet. */
export function SheetHandle({
  // Gorhom passes `indicatorStyle={undefined}`, which would override the themed indicator.
  indicatorStyle: _indicatorStyle,
  ...props
}: ComponentProps<typeof BottomSheetHandle>) {
  return <ThemedBottomSheetHandle {...props} />;
}

/**
 * Content that drags the sheet the way its handle does. A sheet whose body scrolls on its own
 * turns content panning off and wraps its header in this, so the header still pulls it down.
 * Render it inside the sheet's content.
 */
export function SheetDragArea({ children }: { children: ReactNode }) {
  const { handlePanGestureHandler } = useBottomSheetGestureHandlers();
  // A sheet that fills the screen has nowhere to be dragged to.
  const draggable = !useIsInsideFullScreenSheet();
  const gesture = useMemo(
    () =>
      Gesture.Pan()
        .enabled(draggable)
        .shouldCancelWhenOutside(false)
        .runOnJS(false)
        .onStart(handlePanGestureHandler.handleOnStart)
        .onChange(handlePanGestureHandler.handleOnChange)
        .onEnd(handlePanGestureHandler.handleOnEnd)
        .onFinalize(handlePanGestureHandler.handleOnFinalize),
    [draggable, handlePanGestureHandler],
  );
  return (
    <GestureDetector gesture={gesture}>
      <View>{children}</View>
    </GestureDetector>
  );
}

/**
 * A compact sheet's content area that reaches the bottom of the screen. It owns the system
 * navigation inset: it pads it once and tells its content none is left, so content that pads the
 * inset itself, like the composer dock, sits the same in a sheet as in a tab.
 */
export function SheetBottomInset({ style, children, ...props }: ViewProps) {
  const insets = useSafeAreaInsets();
  const contentInsets = useMemo(() => ({ ...insets, bottom: 0 }), [insets]);
  const insetStyle = useMemo(() => [style, { paddingBottom: insets.bottom }], [style, insets]);
  return (
    <View {...props} style={insetStyle}>
      <SafeAreaInsetsContext.Provider value={contentInsets}>
        {children}
      </SafeAreaInsetsContext.Provider>
    </View>
  );
}

/**
 * The sheet body, indented to the sheet's content inset.
 *
 * The inset lives on a real `View` and never on a scroller's
 * `contentContainerStyle`: that is a library prop, not the `style` prop
 * Unistyles registers, so a themed inset handed to a third-party scroller such
 * as `BottomSheetScrollView` silently resolves to nothing on web — which is how
 * the compact sheet ended up rendering its cards flush to the screen edges. See
 * docs/unistyles.md "Main Gotcha: contentContainerStyle".
 */
function SheetContent({ style, children }: { style: StyleProp<ViewStyle>; children: ReactNode }) {
  return <View style={[styles.sheetContent, style]}>{children}</View>;
}

/**
 * An icon action in a sheet header's trailing rail, drawn like the Close button so a header's
 * actions line up with it at one size. Pass it through `SheetHeader.actions`.
 */
export function SheetHeaderIconButton({
  icon: Icon,
  accessibilityLabel,
  onPress,
  busy = false,
  testID,
}: {
  icon: LucideIcon;
  accessibilityLabel: string;
  onPress: () => void;
  /** Dims the button and ignores presses until its action is possible again. */
  busy?: boolean;
  testID?: string;
}) {
  const { theme } = useUnistyles();
  const fullScreen = useIsInsideFullScreenSheet();
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel}
      accessibilityState={busy ? BUSY_BUTTON_STATE : undefined}
      aria-busy={busy || undefined}
      disabled={busy}
      style={[
        styles.closeButton,
        fullScreen && styles.fullScreenHeaderButton,
        busy && styles.busyHeaderButton,
      ]}
      onPress={onPress}
      testID={testID}
    >
      {({ pressed }) => (
        <Icon size={16} color={pressed ? theme.colors.foreground : theme.colors.foregroundMuted} />
      )}
    </Pressable>
  );
}

/** A sheet header's Close button. Drawers and desktop cards never show it as busy. */
function SheetCloseButton({ header, onClose }: { header: SheetHeader; onClose: () => void }) {
  const { t } = useTranslation();
  const fullScreen = useIsInsideFullScreenSheet();
  return (
    <SheetHeaderIconButton
      icon={X}
      accessibilityLabel={t("common.actions.close")}
      onPress={onClose}
      busy={fullScreen && header.closeBusy === true}
    />
  );
}

export function SheetHeaderView({
  header,
  onClose,
  showCloseButton = true,
  testID,
}: {
  header: SheetHeader;
  onClose: () => void;
  showCloseButton?: boolean;
  testID?: string;
}) {
  if (header.layout === "compact") {
    return (
      <CompactSheetHeaderView
        header={header}
        onClose={onClose}
        showCloseButton={showCloseButton}
        testID={testID}
      />
    );
  }
  return (
    <DefaultSheetHeaderView
      header={header}
      onClose={onClose}
      showCloseButton={showCloseButton}
      testID={testID}
    />
  );
}

/** One row: title with its subtitle beside it, inline content, then search, actions and close. */
function CompactSheetHeaderView({
  header,
  onClose,
  showCloseButton,
  testID,
}: {
  header: SheetHeader;
  onClose: () => void;
  showCloseButton: boolean;
  testID?: string;
}) {
  const { theme } = useUnistyles();
  const { t } = useTranslation();
  const titleStyle = useMemo(
    () => [styles.title, styles.compactTitle, { color: theme.colors.foreground }],
    [theme.colors.foreground],
  );
  const search = header.search;
  const [searching, setSearching] = useState(false);
  const onSearchChange = search?.onChange;
  const openSearch = useCallback(() => setSearching(true), []);
  // Closing the field clears the filter, so nothing stays filtered by text the owner cannot see.
  const closeSearch = useCallback(() => {
    setSearching(false);
    onSearchChange?.("");
  }, [onSearchChange]);
  const closeSearchOnEscape = useCallback(
    (event: { nativeEvent: { key: string } }) => {
      if (event.nativeEvent.key === "Escape") closeSearch();
    },
    [closeSearch],
  );
  const back = header.back;
  const searchLabel = search?.placeholder ?? t("common.actions.search");

  return (
    <View style={styles.headerContainer} testID={testID}>
      <View style={styles.compactHeaderRow}>
        {back ? (
          <SheetHeaderIconButton
            icon={ArrowLeft}
            accessibilityLabel={back.accessibilityLabel ?? back.label ?? t("common.actions.back")}
            onPress={back.onPress}
            testID="sheet-header-back"
          />
        ) : null}
        {search && searching ? (
          <View style={styles.compactSearchField}>
            <Search size={theme.iconSize.sm} color={theme.colors.foregroundMuted} />
            <AdaptiveTextInput
              // @ts-expect-error - outlineStyle is web-only
              style={[styles.compactSearchInput, isWeb && { outlineStyle: "none" }]}
              placeholder={searchLabel}
              accessibilityLabel={searchLabel}
              resetKey={search.resetKey}
              onChangeText={search.onChange}
              onFocus={search.onFocus}
              onBlur={search.onBlur}
              onKeyPress={closeSearchOnEscape}
              autoCapitalize="none"
              autoCorrect={false}
              autoFocus
              testID={search.testID}
            />
            <SheetHeaderIconButton
              icon={X}
              accessibilityLabel={t("common.actions.clear")}
              onPress={closeSearch}
              testID={search.testID ? `${search.testID}-close` : undefined}
            />
          </View>
        ) : (
          <>
            {header.leading ? <View style={styles.headerLeadingSlot}>{header.leading}</View> : null}
            <View style={styles.compactTitleGroup}>
              <Text style={titleStyle} numberOfLines={1}>
                {header.title}
              </Text>
              {typeof header.subtitle === "string" || typeof header.subtitle === "number" ? (
                <Text style={[styles.subtitle, styles.compactSubtitle]} numberOfLines={1}>
                  {header.subtitle}
                </Text>
              ) : (
                header.subtitle
              )}
            </View>
            {/* Always there: it takes the free width, so the actions stay at the row's end. */}
            <View style={styles.compactInline}>{header.inline}</View>
            {search ? (
              <SheetHeaderIconButton
                icon={Search}
                accessibilityLabel={searchLabel}
                onPress={openSearch}
                testID={search.testID ? `${search.testID}-open` : undefined}
              />
            ) : null}
          </>
        )}
        {header.actions ? <View style={styles.headerActions}>{header.actions}</View> : null}
        {showCloseButton ? <SheetCloseButton header={header} onClose={onClose} /> : null}
      </View>
    </View>
  );
}

function DefaultSheetHeaderView({
  header,
  onClose,
  showCloseButton,
  testID,
}: {
  header: SheetHeader;
  onClose: () => void;
  showCloseButton: boolean;
  testID?: string;
}) {
  const { theme } = useUnistyles();
  const { t } = useTranslation();
  const titleStyle = useMemo(
    () => [styles.title, { color: theme.colors.foreground }],
    [theme.colors.foreground],
  );
  const back = header.back;
  const handleBackPress = back?.onPress;
  const search = header.search;
  const handleSearchChange = useCallback(
    (value: string) => {
      search?.onChange(value);
    },
    [search],
  );

  return (
    <View style={styles.headerContainer} testID={testID}>
      <View style={styles.headerRow}>
        {handleBackPress ? (
          <Pressable
            onPress={handleBackPress}
            hitSlop={8}
            style={styles.headerBackButton}
            accessibilityRole="button"
            accessibilityLabel={back?.accessibilityLabel ?? back?.label ?? t("common.actions.back")}
            testID="sheet-header-back"
          >
            {({ pressed }) => (
              <ArrowLeft
                size={18}
                color={pressed ? theme.colors.foreground : theme.colors.foregroundMuted}
              />
            )}
          </Pressable>
        ) : null}
        {header.leading ? <View style={styles.headerLeadingSlot}>{header.leading}</View> : null}
        <View style={styles.headerTitleGroup}>
          <Text style={titleStyle} numberOfLines={1}>
            {header.title}
          </Text>
          {typeof header.subtitle === "string" || typeof header.subtitle === "number" ? (
            <Text style={styles.subtitle} numberOfLines={1}>
              {header.subtitle}
            </Text>
          ) : (
            header.subtitle
          )}
        </View>
        {header.actions ? <View style={styles.headerActions}>{header.actions}</View> : null}
        {showCloseButton ? <SheetCloseButton header={header} onClose={onClose} /> : null}
      </View>
      {header.progress === undefined ? null : (
        <View style={styles.progressTrack} testID="sheet-header-progress">
          <View
            style={[
              styles.progressFill,
              inlineUnistylesStyle({
                width: `${Math.round(header.progress * 100)}%` as `${number}%`,
              }),
            ]}
          />
        </View>
      )}
      {search ? (
        <View style={styles.searchRow}>
          <Search size={theme.iconSize.md} color={theme.colors.foregroundMuted} />
          <AdaptiveTextInput
            // @ts-expect-error - outlineStyle is web-only
            style={[styles.searchInput, isWeb && { outlineStyle: "none" }]}
            placeholder={search.placeholder ?? t("common.actions.search")}
            resetKey={search.resetKey}
            onChangeText={handleSearchChange}
            onFocus={search.onFocus}
            onBlur={search.onBlur}
            autoCapitalize="none"
            autoCorrect={false}
            autoFocus={search.autoFocus}
            testID={search.testID}
          />
        </View>
      ) : null}
    </View>
  );
}

export function InlineHeaderView({ header }: { header: SheetHeader }) {
  const { theme } = useUnistyles();
  const { t } = useTranslation();
  const back = header.back;
  const handleBackPress = back?.onPress;
  const hasInlineRow = Boolean(handleBackPress || header.leading || header.actions);
  if (!hasInlineRow && !header.search) return null;
  return (
    <View>
      {hasInlineRow ? (
        <View style={styles.inlineHeaderRow}>
          {handleBackPress ? (
            <Pressable
              onPress={handleBackPress}
              hitSlop={8}
              style={styles.headerBackButton}
              accessibilityRole="button"
              accessibilityLabel={
                back?.accessibilityLabel ?? back?.label ?? t("common.actions.back")
              }
              testID="sheet-header-back"
            >
              {({ pressed }) => (
                <ArrowLeft
                  size={16}
                  color={pressed ? theme.colors.foreground : theme.colors.foregroundMuted}
                />
              )}
            </Pressable>
          ) : null}
          {header.leading ? <View style={styles.headerLeadingSlot}>{header.leading}</View> : null}
          <Text style={styles.inlineTitle} numberOfLines={1}>
            {header.title}
          </Text>
          {header.actions ? <View style={styles.headerActions}>{header.actions}</View> : null}
        </View>
      ) : null}
      {header.search ? (
        <View style={styles.inlineSearchRow}>
          <Search size={theme.iconSize.sm} color={theme.colors.foregroundMuted} />
          <AdaptiveTextInput
            // @ts-expect-error - outlineStyle is web-only
            style={[styles.searchInput, isWeb && { outlineStyle: "none" }]}
            placeholder={header.search.placeholder ?? t("common.actions.search")}
            resetKey={header.search.resetKey}
            onChangeText={header.search.onChange}
            onFocus={header.search.onFocus}
            onBlur={header.search.onBlur}
            autoCapitalize="none"
            autoCorrect={false}
            autoFocus={header.search.autoFocus}
            testID={header.search.testID}
          />
        </View>
      ) : null}
    </View>
  );
}

/**
 * The sheet's action row: a top border, the sheet's side inset, and children spread across it.
 * The sheet draws it for `footer`; a body that splits into panes renders it at the bottom of one.
 */
export function SheetFooter({
  style,
  children,
}: {
  style?: StyleProp<ViewStyle>;
  children: ReactNode;
}) {
  return <View style={[styles.footer, style]}>{children}</View>;
}

export interface AdaptiveModalSheetProps {
  /** Accessible name for the dialog. Defaults to the header title. */
  accessibilityLabel?: string;
  /** The `nativeID` of text that explains the dialog, read when focus enters it. */
  accessibilityDescribedBy?: string;
  /** Return focus here instead of the opener, or pass null to handle it in onDismiss. */
  restoreFocusRef?: RefObject<View | null> | null;
  /**
   * The title row with the close button. Leave it out when the body draws its own chrome, such as
   * a full-height side rail: the desktop card then floats the close button over its top-right
   * corner, and so does a full-screen compact sheet. A compact drawer closes from its handle.
   */
  header?: SheetHeader;
  visible: boolean;
  onClose: () => void;
  onDismiss?: () => void;
  children: ReactNode;
  /** Sticky footer rendered below the scrollable content. */
  footer?: ReactNode;
  footerContainerStyle?: StyleProp<ViewStyle>;
  snapPoints?: string[];
  /**
   * Covers the whole phone screen on compact layouts, with the X in the upper right as the one way
   * to close it, instead of rising as a drawer. For long or scrolling content, forms and media;
   * short confirmations and small pickers stay drawers. Wide layouts are unaffected, and themes
   * that keep the drawer (see `useFullScreenSheet`) still use `snapPoints`.
   */
  compactFullScreen?: boolean;
  testID?: string;
  /** Override the max width of the desktop card. */
  desktopMaxWidth?: number;
  /**
   * Where the desktop card sits. "end" docks a full-height panel against the
   * window's trailing edge, for editors that benefit from seeing the page they
   * change; compact layouts keep the bottom sheet either way.
   */
  desktopPlacement?: "center" | "end";
  /** Bound an author-owned list without changing content-sized first-party dialogs. */
  desktopHeight?: DimensionValue;
  /**
   * Outer shade margin around the centered desktop card. "compact" trims the margin
   * so media dialogs fill almost the entire viewport while keeping the shaded frame and
   * rounded corners, and lets `desktopHeight` exceed the card's usual height limit.
   */
  desktopEdgePadding?: "default" | "compact";
  /** Whether the host supplies the scroll container. Caller-owned lists still share sheet gestures. */
  scrollable?: boolean;
  /** Whether dragging the sheet body pans the compact bottom sheet. Turn off for zoomable canvases. */
  enableContentPanningGesture?: boolean;
  onScroll?: ScrollViewProps["onScroll"];
  presentation?: "push" | "replace";
  /** Full body viewport below the header, including space beyond the content. */
  bodyStyle?: StyleProp<ViewStyle>;
  /** Layout intent for the sheet body, composed over the sheet's own content inset. */
  contentStyle?: StyleProp<ViewStyle>;
  /** Re-establishes caller-owned contexts inside the native or compact sheet portal. */
  contextBridge?: ContextBridge | null;
}

function placementStyles(placement: AdaptiveModalSheetProps["desktopPlacement"]) {
  return placement === "end"
    ? { card: styles.desktopCardEnd, overlay: styles.desktopOverlayEnd }
    : { card: null, overlay: null };
}

/**
 * The compact sheet's body. It renders on the far side of the sheet's portal so it reads the
 * screen's bottom inset, not the one left where the sheet was opened: inside a sheet tab, none is.
 */
function CompactSheetBody({
  dialogRef,
  accessibilityLabel,
  describedBy,
  header,
  onClose,
  testID,
  footer,
  isKeyboardVisible,
  onScroll,
  scrollable,
  bodyStyle,
  contentStyle,
  children,
}: {
  dialogRef: (node: unknown) => void;
  accessibilityLabel: string | undefined;
  describedBy: string | undefined;
  header?: SheetHeader;
  onClose: () => void;
  testID?: string;
  footer: ReactNode;
  isKeyboardVisible: boolean;
  onScroll?: ScrollViewProps["onScroll"];
  scrollable: boolean;
  bodyStyle?: StyleProp<ViewStyle>;
  contentStyle?: StyleProp<ViewStyle>;
  children: ReactNode;
}) {
  const { t } = useTranslation();
  const fullScreen = useIsInsideFullScreenSheet();
  const insets = useSafeAreaInsets();
  const { contentPaddingBottom = 0, footerPaddingBottom = 0 } = getCompactSheetSafeAreaPadding({
    isCompact: true,
    isKeyboardVisible,
    hasFooter: Boolean(footer),
    safeAreaBottom: insets.bottom,
  });
  // Safe-area clearance is a separate layer: it must not replace the caller's
  // padding (including an explicit zero), and the footer owns it when present.
  const bodyClearanceStyle = { paddingBottom: contentPaddingBottom };
  const footerClearanceStyle = useMemo(
    () => ({ paddingBottom: footerPaddingBottom }),
    [footerPaddingBottom],
  );
  const footerView = useMemo(
    () => (footer ? <View style={footerClearanceStyle}>{footer}</View> : null),
    [footer, footerClearanceStyle],
  );
  return (
    // The same dialog contract as the desktop card: named, modal, and the focus scope that the
    // overlay registration moves focus into, traps and restores from.
    <View
      ref={dialogRef}
      role="dialog"
      aria-modal
      accessibilityViewIsModal
      accessibilityLabel={accessibilityLabel}
      aria-describedby={describedBy}
      tabIndex={-1}
      style={styles.compactDialog}
    >
      <SheetVisibleFrame footer={footerView}>
        {header ? <SheetHeaderView header={header} onClose={onClose} testID={testID} /> : null}
        <View style={[styles.compactStaticContent, bodyStyle]}>
          {scrollable ? (
            <ScrollView
              testID={sheetPartTestID(testID, "scroll")}
              onScroll={onScroll}
              scrollEventThrottle={64}
              style={styles.bottomSheetVisibleScroll}
              contentContainerStyle={SCROLL_CONTENT_GROW}
              keyboardShouldPersistTaps="handled"
              // iOS scrolls the focused field above the keyboard; Android and the web do it anyway.
              automaticallyAdjustKeyboardInsets={fullScreen}
              showsVerticalScrollIndicator={false}
            >
              <View style={[styles.contentGrow, bodyClearanceStyle]}>
                <SheetContent style={[styles.contentGrow, contentStyle]}>{children}</SheetContent>
              </View>
            </ScrollView>
          ) : (
            <View style={[styles.compactStaticContent, bodyClearanceStyle]}>
              <SheetContent style={[styles.compactStaticContent, contentStyle]}>
                {children}
              </SheetContent>
            </View>
          )}
        </View>
        {fullScreen && !header ? (
          <View style={[styles.floatingClose, styles.fullScreenFloatingClose]}>
            <SheetHeaderIconButton
              icon={X}
              accessibilityLabel={t("common.actions.close")}
              onPress={onClose}
            />
          </View>
        ) : null}
      </SheetVisibleFrame>
    </View>
  );
}

type CompactSheetProps = Pick<
  ComponentProps<typeof IsolatedBottomSheetModal>,
  | "contextBridge"
  | "snapPoints"
  | "onChange"
  | "onDismiss"
  | "enableContentPanningGesture"
  | "presentation"
> & {
  sheetRef: ReturnType<typeof useIsolatedBottomSheetVisibility>["sheetRef"];
  layer: number;
  children: ReactNode;
};

/** The phone's presentation: a drawer, or the whole screen when `fullScreen`. */
function CompactSheet({
  sheetRef,
  layer,
  fullScreen = false,
  children,
  ...sheetProps
}: CompactSheetProps & { fullScreen?: boolean }) {
  return (
    <IsolatedBottomSheetModal
      {...sheetProps}
      ref={sheetRef}
      fullScreen={fullScreen}
      index={0}
      enableDynamicSizing={false}
      backdropOpacity={0.45}
      enablePanDownToClose
      backgroundComponent={SheetBackground}
      handleComponent={SheetHandle}
      keyboardBehavior="extend"
      keyboardBlurBehavior="restore"
      accessible={false}
    >
      <OverlayLayerProvider layer={layer}>{children}</OverlayLayerProvider>
    </IsolatedBottomSheetModal>
  );
}

/** Reads the theme only for sheets that ask for the full screen. */
function FullScreenCompactSheet(props: CompactSheetProps) {
  const fullScreen = useFullScreenSheet();
  return <CompactSheet {...props} fullScreen={fullScreen} />;
}

export function AdaptiveModalSheet({
  accessibilityLabel,
  accessibilityDescribedBy: describedBy,
  restoreFocusRef,
  header,
  visible,
  onClose,
  onDismiss,
  children,
  footer,
  footerContainerStyle,
  snapPoints,
  compactFullScreen = false,
  testID,
  desktopMaxWidth,
  desktopHeight,
  desktopEdgePadding = "default",
  desktopPlacement,
  scrollable = true,
  enableContentPanningGesture = true,
  onScroll,
  presentation,
  contentStyle,
  bodyStyle,
  contextBridge = null,
}: AdaptiveModalSheetProps) {
  const { t } = useTranslation();
  const isMobile = useIsCompactFormFactor();
  // Every dialog is named: by its caller, otherwise by the title it shows.
  const dialogLabel = accessibilityLabel ?? header?.title;
  const isKeyboardVisible = useKeyboardVisibility(visible);
  const resolvedSnapPoints = useMemo(() => snapPoints ?? ["65%", "90%"], [snapPoints]);
  const footerView = useMemo(
    () =>
      footer ? (
        <View
          style={[styles.footer, footerContainerStyle]}
          testID={sheetPartTestID(testID, "footer")}
        >
          <FixedActionFooterContext.Provider value={true}>
            {footer}
          </FixedActionFooterContext.Provider>
        </View>
      ) : null,
    [footer, footerContainerStyle, testID],
  );
  useEffect(() => {
    if (!isWeb && visible) {
      // A newly opened sheet owns input. A keyboard belonging to the sheet below
      // would cover controls in the new sheet, which has no focused input yet.
      Keyboard.dismiss();
    }
  }, [visible]);

  const { sheetRef, handleSheetChange, handleSheetDismiss } = useIsolatedBottomSheetVisibility({
    visible,
    isEnabled: isMobile || !isWeb,
    onClose,
  });
  const [shouldRenderWeb, setShouldRenderWeb] = useState(visible);
  const [isWebClosing, setIsWebClosing] = useState(false);
  const modalLayer = useGlobalOverlayLayer("modal", visible || shouldRenderWeb);
  const handleDismiss = useCallback(() => {
    handleSheetDismiss();
    onDismiss?.();
  }, [handleSheetDismiss, onDismiss]);

  const desktopCardStyle = useMemo(
    () => [
      styles.desktopCard,
      placementStyles(desktopPlacement).card,
      desktopHeight != null && { height: desktopHeight },
      // Only full-window media dialogs may grow past the card's usual height limit.
      desktopHeight != null && desktopEdgePadding === "compact" && { maxHeight: desktopHeight },
      desktopMaxWidth != null && { maxWidth: desktopMaxWidth },
    ],
    [desktopEdgePadding, desktopMaxWidth, desktopHeight, desktopPlacement],
  );
  const desktopOverlayStyle = useMemo(
    () => [
      styles.desktopOverlay,
      desktopEdgePadding === "compact" && styles.desktopOverlayCompact,
      placementStyles(desktopPlacement).overlay,
      isWeb && {
        zIndex: modalLayer,
        opacity: isWebClosing ? 0 : 1,
        transitionDuration: `${WEB_EXIT_DURATION_MS}ms`,
        transitionProperty: "opacity",
        transitionTimingFunction: "ease",
      },
    ],
    [desktopEdgePadding, desktopPlacement, isWebClosing, modalLayer],
  );

  const handleOverlayKeyDown = useCallback(
    (event: KeyboardInputEvent) => {
      if (event.key !== "Escape") return false;
      event.preventDefault();
      event.stopPropagation();
      onClose();
      return true;
    },
    [onClose],
  );
  const setOverlayScope = useOverlayRegistration({
    keys: ["Escape"],
    active: visible,
    layer: modalLayer,
    restoreFocusRef,
    onKeyDown: handleOverlayKeyDown,
  });

  useEffect(() => {
    if (!isWeb || isMobile) return;
    if (visible) {
      setShouldRenderWeb(true);
      setIsWebClosing(false);
      return;
    }
    if (!shouldRenderWeb) return;
    setIsWebClosing(true);
    const timeout = window.setTimeout(() => {
      setShouldRenderWeb(false);
      setIsWebClosing(false);
      onDismiss?.();
    }, WEB_EXIT_DURATION_MS);
    return () => window.clearTimeout(timeout);
  }, [visible, isMobile, onDismiss, shouldRenderWeb]);

  if (isMobile) {
    const PhoneSheet = compactFullScreen ? FullScreenCompactSheet : CompactSheet;
    return (
      <PhoneSheet
        sheetRef={sheetRef}
        layer={modalLayer}
        contextBridge={contextBridge}
        snapPoints={resolvedSnapPoints}
        onChange={handleSheetChange}
        onDismiss={handleDismiss}
        enableContentPanningGesture={enableContentPanningGesture}
        presentation={presentation}
      >
        <CompactSheetBody
          dialogRef={setOverlayScope}
          accessibilityLabel={dialogLabel}
          describedBy={describedBy}
          header={header}
          onClose={onClose}
          testID={testID}
          footer={footerView}
          isKeyboardVisible={isKeyboardVisible}
          onScroll={onScroll}
          scrollable={scrollable}
          bodyStyle={bodyStyle}
          contentStyle={contentStyle}
        >
          {children}
        </CompactSheetBody>
      </PhoneSheet>
    );
  }

  const desktopStaticStyle =
    desktopHeight == null ? styles.desktopStaticContent : styles.compactStaticContent;
  const cardInner = (
    <OverlayLayerProvider layer={modalLayer}>
      {header ? <SheetHeaderView header={header} onClose={onClose} /> : null}
      <View style={[scrollable ? styles.desktopScrollContainer : desktopStaticStyle, bodyStyle]}>
        {scrollable ? (
          <ScrollView
            testID={sheetPartTestID(testID, "scroll")}
            style={styles.desktopScroll}
            contentContainerStyle={SCROLL_CONTENT_GROW}
            keyboardShouldPersistTaps="handled"
            onScroll={onScroll}
            scrollEventThrottle={64}
            showsVerticalScrollIndicator
          >
            <SheetContent style={[styles.contentGrow, contentStyle]}>{children}</SheetContent>
          </ScrollView>
        ) : (
          <SheetContent style={[desktopStaticStyle, contentStyle]}>{children}</SheetContent>
        )}
      </View>
      {footerView}
      {header ? null : (
        <View style={styles.floatingClose}>
          <SheetHeaderIconButton
            icon={X}
            accessibilityLabel={t("common.actions.close")}
            onPress={onClose}
          />
        </View>
      )}
    </OverlayLayerProvider>
  );

  const desktopContent = (
    <View style={desktopOverlayStyle} testID={testID}>
      <Pressable
        accessibilityLabel={t("common.actions.dismiss")}
        style={ABSOLUTE_FILL_STYLE}
        onPress={onClose}
      />
      <View
        ref={setOverlayScope}
        style={desktopCardStyle}
        role="dialog"
        accessibilityLabel={dialogLabel}
        aria-describedby={describedBy}
        aria-modal
        // iOS reads aria-modal as nothing; this keeps VoiceOver inside the dialog.
        accessibilityViewIsModal
        tabIndex={-1}
      >
        {cardInner}
      </View>
    </View>
  );

  // On web, use portal to overlay root for consistent stacking with toasts
  if (isWeb && typeof document !== "undefined") {
    if (!shouldRenderWeb) return null;
    return createPortal(desktopContent, getOverlayRoot());
  }

  return (
    // Both native presentations share Gorhom's app-wide stack. Independent RN Modals
    // present from their React ancestor's controller, so a root-owned sibling dialog
    // cannot present while that controller already has a dialog open on iOS.
    <IsolatedBottomSheetModal
      ref={sheetRef}
      contextBridge={contextBridge}
      snapPoints={NATIVE_DIALOG_SNAP_POINTS}
      index={0}
      enableDynamicSizing={false}
      onChange={handleSheetChange}
      onDismiss={handleDismiss}
      handleComponent={null}
      backgroundStyle={styles.nativeDialogBackground}
      enablePanDownToClose={false}
      enableHandlePanningGesture={false}
      enableContentPanningGesture={false}
      keyboardBehavior="extend"
      keyboardBlurBehavior="restore"
      accessible={false}
      presentation={presentation}
    >
      <View style={styles.nativeDialogSurface}>{desktopContent}</View>
    </IsolatedBottomSheetModal>
  );
}
