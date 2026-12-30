import { randomBytes } from "node:crypto";
import { lstat, readFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { isIP } from "node:net";
import path from "node:path";
import type { Duplex } from "node:stream";
import { fileURLToPath } from "node:url";
import { WebSocket, WebSocketServer, type RawData } from "ws";
import { z } from "zod";
import {
  formPage,
  GatewayLinkClient,
  GatewayServer,
  SECURITY_HEADERS,
  SESSION_COOKIE,
  systemTimers,
  type BrowserSocket,
  type GatewayRequest,
  type GatewayResponse,
} from "./gateway-server.js";
import { CHANNEL_DATA_TO_DAEMON_LIMIT } from "./link-protocol.js";
import { connectShareLink } from "./link-transport.js";

/**
 * The share gateway as a process (README.md in this directory, "What the entrypoint
 * must do"): node:http and `ws` around `GatewayServer`, one link to the daemon's Unix
 * socket, three pages of fixed text and the guest's reading page. It imports nothing
 * of the daemon.
 *
 * Configuration comes from the environment. The two secrets can instead be named as
 * files, which must be readable by this account alone. Nothing here logs a value from
 * the configuration except the public origin and the listen address.
 */

const ENV = {
  publicOrigin: "VORTEO_SHARE_PUBLIC_ORIGIN",
  googleClientId: "VORTEO_SHARE_GOOGLE_CLIENT_ID",
  googleClientSecret: "VORTEO_SHARE_GOOGLE_CLIENT_SECRET",
  linkCredential: "VORTEO_SHARE_LINK_CREDENTIAL",
  linkSocket: "VORTEO_SHARE_LINK_SOCKET",
  listen: "VORTEO_SHARE_LISTEN",
  trustCloudflare: "VORTEO_SHARE_TRUST_CF_CONNECTING_IP",
  clientAddressHeader: "VORTEO_SHARE_CLIENT_ADDRESS_HEADER",
  directNoProxy: "VORTEO_SHARE_DIRECT_NO_PROXY",
} as const;

const DEFAULT_LISTEN = "127.0.0.1:8787";
const SECRET_FILE_BYTES_LIMIT = 4096;
const REQUEST_TIMEOUT_MS = 30_000;
const HEADERS_TIMEOUT_MS = 10_000;
const CLOUDFLARE_ADDRESS_HEADER = "cf-connecting-ip";

const GatewayProcessConfigSchema = z.object({
  publicOrigin: z.string().min(1).max(256),
  googleClientId: z.string().min(1).max(256),
  googleClientSecret: z.string().min(1).max(512),
  // The shape `link.hello` accepts. 32 characters is the least a random credential should be.
  linkCredential: z
    .string()
    .min(32)
    .max(128)
    .regex(/^[A-Za-z0-9._-]+$/),
  linkSocketPath: z.string().min(1).max(1024),
  listenHost: z.string().min(1).max(255),
  listenPort: z.number().int().min(0).max(65535),
  /**
   * The request header, in lower case, that carries the browser's address, or null to
   * use the peer's. Only for a gateway whose one front is a tunnel connector or proxy
   * on this machine: the header is believed only from a loopback peer.
   */
  clientAddressHeader: z
    .string()
    .regex(/^[a-z0-9-]{1,64}$/)
    .nullable(),
});
export type GatewayProcessConfig = z.infer<typeof GatewayProcessConfigSchema>;

export class GatewayProcessConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "GatewayProcessConfigError";
  }
}

/**
 * The gateway's configuration from its environment. Throws, naming the settings that
 * are missing or unusable and never their values, so the process refuses to start.
 */
export async function readGatewayProcessConfig(
  env: Readonly<Record<string, string | undefined>>,
): Promise<GatewayProcessConfig> {
  const [listenHost, listenPort] = splitListen(env[ENV.listen] ?? DEFAULT_LISTEN);
  const parsed = GatewayProcessConfigSchema.safeParse({
    publicOrigin: env[ENV.publicOrigin],
    googleClientId: env[ENV.googleClientId],
    googleClientSecret: await secretOf(env, ENV.googleClientSecret),
    linkCredential: await secretOf(env, ENV.linkCredential),
    linkSocketPath: env[ENV.linkSocket],
    listenHost,
    listenPort,
    clientAddressHeader:
      env[ENV.clientAddressHeader]?.toLowerCase() ||
      (isSwitchedOn(env[ENV.trustCloudflare]) ? CLOUDFLARE_ADDRESS_HEADER : null),
  });
  if (!parsed.success) {
    const settings = [...new Set(parsed.error.issues.map((issue) => String(issue.path[0])))];
    throw new GatewayProcessConfigError(
      `The share gateway cannot start: missing or unusable ${settings.join(", ")}`,
    );
  }
  if (!path.isAbsolute(parsed.data.linkSocketPath) || parsed.data.linkSocketPath.includes(":"))
    throw new GatewayProcessConfigError(
      "The share gateway cannot start: the link socket path must be absolute, without colons",
    );
  const isDirect = isSwitchedOn(env[ENV.directNoProxy]);
  if (isDirect && parsed.data.clientAddressHeader !== null)
    throw new GatewayProcessConfigError(
      `The share gateway cannot start: ${ENV.directNoProxy} says no proxy is in front, yet a client address header is configured. Set one or the other`,
    );
  // The header is believed from a loopback peer only, and a gateway that listens
  // elsewhere is reached by other peers. It would then be ignored without a word, and
  // the operator would believe addresses were being read from it.
  if (parsed.data.clientAddressHeader !== null && !isLoopback(parsed.data.listenHost))
    throw new GatewayProcessConfigError(
      `The share gateway cannot start: a client address header is configured, and it is read only from a tunnel or proxy on this machine, yet ${ENV.listen} is not a loopback address. Listen on 127.0.0.1, or remove the header setting`,
    );
  // Every limit here is per client network. Behind a tunnel or proxy on this machine
  // every visitor arrives from 127.0.0.1, so without the header the whole internet is
  // one client and a single sender can lock everyone else out.
  if (isLoopback(parsed.data.listenHost) && parsed.data.clientAddressHeader === null && !isDirect)
    throw new GatewayProcessConfigError(
      `The share gateway cannot start: it listens on a loopback address, so a tunnel or proxy is in front and every visitor would count as one client. Set ${ENV.trustCloudflare}=1 behind a Cloudflare Tunnel, ${ENV.clientAddressHeader} to the header another proxy sets, or ${ENV.directNoProxy}=1 when browsers on this machine connect directly`,
    );
  return parsed.data;
}

function isSwitchedOn(value: string | undefined): boolean {
  return value === "1" || value === "true";
}

/** A secret from `NAME`, or from the private file `NAME_FILE` names. Undefined when neither is set. */
async function secretOf(
  env: Readonly<Record<string, string | undefined>>,
  name: string,
): Promise<string | undefined> {
  const filePath = env[`${name}_FILE`];
  if (filePath === undefined || filePath === "") return env[name] || undefined;
  try {
    const stats = await lstat(filePath);
    const isPrivate = process.platform === "win32" || (stats.mode & 0o077) === 0;
    if (!stats.isFile() || !isPrivate || stats.size > SECRET_FILE_BYTES_LIMIT) return undefined;
    return (await readFile(filePath, "utf8")).trim() || undefined;
  } catch {
    // Unreadable is the same as missing. The error would name the path and nothing more useful.
    return undefined;
  }
}

function splitListen(value: string): [string | undefined, number | undefined] {
  const separator = value.lastIndexOf(":");
  if (separator < 1) return [undefined, undefined];
  const host = value.slice(0, separator).replace(/^\[(.*)\]$/, "$1");
  const port = /^\d{1,5}$/.test(value.slice(separator + 1))
    ? Number(value.slice(separator + 1))
    : undefined;
  return [host, port];
}

export interface GatewayProcessLog {
  (message: string, fields?: Readonly<Record<string, string | number>>): void;
}

export interface GatewayProcess {
  /** The port actually bound, for a configuration that asked for port 0. */
  port: number;
  close(): Promise<void>;
}

/** Builds the gateway and starts listening. Rejects when it cannot. */
export async function startGatewayProcess(
  config: GatewayProcessConfig,
  log: GatewayProcessLog,
): Promise<GatewayProcess> {
  const link = new GatewayLinkClient({
    connect: () => connectShareLink(config.linkSocketPath),
    credential: config.linkCredential,
    timers: systemTimers,
    now: Date.now,
  });
  // NOT BUILT: the Cloudflare Access assertion gate. No verifier ships, so it stays off.
  const gateway = new GatewayServer(
    {
      publicOrigin: config.publicOrigin,
      google: { clientId: config.googleClientId, clientSecret: config.googleClientSecret },
      cloudflareAccess: null,
    },
    {
      link,
      fetch: (url, request) => fetch(url, request),
      now: Date.now,
      randomBytes,
      timers: systemTimers,
    },
  );
  const sockets = new WebSocketServer({
    noServer: true,
    perMessageDeflate: false,
    maxPayload: CHANNEL_DATA_TO_DAEMON_LIMIT,
  });
  // Said once. Every request would repeat it, and a stranger can cause it at will when
  // the proxy in front passes the header through.
  let hasWarnedOfHeader = false;
  const warnOfHeader = () => {
    if (hasWarnedOfHeader) return;
    hasWarnedOfHeader = true;
    log(
      "The client address header was missing or not an address; the proxy's own address is used for that request, so its visitors share one limit",
    );
  };
  const requestOf = (request: IncomingMessage) =>
    gatewayRequest(request, config.clientAddressHeader, warnOfHeader);
  const guest = await readGuestAssets();
  if (!guest) log("Guest page is not built; signed-in guests see a notice instead");
  const pages: GatewayPages = { guest, publicOrigin: config.publicOrigin };

  const server = createServer((request, response) => {
    // No route reads a body. Whatever was sent is discarded unread.
    request.resume();
    answer(gateway, pages, requestOf(request), response).catch((error: unknown) => {
      // Only the name: an error can quote a request, and the token request holds the secret.
      log("Request failed", { error: nameOf(error) });
      if (response.headersSent) response.destroy();
      else response.writeHead(500, Object.fromEntries(SECURITY_HEADERS)).end();
    });
  });
  server.requestTimeout = REQUEST_TIMEOUT_MS;
  server.headersTimeout = HEADERS_TIMEOUT_MS;
  server.on("upgrade", (request, socket, head) => {
    socket.on("error", () => socket.destroy());
    upgrade({ gateway, sockets, request, gatewayRequest: requestOf(request), socket, head }).catch(
      (error: unknown) => {
        log("Upgrade failed", { error: nameOf(error) });
        socket.destroy();
      },
    );
  });

  await listen(server, config);
  link.start();
  const address = server.address();
  const port = typeof address === "object" && address !== null ? address.port : config.listenPort;
  log("Share gateway listening", { origin: config.publicOrigin, host: config.listenHost, port });
  return {
    port,
    close: async () => {
      link.stop();
      for (const ws of sockets.clients) ws.terminate();
      sockets.close();
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      });
    },
  };
}

function listen(server: Server, config: GatewayProcessConfig): Promise<void> {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(config.listenPort, config.listenHost, () => {
      server.off("error", reject);
      resolve();
    });
  });
}

function gatewayRequest(
  request: IncomingMessage,
  header: string | null,
  warnOfHeader: () => void,
): GatewayRequest {
  return {
    method: request.method ?? "",
    url: request.url ?? "",
    headers: request.headers,
    clientAddress: clientAddressOf(request, header, warnOfHeader),
  };
}

/**
 * The browser's address. The forwarding header counts only when the operator named it
 * and the peer is this machine, where the tunnel connector or proxy runs; from any
 * other peer it is a value the caller chose.
 *
 * Of a list, the last address counts: a proxy appends the peer it saw, and everything
 * before that came from the caller.
 */
function clientAddressOf(
  request: IncomingMessage,
  header: string | null,
  warnOfHeader: () => void,
): string | null {
  const peer = request.socket.remoteAddress ?? null;
  if (header === null || peer === null || !isLoopback(peer)) return peer;
  const value = request.headers[header];
  const last = (Array.isArray(value) ? value.join(",") : (value ?? "")).split(",").at(-1);
  const forwarded = forwardedAddress(last?.trim() ?? "");
  if (forwarded === null) warnOfHeader();
  return forwarded ?? peer;
}

/**
 * The address in one forwarded value, or null. Some proxies add the port or put an
 * IPv6 address in brackets: `203.0.113.7:51234`, `[2001:db8::1]`, `[2001:db8::1]:443`.
 */
export function forwardedAddress(value: string): string | null {
  const bracketed = /^\[([^\]]+)\](?::\d{1,5})?$/.exec(value);
  const withPort = /^(\d{1,3}(?:\.\d{1,3}){3}):\d{1,5}$/.exec(value);
  const address = bracketed?.[1] ?? withPort?.[1] ?? value;
  return isIP(address) !== 0 ? address : null;
}

function isLoopback(address: string): boolean {
  const plain = address.toLowerCase().replace(/^::ffff:/, "");
  return plain === "::1" || plain === "localhost" || plain.startsWith("127.");
}

async function answer(
  gateway: GatewayServer,
  pages: GatewayPages,
  request: GatewayRequest,
  response: ServerResponse,
): Promise<void> {
  const decided = await gateway.handleRequest(request);
  // A 404 passed the gateway's host and access checks, so a page may stand in for it.
  const page = decided.status === 404 ? staticPage(request, pages) : null;
  writeResponse(response, page ?? decided);
}

/** Sends every header in the list; a name that repeats, such as Set-Cookie, goes out repeated. */
function writeResponse(response: ServerResponse, decided: GatewayResponse): void {
  const headers = new Map<string, string[]>();
  for (const [name, value] of decided.headers)
    headers.set(name, [...(headers.get(name) ?? []), value]);
  for (const [name, values] of headers) response.setHeader(name, values);
  response.writeHead(decided.status).end(decided.body);
}

const SIGN_IN_PAGE = pageOf(
  "Sign in",
  '<p>This page is shared with invited people only.</p><p><a href="/auth/start">Sign in with Google</a></p>',
);
// Shown to a session cookie's holder when the guest page was not built.
const SIGNED_IN_PAGE = pageOf(
  "Signed in",
  '<p>You are signed in. The reading page is not installed on this share address.</p><form method="post" action="/auth/sign-out"><button type="submit">Sign out</button></form>',
);
const NO_ACCESS_PAGE = pageOf(
  "No access",
  '<p>You do not have access. Ask the person who invited you for a new invitation link.</p><p><a href="/auth/start">Sign in with another account</a></p>',
);

/**
 * The guest's reading page: fixed markup around the bundled script and style sheet
 * (guest/guest-client.ts). The sign-out form is in the markup, so it works when the
 * script does not.
 */
const GUEST_PAGE =
  '<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Shared with you</title><link rel="stylesheet" href="/guest.css"></head><body><header><h1>Shared with you</h1><form method="post" action="/auth/sign-out"><button type="submit">Sign out</button></form></header><main id="app"><noscript>This page needs JavaScript to show what is shared with you.</noscript></main><script src="/guest.js" defer></script></body></html>';
const GUEST_SCRIPT_PATH = "/guest.js";
const GUEST_STYLE_PATH = "/guest.css";
const GUEST_ASSET_BYTES_LIMIT = 1024 * 1024;
// Beside the compiled gateway, and beside the source when it runs unbuilt.
const GUEST_ASSET_DIRECTORIES = [
  "../../../../server/share-guest/",
  "../../../../dist/server/share-guest/",
];

/** The bundled guest page: scripts/build-share-guest.mjs writes both files. */
export interface GuestAssets {
  script: string;
  style: string;
}

export interface GatewayPages {
  /** Null when the bundle is missing; a signed-in guest then sees a notice. */
  guest: GuestAssets | null;
  publicOrigin: string;
}

/** Reads the bundle once. Null when it was never built. */
export async function readGuestAssets(): Promise<GuestAssets | null> {
  for (const relative of GUEST_ASSET_DIRECTORIES) {
    const directory = fileURLToPath(new URL(relative, import.meta.url));
    try {
      const [script, style] = await Promise.all([
        readFile(path.join(directory, "guest.js"), "utf8"),
        readFile(path.join(directory, "guest.css"), "utf8"),
      ]);
      if (script.length <= GUEST_ASSET_BYTES_LIMIT && style.length <= GUEST_ASSET_BYTES_LIMIT)
        return { script, style };
    } catch {
      // Not in this layout. The next one is tried.
    }
  }
  return null;
}

/**
 * The guest page's policy. Script and style come from this origin's two files; no
 * inline script or style runs, so text a thread carries cannot become code even if the
 * page's own escaping failed. The page may connect to this origin's socket and nowhere
 * else, so it cannot send what it reads to another site. The socket is named
 * explicitly because not every browser reads 'self' as covering wss.
 */
export function guestPagePolicy(publicOrigin: string): string {
  const socketOrigin = `wss://${new URL(publicOrigin).host}`;
  return `default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self' ${socketOrigin}; base-uri 'none'; form-action 'self'; frame-ancestors 'none'`;
}

/**
 * The entrypoint's own pages. Fixed text: nothing from the request is written into one.
 *
 * The guest page and its two files hold no credential and nothing about the Host, and
 * the same bytes go to every caller. The page is still kept for a session cookie's
 * holder: a signed-out visitor has nothing to read with it. Holding a cookie proves
 * nothing here. Whether the session stands is the daemon's answer when the socket opens.
 */
export function staticPage(request: GatewayRequest, pages: GatewayPages): GatewayResponse | null {
  if (request.method !== "GET") return null;
  const pathname = request.url.split("?", 1)[0];
  if (pathname === "/no-access") return htmlResponse(403, NO_ACCESS_PAGE);
  if (pages.guest && pathname === GUEST_SCRIPT_PATH)
    return assetResponse(pages.guest.script, "text/javascript; charset=utf-8");
  if (pages.guest && pathname === GUEST_STYLE_PATH)
    return assetResponse(pages.guest.style, "text/css; charset=utf-8");
  if (pathname !== "/") return null;
  const cookies = request.headers.cookie;
  const hasSession = typeof cookies === "string" && cookies.includes(`${SESSION_COOKIE}=`);
  if (!hasSession) return htmlResponse(200, SIGN_IN_PAGE);
  // Both hold the sign-out form, so they must keep their origin on a POST.
  return pages.guest
    ? formPage(GUEST_PAGE, guestPagePolicy(pages.publicOrigin))
    : formPage(SIGNED_IN_PAGE);
}

function assetResponse(body: string, contentType: string): GatewayResponse {
  return { status: 200, headers: [...SECURITY_HEADERS, ["Content-Type", contentType]], body };
}

function pageOf(title: string, body: string): string {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>${title}</title></head><body><h1>${title}</h1>${body}</body></html>`;
}

function htmlResponse(status: number, body: string): GatewayResponse {
  return {
    status,
    headers: [...SECURITY_HEADERS, ["Content-Type", "text/html; charset=utf-8"]],
    body,
  };
}

interface UpgradeAttempt {
  gateway: GatewayServer;
  sockets: WebSocketServer;
  request: IncomingMessage;
  gatewayRequest: GatewayRequest;
  socket: Duplex;
  head: Buffer;
}

async function upgrade(attempt: UpgradeAttempt): Promise<void> {
  const { gateway, sockets, request, socket, head } = attempt;
  const decision = await gateway.handleUpgrade(attempt.gatewayRequest);
  if (!decision.accepted) {
    socket.end(rawResponse(decision.response));
    return;
  }
  // The daemon's channel is open. It is released unless the handshake completes.
  let isAttached = false;
  socket.once("close", () => {
    if (!isAttached) decision.abandon();
  });
  if (socket.destroyed) {
    decision.abandon();
    return;
  }
  sockets.handleUpgrade(request, socket, head, (ws) => {
    isAttached = true;
    decision.attach(browserSocket(ws));
  });
}

/** A refusal written by hand, because the connection never became an HTTP response. */
function rawResponse(decided: GatewayResponse): string {
  const body = Buffer.from(decided.body, "utf8");
  const lines = [
    `HTTP/1.1 ${decided.status} Refused`,
    ...decided.headers.map(([name, value]) => `${name}: ${value}`),
    `Content-Length: ${body.byteLength}`,
    "Connection: close",
    "",
    decided.body,
  ];
  return lines.join("\r\n");
}

function browserSocket(ws: WebSocket): BrowserSocket {
  // An error is always followed by close; without a listener it would be thrown.
  ws.on("error", () => ws.terminate());
  return {
    send: (text) => ws.send(text),
    close: (code, reason) => ws.close(code, reason),
    onMessage: (listener) => {
      ws.on("message", (data, isBinary) => listener(isBinary ? null : textOf(data)));
    },
    onClose: (listener) => {
      ws.on("close", () => listener());
    },
    bufferedAmount: () => ws.bufferedAmount,
  };
}

function textOf(data: RawData): string {
  if (Array.isArray(data)) return Buffer.concat(data).toString("utf8");
  return Buffer.isBuffer(data) ? data.toString("utf8") : Buffer.from(data).toString("utf8");
}

function nameOf(error: unknown): string {
  return error instanceof Error ? error.name : "unknown";
}
