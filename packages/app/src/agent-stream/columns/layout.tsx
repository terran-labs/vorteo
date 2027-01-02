import { useIsCompactFormFactor } from "@/constants/layout";
import {
  useCallback,
  useId,
  useLayoutEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
  type ReactNode,
} from "react";
import {
  OWN_WHEEL_DATASET,
  StreamColumnWidthContext,
  StreamContentLeftContext,
  StreamRegionContext,
} from "./column-width";
import { Text, View, type LayoutChangeEvent } from "react-native";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import { SPACING } from "@/styles/theme";
import Svg, { Defs, LinearGradient, Rect, Stop } from "react-native-svg";
import { inlineUnistylesStyle } from "@/styles/unistyles-inline-style";
import { isNative, isWeb } from "@/constants/platform";
import { CardColumn } from "./card-column";
import { persistAppSettings, useSettings } from "@/hooks/use-settings";
import type { Theme } from "@/styles/theme";
import { FLOATING_PANEL_INSET, floatingPanelStyles } from "@/styles/floating-panel";
import { ColumnResizeHandle } from "./resize-handle";
import { useFullscreenSlotFrame } from "@/composer/dock";
import { useComposerEditingSession, useComposerFullscreen } from "@/composer/editing-session";
import {
  COLUMN_BREAKPOINT,
  COLUMN_FADE_HEIGHT,
  COLUMN_GAP,
  COLUMN_MARGIN,
  resolveColumnWidths,
  resolveTextOffset,
  resolveTranscriptContentLeft,
  resolveStandaloneTextWidth,
  type ColumnWidths,
} from "./geometry";

export { StreamColumnWidthContext, useStreamColumnWidthStyle } from "./column-width";

interface ColumnLayoutState {
  containerWidth: number;
  draft: Partial<ColumnWidths>;
  saveError: boolean;
}
type ColumnLayoutAction =
  | { type: "measure"; width: number; height: number }
  | { type: "preview" | "saved"; column: keyof ColumnWidths; width: number }
  | { type: "saveFailed" };
const initialLayout: ColumnLayoutState = {
  containerWidth: 0,
  draft: {},
  saveError: false,
};
function columnLayoutReducer(
  state: ColumnLayoutState,
  action: ColumnLayoutAction,
): ColumnLayoutState {
  switch (action.type) {
    case "measure":
      // Retained panes report zero while hidden. Keep their last visible layout.
      if (action.width <= 0 || action.height <= 0 || action.width === state.containerWidth)
        return state;
      return { ...state, containerWidth: action.width };
    case "preview":
      return {
        ...state,
        saveError: false,
        draft: { ...state.draft, [action.column]: action.width },
      };
    case "saved":
      if (state.draft[action.column] !== action.width) return state;
      return {
        ...state,
        draft: { ...state.draft, [action.column]: undefined },
      };
    case "saveFailed":
      return { ...state, saveError: true };
  }
}

export function useStreamColumns(
  cards: { showTaskCards?: boolean; trailingCards?: ReactNode; externalCards?: boolean },
  defaultTextWidth: number,
) {
  const compact = useIsCompactFormFactor();
  const enabled = !!cards.showTaskCards || !!cards.trailingCards;
  const standaloneText = !!cards.externalCards;
  const savedText = useSettings((settings) => settings.threadTextWidth);
  const savedCards = useSettings((settings) => settings.threadCardsWidth);
  const [{ containerWidth, draft, saveError }, dispatch] = useReducer(
    columnLayoutReducer,
    initialLayout,
  );
  const measure = useCallback(({ width, height }: { width: number; height: number }) => {
    dispatch({ type: "measure", width, height });
  }, []);
  const widths = useMemo(
    () =>
      standaloneText
        ? {
            text: resolveStandaloneTextWidth(
              containerWidth,
              draft.text ?? savedText ?? defaultTextWidth,
            ),
            cards: 0,
          }
        : resolveColumnWidths(containerWidth, {
            text: draft.text ?? savedText ?? defaultTextWidth,
            cards: draft.cards ?? savedCards,
          }),
    [containerWidth, defaultTextWidth, draft, savedCards, savedText, standaloneText],
  );
  const onPreview = useCallback((column: keyof ColumnWidths, width: number) => {
    dispatch({ type: "preview", column, width });
  }, []);
  const onCommit = useCallback((column: keyof ColumnWidths, width: number) => {
    const updates = column === "text" ? { threadTextWidth: width } : { threadCardsWidth: width };
    dispatch({ type: "preview", column, width });
    void persistAppSettings(updates)
      .then(() => dispatch({ type: "saved", column, width }))
      .catch(() => dispatch({ type: "saveFailed" }));
  }, []);
  const split = enabled && containerWidth >= COLUMN_BREAKPOINT;
  return {
    split,
    standaloneText,
    sizedText: !compact && (split || (standaloneText && containerWidth >= 320 + COLUMN_MARGIN * 2)),
    saveError,
    contentMaxWidth: split || standaloneText ? widths.text : defaultTextWidth,
    containerWidth,
    widths,
    measure,
    onPreview,
    onCommit,
  };
}

export function StreamColumns({
  layout,
  outline,
  composer,
  children,
}: {
  layout: ReturnType<typeof useStreamColumns>;
  outline: ReactNode;
  composer?: ReactNode;
  children: [ReactNode, ReactNode];
}) {
  const { split, sizedText, widths, measure } = layout;
  const textOffset = layout.standaloneText
    ? Math.max(0, (layout.containerWidth - widths.text) / 2)
    : resolveTextOffset(layout.containerWidth, widths);
  const textStyle = useMemo(
    () => [
      styles.text,
      sizedText && inlineUnistylesStyle({ width: widths.text, marginLeft: textOffset }),
    ],
    [sizedText, widths.text, textOffset],
  );
  const composerStyle = useMemo(
    () => [
      styles.composer,
      sizedText && inlineUnistylesStyle({ width: widths.text, marginLeft: textOffset }),
    ],
    [sizedText, widths.text, textOffset],
  );
  const cardsStyle = useMemo(
    () => [
      floatingPanelStyles.surface,
      styles.cards,
      inlineUnistylesStyle({ width: widths.cards }),
    ],
    [widths.cards],
  );
  const columnWidth = sizedText ? widths.text : undefined;
  // Mirrors the stream list's and rows' horizontal padding in the agent stream stylesheet. The
  // list pads wider below the md breakpoint; its narrower md inset never overstates the margin.
  const contentLeft = resolveTranscriptContentLeft({
    columnLeft: sizedText ? textOffset : 0,
    // Without split columns the transcript region spans the whole root.
    columnWidth: sizedText ? widths.text : layout.containerWidth,
    rowMaxWidth: layout.contentMaxWidth,
    listInset: SPACING[2],
    rowInset: SPACING[2],
  });
  // The chat composer lives in this column, not in the dock's composer slot, so fullscreen
  // editing takes the dock's fixed frame here: the visible part of the thread surface.
  const fullscreen = useComposerFullscreen(useComposerEditingSession("chat"));
  const rootRef = useRef<View>(null);
  const [rootSize, setRootSize] = useState<{ width: number; height: number }>();
  // On web, `onLayout` comes after the first paint, which would show every message at the full
  // width and then move it into its column.
  useLayoutEffect(() => {
    if (!isWeb) return;
    const root = rootRef.current as unknown as HTMLElement | null;
    if (root) measure({ width: root.offsetWidth, height: root.offsetHeight });
  }, [measure]);
  const handleRootLayout = useCallback(
    (event: LayoutChangeEvent) => {
      measure(event.nativeEvent.layout);
      const { width, height } = event.nativeEvent.layout;
      if (height > 0) setRootSize({ width, height });
    },
    [measure],
  );
  // Re-measured after layout, so a resize that moves the surface also moves the frame.
  const fullscreenFrame = useFullscreenSlotFrame(
    Boolean(composer) && fullscreen,
    rootRef,
    rootSize,
  );
  const composerSlotStyle =
    composer && fullscreen ? [styles.fullscreenComposer, fullscreenFrame] : composerStyle;
  return (
    <View
      ref={rootRef}
      style={[styles.root, split && styles.split]}
      onLayout={handleRootLayout}
      testID="thread-content-region"
    >
      {layout.saveError ? (
        <Text accessibilityRole="alert" style={styles.saveError}>
          Could not save column widths. Drag a handle to retry.
        </Text>
      ) : null}
      <View style={styles.left} testID="thread-text-region">
        <StreamColumnWidthContext.Provider value={columnWidth}>
          <View
            style={[styles.transcript, sizedText && styles.leftSplit]}
            testID="thread-transcript-region"
          >
            <View style={textStyle} testID="thread-text-column">
              <StreamRegionContext.Provider value={rootRef}>
                {children[0]}
              </StreamRegionContext.Provider>
              {sizedText ? (
                <ColumnResizeHandle column="text" {...layout} hasComposer={Boolean(composer)} />
              ) : null}
            </View>
            <StreamContentLeftContext.Provider value={contentLeft}>
              {outline}
            </StreamContentLeftContext.Provider>
            {split && isNative ? <ColumnFade /> : null}
          </View>
          {composer ? (
            <View style={composerSlotStyle} dataSet={OWN_WHEEL_DATASET}>
              {composer}
            </View>
          ) : null}
        </StreamColumnWidthContext.Provider>
      </View>
      {split ? (
        <View style={cardsStyle} dataSet={OWN_WHEEL_DATASET} testID="thread-cards-column">
          <CardColumn>{children[1]}</CardColumn>
          <ColumnResizeHandle column="cards" {...layout} />
        </View>
      ) : null}
    </View>
  );
}

function FadeSvg({ color }: { color: string }) {
  const id = `column-fade-${useId().replace(/[^a-zA-Z0-9_-]/g, "")}`;
  return (
    <Svg width="100%" height="100%" preserveAspectRatio="none">
      <Defs>
        <LinearGradient id={id} x1="0%" y1="0%" x2="0%" y2="100%">
          <Stop offset="0%" stopColor={color} stopOpacity={0} />
          <Stop offset="100%" stopColor={color} stopOpacity={1} />
        </LinearGradient>
      </Defs>
      <Rect width="100%" height="100%" fill={`url(#${id})`} />
    </Svg>
  );
}
const ThemedFadeSvg = withUnistyles(FadeSvg);
const fadeColor = (theme: Theme) => ({ color: theme.colors.surface0 });
function ColumnFade() {
  return (
    <View style={styles.fade} pointerEvents="none" testID="thread-column-fade">
      <ThemedFadeSvg uniProps={fadeColor} />
    </View>
  );
}
const styles = StyleSheet.create((theme) => ({
  // Fixed, not absolute, for the reason in the dock: touch pans must reach the visual viewport.
  // React Native Web renders `fixed`; React Native's style type omits it.
  fullscreenComposer: { position: "fixed" as "absolute", zIndex: 1 },
  saveError: {
    position: "absolute",
    top: 0,
    left: COLUMN_MARGIN,
    zIndex: 20,
    color: theme.colors.foreground,
    backgroundColor: theme.colors.surface1,
    padding: theme.spacing[2],
  },
  root: {
    flex: 1,
    minHeight: 0,
    flexDirection: "row",
    backgroundColor: theme.colors.surface0,
  },
  split: { paddingRight: FLOATING_PANEL_INSET, gap: COLUMN_GAP },
  left: { flex: 1, minWidth: 0, alignItems: "center" },
  leftSplit: { alignItems: "flex-start" },
  text: { flex: 1, width: "100%", minHeight: 0 },
  transcript: { flex: 1, minHeight: 0, width: "100%", alignItems: "center" },
  composer: { width: "100%", flexShrink: 1, alignSelf: "flex-start" },
  cards: {
    flexShrink: 0,
    minHeight: 0,
    marginVertical: FLOATING_PANEL_INSET,
    padding: FLOATING_PANEL_INSET,
  },
  fade: {
    position: "absolute",
    left: 0,
    right: 0,
    bottom: 0,
    height: COLUMN_FADE_HEIGHT,
  },
}));
