import type { CommandCenterContribution, CommandCenterIcon } from "@/command-center/contributions";
import type { SidebarViewMode } from "./view-mode";

export interface ViewModeCommandCenterSource {
  /** The sidebar's Host files threads. */
  supported: boolean;
  /** The folder sidebar is what the sidebar draws: the folder structure, grouped by project. */
  foldersDrawn: boolean;
  labels: { section: string; showFolders: string; showByDirectory: string; showRecent: string };
  icons: { folders?: CommandCenterIcon; directory?: CommandCenterIcon; recent?: CommandCenterIcon };
  setViewMode(mode: SidebarViewMode): void;
}

/**
 * "Show folders", "Show by directory" and "Show recent threads", beside the grouping action. Only
 * where the folder sidebar is drawn and its Host files threads; otherwise none of them exists.
 */
export function buildViewModeContributions(
  source: ViewModeCommandCenterSource,
): CommandCenterContribution[] {
  if (!source.supported || !source.foldersDrawn) return [];
  const entries: { mode: SidebarViewMode; title: string; icon?: CommandCenterIcon }[] = [
    { mode: "folders", title: source.labels.showFolders, icon: source.icons.folders },
    { mode: "directory", title: source.labels.showByDirectory, icon: source.icons.directory },
    { mode: "recent", title: source.labels.showRecent, icon: source.icons.recent },
  ];
  return entries.map(({ mode, title, icon }, index) => ({
    id: `sidebar-view-${mode}`,
    group: "actions",
    groupRank: 0,
    rank: 8.1 + index / 10,
    keywords: ["sidebar", "view", "folders", "directory", "directories", "recent"],
    visibility: "query",
    run: () => source.setViewMode(mode),
    presentation: { kind: "action", title, sectionTitle: source.labels.section, icon },
  }));
}
