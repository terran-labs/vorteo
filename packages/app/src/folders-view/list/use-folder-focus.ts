import { useMemo } from "react";
import { useTranslation } from "react-i18next";
import {
  focusedFolderId,
  focusedFolderRows,
  focusedThreadNode,
  focusedThreadRows,
  folderFocusWorld,
  sidebarProjectFolders,
  type SidebarSpaceKey,
} from "@/folders-view/model/focus-world";
import {
  hideFoldedThreadRows,
  type FolderTree,
  type FolderTreeFolderNode,
  type FolderTreeThreadNode,
  type FolderViewRow,
  type FolderViewThread,
} from "@/folders-view/model/rows";
import { useFolderThreadFoldStore } from "@/folders-view/state/thread-fold-store";
import { useSidebarFocusController, type SidebarFocusController } from "@/sidebar-focus/context";
import {
  SIDEBAR_FOCUS_CONTENT_LEVEL,
  sidebarFocusTrail,
  type SidebarFocusCrumb,
} from "@/sidebar-focus/model";
import { FOCUS_TOP_LEVEL } from "./words";

export interface FolderFocus<T extends FolderViewThread> {
  controller: SidebarFocusController;
  /** The focused folder, whose own row the breadcrumb replaces; null with nothing focused. */
  folder: FolderTreeFolderNode<T> | null;
  /** Each sidebar Project key's folder: the folders that offer Focus on their row. */
  projectFolders: ReadonlyMap<string, string>;
  /** The focused thread, which stays as the list's first row; null unless a thread is focused. */
  thread: FolderTreeThreadNode<T> | null;
  /** The rows to draw: the focused folder's or thread's subtree, or every row. */
  rows: FolderViewRow<T>[];
  /** The breadcrumb's crumbs, or null with nothing focused. */
  trail: SidebarFocusCrumb[] | null;
  /** Levels the drawn rows sit under the list's edge: one under the breadcrumb while focused. */
  levelOffset: number;
}

/**
 * Focus for the folder sidebar: the existing Focus store and rules, over the folder sidebar's own
 * folders. The store keeps its one target, so focus is shared with today's list by its rules.
 */
export function useFolderFocus<T extends FolderViewThread>(input: {
  tree: FolderTree<T>;
  /** The sidebar's Project keys, as today's rows and the compact rail focus them. */
  projectNames: ReadonlyMap<string, string>;
  /** The sidebar's Spaces, which tie a Project key to its Project's folder. */
  workspaceEntries: ReadonlyMap<string, SidebarSpaceKey>;
  rows: FolderViewRow<T>[];
}): FolderFocus<T> {
  const { tree, projectNames, workspaceEntries, rows } = input;
  const { t } = useTranslation();
  const projectFolders = useMemo(
    () =>
      sidebarProjectFolders(tree, {
        projectKeys: projectNames.keys(),
        spaces: workspaceEntries.values(),
      }),
    [tree, projectNames, workspaceEntries],
  );
  const world = useMemo(() => folderFocusWorld(tree, projectFolders), [tree, projectFolders]);
  const controller = useSidebarFocusController({ world, enabled: true });
  const { focus } = controller;
  const folderId = focusedFolderId(focus, projectFolders);
  const thread = useMemo(() => focusedThreadNode(tree, focus), [tree, focus]);
  const opened = useFolderThreadFoldStore((state) => state.opened);
  const shown = useMemo(() => {
    const drawn = thread
      ? focusedThreadRows(tree, thread)
      : (focusedFolderRows(tree, folderId) ?? rows);
    // The focused thread is the list's top, so it stays open, as a focused folder does.
    return hideFoldedThreadRows(drawn, (key) => opened[key] !== true && key !== thread?.key);
  }, [tree, thread, folderId, rows, opened]);
  const trail = useMemo(
    () =>
      focus
        ? sidebarFocusTrail({
            target: focus,
            world,
            labels: {
              allProjects: FOCUS_TOP_LEVEL,
              factory: t("projectFactory.folder"),
              pinned: t("sidebar.pinned.title"),
              untitledThread: t("sidebar.threads.untitled"),
            },
          })
        : null,
    [focus, world, t],
  );
  const folder = folderId === null ? null : (tree.folders.get(folderId) ?? null);
  return {
    controller,
    folder,
    projectFolders,
    thread,
    rows: shown,
    trail,
    levelOffset: folder === null ? 0 : SIDEBAR_FOCUS_CONTENT_LEVEL,
  };
}
