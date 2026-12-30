import { readFileSync } from "node:fs";
import { createServer, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { chromium, type Page } from "@playwright/test";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { WEB_PUSH_WORKER_URL } from "./browser";

/**
 * Drives the real published service worker in Chromium against a local HTTP server that
 * reproduces the coordinator's static-release, Accept-header gating (`wantsPage`), 302
 * interface redirects (`?interface=safe`, `?interface=live`, `/moved`), on-demand lazy
 * script chunks, and Live Dev responses from docs/development.md ("App web deploys").
 */
function loadLazyChunkOnPage(page: Page, suffix: string): Promise<string> {
  return page.evaluate((chunkSuffix) => {
    const w = window as unknown as { v?: string; lazy?: string };
    w.lazy = undefined;
    const currentVersion = w.v;
    return new Promise<string>((resolveLoad) => {
      const script = document.createElement("script");
      script.src = `/_expo/static/js/web/${currentVersion}${chunkSuffix}.js`;
      script.addEventListener("load", () => resolveLoad(w.lazy ?? "NOT LOADED"), { once: true });
      script.addEventListener("error", () => resolveLoad("NOT LOADED"), { once: true });
      document.head.append(script);
    });
  }, suffix);
}

function fetchTypes(page: Page, paths: string[]) {
  return page.evaluate(async (urls) => {
    return Promise.all(
      urls.map(async (url) => {
        // Bypass Chromium's own immutable HTTP cache to isolate Cache Storage.
        const response = await fetch(url, { cache: "reload" }).catch(() => null);
        return response?.headers.get("content-type") ?? null;
      }),
    );
  }, paths);
}

function cachedResources(page: Page, paths: string[]) {
  return page.evaluate(
    async (urls) => Promise.all(urls.map(async (url) => Boolean(await caches.match(url)))),
    paths,
  );
}

function cachedImages(page: Page) {
  return page.evaluate(async () => {
    const cache = await caches.open("vorteo-media-v1");
    return (await cache.keys()).map((key) => new URL(key.url).pathname);
  });
}

describe("app-shell service worker upgrade safety", () => {
  const rawWorkerSource = readFileSync(
    join(__dirname, "../../public", WEB_PUSH_WORKER_URL),
    "utf8",
  );
  // Only disable the localhost bypass in the test copy so Chromium can register the worker
  // on http://localhost:<port> (a secure context) and exercise the production fetch paths.
  const testableWorkerSource = rawWorkerSource.replace(
    /function isLocalDevHostname\(hostname\) \{[\s\S]*?\n\}/,
    "function isLocalDevHostname() {\n  return false;\n}",
  );

  let server: Server;
  let origin: string;
  const initialState = {
    version: "v1",
    liveDev: false,
    liveDevViaMeta: false,
    availableScripts: new Set<string>(["v1"]),
    includeStyle: false,
    serveWorkerUnmodified: false,
    redirectRoot: false,
  };
  let state = { ...initialState };
  const resources = new Map<string, string>();

  async function registerWorker(page: Page) {
    await page.goto(origin);
    await page.evaluate(async (workerUrl) => {
      await navigator.serviceWorker.register(workerUrl, { scope: "/" });
      await navigator.serviceWorker.ready;
    }, WEB_PUSH_WORKER_URL);
    await page.waitForFunction(() => navigator.serviceWorker.controller?.state === "activated");
  }

  function renderHtml(options: { wantsHtml: boolean; safeCookie: boolean }): string {
    // Mirrors live-dev/proxy.ts `wantsPage`: only requests with `Accept: text/html` receive
    // Live Dev or Live Dev safe-mode indicator HTML; non-HTML requests fall through to static.
    if (state.liveDev && options.wantsHtml && !options.safeCookie) {
      return state.liveDevViaMeta
        ? `<!doctype html><html><head><meta name="vorteo-live-revision" content="deadbeef1234"></head><body><div id="root"></div><script>window.v="LIVE DEV"</script></body></html>`
        : `<!doctype html><html><body><div id="root"></div><details id="vorteo-live-dev-marker" data-state="live"></details><script>window.v="LIVE DEV"</script></body></html>`;
    }
    const safeMarker =
      state.liveDev && options.wantsHtml && options.safeCookie
        ? `<details id="vorteo-live-dev-marker" data-state="safe"></details>`
        : "";
    const styleTag = state.includeStyle
      ? `<link rel="stylesheet" href="/_expo/static/css/${state.version}.css">`
      : "";
    return `<!doctype html><html><head>${styleTag}</head><body><div id="root"></div>${safeMarker}<script src="/_expo/static/js/web/${state.version}.js" defer></script></body></html>`;
  }

  function serveResource(url: URL, res: ServerResponse, method?: string) {
    if (method === "POST" && url.pathname === "/auth/sign-out") {
      res.writeHead(204).end();
      return true;
    }
    if (url.pathname === "/moved" || (url.pathname === "/" && state.redirectRoot)) {
      res.writeHead(302, { location: "/settings" }).end();
      return true;
    }
    const errorStatus = url.pathname.match(
      /^\/_expo\/static\/js\/web\/v\d+-(404|502|503|504)\.js$/,
    )?.[1];
    if (errorStatus) {
      res.writeHead(Number(errorStatus), { "content-type": "text/html" }).end("Unavailable");
      return true;
    }
    const resourceType = resources.get(url.pathname + url.search);
    if (!resourceType) return false;
    const immutable = /^\/api\/previews\/(question-media|thumb)\//.test(url.pathname);
    res
      .writeHead(200, {
        "content-type": resourceType,
        "cache-control": immutable ? "private, max-age=31536000, immutable" : "no-cache",
      })
      .end("fixture");
    return true;
  }

  beforeAll(async () => {
    expect(testableWorkerSource).not.toBe(rawWorkerSource);
    server = createServer((req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      const wantsHtml = (req.headers.accept ?? "").includes("text/html");
      const cookieHeader = req.headers.cookie ?? "";
      const safeCookie = cookieHeader.includes("vorteo_interface=safe");

      if (url.pathname === WEB_PUSH_WORKER_URL) {
        res
          .writeHead(200, { "content-type": "application/javascript" })
          .end(state.serveWorkerUnmodified ? rawWorkerSource : testableWorkerSource);
        return;
      }

      if (serveResource(url, res, req.method)) return;

      const interfaceChoice = url.searchParams.get("interface");
      if (interfaceChoice === "safe" || interfaceChoice === "live") {
        const cookieValue =
          interfaceChoice === "safe"
            ? "vorteo_interface=safe; Path=/"
            : "vorteo_interface=live; Path=/; Max-Age=0";
        res.writeHead(302, { location: "/", "set-cookie": cookieValue }).end();
        return;
      }

      const jsMatch = url.pathname.match(/^\/_expo\/static\/js\/web\/(v\d+)(-[a-z0-9-]+)?\.js$/);
      if (jsMatch && state.availableScripts.has(jsMatch[1])) {
        const suffix = jsMatch[2];
        const body = suffix ? `window.lazy="${jsMatch[1]}${suffix}";` : `window.v="${jsMatch[1]}";`;
        res.writeHead(200, { "content-type": "application/javascript; charset=utf-8" }).end(body);
        return;
      }

      const cssMatch = url.pathname.match(/^\/_expo\/static\/css\/(v\d+)\.css$/);
      if (cssMatch && state.availableScripts.has(cssMatch[1])) {
        res
          .writeHead(200, { "content-type": "text/css; charset=utf-8" })
          .end(`body { --v: "${cssMatch[1]}"; }`);
        return;
      }

      if (url.pathname !== "/" && !jsMatch && !cssMatch && !wantsHtml) {
        res.writeHead(404, { "content-type": "text/plain" }).end("not found");
        return;
      }

      // Mirrors the coordinator's SPA fallback: unknown paths (including removed static
      // scripts from older Host releases) return 200 text/html.
      res
        .writeHead(200, {
          "content-type": "text/html; charset=utf-8",
          "cache-control": "no-store",
        })
        .end(renderHtml({ wantsHtml, safeCookie }));
    });
    await new Promise<void>((resolveListen) => {
      server.listen(0, "127.0.0.1", resolveListen);
    });
    const address = server.address() as AddressInfo;
    origin = `http://localhost:${address.port}`;
  });

  afterAll(async () => {
    await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
  });

  test("the second open runs offline after activation on the first visit", async () => {
    state = { ...initialState, includeStyle: true };
    const browser = await chromium.launch();
    try {
      const context = await browser.newContext();
      const first = await context.newPage();
      await registerWorker(first);
      await first.close();
      await context.setOffline(true);
      const second = await context.newPage();
      const response = await second.goto(origin);
      expect(response?.fromServiceWorker()).toBe(true);
      expect(await second.evaluate(() => Reflect.get(window, "v"))).toBe("v1");
      expect(await second.evaluate(() => document.styleSheets.length)).toBe(1);
    } finally {
      await browser.close();
    }
  });

  test("transient HTML gateway errors retain the page and a missing script recovers once", async () => {
    state = { ...initialState };
    const browser = await chromium.launch();
    try {
      const page = await browser.newPage();
      await registerWorker(page);
      let navigations = 0;
      page.on("framenavigated", () => navigations++);
      for (const status of [502, 503, 504]) {
        const response = page.waitForResponse((res) => res.url().endsWith(`-${status}.js`));
        expect(await loadLazyChunkOnPage(page, `-${status}`)).toBe("NOT LOADED");
        expect((await response).status()).toBe(status);
      }
      await page.context().setOffline(true);
      expect(await loadLazyChunkOnPage(page, "-offline")).toBe("NOT LOADED");
      await page.context().setOffline(false);
      expect(navigations).toBe(0);
      state.version = "v2";
      state.availableScripts = new Set(["v2"]);
      const recovered = page.waitForNavigation({ waitUntil: "load", timeout: 8_000 });
      void loadLazyChunkOnPage(page, "-404");
      await recovered;
      expect(await page.evaluate(() => Reflect.get(window, "v"))).toBe("v2");
      expect(await loadLazyChunkOnPage(page, "-404")).toBe("NOT LOADED");
      expect(await loadLazyChunkOnPage(page, "-lazy")).toBe("v2-lazy");
      expect(navigations).toBe(1);
    } finally {
      await browser.close();
    }
  });

  test("only matching public assets and frozen images survive offline", async () => {
    state = { ...initialState };
    const css = "/appearance-fonts/vorton-fonts-6e84901.css";
    const id = "fixture_media_123456";
    const valid = [
      [css, "text/css; charset=utf-8"],
      ["/appearance-fonts/fonts/barlow-1020c1bc.woff2", "font/woff2"],
      ["/manifest-vorteo-815c90d1cfc4.json", "application/json"],
      ["/vorteo-favicon-fa002b83cde0.png", "image/png"],
      ["/vorteo-apple-touch-1024-fa002b83cde0.png", "image/png"],
      ["/vorteo-pinned-tab-fa002b83cde0.svg", "image/svg+xml"],
      [`/api/previews/question-media/${id}`, "image/jpeg"],
      [`/api/previews/thumb/${id}`, "image/webp"],
      [`/api/previews/snap/${id}/plot.gif`, "image/gif"],
    ];
    const bypass = [
      [`${css}?startup-required`, "text/css"],
      ["/appearance-fonts/fonts/barlow-a656f3a2.woff2", "text/html"],
      ["/appearance-fonts/vorton-fonts-123abcd.css", "text/html"],
      ["/manifest-vorteo-111111111111.json", "text/html"],
      ["/vorteo-favicon-111111111111.png", "image/jpeg"],
      [`/api/previews/question-media/${id}2`, "text/html"],
      [`/api/previews/thumb/${id}2`, "application/json"],
      ["/api/previews/review/context", "image/png"],
    ];
    const all = [...valid, ...bypass];
    for (const [path, mime] of all) resources.set(path, mime);
    const browser = await chromium.launch();
    try {
      const page = await browser.newPage();
      await registerWorker(page);
      const paths = all.map(([path]) => path);
      expect(await fetchTypes(page, paths)).toEqual(all.map(([, mime]) => mime));
      await expect
        .poll(() => cachedResources(page, paths))
        .toEqual([...valid.map(() => true), ...bypass.map(() => false)]);
      await page.context().setOffline(true);
      expect(await fetchTypes(page, paths)).toEqual([
        ...valid.map(([, mime]) => mime),
        ...bypass.map(() => null),
      ]);
    } finally {
      resources.clear();
      await browser.close();
    }
  });

  test("pruning keeps recently viewed images within the 80 entry bound", async () => {
    state = { ...initialState };
    const paths = Array.from({ length: 81 }, (_, i) => `/api/previews/thumb/fixture_version_${i}`);
    for (const path of paths) resources.set(path, "image/png");
    const browser = await chromium.launch();
    try {
      const page = await browser.newPage();
      await registerWorker(page);
      const cachedPaths = () => cachedImages(page);
      await page.evaluate(
        async (initial) => {
          for (const path of initial) await fetch(path);
        },
        paths.slice(0, 80),
      );
      await expect.poll(cachedPaths, { timeout: 5_000 }).toHaveLength(80);
      const initial = await cachedPaths();
      await page.evaluate(
        async ([oldest, newest]) => {
          await fetch(oldest);
          await fetch(newest);
        },
        [initial[0], paths[80]],
      );
      await expect.poll(cachedPaths).toEqual([initial[0], ...initial.slice(2), paths[80]]);
    } finally {
      resources.clear();
      await browser.close();
    }
  });

  test("handles redirects, Accept-gated Live Dev, lazy chunks, Host installs, reloads, and SPA HTML fallbacks", async () => {
    state = { ...initialState, includeStyle: true, redirectRoot: true };

    const browser = await chromium.launch();
    try {
      const context = await browser.newContext();
      const page = await context.newPage();

      const readVersion = async () => {
        await page.waitForTimeout(250);
        return page.evaluate(() => (window as unknown as { v?: string }).v ?? null);
      };

      const loadLazyChunk = (suffix: string) => loadLazyChunkOnPage(page, suffix);

      // 1. The root redirects during activation. No redirected shell should mask the next 302.
      await registerWorker(page);
      expect(await readVersion()).toBe("v1");
      state.redirectRoot = false;
      expect(await page.evaluate(async () => Boolean(await caches.match("/")))).toBe(false);

      const movedRes = await page.goto(`${origin}/moved`, { waitUntil: "load" });
      expect(movedRes?.status()).toBe(200);
      expect(page.url()).toBe(`${origin}/settings`);
      expect(await readVersion()).toBe("v1");

      // 2. Load an on-demand lazy screen chunk on v1, refresh /, and verify it is NOT pruned.
      expect(await loadLazyChunk("-lazy")).toBe("v1-lazy");
      await page.goto(`${origin}/`, { waitUntil: "load" });
      expect(await readVersion()).toBe("v1");
      expect(await loadLazyChunk("-lazy")).toBe("v1-lazy");

      // 3. v2 published alongside v1; tapping Reload loads v2 on the FIRST reload.
      state.version = "v2";
      state.availableScripts = new Set(["v1", "v2"]);
      await page.reload({ waitUntil: "load" });
      expect(await readVersion()).toBe("v2");
      expect(await loadLazyChunk("-lazy")).toBe("v2-lazy");

      // 4. Host installs v3 (v1 and v2 scripts deleted on the server).
      // Cached v2 shell + cached v2.js + cached v2-lazy.js all keep working cleanly!
      state.version = "v3";
      state.availableScripts = new Set(["v3"]);
      await page.goto(`${origin}/`, { waitUntil: "load" });
      expect(await readVersion()).toBe("v2");
      expect(await loadLazyChunk("-lazy")).toBe("v2-lazy");

      // 5. Requesting a NEVER-VISITED lazy chunk from superseded v2 triggers one-shot
      // automatic recovery reload onto live v3 instead of stranding the user on a broken screen.
      const navPromise = page.waitForNavigation({ waitUntil: "load", timeout: 8_000 });
      void loadLazyChunk("-unvisited");
      await navPromise;
      expect(await readVersion()).toBe("v3");
      expect(await loadLazyChunk("-unvisited")).toBe("v3-unvisited");

      // 6. Missing static script returns 200 text/html SPA fallback:
      //    (a) programmatic fetch is never stored in asset cache, and
      //    (b) half-published v4 whose script returns 200 text/html does not overwrite v3.
      state.version = "v4";
      state.availableScripts = new Set(["v3"]);
      const missingStatus = await page.evaluate(async () => {
        const res = await fetch("/_expo/static/js/web/v4.js");
        const cache = await caches.open("vorteo-static-assets-v2");
        const cached = await cache.match(new URL("/_expo/static/js/web/v4.js", location.origin));
        return { contentType: res.headers.get("content-type"), wasCached: Boolean(cached) };
      });
      expect(missingStatus.contentType).toContain("text/html");
      expect(missingStatus.wasCached).toBe(false);

      await page.goto(`${origin}/`, { waitUntil: "load" });
      expect(await readVersion()).toBe("v3");
      await page.goto(`${origin}/`, { waitUntil: "load" });
      expect(await readVersion()).toBe("v3");

      // 7. StaleInterfaceNotice bypass message forces network-first on plain navigation.
      state.version = "v4";
      state.availableScripts = new Set(["v4"]);
      await page.evaluate(() => {
        navigator.serviceWorker.controller?.postMessage({ type: "vorteo:bypass-shell-once" });
      });
      await page.goto(`${origin}/`, { waitUntil: "load" });
      expect(await readVersion()).toBe("v4");

      // 8. Evicting a script from asset cache invalidates the orphaned shell rather than going blank.
      await page.evaluate(async () => {
        const cache = await caches.open("vorteo-static-assets-v2");
        await cache.delete(new URL("/_expo/static/js/web/v4.js", location.origin));
      });
      state.version = "v5";
      state.availableScripts = new Set(["v5"]);
      await page.goto(`${origin}/`, { waitUntil: "load" });
      expect(await readVersion()).toBe("v5");

      // 9. Live Dev switched on (Accept: text/html required on server!):
      // First open forwards Accept: text/html in background, sees Live Dev marker, and deletes
      // cached shell; second open loads LIVE DEV immediately.
      state.liveDev = true;
      state.liveDevViaMeta = false;
      await page.goto(`${origin}/`, { waitUntil: "load" });
      expect(await readVersion()).toBe("v5");
      await page.goto(`${origin}/`, { waitUntil: "load" });
      expect(await readVersion()).toBe("LIVE DEV");

      // 10. ?interface=safe and ?interface=live 302 redirects with a saved shell already cached:
      // First re-cache a static shell while liveDev is off, then switch liveDev on and visit
      // /?interface=safe -> 302 sets cookie & lands cleanly on / with safe static page (not stored
      // as redirected response), and /?interface=live -> 302 clears cookie & lands on LIVE DEV.
      state.liveDev = false;
      state.version = "v6";
      state.availableScripts = new Set(["v6"]);
      await page.goto(`${origin}/`, { waitUntil: "load" });
      expect(await readVersion()).toBe("v6");

      state.liveDev = true;
      const safeRes = await page.goto(`${origin}/?interface=safe`, { waitUntil: "load" });
      expect(safeRes?.status()).toBe(200);
      expect(page.url()).toBe(`${origin}/`);
      expect(await readVersion()).toBe("v6");
      const hasSafeMarker = await page.evaluate(() =>
        Boolean(document.querySelector('#vorteo-live-dev-marker[data-state="safe"]')),
      );
      expect(hasSafeMarker).toBe(true);

      const liveRes = await page.goto(`${origin}/?interface=live`, { waitUntil: "load" });
      expect(liveRes?.status()).toBe(200);
      expect(page.url()).toBe(`${origin}/`);
      expect(await readVersion()).toBe("LIVE DEV");

      // 11. Live Dev detection via <meta name="vorteo-live-revision"> with Accept gating.
      state.liveDev = false;
      state.version = "v7";
      state.availableScripts = new Set(["v7"]);
      await page.goto(`${origin}/`, { waitUntil: "load" });
      expect(await readVersion()).toBe("v7");
      state.liveDev = true;
      state.liveDevViaMeta = true;
      await page.goto(`${origin}/`, { waitUntil: "load" });
      expect(await readVersion()).toBe("v7");
      await page.goto(`${origin}/`, { waitUntil: "load" });
      expect(await readVersion()).toBe("LIVE DEV");

      await context.close();
    } finally {
      await browser.close();
    }
  }, 30_000);

  test("unmodified worker bypasses app-shell caching on localhost origins", async () => {
    state = { ...initialState, serveWorkerUnmodified: true };

    const browser = await chromium.launch();
    try {
      const context = await browser.newContext();
      const page = await context.newPage();

      await registerWorker(page);

      await page.goto(`${origin}/`, { waitUntil: "load" });
      const cacheNames = await page.evaluate(() => caches.keys());
      expect(cacheNames).not.toContain("vorteo-app-shell-v2");
      expect(cacheNames).not.toContain("vorteo-static-assets-v2");

      await context.close();
    } finally {
      await browser.close();
    }
  }, 30_000);

  test("clears cached question and preview media on clear-media-cache message and POST /auth/sign-out", async () => {
    state = { ...initialState };
    const mediaPaths = [
      "/api/previews/question-media/fixture_secret_img_1",
      "/api/previews/thumb/fixture_secret_img_2",
    ];
    for (const path of mediaPaths) resources.set(path, "image/png");

    const browser = await chromium.launch();
    try {
      const context = await browser.newContext();
      const page = await context.newPage();
      await registerWorker(page);

      expect(await fetchTypes(page, mediaPaths)).toEqual(["image/png", "image/png"]);
      await expect.poll(() => cachedResources(page, mediaPaths)).toEqual([true, true]);

      // Clearing via worker message (Host removal / auth failure) purges vorteo-media-v1.
      await page.evaluate(() => {
        navigator.serviceWorker.controller?.postMessage({ type: "vorteo:clear-media-cache" });
      });
      await expect.poll(() => cachedResources(page, mediaPaths)).toEqual([false, false]);
      await context.setOffline(true);
      expect(await fetchTypes(page, mediaPaths)).toEqual([null, null]);

      // Re-populate while online, then POST /auth/sign-out also purges vorteo-media-v1.
      await context.setOffline(false);
      expect(await fetchTypes(page, mediaPaths)).toEqual(["image/png", "image/png"]);
      await expect.poll(() => cachedResources(page, mediaPaths)).toEqual([true, true]);
      await page.evaluate(async () => {
        await fetch("/auth/sign-out", { method: "POST" });
      });
      await expect.poll(() => cachedResources(page, mediaPaths)).toEqual([false, false]);
      await context.setOffline(true);
      expect(await fetchTypes(page, mediaPaths)).toEqual([null, null]);

      await context.close();
    } finally {
      resources.clear();
      await browser.close();
    }
  }, 30_000);
});
