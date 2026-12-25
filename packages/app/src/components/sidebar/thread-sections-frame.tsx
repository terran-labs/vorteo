import {
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  type ReactElement,
  type ReactNode,
} from "react";
import { StyleSheet } from "react-native-unistyles";
import { ScrollView } from "@/components/ui/scroll-view";
import { isWeb } from "@/constants/platform";
import { useThreadReveal } from "@/folders-view/state/reveal-on-open";
import { FOLDER_LIST_SCROLL_ID } from "@/folders-view/state/row-position";
import { SidebarListHostedContext } from "./list-host";
import {
  reportSidebarScrollOffsetFromNode,
  syncSidebarTopBlockFromElement,
  useSidebarListReachReporter,
  useSidebarScrollTopController,
} from "./list-reach";
import {
  THREAD_SECTION_HEADING_ID,
  useHasThreadSections,
  useOpenThreadSection,
} from "./thread-sections";
import { useShowOpenRow } from "./use-show-open-row";

/** How far the list must scroll for the threads heading to stand at its top. */
function headingOffset(node: HTMLElement): number | null {
  const heading = node.querySelector(`[data-testid="${THREAD_SECTION_HEADING_ID}"]`);
  if (!heading) return null;
  const view = node.getBoundingClientRect();
  // The interface zoom scales what is measured, and not the scroll position.
  const scale = view.height / node.offsetHeight || 1;
  return Math.max(0, node.scrollTop + (heading.getBoundingClientRect().top - view.top) / scale);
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
 * One scroller for the sidebar's top block and whichever thread list is open, so what is
 * above keeps its place, size and state while the lists swap.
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
  // heading stands at the top. The folder list asks to show the open thread whenever it is drawn
  // again, which a switch is not.
  const drawn = useRef(open);
  const place = useRef(0);
  const moving = useRef<(() => void) | null>(null);
  useLayoutEffect(() => {
    if (drawn.current === open) return;
    drawn.current = open;
    useThreadReveal.setState({ toShow: null });
    const node = scroller.current;
    const offset = node ? headingOffset(node) : null;
    if (!node || offset === null) return;
    moving.current?.();
    moving.current = holdOffset(node, Math.min(place.current, offset));
  }, [open]);

  useEffect(() => {
    const node = scroller.current;
    const panel = node?.querySelector<HTMLElement>('[data-testid="home-globals-panel"]') ?? null;
    // The scroll event of a cut comes after the switch, so this still knows the place before it.
    const remember = () => {
      if (!node) return;
      place.current = node.scrollTop;
      reportSidebarScrollOffsetFromNode(node, panel);
    };
    node?.addEventListener("scroll", remember, { passive: true });
    let resizeObserver: ResizeObserver | null = null;
    if (panel && typeof ResizeObserver !== "undefined") {
      resizeObserver = new ResizeObserver(() => syncSidebarTopBlockFromElement(panel));
      resizeObserver.observe(panel);
    }
    if (node) {
      syncSidebarTopBlockFromElement(panel);
      reportSidebarScrollOffsetFromNode(node, panel);
    }
    return () => {
      node?.removeEventListener("scroll", remember);
      resizeObserver?.disconnect();
      moving.current?.();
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
 * The expanded sidebar's list area. A docked frame, and a list that must own its scrolling as on
 * native, draw `top` inside the list.
 */
export function ThreadSectionsFrame({
  top,
  children,
}: {
  /** The page rows, the global sections and the threads heading, which scroll with the list. */
  top: ReactElement | undefined;
  children: (listTop: ReactElement | undefined) => ReactNode;
}) {
  if (!useHasThreadSections() || !isWeb) return children(top);
  return <SharedScroller top={top}>{children(undefined)}</SharedScroller>;
}

const styles = StyleSheet.create({
  scroll: { flex: 1, minHeight: 0 },
});
