import { spawn } from "node:child_process";
import { once } from "node:events";
import { readdir, readFile, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { ShellStart } from "@getpaseo/protocol/nodes";
import { withoutDaemonSecrets } from "../../utils/repository-commands.js";
import { createExternalProcessEnv } from "../paseo-env.js";

/**
 * How long this Host's own shell takes to open. Agent programs open one for every command, about
 * once a second on a busy Host, so a start-up file that loads a version manager can cost whole
 * processor cores. Nodes run the same check in `tools/vorteo-node/internal/sys/shellstart.go`;
 * keep the limits, wording and offender table in step.
 */

/** Added start-up time that earns a warning. */
const SLOW_MS = 500;
/** Bounds each measured start, so a shell that hangs is reported instead of waited for. */
const LIMIT_MS = 15_000;
const SAMPLES = 3;
const MAX_CAUSES = 3;
/** Any tool installer can add a slow start-up line, so an old measurement is taken again. */
const REMEASURE_MS = 6 * 60 * 60 * 1_000;
/** A warned one sooner, so the warning goes away soon after the owner fixes the file. */
const REMEASURE_SLOW_MS = 5 * 60 * 1_000;
/** How often a running measurement notes that the daemon's event loop still turns. */
const TICK_MS = 25;

export interface ShellStartProbe {
  shell: string;
  homeDir: string;
  env: NodeJS.ProcessEnv;
  limitMs?: number;
}

const BARE_ARGS: Record<string, string[]> = {
  zsh: ["-f"],
  bash: ["--noprofile", "--norc"],
  fish: ["--no-config"],
};

/** The first entry that matches a line names it, so the general one comes last. */
const OFFENDERS: { what: string; pattern: RegExp }[] = [
  { what: "nvm", pattern: /\bnvm\.sh\b|\bnvm (use|alias|install)\b/ },
  { what: "conda", pattern: /\bconda(\.sh|\b.*\b(hook|activate))/ },
  { what: "pyenv", pattern: /\bpyenv\b.*\binit\b/ },
  { what: "rbenv", pattern: /\brbenv\b.*\binit\b/ },
  { what: "SDKMAN", pattern: /\bsdkman-init\.sh\b/ },
  { what: "shell completions", pattern: /\bcompinit\b/ },
  { what: "Oh My Zsh", pattern: /\boh-my-zsh\.sh\b/ },
  { what: "Homebrew's environment", pattern: /\bbrew shellenv\b/ },
  {
    what: "another program's output",
    pattern: /\beval\s+["']?(\$\(|`)|\|\s*source\b|\b(source|\.)\s+<\(/,
  },
];

interface TimedStart {
  ms: number;
  timedOut: boolean;
  /** The daemon was too busy to see the shell end, so `ms` is only the least it can have been. */
  late: boolean;
}

/** Times one start. Null when the shell cannot run; a failing start-up file still counts. */
async function timeStart(probe: ShellStartProbe, args: string[]): Promise<TimedStart | null> {
  const began = performance.now();
  let limitPassed = false;
  // Its own process group, so whatever a start-up file launched ends with a shell that hangs.
  const child = spawn(probe.shell, args, {
    cwd: probe.homeDir,
    // Start-up files run whatever they like, so they get what an agent gets: no daemon secrets.
    env: withoutDaemonSecrets(createExternalProcessEnv(probe.env)),
    stdio: "ignore",
    detached: true,
  });
  // The last tick is when the shell was still open for certain.
  let lastTick = began;
  const ticker = setInterval(() => {
    const tick = performance.now();
    // After a freeze this timer runs before the news that the shell ended. Counting the tick only
    // once waiting events are handled keeps the freeze out of the shell's time.
    setImmediate(() => {
      lastTick = tick;
    });
  }, TICK_MS);
  const timer = setTimeout(() => {
    limitPassed = true;
    if (child.pid === undefined) return;
    try {
      process.kill(-child.pid, "SIGKILL");
    } catch {
      // It ended on its own in the meantime.
    }
  }, probe.limitMs ?? LIMIT_MS);
  try {
    const [, signal] = (await once(child, "exit")) as [number | null, NodeJS.Signals | null];
    const now = performance.now();
    const late = now - lastTick > 4 * TICK_MS;
    // A daemon that was busy past the limit may only now learn that the shell ended in time.
    const timedOut = limitPassed && signal === "SIGKILL";
    return { ms: (late ? lastTick : now) - began, timedOut, late };
  } catch {
    return null;
  } finally {
    clearInterval(ticker);
    clearTimeout(timer);
  }
}

/**
 * The quickest of a few starts, which other work on the Host disturbs least. Stops early once a
 * start is so slow that repeating it would only cost time. A start that a busy daemon saw end late
 * counts only when every one did, and then the longest is closest to the truth.
 */
async function fastestStart(probe: ShellStartProbe, args: string[]): Promise<TimedStart | null> {
  let best: TimedStart | null = null;
  let longestLate: TimedStart | null = null;
  for (let sample = 0; sample < SAMPLES; sample += 1) {
    const start = await timeStart(probe, args);
    if (!start || start.timedOut) return start;
    if (start.late) {
      if (!longestLate || start.ms > longestLate.ms) longestLate = start;
      continue;
    }
    if (!best || start.ms < best.ms) best = start;
    if (start.ms > 4 * SLOW_MS) break;
  }
  return best ?? longestLate;
}

/** What a login, non-interactive shell reads. Bash profiles commonly load ~/.bashrc themselves. */
async function startFiles(name: string, { homeDir, env }: ShellStartProbe): Promise<string[]> {
  const inHome = (...files: string[]) => files.map((file) => path.join(homeDir, file));
  if (name === "zsh") {
    const inDir = (file: string) => path.join(env.ZDOTDIR || homeDir, file);
    return ["/etc/zshenv", inDir(".zshenv"), inDir(".zprofile"), inDir(".zlogin"), "/etc/zprofile"];
  }
  if (name === "bash")
    return [...inHome(".bash_profile", ".bash_login", ".profile", ".bashrc"), "/etc/profile"];
  if (name === "fish") {
    const extra = await readdir(path.join(homeDir, ".config/fish/conf.d")).catch(() => []);
    const snippets = extra.filter((file) => file.endsWith(".fish")).sort();
    return inHome(
      ".config/fish/config.fish",
      ...snippets.map((file) => `.config/fish/conf.d/${file}`),
    );
  }
  return [...inHome(".profile"), "/etc/profile"];
}

/**
 * Names the lines most likely to be slow by file, line number and tool, never the line itself:
 * a personal start-up file can hold secrets.
 */
async function likelyCauses(name: string, probe: ShellStartProbe): Promise<string[]> {
  const byRank: string[][] = OFFENDERS.map(() => []);
  for (const file of await startFiles(name, probe)) {
    // Reading a named pipe would wait for a writer that may never come.
    const info = await stat(file).catch(() => null);
    if (!info?.isFile()) continue;
    const text = await readFile(file, "utf8").catch(() => null);
    if (text === null) continue;
    const relative = path.relative(probe.homeDir, file);
    const shown = relative.startsWith("..") ? file : `~/${relative}`;
    // One line per tool is enough to find it. A loader often spans several.
    const seen = new Set<number>();
    for (const [index, line] of text.split("\n").entries()) {
      // path_helper is part of macOS, on every Mac, and quick.
      if (line.trim().startsWith("#") || line.includes("path_helper")) continue;
      const rank = OFFENDERS.findIndex(({ pattern }) => pattern.test(line));
      if (rank < 0 || seen.has(rank)) continue;
      seen.add(rank);
      byRank[rank].push(`${shown} line ${index + 1} loads ${OFFENDERS[rank].what}`);
    }
  }
  return byRank.flat().slice(0, MAX_CAUSES);
}

function slowWarning(name: string, start: TimedStart, limitMs: number, causes: string[]): string {
  const took = start.timedOut
    ? `did not open within ${Math.round(limitMs / 1_000)} seconds`
    : `takes ${(start.ms / 1_000).toFixed(1)} seconds to open`;
  const cause = causes.length ? `Likely cause: ${causes.join("; ")}.` : "Check its start-up files.";
  return `This account's ${name} ${took}. Programs that open one for each command, as agents do, wait that long every time. ${cause}`;
}

/** Times the shell with its start-up files, as agent programs open it, and without them. */
export async function measureShellStart(probe: ShellStartProbe): Promise<ShellStart | null> {
  const name = path.basename(probe.shell);
  const start = await fastestStart(probe, ["-l", "-c", "exit 0"]);
  if (!start) return null;
  const bareArgs = BARE_ARGS[name];
  const bare = bareArgs ? await fastestStart(probe, [...bareArgs, "-c", "exit 0"]) : null;
  const result: ShellStart = {
    shell: name,
    startMs: Math.round(start.ms),
    ...(bare ? { bareMs: Math.round(bare.ms) } : {}),
    measuredAt: Math.round(Date.now() / 1_000),
  };
  // A busy Host slows both starts. Only the difference is the start-up files' doing.
  if (!start.timedOut && start.ms - (bare?.ms ?? 0) < SLOW_MS) return result;
  const causes = await likelyCauses(name, probe);
  return {
    ...result,
    ...(start.timedOut ? { timedOut: true } : {}),
    ...(causes.length ? { causes } : {}),
    warning: slowWarning(name, start, probe.limitMs ?? LIMIT_MS, causes),
  };
}

let watching = false;
let latest: ShellStart | null = null;
let measuredAt = 0;
let measuring: Promise<void> | null = null;

function measureAgain(): Promise<void> {
  measuring ??= (async () => {
    // Windows has no login shell with start-up files of this kind.
    const shell = process.platform === "win32" ? null : os.userInfo().shell || process.env.SHELL;
    if (shell) latest = await measureShellStart({ shell, homeDir: os.homedir(), env: process.env });
  })()
    .catch(() => undefined)
    .finally(() => {
      measuredAt = Date.now();
      measuring = null;
    });
  return measuring;
}

/**
 * Takes the first measurement. The daemon calls this once it is up, which covers installs, updates
 * and restarts. Until then nothing is measured, so a daemon built inside a test opens no shells.
 */
export async function startShellStartChecks(): Promise<ShellStart | null> {
  watching = true;
  await measureAgain();
  return latest;
}

/** The latest measurement, without waiting. An old one is taken again in the background. */
export function readShellStart(): ShellStart | null {
  const keep = latest?.warning ? REMEASURE_SLOW_MS : REMEASURE_MS;
  if (watching && Date.now() - measuredAt > keep) void measureAgain();
  return latest;
}
