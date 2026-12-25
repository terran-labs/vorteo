import type { AgentStreamEvent } from "./agent-sdk-types.js";

/** The longest result sentence the thread list carries. */
export const RESULT_SUMMARY_LIMIT = 200;

/** How long an open turn may go without a word from its provider before it counts as quiet. */
export const QUIET_TURN_AFTER_MS = 15 * 60_000;

/** A first sentence shorter than this is joined by the next one: "Done." alone says nothing. */
const RESULT_SUMMARY_MIN = 40;

/**
 * How much of a reply is read for its opening sentence. The cleaning patterns take time that
 * grows with the square of a line's length, and a reply can be one line of any size.
 */
const RESULT_SUMMARY_SOURCE_LIMIT = 4000;

/** Drops the half of a character, such as an emoji, that a cut by length can leave at the end. */
function withoutHalfCharacter(text: string): string {
  return text.replace(/[\uD800-\uDBFF]$/, "");
}

/** The opening sentence, or sentences while they stay under `RESULT_SUMMARY_MIN` characters. */
function openingSentences(text: string): string {
  const sentenceEnd = /(?:[.!?](?=["')\]]*(?:\s|$))|[。！？])["')\]」』]*/gu;
  for (let match = sentenceEnd.exec(text); match; match = sentenceEnd.exec(text)) {
    const head = text.slice(0, match.index + match[0].length);
    if (/(?:^|[\s(])(?:e\.g|i\.e|vs|cf)\.$/i.test(head)) continue;
    if (head.length >= RESULT_SUMMARY_MIN || head.length === text.length) return head;
  }
  return text;
}

/** One line of Markdown as the plain text a list row can show. */
function plainLine(line: string): string {
  return line
    .replace(/^\s*(?:>\s*)*(?:[-*+]\s+|\d+[.)]\s+)?(?:\[[ xX]\]\s+)?/, "")
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/<[^>\s][^>]*>/g, "")
    .replace(/(\*\*|__|~~|`)/g, "")
    .replace(/(^|\s)[*_](?=\S)/g, "$1")
    .replace(/(?<=\S)[*_](?=\s|$|[.,;:!?)])/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Whether a report describes a stop the thread has since left. `resetAt` is the thread's
 * `updatedAt` when it last moved on and `observedAt` is the `updatedAt` of the state the report
 * describes. Both come from the thread's own clock, which only moves forward. Nothing recorded
 * means the thread has not moved on since these facts existed.
 */
export function describesEarlierStop(resetAt: string | undefined, observedAt: string): boolean {
  if (!resetAt) return false;
  return !(Date.parse(observedAt) >= Date.parse(resetAt));
}

/** The first paragraph of prose, or the first heading without one, and the last line it uses. */
function openingText(lines: string[]): { text: string; lastLine: number } | undefined {
  let prose: { text: string; lastLine: number } | undefined;
  let heading: { text: string; lastLine: number } | undefined;
  for (const [index, raw] of lines.entries()) {
    const line = raw.trim();
    const startsItem = /^(?:[-*+]|\d+[.)])\s/.test(line);
    if (!line || (prose && startsItem)) {
      if (prose) break;
      continue;
    }
    if (/^(?:[-*_=]\s*){3,}$/.test(line) || line.startsWith("|")) continue;
    const text = plainLine(line.replace(/^#{1,6}\s+/, ""));
    if (!text) continue;
    if (line.startsWith("#")) {
      if (prose) break;
      heading ??= { text, lastLine: index };
      continue;
    }
    prose = { text: prose ? `${prose.text} ${text}` : text, lastLine: index };
  }
  return prose ?? heading;
}

/**
 * The opening sentence of a reply as plain text, at most `RESULT_SUMMARY_LIMIT` characters, or
 * undefined when the reply has no prose. Code blocks, headings, rules and tables are skipped; a
 * reply that is only a heading gives that heading. Only the first
 * `RESULT_SUMMARY_SOURCE_LIMIT` characters are read, so a reply whose prose starts later has none.
 */
export function summarizeResult(reply: string | null | undefined): string | undefined {
  if (!reply) return undefined;
  const lines = withoutHalfCharacter(reply.slice(0, RESULT_SUMMARY_SOURCE_LIMIT))
    .replace(/(```|~~~)[\s\S]*?(?:\1|$)/g, "\n")
    .split(/\r?\n/);
  const opening = openingText(lines);
  if (!opening) return undefined;
  const sentence = openingSentences(opening.text);
  // The reply goes on where reading stopped, so a sentence that runs up to there is not whole.
  const unfinished =
    reply.length > RESULT_SUMMARY_SOURCE_LIMIT &&
    opening.lastLine === lines.length - 1 &&
    sentence.length === opening.text.length;
  if (!unfinished && sentence.length <= RESULT_SUMMARY_LIMIT) return sentence;
  if (sentence.length < RESULT_SUMMARY_LIMIT) return `${sentence}…`;
  const cut = withoutHalfCharacter(sentence.slice(0, RESULT_SUMMARY_LIMIT - 1));
  const lastSpace = cut.lastIndexOf(" ");
  return `${(lastSpace > RESULT_SUMMARY_LIMIT / 2 ? cut.slice(0, lastSpace) : cut).trimEnd()}…`;
}

interface WatchedTurn {
  lastEventAt: number;
  /** Tool calls and compactions the provider has begun and not ended, by ID. */
  openWork: Set<string>;
}

/**
 * Watches the turns the Host started itself: when each provider last sent anything, and what it
 * has begun and not ended. A turn the provider opened on its own is not watched, because one
 * picked up after a Host restart may be inside a tool call this Host never saw begin.
 */
export class QuietTurns {
  private readonly turns = new Map<string, WatchedTurn>();

  open(agentId: string, at: number): void {
    this.turns.set(agentId, { lastEventAt: at, openWork: new Set() });
  }

  close(agentId: string): void {
    this.turns.delete(agentId);
  }

  watched(): string[] {
    return [...this.turns.keys()];
  }

  /** Any live provider event for a watched turn. */
  event(agentId: string, at: number, event: AgentStreamEvent): void {
    const turn = this.turns.get(agentId);
    if (!turn) return;
    turn.lastEventAt = at;
    if (event.type !== "timeline") return;
    const item = event.item;
    if (item.type === "tool_call") {
      if (item.status === "running") turn.openWork.add(`tool:${item.callId}`);
      else turn.openWork.delete(`tool:${item.callId}`);
    } else if (item.type === "compaction") {
      const key = `compaction:${item.compactionId ?? ""}`;
      if (item.status === "loading") turn.openWork.add(key);
      else turn.openWork.delete(key);
    }
  }

  /**
   * When the provider last sent anything, if the watched turn has since been silent for
   * `QUIET_TURN_AFTER_MS` with no tool call or compaction open. Null otherwise.
   */
  quietSince(agentId: string, now: number): number | null {
    const turn = this.turns.get(agentId);
    if (!turn || turn.openWork.size > 0 || now - turn.lastEventAt < QUIET_TURN_AFTER_MS) {
      return null;
    }
    return turn.lastEventAt;
  }
}
