import type { ReactNode } from "react";
import { create } from "zustand";
import type { SidebarFocusCrumb, SidebarFocusTarget } from "./model";

export interface ThreadHeadingMenuState {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}

export interface ThreadHeadingFocusEntry {
  trail: readonly SidebarFocusCrumb[];
  focusOn: (target: SidebarFocusTarget | null) => void;
  /** Static fallback actions node when no controlled menu renderer is provided. */
  actions?: ReactNode;
  /** Controlled actions renderer so hovering off the heading while the menu is open keeps ⋮ visible. */
  renderActions?: (menuState: ThreadHeadingMenuState) => ReactNode;
}

interface ThreadHeadingFocusStore {
  entry: ThreadHeadingFocusEntry | null;
}

/**
 * Latest focused breadcrumb state reported by the active folder or project list, consumed by
 * `ThreadSectionHeading` (both inline and sticky mobile) on standard themes so `Threads` itself
 * serves as the root crumb without a separate second `Top` row below it.
 */
export const useThreadHeadingFocusStore = create<ThreadHeadingFocusStore>(() => ({
  entry: null,
}));

const reportedEntries = new Map<string, ThreadHeadingFocusEntry>();

export function reportThreadHeadingFocus(
  reporterId: string,
  entry: ThreadHeadingFocusEntry | null,
): void {
  if (entry) reportedEntries.set(reporterId, entry);
  else reportedEntries.delete(reporterId);
  const latest = [...reportedEntries.values()].at(-1) ?? null;
  useThreadHeadingFocusStore.setState({ entry: latest });
}
