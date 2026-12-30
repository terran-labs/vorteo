import { generateKeyPairSync, randomBytes, sign } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test } from "vitest";
import type { SessionAdmission, WebSocketLike } from "../../websocket-server.js";
import { createAdmission, type AdmissionRefusalEvent } from "../admission.js";
import type { GoogleKeySource } from "../google-identity.js";
import { SharingStore, type IssuingAuthority } from "../sharing-store.js";
import {
  hashGatewayCredential,
  ShareLinkConfigError,
  ShareLinkEndpoint,
  type ShareLinkAttach,
  type ShareLinkEvent,
  type ShareLinkLimits,
} from "./daemon-link.js";
import {
  GatewayLinkClient,
  GatewayServer,
  INVITE_COOKIE,
  SESSION_COOKIE,
  SIGN_IN_STATE_COOKIE,
  systemTimers,
  type BrowserSocket,
  type GatewayRequest,
  type GatewayResponse,
  type GatewayTimers,
} from "./gateway-server.js";
import {
  CHANNEL_DATA_TO_DAEMON_LIMIT,
  CHANNEL_DATA_TO_GATEWAY_LIMIT,
  DaemonToGatewayFrameSchema,
  type DaemonToGatewayFrame,
  type GatewayToDaemonFrame,
} from "./link-protocol.js";

const ORIGIN = "https://share.example.com";
const HOST = "share.example.com";
const CLIENT_ID = "1234567890-abc.apps.googleusercontent.com";
const CREDENTIAL = "pvgw.0123456789abcdef.link-credential";
const OTHER_CREDENTIAL = "pvgw.fedcba9876543210.other-credential";
const KID = "google-key-1";
const OWNER: IssuingAuthority = { principalId: "owner", canIssue: () => true };
const HOUR_MS = 60 * 60 * 1000;
const ANA = { sub: "1001", email: "ana@example.com" };
const HELLO = {
  type: "hello",
  clientId: "tab-1",
  clientType: "browser",
  protocolVersion: 1,
  capabilities: { owned_subscriptions: true, binary_chunking_v1: true },
};

const google = generateKeyPairSync("rsa", { modulusLength: 2048 });
const GOOGLE_KEYS: GoogleKeySource = {
  getKey: async (kid) =>
    kid === KID ? { status: "found", key: google.publicKey } : { status: "unknown" },
};

const cleanups: Array<() => void> = [];

afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});

/** Timers that fire only when a test advances them. */
class ManualTimers implements GatewayTimers {
  ms = 0;
  private readonly entries = new Set<{ at: number; run: () => void }>();

  get pending(): number {
    return this.entries.size;
  }

  set(run: () => void, delayMs: number): () => void {
    const entry = { at: this.ms + delayMs, run };
    this.entries.add(entry);
    return () => this.entries.delete(entry);
  }

  advance(byMs: number): void {
    const target = this.ms + byMs;
    for (;;) {
      const [next] = [...this.entries]
        .filter((entry) => entry.at <= target)
        .sort((left, right) => left.at - right.at);
      if (!next) break;
      this.entries.delete(next);
      this.ms = next.at;
      next.run();
    }
    this.ms = target;
  }
}

/** One end of an in-memory connection. Delivery is asynchronous, as on a real socket. */
class PairEnd {
  readonly sent: string[] = [];
  peer: PairEnd | null = null;
  private isOpen = true;
  private message: (text: string | null) => void = () => undefined;
  private closeListener: () => void = () => undefined;

  send(text: string): void {
    if (!this.isOpen) throw new Error("closed");
    this.sent.push(text);
    this.push(text);
  }

  /** A binary message, which the transport reports as null. */
  sendBinary(): void {
    this.push(null);
  }

  close(): void {
    if (!this.isOpen) return;
    this.isOpen = false;
    const peer = this.peer;
    queueMicrotask(() => {
      this.closeListener();
      peer?.remoteClosed();
    });
  }

  onMessage(listener: (text: string | null) => void): void {
    this.message = listener;
  }

  onClose(listener: () => void): void {
    this.closeListener = listener;
  }

  private push(text: string | null): void {
    const peer = this.peer;
    queueMicrotask(() => {
      if (peer?.isOpen) peer.message(text);
    });
  }

  private remoteClosed(): void {
    if (!this.isOpen) return;
    this.isOpen = false;
    this.closeListener();
  }
}

function connectionPair(): { gatewayEnd: PairEnd; daemonEnd: PairEnd } {
  const gatewayEnd = new PairEnd();
  const daemonEnd = new PairEnd();
  gatewayEnd.peer = daemonEnd;
  daemonEnd.peer = gatewayEnd;
  return { gatewayEnd, daemonEnd };
}

class FakeBrowser implements BrowserSocket {
  readonly sent: string[] = [];
  closed: { code: number; reason: string } | null = null;
  private message: (text: string | null) => void = () => undefined;

  send(text: string): void {
    this.sent.push(text);
  }

  close(code: number, reason: string): void {
    this.closed = { code, reason };
  }

  onMessage(listener: (text: string | null) => void): void {
    this.message = listener;
  }

  onClose(): void {}

  bufferedAmount(): number {
    return 0;
  }

  receive(text: string): void {
    this.message(text);
  }
}

/** What the fake socket server saw of one attached virtual socket. */
interface Attached {
  ws: WebSocketLike;
  admission: SessionAdmission;
  received: string[];
  closes: unknown[][];
}

async function until(reached: () => boolean): Promise<void> {
  for (let turn = 0; turn < 2000 && !reached(); turn++)
    await new Promise<void>((resolve) => {
      setImmediate(resolve);
    });
  if (!reached()) throw new Error("The expected state was never reached");
}

/** Lets everything already in motion finish, for asserting that nothing happened. */
async function settle(): Promise<void> {
  for (let turn = 0; turn < 50; turn++)
    await new Promise<void>((resolve) => {
      setImmediate(resolve);
    });
}

function createDaemon(limits: Partial<ShareLinkLimits> = {}) {
  const directory = mkdtempSync(join(tmpdir(), "sharing-daemon-link-"));
  cleanups.push(() => rmSync(directory, { recursive: true, force: true }));
  const store = new SharingStore(directory);
  const refusals: AdmissionRefusalEvent[] = [];
  const events: ShareLinkEvent[] = [];
  const attached: Attached[] = [];
  const timers = new ManualTimers();
  // The store stamps with the system clock, so admission follows it. Only the
  // endpoint's own clock moves with the manual timers.
  const admission = createAdmission({
    clientId: CLIENT_ID,
    keys: GOOGLE_KEYS,
    store,
    now: () => Date.now(),
    randomBytes,
    onRefusal: (event) => refusals.push(event),
  });
  const attach: ShareLinkAttach = async (ws, _metadata, admitted) => {
    const record: Attached = { ws, admission: admitted, received: [], closes: [] };
    ws.on("message", (data) => {
      record.received.push(String(data));
      void ws.send(JSON.stringify({ echo: data }));
    });
    ws.on("close", (...args) => record.closes.push(args));
    attached.push(record);
  };
  const endpointFor = (credential: string) => {
    const endpoint = new ShareLinkEndpoint({
      admission,
      credentialHash: hashGatewayCredential(credential),
      attach,
      now: () => Date.now() + timers.ms,
      timers,
      randomBytes,
      limits,
      onEvent: (event) => events.push(event),
    });
    cleanups.push(() => endpoint.close());
    return endpoint;
  };
  const closedFor = (reason: string) =>
    events.some((event) => event.kind === "link_closed" && event.reason === reason);
  const readyLinkIds = () =>
    events.flatMap((event) => (event.kind === "link_ready" ? [event.linkId] : []));
  return {
    store,
    admission,
    refusals,
    events,
    attached,
    timers,
    endpoint: endpointFor(CREDENTIAL),
    endpointFor,
    closedFor,
    readyLinkIds,
  };
}

type Daemon = ReturnType<typeof createDaemon>;

/** The real gateway link client and server, dialing the endpoint in memory. */
function createGateway(endpoint: ShareLinkEndpoint, credential: string = CREDENTIAL) {
  const daemonEnds: PairEnd[] = [];
  const state = { idToken: "" };
  const link = new GatewayLinkClient({
    connect: async () => {
      const { gatewayEnd, daemonEnd } = connectionPair();
      daemonEnds.push(daemonEnd);
      endpoint.accept(daemonEnd);
      return gatewayEnd;
    },
    credential,
    timers: systemTimers,
    now: () => Date.now(),
  });
  cleanups.push(() => link.stop());
  link.start();
  const server = new GatewayServer(
    {
      publicOrigin: ORIGIN,
      google: { clientId: CLIENT_ID, clientSecret: "google-client-secret" },
      cloudflareAccess: null,
    },
    {
      link,
      fetch: async () => ({
        ok: true,
        text: async () => JSON.stringify({ id_token: state.idToken }),
      }),
      now: () => Date.now(),
      randomBytes,
      timers: systemTimers,
    },
  );
  /** Every frame the daemon wrote towards this gateway. */
  const fromDaemon = (): DaemonToGatewayFrame[] =>
    daemonEnds.flatMap((end) =>
      end.sent.map((text) => DaemonToGatewayFrameSchema.parse(JSON.parse(text))),
    );
  return { link, server, state, daemonEnds, fromDaemon };
}

type Gateway = ReturnType<typeof createGateway>;

async function connectedGateway(endpoint: ShareLinkEndpoint): Promise<Gateway> {
  const gateway = createGateway(endpoint);
  await until(() => gateway.link.isUp());
  return gateway;
}

function request(
  method: string,
  url: string,
  headers: Record<string, string> = {},
): GatewayRequest {
  return { method, url, headers: { host: HOST, ...headers }, clientAddress: "203.0.113.7" };
}

function header(response: GatewayResponse, name: string): string[] {
  return response.headers
    .filter(([key]) => key.toLowerCase() === name.toLowerCase())
    .map(([, value]) => value);
}

/** The `name=value` pair a browser would send back. */
function cookiePair(response: GatewayResponse, name: string): string {
  const cookie = header(response, "set-cookie").find((value) => value.startsWith(`${name}=`));
  return cookie?.split(";", 1)[0] ?? "";
}

const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");

function idToken(guest: { sub: string; email: string }, nonce: string): string {
  const nowSeconds = Math.floor(Date.now() / 1000);
  const payload = encode({
    iss: "https://accounts.google.com",
    aud: CLIENT_ID,
    azp: CLIENT_ID,
    sub: guest.sub,
    email: guest.email,
    email_verified: true,
    name: guest.email,
    nonce,
    iat: nowSeconds - 5,
    exp: nowSeconds + 3600,
  });
  const signed = `${encode({ alg: "RS256", kid: KID, typ: "JWT" })}.${payload}`;
  const signature = sign("RSA-SHA256", Buffer.from(signed), google.privateKey);
  return `${signed}.${signature.toString("base64url")}`;
}

async function invitation(daemon: Daemon): Promise<string> {
  const { token } = await daemon.store.createInvite(
    {
      place: { kind: "workspace", id: "ws-1" },
      capabilities: ["place.read", "thread.read"],
      preset: null,
      groupId: null,
      emailAllowlist: null,
      expiresAt: new Date(Date.now() + HOUR_MS).toISOString(),
      maxUses: 5,
    },
    OWNER,
  );
  return token;
}

/** Starts a sign-in and returns the daemon's nonce with the state the browser keeps. */
async function startSignIn(gateway: Gateway, invite?: string) {
  // An invitation reaches the gateway in a header and travels on in a cookie.
  const headers: Record<string, string> = {};
  if (invite !== undefined) {
    const accepted = await gateway.server.handleRequest(
      request("POST", "/auth/invite", { origin: ORIGIN, "x-vorteo-invite": invite }),
    );
    expect(accepted.status).toBe(204);
    headers.cookie = cookiePair(accepted, INVITE_COOKIE);
  }
  // The start is the sign-in page's own button: a POST from this origin.
  headers.origin = ORIGIN;
  const response = await gateway.server.handleRequest(request("POST", "/auth/start", headers));
  expect(response.status).toBe(303);
  const location = new URL(header(response, "location")[0] ?? "about:blank");
  return {
    nonce: location.searchParams.get("nonce") ?? "",
    state: location.searchParams.get("state") ?? "",
    cookie: cookiePair(response, SIGN_IN_STATE_COOKIE),
  };
}

/** The whole Google sign-in through an invitation. Returns the session cookie pair. */
async function signIn(daemon: Daemon, gateway: Gateway): Promise<string> {
  const started = await startSignIn(gateway, await invitation(daemon));
  gateway.state.idToken = idToken(ANA, started.nonce);
  const response = await gateway.server.handleRequest(
    request("GET", `/auth/callback?state=${started.state}&code=auth-code`, {
      cookie: started.cookie,
    }),
  );
  expect(response.status).toBe(303);
  return cookiePair(response, SESSION_COOKIE);
}

function upgrade(gateway: Gateway, cookie: string) {
  return gateway.server.handleUpgrade(request("GET", "/ws", { origin: ORIGIN, cookie }));
}

async function openBrowser(gateway: Gateway, cookie: string): Promise<FakeBrowser> {
  const decision = await upgrade(gateway, cookie);
  if (!decision.accepted) throw new Error("The upgrade was refused");
  const browser = new FakeBrowser();
  decision.attach(browser);
  return browser;
}

/** A connection driven frame by frame, for what the real gateway never sends. */
function rawLink(endpoint: ShareLinkEndpoint) {
  const { gatewayEnd, daemonEnd } = connectionPair();
  const frames: DaemonToGatewayFrame[] = [];
  gatewayEnd.onMessage((text) => {
    if (text !== null) frames.push(DaemonToGatewayFrameSchema.parse(JSON.parse(text)));
  });
  endpoint.accept(daemonEnd);
  const send = (frame: GatewayToDaemonFrame) => gatewayEnd.send(JSON.stringify(frame));
  const next = async <Type extends DaemonToGatewayFrame["type"]>(type: Type) => {
    const isWanted = (frame: DaemonToGatewayFrame) => frame.type === type;
    await until(() => frames.some(isWanted));
    const [frame] = frames.splice(frames.findIndex(isWanted), 1);
    return frame as Extract<DaemonToGatewayFrame, { type: Type }>;
  };
  return { gatewayEnd, frames, send, next };
}

test("refuses to exist without the hash of a gateway credential", () => {
  const daemon = createDaemon();
  expect(
    () =>
      new ShareLinkEndpoint({
        admission: daemon.admission,
        credentialHash: "",
        attach: async () => undefined,
        now: () => Date.now(),
        timers: daemon.timers,
        randomBytes,
      }),
  ).toThrow(ShareLinkConfigError);
});

test("signs a person in through an invitation and relays a channel both ways", async () => {
  const daemon = createDaemon();
  const gateway = await connectedGateway(daemon.endpoint);
  const cookie = await signIn(daemon, gateway);
  const browser = await openBrowser(gateway, cookie);

  const person = await daemon.store.findPerson({
    issuer: "https://accounts.google.com",
    subject: ANA.sub,
  });
  const [socket] = daemon.attached;
  expect(socket?.admission.principalId).toBe(`person:${person?.id}`);
  expect(socket?.admission.permissions).toEqual([]);
  expect(socket?.admission.signedInAt).toBeInstanceOf(Date);
  expect(Object.keys(socket?.admission ?? {}).sort()).toEqual([
    "permissions",
    "principalId",
    "signedInAt",
  ]);

  // The real gateway strips `auth` itself, so the chunking capability shows the
  // daemon's own pass over the hello.
  browser.receive(JSON.stringify({ ...HELLO, auth: { kind: "password", password: "x" } }));
  await until(() => browser.sent.length === 1);
  const hello = { ...HELLO, capabilities: { owned_subscriptions: true } };
  expect(socket?.received.map((text) => JSON.parse(text))).toEqual([hello]);
  const echoed = JSON.parse(browser.sent[0] ?? "null") as { echo: string };
  expect(JSON.parse(echoed.echo)).toEqual(hello);

  // Nothing the gateway received names the person, and the sign-in result holds
  // exactly the token and its expiry.
  const frames = gateway.fromDaemon();
  const everything = JSON.stringify(frames);
  expect(everything).not.toContain(person?.id ?? "no person");
  expect(everything).not.toContain(ANA.email);
  const signedIn = frames.find((frame) => frame.type === "sign_in.complete.result");
  const result = signedIn?.type === "sign_in.complete.result" ? signedIn.result : {};
  expect(Object.keys(result).sort()).toEqual(["expiresAt", "sessionToken", "status"]);
});

test("closes a connection that presents the wrong credential without a frame", async () => {
  const daemon = createDaemon();
  const gateway = createGateway(daemon.endpoint, OTHER_CREDENTIAL);
  await until(() => daemon.closedFor("bad_credential"));

  expect(gateway.link.isUp()).toBe(false);
  expect(gateway.daemonEnds.flatMap((end) => end.sent)).toEqual([]);
  expect(daemon.readyLinkIds()).toEqual([]);
  const response = await gateway.server.handleRequest(
    request("POST", "/auth/start", { origin: ORIGIN }),
  );
  expect(response.status).toBe(503);
});

test("refuses a session token on a link other than the one that created it", async () => {
  const daemon = createDaemon();
  const first = await connectedGateway(daemon.endpoint);
  const second = createGateway(daemon.endpointFor(OTHER_CREDENTIAL), OTHER_CREDENTIAL);
  await until(() => second.link.isUp());
  const cookie = await signIn(daemon, first);

  expect(await upgrade(second, cookie)).toMatchObject({
    accepted: false,
    response: { status: 403 },
  });
  expect(daemon.refusals.at(-1)?.reason).toBe("session_wrong_link");
  expect(daemon.attached).toEqual([]);
  // The owner of the session is not signed out by the attempt.
  expect((await upgrade(first, cookie)).accepted).toBe(true);
});

test("a newer link with the credential replaces the older one and ends its sessions", async () => {
  const daemon = createDaemon();
  const older = await connectedGateway(daemon.endpoint);
  const cookie = await signIn(daemon, older);
  const browser = await openBrowser(older, cookie);

  const newer = await connectedGateway(daemon.endpoint);
  await until(() => browser.closed !== null);

  expect(daemon.closedFor("replaced")).toBe(true);
  expect(browser.closed?.code).toBe(1013);
  expect(daemon.attached[0]?.closes).toHaveLength(1);
  expect(await upgrade(newer, cookie)).toMatchObject({ accepted: false });
});

test("closes a disabled person's channel within the re-validation interval", async () => {
  const daemon = createDaemon({ revalidateIntervalMs: 5_000 });
  const gateway = await connectedGateway(daemon.endpoint);
  const cookie = await signIn(daemon, gateway);
  const browser = await openBrowser(gateway, cookie);
  const person = await daemon.store.findPerson({
    issuer: "https://accounts.google.com",
    subject: ANA.sub,
  });
  // The idle check and the re-validation timer.
  expect(daemon.timers.pending).toBe(2);

  // A pass over an enabled person changes nothing and schedules the next one.
  daemon.timers.advance(5_000);
  await until(() => daemon.timers.pending === 2);
  expect(browser.closed).toBeNull();

  await daemon.store.disablePerson(person?.id ?? "", OWNER.principalId);
  daemon.timers.advance(4_999);
  await settle();
  expect(browser.closed).toBeNull();
  daemon.timers.advance(1);
  await until(() => browser.closed !== null);

  expect(browser.closed).toEqual({ code: 4403, reason: "Session ended" });
  expect(daemon.attached[0]?.ws.readyState).toBe(3);
  expect(daemon.attached[0]?.closes).toHaveLength(1);
  // No channel is left, so the timer is gone, and the lapsed session cannot resume.
  expect(daemon.timers.pending).toBe(1);
  expect(await upgrade(gateway, cookie)).toMatchObject({
    accepted: false,
    response: { status: 403 },
  });
});

test("a dropped link closes every virtual socket and ends its nonces and sessions", async () => {
  const daemon = createDaemon();
  const gateway = await connectedGateway(daemon.endpoint);
  const cookie = await signIn(daemon, gateway);
  await openBrowser(gateway, cookie);
  await openBrowser(gateway, cookie);
  const pending = await startSignIn(gateway);
  const [linkId = ""] = daemon.readyLinkIds();

  gateway.link.stop();
  await until(() => daemon.closedFor("transport_closed"));

  expect(daemon.attached.map((socket) => [socket.ws.readyState, socket.closes.length])).toEqual([
    [3, 1],
    [3, 1],
  ]);
  expect(daemon.timers.pending).toBe(0);
  const token = cookie.slice(cookie.indexOf("=") + 1);
  expect((await daemon.admission.resolveSession({ linkId, token })).status).toBe("refused");
  expect(daemon.refusals.at(-1)?.reason).toBe("session_unknown");
  const late = { linkId, nonce: pending.nonce, idToken: idToken(ANA, pending.nonce) };
  expect((await daemon.admission.completeSignIn(late)).status).toBe("refused");
  expect(daemon.refusals.at(-1)?.reason).toBe("nonce_unknown");
});

test.each([
  { name: "a frame over the size limit", frame: "x".repeat(CHANNEL_DATA_TO_GATEWAY_LIMIT + 1) },
  { name: "a binary frame", frame: new Uint8Array([0x31, 1, 0, 3, 1]) },
])("closes the channel with `limit` when the session writes $name", async ({ frame }) => {
  const daemon = createDaemon();
  const gateway = await connectedGateway(daemon.endpoint);
  const browser = await openBrowser(gateway, await signIn(daemon, gateway));
  const [socket] = daemon.attached;

  void socket?.ws.send(frame);
  await until(() => browser.closed !== null);

  expect(browser.closed?.code).toBe(1008);
  const frames = gateway.fromDaemon();
  expect(frames.filter((sent) => sent.type === "channel.close")).toMatchObject([
    { reason: "limit" },
  ]);
  expect(frames.filter((sent) => sent.type === "channel.data")).toEqual([]);
  expect(socket?.ws.readyState).toBe(3);
  expect(socket?.closes).toHaveLength(1);
  // Only that channel ended.
  expect(gateway.link.isUp()).toBe(true);
});

test("a flood of refused opens neither ends the link nor keeps an honest open out", async () => {
  const daemon = createDaemon({ refusedOpensPerWindow: 3, refusedOpenWindowMs: 60_000 });
  const gateway = await connectedGateway(daemon.endpoint);
  const cookie = await signIn(daemon, gateway);
  const browser = await openBrowser(gateway, cookie);

  for (let attempt = 0; attempt < 6; attempt++) {
    const forged = `${SESSION_COOKIE}=pvss.${String(attempt).repeat(43)}`;
    expect((await upgrade(gateway, forged)).accepted).toBe(false);
  }
  // Twice the count, and the log hears of it once.
  expect(daemon.events.filter((event) => event.kind === "refused_opens_high")).toHaveLength(1);
  expect(daemon.events.filter((event) => event.kind === "link_closed")).toEqual([]);
  expect(gateway.link.isUp()).toBe(true);
  expect(browser.closed).toBeNull();

  // In the same window, an honest open is admitted and both channels relay.
  const second = await openBrowser(gateway, cookie);
  browser.receive(JSON.stringify(HELLO));
  second.receive(JSON.stringify(HELLO));
  await until(() => browser.sent.length === 1 && second.sent.length === 1);
  // Nothing of the forged opens is left behind: two sockets, two timers, no more.
  expect(daemon.attached).toHaveLength(2);
  expect(daemon.timers.pending).toBe(2);
});

test("connections that never say hello cannot keep the gateway out", async () => {
  const daemon = createDaemon({ pendingLinks: 4 });
  for (let silent = 0; silent < 4; silent++) rawLink(daemon.endpoint);

  const gateway = await connectedGateway(daemon.endpoint);
  expect(gateway.link.isUp()).toBe(true);
  // The oldest silent connection made room; the gateway's own was never the one dropped.
  const closed = () => daemon.events.filter((event) => event.kind === "link_closed");
  expect(closed()).toMatchObject([{ reason: "too_many_pending", wasReady: false }]);

  daemon.timers.advance(10_000);
  expect(closed().map((event) => event.reason)).toEqual([
    "too_many_pending",
    "hello_timeout",
    "hello_timeout",
    "hello_timeout",
  ]);
  expect(gateway.link.isUp()).toBe(true);
});

test("frame by frame: oversized data, a duplicate channel, session end, ping and binary", async () => {
  const daemon = createDaemon({ dataFramesPerChannel: 3 });
  const link = rawLink(daemon.endpoint);
  link.send({ type: "link.hello", protocolVersion: 1, credential: CREDENTIAL });
  await link.next("link.ready");

  link.send({ type: "sign_in.begin", requestId: "r1", bucket: "a".repeat(64) });
  const begun = (await link.next("sign_in.begin.result")).result;
  if (begun.status !== "issued") throw new Error("no nonce issued");
  link.send({
    type: "sign_in.complete",
    requestId: "r2",
    nonce: begun.nonce,
    idToken: idToken(ANA, begun.nonce),
    inviteToken: await invitation(daemon),
  });
  const signedIn = (await link.next("sign_in.complete.result")).result;
  if (signedIn.status !== "signed_in") throw new Error("sign-in refused");
  const { sessionToken } = signedIn;

  const open = (requestId: string, channelId: string) =>
    link.send({ type: "channel.open", requestId, channelId, sessionToken });
  open("r3", "c1");
  expect((await link.next("channel.open.result")).status).toBe("open");
  open("r4", "c1");
  expect((await link.next("channel.open.result")).status).toBe("refused");
  open("r5", "c2");
  expect((await link.next("channel.open.result")).status).toBe("open");

  // Too long for the schema, which would otherwise end the whole link.
  const oversized = `{${"x".repeat(CHANNEL_DATA_TO_DAEMON_LIMIT)}`;
  link.gatewayEnd.send(JSON.stringify({ type: "channel.data", channelId: "c1", data: oversized }));
  expect(await link.next("channel.close")).toEqual({
    type: "channel.close",
    channelId: "c1",
    reason: "limit",
  });
  // Text that is not a JSON object could be taken for a binary frame by the socket server.
  link.send({ type: "channel.data", channelId: "c2", data: "1not-an-object" });
  expect(await link.next("channel.close")).toMatchObject({ channelId: "c2", reason: "limit" });
  expect(daemon.attached.map((socket) => socket.received)).toEqual([[], []]);

  // One frame more than the rate allows ends that channel and leaves the link up.
  open("r6", "c3");
  expect((await link.next("channel.open.result")).status).toBe("open");
  for (let sent = 0; sent < 4; sent++)
    link.send({ type: "channel.data", channelId: "c3", data: `{"n":${sent}}` });
  expect(await link.next("channel.close")).toMatchObject({ channelId: "c3", reason: "limit" });
  expect(daemon.attached[2]?.received).toEqual(['{"n":0}', '{"n":1}', '{"n":2}']);

  open("r6b", "c5");
  expect((await link.next("channel.open.result")).status).toBe("open");
  link.send({ type: "session.end", sessionToken });
  expect(await link.next("channel.close")).toMatchObject({ channelId: "c5", reason: "ended" });
  open("r7", "c4");
  expect((await link.next("channel.open.result")).status).toBe("refused");

  // A ping keeps the link past the idle timeout; silence then closes it.
  daemon.timers.advance(59_000);
  link.send({ type: "link.ping" });
  await link.next("link.pong");
  daemon.timers.advance(59_000);
  await settle();
  expect(daemon.closedFor("idle")).toBe(false);
  daemon.timers.advance(1_000);
  expect(daemon.closedFor("idle")).toBe(true);

  const second = rawLink(daemon.endpoint);
  second.send({ type: "link.hello", protocolVersion: 1, credential: CREDENTIAL });
  await second.next("link.ready");
  second.gatewayEnd.sendBinary();
  await until(() => daemon.closedFor("protocol"));

  // A connection that never says hello is closed at the deadline.
  rawLink(daemon.endpoint);
  daemon.timers.advance(10_000);
  expect(daemon.closedFor("hello_timeout")).toBe(true);
  expect(daemon.timers.pending).toBe(0);
});
