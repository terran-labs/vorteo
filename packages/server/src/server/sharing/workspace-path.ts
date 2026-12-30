import { constants, type Stats } from "node:fs";
import { lstat, open, realpath, type FileHandle } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

/**
 * Path confinement for person sessions (docs/sharing.md, Enforcement item 4).
 *
 * A person never addresses the filesystem. A file, git or terminal operation names a
 * workspace, and every path it carries goes through `resolveWorkspacePath`, which returns a
 * path that resolved inside that workspace's root when it was checked, or throws
 * `WorkspacePathError`.
 *
 * This confines the interface. It is not isolation: code a person can run in the workspace
 * is confined only by the workspace's execution target.
 *
 * Use it only for a workspace whose files the daemon's own account alone writes. Never use
 * it for a workspace an untrusted account can write, and that includes every sandboxed
 * workspace: there the sandbox account writes the files while the daemon would read and
 * write as the Host account, so a link planted by the sandbox turns a check that is wrong
 * for one moment into Host file access. File operations on such a workspace run inside the
 * execution target, never through the daemon's account.
 *
 * What holds against an account that can write the workspace while the daemon works:
 *
 * - `resolveWorkspacePath`: nothing, on any platform. Its answer comes from separate path
 *   lookups (`realpath`, then `lstat`), and a plain loop that renames a directory to a link
 *   and back makes it report an outside file as inside within seconds. No exact timing is
 *   needed. Every write, create, rename, delete and listing built on its result inherits
 *   this, because Node has no `openat` to carry the check into the operation.
 * - `openConfinedFileForRead` on Linux and on macOS 11 or later: the returned descriptor is
 *   a regular file inside the root with no other name, however the workspace is rewritten
 *   during the call. The function comment gives the mechanism and what it rests on.
 * - `openConfinedFileForRead` anywhere else, Windows included: it refuses.
 *
 * Containment is decided on canonical paths (`realpath`), compared by segment with
 * `path.relative`, the rule `file-explorer/service.ts` already uses. `realpath` returns the
 * on-disk spelling on case-insensitive volumes and `path.relative` folds case on Windows,
 * so no separate case rule exists here.
 */

export type WorkspacePathRefusal = "root_unavailable" | "refused" | "unsupported_platform";

const REFUSAL_MESSAGES: Record<WorkspacePathRefusal, string> = {
  root_unavailable: "Workspace root is not available",
  refused: "Path is not available in this workspace",
  unsupported_platform: "Confined file reads are not supported on this platform",
};

/**
 * The only error this module throws. `refused` covers every reason a path is not admitted
 * (outside the root, a link, a dangling link, a malformed path, a file with a second name,
 * a file that changed after the check) with one fixed message and no path, so a caller that
 * forwards it cannot reveal whether anything exists outside the root.
 */
export class WorkspacePathError extends Error {
  readonly reason: WorkspacePathRefusal;

  constructor(reason: WorkspacePathRefusal) {
    super(REFUSAL_MESSAGES[reason]);
    this.name = "WorkspacePathError";
    this.reason = reason;
  }
}

interface ConfinedPathBase {
  /** The canonical workspace root. */
  root: string;
  /** Absolute path inside `root`. Use this, never the caller's string. */
  path: string;
  /** `path` relative to `root` with `/` separators; `.` for the root itself. */
  relativePath: string;
}

export interface ExistingConfinedPath extends ConfinedPathBase {
  kind: "existing";
  /**
   * What `path` named at the check, read by a second lookup. Under a concurrent writer it
   * can describe a file outside the root, so treat it as a hint, never as proof.
   */
  entry: "file" | "directory" | "other";
}

export interface NewConfinedPath extends ConfinedPathBase {
  /**
   * Nothing existed at `path` at the check. Its deepest existing ancestor was a canonical
   * directory inside the root; the remaining segments are joined on unchanged.
   */
  kind: "new";
}

export type ConfinedPath = ExistingConfinedPath | NewConfinedPath;

export interface ResolveWorkspacePathInput {
  /** Absolute path of the workspace root, taken from the workspace record, never from the caller. */
  root: string;
  /** Caller-supplied: relative to the root, or absolute and claimed to be inside it. */
  requestedPath: string;
}

/**
 * Returns a path that resolved inside the workspace root when it was checked, or throws.
 *
 * Refused: a NUL byte, any `..` segment (even one that would stay inside), an absolute path
 * outside the root, a link at any depth that leaves the root, a dangling link, and on
 * Windows a drive-relative path or a switch to another drive or share. `~` is an ordinary
 * file name here, not the home directory.
 *
 * The result is a statement about the past. It is sound only while nothing but the daemon's
 * account writes the workspace; see the module comment for what a concurrent writer can do
 * with it. To read a file, pass the result to `openConfinedFileForRead`. Create files with
 * `O_CREAT | O_EXCL | O_NOFOLLOW`, which keeps a link left behind at the final component
 * from being followed; it does nothing about a directory on the way.
 */
export async function resolveWorkspacePath({
  root,
  requestedPath,
}: ResolveWorkspacePathInput): Promise<ConfinedPath> {
  const canonicalRoot = await resolveRoot(root);
  const candidate = resolveCandidate({ root, canonicalRoot, requestedPath });

  const missingSegments: string[] = [];
  let deepestExisting = candidate;
  while (!(await entryExists(deepestExisting))) {
    const parent = path.dirname(deepestExisting);
    if (parent === deepestExisting) throw new WorkspacePathError("refused");
    missingSegments.unshift(path.basename(deepestExisting));
    deepestExisting = parent;
  }

  const canonical = await canonicalEntry(deepestExisting);
  if (!isSameOrInside(canonicalRoot, canonical.path)) throw new WorkspacePathError("refused");

  if (missingSegments.length === 0) {
    return {
      kind: "existing",
      root: canonicalRoot,
      path: canonical.path,
      relativePath: relativeToRoot(canonicalRoot, canonical.path),
      entry: entryKind(canonical.stats),
    };
  }

  if (!canonical.stats.isDirectory() || !missingSegments.every(isPlainSegment)) {
    throw new WorkspacePathError("refused");
  }
  const newPath = path.join(canonical.path, ...missingSegments);
  return {
    kind: "new",
    root: canonicalRoot,
    path: newPath,
    relativePath: relativeToRoot(canonicalRoot, newPath),
  };
}

/**
 * Opens a checked file for reading without trusting the check. The descriptor it returns is
 * a regular file reached from the root through real directories only, with no second name.
 * The caller owns the handle and must close it.
 *
 * The checked path is canonical, so a link met on the way now was planted after the check
 * and is refused, never followed:
 *
 * - Linux: the root is opened as a directory, then each component is opened by name
 *   through the descriptor of its parent (`/proc/self/fd/<n>/<name>`) with `O_NOFOLLOW`.
 *   Every lookup starts from a directory already held open, so renaming or replacing any
 *   path component afterwards cannot move it. Needs `/proc`; without it every read is
 *   refused.
 * - macOS 11 or later: one `open` with `O_NOFOLLOW_ANY`, which makes the kernel fail the
 *   lookup when any component of the whole path is a link. The decision is made inside that
 *   single lookup, so there is no second check to race.
 * - Any other platform, Windows included: `unsupported_platform`. Node offers nothing there
 *   that holds against a concurrent writer.
 *
 * Then, on the descriptor: it must be a regular file, and its link count must be one. A
 * hard link to a file outside the root is otherwise read as an inside file, and no path
 * check can see it. Files that legitimately have several names are refused too.
 *
 * This rests on two things the caller must make true. Only the daemon's account may write
 * the root directory's ancestors, which are opened by path. And directories outside the
 * root must not be movable into it by the writer: a real directory renamed into the
 * workspace is, correctly, inside it.
 */
export async function openConfinedFileForRead(confined: ExistingConfinedPath): Promise<FileHandle> {
  const handle = await openThroughRealDirectories(confined);
  try {
    const opened = await handle.stat();
    const isOnlyNameOfRegularFile = opened.isFile() && opened.nlink === 1;
    if (!isOnlyNameOfRegularFile) throw new WorkspacePathError("refused");
    return handle;
  } catch (error) {
    await handle.close().catch(() => undefined);
    throw error instanceof WorkspacePathError ? error : new WorkspacePathError("refused");
  }
}

// O_NONBLOCK keeps a FIFO planted after the check from blocking the open, and O_NOCTTY
// keeps a planted terminal device from becoming the daemon's controlling terminal.
const READ_FLAGS = constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOCTTY;
const HELD_DIRECTORY_FLAGS = READ_FLAGS | constants.O_DIRECTORY | constants.O_NOFOLLOW;
// From <sys/fcntl.h> on macOS 11 (Darwin 20) and later. Node does not export it.
const DARWIN_O_NOFOLLOW_ANY = 0x20000000;
const DARWIN_FIRST_RELEASE_WITH_NOFOLLOW_ANY = 20;

async function openThroughRealDirectories(confined: ExistingConfinedPath): Promise<FileHandle> {
  const isLinux = process.platform === "linux";
  // An older kernel ignores the unknown flag instead of failing, so it must not be reached.
  const isDarwinWithLinkRefusal =
    process.platform === "darwin" &&
    Number.parseInt(os.release(), 10) >= DARWIN_FIRST_RELEASE_WITH_NOFOLLOW_ANY;
  if (!isLinux && !isDarwinWithLinkRefusal) throw new WorkspacePathError("unsupported_platform");

  try {
    if (isLinux) return await openByDescriptorWalk(confined);
    return await open(confined.path, READ_FLAGS | DARWIN_O_NOFOLLOW_ANY);
  } catch {
    // ELOOP is a planted link, and reporting any other failure apart would describe what
    // now sits at the path, which may be outside the root.
    throw new WorkspacePathError("refused");
  }
}

async function openByDescriptorWalk(confined: ExistingConfinedPath): Promise<FileHandle> {
  const segments = confined.relativePath.split("/");
  const fileName = segments.pop();
  if (fileName === undefined || !isPlainSegment(fileName) || !segments.every(isPlainSegment)) {
    throw new WorkspacePathError("refused");
  }

  let directory = await open(confined.root, HELD_DIRECTORY_FLAGS);
  try {
    for (const segment of segments) {
      const child = await open(childOfHeldDirectory(directory, segment), HELD_DIRECTORY_FLAGS);
      await directory.close();
      directory = child;
    }
    return await open(childOfHeldDirectory(directory, fileName), READ_FLAGS | constants.O_NOFOLLOW);
  } finally {
    await directory.close();
  }
}

/** Linux resolves this from the open directory itself, not from the path it was opened by. */
function childOfHeldDirectory(directory: FileHandle, name: string): string {
  return `/proc/self/fd/${directory.fd}/${name}`;
}

async function resolveRoot(root: string): Promise<string> {
  if (!path.isAbsolute(root)) throw new WorkspacePathError("root_unavailable");
  try {
    const canonicalRoot = await realpath(root);
    const stats = await lstat(canonicalRoot);
    if (stats.isDirectory()) return canonicalRoot;
  } catch {
    // Missing, unreadable or malformed: the workspace has no usable root either way.
  }
  throw new WorkspacePathError("root_unavailable");
}

interface CandidateInput extends ResolveWorkspacePathInput {
  canonicalRoot: string;
}

/**
 * The lexical step. It turns the caller's string into an absolute path without touching
 * the filesystem, and refuses an absolute path that is not under the root as given or as
 * canonicalized, so a plain escape is never probed on disk.
 */
function resolveCandidate({ root, canonicalRoot, requestedPath }: CandidateInput): string {
  if (requestedPath.includes("\0")) throw new WorkspacePathError("refused");
  const isWindows = process.platform === "win32";
  const segments = requestedPath.split(isWindows ? /[\\/]/ : "/");
  if (segments.includes("..")) throw new WorkspacePathError("refused");

  if (!path.isAbsolute(requestedPath)) {
    // `C:name` is relative to drive C's own working directory, and `name:stream` addresses
    // an alternate data stream. Neither is a file name inside the root.
    if (isWindows && requestedPath.includes(":")) throw new WorkspacePathError("refused");
    return path.resolve(canonicalRoot, requestedPath);
  }

  // On Windows a path on another drive or share is absolute relative to the root, which
  // `isSameOrInside` refuses.
  const candidate = path.resolve(requestedPath);
  const isUnderRoot =
    isSameOrInside(path.resolve(root), candidate) || isSameOrInside(canonicalRoot, candidate);
  if (!isUnderRoot) throw new WorkspacePathError("refused");
  return candidate;
}

/** By segment, never by prefix: `/work/app` does not contain `/work/app-secrets`. */
function isSameOrInside(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate);
  const leavesRoot =
    relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative);
  return !leavesRoot;
}

/** True for anything with a directory entry, including a dangling link. */
async function entryExists(candidate: string): Promise<boolean> {
  try {
    await lstat(candidate);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return false;
    throw new WorkspacePathError("refused");
  }
}

interface CanonicalEntry {
  path: string;
  stats: Stats;
}

async function canonicalEntry(existing: string): Promise<CanonicalEntry> {
  try {
    const canonicalPath = await realpath(existing);
    return { path: canonicalPath, stats: await lstat(canonicalPath) };
  } catch {
    // A dangling link, a link loop or an unreadable target. Telling these apart would
    // report on whatever the link points at, which may be outside the root.
    throw new WorkspacePathError("refused");
  }
}

function entryKind(stats: Stats): ExistingConfinedPath["entry"] {
  if (stats.isFile()) return "file";
  if (stats.isDirectory()) return "directory";
  return "other";
}

function isPlainSegment(segment: string): boolean {
  return segment !== "" && segment !== "." && segment !== ".." && !segment.includes("\0");
}

function relativeToRoot(canonicalRoot: string, confinedPath: string): string {
  const relative = path.relative(canonicalRoot, confinedPath);
  return relative === "" ? "." : relative.split(path.sep).join("/");
}
