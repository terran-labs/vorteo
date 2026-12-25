import type { Readable } from "node:stream";

/** Prompts are answered as they arrive, so only the newest few can still be looked up. */
const PROMPTS_KEPT = 200;
/** A longer line is passed over, so its prompt counts as unread. Commands are far shorter. */
const LINE_LIMIT = 4 * 1024 * 1024;
const NEWLINE = 10;
const PROMPT_MARK = "can_use_tool";

/** What Claude Code said about hooks when it raised one prompt. */
export type HookAsk = { asked: false } | { asked: true; reason: string | null };

/**
 * Reads from Claude Code's own output whether a hook asked for a person. When its removal check
 * stops the same command, the prompt names only that check, and the SDK (0.3.246 to 0.3.357) drops
 * the fields that name the hook (`hook_asked`, `hook_ask_reason`; seen in claude.exe 2.1.356).
 *
 * It only listens beside the SDK: it never changes, holds back or consumes a line. The SDK gets
 * each chunk after this listener, so a prompt is known here before its callback runs. A prompt that
 * could not be read is unknown, and an unknown prompt must be asked.
 */
export class HookAskReader {
  private readonly prompts = new Map<string, HookAsk>();

  /** Call before the SDK starts to read. */
  watch(output: Readable): void {
    let parts: Buffer[] = [];
    let length = 0;
    const add = (part: Buffer): void => {
      length += part.length;
      if (length <= LINE_LIMIT) parts.push(part);
      else parts = [];
    };
    // Paused first, so that listening does not start the stream before the SDK does.
    output.pause();
    output.on("data", (data: Buffer | string) => {
      const chunk = typeof data === "string" ? Buffer.from(data) : data;
      let start = 0;
      for (let end = chunk.indexOf(NEWLINE); end !== -1; end = chunk.indexOf(NEWLINE, start)) {
        add(chunk.subarray(start, end));
        this.readLine(Buffer.concat(parts));
        parts = [];
        length = 0;
        start = end + 1;
      }
      if (start < chunk.length) add(chunk.subarray(start));
    });
  }

  /** What is known about this prompt, or null when it was not read. */
  about(requestId: string | undefined): HookAsk | null {
    return (requestId !== undefined && this.prompts.get(requestId)) || null;
  }

  private readLine(line: Buffer): void {
    if (!line.includes(PROMPT_MARK)) return;
    let message: unknown;
    try {
      message = JSON.parse(line.toString("utf8"));
    } catch {
      return;
    }
    const { type, request_id: id, request } = (message ?? {}) as Record<string, unknown>;
    const prompt = (request ?? {}) as Record<string, unknown>;
    if (type !== "control_request" || typeof id !== "string") return;
    if (prompt.subtype !== PROMPT_MARK) return;
    // Once a hook asked, a repeated line cannot take that back.
    if (this.prompts.get(id)?.asked) return;
    this.prompts.set(id, readHookAsk(prompt));
    const [oldest] = this.prompts.keys();
    if (this.prompts.size > PROMPTS_KEPT && oldest !== undefined) this.prompts.delete(oldest);
  }
}

/**
 * Claude Code sends `hook_asked` only when something else raised the prompt. A prompt the hook raised
 * itself has the type "hook" instead, and its reason can read like the removal check's.
 */
function readHookAsk(prompt: Record<string, unknown>): HookAsk {
  const { hook_asked: asked, hook_ask_reason: reason, decision_reason: own } = prompt;
  if (prompt.decision_reason_type === "hook")
    return { asked: true, reason: typeof own === "string" ? own : null };
  if ((asked === undefined || asked === false) && reason === undefined) return { asked: false };
  return { asked: true, reason: typeof reason === "string" ? reason : null };
}
