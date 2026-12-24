import { mkdir, mkdtemp, symlink, writeFile, rm } from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { once } from "node:events";
import express from "express";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import pino from "pino";
import { ExecutionInstallationSchema } from "@getpaseo/protocol/execution-installation";
import zlib, { brotliCompressSync, brotliDecompressSync, gzipSync, gunzipSync } from "node:zlib";

import {
  createWebUiMiddleware,
  isEncodingAcceptable,
  prepareWebUiHtml,
  type ServedInstallation,
  zstdCodec,
} from "./web-ui.js";

const logger = pino({ level: "silent" });

const installationFixture: ServedInstallation = ExecutionInstallationSchema.parse({
  version: 1,
  installationId: "00000000-0000-4000-8000-000000000001",
  name: "Fixture",
  origin: "https://fixture.invalid",
  environments: [
    { kind: "host", serverId: "fixture-host", endpoint: "fixture.invalid/host", useTls: true },
  ],
});

/** Node 24 decodes zstd; the declared Node types predate it. */
function zstdDecompressSync(input: Buffer): Buffer {
  const decode: unknown = Reflect.get(zlib, "zstdDecompressSync");
  if (typeof decode !== "function") throw new Error("This Node has no zstd decoder");
  const output: unknown = Reflect.apply(decode, zlib, [input]);
  if (!Buffer.isBuffer(output)) throw new Error("zstd did not return bytes");
  return output;
}

function decodeAs(encoding: string, body: Buffer): Buffer {
  if (encoding === "zstd") return zstdDecompressSync(body);
  if (encoding === "br") return brotliDecompressSync(body);
  if (encoding === "gzip") return gunzipSync(body);
  return body;
}

interface ResponseSnapshot {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  body: string;
  rawBody: Buffer;
}

async function readResponseBody(res: http.IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  res.on("data", (chunk: Buffer) => {
    chunks.push(chunk);
  });
  await once(res, "end");
  return Buffer.concat(chunks);
}

async function request(
  app: express.Application,
  method: string,
  requestPath: string,
  headers: Record<string, string> = {},
): Promise<ResponseSnapshot> {
  const server = http.createServer(app);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");

  const address = server.address();
  if (!address || typeof address === "string") {
    server.close();
    throw new Error("Server did not bind to a TCP port");
  }

  try {
    const res = await new Promise<http.IncomingMessage>((resolve, reject) => {
      const req = http.request(
        {
          hostname: "127.0.0.1",
          port: address.port,
          path: requestPath,
          method,
          headers: { host: `localhost:${address.port}`, ...headers },
        },
        resolve,
      );
      req.on("error", reject);
      req.end();
    });

    const body = await readResponseBody(res);
    return {
      status: res.statusCode ?? 0,
      headers: res.headers,
      body: body.toString("utf8"),
      rawBody: body,
    };
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

function createApp(options: {
  enabled: boolean;
  distDir: string | null;
  publicDir?: string;
  vary?: string;
  installation?: () => ServedInstallation;
}): express.Application {
  const app = express();
  if (options.vary) {
    app.use((_req, res, next) => {
      res.setHeader("Vary", options.vary!);
      next();
    });
  }
  app.use(
    createWebUiMiddleware({
      enabled: options.enabled,
      distDir: options.distDir,
      label: "test-label",
      logger,
      installation: options.installation,
    }),
  );
  app.get("/api/health", (_req, res) => res.json({ ok: true }));
  app.get("/mcp/agents", (_req, res) => res.json({ mcp: true }));
  if (options.publicDir) {
    app.use("/public", express.static(options.publicDir));
  }
  return app;
}

describe("daemon web UI route module", () => {
  let tempRoot: string;
  let distDir: string;
  let publicDir: string;

  beforeEach(async () => {
    tempRoot = await mkdtemp(path.join(os.tmpdir(), "paseo-web-ui-"));
    distDir = path.join(tempRoot, "dist");
    publicDir = path.join(tempRoot, "public");
    await mkdir(path.join(distDir, "_expo", "static", "js", "web"), { recursive: true });
    await mkdir(publicDir, { recursive: true });

    await writeFile(
      path.join(distDir, "index.html"),
      "<!DOCTYPE html><html><head></head><body>app</body></html>",
    );
    await writeFile(
      path.join(distDir, "_expo", "static", "js", "web", "index-abc123def4567890.js"),
      "console.log('uncompressed');",
    );
    await writeFile(
      path.join(distDir, "_expo", "static", "js", "web", "index-abc123def4567890.js.br"),
      brotliCompressSync("console.log('uncompressed');"),
    );
    await writeFile(
      path.join(distDir, "_expo", "static", "js", "web", "index-abc123def4567890.js.gz"),
      gzipSync("console.log('uncompressed');"),
    );
    if (zstdCodec) {
      await writeFile(
        path.join(distDir, "_expo", "static", "js", "web", "index-abc123def4567890.js.zst"),
        await zstdCodec.compress(Buffer.from("console.log('uncompressed');"), 19),
      );
    }
    // Sealed HTML sidecars do not contain this request's public connection hint.
    await writeFile(path.join(distDir, "index.html.br"), brotliCompressSync("stale sealed HTML"));
    await writeFile(path.join(distDir, "index.html.gz"), gzipSync("stale sealed HTML"));
    await writeFile(path.join(distDir, "styles.css"), "body { color: red; }");
    await writeFile(path.join(publicDir, "asset.txt"), "public asset");
  });

  afterEach(async () => {
    await rm(tempRoot, { recursive: true, force: true });
  });

  test.each(zstdCodec ? ["zstd", "br", "gzip"] : ["br", "gzip"])(
    "serves final injected HTML with negotiated %s bytes and no-store caching",
    async (encoding) => {
      const app = createApp({ enabled: true, distDir, publicDir });
      const res = await request(app, "GET", "/", { "accept-encoding": encoding });
      const decoded = decodeAs(encoding, res.rawBody);
      expect(res.status).toBe(200);
      expect(res.headers["content-encoding"]).toBe(encoding);
      expect(res.headers.vary).toBe("Accept-Encoding");
      expect(res.headers["content-type"]).toBe("text/html; charset=utf-8");
      expect(Number(res.headers["content-length"])).toBe(res.rawBody.length);
      expect(res.headers["cache-control"]).toBe(
        "no-store, no-cache, must-revalidate, proxy-revalidate",
      );
      expect(decoded.toString()).toContain('"listen":"localhost:');
      expect(decoded.toString()).toContain("window.__PASEO_INITIAL_DAEMON_CONNECTION__");
      expect(decoded.toString()).toContain("<body>app</body>");
    },
  );

  test("static negotiation respects q=0 and retains immutable caching", async () => {
    const app = createApp({ enabled: true, distDir, publicDir });
    const res = await request(app, "GET", "/_expo/static/js/web/index-abc123def4567890.js", {
      "accept-encoding": "br;q=0, gzip;q=1",
    });
    expect(res.status).toBe(200);
    expect(res.headers["content-encoding"]).toBe("gzip");
    expect(res.headers.vary).toBe("Accept-Encoding");
    expect(res.headers["cache-control"]).toBe("public, max-age=31536000, immutable");
    expect(gunzipSync(res.rawBody).toString()).toBe("console.log('uncompressed');");
  });

  test.each(zstdCodec ? ["zstd", "br", "gzip", "identity"] : ["br", "gzip", "identity"])(
    "HEAD matches the %s GET representation headers without a body",
    async (encoding) => {
      const app = createApp({ enabled: true, distDir });
      // Keep injected bytes identical despite the request helper's ephemeral ports.
      const headers = { host: "fixture.invalid", "accept-encoding": encoding };
      const get = await request(app, "GET", "/", headers);
      const head = await request(app, "HEAD", "/", headers);
      expect(get.status).toBe(200);
      expect(head.status).toBe(get.status);
      const expectedEncoding = encoding === "identity" ? undefined : encoding;
      expect(get.headers["content-encoding"]).toBe(expectedEncoding);
      expect(head.headers["content-encoding"]).toBe(get.headers["content-encoding"]);
      expect(head.headers["content-length"]).toBe(String(get.rawBody.length));
      expect(head.headers["content-length"]).toBe(get.headers["content-length"]);
      expect(head.headers["content-type"]).toBe(get.headers["content-type"]);
      expect(head.headers["cache-control"]).toBe(get.headers["cache-control"]);
      expect(head.headers.vary).toBe(get.headers.vary);
      expect(head.rawBody.length).toBe(0);
    },
  );

  test.each(["GET", "HEAD"])(
    "%s refuses excluded HTML representations without a body",
    async (method) => {
      const app = createApp({ enabled: true, distDir });
      const res = await request(app, method, "/", {
        "accept-encoding": "identity;q=0, br;q=0, gzip;q=0",
      });
      expect(res.status).toBe(406);
      expect(res.headers["content-encoding"]).toBeUndefined();
      expect(res.headers["content-length"]).toBe("0");
      expect(res.headers.vary).toBe("Accept-Encoding");
      expect(res.rawBody.length).toBe(0);
    },
  );

  test.each(["Origin", "*"])(
    "preserves existing Vary %s for all HTML negotiation outcomes",
    async (vary) => {
      const app = createApp({ enabled: true, distDir, vary });
      for (const encoding of ["identity", "gzip", "*;q=0"]) {
        const res = await request(app, "GET", "/", { "accept-encoding": encoding });
        const expectedVary = vary === "*" ? "*" : "Origin, Accept-Encoding";
        expect(res.headers.vary).toBe(expectedVary);
        expect(res.status).toBe(encoding === "*;q=0" ? 406 : 200);
      }
    },
  );

  test("falls back to an available gzip sidecar when preferred zstd and Brotli are absent", async () => {
    const payload = "console.log('gzip-only');";
    await writeFile(path.join(distDir, "gzip-only.js"), payload);
    await writeFile(path.join(distDir, "gzip-only.js.gz"), gzipSync(payload));
    const app = createApp({ enabled: true, distDir });
    const res = await request(app, "GET", "/gzip-only.js", {
      "accept-encoding": "zstd, br, gzip;q=0.5, identity;q=0",
    });
    expect(res.status).toBe(200);
    expect(res.headers["content-encoding"]).toBe("gzip");
    expect(gunzipSync(res.rawBody).toString()).toBe(payload);
    expect(res.headers.vary).toBe("Accept-Encoding");
    expect(res.headers["cache-control"]).toBe("no-cache");
    // A file revalidated on every use answers 304 for the copy the browser already holds,
    // and sends the bytes again once the file is replaced.
    const validator = res.headers.etag;
    expect(typeof validator).toBe("string");
    const headers = { "accept-encoding": "gzip", "if-none-match": String(validator) };
    const unchanged = await request(app, "GET", "/gzip-only.js", headers);
    expect(unchanged.status).toBe(304);
    expect(unchanged.rawBody.length).toBe(0);
    const replaced = "console.log('gzip-only, published again');";
    await writeFile(path.join(distDir, "gzip-only.js.gz"), gzipSync(replaced));
    const changed = await request(app, "GET", "/gzip-only.js", headers);
    expect(changed.status).toBe(200);
    expect(gunzipSync(changed.rawBody).toString()).toBe(replaced);
  });

  test.each(["GET", "HEAD"])(
    "%s refuses static identity when no acceptable sidecar exists",
    async (method) => {
      const app = createApp({ enabled: true, distDir });
      const res = await request(app, method, "/styles.css", {
        "accept-encoding": "br, gzip, identity;q=0",
      });
      expect(res.status).toBe(406);
      expect(res.headers["content-encoding"]).toBeUndefined();
      expect(res.headers.vary).toBe("Accept-Encoding");
      expect(res.rawBody.length).toBe(0);
    },
  );

  test.each([
    ["gzip, deflate, br, zstd", zstdCodec ? "zstd" : "br"],
    ["zstd;q=0.5, br;q=0.8, gzip;q=0.4, identity;q=0.1", "br"],
    ["zstd;q=0.5, br;q=0.8, gzip", "gzip"],
    ["zstd;q=0, br;q=0, gzip", "gzip"],
    ["br;q=0.3, gzip;q=0.8, identity;q=0.1", "gzip"],
    ["br;q=0.8, gzip;q=0.3, identity;q=0.1", "br"],
    ["br;q=0.3, gzip;q=0.8, identity;q=1", "identity"],
  ])(
    "selects the highest-quality available static representation for %s",
    async (acceptEncoding, encoding) => {
      const app = createApp({ enabled: true, distDir });
      const res = await request(app, "GET", "/_expo/static/js/web/index-abc123def4567890.js", {
        "accept-encoding": acceptEncoding,
      });
      expect(res.status).toBe(200);
      const expectedEncoding = encoding === "identity" ? undefined : encoding;
      expect(res.headers["content-encoding"]).toBe(expectedEncoding);
      expect(decodeAs(encoding, res.rawBody).toString()).toBe("console.log('uncompressed');");
      expect(res.headers.vary).toBe("Accept-Encoding");
      expect(res.headers["cache-control"]).toBe("public, max-age=31536000, immutable");
    },
  );

  test("a cached page template follows file changes and never carries one request's hints into another", async () => {
    const indexPath = path.join(distDir, "index.html");
    await writeFile(
      indexPath,
      "<!DOCTYPE html><html><head><title>Vorteo</title></head><body>app</body></html>",
    );
    let name = "First lab";
    const app = createApp({
      enabled: true,
      distDir,
      installation: () => ({ ...installationFixture, name }),
    });
    const first = await request(app, "GET", "/", { host: "first.invalid" });
    name = "Second lab";
    const second = await request(app, "GET", "/", { host: "second.invalid" });
    expect(first.body).toContain("<title>First lab</title>");
    expect(first.body).toContain("<body>app</body>");
    expect(second.body).toContain("<title>Second lab</title>");
    expect(second.body).not.toContain("First lab");
    expect(second.body.match(/__VORTEO_EXECUTION_INSTALLATION__/g)).toHaveLength(1);

    // A publication swaps the file; the next request serves it without a restart.
    await writeFile(
      indexPath,
      "<html><head><title>x</title></head><body>new release</body></html>",
    );
    const swapped = await request(app, "GET", "/", { host: "first.invalid" });
    expect(swapped.body).toContain("new release");
    expect(swapped.body).not.toContain("<body>app</body>");
    await rm(indexPath);
    expect((await request(app, "GET", "/")).status).toBe(404);
    await writeFile(indexPath, "<html><head></head><body>restored</body></html>");
    expect((await request(app, "GET", "/")).body).toContain("restored");
  });

  test("cached page template follows same-size release symlink swaps and rollback to retained inode", async () => {
    const releaseA = path.join(distDir, "release-a.html");
    const releaseB = path.join(distDir, "release-b.html");
    const bodyA = "<html><head></head><body>release-AAA</body></html>";
    const bodyB = "<html><head></head><body>release-BBB</body></html>";
    expect(bodyA.length).toBe(bodyB.length);
    await writeFile(releaseA, bodyA);
    await writeFile(releaseB, bodyB);
    const indexPath = path.join(distDir, "index.html");
    await rm(indexPath);
    await symlink(releaseA, indexPath);

    const app = createApp({ enabled: true, distDir });
    expect((await request(app, "GET", "/")).body).toContain("release-AAA");

    await rm(indexPath);
    await symlink(releaseB, indexPath);
    expect((await request(app, "GET", "/")).body).toContain("release-BBB");

    // Rollback restores the original retained inode for release A.
    await rm(indexPath);
    await symlink(releaseA, indexPath);
    expect((await request(app, "GET", "/")).body).toContain("release-AAA");
  });

  test("HTML preparation falls back cleanly to Brotli and gzip when runtime lacks zstd", async () => {
    const baseReq = { headers: { host: "example.invalid" }, protocol: "https" } as const;
    const html = "<html><head></head><body>fallback</body></html>";
    const brRes = await prepareWebUiHtml({
      html,
      req: { ...baseReq, headers: { ...baseReq.headers, "accept-encoding": "zstd, br, gzip" } },
      label: "lab",
      zstd: null,
    });
    expect(brRes.status).toBe(200);
    expect(brRes.contentEncoding).toBe("br");
    expect(brotliDecompressSync(brRes.body).toString()).toContain("fallback");

    const gzRes = await prepareWebUiHtml({
      html,
      req: { ...baseReq, headers: { ...baseReq.headers, "accept-encoding": "zstd, gzip" } },
      label: "lab",
      zstd: null,
    });
    expect(gzRes.status).toBe(200);
    expect(gzRes.contentEncoding).toBe("gzip");
    expect(gunzipSync(gzRes.body).toString()).toContain("fallback");
  });

  test("returns 404 when web UI is disabled", async () => {
    const app = createApp({ enabled: false, distDir, publicDir });

    const res = await request(app, "GET", "/");

    expect(res.status).toBe(404);
    expect(res.body).toBe("");
  });

  test("returns 404 when dist directory is missing", async () => {
    const app = createApp({ enabled: true, distDir: path.join(tempRoot, "missing"), publicDir });

    const res = await request(app, "GET", "/");

    expect(res.status).toBe(404);
  });

  test("serves index.html with injected initial connection hint", async () => {
    const app = createApp({ enabled: true, distDir, publicDir });

    const res = await request(app, "GET", "/");

    expect(res.status).toBe(200);
    expect(res.headers["content-type"]).toBe("text/html; charset=utf-8");
    expect(res.body).toContain("window.__PASEO_INITIAL_DAEMON_CONNECTION__");
    expect(res.body).toContain('"listen":"localhost:');
    expect(res.body).toContain('"useTls":false');
    expect(res.body).toContain('"label":"test-label"');
  });

  test("injects hint before closing head tag", async () => {
    const app = createApp({ enabled: true, distDir, publicDir });

    const res = await request(app, "GET", "/index.html");

    expect(res.body).toMatch(/window\.__PASEO_INITIAL_DAEMON_CONNECTION__.*<\/head>/);
  });

  test("escapes the injected host hint for inline script safety", async () => {
    const app = createApp({ enabled: true, distDir, publicDir });

    const res = await request(app, "GET", "/", {
      host: "evil.test</script><script>alert(1)</script>",
    });

    expect(res.status).toBe(200);
    expect(res.body).toContain("evil.test\\u003C/script\\u003E");
    expect(res.body).not.toContain("evil.test</script>");
  });

  test("falls back to index.html for SPA deep links", async () => {
    const app = createApp({ enabled: true, distDir, publicDir });

    const res = await request(app, "GET", "/h/some-server-id/agent/123");

    expect(res.status).toBe(200);
    expect(res.body).toContain("window.__PASEO_INITIAL_DAEMON_CONNECTION__");
    expect(res.body).toContain("app");
  });

  test.each([
    "/.well-known/oauth-protected-resource",
    "/.well-known/oauth-protected-resource/mcp/agents",
    "/.well-known/oauth-authorization-server",
    "/.well-known/openid-configuration",
  ])("returns a JSON 404 instead of the SPA for missing %s", async (requestPath) => {
    const app = createApp({ enabled: true, distDir, publicDir });

    const res = await request(app, "GET", requestPath);

    expect(res.status).toBe(404);
    expect(res.headers["content-type"]).toBe("application/json; charset=utf-8");
    expect(JSON.parse(res.body)).toEqual({ error: "Not found" });
  });

  test("serves well-known files that exist in the dist directory", async () => {
    await mkdir(path.join(distDir, ".well-known"), { recursive: true });
    await writeFile(path.join(distDir, ".well-known", "security.json"), '{"ok":true}');
    const app = createApp({ enabled: true, distDir, publicDir });

    const res = await request(app, "GET", "/.well-known/security.json");

    expect(res.status).toBe(200);
    expect(res.headers["content-type"]).toBe("application/json; charset=utf-8");
    expect(res.body).toBe('{"ok":true}');
  });

  test("serves static assets", async () => {
    const app = createApp({ enabled: true, distDir, publicDir });

    const res = await request(app, "GET", "/styles.css");

    expect(res.status).toBe(200);
    expect(res.headers["content-type"]).toBe("text/css; charset=utf-8");
    expect(res.body).toBe("body { color: red; }");
  });

  test("selects brotli precompressed asset when accepted", async () => {
    const app = createApp({ enabled: true, distDir, publicDir });

    const res = await request(app, "GET", "/_expo/static/js/web/index-abc123def4567890.js", {
      "accept-encoding": "br, gzip",
    });

    expect(res.status).toBe(200);
    expect(res.headers["content-encoding"]).toBe("br");
    expect(res.headers["vary"]).toBe("Accept-Encoding");
    expect(brotliDecompressSync(res.rawBody).toString()).toBe("console.log('uncompressed');");
  });

  test("selects gzip precompressed asset when brotli is not accepted", async () => {
    const app = createApp({ enabled: true, distDir, publicDir });

    const res = await request(app, "GET", "/_expo/static/js/web/index-abc123def4567890.js", {
      "accept-encoding": "gzip",
    });

    expect(res.status).toBe(200);
    expect(res.headers["content-encoding"]).toBe("gzip");
    expect(gunzipSync(res.rawBody).toString()).toBe("console.log('uncompressed');");
  });

  test("falls back to uncompressed asset when no encoding is accepted", async () => {
    const app = createApp({ enabled: true, distDir, publicDir });

    const res = await request(app, "GET", "/_expo/static/js/web/index-abc123def4567890.js");

    expect(res.status).toBe(200);
    expect(res.headers["content-encoding"]).toBeUndefined();
    expect(res.body).toBe("console.log('uncompressed');");
  });

  test("does not catch /api/* paths", async () => {
    const app = createApp({ enabled: true, distDir, publicDir });

    const res = await request(app, "GET", "/api/health");

    expect(res.status).toBe(200);
    expect(res.body).toBe('{"ok":true}');
  });

  test("does not catch /mcp/* paths", async () => {
    const app = createApp({ enabled: true, distDir, publicDir });

    const res = await request(app, "GET", "/mcp/agents");

    expect(res.status).toBe(200);
    expect(res.body).toBe('{"mcp":true}');
  });

  test("does not catch /public/* paths", async () => {
    const app = createApp({ enabled: true, distDir, publicDir });

    const res = await request(app, "GET", "/public/asset.txt");

    expect(res.status).toBe(200);
    expect(res.body).toBe("public asset");
  });

  test("sets no-cache headers for index.html", async () => {
    const app = createApp({ enabled: true, distDir, publicDir });

    const res = await request(app, "GET", "/");

    expect(res.headers["cache-control"]).toBe(
      "no-store, no-cache, must-revalidate, proxy-revalidate",
    );
  });

  test("sets immutable caching for hashed assets", async () => {
    const app = createApp({ enabled: true, distDir, publicDir });

    const res = await request(app, "GET", "/_expo/static/js/web/index-abc123def4567890.js");

    expect(res.headers["cache-control"]).toBe("public, max-age=31536000, immutable");
  });

  test("sets no-cache for unhashed static assets", async () => {
    const app = createApp({ enabled: true, distDir, publicDir });

    const res = await request(app, "GET", "/styles.css");

    expect(res.headers["cache-control"]).toBe("no-cache");
  });

  test("only handles GET and HEAD requests", async () => {
    const app = createApp({ enabled: true, distDir, publicDir });
    app.post("/", (_req, res) => res.json({ posted: true }));

    const res = await request(app, "POST", "/");

    expect(res.status).toBe(200);
    expect(res.body).toBe('{"posted":true}');
  });

  test("responds to HEAD without a body", async () => {
    const app = createApp({ enabled: true, distDir, publicDir });

    const res = await request(app, "HEAD", "/");

    expect(res.status).toBe(200);
    expect(res.body).toBe("");
  });

  test("injects retiredEnvironmentId as its own global outside the strict installation descriptor", async () => {
    const app = createApp({
      enabled: true,
      distDir,
      installation: () => ({ ...installationFixture, retiredEnvironmentId: "srv_retired_dev" }),
    });

    const res = await request(app, "GET", "/");

    expect(res.status).toBe(200);
    expect(res.body).toContain(
      `window.__VORTEO_RETIRED_ENVIRONMENT_ID__=${JSON.stringify("srv_retired_dev")}`,
    );
    const descriptor = /window\.__VORTEO_EXECUTION_INSTALLATION__=(\{.*?\});/.exec(res.body)?.[1];
    expect(ExecutionInstallationSchema.parse(JSON.parse(descriptor ?? "null"))).not.toHaveProperty(
      "retiredEnvironmentId",
    );
  });

  test("distinguishes absent Accept-Encoding from an empty field per RFC 9110 §12.5.3", () => {
    expect(isEncodingAcceptable(undefined, "gzip")).toBe(true);
    expect(isEncodingAcceptable(undefined, undefined)).toBe(true);
    expect(isEncodingAcceptable("", "gzip")).toBe(false);
    expect(isEncodingAcceptable("   ", "br")).toBe(false);
    expect(isEncodingAcceptable("", undefined)).toBe(true);
    expect(isEncodingAcceptable("", "identity")).toBe(true);
  });
});
