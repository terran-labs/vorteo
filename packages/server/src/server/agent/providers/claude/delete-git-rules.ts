/**
 * Which git commands delete or discard work. Used twice by the delete scan: on the words of a
 * parsed command, and on the raw text after every `git`, which does not depend on that parse.
 */

// Options before the subcommand that take a separate value.
const GLOBAL_WITH_VALUE = new Set(["-C", "-c", "--git-dir", "--work-tree", "--namespace"]);

const undoes = (args: readonly string[]) => has(args, "--abort", "--skip");

/** Subcommands with a form that deletes; every other known one does not. */
const RULES: Record<string, (args: readonly string[]) => boolean> = {
  clean: () => true,
  rm: () => true,
  "filter-branch": () => true,
  "filter-repo": () => true,
  // `--staged` alone only changes the index.
  restore: (args) => !has(args, "--staged", "-S") || has(args, "--worktree", "-W"),
  reset: (args) => has(args, "--hard", "--merge", "--keep") || args.some(expands),
  checkout: checkoutDiscards,
  switch: (args) =>
    has(args, "--discard-changes", "--force", "--force-create") ||
    flag(args, "fC") ||
    hiddenArg(args),
  // Stopping one of these drops the conflicts already resolved.
  merge: undoes,
  // `--exec` and `bisect run` start another program.
  rebase: (args) => undoes(args) || args.some((arg) => /^(?:-x|--exec)/.test(arg)),
  bisect: (args) => has(args, "run", "reset"),
  "cherry-pick": undoes,
  revert: undoes,
  am: undoes,
  apply: (args) => has(args, "--reverse") || flag(args, "R"),
  // Forcing the copy of a remote branch (`+x:refs/remotes/y`) loses nothing of this repository.
  fetch: (args) =>
    has(args, "--force") ||
    flag(args, "f") ||
    args.some((arg) => arg.startsWith("+") && !arg.includes(":refs/remotes/")),
  notes: (args) => has(args, "remove", "prune"),
  replace: (args) => has(args, "--delete") || flag(args, "d"),
  config: (args) => has(args, "--remove-section", "--unset-all"),
  stash: (args) => has(args, "drop", "clear") || hiddenArg(args),
  worktree: (args) => has(args, "remove", "prune") || flag(args, "B") || hiddenArg(args),
  reflog: (args) => has(args, "delete", "expire") || hiddenArg(args),
  remote: (args) => has(args, "remove", "rm", "prune") || hiddenArg(args),
  submodule: (args) =>
    has(args, "deinit", "foreach", "--force") || flag(args, "f") || hiddenArg(args),
  // `-f`, `-M` and `-C` replace a branch, whose commits may be nowhere else.
  branch: (args) => has(args, "--delete", "--force") || flag(args, "dDfMC") || hiddenArg(args),
  tag: (args) => has(args, "--delete") || flag(args, "d") || hiddenArg(args),
  // A forced push discards commits on the remote.
  push: (args) =>
    args.some((arg) => /^(?:--(?:delete|prune|mirror|force)|[:+])/.test(arg)) ||
    flag(args, "df") ||
    hiddenArg(args),
  "update-ref": (args) => has(args, "-d", "--stdin"),
  "read-tree": (args) => has(args, "--reset", "-u"),
  "checkout-index": (args) => has(args, "--force") || flag(args, "f"),
  lfs: (args) => has(args, "prune"),
  pull: (args) => has(args, "--force") || flag(args, "f"),
  rerere: (args) => has(args, "clear", "forget"),
  "symbolic-ref": (args) => has(args, "--delete") || flag(args, "d"),
  gc: (args) => args.some((arg) => arg.startsWith("--prune")),
  prune: () => true,
};

const HARMLESS = new Set(
  (
    "add annotate archive blame bundle cat-file check-attr check-ignore cherry " +
    "clone column commit commit-graph commit-tree count-objects describe diff diff-files " +
    "diff-index diff-tree fast-export for-each-ref format-patch fsck grep hash-object help " +
    "init interpret-trailers log ls-files ls-remote ls-tree maintenance merge-base merge-file merge-tree " +
    "mktree mv name-rev pack-objects patch-id range-diff repack rev-list rev-parse " +
    "send-email shortlog show show-branch show-ref sparse-checkout stage status stripspace " +
    "update-index var verify-commit verify-pack " +
    "verify-tag version whatchanged write-tree"
  ).split(" "),
);

const has = (args: readonly string[], ...values: string[]) =>
  args.some((arg) => values.includes(arg));
/** A single-dash group holding one of the letters: `-qf` holds `f`. */
const flag = (args: readonly string[], letters: string) =>
  args.some((arg) => new RegExp(`^-[A-Za-z]*[${letters}]`).test(arg));
const expands = (arg: string) => /[$`]/.test(arg);
/** The first argument is an expansion, so it may be the option or verb that deletes. */
const hiddenArg = (args: readonly string[]) => /^[$`]/.test(args[0] ?? "");

/** `git checkout` of paths overwrites them; of a branch it does not. */
function checkoutDiscards(args: readonly string[]): boolean {
  if (has(args, "--", ".", "--force", "--patch", "--ours", "--theirs", "--merge")) return true;
  if (args.some((arg) => arg.startsWith("--conflict") || arg.startsWith("--pathspec"))) return true;
  if (flag(args, "fpm")) return true;
  if (flag(args, "B")) return true;
  const makesBranch = has(args, "--orphan", "--detach") || flag(args, "bt");
  if (makesBranch) return hiddenArg(args);
  const operands = args.filter((arg) => !arg.startsWith("-") || arg === "-");
  return operands.length > 1 || operands.some((arg) => expands(arg) || looksLikePath(arg));
}

/**
 * `src/a.ts`, `./src`, `src/`, `*.ts`, `:/`, or a name that files and folders often have. Any other
 * plain word is taken for a branch.
 */
const looksLikePath = (arg: string) =>
  /^[.:]|\/$|[*?[\]]|\.[A-Za-z]\w*$/.test(arg) ||
  /^(?:packages|src|lib|apps|node_modules)\//.test(arg) ||
  /(?:^|\/)(?:[A-Z]\w*file|LICENSE|README|CHANGELOG|NOTICE|CODEOWNERS|VERSION)$/.test(arg) ||
  /^(?:packages|src|lib|libs|apps?|docs?|tests?|scripts|dist|build|public|assets|config|bin|node_modules)$/.test(
    arg,
  );

/** In raw text, how far after an unknown word a real subcommand is looked for. */
const UNPLACED_WORDS = 5;

interface GitReading {
  /** xargs adds arguments nobody sees here. */
  viaXargs?: boolean;
  /** The words come from raw text, which may be prose about git and not a command. */
  raw?: boolean;
}

/**
 * Why a git command deletes or may delete, or null. `args` are the words after `git`, without
 * quotes. A subcommand that is an expansion, or that is not known, asks.
 */
export function gitDeletes(
  args: readonly string[],
  { viaXargs = false, raw = false }: GitReading = {},
): string | null {
  // An alias can run any shell command (`!...`) and is defined and run in one command line.
  if (args.some((arg) => /^alias\./i.test(arg))) return "defines a git alias";
  let index = 0;
  while (index < args.length && args[index]!.startsWith("-")) {
    index += GLOBAL_WITH_VALUE.has(args[index]!) ? 2 : 1;
  }
  const subcommand = args[index];
  if (subcommand === undefined) return viaXargs ? "runs git commands it cannot see" : null;
  if (expands(subcommand)) return "runs a git command held in a variable";
  const rest = args.slice(index + 1);
  const rule = Object.hasOwn(RULES, subcommand) ? RULES[subcommand]! : null;
  if (rule) return viaXargs || rule(rest) ? `discards work with git ${subcommand}` : null;
  if (HARMLESS.has(subcommand)) return null;
  if (!raw) return `runs git ${subcommand.slice(0, 40)}, which may be an alias`;
  // Prose about git, or a command whose first words were misread.
  const unplaced = rest
    .slice(0, UNPLACED_WORDS)
    .some((arg, at) => Object.hasOwn(RULES, arg) && RULES[arg]!(rest.slice(at + 1)));
  return unplaced ? "runs a git command that cannot be read" : null;
}

const GIT_WORD = /(?<![\w.-])git(?=[ \t])/g;
/** One shell word without its operators; quoted parts are kept whole. */
const WORD = /[ \t]*((?:"(?:[^"\\]|\\[^])*"|'[^']*'|\\[^]|[^\s"'`\\;&|()<>]|(?<!\w)`)+)/y;
/** More git commands than this in one command are not read. */
const MAX_GIT_COMMANDS = 200;
/** Words read after each `git`; the word-by-word scan reads all of them. */
const MAX_GIT_WORDS = 50;

/** The words from `start` to the end of the command. A `$(...)` counts as part of its word. */
function wordsFrom(text: string, start: number): string[] {
  const args: string[] = [];
  let at = start;
  let joined = false;
  while (args.length < MAX_GIT_WORDS) {
    WORD.lastIndex = at;
    const word = WORD.exec(text);
    if (word && joined && !/^[ \t]/.test(word[0])) args[args.length - 1] += word[1]!;
    else if (word) args.push(word[1]!.replace(/['"\\]/g, ""));
    at = word ? WORD.lastIndex : at;
    joined = false;
    if (text[at] === "(" && text[at - 1] === "$") {
      let depth = 0;
      do {
        if (text[at] === "(") depth++;
        if (text[at] === ")") depth--;
        at++;
      } while (depth > 0 && at < text.length);
      joined = true;
    } else if (!word) break;
  }
  return args;
}

/** The same rules on raw text: every `git` in it, in quotes and scripts too. */
export function gitDeletesInText(text: string): string | null {
  let count = 0;
  for (const match of text.matchAll(GIT_WORD)) {
    if (++count > MAX_GIT_COMMANDS) return "runs too many git commands to read";
    const args = wordsFrom(text, match.index + 3);
    const before = text.slice(Math.max(0, match.index - 80), match.index);
    const finding = gitDeletes(args, {
      viaXargs: /\bxargs\b[^;&|\n]*$/.test(before),
      raw: true,
    });
    if (finding) return finding;
  }
  return null;
}
