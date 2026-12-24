import { readdir } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import pLimit from "p-limit";

import type { StoredAgentRecord } from "../agent/agent-storage.js";
import { GRAPH_RUN_LABEL, GRAPH_TICKET_LABEL, ticketOfLabel } from "../runs/daemon/labels.js";
import { encodePlace } from "../runs/record/store.js";
import {
  examineWorktree,
  readRepository,
  readSurroundings,
  type Examined,
  type KeepReason,
  type RepositoryWorktrees,
  type SurroundingsInput,
} from "./examine.js";
import { createMeasure, listFileSizes, type DiskUse, type WorktreeSize } from "./sizes.js";
import { placeOfThread, readSavedThreads } from "./threads.js";

// What could be reclaimed on this machine, how big it is, and why the rest must stay. It changes
// no file, branch or record, takes no Git lock and does not fetch. Comparing commits can leave
// unused objects in Git's store, which Git clears by itself.

export interface WorktreeEntry extends WorktreeSize {
  path: string;
  repository: string;
  branch: string | null;
  /** Null when it could not be read. */
  clean: boolean | null;
  /** Null when only the quick comparison ran: it does not see commits that were picked one by one. */
  merged: boolean | null;
  lastUsedAt: string | null;
  threads: { id: string; title: string | null; listed: boolean; unfinished: boolean }[];
  /** Null: it could be removed now. */
  keptBecause: KeepReason | null;
}

export interface FileTotal {
  files: number;
  bytes: number;
}

export interface ThreadFiles {
  id: string;
  title: string | null;
  listed: boolean;
  conversationBytes: number;
  runOutputBytes: number;
}

export interface SavedFiles {
  conversations: Record<"listedThreads" | "archivedThreads" | "noThread", FileTotal>;
  runOutput: FileTotal;
  /** Threads with files of their own, biggest first. */
  threads: ThreadFiles[];
}

export interface StorageReport {
  madeAt: string;
  idleDays: number;
  /** The stop or the time limit came first: numbers are missing or too low. */
  stoppedEarly: boolean;
  worktrees: WorktreeEntry[];
  /** Worktrees the stop or the time limit came before. */
  notLookedAt: string[];
  /** Repositories that could not be read, so nothing in them is listed. */
  unreadableRepositories: string[];
  damagedThreadRecords: number;
  /** Only when sizes were asked for. */
  sizes: { worktreesMeasured: number; own: FileTotal; installed: FileTotal } | null;
  savedFiles: SavedFiles | null;
}

export interface StorageReportInput extends Pick<
  SurroundingsInput,
  "paseoHome" | "worktreesRoot" | "workspaces" | "foldersInUse"
> {
  /** One folder in each repository to look at. */
  projectRoots: readonly string[];
  idleDays: number;
  /** Also count files and add up sizes. This walks the disk, so only somebody who waits asks. */
  measure: boolean;
  /** Ends the work early; the report then holds what was done by that time. */
  stop: AbortSignal;
  now?: number;
  /** Where the providers' own folders are. */
  userHome?: string;
}

const DAY_MS = 24 * 60 * 60_000;
/** The disk is the limit, not the processor. */
const LOOKS_AT_ONCE = 4;
const WALKS_AT_ONCE = 2;

export async function readStorageReport(input: StorageReportInput): Promise<StorageReport> {
  const { stop, idleDays, now = Date.now() } = input;
  const saved = await readSavedThreads(join(input.paseoHome, "agents"));
  const surroundings = await readSurroundings({
    ...input,
    threads: saved.records.map(placeOfThread),
    damaged: saved.damaged,
  });
  const { repositories, unreadable } = await readRepositories(input.projectRoots);
  const all = repositories.flatMap((repository) =>
    repository.worktrees.map((worktree) => ({ repository, worktree })),
  );
  const worktrees: WorktreeEntry[] = [];
  const notLookedAt: string[] = [];
  const rules = { now, idleMs: idleDays * DAY_MS };
  await each(all, LOOKS_AT_ONCE, async ({ repository, worktree }) => {
    if (stop.aborted) {
      notLookedAt.push(worktree.path);
      return;
    }
    const examined = await examineWorktree(worktree, repository, surroundings, rules);
    worktrees.push(entryFor(examined, repository));
  });
  if (input.measure) {
    const measure = createMeasure(stop);
    const visible = worktrees.filter((entry) => entry.keptBecause !== "not-visible");
    await each(visible, WALKS_AT_ONCE, async (entry) => {
      Object.assign(entry, await measure(entry.path));
    });
  }
  const savedFiles = input.measure ? await readSavedFiles(input, saved.records) : null;
  return {
    madeAt: new Date(now).toISOString(),
    idleDays,
    stoppedEarly: stop.aborted,
    worktrees,
    notLookedAt,
    unreadableRepositories: unreadable,
    damagedThreadRecords: saved.damaged.length,
    sizes: input.measure ? totalSizes(worktrees) : null,
    savedFiles,
  };
}

async function each<T>(items: readonly T[], atOnce: number, work: (item: T) => Promise<void>) {
  const limit = pLimit(atOnce);
  await Promise.all(items.map((item) => limit(work, item)));
}

async function readRepositories(roots: readonly string[]) {
  const repositories = new Map<string, RepositoryWorktrees>();
  const unreadable: string[] = [];
  for (const root of roots) {
    const repository = await readRepository(root).catch(() => null);
    if (repository) repositories.set(repository.commonDir, repository);
    else unreadable.push(root);
  }
  return { repositories: [...repositories.values()], unreadable };
}

function entryFor({ facts, reason }: Examined, repository: RepositoryWorktrees): WorktreeEntry {
  const work = facts.work === "unreadable" ? null : facts.work;
  const changed = (work?.loss?.changedFiles.length ?? 0) > 0;
  return {
    path: facts.path,
    repository: repository.primary,
    branch: facts.branch,
    clean: work && (changed || !work.loss?.incomplete) ? !changed : null,
    merged: work?.merged ?? null,
    lastUsedAt: facts.lastUsedAt === null ? null : new Date(facts.lastUsedAt).toISOString(),
    threads: facts.threads.map(({ id, title, listed, unfinished }) => ({
      id,
      title,
      listed,
      unfinished,
    })),
    keptBecause: reason,
    own: null,
    installed: null,
  };
}

const nothing = (): FileTotal => ({ files: 0, bytes: 0 });

function add(total: FileTotal, use: DiskUse | null): void {
  total.files += use?.files ?? 0;
  total.bytes += use?.bytes ?? 0;
}

export function totalSizes(entries: readonly WorktreeEntry[]) {
  const total = { worktreesMeasured: 0, own: nothing(), installed: nothing() };
  for (const { own, installed } of entries) {
    if (own && installed) total.worktreesMeasured += 1;
    add(total.own, own);
    add(total.installed, installed);
  }
  return total;
}

const SESSION_ID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g;

async function readSavedFiles(
  { paseoHome, stop, userHome = homedir() }: StorageReportInput,
  records: readonly StoredAgentRecord[],
): Promise<SavedFiles> {
  const threads = records.map((record) => ({
    id: record.id,
    title: record.title ?? null,
    listed: !record.archivedAt,
    conversationBytes: 0,
    runOutputBytes: 0,
  }));
  const conversations = {
    listedThreads: nothing(),
    archivedThreads: nothing(),
    noThread: nothing(),
  };
  const bySession = new Map<string | undefined, ThreadFiles>();
  const byStep = new Map<string, ThreadFiles>();
  for (const [index, { persistence, labels }] of records.entries()) {
    if (persistence) bySession.set(persistence.sessionId, threads[index]);
    const ticket = ticketOfLabel(labels[GRAPH_TICKET_LABEL]);
    const run = labels[GRAPH_RUN_LABEL];
    if (ticket && run) {
      const step = join(run, "steps", encodePlace(ticket.place), String(ticket.attempt));
      byStep.set(step, threads[index]);
    }
  }
  for (const folder of await conversationFolders(paseoHome, userHome)) {
    for (const { path, bytes } of await listFileSizes(folder, stop)) {
      // A session's helpers keep their files in a folder named after it.
      const session = path.match(SESSION_ID)?.find((id) => bySession.has(id));
      const thread = bySession.get(session);
      if (thread) thread.conversationBytes += bytes;
      const owner = thread?.listed ? "listedThreads" : "archivedThreads";
      add(conversations[thread ? owner : "noThread"], { files: 1, bytes });
    }
  }
  const runOutput = nothing();
  for (const { path, bytes } of await listFileSizes(join(paseoHome, "runs"), stop)) {
    const step = path.split(/[\\/]/).slice(0, 4);
    if (step[1] !== "steps") continue;
    add(runOutput, { files: 1, bytes });
    const thread = byStep.get(join(...step));
    if (thread) thread.runOutputBytes += bytes;
  }
  const size = (thread: ThreadFiles) => thread.conversationBytes + thread.runOutputBytes;
  return {
    conversations,
    runOutput,
    threads: threads
      .filter((thread) => size(thread) > 0)
      .toSorted((left, right) => size(right) - size(left)),
  };
}

/** Claude and Codex keep a conversation per file, for each connected account and the user's own. */
async function conversationFolders(paseoHome: string, userHome: string): Promise<string[]> {
  const accounts = async (kind: string) => {
    const names = await readdir(join(paseoHome, kind)).catch(() => []);
    return names.map((name) => join(paseoHome, kind, name));
  };
  const claude = [...(await accounts("claude-accounts")), join(userHome, ".claude")];
  const codex = [...(await accounts("codex-accounts")), join(userHome, ".codex")];
  return [
    ...claude.map((account) => join(account, "projects")),
    ...codex.flatMap((account) => [join(account, "sessions"), join(account, "archived_sessions")]),
  ];
}
