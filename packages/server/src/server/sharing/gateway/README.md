# Share gateway

The gateway is the only Vorteo process on the public share hostname. It runs the Google sign-in redirect, keeps the browser's cookies and relays session frames between a signed-in person's browser and the daemon. The daemon decides everything about people: it issues the sign-in nonce, verifies Google's ID token, creates the session and admits each channel. See [Sharing](../../../../../../docs/sharing.md#gateway).

Status: the gateway, its process entrypoint (`gateway-process.ts`) and the daemon's end of the link are built and unit tested. The Cloudflare Access verifier and serving the interface are not built. A live Google sign-in has not been exercised. See [Running it](../../../../../../docs/sharing.md#running-it) for the settings.

## How it is meant to run

- **Its own account.** Run it under a separate OS account or in a container. The daemon's account can read the owner credential; the gateway's must not.
- **Its own hostname.** One HTTPS origin, such as `https://share.example.com`, that serves nothing else. Session cookies carry the `__Host-` prefix, so they stay on that exact host. Widgets and other untrusted content go on a different hostname.
- **Behind TLS.** The gateway speaks plain HTTP to one trusted front (a tunnel or reverse proxy) that terminates TLS and passes the original `Host` and `Origin` unchanged.
- **One way to the daemon.** It dials the daemon's link endpoint and nothing else.

It is given exactly these, and they are its only secrets:

| Setting                  | Secret | Notes                                                          |
| ------------------------ | ------ | -------------------------------------------------------------- |
| Public origin            | No     | Scheme and host only. Must be HTTPS.                           |
| Google client ID         | No     | The daemon is configured with the same value.                  |
| Google client secret     | Yes    | Sent only to Google's token endpoint.                          |
| Link credential          | Yes    | Sent only in `link.hello`.                                     |
| Cloudflare Access values | No     | Team domain and audience tag, when the extra gate is required. |

It must never be given:

- The daemon password, the owner password or its file, the `local-credential` file or an agent token.
- Read access to the daemon home, the installation state or the sharing store.
- A route to the daemon's owner listener or to the coordinator.
- Any signing key. It signs nothing; the state cookie needs no signature because every value in it is checked by Google or the daemon.

## What the entrypoint must do

`GatewayServer` takes requests and returns responses as plain values, so the entrypoint is a thin adapter:

1. Create a `GatewayLinkClient` with a `connect` function that opens the WebSocket to the daemon's link endpoint, and call `start()`.
2. For each HTTP request, build a `GatewayRequest` and write the `GatewayResponse` back. Send every header in the list, including both `Set-Cookie` entries.
3. Set `clientAddress` from the peer address, or from the forwarding header of the one front it trusts (for Cloudflare, `CF-Connecting-IP`). Never read a forwarding header from an untrusted peer. Behind a tunnel or proxy on the same machine every peer is `127.0.0.1`, and every limit here is per client network, so without the header all visitors are one client and one sender can lock the rest out. `gateway-process.ts` therefore refuses to start on a loopback address until the operator names the header or states that no proxy is in front.
4. For each upgrade request, call `handleUpgrade`. On refusal, write the response as plain HTTP and close. On acceptance, complete the WebSocket handshake and call `attach`, or call `abandon` if the handshake fails.
5. Wrap the browser socket as a `BrowserSocket`: text messages as strings, a binary message as `null`. Cap incoming messages at 64 KiB in the WebSocket library as well.
6. Answer any error thrown by `handleRequest` with a bare 500 and log only the error's name. An error can quote a request, and the token request holds the client secret.

Routes:

| Route                   | What it does                                                                       |
| ----------------------- | ---------------------------------------------------------------------------------- |
| `GET /auth/start`       | The sign-in page: fixed text and one button. Never asks the daemon anything.       |
| `POST /auth/start`      | The button. Gets a nonce from the daemon and answers 303 to Google.                |
| `GET /auth/callback`    | Google's redirect back. Exchanges the code and hands the ID token to the daemon.   |
| `POST /auth/sign-out`   | Ends the session and clears the cookie.                                            |
| `GET /join`, `/join.js` | The invitation page and its script.                                                |
| `POST /auth/invite`     | Takes the invitation token from the script, in a header, and parks it in a cookie. |
| WebSocket `/ws`         | The session relay.                                                                 |

Everything else is 404. A successful sign-in redirects to `/`, which serves nothing until the interface is served here.

## Starting a sign-in is a deliberate act

Each client network holds a small number of unfinished sign-ins at the daemon, and a new one pushes out that network's oldest. If a plain `GET` could start one, any web page could cancel its visitors' sign-ins with a few image tags. So only `POST /auth/start` starts one, and only when all of these hold:

- `Origin` is exactly the public origin. Browsers send it on every POST; a request without it is refused.
- `Sec-Fetch-Site`, when present, is `same-origin`. The value `none` means a typed or bookmarked address, which is never a POST from this page.
- `Sec-Fetch-Dest`, when present, is `document`. Anything else is a script, an image or a frame.

The `Sec-Fetch` headers may be absent because older browsers do not send them; `Origin` decides on its own there. A refused start answers 403 before the rate limiter, so another site cannot spend its visitor's allowance either.

The sign-in page's policy allows its form to post to this origin and to be redirected to Google's authorization endpoint, because Chrome applies `form-action` to the redirect that answers a form. No script is involved.

## Pages that hold a form

Every response carries `Referrer-Policy: no-referrer`, except a page that holds a form: the sign-in page and the entrypoint's signed-in page with its sign-out button. Those carry `same-origin`, and must be built with `formPage`. The invitation page at `/join` carries `same-origin` as well: its script takes the token out of the address before it asks for anything.

The reason is the `Origin` header. A form POST is a navigation, and for a navigation the browser derives `Origin` from the page's referrer policy: under `no-referrer` it sends the literal `null`, even to the page's own site. The Origin checks on `POST /auth/start` and `POST /auth/sign-out` would then refuse the site's own buttons. Under `same-origin` the form sends the real origin to this site only.

Nothing more reaches Google. The redirect to Google is a 303 that itself carries `no-referrer`; the browser follows it with a GET that has no `Origin` and no `Referer`. Observed with a local stand-in for Google on 2026-12-24 in Chromium and WebKit: the form POST from a `no-referrer` page arrived with `Origin: null`, from a `same-origin` page with the real origin, and the redirect target received neither header in both cases. Firefox was not run; the Fetch standard specifies the same behavior.

The invitation script's `fetch` is not affected. A script request keeps its origin under any referrer policy (the standard changes `Origin` by referrer policy only for requests that are not in `cors` mode, and `fetch` defaults to `cors`), which is also what Chromium and WebKit sent. So the invitation page stays on `no-referrer`.

The tests build each form POST from the headers the page was served with, so a page that loses `same-origin` fails them.

## The guest's reading page

`GET /` with a session cookie answers with the reading page: fixed markup, `/guest.js` and `/guest.css`. The source is `guest/guest-client.ts`, `guest/wire.ts` and `guest/guest.css`; `scripts/build-share-guest.mjs` bundles them into `dist/server/share-guest/` during the server build, and the entrypoint reads both files once at start. Without the bundle a signed-in guest sees a notice instead.

It is a separate small client, not the owner's app, so no owner-only code is served from the public origin. It has no dependency at run time and no schema library: `wire.ts` reads each frame field by field and keeps only what the page draws.

What is served, and to whom:

- The two files and the page hold no credential and nothing about the Host. The same bytes go to every caller. The files are answered without a cookie; the page is answered only when a session cookie is present, and a signed-out visitor gets the sign-in page.
- A cookie's presence proves nothing here. The daemon decides whether the session stands when the page opens `/ws`, and every answer after that passes the daemon's guard.

The page's policy is `default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self' wss://<share host>`, with the usual `base-uri`, `form-action` and `frame-ancestors`. No inline script or style runs, and the page can connect to this origin's socket and nowhere else, so text in a thread cannot run as code or be sent to another site. The page also writes every string from the daemon with `textContent`: nothing becomes markup, and a link in a message stays text. It holds the sign-out form, so it is built with `formPage`.

What it sends, after `hello`: `fetch_workspaces_request` and `fetch_agents_request` with a subscription, `fetch_agent_timeline_request` for the newest rows and for earlier pages, `agent.timeline.set_subscription.request` for the open thread, `subscription.release.request`, and `ping`. One test parses each against the wire schema and the guest operation table. The `hello` carries a client ID: a random value the browser makes and keeps in `localStorage` so a reload resumes one daemon session instead of opening another. The daemon keys a session by the signed-in person together with that ID, so another guest's ID gives nothing.

What a guest sees:

- **List.** The name of each shared workspace, and under it each shared thread's title and one status word. A thread shared on its own is listed under "Threads".
- **Thread.** Its title, and each timeline row: a message or reply as text; thinking, folded; a tool call as its name and the command, file path, search text or address it was given, opening to its output, file content or diff, cut at 20,000 characters; a task list; one fixed sentence each for an error, for a summarized conversation and for a move to another account or model. The guard sends fixed codes for those, never the original text, and the page draws its own sentence. Hidden notices and plugin rows are not drawn.

The guard rebuilds each timeline item from named fields before it leaves the daemon. Message text, reasoning and a tool call's name, state and detail are delivered. Model, profile and provider names, tool call metadata, error and notice text, compaction summaries, task owners and metadata, and plugin data are not; a switch of account or model and a plugin item arrive as a notice with a fixed code (`session_changed`, `notice_hidden`), and a hidden error reads `request_failed`. `server_info` still carries the daemon's `serverId`.

`scripts/share-guest-demo.ts` runs the page against made-up data for development. It is not compiled or packaged.

## Invitation links

An invitation link is `https://<share host>/join#<token>`. The token sits in the URL fragment, which browsers never send to a server, so it reaches no request URL, no proxy log and no `Referer`.

1. `GET /join` serves a fixed page that loads `/join.js`. There is no inline script; this page's policy allows scripts and requests to this origin only.
2. The script reads the fragment, removes it from the address bar and the tab's history entry, and sends the token to `POST /auth/invite` in the `X-Vorteo-Invite` header.
3. The gateway requires an exact `Origin`, checks the token's shape and answers 204 with the token in the `__Host-vorteo-share-invite` cookie for ten minutes.
4. The script moves on to `/auth/start`. When the person presses the button, the gateway moves the token into the sign-in state cookie and clears the invite cookie. The daemon receives it with the ID token at the callback.

`?invite=` on any URL is ignored, so no link format can put a token back into a request URL.

Why a header and not a form field: the gateway reads no request bodies, so the entrypoint stays a thin adapter, and another site cannot send a custom header without a preflight this server never answers.

What this costs:

- An invitation link needs JavaScript. Without it the page says so and nothing happens.
- The link itself is still a secret wherever the inviter sent it, and the browser may remember the full address it first opened, fragment included, in its history. The script removes it from the entry it can reach.
- A front proxy configured to log every request header would see the token once. URLs are logged by default almost everywhere; custom headers almost nowhere.
- The token rests in a cookie for up to ten minutes on that browser. It is `HttpOnly`, `Secure` and bound to this host.

An invitation is also bounded at the daemon by its expiry, its use count and, when set, its email list.

**Someone else's invitation.** An attacker can send a victim a `/join` link holding the attacker's own invitation, and the victim then redeems it with their Google account without having been told who invited them or to what. While access is read-only this gives the attacker nothing: the victim can read what the invitation grants and no more. Revisit it before any capability that writes, because the victim's actions would then land in a place the attacker chose. One fix is to show who is inviting and to what, and ask, before the invitation is redeemed.

## Daemon-side link endpoint

To be added by the wiring builder. The schemas in `link-protocol.ts` are the contract; `gateway-server.test.ts` has a `FakeDaemon` that answers as specified here.

**Where.** A WebSocket endpoint that carries only this protocol, preferably on its own loopback listener or Unix socket so the gateway account can be denied the owner listener entirely. Do not add it as a `hello.auth` kind on `/ws`: the link is not a session and must not be able to send a session message. The credential travels in the first frame, never in a header or URL. Disable compression. An incoming message limit of 256 KiB is enough; outgoing messages can reach `GATEWAY_LINK_MESSAGE_BYTES_LIMIT`.

**Parsing.** Every incoming message is one JSON text frame parsed with `GatewayToDaemonFrameSchema`. A binary message, invalid JSON, a frame that fails the schema, or any frame other than `link.hello` before the hello closes the connection.

**Frame sequence.**

1. Connection opens. The daemon names it with a fresh random `linkId` of its own. No value from a frame ever becomes the link ID.
2. `link.hello { protocolVersion, credential }` must arrive within 10 seconds. The daemon looks the credential up by hash. Match: reply `link.ready { protocolVersion }`. Anything else: close without a frame.
3. `sign_in.begin { requestId, bucket }`: call `admission.beginSignIn({ linkId, bucket })` and reply `sign_in.begin.result` with `{ status: "issued", nonce, expiresAt }` or `{ status: "busy" }`.
4. `sign_in.complete { requestId, nonce, idToken, inviteToken? }`: call `admission.completeSignIn({ linkId, nonce, idToken, inviteToken })`. On `signed_in` reply with `sessionToken` and `expiresAt` only. Drop `personId`, `principalId`, `signedInAt` and `redeemedInvite`: the gateway never learns who signed in. Every other outcome, a thrown error included, replies `{ status: "refused" }`.
5. `channel.open { requestId, channelId, sessionToken }`: call `admission.resolveSession({ linkId, token })`. When active, and the `channelId` is not already open on this link, create a virtual socket, admit it as `person:<personId>` with no permissions and the session's sign-in time, and reply `channel.open.result { status: "open" }`. Otherwise reply `"refused"`. The reply carries no reason.
6. `channel.data { channelId, data }` from the gateway: deliver `data` to that virtual socket as one text message. The first is the browser's hello; the gateway removes `auth`, and the daemon must ignore any `auth` regardless, because admission was decided in step 5. Ignore data for an unknown channel.
7. Each text frame the session writes goes out as `channel.data`. A frame longer than `CHANNEL_DATA_TO_GATEWAY_LIMIT` closes the channel with reason `limit`. Person sockets carry no binary frame.
8. `channel.close { channelId, reason }` in either direction ends the channel. The daemon sends it with reason `ended` when the session stops being valid, and the gateway then closes the browser socket.
9. `session.end { sessionToken }`: call `admission.endSession(token)` and close every channel opened with that token. No reply.
10. `link.ping`: reply `link.pong`. The gateway pings every 20 seconds and drops a link silent for 50; the daemon should close a link silent for 60.
11. Connection closes for any reason: call `admission.dropLink(linkId)` and close every virtual socket of the link.

**The daemon must also:**

- Close a person's channels at once when they are disabled, their sign-ins are ended, their capabilities become empty or their session expires. `resolveSession` reports no expiry today, so either expose it or resolve again on a timer.
- Cap channels per link and per session, and count refused `channel.open` attempts per link.
- Give the link no session and no principal that can send session messages. It can do nothing beyond these frames.
- Refuse to start the endpoint when no gateway credential exists, and store only the credential's hash.

## Limits the gateway applies

| What                                | Default                                   |
| ----------------------------------- | ----------------------------------------- |
| Sign-in starts per client network   | 10 per minute                             |
| Callbacks per client network        | 20 per minute                             |
| Socket upgrades per client network  | 60 per minute, refused attempts included  |
| Frames to the daemon, whole link    | 2,000 per 10 seconds                      |
| Browser message size                | 64 KiB, text only                         |
| Browser messages per connection     | 240 per 10 seconds                        |
| Bytes waiting for a slow browser    | 16 MiB                                    |
| Open sockets, total and per session | 256 and 8                                 |
| Link request without an answer      | 15 seconds, then the request fails closed |

A client network is the IPv4 address or the IPv6 /64. The daemon receives only a salted hash of it as the sign-in bucket.

**Socket upgrades.** Every attempt on `/ws` counts against its network before the gateway looks at `Origin` or the cookie, and a cookie that is not exactly a session token (`pvss.` and 43 base64url characters) is refused without asking the daemon. A flood of junk upgrades from one network reaches the daemon at most 60 times a minute.

**Many networks.** Each per-network limiter tracks 10,000 networks. When it is full it forgets the network seen longest ago; it never turns a new network away, which would let anyone with 10,000 addresses lock everyone else out. The cost: a sender with more addresses than that can cycle through them and come back to each with a fresh allowance, so past that scale these limiters stop pacing them. A single IPv6 /48 holds 65,536 such networks.

**The whole link.** What holds regardless of addresses is the link's total: sign-in requests, channel opens, session ends and browser frames together stay under 2,000 per 10 seconds (`framesPerWindow` and `frameWindowMs` on `GatewayLinkClient`). Channel closes, at most one per open, and pings are not counted. Over the total, sign-in requests answer 503, a sign-out still clears the cookie but the session lasts until it expires, and the channel whose frame went over is closed with 1013 so its browser reconnects. That channel may belong to a well-behaved reader: the bound protects the daemon, not fairness between readers.
