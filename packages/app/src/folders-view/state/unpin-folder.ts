import { setFolderPinnedPatch } from "@/folders-view/model/actions";
import { readTreeState } from "@/folders-view/model/tree-wire";
import { useSidebarFolderStore } from "@/sidebar-folders/store";
import { commitSidebarPatch } from "@/sidebar-state/local";
import { isFolderSetupInFlight } from "./use-folder-setup";

/** Takes a folder out of Pinned. False while the Host sets the folders up and takes no edits. */
export function unpinFolder(folderId: string): boolean {
  if (isFolderSetupInFlight()) return false;
  const tree = readTreeState(useSidebarFolderStore.getState());
  const patch = setFolderPinnedPatch(tree, { folderId, pinned: false });
  if (patch) commitSidebarPatch(patch);
  return true;
}
