/**
 * What the delivery scripts (scripts/) and the daemon both need to know about Git's worktrees.
 *
 * Node runs this file as it stands for the scripts, so it imports nothing.
 */

/**
 * In Git's folder for a worktree: the ID of the thread that had scripts/task-worktree.mjs make it.
 * Nothing else writes it. Vorteo's lock proves less, because scripts/worktree-locks.mjs also puts
 * it on worktrees made by hand.
 */
export const MADE_BY_THREAD_FILE = "vorteo-made-by-thread";

/** Branches that no cleanup touches. */
export const PROTECTED_BRANCHES: ReadonlySet<string> = new Set([
  "main",
  "next",
  "installation-integration",
]);

/** What Git keeps in a worktree's own folder while a merge, rebase or similar is under way. */
export const UNFINISHED_GIT_FILES: ReadonlySet<string> = new Set([
  "MERGE_HEAD",
  "CHERRY_PICK_HEAD",
  "REVERT_HEAD",
  "rebase-merge",
  "rebase-apply",
  "sequencer",
  "BISECT_START",
  "index.lock",
]);

export interface ListedWorktree {
  path: string;
  head: string | null;
  branch: string | null;
  locked: boolean;
  lockReason?: string;
  prunable: boolean;
  bare?: boolean;
}

/** Reads `git worktree list --porcelain`. The first entry is the primary checkout. */
export function parseWorktreeList(output: string): ListedWorktree[] {
  const worktrees: ListedWorktree[] = [];
  let current: ListedWorktree | null = null;
  for (const line of output.split("\n")) {
    if (line.startsWith("worktree ")) {
      current = { path: line.slice(9), head: null, branch: null, locked: false, prunable: false };
      worktrees.push(current);
    } else if (!current) {
      continue;
    } else if (line.startsWith("HEAD ")) current.head = line.slice(5);
    else if (line.startsWith("branch "))
      current.branch = line.slice(7).replace(/^refs\/heads\//, "");
    else if (line.startsWith("locked")) {
      current.locked = true;
      current.lockReason = line.slice("locked".length).trim();
    } else if (line.startsWith("prunable")) current.prunable = true;
    else if (line === "bare") current.bare = true;
  }
  return worktrees;
}
