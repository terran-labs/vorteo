import type { StreamItem } from "@/types/stream";
import type { MessagePayload } from "./types";

const OWNER_COMMAND_CALL_ID_PREFIX = "paseo-owner-command:";

export type OwnerCommandDecision =
  | { action: "message" }
  /** Run now: one line, typed by the owner as a command, sent with the send action. */
  | { action: "run"; command: string }
  /** Ask first, showing this exact text with the machine and account it would run on. */
  | { action: "confirm"; command: string };

/**
 * Text the owner starts with "!" is a shell command for the daemon to run, not a message.
 * Only the composer makes this reading; the daemon never looks for a "!" in message text.
 *
 * A command runs on the thread's server as the owner's account, so it runs unasked only when
 * the owner typed it as a command: a "!" typed first, one line, key by key, sent with the send
 * action. Pasted, dictated or restored text, several lines, characters that cannot be seen and
 * the queue gesture ask first. A leading space, or markdown for an image, keeps the text a
 * message.
 */
export function decideOwnerCommand(input: {
  text: string;
  hasAttachments: boolean;
  /** The daemon offers owner commands and this composer belongs to an existing thread. */
  supported: boolean;
  /** The owner typed the opening "!" and everything after it into the message box. */
  typed: boolean;
  /** The queue gesture holds a message for later; a command cannot wait there. */
  gesture: "send" | "queue";
}): OwnerCommandDecision {
  const { text } = input;
  if (!input.supported || input.hasAttachments) return { action: "message" };
  if (!text.startsWith("!") || text.startsWith("![")) return { action: "message" };
  const command = text.slice(1).trim();
  if (command.length === 0) return { action: "message" };
  const single = !/[\r\n]/.test(command);
  const plain = showHiddenCharacters(command) === command;
  return input.typed && single && plain && input.gesture === "send"
    ? { action: "run", command }
    : { action: "confirm", command };
}

/** Classify the live editor value. A submission without editor provenance always asks first. */
export function ownerCommandSubmission(
  payload: Pick<MessagePayload, "text" | "rawText">,
  typedAsCommand: (text: string) => boolean,
): { text: string; typed: boolean } {
  const { text, rawText } = payload;
  return { text: rawText ?? text, typed: rawText !== undefined && typedAsCommand(rawText) };
}

// Escape the marker delimiters too, so literal text cannot imitate a hidden character.
// Keep ordinary spaces and line breaks so multiline commands stay readable.
export function showHiddenCharacters(text: string): string {
  return text.replace(
    /[\p{Default_Ignorable_Code_Point}\p{Cc}\p{Cf}\p{Z}\u2800⟨⟩]/gu,
    (character) => {
      if (character === " " || character === "\n") return character;
      return `⟨U+${character.codePointAt(0)!.toString(16).toUpperCase().padStart(4, "0")}⟩`;
    },
  );
}

export interface OwnerCommandIntent {
  text: string;
  typed: boolean;
}

/**
 * Follows the message box's text to know whether the owner typed a command. Typing a "!" into
 * the box starts one; it stays typed while the owner keeps editing after that "!" one key at
 * a time. Text the box is given instead (a restored draft, dictation, a completion) is not
 * typed, and neither is text pasted whole, a line pasted after the "!", or a "!" put in front
 * of text that was already there.
 */
export function trackOwnerCommandIntent(
  previous: OwnerCommandIntent,
  text: string,
  source: "typed" | "replaced",
): OwnerCommandIntent {
  if (text === previous.text) return previous;
  if (source !== "typed") return { text, typed: false };
  if (text === "!" && !previous.text) return { text, typed: true };
  return {
    text,
    typed: previous.typed && isKeystroke(previous.text, text) && text.startsWith("!"),
  };
}

/**
 * A key puts one character in, or takes characters out. Anything else was pasted, completed
 * or corrected for the owner: several characters at once, a selection replaced, or letters
 * swapped in place, whatever the length comes to.
 */
function isKeystroke(previous: string, next: string): boolean {
  const grown = next.length - previous.length;
  if (grown > 1 || grown === 0) return false;
  const [shorter, longer] = grown === 1 ? [previous, next] : [next, previous];
  let head = 0;
  while (head < shorter.length && shorter[head] === longer[head]) head += 1;
  let tail = 0;
  while (
    tail < shorter.length - head &&
    shorter[shorter.length - 1 - tail] === longer[longer.length - 1 - tail]
  ) {
    tail += 1;
  }
  // The shorter text is the longer one with a single run of characters left out.
  return head + tail === shorter.length;
}

export interface PendingOwnerCommand {
  command: string;
  /** The text as it stood in the box, returned to it if the command is not run. */
  text: string;
  /** The thread the question was asked in. */
  thread: string | undefined;
}

/** A question belongs to the thread it was asked in; in any other thread nothing is pending. */
export function pendingOwnerCommand(
  request: PendingOwnerCommand | null,
  thread: string | undefined,
): PendingOwnerCommand | null {
  return request && thread !== undefined && request.thread === thread ? request : null;
}

/** The owner command still running in a thread, by the ID the daemon stops it with. */
export function findRunningOwnerCommandId(items: readonly StreamItem[]): string | null {
  for (let index = items.length - 1; index >= 0; index -= 1) {
    const item = items[index];
    if (item.kind !== "tool_call" || item.payload.source !== "agent") continue;
    const { callId, name, status } = item.payload.data;
    if (name !== "owner_command" || !callId.startsWith(OWNER_COMMAND_CALL_ID_PREFIX)) continue;
    return status === "running" ? callId.slice(OWNER_COMMAND_CALL_ID_PREFIX.length) : null;
  }
  return null;
}
