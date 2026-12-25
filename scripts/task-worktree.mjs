#!/usr/bin/env node
// Creates an isolated task worktree from the freshly fetched integration
// branch, so a task never edits a shared checkout that holds other work.
// Usage: node scripts/task-worktree.mjs <slug> [--branch feat/<slug>]
//          [--base origin/main] [--root <directory>] [--no-install]
// The default location is a sibling of the repository: ../<repo>-<slug>.
// PASEO_TASK_WORKTREE_ROOT overrides the parent directory.
import { existsSync, writeFileSync } from "node:fs";
import path from "node:path";
import {
  VORTEO_WORKTREE_LOCK_REASON,
  git,
  hasCommit,
  parseArgs,
  repositoryRoot,
} from "./lib/delivery-git.mjs";
import { MADE_BY_THREAD_FILE } from "../packages/server/src/utils/worktree-listing.ts";
import { isMainModule } from "./is-main-module.mjs";
import { installDependencies } from "./lib/dependency-cache.mjs";

const SLUG = /^[a-z0-9][a-z0-9-]{0,62}$/;
// `factory/` holds Factory issue claims: factory/issue-<n>, created on GitHub by the claim.
const BRANCH_PREFIXES = [
  "feat/",
  "fix/",
  "chore/",
  "docs/",
  "refactor/",
  "perf/",
  "test/",
  "factory/",
];

export function planTaskWorktree({
  cwd,
  slug,
  branch,
  base = "origin/main",
  root,
  env = process.env,
}) {
  if (!SLUG.test(slug ?? "")) {
    throw new Error("Use a lowercase kebab-case slug, such as add-project-browser");
  }
  const branchName = branch ?? `feat/${slug}`;
  if (!BRANCH_PREFIXES.some((prefix) => branchName.startsWith(prefix))) {
    throw new Error(`Branch names start with ${BRANCH_PREFIXES.join(", ")}`);
  }
  const repository = repositoryRoot(cwd);
  // Worktrees share one Git directory; resolve the primary checkout's name.
  const common = path.resolve(repository, git(repository, ["rev-parse", "--git-common-dir"]));
  const primary = path.basename(common) === ".git" ? path.dirname(common) : repository;
  const parent = root ?? env.PASEO_TASK_WORKTREE_ROOT ?? path.dirname(primary);
  const location = path.join(parent, `${path.basename(primary)}-${slug}`);
  return { repository, base, branch: branchName, location };
}

export function createTaskWorktree(plan, { install = true, env = process.env } = {}) {
  if (existsSync(plan.location)) throw new Error(`${plan.location} already exists`);
  const remote = plan.base.includes("/") ? plan.base.split("/")[0] : null;
  if (remote) git(plan.repository, ["fetch", "--quiet", "--prune", remote]);
  if (!hasCommit(plan.repository, plan.base)) throw new Error(`${plan.base} does not exist`);
  if (hasCommit(plan.repository, `refs/heads/${plan.branch}`)) {
    throw new Error(`Branch ${plan.branch} already exists; choose another slug or branch`);
  }
  git(plan.repository, ["worktree", "add", "--quiet", "-b", plan.branch, plan.location, plan.base]);
  // Locked so a prune from an environment that cannot see this folder keeps its metadata (#295).
  git(plan.repository, [
    "worktree",
    "lock",
    "--reason",
    VORTEO_WORKTREE_LOCK_REASON,
    plan.location,
  ]);
  // Who made it. A Host removes a merged worktree by itself only when it knows this thread.
  if (env.PASEO_AGENT_ID) {
    const gitDir = git(plan.location, ["rev-parse", "--absolute-git-dir"]);
    writeFileSync(path.join(gitDir, MADE_BY_THREAD_FILE), `${env.PASEO_AGENT_ID}\n`);
  }
  if (install && existsSync(path.join(plan.location, "package-lock.json"))) {
    // Each worktree owns its dependencies; a shared install writes through to other checkouts.
    // A copy-on-write clone of a cached install gives the same isolation without the disk cost.
    installDependencies({ root: plan.location, mode: "worktree", queue: true });
  }
  return plan;
}

function main() {
  const args = parseArgs(process.argv.slice(2), {
    flags: ["no-install"],
    options: ["branch", "base", "root"],
  });
  const plan = planTaskWorktree({
    cwd: process.cwd(),
    slug: args._[0],
    branch: args.branch,
    base: args.base ?? "origin/main",
    root: args.root,
  });
  createTaskWorktree(plan, { install: !args["no-install"] });
  console.log(`Task worktree ready: ${plan.location} on ${plan.branch} from ${plan.base}`);
}

if (isMainModule(import.meta.url)) {
  try {
    main();
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
