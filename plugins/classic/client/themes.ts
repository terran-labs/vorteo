import type { PluginThemeColors, PluginThemeContribution } from "@getpaseo/plugin";

// Stock Paseo's desktop sizes: 28px tabs and sidebar toolbar buttons with 6px corners in a 36px
// header, 26px split buttons and 8px panel corners. Touch and narrow windows ignore them, and the
// heights grow when the interface text is enlarged.
const PASEO_SHAPE = {
  panelRadius: 8,
  controlRadius: 6,
  sidebarControlHeight: 28,
  headerHeight: 36,
  splitButtonHeight: 26,
  tabHeight: 28,
  tabRadius: 6,
  tabPaddingHorizontal: 8,
  tabContentGap: 4,
};

// Paseo's palettes, layered: the side panels sit a clear step below the thread, menus and cards
// lift above it, lines are softer, and `selection` makes the selected row and active tab a grey
// step of their own. Hue is kept for meaning (status and the primary action), so selection is
// shading, not colour. Body, muted and faint text reach 4.5:1 on every surface they sit on,
// Vorteo's floor for its own themes, so the faint and muted text are lighter (dark) or darker
// (light) than Paseo's. Classic Dark's destructive red is lighter than Paseo's so it reads as menu
// text (4.99:1 on a menu, 4.48:1 on a hovered row); its buttons take a black label (6.93:1).
// Classic Light keeps Vorteo's light status colors. The primary button's hover fill keeps its
// white label at 4.92:1: Classic Dark sets `accentHover`, because its `accentBright` also colors
// accent text; Classic Light's `accentBright` is a darker green than Paseo's for the same reason.
// `selection`, `panel` and `accentHover` need a Vorteo with those fields; an older one ignores
// them, and Classic Dark's hover is then its mint `accentBright`.
const CLASSIC_DARK: PluginThemeContribution = {
  id: "dark",
  name: "Classic Dark",
  appearance: "dark",
  colors: {
    background: "#1C1F1E",
    foreground: "#fafafa",
    raised: "#232726",
    control: "#2B2F2E",
    border: "#2A2F2E",
    accent: "#20744A",
    mutedForeground: "#A1A5A4",
    ring: "#7ccba0",
    sidebar: "#121514",
    fill: "#303332",
    strongFill: "#3E4442",
    strongBorder: "#363C3B",
    accentBright: "#7ccba0",
    accentHover: "#2a7f55",
    accentForeground: "#ffffff",
    faintForeground: "#979b9a",
    destructive: "#e27468",
    destructiveForeground: "#000000",
    terminalBlack: "#121514",
    terminalBrightBlack: "#434645",
    selection: "#2B2F2E",
    panel: "#232726",
  },
  status: { success: "#6cb17b", danger: "#d8847b", warning: "#c09664", merged: "#a890d5" },
  signalMarks: "colored",
  projectIcons: "color",
  font: "system",
  shape: PASEO_SHAPE,
  affordance: "hairline",
};

const CLASSIC_LIGHT: PluginThemeContribution = {
  id: "light",
  name: "Classic Light",
  appearance: "light",
  colors: {
    background: "#f6f6f7",
    foreground: "#1a1a1e",
    raised: "#ffffff",
    control: "#f4f4f5",
    border: "#e1e1e6",
    accent: "#20744A",
    mutedForeground: "#52525b",
    ring: "#20744A",
    strongFill: "#dcdce1",
    strongBorder: "#d9d9de",
    accentBright: "#2a7f55",
    accentForeground: "#ffffff",
    faintForeground: "#606066",
    destructive: "#b04138",
    terminalBrightBlack: "#3f3f46",
    sidebar: "#efeff1",
    selection: "#dcdce1",
    panel: "#ffffff",
  },
  signalMarks: "colored",
  projectIcons: "color",
  font: "system",
  shape: PASEO_SHAPE,
  affordance: "hairline",
};

// What a client without the optional theme fields can show: an approximation in eight colors,
// picked so the palette's derived tones stay readable (grey quiet text, dark text on a light green
// accent). It is not Paseo's exact palette.
const DARK_PALETTE_ONLY: PluginThemeColors = {
  background: "#1C1F1E",
  foreground: "#fafafa",
  raised: "#232726",
  control: "#2B2F2E",
  border: "#363C3B",
  accent: "#7ccba0",
  mutedForeground: "#A1A5A4",
  ring: "#979b9a",
};

const LIGHT_PALETTE_ONLY: PluginThemeColors = {
  background: "#f6f6f7",
  foreground: "#1a1a1e",
  raised: "#ffffff",
  control: "#f4f4f5",
  border: "#e1e1e6",
  accent: "#20744A",
  mutedForeground: "#52525b",
  ring: "#606066",
};

export interface ClassicTheme {
  theme: PluginThemeContribution;
  paletteOnly: PluginThemeContribution;
}

function classic(theme: PluginThemeContribution, colors: PluginThemeColors): ClassicTheme {
  const { id, name, appearance } = theme;
  return { theme, paletteOnly: { id, name, appearance, colors } };
}

export const CLASSIC_THEMES: ClassicTheme[] = [
  classic(CLASSIC_DARK, DARK_PALETTE_ONLY),
  classic(CLASSIC_LIGHT, LIGHT_PALETTE_ONLY),
];
