import { useIsStrataTheme } from "@/styles/use-is-strata-theme";
import { useHasWindowChromeObstruction } from "@/utils/desktop-window";

/**
 * Whether a sheet that asks for the whole phone screen gets it. The Strata themes keep the drawer,
 * exactly as it was; every other theme gets the full screen. So does a narrow desktop window, unless
 * its own buttons (macOS traffic lights, or a hidden title bar's controls) sit in a top corner: a
 * full-screen header would lie under them, so that window keeps the drawer.
 */
export function useFullScreenSheet(): boolean {
  const strata = useIsStrataTheme();
  const coveredLeft = useHasWindowChromeObstruction("top-left");
  const coveredRight = useHasWindowChromeObstruction("top-right");
  return !strata && !coveredLeft && !coveredRight;
}
