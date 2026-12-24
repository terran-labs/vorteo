import { useMemo } from "react";
import { useIsDockedChrome } from "@/appearance/shape";
import { withFoldersHeldOpen } from "@/folders-view/model/reveal";
import type { TreeState } from "@/folders-view/model/tree-wire";
import { useThreadReveal } from "./reveal-on-open";
import { useSpaceFolds, withSpaceFolds } from "./space-folds";

/**
 * The saved tree as this device draws it: over the saved folds lie those that entering a Space
 * made, and over both the folders held open around the open Space and the open thread. Entering a
 * Space folds only with the docked look, so another theme draws none of its folds.
 */
export function useDrawnTreeState(saved: TreeState): TreeState {
  const { folds, heldOpen: aroundSpace } = useSpaceFolds();
  const docked = useIsDockedChrome();
  const aroundThread = useThreadReveal((state) => state.heldOpen);
  return useMemo(
    () =>
      docked
        ? withFoldersHeldOpen(withSpaceFolds(saved, folds), [...aroundSpace, ...aroundThread])
        : withFoldersHeldOpen(saved, aroundThread),
    [aroundSpace, aroundThread, docked, folds, saved],
  );
}
