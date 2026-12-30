import { createHash } from "node:crypto";
import { describe, expect, test } from "vitest";
import {
  GatewayLinkClient,
  formPage,
  GatewayServer,
  SECURITY_HEADERS,
  INVITE_COOKIE,
  networkOf,
  SESSION_COOKIE,
  SIGN_IN_STATE_COOKIE,
  type BrowserSocket,
  type CloudflareAccessVerifier,
  type GatewayFetch,
  type GatewayLimits,
  type GatewayLinkTransport,
  type GatewayRequest,
  type GatewayResponse,
  type GatewayTimers,
} from "./gateway-server.js";
import { SessionInboundMessageSchema } from "@getpaseo/protocol/messages";
import { PERSON_ALLOWED_OPERATIONS, satisfiesPersonConstraints } from "../person-operations.js";
import { staticPage, type GatewayPages } from "./gateway-process.js";
import { readRow, requests } from "./guest/wire.js";
import {
  GatewayToDaemonFrameSchema,
  type DaemonToGatewayFrame,
  type GatewayToDaemonFrame,
} from "./link-protocol.js";

const ORIGIN = "https://share.example.com";
const HOST = "share.example.com";
const CLIENT_ID = "1234567890-abc.apps.googleusercontent.com";
const CLIENT_SECRET = "google-client-secret";
const CREDENTIAL = "pvgw.0123456789abcdef.link-credential";
const NONCE = "daemon-nonce-1";
const SESSION = `pvss.${"s".repeat(43)}`;
const FORGED_SESSION = `pvss.${"f".repeat(43)}`;
const INVITE = `pvsi.0123456789abcdef.${"i".repeat(43)}`;
const GOOD_ID_TOKEN = "header.payload.signature";
const START_MS = Date.parse("2026-12-24T12:00:00.000Z");
const HOUR_MS = 60 * 60 * 1000;
const ADDRESS = "203.0.113.7";
const PAGES: GatewayPages = {
  guest: { script: "/* guest script */", style: "/* guest style */" },
  publicOrigin: ORIGIN,
};

/** The daemon's end of the link, answering as the real endpoint is specified to. */
class FakeDaemon implements GatewayLinkTransport {
  readonly received: GatewayToDaemonFrame[] = [];
  isBusy = false;
  private message: (text: string) => void = () => undefined;
  private closeListener: () => void = () => undefined;
  private isOpen = true;

  send(text: string): void {
    if (!this.isOpen) throw new Error("closed");
    const frame = GatewayToDaemonFrameSchema.parse(JSON.parse(text));
    this.received.push(frame);
    const reply = this.replyTo(frame);
    if (reply) this.emit(reply);
  }

  close(): void {
    this.isOpen = false;
  }

  onMessage(listener: (text: string) => void): void {
    this.message = listener;
  }

  onClose(listener: () => void): void {
    this.closeListener = listener;
  }

  emit(frame: DaemonToGatewayFrame): void {
    this.message(JSON.stringify(frame));
  }

  disconnect(): void {
    this.isOpen = false;
    this.closeListener();
  }

  framesOf<Type extends GatewayToDaemonFrame["type"]>(
    type: Type,
  ): Extract<GatewayToDaemonFrame, { type: Type }>[] {
    return this.received.filter(
      (frame): frame is Extract<GatewayToDaemonFrame, { type: Type }> => frame.type === type,
    );
  }

  private replyTo(frame: GatewayToDaemonFrame): DaemonToGatewayFrame | null {
    if (frame.type === "link.hello") {
      return frame.credential === CREDENTIAL ? { type: "link.ready", protocolVersion: 1 } : null;
    }
    if (frame.type === "sign_in.begin") {
      const expiresAt = new Date(START_MS + 10 * 60 * 1000).toISOString();
      return {
        type: "sign_in.begin.result",
        requestId: frame.requestId,
        result: this.isBusy ? { status: "busy" } : { status: "issued", nonce: NONCE, expiresAt },
      };
    }
    if (frame.type === "sign_in.complete") {
      const isAdmitted = frame.idToken === GOOD_ID_TOKEN && frame.nonce === NONCE;
      const expiresAt = new Date(START_MS + 12 * HOUR_MS).toISOString();
      return {
        type: "sign_in.complete.result",
        requestId: frame.requestId,
        result: isAdmitted
          ? { status: "signed_in", sessionToken: SESSION, expiresAt }
          : { status: "refused" },
      };
    }
    if (frame.type === "channel.open") {
      return {
        type: "channel.open.result",
        requestId: frame.requestId,
        channelId: frame.channelId,
        status: frame.sessionToken === SESSION ? "open" : "refused",
      };
    }
    return null;
  }
}

class FakeSocket implements BrowserSocket {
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

  receive(text: string | null): void {
    this.message(text);
  }
}

interface TokenCall {
  url: string;
  form: URLSearchParams;
}

interface HarnessOptions {
  limits?: Partial<GatewayLimits>;
  linkFramesPerWindow?: number;
  idToken?: string;
  access?: { verifier?: CloudflareAccessVerifier };
}

// Timers never fire here: no test waits for a deadline.
const idleTimers: GatewayTimers = { set: () => () => undefined };

async function createHarness(options: HarnessOptions = {}) {
  const daemon = new FakeDaemon();
  const tokenCalls: TokenCall[] = [];
  const fetchToken: GatewayFetch = async (url, tokenRequest) => {
    tokenCalls.push({ url, form: new URLSearchParams(tokenRequest.body) });
    return {
      ok: true,
      text: async () => JSON.stringify({ id_token: options.idToken ?? GOOD_ID_TOKEN }),
    };
  };
  let lastFill = 0;
  const link = new GatewayLinkClient({
    connect: async () => daemon,
    credential: CREDENTIAL,
    timers: idleTimers,
    now: () => START_MS,
    framesPerWindow: options.linkFramesPerWindow,
  });
  link.start();
  await expect.poll(() => link.isUp()).toBe(true);
  const server = new GatewayServer(
    {
      publicOrigin: ORIGIN,
      google: { clientId: CLIENT_ID, clientSecret: CLIENT_SECRET },
      cloudflareAccess: options.access
        ? { teamDomain: "team.cloudflareaccess.com", audience: "aud-tag" }
        : null,
      limits: options.limits,
    },
    {
      link,
      fetch: fetchToken,
      now: () => START_MS,
      randomBytes: (size) => Buffer.alloc(size, ++lastFill),
      timers: idleTimers,
      accessVerifier: options.access?.verifier,
    },
  );
  return { daemon, server, tokenCalls };
}

type Harness = Awaited<ReturnType<typeof createHarness>>;

function request(
  method: string,
  url: string,
  headers: Record<string, string | undefined> = {},
  clientAddress: string | null = ADDRESS,
): GatewayRequest {
  return { method, url, headers: { host: HOST, ...headers }, clientAddress };
}

function headerValues(response: GatewayResponse, name: string): string[] {
  return response.headers
    .filter(([key]) => key.toLowerCase() === name.toLowerCase())
    .map(([, value]) => value);
}

function setCookieFor(response: GatewayResponse, name: string): string | undefined {
  return headerValues(response, "set-cookie").find((cookie) => cookie.startsWith(`${name}=`));
}

/** The `name=value` pair a browser would send back. */
function cookiePair(setCookie: string | undefined): string {
  return setCookie?.split(";", 1)[0] ?? "";
}

/**
 * The Origin a browser sends with a form POST from this page: the real one only when
 * the page was not served with `no-referrer`, otherwise the literal `null`.
 */
function formOriginFrom(formPageResponse: GatewayResponse): string {
  expect(formPageResponse.body).toContain('<form method="post"');
  return headerValues(formPageResponse, "referrer-policy").join() === "no-referrer"
    ? "null"
    : ORIGIN;
}

/** The sign-in page's button being pressed. */
function startRequest(
  headers: Record<string, string | undefined> = {},
  clientAddress: string | null = ADDRESS,
  path = "/auth/start",
): GatewayRequest {
  return request("POST", path, { origin: ORIGIN, ...headers }, clientAddress);
}

async function startSignIn(harness: Harness, headers: Record<string, string> = {}) {
  const response = await harness.server.handleRequest(startRequest(headers));
  const location = new URL(headerValues(response, "location")[0] ?? "about:blank");
  const cookie = cookiePair(setCookieFor(response, SIGN_IN_STATE_COOKIE));
  return { response, location, cookie, state: location.searchParams.get("state") ?? "" };
}

async function signIn(harness: Harness): Promise<GatewayResponse> {
  const started = await startSignIn(harness);
  return harness.server.handleRequest(
    request("GET", `/auth/callback?state=${started.state}&code=auth-code`, {
      cookie: started.cookie,
    }),
  );
}

async function openSocket(harness: Harness): Promise<FakeSocket> {
  const decision = await harness.server.handleUpgrade(
    request("GET", "/ws", { origin: ORIGIN, cookie: `${SESSION_COOKIE}=${SESSION}` }),
  );
  if (!decision.accepted) throw new Error("The upgrade was refused");
  const socket = new FakeSocket();
  decision.attach(socket);
  return socket;
}

describe("pages that hold a form", () => {
  // Chrome sends `Origin: null` with a form POST from a no-referrer page. These build
  // the POST from the headers the page was actually served with, so the page and the
  // Origin check cannot drift apart again.
  test("the sign-in page's button starts a sign-in", async () => {
    const harness = await createHarness();
    const signInPage = await harness.server.handleRequest(request("GET", "/auth/start"));
    const started = await harness.server.handleRequest(
      request("POST", "/auth/start", { origin: formOriginFrom(signInPage) }),
    );

    expect(headerValues(signInPage, "referrer-policy")).toEqual(["same-origin"]);
    expect(started.status).toBe(303);
    // Nothing about this site goes on to Google with the redirect.
    expect(headerValues(started, "referrer-policy")).toEqual(["no-referrer"]);
  });

  test("the signed-in page's button signs out", async () => {
    const harness = await createHarness();
    const cookie = `${SESSION_COOKIE}=${SESSION}`;
    const signedInPage = staticPage(request("GET", "/", { cookie }), PAGES);
    if (signedInPage === null) throw new Error("no signed-in page");
    const signedOut = await harness.server.handleRequest(
      request("POST", "/auth/sign-out", { origin: formOriginFrom(signedInPage), cookie }),
    );

    expect(headerValues(signedInPage, "referrer-policy")).toEqual(["same-origin"]);
    expect(signedOut.status).toBe(303);
  });

  test("a sign-out form on a no-referrer page is refused", async () => {
    const harness = await createHarness();
    const noReferrerPage = { ...formPage('<form method="post">'), headers: [...SECURITY_HEADERS] };
    const refused = await harness.server.handleRequest(
      request("POST", "/auth/sign-out", { origin: formOriginFrom(noReferrerPage) }),
    );

    expect(refused.status).toBe(403);
  });
});

describe("guest page", () => {
  test("runs only its own script and connects only to its own origin", () => {
    const cookie = `${SESSION_COOKIE}=${SESSION}`;
    const signedOut = staticPage(request("GET", "/"), PAGES);
    const signedIn = staticPage(request("GET", "/", { cookie }), PAGES);
    const script = staticPage(request("GET", "/guest.js"), PAGES);
    const policy = signedIn ? headerValues(signedIn, "content-security-policy").join() : "";
    const sources = Object.fromEntries(
      policy.split("; ").map((directive) => {
        const [name, ...values] = directive.split(" ");
        return [name, values];
      }),
    );

    // A signed-out visitor is not handed the reading page.
    expect(signedOut?.body).not.toContain("guest.js");
    expect(sources["default-src"]).toEqual(["'none'"]);
    expect(sources["script-src"]).toEqual(["'self'"]);
    expect(sources["style-src"]).toEqual(["'self'"]);
    expect(sources["connect-src"]).toEqual(["'self'", `wss://${HOST}`]);
    expect(script ? headerValues(script, "x-content-type-options") : []).toEqual(["nosniff"]);
    // Only a plain GET of the exact path is answered.
    expect(staticPage(request("POST", "/guest.js"), PAGES)).toBeNull();
    expect(staticPage(request("GET", "/guest.js/"), PAGES)).toBeNull();
  });

  test("sends only requests a guest may send, and draws the guard's codes as sentences", () => {
    const cursor = { epoch: "e1", seq: 4 };
    const sent = [
      requests.places("r1", "s1"),
      requests.threads("r2", "s2"),
      requests.tail("r3", "agent-1", 100),
      requests.older("r4", "agent-1", cursor, 100),
      requests.follow("r5", ["agent-1"]),
      requests.release("r6", "s1"),
    ];

    for (const message of sent) {
      const parsed = SessionInboundMessageSchema.parse(message);
      expect(PERSON_ALLOWED_OPERATIONS.has(parsed.type)).toBe(true);
      expect(satisfiesPersonConstraints(parsed)).toBe(true);
    }
    const notice = (message: string) => readRow({ type: "notification", level: "info", message });
    expect(notice("notice_hidden")).toBeNull();
    expect(notice("session_changed")?.kind).toBe("note");
    // No code reaches the reader as text.
    const drawn = [
      notice("session_changed"),
      readRow({ type: "error", message: "request_failed" }),
    ];
    expect(JSON.stringify(drawn)).not.toMatch(/session_changed|request_failed/);
  });
});

describe("sign-in start", () => {
  test("redirects to Google with PKCE, state and the daemon's nonce", async () => {
    const harness = await createHarness();
    const { response, location, cookie } = await startSignIn(harness);

    expect(response.status).toBe(303);
    expect(location.origin + location.pathname).toBe(
      "https://accounts.google.com/o/oauth2/v2/auth",
    );
    const [, state, verifier] = /=([^.]+)\.([^.]+)\./.exec(cookie) ?? [];
    expect(Object.fromEntries(location.searchParams)).toMatchObject({
      client_id: CLIENT_ID,
      redirect_uri: `${ORIGIN}/auth/callback`,
      response_type: "code",
      scope: "openid email profile",
      state,
      nonce: NONCE,
      code_challenge: createHash("sha256")
        .update(verifier ?? "")
        .digest("base64url"),
      code_challenge_method: "S256",
    });
    expect(setCookieFor(response, SIGN_IN_STATE_COOKIE)).toMatch(
      /^__Host-vorteo-share-signin=[^;]+; Path=\/; Max-Age=600; Secure; HttpOnly; SameSite=Lax$/,
    );
  });

  test("sends the daemon a bucket that does not contain the client address", async () => {
    const harness = await createHarness();
    await startSignIn(harness);

    const [begin] = harness.daemon.framesOf("sign_in.begin");
    expect(begin?.bucket).toMatch(/^[0-9a-f]{64}$/);
    expect(JSON.stringify(harness.daemon.received)).not.toContain(ADDRESS);
  });

  test("tells the person to retry when the daemon is busy, and sets no cookie", async () => {
    const harness = await createHarness();
    harness.daemon.isBusy = true;
    const { response } = await startSignIn(harness);

    expect(response.status).toBe(503);
    expect(headerValues(response, "set-cookie")).toEqual([]);
  });

  test("limits starts per client network, counting an IPv6 /64 as one client", async () => {
    const harness = await createHarness({ limits: { signInStartsPerMinute: 2 } });
    const from = (address: string) => harness.server.handleRequest(startRequest({}, address));

    expect((await from("2001:db8:1:2::1")).status).toBe(303);
    expect((await from("2001:db8:1:2:ffff::9")).status).toBe(303);
    expect((await from("2001:db8:1:2:aaaa:bbbb:cccc:dddd")).status).toBe(429);
    expect((await from("2001:db8:1:3::1")).status).toBe(303);
    expect(harness.daemon.framesOf("sign_in.begin")).toHaveLength(3);
  });

  test.each([
    { name: "a plain GET", method: "GET", headers: {}, status: 200 },
    {
      name: "a cross-site GET",
      method: "GET",
      headers: { "sec-fetch-site": "cross-site", "sec-fetch-dest": "image" },
      status: 200,
    },
    {
      name: "a cross-site POST",
      method: "POST",
      headers: { origin: "https://evil.example.com", "sec-fetch-site": "cross-site" },
      status: 403,
    },
    { name: "a POST with no Origin", method: "POST", headers: {}, status: 403 },
    // What a form sends from a page served with `Referrer-Policy: no-referrer`.
    { name: "a POST with a null Origin", method: "POST", headers: { origin: "null" }, status: 403 },
    {
      name: "a POST claiming this origin from another site",
      method: "POST",
      headers: { origin: ORIGIN, "sec-fetch-site": "cross-site", "sec-fetch-dest": "document" },
      status: 403,
    },
    {
      name: "a same-origin POST that is not a navigation",
      method: "POST",
      headers: { origin: ORIGIN, "sec-fetch-site": "same-origin", "sec-fetch-dest": "empty" },
      status: 403,
    },
  ])("starts no sign-in for $name", async ({ method, headers, status }) => {
    // One allowed start per minute: a refusal that spent it would show below.
    const harness = await createHarness({ limits: { signInStartsPerMinute: 1 } });
    const response = await harness.server.handleRequest(request(method, "/auth/start", headers));
    const own = await harness.server.handleRequest(
      startRequest({ "sec-fetch-site": "same-origin", "sec-fetch-dest": "document" }),
    );

    expect(response.status).toBe(status);
    expect(headerValues(response, "set-cookie")).toEqual([]);
    expect(own.status).toBe(303);
    expect(harness.daemon.framesOf("sign_in.begin")).toHaveLength(1);
  });
});

describe("sign-in callback", () => {
  test("exchanges the code with the verifier and sets the session cookie", async () => {
    const harness = await createHarness();
    const response = await signIn(harness);

    expect(response.status).toBe(303);
    expect(headerValues(response, "location")).toEqual(["/"]);
    expect(setCookieFor(response, SESSION_COOKIE)).toBe(
      `${SESSION_COOKIE}=${SESSION}; Path=/; Max-Age=43200; Secure; HttpOnly; SameSite=Lax`,
    );
    expect(setCookieFor(response, SIGN_IN_STATE_COOKIE)).toContain("Max-Age=0");

    const [call] = harness.tokenCalls;
    expect(call?.url).toBe("https://oauth2.googleapis.com/token");
    expect(Object.fromEntries(call?.form ?? [])).toMatchObject({
      grant_type: "authorization_code",
      code: "auth-code",
      redirect_uri: `${ORIGIN}/auth/callback`,
      client_id: CLIENT_ID,
      client_secret: CLIENT_SECRET,
    });
    expect(call?.form.get("code_verifier")).toMatch(/^[A-Za-z0-9_-]{43}$/);
    // The daemon gets the token exactly as Google returned it, and never the client secret.
    expect(harness.daemon.framesOf("sign_in.complete")[0]).toMatchObject({
      nonce: NONCE,
      idToken: GOOD_ID_TOKEN,
    });
    expect(JSON.stringify(harness.daemon.received)).not.toContain(CLIENT_SECRET);
  });

  test("takes an invitation from the page's header and puts it in no URL", async () => {
    const harness = await createHarness();
    const accepted = await harness.server.handleRequest(
      request("POST", "/auth/invite", { origin: ORIGIN, "x-vorteo-invite": INVITE }),
    );
    const started = await startSignIn(harness, {
      cookie: cookiePair(setCookieFor(accepted, INVITE_COOKIE)),
    });
    const finished = await harness.server.handleRequest(
      request("GET", `/auth/callback?state=${started.state}&code=auth-code`, {
        cookie: started.cookie,
      }),
    );

    expect(accepted.status).toBe(204);
    expect(setCookieFor(accepted, INVITE_COOKIE)).toBe(
      `${INVITE_COOKIE}=${INVITE}; Path=/; Max-Age=600; Secure; HttpOnly; SameSite=Lax`,
    );
    for (const response of [accepted, started.response, finished]) {
      expect(headerValues(response, "location").join()).not.toContain("pvsi");
      expect(headerValues(response, "location").join()).not.toContain("i".repeat(43));
    }
    expect(setCookieFor(started.response, INVITE_COOKIE)).toContain("Max-Age=0");
    expect(harness.daemon.framesOf("sign_in.complete")[0]?.inviteToken).toBe(INVITE);
  });

  test.each([
    {
      name: "the sign-in URL",
      method: "POST",
      path: `/auth/start?invite=${INVITE}`,
      headers: { origin: ORIGIN },
    },
    {
      name: "another site",
      method: "POST",
      path: "/auth/invite",
      headers: { origin: "https://evil.example.com", "x-vorteo-invite": INVITE },
    },
  ])("takes no invitation from $name", async ({ method, path, headers }) => {
    const harness = await createHarness();
    const response = await harness.server.handleRequest(request(method, path, headers));

    expect(headerValues(response, "set-cookie").join()).not.toContain(INVITE);
  });

  test("serves the invitation page with a script file and no inline script", async () => {
    const harness = await createHarness();
    const joinPage = await harness.server.handleRequest(request("GET", "/join"));
    const script = await harness.server.handleRequest(request("GET", "/join.js"));

    expect(joinPage.body).toContain('<script src="/join.js" defer></script>');
    expect(joinPage.body.match(/<script/g)).toHaveLength(1);
    expect(headerValues(joinPage, "content-security-policy").join()).toContain("script-src 'self'");
    expect(headerValues(joinPage, "referrer-policy")).toEqual(["same-origin"]);
    expect(headerValues(script, "content-type")).toEqual(["text/javascript; charset=utf-8"]);
    expect(script.body).toContain("location.hash");
  });

  test.each([
    {
      name: "a state that differs from the cookie",
      alter: (started: { cookie: string; state: string }) => ({
        cookie: started.cookie,
        state: `${started.state.slice(0, -1)}_`,
      }),
    },
    {
      name: "a state cookie with no PKCE verifier",
      alter: (started: { cookie: string; state: string }) => ({
        cookie: started.cookie.replace(/^([^.]+)\.[^.]+\./, "$1.."),
        state: started.state,
      }),
    },
    {
      name: "no state cookie",
      alter: (started: { cookie: string; state: string }) => ({ cookie: "", state: started.state }),
    },
  ])("refuses $name before contacting Google or the daemon", async ({ alter }) => {
    const harness = await createHarness();
    const altered = alter(await startSignIn(harness));
    const response = await harness.server.handleRequest(
      request("GET", `/auth/callback?state=${altered.state}&code=auth-code`, {
        cookie: altered.cookie,
      }),
    );

    expect(response.status).toBe(400);
    expect(harness.tokenCalls).toEqual([]);
    expect(harness.daemon.framesOf("sign_in.complete")).toEqual([]);
    expect(setCookieFor(response, SESSION_COOKIE)).toBeUndefined();
  });

  test("relays the daemon's refusal as the one no-access page", async () => {
    const harness = await createHarness({ idToken: "token-the-daemon-rejects" });
    const response = await signIn(harness);

    expect(response.status).toBe(403);
    expect(response.body).toContain("This sign-in did not give you access.");
    expect(setCookieFor(response, SESSION_COOKIE)).toBeUndefined();
  });
});

describe("WebSocket upgrade", () => {
  test.each([
    { name: "another site's Origin", headers: { origin: "https://evil.example.com" } },
    { name: "an Origin that only starts with ours", headers: { origin: `${ORIGIN}.evil.example` } },
    { name: "no Origin", headers: {} },
    { name: "no session cookie", headers: { origin: ORIGIN }, withoutCookie: true },
  ])("refuses $name without asking the daemon", async ({ headers, withoutCookie }) => {
    const harness = await createHarness();
    const cookie = withoutCookie ? {} : { cookie: `${SESSION_COOKIE}=${SESSION}` };
    const decision = await harness.server.handleUpgrade(
      request("GET", "/ws", { ...headers, ...cookie }),
    );

    expect(decision).toMatchObject({ accepted: false, response: { status: 403 } });
    expect(harness.daemon.framesOf("channel.open")).toEqual([]);
  });

  test("relays the daemon's refusal of a forged cookie with no detail", async () => {
    const harness = await createHarness();
    const upgrade = (headers: Record<string, string>) =>
      harness.server.handleUpgrade(request("GET", "/ws", { origin: ORIGIN, ...headers }));
    const forged = await upgrade({ cookie: `${SESSION_COOKIE}=${FORGED_SESSION}` });
    const missing = await upgrade({});

    expect(harness.daemon.framesOf("channel.open")).toHaveLength(1);
    expect(forged).toMatchObject({ accepted: false, response: { status: 403 } });
    // Identical to the answer for no cookie at all.
    expect(forged).toEqual(missing);
  });

  test("relays frames both ways and removes credentials from the browser's hello", async () => {
    const harness = await createHarness();
    const socket = await openSocket(harness);
    const channelId = harness.daemon.framesOf("channel.open")[0]?.channelId ?? "";

    socket.receive(
      JSON.stringify({
        type: "hello",
        clientId: "tab-1",
        auth: { kind: "password", password: "x" },
      }),
    );
    socket.receive('{"type":"session","message":{"type":"ping"}}');
    harness.daemon.emit({ type: "channel.data", channelId, data: '{"type":"server_info"}' });

    expect(harness.daemon.framesOf("channel.data").map((frame) => frame.data)).toEqual([
      '{"type":"hello","clientId":"tab-1"}',
      '{"type":"session","message":{"type":"ping"}}',
    ]);
    expect(socket.sent).toEqual(['{"type":"server_info"}']);
  });

  test.each([
    { name: "a binary message", send: (socket: FakeSocket) => socket.receive(null), code: 1003 },
    {
      name: "an oversized message",
      send: (socket: FakeSocket) => socket.receive("x".repeat(64 * 1024 + 1)),
      code: 1009,
    },
    {
      name: "more messages than the rate allows",
      send: (socket: FakeSocket) => {
        for (let sent = 0; sent < 4; sent++) socket.receive('{"type":"hello"}');
      },
      code: 1008,
    },
    {
      name: "a first message that is not a hello",
      send: (socket: FakeSocket) => socket.receive('{"type":"session"}'),
      code: 1008,
    },
  ])("closes the socket and the channel on $name", async ({ send, code }) => {
    const harness = await createHarness({ limits: { browserFramesPerWindow: 3 } });
    const socket = await openSocket(harness);
    send(socket);

    expect(socket.closed?.code).toBe(code);
    expect(harness.daemon.framesOf("channel.close")).toMatchObject([{ reason: "limit" }]);
  });

  test("lets a flood of upgrades from one network reach the daemon only up to the limit", async () => {
    const harness = await createHarness({ limits: { upgradesPerMinute: 5 } });
    const attempt = (cookie: string) =>
      harness.server.handleUpgrade(
        request("GET", "/ws", { origin: ORIGIN, cookie: `${SESSION_COOKIE}=${cookie}` }),
      );
    // Shaped like a secret, but not like a session token: never worth asking about.
    const misshapen = await attempt("pvss.too-short");
    const decisions = await Promise.all(
      Array.from({ length: 2000 }, () => attempt(FORGED_SESSION)),
    );

    expect(misshapen).toMatchObject({ accepted: false, response: { status: 403 } });
    expect(harness.daemon.framesOf("channel.open")).toHaveLength(4);
    expect(decisions.filter((decision) => !decision.accepted)).toHaveLength(2000);
    expect(decisions.at(-1)).toMatchObject({ response: { status: 429 } });
  });

  test("forgets the network seen longest ago instead of refusing a new one", async () => {
    const harness = await createHarness({ limits: { upgradesPerMinute: 1 } });
    const statusFrom = async (address: string) => {
      const decision = await harness.server.handleUpgrade(request("GET", "/ws", {}, address));
      return decision.accepted ? 101 : decision.response.status;
    };

    expect([await statusFrom("192.0.2.1"), await statusFrom("192.0.2.1")]).toEqual([403, 429]);
    for (let network = 0; network < 10_000; network++)
      await statusFrom(`10.${network >> 8}.${network & 255}.1`);
    // The newest network is tracked, not turned away for lack of room.
    expect(await statusFrom("10.39.15.1")).toBe(429);
    // The cost: the first network was forgotten and starts a fresh window.
    expect(await statusFrom("192.0.2.1")).toBe(403);
  });

  test("ends a channel, not the link, when browsers exceed the link's total frame rate", async () => {
    const harness = await createHarness({ linkFramesPerWindow: 4 });
    const socket = await openSocket(harness);
    for (let sent = 0; sent < 5; sent++) socket.receive('{"type":"hello"}');
    const start = await harness.server.handleRequest(startRequest());

    // One frame went to opening the channel, three carried data.
    expect(harness.daemon.framesOf("channel.data")).toHaveLength(3);
    expect(harness.daemon.framesOf("channel.close")).toMatchObject([{ reason: "limit" }]);
    expect(socket.closed?.code).toBe(1013);
    expect(start.status).toBe(503);
    expect(harness.daemon.framesOf("sign_in.begin")).toEqual([]);
  });

  test("closes the browser socket when the daemon closes the channel", async () => {
    const harness = await createHarness();
    const socket = await openSocket(harness);
    const channelId = harness.daemon.framesOf("channel.open")[0]?.channelId ?? "";
    harness.daemon.emit({ type: "channel.close", channelId, reason: "ended" });

    expect(socket.closed).toEqual({ code: 4403, reason: "Session ended" });
    // The daemon already knows; nothing is echoed back.
    expect(harness.daemon.framesOf("channel.close")).toEqual([]);
  });
});

describe("sign out", () => {
  test("ends the session at the daemon and clears the cookie", async () => {
    const harness = await createHarness();
    const response = await harness.server.handleRequest(
      request("POST", "/auth/sign-out", { origin: ORIGIN, cookie: `${SESSION_COOKIE}=${SESSION}` }),
    );

    expect(harness.daemon.framesOf("session.end")).toMatchObject([{ sessionToken: SESSION }]);
    expect(setCookieFor(response, SESSION_COOKIE)).toBe(
      `${SESSION_COOKIE}=; Path=/; Max-Age=0; Secure; HttpOnly; SameSite=Lax`,
    );
  });

  test("refuses a request from another site", async () => {
    const harness = await createHarness();
    const response = await harness.server.handleRequest(
      request("POST", "/auth/sign-out", {
        origin: "https://evil.example.com",
        cookie: `${SESSION_COOKIE}=${SESSION}`,
      }),
    );

    expect(response.status).toBe(403);
    expect(harness.daemon.framesOf("session.end")).toEqual([]);
  });
});

describe("failing closed", () => {
  test("refuses sign-in and upgrades, and closes open sockets, while the link is down", async () => {
    const harness = await createHarness();
    const started = await startSignIn(harness);
    const socket = await openSocket(harness);
    harness.daemon.disconnect();

    const start = await harness.server.handleRequest(startRequest());
    const callback = await harness.server.handleRequest(
      request("GET", `/auth/callback?state=${started.state}&code=auth-code`, {
        cookie: started.cookie,
      }),
    );
    const upgrade = await harness.server.handleUpgrade(
      request("GET", "/ws", { origin: ORIGIN, cookie: `${SESSION_COOKIE}=${SESSION}` }),
    );

    expect([start.status, callback.status]).toEqual([503, 503]);
    expect(upgrade).toMatchObject({ accepted: false, response: { status: 503 } });
    expect(socket.closed?.code).toBe(1013);
    expect(harness.tokenCalls).toEqual([]);
  });

  test.each([
    { name: "no verifier is installed", verifier: undefined, assertion: "a.b.c", status: 403 },
    {
      name: "the verifier rejects the assertion",
      verifier: { verify: async () => false },
      assertion: "a.b.c",
      status: 403,
    },
    {
      name: "the assertion is missing",
      verifier: { verify: async () => true },
      assertion: undefined,
      status: 403,
    },
    {
      name: "the verifier accepts the assertion",
      verifier: { verify: async () => true },
      assertion: "a.b.c",
      status: 303,
    },
  ])("with Cloudflare Access required and $name, answers $status", async (access) => {
    const harness = await createHarness({ access: { verifier: access.verifier } });
    const headers = access.assertion ? { "cf-access-jwt-assertion": access.assertion } : {};
    const response = await harness.server.handleRequest(startRequest(headers));

    expect(response.status).toBe(access.status);
    expect(harness.daemon.framesOf("sign_in.begin")).toHaveLength(access.status === 303 ? 1 : 0);
  });

  test("refuses a request for another host", async () => {
    const harness = await createHarness();
    const response = await harness.server.handleRequest(
      request("GET", "/auth/start", { host: "127.0.0.1:8443" }),
    );

    expect(response.status).toBe(400);
  });
});

test("every response carries the security headers", async () => {
  const harness = await createHarness();
  const responses = [
    (await startSignIn(harness)).response,
    await signIn(harness),
    await harness.server.handleRequest(request("GET", "/nothing-here")),
    await harness.server.handleRequest(request("POST", "/auth/sign-out")),
  ];

  for (const response of responses) {
    const csp = headerValues(response, "content-security-policy").join();
    expect(headerValues(response, "cache-control")).toEqual(["no-store"]);
    expect(csp).toContain("default-src 'none'");
    expect(csp).toContain("frame-ancestors 'none'");
    expect(csp).not.toContain("unsafe-inline");
    expect(headerValues(response, "x-content-type-options")).toEqual(["nosniff"]);
    expect(headerValues(response, "referrer-policy")).toEqual(["no-referrer"]);
    expect(headerValues(response, "set-cookie").join()).not.toContain("Domain");
  }
});

test.each([
  { address: "203.0.113.7", network: "203.0.113.7" },
  { address: "::ffff:203.0.113.7", network: "203.0.113.7" },
  { address: "2001:db8:1:2:3:4:5:6", network: "2001:db8:1:2::/64" },
  { address: "2001:DB8::1", network: "2001:db8:0:0::/64" },
  { address: "fe80::1%en0", network: "fe80:0:0:0::/64" },
  { address: "not-an-address", network: "unknown" },
  { address: null, network: "unknown" },
])("buckets $address as $network", ({ address, network }) => {
  expect(networkOf(address)).toBe(network);
});
