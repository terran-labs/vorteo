import type { AgentSnapshotPayload } from "@getpaseo/protocol/messages";
import { isPrivateAcceptanceNativeSession } from "../private-acceptance-workspace.js";
import { claudeTranscriptPath } from "../providers/claude/project-dir.js";
import type { TranscriptFile, TranscriptSegmentRecord } from "./transcript-text-index.js";

/** The provider family whose transcripts this source can read. */
export const CLAUDE_PROVIDER_FAMILY = "claude";

/**
 * Claude Code's transcript for a session, as `~/.claude/projects/<dir>/<sessionId>.jsonl`.
 *
 * Returns null when this agent keeps no such file: another provider family, a session that
 * never got a provider session id, or a session whose transcript was launched against a
 * different `CLAUDE_CONFIG_DIR` than this daemon's. Callers report those as unsearchable.
 */
export async function resolveClaudeTranscriptFile(
  agent: AgentSnapshotPayload,
  options?: { configDir?: string },
): Promise<TranscriptFile | null> {
  const sessionId = agent.persistence?.sessionId;
  if (!sessionId || !/^[a-zA-Z0-9_-]+$/.test(sessionId)) return null;
  if (await isPrivateAcceptanceNativeSession("claude", sessionId)) return null;
  const path = await claudeTranscriptPath({
    cwd: agent.cwd,
    sessionId,
    ...(options?.configDir ? { configDir: options.configDir } : {}),
  });
  return { path, parseLine: parseClaudeTranscriptLine };
}

interface ClaudeTranscriptEntry {
  type?: unknown;
  timestamp?: unknown;
  message?: { role?: unknown; content?: unknown } | null;
}

/**
 * Pulls the conversation text out of one transcript line.
 *
 * Only what a person wrote or read is indexed: prompts and assistant prose. Tool calls, tool
 * results and thinking blocks are skipped, because a search for "package.json" should find the
 * conversation that discussed it rather than every session that happened to read the file.
 */
export function parseClaudeTranscriptLine(line: string): TranscriptSegmentRecord | null {
  // Transcripts interleave bookkeeping records with messages; most lines are not ours.
  if (!line.startsWith("{")) return null;
  let entry: ClaudeTranscriptEntry;
  try {
    entry = JSON.parse(line) as ClaudeTranscriptEntry;
  } catch {
    return null;
  }
  const role = entry.type === "user" || entry.type === "assistant" ? entry.type : null;
  if (!role) return null;
  const text = extractText(entry.message?.content);
  if (!text) return null;
  return {
    role,
    ...(typeof entry.timestamp === "string" ? { timestamp: entry.timestamp } : {}),
    text,
  };
}

function extractText(content: unknown): string {
  if (typeof content === "string") return content.trim();
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const block of content) {
    if (!block || typeof block !== "object") continue;
    const candidate = block as { type?: unknown; text?: unknown };
    if (candidate.type !== "text" || typeof candidate.text !== "string") continue;
    const text = candidate.text.trim();
    if (text) parts.push(text);
  }
  return parts.join("\n");
}
