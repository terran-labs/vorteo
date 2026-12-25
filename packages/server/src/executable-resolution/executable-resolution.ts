import { getProviderProbeCwd } from "../utils/provider-probe-cwd.js";
import { AsyncLocalStorage } from "node:async_hooks";
import { createHash } from "node:crypto";
import { constants, existsSync } from "node:fs";
import { access, lstat, readlink } from "node:fs/promises";
import { homedir } from "node:os";
import { delimiter, isAbsolute, join, resolve } from "node:path";
import { createExternalProcessEnv, type ProcessEnvRecord } from "../server/paseo-env.js";
import { execCommand, execCommandTree } from "../utils/spawn.js";
import which from "which";
import { windowsExecutableResolution } from "./windows.js";
import { createProbeCache, directoriesIdentity, fileIdentity } from "./probe-cache.js";

const PROBE_TIMEOUT_MS = 2000;
// File and directory identity catch installs, upgrades and removals at once; these only bound
// what identity cannot see, such as `chmod +x` on a file already on PATH or a removed interpreter.
const PATH_LOOKUP_TTL_MS = 60_000;
const PROBE_TTL_MS = 5 * 60_000;
// A version-manager shim (volta, mise, asdf) keeps its file while the version it selects changes
// through configuration the daemon cannot know about, so reported versions recheck sooner.
const VERSION_OUTPUT_TTL_MS = 60_000;
const VERSION_OUTPUT_TIMEOUT_MS = 5_000;
const MAX_SYMLINK_DEPTH = 40;

/** Common per-user and package-manager bin folders searched on POSIX when a daemon PATH omits them. */
const POSIX_FALLBACK_BIN_DIRS = [
  { homeRelative: ".local/bin" },
  { homeRelative: "bin" },
  { homeRelative: ".cargo/bin" },
  { absolute: "/opt/homebrew/bin" },
  { absolute: "/usr/local/bin" },
] as const;

function resolveAbsoluteHome(env?: ProcessEnvRecord): string | null {
  for (const candidate of [env?.HOME?.trim(), process.env.HOME?.trim(), homedir()]) {
    if (candidate && isAbsolute(candidate)) return candidate;
  }
  return null;
}

function isTrustedPosixOwner(info: { uid: number }): boolean {
  const uid = process.getuid?.();
  return uid === undefined || info.uid === uid || info.uid === 0;
}

function isStrictlyNonGroupOrWorldWritable(info: { uid: number; mode: number }): boolean {
  return (info.mode & 0o022) === 0 && isTrustedPosixOwner(info);
}

function isTrustedAncestorDir(info: { uid: number; mode: number }): boolean {
  if (!isTrustedPosixOwner(info)) return false;
  // Sticky root-owned directories (such as /tmp or /private/tmp) prevent non-owners from
  // renaming or replacing entries owned by another user.
  if (info.uid === 0 && (info.mode & 0o1000) !== 0) return true;
  return (info.mode & 0o022) === 0;
}

function isTrustedFinalEntry(
  info: { uid: number; mode: number; isDirectory(): boolean; isFile(): boolean },
  expect: "dir" | "file",
): boolean {
  const matchesKind = expect === "dir" ? info.isDirectory() : info.isFile();
  return matchesKind && isStrictlyNonGroupOrWorldWritable(info);
}

/**
 * Resolves `targetPath` component by component following exact POSIX semantics (expanding each
 * symlink before evaluating any subsequent `..`) and validates ownership and non-group/world-
 * writability across every ancestor directory, symlink hop, and final entry.
 */
async function resolveTrustedPosixPath(
  targetPath: string,
  expect: "dir" | "file",
): Promise<string | null> {
  if (!isAbsolute(targetPath)) return null;
  try {
    const rootInfo = await lstat("/");
    if (!rootInfo.isDirectory() || !isTrustedAncestorDir(rootInfo)) return null;

    const resolved: string[] = [];
    const queue = targetPath.split("/").filter(Boolean);
    if (targetPath.endsWith("/")) queue.push(".");
    let symlinksFollowed = 0;

    while (queue.length > 0) {
      const segment = queue.shift()!;
      if (segment === ".") continue;
      if (segment === "..") {
        // Every entry in `resolved` is a real validated directory, so popping matches POSIX `..`.
        resolved.pop();
        continue;
      }

      const next = resolved.length === 0 ? `/${segment}` : `/${resolved.join("/")}/${segment}`;
      const info = await lstat(next);
      if (!isTrustedPosixOwner(info)) return null;

      if (info.isSymbolicLink()) {
        symlinksFollowed += 1;
        if (symlinksFollowed > MAX_SYMLINK_DEPTH) return null;
        const linkTarget = await readlink(next);
        const linkSegments = linkTarget.split("/").filter(Boolean);
        if (linkTarget.endsWith("/")) linkSegments.push(".");
        if (isAbsolute(linkTarget)) resolved.length = 0;
        queue.unshift(...linkSegments);
        continue;
      }

      const trusted =
        queue.length === 0
          ? isTrustedFinalEntry(info, expect)
          : info.isDirectory() && isTrustedAncestorDir(info);
      if (!trusted) return null;

      resolved.push(segment);
    }

    if (resolved.length === 0) return null;
    const finalPath = `/${resolved.join("/")}`;
    const finalInfo = await lstat(finalPath);
    return isTrustedFinalEntry(finalInfo, expect) ? finalPath : null;
  } catch {
    return null;
  }
}

async function resolveTrustedExecutableFile(filePath: string): Promise<string | null> {
  const resolved = await resolveTrustedPosixPath(filePath, "file");
  if (!resolved) return null;
  try {
    await access(resolved, constants.X_OK);
    return resolved;
  } catch {
    return null;
  }
}

export function fallbackExecutableDirs(env?: ProcessEnvRecord): string[] {
  if (process.platform === "win32") return [];
  const home = resolveAbsoluteHome(env);
  const pathEntries = new Set(
    (env?.PATH ?? process.env.PATH ?? "")
      .split(delimiter)
      .map((entry) => entry.trim())
      .filter(Boolean),
  );
  const dirs: string[] = [];
  for (const entry of POSIX_FALLBACK_BIN_DIRS) {
    let dir = "";
    if ("homeRelative" in entry) {
      if (home) dir = `${home.replace(/\/+$/, "")}/${entry.homeRelative}`;
    } else {
      dir = entry.absolute;
    }
    if (dir && !pathEntries.has(dir) && !dirs.includes(dir)) {
      dirs.push(dir);
    }
  }
  return dirs;
}

export function describeExecutableSearch(
  command: string,
  options?: { env?: ProcessEnvRecord; providerId?: string; includeFallbackDirs?: boolean },
): string {
  const configHint = options?.providerId
    ? ` Set agents.providers.${options.providerId}.command in config.json to point Vorteo at the binary.`
    : "";
  if (hasPathSeparator(command.trim())) {
    return `Could not find executable "${command}".${configHint}`;
  }
  const pathValue = options?.env?.PATH ?? process.env.PATH ?? "";
  const searched = [
    ...pathValue
      .split(delimiter)
      .map((entry) => entry.trim())
      .filter(Boolean),
    ...(options?.includeFallbackDirs ? fallbackExecutableDirs(options?.env) : []),
  ];
  const unique = Array.from(new Set(searched));
  const where = unique.length > 0 ? unique.join(", ") : "empty PATH";
  return `Could not find "${command}" (searched: ${where}).${configHint}`;
}

function hasPathSeparator(value: string): boolean {
  return value.includes("/") || value.includes("\\");
}

const pathLookups = createProbeCache<string[]>({ ttlMs: PATH_LOOKUP_TTL_MS });
const executableProbes = createProbeCache<boolean>({ ttlMs: PROBE_TTL_MS });
const versionOutputs = createProbeCache<VersionOutput>({ ttlMs: VERSION_OUTPUT_TTL_MS });
const freshExecutableProbes = new AsyncLocalStorage<true>();

/** Force this discovery's executable checks without expiring unrelated providers' entries. */
export function withFreshExecutableProbes<T>(run: () => T): T {
  return freshExecutableProbes.run(true, run);
}

async function enumerateCandidates(name: string, env: ProcessEnvRecord): Promise<string[]> {
  const useSystemWhich = process.platform !== "win32" && existsSync("/usr/bin/which");
  const pathValue = useSystemWhich ? env.PATH : (env.PATH ?? process.env.PATH ?? "");
  const pathExt = env.PATHEXT ?? process.env.PATHEXT ?? "";
  const lookup = () =>
    useSystemWhich
      ? enumerateCandidatesViaSystemWhich(name, env)
      : enumerateCandidatesViaLibrary(name, { ...env, PATH: pathValue, PATHEXT: pathExt });
  if (pathValue === undefined) return lookup();

  const candidates = await pathLookups.read({
    key: JSON.stringify([name, pathValue, pathExt, useSystemWhich]),
    identity: () => pathLookupIdentity(name, pathValue, pathExt, useSystemWhich),
    probe: lookup,
    fresh: freshExecutableProbes.getStore(),
  });
  return [...candidates];
}

/**
 * Changes when an entry of a searched directory is added, removed or renamed, and when a file the
 * lookup would find at `dir/name` appears, changes or goes, such as the target of a dangling bin
 * symlink being installed, which leaves the directory as it was. An empty PATH entry is the
 * current directory, as it is for `which`; Windows also searches the current directory first.
 */
async function pathLookupIdentity(
  name: string,
  pathValue: string,
  pathExt: string,
  useSystemWhich: boolean,
): Promise<string> {
  const entries = pathValue.split(delimiter);
  const directories = [
    ...(process.platform === "win32" ? ["."] : []),
    ...entries.map((entry) => (useSystemWhich ? entry : entry.replace(/^"(.*)"$/, "$1")) || "."),
  ];
  const names =
    process.platform === "win32"
      ? ["", ...(pathExt || ".EXE;.CMD;.BAT;.COM").split(";")].map((extension) => name + extension)
      : [name];
  const files = await Promise.all(
    directories.flatMap((directory) =>
      names.map(async (file) => {
        // System which lets the filesystem resolve symlinks before a following "..".
        const candidate = useSystemWhich ? `${directory}/${file}` : join(directory, file);
        return (await fileIdentity(candidate)) ?? "missing";
      }),
    ),
  );
  return JSON.stringify([await directoriesIdentity(directories), files]);
}

async function enumerateCandidatesViaSystemWhich(
  name: string,
  env?: ProcessEnvRecord,
): Promise<string[]> {
  try {
    const { stdout } = await execCommand("/usr/bin/which", ["-a", name], {
      baseEnv: env,
      timeout: 3000,
      killSignal: "SIGKILL",
    });
    return Array.from(new Set(stdout.trim().split("\n").filter(Boolean)));
  } catch (error) {
    // which exits 1 for a missing command. A failed lookup is not evidence of absence.
    if (error instanceof Error && "code" in error && error.code === 1) return [];
    throw error;
  }
}

async function enumerateCandidatesViaLibrary(
  name: string,
  env?: ProcessEnvRecord,
): Promise<string[]> {
  let candidates: string[];
  try {
    candidates = await which(name, { all: true, path: env?.PATH, pathExt: env?.PATHEXT });
  } catch (error) {
    // `which` throws ENOENT when the command is absent from PATH.
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return [];
    }
    throw error;
  }

  const seen = new Set<string>();
  return candidates.filter((candidate) => {
    if (seen.has(candidate)) {
      return false;
    }
    seen.add(candidate);
    return true;
  });
}

export async function probeExecutable(
  executablePath: string,
  options: number | ExecutableResolutionOptions = PROBE_TIMEOUT_MS,
): Promise<boolean> {
  const { probeTimeoutMs: timeoutMs = PROBE_TIMEOUT_MS, env: configuredEnv } =
    typeof options === "number" ? { probeTimeoutMs: options } : options;
  const env = { ...(configuredEnv ?? process.env) };
  // A relative path resolves against the probe directory, not the path stat would read.
  if (!isAbsolute(executablePath)) return runProbe(executablePath, timeoutMs, env);
  return executableProbes.read({
    key: versionOutputKey(executablePath, ["--version"], {
      baseEnv: env,
      timeout: timeoutMs,
    }),
    identity: () => fileIdentity(executablePath),
    probe: () => runProbe(executablePath, timeoutMs, env),
    isCacheable: (available) => available,
    fresh: freshExecutableProbes.getStore(),
  });
}

async function runProbe(
  executablePath: string,
  timeoutMs: number,
  env: ProcessEnvRecord | undefined,
): Promise<boolean> {
  try {
    await execCommandTree(executablePath, ["--version"], {
      cwd: await getProviderProbeCwd(),
      baseEnv: env,
      timeout: timeoutMs,
      maxBuffer: 64 * 1024,
    });
    return true;
  } catch (error) {
    return classifyProbeError(error);
  }
}

function classifyProbeError(error: unknown): boolean {
  const err = error as NodeJS.ErrnoException & {
    killed?: boolean;
  };
  if (err.killed) {
    return true;
  }
  if (typeof err.code === "number") {
    return true;
  }
  if (
    err.code === "ENOENT" ||
    err.code === "EACCES" ||
    err.code === "ENOEXEC" ||
    err.code === "UNKNOWN"
  ) {
    return false;
  }
  return false;
}

type VersionCommandOptions = Partial<Parameters<typeof execCommandTree>[2]>;

export interface VersionOutput {
  stdout: string;
  stderr: string;
}

/**
 * Runs a `--version`-style command, reusing its output for up to a minute while the command file
 * and every argument that is an absolute path are unchanged. A changed command or such argument,
 * such as the script of `node /path/cli.js`, is seen on the next check; a version a shim selects
 * through files it reads itself is seen once the minute ends. Failures are not cached. A command
 * that is not an absolute path runs every time. One that has not answered within `timeout`, five
 * seconds unless given, is stopped with everything it started.
 */
export async function readVersionOutput(
  command: string,
  args: string[],
  options: VersionCommandOptions,
): Promise<VersionOutput> {
  const timeout = options.timeout ?? VERSION_OUTPUT_TIMEOUT_MS;
  if (!isAbsolute(command)) return execCommandTree(command, args, { ...options, timeout });
  const { signal, baseEnv, env, envOverlay, ...rest } = options;
  const invocationArgs = [...args];
  const execOptions = {
    ...rest,
    timeout,
    env: { ...(env ?? baseEnv ?? process.env) },
    envOverlay: envOverlay && { ...envOverlay },
  };
  const output = await versionOutputs.read({
    key: versionOutputKey(command, invocationArgs, execOptions),
    identity: () => versionIdentity(command, invocationArgs),
    probe: (probeSignal) =>
      execCommandTree(command, invocationArgs, { ...execOptions, signal: probeSignal }),
    signal,
    fresh: freshExecutableProbes.getStore(),
  });
  return { ...output };
}

/**
 * Everything that can change a successful run's output: the command, its arguments, directory,
 * shell and encoding, and the environment the child receives, built as execCommand builds it, so
 * a variable an overlay removes is told apart from one it leaves alone. Include process limits
 * so callers with different deadlines or output limits cannot join the same running probe.
 */
function versionOutputKey(
  command: string,
  args: string[],
  options: Omit<VersionCommandOptions, "signal">,
): string {
  const { baseEnv, env, envOverlay, envMode, cwd, shell, encoding, timeout, maxBuffer } = options;
  const resolvedBaseEnv = env ?? baseEnv ?? process.env;
  // Undefined values are not passed to the child; JSON leaves them out too.
  const childEnv =
    envMode === "internal"
      ? { ...resolvedBaseEnv, ...envOverlay }
      : createExternalProcessEnv(resolvedBaseEnv, ...(envOverlay ? [envOverlay] : []));
  return createHash("sha256")
    .update(JSON.stringify([command, args, cwd, shell, encoding, timeout, maxBuffer, childEnv]))
    .digest("hex");
}

async function versionIdentity(command: string, args: string[]): Promise<string | null> {
  const commandIdentity = await fileIdentity(command);
  if (commandIdentity === null) return null;
  // A missing path argument still has an identity, so its later creation is seen.
  const argIdentities = await Promise.all(
    args
      .filter((arg) => isAbsolute(arg))
      .map(async (arg) => (await fileIdentity(arg)) ?? "missing"),
  );
  return JSON.stringify([commandIdentity, ...argIdentities]);
}

/**
 * Check a literal executable path. PATH search is handled by findExecutable().
 */
export function executableExists(
  executablePath: string,
  exists: typeof existsSync = existsSync,
): string | null {
  if (process.platform === "win32") {
    return windowsExecutableResolution.exists(executablePath, { exists });
  }
  return exists(executablePath) ? executablePath : null;
}

// PATH lookup that never runs the candidate, unlike findExecutable which probes
// each one with `--version`. A terminal spawn path cannot afford that probe: it
// would execute the profile command once before the terminal even opens.
// `path` overrides the PATH to search, so a caller can resolve against the
// environment its child process will actually get rather than the daemon's own.
export async function findExecutableWithoutProbing(
  name: string,
  options: { path?: string; cwd: string },
): Promise<string | null> {
  if (!name) {
    return null;
  }
  const path =
    options.path === undefined
      ? undefined
      : options.path
          .split(delimiter)
          .map((entry) => resolve(options.cwd, entry))
          .join(delimiter);
  const candidates = await enumerateCandidatesViaLibrary(name, { PATH: path });
  return candidates[0] ?? null;
}

export interface ExecutableResolutionOptions {
  probeTimeoutMs?: number;
  env?: ProcessEnvRecord;
  includeFallbackDirs?: boolean;
}

export async function findExecutable(
  name: string,
  options: number | ExecutableResolutionOptions = PROBE_TIMEOUT_MS,
): Promise<string | null> {
  const {
    probeTimeoutMs = PROBE_TIMEOUT_MS,
    env: configuredEnv,
    includeFallbackDirs = false,
  } = typeof options === "number" ? { probeTimeoutMs: options } : options;
  const env = { ...(configuredEnv ?? process.env) };
  const trimmed = name.trim();
  if (!trimmed) {
    return null;
  }

  if (process.platform === "win32") {
    return windowsExecutableResolution.find(trimmed, {
      enumeratePathCandidates: (command) => enumerateCandidates(command, env),
      probeExecutable: (command, timeout) =>
        probeExecutable(command, { probeTimeoutMs: timeout, env }),
      exists: existsSync,
      probeTimeoutMs,
    });
  }

  if (hasPathSeparator(trimmed)) {
    return (await probeExecutable(trimmed, { probeTimeoutMs, env })) ? trimmed : null;
  }

  const pathCandidates = await enumerateCandidates(trimmed, env);
  for (const candidate of pathCandidates) {
    if (await probeExecutable(candidate, { probeTimeoutMs, env })) {
      return candidate;
    }
  }
  if (!includeFallbackDirs || trimmed === "." || trimmed === "..") {
    return null;
  }
  const seen = new Set(pathCandidates);
  for (const dir of fallbackExecutableDirs(env)) {
    const trustedDir = await resolveTrustedPosixPath(dir, "dir");
    if (!trustedDir) continue;
    const trustedCandidate = await resolveTrustedExecutableFile(`${trustedDir}/${trimmed}`);
    if (trustedCandidate && !seen.has(trustedCandidate)) {
      seen.add(trustedCandidate);
      if (await probeExecutable(trustedCandidate, { probeTimeoutMs, env })) {
        return trustedCandidate;
      }
    }
  }
  return null;
}

export async function isCommandAvailable(command: string): Promise<boolean> {
  return (await findExecutable(command)) !== null;
}
