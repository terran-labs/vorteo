import { chmodSync, mkdirSync, realpathSync, rmSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import dotenv from "dotenv";
import { afterAll } from "vitest";
import { stopTrackedHelperProcesses } from "../utils/helper-process-tracker.js";
import { isolateTestEnvironment } from "./test-environment.js";

// Load package-local .env.test first for integration/E2E credentials, then repo-root .env fallback.
const serverRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
dotenv.config({ path: path.resolve(serverRoot, ".env.test"), override: true });
dotenv.config({ path: path.resolve(serverRoot, "../.env") });

// Installation custody refuses files under group- or world-writable directories, such as a shared
// /tmp on Linux. Point temporary fixtures at a private root, as on macOS's per-user tmpdir.
if (process.platform !== "win32" && hasSharedAncestor(realpathSync(os.tmpdir()))) {
  const privateRoot = path.join(os.homedir(), ".cache", "paseo-server-tests");
  mkdirSync(privateRoot, { recursive: true, mode: 0o700 });
  chmodSync(privateRoot, 0o700);
  process.env.TMPDIR = realpathSync(privateRoot);
}

function hasSharedAncestor(directory: string): boolean {
  for (let current = directory; ; current = path.dirname(current)) {
    if ((statSync(current).mode & 0o022) !== 0) return true;
    if (path.dirname(current) === current) return false;
  }
}

// A test run from an agent's shell must never use that installation's home or the agent's
// identity. Suites that need one of these variables set it after this setup.
const testHome = isolateTestEnvironment(process.env, os.tmpdir());

afterAll(async () => {
  // Hooks run last-registered first, so this runs after every suite's own teardown.
  const stopped = await stopTrackedHelperProcesses({ close: true });
  if (stopped > 0)
    console.warn(`Stopped ${stopped} helper server(s) left running; shut down what a test starts.`);
  rmSync(testHome, { recursive: true, force: true });
});

process.env.PASEO_SUPERVISED = "0";
process.env.GIT_TERMINAL_PROMPT = "0";
process.env.GIT_SSH_COMMAND = "ssh -oBatchMode=yes";
process.env.SSH_ASKPASS = "/usr/bin/false";
process.env.SSH_ASKPASS_REQUIRE = "force";
process.env.DISPLAY = process.env.DISPLAY ?? "1";
