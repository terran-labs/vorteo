import { constants } from "node:fs";
import { lstat, open, opendir, readdir, realpath } from "node:fs/promises";
import { join, resolve, sep } from "node:path";

import { runGitCommand } from "../utils/run-git-command.js";
import { worktreeAdminDir } from "../utils/worktree.js";

// The one check before a worktree is deleted: what in it exists nowhere else. Branches, stashes
// and pushed commits outlive a worktree, so they are not counted.

// Directories a tool fills and can fill again. Short on purpose: a name people also use for
// their own files (out, target, tmp, vendor) stays off it.
const GENERATED_DIRECTORIES: ReadonlySet<string> = new Set([
  "node_modules",
  "dist",
  "build",
  ".next",
  ".turbo",
  ".expo",
  ".cache",
  "__pycache__",
]);

// Marks a tool leaves in a directory it can fill again, whatever the directory is called: the
// Cache Directory Tagging standard (Cargo, pytest, mypy, Ruff) and a Python environment.
const REBUILDABLE_MARKS: ReadonlyArray<[string, RegExp]> = [
  ["CACHEDIR.TAG", /^Signature: 8a477f597d28d172789f06886806bc55/],
  ["pyvenv.cfg", /^home\s*=/m],
];
const MAX_MARK_BYTES = 64 * 1024;

// Names that say what is inside, so an ignored file below one is a tool's even when Git also
// tracks files there. "build" and "dist" are not among them: people keep files of their own there.
const TOOL_OUTPUT_DIRECTORIES: ReadonlySet<string> = new Set([
  "generated",
  "coverage",
  "test-results",
  "playwright-report",
  ".vitest-attachments",
  ".vitest-screenshots",
]);
const TOOL_OUTPUT_FILE =
  /(?:^|\/)(?:\.DS_Store|\.eslintcache|(?:expo|next)-env\.d\.ts|[^/]+\.(?:tsbuildinfo|log|pyc))$/;

/** What a tool can make again, so that losing it loses nothing. */
interface Rebuildable {
  directories: ReadonlySet<string>;
  /** An ignored file anywhere below one of these is the tool's too. */
  outputDirectories: ReadonlySet<string>;
  files: RegExp;
}

const REBUILDABLE: Rebuildable = {
  directories: new Set([...GENERATED_DIRECTORIES, ...TOOL_OUTPUT_DIRECTORIES]),
  outputDirectories: TOOL_OUTPUT_DIRECTORIES,
  files: TOOL_OUTPUT_FILE,
};

// When nobody is asked before a worktree goes, only names count that a single tool fills. People
// keep files of their own in a "build" or a "dist", and a log may be the only record of something.
const REBUILDABLE_UNATTENDED: Rebuildable = {
  directories: new Set(["node_modules", ".next", ".turbo", ".expo", "__pycache__"]),
  outputDirectories: new Set(),
  files:
    /(?:^|\/)(?:\.DS_Store|\.eslintcache|(?:expo|next)-env\.d\.ts|[^/]+\.(?:tsbuildinfo|pyc))$/,
};

const MAX_ENTRIES = 10_000;
const MAX_COMPARED_BYTES = 32 * 1024 * 1024;
const MAX_LIST_BYTES = 4 * 1024 * 1024;

/** Names as Git lists them, relative to the worktree. A wholly ignored folder is one name. */
export interface WorktreeLoss {
  changedFiles: string[];
  ignoredFiles: string[];
  /** Commits only this worktree's detached head reaches. */
  detachedCommits: number;
  /** Something could not be read or compared. That counts as a loss. */
  incomplete: boolean;
}

interface Comparison {
  worktree: string;
  /** The main checkout's real path; null when there is none to compare with. */
  mainCheckout: string | null;
  rebuildable: Rebuildable;
  stop: AbortSignal | undefined;
  entriesLeft: number;
  bytesLeft: number;
}

interface LossInput {
  worktree: string;
  mainCheckout: string | null;
  /** Nobody is asked before the worktree goes: build output and logs count as a loss too. */
  unattended?: boolean;
  /** Ends the check early. What it did not reach counts as a loss. */
  stop?: AbortSignal;
  /** Told why the check is incomplete. The error may name a file. */
  onError?: (error: unknown) => void;
}

/** What deleting this worktree would lose, or null when everything in it can be had again. */
export async function findWorktreeLoss(input: LossInput): Promise<WorktreeLoss | null> {
  const loss: WorktreeLoss = {
    changedFiles: [],
    ignoredFiles: [],
    detachedCommits: 0,
    incomplete: false,
  };
  // A step that fails must not hide what the others find.
  const attempt: Attempt = async (step) => {
    try {
      await step();
    } catch (error) {
      if (!loss.incomplete) {
        input.onError?.(error);
      }
      loss.incomplete = true;
    }
  };
  let absent = false;
  await attempt(async () => {
    absent = (await lstatOrNull(input.worktree)) === null;
    if (!absent) {
      await collectLoss(input, loss, attempt);
    }
  });
  if (absent) {
    return null;
  }
  const lost =
    loss.changedFiles.length > 0 ||
    loss.ignoredFiles.length > 0 ||
    loss.detachedCommits > 0 ||
    loss.incomplete;
  return lost ? loss : null;
}

type Attempt = (step: () => Promise<void>) => Promise<void>;

async function collectLoss(input: LossInput, loss: WorktreeLoss, attempt: Attempt): Promise<void> {
  const { stop } = input;
  const worktree = await realpath(input.worktree);
  const comparison: Comparison = {
    worktree,
    mainCheckout: input.mainCheckout === null ? null : await realpath(input.mainCheckout),
    rebuildable: input.unattended ? REBUILDABLE_UNATTENDED : REBUILDABLE,
    stop,
    entriesLeft: MAX_ENTRIES,
    bytesLeft: MAX_COMPARED_BYTES,
  };
  if (await isHalfRemoved(worktree)) {
    loss.changedFiles.push(...(await listLostEntries(comparison)));
    return;
  }
  // A folder instead of a link: a repository of its own, whose branches would go too.
  if ((await lstat(join(worktree, ".git"))).isDirectory()) {
    loss.ignoredFiles.push(".git/");
  }
  const { hasSubmoduleData, hasAutostash } = await readGitFolder(worktree, stop);
  if (hasAutostash) {
    loss.changedFiles.push("autostash");
  }
  await attempt(async () => {
    loss.detachedCommits = await countDetachedCommits(worktree, stop);
  });
  await attempt(() => addTrackedLosses(worktree, loss, stop));
  await attempt(async () => {
    for (const entry of await listStatus(worktree, stop)) {
      await attempt(() => addStatusLoss(entry, comparison, loss));
    }
  });
  // Git does not list the files of a repository inside this one.
  loss.incomplete ||= hasSubmoduleData;
}

async function addStatusLoss(
  { state, path }: StatusEntry,
  comparison: Comparison,
  loss: WorktreeLoss,
): Promise<void> {
  if (state === "!!") {
    const lost = path.endsWith("/")
      ? await losesDirectory(path.slice(0, -1), comparison)
      : !isToolOutput(path, comparison) && (await losesFile(path, comparison));
    if (lost) {
      loss.ignoredFiles.push(path);
    }
    return;
  }
  // Vorteo itself copies an uncommitted project config into a new worktree.
  if (state !== "??" || path.endsWith("/") || (await losesFile(path, comparison))) {
    loss.changedFiles.push(path);
  }
}

export const NAMES_SHOWN = 3;

/** One sentence for a log, an error or a command line. */
export function describeWorktreeLoss(loss: WorktreeLoss): string {
  const parts: string[] = [];
  if (loss.changedFiles.length > 0) {
    parts.push(`uncommitted changes (${listNames(loss.changedFiles)})`);
  }
  if (loss.ignoredFiles.length > 0) {
    parts.push(`files Git ignores (${listNames(loss.ignoredFiles)})`);
  }
  if (loss.detachedCommits > 0) {
    parts.push(`${loss.detachedCommits} commit(s) on no branch`);
  }
  if (loss.incomplete) {
    parts.push("files that could not be checked");
  }
  return `Deleting the worktree would lose ${parts.join(", ")}`;
}

function listNames(names: readonly string[]): string {
  const shown = names.slice(0, NAMES_SHOWN).join(", ");
  return names.length > NAMES_SHOWN ? `${shown} and ${names.length - NAMES_SHOWN} more` : shown;
}

// An earlier removal deleted Git's data on this worktree and left files behind.
async function isHalfRemoved(worktree: string): Promise<boolean> {
  const link = await lstatOrNull(join(worktree, ".git"));
  if (link === null) {
    return true;
  }
  const adminDir = link.isFile() ? await worktreeAdminDir(worktree) : null;
  return adminDir !== null && (await lstatOrNull(adminDir)) === null;
}

// Without Git, every file counts that the main checkout does not have too.
async function listLostEntries(comparison: Comparison): Promise<string[]> {
  const lost: string[] = [];
  for (const entry of await readdir(comparison.worktree, { withFileTypes: true })) {
    if (entry.name === ".git") {
      continue;
    }
    const isLost = entry.isDirectory()
      ? await losesDirectory(entry.name, comparison)
      : await losesFile(entry.name, comparison);
    if (isLost) {
      lost.push(entry.isDirectory() ? `${entry.name}/` : entry.name);
    }
  }
  return lost;
}

function isToolOutput(path: string, { rebuildable }: Comparison): boolean {
  return (
    rebuildable.files.test(path) ||
    path
      .split("/")
      .slice(0, -1)
      .some((directory) => rebuildable.outputDirectories.has(directory))
  );
}

// Also makes sure Git speaks about this folder, not about a repository around it.
async function readGitFolder(
  worktree: string,
  stop: AbortSignal | undefined,
): Promise<{ hasSubmoduleData: boolean; hasAutostash: boolean }> {
  const { stdout } = await runGitCommand(
    [
      "rev-parse",
      "--show-toplevel",
      "--git-path",
      "modules",
      "--git-path",
      "rebase-merge/autostash",
      "--git-path",
      "rebase-apply/autostash",
      "--git-path",
      "MERGE_AUTOSTASH",
    ],
    { cwd: worktree, stop },
  );
  const [topLevel, ...paths] = stdout.trimEnd().split(/\r?\n/);
  if (!topLevel || paths.length !== 4 || (await realpath(topLevel)) !== worktree) {
    throw new Error("Git does not describe this folder as a worktree");
  }
  const [hasSubmoduleData = false, ...autostashes] = await Promise.all(
    paths.map(async (path) => (await lstatOrNull(resolve(worktree, path))) !== null),
  );
  return { hasSubmoduleData, hasAutostash: autostashes.includes(true) };
}

async function countDetachedCommits(
  worktree: string,
  stop: AbortSignal | undefined,
): Promise<number> {
  const { stdout } = await runGitCommand(
    ["rev-list", "--count", "HEAD", "--not", "--branches", "--tags", "--remotes"],
    { cwd: worktree, stop },
  );
  return Number.parseInt(stdout, 10);
}

// What Git's status leaves out of the files it tracks:
// - repositories committed as a link: a submodule, or one that keeps its own .git and may exist
//   nowhere else. The folder of a submodule that was never filled is empty or absent.
// - edits to files marked skip-worktree or assume-unchanged.
async function addTrackedLosses(
  worktree: string,
  loss: WorktreeLoss,
  stop: AbortSignal | undefined,
): Promise<void> {
  const { stdout, truncated } = await runGitCommand(["ls-files", "-v", "--stage", "-z"], {
    cwd: worktree,
    envOverlay: { GIT_OPTIONAL_LOCKS: "0" },
    stop,
  });
  if (truncated) {
    throw new Error("Git could not list every tracked file");
  }
  for (const entry of stdout.split("\0")) {
    // "<tag> <mode> <object> <stage>\t<path>"; a hidden file has the tag S or a lower-case one.
    const [tag, mode, object] = entry.split(" ", 3);
    const path = entry.slice(entry.indexOf("\t") + 1);
    if (mode === "160000") {
      const folder = join(worktree, path);
      if ((await lstatOrNull(folder))?.isDirectory() && (await readdir(folder)).length > 0) {
        loss.ignoredFiles.push(path);
      }
    } else if (tag && (tag === "S" || tag !== tag.toUpperCase())) {
      if (await differsFromIndex(worktree, path, object, stop)) {
        loss.changedFiles.push(path);
      }
    }
  }
}

async function differsFromIndex(
  worktree: string,
  path: string,
  object: string | undefined,
  stop: AbortSignal | undefined,
): Promise<boolean> {
  const stats = await lstatOrNull(join(worktree, path));
  // Absent in a sparse checkout, and a link's target stays.
  if (!stats?.isFile()) {
    return false;
  }
  const { stdout } = await runGitCommand(["hash-object", "--", path], {
    cwd: worktree,
    stop,
  });
  return stdout.trim() !== object;
}

interface StatusEntry {
  state: string;
  path: string;
}

// A directory is listed as one entry only when everything in it is ignored, so a directory that
// also holds tracked files is never taken for a generated one.
async function listStatus(worktree: string, stop: AbortSignal | undefined): Promise<StatusEntry[]> {
  const { stdout, stderr, truncated } = await runGitCommand(
    [
      "status",
      "--porcelain=v1",
      "-z",
      "--no-renames",
      "--untracked-files=normal",
      "--ignored=traditional",
    ],
    {
      cwd: worktree,
      envOverlay: { GIT_OPTIONAL_LOCKS: "0" },
      maxOutputBytes: MAX_LIST_BYTES,
      stop,
    },
  );
  // Git reports a directory it cannot open on stderr and still succeeds.
  if (truncated || stderr.trim() !== "") {
    throw new Error("Git could not list every ignored file");
  }
  return stdout
    .split("\0")
    .filter((entry) => entry !== "")
    .map((entry) => ({ state: entry.slice(0, 2), path: entry.slice(3) }));
}

async function losesDirectory(path: string, comparison: Comparison): Promise<boolean> {
  const pending = [path];
  for (let current = pending.pop(); current !== undefined; current = pending.pop()) {
    const name = current.slice(current.lastIndexOf("/") + 1);
    if (
      comparison.rebuildable.directories.has(name) ||
      (await hasRebuildableMark(join(comparison.worktree, current)))
    ) {
      continue;
    }
    for await (const entry of await opendir(join(comparison.worktree, current))) {
      const child = `${current}/${entry.name}`;
      if (entry.isDirectory()) {
        countEntry(comparison);
        pending.push(child);
      } else if (!isToolOutput(child, comparison) && (await losesFile(child, comparison))) {
        return true;
      }
    }
  }
  return false;
}

async function hasRebuildableMark(directory: string): Promise<boolean> {
  for (const [name, content] of REBUILDABLE_MARKS) {
    const mark = join(directory, name);
    const stats = await lstatOrNull(mark);
    if (stats?.isFile() && stats.size <= MAX_MARK_BYTES) {
      if (content.test((await readRegularFile(mark, stats.size)).toString("utf8"))) {
        return true;
      }
    }
  }
  return false;
}

async function losesFile(path: string, comparison: Comparison): Promise<boolean> {
  countEntry(comparison);
  const file = join(comparison.worktree, path);
  const stats = await lstat(file);
  // Removing a link leaves its target alone.
  if (stats.isSymbolicLink()) {
    return false;
  }
  if (!stats.isFile() || comparison.mainCheckout === null) {
    return true;
  }
  const copy = join(comparison.mainCheckout, path);
  const copyStats = await lstatOrNull(copy);
  if (!copyStats?.isFile() || copyStats.size !== stats.size) {
    return true;
  }
  // A copy reached through a link, or one inside the worktree itself, may go with the worktree.
  if ((await realpath(copy)) !== copy || copy.startsWith(comparison.worktree + sep)) {
    return true;
  }
  if (stats.size > comparison.bytesLeft) {
    throw new Error("Too many ignored bytes to compare");
  }
  comparison.bytesLeft -= stats.size;
  return !(await readRegularFile(file, stats.size)).equals(await readRegularFile(copy, stats.size));
}

function countEntry(comparison: Comparison): void {
  comparison.stop?.throwIfAborted();
  comparison.entriesLeft -= 1;
  if (comparison.entriesLeft < 0) {
    throw new Error("Too many ignored files to compare");
  }
}

// Never follows a link and never waits on a pipe swapped in after the check. A file that no
// longer has the size it was checked with is refused.
async function readRegularFile(path: string, size: number): Promise<Buffer> {
  const handle = await open(
    path,
    constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0),
  );
  try {
    const stats = await handle.stat();
    if (!stats.isFile() || stats.size !== size) {
      throw new Error("An ignored file changed while it was compared");
    }
    return await handle.readFile();
  } finally {
    await handle.close();
  }
}

async function lstatOrNull(path: string) {
  try {
    return await lstat(path);
  } catch (error) {
    if (
      error instanceof Error &&
      "code" in error &&
      (error.code === "ENOENT" || error.code === "ENOTDIR")
    ) {
      return null;
    }
    throw error;
  }
}
