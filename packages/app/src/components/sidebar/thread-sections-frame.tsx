import {
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  type ReactElement,
  type ReactNode,
} from "react";
import { View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { ScrollView } from "@/components/ui/scroll-view";
import { isWeb } from "@/constants/platform";
import { useThreadReveal } from "@/folders-view/state/reveal-on-open";
import { FOLDER_LIST_SCROLL_ID } from "@/folders-view/state/row-position";
import { SidebarListHostedContext } from "./list-host";
import {
  animateElementScroll,
  useSidebarListReachReporter,
  useSidebarScrollTop,
  useSidebarScrollTopController,
} from "./list-reach";
import {
  FoldedAllThreadsHeading,
  THREAD_SECTION_HEADINGS_ID,
  useHasThreadSections,
  useOpenThreadSection,
} from "./thread-sections";
import { useShowOpenRow } from "./use-show-open-row";

/** How far the list must scroll for the section headings to stand at its top. */
function headingsOffset(node: HTMLElement): number | null {
  const headings = node.querySelector(`[data-testid="${THREAD_SECTION_HEADINGS_ID}"]`);
  if (!headings) return null;
  const view = node.getBoundingClientRect();
  // The interface zoom scales what is measured, and not the scroll position.
  const scale = view.height / node.offsetHeight || 1;
  return Math.max(0, node.scrollTop + (headings.getBoundingClientRect().top - view.top) / scale);
}

// A list has drawn its rows by then, also on a slow computer.
const HOLD_MS = 1500;
const READER_SCROLLS = ["wheel", "touchstart", "pointerdown", "keydown"] as const;

/**
 * Scrolls to `offset` and holds it while the list draws its rows: a list opens short and then
 * grows, which first cuts the scroll and then lets the browser move it. Ends after a moment, when
 * the reader scrolls, or when cancelled.
 */
function holdOffset(node: HTMLElement, offset: number): () => void {
  const apply = () => {
    if (node.scrollTop !== offset) node.scrollTop = offset;
  };
  const observer = new ResizeObserver(apply);
  const end = () => {
    clearTimeout(timer);
    observer.disconnect();
    node.style.removeProperty("overflow-anchor");
    for (const type of READER_SCROLLS) node.removeEventListener(type, end);
  };
  const timer = setTimeout(end, HOLD_MS);
  node.style.setProperty("overflow-anchor", "none");
  for (const type of READER_SCROLLS) node.addEventListener(type, end, { passive: true });
  if (node.firstElementChild) observer.observe(node.firstElementChild);
  apply();
  return end;
}

/**
 * One scroller for the sidebar's top block and whichever thread list is open, so the sections
 * above keep their place, size and state while the lists swap.
 */
function SharedScroller({ top, children }: { top: ReactNode; children: ReactNode }) {
  const open = useOpenThreadSection();
  const reach = useSidebarListReachReporter();
  const { setScrollRef, onScroll } = useSidebarScrollTopController();
  const scroller = useRef<HTMLElement | null>(null);
  const setRef = useMemo(
    () => (instance: ScrollView | null) => {
      setScrollRef(instance);
      const node: unknown = instance?.getScrollableNode();
      scroller.current = node instanceof HTMLElement ? node : null;
    },
    [setScrollRef],
  );
  useShowOpenRow(scroller, open === "active");

  // Before paint. A switch keeps the place, unless that was further down the other list: then the
  // headings stand at the top. The folder list asks to show the open thread whenever it is drawn
  // again, which a switch is not.
  const drawn = useRef(open);
  const place = useRef(0);
  const moving = useRef<(() => void) | null>(null);
  useLayoutEffect(() => {
    if (drawn.current === open) return;
    drawn.current = open;
    useThreadReveal.setState({ toShow: null });
    const node = scroller.current;
    const offset = node ? headingsOffset(node) : null;
    if (!node || offset === null) return;
    moving.current?.();
    moving.current = holdOffset(node, Math.min(place.current, offset));
  }, [open]);

  useEffect(() => {
    const node = scroller.current;
    // The scroll event of a cut comes after the switch, so this still knows the place before it.
    const remember = () => {
      if (node) place.current = node.scrollTop;
    };
    node?.addEventListener("scroll", remember, { passive: true });
    const scrollToThreads = () => {
      const offset = node ? headingsOffset(node) : null;
      if (!node || offset === null) return;
      moving.current?.();
      moving.current = animateElementScroll(node, offset);
    };
    useSidebarScrollTop.setState({ scrollToThreads });
    return () => {
      node?.removeEventListener("scroll", remember);
      moving.current?.();
      useSidebarScrollTop.setState({ scrollToThreads: null });
    };
  }, []);

  return (
    <ScrollView
      ref={setRef}
      testID={FOLDER_LIST_SCROLL_ID}
      style={styles.scroll}
      onScroll={onScroll}
      scrollEventThrottle={16}
      onLayout={reach.onLayout}
      onContentSizeChange={reach.onContentSizeChange}
    >
      {top}
      <SidebarListHostedContext.Provider value>{children}</SidebarListHostedContext.Provider>
    </ScrollView>
  );
}

/**
 * The expanded sidebar's list area. A floating frame keeps the folded All threads heading still
 * under the open list. A docked frame, and a list that must own its scrolling as on native, draw
 * `top` inside the list.
 */
export function ThreadSectionsFrame({
  top,
  children,
}: {
  /** The page rows, the global sections and the thread headings, which scroll with the list. */
  top: ReactElement | undefined;
  children: (listTop: ReactElement | undefined) => ReactNode;
}) {
  if (!useHasThreadSections()) return children(top);
  return (
    <View style={styles.frame}>
      {isWeb ? <SharedScroller top={top}>{children(undefined)}</SharedScroller> : children(top)}
      <FoldedAllThreadsHeading />
    </View>
  );
}

const styles = StyleSheet.create({
  frame: { flex: 1, minHeight: 0 },
  scroll: { flex: 1, minHeight: 0 },
});
