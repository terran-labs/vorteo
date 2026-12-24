import { create } from "zustand";
import { foldersToReveal } from "@/folders-view/model/reveal";
import type { FolderViewThread } from "@/folders-view/model/rows";
import {
  treeThreadEntry,
  type ThreadRef,
  type TreePatch,
  type TreeState,
} from "@/folders-view/model/tree-wire";

/**
 * The threads already revealed in this run of the app. It outlives the folder list, which is
 * drawn again when the sidebar collapses, the drawer reopens or the layout changes, so a folder
 * the owner folded after its thread was revealed is never opened again by the same thread.
 */
export const useRevealedThreads = create<{
  revealed: ReadonlySet<string>;
  remember: (key: string) => void;
}>((set) => ({
  revealed: new Set(),
  remember: (key) => set((state) => ({ revealed: new Set(state.revealed).add(key) })),
}));

interface RevealOnOpen {
  /** The thread to remember as revealed; null when it is not revealed now. */
  remember: string | null;
  /** The collapse patch to commit; null when every folder above it is already open. */
  patch: TreePatch | null;
}

const NOTHING: RevealOnOpen = { remember: null, patch: null };

/**
 * What opening a thread does: the first time a thread opens while the list holds it, the folders
 * above it that are closed open, with one collapse patch, or with none when they are all open.
 * Nothing happens again for that thread, and nothing happens while the sidebar's Host does not
 * file threads in folders or the folder set-up is still running; the reveal then waits.
 */
export function revealOnOpen(input: {
  open: ThreadRef | null;
  /** The thread whose folders are opened: the top starter of one drawn under another. */
  filedAs?: ThreadRef;
  threads: readonly FolderViewThread[];
  tree: TreeState;
  /** `FolderTree.parents`. */
  parents: ReadonlyMap<string, string | null>;
  revealed: ReadonlySet<string>;
  /** The sidebar's Host files threads in folders and its own state has arrived. */
  supported: boolean;
  setupInFlight: boolean;
}): RevealOnOpen {
  const { open } = input;
  if (open === null || !input.supported || input.setupInFlight) return NOTHING;
  const key = treeThreadEntry(open.serverId, open.threadId);
  if (input.revealed.has(key)) return NOTHING;
  const filed = input.filedAs ?? open;
  const thread = input.threads.find(
    (candidate) => candidate.serverId === filed.serverId && candidate.id === filed.threadId,
  );
  if (!thread) return NOTHING;
  const folderIds = foldersToReveal(thread, input.tree, input.parents);
  if (folderIds.length === 0) return { remember: key, patch: null };
  return {
    remember: key,
    patch: { treeCollapsed: Object.fromEntries(folderIds.map((id) => [id, null])) },
  };
}
