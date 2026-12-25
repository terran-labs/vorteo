import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  collectHostTelemetry,
  parseDarwinVmStatAvailableBytes,
  parseLinuxMemAvailableBytes,
} from "./host-telemetry.js";
import { measureShellStart } from "./shell-start.js";

describe("host-telemetry", () => {
  it("parses macOS vm_stat output into available memory bytes", () => {
    const sample = [
      "Mach Virtual Memory Statistics: (page size of 16384 bytes)",
      "Pages free:                               100000.",
      "Pages active:                             500000.",
      "Pages inactive:                           200000.",
      "Pages speculative:                         10000.",
      "Pages purgeable:                           40000.",
    ].join("\n");
    expect(parseDarwinVmStatAvailableBytes(sample)).toBe((100000 + 200000 + 10000 + 40000) * 16384);
    expect(parseDarwinVmStatAvailableBytes("unrelated")).toBeNull();
  });

  it("parses Linux /proc/meminfo MemAvailable bytes", () => {
    const sample =
      "MemTotal:       65536000 kB\nMemFree:        1000000 kB\nMemAvailable:   48000000 kB\n";
    expect(parseLinuxMemAvailableBytes(sample)).toBe(48000000 * 1024);
    expect(parseLinuxMemAvailableBytes("MemTotal: 1024 kB\n")).toBeNull();
  });

  it("collects live Host RAM, disk, and processor load", async () => {
    const telemetry = await collectHostTelemetry({ bypassCache: true });
    expect(telemetry.cpuCores).toBeGreaterThanOrEqual(1);
    expect(telemetry.totalMemoryMiB).toBeGreaterThan(0);
    expect(telemetry.availableMemoryMiB).toBeGreaterThanOrEqual(0);
    expect(telemetry.availableMemoryMiB).toBeLessThanOrEqual(telemetry.totalMemoryMiB);
    expect(telemetry.diskFreeBytes).toBeGreaterThanOrEqual(0);
    expect(Number.isFinite(telemetry.load1)).toBe(true);
    expect(Number.isFinite(telemetry.load5)).toBe(true);
  });
});

describe.skipIf(process.platform === "win32")("shell start", () => {
  const homes: string[] = [];
  afterEach(() => {
    for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
  });

  function measure(profile: string, limitMs?: number, extraEnv?: NodeJS.ProcessEnv) {
    const homeDir = mkdtempSync(path.join(os.tmpdir(), "shell-start-"));
    homes.push(homeDir);
    writeFileSync(path.join(homeDir, ".bash_profile"), profile);
    // A login shell does not read this one itself, but the search for a cause looks at it.
    execFileSync("mkfifo", [path.join(homeDir, ".bashrc")]);
    const env = { HOME: homeDir, PATH: "/usr/bin:/bin", ...extraEnv };
    return measureShellStart({ shell: "/bin/bash", homeDir, env, limitMs });
  }

  it("reports a quick shell without a warning", async () => {
    const result = await measure("export EDITOR=vi\n");
    expect(result).toMatchObject({ shell: "bash", startMs: expect.any(Number) });
    expect(result?.warning).toBeUndefined();
  });

  it("names the line that makes a shell slow, never what the line says", async () => {
    const result = await measure(
      'export API_KEY=hunter2\nsleep 0.8\n. "$HOME/.nvm/nvm.sh" --token=hunter2\n',
    );
    expect(result?.startMs).toBeGreaterThanOrEqual(700);
    expect(result?.causes).toEqual(["~/.bash_profile line 3 loads nvm"]);
    expect(result?.warning).toContain("~/.bash_profile line 3 loads nvm");
    expect(JSON.stringify(result)).not.toContain("hunter2");
  });

  it("keeps the daemon's secrets from start-up files", async () => {
    await measure('env > "$HOME/seen"\n', undefined, { PASEO_PASSWORD: "hunter2", KEPT: "yes" });
    const seen = readFileSync(path.join(homes[0], "seen"), "utf8");
    expect(seen).toContain("KEPT=yes");
    expect(seen).not.toContain("hunter2");
  });

  it("gives up on a shell that never opens", async () => {
    const result = await measure("sleep 30\n", 400);
    expect(result).toMatchObject({ timedOut: true, warning: expect.any(String) });
    expect(result?.startMs).toBeLessThan(10_000);
  });
});
