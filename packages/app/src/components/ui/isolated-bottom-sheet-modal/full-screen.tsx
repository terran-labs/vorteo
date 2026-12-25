import type { BottomSheetBackgroundProps, BottomSheetModalProps } from "@gorhom/bottom-sheet";
import { useEffect, useMemo, useRef, type ReactNode } from "react";
import { View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { StyleSheet } from "react-native-unistyles";
import { coverShellTopChrome, type ShellCoverSurface } from "@/appearance/apply-shell";
import { isWeb } from "@/constants/platform";

/**
 * One height, no handle and nothing to drag: a full-screen sheet closes from its Close button,
 * Escape or Android Back.
 */
export const FULL_SCREEN_SHEET_PROPS = {
  index: 0,
  snapPoints: ["100%"],
  enableDynamicSizing: false,
  handleComponent: null,
  enablePanDownToClose: false,
  enableHandlePanningGesture: false,
  enableContentPanningGesture: false,
} satisfies Partial<BottomSheetModalProps>;

/** The caller's `backgroundStyle` keeps its color; the corners meet the screen's edges. */
export function FullScreenSheetBackground({ style }: BottomSheetBackgroundProps) {
  return <View pointerEvents="none" style={[styles.surface, style, styles.squareCorners]} />;
}

/** Keeps a revealed form above what floats over the end of its list, such as the Questions pager. */
const FORM_CLEARANCE = "64px";

/**
 * On the web the keyboard shortens the sheet after the browser has already scrolled to the focused
 * field, which can leave that field below the new edge. Bring it back, with the buttons that send
 * it when its form is marked `data-keyboard-reveal`.
 */
function revealFocusedField(frame: HTMLElement): void {
  const field = document.activeElement;
  if (!(field instanceof HTMLElement) || !frame.contains(field)) return;
  if (!field.matches("input, textarea") && !field.isContentEditable) return;
  const form = field.closest<HTMLElement>("[data-keyboard-reveal]");
  if (form) {
    form.style.scrollMarginBottom = FORM_CLEARANCE;
    field.style.scrollMarginBottom = FORM_CLEARANCE;
    form.scrollIntoView({ block: "nearest" });
  }
  field.scrollIntoView({ block: "nearest" });
}

export interface FullScreenSheetFrame {
  /** The surface the sheet shows at its top edge, which the status bar takes too. */
  surface?: ShellCoverSurface;
  /** Also keeps the content clear of the home indicator, for content that does not do it itself. */
  padBottom?: boolean;
}

/**
 * Keeps a full-screen sheet's content clear of the notch and of a phone's side cutouts. Put the
 * `ref` and `style` on the view that fills the sheet; `enabled: false` leaves that view alone.
 */
export function useFullScreenSheetFrame({
  enabled,
  surface = "surface0",
  padBottom = false,
}: FullScreenSheetFrame & { enabled: boolean }) {
  const insets = useSafeAreaInsets();
  const ref = useRef<View>(null);
  const style = useMemo(
    () =>
      enabled
        ? {
            paddingTop: insets.top,
            paddingBottom: padBottom ? insets.bottom : 0,
            paddingLeft: insets.left,
            paddingRight: insets.right,
          }
        : null,
    [enabled, insets.bottom, insets.left, insets.right, insets.top, padBottom],
  );
  // The status bar region takes this sheet's surface while it covers the page's header.
  useEffect(() => (enabled ? coverShellTopChrome(surface) : undefined), [enabled, surface]);
  useEffect(() => {
    const frame = enabled && isWeb ? (ref.current as unknown as HTMLElement | null) : null;
    if (!frame || typeof ResizeObserver === "undefined") return;
    let height = frame.clientHeight;
    let tallest = height;
    const observer = new ResizeObserver(() => {
      const shortened = frame.clientHeight < height;
      height = frame.clientHeight;
      tallest = Math.max(tallest, height);
      if (shortened) revealFocusedField(frame);
    });
    // With the keyboard already up, moving to another form does not resize the sheet.
    const revealNextForm = (event: FocusEvent) => {
      if (height === tallest || !(event.target instanceof HTMLElement)) return;
      if (!event.target.closest("[data-keyboard-reveal]")) return;
      requestAnimationFrame(() => revealFocusedField(frame));
    };
    observer.observe(frame);
    frame.addEventListener("focusin", revealNextForm);
    return () => {
      observer.disconnect();
      frame.removeEventListener("focusin", revealNextForm);
    };
  }, [enabled]);
  return { ref, style };
}

export function FullScreenSheetInsets({
  children,
  ...frameOptions
}: FullScreenSheetFrame & { children: ReactNode }) {
  const frame = useFullScreenSheetFrame({ ...frameOptions, enabled: true });
  return (
    <View ref={frame.ref} style={[styles.frame, frame.style]}>
      {children}
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  frame: { flex: 1, minHeight: 0 },
  surface: { backgroundColor: theme.colors.surface0 },
  squareCorners: { borderRadius: 0, borderTopLeftRadius: 0, borderTopRightRadius: 0 },
}));
