import { useEffect, useSyncExternalStore } from "react";
import type * as HighlightModule from "@getpaseo/highlight";

export type HighlightRuntimeModule = typeof HighlightModule;
export type CodeRuntimeBundle = typeof import("@/file-panels/source/code-runtime.web");

let loadedBundle: CodeRuntimeBundle | null = null;
let inFlightLoad: Promise<CodeRuntimeBundle> | null = null;
const listeners = new Set<() => void>();

function notifyListeners(): void {
  for (const listener of listeners) {
    listener();
  }
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function getReadySnapshot(): boolean {
  return loadedBundle !== null;
}

/**
 * Single dynamic import boundary for `@getpaseo/highlight` and CodeMirror on web so Metro
 * keeps all 20+ Lezer language parsers and `@codemirror/*` out of the startup `__common` chunk.
 */
export function loadCodeRuntime(): Promise<CodeRuntimeBundle> {
  if (loadedBundle) {
    return Promise.resolve(loadedBundle);
  }
  if (!inFlightLoad) {
    inFlightLoad = import("@/file-panels/source/code-runtime.web")
      .then((bundle) => {
        loadedBundle = bundle;
        inFlightLoad = null;
        notifyListeners();
        return bundle;
      })
      .catch((error) => {
        inFlightLoad = null;
        throw error;
      });
  }
  return inFlightLoad;
}

export function loadHighlightModule(): Promise<HighlightRuntimeModule> {
  return loadCodeRuntime().then((bundle) => bundle.highlight);
}

export function getLoadedHighlightModule(): HighlightRuntimeModule | null {
  if (!loadedBundle) {
    void loadCodeRuntime().catch(() => undefined);
  }
  return loadedBundle?.highlight ?? null;
}

export function useHighlightReady(): boolean {
  const ready = useSyncExternalStore(subscribe, getReadySnapshot, getReadySnapshot);
  useEffect(() => {
    if (!ready) {
      void loadCodeRuntime().catch(() => undefined);
    }
  }, [ready]);
  return ready;
}
