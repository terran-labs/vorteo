# Adding a New Provider to Vorteo

Add new providers through the plugin SDK. The core adapter patterns below describe the existing
server integrations.

## Plugin providers

Keep a bundled provider in `plugins/<id>/` and register it through
`@getpaseo/plugin/server/provider`. Antigravity and Muse Code follow this pattern. Built-in loading and SDK
import rules belong to [plugins.md](plugins.md#built-in-plugins); the
[public provider guide](../public-docs/plugins/providers.md) covers the provider contract.

The plugin owns the CLI transport, session state, catalog, and capabilities. Launch CLI transports
and probes through the [SDK process helpers](../public-docs/plugins/providers.md#launch-the-provider-cli),
which share Windows launcher handling with core providers. The daemon owns
executable resolution and applies `agents.providers.<provider-id>.command` and `env` before
connecting. Register the provider's icon with the plugin rather than adding it to the app's
provider icon map. You do not need a core manifest entry or provider factory.

| Provider    | Transport                                  | Setup and limitations                                            |
| ----------- | ------------------------------------------ | ---------------------------------------------------------------- |
| Antigravity | ACP over the installed `agy acp` CLI       | [Antigravity](../public-docs/supported-providers.md#antigravity) |
| Muse Code   | MSP over one `muse serve` host per session | [Muse Code](../public-docs/muse-code.md)                         |

## Provider integration MCP verification

Whenever integrating a new agent provider or upgrading a provider's MCP or ACP bridge, verify live end-to-end Vorteo MCP functionality before declaring the integration complete:

- Confirm the provider loads the full `paseo` MCP tool catalog without silently dropping tools or stripping nested object unions (`oneOf` / `anyOf`) into empty parameter objects.
- Exercise the core thread tools live through the real provider runtime, including `get_questions`, `update_questions` (asking an open question with typed input), `get_checklist`, `update_checklist` (creating and updating a task), and `append_journal`.
- Confirm the provider surfaces clear in-flight progress (checklist or plan updates and concise phase updates) rather than staying silent across long multi-tool turns.

## Claude subscription connections

Managed installation connections use the documented `claude setup-token` command. Manage a Claude account in Providers settings through one Connect Claude action, without choosing Host or Dev. The panel reports aggregate readiness and retries pending synchronization automatically. The installation coordinator privately captures the resulting access token and delivers the same credential to Host and Dev. Existing explicit environment exclusions still apply. Existing account bindings with one deterministic Claude account ID are promoted without changing their home. Ambiguous bindings and bare default-provider IDs require an explicit account mapping; they are not merged by name. The browser chooses the subscription account. The command does not expose a verified account UUID or email, so Vorteo does not infer identity from a label or a previous native login.

The coordinator keeps the canonical credential in its private `claude-setup/authority.json` state. Consumers keep a private `.vorteo-auth/claude-setup-token.json` under the existing account configuration directory. Delivery restricts owned legacy account directories to mode 0700 without changing their contents; symbolic links and directories owned by another user are refused. Delivery records contain scope, generation, policy revision and a digest. A managed daemon refuses native credential fallback for a bound account even before its first delivery; an incomplete, stale or revoked delivery also blocks new use. The built-in `claude` provider has no binding: it keeps the CLI login in the daemon's own configuration directory, including a directory the Dev image sets for the whole daemon, and offers no shared connection. After rollout, connect once before starting new Claude turns. Offline environments retry the pending generation; disconnect writes a new credential-free generation. Back up coordinator state and daemon delivery records together. Do not restore an older journal over a newer live consumer.

Setup tokens authorize subscription inference, not API-key billing or account-management APIs. They do not contain refresh grants. The command documents a one-year lifetime, but its printed duration is rounded and the captured token is opaque. Vorteo records capture time without inventing an exact expiry. Reconnect when the token expires or is revoked. A renewed token recreates the CLI on its next use and resumes the existing conversation ID; an in-flight turn is not forcibly interrupted by local disconnect. An offline environment remains disconnecting until it receives and acknowledges removal; local removal does not revoke the token at Anthropic. Usage and reset credits remain unavailable for these connections, and their providers never consult an older native grant to fill that gap.

The runtime applies `CLAUDE_CODE_OAUTH_TOKEN` after ordinary configuration, clears competing API credentials and API-key helpers, and retains the existing `CLAUDE_CONFIG_DIR` for history. It uses a separate `CLAUDE_SECURESTORAGE_CONFIG_DIR` beneath `.vorteo-auth` to avoid canonical native credential storage. This CLI storage-separation behavior and the private terminal output parser are compatibility obligations: recheck them when upgrading Claude. Synthetic compatibility checks exercised Host CLI 2.1.285, Linux CLI 2.1.246 and SDK 0.3.246. They prove token routing and process behavior, not live subscription acceptance. No private SDK callback or refresh endpoint is adopted.

The coordinator routes require installation owner authentication and matching Origin. Daemon delivery routes require daemon authentication plus the current installation binding and policy revision. They expose no credential read API. Keep the coordinator, both daemons and UI on a compatible candidate before enabling this flow; managed daemons refuse environment-local Claude login, so older clients must update rather than create an unsynchronized connection. Source implementation alone does not establish installation or live account acceptance.

Managed connection health checks read local credential metadata without running `claude auth status`. A locked Keychain, timeout, unsafe file or malformed storage reports an unknown check failure, not sign-out. Setup-token checks validate the existing delivery receipt and token. Native CLI configurations still use the CLI to resolve their effective authentication, including API keys and cloud providers. Claude Code 2.1.318 includes Anthropic's fix for status commands exiting before a slow refresh is saved; both managed daemons and SDK launches resolve `claude` from `PATH` (unless replaced by provider command settings).

Accounts & profiles names the unnamed built-in Claude connection **Claude (CLI)**. Custom names stay intact. That row uses the environment's existing CLI login; its **Add account** action opens the same installation account form as **Add connection**. Account creation starts on Host from either environment, and Environment access controls exclusions without a second sign-in panel.

### Full web sign-in accounts

A Claude account can use full web sign-in instead of a setup token. Its binding carries the non-secret marker `VORTEO_CLAUDE_SIGN_IN=full`. Bindings without the marker remain setup-token accounts, and retrying an account creation cannot change its type. Sign-in runs `claude auth login --claudeai` in the account's own `CLAUDE_CONFIG_DIR`; the CLI stores and refreshes the OAuth grant there. These accounts never inject a setup token, even when a stray `.vorteo-auth` directory exists.

Launches, status checks and sign-in for these accounts remove inherited `CLAUDE_SECURESTORAGE_CONFIG_DIR` and OAuth scope, client, custom URL and host-managed overrides. They also blank competing tokens and API keys and force first-party routing. The secure-storage variable must be absent, not empty: Claude Code (checked through 2.1.321) maps an empty value to the shared default credential item. The daemon reads the marker only from bindings and ignores a copy inherited from its own environment, such as a daemon started inside an agent shell.

Usage reads only the account's own credentials. On macOS, Claude Code (checked from 2.1.284 through 2.1.321) stores them in the Keychain item `Claude Code-credentials-<first eight hex digits of SHA-256 over the raw CLAUDE_CONFIG_DIR>` for account `$USER`. It uses `.credentials.json` in the account directory only as a fallback. Vorteo reads both in the same order and never queries the default item. Linux builds use only the file. A missing grant reports that sign-in is needed; a rejected grant asks for sign-in again. An expired access token with a refresh grant reports that usage will refresh on the account's next turn, because the CLI refreshes only when it runs. Removing a full sign-in account first runs that account's own CLI `auth logout`, because its macOS Keychain item outlives the deleted directory. A failed sign-out does not block removal; the response carries a warning naming the item, and the daemon logs it. The hash input, store order and file layout are compatibility obligations: recheck them when upgrading Claude.

Claude limits how often each sign-in may read its usage. Vorteo reads each Claude account every three minutes (`CLAUDE_USAGE_POLL_INTERVAL_MS`), with accounts spread across the interval, and reuses that reading for reset credits. After a refusal it waits as long as Claude's `Retry-After` asks and logs that number of seconds. An accepted reading stays current for its normal five minutes even if a later check was refused. A refresh requested in the app skips the interval, not Claude's own wait.

Managed installations still refuse environment-local sign-in. This type is therefore limited to unmanaged daemons until the Host owns refresh and delivers short-lived access tokens to Dev. In installations the app offers the choice once Host-owned refresh is enabled (below); the protocol accepts `signIn: "full"` on account creation. Live sign-in, granted scopes and usage acceptance have not been verified.

### Host-owned refresh for installations

This is off by default. On an installation with a coordinator, turn it on through an owner-reviewed coordinator update whose plan lists `{ "setting": "claudeHostRefresh", "value": true }` in `configurationChanges` (older plans use `claudeHostRefreshConfiguration: true`), with a candidate configuration that differs from the current one only by `"claudeHostRefresh": true`. `null` turns it off again. Do not edit the coordinator configuration by hand: renewals pin its exact bytes. Before the coordinator supports the field, the setting can only be placed in its private configuration at installation time.

Turning it on takes two steps. First, a coordinator renewal and Host update install a coordinator and daemon that know the field; older ones refuse the whole plan, because the plan schema is strict. Second, a separate owner-reviewed coordinator renewal carries the setting; every coordinator replacement runs as a renewal, which accepts this field and the Factory adoption field but no other configuration change. The renewal's recovery keeps the previous configuration, so a rollback turns refresh off again. Automatic coordinator updates refuse it. Clients that cannot display the change see it hidden, cannot approve it and can still cancel.

Every environment must run a daemon that advertises `claudeFullSignIn`, because older daemons reject the whole settings authority when a definition carries the new field. The coordinator checks every daemon and refuses to start sign-in until all of them advertise it. With the setting absent, nothing below runs and setup-token accounts are unaffected. Turning it off later stops refresh and Dev delivery: Dev keeps the last access it received until that expires, Host agents keep refreshing natively, and the app stops offering new full sign-in accounts. Return any account in coordinator custody to its own directory first (see [one refresher per login](#one-refresher-per-login)), or its Host agents are left with access they cannot renew.

Add Claude account offers a Sign-in type choice, Full sign-in or Setup token, when the coordinator serves these routes and every environment's daemon advertises `claudeFullSignIn`; otherwise it creates setup-token accounts as before. The type is chosen when the account is created. A setup-token account can later be upgraded in place (below); a full sign-in account never returns to a setup token. The account's sign-in panel then uses `/api/installation/owner/claude/oauth/*` instead of the setup-token routes, shows the Host account's email, and asks for sign-in again when the Host grant is lost. On `start`, the coordinator marks the definition, binds it on every environment and asks the Host daemon for the account's exact `CLAUDE_CONFIG_DIR`. The Host daemon returns that path and never a credential. The coordinator then runs `claude auth login --claudeai` in that directory itself; it runs on the Host as the same user. The Host account's own CLI storage keeps the only grant, and Host agents use and refresh it natively, unless the account is in coordinator custody (below).

By default the coordinator never runs the Claude CLI to refresh. Claude Code 2.1.285 erases an account's stored sign-in when a refresh fails (empty access and refresh tokens, expiry 0), and the coordinator's request, made in the same last minutes before expiry as the Host agents' own refresh, failed every time on the owner's installation. Host agents keep refreshing the account themselves as they work, and the coordinator reads the Host grant and delivers whatever they renewed to Dev. An account with no active Host agent would otherwise stay expired, and Dev's access-only copy with it, until a Host agent ran. The Host daemon therefore renews a full sign-in that has sat expired for a minute: at its next model discovery it starts one Claude Code process with no prompt, which renews the sign-in as it starts and exits by itself, and the coordinator delivers the result to Dev as usual. This needs something to ask the daemon for its model list, as a connected client does, and until it runs Dev agents on that account stop. A refresh token the sign-in server rejects erases the sign-in at that point, where before it happened at the account's next session. Setting `claudeCoordinatorRefresh: true` in the installation config restores the refresh request described next, and coordinator custody (below) requires it.

When an account's Host grant disappears or is erased, the coordinator logs one warning, "Claude sign-in is gone from its account directory; sign in again", with the definition ID, and the account's row in Settings shows Reconnect.

Every 30 seconds the coordinator decides whether to read the Host grant: every five minutes normally, and every reconcile within five minutes of expiry. With `claudeCoordinatorRefresh`, when a non-excluded Dev environment has received the current token and that token expires within four minutes, it makes one tiny request through the official CLI (`-p` with no tools, Haiku, one turn, no session persistence and a 60-second limit). An unreachable Dev causes no refresh, and its undelivered token is retried after 30 seconds, doubling to five minutes. Accounts reconcile concurrently, so one slow request cannot delay another account. The CLI refreshes before that request under its own locks. For an account in custody that request runs in the authority directory instead. The coordinator sends Dev only the access token, its expiry, scopes and plan through `/api/installation/claude/oauth/projection`, numbered by generation and rotation. Dev writes them into the account's `.credentials.json` under the CLI's storage lock. The Linux CLI re-reads that file before each request, so long Dev turns pick up new tokens. Dev never receives a refresh token, so it cannot refresh or rewrite the grant. The coordinator's state holds digests, expiry and identity only; a pending delivery reads the token from the Host again.

Exclusion, removal and sign-out withdraw Dev's token. Sign-out also runs the CLI's `auth logout` on the Host account; a failure there is returned as a warning. If the Host grant disappears, Dev is withdrawn and the status asks for sign-in again. A refresh that does not produce a newer token is retried after one, two and four minutes, then every five minutes. Temporary request failures never count as revocation. The coordinator re-reads storage even when the CLI request fails, because it may already have saved a newer grant. Unreadable storage preserves the previous projection; confirmed missing credentials withdraw it. Expired projections report synchronization pending instead of ready. These recovery rules also apply to Host-owned Codex accounts. Projections are refused on macOS daemons, whose CLI reads its Keychain before the file.

#### One refresher per login

Every Host agent of an account runs with the same `CLAUDE_CONFIG_DIR`. If that directory holds the rotating refresh token, a long-running agent CLI can refresh it while the coordinator does too, and a replayed refresh token can revoke the whole sign-in. Coordinator custody removes the second refresher: the coordinator keeps the grant in its own authority directory, `claude-oauth/authority/<hash>` in its state directory, which no agent is launched with. Its refresh request runs there, and nothing else refreshes.

Custody is off by default and opt-in per account, and only runs while `claudeCoordinatorRefresh` is on; without it, any custody grant returns to its account directory on the next read, because nothing else could renew it. An account is in custody while the coordinator state directory holds an empty `claude-oauth/authority-enabled/<hash>` file, where `<hash>` is the first 32 hex digits of SHA-256 over the definition ID (the same name as its authority directory). Without the file the account behaves exactly as before. The refresh log below applies to every account.

On each Host read of an account in custody, the coordinator first adopts any refresh token in the account directory that the authority has never held: the existing grant, a Vorteo sign-in or a `/login` inside an agent. It takes the CLI's refresh locks (`<dir>/.oauth_refresh.lock`, then `<realpath of dir>.lock`) and its `.storage-write.lock`, and waits while a CLI holds them. It writes the grant to the authority (on macOS, the authority directory's own Keychain item), verifies it, writes an access-only copy to the account's `.credentials.json`, and only then deletes the account's Keychain item. Agents always have a credential. The authority records a one-way digest of every refresh token it has held, so a copy of one found later is a leftover and is removed, never replayed. Adoption also waits while the token has less than 10 minutes left, in case an older CLI is refreshing it without those locks. Running it again changes nothing.

After every read and refresh the coordinator copies the authority's current access, everything except the refresh token, into the account's `.credentials.json` under the storage lock, with the same `.vorteo-oauth` marker Dev uses. The macOS CLI reads that file only when the account has no Keychain item, re-stats it before each request and never saves a grant without a refresh token. If another save, such as MCP OAuth, recreates the Keychain item, the next read moves it back to the file. Usage reads the same file, and an expired copy reports a pending Host refresh. Failures in the account directory or the Host daemon are logged and never stop the authority's own refresh. If the authority's grant is gone or unusable, the account asks for sign-in again instead of trusting the access copy. Sign-out runs in the account's refresh queue and deletes the authority as well. Removing an account deletes its authority on the next reconcile.

The coordinator log records each refresh attempt for every full sign-in account with its definition ID, outcome, old and new expiry, duration and failure reason. A failed request also records `failure`, a fixed category taken from the CLI's own JSON result: `refresh_rejected`, `refresh_token_invalid`, `refresh_lock_busy`, `not_signed_in`, `api_error`, `timeout` or `unparsed`. The CLI's text is never logged. The request closes stdin at once, so the CLI does not wait three seconds for input. It warns when a Host read finds the access token inside the four-minute lead window without a successful refresh. Neither contains a token.

To return an account to its own directory, delete its `authority-enabled` file; an empty `claude-oauth/authority-disabled` file does this for every account. On the next read the coordinator takes the same locks, writes the authority's full grant back to the account's own storage (its Keychain item on macOS) unless a newer sign-in is already there, and deletes the authority. Until then the authority keeps refreshing. Before installing a release older than custody:

1. Delete every `authority-enabled` file, or create `authority-disabled`.
2. Wait for the coordinator log line "Claude sign-in returned to its account directory" for each account in custody.
3. Confirm each account directory holds a refresh token again. Check its presence only; never print it.
4. Then downgrade. An older release cannot refresh a grant that is still in custody, and its agents would lose their sign-in when their access expires.

Unverified until the owner's live sign-in check: a real refresh in the authority directory and its access reaching running Host agents before expiry, the granted scopes, the access-token lifetime, and how quickly a running Dev CLI picks up a rewritten file. The refresh request's flags, the lock and file names, and the store order come from static analysis of Claude Code 2.1.284, rechecked against 2.1.318 and 2.1.321. Recheck them when upgrading Claude.

### Upgrading a setup-token account to full sign-in

An existing setup-token Claude account can switch to full sign-in without becoming a new account. It keeps its provider ID, `CLAUDE_CONFIG_DIR`, conversation history, profiles, saved agents and Host and Dev bindings. The connection panel offers **Upgrade to full sign-in** when the coordinator runs Host-owned refresh and every environment's daemon advertises `claudeSignInUpgrade` together with `claudeFullSignIn` and `installationSettingsAuthority`. The coordinator answers `/api/installation/owner/claude/oauth/upgrade/{read,start,submit,cancel}`; older coordinators answer 404 and the app hides the action.

1. **Start.** The coordinator requires a managed, non-removed setup-token definition bound to its deterministic provider ID in every environment, with no setup-token or full sign-in attempt running. It asks the Host daemon for the account's exact directory through `/api/installation/claude/oauth/upgrade-binding`, which answers only for a setup-token definition whose local binding uses the managed home. It then runs `claude auth login --claudeai` in that directory, with the same session machinery and states as any full sign-in. While it runs, the setup-token connect flow refuses to start.
2. **Verify.** After the CLI saves the grant, the coordinator reads the account’s credential storage and identity metadata from its own `.claude.json`, without starting another CLI process. It refuses an account without a readable grant or identity. If the coordinator already records an email for this definition from an earlier full sign-in, a different email, compared without case, is refused. Setup tokens expose no identity, so an account that has only ever used one has nothing of its own to compare; the coordinator then refuses an email that another Claude definition already records, so a first upgrade cannot land on a login another account uses. It also checks again that every daemon advertises the upgrade before switching. A refusal or any failure before the switch runs that directory's `auth logout` and leaves the definition unchanged.
3. **Switch.** One revisioned settings update sets `accountSetup.signIn` to `"full"`. A stale revision fails the attempt and changes nothing. Cancelling while the attempt is verifying is ignored so a half-reported switch cannot occur.
4. **Follow-up.** The coordinator records the identity for Host-owned refresh, then reconciles settings, setup tokens and refresh. Each daemon applies `provider.claude.upgrade_account`, which adds `VORTEO_CLAUDE_SIGN_IN=full` and the full-account isolation env to the existing binding, keeps other env entries such as delivered provider keys, invalidates its usage cache and refreshes the provider. The coordinator repeats the request on every settings pass, about every five seconds; a repeat for a binding already on full sign-in changes nothing and leaves the usage cache and the provider as they are. If the provider catalog fails right after a real switch, the daemon retries it after 1 and 5 minutes, then every 15 minutes while the request keeps coming. A daemon applies it only when its installation authority already records `signIn: "full"`, so no client can drop a working setup token without a verified sign-in. The setup-token authority treats an upgraded definition as holding no token: it clears its canonical copy and delivers withdrawals, which Host and Dev accept for full definitions once their own binding has switched to full sign-in, and use to delete `claude-setup-token.json`. Until then an environment refuses the withdrawal and keeps its token, because it cannot accept access projections yet, and the authority retries. Dev refuses access projections until its own binding has switched, then receives them like any full sign-in account.

A cancelled, failed or expired sign-in changes nothing; the setup token keeps working. An offline environment catches up through the settings, setup-token and refresh reconcilers, and its old binding cannot use the setup token once that binding switches, because full sign-in bindings never inject one. The delivery journal, the `.vorteo-auth/secure` storage directory and conversation history stay in place.

Running agents are not stopped. The daemon writes a non-secret marker, `.vorteo-auth/full-sign-in.json`, before switching the binding. A session started on the setup token reads it on its next turn, adopts the full sign-in environment and restarts its CLI with the same conversation ID. A turn already running finishes on the setup token it started with. On Dev, a turn that starts before the first access projection arrives fails until that projection lands.

Claude Code's `auth login` also writes account details into the directory's `.claude.json`. A refused or failed upgrade signs the grant out again, but does not restore any account details the login replaced there. Live acceptance on an installation has not been verified.

### Host-owned Codex sign-in for installations

A shared Codex account can connect once for the whole installation, the same way as a full sign-in Claude account. This is off by default. Turn it on with an owner-reviewed coordinator update whose plan lists `{ "setting": "codexHostRefresh", "value": true }` in `configurationChanges`, with a candidate configuration that differs only by `"codexHostRefresh": true`. `null` turns it off again. It has no legacy plan field. Every environment must run a daemon that advertises `codexInstallationSignIn`; the coordinator refuses to start sign-in until all of them do.

With the setting on, the coordinator serves `/api/installation/owner/codex/signin/{read,start,cancel,sign-out}`. Its 409 for an unknown definition is how the app detects the feature. The Codex sign-in panel then uses these routes from any environment, with no environment choice, and shows Dev synchronization and the Host account's email. Without the setting, each environment keeps its own Codex sign-in as before. Only definitions created for the installation (`accountSetup.provider: "codex"`) qualify. A definition bound to a different provider ID in some environment is refused, because matching labels do not prove the same account. On `start`, the coordinator binds the account on every environment, asks the Host daemon for its exact `CODEX_HOME` and runs the device-code sign-in through `codex app-server` in that directory itself. The Host account's `auth.json` keeps the only grant, and Host agents use and refresh it natively.

The Host's own Codex sessions are the account's normal refresh writer. Codex 0.167.2 rereads `auth.json` before every refresh and skips it when the file changed, rereads it after a rejected request before refreshing, and saves under a file lock, but the network refresh itself is not locked across processes. A loaded Codex therefore collides with another writer only while it is itself refreshing, which happens only when one of its requests runs inside the access token's last five minutes. The coordinator reads the Host grant on the same cadence as Claude's and tries to refresh when a Dev target is not excluded and either the access token expires within 30 minutes or `last_refresh` is seven days old:

1. It reads the Host's `auth.json`. With more than six minutes left on the access token, it starts the official Host Codex for the account first, so startup time never counts against a lease. With six minutes or less left, or no readable expiry, any request to a starting Codex could refresh on its own, so the coordinator starts Codex only after the lease is granted, with its startup bounded by the lease's remaining time minus five seconds, and skips the refresh when it does not start in time.
2. It asks the Host daemon for a lease at `/api/installation/codex/signin/lease`. The daemon refuses while any session is being started, resumed, reloaded or switched, or a turn runs on that provider ID. Otherwise it grants the lease and says whether an idle session on the account is loaded. While the lease is held, new sessions on that account wait; the daemon ends the lease after 30 seconds by itself, so a start never waits longer. A new turn on an already loaded session is not held.
3. With a loaded session and less than ten minutes left on the access token, it releases the lease and leaves the refresh to that session, whose own window is the last five minutes.
4. Otherwise it runs `account/read` with `refreshToken: true`, bounded to the lease's remaining time minus five seconds. A refresh that runs out of time is ended by stopping the process, and is recorded as skipped, not failed. The lease is released last.

A turn that starts on a loaded session while the coordinator refreshes cannot refresh too, because the coordinator only refreshes outside the last ten minutes. The remaining overlap is a loaded session whose request is already inside the last five minutes when the coordinator starts, which the ten-minute margin is meant to rule out. Provider snapshot probes and draft command or feature listings also start Codex in the account's home without a lease. They can refresh only inside the last five minutes, which the coordinator now leaves to native sessions. Without a lease the coordinator records no failure and projects what Codex wrote; an account idle past its token lifetime stays pending on Dev. Codex refreshes on its own at eight days; the earlier refresh keeps Dev's copy ahead of that. Host daemons advertise `codexAccountAdoption` when they serve the lease. With an older Host daemon, which does not, the coordinator refreshes a managed account without a lease, as it did before the lease existed, and logs a warning; an adopted account records a refresh failure instead.

A Dev `auth.json` that already holds a refresh token came from a sign-in made in Dev. Dev replaces it only when it names the same person in the same ChatGPT workspace as the Host's (see the adopted-home rule below), and first keeps a copy in `.vorteo-signin/local-sign-in.json`. A different or missing workspace or person is refused and the delivery stays pending. A withdrawal removes only a projected file, never such a local sign-in. Exclusion, removal and sign-out withdraw Dev's projection; sign-out also runs `codex logout` in the Host account, and a failure there is returned as a warning. Because that revokes the grant for every environment, the app labels the control "Sign out on every environment" and asks first; it is never how an adoption is undone.

Unverified until the owner's live sign-in check: the lifetime and `exp` claim of ChatGPT access tokens (a token without a readable `exp` is not projected), whether `account/read` with `refreshToken: true` always rotates the grant, and how Dev Codex behaves when its access token is rejected before a newer projection arrives. An account whose Codex config selects keyring storage has no `auth.json` on the Host and reports that it needs sign-in.

#### Compatibility with earlier Codex sign-ins

A Codex definition from before the installation managed Codex has an `accountId` and no `accountSetup`. When its Host binding is already a managed Host account (`codex-account-<uuid>`, whose Host entry records the same `installationAccountId`), the coordinator can adopt it in place. Dev keeps its legacy binding, its own `CODEX_HOME` and its thread history, so native resume, profiles, Dev's default provider, schedules and provider-secret targets keep working unchanged. Shared settings do not change. The coordinator projects the Host's access-only grant into that existing home's `auth.json`, and the Host becomes the only refresh writer.

Reconnect opens the Host account directly. It does not offer to switch a container to the Host sign-in or start a separate container login. For an existing binding the app reads the earlier status so an account already managed by the installation keeps its sign-in. Older coordinators retain the following owner routes for compatibility.

- `POST /api/installation/owner/codex/signin/adoptions` with `{}` lists every legacy Codex definition as `{ definitionId, eligible, reason, adoption }`. `reason` is the plain reason it cannot be adopted as things stand, or null.
- `adopt` and `unadopt` take `{ definitionId }` and return `{ adoption }`. A record that ends `failed` answers 409 with `{ error, adoption }`, where `error` is its plain reason; a second adoption while one runs answers 409 with "Another Codex account is switching to the Host's sign-in. Wait for it to finish."; anything else answers 409 with a fixed message, so no exception text reaches a reply or a log.

`adoption` is the record without identifiers: `status`, `error`, `startedAt`, `projectedAt`, `renewedAt`, `provenAt`, `copyForgottenAt`, `restored` and optional `restoreSkipped`. It never carries the account ID, email, tokens, provider IDs or Dev's pinned directory. The dialog shows `projecting` as a pending synchronization until Dev confirms. While an adoption is `projecting` or `adopted`, the dialog signs in on the Host, which repairs Dev as well; the sign-in read stays answerable for a legacy definition in every later state, so a failure or cancellation while the dialog polls does not break it. Adoption runs one account at a time and records its progress, secret-free, in `codex-signin/adoption.json` beside `codex-signin/state.json`. Each step fails closed before anything is written:

1. Every environment must advertise `codexAccountAdoption`.
2. The Host is verified from its `auth.json` alone, with no Codex process: Codex refreshes proactively within five minutes of expiry even for `account/read` with `refreshToken: false`. The file needs a refresh token, a ChatGPT account and an access token more than 30 minutes from expiry; otherwise the reason is "The Host's sign-in for this account is about to renew. Try again in a few minutes."
3. Dev's use of the account is checked. The check exists for one risk: Dev's `auth.json` holding a copy of the Host's sign-in, current or stale. A Dev refresh would rotate it under the Host, or reuse a superseded refresh token, which Codex treats as a permanent failure and which can revoke the whole grant, signing the Host out too. The refresh token cannot tell a stale copy from another sign-in, so the check compares login sessions instead. On a Dev that advertises `codexLegacySessionHold`, the coordinator takes the top-level `sub`, `sid` and `auth_time` claims of the Host sign-in's ID token and sends Dev two HMAC-SHA256 fingerprints under a new random 32-byte nonce: one of `sub` with `sid`, one of `sub` with `auth_time`, each only when the claim is present. Dev computes the same two over the ID token in its own `auth.json`. The sign-ins count as different only when both fingerprints are present on both sides and both differ; a differing `sub` makes both differ. A missing claim, fingerprint or ID token on either side counts as the same sign-in. A home without a refresh sign-in (no file, an API key, or a projection, whose refresh token is empty) holds nothing that can renew the Host's grant. The nonce, the fingerprints, the claims and the tokens are never stored or logged, and every check and delivery uses its own nonce. The remaining assumption, unverified for OpenAI: a renewal of one sign-in keeps at least one of its session ID and authentication time, so sign-ins are treated as separate only when both differ.
   - Different, the usual case: nothing waits. A Dev session renewing its own sign-in cannot touch the Host's, and the writer's same-person check, its saved copy and the repair after a Dev refresh already handle a file Dev wrote. A loaded, failing or busy Dev thread no longer blocks the switch.
   - Otherwise: a Dev thread that starts or runs a turn on the home refuses the switch early, through the `session-check` operation, which answers `different` with the busy threads. The reply names up to three such threads by title, plain text of at most 80 characters each, with "and N more": "Dev is using the same sign-in as the Host on this account, and a Dev thread is running: "Title", "Title" and 1 more. Try again when it has finished." Thread titles reach only that reply, never the record or a log; the record keeps "Dev is using the same sign-in as the Host on this account, and a Dev thread is running. Try again when it has finished." A thread with no title yet is shown as "Untitled thread". Loaded idle threads do not block, because Dev holds them inside the write.
   - A Dev without `codexLegacySessionHold` keeps the earlier rule: any loaded session on the binding's home, or on another provider whose launch home is the same directory, refuses with "A Dev session is using this account. Stop it, then try again." and changes nothing.

   The early check also replaces the session check when a paused first projection resumes, and when the owner confirms a folder change that is not settled. A settled confirmation and the other automatic resumes still skip it. The decision that counts is made again inside the write: every adopted delivery with access to such a Dev carries `adoption.sessionCheck`, the Host sign-in's fingerprints under a nonce new for that delivery. When Dev replaces a refresh sign-in it did not write, it compares that file's login session with the check, and unless it is shown to be another login it leases every provider sharing the home, all or none, refusing while any of them starts or runs a turn, holding new session starts on them while it writes, and releasing the leases in the same call. An absent check means hold. Replacing its own projection needs no check and no hold. Remaining gaps: a new turn on an already loaded session is not held, and Codex processes that are not agent sessions, such as usage polling, provider snapshot probes, model and feature listings and quota observation sessions, start in the same home without waiting for the lease.

4. Dev pins the home at `/api/installation/codex/signin/legacy`: the configured `CODEX_HOME` must be absolute, no path component may be a symbolic link, and the directory must belong to the daemon's user and be writable by no one else. Dev reports its real path, device and inode. Another Codex provider whose launch home resolves to the same directory refuses the pin. A launch home is resolved as a launch does it: the provider's own `CODEX_HOME`, else the nearest one along its `extends` chain, else Dev's own `CODEX_HOME`, else `~/.codex`, so the built-in `codex` provider and every provider without its own setting count too. The pin is also refused for a second adopted record with the same real path, or one an unreadable record names. Over a virtiofs user mapping the ownership check may misfire; it only ever refuses, and the account stays pending. The coordinator also refuses a ninth folder while eight earlier folders still hold backups: "This account has sign-in backups in other Dev folders that have not been deleted yet. Try again once they are; each is deleted within 30 days."

Adoption also records a SHA-256 digest of the Host sign-in's workspace and person (the same key as the writer's same-person check), never the IDs themselves. Every projection to the adopted home must match it before it leaves the coordinator. A Host re-sign-in as anyone else, from the app or a shell, moves the record to needs-owner-confirmation with a plain reason; confirming re-runs Host verification, the Dev session check and the pin. Each record carries the person whose projection Dev's home holds (`heldIdentityDigest`, set when Dev first acknowledges that projection) and the person the owner last accepted (`expectedIdentityDigest`), and accepts a Host sign-in by either. The owner's confirmation from the different-person warning accepts only the person it named (`pendingIdentityDigest`). A failed retry that then finds yet another person shows the different-person warning again, never the generic confirmation, and the original person coming back is never called a different person. After a restore, Dev has its own sign-in again and nothing is carried; after an undo that withdrew the projection and put nothing back, Dev's home holds no one's projection and nothing is carried either. A failed record whose reason is one of the Host sign-in problems carries `hostSignInNeeded` in the owner view, and the app then offers that account's Host device-code sign-in (the Host daemon's own provider login for the Host binding) beside the reason. Every later delivery carries the pinned target. The home's real path is its identity. Dev daemons that advertise `codexLegacyPinByPath` compare only the real path, after the same symbolic link, ownership and permission checks as the pin, because inode numbers on Dev's virtiofs mount change without any change to the folder; they log each device or inode change they see at an adopted path as a warning, with only the path and the numbers. Older Dev daemons still compare the device and inode too. Dev refuses with `target_changed` if the home no longer pins, if its real path changed, or if another binding now resolves to it; the record then waits for the owner (`parkedReason: "target_changed"`), and the coordinator stops delivering. Rebinding Dev by hand cancels the adoption without touching the home.

A record that waits only because Dev refused a changed folder resumes by itself on a Dev that advertises `codexLegacyPinByPath`, never on an older one, and only to the status it paused (`parkedFrom`): a paused first projection returns to `projecting`, a paused adoption to `adopted`, and a paused un-adopt continues the un-adopt. The coordinator asks Dev to `inspect` the home: the same checks as the pin, plus what its `auth.json` holds (`projection` written for this definition, `none` or `other`). It resumes only when the real path is the one recorded, no other record holds it and the settings binding is unchanged. An un-adopt continues without Dev's idle check, which it never needs. A paused adoption skips it only when the folder holds that projection or nothing; a paused first projection, or a folder that now holds a sign-in made in Dev, waits while a Dev session uses the account. A failed attempt is retried after five minutes, and every later delivery still passes the person check. A record parked for a different person (`parkedReason: "identity_changed"`, or the different-person warning) never resumes without the owner. Nor does a record without `parkedFrom`, such as one the first adoption release parked or one whose sidecar is missing: its shape cannot tell a paused un-adopt from a paused adoption.

When the owner confirms a record paused for a changed folder (`parkedReason: "target_changed"`, or the first release's exact text "Dev's folder for this account changed. Confirm to try again." with no reason), the new attempt skips only Dev's session check, and only when Dev had acknowledged a projection, Dev advertises `codexLegacyPinByPath`, `inspect` finds this account's projection or nothing at the same real path, and the pin still finds that folder. Dev sessions there already run on an access-only copy with no refresh token, so there is no Dev refresh to race. Host verification, the person check, eligibility, the pin and the same-folder check all still run. It never applies to a different person, a first switch, a record never projected, a folder holding a sign-in made in Dev, or an older Dev.

In an adopted home the writer replaces only a refresh sign-in of the same person in the Host's ChatGPT workspace, or a projection it wrote itself for this definition, recognised by the SHA-256 of the bytes it wrote (`.vorteo-signin/written.json`) and a one-way digest of the definition they were written for (`.vorteo-signin/definition.json`, a separate file so older Dev daemons, whose `written.json` reader is strict, still read their own). Another adopted account's folder moved to the pinned path therefore counts as a sign-in it did not write: it is replaced only when it is a refresh sign-in of the same person, and otherwise refused. A home the first adoption release wrote has no definition file; its projection counts as this definition's only when the home's delivery journal already named this definition (`COMPAT(codexLegacyPinByPath)`), and the next delivery records the definition. `.vorteo-signin` must be a real directory, not a symbolic link, owned by Dev's user and writable by no one else; its files are opened without following links. An API-key login, a file with an empty refresh token it did not write, another account and anything unparseable refuse with `existing_sign_in` and stay untouched. Same person means the same `tokens.account_id` and the same `chatgpt_user_id` from the ID token's auth claims, or the same `sub` when neither names a `chatgpt_user_id`. Codex's `account_id` is the ChatGPT workspace, which every member of a Team or Business workspace shares, so it alone cannot tell two people apart; a sign-in that names no person on either side refuses. Host verification refuses a Host sign-in that names no person, and the managed-home writer applies the same check. Because Codex's own save takes `auth.lock` and this writer does not, a Dev refresh can land after a projection; every reconcile therefore re-sends the current projection, and Dev writes it back over a same-account sign-in and reports `replacedLocally`. This repair keeps running while Host refreshes fail: recovery re-reads the Host file and re-sends, but only scheduled work, inside the retry budget, may refresh. A recovery-only read that fails while refreshes are failing is not counted as another failure, so recovery calls cannot defer the scheduled retry.

The first projection saves the local sign-in it replaces as `.vorteo-signin/local-sign-in.json`, with a one-way digest of the person it names beside it; each later adoption overwrites both with Dev's latest. Dev keeps this copy. `codexAdoptionRetention` in the coordinator configuration decides how long: `days`, which deletes it at the earlier of `provenDays` after the account is proven on Dev and `capDays` after the first projection, `until-unadopt`, or `none`, which never saves one. When unset, the owner's rule applies to every adopted account: `days` with `provenDays: 7` and `capDays: 30`. Proven means a Host refresh Dev acknowledged, followed by a Dev usage read without a sign-in rejection. `days` holds in every adoption state, including after a cancel, a failure, a changed home or an un-adopt that put nothing back; the cap counts from the first acknowledged projection, or from the adoption's start when none was acknowledged. Outside delivery, Dev finds the copy by the pinned directory's real path rather than by the current binding, after the pin's checks and with `.vorteo-signin` a real directory, and deletes only the copy; older Dev daemons also require the recorded device and inode. A folder whose state another definition now owns holds that definition's copy, so Dev leaves it and reports this account's copy gone. A failed attempt, such as Dev offline or a directory that no longer pins, is retried after an hour. The cap is absolute and per real path: the record keeps `copies`, one entry per Dev folder path it projected into, each with the time of that first projection and the person projected there. Entries for the same path merge and keep the earliest time, so a folder that is recreated or whose inode drifts never restarts its clock; a newer copy saved after the folder was deleted and recreated can therefore be deleted before its own 30 days. Every new record inherits the entries that were neither restored nor deleted, so a re-confirmation, a failed retry, an eligibility refusal or a re-switch into another directory never restarts or drops a clock, and each directory's copy is deleted at its own cap. An undo restores into the directory the account currently uses, from that directory's copy, and removes only its entry. Once the cap has passed with the copy still there, the record carries `copyDeleteBlocked` with the plain reason, and the app shows that the saved sign-in on Dev could not be deleted. A `definitions` map overrides the rule for one account, for example `none` for another person's account. The key is not yet a registered coordinator setting.

Un-adopt never signs the Host out. It withdraws the projection, removing only a file this consumer wrote, then restores the saved copy as `auth.json` without testing it and records its age with `mayNeedSignIn`. On a Dev with `codexLegacyPinByPath` the restore names the people the copy may belong to: the person first projected into that folder, the held person and the person the owner last accepted. Dev puts back nothing for anyone else, nor from a folder whose state another definition owns, and the record then fails with its reason. The first of those people keeps the promise that a confirmed different person still gets the original Dev sign-in back. With no copy, the home is left signed out. An exclusion for Dev set during adoption wins: the projection is withdrawn the same way and the adoption fails. Un-adopting a record paused for a changed folder withdraws and restores as usual when Dev advertises `codexLegacyPinByPath` and `inspect` pins the same real path, unshared, for an eligible account. Un-adopting a cancelled or failed adoption, a different-person pause, or a folder-change pause whose folder no longer pins or whose Dev is older withdraws and restores nothing, because the binding moved, the home changed or nothing was delivered; the record carries `restoreSkipped: true` so the app can say the earlier Dev sign-in was not put back. Confirming a paused un-adopt is refused with "This account is being stopped. It finishes by itself in a few minutes.", because the undo resumes by itself. A folder-change pause from the first adoption release, which cannot say whether it was switching or stopping, carries `directionUnknown: true` in the owner view, and the app then offers the switch, with its usual confirmation, and the stop as two separate actions instead of "Confirm and try again". The same holds when the binding moves while un-adopt runs.

The coordinator reads `adoption.json` record by record and writes every record back whole, so fields a newer coordinator added survive a downgrade and upgrade, and a record in an older shape still loads. It keeps each record in the shape the first adoption release reads, and keeps `parkedReason`, `parkedFrom` and each copy's person in `codex-signin/adoption-extra.json`; without that file nothing resumes by itself. A record it cannot read is kept verbatim and never delivered to. Its folder still counts in the same-folder check when the record names one; while any unreadable record names no folder, no adoption starts, and other accounts get "Another account's saved switch record could not be read, so nothing is changed. Update Vorteo, or ask for help if this stays." Adopt and un-adopt for the account itself, and every adopt and un-adopt while the file itself cannot be read, answer 409 with "This account's saved switch record could not be read, so nothing is changed. Update Vorteo, or ask for help if this stays.", and the owner list shows the same text as the reason, because retention cannot run on it. Nothing is written over a file that cannot be read.

Compared with an account created for the installation, an adopted one is adopted only in the coordinator's record, a manual rebind cancels it, its legacy home never moves to a managed path, and after the first projection Dev depends on the Host: a dead Host sign-in makes Dev dead too. The installation's Host sign-in for that account repairs both. Dev agents already running when the projection lands keep their process; whether they move onto the projected file at their next reload is not yet verified on an installation.

## Default enablement on installations

A shared provider definition stores `policy.enabled` only when the owner sets it. Without it, Accounts & profiles and Needs attention treat the provider as on only while the Host's provider snapshot reports it `ready`: the Host daemon found its CLI on the Host service PATH and the CLI is configured and signed in. Detection follows each daemon's pushed snapshot updates and is never written back as a choice. A provider whose CLI is found nowhere shows "Not installed" with an install hint and no switch. The daemon follows the same rule (`accountState` in `@getpaseo/protocol/account-state`). A built-in provider's own sign-in with no saved choice is found-only. Until its first check settles, the daemon publishes it as `loading` with `enabled: false`, so nothing uses it yet; a request for its models or modes waits for that check. When the check finds it ready (its program runs and, where the provider's check asks, it is signed in), it is published and used as before. Otherwise it is published as `unavailable` with `enabled: false` and an optional `detected` reason (`missing`, `signed-out` or `check-failed`), never as an error. A found sign-in that is not ready appears in no picker, suggestion or usage list and cannot start agents; its row in Settings reads "Off". Usage paths that never ask for a catalogue, such as the background usage sampler, run only the provider's availability check to learn whether it is ready; they never start model discovery. A definite answer (ready, missing or signed out) is kept until the provider's configuration changes. A check that times out or fails is unknown, so the sign-in stays out of use and the check is tried again on a later usage read, after 1, 5 and then every 15 minutes. "Ready" proves sign-in only where the provider's own check asks for it: Claude's does, but Codex's checks only that its program runs, so a signed-out Codex with no saved choice can still read as ready. A sign-out on the Host while the daemon runs is noticed at the next forced refresh, settings change or daemon start; until then a usage reading taken while it was signed in can stay visible until the next fetch, and new reads find no login. Plugin providers keep their own defaults. Neither the built-in usage readers nor the plugin usage sources read its login. A daemon that does this advertises `foundAccounts`. Once the owner switches a found sign-in on, it is checked again and reports its errors as before, with `detected` beside them. Oh My Pi stays off until the owner turns it on, because its manifest default keeps the daemon from probing it. Standalone daemons keep their previous defaults.

## Installation account connections

This is the required contract for provider accounts on an installation.

- An account connects once to the installation. The Host uses that verified account. The connection flow has no environment choice. Older paired installations may still have synchronization obligations until migration completes. An explicit exclusion, set after connection, is the only reason to disable it in one environment. Keep the existing profile selector for environment, account and profile; never silently substitute another account.
- A connection is ready only after every non-excluded environment verifies the account. An offline environment leaves synchronization pending and resumes when it returns, without a second sign-in or a duplicate account record. A new account starts on the Host alone. A legacy Dev container needs only the accounts already set up in it, so an account it never had does not leave synchronization pending. Signing in to a Claude or Codex account through the installation also sets it up in a container that is still installed, and from then on the container needs it too.
- Credential payloads stay out of shared settings, browser state, logs and source control. Only the selected account's authentication moves, through the installation's authenticated transport; daemon, coordinator, Docker and unrelated Host credentials never do.
- One refresh writer per rotating credential: the Host. Copying an authentication file once is not lasting synchronization.
- Reconnect, sign-out and recovery run as one durable operation. A retry keeps the same account identity, and a stale result never restores a signed-out credential or undoes a later exclusion.
- Existing unlinked accounts need identity verification before consolidation; matching labels do not prove two accounts are the same.

## Automatic primary connection

While no primary connection is chosen, each daemon starts system threads, such as the Optimizer and Factory, on Automatic's pick; [Vorteo customizations](vorteo-customizations.md) describes the selection order. Each connection's Environment access sheet has the switch "Automatic may use this account", stored as `policy.automaticPrimary: false` on its shared definitions. Only the owner changes it: agents queue settings changes only through the ordinary-settings action, which refuses provider definitions. Automatic also refuses any other provider entry whose Codex home or Claude config directory resolves, by real path, to the home of a switched-off account.

The switch is a placement rule, not a security boundary. It decides where Automatic puts system threads. It does not stop an agent that can launch on any account directly, or one that can copy an account's credentials somewhere else.

## Shared provider keys for installations

The installation coordinator keeps static provider secrets for each shared provider definition: API keys and tokens whose environment variable name ends in `_KEY`, `_TOKEN`, `_SECRET` or `_PASSWORD`. `CLAUDE_CODE_OAUTH_TOKEN` is excluded because Claude subscription sync owns it. Runtime locations such as `CODEX_HOME`, `CLAUDE_CONFIG_DIR` and base URLs stay local. The canonical values live in the coordinator's private `provider-secrets/state.json`, mode 0600 in a 0700 directory, and are never logged.

Owner routes (owner session and Origin required) are `POST /api/installation/owner/provider-secrets/read` with an optional `definitionId`, `set` with `{ definitionId, name, value }` and `clear` with `{ definitionId, name }`. Each returns `{ definitions: ProviderSecretsStatus[] }` (`@getpaseo/protocol/provider-secrets`). The response carries names, last four characters (only for values of 16 characters or more), update time, `owner` or `imported` source, import conflicts and each environment's status: `delivered`, `pending`, `failed` with a message, or `excluded`. `ready` is true when every non-excluded bound environment has the current keys.

Delivery begins immediately on save and retries every 5 seconds. Each bound environment's daemon receives the complete set of managed names at `POST /api/installation/provider-secrets`, with daemon authentication. A daemon accepts values only for a binding that the current settings authority still targets and does not exclude. It accepts withdrawal at any time. It writes the values into `providers.<id>.env` beside local entries and keeps a private journal of value digests. It removes a name it delivered only while the local value is still the delivered one. A differing local value is replaced only for keys the owner set explicitly. Otherwise the daemon leaves it alone and reports a conflict. Daemons advertise `providerSecretDelivery`. The coordinator reports "Update <environment>" for daemons without it.

The first time it sees a definition, the coordinator reads each bound environment's provider env once. A key present in one form is adopted with source `imported`. If environments hold different values, it adopts none and lists the conflict until the owner sets the key. Keys added locally later are not imported again.

Without `codexHostRefresh`, Codex sign-ins are not synchronized: Codex keeps a refresh grant in each environment's `CODEX_HOME`, so status for Codex account definitions includes `accountSignIn`, which lists the environments that each need their own sign-in. With it, accounts created for the installation and adopted legacy accounts sign in once on the Host and reach Dev as access-only projections; see [Host-owned Codex sign-in](#host-owned-codex-sign-in-for-installations).

## Host key store

A daemon keeps the keys its provider accounts send to their own endpoints, such as a model gateway's key, in `vorteo-host-keys/` inside its home: one file per account, named by the account's provider id, holding the key together with the address it was saved for. The daemon hands a key only to that account and only for that address, in the form it was saved for. An account whose address changed, by any route, gets nothing until its key is saved again for the new address. A key with control characters is refused.

On macOS and Linux the folder is mode 0700 and each file 0600, owned by the daemon's user. The daemon refuses to read or save through a folder or file that is a link, belongs to another user, or gives group or others any permission; removing a key still works in a folder others can open, since that only lowers exposure. On Windows there is no owner or mode check, and the profile's own access rules protect the folder. Saves, removals and cleanup take one lock per folder, and a key is saved only for an account that is configured at that moment. The folder itself is checked by path before each use; only a process of the daemon's own user could swap it in between, and that user can read every key anyway. Each daemon start and each settings change remove the key of every account that is no longer configured, judged by the settings at that moment, along with any key copy a failed or interrupted save left in a temporary file.

Installation snapshots skip the folder. On a Mac the Host daemon gives it Time Machine's per-item exclusion on every save and at startup, and logs when it cannot. The coordinator's own copy of each gateway key, in `.vorteo-gateway-keys-<installation id>/` beside its state folder, gets the same exclusion on every save and at start. APFS local snapshots can still keep removed files until they expire. After a snapshot restore a key returns only by being saved or delivered again.

Private files are a deliberate choice over the macOS Keychain. An item that `/usr/bin/security` creates for the daemon can be read by every process of the same user without a prompt, so it protects nothing a private file does not, and each call can block the daemon for seconds. The installation keeps its own keys and delivered Claude tokens the same way. Host agents run as the same user and can read these files, as they can read that account's other credentials. Model gateway accounts and their keys stay strictly on the Home Host — they are never bound or delivered to legacy Dev containers or Workers. Gateway accounts work on macOS and Linux only.

Model gateway accounts keep their keys here. The installation coordinator delivers each gateway's key to the Home Host, and removes it when the gateway is removed.

## Model gateway accounts

A provider entry that extends `claude` and carries `gateway` is a model gateway account. It launches Claude Code with its gateway's address, a pinned key helper that hands over the key the host key store holds for that account and that address, and every other vendor credential blanked: an Anthropic key, OAuth tokens, credential file descriptors, cloud switches and custom headers. It takes no environment from the built-in `claude` entry, only its command. It needs a Claude folder of its own; a setup token in that folder never replaces the gateway. A thread does not start when the key is missing, when the address changed since the key was saved, or when the account shares the daemon's Claude folder. The account has no Claude sign-in. Gateway threads always run in the daemon process, never in the session host, so they do not yet survive a daemon restart. A client's settings write cannot add or remove the `gateway` mark or move a gateway's address or folder. Usage readers never receive the key.

Its model list comes from the gateway's own `GET /v1/models`, with the key as a bearer token: no redirect is followed, an answer is read for at most 5 seconds and 2 MB, and at most 2,000 model ids of at most 256 printable characters are accepted. The daemon asks one account's gateway at most once a minute and reuses a good list for 10 minutes; a rejected key is never sent again until a different key is saved, the owner's own **Test** of that same key at that gateway succeeds on the Host, or the key is delivered to that environment again, as when the owner saves it again; deliveries also follow every settings change, so a rejected key is sent again at most once per delivery. The key goes over https, or over plain http only to this machine or when the account carries the owner's opt-in (`gateway.plainHttp`). A failed refresh keeps the last good list and sets the entry's `errorCode` (`gateway_unreachable`, `gateway_key_rejected`, `gateway_bad_answer`, `gateway_plain_http_refused`, `gateway_key_missing`). A request that throws has the same retry interval as an unreachable gateway. Configured model details apply only to IDs advertised by the gateway and visible on the account.

Inside Claude Code, the `env` of its user, project and local settings files applies over the process environment, so a gateway launch also pins the address, the blanks and these switches in the inline flag settings, which rank above those files; the key itself never goes there, because flag settings travel on the command line. The key reaches Claude Code only through `apiKeyHelper`, pinned in the same flag settings: a `node -e` command that prints the key from the account's host key file only when that file passes the key store's own checks (a private regular file of the daemon's user with one name, not a link) and holds a key saved for the gateway address given at launch, and prints nothing otherwise. The command clears `NODE_OPTIONS`, so a `NODE_OPTIONS` from a repository's settings cannot load code into it, and sets `ELECTRON_RUN_AS_NODE=1`, so it runs as Node under the desktop app too. It does not clear other variables that load code, such as `LD_PRELOAD` or `DYLD_INSERT_LIBRARIES`; that, like a repository's hooks running the helper, falls under the readable-helper limitation in the installation guide. Every credential variable stays blank, so an inherited key, the account's user settings and a repository's project settings cannot replace the helper's key; the key is in no environment variable and nowhere on the command line. For a plain-http gateway the launch adds the gateway's host to `NO_PROXY` and to `no_proxy`, each after the entries already in force for that name, the account's own value before the daemon's; a name set nowhere starts from the other spelling's value in force (an IPv6 host goes in both its bracketed and bare forms), so a proxy the daemon inherited does not see the key in a gateway thread; the daemon's own model list and the owner's Test still use such a proxy for a plain-http gateway on another machine, which the plain-http opt-in covers. Claude Code keeps a helper's key for up to five minutes, so an open session can use a withdrawn key for that long. There is no way to withdraw a key and keep its gateway: replace the key, remove the gateway, or rotate the key at the gateway, which is the real remedy for a leak. The owner's **Test** sends the typed key once to the typed address, under the same address rules and without following a redirect. Managed policy, the owner's own, still ranks above. Every other inherited variable that can carry a vendor credential (`ANTHROPIC_*`, `CLAUDE_CODE_OAUTH*`, `CLAUDE_CODE_API_KEY*`, `CLAUDE_CODE_USE_*`, `AWS_BEARER_TOKEN_BEDROCK`) is blanked unless the account set it itself, and non-essential traffic to Anthropic is switched off. The account's Claude folder must be its own folder under the daemon home, `gateway-accounts/<account id>`. Availability is the key store's answer: no Claude sign-in probe, model discovery or diagnostic starts Claude Code for a gateway account, and usage readers get nothing for it. A gateway account takes no provider options from the built-in entry; it does take its command, which is trusted in full.

The gateway is the model. It sees whatever the thread reads, which on the Host can include the Keychain through `security` and other accounts' folders. Everything Claude Code starts runs as the daemon's user and can run the key helper or read the key file: the agent's commands, hooks from project and local settings, stdio MCP servers, the status line command and plugins. A client's settings write cannot add or remove the mark or change a gateway's address, folder, base or command; that keeps the account and its key in step and is not a boundary for the key.

The daemon can create a local binding through the model gateway account request. It records the
canonical address with a trailing `/v1` removed, the account's own Claude folder, and the same
credential blanks it pins on launch. Repeating the creation ID with the same address and plain HTTP
setting returns the existing binding. A different address or setting is refused. On a managed daemon,
the shared provider catalog must already authorize the binding in this environment. This request takes
no key: the key arrives separately, through the installation coordinator's key delivery. The owner adds a gateway in Settings, under Providers, with **Add model gateway**. **Remove** on a gateway's row, after a confirmation, marks it removed through the same revision-checked settings save; the coordinator then withdraws its key from the Host as it next reaches it, and the gateway can be added again, at the same or a new address, with its key. Saved gateways and **Remove** stay available while the Host is offline; adding or updating a gateway waits for the Host, because the Test runs there.

Before installing an older release, remove gateway accounts: an older daemon drops the mark and launches the entry as an ordinary account without its key; its first settings write removes the mark from `config.json`. After upgrading again the newer daemon restores the mark on load, but hidden models are lost and the plain HTTP approval waits for the coordinator's next account preparation. See [removal and rollback](execution-installation.md#removal-and-rollback).

## CLI compatibility warnings

Catalogs can include optional `cliUpdate` information in provider snapshots without changing
the provider's ready status. Claude derives this from the same manifest requirements used to
filter models, using the version of the resolved executable in that environment. Connected
account wrappers preserve the warning. A successful refresh replaces it, so upgrading clears
the warning without reconnecting the account or restarting the daemon.

Vorteo shows these warnings in provider settings, profile choices and the model browser.
The optional snapshot field also survives compact encoding; older clients ignore it and older
daemons can omit it. This check describes known model compatibility, not whether every installed
CLI matches its vendor's latest release. An unreadable version does not establish that a CLI is
outdated. Providers with replacement model catalogs retain their existing discovery behavior.

A separate check compares the installed CLI with its latest release and reports a newer one in
the same field. It is optional, so it never holds an account back: a refresh waits at most one
second for it, then publishes the account as ready and adds the notice when the answer arrives.
A newer refresh discards that late answer. Until it arrives, an earlier notice is not shown.

Every `--version` run has a time limit, five seconds unless the caller sets its own. At the limit
the daemon kills the CLI together with its children, because npm launchers and wrapper scripts run
the real tool as their own child. On macOS and Linux it does this through a process group, so a
child that starts a group of its own is not reached. A CLI that has already exited is judged by its
exit code, and a background process it left behind keeps running. The search for an installed CLI
stops a silent one the same way after two seconds and still counts it as installed. Use
`readVersionOutput` for new version checks; it applies the limit.

The daemon remembers which models a Claude CLI advertises, so refreshes do not each start one. An
answer is reused for ten minutes, or for one minute when the refresh is forced, as a reconnecting
client's is. A failed attempt is not repeated for one minute. Each answer or failure belongs to the
CLI version that gave it, so the next forced refresh after an upgrade asks the new CLI. While the
version cannot be read, the account's latest answer is reused for those times, so an upgrade behind
a wrapper that prints its own version can take that long to show. While an account's sign-in is
about to renew, no CLI is started, and the account keeps its last list whatever the version.

## Claude instructions across resumes

Claude Code records a thread's system prompt and tool descriptions on the thread's first request
and sends that record on every later request and resume, whatever a later launch passes. Claude
Code 2.1.330+ does this by default; 2.1.246 does not record. The record travels with the
transcript, so a fork, an account move, a LiteLLM gateway thread, an import, and a thread moved
to another folder keep it too. Left alone, the instructions the daemon appends at launch
would reach only new threads, and a resumed thread would keep its first day's instructions, tool
descriptions, and memory folder until a compaction in a launch that already had the new ones.

Every Claude and Claude-backed gateway thread launch therefore passes Claude Code's own
`--system-prompt-snapshot off`. Claude Code then renders the prompt from the current launch on
each request and leaves a record already in the transcript unread. Nothing in the transcript is
edited. The argument must be on every launch: one launch without it brings the first record back.

- **Cost.** A prompt that is unchanged stays byte-identical across turns and across a resume, so
  the prompt cache is unaffected. After an update that changes the appended instructions, or a
  Claude Code update, each open thread's next turn reads its context uncached once.
- **Older Claude Code.** An executable that does not know the argument refuses to start when
  given it. The daemon reads the executable's own help once per executable file, shares the
  answer between launches, and sends the argument only when the help lists it. An executable that
  cannot be read, fails, or takes longer than five seconds counts as not accepting it, launches
  as before, and is named once in the daemon log; an unreadable answer is asked again after a
  minute.
- **Opting out.** A `system-prompt-snapshot` entry in a provider's `extraArgs` wins, so `on`
  restores Claude Code's default for that provider.
- **Later.** `systemPrompt.snapshot: false` in the Claude Agent SDK does the same from 0.3.330
  and is ignored by older Claude Code. When the SDK dependency reaches that version the option
  can replace the argument and the help check.

## Provider-native session options

The provider owns validation and application of the opaque record in
`AgentSessionConfig.providerOptions`. The registry supplies the effective options
at session startup. See [provider configuration](custom-providers.md#provider-options)
for defaults and merge rules, and the [SDK guide](../public-docs/sdk/provider-options.md)
for native keys and examples.

Exact MCP preapproval is a separate daemon-owned contract. A new provider must fail
closed for Hub unattended execution until it can approve one exact injected MCP
server and tool identity without approving native tools.

## Native goals

Keep scheduling, completion, budgets, and durable goal storage in the provider. Vorteo projects
native state and forwards controls; it must not run a second continuation loop. Goal updates can
arrive outside a foreground turn, including after a turn was canceled. Route them as agent state,
not transcript events tied to that turn.

Native goal operations currently require Codex with goals enabled. Pause prevents automatic
continuation and preserves accounting; it does not interrupt the current turn. Attachments use
the ordinary prompt path while the goal is blocked, followed by a native read before activation.
Do not reactivate a goal that completed or changed while its context was being delivered.

Persist accepted user goal submissions with the agent record. Native goal events do not identify
the submitter, and a paused goal may have no native user turn. Merge submissions into history by
message identity so restart preserves the goal marker without inventing user messages for tools.

## Core adapter patterns

### ACP (Agent Client Protocol) -- recommended

Extend `ACPAgentClient` from `packages/server/src/server/agent/providers/acp-agent.ts`. The base class handles process spawning, stdio transport, session lifecycle, streaming, permissions, and model discovery. You provide configuration (command, modes, capabilities) and optionally override `isAvailable()` for auth checks.

The only built-in ACP provider today is `copilot` (`copilot-acp-agent.ts`). `GenericACPAgentClient` (`generic-acp-agent.ts`) is also ACP-based but is used for user-defined custom providers configured via `extends: "acp"` overrides — see [docs/custom-providers.md](custom-providers.md).

Copilot custom agents are exposed through ACP session config, not the slash-command list. When custom agents are available, Copilot returns a select config option with `id: "agent"` and `category: "_agent"`; Vorteo maps that to the `agent` provider feature. Copilot uses the agent display name as the option value, and the blank value means the default Copilot agent.

ACP permission options are rendered as ordered actions and Vorteo returns the selected option's exact `optionId`. Agents can therefore encode a single-choice question as multiple options of the same allow kind. Auto-accept does not resolve those chooser requests; they always wait for the user.

ACP shims can own model discovery through `catalogModelResolver`; the shared client owns the probe
process and refresh deadline. Keep vendor RPCs in the shim. Cursor uses
`cursor/list_available_models` because switching models during discovery writes its saved CLI
preferences and selection history. Cursor versions without that extension must be updated. Kimi
still probes model selections in its own shim. The initial session supplies modes and the current
model; it does not override the model list returned by a resolver.

### Direct

Implement the `AgentClient` and `AgentSession` interfaces from `agent-sdk-types.ts` yourself. This gives full control but requires you to handle process management, streaming, permissions, and session persistence from scratch.

Core direct providers: `claude` (in `providers/claude/agent.ts`), `codex` (`codex-app-server-agent.ts`), `opencode` (`opencode/runtime-client.ts`), `pi` (`providers/pi/agent.ts`), and `omp` (`providers/omp/agent.ts`). The dev-only `mock` provider (`mock-load-test-agent.ts`) is also direct.

Claude first-party model metadata lives in `packages/server/src/server/agent/providers/claude/model-manifest.ts`. When adding or updating a Claude model, update that manifest only; the model picker thinking options and Claude-specific feature gates are derived from the manifest. Do not add model-specific Claude capability lists in feature code.

Keep the curated Claude catalog: `supportedModels()` has historically omitted older versions and carries less metadata. Discovery is only an opt-in visibility gate, not a replacement catalog or an entitlement guarantee. Claude Code v2.1.197 added `resolvedModel` to disambiguate alias rows; a bare family alias does not establish access to a particular version. Explicit user-configured models must remain selectable when discovery fails or omits them.

Vorteo tools are not implemented as MCP tools internally. They live in a shared tool catalog under `packages/server/src/server/agent/tools/`; MCP is only the fallback adapter. The daemon resolves `agents.providers.<provider>.paseoTools` by the exact provider ID. The catalog policy belongs to the caller: it filters the tools exposed to the current agent. When that agent calls `create_agent`, the child receives the policy for the child provider ID; the caller's policy is not inherited.

A provider that can register runtime tools directly should set `supportsNativePaseoTools: true` and consume the already-filtered `launchContext.paseoTools` in `createSession`/`resumeSession`. When native tools are present, `AgentManager` strips the internal Vorteo MCP server from the provider launch config so the provider does not receive the same tools twice. Providers that only know MCP should keep `supportsMcpServers: true` and let the daemon inject `/mcp/agents`; the MCP server builds the same policy-filtered catalog for that caller. Filtering is enforced at catalog registration in both paths. Browser tools remain subject to the daemon browser-tools setting and browser-host availability.

Pi is a process-backed provider. Vorteo requires the user to have the `pi` binary installed and talks to it through `pi --mode rpc`; the server package does not embed Pi's SDK/runtime packages.

Pi extension adapters live under `packages/server/src/server/agent/providers/pi/extensions/<extension>/`. Each adapter turns Pi RPC facts into Vorteo tool, timeline, subagent, or question mappings through the [extension contract](../packages/server/src/server/agent/providers/pi/extensions/contract.ts). To add one, create its directory, add one entry to `extensions/registry.ts`, and test it with fixtures captured from the real extension in Pi that record package, version, source commit, Pi version, and capture date. `agent.ts`, `history-mapper.ts`, and `tool-call-mapper.ts` never name an extension.

Vorteo's per-agent and daemon-wide system prompts are appended by its generated Pi integration extension. Vorteo deliberately does not pass `--append-system-prompt`, because that flag replaces Pi's automatic `APPEND_SYSTEM.md` discovery instead of composing with it.

Pi model records expose input capabilities through `model.input`. Only send raw RPC `images` when the current model explicitly includes `"image"` in that list. Text-only Pi/OMP models reject image content and persist the rejected image in JSONL history, so image prompts for those models must be materialized to a local file and passed as a text path hint instead.

Probe Pi MCP support with Pi RPC `get_commands` for the agent cwd. Pi 0.99 and later ship MCP as a built-in extension, which registers an extension command named `mcp` with `sourceInfo.path` `builtin:mcp`. Register injected servers through `pi.registerMcpServer` in Vorteo's generated extension; the built-in extension rejects SSE servers and names with characters other than letters, digits, `_`, and `-`, and a server of the same name in Pi's `mcp.json` takes precedence.

The open-source `pi-mcp-adapter` extension replaces the built-in one and registers its own `mcp` command (often with `sourceInfo.source` containing `pi-mcp-adapter`). When it is loaded, write a per-agent MCP config and pass it with `--mcp-config` instead of modifying user or project MCP files. Because that flag replaces the Pi global config layer, preserve the existing `<Pi agent dir>/mcp.json` in the generated file before overlaying injected servers. For local HTTP servers such as Vorteo's own `/mcp/agents` endpoint, explicitly disable adapter OAuth (`auth: false`, `oauth: false`) in the generated config.

Pi control-plane RPCs wait 60 seconds by default. Override `params.rpcTimeoutMs` when extension or MCP startup on a slow host needs more time. Timeout errors name the pending RPC phase and report both elapsed time and the configured deadline. This setting does not govern long-running Pi compaction or Pi extension UI results. See [OMP profiles and Pi-compatible forks](custom-providers.md#omp-profiles-and-pi-compatible-forks) for OMP startup and RPC deadlines.

Pi import discovery reads Pi's persisted JSONL session files because Pi RPC does not expose a recent-session listing command. Resume and full history hydration still go through `pi --mode rpc` using the session file as `nativeHandle`.

OMP is a first-class built-in provider, disabled by default. Its launch contract, typed runtime, agent/session behavior, history, permissions, imports, and test fake live under `providers/omp/`; only the provider-neutral JSONL child-process transport is shared with Pi. It launches `omp --mode rpc-ui`, uses OMP's `get_available_commands` RPC for slash-command discovery, bridges OMP `rpc-ui` approval dialogs into Vorteo permissions, and imports terminal-started sessions from `~/.omp/agent/sessions` when enabled.

OMP supports native Vorteo host tools. The adapter registers the full caller-scoped Vorteo tool catalog directly with OMP, matching providers such as Claude that expose the full catalog through MCP. Serialize every OMP host definition with `loadMode: "essential"` so `create_agent`, `send_agent_prompt`, `wait_for_agent`, and related tools remain direct calls; omitting the field makes OMP mount non-built-in names under `xd://` instead. OMP's provider-managed task subagents are surfaced as Vorteo subagents through `child_session` imports; the parent keeps the subagents track while the child runtime stays owned by OMP. Custom OMP profiles should extend `omp`; other Pi-compatible forks can still extend `pi`, override `command`, and set `params.sessionDir` to their JSONL session directory.

Pi RPC extension UI dialog requests (`select`, `input`, `editor`, `confirm`) are bridged into Vorteo question permissions and answered with `extension_ui_response`. Pi extensions such as `ask_user` may chain dialogs: for example, a `select` can be followed by an optional-comment `input`. When an `ask_user` tool call declares `allowComment: true`, Vorteo presents the selection and optional comment as one question permission, answers Pi's initial `select` immediately, then auto-answers the follow-up optional `input` with the comment the user already supplied (or an empty string). Preserve placeholders and optional/skip semantics for standalone optional inputs so the app can still distinguish "skip this optional input" from "cancel the whole dialog." Fire-and-forget extension UI requests such as notifications are intentionally ignored by the provider adapter unless Vorteo grows first-class UI for them.

OpenCode adapters target v1.14.46 and v2.0.10. V2 rejects versions older than 2.0.10. Vorteo selects an explicit server, then a healthy local registered service, then its own helper. It never stops a reused service. A local service loads the Vorteo bridge from its watched plugin directory; sessions bind their own bridge credentials through OpenCode RPC. See [OpenCode with an existing v2 server](custom-providers.md#opencode-with-an-existing-v2-server) for setup and isolation limits. Load v2 code and materialize its plugin only after positive v2 selection; v1 sessions remain undecorated. Keep upstream SDK types inside the version-specific adapter. OpenCode owns storage migration; a missing native session must fail resume rather than create a replacement. V2 has no native archive/unarchive operation: archiving affects Vorteo only. V1 retains native archiving.

Use OpenCode v2 execution events to trigger turn completion, with active-state and durable-log reconciliation after admission, reconnect, and while a turn remains active. Do not use `session.wait`: a healthy turn exceeding Node's HTTP headers deadline produces a transport error while OpenCode keeps working. The live event feed has no replay, and shutdown interruption preserves the previous idle outcome, so the session snapshot alone cannot recover missed execution events. Quiet streams are healthy: v2 heartbeats are SSE comments, not application events.

V2.0.4 also removed the activation endpoint that gated a cold location, and a cold location registers its config-derived commands, skills, and providers asynchronously. Wait until `plugin.list` returns a populated inventory before reading the catalog or commands; an empty inventory means the location is still warming. Fail when the readiness deadline expires, including when an inventory request stalls.

Paseo installs its OpenCode tool bridge through `OPENCODE_CONFIG_CONTENT`. V1 accepts a plugin file; v2 silently skips configured files and requires a package directory with a server entry point. Both versions use the daemon's private loopback bridge for caller-scoped tools. The global manifest must use agent-scoped schemas before a session is bound, because every bridge call executes in an agent session. Bridge context lives only in daemon memory and is removed when the Paseo session closes. The content-addressed plugin artifacts contain no session data or secrets. V2 also needs this plugin when native Paseo tools are disabled: its prompt API has no structured-output format, so the plugin supplies a schema-validated final-answer tool.

An agent with custom environment variables or user-configured MCP servers gets a dedicated OpenCode server. V2 supports session environment, but its MCP configuration remains location-scoped, so separate servers still prevent one agent from changing another agent's MCP setup. Configure custom MCP with `mcp.add`; do not follow it with `mcp.connect`, which only toggles config-backed servers.

OpenCode owns user message IDs. Do not pass Vorteo-generated IDs to OpenCode prompt APIs; let OpenCode create `msg*` IDs and record the user timeline item from the `message.updated` event.

`AgentManager` owns the one canonical timeline row for a foreground prompt carrying a Vorteo `clientMessageId`. It records that row when `startTurn` accepts, with the wire `messageId` set to the same value. Provider adapters still emit their native user-message echo with the same `clientMessageId` when available; the manager records its provider identity on the internal row without changing or redispatching the wire item. If an adapter emits the echo before `startTurn` resolves, the manager records the provider identity with the row at acceptance. Provider adapters continue to own externally initiated user rows that have no Vorteo client identity. Do not perform global transcript text dedupe.

Active-turn steering is an optional `AgentSession.steerActiveTurn` operation. The manager owns admission against its exact foreground turn, canonical user-message creation, echo reconciliation, and falls back to the normal interrupt-and-replace path only when the adapter reports `unavailable`. An adapter error leaves the steer's fate ambiguous and must surface without an interrupt or retry. Codex calls `turn/steer` with the native expected turn and Vorteo client user-message ID. Claude pushes an admitted steer into the exact active SDK query input; isolated control commands remain unavailable. OpenCode calls `session/prompt_async` with an OpenCode-generated message ID; the server queues the prompt while busy and the next LLM call in the same Vorteo turn includes it. Pi sends its native `steer` RPC, which queues the message for delivery after the in-flight assistant turn's tool calls. Slash-command inputs report `unavailable` because pi rejects extension commands on the steer path, and echo identity is correlated by message text because pi's steer RPC takes no message ID. A missing session reports `unavailable` and uses the normal interrupt fallback.

A steering adapter also owes its interrupt: stopping a turn must discard the steers the provider has not read yet, or one of them resumes the turn the user just stopped. Codex clears pending input when it aborts a turn; Claude does not, so its adapter cancels the SDK messages it queued before calling `query.interrupt()`. It calls `query.interrupt()` only while a main-session turn is in flight (between `system/init` and that turn's `result`): with the main session idle, an interrupt reaches only background subagents and no result follows it, so the adapter withdraws its unstarted messages and stops there. The adapter also declares `perTaskStopAffordance`, because without it the CLI kills every background subagent on interrupt. Pi requires `clear_queue` before `abort`; older binaries without that RPC retain their native queue behavior until the pi compatibility floor reaches 0.84.4.

`SteerActiveTurnOptions.clearPendingPermissions` makes permission release part of the provider contract. A provider that accepts such a steer queues it first, denies permissions blocking its delivery, and stops once the steer is read. Steers without the flag leave permissions open. A denied plan remains in the timeline because the pending card was the only other copy of its text.

Rewind accepts the canonical wire `messageId` and resolves it to the provider identity before calling the adapter. A submitted prompt cannot be rewound until its provider echo supplies that identity.

Submitted user-message wire items carry the same Vorteo ID in `messageId` and `clientMessageId`. Provider adapters attach `clientMessageId` only to the echo for that foreground submission; provider history and externally initiated user rows do not have a Vorteo client ID.

Provider adapters must terminalize every transient timeline row before emitting the turn's terminal event. Codex may omit the completed `contextCompaction` item when a turn ends during compaction, so its adapter closes any pending root compaction before forwarding `turn_completed`, `turn_failed`, or `turn_canceled`. A terminal turn must never leave the client showing an operation as still loading.

Draft metadata lookups should avoid creating provider sessions when the upstream provider has top-level APIs for that metadata. Prefer `AgentClient.fetchCatalog`, `listCommands`, or `listFeatures` over creating a scratch `AgentSession`; scratch sessions can show up as empty native sessions in provider import/history UIs. `fetchCatalog` is the single discovery API for models and modes — provider implementations may use one process, separate upstream calls, or static data internally, but callers outside the provider do not get separate runtime model/mode probes. Draft command listing and scratch-session feature listing require an explicit draft model. Do not resolve a default model through catalog discovery. A client-level `listFeatures` implementation may return features from an incomplete, model-less draft and owns which features are valid in that state.

Provider session import has its own contract. The picker calls `listImportableSessions` and receives rows only: provider handle, cwd, title, prompt previews, and last activity. Import calls `importSession({ providerHandleId, cwd })` for the selected row and must not call listing again. The provider returns the resumed session, storage config, persistence handle, and hydrated timeline for that one native session; `AgentManager.importProviderSession` seeds the daemon timeline and publishes the Vorteo agent only after it is ready.

## Provider Helper Processes

Provider-owned helper processes that can outlive an individual agent session must be recorded in the daemon's managed-process registry. Store provider/kind metadata, the PID, launch command/args, and process identity captured from the platform process table. Remove the record on normal exit or shutdown.

If a helper process has a readiness phase, the provider's lifecycle model must own the process immediately after `spawn`, before readiness succeeds. Startup timeout, startup exit, and daemon shutdown must all clean up through that owned generation. Do not keep a spawned helper only inside a readiness promise; that creates a live process outside the manager/reaper contract.

Daemon bootstrap reconciles that ledger in the background, without blocking startup: dead PIDs are deleted, PID identity mismatches are deleted without killing anything, only positively matched Vorteo-owned leftovers are terminated, and a record whose process cannot be inspected is left in place for the next reconcile rather than deleted. Do not add broad process-name sweepers for provider cleanup; cleanup starts from records Vorteo previously wrote.

---

## Provider Snapshot Refresh Contract

Provider snapshots are views of the catalogues needed for a target. Before looking up cached
results or discovery in flight, the manager calls optional `AgentClient.getCatalogCacheKey(options)`.
The provider owns equivalence: equal keys must mean the same availability, models and modes,
including the effective configuration and execution environment. `force` does not change identity.
Omitting the method or returning `undefined` keeps target-specific caching. Codex and Claude's
current host clients share across directories; configured provider identities remain isolated.

The key chooses storage, never execution. Availability and catalogue discovery receive the actual
`{ scope: "global", force }` or `{ scope: "workspace", cwd, force }` request, including when another
target can share its result. Runtime-aware adapters must use that target for both probing and key
resolution. An explicit home-directory workspace is distinct from a semantic global request.
Plugin callbacks follow the same contract; see [plugin providers](plugins.md#contribute-a-provider).

`ProviderSnapshotManager` owns one refresh deadline per provider. The deadline starts before the
availability check and covers that check plus the complete catalog probe. Providers that make
multiple catalog requests must not apply this deadline separately to each request. The manager
aborts the shared refresh signal at the deadline. Providers name active catalog operations and
finish subprocess, server, or session cleanup before rejecting. Timeout errors list the operations
that were still active when the deadline expired.

Catalogue results stay cached by identity until explicit refresh or a change to that provider's configuration.
Keys are resolved on each read so project configuration can select a different cached catalogue.
Selector opening may read a loading or stale query, but does not force provider probing.

Saved provider/model choices are user intent. Catalogue failure must not erase them or substitute
another model. Creation reads the caller's host and directory directly; an earlier global snapshot
must not settle a project form's initial selection.

The server's provider keys never cross the wire. Clients advertising `provider_snapshot_references`
receive directory-to-hash announcements; an unknown hash uses the existing snapshot request.
The manager detaches each fresh result once and publishes its content identity with the entry;
readers share these values read-only. Each target keeps its published snapshot until membership,
content or discovery freshness changes. All affected targets commit before subscribers run;
subscriber failures are logged without changing discovery or configuration outcomes.
The session compares both sides of a committed transition under the client's current visibility
policy and sends only visible changes. It combines result identities with the client's encoding
and icon policy, without traversing models. Reference hashes exclude freshness;
legacy embedded hashes include it. Only responses that send a body compact the catalogue.
Per-provider `fetchedAt` travels separately for reference clients and still means when discovery succeeded. `generatedAt`
remains the time the response or announcement was generated. Refresh keeps settled entries visible
until the next result, so unchanged discovery sends freshness without another model body.

The app's snapshot cache owns compact expansion and stores one body per server/hash, with separate
directory/hash/freshness records under the same byte budget. Missing bodies share a React Query
request; directory queries cancel superseded pulls before accepting pushes. Default SDK clients
keep expanded entries and full updates. Only callers that own materialization opt into wire snapshots.
Keep the full encoding for older clients; compact-snapshot support alone does not imply reference support.

Settings refresh invalidates requested providers across known targets and refreshes them in their
actual execution context, so every connected client receives the refreshed view. Discovery shares
work by provider key and admits at most four concurrent catalogue probes per configured provider, so a stalled provider does not block discovery for others. Configuration replacement invalidates
only changed providers; unchanged entries, clients, and discovery in flight survive. Preparation
leaves installed reads untouched until commit. Plugin replacement uses registration runtime
identity, so unchanged registrations and builtins keep their results. Await the refresh or warmup
promise for completion: equal results, including equal discovery timestamps, emit no transition.

---

## Usage sources

See the [public usage source reference](../public-docs/plugins/reference.md#usage-sources) for the
contract, account and window identity, provider-derived period names, login fallback, and
read-only credential rules. Usage adapters own the interpretation of provider fields; the app
renders their names and resolves pins without provider-specific duration guesses.

Account sign-in uses a dedicated Codex app-server process with the configured provider environment. Never reuse an active agent transport: closing a sign-in panel must not stop an agent. The daemon owns pending device-code attempts so a browser disconnect or panel close does not abandon sign-in; explicit cancellation and expiry dispose only that dedicated process.

### Account evidence for schedules

Use `paseo schedule quota --provider <configured-account>` to inspect authenticated quota evidence. Add `--json` for the account identity, observation timestamp, reported windows and consumption meters. This command reads metadata and does not launch an agent or change schedule policy.

Clients use `provider.quota.get_observation.request` after checking `server_info.features.providerQuotaObservation`. Both request and response require `daemon.read`. A configured provider name alone is not authenticated account identity. Bind schedule policy to the returned account, and revalidate that binding at execution admission.

Window occupancy and token activity do not establish gross daily consumption in quota percentage points. Missing consumption meters remain unavailable. Inspection is evidence for configuration; a launch still requires fresh quota checks, execution authority and a governed dispatch permit.

### Signed-out accounts

The daemon holds an account once its provider refuses the sign-in, and releases it on evidence that the sign-in works again. An adapter reports a refused sign-in by failing the live turn with `code: "sign_in_required"`. Claude sets it from Claude Code's `authentication_failed` reply tag. Codex has no such tag, so its adapter matches Codex's own message for a rejected token refresh, and sets the code only while `auth.json` is still the file the turn started on. A refusal that arrives after a reconnect replaced that file describes a sign-in that is already gone, so it fails the turn without the code. Never set the code from a missing credential file, a transport failure or loosely matched wording, because the hold pauses every queue on the account and alerts every device.

Once an account has signed in again, a failed turn counts only when it is known to have started afterwards. A turn still dying on the old sign-in cannot hold the new one. Skipping a real failure this way costs one more failed turn, which then holds the account.

A usage source reports the same thing by returning `authRecovery` on a fresh read. Two consecutive fresh reads are needed, since one 401 can be a refresh in flight. A cached reading is never evidence in either direction: that covers a reading rebuilt from past limit messages and the last good reading a source repeats while it backs off from a rate limit (a detail id ending in `-rate-limited`). A read that was invalidated while it was in flight, as a reconnect does, is discarded before the registry sees it.

The hold lifts when the daemon's own sign-in flow connects the account, when a setup-token delivery stores a different token, when a turn that started after the hold completes, or when a fresh usage read works again after usage had gone dark. A ready provider snapshot does not lift it. Held accounts are saved in `signed-out-accounts.json` in the daemon home; the file names accounts and times and holds no credentials. Shutdown waits for the last write.

While an account is held, its usage reading is handed out with `signedOutSince` and `authRecovery`, and the cache is left alone. `signedOutSince` is the hold itself, and the app's notice reads only that. `authRecovery` alone also appears after a single refused usage read, before anything is held, so it offers Reconnect without claiming work has stopped.

What a hold stops, beyond queues and schedules:

- A new thread or worker started by an agent or Factory is refused with `signed-out`. A thread the owner starts is not. A schedule waits at the usage gate before it gets that far.
- A turn started by an agent or by the daemon (`origin: "agent"`: `send_agent_prompt`, restart recovery, blocked-work reviews, Factory runs) is refused before it reaches the provider. Factory treats the refusal as busy and comes back.
- A new message from another thread is refused with the reason, so its sender knows. One already accepted waits and is retried.
- A finish notification for a thread on the held account joins that thread's queue.

The owner's own sends and Send now always go through, and prompts already queued stay queued. One of those completing is how a wrongly held account gets out.

Each sign-out raises one alert. An alert raised during startup, before the notification sender exists, is kept and sent once the sender is ready.

### Governed native process custody

Governed session construction accepts a trusted process-custody binding. The
launcher supplies the complete process environment; provider and task environment
overlays do not enter that launch. Transport shutdown delegates to the captured
custody binding instead of killing its supervisor. A failed startup cannot clear
the account fence until retained cleanup succeeds.

The Linux implementation requires a trusted Python executable with subreaper,
pidfd signaling and wait support. Its packaged helper must remain outside worker
writes. Store its journal in an owner-only physical directory outside worker
access, on a filesystem that supports file and directory synchronization. A
filesystem that presents different ownership to the coordinator and its clean
child environment fails this requirement. Do not relax ownership checks to make
such a mount work.

Persist the launch directory and full execution/attempt identity before starting
work. Missing, invalid or mismatched settlement receipts require recovery and
must not release execution capacity. Supervisor death can leave descendants;
absence of a live supervisor is not settlement. Automatic takeover remains
unsupported without additional custody evidence.

Captured native worker launches require a named permission profile and disable
apps, plugins, browser/computer control, hooks and shell snapshots. Before thread
creation, effective configuration must show no MCP servers, shell environment
assignments, login/profile sourcing, live web search or notification commands.
Per-thread configuration cannot restore these tools or weaken launch controls.
The same checks run at each inference admission, including cached threads.

The accepted filesystem profile has no parent, one explicit workspace root equal
to the session cwd, root and temporary-directory denial, minimal system reads,
workspace writes, denied `.codex` access and read-only `.git` access. Workers
either disable networking or use the native managed proxy with an empty
destination allowlist, no socket grants and no upstream proxy or credential
broker. The latter preserves Node subprocess IPC within the native tool network
namespace. Additional grants are rejected. Native thread start and
resume must report that same single runtime workspace root.
The workspace and its precreated `.codex` directory must resolve to their exact
physical paths. Missing targets, files and symlinked paths fail before thread
creation; the provider does not repair them.

These checks do not establish the complete worker boundary. The trusted
coordinator must still materialize the protected `.codex` directory before
launch and keep native configuration and its parents outside
worker writes. A linked worktree's external Git metadata is not granted by this
profile; Git inspection and publication need a verified preparation layout and
trusted custody. Bind authentication and project configuration for the attempt,
then attach quota supervision before inference. The production schedule backend
is not connected by this component alone.

### Trusted governed schedule runtime

The supervised daemon worker can load one installed `.mjs` module from
`PASEO_GOVERNED_RUNTIME_MODULE` at startup. The module exports
`createGovernedScheduleRuntime`. This is trusted daemon code with daemon
authority, not a sandboxed plugin. Keep the complete installation, dependencies,
configuration and parent directories outside worker writes. The loader checks
the entry file's physical path, ownership and write permissions; it does not
authenticate a package or its imports. An invalid configured module fails startup.
There is no hot reload or schedule/RPC field for selecting the module.

The factory receives the durable quota store, raw metadata reader and a narrow
governed-client capture operation. It supplies preflight observations with the
captured authentication binding and persisted hourly estimate, plus the existing
schedule preparation/reconciliation/execution contract. Initialize without
starting workers. Constructor failure must retain or settle anything it acquired.
Provider replacement, disable/re-enable and daemon shutdown invalidate captured
clients. Registry generation is not an authentication generation; the runtime
must bind and verify account credentials separately.

Runtime `stop()` must revoke authority synchronously before awaiting settlement.
Rejection preserves the recovery condition while independent daemon cleanup
continues. The daemon worker's forced-exit deadline is not settlement evidence.
Without a configured runtime, protected schedules continue to hold without
falling back to ordinary agent execution. Loading a runtime does not establish
claim authority, worker isolation, review or publication acceptance.

---

## ACP Provider Checklist

### 1. Create the provider class

Create `packages/server/src/server/agent/providers/{name}-agent.ts`.

Define capabilities, modes, and a thin subclass of `ACPAgentClient`:

```ts
import type { Logger } from "pino";
import type { AgentCapabilityFlags, AgentMode } from "../agent-sdk-types.js";
import type { ProviderRuntimeSettings } from "../provider-launch-config.js";
import { ACPAgentClient } from "./acp-agent.js";

const MY_PROVIDER_CAPABILITIES: AgentCapabilityFlags = {
  supportsStreaming: true,
  supportsSessionPersistence: true,
  supportsDynamicModes: true,
  supportsMcpServers: true,
  supportsReasoningStream: true,
  supportsToolInvocations: true,
};

const MY_PROVIDER_MODES: AgentMode[] = [
  {
    id: "default",
    label: "Default",
    description: "Standard agent mode",
  },
  // Add more modes as needed
];

type MyProviderClientOptions = {
  logger: Logger;
  runtimeSettings?: ProviderRuntimeSettings;
};

export class MyProviderACPAgentClient extends ACPAgentClient {
  constructor(options: MyProviderClientOptions) {
    super({
      provider: "my-provider", // Must match the ID used everywhere else
      logger: options.logger,
      runtimeSettings: options.runtimeSettings,
      defaultCommand: ["my-agent-binary", "--acp"], // CLI command to spawn
      defaultModes: MY_PROVIDER_MODES,
      capabilities: MY_PROVIDER_CAPABILITIES,
    });
  }

  // Override isAvailable() if the provider needs specific auth/env vars
  override async isAvailable(): Promise<boolean> {
    if (!(await super.isAvailable())) {
      return false; // Binary not found
    }
    return Boolean(process.env["MY_PROVIDER_API_KEY"]);
  }
}
```

The `super.isAvailable()` call checks that the binary from `defaultCommand` is on `$PATH`. Override only to add credential checks on top.

For reference, here is how Copilot does it -- no auth override needed because the CLI handles auth itself:

```ts
export class CopilotACPAgentClient extends ACPAgentClient {
  constructor(options: CopilotACPAgentClientOptions) {
    super({
      provider: "copilot",
      logger: options.logger,
      runtimeSettings: options.runtimeSettings,
      defaultCommand: ["copilot", "--acp"],
      defaultModes: COPILOT_MODES,
      capabilities: COPILOT_CAPABILITIES,
    });
  }

  override async isAvailable(): Promise<boolean> {
    return super.isAvailable();
  }
}
```

### 2. Add to the provider manifest

In `packages/protocol/src/provider-manifest.ts`, add mode definitions with UI metadata (icons, color tiers) and a provider definition entry.

First, define the modes with visual metadata:

```ts
const MY_PROVIDER_MODES: AgentProviderModeDefinition[] = [
  {
    id: "default",
    label: "Default",
    description: "Standard agent mode",
    icon: "ShieldCheck",
    colorTier: "safe",
  },
  {
    id: "autonomous",
    label: "Autonomous",
    description: "Runs without prompting",
    icon: "ShieldOff",
    colorTier: "dangerous",
  },
];
```

Available `colorTier` values: `"safe"`, `"moderate"`, `"dangerous"`, `"planning"`.
Available `icon` values: `"ShieldCheck"`, `"ShieldAlert"`, `"ShieldOff"`.

Then add to the `AGENT_PROVIDER_DEFINITIONS` array:

```ts
export const AGENT_PROVIDER_DEFINITIONS: AgentProviderDefinition[] = [
  // ... existing providers ...
  {
    id: "my-provider",
    label: "My Provider",
    description: "Short description of the provider",
    defaultModeId: "default",
    modes: MY_PROVIDER_MODES,
    // Optional: enable voice
    voice: {
      enabled: true,
      defaultModeId: "default",
      defaultModel: "some-model",
    },
  },
];
```

### 3. Add the factory to the provider registry

In `packages/server/src/server/agent/provider-registry.ts`, import your class and add a factory entry to `PROVIDER_CLIENT_FACTORIES`:

```ts
import { MyProviderACPAgentClient } from "./providers/my-provider-agent.js";

const PROVIDER_CLIENT_FACTORIES: Record<string, ProviderClientFactory> = {
  // ... existing factories ...
  "my-provider": (logger, runtimeSettings) =>
    new MyProviderACPAgentClient({
      logger,
      runtimeSettings,
    }),
};
```

The factory is invoked with `(logger, runtimeSettings, options)`; `options.workspaceGitService` is also available if you need it (see the `codex` factory for an example). The registry already passes the per-provider runtime settings slice through, so you don't index into the map yourself.

### 4. Add a provider icon (app)

Create `packages/app/src/components/icons/my-provider-icon.tsx` following the pattern from existing icons (e.g., `claude-icon.tsx`):

```tsx
import Svg, { Path } from "react-native-svg";

interface MyProviderIconProps {
  size?: number;
  color?: string;
}

export function MyProviderIcon({ size = 16, color = "currentColor" }: MyProviderIconProps) {
  return (
    <Svg width={size} height={size} viewBox="0 0 24 24" fill={color}>
      <Path d="..." />
    </Svg>
  );
}
```

Then register it in `packages/app/src/components/provider-icons.ts` by adding an entry to the existing `PROVIDER_ICONS` map (which already covers the built-in providers):

```ts
import { MyProviderIcon } from "@/components/icons/my-provider-icon";

const PROVIDER_ICONS: Record<string, typeof Bot> = {
  // ... existing entries ...
  "my-provider": MyProviderIcon as unknown as typeof Bot,
};
```

If no icon is registered, `getProviderIcon()` falls back to a generic `Bot` icon from lucide.

### 5. Add E2E test config

In `packages/server/src/server/daemon-e2e/agent-configs.ts`, add your provider:

```ts
export const agentConfigs = {
  // ... existing configs ...
  "my-provider": {
    provider: "my-provider",
    model: "default-model-id",
    modes: {
      full: "autonomous", // Mode with no permission prompts
      ask: "default", // Mode that requires permission approval
    },
  },
} as const satisfies Record<string, AgentTestConfig>;
```

Add an availability check in `isProviderAvailable()`. Note `isCommandAvailable` is async, so all branches `await` it:

```ts
case "my-provider":
  return (
    (await isCommandAvailable("my-agent-binary")) &&
    Boolean(process.env.MY_PROVIDER_API_KEY)
  );
```

Add to the `allProviders` array (current built-ins are `claude`, `codex`, `copilot`, `opencode`, `pi`, `omp`):

```ts
export const allProviders: AgentProvider[] = [
  "claude",
  "codex",
  "copilot",
  "opencode",
  "pi",
  "my-provider",
];
```

### 6. Run typecheck

```bash
npm run typecheck
```

This is required after every change per project rules.

---

## Direct Provider Checklist

If your agent does not speak ACP, implement the interfaces from `agent-sdk-types.ts` directly.

### Interfaces to implement

The interfaces below are abridged signatures — read `agent-sdk-types.ts` for the full source of truth (option bag types, generics, etc.).

**`AgentClient`** -- factory for sessions and model/mode listing:

```ts
interface AgentClient {
  readonly provider: AgentProvider;
  readonly capabilities: AgentCapabilityFlags;
  createSession(
    config: AgentSessionConfig,
    launchContext?: AgentLaunchContext,
    options?: AgentCreateSessionOptions,
  ): Promise<AgentSession>;
  resumeSession(
    handle: AgentPersistenceHandle,
    overrides?: Partial<AgentSessionConfig>,
    launchContext?: AgentLaunchContext,
  ): Promise<AgentSession>;
  fetchCatalog(options: FetchCatalogOptions): Promise<ProviderCatalog>;
  isAvailable(): Promise<boolean>;
  // Optional:
  listImportableSessions(
    options?: ListImportableSessionsOptions,
  ): Promise<ImportableProviderSession[]>;
  importSession(
    input: ImportProviderSessionInput,
    context: ImportProviderSessionContext,
  ): Promise<ImportedProviderSession>;
  getDiagnostic?(): Promise<{ diagnostic: string }>;
}
```

**`AgentSession`** -- a running agent conversation:

```ts
interface AgentSession {
  readonly provider: AgentProvider;
  readonly id: string | null;
  readonly capabilities: AgentCapabilityFlags;
  readonly features?: AgentFeature[];
  run(prompt: AgentPromptInput, options?: AgentRunOptions): Promise<AgentRunResult>;
  startTurn(prompt: AgentPromptInput, options?: AgentRunOptions): Promise<{ turnId: string }>;
  steerActiveTurn?(prompt: AgentPromptInput, options: SteerActiveTurnOptions): Promise<SteerResult>;
  subscribe(callback: (event: AgentStreamEvent) => void): () => void;
  streamHistory(): AsyncGenerator<AgentStreamEvent>;
  getRuntimeInfo(): Promise<AgentRuntimeInfo>;
  getAvailableModes(): Promise<AgentMode[]>;
  getCurrentMode(): Promise<string | null>;
  setMode(modeId: string): Promise<void | AgentProviderNotice>;
  getPendingPermissions(): AgentPermissionRequest[];
  respondToPermission(
    requestId: string,
    response: AgentPermissionResponse,
  ): Promise<AgentPermissionResult | void>;
  describePersistence(): AgentPersistenceHandle | null;
  interrupt(): Promise<void>;
  close(): Promise<void>;
  // Optional:
  listCommands?(): Promise<AgentSlashCommand[]>;
  setModel?(modelId: string | null): Promise<void>;
  setThinkingOption?(thinkingOptionId: string | null): Promise<void | AgentProviderNotice>;
  setFeature?(featureId: string, value: unknown): Promise<void>;
  tryHandleOutOfBand?(prompt: AgentPromptInput): {
    run(ctx: { emit: (event: AgentStreamEvent) => void }): Promise<void>;
  } | null;
}
```

`describePersistence()` returns a handle only once a new provider process could resume it. Reload, idle runtime collection and daemon restart resume whatever handle the agent stored; a stored agent without one starts a new session instead. When there is no handle, `AgentManager` stores `getRuntimeInfo().sessionId` as one, so that ID follows the same rule. Codex, for example, starts a thread when the agent is created but writes its rollout only at its first turn, and `thread/resume` fails for it until then, so its adapter reports neither ID before Codex announces that turn.

`setMode` and `setThinkingOption` may return an `AgentProviderNotice` when the provider knows the change needs user-facing context. For example, providers that stage changes until the next turn should return an `info` notice while a turn is already running. The app renders the notice generically as a toast; provider-specific lifecycle behavior stays in the provider implementation.

### Steps

1. Create `packages/server/src/server/agent/providers/{name}-agent.ts` implementing both interfaces
2. Add to the provider manifest (same as ACP step 2 above)
3. Add factory to the registry (same as ACP step 3 above)
4. Add icon (same as ACP step 4 above)
5. Add E2E config (same as ACP step 5 above)
6. Run typecheck

---

## Testing

### Manual testing with the CLI

Start the daemon if not already running, then:

```bash
# Launch an agent with your provider
paseo run --provider my-provider

# Launch with a specific model and mode
paseo run --provider my-provider --model some-model --mode default

# List running agents
paseo ls -a -g

# Check if the provider reports models
paseo models --provider my-provider
```

### E2E test patterns

The E2E configs in `agent-configs.ts` expose two helpers:

- `getFullAccessConfig(provider)` -- returns config for a session with no permission prompts
- `getAskModeConfig(provider)` -- returns config for a session that triggers permission requests

Tests use `isProviderAvailable(provider)` to skip when the binary or credentials are missing, so CI will not fail for providers that are not installed.

---

## Gotchas

**Mode IDs can be URIs.** ACP providers like Copilot use full URIs as mode IDs (e.g., `"https://agentclientprotocol.com/protocol/session-modes#agent"`). Never assume mode IDs are simple strings. The manifest `defaultModeId` must match exactly.

**Models and modes are discovered dynamically.** ACP providers report available models and modes at runtime via the protocol. The static definitions in `provider-manifest.ts` are used for UI scaffolding (icons, color tiers) but the runtime values from the agent process are the source of truth.

**`AgentProvider` is always `string`.** The type alias is `type AgentProvider = string`. Provider IDs are validated against the manifest at runtime, not at the type level.

**Auth patterns vary.** Some providers need API keys in env vars (`ANTHROPIC_API_KEY`, `OPENAI_API_KEY`), some use OAuth tokens (`CLAUDE_CODE_OAUTH_TOKEN`), some use auth files (`~/.codex/auth.json`), and some handle auth entirely in their CLI binary (Copilot). Your `isAvailable()` method should check whatever is needed.

**The manifest mode list and the agent class mode list are separate.** The manifest in `provider-manifest.ts` includes UI metadata (`icon`, `colorTier`). The agent class defines modes without UI metadata (just `id`, `label`, `description`). Keep them in sync.

**`defaultCommand` is a tuple.** The first element is the binary name, the rest are default arguments. The base class uses this to find the executable and spawn the process.

**Runtime settings can override the command.** Users can configure custom binary paths or environment variables per provider via `ProviderRuntimeSettings`. Your factory in the registry should pass `runtimeSettings?.["your-provider"]` through to the constructor.

**Session-scoped cancellation needs a stop boundary inside the provider.** Some agents cancel the whole session rather than one turn — OpenCode's `session.abort` is the example. A cancel that is still in flight when the next run starts will kill that replacement run, which is what makes "stop, then immediately prompt again" (`replaceRunning`, `notifyOnFinish` wakes, schedules) flaky. Own this in the provider session, not in `AgentManager`:

- Model the stop as an explicit `stopping` turn-state variant carrying the canceled run's terminal and the cancellation the caller is still owed. Pressing Stop again retries the stop already in progress rather than opening a second one; never fire a detached retry, it will outlive its boundary.
- **Scope the cancel settlement the way the provider scopes the cancel.** If cancellation is session-scoped, so is its settlement: track it on the session, accumulating every request issued, and let it outlive the stop that issued it. A request still in flight lands on the runner whenever the server gets to it — however many stops have come and gone since. Scoping it to the current stop looks right and quietly drops older requests from the gate. Only the newest may hold the gate closed, since recovering from a failed cancel is what pressing Stop again is for.
- Gate the operations **the daemon issues** (prompt, slash command, summarize) on both the terminal and cancel settlement. Permission and question responses are not runner operations and must stay outside the gate, or an auto-approve deadlocks the stop. Runs the _provider_ starts on its own — plugin or autonomous wakes — are observed, not gated: the daemon does not choose when they begin, and holding their events back does not protect them from a cancel already in flight, it only hides a run that may already be dead.
- Fail closed: if the cancel never succeeded you never proved the run stopped, so refuse new runs until the next Stop issues a fresh cancel. `AgentManager` already turns a rejected `interrupt()` into a refused cancel.
- Suppress the canceled run's residue only until its authoritative terminal. Anything the provider publishes after that terminal is a new run by construction and must take the normal live path — buffering it and replaying it later is how autonomous/plugin wakes get lost.
