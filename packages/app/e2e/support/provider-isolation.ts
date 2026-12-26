import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import path from "node:path";

// A test daemon looks for provider programs on PATH and in the home folder, and uses whatever login
// it finds there. On a developer's computer those are the owner's own accounts, so local browser runs
// get an empty home folder and a PATH without the programs, like GitHub's runners. The daemon also
// looks in a few fixed places, such as the ChatGPT app and /opt/homebrew/bin; a program found there
// starts signed out.
const PROVIDER_PROGRAMS = new Set(["agy", "claude", "codex"]);
// Logins that travel in the environment, and folders that point back into the real home.
const LOGIN_VARIABLE_PREFIXES = [
  "ANTHROPIC_",
  "AWS_",
  "CLAUDE_",
  "CODEX_",
  "GEMINI_",
  "GOOGLE_",
  "KIMI_",
  "OPENAI_",
  "XDG_",
];
// Every other service names its key alike (GITHUB_TOKEN, ZAI_API_KEY, PI_CONFIG_DIR).
const LOGIN_VARIABLE_SUFFIX = /_(API_KEY|CONFIG_DIR|SECRET|TOKEN)$/;
/** Set once a run is isolated, so its workers keep the runner's folder instead of nesting one. */
const ISOLATED_HOME = "E2E_ISOLATED_HOME";

function isLoginVariable(key: string): boolean {
  return (
    LOGIN_VARIABLE_PREFIXES.some((prefix) => key.startsWith(prefix)) ||
    LOGIN_VARIABLE_SUFFIX.test(key)
  );
}

function browsersPath(env: NodeJS.ProcessEnv, home: string): string {
  if (process.platform === "darwin") return path.join(home, "Library/Caches/ms-playwright");
  return path.join(env.XDG_CACHE_HOME || path.join(home, ".cache"), "ms-playwright");
}

function gitConfigPath(env: NodeJS.ProcessEnv, home: string): string | undefined {
  const xdg = path.join(env.XDG_CONFIG_HOME || path.join(home, ".config"), "git", "config");
  return [path.join(home, ".gitconfig"), xdg].find((file) => existsSync(file));
}

/** The folder itself, or a copy made of links when it holds a provider program. */
function withoutProviderPrograms(folder: string, copy: string): string {
  if (![...PROVIDER_PROGRAMS].some((program) => existsSync(path.join(folder, program)))) {
    return folder;
  }
  mkdirSync(copy, { recursive: true });
  // The same folder often holds node, npm and npx, so everything else stays.
  for (const name of readdirSync(folder)) {
    if (!PROVIDER_PROGRAMS.has(name)) symlinkSync(path.join(folder, name), path.join(copy, name));
  }
  return copy;
}

/**
 * Hides the real provider programs, logins and sessions of whoever runs the tests. Returns the
 * folder to remove afterwards, or null when nothing was isolated here.
 *
 * CI runners hold no logins and Windows is not covered, so both keep their environment. Specs that
 * need a real provider set `E2E_REAL_PROVIDERS=1`, as `npm run test:e2e:real` does.
 */
export function isolateProviders(env: NodeJS.ProcessEnv = process.env): string | null {
  if (env.CI || env.E2E_REAL_PROVIDERS === "1" || env[ISOLATED_HOME]) return null;
  if (process.platform === "win32") return null;

  const realHome = env.HOME || homedir();
  // The daemon reports real paths, and macOS reaches its temporary folder through a link.
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "paseo-e2e-home-")));
  env.PLAYWRIGHT_BROWSERS_PATH ??= browsersPath(env, realHome);
  const gitConfig = gitConfigPath(env, realHome);
  if (gitConfig) env.GIT_CONFIG_GLOBAL ??= gitConfig;

  for (const key of Object.keys(env)) {
    if (isLoginVariable(key)) delete env[key];
  }
  const home = path.join(root, "home");
  mkdirSync(home);
  env.HOME = home;
  env.CLAUDE_CONFIG_DIR = path.join(home, ".claude");
  env.CODEX_HOME = path.join(home, ".codex");
  env.PATH = (env.PATH ?? "")
    .split(path.delimiter)
    .filter(Boolean)
    .map((folder, index) => withoutProviderPrograms(folder, path.join(root, "path", `${index}`)))
    .join(path.delimiter);
  env[ISOLATED_HOME] = home;
  return root;
}

/** Adds the settings of a local environment file, without the logins an isolated run must not have. */
export function addEnvironmentFile(
  values: Record<string, string>,
  env: NodeJS.ProcessEnv = process.env,
): void {
  for (const [key, value] of Object.entries(values)) {
    if (env[ISOLATED_HOME] && isLoginVariable(key)) continue;
    env[key] ??= value;
  }
}

/** Isolates this Playwright run and removes its folder when the runner exits. */
export function isolateProvidersForRun(): void {
  const root = isolateProviders();
  if (root) process.on("exit", () => rmSync(root, { recursive: true, force: true }));
}
