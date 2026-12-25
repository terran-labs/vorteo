import { navigateMenuKeyboard } from "./keyboard-navigation";
import { useOverlayRegistration, type KeyboardInputEvent } from "@/keyboard";
import { Modal } from "@/components/ui/modal";
import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useState,
  type ReactElement,
  type RefObject,
} from "react";
import { createPortal } from "react-dom";
import { useTranslation } from "react-i18next";
import {
  Platform,
  Pressable,
  View,
  type PointerEvent,
  type StyleProp,
  type ViewStyle,
} from "react-native";
import { Keyframe, runOnJS } from "react-native-reanimated";
import { StyleSheet } from "react-native-unistyles";
import { FloatingScrollView, FloatingSurface } from "@/components/ui/floating";
import { isNative, isWeb } from "@/constants/platform";
import type { KeyboardFocusScope } from "@/keyboard/actions";
import { getOverlayRoot, OverlayLayerProvider, useOverlayLayer } from "@/lib/overlay-root";
import {
  computePosition,
  EDGE_PADDING,
  getTransformOrigin,
  measureElement,
  type Alignment,
  type Placement,
  type Rect,
  type Size,
} from "../anchor";
import { useVisibleArea } from "../visible-area";

const SCROLL_CONTENT_STYLE = { flexGrow: 1 } as const;
const CONTENT_ENTERING_DURATION_MS = 150;

const contentEntering = new Keyframe({
  0: { opacity: 0, transform: [{ scale: 0.97 }] },
  100: { opacity: 1, transform: [{ scale: 1 }] },
}).duration(CONTENT_ENTERING_DURATION_MS);

/** `contentEntering` for the browser's own animation engine. Both default to linear easing. */
const WEB_CONTENT_ENTERING_KEYFRAMES: PropertyIndexedKeyframes = {
  opacity: [0, 1],
  transform: ["scale(0.97)", "scale(1)"],
};

/** Web plays the same keyframes itself; see `useWebContentEntering`. */
const nativeContentEntering = isWeb ? undefined : contentEntering;

const contentExiting = new Keyframe({
  0: { opacity: 1, transform: [{ scale: 1 }] },
  100: { opacity: 0, transform: [{ scale: 0.97 }] },
}).duration(100);

/**
 * On web the surface enters through the Web Animations API rather than Reanimated. Reanimated's
 * web path snapshots an element's rect when a custom keyframe ends and, when it cleans the keyframe
 * up 750ms after the start, writes that rect back as inline top/left/width/height. A surface that
 * moved or resized in between — content that grew once its data arrived — snapped back to the old
 * rect and stayed there, clipped or hanging past its anchor. A Web Animation leaves no inline style.
 */
function useWebContentEntering({
  placed,
  surfaceNativeID,
}: {
  placed: boolean;
  surfaceNativeID: string;
}): void {
  useLayoutEffect(() => {
    if (!isWeb || !placed || typeof document === "undefined") return undefined;
    // Reduced motion shows the placed surface at once. Reanimated follows the system setting on
    // native, but a Web Animation does not, so check it here. Nothing waits for the animation to
    // finish: focus and placement run on `placed`, so skipping it changes only the movement.
    if (prefersReducedMotion()) return undefined;
    const animation = document
      .getElementById(surfaceNativeID)
      ?.animate(WEB_CONTENT_ENTERING_KEYFRAMES, CONTENT_ENTERING_DURATION_MS);
    // Closing the surface turns `placed` false, and unmounting runs this cleanup too: either
    // cancels a running entrance, so it never finishes after the surface has gone. Moving an
    // open surface (content that grows) neither restarts nor cancels it.
    return () => animation?.cancel();
  }, [placed, surfaceNativeID]);
}

function prefersReducedMotion(): boolean {
  return window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ?? false;
}

/**
 * The floating surface's key across placement. Native remounts when the surface is placed, which
 * starts its entering animation from the final position. Web starts its own animation on
 * placement (`useWebContentEntering`) and keeps one surface: a new key there rebuilt every menu
 * item a second time before the first visible frame, so measuring and showing share one tree.
 */
function surfaceKey(placed: boolean): "placed" | "measuring" {
  return isWeb || placed ? "placed" : "measuring";
}

/**
 * Resolves where an anchored surface sits: measures the anchor, measures the content, and runs
 * the two through `computePosition`. Returns nulls until both measurements have landed, which is
 * why the surface renders off-screen at -9999 rather than at 0,0 on its first frame.
 *
 * No surface is taller or wider than the visible area: `heightLimit` and `widthLimit` are what is
 * left for it there, and content past the height scrolls.
 */
export function useAnchoredPosition({
  open,
  anchorRect,
  anchorRef,
  side,
  align,
  offset,
  maxHeight,
  keepAnchorClear = false,
}: {
  open: boolean;
  anchorRect: Rect | null;
  anchorRef: React.RefObject<View | null>;
  side: Placement;
  align: Alignment;
  offset: number;
  maxHeight?: number;
  keepAnchorClear?: boolean;
  revision?: string | number;
}) {
  const area = useVisibleArea();
  const widthLimit = Math.max(area.width - EDGE_PADDING * 2, 0);
  const heightLimit = Math.min(maxHeight ?? Infinity, Math.max(area.height - EDGE_PADDING * 2, 0));
  const [triggerRect, setTriggerRect] = useState<Rect | null>(null);
  const [contentSize, setContentSize] = useState<Size | null>(null);
  const [position, setPosition] = useState<{ x: number; y: number } | null>(null);
  const [actualPlacement, setActualPlacement] = useState<Placement>(side);

  const visibleContentSize = useMemo(() => {
    if (!contentSize) return null;
    return {
      width: Math.min(contentSize.width, widthLimit),
      height: Math.min(contentSize.height, heightLimit),
    };
  }, [contentSize, widthLimit, heightLimit]);

  useEffect(() => {
    if (!open) {
      setTriggerRect(null);
      setContentSize(null);
      setPosition(null);
      return undefined;
    }

    if (anchorRect) {
      setTriggerRect(anchorRect);
      return undefined;
    }

    if (!anchorRef.current) {
      setTriggerRect(null);
      return undefined;
    }

    let cancelled = false;

    // The app draws edge-to-edge, so measureInWindow and the full-screen Modal share one
    // coordinate space that starts at the screen top; no status bar offset applies.
    void measureElement(anchorRef.current).then((rect) => {
      if (cancelled) return undefined;
      setTriggerRect(rect);
      return undefined;
    });

    return () => {
      cancelled = true;
    };
    // The page can move under the menu when the area changes, as when the keyboard opens.
  }, [anchorRect, anchorRef, open, area]);

  useEffect(() => {
    if (!triggerRect || !visibleContentSize) return;

    const result = computePosition({
      triggerRect,
      contentSize: visibleContentSize,
      displayArea: area,
      placement: side,
      alignment: align,
      offset,
      flipHorizontal: keepAnchorClear,
      keepTriggerClear: keepAnchorClear,
    });

    setPosition({ x: result.x, y: result.y });
    setActualPlacement(result.actualPlacement);
  }, [triggerRect, visibleContentSize, side, align, offset, area, keepAnchorClear]);

  const onContentLayout = useCallback(
    (event: { nativeEvent: { layout: { width: number; height: number } } }) => {
      const { width, height } = event.nativeEvent.layout;
      setContentSize((current) => {
        if (current && current.width === width && current.height === height) return current;
        return { width, height };
      });
    },
    [],
  );

  return {
    position,
    actualPlacement,
    contentSize,
    area,
    widthLimit,
    heightLimit,
    onContentLayout,
  };
}

export interface AnchoredSurfaceProps {
  revision?: string | number;
  open: boolean;
  onClose: () => void;
  onExited?: () => void;
  anchorRect: Rect | null;
  anchorRef: React.RefObject<View | null>;
  side?: Placement;
  align?: Alignment;
  offset?: number;
  /**
   * For a submenu: open on the side of the row that has room, and never over the row while there
   * is room anywhere else.
   */
  keepAnchorClear?: boolean;
  /** The side the surface took once placed. */
  onPlaced?: (placement: Placement) => void;
  width?: number;
  minWidth?: number;
  maxWidth?: number;
  maxHeight?: number;
  fullWidth?: boolean;
  horizontalPadding?: number;
  /** A submenu sits inside its parent's overlay and must not paint a second backdrop. */
  backdrop?: boolean;
  /**
   * Hover tracking for the whole surface, border included, per docs/hover.md: pointer events,
   * never a Pressable. A pointer resting on a border that did not count would close the submenu,
   * uncover the row, and open it again, over and over. Web-only by nature, which is all a flyout
   * needs.
   */
  onPointerEnter?: (event: PointerEvent) => void;
  onPointerLeave?: (event: PointerEvent) => void;
  testID?: string;
  keyboardFocusScope?: KeyboardFocusScope;
  children: ReactElement;
}

/**
 * One floating menu surface, positioned against an anchor. The root menu renders one of these
 * against its trigger; every open submenu renders another against the row that opened it.
 */
export function AnchoredSurface({
  open,
  onClose,
  onExited,
  anchorRect,
  anchorRef,
  side = "bottom",
  align = "start",
  offset = 4,
  keepAnchorClear,
  onPlaced,
  width,
  minWidth = 180,
  maxWidth,
  maxHeight,
  fullWidth = false,
  horizontalPadding = 16,
  backdrop = true,
  onPointerEnter,
  onPointerLeave,
  testID,
  revision,
  keyboardFocusScope,
  children,
}: AnchoredSurfaceProps): ReactElement | null {
  const { t } = useTranslation();
  const surfaceNativeID = useId();
  const { position, actualPlacement, contentSize, area, widthLimit, heightLimit, onContentLayout } =
    useAnchoredPosition({
      open,
      anchorRect,
      anchorRef,
      side,
      align,
      offset,
      maxHeight,
      keepAnchorClear,
    });

  useReleaseFixedMenuHeight({
    contentSize,
    enabled: open,
    surfaceNativeID,
    revision,
  });

  // The surface is placed once both measurements land. Until then it sits off-screen so it can
  // be measured, and it must not animate: an entering animation that ran there would be over
  // before anyone saw the menu. See `surfaceKey` for why native remounts on placement and web
  // does not.
  const placed = position !== null;

  useWebContentEntering({ placed, surfaceNativeID });

  useEffect(() => {
    if (placed) onPlaced?.(actualPlacement);
  }, [placed, actualPlacement, onPlaced]);

  useEffect(() => {
    if (!isWeb || !open || !placed || typeof document === "undefined") return undefined;
    const frame = requestAnimationFrame(() => {
      // Focus the menu surface rather than the first item so opening with a pointer
      // does not leave the top row highlighted; ArrowDown still steps to the first item.
      document.getElementById(surfaceNativeID)?.focus({ preventScroll: true });
    });
    return () => cancelAnimationFrame(frame);
  }, [open, placed, surfaceNativeID]);

  // The keyboard shrinks the menu around the field that opened it, or around a focused row.
  useEffect(() => {
    if (!isWeb || !placed || typeof document === "undefined") return;
    const surface = document.getElementById(surfaceNativeID);
    const focused = document.activeElement;
    if (focused && focused !== surface && surface?.contains(focused)) {
      focused.scrollIntoView({ block: "nearest" });
    }
  }, [heightLimit, placed, surfaceNativeID]);

  const frameStyle = useMemo<StyleProp<ViewStyle>>(() => {
    const resolvedWidthStyle: ViewStyle = fullWidth
      ? { width: area.width - horizontalPadding * 2 }
      : {
          ...(typeof width === "number" ? { width: Math.min(width, widthLimit) } : null),
          ...(typeof minWidth === "number" ? { minWidth: Math.min(minWidth, widthLimit) } : null),
          maxWidth: Math.min(maxWidth ?? widthLimit, widthLimit),
        };
    return [
      resolvedWidthStyle,
      {
        position: "absolute" as const,
        top: position?.y ?? -9999,
        left: fullWidth ? area.x + horizontalPadding : (position?.x ?? -9999),
        transformOrigin: getTransformOrigin(actualPlacement, align),
      },
    ];
  }, [
    area.x,
    area.width,
    widthLimit,
    fullWidth,
    horizontalPadding,
    width,
    minWidth,
    maxWidth,
    position?.x,
    position?.y,
    actualPlacement,
    align,
  ]);

  const scrollViewportStyle = useMemo(() => ({ maxHeight: heightLimit }), [heightLimit]);
  const surfaceDataSet = useMemo(
    () => ({
      menuSurface: "true",
      ...(keyboardFocusScope ? { keyboardScope: keyboardFocusScope } : null),
    }),
    [keyboardFocusScope],
  );

  if (!open) return null;

  const measured = (
    <View collapsable={false} onLayout={onContentLayout}>
      {children}
    </View>
  );

  return (
    <>
      {backdrop ? (
        <Pressable
          {...{ onContextMenu: onClose }}
          accessibilityRole="button"
          accessibilityLabel={t("menu.backdrop")}
          style={styles.backdrop}
          onPress={onClose}
          testID={testID ? `${testID}-backdrop` : undefined}
        />
      ) : null}
      <FloatingSurface
        key={surfaceKey(placed)}
        collapsable={false}
        tabIndex={-1}
        nativeID={surfaceNativeID}
        testID={testID}
        dataSet={surfaceDataSet}
        onPointerEnter={onPointerEnter}
        onPointerLeave={onPointerLeave}
        style={styles.content}
        frameStyle={frameStyle}
        entering={placed ? nativeContentEntering : undefined}
        exiting={
          !placed || isWeb || !onExited
            ? undefined
            : contentExiting.withCallback((finished) => {
                "worklet";
                if (finished) {
                  runOnJS(onExited)();
                }
              })
        }
      >
        <FloatingScrollView
          bounces={false}
          // On web the faded edge says there is more; native has no fade, so its indicator does.
          showsVerticalScrollIndicator={isNative}
          keyboardShouldPersistTaps="handled"
          style={scrollViewportStyle}
          contentContainerStyle={SCROLL_CONTENT_STYLE}
        >
          {measured}
        </FloatingScrollView>
      </FloatingSurface>
    </>
  );
}

/**
 * The full-screen layer every floating menu surface lives in: a web portal into the overlay
 * root, or a transparent Modal on native. Submenus render inside their parent's layer rather
 * than opening another one, so there is exactly one Modal per menu no matter how deep it goes.
 */
export function MenuOverlay({
  visible,
  onClose,
  restoreFocusRef,
  children,
}: {
  visible: boolean;
  onClose: () => void;
  restoreFocusRef?: RefObject<View | null>;
  children: ReactElement | null;
}): ReactElement | null {
  const floatingLayer = useOverlayLayer("floating");

  const handleOverlayKeyDown = useCallback(
    (event: KeyboardInputEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        onClose();
        return true;
      }

      return navigateMenuKeyboard(event);
    },
    [onClose],
  );
  const setOverlayScope = useOverlayRegistration({
    keys: ["Escape"],
    active: visible,
    layer: floatingLayer,
    onKeyDown: handleOverlayKeyDown,
    restoreFocusRef,
  });

  if (!visible) return null;

  const overlay = (
    <OverlayLayerProvider layer={floatingLayer}>
      <View
        {...{
          onContextMenu: (event: { preventDefault?: () => void }) => event.preventDefault?.(),
        }}
        ref={setOverlayScope}
        collapsable={false}
        style={[
          styles.overlay,
          isWeb ? styles.overlayWeb : null,
          isWeb ? { zIndex: floatingLayer } : null,
        ]}
      >
        {children}
      </View>
    </OverlayLayerProvider>
  );

  if (isWeb && typeof document !== "undefined") {
    return createPortal(overlay, getOverlayRoot());
  }

  return (
    <Modal
      visible={visible}
      transparent
      animationType="none"
      statusBarTranslucent={Platform.OS === "android"}
      onRequestClose={onClose}
    >
      {overlay}
    </Modal>
  );
}

const styles = StyleSheet.create((theme) => ({
  overlay: {
    flex: 1,
  },
  overlayWeb: {
    ...StyleSheet.absoluteFill,
    pointerEvents: "auto" as const,
  },
  backdrop: {
    position: "absolute",
    top: 0,
    right: 0,
    bottom: 0,
    left: 0,
  },
  content: {
    backgroundColor: theme.colors.menuBackground,
    borderWidth: 1,
    borderColor: theme.colors.popoverBorder,
    borderRadius: theme.borderRadius.lg,
    overflow: "hidden",
    ...theme.shadow.md,
  },
}));

function useReleaseFixedMenuHeight({
  contentSize,
  enabled,
  surfaceNativeID,
  revision,
}: {
  contentSize: Size | null;
  enabled: boolean;
  surfaceNativeID: string;
  revision?: string | number;
}): void {
  useEffect(() => {
    if (!enabled) return undefined;

    const release = () => {
      releaseFixedMenuHeight(surfaceNativeID);
      if (typeof requestAnimationFrame === "function") {
        requestAnimationFrame(() => releaseFixedMenuHeight(surfaceNativeID));
      }
    };
    const timers: ReturnType<typeof setTimeout>[] = [
      setTimeout(release, CONTENT_ENTERING_DURATION_MS),
    ];

    if (contentSize) {
      timers.push(setTimeout(release, 0));
    }

    return () => {
      for (const timer of timers) clearTimeout(timer);
    };
  }, [contentSize, enabled, surfaceNativeID, revision]);
}

function releaseFixedMenuHeight(surfaceNativeID: string): void {
  if (!isWeb) return;
  document.getElementById(surfaceNativeID)?.style.removeProperty("height");
}
