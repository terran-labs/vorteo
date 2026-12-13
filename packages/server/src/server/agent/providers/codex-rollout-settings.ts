import { realpath } from "node:fs/promises";
import { basename, isAbsolute, join, relative, sep } from "node:path";

import type { ConversationSettingsReading } from "../agent-sdk-types.js";
import {
  LEVEL_ID,
  asRecord,
  folderNames,
  isExpectedFileError,
  modelIds,
  parseRecord,
  sessionToken,
  settingsReading,
} from "./session-file-settings.js";

const THREAD_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * The last turn's model and effort in a Codex rollout. Each turn starts with a turn context
 * naming its model and, when one was set, its effort. An older turn's effort is not reused.
 */
export function lastCodexTurnSettings(
  lines: readonly string[],
): ConversationSettingsReading | null {
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const entry = parseRecord(lines[index] ?? "");
    if (entry?.type !== "turn_context") continue;
    const payload = asRecord(entry.payload);
    return settingsReading(modelIds([payload?.model]), sessionToken(payload?.effort, LEVEL_ID));
  }
  return null;
}

async function existingPath(path: string): Promise<string | null> {
  try {
    return await realpath(path);
  } catch (error) {
    if (isExpectedFileError(error)) return null;
    throw error;
  }
}

function matchesRollout(name: string, threadId: string): boolean {
  return name.startsWith("rollout-") && name.endsWith(`-${threadId}.jsonl`);
}

async function validatedRollout(
  home: string,
  threadId: string,
  candidate: string,
): Promise<string | null> {
  if (!isAbsolute(candidate) || !matchesRollout(basename(candidate), threadId)) return null;
  const resolved = await existingPath(candidate);
  if (!resolved || !matchesRollout(basename(resolved), threadId)) return null;
  const withinHome = relative(home, resolved);
  if (isAbsolute(withinHome) || withinHome === ".." || withinHome.startsWith(`..${sep}`))
    return null;
  return resolved;
}

async function datedFolders(sessions: string): Promise<string[]> {
  const numbered = async (folder: string) =>
    (await folderNames(folder))
      .filter((name) => /^\d+$/.test(name))
      .map((name) => join(folder, name));
  const days: string[] = [];
  for (const year of await numbered(sessions)) {
    for (const month of await numbered(year)) days.push(...(await numbered(month)));
  }
  return days;
}

interface CodexRolloutLocation {
  home: string;
  threadId: string;
  reportedPath: string | null;
}

/** Prefer the identity-checked path from Codex. A directory search must find a unique rollout. */
export async function findCodexRollout(input: CodexRolloutLocation): Promise<string | null> {
  const { threadId, reportedPath } = input;
  if (!THREAD_ID.test(threadId)) return null;
  const home = await existingPath(input.home);
  if (!home) return null;
  if (reportedPath !== null) return validatedRollout(home, threadId, reportedPath);
  const days = await datedFolders(join(home, "sessions"));
  let match: string | null = null;
  for (const folder of [...days, join(home, "archived_sessions")]) {
    const names = (await folderNames(folder)).filter((name) => matchesRollout(name, threadId));
    for (const name of names) {
      const candidate = await validatedRollout(home, threadId, join(folder, name));
      if (!candidate) continue;
      if (match !== null && match !== candidate) return null;
      match = candidate;
    }
  }
  return match;
}
