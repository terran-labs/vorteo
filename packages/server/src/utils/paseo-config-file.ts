import { constants, existsSync, readFileSync, type Stats } from "node:fs";
import { open, readFile, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import pLimit from "p-limit";
import { withTimeout } from "./promise-timeout.js";
import { setImmediate as nextTurn } from "node:timers/promises";
import { randomUUID } from "node:crypto";
import {
  PaseoConfigRawSchema,
  PaseoConfigSchema,
  type PaseoConfig,
  type PaseoConfigRaw,
  type PaseoConfigRevision,
  type ProjectConfigRpcError,
} from "@getpaseo/protocol/paseo-config-schema";
export {
  PaseoConfigRevisionSchema,
  ProjectConfigRpcErrorSchema,
  type PaseoConfigRevision,
  type ProjectConfigRpcError,
} from "@getpaseo/protocol/paseo-config-schema";

export const PASEO_CONFIG_FILE_NAME = "paseo.json";
// Vorteo's name for the same file. A directory's vorteo.json is used whole when it exists,
// otherwise its paseo.json, so a repository shared with Paseo users keeps working. The two are
// never merged, and a new file is created under the first name.
export const VORTEO_CONFIG_FILE_NAME = "vorteo.json";
/** In order of preference. */
export const PASEO_CONFIG_FILE_NAMES = [VORTEO_CONFIG_FILE_NAME, PASEO_CONFIG_FILE_NAME] as const;
// Configuration is deliberately small. Bound both IO and main-thread JSON/schema work.
export const MAX_PASEO_CONFIG_BYTES = 256 * 1024;

export type ReadPaseoConfigForEditResult =
  | { ok: true; config: PaseoConfigRaw | null; revision: PaseoConfigRevision | null }
  | { ok: false; error: ProjectConfigRpcError };
export type ReadPaseoConfigResult =
  | { ok: true; config: PaseoConfig | null }
  | { ok: false; configPath: string; error: unknown };
export type WritePaseoConfigForEditResult =
  | { ok: true; config: PaseoConfigRaw; revision: PaseoConfigRevision }
  | { ok: false; error: ProjectConfigRpcError };
export interface WritePaseoConfigForEditInput {
  repoRoot: string;
  config: PaseoConfigRaw;
  expectedRevision: PaseoConfigRevision | null;
}

interface ConfigFile {
  path: string;
  name: string;
  stats: Stats | null;
}

/**
 * The one place that decides which file is in use: the first name that exists, or the first
 * name with no stats when none does. Every reader and writer resolves through here or its
 * synchronous twin below.
 */
async function locate(root: string, names: readonly string[]): Promise<ConfigFile> {
  for (const name of names) {
    const path = join(root, name);
    try {
      return { path, name, stats: await stat(path) };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
  return { path: join(root, names[0]), name: names[0], stats: null };
}

function locateSync(root: string, names: readonly string[]): string {
  return join(root, names.find((name) => existsSync(join(root, name))) ?? names[0]);
}

export function resolvePaseoConfigPath(repoRoot: string): string {
  return locateSync(repoRoot, PASEO_CONFIG_FILE_NAMES);
}

/** The name of the file in use in this directory, or the name a first save would create. */
export async function resolvePaseoConfigFileName(repoRoot: string): Promise<string> {
  return (await locate(repoRoot, PASEO_CONFIG_FILE_NAMES)).name;
}

export async function hasPaseoConfigFile(directory: string): Promise<boolean> {
  return (await locate(directory, PASEO_CONFIG_FILE_NAMES)).stats !== null;
}

/** Carries the file that could not be read, so a failure never names the other one. */
class ConfigFileError extends Error {
  constructor(
    readonly configPath: string,
    readonly original: unknown,
  ) {
    super(original instanceof Error ? original.message : String(original));
  }
}

function revision(stats: Stats): PaseoConfigRevision {
  return { mtimeMs: stats.mtimeMs, size: stats.size };
}

export function readPaseoConfigJson(repoRoot: string): unknown {
  const configPath = resolvePaseoConfigPath(repoRoot);
  if (!existsSync(configPath)) {
    return null;
  }
  return JSON.parse(readFileSync(configPath, "utf8"));
}

// Untracked, machine-local overrides for script entries. Tools such as the preview helper write
// here so launching a service never dirties the committed paseo.json of a shared checkout.
export const PASEO_LOCAL_CONFIG_FILE_NAME = "paseo.local.json";
export const VORTEO_LOCAL_CONFIG_FILE_NAME = "vorteo.local.json";
const LOCAL_CONFIG_FILE_NAMES = [
  VORTEO_LOCAL_CONFIG_FILE_NAME,
  PASEO_LOCAL_CONFIG_FILE_NAME,
] as const;

/**
 * The configuration the daemon runs: the config file in use with each `scripts` entry of the
 * local file in use (vorteo.local.json, else paseo.local.json) merged over the same-named
 * committed entry. Only scripts are overridable. Editing reads and writes the committed file
 * alone so local overrides are never baked into it.
 */
export function readEffectivePaseoConfigJson(repoRoot: string): unknown {
  const base = readPaseoConfigJson(repoRoot);
  const localPath = locateSync(repoRoot, LOCAL_CONFIG_FILE_NAMES);
  if (!existsSync(localPath)) {
    return base;
  }
  const local: unknown = JSON.parse(readFileSync(localPath, "utf8"));
  const localScripts = isRecord(local) && isRecord(local.scripts) ? local.scripts : null;
  if (!localScripts) {
    return base;
  }
  const baseConfig = isRecord(base) ? base : {};
  const baseScripts = isRecord(baseConfig.scripts) ? baseConfig.scripts : {};
  const scripts: Record<string, unknown> = { ...baseScripts };
  for (const [name, override] of Object.entries(localScripts)) {
    const committed = baseScripts[name];
    scripts[name] =
      isRecord(committed) && isRecord(override) ? { ...committed, ...override } : override;
  }
  return { ...baseConfig, scripts };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export async function statPaseoConfigPath(repoRoot: string): Promise<PaseoConfigRevision | null> {
  const { stats } = await locate(repoRoot, PASEO_CONFIG_FILE_NAMES);
  return stats ? revision(stats) : null;
}

function admit(stats: Stats, name: string): void {
  if (!stats.isFile() || stats.size > MAX_PASEO_CONFIG_BYTES) {
    throw new Error(`${name} must be a regular file of at most ${MAX_PASEO_CONFIG_BYTES} bytes`);
  }
}

function fingerprint(stats: Stats | null): string {
  return stats
    ? `${stats.dev}:${stats.ino}:${stats.size}:${stats.mtimeMs}:${stats.ctimeMs}`
    : "missing";
}

// The record schema validates every script synchronously. Validate bounded groups
// through the same schemas so thousands of script entries do not monopolize a turn.
async function validateConfig(json: unknown): Promise<{
  edit: ReturnType<typeof PaseoConfigRawSchema.safeParse>;
  runtime: PaseoConfig;
}> {
  if (json === null || typeof json !== "object" || Array.isArray(json)) {
    return { edit: PaseoConfigRawSchema.safeParse(json), runtime: PaseoConfigSchema.parse(json) };
  }
  const scripts = (json as Record<string, unknown>).scripts;
  if (scripts === null || typeof scripts !== "object" || Array.isArray(scripts)) {
    return { edit: PaseoConfigRawSchema.safeParse(json), runtime: PaseoConfigSchema.parse(json) };
  }
  const withoutScripts = { ...json, scripts: {} };
  let edit = PaseoConfigRawSchema.safeParse(withoutScripts);
  const runtime = PaseoConfigSchema.parse(withoutScripts);
  const entries = Object.entries(scripts);
  if (entries.length > 32) await nextTurn();
  let lastYield = performance.now();
  for (let offset = 0; offset < entries.length; offset += 32) {
    const group = { scripts: Object.fromEntries(entries.slice(offset, offset + 32)) };
    if (edit.success) {
      const parsed = PaseoConfigRawSchema.safeParse(group);
      if (parsed.success) Object.assign(edit.data.scripts!, parsed.data.scripts);
      else edit = parsed;
    }
    Object.assign(runtime.scripts!, PaseoConfigSchema.parse(group).scripts);
    if (performance.now() - lastYield >= 2) {
      await nextTurn();
      lastYield = performance.now();
    }
  }
  return { edit, runtime };
}

interface Snapshot {
  fingerprint: string;
  configPath: string;
  edit: ReadPaseoConfigForEditResult;
  runtime: ReadPaseoConfigResult;
}

/** Owns config admission, snapshots and daemon read/modify/write ordering for every consumer. */
class ProjectConfigOwner {
  // A stalled mount retains its slot until the OS returns; never consume the whole fs pool.
  private readonly filesystemOperations = pLimit(2);
  private readonly pendingAliases = new Map<string, Promise<string>>();
  private readonly snapshots = new Map<string, Snapshot>();
  private readonly pending = new Map<
    string,
    { kind: "read" | "write"; promise: Promise<unknown> }
  >();

  async resolveRoot(repoRoot: string, activeRoots: Set<string>): Promise<string | null> {
    const root = resolve(repoRoot);
    if (activeRoots.has(root)) return root;
    let pending = this.pendingAliases.get(root);
    if (!pending) {
      pending = this.filesystemOperations(() => realpath(root)).finally(() =>
        this.pendingAliases.delete(root),
      );
      this.pendingAliases.set(root, pending);
    }
    try {
      const alias = await withTimeout(pending, 5_000, "Project root unavailable");
      return activeRoots.has(alias) ? alias : null;
    } catch {
      return null;
    }
  }

  private async serialized<T>(
    root: string,
    kind: "read" | "write",
    operation: () => Promise<T>,
  ): Promise<T> {
    const previous = this.pending.get(root);
    if (kind === "read" && previous?.kind === "read") return previous.promise as Promise<T>;
    const next = (async () => {
      await previous?.promise.catch(() => undefined);
      return this.filesystemOperations(operation);
    })();
    this.pending.set(root, { kind, promise: next });
    try {
      return await next;
    } finally {
      if (this.pending.get(root)?.promise === next) this.pending.delete(root);
    }
  }

  private remember(root: string, snapshot: Snapshot): Snapshot {
    this.snapshots.delete(root);
    this.snapshots.set(root, snapshot);
    // Worktrees come and go; retain only a bounded set of reusable snapshots.
    if (this.snapshots.size > 256) this.snapshots.delete(this.snapshots.keys().next().value!);
    return snapshot;
  }

  async read(repoRoot: string): Promise<Snapshot> {
    const root = resolve(repoRoot);
    return withTimeout(
      this.serialized(root, "read", () => this.load(root)),
      5_000,
      "Project config unavailable",
    );
  }

  private async load(root: string): Promise<Snapshot> {
    const file = await locate(root, PASEO_CONFIG_FILE_NAMES);
    try {
      return await this.loadFile(root, file);
    } catch (error) {
      throw new ConfigFileError(file.path, error);
    }
  }

  private async loadFile(root: string, file: ConfigFile): Promise<Snapshot> {
    const { path: configPath, name, stats } = file;
    if (stats) admit(stats, name);
    // The name is part of the key: a vorteo.json appearing beside paseo.json changes the answer.
    const key = `${name}:${fingerprint(stats)}`;
    const cached = this.snapshots.get(root);
    if (cached?.fingerprint === key) return this.remember(root, cached);
    let json: unknown = null;
    if (stats) {
      // O_NONBLOCK prevents a regular-file -> FIFO replacement between stat and open
      // from waiting for a writer. Check the opened descriptor again before any read.
      const handle = await open(configPath, constants.O_RDONLY | constants.O_NONBLOCK);
      try {
        const openedStats = await handle.stat();
        admit(openedStats, name);
        const bytes = Buffer.alloc(MAX_PASEO_CONFIG_BYTES + 1);
        let length = 0;
        while (length < bytes.length) {
          const { bytesRead } = await handle.read(bytes, length, bytes.length - length, null);
          if (bytesRead === 0) break;
          length += bytesRead;
        }
        if (length > MAX_PASEO_CONFIG_BYTES) throw new Error(`${name} exceeds byte limit`);
        // Never publish bytes under a revision that did not describe the opened file.
        if (fingerprint(await handle.stat()) !== fingerprint(openedStats)) {
          throw new Error(`${name} changed while reading; retry the operation`);
        }
        try {
          json = JSON.parse(bytes.toString("utf8", 0, length));
        } catch (error) {
          return this.remember(root, {
            fingerprint: key,
            configPath,
            edit: { ok: false, error: { code: "invalid_project_config" } },
            runtime: { ok: false, configPath, error },
          });
        }
        if (fingerprint(openedStats) !== fingerprint(stats)) {
          throw new Error(`${name} was replaced while reading; retry the operation`);
        }
      } finally {
        await handle.close();
      }
    }
    const validated = json === null ? null : await validateConfig(json);
    const parsed = validated?.edit ?? null;
    let edit: ReadPaseoConfigForEditResult = { ok: true, config: null, revision: null };
    if (parsed !== null) {
      edit = parsed.success
        ? { ok: true, config: parsed.data, revision: stats ? revision(stats) : null }
        : { ok: false, error: { code: "invalid_project_config" } };
    }
    return this.remember(root, {
      fingerprint: key,
      configPath,
      edit,
      runtime: { ok: true, config: validated?.runtime ?? null },
    });
  }

  async write(input: WritePaseoConfigForEditInput): Promise<WritePaseoConfigForEditResult> {
    const root = resolve(input.repoRoot);
    return this.serialized(root, "write", async () => {
      const { edit: parsed } = await validateConfig(input.config);
      if (!parsed.success) return { ok: false, error: { code: "invalid_project_config" } };
      const content = `${JSON.stringify(parsed.data, null, 2)}\n`;
      if (Buffer.byteLength(content) > MAX_PASEO_CONFIG_BYTES) {
        return { ok: false, error: { code: "invalid_project_config" } };
      }
      const tempPath = join(root, `.${PASEO_CONFIG_FILE_NAME}.${process.pid}.${randomUUID()}.tmp`);
      try {
        await writeFile(tempPath, content, { flag: "wx" });
        const savedRevision = revision(await stat(tempPath));
        // Save to the file in use; with neither present this creates vorteo.json. An existing
        // paseo.json is never renamed, and a vorteo.json that appeared since the read fails
        // the revision check below.
        const file = await locate(root, PASEO_CONFIG_FILE_NAMES);
        const { path: configPath, stats: currentStats } = file;
        if (currentStats) admit(currentStats, file.name);
        const currentRevision = currentStats ? revision(currentStats) : null;
        if (!paseoConfigRevisionsEqual(currentRevision, input.expectedRevision)) {
          return { ok: false, error: { code: "stale_project_config", currentRevision } };
        }
        // Serialized against daemon edits. External writers still have the existing
        // optimistic stat/rename race; revision tokens remain mtime + size.
        await rename(tempPath, configPath);
        this.snapshots.delete(root);
        return { ok: true, config: parsed.data, revision: savedRevision };
      } catch {
        return { ok: false, error: { code: "write_failed" } };
      } finally {
        await rm(tempPath, { force: true }).catch(() => undefined);
      }
    });
  }
}

const projectConfig = new ProjectConfigOwner();

export function resolveProjectConfigRoot(
  repoRoot: string,
  activeRoots: Set<string>,
): Promise<string | null> {
  return projectConfig.resolveRoot(repoRoot, activeRoots);
}

export async function readPaseoConfig(repoRoot: string): Promise<ReadPaseoConfigResult> {
  // Named without touching the disk: a failed read may mean the directory is not answering.
  let configPath = join(repoRoot, VORTEO_CONFIG_FILE_NAME);
  try {
    const snapshot = await projectConfig.read(repoRoot);
    configPath = snapshot.configPath;
    const runtime = snapshot.runtime;
    if (!runtime.ok) return runtime;
    const localFile = await locate(repoRoot, LOCAL_CONFIG_FILE_NAMES);
    if (!localFile.stats) return runtime;
    admit(localFile.stats, localFile.name);
    const local: unknown = JSON.parse(await readFile(localFile.path, "utf8"));
    if (!isRecord(local) || !isRecord(local.scripts)) return runtime;
    const scripts: Record<string, unknown> = { ...runtime.config?.scripts };
    for (const [name, override] of Object.entries(local.scripts)) {
      const committed = scripts[name];
      scripts[name] =
        isRecord(committed) && isRecord(override) ? { ...committed, ...override } : override;
    }
    return { ok: true, config: PaseoConfigSchema.parse({ ...runtime.config, scripts }) };
  } catch (error) {
    if (error instanceof ConfigFileError) {
      return { ok: false, configPath: error.configPath, error: error.original };
    }
    return { ok: false, configPath, error };
  }
}

export async function readPaseoConfigForEdit(
  repoRoot: string,
): Promise<ReadPaseoConfigForEditResult> {
  try {
    return (await projectConfig.read(repoRoot)).edit;
  } catch {
    return { ok: false, error: { code: "invalid_project_config" } };
  }
}

export function writePaseoConfigForEdit(
  input: WritePaseoConfigForEditInput,
): Promise<WritePaseoConfigForEditResult> {
  return projectConfig.write(input);
}

function paseoConfigRevisionsEqual(
  left: PaseoConfigRevision | null,
  right: PaseoConfigRevision | null,
): boolean {
  if (left === null || right === null) return left === right;
  return left.mtimeMs === right.mtimeMs && left.size === right.size;
}
