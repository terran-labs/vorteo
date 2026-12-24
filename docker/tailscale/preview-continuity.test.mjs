import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import http from "node:http";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  CONTINUITY_PREFIX,
  commandHooks,
  createContinuity,
  readPreviewSource,
  runHookCommand,
} from "./preview-continuity.mjs";
import { createReviewProxy } from "./preview-review-proxy.mjs";

function scratch(t) {
  const directory = mkdtempSync(join(os.tmpdir(), "vorteo-continuity-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return directory;
}

function repository(t) {
  const directory = scratch(t);
  const git = (...args) =>
    execFileSync("git", args, {
      cwd: directory,
      stdio: "pipe",
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: "t",
        GIT_AUTHOR_EMAIL: "t@example.invalid",
        GIT_COMMITTER_NAME: "t",
        GIT_COMMITTER_EMAIL: "t@example.invalid",
      },
    });
  git("init", "-q");
  writeFileSync(join(directory, "app.js"), "one\n");
  git("add", ".");
  git("commit", "-q", "-m", "first");
  return { directory, git };
}

async function listen(server) {
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return server.address().port;
}

async function request(port, path, { method = "GET", body, headers = {} } = {}) {
  const options = {
    method,
    headers: { "sec-fetch-dest": "document", "sec-fetch-site": "same-origin", ...headers },
  };
  if (body !== undefined) options.body = JSON.stringify(body);
  const response = await fetch(`http://127.0.0.1:${port}${path}`, options);
  return { status: response.status, headers: response.headers, text: await response.text() };
}

const fixedSource = { cwd: "/srv/app", head: "a".repeat(40), dirty: 0, revision: "a".repeat(40) };

test("a second edit to a dirty file, and a sibling checkout, both change what is reported", async (t) => {
  const { directory, git } = repository(t);
  const clean = await readPreviewSource(directory);
  assert.equal(clean.dirty, 0);
  assert.equal(clean.revision, clean.head);

  writeFileSync(join(directory, "app.js"), "two\n");
  const first = await readPreviewSource(directory);
  writeFileSync(join(directory, "app.js"), "three\n");
  const second = await readPreviewSource(directory);
  assert.equal(first.dirty, 1);
  assert.equal(first.head, second.head);
  assert.notEqual(first.revision, second.revision);

  // The ledger names one checkout while the command runs in a sibling worktree.
  const sibling = join(scratch(t), "sibling");
  git("worktree", "add", "-q", sibling, "-b", "sibling");
  const continuity = createContinuity({ cwd: sibling, intendedSource: directory });
  const status = await continuity.status();
  assert.equal(status.source.sameCheckout, false);
  assert.equal(status.source.sameRevision, false);
  assert.equal(status.source.actual.cwd.endsWith("sibling"), true);
});

test("only a connected tab that applied the served client counts as current", async () => {
  let clock = 1_000_000;
  let served = { client: "rev-2", backend: "rev-1", occupied: 0 };
  const continuity = createContinuity({
    readSource: async () => fixedSource,
    fetchEvidence: async () => served,
    now: () => clock,
    tabTimeoutMs: 60_000,
  });

  // A reachable service with no acknowledgement proves nothing.
  assert.equal((await continuity.status()).freshness, "unknown");

  continuity.ack({ tabId: "old", applied: "rev-1" });
  assert.equal((await continuity.status()).freshness, "stale");

  continuity.ack({ tabId: "old", applied: "rev-2" });
  let status = await continuity.status();
  assert.equal(status.freshness, "current");
  assert.equal(status.served.backend, "rev-1");

  // The tab stops answering: its last claim no longer counts.
  clock += 61_000;
  status = await continuity.status();
  assert.equal(status.freshness, "unknown");
  assert.deepEqual(
    status.tabs.map((tab) => [tab.applied, tab.connected, tab.fresh]),
    [["rev-2", false, false]],
  );

  // Without the project's evidence hook the served revisions are unknown, never guessed.
  served = null;
  continuity.ack({ tabId: "new", applied: "rev-2" });
  status = await continuity.status();
  assert.equal(status.served.client, null);
  assert.equal(status.freshness, "unknown");
});

test("a broken build keeps the last working page and a failed integration keeps its record", async (t) => {
  let broken = false;
  const upstream = http.createServer((req, res) => {
    if (broken) {
      res.writeHead(500, { "content-type": "text/html" });
      res.end("<html><body>build failed</body></html>");
      return;
    }
    res.writeHead(200, {
      "content-type": "text/html",
      "content-security-policy": "script-src 'nonce-n1'",
    });
    const visitor = req.headers.cookie ? "page for ada" : "working";
    res.end(`<html><head></head><body>${visitor}</body></html>`);
  });
  const upstreamPort = await listen(upstream);
  let attempts = 0;
  const continuity = createContinuity({
    readSource: async () => fixedSource,
    integrate: async () => {
      attempts += 1;
      if (attempts === 1) return { integrated: ["feature-a"], pending: ["feature-b"] };
      throw new Error("merge stopped");
    },
  });
  const proxy = createReviewProxy({
    target: { host: "127.0.0.1", port: upstreamPort },
    continuity,
  });
  const port = await listen(proxy);
  t.after(() => {
    proxy.close();
    upstream.close();
  });

  const good = await request(port, "/");
  assert.equal(good.status, 200);
  assert.match(good.text, /working/);
  assert.match(good.text, /__vorteo_preview\/tab\.js/);
  // The injected tag rides on the page's nonce, so the policy is not widened.
  assert.equal(good.headers.get("content-security-policy"), "script-src 'nonce-n1'");
  const signedIn = await request(port, "/account", { headers: { cookie: "session=ada" } });
  assert.match(signedIn.text, /page for ada/);

  broken = true;
  const kept = await request(port, "/");
  assert.equal(kept.status, 200);
  assert.equal(kept.headers.get("x-vorteo-preview-stale"), "last-working-page");
  assert.match(kept.text, /working/);
  assert.equal(kept.headers.get("content-security-policy"), "script-src 'nonce-n1'");
  // One visitor's page is never kept, so it cannot be answered to another.
  const stranger = await request(port, "/account");
  assert.equal(stranger.status, 500);
  assert.doesNotMatch(stranger.text, /ada/);
  // A page that never loaded has nothing to fall back to.
  assert.equal((await request(port, "/other")).status, 500);

  await continuity.runIntegration();
  const failed = await continuity.runIntegration();
  assert.equal(failed.ok, false);
  const status = await continuity.status();
  assert.equal(status.integration.state, "failed");
  assert.match(status.integration.error, /merge stopped/);
  assert.deepEqual(status.integration.integrated, ["feature-a"]);
  assert.deepEqual(status.integration.pending, ["feature-b"]);
  assert.equal(status.stalePages.count, 1);
});

test("a backend update waits while rooms are occupied, and the wait survives a restart and a new owner", async (t) => {
  const stateFile = join(scratch(t), "workspace", "preview.json");
  let occupied = 2;
  let updates = 0;
  const create = () =>
    createContinuity({
      identity: { workspaceId: "workspace", service: "preview" },
      stateFile,
      readSource: async () => fixedSource,
      fetchEvidence: async () => ({ client: "rev-1", backend: "rev-1", occupied }),
      updateBackend: async () => {
        updates += 1;
      },
      recheckMs: 60_000,
    });

  const first = create();
  await first.load();
  await first.setOwner({ agentId: "agent-1", title: "First coordinator" });
  assert.deepEqual(await first.requestBackendUpdate(), {
    ok: false,
    reason: "occupied",
    occupied: 2,
  });
  assert.equal(updates, 0);
  first.close();

  // The service restarts and another thread takes over: nothing pending is forgotten.
  const second = create();
  await second.load();
  let status = await second.status();
  assert.equal(status.backend.pendingUpdate, true);
  assert.equal(status.owner.agentId, "agent-1");
  await second.setOwner({ agentId: "agent-2", title: "Second coordinator" });

  occupied = 0;
  assert.deepEqual(await second.requestBackendUpdate(), { ok: true });
  assert.equal(updates, 1);
  status = await second.status();
  assert.equal(status.backend.pendingUpdate, false);
  assert.equal(status.owner.agentId, "agent-2");
  second.close();

  const saved = JSON.parse(readFileSync(stateFile, "utf8"));
  assert.equal(saved.backend.pendingUpdate, false);
  assert.equal(saved.owner.title, "Second coordinator");
});

test("unknown occupancy defers a backend update unless it is forced", async () => {
  let updates = 0;
  const continuity = createContinuity({
    readSource: async () => fixedSource,
    updateBackend: async () => {
      updates += 1;
    },
    recheckMs: 60_000,
  });
  assert.equal((await continuity.requestBackendUpdate()).reason, "occupancy-unknown");
  assert.equal(updates, 0);
  // Two callers at once, such as an agent and the retry timer, share one run.
  const both = await Promise.all([
    continuity.requestBackendUpdate({ force: true }),
    continuity.requestBackendUpdate({ force: true }),
  ]);
  assert.deepEqual(both, [{ ok: true }, { ok: true }]);
  assert.equal(updates, 1);
  continuity.close();
});

test("a page inside the preview can acknowledge but cannot change the service", async (t) => {
  let integrations = 0;
  const upstream = http.createServer((_req, res) => res.end("ok"));
  const continuity = createContinuity({
    readSource: async () => fixedSource,
    integrate: async () => {
      integrations += 1;
      throw new Error("push failed for https://user:hunter2@example.invalid");
    },
  });
  const proxy = createReviewProxy({
    target: { host: "127.0.0.1", port: await listen(upstream) },
    continuity,
  });
  const port = await listen(proxy);
  t.after(() => {
    proxy.close();
    upstream.close();
  });

  const ack = await request(port, `${CONTINUITY_PREFIX}ack`, {
    method: "POST",
    body: { tabId: "tab", applied: "rev-1" },
  });
  assert.equal(ack.status, 200);
  const forged = await request(port, `${CONTINUITY_PREFIX}ack`, {
    method: "POST",
    body: { tabId: "forged", applied: "rev-1" },
    headers: { "sec-fetch-site": "cross-site" },
  });
  assert.equal(forged.status, 403);
  const denied = await request(port, `${CONTINUITY_PREFIX}integrate`, { method: "POST", body: {} });
  assert.equal(denied.status, 403);
  assert.equal(integrations, 0);
  const allowed = await request(port, `${CONTINUITY_PREFIX}integrate`, {
    method: "POST",
    body: {},
    headers: { "x-vorteo-preview-token": continuity.controlToken },
  });
  assert.equal(allowed.status, 200);
  assert.equal(integrations, 1);
  const status = JSON.parse((await request(port, `${CONTINUITY_PREFIX}status`)).text);
  assert.equal(status.tabs.length, 1);
  assert.equal(JSON.stringify(status).includes(continuity.controlToken), false);
  // Without the token: that something failed, but not the hook's words or the full path.
  assert.equal(status.integration.hasError, true);
  assert.equal(JSON.stringify(status).includes("hunter2"), false);
  assert.equal(status.source.actual.cwd, "app");
  const trusted = JSON.parse(
    (
      await request(port, `${CONTINUITY_PREFIX}status`, {
        headers: { "x-vorteo-preview-token": continuity.controlToken },
      })
    ).text,
  );
  assert.match(trusted.integration.error, /hunter2/);
  assert.equal(trusted.source.actual.cwd, "/srv/app");
});

test("an integration hook command reports its result on its last line and fails by exit code", async (t) => {
  const cwd = scratch(t);
  const ok = commandHooks({
    cwd,
    integrateCommand: `echo merging; echo '{"integrated":["a"],"conflicts":["b"]}'`,
  });
  const continuity = createContinuity({ readSource: async () => fixedSource, ...ok });
  const result = await continuity.runIntegration();
  assert.equal(result.integration.state, "conflicts");
  assert.deepEqual(result.integration.conflicts, ["b"]);

  const failing = commandHooks({ cwd, integrateCommand: "echo broken >&2; exit 3" });
  await assert.rejects(failing.integrate({ source: fixedSource }), /exited 3: broken/);

  // A hook that leaves something running is stopped with everything it started.
  const started = Date.now();
  const stuck = await runHookCommand("sleep 30 & sleep 30", { cwd, timeoutMs: 100 });
  assert.equal(stuck.code, 124);
  assert.equal(Date.now() - started < 4_000, true);
});
