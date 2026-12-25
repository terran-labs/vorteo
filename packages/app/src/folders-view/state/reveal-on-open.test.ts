import { describe, expect, test } from "vitest";
import { withFoldersHeldOpen } from "@/folders-view/model/reveal";
import { EMPTY_TREE_STATE } from "@/folders-view/model/tree-wire";
import {
  foldByHand,
  NOTHING_SHOWN,
  openThread,
  showAgain,
  type RevealState,
} from "./reveal-on-open";

const QUOTE = { key: "thread:host:quote", folders: ["kitchen", "cabinets"], top: null };
const PERMIT = { key: "thread:host:permit", folders: ["roof"], top: null };
const LOOSE = { key: "thread:host:loose", folders: [], top: null };

/** The folders drawn folded when all of them are stored folded. */
function folded(state: RevealState): string[] {
  const tree = {
    ...EMPTY_TREE_STATE,
    treeCollapsed: { kitchen: true, cabinets: true, roof: true },
  };
  return Object.keys(withFoldersHeldOpen(tree, state.heldOpen).treeCollapsed);
}

function open(state: RevealState, thread: typeof QUOTE, requestId: number | null = null) {
  return openThread(state, { ...thread, requestId });
}

describe("what opening a thread does to the folder sidebar", () => {
  test("R1 the folders above it open while it is on screen and fold again when the owner leaves", () => {
    const reading = open(NOTHING_SHOWN, QUOTE);
    expect(folded(reading)).toEqual(["roof"]);
    expect(reading.toShow?.key).toBe(QUOTE.key);
    expect(folded(open(reading, PERMIT))).toEqual(["kitchen", "cabinets"]);
    expect(folded(open(reading, LOOSE))).toEqual(["kitchen", "cabinets", "roof"]);
  });

  test("R2 a folder folded by hand stays folded, on a redraw and on a return to the thread", () => {
    const foldedNow = foldByHand(open(NOTHING_SHOWN, QUOTE), {
      folderId: "kitchen",
      collapsed: true,
    });
    expect(folded(foldedNow)).toContain("kitchen");
    expect(open(foldedNow, QUOTE)).toBe(foldedNow);
    expect(showAgain(foldedNow)).toBe(foldedNow);
    const returned = open(open(foldedNow, PERMIT), QUOTE);
    expect(folded(returned)).toContain("kitchen");
    expect(returned.toShow).toBeNull();
  });

  test("R3 Open on a question shows its thread again, once for each press", () => {
    const pressed = open(NOTHING_SHOWN, QUOTE, 1);
    const foldedNow = foldByHand(pressed, { folderId: "kitchen", collapsed: true });
    expect(open(foldedNow, QUOTE, 1)).toBe(foldedNow);
    // The question's highlight ends by itself, which asks for nothing.
    expect(open(foldedNow, QUOTE)).toBe(foldedNow);
    const again = open(foldedNow, QUOTE, 2);
    expect(folded(again)).toEqual(["roof"]);
    expect(again.toShow?.key).toBe(QUOTE.key);
  });

  test("R4 folding a folder the thread is not in leaves the thread shown", () => {
    const reading = open(NOTHING_SHOWN, QUOTE);
    expect(foldByHand(reading, { folderId: "roof", collapsed: true })).toBe(reading);
  });
});
