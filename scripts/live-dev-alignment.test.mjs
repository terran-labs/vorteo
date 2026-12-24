import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { dependencyKey } from "./lib/dependency-cache.mjs";
import { livePaths, promote, status, sync } from "./live-dev.mjs";

const GIT_ENV = {
  ...process.env,
  GIT_CONFIG_GLOBAL: os.devNull,
  GIT_CONFIG_NOSYSTEM: "1",
};

function runGit(cwd, ...args) {
  return execFileSync("git", ["-C", cwd, ...args], {
    encoding: "utf8",
    env: GIT_ENV,
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

function configureRepo(repo) {
  runGit(repo, "config", "user.name", "Fixture");
  runGit(repo, "config", "user.email", "fixture@example.invalid");
  runGit(repo, "config", "commit.gpgsign", "false");
  runGit(repo, "config", "core.hooksPath", os.devNull);
}

/**
 * Builds an isolated origin + live/main checkout footprint with the minimal manifests
 * `live-dev.mjs` expects (`package.json`, `package-lock.json`, `packages/app/package.json`,
 * `VORTEO_CHANGELOG.md`, `docs/vorteo-customizations.md`) and a matching `prepared-key` so
 * dependency refreshes stay local and fast.
 */
function makeLiveFixture({ buildMarkerFile = null } = {}) {
  const hostRoot = mkdtempSync(path.join(os.tmpdir(), "live-dev-align-"));
  const origin = path.join(hostRoot, "origin");
  const liveRoot = path.join(hostRoot, "live");
  const checkout = path.join(liveRoot, "source");
  mkdirSync(origin, { recursive: true });
  mkdirSync(liveRoot, { recursive: true });

  runGit(origin, "init", "--quiet", "--initial-branch=main");
  configureRepo(origin);

  const buildCommand = buildMarkerFile
    ? `node -e 'require("node:fs").appendFileSync(${JSON.stringify(buildMarkerFile)}, "build:server\\n")'`
    : 'node -e ""';
  const rootPackage = {
    name: "fixture-vorteo",
    version: "26.12.1900",
    private: true,
    scripts: {
      "format:files": 'node -e ""',
      "build:server": buildCommand,
      "build:server:clean": buildCommand,
      "build:app-deps:after-server": 'node -e ""',
      "build:app-deps:clean": 'node -e ""',
    },
  };
  const lockfile = {
    name: "fixture-vorteo",
    version: "26.12.1900",
    lockfileVersion: 3,
    packages: {
      "": { name: "fixture-vorteo", version: "26.12.1900" },
    },
  };

  mkdirSync(path.join(origin, "packages", "app", "src", "utils"), { recursive: true });
  mkdirSync(path.join(origin, "docs"), { recursive: true });
  writeFileSync(
    path.join(origin, ".gitignore"),
    "packages/app/src/utils/live-revision.local.json\n",
  );
  writeFileSync(path.join(origin, "package.json"), `${JSON.stringify(rootPackage, null, 2)}\n`);
  writeFileSync(path.join(origin, "package-lock.json"), `${JSON.stringify(lockfile, null, 2)}\n`);
  writeFileSync(
    path.join(origin, "packages", "app", "package.json"),
    `${JSON.stringify({ name: "@getpaseo/app", version: "26.12.1900" }, null, 2)}\n`,
  );
  writeFileSync(path.join(origin, "VORTEO_CHANGELOG.md"), "# Changelog\n\n## 26.12.1900\n");
  writeFileSync(path.join(origin, "docs", "vorteo-customizations.md"), "# Customizations\n");
  writeFileSync(path.join(origin, "app.txt"), "base\n");

  runGit(origin, "add", "-A");
  runGit(origin, "commit", "--quiet", "-m", "initial release");
  const baseSha = runGit(origin, "rev-parse", "HEAD");

  execFileSync("git", ["clone", "--quiet", origin, checkout], {
    encoding: "utf8",
    env: GIT_ENV,
    stdio: ["ignore", "pipe", "pipe"],
  });
  configureRepo(checkout);
  runGit(checkout, "checkout", "--quiet", "-b", "live/main", baseSha);
  mkdirSync(path.join(checkout, "packages", "app", "src", "utils"), { recursive: true });

  const paths = livePaths(checkout);
  writeFileSync(paths.preparedKey, `${dependencyKey(checkout, "worktree")}\n`);

  function commitFile(repo, relativePath, content, message) {
    const target = path.join(repo, relativePath);
    mkdirSync(path.dirname(target), { recursive: true });
    writeFileSync(target, content);
    runGit(repo, "add", "--", relativePath);
    runGit(repo, "commit", "--quiet", "-m", message);
    return runGit(repo, "rev-parse", "HEAD");
  }

  return {
    hostRoot,
    origin,
    checkout,
    paths,
    baseSha,
    commitFile,
    cleanup: () => rmSync(hostRoot, { recursive: true, force: true }),
  };
}

test("promote preserves the merge hook gate and sync realigns live/main once the branch reaches origin/main", () => {
  const fixture = makeLiveFixture();
  try {
    runGit(fixture.checkout, "checkout", "--quiet", "-b", "feat/linear", fixture.baseSha);
    const branchTip = fixture.commitFile(fixture.checkout, "app.txt", "linear\n", "linear change");
    runGit(fixture.checkout, "checkout", "--quiet", "live/main");

    const logs = [];
    // The browser check has its own tests; this fixture has no app to open.
    const promotedHead = promote(
      fixture.paths,
      "test-thread",
      "feat/linear",
      (line) => logs.push(line),
      { metroPort: 1, checkBoot: ({ nonce }) => nonce },
    );
    // promote keeps a real merge commit so repository pre-commit hooks always run on local branches.
    assert.notEqual(promotedHead, branchTip);
    assert.equal(runGit(fixture.checkout, "rev-parse", "HEAD"), promotedHead);
    assert.equal(
      runGit(fixture.checkout, "rev-list", "--parents", "-n", "1", "HEAD").split(" ").length,
      3,
    );

    const revision = JSON.parse(
      readFileSync(
        path.join(fixture.checkout, "packages", "app", "src", "utils", "live-revision.local.json"),
        "utf8",
      ),
    );
    assert.equal(revision.head, promotedHead);

    // Repeating promote on the already-merged branch is a clean no-op.
    assert.equal(
      promote(fixture.paths, "test-thread", "feat/linear", (line) => logs.push(line)),
      promotedHead,
    );

    // Once the promoted change lands on origin/main (even under a new commit hash), sync realigns
    // live/main back onto origin/main with a backup ref and aheadOfMain === 0.
    const mainSha = fixture.commitFile(fixture.origin, "app.txt", "linear\n", "PR merge of linear");
    const syncedHead = sync(fixture.paths, "test-thread", (line) => logs.push(line));
    assert.equal(syncedHead, mainSha);
    assert.equal(runGit(fixture.checkout, "rev-parse", "HEAD"), mainSha);
    assert.equal(status(fixture.paths).aheadOfMain, 0);
    const backupRefs = runGit(
      fixture.checkout,
      "for-each-ref",
      "--format=%(objectname)",
      "refs/vorteo/live-sync-backups/",
    );
    assert.equal(backupRefs, promotedHead);
  } finally {
    fixture.cleanup();
  }
});

test("sync fast-forwards cleanly when live/main is behind origin/main", () => {
  const fixture = makeLiveFixture();
  try {
    const mainSha = fixture.commitFile(fixture.origin, "app.txt", "from origin\n", "origin update");

    const logs = [];
    const head = sync(fixture.paths, "test-thread", (line) => logs.push(line));
    assert.equal(head, mainSha);
    assert.equal(runGit(fixture.checkout, "rev-parse", "HEAD"), mainSha);
    assert.equal(runGit(fixture.checkout, "rev-list", "--merges", `${fixture.baseSha}..HEAD`), "");
    assert.equal(status(fixture.paths).aheadOfMain, 0);
  } finally {
    fixture.cleanup();
  }
});

test("sync realigns diverged live/main onto origin/main when all changes are already in origin/main", () => {
  const fixture = makeLiveFixture();
  try {
    // Commit a fix on live/main, then cherry-pick the same fix onto origin/main plus an extra
    // main commit so commit hashes diverge while every file change on live/main is in origin/main.
    const liveSha = fixture.commitFile(fixture.checkout, "shared.txt", "same fix\n", "live tweak");

    fixture.commitFile(fixture.origin, "shared.txt", "same fix\n", "PR squash of live tweak");
    const mainSha = fixture.commitFile(fixture.origin, "extra.txt", "main work\n", "other PR");

    const logs = [];
    const head = sync(fixture.paths, "test-thread", (line) => logs.push(line));
    assert.equal(head, mainSha);
    assert.equal(runGit(fixture.checkout, "rev-parse", "HEAD"), mainSha);
    assert.equal(status(fixture.paths).aheadOfMain, 0);
    assert.equal(readFileSync(path.join(fixture.checkout, "shared.txt"), "utf8"), "same fix\n");
    assert.equal(readFileSync(path.join(fixture.checkout, "extra.txt"), "utf8"), "main work\n");

    const backupRefs = runGit(
      fixture.checkout,
      "for-each-ref",
      "--format=%(refname) %(objectname)",
      "refs/vorteo/live-sync-backups/",
    )
      .split("\n")
      .filter(Boolean);
    assert.equal(backupRefs.length, 1);
    const [refName, refSha] = backupRefs[0].split(" ");
    assert.match(
      refName,
      new RegExp(`^refs/vorteo/live-sync-backups/\\d{8}T\\d{9}Z-${liveSha.slice(0, 12)}$`),
    );
    assert.equal(refSha, liveSha);
    assert.ok(
      logs.some(
        (line) => line.includes("Realigned live/main onto origin/main") && line.includes(refName),
      ),
      `expected realignment log with backup ref, got: ${logs.join(" | ")}`,
    );
  } finally {
    fixture.cleanup();
  }
});

test("sync preserves unmerged local commits via merge instead of resetting", () => {
  const fixture = makeLiveFixture();
  try {
    const liveSha = fixture.commitFile(
      fixture.checkout,
      "local-only.txt",
      "unmerged work\n",
      "unmerged local tweak",
    );
    const mainSha = fixture.commitFile(
      fixture.origin,
      "origin-only.txt",
      "origin work\n",
      "origin commit",
    );

    const logs = [];
    const head = sync(fixture.paths, "test-thread", (line) => logs.push(line));
    assert.notEqual(head, mainSha);
    assert.notEqual(head, liveSha);
    assert.equal(
      readFileSync(path.join(fixture.checkout, "local-only.txt"), "utf8"),
      "unmerged work\n",
    );
    assert.equal(
      readFileSync(path.join(fixture.checkout, "origin-only.txt"), "utf8"),
      "origin work\n",
    );
    assert.ok(status(fixture.paths).aheadOfMain > 0);
    assert.equal(runGit(fixture.checkout, "for-each-ref", "refs/vorteo/live-sync-backups/"), "");
    assert.equal(
      runGit(fixture.checkout, "rev-list", "--parents", "-n", "1", "HEAD").split(" ").length,
      3,
    );

    // A subsequent sync when origin/main has not moved is a clean no-op that preserves HEAD.
    assert.equal(
      sync(fixture.paths, "test-thread", (line) => logs.push(line)),
      head,
    );
  } finally {
    fixture.cleanup();
  }
});

test("fast-forward rebuilds built packages and requests a dev restart when server sources change", () => {
  const markerDir = mkdtempSync(path.join(os.tmpdir(), "live-dev-build-marker-"));
  const buildMarkerFile = path.join(markerDir, "builds.log");
  const fixture = makeLiveFixture({ buildMarkerFile });
  try {
    const mainSha = fixture.commitFile(
      fixture.origin,
      "packages/server/src/example.ts",
      "export const v = 1;\n",
      "server change",
    );

    const logs = [];
    const head = sync(fixture.paths, "test-thread", (line) => logs.push(line));
    assert.equal(head, mainSha);
    assert.equal(readFileSync(buildMarkerFile, "utf8").trim(), "build:server");
    assert.equal(existsSync(fixture.paths.restartRequest), true);
  } finally {
    fixture.cleanup();
    rmSync(markerDir, { recursive: true, force: true });
  }
});

test("realignment with identical tree skips rebuilds and saves backup ref", () => {
  const markerDir = mkdtempSync(path.join(os.tmpdir(), "live-dev-realign-exact-"));
  const buildMarkerFile = path.join(markerDir, "builds.log");
  const fixture = makeLiveFixture({ buildMarkerFile });
  try {
    const liveSha = fixture.commitFile(
      fixture.checkout,
      "packages/server/src/example.ts",
      "export const v = 2;\n",
      "live server tweak",
    );
    const mainSha = fixture.commitFile(
      fixture.origin,
      "packages/server/src/example.ts",
      "export const v = 2;\n",
      "same server change on main",
    );

    const logs = [];
    const head = sync(fixture.paths, "test-thread", (line) => logs.push(line));
    assert.equal(head, mainSha);
    assert.equal(status(fixture.paths).aheadOfMain, 0);
    assert.equal(existsSync(buildMarkerFile), false);
    assert.equal(existsSync(fixture.paths.restartRequest), false);
    const backupRefs = runGit(
      fixture.checkout,
      "for-each-ref",
      "--format=%(objectname)",
      "refs/vorteo/live-sync-backups/",
    );
    assert.equal(backupRefs, liveSha);
  } finally {
    fixture.cleanup();
    rmSync(markerDir, { recursive: true, force: true });
  }
});
