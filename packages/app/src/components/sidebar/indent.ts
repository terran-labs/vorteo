import { inlineUnistylesStyle } from "@/styles/unistyles-inline-style";

/**
 * One sidebar hierarchy level. Root folders, projects, project folders with
 * Factory, and workspaces each step in by exactly this much, and drag depth projection, the
 * drop indicator and drop hit areas measure in the same unit.
 */
export const SIDEBAR_INDENT_UNIT = 12;

/** Where a level-0 row's leading icon slot starts. */
export const SIDEBAR_ROW_INSET = 6;

/** Left padding of a row at `level`, measured from the sidebar list's edge. */
export function sidebarIndent(level: number, inset = SIDEBAR_ROW_INSET): number {
  return inset + level * SIDEBAR_INDENT_UNIT;
}

/**
 * Shifts a row surface right by `level` hierarchy units so its hover and selected background
 * highlight starts at its indent level (matching Pinned rows), while preserving `inset` inside
 * the highlight before the leading icon.
 */
export function sidebarIndentStyle(level: number, inset = SIDEBAR_ROW_INSET) {
  return inlineUnistylesStyle({
    marginLeft: level * SIDEBAR_INDENT_UNIT,
    paddingLeft: inset,
  });
}

/** Shifts a whole block, such as a project inside root folders, by `levels` units. */
export function sidebarNestingStyle(levels: number) {
  return inlineUnistylesStyle({ paddingLeft: levels * SIDEBAR_INDENT_UNIT });
}
