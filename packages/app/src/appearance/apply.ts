import { UnistylesRuntime } from "react-native-unistyles";
import { resolveSyntaxColors, type SyntaxThemeId } from "@getpaseo/highlight";
import {
  DEFAULT_UI_FONT_STACK,
  DEFAULT_MONO_FONT_STACK,
  FONT_SIZE,
  PLUGIN_THEME_NAMES,
  REGISTERED_THEMES,
  type Theme,
} from "@/styles/theme";
import { applyRootUiFont } from "./apply-root-font";

const ALL_THEME_KEYS = Object.keys(REGISTERED_THEMES) as (keyof typeof REGISTERED_THEMES)[];

function equalValues(left: object, right: object): boolean {
  const keys = Object.keys(right);
  return (
    Object.keys(left).length === keys.length &&
    keys.every((key) => Object.is(Reflect.get(left, key), Reflect.get(right, key)))
  );
}

export interface AppearanceInput {
  dataSaver?: boolean;
  uiFontFamily: string; // "" -> default stack
  monoFontFamily: string; // "" -> default stack
  uiBaseFontSize: number; // already clamped
  contentFontSize: number; // already clamped
  codeFontSize: number; // already clamped
  contentMaxWidth: number; // already clamped, default resolved
  syntaxTheme: SyntaxThemeId;
}

/**
 * Build the font-size ramp from the canonical `FONT_SIZE` ramp, scaled
 * proportionally from the requested base size so the type hierarchy is preserved
 * sizes. Deriving from the authored ramp — NOT the live (possibly already-scaled)
 * theme — makes `applyAppearance` idempotent: repeated applies never compound, and a
 * code-size change (base size unchanged) leaves the UI ramp at its authored values.
 * `code` is set absolutely to `codeSize`, never scaled by the UI factor — a separate
 * control on a separate semantic axis (mono/diff text).
 */
function scaleFontSize(
  uiBaseSize: number,
  contentSize: number,
  codeSize: number,
): Theme["fontSize"] {
  const r = uiBaseSize / FONT_SIZE.base;
  return {
    sm: Math.round(FONT_SIZE.sm * r),
    base: Math.round(FONT_SIZE.base * r),
    lg: Math.round(FONT_SIZE.lg * r),
    xl: Math.round(FONT_SIZE.xl * r),
    "2xl": Math.round(FONT_SIZE["2xl"] * r),
    "3xl": Math.round(FONT_SIZE["3xl"] * r),
    "4xl": Math.round(FONT_SIZE["4xl"] * r),
    content: contentSize, // absolute, NOT scaled
    code: codeSize, // absolute, NOT scaled
  };
}

/** The user's appearance values for one theme, resolved against its authored typography. */
function appearanceValues(input: AppearanceInput, authored: Theme["fontFamily"]) {
  const uiOverride = input.dataSaver
    ? "system-ui, -apple-system, BlinkMacSystemFont, sans-serif"
    : input.uiFontFamily.trim();
  const mono = input.dataSaver
    ? "ui-monospace, SFMono-Regular, Menlo, Consolas, monospace"
    : input.monoFontFamily.trim() || DEFAULT_MONO_FONT_STACK;
  return {
    fontFamily: {
      ui: uiOverride || authored.ui,
      display: uiOverride || authored.display,
      mono,
    },
    fontSize: scaleFontSize(input.uiBaseFontSize, input.contentFontSize, input.codeFontSize),
    diffLineHeight: Math.round(input.codeFontSize * 1.5), // couple to code size
    contentMaxWidth: input.contentMaxWidth,
    syntaxTheme: input.syntaxTheme,
  };
}

type AppearanceValues = ReturnType<typeof appearanceValues>;

function withAppearance(theme: Theme, values: AppearanceValues): Theme {
  return {
    ...theme,
    fontFamily: values.fontFamily,
    fontSize: values.fontSize,
    lineHeight: { ...theme.lineHeight, diff: values.diffLineHeight },
    contentMaxWidth: values.contentMaxWidth,
    colors: { ...theme.colors, syntax: resolveSyntaxColors(values.syntaxTheme, theme.colorScheme) },
  };
}

/**
 * Write a plugin theme into its reserved slot with the user's appearance already applied, then
 * select it, so the slot is never active with the theme's authored sizes. On web, numeric tokens
 * are baked into per-class rules; a raw write followed by a patch after selection left mounted
 * text at the authored content size.
 */
export function applyContributedTheme(theme: Theme, input: AppearanceInput): void {
  const key = PLUGIN_THEME_NAMES[theme.colorScheme];
  const values = appearanceValues(input, REGISTERED_THEMES[key].fontFamily);
  UnistylesRuntime.updateTheme(key, () => withAppearance(theme, values));
  UnistylesRuntime.setAdaptiveThemes(false);
  UnistylesRuntime.setTheme(key);
}

/**
 * Patch every registered Unistyles theme with the user's appearance choices.
 * All keys in `ALL_THEME_KEYS` are patched because the active theme can change
 * and adaptive mode can flip light/dark — patching all keys keeps the active key
 * always current and makes ordering vs `setTheme`/`setAdaptiveThemes` irrelevant.
 *
 * The updater preserves the active theme wholesale (surfaces, accents,
 * terminal) and only patches the font ramp, content width, and syntax palette.
 * `updateTheme` replaces the stored theme rather than merging, so we spread
 * `...t` first.
 */
export function applyAppearance(input: AppearanceInput): void {
  const activeTheme = UnistylesRuntime.themeName;
  // Unistyles web emits after each registry patch. Updating the mounted theme
  // first ensures subscribers receive its new numeric tokens in this render;
  // updating it last makes Pure black appear one committed value behind.
  const themeKeys = activeTheme
    ? [activeTheme, ...ALL_THEME_KEYS.filter((key) => key !== activeTheme)]
    : ALL_THEME_KEYS;

  for (const key of themeKeys) {
    const current = UnistylesRuntime.getTheme(key);
    const values = appearanceValues(input, REGISTERED_THEMES[key].fontFamily);
    // Even an unchanged updateTheme emits subscriptions and rebuilds web CSS.
    // Compare the live theme, rather than cached inputs, so plugin replacements
    // still receive the user's typography and syntax preferences.
    if (
      equalValues(current.fontFamily, values.fontFamily) &&
      equalValues(current.fontSize, values.fontSize) &&
      current.lineHeight.diff === values.diffLineHeight &&
      current.contentMaxWidth === values.contentMaxWidth &&
      equalValues(
        current.colors.syntax,
        resolveSyntaxColors(input.syntaxTheme, current.colorScheme),
      )
    ) {
      continue;
    }
    UnistylesRuntime.updateTheme(key, (t) => withAppearance(t, values));
  }

  // Web: apply the UI font app-wide (RN-web stamps a default font on every text
  // element, so it can't be done through the theme alone). No-op on native.
  const { fontFamily } = appearanceValues(
    input,
    REGISTERED_THEMES[activeTheme ?? "dark"].fontFamily,
  );
  applyRootUiFont(fontFamily.ui || DEFAULT_UI_FONT_STACK, fontFamily.display);
}
