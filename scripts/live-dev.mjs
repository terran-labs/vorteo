#!/usr/bin/env node
// Change an installation's live checkout safely. See docs/live-dev-mode.md.
//
//   node scripts/live-dev.mjs status
//   node scripts/live-dev.mjs served [--refresh --by <thread>] [<file>...]
//   node scripts/live-dev.mjs console-errors [--all] [--since-bundle] [--ack]
//   node scripts/live-dev.mjs claim --by <thread> <file>...
//   node scripts/live-dev.mjs release --by <thread> [<file>...]
//   node scripts/live-dev.mjs commit --by <thread> -m <message> [--note <change fragment line>]
//   node scripts/live-dev.mjs promote <local branch> --by <thread> [--metro-port <port>] [--bundle-timeout-ms <ms>] [--boot-timeout-ms <ms>] [--skip-boot-smoke <reason>]
//   node scripts/live-dev.mjs sync --by <thread>
//   node scripts/live-dev.mjs prepare [--by <thread>]
//   node scripts/live-dev.mjs revision
//
// Every Git change takes the live lock and refuses rather than guessing. Tweaks are ordinary
// edits in the live checkout: Fast Refresh shows them at once, and `commit` records them.
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { FRAGMENT_DIRECTORY } from "./lib/change-fragments.mjs";
import { defaultLiveCheckout, readCommitCheck } from "./lib/commit-check.mjs";
import { dependencyKey, dependencyKeyFromFiles } from "./lib/dependency-cache.mjs";
import {
  acknowledgeLiveConsoleErrors,
  readLiveConsoleErrors,
  summarizeLiveConsoleErrors,
} from "./lib/live-dev-console-errors.mjs";
import { checkServed, resolveDevServer } from "./lib/live-dev-served.mjs";

const LIVE_BRANCH = "live/main";
const LIVE_SYNC_BACKUP_PREFIX = "refs/vorteo/live-sync-backups/";
const MERGE_TREE_MAX_BUFFER = 16 * 1024 * 1024;
/** A lock directory with no owner record is still being created, unless it is this old. */
const ORPHAN_LOCK_MS = 10 * 60_000;
/**
 * Release preparation and older commits add entries at the top of these files, so merges
 * keep both sides. Tweaks record their notes in change fragments instead.
 */
const UNION_FILES = ["VORTEO_CHANGELOG.md", "docs/vorteo-customizations.md"];
const SERVER_STACK_PACKAGES = [
  "packages/protocol/",
  "packages/client/",
  "packages/server/",
  "packages/plugin/",
  "packages/highlight/",
  "packages/relay/",
  "packages/cli/",
];
const APP_DEP_ONLY_PACKAGES = ["packages/expo-two-way-audio/"];
const ALL_BUILT_PACKAGES = [...SERVER_STACK_PACKAGES, ...APP_DEP_ONLY_PACKAGES];

export class LiveDevRefusal extends Error {}

export function livePaths(checkout) {
  const root = path.dirname(checkout);
  return {
    checkout,
    root,
    lock: path.join(root, "lock"),
    claims: path.join(root, "claims.json"),
    restartRequest: path.join(root, "restart-request"),
    preparedKey: path.join(root, "prepared-key"),
    preparedNode: path.join(root, "prepared-node"),
    mergeBuildPending: path.join(root, "merge-build-pending"),
    mergeAttributes: path.join(root, "merge-attributes"),
  };
}

function git(checkout, args, options = {}) {
  return execFileSync("git", ["-C", checkout, ...args], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    ...options,
  }).trim();
}

/**
 * Commits as the address this machine requires. The checkout's own Git settings can name a private
 * one, and other worktrees share them, so they stay as they are.
 */
function gitCommit(paths, args) {
  const email = readCommitCheck(paths.root)?.authorEmail;
  const env = email
    ? { ...process.env, GIT_AUTHOR_EMAIL: email, GIT_COMMITTER_EMAIL: email }
    : process.env;
  return git(paths.checkout, ["commit", ...args], { env });
}

function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function readJson(file, fallback) {
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return fallback;
  }
}

/**
 * One Git change at a time. The lock directory appears atomically with its owner record, so
 * nobody sees a half-made lock. A lock whose process is gone is moved aside and retaken.
 */
export function withLock(paths, by, action) {
  const staging = `${paths.lock}.${process.pid}.${randomUUID()}`;
  mkdirSync(staging);
  writeFileSync(
    path.join(staging, "owner.json"),
    JSON.stringify({
      pid: process.pid,
      by,
      command: process.argv[2],
      at: new Date().toISOString(),
    }),
  );
  let held = false;
  try {
    for (let attempt = 0; attempt < 2 && !held; attempt += 1) {
      try {
        renameSync(staging, paths.lock);
        held = true;
      } catch (error) {
        if (error.code !== "ENOTEMPTY" && error.code !== "EEXIST") throw error;
        const owner = readJson(path.join(paths.lock, "owner.json"), null);
        const young = !owner && Date.now() - statSync(paths.lock).mtimeMs < ORPHAN_LOCK_MS;
        if ((owner && alive(owner.pid)) || young)
          throw new LiveDevRefusal(
            `The live checkout is busy${owner ? `: ${owner.by} is running ${owner.command}` : ""}.`,
          );
        // Only one taker can move the stale lock aside; the loser retries and finds it held.
        try {
          renameSync(paths.lock, `${paths.lock}.stale.${randomUUID()}`);
        } catch {
          // Someone else moved it first.
        }
      }
    }
    if (!held) throw new LiveDevRefusal("The live checkout is busy.");
    return action();
  } finally {
    if (held) rmSync(paths.lock, { recursive: true, force: true });
    else rmSync(staging, { recursive: true, force: true });
  }
}

function readClaims(paths) {
  return readJson(paths.claims, { claims: [] }).claims;
}

function writeClaims(paths, claims) {
  writeFileSync(paths.claims, `${JSON.stringify({ claims }, null, 2)}\n`);
}

/** Paths with uncommitted changes, relative to the checkout. */
export function dirtyFiles(checkout) {
  // Untrimmed: each entry starts with a status column that may be a space.
  const output = execFileSync(
    "git",
    ["-C", checkout, "status", "--porcelain=v1", "-z", "--untracked-files=all"],
    { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
  );
  const files = [];
  const entries = output.split("\0").filter(Boolean);
  for (let index = 0; index < entries.length; index += 1) {
    const entry = entries[index];
    files.push(entry.slice(3));
    // Renames and copies carry the source path as the next entry.
    if (entry[0] === "R" || entry[0] === "C") index += 1;
  }
  return files;
}

function normalize(checkout, file) {
  const relative = path.relative(checkout, path.resolve(process.cwd(), file));
  if (relative.startsWith("..") || path.isAbsolute(relative))
    throw new LiveDevRefusal(`${file} is outside the live checkout.`);
  return relative;
}

function claimOwner(claims, file) {
  return claims.find((item) => item.files.includes(file))?.by ?? null;
}

export function status(paths) {
  const claims = readClaims(paths);
  const dirty = dirtyFiles(paths.checkout);
  let mainTip = null;
  try {
    mainTip = git(paths.checkout, ["rev-parse", "--verify", "--quiet", "refs/remotes/origin/main"]);
  } catch (error) {
    // A tag-only clone has no tracking ref until the first sync.
    if (error.status !== 1) throw error;
  }
  const aheadOfMain =
    mainTip === null
      ? null
      : Number(git(paths.checkout, ["rev-list", "--count", `${mainTip}..HEAD`]));
  return {
    checkout: paths.checkout,
    branch: currentBranch(paths) ?? "(detached)",
    head: git(paths.checkout, ["rev-parse", "--short", "HEAD"]),
    aheadOfMain,
    claims,
    edits: dirty.map((file) => ({ file, claimedBy: claimOwner(claims, file) })),
    busy: readJson(path.join(paths.lock, "owner.json"), null),
    consoleErrors: summarizeLiveConsoleErrors(paths),
  };
}

/** Advisory: tells other threads which files are being edited. Refuses another's file. */
export function claim(paths, by, files) {
  return withLock(paths, by, () => {
    const claims = readClaims(paths);
    const wanted = files.map((file) => normalize(paths.checkout, file));
    for (const file of wanted) {
      if (UNION_FILES.includes(file))
        throw new LiveDevRefusal(
          `${file} changes only in release preparation; commit records a change fragment.`,
        );
      const owner = claimOwner(claims, file);
      if (owner && owner !== by) throw new LiveDevRefusal(`${file} is being edited by ${owner}.`);
    }
    const mine = claims.find((item) => item.by === by) ?? {
      by,
      files: [],
      at: null,
    };
    mine.files = [...new Set([...mine.files, ...wanted])];
    mine.at = new Date().toISOString();
    writeClaims(paths, [...claims.filter((item) => item.by !== by), mine]);
    return mine;
  });
}

/** Drops this thread's claim, or only the named files when any are given. */
export function release(paths, by, files = []) {
  return withLock(paths, by, () => {
    const claims = readClaims(paths);
    if (files.length === 0) {
      writeClaims(
        paths,
        claims.filter((item) => item.by !== by),
      );
      return;
    }
    const dropped = new Set(files.map((file) => normalize(paths.checkout, file)));
    writeClaims(
      paths,
      claims.flatMap((item) => {
        if (item.by !== by) return [item];
        const kept = item.files.filter((file) => !dropped.has(file));
        return kept.length ? [{ ...item, files: kept }] : [];
      }),
    );
  });
}

/**
 * Reinstalls when what `npm ci` would install changed, judged by the shared dependency cache
 * key, which ignores workspace version bumps. Then asks the coordinator to restart Metro.
 */
function preparedDependencyKey(paths) {
  return existsSync(paths.preparedKey) ? readFileSync(paths.preparedKey, "utf8").trim() : null;
}

function requestDevRestart(paths) {
  writeFileSync(paths.restartRequest, `${new Date().toISOString()}\n`);
}

function refreshDependencies(paths, log) {
  const key = dependencyKey(paths.checkout, "worktree");
  if (key === preparedDependencyKey(paths)) return;
  log("Dependency inputs changed; reinstalling and restarting the live dev server.");
  installAndBuild(paths, log);
  requestDevRestart(paths);
}

const APP_PACKAGE = "packages/app/package.json";
const REVISION_RECORD = "packages/app/src/utils/live-revision.local.json";

/**
 * Records how many commits the live branch carries past the commit that set the app's current
 * version, so the sidebar shows `v<version>+<count>` through Fast Refresh. The file is
 * gitignored, so writing it never dirties the checkout. See packages/app/src/utils/live-revision.ts.
 */
export function writeRevision(paths, bootNonce) {
  const version = JSON.parse(readFileSync(path.join(paths.checkout, APP_PACKAGE), "utf8")).version;
  const base = git(paths.checkout, [
    "log",
    "-1",
    "--format=%H",
    "-G",
    '"version"',
    "--",
    APP_PACKAGE,
  ]);
  const ahead = base ? Number(git(paths.checkout, ["rev-list", "--count", `${base}..HEAD`])) : 0;
  const record = {
    bootNonce,
    version,
    ahead,
    base,
    head: git(paths.checkout, ["rev-parse", "HEAD"]),
  };
  const file = path.join(paths.checkout, REVISION_RECORD);
  const next = `${JSON.stringify(record, null, 2)}\n`;
  // An unchanged record is left alone so Metro does not reload the owner's tab for nothing.
  if (existsSync(file) && readFileSync(file, "utf8") === next) return record;
  writeFileSync(`${file}.tmp`, next);
  renameSync(`${file}.tmp`, file);
  return record;
}

/** The owner's local date, as the repository's changelog headings use. */
function today() {
  const now = new Date();
  const pad = (value) => String(value).padStart(2, "0");
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
}

/**
 * The commit hook requires a change fragment: the changelog line and inventory review for
 * this tweak, in a new file of its own so it never conflicts with other commits.
 * @returns {string} the fragment's path relative to the checkout
 */
function recordTweak(paths, by, note) {
  const file = `${FRAGMENT_DIRECTORY}/${today()}-live-${randomUUID().slice(0, 8)}.md`;
  mkdirSync(path.join(paths.checkout, FRAGMENT_DIRECTORY), { recursive: true });
  const line = note.replace(/\s*\n\s*/g, " ");
  writeFileSync(
    path.join(paths.checkout, file),
    `### Live tweaks\n\n- ${line}\n\n## Maintenance review\n\nLive tweak by ${by}: ${line}\n`,
  );
  return file;
}

/** Commits this thread's claimed edits on the live branch and releases its claim. */
export function commit(paths, by, message, note, log = console.log) {
  if (!message?.trim()) throw new LiveDevRefusal("Give a commit message with -m.");
  return withLock(paths, by, () => {
    requireLiveBranch(paths);
    requireRestoredMergeBuild(paths);
    const claims = readClaims(paths);
    const mine = claims.find((item) => item.by === by);
    const dirty = new Set(dirtyFiles(paths.checkout));
    const files = (mine?.files ?? []).filter((file) => dirty.has(file));
    if (files.length === 0) throw new LiveDevRefusal("You have no claimed edits to commit.");
    const fragment = recordTweak(paths, by, (note ?? message).trim());
    const all = [...files, fragment];
    try {
      git(paths.checkout, ["add", "--", ...all]);
      // Repository hooks run as for any commit.
      gitCommit(paths, ["-m", message, "-m", `Live tweak by ${by}.`, "--", ...all]);
    } catch (error) {
      // A failing hook leaves the tweak in place; only the generated fragment is undone.
      git(paths.checkout, ["rm", "--cached", "--quiet", "--ignore-unmatch", "--", fragment]);
      rmSync(path.join(paths.checkout, fragment), { force: true });
      git(paths.checkout, ["restore", "--staged", "--", ...files]);
      throw new LiveDevRefusal(`The commit was refused. ${error.stderr ?? error.message}`.trim());
    }
    writeClaims(
      paths,
      claims.filter((item) => item.by !== by),
    );
    writeRevision(paths);
    refreshDependencies(paths, log);
    return git(paths.checkout, ["rev-parse", "HEAD"]);
  });
}

/**
 * The checked-out branch, or null when HEAD is detached. Reads the symbolic ref itself: a
 * short name from `rev-parse --abbrev-ref` turns ambiguous (`heads/live/main`) as soon as any
 * other ref, such as `refs/remotes/live/main`, shares it.
 */
function currentBranch(paths) {
  let ref;
  try {
    ref = git(paths.checkout, ["symbolic-ref", "HEAD"]);
  } catch {
    return null;
  }
  return ref.startsWith("refs/heads/") ? ref.slice("refs/heads/".length) : ref;
}

function requireLiveBranch(paths) {
  const branch = currentBranch(paths);
  if (branch !== LIVE_BRANCH)
    throw new LiveDevRefusal(
      `The live checkout is on ${branch ?? "a detached HEAD"}, not ${LIVE_BRANCH}.`,
    );
}

function requireClean(paths) {
  const claims = readClaims(paths);
  const dirty = dirtyFiles(paths.checkout);
  if (dirty.length === 0) return;
  const owners = [...new Set(dirty.map((file) => claimOwner(claims, file) ?? "an unclaimed edit"))];
  throw new LiveDevRefusal(
    `The live checkout has uncommitted edits (${
      dirty.length
    } files, from ${owners.join(", ")}). Commit or release them first.`,
  );
}

function unionGit(paths, args) {
  writeFileSync(paths.mergeAttributes, UNION_FILES.map((file) => `${file} merge=union\n`).join(""));
  return git(paths.checkout, ["-c", `core.attributesFile=${paths.mergeAttributes}`, ...args]);
}

/** Asked first: the hook would find a broken file only after the whole browser check. */
function requireReadableCommitCheck(paths) {
  try {
    readCommitCheck(paths.root);
  } catch (error) {
    throw new LiveDevRefusal(error.message);
  }
}

function requireRestoredMergeBuild(paths) {
  if (existsSync(paths.mergeBuildPending)) {
    throw new LiveDevRefusal("A previous merge build needs recovery. Run live-dev prepare first.");
  }
}

function buildMergeDeclarations(paths, command) {
  execFileSync("nice", ["-n", "10", "npm", "run", command], {
    cwd: paths.checkout,
    stdio: ["ignore", process.stderr, process.stderr],
  });
}

function restoreMergeBuild(paths, log) {
  if (!existsSync(paths.mergeBuildPending)) return;
  if (readFileSync(paths.mergeBuildPending, "utf8") === "declarations") {
    log("Rebuilding declarations from the restored source.");
    buildMergeDeclarations(paths, "build:server:clean");
  } else {
    log("Restoring dependencies and build outputs from the restored source.");
    rmSync(paths.preparedKey, { force: true });
    installAndBuild(paths, log, { clean: true });
    requestDevRestart(paths);
  }
  rmSync(paths.mergeBuildPending);
}

/**
 * Refresh the merged dependencies and shared packages before the browser or commit hook
 * can read outputs built from the previous revision.
 * Build output goes to stderr, keeping stdout for the command's result. A refused build aborts
 * the merge like any other failure.
 */
function rebuildMergedDeclarations(paths, log, gated) {
  const changed = git(paths.checkout, [
    "diff",
    "--cached",
    "--name-status",
    "--no-renames",
    "HEAD",
    "--",
    ...(gated ? ["packages/protocol/", "packages/client/"] : []),
    "packages/server/",
    "packages/plugin/",
    "packages/highlight/",
    "packages/relay/",
    "packages/cli/",
  ]);
  if (!changed && !gated) return false;
  const reinstall = dependencyKey(paths.checkout, "worktree") !== preparedDependencyKey(paths);
  if (reinstall && gated) throw new LiveDevRefusal("Dependency inputs changed during promotion.");
  if (!changed) return false;
  // TypeScript leaves outputs for removed sources behind. Disabling rename detection above
  // makes a moved source count as a removal from its old location.
  const clean = changed.split("\n").some((entry) => entry.startsWith("D\t"));
  // An interrupted recovery must never let the next commit check read the rejected outputs.
  writeFileSync(paths.mergeBuildPending, reinstall ? "dependencies" : "declarations");
  if (reinstall) {
    rmSync(paths.preparedKey, { force: true });
    installAndBuild(paths, log, { clean });
  } else {
    log("The merge changes built packages. Rebuilding their declarations for the commit hook.");
    buildMergeDeclarations(paths, clean ? "build:server:clean" : "build:server");
  }
  return reinstall;
}

function isAncestor(checkout, ancestor, descendant) {
  try {
    git(checkout, ["merge-base", "--is-ancestor", ancestor, descendant]);
    return true;
  } catch (error) {
    if (error.status === 1) return false;
    throw error;
  }
}

function metroPort(paths) {
  const receipt = readJson(path.join(paths.root, "metro.json"), null);
  const pid = receipt?.pid;
  if (!Number.isInteger(pid) || pid < 1 || !alive(pid)) {
    throw new LiveDevRefusal(
      "No running Metro launcher recorded. Supply its current --metro-port.",
    );
  }
  return receipt.port;
}

// Check the actual merge result, including lockfile and patch inputs. Never
// replace node_modules under the running Metro and certify its old module graph.
function requirePreparedMerge(paths, tree) {
  const files = git(paths.checkout, ["ls-tree", "-rz", "--name-only", tree], {
    maxBuffer: 16 * 1024 * 1024,
  }).split("\0");
  const tracked = new Set(files);
  const merged = dependencyKeyFromFiles("worktree", {
    read(relative) {
      if (!tracked.has(relative)) return undefined;
      return execFileSync(
        "git",
        ["-C", paths.checkout, "cat-file", "blob", `${tree}:${relative}`],
        {
          maxBuffer: 32 * 1024 * 1024,
        },
      );
    },
    patchNames: () =>
      files.filter((file) => file.startsWith("patches/")).map((file) => file.slice(8)),
  });
  if (merged !== preparedDependencyKey(paths)) {
    throw new LiveDevRefusal(
      "The merged dependency set is not running in Metro. In standard Lab, use live-dev sync for changes already on origin/main and wait for the new launcher. For an unmerged change, hold that slice and retry with the prepared set. Escalate to Builds if it cannot be split.",
    );
  }
}

function runChromium({ checkout, port, nonce, bundleTimeoutMs, bootTimeoutMs }) {
  const smoke = fileURLToPath(new URL("./live-dev-boot-smoke.mjs", import.meta.url));
  const timeout = bundleTimeoutMs + bootTimeoutMs + 13000; // browser launch and cleanup
  try {
    return execFileSync(
      process.execPath,
      [
        smoke,
        String(port),
        nonce,
        String(bundleTimeoutMs),
        String(bootTimeoutMs),
        path.join(checkout, REVISION_RECORD),
      ],
      {
        cwd: checkout,
        env: {
          HOME: process.env.HOME,
          PATH: process.env.PATH,
          PLAYWRIGHT_BROWSERS_PATH: process.env.PLAYWRIGHT_BROWSERS_PATH,
        },
        timeout,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
      },
    ).trim();
  } catch (error) {
    if (error.code === "ETIMEDOUT")
      throw new LiveDevRefusal(`Browser check timed out after ${timeout} ms.`);
    throw error;
  }
}

function verifyPromotion(
  paths,
  port,
  log,
  { checkBoot = runChromium, bundleTimeoutMs = 180000, bootTimeoutMs = 12000 },
) {
  const nonce = randomUUID();
  // The marker goes through Metro after all the merged files. An old bundle
  // or a different healthy checkout cannot satisfy this cold start.
  writeRevision(paths, nonce);
  const started = Date.now();
  const result = checkBoot({
    checkout: paths.checkout,
    port,
    nonce,
    bundleTimeoutMs,
    bootTimeoutMs,
  });
  if (result !== nonce) throw new LiveDevRefusal("Missing Chromium startup confirmation.");
  log(`Chromium verified web startup for the staged promotion in ${Date.now() - started} ms.`);
}

function promotionSettings(paths, promotion, log) {
  let port;
  const bypass = promotion?.skipBootSmoke;
  if (bypass !== undefined) {
    if (
      typeof bypass !== "string" ||
      !bypass.trim() ||
      bypass.startsWith("-") ||
      /[\r\n]/.test(bypass) ||
      bypass.length > 160
    ) {
      throw new LiveDevRefusal("Give --skip-boot-smoke a short, single-line reason.");
    }
    log("Emergency bypass: browser startup was NOT verified.");
  } else if (promotion) {
    for (const ms of [promotion.bootTimeoutMs, promotion.bundleTimeoutMs]) {
      if (ms !== undefined && (!Number.isInteger(ms) || ms < 1 || ms > 600000))
        throw new LiveDevRefusal("Browser timeouts must be between 1 and 600000 ms.");
    }
    port = promotion.metroPort ?? metroPort(paths);
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      throw new LiveDevRefusal("Invalid Metro port.");
    }
  }
  return { port, bypass };
}

/**
 * Whether every file change in `source` is already present in `target`: either the trees are
 * identical, or a 3-way merge of `source` into `target` produces `target`'s exact tree with
 * zero conflicts.
 */
function isTreeContained(checkout, source, target) {
  const sourceTree = git(checkout, ["rev-parse", "--verify", `${source}^{tree}`]);
  const targetTree = git(checkout, ["rev-parse", "--verify", `${target}^{tree}`]);
  if (sourceTree === targetTree) return true;
  try {
    const output = git(checkout, ["merge-tree", "--write-tree", "--no-messages", source, target], {
      maxBuffer: MERGE_TREE_MAX_BUFFER,
    });
    const newline = output.indexOf("\n");
    const mergedTree = (newline === -1 ? output : output.slice(0, newline)).trim();
    return mergedTree === targetTree;
  } catch (error) {
    if (error.status === 1) return false;
    if (error.status === 128 && /unrelated histories/i.test(String(error.stderr ?? "")))
      return false;
    throw error;
  }
}

function compactTimestamp(now = new Date()) {
  return now.toISOString().replace(/[-:.]/g, "");
}

/**
 * Rebuilds built packages whose sources changed between `oldHead` and `newHead` (during a
 * fast-forward or realignment, where no commit hook runs). Returns true when any build or
 * reinstall ran so the caller can request a dev server restart.
 */
function rebuildUpdatedPackages(paths, oldHead, newHead, log) {
  const changed = git(paths.checkout, [
    "diff",
    "--name-status",
    "--no-renames",
    oldHead,
    newHead,
    "--",
    ...ALL_BUILT_PACKAGES,
  ]);
  if (!changed) return false;
  const entries = changed.split("\n").filter(Boolean);
  const clean = entries.some((entry) => entry.startsWith("D\t"));
  const reinstall = dependencyKey(paths.checkout, "worktree") !== preparedDependencyKey(paths);
  const serverChanged = entries.some((entry) =>
    SERVER_STACK_PACKAGES.some((prefix) => entry.includes(`\t${prefix}`)),
  );
  const audioChanged = entries.some((entry) =>
    APP_DEP_ONLY_PACKAGES.some((prefix) => entry.includes(`\t${prefix}`)),
  );
  writeFileSync(
    paths.mergeBuildPending,
    reinstall || audioChanged ? "dependencies" : "declarations",
  );
  if (reinstall) {
    rmSync(paths.preparedKey, { force: true });
    installAndBuild(paths, log, { clean });
    return true;
  }
  log("The update changes built packages. Rebuilding their outputs.");
  if (serverChanged) {
    buildMergeDeclarations(paths, clean ? "build:server:clean" : "build:server");
  }
  if (audioChanged) {
    buildMergeDeclarations(paths, clean ? "build:app-deps:clean" : "build:app-deps:after-server");
  }
  return true;
}

function fastForwardLocked(paths, oldHead, target, label, log) {
  if (oldHead === target) {
    writeRevision(paths);
    refreshDependencies(paths, log);
    return oldHead;
  }
  let rebuilt = false;
  try {
    git(paths.checkout, ["merge", "--ff-only", target]);
    rebuilt = rebuildUpdatedPackages(paths, oldHead, target, log);
  } catch (error) {
    if (git(paths.checkout, ["rev-parse", "HEAD"]) !== oldHead) {
      git(paths.checkout, ["reset", "--hard", oldHead]);
    }
    const refusal = `Fast-forwarding ${label} was refused. ${error.stderr ?? error.message}`.trim();
    try {
      restoreMergeBuild(paths, log);
    } catch (recoveryError) {
      throw new LiveDevRefusal(
        `${refusal}\nBuild recovery failed. Run live-dev prepare. ${recoveryError.message}`,
      );
    }
    throw new LiveDevRefusal(refusal);
  }
  rmSync(paths.mergeBuildPending, { force: true });
  if (rebuilt) requestDevRestart(paths);
  writeRevision(paths);
  refreshDependencies(paths, log);
  return git(paths.checkout, ["rev-parse", "HEAD"]);
}

function realignLocked(paths, oldHead, mainSha, log) {
  const backupRef = `${LIVE_SYNC_BACKUP_PREFIX}${compactTimestamp()}-${oldHead.slice(0, 12)}`;
  git(paths.checkout, ["update-ref", backupRef, oldHead]);
  let rebuilt = false;
  try {
    git(paths.checkout, ["reset", "--hard", mainSha]);
    rebuilt = rebuildUpdatedPackages(paths, oldHead, mainSha, log);
  } catch (error) {
    if (git(paths.checkout, ["rev-parse", "HEAD"]) !== oldHead) {
      git(paths.checkout, ["reset", "--hard", oldHead]);
    }
    const refusal =
      `Realigning ${LIVE_BRANCH} onto main was refused. ${error.stderr ?? error.message}`.trim();
    try {
      restoreMergeBuild(paths, log);
    } catch (recoveryError) {
      throw new LiveDevRefusal(
        `${refusal}\nBuild recovery failed. Run live-dev prepare. ${recoveryError.message}`,
      );
    }
    throw new LiveDevRefusal(refusal);
  }
  rmSync(paths.mergeBuildPending, { force: true });
  if (rebuilt) requestDevRestart(paths);
  writeRevision(paths);
  refreshDependencies(paths, log);
  log(
    `Realigned ${LIVE_BRANCH} onto origin/main (${mainSha.slice(0, 12)}); saved previous HEAD at ${backupRef}.`,
  );
  return git(paths.checkout, ["rev-parse", "HEAD"]);
}

/**
 * Merges only when Git can do it without conflicts, checked first in memory, so conflict
 * markers never reach the watched tree and the owner's tab. Always creates a merge commit
 * through the repository hooks so unverified local branches cannot bypass pre-commit checks.
 */
function mergeLocked(paths, commitish, label, log, promotion) {
  requireLiveBranch(paths);
  requireClean(paths);
  requireRestoredMergeBuild(paths);
  requireReadableCommitCheck(paths);
  const oldHead = git(paths.checkout, ["rev-parse", "HEAD"]);
  const target = git(paths.checkout, ["rev-parse", "--verify", `${commitish}^{commit}`]);
  if (oldHead === target || isAncestor(paths.checkout, target, oldHead)) {
    writeRevision(paths);
    refreshDependencies(paths, log);
    return oldHead;
  }
  const { port, bypass } = promotionSettings(paths, promotion, log);
  let tree;
  try {
    tree = unionGit(paths, ["merge-tree", "--write-tree", "--name-only", "HEAD", target]).split(
      "\n",
    )[0];
  } catch (error) {
    // Output: the tree ID, conflicted paths, a blank line, then informational messages.
    const lines = (error.stdout ?? "").split("\n").slice(1);
    const end = lines.indexOf("");
    const conflicted = (end === -1 ? lines : lines.slice(0, end)).filter(Boolean);
    throw new LiveDevRefusal(
      `${label} conflicts with the live checkout${
        conflicted.length ? ` in ${conflicted.join(", ")}` : ""
      }; nothing changed.`,
    );
  }
  if (port) requirePreparedMerge(paths, tree);
  let rebuiltDependencies;
  try {
    unionGit(paths, ["merge", "--no-commit", "--no-ff", target]);
    // A union merge drops blank lines between entries; restore the repository's formatting.
    execFileSync("npm", ["run", "format:files", "--", ...UNION_FILES], {
      cwd: paths.checkout,
      stdio: "ignore",
    });
    git(paths.checkout, ["add", "--", ...UNION_FILES]);
    rebuiltDependencies = rebuildMergedDeclarations(paths, log, Boolean(port));
    if (port) verifyPromotion(paths, port, log, promotion);
    // Repository hooks run on the merge commit as on any other.
    const args = ["-m", `Merge ${label} into ${LIVE_BRANCH}`];
    if (bypass) args.push("-m", `Boot-Check: skipped by ${promotion.by} (${bypass.trim()})`);
    gitCommit(paths, args);
  } catch (error) {
    git(paths.checkout, ["merge", "--abort"]);
    const refusal =
      `Merging ${label} was refused. ${error.stderr?.toString().trim() || error.message}`.trim();
    try {
      restoreMergeBuild(paths, log);
      if (port) writeRevision(paths);
    } catch (recoveryError) {
      throw new LiveDevRefusal(
        `${refusal}\nBuild recovery failed. Run live-dev prepare. ${recoveryError.message}`,
      );
    }
    throw new LiveDevRefusal(refusal);
  }
  rmSync(paths.mergeBuildPending, { force: true });
  if (rebuiltDependencies) requestDevRestart(paths);
  writeRevision(paths);
  refreshDependencies(paths, log);
  return git(paths.checkout, ["rev-parse", "HEAD"]);
}

/** Only local branches on Host: a remote ref could carry unreviewed code from elsewhere. */
export function promote(paths, by, branch, log = console.log, options = {}) {
  if (!branch || branch.startsWith("-") || branch.includes(".."))
    throw new LiveDevRefusal("Name the local branch to promote.");
  let commitish;
  try {
    commitish = git(paths.checkout, [
      "rev-parse",
      "--verify",
      "--end-of-options",
      `refs/heads/${branch}^{commit}`,
    ]);
  } catch {
    throw new LiveDevRefusal(`${branch} is not a local branch.`);
  }
  return withLock(paths, by, () =>
    mergeLocked(paths, commitish, branch, log, { ...options, by: by.replace(/[\r\n]/g, " ") }),
  );
}

export function sync(paths, by, log = console.log) {
  git(paths.checkout, [
    "fetch",
    "--no-prune",
    "origin",
    "+refs/heads/main:refs/remotes/origin/main",
  ]);
  const mainSha = git(paths.checkout, ["rev-parse", "--verify", "refs/remotes/origin/main"]);
  return withLock(paths, by, () => {
    requireLiveBranch(paths);
    requireClean(paths);
    requireRestoredMergeBuild(paths);
    const oldHead = git(paths.checkout, ["rev-parse", "HEAD"]);
    if (oldHead === mainSha || isAncestor(paths.checkout, oldHead, mainSha)) {
      return fastForwardLocked(paths, oldHead, mainSha, "main", log);
    }
    if (isTreeContained(paths.checkout, oldHead, mainSha)) {
      return realignLocked(paths, oldHead, mainSha, log);
    }
    return mergeLocked(paths, mainSha, "main", log);
  });
}

/** Installs dependencies and builds what the web app imports from sibling packages. */
function installAndBuild(paths, log, { clean = false } = {}) {
  const options = { cwd: paths.checkout, stdio: "inherit" };
  log("Installing live checkout dependencies.");
  execFileSync(process.execPath, ["scripts/install-dependencies.mjs"], options);
  // The commit hook typechecks every package, and packages/cli imports the server's built
  // declarations, so a fresh checkout needs the server stack built before its first commit.
  log("Building the server stack.");
  execFileSync("npm", ["run", clean ? "build:server:clean" : "build:server"], options);
  log("Building app dependencies.");
  execFileSync("npm", ["run", clean ? "build:app-deps:clean" : "build:app-deps"], options);
  // Recorded only after success, so a failed install is retried next time.
  writeFileSync(paths.preparedKey, `${dependencyKey(paths.checkout, "worktree")}\n`);
  writeFileSync(paths.preparedNode, `${process.version}\n${process.execPath}\n`);
}

/**
 * The dependency key includes the Node version, so a command run under another Node than the one
 * that prepared the checkout sees "changed dependencies", reinstalls every package and takes the
 * live dev server down while it copies them. Agents' shells do not all resolve the same `node`.
 * A command that can reinstall therefore runs again under the Node that prepared the checkout,
 * or refuses when that Node is gone.
 */
const REINSTALLING_COMMANDS = new Set(["commit", "promote", "sync"]);
function runUnderPreparedNode(paths, command) {
  if (!REINSTALLING_COMMANDS.has(command) || !existsSync(paths.preparedNode)) return false;
  const [version, execPath] = readFileSync(paths.preparedNode, "utf8").trim().split("\n");
  if (!version || version === process.version) return false;
  if (!execPath || !existsSync(execPath))
    throw new LiveDevRefusal(
      `The live checkout was prepared with Node ${version}; this shell runs ${process.version}. ` +
        `Run this command with Node ${version} so it does not reinstall every package.`,
    );
  try {
    execFileSync(execPath, process.argv.slice(1), { stdio: "inherit" });
  } catch (error) {
    // The command already printed its own refusal or failure.
    process.exit(typeof error.status === "number" ? error.status : 1);
  }
  return true;
}

/** Files changed by commits made since the dev server started, and every uncommitted edit. */
function changedSinceDevServerStart(paths) {
  const { startedAt } = resolveDevServer(paths);
  const committed = startedAt
    ? git(paths.checkout, ["log", `--since=${startedAt}`, "--name-only", "--format="])
        .split("\n")
        .filter(Boolean)
    : [];
  return [...new Set([...committed, ...dirtyFiles(paths.checkout)])];
}

/**
 * Reports whether the dev server serves the named files as they are on disk; by default the
 * files changed since it started. `refresh` touches a stale file so Metro reads it again, but
 * leaves a file another thread has claimed to that thread.
 */
export async function served(paths, by, files, refresh) {
  const claims = readClaims(paths);
  const wanted = files.length
    ? files.map((file) => normalize(paths.checkout, file))
    : changedSinceDevServerStart(paths);
  return checkServed(paths, wanted, {
    refresh,
    skip: (file) => (claimOwner(claims, file) ?? by) !== by,
  });
}

/**
 * A commit ends with its hook's builds and checks, when file events are most likely to be lost.
 * Nudges the dev server for what it missed, including new files the committed ones import, and
 * says on stderr what it fixed or could not; stdout stays the commit hash.
 */
async function reportCommittedServed(paths) {
  const files = git(paths.checkout, ["diff-tree", "--no-commit-id", "--name-only", "-r", "HEAD"])
    .split("\n")
    .filter(Boolean);
  const claims = readClaims(paths);
  const result = await checkServed(paths, files, {
    refresh: true,
    // An imported file another thread has claimed is left to that thread.
    skip: (file) => !files.includes(file) && claimOwner(claims, file) !== null,
  });
  if (result.refreshed.length)
    console.error(
      `The live dev server had missed ${result.refreshed.length} file(s); they are current now: ${result.refreshed.join(", ")}`,
    );
  if (result.stale.length)
    console.error(
      `Warning: the live dev server still serves an older version of: ${result.stale.join(", ")}. ` +
        "The owner sees old code for these until they change again. Run live-dev served --refresh.",
    );
  if (result.unseen.length)
    console.error(
      `Warning: the live dev server has not noticed: ${result.unseen.join(", ")}. ` +
        "The live page cannot load while something imports them. Run live-dev served --refresh.",
    );
  for (const { file, imports } of result.unresolved)
    console.error(
      `Warning: ${file} imports ${imports}, which does not exist. The live page cannot load.`,
    );
  if (result.unknown.length)
    console.error(`The live dev server gave no usable answer for: ${result.unknown.join(", ")}.`);
}

export function prepare(paths, by, log = console.log) {
  return withLock(paths, by, () => {
    if (existsSync(paths.mergeBuildPending)) {
      const mergeHead = git(paths.checkout, ["rev-parse", "--git-path", "MERGE_HEAD"]);
      if (existsSync(path.resolve(paths.checkout, mergeHead))) {
        throw new LiveDevRefusal(
          "An interrupted Git merge is still staged. Save any unrelated edits, run git merge --abort in the live checkout, then run live-dev prepare.",
        );
      }
      requireClean(paths);
      restoreMergeBuild(paths, log);
    } else {
      installAndBuild(paths, log);
    }
    writeRevision(paths);
  });
}

function parse(argv) {
  const [command, ...rest] = argv;
  const options = {
    by: null,
    message: null,
    note: null,
    all: false,
    sinceBundle: false,
    ack: false,
    refresh: false,
    positional: [],
  };
  for (let index = 0; index < rest.length; index += 1) {
    const value = rest[index];
    if (value === "--by") options.by = rest[++index];
    else if (value === "-m") options.message = rest[++index];
    else if (value === "--note") options.note = rest[++index];
    else if (value === "--checkout") options.checkout = rest[++index];
    else if (value === "--metro-port") options.metroPort = Number(rest[++index]);
    else if (value === "--bundle-timeout-ms") options.bundleTimeoutMs = Number(rest[++index]);
    else if (value === "--boot-timeout-ms") options.bootTimeoutMs = Number(rest[++index]);
    else if (value === "--skip-boot-smoke") options.skipBootSmoke = rest[++index] ?? "";
    else if (value === "--all") options.all = true;
    else if (value === "--since-bundle") options.sinceBundle = true;
    else if (value === "--ack") options.ack = true;
    else if (value === "--refresh") options.refresh = true;
    else options.positional.push(value);
  }
  return { command, ...options };
}

async function main() {
  const args = parse(process.argv.slice(2));
  const paths = livePaths(path.resolve(args.checkout ?? defaultLiveCheckout()));
  if (!existsSync(paths.checkout))
    throw new LiveDevRefusal(`No live checkout at ${paths.checkout}. Turn on live dev mode first.`);
  const requireBy = () => {
    if (!args.by) throw new LiveDevRefusal("Say who you are with --by <thread title>.");
    return args.by;
  };
  if (runUnderPreparedNode(paths, args.command)) return;
  switch (args.command) {
    case "status": {
      const report = status(paths);
      // Is each uncommitted edit what the owner's tab is being served?
      const edits = await checkServed(
        paths,
        report.edits.map((edit) => edit.file),
      );
      report.devServer = {
        ...resolveDevServer(paths),
        staleEdits: edits.stale,
        unseenFiles: edits.unseen,
        unresolvedImports: edits.unresolved,
        ...(edits.unavailable ? { unavailable: edits.unavailable } : {}),
      };
      console.log(JSON.stringify(report, null, 2));
      return;
    }
    case "served":
      console.log(
        JSON.stringify(
          await served(paths, args.refresh ? requireBy() : args.by, args.positional, args.refresh),
          null,
          2,
        ),
      );
      return;
    case "console-errors":
      if (args.ack) {
        console.log(JSON.stringify(acknowledgeLiveConsoleErrors(paths), null, 2));
      } else {
        console.log(
          JSON.stringify(
            readLiveConsoleErrors(paths, { all: args.all, sinceBundle: args.sinceBundle }),
            null,
            2,
          ),
        );
      }
      return;
    case "claim":
      console.log(JSON.stringify(claim(paths, requireBy(), args.positional), null, 2));
      return;
    case "release":
      release(paths, requireBy(), args.positional);
      return;
    case "commit":
      console.log(commit(paths, requireBy(), args.message, args.note));
      await reportCommittedServed(paths);
      return;
    case "promote":
      console.log(promote(paths, requireBy(), args.positional[0], console.log, args));
      return;
    case "sync":
      console.log(sync(paths, requireBy()));
      return;
    case "prepare":
      prepare(paths, args.by ?? "the installation coordinator");
      return;
    case "revision":
      console.log(JSON.stringify(writeRevision(paths), null, 2));
      return;
    default:
      throw new LiveDevRefusal(
        `Unknown command ${args.command ?? "(none)"}. See the header of this script.`,
      );
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    await main();
  } catch (error) {
    console.error(error instanceof LiveDevRefusal ? `Refused: ${error.message}` : error);
    process.exit(1);
  }
}
