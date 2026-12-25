import { useSyncExternalStore } from "react";
import { isWeb } from "@/constants/platform";

/**
 * Which install manifest the page links. `public/index.html` holds the table of files and makes
 * the choice, so the first paint and the running app cannot disagree; this module tells it when
 * the theme or the full-screen switch changes.
 */

/** Describes this device, so it stays in this browser. The page reads the same key. */
const FULL_SCREEN_KEY = "vorteo-full-screen-install-v1";
const eventName = "vorteo-full-screen-install-change";

declare global {
  interface Window {
    __vorteoLinkInstallManifest?: (canvas?: string) => void;
    __vorteoCanInstallFullScreen?: () => boolean;
  }
}

/** Links the manifest for a theme's canvas colour, or the default file for any other colour. */
export function linkInstallManifest(canvas: string): void {
  if (!isWeb || typeof window === "undefined") return;
  window.__vorteoLinkInstallManifest?.(canvas);
}

/**
 * Only Android draws its own bars around an installed web app and can hide them. The page decides,
 * so the switch shows exactly where its stored choice is applied.
 */
export function canInstallFullScreen(): boolean {
  if (!isWeb || typeof window === "undefined") return false;
  return window.__vorteoCanInstallFullScreen?.() ?? false;
}

function readFullScreenInstall(): boolean {
  if (!isWeb || typeof window === "undefined") return false;
  try {
    return window.localStorage.getItem(FULL_SCREEN_KEY) === "on";
  } catch {
    return false;
  }
}

export function setFullScreenInstall(enabled: boolean): void {
  try {
    if (enabled) window.localStorage.setItem(FULL_SCREEN_KEY, "on");
    else window.localStorage.removeItem(FULL_SCREEN_KEY);
  } catch {
    // Without storage the choice cannot outlast this page, so the switch stays as it was.
  }
  window.__vorteoLinkInstallManifest?.();
  window.dispatchEvent(new Event(eventName));
}

function subscribe(notify: () => void): () => void {
  if (!isWeb || typeof window === "undefined") return () => undefined;
  // Another tab changing the switch applies here too.
  function storageChanged(event: StorageEvent) {
    if (event.key !== FULL_SCREEN_KEY && event.key !== null) return;
    window.__vorteoLinkInstallManifest?.();
    notify();
  }
  window.addEventListener(eventName, notify);
  window.addEventListener("storage", storageChanged);
  return () => {
    window.removeEventListener(eventName, notify);
    window.removeEventListener("storage", storageChanged);
  };
}

export function useFullScreenInstall(): boolean {
  return useSyncExternalStore(subscribe, readFullScreenInstall, () => false);
}
