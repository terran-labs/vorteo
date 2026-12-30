import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { copyFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import {
  assertBuildsCoordinator,
  assertReleaseTagger,
  isBuildsCoordinator,
} from "./lib/builds-guard.mjs";
import { pushesMain, pushesReleaseTag, refusePush } from "./guard-main-push.mjs";

const run = promisify(execFile);
const withoutBuilds = Object.fromEntries(
  Object.entries(process.env).filter(([key]) => key !== "VORTEO_BUILDS"),
);

test("only the builds coordinator passes the guard", () => {
  assert.equal(isBuildsCoordinator({ VORTEO_BUILDS: "1" }), true);
  assert.equal(isBuildsCoordinator({}), false);
  assert.equal(isBuildsCoordinator({ VORTEO_BUILDS: "true" }), false);
  assert.doesNotThrow(() => assertBuildsCoordinator("Publishing", { VORTEO_BUILDS: "1" }));
  assert.throws(
    () => assertBuildsCoordinator("Publishing", {}),
    /reserved for the Vorteo :: Builds thread/,
  );
});

test("VORTEO_RELEASES admits release tagging only", () => {
  const releases = { VORTEO_RELEASES: "1" };
  assert.doesNotThrow(() => assertReleaseTagger("Creating release tags", releases));
  assert.doesNotThrow(() => assertReleaseTagger("Creating release tags", { VORTEO_BUILDS: "1" }));
  assert.throws(() => assertReleaseTagger("Creating release tags", {}), /Factory Releases/);
  assert.throws(
    () => assertBuildsCoordinator("Publishing", releases),
    /reserved for the Vorteo :: Builds thread/,
  );
  assert.equal(refusePush("refs/tags/release-9 1 refs/tags/release-9 2\n", releases), null);
  assert.match(refusePush("refs/heads/a 1 refs/heads/main 2\n", releases), /pull request/);
});

test("the pre-push guard recognizes pushes to main and release tags", () => {
  assert.equal(pushesMain("refs/heads/x abc refs/heads/main def\n"), true);
  assert.equal(pushesMain("refs/heads/x abc refs/heads/feat/x def\n"), false);
  assert.equal(pushesMain(""), false);
  assert.equal(pushesReleaseTag("refs/tags/release-9 abc refs/tags/release-9 def\n"), true);
  assert.equal(pushesReleaseTag("refs/tags/v1 abc refs/tags/v1 def\n"), false);
});

test("main takes pull requests only, even from Builds; release tags need Builds", () => {
  const builds = { VORTEO_BUILDS: "1" };
  assert.match(refusePush("refs/heads/a 1 refs/heads/main 2\n", builds), /pull request/);
  assert.match(refusePush("refs/tags/release-9 1 refs/tags/release-9 2\n", {}), /release tags/);
  assert.equal(refusePush("refs/tags/release-9 1 refs/tags/release-9 2\n", builds), null);
  assert.equal(refusePush("refs/heads/a 1 refs/heads/feat/a 2\n", {}), null);
});

test("only Host instruction proposals pass the installation request guard outside Builds", async (t) => {
  const client = path.resolve("scripts/installation-agent.mjs");
  const dir = mkdtempSync(path.join(os.tmpdir(), "instruction-proposal-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const config = path.join(dir, "client.json");
  const file = path.join(dir, "proposal.txt");
  const invoke = (...args) =>
    run(process.execPath, [client, "--config", config, ...args], { env: withoutBuilds });
  const reserved = (error) => /reserved for the Vorteo :: Builds thread/.test(error.stderr);
  await assert.rejects(invoke("request-restart"), reserved);
  await assert.rejects(invoke("management-cancel"), reserved);

  const requests = [];
  const server = createServer((req, res) => {
    requests.push([req.method, req.url]);
    res.end(JSON.stringify({ id: "proposal", status: "pending" }));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const origin = `http://127.0.0.1:${server.address().port}`;
  const propose = () =>
    invoke(
      "request-instructions",
      "--instructions-file",
      file,
      "--base-revision",
      "1",
      "--reason",
      "Clarify the rules",
    );
  writeFileSync(file, "Proposed text");
  writeFileSync(config, JSON.stringify({ origin, kind: "container-agent" }));
  await assert.rejects(propose(), reserved);
  writeFileSync(config, JSON.stringify({ origin, kind: "host-agent" }));
  const { stdout } = await propose();
  assert.deepEqual(requests, [["POST", "/api/installation/instruction-requests"]]);
  assert.equal(JSON.parse(stdout).status, "pending");
});

test("the pre-push hook refuses main for everyone and allows task branches", async () => {
  const hook = path.resolve("scripts/guard-main-push.mjs");
  const push = (line, env) => {
    const child = execFile(process.execPath, [hook], { env });
    child.stdin.end(line);
    return new Promise((resolve) => child.on("exit", (code) => resolve(code)));
  };
  assert.equal(await push("refs/heads/a 1 refs/heads/main 2\n", withoutBuilds), 1);
  assert.equal(await push("refs/heads/a 1 refs/heads/feat/a 2\n", withoutBuilds), 0);
  assert.equal(
    await push("refs/heads/a 1 refs/heads/main 2\n", { ...withoutBuilds, VORTEO_BUILDS: "1" }),
    1,
  );
});

test("a client copied alone still refuses request commands outside Builds", async () => {
  // The installer copies installation-agent.mjs by itself into Dev, so it must not import siblings.
  const dir = mkdtempSync(path.join(os.tmpdir(), "builds-guard-client-"));
  try {
    const client = path.join(dir, "installation-agent.mjs");
    copyFileSync(path.resolve("scripts/installation-agent.mjs"), client);
    await assert.rejects(
      run(
        process.execPath,
        [client, "--config", "/nonexistent/config.json", "request-coordinator"],
        { env: withoutBuilds },
      ),
      (error) => /reserved for the Vorteo :: Builds thread/.test(String(error.stderr)),
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
