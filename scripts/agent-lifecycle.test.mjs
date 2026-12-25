import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { checkArchiveReadiness } from "./archive-readiness.mjs";
import { claim, commit as commitTweak, livePaths, promote } from "./live-dev.mjs";
import { dependencyKey } from "./lib/dependency-cache.mjs";
import {
  VORTEO_WORKTREE_LOCK_REASON,
  findGitleaks,
  unpublishedCommits,
} from "./lib/delivery-git.mjs";
import {
  prepareHostDelivery,
  resolveVersionOnlyConflicts,
  unionConflicts,
} from "./prepare-host-delivery.mjs";
import {
  PublishRefusal,
  assertReviewed,
  deleteMergedBranch,
  readDelegates,
  mergePullRequest,
  openPullRequest,
  preparePublication,
  waitForChecks,
} from "./publish-main.mjs";
import { createTaskWorktree, planTaskWorktree } from "./task-worktree.mjs";
import { MADE_BY_THREAD_FILE } from "../packages/server/src/utils/worktree-listing.ts";
import { applyCleanup, classifyWorktrees } from "./worktree-cleanup.mjs";

const roots = [];
after(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

function run(cwd, ...args) {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
}

// A bare origin with one commit on main and a clone checked out on main.
function fixture() {
  // Resolve the macOS /var -> /private/var symlink so Git and Node report the same paths.
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "agent-lifecycle-")));
  roots.push(root);
  const origin = path.join(root, "origin.git");
  const clone = path.join(root, "clone");
  run(root, "init", "--quiet", "--bare", "--initial-branch=main", origin);
  run(root, "clone", "--quiet", origin, clone);
  for (const [key, value] of [
    ["user.name", "Test"],
    ["user.email", "test@example.invalid"],
    ["commit.gpgsign", "false"],
    ["core.hooksPath", "/dev/null"],
  ]) {
    run(clone, "config", key, value);
  }
  commit(clone, "README.md", "base\n", "Base");
  run(clone, "push", "--quiet", "origin", "HEAD:main");
  run(clone, "fetch", "--quiet", "origin");
  return { root, origin, clone };
}

function commit(cwd, file, content, message) {
  writeFileSync(path.join(cwd, file), content);
  run(cwd, "add", file);
  run(cwd, "commit", "--quiet", "-m", message);
  return run(cwd, "rev-parse", "HEAD").trim();
}

function liveDeclarationFixture() {
  const { clone } = fixture();
  const sdk = "packages/plugin/src/index.d.ts";
  const declaration = "packages/plugin/dist/index.d.ts";
  for (const dir of ["packages/plugin/src", "packages/plugin/dist", "packages/app/src/utils"])
    mkdirSync(path.join(clone, dir), { recursive: true });
  writeFileSync(path.join(clone, ".gitignore"), "dist/\nlive-revision.local.json\n");
  writeFileSync(path.join(clone, "package-lock.json"), '{"packages":{}}\n');
  writeFileSync(path.join(clone, "packages/app/package.json"), '{"version":"1.0.0"}\n');
  mkdirSync(path.join(clone, "docs"));
  writeFileSync(path.join(clone, "VORTEO_CHANGELOG.md"), "# Changelog\n");
  writeFileSync(path.join(clone, "docs/vorteo-customizations.md"), "# Customizations\n");
  const scripts = {
    "build:server":
      "mkdir -p packages/plugin/dist && cp packages/plugin/src/*.d.ts packages/plugin/dist/",
    "build:server:clean": "rm -rf packages/plugin/dist && npm run build:server",
    "build:app-deps": "node -e ''",
    "build:app-deps:clean": "node -e ''",
    "format:files": "node -e '' --",
  };
  writeFileSync(path.join(clone, "package.json"), JSON.stringify({ scripts }));
  mkdirSync(path.join(clone, "scripts"));
  writeFileSync(
    path.join(clone, "scripts/install-dependencies.mjs"),
    `import { readFileSync, writeFileSync } from "node:fs";
const pkg = JSON.parse(readFileSync("package.json", "utf8"));
writeFileSync(".git/dependency-receipt", pkg.dependencies?.example ?? "baseline");\n`,
  );
  const oldTypes = "export declare const oldApi: string;\n";
  writeFileSync(path.join(clone, declaration), oldTypes);
  writeFileSync(path.join(clone, sdk), oldTypes);
  run(clone, "add", ".");
  run(clone, "commit", "-m", "Set up declaration fixture");
  run(clone, "branch", "live/main");
  run(clone, "switch", "-c", "sdk-change");
  const newTypes = oldTypes + "export declare const newApi: string;\n";
  commit(clone, sdk, newTypes, "Add SDK declaration");
  run(clone, "switch", "live/main");

  const paths = livePaths(clone);
  writeFileSync(paths.preparedKey, dependencyKey(clone, "worktree"));
  run(clone, "config", "core.hooksPath", ".git/hooks");
  return { clone, paths, sdk, declaration, oldTypes, newTypes };
}

function writePreCommitHook(clone, source) {
  const hook = path.join(clone, ".git/hooks/pre-commit");
  writeFileSync(hook, `#!/usr/bin/env bash\n${source}\n`);
  chmodSync(hook, 0o755);
}

test("promotion refuses a missing Metro launcher before changing the live checkout", () => {
  const { clone, paths } = liveDeclarationFixture();
  const base = run(clone, "rev-parse", "HEAD");
  assert.throws(() => promote(paths, "test", "sdk-change"), /No running Metro/);
  assert.equal(run(clone, "rev-parse", "HEAD"), base);
  assert.equal(run(clone, "status", "--porcelain"), "");
});

test("a dependency-only promotion refuses before staging or swapping installed dependencies", () => {
  const { clone, paths } = liveDeclarationFixture();
  const head = run(clone, "rev-parse", "HEAD");
  const pkg = JSON.parse(readFileSync(path.join(clone, "package.json"), "utf8"));
  run(clone, "switch", "-c", "new-deps");
  pkg.dependencies = { example: "1.0.0" };
  commit(clone, "package.json", JSON.stringify(pkg), "Change only dependencies");
  run(clone, "switch", "live/main");
  let checked = false;
  assert.throws(
    () =>
      promote(paths, "test", "new-deps", () => {}, {
        metroPort: 1234,
        checkBoot: () => {
          checked = true;
        },
      }),
    /merged dependency set/,
  );
  assert.equal(checked, false);
  assert.equal(run(clone, "rev-parse", "HEAD"), head);
  assert.equal(run(clone, "status", "--porcelain"), "");
  assert.equal(existsSync(path.join(clone, ".git/dependency-receipt")), false);
  assert.equal(existsSync(paths.restartRequest), false);
});

test("a refused boot restores the live checkout before the next verified promotion", () => {
  const { clone, paths, declaration, oldTypes, newTypes } = liveDeclarationFixture();
  const base = run(clone, "rev-parse", "HEAD");
  const record = () =>
    JSON.parse(
      readFileSync(path.join(clone, "packages/app/src/utils/live-revision.local.json"), "utf8"),
    );
  writeFileSync(
    path.join(paths.root, "metro.json"),
    JSON.stringify({ pid: process.pid, port: 1234 }),
  );
  const attempts = [];
  const checkBoot = ({ nonce, port }) => {
    assert.equal(port, 1234);
    assert.equal(record().bootNonce, nonce);
    assert.equal(run(clone, "rev-parse", "HEAD"), base);
    assert.equal(readFileSync(path.join(clone, declaration), "utf8"), newTypes);
    attempts.push(nonce);
    if (attempts.length === 1) throw Object.assign(new Error("RootErrorBoundary"), { stderr: "" });
    return nonce;
  };
  const verify = () => promote(paths, "test", "sdk-change", () => {}, { checkBoot });
  assert.throws(verify, /RootErrorBoundary/);
  assert.equal(run(clone, "rev-parse", "HEAD"), base);
  assert.equal(run(clone, "status", "--porcelain"), "");
  assert.equal(readFileSync(path.join(clone, declaration), "utf8"), oldTypes);
  assert.equal(record().bootNonce, undefined);
  assert.equal(record().head, base.trim());
  assert.equal(existsSync(paths.lock), false);
  const accepted = verify();
  assert.equal(new Set(attempts).size, 2);
  assert.equal(record().bootNonce, undefined);
  assert.equal(record().head, accepted);
  // Nothing left to bring in: a repeat succeeds without another browser check.
  assert.equal(verify(), accepted);
  assert.equal(attempts.length, 2);
  assert.equal(record().bootNonce, undefined);
  assert.equal(run(clone, "rev-parse", "HEAD").trim(), accepted);
  assert.equal(
    run(clone, "rev-parse", "HEAD^{tree}"),
    run(clone, "rev-parse", "sdk-change^{tree}"),
  );
});

test("live commits and merges carry the machine's address, not the checkout's own", () => {
  const { clone, paths } = liveDeclarationFixture();
  const addresses = () => run(clone, "show", "-s", "--format=%ae %ce", "HEAD").trim();
  writeFileSync(
    path.join(paths.root, "commit-check.json"),
    JSON.stringify({ authorEmail: "public@example.invalid", privatePatterns: ["private-example"] }),
  );
  claim(paths, "test", [path.join(clone, "README.md")]);
  writeFileSync(path.join(clone, "README.md"), "tweak\n");
  commitTweak(paths, "test", "Tweak", undefined, () => {});
  assert.equal(addresses(), "public@example.invalid public@example.invalid");
  promote(paths, "test", "sdk-change", () => {}, { skipBootSmoke: "address fixture" });
  assert.equal(addresses(), "public@example.invalid public@example.invalid");
  assert.equal(run(clone, "config", "user.email").trim(), "test@example.invalid");
  // A broken file refuses before anything is merged or checked in the browser.
  writeFileSync(path.join(paths.root, "commit-check.json"), "{");
  assert.throws(
    () =>
      promote(paths, "test", "sdk-change", () => {}, {
        checkBoot: () => assert.fail("The browser check ran."),
      }),
    /commit-check\.json/,
  );
});

test("live promotion refreshes plugin declarations before the merge hook reads them", () => {
  const { clone, paths, sdk, declaration, oldTypes, newTypes } = liveDeclarationFixture();
  writePreCommitHook(
    clone,
    `cmp -s ${sdk} ${declaration} || { echo "Stale plugin declaration" >&2; exit 1; }`,
  );
  assert.equal(readFileSync(path.join(clone, declaration), "utf8"), oldTypes);
  assert.throws(
    () => promote(paths, "test", "sdk-change", () => {}, { skipBootSmoke: "" }),
    /reason/,
  );
  promote(paths, "test", "sdk-change", () => {}, { skipBootSmoke: "declaration fixture" });
  assert.match(
    run(clone, "log", "-1", "--format=%B"),
    /Boot-Check: skipped by test .*declaration fixture/,
  );
  assert.equal(readFileSync(path.join(clone, declaration), "utf8"), newTypes);
  assert.equal(run(clone, "rev-list", "--parents", "-n", "1", "HEAD").trim().split(" ").length, 3);
});

test("live promotion refuses provider imports into a removed SDK module", () => {
  const { clone, paths, sdk, declaration, oldTypes } = liveDeclarationFixture();
  run(clone, "switch", "-c", "move-sdk-module");
  run(clone, "mv", sdk, "packages/plugin/src/moved.d.ts");
  commit(clone, "provider.ts", "import type { oldApi } from './plugin';\n", "Move SDK module");
  run(clone, "switch", "live/main");
  writePreCommitHook(
    clone,
    `test -f ${declaration} || { echo "Provider imports the removed SDK module" >&2; exit 1; }`,
  );
  assert.throws(
    () =>
      promote(paths, "test", "move-sdk-module", () => {}, { skipBootSmoke: "declaration fixture" }),
    /Provider imports the removed SDK module/,
  );
  assert.equal(readFileSync(path.join(clone, declaration), "utf8"), oldTypes);
  assert.ok(!existsSync(path.join(clone, "packages/plugin/dist/moved.d.ts")));
});

for (const changesDependencies of [false, true]) {
  const description = changesDependencies
    ? "a rejected live merge restores dependencies and declarations before the next promotion"
    : "a rejected live merge cannot leave declarations usable by the next promotion";
  test(description, () => {
    const { clone, paths, sdk, declaration, oldTypes } = liveDeclarationFixture();
    if (changesDependencies) {
      const packageFile = path.join(clone, "package.json");
      const pkg = JSON.parse(readFileSync(packageFile, "utf8"));
      run(clone, "switch", "sdk-change");
      commit(
        clone,
        "package.json",
        JSON.stringify({ ...pkg, dependencies: { example: "2.0.0" } }),
        "Change dependency inputs",
      );
      run(clone, "switch", "live/main");
    }
    run(clone, "switch", "-c", "provider-only");
    commit(clone, "provider.ts", "import type { newApi } from './plugin';\n", "Use new SDK");
    run(clone, "switch", "live/main");
    const base = run(clone, "rev-parse", "HEAD");
    writePreCommitHook(
      clone,
      `if ! git diff --cached --quiet -- ${sdk}; then
  grep -q newApi ${declaration} || { echo "SDK was not rebuilt" >&2; exit 1; }
  test ! -e ../restart-request || { echo "Premature dev restart" >&2; exit 1; }
  echo "Deliberate hook refusal" >&2
  exit 1
fi
grep -q newApi ${declaration} || { echo "Provider requires the rejected SDK export" >&2; exit 1; }`,
    );
    assert.throws(
      () =>
        promote(paths, "test", "sdk-change", () => {}, { skipBootSmoke: "declaration fixture" }),
      /Deliberate hook refusal/,
    );
    assert.equal(run(clone, "rev-parse", "HEAD"), base);
    assert.throws(
      () =>
        promote(paths, "test", "provider-only", () => {}, { skipBootSmoke: "declaration fixture" }),
      /Provider requires the rejected SDK export/,
    );
    assert.equal(readFileSync(path.join(clone, declaration), "utf8"), oldTypes);
    assert.equal(run(clone, "rev-parse", "HEAD"), base);
    if (changesDependencies) {
      assert.equal(readFileSync(path.join(clone, ".git/dependency-receipt"), "utf8"), "baseline");
      assert.equal(
        readFileSync(paths.preparedKey, "utf8").trim(),
        dependencyKey(clone, "worktree"),
      );
      assert.ok(existsSync(paths.restartRequest));
    }
  });
}

test("a clean checkout whose commits are on origin/main is ready", () => {
  const { clone } = fixture();
  const result = checkArchiveReadiness({ cwd: clone, fetch: false });
  assert.equal(result.ready, true);
  assert.deepEqual(result.blockers, []);
});

test("uncommitted and untracked files block archiving", () => {
  const { clone } = fixture();
  writeFileSync(path.join(clone, "README.md"), "edited\n");
  writeFileSync(path.join(clone, "notes.txt"), "draft\n");
  const result = checkArchiveReadiness({ cwd: clone, fetch: false });
  assert.equal(result.ready, false);
  assert.match(result.blockers[0], /Uncommitted changes: README\.md/);
  assert.match(result.blockers[1], /Untracked files: notes\.txt/);
});

test("a commit that never reached origin/main blocks archiving", () => {
  const { clone } = fixture();
  run(clone, "switch", "--quiet", "-c", "feat/x");
  commit(clone, "feature.txt", "x\n", "Add feature");
  const result = checkArchiveReadiness({ cwd: clone, fetch: false });
  assert.equal(result.ready, false);
  assert.match(result.blockers[0], /Commits not on origin\/main: [0-9a-f]{9} Add feature/);
});

test("work that reached origin/main by cherry-pick or squash counts as published", () => {
  const { clone, root } = fixture();
  run(clone, "switch", "--quiet", "-c", "feat/y");
  commit(clone, "a.txt", "a\n", "Add a");
  commit(clone, "b.txt", "b\n", "Add b");
  // Another checkout squashes both commits onto main and pushes.
  const other = path.join(root, "other");
  run(root, "clone", "--quiet", path.join(root, "origin.git"), other);
  run(other, "config", "user.name", "Test");
  run(other, "config", "user.email", "test@example.invalid");
  run(other, "config", "core.hooksPath", "/dev/null");
  run(other, "fetch", "--quiet", clone, "feat/y");
  run(other, "merge", "--quiet", "--squash", "FETCH_HEAD");
  run(other, "commit", "--quiet", "-m", "Squash a and b");
  run(other, "push", "--quiet", "origin", "HEAD:main");
  run(clone, "fetch", "--quiet", "origin");
  assert.deepEqual(unpublishedCommits(clone, "origin/main"), []);
  assert.equal(checkArchiveReadiness({ cwd: clone, fetch: false }).ready, true);
});

test("a picked commit counts as published without Git writing a merge to compare", () => {
  const { clone, root } = fixture();
  run(clone, "switch", "--quiet", "-c", "feat/z");
  commit(clone, "z.txt", "z\n", "Add z");
  // Another checkout picks the commit onto main and changes the file again.
  const other = path.join(root, "other");
  run(root, "clone", "--quiet", path.join(root, "origin.git"), other);
  run(other, "config", "user.name", "Test");
  run(other, "config", "user.email", "test@example.invalid");
  run(other, "config", "core.hooksPath", "/dev/null");
  run(other, "fetch", "--quiet", clone, "feat/z");
  commit(other, "before.txt", "before\n", "Unrelated");
  run(other, "cherry-pick", "FETCH_HEAD");
  commit(other, "z.txt", "z again\n", "Change z");
  run(other, "push", "--quiet", "origin", "HEAD:main");
  run(clone, "fetch", "--quiet", "origin");
  const objects = run(clone, "count-objects", "-v");
  assert.deepEqual(unpublishedCommits(clone, "origin/main"), []);
  assert.equal(run(clone, "count-objects", "-v"), objects);
});

test("an installed release that lacks the work blocks archiving when requested", () => {
  const { clone } = fixture();
  const installed = run(clone, "rev-parse", "HEAD").trim();
  commit(clone, "c.txt", "c\n", "Add c");
  run(clone, "push", "--quiet", "origin", "HEAD:main");
  run(clone, "fetch", "--quiet", "origin");
  const result = checkArchiveReadiness({ cwd: clone, fetch: false, installed });
  assert.equal(result.ready, false);
  assert.match(result.blockers[0], /installed release .* does not contain this work/);
  assert.equal(
    checkArchiveReadiness({
      cwd: clone,
      fetch: false,
      installed: run(clone, "rev-parse", "HEAD").trim(),
    }).ready,
    true,
  );
});

function fakeGitleaks(root) {
  const bin = path.join(root, "gitleaks");
  writeFileSync(bin, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  return { ...process.env, PASEO_GITLEAKS_BIN: bin };
}

const REPO = "owner/vorteo";
const REQUIRED = ["format", "scan"];
const ACTIONS = 15368;

// A fake gh backed by the fixture's bare origin. Merging creates a real merge commit on main.
// With `queue`, merging enqueues instead, and the merge lands after that many state polls.
function fakeGh({
  root,
  origin,
  checks = [],
  reviews = [],
  viewer = "owner",
  author = "owner",
  queue = 0,
  queueOutcome = "merged",
  refuseAutoMerge = false,
}) {
  const calls = [];
  const prs = [];
  const land = (pr) => {
    const merger = path.join(root, `merger-${pr.number}`);
    run(root, "clone", "--quiet", origin, merger);
    run(merger, "config", "user.name", "GitHub");
    run(merger, "config", "user.email", "noreply@example.invalid");
    run(
      merger,
      "merge",
      "--quiet",
      "--no-ff",
      "-m",
      `Merge pull request #${pr.number}`,
      pr.headRefOid,
    );
    run(merger, "push", "--quiet", "origin", "HEAD:main");
    pr.state = "MERGED";
    pr.inQueue = false;
    pr.mergeCommit = { oid: run(merger, "rev-parse", "HEAD").trim() };
  };
  const find = (number) => prs.find((entry) => String(entry.number) === String(number));
  const merge = (args) => {
    const pr = find(args[2]);
    if (refuseAutoMerge) {
      throw new Error(
        "GraphQL: Auto merge is not allowed for this repository (enablePullRequestAutoMerge)",
      );
    }
    assert.equal(args[args.indexOf("--match-head-commit") + 1], pr.headRefOid);
    assert.ok(args.includes("--merge"));
    assert.equal(queue, 0, "queued branches must use enqueuePullRequest");
    return land(pr);
  };
  // The publisher's GraphQL merge-state query; a queued entry lands after its polls.
  const mergeState = (args) => {
    const pr = find(args.find((arg) => arg.startsWith("number=")).slice("number=".length));
    if (pr.inQueue && (pr.queuePolls -= 1) < 0) {
      if (queueOutcome === "removed") pr.inQueue = false;
      else land(pr);
    }
    return JSON.stringify({
      id: pr.id,
      state: pr.state,
      headRefOid: pr.headRefOid,
      mergeCommit: pr.mergeCommit ?? null,
      isInMergeQueue: Boolean(pr.inQueue),
      mergeQueueEntry: pr.inQueue ? { state: "AWAITING_CHECKS", position: 1 } : null,
    });
  };
  const prCommands = {
    list: () => JSON.stringify(prs.filter((pr) => pr.state === "OPEN")),
    create: (args) => {
      const branch = args[args.indexOf("--head") + 1];
      const head = run(root, "--git-dir", origin, "rev-parse", `refs/heads/${branch}`).trim();
      prs.push({
        id: `PR_${prs.length + 1}`,
        number: prs.length + 1,
        state: "OPEN",
        baseRefName: "main",
        headRefName: branch,
        headRefOid: head,
        isCrossRepository: false,
        mergeable: "MERGEABLE",
        mergeStateStatus: "CLEAN",
        author: { login: author },
        url: `https://github.com/${REPO}/pull/${prs.length + 1}`,
      });
      return prs.at(-1).url;
    },
    view: (args) => JSON.stringify(find(args[2])),
    merge: (args) => {
      merge(args);
      return "";
    },
  };
  const gh = (args, { input } = {}) => {
    calls.push({ args, input });
    const [group, verb] = args;
    if (group === "api" && verb === "user") return viewer;
    if (group === "api" && verb.endsWith("/permission")) return "admin";
    if (group === "api" && verb === `repos/${REPO}`) return "owner";
    if (group === "pr" && verb in prCommands) return prCommands[verb](args);
    if (group === "api" && verb === "graphql") {
      if (!args.some((arg) => arg.includes("enqueuePullRequest("))) return mergeState(args);
      const id = args
        .find((arg) => arg.startsWith("pullRequestId="))
        .slice("pullRequestId=".length);
      const head = args
        .find((arg) => arg.startsWith("expectedHeadOid="))
        .slice("expectedHeadOid=".length);
      const pr = prs.find((entry) => entry.id === id);
      if (head !== pr.headRefOid)
        throw new Error("expectedHeadOid does not match pull request head");
      pr.inQueue = true;
      pr.queuePolls = queue;
      return JSON.stringify({
        data: { enqueuePullRequest: { mergeQueueEntry: { id: "queue-entry" } } },
      });
    }
    if (group === "api" && args.at(-3).includes("/check-runs")) {
      return checks.map((check) => JSON.stringify({ app: ACTIONS, ...check })).join("\n");
    }
    if (group === "api" && args.at(-3).includes("/reviews")) {
      return reviews.map((review) => JSON.stringify(review)).join("\n");
    }
    throw new Error(`unexpected gh ${args.join(" ")}`);
  };
  return { gh, calls, prs };
}

function branchFixture({ queue = false } = {}) {
  const setup = fixture();
  mkdirSync(path.join(setup.clone, ".github", "rulesets"), { recursive: true });
  commit(
    setup.clone,
    ".github/rulesets/main.json",
    JSON.stringify({
      rules: queue ? [{ type: "merge_queue" }] : [],
    }),
    "Set test ruleset",
  );
  run(setup.clone, "checkout", "--quiet", "-b", "feat/a");
  return setup;
}

const planFor = (clone, env, gh) =>
  preparePublication({
    cwd: clone,
    env,
    gh,
    repository: REPO,
    required: REQUIRED,
    checkApp: ACTIONS,
  });

const passing = REQUIRED.map((name, index) => ({
  id: index + 1,
  name,
  status: "completed",
  conclusion: "success",
}));

test("publishing refuses a dirty tree, main and a missing secret scanner, but not a branch behind main", () => {
  const { clone, root, origin } = fixture();
  const env = fakeGitleaks(root);
  const { gh } = fakeGh({ root, origin });
  const prepare = (extra = {}) =>
    preparePublication({ cwd: clone, env, gh, repository: REPO, required: REQUIRED, ...extra });
  commit(clone, "a.txt", "a\n", "Add a");
  assert.throws(() => prepare(), /named task or integration branch/);
  run(clone, "checkout", "--quiet", "-b", "feat/a");
  writeFileSync(path.join(clone, "draft.txt"), "x\n");
  assert.throws(() => prepare(), PublishRefusal);
  rmSync(path.join(clone, "draft.txt"));
  assert.throws(
    () => prepare({ env: { ...env, PASEO_GITLEAKS_BIN: path.join(root, "none") } }),
    /Gitleaks/,
  );
  // Someone else merges first: the branch goes ahead as is; GitHub judges conflicts.
  const main = advanceMain(root, origin);
  const plan = prepare();
  assert.equal(plan.remoteHead, main);
  assert.deepEqual(
    plan.outgoing.map((line) => line.split(" ").slice(1).join(" ")),
    ["Add a"],
  );
});

// Another checkout merges to main, leaving branches behind it.
function advanceMain(root, origin) {
  const other = path.join(root, `other-${Math.random().toString(36).slice(2)}`);
  run(root, "clone", "--quiet", origin, other);
  run(other, "config", "user.name", "Test");
  run(other, "config", "user.email", "test@example.invalid");
  run(other, "config", "core.hooksPath", "/dev/null");
  const head = commit(other, "b.txt", "b\n", "Add b");
  run(other, "push", "--quiet", "origin", "HEAD:main");
  return head;
}

test("a conflicting pull request is refused; one behind main waits in the merge queue until merged", async () => {
  const { clone, root, origin } = branchFixture({ queue: true });
  const env = fakeGitleaks(root);
  const head = commit(clone, "a.txt", "a\n", "Add a");
  const { gh, calls, prs } = fakeGh({ root, origin, checks: passing, queue: 2 });
  const plan = planFor(clone, env, gh);
  const pr = await openPullRequest(plan, { env, gh, pollMs: 0 });
  const behind = advanceMain(root, origin);
  prs[0].mergeable = "CONFLICTING";
  prs[0].mergeStateStatus = "DIRTY";
  await assert.rejects(
    mergePullRequest(plan, pr, { gh, wait: { pollMs: 0 } }),
    /conflicts with main\. Merge origin\/main into the branch, resolve the conflicts/,
  );
  assert.ok(!calls.some((call) => call.args[0] === "pr" && call.args[1] === "merge"));
  prs[0].mergeable = "MERGEABLE";
  prs[0].mergeStateStatus = "BEHIND";
  const progress = [];
  const result = await mergePullRequest(plan, pr, {
    gh,
    wait: { pollMs: 0 },
    log: (line) => progress.push(line),
  });
  assert.deepEqual(progress, ["In the merge queue at position 1: awaiting checks."]);
  assert.equal(prs[0].state, "MERGED");
  const enqueue = calls.filter((call) =>
    call.args.some((arg) => arg.includes("enqueuePullRequest(")),
  );
  assert.equal(enqueue.length, 1);
  assert.ok(enqueue[0].args.includes(`expectedHeadOid=${head}`));
  assert.ok(enqueue[0].args.includes(`pullRequestId=${pr.id}`));
  assert.equal(calls.filter((call) => call.args[1] === "merge").length, 0);
  assert.equal(run(clone, "ls-remote", "origin", "refs/heads/main").split(/\s+/)[0], result.main);
  for (const commitId of [head, behind, result.mergeCommit]) {
    assert.equal(run(clone, "merge-base", "--is-ancestor", commitId, result.main), "");
  }
});

test("without a merge queue, a pull request behind main is refused before merging", async () => {
  const { clone, root, origin } = branchFixture();
  const env = fakeGitleaks(root);
  commit(clone, "a.txt", "a\n", "Add a");
  const { gh, calls, prs } = fakeGh({ root, origin, checks: passing });
  const plan = planFor(clone, env, gh);
  const pr = await openPullRequest(plan, { env, gh, pollMs: 0 });
  prs[0].mergeable = "MERGEABLE";
  prs[0].mergeStateStatus = "BEHIND";
  await assert.rejects(
    mergePullRequest(plan, pr, { gh, wait: { pollMs: 0 }, ruleset: { rules: [] } }),
    /is behind main\. Merge origin\/main into the branch/,
  );
  assert.ok(!calls.some((call) => call.args[0] === "pr" && call.args[1] === "merge"));
});

test("when gh falls back to the disallowed auto-merge, the pull request is enqueued directly", async () => {
  const { clone, root, origin } = branchFixture();
  const env = fakeGitleaks(root);
  const head = commit(clone, "a.txt", "a\n", "Add a");
  const { gh, calls } = fakeGh({ root, origin, checks: passing, queue: 1, refuseAutoMerge: true });
  const plan = planFor(clone, env, gh);
  const pr = await openPullRequest(plan, { env, gh, pollMs: 0 });
  const result = await mergePullRequest(plan, pr, { gh, wait: { pollMs: 0 } });
  assert.ok(calls.some((call) => call.args.some((arg) => arg === `pullRequestId=${pr.id}`)));
  assert.equal(run(clone, "merge-base", "--is-ancestor", head, result.main), "");
});

test("publishing opens a pull request, waits for required checks and merges with a merge commit", async () => {
  const { clone, root, origin } = branchFixture();
  const env = fakeGitleaks(root);
  const head = commit(clone, "a.txt", "a\n", "Add a");
  const checks = [{ id: 1, name: "format", status: "in_progress", conclusion: null }];
  const { gh, calls } = fakeGh({ root, origin, checks });
  const plan = planFor(clone, env, gh);
  const pr = await openPullRequest(plan, { env, gh, pollMs: 0 });
  assert.equal(pr.headRefOid, head);
  assert.equal(run(clone, "ls-remote", "origin", "refs/heads/feat/a").split(/\s+/)[0], head);
  assert.match(calls.find((call) => call.args[1] === "create").input, /^\(AI Generated\)\n\n/);
  // Reusing the branch finds the same pull request instead of opening another.
  assert.equal((await openPullRequest(plan, { env, gh, pollMs: 0 })).number, pr.number);
  assert.equal(assertReviewed(plan, pr, { gh }), "authored by this installation's account");
  let polls = 0;
  await waitForChecks(plan, {
    gh,
    pollMs: 0,
    log: () => {
      polls += 1;
      checks.splice(0, checks.length, ...passing);
    },
  });
  assert.equal(polls, 1);
  const result = await mergePullRequest(plan, pr, { gh, wait: { pollMs: 0 } });
  assert.deepEqual(
    calls.filter((call) => call.args[1] === "merge").map((call) => call.args),
    [["pr", "merge", String(pr.number), "-R", REPO, "--merge", "--match-head-commit", head]],
  );
  assert.equal(
    calls.some((call) => call.args.some((arg) => arg.includes("enqueuePullRequest("))),
    false,
  );
  const parents = run(clone, "rev-list", "--parents", "-n", "1", result.mergeCommit)
    .trim()
    .split(" ");
  assert.equal(parents.length, 3);
  assert.equal(parents[2], head);
  assert.equal(
    run(clone, "ls-remote", "origin", "refs/heads/main").split(/\s+/)[0],
    result.mergeCommit,
  );
  // The branch stays unless deletion is requested.
  assert.equal(run(clone, "ls-remote", "origin", "refs/heads/feat/a").split(/\s+/)[0], head);
  assert.equal(deleteMergedBranch(plan, env), true);
  assert.equal(run(clone, "ls-remote", "origin", "refs/heads/feat/a"), "");
});

test("publishing refuses outside Builds before accessing the repository", () => {
  const { root } = fixture();
  const env = { ...process.env };
  delete env.VORTEO_BUILDS;
  assert.throws(
    () =>
      execFileSync(process.execPath, [path.resolve("scripts/publish-main.mjs")], {
        cwd: root,
        env,
        stdio: "pipe",
      }),
    (error) =>
      error.status === 1 && /reserved for the Vorteo :: Builds thread/.test(String(error.stderr)),
  );
});

for (const outcome of ["removed", "head mismatch"]) {
  test(`queue publication refuses ${outcome}`, async () => {
    const { clone, root, origin } = branchFixture({ queue: true });
    const env = fakeGitleaks(root);
    commit(clone, "a.txt", "a\n", "Add a");
    const { gh, prs, calls } = fakeGh({ root, origin, queue: 1, queueOutcome: "removed" });
    const plan = planFor(clone, env, gh);
    const pr = await openPullRequest(plan, { env, gh, pollMs: 0 });
    if (outcome === "head mismatch") prs[0].headRefOid = "0".repeat(40);
    await assert.rejects(
      mergePullRequest(plan, pr, { gh, wait: { pollMs: 0, absentPolls: 0 } }),
      outcome === "removed"
        ? /left the merge queue without merging/
        : /expectedHeadOid does not match/,
    );
    assert.equal(prs[0].state, "OPEN");
    assert.equal(calls.filter((call) => call.args[1] === "merge").length, 0);
  });
}

test("required checks refuse failures, neutral results and other apps' runs", async () => {
  const { clone, root, origin } = branchFixture();
  const env = fakeGitleaks(root);
  commit(clone, "a.txt", "a\n", "Add a");
  const checks = [
    { id: 1, name: "format", status: "completed", conclusion: "success" },
    { id: 2, name: "scan", status: "completed", conclusion: "neutral" },
  ];
  const { gh } = fakeGh({ root, origin, checks });
  const plan = planFor(clone, env, gh);
  await assert.rejects(waitForChecks(plan, { gh, pollMs: 0 }), /scan \(neutral\)/);
  // A run from another app with a required name is ignored, so scan stays pending.
  checks.splice(1, 1, { id: 3, name: "scan", status: "completed", conclusion: "success", app: 1 });
  await assert.rejects(
    waitForChecks(plan, { gh, pollMs: 0, timeoutMs: 0 }),
    /Timed out waiting for scan/,
  );
});

test("a cancelled run waits briefly for its replacement before refusing", async () => {
  const { clone, root, origin } = branchFixture();
  const env = fakeGitleaks(root);
  commit(clone, "a.txt", "a\n", "Add a");
  const checks = [
    { id: 1, name: "format", status: "completed", conclusion: "success" },
    { id: 2, name: "scan", status: "completed", conclusion: "cancelled" },
  ];
  const { gh } = fakeGh({ root, origin, checks });
  const plan = planFor(clone, env, gh);
  await assert.rejects(
    waitForChecks(plan, { gh, pollMs: 0, cancelledPolls: 2 }),
    /scan \(cancelled\)/,
  );
  let polls = 0;
  await waitForChecks(plan, {
    gh,
    pollMs: 0,
    cancelledPolls: 2,
    log: () => {
      polls += 1;
      checks.push({ id: 3, name: "scan", status: "completed", conclusion: "success" });
    },
  });
  assert.equal(polls, 1);
});

test("reviews count only from writers, by their latest decision, and change requests block all", () => {
  const plan = { repository: REPO, head: "abc" };
  const fork = { number: 7, isCrossRepository: true, author: { login: "contributor" } };
  const review = (overrides) => ({
    id: 1,
    state: "APPROVED",
    commit_id: "abc",
    user: "owner",
    ...overrides,
  });
  const permissions = { owner: "admin", helper: "write", reader: "read", "builds-bot": "write" };
  const gh =
    (reviews, viewer = "builds-bot") =>
    (args) => {
      if (args[1] === "user") return viewer;
      if (args[1] === `repos/${REPO}`) return "owner";
      const permission = /collaborators\/([^/]+)\/permission/.exec(args[1]);
      if (permission) return permissions[permission[1]] ?? "none";
      return reviews.map((entry) => JSON.stringify(entry)).join("\n");
    };
  const refuses = (pr, reviews, pattern, options = {}) =>
    assert.throws(
      () =>
        assertReviewed(plan, pr, {
          gh: gh(reviews, options.viewer),
          delegates: options.delegates ?? [],
        }),
      pattern,
    );
  const accepts = (pr, reviews, options = {}) =>
    assertReviewed(plan, pr, {
      gh: gh(reviews, options.viewer),
      delegates: options.delegates ?? [],
    });
  refuses(fork, [], /waits for review/);
  refuses(fork, [review({ commit_id: "old" })], /waits for review/);
  refuses(fork, [review({ user: "reader" })], /waits for review/);
  // A later change request from the same reviewer supersedes the approval.
  refuses(fork, [review({}), review({ id: 2, state: "CHANGES_REQUESTED" })], /changes requested/);
  // A dismissed change request no longer blocks; a reader's request never did.
  assert.equal(
    accepts(fork, [
      review({}),
      review({ id: 2, user: "helper", state: "CHANGES_REQUESTED" }),
      review({ id: 3, user: "helper", state: "DISMISSED" }),
      review({ id: 4, user: "reader", state: "CHANGES_REQUESTED" }),
    ]),
    "approved on its head",
  );
  // The account agents run as cannot approve on the owner's behalf.
  refuses(fork, [review({})], /other than owner/, { viewer: "owner" });
  assert.equal(accepts(fork, [review({})], { viewer: "builds-bot" }), "approved on its head");
  // Deleted users and bots are skipped instead of breaking the permission lookup.
  refuses(fork, [review({ user: null }), review({ id: 2, user: "ci[bot]" })], /waits for review/);
  // Write access alone does not delegate approval; an explicit delegate does.
  refuses(fork, [review({ user: "helper" })], /owner or a delegated approver/);
  assert.equal(
    accepts(fork, [review({ user: "helper" })], { delegates: ["helper"] }),
    "approved on its head",
  );
  // A writer who is not an approver cannot self-merge as "this installation".
  const helperOwn = { ...fork, isCrossRepository: false, author: { login: "helper" } };
  refuses(helperOwn, [], /waits for review/, { viewer: "helper" });
  // A same-repository branch from another account is not this installation's own work.
  refuses(
    { ...fork, isCrossRepository: false, author: { login: "helper" } },
    [],
    /waits for review/,
  );
  const own = { ...fork, isCrossRepository: false, author: { login: "owner" } };
  assert.equal(accepts(own, [], { viewer: "owner" }), "authored by this installation's account");
  // Even this installation's own pull request stops on a writer's change request.
  refuses(
    own,
    [review({ user: "helper", state: "CHANGES_REQUESTED" })],
    /changes requested by helper/,
    { viewer: "owner" },
  );
});

test("delegated approvers come from the base branch, not the pull request", () => {
  const { clone, root, origin } = branchFixture();
  const env = fakeGitleaks(root);
  run(clone, "checkout", "--quiet", "main");
  mkdirSync(path.join(clone, ".github"), { recursive: true });
  const file = path.join(clone, ".github", "delivery-approvers.json");
  writeFileSync(file, JSON.stringify({ approvers: ["delegate"] }));
  run(clone, "add", ".github");
  run(clone, "commit", "--quiet", "-m", "Delegate");
  run(clone, "push", "--quiet", "origin", "HEAD:main");
  run(clone, "checkout", "--quiet", "-B", "feat/a");
  commit(
    clone,
    ".github/delivery-approvers.json",
    JSON.stringify({ approvers: ["intruder"] }),
    "Self-approve",
  );
  const { gh } = fakeGh({ root, origin });
  assert.deepEqual(readDelegates(planFor(clone, env, gh)), ["delegate"]);
});

test("finds Gitleaks through an explicit override", () => {
  const { root } = fixture();
  const env = fakeGitleaks(root);
  assert.equal(findGitleaks(env), env.PASEO_GITLEAKS_BIN);
});

test("task worktrees are siblings from the fetched base with validated names", () => {
  const { clone } = fixture();
  assert.throws(() => planTaskWorktree({ cwd: clone, slug: "Bad Slug" }), /kebab-case/);
  assert.throws(() => planTaskWorktree({ cwd: clone, slug: "x", branch: "x" }), /Branch names/);
  const plan = planTaskWorktree({ cwd: clone, slug: "folder-browser", env: {} });
  assert.equal(plan.location, path.join(path.dirname(clone), "clone-folder-browser"));
  createTaskWorktree(plan, { install: false, env: { PASEO_AGENT_ID: "thread-1" } });
  assert.equal(
    run(plan.location, "rev-parse", "--abbrev-ref", "HEAD").trim(),
    "feat/folder-browser",
  );
  // Proof for the Host that a thread of its own made this worktree.
  const gitDir = run(plan.location, "rev-parse", "--absolute-git-dir").trim();
  assert.equal(readFileSync(path.join(gitDir, MADE_BY_THREAD_FILE), "utf8"), "thread-1\n");
  assert.throws(() => createTaskWorktree(plan, { install: false }), /already exists/);
  // Planning from inside a linked worktree still names siblings after the primary checkout.
  const nested = planTaskWorktree({ cwd: plan.location, slug: "second", env: {} });
  assert.equal(nested.location, path.join(path.dirname(clone), "clone-second"));
});

test("cleanup removes only idle worktrees whose work is published", () => {
  const { clone } = fixture();
  const make = (slug) => {
    const plan = planTaskWorktree({ cwd: clone, slug, env: {} });
    createTaskWorktree(plan, { install: false });
    return plan.location;
  };
  const published = make("published");
  const unpublished = make("unpublished");
  commit(unpublished, "u.txt", "u\n", "Unpublished work");
  const dirty = make("dirty");
  writeFileSync(path.join(dirty, "draft.txt"), "x\n");
  const now = Date.now();
  const entries = classifyWorktrees({ cwd: clone, fetch: false, now: now + 48 * 3_600_000 });
  const byPath = Object.fromEntries(entries.map((entry) => [entry.path, entry]));
  assert.equal(byPath[published].action, "remove");
  assert.equal(byPath[unpublished].action, "keep");
  assert.match(byPath[unpublished].reason, /Unpublished work/);
  assert.equal(byPath[dirty].action, "keep");
  // Recently used worktrees stay even when published.
  assert.equal(
    classifyWorktrees({ cwd: clone, fetch: false, now }).find((entry) => entry.path === published)
      .action,
    "keep",
  );
  // Task worktrees carry Vorteo's lock, which cleanup lifts only for the one it removes.
  assert.match(run(clone, "worktree", "list", "--porcelain"), /locked Vorteo worktree/);
  applyCleanup({ cwd: clone, target: "origin/main", entries });
  assert.equal(existsSync(published), false);
  assert.equal(existsSync(unpublished), true);
  assert.equal(existsSync(dirty), true);
  assert.equal(run(clone, "branch", "--list", "feat/published").trim(), "");
});

test("scripts and the daemon write the same Vorteo worktree lock reason", () => {
  const daemon = readFileSync(
    new URL("../packages/server/src/utils/worktree.ts", import.meta.url),
    "utf8",
  ).replace(/\s+/g, " ");
  assert.ok(daemon.includes(JSON.stringify(VORTEO_WORKTREE_LOCK_REASON)));
});

test("cleanup keeps worktrees from other environments unless asked to prune", () => {
  const { clone } = fixture();
  // An unlocked worktree someone added by hand, and a locked task worktree, both hidden.
  const manual = `${clone}-manual`;
  run(clone, "worktree", "add", "--quiet", "-b", "manual", manual);
  rmSync(manual, { recursive: true, force: true });
  const plan = planTaskWorktree({ cwd: clone, slug: "elsewhere", env: {} });
  createTaskWorktree(plan, { install: false });
  rmSync(plan.location, { recursive: true, force: true });
  const byPath = (options) =>
    Object.fromEntries(
      classifyWorktrees({ cwd: clone, fetch: false, ...options }).map((entry) => [
        entry.path,
        entry,
      ]),
    );
  const kept = byPath({});
  assert.equal(kept[manual].action, "keep");
  assert.match(kept[manual].reason, /another environment/);
  const pruned = byPath({ pruneMissing: true });
  assert.equal(pruned[manual].action, "prune");
  // Git never prunes a locked worktree, so cleanup does not claim it will.
  assert.equal(pruned[plan.location].action, "keep");
  assert.match(pruned[plan.location].reason, /Locked/);
});

test("the lock migration takes only Vorteo worktree layouts and unlocks only Vorteo locks", () => {
  const { clone } = fixture();
  const add = (location, branch) =>
    run(clone, "worktree", "add", "--quiet", "-b", branch, location);
  const sibling = `${clone}-task`;
  const rooted = path.join(path.dirname(clone), "installation-worktrees", "job");
  const unrelated = path.join(path.dirname(clone), "elsewhere", "mine");
  const otherLock = `${clone}-held`;
  add(sibling, "sibling");
  add(rooted, "rooted");
  add(unrelated, "unrelated");
  add(otherLock, "held");
  run(clone, "worktree", "lock", "--reason", "Mechanic hold", otherLock);
  rmSync(rooted, { recursive: true, force: true });
  const migrate = (...args) =>
    JSON.parse(
      execFileSync(process.execPath, [path.resolve("scripts/worktree-locks.mjs"), ...args], {
        encoding: "utf8",
      }),
    );
  const root = path.dirname(rooted);
  assert.deepEqual(
    migrate("--repo", clone, "--root", root).changed.sort(),
    [rooted, sibling].sort(),
  );
  migrate("--repo", clone, "--root", root, "--apply");
  const reasons = () =>
    Object.fromEntries(
      run(clone, "worktree", "list", "--porcelain")
        .split("\n\n")
        .map((block) => [
          /^worktree (.*)$/m.exec(block)?.[1],
          /^locked ?(.*)$/m.exec(block)?.[1] ?? null,
        ]),
    );
  assert.equal(reasons()[sibling], VORTEO_WORKTREE_LOCK_REASON);
  assert.equal(reasons()[rooted], VORTEO_WORKTREE_LOCK_REASON);
  assert.equal(reasons()[unrelated], null);
  // Unlocking before a downgrade lifts Vorteo's locks and nothing else.
  migrate("--repo", clone, "--unlock", "--apply");
  assert.equal(reasons()[sibling], null);
  assert.equal(reasons()[rooted], null);
  assert.equal(reasons()[otherLock], "Mechanic hold");
});

test("release-note conflicts keep both sides", () => {
  const merged = unionConflicts(
    [
      "intro",
      "<<<<<<< HEAD",
      "## 2",
      "",
      "- ours",
      "=======",
      "## 3",
      "- theirs",
      ">>>>>>> x",
      "## 1",
    ].join("\n"),
  );
  assert.equal(merged, ["intro", "## 2", "", "- ours", "", "## 3", "- theirs", "## 1"].join("\n"));
});

test("Host delivery starts at the installed commit, then merges publications before main", () => {
  const { clone, root } = fixture();
  const notes = (entry) => `# Changelog\n\n${entry}\n## 0 - 2026-01-01\n\n- base\n`;
  commit(clone, "VORTEO_CHANGELOG.md", notes(""), "Notes");
  run(clone, "push", "--quiet", "origin", "HEAD:main");
  // The installation's source repository holds the installed commit and a publication record.
  const source = path.join(root, "source");
  run(root, "clone", "--quiet", path.join(root, "origin.git"), source);
  run(source, "config", "user.name", "Test");
  run(source, "config", "user.email", "test@example.invalid");
  const installed = commit(
    source,
    "VORTEO_CHANGELOG.md",
    notes("## 2 - 2026-01-02\n\n- installed\n"),
    "Installed",
  );
  run(source, "switch", "--quiet", "-c", "pub");
  const publication = commit(source, "pub.txt", "p\n", "Published interface");
  run(source, "update-ref", `refs/vorteo-publications/${publication}`, publication);
  run(source, "switch", "--quiet", "main");
  // GitHub main moves on with its own release note.
  commit(clone, "VORTEO_CHANGELOG.md", notes("## 1 - 2026-01-02\n\n- main\n"), "Main work");
  run(clone, "push", "--quiet", "origin", "HEAD:main");
  run(clone, "fetch", "--quiet", "origin");

  const checkout = path.join(root, "delivery");
  const options = { repository: clone, checkout, sourceRepo: source, installed };
  assert.equal(prepareHostDelivery(options).state, "reset");
  // The publication sits on top of the installed commit, so it fast-forwards.
  assert.equal(prepareHostDelivery(options).state, "fast-forwarded");
  assert.equal(run(checkout, "rev-parse", "HEAD").trim(), publication);
  run(checkout, "config", "user.name", "Test");
  run(checkout, "config", "user.email", "test@example.invalid");
  const second = prepareHostDelivery(options);
  assert.equal(second.subject, "Main work");
  assert.deepEqual(second.conflicts, []);
  const merged = readFileSync(path.join(checkout, "VORTEO_CHANGELOG.md"), "utf8");
  assert.match(merged, /- installed[\s\S]*- main/);
  run(checkout, "commit", "--quiet", "-m", "Merge main");
  assert.equal(prepareHostDelivery(options).state, "ready");
  // A newer installed release is merged into the delivery branch, not reset to.
  const newer = commit(source, "later.txt", "l\n", "Later install");
  const third = prepareHostDelivery({ ...options, installed: newer });
  assert.equal(third.merging, newer);
  run(checkout, "commit", "--quiet", "-m", "Merge later install");
  // An installed release built on top of this branch is reached by fast-forward.
  run(source, "fetch", "--quiet", checkout, "installation-integration");
  run(source, "merge", "--quiet", "--ff-only", "FETCH_HEAD");
  const descendant = commit(source, "after.txt", "a\n", "Installed on top");
  assert.equal(prepareHostDelivery({ ...options, installed: descendant }).state, "fast-forwarded");
  assert.equal(run(checkout, "rev-parse", "HEAD").trim(), descendant);
  assert.match(run(checkout, "log", "--format=%s"), /Merge main/);
});

test("manifest conflicts on Vorteo versions alone keep the installed side", () => {
  const conflict = (ours, theirs) =>
    ["{", "<<<<<<< HEAD", ours, "=======", theirs, ">>>>>>> origin/main", "}"].join("\n");
  const versions = resolveVersionOnlyConflicts(
    conflict(
      '  "version": "0.11.0-beta.3.vorteo.739",',
      '  "version": "0.11.0-beta.3.vorteo.734",',
    ),
  );
  assert.equal(versions.unresolved, 0);
  assert.equal(versions.text, '{\n  "version": "0.11.0-beta.3.vorteo.739",\n}');
  const dependency = resolveVersionOnlyConflicts(
    conflict('  "zod": "^3.24.0",', '  "zod": "^4.0.0",'),
  );
  assert.equal(dependency.unresolved, 1);
  assert.match(dependency.text, /<<<<<<< HEAD/);
});

test("organization owners can deliver their own PRs without delegating repository administrators", () => {
  const plan = { repository: "org/repo", head: "abc" };
  const own = { number: 7, isCrossRepository: false, author: { login: "owner" } };
  const check = ({
    role = "admin",
    state = "active",
    permission = "admin",
    reviews = [],
    pr = own,
    unavailable = false,
  } = {}) =>
    assertReviewed(plan, pr, {
      delegates: [],
      gh(args) {
        if (args[1] === "user") return "owner";
        if (args[1] === "repos/org/repo")
          return args.at(-1) === ".owner.type" ? "Organization" : "org";
        if (args[1] === "user/memberships/orgs/org") {
          if (unavailable) throw new Error("membership unavailable");
          return JSON.stringify({ role, state });
        }
        if (args[1]?.includes("/collaborators/")) return permission;
        if (args.includes("repos/org/repo/pulls/7/reviews"))
          return reviews.map((x) => JSON.stringify(x)).join("\n");
        throw new Error(`Unexpected command ${args.join(" ")}`);
      },
    });
  assert.equal(check(), "authored by this installation's account");
  assert.throws(() => check({ role: "member" }), /waits for review/);
  assert.throws(() => check({ state: "pending" }), /waits for review/);
  assert.throws(() => check({ permission: "read" }), /waits for review/);
  assert.throws(() => check({ unavailable: true }), /membership unavailable/);
  assert.throws(() => check({ pr: { ...own, isCrossRepository: true } }), /waits for review/);
  assert.throws(
    () => check({ pr: { ...own, author: { login: "someone-else" } } }),
    /waits for review/,
  );
  assert.throws(
    () =>
      check({
        reviews: [{ id: 1, state: "CHANGES_REQUESTED", commit_id: "abc", user: "reviewer" }],
      }),
    /changes requested/,
  );
});
