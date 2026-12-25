import { animateElementScroll } from "@/components/sidebar/list-reach";
import { isWeb } from "@/constants/platform";
import { parseTreeThreadEntry } from "@/folders-view/model/tree-wire";
import type { RowToShow } from "./reveal-on-open";

/** The scroller around the web folder list, whose rows are plain elements. */
export const FOLDER_LIST_SCROLL_ID = "folder-sidebar-scroll";

function drawnRow(key: string): { row: HTMLElement; scroller: HTMLElement } | null {
  if (!isWeb) return null;
  const row = document.querySelector<HTMLElement>(
    `[data-testid="${FOLDER_LIST_SCROLL_ID}"] [data-row-key="${CSS.escape(key)}"]`,
  );
  const scroller = row?.closest<HTMLElement>(`[data-testid="${FOLDER_LIST_SCROLL_ID}"]`);
  return row && scroller ? { row, scroller } : null;
}

/** Where a row is on the page, or null when it is not drawn or not wholly in view. Web only. */
export function drawnRowTop(key: string): number | null {
  const drawn = drawnRow(key);
  if (drawn === null) return null;
  const view = drawn.scroller.getBoundingClientRect();
  const box = drawn.row.getBoundingClientRect();
  return box.height > 0 && box.top >= view.top && box.bottom <= view.bottom ? box.top : null;
}

/**
 * The thread's row in the Pinned section shows, as when it was pressed there: neither folded nor
 * scrolled away, also not in Pinned's own box. Web only.
 */
function showsAmongPins(key: string, scroller: HTMLElement): boolean {
  const threadId = parseTreeThreadEntry(key)?.threadId;
  if (threadId === undefined) return false;
  const pin = scroller.querySelector<HTMLElement>(
    `[data-testid="global-pinned-list"] [data-testid="sidebar-workspace-thread-${CSS.escape(threadId)}"]`,
  );
  if (pin === null) return false;
  const box = pin.getBoundingClientRect();
  const middle = (box.top + box.bottom) / 2;
  for (let around = pin.parentElement; around !== null; around = around.parentElement) {
    if (around === scroller || getComputedStyle(around).overflowY !== "visible") {
      const view = around.getBoundingClientRect();
      if (middle <= view.top || middle >= view.bottom) return false;
    }
    if (around === scroller) return true;
  }
  return false;
}

/**
 * Brings a row into view with one more row's height beside it, and leaves the list still when it
 * already shows. A row that was in view stays where it was first, so folders that open or close
 * above it do not move it from under the pointer. A thread that shows in the Pinned section leaves the
 * list there too. Returns the cancel of a running scroll.
 */
export function showDrawnRow({ key, top }: RowToShow, animated: boolean): (() => void) | null {
  const drawn = drawnRow(key);
  if (drawn === null) return null;
  const { row, scroller } = drawn;
  if (top === null && showsAmongPins(key, scroller)) return null;
  // The interface zoom scales what is measured, and not the scroll position.
  const view = scroller.getBoundingClientRect();
  const scale = view.height / scroller.offsetHeight || 1;
  if (top !== null) scroller.scrollTop += (row.getBoundingClientRect().top - top) / scale;
  return bringRowIntoView(row, scroller, animated);
}

/** What stays over the top of a scrolled list: the desktop sidebar's icons, the phone's heading. */
const LIST_COVER =
  '[data-testid="sidebar-sticky-shortcuts"], [data-testid="thread-section-sticky"]';

/** Where a scroller's rows begin to show: its top, or below what covers that. */
function firstClearEdge(view: DOMRect): number {
  const cover = document.querySelector(LIST_COVER)?.getBoundingClientRect();
  const covers = cover !== undefined && cover.left < view.right && cover.right > view.left;
  return covers ? Math.max(view.top, cover.bottom) : view.top;
}

/**
 * Scrolls just far enough to show a row with one more row's height beside it; a row that already
 * shows leaves the list still. Returns the cancel of a running scroll. Web only.
 */
export function bringRowIntoView(
  row: HTMLElement,
  scroller: HTMLElement,
  animated: boolean,
): (() => void) | null {
  const view = scroller.getBoundingClientRect();
  const scale = view.height / scroller.offsetHeight || 1;
  const box = row.getBoundingClientRect();
  const top = firstClearEdge(view);
  const room = Math.min(box.height, (view.bottom - top) / 3);
  let distance = 0;
  if (box.top < top) distance = box.top - top - room;
  else if (box.bottom > view.bottom) distance = box.bottom - view.bottom + room;
  if (distance === 0) return null;
  const furthest = scroller.scrollHeight - scroller.clientHeight;
  const end = Math.max(0, Math.min(furthest, scroller.scrollTop + distance / scale));
  if (animated) return animateElementScroll(scroller, end);
  scroller.scrollTop = end;
  return null;
}

/**
 * Brings a thread's row of a virtual list into view. The list does not measure a row again that only
 * moved, as when a folder above it closes, so the row is found on the page. False when the list has
 * not drawn it, or is hidden. Null for a row that is not a thread's: the page cannot tell where that
 * one is. Web only.
 */
export function showListedRowOnPage(key: string, list: HTMLElement): boolean | null {
  const threadId = parseTreeThreadEntry(key)?.threadId;
  if (threadId === undefined) return null;
  // The list may stand inside the scroller it shares with the sections above it.
  const scroller = list.closest<HTMLElement>(`[data-testid="${FOLDER_LIST_SCROLL_ID}"]`) ?? list;
  if (showsAmongPins(key, scroller)) return true;
  const rows = scroller.querySelectorAll(
    `[data-testid="sidebar-workspace-thread-${CSS.escape(threadId)}"]`,
  );
  const row = [...rows].find((each) => each.closest('[data-testid="global-pinned-list"]') === null);
  const box = row?.getBoundingClientRect();
  if (row === undefined || box === undefined || box.height === 0) return false;
  const view = scroller.getBoundingClientRect();
  const top = firstClearEdge(view);
  if (box.top < top || box.bottom > view.bottom) {
    const scale = view.height / scroller.offsetHeight || 1;
    scroller.scrollTop += (box.top + box.bottom - top - view.bottom) / 2 / scale;
  }
  return true;
}
