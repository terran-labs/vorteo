# Development

Install using the [container workflow](../docker/multiplex/README.md). Run daemon development commands inside the container. From the private deployment directory, open a shell with `docker compose exec --user paseo paseo bash`, clone the source under `/workspace`, and run `npm ci` in that checkout. Keep Linux dependencies separate from host `node_modules`.

The commands below describe source development. Desktop and native client builds are specialized client work, not alternative installations of this fork. Xcode builds require a separate macOS build environment.

## Prerequisites

- Node.js (see `.tool-versions` for exact version)
- npm workspaces (comes with Node)

## Running the dev server

```bash
npm run dev:server
npm run dev:app
npm run dev:desktop
```

Root checkout dev is intentionally split across terminals:

- `npm run dev:server` runs the daemon on `127.0.0.1:6768`.
- `npm run dev:app` runs Expo on `http://localhost:8081` and connects to the dev daemon.
- `npm run dev:desktop` runs its own Electron-flavored Expo server on the first free port from `8082` through `8089`. It never claims port `8081`.

Desktop dev launches its desktop-managed daemon with `PASEO_NODE_ENV=development`,
so development-only providers such as Mock Load Test are available. Packaged
desktop launches always force the daemon to production mode.

The web and desktop dev launchers pass the current Git branch to Metro as
`EXPO_PUBLIC_PASEO_DEV_BUILD_LABEL`. The expanded desktop sidebar shows it in
the titlebar row. Production builds leave the variable unset and show no label.

`npm run dev` is only a shorthand for `npm run dev:server`. Keep `127.0.0.1:6767` for the packaged app and production-style `~/.paseo` state.

## Nix desktop package

The flake exposes `packages.<system>.desktop` on Linux and macOS:

```bash
nix build .#desktop
```

Linux produces the `paseo-desktop` launcher and desktop entry. macOS produces
`Applications/Paseo.app` plus the `paseo-desktop` launcher. Both use the nixpkgs
Electron runtime and the checkout's built daemon, client, and renderer rather
than downloading a published desktop release.

### PASEO_HOME

`PASEO_HOME` is the directory that holds runtime state (agents, worktrees, workspace config, sockets, daemon log). Resolution rules:

- The **server itself** (e.g. when launched by the desktop app or `npm run start`) defaults to `~/.paseo` (see `packages/server/src/server/paseo-home.ts`).
- **Repo dev scripts** default to `$ROOT/.dev/paseo-home`, where `$ROOT` is the current checkout or worktree root. This keeps all dev state scoped to the checkout instead of the packaged desktop app.
- **`npm run cli -- ...`** runs through the same dev-home wrapper as the dev scripts, so the in-repo CLI automatically targets the current checkout's `.dev/paseo-home` and configured dev daemon endpoint.
- **Vorteo-created worktrees** seed `$PASEO_WORKTREE_PATH/.dev/paseo-home` from `$PASEO_SOURCE_CHECKOUT_PATH/.dev/paseo-home` by copying durable JSON metadata. Runtime files like pid files, sockets, and logs are not copied.
- **This repo's worktree setup** also best-effort seeds `packages/app/ios` and the newest `.dev/ios-build` entry from the source checkout so iOS simulator services can reuse native project and Xcode cache state when it is safe enough to do so.

Override knobs:

```bash
PASEO_HOME=~/.paseo-blue npm run dev          # explicit home
PASEO_DEV_SEED_HOME=/path/to/home npm run dev # seed from a different source home
PASEO_DEV_RESET_HOME=1 npm run dev            # clear and reseed the derived worktree home
```

### Daemon endpoints

- Stable daemon launched by the desktop app: `localhost:6767`.
- Root checkout dev daemon: `localhost:6768`.
- Root checkout Expo: `http://localhost:8081`.
- Root checkout desktop dev Expo: first free port from `8082` through `8089`.
- `npm run dev` (Windows): `localhost:6767` for the daemon.

In Vorteo-managed worktree services, use the injected service environment rather than hardcoded root checkout ports.

### Expo Router

Route ownership, startup restore, and native blank-screen gotchas live in
[expo-router.md](expo-router.md). Read it before changing `packages/app/src/app`,
startup routing, remembered workspace restore, or active workspace selection.

### iOS simulator preview service

Vorteo worktrees expose the native iOS dev app through the `ios-simulator` service in `paseo.json`. The service URL serves the simulator preview at `/.sim`, so the preview link is `${PASEO_URL}/.sim`.

**Prerequisites (macOS only).** The service shells out to the Apple toolchain, so beyond the dependency install that worktree setup runs you must install:

- **Xcode** (the full app, not just the Command Line Tools) — install it from the Mac App Store, or from `developer.apple.com/download` for a specific version. It provides `xcodebuild` and `xcrun simctl`; accept its license and let first-run component installation finish before starting the service.
- **An iOS Simulator runtime with at least one iPhone device type**. Recent Xcode versions may not bundle a runtime — add one via Xcode → Settings → Components (older Xcode: "Platforms"). The service targets `iPhone 16 Pro` by default (override with `PASEO_IOS_DEVICE_TYPE`) and falls back to any iPhone; it fails with `No iPhone simulator device type is installed` when none exist.
- **Homebrew** — CocoaPods itself installs automatically: `expo prebuild` runs `pod install` on a cold worktree, and when the CocoaPods CLI is missing the runner installs it for you. It tries `gem install cocoapods` first and falls back to Homebrew (`brew install cocoapods`), so having Homebrew available lets that fallback succeed without a manual step.

`serve-sim`, Expo, and Metro come from `npm ci`, and CocoaPods installs itself on the first prebuild as described above.

The service is designed for concurrent worktrees: it derives a deterministic simulator identity from the worktree path, uses the worktree's assigned `PASEO_PORT`, pins `serve-sim` to that simulator UDID, and only tears down that worktree's helper/simulator state. It must not rely on the globally booted simulator or any fixed Metro port.

Worktree setup best-effort seeds the generated iOS project and newest native build cache from the source checkout before the service runs. The service still validates the native project by running Expo prebuild and Xcode; the seed only avoids paying all setup/build cost from a cold worktree every time.

Starting the service must not create, focus, reveal, or leave behind macOS Simulator.app windows — a guard hides Simulator.app every 250ms, so the native window vanishes if you focus it. The user-visible surface is the interactive `/.sim` preview: a `serve-sim` stream (60 FPS MJPEG + a WebSocket control channel) that Metro mounts at `basePath: "/.sim"` (`packages/app/metro.config.cjs`) and that forwards taps and gestures, so first-launch prompts like "Open in VorteoDebug?" are answered there, not in the native window. Open the `${PASEO_URL}/.sim` link the service prints — not `serve-sim`'s raw stream port (`:3100`), which is view-only. Because the stream sits behind the daemon proxy it is convenient for remote viewing but laggy up close; for fast local dev at the Mac, use the native simulator path below.

**Troubleshooting.** If `xcrun simctl` fails with `unable to find utility "simctl"`, the active developer directory is still the Command Line Tools even though Xcode is installed. Point it at Xcode: `sudo xcode-select -s /Applications/Xcode.app/Contents/Developer`, then confirm with `xcrun --find simctl`.

### Running the iOS app on a local simulator

Expo SDK 57 supplies the scene runtime. `packages/app/plugins/with-paste-input.js` adapts scene connection to preserve launch options, start React once and attach paste input to the scene's React window. Reconnection reuses the existing window and runtime. The Podfile hook raises dependency deployment targets to at least iOS 16.4 without lowering newer targets. Run prebuild and CocoaPods after changing these plugins. Use a clean prebuild when revising generated Swift startup code.

The SDK 54 scene plugin and development-launcher patch have been retired together. Generated-template checks cover the SDK 57 adaptation; native acceptance remains pending. Validate ordinary launch, cold and warm custom/universal links, foreground/background transitions, notifications and paste input before accepting the upgrade. Simulator startup does not establish physical-device notification or keyboard behavior.

Set `PASEO_METRO_CACHE_DIRECTORY` to a private build directory when exporting a native bundle alongside a live preview. React Native's Xcode bundle phase resets its cache; sharing the default cache with a running Metro server can fail or disrupt preview transforms.

For fast, native, interactive iOS dev at the Mac — as opposed to the remote `/.sim` preview above — skip the service and build the dev client directly:

```bash
npm run ios        # → expo run:ios (packages/app): builds and launches the app in the real Simulator.app
```

`expo run:ios` starts its own Metro and gives you the normal Simulator.app window (full speed, native touch, no stream).

**Pointing the app at a daemon.** The client resolves its local daemon from `EXPO_PUBLIC_LOCAL_DAEMON` (`packages/app/src/runtime/host-runtime.ts`); when unset it falls back to `localhost:6767`, the production `~/.paseo` daemon. To target a worktree's dev daemon instead, set it on the build command:

```bash
EXPO_PUBLIC_LOCAL_DAEMON=localhost:${PASEO_SERVICE_DAEMON_PORT} npm run ios   # worktree daemon running as a Vorteo service
EXPO_PUBLIC_LOCAL_DAEMON=localhost:6768 npm run ios                          # standalone `npm run dev:server`
```

The iOS simulator shares the Mac's loopback, so `localhost:<port>` reaches the host daemon directly.

**Gotcha — `EXPO_PUBLIC_*` is inlined into the JS bundle at Metro bundle time, not read at runtime.** Set it in the same shell that starts Metro. If the app still connects to the old daemon, Metro served a cached bundle; re-bundle clean with `cd packages/app && EXPO_PUBLIC_LOCAL_DAEMON=… npx expo start -c` and reload the app.

### Desktop renderer profiling

`npm run dev:desktop` starts Electron with Chromium remote debugging enabled so
renderer CPU profiles can be captured through CDP. By default it passes
`--remote-debugging-port=0`, so Chromium atomically asks the OS for an available
port and prints the selected DevTools endpoint. Set
`PASEO_ELECTRON_REMOTE_DEBUGGING_PORT` when a QA workflow requires a validated,
fixed port.

Desktop dev also scopes Electron `userData` to the current dev root. This prevents
desktop-only environment inherited by terminals opened inside Vorteo from coupling
a new worktree instance to the parent desktop instance's profile or single-instance
lock.

The desktop workspace script `exec`s the dev runner so the terminal owns the runner
PID. Terminal shutdown reaches the runner as `SIGHUP`; the runner stops Metro and
asks Electron to quit through its normal app lifecycle. Do not add an npm wrapper or
detach Electron: either change leaves an orphan holding the worktree's single-instance
lock and broken output pipes.

With desktop dev running, verify the real BrowserWindow, titlebar clearance, fullscreen
transition, and 751-pixel settings split with:

```bash
npm run verify:electron-cdp --workspace=@getpaseo/desktop
```

The verifier reads the same `EXPO_PORT` and
`PASEO_ELECTRON_REMOTE_DEBUGGING_PORT` environment names as desktop dev. Set an
explicit remote-debugging port for verifier runs, and set both when testing an
isolated instance on non-default ports.

When running a dedicated Electron QA instance against a non-default Expo port, set
`EXPO_DEV_URL` explicitly. Desktop main defaults to `http://localhost:8081`, so
`PASEO_PORT=57928` alone starts Metro on 57928 but Electron still loads 8081.

### React render profiling

The app has a gated React render profiler in
`packages/app/src/utils/render-profiler.tsx`. Wrap the component boundary you want
to measure with `RenderProfile`, then open the app with `?renderProfile=1`. When
the query param is absent, `RenderProfile` returns children directly and records
nothing.

Captured samples are exposed on `globalThis.__PASEO_RENDER_PROFILE__`. Call
`globalThis.__PASEO_RESET_RENDER_PROFILE__?.()` after warm-up and before the
interaction you want to measure. If a memo comparator or subscription boundary
needs explanation, call `recordRenderProfileReasons(id, reasons)` while profiling;
reason counts are exposed on `globalThis.__PASEO_RENDER_PROFILE_REASONS__`.

Use this workflow for any render investigation:

1. Add stable `RenderProfile` boundaries around the suspected root and expensive
   children. Keep IDs specific enough to compare before and after.
2. Reproduce against real app state, not toy fixtures, whenever practical.
3. Record an idle baseline first. If idle is noisy, fix or account for that
   before optimizing the interaction.
4. Warm up the route, reset profiler samples, run the exact interaction, then
   compare `actualDuration`, render counts, and per-commit samples.
5. When a memo boundary still renders, record reasons before changing code. Do
   not guess from object identity alone.
6. Keep changes that move the measured profile. Remove probes or memo wrappers
   that do not move the number.

What this caught during the workspace tab investigation:

- A large apparent workspace cost was real interaction work, not daemon noise;
  the idle baseline stayed near zero.
- The expensive stream rerender was mostly prop identity churn from pane context
  callbacks and capability objects, not new stream data.
- Stabilizing provider actions at the pane boundary helped because every mounted
  panel consumes that context.
- Comparing value-shaped capability flags beat preserving object identity through
  unrelated stores.
- Some plausible fixes did not pay off: memoizing the tab row and composer draft
  object barely moved the profile, so they were removed.

Existing scenario script: workspace agent/terminal tab switching. Start Expo on
web, keep a daemon available, then run:

```bash
PASEO_PROFILE_SERVER_ID=<server-id> \
PASEO_PROFILE_WORKSPACE_ID=<workspace-path> \
PASEO_PROFILE_AGENT_ID=<agent-id> \
  npm run profile:workspace-tabs --workspace=@getpaseo/app
```

This script opens the app with `?renderProfile=1`, creates a temporary terminal
tab, switches between a real agent and that terminal, prints aggregated React
Profiler timings, then removes the temporary terminal. It is an example of the
workflow above, not the only way to use the profiler. Useful knobs:

```bash
PASEO_PROFILE_APP_URL=http://localhost:19010 # Expo web URL
PASEO_PROFILE_SWITCH_COUNT=1                # number of agent/terminal switch pairs
PASEO_PROFILE_SWITCH_WAIT_MS=250            # delay after each click
PASEO_PROFILE_IDLE_WAIT_MS=3000             # idle baseline before switching
PASEO_PROFILE_DUMP_COMMITS=1                # include per-commit profiler samples
```

For warm workspace switching, point the benchmark at an app backed by seeded
daemon state:

```bash
PASEO_PROFILE_APP_URL=http://localhost:19010 \
  npm run profile:workspace-switching --workspace=@getpaseo/app
```

The benchmark first warms `Cmd+1` through `Cmd+7`, then records a rapid seven-workspace
burst. It separately warms the three-entry workspace deck LRU and records `Cmd+1` through
`Cmd+3` without waits between keys. Both scenarios report keydown-to-activation latency and
React commits on the same browser clock. Set `PASEO_PROFILE_WORKSPACE_DIGITS`,
`PASEO_PROFILE_WORKSPACE_LRU_SIZE`, or `PASEO_PROFILE_WARM_QUIET_MS` to change the shape. Set
`PASEO_PROFILE_DUMP_COMMITS=1` to include the nested component breakdown for every commit.
Set `PASEO_PROFILE_RETAINED_REPEATS=5` to repeat the retained-LRU burst for a less noisy sample.
Set `PASEO_PROFILE_CPU_PATH=/tmp/workspace-switch.cpuprofile` to run a separate retained-LRU
capture after the latency scenarios and write a raw CDP CPU profile without contaminating their
timings.
Set `PASEO_PROFILE_TRACE_PATH=/tmp/workspace-switch.trace.json` to run another separate retained-LRU
capture and write a Chromium Performance trace with User Timing marks and screenshots. Open the
trace in the Chrome DevTools Performance panel. Set `PASEO_PROFILE_TRACE_INVALIDATIONS=1` only for a
focused invalidation capture; React Native's generated stacks make that mode highly intrusive.
Set `PASEO_PROFILE_TRACE_FOCUS=1` to include focus targets, durations, and JavaScript call stacks in
the scenario report. This mode wraps `HTMLElement.focus`, so use it only for diagnosis.

For the desktop Explorer sidebar toggle, run the app against the root checkout's daemon and use:

```bash
npm run profile:explorer-toggle --workspace=@getpaseo/app
```

The harness verifies port `6768`, opens the Vorteo workspace, creates and warms the Explorer pane,
records an idle control, then measures settled and 50 ms burst Cmd+E toggles. It reports
input-to-DOM and input-to-paint latency, React commits, mounts, unmounts, and DOM mutations. Set
`PASEO_PROFILE_TRACE_PATH=/tmp/explorer-toggle.trace.json` or
`PASEO_PROFILE_CPU_PATH=/tmp/explorer-toggle.cpuprofile` for separate Chromium captures. Override
the app URL, daemon port, workspace, or server with the corresponding `PASEO_PROFILE_*` variables.

For sustained composer typing, run the paired composer-versus-textarea benchmark against a seeded
daemon:

```bash
PASEO_PROFILE_APP_URL=http://localhost:19010 \
  npm run profile:composer-typing --workspace=@getpaseo/app
```

The benchmark opens the first workspace, preserves its existing draft, and dispatches 300 printable
keys at a fixed 16 ms cadence without waiting for each key to paint. It measures renderer
`keydown` to the next paint opportunity, verifies that every character survived, alternates the
composer and plain-textarea control across three runs, then restores the original draft. The report
includes percentiles, frame coalescing, input processing, React work, long tasks, slow samples, and
Playwright dispatch lateness. Set `PASEO_PROFILE_TYPING_KEYS`, `PASEO_PROFILE_TYPING_CADENCE_MS`,
`PASEO_PROFILE_TYPING_REPEATS`, or `PASEO_PROFILE_WORKSPACE_DIGIT` to change the scenario. Optional
`PASEO_PROFILE_CPU_PATH` and `PASEO_PROFILE_TRACE_PATH` captures run separately after the latency
measurements so profiling overhead does not contaminate them.

For diff layout, two benchmarks share one corpus
(`packages/app/src/git/diff-document/benchmark-corpus.ts`: a real source file, a changelog with
600-character lines, generated code with ligature punctuation, and JSON). The node bench runs the
shared document model with the web and native measurers replaced by counters, so it reports how
many strings each backend would have to shape, which is the cost that survives the move to canvas
or Skia:

```bash
cd packages/app && npx vitest bench --project unit src/git/diff-document/model.bench.ts
```

The browser benchmark opens the same corpus as a working diff, toggles line wrap from the toolbar,
and reports pointer-down to painted latency, the longest main-thread task, and the `DiffDocument`
React commit time for cold and warm toggles, then scroll frame times in both modes:

```bash
cd packages/app && PASEO_DIFF_PERF_E2E=1 npx playwright test --project=browser \
  e2e/browser/diff-performance.spec.ts -g "toggling line wrap"
```

Set `PASEO_PROFILE_TYPING_SCENARIO=height-growth` to alternate `Shift+Enter` and printable input.
That report includes input and composer height changes plus React work grouped into composer,
stream, and ancestor/root scopes. Ancestor/root timings include descendant work because the Profiler
boundaries are nested. A printable key after an empty newline should not change either height.

### Preview Windows and Linux window controls on macOS

Desktop development can replace native macOS traffic lights with Vorteo's custom controls:

```bash
PASEO_DESKTOP_WINDOW_CONTROLS=windows npm run dev:desktop
PASEO_DESKTOP_WINDOW_CONTROLS=linux npm run dev:desktop
```

The override is rejected in packaged builds. Restart the desktop process when changing it.

### Desktop macOS compositor watchdog

macOS display sleep can leave Chromium's GPU-process display link — the vsync
source that drives frame production — stuck on a stale display. The compositor
then stops producing frames and the window looks frozen: unresponsive to clicks
and keys even though the renderer and every process stay alive. It self-recovers
after a few minutes, which is too long for a foreground app.

`setupDarwinCompositorWatchdog`
(`packages/desktop/src/window/compositor-watchdog/index.ts`) guards against
this. It polls the renderer for frame production every couple of seconds and,
after a sustained stall while the window is visible and unlocked, restarts the
GPU process so Chromium rebuilds the display link. The probe is skipped while
the screen is locked or the window is hidden or minimized, since a window
legitimately stops producing frames then.

The watchdog deliberately leaves background throttling **enabled**. Calling
`webContents.setBackgroundThrottling(false)` would keep the compositor producing
frames non-stop, pinning ProMotion displays at 120Hz forever and draining the
battery while the app is idle — so do not re-add it. The probe's visibility
guards already prevent throttling from causing a false stall.

### Desktop Linux hidden-window fallback

On Wayland (seen on ChromeOS Linux) a window created with `show: false` can sit
forever without a single compositor frame: the renderer loads and runs, but
`ready-to-show` never fires, so the window is never shown and the app looks like
it did not start while every process is alive. `showWindowWhenReady`
(`packages/desktop/src/window/show-when-ready.ts`) shows the main window when
the document finishes loading if the event has not arrived. The fallback is
Linux-only; macOS and Windows keep waiting for `ready-to-show`.

Run the startup regression on Linux with an isolated display:

```bash
xvfb-run -a npm run test:e2e:window-startup --workspace=@getpaseo/desktop
```

### Daemon logs

Check `$PASEO_HOME/daemon.log` for daemon logs. The default level is `info`; set
`PASEO_LOG_LEVEL=trace` before launching the daemon when you need full provider,
session, and agent-manager traces for stuck-state debugging.

The supervisor rotates `daemon.log`. Persisted `log.file.rotate` settings in
`$PASEO_HOME/config.json` win first. Without persisted config, the optional
`PASEO_LOG_ROTATE_SIZE` and `PASEO_LOG_ROTATE_COUNT` env vars override the
defaults. The default rotation is `10m` x `3` files everywhere.

### Outbound traffic accounting

The existing 30-second `ws_runtime_metrics` line includes `traffic`. Logical bytes
are UTF-8 JSON or binary bytes at each recipient's send attempt, after any legacy
serialization. Fan-out counts each recipient; publications and recipient candidates
are separate counters. Permission or capacity exclusions before serialization are
counted without inventing byte lengths. Attempt bytes do not establish admission,
enqueueing, transmission or receipt. The framing promise reports fulfilled or
rejected-or-failed; synchronous rejection is separate. Admission time is unknown. A local admission observer is a possible follow-up only
if these measurements show that backpressure matters. Outcome counters belong to the interval when observed,
so an outcome can describe an attempt from an earlier interval.

Transport classes distinguish direct WebSockets, relay, hub, external adapters and
routed traffic. Physical helpers report plaintext frame attempts, accepted calls, rejections and
observable local completion/error separately. Ordinary synchronous sends do not
request completion callbacks and report completion unknown. Chunk headers belong
to this layer only. Routed virtual frames have their own totals; never add them to
physical hop frames or logical payloads. Encryption, WebSocket/TLS/TCP/tailnet
overhead, retransmissions, relay control pings and forwarding outside these helpers
are excluded. These counters cannot reproduce a laptop network monitor's total.

Connection detail retains at most 256 records, including closed records until the
next flush. Top 12 contributors and an other bucket preserve aggregate accounting;
capacity overflow loses individual attribution, not aggregate bytes. Type/subtype
keys cap at 128. Client continuity uses a process-keyed opaque digest, at most 128
records and 10 minutes of idle retention. No payload, origin, address or raw
principal/client ID enters this traffic object. Continuity can be unknown after
restart, expiry or eviction. An ordinal counts prior retained connections claiming
the same authenticated principal/client key, including simultaneous connections;
it does not identify a unique tab or person.

The first 1, 5 and 10 seconds are cumulative **attempt-time** windows measured from
connection creation, including refetch responses. They do not prove reconnect
causality. Per-window counters reset on flush; cumulative burst counters last for the connection.
Burst contributors are ranked only by bytes attempted within the current flush window;
unchanged historical bursts do not displace newly reconnecting contributors.
Current and prior UTC calendar-day aggregates include bounded type and transport
attribution, process epoch and covered timestamps. Current-day totals repeat each
flush; prior-day totals follow the reduced cadence described below. Preserve day snapshots outside Git before a restart or log
rotation; join different epochs by covered interval, never sum repeated snapshots
within one epoch/day. Missing process epochs cannot be reconstructed from a short
surviving log. Do not extrapolate a one-minute sample into a day.

Connection and burst details are compact tables: `connectionFields` and `burstFields`
name each row's columns. `typeNames` maps numeric type indices back to message families.
Volume counters encode zero as `0` and nonzero values as `[count, bytes]`. Connection
rows carry the top five types plus other bytes; burst rows carry the top three types
ranked by their ten-second contribution, with per-window other bytes. `burstWindowsMs`
defines window order; each window contains `[cumulative bytes, this-flush bytes]`.
Burst type rows contain `[type index, first-1s bytes, first-5s bytes, first-10s bytes]`.
Frozen bursts are absent from ordinary connection rows and stop appearing after a
flush with no new burst bytes. Aggregate totals retain all attribution omitted by these caps.

`accountingErrors` counts observer failures over the collector's lifetime. Every public
collector operation is isolated from application sends; a failed snapshot emits only
that error counter. Physical observers cannot alter transport promise settlement.
An error means diagnostic coverage may be incomplete, not that application delivery failed.

Day rollover is UTC midnight: 4 PM Pacific Standard Time, including November, and
5 PM Pacific Daylight Time. The current day appears every flush. The retained prior
day appears at rollover and every 120 non-rollover flushes, about hourly at the normal
30-second interval. Capture rollover and those hourly snapshots outside Git; rotating
logs between them can lose the latest prior-day receipt. A lost process epoch still
cannot be reconstructed. Open idle connections refresh continuity at each flush;
closed clients retain the existing ten-minute idle expiry.

#### Bounded repeat estimates

`fullFrameRepeat` compares keyed whole-frame fingerprints for eligible provider
snapshot and timeline JSON frames no larger than 64 KiB. Matching fingerprints
indicate the same serialized bytes within retained coverage, subject to hash
collisions; they say nothing about receipt. `contentRepeatEstimate` uses provider
snapshot revisions when supplied, or a deterministic content sample that includes
timeline epoch/sequence fields. Matching revisions and samples do not establish
semantic equality. Both populations classify attempted bytes as sampled unseen,
sampled repeat or unknown. Unseen means absent from retained fingerprints, not new
to the person or client forever. Delivery to another client has independent history.

Content signatures exclude request/subscription IDs and generation/fetch timestamps.
They visit at most 256 values, with depth at most eight, using a fixed schema-field
allowlist rather than enumerating arbitrary objects. Arrays sample first, middle and
last positions; strings longer than 384 UTF-16 units sample 128 units at those
positions. Unsampled edits and fields outside that allowlist are invisible. Provider
revision signatures include scope and snapshot hash; a revision may describe content
that a not-modified reply omits. These are estimates of repeated content, not exact
avoidable-byte counts.

Before reading content, each signature reserves 4 KiB from a collector-instance 1 MiB per
second input budget; full-frame hashing reserves its exact eligible length. The
conservative reservation is not refunded. Budget, traversal or retention exhaustion,
unsupported families and binary frames remain unknown, never new. At most 128 keyed
fingerprints per client and 16,384 per collector instance are retained, with eviction counts.
Client expiry, capacity eviction and server disposal release fingerprints. Only
fingerprints, numeric counters and timestamps persist, never sampled text. Set
`TRAFFIC_NOVELTY_ENABLED` in `runtime-metrics.ts` to false to disable sampling while
keeping byte accounting. This adds no setting or wire capability.

Coverage and the sent-to-estimated-new ratio use only the comparable sampled
**attempt** population. The ratio has an explicit infinite state when all comparable
bytes repeat and an undefined state when no comparable bytes exist. Unknown bytes
are excluded from the ratio. Flush/day totals retain the populations needed to
recompute it without extrapolation; day objects omit the redundant derived ratios.

#### Capture and interpretation

The diagnostic owner should preserve representative active-work and idle captures
outside Git, recording duration, connection changes, type/transport bytes, burst
windows, sample coverage, fan-out and the existing event-loop/heap observations.
Keep the final day snapshot for every process epoch and UTC date, plus its coverage
interval. Record missing intervals rather than filling them from a brief sample.
Confirm the laptop monitor's interval, inbound/outbound directions and process/network
attribution before comparing its totals with these narrower outbound layers. Rank
traffic-reduction follow-ups only from avoidable-byte and latency evidence.

Log output is measured separately from send-path overhead. The scratch comparison
uses 18 open connections and 13 reconnects, twelve message families and full-length
connection IDs, including active bursts, a steady flush and a prior-day repeat.
Preserve the workload and before/after sizes with review evidence. Compact output
reduces repetition; it is not a guarantee that every possible capped workload fits
under 10 KB. Include log volume and snapshot/serialization cost in live acceptance.

### Git process pressure

If Git refreshes consume too much CPU, disk, or antivirus capacity, especially on Windows, reduce
the daemon-global Git process limits in `$PASEO_HOME/config.json`:

```json
{
  "daemon": {
    "git": {
      "maxProcessesPerSecond": 5,
      "maxProcessConcurrency": 4
    }
  }
}
```

Reload the daemon with `paseo reload`. Environment-variable overrides still require a restart because
the launch environment remains authoritative. Lower values reduce machine pressure but make Git-backed workspace state and
Git RPCs wait longer. See [Git process limits](data-model.md#git-process-limits) for defaults,
semantics, and environment-variable overrides.

### Agent Tool Catalog Measurement

Measure the MCP `tools/list` payload that Vorteo injects into agents with:

```bash
npm run measure:agent-tools --workspace=@getpaseo/server
```

The command reports compact JSON bytes, estimated tokens, field totals, largest
tools, and the browser-tools delta. It defaults to the agent-scoped catalog; use
`-- --scope=top-level` for the unaffiliated `/mcp/agents` shape and `-- --json`
for machine-readable output.

## Worktree starting refs

A new worktree starts from the current branch's upstream, or the local branch when it has no
upstream. This keeps unpushed local commits out of new workspaces by default. The picker collapses
identical refs; divergent local or non-origin refs remain explicit, qualified choices.

When a request names an unqualified branch such as `main` and both the local branch and
`origin/main` exist, the daemon fetches `origin/main` first. It branches from `origin/main` when
the local branch is strictly behind it, and from the local branch otherwise. A primary checkout
whose work is pushed from other worktrees never advances its own `main`, so this keeps new
workspaces from silently starting from an old commit.

The daemon sends the exact upstream ref because the remote and branch names cannot be inferred.
Worktrees retain that ref for comparisons and updates from base while exposing its branch name to
the UI. Merging into base requires a mutable local target: `origin/main` maps to local `main`, while
another remote fails closed until the worktree records an explicit local target. Older daemons omit
the optional field and retain the previous local-first behavior; older worktree metadata without the
exact ref also resolves through its stored branch name.

Worktrees inherit committed Git state only; uncommitted source-checkout changes are not copied.

## Project config file name

A directory's settings file is `vorteo.json`. Upstream Paseo's `paseo.json` keeps working, so a
repository shared with Paseo users needs no change.

- **Reading.** `vorteo.json` is used when it exists, otherwise `paseo.json`. They are never
  merged: when both exist, `vorteo.json` wins whole. The local pair follows the same rule:
  `vorteo.local.json`, otherwise `paseo.local.json`.
- **Writing.** The settings editor saves to the file it read and creates `vorteo.json` when
  neither exists. Vorteo never renames, deletes or rewrites an existing `paseo.json` on its own.
- **Changes on disk.** The daemon's cache and the stale-save check follow the file in use. A
  `vorteo.json` that appears beside a `paseo.json` is picked up on the next read, and a save
  based on the earlier read is refused as stale.
- **One resolver.** `packages/server/src/utils/paseo-config-file.ts` decides the name for every
  daemon reader and writer, including the copy seeded into a new worktree and the committed-setup
  comparison. The copy is made only when the worktree checked out neither file, so an uncommitted
  `vorteo.json` never overrides a committed `paseo.json` there. Internal names such as `PaseoConfig` keep upstream's spelling. The preview helper
  and broker in `docker/tailscale` apply the same rule; the helper still creates
  `paseo.local.json` when no local file exists, because every daemon reads that name.
- **Wire.** `read_project_config_response` carries an optional `configFileName` naming the file
  in use, or the one a first save would create. Older daemons omit it.

The sections below say `paseo.json` and `paseo.local.json`; each applies to whichever file of
the pair is in use. This repository keeps its own `paseo.json`.

## paseo.json service scripts

`paseo.local.json` holds machine-local overrides and is ignored by Git. The daemon merges each of
its `scripts` entries over the same-named entry in `paseo.json` when it runs scripts; the project
settings editor reads and writes `paseo.json` alone. Daemons that support the file advertise the
`localProjectConfig` feature, and `paseo daemon status --json` reports it. The preview helper
writes its launch wrapper there, so starting a preview never dirties a shared checkout.

`worktree.setup` and `worktree.teardown` accept either a multiline shell script or an array
of commands. Both run sequentially.

Lifecycle commands run in the worktree through a stable script shell: `bash`
resolved from `PATH` on macOS/Linux, and PowerShell with `-NoProfile` on
Windows. They inherit the daemon environment plus Vorteo's lifecycle variables;
login and interactive shell startup files are not loaded, and Bash's `BASH_ENV`
hook is unset. ACP single-string terminal commands use the same non-login Bash
behavior on macOS/Linux, but preserve their existing `cmd.exe /c` string semantics
on Windows. Service scripts are separate:
they launch in a terminal and receive the service environment described below.

Because the shell differs per platform, a lifecycle command that must run
everywhere cannot use POSIX-only syntax — `VAR=1 cmd` env prefixes, `$VAR`
expansion, `cp`/`rm`, or a `./scripts/*.sh` entrypoint all fail under PowerShell,
and `bash` is not guaranteed to exist on Windows. Put that logic in a Node script
that reads what it needs from `process.env` and invoke it as
`node ./scripts/<name>.mjs`. This repo's own setup does exactly that in
`scripts/seed-worktree-dev-state.mjs` and `scripts/seed-ios-native-cache.mjs`.

```json
{
  "worktree": {
    "setup": "npm ci\ncp \"$PASEO_SOURCE_CHECKOUT_PATH/.env\" .env\nnpm run db:migrate",
    "teardown": "npm run db:drop || true"
  }
}
```

Every `scripts` entry with `"type": "service"` receives these environment variables:

| Variable                    | Value                                                                                                                     |
| --------------------------- | ------------------------------------------------------------------------------------------------------------------------- |
| `PASEO_SERVICE_<NAME>_URL`  | Proxied URL for a declared peer service. Prefer this for peer discovery; it survives peer restarts.                       |
| `PASEO_SERVICE_<NAME>_PORT` | Raw ephemeral port for a declared peer service. Use only as a bypass escape hatch; it can go stale if that peer restarts. |
| `PASEO_URL`                 | Self alias for `PASEO_SERVICE_<SELF>_URL`.                                                                                |
| `PASEO_PORT`                | Self alias for `PASEO_SERVICE_<SELF>_PORT`.                                                                               |
| `HOST`                      | Bind host for the service process.                                                                                        |

Service proxy hostnames use the double-dash shape: `web--feature-auth--project.localhost` or, on the default branch, `web--project.localhost`. Optional public aliases use the same leftmost label under the configured public base host.

`<NAME>` is normalized from the script name by uppercasing it, replacing each run of non-`A-Z0-9` characters with `_`, and trimming leading or trailing `_`. For example, `app-server` and `app.server` both normalize to `APP_SERVER`; that collision fails at spawn time with an actionable error.

`PORT` is not injected by default. If a framework requires `PORT`, set it in the command:

```json
{
  "scripts": {
    "web": {
      "type": "service",
      "command": "PORT=$PASEO_PORT npm run dev:web"
    }
  }
}
```

Service ports use OS ephemeral allocation by default. Set `worktrees.servicePorts` in
`$PASEO_HOME/config.json`, or replace it for one project with `worktree.servicePorts` in
`paseo.json`. The block accepts an inclusive `range` such as `"3000-4000"` or a `portScript`
executable. Since `portScript` is executed directly without a shell, it must point to a real executable (e.g., a binary or a script with a proper shebang like `#!/bin/sh`) rather than an inline shell command or shell pipeline. For inline shell commands or pipelines, wrap them in a small script. `portScript` runs in the workspace directory with four arguments: service name,
workspace ID, branch name, and worktree path. A missing branch is passed as an empty string. The same
values are available as `PASEO_SCRIPTNAME`, `PASEO_WORKSPACE_ID`, `PASEO_BRANCH_NAME`, and
`PASEO_WORKTREE_PATH`. The script must print one valid TCP port. Vorteo trusts the external allocator,
so the port may already be bound. `portScript` takes precedence when both values are present.

## Bundled daemon web UI

> The user-facing guide for this feature (enabling it, reverse proxy, TLS, tunnels, security) lives at [public-docs/web-ui.md](../public-docs/web-ui.md). This section is the contributor/build reference: how the artifact is produced, bundled, and excluded from desktop packaging.

The daemon can optionally serve the browser web client from the same HTTP server. This is disabled by default.

Enable it in persistent configuration:

```bash
paseo daemon config set features.webUi.enabled true
paseo daemon start
```

Or set the environment variable:

```bash
PASEO_WEB_UI_ENABLED=true paseo daemon run
```

Or persist it in `config.json`:

```json
{
  "features": {
    "webUi": {
      "enabled": true
    }
  }
}
```

When enabled, opening the daemon HTTP origin (for example `http://localhost:6767/`) serves the web app. The same HTTP server continues to serve `/api/*`, `/mcp/*`, `/public/*`, the WebSocket upgrade, and service-proxy routes. Static files load without daemon bearer auth; API and WebSocket calls still enforce auth.

The served app auto-bootstraps a connection to the same origin, so opening `http://localhost:6767/` directly usually skips the Add Host step.

Build the artifact for packaging or measurement with:

```bash
npm run build:daemon-web-ui
```

This exports the normal browser web app (not the Electron-flavored desktop renderer) and copies it into `packages/server/dist/server/web-ui`, precompressing `.html`, `.js`, `.css`, and JSON assets as `.br` and `.gz`.

Measured bundle size for a standard Expo web export:

- raw: 10.77 MiB
- gzip: 2.55 MiB
- brotli: 1.93 MiB

The desktop-managed daemon disables the bundled web UI by default (`PASEO_WEB_UI_ENABLED=false`) because the desktop app already ships the renderer as `app-dist`. Shipping the same assets again inside `@getpaseo/server` would duplicate the ~10.8 MiB install. Desktop packaging also excludes `node_modules/@getpaseo/server/dist/server/web-ui/**` from the packaged app.

## Built workspace packages

Package imports resolve through package exports to compiled `dist/` output, not sibling `src/` files. This is true in local dev and in published packages: the app, daemon, CLI, and SDK consumers should all exercise the same runtime paths.

`npm run dev:server` builds the server-side workspace packages once, then keeps `@getpaseo/protocol` and `@getpaseo/client` fresh with TypeScript watch builds while the daemon runs. If you change protocol schemas or client code outside that watch workflow, rebuild the producer before trusting runtime behavior.

Use the named root build targets instead of remembering workspace dependency chains:

```bash
npm run build:client       # protocol, Relay, then client
npm run build:server-deps  # client build, then highlight and plugin
npm run build:server       # server-deps -> server -> cli
npm run build:app-deps     # highlight, client build, plugin, then expo-two-way-audio
```

Use `npm run build:server` whenever you have changed any daemon/server-facing package and need clean cross-package types or runtime behavior.

The Host release installer runs `build:server` before `build:app-deps:after-server` and `build:daemon-web-ui:after-app-deps`. The server build compiles protocol, Relay, client, highlight and plugin. Keep app-only dependencies in both app dependency targets. The web targets share the same Expo export. Approved Host source updates can reuse these outputs when both the configured preparer and the target snapshot support it. See [reviewed source updates](execution-installation.md#reviewed-source-updates).

The app Metro config disables Watchman and uses Metro's node crawler for exports. Keep that invariant unless you have verified production app exports on machines with and without Watchman installed; distro Watchman builds can differ in capabilities and change Metro's crawl behavior.

For tighter loops, you can rebuild a single workspace:

- Changed `packages/protocol/src/*` or `packages/client/src/*`: `npm run build:client`.
- The pre-commit hook runs `scripts/ensure-fresh-declarations.mjs` before typecheck. It rebuilds protocol, or the client chain, only when their sources are newer than the last successful build's stamp, so a branch switch no longer fails the hook on stale declarations.
- Changed `packages/server/src/*`, `packages/cli/src/*`, `packages/relay/src/*`, or `packages/highlight/src/*`: `npm run build:server`.
- Changed app build dependencies: `npm run build:app-deps`.

## Dependency patches

`patches/*.patch` are applied by `scripts/postinstall-patches.mjs` on every install. A patch only
runs when its package is actually present, so add the package to that script's `patchedPackages`
list when you introduce a new patch — otherwise the file sits in `patches/` and never applies.
patch-package cannot apply a patch that changed after an earlier version was applied, so the
script removes that package and fails the install; the next `npm install` reinstalls it clean
with the current patch. Regenerate a patch with `npx patch-package <package>` after editing `node_modules/<package>`, and
patch every build the consumers use: Metro resolves the `react-native` field of a package
(`src/*.ts` for `react-native-svg`), while Node and Vitest resolve `main`/`module`
(`lib/commonjs`, `lib/module`). Patching only `lib/` leaves the app bundle unfixed.

## Dependency overrides and workspace tooling

Root `package.json` `overrides` pin one Expo SDK across the tree (`expo`, `expo-router`,
`react-native`, …). npm does not apply those overrides to packages it places under a
workspace's own `node_modules`. When `expo-module-scripts` was declared in
`packages/expo-two-way-audio`, npm nested it there and its `jest-expo` peer `expo@*` resolved to
a second, newer Expo SDK and React Native: 200+ duplicate packages nothing imported (#7730).
Declare tooling that peer-depends on `expo` or `react-native` in the root `devDependencies`,
where the overrides apply; workspace scripts still find the binary through the root
`node_modules/.bin`.

## Dependency signature audit

The required `lint` job runs `npx --yes npm@11.19.1 audit signatures`. The install still
uses the npm bundled with Node 22. The audit uses an exact client version because npm
10.9.9's bundled pacote 19.0.2 rejects valid keyless provenance before cryptographic
verification. npm 11.19.1's pacote 21.5.1 corrects that guard while retaining registry
signature, attestation subject, certificate and transparency-log verification.

### Diagnosis of issue 210

**Supported conclusion: a deterministic npm client defect for provenance-only responses.**
The captured `pkijs@3.4.3` response reproduces the reported error in npm 10.9.9 even with
the current registry keys. This establishes the client defect; it does not establish the
exact response seen by every historical runner. The historical variation is consistent
with different cached attestation responses, but the retained logs cannot prove that
cause or exclude other service variation. See [issue 210](https://github.com/terran-labs/vorteo/issues/210).

All 14 inspected lint attempts report Node 22.23.4 and npm 10.9.9 in `setup-node` output.
Times below are the first signature error or successful verification summary, in UTC.
“Success” means the lint job succeeded, not the entire workflow.

| Run and attempt                                                                                           | Head           | Audit result time            | Node / npm       | Lint result | Runner region  |
| --------------------------------------------------------------------------------------------------------- | -------------- | ---------------------------- | ---------------- | ----------- | -------------- |
| [41945083208, attempt 1](https://github.com/terran-labs/vorteo/actions/runs/41945083208/job/126980370136) | `821f751b89d2` | 2026-11-05T01:21:30.2289566Z | 22.23.4 / 10.9.9 | failure     | westus2        |
| [41945083208, attempt 2](https://github.com/terran-labs/vorteo/actions/runs/41945083208/job/127039312533) | `821f751b89d2` | 2026-11-05T04:00:07.3995903Z | 22.23.4 / 10.9.9 | success     | eastus         |
| [41979447220, attempt 1](https://github.com/terran-labs/vorteo/actions/runs/41979447220/job/127087523508) | `90a2b7d1173f` | 2026-11-05T07:11:53.1882192Z | 22.23.4 / 10.9.9 | failure     | westus2        |
| [41979447220, attempt 2](https://github.com/terran-labs/vorteo/actions/runs/41979447220/job/127105813485) | `90a2b7d1173f` | 2026-11-05T07:15:17.1310741Z | 22.23.4 / 10.9.9 | success     | us-west-2      |
| [42336228120, attempt 1](https://github.com/terran-labs/vorteo/actions/runs/42336228120/job/128297608811) | `8832f8ff7944` | 2026-11-07T04:22:47.1274326Z | 22.23.4 / 10.9.9 | failure     | westus2        |
| [42336228120, attempt 2](https://github.com/terran-labs/vorteo/actions/runs/42336228120/job/128307060876) | `8832f8ff7944` | 2026-11-07T05:08:08.7603033Z | 22.23.4 / 10.9.9 | success     | centralus      |
| [42337510337, attempt 1](https://github.com/terran-labs/vorteo/actions/runs/42337510337/job/128299238034) | `9135fde072ff` | 2026-11-07T04:55:36.3428598Z | 22.23.4 / 10.9.9 | failure     | westus2        |
| [42337510337, attempt 2](https://github.com/terran-labs/vorteo/actions/runs/42337510337/job/128309099628) | `9135fde072ff` | 2026-11-07T05:09:17.1108403Z | 22.23.4 / 10.9.9 | success     | eastus         |
| [42337675645, attempt 1](https://github.com/terran-labs/vorteo/actions/runs/42337675645/job/128305208039) | `b062806404f4` | 2026-11-07T04:57:07.0898918Z | 22.23.4 / 10.9.9 | failure     | westus2        |
| [42337675645, attempt 2](https://github.com/terran-labs/vorteo/actions/runs/42337675645/job/128310753304) | `b062806404f4` | 2026-11-07T05:24:57.1626804Z | 22.23.4 / 10.9.9 | success     | westus3        |
| [42352579393, attempt 1](https://github.com/terran-labs/vorteo/actions/runs/42352579393/job/128343814211) | `26dd6477ee62` | 2026-11-07T07:48:12.1163823Z | 22.23.4 / 10.9.9 | success     | centralus      |
| [42353229541, attempt 1](https://github.com/terran-labs/vorteo/actions/runs/42353229541/job/128345746054) | `26dd6477ee62` | 2026-11-07T07:58:00.4558156Z | 22.23.4 / 10.9.9 | failure     | westus2        |
| [42357832190, attempt 1](https://github.com/terran-labs/vorteo/actions/runs/42357832190/job/128359849821) | `f18f5185646d` | 2026-11-07T09:03:26.3719631Z | 22.23.4 / 10.9.9 | failure     | westus2        |
| [42357832190, attempt 2](https://github.com/terran-labs/vorteo/actions/runs/42357832190/job/128365080990) | `f18f5185646d` | 2026-11-07T09:27:42.2807664Z | 22.23.4 / 10.9.9 | success     | southcentralus |

Each failing attempt prints these first two error lines and exits before oxlint:

```text
npm error code EMISSINGSIGNATUREKEY
npm error pkijs@3.4.3 has attestations but no corresponding public key(s) can be found
```

Each passing attempt reports 2,682 verified registry signatures and 378 verified
attestations. Six runs passed on attempt 2 at the same head. The merge-group reference
42352579393 passed at the same head as failing run 42353229541. All seven failures ran in
`westus2`; none of the seven passes did. That correlation does not identify a particular
CDN response. No CI rerun was requested for this investigation.

### Registry response and trust sources

On 2026-11-07 at 10:04:49Z, the public endpoints returned:

- [Package metadata](https://registry.npmjs.org/pkijs/3.4.3): two registry signatures,
  both using `SHA256:DhQ8wR5APBvFHLF/+Tc+AYvPOdTpcIDqOhxsBHRwC7U`, with integrity
  `sha512-V9kOzaItwDgqlryhXysQsAXUEKi5O7kqWUaP3dXI7MLvkPqWWMb4wVb1QAtmEDCKI+XIAINsZoNKMFF7sZb1eg==`.
- [Attestations](https://registry.npmjs.org/-/npm/v1/attestations/pkijs@3.4.3): one
  `https://slsa.dev/provenance/v1` bundle, DSSE signature `keyid: ""`, with an embedded
  certificate and transparency-log material. There was no keyed publish attestation.
  The response had `CF-Cache-Status: HIT`, `Age: 1458641`, `Content-Length: 10871`,
  `Cache-Control: public, max-age=31557600` and a `cf-ray` suffix of `SEA`.
- [Registry keys](https://registry.npmjs.org/-/npm/v1/keys):
  `SHA256:jl3bwswu80PjjokCgh0o2w5c2U4LhQAE57gj9cz1kzA`, expired 2025-01-29, and
  `SHA256:DhQ8wR5APBvFHLF/+Tc+AYvPOdTpcIDqOhxsBHRwC7U`, with no expiry. The latter
  matches both package signatures. The keyless bundle references neither registry key.

The [npm 10.9.9 verifier](https://github.com/npm/cli/blob/v10.9.9/lib/utils/verify-signatures.js)
first requests `registry.npmjs.org/keys.json` from Sigstore TUF. Only a missing TUF target
falls back to `/-/npm/v1/keys`. Therefore the registry key endpoint alone does not prove
which keys CI used. For keyed publish attestations, pacote finds the matching registry
key and checks its validity at the transparency-log integration time. For keyless
provenance, `sigstore.verify` uses the bundle's certificate and Sigstore trust material,
without a registry-key selector.

In [pacote 19.0.2](https://github.com/npm/pacote/blob/v19.0.2/lib/registry.js), the pre-loop
guard filters out empty key IDs, then throws whenever `attestationRegistryKeys` is empty.
A provenance-only bundle therefore fails before certificate verification, even when all
registry signing keys are present. In [pacote 21.5.1](https://github.com/npm/pacote/blob/v21.5.1/lib/registry.js),
the guard throws only when `attestationKeyIds.length > 0 && !attestationRegistryKeys.length`.
The loop still rejects unknown keyed signatures, expired keys, mismatched package
subjects or integrity, and failed Sigstore verification. npm 10.9.10 still has the old guard.

No retained lint log includes attestation or key response bodies, HTTP cache headers,
or the selected TUF target. The inspected runs have no lint diagnostic artifact; the
passing merge-group run has only browser results and built server files. Current responses
cannot reconstruct the historical ones. In particular, we cannot claim every failing run
received the captured provenance-only response, or that every passing run received a
keyed publish attestation. The earlier explanation that retries pass only by changing CDN
edges was stronger than the available evidence supports.

### Configuration and cache

[CI configuration](../.github/workflows/ci.yml) supplies Node `22` and `cache: npm` to
`actions/setup-node@v4`, resolved in these logs to commit
`49933ea5288caeca8642d1e84afbd3f7d6820020`. Its
[cache implementation](https://github.com/actions/setup-node/blob/49933ea5288caeca8642d1e84afbd3f7d6820020/src/cache-utils.ts)
asks `npm config get cache`; every retained lint log resolves that to the runner's
`~/.npm`. The restored key includes OS, architecture, package manager and lockfile hash.
All attempts restored a cache hit, and each failed/passing pair used the same key:

| Runs                                  | Cache key suffix after `node-cache-Linux-x64-npm-`                 |
| ------------------------------------- | ------------------------------------------------------------------ |
| 41945083208, 41979447220              | `5d84585e237e642f57851535dc3665b53077fe369de06d284895c8da19ddb52f` |
| 42336228120, 42337510337, 42337675645 | `4edfd42ea30ff60f19cc2ed973d9af23087018b6f536a87e14654d5f7566f07d` |
| 42352579393, 42353229541, 42357832190 | `c6ab1a61539edf0b6488003ec7cb1796d4097d8bc871c6a167ca97846f76058f` |

There is no tracked `.npmrc`. The workflow does not set a registry URL or npm config
environment variables. [setup-node](https://github.com/actions/setup-node/blob/49933ea5288caeca8642d1e84afbd3f7d6820020/src/main.ts)
only writes registry authentication configuration when `registry-url` is supplied, which
this job does not do. Runner user/global config contents were not logged, so their exact
contents cannot be recovered. [npm-retry](../scripts/npm-retry.mjs) inherits the environment
and invokes `npm ci`; it does not change config, clear caches or wrap the audit command.

npm's cache contains HTTP data and its `_tuf` trust cache. npm-registry-fetch uses default
HTTP cache semantics unless configured otherwise; pacote passes the same options to the
attestation fetch. A restored cache can therefore affect response freshness, but an old
registry-key response cannot repair or cause the empty-key-ID guard on this captured
bundle: no registry key can match an empty list. Identical cache keys and client versions
also do not explain the historical pass/fail difference by themselves. Fresh isolated
cache tests reproduce the defect, so clearing CI caches is not a supported remedy.

### Bounded remedy and verification

The audit command pins npm 11.19.1, whose declared Node support is
`^20.17.0 || >=22.9.0`, including CI's 22.23.4. Like the existing `npx lockfile-lint`
invocation, it uses npm's package acquisition. The exact version removes tag drift;
it does not add a repository-pinned acquisition hash. The inspected
[npm 11.19.1 tarball](https://registry.npmjs.org/npm/-/npm-11.19.1.tgz) has registry integrity
`sha512-ztsxKxt/kkIaAs+2i0GU6I+DRmUdrNasxTZKJe9TCdSjKxlhah/4r/hl5ygMD6XAg1qZ9c2TNomR4qgOydp10g==`.
No custom trust source, package replacement, cache purge, retry loop or ignored failure
is introduced. Registry and attestation verification remain enabled.

Controlled tests use the captured package, attestation and key responses through a local
registry fixture with an installed one-package tree and fresh per-case caches. On Node
22.23.4, the actual npm CLI gives these exit statuses:

| Input                                                     | npm 10.9.9                | npm 11.19.1                   |
| --------------------------------------------------------- | ------------------------- | ----------------------------- |
| Original keyless provenance and valid registry signatures | 1, `EMISSINGSIGNATUREKEY` | 0                             |
| Damaged registry signature                                | 1                         | 1, invalid registry signature |
| Damaged provenance signature                              | 1                         | 1, invalid attestation        |
| Unknown nonempty attestation key ID                       | 1                         | 1, `EMISSINGSIGNATUREKEY`     |
| Missing registry signature                                | 1                         | 1, missing registry signature |

The fixture preserves the real cryptographic verifiers and Sigstore trust update. The
new client verifies the captured keyless certificate chain and transparency-log evidence;
negative cases establish CLI failure, not merely internal error collection.

The exact `npx --yes npm@11.19.1 audit signatures` command also passed on the local
installed dependency tree under Node 22.23.4, verifying 2,676 registry signatures and 373
attestations. Those local counts differ from the historical Linux CI tree. Raw logs and
fixture workspaces stay outside Git. This diagnosis does not claim that the package was
compromised or that historical registry service behavior has been reconstructed.

## ACP provider catalog versions

The in-app ACP provider catalog pins package-runner entries (`npx`, `npm exec`,
and `uvx`) to exact package versions. Run the drift checker regularly — and
before releases — so catalog installs do not sit on stale agent versions:

```bash
npm run acp:version-drift        # report stale/non-exact package pins
npm run acp:version-drift:check  # same, exits non-zero on drift
npm run acp:version-drift:update # rewrite catalog pins to latest exact versions
```

The checker updates only package-runner catalog entries. Providers that use a
preinstalled binary such as `opencode acp`, `cursor-agent acp`, or `goose acp`
are reported as skipped because their versions are owned by the user's local
install.

## CLI reference

Use `npm run cli` to run the in-repo CLI from source (`npx tsx packages/cli/src/index.ts`). The script wraps the CLI with `scripts/dev-home.sh`, so it automatically uses this checkout's `.dev/paseo-home` and dev daemon endpoint unless you pass an explicit override. The globally installed `paseo` binary on macOS is a symlink into the installed Vorteo desktop app, not this checkout — use it to drive the desktop's built-in daemon, but use `npm run cli` when you want to talk to the CLI you are editing.

Canonical automation uses `paseo project create/ls/rename/delete`, `paseo workspace create/ls/rename/archive`, `paseo heartbeat create/update/delete`, and the full `paseo schedule` group. MCP heartbeat automation is intentionally smaller: create and delete only. Detach remains an explicit user lifecycle action rather than an agent tool. `paseo run --new-workspace local|worktree` composes workspace creation with agent creation. The old `paseo worktree` and `paseo run --worktree` forms are hidden compatibility aliases.

```bash
npm run cli -- ls -a -g              # List all agents globally
npm run cli -- ls -a -g --json       # Same, as JSON
npm run cli -- inspect <id>          # Show detailed agent info
npm run cli -- logs <id>             # View agent timeline
npm run cli -- agent open <id>       # Focus an existing agent in Vorteo Desktop
npm run cli -- daemon status         # Check daemon status
npm run cli -- clone owner/repo --dir ~/workspace # Clone GitHub repo and register project
```

Use the global `--host` option to point the CLI at a different daemon:

```bash
npm run cli -- --host localhost:7777 ls -a
npm run cli -- --host ssh://user@host ls -a
```

Set `PASEO_HOST` to use the same target across invocations. An explicit
selector overrides both environment selectors. With both `PASEO_HOME` and `PASEO_HOST` set, pass an explicit selector. See [CLI target selection](../public-docs/cli.md#select-one-daemon).

In an SSH URI, the URL port is the SSH server port. The remote daemon defaults to `127.0.0.1:6767`; use `?daemonPort=7777` to override it. The transport runs non-interactively through the local OpenSSH client and never installs, starts, or configures the remote daemon. User-facing setup and troubleshooting live in [public-docs/connectivity.md](../public-docs/connectivity.md#ssh).

Desktop integrations can focus an existing agent without creating one or
sending a message. Use `paseo://h/<server-id>/agent/<agent-id>`, or run
`paseo agent open <agent-id>`. The CLI reads the local daemon's server ID by
default; pass `--server <server-id>` when targeting another server.

## Agent state

Agent data lives at:

```
$PASEO_HOME/agents/{cwd-with-dashes}/{agent-id}.json
```

Find an agent by ID:

```bash
find $PASEO_HOME/agents -name "{agent-id}.json"
```

Find by content:

```bash
rg -l "some title text" $PASEO_HOME/agents/
```

## Provider session files

Get the session ID from the agent JSON (`persistence.sessionId`), then:

**Claude:**

```
~/.claude/projects/{cwd-with-dashes}/{session-id}.jsonl
```

**Codex:**

```
~/.codex/sessions/{YYYY}/{MM}/{DD}/rollout-{timestamp}-{session-id}.jsonl
```

<a id="builds-gate-marker"></a>

## Heavy-job queue

Run heavy work through one machine-wide slot: server or web builds, full typechecks, dependency installs, browser suites and whole-package or coordinator bootstrap, renewal or restart suites. Focused single-file tests do not need it.

```sh
node scripts/heavy-job.mjs run --label "server build" -- npm run build:server
node scripts/heavy-job.mjs run --priority low --label "full typecheck" -- npm run typecheck
node scripts/heavy-job.mjs status
```

- **Foreground commands only.** Builds, typechecks and test runs must stay in the original job process group. Commands that daemonize or move descendants into another session or group, including `setsid()`, are outside this contract. The slot is released when the original group ends; escaped descendants do not retain it.
- **Status counts commands.** Compatibility guards stay on disk for old callers, but status groups them with their originating ticket into one row. If the wrapper dies, the row shows the surviving child ownership.
- **One at a time.** Tickets order the waiters; an atomic rename of a populated ownership directory grants the slot. Late ticket publication cannot displace a running job. Finished jobs remove their claim, and waiters recover claims whose owner process exited without a timeout that could evict a stalled live owner. Cleanup removes only the observed owner's entry, so concurrent recovery cannot remove a successor's claim. No per-thread grant from the build role is needed, and spare agent capacity is not build capacity.
- **Priority, then arrival.** `run --priority low|normal|high`, `--priority=<value>` or `VORTEO_HEAVY_PRIORITY` sets a waiter's class; the argument wins and the default is normal. An unknown value, a repeated `--priority` or another `--priority`-like option exits 2. `urgent` is reserved and refused from either source. Waiters go by class, then arrival, then pid. A priority only reorders waiters: a running job is never displaced, and guards, the build role's live gate marker and the memory guard still come first.
- **Use high sparingly.** Normal waiters, from old and new copies of the script alike, stay strictly first come, first served, but every declared high job goes ahead of them. A sustained stream of high jobs delays normal and low work for as long as it lasts; nothing bounds that wait.
- **Low ages into normal.** A low waiter becomes normal after 20 minutes and keeps its arrival time, so it then sorts by arrival among normal tickets. Normal never ages, and high is reached only by declaration. Copies of the script from before priorities do not age anything; their tickets are normal already.
- **The filename is the order.** A normal ticket keeps the name `<arrival>-<pid>.json`. High and the reserved urgent class add a `+` prefix, which sorts after the `!` guards and before any arrival time; low adds `low-`, which sorts after. Copies of the script from before priorities sort the same directory by name, so they see the same order, and their tickets count as normal. A waiter changes class with one atomic rename of its own ticket. A reader that finds a listed ticket gone lists the directory again, and a waiter checks that it is still first immediately before it claims the slot.
- **Oldest callers keep arrival order.** A caller on the 3 November protocol takes no slot claim and may start once it has seen itself first. While such a ticket is live and unstarted, a high waiter that arrived after it waits under its normal name, and a low waiter does not age past it.
- **Nested installs inherit the variable.** A queued dependency install reads the caller's `VORTEO_HEAVY_PRIORITY`. An invalid or `urgent` value there makes every queued install exit 2 until it is corrected or unset.
- **Recorded, not enforced.** Each ticket records the declared `priority` and `prioritySource: "declared"`, and `status` prints the current class, whether it aged from low, and the source. Every caller runs as the same user, so nothing prevents a process from writing a ticket under any name; a live hand-written urgent ticket holds other waiters back until its process ends. `status` marks a priority this script could not have written, such as urgent or an unknown source, as unverified.
- **Legacy rollout.** New callers publish an earliest ticket that old callers honor and wait for old jobs already marked running. An old caller paused after its final queue check can still launch after a guard appears. This window ends as old worktrees pick up `main` and their finite jobs finish; fresh CI checkouts use one version. Claims record boot and process-start identity. A child starts only after its process-group ownership is published, so killing its wrapper does not free the slot.
- **Build role gate first.** While the build role runs an install gate, it writes `~/.local/share/vorteo-host/state/builds-gate-running.json` with the gate's `tip`, `startedAt` and `pid`. A marker with a live `pid` holds the slot ahead of every ticket; the build role runs the gate's own heavy steps through the queue too.
- **Memory guard, not load.** The holder starts only when memory allows. Critical macOS memory pressure, under 10% free memory, or swap-outs above 1 MiB/s defer the start, and the reason is printed. Load average is ignored: the Dev virtual machine, the Host daemon and indexing keep it high on an otherwise healthy machine. Routine "warn" pressure does not defer.
- **Background priority.** The job runs under `taskpolicy -b nice -n 10` on macOS and `nice -n 10` elsewhere, so it uses efficiency cores and throttled I/O while agents, the Dev machine and the interface keep priority.
- **Bounded tests.** The queue sets `VITEST_MAX_WORKERS=2` and `E2E_WORKERS=1` unless the caller already set them.
- **Nested callers.** A job's commands see `VORTEO_HEAVY_JOB=1`. A dependency install that finds it runs at once instead of waiting for the slot its own job holds.
- **Status file.** Every run keeps `heavy-job-status.v1` in the queue directory current for the Build queue card: the running job, then the waiters in grant order, each with its label, arrival and start times, process, the Vorteo thread that started it (`PASEO_AGENT_ID`, now recorded on the ticket) and why it waits, including the memory guard's reason while it holds the first waiter back. It is replaced atomically on arrival, at each waiter poll, after a job starts, at exit and when a Factory gate reservation starts, binds a container, or ends, and an idle queue leaves it with no jobs. A failed write never fails a job. The name has no `.json` suffix, so no copy of the script mistakes it for a ticket. `node scripts/heavy-job.mjs status --json` prints the same document. The daemon reads the file without running the script. It keeps a Factory recovery row while its marker holds the slot, even if the previous owner has exited. It refuses a file with a time out of range or in the future, ignores a file written before the computer last started and shows process-backed rows only when the saved UTC start time matches a live process or a verified foreground group. The Builds install gate also needs its matching marker. The gate marker producer is outside this repository. A readable marker with an interpretable start time is checked against the process identity. The PID must refer to a process that started no later than the marker's `startedAt`. Rewriting the marker hides the row until the next snapshot. A PID-only marker, an unparseable start time or an unavailable process start retains the prior PID check while that same marker is present. On Linux, the writer and reader must also share a PID namespace. A job without verifiable identity is omitted from a new snapshot. Older snapshots that contain no identity fields still use PID liveness until supported queue writers are updated. If the daemon cannot read the process table, the card shows the reason.

- **Refresh timing.** The Build queue polls. With the card open on an active queue, readings can be about 7 seconds old. A folded card or an idle queue can be about 17 seconds behind. When there is no status file yet or the file predates the last system boot, the first job can take about 62 seconds to appear. These figures assume polling is active and reads complete promptly.

On the Host, the queue defaults to `~/.local/share/vorteo-host/state/heavy-jobs`. In the managed Dev container, it defaults to `/home/paseo/.local/share/vorteo-host/state/heavy-jobs` in the Dev home. They are separate queues. `VORTEO_HEAVY_QUEUE_DIR` overrides the default within an environment.

A machine whose heavy work goes through a different queue can show that queue in the Build queue card instead. That queue writes the same "heavy-job status v1" document (`packages/protocol/src/heavy-jobs.ts`) to a file, and an optional private `heavy-jobs.json` in the daemon's home (`$PASEO_HOME`) names it: `{ "statusFile": "/absolute/path/heavy-job-status.v1" }`. The settings file and the status file it names must both belong to the daemon's user and not be writable by others; a refused settings file shows its reason in the card. The daemon only reads the named path, and refuses a symlink, anything that is not a regular file, a file over 1 MiB and anything that is not a status document. Without the settings file the daemon reads the queue directory above. An environment with no status file at all shows nothing, and the card stays hidden until some connected environment has one.

The tracked installation source-update builders run under coordinator admission and invoke npm directly. The [Host builder](../scripts/prepare-installation-update.mjs) and [Dev builder](../scripts/installation-container-runtime.mjs) do not acquire a heavy-job slot on their own. The build role can queue its separate validation commands.

#### Recover a native Factory gate slot

On the Host, run `node scripts/heavy-job.mjs status` from the checkout with recovery support. A Factory gate row reports the owner PID, guard PID, container ID, record age and Docker engine. Status prints the recovery command and a confirmation for that exact observation. Use the same queue directory override, if any, and substitute the absolute Docker binary and Unix socket paths from the Host's Factory gate executor configuration. Use the original engine, even if another Docker engine is available. The command only checks Docker and clears a verified marker. It does not stop or remove containers.

The daemon and the operator path use Docker's successful filtered container listing as evidence of absence. Docker inspect can return an error both for an unknown container and for an unavailable engine. A successful empty list on the original engine permits recovery. An unavailable or different engine, a surviving container, active daemon ownership, or a changed record keeps the marker. Rerun status after a change to obtain a new confirmation.

A damaged regular marker becomes eligible after ten seconds. First verify which engine was configured for the gate, then pass its engine ID as `--engine` along with the original socket. Recovery requires that engine to answer, no live wrapper in the slot, and an empty list of Factory gate containers. The guard stays in place until the exact marker is cleared. If a bind fails after writing the marker, the marker can exist even though the gate never started.

If the original engine was retired or replaced, the automated command cannot clear even an intact marker. A nonregular marker, such as a symlink or directory, also requires manual recovery. An engine outage by itself is insufficient evidence. Wait for that engine to answer or verify that it was decommissioned.

1. Coordinate with the build role so no one starts a gate or runs another recovery during these checks. Identify the exact `.factory-heavy-run` entry in the affected queue directory, including any queue directory override. Inspect the entry itself without following symlinks.
2. Inventory all local Docker engines that can host a Factory gate. Verify that every engine answers successfully and has no Factory gate container, including stopped containers. Check for both the recorded container ID, when available, and names beginning with `vorteo-factory-gate-`. Verify that no live wrapper holds the affected slot, using process identity as well as PID. If any engine, wrapper, or marker identity remains unresolved, leave the marker in place.
3. Once those checks pass, recheck that the marker is the same entry. Remove only that exact entry. For a symlink, remove the link itself. For a directory, remove it only if empty. If the entry changed, leave it in place and start the checks again. Verify that the guard exits on its own and status no longer reports the marker before resuming work.

**Before rolling back to queue code that predates the native gate marker, verify that no `.factory-heavy-run` exists in the affected queue directory.** If one remains, finish the native gate or recover the exact marker while the current code is still available. Let its guard exit normally before rollback. Older queue code cannot use the marker as a fence.

## Testing with Playwright MCP

Point Playwright MCP at the running Expo web target. For root checkout dev, `npm run dev:app` reserves `http://localhost:8081`. For Vorteo-managed worktree app services, use the service URL or port shown by Vorteo for that worktree.

Do NOT use browser history (back/forward). Always navigate by clicking UI elements or using `browser_navigate` with the full URL — the app uses client-side routing and browser history breaks state.

## Chromium in the development container

New container builds include Chromium's Debian libraries and fonts. From a source checkout, install the matching Playwright browser with `npx playwright install chromium`, then run `npm run browser:check`. The check launches both headless Chromium variants, renders text, clicks a control and saves screenshots to a temporary directory. Pass an output directory with `npm run browser:check -- <directory>`.

For an existing Debian 12 container missing those libraries, run `npm run browser:setup` from the checkout. It downloads packages from the configured signed Debian repositories and extracts them into your user cache without root access or a daemon restart. It preserves the original Chromium executables beside their launchers and wraps them to use the cached libraries and fonts. Unknown launchers are rejected. Run setup again after Playwright installs a new browser revision; use `python3 scripts/setup-browser-runtime.py --refresh` to refresh libraries.

The setup script honors `XDG_CACHE_HOME` and `PLAYWRIGHT_BROWSERS_PATH`; use `--cache <directory>` for a nonstandard browser cache. This repair is specific to Debian 12. On other systems use Playwright's platform installer, `npx playwright install --with-deps chromium`.

## App web deploys

`packages/app` exports a single-page Expo web app and deploys the `dist/`
directory to Cloudflare Pages with `npm run deploy:web --workspace=@getpaseo/app`.

PWA install metadata lives in `packages/app/public/manifest-vorteo-<hash>.json`.
`packages/app/public/index.html` selects the manifest for the saved theme
and shows the themed emblem before the startup diagnostics finish loading.
Keep the install icons in `public/` so
Cloudflare serves them from stable root URLs after `expo export`.

Published web builds register the content-hashed worker in
`packages/app/public/push-worker-<hash>.js` (`WEB_PUSH_WORKER_URL` in
`packages/app/src/web-push/browser.ts`) for Web Push and atomic PWA app-shell
caching. Any edit to the worker requires renaming it to match its 16-hex
SHA-256 prefix (verified by `packages/app/src/web-push/browser.test.ts`) and
preserving these upgrade invariants (verified in real Chromium by
`packages/app/src/web-push/app-shell-worker.upgrade.test.ts`):

1. **Atomic shell and script commits.** After claiming clients on activation,
   the worker spends up to ten seconds fetching `/` and its dependencies so
   the second open can start offline. The same checks apply on refresh.
   A refreshed HTML shell is stored only
   after every `/_expo/static/` script and stylesheet it references is fetched
   and cached. Before serving a cached shell, the worker verifies every
   referenced asset is still present so a Host install that deletes older
   release files never leaves the app blank.
2. **Strict MIME checks on static assets.** Responses under `/_expo/static/`
   are cached only when `response.ok` and their `content-type` matches
   JavaScript or CSS (never `text/html` SPA fallbacks).
3. **Network-first reloads and manual redirects.** Browser reloads
   (`cache: "reload"` or `"no-cache"`), `StaleInterfaceNotice` reloads, and
   `?interface=` switches bypass the cached shell. All navigation fetches
   forward the `Accept` header (so coordinator `wantsPage` detects HTML
   requests) and use `redirect: "manual"`, returning 3xx responses to the
   browser without ever caching a redirected response.
4. **Live Dev eviction.** When the server returns any page carrying
   `vorteo-live-dev-marker` or `vorteo-live-revision`, the worker deletes the
   cached static shell and declines to cache it so the next open loads Live Dev
   or the requested safe-mode fallback cleanly. Localhost origins bypass
   caching entirely.
5. **On-demand chunk retention and stale-chunk recovery.** Cached lazy chunks
   are retained up to a bounded cap instead of being pruned on every refresh.
   Only a `404` or a `200 text/html` fallback for a missing script or stylesheet
   clears the shell and triggers a recovery reload. The worker limits recovery
   to once per page URL in 30 seconds. Network errors and gateway errors
   (`502`, `503`, `504`) leave the page in place even if the error body is HTML.
6. **Fonts and install assets.** The worker caches hashed appearance stylesheets,
   WOFF2 fonts, manifests and icons on first use. It serves subsequent requests
   from cache only when the MIME type matches the asset. Query variants such as
   `?startup-required` go to the network.
7. **Frozen images.** A separate cache holds up to 80 same-origin images from
   versioned snapshot files and immutable question media and thumbnail responses.
   It accepts only PNG, JPEG, WebP, GIF and SVG. Recent views protect images
   from eviction while the worker runs. After a restart, eviction uses insertion
   order until images are viewed again. Range requests, redirects, JSON and
   HTML never enter this cache.

## Expo troubleshooting

```bash
npx expo-doctor
```

Diagnoses version mismatches and native module issues.

## Dictation debugging

Set `EXPO_PUBLIC_ENABLE_AUDIO_DEBUG=1` before starting the app to render the in-app audio debug card. Pair it with the server-side `STT_DEBUG_AUDIO_DIR` flag so each dictation includes a copyable path to the saved raw audio file.

## Typecheck

Always run typecheck after changes:

```bash
npm run typecheck
```

## Compilers

Typecheck runs the native TypeScript compiler (`tsgo`, the pinned `@typescript/native-preview`). Package builds go through `scripts/compile-typescript.mjs`, which uses the classic compiler (`tsc`) unless `VORTEO_BUILD_COMPILER=native` is set. Only the installer's Host release build sets it: a release runs the compiled JavaScript, which is the same from both compilers. The native preview writes some declarations with less precision, so published packages, CI and the commit hook keep the classic compiler.

Each compile prints which compiler ran. A Host release also keeps the list in `.build-compilers.jsonl` at its root, beside the installer's stamp: compiler, version and any fallback for each project. If the native compiler is missing, is not the verified version, cannot start or fails, the classic compiler compiles the same project with the same arguments and its exit status counts. Set `VORTEO_BUILD_COMPILER=classic` in the environment of the build to turn the native compiler off.

"Same JavaScript" holds for one compiler version, recorded as `VERIFIED_NATIVE` in `scripts/compile-typescript.mjs`. After changing the `@typescript/native-preview` pin or a compile setting, build the server, run `node scripts/compare-typescript-compilers.mjs`, and raise `VERIFIED_NATIVE` only when it reports the JavaScript identical. Until then release builds notice the mismatch, compile with the classic compiler and say so.
