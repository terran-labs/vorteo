import type { Word } from "./shell-words.js";

/** What deletes in a script of another language, and where a command line holds such a script. */

export const SCRIPT_INTERPRETERS = new Set(
  (
    "python python2 python3 node nodejs perl ruby php deno bun osascript lua rscript " +
    "awk gawk mawk nawk tsx ts-node"
  ).split(" "),
);

// What deletes, or starts another program, in the languages a script may be written in. Matched
// without a call's parentheses where possible: `map(os.remove, files)` deletes too. A call on a
// number, such as `items.remove(1)`, only changes a list.
export const INLINE_DELETE = new RegExp(
  [
    "\\b(?:rm|rmdir|unlink|unlinkSync|rmSync|rmdirSync|removedirs|remove_\\w+|rmtree|rm_rf|rm_r|rm_f)\\b",
    "\\b(?:truncate|shred|rimraf|send2trash|shutil|FileUtils|subprocess|child_process|qx)\\b",
    "\\b(?:popen|execSync|execFile\\w*|spawn|spawnSync|execa\\w*|zx|getRuntime|ProcessBuilder)\\b",
    "\\b(?:removeSync|removeItem|emptyDir\\w*|deleteIfExists|deleteRecursively)\\b",
    "\\bimport\\s[^;\\n]{0,200}\\bremove\\b",
    "[.:](?:delete|remove|removeAll|unlink)\\b(?!\\(\\d+\\))",
    "(?<!\\.)\\bremove(?:All)?\\s*\\(",
    "\\bos\\.(?:exec|spawn|remove|system)\\w*",
    "\\bsystem(?:\\s*\\(|\\s+[\"'%[$@])",
    "(?<!\\.)\\bexec\\s*[(\"'[$@]",
    "\\bcp\\.exec|\\bos/exec\\b|\\bexec\\.Command|\\bDeno\\.Command",
    "%x[[({]",
    "\\bmethod\\s*[:=]\\s*[\"'`]DELETE",
    // Opening a file only to empty it.
    "\\bopen\\([^)\\n]{0,120}[\"']w[\"']\\)\\s*\\.close|\\bwriteFile(?:Sync)?\\([^,\\n]{0,120},\\s*(?:\"\"|'')",
  ].join("|"),
  "i",
);

/** Whether a script's text deletes or starts a program, for its language. */
export function scriptDeletes(language: string, text: string): boolean {
  if (INLINE_DELETE.test(text)) return true;
  // AppleScript's `delete` is a plain word; backticks run a program in these three.
  if (language === "osascript") return /\bdelete\b|\bdo shell script\b/i.test(text);
  if (/^(?:perl|ruby|php)$/.test(language)) return text.includes("`");
  // awk pipes text into a shell.
  if (language.endsWith("awk")) return /\|\s*"\s*(?:sh|bash|zsh|xargs)\b/.test(text);
  return false;
}

// `$x`, `$x[1]`, `$x:h` and `${...}`, in any form.
const INNER_BRACES = /\$\{[^{}]*\}/g;
const EXPANSION = /\$[=~^]?(?:\w+|[@*#?])(?:\[[^\]\n]{0,80}\])?(?::[A-Za-z]+)?/g;
const FILLED = "\uFFFC";
const FILLED_STATEMENT = /(?:^|[;\n{}])[ \t]*\uFFFC[ \t\uFFFC]*(?=[;\n{}]|$)/;

/**
 * Code the shell fills in, where nobody sees it here: a substitution, or a statement that is
 * nothing but variables. A variable inside a line of code is a value.
 */
export function hidesCode(code: string): boolean {
  if (/\$\(|`/.test(code)) return true;
  let text = code;
  // From the inside out, for `${x:-${y}}`.
  for (let depth = 0; depth < 5 && text.includes("${"); depth++)
    text = text.replace(INNER_BRACES, FILLED);
  return text.includes("${") || FILLED_STATEMENT.test(text.replace(EXPANSION, FILLED));
}

/** Options that take the next word, which is then not the script. */
function takesValue(verb: string): RegExp {
  if (verb.startsWith("python")) return /^-[WX]$/;
  if (verb === "ruby") return /^-[IrC]$/;
  if (verb === "perl") return /^-I$/;
  if (verb === "osascript") return /^-[ls]$/;
  if (/^(?:node|nodejs|tsx|ts-node|bun)$/.test(verb))
    return /^(?:-[rC]|--(?:require|import|loader|experimental-loader|conditions|env-file|input-type|tsconfig|cwd))$/;
  return /^(?!)/;
}

/** Where the script file stands, or the lone `-` that reads it from the input; -1 when neither. */
export function scriptAt(verb: string, args: readonly Word[]): number {
  const option = takesValue(verb);
  return args.findIndex(
    ({ text }, at) =>
      (text === "-" || !text.startsWith("-")) && !option.test(args[at - 1]?.text ?? ""),
  );
}

function codeFlag(verb: string): RegExp {
  if (verb.startsWith("python")) return /^-[A-Za-z]*c$/;
  if (verb === "perl" || verb === "ruby") return /^-[A-Za-z0-9.]*[eE]$/;
  if (/^(?:node|nodejs|deno|bun|tsx|ts-node)$/.test(verb))
    return /^-(?:e|p|pe)$|^--(?:eval|print)$|^eval$/;
  return /^-[er]$/;
}

/** The code given on the command line: after `-c`, `-e` and the like, or awk's program. */
export function inlineCode(verb: string, args: readonly Word[]): Word[] {
  if (verb.endsWith("awk")) {
    for (let index = 0; index < args.length; index++) {
      const { text } = args[index]!;
      if (/^-[Fv]$/.test(text)) index++;
      else if (/^(?:-f|--file)/.test(text)) return [];
      else if (!text.startsWith("-")) return [args[index]!];
    }
    return [];
  }
  const flag = codeFlag(verb);
  return args.filter(
    ({ text }, at) =>
      flag.test(args[at - 1]?.text ?? "") ||
      // `-e'code'` and `--eval=code` in one word.
      /^-[A-Za-z0-9]{0,4}[ec][^]*[\s(;]|^--(?:eval|print)=/.test(text),
  );
}

export function codeDeletes(verb: string, { text, dynamic }: Word): boolean {
  const code = text.replace(/^--(?:eval|print)=|^-[A-Za-z0-9]{0,4}[ec](?=\$)/, "");
  return (dynamic && hidesCode(code)) || scriptDeletes(verb, text);
}
