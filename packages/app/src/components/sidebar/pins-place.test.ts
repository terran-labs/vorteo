import { expect, it } from "vitest";
import { resolveSidebarPinsPlace } from "./pins-place";

it.each([
  // A docked frame shows Pinned above the folders; hiding it leaves the header's button.
  { docked: true, structure: "folders", pinsVisible: true, places: ["header", "aboveList"] },
  { docked: true, structure: "folders", pinsVisible: false, places: ["header"] },
  // A floating frame keeps Pinned with the global cards and hides it there.
  { docked: false, structure: "folders", pinsVisible: true, places: ["header", "inGlobalCards"] },
  { docked: false, structure: "folders", pinsVisible: false, places: ["header"] },
  // Without the folder sidebar there is no button, so a hidden choice never hides Pinned.
  { docked: true, structure: "today", pinsVisible: false, places: ["inTodaysList"] },
  { docked: false, structure: "today", pinsVisible: false, places: ["inGlobalCards"] },
] as const)(
  "$structure, docked $docked, Pinned on $pinsVisible: $places",
  ({ places, ...input }) => {
    const shown = Object.entries(resolveSidebarPinsPlace(input)).flatMap(([place, on]) =>
      on ? [place] : [],
    );
    expect(shown).toEqual(places);
  },
);
