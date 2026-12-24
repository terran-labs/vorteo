import { gitDeletesInText } from "./delete-git-rules.js";

/**
 * The part of the delete scan that reads a command as text, without splitting it into shell words.
 *
 * Claude Code asks in Bypass mode when it cannot be sure it read a command the way the shell will
 * (#659). A second parser saying "no delete here" is weak evidence against that: it may misread
 * the same construct. These rules therefore never depend on where a word stands. They look for
 * anything that deletes, that could spell a delete word, or that runs text not written in the
 * command, and one match anywhere means ask. The word-by-word scan in delete-scan.ts runs after
 * them and can only add reasons to ask.
 */

/** Words that delete, matched as whole tokens wherever they stand. */
export const DELETE_VERBS = new Set([
  "rm",
  "rmdir",
  "unlink",
  "shred",
  "srm",
  "truncate",
  "rimraf",
  "del",
  "del-cli",
  "trash",
  "trash-put",
  "rm_rf",
  "rm_r",
  "rm_f",
  "rmtree",
  "wipefs",
  "flushall",
  "flushdb",
  "dropdb",
  "dropdatabase",
  "deletemany",
  "deleteone",
  "grm",
  "grmdir",
  "gshred",
  "gtruncate",
  "gunlink",
]);

/** A delete word as a whole token anywhere in the text, case-insensitively; null when none. */
export function mentionedDelete(text: string): string | null {
  for (const token of text.toLowerCase().split(/[^a-z0-9_-]+/)) {
    if (DELETE_VERBS.has(token)) return token;
  }
  return null;
}

const SHELL = "(?:sh|bash|zsh|dash|ksh|fish|ash)";
const INTERPRETER =
  "(?:python[\\d.]*|node|nodejs|perl|ruby|php|deno|bun|osascript|lua|tsx|ts-node)";
/** Where a command word may stand: after an operator, a keyword or a wrapper. */
const COMMAND_START =
  "(?:^|[;&|({`\\n!]|\\b(?:then|do|else|elif|if|while|until|time|command|builtin|exec|env|nohup|sudo|noglob|nocorrect)\\s)[^\\S\\n]*";
/** The rest of the same simple command. */
const REST = "[^;&|\\n]*";
/** After a pipe: the shell itself, or a wrapper that starts it. */
const PIPED =
  "\\|&?[^\\S\\n]*(?:(?:sudo|doas|env|nohup|nice|time|command|exec|timeout|stdbuf|xargs|arch)\\s[^;&|\\n]*?)?(?:[\\w./~-]*\\/)?";
/** A shell's options with nothing after them, so no script is named. */
const NO_SCRIPT =
  "(?:\\s+[-+](?!-version\\b|-help\\b|[A-Za-z]*c\\b)\\S*(?:\\s+pipefail)?)*\\s*(?:$|[;&|)\\n])";

const RULES: ReadonlyArray<readonly [finding: string, rule: RegExp]> = [
  // Text that becomes code.
  ["uses eval", new RegExp(`${COMMAND_START}eval\\s|(?<![\\w.-])eval\\s*\\(`)],
  // A path must follow, so prose such as "... . A thread" or "(source update)" is not a match.
  [
    "reads commands from a file",
    new RegExp(
      `${COMMAND_START}(?:source|\\.)\\s+["']?(?!\\*|[\\w./~-]*\\bbin/activate(?:$|[\\s;&|]))[^\\s=]*[/.$~]`,
    ),
  ],
  ["runs a shell on its input", new RegExp(`${PIPED}${SHELL}${NO_SCRIPT}`)],
  // `bash -s`, `bash < file`, `bash <(...)` and `bash <<<`. A heredoc's text is in the command.
  [
    "runs a shell on its input",
    new RegExp(
      `(?<![\\w.-])${SHELL}(?:\\s+[-+]\\S+)*(?:\\s+-[A-Za-z]*s(?=\\s|$)(?!\\s*<<[^<])|\\s*<(?!<(?!<)))`,
    ),
  ],
  [
    "runs a shell on text it cannot see",
    new RegExp(`(?<![\\w.-])${SHELL}\\b${REST}?\\s-[A-Za-z]*c\\s+["']?(?:[$\`]|\\{\\})`),
  ],
  [
    "pipes code into an interpreter",
    new RegExp(`\\|${REST}?(?<![\\w.-])${INTERPRETER}(?:\\s+-)?\\s*(?:$|[;&|)\\n])`),
  ],
  [
    "decodes text and runs a program",
    new RegExp(
      `(?<![\\w-])(?:base64|base32|xxd|uudecode|openssl)(?![\\w-])[^]*(?<![\\w-])(?:${SHELL}|${INTERPRETER})(?![\\w-])`,
    ),
  ],
  // `$'\x72\x6d'` spells rm. Plain `\n` and `\t` cannot spell a word.
  ["spells characters by number", /\$'[^']*\\[xuUc0-7]/],
  // Things that delete without a delete word.
  ["uses a delete option", /(?<![\w-])--?(?:del|delete(?:-[\w-]+)?|destroy)(?![\w-])/],
  ["uses a delete option", /(?<![\w-])--(?:remove-(?:source-)?files|mirror)(?![\w-])/],
  // `git fetch --prune` only forgets branches the remote no longer has.
  ["uses a delete option", /(?<!\bfetch\b[^;&|\n]{0,60})(?<![\w-])--prune(?![\w-])/],
  ["sends a DELETE", /(?:\s-[A-Za-z]*X|--request|--method)[=\s]*["']?DELETE\b/i],
  ["deletes through an API", /\bmutation\b[^]{0,300}?\bdelete[A-Z]\w*/],
  [
    "deletes or uninstalls",
    new RegExp(
      `(?<![\\w.-])(?:docker|podman|nerdctl|kubectl|oc|helm|terraform|tofu|pulumi|cdk|cdktf|serverless|sls|gh|aws|gcloud|az|curl|npm|pnpm|yarn|pip3?|uv|brew|apt|apt-get|gem|cargo|xcrun|defaults|launchctl)\\s(?:${REST}\\s)?(?:-X\\s*|--request[=\\s])?(?:prune|delete[\\w-]*|DELETE|destroy|uninstall|rmi|remove|purge|autoremove|autoclean)(?=[\\s"'\`;&|)]|$)`,
    ),
  ],
  [
    "deletes from a database",
    /\b(?:drop\s+(?:table|database|schema|view|index|materialized|role|user|owned|column|trigger)|delete\s+from)\b/i,
  ],
  ["resets a database", /\bmigrate\s+reset\b|\bdb\s+reset\b|(?<![\w-])--force-reset\b/],
  ["deletes stored data", /\bcrontab\s+-r\b|\bs3\s+rb\b/],
  ["deletes volumes", new RegExp(`\\bdown\\s(?:${REST}\\s)?(?:-v|--volumes|--rmi)(?![\\w-])`)],
  ["erases a disk", /\b(?:mkfs(?:\.\w+)?|diskutil\s+\w*erase\w*)\b/i],
  ["writes over a device or file", new RegExp(`(?<![\\w.-])dd\\s(?:${REST}\\s)?of=`)],
  // A script in another language that deletes or starts a program.
  [
    "a script that deletes or starts a program",
    /\b(?:child_process|subprocess|shutil|(?:removedirs|remove_\w+|removeItem|unlink\w*|rmSync|rmdirSync|popen|execSync|execFile\w*|spawnSync)\s*\()/i,
  ],
  [
    "a script that deletes or starts a program",
    /\bos\.(?:remove|unlink|system|exec|spawn)\w*|\bDeno\.remove|\bFile\.delete|\bfs\w*(?:\.promises)?\.(?:rm|unlink|remove)\w*|(?<![\w.])system\s*\(/i,
  ],
];

/**
 * The command as it is written, with quoting removed (`r''m`, `\rm`), and with escapes such as
 * `\n` read as the space they print, so `"a\nrm b"` shows its rm.
 */
function readings(command: string): string[] {
  // The shell removes a backslash-newline before it splits words, inside a word too.
  const joined = command.replace(/\\\r?\n/g, "");
  return [...new Set([joined, joined.replace(/['"\\]/g, ""), joined.replace(/\\[a-z]/g, " ")])];
}

/** What in the text deletes or could hide a delete; null when nothing does. */
export function deleteInText(command: string): string | null {
  for (const text of readings(command)) {
    const word = mentionedDelete(text);
    if (word) return `mentions ${word}: ${around(text, text.toLowerCase().indexOf(word))}`;
    for (const [finding, rule] of RULES) {
      const match = rule.exec(text);
      if (match) return `${finding}: ${around(text, match.index)}`;
    }
  }
  const git = gitDeletesInText(command.replace(/\\\r?\n/g, ""));
  if (git) return git;
  return braceWord(command);
}

function around(text: string, at: number): string {
  return text
    .slice(Math.max(0, at - 20), at + 100)
    .replace(/\s+/g, " ")
    .trim();
}

const BRACE_STOP = /[\s;&|{]/;
const WORD_PART = /[\w'"\\/.-]/;
/** No delete word is longer, so more of a word around a group cannot matter. */
const BRACE_CONTEXT = 32;

/**
 * Brace expansion that can spell a delete word, such as `{r,}m`. Groups that only list names or
 * count (`src/{a,b}.ts`, `{1..9}`) and object literals in scripts pass: every word they can
 * expand to is read here. A letter range, an expansion inside, or a group next to another is not
 * worked out and asks.
 */
function braceWord(text: string): string | null {
  let open = -1;
  for (let i = 0; i < text.length; i++) {
    const char = text[i]!;
    if (char === "{") open = i;
    else if (open >= 0 && BRACE_STOP.test(char)) open = -1;
    else if (open >= 0 && char === "}") {
      if (braceGroupHides(text, open, i)) {
        return `uses brace expansion: ${text.slice(open, i + 1).slice(0, 80)}`;
      }
      open = -1;
    }
  }
  return null;
}

function braceGroupHides(text: string, open: number, close: number): boolean {
  const body = text.slice(open + 1, close);
  const range = body.includes("..");
  if (!range && !body.includes(",")) return false;
  if (range && !/^-?\d+\.\.-?\d+(?:\.\.-?\d+)?$/.test(body)) return true;
  let from = open;
  while (from > 0 && open - from < BRACE_CONTEXT && WORD_PART.test(text[from - 1]!)) from--;
  let to = close + 1;
  while (to < text.length && to - close <= BRACE_CONTEXT && WORD_PART.test(text[to]!)) to++;
  // `{r,}{m,}` or `{r,{x,}}m`: more than one group makes the word.
  if (text[to] === "{" || /[{},]/.test(text[from - 1] ?? "")) return true;
  const before = text.slice(from, open);
  const after = text.slice(close + 1, to);
  if (/[$`]/.test(body) && before + after !== "") return true;
  return body
    .split(",")
    .some((part) => mentionedDelete((before + part + after).replace(/['"\\]/g, "")) !== null);
}
