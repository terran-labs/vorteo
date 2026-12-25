import { isWeb } from "@/constants/platform";

declare global {
  interface Window {
    __vorteoLinkInstallManifest?: (canvas?: string) => void;
    __vorteoCanInstallFullScreen?: () => boolean;
  }
}

/**
 * Links the install manifest for a theme's canvas colour, or the default file for any other colour.
 * `public/index.html` holds the table of files and makes the choice, so the first paint and the
 * running app cannot disagree; this tells it when the theme changes.
 */
export function linkInstallManifest(canvas: string): void {
  if (!isWeb || typeof window === "undefined") return;
  window.__vorteoLinkInstallManifest?.(canvas);
}
