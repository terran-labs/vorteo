import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import zlib, { gunzipSync } from "node:zlib";
import express from "express";
import pino from "pino";
import { afterEach, expect, test } from "vitest";
import type { ExecutionInstallation } from "@getpaseo/protocol/execution-installation";
import { INJECTED_BODY_HTML } from "../../web-ui.js";
import { createLiveDevMiddleware, OWNER_KNOWN_COOKIE } from "./proxy.js";
import { liveDevIndicatorHtml } from "./indicator.js";
import { changeLiveDevMode, readLiveDevMode, LiveDevStateError } from "./state.js";
import { resolveTarget } from "./service.js";
import type { InstallationConfig } from "../config.js";

const servers: http.Server[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => new Promise((done) => server.close(done))));
});

async function listen(handler: http.RequestListener): Promise<number> {
  const server = http.createServer(handler);
  servers.push(server);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return (server.address() as { port: number }).port;
}

const LIVE_REVISION = "0123456789abcdef0123456789abcdef01234567";

/** A stand-in Metro that records every path it is asked for. */
async function fakeMetro(seen: string[]): Promise<number> {
  return listen((req, res) => {
    seen.push(req.url ?? "");
    if ((req.headers.accept ?? "").includes("text/html")) {
      res.writeHead(200, { "content-type": "text/html" });
      res.end("<html><head></head><body>live page</body></html>");
      return;
    }
    res.writeHead(200, { "content-type": "application/javascript" });
    res.end("live bundle");
  });
}

async function app(metroPort: number, owner: boolean, upstreamHost?: string): Promise<number> {
  const server = express();
  server.use(
    createLiveDevMiddleware({
      ...(upstreamHost ? { upstreamHost } : {}),
      port: () => metroPort,
      ownerSession: () => owner,
      label: "Vorteo",
      installation: () => ({}) as ExecutionInstallation,
      logger: pino({ level: "silent" }),
      secureCookies: false,
      liveMode: () => true,
      serverStatus: () => ({ state: "ready", detail: null }),
      liveRevision: async () => LIVE_REVISION,
    }),
  );
  // Stands in for the static page server, which places the requested indicator in the page.
  server.use((_req, res) => {
    const indicator: unknown = res.locals[INJECTED_BODY_HTML];
    res.status(200).send(`static interface${typeof indicator === "string" ? indicator : ""}`);
  });
  return listen(server);
}

async function get(port: number, requestPath: string, headers: Record<string, string> = {}) {
  const res = await fetch(`http://127.0.0.1:${port}${requestPath}`, {
    headers,
    redirect: "manual",
  });
  return {
    status: res.status,
    body: await res.text(),
    cookie: res.headers.get("set-cookie"),
    location: res.headers.get("location"),
  };
}

const page = { accept: "text/html" };

/** Node 24 decodes zstd; the declared Node types predate it. */
function zstdDecompressSync(input: Buffer): Buffer {
  const decode: unknown = Reflect.get(zlib, "zstdDecompressSync");
  if (typeof decode !== "function") throw new Error("This Node has no zstd decoder");
  const output: unknown = Reflect.apply(decode, zlib, [input]);
  if (!Buffer.isBuffer(output)) throw new Error("zstd did not return bytes");
  return output;
}

/** Reads the body as sent; fetch would decode it. */
async function rawGet(
  port: number,
  requestPath: string,
  headers: Record<string, string>,
  method = "GET",
) {
  const res = await new Promise<http.IncomingMessage>((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port, path: requestPath, method, headers });
    req.on("response", resolve).on("error", reject).end();
  });
  const chunks: Buffer[] = [];
  for await (const chunk of res) chunks.push(Buffer.from(chunk));
  return { status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) };
}

test("only the owner gets live code, and only through allowlisted Metro paths", async () => {
  const seen: string[] = [];
  const metro = await fakeMetro(seen);
  const visitor = await app(metro, false);
  // Visitors never see the owner's Live dev indicator.
  expect((await get(visitor, "/", page)).body).toBe("static interface");
  // Returning owners whose session cookie expired/locked still stay on static, but see the locked warning.
  const locked = await get(visitor, "/", { ...page, cookie: `${OWNER_KNOWN_COOKIE}=1` });
  expect(locked.body).toContain("static interface");
  expect(locked.body).toContain('<details id="vorteo-live-dev-marker" data-state="locked">');
  expect(locked.body).toContain("Non-dev fallback: Owner session locked");
  expect(locked.body).toContain("How to get Live dev back:");
  expect(locked.body).toContain('data-live-dev-unlock="true"');
  expect((await get(visitor, "/node_modules/entry.bundle?platform=web")).body).toBe(
    "static interface",
  );

  const owner = await app(metro, true);
  const live = await get(owner, "/settings/general", page);
  expect(live.body).toContain("live page");
  expect(live.body).toContain('data-state="live"');
  // A tab compares this with its own bundle's revision to learn that it has fallen behind.
  expect(live.body).toContain(`<meta name="vorteo-live-revision" content="${LIVE_REVISION}">`);
  expect((await get(owner, "/node_modules/entry.bundle?platform=web")).body).toBe("live bundle");
  // The live page registers the checkout's push worker, which the static interface lacks.
  const worker = "/push-worker-0123456789abcdef.js";
  expect((await get(owner, worker)).body).toBe("live bundle");
  expect((await get(visitor, worker)).body).toBe("static interface");
  // The same holds for the manifest the live page links.
  const manifest = "/manifest-vorteo-0123456789ab.json";
  expect((await get(owner, manifest)).body).toBe("live bundle");
  expect((await get(visitor, manifest)).body).toBe("static interface");
  // Editor launchers, the debugger and anything unlisted never reach Metro, whether or not
  // the request asks for a page, and encoded or dotted paths cannot be normalized into them.
  const blocked = [
    "/open-stack-frame",
    "/_expo/open",
    "/inspector/device",
    "/json",
    "/message",
    "/assets/%2e%2e/json/list",
    "/assets/../json/list",
    "/assets/..%2fjson",
    "/push-worker-0123456789abcdef.js/../json",
    "/push-worker-open.js",
    "/json/push-worker-0123456789abcdef.js",
    "/manifest-vorteo-open.json",
    "/manifest.json",
    "/json/manifest-vorteo-0123456789ab.json",
    "/manifest-vorteo-0123456789ab.json/../list",
  ];
  for (const target of blocked) {
    await get(owner, target);
    await get(owner, target, page);
  }
  expect(seen.filter((url) => url !== "/" && !url.endsWith("platform=web"))).toEqual([
    worker,
    manifest,
  ]);
});

test("the custom domain reaches Metro as the canonical host it admits", async () => {
  const hosts: string[] = [];
  const metro = await listen((req, res) => {
    hosts.push(req.headers.host ?? "");
    res.writeHead(200, { "content-type": "text/html" });
    res.end("<html><head></head><body>live page</body></html>");
  });
  const owner = await app(metro, true, "lab.tail0.ts.net:44444");
  const live = await get(owner, "/", { ...page, host: "lab.example.com" });
  expect(live.body).toContain("live page");
  expect(hosts).toEqual(["lab.tail0.ts.net:44444"]);
});

test("a slow live page reuses the last one instead of falling back to static", async () => {
  let pages = 0;
  const metro = await listen((req, res) => {
    // The first page answers; later ones fail, as a timeout under load would.
    if ((req.headers.accept ?? "").includes("text/html") && pages++ === 0) {
      res.writeHead(200, { "content-type": "text/html" });
      res.end("<html><body>live page</body></html>");
      return;
    }
    res.writeHead(503).end();
  });
  const owner = await app(metro, true);
  expect((await get(owner, "/", page)).body).toContain("live page");
  const again = await get(owner, "/", page);
  expect(again.body).toContain("live page");
  expect(again.cookie).toBeNull();
});

test("a live page whose bundle cannot start falls back to static, and a healthy one never does", async () => {
  let bundleStatus = 200;
  const metro = await listen((req, res) => {
    if ((req.headers.accept ?? "").includes("text/html")) {
      res.writeHead(200, { "content-type": "text/html" });
      res.end(
        '<html><body>live page<script src="/index.ts.bundle?platform=web"></script></body></html>',
      );
      return;
    }
    res.writeHead(bundleStatus, { "content-type": "application/javascript" });
    res.end("bundle");
  });
  const owner = await app(metro, true);
  // Healthy: the page is live however often it is asked for.
  await get(owner, "/index.ts.bundle?platform=web");
  expect((await get(owner, "/", page)).body).toContain("live page");
  // A failed lazy chunk raises the question, but the entry bundle still builds: stay live.
  bundleStatus = 500;
  await get(owner, "/lazy.bundle?platform=web");
  bundleStatus = 200;
  expect((await get(owner, "/", page)).body).toContain("live page");
  // The entry bundle fails: the owner gets the static interface, which can reach Settings.
  bundleStatus = 500;
  await get(owner, "/index.ts.bundle?platform=web");
  const broken = await get(owner, "/", page);
  expect(broken.body).toContain("static interface");
  expect(broken.cookie).toContain("vorteo-interface=fallback");
  // It builds again: the next page is live without anyone restarting anything.
  bundleStatus = 200;
  expect((await get(owner, "/", page)).body).toContain("live page");
});

test("the safe interface choice serves static until the owner picks live again", async () => {
  const owner = await app(await fakeMetro([]), true);
  const choose = await get(owner, "/?interface=safe");
  expect(choose.status).toBe(302);
  // The redirect never echoes the request path, so it cannot point at another host.
  expect((await get(owner, "//evil.example?interface=safe")).location).toBe("/");
  const cookie = choose.cookie?.split(";")[0] ?? "";
  // The static page still carries the indicator, in its safe state.
  const safe = (await get(owner, "/", { ...page, cookie })).body;
  expect(safe).toContain("static interface");
  expect(safe).toContain('data-state="safe"');
  expect((await get(owner, "/?interface=live", { cookie })).cookie).toContain("vorteo-interface=;");
});

test("a stale mode change is refused and an unreadable record never reads as live", async () => {
  const stateDir = await mkdtemp(path.join(os.tmpdir(), "live-dev-"));
  try {
    const initial = await readLiveDevMode(stateDir);
    expect(initial.mode).toBe("reliable");
    const live = await changeLiveDevMode(stateDir, {
      expectedRevision: initial.revision,
      mode: "live",
    });
    expect(live.mode).toBe("live");
    await expect(
      changeLiveDevMode(stateDir, { expectedRevision: initial.revision, mode: "reliable" }),
    ).rejects.toBeInstanceOf(LiveDevStateError);
    // Delivery mode follows the installation type, so its record is the one that matters.
    await writeFile(path.join(stateDir, "installation-type.json"), '{"version":1,"type":"lab"');
    await expect(readLiveDevMode(stateDir)).rejects.toBeInstanceOf(LiveDevStateError);
    // The owner can repair it by choosing Reliable, and only Reliable.
    await expect(
      changeLiveDevMode(stateDir, { expectedRevision: "unreadable", mode: "live" }),
    ).rejects.toBeInstanceOf(LiveDevStateError);
    expect(
      (await changeLiveDevMode(stateDir, { expectedRevision: "unreadable", mode: "reliable" }))
        .mode,
    ).toBe("reliable");
  } finally {
    await rm(stateDir, { recursive: true, force: true });
  }
});

test("live dev uses the .ts.net address whether it is canonical or the recovery origin", () => {
  const base = {
    stateDir: "/state",
    deployment: { hostReleaseLink: "/host/current", sourceDirectory: "/host/source" },
  };
  const tsnet = "https://machine.tail123.ts.net:44444";
  const custom = "https://vorteo.example.com";
  const resolve = (origins: { public: string; recoveryOrigin?: string }) =>
    resolveTarget({
      ...base,
      public: { origin: origins.public },
      recoveryOrigin: origins.recoveryOrigin,
    } as unknown as InstallationConfig);
  expect(resolve({ public: tsnet, recoveryOrigin: custom })).toMatchObject({ origin: tsnet });
  // A custom-domain canonical address keeps its .ts.net address as the recovery origin.
  expect(resolve({ public: custom, recoveryOrigin: tsnet })).toMatchObject({ origin: tsnet });
  expect(typeof resolve({ public: custom })).toBe("string");
});

test("live bundles are compressed by the proxy, and binaries and errors pass through", async () => {
  const bundle = Buffer.from("globalThis.liveModule = 'compressible';\n".repeat(5_000));
  const icon = Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]);
  const asked: string[] = [];
  const metro = await listen((req, res) => {
    asked.push(`${req.method} ${req.url} ${req.headers["accept-encoding"]}`);
    if (req.url?.startsWith("/missing.bundle")) {
      res.writeHead(404, { "content-type": "text/plain" }).end("not found");
    } else if (req.url === "/assets/icon.png") {
      res.writeHead(200, { "content-type": "image/png", "content-length": icon.length });
      res.end(icon);
    } else {
      res.writeHead(200, {
        "content-type": "application/javascript",
        "content-length": bundle.length,
        etag: '"identity"',
      });
      res.end(req.method === "HEAD" ? undefined : bundle);
    }
  });
  const owner = await app(metro, true);
  const entry = "/node_modules/entry.bundle?platform=web";

  const hasZstd =
    typeof Reflect.get(zlib, "createZstdCompress") === "function" &&
    typeof Reflect.get(zlib, "zstdDecompressSync") === "function";

  const preferred = await rawGet(owner, entry, { "accept-encoding": "gzip, deflate, br, zstd" });
  const gzip = await rawGet(owner, entry, { "accept-encoding": "gzip, br, zstd;q=0" });
  for (const [res, encoding, decode] of [
    [preferred, hasZstd ? "zstd" : "gzip", hasZstd ? zstdDecompressSync : gunzipSync],
    [gzip, "gzip", gunzipSync],
  ] as const) {
    expect(res.status).toBe(200);
    expect(res.headers["content-encoding"]).toBe(encoding);
    expect(decode(res.body)).toEqual(bundle);
    // The identity length and ETag do not describe the re-encoded body.
    expect(res.headers["content-length"]).toBeUndefined();
    expect(res.headers.etag).toBeUndefined();
    expect(res.headers.vary).toBe("Accept-Encoding");
    expect(res.headers["cache-control"]).toBe("no-store");
    expect(res.headers["cross-origin-resource-policy"]).toBe("same-origin");
  }

  const identity = await rawGet(owner, entry, { "accept-encoding": "identity" });
  expect(identity.headers["content-encoding"]).toBeUndefined();
  expect(identity.body).toEqual(bundle);
  const png = await rawGet(owner, "/assets/icon.png", { "accept-encoding": "zstd, gzip" });
  expect(png.headers["content-encoding"]).toBeUndefined();
  expect(png.headers["content-length"]).toBe(String(icon.length));
  expect(png.body).toEqual(icon);
  const missing = await rawGet(owner, "/missing.bundle", { "accept-encoding": "zstd, gzip" });
  expect(missing.status).toBe(404);
  expect(missing.headers["content-encoding"]).toBeUndefined();
  expect(missing.body.toString()).toBe("not found");
  const head = await rawGet(owner, entry, { "accept-encoding": "gzip" }, "HEAD");
  expect(head.headers["content-encoding"]).toBeUndefined();
  expect(head.body.length).toBe(0);

  // Metro receives identity only on compressible GET paths the proxy intends to re-encode.
  expect(asked).toEqual([
    `GET ${entry} identity`,
    `GET ${entry} identity`,
    `GET ${entry} identity`,
    "GET /assets/icon.png zstd, gzip",
    "GET /missing.bundle identity",
    `HEAD ${entry} gzip`,
  ]);
});

test("live dev enforces downstream acceptability on passthrough and pre-encoded replies", async () => {
  const icon = Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]);
  const metro = await listen((req, res) => {
    if (req.url === "/assets/icon.png") {
      res.writeHead(200, { "content-type": "image/png", "content-length": icon.length });
      res.end(icon);
    } else if (req.url === "/missing.bundle") {
      res.writeHead(404, { "content-type": "text/plain" }).end("not found");
    } else if (req.url === "/preencoded.bundle") {
      res
        .writeHead(200, { "content-type": "application/javascript", "content-encoding": "br" })
        .end(Buffer.from("pretend-brotli"));
    } else {
      res.writeHead(200, { "content-type": "image/png", "content-length": 100 });
      res.flushHeaders();
      res.write(Buffer.from("partial"));
      // Simulate upstream socket closing mid-body AFTER response headers arrive.
      setTimeout(() => req.socket.destroy(), 20);
    }
  });
  const owner = await app(metro, true);

  // Binary passthrough when browser excludes identity -> 406.
  const pngExcluded = await rawGet(owner, "/assets/icon.png", {
    "accept-encoding": "zstd, identity;q=0",
  });
  expect(pngExcluded.status).toBe(406);
  expect(pngExcluded.headers.vary).toBe("Accept-Encoding");

  // Non-200 passthrough when browser excludes identity -> 406.
  const missingExcluded = await rawGet(owner, "/missing.bundle", {
    "accept-encoding": "zstd, identity;q=0",
  });
  expect(missingExcluded.status).toBe(406);

  // Already-encoded reply incompatible with browser Accept-Encoding -> 406; acceptable -> 200.
  const brRejected = await rawGet(owner, "/preencoded.bundle", {
    "accept-encoding": "gzip, identity;q=0",
  });
  expect(brRejected.status).toBe(406);
  // RFC 9110 §12.5.3: empty Accept-Encoding accepts only identity (rejects pre-encoded br).
  const brEmptyRejected = await rawGet(owner, "/preencoded.bundle", {
    "accept-encoding": "",
  });
  expect(brEmptyRejected.status).toBe(406);
  // Absent Accept-Encoding indicates no preference and allows pre-encoded passthrough.
  const brAbsentAccepted = await rawGet(owner, "/preencoded.bundle");
  expect(brAbsentAccepted.status).toBe(200);
  expect(brAbsentAccepted.headers["content-encoding"]).toBe("br");
  const brAccepted = await rawGet(owner, "/preencoded.bundle", {
    "accept-encoding": "br, gzip",
  });
  expect(brAccepted.status).toBe(200);
  expect(brAccepted.headers["content-encoding"]).toBe("br");
  expect(brAccepted.body.toString()).toBe("pretend-brotli");

  // Abrupt upstream socket close mid-passthrough is owned by pipeline without crashing process.
  await expect(
    rawGet(owner, "/assets/abrupt.png", { "accept-encoding": "identity" }),
  ).rejects.toMatchObject({ code: "ECONNRESET" });
});

test("a browser that goes away stops the live bundle stream at Metro", async () => {
  const hasZstd = typeof Reflect.get(zlib, "createZstdCompress") === "function";
  const expectedEncoding = hasZstd ? "zstd" : "gzip";
  let metroClosed: () => void = () => {};
  const closed = new Promise<void>((resolve) => (metroClosed = resolve));
  const metro = await listen((_req, res) => {
    res.writeHead(200, { "content-type": "application/javascript" });
    const timer = setInterval(() => res.write("x".repeat(64 * 1024)), 5);
    res.on("close", () => {
      clearInterval(timer);
      metroClosed();
    });
  });
  const owner = await app(metro, true);
  const req = http.request({
    host: "127.0.0.1",
    port: owner,
    path: "/node_modules/entry.bundle?platform=web",
    headers: { "accept-encoding": hasZstd ? "zstd, gzip" : "gzip" },
  });
  req.on("error", () => {});
  req.on("response", (res) => {
    expect(res.headers["content-encoding"]).toBe(expectedEncoding);
    res.once("data", () => req.destroy());
  });
  req.end();
  await closed;
});

test("every non-dev fallback indicator explains why it fell back and how to get Live dev back", () => {
  for (const state of ["locked", "safe", "slow", "starting", "down", "local"] as const) {
    const html = liveDevIndicatorHtml(
      state,
      state === "down" ? "Metro exited with code 1." : null,
      state === "local" ? { httpsOrigin: "https://lab.example.com" } : undefined,
    );
    expect(html).toContain(`<details id="vorteo-live-dev-marker" data-state="${state}">`);
    expect(html).toContain("Non-dev fallback:");
    expect(html).toContain("How to get Live dev back:");
    if (state === "down") expect(html).toContain("Metro exited with code 1.");
    if (state === "local") expect(html).toContain('href="https://lab.example.com"');
  }
});
