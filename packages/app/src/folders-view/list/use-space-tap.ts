import { useLayoutEffect } from "react";
import type { FolderTree, FolderViewThread } from "@/folders-view/model/rows";
import { foldersAbove } from "@/folders-view/model/reveal";
import { treeFolderEntry, treeFolderIdForSpace } from "@/folders-view/model/tree-wire";
import { useIsDockedChrome } from "@/appearance/shape";
import { useStableEvent } from "@/hooks/use-stable-event";
import {
  navigateToWorkspace,
  useActiveWorkspaceSelection,
} from "@/stores/navigation-active-workspace-store";
import { enterSpaceByName, useThreadReveal } from "../state/reveal-on-open";
import { drawnRowTop } from "../state/row-position";
import { enterSpace, useSpaceFolds } from "../state/space-folds";

interface SpaceRef {
  serverId: string;
  workspaceId: string;
}

function folderOfSpace({ serverId, workspaceId }: SpaceRef): string {
  return treeFolderIdForSpace(serverId, workspaceId);
}

/**
 * What a tap on a Space's name does: its last thread opens, its folder unfolds and the other Spaces
 * fold. Those above it stay open while it is the open Space. Entering a Space any other way, by a thread, a question or a link, folds the others too.
 * Only with the docked look: elsewhere a name folds its own folder, and there is no tap.
 * Returns the tap. It stays the same function and reads the list only when it is used.
 */
export function useSpaceTap<T extends FolderViewThread>(input: {
  /** Every folder, filtered or not: a fold is kept only for a folder in it. */
  tree: FolderTree<T>;
  /** Every Space, filtered or not. */
  spaces: ReadonlyMap<string, SpaceRef>;
  onBeforeNavigate?: () => void;
}): ((space: SpaceRef) => void) | undefined {
  const { tree, spaces, onBeforeNavigate } = input;
  const docked = useIsDockedChrome();
  const enter = useStableEvent((folderId: string, tapped: boolean) => {
    const spaceFolderIds = new Set(Array.from(spaces.values(), folderOfSpace));
    const { shown, foldedByHand } = useThreadReveal.getState();
    const isShownBelow = shown !== null && foldersAbove(tree, shown.key).includes(folderId);
    useSpaceFolds.setState((state) =>
      enterSpace(state, {
        folderId,
        tapped,
        foldedByHand: isShownBelow && foldedByHand.has(shown.key),
        folders: tree.folders,
        parents: tree.parents,
        spaceFolderIds,
      }),
    );
  });

  const selection = useActiveWorkspaceSelection();
  const selected = selection === null ? null : folderOfSpace(selection);
  const entered = selected !== null && tree.folders.has(selected) ? selected : null;
  // Before paint, so the folders fold in the same frame as the thread changes.
  useLayoutEffect(() => {
    if (docked && entered !== null) enter(entered, false);
  }, [docked, enter, entered]);

  const tap = useStableEvent((space: SpaceRef) => {
    const folderId = folderOfSpace(space);
    const key = treeFolderEntry(folderId);
    const row = { key, top: drawnRowTop(key) };
    useThreadReveal.setState((state) =>
      enterSpaceByName(state, {
        leaving: folderId !== selected,
        isBelow: (thread) => foldersAbove(tree, thread).includes(folderId),
        row,
      }),
    );
    enter(folderId, true);
    onBeforeNavigate?.();
    navigateToWorkspace({ serverId: space.serverId, workspaceId: space.workspaceId });
  });
  return docked ? tap : undefined;
}
