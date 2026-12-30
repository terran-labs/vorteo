import { createHash, timingSafeEqual } from "node:crypto";
import { isIP } from "node:net";
import { z } from "zod";
import {
  CHANNEL_DATA_TO_DAEMON_LIMIT,
  DaemonToGatewayFrameSchema,
  GATEWAY_LINK_PROTOCOL_VERSION,
  type DaemonToGatewayFrame,
  type GatewayChannelCloseReason,
  type GatewaySignInBeginResult,
  type GatewaySignInCompleteResult,
  type GatewayToDaemonFrame,
} from "./link-protocol.js";

/**
 * The share gateway (docs/sharing.md, "Gateway"): the only process on the public
 * hostname. It runs the Google redirect, keeps the browser's cookies and relays
 * session frames. It decides nothing about people: the daemon issues the nonce,
 * verifies the ID token, creates the session and admits each channel.
 *
 * Its only secrets are the Google client secret and the link credential. It holds no
 * roster, no grants and no signing key, and it never learns a person ID.
 */

export const SESSION_COOKIE = "__Host-vorteo-share";
export const SIGN_IN_STATE_COOKIE = "__Host-vorteo-share-signin";
/** Holds an invitation token between the invitation page and the sign-in start. */
export const INVITE_COOKIE = "__Host-vorteo-share-invite";

// Confirm both against https://accounts.google.com/.well-known/openid-configuration
// when deploying; they are configurable for that reason.
const GOOGLE_AUTHORIZATION_ENDPOINT = "https://accounts.google.com/o/oauth2/v2/auth";
const GOOGLE_TOKEN_ENDPOINT = "https://oauth2.googleapis.com/token";

const JOIN_PATH = "/join";
const JOIN_SCRIPT_PATH = "/join.js";
const INVITE_PATH = "/auth/invite";
const INVITE_HEADER = "x-vorteo-invite";
const SIGN_IN_PATH = "/auth/start";
const CALLBACK_PATH = "/auth/callback";
const SIGN_OUT_PATH = "/auth/sign-out";
const SOCKET_PATH = "/ws";
const CLOUDFLARE_ACCESS_HEADER = "cf-access-jwt-assertion";

const STATE_BYTES = 32;
const VERIFIER_BYTES = 32;
const BUCKET_SALT_BYTES = 32;
// The daemon's nonce lives ten minutes; the state cookie never outlives it.
const SIGN_IN_STATE_SECONDS_LIMIT = 600;
// The daemon's sessions last twelve hours. A longer answer is a daemon fault, and the
// cookie is cut to a day rather than trusted.
const SESSION_SECONDS_LIMIT = 24 * 60 * 60;
// Long enough to press the button on the page that follows; the invitation itself
// lives on at the daemon.
const INVITE_SECONDS = 600;
const AUTHORIZATION_CODE_LIMIT = 2048;
const TOKEN_RESPONSE_LIMIT = 64 * 1024;
const TOKEN_EXCHANGE_TIMEOUT_MS = 10_000;
const ASSERTION_LIMIT = 8192;
const LIMITER_KEYS_LIMIT = 10_000;
const MINUTE_MS = 60_000;

const HANDSHAKE_TIMEOUT_MS = 10_000;
const REQUEST_TIMEOUT_MS = 15_000;
const PING_INTERVAL_MS = 20_000;
const RETRY_FLOOR_MS = 1_000;
const RETRY_CEILING_MS = 30_000;
// Everything browsers can make the gateway send the daemon, across all channels.
// Normal use by a full house of readers is a small fraction of this.
const LINK_FRAMES_PER_WINDOW = 2_000;
const LINK_FRAME_WINDOW_MS = 10_000;

// WebSocket close codes towards the browser.
const CLOSE_UNSUPPORTED_DATA = 1003;
const CLOSE_POLICY = 1008;
const CLOSE_TOO_LARGE = 1009;
const CLOSE_TRY_AGAIN = 1013;
const CLOSE_SESSION_ENDED = 4403;

const BASE64URL_SECRET = /^[A-Za-z0-9_-]{43}$/;
// Same shape the link accepts for a secret, so a cookie that cannot be one never
// reaches the daemon.
const SECRET = /^[A-Za-z0-9._-]{1,128}$/;
// Exactly what the daemon mints. Anything else in the session cookie is not worth a
// question to the daemon.
const SESSION_TOKEN = /^pvss\.[A-Za-z0-9_-]{43}$/;
const IPV4_MAPPED = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i;

/** On every response, the entrypoint's own pages included. */
export const SECURITY_HEADERS: ReadonlyArray<readonly [string, string]> = [
  ["Cache-Control", "no-store"],
  [
    "Content-Security-Policy",
    "default-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
  ],
  ["X-Content-Type-Options", "nosniff"],
  ["X-Frame-Options", "DENY"],
  ["Referrer-Policy", "no-referrer"],
  ["Cross-Origin-Opener-Policy", "same-origin"],
  ["Cross-Origin-Resource-Policy", "same-origin"],
  ["Strict-Transport-Security", "max-age=31536000"],
];

export interface GatewayTimers {
  /** Runs `run` once after `delayMs`. The returned function cancels it. */
  set(run: () => void, delayMs: number): () => void;
}

export const systemTimers: GatewayTimers = {
  set(run, delayMs) {
    const timer = setTimeout(run, delayMs);
    timer.unref?.();
    return () => clearTimeout(timer);
  },
};

/** One connection to the daemon's link endpoint. Text messages only. */
export interface GatewayLinkTransport {
  /** Throws when the connection is no longer open. */
  send(text: string): void;
  close(): void;
  onMessage(listener: (text: string) => void): void;
  onClose(listener: () => void): void;
}

export interface GatewayLinkOptions {
  connect: () => Promise<GatewayLinkTransport>;
  /** Presented once per connection in `link.hello`. Never logged. */
  credential: string;
  timers: GatewayTimers;
  now: () => number;
  /**
   * The most frames per window this client sends on behalf of browsers, whatever the
   * number of channels. Defaults to 2,000 per 10 seconds.
   */
  framesPerWindow?: number;
  frameWindowMs?: number;
}

/**
 * Why a channel ended: the daemon's reason, the link going away, or the link's total
 * frame allowance being spent.
 */
export type GatewayChannelEnd = GatewayChannelCloseReason | "link_down" | "link_busy";

export interface GatewayChannelHandlers {
  onData(data: string): void;
  onClose(reason: GatewayChannelEnd): void;
}

export interface GatewayChannel {
  send(data: string): void;
  close(reason: GatewayChannelCloseReason): void;
}

export interface GatewaySignInCompletion {
  nonce: string;
  idToken: string;
  inviteToken: string | null;
}

/**
 * The link is not ready, its frame allowance is spent, or a request on it got no
 * usable answer. Every caller fails closed.
 */
export class GatewayLinkDownError extends Error {
  constructor() {
    super("The gateway link to the daemon is down");
    this.name = "GatewayLinkDownError";
  }
}

interface PendingRequest {
  /** False when the frame is not the reply this request expects. */
  settle(frame: ResultFrame): boolean;
  fail(): void;
}

interface LinkConnection {
  transport: GatewayLinkTransport;
  isReady: boolean;
  lastSeenMs: number;
  /** The handshake deadline until ready, the next ping afterwards. */
  cancelTimer: () => void;
}

type ResultFrame = Extract<DaemonToGatewayFrame, { requestId: string }>;

/**
 * The gateway's end of the multiplexed link. It redials with backoff for as long as
 * it is started. While the link is down every request rejects with
 * `GatewayLinkDownError`, and a link that closes ends every channel it carried: the
 * daemon drops the link's nonces and sessions at that moment too.
 */
export class GatewayLinkClient {
  private connection: LinkConnection | null = null;
  private readonly pending = new Map<string, PendingRequest>();
  private readonly channels = new Map<string, GatewayChannelHandlers>();
  private isStarted = false;
  private lastId = 0;
  private retryDelayMs = RETRY_FLOOR_MS;
  private cancelRetry: () => void = doNothing;
  private windowStartedAtMs = 0;
  private framesInWindow = 0;

  constructor(private readonly options: GatewayLinkOptions) {}

  start(): void {
    if (this.isStarted) return;
    this.isStarted = true;
    void this.dial();
  }

  stop(): void {
    this.isStarted = false;
    this.cancelRetry();
    if (this.connection) this.drop(this.connection);
  }

  isUp(): boolean {
    return this.connection?.isReady === true;
  }

  beginSignIn(bucket: string): Promise<GatewaySignInBeginResult> {
    return this.request<GatewaySignInBeginResult>(
      (requestId) => ({ type: "sign_in.begin", requestId, bucket }),
      (frame) => (frame.type === "sign_in.begin.result" ? frame.result : undefined),
    );
  }

  completeSignIn(completion: GatewaySignInCompletion): Promise<GatewaySignInCompleteResult> {
    const { nonce, idToken, inviteToken } = completion;
    return this.request<GatewaySignInCompleteResult>(
      (requestId) => ({
        type: "sign_in.complete",
        requestId,
        nonce,
        idToken,
        ...(inviteToken === null ? {} : { inviteToken }),
      }),
      (frame) => (frame.type === "sign_in.complete.result" ? frame.result : undefined),
    );
  }

  /** Null when the daemon refused the session token. It gives no reason. */
  openChannel(
    sessionToken: string,
    handlers: GatewayChannelHandlers,
  ): Promise<GatewayChannel | null> {
    const channelId = `c${++this.lastId}`;
    return this.request<GatewayChannel | null>(
      (requestId) => ({ type: "channel.open", requestId, channelId, sessionToken }),
      (frame) => {
        if (frame.type !== "channel.open.result" || frame.channelId !== channelId) return undefined;
        if (frame.status === "refused") return null;
        this.channels.set(channelId, handlers);
        return this.channelOf(channelId);
      },
    );
  }

  /** Best effort. A link that is down has already ended every session it created. */
  endSession(sessionToken: string): void {
    const connection = this.connection;
    if (connection?.isReady && this.takeFrame())
      this.write(connection, { type: "session.end", sessionToken });
  }

  /**
   * Counts one frame sent for a browser against the link's allowance. Hello, ping and
   * channel closes are not counted: there is one close per open at most, so the total
   * towards the daemon stays under twice the allowance plus pings.
   */
  private takeFrame(): boolean {
    const nowMs = this.options.now();
    const windowMs = this.options.frameWindowMs ?? LINK_FRAME_WINDOW_MS;
    if (nowMs - this.windowStartedAtMs >= windowMs) {
      this.windowStartedAtMs = nowMs;
      this.framesInWindow = 0;
    }
    if (this.framesInWindow >= (this.options.framesPerWindow ?? LINK_FRAMES_PER_WINDOW))
      return false;
    this.framesInWindow += 1;
    return true;
  }

  private channelOf(channelId: string): GatewayChannel {
    return {
      send: (data) => {
        const connection = this.connection;
        const handlers = this.channels.get(channelId);
        if (!connection?.isReady || !handlers) return;
        if (this.takeFrame()) {
          this.write(connection, { type: "channel.data", channelId, data });
          return;
        }
        // A session frame cannot be dropped unseen, so the channel that hit the link's
        // total ends and its browser reconnects.
        this.channels.delete(channelId);
        this.write(connection, { type: "channel.close", channelId, reason: "limit" });
        handlers.onClose("link_busy");
      },
      close: (reason) => {
        if (!this.channels.delete(channelId)) return;
        const connection = this.connection;
        if (connection?.isReady)
          this.write(connection, { type: "channel.close", channelId, reason });
      },
    };
  }

  private request<Result>(
    frameFor: (requestId: string) => GatewayToDaemonFrame,
    read: (frame: ResultFrame) => Result | undefined,
  ): Promise<Result> {
    const connection = this.connection;
    if (!connection?.isReady || !this.takeFrame())
      return Promise.reject(new GatewayLinkDownError());
    const requestId = `r${++this.lastId}`;
    return new Promise<Result>((resolve, reject) => {
      const cancelTimeout = this.options.timers.set(() => {
        if (this.pending.delete(requestId)) reject(new GatewayLinkDownError());
      }, REQUEST_TIMEOUT_MS);
      this.pending.set(requestId, {
        settle: (frame) => {
          cancelTimeout();
          const result = read(frame);
          if (result === undefined) {
            reject(new GatewayLinkDownError());
            return false;
          }
          resolve(result);
          return true;
        },
        fail: () => {
          cancelTimeout();
          reject(new GatewayLinkDownError());
        },
      });
      this.write(connection, frameFor(requestId));
    });
  }

  private async dial(): Promise<void> {
    let transport: GatewayLinkTransport;
    try {
      transport = await this.options.connect();
    } catch {
      // Whatever kept the connection from opening, the answer is the same: stay down
      // and try again later.
      this.retryLater();
      return;
    }
    if (!this.isStarted) {
      transport.close();
      return;
    }
    const connection: LinkConnection = {
      transport,
      isReady: false,
      lastSeenMs: this.options.now(),
      cancelTimer: doNothing,
    };
    connection.cancelTimer = this.options.timers.set(
      () => this.drop(connection),
      HANDSHAKE_TIMEOUT_MS,
    );
    this.connection = connection;
    transport.onMessage((text) => this.receive(connection, text));
    transport.onClose(() => this.closed(connection));
    this.write(connection, {
      type: "link.hello",
      protocolVersion: GATEWAY_LINK_PROTOCOL_VERSION,
      credential: this.options.credential,
    });
  }

  private receive(connection: LinkConnection, text: string): void {
    if (this.connection !== connection) return;
    const frame = readDaemonFrame(text);
    // A frame outside the protocol means the other end is not the daemon this gateway
    // was built for. Nothing it says afterwards is acted on.
    if (!frame) {
      this.drop(connection);
      return;
    }
    connection.lastSeenMs = this.options.now();
    if (!connection.isReady) {
      if (frame.type !== "link.ready") {
        this.drop(connection);
        return;
      }
      connection.cancelTimer();
      connection.isReady = true;
      this.retryDelayMs = RETRY_FLOOR_MS;
      this.schedulePing(connection);
      return;
    }
    switch (frame.type) {
      case "link.ready":
        this.drop(connection);
        return;
      case "link.pong":
        return;
      case "channel.data":
        this.channels.get(frame.channelId)?.onData(frame.data);
        return;
      case "channel.close": {
        const handlers = this.channels.get(frame.channelId);
        this.channels.delete(frame.channelId);
        handlers?.onClose(frame.reason);
        return;
      }
      default:
        this.settle(connection, frame);
    }
  }

  private settle(connection: LinkConnection, frame: ResultFrame): void {
    const pending = this.pending.get(frame.requestId);
    if (!pending) {
      // The request timed out here but the daemon opened the channel anyway.
      if (frame.type === "channel.open.result" && frame.status === "open")
        this.write(connection, {
          type: "channel.close",
          channelId: frame.channelId,
          reason: "closed",
        });
      return;
    }
    this.pending.delete(frame.requestId);
    if (!pending.settle(frame)) this.drop(connection);
  }

  private write(connection: LinkConnection, frame: GatewayToDaemonFrame): void {
    try {
      connection.transport.send(JSON.stringify(frame));
    } catch {
      // A transport that cannot send is a dead link, whatever it threw.
      this.drop(connection);
    }
  }

  private schedulePing(connection: LinkConnection): void {
    connection.cancelTimer = this.options.timers.set(() => {
      if (this.connection !== connection) return;
      const silentForMs = this.options.now() - connection.lastSeenMs;
      if (silentForMs > PING_INTERVAL_MS * 2.5) {
        this.drop(connection);
        return;
      }
      this.write(connection, { type: "link.ping" });
      if (this.connection === connection) this.schedulePing(connection);
    }, PING_INTERVAL_MS);
  }

  private drop(connection: LinkConnection): void {
    connection.transport.close();
    this.closed(connection);
  }

  private closed(connection: LinkConnection): void {
    if (this.connection !== connection) return;
    this.connection = null;
    connection.cancelTimer();
    const requests = [...this.pending.values()];
    this.pending.clear();
    for (const request of requests) request.fail();
    const channels = [...this.channels.values()];
    this.channels.clear();
    for (const handlers of channels) handlers.onClose("link_down");
    this.retryLater();
  }

  private retryLater(): void {
    if (!this.isStarted) return;
    this.cancelRetry = this.options.timers.set(() => void this.dial(), this.retryDelayMs);
    this.retryDelayMs = Math.min(this.retryDelayMs * 2, RETRY_CEILING_MS);
  }
}

/** What the gateway server needs from the link. `GatewayLinkClient` satisfies it. */
export type GatewayLinkPort = Pick<
  GatewayLinkClient,
  "isUp" | "beginSignIn" | "completeSignIn" | "openChannel" | "endSession"
>;

/** Header names in lower case, as node:http delivers them. */
export type GatewayHeaders = Readonly<Record<string, string | string[] | undefined>>;

export interface GatewayRequest {
  method: string;
  /** Path and query exactly as received, such as `/auth/start?invite=...`. */
  url: string;
  headers: GatewayHeaders;
  /**
   * The browser's address as the entrypoint established it: the peer address, or the
   * forwarding header of the one proxy it is configured to trust. Null when unknown.
   */
  clientAddress: string | null;
}

export interface GatewayResponse {
  status: number;
  headers: ReadonlyArray<readonly [string, string]>;
  body: string;
}

/** The browser's WebSocket, once the entrypoint has completed the upgrade. */
export interface BrowserSocket {
  send(text: string): void;
  close(code: number, reason: string): void;
  /** `text` is null for a binary message. */
  onMessage(listener: (text: string | null) => void): void;
  onClose(listener: () => void): void;
  /** Bytes accepted by `send` and not yet written to the network. */
  bufferedAmount(): number;
}

export interface GatewayUpgradeRefused {
  accepted: false;
  /** Answer the upgrade request with this plain HTTP response and close the connection. */
  response: GatewayResponse;
}

export interface GatewayUpgradeAccepted {
  accepted: true;
  /** Call once the WebSocket handshake has completed. */
  attach(socket: BrowserSocket): void;
  /** Call when the handshake failed, so the daemon's channel is released. */
  abandon(): void;
}

export type GatewayUpgradeDecision = GatewayUpgradeRefused | GatewayUpgradeAccepted;

export interface CloudflareAccessSettings {
  /** Such as `example.cloudflareaccess.com`. */
  teamDomain: string;
  /** The Access application's audience tag. */
  audience: string;
}

/**
 * Checks a `Cf-Access-Jwt-Assertion` value: signature against the team's published
 * keys, issuer, audience and expiry. An extra gate in front of sign-in, never an
 * identity: the gateway learns only whether the assertion holds.
 */
export interface CloudflareAccessVerifier {
  verify(assertion: string, settings: CloudflareAccessSettings): Promise<boolean>;
}

export interface GoogleClientSettings {
  /** Public. The daemon is configured with the same value as the expected audience. */
  clientId: string;
  /** Sent only to the token endpoint. Never logged, never sent to the daemon. */
  clientSecret: string;
  authorizationEndpoint?: string;
  tokenEndpoint?: string;
}

export interface GatewayLimits {
  signInStartsPerMinute: number;
  callbacksPerMinute: number;
  /** WebSocket upgrade attempts per client network, whatever their outcome. */
  upgradesPerMinute: number;
  connections: number;
  connectionsPerSession: number;
  browserFramesPerWindow: number;
  browserFrameWindowMs: number;
  /** A browser that reads slower than this many buffered bytes is disconnected. */
  browserBufferedBytes: number;
  /** Frames from the daemon held while the WebSocket handshake completes. */
  framesBeforeAttach: number;
  attachTimeoutMs: number;
}

const DEFAULT_LIMITS: GatewayLimits = {
  signInStartsPerMinute: 10,
  callbacksPerMinute: 20,
  upgradesPerMinute: 60,
  connections: 256,
  connectionsPerSession: 8,
  browserFramesPerWindow: 240,
  browserFrameWindowMs: 10_000,
  browserBufferedBytes: 16 * 1024 * 1024,
  framesBeforeAttach: 64,
  attachTimeoutMs: 10_000,
};

export interface GatewayServerConfig {
  /** Scheme and host only, such as `https://share.example.com`. Must be HTTPS. */
  publicOrigin: string;
  google: GoogleClientSettings;
  /** When set, every request and upgrade must carry a valid Access assertion first. */
  cloudflareAccess: CloudflareAccessSettings | null;
  limits?: Partial<GatewayLimits>;
}

export interface GatewayTokenRequest {
  method: "POST";
  headers: Record<string, string>;
  body: string;
  signal: AbortSignal;
}

export interface GatewayTokenResponse {
  ok: boolean;
  text(): Promise<string>;
}

/** The global `fetch` satisfies this. Used for Google's token endpoint only. */
export type GatewayFetch = (
  url: string,
  request: GatewayTokenRequest,
) => Promise<GatewayTokenResponse>;

export interface GatewayServerDependencies {
  link: GatewayLinkPort;
  fetch: GatewayFetch;
  /** Milliseconds since the epoch. */
  now: () => number;
  randomBytes: (size: number) => Buffer;
  timers: GatewayTimers;
  /**
   * Required when `cloudflareAccess` is configured. Without it the gateway refuses
   * every request: no verifier ships yet, and an unchecked gate must not read as open.
   */
  accessVerifier?: CloudflareAccessVerifier;
}

export class GatewayConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "GatewayConfigError";
  }
}

interface SignInState {
  state: string;
  verifier: string;
  nonce: string;
  inviteToken: string | null;
}

const TokenResponseSchema = z.object({ id_token: z.string().min(1).max(8192) });
const HelloFrameSchema = z.looseObject({ type: z.literal("hello") });

export class GatewayServer {
  private readonly origin: string;
  private readonly host: string;
  private readonly redirectUri: string;
  private readonly authorizationEndpoint: string;
  private readonly signInPagePolicy: string;
  private readonly tokenEndpoint: string;
  private readonly limits: GatewayLimits;
  private readonly bucketSalt: string;
  private readonly signInStarts: WindowLimiter;
  private readonly callbacks: WindowLimiter;
  private readonly upgrades: WindowLimiter;
  private readonly relays = new Set<BrowserRelay>();
  private readonly relaysPerSession = new Map<string, number>();

  constructor(
    private readonly config: GatewayServerConfig,
    private readonly dependencies: GatewayServerDependencies,
  ) {
    const origin = publicOriginOf(config.publicOrigin);
    this.origin = origin.origin;
    this.host = origin.host;
    this.redirectUri = `${this.origin}${CALLBACK_PATH}`;
    this.authorizationEndpoint =
      config.google.authorizationEndpoint ?? GOOGLE_AUTHORIZATION_ENDPOINT;
    // Chrome applies form-action to the redirect that answers a form, so the sign-in
    // form may post here and be sent on to Google, and nowhere else.
    this.signInPagePolicy = `default-src 'none'; base-uri 'none'; form-action 'self' ${new URL(this.authorizationEndpoint).origin}; frame-ancestors 'none'`;
    this.tokenEndpoint = config.google.tokenEndpoint ?? GOOGLE_TOKEN_ENDPOINT;
    this.limits = { ...DEFAULT_LIMITS, ...config.limits };
    // Per process, so the daemon cannot turn a bucket back into an address by hashing
    // the address space itself.
    this.bucketSalt = dependencies.randomBytes(BUCKET_SALT_BYTES).toString("hex");
    this.signInStarts = new WindowLimiter(this.limits.signInStartsPerMinute, MINUTE_MS);
    this.callbacks = new WindowLimiter(this.limits.callbacksPerMinute, MINUTE_MS);
    this.upgrades = new WindowLimiter(this.limits.upgradesPerMinute, MINUTE_MS);
  }

  async handleRequest(request: GatewayRequest): Promise<GatewayResponse> {
    const refusal = await this.refusalBeforeRouting(request);
    if (refusal) return refusal;
    const url = this.urlOf(request);
    if (!url) return page(400, "Bad request", "This address is not valid.");
    try {
      // The token is out of the address before the page asks for anything, so the
      // page's address is safe to name to this origin, like a form page's.
      if (request.method === "GET" && url.pathname === JOIN_PATH)
        return formPage(JOIN_PAGE, JOIN_CONTENT_SECURITY_POLICY);
      if (request.method === "GET" && url.pathname === JOIN_SCRIPT_PATH)
        return withPolicy(
          JOIN_CONTENT_SECURITY_POLICY,
          "text/javascript; charset=utf-8",
          JOIN_SCRIPT,
        );
      if (request.method === "POST" && url.pathname === INVITE_PATH)
        return this.acceptInvite(request);
      // Reading the sign-in page costs nothing and asks the daemon nothing. Only its
      // button starts a sign-in.
      if (request.method === "GET" && url.pathname === SIGN_IN_PATH)
        return formPage(SIGN_IN_PAGE, this.signInPagePolicy);
      if (request.method === "POST" && url.pathname === SIGN_IN_PATH)
        return await this.startSignIn(request);
      if (request.method === "GET" && url.pathname === CALLBACK_PATH)
        return await this.finishSignIn(request, url);
      if (request.method === "POST" && url.pathname === SIGN_OUT_PATH) return this.signOut(request);
    } catch (error) {
      if (error instanceof GatewayLinkDownError) return unavailable();
      throw error;
    }
    return page(404, "Not found", "There is nothing at this address.");
  }

  async handleUpgrade(request: GatewayRequest): Promise<GatewayUpgradeDecision> {
    const refusal = await this.refusalBeforeRouting(request);
    if (refusal) return { accepted: false, response: refusal };
    const url = this.urlOf(request);
    if (url?.pathname !== SOCKET_PATH) return { accepted: false, response: forbidden() };
    // Every attempt counts, refused ones included, and before anything a client can
    // forge is looked at: at most this many per network ever reach the daemon.
    const network = networkOf(request.clientAddress);
    if (!this.upgrades.admit(network, this.dependencies.now()))
      return { accepted: false, response: tooManyRequests() };
    // Exact match, and a missing Origin is refused: only this site's own pages may
    // open a session socket with the person's cookie.
    if (single(request.headers, "origin") !== this.origin)
      return { accepted: false, response: forbidden() };
    const sessionToken = readSessionCookie(request.headers);
    if (sessionToken === null) return { accepted: false, response: forbidden() };

    const sessionKey = sha256(sessionToken);
    const openForSession = this.relaysPerSession.get(sessionKey) ?? 0;
    const hasRoom =
      this.relays.size < this.limits.connections &&
      openForSession < this.limits.connectionsPerSession;
    if (!hasRoom) return { accepted: false, response: tooManyRequests() };

    const relay = new BrowserRelay(this.limits, this.dependencies.now, () => {
      this.relays.delete(relay);
      const remaining = (this.relaysPerSession.get(sessionKey) ?? 1) - 1;
      if (remaining > 0) this.relaysPerSession.set(sessionKey, remaining);
      else this.relaysPerSession.delete(sessionKey);
    });
    // Counted before the daemon is asked, so concurrent upgrades cannot pass the limit together.
    this.relays.add(relay);
    this.relaysPerSession.set(sessionKey, openForSession + 1);

    let channel: GatewayChannel | null;
    try {
      channel = await this.dependencies.link.openChannel(sessionToken, relay.handlers);
    } catch (error) {
      relay.abandon();
      if (error instanceof GatewayLinkDownError)
        return { accepted: false, response: unavailable() };
      throw error;
    }
    // The daemon gives no reason, and the browser gets none.
    if (channel === null) {
      relay.abandon();
      return { accepted: false, response: forbidden() };
    }
    relay.bind(channel);
    const cancelDeadline = this.dependencies.timers.set(
      () => relay.abandon(),
      this.limits.attachTimeoutMs,
    );
    return {
      accepted: true,
      attach: (socket) => {
        cancelDeadline();
        relay.attach(socket);
      },
      abandon: () => {
        cancelDeadline();
        relay.abandon();
      },
    };
  }

  /** The checks every request and upgrade passes before its path is even read. */
  private async refusalBeforeRouting(request: GatewayRequest): Promise<GatewayResponse | null> {
    const access = this.config.cloudflareAccess;
    if (access !== null) {
      const assertion = single(request.headers, CLOUDFLARE_ACCESS_HEADER);
      const verifier = this.dependencies.accessVerifier;
      // NOT IMPLEMENTED: no Cloudflare Access verifier ships with the gateway. With the
      // option set and no verifier injected, this refuses everything on purpose.
      if (!verifier || assertion === null || assertion.length > ASSERTION_LIMIT) return forbidden();
      if (!(await verifier.verify(assertion, access))) return forbidden();
    }
    if (single(request.headers, "host") !== this.host)
      return page(400, "Bad request", "This address is not valid.");
    return null;
  }

  private urlOf(request: GatewayRequest): URL | null {
    if (!request.url.startsWith("/") || request.url.startsWith("//")) return null;
    return parseUrl(request.url, this.origin);
  }

  /**
   * Takes an invitation token from the invitation page and parks it in a cookie for
   * the sign-in start. The token arrives in a header: the page read it from the URL
   * fragment, so it was never part of a request URL.
   */
  private acceptInvite(request: GatewayRequest): GatewayResponse {
    // A custom header cannot be sent from another site without a preflight this
    // server never answers; the Origin check says so explicitly.
    if (single(request.headers, "origin") !== this.origin) return forbidden();
    const inviteToken = single(request.headers, INVITE_HEADER);
    if (inviteToken === null || !SECRET.test(inviteToken))
      return page(400, "No access", "This invitation link did not work.");
    return respond(204, "", [
      ["Set-Cookie", setCookie(INVITE_COOKIE, inviteToken, INVITE_SECONDS)],
    ]);
  }

  /**
   * Whether this request is the sign-in page's own button being pressed. Starting a
   * sign-in can push out an older one from the same network at the daemon, so no
   * other site may cause it: not with an image, a frame, a script or a form of its own.
   *
   * Origin must be this site exactly. Browsers send it on every POST, and a client
   * that omits it is refused. A form sends `Origin: null` when its page was served with
   * `Referrer-Policy: no-referrer`, which is why every page holding a form goes out
   * through `formPage`. Where the browser also reports how the request was made,
   * it must be a same-origin top-level navigation: `none` (typed or bookmarked) cannot
   * be a POST from our page, and any destination but `document` is a subresource or a
   * frame. Absent Sec-Fetch headers are allowed because older browsers do not send
   * them and Origin already decides.
   */
  private isOwnSignInButton(request: GatewayRequest): boolean {
    if (single(request.headers, "origin") !== this.origin) return false;
    const site = single(request.headers, "sec-fetch-site");
    if (site !== null && site !== "same-origin") return false;
    const destination = single(request.headers, "sec-fetch-dest");
    return destination === null || destination === "document";
  }

  private async startSignIn(request: GatewayRequest): Promise<GatewayResponse> {
    // Before the limiter, so another site cannot spend its visitor's allowance either.
    if (!this.isOwnSignInButton(request)) return forbidden();
    const network = networkOf(request.clientAddress);
    if (!this.signInStarts.admit(network, this.dependencies.now())) return tooManyRequests();
    // Only from the cookie. An invitation in the query string is ignored, so no link
    // format can put one back into a request URL.
    const inviteToken = readSecretCookie(request.headers, INVITE_COOKIE);

    const bucket = sha256(`${this.bucketSalt}:${network}`);
    const begun = await this.dependencies.link.beginSignIn(bucket);
    if (begun.status === "busy") return busy();

    const state = this.dependencies.randomBytes(STATE_BYTES).toString("base64url");
    const verifier = this.dependencies.randomBytes(VERIFIER_BYTES).toString("base64url");
    const location = new URL(this.authorizationEndpoint);
    location.searchParams.set("client_id", this.config.google.clientId);
    location.searchParams.set("redirect_uri", this.redirectUri);
    location.searchParams.set("response_type", "code");
    location.searchParams.set("scope", "openid email profile");
    location.searchParams.set("state", state);
    location.searchParams.set("nonce", begun.nonce);
    location.searchParams.set("code_challenge", base64urlSha256(verifier));
    location.searchParams.set("code_challenge_method", "S256");
    // Someone signed in to several Google accounts picks the invited one.
    location.searchParams.set("prompt", "select_account");

    const remainingSeconds = secondsUntil(begun.expiresAt, this.dependencies.now());
    const lifetime = Math.min(
      remainingSeconds ?? SIGN_IN_STATE_SECONDS_LIMIT,
      SIGN_IN_STATE_SECONDS_LIMIT,
    );
    const cookie = writeSignInState({ state, verifier, nonce: begun.nonce, inviteToken });
    // 303: the browser follows a POST with a GET.
    return respond(303, "", [
      ["Location", location.toString()],
      ["Set-Cookie", setCookie(SIGN_IN_STATE_COOKIE, cookie, Math.max(lifetime, 1))],
      // The invitation now travels in the state cookie alone.
      ["Set-Cookie", clearCookie(INVITE_COOKIE)],
    ]);
  }

  private async finishSignIn(request: GatewayRequest, url: URL): Promise<GatewayResponse> {
    const network = networkOf(request.clientAddress);
    if (!this.callbacks.admit(network, this.dependencies.now())) return tooManyRequests();
    // Checked before the code is spent at Google: without the daemon it would be wasted.
    if (!this.dependencies.link.isUp()) return unavailable();

    const pending = readSignInState(readCookie(request.headers, SIGN_IN_STATE_COOKIE));
    const state = url.searchParams.get("state");
    const code = url.searchParams.get("code");
    // The state cookie holds the PKCE verifier, so a callback without one has no sign-in to finish.
    if (pending === null || state === null || !isSameSecret(state, pending.state))
      return signInRefused(400);
    // Google reports a declined consent as `error` with no code.
    if (code === null || code.length === 0 || code.length > AUTHORIZATION_CODE_LIMIT)
      return signInRefused(400);

    const idToken = await this.exchangeCode(code, pending.verifier);
    if (idToken === null) return signInRefused(502);
    const result = await this.dependencies.link.completeSignIn({
      nonce: pending.nonce,
      idToken,
      inviteToken: pending.inviteToken,
    });
    if (result.status === "refused") return signInRefused(403);
    const seconds = secondsUntil(result.expiresAt, this.dependencies.now());
    if (seconds === null || seconds < 1) return signInRefused(403);
    return respond(303, "", [
      ["Location", "/"],
      ["Set-Cookie", clearCookie(SIGN_IN_STATE_COOKIE)],
      [
        "Set-Cookie",
        setCookie(SESSION_COOKIE, result.sessionToken, Math.min(seconds, SESSION_SECONDS_LIMIT)),
      ],
    ]);
  }

  /** The raw ID token from Google's token endpoint, or null. The daemon verifies it. */
  private async exchangeCode(code: string, verifier: string): Promise<string | null> {
    const body = new URLSearchParams({
      grant_type: "authorization_code",
      code,
      redirect_uri: this.redirectUri,
      client_id: this.config.google.clientId,
      client_secret: this.config.google.clientSecret,
      code_verifier: verifier,
    }).toString();
    let text: string;
    try {
      const response = await this.dependencies.fetch(this.tokenEndpoint, {
        method: "POST",
        headers: {
          "content-type": "application/x-www-form-urlencoded",
          accept: "application/json",
        },
        body,
        signal: AbortSignal.timeout(TOKEN_EXCHANGE_TIMEOUT_MS),
      });
      if (!response.ok) return null;
      text = await response.text();
    } catch {
      // A timeout, a network failure and a refused connection all end the same way:
      // no token, and the person is told the sign-in did not work. The error is not
      // kept because it can quote the request, which holds the client secret.
      return null;
    }
    if (text.length > TOKEN_RESPONSE_LIMIT) return null;
    const parsed = TokenResponseSchema.safeParse(parseJson(text));
    return parsed.success ? parsed.data.id_token : null;
  }

  private signOut(request: GatewayRequest): GatewayResponse {
    // Without this another site could sign the person out. The page holding the
    // sign-out button must come from `formPage`, or its own Origin arrives as null.
    if (single(request.headers, "origin") !== this.origin) return forbidden();
    const sessionToken = readSessionCookie(request.headers);
    if (sessionToken !== null) this.dependencies.link.endSession(sessionToken);
    return respond(303, "", [
      ["Location", "/"],
      ["Set-Cookie", clearCookie(SESSION_COOKIE)],
    ]);
  }
}

/**
 * One browser WebSocket and its channel on the link. Frames pass through unread,
 * except the first from the browser, which must be a hello and loses any `auth`.
 */
class BrowserRelay {
  readonly handlers: GatewayChannelHandlers = {
    onData: (data) => this.fromDaemon(data),
    onClose: (reason) => this.finish(closeFor(reason)),
  };
  private socket: BrowserSocket | null = null;
  private channel: GatewayChannel | null = null;
  private held: string[] = [];
  private isClosed = false;
  private hasHello = false;
  private windowStartedAtMs = 0;
  private framesInWindow = 0;

  constructor(
    private readonly limits: GatewayLimits,
    private readonly now: () => number,
    private readonly onDone: () => void,
  ) {}

  bind(channel: GatewayChannel): void {
    // The relay can end between the daemon's answer and this call.
    if (this.isClosed) channel.close("closed");
    else this.channel = channel;
  }

  attach(socket: BrowserSocket): void {
    if (this.isClosed) {
      socket.close(CLOSE_SESSION_ENDED, "Session ended");
      return;
    }
    this.socket = socket;
    socket.onMessage((text) => this.fromBrowser(text));
    socket.onClose(() => this.end("closed", null));
    const held = this.held;
    this.held = [];
    for (const data of held) this.fromDaemon(data);
  }

  abandon(): void {
    this.end("closed", null);
  }

  private fromDaemon(data: string): void {
    if (this.isClosed) return;
    const socket = this.socket;
    if (!socket) {
      this.held.push(data);
      if (this.held.length > this.limits.framesBeforeAttach) this.end("limit", null);
      return;
    }
    if (socket.bufferedAmount() > this.limits.browserBufferedBytes) {
      this.end("limit", { code: CLOSE_TRY_AGAIN, reason: "Too slow" });
      return;
    }
    socket.send(data);
  }

  private fromBrowser(text: string | null): void {
    if (this.isClosed) return;
    if (text === null) {
      this.end("limit", { code: CLOSE_UNSUPPORTED_DATA, reason: "Text only" });
      return;
    }
    if (text.length === 0 || text.length > CHANNEL_DATA_TO_DAEMON_LIMIT) {
      this.end("limit", { code: CLOSE_TOO_LARGE, reason: "Message too large" });
      return;
    }
    if (!this.isWithinRate()) {
      this.end("limit", { code: CLOSE_POLICY, reason: "Too many messages" });
      return;
    }
    const data = this.hasHello ? text : helloWithoutCredential(text);
    if (data === null) {
      this.end("limit", { code: CLOSE_POLICY, reason: "Expected hello" });
      return;
    }
    this.hasHello = true;
    this.channel?.send(data);
  }

  private isWithinRate(): boolean {
    const nowMs = this.now();
    if (nowMs - this.windowStartedAtMs >= this.limits.browserFrameWindowMs) {
      this.windowStartedAtMs = nowMs;
      this.framesInWindow = 0;
    }
    this.framesInWindow += 1;
    return this.framesInWindow <= this.limits.browserFramesPerWindow;
  }

  /** Ends from this side: tells the daemon, then closes the browser socket if one is open. */
  private end(reason: GatewayChannelCloseReason, close: SocketClose | null): void {
    if (this.isClosed) return;
    this.channel?.close(reason);
    this.finish(close ?? { code: CLOSE_POLICY, reason: "Closed" });
  }

  /** Ends without telling the daemon: it closed the channel, or the link is gone. */
  private finish(close: SocketClose): void {
    if (this.isClosed) return;
    this.isClosed = true;
    this.held = [];
    this.socket?.close(close.code, close.reason);
    this.onDone();
  }
}

interface SocketClose {
  code: number;
  reason: string;
}

function closeFor(reason: GatewayChannelEnd): SocketClose {
  if (reason === "link_down" || reason === "link_busy")
    return { code: CLOSE_TRY_AGAIN, reason: "Try again shortly" };
  if (reason === "limit") return { code: CLOSE_POLICY, reason: "Closed" };
  return { code: CLOSE_SESSION_ENDED, reason: "Session ended" };
}

/**
 * The browser's first frame with `auth` removed, or null when it is not a hello. A
 * person session proves itself with the cookie alone; a password or credential typed
 * into a guest's browser must never reach the daemon.
 */
function helloWithoutCredential(text: string): string | null {
  const hello = HelloFrameSchema.safeParse(parseJson(text));
  if (!hello.success) return null;
  const { auth: _auth, ...rest } = hello.data;
  return JSON.stringify(rest);
}

interface LimiterWindow {
  startedAtMs: number;
  count: number;
}

/**
 * A fixed window per key, for a bounded number of keys. The map is kept in order of
 * last use, and when it is full the key seen longest ago is forgotten to make room.
 *
 * A new network is therefore never refused for lack of room, which a refusing limiter
 * let anyone holding 10,000 addresses do to everyone else. The price: a sender with
 * more addresses than the map holds can cycle through them and return to each with a
 * fresh window, so beyond that many addresses this limiter no longer paces them. The
 * totals that do not depend on addresses still hold: the link's frame allowance here,
 * and the daemon's own limits on nonces and channels.
 */
class WindowLimiter {
  private readonly windows = new Map<string, LimiterWindow>();

  constructor(
    private readonly limit: number,
    private readonly windowMs: number,
  ) {}

  admit(key: string, nowMs: number): boolean {
    const known = this.windows.get(key);
    const isCurrent = known !== undefined && nowMs - known.startedAtMs < this.windowMs;
    const window = isCurrent ? known : { startedAtMs: nowMs, count: 0 };
    // Deleting first moves the key to the end: the most recently seen.
    this.windows.delete(key);
    if (this.windows.size >= LIMITER_KEYS_LIMIT) this.forgetOldest();
    this.windows.set(key, window);
    if (window.count >= this.limit) return false;
    window.count += 1;
    return true;
  }

  private forgetOldest(): void {
    for (const key of this.windows.keys()) {
      this.windows.delete(key);
      return;
    }
  }
}

function publicOriginOf(value: string): URL {
  const url = parseUrl(value);
  if (!url) throw new GatewayConfigError("publicOrigin is not a URL");
  // `__Host-` cookies exist only on HTTPS, and the Origin check compares this exact string.
  if (url.protocol !== "https:" || url.origin !== value)
    throw new GatewayConfigError("publicOrigin must be an HTTPS origin with no path");
  return url;
}

/**
 * What a client is rate-limited as. An IPv6 client is its /64, because one subscriber
 * commonly holds a whole /64 and could otherwise use a fresh address per request.
 */
export function networkOf(clientAddress: string | null): string {
  if (clientAddress === null) return "unknown";
  const address = clientAddress.split("%", 1)[0] ?? "";
  const mapped = IPV4_MAPPED.exec(address)?.[1];
  if (mapped !== undefined && isIP(mapped) === 4) return mapped;
  const version = isIP(address);
  if (version === 4) return address;
  if (version !== 6) return "unknown";
  const [head = "", tail] = address.split("::");
  const headGroups = groupsOf(head);
  const tailGroups = tail === undefined ? [] : groupsOf(tail);
  const zeros = Array.from(
    { length: Math.max(0, 8 - headGroups.length - tailGroups.length) },
    () => "0",
  );
  const prefix = [...headGroups, ...zeros, ...tailGroups]
    .slice(0, 4)
    .map((group) => Number.parseInt(group, 16).toString(16));
  return `${prefix.join(":")}::/64`;
}

/** The 16-bit groups of one side of an IPv6 address. A trailing dotted quad is two groups. */
function groupsOf(part: string): string[] {
  if (part === "") return [];
  return part.split(":").flatMap((group) => (group.includes(".") ? ["0", "0"] : [group]));
}

function writeSignInState(pending: SignInState): string {
  const invite = pending.inviteToken === null ? "" : encodeText(pending.inviteToken);
  return [pending.state, pending.verifier, encodeText(pending.nonce), invite].join(".");
}

/** Null for a cookie this gateway could not have written, including one with no verifier. */
function readSignInState(cookie: string | null): SignInState | null {
  if (cookie === null) return null;
  const [state, verifier, nonce, invite, ...rest] = cookie.split(".");
  if (state === undefined || verifier === undefined || nonce === undefined || invite === undefined)
    return null;
  if (rest.length > 0 || !BASE64URL_SECRET.test(state) || !BASE64URL_SECRET.test(verifier))
    return null;
  const decodedNonce = decodeText(nonce);
  const inviteToken = invite === "" ? null : decodeText(invite);
  const hasUsableInvite = invite === "" || (inviteToken !== null && SECRET.test(inviteToken));
  if (decodedNonce === null || !SECRET.test(decodedNonce) || !hasUsableInvite) return null;
  return { state, verifier, nonce: decodedNonce, inviteToken };
}

function encodeText(value: string): string {
  return Buffer.from(value, "utf8").toString("base64url");
}

function decodeText(value: string): string | null {
  if (!/^[A-Za-z0-9_-]+$/.test(value)) return null;
  return Buffer.from(value, "base64url").toString("utf8");
}

function setCookie(name: string, value: string, maxAgeSeconds: number): string {
  // No Domain: with the `__Host-` prefix the browser keeps the cookie to this exact host.
  return `${name}=${value}; Path=/; Max-Age=${maxAgeSeconds}; Secure; HttpOnly; SameSite=Lax`;
}

function clearCookie(name: string): string {
  return setCookie(name, "", 0);
}

/** Null when the cookie is absent or sent more than once. */
function readCookie(headers: GatewayHeaders, name: string): string | null {
  const header = single(headers, "cookie");
  if (header === null) return null;
  const prefix = `${name}=`;
  const values = header
    .split(";")
    .map((part) => part.trim())
    .filter((part) => part.startsWith(prefix))
    .map((part) => part.slice(prefix.length));
  const [value] = values;
  return values.length === 1 && value !== undefined ? value : null;
}

function readSecretCookie(headers: GatewayHeaders, name: string): string | null {
  const value = readCookie(headers, name);
  return value !== null && SECRET.test(value) ? value : null;
}

function readSessionCookie(headers: GatewayHeaders): string | null {
  const value = readCookie(headers, SESSION_COOKIE);
  return value !== null && SESSION_TOKEN.test(value) ? value : null;
}

/** A header sent exactly once. */
function single(headers: GatewayHeaders, name: string): string | null {
  const value = headers[name];
  return typeof value === "string" ? value : null;
}

/** Compares digests, so neither the length nor the content of the expected value shows in timing. */
function isSameSecret(presented: string, expected: string): boolean {
  const left = createHash("sha256").update(presented, "utf8").digest();
  const right = createHash("sha256").update(expected, "utf8").digest();
  return timingSafeEqual(left, right);
}

function sha256(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function base64urlSha256(value: string): string {
  return createHash("sha256").update(value, "ascii").digest("base64url");
}

/** Whole seconds from now until an ISO timestamp; null when it is not one. */
function secondsUntil(timestamp: string, nowMs: number): number | null {
  const atMs = Date.parse(timestamp);
  return Number.isFinite(atMs) ? Math.floor((atMs - nowMs) / 1000) : null;
}

function parseUrl(value: string, base?: string): URL | null {
  try {
    return new URL(value, base);
  } catch (error) {
    if (error instanceof TypeError) return null;
    throw error;
  }
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch (error) {
    if (error instanceof SyntaxError) return undefined;
    throw error;
  }
}

function readDaemonFrame(text: string): DaemonToGatewayFrame | null {
  const parsed = DaemonToGatewayFrameSchema.safeParse(parseJson(text));
  return parsed.success ? parsed.data : null;
}

function respond(
  status: number,
  body: string,
  headers: ReadonlyArray<readonly [string, string]> = [],
): GatewayResponse {
  return { status, headers: [...SECURITY_HEADERS, ...headers], body };
}

// The invitation page runs one script file from this origin, which may call back to
// this origin. Still no inline script anywhere.
const JOIN_CONTENT_SECURITY_POLICY =
  "default-src 'none'; script-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

const JOIN_PAGE = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Invitation</title><script src="${JOIN_SCRIPT_PATH}" defer></script></head><body><h1>Invitation</h1><p id="status">This page needs JavaScript to open your invitation.</p></body></html>`;

/**
 * Takes the invitation token out of the URL fragment, removes it from the address bar
 * and this tab's history entry, hands it to the gateway in a header and moves on to
 * sign-in. A fragment is never sent to a server, so the token reaches no request URL,
 * proxy log or Referer.
 */
const JOIN_SCRIPT = `(function () {
  "use strict";
  var token = location.hash.slice(1);
  history.replaceState(null, "", location.pathname);
  var status = document.getElementById("status");
  function failed() {
    status.textContent = "This invitation link did not work. Ask for a new one.";
  }
  if (!/^[A-Za-z0-9._-]{1,128}$/.test(token)) {
    failed();
    return;
  }
  status.textContent = "Opening your invitation.";
  fetch("${INVITE_PATH}", {
    method: "POST",
    headers: { "X-Vorteo-Invite": token },
    credentials: "same-origin",
    cache: "no-store",
  })
    .then(function (response) {
      if (!response.ok) throw new Error("refused");
      location.replace("${SIGN_IN_PATH}");
    })
    .catch(failed);
})();
`;

const SIGN_IN_PAGE = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Sign in</title></head><body><h1>Sign in</h1><p>This page is shared with invited people only.</p><form method="post" action="${SIGN_IN_PATH}"><button type="submit">Sign in with Google</button></form></body></html>`;

/** A fixed page or script that needs its own policy in place of the usual one. */
function withPolicy(policy: string, contentType: string, body: string): GatewayResponse {
  return fixedResponse(body, contentType, { "Content-Security-Policy": policy });
}

/**
 * A page that holds a form posting back to this origin, the entrypoint's included.
 *
 * Under the usual `Referrer-Policy: no-referrer` a browser sends `Origin: null` with a
 * form POST, and the Origin checks here would refuse the site's own buttons. With
 * `same-origin` the form carries the real origin to this site, and still nothing to
 * any other: no Referer leaves for another origin, and the redirect to Google is
 * itself answered with `no-referrer`.
 */
export function formPage(body: string, contentSecurityPolicy?: string): GatewayResponse {
  return fixedResponse(body, "text/html; charset=utf-8", {
    ...(contentSecurityPolicy === undefined
      ? {}
      : { "Content-Security-Policy": contentSecurityPolicy }),
    "Referrer-Policy": "same-origin",
  });
}

/** The usual headers with the named ones replaced. */
function fixedResponse(
  body: string,
  contentType: string,
  replaced: Readonly<Record<string, string>>,
): GatewayResponse {
  const headers = SECURITY_HEADERS.map(([name, value]): readonly [string, string] => [
    name,
    replaced[name] ?? value,
  ]);
  return { status: 200, headers: [...headers, ["Content-Type", contentType]], body };
}

/** A page of fixed text. Nothing from a request is ever written into one. */
function page(
  status: number,
  title: string,
  message: string,
  headers: ReadonlyArray<readonly [string, string]> = [],
): GatewayResponse {
  const body = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>${title}</title></head><body><h1>${title}</h1><p>${message}</p></body></html>`;
  return respond(status, body, [["Content-Type", "text/html; charset=utf-8"], ...headers]);
}

function forbidden(): GatewayResponse {
  return page(403, "No access", "You do not have access to this page.");
}

/** The one answer to a sign-in that did not work, whatever the cause. */
function signInRefused(status: number): GatewayResponse {
  return page(status, "No access", "This sign-in did not give you access.", [
    ["Set-Cookie", clearCookie(SIGN_IN_STATE_COOKIE)],
  ]);
}

function busy(): GatewayResponse {
  return page(503, "Try again shortly", "Many people are signing in right now.", [
    ["Retry-After", "30"],
  ]);
}

function tooManyRequests(): GatewayResponse {
  return page(429, "Try again shortly", "Too many requests came from your network.", [
    ["Retry-After", "60"],
  ]);
}

function unavailable(): GatewayResponse {
  return page(503, "Unavailable", "Sharing is unavailable right now.", [["Retry-After", "30"]]);
}

function doNothing(): void {}
