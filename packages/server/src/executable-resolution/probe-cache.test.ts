import { chmodSync, existsSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { afterEach, describe, expect, test, vi } from "vitest";

import { findExecutable, readVersionOutput } from "./executable-resolution.js";
import { createProbeCache } from "./probe-cache.js";

const originalPath = process.env.PATH;
const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "paseo-probe-cache-"));
  tempDirs.push(dir);
  return dir;
}

async function waitFor(condition: () => boolean, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error("timed out waiting");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

afterEach(() => {
  vi.restoreAllMocks();
  process.env.PATH = originalPath;
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("probe cache", () => {
  test("a fresh read replaces the stored result before its expiry", async () => {
    const cache = createProbeCache<number>({ ttlMs: 60_000 });
    const probe = vi.fn(async () => 1);
    const input = { key: "shim", identity: async () => "unchanged", probe };

    await expect(cache.read(input)).resolves.toBe(1);
    probe.mockResolvedValue(2);
    await expect(cache.read(input)).resolves.toBe(1);
    await expect(cache.read({ ...input, fresh: true })).resolves.toBe(2);
    await expect(cache.read(input)).resolves.toBe(2);

    probe.mockRejectedValueOnce(new Error("interpreter unavailable"));
    await expect(cache.read({ ...input, fresh: true })).rejects.toThrow("interpreter unavailable");
    probe.mockResolvedValue(3);
    await expect(cache.read(input)).resolves.toBe(3);
    expect(probe).toHaveBeenCalledTimes(4);
  });

  // The one- and five-minute rechecks bound what identity cannot see.
  test("a wall clock set back does not stretch the recheck beyond its TTL", async () => {
    let now = 1_800_000_000_000;
    let monotonic = 1_000;
    vi.spyOn(Date, "now").mockImplementation(() => now);
    vi.spyOn(performance, "now").mockImplementation(() => monotonic);
    const cache = createProbeCache<number>({ ttlMs: 60_000 });
    let probes = 0;
    const read = () =>
      cache.read({ key: "k", identity: async () => "unchanged", probe: async () => ++probes });

    await read();
    now -= 60 * 60_000; // NTP step, VM resume or a manual change sets the clock back an hour
    now += 2 * 60_000; // two real minutes pass: twice the TTL
    monotonic += 2 * 60_000;
    await read();

    expect(probes).toBe(2);
  });

  test("a waiter can cancel without cancelling another reader's shared probe", async () => {
    const cache = createProbeCache<string>({ ttlMs: 60_000 });
    const controller = new AbortController();
    const result = Promise.withResolvers<string>();
    const probe = vi.fn((signal: AbortSignal) => {
      const rejectOnAbort = () => result.reject(signal.reason);
      signal.addEventListener("abort", rejectOnAbort, { once: true });
      return result.promise;
    });
    const input = { key: "same", identity: async () => "same executable", probe };

    const first = cache.read({ ...input, signal: controller.signal });
    const remaining = cache.read(input);
    await Promise.resolve();
    const canceled = expect(first).rejects.toThrow("Caller canceled");
    controller.abort(new Error("Caller canceled"));
    await canceled;

    result.resolve("version 2");
    await expect(remaining).resolves.toBe("version 2");
    expect(probe).toHaveBeenCalledTimes(1);
  });

  // An upgrade is seen on the next check, even while a probe of the old version is running.
  test("a version read asked after an upgrade does not reuse a probe that started before it", async () => {
    const dir = makeTempDir();
    const cli = path.join(dir, "cli.js");
    const marker = path.join(dir, "started");
    const script = (version: string) =>
      `require("node:fs").writeFileSync(${JSON.stringify(marker)}, "1");\n` +
      `setTimeout(() => console.log(${JSON.stringify(version)}), 600);\n`;
    writeFileSync(cli, script("1.0.0"));
    const read = () => readVersionOutput(process.execPath, [cli, "--version"], {});

    const startedBeforeUpgrade = read();
    await waitFor(() => existsSync(marker)); // that process has loaded the old script
    writeFileSync(cli, script("1.0.10")); // the upgrade lands
    const askedAfterUpgrade = read();

    await expect(startedBeforeUpgrade).resolves.toMatchObject({ stdout: "1.0.0\n" });
    await expect(askedAfterUpgrade).resolves.toMatchObject({ stdout: "1.0.10\n" });
  });

  // An install of the binary is seen on the next check. A PATH entry that is a symlink to a missing target (as
  // during an npm global upgrade, between removing the old package and extracting the new one)
  // is skipped by `which`; restoring the target does not touch the PATH directory.
  test.skipIf(process.platform === "win32")(
    "a PATH symlink whose target is installed is found on the next check",
    async () => {
      const binDir = makeTempDir();
      const packageDir = makeTempDir();
      const target = path.join(packageDir, "cli.js");
      const link = path.join(binDir, "paseo-dangling-cli");
      symlinkSync(target, link);
      process.env.PATH = [binDir, originalPath].filter(Boolean).join(path.delimiter);

      await expect(findExecutable("paseo-dangling-cli")).resolves.toBeNull();
      writeFileSync(target, "#!/bin/sh\necho 1.0.0\n");
      chmodSync(target, 0o755);

      await expect(findExecutable("paseo-dangling-cli")).resolves.toBe(link);
    },
  );
  test.skipIf(process.platform === "win32")(
    "keeps a PATH lookup tied to its inputs while the caller changes them",
    async () => {
      const cli = "paseo-path-snapshot-cli";
      const first = path.join(makeTempDir(), cli);
      const second = path.join(makeTempDir(), cli);
      for (const executable of [first, second])
        writeFileSync(executable, "#!/bin/sh\necho 1.0.0\n", { mode: 0o755 });
      const env = { PATH: path.dirname(first) };

      const firstLookup = findExecutable(cli, { env });
      env.PATH = path.dirname(second);
      await expect(firstLookup).resolves.toBe(first);
      await expect(findExecutable(cli, { env })).resolves.toBe(second);
      env.PATH = path.dirname(first);
      await expect(findExecutable(cli, { env })).resolves.toBe(first);
    },
  );
});
