import { createContext, useContext } from "react";
import { isWeb } from "@/constants/platform";
import { SIDEBAR_COMPACT_SNAP_WIDTH } from "@/stores/panel-store/state";
import {
  LIST_ROW_ACTION_SIZE,
  LIST_ROW_ICON_TEXT_GAP,
  LIST_ROW_TOUCH_ACTION_SIZE,
} from "@/styles/list-row-metrics";
import { DOCKED_SIDEBAR_LIST_INSETS } from "@/styles/floating-panel";
import { FONT_SIZE } from "@/styles/theme";
import type { ChecklistProgress } from "@/task-checklist/progress";
import { useVortonTouch } from "@/vorton-touch";
import { SIDEBAR_INDENT_UNIT, SIDEBAR_ROW_INSET } from "./indent";
import {
  SIDEBAR_OPTIONAL_MARKS_WIDTH,
  sidebarPresentationWidth,
  useSidebarWidth,
} from "./sidebar-width";
import { SIDEBAR_TRAILING_ICON_SLOT } from "./trailing-icon-slot";

const MARK_GAP = 4;
const TIGHT_TITLE_GAP = 4;
// The project row uses the widest trailing inset across the workspace layouts.
const ROW_END_INSET = 12;
const DESKTOP_STATUS_WIDTH = 16;
const INFO_PRIORITY = ["pin", "protection", "host", "factoryReview"] as const;
const ICON_SLOT = SIDEBAR_TRAILING_ICON_SLOT + MARK_GAP;
const MENU_SLOT = LIST_ROW_ACTION_SIZE + MARK_GAP;

export type WorkspaceInformationalMark = (typeof INFO_PRIORITY)[number];
type WorkspaceMarks = Record<WorkspaceInformationalMark, boolean>;
type WorkspaceRowMode = "pointer" | "touch-web" | "touch-native";

interface WorkspaceRowBudgetInput {
  width: number;
  fontSize: number;
  depth: number;
  mode: WorkspaceRowMode;
  statusWidth?: number;
  scheduled: boolean;
  info: WorkspaceMarks;
  optionalWidth?: number;
}

function panelInsets(width: number) {
  if (width < 340) return 6;
  return width < 400 ? 8 : 10;
}

/**
 * The width the list rows budget against. The row budget already counts the floating panel's
 * insets (`panelInsets`); a docked sidebar's two boxes take more, so its rows see the outer width
 * less the difference. Rail snapping keeps using the outer width.
 */
export function sidebarListWidth(width: number, docked: boolean): number {
  if (!docked) return width;
  return width - Math.max(0, DOCKED_SIDEBAR_LIST_INSETS - panelInsets(width));
}

function scheduleSlotWidth(mode: WorkspaceRowMode) {
  // Web enlarges the inline button in both axes. Native keeps the icon column's width.
  return mode === "touch-web" ? LIST_ROW_TOUCH_ACTION_SIZE + MARK_GAP : ICON_SLOT;
}

// Six average characters and the ellipsis. Scale both with the title's font size.
export function minimumTitleWidth(fontSize: number) {
  return Math.ceil(fontSize * 4.25);
}

function fixedRowWidth(width: number, statusWidth: number) {
  return (
    panelInsets(width) +
    ROW_END_INSET +
    statusWidth +
    (width >= SIDEBAR_OPTIONAL_MARKS_WIDTH ? MARK_GAP : 0)
  );
}

export function workspaceRowRestingMenuWidth(fontSize: number, statusWidth = DESKTOP_STATUS_WIDTH) {
  // Use a first-level row with Schedules to set one reveal boundary for the whole list.
  return (
    fixedRowWidth(161, statusWidth) +
    SIDEBAR_ROW_INSET +
    LIST_ROW_ICON_TEXT_GAP * 2 +
    minimumTitleWidth(fontSize) +
    SIDEBAR_INDENT_UNIT +
    ICON_SLOT +
    MENU_SLOT
  );
}

function workspaceRowSpace(
  width: number,
  fontSize: number,
  mode: WorkspaceRowMode,
  statusWidth: number,
) {
  const overlayMenu =
    mode === "pointer" && width < workspaceRowRestingMenuWidth(fontSize, statusWidth);
  const menuWidth = mode === "pointer" && !overlayMenu ? MENU_SLOT : 0;
  const scheduleWidth = scheduleSlotWidth(mode);
  const fixedWidth = fixedRowWidth(width, statusWidth);
  const fullTitleWidth = minimumTitleWidth(fontSize);
  const availableForGapsAndInset = width - fixedWidth - scheduleWidth - fullTitleWidth;
  // Tighten every row together when a scheduled row would overflow at depth zero.
  const titleGap =
    availableForGapsAndInset < SIDEBAR_ROW_INSET + LIST_ROW_ICON_TEXT_GAP * 2
      ? TIGHT_TITLE_GAP
      : LIST_ROW_ICON_TEXT_GAP;
  const rowInset = Math.max(
    0,
    Math.min(SIDEBAR_ROW_INSET, availableForGapsAndInset - titleGap * 2),
  );
  const titleWidth =
    availableForGapsAndInset < titleGap * 2 ? Math.ceil(fontSize * 2.85) : fullTitleWidth;
  const baseWidth = fixedWidth + rowInset + titleGap * 2 + titleWidth;
  const optionalSlots = width >= SIDEBAR_OPTIONAL_MARKS_WIDTH ? ICON_SLOT * 2 : 0;
  const remaining = width - baseWidth - scheduleWidth - menuWidth - optionalSlots;
  const depthLimit = Math.max(0, Math.floor(remaining / SIDEBAR_INDENT_UNIT));
  return {
    baseWidth,
    menuWidth,
    overlayMenu,
    rowInset,
    scheduleWidth,
    titleGap,
    titleWidth,
    depthLimit,
  };
}

export function workspaceRowDepthLimit(
  width: number,
  fontSize: number,
  mode: WorkspaceRowMode,
  statusWidth = DESKTOP_STATUS_WIDTH,
) {
  return workspaceRowSpace(width, fontSize, mode, statusWidth).depthLimit;
}

/** Follow the moving panel with conservative steps while preserving the exact reveal boundary. */
export function sidebarWidthDuringResize(
  width: number,
  fontSize: number,
  mode: WorkspaceRowMode,
  statusWidth = DESKTOP_STATUS_WIDTH,
) {
  const visibleWidth = sidebarPresentationWidth(width);
  if (visibleWidth <= SIDEBAR_COMPACT_SNAP_WIDTH) return visibleWidth;
  // Four-pixel steps land on the 280-pixel marks and the existing sidebar layout breakpoints.
  const step = 4;
  const steppedWidth = Math.max(
    SIDEBAR_COMPACT_SNAP_WIDTH + 1,
    Math.floor(visibleWidth / step) * step,
  );
  const restingMenuWidth = workspaceRowRestingMenuWidth(fontSize, statusWidth);
  return mode === "pointer" && visibleWidth >= restingMenuWidth
    ? Math.max(steppedWidth, restingMenuWidth)
    : steppedWidth;
}

export function resolveWorkspaceRowBudget(input: WorkspaceRowBudgetInput) {
  const {
    width,
    fontSize,
    depth,
    mode,
    scheduled,
    optionalWidth = 0,
    statusWidth = DESKTOP_STATUS_WIDTH,
  } = input;
  const space = workspaceRowSpace(width, fontSize, mode, statusWidth);
  const scheduledWidth = scheduled ? space.scheduleWidth : 0;
  const appliedDepth = Math.min(depth, space.depthLimit);
  const info = { ...input.info };
  let infoWidth = INFO_PRIORITY.filter((mark) => info[mark]).length * ICON_SLOT;
  const remaining =
    width -
    space.baseWidth -
    appliedDepth * SIDEBAR_INDENT_UNIT -
    scheduledWidth -
    space.menuWidth -
    optionalWidth;
  const hidden: WorkspaceInformationalMark[] = [];
  for (const mark of INFO_PRIORITY) {
    if (infoWidth <= remaining) break;
    if (!info[mark]) continue;
    info[mark] = false;
    hidden.push(mark);
    infoWidth -= ICON_SLOT;
  }
  return {
    depth: appliedDepth,
    titleWidth: space.titleWidth,
    titleGap: space.titleGap,
    rowInset: space.rowInset,
    overlayMenu: space.overlayMenu,
    info,
    hidden,
  };
}

export const SidebarProjectDepthContext = createContext({ logical: 0, applied: 0 });

export const SidebarWorkspaceMetricsContext = createContext<{
  fontSize: number;
  statusWidth: number;
}>({
  fontSize: FONT_SIZE.base,
  statusWidth: DESKTOP_STATUS_WIDTH,
});

export const SidebarWorkspaceBudgetContext = createContext<{
  layout: ReturnType<typeof resolveWorkspaceRowBudget>;
  hiddenLabels: readonly string[];
  checklistProgress: ChecklistProgress | null;
} | null>(null);

export function useWorkspaceRowDepthLimit() {
  const width = useSidebarWidth();
  const { fontSize, statusWidth } = useContext(SidebarWorkspaceMetricsContext);
  const mode = useWorkspaceRowMode();
  return workspaceRowDepthLimit(width, fontSize, mode, statusWidth);
}

export function useWorkspaceRowMode(): WorkspaceRowMode {
  const touch = useVortonTouch();
  if (!touch) return "pointer";
  return isWeb ? "touch-web" : "touch-native";
}

export function useSidebarWorkspaceBudget() {
  return useContext(SidebarWorkspaceBudgetContext);
}
