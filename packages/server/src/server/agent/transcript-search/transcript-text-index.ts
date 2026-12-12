import { open, stat } from "node:fs/promises";
import type { AgentHistoryMessageMatch, AgentSnapshotPayload } from "@getpaseo/protocol/messages";
import { tokenizeQuery } from "@getpaseo/protocol/search/text-match";

/** One message's searchable text, as read from a provider transcript. */
export interface TranscriptSegmentRecord {
  role: "user" | "assistant";
  timestamp?: string;
  text: string;
}

/**
 * The append-only file a provider writes a session's messages to, plus the parser for its
 * line format. Each provider family supplies its own; a provider that keeps no readable
 * transcript supplies none and its sessions are reported as unsearchable rather than empty.
 */
export interface TranscriptFile {
  path: string;
  /** Extracts one message from a transcript line, or null for lines carrying no message text. */
  parseLine(line: string): TranscriptSegmentRecord | null;
}

export type TranscriptFileResolver = (
  agent: AgentSnapshotPayload,
) => Promise<TranscriptFile | null>;

export type TranscriptMatchResult =
  | { status: "match"; match: AgentHistoryMessageMatch }
  /** All of the session's text was searched and holds no match. */
  | { status: "none" }
  /** Part of the session's text was searched and holds no match; older messages were dropped. */
  | { status: "partial" }
  /** No text could be searched: unsupported provider, or an unreadable transcript. */
  | { status: "unavailable" };

export interface TranscriptTextIndexOptions {
  resolve: TranscriptFileResolver;
  /** Extracted text kept per session. Beyond it the oldest messages are dropped. */
  maxSessionTextBytes?: number;
  /** Extracted text kept across all sessions. Beyond it whole sessions are evicted. */
  maxTotalTextBytes?: number;
  /** Bytes read in one refresh. More than this behind, and the file is read from its end. */
  maxReadBytes?: number;
  /** How long a session's read position is trusted before the file is stat'ed again. */
  staleCheckIntervalMs?: number;
  now?: () => number;
  onError?: (error: unknown, context: { agentId: string; path?: string }) => void;
}

// Count both UTF-16 strings and reserve space for the preview offsets and timestamps.
const MAX_CACHE_ENTRIES = 1024;
const DEFAULT_MAX_SESSION_TEXT_BYTES = 256 * 1024;
const DEFAULT_MAX_TOTAL_TEXT_BYTES = 64 * 1024 * 1024;
const DEFAULT_MAX_READ_BYTES = 1024 * 1024;
const DEFAULT_STALE_CHECK_INTERVAL_MS = 2_000;
/** Characters of context kept on each side of a match in the preview. */
const PREVIEW_RADIUS = 90;
const SEGMENT_SEPARATOR = "\n";

interface SegmentSpan {
  role: "user" | "assistant";
  timestamp?: string;
  start: number;
  end: number;
}

interface IndexedSession {
  kind: "indexed";
  file: TranscriptFile;
  /** The provider session this file was resolved for. A new one means a different file. */
  identity: string;
  /** Bytes of the source file already consumed. */
  offset: number;
  haystack: string;
  haystackLower: string;
  segments: SegmentSpan[];
  /** Oldest messages were dropped, so a match may exist outside what is held. */
  truncated: boolean;
  checkedAtMs: number;
  usedAtMs: number;
}

interface UnavailableSession {
  kind: "unavailable";
  identity: string;
  checkedAtMs: number;
}

type CacheEntry = IndexedSession | UnavailableSession;

/**
 * Searchable message text for agent sessions, read from the providers' own transcript files.
 *
 * The index reads complete lines incrementally and keeps no extra copy on disk.
 *
 * Matching is deliberately literal: every query token must appear as a run of characters in the
 * session's text. Name search is typo-tolerant because a title is recalled from memory, but
 * fuzzy or subsequence matching across megabytes of transcript matches nearly everything.
 */
export class TranscriptTextIndex {
  private readonly entries = new Map<string, CacheEntry>();
  private readonly resolve: TranscriptFileResolver;
  private readonly maxSessionTextBytes: number;
  private readonly maxTotalTextBytes: number;
  private readonly maxReadBytes: number;
  private readonly staleCheckIntervalMs: number;
  private readonly now: () => number;
  private readonly onError?: (error: unknown, context: { agentId: string; path?: string }) => void;
  private totalTextBytes = 0;
  /** In-flight refreshes, so concurrent matches on one session read the file once. */
  private readonly inFlight = new Map<string, Promise<CacheEntry>>();

  constructor(options: TranscriptTextIndexOptions) {
    this.resolve = options.resolve;
    this.maxSessionTextBytes = options.maxSessionTextBytes ?? DEFAULT_MAX_SESSION_TEXT_BYTES;
    this.maxTotalTextBytes = options.maxTotalTextBytes ?? DEFAULT_MAX_TOTAL_TEXT_BYTES;
    this.maxReadBytes = options.maxReadBytes ?? DEFAULT_MAX_READ_BYTES;
    this.staleCheckIntervalMs = options.staleCheckIntervalMs ?? DEFAULT_STALE_CHECK_INTERVAL_MS;
    this.now = options.now ?? Date.now;
    this.onError = options.onError;
  }

  /** The best match for `query` in this session's message text. */
  async match(agent: AgentSnapshotPayload, query: string): Promise<TranscriptMatchResult> {
    const tokens = tokenizeQuery(query);
    if (tokens.length === 0) return { status: "none" };
    const entry = await this.load(agent);
    if (entry.kind === "unavailable") return { status: "unavailable" };
    entry.usedAtMs = this.now();
    return findMatch(entry, tokens);
  }

  /** Drops a session's text, for an agent that no longer exists. */
  forget(agentId: string): void {
    const entry = this.entries.get(agentId);
    if (entry?.kind === "indexed") this.totalTextBytes -= textBytes(entry);
    this.entries.delete(agentId);
  }

  clear(): void {
    this.entries.clear();
    this.totalTextBytes = 0;
  }

  private identity(agent: AgentSnapshotPayload): string {
    return JSON.stringify([
      agent.persistence?.provider ?? agent.provider,
      agent.persistence?.sessionId,
      agent.cwd,
    ]);
  }

  private async load(agent: AgentSnapshotPayload): Promise<CacheEntry> {
    const pending = this.inFlight.get(agent.id);
    if (pending) {
      const entry = await pending;
      return entry.identity === this.identity(agent) ? entry : this.load(agent);
    }
    const existing = this.entries.get(agent.id);
    if (
      existing?.identity === this.identity(agent) &&
      this.now() - existing.checkedAtMs < this.staleCheckIntervalMs
    )
      return existing;
    const refresh = this.refresh(agent, existing).finally(() => {
      this.inFlight.delete(agent.id);
    });
    this.inFlight.set(agent.id, refresh);
    return refresh;
  }

  private async refresh(
    agent: AgentSnapshotPayload,
    existing: CacheEntry | undefined,
  ): Promise<CacheEntry> {
    const checkedAtMs = this.now();
    const identity = this.identity(agent);
    let session = existing?.kind === "indexed" ? existing : undefined;
    // A rewind, a fork or a provider that renumbers mid-stream gives the agent a new session,
    // written to a different file. Keeping the old path would leave everything said since then
    // permanently unsearchable.
    if (session && session.identity !== identity) {
      this.forget(agent.id);
      session = undefined;
    }
    try {
      const file = session?.file ?? (await this.resolve(agent));
      if (!file) return this.storeUnavailable(agent.id, identity, checkedAtMs);

      const stats = await stat(file.path);
      if (!stats.isFile()) return this.storeUnavailable(agent.id, identity, checkedAtMs);

      // A shorter file is a different file: the provider rotated or rewrote it, so the read
      // position no longer means anything and the session is indexed from scratch.
      if (session && stats.size < session.offset) {
        this.forget(agent.id);
        session = undefined;
      }

      if (!session) {
        session = this.createSession(file, identity, checkedAtMs);
        this.cache(agent.id, session);
      }
      session.checkedAtMs = checkedAtMs;
      session.usedAtMs = checkedAtMs;

      if (stats.size > session.offset) {
        await this.consume(agent.id, session, stats.size);
      }
      return session;
    } catch (error) {
      this.onError?.(error, { agentId: agent.id, path: session?.file.path });
      // An unreadable transcript is reported as unsearchable, never as "no match".
      return this.storeUnavailable(agent.id, identity, checkedAtMs);
    }
  }

  private createSession(
    file: TranscriptFile,
    identity: string,
    checkedAtMs: number,
  ): IndexedSession {
    return {
      kind: "indexed",
      file,
      identity,
      offset: 0,
      haystack: "",
      haystackLower: "",
      segments: [],
      truncated: false,
      checkedAtMs,
      usedAtMs: checkedAtMs,
    };
  }

  private cache(agentId: string, entry: CacheEntry): void {
    if (this.entries.size >= MAX_CACHE_ENTRIES) {
      const oldest = this.entries.keys().next().value;
      if (oldest !== undefined) this.forget(oldest);
    }
    this.entries.set(agentId, entry);
  }

  private storeUnavailable(
    agentId: string,
    identity: string,
    checkedAtMs: number,
  ): UnavailableSession {
    this.forget(agentId);
    const entry: UnavailableSession = { kind: "unavailable", identity, checkedAtMs };
    this.cache(agentId, entry);
    return entry;
  }

  /** Reads what was appended since the last refresh and indexes the messages it holds. */
  private async consume(agentId: string, session: IndexedSession, size: number): Promise<void> {
    // Advance only past complete JSON lines. A partial UTF-8 sequence stays on disk
    // and is read again on the next refresh, even for a very long unfinished line.
    const start = Math.max(session.offset, size - this.maxReadBytes);
    const handle = await open(session.file.path, "r");
    try {
      const buffer = Buffer.allocUnsafe(size - start);
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, start);
      const bytes = buffer.subarray(0, bytesRead);
      const end = bytes.lastIndexOf(10) + 1;
      let first = 0;
      if (start > session.offset) {
        session.truncated = true;
        first = bytes.indexOf(10) + 1;
      }
      if (!end) return;
      session.offset = start + end;
      this.append(agentId, session, bytes.toString("utf8", first, end).split("\n"));
    } finally {
      await handle.close();
    }
  }

  private append(agentId: string, session: IndexedSession, lines: string[]): void {
    const before = textBytes(session);
    const counted = this.entries.get(agentId) === session;
    for (const line of lines) {
      if (!line) continue;
      let record: TranscriptSegmentRecord | null;
      try {
        record = session.file.parseLine(line);
      } catch (error) {
        this.onError?.(error, { agentId, path: session.file.path });
        continue;
      }
      if (!record?.text) continue;
      const start = session.haystack.length === 0 ? 0 : session.haystack.length + 1;
      const text = session.haystack.length === 0 ? record.text : SEGMENT_SEPARATOR + record.text;
      session.haystack += text;
      session.haystackLower += foldCase(text);
      session.segments.push({
        role: record.role,
        ...(record.timestamp ? { timestamp: record.timestamp } : {}),
        start,
        end: start + record.text.length,
      });
    }
    this.trimSession(session);
    // An eviction or a replaced transcript can drop this session from the map while its read is
    // still in flight. Its bytes were already subtracted, so adding this delta would leave the
    // budget permanently overstated and evict healthy sessions on every later append.
    if (!counted) return;
    this.totalTextBytes += textBytes(session) - before;
    this.evictOverBudget(agentId);
  }

  /** Keeps the most recent text within the per-session cap. */
  private trimSession(session: IndexedSession): void {
    const excess = session.haystack.length - Math.floor(this.maxSessionTextBytes / 2);
    if (excess <= 0) return;
    // Cut at the first message that survives whole, so a preview never starts mid-message.
    const keepFrom = session.segments.find((segment) => segment.start >= excess)?.start;
    if (keepFrom === undefined) {
      // One message is larger than the whole cap: keep its tail and nothing else.
      const last = session.segments[session.segments.length - 1];
      const cut = excess;
      session.haystack = session.haystack.slice(cut);
      session.haystackLower = session.haystackLower.slice(cut);
      session.segments = last ? [{ ...last, start: 0, end: session.haystack.length }] : [];
      session.truncated = true;
      return;
    }
    session.haystack = session.haystack.slice(keepFrom);
    session.haystackLower = session.haystackLower.slice(keepFrom);
    const kept: SegmentSpan[] = [];
    for (const segment of session.segments) {
      if (segment.start < keepFrom) continue;
      kept.push(shiftSegment(segment, keepFrom));
    }
    session.segments = kept;
    session.truncated = true;
  }

  /** Evicts least recently matched sessions until the shared budget is met. */
  private evictOverBudget(keepAgentId: string): void {
    if (this.totalTextBytes <= this.maxTotalTextBytes) return;
    const indexed = [...this.entries]
      .flatMap(([agentId, entry]) =>
        entry.kind === "indexed" && agentId !== keepAgentId ? [{ agentId, entry }] : [],
      )
      .sort((left, right) => left.entry.usedAtMs - right.entry.usedAtMs);
    for (const { agentId } of indexed) {
      if (this.totalTextBytes <= this.maxTotalTextBytes) return;
      this.forget(agentId);
    }
    if (this.totalTextBytes > this.maxTotalTextBytes) this.forget(keepAgentId);
  }
}

/**
 * Lowercase without changing length, so an offset found in the folded text is the same offset in
 * the original. A few characters lowercase into more units than they occupy — `"\u0130"` becomes
 * two — and letting that through would shift every later message's offsets, pointing previews at
 * the wrong text. Those characters are left as they are instead.
 */
function foldCase(value: string): string {
  const lower = value.toLowerCase();
  if (lower.length === value.length) return lower;
  let folded = "";
  for (const character of value) {
    const lowered = character.toLowerCase();
    folded += lowered.length === character.length ? lowered : character;
  }
  return folded;
}

function shiftSegment(segment: SegmentSpan, by: number): SegmentSpan {
  return {
    role: segment.role,
    ...(segment.timestamp ? { timestamp: segment.timestamp } : {}),
    start: segment.start - by,
    end: segment.end - by,
  };
}

function textBytes(session: IndexedSession): number {
  return (
    2 * (session.haystack.length + session.haystackLower.length) +
    session.segments.reduce((sum, segment) => sum + 64 + 2 * (segment.timestamp?.length ?? 0), 0)
  );
}

/**
 * Every token has to appear somewhere in the session, not all in one message: people recall a
 * conversation by terms that were minutes apart. The preview anchors on the first token's first
 * occurrence, so the excerpt shows the term the user most likely typed first.
 */
function findMatch(session: IndexedSession, tokens: string[]): TranscriptMatchResult {
  const missed: TranscriptMatchResult = { status: session.truncated ? "partial" : "none" };
  let anchor = -1;
  for (const token of tokens) {
    const found = session.haystackLower.indexOf(token);
    if (found === -1) return missed;
    if (anchor === -1) anchor = found;
  }
  const segment = anchor === -1 ? null : segmentAt(session.segments, anchor);
  if (!segment) return missed;
  return {
    status: "match",
    match: {
      role: segment.role,
      ...(segment.timestamp ? { timestamp: segment.timestamp } : {}),
      preview: buildPreview(session.haystack, segment, anchor),
    },
  };
}

/** The message holding `offset`, found by binary search over the message spans. */
function segmentAt(segments: SegmentSpan[], offset: number): SegmentSpan | null {
  let low = 0;
  let high = segments.length - 1;
  while (low <= high) {
    const mid = (low + high) >> 1;
    const segment = segments[mid];
    if (offset < segment.start) {
      high = mid - 1;
    } else if (offset >= segment.end) {
      low = mid + 1;
    } else {
      return segment;
    }
  }
  return null;
}

function buildPreview(haystack: string, segment: SegmentSpan, anchor: number): string {
  const start = Math.max(segment.start, anchor - PREVIEW_RADIUS);
  const end = Math.min(segment.end, anchor + PREVIEW_RADIUS);
  const excerpt = haystack.slice(start, end).replace(/\s+/g, " ").trim();
  return `${start > segment.start ? "…" : ""}${excerpt}${end < segment.end ? "…" : ""}`;
}
