import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { readCommitCheck } from "./lib/commit-check.mjs";

const PROTECTED_BRANCH = /^(?:(?:HEAD|main|master)$|(?:final|pr|release|compose|deploy|live)\/)/;
const SHARED_PACKAGE = /^packages\/(?:protocol|relay|client|plugin)\//;
const SECRET =
  /(?:gh[opsur]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|sk-(?:ant-(?:api|oat|ort|sid|admin)\d{2}|proj)-[A-Za-z0-9_-]{20,}|-----BEGIN [A-Z ]*PRIVATE KEY(?: BLOCK)?-----)/g;
const SYNTHETIC_TOKEN =
  /^(?:gh[opsur]_|github_pat_|sk-(?:ant-(?:api|oat|ort|sid|admin)\d{2}|proj)-)synthetic[_-]?(?:test|fixture)[_-]?\d+$/i;

export function isFastCommit(branch, env) {
  if (!branch || PROTECTED_BRANCH.test(branch) || env.VORTEO_GRADUATE_GATE === "1") {
    return false;
  }
  return /^(?:lab|exp)\//.test(branch) || env.VORTEO_FAST_COMMIT === "1";
}

export function touchesSharedPackages(stagedPaths) {
  return stagedPaths.some((path) => SHARED_PACKAGE.test(path));
}

/** The added and removed lines of a zero-context patch, each with its file. */
function changedLines(diff) {
  const added = [];
  const removed = new Map();
  let inHunk = false;
  let file = "";
  let lineNumber = 0;
  for (const line of diff.split("\n")) {
    if (line.startsWith("diff --git ")) {
      inHunk = false;
      // A deleted or binary file has no "+++ b/" line of its own.
      file = "";
    }
    if (!inHunk && line.startsWith("+++ ")) file = line.slice(4).replace(/^("?)b\//, "$1");
    if (line.startsWith("@@ ")) {
      inHunk = true;
      lineNumber = Number(line.match(/ \+(\d+)/)?.[1] ?? 1) - 1;
    }
    if (!inHunk) continue;
    if (line.startsWith("+")) {
      lineNumber += 1;
      added.push({ file, place: `${file}:${lineNumber}`, text: line.slice(1) });
    } else if (line.startsWith("-")) {
      if (!removed.has(file)) removed.set(file, []);
      removed.get(file).push(line.slice(1));
    }
  }
  return { added, removed };
}

function matchedWords(pattern, text) {
  const words = text.match(new RegExp(pattern, `${pattern.flags}g`)) ?? [];
  return pattern.ignoreCase ? words.map((word) => word.toLowerCase()) : words;
}

/**
 * Editing a line that already held a word brings nothing new into the file. One rule can name
 * several words, so the words count, not the rule.
 */
function addsWord(pattern, text, removedLines = []) {
  const words = matchedWords(pattern, text);
  if (words.length === 0) return false;
  const known = new Set(removedLines.flatMap((line) => matchedWords(pattern, line)));
  return words.some((word) => !known.has(word));
}

/**
 * `incomingDiff` is the same staged tree against the branch being merged. A merged line is this
 * commit's own only when it is new to both sides; the rest was committed before.
 */
export function checkStagedAdditions(diff, privacyPatterns = [], incomingDiff = null) {
  const { added, removed } = changedLines(diff);
  const newToIncoming =
    incomingDiff === null
      ? null
      : new Set(changedLines(incomingDiff).added.map(({ place }) => place));
  // Refusals name the place, never the text: this output ends up in logs and conversations.
  for (const { file, place, text } of added) {
    for (const [match] of text.matchAll(SECRET)) {
      if (!SYNTHETIC_TOKEN.test(match)) {
        throw new Error(`Staged additions contain a possible secret at ${place}.`);
      }
    }
    if (newToIncoming && !newToIncoming.has(place)) continue;
    if (privacyPatterns.some((pattern) => addsWord(pattern, text, removed.get(file)))) {
      throw new Error(`Staged additions match a local privacy rule at ${place}.`);
    }
  }
}

function git(...args) {
  try {
    return execFileSync("git", args, {
      encoding: "utf8",
      maxBuffer: 64 * 1024 * 1024,
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch {
    // Git's own message can include file contents or local paths.
    throw new Error("Could not inspect the staged changes or commit author.");
  }
}

function readPrivacyFile(file) {
  try {
    return readFileSync(file, "utf8")
      .split(/\r?\n/)
      .filter((line) => line.trim().length > 0)
      .map((line) => new RegExp(line));
  } catch {
    throw new Error("The configured local privacy rules could not be read or compiled.");
  }
}

/** Variables win over this machine's file, one by one. */
function localRules(env) {
  const privacyFile = env.VORTEO_PRECOMMIT_PRIVACY_REGEX_FILE;
  const requiredEmail = env.VORTEO_REQUIRED_AUTHOR_EMAIL;
  const machine = privacyFile && requiredEmail ? null : readCommitCheck();
  const rules = {
    privacyPatterns: privacyFile ? readPrivacyFile(privacyFile) : machine?.privatePatterns,
    authorEmail: requiredEmail || machine?.authorEmail,
    authorSource: requiredEmail
      ? "VORTEO_REQUIRED_AUTHOR_EMAIL"
      : "commit-check.json beside the live checkout",
  };
  const unchecked = [
    !rules.privacyPatterns && "private words",
    !rules.authorEmail && "the author address",
  ].filter(Boolean);
  if (unchecked.length > 0) {
    console.log(
      `[precommit] Not checked: ${unchecked.join(" and ")}. This machine has no commit-check.json beside its live checkout.`,
    );
  }
  return rules;
}

function requireAuthor(expected, source) {
  // Both addresses become public with the commit.
  for (const role of ["AUTHOR", "COMMITTER"]) {
    const email = git("var", `GIT_${role}_IDENT`).match(/<([^<>]+)> \d+ [+-]\d+\s*$/)?.[1];
    if (email !== expected) {
      throw new Error(
        `The resolved commit ${role.toLowerCase()} email is not the one this machine requires. Set GIT_AUTHOR_EMAIL and GIT_COMMITTER_EMAIL to the address in ${source}.`,
      );
    }
  }
}

function isMerge() {
  return existsSync(git("rev-parse", "--git-path", "MERGE_HEAD").trim());
}

function stagedDiff(...base) {
  return git(
    "diff",
    "--cached",
    "--patch",
    "--unified=0",
    "--no-color",
    "--no-ext-diff",
    "--no-textconv",
    "--no-renames",
    "--text",
    "--output-indicator-new=+",
    "--output-indicator-old=-",
    ...base,
    "--",
  );
}

function stagedSafety(env) {
  const { privacyPatterns = [], authorEmail, authorSource } = localRules(env);
  if (authorEmail) requireAuthor(authorEmail, authorSource);
  checkStagedAdditions(
    stagedDiff(),
    privacyPatterns,
    privacyPatterns.length > 0 && isMerge() ? stagedDiff("MERGE_HEAD") : null,
  );
}

function currentBranch() {
  const result = spawnSync("git", ["symbolic-ref", "--quiet", "HEAD"], {
    encoding: "utf8",
  });
  // Detached HEAD and failed branch detection both take the full gate.
  const ref = result.stdout?.trim();
  return result.status === 0 && ref?.startsWith("refs/heads/")
    ? ref.slice("refs/heads/".length)
    : "";
}

function run(command, args) {
  const result = spawnSync(command, args, {
    stdio: "inherit",
    shell: process.platform === "win32" && command === "npm",
  });
  if (result.error) throw result.error;
  return result.status ?? 1;
}

function main(subcommand, env) {
  if (subcommand === "staged-safety") {
    stagedSafety(env);
    return 0;
  }
  const branch = currentBranch();
  const fast = isFastCommit(branch, env);
  if (subcommand === "fresh-declarations") {
    if (
      fast &&
      !touchesSharedPackages(
        git("diff", "--cached", "--name-only", "-z", "--no-renames", "--").split("\0"),
      )
    ) {
      console.log("[fast-commit] Skipping fresh-declarations (no shared package staged).");
      return 0;
    }
    return run(process.execPath, ["scripts/ensure-fresh-declarations.mjs"]);
  }
  if (subcommand === "typecheck") {
    if (fast) {
      console.log(
        `[fast-commit] Skipping full monorepo typecheck on ${branch}. The full gate runs at PR or Stable graduation.`,
      );
      return 0;
    }
    return run("npm", ["run", "typecheck"]);
  }
  throw new Error("Expected staged-safety, fresh-declarations, or typecheck.");
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    process.exitCode = main(process.argv[2], process.env);
  } catch (error) {
    console.error(`[precommit] ${error.message}`);
    process.exitCode = 1;
  }
}
