import { createContext, useContext } from "react";
import type { SettingsSectionId } from "@/settings-catalog/catalog";

// Layout units after interface zoom. Reserve the editor's minimum before adding navigation.
export const EDITOR_MIN = 520;
export const PROFILE_LIST = 288;
export const EDITOR_MAX = 760;
/** Space beside the page column's content, both sides together. */
const COLUMN_GUTTERS = 32;
export const PROFILE_SPLIT = PROFILE_LIST + EDITOR_MIN + COLUMN_GUTTERS;
const COLUMN_WIDTH = 720;
/** The message sample beside the Appearance controls, with the gap before it. */
export const SAMPLE_WIDTH = 360;

export interface CombinedLayout {
  width: number;
  height: number;
  hasBackHeader: boolean;
  /** A search lists every section under its results, so they share the plain column. */
  searching: boolean;
}
export const CombinedSettingsContext = createContext<CombinedLayout | null>(null);

export function useCombinedSettings() {
  return useContext(CombinedSettingsContext);
}

/** Whether Appearance has room for its message sample beside the controls. */
export function sampleFitsBeside(layout: CombinedLayout | null): boolean {
  return layout !== null && !layout.searching && layout.width >= EDITOR_MAX + SAMPLE_WIDTH;
}

/**
 * How wide a section's column may grow. Profiles holds a list and an editor side by side, and
 * Appearance its controls and a sample.
 */
export function sectionColumnWidth(
  section: SettingsSectionId,
  layout: CombinedLayout | null,
): number {
  if (section === "profiles" && layout && !layout.searching && layout.width >= PROFILE_SPLIT) {
    return PROFILE_LIST + EDITOR_MAX + COLUMN_GUTTERS;
  }
  if (section === "appearance" && sampleFitsBeside(layout)) return EDITOR_MAX + SAMPLE_WIDTH;
  return COLUMN_WIDTH;
}
