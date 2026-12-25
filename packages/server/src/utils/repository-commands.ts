/**
 * Commands that come from a repository: `worktree.setup`, `worktree.teardown`,
 * `worktree.terminals` and `scripts` in its `paseo.json` or `paseo.local.json`. Whoever can push
 * to the repository chooses them, so they never see the daemon's own secrets, and an
 * installation can refuse to run them at all.
 */

import { contradictsStrict, strictRepositoryIsolation } from "./repository-isolation.js";

export const REPOSITORY_COMMANDS_ENV = "PASEO_REPOSITORY_COMMANDS";

/** `run`: today's behaviour. `off`: no repository command runs on this installation. */
export type RepositoryCommandsMode = "run" | "off";

export class InvalidRepositoryCommandsModeError extends Error {
  readonly value: string;

  constructor(value: string) {
    super(`${REPOSITORY_COMMANDS_ENV}="${value}" must be "run" or "off".`);
    this.name = "InvalidRepositoryCommandsModeError";
    this.value = value;
  }
}

export class RepositoryCommandsDisabledError extends Error {
  readonly what: string;

  constructor(what: string) {
    super(
      `${what} comes from the repository's vorteo.json or paseo.json, and this installation does not run repository commands (${REPOSITORY_COMMANDS_ENV}=off).`,
    );
    this.name = "RepositoryCommandsDisabledError";
    this.what = what;
  }
}

/** Reads the switch. A malformed value refuses to run anything rather than guessing. */
export function resolveRepositoryCommandsMode(
  env: NodeJS.ProcessEnv = process.env,
): RepositoryCommandsMode {
  const raw = env[REPOSITORY_COMMANDS_ENV];
  const value = raw === undefined || raw.trim() === "" ? undefined : raw.trim();
  if (value !== undefined && value !== "run" && value !== "off") {
    throw new InvalidRepositoryCommandsModeError(raw!);
  }
  if (strictRepositoryIsolation(env)) {
    if (value === "run") contradictsStrict(REPOSITORY_COMMANDS_ENV, value, "off");
    return "off";
  }
  return value ?? "run";
}

export function repositoryCommandsAllowed(env: NodeJS.ProcessEnv = process.env): boolean {
  return resolveRepositoryCommandsMode(env) === "run";
}

/** Refuses a repository command, naming it, when the installation does not run them. */
export function assertRepositoryCommandsAllowed(what: string): void {
  if (!repositoryCommandsAllowed()) throw new RepositoryCommandsDisabledError(what);
}

/**
 * Secrets the daemon itself holds in its environment. Provider credentials (for example
 * `OPENAI_API_KEY`) are the owner's general environment and stay, as they do for agents; see
 * config-environment.ts.
 */
const DAEMON_SECRET_ENV_KEYS = new Set([
  "PASEO_PASSWORD",
  "PASEO_HUB_API_KEY",
  "OPENAI_STT_API_KEY",
  "OPENAI_TTS_API_KEY",
]);
/** Any other daemon variable whose name says it is a secret, including future ones. */
const PASEO_SECRET_NAME = /^PASEO_\w*(PASSWORD|SECRET|TOKEN|API_KEY|CREDENTIAL)/;

export function isDaemonSecretEnvKey(key: string): boolean {
  return DAEMON_SECRET_ENV_KEYS.has(key) || PASEO_SECRET_NAME.test(key);
}

/** A copy of `env` without the daemon's secrets; everything else is kept. */
export function withoutDaemonSecrets<T extends Record<string, string | undefined>>(env: T): T {
  const scrubbed = { ...env };
  for (const key of Object.keys(scrubbed)) {
    if (isDaemonSecretEnvKey(key)) delete scrubbed[key];
  }
  return scrubbed;
}
