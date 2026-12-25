import {
  getAppearanceDefinition,
  type AppearanceId,
  type AppearanceDefinition,
} from "./appearance-catalog";
import { hexColorWithAlpha, opaqueHexColor } from "@/utils/color";
import { Platform } from "react-native";
import { resolveAppearanceFont } from "./appearance-font";
import { resolveThemeDepth, type DeclaredDepth } from "./depth";
import { darkHighlightColors, lightHighlightColors } from "@getpaseo/highlight/colors";

/** Internal rules retain the border hue at just over half its opacity. */
function internalDividerColor(border: string): string {
  if (border.startsWith("rgba(")) {
    return border.replace(/,\s*([\d.]+)\)$/, (_, alpha: string) => `,${Number(alpha) * 0.55})`);
  }
  return hexColorWithAlpha(border, 0.55);
}

export const LOADING_INDICATOR = {
  small: 20,
  large: 48,
  smallStroke: 1,
  largeStroke: 1.5,
} as const;

export const EXECUTION_ENVIRONMENT_COLORS = {
  container: "#7CB68B",
  host: "#E6B566",
} as const;

export const baseColors = {
  // Base colors
  white: "#ffffff",
  black: "#000000",

  // Zinc scale (primary gray palette)
  zinc: {
    50: "#fafafa",
    100: "#f4f4f5",
    200: "#e4e4e7",
    300: "#d4d4d8",
    400: "#a1a1aa",
    500: "#71717a",
    600: "#52525b",
    700: "#3f3f46",
    800: "#27272a",
    850: "#1a1a1d",
    900: "#18181b",
    950: "#121214",
  },

  // Gray scale
  gray: {
    50: "#f9fafb",
    100: "#f3f4f6",
    200: "#e5e7eb",
    300: "#d1d5db",
    400: "#9ca3af",
    500: "#6b7280",
    600: "#4b5563",
    700: "#374151",
    800: "#1f2937",
    900: "#111827",
  },

  // Slate scale
  slate: {
    200: "#e2e8f0",
  },

  // Blue scale
  blue: {
    50: "#eff6ff",
    100: "#dbeafe",
    200: "#bfdbfe",
    300: "#93c5fd",
    400: "#60a5fa",
    500: "#3b82f6",
    600: "#2563eb",
    700: "#1d4ed8",
    800: "#1e40af",
    900: "#1e3a8a",
    950: "#172554",
  },

  // Green scale
  green: {
    100: "#dcfce7",
    200: "#bbf7d0",
    400: "#4ade80",
    500: "#22c55e",
    600: "#16a34a",
    800: "#166534",
    900: "#14532d",
  },

  // Red scale
  red: {
    100: "#fee2e2",
    200: "#fecaca",
    300: "#fca5a5",
    500: "#ef4444",
    600: "#dc2626",
    800: "#991b1b",
    900: "#7f1d1d",
  },

  // Teal scale
  teal: {
    200: "#99f6e4",
  },

  // Amber scale
  amber: {
    500: "#f59e0b",
    700: "#b45309",
  },

  // Yellow scale
  yellow: {
    400: "#fbbf24",
  },

  // Purple scale
  purple: {
    500: "#a855f7",
    600: "#9333ea",
  },

  // Orange scale
  orange: {
    500: "#f97316",
    600: "#ea580c",
  },
} as const;

// Diff colors — the +/- inside a diff view, where the color *is* the signal and has to
// survive being scanned line by line, so it stays saturated. Light uses muted tones, dark
// uses the brighter palette values.
//
// A diff *stat* — the "+12 −3" footnote next to a title — is not this. It is a status
// signal, so it uses statusSuccess/statusDanger below rather than a tier of its own.
const lightDiffColors = {
  diffAddition: "#15803d", // green-700 — readable on white without screaming
  diffDeletion: "#b91c1c", // red-700
};

const darkDiffColors = {
  diffAddition: "#4ade80", // green-400
  diffDeletion: "#ef4444", // red-500
};

// Status colors — semantic signals for success/danger/warning/merged. There is exactly one
// token per signal, and every status surface uses it: PR state icons, CI check icons and
// pies, diff stats, file-change icons, status badges, usage bars. Status *dots* are the
// exception and have their own band below. A surface does not otherwise get a quieter or
// louder variant of a status color because of where it sits — if a dense list feels loud,
// that is a density or weight problem, not a color problem.
//
// The level is set by the densest consumer, the sidebar workspace list: quiet enough that a
// column of green checks reads as one line of subtitle and the single red row still stands
// out, saturated enough to name the state on its own. Every other surface follows it.
//
// Normalized, not hand-picked. Every color below shares one lightness and one chroma; only
// the hue changes, and each hue is the one that family already had. Chroma is a fixed
// fraction of what sRGB allows at that lightness and hue, because the gamut is lopsided —
// amber runs out of room long before red does, so a literal equal-chroma set leaves amber
// flat and red screaming. Equal fractions is what makes four hues read as one family.
// Regenerate with the same rule rather than nudging one value.
//
// Hues are fixed per family across both themes: success 150, danger 27, warning 70.5,
// merged 300.
const lightStatusColors = {
  // The L=0.50, 60%-chroma set (#3e704a, #9d433b, #7b5d39, #7347af) darkened by the same
  // factor, so badge text on its own 12% tint clears 4.5:1 on every light surface (was 3.83).
  statusSuccess: "#346340",
  statusDanger: "#8f3a33",
  statusWarning: "#6c5131",
  statusMerged: "#6640a0",
};

const darkStatusColors = {
  // L=0.70, chroma 55% of gamut max
  statusSuccess: "#6cb17b",
  statusDanger: "#d8847b",
  statusWarning: "#c09664",
  statusMerged: "#a890d5",
};

// Status tints — the fill of a status badge. The status color itself at low opacity, so a
// badge takes its state's hue from the same source as its text and never drifts from it.
// Dark surfaces swallow more of the tint, so the dark band runs a little stronger.
function statusTints(colors: typeof lightStatusColors, alphaHex: string) {
  return {
    statusSuccessTint: `${opaqueHexColor(colors.statusSuccess)}${alphaHex}`,
    statusDangerTint: `${opaqueHexColor(colors.statusDanger)}${alphaHex}`,
    statusWarningTint: `${opaqueHexColor(colors.statusWarning)}${alphaHex}`,
  };
}

const lightStatusTints = statusTints(lightStatusColors, "1f"); // 12%
const darkStatusTints = statusTints(darkStatusColors, "29"); // 16%

// Status *dot* colors — the small filled discs on a sidebar row, and the glyphs that stand in
// for them. Same four hues and the same generation rule as the status colors above, but its
// own band, because a dot is doing a different job than a check icon or a host badge.
//
// A dot is 6pt of solid color with no shape to read and no label attached. At the status
// band's lightness the dots read dimmer than the static text and icons beside them on the same
// row, which is backwards — the dot is the row's state. The loudness comes from chroma: 90% of
// gamut max against the status family's 55-60%.
//
// Lightness is set by hue separation, not by distance from the surface. A dark dot on a light
// surface has plenty of contrast but the four hues collapse into each other at 6pt — dark green,
// dark red, dark amber and dark blue all read as "dark blob", and the point of the dot is telling
// them apart at a glance. So the light band runs as bright as the contrast floor allows: L=0.62
// is the last step where all four clear 3:1 against the sidebar's surface2 (success is the
// binding one at 3.10, and drops under 3 by L=0.64), which is WCAG's non-text minimum for a
// control that carries state.
//
// All four move together. A dot matching its siblings in lightness and chroma says only which
// state the row is in; one that does not says "this row matters more", which is a claim the
// color has no business making. Regenerate the set, never one hue.
//
// 90% and not 100%: at the gamut edge the lopsidedness is worst — green reaches C=0.215 while
// blue manages 0.116 — so the set stops reading as one family and green wins. Red running out
// of chroma as lightness climbs is what caps the dark band at L=0.72; higher turns the failed
// dot pink, and the light band pastels out the same way just above its own cap. Running is blue
// at hue 250, clear of identity-colors' blue at 256.6. It is no longer a status: Working marks are
// grey (see statusMarkColor), and the hue survives as a chart and meter accent.
const lightStatusDotColors = {
  // L=0.62, chroma 90% of gamut max
  statusDotSuccess: "#299f51",
  statusDotDanger: "#f12e2f",
  statusDotWarning: "#b37824",
  statusDotRunning: "#268ae0",
};

const darkStatusDotColors = {
  // L=0.72, chroma 90% of gamut max
  statusDotSuccess: "#35c264",
  statusDotDanger: "#f7796d",
  statusDotWarning: "#db932e",
  statusDotRunning: "#5caaf6",
};

// Signal tokens — the small status marks beside a title: a diff stat, a CI or service footnote,
// a merged pull-request glyph, the context meter. The built-in appearances keep them in the text
// tones, so a row's marks read as one quiet line; a plugin theme may map them to its status family
// through `coloredSignalColors`. `artworkFilter` is the CSS filter over a project's own icon artwork.
function quietSignalColors(muted: string, extraMuted: string) {
  return {
    footnoteSuccess: extraMuted,
    footnoteDanger: extraMuted,
    footnoteWarning: extraMuted,
    glyphSuccess: muted,
    glyphDanger: muted,
    glyphWarning: muted,
    glyphMerged: muted,
    artworkFilter: "grayscale(1)",
  };
}

/** The signal tokens in a status family, for a plugin theme whose marks should carry status. */
export function coloredSignalColors(
  colors: typeof lightStatusColors,
): Omit<ReturnType<typeof quietSignalColors>, "artworkFilter"> {
  return {
    footnoteSuccess: colors.statusSuccess,
    footnoteDanger: colors.statusDanger,
    footnoteWarning: colors.statusWarning,
    glyphSuccess: colors.statusSuccess,
    glyphDanger: colors.statusDanger,
    glyphWarning: colors.statusWarning,
    glyphMerged: colors.statusMerged,
  };
}

export interface LightThemeConfig {
  surface0: string;
  surface1: string;
  surface2: string;
  surface3: string;
  surface4: string;
  surfaceDiffEmpty: string;
  surfaceSidebar: string;
  foreground: string;
  foregroundMuted: string;
  foregroundExtraMuted: string;
  border: string;
  borderAccent: string;
  accent: string;
  accentBright: string;
  // The primary button's hover fill; defaults to the brighter accent.
  accentHover?: string;
  // Accent-coloured text; defaults to the accent in light themes and its brighter variant in dark.
  accentText?: string;
  accentForeground?: string;
  primary: string;
  primaryForeground: string;
  destructive: string;
  terminalBlack: string;
  terminalBrightBlack: string;
  ring: string;
}

const lightTerminalAnsi = {
  red: "#dc2626",
  green: "#16a34a",
  yellow: "#ca8a04",
  blue: "#2563eb",
  magenta: "#9333ea",
  cyan: "#0891b2",
  white: "#ffffff",
  brightRed: "#ef4444",
  brightGreen: "#22c55e",
  brightYellow: "#f59e0b",
  brightBlue: "#3b82f6",
  brightMagenta: "#a855f7",
  brightCyan: "#06b6d4",
  brightWhite: "#fafafa",
} as const;

export function buildLightSemanticColors(tint: LightThemeConfig) {
  return {
    surface0: tint.surface0,
    surface1: tint.surface1,
    surface2: tint.surface2,
    surface3: tint.surface3,
    surface4: tint.surface4,
    surfaceDiffEmpty: tint.surfaceDiffEmpty,
    surfaceSidebar: tint.surfaceSidebar,
    surfaceSidebarHover: tint.surface3,
    surfaceSidebarSelected: tint.surface4,
    // The active workspace tab and the cards' surface. Each defaults to what those used before;
    // a theme may tint selection or lift the cards without touching anything else.
    surfaceSelectedTab: tint.surface2,
    surfacePanel: tint.surfaceSidebar,
    surfaceWorkspace: tint.surface0,
    userMessageBackground: tint.surface3,
    composerBackground: tint.surface1,
    interactionHighlight: "rgba(0, 0, 0, 0.06)",

    foreground: tint.foreground,
    foregroundMuted: tint.foregroundMuted,
    foregroundExtraMuted: tint.foregroundExtraMuted,
    ...quietSignalColors(tint.foregroundMuted, tint.foregroundExtraMuted),

    border: tint.border,
    divider: internalDividerColor(tint.border),
    borderAccent: tint.borderAccent,

    accent: tint.accent,
    accentSubtle: hexColorWithAlpha(tint.accent, 0.13),
    accentSubtleHovered: hexColorWithAlpha(tint.accent, 0.2),
    accentBright: tint.accentBright,
    accentHover: tint.accentHover ?? tint.accentBright,
    accentText: tint.accentText ?? tint.accent,
    accentForeground: tint.accentForeground ?? tint.surface0,

    destructive: tint.destructive,
    destructiveForeground: tint.surface0,
    success: tint.accent,
    successForeground: tint.surface0,

    background: tint.surface0,
    popover: tint.surface0,
    popoverForeground: tint.foreground,
    primary: tint.primary,
    primaryForeground: tint.primaryForeground,
    secondary: tint.surface2,
    secondaryForeground: tint.foreground,
    muted: tint.surface2,
    mutedForeground: tint.foregroundMuted,
    accentBorder: tint.borderAccent,
    input: tint.surface2,
    ring: tint.ring,

    ...lightDiffColors,
    ...lightStatusColors,
    ...lightStatusTints,
    ...lightStatusDotColors,
    // A thread paused until its account's usage resets; a plugin theme may set `status.held`.
    statusDotHeld: lightStatusDotColors.statusDotWarning,

    terminal: {
      background: tint.surface0,
      foreground: tint.foreground,
      cursor: tint.foreground,
      cursorAccent: tint.surface0,
      selectionBackground: "rgba(0, 0, 0, 0.15)",
      selectionForeground: tint.foreground,
      black: tint.terminalBlack,
      ...lightTerminalAnsi,
      brightBlack: tint.terminalBrightBlack,
    },
  };
}

// ---------------------------------------------------------------------------
// Dark theme variant builder
// ---------------------------------------------------------------------------

export interface DarkThemeConfig {
  surface0: string;
  surface1: string;
  surface2: string;
  surface3: string;
  surface4: string;
  surfaceDiffEmpty: string;
  surfaceSidebar: string;
  foregroundMuted: string;
  foregroundExtraMuted: string;
  border: string;
  borderAccent: string;
  accent: string;
  accentBright: string;
  // The primary button's hover fill; defaults to the brighter accent.
  accentHover?: string;
  // Accent-coloured text; defaults to the accent in light themes and its brighter variant in dark.
  accentText?: string;
  accentForeground?: string;
  destructive: string;
  terminalBlack: string;
  terminalBrightBlack: string;
  foreground?: string;
  ring?: string;
}

const darkTerminalAnsi = {
  red: "#e07070",
  green: "#5dba80",
  yellow: "#d4a44a",
  blue: "#6a9de0",
  magenta: "#b07ad0",
  cyan: "#4aabb8",
  white: "#d4d4d8",
  brightRed: "#e89090",
  brightGreen: "#7ecf9a",
  brightYellow: "#e0be6e",
  brightBlue: "#8ab4e8",
  brightMagenta: "#c49ae0",
  brightCyan: "#6ec2cc",
  brightWhite: "#f0f0f2",
} as const;

export function buildDarkSemanticColors(tint: DarkThemeConfig) {
  const foreground = tint.foreground ?? "#fafafa";
  const ring = tint.ring ?? "#d4d4d8";
  return {
    surface0: tint.surface0,
    surface1: tint.surface1,
    surface2: tint.surface2,
    surface3: tint.surface3,
    surface4: tint.surface4,
    surfaceDiffEmpty: tint.surfaceDiffEmpty,
    surfaceSidebar: tint.surfaceSidebar,
    surfaceSidebarHover: tint.surface1,
    surfaceSidebarSelected: tint.surface2,
    // The active workspace tab and the cards' surface. Each defaults to what those used before;
    // a theme may tint selection or lift the cards without touching anything else.
    surfaceSelectedTab: tint.surface2,
    surfacePanel: tint.surfaceSidebar,
    surfaceWorkspace: tint.surface1,
    userMessageBackground: tint.surface3,
    composerBackground: tint.surface1,
    interactionHighlight: "rgba(255, 255, 255, 0.08)",

    foreground,
    foregroundMuted: tint.foregroundMuted,
    foregroundExtraMuted: tint.foregroundExtraMuted,
    ...quietSignalColors(tint.foregroundMuted, tint.foregroundExtraMuted),

    border: tint.border,
    divider: internalDividerColor(tint.border),
    borderAccent: tint.borderAccent,

    accent: tint.accent,
    accentSubtle: hexColorWithAlpha(tint.accent, 0.13),
    accentSubtleHovered: hexColorWithAlpha(tint.accent, 0.2),
    accentBright: tint.accentBright,
    accentHover: tint.accentHover ?? tint.accentBright,
    accentText: tint.accentText ?? tint.accentBright,
    accentForeground: tint.accentForeground ?? "#ffffff",

    destructive: tint.destructive,
    destructiveForeground: "#ffffff",
    success: tint.accent,
    successForeground: "#ffffff",

    // Legacy aliases (for gradual migration)
    background: tint.surface0,
    popover: tint.surface2,
    popoverForeground: foreground,
    primary: foreground,
    primaryForeground: tint.surface0,
    secondary: tint.surface2,
    secondaryForeground: foreground,
    muted: tint.surface2,
    mutedForeground: tint.foregroundMuted,
    accentBorder: tint.borderAccent,
    input: tint.surface2,
    ring,

    ...darkDiffColors,
    ...darkStatusColors,
    ...darkStatusTints,
    ...darkStatusDotColors,
    statusDotHeld: darkStatusDotColors.statusDotWarning,

    terminal: {
      background: tint.surface0,
      foreground,
      cursor: foreground,
      cursorAccent: tint.surface0,
      selectionBackground: "rgba(255, 255, 255, 0.2)",
      selectionForeground: foreground,
      black: tint.terminalBlack,
      ...darkTerminalAnsi,
      brightBlack: tint.terminalBrightBlack,
    },
  };
}

export const SPACING = {
  0: 0,
  0.5: 2,
  1: 4,
  1.5: 6,
  2: 8,
  3: 12,
  3.5: 14,
  4: 16,
  6: 24,
  7: 28,
  8: 32,
  12: 48,
  16: 64,
  20: 80,
  24: 96,
  32: 128,
} as const;

export const FONT_SIZE = {
  code: 12,
  content: 15,
  sm: 12,
  base: 14,
  lg: 16,
  xl: 18,
  "2xl": 20,
  "3xl": 22,
  "4xl": 26,
} as const;

/** Classic themes (Starship, Dark Star, Ember) scale typography by 1.1× so 100% zoom matches 110%. */
export const CLASSIC_THEME_FONT_SCALE = 1.1;

/** How much a theme enlarges the text sizes chosen in Settings. */
export function themeFontScale(theme: Pick<Theme, "appearance">): number {
  return theme.appearance ? CLASSIC_THEME_FONT_SCALE : 1;
}

/**
 * Scale the canonical `FONT_SIZE` ramp from the requested UI, content, and code sizes.
 * Classic themes apply `CLASSIC_THEME_FONT_SCALE` while plugin themes (e.g. Strata) stay at 1×.
 */
export function scaleThemeFontSize(
  uiBaseSize: number,
  contentSize: number,
  codeSize: number,
  themeScale = 1,
): Record<keyof typeof FONT_SIZE, number> {
  const r = (uiBaseSize * themeScale) / FONT_SIZE.base;
  return {
    sm: Math.round(FONT_SIZE.sm * r),
    base: Math.round(FONT_SIZE.base * r),
    lg: Math.round(FONT_SIZE.lg * r),
    xl: Math.round(FONT_SIZE.xl * r),
    "2xl": Math.round(FONT_SIZE["2xl"] * r),
    "3xl": Math.round(FONT_SIZE["3xl"] * r),
    "4xl": Math.round(FONT_SIZE["4xl"] * r),
    content: Math.round(contentSize * themeScale),
    code: Math.round(codeSize * themeScale),
  };
}

export const LINE_HEIGHT = {
  diff: 22,
} as const;

export const ICON_SIZE = {
  xs: 12,
  sm: 14,
  md: 16,
  lg: 20,
} as const;

export const ICON_STROKE_WIDTH = 1.5;

export const FONT_WEIGHT = {
  normal: "normal" as const,
  medium: "500" as const,
  semibold: "600" as const,
  bold: "bold" as const,
} as const;

export const BORDER_RADIUS = {
  none: 0,
  sm: 2,
  base: 4,
  md: 6,
  lg: 8,
  xl: 12,
  "2xl": 16,
  full: 9999,
} as const;

export const BORDER_WIDTH = {
  0: 0,
  1: 1,
  2: 2,
} as const;

export const OPACITY = {
  0: 0,
  50: 0.5,
  100: 1,
} as const;

// Platform default font stacks — copied verbatim from constants/theme.ts `Fonts`
// (sans -> ui, mono -> mono). These seed the dynamic `fontFamily` theme token and
// are the fallback an empty user-supplied family resolves to at apply time.
export const DEFAULT_UI_FONT_STACK: string = Platform.select({
  ios: "system-ui",
  default: "normal",
  web: "system-ui, -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif",
});

export const DEFAULT_MONO_FONT_STACK: string = Platform.select({
  ios: "ui-monospace",
  default: "monospace",
  web: "SFMono-Regular, Menlo, Monaco, Consolas, 'Liberation Mono', 'Courier New', monospace",
});

// Shape tokens — the sizes and corners of the chrome around content. Each field names exactly what
// it moves; controls not listed keep their own sizes. Every built-in appearance uses `VORTON_SHAPE`.
export interface ThemeShape {
  /** Corner radius of the floating panels (sidebar, card column) and the conversation task cards. */
  panelRadius: number;
  /** Corner radius of icon buttons, toolbar and sidebar footer buttons, split buttons and the settings search field. */
  controlRadius: number;
  /** Height of the sidebar toolbar and footer buttons and the settings search field. */
  sidebarControlHeight: number;
  /**
   * Height of the top toolbar: the workspace tab row, the settings sidebar header, the card column
   * header and the header row of full-screen pages on desktop.
   */
  headerHeight: number;
  /** Height of the split buttons in the top toolbar (commit, open in editor) and the workspace menu target. */
  splitButtonHeight: number;
  /** Height of a workspace tab. */
  tabHeight: number;
  /** Corner radius of a workspace tab. */
  tabRadius: number;
  /** Horizontal padding inside a workspace tab. */
  tabPaddingHorizontal: number;
  /** Gap between a workspace tab's icon and its label. The gap between tabs is fixed. */
  tabContentGap: number;
}

export const VORTON_SHAPE: ThemeShape = {
  panelRadius: 16,
  controlRadius: 16,
  sidebarControlHeight: 44,
  headerHeight: 48,
  splitButtonHeight: 40,
  tabHeight: 44,
  tabRadius: BORDER_RADIUS.full,
  tabPaddingHorizontal: 12,
  tabContentGap: 10,
};

/**
 * The shape a theme renders with. Touch and compact layouts keep `VORTON_SHAPE`, whatever the theme
 * authors, so primary targets stay 44px. On pointer layouts a compact shape's heights grow with the
 * interface text size, never past the default, so enlarged labels still fit.
 */
export function resolveThemeShape({
  shape,
  touch,
  uiBaseFontSize,
}: {
  shape: ThemeShape;
  touch: boolean;
  uiBaseFontSize: number;
}): ThemeShape {
  if (touch) return VORTON_SHAPE;
  const scale = uiBaseFontSize / FONT_SIZE.base;
  if (scale <= 1) return shape;
  const grow = (value: number, max: number) => Math.min(max, Math.round(value * scale));
  return {
    ...shape,
    sidebarControlHeight: grow(shape.sidebarControlHeight, VORTON_SHAPE.sidebarControlHeight),
    headerHeight: grow(shape.headerHeight, VORTON_SHAPE.headerHeight),
    splitButtonHeight: grow(shape.splitButtonHeight, VORTON_SHAPE.splitButtonHeight),
    tabHeight: grow(shape.tabHeight, VORTON_SHAPE.tabHeight),
  };
}

/**
 * How the panels sit in the window. `floating`: panels float on the window background with a gap
 * and rounded corners. `docked`: panels sit flush, separated by 1px lines, and the tab row and
 * headers take the sidebar tone. Frame only: every control is present, in the same order, either
 * way.
 */
export type ThemeChrome = "floating" | "docked";

/**
 * How clickable controls look at rest. `stock`: borderless until hovered. `hairline`: a quiet 1px
 * frame at rest, and passive counts and badges go flat so they do not read as buttons.
 */
export type ThemeAffordance = "stock" | "hairline";

// Chat and markdown content column; the appearance updater patches the user's width in.
export const DEFAULT_CONTENT_MAX_WIDTH = 820;

// `fontSize`, `fontFamily`, `lineHeight`, `shape`, and `contentMaxWidth` are deliberately widened to plain
// `number`/`string` (not narrowed by `as const`) so the appearance updater can patch
// them at runtime via `UnistylesRuntime.updateTheme`. The remaining tokens keep their
// literal types.
interface CommonTheme {
  spacing: typeof SPACING;
  fontSize: Record<keyof typeof FONT_SIZE, number>;
  fontFamily: { ui: string; mono: string; display: string };
  appearance: AppearanceDefinition | null;
  chrome: ThemeChrome;
  affordance: ThemeAffordance;
  shape: ThemeShape;
  lineHeight: Record<keyof typeof LINE_HEIGHT, number>;
  contentMaxWidth: number;
  iconSize: typeof ICON_SIZE;
  fontWeight: typeof FONT_WEIGHT;
  borderRadius: typeof BORDER_RADIUS;
  borderWidth: typeof BORDER_WIDTH;
  opacity: typeof OPACITY;
}

const commonTheme: CommonTheme = {
  spacing: SPACING,
  fontSize: FONT_SIZE,
  fontFamily: {
    ui: DEFAULT_UI_FONT_STACK,
    mono: DEFAULT_MONO_FONT_STACK,
    display: DEFAULT_UI_FONT_STACK,
  },
  appearance: null,
  chrome: "floating",
  affordance: "stock",
  shape: VORTON_SHAPE,
  lineHeight: LINE_HEIGHT,
  contentMaxWidth: DEFAULT_CONTENT_MAX_WIDTH,
  iconSize: ICON_SIZE,
  fontWeight: FONT_WEIGHT,
  borderRadius: BORDER_RADIUS,
  borderWidth: BORDER_WIDTH,
  opacity: OPACITY,
};

const darkShadow = {
  sm: {
    shadowColor: "rgba(0, 0, 0, 0.25)",
    shadowOffset: { width: 0, height: 2 },
    shadowRadius: 4,
    elevation: 2,
  },
  md: {
    shadowColor: "rgba(0, 0, 0, 0.20)",
    shadowOffset: { width: 0, height: 4 },
    shadowRadius: 8,
    elevation: 8,
  },
  lg: {
    shadowColor: "rgba(0, 0, 0, 0.40)",
    shadowOffset: { width: 0, height: 12 },
    shadowRadius: 24,
    elevation: 8,
  },
} as const;

export function buildDarkTheme(semanticColors: ReturnType<typeof buildDarkSemanticColors>) {
  return {
    colorScheme: "dark" as const,
    colors: {
      ...semanticColors,
      palette: baseColors,
      syntax: darkHighlightColors,
    },
    shadow: darkShadow,
    ...commonTheme,
  } as const;
}

const lightShadow = {
  sm: {
    shadowColor: "rgba(0, 0, 0, 0.08)",
    shadowOffset: { width: 0, height: 2 },
    shadowRadius: 8,
    elevation: 2,
  },
  md: {
    shadowColor: "rgba(0, 0, 0, 0.04)",
    shadowOffset: { width: 0, height: 4 },
    shadowRadius: 16,
    elevation: 4,
  },
  lg: {
    shadowColor: "rgba(0, 0, 0, 0.08)",
    shadowOffset: { width: 0, height: 8 },
    shadowRadius: 24,
    elevation: 8,
  },
} as const;

export function buildLightTheme(semanticColors: ReturnType<typeof buildLightSemanticColors>) {
  return {
    colorScheme: "light" as const,
    colors: {
      ...semanticColors,
      palette: baseColors,
      syntax: lightHighlightColors,
    },
    shadow: lightShadow,
    ...commonTheme,
  } as const;
}

// Semantic adapters for Vorton's authored palettes. Opaque working surfaces keep
// code and small text readable; shell textures are rendered separately on web.
interface AppearancePalette {
  root: string;
  deep: string;
  surface: string;
  raised: string;
  /** Lower-contrast background for classic theme sidebar, cards, queue, tabs, and user messages. */
  subtleSurface: string;
  /** Subtle hover lift over `subtleSurface`. */
  subtleHover: string;
  /** Selected row fill over `subtleSurface`. */
  subtleSelected: string;
  /** Solid chip/badge fill (queue count, queued media, outline buttons) over `subtleSurface`. */
  subtleBadge: string;
  /** Messaging field surface, kept distinct from the quieter chrome around it. */
  composerSurface: string;
  /** Elevated contrasting surface for borderless menus, tooltips, hover cards, and popovers. */
  popoverSurface: string;
  text: string;
  secondary: string;
  muted: string;
  border: string;
  strong: string;
  accent: string;
  bright: string;
  accentHover?: string;
  // Accent-coloured text when neither the accent (light) nor bright (dark) reaches 4.5:1 on
  // root through raised.
  accentText?: string;
  // Focus ring when it differs from bright.
  ring?: string;
  destructive?: string;
}
const APPEARANCE_PALETTES: Record<AppearanceId, AppearancePalette> = {
  "starship-light": {
    // Strata Light's neutral hues a step darker: the owner found its page too bright here. The
    // sidebar, cards and tabs sit below the page, and fields and menus stay white above it.
    root: "#f0f0f2",
    // Hovered tabs: between the page and the selected tab (subtleSurface).
    deep: "#e9e9ed",
    surface: "#ffffff",
    raised: "#dedee3",
    subtleSurface: "#e6e6ea",
    subtleHover: "#dddde2",
    subtleSelected: "#d6d6dc",
    subtleBadge: "#dadadf",
    composerSurface: "#ffffff",
    popoverSurface: "#ffffff",
    text: "#1a1a1e",
    secondary: "#52525b",
    muted: "#56565c",
    border: "#cfcfd5",
    strong: "#bebec6",
    accent: "#20744a",
    bright: "#299f51",
    accentHover: "#1c6a43",
    accentText: "#1c6a43",
    ring: "#20744a",
    destructive: "#8f3a33",
  },
  "starship-dark": {
    root: "#222222",
    deep: "#29292b",
    surface: "#2c2c2e",
    raised: "#38383a",
    subtleSurface: "#262628",
    subtleHover: "#2e2e31",
    subtleSelected: "#363639",
    subtleBadge: "#323235",
    composerSurface: "#29292b",
    popoverSurface: "#36363a",
    text: "#f5f5f7",
    secondary: "#c7c7cc",
    muted: "#aeaeb2",
    border: "rgba(84,84,88,0.72)",
    strong: "#646468",
    accent: "#2997ff",
    bright: "#64d2ff",
  },
  ember: {
    root: "#180f0d",
    deep: "#221411",
    surface: "#2a1a16",
    raised: "#38221c",
    subtleSurface: "#1e1210",
    subtleHover: "#271714",
    subtleSelected: "#301d19",
    subtleBadge: "#2b1a16",
    composerSurface: "#221411",
    popoverSurface: "#34201b",
    text: "#f7ede9",
    secondary: "#d5b4a6",
    // Extra-muted text clears 4.5:1 on every surface (was #ab8474, 4.45:1 on raised).
    muted: "#b08979",
    border: "rgba(193,90,46,0.24)",
    strong: "rgba(193,90,46,0.32)",
    accent: "#c15a2e",
    bright: "#e99468",
  },
};

function appearanceFont(stack: string): string {
  return resolveAppearanceFont({ stack, platform: Platform.OS, systemFont: DEFAULT_UI_FONT_STACK });
}

/**
 * The translucent colour that, laid over `surface` at `alpha`, gives exactly `hover`. Used as the
 * app-wide hover lift, so a control hovered on the sidebar matches the sidebar's rows and a control
 * anywhere else is lifted by the same tint.
 */
export function hoverLift(surface: string, hover: string, alpha: number): string {
  const channel = (hex: string, index: number) =>
    parseInt(hex.slice(1 + index * 2, 3 + index * 2), 16);
  const [r, g, b] = [0, 1, 2].map((index) => {
    const from = channel(surface, index);
    const lifted = from + (channel(hover, index) - from) / alpha;
    return Math.max(0, Math.min(255, Math.round(lifted)));
  });
  return `rgba(${r}, ${g}, ${b}, ${alpha})`;
}

/**
 * Hover for a saturated fill such as an accent or destructive button: the fill itself one step
 * further from the page, darker on a light theme and lighter on a dark one. The neutral hover lift
 * would grey a saturated colour, so every filled control steps its own colour by this one rule.
 */
export function filledHover(fill: string, light: boolean): string {
  if (!/^#[0-9a-f]{6}$/i.test(fill)) return fill;
  const toward = light ? 0 : 255;
  const amount = light ? 0.1 : 0.14;
  const channels = [0, 1, 2].map((index) => {
    const from = parseInt(fill.slice(1 + index * 2, 3 + index * 2), 16);
    return Math.round(from + (toward - from) * amount)
      .toString(16)
      .padStart(2, "0");
  });
  return `#${channels.join("")}`;
}

function buildAppearanceTheme(id: AppearanceId) {
  const appearance = getAppearanceDefinition(id);
  const p = APPEARANCE_PALETTES[id];
  const light = appearance.surface === "light";
  const config = {
    surface0: p.root,
    surface1: p.deep,
    surface2: p.surface,
    surface3: p.raised,
    surface4: p.strong,
    surfaceDiffEmpty: p.deep,
    surfaceSidebar: p.subtleSurface,
    foreground: p.text,
    foregroundMuted: p.secondary,
    foregroundExtraMuted: p.muted,
    border: p.border,
    borderAccent: p.strong,
    accent: p.accent,
    accentBright: p.bright,
    accentHover: p.accentHover ?? filledHover(p.accent, light),
    accentText: p.accentText ?? (light ? p.accent : p.bright),
    // Starship light's darker accent carries white text.
    accentForeground: id === "starship-light" ? "#ffffff" : "#000000",
    primary: p.text,
    primaryForeground: p.root,
    destructive: p.destructive ?? (light ? "#b3261e" : "#ff7168"),
    terminalBlack: light ? "#353540" : "#777780",
    terminalBrightBlack: light ? "#5f5f69" : "#aeaeb2",
    ring: p.ring ?? p.bright,
  };
  const base = light
    ? buildLightTheme(buildLightSemanticColors(config))
    : buildDarkTheme(buildDarkSemanticColors(config));
  const classicFontSize = scaleThemeFontSize(
    FONT_SIZE.base,
    FONT_SIZE.content,
    FONT_SIZE.code,
    CLASSIC_THEME_FONT_SCALE,
  );
  return {
    ...base,
    fontSize: classicFontSize,
    lineHeight: { ...base.lineHeight, diff: Math.round(classicFontSize.code * 1.5) },
    colors: {
      ...base.colors,
      surfaceSidebar: p.subtleSurface,
      surfaceSidebarHover: p.subtleHover,
      surfaceSidebarSelected: p.subtleSelected,
      // Hover lifts across the app carry the theme's own tint, not a neutral grey.
      interactionHighlight: hoverLift(p.subtleSurface, p.subtleHover, light ? 0.06 : 0.08),
      surfacePanel: p.subtleSurface,
      surfaceSelectedTab: p.subtleSurface,
      userMessageBackground: p.subtleSurface,
      composerBackground: p.composerSurface,
      popover: p.popoverSurface,
      ...appearanceStatusColors(light),
      successForeground: light ? "#ffffff" : "#000000",
      destructiveForeground: light ? "#ffffff" : "#000000",
    },
    appearance,
    fontFamily: {
      ...base.fontFamily,
      ui: appearanceFont(appearance.previewBodyFont),
      // Headings use the body font: the condensed display face read as a different app.
      display: appearanceFont(appearance.previewBodyFont),
    },
  };
}

/**
 * The status family every appearance shares, plugin themes included. The reference themes
 * include warmer, lighter raised surfaces than the legacy dark palette, so the dark family is
 * lifted by the same 16% white blend to keep small status text at 4.5:1 on raised surfaces.
 */
export function appearanceStatusColors(light: boolean) {
  const status = light
    ? lightStatusColors
    : {
        // A further 20% white blend over the lifted family (#84bd90, #de9890, #caa77d,
        // #b6a2dc), so badge text on its 16% tint clears 4.5:1 over surface0 to surface2
        // (Midas danger was 3.99, now 4.60 over surface2). Over surface3 it does not: Midas
        // danger measures 4.03, so keep tinted badges off raised surface3 containers.
        statusSuccess: "#9dcaa6",
        statusDanger: "#e5ada6",
        statusWarning: "#d5b997",
        statusMerged: "#c5b5e3",
      };
  return statusFamilyColors(status, light);
}

/** A status family with its badge tints; dark surfaces swallow more tint, so theirs is stronger. */
export function statusFamilyColors(status: typeof lightStatusColors, light: boolean) {
  return {
    ...status,
    ...statusTints(status, light ? "1f" : "29"),
    success: status.statusSuccess,
  };
}

/**
 * Resting fills and borders of the shared controls. `stock` gives each control exactly what it
 * painted before these tokens existed; `hairline` frames clickable controls and flattens passive
 * counts and badges.
 */
function classicStockAffordanceColors(base: BaseTheme, classic: AppearancePalette) {
  const zoomControlBackground =
    base.colorScheme === "light" ? base.colors.surface0 : classic.subtleBadge;
  return {
    statusBadgeBackground: classic.subtleBadge,
    statusBadgeBorder: "transparent",
    countBadgeBackground: classic.subtleBadge,
    buttonOutlineBackground: classic.subtleBadge,
    buttonOutlineBorder: "transparent",
    iconButtonRestingBackground: "transparent",
    iconButtonRestingBorder: "transparent",
    toolbarTriggerRestingBackground: "transparent",
    toolbarTriggerRestingBorder: "transparent",
    dropdownTriggerBackground: "transparent",
    floatingPanelBorder: "transparent",
    cardBorder: "transparent",
    cardHeaderHover: classic.subtleHover,
    composerBorder: "transparent",
    popoverBorder: "transparent",
    controlBorder: "transparent",
    controlBorderAccent: "transparent",
    zoomControlBackground,
    ...pointerColors(base),
  };
}

function affordanceColors(base: BaseTheme) {
  const { colors } = base;
  const classic = base.appearance ? APPEARANCE_PALETTES[base.appearance.id] : null;
  const light = base.colorScheme === "light";
  if (base.affordance !== "hairline") {
    if (classic) return classicStockAffordanceColors(base, classic);
    return {
      statusBadgeBackground: colors.surface3,
      statusBadgeBorder: colors.border,
      countBadgeBackground: colors.surface2,
      buttonOutlineBackground: colors.surface2,
      buttonOutlineBorder: "transparent",
      iconButtonRestingBackground: "transparent",
      iconButtonRestingBorder: "transparent",
      toolbarTriggerRestingBackground: "transparent",
      toolbarTriggerRestingBorder: "transparent",
      dropdownTriggerBackground: "transparent",
      floatingPanelBorder: colors.border,
      cardBorder: colors.border,
      cardHeaderHover: colors.surfaceSidebarHover,
      composerBorder: colors.borderAccent,
      popoverBorder: colors.borderAccent,
      controlBorder: colors.border,
      controlBorderAccent: colors.borderAccent,
      zoomControlBackground: colors.surface1,
      ...pointerColors(base),
    };
  }
  const foreground = opaqueHexColor(colors.foreground);
  return {
    statusBadgeBackground: hexColorWithAlpha(foreground, light ? 0.05 : 0.06),
    statusBadgeBorder: "transparent",
    countBadgeBackground: "transparent",
    buttonOutlineBackground: hexColorWithAlpha(foreground, light ? 0.03 : 0.04),
    buttonOutlineBorder: colors.borderAccent,
    iconButtonRestingBackground: hexColorWithAlpha(foreground, light ? 0.03 : 0.035),
    iconButtonRestingBorder: colors.border,
    toolbarTriggerRestingBackground: hexColorWithAlpha(foreground, light ? 0.035 : 0.04),
    toolbarTriggerRestingBorder: colors.borderAccent,
    dropdownTriggerBackground: hexColorWithAlpha(foreground, light ? 0.035 : 0.04),
    floatingPanelBorder: colors.border,
    cardBorder: colors.border,
    cardHeaderHover: colors.surfaceSidebarHover,
    composerBorder: colors.borderAccent,
    popoverBorder: colors.borderAccent,
    controlBorder: colors.border,
    controlBorderAccent: colors.borderAccent,
    zoomControlBackground: colors.surface1,
    ...pointerColors(base),
  };
}

/**
 * Hover fills and menu surfaces. The built-in appearances lift a control with a translucent
 * overlay and float menus on their popover shade; plugin themes step through their own surfaces.
 */
function pointerColors({ appearance, colors, colorScheme }: BaseTheme) {
  return {
    hoverFill: appearance ? colors.interactionHighlight : colors.surface2,
    hoverFillSubtle: appearance ? colors.interactionHighlight : colors.surface1,
    // Filled destructive controls step their own colour, as the accent does through `accentHover`.
    // Plugin themes dim the control instead and do not read this.
    destructiveHover: appearance
      ? filledHover(colors.destructive, colorScheme === "light")
      : colors.destructive,
    menuBackground: appearance ? colors.popover : colors.surface1,
  };
}

/**
 * Adds the tokens derived from the final palette, after built-in or plugin overrides: the
 * resting colours of the shared controls, the five depth shades (aliases of the theme's own
 * surfaces unless it declares depth) and the translucent colours. Web stylesheets receive CSS
 * variables in place of colour strings, so a stylesheet cannot parse a colour or append alpha
 * digits to it; anything that needs real channels is computed here and read by name. Each
 * translucent value is what its reader computed in place before.
 */
export function finishTheme<T extends BaseTheme>(base: T, declaredDepth?: DeclaredDepth) {
  const { colors } = base;
  const { depth, colors: depthColors } = resolveThemeDepth({
    colorScheme: base.colorScheme,
    declared: declaredDepth,
    surface0: colors.surface0,
    surfaceSidebar: colors.surfaceSidebar,
    surfacePanel: colors.surfacePanel,
    border: colors.border,
  });
  return {
    ...base,
    // Web stylesheets receive CSS variables in place of strings, so one cannot compare `chrome`;
    // booleans reach it unchanged.
    docked: base.chrome === "docked",
    depth,
    colors: {
      ...colors,
      ...depthColors,
      // A theme that declares depth paints its workspace surface and its sidebar in the workspace
      // shade, so row cutouts and fades match the docked box they sit in.
      surfaceWorkspace: declaredDepth ? depthColors.depthWorkspace : colors.surfaceWorkspace,
      surfaceSidebar: declaredDepth ? depthColors.depthWorkspace : colors.surfaceSidebar,
      ...affordanceColors(base),
      // Blockquote text: the foreground at 80%.
      markdownQuote: `${opaqueHexColor(colors.foreground)}cc`,
      // Busy overlay over a sidebar row: the thread surface at 80%.
      surfaceOverlay: `${opaqueHexColor(colors.surface0)}cc`,
      // Selected segment in the browser pane's device selector: the accent at 12.5%.
      accentSelection: `${opaqueHexColor(colors.accent)}20`,
      // Row fills behind added and removed lines in a diff. `diffAddition` and `diffDeletion`
      // stay the solid text colours of a +/- line.
      diffAdditionBackground: hexColorWithAlpha(colors.statusSuccess, 0.15),
      diffDeletionBackground: hexColorWithAlpha(colors.statusDanger, 0.1),
    },
  };
}

function buildRegisteredTheme(id: AppearanceId) {
  return finishTheme(buildAppearanceTheme(id));
}

// Keep these public aliases for terminal and plugin consumers. They now refer to
// the Starship pair, which also occupies Unistyles' adaptive light/dark slots.
export const lightTheme = buildRegisteredTheme("starship-light");
export const darkTheme = buildRegisteredTheme("starship-dark");
export const theme = darkTheme;

export const THEME_OPTIONS = [
  {
    name: "starship-light",
    group: "primary",
    unistylesName: "light",
    theme: lightTheme,
    swatch: "#f0f0f2",
  },
  {
    name: "starship-dark",
    group: "primary",
    unistylesName: "dark",
    theme: darkTheme,
    swatch: "#222222",
  },
  {
    name: "ember",
    group: "variant",
    unistylesName: "ember",
    theme: buildRegisteredTheme("ember"),
    swatch: "#c15a2e",
  },
  { name: "auto", group: "primary" },
] as const;

export const PLUGIN_THEME_PREFERENCE = "plugin";
export const PLUGIN_THEME_NAMES = {
  light: "pluginLight",
  dark: "pluginDark",
} as const;

export type ThemePreference =
  | (typeof THEME_OPTIONS)[number]["name"]
  | typeof PLUGIN_THEME_PREFERENCE;
export type ThemeName = Exclude<ThemePreference, "auto" | typeof PLUGIN_THEME_PREFERENCE>;
type ConcreteThemeOption = Exclude<(typeof THEME_OPTIONS)[number], { name: "auto" }>;
/** A theme before `finishTheme` adds the tokens derived from its final palette. */
export interface BaseTheme extends CommonTheme {
  colorScheme: "light" | "dark";
  colors: ReturnType<typeof buildAppearanceTheme>["colors"];
  shadow: typeof lightShadow | typeof darkShadow;
}

export type Theme = ReturnType<typeof finishTheme<BaseTheme>>;

const CONCRETE_THEME_OPTIONS = THEME_OPTIONS.filter(
  (option): option is ConcreteThemeOption => option.name !== "auto",
);

type ThemeToUnistyles = {
  [Name in ThemeName]: Extract<ConcreteThemeOption, { name: Name }>["unistylesName"];
};

type ThemeSwatches = {
  [Name in ThemeName]: Extract<ConcreteThemeOption, { name: Name }>["swatch"];
};

type RegisteredThemes = {
  [Option in ConcreteThemeOption as Option["unistylesName"]]: Theme;
} & {
  pluginLight: Theme;
  pluginDark: Theme;
};

export const THEME_TO_UNISTYLES = Object.fromEntries(
  CONCRETE_THEME_OPTIONS.map((option) => [option.name, option.unistylesName]),
) as ThemeToUnistyles;

export const THEME_SWATCHES = Object.fromEntries(
  CONCRETE_THEME_OPTIONS.map((option) => [option.name, option.swatch]),
) as ThemeSwatches;

export const REGISTERED_THEMES = {
  ...Object.fromEntries(
    CONCRETE_THEME_OPTIONS.map((option) => [option.unistylesName, option.theme]),
  ),
  [PLUGIN_THEME_NAMES.light]: lightTheme,
  [PLUGIN_THEME_NAMES.dark]: darkTheme,
} as RegisteredThemes;

export function getNextThemePreference(current: ThemePreference): ThemePreference {
  const currentIndex = THEME_OPTIONS.findIndex((option) => option.name === current);
  const nextIndex = (currentIndex + 1) % THEME_OPTIONS.length;
  return THEME_OPTIONS[nextIndex]?.name ?? THEME_OPTIONS[0].name;
}
