import { createContext, createElement, useContext, type ReactNode } from "react";
import { StyleSheet } from "react-native-unistyles";
import { hoverStyle } from "@/styles/hover";
import { LIST_ROW_HEIGHT } from "@/styles/list-row-metrics";

const SidebarRowActionFillContext = createContext(false);

/**
 * Wraps floating desktop sidebar row hover-overlay buttons so each control stretches to the full
 * height of the illuminated row with no top, bottom, or right-edge gap.
 */
export function SidebarRowFullHeightActions({ children }: { children: ReactNode }) {
  return createElement(SidebarRowActionFillContext.Provider, { value: true }, children);
}

/** True inside a floating desktop sidebar row's full-height trailing action overlay. */
export function useSidebarRowActionFill(): boolean {
  return useContext(SidebarRowActionFillContext);
}

/**
 * The right-hand action rail of a sidebar row: focus, ⋮ and similar icon controls. Pair `kebab`
 * with `useSidebarActionSize()` so each control is a fixed, centered box (44px on touch), and add
 * `railTouch` on touch layouts. Inside a floating desktop row's full-height action area, use
 * `kebabFullHeight` so hit targets fill the full row height (32px desktop) flush to the right edge
 * with rounded corners matching the row.
 */
export const sidebarTrailingActionStyles = StyleSheet.create((theme) => ({
  rail: {
    flexDirection: "row",
    alignItems: "center",
    gap: 2,
    flexShrink: 0,
    // MoreVertical paints only around the center of its 14px SVG. Pull the painted edge through
    // the unused view-box space onto the row rail, as project rows do.
    marginRight: -6,
  },
  // Touch boxes are 44px, wider than the glyph by far more than the view-box slack. Cancel the
  // container row's right padding instead, so the boxes end on the toolbar buttons' rail.
  railTouch: {
    marginRight: -theme.spacing[2],
  },
  kebab: {
    borderRadius: theme.borderRadius.md,
    alignItems: "center",
    justifyContent: "center",
    flexShrink: 0,
    // The kebab strokes with this color on web.
    ...hoverStyle(
      { backgroundColor: theme.colors.hoverFill, color: theme.colors.foreground },
      { color: theme.colors.foregroundMuted },
    ),
  },
  kebabFullHeight: {
    alignSelf: "stretch",
    height: "100%",
    minHeight: LIST_ROW_HEIGHT,
    width: LIST_ROW_HEIGHT,
    minWidth: LIST_ROW_HEIGHT,
    borderRadius: theme.borderRadius.lg,
    alignItems: "center",
    justifyContent: "center",
    flexShrink: 0,
    ...hoverStyle(
      { backgroundColor: theme.colors.hoverFill, color: theme.colors.foreground },
      { color: theme.colors.foregroundMuted },
    ),
  },
  kebabFullHeightEdge: {
    borderTopRightRadius: theme.borderRadius.lg,
    borderBottomRightRadius: theme.borderRadius.lg,
  },
}));
