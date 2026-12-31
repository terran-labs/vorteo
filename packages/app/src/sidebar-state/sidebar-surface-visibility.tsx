import { createContext, useContext } from "react";

/**
 * True whenever a sidebar surface that hosts its own offline cloud indicator (expanded sidebar
 * bottom footer, collapsed desktop rail, open mobile drawer, or desktop Settings split sidebar)
 * is currently visible. Header fallbacks hide themselves while this is true so the indicator
 * never renders twice at once.
 */
const SidebarSurfaceVisibleContext = createContext(false);

export const SidebarSurfaceVisibleProvider = SidebarSurfaceVisibleContext.Provider;

export function useIsSidebarSurfaceVisible(): boolean {
  return useContext(SidebarSurfaceVisibleContext);
}
