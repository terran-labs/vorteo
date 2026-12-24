import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { checkStagedAdditions, isFastCommit, touchesSharedPackages } from "./precommit-gate.mjs";

test("protected branches and explicit graduation override the fast commit check", () => {
  const fast = { VORTEO_FAST_COMMIT: "1" };
  for (const branch of [
    "",
    "HEAD",
    "main",
    "master",
    "pr/1",
    "final/x",
    "release/x",
    "compose/x",
    "deploy/x",
    "live/main",
  ]) {
    assert.equal(isFastCommit(branch, fast), false);
  }
  assert.equal(isFastCommit("lab/example", { ...fast, VORTEO_GRADUATE_GATE: "1" }), false);
  assert.equal(isFastCommit("lab/example", {}), true);
  assert.equal(isFastCommit("exp/example", {}), true);
  assert.equal(isFastCommit("feature/example", fast), true);
  assert.equal(isFastCommit("feature/example", {}), false);
});

test("only changes inside shared packages require declaration refresh in the fast commit check", () => {
  assert.equal(
    touchesSharedPackages(["packages/client-example/file.ts", "packages/app/file.ts"]),
    false,
  );
  for (const name of ["protocol", "relay", "client", "plugin"]) {
    assert.equal(touchesSharedPackages([`packages/${name}/src/with space.ts`]), true);
  }
});

test("added secrets are rejected without disclosing their value", () => {
  const token = ["ghp", "_", "x".repeat(36)].join("");
  const synthetic = ["ghp", "_", "synthetic_fixture_", "1234567890"].join("");
  const diff = (lines) => `diff --git a/file b/file\n+++ b/file\n@@ -1 +1 @@\n${lines}`;
  assert.doesNotThrow(() => checkStagedAdditions(diff(`-${token}\n+${synthetic}`)));
  assert.throws(() => checkStagedAdditions(diff(`+clean\n+++ ${token} synthetic fixture`)), {
    message: "Staged additions contain a possible secret at file:2.",
  });
  for (const secret of [
    ["gho", "_", "x".repeat(36)].join(""),
    ["sk-ant", "-admin01-", "x".repeat(36)].join(""),
    ["sk-ant", "-ort01-", "x".repeat(36)].join(""),
    ["-----BEGIN PGP", " PRIVATE KEY BLOCK-----"].join(""),
  ]) {
    assert.throws(() => checkStagedAdditions(diff(`+${secret}`)), /possible secret at file:1/);
  }
});

test("a private word is refused only where a commit brings it in", () => {
  const word = [/private-example/];
  const diff = (lines) => `diff --git a/file b/file\n--- a/file\n+++ b/file\n@@ -1 +1 @@\n${lines}`;
  assert.doesNotThrow(() =>
    checkStagedAdditions(diff("-old private-example\n+new private-example"), word),
  );
  assert.throws(
    () => checkStagedAdditions(diff("-old\n+new private-example"), word),
    /privacy rule at file:1/,
  );
  // One rule can name several words; having held one does not let in another.
  const words = [/\b(?:alpha-host|beta-person)\b/i];
  assert.doesNotThrow(() =>
    checkStagedAdditions(diff("-on alpha-host\n+now on Alpha-Host"), words),
  );
  for (const added of ["on beta-person", "on alpha-host and beta-person"]) {
    assert.throws(
      () => checkStagedAdditions(diff(`-on alpha-host\n+${added}`), words),
      /privacy rule at file:1/,
    );
  }
  // Merges: a line the other branch already has is not this commit's.
  assert.doesNotThrow(() => checkStagedAdditions(diff("+private-example"), word, ""));
  assert.throws(
    () => checkStagedAdditions(diff("+private-example"), word, diff("+private-example")),
    /privacy rule at file:1/,
  );
});

test("staged safety uses the index, resolved author, and local privacy rules", () => {
  const cwd = mkdtempSync(join(tmpdir(), "precommit-gate-"));
  const script = fileURLToPath(new URL("./precommit-gate.mjs", import.meta.url));
  const author = "test@example.test";
  const env = {
    PATH: process.env.PATH,
    SystemRoot: process.env.SystemRoot,
    HOME: cwd,
    USERPROFILE: cwd,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_AUTHOR_NAME: "Example Author",
    GIT_AUTHOR_EMAIL: author,
    GIT_COMMITTER_NAME: "Example Author",
    GIT_COMMITTER_EMAIL: author,
    VORTEO_LIVE_CHECKOUT: join(cwd, "live", "source"),
    VORTEO_REQUIRED_AUTHOR_EMAIL: author,
    VORTEO_PRECOMMIT_PRIVACY_REGEX_FILE: join(cwd, "patterns"),
  };
  const git = (...args) => execFileSync("git", args, { cwd, env, stdio: "pipe" });
  const check = (overrides) =>
    spawnSync(process.execPath, [script, "staged-safety"], {
      cwd,
      env: { ...env, ...overrides },
      encoding: "utf8",
    });
  try {
    git("init", "--quiet");
    writeFileSync(join(cwd, "patterns"), "local-example\n");
    writeFileSync(join(cwd, "source"), "clean\n");
    git("add", "source");
    writeFileSync(join(cwd, "source"), "local-example\n");
    assert.equal(check().status, 0);
    const mismatch = check({ VORTEO_REQUIRED_AUTHOR_EMAIL: "other@example.test" });
    assert.equal(mismatch.status, 1);
    assert.match(mismatch.stderr, /resolved commit author email/);
    git("add", "source");
    const refused = check();
    assert.equal(refused.status, 1);
    assert.match(refused.stderr, /local privacy rule at source:1/);
    assert.doesNotMatch(refused.stderr, /local-example/);

    // Without the variables, the machine's own file decides; without either, it says so.
    const unset = {
      VORTEO_REQUIRED_AUTHOR_EMAIL: undefined,
      VORTEO_PRECOMMIT_PRIVACY_REGEX_FILE: undefined,
    };
    const unchecked = check(unset);
    assert.equal(unchecked.status, 0);
    assert.match(unchecked.stdout, /Not checked: private words and the author address/);
    const machineFile = join(cwd, "live", "commit-check.json");
    const rules = {
      authorEmail: author,
      privatePatterns: ["LOCAL-example"],
      exactPatterns: ["Resolved-Example"],
    };
    mkdirSync(join(cwd, "live"));
    writeFileSync(machineFile, JSON.stringify(rules));
    assert.match(check(unset).stderr, /local privacy rule at source:1/);
    assert.match(
      check({ ...unset, GIT_COMMITTER_EMAIL: "other@example.test" }).stderr,
      /resolved commit committer email.*GIT_COMMITTER_EMAIL/,
    );
    writeFileSync(machineFile, '{"privatePatterns": ["local-example"]');
    const broken = check(unset);
    assert.equal(broken.status, 1);
    assert.doesNotMatch(broken.stderr, /local-example/);

    // A merge is refused for the words its resolution adds, not for those it brings in.
    writeFileSync(machineFile, JSON.stringify(rules));
    git("commit", "--quiet", "-m", "Incoming");
    git("branch", "incoming");
    git("switch", "--quiet", "--orphan", "other");
    git("commit", "--quiet", "--allow-empty", "-m", "Other");
    git("merge", "--quiet", "--no-commit", "--allow-unrelated-histories", "incoming");
    const merge = check(unset);
    assert.equal(merge.status, 0, merge.stderr);
    assert.equal(merge.stdout, "");
    writeFileSync(join(cwd, "source"), "local-example\nresolved-example\n");
    git("add", "source");
    assert.equal(check(unset).status, 0);
    writeFileSync(join(cwd, "source"), "local-example\nResolved-Example\n");
    git("add", "source");
    assert.match(check(unset).stderr, /local privacy rule at source:2/);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});
