import { gitDeletes } from "./delete-git-rules.js";
import {
  CODE_COMMANDS,
  DATA_COMMANDS,
  deleteOption,
  isScriptPath,
  namesDelete,
  TOOLS,
} from "./delete-known-commands.js";
import {
  codeDeletes,
  hidesCode,
  INLINE_DELETE,
  inlineCode,
  SCRIPT_INTERPRETERS,
  scriptAt,
  scriptDeletes,
} from "./delete-script-rules.js";
import { DELETE_VERBS, deleteInText, mentionedDelete } from "./delete-text-rules.js";
import { addWritten, fileKey, type Written } from "./delete-written-files.js";
import { readShell, type ShellText, type SimpleCommand, type Word } from "./shell-words.js";

/**
 * Does a shell command visibly delete anything? Used only to decide whether Vorteo may answer
 * Claude Code's dangerous-removal prompt by itself in Bypass mode (#659, part B). It catches an
 * accident, not a hostile agent: anything it cannot read counts as a delete, so the owner is
 * asked.
 *
 * Two readings must both find nothing:
 *
 * 1. The text rules (delete-text-rules.ts) read the raw command without splitting it into words:
 *    a delete word anywhere, in quotes, comments and heredoc bodies too, anything that could
 *    spell one, anything that runs text not in the command, and commands that delete without a
 *    delete word. They hold even where the word-by-word reading below misreads the shell.
 * 2. The word-by-word scan reads the whole command, including `$(...)`, `${...}`, backticks,
 *    process substitutions, subshells and inline `-c` scripts. Words are normalised first:
 *    quoting and concatenation are removed (`r''m`, `"rm"`), and so are a leading backslash and a
 *    path prefix (`\rm`, `./node_modules/.bin/rimraf`). It can only add reasons to ask; it never
 *    clears a match of the first.
 *
 * The cost is a false ask, for example `git commit -m "rm old file"`; a missed delete is worse.
 *
 * The command word decides first. A program the scan does not know asks
 * (delete-known-commands.ts), because it may delete or start another program. A command word held
 * in a variable (`N=/opt/node; $N script.mjs`) is read as its value when the command assigns it
 * once, literally; any other expansion as a command word, or as a git or docker subcommand, asks.
 * A function that uses `"$@"` is read at each call, on the words the call passes. Running a file
 * this command wrote or downloaded asks when the command names the file, unless a heredoc shows its
 * text.
 *
 * Known limits, accepted because Bypass mode runs the same commands without asking whenever Claude
 * Code does not raise this prompt:
 * - a script or package command that already exists on disk (`./build.sh`, `npm run x`, `make`,
 *   `npx x`), whatever it is passed (`./run "$CMD"`), and what an archive, a `git clone` or a
 *   `git pull` puts there first;
 * - a downloaded file the command does not name (`gh release download v1; bash i.sh`, a copied
 *   folder), or loads as a module (`python3 -m i`, `node -r ./i.js`);
 * - `git checkout name` where the name is a file or folder that reads like a branch;
 * - anything that writes over a file: `mv`, `cp`, a redirection, `sed -i`, a formatter, `tar x`,
 *   `unzip -o`, `curl -o`, `patch -R`;
 * - tools that apply a plan or replace what runs: `terraform apply`, `pulumi up`, `helm rollback`,
 *   `kubectl replace --force`, `docker compose down`, `npm ci`;
 * - SQL that changes rows, or that comes from a file or a variable (`UPDATE`, `psql -f`);
 * - a value passed as data that the program itself takes for code or a path.
 * Claude Code's own prompt says a delete by any means needs the user, so this list is the place to
 * tighten first.
 * Reviewers: challenge this if the scan is ever used for any other decision.
 */

/** Bump when the rules change; recorded with every automatic answer. */
export const DELETE_SCAN_RULE_VERSION = 3;

export interface DeleteScanResult {
  /** True when the command deletes, may delete, or could not be read. */
  deletes: boolean;
  /** What was found, for the owner: for example "rm -rf build" or "could not read the command". */
  finding: string | null;
}

const SHELLS = new Set(["sh", "bash", "zsh", "dash", "ksh", "fish", "ash"]);
// Reserved words that may stand before a command word: `do rm x`, `if rm x; then`, `! rm x`.
const KEYWORD_PREFIXES = new Set([
  "if",
  "then",
  "elif",
  "else",
  "do",
  "while",
  "until",
  "!",
  "-",
  "coproc",
]);
const WRAPPERS = new Set([
  "command",
  "exec",
  "env",
  "sudo",
  "doas",
  "nohup",
  "time",
  "nice",
  "ionice",
  "timeout",
  "stdbuf",
  "xargs",
  "builtin",
  "noglob",
  "nocorrect",
  "setsid",
  "caffeinate",
  "arch",
  "gtimeout",
  "gnice",
  "npx",
  "bunx",
  "uvx",
  "pipx",
]);
/** Tools that run another command after a word of their own, such as `uv run pytest`. */
const RUN_WORDS: Record<string, readonly string[]> = {
  uv: ["run"],
  poetry: ["run"],
  pipx: ["run"],
  bundle: ["exec"],
  npm: ["exec", "x"],
  pnpm: ["exec", "dlx"],
  yarn: ["exec", "dlx"],
};
const CONTAINER_TOOLS = new Set(["docker", "podman", "nerdctl", "kubectl", "oc"]);

/** Commands that run text or files this scan does not follow. */
const RUNS_OTHER_TEXT = new Set(["alias", "eval", "source", "."]);

/** Scans a shell command. Never throws. */
export function scanForDelete(command: string): DeleteScanResult {
  // A bound on the daemon's single thread: a longer command is not read at all.
  if (command.length > MAX_SCAN_LENGTH) {
    return {
      deletes: true,
      finding: `could not read the command: longer than ${MAX_SCAN_LENGTH} characters`,
    };
  }
  // Each level of nested arithmetic is read again for the one around it.
  if (command.split("((").length > MAX_ARITHMETIC) return TOO_MUCH;
  try {
    const finding = deleteInText(command);
    if (finding) return { deletes: true, finding };
    return scanShell(command, {
      depth: 0,
      values: literalValues(command),
      assigned: new Set(),
      functions: new Map(),
      written: new Map(),
      scripts: new Map(),
      budget: { words: MAX_WORDS },
    });
  } catch {
    return { deletes: true, finding: "could not read the command" };
  }
}

const MAX_DEPTH = 8;
const MAX_ARITHMETIC = 300;
/** Many times what the longest command holds when nothing is read twice. */
const MAX_WORDS = 100_000;
const NO_DELETE: DeleteScanResult = { deletes: false, finding: null };

interface Scope {
  depth: number;
  /** Variables the text assigns exactly once, to a literal value. */
  values: ReadonlyMap<string, string>;
  /** Variables a command assigns; the text may show an assignment that is only in a string. */
  assigned: Set<string>;
  /** Functions this text or the text around it defines; null when defined twice. */
  functions: ReadonlyMap<string, FunctionBody | null>;
  /** Files written anywhere in this text or around it. */
  written: Written;
  /** What each script this command wrote and runs was found to do, so each is read once. */
  scripts: Map<string, DeleteScanResult>;
  /** Words still to be read: functions that call functions multiply them. */
  budget: { words: number };
}

/** The commands of a function that use `"$@"`, to be read at each call. */
interface FunctionBody {
  runs: ReadonlyArray<{ simple: SimpleCommand; dropped: number | null }>;
}

const ASSIGNMENT = /(?<![\w$.{-])([A-Za-z_]\w*)\+?=/g;
const LITERAL_VALUE = /=(?:"([^"$`\\\n]*)"|'([^'\n]*)'|([^\s;&|()<>"'`$\\]+))(?=[\s;&|)]|$)/y;
// Other ways a variable gets a value: `for x in`, `read x`, `${x:=...}`, `printf -v x`.
const OTHER_ASSIGNMENT =
  /\b(?:for|select|unset|vared)\s+(\w+)|\b(?:read|mapfile|readarray|getopts|printf\s+-v|print\s+-v)\b([^;&|\n]*)|\$\{(\w+):?=/g;

/** A longer value is no command, and splitting it at every use would take time. */
const MAX_VALUE = 300;

/** `[ -z "$CMD" ] && CMD=x`: the variable may hold something else already. */
function mayKeepOldValue(text: string, name: string, at: number): boolean {
  const before = text.slice(Math.max(0, at - 200), at);
  return (
    /(?:&&|\|\||\bthen|\belse|\bdo)\s*$/.test(before) &&
    new RegExp(`\\$\\{?${name}\\b`).test(before)
  );
}

function literalValues(text: string): Map<string, string> {
  const values = new Map<string, string>();
  const unknown = new Set<string>();
  for (const match of text.matchAll(ASSIGNMENT)) {
    const name = match[1]!;
    LITERAL_VALUE.lastIndex = match.index + match[0].length - 1;
    const literal = match[0].endsWith("+=") ? null : LITERAL_VALUE.exec(text);
    const value = literal ? (literal[1] ?? literal[2] ?? literal[3] ?? "") : "";
    const unusable = value === "" || value.length > MAX_VALUE || /[*?[\]{}]/.test(value);
    if (unusable || values.has(name) || mayKeepOldValue(text, name, match.index)) unknown.add(name);
    else values.set(name, value);
  }
  for (const match of text.matchAll(OTHER_ASSIGNMENT)) {
    for (const name of (match[1] ?? match[2] ?? match[3] ?? "").match(/\w+/g) ?? [])
      unknown.add(name);
  }
  for (const name of unknown) values.delete(name);
  return values;
}

/**
 * The words a `$NAME`, `$NAME/path`, `$=NAME` or `${(z)NAME}` stands for; null when the text does
 * not say. Split at spaces, as bash does; zsh keeps a bare `$NAME` whole, and then it runs nothing.
 */
function literalWords(word: Word, { values, assigned }: Scope): Word[] | null {
  const match = /^\$(?:=?(\w+)|\{(?:\([zf@]+\)|=)?(\w+)\})((?:\/[\w./@+-]*)?)$/.exec(word.text);
  const name = match ? (match[1] ?? match[2])! : "";
  const value = assigned.has(name) ? values.get(name) : undefined;
  if (value === undefined || value.trim() === "") return null;
  return `${value}${match![3]!}`
    .trim()
    .split(/\s+/)
    .map((text) => ({ text, dynamic: false, processSubstitution: false }));
}

/** Notes what the commands write and assign, here and in every substitution. */
function collect(shell: ShellText, scope: Scope, depth: number): void {
  if (depth > MAX_DEPTH) return;
  addWritten(shell.commands, scope.written);
  for (const { words } of shell.commands) {
    for (const { text } of words) {
      const name = /^([A-Za-z_]\w*)=/.exec(text)?.[1];
      if (name) scope.assigned.add(name);
    }
  }
  for (const inner of shell.nested) collect(readShell(inner), scope, depth + 1);
}

const TOO_MUCH: DeleteScanResult = { deletes: true, finding: "too much to read" };

function affordable(words: number, { budget }: Scope): boolean {
  budget.words -= words;
  return budget.words >= 0;
}

/** Scans shell text. `stdin` is a heredoc the text's first commands read. */
function scanShell(text: string, outer: Scope, stdin?: SimpleCommand): DeleteScanResult {
  // Reading takes time by length, whatever the words.
  if (!affordable(text.length / 8, outer)) return TOO_MUCH;
  const shell = readShell(text);
  collect(shell, outer, outer.depth);
  for (const simple of stdin?.heredocs.length ? shell.commands : []) {
    if (simple.pipelineIndex > 0 || simple.heredocs.length > 0) continue;
    simple.heredocs = stdin!.heredocs;
    simple.heredocExpands = stdin!.heredocExpands;
  }
  return scanCommands(shell, outer);
}

function scanCommands(shell: ShellText, outer: Scope): DeleteScanResult {
  if (outer.depth > MAX_DEPTH) return { deletes: true, finding: "nested too deeply to read" };
  const unread = unreadWord(shell.commands);
  if (unread) return unread;
  const functions = new Map(outer.functions);
  for (const [name, body] of functionBodies(shell)) functions.set(name, body);
  const scope: Scope = { ...outer, functions };
  const inside: Scope = { ...scope, depth: scope.depth + 1 };
  for (const inner of shell.nested) {
    const result = scanCommands(readShell(inner), inside);
    if (result.deletes) return result;
  }
  for (const simple of shell.commands) {
    // In a function, a command with `"$@"` is read where the function is called (analyseCall).
    if (simple.inFunction && simple.words.some(isArguments)) continue;
    const result = analyse(simple, scope);
    if (result.deletes) return result;
  }
  return NO_DELETE;
}

/** A word that cannot be read literally, or that holds a delete word once unquoted. */
function unreadWord(commands: readonly SimpleCommand[]): DeleteScanResult | null {
  for (const { words, redirects } of commands) {
    for (const word of [...words, ...redirects.flatMap(({ target }) => target ?? [])]) {
      if (word.unreadable) return { deletes: true, finding: word.unreadable };
      const mention = mentionedDelete(word.text);
      if (mention)
        return { deletes: true, finding: `mentions ${mention}: ${word.text.slice(0, 180)}` };
    }
  }
  return null;
}

const isArguments = ({ text }: Word) => text === "$@" || text === "${@}";

const OPENS = new Set(["if", "while", "until", "for", "select", "case", "repeat"]);
const LOOPS = new Set(["while", "until", "for", "repeat"]);
const CLOSES = new Set(["fi", "done", "esac"]);

/** What each function does with `"$@"`. */
function functionBodies({ commands, functions }: ShellText): Map<string, FunctionBody | null> {
  const bodies = new Map<string, FunctionBody | null>();
  for (const { name, from, to } of functions) {
    // Two functions of one name: what a call runs is unclear.
    bodies.set(name, bodies.has(name) ? null : { runs: argumentRuns(commands.slice(from, to)) });
  }
  return bodies;
}

/** The commands of a body that use `"$@"`, with how many arguments are gone by then. */
function argumentRuns(body: readonly SimpleCommand[]): FunctionBody["runs"] {
  const runs: Array<{ simple: SimpleCommand; dropped: number | null }> = [];
  let dropped: number | null = 0;
  let open = 0;
  for (const simple of body) {
    const words = texts(simple.words);
    if (OPENS.has(words[0] ?? "")) open++;
    if (CLOSES.has(words[0] ?? "")) open--;
    const shifted = argumentsDropped(words, open > 0 || simple.conditional === true);
    dropped = dropped === null || shifted === null ? null : dropped + shifted;
    if (simple.words.some(isArguments)) runs.push({ simple, dropped });
  }
  // An unclear `shift` in a loop also counts for the commands before it.
  const looped = body.some(({ words }) => LOOPS.has(words[0]?.text ?? ""));
  return looped && dropped === null ? runs.map(({ simple }) => ({ simple, dropped })) : runs;
}

/** What `shift` drops; null when that depends on something, or when `set --` replaces them all. */
function argumentsDropped(words: readonly string[], conditional: boolean): number | null {
  if (words[0] === "set" && words.includes("--")) return null;
  const at = words.indexOf("shift");
  if (at < 0) return 0;
  const count = Number(words[at + 1] ?? 1);
  return at === 0 && !conditional && Number.isInteger(count) ? count : null;
}

/** Commands longer than this are not scanned and ask. */
export const MAX_SCAN_LENGTH = 16_384;

function found(words: readonly Word[], start = 0): DeleteScanResult {
  return {
    deletes: true,
    finding: words
      .slice(start)
      .map((word) => word.text)
      .join(" ")
      .slice(0, 200),
  };
}

/** The verb a word names: no leading backslash, no path prefix, lower-cased for matching. */
function verbOf(word: Word): string {
  const text = word.text.replace(/^\\+/, "");
  const slash = text.lastIndexOf("/");
  return (slash >= 0 ? text.slice(slash + 1) : text).toLowerCase();
}

function analyse(simple: SimpleCommand, scope: Scope): DeleteScanResult {
  const length = simple.words.reduce((sum, { text }) => sum + text.length, 0);
  if (!affordable(simple.words.length + 1 + length / 8, scope)) return TOO_MUCH;
  if (emptiesFile(simple)) return { deletes: true, finding: "empties a file" };
  return analyseFrom(simple, commandWord(simple), scope);
}

/** `> file`, `: > file` and `cat /dev/null > file` do nothing but empty the file. */
function emptiesFile({ words, redirects, heredocs, ofGroup }: SimpleCommand): boolean {
  if (ofGroup || heredocs.length > 0) return false;
  const writes = redirects.some(({ op, target }) => /^>\|?$/.test(op) && !isDevice(target?.text));
  const text = words.map((word) => word.text).join(" ");
  return (
    writes && /^(?:(?:do|then|else)(?: |$))?(?:|:|true|cat \/dev\/null|echo -n|printf )$/.test(text)
  );
}

const isDevice = (file: string | undefined) => file?.startsWith("/dev/") ?? true;

/** Where the command word stands, after reserved words and assignments. */
function commandWord({ words }: SimpleCommand): number {
  let index = 0;
  while (index < words.length) {
    const { text } = words[index]!;
    if (text === "repeat") index += 2;
    // zsh: `if [[ -d x ]] command`.
    else if (text === "[[") index = afterTest(words, index);
    else if (KEYWORD_PREFIXES.has(text) || /^[A-Za-z_][A-Za-z0-9_]*=/.test(text)) index++;
    else break;
  }
  return index;
}

function afterTest(words: readonly Word[], start: number): number {
  const end = words.findIndex(({ text }, at) => at > start && text === "]]");
  return end < 0 ? words.length : end + 1;
}

function analyseFrom(simple: SimpleCommand, start: number, scope: Scope): DeleteScanResult {
  const { words } = simple;
  if (start >= words.length) return NO_DELETE;
  const first = words[start]!;
  const value = first.dynamic ? literalWords(first, scope) : null;
  if (value) {
    const named = [...words.slice(0, start), ...value, ...words.slice(start + 1)];
    return analyseFrom({ ...simple, words: named }, start, scope);
  }
  // `$HOME/bin/tool`: the folder is unknown, the program is not.
  if ((first.dynamic && !isScriptPath(first.text)) || first.processSubstitution) {
    return { deletes: true, finding: `runs a command named by an expansion: ${first.text}` };
  }
  // A glob or a character outside printable ASCII in the command word is not read literally.
  if (!first.dynamic && first.text !== "[" && /[*?[\]]|[^\x20-\x7e]/.test(first.text)) {
    return { deletes: true, finding: `runs a command word it cannot read: ${first.text}` };
  }
  if (scope.functions.has(first.text)) return analyseCall(simple, start, scope);
  const verb = verbOf(first);
  if (WRAPPERS.has(verb)) return analyseWrapped(verb, simple, start, scope);
  const own = scope.written.get(fileKey(first.text));
  if (own !== undefined && isScriptPath(first.text)) return ownScript(first.text, own, scope);
  return analyseVerb(verb, simple, start, scope);
}

/** What `nice`, `env`, `xargs` and the like run. */
function analyseWrapped(
  verb: string,
  simple: SimpleCommand,
  start: number,
  scope: Scope,
): DeleteScanResult {
  const { words } = simple;
  const next = skipWrapperOptions(verb, words, start + 1);
  const options = words.slice(start + 1, next).map(({ text }) => text);
  // `command -v x` only looks a name up; `env -S` and `npx -c` run a string.
  if (verb === "command" && options.some((text) => /^-[vV]+$/.test(text))) return NO_DELETE;
  if (options.some((text) => (verb === "env" ? /^-\w*S/ : /^(?:-c|--call)$/).test(text)))
    return found(words, start);
  if (next >= words.length && verb !== "xargs") return bareWrapper(verb, simple, start, scope);
  if (verb !== "xargs") {
    const bare = /^(?:npx|bunx|uvx|pipx)$/.test(verb) ? withoutVersion(simple, next) : simple;
    return analyseFrom(bare, next, scope);
  }
  // The text that stands for each input: `xargs -I{} sh -c '{}'` runs the input.
  const flag = options.findIndex((text) => /^-[IJ]/.test(text));
  const token = flag < 0 ? "" : options[flag]!.slice(2) || (options[flag + 1] ?? "");
  const fill = (word: Word): Word => ({
    text: word.text.replaceAll(token, "$XARGS_INPUT"),
    dynamic: true,
    processSubstitution: word.processSubstitution,
  });
  const filled = words.map((word, at) =>
    at >= next && token !== "" && word.text.includes(token) ? fill(word) : word,
  );
  return analyseFrom({ ...simple, words: filled, viaXargs: token === "" }, next, scope);
}

/** A wrapper with nothing to run: `sudo -s` starts a shell, which reads what comes in. */
function bareWrapper(
  verb: string,
  simple: SimpleCommand,
  start: number,
  scope: Scope,
): DeleteScanResult {
  const options = texts(simple.words.slice(start + 1));
  const shell =
    /^(?:sudo|doas)$/.test(verb) &&
    options.some((text) => /^-[A-Za-z]*[si]|^--(?:shell|login)$/.test(text));
  if (shell && simple.heredocs.length > 0)
    return scanHeredocs(simple, { ...scope, depth: scope.depth + 1 });
  const fed = simple.pipelineIndex > 0 || simple.heredocs.length > 0;
  return shell || fed || simple.viaXargs ? found(simple.words, start) : NO_DELETE;
}

/** `npx prettier@3` runs prettier. */
function withoutVersion(simple: SimpleCommand, at: number): SimpleCommand {
  const words = [...simple.words];
  const program = words[at];
  if (program) words[at] = { ...program, text: program.text.replace(/(.)@[\w.^~-]+$/, "$1") };
  return { ...simple, words };
}

// Expansions that may give several words, so the ones after them have no fixed place.
const MANY_WORDS = /^\$\{\(|\[[@*]\]|^\$\{?[@*]/;

/** A call of a function: each command of its body that uses `"$@"`, on the words passed. */
function analyseCall(simple: SimpleCommand, start: number, scope: Scope): DeleteScanResult {
  const body = scope.functions.get(simple.words[start]!.text);
  if (!body || scope.depth > MAX_DEPTH) return found(simple.words, start);
  const args = simple.words.slice(start + 1);
  for (const { simple: inner, dropped } of body.runs) {
    if (dropped === null || args.slice(0, dropped).some((word) => MANY_WORDS.test(word.text)))
      return found(simple.words, start);
    if (args.length > scope.budget.words) return found(simple.words, start);
    const words = inner.words.flatMap((word) => (isArguments(word) ? args.slice(dropped) : word));
    const result = analyse({ ...inner, words }, { ...scope, depth: scope.depth + 1 });
    if (result.deletes) return result;
  }
  return NO_DELETE;
}

/** Running a file this same command wrote: read as shell and as any other language. */
function ownScript(name: string, text: string | null, scope: Scope): DeleteScanResult {
  const known = scope.scripts.get(name);
  if (known) return known;
  // Set first, so a script that runs itself ends.
  scope.scripts.set(name, NO_DELETE);
  let result: DeleteScanResult = NO_DELETE;
  if (text === null || INLINE_DELETE.test(text)) {
    result = { deletes: true, finding: `runs ${name}, written earlier in this command` };
  } else if (!/^#!.*\b(?:node|python[\d.]*|ruby|perl|php|deno|bun|tsx)\b/.test(text)) {
    result = scanShell(text, { ...scope, depth: scope.depth + 1 });
  }
  scope.scripts.set(name, result);
  return result;
}

function analyseVerb(
  verb: string,
  simple: SimpleCommand,
  start: number,
  scope: Scope,
): DeleteScanResult {
  const { words } = simple;
  const args = words.slice(start + 1);
  if (DELETE_VERBS.has(verb) || (RUNS_OTHER_TEXT.has(verb) && !activates(args)))
    return found(words, start);
  if (Object.hasOwn(VERB_RULES, verb) && VERB_RULES[verb]!(args)) return found(words, start);
  if (SHELLS.has(verb)) return shellScan(simple, start, scope);
  if (SCRIPT_INTERPRETERS.has(verb)) return interpreterScan(simple, start, scope);
  if (Object.hasOwn(VERB_SCANS, verb)) return VERB_SCANS[verb]!(simple, start, scope);
  if (DATA_COMMANDS.has(verb)) return fileRunnerDeletes(verb, simple, start, scope);
  return programScan(verb, simple, start, scope);
}

/** `open x.command` and `psql -f x.sql` run a file this command may have written. */
function fileRunnerDeletes(
  verb: string,
  { words, redirects }: SimpleCommand,
  start: number,
  scope: Scope,
): DeleteScanResult {
  if (!/^(?:open|psql|mysql|sqlite3)$/.test(verb)) return NO_DELETE;
  const files = [...words.slice(start + 1), ...redirects.flatMap(({ target }) => target ?? [])];
  return files.some((word) => ownTextDeletes(word, scope)) ? found(words, start) : NO_DELETE;
}

type VerbScan = (simple: SimpleCommand, start: number, scope: Scope) => DeleteScanResult;

const VERB_SCANS: Record<string, VerbScan> = {
  git: gitScan,
  find: findScan,
  ssh: sshScan,
  trap: trapScan,
  for: loopScan,
  foreach: loopScan,
  select: loopScan,
  case: () => NO_DELETE,
  function: () => NO_DELETE,
};

function gitScan(simple: SimpleCommand, start: number, scope: Scope): DeleteScanResult {
  const args = simple.words.slice(start + 1).flatMap((arg) => literalWords(arg, scope) ?? arg);
  const deletes = gitDeletes(texts(args), { viaXargs: simple.viaXargs });
  return deletes ? found(simple.words, start) : NO_DELETE;
}

/** `for x in ...`, or `for x` alone; zsh also allows `for x (...) command`, which is not read. */
function loopScan({ words }: SimpleCommand, start: number): DeleteScanResult {
  const head = texts(words.slice(start + 1));
  const read = head.length <= 1 ? !head[0]?.includes("(") : head.slice(1, 6).includes("in");
  return read ? NO_DELETE : found(words, start);
}

function programScan(
  verb: string,
  simple: SimpleCommand,
  start: number,
  scope: Scope,
): DeleteScanResult {
  const { words } = simple;
  const args = words.slice(start + 1);
  if (args.some((word) => ownTextDeletes(word, scope))) return found(words, start);
  if (CODE_COMMANDS.has(verb))
    return deleteOption(texts(args)) || nonOptions(args).some(({ text }) => namesDelete([text]))
      ? found(words, start)
      : NO_DELETE;
  if (TOOLS.has(verb)) return toolScan(verb, simple, start, scope);
  // A script already on disk is a known limit; any other name nobody here knows asks.
  if (isScriptPath(words[start]!.text))
    return namesDelete(texts(args)) ? found(words, start) : NO_DELETE;
  return { deletes: true, finding: `runs a program it does not know: ${verb.slice(0, 80)}` };
}

const texts = (words: readonly Word[]) => words.map(({ text }) => text);

/** `source .venv/bin/activate` only sets variables. */
const activates = (args: readonly Word[]) => /(?:^|\/)bin\/activate$/.test(args[0]?.text ?? "");

function toolScan(
  verb: string,
  simple: SimpleCommand,
  start: number,
  scope: Scope,
): DeleteScanResult {
  const { words } = simple;
  const args = words.slice(start + 1);
  const operands = texts(nonOptions(args));
  // The first operand says what the tool does; hidden, it may delete.
  if (simple.viaXargs && operands.length === 0) return found(words, start);
  const verbAt = args.findIndex(
    ({ text }, at) => !text.startsWith("-") && !args[at - 1]?.text.startsWith("-"),
  );
  if (/^[$`]/.test(args[verbAt]?.text ?? "")) return found(words, start);
  const inner = CONTAINER_TOOLS.has(verb) ? containerCommand(args) : null;
  if (inner !== null) return containerScan(simple, start, inner, scope);
  if (Object.hasOwn(RUN_WORDS, verb)) {
    const at = runWord(args, RUN_WORDS[verb]!);
    if (at >= 0) return analyseFrom(simple, skipWrapperOptions(verb, words, start + at + 2), scope);
  }
  return namesDelete(operands) || deleteOption(texts(args)) ? found(words, start) : NO_DELETE;
}

/** `exec` in `pnpm -C x --filter y exec z`; not the `x` in `npm view x`. */
function runWord(args: readonly Word[], runs: readonly string[]): number {
  for (const [at, { text }] of args.entries()) {
    if (runs.includes(text)) return at;
    const before = args[at - 1]?.text ?? "";
    const passed = /^-|^(?:workspace|workspaces|foreach|recursive|tool)$/;
    if (!passed.test(text) && !passed.test(before)) return -1;
  }
  return -1;
}

/** Options of `docker exec` and `docker run` that take no value. */
const CONTAINER_FLAG =
  /^(?:-[itdTPq]+|--(?:rm|init|privileged|tty|interactive|detach|no-deps|no-TTY|quiet|publish-all|service-ports|read-only|build|stdin)|--[\w-]+=.*|-[ewupv].+)$/;

/** Where the command inside a container starts among `args`; null when nothing runs in one. */
function containerCommand(args: readonly Word[]): number | null {
  const exec = args.findIndex(({ text }) => text === "exec" || text === "run");
  if (exec < 0 || exec > 20) return null;
  const separator = args.findIndex(({ text }, at) => at > exec && text === "--");
  if (separator >= 0) return separator + 1;
  let index = exec + 1;
  while (index < args.length && args[index]!.text.startsWith("-")) {
    index += CONTAINER_FLAG.test(args[index]!.text) ? 1 : 2;
  }
  // Past the container or the image.
  return index + 1;
}

function containerScan(
  simple: SimpleCommand,
  start: number,
  inner: number,
  scope: Scope,
): DeleteScanResult {
  const { words } = simple;
  const args = words.slice(start + 1);
  const first = start + 1 + inner;
  // `--entrypoint sh image -c '...'` runs that program with the words after the image.
  const entry = args.findIndex(({ text }) => /^--entrypoint(?:=|$)/.test(text));
  if (entry >= 0 && entry < inner) {
    const { text } = args[entry]!;
    const program = text.includes("=")
      ? { ...args[entry]!, text: text.slice(text.indexOf("=") + 1) }
      : args[entry + 1]!;
    return analyseFrom({ ...simple, words: [program, ...words.slice(first)] }, 0, scope);
  }
  // An image's own program, with options for it.
  if (first >= words.length || words[first]!.text.startsWith("-")) return NO_DELETE;
  // A shell on a terminal reads what a person types.
  const terminal = args.slice(0, inner).some(({ text }) => /^-\w*t\w*$|^--tty$/.test(text));
  if (terminal && first === words.length - 1 && SHELLS.has(verbOf(words[first]!))) return NO_DELETE;
  return analyseFrom(simple, first, scope);
}

/** `trap 'commands' EXIT`: the first argument is shell text. */
function trapScan({ words }: SimpleCommand, start: number, scope: Scope): DeleteScanResult {
  const script = words[start + 1]?.text ?? "";
  if (/^-\w?$/.test(script)) return NO_DELETE;
  return scanShell(script, { ...scope, depth: scope.depth + 1 });
}

const SOURCE_FILE =
  /\.(?:sh|bash|zsh|fish|py|[cm]?[jt]sx?|rb|pl|php|lua|swift|go|java|kts?|scala|rs|c|cc|cpp|mk|applescript|scpt|command|gradle|sql|jar)$/i;

/** A source file this command wrote, whose text deletes or is not shown. */
function ownTextDeletes(word: Word, scope: Scope): boolean {
  const own = scope.written.get(fileKey(word.text));
  if (own === undefined || !SOURCE_FILE.test(word.text)) return false;
  return own === null || !affordable(own.length / 8, scope) || INLINE_DELETE.test(own);
}

const SSH_WITH_VALUE = /^-[bcDEeFIiJLlmOopQRSWw]$/;

/** `ssh host command`: the words after the host are shell text on the other computer. */
function sshScan(simple: SimpleCommand, start: number, scope: Scope): DeleteScanResult {
  const { words, heredocs } = simple;
  let index = start + 1;
  while (index < words.length && words[index]!.text.startsWith("-")) {
    index += SSH_WITH_VALUE.test(words[index]!.text) ? 2 : 1;
  }
  const remote = texts(words.slice(index + 1)).join(" ");
  const inside: Scope = { ...scope, depth: scope.depth + 1 };
  if (remote.trim() !== "") return scanShell(remote, inside, simple);
  // Without a command, the other computer's shell runs what comes in.
  if (heredocs.length === 0) return found(words, start);
  return scanHeredocs(simple, inside);
}

function scanHeredocs({ heredocs }: SimpleCommand, scope: Scope): DeleteScanResult {
  for (const heredoc of heredocs) {
    const result = scanShell(heredoc, scope);
    if (result.deletes) return result;
  }
  return NO_DELETE;
}

const STDIN_FILE = /^(?:-|\/dev\/stdin|\/dev\/fd\/0)$/;

/** Where the script a shell runs stands, past its options; -1 when it reads its input. */
function shellScript(args: readonly Word[]): number {
  for (let index = 0; index < args.length; index++) {
    const { text } = args[index]!;
    if (/^-[A-Za-z]*s[A-Za-z]*$/.test(text) || STDIN_FILE.test(text)) return -1;
    // `-o pipefail`, `-euo pipefail` and `--rcfile x` take a value.
    if (/^[-+][A-Za-z]*[oO]$|^--(?:rcfile|init-file)$/.test(text)) index++;
    else if (!/^[-+]./.test(text)) return index;
  }
  return -1;
}

function shellScan(simple: SimpleCommand, start: number, scope: Scope): DeleteScanResult {
  const { words } = simple;
  const args = words.slice(start + 1);
  const inside: Scope = { ...scope, depth: scope.depth + 1 };
  const fileAt = shellScript(args);
  const inline = args.findIndex((word) => /^-[A-Za-z]*c[A-Za-z]*$/.test(word.text));
  // After the script, `-c` is the script's own option.
  if (inline >= 0 && (fileAt < 0 || inline < fileAt)) {
    const script = args[inline + 1];
    return script ? scanShell(script.text, inside, simple) : found(words, start);
  }
  if (args.some((word) => word.processSubstitution)) return found(words, start);
  if (args.length === 1 && /^--(?:version|help)$/.test(args[0]!.text)) return NO_DELETE;
  const file = args[fileAt];
  if (file) {
    const own = scope.written.get(fileKey(file.text));
    if (own !== undefined) return ownScript(file.text, own, scope);
    if (/[*?[]/.test(file.text) && wroteUnseen(scope)) return found(words, start);
    return file.dynamic && !isScriptPath(file.text) ? found(words, start) : NO_DELETE;
  }
  // No script argument: the shell reads its commands from stdin.
  if (simple.heredocs.length > 0) return scanHeredocs(simple, inside);
  return { deletes: true, finding: `pipes commands into ${verbOf(words[start]!)}` };
}

/** An option value, module or argument that names a script nobody saw, such as `--import x.mjs`. */
function unseenScript(args: readonly Word[], verb: string, scope: Scope): boolean {
  return args.some(({ text }) => {
    const own = scope.written.get(fileKey(text));
    if (own === undefined || (!SOURCE_FILE.test(text) && /\.\w+$/.test(text))) return false;
    return own === null || !affordable(own.length / 8, scope) || scriptDeletes(verb, own);
  });
}

/** This command saved a script, or a file without an extension, whose text it does not show. */
const wroteUnseen = ({ written }: Scope) =>
  [...written].some(
    ([key, text]) => text === null && (SOURCE_FILE.test(key) || !/\.\w+$/.test(key)),
  );

function interpreterScan(simple: SimpleCommand, start: number, scope: Scope): DeleteScanResult {
  const { words } = simple;
  const verb = verbOf(words[start]!);
  const args = words.slice(start + 1);
  if (verb === "bun" && args[0]?.text === "x")
    return analyseFrom(simple, skipWrapperOptions("bunx", words, start + 2), scope);
  const code = inlineCode(verb, args);
  if (code.some((word) => codeDeletes(verb, word))) return found(words, start);
  // After the script, `-c`, `-e` and `-p` are the script's own options.
  const scriptIndex = scriptAt(verb, args);
  const codeFirst =
    verb.endsWith("awk") || scriptIndex < 0 || args.indexOf(code[0]!) <= scriptIndex;
  if (code.length > 0 && codeFirst) return NO_DELETE;
  if (unseenScript(args, verb, scope)) return found(words, start);
  const moduleRun = moduleVerdict(args);
  if (moduleRun !== null) return moduleRun ? found(words, start) : NO_DELETE;
  if (args.some((word) => word.processSubstitution)) return found(words, start);
  if (args.length === 1 && /^(?:-v|-V|--version|--help)$/.test(args[0]!.text)) return NO_DELETE;
  // A lone `-` reads the script from stdin; the words after it are its arguments.
  const file = args[scriptIndex];
  if (file && !STDIN_FILE.test(file.text)) return scriptFileScan(file, simple, start, scope);
  // Code from stdin: a heredoc whose text passes, or else a pipe or redirect that cannot be read.
  if (simple.heredocs.length === 0) return found(words, start);
  return simple.heredocs.some(
    (body) => scriptDeletes(verb, body) || (simple.heredocExpands && hidesCode(body)),
  )
    ? found(words, start)
    : NO_DELETE;
}

function scriptFileScan(
  file: Word,
  simple: SimpleCommand,
  start: number,
  scope: Scope,
): DeleteScanResult {
  const { words } = simple;
  const name = literalWords(file, scope)?.[0] ?? file;
  const own = scope.written.get(fileKey(name.text)) ?? scope.written.get(fileKey(file.text));
  const written = [name, file].some(({ text }) => scope.written.has(fileKey(text)));
  if (own) return scriptDeletes(verbOf(words[start]!), own) ? found(words, start) : NO_DELETE;
  // A script already on disk passes, by name or through a variable. One this command wrote
  // without showing its text asks, and so does a variable that could name one.
  const unseen = (name.dynamic || /[*?[]/.test(name.text)) && wroteUnseen(scope);
  if (written || unseen) return found(words, start);
  // `bun remove x` and `deno clean` are commands of the program itself.
  const firstOperand = /^(?:bun|deno)$/.test(verbOf(words[start]!)) ? 0 : 1;
  return namesDelete(texts(nonOptions(words.slice(start + 1))).slice(firstOperand))
    ? found(words, start)
    : NO_DELETE;
}

/** `python -m pip uninstall x` deletes; other modules do not; null when no `-m`. */
function moduleVerdict(args: readonly Word[]): boolean | null {
  const at = args.findIndex((word) => word.text === "-m");
  return at < 0 ? null : args[at + 1]?.text === "pip" && namesDelete(texts(args.slice(at + 2)));
}

function findScan(simple: SimpleCommand, start: number, scope: Scope): DeleteScanResult {
  const { words } = simple;
  for (let index = start + 1; index < words.length; index++) {
    const text = words[index]!.text;
    if (text === "-delete") return found(words, start);
    if (["-exec", "-execdir", "-ok", "-okdir"].includes(text)) {
      let end = index + 1;
      while (end < words.length && words[end]!.text !== ";" && words[end]!.text !== "+") end++;
      const inner: SimpleCommand = {
        words: words.slice(index + 1, end).filter((word) => word.text !== "{}"),
        redirects: [],
        heredocs: [],
        pipelineIndex: 0,
      };
      const result = analyseFrom(inner, 0, scope);
      if (result.deletes) return found(words, start);
      index = end;
    }
  }
  return NO_DELETE;
}

type ArgRule = (args: readonly Word[]) => boolean;

const has = (args: readonly Word[], ...values: string[]) =>
  args.some((word) => values.includes(word.text));
const nonOptions = (args: readonly Word[]) => args.filter((word) => !word.text.startsWith("-"));

/** What deletes without a word namesDelete finds. */
const VERB_RULES: Record<string, ArgRule> = {
  rsync: (args) => args.some((word) => /^--(?:del(?:ete.*)?|remove-source-files)$/.test(word.text)),
  tar: (args) =>
    args.some((word) => /^--(?:remove-files|to-command|checkpoint-action)/.test(word.text)),
  zip: (args) => args.some((word) => /^-[A-Za-z]*[md]/.test(word.text)),
  cp: (args) => nonOptions(args)[0]?.text === "/dev/null",
  mv: (args) => args.at(-1)?.text === "/dev/null",
  dd: (args) => args.some((word) => word.text.startsWith("of=")),
  docker: downWithVolumes,
  podman: downWithVolumes,
  npm: (args) => ["un", "unlink", "r"].includes(nonOptions(args)[0]?.text ?? ""),
  pnpm: (args) => nonOptions(args)[0]?.text === "un",
  sed: sedExecutes,
  gsed: sedExecutes,
  terraform: (args) => has(args, "-destroy", "--destroy"),
  tofu: (args) => has(args, "-destroy", "--destroy"),
  // Archiving a worktree or its workspace removes the folder.
  paseo: (args) => has(args, "archive"),
  vorteo: (args) => has(args, "archive"),
  gh: deletesBranch,
  glab: deletesBranch,
  log: (args) => has(args, "erase"),
  // Without `-c` it reads its commands from the input.
  plistbuddy: (args) =>
    !has(args, "-c") || args.some(({ text }) => /^\s*(?:delete|clear)\b/i.test(text)),
};

/** `gh pr merge -d` deletes the branch; `gh repo sync --force` discards its commits. */
function deletesBranch(args: readonly Word[]): boolean {
  if (has(args, "sync") && has(args, "--force")) return true;
  return (
    has(args, "pr", "mr") &&
    has(args, "merge", "close") &&
    args.some(({ text }) => /^-[A-Za-z]*d/.test(text))
  );
}

function downWithVolumes(args: readonly Word[]): boolean {
  return has(args, "down") && has(args, "-v", "--volumes", "--rmi");
}

/**
 * sed runs shell commands through the `e` command or the `e` flag of `s`, so either makes it an
 * interpreter; a script read from a file cannot be checked.
 */
function sedExecutes(args: readonly Word[]): boolean {
  if (args.some((word) => /^(?:-f|--file)/.test(word.text))) return true;
  const scripts: string[] = [];
  for (let index = 0; index < args.length; index++) {
    const text = args[index]!.text;
    if (text === "-e" || text === "--expression") scripts.push(args[++index]?.text ?? "");
    else if (text.startsWith("--expression=")) scripts.push(text.slice("--expression=".length));
  }
  if (scripts.length === 0) {
    const first = args.find((word) => !word.text.startsWith("-"));
    if (first) scripts.push(first.text);
  }
  return scripts.some(sedScriptExecutes);
}

function sedScriptExecutes(script: string): boolean {
  // The `e` command, at the start of a command.
  if (/(?:^|[;\n{}])[ \t]*(?:(?:\d+|\$|\/[^/\n]*\/)[ \t]*)?e(?:\s|;|$)/.test(script)) return true;
  // `s` with an `e` among its flags, for any delimiter.
  const substitution = /s(.)(?:\\.|(?!\1)[^\\])*\1(?:\\.|(?!\1)[^\\])*\1([a-zA-Z0-9]*)/g;
  for (const match of script.matchAll(substitution)) if (match[2]!.includes("e")) return true;
  return false;
}

/** Skips a wrapper's own options; returns where the wrapped command word starts. */
function skipWrapperOptions(verb: string, words: readonly Word[], start: number): number {
  let index = start;
  const withValue: Record<string, string[]> = {
    env: ["-u", "-C", "--unset", "--chdir"],
    time: ["-o", "-f"],
    sudo: ["-u", "-g", "-C", "-h", "-p", "-U", "-r", "-t", "-D"],
    doas: ["-u", "-C"],
    nice: ["-n"],
    ionice: ["-c", "-n", "-p"],
    timeout: ["-s", "-k", "--signal", "--kill-after"],
    stdbuf: ["-i", "-o", "-e"],
    xargs: [
      "-I",
      "-J",
      "-R",
      "-n",
      "-P",
      "-L",
      "-d",
      "-E",
      "-s",
      "-a",
      "--max-args",
      "--max-procs",
    ],
    exec: ["-a"],
    gtimeout: ["-s", "-k", "--signal", "--kill-after"],
    gnice: ["-n"],
    caffeinate: ["-t", "-w"],
    npx: ["-p", "--package", "-w", "--workspace"],
    uvx: ["--from", "--with", "-p", "--python"],
    uv: ["--with", "-p", "--python", "--project", "--directory", "--extra", "--group"],
    pnpm: ["--package"],
    npm: ["-p", "--package", "-w", "--workspace"],
  };
  while (index < words.length) {
    const text = words[index]!.text;
    if (verb === "env" && /^[A-Za-z_][A-Za-z0-9_]*=/.test(text)) {
      index++;
      continue;
    }
    if (!text.startsWith("-") || text === "-" || text === "--") {
      if (text === "--") index++;
      break;
    }
    index += withValue[verb]?.includes(text) ? 2 : 1;
  }
  // timeout's first operand is the duration.
  if (/^g?timeout$/.test(verb) && index < words.length) index++;
  return index;
}
