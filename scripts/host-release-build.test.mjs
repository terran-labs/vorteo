import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import { runInNewContext } from "node:vm";
import test from "node:test";
import { FileStore } from "metro-cache";
import ts from "typescript";
import { withApprovedWebExport } from "./lib/web-export.mjs";
import { preloadWebEntry } from "./preload-web-entry.mjs";

const require = createRequire(import.meta.url);
const Transformer = require("@expo/metro/metro/DeltaBundler/Transformer").default;

async function writeManifest(root, version = "26.12.1400", dependencies = {}) {
  const manifest = { name: "export-fixture", version, dependencies };
  await fs.writeFile(path.join(root, "package.json"), JSON.stringify(manifest));
  await fs.writeFile(
    path.join(root, "package-lock.json"),
    JSON.stringify({ ...manifest, lockfileVersion: 3, packages: { "": manifest } }),
  );
}

test("Expo Metro reuses dependency transforms across approved snapshots", async (t) => {
  const fixture = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "metro-snapshots-")));
  t.after(() => fs.rm(fixture, { recursive: true, force: true }));
  const releaseRoot = path.join(fixture, "releases");
  const sourceRepository = path.join(fixture, "source");
  await fs.mkdir(releaseRoot, { mode: 0o700 });
  await fs.mkdir(sourceRepository);
  const metroSource = await fs.readFile(
    new URL("../packages/app/metro.config.cjs", import.meta.url),
    "utf8",
  );
  const modules = path.dirname(path.dirname(require.resolve("expo/package.json")));
  const appSource = new URL("../packages/app/", import.meta.url);
  const appModules = fileURLToPath(new URL("node_modules/", appSource));
  const appDependencies = await fs.readdir(appModules).catch((error) => {
    if (error.code !== "ENOENT") throw error;
    return [];
  });
  const html = "<!doctype html><html><head></head><body></body></html>";
  const first = { sourceCommit: "1".repeat(40), version: "26.12.1400" };
  const second = { sourceCommit: "2".repeat(40), version: "26.12.1401" };
  async function build(identity, appValue) {
    const work = await fs.mkdtemp(path.join(releaseRoot, "job-"));
    const root = path.join(work, "snapshot");
    const app = path.join(root, "packages/app");
    const output = path.join(work, "published");
    await fs.mkdir(path.join(app, "node_modules/cache-fixture"), { recursive: true });
    await writeManifest(root, identity.version);
    await writeManifest(app, identity.version);
    const lockFile = path.join(root, "package-lock.json");
    const lock = JSON.parse(await fs.readFile(lockFile, "utf8"));
    lock.packages["packages/app"] = { name: "export-fixture", version: identity.version };
    await fs.writeFile(lockFile, JSON.stringify(lock));
    await fs.symlink(modules, path.join(root, "node_modules"));
    for (const name of appDependencies.filter((entry) => !entry.startsWith("."))) {
      await fs.symlink(path.join(appModules, name), path.join(app, "node_modules", name));
    }
    await fs.writeFile(path.join(root, "VORTEO_CHANGELOG.md"), "# Fixture changelog");
    for (const name of [
      "app.config.js",
      "build-source.js",
      "bundled-text-modules.cjs",
      "metro-babel-transformer.cjs",
      "metro-lazy-parts.cjs",
      "native-release-version.js",
      "native-appearance-fonts.cjs",
      "assets/appearance-fonts/manifest.json",
      "modules/paseo-hardware-keyboard/app.plugin.js",
      "modules/paseo-scroll/app.plugin.js",
      "plugins",
    ]) {
      await fs.cp(new URL(name, appSource), path.join(app, name), { recursive: true });
    }
    const metroPath = path.join(app, "metro.config.cjs");
    await fs.writeFile(metroPath, metroSource);
    await fs.writeFile(
      path.join(app, "babel.config.js"),
      'module.exports = { presets: ["babel-preset-expo"] };',
    );
    await fs.writeFile(
      path.join(app, "node_modules/cache-fixture/index.js"),
      "export default process.env.APP_MANIFEST;",
    );
    await fs.writeFile(path.join(app, "entry.js"), `export default ${appValue};`);
    const hits = [];
    const start = performance.now();
    await withApprovedWebExport(
      {
        work,
        root,
        releaseRoot,
        sourceRepository,
        output,
        env: { PASEO_BUILD_COMMIT: identity.sourceCommit },
      },
      async (env, attemptOutput) => {
        const module = { exports: {} };
        runInNewContext(
          metroSource,
          {
            require: createRequire(metroPath),
            module,
            __dirname: app,
            process: { env },
          },
          { filename: metroPath },
        );
        const config = module.exports;
        config.maxWorkers = 1;
        const [store] = config.cacheStores;
        const writes = [];
        const get = store.get.bind(store);
        const set = store.set.bind(store);
        store.get = async (key) => {
          const result = await get(key);
          hits.push(result !== null);
          return result;
        };
        store.set = (...args) => {
          const pending = set(...args);
          writes.push(pending);
          return pending;
        };
        const transformer = new Transformer(config, {});
        const oldMode = process.env.PASEO_APPROVED_HOST_WEB_EXPORT;
        const oldCommit = process.env.PASEO_BUILD_COMMIT;
        process.env.PASEO_APPROVED_HOST_WEB_EXPORT = env.PASEO_APPROVED_HOST_WEB_EXPORT;
        process.env.PASEO_BUILD_COMMIT = identity.sourceCommit;
        try {
          for (const name of ["node_modules/cache-fixture/index.js", "entry.js"]) {
            const file = path.join(app, name);
            const result = await transformer.transformFile(
              file,
              {
                platform: "web",
                type: "module",
                dev: false,
                minify: true,
                customTransformOptions: { engine: "hermes", projectRoot: "", routerRoot: "app" },
              },
              await fs.readFile(file),
            );
            assert.equal(result.output.length, 1);
            if (name.startsWith("node_modules/")) {
              const { code } = result.output[0].data;
              assert.match(code, /Vorteo/);
              assert.doesNotMatch(code, /APP_MANIFEST|26\.12\.14(?:00|01)|[12]{40}/);
            }
          }
          await Promise.all(writes);
        } finally {
          if (oldMode === undefined) delete process.env.PASEO_APPROVED_HOST_WEB_EXPORT;
          else process.env.PASEO_APPROVED_HOST_WEB_EXPORT = oldMode;
          if (oldCommit === undefined) delete process.env.PASEO_BUILD_COMMIT;
          else process.env.PASEO_BUILD_COMMIT = oldCommit;
          await transformer.end();
        }
        await fs.mkdir(attemptOutput);
        await fs.writeFile(path.join(attemptOutput, "index.html"), preloadWebEntry(html, identity));
      },
    );
    t.diagnostic(
      `Snapshot transforms: ${hits.filter((hit) => !hit).length} misses / ${hits.length} reads (${Math.round(performance.now() - start)} ms including setup)`,
    );
    return { hits, html: await fs.readFile(path.join(output, "index.html"), "utf8") };
  }
  const cold = await build(first, 1);
  const warm = await build(second, 2);
  assert.deepEqual(cold.hits, [false, false]);
  assert.deepEqual(warm.hits, [true, false]);
  assert.match(cold.html, new RegExp(`name="vorteo-build-commit" content="${first.sourceCommit}"`));
  assert.match(cold.html, /name="vorteo-build-version" content="26\.12\.1400"/);
  assert.match(
    warm.html,
    new RegExp(`name="vorteo-build-commit" content="${second.sourceCommit}"`),
  );
  assert.match(warm.html, /name="vorteo-build-version" content="26\.12\.1401"/);
  assert.doesNotMatch(warm.html, new RegExp(first.sourceCommit));

  const metadataSource = await fs.readFile(
    new URL("../packages/app/src/utils/web-build-metadata.ts", import.meta.url),
    "utf8",
  );
  const code = ts.transpileModule(metadataSource, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, esModuleInterop: true },
  }).outputText;
  for (const [isWeb, documentHtml, expected] of [
    [true, warm.html, second],
    [true, html, { sourceCommit: first.sourceCommit, version: null }],
    [false, warm.html, { sourceCommit: first.sourceCommit, version: null }],
    [
      true,
      `<meta name="vorteo-live-revision" content="${second.sourceCommit}">`,
      { sourceCommit: second.sourceCommit, version: null },
    ],
  ]) {
    const exports = {};
    const document = {
      head: {
        querySelector: (selector) => {
          const name = /"([^"]+)"/.exec(selector)[1];
          const content = new RegExp(`<meta name="${name}" content="([^"]+)">`).exec(
            documentHtml,
          )?.[1];
          return content ? { content } : null;
        },
      },
    };
    runInNewContext(code, {
      exports,
      document,
      require: (name) =>
        name === "@/constants/platform"
          ? { isWeb }
          : {
              expoConfig: { extra: { vortonBuildCommit: first.sourceCommit } },
            },
    });
    assert.equal(exports.resolveBuildCommit(), expected.sourceCommit);
    assert.equal(exports.readWebBuildVersion(), expected.version);
  }
});

test(
  "non-root FileStore EACCES selects cold or retries once in fresh scratch",
  {
    skip: process.getuid() === 0 && "requires unprivileged filesystem access",
  },
  async (t) => {
    assert.notEqual(process.getuid(), 0);
    const fixture = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "metro-mode-")));
    const releaseRoot = path.join(fixture, "releases");
    const sourceRepository = path.join(fixture, "source");
    const locked = [];
    t.after(async () => {
      for (const bucket of locked) {
        await fs.chmod(bucket, 0o700).catch((error) => {
          if (error.code !== "ENOENT") throw error;
        });
      }
      await fs.rm(fixture, { recursive: true, force: true });
    });
    await fs.mkdir(releaseRoot, { mode: 0o700 });
    await fs.mkdir(sourceRepository);
    const key = Buffer.from("abcd", "hex");
    const another = Buffer.from("abce", "hex");
    async function build(action) {
      const work = await fs.mkdtemp(path.join(releaseRoot, "job-"));
      await writeManifest(work);
      const output = path.join(work, "published");
      await withApprovedWebExport(
        {
          work,
          output,
          releaseRoot,
          sourceRepository,
          root: work,
          npmVersion: "10",
        },
        async (env, out) => {
          await fs.mkdir(out);
          await action(new FileStore({ root: env.PASEO_METRO_CACHE_DIRECTORY }), env, out);
        },
      );
      return output;
    }
    await build((store) => store.set(key, "seed"));
    const slot = path.join(releaseRoot, ".approved-metro-v2", "retained");
    const [identity] = await fs.readdir(slot);
    const bucket = path.join(slot, identity, "ab");
    locked.push(bucket);
    await fs.chmod(bucket, 0o500);
    const retained = new FileStore({ root: path.dirname(bucket) });
    assert.equal(await retained.get(key), "seed");
    await assert.rejects(retained.set(another, "blocked"), { code: "EACCES" });
    let initialCalls = 0;
    await build(async (store) => {
      initialCalls++;
      assert.equal(await store.get(key), null);
    });
    assert.equal(initialCalls, 1);
    await fs.chmod(bucket, 0o700);
    const attempts = [];
    let writeError;
    const output = await build(async (store, env, out) => {
      attempts.push([env.TMPDIR, env.PASEO_METRO_CACHE_DIRECTORY, out]);
      if (attempts.length === 1) {
        assert.equal(await store.get(key), "seed");
        const leasedBucket = path.join(env.PASEO_METRO_CACHE_DIRECTORY, "ab");
        locked.push(leasedBucket);
        await fs.chmod(leasedBucket, 0o500);
        await fs.writeFile(path.join(out, "partial"), "failed");
        await store.set(another, "blocked").catch((error) => {
          writeError = error.code;
          throw error;
        });
        assert.fail("FileStore wrote into a read-only bucket");
      }
      assert.equal(await store.get(key), null);
      await store.set(key, "fresh");
      await fs.writeFile(path.join(out, "index.html"), "complete");
    });
    assert.equal(attempts.length, 2);
    assert.equal(writeError, "EACCES");
    attempts[0].forEach((entry, i) => assert.notEqual(entry, attempts[1][i]));
    assert.deepEqual(await fs.readdir(output), ["index.html"]);
    assert.equal(await retained.get(key), "fresh");
  },
);

test("approved exports lease a matching Host account cache and discard failed attempts", async (t) => {
  const fixture = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "approved-export-")));
  t.after(() => fs.rm(fixture, { recursive: true, force: true }));
  const releaseRoot = path.join(fixture, "releases");
  const sourceRepository = path.join(fixture, "source");
  await fs.mkdir(releaseRoot, { mode: 0o700 });
  await fs.mkdir(sourceRepository);
  const env = { APP_VARIANT: "production", PASEO_METRO_CACHE_DIRECTORY: sourceRepository };
  const input = {
    releaseRoot,
    sourceRepository,
    env,
    npmVersion: "10",
  };
  async function build({ version, dependencies, compiler, patch, ...overrides }, action) {
    const work = await fs.mkdtemp(path.join(releaseRoot, "job-"));
    await writeManifest(work, version, dependencies);
    if (compiler) {
      await fs.mkdir(path.join(work, "packages/app"), { recursive: true });
      await fs.writeFile(path.join(work, "packages/app/babel.config.js"), compiler);
    }
    if (patch) {
      await fs.mkdir(path.join(work, "patches"));
      await fs.writeFile(path.join(work, "patches/fixture.patch"), patch);
    }
    const output = path.join(work, "published");
    await withApprovedWebExport(
      { ...input, work, root: work, output, ...overrides },
      async (settings, attemptOutput) => {
        const cache = settings.PASEO_METRO_CACHE_DIRECTORY;
        assert.ok(cache.startsWith(work + path.sep));
        assert.equal(cache, await fs.realpath(cache));
        assert.equal((await fs.stat(cache)).uid, process.getuid());
        await fs.mkdir(path.join(cache, "ab"), { recursive: true });
        await fs.mkdir(attemptOutput);
        return action(path.join(cache, "ab", "cd"), attemptOutput, settings);
      },
    );
    return output;
  }
  const cold = async (file) => {
    await assert.rejects(fs.access(file), { code: "ENOENT" });
    await fs.writeFile(file, "reviewed");
  };
  const warm = async (file) => assert.equal(await fs.readFile(file, "utf8"), "reviewed");
  await fs.writeFile(path.join(sourceRepository, "transform"), "untrusted");
  await build({}, cold);
  await build({ version: "26.12.1401" }, warm);
  await build({ env: { ...env, PASEO_METRO_CACHE_DIRECTORY: fixture } }, warm);
  await build({}, async (file) => {
    await warm(file);
    await build({}, cold);
    await warm(file);
  });
  const checkoutMarker = path.join(fixture, ".git");
  await fs.writeFile(checkoutMarker, "gitdir: fixture");
  await build({}, cold);
  await fs.rm(checkoutMarker);
  await build({}, warm);
  for (const overrides of [
    { dependencies: { fixture: "1.0.0" } },
    { compiler: "module.exports = {}" },
    { patch: "different patch" },
    { npmVersion: "11" },
    { env: { ...env, EXPO_PUBLIC_THEME: "other" } },
  ]) {
    await build(overrides, cold);
    await build({}, cold);
  }
  const attempts = [];
  const published = await build({}, async (file, output, settings) => {
    attempts.push([file, output, settings.TMPDIR]);
    if (attempts.length === 1) {
      await warm(file);
      await fs.writeFile(path.join(output, "incomplete"), "partial");
      await fs.rm(file);
      await fs.mkdir(file);
      const store = new FileStore({ root: settings.PASEO_METRO_CACHE_DIRECTORY });
      await store.get(Buffer.from("abcd", "hex"));
    }
    await cold(file);
    await fs.writeFile(path.join(output, "index.html"), "complete");
  });
  assert.equal(attempts.length, 2);
  for (const [i, original] of attempts[0].entries()) assert.notEqual(original, attempts[1][i]);
  assert.deepEqual(await fs.readdir(published), ["index.html"]);
  let failures = 0;
  await assert.rejects(
    build({ npmVersion: "other" }, async () => {
      failures++;
      throw new Error("cold failure");
    }),
    /cold failure/,
  );
  assert.equal(failures, 1);
  await build({}, cold);
  const namespace = path.join(releaseRoot, ".approved-metro-v2");
  const slot = path.join(namespace, "retained");
  const [key] = await fs.readdir(slot);
  const cached = path.join(slot, key, "ab", "cd");
  await fs.rm(cached);
  await fs.mkdir(cached);
  const store = new FileStore({ root: path.join(slot, key) });
  await assert.rejects(store.get(Buffer.from("abcd", "hex")), { code: "EISDIR" });
  await build({}, cold);
  await fs.rmdir(cached);
  await fs.link(path.join(sourceRepository, "transform"), cached);
  await build({}, cold);
  await fs.unlink(cached);
  await fs.symlink(path.join(sourceRepository, "transform"), cached);
  await build({}, cold);
  assert.equal(await fs.readFile(path.join(sourceRepository, "transform"), "utf8"), "untrusted");
  await fs.chmod(namespace, 0o777);
  await build({}, cold);
  await fs.rename(namespace, path.join(fixture, "saved"));
  await fs.symlink(sourceRepository, namespace);
  await build({}, cold);
  assert.deepEqual(await fs.readdir(sourceRepository), ["transform"]);
});
