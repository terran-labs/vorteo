import { EXPLORER_WORKSPACE_MIN_WIDTH } from "@/components/explorer-sidebar-layout";
import { SETTINGS_DESKTOP_SPLIT_MIN_WIDTH, DESKTOP_TRAFFIC_LIGHT_WIDTH } from "@/constants/layout";
import { MAX_SIDEBAR_WIDTH, MIN_SIDEBAR_WIDTH } from "@/stores/panel-store";
import {
  COMPACT_LABELED_SIDEBAR_WIDTH,
  COMPACT_SIDEBAR_WIDTH,
  SIDEBAR_COMPACT_SNAP_WIDTH,
  SIDEBAR_OUTER_GAP,
} from "@/stores/panel-store/state";

const MIN_DESKTOP_CENTER_WIDTH = 400;

/** Pages without a host in their address that keep the sidebar, its shortcuts and its gestures. */
const APP_CHROME_PAGES: ReadonlySet<string> = new Set([
  "/open-project",
  "/new",
  "/sessions",
  "/schedules",
  "/questions",
  "/tasks",
  "/build-queue",
  "/dashboard",
  "/usage",
]);

export function isAppChromePage(pathname: string): boolean {
  return APP_CHROME_PAGES.has(pathname);
}

export function resolveDesktopSidebarVisibility(input: {
  chromeEnabled: boolean;
  isCompactLayout: boolean;
  isMounted: boolean;
  isOpen: boolean;
  canShare: boolean;
}): boolean {
  return (
    input.chromeEnabled &&
    !input.isCompactLayout &&
    input.isMounted &&
    input.isOpen &&
    input.canShare
  );
}

export function resolveDesktopAppChromeLayout(input: {
  desktopSidebarRendered: boolean;
  hasTopLeftWindowControls: boolean;
  sidebarControlsEnabled: boolean;
}) {
  const sidebarOwnsTopLeft = input.desktopSidebarRendered && input.hasTopLeftWindowControls;
  let sidebarToggleOwner: "none" | "window" | "content" = "none";
  if (input.sidebarControlsEnabled) {
    sidebarToggleOwner = input.hasTopLeftWindowControls ? "window" : "content";
  }
  return {
    sidebarCorners: sidebarOwnsTopLeft ? ("top-left" as const) : ("none" as const),
    contentCorners: sidebarOwnsTopLeft ? ("top-right" as const) : ("both" as const),
    sidebarToggleOwner,
  };
}

function resolveDesktopPanelWidth(input: {
  requestedWidth: number;
  viewportWidth: number;
  minimumWidth: number;
  maximumWidth: number;
}): number {
  "worklet";
  const maximumVisibleWidth = Math.max(
    input.minimumWidth,
    Math.min(
      input.maximumWidth,
      input.viewportWidth - MIN_DESKTOP_CENTER_WIDTH - SIDEBAR_OUTER_GAP * 2,
    ),
  );
  return Math.max(input.minimumWidth, Math.min(maximumVisibleWidth, input.requestedWidth));
}

export function resolveDesktopSidebarWidth(input: {
  requestedWidth: number;
  viewportWidth: number;
  compact?: boolean;
  narrow?: boolean;
  hasTopLeftWindowControls?: boolean;
}): number {
  "worklet";
  if (input.compact)
    return input.hasTopLeftWindowControls
      ? Math.max(COMPACT_SIDEBAR_WIDTH, DESKTOP_TRAFFIC_LIGHT_WIDTH)
      : COMPACT_SIDEBAR_WIDTH;
  if (!input.narrow && input.requestedWidth <= SIDEBAR_COMPACT_SNAP_WIDTH)
    return COMPACT_SIDEBAR_WIDTH;
  return resolveDesktopPanelWidth({
    ...input,
    requestedWidth: input.narrow ? COMPACT_LABELED_SIDEBAR_WIDTH : input.requestedWidth,
    minimumWidth: MIN_SIDEBAR_WIDTH,
    maximumWidth: MAX_SIDEBAR_WIDTH,
  });
}

/**
 * Whether the desktop sidebar shows the rail. A saved collapse does; so does an expansion whose
 * resolved width leaves no room past the snap width, as in a narrow window, where the expanded
 * toolbar could not fit its fixed controls. One decision for the panel and its buttons.
 */
export function resolveDesktopSidebarCompact(input: {
  savedCompact: boolean;
  expandedWidth: number;
}): boolean {
  return input.savedCompact || input.expandedWidth <= SIDEBAR_COMPACT_SNAP_WIDTH;
}

/** Whether expanding the sidebar would leave it room past the snap width in this window. */
export function desktopSidebarHasRoomToExpand(input: {
  requestedWidth: number;
  viewportWidth: number;
  narrow?: boolean;
  hasTopLeftWindowControls?: boolean;
}): boolean {
  return !resolveDesktopSidebarCompact({
    savedCompact: false,
    expandedWidth: resolveDesktopSidebarWidth(input),
  });
}

export function resolveDesktopAppContentMinimum(input: {
  isSettingsRoute: boolean;
  explorerVisible?: boolean;
}): number {
  if (input.isSettingsRoute) return SETTINGS_DESKTOP_SPLIT_MIN_WIDTH;
  return input.explorerVisible ? EXPLORER_WORKSPACE_MIN_WIDTH : 0;
}

export function canDesktopAppSidebarShare(input: {
  contentMinimumWidth: number;
  requestedSidebarWidth: number;
  viewportWidth: number;
  compact?: boolean;
  narrow?: boolean;
  hasTopLeftWindowControls?: boolean;
}): boolean {
  return (
    input.viewportWidth -
      resolveDesktopSidebarWidth({
        requestedWidth: input.requestedSidebarWidth,
        viewportWidth: input.viewportWidth,
        compact: input.compact,
        narrow: input.narrow,
        hasTopLeftWindowControls: input.hasTopLeftWindowControls,
      }) -
      SIDEBAR_OUTER_GAP * 2 >=
    input.contentMinimumWidth
  );
}

/** The parts of the expanded desktop sidebar, top to bottom. */
export type DesktopSidebarPart = "toolbar" | "homePanel" | "list" | "footer";

/**
 * How the desktop sidebar groups its parts into panels. A floating frame draws one panel. A docked
 * frame draws two boxes on an expanded sidebar: the toolbar above the list and the footer. The
 * parts and their order are the same either way, and the collapsed rail is one panel in both.
 * With Home links as icons, the Home panel follows the toolbar, in the upper box when docked;
 * the rail has no room for it.
 */
export function resolveDesktopSidebarPanels(input: {
  docked: boolean;
  compact: boolean;
  homePanel?: boolean;
}): DesktopSidebarPart[][] {
  if (input.compact) return [["toolbar", "list", "footer"]];
  const top: DesktopSidebarPart[] = input.homePanel ? ["toolbar", "homePanel"] : ["toolbar"];
  if (!input.docked) return [[...top, "list", "footer"]];
  return [top, ["list", "footer"]];
}
