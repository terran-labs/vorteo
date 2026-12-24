import type { SimpleCommand } from "./shell-words.js";

/**
 * The files one command line writes. Running one of them runs text the scan must see, so it is
 * looked up by its last path part: `/tmp/x.sh`, `$D/x.sh` and `./x.sh` after a `cd` are one file.
 */

/** File name to its text when a heredoc gives it, else null. */
export type Written = Map<string, string | null>;

export function fileKey(path: string): string {
  return path.slice(path.lastIndexOf("/") + 1);
}

const programOf = (text: string) => fileKey(text).toLowerCase();

/** Adds every file the commands write, whatever the order. */
export function addWritten(commands: readonly SimpleCommand[], written: Written): void {
  for (const simple of commands) {
    const body = writtenText(simple);
    for (const name of writtenBy(simple)) {
      // A second write to a file (`>>`) leaves its whole text unknown.
      written.set(fileKey(name), written.has(fileKey(name)) ? null : body);
    }
  }
  for (const { words } of commands) {
    const at = words.findIndex(({ text }) => /^(?:cp|mv|ln|install)$/.test(programOf(text)));
    if (at < 0) continue;
    const files = words.slice(at + 1).filter(({ text }) => !text.startsWith("-"));
    const target = files.pop();
    const source = files.map(({ text }) => fileKey(text)).find((key) => written.has(key));
    if (target && source !== undefined) {
      written.set(fileKey(target.text), files.length === 1 ? (written.get(source) ?? null) : null);
    }
  }
}

/** The text `cat > file <<'EOF'` writes, when all of it is in the command. */
function writtenText({ words, heredocs, heredocExpands, redirects }: SimpleCommand): string | null {
  const plain =
    words.length === 1 &&
    programOf(words[0]!.text) === "cat" &&
    redirects.every(({ op }) => op === ">");
  return plain && heredocs.length === 1 && !heredocExpands ? heredocs[0]! : null;
}

/** Redirections, and what a download or `tee` saves. */
function writtenBy(simple: SimpleCommand): string[] {
  const files = simple.redirects.flatMap((redirect) =>
    redirect.target && /^(?:\d*>>?|&>>?|>\|)$/.test(redirect.op) ? [redirect.target.text] : [],
  );
  const words = simple.words.map(({ text }) => text);
  const at = words.findIndex((text) => /^(?:curl|wget|tee|scp)$/.test(programOf(text)));
  if (at >= 0) files.push(...savedBy(programOf(words[at]!), words.slice(at + 1)));
  files.push(...copiedIn(words));
  return files.filter((file) => fileKey(file) !== "" && !file.startsWith("/dev/"));
}

const REMOTE = /^[^/]*:/;

/** Files copied here from another computer, a container or a release. */
function copiedIn(words: readonly string[]): string[] {
  const at = words.findIndex((text) =>
    /^(?:rsync|docker|podman|kubectl|gh)$/.test(programOf(text)),
  );
  if (at < 0) return [];
  const args = words.slice(at + 1);
  if (programOf(words[at]!) === "gh") {
    if (!args.includes("release") || !args.includes("download")) return [];
    return args.flatMap((text, index) => {
      if (/^(?:-[pO]|--(?:pattern|output))$/.test(args[index - 1] ?? "")) return text;
      return /^--(?:pattern|output)=(.+)$/.exec(text)?.[1] ?? [];
    });
  }
  if (programOf(words[at]!) !== "rsync" && !args.includes("cp")) return [];
  const names = args.filter((text) => !text.startsWith("-"));
  const arrives = names.slice(0, -1).some((text) => REMOTE.test(text));
  return arrives ? names.map((text) => text.replace(REMOTE, "")) : [];
}

function savedBy(program: string, args: readonly string[]): string[] {
  if (program === "tee" || program === "scp") {
    // scp names its copy here, or after the remote file: `host:x.sh`.
    return args.filter((text) => !text.startsWith("-")).map((text) => text.replace(/^[^/]*:/, ""));
  }
  const option =
    program === "curl" ? /^-[A-Za-z]*o$|^--output$/ : /^-[A-Za-z]*O$|^--output-document$/;
  const attached =
    program === "curl" ? /^-[A-Za-z]*?o(.+)$|^--output=(.+)$/ : /^-O(.+)$|^--output-document=(.+)$/;
  const saved: string[] = [];
  for (const [index, text] of args.entries()) {
    const joined = attached.exec(text);
    if (option.test(text) && args[index + 1]) saved.push(args[index + 1]!);
    else if (joined) saved.push((joined[1] ?? joined[2])!);
  }
  const named =
    program === "wget"
      ? saved.length === 0
      : args.some((text) => /^-[A-Za-z]*O|^--remote-name/.test(text));
  if (named) {
    for (const text of args) if (!text.startsWith("-")) saved.push(text.replace(/[?#].*$/, ""));
  }
  return saved;
}
