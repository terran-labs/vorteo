import type { LiveDevDocument } from "./live-dev-mark";

export function documentSource(): LiveDevDocument["source"] {
  if (typeof document === "undefined") return undefined;
  const marker = document.getElementById("vorteo-live-dev-marker");
  if (marker) return marker.dataset.state === "live" ? "live" : "static";
  for (const script of Array.from(document.scripts)) {
    if (!script.src) continue;
    const url = new URL(script.src);
    if (url.origin !== window.location.origin) continue;
    if (url.pathname.endsWith(".bundle") && url.searchParams.get("dev") === "true") return "live";
    if (url.pathname.startsWith("/_expo/static/js/")) return "static";
  }
  return undefined;
}

export function isLocalRecovery(): boolean {
  return ["localhost", "127.0.0.1", "[::1]"].includes(window.location.hostname);
}

/**
 * How this tab was served. The coordinator writes its marker into the page before the app
 * starts, so the answer holds for as long as the document is open.
 */
export function readLiveDevDocument(): LiveDevDocument {
  const marker = document.getElementById("vorteo-live-dev-marker");
  return {
    source: documentSource(),
    marker: marker?.dataset.state ?? null,
    detail: marker?.querySelector(".vldm-detail")?.textContent?.trim() || null,
    local: isLocalRecovery(),
  };
}

export function openLiveDevInterface(target: "live" | "static"): void {
  window.location.assign(target === "static" ? "/?interface=safe" : "/?interface=live");
}
