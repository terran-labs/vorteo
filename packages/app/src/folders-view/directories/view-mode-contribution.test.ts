import { expect, it } from "vitest";
import type { SidebarViewMode } from "./view-mode";
import {
  buildViewModeContributions,
  type ViewModeCommandCenterSource,
} from "./view-mode-contribution";

it("offers the views only where the folder sidebar is drawn and its Host files threads", () => {
  const applied: SidebarViewMode[] = [];
  const source: ViewModeCommandCenterSource = {
    supported: true,
    foldersDrawn: true,
    labels: {
      section: "Actions",
      showFolders: "Show folders",
      showByDirectory: "Show by directory",
      showRecent: "Show recent threads",
    },
    icons: {},
    setViewMode: (mode) => applied.push(mode),
  };

  expect(buildViewModeContributions({ ...source, supported: false })).toEqual([]);
  expect(buildViewModeContributions({ ...source, foldersDrawn: false })).toEqual([]);

  const shown = buildViewModeContributions(source);
  expect(shown.map((entry) => entry.presentation)).toMatchObject([
    { kind: "action", title: "Show folders" },
    { kind: "action", title: "Show by directory" },
    { kind: "action", title: "Show recent threads" },
  ]);
  for (const entry of shown) entry.run();
  expect(applied).toEqual(["folders", "directory", "recent"]);
});
