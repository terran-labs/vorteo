import type { Theme } from "@/styles/theme";
import { logoPalette } from "@/components/icons/vorteo-logo-palette";
import { linkInstallManifest } from "./install-manifest";

/** Keep the pre-React loader and the install manifest on the saved theme's palette. */
export function applyBootLogo(theme: Theme): void {
  linkInstallManifest(theme.colors.surface0);
  const brand = {
    ...logoPalette(theme),
    background: theme.colors.surface0,
    foreground: theme.colors.foreground,
    colorScheme: theme.colorScheme,
  };
  try {
    localStorage.setItem("vorteo-boot-brand-v1", JSON.stringify(brand));
  } catch {
    /* Private browsing may disable storage. */
  }
}
