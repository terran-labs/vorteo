import type { LiveDevDocument } from "./live-dev-mark";

/** Native apps are never served by the coordinator. */
export function readLiveDevDocument(): LiveDevDocument {
  return { source: undefined, marker: null, detail: null, local: false };
}

export function openLiveDevInterface(_target: "live" | "static"): void {}
