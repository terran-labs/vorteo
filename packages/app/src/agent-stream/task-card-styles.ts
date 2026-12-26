import { createContext } from "react";
import { StyleSheet } from "react-native-unistyles";
import type { SurfaceDepthLevel } from "@/styles/depth";
import {
  DOCKED_CARD_ACTION_SIZE,
  DOCKED_CARD_HEADER_HEIGHT,
  FLOATING_PANEL_CONTROL_HEIGHT,
} from "@/styles/floating-panel";
import { hoverStyle } from "@/styles/hover";
import {
  LIST_ROW_HEIGHT,
  LIST_ROW_SPACING,
  LIST_ROW_TOUCH_HEIGHT,
} from "@/styles/list-row-metrics";

/** True when an enclosing TaskCardHeader owns the full-width hover highlight across disclosure and actions. */
export const TaskCardHeaderHoverContext = createContext(false);

// Shared leading centerline for heading icons, row handles and journal markers.
export const TASK_CARD_ICON_CENTER = FLOATING_PANEL_CONTROL_HEIGHT / 2;
export const TASK_CARD_TOUCH_ICON_CENTER = TASK_CARD_ICON_CENTER;

export const TASK_CARD_BODY_INSET = 12;
export const TASK_CARD_BOTTOM_INSET = 8;
// Card rows share the sidebar's row rhythm so both columns keep one density.
export const TASK_CARD_ROW_HEIGHT = LIST_ROW_HEIGHT;
export const TASK_CARD_TOUCH_ROW_HEIGHT = LIST_ROW_TOUCH_HEIGHT;

export const taskCardStyles = StyleSheet.create((theme) => {
  const surface = {
    backgroundColor: theme.colors.surfacePanel,
    borderColor: theme.colors.cardBorder,
    borderWidth: theme.appearance !== null ? 0 : theme.borderWidth[1],
    borderRadius: theme.shape.panelRadius,
  };
  return {
    surface,
    // A card's level, applied only when the theme declares depth (see `taskCardDepthSurfaceStyle`).
    surfaceInstall: {
      backgroundColor: theme.colors.depthInstall,
      borderColor: theme.colors.depthInstallBorder,
    },
    surfaceWorkspace: {
      backgroundColor: theme.colors.depthWorkspace,
      borderColor: theme.colors.depthWorkspaceBorder,
    },
    surfaceThread: {
      backgroundColor: theme.colors.depthThread,
      borderColor: theme.colors.border,
    },
    surfaceCard: {
      backgroundColor: theme.colors.depthCard,
      borderColor: theme.colors.depthCardBorder,
      ...theme.depth.cardShadow,
      _web: { boxShadow: theme.depth.cardWebBoxShadow },
    },
    surfaceSubagent: {
      backgroundColor: theme.colors.depthSubagent,
      borderColor: theme.colors.depthSubagentBorder,
      ...theme.depth.subagentShadow,
      _web: { boxShadow: theme.depth.subagentWebBoxShadow },
    },
    // TaskCard adds the shared width-adaptive inset around headers and body content.
    scrollContent: { minHeight: 0, flexShrink: 1 },
    bodyContent: {
      paddingHorizontal: TASK_CARD_BODY_INSET,
      paddingVertical: theme.spacing[1],
      gap: LIST_ROW_SPACING,
    },
    // Secondary drag targets stay tall while reserving less horizontal space on touch.
    rowHandle: { width: 24, marginLeft: TASK_CARD_ICON_CENTER - 12, minHeight: 32 },
    touchRowHandle: { width: 32, marginLeft: TASK_CARD_ICON_CENTER - 16, minHeight: 44 },
    flushBody: { paddingHorizontal: 0 },
    // Restore prose clearance inside flush list bodies without shifting their controls.
    proseInset: { paddingHorizontal: TASK_CARD_BODY_INSET },
    proseEndInset: { paddingRight: TASK_CARD_BODY_INSET },
    fixedHeader: { flexShrink: 0 },
    headerDivider: {
      position: "absolute",
      left: 0,
      right: 0,
      bottom: 0,
      height: theme.borderWidth[1],
      backgroundColor: theme.colors.divider,
    },
    scrollBody: { minHeight: 0, flexShrink: 1, flexGrow: 0 },
    hiddenBody: { display: "none" },
    item: {
      minHeight: TASK_CARD_ROW_HEIGHT,
      paddingVertical: 0,
      gap: theme.spacing[1],
      justifyContent: "center",
    },
    separator: { borderTopWidth: theme.borderWidth[1], borderTopColor: theme.colors.divider },
    rowText: { color: theme.colors.foregroundMuted, fontSize: theme.fontSize.sm },
    actions: { flexDirection: "row", alignItems: "center", gap: 0, flexShrink: 0 },
    // Hairline themes space their framed heading actions apart.
    hairlineActions: { gap: 4 },
    headingAction: {
      borderRadius: theme.shape.panelRadius,
      height: FLOATING_PANEL_CONTROL_HEIGHT,
      minHeight: FLOATING_PANEL_CONTROL_HEIGHT,
      paddingVertical: 0,
      flexShrink: 0,
    },
    headingInfoText: {
      color: theme.colors.foreground,
      fontSize: theme.fontSize.base,
      maxWidth: 280,
      lineHeight: theme.fontSize.base * 1.4,
    },
    headingActionText: { fontSize: theme.fontSize.sm },
    actionInset: { paddingRight: theme.spacing[1] },
    iconAction: {
      width: FLOATING_PANEL_CONTROL_HEIGHT,
      height: FLOATING_PANEL_CONTROL_HEIGHT,
      minHeight: FLOATING_PANEL_CONTROL_HEIGHT,
      paddingHorizontal: 0,
      paddingVertical: 0,
      borderRadius: theme.shape.panelRadius,
    },
    touchAction: { width: 44, height: 44, minWidth: 44, minHeight: 44 },
    // A sunken well, so an active mode toggle reads as a button held down.
    selectedAction: {
      borderColor: theme.colors.controlBorder,
      boxShadow: "inset 0 1px 3px rgba(0, 0, 0, 0.45)",
    },
    header: {
      flexDirection: "row",
      alignItems: "center",
      height: FLOATING_PANEL_CONTROL_HEIGHT,
      gap: 0,
      flexShrink: 0,
    },
    // Matches the left sidebar's single-line row density so collapsible sidebar sections never shift vertically.
    compactRowHeader: { height: LIST_ROW_HEIGHT },
    // A docked card insets its header, so the highlight keeps its own corners there.
    headerInteractive: {
      borderRadius: theme.docked ? theme.borderRadius.lg : theme.shape.panelRadius,
    },
    headerHoverable: hoverStyle({ backgroundColor: theme.colors.cardHeaderHover }),
    staticHeader: { paddingHorizontal: TASK_CARD_ICON_CENTER - 10, gap: theme.spacing[2] },
    touchStaticHeader: { paddingHorizontal: 12 },
    touchHeader: { height: 44 },
    // Docked frame: compact card headers and heading actions with the theme's control corners.
    dockedHeader: { height: DOCKED_CARD_HEADER_HEIGHT, borderRadius: theme.shape.controlRadius },
    dockedAccordionTrigger: { height: DOCKED_CARD_HEADER_HEIGHT },
    dockedHeadingAction: {
      borderRadius: theme.shape.controlRadius,
      height: DOCKED_CARD_ACTION_SIZE,
      minHeight: DOCKED_CARD_ACTION_SIZE,
    },
    // A framed icon action for hairline themes, at rest as well as on hover.
    hairlineIconAction: {
      width: DOCKED_CARD_ACTION_SIZE,
      height: DOCKED_CARD_ACTION_SIZE,
      minHeight: DOCKED_CARD_ACTION_SIZE,
      borderRadius: theme.shape.controlRadius,
      backgroundColor: theme.colors.iconButtonRestingBackground,
      borderWidth: theme.borderWidth[1],
      borderColor: theme.colors.iconButtonRestingBorder,
    },
    dockedIconAction: {
      width: DOCKED_CARD_ACTION_SIZE,
      height: DOCKED_CARD_ACTION_SIZE,
      minHeight: DOCKED_CARD_ACTION_SIZE,
      borderRadius: theme.shape.controlRadius,
    },
    touchAccordionTrigger: { height: 44 },
    accordionTrigger: {
      // The enclosing disclosure owns horizontal flex; this button has a fixed height.
      flexShrink: 0,
      minWidth: 0,
      height: FLOATING_PANEL_CONTROL_HEIGHT,
      flexDirection: "row",
      alignItems: "center",
      gap: theme.spacing[2],
    },
    title: { flex: 1, minWidth: 0 },
    heading: {
      lineHeight: Math.max(16, Math.round(theme.fontSize.sm * 1.4)),
      color: theme.colors.foreground,
      fontSize: theme.fontSize.sm,
      fontWeight: theme.fontWeight.medium,
    },
  };
});

/**
 * The surface of a card at a depth level (`card` when unset), over `taskCardStyles.surface`. Null unless the theme
 * declares depth, so a theme without it paints every card the same, whatever its level.
 */
export function taskCardDepthSurfaceStyle(depth: SurfaceDepthLevel | undefined, declared: boolean) {
  if (!declared) return null;
  switch (depth) {
    case "install":
      return taskCardStyles.surfaceInstall;
    case "workspace":
      return taskCardStyles.surfaceWorkspace;
    case "thread":
      return taskCardStyles.surfaceThread;
    case "card":
    case undefined:
      return taskCardStyles.surfaceCard;
    case "subagent":
      return taskCardStyles.surfaceSubagent;
  }
}
