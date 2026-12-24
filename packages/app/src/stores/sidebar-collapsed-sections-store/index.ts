import { recordSidebarChange } from "@/sidebar-state/changes";
import AsyncStorage from "@/storage/app-storage";
import { create } from "zustand";
import { persist } from "zustand/middleware";
import { createValidatedPersistStorage } from "@/storage/validated-persist-storage";
import {
  type CollapsedProjectsState,
  type PersistedCollapsedProjects,
  mergePersistedCollapsedProjects,
  PersistedCollapsedProjectsSchema,
  serializeCollapsedProjects,
  setProjectCollapsed,
  togglePinnedCollapsed,
  toggleProjectCollapsed,
  toggleWorkspaceGroupCollapsed,
} from "./state";

interface SidebarCollapsedSectionsState extends CollapsedProjectsState {
  toggleProjectCollapsed: (projectKey: string) => void;
  setProjectCollapsed: (projectKey: string, collapsed: boolean) => void;
  setAllProjectsCollapsed: (projectKeys: readonly string[], collapsed: boolean) => void;
  toggleWorkspaceGroupCollapsed: (workspaceGroupKey: string) => void;
  setAllWorkspaceGroupsCollapsed: (groupKeys: readonly string[], collapsed: boolean) => void;
  togglePinnedCollapsed: () => void;
}

export const useSidebarCollapsedSectionsStore = create<SidebarCollapsedSectionsState>()(
  persist<SidebarCollapsedSectionsState, [], [], PersistedCollapsedProjects>(
    (set) => ({
      collapsedProjectKeys: new Set(),
      collapsedWorkspaceGroupKeys: new Set(),
      collapsedPinned: false,
      toggleProjectCollapsed: (projectKey) =>
        set((state) => {
          const next = toggleProjectCollapsed(state, projectKey);
          recordSidebarChange({
            collapsedProjects: { [projectKey]: next.collapsedProjectKeys.has(projectKey) },
          });
          return next;
        }),
      setProjectCollapsed: (projectKey, collapsed) =>
        set((state) => {
          recordSidebarChange({ collapsedProjects: { [projectKey]: collapsed } });
          return setProjectCollapsed(state, projectKey, collapsed);
        }),
      setAllProjectsCollapsed: (projectKeys, collapsed) =>
        set((state) => {
          const next = new Set(state.collapsedProjectKeys);
          const changes: Record<string, boolean> = {};
          let changed = false;
          for (const key of projectKeys) {
            if (next.has(key) === collapsed) continue;
            if (collapsed) next.add(key);
            else next.delete(key);
            changes[key] = collapsed;
            changed = true;
          }
          if (!changed) return state;
          recordSidebarChange({ collapsedProjects: changes });
          return { ...state, collapsedProjectKeys: next };
        }),
      toggleWorkspaceGroupCollapsed: (workspaceGroupKey) =>
        set((state) => {
          const next = toggleWorkspaceGroupCollapsed(state, workspaceGroupKey);
          recordSidebarChange({
            collapsedWorkspaceGroups: {
              [workspaceGroupKey]: next.collapsedWorkspaceGroupKeys.has(workspaceGroupKey),
            },
          });
          return next;
        }),
      setAllWorkspaceGroupsCollapsed: (groupKeys, collapsed) =>
        set((state) => {
          const changed = groupKeys.filter(
            (key) => state.collapsedWorkspaceGroupKeys.has(key) !== collapsed,
          );
          if (changed.length === 0) return state;
          const next = new Set(state.collapsedWorkspaceGroupKeys);
          for (const key of changed) {
            if (collapsed) next.add(key);
            else next.delete(key);
          }
          recordSidebarChange({
            collapsedWorkspaceGroups: Object.fromEntries(changed.map((key) => [key, collapsed])),
          });
          return { ...state, collapsedWorkspaceGroupKeys: next };
        }),
      togglePinnedCollapsed: () =>
        set((state) => {
          const next = togglePinnedCollapsed(state);
          recordSidebarChange({ collapsedPinned: next.collapsedPinned });
          return next;
        }),
    }),
    {
      name: "sidebar-collapsed-sections",
      storage: createValidatedPersistStorage(AsyncStorage, PersistedCollapsedProjectsSchema),
      partialize: (state) => serializeCollapsedProjects(state),
      merge: (persistedState, currentState) =>
        mergePersistedCollapsedProjects(persistedState, currentState),
    },
  ),
);
