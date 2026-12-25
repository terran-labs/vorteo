import { useCallback, useEffect, useLayoutEffect, useRef } from "react";
import type { FlatList, ViewToken } from "react-native";
import { useRetainedPanelActive } from "@/components/retained-panel";
import { useIsCompactFormFactor } from "@/constants/layout";
import { isWeb } from "@/constants/platform";
import { showAgain, useThreadReveal } from "../state/reveal-on-open";
import { showDrawnRow, showListedRowOnPage } from "../state/row-position";

// A virtual list measures its rows a moment after it draws them, and until then goes by an average
// that leaves out the tall top of the sidebar. A far row, not drawn yet, takes some steps to reach.
const MEASURED_MS = 50;
const MAX_STEPS = 5;
// A row that has not joined the list by now is folded away or filtered out.
const GIVE_UP_MS = 1000;
const VIEWABILITY = { itemVisiblePercentThreshold: 90 };

interface ScrollFailure {
  index: number;
  averageItemLength: number;
}

/** Steps to a row of a virtual list until it is in view. Returns the cancel. */
function showListedRow<Row extends { key: string }>(input: {
  key: string;
  list: () => FlatList<Row> | null;
  isInView: (key: string) => boolean;
}): () => void {
  const { key, list, isInView } = input;
  let steps = 0;
  let timer = setTimeout(step, MEASURED_MS);
  function step() {
    const current = list();
    const index = Array.from(current?.props.data ?? []).findIndex((row) => row.key === key);
    if (index < 0) return;
    const scroller: unknown = current?.getScrollableNode();
    const onPage =
      isWeb && scroller instanceof HTMLElement ? showListedRowOnPage(key, scroller) : null;
    const shown = onPage ?? isInView(key);
    if (shown) return;
    current?.scrollToIndex({ index, viewPosition: 0.5, animated: false });
    steps += 1;
    if (steps < MAX_STEPS) timer = setTimeout(step, MEASURED_MS);
  }
  return () => clearTimeout(timer);
}

/**
 * Brings the open thread's row into view when the thread opens, and again when the list comes back
 * on screen, as when the phone's drawer opens. It scrolls once for each and never after, so the
 * owner can browse the list with a thread open. The web's rows are plain elements inside a scroller
 * (`plainRows`); otherwise the list is a virtual one, which takes the props returned here.
 */
export function useShowOpenThread<Row extends { key: string }>(input: {
  rows: readonly Row[];
  plainRows: boolean;
  setScrollRef: (instance: unknown) => void;
}) {
  const { rows, plainRows, setScrollRef } = input;
  const animated = !useIsCompactFormFactor();
  const active = useRetainedPanelActive();
  const toShow = useThreadReveal((state) => state.toShow);
  const index = toShow === null ? -1 : rows.findIndex((row) => row.key === toShow.key);
  const list = useRef<FlatList<Row> | null>(null);
  const inView = useRef<ReadonlySet<string>>(new Set());
  const cancel = useRef<(() => void) | null>(null);

  useLayoutEffect(() => {
    if (active) useThreadReveal.setState(showAgain);
  }, [active]);

  // Before paint, so a row that stays where it was is never drawn anywhere else.
  useLayoutEffect(() => {
    if (toShow === null || index < 0 || !active) return;
    cancel.current?.();
    cancel.current = plainRows
      ? showDrawnRow(toShow, animated)
      : showListedRow({
          key: toShow.key,
          list: () => list.current,
          isInView: (key) => inView.current.has(key),
        });
    useThreadReveal.setState({ toShow: null });
  }, [active, animated, index, plainRows, toShow]);

  // Without this a row the owner unfolds much later would still pull the list to it.
  const missing = active && toShow !== null && index < 0;
  useEffect(() => {
    if (!missing) return;
    const timer = setTimeout(() => useThreadReveal.setState({ toShow: null }), GIVE_UP_MS);
    return () => clearTimeout(timer);
  }, [missing, toShow]);

  useEffect(() => () => cancel.current?.(), []);

  const setListRef = useCallback(
    (instance: FlatList<Row> | null) => {
      list.current = instance;
      setScrollRef(instance);
    },
    [setScrollRef],
  );
  const onViewableItemsChanged = useCallback(
    ({ viewableItems }: { viewableItems: ViewToken<Row>[] }) => {
      inView.current = new Set(viewableItems.map(({ item }) => item.key));
    },
    [],
  );
  // The row is not drawn yet: going near it draws it, for the next step to find.
  const onScrollToIndexFailed = useCallback(
    ({ index: missed, averageItemLength }: ScrollFailure) => {
      list.current?.scrollToOffset({ offset: missed * averageItemLength, animated: false });
    },
    [],
  );
  return {
    ref: setListRef,
    viewabilityConfig: VIEWABILITY,
    onViewableItemsChanged,
    onScrollToIndexFailed,
  };
}
