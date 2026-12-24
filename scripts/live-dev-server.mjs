#!/usr/bin/env node
// Run the Expo web dev server for an installation's live dev mode. The installation
// coordinator starts this from the live checkout and proxies it to the owner's browser.
// See docs/live-dev-mode.md.
import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { ensureFreshDeclarations } from "./ensure-fresh-declarations.mjs";

const origin = new URL(process.env.PASEO_LIVE_DEV_ORIGIN ?? "");
if (
  origin.protocol !== "https:" ||
  !origin.hostname.endsWith(".ts.net") ||
  origin.origin !== process.env.PASEO_LIVE_DEV_ORIGIN
)
  throw new Error("Live dev mode requires the installation's private HTTPS origin");
const port = Number(process.env.PASEO_LIVE_DEV_PORT);
if (!Number.isInteger(port) || port < 1 || port > 65535)
  throw new Error("PASEO_LIVE_DEV_PORT required");
const require = createRequire(import.meta.url);
const cli = require.resolve("@expo/cli");
const server = new URL("../src/start/server/metro/runServer-fork.js", `file://${cli}`);
// The patch binds loopback and refuses any Host or Origin except the installation's own.
if (!readFileSync(server, "utf8").includes("PASEO_LIVE_PREVIEW_ORIGIN"))
  throw new Error("Apply repository dependency patches before starting live dev mode");

// The page learns its daemon from the coordinator's injected hint, never from build-time values.
// No build label either: the coordinator's floating marker already says this is Live dev.
for (const key of Object.keys(process.env)) {
  if (key.startsWith("EXPO_PUBLIC_")) delete process.env[key];
}
process.env.EXPO_NO_DOTENV = "1";
process.env.EXPO_NO_TELEMETRY = "1";
process.env.EXPO_OFFLINE = "1";
process.env.BROWSER = "none";
// CI mode would disable file watching, which is the whole point.
delete process.env.CI;
process.env.PASEO_LIVE_PREVIEW_ORIGIN = origin.origin;
process.env.EXPO_PACKAGER_PROXY_URL = origin.origin;
// Edits to shared protocol and client source must reach the bundle too, as `npm run web` does.
// The watchers share this process group, so stopping the server stops them.
const root = fileURLToPath(new URL("..", import.meta.url));
const npm = process.platform === "win32" ? "npm.cmd" : "npm";
// Synchronously rebuild any stale protocol AOT validators, client, or plugin declarations BEFORE
// spawning watchers and Metro. Without this, a git merge/checkout that adds or reorders a protocol
// message leaves ws-outbound.aot.js out of sync with ws-outbound-schema-metadata.js and crashes
// the browser bundle at module load.
const rebuiltOnStart = ensureFreshDeclarations(root);
if (rebuiltOnStart.length > 0) {
  console.log(`live-dev: rebuilt stale declarations before start: ${rebuiltOnStart.join(", ")}`);
}
// Each watcher keeps its package's declarations current, so after a clean compile it stamps them
// the way scripts/ensure-fresh-declarations.mjs does. The commit hook then sees fresh declarations
// and skips its own rebuild, which would otherwise race these watchers in the tree Metro bundles.
const DECLARATION_STAMPS = {
  "watch:protocol": "packages/protocol/dist/.vorteo-build-stamp",
  "watch:client": "packages/client/dist/.vorteo-build-stamp",
};
const CLEAN_COMPILE = /Found 0 errors\. Watching for file changes/;
const watchers = Object.entries(DECLARATION_STAMPS).map(([script, stamp]) => {
  const watcher = spawn(npm, ["run", script], {
    cwd: root,
    stdio: ["ignore", "pipe", "inherit"],
    env: process.env,
  });
  watcher.stdout.on("data", (chunk) => {
    process.stdout.write(chunk);
    if (!CLEAN_COMPILE.test(chunk.toString())) return;
    try {
      writeFileSync(path.join(root, stamp), `${new Date().toISOString()}\n`);
    } catch {
      // The first compile has not created dist yet; the next clean compile stamps it.
    }
  });
  return watcher;
});
process.on("exit", () => {
  for (const watcher of watchers) watcher.kill("SIGTERM");
});
// Let the promotion command find this launcher's loopback port without reading
// process environments. A fresh nonce in the bundle verifies the checkout.
writeFileSync(path.join(root, "..", "metro.json"), JSON.stringify({ pid: process.pid, port }), {
  mode: 0o600,
});
process.chdir(fileURLToPath(new URL("../packages/app", import.meta.url)));
process.argv = [process.execPath, cli, "start", "--web", "--localhost", "--port", String(port)];
require(cli);

// Metro builds the page and each lazily loaded part when a browser first asks, which left the
// owner waiting on their first terminal after every restart. Build what they reach for now, one
// request at a time. A failure only means the browser's own request builds it, as before.
const OWNER_PARTS =
  /\/(?:terminal-pane|file-panels\/source\/\w+\/view(?:\.web)?|command-center)\.bundle\?/;
const WARMUP_TIMEOUT_MS = 10 * 60_000;
async function warmOwnerParts() {
  const status = `http://127.0.0.1:${port}/status`;
  const deadline = Date.now() + WARMUP_TIMEOUT_MS;
  while (
    !(await fetch(status)
      .then((response) => response.ok)
      .catch(() => false))
  ) {
    if (Date.now() > deadline) throw new Error("Metro did not start");
    await delay(1_000);
  }
  // Loaded here because it needs a development dependency: without it the server still starts.
  const { warmMetro } = await import("../packages/app/e2e/support/metro-warmup.mjs");
  const startedAt = Date.now();
  await warmMetro(port, {
    timeoutMs: WARMUP_TIMEOUT_MS,
    wantsPart: (source) => OWNER_PARTS.test(source),
  });
  console.log(`live-dev: page and its common parts are built (${Date.now() - startedAt} ms)`);
}
void warmOwnerParts().catch((error) => {
  console.warn(`live-dev: building ahead stopped: ${error.message}`);
});
