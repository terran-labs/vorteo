import { readdir, readFile, realpath, stat } from "node:fs/promises";
import { join, resolve } from "node:path";

import { runGitCommand } from "../../utils/run-git-command.js";
import {
  MADE_BY_THREAD_FILE,
  parseWorktreeList,
  PROTECTED_BRANCHES,
  UNFINISHED_GIT_FILES,
  type ListedWorktree,
} from "../../utils/worktree-listing.js";
import { readPaseoWorktreeMetadata } from "../../utils/worktree-metadata.js";
import { VORTEO_WORKTREE_LOCK_REASON, worktreeAdminDir } from "../../utils/worktree.js";
import { projectDirNameFromCwd } from "../agent/agent-storage.js";
import { isSameOrInside, realPathOfDeepestExisting } from "../thread-worktree-release/release.js";
import { findWorktreeLoss, type WorktreeLoss } from "../worktree-loss.js";
import type { PersistedWorkspaceRecord } from "../workspace-registry.js";
import { ASIDE_SUFFIX } from "./set-aside.js";
import { TERMINAL_USE_FILE } from "./terminal-use.js";
import type { DamagedRecord, ThreadPlace } from "./threads.js";

// Decides whether a worktree could be removed without losing anything, and if not, the one reason
// it stays. Reads only, and has Git write nothing. Whatever is unknown or cannot be read is a
// reason to stay. Nobody is asked before a removal, so this is stricter than the cleanup script a
// person runs: every commit itself has to be on the remote main branch, not only its changes.

export type KeepReason =
  | "primary"
  | "not-visible"
  | "half-removed"
  | "locked"
  | "protected-branch"
  | "factory"
  | "protected"
  | "damaged-record"
  | "thread-unfinished"
  | "thread-listed"
  | "workspace-open"
  | "in-use"
  | "recently-used"
  | "unsaved-files"
  | "unmerged"
  | "ignored-files"
  | "git-busy"
  | "unknown"
  | "not-vorteo-made";

export const KEEP_REASON_TEXT: Readonly<Record<KeepReason, string>> = {
  primary: "It is a main checkout or a project's own folder",
  "not-visible": "Its folder is not visible here and may belong to another environment",
  "half-removed": "Its removal was cut off, so it is not in its usual place",
  locked: "Somebody else locked it",
  "protected-branch": "It has a protected branch checked out",
  factory: "It belongs to Factory",
  protected: "It belongs to a protected workspace",
  "damaged-record": "A thread record for this folder cannot be read",
  "thread-unfinished": "A thread in it is not finished",
  "thread-listed": "A thread in it is still in the list",
  "workspace-open": "A workspace is open on it",
  "in-use": "A terminal, the Host itself or another worktree is in it",
  "recently-used": "It was used recently",
  "unsaved-files": "It has uncommitted or untracked files",
  unmerged: "It has commits that are not on the remote main branch",
  "ignored-files": "It has files Git ignores, such as build output, that may exist nowhere else",
  "git-busy": "A Git operation in it is unfinished",
  unknown: "It could not be checked completely",
  "not-vorteo-made": "Nothing proves that Vorteo made it here",
};

export type WorkspacePlace = Pick<
  PersistedWorkspaceRecord,
  | "workspaceId"
  | "cwd"
  | "worktreeRoot"
  | "updatedAt"
  | "archivedAt"
  | "protected"
  | "factoryMembership"
  | "systemMembership"
>;

export interface SurroundingsInput {
  paseoHome: string;
  /** This installation's server ID. Null: unknown, and then it counts as having made nothing. */
  hostId: string | null;
  projectRoots: readonly string[];
  threads: readonly ThreadPlace[];
  damaged: readonly DamagedRecord[];
  workspaces: readonly WorkspacePlace[];
  /** Folders something runs in now, such as a terminal. Only a running daemon knows them. */
  foldersInUse: readonly string[];
}

/** What every worktree is held against, read once for a whole look. */
export interface Surroundings extends SurroundingsInput {
  /** Real paths, so a folder reached through a link counts. Null: it could not be resolved. */
  realPaths: ReadonlyMap<string, string | null>;
}

export async function readSurroundings(
  input: SurroundingsInput,
  stop?: Stop,
): Promise<Surroundings> {
  const folders = new Set([
    ...input.projectRoots,
    ...input.foldersInUse,
    ...input.threads.map((thread) => thread.cwd),
    ...input.damaged.flatMap((record) => record.cwd ?? []),
    ...input.workspaces.flatMap((workspace) => [
      workspace.cwd,
      workspace.worktreeRoot ?? workspace.cwd,
    ]),
  ]);
  const realPaths = new Map<string, string | null>();
  for (const folder of folders) {
    stop?.throwIfAborted();
    realPaths.set(folder, await realPathOfDeepestExisting(folder, (path) => realpath(path)));
  }
  return { ...input, realPaths };
}

export interface RepositoryWorktrees {
  primary: string;
  /** Null for a repository without a checkout of its own. */
  mainCheckout: string | null;
  commonDir: string;
  /** The remote's main branch as this machine last fetched it. Null: there is none to compare with. */
  remoteMain: string | null;
  worktrees: ListedWorktree[];
}

const READ_ONLY = { GIT_OPTIONAL_LOCKS: "0" } as const;
/** Generous: a cold checkout on a busy machine takes long, and a timeout keeps the worktree. */
const GIT_TIMEOUT_MS = 120_000;

type Stop = AbortSignal | undefined;

async function git(cwd: string, args: string[], stop: Stop): Promise<string> {
  const result = await runGitCommand(args, {
    cwd,
    envOverlay: READ_ONLY,
    timeout: GIT_TIMEOUT_MS,
    stop,
  });
  if (result.truncated) throw new Error(`git ${args[0]} gave more output than could be read`);
  return result.stdout.trimEnd();
}

export async function readRepository(root: string, stop?: Stop): Promise<RepositoryWorktrees> {
  const worktrees = parseWorktreeList(await git(root, ["worktree", "list", "--porcelain"], stop));
  const [primary] = worktrees;
  if (!primary) throw new Error("Git listed no worktree");
  return {
    primary: primary.path,
    mainCheckout: primary.bare ? null : primary.path,
    commonDir: resolve(root, await git(root, ["rev-parse", "--git-common-dir"], stop)),
    remoteMain: await findRemoteMain(root, stop),
    worktrees,
  };
}

async function findRemoteMain(root: string, stop: Stop): Promise<string | null> {
  const ask = (args: string[]) => git(root, args, stop).catch(() => null);
  const named = await ask(["symbolic-ref", "--quiet", "refs/remotes/origin/HEAD"]);
  const ref = named || "refs/remotes/origin/main";
  return (await ask(["rev-parse", "--verify", "--quiet", `${ref}^{commit}`])) ? ref : null;
}

/** A worktree as Git lists it. */
export interface ExaminedWorktree extends ListedWorktree {
  /** The folder it was in until it was set aside for its last check. Its users still know that one. */
  movedFrom?: string;
}

export interface WorktreeWork {
  /** Every commit is on the remote main branch. Null when there is none to compare with. */
  merged: boolean | null;
  loss: WorktreeLoss | null;
  gitBusy: boolean;
}

export interface WorktreeFacts {
  path: string;
  branch: string | null;
  head: string | null;
  primary: boolean;
  visible: boolean;
  halfRemoved: boolean;
  lockedByOthers: boolean;
  protectedBranch: boolean;
  madeByVorteo: boolean;
  factory: boolean;
  threads: ThreadPlace[];
  damagedRecords: number;
  workspaces: WorkspacePlace[];
  inUse: boolean;
  /** The last time Git wrote here, or a thread, a workspace or a terminal was active in it. */
  lastUsedAt: number | null;
  /** "unreadable" when Git or a file could not answer; null when it was not looked at. */
  work: WorktreeWork | "unreadable" | null;
}

export interface KeepRules {
  now: number;
  idleMs: number;
  /** Reads a worktree's files and commits only when nothing else keeps it already. */
  onlyIfItCouldGo?: boolean;
  /** Ends the look early. The answer is then worth nothing. */
  stop?: AbortSignal;
}

export interface Examined {
  facts: WorktreeFacts;
  /** Null: it could be removed now. */
  reason: KeepReason | null;
}

/** The quick part of a look: who made the worktree, who uses it and since when nobody did. */
export async function examinePlace(
  worktree: ExaminedWorktree,
  repository: RepositoryWorktrees,
  surroundings: Surroundings,
  rules: KeepRules,
): Promise<Examined> {
  const facts = await readPlace(worktree, repository, surroundings);
  const madeByOthers = facts.madeByVorteo ? null : "not-vorteo-made";
  return { facts, reason: reasonFromPlace(facts, rules) ?? madeByOthers };
}

/** Looks at one worktree: its place, its files and its commits. */
export async function examineWorktree(
  worktree: ExaminedWorktree,
  repository: RepositoryWorktrees,
  surroundings: Surroundings,
  rules: KeepRules,
): Promise<Examined> {
  const place = await examinePlace(worktree, repository, surroundings, rules);
  const { facts } = place;
  if (!facts.visible || (rules.onlyIfItCouldGo && place.reason !== null)) return place;
  // Who made it comes last, so that reason names the worktrees that are free otherwise.
  const placeReason = place.reason === "not-vorteo-made" ? null : place.reason;
  facts.work = await readWork(worktree.path, repository, rules.stop).catch(
    () => "unreadable" as const,
  );
  return { facts, reason: placeReason ?? reasonFromWork(facts.work) ?? place.reason };
}

async function readPlace(
  worktree: ExaminedWorktree,
  repository: RepositoryWorktrees,
  surroundings: Surroundings,
): Promise<WorktreeFacts> {
  const { path, branch, head } = worktree;
  const visible = !worktree.prunable && (await realpath(path).catch(() => null)) !== null;
  const usual = worktree.movedFrom ?? path;
  const realUsual = await realPathOfDeepestExisting(usual, (folder) => realpath(folder));
  const holds = (folder: string) => {
    if (isSameOrInside(folder, usual) || isSameOrInside(folder, path)) return true;
    const realFolder = surroundings.realPaths.get(folder) ?? null;
    return realFolder === null || realUsual === null || isSameOrInside(realFolder, realUsual);
  };
  const workspaces = surroundings.workspaces.filter((workspace) =>
    holds(workspace.worktreeRoot ?? workspace.cwd),
  );
  const workspaceIds = new Set(workspaces.map((workspace) => workspace.workspaceId));
  const maker = await readMaker(path);
  const marker = await readPaseoWorktreeMetadata(path).catch(() => null);
  const threads = surroundings.threads.filter(
    (thread) =>
      holds(thread.cwd) || workspaceIds.has(thread.workspaceId ?? "") || thread.id === maker,
  );
  const isRoot = (root: string) =>
    resolve(root) === resolve(usual) || surroundings.realPaths.get(root) === realUsual;
  const holdsWorktree = repository.worktrees.some(
    (other) => other.path !== path && isSameOrInside(other.path, path),
  );
  return {
    path,
    branch,
    head,
    primary: usual === repository.primary || surroundings.projectRoots.some(isRoot),
    visible,
    halfRemoved: worktree.movedFrom === undefined && path.endsWith(ASIDE_SUFFIX),
    lockedByOthers: worktree.locked && worktree.lockReason !== VORTEO_WORKTREE_LOCK_REASON,
    protectedBranch:
      branch !== null &&
      (PROTECTED_BRANCHES.has(branch) || repository.remoteMain?.endsWith(`/${branch}`) === true),
    // A thread of this Host asked for it, or the marker from its creation names this installation.
    // Nothing else proves that. A script puts Vorteo's lock on worktrees made by hand, and another
    // installation's marker is enough for a workspace here to call the worktree Vorteo's.
    madeByVorteo:
      threads.some((thread) => thread.id === maker) ||
      (surroundings.hostId !== null && marker?.madeBy === surroundings.hostId),
    factory:
      isSameOrInside(usual, join(surroundings.paseoHome, "factory")) ||
      branch?.startsWith("factory/") === true ||
      workspaces.some((workspace) => workspace.factoryMembership !== undefined) ||
      threads.some((thread) => thread.factory),
    threads,
    damagedRecords: surroundings.damaged.filter((record) => mayBelong(record, usual, holds)).length,
    workspaces,
    inUse: holdsWorktree || surroundings.foldersInUse.some(holds),
    lastUsedAt: await readLastUse(path, threads, workspaces),
    work: null,
  };
}

/** The thread that had the task script make this worktree, or null when nothing says so. */
async function readMaker(path: string): Promise<string | null> {
  const adminDir = await worktreeAdminDir(path);
  if (!adminDir) return null;
  const maker = await readFile(join(adminDir, MADE_BY_THREAD_FILE), "utf8").catch(() => "");
  return maker.trim() || null;
}

/**
 * A record that cannot be read still lies in a folder named after its thread's directory. That
 * name does not tell a slash from a dash, so it may point at more worktrees than one.
 */
function mayBelong(
  record: DamagedRecord,
  path: string,
  holds: (folder: string) => boolean,
): boolean {
  if (record.cwd !== null) return holds(record.cwd);
  if (record.folder === null) return true;
  const name = projectDirNameFromCwd(path);
  return record.folder === name || record.folder.startsWith(`${name}-`);
}

/** Git writes the index on every add, commit and checkout, and HEAD on every switch. */
async function readLastUse(
  path: string,
  threads: readonly ThreadPlace[],
  workspaces: readonly WorkspacePlace[],
): Promise<number | null> {
  try {
    const adminDir = await worktreeAdminDir(path);
    if (!adminDir) return null;
    const written = async (name: string) => (await stat(join(adminDir, name))).mtimeMs;
    const noTerminalYet = !(await readdir(adminDir)).includes(TERMINAL_USE_FILE);
    const times = [
      await written("index"),
      await written("HEAD"),
      noTerminalYet ? 0 : await written(TERMINAL_USE_FILE),
      ...threads.map((thread) => thread.lastUsedAt ?? Number.NaN),
      ...workspaces.flatMap(({ updatedAt, archivedAt }) => [
        Date.parse(updatedAt),
        Date.parse(archivedAt ?? updatedAt),
      ]),
    ];
    const last = Math.max(...times);
    return Number.isNaN(last) ? null : last;
  } catch {
    return null;
  }
}

function reasonFromPlace(facts: WorktreeFacts, { now, idleMs }: KeepRules): KeepReason | null {
  if (facts.primary) return "primary";
  if (!facts.visible) return "not-visible";
  if (facts.halfRemoved) return "half-removed";
  if (facts.lockedByOthers) return "locked";
  if (facts.protectedBranch) return "protected-branch";
  if (facts.factory) return "factory";
  if (facts.workspaces.some((workspace) => workspace.protected || workspace.systemMembership)) {
    return "protected";
  }
  if (facts.damagedRecords > 0) return "damaged-record";
  if (facts.threads.some((thread) => thread.unfinished)) return "thread-unfinished";
  // A listed thread needs its folder when somebody opens it again. An open workspace would be
  // archived, with its threads, soon after its folder was gone.
  if (facts.threads.some((thread) => thread.listed)) return "thread-listed";
  if (facts.workspaces.some((workspace) => !workspace.archivedAt)) return "workspace-open";
  if (facts.inUse) return "in-use";
  if (facts.lastUsedAt === null) return "unknown";
  return now - facts.lastUsedAt >= idleMs ? null : "recently-used";
}

async function readWork(
  path: string,
  { mainCheckout, remoteMain }: RepositoryWorktrees,
  stop: Stop,
): Promise<WorktreeWork> {
  const adminDir = await worktreeAdminDir(path);
  if (!adminDir) throw new Error("Git's folder for this worktree was not found");
  const loss = await findWorktreeLoss({ worktree: path, mainCheckout, unattended: true, stop });
  const gitBusy = (await readdir(adminDir)).some((name) => UNFINISHED_GIT_FILES.has(name));
  // Read last, so that a commit made during the rest still counts.
  const merged = remoteMain === null ? null : await isOnRemoteMain(path, remoteMain, stop);
  return { merged, loss, gitBusy };
}

/**
 * Comparing changes instead of commits also recognises work that was squashed or picked, but it
 * overlooks what a merge commit changed by itself, and it has Git write objects.
 */
async function isOnRemoteMain(path: string, remoteMain: string, stop: Stop): Promise<boolean> {
  const { exitCode } = await runGitCommand(["merge-base", "--is-ancestor", "HEAD", remoteMain], {
    cwd: path,
    envOverlay: READ_ONLY,
    timeout: GIT_TIMEOUT_MS,
    acceptExitCodes: [0, 1],
    stop,
  });
  return exitCode === 0;
}

function reasonFromWork(work: WorktreeFacts["work"]): KeepReason | null {
  if (work === null || work === "unreadable") return "unknown";
  const { merged, loss, gitBusy } = work;
  if (loss && loss.changedFiles.length > 0) return "unsaved-files";
  if (merged === false || (loss && loss.detachedCommits > 0)) return "unmerged";
  if (gitBusy) return "git-busy";
  if (loss && loss.ignoredFiles.length > 0) return "ignored-files";
  return merged === true && loss === null ? null : "unknown";
}
