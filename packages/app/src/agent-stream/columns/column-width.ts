import { createContext, useContext, useMemo, type RefObject } from "react";
import type { View } from "react-native";
import { inlineUnistylesStyle } from "@/styles/unistyles-inline-style";

export const StreamColumnWidthContext = createContext<number | undefined>(undefined);

/**
 * Where message content starts inside the transcript region, so margin chrome such as the
 * chat outline can tell whether it fits without covering the transcript. Undefined outside
 * stream columns.
 */
export const StreamContentLeftContext = createContext<number | undefined>(undefined);

/** The whole area around the transcript column, whose empty margins scroll the conversation. */
export const StreamRegionContext = createContext<RefObject<View | null> | null>(null);

/** Marks a part of the region that handles wheel input itself, see `useMarginWheelScroll`. */
export const OWN_WHEEL_DATASET = { ownWheel: "true" };

/**
 * Width cap for anything laid out in the transcript column. A resized text column can be wider
 * than the theme's content width, so rows that only use `theme.contentMaxWidth` end up inset
 * from the messages around them.
 */
export function useStreamColumnWidthStyle() {
  const columnWidth = useContext(StreamColumnWidthContext);
  return useMemo(
    () => (columnWidth === undefined ? null : inlineUnistylesStyle({ maxWidth: columnWidth })),
    [columnWidth],
  );
}
