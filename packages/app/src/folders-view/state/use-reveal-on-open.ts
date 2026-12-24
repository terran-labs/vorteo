import { useEffect, useLayoutEffect, useRef } from "react";
import { usePathname } from "expo-router";
import {
  threadsBelow,
  threadsWithHelpers,
  type FolderTree,
  type FolderViewThread,
} from "@/folders-view/model/rows";
import { treeThreadEntry, type TreeState } from "@/folders-view/model/tree-wire";
import { getFocusedAgentId } from "@/plugins/command-center/context";
import { useThreadFoldersSupported } from "@/sidebar-folders/actions";
import { commitSidebarPatch } from "@/sidebar-state/local";
import { useActiveWorkspaceSelection } from "@/stores/navigation-active-workspace-store";
import { useWorkspaceLayoutStore } from "@/stores/workspace-layout-store";
import { parseHostAgentRouteFromPathname } from "@/utils/host-routes";
import { buildWorkspaceTabPersistenceKey } from "@/workspace-tabs/model";
import { revealOnOpen, useRevealedThreads } from "./reveal-on-open";
import { useFolderThreadFoldStore } from "./thread-fold-store";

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
function useOpenThread(): { serverId: string; threadId: string } | null {
  const selection = useActiveWorkspaceSelection();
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
 * Opens the folders above a thread when it opens, however it was opened: a sidebar row, a
 * question, a link or the restore at start. Each thread is revealed once per run of the app, so
 * folding its folder afterwards stays folded, even after the list is drawn again.
 */
export function useRevealOnOpen<T extends FolderViewThread>(input: {
  tree: FolderTree<T>;
  treeState: TreeState;
  setupInFlight: boolean;
  /** Each starter's finished threads, which sit behind one line until shown. */
  finished?: ReadonlyMap<string, ReadonlySet<string>>;
}): void {
  const open = useOpenThread();
  const supported = useThreadFoldersSupported();
  const serverId = open?.serverId ?? null;
  const threadId = open?.threadId ?? null;
  const openKey = open === null ? null : treeThreadEntry(open.serverId, open.threadId);
  const holdsOpen = openKey !== null && input.tree.folderOfThread.has(openKey);
  const latest = useRef(input);
  useLayoutEffect(() => {
    latest.current = input;
  });

  useEffect(() => {
    if (serverId === null || threadId === null || !holdsOpen) return;
    const { tree, treeState, finished } = latest.current;
    const { revealed, remember } = useRevealedThreads.getState();
    const above = openKey === null ? [] : startersAbove(tree, openKey);
    if (openKey !== null && !revealed.has(openKey)) {
      const folds = useFolderThreadFoldStore.getState();
      folds.unfold(above);
      const starter = above[0];
      if (starter !== undefined && finished?.get(starter)?.has(openKey)) {
        folds.setFinishedShown(starter, true);
      }
    }
    // A thread drawn under another shows where the top of its chain is filed.
    const top = above.length > 0 ? threadsWithHelpers(tree).get(above.at(-1)!)?.node.thread : null;
    const outcome = revealOnOpen({
      open: { serverId, threadId },
      filedAs: top ? { serverId: top.serverId, threadId: top.id } : undefined,
      threads: threadsBelow(tree),
      tree: treeState,
      parents: tree.parents,
      revealed,
      supported,
      setupInFlight: input.setupInFlight,
    });
    if (outcome.remember === null) return;
    remember(outcome.remember);
    if (outcome.patch) commitSidebarPatch(outcome.patch);
  }, [serverId, threadId, openKey, holdsOpen, supported, input.setupInFlight]);
}
