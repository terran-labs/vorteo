import { useCallback, useEffect, useMemo, useState } from "react";
import { useRouter } from "expo-router";
import { isWeb } from "@/constants/platform";
import type { SettingsView } from "@/navigation/settings-navigation";
import {
  resolveSettingsTarget,
  SETTINGS_ENTRIES,
  type SettingsSectionId,
} from "@/settings-catalog/catalog";
import { buildSettingsSectionRoute } from "@/utils/host-routes";
import type { SettingsJumpTarget } from "./settings-jump";
import type { ResolvedSettingsEntry, SettingsSearchControls } from "./settings-scroll-page";
import type { useSettingsNavigation } from "./use-settings-navigation";

/** The two pages that open over Tools & Skills. */
export type ToolsDrillIn = "skills" | "plugins";

const DRILL_IN_PANES = {
  skills: "agents.skills",
  plugins: "plugins.plugins",
} as const satisfies Record<ToolsDrillIn, string>;

function drillInForPane(paneId: string | null | undefined): ToolsDrillIn | null {
  if (paneId === DRILL_IN_PANES.skills) return "skills";
  if (paneId === DRILL_IN_PANES.plugins) return "plugins";
  return null;
}

/** The page an address names: by its section, such as `/settings/skills`, or by its `?setting=`. */
function drillInForAddress(section: string, settingId: string | null): ToolsDrillIn | null {
  const entry = settingId ? SETTINGS_ENTRIES.find((item) => item.id === settingId) : undefined;
  return drillInForPane(entry?.pane ?? resolveSettingsTarget(section).pane);
}

/** Leaves Tools & Skills in an address that named the page just closed, so a reload stays there. */
function leaveDrillInAddress() {
  if (!isWeb || typeof window === "undefined") return;
  const { pathname, search } = window.location;
  const section = /^\/settings\/([^/]+)\/?$/.exec(pathname)?.[1];
  if (!section) return;
  if (!drillInForAddress(section, new URLSearchParams(search).get("setting"))) return;
  window.history.replaceState(window.history.state, "", buildSettingsSectionRoute("tools"));
}

interface ToolsDrillInInput {
  view: SettingsView;
  settingId: string | null;
  installationRequested: boolean;
  restartRequestId: string | null;
  isCompactLayout: boolean;
  hasHosts: boolean;
  navigation: ReturnType<typeof useSettingsNavigation>;
  closeShortcuts: () => void;
}

/**
 * Skills library and Plugins open as their own page over Tools & Skills. This owns which one is
 * open, and wraps the page's own ways of moving (sidebar, search, jumps) so each opens or leaves
 * it correctly.
 */
export function useToolsDrillIn({
  view,
  settingId,
  installationRequested,
  restartRequestId,
  isCompactLayout,
  hasHosts,
  navigation,
  closeShortcuts,
}: ToolsDrillInInput) {
  const router = useRouter();
  const { search: pageSearch, results, handleSelectSection, handleSelectResult } = navigation;
  const { onChangeQuery, activeResultId } = pageSearch;
  const jumpOnPage = navigation.jumpTo;
  const onSectionPage = view.kind === "section";

  const namedDrillIn = view.kind === "section" ? drillInForAddress(view.section, settingId) : null;
  // Plugins needs a host, so its address opens it once one is known.
  const routeDrillIn = namedDrillIn === "plugins" && !hasHosts ? null : namedDrillIn;
  // Every new address decides again, so one that names no page closes a page opened by hand.
  const route = JSON.stringify([view, settingId, installationRequested, restartRequestId]);
  const [drillIn, setDrillIn] = useState<ToolsDrillIn | null>(routeDrillIn);
  useEffect(() => {
    setDrillIn(routeDrillIn);
  }, [route, routeDrillIn]);

  const navigateToDrillIn = useCallback(
    (target: ToolsDrillIn) => {
      const href = buildSettingsSectionRoute(target);
      if (isCompactLayout) router.push(href);
      else router.replace(href);
    },
    [isCompactLayout, router],
  );

  /** From a Libraries row, which a search also shows; an open search would hide the page. */
  const openDrillIn = useCallback(
    (target: ToolsDrillIn) => {
      if (target === "plugins" && !hasHosts) return;
      onChangeQuery("");
      if (!onSectionPage) {
        navigateToDrillIn(target);
        return;
      }
      jumpOnPage({ pane: DRILL_IN_PANES[target], animated: false, focus: false });
      setDrillIn(target);
    },
    [hasHosts, jumpOnPage, navigateToDrillIn, onChangeQuery, onSectionPage],
  );

  /** Back lands on Tools & Skills, also when a search on another page opened this one. */
  const closeDrillIn = useCallback(() => {
    setDrillIn(null);
    jumpOnPage({ pane: DRILL_IN_PANES.skills, animated: false, focus: false });
    leaveDrillInAddress();
  }, [jumpOnPage]);

  const selectSection = useCallback(
    (section: SettingsSectionId) => {
      setDrillIn(null);
      closeShortcuts();
      handleSelectSection(section);
    },
    [closeShortcuts, handleSelectSection],
  );

  const selectResult = useCallback(
    (entry: ResolvedSettingsEntry) => {
      closeShortcuts();
      const target = entry.open ? null : drillInForPane(entry.pane);
      if (target && !onSectionPage) {
        onChangeQuery("");
        navigateToDrillIn(target);
        return;
      }
      setDrillIn(target);
      handleSelectResult(entry);
    },
    [closeShortcuts, handleSelectResult, navigateToDrillIn, onChangeQuery, onSectionPage],
  );

  const jumpTo = useCallback(
    (target: SettingsJumpTarget) => {
      const next = drillInForPane(target.pane);
      setDrillIn(next === "plugins" && !hasHosts ? null : next);
      jumpOnPage(target);
    },
    [hasHosts, jumpOnPage],
  );

  // Enter picks the highlighted result the same way a tap does, drill-ins included.
  const search = useMemo<SettingsSearchControls>(
    () => ({
      ...pageSearch,
      onSubmit: () => {
        const chosen = results.find((result) => result.entry.id === activeResultId) ?? results[0];
        if (chosen) selectResult(chosen.entry);
      },
    }),
    [activeResultId, pageSearch, results, selectResult],
  );

  return { drillIn, search, openDrillIn, closeDrillIn, selectSection, selectResult, jumpTo };
}
