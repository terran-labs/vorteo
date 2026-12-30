import { createHash, timingSafeEqual } from "node:crypto";
import { CLIENT_CAPS } from "@getpaseo/protocol/client-capabilities";
import { personSessionPrincipalId } from "@getpaseo/protocol/sharing";
import type {
  ExternalSocketMetadata,
  SessionAdmission,
  WebSocketLike,
} from "../../websocket-server.js";
import type { Admission } from "../admission.js";
import type { GatewayTimers } from "./gateway-server.js";
import {
  CHANNEL_DATA_TO_DAEMON_LIMIT,
  CHANNEL_DATA_TO_GATEWAY_LIMIT,
  GATEWAY_LINK_MESSAGE_BYTES_LIMIT,
  GATEWAY_LINK_PROTOCOL_VERSION,
  GatewayChannelIdSchema,
  GatewayToDaemonFrameSchema,
  type DaemonToGatewayFrame,
  type GatewayChannelCloseReason,
  type GatewayToDaemonFrame,
} from "./link-protocol.js";

/**
 * The daemon's end of the multiplexed link to the share gateway (README.md in this
 * directory, "Daemon-side link endpoint").
 *
 * The gateway is untrusted. The link holds no session and no principal: it can ask for
 * a sign-in nonce, hand back a Google ID token, and open a channel with a session
 * token. Every decision about a person is made by the admission service, and each
 * channel becomes a virtual socket that the socket server admits as that person with
 * no permissions. Nothing sent towards the gateway names a person or gives a reason.
 */

const WS_OPEN = 1;
const WS_CLOSED = 3;
const CREDENTIAL_HASH = /^[0-9a-f]{64}$/;
const LINK_ID_BYTES = 18;
// JSON escapes a control character or a lone surrogate as six bytes. A frame shorter
// than this cannot pass the transport's message limit however it is escaped.
const ALWAYS_FITS_LENGTH = Math.floor((GATEWAY_LINK_MESSAGE_BYTES_LIMIT - 1024) / 6);

/** One accepted connection on the link listener. Text frames only. */
export interface DaemonLinkTransport {
  /** Throws when the connection is no longer open. */
  send(text: string): void;
  close(): void;
  /** `text` is null for a binary message, which ends the link. */
  onMessage(listener: (text: string | null) => void): void;
  onClose(listener: () => void): void;
  /** Bytes accepted by `send` and not yet written to the network. */
  bufferedAmount?(): number;
}

/** The shape of `VoiceAssistantWebSocketServer.attachExternalSocket` for a person. */
export type ShareLinkAttach = (
  ws: WebSocketLike,
  metadata: ExternalSocketMetadata | undefined,
  admission: SessionAdmission,
) => Promise<void>;

export type ShareLinkAdmission = Pick<
  Admission,
  "beginSignIn" | "completeSignIn" | "resolveSession" | "endSession" | "dropLink"
>;

export interface ShareLinkLimits {
  /** Connections that have not yet passed `link.hello`. */
  pendingLinks: number;
  helloTimeoutMs: number;
  /** The gateway pings every 20 seconds; a link silent this long is closed. */
  idleTimeoutMs: number;
  /** Longest incoming message, in UTF-16 units. The listener must cap bytes as well. */
  incomingMessageLength: number;
  channelsPerLink: number;
  channelsPerSession: number;
  /**
   * This many refused `channel.open` frames in one window is worth one line in the
   * log. It changes nothing else: every open is still answered on its merits.
   */
  refusedOpensPerWindow: number;
  refusedOpenWindowMs: number;
  /** More `channel.data` frames than this in one window closes the channel that sent them. */
  dataFramesPerChannel: number;
  /** Over this many on the whole link, each further frame closes its own channel. */
  dataFramesPerLink: number;
  dataFrameWindowMs: number;
  /** How often every open channel's session is resolved again. */
  revalidateIntervalMs: number;
  /** Frames held for a virtual socket nobody listens to yet. */
  framesBeforeAttach: number;
}

// The channel limits equal the gateway's own socket limits, so a gateway that keeps
// its limits never has an open refused for room. The gateway lets one browser send
// 240 frames in 10 seconds; twice that per channel never touches an honest one.
const DEFAULT_LIMITS: ShareLinkLimits = {
  pendingLinks: 4,
  helloTimeoutMs: 10_000,
  idleTimeoutMs: 60_000,
  incomingMessageLength: 256 * 1024,
  channelsPerLink: 256,
  channelsPerSession: 8,
  refusedOpensPerWindow: 240,
  refusedOpenWindowMs: 60_000,
  dataFramesPerChannel: 480,
  dataFramesPerLink: 20_000,
  dataFrameWindowMs: 10_000,
  revalidateIntervalMs: 5_000,
  framesBeforeAttach: 16,
};

export type ShareLinkCloseReason =
  | "transport_closed"
  | "bad_credential"
  | "protocol"
  | "hello_timeout"
  | "idle"
  | "replaced"
  | "send_failed"
  | "too_many_pending"
  | "endpoint_closed";

/** For the daemon's own log. Never holds a credential, a nonce, a token or an email. */
export type ShareLinkEvent =
  | { kind: "link_ready"; linkId: string }
  | { kind: "link_closed"; linkId: string; reason: ShareLinkCloseReason; wasReady: boolean }
  /** Many opens are being refused. Reported once per window; nothing is throttled. */
  | { kind: "refused_opens_high"; linkId: string }
  | { kind: "fault"; linkId: string; operation: ShareLinkOperation; error: unknown };

export type ShareLinkOperation =
  | "begin_sign_in"
  | "complete_sign_in"
  | "open_channel"
  | "revalidate"
  | "deliver";

export interface ShareLinkDependencies {
  admission: ShareLinkAdmission;
  /**
   * Lower case hex SHA-256 of the gateway credential. The daemon keeps only this; the
   * credential itself lives with the gateway.
   */
  credentialHash: string;
  attach: ShareLinkAttach;
  /** Milliseconds since the epoch. */
  now: () => number;
  timers: GatewayTimers;
  randomBytes: (size: number) => Buffer;
  /** Passed to `attach` unchanged. See the wiring notes for what to choose. */
  socketMetadata?: ExternalSocketMetadata;
  limits?: Partial<ShareLinkLimits>;
  onEvent?: (event: ShareLinkEvent) => void;
}

export class ShareLinkConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ShareLinkConfigError";
  }
}

/** What the daemon stores for a gateway credential. */
export function hashGatewayCredential(credential: string): string {
  return createHash("sha256").update(credential, "utf8").digest("hex");
}

/** What one connection needs from the endpoint that accepted it. */
interface LinkHost {
  readonly dependencies: ShareLinkDependencies;
  readonly limits: ShareLinkLimits;
  /** Compares in constant time. */
  holdsCredential(presented: string): boolean;
  /** Called once a link passed its hello. Ends the link it replaces. */
  promoted(link: GatewayLink): void;
  forgotten(link: GatewayLink): void;
}

/**
 * Accepts connections on the link listener. One credential, one link: a connection
 * that presents the credential replaces the link before it.
 *
 * Newest wins because the usual second link is the same gateway back after a restart
 * or a network fault the daemon has not noticed yet, and refusing it would keep
 * sharing down until the idle timeout. Refusing the newer one would not protect
 * against a stolen credential either: whoever connected first would then hold the
 * link. Replacing ends every session of the older link (sessions are bound to their
 * link), so a second holder inherits nothing, and two holders show up as links that
 * keep replacing each other in the log.
 *
 * Sessions are not carried over to the replacement, on purpose. Every way a link ends
 * signs its people out, and the gateway relies on that: it sends a sign-out only on a
 * live link, because a link that went down has already ended its sessions. A session
 * that outlived its link would also outlive a sign-out made in the gap. Signing in
 * again costs one Google redirect, and only a holder of the credential or of the
 * listener's socket can cause it.
 */
export class ShareLinkEndpoint implements LinkHost {
  readonly limits: ShareLinkLimits;
  private readonly expectedDigest: Buffer;
  private readonly links = new Set<GatewayLink>();
  private current: GatewayLink | null = null;
  private isClosed = false;

  constructor(readonly dependencies: ShareLinkDependencies) {
    // An endpoint without a credential would admit any local process as the gateway.
    if (!CREDENTIAL_HASH.test(dependencies.credentialHash))
      throw new ShareLinkConfigError("The share link needs the SHA-256 of a gateway credential");
    this.expectedDigest = Buffer.from(dependencies.credentialHash, "hex");
    this.limits = { ...DEFAULT_LIMITS, ...dependencies.limits };
  }

  /** Takes ownership of one accepted connection. */
  accept(transport: DaemonLinkTransport): void {
    const link = new GatewayLink(this, transport);
    this.links.add(link);
    if (this.isClosed) {
      link.drop("endpoint_closed");
      return;
    }
    // The oldest goes, never the newcomer: connections that say nothing must not be
    // able to keep the gateway out. Each still ends at its own hello deadline.
    const pending = [...this.links].filter((candidate) => !candidate.hasPassedHello);
    if (pending.length > this.limits.pendingLinks) pending[0]?.drop("too_many_pending");
  }

  /** Ends every link and refuses new ones. For daemon shutdown. */
  close(): void {
    this.isClosed = true;
    for (const link of this.links) link.drop("endpoint_closed");
  }

  holdsCredential(presented: string): boolean {
    const digest = createHash("sha256").update(presented, "utf8").digest();
    return timingSafeEqual(digest, this.expectedDigest);
  }

  promoted(link: GatewayLink): void {
    const previous = this.current;
    this.current = link;
    previous?.drop("replaced");
  }

  forgotten(link: GatewayLink): void {
    this.links.delete(link);
    if (this.current === link) this.current = null;
  }
}

/** The channels one session token holds on a link. */
interface LinkSession {
  /**
   * Kept in memory for as long as the session has a channel, because the admission
   * service resolves a session by its token and by nothing else.
   */
  token: string;
  channels: Set<ChannelSocket>;
  /** Opens still waiting for the admission service. They count towards the limit. */
  opening: number;
}

type ChannelOpenFrame = Extract<GatewayToDaemonFrame, { type: "channel.open" }>;
type SignInCompleteFrame = Extract<GatewayToDaemonFrame, { type: "sign_in.complete" }>;
type ReadyFrame = Exclude<GatewayToDaemonFrame, { type: "link.hello" }>;

/** One connection from the gateway, from its hello to its close. */
class GatewayLink {
  /** The daemon's own name for this connection. No frame can set or change it. */
  readonly linkId: string;
  private readonly dependencies: ShareLinkDependencies;
  private readonly limits: ShareLinkLimits;
  private readonly channels = new Map<string, ChannelSocket>();
  private readonly opening = new Set<string>();
  private readonly sessions = new Map<string, LinkSession>();
  private isReady = false;
  private isClosed = false;
  private lastSeenMs: number;
  /** The hello deadline until ready, the idle check afterwards. */
  private cancelTimer: () => void;
  private cancelRevalidation: (() => void) | null = null;
  private isRevalidating = false;
  private readonly refusedOpens: FixedWindow;
  private readonly dataFrames: FixedWindow;

  constructor(
    private readonly host: LinkHost,
    private readonly transport: DaemonLinkTransport,
  ) {
    this.dependencies = host.dependencies;
    this.limits = host.limits;
    this.refusedOpens = new FixedWindow(
      this.limits.refusedOpensPerWindow,
      this.limits.refusedOpenWindowMs,
    );
    this.dataFrames = new FixedWindow(this.limits.dataFramesPerLink, this.limits.dataFrameWindowMs);
    this.linkId = `gwl_${this.dependencies.randomBytes(LINK_ID_BYTES).toString("base64url")}`;
    this.lastSeenMs = this.dependencies.now();
    this.cancelTimer = this.dependencies.timers.set(
      () => this.drop("hello_timeout"),
      this.limits.helloTimeoutMs,
    );
    transport.onMessage((text) => this.receive(text));
    transport.onClose(() => this.drop("transport_closed"));
  }

  get hasPassedHello(): boolean {
    return this.isReady;
  }

  /** Ends the link: its nonces, its sessions and every channel go with it. */
  drop(reason: ShareLinkCloseReason): void {
    if (this.isClosed) return;
    this.isClosed = true;
    this.cancelTimer();
    this.stopRevalidation();
    try {
      this.transport.close();
    } catch {
      // The connection is being discarded; a transport that cannot close is already gone.
    }
    this.dependencies.admission.dropLink(this.linkId);
    const channels = [...this.channels.values()];
    this.channels.clear();
    this.sessions.clear();
    this.opening.clear();
    for (const channel of channels) channel.end(1001, "Link closed");
    this.host.forgotten(this);
    this.report({ kind: "link_closed", linkId: this.linkId, reason, wasReady: this.isReady });
  }

  bufferedAmount(): number {
    return this.transport.bufferedAmount?.() ?? 0;
  }

  /** Writes one `channel.data` frame. False when the frame was too large to send. */
  sendData(channelId: string, data: string): boolean {
    if (data.length > CHANNEL_DATA_TO_GATEWAY_LIMIT) return false;
    const text = JSON.stringify({ type: "channel.data", channelId, data });
    const mayOverflow = data.length > ALWAYS_FITS_LENGTH;
    if (mayOverflow && Buffer.byteLength(text, "utf8") > GATEWAY_LINK_MESSAGE_BYTES_LIMIT)
      return false;
    this.writeText(text);
    return true;
  }

  /**
   * Ends one channel. `tell` is false when the gateway closed it and already knows.
   * `later` defers the close event, for a close the socket server itself asked for:
   * a real WebSocket never emits close from inside its own `close()`.
   */
  closeChannel(
    channel: ChannelSocket,
    reason: GatewayChannelCloseReason,
    options: { tell: boolean; later?: boolean } = { tell: true },
  ): void {
    if (this.channels.get(channel.channelId) !== channel) return;
    this.channels.delete(channel.channelId);
    const session = this.sessions.get(channel.sessionKey);
    session?.channels.delete(channel);
    this.forgetIfUnused(channel.sessionKey);
    // A channel the gateway was never told about gets `refused`, not a close.
    if (options.tell && channel.isAnnounced)
      this.write({ type: "channel.close", channelId: channel.channelId, reason });
    if (this.channels.size === 0) this.stopRevalidation();
    const code = reason === "ended" ? 4403 : 1000;
    // Closed for writing at once, so nothing follows the close frame on this channel.
    channel.shut();
    if (options.later) queueMicrotask(() => channel.end(code, reason));
    else channel.end(code, reason);
  }

  reportFault(operation: ShareLinkOperation, error: unknown): void {
    this.report({ kind: "fault", linkId: this.linkId, operation, error });
  }

  private receive(text: string | null): void {
    if (this.isClosed) return;
    if (text === null || text.length > this.limits.incomingMessageLength) {
      this.drop("protocol");
      return;
    }
    const value = parseJson(text);
    const parsed = GatewayToDaemonFrameSchema.safeParse(value);
    if (!parsed.success) {
      this.refuseFrame(value);
      return;
    }
    this.lastSeenMs = this.dependencies.now();
    const frame = parsed.data;
    if (frame.type === "link.hello") this.hello(frame.credential);
    else if (this.isReady) this.handle(frame);
    // Anything before the hello means the peer is not the gateway.
    else this.drop("protocol");
  }

  /**
   * A frame outside the protocol ends the link, with one exception: channel data that
   * is only too long ends that channel with `limit`, so one bad frame does not sign
   * every other person out.
   */
  private refuseFrame(value: unknown): void {
    const channelId = this.isReady ? oversizedDataChannelId(value) : null;
    if (channelId === null) {
      this.drop("protocol");
      return;
    }
    this.lastSeenMs = this.dependencies.now();
    const channel = this.channels.get(channelId);
    if (channel) this.closeChannel(channel, "limit");
  }

  private hello(credential: string): void {
    // A second hello is as wrong as none: the credential is presented once.
    if (this.isReady) {
      this.drop("protocol");
      return;
    }
    if (!this.host.holdsCredential(credential)) {
      this.drop("bad_credential");
      return;
    }
    this.isReady = true;
    this.cancelTimer();
    this.host.promoted(this);
    this.report({ kind: "link_ready", linkId: this.linkId });
    this.write({ type: "link.ready", protocolVersion: GATEWAY_LINK_PROTOCOL_VERSION });
    this.watchIdle(this.limits.idleTimeoutMs);
  }

  private handle(frame: ReadyFrame): void {
    switch (frame.type) {
      case "link.ping":
        this.write({ type: "link.pong" });
        return;
      case "sign_in.begin":
        this.beginSignIn(frame.requestId, frame.bucket);
        return;
      case "sign_in.complete":
        void this.completeSignIn(frame);
        return;
      case "session.end":
        this.dependencies.admission.endSession(frame.sessionToken);
        this.closeSession(sessionKeyOf(frame.sessionToken));
        return;
      case "channel.open":
        void this.openChannel(frame);
        return;
      case "channel.data":
        this.deliverData(frame.channelId, frame.data);
        return;
      case "channel.close": {
        const channel = this.channels.get(frame.channelId);
        if (channel) this.closeChannel(channel, frame.reason, { tell: false });
        return;
      }
    }
  }

  private deliverData(channelId: string, data: string): void {
    const nowMs = this.dependencies.now();
    // Counted for the link even when the channel is unknown, so data for channels that
    // do not exist is bounded too.
    const linkHasRoom = this.dataFrames.add(nowMs);
    // Data can cross a close the daemon already sent; it is dropped.
    const channel = this.channels.get(channelId);
    if (!channel) return;
    // Only this channel ends. Closing the link would sign every other person out.
    if (linkHasRoom && channel.frames.add(nowMs)) channel.deliver(data);
    else this.closeChannel(channel, "limit");
  }

  private watchIdle(delayMs: number): void {
    this.cancelTimer = this.dependencies.timers.set(() => {
      const silentForMs = this.dependencies.now() - this.lastSeenMs;
      if (silentForMs >= this.limits.idleTimeoutMs) this.drop("idle");
      else this.watchIdle(this.limits.idleTimeoutMs - silentForMs);
    }, delayMs);
  }

  private beginSignIn(requestId: string, bucket: string): void {
    let result: DaemonToGatewayResult<"sign_in.begin.result"> = { status: "busy" };
    try {
      const begun = this.dependencies.admission.beginSignIn({ linkId: this.linkId, bucket });
      if (begun.status === "issued")
        result = { status: "issued", nonce: begun.nonce, expiresAt: begun.expiresAt };
    } catch (error) {
      // No nonce was issued, which is all the gateway needs to know.
      this.reportFault("begin_sign_in", error);
    }
    this.write({ type: "sign_in.begin.result", requestId, result });
  }

  private async completeSignIn(frame: SignInCompleteFrame): Promise<void> {
    let result: DaemonToGatewayResult<"sign_in.complete.result"> = { status: "refused" };
    try {
      const signedIn = await this.dependencies.admission.completeSignIn({
        linkId: this.linkId,
        nonce: frame.nonce,
        idToken: frame.idToken,
        inviteToken: frame.inviteToken,
      });
      // Copied field by field: the person, the principal and the invitation's fate stay here.
      if (signedIn.status === "signed_in")
        result = {
          status: "signed_in",
          sessionToken: signedIn.sessionToken,
          expiresAt: signedIn.expiresAt,
        };
    } catch (error) {
      this.reportFault("complete_sign_in", error);
    }
    this.write({ type: "sign_in.complete.result", requestId: frame.requestId, result });
  }

  private async openChannel(frame: ChannelOpenFrame): Promise<void> {
    const { requestId, channelId, sessionToken } = frame;
    const sessionKey = sessionKeyOf(sessionToken);
    let outcome: ChannelSocket | "refused" | "unavailable" = "refused";
    // Refused opens never end the link or hold up other opens: either would let anyone
    // who can make the gateway forward junk lock people out. An open that does not
    // resolve costs a hash and a map lookup, and what is reserved here is given back
    // below before the reply is written.
    if (this.hasRoomFor(channelId, sessionKey)) {
      const session = this.sessions.get(sessionKey) ?? newSession(sessionToken);
      this.sessions.set(sessionKey, session);
      // Counted before the admission service is asked, so opens in flight cannot
      // pass a limit together.
      session.opening += 1;
      this.opening.add(channelId);
      try {
        outcome = await this.admitChannel(channelId, sessionKey, session);
      } catch (error) {
        this.reportFault("open_channel", error);
      }
      if (this.isClosed) return;
      session.opening -= 1;
      this.opening.delete(channelId);
      this.forgetIfUnused(sessionKey);
    }
    if (typeof outcome === "string") {
      this.write({ type: "channel.open.result", requestId, channelId, status: "refused" });
      // The daemon having no room for a valid session is not the gateway's doing.
      if (outcome === "refused") this.countRefusedOpen();
      return;
    }
    outcome.isAnnounced = true;
    this.write({ type: "channel.open.result", requestId, channelId, status: "open" });
    this.startRevalidation();
  }

  private hasRoomFor(channelId: string, sessionKey: string): boolean {
    if (this.channels.has(channelId) || this.opening.has(channelId)) return false;
    if (this.channels.size + this.opening.size >= this.limits.channelsPerLink) return false;
    const session = this.sessions.get(sessionKey);
    const held = session ? session.channels.size + session.opening : 0;
    return held < this.limits.channelsPerSession;
  }

  private async admitChannel(
    channelId: string,
    sessionKey: string,
    session: LinkSession,
  ): Promise<ChannelSocket | "refused" | "unavailable"> {
    const resolution = await this.dependencies.admission.resolveSession({
      linkId: this.linkId,
      token: session.token,
    });
    if (this.isClosed || resolution.status !== "active") return "refused";
    const channel = new ChannelSocket(
      this,
      channelId,
      sessionKey,
      this.limits.framesBeforeAttach,
      new FixedWindow(this.limits.dataFramesPerChannel, this.limits.dataFrameWindowMs),
    );
    this.channels.set(channelId, channel);
    session.channels.add(channel);
    try {
      await this.dependencies.attach(channel, this.dependencies.socketMetadata, {
        principalId: personSessionPrincipalId(resolution.personId),
        permissions: [],
        signedInAt: new Date(resolution.signedInAt),
      });
    } catch (error) {
      this.closeChannel(channel, "closed");
      throw error;
    }
    // The socket server may have closed it during attach: shutting down, or the
    // person already holds as many sockets as allowed.
    return this.channels.get(channelId) === channel ? channel : "unavailable";
  }

  private closeSession(sessionKey: string): void {
    const session = this.sessions.get(sessionKey);
    if (!session) return;
    for (const channel of session.channels) this.closeChannel(channel, "ended");
  }

  private forgetIfUnused(sessionKey: string): void {
    const session = this.sessions.get(sessionKey);
    if (session && session.channels.size === 0 && session.opening === 0)
      this.sessions.delete(sessionKey);
  }

  private countRefusedOpen(): void {
    const nowMs = this.dependencies.now();
    const wasFull = this.refusedOpens.isFull(nowMs);
    this.refusedOpens.add(nowMs);
    // Once per window, so a flood cannot fill the log from here.
    if (!wasFull && this.refusedOpens.isFull(nowMs))
      this.report({ kind: "refused_opens_high", linkId: this.linkId });
  }

  /** One timer per link, and none while the link has no channel. */
  private startRevalidation(): void {
    if (this.cancelRevalidation !== null || this.isRevalidating || this.channels.size === 0) return;
    this.cancelRevalidation = this.dependencies.timers.set(() => {
      this.cancelRevalidation = null;
      void this.revalidate();
    }, this.limits.revalidateIntervalMs);
  }

  private stopRevalidation(): void {
    this.cancelRevalidation?.();
    this.cancelRevalidation = null;
  }

  /**
   * Asks the admission service about every session with an open channel. It is the
   * authority on expiry, a disabled person and ended sign-ins, and it reads the
   * person from the store on every call.
   */
  private async revalidate(): Promise<void> {
    this.isRevalidating = true;
    try {
      for (const [sessionKey, session] of this.sessions) {
        if (this.isClosed) return;
        if (session.channels.size === 0) continue;
        if (!(await this.isStillActive(session))) this.closeSession(sessionKey);
      }
    } finally {
      this.isRevalidating = false;
    }
    if (!this.isClosed) this.startRevalidation();
  }

  private async isStillActive(session: LinkSession): Promise<boolean> {
    try {
      const resolution = await this.dependencies.admission.resolveSession({
        linkId: this.linkId,
        token: session.token,
      });
      return resolution.status === "active";
    } catch (error) {
      // A session that cannot be confirmed is closed. The browser reconnects, and the
      // open asks again.
      this.reportFault("revalidate", error);
      return false;
    }
  }

  private write(frame: DaemonToGatewayFrame): void {
    this.writeText(JSON.stringify(frame));
  }

  private writeText(text: string): void {
    if (this.isClosed) return;
    try {
      this.transport.send(text);
    } catch {
      // A transport that cannot send is a dead link, whatever it threw.
      this.drop("send_failed");
    }
  }

  private report(event: ShareLinkEvent): void {
    this.dependencies.onEvent?.(event);
  }
}

type SocketEvent = "message" | "close" | "error";
type SocketListener = (...args: unknown[]) => void;

interface RegisteredListener {
  listener: SocketListener;
  isOnce: boolean;
}

/**
 * One channel as the socket server sees it: a WebSocket that carries text only. It
 * declares no `maxFrameBytes`, and with the chunking capability removed from the
 * browser's hello the socket server writes every frame whole.
 */
class ChannelSocket implements WebSocketLike {
  readyState = WS_OPEN;
  /** True once the gateway was told the channel is open. */
  isAnnounced = false;
  private readonly listeners = new Map<SocketEvent, RegisteredListener[]>();
  private held: string[] = [];
  private hasHello = false;
  private hasEnded = false;

  constructor(
    private readonly link: GatewayLink,
    readonly channelId: string,
    readonly sessionKey: string,
    private readonly heldLimit: number,
    /** Inbound `channel.data` frames, counted by the link. */
    readonly frames: FixedWindow,
  ) {}

  /** The link's backlog, so the socket server's own high-water mark applies to it. */
  get bufferedAmount(): number {
    return this.link.bufferedAmount();
  }

  send(data: string | Uint8Array | ArrayBuffer, callback?: (error?: Error) => void): void {
    if (this.readyState !== WS_OPEN) {
      callback?.(new Error("The channel is closed"));
      return;
    }
    // The link is text only. A binary frame means the socket server took this for an
    // ordinary socket, so the channel ends before anything else is written to it.
    if (typeof data !== "string" || !this.link.sendData(this.channelId, data)) {
      this.link.closeChannel(this, "limit", { tell: true, later: true });
      callback?.(new Error("The frame cannot be sent on a share channel"));
      return;
    }
    callback?.();
  }

  close(): void {
    this.link.closeChannel(this, "closed", { tell: true, later: true });
  }

  terminate(): void {
    this.close();
  }

  on(event: SocketEvent, listener: SocketListener): void {
    this.register(event, listener, false);
    if (event !== "message") return;
    const held = this.held;
    this.held = [];
    for (const data of held) this.emit("message", data, false);
  }

  once(event: "close" | "error", listener: SocketListener): void {
    this.register(event, listener, true);
  }

  /** One frame from the browser, as the gateway relayed it. */
  deliver(data: string): void {
    if (this.readyState !== WS_OPEN) return;
    // Every session frame is a JSON object. Anything else could be read as a binary
    // frame by the socket server, which looks at the first byte of text frames too.
    if (!data.startsWith("{")) {
      this.link.closeChannel(this, "limit");
      return;
    }
    const frame = this.hasHello ? data : this.withoutCredentials(data);
    if (this.listeners.has("message")) {
      this.emit("message", frame, false);
      return;
    }
    this.held.push(frame);
    if (this.held.length > this.heldLimit) this.link.closeChannel(this, "limit");
  }

  /** Stops reads and writes. The close event follows from `end`. Called by the link only. */
  shut(): void {
    this.readyState = WS_CLOSED;
    this.held = [];
  }

  /** Tells the socket server the socket closed, once. Called by the link only. */
  end(code: number, reason: string): void {
    if (this.hasEnded) return;
    this.hasEnded = true;
    this.shut();
    this.emit("close", code, reason);
    this.listeners.clear();
  }

  /**
   * The hello loses `auth` and the chunking capability. Admission was decided when the
   * channel opened, and a chunked frame is binary, which the link cannot carry. The
   * hello is serialized again so the socket server parses exactly what was checked.
   */
  private withoutCredentials(data: string): string {
    const value = parseJson(data);
    if (!isRecord(value) || value.type !== "hello") return data;
    this.hasHello = true;
    const { auth: _auth, ...hello } = value;
    if (isRecord(hello.capabilities)) {
      const { [CLIENT_CAPS.binaryChunkingV1]: _chunking, ...capabilities } = hello.capabilities;
      hello.capabilities = capabilities;
    }
    return JSON.stringify(hello);
  }

  private register(event: SocketEvent, listener: SocketListener, isOnce: boolean): void {
    const registered = this.listeners.get(event) ?? [];
    registered.push({ listener, isOnce });
    this.listeners.set(event, registered);
  }

  private emit(event: SocketEvent, ...args: unknown[]): void {
    const registered = this.listeners.get(event);
    if (!registered) return;
    this.listeners.set(
      event,
      registered.filter((entry) => !entry.isOnce),
    );
    for (const { listener } of registered) {
      try {
        listener(...args);
      } catch (error) {
        // One session's handler must not take the link, and every other person, down.
        this.link.reportFault("deliver", error);
        this.link.closeChannel(this, "closed");
      }
    }
  }
}

/** Counts events in windows of a fixed length. It holds two numbers, whatever the rate. */
class FixedWindow {
  private startedAtMs = 0;
  private count = 0;

  constructor(
    private readonly limit: number,
    private readonly windowMs: number,
  ) {}

  /** Counts one event. False once the window holds more than the limit. */
  add(nowMs: number): boolean {
    this.roll(nowMs);
    this.count += 1;
    return this.count <= this.limit;
  }

  /** True when the window already holds as many events as the limit. */
  isFull(nowMs: number): boolean {
    this.roll(nowMs);
    return this.count >= this.limit;
  }

  private roll(nowMs: number): void {
    if (nowMs - this.startedAtMs < this.windowMs) return;
    this.startedAtMs = nowMs;
    this.count = 0;
  }
}

type DaemonToGatewayResult<Type extends DaemonToGatewayFrame["type"]> = Extract<
  DaemonToGatewayFrame,
  { type: Type; result: unknown }
>["result"];

function newSession(token: string): LinkSession {
  return { token, channels: new Set(), opening: 0 };
}

/** Sessions are grouped by this, never by the token itself. */
function sessionKeyOf(token: string): string {
  return createHash("sha256").update(token, "utf8").digest("hex");
}

/** The channel of a `channel.data` frame whose only fault is data that is too long. */
function oversizedDataChannelId(value: unknown): string | null {
  if (!isRecord(value) || value.type !== "channel.data") return null;
  const channelId = GatewayChannelIdSchema.safeParse(value.channelId);
  if (!channelId.success || typeof value.data !== "string") return null;
  return value.data.length > CHANNEL_DATA_TO_DAEMON_LIMIT ? channelId.data : null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch (error) {
    if (error instanceof SyntaxError) return undefined;
    throw error;
  }
}
