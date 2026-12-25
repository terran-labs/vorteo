import { useSyncExternalStore } from "react";
import { useIsCompactFormFactor } from "@/constants/layout";
import { isWeb } from "@/constants/platform";

// Capability, not viewport width: a wide iPad can have both touch and a trackpad.
const TOUCH_QUERY = "(any-pointer: coarse)";
// One media query and one DOM listener serve every subscriber. A query and listener per
// component made thousands of mounted tabs freeze the page.
const listeners = new Set<() => void>();
let touchQuery: MediaQueryList | null = null;
function notify() {
  for (const listener of listeners) listener();
}
function getTouchQuery(): MediaQueryList {
  touchQuery ??= window.matchMedia(TOUCH_QUERY);
  return touchQuery;
}
function subscribe(listener: () => void) {
  if (!isWeb || typeof window === "undefined") return () => {};
  if (listeners.size === 0) getTouchQuery().addEventListener("change", notify);
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0) getTouchQuery().removeEventListener("change", notify);
  };
}
function getSnapshot() {
  return !isWeb || (typeof window !== "undefined" && getTouchQuery().matches);
}
function serverSnapshot() {
  return !isWeb;
}
export function useVortonTouch() {
  const compact = useIsCompactFormFactor();
  const touch = useSyncExternalStore(subscribe, getSnapshot, serverSnapshot);
  // Narrow desktop windows need the same controls as phones, even with a mouse.
  return compact || touch;
}

export const VORTON_ACTION_SLOT = { vortonActionSlot: "true" };
/**
 * A pressable pill inside a text line, such as an account's reset count. Touch layouts keep its
 * visual size and give it a transparent 44px hit area instead of the 44px control height.
 */
export const VORTON_INLINE_PILL = { vortonInlinePill: "true" };
/**
 * The same pill on the last line of a row that is a target itself. Its hit area grows down to the
 * row's edge and never up, where it would take presses meant for the row's first line.
 */
export const VORTON_LAST_LINE_PILL = { vortonInlinePill: "last-line" };
