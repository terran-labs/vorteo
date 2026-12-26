# Testing

## Philosophy

Tests prove behavior, not structure. Every test should answer: "what user-visible or API-visible behavior does this verify?"

## Test-driven development

Work in vertical slices: one test, one implementation, repeat. Each test responds to what you learned from the previous cycle.

```
RIGHT (vertical):
  RED→GREEN: test1→impl1
  RED→GREEN: test2→impl2
  RED→GREEN: test3→impl3

WRONG (horizontal):
  RED:   test1, test2, test3, test4, test5
  GREEN: impl1, impl2, impl3, impl4, impl5
```

Writing all tests first then all implementation produces bad tests — you end up testing imagined behavior instead of actual behavior.

## Fallible user actions

Every user action that can fail must expose the complete operation state in the UI:

- **Pending:** show immediate progress and prevent accidental duplicate submissions.
- **Success:** show the requested result, or a clear success acknowledgement when the result is not otherwise visible.
- **Failure:** keep an actionable error visible in the same context until the user retries or dismisses it.

Logs, console output, and a reset button are not user feedback. Neither is a platform API unless it is verified on every supported platform: React Native Web's `Alert.alert()` is a no-op, so browser and Electron failures must use rendered app UI such as the shared alert component.

Within the [testing budget](../AGENTS.md#testing-budget), a fallible action that carries real risk needs behavioral coverage for success and failure. RPC-backed UI should use an app Playwright test with a real browser, network, and daemon whenever feasible. The failure test must assert what the user can see and do after the failure, not an internal response, state field, or log line. Add distinct timeout or disconnect cases when they produce distinct recovery behavior.

## Determinism first

Tests must produce the same result every run:

- No conditional assertions or branching paths
- No reliance on timing, randomness, or network jitter
- No weak assertions (`toBeTruthy`, `toBeDefined`)
- Assert the full intended behavior, not fragments

```typescript
// Bad: conditional and weak
it("creates a tool call", async () => {
  const result = await createToolCall(input);
  if (result.ok) {
    expect(result.id).toBeDefined();
  }
});

// Good: deterministic and explicit
it("returns timeout error when provider times out", async () => {
  const result = await createToolCall(input);
  expect(result).toEqual({
    ok: false,
    error: { code: "PROVIDER_TIMEOUT", waitedMs: 30000 },
  });
});
```

## Flaky tests are a bug

Never remove a test because it's flaky. Find the variance source (time, randomness, race condition, shared state, non-deterministic output, environment drift) and fix it.

## Real dependencies over mocks

Mocks are not the default. They require an explicit decision.

- **Database**: real test database, not a mock
- **APIs**: real APIs with test/sandbox credentials, not request mocks
- **File system**: temporary directory that gets cleaned up, not fs mocks

Ask: "will this still hold with real dependencies at runtime?" If no, don't mock.

### Use swappable adapters instead

When you need test isolation, design code so dependencies are injectable:

```typescript
interface EmailSender {
  send(to: string, body: string): Promise<void>;
}

// Production
const realSender: EmailSender = { send: sendgrid.send };

// Test: in-memory adapter
function createTestEmailSender() {
  const sent: Array<{ to: string; body: string }> = [];
  return {
    send: async (to: string, body: string) => {
      sent.push({ to, body });
    },
    sent,
  };
}
```

## End-to-end means end-to-end

When a test is labeled end-to-end, it calls the real service. No environment variable gates, no conditional skipping, no mocking the external dependency.

### Packaged desktop smoke

The packaged desktop smoke is an external observer of the production launch path. It must not add a smoke-only branch to Electron main or start the daemon itself.

The harness launches the packaged app with isolated user data and daemon state, connects to the real renderer over Chromium's debugging protocol, and requires all of these outcomes:

- the `paseo://app/` renderer mounts into `#root`;
- the sandboxed preload exposes the desktop bridge;
- the renderer starts a fresh desktop-managed daemon through the normal startup bootstrap;
- the bundled CLI can query that daemon and run a terminal command.

The Desktop Packages workflow runs the Linux x64 smoke under Xvfb on manual runs only while PWA releases are the only channel; the CI desktop suites and the Nix desktop builds also run only on manual runs. The Linux job is pinned to Ubuntu 24.04 and runs twice: with AppArmor user namespace restrictions enabled, then with user namespaces available. It installs the real `.deb`, launches the real AppImage via `--appimage-extract-and-run`, and launches the extracted tar archive. It also replaces the Debian installation with the generated RPM through `rpm --install --nodeps` and checks its sandboxed launch under restrictions. Ubuntu supplies the runtime libraries under Debian package names, so this verifies the RPM payload and postinstall rather than Fedora dependency resolution. Each launch verifies the reported sandbox decision; enabled renderers must also have `NoNewPrivs: 1` and `Seccomp: 2` in `/proc`. The desktop release matrix retains its host-native smokes. Linux release builds stay on Ubuntu 22.04 to preserve their native-library baseline; the restricted-host regression runs on Ubuntu 24.04 after merge.

Never repair `chrome-sandbox` in the smoke harness. The old unpacked smoke set its mode to 4755 and concealed a broken package installer. Run installer tests as root and launch tests as an ordinary user: a root-run namespace probe does not reproduce Ubuntu's AppArmor policy for desktop users. Preserve both restricted and unrestricted cases; either one alone permits another sandbox regression.

Smoke jobs upload renderer screenshots and desktop/daemon diagnostics, including successful Linux sandbox evidence.

To exercise the smoke locally on Linux:

```bash
PASEO_DESKTOP_SMOKE=1 \
PASEO_DESKTOP_SMOKE_ARTIFACT_DIR=/tmp/paseo-desktop-smoke \
npm run build:desktop -- --publish never --linux --x64 --dir
```

### Undeclared peer dependencies break app.asar

electron-builder packs `node_modules` by walking declared production `dependencies`. A package that imports something it only lists as a `peerDependency` resolves fine in this hoisted workspace, passes every test, and then throws `ERR_MODULE_NOT_FOUND` inside `app.asar` — killing the desktop daemon at startup. That shipped twice from `@replit/codemirror-lang-*` grammars, which are interactive editor extensions published as if they were bare parsers.

The packaged smoke catches it after merge. PRs need the fast dependency-closure test below because packaging runs on main.

`packages/highlight/src/__tests__/dependency-closure.test.ts` replicates the packer's traversal statically and runs with the normal unit tests. It is scoped to `@getpaseo/highlight` on purpose: that tree is small and pure, so the check is exact. Running the same walk over `@getpaseo/server` produces dozens of false positives from optional dependencies loaded behind `try`/`catch`.

Prefer a `@lezer/*` grammar. When a language only ships inside an editor extension, vendor the grammar into `packages/highlight/src/<lang>/` — see `svelte/`, `nix/`, and `csharp/`.

### Desktop browser regression

The desktop browser E2E launches an isolated real daemon, Metro, and Electron app. It forces workspace LRU eviction to reparent the original tab and replace its guest `WebContents`, then makes one MCP call each for tab listing, snapshot, and click against that original browser id. A final MCP wait proves the real target page received the click.

Run it locally with the same command owned by the Ubuntu `desktop-tests` required check:

```bash
npm run test:e2e:browser-tabs --workspace=@getpaseo/desktop
```

## Test organization

- Collocate tests with implementation: `thing.ts` + `thing.test.ts`
- Extract complex setup into reusable helpers
- Test bodies should read like plain English
- Build a vocabulary of test helpers that make complex flows simple

### File naming

Vitest picks up tests by suffix. The suffix tells the runner which category it belongs to.

| Suffix                | What it is                                                                                                    | Where it runs                                                                        |
| --------------------- | ------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------ |
| `*.test.ts(x)`        | Unit test — pure, fast, no daemon                                                                             | `npm run test:unit`                                                                  |
| `*.posix.test.ts`     | Unit test that needs POSIX-only behavior                                                                      | unit, skipped on Windows                                                             |
| `*.browser.test.ts`   | App test that needs a real browser (DOM)                                                                      | `npm run test:browser` (Vitest browser mode, Playwright provider, headless Chromium) |
| `*.e2e.test.ts`       | End-to-end against a real daemon                                                                              | `npm run test:e2e`                                                                   |
| `*.real.e2e.test.ts`  | E2E that hits a real provider (Claude/Codex/Copilot/OpenCode/Pi) — needs creds in `packages/server/.env.test` | `npm run test:integration:real` / `test:e2e:real`                                    |
| `*.local.e2e.test.ts` | E2E that needs a local-only resource                                                                          | `npm run test:integration:local` / `test:e2e:local`                                  |

Browser Playwright specs live in `packages/app/e2e/browser/`. Desktop Playwright and real-Electron E2E live in `packages/desktop/e2e/`. Harness code shared by both suites lives in `packages/app/e2e/support/`; neither suite may place specs there. App Playwright specs that hit real providers use `*.real.spec.ts` and run through `npm run test:e2e:real --workspace=@getpaseo/app`; the default browser project ignores that suffix so CI does not need provider credentials.

The isolated demo acceptance spec uses the same preview flag as the managed live
launcher. Run `EXPO_PUBLIC_DEMO_PREVIEW=1 npm run test:e2e --workspace packages/app -- e2e/browser/demo-isolation.spec.ts e2e/browser/demo-checklist.spec.ts`
to verify desktop and compact interactions, tab-local persistence, Reset, Exit,
unchanged real settings and absence of external requests or daemon WebSockets.
The isolation spec skips without that flag because normal clients retain Host
access after leaving Demo. File and conversation browser specs cover their
respective editor and composer flows.

Live provider smoke tests belong in `*.real.e2e.test.ts`, not `*.test.ts`, even when guarded by environment variables. Default unit suites must use deterministic provider adapters/fakes so missing credits, auth outages, and upstream model drift do not block normal CI.

Codex MultiAgentV2 real tests use local Codex authentication rather than the OpenRouter-compatible test provider. OpenRouter does not accept Codex collaboration-history items on the parent follow-up request, so it cannot verify a complete native sub-agent turn.

### Test setup

- Server: `packages/server/src/test-utils/vitest-setup.ts` loads `.env.test`, sets `PASEO_SUPERVISED=0`, and disables Git/SSH prompts. Add new global env shims here, not in individual tests.
- App: `packages/app/vitest.setup.ts` provides `expo`/`__DEV__` shims and stubs a few native-only modules (`react-native-unistyles`, `react-native-svg`, `expo-linking`, `@xterm/addon-ligatures`). Stubbing here is for modules that have no meaningful Node behavior — not a license to mock app code.
- App unit test files share their worker's loaded modules (`isolate: false`): a module is imported once per worker, not once per file, and module state such as a store outlives the file. A test resets the state it depends on before it runs and puts back what it changes on the page or on globals. The setup file restores timers, `vi.stubGlobal`, `vi.stubEnv`, spies, and mock call records after every file. It also clears the in-memory storage stub. A file that calls `vi.mock`, `vi.doMock`, `vi.unmock`, `vi.doUnmock` or `vi.resetModules` through `vi` or `vitest` runs in a fresh process instead. The browser automation fixture also runs in isolation because it replaces singleton persistence adapters. `packages/app/vitest.isolation.ts` reads each file and sorts it into the `unit`, `unit-page` (a `@vitest-environment` directive) or `unit-isolated` project. The three run in turn because the runner keeps a worker only while the next file needs the same environment. Restart Vitest watch mode after adding test files or changing their mock calls or environment directives because classification runs when the configuration loads. To look for order dependence, run with `--sequence.shuffle.files`.

## Running tests locally

Test suites in this repo are heavy. Running them in bulk freezes the machine, especially with multiple agents in parallel.

- Run only the file you changed: `npx vitest run <path> --bail=1`
- Never run `npm run test` for a whole workspace unless asked.
- For a broad sweep, redirect to a file and read it after: `npx vitest run <path> --bail=1 > /tmp/test-output.txt 2>&1`
- Never re-run a suite another agent already reported green.
- For full-suite confidence, push to CI and check GitHub Actions.
- Never run the full Playwright E2E suite locally — defer whole-suite verification to CI. Targeted Playwright specs are allowed when you changed or need to prove that specific flow.
- App Playwright shares one warmed Metro server per run and gives every Playwright worker its own isolated daemon and `PASEO_HOME`. Spec files run concurrently without exposing one file's projects, agents, terminals, history, or provider configuration to another worker; tests within a file remain together so file-level setup is not repeated.
- The Playwright configs drop the Host's own variables, such as `VORTEO_INSTALLATION_CLIENT_CONFIG`, `PASEO_HOME` and `PASEO_AGENT_*`, before any daemon, CLI or Metro starts, so specs run unchanged from an agent shell on a managed Host. A spec that needs one passes it explicitly.
- Local Playwright runs, including the desktop renderer specs, also get an empty home folder, no login variables and a `PATH` without `agy`, `claude` and `codex`, so a test daemon cannot use your own accounts or list your sessions. It can still find a program in a place it checks itself, such as the ChatGPT app or `/opt/homebrew/bin`; that program starts signed out. Specs that need a real provider set `E2E_REAL_PROVIDERS=1`; the `test:e2e:real` and `test:e2e:relay-deployment` scripts do. CI and Windows runs keep their environment.
- Playwright specs that exercise only the daemon import `daemonTest` from the shared fixtures so they do not create a browser context or page.
- Helpers that create projects or workspaces own those records until cleanup. Their clients remove the daemon project on close, and an automatic fixture fails any test that still leaks a project record. Deleting only the temporary directory is not cleanup. Agent helpers pass the intended `workspaceId` through to agent creation; they never infer ownership from `cwd`.
- Tests whose subject is daemon-global state, such as an empty history or daemon restart, start a dedicated host explicitly. Filenames and directories describe product behavior, never execution order or isolation mechanics.
- Global setup accepts Metro as ready only when `/status` returns `packager-status:running`, then fetches the document's scripts so the cold bundle compilation finishes before Playwright's per-test timeout starts. A generic TCP listener is not sufficient readiness evidence. The browser suite uses direct local daemon connections and does not start a relay. Automated Metro launches set `EXPO_UNSTABLE_HEADLESS=1` so Expo does not download the native DevTools shell into temporary test homes; its read-only cache breaks teardown. Browser fixtures and the standalone Electron browser runner share the developer-toast dismissal helper while retaining console logs. A pointer click moves hover away from the tested control and stalls behind app modal backdrops.
- The app Playwright harness boots on Windows as well as POSIX. Spawn Node entrypoints through `process.execPath`, not `npx` or `node_modules/.bin` shims: Node refuses to spawn `.cmd` or `.bat` without `shell: true`, and shell mode concatenates argv without escaping and sends kill signals to `cmd.exe` instead of the real child.
- Teardown kills the process tree, because a Windows signal reaches only the direct child and leaves forked workers holding the listening port.
- The `asdf`-backed local Elixir relay stays POSIX-only, so the `relay-deployment` Playwright project is unavailable on Windows.

## Website browser installation in CI

The required `typecheck` job installs Chromium and WebKit, including their OS dependencies, before verifying website mockups and public package contents. The website Playwright configuration requires both browsers.

Issue #478 traced slow successful installs to apt fetching 126 MB through a regional EC2 Ubuntu archive: 27m59s to 32m59s at 63.8 to 75.2 kB/s, followed by roughly nine seconds of browser downloads. A fast Azure comparison fetched 126 MB in five seconds. These logs establish a slow transfer route, not its underlying network cause; a browser cache would not fix it.

On the disposable runner, the install step logs Ubuntu source URIs before and after replacing only an EC2 regional archive URI ending in `/ubuntu` with `https://archive.ubuntu.com/ubuntu`. It handles legacy lists and deb822 URI fields while preserving suites, components, signing options, security repositories, Azure sources and third-party sources. When a source explicitly references the local `/etc/apt/apt-mirrors.txt`, it also normalizes matching EC2 entries inside that file, retaining the reference. Entry order, healthy URIs, comments and tab-separated metadata such as priority or weighting fields remain byte-for-byte unchanged. It never fetches remote lists, follows arbitrary local paths or edits an unreferenced list. Unsupported local references, malformed lists and EC2 URIs that cannot be normalized safely fail the step. See [APT's mirror-list format](https://manpages.debian.org/bookworm/apt/apt-transport-mirror.1.en.html#Mirrorlist_format).

The first hosted candidate failed after 365 seconds on AWS because its mirror-list reference selected the same slow EC2 archive indirectly. Both 180-second dependency attempts timed out; lock checks and dpkg recovery passed. The rewrite count was zero, so that run did not test the canonical archive. This evidence prompted the targeted local-list handling; timing limits remain unchanged.

Installation permits two attempts total, with a five-second delay. Each dependency phase has 180 seconds and each browser phase 120 seconds, with five seconds of termination grace. Successful dependencies are reused on the second attempt. The pinned Playwright CLI runs directly from the checkout, avoiding an implicit package download. Its dependency installer runs under a root-owned timeout so termination reaches apt and dpkg in the same process group.

Before retrying failed dependencies, the step allows ten seconds to acquire the apt/dpkg locks, then requires `dpkg --configure -a` to succeed within 30 seconds. Both operations have five seconds of termination grace and fail closed. Playwright 1.58.2 offers a dry-run shell command, not a structured package list or download-only interface; bounded recovery avoids parsing and executing a modified installer command. The 12-minute outer limit covers source normalization, both attempts, lock checks, recovery and diagnostics. Logs retain installer output and report phase, attempt, elapsed seconds, exit status and terminal failure.

Local shell and scratch-source experiments verify control flow, not hosted throughput or browser launch dependencies. The draft PR must record its own run and job links, starting mirror, whether rewriting fired, phase durations and successful website, mockup and package checks. A fast Azure or mirror-list runner does not prove repaired AWS throughput. If the canonical archive remains slow, report its throughput for review without raising the timeout.

## Pull-request test routing

PR checks are routed by the behavior each suite proves, using `.github/ci-paths.yml`. Every Vorteo commit bumps the version in every manifest, so before filtering, `scripts/ci-neutralize-version-bumps.mjs` restores manifests whose only change is that version in a local commit the runner never pushes. Without it, the bump matches the `workspace` group and every pull request runs the full suite. A package does not inherit every test suite of its runtime consumers: app changes do not run CLI or Electron-wrapper tests, and protocol changes do not run every package that imports the protocol. Cross-package static compatibility belongs to `typecheck`; full integration coverage runs nightly and in manual CI runs.

Each change is tested once, on its pull request: the required checks (`changes`, `format`, `lint`, `typecheck` and the separate `scan` workflow) plus the cheap suites `quality`, `app-tests` and `cli-unit`. There is no merge queue. A merge to `main` reruns only the required checks, so the merge commit carries the results a reviewed source upgrade looks for; the `changes` job's `light` output keeps the cheap suites off that run. The heavy suites run when the `heavy` output is true: on manual and nightly runs and `release-*` tag pushes. They are the Ubuntu server tests, Playwright, the Windows and macOS server jobs (the Windows server jobs only on manual runs while a Windows Host is out of scope), the desktop jobs, the installer tests and the sharded CLI E2E jobs, whose third shard also runs the CLI source tests. A pull request that changes the installer still runs the installer tests. A regression in a heavy suite surfaces in the next nightly run, not before the merge. The Nix and Container workflows also run nightly and on demand.

Heavy runs build the server stack once in the `build` job and upload its output, a gzipped tarball of every package `dist` plus the protocol's generated validators, as a one-day artifact. `build` needs only `changes`, so it runs beside the required checks, and it finishes before `typecheck`, which keeps its own build. The Ubuntu server, app, Playwright and CLI E2E jobs and the macOS file-observation job download and unpack it instead of running `build:server`, `build:server-deps` or `build:app-deps`. Each consumer builds locally when the artifact is missing, so a failed, skipped or expired build changes no job selection. Pull requests and main pushes skip `build` and their suites build as before; one shared build costs more there than it saves. Windows jobs, the manual-only desktop jobs, `cli-unit` and `quality` keep their own builds.

The separate packaged installation matrix runs complete `desktop` and `phone` projects independently on Ubuntu 24.04, with one worker each and `fail-fast: false`, only for nightly schedules and manual dispatch. It waits for `changes`, `format`, `lint`, `typecheck` and `build`, but failed prerequisites do not suppress it. It is not a required check and does not run on pull requests, merge groups, main pushes or release tags. Each leg reuses the server artifact with a local-build fallback, builds the packaged web app, and runs Playwright directly without Metro. The local `npm run test:e2e:installation --workspace=@getpaseo/app` command still builds both dependencies and runs both projects.

Each job keeps its 90-minute limit; the test step has 75 minutes to leave time for cleanup and artifact upload. The seven-day `playwright-installation-results-desktop` and `playwright-installation-results-phone` artifacts upload on success, failure or cancellation. They retain append-only JSONL inventory, starts and results, final JSON when available, and `test-results` diagnostics. Traces and screenshots follow failure retention. Completed JSONL records include successful cases, durations, errors, retries and first-load timing data, and survive interruption before the final report. Per-case results also appear in the job log. Inventory entries without a completed result remain incomplete; an interrupted result is not a pass or failure. Hard runner loss can still prevent artifact upload.

Each first-load timing measures the first main-document request through the browser load event in a fresh test context, not application readiness; a null measurement means the first load did not complete or navigation never began.

Required matrix legs are declared as statically named jobs. Their shared steps use YAML anchors, while job-level `if` conditions let GitHub report an unaffected leg as genuinely skipped without allocating a runner or losing the exact required-check name.

The smallest meaningful contract wins over package ownership. Tiny structural invariants such as daemon launch supervision run unconditionally in the always-running routing job instead of maintaining a transitive file list; this check reads source entrypoints and builds no product. Routed integration contracts use stable domain directories. Browser changes select the required Playwright shards; desktop changes select the existing required desktop jobs, with renderer and real-Electron coverage together in the Ubuntu leg. Packaging runs on main in the Desktop Packages, Docker, and Nix workflows, and on manual runs of the first two; no pull request runs them. CLI-side Hub changes select one focused test inside the existing required server jobs. The CLI source suite runs in `cli-unit` on cheap runs and once in the third CLI job on heavy runs; only the separate local E2E runner is sharded, and that runner builds its dependencies unless `PASEO_PREBUILT_SERVER_STACK=1` says they are already unpacked. Repository scripts and the shared Vitest configuration run every PR contract because they are cross-cutting toolchain inputs.

## Agent authentication in tests

Agent providers handle their own auth. Do not add auth checks, environment variable gates, or conditional skips to tests. If auth fails, report it.

## Debugging with tests

Use the test as your debugging ground:

1. Add temporary logging to the code under test
2. Run the test, observe actual values
3. Trace the flow end-to-end through test output
4. Confirm each assumption with actual output
5. Remove logging when done

The test output is the source of truth, not your reading of the code.

## Design for testability

If code isn't testable, refactor it. Signs:

- You want to reach for a mock
- You can't inject a dependency
- You need to test private internals
- Setup requires too much global state

Aim for deep modules: small interface, deep implementation. Fewer methods = fewer tests needed, simpler params = simpler setup.

## Two test categories, no others

Every test in this repo lives in exactly one of these shapes:

1. **Unit tests with ports and adapters** — production code receives its real-world dependencies (DB, HTTP, CLI process, clock, randomness, filesystem, other modules) through an injected interface. Tests wire a typed in-memory fake colocated with the production module. **No `vi.mock`, `vi.hoisted`, `vi.spyOn` of own exports, JSDOM, `@testing-library` component mounting, RN test renderer, monkey-patched globals, or fake-server fixtures.** If a test needs any of those, the production module is missing a port — fix the seam, then write the test against a fake adapter.
2. **Real end-to-end tests** — real daemon, real network, real browser (Playwright for app code) or a real isolated server instance (for daemon code). No JSDOM, no mocked transport.

Anything in between — component tests in JSDOM, vitest tests that mock the module under test, tests that assert on private state — is slop on its way out.
