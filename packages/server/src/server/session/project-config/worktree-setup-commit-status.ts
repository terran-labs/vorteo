import { posix } from "node:path";
import {
  PaseoConfigRawSchema,
  normalizeLifecycleCommands,
  type PaseoConfigRaw,
} from "@getpaseo/protocol/paseo-config-schema";
import { READ_ONLY_GIT_ENV } from "../../checkout-git-utils.js";
import { runGitCommand } from "../../../utils/run-git-command.js";
import { PASEO_CONFIG_FILE_NAMES } from "../../../utils/paseo-config-file.js";

export async function hasUncommittedWorktreeSetupChanges(input: {
  repoRoot: string;
  currentConfig: PaseoConfigRaw | null;
}): Promise<boolean> {
  const committedConfig = await readCommittedConfig(input.repoRoot);
  const currentSetup = normalizeLifecycleCommands(input.currentConfig?.worktree?.setup);
  const committedSetup = normalizeLifecycleCommands(committedConfig?.worktree?.setup);
  return !stringArraysEqual(currentSetup, committedSetup);
}

async function resolveGitPrefix(repoRoot: string): Promise<string> {
  const { stdout } = await runGitCommand(["rev-parse", "--show-prefix"], {
    cwd: repoRoot,
    envOverlay: READ_ONLY_GIT_ENV,
  });
  return stdout.trim();
}

async function readCommittedConfig(repoRoot: string): Promise<PaseoConfigRaw | null> {
  const prefix = await resolveGitPrefix(repoRoot);
  await runGitCommand(["rev-parse", "--verify", "HEAD"], {
    cwd: repoRoot,
    envOverlay: READ_ONLY_GIT_ENV,
  });
  const { stdout: trackedPaths } = await runGitCommand(
    [
      "ls-tree",
      "--name-only",
      "HEAD",
      "--",
      ...PASEO_CONFIG_FILE_NAMES.map((name) => prefix + name),
    ],
    {
      cwd: repoRoot,
      envOverlay: READ_ONLY_GIT_ENV,
    },
  );
  // The commit's own file, which is what a new worktree checks out: an uncommitted vorteo.json
  // beside a committed paseo.json still compares against that paseo.json.
  const tracked = new Set(trackedPaths.split("\n").map((path) => posix.basename(path.trim())));
  const fileName = PASEO_CONFIG_FILE_NAMES.find((name) => tracked.has(name));
  if (fileName === undefined) return null;

  const { stdout } = await runGitCommand(["show", `HEAD:${prefix}${fileName}`], {
    cwd: repoRoot,
    envOverlay: READ_ONLY_GIT_ENV,
  });
  return PaseoConfigRawSchema.parse(JSON.parse(stdout));
}

function stringArraysEqual(left: string[], right: string[]): boolean {
  return left.length === right.length && left.every((value, index) => value === right[index]);
}
