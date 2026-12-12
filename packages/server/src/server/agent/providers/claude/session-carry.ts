import { constants, promises as fs } from "node:fs";
import path from "node:path";
import { readAccountFile } from "../account-file.js";
import { claudeTranscriptPath } from "./project-dir.js";

const SESSION_ID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const COMPARE_CHUNK_BYTES = 1024 * 1024;

export interface ClaudeSessionCarryInput {
  sessionId: string;
  /** The session's working directory, when known; any project folder is searched otherwise. */
  cwd?: string;
  sourceConfigDir: string;
  targetConfigDir: string;
}

/**
 * Copies one Claude Code session from one account's config directory into another's, so the
 * target account resumes it by id with its whole history. Claude Code keeps a session in three
 * places: the transcript `projects/<project>/<id>.jsonl`, which also holds its compaction
 * summaries; the side folder `projects/<project>/<id>/` with subagent transcripts and stored
 * tool results; and the rewind checkpoints in `file-history/<id>/`. The layout is undocumented,
 * so anything unexpected declines the carry. The source is only read.
 *
 * Returns false when the source has no transcript, or when the target already holds a
 * transcript under this id that the source does not continue. Nothing is replaced then.
 */
export async function carryClaudeSession(input: ClaudeSessionCarryInput): Promise<boolean> {
  const { sessionId } = input;
  if (!SESSION_ID.test(sessionId)) return false;
  const [sourceRoot, targetRoot] = await Promise.all([
    resolveRoot(input.sourceConfigDir),
    resolveRoot(input.targetConfigDir),
  ]);
  const sourceTranscript = await claudeTranscriptPath({
    cwd: input.cwd,
    sessionId,
    configDir: sourceRoot,
  });
  const sourceSize = await regularFileSize(sourceTranscript);
  if (sourceSize === null) return false;
  if (sourceRoot === targetRoot) return true;

  // The transcript stays in the project folder where the session started, as Claude Code keeps it.
  const project = path.basename(path.dirname(sourceTranscript));
  const targetProject = path.join(targetRoot, "projects", project);
  const targetTranscript = path.join(targetProject, `${sessionId}.jsonl`);
  // Accounts whose project folders are one linked folder already share the session.
  if (await sameFile(sourceTranscript, targetTranscript)) return true;
  const targetSize = await regularFileSize(targetTranscript);
  if (targetSize !== null && !(await startsWith(sourceTranscript, targetTranscript, targetSize))) {
    return false;
  }

  await fs.mkdir(targetProject, { recursive: true, mode: 0o700 });
  await copyTree(
    path.join(path.dirname(sourceTranscript), sessionId),
    path.join(targetProject, sessionId),
  );
  await copyTree(
    path.join(sourceRoot, "file-history", sessionId),
    path.join(targetRoot, "file-history", sessionId),
  );
  // The transcript lands last and whole: a resume never reads a partial copy.
  const staged = `${targetTranscript}.carry-${process.pid}`;
  try {
    await copyFile(sourceTranscript, staged);
    // Claude Code removes transcripts by age, per config directory. Where a copy keeps the
    // source's time an idle thread would arrive already old, so its time starts at the switch.
    const now = new Date();
    await fs.utimes(staged, now, now);
    await fs.rename(staged, targetTranscript);
  } finally {
    await fs.rm(staged, { force: true });
  }
  return true;
}

/** True when both paths reach one file or folder, as they do through a linked folder. */
export async function sameFile(first: string, second: string): Promise<boolean> {
  const [a, b] = await Promise.all([
    fs.realpath(first).catch(() => null),
    fs.realpath(second).catch(() => null),
  ]);
  return a !== null && a === b;
}

async function resolveRoot(dir: string): Promise<string> {
  return await fs.realpath(dir).catch(() => path.resolve(dir));
}

async function regularFileSize(file: string): Promise<number | null> {
  const stats = await fs.lstat(file).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT" || error.code === "ENOTDIR") return null;
    throw error;
  });
  return stats?.isFile() ? stats.size : null;
}

/** True when `longer` begins with the first `length` bytes of `prefix`. Transcripts only grow. */
async function startsWith(longer: string, prefix: string, length: number): Promise<boolean> {
  if (length === 0) return true;
  const [whole, start] = await Promise.all([fs.open(longer, "r"), fs.open(prefix, "r")]);
  try {
    if ((await whole.stat()).size < length) return false;
    const left = Buffer.allocUnsafe(COMPARE_CHUNK_BYTES);
    const right = Buffer.allocUnsafe(COMPARE_CHUNK_BYTES);
    for (let position = 0; position < length; ) {
      const size = Math.min(COMPARE_CHUNK_BYTES, length - position);
      const [a, b] = await Promise.all([
        whole.read(left, 0, size, position),
        start.read(right, 0, size, position),
      ]);
      if (a.bytesRead !== size || b.bytesRead !== size) return false;
      if (left.compare(right, 0, size, 0, size) !== 0) return false;
      position += size;
    }
    return true;
  } finally {
    await Promise.all([whole.close(), start.close()]);
  }
}

async function copyFile(source: string, target: string): Promise<void> {
  // Shares the blocks where the filesystem can, so a large transcript costs no second copy.
  await fs.copyFile(source, target, constants.COPYFILE_FICLONE);
  await fs.chmod(target, 0o600);
}

type EntryKind = "directory" | "file" | "other" | "missing";

async function entryKind(file: string): Promise<EntryKind> {
  const stats = await fs.lstat(file).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT" || error.code === "ENOTDIR") return null;
    throw error;
  });
  if (!stats) return "missing";
  if (stats.isDirectory()) return "directory";
  return stats.isFile() ? "file" : "other";
}

/**
 * Copies regular files and folders. Links are never read, followed or written through, on
 * either side: one could name a path outside the session.
 */
async function copyTree(source: string, target: string): Promise<void> {
  if ((await entryKind(source)) !== "directory") return;
  const existing = await entryKind(target);
  if (existing === "missing") await fs.mkdir(target, { recursive: true, mode: 0o700 });
  else if (existing !== "directory") return;
  for (const entry of await fs.readdir(source, { withFileTypes: true })) {
    const from = path.join(source, entry.name);
    const to = path.join(target, entry.name);
    if (entry.isDirectory()) await copyTree(from, to);
    else if (entry.isFile() && (await entryKind(to)) !== "other") await copyFile(from, to);
  }
}

/**
 * The given variables from the `env` block of the `settings.json` in an account's config
 * directory, which Claude Code applies over its launch environment. No other key is read. A
 * missing file declares nothing; null means the file cannot be read with certainty.
 */
export async function readClaudeSettingsEnv(
  configDir: string,
  keys: readonly string[],
): Promise<Record<string, string> | null> {
  const text = await readAccountFile(path.join(configDir, "settings.json"));
  if (text === "missing") return {};
  if (text === null) return null;
  let settings: unknown;
  try {
    settings = JSON.parse(text);
  } catch {
    return null;
  }
  if (typeof settings !== "object" || settings === null || Array.isArray(settings)) return null;
  const env: unknown = (settings as Record<string, unknown>).env;
  if (env === undefined) return {};
  if (typeof env !== "object" || env === null || Array.isArray(env)) return null;
  const declared: Record<string, string> = {};
  for (const key of keys) {
    const value: unknown = (env as Record<string, unknown>)[key];
    if (value === undefined) continue;
    if (typeof value !== "string") return null;
    declared[key] = value;
  }
  return declared;
}
