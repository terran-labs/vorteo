import { useAppSettings } from "@/hooks/use-settings";
import { useIsClassicTheme } from "./use-is-classic-theme";

/** The built-in Strata plugin's id: its folder, manifest and built-in list entry. */
const STRATA_PLUGIN_ID = "strata";

/** A contributed theme's id is `<plugin id>/theme/<theme id>`; see `collectPluginThemes`. */
export function isStrataThemeId(themeId: string | null | undefined): boolean {
  return themeId?.startsWith(`${STRATA_PLUGIN_ID}/theme/`) ?? false;
}

/**
 * True only while one of the Strata plugin's own themes (Strata Dark, Strata Light) is painted.
 * The classic themes and every other plugin's themes are false, so a layout the owner keeps for
 * Strata alone does not reach them. Told by the plugin's id, never by a theme's display name.
 */
export function useIsStrataTheme(): boolean {
  const { theme, pluginThemeId } = useAppSettings().settings;
  // A selected Strata theme that could not load paints a classic theme instead.
  const pluginThemePainted = !useIsClassicTheme();
  return pluginThemePainted && theme === "plugin" && isStrataThemeId(pluginThemeId);
}
