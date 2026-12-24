import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  findUnpublishedCommits,
  parseWorktreeList,
} from "../../packages/server/src/utils/published-work.ts";

// Shared Git checks for the agent lifecycle scripts: task worktrees,
// publication, archive readiness, cleanup and Host delivery. Each check reads
// repository state and never mutates it unless the caller asks.

export function git(cwd, args, { allowFailure = false } = {}) {
  try {
    return execFileSync("git", args, {
      cwd,
      encoding: "utf8",
      maxBuffer: 64 * 1024 * 1024,
      stdio: ["ignore", "pipe", "pipe"],
    }).trimEnd();
  } catch (error) {
    if (allowFailure) return null;
    const stderr = error?.stderr?.toString().trim();
    throw new Error(`git ${args.join(" ")} failed${stderr ? `: ${stderr}` : ""}`, {
      cause: error,
    });
  }
}

export function hasCommit(cwd, ref) {
  return Boolean(
    git(cwd, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`], { allowFailure: true }),
  );
}

/** Uncommitted and untracked paths, as `git status --porcelain` reports them. */
export function workingTreeChanges(cwd) {
  const output = git(cwd, ["status", "--porcelain", "--untracked-files=all"]);
  const tracked = [];
  const untracked = [];
  for (const line of output.split("\n")) {
    if (!line) continue;
    const file = line.slice(3);
    if (line.startsWith("??")) untracked.push(file);
    else tracked.push(file);
  }
  return { tracked, untracked };
}

/** Runs the Git commands a shared check asks for. */
function answer(cwd, steps) {
  let step = steps.next();
  while (!step.done) {
    const { args, mayFail } = step.value;
    step = steps.next(git(cwd, args, { allowFailure: mayFail }));
  }
  return step.value;
}

/** Commits on `head` whose changes are not on `target`, however they would have arrived. */
export function unpublishedCommits(cwd, target, head = "HEAD") {
  return answer(cwd, findUnpublishedCommits(target, head));
}

export function isAncestor(cwd, ancestor, descendant) {
  return (
    git(cwd, ["merge-base", "--is-ancestor", ancestor, descendant], {
      allowFailure: true,
    }) !== null
  );
}

export function currentBranch(cwd) {
  return git(cwd, ["rev-parse", "--abbrev-ref", "HEAD"]);
}

export function repositoryRoot(cwd) {
  return git(cwd, ["rev-parse", "--show-toplevel"]);
}

/**
 * Lock reason on worktrees Vorteo creates; the same text as VORTEO_WORKTREE_LOCK_REASON in
 * packages/server/src/utils/worktree.ts. The lock keeps `git worktree prune`, run where the
 * folder is not visible, from deleting the worktree's metadata.
 */
export const VORTEO_WORKTREE_LOCK_REASON =
  "Vorteo worktree: archive it in Vorteo. Other environments may not see this folder.";

/** Worktrees from `git worktree list --porcelain`. */
export function listWorktrees(cwd) {
  return parseWorktreeList(git(cwd, ["worktree", "list", "--porcelain"]));
}

/**
 * Locates Gitleaks for the pre-push secret scan. Agent shells often lack the
 * user's PATH additions, so common install locations are checked too.
 */
export function findGitleaks(env = process.env) {
  if (env.PASEO_GITLEAKS_BIN) {
    return existsSync(env.PASEO_GITLEAKS_BIN) ? env.PASEO_GITLEAKS_BIN : null;
  }
  const directories = [
    ...(env.PATH ?? "").split(path.delimiter),
    path.join(os.homedir(), ".local", "bin"),
    "/opt/homebrew/bin",
    "/usr/local/bin",
    path.join(os.homedir(), "go", "bin"),
  ];
  for (const directory of directories) {
    if (!directory) continue;
    const candidate = path.join(
      directory,
      process.platform === "win32" ? "gitleaks.exe" : "gitleaks",
    );
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

export function parseArgs(argv, { flags = [], options = [] } = {}) {
  const result = { _: [] };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (!arg.startsWith("--")) {
      result._.push(arg);
      continue;
    }
    const name = arg.slice(2);
    if (flags.includes(name)) result[name] = true;
    else if (options.includes(name)) {
      const value = argv[index + 1];
      if (value === undefined || value.startsWith("--")) throw new Error(`--${name} needs a value`);
      result[name] = value;
      index += 1;
    } else throw new Error(`Unknown option --${name}`);
  }
  return result;
}
