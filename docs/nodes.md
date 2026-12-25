# Vorteo Nodes (`vorteo-node`)

Vorteo Nodes decouple permanent conversational state from compute capacity. One Vorteo **Home Host** owns all conversations, journals, checklists, previews, artifacts, and LLM provider credentials. Any number of macOS or Linux machines run an unprivileged, zero-dependency Go daemon (`vorteo-node`, compatibility alias `vorteo-node`) that exposes audited command execution, scoped filesystem operations, resumable multi-gigabyte file transfers, and live resource telemetry over pinned TLS 1.3 mutual TLS.

Each Node runs strictly unprivileged inside a single OS user account (zero root, zero `setuid`, zero privilege-dropping helpers). On shared multi-user machines, each person runs their own `vorteo-node` inside their own OS user account and optionally enables `--governor steward` so a host-level resource governor coordinates cross-user RAM, disk quotas, and AI headroom.

---

## 1. System Architecture

```mermaid
flowchart LR
  subgraph Home["Vorteo Home Host"]
    Clients["Clients (Web / Desktop / CLI)\nSettings -> System -> Nodes\nStage 1 Nodes Picker | vorteo node"]
    Control["Host Control Plane\nWebSocket RPC (nodes.*)\nDefault-Deny Agent Tools\nExecutionNodeRegistry + mTLS Client\nAudit Witness + dir_fd Transfer"]
    Clients --> Control
  end

  subgraph OtherHosts["Additional Linked Hosts (Optional)"]
    Host2["Additional Home Host\n(for example, laptop + desktop\nlinking the same user account)"]
  end

  subgraph Node["Each Node Machine (vorteo-node, unprivileged OS user)\nEvery linked machine or user account runs this identical daemon"]
    API["Pinned TLS 1.3 mTLS Server\n+ Outbound Reverse-Dial Tunnel"]
    Sched["Priority Scheduler & Storage Guard\n4-Rung Ladder + Disk Safety Floor\nOptional HostGovernor (--governor steward)"]
    Hook["Local pressure.sock (0600)\nExternal inference reservation"]
    ExecFS["Execution Profile & Isolation\nfull-user | scoped-user (os.OpenRoot)\nResumable 4 MiB Chunked Transfer"]
    Audit["ECDSA P-256 Hash-Chain Audit\n+ Live Host Witnessing"]
    Upd["Ed25519 Self-Updater\n60s Health-Checked Rollback"]

    API --> Sched
    Sched <--> Hook
    Sched --> ExecFS
    API --> ExecFS
    API --> Audit
    Sched --> Audit
    ExecFS --> Audit
  end

  Control <== "Pinned TLS 1.3 mTLS (Wire v1)\nTailscale / LAN / Reverse-Dial" ==> API
  Host2 <== "Pinned TLS 1.3 mTLS (Wire v1)\nPinned Peer Grant" ==> API
```

### Core Design Principles

1. **Permanent Home, Stateless Nodes:** LLM credentials, provider CLIs (Claude Code, Codex, Antigravity, Pi), and permanent thread history live only on the Home Host. Remote Nodes never need desktop AI tooling installed.
2. **Zero-Dependency Go Binary:** `tools/vorteo-node` builds solely on the Go 1.24 standard library (`go.mod` has zero third-party dependencies) for `darwin/{arm64,amd64}` and `linux/{arm64,amd64}`. OS primitives sit behind `internal/sys` so Windows support can be added without rewriting the daemon core.
3. **Docker-Free Host Default:** Fresh Vorteo Host installations (`install.sh`) default to Host-only (`devContainer: false`) and scale out through standalone Nodes rather than requiring Docker.
4. **Zero-Root Local Policy Authority:** `vorteo-node` never runs as `root` and never drops privileges. Execution profile (`full-user` or `scoped-user`), allowed roots, storage guardrails, optional host governor (`none` or `steward`), and granted capabilities are enforced locally by the Node. On shared multi-user machines, run one unprivileged `vorteo-node` per OS user account.
5. **Independent Release Lifecycle:** Nodes negotiate `wireVersion` (`1`) independently of primary Vorteo releases, ship under non-`v*` `node-*` tags with Ed25519-signed channel manifests, and self-update with automatic 60-second rollback.

### Standard Tech We Build On vs. What Is Unique in Vorteo

`vorteo-node` intentionally avoids reinventing networking, cryptography, or operating-system isolation. Everything underneath is standard infrastructure; the custom layer is the thin, auditable bridge that turns remote machines into safe, fair-share compute extensions of one Home Host.

| Layer                               | Standard Tech We Build On                                                                                                                                                             | What Is Unique in `vorteo-node`                                                                                                                                                                                                                                                                                                      |
| ----------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **Network & Transport**             | Tailscale WireGuard mesh or local LAN, TLS 1.3 mTLS, HTTP/2 + JSON, Go stdlib `net/http` (`go.mod` has zero external dependencies).                                                   | Dual-direction pinned mTLS: single-use `vnode1.` pairing tokens with atomic replay-nonce consumption, hot-reloaded `peers.json` revocation checked per request, and an outbound reverse-dial tunnel for firewalled machines.                                                                                                         |
| **Cryptography & Keys**             | Standard X.509 ECDSA P-256 certificates, SHA-256 digests, and Ed25519 signatures (same public-key foundations as SSH and TLS).                                                        | Exact SHA-256 DER fingerprint pinning with no CA chain or bearer passwords, plus a domain-separated canonical audit signature (`vorteo-node-audit-v1\x00` + raw UTF-8 record) verified live by a fingerprint-scoped Host witness.                                                                                                    |
| **OS Isolation & Files**            | Standard OS user accounts, file modes (`0600`), kernel descriptor calls (`openat`, `O_NOFOLLOW`, `linkat`), and Go 1.24 `os.OpenRoot`.                                                | Two unprivileged, locally locked execution profiles (`full-user` and `scoped-user` with `exec` closed at HTTP 403), paired with grant-bound Host `dir_fd` transfer confinement and Tier 1 storage guardrails (`--min-free-disk`, `--max-storage`, HTTP 507).                                                                         |
| **Scheduling & Process Control**    | POSIX process groups (`setpgid`), floor-only OS priority (`taskpolicy`/`nice`), native XNU/Linux PSI `vmPressure`, rusage/`/proc` telemetry, and optional host governors (`Steward`). | Intra-user priority queue (`urgent` > `normal` > `background` > `localRank` > FIFO), 4-rung pressure ladder (pausing only `restartable` jobs), decoupled `pressure.sock` (`0600`), and the zero-dependency `HostGovernor` adapter (`--governor steward`).                                                                            |
| **Service Supervision & Packaging** | Native OS service managers (`launchd` on macOS, `systemd` on Linux, `supervisord` in containers) and static Go binaries.                                                              | Unified animated Matrix CLI installer (`install-node.sh` / `vorteo-node install --demo`), independent `node-*` Ed25519-signed release channels (`--latest=false`), and an atomic symlink self-updater with 60-second health-checked rollback.                                                                                        |
| **Agent Architecture**              | Standard MCP/JSON tool calling and WebSocket RPCs.                                                                                                                                    | Permanent Home Host ("brain") vs. stateless multi-machine Nodes: zero LLM credentials or desktop coding CLIs on remote boxes, server fail-closed per-thread Node attachment (app picker pre-checks registered Nodes visibly for owner-started threads), fingerprint-pinned attachments, and parent-to-child attachment intersection. |

### Package & Module Map

| Layer                             | Location                                                                           | Responsibility                                                                                                                                                                                                                                         |
| --------------------------------- | ---------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **Node CLI & Installer UX**       | `tools/vorteo-node/cmd/vorteo-node/`, `internal/cli/`, `internal/banner/`          | Subcommands (`install`, `upgrade`, `repair`, `uninstall`, `init`, `link`, `unlink`, `peers`, `serve`, `status`, `doctor`, `service`, `audit`, `manifest`, `update`, `version`) and animated Matrix collider banner (`cmd/vorteo-worker/` compat alias) |
| **Wire Types & Pairing Tokens**   | `tools/vorteo-node/internal/protocol/`                                             | Wire v1 structs, `vnode1.` pairing token encode/decode, capability & priority constants                                                                                                                                                                |
| **Identity & Pinned mTLS**        | `tools/vorteo-node/internal/identity/`                                             | ECDSA P-256 keypair (`0600`), `ServerTLSConfig` / `ClientTLSConfig`, `peers.json` hot-reload, nonce replay protection                                                                                                                                  |
| **Execution Profiles**            | `tools/vorteo-node/internal/profile/`                                              | Unprivileged local policy enforcement for `full-user` and `scoped-user`, macOS TCC checks                                                                                                                                                              |
| **Scheduler, Storage & Governor** | `tools/vorteo-node/internal/sched/`, `internal/governor/`                          | Priority queue, memory admission, 4-rung floor-only ladder, Tier 1 storage guardrails, `pressure.sock`, optional `HostGovernor` (`--governor steward`)                                                                                                 |
| **Scoped FS & Transfers**         | `tools/vorteo-node/internal/fsops/`, `internal/transfer/`                          | Go 1.24 `os.OpenRoot` jails and 4 MiB resumable SHA-256 chunked transfers                                                                                                                                                                              |
| **Tamper-Evident Audit**          | `tools/vorteo-node/internal/audit/`                                                | Monotonic ECDSA P-256 hash-chained `events.jsonl`, canonical UTF-8 wire serialization, live peer witness forwarding                                                                                                                                    |
| **HTTP Server & Reverse Dial**    | `tools/vorteo-node/internal/daemon/`                                               | Inbound TLS 1.3 HTTP/2 server, self-cert-only `/v1/health`, outbound reverse-dial tunnel loop                                                                                                                                                          |
| **OS Primitives**                 | `tools/vorteo-node/internal/sys/`                                                  | `darwin` & `linux` telemetry, process groups (`setpgid`), `SIGSTOP`/`SIGCONT`, rusage/`/proc`, `launchd`/`systemd` units                                                                                                                               |
| **Self-Updater**                  | `tools/vorteo-node/internal/updater/`                                              | Ed25519 manifest signing/verification, channel downgrade guard, atomic symlink swap, 60s rollback                                                                                                                                                      |
| **Host Protocol Schemas**         | `packages/protocol/src/nodes.ts`                                                   | Zod schemas for `nodes.*` WebSocket RPCs, telemetry, and audit entries                                                                                                                                                                                 |
| **Host Registry, Client & Tools** | `packages/server/src/server/nodes/`                                                | Host identity, `PinnedNodeAgent`, `ExecutionNodeRegistry`, fingerprint-scoped `NodeAuditWitness`, `root-transfer-fs.ts`, 4 agent tools                                                                                                                 |
| **Host CLI**                      | `packages/cli/src/commands/node/index.ts`                                          | `vorteo node` (compat alias `vorteo worker`) management subcommands                                                                                                                                                                                    |
| **App UI**                        | `packages/app/src/screens/settings/`, `packages/app/src/task-environments/`        | Settings -> System -> **Nodes** and Stage 1 multi-select **Nodes** picker                                                                                                                                                                              |
| **Bootstrap & Release CI**        | `scripts/vorteo-node/install-node.sh`, `.github/workflows/vorteo-node-release.yml` | Unified checksummed installer (`install-worker.sh` compat alias) and independent `node-*` build/sign pipeline (`--latest=false`)                                                                                                                       |

---

## 2. Trust Model, Pairing and Transport (Wire v1)

### Mutual TLS 1.3 Pinning

Both the Vorteo Host and each Node generate an independent self-signed ECDSA P-256 certificate (`SAN = DNS:vorteo-node`, validity 5 years, private key mode `0600`). Trust never relies on public certificate authorities or bearer passwords:

- **Node `ServerTLSConfig` (`internal/identity/identity.go`):** Enforces `MinVersion: tls.VersionTLS13`, `ClientAuth: tls.RequireAnyClientCert`, `NextProtos: ["h2", "http/1.1"]`, certificate validity window (`NotBefore`/`NotAfter`), and exact SHA-256 DER fingerprint matching against active (non-revoked) entries in `peers.json`, or the Node's own certificate fingerprint `s.FP` strictly for local `GET /v1/health` probes.
- **Host `PinnedNodeAgent` (`packages/server/src/server/nodes/client.ts`):** Presents the Host's client certificate and verifies the Node's exact pinned SHA-256 DER certificate fingerprint before transmitting any HTTP request body.
- **Dual-Direction Transport:**
  - **Inbound mTLS (default):** The Host dials the Node's Tailscale IP/MagicDNS or LAN endpoint (default `:9443`).
  - **Outbound Reverse-Dial Tunnel (`internal/daemon/reverse.go`):** When a Node sits behind NAT or a restrictive firewall (`direction: "outbound"` or `"both"`), it initiates a pinned TLS 1.3 connection outbound to the Host. Peer revocation in `peers.json` is re-checked on every HTTP request even over an existing tunnel.

### Pairing Flow & Replay Protection

```mermaid
sequenceDiagram
  participant Owner
  participant Host as Vorteo Home Host
  participant Node as Node Machine (vorteo-node)

  Owner->>Host: Click "Add node" or run `vorteo node pair`
  Host->>Host: Generate single-use nonce + TTL (1-120 min)
  Host-->>Owner: `vnode1.<base64url>` pairing token (contains hostId, hostCertPem, hostFingerprint, nonce, expiresAt)

  Owner->>Node: `vorteo-node link vnode1.<token> [--roots ... --max-storage ...]`
  Node->>Node: Decode & validate TTL + SHA-256 fingerprint
  Node->>Node: Validate grant against local profile (`profile.Resolve`)
  Node->>Node: Consume nonce atomically in `consumed-nonces.json` (rejects replays)
  Node->>Node: Persist peer grant to `peers.json` (mode 0600, hot-reloaded)
  Node-->>Owner: JSON `{ nodeId, nodeFingerprint, nodeCertPem }`

  Owner->>Host: Paste Node JSON + endpoint into Settings (or `vorteo node register`)
  Host->>Node: Pinned TLS 1.3 mTLS `GET /v1/status`
  Node-->>Host: Live `NodeInfo` (telemetry, toolchains, fair-share, audit head)
  Host-->>Owner: Node appears ONLINE with verified audit badge
```

### Pairing Token Wire Format (`vnode1.`)

Serialized as `vnode1.` + unpadded base64url (`base64.RawURLEncoding`) of JSON:

```json
{
  "v": 1,
  "hostId": "srv_example_host",
  "hostLabel": "Home Host",
  "hostEndpoint": "home-host.tailnet.ts.net:6767",
  "hostFingerprint": "<64-char-lowercase-hex-sha256>",
  "hostCertPem": "-----BEGIN CERTIFICATE-----\n...\n-----END CERTIFICATE-----\n",
  "nonce": "<random-hex-nonce>",
  "expiresAt": 1797240000,
  "direction": "inbound"
}
```

### Revocation & Hot Reload

Running `vorteo-node unlink <hostId>` marks every peer entry matching `hostId` as `revoked: true` in `peers.json`. The running daemon tracks `peers.json` `(dev, ino, size, mtime)` and reloads automatically on the next request without restarting. Revoked peers immediately receive HTTP `403` and TLS handshake rejection.

---

## 3. Node Daemon HTTP/JSON API Specification (Wire v1)

All endpoints run over HTTPS (TLS 1.3 mTLS, HTTP/2 or HTTP/1.1) with `Content-Type: application/json` except binary transfer chunks (`application/octet-stream`). Error responses return `{"error": "<message>"}` with an appropriate HTTP status (`400`, `403`, `404`, `500`).

Every mutating request accepts an optional `attribution` object stored in the cryptographic audit log:

```json
{
  "hostId": "srv_example_host",
  "workspaceId": "ws_123",
  "agentId": "agt_456",
  "threadId": "agt_456",
  "requestId": "req_789"
}
```

### Endpoint Summary

| Method & Path                     | Auth                     | Required Capability      | Request Limit | Purpose                                                               |
| --------------------------------- | ------------------------ | ------------------------ | ------------- | --------------------------------------------------------------------- |
| `GET /v1/health`                  | Self-cert or active peer | None                     | -             | Live serving identity probe (`doctor --live`)                         |
| `GET /v1/status`                  | Active peer              | `telemetry`              | -             | Full telemetry, toolchains, fair-share view, audit head               |
| `POST /v1/exec/start`             | Active peer              | `exec`                   | 1 MiB         | Submit managed command/job (refused `403` under `scoped-user`)        |
| `POST /v1/exec/wait`              | Active peer              | `exec`                   | 64 KiB        | Long-poll job progress (`<=50s`) + incremental logs                   |
| `GET /v1/exec/list`               | Active peer              | `exec`                   | -             | List calling tenant's queued/running/recent jobs                      |
| `POST /v1/exec/cancel`            | Active peer              | `exec`                   | 8 KiB         | Cancel queued job or signal process group (`-pgid`)                   |
| `POST /v1/fs`                     | Active peer              | `fs:read` or `fs:write`  | 8 MiB         | Scoped filesystem operations (9 actions)                              |
| `POST /v1/transfer/init`          | Active peer              | `transfer`               | 64 KiB        | Start or resume a push/pull transfer (up to 256 GiB)                  |
| `PUT /v1/transfer/{id}/chunk`     | Active peer              | `transfer`               | Chunk cap     | Upload a byte range at `?offset=<bytes>`                              |
| `POST /v1/transfer/{id}/complete` | Active peer              | `transfer`               | -             | Verify byte count + SHA-256 and atomically commit push                |
| `GET /v1/transfer/{id}/status`    | Active peer              | `transfer`               | -             | Query transfer progress, state, and digest                            |
| `GET /v1/transfer/{id}/chunk`     | Active peer              | `transfer`               | -             | Download a byte range (`?offset=<n>&length=<n>`)                      |
| `GET /v1/audit/events`            | Active peer              | Any active peer          | -             | Paginated pull (`?after=<seq>&limit=<n>`) of signed audit receipts    |
| `POST /v1/drain`                  | Active peer              | `drain`                  | 4 KiB         | Enable/disable draining mode (`{"draining": true \| false}`)          |
| `POST /v1/update`                 | Active peer              | `self_update` or `drain` | 64 KiB        | Trigger Ed25519-signed drain-safe self-update with 60-second rollback |

---

### `GET /v1/health`

Authenticates either an active linked peer **or** the Node's own `node.crt` (`fp == store.FP`). The Node's self-certificate is rejected with HTTP `403` on every other route.

**Response (`200 OK`):**

```json
{
  "ok": true,
  "nodeId": "node_a1b2c3d4e5f60718",
  "name": "compute-node",
  "version": "0.1.0-beta.1",
  "wireVersion": 1,
  "profile": "full-user",
  "fingerprint": "<64-hex-sha256>",
  "listenAddr": "<node-tailscale-ip>:9443",
  "allowedRoots": ["/Users/example/work"],
  "pid": 41203
}
```

### `GET /v1/status`

Returns live `NodeInfo` for placement decisions and UI telemetry.

**Response (`200 OK`):**

```json
{
  "nodeId": "node_a1b2c3d4e5f60718",
  "name": "compute-node",
  "version": "0.1.0-beta.1",
  "channel": "beta",
  "wireVersion": 1,
  "fingerprint": "<64-hex-sha256>",
  "profile": "full-user",
  "auditMode": "buffered",
  "os": "darwin",
  "arch": "arm64",
  "hostname": "node-01.local",
  "capabilities": ["exec", "fs:read", "fs:write", "transfer", "telemetry"],
  "allowedRoots": [],
  "defaultRoot": "/Users/example",
  "telemetry": {
    "cpuCores": 24,
    "load1": 1.42,
    "load5": 1.18,
    "totalMemoryMiB": 131072,
    "freeMemoryMiB": 94210,
    "reservedMemoryMiB": 16384,
    "availableMemoryMiB": 114688,
    "diskFreeBytes": 812345678901,
    "gpuDescription": "Apple M2 Ultra",
    "pressure": "green",
    "ladderRung": 0,
    "activeJobs": 0,
    "queuedJobs": 0
  },
  "toolchains": {
    "ffmpeg": "ffmpeg version 8.0",
    "git": "git version 2.50.0",
    "go": "go version go1.24.0 darwin/arm64",
    "node": "v24.0.0"
  },
  "fairShare": {
    "tenant": "alice",
    "shareFraction": 0.5,
    "decayedUsage": 12.4,
    "activeJobs": 0,
    "queuedJobs": 0,
    "borrowedJobs": 0,
    "pausedJobs": 0
  },
  "auditHeadSeq": 42,
  "auditHeadId": "<64-hex-sha256>",
  "draining": false,
  "tailscaleKey": {
    "dnsName": "compute-node.tailnet.ts.net",
    "expiresAt": 0
  },
  "shellStart": {
    "shell": "zsh",
    "startMs": 1900,
    "bareMs": 10,
    "causes": ["~/.zshenv line 7 loads nvm"],
    "warning": "This account's zsh takes 1.9 seconds to open. ...",
    "measuredAt": 1797238000
  },
  "observedAt": 1797239000
}
```

#### Shell start check

Agent programs open the account's own shell for every command. A start-up file that loads a version manager can add seconds to each one and keep whole cores busy. A `full-user` Node times its shell at install, when the daemon starts and every six hours; `vorteo-node doctor` times it on request. The Host does the same when its daemon starts and reports it as `hostTelemetry.shellStart`.

- `startMs` is the quickest of three starts of `<shell> -l -c "exit 0"`. `bareMs` is the same shell without start-up files, for zsh, bash and fish.
- `warning` appears when the start-up files add 500 ms or more, or the shell does not open within 15 seconds. That start is then ended with everything it launched. The warning never fails an install.
- `causes` names up to three likely lines by file, line number and tool. It never contains the line itself, because a start-up file can hold secrets. The list matches known tools and is a hint, not a profile.
- A slow shell is timed again after five minutes, so the warning clears soon after the file is fixed.
- Node jobs run under `/bin/sh -c`, which skips these files. A job that starts an agent program or a login shell still pays for them.

Settings shows the time under each Node and for the Host. A slow one also appears under System needs attention.

### `POST /v1/exec/start`, `POST /v1/exec/wait`, `GET /v1/exec/list`, `POST /v1/exec/cancel`

**`POST /v1/exec/start` Request:**

```json
{
  "attribution": { "hostId": "srv_home", "workspaceId": "ws_1", "agentId": "agt_1" },
  "idempotencyKey": "render-shot-04-pass-1",
  "title": "Render shot 4",
  "command": "ffmpeg -y -i input.mov -c:v h264_videotoolbox output.mp4",
  "argv": [],
  "cwd": "/Users/example/work/cinema",
  "env": { "FFMPEG_THREADS": "8" },
  "memoryMiB": 4096,
  "cpuCores": 8,
  "priority": "urgent",
  "localRank": 0,
  "restartable": false,
  "timeoutSec": 1800
}
```

- Provide either `command` (shell execution) or `argv` (direct `exec`, no shell).
- `idempotencyKey` deduplicates retries per tenant (even concurrent in-flight submissions).
- `title`: optional short name for the job, ideally under five words. The Node strips control characters, keeps at most 48 characters, returns it in job snapshots and shows it in the local monitors. The Host's `node_exec` tool asks agents to set it. Older Nodes ignore it.
- `priority`: `"urgent"` (`2x` DRF cost, max 1 active urgent job per tenant), `"normal"` (`1x`, default), or `"background"` (`0.5x`, yields first).
- `localRank`: integer reordering only within the calling tenant's own queue (lower runs first).
- Under `scoped-user`, `/v1/exec/start` always logs an audited `decision: "denied"` event and returns HTTP `403`.
- Per-job log output is capped at `64 MiB` (`defaultMaxJobLogBytes`).

**`JobSnapshot` Response (`start`, `cancel`, items in `list`):**

```json
{
  "jobId": "job_9f8e7d6c5b4a3210",
  "idempotencyKey": "render-shot-04-pass-1",
  "tenant": "alice",
  "hostId": "srv_home",
  "cwd": "/Users/example/work/cinema",
  "state": "running",
  "priority": "urgent",
  "borrowed": false,
  "memoryMiB": 4096,
  "measuredRssMiB": 1240,
  "cpuTimeSec": 4.82,
  "exitCode": null,
  "createdAt": 1797239001,
  "startedAt": 1797239001,
  "logBytes": 8192
}
```

States: `"queued" | "running" | "paused" | "succeeded" | "failed" | "cancelled"`.

**`POST /v1/exec/wait` Request & Response:**

```json
// Request (timeoutSec clamped to <= 50s)
{ "jobId": "job_9f8e7d6c5b4a3210", "logOffset": 0, "maxBytes": 65536, "timeoutSec": 30 }

// Response
{
  "job": { "...": "JobSnapshot" },
  "logChunk": "frame=24 fps=24.0 ...",
  "nextLogOffset": 1024,
  "truncated": false
}
```

**`POST /v1/exec/cancel` Request:** `{"jobId": "job_9f8e7d6c5b4a3210"}`, removes from queue or sends `SIGTERM` → grace → `SIGKILL` to the full process group (`-pgid`).

### `POST /v1/fs`

Single scoped filesystem endpoint supporting 9 actions:

| Action   | Required Capability | Parameters                                             | Returns                                                 |
| -------- | ------------------- | ------------------------------------------------------ | ------------------------------------------------------- |
| `list`   | `fs:read`           | `path`, `maxEntries?`                                  | `entries: FSEntry[]`, `truncated`                       |
| `stat`   | `fs:read`           | `path`                                                 | `entry: FSEntry`                                        |
| `read`   | `fs:read`           | `path`, `startLine?`, `endLine?`, `offset?`, `length?` | `content`, `totalLines`, `bytes`, `sha256`, `truncated` |
| `write`  | `fs:write`          | `path`, `content`                                      | `bytes`, `sha256`                                       |
| `edit`   | `fs:write`          | `path`, `oldText`, `newText`, `replaceAll?`            | `bytes`, `sha256`                                       |
| `glob`   | `fs:read`           | `path`, `pattern`, `maxEntries?`                       | `entries: FSEntry[]`, `truncated`                       |
| `search` | `fs:read`           | `path`, `query`, `maxEntries?`                         | `matches: [{ path, line, text }]`, `truncated`          |
| `mkdir`  | `fs:write`          | `path`                                                 | `path`                                                  |
| `delete` | `fs:write`          | `path`                                                 | `path`                                                  |

Every write and delete checks audit persistence before mutation in `strict` mode and refuses symlinks and escaping paths via Go 1.24 `os.OpenRoot`.

### Resumable Transfers (`/v1/transfer/*`)

Designed for multi-gigabyte media masters and build outputs (`DefaultChunkBytes = 4 MiB`, `MaxTransferBytes = 256 GiB`). Staging directories are isolated per tenant and evicted on TTL expiry.

1. **Initialize or Resume:** `POST /v1/transfer/init`
   ```json
   {
     "attribution": { "hostId": "srv_home", "workspaceId": "ws_1" },
     "transferId": "optional-stable-resume-id",
     "direction": "push",
     "path": "/Users/example/work/master.mp4",
     "totalBytes": 1598798,
     "expectedSha256": "<64-hex-sha256>",
     "overwrite": false
   }
   ```
   Returns `TransferStatus` (`transferId`, `direction`, `path`, `totalBytes`, `receivedBytes`, `sha256`, `fileId`, `state`). Resuming with the same `transferId` returns the persisted `receivedBytes` offset so callers continue without re-uploading completed chunks.
2. **Push Chunks:** `PUT /v1/transfer/{id}/chunk?offset=<bytes>` with raw `application/octet-stream` body (chunk size capped).
3. **Commit Push:** `POST /v1/transfer/{id}/complete` verifies exact `receivedBytes == totalBytes`, verifies mandatory SHA-256 digest, writes the audit event before publication (fail-closed in `strict` mode), and atomically commits without replacing an existing destination when `overwrite: false`.
4. **Pull Chunks:** `GET /v1/transfer/{id}/chunk?offset=<bytes>&length=<bytes>` returns `application/octet-stream` bytes; `GET /v1/transfer/{id}/status` returns `TransferStatus` including `totalBytes` and `sha256`.

### Audit Feed & Drain (`/v1/audit/events`, `/v1/drain`)

- `GET /v1/audit/events?after=<seq>&limit=<count>`: Returns `{"headSeq": 42, "headId": "<hex>", "events": [Receipt, ...]}` for paginated catch-up by the Host witness.
- `POST /v1/drain`: Body `{"draining": true|false}`. When draining, `POST /v1/exec/start` refuses new admissions while active jobs run to completion.

---

## 4. Local Pressure and Reservation Hook (`pressure.sock`)

To coordinate compute jobs with co-located local LLM inference servers (such as `oMLX` on a shared machine) without coupling the two codebases, `vorteo-node` listens on a private local-only Unix domain socket (`<stateDir>/pressure.sock` by default, mode `0600`). On macOS, the path must remain under `104` bytes (`DarwinMaxUnixSocketPath`); pass `--pressure-socket /tmp/vorteo-pressure.sock` if your state directory path is long.

| Method & Path       | Body / Response                                                                                                           | Purpose                                                                                                                                                                                            |
| ------------------- | ------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `POST /v1/pressure` | `{"source":"omlx","level":"green"\|"degraded"\|"critical","reservedMemoryMiB":49152,"ttlSeconds":120}` -> `PressureState` | Reserve unified memory headroom and push latency pressure (`ttlSeconds` defaults to `120`, clamped `<= 600`). Expires automatically back to `green` / `0` if the inference server stops reporting. |
| `POST /v1/charge`   | `{"source":"omlx","tenant":"alice","dominantUnits":14.5,"gpuSec":14.5,"cpuSec":0.8,"memGiBSec":96.0}` -> `204 No Content` | Bill external inference consumption into the shared 24-hour half-life DRF ledger (each value bounded `<= 1e9`).                                                                                    |
| `GET /v1/status`    | `PressureState` JSON                                                                                                      | Inspect current pressure level, `ladderRung`, `reservedMemoryMiB`, `availableMemoryMiB`, `totalBuildMemoryMiB`, `activeJobs`, `queuedJobs`, and `draining`.                                        |

---

## 5. Priority Scheduler, Storage Guardrails, and Host Governor Integration

### Intra-User Priority Queue & Memory Admission

Within each unprivileged Node instance:

- Queued jobs run in priority order: `urgent` (max 1 active urgent job at a time) > `normal` > `background`, breaking ties by `localRank` (lower runs first) and FIFO submission timestamp.
- Every 5 seconds, the scheduler samples process-tree CPU/RSS (`rusage` on macOS, `/proc` on Linux), native OS `vmPressure` (macOS `kern.memorystatus_vm_pressure_level` / Linux `/proc/pressure/memory`), and any configured `HostGovernor`.
- Rolling queue visibility (`queuePosition`, `queuedAheadMemMiB`, `estimatedRemainingSec`, and 64-entry `queueStats` with 24h median/p90 runtimes) is reported on `GET /v1/status` and job snapshots.

```text
reservedOSMiB  = config.reservedOsMiB  (default: min(16384 MiB, totalMemoryMiB / 8))
buildPoolMem   = max(512 MiB, totalMemoryMiB - reservedOSMiB - extReservedMiB)
freeBuildMem   = max(0, buildPoolMem - sum(runningJobs.memoryMiB))
```

When `--governor steward` is enabled and `/Library/Steward/run/guard/host.json` is fresh (`<= 30s`), `buildPoolMem` uses Steward's live `ram_free_for_burst_gib` plus the Node's own active RSS so the Node never double-counts its own memory or starves co-located AI inference.

### Optional Host Governor (`internal/governor/`)

Shared multi-user machines can delegate cross-user isolation, disk quotas, and machine-wide RAM coordination to a host-level governor while keeping `vorteo-node` zero-dependency and unprivileged:

- **`--governor none` (default):** Standalone mode using local OS telemetry, `--min-free-disk`, and `pressure.sock`.
- **`--governor steward` (auto-detected by `vorteo-node install` when Steward is present):**
  1. Reads `/Library/Steward/run/guard/host.json` (`<1 ms`, zero SSH hops) for live machine-wide RAM headroom (`ram_free_for_burst_gib`), shared storage pool free bytes (`user_pool_free_gib`), `ai_active`, and `vm_pressure`.
  2. Automatically wraps heavy jobs (`memoryMiB >= 4096`) through `steward-run --mem <GB> [--rank <N>] [--est-min <M>] -- <cmd>`, placing long builds/renders in Steward's fair RAM queue and `ProtectedClaimPIDs` OOM-trim shield.
  3. Degrades cleanly to local telemetry if `host.json` is missing or stale (`> 30s`).

### Tier 1 Storage Guardrails (`--min-free-disk`, `--max-storage`)

- **`--min-free-disk <size>`:** Enforces an OS free-disk safety floor (for example `20G` or `60GiB`). `POST /v1/fs`, `POST /v1/transfer/init`, and `POST /v1/exec/start` fail closed with HTTP `507 Insufficient Storage` before breaching the floor, and active jobs are terminated during the 5-second maintenance tick if free space drops below the floor.
- **`--max-storage <size>`:** Optional per-peer soft storage guardrail returning HTTP `507` on writes/pushes that would exceed the configured budget.

### Percentage caps (`--max-memory-percent`, `--max-cpu-percent`, `--max-disk-percent`)

The machine's owner can cap what jobs take as a share of the whole machine. Set the caps with the sliders under **Preferences** in the Mac menu bar monitor or the Linux tray, or with the flags on `init` and `install`. Each slider shows what the percentage means on that machine, such as gigabytes, cores or disk space, next to what jobs are using now. A cap of 100 means no cap, which is the default. Changes apply at once without a restart and are written to the audit log.

- **RAM (10 to 100):** the memory jobs may reserve, as a share of physical RAM. It only shrinks the existing pool, so the operating system reserve and any governor limit still apply. Jobs that do not fit wait in the queue, and a job that asks for more than the cap is refused.
- **CPU (10 to 100):** a core budget. Each running job counts as its declared `cpuCores` (one if unset) or its measured use, whichever is larger, and a queued job starts only when it fits. One job always runs. When measured use exceeds the budget, the newest job moves to efficiency mode (`taskpolicy -b` on macOS, `nice 19` on Linux) for at least a minute. The cap never pauses or kills a job, so one heavily parallel job can still exceed it on Linux. Jobs receive `VORTEO_NODE_CPU_LIMIT` with the budget in whole cores so build tools can size their parallelism.
- **Disk (50 to 100):** the fullness of the Node's disk above which jobs are refused. It works as a free-space floor like `--min-free-disk`, and the larger of the two applies. Raising the cap or freeing space lets work continue. Like that floor, it ends the newest running job while the disk stays above the cap.

`GET /v1/status` reports the caps in `telemetry` as optional `maxMemoryPercent`, `maxCpuPercent`, `maxDiskPercent` and `diskTotalBytes`.

### 4-Rung Floor-Only Pressure Ladder

```mermaid
stateDiagram-v2
  [*] --> Rung0: Startup (green)

  Rung0: Rung 0 (Green)\nAll priorities admitted\nNormal scheduling priority
  Rung1: Rung 1 (Degraded - Step 1)\nApply floor-only OS efficiency/nice\nto background jobs
  Rung2: Rung 2 (Degraded - Step 2)\nHold new background admissions\nPause only restartable background jobs\nKeep non-restartable work running at low nice
  Rung3: Rung 3 (Critical)\nHalt all new admissions\nPause restartable jobs; keep non-restartable\nwork at lowest OS efficiency floor

  Rung0 --> Rung1: pressure = degraded
  Rung1 --> Rung2: sustained degraded
  Rung0 --> Rung3: pressure = critical
  Rung1 --> Rung3: pressure = critical
  Rung2 --> Rung3: pressure = critical

  Rung3 --> Rung2: 1m calm green
  Rung2 --> Rung1: 1m calm green
  Rung1 --> Rung0: 1m calm green
```

---

## 6. Execution Profiles, Zero-Root Isolation and Host Confinement

### Local Node Profiles

The machine owner selects the profile at `vorteo-node install` or `vorteo-node init`. Remote Hosts cannot escalate past it:

| Profile (`config.json`) | UI Label           | Service Mode                                    | Filesystem & OS Isolation                                                                                                                                                                        | Remote `exec`                                                                                                                                |
| ----------------------- | ------------------ | ----------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------- |
| `full-user`             | **Full access**    | User service (`LaunchAgent` / `systemd --user`) | Runs strictly unprivileged as the owner's OS user account with full access to that account's files and toolchains. On shared machines, run one `full-user` Node inside each OS user account.     | Allowed (full process-group accounting, `TMPDIR` preservation, and signed audit).                                                            |
| `scoped-user`           | **Workspace only** | User or container service (`supervisord`)       | Requires explicit `--roots <dirs>` at `init`. Every `fs` and `transfer` call runs inside Go 1.24 `os.OpenRoot` (`dir_fd` + `O_NOFOLLOW`), blocking `..` traversal, symlinks, and dangling links. | **Disabled (`HTTP 403` + audited `denied`).** Working directories alone cannot confine child processes without OS-user or kernel sandboxing. |

### Host-Side Defense in Depth

1. **Affirmative Thread Attachment (`packages/server/src/server/nodes/agent-tools.ts`, `session.ts`):**
   - **Server fail-closed:** Root threads start with no remote Nodes unless the caller explicitly selects them. Managed workers may inherit Nodes as described below. Every agent tool denies access by default when a thread has no attached Nodes. Both `create_agent_request` and `update_agent_request` validate every requested `attachedNodeIds` entry against the Execution Node registry and reject unknown IDs.
   - **App picker default:** For new threads the owner starts directly in the app (against a daemon advertising `executionNodesLiveAttach`), the visible Stage 1 picker starts with every registered Node checked once the node list loads (online or offline; offline Nodes stay selected in a visually disabled state and become usable if they come online) so the owner can uncheck any before sending, and the app sends the explicit list. Each new draft resets overrides after creation so the default is non-sticky across threads. Forking a zero-node thread through the composer follows the same app-picker rule and starts with all Nodes visibly checked unless unchecked.
   - **Capabilities on attached Nodes:** On an attached Node, an agent has `node_status`, `node_exec`, `node_fs`, and `node_transfer` with no Host-side per-call approval (`full-user` Nodes allow arbitrary commands and files as that OS user; `scoped-user` Nodes return HTTP 403 on `exec` and confine `fs`/`transfer` to granted roots).
   - **Fingerprint pinning, registry replacement guard, and live toggling:** Re-linking the same machine with the same certificate updates label, endpoint, or profile in place, while re-registering an existing `nodeId` with a different certificate is refused unless the existing node is removed first or `replaceExisting` (`--replace`) is explicitly set and logged. Thread attachments pin each node's TLS certificate SHA-256 fingerprint (`attachedNodeFingerprints`) at attach or create time so certificate rotation fails closed in agent tools. An attachment that has no pin (a thread from before pinning) is never used unpinned: its first Node tool call pins the registered certificate, stores it, and logs it, a child thread takes its parent's pin, and a Node that is not registered is refused with no pin written. Every first-time attach pin and explicit re-pin is logged with agent ID, node ID, and fingerprint prefixes. Toggling another node preserves existing pins on already-attached nodes; certificate mismatches are surfaced via `mismatchedNodeIds` in snapshots so the owner can deliberately click **Re-pin** (`repinNodeIds`), which also propagates to live and stored descendants holding the old pin. Newly requested unknown node IDs are rejected, while stale IDs that were already attached or inherited from a parent before a Node was removed are silently dropped so existing threads remain editable.
   - **Live toggle gate and honest security boundary:** Live active-thread node mutations (`update_agent_request`) require `principalId === "owner"`, `credential === "password"`, `hostLinkFor(source) === null`, `!routedFor(source)` (tracked per socket), and an owner app `clientType`. The server advertises per-session eligibility via `features.executionNodesLiveAttachAllowed` and `features.executionNodesLiveAttachReason` so disallowed sessions disable the live toggle with distinct messaging for passwordless daemons versus non-direct or local-credential sessions. This stops CLI local-credential sockets, service principals, plugin sockets, hub and host-linked sockets, and passwordless (`open`) sessions. Note that `routed` comes from the client `hello` message (only `hostLinkFor(source)` is server-side). On a passwordless daemon live toggling is refused for everyone. On a passworded Host this gate is a fence, not an OS security boundary, and `create_agent_request` is not owner-gated against processes running as the daemon's OS user until `#525` lands. Until `#525`, a non-owner process running as the daemon's OS user can still obtain a thread with Nodes by: (1) sending explicit `attachedNodeIds` on a root `create_agent_request` over a local-credential socket, (2) reading the owner password file (readable by the daemon's OS user) and opening a `"browser"` socket with a password hello to call `update_agent_request`, (3) declaring another thread's `callerAgentId` on `create_agent_request`, or (4) writing agent storage directly as the same OS user.
   - **Live detach, subagents, and `hostExcluded`:** Live updates on a child thread refuse attaching any Node its ancestor threads do not hold (`the parent thread does not have this Node`). The check runs at the change's turn in the thread's own queue, against what the thread and its ancestors hold then. A refused change saves nothing, neither its name nor its labels, and records no certificate pin. A re-pin and an attach queued together both hold. A chat-only thread has no tools, so attaching, re-pinning or choosing a primary Node on it is refused; detaching still works. Live detach cascades narrowing (removal only, never widening) to live descendant subagents and narrows unloaded/stored child threads against their ancestor chain when restored, logging whenever narrowing removes a node or clears a primary. In-flight `node_exec` jobs keep running after detach; the originating agent may still cancel jobs it started in the current daemon process registration (after a daemon restart, a detached Node's job must be cancelled by the owner). Parent-to-child attachment intersection applies to `create_agent_request` with `callerAgentId`; restored legacy parents lacking `attachedNodeIds` fail closed to `[]`, and profile or cross-environment successors never widen beyond their source thread. Unchecking Host sets an advisory prompt preference (`hostExcluded`, inherited by child threads on `create_agent_request`) to prefer remote nodes and does not sandbox Host shell or file access.
   - **Detached threads and worker sharing:** In a directly signed-in owner app, open **Choose profile**. A detached thread still follows its creator’s Node limits until you select **Manage Nodes independently** and apply. This preserves creation history and leaves the creator and its other threads unchanged. **Share Nodes with workers** grants selected, pinned Nodes to current and future direct workers. The creator and current parent must both match. Archived and detached workers are excluded. Existing pins and explicit Host exclusions stay in place. Workers do not inherit the sharing setting. Turning sharing off stops future grants. To revoke access, remove the Node from the supervisor or the worker. Removal reaches closed descendants too. Reattaching the Node with sharing off leaves those workers without access.
2. **Grant-Bound POSIX `dir_fd` Host Transfers (`root-transfer-fs.ts`, `agent-manager.ts`):**
   - At session registration, `AgentManager.registerSession` captures the trusted workspace root identity `(dev, ino, canonicalPath)`.
   - On `node_transfer`, the Host opens the workspace root with `O_RDONLY | O_DIRECTORY | O_NOFOLLOW` (never calling `realpath` on a mutable path), verifies `(dev, ino)` against the session grant, and passes inherited `root_fd` (FD 3) and a private `0700` same-device staging `stage_fd` (FD 4) into a minimal `python3 -I -B` POSIX `dir_fd` helper (`openat`, `mkdirat`, `fstatat`, `linkat`, `renameat`, `unlinkat`).
   - The helper verifies the root descriptor from `/` component-by-component with `O_NOFOLLOW`, rejects sensitive Host directories (`paseoHome`, `~/.paseo`, `~/.ssh`) by `(st_dev, st_ino)`, validates exact received byte count and mandatory SHA-256 digest before atomic publication (`linkat` when `overwrite: false`, failing closed if atomic no-replace is unavailable), and cleans up strictly by private staging handle.

---

## 7. Tamper-Evident Audit Custody and Live Host Witnessing

### Cryptographic Chain Format (`internal/audit/audit.go`)

Every exec submission/completion/cancel, filesystem op, transfer init/commit, peer link/unlink, and policy denial appends a `Receipt` line to `<stateDir>/audit/events.jsonl`:

```json
{
  "record": {
    "seq": 14,
    "prev": "<sha256-hex-of-seq-13-canonical-receipt>",
    "bootId": "boot_8a7b6c5d",
    "nodeId": "node_a1b2c3d4e5f60718",
    "nodeFp": "<64-hex-node-cert-sha256>",
    "ts": 1797239001123456789,
    "event": {
      "action": "exec.submit",
      "decision": "allowed",
      "hostId": "srv_home",
      "tenant": "alice",
      "workspaceId": "ws_1",
      "agentId": "agt_1",
      "jobId": "job_9f8e7d6c5b4a3210",
      "path": "/Users/example/work",
      "executableHash": "<sha256-of-command-summary>",
      "commandSummary": "ffmpeg -y ..."
    }
  },
  "sig": "<base64-asn1-ecdsa-p256-signature>",
  "rawRecord": "{\"seq\":14,\"prev\":\"...\",\"bootId\":\"...\",...}"
}
```

- **Signature Verification:** `ECDSA-P256-SHA256` over domain-separated digest `SHA-256("vorteo-node-audit-v1\x00" || rawRecord)`. Transmitting canonical UTF-8 `rawRecord` avoids IEEE-754 float64 precision loss on 64-bit nanosecond timestamps in Node.js witnesses. Verification uses the stored bytes of each record, because Nodes up to `26.12.25-beta.27` could sign text cut inside a character as the escape `\ufffd`, which reads back as different bytes.
- **Audit Modes (`--audit-mode`):**
  - `buffered` (default): Appends signed entries locally and reconciles asynchronously with linked Host witnesses.
  - `strict`: **Log-before-mutate**, blocks command execution, filesystem writes/deletes, and transfer commits if durable audit logging or witness acknowledgement fails.
- **Fingerprint-Scoped Host Witness (`packages/server/src/server/nodes/witness.ts`):** The Host verifies every signature, monotonic sequence increment, and hash link and stores checkpoints under `<paseoHome>/node-audit/<nodeId>_<fp16>.{jsonl,head.json}`. Re-linking a freshly initialized Node under a reused `nodeId` starts a clean verified chain under the new fingerprint while preserving the historical signed log untouched on disk.
- **Offline Verification:** `vorteo-node audit verify --cert <node.crt> --log <events.jsonl> [--checkpoint <head.json>]`. Keep this command, these flags and its exit status in every future version: a Node runs them on a downloaded version before installing it, and stays where it is if they fail.

---

## 8. Host WebSocket RPCs, Agent Tools and CLI Reference

### Host WebSocket RPCs (`packages/protocol/src/nodes.ts`)

Gated by `features.executionNodes` capability advertisement and `operation-permissions.ts`:

| Request Type                | Response Type                | Purpose                                                                                                                                                |
| --------------------------- | ---------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `nodes.list.request`        | `nodes.list.response`        | List all registered Nodes (`nodes: NodeSummary[]`)                                                                                                     |
| `nodes.pair.create.request` | `nodes.pair.create.response` | Mint a single-use `vnode1.` pairing offer (`ttlMinutes`: 1-120)                                                                                        |
| `nodes.register.request`    | `nodes.register.response`    | Pin a Node's `nodeCertPem`, `endpoint`, `profile`, and `label`                                                                                         |
| `nodes.remove.request`      | `nodes.remove.response`      | Remove a linked Node from the Host registry                                                                                                            |
| `nodes.refresh.request`     | `nodes.refresh.response`     | Poll live `GET /v1/status` telemetry from one or all Nodes                                                                                             |
| `nodes.audit.list.request`  | `nodes.audit.list.response`  | Sync, cryptographically verify, and return witnessed audit entries (`limit <= 500`)                                                                    |
| `nodes.drain.request`       | `nodes.drain.response`       | Toggle remote Node `draining` state (`POST /v1/drain`)                                                                                                 |
| `nodes.update.request`      | `nodes.update.response`      | Trigger Ed25519-signed self-update on a linked Node (`POST /v1/update`, gated on `features.executionNodeUpdate`)                                       |
| `nodes.rename.request`      | `nodes.rename.response`      | Change the Host's display `label` for a Node; id and fingerprint are unchanged and the Node is not contacted (gated on `features.executionNodeRename`) |

Optional session config fields (`packages/protocol/src/messages.ts`): `attachedNodeIds?: string[]` and `primaryNodeId?: string`.

### Agent Tools (`packages/server/src/server/nodes/agent-tools.ts`)

Use `node_status` with `refresh: true` before reporting a Node’s power state. On supported Nodes, `power.source` gives the current power source and `power.chargeState` describes battery activity. A Mac at a charge limit can report `ac` and `not_charging` together. The percentage alone cannot identify a configured limit. Check `power.batteryPaused` for an actual battery hold. If the probe fails, the source is `unknown` and an existing hold can remain active. Linux reports AC only when a mains supply reports that it is online. Missing or conflicting source evidence yields `unknown`. Older or offline Nodes may omit `power`.

| Tool            | Inputs                                                                                                                                                                                                   | Behavior                                                                                                               |
| --------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| `node_status`   | `nodeId?`, `refresh?`                                                                                                                                                                                    | Lists attached Nodes and their telemetry. Refused Nodes appear in `refusedNodes` with a reason and receive no refresh. |
| `node_exec`     | `nodeId`, `action` (`start\|wait\|list\|cancel`), `command?`, `argv?`, `cwd?`, `env?`, `memoryMiB?`, `priority?`, `localRank?`, `restartable?`, `idempotencyKey?`, `timeoutSec?`, `jobId?`, `logOffset?` | Submits and tracks managed commands with bounded `<=50s` log polls.                                                    |
| `node_fs`       | `nodeId`, `action` (`list\|stat\|read\|write\|edit\|glob\|search\|mkdir\|delete`), `path`, action options                                                                                                | Scoped remote filesystem operations inside the Node's local profile boundary.                                          |
| `node_transfer` | `nodeId`, `direction` (`push\|pull`), `localPath`, `remotePath`, `overwrite?`, `transferId?`                                                                                                             | Resumable 4 MiB chunked SHA-256 transfers confined to the caller's grant-bound Host workspace root.                    |

### CLI Reference

**Host CLI (`vorteo node` / compat alias `vorteo worker`):**

```sh
vorteo node ls [--json]
vorteo node pair [--direction inbound|outbound|both] [--ttl 15] [--json]
vorteo node register --label <name> --endpoint <host:port> --cert-file <node.crt> [--node-id <id>] [--profile full-user|scoped-user] [--replace]
vorteo node refresh [nodeId] [--json]
vorteo node audit <nodeId> [--limit 50] [--json]
vorteo node drain <nodeId>
vorteo node resume <nodeId>
vorteo node update <nodeId> [--tag <tag>] [--channel beta|stable] [--dry-run]
vorteo node rename <nodeId> <name>
vorteo node rm <nodeId>
```

**Node Daemon CLI (`vorteo-node`, compatibility alias `vorteo-worker`):**

```sh
vorteo-node install [--demo] [--yes] [--non-interactive] [--upgrade] [--repair] [--uninstall] [--profile full-user|scoped-user] [--governor auto|steward|none] [--min-free-disk 20G] [--max-memory-percent 50] [--max-cpu-percent 75] [--max-disk-percent 90] [--pair <vnode1-token>]
vorteo-node init --profile <full-user|scoped-user> [--roots <dir1,dir2>] [--listen <ip:9443|none>] [--governor auto|steward|none] [--min-free-disk <size>] [--max-memory-percent <n>] [--max-cpu-percent <n>] [--max-disk-percent <n>] [--name <label>] [--audit-mode buffered|strict] [--channel beta|stable] [--pressure-socket <path>]
vorteo-node link <vnode1-token> [--roots <dirs>] [--default-root <dir>] [--capabilities <caps>] [--max-storage <size>]
vorteo-node unlink <hostId>
vorteo-node peers
vorteo-node serve [--state <dir>]
vorteo-node status [--state <dir>]
vorteo-node doctor [--state <dir>] [--live] [--expect-profile <profile>] [--timeout 5s]
vorteo-node service [--state <dir>] [--binary <path>] [--user <user>] [--group <group>] [--home <dir>] [--tmpdir <dir>] [--system]
vorteo-node audit verify --cert <node.crt> --log <events.jsonl> [--checkpoint <head.json>]
vorteo-node manifest <keygen|sign|verify>
vorteo-node update <check|apply> [--state <dir>]
vorteo-node version
```

---

## 9. Installation, Operations and Independent Self-Updater

### Installing a Standalone Node

`install-node.sh` (`install-worker.sh` compatibility alias) shares Vorteo's CLI installer UX, animated Matrix collider banner, integrated `--help`, `--demo` preview, interactive prompts, agent-mode questions (`VORTEO_QUESTIONS_BEGIN`, exit `3`), automatic Steward detection, and in-place upgrades preserving `node.key`, `peers.json`, and `audit/events.jsonl`. It fails closed on unknown flags, invalid profiles, missing `SHA256SUMS.txt`, digest/version mismatches, or `--profile scoped-user` without explicit `--roots`:

```sh
# Preview the animated installer without touching files or services:
vorteo-node install --demo

# From a staged, checksummed payload directory (VERSION + SHA256SUMS.txt + vorteo-node-<os>-<arch>):
bash install-node.sh \
  --payload-dir ./node-payload \
  --version <ver> \
  --sha256 <64-hex> \
  --profile full-user \
  --governor auto \
  --listen "$(tailscale ip -4 | head -1):9443" \
  --yes

# In-place upgrade preserving identity, linked Hosts, and signed audit logs:
bash install-node.sh --payload-dir ./node-payload --upgrade --yes

# From a tagged GitHub node-* release (download and verify SHA-256 before running):
TAG="node-<version>"
curl -fsSLO "https://github.com/terran-labs/vorteo/releases/download/${TAG}/install-node.sh"
curl -fsSLO "https://github.com/terran-labs/vorteo/releases/download/${TAG}/SHA256SUMS.txt"
shasum -a 256 -c --ignore-missing SHA256SUMS.txt
bash install-node.sh --tag "${TAG}" --yes
```

### Shared Multi-User Machines (Zero-Root + Steward)

1. Provision one dedicated unprivileged OS user account per person (for example via Steward or standard OS user administration), each with its own home directory and optional APFS/filesystem storage quota.
2. As each user (never as root), run `install-node.sh --yes --governor steward`, adding `--no-service` if step 3 will start the Node without a desktop session (choosing a unique port per user if multiple users bind inbound on the same host interface, for example `9443`, `9444`, `9445`).
3. For headless boot without an active macOS GUI session, generate a user-scoped LaunchDaemon plist with `vorteo-node service --system --user <user> --group staff --home <home> --tmpdir <home>/.tmp --state <home>/.vorteo-node --binary <home>/.vorteo-node/current`. A Node installed this way updates itself like any other: it reads its unit from `/Library/LaunchDaemons`, restarts by exiting so launchd's `KeepAlive` starts the new version, and runs its rollback helper in the user's own background launchd domain, because only root may restart or change a system service. launchd must have loaded the unit with `KeepAlive`, or the update is refused before anything is swapped; after editing the unit, reload the service. If an earlier install left `~/Library/LaunchAgents/com.terranlabs.vorteo.node.plist` behind, remove it so the Node is not started twice after a desktop login.
4. Each user pairs their own `vorteo-node` with their own Vorteo Home Host via `vorteo-node link <token>`. Because each Node runs in its own OS user account, OS permissions isolate files and processes natively, while Steward coordinates cross-user RAM and disk headroom.

### Building and Testing from Source

From `tools/vorteo-node/`:

```sh
# Run the full Go test suite with the race detector
go test -v -race ./...

# Build for the current machine
go build -trimpath -o dist/vorteo-node ./cmd/vorteo-node

# Cross-compile a static Linux binary pinned to a version
GOOS=linux GOARCH=arm64 CGO_ENABLED=0 go build -trimpath \
  -ldflags "-s -w -X github.com/terran-labs/vorteo/tools/vorteo-node/internal/daemon.BuildVersion=<version>" \
  -o dist/vorteo-node-linux-arm64 ./cmd/vorteo-node
```

### Independent CI Pipeline and 60-Second Rollback Self-Updater

- **CI Pipeline (`.github/workflows/vorteo-node-release.yml`):** Triggers on `push` to `main` touching `tools/vorteo-node/**` or `scripts/vorteo-node/**`, or via `workflow_dispatch`. Runs `go test -v -race ./...`, cross-compiles all four POSIX targets (`darwin/{arm64,amd64}`, `linux/{arm64,amd64}`), publishes `vorteo-node-*` (with `vorteo-worker-*` compatibility copies) and `install-node.sh` + `install-worker.sh`, generates `SHA256SUMS.txt`, signs the release manifest with Ed25519 using repository secret `VORTEO_NODE_RELEASE_KEY`, and publishes under `node-<version>` with `--latest=false` so Node releases never displace primary Vorteo's `/releases/latest/download/install.sh`.
- **Self-Updater & Host-Initiated Updates (`internal/updater/updater.go`, `internal/daemon/update.go`):** Release binaries embed the 64-hex Ed25519 public half of `VORTEO_NODE_RELEASE_KEY`. Remote `POST /v1/update` requests honor local Node policy (`allowHostUpdates` in `config.json`: defaults to `true` for `full-user`, `false` for `scoped-user`), enforce the Node's configured release channel (defaulting to `beta` when unset), refuse a recently failed or rolled-back version for 10 minutes, refuse a version whose own `audit verify` does not accept this Node's log and checkpoint, require a registered macOS `launchd` service executing `<stateDir>/current` pointing inside `<stateDir>/releases` (Linux remote self-update is currently refused in favor of local `vorteo-node update` until verified on a real systemd host), and drain active jobs and in-flight transfer requests via an isolated `updateDraining` flag (rejecting new jobs and transfer inits, reporting `draining: true`, rechecking active work right before swapping `current`, keeping admission closed across the restart, and failing closed if active work remains after 60 seconds). Queued-not-started jobs and multi-chunk transfers paused between chunk requests are dropped by the restart (resumable transfers resume from staged partials on reconnect). Before swapping `<stateDir>/current`, the daemon writes `pending-update.json` and launches the previous known-good binary in a per-attempt `launchd` job running `update confirm` (custom service labels can be targeted via `VORTEO_NODE_SERVICE_LABEL`). Mutual exclusion between the helper, daemon watchdog, and boot reconciliation is enforced with `update-helper.lock` (held for the helper's lifetime) and `update-decision.lock` (short-lived critical section claiming the outcome), guaranteeing at most one terminal audit event (`update.applied` or `update.failed`) per attempt. The helper refuses to start past `DeadlineAt`, re-checks the marker before every `kickstart`, verifies live serving health and exact target version on both `control.sock` and self-pinned mTLS `/v1/health` (no extended post-boot soak window; a binary that dies after passing its live probe is already recorded `applied`), rolls back automatically on failure, and unloads its per-attempt job. On startup, the booted daemon reconciles `pending-update.json` itself (no unauthenticated local report endpoint) and sweeps leftover `update-confirm-*.plist` files; if the helper dies before restarting the daemon, the daemon-side watchdog restores `current`, clears the marker, and restores admission once `update-helper.lock` is free. Limit: if the machine loses power or reboots mid-update before the transient confirm job runs and the staged binary crash-loops on next boot, an operator must restore `current` to `previous` or run `vorteo-node update` locally.

### Linux Desktop Tray (`vorteo-node-tray`)

Use a desktop with a StatusNotifierItem tray, such as KDE Plasma, GNOME with the AppIndicator extension or Waybar. Click the tray icon or choose **Open Node Monitor** from its menu. On X11, the panel stays at the tray edge as sections open and close. On Wayland, the compositor chooses the position.

The panel uses Python 3 with PyGObject, GTK 3 and Cairo. On Debian, install `python3-gi`, `gir1.2-gtk-3.0` and `python3-gi-cairo`. The tray binary includes the panel code. Without those libraries, the desktop menu still shows status and provides queue, power, login and service controls.

- **Monitor.** Edit the Node name and see connected Hosts and their last ping. Stats, Jobs, History and Preferences remember which sections you open. Jobs starts open. History shows the last 20 finished jobs and opens the searchable audit log with signature and checkpoint verification. **Log** shows the separate systemd user journal.
- **Power and login.** Keep awake requests a logind idle inhibitor while the tray is running and the Node is on AC power. The panel reports when it cannot acquire the lock. Node startup uses the systemd user service. Tray startup uses the desktop login entry.
- **Restart and quit.** The panel asks for confirmation if jobs are running or queued. The fallback menu uses Zenity or KDialog. Without either helper, it disables restart while busy and quits only the tray.
- **Install:** `install-node.sh` installs it into `<stateDir>/tray/vorteo-node-tray` only when you pass `--tray`. It is not installed when `--sha256` is given (that pin covers the daemon binary only) or from a source that is not https. The installer checks the archive checksum and requires exactly one entry. If the archive is missing, invalid or fails to install, the installer restores any previous tray and leaves the daemon installation intact. `vorteo-node install --uninstall` stops the tray and removes it, its login entry and its command link in `~/.local/bin`. An install that used a custom `--bin` directory keeps its link, which you remove by hand. A daemon update does not update the tray yet. Rerun the installer with `--tray` to refresh it.

### Mac menu bar monitor

Jobs opens by default. Each job shows three rows: its title, its command, and its state with memory, CPU time and Host. A job sent without a title shows as Untitled job. Each section remembers its own setting. The Stats dials show memory used, one-minute load per core and disk space used. The Jobs header reflects manual pauses, battery holds and a Host drain.

On Mac and Linux, **Pause Job Queue** lets running jobs finish. While manually paused, choose **Cancel Running Jobs** to stop the active jobs after confirmation. **Keep Running** dismisses the dialog. If the running jobs change before confirmation, review them and try again. Waiting jobs stay queued until you resume and any other holds clear.

History lists the latest 20 completed jobs. Runtime starts when the scheduler dispatches a job. Older records show elapsed time from submission, including time in the queue. Choose **Open full audit log** to search all recorded actions, expand a row for its signed record or refresh verification against the local Node certificate and checkpoint. The separate **Log** button opens process output.

### Follow the Host release

The Host can pin a verified Node release. A linked Mac Node on the same channel installs it if it is newer. A Host with no pin does nothing. The Node verifies the signed version and rejects mismatches. A Node linked to two Hosts takes the newest of their releases and never goes back.

The update never stops a job. An idle Node updates at once when no result is waiting to be read. A busy one is left alone for 30 minutes. After that the Host asks it to refuse new jobs for up to 15 minutes while its running and queued jobs finish, and then it updates. If they do not finish in time, or its owner pauses the queue meanwhile, the Node takes new jobs again. It refuses another such pause for 90 minutes, whichever linked Host asks, and each Host asks at most every two hours. Job records live in memory, so the Node also waits until each finished job's result has been read, or ten minutes have passed since it finished. A paused Node stays as it is until it resumes. An attempt that does not take is repeated after 15 minutes, then after longer gaps of up to four hours. The Host saves this record, so restarting it does not start the wait over. A Node too old to know the pause request updates only when it is idle.

The Node's row in Settings shows its version, the available version and why it has not updated yet.

This defaults on when the Node permits Host updates and uses the official release source. Turn off **Follow Host release** in the Mac menu to keep manual updates. The Linux tray offers **Check for the Host’s Node release** and shows the verified version to install locally. Linux does not support the detached rollback helper needed for automatic installation.

### Companion App Updates (macOS menu bar app)

- **Scope:** a Node update brings the macOS menu bar app along. It does not update the Linux tray yet: restarting the tray needs the desktop session's environment, which the daemon's user service does not have. Rerun the installer with `--tray` to update the tray.
- **Prebuilt app in releases:** a best-effort macOS release job builds `vorteo-node-menubar-darwin-{arm64,amd64}.tar.gz` (ad-hoc signed, not notarized), with a 15 minute limit. If that job or the tray job fails or times out, the Node release is still published without the archive; a cancelled run publishes nothing. The installer prefers the prebuilt app and needs no Xcode tools for it; with none available it builds from source when `swiftc` is present, and otherwise skips the app. Its output says which happened. Nothing for the app is downloaded when `--sha256` is given or from a source that is not https.
- **Covered by the signed manifest:** the release manifest lists each published Mac menu and Linux tray archive under `companionArtifacts` (URL, SHA-256, size), inside the Ed25519-signed payload. The signature is over the payload bytes as published, so a Node that predates the field still verifies the manifest and ignores it. The downloaded archive must match both the signed size and the signed hash.
- **When the app is replaced:** only after the daemon update is confirmed: the local `update` command's health check passed, or the restarted daemon recorded the Host-initiated update as applied for the version it is running. Until then the installed app is untouched, so a daemon rollback leaves the matching app in place with nothing to restore. Staging happens before the swap, is limited to 20 seconds, and unpacks defensively (regular files and directories only, all under the one expected top-level entry, size and entry caps) into a hidden folder beside the installed app.
- **What it never does:** it never fails, rolls back, or delays a daemon update beyond the staging limit; it never installs an app on a machine that has none; and it never replaces an app that did not come from a release. The installer records the hash of the prebuilt app it installed in `<stateDir>/companion-managed.json`, and only an app that still matches is replaced, so a local build or a source build is left alone. **An app installed before this change has no such record and stays unmanaged until the installer is rerun.**
- **Swap:** the app is replaced by rename within `~/Applications`, and reopened only if it was running, matched by its exact executable path so another copy of the app running from elsewhere is never stopped. A reopened app has 30 seconds to appear. If it does, the replaced bundle (`.Vorteo Node.app.previous`) is removed; if it does not, the previous bundle is put back and reopened, and the swap is tried once more at the next Node start. If the app was not running, the replaced bundle is kept until the next successful update.
- **Where to see the result:** `<stateDir>/last-companion-sync.json`, the `companionState` and `companionNote` fields of `GET /local/status`, and a line on stderr from `vorteo-node update apply`. The Host does not show it yet.
- **Limits:** first launch of the downloaded app has not been checked on a Mac that never ran it. The signed updater has been verified on Apple silicon with an existing release-managed menu bar app.

---

## 10. Known Boundaries and Post-MVP Follow-Ups

- **Restarting a Node orphans its running jobs:** a restart from the menu bar monitor, `launchctl kickstart -k` or `systemctl restart` replaces the daemon without draining. Jobs run in their own process groups, so their processes keep running with nothing supervising them, their output and exit status never reach the Host, and queued jobs are dropped. The menu bar monitor asks for confirmation when jobs are running. Pause the queue and let jobs finish first. Host-initiated updates are different: they drain before restarting.
- **Host heartbeat:** the Host asks each registered Node for its status every 30 seconds. A single missed heartbeat does not mark the Node unreachable; the second does, and a Node that keeps failing is asked less often, up to five minutes apart, so it can take that long to show as connected again unless something reaches it first: Refresh, re-registration, or a job or transfer that succeeds resets the backoff. Every registered Node has a dialable endpoint (registration refuses one without), so no healthy Node is skipped by the heartbeat.
- **Post-MVP Hardening (Planned):** Native Windows `internal/sys` backend (Windows Service / Job Objects), signed audit segment rotation, and OS kernel-level audit sensors (macOS Endpoint Security / Linux eBPF or `auditd`).
