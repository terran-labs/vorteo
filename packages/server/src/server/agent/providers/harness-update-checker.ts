import * as fs from "node:fs/promises";
import * as path from "node:path";
import type { ProviderCliUpdate } from "@getpaseo/protocol/messages";
import type { ProcessEnvRecord } from "../../paseo-env.js";
import {
  findExecutableWithoutProbing,
  readVersionOutput,
} from "../../../executable-resolution/executable-resolution.js";

export interface HarnessSpec {
  cli: string;
  binary: string;
  npmPackage?: string;
  homebrewCask?: string;
  homebrewFormula?: string;
  nativeCommand?: string;
}

const KNOWN_HARNESS_SPECS: Readonly<Record<string, HarnessSpec>> = {
  claude: {
    cli: "Claude Code",
    binary: "claude",
    npmPackage: "@anthropic-ai/claude-code",
    homebrewCask: "claude-code",
    nativeCommand: "claude update",
  },
  codex: {
    cli: "Codex",
    binary: "codex",
    npmPackage: "@openai/codex",
    homebrewCask: "codex",
  },
  pi: {
    cli: "Pi",
    binary: "pi",
    npmPackage: "@earendil-works/pi-coding-agent",
  },
  omp: {
    cli: "Oh My Pi",
    binary: "omp",
    npmPackage: "@oh-my-pi/pi-coding-agent",
  },
  opencode: {
    cli: "OpenCode",
    binary: "opencode",
    npmPackage: "opencode-ai",
    homebrewFormula: "opencode",
    nativeCommand: "opencode upgrade",
  },
  copilot: {
    cli: "GitHub Copilot",
    binary: "copilot",
    npmPackage: "@github/copilot",
  },
};

const HARNESS_LATEST_CACHE_MS = 6 * 60 * 60_000;
const HARNESS_FORCE_MIN_INTERVAL_MS = 60_000;
const HARNESS_FAILURE_RETRY_MS = 30 * 60_000;
const HARNESS_FETCH_TIMEOUT_MS = 4_000;

interface CachedUpstreamVersion {
  version: string | null;
  checkedAt: number;
  failed: boolean;
}

const upstreamCache = new Map<string, CachedUpstreamVersion>();

export function resetHarnessUpdateCache(): void {
  upstreamCache.clear();
}

export interface CheckProviderHarnessUpdateOptions {
  providerType: string;
  cliLabel?: string;
  commandOverride?: string;
  commandArgs?: readonly string[];
  env?: ProcessEnvRecord;
  force?: boolean;
  signal?: AbortSignal;
  now?: () => number;
  resolveBinary?: (command: string, env?: ProcessEnvRecord) => Promise<string | null>;
  resolveRealPath?: (target: string) => Promise<string>;
  readInstalledVersion?: (executable: string, env?: ProcessEnvRecord) => Promise<string | null>;
  readNpmPackageName?: (realBinaryPath: string) => Promise<string | null>;
  fetchLatestNpmVersion?: (packageName: string, signal?: AbortSignal) => Promise<string | null>;
}

export function parseSemver(value: string): [number, number, number] | null {
  const match =
    value.match(/\b(\d+)\.(\d+)\.(\d+)\s+\(Claude Code\)/i) ??
    value.match(/\bv?(\d+)\.(\d+)\.(\d+)\b/);
  return match ? [Number(match[1]), Number(match[2]), Number(match[3])] : null;
}

export function compareSemver(left: string, right: string): number {
  const leftParts = parseSemver(left);
  const rightParts = parseSemver(right);
  if (!leftParts || !rightParts) return 0;
  for (let index = 0; index < 3; index += 1) {
    const diff = leftParts[index] - rightParts[index];
    if (diff !== 0) return diff;
  }
  return 0;
}

function formatSemver(parts: [number, number, number]): string {
  return `${parts[0]}.${parts[1]}.${parts[2]}`;
}

async function detectNpmPackageFromBinaryPath(realBinaryPath: string): Promise<string | null> {
  const normalized = realBinaryPath.replace(/\\/g, "/");
  const marker = "/node_modules/";
  const markerIndex = normalized.lastIndexOf(marker);
  if (markerIndex === -1) return null;

  const afterNodeModules = normalized.slice(markerIndex + marker.length);
  const segments = afterNodeModules.split("/").filter(Boolean);
  if (segments.length === 0) return null;

  const packageDirParts = segments[0].startsWith("@") ? segments.slice(0, 2) : segments.slice(0, 1);
  if (packageDirParts.length === 0) return null;

  const packageJsonPath = path.join(
    realBinaryPath.slice(0, markerIndex + marker.length),
    ...packageDirParts,
    "package.json",
  );
  try {
    const raw = await fs.readFile(packageJsonPath, "utf8");
    const parsed: unknown = JSON.parse(raw);
    if (
      typeof parsed === "object" &&
      parsed !== null &&
      "name" in parsed &&
      typeof (parsed as { name: unknown }).name === "string"
    ) {
      return (parsed as { name: string }).name.trim() || null;
    }
  } catch {
    // Fall back to the directory name under node_modules.
  }
  return packageDirParts.join("/");
}

function buildUpgradeInstructions(input: {
  cli: string;
  spec?: HarnessSpec;
  realBinaryPath: string;
  detectedNpmPackage: string | null;
}): string {
  const { cli, spec, realBinaryPath, detectedNpmPackage } = input;
  const normalized = realBinaryPath.replace(/\\/g, "/");

  if (spec?.nativeCommand && normalized.includes("/.local/share/claude/")) {
    return `Run ${spec.nativeCommand} in this environment, then select Refresh.`;
  }

  if (
    normalized.includes("/opt/homebrew/") ||
    normalized.includes("/usr/local/Cellar/") ||
    normalized.includes("/Caskroom/")
  ) {
    if (spec?.homebrewCask) {
      return `Run brew upgrade --cask ${spec.homebrewCask} in this environment, then select Refresh.`;
    }
    if (spec?.homebrewFormula) {
      return `Run brew upgrade ${spec.homebrewFormula} in this environment, then select Refresh.`;
    }
  }

  if (detectedNpmPackage) {
    return `Run npm install -g ${detectedNpmPackage}@latest in this environment, then select Refresh.`;
  }

  if (spec?.nativeCommand) {
    return `Run ${spec.nativeCommand} in this environment, then select Refresh.`;
  }

  if (spec?.npmPackage) {
    return `Update ${cli} in this environment (for example, npm install -g ${spec.npmPackage}@latest), then select Refresh.`;
  }

  return `Update ${cli} in this environment, then select Refresh.`;
}

async function defaultReadInstalledVersion(
  executable: string,
  env?: ProcessEnvRecord,
  extraArgs: readonly string[] = [],
  signal?: AbortSignal,
): Promise<string | null> {
  const output = await readVersionOutput(executable, [...extraArgs, "--version"], { env, signal });
  const combined = `${output.stdout}\n${output.stderr}`;
  const parsed = parseSemver(combined);
  return parsed ? formatSemver(parsed) : null;
}

async function defaultFetchLatestNpmVersion(
  packageName: string,
  signal?: AbortSignal,
): Promise<string | null> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), HARNESS_FETCH_TIMEOUT_MS);
  const combinedSignal = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
  try {
    const encoded = packageName.startsWith("@")
      ? `@${encodeURIComponent(packageName.slice(1)).replace(/%2F/gi, "/")}`
      : encodeURIComponent(packageName);
    const response = await fetch(`https://registry.npmjs.org/${encoded}/latest`, {
      signal: combinedSignal,
      headers: { Accept: "application/json" },
    });
    if (!response.ok) return null;
    const payload: unknown = await response.json();
    if (
      typeof payload === "object" &&
      payload !== null &&
      "version" in payload &&
      typeof (payload as { version: unknown }).version === "string"
    ) {
      const parsed = parseSemver((payload as { version: string }).version);
      return parsed ? formatSemver(parsed) : null;
    }
    return null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

function isTestEnvironment(): boolean {
  return process.env.VITEST === "true" || process.env.NODE_ENV === "test";
}

async function getLatestNpmVersionCached(
  packageName: string,
  options: {
    force?: boolean;
    signal?: AbortSignal;
    now: () => number;
    fetcher: (packageName: string, signal?: AbortSignal) => Promise<string | null>;
  },
): Promise<{ version: string; checkedAt: string } | null> {
  const currentTime = options.now();
  const cached = upstreamCache.get(packageName);
  if (cached) {
    const age = currentTime - cached.checkedAt;
    let ttl = HARNESS_LATEST_CACHE_MS;
    if (cached.failed) {
      ttl = HARNESS_FAILURE_RETRY_MS;
    } else if (options.force) {
      ttl = HARNESS_FORCE_MIN_INTERVAL_MS;
    }
    if (age < ttl) {
      return cached.version
        ? { version: cached.version, checkedAt: new Date(cached.checkedAt).toISOString() }
        : null;
    }
  }

  const version = await options.fetcher(packageName, options.signal);
  // A stopped lookup says nothing about the registry, so it must not count as a failed one.
  if (options.signal?.aborted) return null;
  const checkedAtMs = options.now();
  upstreamCache.set(packageName, {
    version,
    checkedAt: checkedAtMs,
    failed: version === null,
  });
  return version ? { version, checkedAt: new Date(checkedAtMs).toISOString() } : null;
}

function defaultResolveBinary(cmd: string, env?: ProcessEnvRecord): Promise<string | null> {
  return findExecutableWithoutProbing(cmd, {
    path: env?.PATH ?? env?.Path ?? process.env.PATH ?? process.env.Path,
    cwd: process.cwd(),
  });
}

async function resolveRealBinaryPath(
  binaryPath: string,
  resolveRealPath: (target: string) => Promise<string>,
): Promise<string> {
  try {
    return await resolveRealPath(binaryPath);
  } catch {
    return binaryPath;
  }
}

function readEnvLatestVersionOverride(env?: ProcessEnvRecord): string | null {
  const raw = env?.PASEO_HARNESS_LATEST_VERSION?.trim();
  if (!raw) return null;
  const parsed = parseSemver(raw);
  return parsed ? formatSemver(parsed) : null;
}

function resolveHarnessDeps(options: CheckProviderHarnessUpdateOptions) {
  return {
    now: options.now ?? Date.now,
    resolveBinary: options.resolveBinary ?? defaultResolveBinary,
    resolveRealPath: options.resolveRealPath ?? ((target: string) => fs.realpath(target)),
    readInstalledVersion:
      options.readInstalledVersion ??
      ((executable: string, env?: ProcessEnvRecord) =>
        defaultReadInstalledVersion(executable, env, options.commandArgs, options.signal)),
    readNpmPackageName: options.readNpmPackageName ?? detectNpmPackageFromBinaryPath,
    fetchLatest: options.fetchLatestNpmVersion ?? defaultFetchLatestNpmVersion,
  };
}

function resolveUpstreamVersion(
  npmPackage: string | undefined,
  envOverrideVersion: string | null,
  options: CheckProviderHarnessUpdateOptions,
  now: () => number,
  fetchLatest: (packageName: string, signal?: AbortSignal) => Promise<string | null>,
): Promise<{ version: string; checkedAt: string } | null> {
  if (envOverrideVersion) {
    return Promise.resolve({
      version: envOverrideVersion,
      checkedAt: new Date(now()).toISOString(),
    });
  }
  if (!npmPackage) {
    return Promise.resolve(null);
  }
  return getLatestNpmVersionCached(npmPackage, {
    force: options.force,
    signal: options.signal,
    now,
    fetcher: fetchLatest,
  });
}

/**
 * Check whether an installed provider CLI harness is behind its latest upstream release.
 * Never throws: offline hosts, unrecognized binaries, or timeouts simply return undefined.
 */
export async function checkProviderHarnessUpdate(
  options: CheckProviderHarnessUpdateOptions,
): Promise<ProviderCliUpdate | undefined> {
  const envOverrideVersion = readEnvLatestVersionOverride(options.env);
  if (!options.fetchLatestNpmVersion && !envOverrideVersion && isTestEnvironment()) {
    return undefined;
  }

  const spec = KNOWN_HARNESS_SPECS[options.providerType];
  const command = options.commandOverride?.trim() || spec?.binary;
  if (!command) return undefined;

  const deps = resolveHarnessDeps(options);

  try {
    const binaryPath = await deps.resolveBinary(command, options.env);
    if (!binaryPath) return undefined;

    const realBinaryPath = await resolveRealBinaryPath(binaryPath, deps.resolveRealPath);
    const detectedNpmPackage = await deps.readNpmPackageName(realBinaryPath);
    const npmPackage = detectedNpmPackage ?? spec?.npmPackage;
    if (!npmPackage && !envOverrideVersion) return undefined;

    const [installedVersion, latest] = await Promise.all([
      deps.readInstalledVersion(binaryPath, options.env),
      resolveUpstreamVersion(npmPackage, envOverrideVersion, options, deps.now, deps.fetchLatest),
    ]);

    if (!installedVersion || !latest || compareSemver(latest.version, installedVersion) <= 0) {
      return undefined;
    }

    const cli = spec?.cli ?? options.cliLabel ?? options.providerType;
    return {
      cli,
      installedVersion,
      latestVersion: latest.version,
      checkedAt: latest.checkedAt,
      affectedModels: [],
      instructions: buildUpgradeInstructions({
        cli,
        spec,
        realBinaryPath,
        detectedNpmPackage,
      }),
    };
  } catch {
    return undefined;
  }
}
