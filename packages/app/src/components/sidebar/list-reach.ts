import { useCallback, useContext, useEffect, useRef, useState } from "react";
import type { LayoutChangeEvent, NativeScrollEvent, NativeSyntheticEvent } from "react-native";
import { create } from "zustand";
import { isWeb } from "@/constants/platform";
import { SidebarListHostedContext } from "./list-host";

const SCROLL_TOP_THRESHOLD_PX = 24;
const SCROLL_TOP_DURATION_MS = 220;

export interface SidebarScrollableTarget {
  getScrollableNode?: () => unknown;
  scrollTo?: (options: { y?: number; animated?: boolean }) => void;
  scrollToOffset?: (params: { offset: number; animated?: boolean }) => void;
}

interface SidebarScrollTopState {
  scrolled: boolean;
  scrollToTop: (() => void) | null;
  /** True once the list has scrolled past its top block of page rows, global sections and Threads heading. */
  pastTopBlock: boolean;
  setScrolled: (scrolled: boolean) => void;
  setScrollToTop: (fn: (() => void) | null) => void;
}

// Kept outside the store so a scroll event only notifies subscribers when the answer changes.
const topBlock = { end: 0, offset: 0 };

function syncPastTopBlock(): void {
  const pastTopBlock = topBlock.end > 0 && topBlock.offset >= topBlock.end;
  if (useSidebarScrollTop.getState().pastTopBlock !== pastTopBlock) {
    useSidebarScrollTop.setState({ pastTopBlock });
  }
}

/** Reports where the scrolling top block ends, in the list's content coordinates; 0 clears it. */
export function reportSidebarTopBlockEnd(end: number): void {
  topBlock.end = Math.max(0, end);
  syncPastTopBlock();
}

/** Reads the top block's live layout boundary from a cached DOM node (used on mount and resize). */
export function syncSidebarTopBlockFromElement(panel: HTMLElement | null): void {
  if (!panel || !panel.isConnected) return;
  topBlock.end = Math.max(0, panel.offsetTop + panel.offsetHeight);
  syncPastTopBlock();
}

/** Fast scroll-offset update without any DOM measurement; falls back to measuring only if end was 0. */
export function reportSidebarScrollOffsetFromNode(
  scroller: HTMLElement,
  panel: HTMLElement | null,
): void {
  if (topBlock.end === 0 && panel?.isConnected) {
    topBlock.end = Math.max(0, panel.offsetTop + panel.offsetHeight);
  }
  topBlock.offset = scroller.scrollTop;
  syncPastTopBlock();
}

function reportSidebarScrollOffset(offset: number): void {
  topBlock.offset = offset;
  syncPastTopBlock();
}

/**
 * Tracks whether the active sidebar list is scrolled down and exposes a smooth, rapid scroll-to-top
 * handler for the pinned icon row and, where that row is absent, the toolbar's double-caret button.
 */
export const useSidebarScrollTop = create<SidebarScrollTopState>((set) => ({
  scrolled: false,
  scrollToTop: null,
  pastTopBlock: false,
  setScrolled: (scrolled) => set((state) => (state.scrolled === scrolled ? state : { scrolled })),
  setScrollToTop: (scrollToTop) =>
    set((state) => (state.scrollToTop === scrollToTop ? state : { scrollToTop })),
}));

function prefersReducedMotion(): boolean {
  return (
    typeof window !== "undefined" &&
    typeof window.matchMedia === "function" &&
    window.matchMedia("(prefers-reduced-motion: reduce)").matches
  );
}

/**
 * Smoothly and rapidly (~220ms ease-out) scrolls a web container to `end`, until the owner scrolls
 * or presses. Returns the cancel.
 */
export function animateElementScroll(
  node: HTMLElement,
  end: number,
  onComplete?: () => void,
): () => void {
  const start = node.scrollTop;
  if (start === end || prefersReducedMotion() || typeof requestAnimationFrame !== "function") {
    node.scrollTop = end;
    onComplete?.();
    return () => {};
  }
  let frameId: number | null = null;
  let cancelled = false;
  const startTime = typeof performance !== "undefined" ? performance.now() : Date.now();
  const detachListeners = () => {
    node.removeEventListener("wheel", cancel);
    node.removeEventListener("touchstart", cancel);
    node.removeEventListener("pointerdown", cancel);
  };
  const cancel = () => {
    if (cancelled) return;
    cancelled = true;
    if (frameId !== null && typeof cancelAnimationFrame === "function") {
      cancelAnimationFrame(frameId);
      frameId = null;
    }
    detachListeners();
  };
  node.addEventListener("wheel", cancel, { passive: true, once: true });
  node.addEventListener("touchstart", cancel, { passive: true, once: true });
  node.addEventListener("pointerdown", cancel, { passive: true, once: true });

  const step = (now: number) => {
    if (cancelled) return;
    const elapsed = Math.max(0, now - startTime);
    const progress = Math.min(1, elapsed / SCROLL_TOP_DURATION_MS);
    const eased = 1 - (1 - progress) ** 3;
    node.scrollTop = progress >= 1 ? end : Math.round(start + (end - start) * eased);
    if (progress < 1) {
      frameId = requestAnimationFrame(step);
    } else {
      frameId = null;
      detachListeners();
      onComplete?.();
    }
  };
  frameId = requestAnimationFrame(step);
  return cancel;
}

/** Connects a sidebar ScrollView / FlatList to the sidebar's scroll-to-top controls. */
export function useSidebarScrollTopController(
  forwardOnScroll?: (event: NativeSyntheticEvent<NativeScrollEvent>) => void,
  requested = true,
): {
  setScrollRef: (instance: unknown) => void;
  onScroll: (event: NativeSyntheticEvent<NativeScrollEvent>) => void;
} {
  const hosted = useContext(SidebarListHostedContext);
  const enabled = requested && !hosted;
  const setScrolled = useSidebarScrollTop((state) => state.setScrolled);
  const setScrollToTop = useSidebarScrollTop((state) => state.setScrollToTop);
  const targetRef = useRef<SidebarScrollableTarget | null>(null);
  const cancelAnimRef = useRef<(() => void) | null>(null);

  const setScrollRef = useCallback((instance: unknown) => {
    targetRef.current = (instance as SidebarScrollableTarget | null) ?? null;
  }, []);

  const onScroll = useCallback(
    (event: NativeSyntheticEvent<NativeScrollEvent>) => {
      if (enabled) {
        setScrolled(event.nativeEvent.contentOffset.y > SCROLL_TOP_THRESHOLD_PX);
        reportSidebarScrollOffset(event.nativeEvent.contentOffset.y);
      }
      forwardOnScroll?.(event);
    },
    [enabled, forwardOnScroll, setScrolled],
  );

  const scrollToTop = useCallback(() => {
    cancelAnimRef.current?.();
    cancelAnimRef.current = null;
    const target = targetRef.current;
    if (!target) return;
    if (isWeb && typeof HTMLElement !== "undefined") {
      const node = target.getScrollableNode?.();
      if (node instanceof HTMLElement) {
        cancelAnimRef.current = animateElementScroll(node, 0, () => {
          cancelAnimRef.current = null;
          setScrolled(false);
          reportSidebarScrollOffset(0);
        });
        return;
      }
    }
    if (typeof target.scrollTo === "function") {
      target.scrollTo({ y: 0, animated: true });
      setScrolled(false);
    } else if (typeof target.scrollToOffset === "function") {
      target.scrollToOffset({ offset: 0, animated: true });
      setScrolled(false);
    }
  }, [setScrolled]);

  useEffect(() => {
    if (!enabled) return;
    setScrollToTop(scrollToTop);
    return () => {
      cancelAnimRef.current?.();
      cancelAnimRef.current = null;
      if (useSidebarScrollTop.getState().scrollToTop === scrollToTop) {
        useSidebarScrollTop.setState({ scrolled: false, scrollToTop: null });
        reportSidebarScrollOffset(0);
      }
    };
  }, [enabled, scrollToTop, setScrollToTop]);

  return { setScrollRef, onScroll };
}

/**
 * Whether the sidebar's scrolling list overflows its viewport and scrolls underneath the footer
 * block. A horizontal cut line is drawn at the top of the footer block only when true.
 */
export const useSidebarListReach = create<{
  reaches: boolean;
  setReaches: (reaches: boolean) => void;
}>((set) => ({
  reaches: false,
  setReaches: (reaches) => set((state) => (state.reaches === reaches ? state : { reaches })),
}));

/** Layout and content-size handlers for the sidebar list's scroll view. */
export function useSidebarListReachReporter(forward?: (width: number, height: number) => void): {
  onLayout: (event: LayoutChangeEvent) => void;
  onContentSizeChange: (width: number, height: number) => void;
} {
  const hosted = useContext(SidebarListHostedContext);
  const setReaches = useSidebarListReach((state) => state.setReaches);
  const sizes = useRef({ viewport: 0, content: 0 });
  const update = useCallback(() => {
    const { viewport, content } = sizes.current;
    // Draw the cut line only when the list genuinely overflows and scrolls underneath the footer.
    if (!hosted) setReaches(viewport > 0 && content > viewport + 1);
  }, [hosted, setReaches]);
  const onLayout = useCallback(
    (event: LayoutChangeEvent) => {
      sizes.current.viewport = event.nativeEvent.layout.height;
      update();
    },
    [update],
  );
  const onContentSizeChange = useCallback(
    (width: number, height: number) => {
      sizes.current.content = height;
      update();
      forward?.(width, height);
    },
    [forward, update],
  );
  useEffect(() => {
    if (hosted) return;
    return () => setReaches(false);
  }, [hosted, setReaches]);
  return { onLayout, onContentSizeChange };
}

/** Local scroll-overflow tracker for an independent sidebar scroll region (such as Settings). */
export function useScrollOverflow(): {
  overflows: boolean;
  onLayout: (event: LayoutChangeEvent) => void;
  onContentSizeChange: (width: number, height: number) => void;
} {
  const [overflows, setOverflows] = useState(false);
  const sizes = useRef({ viewport: 0, content: 0 });
  const update = useCallback(() => {
    const { viewport, content } = sizes.current;
    setOverflows(viewport > 0 && content > viewport + 1);
  }, []);
  const onLayout = useCallback(
    (event: LayoutChangeEvent) => {
      sizes.current.viewport = event.nativeEvent.layout.height;
      update();
    },
    [update],
  );
  const onContentSizeChange = useCallback(
    (_width: number, height: number) => {
      sizes.current.content = height;
      update();
    },
    [update],
  );
  return { overflows, onLayout, onContentSizeChange };
}
