import { SIDEBAR_WORKSPACE_HOVER_GROUP } from "../components/sidebar/row-tone";
import { observeWebViewport } from "../diagnostics/web-viewport.web";
import { isAppleHandheldPlatform } from "../utils/terminal-keys";
const CSS = `
@supports (height: 100dvh) {
  html, html body { height: calc(100dvh / var(--interface-scale, 1)); }
}
/* Standalone Android windows change size when folding and when the gesture bar moves.
   Anchor to the window edges, including at non-default interface zoom. */
@media (display-mode: standalone), (display-mode: fullscreen) {
  html[data-vorton-android="true"]:not([data-vorton-keyboard="true"]) #root {
    position: fixed;
    inset: 0;
    height: auto;
    width: auto;
  }
}
/* Safari can pan its visual viewport to the focused editor. Keep the complete shell
   inside that visible rectangle rather than scrolling its workspace header away. */
html[data-vorton-keyboard="true"] #root {
  position: fixed;
  top: calc(var(--vorton-visible-top) / var(--interface-scale, 1));
  left: 0;
  width: 100%;
  height: calc(var(--vorton-visible-height) / var(--interface-scale, 1)) !important;
  overflow: hidden;
}
/* Header and panel shells own safe-area spacing. Do not add a second top inset here. */
html[data-vorton-ios-standalone="true"] #root {
  box-sizing: border-box;
  background-color: var(--colors-surface-sidebar);
}
html[data-vorton-touch="true"] :is(button, [role="button"], [role="tab"], [role="menuitem"], [role="menuitemcheckbox"], [role="menuitemradio"], [role="option"], [role="combobox"], [role="switch"], [role="radio"], [role="checkbox"]) {
  min-height: 44px !important;
  min-width: 44px !important;
  touch-action: manipulation;
}
/* Composer profile selector stays slightly shorter on touch to match the bottom row's visual
   rhythm. Plugin themes keep the full 44px pill. */
html[data-vorton-touch="true"]:not([data-vorteo-appearance="plugin"]) [data-testid="agent-preset-selector"] {
  min-height: 36px !important;
}
/* Workspace label swatches keep their 20px size; a centered ::after supplies the 44px target,
   as for inline pills, so the swatch row does not reflow on touch. */
html[data-vorton-touch="true"] [data-testid^="workspace-label-swatch-"] {
  min-height: 0 !important;
  min-width: 0 !important;
  position: relative;
  overflow: visible;
}
html[data-vorton-touch="true"] [data-testid^="workspace-label-swatch-"]::after {
  content: "";
  position: absolute;
  top: 50%;
  left: 50%;
  width: 44px;
  height: 44px;
  transform: translate(-50%, -50%);
}
/* Card drag columns own their compact width; keep the shared 44px height. */
html[data-vorton-touch="true"] [data-vorton-row-handle] { min-width: 0 !important; }
html[data-vorton-touch="true"] [data-keyboard-reorder="true"] { touch-action: none; }
html[data-vorton-touch="true"] :is(input, textarea, [contenteditable="true"]) { font-size: max(16px, 1em); }
/* The boot stylesheet's fixed green ring falls below 3:1 on dark themes. The ring sits on the
   surface outside the control, so it uses the theme's foreground, which meets text contrast on
   every surface; currentColor is the fallback before theme variables exist. */
html :is(button, a, [role="button"], [role="link"], [role="tab"], [role="menuitem"], [role="menuitemcheckbox"], [role="menuitemradio"], [role="option"], [role="combobox"], [role="switch"], [role="radio"], [role="checkbox"], [tabindex]):focus-visible {
  outline: 2px solid var(--colors-foreground, currentColor);
  outline-offset: 2px;
}
/* The menu's focus ring shares the slot's opacity. When the trigger has keyboard focus,
   leave the slot fully opaque. */
[data-workspace-menu-resting]:where(:not(:has(:focus-visible))) { opacity: 0.5; }
@media (hover: hover) {
  .vorteo-hover-${SIDEBAR_WORKSPACE_HOVER_GROUP}:hover [data-workspace-menu-resting] { opacity: 1; }
}
/* The narrow menu sits over the title so revealing it cannot move Schedules. */
[data-workspace-menu-overlay] { opacity: 0; pointer-events: none; }
.vorteo-hover-${SIDEBAR_WORKSPACE_HOVER_GROUP}:has(:focus-visible) [data-workspace-menu-overlay] {
  opacity: 1;
  pointer-events: auto;
}
@media (hover: hover) {
  .vorteo-hover-${SIDEBAR_WORKSPACE_HOVER_GROUP}:hover [data-workspace-menu-overlay] {
    opacity: 1;
    pointer-events: auto;
  }
}
/* Labels and activity marks can give up space without adding to the fixed marks' intrinsic minimum. */
[data-workspace-flexible-marks] {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
}
/* Theme bubbles animate size and shadow; respect a reduced-motion preference. */
@media (prefers-reduced-motion: reduce) {
  [data-ptheme] * { transition: none !important; }
}
html[data-vorton-touch="true"] [data-vorton-action-slot] { min-width: 44px; min-height: 44px; }
html[data-vorton-touch="true"] [data-vorton-action-slot] > * { min-width: 44px; min-height: 44px; }
/* Inline pills keep their visual size; the centered ::after supplies the 44px touch target. */
html[data-vorton-touch="true"] [data-vorton-inline-pill] {
  min-height: 0 !important;
  min-width: 0 !important;
  position: relative;
  overflow: visible;
}
html[data-vorton-touch="true"] [data-vorton-inline-pill]::after {
  content: "";
  position: absolute;
  top: 50%;
  left: 50%;
  width: max(100%, 44px);
  height: 44px;
  transform: translate(-50%, -50%);
}
/* On a row's last line the area grows down to the row's edge, never up over the line above. */
html[data-vorton-touch="true"] [data-vorton-inline-pill="last-line"]::after {
  top: 0;
  height: calc(100% + 8px);
  transform: translateX(-50%);
}
`;
export function applyVortonWeb(touch: boolean): () => void {
  const root = document.documentElement;
  root.dataset.vortonTouch = String(touch);
  // The page's test also covers Chrome asking for the desktop site on a large Android screen.
  root.dataset.vortonAndroid = String(
    window.__vorteoCanInstallFullScreen?.() ?? /Android/i.test(navigator.userAgent),
  );
  root.dataset.vortonIosStandalone = String(
    "standalone" in navigator &&
      navigator.standalone === true &&
      isAppleHandheldPlatform(navigator),
  );
  const statusBar = document.querySelector<HTMLMetaElement>(
    'meta[name="apple-mobile-web-app-status-bar-style"]',
  );
  const originalStatusBar = statusBar?.dataset.paseoStatusBarStyle ?? statusBar?.content;
  if (statusBar && originalStatusBar) {
    statusBar.content = isAppleHandheldPlatform(navigator) ? "default" : originalStatusBar;
  }
  const style = document.createElement("style");
  style.dataset.vortonStyles = "true";
  style.textContent = CSS;
  document.head.appendChild(style);
  const stopObserving = observeWebViewport();
  const viewport = window.visualViewport;
  let pressing = false;
  let pressEnd: number | undefined;
  const syncKeyboardViewport = () => {
    const focused = document.activeElement;
    const editing =
      focused instanceof HTMLElement &&
      (focused.matches("input, textarea") || focused.isContentEditable);
    // Pinch zoom owns its viewport. Never interpret zooming as a keyboard.
    const keyboard =
      touch &&
      viewport &&
      Math.abs(viewport.scale - 1) < 0.01 &&
      editing &&
      window.innerHeight - viewport.height > 100;
    if (keyboard && viewport) {
      root.style.setProperty("--vorton-visible-top", `${viewport.offsetTop}px`);
      root.style.setProperty("--vorton-visible-height", `${viewport.height}px`);
      root.dataset.vortonKeyboard = "true";
    } else if (!pressing) {
      delete root.dataset.vortonKeyboard;
      root.style.removeProperty("--vorton-visible-top");
      root.style.removeProperty("--vorton-visible-height");
    }
  };
  // Pressing a control blurs the editor. Moving the shell back before the release puts
  // another element under the pointer, and the browser then sends the control no click.
  const startPress = (event: MouseEvent) => {
    if (event.button !== 0) return;
    window.clearTimeout(pressEnd);
    pressing = true;
  };
  const endPress = () => {
    if (!pressing) return;
    window.clearTimeout(pressEnd);
    // The click follows mouseup in the same task.
    pressEnd = window.setTimeout(() => {
      pressing = false;
      syncKeyboardViewport();
    }, 0);
  };
  window.addEventListener("mousedown", startPress, true);
  window.addEventListener("mouseup", endPress, true);
  window.addEventListener("dragend", endPress, true);
  // Without capture this hears only the window's own blur, not the editor's.
  window.addEventListener("blur", endPress);
  viewport?.addEventListener("resize", syncKeyboardViewport);
  viewport?.addEventListener("scroll", syncKeyboardViewport);
  document.addEventListener("focusin", syncKeyboardViewport);
  document.addEventListener("focusout", syncKeyboardViewport);
  syncKeyboardViewport();
  return () => {
    stopObserving();
    window.clearTimeout(pressEnd);
    window.removeEventListener("mousedown", startPress, true);
    window.removeEventListener("mouseup", endPress, true);
    window.removeEventListener("dragend", endPress, true);
    window.removeEventListener("blur", endPress);
    viewport?.removeEventListener("resize", syncKeyboardViewport);
    viewport?.removeEventListener("scroll", syncKeyboardViewport);
    document.removeEventListener("focusin", syncKeyboardViewport);
    document.removeEventListener("focusout", syncKeyboardViewport);
    delete root.dataset.vortonKeyboard;
    root.style.removeProperty("--vorton-visible-top");
    root.style.removeProperty("--vorton-visible-height");
    if (statusBar && originalStatusBar) statusBar.content = originalStatusBar;
    style.remove();
    delete root.dataset.vortonTouch;
    delete root.dataset.vortonAndroid;
    delete root.dataset.vortonIosStandalone;
  };
}
