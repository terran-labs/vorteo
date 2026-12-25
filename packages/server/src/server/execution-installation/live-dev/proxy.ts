import type { Request, RequestHandler, Response } from "express";
import { request as httpRequest, type IncomingMessage } from "node:http";
import { connect } from "node:net";
import { pipeline, type Duplex, type Transform } from "node:stream";
import { createGzip } from "node:zlib";
import type { Logger } from "pino";
import {
  INJECTED_BODY_HTML,
  isEncodingAcceptable,
  prepareWebUiHtml,
  selectEncoding,
  zstdCodec,
  type ServedInstallation,
} from "../../web-ui.js";
import {
  injectBeforeBodyEnd,
  liveDevIndicatorHtml,
  type LiveDevIndicatorState,
} from "./indicator.js";

/**
 * Serves the live dev server to the owner's browser in live dev mode. Everything else, and
 * every failure, falls through to the static interface, which live edits never touch.
 *
 * Only paths the web app needs reach Metro. Its editor launchers, debugger and message socket
 * would let any page on this origin open files or run code on Host, so they never pass.
 */

const PAGE_TIMEOUT_MS = 5_000;
/** A cold web bundle took 74 seconds on VortLab; leave room for a slower machine. */
const ASSET_TIMEOUT_MS = 180_000;
/** After a failed page fetch the static page's own assets must not go to Metro either. */
const FALLBACK_SECONDS = 60;
export const INTERFACE_COOKIE = "vorteo-interface";
/**
 * Non-privileged returning-owner hint cookie. Never grants access; lets the coordinator show the
 * amber locked-session fallback warning on Lab pages after a browser's owner session expires or
 * is locked, without exposing Lab state to unauthenticated visitors.
 */
export const OWNER_KNOWN_COOKIE = "vorteo-lab-known";
/** Request headers that never reach Metro, which runs code from the live checkout. */
const CREDENTIAL_HEADERS = new Set(["cookie", "authorization", "proxy-authorization"]);

/**
 * The app's push worker, a content-named file in the checkout's `public/`. The static interface
 * only has the workers it was published with, so a live page's worker comes from the checkout.
 */
const PUSH_WORKER_PATH = /^\/push-worker-[0-9a-f]{16}\.js$/;
/**
 * The web app manifest the live page links, content-named like the worker. A manifest generated
 * since the last publication would otherwise be answered with the static app page.
 */
const MANIFEST_PATH = /^\/manifest-vorteo-[0-9a-f]{12}\.json$/;

/**
 * Bundles, source maps and assets the dev page loads, judged on the raw request path. Encoded
 * characters, backslashes, empty and dot segments are refused outright, because Metro
 * normalizes them and could otherwise resolve `/assets/%2e%2e/json/list` to its debugger.
 */
export function isLiveDevAssetPath(rawPath: string): boolean {
  if (/[%\\]/.test(rawPath) || rawPath.includes("//")) return false;
  if (rawPath.split("/").some((segment) => segment === "." || segment === "..")) return false;
  if (rawPath.endsWith(".bundle") || rawPath.endsWith(".map")) return true;
  if (PUSH_WORKER_PATH.test(rawPath) || MANIFEST_PATH.test(rawPath)) return true;
  return rawPath.startsWith("/assets/");
}

function requestPath(req: Request): string {
  return req.originalUrl.split("?")[0] ?? "/";
}

/** The only WebSocket the browser needs for Fast Refresh. */
export function isLiveDevSocketPath(pathname: string): boolean {
  return pathname === "/hot";
}

function wantsPage(req: Request): boolean {
  if (req.method !== "GET" && req.method !== "HEAD") return false;
  if (req.path.startsWith("/api/") || req.path === "/api") return false;
  // Navigations to app routes; files such as icons still come from the static interface.
  if (/\.[a-z0-9]+$/i.test(req.path)) return false;
  return (req.headers.accept ?? "").includes("text/html");
}

function cookieValue(req: Request, name: string): string | null {
  for (const part of req.headers.cookie?.split(";") ?? []) {
    const value = part.trim();
    if (value.startsWith(`${name}=`)) return value.slice(name.length + 1);
  }
  return null;
}

function interfaceCookie(req: Request): string | null {
  return cookieValue(req, INTERFACE_COOKIE);
}

function hasKnownOwnerCookie(req: Request): boolean {
  return cookieValue(req, OWNER_KNOWN_COOKIE) === "1";
}

function choseSafeInterface(req: Request): boolean {
  const cookie = interfaceCookie(req);
  return cookie === "safe" || cookie === "fallback";
}

/** The live page carries the indicator in its live state. */
export function injectLiveDevMarker(html: string): string {
  return injectBeforeBodyEnd(html, liveDevIndicatorHtml("live"));
}

/**
 * Stamps the live checkout's commit into the page. A tab compares it with the revision its own
 * bundle carries, which Fast Refresh keeps current, and offers a reload when it has fallen
 * behind. The indicator element stays as it is: tabs already open match its exact text.
 */
export function injectLiveRevision(html: string, head: string | null): string {
  if (!head || !/^[0-9a-f]{7,64}$/.test(head)) return html;
  const end = html.indexOf("</head>");
  if (end < 0) return html;
  return `${html.slice(0, end)}<meta name="vorteo-live-revision" content="${head}">${html.slice(end)}`;
}

/** Which indicator a static page shows while the installation is in Live dev mode. */
function staticIndicatorState(
  req: Request,
  server: { state: string } | null,
  port: number | null,
): LiveDevIndicatorState {
  const cookie = interfaceCookie(req);
  if (cookie === "safe") return "safe";
  if (cookie === "fallback" || port !== null) return "slow";
  if (server?.state === "starting") return "starting";
  return "down";
}

export interface LiveDevProxyOptions {
  /** The ready dev server's loopback port, or null when live mode should not serve. */
  port: () => number | null;
  ownerSession: (req: Request) => boolean;
  label: string;
  installation: () => ServedInstallation;
  logger: Logger;
  /** Matches the owner cookie: Secure on the HTTPS public origin. */
  secureCookies: boolean;
  /** Whether the installation is in Live dev mode, so owner pages carry the indicator. */
  liveMode?: () => boolean;
  /** Called on authenticated owner page navigations (used for sliding session renewal). */
  onOwnerPage?: (req: Request, res: Response) => void;
  /** Whether an unauthenticated request comes from a browser that previously unlocked this Lab. */
  knownOwner?: (req: Request) => boolean;
  /** The dev server's state, for the indicator on static pages. */
  serverStatus?: () => { state: string; detail: string | null };
  /**
   * The Host header the dev server sees. The Expo patch admits only the canonical origin and
   * loopback, so a second origin the coordinator already authorized, the custom domain,
   * presents itself as the canonical one on this loopback hop. Absent forwards the request's own.
   */
  upstreamHost?: string;
  /** The live checkout's commit as last recorded for the app, or null when unknown. */
  liveRevision?: () => Promise<string | null>;
}

/** Nothing listens on the dev server's port: it is down, not slow. */
function isRefused(error: unknown): boolean {
  return (error as NodeJS.ErrnoException | null)?.code === "ECONNREFUSED";
}

/** `html` is null when the page did not arrive; `refused` says the dev server is not there. */
interface FetchedPage {
  html: string | null;
  refused: boolean;
}

function fetchPage(port: number, req: Request, upstreamHost?: string): Promise<FetchedPage> {
  return new Promise((done) => {
    const resolve = (html: string | null, refused = false) => done({ html, refused });
    const upstream = httpRequest(
      {
        host: "127.0.0.1",
        port,
        method: "GET",
        // The app is a single page; asking for "/" keeps client paths away from Metro routes.
        path: "/",
        timeout: PAGE_TIMEOUT_MS,
        headers: {
          host: upstreamHost ?? req.headers.host,
          accept: "text/html",
          "accept-encoding": "identity",
        },
      },
      (res) => {
        if (res.statusCode !== 200 || !(res.headers["content-type"] ?? "").includes("text/html")) {
          res.resume();
          resolve(null);
          return;
        }
        let body = "";
        res.setEncoding("utf8");
        res.on("data", (chunk: string) => (body += chunk));
        res.on("end", () => resolve(body));
        res.on("error", () => resolve(null));
      },
    );
    upstream.on("timeout", () => upstream.destroy());
    upstream.on("error", (error) => resolve(null, isRefused(error)));
    upstream.end();
  });
}

/**
 * Whether the page's app bundle can start, asked only after a bundle request from this dev
 * server failed. A live page whose bundle cannot build is blank, with no way to reach Settings.
 * `broken` needs the dev server's own word: a server error, or nothing listening. A slow
 * build, a page with no recognizable bundle and every other doubt is `unknown`, which serves
 * the live page as before.
 */
function probeEntryBundle(
  port: number,
  html: string,
  host: string | undefined,
): Promise<"ok" | "broken" | "unknown"> {
  const source = html.match(/<script[^>]*\ssrc="(\/[^"?]+\.bundle(?:\?[^"]*)?)"/)?.[1];
  const bundlePath = source?.replaceAll("&amp;", "&");
  if (!bundlePath || !isLiveDevAssetPath(bundlePath.split("?")[0] ?? "")) {
    return Promise.resolve("unknown");
  }
  return new Promise((resolve) => {
    const upstream = httpRequest(
      {
        host: "127.0.0.1",
        port,
        method: "GET",
        path: bundlePath,
        timeout: PAGE_TIMEOUT_MS,
        headers: { host, accept: "*/*", "accept-encoding": "identity" },
      },
      (res) => {
        const status = res.statusCode ?? 0;
        // Only the status matters; the bundle itself is tens of megabytes.
        res.destroy();
        if (status === 200) resolve("ok");
        else resolve(status >= 500 ? "broken" : "unknown");
      },
    );
    upstream.on("timeout", () => upstream.destroy());
    upstream.on("error", (error) => resolve(isRefused(error) ? "broken" : "unknown"));
    upstream.end();
  });
}

/**
 * Metro compresses with single-threaded gzip level 6, which costs about two seconds of CPU on
 * a cold web bundle. The proxy asks Metro for plain bytes and streams them through a fast
 * codec instead: zstd level 3 when the browser takes it, otherwise gzip level 1.
 */
const LIVE_ZSTD_LEVEL = 3;
const LIVE_GZIP_LEVEL = 1;
const COMPRESSIBLE_TYPE =
  /^\s*(?:text\/|application\/(?:javascript|x-javascript|ecmascript|json|manifest\+json|source-map)|image\/svg\+xml)/i;
const COMPRESSIBLE_PATH = /\.(?:bundle|map|js|mjs|cjs|css|json|svg|txt|html)$/i;

interface LiveEncoding {
  name: "zstd" | "gzip";
  createCompressor: () => Transform;
}

function isCompressiblePath(rawPath: string): boolean {
  return COMPRESSIBLE_PATH.test(rawPath);
}

function liveEncoding(req: Request): LiveEncoding | null {
  if (req.method !== "GET") return null;
  const zstd = zstdCodec;
  const selected = selectEncoding(
    req.headers["accept-encoding"],
    zstd ? ["zstd", "gzip", "identity"] : ["gzip", "identity"],
  );
  if (selected === "zstd" && zstd)
    return { name: "zstd", createCompressor: () => zstd.createCompressStream(LIVE_ZSTD_LEVEL) };
  if (selected === "gzip")
    return { name: "gzip", createCompressor: () => createGzip({ level: LIVE_GZIP_LEVEL }) };
  return null;
}

function isCompressibleAsset(rawPath: string, upstreamRes: IncomingMessage): boolean {
  if (upstreamRes.statusCode !== 200 || upstreamRes.headers["content-encoding"] !== undefined)
    return false;
  if (rawPath.endsWith(".bundle") || rawPath.endsWith(".map")) return true;
  return COMPRESSIBLE_TYPE.test(upstreamRes.headers["content-type"] ?? "");
}

/** Failures already destroyed every stream; the browser sees the cut connection. */
function ignorePipelineEnd(): void {}

/** Other statuses, such as a 304, say nothing about whether the bundle builds. */
function reportBundleStatus(report: ((served: boolean) => void) | undefined, status: number): void {
  if (status === 200) report?.(true);
  else if (status >= 500) report?.(false);
}

function pipeAsset(
  port: number,
  req: Request,
  res: Response,
  next: () => void,
  upstreamHost?: string,
  onBundle?: (served: boolean) => void,
): void {
  const rawPath = requestPath(req);
  const reportBundle = rawPath.endsWith(".bundle") ? onBundle : undefined;
  const encoding = isCompressiblePath(rawPath) ? liveEncoding(req) : null;
  let responded = false;
  let clientClosed = false;
  const upstream = httpRequest(
    {
      host: "127.0.0.1",
      port,
      method: req.method,
      path: req.originalUrl,
      headers: {
        host: upstreamHost ?? req.headers.host,
        accept: req.headers.accept ?? "*/*",
        // Only override Accept-Encoding to identity on paths the proxy intends to compress.
        "accept-encoding": encoding ? "identity" : (req.headers["accept-encoding"] ?? "identity"),
      },
    },
    (upstreamRes: IncomingMessage) => {
      responded = true;
      reportBundleStatus(reportBundle, upstreamRes.statusCode ?? 0);
      if (clientClosed || res.destroyed) {
        upstreamRes.destroy();
        return;
      }
      const compressAs =
        encoding !== null && isCompressibleAsset(rawPath, upstreamRes) ? encoding : null;
      res.setHeader("Cache-Control", "no-store");
      // Sibling *.ts.net hosts count as same-site; they must not embed live bundles.
      res.setHeader("Cross-Origin-Resource-Policy", "same-origin");
      res.vary("Accept-Encoding");
      if (compressAs === null) {
        const upstreamEncoding =
          typeof upstreamRes.headers["content-encoding"] === "string"
            ? upstreamRes.headers["content-encoding"]
            : undefined;
        if (!isEncodingAcceptable(req.headers["accept-encoding"], upstreamEncoding)) {
          upstreamRes.resume();
          upstream.destroy();
          res.status(406).end();
          return;
        }
        res.status(upstreamRes.statusCode ?? 502);
        for (const header of ["content-type", "content-encoding", "content-length", "etag"]) {
          const value = upstreamRes.headers[header];
          if (value !== undefined) res.setHeader(header, value);
        }
        // pipeline owns IncomingMessage errors after response headers arrive as well as close.
        pipeline(upstreamRes, res, ignorePipelineEnd);
        return;
      }
      let compressor: Transform;
      try {
        compressor = compressAs.createCompressor();
      } catch {
        upstreamRes.destroy();
        if (!res.headersSent && !res.destroyed) res.status(502).end();
        else res.destroy();
        return;
      }
      res.status(upstreamRes.statusCode ?? 502);
      // A re-encoded body has another length, and the identity ETag does not name it.
      const contentType = upstreamRes.headers["content-type"];
      if (contentType !== undefined) res.setHeader("content-type", contentType);
      res.setHeader("Content-Encoding", compressAs.name);
      // pipeline applies backpressure and destroys every stream when any one fails or the
      // browser goes away, so an abandoned bundle never keeps compressing.
      pipeline(upstreamRes, compressor, res, ignorePipelineEnd);
    },
  );
  upstream.setTimeout(ASSET_TIMEOUT_MS, () => upstream.destroy());
  res.on("close", () => {
    clientClosed = true;
    if (!res.writableEnded) upstream.destroy();
  });
  upstream.on("error", (error) => {
    if (!responded && isRefused(error)) reportBundle?.(false);
    if (clientClosed || res.destroyed) return;
    if (!responded && !res.headersSent) next();
    else if (!res.writableEnded) res.destroy();
  });
  upstream.end();
}

function applyStaticIndicator(
  req: Request,
  res: Response,
  options: LiveDevProxyOptions,
  owner: boolean,
  port: number | null,
): void {
  if (!options.liveMode?.()) return;
  if (owner) {
    const server = options.serverStatus?.() ?? null;
    res.locals[INJECTED_BODY_HTML] = liveDevIndicatorHtml(
      staticIndicatorState(req, server, port),
      server?.state === "ready" ? null : server?.detail,
    );
    return;
  }
  if ((options.knownOwner ?? hasKnownOwnerCookie)(req)) {
    res.locals[INJECTED_BODY_HTML] = liveDevIndicatorHtml("locked");
  }
}

/**
 * Handles `?interface=safe|live`, then serves live pages and assets to the owner. Mount it
 * immediately before the static web UI middleware.
 */
export function createLiveDevMiddleware(options: LiveDevProxyOptions): RequestHandler {
  const lastPage: LastPage = { port: null, html: null };
  const bundle: BundleHealth = { port: null, failed: false };
  return (req, res, next) => {
    if (req.method !== "GET" && req.method !== "HEAD") {
      next();
      return;
    }
    const choice = req.query.interface;
    if (choice === "safe" || choice === "live") {
      // A session cookie: the choice lasts until this browser closes or picks live again.
      if (choice === "safe")
        res.cookie(INTERFACE_COOKIE, "safe", {
          httpOnly: true,
          sameSite: "strict",
          secure: options.secureCookies,
          path: "/",
        });
      else res.clearCookie(INTERFACE_COOKIE, { path: "/" });
      // Never echo the request path: `//evil.example?interface=safe` would be an open redirect.
      res.redirect(302, "/");
      return;
    }
    const port = options.port();
    const owner = options.ownerSession(req);
    const isPage = wantsPage(req);
    if (owner && isPage) options.onOwnerPage?.(req, res);
    // Every owner page in Live dev mode shows the indicator. Returning owners whose session is
    // currently locked also see the locked-session fallback warning; visitors never see it.
    if (isPage) applyStaticIndicator(req, res, options, owner, port);
    if (port === null || choseSafeInterface(req) || !owner) {
      next();
      return;
    }
    if (isLiveDevAssetPath(requestPath(req))) {
      pipeAsset(port, req, res, next, options.upstreamHost, (served) => {
        bundle.port = port;
        bundle.failed = !served;
      });
      return;
    }
    if (!isPage) {
      next();
      return;
    }
    void servePage(port, req, res, next, options, lastPage, bundle);
  };
}

/**
 * The last page this dev server returned. Metro's page barely changes between edits, which
 * arrive through the bundle and Fast Refresh, so a slow answer under load reuses it instead of
 * falling back to the static interface. A restarted server has a new port and starts empty.
 */
interface LastPage {
  port: number | null;
  html: string | null;
}

/**
 * Whether the last app bundle this dev server was asked for failed. It only raises the
 * question; `probeEntryBundle` answers it before a page is withheld.
 */
interface BundleHealth {
  port: number | null;
  failed: boolean;
}

const CANNOT_START_DETAIL =
  "The Live dev server is not serving the app, so the live page could not start. Nothing was restarted.";

/** Asks only when the last bundle request failed, and clears the doubt once it builds. */
async function bundleCannotStart(
  port: number,
  html: string,
  host: string | undefined,
  bundle: BundleHealth,
): Promise<boolean> {
  if (bundle.port !== port || !bundle.failed) return false;
  const outcome = await probeEntryBundle(port, html, host);
  if (outcome === "ok") bundle.failed = false;
  return outcome === "broken";
}

async function servePage(
  port: number,
  req: Request,
  res: Response,
  next: () => void,
  options: LiveDevProxyOptions,
  lastPage: LastPage,
  bundle: BundleHealth,
): Promise<void> {
  const serveStatic = (state: "slow" | "down", detail?: string) => {
    if (options.liveMode?.()) res.locals[INJECTED_BODY_HTML] = liveDevIndicatorHtml(state, detail);
    // The static page's own assets must come from the static interface too.
    res.cookie(INTERFACE_COOKIE, "fallback", {
      httpOnly: true,
      sameSite: "strict",
      secure: options.secureCookies,
      path: "/",
      maxAge: FALLBACK_SECONDS * 1000,
    });
    next();
  };
  try {
    const { html: fetched, refused } = await fetchPage(port, req, options.upstreamHost);
    if (fetched !== null) {
      lastPage.port = port;
      lastPage.html = fetched;
    }
    // A remembered page is for a slow dev server. One that is gone cannot serve its bundle.
    const html = fetched ?? (!refused && lastPage.port === port ? lastPage.html : null);
    if (fetched === null && html !== null)
      options.logger.info("Live dev page slow; serving the last page from this dev server");
    if (html === null) {
      options.logger.warn({ refused }, "Live dev page unavailable; serving the static interface");
      if (refused) serveStatic("down", CANNOT_START_DETAIL);
      else serveStatic("slow");
      return;
    }
    if (await bundleCannotStart(port, html, options.upstreamHost ?? req.headers.host, bundle)) {
      options.logger.warn("Live dev bundle cannot start; serving the static interface");
      serveStatic("down", CANNOT_START_DETAIL);
      return;
    }
    delete res.locals[INJECTED_BODY_HTML];
    const revision = (await options.liveRevision?.().catch(() => null)) ?? null;
    const result = await prepareWebUiHtml({
      html: injectLiveDevMarker(injectLiveRevision(html, revision)),
      req,
      label: options.label,
      installation: options.installation(),
    });
    if (res.destroyed) return;
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("Cross-Origin-Resource-Policy", "same-origin");
    res.vary("Accept-Encoding");
    if (result.contentEncoding) res.setHeader("Content-Encoding", result.contentEncoding);
    res.setHeader("Content-Length", result.body.length);
    if (req.method === "HEAD") res.status(result.status).end();
    else res.status(result.status).send(result.body);
  } catch {
    if (!res.headersSent) next();
  }
}

/**
 * Forwards the Fast Refresh socket. Upgrades bypass Express, so the caller passes the same
 * host and owner checks its HTTP middleware applies.
 */
export function forwardLiveDevUpgrade(
  req: IncomingMessage,
  socket: Duplex,
  head: Buffer,
  port: number,
  /** Presents an authorized second origin as the canonical one; see `upstreamHost`. */
  presentAs?: { host: string; origin: string },
): void {
  const upstream = connect(port, "127.0.0.1", () => {
    const lines = [`${req.method ?? "GET"} ${req.url ?? "/"} HTTP/${req.httpVersion}`];
    // Metro runs live checkout code, so it never sees the owner's session or forwarding headers.
    for (let index = 0; index < req.rawHeaders.length; index += 2) {
      const name = req.rawHeaders[index] ?? "";
      const lower = name.toLowerCase();
      if (CREDENTIAL_HEADERS.has(lower) || lower.startsWith("x-forwarded-")) continue;
      let value = req.rawHeaders[index + 1];
      if (presentAs && lower === "host") value = presentAs.host;
      if (presentAs && lower === "origin") value = presentAs.origin;
      lines.push(`${name}: ${value}`);
    }
    upstream.write(`${lines.join("\r\n")}\r\n\r\n`);
    if (head.length > 0) upstream.write(head);
    upstream.pipe(socket);
    socket.pipe(upstream);
  });
  const close = () => {
    upstream.destroy();
    socket.destroy();
  };
  upstream.on("error", close);
  socket.on("error", close);
  socket.on("close", () => upstream.destroy());
  upstream.on("close", () => socket.destroy());
}
