import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { livePaths, status } from "./live-dev.mjs";
import {
  acknowledgeLiveConsoleErrors,
  parseMetroConsoleErrors,
  readLiveConsoleErrors,
  resolveMetroLog,
  summarizeLiveConsoleErrors,
} from "./lib/live-dev-console-errors.mjs";
import { checkServed } from "./lib/live-dev-served.mjs";

function makeTempFootprint() {
  const hostRoot = mkdtempSync(path.join(os.tmpdir(), "live-dev-console-"));
  const root = path.join(hostRoot, "live");
  const checkout = path.join(root, "source");
  const stateDir = path.join(hostRoot, "state", "coordinator");
  mkdirSync(checkout, { recursive: true });
  mkdirSync(path.join(stateDir, "live-dev"), { recursive: true });
  return {
    hostRoot,
    paths: { root, checkout },
    stateDir,
    logFile: path.join(stateDir, "live-dev", "metro.log"),
    cleanup: () => rmSync(hostRoot, { recursive: true, force: true }),
  };
}

test("live-dev status works in a tag-only installation checkout without origin/main", () => {
  const fixture = makeTempFootprint();
  const repository = path.join(fixture.hostRoot, "origin");
  const env = { ...process.env, GIT_CONFIG_GLOBAL: os.devNull, GIT_CONFIG_NOSYSTEM: "1" };
  const git = (...args) =>
    execFileSync(
      "git",
      [
        "-c",
        "user.name=Fixture",
        "-c",
        "user.email=fixture@example.invalid",
        "-c",
        "commit.gpgsign=false",
        "-c",
        `core.hooksPath=${os.devNull}`,
        ...args,
      ],
      { encoding: "utf8", env },
    ).trim();
  try {
    git("init", "--quiet", "--initial-branch=main", repository);
    git("-C", repository, "commit", "--quiet", "--allow-empty", "-m", "release");
    git("-C", repository, "tag", "fixture-release");
    git(
      "clone",
      "--quiet",
      "--depth",
      "1",
      "--branch",
      "fixture-release",
      pathToFileURL(repository).href,
      fixture.paths.checkout,
    );
    const live = status(livePaths(fixture.paths.checkout));
    assert.equal(live.head, git("-C", repository, "rev-parse", "--short", "HEAD"));
    assert.equal(live.aheadOfMain, null);
  } finally {
    fixture.cleanup();
  }
});

test("parseMetroConsoleErrors groups multiline Web ERROR entries and tracks post-bundle errors", () => {
  const sample = [
    "Web Bundled 240ms packages/app/index.ts (1 module)",
    "Web  WARN  Require cycle: foo -> bar",
    "Web  ERROR  [TypeError: notification.addEventListener is not a function] attachWebClickHandler@https://example.ts.net/packages/app/index.ts.bundle:123:45",
    "sendOsNotification@https://example.ts.net/packages/app/index.ts.bundle:140:12",
    "Web  LOG  Running application",
    "Web Bundled 180ms packages/app/index.ts (1 module)",
    "Web  ERROR  [TypeError: notification.addEventListener is not a function] attachWebClickHandler@https://example.ts.net/packages/app/index.ts.bundle:999:11",
    "sendOsNotification@https://example.ts.net/packages/app/index.ts.bundle:1012:12",
    "Web  ERROR  <button> cannot contain a nested <button>.",
    "  at ExpandableBadge",
    "[tsc] Found 0 errors. Watching for file changes.",
  ].join("\n");

  const full = parseMetroConsoleErrors(sample);
  assert.equal(full.totalCount, 3);
  assert.equal(full.uniqueCount, 2);
  assert.equal(full.sinceLastBundleCount, 2);
  assert.equal(full.errors[0].message, "<button> cannot contain a nested <button>.");
  assert.equal(full.errors[0].count, 1);
  assert.equal(full.errors[0].sinceLastBundle, 1);
  assert.equal(full.errors[1].count, 2);
  assert.equal(full.errors[1].sinceLastBundle, 1);

  const postBundle = parseMetroConsoleErrors(sample, 1, { sinceBundle: true });
  assert.equal(postBundle.totalCount, 2);
  assert.equal(postBundle.uniqueCount, 2);
});

test("resolveMetroLog uses coordinator.json stateDir and VORTEO_LIVE_DEV_LOG override", () => {
  const fixture = makeTempFootprint();
  try {
    const customState = path.join(fixture.hostRoot, "custom-state");
    writeFileSync(
      path.join(fixture.hostRoot, "coordinator.json"),
      JSON.stringify({ stateDir: customState }),
    );
    assert.equal(
      resolveMetroLog(fixture.paths, {}),
      path.join(customState, "live-dev", "metro.log"),
    );
    assert.equal(
      resolveMetroLog(fixture.paths, { VORTEO_LIVE_DEV_LOG: fixture.logFile }),
      fixture.logFile,
    );
  } finally {
    fixture.cleanup();
  }
});

test("readLiveConsoleErrors honors cursor acknowledgement and resets after log truncation", () => {
  const fixture = makeTempFootprint();
  try {
    writeFileSync(
      fixture.logFile,
      [
        "Web Bundled 100ms packages/app/index.ts (1 module)",
        "Web  ERROR  First runtime error",
        "stack line 1",
        "",
      ].join("\n"),
    );
    const initial = readLiveConsoleErrors(fixture.paths, { env: {} });
    assert.equal(initial.available, true);
    assert.equal(initial.totalCount, 1);
    assert.equal(summarizeLiveConsoleErrors(fixture.paths, { env: {} }).unreadCount, 1);

    acknowledgeLiveConsoleErrors(fixture.paths, { env: {} });
    assert.equal(readLiveConsoleErrors(fixture.paths, { env: {} }).totalCount, 0);
    assert.equal(readLiveConsoleErrors(fixture.paths, { env: {}, all: true }).totalCount, 1);

    // Append a new error after acknowledgement.
    writeFileSync(
      fixture.logFile,
      [
        "Web Bundled 100ms packages/app/index.ts (1 module)",
        "Web  ERROR  First runtime error",
        "stack line 1",
        "Web  ERROR  Second runtime error",
        "",
      ].join("\n"),
    );
    const afterAppend = readLiveConsoleErrors(fixture.paths, { env: {} });
    assert.equal(afterAppend.totalCount, 1);
    assert.equal(afterAppend.errors[0].message, "Second runtime error");
    assert.equal(afterAppend.errors[0].lastLine, 4);

    // Truncate log (e.g. coordinator rotated metro.log) — cursor resets automatically.
    writeFileSync(fixture.logFile, "Web  ERROR  Fresh after rotation\n");
    const afterRotation = readLiveConsoleErrors(fixture.paths, { env: {} });
    assert.equal(afterRotation.totalCount, 1);
    assert.equal(afterRotation.errors[0].message, "Fresh after rotation");
    assert.equal(afterRotation.cursorOffset, 0);
  } finally {
    fixture.cleanup();
  }
});

test("a new file the dev server missed is found through its importer and announced by a touch", async () => {
  const fixture = makeTempFootprint();
  const page = "packages/app/src/page.tsx";
  const added = "packages/app/src/panels/added.tsx";
  const disk = (file) => path.join(fixture.paths.checkout, file);
  mkdirSync(path.dirname(disk(added)), { recursive: true });
  writeFileSync(disk(page), 'import "@/panels/added";\n');
  writeFileSync(disk(added), "export const added = true;\n");
  const longAgo = new Date(Date.now() - 60_000);
  for (const file of [page, added]) utimesSync(disk(file), longAgo, longAgo);
  // As the filesystem reports it: Linux can return the time a fraction of a millisecond off.
  const untouched = statSync(disk(added)).mtimeMs;
  let missing = "@/panels/added";
  // Metro as it answers when no event told it about the new file: only a touch does.
  const metro = createServer((req, res) => {
    const seen = statSync(disk(added)).mtimeMs > untouched + 1_000;
    if (req.url === "/") {
      res.end('<script src="/packages/app/index.ts.bundle?platform=web&amp;dev=true"></script>');
    } else if (!seen || missing !== "@/panels/added") {
      res.writeHead(500).end(
        JSON.stringify({
          type: "UnableToResolveError",
          originModulePath: disk(page),
          targetModuleName: missing,
        }),
      );
    } else res.end("module");
  });
  await new Promise((resolve) => metro.listen(0, "127.0.0.1", resolve));
  try {
    writeFileSync(fixture.logFile, `Waiting on http://localhost:${metro.address().port}\n`);
    writeFileSync(path.join(path.dirname(fixture.logFile), "metro.pid"), String(process.pid));
    const reported = await checkServed(fixture.paths, [page]);
    assert.deepEqual(reported.unseen, [added]);
    assert.equal(statSync(disk(added)).mtimeMs, untouched);

    const claimed = await checkServed(fixture.paths, [page], { refresh: true, skip: () => true });
    assert.deepEqual(claimed.skipped, [added]);
    assert.equal(statSync(disk(added)).mtimeMs, untouched);

    const refreshed = await checkServed(fixture.paths, [page], { refresh: true });
    assert.deepEqual(refreshed.refreshed, [added]);
    assert.deepEqual(refreshed.unseen, []);

    // An import with no file behind it is the author's mistake, not a missed event.
    missing = "./never-written";
    const broken = await checkServed(fixture.paths, [page], { refresh: true });
    assert.deepEqual(broken.unresolved, [{ file: page, imports: missing }]);
  } finally {
    await new Promise((resolve) => metro.close(resolve));
    fixture.cleanup();
  }
});
