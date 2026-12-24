import crypto from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { dependencyKey } from "./dependency-cache.mjs";

/**
 * Environment for `expo export`. Metro's transform workers inherit NODE_OPTIONS;
 * at V8's default ~4 GB heap one worker ran out of memory on the generated protocol
 * validators and failed a Host install at random (job a32f29a1). The export alone
 * gets a larger heap; appended last so it wins over any inherited setting.
 */
export const WEB_EXPORT_HEAP_MB = 8192;

export function webExportEnvironment(env = process.env) {
  return {
    NODE_OPTIONS: [env.NODE_OPTIONS, `--max-old-space-size=${WEB_EXPORT_HEAP_MB}`]
      .filter(Boolean)
      .join(" "),
  };
}

function optionalStat(file) {
  return fs.lstat(file).catch((error) => {
    if (error.code !== "ENOENT") throw error;
    return null;
  });
}

function manageableDirectory(stat) {
  return stat.isDirectory() && stat.uid === process.getuid() && (stat.mode & 0o700) === 0o700;
}

async function privateDirectory(directory) {
  const stat = await optionalStat(directory);
  return stat && manageableDirectory(stat) && (stat.mode & 0o077) === 0;
}

async function protectedReleaseRoot(directory, work, repository) {
  if (path.dirname(work) !== directory || (await fs.realpath(work)) !== work) return false;
  const source = await fs.realpath(repository);
  if (
    directory === source ||
    directory.startsWith(source + path.sep) ||
    source.startsWith(directory + path.sep)
  )
    return false;
  for (let current = directory; ; current = path.dirname(current)) {
    const stat = await fs.lstat(current);
    if (current === directory && !manageableDirectory(stat)) return false;
    const marker = path.join(current, ".git");
    const checkout = await optionalStat(marker);
    if (checkout && (!checkout.isDirectory() || (await optionalStat(path.join(marker, "HEAD")))))
      return false;
    const systemTemporary = current !== directory && stat.uid === 0 && (stat.mode & 0o1000) !== 0;
    if (
      !stat.isDirectory() ||
      (stat.uid !== process.getuid() && stat.uid !== 0) ||
      ((stat.mode & 0o022) !== 0 && !systemTemporary)
    )
      return false;
    if (current === path.dirname(current)) return true;
  }
}

// A retained slot contains a build key, FileStore buckets and regular transform files.
const cacheNames = [/^[a-f0-9]{64}$/, /^[a-f0-9]{2}$/, /^(?:[a-f0-9]{2})+$/];
async function safeCacheTree(directory, device, depth = 0) {
  for (const name of await fs.readdir(directory)) {
    if (!cacheNames[depth].test(name)) return false;
    const file = path.join(directory, name);
    const stat = await fs.lstat(file);
    if (stat.uid !== process.getuid() || stat.dev !== device || (stat.mode & 0o022) !== 0)
      return false;
    if (depth < 2) {
      if (
        !stat.isDirectory() ||
        (stat.mode & 0o700) !== 0o700 ||
        !(await safeCacheTree(file, device, depth + 1))
      )
        return false;
    } else if (!stat.isFile() || stat.nlink !== 1) return false;
  }
  return true;
}

async function takeRetainedCache(root, cache, device) {
  const directory = path.join(root, ".approved-metro-v2");
  await fs.mkdir(directory, { mode: 0o700, recursive: true });
  if (!(await privateDirectory(directory)) || (await fs.lstat(directory)).dev !== device) return;
  const slot = path.join(directory, "retained");
  const existing = await privateDirectory(slot);
  if (existing === null) return slot;
  if (!existing || (await fs.lstat(slot)).dev !== device || !(await safeCacheTree(slot, device)))
    return;
  // Move a complete cache into this job. Concurrent exporters never share a writer.
  await fs.rename(slot, cache);
  return slot;
}

async function exportCacheKey(root, npmVersion, env) {
  // Worktree mode fingerprints postinstall and its patches as well as npm ci inputs.
  const hash = crypto.createHash("sha256");
  const ignored = new Set([
    "PASEO_BUILD_COMMIT",
    "PASEO_DIAGNOSTIC_REVISION",
    "PASEO_DIAGNOSTIC_BUILD_TIME",
    "PASEO_METRO_CACHE_DIRECTORY",
    "PASEO_APPROVED_HOST_WEB_EXPORT",
    "PWD",
    "OLDPWD",
    "INIT_CWD",
    "TMPDIR",
  ]);
  const inputs = Object.entries({ ...env, ...webExportEnvironment(env) })
    .filter(([name]) => !ignored.has(name))
    .sort(([a], [b]) => a.localeCompare(b));
  hash.update(
    JSON.stringify([
      dependencyKey(root, "worktree", { npmVersion }),
      process.versions,
      process.platform,
      process.arch,
      os.release(),
      inputs,
    ]),
  );
  for (const relative of [
    "VORTEO_CHANGELOG.md",
    "packages/app/metro.config.cjs",
    "packages/app/metro-babel-transformer.cjs",
    "packages/app/metro-lazy-parts.cjs",
    "packages/app/bundled-text-modules.cjs",
    "packages/app/app.config.js",
    "packages/app/app.json",
    "packages/app/babel.config.js",
    "packages/app/babel-lucide-imports.cjs",
    "packages/app/build-source.js",
    "packages/app/native-release-version.js",
    "packages/app/native-appearance-fonts.cjs",
    "packages/app/assets/appearance-fonts/manifest.json",
    "packages/app/tsconfig.json",
    "packages/app/plugins",
    "packages/app/modules/paseo-hardware-keyboard/app.plugin.js",
    "packages/app/modules/paseo-scroll/app.plugin.js",
    "packages/app/.env",
    "packages/app/.env.local",
    "packages/app/.env.production",
    "packages/app/.env.production.local",
  ]) {
    const file = path.join(root, relative);
    const stat = await optionalStat(file);
    if (stat?.isDirectory()) {
      for (const name of (await fs.readdir(file, { recursive: true })).sort()) {
        const entry = path.join(file, name);
        if ((await fs.stat(entry)).isFile()) {
          hash.update(JSON.stringify([relative, name])).update(
            crypto
              .createHash("sha256")
              .update(await fs.readFile(entry))
              .digest(),
          );
        }
      }
    } else if (stat) {
      hash.update(JSON.stringify(relative)).update(
        crypto
          .createHash("sha256")
          .update(await fs.readFile(file))
          .digest(),
      );
    }
  }
  return hash.digest("hex");
}

// This helper does not inspect guest mounts. Guest confidentiality requires the
// release root to be outside every guest-readable mount, including read-only mounts.
// Processes with the Host UID can write structurally valid bytes.
export async function withApprovedWebExport(
  { work, releaseRoot, sourceRepository, root, npmVersion, output, env = process.env },
  exportWeb,
) {
  const job = await fs.lstat(work);
  if (!manageableDirectory(job) || (job.mode & 0o022) !== 0)
    throw new Error("Expected a protected approved build job");
  const key = await exportCacheKey(root, npmVersion, env);
  let retained;
  for (let attempt = 0; ; attempt++) {
    const scratch = await fs.mkdtemp(path.join(work, ".metro-"));
    const cache = path.join(scratch, "cache");
    const transforms = path.join(cache, key);
    const attemptOutput = path.join(scratch, "export");
    let exportFailed = false;
    try {
      if (
        attempt === 0 &&
        (job.mode & 0o077) === 0 &&
        (root === work || root.startsWith(work + path.sep)) &&
        (await fs.realpath(root)) === root &&
        (await protectedReleaseRoot(releaseRoot, work, sourceRepository).catch(() => false))
      ) {
        retained = await takeRetainedCache(releaseRoot, cache, job.dev).catch(() => undefined);
      }
      const restored = Boolean(retained && (await privateDirectory(transforms).catch(() => false)));
      if (!restored) {
        await fs.rm(cache, { recursive: true, force: true });
        await fs.mkdir(transforms, { recursive: true, mode: 0o700 });
      }
      try {
        await exportWeb(
          {
            ...webExportEnvironment(env),
            TMPDIR: scratch,
            PASEO_APPROVED_HOST_WEB_EXPORT: "1",
            PASEO_METRO_CACHE_DIRECTORY: transforms,
          },
          attemptOutput,
        );
      } catch (error) {
        exportFailed = true;
        if (restored) continue;
        throw error;
      }
      await fs.rename(attemptOutput, output);
      if (retained) {
        // Another successful export can fill the slot first. Either result is reusable.
        await fs.rename(cache, retained).catch(() => {});
      }
      return;
    } finally {
      await fs.rm(scratch, { recursive: true, force: true }).catch((error) => {
        if (!exportFailed) throw error;
        // Leave inaccessible remnants in this job. The next attempt has its own scratch.
        console.warn(`Could not remove failed Metro scratch ${scratch}: ${error.message}`);
      });
    }
  }
}
