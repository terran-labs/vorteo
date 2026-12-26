import { expect, it } from "vitest";
import {
  addressForActiveSection,
  sectionForPath,
  settingsLink,
  matchPanes,
  visibleSettingsSections,
} from "./navigation-model";
import { searchSettings } from "@/settings-catalog/search";
import { SETTINGS_SECTIONS, getPane, panesForSection } from "@/settings-catalog/catalog";
const context = {
  isDesktopApp: true,
  isWeb: true,
  isNative: false,
  hasHosts: true,
  hasInstallation: true,
  hardwareKeyboardPresent: true,
};
it("resolves old addresses and preserves precise row links", () => {
  expect(sectionForPath("/settings/hosts/example/host")).toBe("nodes");
  expect(sectionForPath("/settings/hosts/example/projects/proj-1")).toBe("projects");
  expect(sectionForPath("/settings/hosts/example/plugins/p1/s1")).toBe("tools");
  expect(sectionForPath("/settings/accounts")).toBe("accounts");
  expect(sectionForPath("/settings/providers")).toBe("accounts");
  expect(sectionForPath("/settings/appearance")).toBe("appearance");
  expect(sectionForPath("/settings/interface")).toBe("appearance");
  expect(sectionForPath("/settings/workers")).toBe("nodes");
  expect(sectionForPath("/settings/maintenance")).toBe("system");
  expect(settingsLink("appearance", "appearance.theme")).toBe(
    "/settings/appearance?setting=appearance.theme",
  );
});
it("keeps a restart link's request in the address only while System is read", () => {
  const link = { pathname: "/settings/general", search: "?installation=1&restart=request-1" };
  const system = "/settings/system?installation=1&restart=request-1";
  expect(addressForActiveSection(link, "system")).toBe(system);
  const opened = { pathname: "/settings/system", search: "?installation=1&restart=request-1" };
  expect(addressForActiveSection(opened, "system")).toBeNull();
  expect(addressForActiveSection(opened, "appearance")).toBe("/settings/appearance");
  const left = { pathname: "/settings/appearance", search: "" };
  expect(addressForActiveSection(left, "system")).toBe("/settings/system");
  expect(addressForActiveSection({ pathname: "/settings", search: "" }, "system")).toBeNull();
});
const sections = SETTINGS_SECTIONS.map((section) => ({
  id: section.id,
  label: section.label,
  panes: panesForSection(section.id, context),
}));
it("finds moved panes by their row or section terms", () => {
  expect(matchPanes(sections, "terminal")).toContain("terminal.terminal");
  expect(matchPanes(sections, "Help")).toContain("general.about");
  expect(matchPanes(sections, "Workers")).toContain("environments.environments");
  expect(matchPanes(sections, "Skills")).toContain("agents.skills");
  expect(matchPanes(sections, "Plugins")).toContain("plugins.plugins");
});

it("replaces the current desktop page when a jump targets a pane in another section", () => {
  const view = { kind: "section", section: "profiles" } as const;
  const target = getPane("system.health")!;
  const displayed = visibleSettingsSections(sections, target.section, view, false);
  expect(displayed.map(({ id }) => id)).toEqual([target.section]);
  expect(displayed[0]?.panes).toContain(target);
});

it("searches across desktop pages and shows only the chosen result's section after selection", () => {
  const view = { kind: "section", section: "profiles" } as const;
  const target = getPane("appearance.appearance")!;
  const entry = {
    id: "appearance.theme",
    label: "Theme",
    pane: target.id,
    section: target.section,
  };
  const searching = visibleSettingsSections(sections, "profiles", view, true);
  expect(searching).toBe(sections);
  const [result] = searchSettings([entry], "theme");
  const displayed = visibleSettingsSections(sections, result.entry.section, view, false);
  expect(displayed.map(({ id }) => id)).toEqual(["appearance"]);
  expect(displayed[0]?.panes).toContain(target);
});
