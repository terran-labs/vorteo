// Lists what could be reclaimed on this machine: every worktree with its state, its threads and
// the one reason it must stay. Removes and changes nothing.
// Usage: npx tsx --conditions=source packages/server/scripts/storage-report.ts
//          [--measure] [--minutes 10] [--idle-days 7] [--repo <dir>] [--home <dir>] [--json]
// --measure also counts files and adds up sizes, dependency folders apart, and the saved
// conversations. That walks the disk, so nothing runs it by itself. The time limit or Ctrl-C ends
// the work, and the report then holds what was done by that time.
// It reads saved records only. A running Host also knows open terminals, which this cannot see.
import { readFile } from "node:fs/promises";
import { constants, setPriority } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { z } from "zod";

import { resolvePaseoHome } from "../src/server/paseo-home.js";
import { readServerId } from "../src/server/server-id.js";
import {
  PersistedProjectRecordSchema,
  PersistedWorkspaceRecordSchema,
} from "../src/server/workspace-registry.js";
import { KEEP_REASON_TEXT, type KeepReason } from "../src/server/worktree-storage/examine.js";
import {
  readStorageReport,
  totalSizes,
  type FileTotal,
  type StorageReport,
  type WorktreeEntry,
} from "../src/server/worktree-storage/report.js";
import { unlessStopped } from "../src/utils/promise-timeout.js";

/** Time to print what there is. Node would wait forever for a file read that hangs, even to exit. */
const END_AFTER_STOP_MS = 5_000;

const { values } = parseArgs({
  options: {
    measure: { type: "boolean", default: false },
    minutes: { type: "string", default: "10" },
    "idle-days": { type: "string", default: "7" },
    repo: { type: "string", multiple: true },
    home: { type: "string" },
    json: { type: "boolean", default: false },
  },
});

function readNumber(name: "minutes" | "idle-days"): number {
  const value = Number(values[name]);
  if (!Number.isFinite(value) || value < 0) throw new Error(`--${name} must be a number`);
  return value;
}

async function readJson(path: string, signal: AbortSignal): Promise<unknown> {
  return JSON.parse(await unlessStopped(readFile(path, { encoding: "utf8", signal }), signal));
}

function amount({ bytes, files }: FileTotal): string {
  return `${(bytes / 1e9).toFixed(1)} GB in ${files.toLocaleString("en-US")} files`;
}

function sizes(entries: readonly WorktreeEntry[]): string {
  const total = totalSizes(entries);
  if (total.worktreesMeasured === 0) return "not measured";
  const partly =
    total.worktreesMeasured < entries.length ? ` (${total.worktreesMeasured} measured)` : "";
  return `${amount(total.own)}, and dependency folders of up to ${amount(total.installed)}${partly}`;
}

function describe(entry: WorktreeEntry): string {
  const listed = entry.threads.filter((thread) => thread.listed).length;
  const parts = [
    entry.lastUsedAt ? `last used ${entry.lastUsedAt.slice(0, 10)}` : "last use unknown",
    `${listed} listed and ${entry.threads.length - listed} archived threads`,
    ...(entry.own || entry.installed ? [sizes([entry])] : []),
  ];
  return `  ${entry.path} (${entry.branch ?? "no branch"}): ${parts.join(", ")}`;
}

function print(report: StorageReport): void {
  const free = report.worktrees.filter((entry) => entry.keptBecause === null);
  const kept = report.worktrees.filter((entry) => entry.keptBecause !== null);
  const size = (entries: readonly WorktreeEntry[]) => (report.sizes ? `, ${sizes(entries)}` : "");
  const lines = [
    `${report.worktrees.length} worktrees${size(report.worktrees)}.`,
    `Could be removed now, with ${report.idleDays} idle days: ${free.length}${size(free)}.`,
    ...free.map(describe),
    `Must stay: ${kept.length}${size(kept)}.`,
  ];
  const byReason = Map.groupBy(kept, (entry) => entry.keptBecause as KeepReason);
  for (const [reason, entries] of [...byReason].toSorted((a, b) => b[1].length - a[1].length)) {
    lines.push(`${KEEP_REASON_TEXT[reason]}: ${entries.length}${size(entries)}.`);
    lines.push(...entries.map(describe));
  }
  if (report.savedFiles) {
    const { conversations, runOutput } = report.savedFiles;
    lines.push(
      "Dependency folders are counted as if nothing shared their disk space. Vorteo clones them on macOS, so deleting one often gives back much less, and local Time Machine snapshots hold deleted files until they expire.",
      `Conversations of listed threads: ${amount(conversations.listedThreads)}.`,
      `Conversations of archived threads: ${amount(conversations.archivedThreads)}.`,
      `Conversations of no thread here: ${amount(conversations.noThread)}.`,
      `Saved step output of runs: ${amount(runOutput)}.`,
    );
  } else if (!values.measure) lines.push("Add --measure for sizes and file counts.");
  if (report.damagedThreadRecords > 0)
    lines.push(`Thread records that cannot be read: ${report.damagedThreadRecords}.`);
  if (report.stoppedEarly)
    lines.push(
      `Stopped early, so numbers are missing or too low. Not looked at: ${report.notLookedAt.length}.`,
      ...report.notLookedAt.map((path) => `  ${path}`),
    );
  for (const root of report.unreadableRepositories)
    lines.push(`Not looked at, because Git could not read it: ${root}`);
  console.log(lines.join("\n"));
}

async function main(): Promise<void> {
  // Whoever works on this machine goes first.
  setPriority(constants.priority.PRIORITY_LOW);
  const stopped = new AbortController();
  for (const signal of ["SIGINT", "SIGTERM"] as const) process.once(signal, () => stopped.abort());
  const stop = AbortSignal.any([
    stopped.signal,
    AbortSignal.timeout(readNumber("minutes") * 60_000),
  ]);
  stop.addEventListener("abort", () => {
    setTimeout(() => process.kill(process.pid, "SIGKILL"), END_AFTER_STOP_MS).unref();
  });
  // npm runs this in the package's folder; relative paths mean the caller's.
  const from = process.env.INIT_CWD ?? process.cwd();
  const paseoHome = values.home ? resolve(from, values.home) : resolvePaseoHome();
  const [projects, workspaces, hostId] = await Promise.all([
    readJson(join(paseoHome, "projects", "projects.json"), stop),
    readJson(join(paseoHome, "projects", "workspaces.json"), stop),
    unlessStopped(readServerId(paseoHome), stop),
  ]);
  const roots = z
    .array(PersistedProjectRecordSchema)
    .parse(projects)
    .filter((project) => project.kind === "git" && !project.archivedAt)
    .map((project) => project.rootPath);
  const report = await readStorageReport({
    paseoHome,
    hostId,
    projectRoots: values.repo?.map((repo) => resolve(from, repo)) ?? roots,
    workspaces: z.array(PersistedWorkspaceRecordSchema).parse(workspaces),
    foldersInUse: [],
    idleDays: readNumber("idle-days"),
    measure: values.measure,
    stop,
  });
  if (values.json) console.log(JSON.stringify(report, null, 2));
  else print(report);
}

// Not thrown, because Node would then exit at once and hang on a read that hangs.
await main().catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});
