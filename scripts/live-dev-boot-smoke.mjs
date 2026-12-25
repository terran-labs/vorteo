#!/usr/bin/env node
// A cold, anonymous page, independent of the owner's tabs and Metro's console log.
import { utimesSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { chromium } from "playwright";

// Give Builds the first useful line without logging page contents, URL query
// strings or arbitrary objects from the console.
function detail(message) {
  return String(message)
    .split("\n")[0]
    .replace(/https?:\/\/\S+/gi, "<url>")
    .replace(
      /\b(?:bearer|token|password|authorization|cookie|secret|api[_-]?key)\b.*/gi,
      "<redacted>",
    )
    .replace(/\p{Cc}/gu, " ")
    .slice(0, 200);
}

function hexFailure(text) {
  return (
    text.includes("Expected a hex color") || text.includes("Compute hex colors in finishTheme")
  );
}

function consoleFailure(message) {
  const text = message.text();
  if (text.includes("[RootErrorBoundary]")) return "RootErrorBoundary";
  if (hexFailure(text)) return "hex color calculation";
  if (
    /Uncaught (?:\w*Error|Exception)|Invariant Violation|Error evaluating module|Unable to resolve module/i.test(
      text,
    )
  )
    return "fatal module error";
  if (message.type() !== "error") return;
  // An anonymous page has no coordinator session. Chromium also logs transport
  // failures directly, without an exception in the application.
  if (/^(WebSocket connection to |Failed to load resource: )/.test(text)) return;
  return "browser console error";
}

// A busy Mac has taken ten seconds to deliver the events; each touch costs a rebuild.
const NUDGE_MS = 5000;

// Metro learns of the merge from file events that arrive seconds after the
// command wrote the files, and sometimes not at all. Until then it answers at
// once with the bundle from before the merge. A page that loads that one can
// never show the marker, because this check closes its Fast Refresh socket. So
// wait until the bundle itself carries the marker, announcing the marker file
// again. Between the first event and the last, a module can import a new file
// Metro has not heard of; an error that outlasts that is the merge's own.
async function awaitCurrentBundle(load, { nonce, marker, noticeTimeoutMs, errorGraceMs, signal }) {
  let firstOld;
  let firstError;
  let nudged = Date.now();
  for (;;) {
    let failure;
    try {
      if ((await (await load()).text()).includes(nonce)) return;
    } catch (error) {
      if (!error.metroStatus) throw error;
      failure = error;
    }
    const now = Date.now();
    if (failure) {
      firstError ??= now;
      if (now - firstError >= errorGraceMs) throw failure;
    } else {
      firstError = undefined;
      firstOld ??= now;
      if (now - firstOld >= noticeTimeoutMs)
        throw new Error(`Metro still serves the previous code after ${noticeTimeoutMs} ms.`);
    }
    if (marker && now - nudged >= NUDGE_MS) {
      const time = new Date(now);
      utimesSync(marker, time, time);
      nudged = now;
    }
    await delay(250, undefined, { signal });
  }
}

// Expo serves the HTML before it transforms the first web bundle. Warm that
// graph separately so a cold compile never consumes the browser mount budget.
async function prepareBundle(origin, timeoutMs, { nonce, ...settling }) {
  const signal = AbortSignal.timeout(timeoutMs);
  const get = async (url) => {
    for (;;) {
      const response = await fetch(url, { signal, redirect: "error", credentials: "omit" });
      if (response.ok) return response;
      await response.body?.cancel();
      if (response.status !== 503)
        throw Object.assign(new Error(`Metro ${url.pathname} returned HTTP ${response.status}`), {
          metroStatus: response.status,
        });
      await delay(250, undefined, { signal });
    }
  };
  try {
    const html = await (await get(new URL(origin))).text();
    for (const match of html.matchAll(/<script\b[^>]*?\ssrc\s*=\s*["']([^"']+)["']/gi)) {
      const url = new URL(match[1].replaceAll("&amp;", "&"), origin);
      if (
        url.origin !== origin ||
        url.username ||
        url.password ||
        !url.pathname.endsWith(".bundle")
      )
        continue;
      if (nonce) {
        await awaitCurrentBundle(() => get(url), { nonce, ...settling, signal });
        continue;
      }
      const response = await get(url);
      // Metro has completed the transform when it sends the response headers.
      await response.body?.cancel();
    }
  } catch (error) {
    if (signal.aborted)
      throw new Error(`Metro bundle preparation timed out after ${timeoutMs} ms.`, {
        cause: error,
      });
    const code = error.cause?.code;
    throw new Error(
      `Metro bundle preparation failed. ${detail(error.message)}${code ? ` (${detail(code)})` : ""}`,
      { cause: error },
    );
  }
}

async function anonymousPage(browser, origin) {
  const page = await browser.newPage({ serviceWorkers: "block", reducedMotion: "reduce" });
  const context = page.context();
  await context.route("**/*", (route) => {
    const request = route.request();
    const url = new URL(request.url());
    const resource = request.resourceType();
    const asset = ["script", "stylesheet", "font", "image"].includes(resource);
    const appFile =
      url.pathname === "/" ||
      url.pathname.endsWith(".bundle") ||
      url.pathname.startsWith("/assets/");
    const localAsset = url.origin === origin && request.method() === "GET" && (appFile || asset);
    return localAsset ? route.continue() : route.abort();
  });
  await context.routeWebSocket(/.*/, (socket) => socket.close());
  await page.addInitScript(() => {
    window.addEventListener("vorteo-boot-failed", () => {
      document.documentElement.dataset.bootFailed = "true";
    });
  });
  return page;
}

// Require a completed handoff and actual visible content. Expo can render an
// error screen inside a perfectly nonempty root, or fail after the first paint.
function bootState(nonce) {
  if (
    document.documentElement.dataset.bootFailed ||
    document.querySelector('[data-testid="root-error-boundary"]')
  )
    return "failed";
  const root = document.getElementById("root");
  if (!root || root.inert || document.getElementById("boot-overlay")) return false;
  if (nonce && !root.querySelector(`[data-live-boot="${nonce}"]`)) return false;
  if (!root.clientHeight || !root.clientWidth) return false;
  if (
    !root.checkVisibility({ opacityProperty: true, visibilityProperty: true }) ||
    !root.innerText.trim()
  )
    return false;
  return "ready";
}

async function visit(page, origin, nonce) {
  const response = await page.goto(origin, { waitUntil: "domcontentloaded", timeout: 0 });
  if (!response?.ok() || page.url() !== origin + "/")
    throw new Error("Metro did not serve the app");
  const state = await page.waitForFunction(bootState, nonce, { timeout: 0 });
  if ((await state.jsonValue()) !== "ready") throw new Error("RootErrorBoundary or boot failure");
  await page.waitForTimeout(500);
  if ((await page.evaluate(bootState, nonce)) !== "ready")
    throw new Error("Lost the mounted app during startup");
}

/** `marker` is the file that carries `nonce` into the bundle; it is touched if Metro missed it. */
export async function checkWebBoot({
  port,
  nonce,
  marker,
  timeoutMs = 12000,
  bundleTimeoutMs = 180000,
  noticeTimeoutMs = 60000,
  errorGraceMs = 15000,
}) {
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("Invalid Metro port");
  const origin = `http://127.0.0.1:${port}`;
  const bundleDeadline = Date.now() + bundleTimeoutMs;
  await prepareBundle(origin, bundleTimeoutMs, {
    nonce,
    marker,
    noticeTimeoutMs,
    errorGraceMs,
  });
  const browser = await chromium.launch({
    headless: true,
    timeout: 5000,
    env: { PATH: process.env.PATH, LANG: "en_US.UTF-8" },
  });
  let timer;
  try {
    const page = await anonymousPage(browser, origin);
    const failure = new Promise((_, reject) => {
      const fail = (reason) => reject(new Error(reason));
      page.on("pageerror", (error) => {
        const kind = hexFailure(error.message) ? "hex color calculation" : "uncaught page error";
        fail(`${kind}: ${detail(error.message)}`);
      });
      page.on("response", (response) => {
        const { pathname } = new URL(response.url());
        if (!response.ok() && pathname.endsWith(".bundle"))
          fail(`Metro bundle ${detail(pathname)} returned HTTP ${response.status()}`);
      });
      page.on("requestfailed", (request) => {
        const { pathname } = new URL(request.url());
        if (pathname.endsWith(".bundle")) fail(`Metro bundle unavailable: ${detail(pathname)}`);
      });
      page.on("crash", () => fail("Chromium page crashed"));
      page.on("console", (message) => {
        const reason = consoleFailure(message);
        if (reason) fail(`${reason}: ${detail(message.text())}`);
      });
      const waitForMount = () => {
        clearTimeout(timer);
        timer = setTimeout(
          () => fail(`Timed out after ${timeoutMs} ms waiting for a nonblank current app`),
          timeoutMs,
        );
      };
      // A watcher can invalidate the warmed graph before the entry script is
      // fetched. Charge that fetch to the same compile deadline, once only.
      let entry;
      page.on("request", (request) => {
        if (
          entry ||
          request.resourceType() !== "script" ||
          !new URL(request.url()).pathname.endsWith(".bundle")
        )
          return;
        entry = request;
        clearTimeout(timer);
        timer = setTimeout(
          () => fail("Timed out loading the Metro entry bundle."),
          Math.max(timeoutMs, bundleDeadline - Date.now()),
        );
      });
      page.on("requestfinished", (request) => {
        if (request === entry) waitForMount();
      });
      waitForMount();
    });
    await Promise.race([failure, visit(page, origin, nonce)]);
  } finally {
    await browser.close();
    clearTimeout(timer);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    await checkWebBoot({
      port: Number(process.argv[2]),
      nonce: process.argv[3],
      bundleTimeoutMs: process.argv[4] === undefined ? undefined : Number(process.argv[4]),
      timeoutMs: process.argv[5] === undefined ? undefined : Number(process.argv[5]),
      marker: process.argv[6],
    });
    console.log(process.argv[3] ?? "Chromium verified web startup.");
  } catch (error) {
    console.error("Web boot refused.", error.message.split("\n")[0]);
    process.exitCode = 1;
  }
}
