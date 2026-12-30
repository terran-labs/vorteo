import { SIDEBAR_TOUCH_CONTROL_HEIGHT } from "@/appearance/shape";
import { VORTON_SHAPE } from "@/styles/theme";

/** Every sidebar toolbar control is a square button; this is its size in the Vorton shape. */
export const SIDEBAR_TOOLBAR_BUTTON_SIZE = VORTON_SHAPE.sidebarControlHeight;
/** Collapse, search and the actions menu are always visible. */
const FIXED_BUTTONS = 3;
/** Space between a hairline toolbar's framed buttons on pointer layouts. */
export const SIDEBAR_TOOLBAR_HAIRLINE_GAP = 4;

/**
 * The width one toolbar button takes, for every fit calculation: the touch target, or the theme's
 * control height plus the gap that spaces framed hairline buttons apart on pointer layouts.
 */
export function sidebarToolbarButtonSize(input: {
  touch: boolean;
  controlHeight: number;
  hairline: boolean;
}): number {
  if (input.touch) return SIDEBAR_TOUCH_CONTROL_HEIGHT;
  return input.controlHeight + (input.hairline ? SIDEBAR_TOOLBAR_HAIRLINE_GAP : 0);
}

/** Smallest space kept between the leading controls and the trailing group, so they never touch. */
export const SIDEBAR_TOOLBAR_GROUP_GAP = 8;
/** Schedules, History and Settings, in the order they leave the toolbar for the actions menu. */
export const SIDEBAR_TOOLBAR_OPTIONAL_BUTTONS = 3;

/**
 * How many optional navigation buttons fit beside the fixed controls. Buttons move into the
 * actions menu only when the toolbar is too narrow to show them without overlap.
 */
export function sidebarToolbarFit({
  availableWidth,
  buttonSize = SIDEBAR_TOOLBAR_BUTTON_SIZE,
}: {
  availableWidth: number;
  /** The theme's sidebar control size; the default shape's when omitted. */
  buttonSize?: number;
}): number {
  if (!Number.isFinite(availableWidth)) return SIDEBAR_TOOLBAR_OPTIONAL_BUTTONS;
  const buttons = Math.floor((availableWidth - SIDEBAR_TOOLBAR_GROUP_GAP) / buttonSize);
  return Math.max(0, Math.min(SIDEBAR_TOOLBAR_OPTIONAL_BUTTONS, buttons - FIXED_BUTTONS));
}

/**
 * Which scrolled and optional buttons fit in a floating sidebar toolbar given `extraSlots`
 * remaining beyond Collapse, Search and More (the 3 fixed controls).
 * When space runs out while scrolled, drops New (+) first, then Questions, then Scroll to top,
 * and never drops Collapse, Search or More.
 */
export function resolveFloatingScrolledToolbarFit(input: {
  /** Slots available beyond Collapse, Search and More (`Math.min(fit, besideWindow.fit)`). */
  extraSlots: number;
  scrolled: boolean;
}): {
  showScrollToTop: boolean;
  showQuestions: boolean;
  showNew: boolean;
} {
  const slots = Math.max(0, input.extraSlots);
  if (!input.scrolled) {
    return { showScrollToTop: false, showQuestions: false, showNew: slots >= 1 };
  }
  return {
    showScrollToTop: slots >= 1,
    showQuestions: slots >= 2,
    showNew: slots >= 3,
  };
}

/** Whether collapse, search and the actions menu fit side by side in `availableWidth`. */
export function sidebarToolbarFixedControlsFit(
  availableWidth: number,
  buttonSize = SIDEBAR_TOOLBAR_BUTTON_SIZE,
): boolean {
  return availableWidth - SIDEBAR_TOOLBAR_GROUP_GAP >= FIXED_BUTTONS * buttonSize;
}

/**
 * Whether the toolbar fits beside the window's buttons at the top-left of the window, from the
 * toolbar's measured width, and how many optional buttons fit there. null keeps the toolbar below
 * a reserved row: no buttons there, not measured yet, or too narrow for the fixed controls.
 */
export function resolveSidebarToolbarBesideWindow(input: {
  toolbarWidth: number | null;
  windowInset: number;
  /** The toolbar's button size; the default shape's when omitted. */
  buttonSize?: number;
}): { inset: number; fit: number } | null {
  if (input.windowInset <= 0 || input.toolbarWidth === null) return null;
  const available = input.toolbarWidth - input.windowInset;
  if (!sidebarToolbarFixedControlsFit(available, input.buttonSize)) return null;
  return {
    inset: input.windowInset,
    fit: sidebarToolbarFit({ availableWidth: available, buttonSize: input.buttonSize }),
  };
}
