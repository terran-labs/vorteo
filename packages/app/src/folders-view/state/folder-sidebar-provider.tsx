import { createContext, useContext, type ReactNode } from "react";
import type { SidebarWorkspaceEntry } from "@/hooks/sidebar-workspaces-view-model";
import { useBuiltFolderSidebar, type FolderSidebar } from "./use-folder-sidebar";

const FolderSidebarContext = createContext<FolderSidebar | null>(null);

const NOTHING_HIDDEN: ReadonlySet<string> = new Set();
const NO_WORKSPACES: ReadonlyMap<string, SidebarWorkspaceEntry> = new Map();

/**
 * Works the folder sidebar out once for the list, the rail and the dialogs, which all show the same
 * tree. While `active` is false nothing draws it, so no thread is read.
 */
export function FolderSidebarProvider({
  active,
  workspaceEntries,
  children,
}: {
  active: boolean;
  workspaceEntries: ReadonlyMap<string, SidebarWorkspaceEntry>;
  children: ReactNode;
}) {
  const sidebar = useBuiltFolderSidebar({
    active,
    workspaceEntries: active ? workspaceEntries : NO_WORKSPACES,
  });
  return <FolderSidebarContext.Provider value={sidebar}>{children}</FolderSidebarContext.Provider>;
}

export function useFolderSidebar(): FolderSidebar {
  const sidebar = useContext(FolderSidebarContext);
  if (sidebar === null) throw new Error("useFolderSidebar needs a FolderSidebarProvider");
  return sidebar;
}

export function useOptionalFolderSidebar(): FolderSidebar | null {
  return useContext(FolderSidebarContext);
}

/**
 * The folders the project filter leaves out, for the Pinned section. None while the list does not
 * show folders: no thread is read then, so nothing tells which folders hold one.
 */
export function useFoldersOutsideFilter(): ReadonlySet<string> {
  const sidebar = useContext(FolderSidebarContext);
  return sidebar?.hiddenFolderIds ?? NOTHING_HIDDEN;
}
