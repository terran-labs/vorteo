import { applyBootLogo } from "./apply-logo.web";
import type { Theme } from "@/styles/theme";

const STYLE_ID = "vorteo-appearance-shell";
const CSS = `
[data-appearance-canvas] {
  background: var(--vorteo-shell-background) !important;
  isolation: isolate;
}
[data-appearance-canvas]::before {
  content: "";
  position: absolute;
  inset: 0;
  pointer-events: none;
  background-image: var(--vorteo-shell-texture);
  background-size: var(--vorteo-shell-texture-size);
  background-repeat: var(--vorteo-shell-texture-repeat);
  z-index: -1;
}
@media (prefers-reduced-motion: reduce) {
  [data-appearance-canvas] { scroll-behavior: auto; }
}
`;

let shellTheme: Theme | null = null;
let compactTopChrome = false;
let topChromeCovers: { surface: ShellCoverSurface }[] = [];

/** The surface a view that covers the whole phone screen shows at its top edge. */
export type ShellCoverSurface = "surface0" | "surface2";

/**
 * Compact layouts put the toolbar surface at the top edge, so the status bar region above it
 * (the iOS status strip's sampled color and the theme-color hint) uses the same surface.
 */
export function applyShellTopChrome(compact: boolean): void {
  compactTopChrome = compact;
  if (shellTheme) applyTopChrome(shellTheme);
}

/**
 * A view that covers the whole phone screen puts its own surface at the top edge instead of the
 * toolbar's. Returns the function that uncovers the toolbar again.
 */
export function coverShellTopChrome(surface: ShellCoverSurface): () => void {
  const cover = { surface };
  topChromeCovers = [...topChromeCovers, cover];
  if (shellTheme) applyTopChrome(shellTheme);
  return () => {
    topChromeCovers = topChromeCovers.filter((other) => other !== cover);
    if (shellTheme) applyTopChrome(shellTheme);
  };
}

function applyTopChrome(theme: Theme): void {
  if (typeof document === "undefined") return;
  const root = document.documentElement;
  const cover = topChromeCovers.at(-1);
  const compactSurface = theme.colors[cover?.surface ?? "surfaceWorkspace"];
  if (compactTopChrome) {
    root.style.setProperty("--vorteo-top-inset-background", compactSurface);
  } else {
    root.style.removeProperty("--vorteo-top-inset-background");
  }
  let tint = document.querySelector<HTMLMetaElement>('meta[name="theme-color"]');
  if (!tint) {
    tint = document.createElement("meta");
    tint.name = "theme-color";
    document.head.appendChild(tint);
  }
  // Chrome reads a concrete color from metadata. Resolve CSS variables supplied by
  // themes against the root before applying the hint to the installed PWA.
  const surface = compactTopChrome ? compactSurface : theme.colors.surface0;
  const probe = document.createElement("span");
  probe.style.color = surface;
  root.appendChild(probe);
  const color = getComputedStyle(probe).color;
  probe.remove();
  tint.content = color || surface;
}

/** Keep browser chrome hints and the entire canvas on the central content color. */
export function applyShellAppearance(theme: Theme, persist = true): void {
  if (typeof document === "undefined") return;
  shellTheme = theme;
  if (persist) applyBootLogo(theme);
  const root = document.documentElement;
  root.dataset.vorteoAppearance = theme.appearance?.id ?? "plugin";
  root.style.colorScheme = theme.colorScheme;
  root.style.setProperty("--vorteo-shell-background", theme.colors.surface0);
  root.style.setProperty("--vorteo-welcome-ink", theme.colors.accent);
  root.style.setProperty("--vorteo-shell-texture", "none");
  // Read by markup outside the bundle, such as the Live dev marker, to match floating panels.
  root.style.setProperty("--vorteo-floating-background", theme.colors.surfaceSidebar);
  root.style.setProperty("--vorteo-floating-border", theme.colors.border);
  root.style.setProperty("--vorteo-floating-foreground", theme.colors.foreground);
  root.style.setProperty("--vorteo-floating-accent", theme.colors.accent);
  root.style.setProperty("--vorteo-floating-muted", theme.colors.foregroundMuted);
  root.style.setProperty("--vorteo-status-success", theme.colors.statusSuccess);
  root.style.setProperty("--vorteo-status-warning", theme.colors.statusWarning);
  root.style.setProperty("--vorteo-status-danger", theme.colors.statusDanger);
  root.style.setProperty(
    "--vorteo-shell-texture-size",
    theme.appearance?.background?.textures.map((texture) => texture.size).join(", ") || "auto",
  );
  root.style.setProperty(
    "--vorteo-shell-texture-repeat",
    theme.appearance?.background?.textures.map((texture) => texture.repeat).join(", ") ||
      "no-repeat",
  );
  root.style.backgroundColor = theme.colors.surface0;
  document.body.style.backgroundColor = theme.colors.surface0;
  const appRoot = document.getElementById("root");
  if (appRoot) appRoot.style.backgroundColor = theme.colors.surface0;
  applyTopChrome(theme);
  // Rewrite the rules every time so a reloaded module replaces stale ones.
  let style = document.getElementById(STYLE_ID);
  if (!style) {
    style = document.createElement("style");
    style.id = STYLE_ID;
    document.head.appendChild(style);
  }
  style.textContent = CSS;
}
