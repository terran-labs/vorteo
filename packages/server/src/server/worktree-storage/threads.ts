import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { workerHold } from "@getpaseo/protocol/worker-finish";

import { unlessStopped } from "../../utils/promise-timeout.js";
import { parseStoredAgentRecord, type StoredAgentRecord } from "../agent/agent-storage.js";
import { pendingCodexAsyncQuestions } from "../agent/providers/codex/async-questions.js";

export interface ThreadPlace {
  id: string;
  title: string | null;
  cwd: string;
  workspaceId?: string;
  /** Not archived. */
  listed: boolean;
  /** Listed, and it works, failed or waits for somebody, by the rule Clear finished uses. */
  unfinished: boolean;
  factory: boolean;
  /** Its last activity, or when it was archived. Null when the record's time cannot be read. */
  lastUsedAt: number | null;
}

/** A thread record nobody can read, and what still says where its thread worked. */
export interface DamagedRecord {
  cwd: string | null;
  /** The storage folder, named after the thread's directory. */
  folder: string | null;
}

export function placeOfThread(record: StoredAgentRecord): ThreadPlace {
  const listed = !record.archivedAt;
  const lastUsedAt = Math.max(
    Date.parse(record.lastActivityAt ?? record.updatedAt),
    Date.parse(record.archivedAt ?? record.updatedAt),
  );
  return {
    id: record.id,
    title: record.title ?? null,
    cwd: record.cwd,
    workspaceId: record.workspaceId,
    listed,
    unfinished: listed && holdOnRecord(record) !== null,
    factory:
      record.factoryRunnerProjectId !== undefined ||
      Object.keys(record.labels).some((label) => label.startsWith("vorteo.factory")),
    lastUsedAt: Number.isNaN(lastUsedAt) ? null : lastUsedAt,
  };
}

function holdOnRecord(record: StoredAgentRecord) {
  return workerHold({
    status: record.lastStatus,
    turnOpen: false,
    lastError: record.lastError,
    pendingPermissionCount: pendingCodexAsyncQuestions(record.persistence).length,
    questions: record.questions,
    tasks: record.tasks,
    usageLimitHold: record.config?.usageLimitHold,
    quotaPausedAt: record.config?.quotaPausedAt,
  });
}

export interface SavedThreads {
  records: StoredAgentRecord[];
  damaged: DamagedRecord[];
}

/**
 * Reads every saved thread record from disk, and names the ones that cannot be read. The daemon's
 * own storage leaves those out, so whoever deletes folders has to ask here.
 */
export async function readSavedThreads(
  agentsFolder: string,
  stop?: AbortSignal,
): Promise<SavedThreads> {
  const saved: SavedThreads = { records: [], damaged: [] };
  const entries = await unlessStopped(readdir(agentsFolder, { withFileTypes: true }), stop);
  for (const entry of entries) {
    if (entry.isDirectory()) {
      await readFolder(join(agentsFolder, entry.name), entry.name, saved, stop);
    } else if (entry.name.endsWith(".json")) {
      await readRecord(join(agentsFolder, entry.name), null, saved, stop);
    }
  }
  return saved;
}

async function readFolder(
  path: string,
  folder: string,
  saved: SavedThreads,
  stop: AbortSignal | undefined,
): Promise<void> {
  const names = await unlessStopped(readdir(path), stop).catch(() => null);
  stop?.throwIfAborted();
  if (names === null) saved.damaged.push({ cwd: null, folder });
  for (const name of names ?? []) {
    if (name.endsWith(".json")) await readRecord(join(path, name), folder, saved, stop);
  }
}

async function readRecord(
  path: string,
  folder: string | null,
  saved: SavedThreads,
  stop: AbortSignal | undefined,
): Promise<void> {
  let value: unknown;
  try {
    const text = readFile(path, { encoding: "utf8", signal: stop });
    value = JSON.parse(await unlessStopped(text, stop));
    saved.records.push(parseStoredAgentRecord(value));
  } catch (error) {
    // A record the stop came before is not damaged.
    stop?.throwIfAborted();
    // A thread deleted since the folder was listed is gone, not damaged.
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return;
    saved.damaged.push({ cwd: cwdOf(value), folder });
  }
}

function cwdOf(value: unknown): string | null {
  if (typeof value !== "object" || value === null || !("cwd" in value)) return null;
  return typeof value.cwd === "string" ? value.cwd : null;
}
