import { DELETE_SCAN_RULE_VERSION, scanForDelete, type DeleteScanResult } from "./delete-scan.js";

/**
 * The owner's policy for Claude Code's removal prompt in Bypass mode (#659): **approve when nothing
 * in the command deletes.** All of it is decided in this file:
 *
 * - AUTO_ANSWERABLE_REASONS: which prompts may be answered at all,
 * - evaluateAutoAnswer: the mode, the tool and the scan that must find no delete,
 * - AUTO_ANSWER_*_LIMIT: how often, before the owner is asked anyway.
 *
 * The owner's switch (agent/bypass-approvals.ts) turns the whole policy off. Anything not listed here
 * asks the owner: known dangerous targets (a critical path, the working directory or an ancestor, a
 * possibly-empty variable, a drive root, a mounted drive, an unplaceable Windows path), a matched
 * ask rule, every other tool and mode, and any wording not matched below.
 *
 * This decides a permission, so it never shares the display match on the card: every phrasing is
 * anchored at both ends and matched without stripping anything, so ANSI escapes, a localized
 * string or a new wording simply fail and the owner is asked.
 */
export const AUTO_ANSWERABLE_REASONS: readonly RegExp[] = [
  // Too much to analyse. Phrasings from claude.exe 2.1.321.
  /^Dangerous (?:rm|rmdir) operation not ruled out — too many command substitutions to analyze \(\d+\)$/,
  /^Dangerous (?:rm|rmdir) operation not ruled out — too many nested command substitutions to analyze$/,
  /^Dangerous (?:rm|rmdir) operation not ruled out — some nested commands or function substitutions could not be analyzed$/,
  // Claude Code is not sure it read the command the way the shell will, for example a zsh
  // parameter flag. This names no rm it found. The independent review of #670 left it out because
  // another parser's "no delete" proves little when parsers disagree; it is answered only since
  // the scan's text rules (delete-text-rules.ts) decide without parsing the command at all.
  /^Dangerous (?:rm|rmdir) operation not ruled out — the shell may read this command differently than it was parsed$/,
  /^Claude Code can't be sure it read this command the way the shell will, so it can't rule out a dangerous removal\. Read the command, and don't go ahead if you can't tell what it does\.$/,
];
// Never auto-answerable, though they too mean "could not analyse": "on statically-unresolvable
// target" and "this shell -c script runs rm" say Claude Code found an rm, so a no-delete scan
// would mean one parser is wrong (independent review, #670).

// The structured discriminators claude.exe 2.1.321 sends for this check; SDK 0.3.246 forwards
// neither. A later SDK that forwards one must agree, or the owner is asked.
const AUTO_ANSWERABLE_REASON_TYPES = new Set(["safetyCheck", "subcommandResults"]);

/** The SDK's canUseTool options this decision reads. */
export interface ClaudePermissionPromptOptions {
  decisionReason?: string;
  decisionReasonType?: unknown;
  decisionReasonCode?: unknown;
  matchedAskRule?: unknown;
}

/** No sign in the prompt that anything but Claude Code's removal check raised it. */
function raisedByCheckAlone(options: ClaudePermissionPromptOptions): boolean {
  if (options.matchedAskRule || options.decisionReasonCode !== undefined) return false;
  return (
    options.decisionReasonType === undefined ||
    AUTO_ANSWERABLE_REASON_TYPES.has(String(options.decisionReasonType))
  );
}

/** Whether the prompt was raised by the removal check alone, as an unanalysable command. */
export function isAutoAnswerableReason(options: ClaudePermissionPromptOptions): boolean {
  const reason = options.decisionReason;
  return (
    raisedByCheckAlone(options) &&
    typeof reason === "string" &&
    AUTO_ANSWERABLE_REASONS.some((rule) => rule.test(reason))
  );
}

/**
 * Every wording of the removal check, for a thread whose owner turned that check off
 * (agent/delete-check.ts), each with the name the log keeps: the wording itself can hold a path.
 * Measured on claude.exe 2.1.246 to 2.1.356.
 */
const REMOVAL_CHECK_REASONS: readonly [RegExp, string][] = [
  [/^Dangerous (?:rm|rmdir) operation on critical path: /, "critical path"],
  [/^Dangerous (?:rm|rmdir) operation on working directory or its ancestor: /, "working directory"],
  [/^Dangerous (?:rm|rmdir) operation on possibly-empty variable path: /, "possibly empty path"],
  [/^Dangerous (?:rm|rmdir) operation on drive root: /, "drive root"],
  [/^Dangerous (?:rm|rmdir) operation on mounted drive path: /, "mounted drive"],
  [/^Dangerous (?:rm|rmdir) operation on a Windows path this check cannot place: /, "Windows path"],
  [/^Dangerous (?:rm|rmdir) operation on statically-unresolvable target: /, "unresolvable target"],
  [/^Dangerous (?:rm|rmdir) operation in a shell -c script\b/, "shell script"],
  [/^This shell -c script runs rm and could not be checked$/, "shell script"],
  [
    /^This command passes a shell -c script that runs rm, and Claude Code could not check the script for dangerous removals\./,
    "shell script",
  ],
  [/^Dangerous (?:rm|rmdir) operation not ruled out — /, "not ruled out"],
  [
    /^Claude Code can't be sure it read this command the way the shell will, so it can't rule out a dangerous removal\./,
    "not ruled out",
  ],
];

/**
 * Which form of the removal check raised this prompt, or null when it was, or may have been, anything
 * else. A plain "always ask" rule of the owner's arrives without any reason, because the SDK drops
 * the field that names it, so a prompt that does not say it is the removal check is never one.
 */
export function removalCheckKind(options: ClaudePermissionPromptOptions): string | null {
  const reason = options.decisionReason;
  if (!raisedByCheckAlone(options) || typeof reason !== "string") return null;
  return REMOVAL_CHECK_REASONS.find(([rule]) => rule.test(reason))?.[1] ?? null;
}

export type AutoAnswerVerdict =
  | { answer: true; command: string; reason: string; scan: DeleteScanResult; ruleVersion: number }
  | { answer: false; scan: DeleteScanResult | null };

/**
 * The decision before the owner's setting is read. `answer: true` still needs the setting and a
 * second look at the thread's mode; see ClaudeAgentSession's automatic answer.
 */
export function evaluateAutoAnswer(input: {
  modeId: string | null | undefined;
  toolName: string;
  toolInput: Record<string, unknown>;
  options: ClaudePermissionPromptOptions;
}): AutoAnswerVerdict {
  const command = input.toolInput.command;
  // The scan runs only once every cheaper condition holds, so an ordinary prompt never pays for it.
  if (input.modeId !== "bypassPermissions") return { answer: false, scan: null };
  if (input.toolName !== "Bash" || typeof command !== "string")
    return { answer: false, scan: null };
  if (!isAutoAnswerableReason(input.options)) return { answer: false, scan: null };
  const scan = scanForDelete(command);
  if (scan.deletes) return { answer: false, scan };
  return {
    answer: true,
    command,
    reason: input.options.decisionReason!,
    scan,
    ruleVersion: DELETE_SCAN_RULE_VERSION,
  };
}

/**
 * Reads the owner's switch. Only a clear `true` turns automatic answers on; a missing source, an
 * error or anything else means ask.
 */
export type AutoAnswerSetting = () => Promise<boolean>;

/** Reads the setting, treating any failure as "ask". */
export async function readAutoAnswerSetting(
  setting: AutoAnswerSetting | undefined,
): Promise<boolean> {
  if (!setting) return false;
  try {
    return (await setting()) === true;
  } catch {
    return false;
  }
}

/**
 * At most this many automatic answers in one turn, then the owner is asked. The limit exists only
 * to stop a runaway loop: Bypass mode already runs any number of commands that raise no prompt.
 * Measured on one Host over ten days (22,439 commands in 230 threads), the commands that raise
 * these prompts peaked at 3 in one turn and 3 in ten minutes, so 20 leaves ample room for normal
 * work, while a loop reaches a person after 20.
 */
export const AUTO_ANSWER_TURN_LIMIT = 20;

/**
 * At most AUTO_ANSWER_WINDOW_LIMIT automatic answers per thread in any AUTO_ANSWER_WINDOW_MS, so
 * a thread that keeps starting new turns cannot reset the per-turn bound.
 */
export const AUTO_ANSWER_WINDOW_LIMIT = 20;
export const AUTO_ANSWER_WINDOW_MS = 10 * 60_000;
