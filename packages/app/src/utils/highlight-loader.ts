import * as highlightModule from "@getpaseo/highlight";

export type HighlightRuntimeModule = typeof highlightModule;

export function getLoadedHighlightModule(): HighlightRuntimeModule {
  return highlightModule;
}

export function loadHighlightModule(): Promise<HighlightRuntimeModule> {
  return Promise.resolve(highlightModule);
}

export function useHighlightReady(): boolean {
  return true;
}
