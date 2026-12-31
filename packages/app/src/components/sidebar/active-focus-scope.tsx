import { createContext, useContext, type ReactNode } from "react";

export interface ActiveFocusScope {
  /** Breadcrumb bar rendered above Active status groups when zoomed into a folder, project, or thread. */
  breadcrumb: ReactNode;
  /**
   * When zoomed in, the set of `${serverId}\0${workspaceId}` keys inside the focused area
   * so Active lists only rows belonging to that area; null when viewing Top level.
   */
  focusedSpaceKeys: ReadonlySet<string> | null;
  /** The threads inside the focused area, by `folderViewThreadKey`; null when viewing Top level. */
  focusedThreadKeys: ReadonlySet<string> | null;
}

export const EMPTY_ACTIVE_FOCUS_SCOPE: ActiveFocusScope = {
  breadcrumb: null,
  focusedSpaceKeys: null,
  focusedThreadKeys: null,
};

export const ActiveFocusScopeContext = createContext<ActiveFocusScope>(EMPTY_ACTIVE_FOCUS_SCOPE);

export function useActiveFocusScope(): ActiveFocusScope {
  return useContext(ActiveFocusScopeContext);
}

export function activeFocusSpaceKey(serverId: string, workspaceId: string): string {
  return `${serverId}\0${workspaceId}`;
}
