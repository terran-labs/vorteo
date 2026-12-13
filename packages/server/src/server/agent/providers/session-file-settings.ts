import { constants } from "node:fs";
import { open, readdir } from "node:fs/promises";

import type { ConversationSettingsReading } from "../agent-sdk-types.js";

/**
 * Shared pieces for reading a native conversation's last model and reasoning level from the end
 * of its session file. Only those values are taken; no message content leaves the parsers, and
 * nothing here logs.
 */

// The newest turns sit at the end. Most files answer from the first window; a reply followed by
// very large tool output needs the second.
const TAIL_WINDOWS = [256 * 1024, 4 * 1024 * 1024];
// Model and level ids are short tokens. Anything else is not trusted as one.
export const MODEL_ID = /^[A-Za-z0-9][\w.:@/[\]-]{0,127}$/;
export const LEVEL_ID = /^[a-z][a-z0-9_-]{0,31}$/i;
// A missing, unreadable or wrong-kind path reads as unknown; anything else is a fault.
const EXPECTED_FILE_ERRORS = new Set([
  "ENOENT",
  "ENOTDIR",
  "EISDIR",
  "EACCES",
  "EPERM",
  "ELOOP",
  "ENAMETOOLONG",
]);

export interface SessionRecord {
  [key: string]: unknown;
}

interface Tail {
  lines: string[];
  whole: boolean;
}

export function isExpectedFileError(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    EXPECTED_FILE_ERRORS.has(String(error.code))
  );
}

export function asRecord(value: unknown): SessionRecord | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  return { ...value };
}

export function parseRecord(line: string): SessionRecord | null {
  try {
    return asRecord(JSON.parse(line));
  } catch {
    // A torn or foreign line says nothing about the settings.
    return null;
  }
}

export function sessionToken(value: unknown, pattern: RegExp): string | undefined {
  return typeof value === "string" && pattern.test(value) ? value : undefined;
}

/** The valid model ids among the candidates, in order, without repeats. */
export function modelIds(candidates: readonly unknown[]): string[] {
  const ids = candidates
    .map((value) => sessionToken(value, MODEL_ID))
    .filter((id) => id !== undefined);
  return [...new Set(ids)];
}

export function settingsReading(
  ids: string[],
  thinkingOptionId: string | undefined,
): ConversationSettingsReading | null {
  if (ids.length === 0 && !thinkingOptionId) return null;
  return {
    ...(ids.length > 0 ? { modelIds: ids } : {}),
    ...(thinkingOptionId ? { thinkingOptionId } : {}),
  };
}

/** Entries of a folder, or none when it is missing or unreadable. */
export async function folderNames(folder: string): Promise<string[]> {
  try {
    return await readdir(folder);
  } catch (error) {
    if (isExpectedFileError(error)) return [];
    throw error;
  }
}

/** The last `bytes` of a regular file as whole lines, or null when it cannot be read. */
async function tailLines(path: string, bytes: number): Promise<Tail | null> {
  let handle: Awaited<ReturnType<typeof open>>;
  try {
    // Non-blocking, so a FIFO at this path cannot hold the read; it is then refused as not a file.
    handle = await open(path, constants.O_RDONLY | constants.O_NONBLOCK);
  } catch (error) {
    if (isExpectedFileError(error)) return null;
    throw error;
  }
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) return null;
    const start = Math.max(0, stat.size - bytes);
    const buffer = Buffer.alloc(stat.size - start);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, start);
    // Only the bytes actually read: a file cut short since the size was taken ends earlier.
    const lines = buffer.subarray(0, bytesRead).toString("utf8").split("\n");
    // A window that starts mid-file starts mid-line.
    if (start > 0) lines.shift();
    return { lines: lines.filter((line) => line.trim().length > 0), whole: start === 0 };
  } finally {
    await handle.close();
  }
}

/** Reads from the end of the file, widening once when the first window names no model. */
export async function readSessionFileSettings(
  path: string,
  parse: (lines: readonly string[]) => ConversationSettingsReading | null,
): Promise<ConversationSettingsReading | null> {
  let latest: ConversationSettingsReading | null = null;
  for (const bytes of TAIL_WINDOWS) {
    const tail = await tailLines(path, bytes);
    if (!tail) return null;
    latest = parse(tail.lines);
    if (latest?.modelIds || tail.whole) return latest;
  }
  return latest;
}
