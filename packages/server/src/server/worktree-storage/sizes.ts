import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { lstat, readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { createInterface } from "node:readline";

import { unlessStopped } from "../../utils/promise-timeout.js";

/** npm's own record of exactly what it installed, so equal files mean equal installs. */
const INSTALL_RECORD = join("node_modules", ".package-lock.json");

export interface DiskUse {
  bytes: number;
  /** Files, folders and links: what a backup tool has to look at. */
  files: number;
}

export interface WorktreeSize {
  /** Everything outside `node_modules`. Null: not measured. */
  own: DiskUse | null;
  /**
   * The `node_modules` folders, measured once for each distinct install. The size is an upper
   * bound: Vorteo clones installs on macOS, and clones share their disk blocks. The number of
   * files is not shared; every clone has them all.
   */
  installed: DiskUse | null;
}

/**
 * Measures worktrees with `du`, one walk for size and count together. An install has over 100,000
 * files, so worktrees with the same one share a single walk. Stopping ends the walk under way.
 */
export function createMeasure(stop: AbortSignal) {
  const installs = new Map<string, Promise<DiskUse | null>>();

  async function installed(worktree: string): Promise<DiskUse | null> {
    if (stop.aborted) return null;
    const folders = [join(worktree, "node_modules")];
    const file = readFile(join(worktree, INSTALL_RECORD), { encoding: "utf8", signal: stop });
    const record = await unlessStopped(file, stop).catch(() => null);
    if (record === null) return diskUse(folders, stop);
    folders.push(...nestedInstalls(record).map((folder) => join(worktree, folder)));
    const key = createHash("sha256").update(record).digest("hex");
    const known = installs.get(key) ?? diskUse(folders, stop);
    installs.set(key, known);
    return known;
  }

  return async (worktree: string): Promise<WorktreeSize> => ({
    own: await diskUse([worktree], stop, "node_modules"),
    installed: await installed(worktree),
  });
}

/** Workspaces keep some packages in a `node_modules` of their own. */
function nestedInstalls(record: string): string[] {
  try {
    const { packages = {} } = JSON.parse(record) as { packages?: Record<string, unknown> };
    const folders = Object.keys(packages).flatMap((name) => {
      const end = name.indexOf("/node_modules/");
      return end > 0 && !name.startsWith("node_modules/")
        ? [name.slice(0, end + "/node_modules".length)]
        : [];
    });
    return [...new Set(folders)];
  } catch {
    return [];
  }
}

/** Null when it was stopped or a folder in there could not be read. */
async function diskUse(
  folders: string[],
  stop: AbortSignal,
  without?: string,
): Promise<DiskUse | null> {
  if (process.platform === "win32" || stop.aborted) return null;
  const present: string[] = [];
  for (const folder of folders) if (await lstat(folder).catch(() => null)) present.push(folder);
  if (present.length === 0) return { bytes: 0, files: 0 };
  const skipped = process.platform === "darwin" ? ["-I", without] : [`--exclude=${without}`];
  const args = ["-ak", ...(without ? skipped : []), ...present] as string[];
  const child = spawn("du", args, { stdio: ["ignore", "pipe", "ignore"], signal: stop });
  const succeeded = once(child, "close").then(
    ([code]) => code === 0,
    () => false,
  );
  const roots = new Set(present);
  const use = { bytes: 0, files: 0 };
  // One line for each entry, "<kilobytes>\t<path>"; the line of a folder adds up what is in it.
  for await (const line of createInterface({ input: child.stdout, signal: stop })) {
    use.files += 1;
    if (roots.has(line.slice(line.indexOf("\t") + 1))) {
      use.bytes += Number.parseInt(line, 10) * 1024;
    }
  }
  return (await succeeded) ? use : null;
}

export interface FileSize {
  /** Relative to the folder it was found in. */
  path: string;
  bytes: number;
}

/** Every file below a folder with its size. A folder that is not there has none. */
export async function listFileSizes(folder: string, stop: AbortSignal): Promise<FileSize[]> {
  const files: FileSize[] = [];
  const pending = [""];
  for (let current = pending.pop(); current !== undefined; current = pending.pop()) {
    if (stop.aborted) break;
    const entries = await readdir(join(folder, current), { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      if (stop.aborted) break;
      const path = join(current, entry.name);
      if (entry.isDirectory()) pending.push(path);
      else if (entry.isFile()) {
        const stats = await lstat(join(folder, path)).catch(() => null);
        if (stats) files.push({ path, bytes: stats.size });
      }
    }
  }
  return files;
}
