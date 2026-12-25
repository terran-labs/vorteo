import { execFile } from "node:child_process";
import { readFile, statfs } from "node:fs/promises";
import os from "node:os";
import { promisify } from "node:util";
import type { HostTelemetry } from "@getpaseo/protocol/nodes";
import { readShellStart } from "./shell-start.js";

const execFileAsync = promisify(execFile);
const CACHE_TTL_MS = 5_000;

let cached: { value: HostTelemetry; at: number } | null = null;
let inFlight: Promise<HostTelemetry> | null = null;

/** Parse macOS `vm_stat` output to estimate available memory (free + inactive + speculative + purgeable). */
export function parseDarwinVmStatAvailableBytes(stdout: string): number | null {
  const pageSizeMatch = /page size of (\d+) bytes/i.exec(stdout);
  if (!pageSizeMatch) return null;
  const pageSize = Number(pageSizeMatch[1]);
  if (!Number.isFinite(pageSize) || pageSize <= 0) return null;

  const readPages = (label: string): number => {
    const match = new RegExp(`^${label}:\\s+(\\d+)\\.?`, "mi").exec(stdout);
    return match ? Number(match[1]) : 0;
  };

  const availablePages =
    readPages("Pages free") +
    readPages("Pages inactive") +
    readPages("Pages speculative") +
    readPages("Pages purgeable");
  if (availablePages <= 0) return null;
  return availablePages * pageSize;
}

/** Parse Linux `/proc/meminfo` for `MemAvailable` in bytes. */
export function parseLinuxMemAvailableBytes(content: string): number | null {
  const match = /^MemAvailable:\s+(\d+)\s+kB/m.exec(content);
  if (!match) return null;
  const kib = Number(match[1]);
  if (!Number.isFinite(kib) || kib < 0) return null;
  return kib * 1024;
}

async function readAvailableMemoryBytes(): Promise<number> {
  if (process.platform === "darwin") {
    try {
      const { stdout } = await execFileAsync("/usr/bin/vm_stat", [], { timeout: 500 });
      const parsed = parseDarwinVmStatAvailableBytes(stdout);
      if (parsed !== null) return parsed;
    } catch {
      // Fall back to os.freemem() below.
    }
  } else if (process.platform === "linux") {
    try {
      const content = await readFile("/proc/meminfo", "utf8");
      const parsed = parseLinuxMemAvailableBytes(content);
      if (parsed !== null) return parsed;
    } catch {
      // Fall back to os.freemem() below.
    }
  }
  return os.freemem();
}

async function readDiskFreeBytes(): Promise<number> {
  try {
    const stats = await statfs(os.homedir());
    return Math.max(0, Math.round(stats.bavail * stats.bsize));
  } catch {
    return 0;
  }
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

export async function collectHostTelemetry(options?: {
  bypassCache?: boolean;
}): Promise<HostTelemetry> {
  const now = Date.now();
  if (!options?.bypassCache && cached && now - cached.at < CACHE_TTL_MS) {
    return cached.value;
  }
  if (inFlight) {
    return inFlight;
  }
  const run = (async (): Promise<HostTelemetry> => {
    const [availBytes, diskFreeBytes] = await Promise.all([
      readAvailableMemoryBytes(),
      readDiskFreeBytes(),
    ]);
    const [load1 = 0, load5 = 0] = os.loadavg();
    const totalMemoryMiB = Math.round(os.totalmem() / (1024 * 1024));
    const availableMemoryMiB = Math.min(
      totalMemoryMiB,
      Math.max(0, Math.round(availBytes / (1024 * 1024))),
    );
    const shellStart = readShellStart();
    const value: HostTelemetry = {
      cpuCores: Math.max(1, os.cpus().length),
      load1: round2(load1),
      load5: round2(load5),
      totalMemoryMiB,
      availableMemoryMiB,
      diskFreeBytes,
      ...(shellStart ? { shellStart } : {}),
    };
    cached = { value, at: Date.now() };
    return value;
  })();
  inFlight = run;
  try {
    return await run;
  } finally {
    if (inFlight === run) {
      inFlight = null;
    }
  }
}
