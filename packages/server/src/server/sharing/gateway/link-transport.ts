import { chmod, lstat, mkdir, rm } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { connect } from "node:net";
import path from "node:path";
import { WebSocket, WebSocketServer, type RawData } from "ws";
import type { DaemonLinkTransport } from "./daemon-link.js";
import type { GatewayLinkTransport } from "./gateway-server.js";
import { GATEWAY_LINK_MESSAGE_BYTES_LIMIT } from "./link-protocol.js";

/**
 * Both ends of the wire the gateway link runs on: WebSocket text frames over a Unix
 * domain socket (README.md in this directory, "Daemon-side link endpoint").
 *
 * A Unix socket, not a loopback port, because a port is open to every local account
 * and every browser tab that can be talked into a request, while a socket file is
 * open only to the accounts its mode and its directory admit. The gateway credential
 * in `link.hello` is still required; the file mode is the first gate, not the only one.
 *
 * This module imports nothing of the daemon, so the gateway process can load it.
 */

/** README: 256 KiB is enough for anything the gateway sends. */
const DAEMON_INCOMING_BYTES_LIMIT = 256 * 1024;
const HANDSHAKE_TIMEOUT_MS = 10_000;
const STALE_PROBE_TIMEOUT_MS = 1_000;
// One gateway, plus a reconnect that overlaps the link it replaces, plus probes.
const CONNECTIONS_LIMIT = 16;
const PRIVATE_DIRECTORY_MODE = 0o700;

export interface ShareLinkAcceptor {
  accept(transport: DaemonLinkTransport): void;
}

export interface ShareLinkListenerOptions {
  /** Absolute path of the socket file. */
  socketPath: string;
  /** 0o600, or 0o660 for a gateway under its own account. */
  socketMode: number;
  endpoint: ShareLinkAcceptor;
}

export class ShareLinkListenError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ShareLinkListenError";
  }
}

/** The daemon's listener. Every connection that completes the upgrade goes to the endpoint. */
export class ShareLinkListener {
  private server: Server | null = null;
  private sockets: WebSocketServer | null = null;

  constructor(private readonly options: ShareLinkListenerOptions) {}

  async start(): Promise<void> {
    if (this.server) return;
    const { socketPath, socketMode, endpoint } = this.options;
    // Created private when missing. An existing directory keeps the mode its owner chose.
    await mkdir(path.dirname(socketPath), { recursive: true, mode: PRIVATE_DIRECTORY_MODE });
    await removeStaleSocket(socketPath);

    // The link carries text and nothing is gained by compressing it across one machine.
    const sockets = new WebSocketServer({
      noServer: true,
      perMessageDeflate: false,
      maxPayload: DAEMON_INCOMING_BYTES_LIMIT,
    });
    const server = createServer((_request, response) => {
      response.writeHead(404).end();
    });
    server.maxConnections = CONNECTIONS_LIMIT;
    server.headersTimeout = HANDSHAKE_TIMEOUT_MS;
    server.on("upgrade", (request, socket, head) => {
      sockets.handleUpgrade(request, socket, head, (ws) => endpoint.accept(daemonTransport(ws)));
    });
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(socketPath, () => {
        server.off("error", reject);
        resolve();
      });
    });
    // The socket is created with the process umask and narrowed here. Until then the
    // credential alone guards it, as it would on a loopback port.
    await chmod(socketPath, socketMode);
    this.server = server;
    this.sockets = sockets;
  }

  /** Stops listening and removes the socket file. The endpoint closes its own links. */
  async close(): Promise<void> {
    const { server, sockets } = this;
    if (!server || !sockets) return;
    this.server = null;
    this.sockets = null;
    for (const ws of sockets.clients) ws.terminate();
    sockets.close();
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections();
    });
    // Node removes the file of a pipe server it closes; this covers a platform that does not.
    await rm(this.options.socketPath, { force: true });
  }
}

/**
 * Removes a socket file nothing answers on, left by a daemon that did not shut down.
 * A file that is not a socket, or a socket something answers on, is left alone and
 * the start fails: it belongs to someone else.
 */
async function removeStaleSocket(socketPath: string): Promise<void> {
  let stats;
  try {
    stats = await lstat(socketPath);
  } catch (error) {
    if (codeOf(error) === "ENOENT") return;
    throw error;
  }
  if (!stats.isSocket())
    throw new ShareLinkListenError("The share link socket path holds something that is no socket");
  if (await somethingAnswers(socketPath))
    throw new ShareLinkListenError("Another process is listening on the share link socket");
  await rm(socketPath, { force: true });
}

/** True unless the connection is refused outright, which is what a dead socket file does. */
function somethingAnswers(socketPath: string): Promise<boolean> {
  return new Promise((resolve) => {
    const probe = connect(socketPath);
    const settle = (answers: boolean) => {
      probe.destroy();
      resolve(answers);
    };
    probe.setTimeout(STALE_PROBE_TIMEOUT_MS, () => settle(true));
    probe.once("connect", () => settle(true));
    probe.once("error", (error) => {
      const code = codeOf(error);
      settle(code !== "ECONNREFUSED" && code !== "ENOENT");
    });
  });
}

function daemonTransport(ws: WebSocket): DaemonLinkTransport {
  // An error is always followed by close; without a listener it would be thrown.
  ws.on("error", () => ws.terminate());
  return {
    send: (text) => sendText(ws, text),
    close: () => ws.close(),
    onMessage: (listener) => {
      ws.on("message", (data, isBinary) => listener(isBinary ? null : textOf(data)));
    },
    onClose: (listener) => {
      ws.on("close", () => listener());
    },
    bufferedAmount: () => ws.bufferedAmount,
  };
}

/**
 * The gateway's `connect` for `GatewayLinkClient`: one WebSocket to the daemon's link
 * socket. Rejects when the daemon is not there; the client retries with backoff.
 */
export function connectShareLink(socketPath: string): Promise<GatewayLinkTransport> {
  return new Promise((resolve, reject) => {
    // `ws` reads everything up to the first colon after the scheme as the socket path.
    if (!path.isAbsolute(socketPath) || socketPath.includes(":")) {
      reject(new ShareLinkListenError("The share link socket path is not usable"));
      return;
    }
    const ws = new WebSocket(`ws+unix:${socketPath}:/`, {
      perMessageDeflate: false,
      maxPayload: GATEWAY_LINK_MESSAGE_BYTES_LIMIT,
      handshakeTimeout: HANDSHAKE_TIMEOUT_MS,
    });
    ws.once("error", reject);
    ws.once("open", () => {
      ws.off("error", reject);
      ws.on("error", () => ws.terminate());
      resolve({
        send: (text) => sendText(ws, text),
        close: () => ws.close(),
        onMessage: (listener) => {
          ws.on("message", (data, isBinary) => {
            // The daemon sends text only. Anything else is not the daemon's link.
            if (isBinary) ws.terminate();
            else listener(textOf(data));
          });
        },
        onClose: (listener) => {
          ws.on("close", () => listener());
        },
      });
    });
  });
}

/** `ws` reports a send on a closed socket only to a callback; both ends expect a throw. */
function sendText(ws: WebSocket, text: string): void {
  if (ws.readyState !== WebSocket.OPEN) throw new Error("The share link connection is not open");
  ws.send(text);
}

function textOf(data: RawData): string {
  if (Array.isArray(data)) return Buffer.concat(data).toString("utf8");
  return Buffer.isBuffer(data) ? data.toString("utf8") : Buffer.from(data).toString("utf8");
}

function codeOf(error: unknown): string | null {
  return error instanceof Error && "code" in error && typeof error.code === "string"
    ? error.code
    : null;
}
