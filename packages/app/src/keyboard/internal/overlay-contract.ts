import type { RefObject } from "react";
import type { KeyboardInputEvent } from "./overlays";
export interface OverlayRegistration {
  active: boolean;
  layer: number;
  keys: readonly string[];
  onKeyDown(event: KeyboardInputEvent): boolean;
  /** Omit to capture the opener. Pass null when the caller restores focus after dismissal. */
  restoreFocusRef?: RefObject<unknown> | null;
  manageFocus?: boolean;
  focusBehavior?: "trap" | "none";
  /**
   * Set for a surface that fills its panel rather than covering the app, such as the full-screen
   * editor. It claims keys like any overlay, and swipes between the phone's panels still work.
   */
  withinPanel?: boolean;
}
