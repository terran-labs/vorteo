import type { Theme } from "@/styles/theme";

export function applyShellAppearance(_theme: Theme, _persist = true): void {}

export function applyShellTopChrome(_compact: boolean): void {}

export type ShellCoverSurface = "surface0" | "surface2";

export function coverShellTopChrome(_surface: ShellCoverSurface): () => void {
  return () => {};
}
