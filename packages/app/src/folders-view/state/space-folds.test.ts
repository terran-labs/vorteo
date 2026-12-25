import { describe, expect, test } from "vitest";
import { withFoldersHeldOpen } from "@/folders-view/model/reveal";
import { readTreeState } from "@/folders-view/model/tree-wire";
import { enterSpace, forgetSpaceFold, NO_SPACE_FOLDS, withSpaceFolds } from "./space-folds";

// redwood (a Project) holds oak, elm and plans; plans (a plain folder) holds the Space ash, and ash
// holds the Space loft. fir is a pinned Space.
const parents = new Map([
  ["redwood", null],
  ["oak", "redwood"],
  ["elm", "redwood"],
  ["plans", "redwood"],
  ["ash", "plans"],
  ["loft", "ash"],
  ["fir", null],
]);
const folders = new Map([...parents.keys()].map((id) => [id, { pinned: id === "fir" }]));
const spaceFolderIds = new Set(["oak", "elm", "ash", "loft", "fir"]);
const drawn = { folders, parents, spaceFolderIds, foldedByHand: false };

const tap = (folderId: string, state = NO_SPACE_FOLDS) =>
  enterSpace(state, { ...drawn, folderId, tapped: true });
const enter = (folderId: string, state = NO_SPACE_FOLDS) =>
  enterSpace(state, { ...drawn, folderId, tapped: false });

describe("entering a Space", () => {
  test("a tap opens its folder and folds the other Spaces, never those above it or pinned ones", () => {
    expect(tap("oak").folds).toEqual({ oak: false, elm: true, ash: true, loft: true });
    expect(tap("loft").folds).toEqual({ oak: true, elm: true, loft: false });
  });

  test("another way in folds the others too, but the first Space after a start folds nothing", () => {
    const started = enter("oak");
    expect(started.folds).toEqual({});
    const moved = enter("elm", started);
    expect(moved.folds).toEqual({ oak: true, ash: true, loft: true });
    // Coming back to the list with the same Space open leaves what was opened by hand.
    const peeked = forgetSpaceFold(moved, "oak");
    expect(enter("elm", peeked)).toBe(peeked);
  });

  test("a Space whose host is away stays folded", () => {
    const away = { ...drawn, spaceFolderIds: new Set(["oak", "ash", "loft", "fir"]) };
    const next = enterSpace(tap("oak"), { ...away, folderId: "ash", tapped: true });
    expect(next.folds.elm).toBe(true);
  });

  test("the folds lie over the saved ones, and the arrow brings the saved one back", () => {
    const saved = { ...readTreeState(null), treeCollapsed: { oak: true, redwood: true } };
    const state = tap("oak");
    const { treeCollapsed } = withSpaceFolds(saved, state.folds);
    expect(treeCollapsed).toMatchObject({ oak: false, elm: true, redwood: true });
    expect(saved.treeCollapsed).toEqual({ oak: true, redwood: true });
    expect(withSpaceFolds(saved, forgetSpaceFold(state, "oak").folds).treeCollapsed.oak).toBe(true);
  });

  test("the folders above the open Space are drawn open, until one is folded by hand", () => {
    const saved = { ...readTreeState(null), treeCollapsed: { redwood: true, plans: true } };
    const folded = ({ heldOpen }: typeof NO_SPACE_FOLDS) =>
      Object.keys(withFoldersHeldOpen(saved, heldOpen).treeCollapsed);
    const started = enter("ash");
    expect(folded(started)).toEqual([]);
    expect(folded(tap("oak", started))).toEqual(["plans"]);
    expect(folded(tap("fir", started))).toEqual(["redwood", "plans"]);
    expect(folded(forgetSpaceFold(started, "plans"))).toEqual(["plans"]);
    const byHand = enterSpace(started, {
      ...drawn,
      folderId: "oak",
      tapped: false,
      foldedByHand: true,
    });
    expect(folded(byHand)).toEqual(["redwood", "plans"]);
  });
});
