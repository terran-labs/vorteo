/**
 * Whether work has reached the integration branch, and what Git says about its worktrees. The
 * delivery scripts (scripts/lib/delivery-git.mjs) and the daemon share these answers, so there is
 * one meaning of "published".
 *
 * Node runs this file as it stands for the scripts, so it imports nothing.
 */

/** One Git command. With `mayFail`, a refusal is answered with null instead of ending the check. */
export interface GitStep {
  args: string[];
  mayFail?: boolean;
}

/** Asks for one Git command at a time, so a script can answer at once and the daemon later. */
export type GitSteps<T> = Generator<GitStep, T, string | null>;

export interface UnpublishedCommit {
  sha: string;
  subject: string;
}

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

/**
 * True when `head` is part of `target`, or when merging it would change nothing there, as after a
 * squash. False is not yet a no: the commits may have arrived one by one.
 */
export function* hasReached(target: string, head = "HEAD"): GitSteps<boolean> {
  const contained = yield { args: ["merge-base", "--is-ancestor", head, target], mayFail: true };
  if (contained !== null) return true;
  const merged = yield { args: ["merge-tree", "--write-tree", target, head], mayFail: true };
  const mergedTree = merged?.split("\n")[0];
  const targetTree = yield { args: ["rev-parse", `${target}^{tree}`] };
  return Boolean(mergedTree) && mergedTree === targetTree?.trim();
}

/**
 * Commits on `head` whose changes are not on `target`. `git cherry` compares patch IDs, so a
 * commit that reached the target by cherry-pick or rebase counts as published. It reads every
 * commit the target gained since, which is slow, so the quick answers come first.
 */
export function* findUnpublishedCommits(
  target: string,
  head = "HEAD",
): GitSteps<UnpublishedCommit[]> {
  if (yield* hasReached(target, head)) return [];
  const output = yield { args: ["cherry", target, head] };
  const pending = (output ?? "")
    .split("\n")
    .filter((line) => line.startsWith("+ "))
    .map((line) => line.slice(2).trim());
  const commits: UnpublishedCommit[] = [];
  for (const sha of pending) {
    const subject = yield { args: ["log", "-1", "--format=%s", sha] };
    commits.push({ sha, subject: subject ?? "" });
  }
  return commits;
}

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
