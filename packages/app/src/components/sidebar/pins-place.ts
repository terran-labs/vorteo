import type { SidebarStructure } from "@/folders-view/model/structure";

/** Where the sidebar draws Pinned, and whether the header with its button is there. */
export interface SidebarPinsPlace {
  /** The folder sidebar's header row, with its Pinned button, is drawn. */
  header: boolean;
  /** Pinned stands between that header and the list: a docked frame. */
  aboveList: boolean;
  /** Pinned stands with the global cards: a floating frame. */
  inGlobalCards: boolean;
  /** Today's list draws its own Pinned section: a docked frame without the folder sidebar. */
  inTodaysList: boolean;
}

export function resolveSidebarPinsPlace(input: {
  docked: boolean;
  structure: SidebarStructure;
  pinsVisible: boolean;
}): SidebarPinsPlace {
  const header = input.structure === "folders";
  // Today's list has no button to bring Pinned back, so there a hidden choice waits.
  const visible = input.structure === "today" || input.pinsVisible;
  return {
    header,
    aboveList: header && input.docked && visible,
    inGlobalCards: !input.docked && visible,
    inTodaysList: input.docked && !header,
  };
}
