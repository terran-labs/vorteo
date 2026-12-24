import { useLayoutEffect, useRef } from "react";
import { usePathname } from "expo-router";
import { useActiveThreadAncestorIds } from "@/components/sidebar/use-active-workspace-thread";
import { threadHolds } from "@/folders-view/model/focus-world";
import { foldedFolderAround, foldersAbove } from "@/folders-view/model/reveal";
import {
  threadsWithHelpers,
  type FolderTree,
  type FolderTreeThreadNode,
  type FolderViewThread,
} from "@/folders-view/model/rows";
import {
  treeFolderEntry,
  treeFolderIdForSpace,
  treeThreadEntry,
} from "@/folders-view/model/tree-wire";
import { useConversationHighlight } from "@/open-questions/conversation-target";
import { getFocusedAgentId } from "@/plugins/command-center/context";
import {
  useActiveWorkspaceSelection,
  type ActiveWorkspaceSelection,
} from "@/stores/navigation-active-workspace-store";
import { useWorkspaceLayoutStore } from "@/stores/workspace-layout-store";
import { parseHostAgentRouteFromPathname } from "@/utils/host-routes";
import { buildWorkspaceTabPersistenceKey } from "@/workspace-tabs/model";
import { drawnRowTop } from "./row-position";
import { useFolderThreadFoldStore } from "./thread-fold-store";
import {
  openThread,
  useFoldedFolderAround,
  useOpenFolder,
  useThreadReveal,
} from "./reveal-on-open";

/** The threads the open thread is drawn under, which must be unfolded for it to show. */
function startersAbove<T extends FolderViewThread>(tree: FolderTree<T>, openKey: string): string[] {
  const parents = threadsWithHelpers(tree);
  for (const [key, { node }] of parents) {
    if (!node.helpers.some((helper) => helper.key === openKey)) continue;
    const above = [key];
    let under = parents.get(key)?.under ?? null;
    while (under !== null && !above.includes(under)) {
      above.push(under);
      under = parents.get(under)?.under ?? null;
    }
    return above;
  }
  return [];
}

/**
 * The thread open now: the one in the open workspace's focused tab, or, on a thread's own page
 * outside any workspace, that thread. Null when none is open.
 */
function useOpenThread(
  selection: ActiveWorkspaceSelection | null,
): { serverId: string; threadId: string } | null {
  const pathname = usePathname();
  const workspaceKey = selection ? buildWorkspaceTabPersistenceKey(selection) : null;
  const agentId = useWorkspaceLayoutStore((state) =>
    getFocusedAgentId(
      workspaceKey === null ? null : (state.layoutByWorkspace[workspaceKey] ?? null),
    ),
  );
  if (selection !== null && agentId !== null) {
    return { serverId: selection.serverId, threadId: agentId };
  }
  const route = parseHostAgentRouteFromPathname(pathname);
  return route === null ? null : { serverId: route.serverId, threadId: route.agentId };
}

/**
 * Shows a thread in the folder list when it opens, however it was opened: a sidebar row, a
 * question, a link or the restore at start. The folders above it are held open while it is on
 * screen, Focus steps aside when it would hide the thread, and the list brings its row into view.
 * A helper without a row of its own is shown by the thread that started it.
 */
export function useRevealOnOpen<T extends FolderViewThread>(input: {
  tree: FolderTree<T>;
  /** Threads can be filed and the folders are settled; until then the reveal waits. */
  ready: boolean;
  focusedFolderId: string | null;
  focusedThread: FolderTreeThreadNode<T> | null;
  /** Each starter's finished threads, which sit behind one line until shown. */
  finished: ReadonlyMap<string, ReadonlySet<string>>;
  /** Each Project's folder, by the Project's key. */
  projectFolders: ReadonlyMap<string, string>;
  leaveFocus: () => void;
}): void {
  const { tree, ready, focusedFolderId, projectFolders } = input;
  const selection = useActiveWorkspaceSelection();
  const open = useOpenThread(selection);
  const serverId = open?.serverId ?? "";
  const threadId = open?.threadId ?? null;
  const ancestorIds = useActiveThreadAncestorIds(serverId, threadId);
  const requestId = useConversationHighlight(serverId, threadId ?? "")?.requestId ?? null;
  const key =
    threadId === null
      ? null
      : ([threadId, ...ancestorIds]
          .map((id) => treeThreadEntry(serverId, id))
          .find((entry) => tree.folderOfThread.has(entry)) ?? null);
  const latest = useRef(input);
  useLayoutEffect(() => {
    latest.current = input;
  });

  // Before paint, so the folders open and close in the same frame as the thread changes.
  useLayoutEffect(() => {
    if (key === null || !ready) return;
    const shown = latest.current;
    const { tree: drawn, focusedFolderId: focused, focusedThread, finished, leaveFocus } = shown;
    const before = useThreadReveal.getState();
    const folders = foldersAbove(drawn, key);
    const after = openThread(before, { key, requestId, folders, top: drawnRowTop(key) });
    if (after === before) return;
    useThreadReveal.setState(after);
    if (after.toShow !== null && !after.startersUnfolded.has(key)) {
      const folds = useFolderThreadFoldStore.getState();
      const starters = startersAbove(drawn, key);
      folds.unfold(starters);
      // A finished thread, or one under it, sits behind its starter's line of finished threads.
      starters.forEach((starter, index) => {
        const under = index === 0 ? key : starters[index - 1]!;
        if (finished.get(starter)?.has(under)) folds.setFinishedShown(starter, true);
      });
      if (starters.length > 0) {
        const startersUnfolded = new Set(after.startersUnfolded).add(key);
        useThreadReveal.setState({ startersUnfolded });
      }
    }
    const hidden = focusedThread
      ? !threadHolds(focusedThread, key)
      : focused !== null && !folders.includes(focused);
    // The thread restored at start was not asked for, so a reload keeps the owner's Focus.
    const restored = before.shown === null && requestId === null;
    if (hidden && !restored) leaveFocus();
  }, [key, requestId, ready]);

  // A file, a diff or a draft in front has no row; the open Space's folder stands for it.
  const spaceFolderId =
    selection === null ? null : treeFolderIdForSpace(selection.serverId, selection.workspaceId);
  const entry = key ?? (spaceFolderId === null ? null : treeFolderEntry(spaceFolderId));
  const around = entry === null ? null : foldedFolderAround(tree, entry, focusedFolderId);
  useLayoutEffect(() => {
    useFoldedFolderAround.setState({ folderId: around });
  }, [around]);

  // A Project's folder holds other Spaces too, so a thread filed straight in it marks no folder.
  const holder = key === null ? spaceFolderId : (tree.folderOfThread.get(key) ?? null);
  const marked = holder !== null && ![...projectFolders.values()].includes(holder);
  const unfolded = marked && around === null ? holder : null;
  useLayoutEffect(() => {
    useOpenFolder.setState({ unfolded });
  }, [unfolded]);
}
