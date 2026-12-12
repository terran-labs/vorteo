/** One line of the instructions as they would read after a change, removed lines included. */
export interface InstructionReviewLine {
  kind: "added" | "removed" | "same";
  text: string;
}

const MAX_CELLS = 4_000_000;

/**
 * Every line of both texts in document order, each marked as kept, added or removed. Owners
 * read one document instead of comparing two, and a deleted line in a long prompt is not
 * missed. Empty instructions have no lines.
 */
export function reviewInstructionLines(current: string, proposed: string): InstructionReviewLine[] {
  let before = current === "" ? [] : current.split("\n");
  let after = proposed === "" ? [] : proposed.split("\n");
  const same = (text: string) => ({ kind: "same" as const, text });
  // Most edits are local: align only the differing middle so long prompts stay readable.
  let start = 0;
  while (start < before.length && start < after.length && before[start] === after[start]) start++;
  let end = 0;
  while (
    end < before.length - start &&
    end < after.length - start &&
    before[before.length - 1 - end] === after[after.length - 1 - end]
  )
    end++;
  const head = before.slice(0, start).map(same);
  const tail = before.slice(before.length - end).map(same);
  before = before.slice(start, before.length - end);
  after = after.slice(start, after.length - end);
  if (before.length * after.length > MAX_CELLS) {
    // Too large for a line alignment: show everything as replaced rather than guess.
    return [
      ...head,
      ...before.map((text) => ({ kind: "removed" as const, text })),
      ...after.map((text) => ({ kind: "added" as const, text })),
      ...tail,
    ];
  }
  // Longest common subsequence over lines, filled from the end.
  const width = after.length + 1;
  const lengths = new Uint32Array((before.length + 1) * width);
  for (let i = before.length - 1; i >= 0; i--)
    for (let j = after.length - 1; j >= 0; j--)
      lengths[i * width + j] =
        before[i] === after[j]
          ? lengths[(i + 1) * width + j + 1] + 1
          : Math.max(lengths[(i + 1) * width + j], lengths[i * width + j + 1]);
  const lines: InstructionReviewLine[] = [...head];
  let i = 0;
  let j = 0;
  while (i < before.length && j < after.length) {
    if (before[i] === after[j]) {
      lines.push(same(before[i]));
      i++;
      j++;
    } else if (lengths[(i + 1) * width + j] >= lengths[i * width + j + 1]) {
      lines.push({ kind: "removed", text: before[i++] });
    } else {
      lines.push({ kind: "added", text: after[j++] });
    }
  }
  while (i < before.length) lines.push({ kind: "removed", text: before[i++] });
  while (j < after.length) lines.push({ kind: "added", text: after[j++] });
  lines.push(...tail);
  return lines;
}

/**
 * Characters that draw nothing, reorder what is drawn or break a line unseen: format characters
 * (zero-width, bidi controls, Unicode tags), default-ignorable characters such as combining
 * grapheme joiners, private-use characters, Unicode line and paragraph
 * separators, and control characters other than newline, carriage return and tab. The
 * coordinator refuses most of them in proposed text and reasons; the review still names any it
 * is given, so the owner never approves text that reads differently from what it is.
 */
const HIDDEN_CHARACTER =
  /[\p{Cf}\p{Default_Ignorable_Code_Point}\p{Co}\p{Zl}\p{Zp}]|(?![\n\r\t])\p{Cc}/gu;
/** A name is one line, so every control character in it counts, line breaks included. */
const HIDDEN_IN_ONE_LINE = /[\p{Cf}\p{Default_Ignorable_Code_Point}\p{Co}\p{Zl}\p{Zp}\p{Cc}]/gu;

function codePointLabel(character: string): string {
  const code = character.codePointAt(0) ?? 0;
  return `[U+${code.toString(16).toUpperCase().padStart(4, "0")}]`;
}

/** The text with each hidden character replaced by its visible code point, such as [U+200B]. */
export function revealHiddenCharacters(
  text: string,
  oneLine = false,
): { text: string; hidden: number } {
  let hidden = 0;
  const revealed = text.replace(oneLine ? HIDDEN_IN_ONE_LINE : HIDDEN_CHARACTER, (character) => {
    hidden++;
    return codePointLabel(character);
  });
  return { text: revealed, hidden };
}

/**
 * What applying a request does to the shared instructions as a whole. A stale request was
 * written against text that has since changed, so it is shown as what it proposed, not as a
 * change to the instructions in effect now. "none" is a proposal equal to the text in effect.
 */
export type InstructionEffect = "add" | "change" | "remove" | "none" | "stale";

export interface InstructionRequestReview {
  effect: InstructionEffect;
  /**
   * The lines to show: both texts merged in place, or only the proposal when stale. Hidden
   * characters are named in the text; lines are compared before that, so a line that differs
   * only by a hidden character is a change.
   */
  lines: InstructionReviewLine[];
  added: number;
  removed: number;
  kept: number;
  /** Added and removed lines carry marks only where they mix with kept lines. */
  marked: boolean;
  showWhitespaceKey: boolean;
  /** Anything but the Host credential, so a source this app does not know is never trusted. */
  untrusted: boolean;
  /** The agent's name for itself and its reason, with hidden characters named. */
  requester: string;
  reason: string;
  /** Hidden characters in everything the agent wrote: its name, reason and proposed text. */
  hidden: number;
}

function escapeCodePointLabels(text: string): string {
  return text.replace(/\[(?=U\+[0-9A-F]{4,6}\])/gu, codePointLabel);
}

// Escape literal markers first. Keep a wrap opportunity after each visible word space.
function displayLine(text: string): string {
  if (!text) return "[blank]";
  return escapeCodePointLabels(text)
    .replace(/\[(?=(?:blank|space|tab|CR)\])/gu, codePointLabel)
    .replace(/[·¶]/gu, codePointLabel)
    .replace(/ +/gu, (spaces, offset: number, source: string) =>
      spaces.length === 1 &&
      /\S/u.test(source.charAt(offset - 1)) &&
      /\S/u.test(source.charAt(offset + 1))
        ? "· "
        : "[space]".repeat(spaces.length),
    )
    .replace(/(?! )\p{Zs}/gu, codePointLabel)
    .replaceAll("\t", "[tab]")
    .replaceAll("\r", "[CR]");
}

/** The decisions the owner's review rests on, kept apart from how they are drawn. */
export function reviewInstructionRequest(
  request: { environment: string; appendSystemPrompt: string; requester?: string; reason?: string },
  current: string,
  stale: boolean,
): InstructionRequestReview {
  let showWhitespaceKey = false;
  const lines = reviewInstructionLines(stale ? "" : current, request.appendSystemPrompt).map(
    (line) => {
      const visible = displayLine(line.text);
      if (visible !== line.text) showWhitespaceKey = true;
      return { kind: line.kind, text: revealHiddenCharacters(visible).text };
    },
  );
  let added = 0;
  let removed = 0;
  for (const line of lines) {
    if (line.kind === "added") added++;
    else if (line.kind === "removed") removed++;
  }
  const kept = lines.length - added - removed;
  let effect: InstructionEffect = "change";
  if (stale) effect = "stale";
  else if (added === 0 && removed === 0) effect = "none";
  else if (kept === 0 && removed === 0) effect = "add";
  else if (kept === 0 && added === 0) effect = "remove";
  const requester = revealHiddenCharacters(escapeCodePointLabels(request.requester ?? ""), true);
  const reason = revealHiddenCharacters(escapeCodePointLabels(request.reason ?? ""));
  return {
    effect,
    lines,
    added,
    removed,
    kept,
    showWhitespaceKey: showWhitespaceKey || lines.length > 1,
    marked: effect === "change",
    untrusted: request.environment !== "host",
    requester: requester.text,
    reason: reason.text,
    hidden:
      requester.hidden + reason.hidden + revealHiddenCharacters(request.appendSystemPrompt).hidden,
  };
}

/** Unchanged lines kept around each change when the rest of a long run folds away. */
const CONTEXT = 2;
/** Runs of unchanged lines at least this long fold. */
const FOLD_FROM = CONTEXT * 2 + 3;

export type InstructionReviewRow =
  | { line: InstructionReviewLine; key: number }
  | { folded: number; key: number };

/**
 * The rows to draw: every changed line, and unchanged lines near one unless all are shown.
 * A fold states how many lines it stands for, so nothing leaves the count unnoticed.
 */
export function foldInstructionLines(
  lines: InstructionReviewLine[],
  showAll: boolean,
): InstructionReviewRow[] {
  const rows: InstructionReviewRow[] = [];
  let index = 0;
  while (index < lines.length) {
    if (lines[index].kind !== "same") {
      rows.push({ line: lines[index], key: index });
      index++;
      continue;
    }
    let end = index;
    while (end < lines.length && lines[end].kind === "same") end++;
    const length = end - index;
    if (showAll || length < FOLD_FROM) {
      for (let at = index; at < end; at++) rows.push({ line: lines[at], key: at });
    } else {
      // A run at either edge of the document has a change on one side only.
      const before = index === 0 ? 0 : CONTEXT;
      const after = end === lines.length ? 0 : CONTEXT;
      for (let at = index; at < index + before; at++) rows.push({ line: lines[at], key: at });
      rows.push({ folded: length - before - after, key: index + before });
      for (let at = end - after; at < end; at++) rows.push({ line: lines[at], key: at });
    }
    index = end;
  }
  return rows;
}
