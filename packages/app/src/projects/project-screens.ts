import { useStoredAppSettings } from "@/hooks/use-settings";

/**
 * Whether the screens that name projects are offered: the Projects settings list, the project
 * choice in New thread, project grouping and the project filter. Off by default, where folders
 * stand in for them; Settings' "Show project screens" turns them back on for this device.
 * The project records and everything built on them are unchanged either way.
 */
export function useProjectScreensShown(): boolean {
  return useStoredAppSettings()?.showProjectScreens === true;
}
