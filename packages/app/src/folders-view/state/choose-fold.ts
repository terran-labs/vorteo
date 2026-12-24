import type { FolderCollapseInput } from "@/folders-view/model/actions";
import { foldByHand, useThreadReveal } from "./reveal-on-open";
import { forgetSpaceFold, useSpaceFolds } from "./space-folds";

/** The owner folds or opens a folder: nothing this device lays over the saved fold outlasts that. */
export function chooseFold(input: FolderCollapseInput): void {
  useThreadReveal.setState((state) => foldByHand(state, input));
  useSpaceFolds.setState((state) => forgetSpaceFold(state, input.folderId));
}
