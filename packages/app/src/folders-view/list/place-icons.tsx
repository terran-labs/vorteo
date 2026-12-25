import { createContext, useContext, useMemo, useState, type ReactNode } from "react";
import { shallow } from "zustand/shallow";
import { useSidebarModel } from "@/components/sidebar/sidebar-model";
import { createUnchangedKeeper } from "@/folders-view/state/keep-unchanged";
import type { ProjectIconTarget } from "@/projects/icon-target";
import { useProjectIcons } from "@/projects/icons";
import { resolveSidebarProjectIconTargets } from "@/utils/sidebar-project-row-model";

const NO_TARGETS: ProjectIconTarget[] = [];
const PlaceIconsContext = createContext<ReadonlyMap<string, string | null>>(new Map());

const createTargetKeeper = () =>
  createUnchangedKeeper<ProjectIconTarget>({
    keyOf: (target) => target.projectViewKey,
    same: shallow,
  });

/**
 * Reads every Project's own logo once for the folder list, its rail and their menus. The logos keep
 * their identity while no Project or logo changed, so an update of a thread redraws none of them.
 */
export function PlaceIconsProvider({ active, children }: { active: boolean; children: ReactNode }) {
  const { allProjects } = useSidebarModel();
  const [keepUnchangedTargets] = useState(createTargetKeeper);
  const projects = useMemo(
    () =>
      active ? keepUnchangedTargets(resolveSidebarProjectIconTargets(allProjects)) : NO_TARGETS,
    [active, allProjects, keepUnchangedTargets],
  );
  const icons = useProjectIcons({ projects });
  return <PlaceIconsContext.Provider value={icons}>{children}</PlaceIconsContext.Provider>;
}

/** The logo of the Project at a place, or null for a Project without one. */
export function usePlaceIcon(placeKey: string): string | null {
  return useContext(PlaceIconsContext).get(placeKey) ?? null;
}
