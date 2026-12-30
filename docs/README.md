# Documentation index

Use this index to find the document that owns your task. Read relevant subjects before editing; planned work lives in the [roadmap](roadmap.md). Agent entry points: [repository rules](../AGENTS.md), [app rules](../packages/app/AGENTS.md), and [writing rules](writing.md).

## Core architecture & product

| Doc                                               | What's in it                                                                                             |
| ------------------------------------------------- | -------------------------------------------------------------------------------------------------------- |
| [Product](product.md)                             | What Vorteo is, who it is for, and where it is going                                                     |
| [Vorteo customizations](vorteo-customizations.md) | Cumulative fork features, limitations and comparison with upstream Paseo                                 |
| [System architecture](architecture.md)            | System design, package layering, WebSocket protocol, agent lifecycle and data flow                       |
| [Vorteo Nodes (`vorteo-node`)](nodes.md)          | Remote Vorteo Nodes: Wire v1 mTLS API spec, QoS scheduler, pressure ladder, OS isolation and audit chain |
| [Agent lifecycle](agent-lifecycle.md)             | Agent states, parent/child relationships, archive semantics, tabs vs archive and subagents               |
| [Data model](data-model.md)                       | File-based JSON persistence, Zod schemas, atomic writes and replica row store                            |
| [Timeline sync](timeline-sync.md)                 | Live stream vs authoritative `fetch_agent_timeline_request` history and client replica resume            |
| [Glossary](glossary.md)                           | Authoritative terminology — UI label wins, no synonyms                                                   |
| [Roadmap](roadmap.md)                             | How planned work is tracked in prioritized GitHub issues                                                 |

## Installation, hosting & operations

| Doc                                                                   | What's in it                                                                                                      |
| --------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| [Host and container execution](execution-installation.md)             | Host-only default, optional Dev container, trust boundaries, network gate, restart controls, upgrades and removal |
| [Container operations](docker.md)                                     | Optional Dev container reference, manual builds, volumes, updates, legacy Dev migration and troubleshooting       |
| [Container Tailscale](container-tailscale.md)                         | Single-container Tailscale architecture and private installation boundaries                                       |
| [Private custom domains](private-domain.md)                           | Optional Tailscale + Caddy custom HTTPS gateway, DNS validation, verification and removal                         |
| [Installation network checks](network-connectivity.md)                | Browser-to-Host paths, Tailscale relay fallback and daily maintenance diagnostics                                 |
| [Team handoff and host migration](host-handoff.md)                    | Supported operations first, installation handoff and live deployment acceptance                                   |
| [Instance continuity](instance-continuity.md)                         | Guarded web publication and active-instance development                                                           |
| [Live dev mode](live-dev-mode.md)                                     | Live dev delivery mode, dev server proxy and safe live-checkout commands                                          |
| [Preview broker maintenance](preview-broker-maintenance.md)           | Preview broker channel identity repair, retired reservations, capacity limits and refresh on upgrade              |
| [Managed preview monitor replacement](preview-monitor-maintenance.md) | Reviewed monitor byte exchange, container identity checks and ambiguous-outcome fencing                           |
| [Service proxy](service-proxy.md)                                     | Exposing workspace scripts at public URLs, DNS setup and reverse proxy config                                     |
| [macOS code signing](macos-signing.md)                                | Developer ID Application identities and moving signing certificates to the Host Mac                               |
| [Native macOS permission helper](macos-permission-helper.md)          | Signed native helper for scoped Host Safari automation and TCC attribution                                        |

## Protocol, security & connectivity

| Doc                                                   | What's in it                                                                              |
| ----------------------------------------------------- | ----------------------------------------------------------------------------------------- |
| [SECURITY.md](../SECURITY.md)                         | Relay threat model, end-to-end encryption, DNS rebinding and agent auth                   |
| [Daemon permissions](permissions.md)                  | Semantic permissions, principals, service credentials, agent grants and tool-less agents  |
| [Sharing](sharing.md)                                 | Design contract for sharing places with signed-in people: capabilities, grants, isolation |
| [RPC namespacing](rpc-namespacing.md)                 | Dotted WebSocket RPC names and `.request`/`.response`/`.update` shapes                    |
| [Protocol compatibility](protocol-compatibility.md)   | App/daemon version drift, capability gating and `COMPAT` tagging                          |
| [Protocol validation](protocol-validation.md)         | `zod-aot` inbound WebSocket validation and schema-purity rules                            |
| [Connected hosts](connected-hosts.md)                 | Daemon-owned outbound host connections, routing and authority boundaries                  |
| [Vorteo Hub](hub.md)                                  | Opt-in daemon-to-Hub connection, authorization, persistence and lifecycle                 |
| [Public Hub security](../public-docs/hub/security.md) | Hub trust boundaries, untrusted triggers, provider controls and output authority          |
| [Relay endpoint security](relay-endpoint-security.md) | Noise `NK` protected relay session, legacy NaCl fallback and enforcement flags            |

## Agents, providers, plugins & workflows

| Doc                                                                 | What's in it                                                                            |
| ------------------------------------------------------------------- | --------------------------------------------------------------------------------------- |
| [Accounts and presets](agent-presets.md)                            | Saved presets, managed workers, quota stops, successors and implementation status       |
| [Adding a provider](providers.md)                                   | Adding a new agent provider end-to-end and installation account connections             |
| [Custom providers](custom-providers.md)                             | Custom provider configs: Z.AI, Alibaba/Qwen, ACP agents, profiles and custom binaries   |
| [OpenCode global event baseline](opencode-global-event-baseline.md) | OpenCode global event verification baseline and protocol behavior                       |
| [Forge providers](forge-providers.md)                               | Adding a git forge: registry/manifest, drop-in checklist, self-host/GHES and fact tiers |
| [Plugins](plugins.md)                                               | Local plugin manifest, built-ins, RPCs, native surfaces and attachment sources          |
| [Per-project Factory](factory.md)                                   | Crew and Lean modes, role agents, heartbeats, instructions and workspace membership     |
| [Factory follow-on updates](factory-future-updates.md)              | Factory worker retention and deferred configurable cleanup                              |
| [Graph engine](graph-engine.md)                                     | Saved graphs, the record of a run, the engine core, decisions and build order           |
| [Graph engine ideas](graph-engine-ideas.md)                         | Ideas set aside while building the graph engine, with what should bring each back       |
| [Model and role guidance](model-roles.md)                           | Provider, model and reasoning guidance for coordinator, builder and reviewer roles      |
| [Vorteo System project](system-project.md)                          | Protected per-daemon project for standing upkeep, adoption and live source updates      |
| [Skill library](skill-library.md)                                   | Skill inventory, ownership, reviewed changes and profile selection                      |
| [Shared Voice credentials](voice-credential-sync.md)                | Installation voice ownership, adoption, endpoint validation and conflict handling       |
| [Nova integration](nova-integration.md)                             | Private bridge source, operation/event contracts and live acceptance requirements       |
| [Previews gallery](preview-gallery.md)                              | Publishing frozen artifacts, browser review toolbar and forgery boundaries              |

## App UI, design & native surfaces

| Doc                                               | What's in it                                                                        |
| ------------------------------------------------- | ----------------------------------------------------------------------------------- |
| [Design system](design.md)                        | Tokens, buttons, hierarchy, density, alignment rails, states and forbidden patterns |
| [Forms](forms.md)                                 | Non-React form model, form kit, load-state gating and the schedule form reference   |
| [Hover](hover.md)                                 | Canonical hover pattern (`View` + `onPointerEnter/Leave`) and common mistakes       |
| [Unistyles](unistyles.md)                         | Unistyles gotchas (`useUnistyles()` is forbidden) and approved alternatives         |
| [Floating panels](floating-panels.md)             | Anchored popovers, Portal/Modal escape on Android and keyboard/status-bar offsets   |
| [Menus](menus.md)                                 | Popover vs sheet, submenu pages, hover intent and submenu criteria                  |
| [Expo Router](expo-router.md)                     | Route ownership, startup restore and native blank-screen gotchas                    |
| [Explorer sidebar](explorer-sidebar.md)           | Explorer sidebar and side-pane host contracts, lifecycle, placement and routing     |
| [Mobile panels](mobile-panels.md)                 | Compact left/center/right panel ownership, worklet motion and Fabric constraints    |
| [iOS Home Screen toolbar](ios-home-screen.md)     | Native top blur, installation metadata, viewport ownership and acceptance           |
| [Vorteo touch audit](vorton-touch-audit.md)       | Touch contract, historical checks and physical-device limits                        |
| [Markdown rendering](markdown-renderer.md)        | `MarkdownRenderer`, native/web image resolution, code blocks and paced streaming    |
| [Native text selection](native-text-selection.md) | Single native text view selection across assistant prose and Android inverted chat  |
| [Keyboard shortcuts](keyboard-shortcuts.md)       | Shared binding table, platform key sources, badges and routing                      |
| [Notifications](notifications.md)                 | OS notification tap handling, deduplication, startup readiness and acknowledgement  |
| [File icons](file-icons.md)                       | Material icon theme integration for the file explorer                               |
| [App i18n](i18n.md)                               | Client UI translation catalog (`packages/app/src/i18n`) and supported locales       |
| [Website i18n](website-i18n.md)                   | Marketing site (`packages/website`) English and Simplified Chinese translations     |
| [Android builds](android.md)                      | App variants, local/cloud EAS builds, version codes and F-Droid store metadata      |

## Terminals, streaming & performance

| Doc                                                     | What's in it                                                                              |
| ------------------------------------------------------- | ----------------------------------------------------------------------------------------- |
| [Terminal worker](terminal-worker.md)                   | Detached PTY process model surviving daemon restarts, crashes and upgrades                |
| [Terminal rendering](terminal-rendering.md)             | xterm.js on web/Electron and CoreText/Canvas native terminal views on mobile              |
| [Terminal performance](terminal-performance.md)         | Terminal latency pipeline, coalescing/backpressure invariants and benchmarks              |
| [Terminal activity](terminal-activity.md)               | Source-agnostic activity indicators, agent hook reporting and adding hook providers       |
| [Agent stream performance](agent-stream-performance.md) | Assistant text coalescing window, paced reveal and native parsing cost                    |
| [File observation](file-observation.md)                 | Recursive watcher ownership, Linux constraints, teardown invariants and Parcel comparison |

## Development, testing & release

| Doc                                                   | What's in it                                                                      |
| ----------------------------------------------------- | --------------------------------------------------------------------------------- |
| [Development guide](development.md)                   | Dev server, build sync gotchas, heavy-job queue, CLI reference and Playwright MCP |
| [Coding standards](coding-standards.md)               | Type hygiene, error handling, state design, React patterns and file organization  |
| [Writing rules](writing.md)                           | House documentation style, forbidden filler words and single-owner rules          |
| [Testing](testing.md)                                 | TDD workflow, determinism, real dependencies over mocks and PR test routing       |
| [QA evidence bar](qa.md)                              | Pull request QA requirements across platform matrix, version drift and UI proof   |
| [Ad-hoc daemon testing](ad-hoc-daemon-testing.md)     | Isolated in-process daemon test harness                                           |
| [Browser capture harness](browser-capture-harness.md) | Real-Electron browser screenshot harness and compositor-surface gotcha            |
| [Mobile testing](mobile-testing.md)                   | Maestro and mobile test workflows                                                 |
| [Task delivery](task-delivery.md)                     | Task worktrees, Builds handoff, shared dependency installs and archive readiness  |
| [Publication hygiene](publication-hygiene.md)         | Public source boundaries, secret checks and history cleanup                       |
| [Release playbook](release.md)                        | Versioning, beta/stable promotion, draft releases and completion checklist        |
| [Desktop auto-builds](desktop-auto-builds.md)         | Proposed private desktop build/update pipeline, findings and effort estimate      |
