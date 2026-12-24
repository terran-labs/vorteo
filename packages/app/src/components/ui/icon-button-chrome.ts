import { createContext, useCallback, useContext } from "react";
import type { StyleProp, ViewStyle } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { HEADER_CONTROL_HEIGHT } from "@/components/ui/control-geometry";
import { ICON_SIZE } from "@/styles/theme";
import { readThemeAffordance, useIsHairlineAffordance } from "@/appearance/shape";
import { hoverStyle } from "@/styles/hover";

export { extraMutedIconColorMapping, mutedIconColorMapping } from "@/components/ui/icon-color";

export type IconButtonChromeSize = "large" | "small";

const SMALL_ICON_BUTTON_SIZE = 20;
/** Width and height of a large icon button on compact layouts. */
export const COMPACT_LARGE_ICON_BUTTON_SIZE = 32;
const COMPACT_SMALL_ICON_BUTTON_SIZE = 32;

export interface IconButtonChromeState {
  /**
   * @deprecated Ignored. Hover is browser-owned CSS `:hover`, so the highlight clears when a click
   * moves the button out from under a resting cursor. Accepted so Pressable state objects still fit.
   */
  hovered?: boolean;
  pressed?: boolean;
  open?: boolean;
  active?: boolean;
}

function resolveIconButtonFrame(size: IconButtonChromeSize, compact: boolean) {
  if (size === "large") return styles.large;
  return compact ? styles.smallCompact : styles.small;
}

interface IconButtonChromeOptions {
  size: IconButtonChromeSize;
  state?: IconButtonChromeState;
  compact?: boolean;
  disabled?: boolean;
  /** A circular hitbox and highlight, for buttons inside a pill-shaped container. */
  round?: boolean;
  style?: StyleProp<ViewStyle>;
  /**
   * Sidebar chrome: hover and press use the sidebar rows' quiet hover fill and the current
   * page uses their selected fill, instead of the brighter shared highlight.
   */
  sidebar?: boolean;
  /**
   * A quiet resting frame for hairline themes. Defaults to the active theme's affordance; the hook
   * passes it reactively.
   */
  hairline?: boolean;
}

/** "sidebar" gives icon actions the sidebar rows' calmer hover and selected fills. */
export type IconButtonChromeScope = "default" | "header-island" | "header-hairline" | "sidebar";

export const headerHairlineTargetSize = { width: 44, height: 44 } as const;

/** A theme with a docked frame frames a compact header's buttons; every other theme keeps the islands. */
export function compactHeaderChromeScope(docked: boolean): IconButtonChromeScope {
  return docked ? "header-hairline" : "header-island";
}

const IconButtonChromeContext = createContext<IconButtonChromeScope>("default");

/** A container owns the chrome of its icon actions, including custom menu and badge triggers. */
export const IconButtonChromeProvider = IconButtonChromeContext.Provider;

export function useIconButtonChromeScope(): IconButtonChromeScope {
  return useContext(IconButtonChromeContext);
}

export function iconButtonHairlineFrameStyle(state: IconButtonChromeState): StyleProp<ViewStyle> {
  return [
    styles.hairlineFrame,
    state.pressed || state.open || state.active ? styles.highlighted : null,
  ];
}

/** The same state callback works with Pressable, TooltipTrigger, and DropdownMenuTrigger. */
export function useIconButtonChromeStyle({
  size,
  compact,
  disabled,
  round,
  style,
  active,
  insetHeaderFrame = false,
}: Omit<IconButtonChromeOptions, "state"> & { active?: boolean; insetHeaderFrame?: boolean }) {
  const scope = useIconButtonChromeScope();
  const hairline = useIsHairlineAffordance();
  return useCallback(
    (state: IconButtonChromeState) => {
      const interaction = { ...state, active: active || state.active };
      if (scope === "header-hairline") {
        // The child can supply the frame. By default the target supplies its own visible outline.
        return [
          styles.hairlineTarget,
          !insetHeaderFrame && styles.hairlineOutline,
          !insetHeaderFrame && highlightStyle(interaction, false, Boolean(disabled)),
          style,
          disabled && styles.disabled,
        ];
      }
      return iconButtonChromeStyle({
        size: scope === "header-island" ? "large" : size,
        compact,
        disabled,
        round: scope === "header-island" || round,
        style,
        sidebar: scope === "sidebar",
        hairline,
        state: interaction,
      });
    },
    [scope, size, compact, disabled, round, style, active, hairline, insetHeaderFrame],
  );
}

/** Shared hitbox and interaction chrome for icon-only header and toolbar controls. */
export function iconButtonChromeStyle({
  size,
  state,
  compact = false,
  disabled = false,
  round = false,
  style,
  sidebar = false,
  hairline = readThemeAffordance() === "hairline",
}: IconButtonChromeOptions): StyleProp<ViewStyle> {
  return [
    resolveIconButtonFrame(size, compact),
    hairline ? styles.hairlineResting : null,
    round ? styles.round : null,
    style,
    highlightStyle(state, sidebar, disabled),
    disabled ? styles.disabled : null,
  ];
}

/**
 * Pressed, open and active fills come from JS state; hover is a CSS `:hover` entry. `:hover`
 * outranks the base class whatever the array order, so the hover entry is left out whenever a
 * pressed, open, active or disabled fill must win.
 */
function highlightStyle(
  state: IconButtonChromeState | undefined,
  sidebar: boolean,
  disabled: boolean,
) {
  const engaged = state?.pressed || state?.open;
  if (!sidebar) {
    if (state?.active || engaged) return styles.highlighted;
    return disabled ? null : styles.highlightOnHover;
  }
  if (state?.active) return styles.sidebarSelected;
  if (engaged) return styles.sidebarHovered;
  return disabled ? null : styles.sidebarHoverOnHover;
}

/** Frame-only form for non-interactive placeholders that must preserve header alignment. */
export function iconButtonChromeFrameStyle(
  size: IconButtonChromeSize,
  compact = false,
): StyleProp<ViewStyle> {
  return resolveIconButtonFrame(size, compact);
}

export function iconButtonChromeGlyphSize(size: IconButtonChromeSize, compact = false): number {
  if (size === "large") return ICON_SIZE.md;
  return compact ? 18 : 14;
}

export function smallIconButtonChromeFrameSize(compact = false): number {
  return compact ? COMPACT_SMALL_ICON_BUTTON_SIZE : SMALL_ICON_BUTTON_SIZE;
}

const styles = StyleSheet.create((theme) => ({
  large: {
    width: {
      xs: COMPACT_LARGE_ICON_BUTTON_SIZE,
      md: HEADER_CONTROL_HEIGHT,
    },
    height: {
      xs: COMPACT_LARGE_ICON_BUTTON_SIZE,
      md: HEADER_CONTROL_HEIGHT,
    },
    padding: 0,
    borderRadius: theme.shape.controlRadius,
    alignItems: "center",
    justifyContent: "center",
    flexShrink: 0,
    outlineWidth: 0,
    outlineColor: "transparent",
  },
  small: {
    width: SMALL_ICON_BUTTON_SIZE,
    height: SMALL_ICON_BUTTON_SIZE,
    padding: 0,
    borderRadius: theme.shape.controlRadius,
    alignItems: "center",
    justifyContent: "center",
    flexShrink: 0,
    outlineWidth: 0,
    outlineColor: "transparent",
  },
  smallCompact: {
    width: COMPACT_SMALL_ICON_BUTTON_SIZE,
    height: COMPACT_SMALL_ICON_BUTTON_SIZE,
    padding: 0,
    borderRadius: theme.shape.controlRadius,
    alignItems: "center",
    justifyContent: "center",
    flexShrink: 0,
    outlineWidth: 0,
    outlineColor: "transparent",
  },
  round: {
    borderRadius: theme.borderRadius.full,
  },
  hairlineTarget: {
    ...headerHairlineTargetSize,
    padding: 0,
    alignItems: "center",
    justifyContent: "center",
    flexShrink: 0,
    outlineWidth: 0,
    outlineColor: "transparent",
  },
  hairlineOutline: {
    borderRadius: theme.borderRadius.lg,
    borderWidth: theme.borderWidth[1],
    borderColor: theme.colors.controlBorder,
    backgroundColor: theme.colors.surface1,
  },
  hairlineFrame: {
    width: COMPACT_LARGE_ICON_BUTTON_SIZE,
    height: COMPACT_LARGE_ICON_BUTTON_SIZE,
    alignItems: "center",
    justifyContent: "center",
    borderRadius: theme.borderRadius.lg,
    borderWidth: theme.borderWidth[1],
    borderColor: theme.colors.controlBorder,
    backgroundColor: theme.colors.surface1,
  },
  // Interactive buttons only; the frame-only placeholders never draw it.
  hairlineResting: {
    backgroundColor: theme.colors.iconButtonRestingBackground,
    borderWidth: theme.borderWidth[1],
    borderColor: theme.colors.iconButtonRestingBorder,
  },
  highlighted: {
    backgroundColor: theme.colors.interactionHighlight,
  },
  highlightOnHover: hoverStyle({ backgroundColor: theme.colors.interactionHighlight }),
  sidebarHovered: { backgroundColor: theme.colors.surfaceSidebarHover },
  sidebarHoverOnHover: hoverStyle({ backgroundColor: theme.colors.surfaceSidebarHover }),
  sidebarSelected: { backgroundColor: theme.colors.surfaceSidebarSelected },
  disabled: {
    opacity: theme.opacity[50],
  },
}));
