import { create } from "zustand";

/**
 * `shown`: whether the round Live dev button stands in the window's lower right corner.
 * `marks`: how many sidebars draw the Live dev mark now. The button gives way only to a mark
 * that is on the page, so a live edit that breaks the sidebar brings the button back.
 */
export const useLiveDevButton = create<{ shown: boolean; marks: number }>(() => ({
  shown: false,
  marks: 0,
}));

/** Counts a drawn Live dev mark for as long as its component stays mounted. */
export function registerLiveDevMark(): () => void {
  useLiveDevButton.setState((state) => ({ marks: state.marks + 1 }));
  return () => useLiveDevButton.setState((state) => ({ marks: Math.max(0, state.marks - 1) }));
}

/** The button's 12px margin and 32px height, and 8px of air above it. */
export const LIVE_DEV_BUTTON_CLEARANCE = 52;
