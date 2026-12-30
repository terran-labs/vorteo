# Sharing

Sharing lets the owner give other people, signed in with Google, authority over specific folders and workspaces. This page is the design contract. It says which parts are built; anything not marked built is a decision, not shipped behavior.

Status on 2026-12-28: read-only sharing is built and off by default. The policy engine, store, session guard, Google sign-in, gateway, the owner's Sharing screen and the guest's reading page exist and are tested in isolation; see "Running it" for how an operator switches it on. No daemon has run with sharing on, and no live Google sign-in has been made. Sending messages, execution isolation, groups management and everything beyond reading are decisions, not shipped behavior.

Sharing runs on macOS and Linux Hosts only: the daemon and gateway talk over a Unix socket file protected by its mode. On a Windows Host the configuration is refused and sharing stays off.

Managing sharing needs the owner's app signed in with the Host's password. A Host with no daemon password cannot manage sharing, because any local process could claim to be the app.

## Decisions

Owner decisions of 2026-12-22 and 2026-12-23:

- **Google sign-in only.** No anonymous or name-only joins. Other providers can follow; the schema already names the provider and issuer.
- **Isolated execution by default.** A person other than the owner runs code only where execution is isolated, unless the owner explicitly trusts them with the Host account for one workspace.
- **One platform.** Sharing, multi-person threads, shared documents, boards, widgets, workspace apps and hot-reloaded plugins use one places tree and one policy engine.

Carried over from the provisional decision of 2026-11-03: public traffic gets its own hostname and its own gateway process, and never reaches the owner's daemon or coordinator listeners directly. Neither grants authority to a loopback peer as such; the exposure is that anything able to reach them and read the daemon user's files can present an owner credential.

Owner decision of 2026-12-24: sign-in is Google OpenID Connect with PKCE, run by the gateway, which can additionally require a Cloudflare Access assertion. The daemon, not the gateway, verifies the resulting ID token and creates the session; see [Gateway](#gateway).

## Places

```text
root
 ├── space (shared folder)
 │    ├── space
 │    └── workspace ── thread, thing (document, board, widget)
 └── workspace (not in any space)
```

- A **space** is a server-enforced folder stored by the sharing store. Sidebar folders stay cosmetic and per person; they are never a security boundary.
- **Workspaces** and **threads** keep their registries. The sharing store records only where a workspace sits (`ShareWorkspacePlacement`) and how it runs code for other people.
- A thread belongs to its agent's workspace. A thing belongs to the workspace or space that created it.
- Projects are not places. A workspace is shared, or the space holding it; a project is the owner's grouping.

## People and groups

A person exists only once they redeem an invitation; signing in with an uninvited account creates nothing. A person is keyed by sign-in identity `(issuer, subject)`, with the issuer stored in one canonical spelling. Email is display data and the way to address an invitation; it never identifies a person. A group is a named list of people. The owner is not a person record: the owner principal holds every capability everywhere and is never evaluated by this engine.

A session for a person has principal ID `person:<id>` and holds no daemon-wide permission.

## Capabilities and grants

A grant gives one subject (person or group) a list of capabilities at one place and everything below it. `SHARE_CAPABILITIES` lists them.

- **Additive only.** Missing authority denies. There is no deny rule and no precedence, as in [daemon permissions](permissions.md).
- **Presets are labels.** Viewer, participant, editor and admin fill in a capability list. The grant stores the list; the preset name is never evaluated. Adding a capability to a preset later does not widen an existing grant.
- **Attenuation.** A person with `place.share` can grant only capabilities they hold at that place, and the grant dies with theirs: when the issuer's own authority no longer covers it, including when the issuer is disabled, it stops applying. Only the owner or a grant's issuer can change it.
- **Execution cannot be handed on.** Inside a workspace, an execution capability in a grant issued by a person applies only while that issuer's own execution is honored there. Someone the owner did not trust with the Host cannot give Host execution to someone the owner did.
- **Owner only for now.** Invitations, moves, folders, groups, private marks, removing a grant and choosing a workspace's execution mode. `place.share` and `place.move` are defined so they can be delegated later; a non-owner move will be refused whenever anyone would gain access.
- **`place.read` gates everything.** Without it at a place, no other capability applies there.

### Private places

A place marked private stops inheritance. Grants on its ancestors do not reach it or anything below it; grants on the place itself still apply. This is how the owner keeps one workspace out of a shared folder's audience without a deny rule.

### Evaluation

The capabilities of person P at place X are the union of every unexpired grant whose subject is P or a group containing P, and whose place is X or an ancestor of X, walking upward and stopping after the first private place. A disabled person holds nothing. Then:

1. If `place.read` is absent, the result is empty.
2. `EXECUTION_CAPABILITIES` are removed everywhere outside a workspace. For a workspace, or anything inside one, they are removed unless that workspace's execution is `sandboxed` with a target the daemon reports ready, or `trusted_host` naming this person.

A workspace is reachable only once it has a placement record. A grant at the root or at a space never reaches a workspace the owner has not placed, so sharing a workspace is always an explicit act.

Only the owner sets a workspace's execution mode. `trusted_host` lists the people it covers; a person granted access later is not trusted until the owner adds them.

Step 2 is the safety contract. `thread.send` to an agent with tools, `files.write` and `terminal.use` all run code as the workspace's execution account. On the Host that account can read the owner credential, provider sign-ins and every other repository, so authority over one folder would be authority over the machine. An unset or unready workspace fails closed to read-only.

### No existence oracle

A missing place, a hidden place and a forbidden operation all return the same `access_denied`. A person's tree starts at the topmost places they can read; ancestors are not shown, not even as names.

### Moves

Moving a workspace or space changes who can reach it. `previewMove` returns, for every person, the capabilities gained and lost at each affected place, computed before execution is stripped, so it also shows authority that becomes live later when a sandbox turns ready. The interface shows that list and asks for confirmation before any move that changes someone's access.

## Enforcement

Items 1, 2 and 4 are built as standalone modules; nothing calls them yet. In order:

1. **Policy engine** (`packages/server/src/server/sharing/policy.ts`): pure functions over a snapshot. No I/O.
2. **Store** (`packages/server/src/server/sharing/sharing-store.ts`): one private file, `$PASEO_HOME/sharing/sharing.json`, written atomically, plus an append-only audit log. An unreadable file admits nobody and refuses writes, like the service principal store.
3. **Session guard**: built so far is the closed default only: a session whose principal is not the owner, a Hub relationship or a service principal may send nothing, so a new kind of principal starts closed. Planned: a person session may send only an explicit allowlist of operations. Each allowed operation names how to find its place and which capability it needs. Everything else is refused before any handler runs, so a new operation stays closed until reviewed. Outbound messages are delivered only when every place they concern is readable by that person, and directory data is projected.
4. **Path confinement**: a person never addresses the filesystem. File, git and terminal operations name a workspace; the daemon resolves paths inside that workspace's root and refuses anything that resolves outside it, including through symbolic links. Path confinement limits the interface. It is not isolation: only the execution target isolates code.

   The daemon applies path confinement only to a workspace whose files its own account alone writes. For a workspace an untrusted account can write, which includes every sandboxed workspace, file operations run inside the execution target and never through the daemon's account. The path check and the operation that follows it are separate lookups, and an account that can write the workspace can redirect the operation outside the root with a plain rename loop; no precise timing is needed.

   Reading a file is the one operation that holds against such a writer. On macOS 11 or later, the daemon opens the file so that no link at any depth is followed, and refuses a file that has a second name (a hard link). Linux has the same design through a descriptor walk, unverified until its tests have run on Linux. On any other platform, Windows included, confined reads are refused. Writes, creates, renames, deletes and listings have no such guarantee on any platform.

## Gateway

Not built. The share gateway is a separate process on a public hostname. It terminates sign-in, holds a dedicated non-owner link to the daemon, and opens each person's channel as `person:<id>`.

- **The daemon decides.** The gateway asks the daemon to begin a sign-in and receives a single-use nonce. It runs the Google flow and hands the raw ID token back. The daemon verifies the token, finds the person or redeems the invitation, and creates the session. The gateway never holds the list of people or invitations.
- **Sessions are bound to the link.** The daemon honors a session token only on the gateway link that created it, for an enabled person whose sign-ins have not been ended and who still holds some capability. Disabling a person, ending their sign-ins or their capabilities becoming empty closes their live sessions at once.
- **A compromised gateway is contained.** The link's own principal may send only sign-in and channel operations. It cannot create a session, so it can at most replay people who are signed in at that moment, within their grants.
- **Separate account.** The gateway runs under a different OS account or in a container, with no read access to the daemon home, the installation state or the owner password file.
- Widgets are served from an origin that holds no Vorteo session.

### What a capability does not cover

- **Tool approvals** stay with the owner. Approving a command is execution.
- **A thread's mode** stays with the owner. A mode change can remove approval prompts, so `thread.configure` excludes it.
- **Owner questions.** `thread.send` answers only questions addressed to the sender; a question with no audience is the owner's.
- **A person's message** is plain text that joins the running turn. It cannot interrupt, carry attachments or run slash commands, and every `@` that starts the text or follows whitespace is neutralized, because the Claude CLI expands such a mention into the contents of any file or directory listing the daemon's account can read, before the model sees the prompt and without a tool call. The same rule applies to every route guest text takes into a session: content blocks, queued messages, question answers, titles and anything replayed on resume.
- **A tool-less agent on the Host is not a sandbox.** Measured on 2026-12-24 with Claude CLI 2.1.357: with no built-in tools and one strict tool server the model could not touch the Host, but the CLI itself acted on prompt text. An `@path` mention read Host files, `/config` wrote the account's settings, `/model` changed the model, and the session received the project's auto memory, the Host folder path and the account's email address. Disabling slash commands, denying `Read` in settings permissions and disabling auto memory closed those in testing, but the folder path, operating system and account email still reach the guest, and the closures are observed CLI behavior, not documented guarantees. A sandboxed workspace therefore runs the agent process itself inside the execution target or under a separate operating system account with its own scoped credential. Host-side option hardening is a second layer, asserted at every start and resume, never the boundary.
- **Configuration can be execution.** Inherited configuration, workspace apps and plugins run code. Until each has its own review, `place.configure` and `thing.write` reach none of them.
- **Reading is not harmless.** `thread.read` shows whatever agents printed and `files.read` shows every file in the root, secrets included. The interface says so when the owner shares.

## Later layers

Each builds on the engine above and is designed with it, not after it: verified authors on every message, presence, mentions expanded under the agent's authority, agents capped below the people who run them with timed elevation, shared documents, boards and widgets as things, workspace apps, and plugins that reload without a restart.

## Compatibility

Every schema is new. Daemons advertise `server_info.features.sharing` once the session guard ships; clients show sharing controls only then. Existing owner, service and Hub sessions are unaffected.

## Running it

Status on 2026-12-24: the daemon side and the gateway process are built and connected, and both are off by default. Sharing is not usable yet. It needs the owner's Google OAuth client and a public hostname, and the guest's reading page has run only against made-up data, never against a daemon with sharing on. The owner manages it in Settings, Sharing, which appears only while the daemon advertises sharing.

What is built:

- **The switch.** The daemon reads `$PASEO_HOME/sharing/config.json` once at start. With no file, or `enabled` false, it builds nothing, listens on nothing and does not advertise `server_info.features.sharing`. A file it cannot use (invalid, too large, owned by another account, or writable by group or others) leaves sharing off and logs one warning; it never stops the daemon.
- **The link.** With sharing on, the daemon listens for the gateway on a Unix socket, `$PASEO_HOME/sharing/gateway-link.sock` by default, mode 0600. It removes the socket at shutdown, and at start only when nothing answers on it. The link speaks WebSocket text frames, without compression.
- **Owner management.** The 19 `sharing.*` requests are answered for the owner only, and need the `access.manage` permission. A daemon with sharing off answers them with the error code `sharing_off`.
- **The owner's screen.** Settings, Sharing in the app lists every workspace with who can read it, the Google address, what they can do and when it was granted. The owner invites one Google address to a workspace (read-only, one use, 7 days), copies the link, revokes access or an unused invitation, and marks a workspace Private. The first invitation to a workspace also places it under the root, which is the explicit act that makes it reachable. Access that arrives through a shared folder is listed with the folder's name and is not removable from the workspace row.
- **The gateway process.** `packages/server/scripts/share-gateway-entrypoint.ts`, built to `dist/scripts/share-gateway-entrypoint.js`. It serves sign-in, the guest's reading page at `/` and a no-access page at `/no-access`.
- **The guest's page.** A signed-in person sees the workspaces and threads shared with them and reads a thread's timeline as it grows. It is a small separate client the gateway serves, not the owner's app, and it can only read: there is no composer, and it has no code for settings, files, terminals or managing the Host. It shows a thread's messages, replies, thinking, tool calls with their input and output, task lists and errors, as plain text; a link in a message is text, not a link. See the gateway README, "The guest's reading page".

The daemon's file:

```json
{
  "enabled": true,
  "googleClientId": "<client id>.apps.googleusercontent.com",
  "gatewayCredentialHash": "<64 hex characters>",
  "publicOrigin": "https://share.example.com",
  "link": { "socketPath": "/absolute/path/gateway-link.sock", "groupAccess": true }
}
```

`publicOrigin` is the share hostname as an HTTPS origin with no path, and must equal the gateway's `VORTEO_SHARE_PUBLIC_ORIGIN`. The daemon only reports it to the owner's interface, which writes invitation links as `<publicOrigin>/join#<token>`. It is optional: without it the owner's screen shows a new invitation's bare token and says the share address is not configured. A value that is not an HTTPS origin leaves sharing off, like any other invalid file. Nothing checks that the two values match; a mismatch produces links to the wrong host.

`link` is optional. `gatewayCredentialHash` is the SHA-256 of the gateway credential; the credential itself is never given to the daemon. `groupAccess` sets the socket to mode 0660 so a gateway under its own account can connect. That account then needs a `socketPath` in a directory it can enter, since the daemon home is closed to it.

With `groupAccess` the socket's group is whatever group its directory gives it, and on macOS a new file takes its directory's group, which is often `staff`: every ordinary account on the machine. Any of them could then connect to the link. The credential in `link.hello` still stands in the way, but it should not be the only barrier. So create the socket directory yourself:

- Owned by the daemon's account, with a group that holds the gateway's account and nobody else.
- Mode 0750: the daemon writes, the gateway's group may enter, others cannot reach the socket at all.

Check with `ls -ld <directory>` and `ls -l <socket>` after the daemon starts.

The gateway's environment:

| Variable                              | Meaning                                                                               |
| ------------------------------------- | ------------------------------------------------------------------------------------- |
| `VORTEO_SHARE_PUBLIC_ORIGIN`          | The HTTPS origin, such as `https://share.example.com`.                                |
| `VORTEO_SHARE_GOOGLE_CLIENT_ID`       | The same client ID the daemon holds.                                                  |
| `VORTEO_SHARE_GOOGLE_CLIENT_SECRET`   | Secret. Or name a private file with `VORTEO_SHARE_GOOGLE_CLIENT_SECRET_FILE`.         |
| `VORTEO_SHARE_LINK_CREDENTIAL`        | Secret, 32 to 128 characters. Or name a private file with `..._CREDENTIAL_FILE`.      |
| `VORTEO_SHARE_LINK_SOCKET`            | Absolute path of the daemon's link socket.                                            |
| `VORTEO_SHARE_LISTEN`                 | Where to listen for the tunnel or proxy. Default `127.0.0.1:8787`.                    |
| `VORTEO_SHARE_TRUST_CF_CONNECTING_IP` | `1` to read the browser's address from `CF-Connecting-IP`, from a loopback peer only. |
| `VORTEO_SHARE_CLIENT_ADDRESS_HEADER`  | The same for another proxy: the header it sets, such as `X-Real-IP`.                  |
| `VORTEO_SHARE_DIRECT_NO_PROXY`        | `1` to state that browsers connect directly, with no tunnel or proxy in front.        |

**One of the last three is required when the gateway listens on a loopback address**, which is the default; otherwise it exits before it listens and says so. With a Cloudflare Tunnel set `VORTEO_SHARE_TRUST_CF_CONNECTING_IP=1`. The gateway limits sign-ins and connections per client network. Behind a tunnel or proxy on the same machine every request arrives from `127.0.0.1`, so without the header the whole internet counts as one client and a single sender can lock everyone else out. The header is believed only from a loopback peer. Of a list, as in `X-Forwarded-For`, the last address counts, because that is the one the proxy added; choose a header your proxy sets or appends to itself. `VORTEO_SHARE_DIRECT_NO_PROXY` is for testing on one machine and cannot be combined with a header.

A client address header is read from a loopback peer only, so the gateway refuses to start when one is configured and `VORTEO_SHARE_LISTEN` is not a loopback address. The header's value may be a plain address, an address with a port, or an IPv6 address in brackets. When the header is missing or holds anything else, that request counts under the proxy's own address, and the gateway logs one warning the first time it happens.

A secret file must be readable by the gateway's account alone. With a secret missing the gateway exits before it listens, naming the setting and never a value.

To switch it on:

1. Register a Google OAuth web client with the redirect URI `https://<share host>/auth/callback`.
2. Create a random gateway credential, for example `openssl rand -base64 48 | tr '+/' '-_' | tr -d '='`, and give it to the gateway only. Compute its hash with `printf %s "<credential>" | shasum -a 256`.
3. Write the daemon's file with mode 0600 and restart the daemon through the installation's restart workflow.
4. Start the gateway under its own account with the environment above, behind a tunnel or proxy that terminates TLS for the share hostname. With a Cloudflare Tunnel that includes `VORTEO_SHARE_TRUST_CF_CONNECTING_IP=1`.

Not built: the Cloudflare Access assertion gate (the gateway runs with it off), a client interface for a signed-in person, and owner controls for folders, groups, disabling a person, moves and execution modes. Live sign-in against Google has not been exercised.
