import { COMPACT_SIDEBAR_WIDTH, SIDEBAR_COMPACT_SNAP_WIDTH } from "@/stores/panel-store/state";
import { createContext, useContext } from "react";

// Measured panel width also follows an in-progress drag, without changing preferences.
export const SidebarWidthContext = createContext(Infinity);
export const SIDEBAR_OPTIONAL_MARKS_WIDTH = 280;
/** Below this, a page row and the threads heading keep their words whole and drop their counts. */
export const SIDEBAR_COUNTS_WIDTH = 220;

/**
 * Whether the window leaves the sidebar room to expand. False where it forces the rail, so the
 * rail's Expand and "Show project in sidebar" are disabled and say why instead of doing nothing.
 */
export const SidebarCanExpandContext = createContext(true);
export const SIDEBAR_EXPAND_NEEDS_ROOM = "Widen the window to expand the sidebar";

export function useSidebarWidth() {
  return useContext(SidebarWidthContext);
}

/** Retained rows use the panel's visible width, rounded down for their spacing budget. */
export function sidebarPresentationWidth(width: number) {
  if (width <= SIDEBAR_COMPACT_SNAP_WIDTH) return COMPACT_SIDEBAR_WIDTH;
  return Math.floor(width);
}
