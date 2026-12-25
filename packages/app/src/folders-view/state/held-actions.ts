import type { FolderSidebarActions } from "@/folders-view/model/actions";

function refuseEdit(): false {
  return false;
}

function refuseFolderOrMove(): null {
  return null;
}

export function heldActions(): FolderSidebarActions {
  return {
    newFolder: refuseFolderOrMove,
    renameFolder: refuseEdit,
    removeFolder: refuseEdit,
    removeFolders: refuseEdit,
    moveFolder: refuseEdit,
    moveThread: refuseFolderOrMove,
    sortThread: refuseEdit,
    setFolderPinned: refuseEdit,
    setFolderCollapsed: refuseEdit,
    setFolderPlace: refuseEdit,
    setFolderPlaces: refuseEdit,
  };
}

export function holdFolderSidebarActions(
  actions: FolderSidebarActions,
  isHeld: () => boolean,
): FolderSidebarActions {
  const held = heldActions();
  function current(): FolderSidebarActions {
    return isHeld() ? held : actions;
  }
  return {
    newFolder: (input) => current().newFolder(input),
    renameFolder: (folderId, name) => current().renameFolder(folderId, name),
    removeFolder: (folderId) => current().removeFolder(folderId),
    removeFolders: (removal) => current().removeFolders(removal),
    moveFolder: (input) => current().moveFolder(input),
    moveThread: (input) => current().moveThread(input),
    sortThread: (thread) => current().sortThread(thread),
    setFolderPinned: (input) => current().setFolderPinned(input),
    setFolderCollapsed: (input) => current().setFolderCollapsed(input),
    setFolderPlace: (folderId, place) => current().setFolderPlace(folderId, place),
    setFolderPlaces: (folderId, changes) => current().setFolderPlaces(folderId, changes),
  };
}
