/**
 * Reads shell text into words and simple commands for the delete scan (delete-scan.ts), as bash
 * and zsh would split it. It reads; it decides nothing.
 */

export interface Word {
  /** The word with quoting removed. */
  text: string;
  /** Contains an unquoted expansion or substitution, so its value is unknown before it runs. */
  dynamic: boolean;
  /** A process substitution, `<(...)` or `>(...)`. */
  processSubstitution: boolean;
  /** Why the word cannot be read literally, such as ANSI-C escapes; it then counts as a delete. */
  unreadable?: string;
}

export interface SimpleCommand {
  words: Word[];
  /** Redirections with their targets, such as `>` `out.txt` or `<` `input.sh`. */
  redirects: Array<{ op: string; target: Word | null }>;
  /** Heredoc bodies attached to this command. */
  heredocs: string[];
  /** A heredoc body holds an expansion, so the text it gives is not all in the command. */
  heredocExpands?: boolean;
  /** Position in its pipeline: 0 for the first command. */
  pipelineIndex: number;
  /** Only redirections of the `( )` or `{ }` group before it. */
  ofGroup?: boolean;
  /** Stands in the body of a shell function. */
  inFunction?: boolean;
  /** Follows `&&` or `||`, or stands in a group that does, so it may not run. */
  conditional?: boolean;
  /** Runs through xargs, which adds arguments nobody sees here. */
  viaXargs?: boolean;
}

class Untokenizable extends Error {}

/** A shell function and the commands of its `{ }` or `( )` body, as positions in the command list. */
export interface ShellFunction {
  name: string;
  from: number;
  to: number;
}

export interface ShellText {
  commands: SimpleCommand[];
  functions: ShellFunction[];
  /** Shell text inside this text: substitutions and process substitutions. */
  nested: string[];
}

const OPERATOR_START = new Set([";", "&", "|", "(", ")", "{", "}", "\n"]);

/**
 * Splits shell text into simple commands. Throws Untokenizable on unbalanced quotes,
 * substitutions or heredocs.
 */
export function readShell(text: string): ShellText {
  return new ShellTokenizer(text).run();
}

/** Reserved words a command may follow directly. */
const BEFORE_COMMAND = new Set(["if", "then", "elif", "else", "do", "while", "until", "!", "time"]);

const REDIRECT = /^(?:\d*<<<|\d*<<-?|&>>?|\d*>&|\d*<&|\d*>>|\d*>\||\d*<>|\d*>|\d*<)/;

interface PendingHeredoc {
  delimiter: string;
  strip: boolean;
  /** The delimiter is unquoted, so the shell expands the body. */
  expands: boolean;
  command: SimpleCommand;
}

class ShellTokenizer {
  private readonly commands: SimpleCommand[] = [];
  private current = newCommand(0);
  private pipelineIndex = 0;
  private readonly pendingHeredocs: PendingHeredoc[] = [];
  private i = 0;
  private readonly nested: string[] = [];
  private readonly functions: ShellFunction[] = [];
  /** Open braces and parentheses; the ones that start a function body carry it. */
  private readonly groups: Array<ShellFunction | null> = [];
  /** For each open group, whether it follows `&&` or `||`. */
  private readonly conditionalGroups: boolean[] = [];
  private conditionalDepth = 0;
  /** Open `case` statements; their patterns are not commands. */
  private cases = 0;
  private functionName: string | null = null;
  private closedGroup = false;

  constructor(private readonly text: string) {}

  run(): ShellText {
    while (this.i < this.text.length) this.step();
    if (this.pendingHeredocs.length > 0) throw new Untokenizable();
    this.finish(0);
    for (const { from, to } of this.functions) {
      for (const command of this.commands.slice(from, to)) command.inFunction = true;
    }
    return { commands: this.commands, functions: this.functions, nested: this.nested };
  }

  private step(): void {
    const char = this.text[this.i]!;
    if (char === " " || char === "\t") {
      this.i++;
    } else if (char === "\\" && this.text[this.i + 1] === "\n") {
      this.i += 2;
    } else if (char === "\n") {
      this.newline();
    } else if (char === "#" && (this.i === 0 || /[\s;&|)]/.test(this.text[this.i - 1]!))) {
      // Not after `(`: zsh reads `(#q...)` as a glob flag, and what follows it still runs.
      while (this.i < this.text.length && this.text[this.i] !== "\n") this.i++;
    } else if (!this.redirect() && !this.operator(char)) {
      const [word, next] = readWord(this.text, this.i, this.nested);
      if (!word) throw new Untokenizable();
      this.current.words.push(word);
      this.i = next;
      this.caseWord(word);
    }
  }

  /** `case x in` starts patterns, `esac` ends them. */
  private caseWord(word: Word): void {
    const { words } = this.current;
    if (word.text === "esac" && words.length === 1) this.cases = Math.max(0, this.cases - 1);
    if (word.text !== "in" || words.at(-3)?.text !== "case") return;
    this.finish(0);
    this.cases++;
    this.casePattern();
  }

  /** Passes over `a|b)` or `(a|b)`; the commands of the branch follow. */
  private casePattern(): void {
    const start = /(?:\s|#.*)*/y;
    start.lastIndex = this.i;
    this.i += start.exec(this.text)![0].length;
    if (/^esac(?![^\s;&|)])/.test(this.text.slice(this.i, this.i + 5))) return;
    if (this.text[this.i] === "(") this.i++;
    while (this.i < this.text.length) {
      const char = this.text[this.i]!;
      if (char === ")") {
        this.i++;
        return;
      }
      if (char === "|" || /\s/.test(char)) this.i++;
      else {
        const [word, next] = readWord(this.text, this.i, this.nested);
        if (!word) break;
        this.i = next;
      }
    }
    throw new Untokenizable();
  }

  /** `(( ... ))` where a command may stand: arithmetic, with nothing in it that runs by itself. */
  private arithmetic(): boolean {
    if (!this.text.startsWith("((", this.i) || !this.atCommand(["for"])) return false;
    const end = matchParen(this.text, this.i);
    if (matchParen(this.text, this.i + 1) !== end - 1) return false;
    nestedIn(this.text.slice(this.i + 2, end - 1), this.nested, false);
    this.i = end + 1;
    this.finish(0);
    return true;
  }

  /** Only reserved words stand before this point of the command. */
  private atCommand(also: readonly string[] = []): boolean {
    return this.current.words.every(({ text }) => BEFORE_COMMAND.has(text) || also.includes(text));
  }

  private newline(): void {
    this.i++;
    if (this.pendingHeredocs.length > 0) {
      this.i = readHeredocBodies(this.text, this.i, this.pendingHeredocs, this.nested);
    }
    this.closedGroup = false;
    this.finish(0);
  }

  /** Redirections, including here-strings and heredocs. */
  private redirect(): boolean {
    const rest = this.text.slice(this.i);
    const match = REDIRECT.exec(rest);
    if (!match || rest.startsWith("<(") || rest.startsWith(">(")) return false;
    const op = match[0].replace(/^\d+/, "");
    this.i += match[0].length;
    while (this.text[this.i] === " " || this.text[this.i] === "\t") this.i++;
    const start = this.i;
    const [target, next] = readWord(this.text, start, this.nested);
    this.i = next;
    if (op === "<<" || op === "<<-") {
      if (!target) throw new Untokenizable();
      this.pendingHeredocs.push({
        expands: !/['"\\]/.test(this.text.slice(start, next)),
        delimiter: target.text,
        strip: op === "<<-",
        command: this.current,
      });
    } else if (op === "<<<") {
      if (target) this.nested.push(target.text);
    } else {
      if (this.closedGroup && this.current.words.length === 0) this.current.ofGroup = true;
      this.current.redirects.push({ op, target });
    }
    return true;
  }

  private operator(char: string): boolean {
    if (!OPERATOR_START.has(char)) return false;
    const next = this.text[this.i + 1];
    // `{1..9}` and `{}` among the arguments are words.
    if (char === "{" && next && !/\s/.test(next) && !this.atCommand()) return false;
    if (this.arithmetic()) return true;
    if (char === "(" && next === ")") {
      // `name() {`: a function definition. Its body follows and is read like any other command.
      this.i += 2;
      this.functionName = this.current.words.at(-1)?.text ?? null;
      this.current = newCommand(0);
      return true;
    }
    this.closedGroup = char === ")" || char === "}";
    if (char === "{" || char === "(") {
      this.i++;
      this.openGroup();
    } else if (this.closedGroup) {
      this.i++;
      if (this.conditionalGroups.pop()) this.conditionalDepth--;
      this.finish(0);
      const body = this.groups.pop();
      if (body) this.functions.push({ ...body, to: this.commands.length });
    } else this.separator(char, next);
    return true;
  }

  /** `;`, `&`, `|`, their doubled forms, and the ends of a `case` branch. */
  private separator(char: string, next: string | undefined): void {
    const branch = char === ";" && (next === ";" || (this.cases > 0 && /[&|]/.test(next ?? "")));
    const pipe = char === "|" && next !== "|";
    const list = char !== ";" && next === char;
    this.i += branch || list || (pipe && next === "&") ? 2 : 1;
    this.finish(pipe ? this.pipelineIndex + 1 : 0);
    if (list) this.current.conditional = true;
    if (branch && this.cases > 0) this.casePattern();
  }

  private openGroup(): void {
    const { words } = this.current;
    // `function name {`, or the name before `()`.
    const name = words[0]?.text === "function" ? (words[1]?.text ?? null) : this.functionName;
    this.functionName = null;
    const conditional = this.current.conditional === true;
    this.conditionalGroups.push(conditional);
    if (conditional) this.conditionalDepth++;
    this.finish(0);
    const from = this.commands.length;
    this.groups.push(name === null ? null : { name, from, to: from });
  }

  private finish(nextPipelineIndex: number): void {
    const { current } = this;
    if (current.words.length > 0 || current.redirects.length > 0 || current.heredocs.length > 0) {
      this.commands.push(current);
      this.functionName = null;
    }
    this.pipelineIndex = nextPipelineIndex;
    this.current = newCommand(nextPipelineIndex);
    if (this.conditionalDepth > 0) this.current.conditional = true;
  }
}

function newCommand(pipelineIndex: number): SimpleCommand {
  return { words: [], redirects: [], heredocs: [], pipelineIndex };
}

function readHeredocBodies(
  text: string,
  start: number,
  pending: PendingHeredoc[],
  nested: string[],
): number {
  let i = start;
  while (pending.length > 0) {
    const { delimiter, strip, expands, command } = pending.shift()!;
    const lines: string[] = [];
    let closed = false;
    while (i <= text.length) {
      const end = text.indexOf("\n", i);
      const line = text.slice(i, end === -1 ? text.length : end);
      i = end === -1 ? text.length + 1 : end + 1;
      if ((strip ? line.replace(/^\t+/, "") : line) === delimiter) {
        closed = true;
        break;
      }
      lines.push(line);
      if (end === -1) break;
    }
    if (!closed) throw new Untokenizable();
    const body = lines.join("\n");
    command.heredocs.push(body);
    if (expands && /[$`]/.test(body)) {
      command.heredocExpands = true;
      heredocSubstitutions(body, nested);
    }
  }
  return Math.min(i, text.length);
}

/** The substitutions in an unquoted heredoc run; its quotes are ordinary characters. */
function heredocSubstitutions(body: string, nested: string[]): void {
  let i = 0;
  while (i < body.length) {
    if (body[i] === "\\") i += 2;
    else if (body[i] === "`") {
      const end = findBacktickEnd(body, i + 1);
      nested.push(body.slice(i + 1, end));
      i = end + 1;
    } else if (body[i] === "$") i = readDollar(body, i, nested, true)[1];
    else i++;
  }
}

interface WordState {
  value: string;
  dynamic: boolean;
  processSubstitution: boolean;
  unreadable?: string;
}

/** Decodes the escapes of a `$'...'` body the way bash does, as far as the scan needs. */
function decodeAnsiC(body: string): string {
  const simple: Record<string, string> = { n: "\n", t: "\t", r: "\r", a: "\x07", b: "\b" };
  return body.replace(
    /\\(x[0-9a-fA-F]{1,2}|u[0-9a-fA-F]{1,4}|U[0-9a-fA-F]{1,8}|[0-7]{1,3}|c.|.)/g,
    (_match, code: string) => {
      const kind = code[0]!;
      if (kind === "x" || kind === "u" || kind === "U") {
        return String.fromCodePoint(Number.parseInt(code.slice(1), 16));
      }
      if (/[0-7]/.test(kind)) return String.fromCharCode(Number.parseInt(code, 8));
      if (kind === "c") return String.fromCharCode(code.charCodeAt(1) & 0x1f);
      return simple[kind] ?? kind;
    },
  );
}

/** Reads one shell word starting at `start`; returns it and the index after it. */
function readWord(text: string, start: number, nested: string[]): [Word | null, number] {
  const state: WordState = { value: "", dynamic: false, processSubstitution: false };
  let i = start;
  while (i < text.length) {
    const next = readWordPart(text, i, nested, state);
    if (next === null) break;
    i = next;
  }
  if (i === start) return [null, i];
  return [
    {
      text: state.value,
      dynamic: state.dynamic,
      processSubstitution: state.processSubstitution,
      ...(state.unreadable ? { unreadable: state.unreadable } : {}),
    },
    i,
  ];
}

function readArray(text: string, start: number, nested: string[], state: WordState): number {
  let i = start;
  while (i < text.length) {
    if (text[i] === ")") return i + 1;
    if (/\s/.test(text[i]!)) {
      i++;
      continue;
    }
    const [word, next] = readWord(text, i, nested);
    if (!word) throw new Untokenizable();
    state.value += ` ${word.text}`;
    state.unreadable ??= word.unreadable;
    i = next;
  }
  throw new Untokenizable();
}

/** A parenthesis or angle bracket: part of the word in a few forms, otherwise its end. */
function readParen(text: string, i: number, nested: string[], state: WordState): number | null {
  const char = text[i]!;
  if ((char === "<" || char === ">") && text[i + 1] === "(") {
    const end = matchParen(text, i + 1);
    nested.push(text.slice(i + 2, end));
    state.value += text.slice(i, end + 1);
    state.processSubstitution = true;
    return end + 1;
  }
  if (char === "(" && /^[A-Za-z_]\w*\+?=$/.test(state.value)) {
    // `NAME=(...)`: an array. Its elements are words, not commands.
    state.dynamic = true;
    return readArray(text, i + 1, nested, state);
  }
  if (char === "(" && state.value === "=") {
    // zsh `=(...)`: a process substitution through a file.
    const end = matchParen(text, i);
    nested.push(text.slice(i + 1, end));
    state.value += text.slice(i, end + 1);
    state.processSubstitution = true;
    return end + 1;
  }
  // `if(...)` and `do(...)`: a subshell.
  if (char === "(" && BEFORE_COMMAND.has(state.value)) return null;
  if (char === "(" && state.value !== "" && text[i + 1] !== ")") {
    // zsh glob qualifiers and groups, `dist*(N)` or `*.(ts|js)`: part of the word. Several words
    // are scanned as shell too, in case this is a command after all.
    const end = matchParen(text, i);
    const inner = text.slice(i + 1, end);
    if (/[\s;&]/.test(inner)) nested.push(inner);
    else nestedIn(inner, nested, false);
    state.value += text.slice(i, end + 1);
    // `(oe:'...':)` and `(.+name)` run code for every file.
    if (/e[:'"{[<]|\+[A-Za-z_]/.test(inner)) {
      state.unreadable = `runs code in a glob qualifier: (${inner.slice(0, 60)})`;
    }
    return end + 1;
  }
  return null;
}

/** Reads one part of a word into `state`; returns the next index, or null at the word's end. */
function readWordPart(text: string, i: number, nested: string[], state: WordState): number | null {
  const char = text[i]!;
  if (" \t\n;&|".includes(char)) return null;
  if ("<>()".includes(char)) return readParen(text, i, nested, state);
  if (char === "\\") {
    // A backslash-newline is a line continuation: bash removes both, joining the word.
    if (text[i + 1] !== "\n") state.value += text[i + 1] ?? "";
    return i + 2;
  }
  if (char === "'") {
    const end = text.indexOf("'", i + 1);
    if (end === -1) throw new Untokenizable();
    state.value += text.slice(i + 1, end);
    return end + 1;
  }
  if (char === "$" && text[i + 1] === "'") {
    const end = findAnsiQuoteEnd(text, i + 2);
    const body = text.slice(i + 2, end);
    // Decoded so the mention check sees what runs. A character given by its number is not read
    // literally; `\n` and `\t` only separate.
    state.value += decodeAnsiC(body);
    if (/\\[xuUc0-7]/.test(body)) state.unreadable = `uses ANSI-C escapes: $'${body.slice(0, 60)}'`;
    return end + 1;
  }
  if (char === '"') {
    return readDoubleQuoted(text, i + 1, nested, (part, isDynamic) => {
      state.value += part;
      if (isDynamic) state.dynamic = true;
    });
  }
  return readUnquotedPart(text, i, nested, state);
}

function readUnquotedPart(text: string, i: number, nested: string[], state: WordState): number {
  const char = text[i]!;
  if (char === "`") {
    const end = findBacktickEnd(text, i + 1);
    nested.push(text.slice(i + 1, end));
    state.value += text.slice(i, end + 1);
    state.dynamic = true;
    return end + 1;
  }
  if (char === "$") {
    const [part, next] = readDollar(text, i, nested, false);
    state.value += part;
    state.dynamic = true;
    return next;
  }
  state.value += char;
  return i + 1;
}

function readDoubleQuoted(
  text: string,
  start: number,
  nested: string[],
  emit: (part: string, dynamic: boolean) => void,
): number {
  let i = start;
  while (i < text.length) {
    const char = text[i]!;
    if (char === '"') return i + 1;
    if (char === "\\") {
      // Inside double quotes too, bash drops a backslash-newline.
      if (text[i + 1] !== "\n") emit(text[i + 1] ?? "", false);
      i += 2;
      continue;
    }
    if (char === "`") {
      const end = findBacktickEnd(text, i + 1);
      nested.push(text.slice(i + 1, end));
      emit(text.slice(i, end + 1), true);
      i = end + 1;
      continue;
    }
    if (char === "$") {
      const [part, next] = readDollar(text, i, nested, true);
      emit(part, true);
      i = next;
      continue;
    }
    emit(char, false);
    i++;
  }
  throw new Untokenizable();
}

/** `$(...)`, `$((...))`, `${...}` or `$name`; returns the text and the next index. */
function readDollar(
  text: string,
  start: number,
  nested: string[],
  quoted: boolean,
): [string, number] {
  const next = text[start + 1];
  if (next === "(") {
    const end = matchParen(text, start + 1);
    const inner = text.slice(start + 2, end);
    // `$((...))` is arithmetic, not a command. `$((a) | b)` is a command.
    const arithmetic = inner.startsWith("(") && matchParen(inner, 0) === inner.length - 1;
    // Either way what is nested in it runs, so arithmetic is still searched for substitutions.
    if (!arithmetic) nested.push(inner);
    else nestedIn(inner, nested, false);
    return [text.slice(start, end + 1), end + 1];
  }
  if (next === "{") {
    const end = nestedIn(text, nested, quoted, start + 2, "}");
    return [text.slice(start, end + 1), end + 1];
  }
  const name = /^[A-Za-z_][A-Za-z0-9_]*|^[0-9@*#?$!-]/.exec(text.slice(start + 1));
  if (!name) return ["$", start + 1];
  return [text.slice(start, start + 1 + name[0].length), start + 1 + name[0].length];
}

/**
 * Reads up to `close` (or the end of the text when none is given), adding the substitutions inside
 * to `nested`. In double quotes a single quote is an ordinary character.
 */
function nestedIn(
  text: string,
  nested: string[],
  quoted: boolean,
  start = 0,
  close?: string,
): number {
  let i = start;
  while (i < text.length) {
    const char = text[i]!;
    if (char === close) return i;
    if (char === "\\") i += 2;
    else if (char === "'" && !quoted) {
      const end = text.indexOf("'", i + 1);
      if (end === -1) throw new Untokenizable();
      i = end + 1;
    } else if (char === '"') i = readDoubleQuoted(text, i + 1, nested, () => {});
    else if (char === "`") {
      const end = findBacktickEnd(text, i + 1);
      nested.push(text.slice(i + 1, end));
      i = end + 1;
    } else if (char === "$") i = readDollar(text, i, nested, quoted)[1];
    else i++;
  }
  if (close) throw new Untokenizable();
  return i;
}

/** The index of the `)` matching the `(` at `open`, skipping quotes and nested parentheses. */
function matchParen(text: string, open: number): number {
  let depth = 0;
  let i = open;
  const heredocs: Array<{ delimiter: string; strip: boolean }> = [];
  const arithmetic = text[open + 1] === "(";
  while (i < text.length) {
    const char = text[i]!;
    if (char === "\n" && heredocs.length > 0) {
      i = skipHeredocs(text, i + 1, heredocs);
      continue;
    }
    if (char === "<" && !arithmetic) {
      const next = heredocStart(text, i, heredocs);
      if (next !== null) {
        i = next;
        continue;
      }
    }
    if (char === "(") depth++;
    if (char === ")" && --depth === 0) return i;
    i = char === "(" || char === ")" ? i + 1 : skipPart(text, i, false);
  }
  throw new Untokenizable();
}

/** At `<<WORD`: notes the heredoc and returns the index after it. */
function heredocStart(
  text: string,
  i: number,
  heredocs: Array<{ delimiter: string; strip: boolean }>,
): number | null {
  if (text.startsWith("<<<", i)) return i + 3;
  const start = /<<(-?)[ \t]*(?:'([^'\n]+)'|"([^"\n]+)"|\\?([\w.-]+))/y;
  start.lastIndex = i;
  const match = start.exec(text);
  if (!match) return null;
  heredocs.push({ delimiter: (match[2] ?? match[3] ?? match[4])!, strip: match[1] === "-" });
  return start.lastIndex;
}

/** The index after the bodies of `heredocs`, whose quotes and parentheses are only text. */
function skipHeredocs(
  text: string,
  start: number,
  heredocs: Array<{ delimiter: string; strip: boolean }>,
): number {
  let i = start;
  for (const { delimiter, strip } of heredocs.splice(0)) {
    for (;;) {
      if (i >= text.length) throw new Untokenizable();
      const end = text.indexOf("\n", i);
      const line = text.slice(i, end === -1 ? text.length : end);
      i = end === -1 ? text.length : end + 1;
      if ((strip ? line.replace(/^\t+/, "") : line) === delimiter) break;
    }
  }
  return i;
}

/**
 * Skips one character, or the quoted or `${...}` part that starts there, without reading what is
 * inside. Each part is passed over once, so nesting costs no more than length.
 */
function skipPart(text: string, i: number, quoted: boolean): number {
  const char = text[i]!;
  if (char === "\\") return i + 2;
  if (char === "`") return findBacktickEnd(text, i + 1) + 1;
  if (char === "'" && !quoted) {
    const end = text.indexOf("'", i + 1);
    if (end === -1) throw new Untokenizable();
    return end + 1;
  }
  if (char === '"') return skipTo('"', text, i + 1, true);
  if (char === "$" && text[i + 1] === "(") return matchParen(text, i + 1) + 1;
  if (char === "$" && text[i + 1] === "{") return skipTo("}", text, i + 2, quoted);
  return i + 1;
}

function skipTo(close: string, text: string, start: number, quoted: boolean): number {
  let i = start;
  while (i < text.length) {
    if (text[i] === close) return i + 1;
    i = skipPart(text, i, quoted);
  }
  throw new Untokenizable();
}

function findBacktickEnd(text: string, start: number): number {
  let i = start;
  while (i < text.length) {
    if (text[i] === "\\") {
      i += 2;
      continue;
    }
    if (text[i] === "`") return i;
    i++;
  }
  throw new Untokenizable();
}

function findAnsiQuoteEnd(text: string, start: number): number {
  let i = start;
  while (i < text.length) {
    if (text[i] === "\\") {
      i += 2;
      continue;
    }
    if (text[i] === "'") return i;
    i++;
  }
  throw new Untokenizable();
}
