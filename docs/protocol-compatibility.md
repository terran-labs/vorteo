# Protocol Compatibility

The app and the daemon are separate products that ship separately. A user updates the app from an app store or a desktop auto-update; they update the daemon when they feel like it. Every combination happens in the wild: new app against an old daemon, old app against a new daemon, and both sides months apart.

Development can have the same version drift: an app reload picks up new code while a long-running daemon keeps its loaded version. Check the connected daemon version when diagnosing behavior that crosses this boundary.

Two contracts follow from it.

## The protocol contract: always compatible

A schema change must not break parsing in either direction. An old app still parses messages from a new daemon. A new daemon still parses messages from an old app.

`hello` carries an optional credential. The daemon accepts a client protocol version from its minimum through newer client versions, selects the lower of client and daemon maximum, and reports it as optional `server_info.protocolVersion`. A `hello.rejected` frame precedes an auth close only when the client sent `hello.auth` or advertised `hello_rejection`; older clients receive the existing WebSocket close code and reason. This avoids sending them a new top-level message their validator does not recognize.

- New fields are `.optional()` with a sensible default.
- Never flip optional to required, remove a field, or narrow a type. `string` to `enum` and nullable to non-null are both narrowing.
- A field you stop sending stays accepted. You stop writing it, you don't stop reading it.
- Wire schemas are pure structural declarations. No `.transform()`, `.catch()`, or `.preprocess()` on WebSocket message schemas — normalization happens in an explicit pass after validation. The reason is in [protocol-validation.md](protocol-validation.md): inbound validators are generated, and the generator only compiles pure schemas.
- Plain `z.union()` is forbidden when every branch shares a literal tag. Use `z.discriminatedUnion()`.
- `.default()` belongs on primitive leaves only, never on item schemas inside large arrays or big inbound containers.

Two questions to ask before you commit a schema change:

1. Does a six-month-old app still parse this message?
2. Does a six-month-old daemon still send something this app accepts?

If you can't answer both with yes, the change isn't done.

Schemas live in `packages/protocol/src/messages.ts`. New RPC names follow [rpc-namespacing.md](rpc-namespacing.md).

## The feature contract: per feature, gated once

Features don't have to work across versions. A new feature usually needs a new daemon capability, and old daemons don't have it.

The app checks for the capability and either runs the feature or tells the user to update the host.

- **No fallback paths.** Don't build a degraded version of the feature for old daemons. Don't fan out across legacy RPCs to simulate a capability that isn't there. The user updates or doesn't get the feature.
- **No defensive branches spread through the feature.** Detection happens in one place, and everything downstream reads a clean shape.
- Capability flags live in `features` on the `server_info` message (`packages/protocol/src/messages.ts`, the `server_info` schema).

Existing functionality keeps working across versions. Never gate an established request on a new enhancement: negotiate the optional enhancement at the client boundary and preserve the existing request for older hosts. Whole-turn pagination can require a capability; reading conversation history cannot.

### Managed plugin account creation

The optional `genericAccountCreation` capability gates `provider.account.create.request`.
Clients and installation settings check the capability before requesting the binding.
Provider catalog entries can carry optional account metadata. An absent entry leaves
the existing connection controls in place.

### Saved project badge colours

The optional `server_info.features.projectColors` flag means the daemon persists project badge
colours (auto-assigned from the 20-colour ring and overridable via `project.color.set.request`
/ `project.color.set.response`). `WorkspaceDescriptorPayload`, `WorkspaceProjectDescriptorPayload`,
and `ProjectSyncEntry` carry optional `projectColor` / `color` (`{ name: string | null, chosen: boolean }`)
using plain strings so older and newer releases tolerate future palette tokens. Host/Dev
synchronization emits `set_color` and `create.color` only when peer entries report `color`,
avoiding unknown sync fields on older daemons. Clients hide the Edit project colour picker when
`projectColors` is absent and fall back to deterministic local assignment.
`COMPAT(projectColors)`, added 2026-12-19; drop optional gates after 2027-06-19.

### Retired workspace `standing` flag

`COMPAT(workspaceStanding)`, deprecated 2026-12-23: the workspace descriptor and
`workspace.lifecycle.set.request` keep an optional `standing` field. Updated daemons neither store
nor send it, and updated clients ignore it from older daemons. A request from an older client with
`standing: true` still protects the workspace; `standing: false` changes nothing. Stored and cached
workspace records that carry the flag still load, and the next write drops it. Remove the field
after 2027-06-23 once the supported daemon and app floors omit it.

### Daemon build revision

`COMPAT(serverBuildRevision)`, added 2026-12-23: the optional `server_info.build` object carries
the source `commit` a daemon was built from and, when its builder could count them, `ahead`, the
commits it carries after the commit that set its version. It is display only and gates nothing:
clients show the commit or count beside the Host version when present. Older daemons, checkouts
and installer-built releases omit it, and older clients strip the unknown field. Keep it optional.

### Optional worker links and explicit delegation off

`COMPAT(workerFreeChoice)`, added 2026-12-23: the optional `server_info.features.workerFreeChoice`
flag means the daemon reads a profile's empty `workerProfileIds` list like an absent one (no worker
links, so each thread chooses its workers' profile or model) and stops a profile's threads from
starting workers only when its optional `delegation` field is `"off"`. Older daemons ignore
`delegation` and still read an empty list as delegation off, so clients offer the delegation
switch, and describe an empty list as free choice, only when the flag is present. Threads frozen
with an empty list before the change choose freely on an updated daemon without re-applying their
profile. Remove the gate after 2027-06-23 once the supported daemon floor advertises the flag.

### Where a saved answer is waiting

`COMPAT(agentQuestionDelivery)`, added 2026-12-24: the optional
`server_info.features.agentQuestionDelivery` flag means that, in thread payloads, an answered
question whose answer is still in its thread's queue carries the optional `answerDelivery` field
(`state`, `since` and an optional `reason`). `state` and `reason` are open strings: clients show an
unknown value as plain waiting. `since` is when the answer was given. An answer that is no longer
queued, or whose thread is archived, carries no field, because it will not be delivered as things
stand. The field is computed when a payload is sent and is never stored; the reply to an answer
request does not carry it.

Listing summaries include such questions beside the open ones only for clients that declare
`waiting_question_answers`. That declaration promises the client stops showing an answered
question it kept as waiting once a summary from a Host with the flag omits it: the answer was
delivered, or is not waiting any more. It may keep showing the question itself. Other clients get
only open questions in summaries, as from older daemons. Remove the gates after 2027-06-24 once
the supported floors advertise both.

### Lean Factory discovery and owner actions

The optional `server_info.features.factoryLean` flag means the daemon has native Lean read handlers
and the built-in Factory plugin is loaded. Clients require `true` before sending Lean reads or a
explicit Factory mode field. The SDK rejects these requests before sending them to older daemons,
whose strict project request schemas lack the mode field. Existing Crew requests omit the field
and continue to work.
Password-authenticated owner connections can read Lean status, view and activity for available
projects. The flag grants no permission and does not guarantee that a given project has a runtime.

`COMPAT(factoryLeanShadow)` applies to the optional `shadow` field of the Lean view. Added after 26.11.2800. Readers must accept its absence from older daemons. Remove the compatibility handling only after the oldest supported daemon supplies observation history.

A project view reports optional `readiness.ownerActions` and `readiness.deliveryActions`. Treat
missing or false values as unavailable. The first needs a verified installation owner transport
and current intake authority. The second needs the verified transport and a ready delivery
delegate. A password-authenticated WebSocket can report readiness. Writes require the verified
installation owner ingress, which rechecks the applicable authority for each request.

Clients that submit revision-bound answers require `readiness.ownerAnswerRevision` and use the
exact choice and revision from Lean status. The daemon compares that revision when saving a new
answer and returns `stale_revision` with the current revision when it has changed. An identical
saved answer can retry regardless of revision. Older clients may omit the revision. This is the
`COMPAT(factoryLeanOwnerAnswerRevision)` compatibility path.

Content-bound answers use the optional `answerBinding` from the escalation in Lean status.
The interface sends it as `expectedAnswerBinding` only if the coordinator confirms support
in the owner session query. The query opts in with `factoryLeanAnswerBinding: true`; existing
interfaces still receive the original session response. A coordinator without support receives
the legacy revision-bound answer. With content binding, unrelated ledger writes leave the
answer valid. Changes to the escalation return the existing `stale_revision` response.

Both compatibility guards were staged on 26.11.2700. After 2027-05-28, retire the older-daemon
absence handling only when the supported daemon floor implements this negotiation. Preserve
optional wire parsing and the checks for runtime availability and owner authority.

Recipe enrollment uses `COMPAT(factoryLeanRecipeGrant)`. The app requires the Host's optional
`readiness.ownerRecipeGrant` flag and requests `factoryLeanRecipeGrant: true` on the installation
owner session. It sends the inspect request only after the coordinator confirms support. Approval
uses the binding and previous grant ID from that inspection. Older clients receive their original
session response. An absent capability leaves enrollment unavailable.

### Scheduled account switches

The optional `agentProfileSwitchAfterTurn` capability gates `afterTurnId` and
`cancelAfterTurnId` on `agent.profile.switch.request`. Without the capability an
older Host could ignore a scheduling instruction and switch immediately. The
first field names the observed turn. The second names the scheduled change
from the queue snapshot. Acknowledgment confirms scheduling only. A completed
switch appears in the timeline. A Host restart interrupts the schedule and
pauses the queue for review.

### Account switch previews and preconditions

The optional `agentProfileSwitchPreview` capability gates `dryRun`, `explanation` and
`sourceScope` on `agent.profile.switch.request`. The client refuses requests containing any
of these fields before transmission when the host lacks the capability. Older schemas strip
unknown fields, so sending a preview or source precondition to an older host could execute an
unconditional switch.

`sourceScope` is a precondition, never caller authority. Its provider, directory and workspace
must match the source checked under the switch lifecycle lock; omitted `workspaceId` means
an unassigned thread, not any workspace. A supplied project must still contain that workspace.
The response's optional `result` reports each outcome and any audit-write failure. Enhancement
callers retain structured refusals; legacy callers still reject `accepted: false` responses.
A refusal carries an optional `refusalCode`, such as `busy`, `managed`, `out-of-scope`,
`source-changed` or `incompatible-target`. Codes are plain strings, so clients must tolerate
codes added later.

Dry runs check source eligibility and scope only, without provider callbacks or saved-history
loading, and give no target compatibility preview. Every dry-run result has outcome `refused`
and an optional `preview` object. `preview.sourceEligible: true` with no `refusalCode` means the
source thread is eligible and in scope while the target account is unchecked
(`preview.targetChecked: false`); `false` comes with a `refusalCode`. Dry-run results omit
provider and settings fields, which describe the target only after a switch. Hosts do not
produce `would-switch` yet; the value stays in the result schema so a later passive target
check needs no new enum value.

Only requests carrying `explanation`, which the agent tool and CLI always send, preserve the
source's permission mode, thinking option and features, and refuse targets that cannot offer
them, including any target in another provider family. App switches send no explanation and
are never refused over a permission mode or thinking level. Within one provider family they
keep each of the thread's settings the target offers. Between provider families an app switch
still takes the target's defaults.

Every switch records what it could not keep in the switch marker's optional `settingsNotKept`
array (`kind` of `mode`, `thinking` or `feature`, the `id`, and an optional `label`); those
settings take the target's default. Older clients ignore the field, and older hosts never send
it. The result's optional `droppedFeatures` lists the same features by id. A feature that is on
and not offered is refused instead of dropped when the request sets the optional
`strictFeatures`, and always when the feature restricts the thread, as Codex Plan mode does. An
older host strips `strictFeatures` and refuses such a switch anyway, so it needs no gate.

### Skill refresh in hosted sessions

`COMPAT(hostedSkillRefresh)`, added 2026-12-19: a session host that advertises `capabilities.skillRefresh` accepts `refreshSkills`, which hands a thread's changed skills to its provider at the next turn. The daemon never sends the call to a host without the capability; a thread there keeps the skills it launched with. Retain the gate through 2027-06-19, once the session host floor supports it.

### Applying saved profile updates to existing threads

The optional `server_info.features.agentProfileApplyUpdates` capability gates `agent.profile.apply_updates.request` and `.response`. Clients require `true` before sending a `dryRun` check or a live apply. An update applies the saved profile's custom instructions, skill policy, helper caps and team, quota reserve policy, and the effort and permissions of the thread's matching model line (switchable with the optional `applyHelperCaps`, `applyQuotaReserve` and `applyEffortAndPermissions` booleans, reported with the optional `helperCapsChanged`, `quotaReserveChanged` and `effortAndPermissionsChanged` item booleans), without changing the thread's model or history. Node access changes never touch a running thread and are reported with `nodeAccessRequiresRecreate: true`. A change the provider cannot confirm, or that a busy session only takes after it restarts, is saved and reported with the optional `appliesAfterRestart`. A thread that moved to another profile while a batch waited is reported as skipped. Older hosts never receive the request; older clients ignore the flag and the optional fields. `COMPAT(agentProfileApplyUpdates)`, added 2026-12-16; retain the gate through 2027-06-16.

### Native session refusals and continuing in a copy

`send_agent_message_response` may carry an optional `refusal` when the thread's native session
could not be resumed. `kind` is an open set of codes (`native_session_busy` today) and
`holder.kind` names the program holding the session when the daemon can tell; clients tolerate
codes added later and fall back to `error`, which states the same in words. `errorCode` stays the
single literal `restart_hold`: released clients validate it as a literal and would reject the
whole reply for any other value, so new refusals never use it.

`agent.native_session.continue_in_copy.request` requires `server_info.features.agentNativeSessionCopy`;
the client refuses it before sending to older hosts. The daemon refuses it for threads it governs
and for a loaded thread with an in-flight turn or permission. It closes an eligible idle runtime before
copying. A repeat is accepted only when the current session records the refused session as its
origin. Moving the thread to a copy leaves the draft in the composer.
`COMPAT(agentNativeSessionCopy)`, added 2026-12-12.

For sessions running under the durable session host, workers request typed refusals with
the `[native-session-busy-v1]` prefix on the existing hello release label. New hosts send the
optional `nativeSessionBusy` error field only to those workers. Older hosts ignore the prefix
and keep their text error. Older workers receive the same text-only frame from new hosts.
The prefix preserves the existing Factory capability suffixes. `COMPAT(sessionHostNativeSessionBusy)`.

## Rewind progress and recovery

`COMPAT(rewindProgress)` was added on 2026-12-19. Remove the fallback after 2027-06-19 once all supported daemons advertise `server_info.features.rewindProgress`.

With this flag the app waits for the Rewind response without the usual deadline. Optional snapshot fields `rewind` and `rewindNotice` describe the operation and any stop notice. The optional `stopping` flag marks a pending Stop. The app sends `rewindId` or `dismissRewindId` on `cancel_agent_request` only to supporting daemons. Older daemons would discard the identifier and cancel the current turn. The optional `stopped` response tells the initiating app to leave the draft alone.

Older apps keep the existing request and cancellation behavior. Against older daemons the app keeps the pending menu and the original timeout. Notices survive a page reload and idle session closure. Restarting the daemon clears them.

## Client capability ownership

The client package advertises the protocol behavior it implements. Add each new capability to
its exhaustive defaults and implement the associated subscription or decoding behavior there.
The app, CLI, and plugins inherit those defaults; they supply only host resources such as browser
automation, or explicit overrides. A schema accepting a message does not establish support for
its delivery semantics.

`COMPAT(profileSwitchStopTurn)`, added 2026-12-18: clients that offer **Stop turn and switch** advertise `profile_switch_stop_turn`. The capability changes no message. When an owner app without it sends a plain profile switch to a thread with a running turn, the daemon keeps the `busy` refusal code and replaces only the error text with a request to reload or update the app, because that app shows the retired two-step dialog and cannot stop the turn itself. Dry runs, requests made for an agent, the CLI and service clients keep the plain refusal. Apps released between the stop-turn request and this capability get the reload text only when a thread becomes busy between opening the dialog and confirming, and reloading gives them the capability. Remove the rule after 2027-06-18, once the supported client floor advertises it.

`COMPAT(previewModels)`, added 2027-01-01: clients that render interactive 3D `.glb`/`.gltf` artifacts advertise `preview_models`, and supporting daemons advertise `server_info.features.previewModels`. Because older clients validate `PreviewKindSchema` as a closed enum without `"model"`, the daemon filters `kind: "model"` versions (and orphaned variant sets) out of `previews.list.response` and `previews.action.response` unless the requesting client advertises `preview_models`. Question Card `option.media` carries `.glb`/`.gltf` using the existing open `mimeType` field (`model/gltf-binary` and `model/gltf+json`) with no schema break. Remove the outbound filter gate after 2027-07-01 once the client floor supports `"model"`.

`COMPAT(globalTasksProjection)`, added 2027-01-01: daemons advertise `server_info.features.globalTasksProjection` when `projectAgentSnapshotSummary` projects lean summary task items (`checksSummary`, `wakeConditionKind`, `linkedAgentId`, `category`, `blockedBy`, and lifecycle timestamps, omitting archived and historical completed items while reporting `taskHistoryCounts: { completed, archived }`) and `agent.checklist.get.request` accepts optional `filter` (`"all" | "active" | "completed" | "archived"`), `offset`, and `limit`, returning optional `total` and `hasMore`. All fields are optional so older clients ignore them and older daemons return full unpaginated checklists. Remove the pagination feature gate after 2027-07-01.

`COMPAT(artifactsArchive)`, added 2027-01-01: `PreviewVersionSchema` adds an optional `archivedAt` timestamp and `PreviewsActionSchema` adds `{ kind: "archive", scope: "thread" | "workspace" | "lineage" | "version", archived: boolean }`, gated by `server_info.features.artifactsArchive`. Older apps ignore `archivedAt` and continue using legacy remove/clear actions; against older daemons the app falls back cleanly to legacy removal. Remove the feature gate after 2027-07-01.

On capable daemons, connecting creates no timeline or event demand. Client subscriptions own their network membership,
release it on unsubscribe, and restore it after reconnect. Raw message observers inspect traffic
without requesting streams. Application caches and which agents are visible remain caller-owned.

## Terminal ANSI replay

Terminal replay intentionally drops JSON-era apps, an exception to the general cross-version policy:
use app v0.1.81 or newer. Earlier apps omit `restore` and reject ANSI Restore (`0x05`), so they show
only subsequent live output, without the existing screen or history.

`terminal_chunked_replay` is SDK-owned delivery behavior. The daemon sends new binary opcodes only to a source
advertising the capability. The SDK keeps the established subscribe request against older
ANSI hosts and normalizes their single Restore frame into begin/data/end. `observeTerminal` defaults
to an explicit full snapshot: omitting restore on an ANSI-era host selects its discarded JSON path.
Explicit caller restore modes and history counts pass through unchanged. JSON snapshot
wire declarations remain accepted, but JSON snapshot frames have no rendering runtime.
Terminals require `terminal-restore-modes`; older hosts show an update message without attaching.

## Binary chunking

`binary_chunking_v1` in hello and optional `server_info.features.binaryChunkingV1`
negotiate connection-scoped framing. Application serializers and routed envelopes use
the same boundary. Small messages and handshakes keep their existing representation.
Older peers retain existing frame limits.

The reserved binary opcode `0x31` is followed by version `1`, original kind
(`0` text, `1` binary), and START/END flag bits `0`/`1`. Remaining bytes are an
unchanged slice. There is no total length or chunk count; a future receiver can
consume slices incrementally. Today the receiver buffers up to the existing
100 MiB logical limit and decodes UTF-8 only after END. Transfers cannot interleave.
Disconnect clears partial state and negotiation.

The lower transport supplies its plaintext frame budget, including encryption
overhead. The sender waits for drain between chunks while ordinary messages keep
the existing delivery path. Slow-client protections count messages queued behind
an active transfer as well as bytes already in the socket.
The framing module never selects an encryption construction.

Drain pacing holds per physical hop, not across a routed host. The destination host
waits only for its own socket to the routing daemon. The routing daemon forwards each
channel frame as soon as it arrives and closes the route with `resource_limit` once the
receiving client's socket would exceed 32 MiB. It cannot pause one route, because every
route to that host shares one link, and pausing it would stall sibling routes. A routed
transfer larger than 32 MiB therefore succeeds only while the receiving client keeps up
with the host link. Per-route flow control needs a negotiated credit message from the
routing daemon to the destination host.

Native uploads retain the platform's existing queue limits. React Native's
WebSocket does not report its queued bytes, so the client cannot wait for native
drain. Android's installed OkHttp transport closes when a send would put more
than 16 MiB in its queue. The native transport disables outbound chunking, including
on routed channels, and retains its existing single-frame admission errors.
Inbound chunking remains enabled; daemon-to-native responses use the daemon's paced writes.

## Owned observations

`owned_subscriptions` and `server_info.features.ownedSubscriptions` negotiate the source-owned
contract described in [architecture](architecture.md#websocket-protocol). The client selects delivery
behavior once at its connection boundary. App workflows use the same observation interface on both.

With an older daemon, the client uses the existing connection and legacy RPCs. Directory subscriptions
remain shared and last-query-wins. Local handle IDs identify listeners; they do not promise independent
server filters. Timeline and event membership retain their existing shared behavior. Releasing a handle
detaches its listener and uses the old unsubscribe operation where one exists. Broadcast-only hosts keep
broadcasting; readiness there means local attachment, not a daemon acknowledgement. No extra sockets
or multiplexing emulation are introduced.

Preserve established workflows when changing delivery internals. Independent filters and quiet
connections require a capable daemon; opening the app, reading history and using terminals do not.
Pre-registry workspace grouping and legacy event normalization belong inside the client boundary.

Old clients keep their existing wire shapes and slot behavior at the daemon's source boundary.
The adapter keys legacy slots by physical socket, so an old connection cannot replace a modern
sibling's observation even when both use the same logical client ID. Optional wire IDs stay accepted
for parsing compatibility; modern requests cannot select their subscription ID.

Workspace setup details negotiate `workspace_setup_observation` with
`server_info.features.workspaceSetupObservation`. Capable clients cannot request details through
the legacy session event category. The setup panel owns a workspace-scoped observation while
active and visible; directory metadata signals failures without requesting output. Older clients
retain their legacy event delivery. A new app makes no setup event demand on older hosts and
requires a host update to view details. Subscription-capable older hosts honor that absence of
demand; broadcast-era hosts require an update before wire silence is guaranteed.

## The Nova bridge's repeated listing

`COMPAT(novaBridgeListing)`, added 2026-12-24: installed Nova bridges read the whole thread
directory, archived threads included, again five seconds after each read ends. Once a socket has
received the full list, the daemon answers that repeat with only the threads that changed, in a
normal response whose `pageInfo.hasMore` is false. The wire shape is unchanged.

This is the one listing whose content depends on the client's name. Installed bridges advertise no
capability, and other callers, such as the installation's restart check, send the identical request
and must see every thread. The short answer therefore needs an `mcp` client whose ID starts with
`nova-bridge-` and exactly that request; any other request field the daemon knows disqualifies it. A
field it does not know is dropped by parsing first and changes nothing, so a future bridge that needs
the full list from these daemons must use another client name. The record of what was sent belongs to
one session and one socket. A reconnect, an unfinished list,
another page size, overlapping reads, more changes than one page holds, or five minutes since the
last full list began all bring the full list back.

Do not copy this for new clients: gate them on a capability. A bridge that asks for changes
explicitly, in an optional request field or through an advertised capability, retires the name
check. Remove it after 2027-06-24, once every supported bridge does.

## Every shim is tagged and dated

A shim that exists for old-app or old-daemon support carries a comment naming it, the version it arrived in, and when it can go:

```ts
// COMPAT(workspaceFileEditing): added in v0.2.0, remove after 2027-01-18 once daemon floor >= v0.2.0.
```

`rg "COMPAT\("` is the full cleanup backlog, so:

- One tag per shim, at the site that has to be deleted.
- Give it a name, a version, and a removal condition or date. Six months out is the usual default.
- Never bury compatibility in an untagged `??` fallback or an optional-chain tunnel. Untagged back-compat never gets removed, because nobody can find it.

When a tag's condition is met, delete the shim and the tag in the same change.

## QA

Tests don't fully cover compatibility. If you touched `packages/protocol`, say in the pull request why an older app still parses your message and why an older daemon still satisfies your app. See [qa.md](qa.md).

## Schedule configuration revisions

Schedule configuration edits can use `expectedConfigurationRevision` when the host advertises `scheduleConfigurationRevision`. Pass the revision returned by inspection, or explicit `null` for a legacy record without one. The daemon compares it within the serialized update and rejects a stale edit before changing the record. Reload and reconcile edits after a conflict. Omitted revisions retain older clients' partial-update behavior.

Configuration revisions change when the name, prompt, cadence, target configuration, maximum runs or expiration changes. Run history, quota observations and pause/resume activity preserve them. Revisions protect configuration edits; they do not establish quota authority or reset account accounting.

The schedule update CLI inspects the record before editing and supplies its revision on capable hosts, including explicit `null` for a legacy record. It reports conflicts without retrying. Older hosts retain ordinary partial updates when no revision is present; a known revision is never discarded to force a write.

## Schedule creators

A stored schedule may carry an optional `createdByAgentId`: the thread that set it for itself. The daemon fills it in for `create_heartbeat` and for a `schedule/create` request with a `self` target; no request field sets it directly. A manual Stop holds a schedule only when this names its own target thread. A daemon that predates the field drops it, and a record without it runs as before. Clients need no capability check, because none of them sends or requires it.

## Schedule quota policies

A client must require `server_info.features.scheduleQuotaPolicy === true` before creating a schedule with `target.config.quotaPolicy` or updating `newAgentConfig.quotaPolicy`, including explicit removal with `null`. An older daemon may discard an unknown policy field and launch ordinary work. The client rejects these writes before transmission rather than retrying without the policy. Schedule writes that omit the policy retain their existing compatibility behavior.

The capability means the daemon recognizes quota policies and fails closed when it cannot execute governed work. It does not certify available usage telemetry, account authority, a ready execution backend, or permission to remove an enforced account policy. Those remain server-side admission requirements. Protected writes use the existing nonqueued request path, so a disconnected client cannot replay them onto a different host after reconnecting.

Policies with `estimatedHourly` also require `estimatedHourlyQuota`. Older
quota-aware hosts may strip that optional field; clients must reject the write
before transmission. The capability recognizes the policy and holds missing
estimates. It does not certify a configured observer or execution backend.

Estimated accounting uses a persisted hour of increases in the bound weekly
allowance window, including usage outside the scheduled execution. It is not
attributable billing. Missing history, a read gap beyond the freshness bound,
an account or authentication change, or a quota reset requires a new continuous
hour before admission. Native observations remain separate from these estimates.
Confirmed execution termination can release an estimated-policy execution slot
without a provider billing receipt; retained estimates still govern subsequent
admission. Strict consumption policies retain their settlement requirements.

## Schedule profiles

`COMPAT(scheduleProfileId)`, added 2026-12-20, remove the gate after 2027-06-20 when all supported Hosts advertise it: a `new-agent` schedule target may carry an optional `profileId`. Each run then starts the way an agent's helper on that profile does: the live profile's models and the owner's account order choose the account even if the profile's provider family has changed, and the selected account is checked for room before the prompt is sent. The stored provider only determines whether the schedule's provider-specific options can carry over. A profile that no longer exists refuses the run, recorded in the schedule's run history; the run never falls back to the stored account. A schedule with a quota reservation keeps its reserved account. Records without the field run as before.

A client must require `server_info.features.scheduleProfileId === true` before sending `schedule/create` with `target.config.profileId`. An older daemon would strip the unknown field and run the stored account, so the client refuses the write before transmission and never retries without it. The check reads the connected Host's `server_info`, which the client clears while it reconnects, and schedule writes use the nonqueued request path: a create cannot be queued or replayed onto a Host whose capabilities are not yet known. The daemon's own `create_schedule` agent tool needs no gate. Editing a schedule's profile is not offered; `schedule/update` carries no `profileId`.

## Governed run custody

Before preparation, the scheduler saves an optional `governorPreparation` attempt identifier and occurrence timestamp. This record survives a crash before a run exists. A retained attempt requires trusted reconciliation before another preparation, and blocks deletion or custody-changing edits, including replacement by name. A missing driver cannot clear it. The driver must journal its exact reservation and execution custody before acquiring resources; scheduler metadata is not that authority journal.

A governed run records optional `governorBinding` metadata containing its verified account and reservation identifier. Admission atomically transfers the preparation identifier into `governorPreparationId` on that run. Resumption requires the exact retained binding; a legacy run without one needs reconciliation. These fields link recovery records and do not grant execution authority.

Unused prepared work must revoke dispatch immediately and freeze through trusted custody, including when persistence fails or the schedule expires. Freeze completion means durable state and verified settlement, not an interrupt acknowledgment. It preserves accounting reservations. Failed cleanup retains the preparation or bound run for recovery.

Restart recovery, edit guards and deletion guards recognize unfinished governed work independently of the schedule's editable quota policy. A frozen run remains unfinished. Deletion checks run inside the schedule mutation, and admission verifies the current record before asking the driver to prepare work. Older clients may omit these optional response fields, but replacing the daemon with a policy-unaware version still requires separate installation safeguards.

## Worker teams

The profile editor requires both `server_info.features.workerTeams` and the installation profile snapshot's `workerTeams` flag. The coordinator advertises support only when every environment understands teams. An older editor can omit `workerProfileIds` when saving an existing profile. The coordinator preserves the prior list in that case. An empty list explicitly clears the team. The legacy `workerProfileId` field remains available.

A team-aware daemon treats an explicitly empty team as a prohibition on delegation. A nonempty team also saves its first member in the legacy worker slot. On rollback, a daemon that predates worker teams reads only that slot. For an empty team the slot is blank, so the older daemon treats the profile as an ordinary agent profile.

Before rolling back, stop supervisors that rely on an empty team and pause any schedules or automation that could launch or resume them. Resume those threads and launchers after the daemon advertises `workerTeams` again.

## Shared provider removal

Clients require `server_info.features.installationProviderRemoval === true` from each configured environment before removing a provider from the shared catalog. The optional `removed` marker preserves identity and credentials while disabling new launches.

Owner settings requests opt into this marker with `X-Vorteo-Provider-Removal: 1`. Responses to older clients omit it because their provider schema rejects unknown fields. While a removed provider exists, older clients cannot replace the provider catalog; they receive a revision conflict and must refresh to the current client. Other shared settings remain editable. Upgraded clients restore a definition explicitly with `removed: false`.

## Account chosen by the owner

`COMPAT(accountChosenByOwner)`: the optional `accountChosenByOwner: true` on a new thread's create config says the owner pressed that account in the new-thread Account step. A profile launch then tries the profile's models, in order, on that account only, and holds with a readable reason when none can run; without it, the owner's account order decides. The flag describes one launch: the daemon removes it from the config before creating the agent, so it is never stored and never replayed by a restart, reload, switch or schedule. An older daemon strips the unknown key and launches as before; an older app never sends it, so its launches follow the order. No capability gate is needed because the older behaviour is the safe default. Only the owner app's own create requests, without a calling agent, count the flag. Every other create request that carries a saved profile (a command-line client, an agent through a session) ignores it and follows the profile's order, so the account it names is not kept; one without a profile keeps its account. Today's `vorteo run` cannot name a profile, so its creates keep the account they name.

## Installation profile list

`COMPAT(profileLibrary)`, added 2026-12-09: the coordinator keeps one installation-wide profile list (version 2: ordered models per profile, an overall default, earlier ids) beside the per-provider groups that older builds read and write. Each piece is opt-in, so an older build on either side sees exactly what it saw before:

- **Owner header `X-Vorteo-Profile-Library: 1`.** An owner client that sends it on the profile read and PATCH routes gets `profileLibrary` in the snapshot, and the response repeats the header. An older app never sends it, gets the snapshot it always got, and keeps editing the per-provider groups. A newer app talking to an older coordinator gets no list and no header back, and shows the per-provider settings as before.
- **Daemon admission `?profileLibrary=1`.** A newer daemon asks for the list on `/api/installation/profiles/admission` and holds it in memory only; its `config.json` never stores it, because an older daemon parses that file strictly. An older daemon does not ask and gets no list, since it parses admission strictly too. An older coordinator ignores the query, and the newer daemon then resolves profiles by the per-provider groups. Without a list, an id only the list knows (an earlier id recorded in it) is refused with "Selected profile not found."; a multi-model profile launches on the model older readers see for it.
- **`PUT /api/installation/owner/profiles/library`.** Only a client that read the list saves it. The save rewrites the per-provider groups in the same revision, so an older app's save in between makes it conflict (409). A list the groups cannot represent is refused with 400 `{ error, profileId }`. A refusal that saving again cannot fix answers 400 `{ error, code }`; 409 means only that the profiles changed since the caller read them. An older coordinator has no such route; a newer app never calls it without a list.
- **`shared-profiles/library.json`.** The list lives in its own file, so an older coordinator never reads, rewrites or drops it. Edits an older build makes to the groups meanwhile, including a group's default, are adopted into the list at the next start. The first creation of the list writes a record of what it could not carry over to `shared-profiles/migration-issues/` and logs it once. A `library.json` this build cannot read (a later version or a damaged file) is left exactly as it is: the coordinator starts without the list, serves no list to owner or daemons, refuses a list save with 400 `code: "profile_list_unavailable"`, and keeps per-provider saves working. Restoring the file and restarting brings the list back with those edits adopted. A list save writes a pending record, `shared-profiles/library.pending.json`, holding the save and the last confirmed groups and list; then the groups; then `library.json`. It answers success only once `library.json` holds it. After any failed write it tries to put both files back and reads both back: both holding the previous state answers 503 `{ error, code: "profile_list_not_saved" }` (nothing changed); anything other than the save or the previous state answers 503 with `code: "profile_save_unfinished"`, keeps the record, and later saves answer `profile_list_not_saved` until the record is settled. A start, a later save or a synchronization pass settles it from the groups on disk: the save's groups take the save's list, the previous groups the previous list, other groups `library.json` as it stands. Every reader takes the list as the reconcile of `library.json` with `state.json`, so an older coordinator's edits after a rollback arrive like an older app's. Older coordinators never read the pending file.

The daemon also reports `server_info.features.profileLibrary: true`. Nothing reads it yet; the coordinator and the app rely on the opt-ins above instead.

### Owner-confirmed profile deletion

`COMPAT(profileUnlink)`, added 2026-12-19. The optional snapshot flag `preserveWorkerSettings` lets list editors send `preserveWorkerSettings: true` on the library PUT. The coordinator preserves stored helper fields by ID, including empty overrides and inheritance. Omit the option on older coordinators, which parse that body strictly. Group PATCH and existing list saves retain their original meaning.

Only when the owner snapshot advertises `profileUnlink: true` can the editor POST to the following owner routes under `/api/installation/owner/profiles/`. The coordinator requires durable recovery storage and compatible environments. Unknown support disables the enhancement. Keep reading all existing fields and enforcing them at launch.

- `delete-preview` accepts `profileId` and `expectedRevision`. It returns the target, affected profiles with remaining choices, changed provider defaults, the next default, the revision and an opaque confirmation. `defaultChanged` includes every installation, provider and helper default change. `nextDefault` names the installation default only. `providerDefaults` remains the list of changed helper defaults.
- The optional `defaultChanges` array reports `previous` and `replacement` for each change. Installation and provider entries carry a named profile or null for none. Helper defaults carry ordered lists, empty when none remain. `affected` identifies incoming links and optional `outgoingHelpers` lists the target’s choices.
- Confirm every deletion in a dialog that names the profile. Show the current impact before asking the owner to confirm. `requiresConfirmation: false` means only that no additional defaults or links change. A missing flag also requires confirmation. Discard the confirmation when the revision changes.
- `delete` accepts those same inputs plus the confirmation. The coordinator recomputes the change and rejects a mismatch. It keeps true launch aliases protected. Removing the last member saves an empty list of worker links. On a Host that advertises `workerFreeChoice`, a thread then started on that profile chooses its own workers; an older Host reads the empty list as delegation off. To stop a profile's threads from starting workers, set `delegation: "off"`.
- The app shows no Undo control. The private owner recovery route `undo-delete` accepts the current `expectedRevision` and `operationId` from the optional `profileUndo` on the snapshot. Both writes return the updated snapshot including the list. A later edit closes the recovery window. A conflict requires a new read and confirmation.

`COMPAT(profileReassign)`, added 2026-12-23. Only when the owner snapshot advertises `profileReassign: true` may `delete-preview` and `delete` carry the optional `replacementProfileId`; older coordinators parse those bodies strictly and refuse the key. With it, one save deletes the profile and moves its earlier ids, helper links and default to the replacement, and the deleted id becomes an earlier id of the replacement. The impact then carries the optional `replacement`, `movedEarlierIds` and, when the replacement cannot be a helper and the links are removed instead, `helperLinksRemoved`. The preview and the delete must name the same replacement, since the confirmation covers it. Without the flag, keep the original deletion and its refusal for a profile with earlier ids.

The private record in `shared-profiles/deletions` precedes the pending list write. Only the corresponding committed state can activate the record. The coordinator keeps up to 50 receipts, pruning the oldest inactive receipts first and preserving the current recovery. Recovery checks the source bindings as well as the ordered list and groups. Restore affected profiles before rolling back to a daemon that cannot enforce empty teams.

## Profile Node access

`COMPAT(agentProfileNodeAccess)`, added 2026-12-19: a profile may carry an optional `nodeAccess`, either `{ mode: "none" }` (chat-only: the thread launches without tools and without Nodes) or `{ mode: "selected", includeMainHost?, nodeIds?, primaryNodeId? }`. Daemons that apply it advertise `features.agentProfileNodeAccess`. The selection is only a starting point for a new thread: an explicit Node list in the create request wins, a thread started by another thread gets the profile's list cut to that thread's Nodes, a top-level start from anything but a direct owner app session gets none, and a profile switch never changes a thread's Nodes (a switch onto a chat-only profile only removes them). Both union arms pass unknown keys through. An older daemon strips the field and launches as before; an older app neither shows nor edits it. Apps must not offer, edit or launch a profile that carries `nodeAccess` on a Host that does not advertise the feature. Remove the gate after 2027-06-19, once the supported daemon floor applies it.

## Profile permission level

`COMPAT(profilePermissionLevel)`, added 2026-12-19: a saved profile can set one permission level for every model line, with effort still set per line. The recognized ids are `read-only`, `ask-first`, `accept-edits`, `auto` and `full-access`. The field stays an optional string, so a Host that meets an unknown word refuses that profile with “This profile needs a newer Vorteo.” A writer saves each resolved `modeId`, including a stricter fallback when the provider does not offer the chosen level. A Host or app that ignores the level can use those saved modes, so no capability flag is needed. Profiles without a level keep their existing mode choices. Remove the compatibility note after 2027-06-19.

## Automatic goal holds

Queue and restart continuation holds use the existing native goal status `blocked`.
The durable hold receipt owns automatic resumption after the matching queue or
restart condition clears. Explicit goal edits and manual pauses release that
ownership; completion and usage limits are never cleared by recovery.

`COMPAT(queuePausedHold)` reads older receipts whose recorded goal is `paused`.
Recovery requires the same goal identity, status and update timestamp. A paused
goal without a matching receipt remains manually paused. Retain this reader until
persisted receipts from releases that wrote automatic pauses have been drained
or explicitly reconciled. No new wire status or required field is introduced.

## Blocked checklist items

Daemons advertise `features.checklistBlockedStatus`. Clients require it before writing
`status: "blocked"`, and advertise `checklist_blocked_status` to receive that value.
Older clients receive blocked items as incomplete pending items in checklist replies,
agent snapshots and todo timelines. The stored status and task metadata remain unchanged.
A stale edit using the downgraded snapshot fails its existing `expectedTask` check.
The blocked status is discretionary and independent of `blockedBy` prerequisite edges.

## Checklist wake conditions

The optional `wakeCondition` field describes a deadline, an explicit GitHub PR state,
a workflow run and attempt, or named required checks on a pinned PR head SHA.
The PR state `closed` means finished by closure or merge; `merged` requires a merge.
Create and update mutations accept `null` to clear it; stored items omit cleared fields.
Structural wire parsing is separate from date and target validation during mutation.
Provider-owned tasks remain read-only.

The SDK requires `features.checklistWakeConditions === true` before sending a condition,
including explicit clearing or a condition in an update/delete `expectedTask` snapshot.
Ordinary checklist writes retain their existing capability requirements. Old clients
ignore the optional response field, and new clients accept its absence. A snapshot
that omits a stored condition fails optimistic concurrency, so an older client cannot
unknowingly edit or delete a conditioned task. Supplied conditions compare exactly.

The daemon stores generations and claim receipts separately from editable task metadata.
Serialized mutations reject non-null condition writes unless the live runtime reports
complete monitoring support. Clearing and ordinary writes remain available. Bootstrap installs the condition monitor and shared GitHub adapter together. The advertised
capability and mutation guard use the same live readiness callback, which refuses writes
while monitoring is stopped or the daemon is draining. Shared wake admission preserves holds and validates exact
claim receipts before reservation. Schema acceptance alone does not promise
a wake. The capability reports installed monitoring support; per-target availability remains
live daemon state, outside wire fields and editable metadata. Unavailable targets remain
armed but regain eligibility under the existing opt-in review ladder, without resetting it.
The first concrete unavailable reason is recorded once per generation separately from claims.
Enable readiness and the capability only when all accepted condition kinds have evaluators.

## Moving a thread

Daemons advertise optional `features.agentMove` when they accept `agent.move.request`, which moves a thread to another workspace on the same daemon, and answer with `agent.move.response`. Both are new namespaced messages; a client sends the request only after it saw the capability, so older daemons never receive it. The request may carry an optional `callerAgentId` naming the thread on whose behalf a client asks, which applies that thread's project limit; a client that omits it asks as the owner. The response reuses the common action payload and adds an optional `refusal` string, kept open so newer daemons can add reasons; clients show `error` and treat an unknown `refusal` as a plain failure. No snapshot field changes: a moved thread's existing `workspaceId` and labels carry the result, and older clients regroup it from the ordinary thread and workspace updates.

## Attaching a thread

Daemons advertise optional `features.agentAttach` when they accept `agent.attach.request`, which puts a detached thread back under the thread that created it on the same daemon, and answer with `agent.attach.response`. Both are new namespaced messages; a client sends the request only after it saw the capability, so older daemons never receive it. The request carries `agentId`, `parentAgentId` and an optional `subscribe` that restores the parent's finish watch. A refused response carries an optional `refusal` string. It is open, so clients show the `error` text and treat an unknown reason as a plain refusal. Current reasons are `not-found`, `archived`, `self`, `loop`, `remote-parent`, `already-attached`, `not-creator` and `changed`.

`agent.detach.response` gains optional `previousParentAgentId` and `removedParentSubscription`. Older daemons send neither, and a client then offers no undo.

`COMPAT(agentAttach)`, added 2026-12-23; drop the gate after 2027-06-23.

## Thread journals

Daemons advertise `features.agentJournal`. The interface gates the journal card on that capability. Journal entries travel as an optional `journal` array in existing agent snapshots; older clients ignore the field, and newer clients still accept snapshots that omit it. No new WebSocket message type is sent to older clients. The caller-bound MCP tools assign append sequence and timestamp on the server, commit before broadcasting, and deduplicate retries by entry ID. Ordinary agent snapshot writes preserve the durable journal.

Daemons advertise `features.agentDefaultModel`. An agent snapshot may carry an optional `defaultModelId`: the model an imported thread was given because its conversation recorded no model the provider's catalog advertises. The field describes the fallback selected at import time. The daemon clears it after an explicit model or reasoning selection, a switch to a different provider or recovery of recorded settings when re-importing an archived thread. Clients can identify an untouched fallback when `model` equals `defaultModelId`. Only providers that read session files set it; others restore their own model or none. At import the daemon reads only the last model and reasoning level from the conversation's session file, after the provider's private-session check, and applies them only when the catalog advertises them; a missing, unreadable or unfamiliar file counts as unknown. Older clients ignore the field. Clients that consume it accept snapshots that omit it. A daemon that predates the field can drop it when saving a thread after rollback. `COMPAT(agentDefaultModel)`: added 2026-12-08; remove the gate after 2027-06-08, once the supported daemon floor includes it.

Daemons advertise `features.agentImportHold`. An agent snapshot may carry an optional `importHold` with the time a thread was brought in from a folder, and `liftedAt` once the owner lifts its hold; the thread is held while `liftedAt` is absent. Clients may send `agent.import.lift_hold.request` (mapped to `daemon.manage`) only to daemons that advertise it. The daemon answers the lift only for the owner's own app, checked before anything else, and only with `acknowledged: true`; the reply goes to the asking connection with a fixed code. Older clients ignore the field and never send the request. `COMPAT(agentImportHold)`: added 2026-12-19; remove the gate after 2027-06-19, once the supported daemon floor includes it.

Daemons advertise `features.agentDeleteCheck`. An agent snapshot carries optional `deleteCheckOff: true` while the owner has the delete check of Claude's Bypass mode off for that thread; `currentModeId` stays `bypassPermissions`, so an older client shows ordinary Bypass. Clients send `agent.delete_check.set.request` (mapped to `daemon.manage`) only to daemons that advertise it. The daemon answers it only for the owner's own app, checked before anything else, and turns the check off only with `acknowledged: true`; refusals carry a fixed code. An older daemon drops the stored mark, so the check is on. The session host takes the mark through `setDeleteCheckOff`, sent only when its snapshot advertises the `deleteCheck` capability. It drops the mark at every attach, before the daemon can drive the session, and the daemon sends it again from the thread's record; so an older daemon that takes over a running session gets one with the check on. `COMPAT(agentDeleteCheck)`: added 2026-12-24; remove the gate after 2027-06-24, once the supported daemon floor includes it.

Daemons advertise `features.heldRefusalNotice`. While a thread is held, the `importHold` snapshot field may carry an optional `refused` list: one entry per sender whose messages were refused, with its `kind` (`thread`, `schedule` or `worker`; clients read an unknown kind as `thread`), its name as of the latest refusal in `from`, and a `count`. The daemon counts per sender id, which it keeps to itself, and lists at most 20 senders; refusals from any further sender come as one last entry of kind `others` with an empty `from`. The refused text is never stored or sent. The list is cleared when the hold is lifted. Older clients ignore it. `COMPAT(heldRefusalNotice)`: added 2026-12-19; remove the gate after 2027-06-19, once the supported daemon floor includes it.

Daemons advertise `features.hostConversationSources`. Clients send `agent.import.host_source.find_conversations.request` and `agent.import.host_source.import_conversations.request` (both `daemon.manage`) only to daemons that advertise it. The daemon answers only the owner's own app, checked before any file is touched; replies, including one `.update` per conversation of a real run, go only to the asking connection, and refusals are fixed codes. The import request names the listing it plans from and the conversation ids, never a path to read again; its optional `settings` is `account_default` (the default) or `own`. The `importHold` snapshot field may carry an optional `source`, the named folder's own name. Older clients never send the requests and ignore the field. `COMPAT(hostConversationSources)`: added 2026-12-19; remove the gate after 2027-06-19, once the supported daemon floor includes it.

Daemons advertise `features.agentTimelinePromptIndexAfterSeq` when `agent.timeline.list_prompts.request` accepts optional `afterSeq` and returns only prompts after that timeline position. The interface sends the field only to capable daemons; older daemons would strip it and return the complete index, which older interfaces continue to request. Prompt rows keep their sequence once appended, so a suffix extends the held index for the same epoch.

Journal entries and append input accept optional `machineContext` text for agent reference details. The card renders only `text`; machine context remains available in journal reads and snapshots and is not a secret store. Older entries omit it, and older clients ignore it. Agents must inspect the append tool schema before sending this field to an older daemon; no client write path assumes support. Retries must retain both text and machine context exactly. The short-summary limits are writing instructions, not a narrowing of the existing wire text schema; historical entries remain readable.

## Reply models

Daemons advertise `features.agentReplyModel` and add an optional `model` to `assistant_message` timeline items, holding the model the provider reported for that reply. The app shows it in the turn footer only with the capability. Older clients ignore the field, since generated validators pass unknown keys through and Zod object schemas strip them; newer clients accept replies without it and show no model. Chunk merging on both sides keeps a reply's model and never joins replies that report different models. The app's local timeline cache stores the field; an older app's strict cache schema rejects such a cache row and refetches it from the daemon. A newer app can reuse rows stored by an older app, so those rows keep their original grouping and may omit the model until history is refetched. No request changes, and the configured model is never substituted.

## Open questions

Daemons advertise `features.agentQuestions`. The interface gates the Open questions card, its sidebar count and answering on that capability. Questions travel as an optional `questions` array in existing agent snapshots; older clients ignore it and newer clients accept snapshots that omit it. The only new message pair is `agent.questions.answer.request` and its response, sent only by clients that saw the capability, so older daemons never receive it. Agents ask, revise and withdraw through the caller-bound `get_questions` and `update_questions` MCP tools; no agent operation can answer. Answers are idempotent per question: repeating the same text returns the saved state, while a different answer is rejected. Ordinary agent snapshot writes preserve the durable questions.

The daemon accepts answers only from sessions whose hello declared `mobile` or `browser`, and records `answeredBy` as `<client type>:<client id>`. The client type is self-declared, so this keeps bridges, CLIs and hubs from answering by mistake but is not authentication: every password or local-credential session is the same owner principal. A saved answer is marked `answerDeliveredAt` only after its message is durably queued under a stable operation ID; loading a thread queues any answer still missing that marker, so delivery survives crashes without duplicates. Journaling the answer is best effort after delivery. Snapshots omit withdrawn questions, and the daemon keeps the newest 20 closed questions once their answers are delivered. Rolling the app back to a version without question support drops cached thread rows that contain questions; the replica cache deletes rows it cannot parse and refetches them, so no directory read fails.

Daemons that validate typed questions also advertise `features.agentQuestionInputs`. Questions gain optional `input`, `recommendedOptionIds`, `answerOptionIds`, `answerNote` and `answerSource` fields, and the answer request gains optional `optionIds`, `note` and `source`. `recommendedDefault` and `answer` stay required strings, so an older client shows a typed question as free text and can still answer it in text, which the daemon accepts. The client sends the new answer fields only when the daemon advertises the capability; an older daemon would strip them anyway. A typed question's `input` is part of the ask retry identity, so reusing an ID with different options is a conflict.

Daemons that route subagents' questions quietly up the parent chain advertise `features.agentQuestionEscalation`. Questions gain optional `audience`, `reviewerAgentId`, `reviewerAssignedAt`, `escalationTrail`, `escalatedToOwnerAt`, `answeredByRole` and `answeredByTitle` fields, `ask` mutations accept an optional `audience` routing hint (`"auto" | "owner"`), and agent snapshots gain an optional `triageQuestions` array carrying open questions currently under supervisor review (`audience: "supervisor"`). To keep older clients from surfacing supervisor-stage questions prematurely in the owner's Global Open Questions inbox, `AgentSnapshotPayload.questions`, `agent.questions.answer.response` and `agent.questions.withdraw.response` omit open questions with `audience: "supervisor"`, and `countOpenQuestions` counts only owner-stage open questions while `workerHold` still holds supervisor-stage open questions as `"waiting"`. Older clients ignore `triageQuestions` and the new optional fields, and receive the card normally in `questions` once promoted to `audience: "owner"`; newer clients accept snapshots that omit them. `COMPAT(agentQuestionEscalation)`: added 2026-12-19; remove the gate after 2027-06-19, once the supported daemon floor includes it.

`COMPAT(agentQuestionDefaultWake)` (added 2026-12-24; remove the gate after 2027-06-24, once the supported daemon floor includes it): daemons that wake a thread when its question's default time passes advertise `features.agentQuestionDefaultWake`. `AgentQuestion` gains two optional timestamps. `defaultPassedAt` is when the daemon saw `defaultAppliesAfter` pass on an open question, and `defaultNoticeDeliveredAt` is when it started the turn that tells the thread. Neither says that the thread applied the default, so clients word it as "Default time passed" and keep the question answerable. Setting or clearing `defaultAppliesAfter` removes both. Older clients ignore the fields. An older daemon drops them when it next saves the thread, so after a downgrade and a new upgrade a question that is still open can be announced to its thread once more.

### Answers bound to the question the owner saw

`COMPAT(agentQuestionAnswerFingerprint)` (added 2026-12-19): `agent.questions.answer.request` gains an optional `shownFingerprint`, computed by `questionFingerprint()` in `agent-questions.ts` from the question's wording, reason, recommendation, options and recommended option ids. A daemon that receives it refuses the answer with a conflict when the question has changed since (an update by the asking thread or a rewrite during parent review), so a delayed reply can never answer a different question. Older daemons ignore the field and accept the answer as before; older clients omit it and are not checked. No capability is needed because both directions keep today's behaviour.

### Postponed questions

`COMPAT(agentQuestionPostpone)` (added 2026-12-24; revisit after 2027-06-24 once the supported daemon floor includes it): daemons advertise `features.agentQuestionPostpone` when the owner can put an open question off. `AgentQuestion` gains an optional `postponedAt` time. The question's `status` stays `open`, so an older client ignores the field, keeps showing and counting an ordinary open question, and can still answer or delete it. Snapshots and summaries keep postponed questions in `questions`; there is no separate count on the wire, because clients count the entries that carry `postponedAt`.

Clients send `agent.questions.set_postponed.request` (`agentId`, `questionId`, `postponed`) only when the feature is advertised. The response carries `success`, `error`, `postponedAt` and the saved `question`. The daemon accepts the request only from a browser or mobile app connected as the owner, however it signed in; a command-line tool, a bridge and a service principal are refused. As with answering, the client type is self-declared, so this is not authentication. The agent question tools have no such operation, and an agent's own update keeps the owner's choice. Repeating a request changes nothing and keeps the first time. Answering, withdrawing or an expired launch request clears the field. The change reaches every client through the thread's state, without loading the thread and without a push.

A postponed question gets no default-time notice (`COMPAT(agentQuestionDefaultWake)`). When it is brought back with a default time that has passed, or that is less than 15 minutes away, and its thread was not told yet, the daemon moves `defaultAppliesAfter` to 15 minutes from then, so the owner has the shortest window an agent may set.

`COMPAT(agentQuestionBroughtBack)` (added 2026-12-25; revisit after 2027-06-25): bringing a question back sets the optional `broughtBackAt` on it, and the Host counts the wait for the owner's reminder (`COMPAT(questionReminder)`) from there. It has no feature flag, because clients do not use it. It is separate from `reopenedAt`, which tells a client that a saved answer was deleted. An older daemon drops the field when it reads a thread record and counts from the earlier time.

`countOpenQuestions` in `worker-finish.ts` leaves postponed questions out, and `hasRecordedWait` counts them, so a stopped worker whose only question is postponed reads as waiting: it does not ask for the owner and is not cleared as finished. A postponed question still blocks archiving its thread. A daemon from before the field drops `postponedAt` when it reads a thread record, so after a rollback the question is an ordinary open one again; no other data is affected.

### Open question answer media

`COMPAT(agentQuestionAnswerMedia)` (added 2026-12-19; revisit after 2027-06-19 once the supported daemon floor includes it): daemons with preview storage enabled advertise optional `features.agentQuestionAnswerMedia`. `agent.questions.answer.request` gains an optional `attachments` array (up to 12 `upload_*` references uploaded via `file.upload.request`), and `AgentQuestion` gains an optional `answerMedia` array (`id`, optional `attachmentId`, `fileName`, `mimeType`, `size`) served from `/api/previews/question-media/:mediaId` without exposing raw host paths on the wire. `answer` remains a required non-empty string (photo-only replies synthesize readable text such as `[1 image attached]` or retain the chosen option label), so older clients still parse and display every answered question while ignoring `answerMedia`. Newer clients gate attach-photo controls on `features.agentQuestionAnswerMedia === true` and refuse to send `attachments` before transmission when the daemon lacks the capability, preventing older daemons from stripping unknown fields and silently dropping photos.

## Background work

Daemons advertise `features.agentBackgroundWork`. Full and summary agent snapshots carry an optional `backgroundWork` array. Each snapshot replaces the previous list. An empty array or an omitted field clears it. Older clients ignore the field. Newer clients show an unfamiliar `kind` or `status` as a generic row and still accept the snapshot. Both values are open strings.

The list lives in memory. Closing a runtime marks running items as `lost`. The worker keeps up to ten outcomes for saved reads until the thread is reopened, archived or deleted, or until the worker restarts. The saved client replica and daemon thread record omit the list. The first timeline read restores it after a page reload without a directory change. If the client receives a directory snapshot or update for the thread while a timeline read is in flight, it keeps the directory list when the reply has the same activity timestamp.

When a host advertises `backgroundWorkList` in the session capabilities, the worker calls `getBackgroundWork` after attach, including adoption and reattach, and after a replay gap. The reply includes the host event sequence it covers so a later provider report stays authoritative. The initial read preserves last-used order. A repair that changes an existing list advances the snapshot timestamp. The strict attach snapshot has the same shape. Older session hosts without the call depend on the events they send. Older workers skip an unknown stream event and may report a gap in playback.

`COMPAT(agentBackgroundWork)` was added in December 2026. Gate the card on the capability until the supported daemon floor includes it.

## Queue edit holds

Daemons advertise `features.messageQueueEditHold` when `agent.queue.mutate.request` accepts the
`hold_edit` and `release_edit` operations and queue items carry optional `editHold`
(`holderId`, `expiresAt`, optional `heldSince`). Clients send hold operations only to capable daemons; an older
daemon's operation schema rejects them. Older clients ignore `editHold` and never hold, so
their editing behaves as before, but their send now on a held item is refused. A hold changes
neither the item nor the snapshot revision, so the holder's later edit still matches and
another client's pause or reorder is not refused; clients accept a snapshot at an equal
revision, which is how a renewed hold reaches them. Holds
keep no operation receipt and record no ingress evidence. An expired hold counts as absent, and
so does one expiring more than two minutes and ten seconds ahead of the daemon's clock. The daemon refuses
renewal 30 minutes after `heldSince` with error code `edit_hold_expired`; `heldSince` carries
over only when the holder's previous hold lapsed less than two minutes earlier. A client's clock decides only whether it shows "Being
edited"; the daemon decides whether the message may be edited or sent now.

## Queue review

Daemons advertise `features.messageQueueReview` when `agent.queue.mutate.request` accepts the
`set_review` and `set_private` operations. Queue items gain optional `review` (`composed`,
`private`, `previewedRevision`) and snapshots gain optional `review` (`enabled`, `provider`,
`profileId`, `pickups`). Clients send the two operations only to capable daemons; an older
daemon's operation schema rejects them. Older clients ignore the new fields and cannot change
review, and their other queue operations behave as before. The daemon accepts both operations
only from the owner's app. `set_private` moves the item revision, so an edit already open on
another device is refused and reviewed again like any concurrent change.

## Workspace project membership at creation

Clients require `workspaceCreateProjectMembership` before including optional
`projectMembership` in `workspace.create.request`. The daemon persists membership
before publishing the workspace and retains it in creation receipts and retries.
Requests without membership retain directory-based project placement. Older
clients remain compatible; newer clients refuse project-bound creation on older
daemons rather than creating a workspace under the wrong project.

## Shared sidebar state

`server_info.features.sidebarState` advertises authenticated `sidebar.state.read` and
`sidebar.state.change` RPCs. Managed installations use the Host daemon as authority;
the Dev daemon does not advertise its own independent copy. Existing clients receive no
new unsolicited message types. New clients gate requests on the capability and show an
update message for older standalone daemons. Sidebar patches merge individual project
maps, while concurrent changes to the same field use the last accepted write. Initialization
only fills an absent shared state; reconnecting never replaces it with an old device cache.

`server_info.features.sidebarStateEvents` advertises explicit `sidebar.state.changed` push
subscriptions, and `server_info.features.sidebarStateConditionalRead` advertises optional
`ifNoneMatchRevision` on `sidebar.state.read.request` with optional `notModified: true` on
the response. Clients omit `ifNoneMatchRevision` and refuse `sidebar.state.changed`
subscriptions before transmission on older daemons that do not advertise these flags, keeping
a tagged polling fallback (`COMPAT(sidebarStateEvents)`). Older clients never subscribe to
`sidebar.state.changed` and never receive it unsolicited because `legacyWantsEvent` returns
`false`.

## Schedule change events

`server_info.features.scheduleEvents` advertises explicit `schedule.changed` push
subscriptions emitted on persisted schedule mutations (`upsert` and `delete`). The SDK
refuses `schedule.changed` subscriptions before transmission when the host does not advertise
the flag, and the app falls back to 15-second polling (`COMPAT(scheduleEvents)`). Older
clients never subscribe to `schedule.changed` and never receive it unsolicited because
`legacyWantsEvent` returns `false`. Outbound delivery stays gated on `automation.manage`.

## Sidebar folders

`server_info.features.sidebarFolders` advertises that the sidebar authority stores folders. The
sidebar state gains four optional records: `sidebarFolders`, `itemFolder`, `childOrder` and
`collapsedFolders`. Clients show folder controls only when the authority advertises the
capability, because an older daemon's schema would silently drop the fields. In patches, a
`null` value removes that key from a folder record; every other record still merges by key.

Older clients ignore the new fields and keep reading `projectOrder` and
`workspaceOrderByProject`. Folder moves rewrite those flat orders in display order, so older
clients see the same sequence without the folders. Their reorders do not update `childOrder`,
so newer clients keep the folder order until the next folder-aware move.

Applying a patch repairs the folder tree on both the Host and each device: a removed folder's
folders, items and order move to its parent; parents must exist in the same scope; a move that
would form a cycle returns to its previous parent; and projects can map only to root folders,
workspaces only to folders of their own project when the flat orders show which project that is.
The Host rejects only folder records stored under another id or naming themselves as parent.

## Folders that hold threads

`server_info.features.threadFolders` advertises that a thread can be filed in a sidebar folder
and that the sidebar authority stores places (`COMPAT(threadFolders)`). Clients offer neither
until it is advertised.

A thread's folder is the reserved label `vorteo.folder-id` on the thread's own record, on
whichever daemon runs it. Blank means the top level, by choice. Absent means nobody filed the
thread: the folder sidebar then files it by rule, and the earlier sidebar shows it under its
workspace as always. It is a label, not a sidebar field, because a daemon that is not the
sidebar authority must be able to file the subagents it creates. A filed thread's position inside
a folder is a `thread:<serverId>:<threadId>` entry in the folder sidebar's `treeOrder`, below.
Thread entries are never written to `childOrder`: clients without thread support rewrite those
lists from the workspaces and folders they know, and would erase them.

The sidebar state gains three optional records, keyed beside the folder record and never on it,
because an older client renames a folder by writing its whole record back:

- `folderPlaces`: folder id to `{ serverId, path }`, where the folder's new threads start.
- `startingPlaces`: daemon server id to `{ path }`, where that daemon's new threads start.
- `folderForward`: a removed folder's id to the surviving folder its contents moved to, or
  `null` for the top level.

In patches `folderPlaces` and `startingPlaces` merge by key and a `null` removes the key. In
`folderForward` a `null` is a value. A removed folder leaves a forward, so a thread whose daemon
was off still shows in the right folder: readers follow forwards, stopping at the top level on a
loop. When a place is dropped and which removals write forwards is settled for both kinds of
folder together; see [the folder sidebar's tree](#the-folder-sidebars-tree).

Older clients drop the three records on read and never send them; the Host merges by key, so
their patches leave them stored. They ignore the label and the `thread:` entries and keep
showing each thread under its workspace. An older Host strips the three records and still keeps
any label it is given, so turning the capability off leaves only inert data.

The label is reserved. The owner's app sets or clears it with `update_agent_request`; an empty
value means the top level, because label writes merge by key and cannot remove one. Every other
client, and an agent that sends it in `labels`, is refused. Agents use the optional `folderId`
argument of `create_agent` instead: a new thread takes its starter's folder unless one is named,
an empty `folderId` is the top level, and a starter the owner put at the top level hands that
on. `update_agent` has no `folderId`, because the agent tool catalog has a size limit: an agent
files a thread only when it creates it, and the owner's app moves any thread. The argument has
no description in the tool schema for the same reason. A folder id that names no folder is stored as given; a reader follows forwards, and an id nobody
knows leaves the thread filed by rule. A `sidebar.state.change.request` from anyone but the
owner's app, as the owner, loses its `folderPlaces` and `startingPlaces` and otherwise applies.
`folderForward` is the Host's: it is dropped from every client's change, the owner's included,
because a forward also stops the set-up making a folder with that id. For the same reason only
the owner's app writes a whole `treeFolders` record at an id the set-up derives from a workspace
or a project (`s:…`, `p:…`); from anyone else that record is dropped and the rest applies. Such
a folder is still renamed and moved by anyone with `treeFolderEdits`, and removed as any other.

A thread an agent starts on another daemon is not filed in the agent's folder. The forwarded
create request has no folder field and the label is reserved on the receiving daemon, so
`create_agent` refuses a `folderId` for another daemon with a plain message, and the thread
shows where the filing rule puts it, in its workspace's folder
(`KNOWN-LIMITATION(folder-across-daemons)`).

### A folder's directory on each machine

`server_info.features.folderPlacesPerMachine` advertises that the sidebar authority stores a
folder's directory for each machine (`COMPAT(folderPlacesPerMachine)`, added 2026-12-23). It is
on only when `threadFolders` is. The state gains one optional record:

- `folderPlacesByServer`: folder id to daemon server id to `{ path }`.

It stands beside `folderPlaces` and is never a field in it, because an older app rewrites a
folder's place whole and would strip the field. The Host keeps each machine in one of the
two records only. A reader uses `folderPlaces[folderId]` when its `serverId` is that machine, else
`folderPlacesByServer[folderId][serverId]`, else the folder has no directory there. When
`folderPlaces[folderId]` moves to another machine, which is all an older app can write, the machine
it named before keeps its directory in `folderPlacesByServer` unless the same patch removes it by
name. When the single place's machine is removed by name and others are left, the first of them by id
takes the single place, so an older app and an earlier Host still find a directory. A `null` single
place clears only the machines the patch names; with none named, as an older app sends it, it
clears that one place and no other machine takes it. A repeated patch therefore changes nothing.
`resolveFolderPlacePath(state, folderId, serverId)` in
[sidebar-tree.ts](../packages/protocol/src/sidebar-tree.ts) is the one lookup for the app and
the Host.

In patches the record merges by folder and then by machine. A `null` machine removes that
machine's directory and a `null` folder removes all of them. A folder left with no machine is
dropped, and so are the directories of a folder that is gone, as with `folderPlaces`. A folder
holds at most 64 machines: an edit that would pass that leaves the folder's stored directories as
they were, and the rest of the patch applies. A restore may carry the record for the folders it
restores. A set-up carries only `folderPlaces`, because it comes from one daemon. Two patches
merged in a queue keep both machines. A `null` folder followed by a new machine for it merges
into the new machine alone, so a client that replaces a folder's directories sends a `null` for
each machine that must go, not a `null` folder.

Only the owner's app, as the owner, may write the record; from anyone else it is dropped and the
rest of the change applies. A client sends it only when the capability is advertised. An older
Host strips it and keeps `folderPlaces`, and an older app drops it on read, never sends it and
keeps using the single place, so nothing changes for either. Remove the gate and the
`folderPlaces` fallback after 2027-06-23, once the supported app and Host floors include the
record.

### Moving projects into folders

`server_info.features.projectMigration` (`COMPAT(projectMigration)`, added 2026-12-24) advertises
two requests, answered for the owner's app only and refused for anyone else:

- `sidebar.state.back_up.request` copies the saved sidebar to `*.before-projects-<time>` and
  returns the copy's file name.
- `project.list_archived.request` returns the daemon's archived projects, which no other message
  lists.

The move itself is ordinary sidebar edits. An app connected to an older Host does not offer it.
Remove the gate after 2027-06-24.

### The folder sidebar's tree

The folder sidebar keeps its own tree in the same sidebar state, beside the scoped folders
above, which it never rewrites. A Host that stops advertising `threadFolders` therefore shows
the earlier sidebar exactly as it was. The state gains eight more optional fields:

- `treeFolders`: folder id to `{ id, name, parentId, createdAt }`. No scope; a tree folder holds
  folders and threads.
- `treeOrder`: `root` or `folder:<id>` to entries, each `folder:<id>` or
  `thread:<serverId>:<threadId>`.
- `treeSpots`: a thread entry to `{ container, below, at }`, for a thread the owner dragged.
- `treeCollapsed` and `treePinned`: folder id to a flag.
- `treeArchived`: folder id to `{ at, threads }`.
- `treeSetup`: daemon server id to `{ at }`, once that daemon's set-up has run.
- `sidebarViewMode`: a plain word. It is not `groupMode`, whose fixed list an older client
  could not read with a word it does not know. A reader treats a word it does not know as its
  default view. A patch replaces the word and cannot clear it.

In patches `treeCollapsed`, `treePinned`, `treeArchived` and `treeSetup` merge by key and a
`null` removes the key. `treeFolders` and `treeOrder` follow the rules for structural edits and
saved order below. After every patch the Host keeps the tree whole: every folder's parent is
live or the top, with no loop; every live folder has exactly one `folder:` entry, in its
parent's list; a thread entry is in at most one list; and the fold, pin and archive records of
folders that are gone are dropped. A tree folder and a scoped folder may share an id, which
is how a thread filed before the set-up shows in the same folder afterwards. A place lasts while
a folder of either kind has its id. Once a tree exists, only its removals write forwards, and a
forward ends when a tree folder has its id again.

The patch field `createIfAbsent` carries a set-up for each daemon, keyed by server id:
`{ at, treeFolders, treeOrder?, treePinned?, folderPlaces? }`. The Host applies a daemon's
set-up only while `treeSetup` does not name that daemon, then records it. It adds a folder only
when no tree folder and no forward has its id, so a rename stands and a folder folded away is
not made again. A new folder whose planned parent is gone lands where that parent's forward
leads. Pins and places apply to the folders it added. Its `treeOrder` is a position hint: each
added folder goes just before the first entry that follows it in the planned list and is
already saved, else at the end, and every saved entry keeps its place. So a later daemon's
Project lands where the saved Project order of the earlier sidebar puts it. Sending the same
set-up again, or from a second device, changes nothing. It writes nothing to any thread,
workspace or project.

`resolveThreadTreeFolder` is the one filing rule: a thread shows in the folder its label names,
else the folder made for its workspace (`treeFolderIdForSpace`), else the one made for its
project (`treeFolderIdForProject`), else the top level, each followed through the forwards. A
label that is present but empty and a folder forwarded to the top level are answers; an id
nobody knows is not, and the next rule decides. Derived ids longer than 200 characters use a
stable hash of the key.

On the Host, `treeArchived`, `treeSetup` and `createIfAbsent` join `folderPlaces`,
`folderPlacesByServer` and `startingPlaces` as keys only the owner's app, as the owner, may write; from anyone else they
are dropped and the rest of the change applies. Before the first set-up is written to a sidebar
file that has none, the Host copies the file to `sidebar-state.json.before-folders-<time>`.

`create_agent_request` gains the optional `reuseDirectoryRecord`. When the request names no
workspace and one must be made, the Host uses the oldest live workspace at exactly that
directory instead: not archived, not background, not a system or Factory workspace, and in a
project that is not archived. Without the field, or with no such workspace, it makes one as
before. Older Hosts ignore the field. Agent tools do not carry it.

Order lists hold at most 10,000 entries. A client's own list over that is refused, as before.
Lists of the earlier sidebar that the Host builds after that check (a removed scoped folder's
entries moved into its parent, placement) are bounded to the first 10,000 before saving. A
folder-tree list is not cut either: a tree edit whose result would pass the limit is not taken,
and the rest of its patch applies. Only an old stored file already over the limit is trimmed:
reading it bounds the list, and settling it may leave a folder without its entry or drop a
thread entry whose folder is gone, because a file that reads back (I9) comes first. The whole repaired state is checked as a reader checks it, so
nothing derived can be saved and then refused on the next load. A stored file that already
holds a longer list, of either kind, is read with the list bounded instead of being refused. Applying a patch that changes nothing leaves the stored text unchanged, so a
set-up sent again writes nothing.

#### Structural edits

Structural edits carry an identity (`COMPAT(threadFolders)`, added 2026-12-20). A set-up
(`createIfAbsent`), a whole `treeFolders` record (create), `treeFolders[id]: null` with or
without `removeExpecting` (remove), `restoreFolders` with records (restore) and a `parentId` in
`treeFolderEdits` (move) are structural kinds: each is an action whose result depends on the
tree when it runs. Two optional patch fields and one optional stored key serve them, all under
`threadFolders`. They travel on a patch only, except `appliedEdits`, and older Hosts strip them,
so a client sends them only when the capability is advertised.

- `editId`: a string of 1 to 200 characters naming one structural patch.
- `dropEntries`: `thread:` entries whose saved position is deleted from every `treeOrder` list.
- `appliedEdits`: the Host's record of the last 256 structural patch ids it applied, oldest
  first. The Host drops it, and `folderForward`, from every client change, the owner's
  included, and `applySidebarStatePatch` never takes either from a patch.

A structural patch holds one kind, its `editId`, a `treeOrder` read only as a position hint,
and for a restore the pin, fold, archive and place of the folders it restores. A patch that
holds two kinds, or one kind beside any other key of the tree or of the earlier sidebar, or a
name and a parent in one edit, is mixed. An empty list of the earlier sidebar (`projectOrder: []`
and the like) is a clear, so it counts; an empty record says nothing. A Host refuses a mixed
patch, and a structural patch without an `editId`, whole: nothing applies, nothing is recorded, and the answer is `rpc_error`
code `sidebar_structural_patch_refused` (`SidebarStructuralPatchError`, reason `mixed` or
`missing_edit_id`). Nothing else refuses a whole patch: an edit that cannot apply is dropped and
the rest of its kind applies. A patch whose `editId` is in `appliedEdits` changes nothing. One
whose every edit was dropped still records its id. A structural patch is never merged with
another patch; a queue sends it alone.

The Host judges a patch as the client sent it, before its owner check. A set-up or a restore
from anyone but the owner's app, as the owner, goes whole, with its hint and everything it
carried; it never becomes a create, a refusal or an arrangement. A create from anyone else loses
its records at derived ids, and goes whole when none is left. Removals and moves are anyone's.

The edits of one structural patch apply one after another, each against the tree the one before
left. Removals run deepest first.

- Create: only for an id that is neither a live folder nor a forward. A whole record never
  updates a live folder; `treeFolderEdits` does.
- Remove: of an id that is not live, ignored. With `removeExpecting` (folder id to
  `{ entries }`), the removal is refused when the folder holds a child folder or a `thread:`
  entry the guard does not name; naming more than the Host knows is fine, and a child removed
  earlier in the same patch has handed its contents up first. A refused removal changes nothing.
  A removal taken hands the folder's child folders and saved entries to its parent, where the
  folder stood, with nothing listed twice, and leaves a forward to that parent. Every forward
  that pointed at the folder is re-pointed there in the same step; readers still follow chains
  for older files.
- Restore: only for an id that is a forward now. Otherwise the record and the pin, fold,
  archive and place it carried for that id are ignored, so an Undo sent again changes nothing.
  It is owner-only on the Host, like `createIfAbsent`.
- Move: refused when the folder or its new parent is not live, or when the move would make a
  loop. Never repaired into something else. Moves of one patch run in folder id order, so a
  move that would loop only until a later move of the same patch runs is refused; send the two
  as two patches.
- A create or restore whose parent is not live goes where that parent's forward leads, else the
  top. One whose parent in the same patch was not made for lack of room is not made either. A created, restored or moved folder takes its place in its new parent's list by the hint:
  just before the first entry that follows it in the hint and is already saved, else at the end.

#### Saved order

A saved order is a list of positions. A folder's place is its `parentId`, and a thread's folder
is its label, so no client write takes an entry out of a list. In an ordinary patch a
`treeOrder` list is an arrangement: the result is the sent entries that belong there, in that
order, then every saved entry the list did not mention, in saved order.

- A `folder:<id>` entry belongs only in the list of that folder's parent; a list cannot move a
  folder.
- A `thread:` entry moves to the list that names it and leaves any other. One named in two lists
  of the same patch moves in neither, and keeps its place in its own list.
- A list for a container that is not live is ignored whole, and so is a list whose result would
  pass the limit. A `null` for a list is ignored. An entry that is neither `folder:<id>` nor a
  well-formed `thread:<serverId>:<threadId>` is dropped.
- `dropEntries` is the one way a thread entry leaves saved order. The owner's app sends it when
  the owner archives a thread. Sending it again changes nothing.

#### Spots

A thread the owner drags keeps the spot it was put in while the other threads sort. `treeOrder`
does not say which of its entries were dragged, because a move saves the whole list as drawn, so
`treeSpots` names them: `container` is the `treeOrder` key, `below` the id of the folder the thread
stands below there (`null` above them all), and `at` its position among the threads between that
folder and the next, pinned threads aside.

- `server_info.features.threadSpots` advertises that the Host stores spots
  (`COMPAT(threadSpots)`, added 2026-12-22). A client sends `treeSpots` only then. An older Host
  strips the field and keeps the saved order.
- Spots merge by thread, so two devices that place different threads keep both edits. A `null`
  removes one: the thread sorts with the others again.
- A spot goes with its entry. The Host drops one whose `container` no longer lists the thread. A
  client that does not know the field rewrites `treeOrder` and leaves the spots of the threads it
  kept there.
- When `below` is no longer the folder above the entry, the saved order says where it stands. An
  edit that did not know the spot, such as an older client's, came between.
- A folder made, moved or removed changes which folder some placed threads stand below. The client
  first saves the drawn order of every list the edit touches, then sends the edit, then the spots it
  changes: a structural patch cannot carry them. A thread keeps the place it had among its
  neighbours, also in the list it moves up to when its folder is removed. One that a short list
  draws above its number stays as many places short of it, unless a thread that sorts follows it.
- A spot sent for a list that does not name the thread changes nothing, and the thread keeps the
  spot it had. That is what follows a removal the Host refused.
- A client that knows no spots can drag a placed thread within its folder. It sees that move, while
  a client that knows spots keeps showing the old spot.

Names (`treeFolderEdits[id].name`), pins, folds, places, starting places and arrangements are not
structural. They merge by key, names field by field.

A patch that changes nothing in the tree leaves a state without a tree as it was: the tree
records appear only when something is in them, so the earlier sidebar keeps writing its own
forwards until there is a tree.

An `initialize` change carries a device's whole sidebar to a Host that has none. The Host drops
every folder-tree key from it, and the tree is made only by a set-up and structural patches.

Limits that stay:

- A Host that lost its sidebar file does not get its folder tree back from a device. The set-up
  runs again and makes the derived folders; folders the owner made by hand are not made again.
- A Host remembers the last 256 structural ids. A patch repeated after 256 others is applied
  again against the tree as it is then, which the rules above keep safe: a create finds the id
  taken, a removal finds it gone, a restore finds it live.
- Only the owner's archive drops a thread's saved entry. A thread archived another way (by an
  agent, the command line or the Host's own rules) keeps its entry, and a guarded removal of its
  folder is refused. Only archiving the thread again from the owner's app drops it today
  (`archived-thread-entry-kept`). That is the safe direction.

The folder label needs the owner principal as well as the app's kind of client, the same as a
place. Both read the client kind of the socket that sent the request, so a resumed session's
first socket lends its kind to no other. A subagent takes the folder its starter was last saved
in, so a filing whose save failed is not handed on.

The Host configuration line `daemon.threadFolders: false` stops the Host advertising
`threadFolders`. Clients then show the earlier sidebar from its own records, which the tree
never rewrote, and the tree stays stored for when the line is removed. It is read at startup.

## Sidebar placement

`server_info.features.sidebarPlacement` advertises that the sidebar authority applies the
optional `placeFirst` patch field. It lists keys for `projectOrder`, `workspaceOrderByProject`
and `childOrder`; applying it puts each key the saved list does not already contain at the top
and leaves keys it does contain in place. `childOrder` entries apply only to containers that
already have a saved order. The Host applies placement after the patch's replacements, against
its current state, so devices that discover the same new row converge without overwriting each
other's drags. Older daemons strip the field, so clients send whole-list replacements to them
instead.

## Dashboard named sources

Daemons advertising `server_info.features.dashboardNamedSources` can include an optional `namedSources` list on Dashboard samples. The list contains only source kinds, such as `repositories` or `newsletter`, from the same private settings used for that observation's readings. A missing file or a settings object with no named sources yields an empty list. An unreadable file or invalid JSON object leaves the list absent. The app shows the explainer when all environments with current observations report empty lists and none needs attention. Older clients ignore the extra field. Older daemons and samples saved before this change omit it, so the app retains its existing summary in those cases. `COMPAT(dashboardNamedSources)` can be removed when the supported daemon floor advertises it.

## Installation worker-launch preparation

Worker-launch hints and retained child records are optional additions to the existing installation request schema. They use pure structural declarations. Legacy restart digests omit absent hints, and ordinary HTTP restart replies remove the new fields for older strict requesters. Only explicit `workerLaunch=1` negotiation returns the child record.

The direct installation requester checks `workerLaunch.available` before submission. Production reports it unavailable, so this preparation adds no native launch behavior or new unsolicited messages. Ordinary restart authority does not imply worker launch; the optional enrollment profile and explicit operation must match independently verified native admission before a future implementation can consume a generation.

## Projects folder

Daemons with a configured Projects folder advertise `features.projectsRoot` and send optional `server_info.projectsRoot`. Clients show the Projects folder Add project flow only when both are present. Browse entries gain optional `git` and `projectId` markers; older clients ignore them. `project.create_directory.request` accepts optional `register: false` to create a folder without adding it as a project. The client refuses to send it to a daemon without `projectsRoot`, because an older daemon would ignore the flag and add the project. Open and add responses can carry `outside_projects_folder` or `projects_folder_root` error codes; older clients parse unknown codes as null and show the error text.

Clients treat a project root inside a Projects folder that two daemons advertise at the same path as one folder: they join those placements in the sidebar and use the identical path in the other environment. Daemons without a matching folder keep the earlier folder mapping and chooser.

## Project policies

Installation settings gain optional `projectPolicies`. Older coordinators, owner clients and daemon admission readers parse settings strictly, so the coordinator includes the field only for owner requests with `X-Vorteo-Project-Policies: 1` and admission reads with `projectPolicies=1`. Owner clients read its presence as the capability. Daemon config gains optional `installationProjectPolicies`, with a loose policy schema so newer fields never break older clients, and `features.installationProjectPolicies`. The coordinator projects the copy only to daemons whose config reports the key.

## Delegated native maintenance approvals

Native helper, preview monitor and session host journal schemas accept optional private `delegatedApproval` evidence. Public job replies omit it for older strict clients. The coordinator checks its grant epoch, credentials, request revision, plan digest and cancellation deadline before dispatch, including after asynchronous validation. Rollback coordinators must understand this retained journal field. New owner delegation routes require owner authentication and same-origin checks; scoped capabilities advertise their availability. Existing service permission replies are unchanged.

## Restart hold deadline

The coordinator keeps when each finish-current-turns hold started, and whether it passed its deadline, in its private `restart-holds.json`, never in the restart journal or the shared job record, so a rollback coordinator reads the journal unchanged and simply restarts the deadline. Owner clients that send `restartHoldDeadline=1` on restart routes receive an optional reply-only `holdDeadlineExceeded`; strict older clients never receive it. `COMPAT(restartHoldDeadline)` marks the gate; remove it once every owner client floor includes the field.

The optional `restartHoldDeadlineMinutes` installation setting is read by coordinators that include this change. The installation config schema is strict, so a rollback coordinator refuses a config that sets it: remove the setting before rolling back to an earlier coordinator. Leaving it unset keeps the 15-minute default and needs no preparation.

### Installation wind-down

`COMPAT(restartDrainStop)`, added 2026-12-14. Daemons advertise `features.restartDrainStop`. The coordinator then sends an optional `restartDrainStopAt` (epoch milliseconds) with the existing `drain` mode of `restart_server_request`, and the new `stop-drain` mode once that time has passed. The daemon tells each agent with a running turn the stop time once, and accepts `stop-drain` only for the hold it already keeps under the same drain id, only when that hold was announced with a stop time, and only from that time on. Whatever time a caller announces, a turn is stopped only after it was told and at least one minute later, so the mode cannot serve as a general interrupt. A daemon without the flag is never sent either one and holds exactly as before; the coordinator then applies its configured finish-turns deadline. The client refuses both before sending when the flag is absent. The Host daemon that holds turns during an upgrade is the release being replaced, so the first installation after a daemon gains the flag still runs the previous wait.

`COMPAT(holdStopsAt)`, added 2026-12-14. Owner clients whose protocol exports `HOLD_STOPS_AT_REPLY` send `holdStopsAt=1` on restart routes and receive the optional reply-only `holdStopsAt`. It comes from the private hold record, which gains an optional `stops` key; the job schema and the journal are unchanged. A rollback coordinator finds the private hold file unreadable and restarts its deadline, as described above. Remove both gates after 2027-06-14, once the daemon and client floors include them.

## Operation progress

Owner clients that send `operationProgress=1` on `restarts/query` receive optional reply-only progress fields on each restart job:

- `startedAt`, `step` (a string of at most 64 characters), `stepStartedAt`, and `steps` (at most 16, oldest dropped);
- `holdStartedAt`, `holdDeadlineAt` and `holdReleasedAt`;
- `finishedAt`, and `requesterNotice` (only `"not-notified"`);
- `progressReconstructed` (only `true`);
- `waitingSince` on each `impact.agents` entry.

The coordinator records steps from its own transitions and clock in its private `restart-progress.json`, never in the restart journal, so a rollback coordinator reads the journal unchanged and ignores the file. A missing or damaged file starts a fresh history and never stops a restart. A job first seen at coordinator startup, already past approval, gets `progressReconstructed: true`: its `startedAt` is omitted and the startup step's `startedAt` is `null` rather than the startup time. A pending job keeps its journaled `createdAt` as its step start and is not marked.

On `maintenance-services/query`, the same flag adds `startedAt`, `step`, `stepStartedAt` and `finishedAt`. These are derived from timestamps the maintenance journal already keeps. The restart and maintenance view schemas are strict for older clients, so without the flag the replies are unchanged. The protocol package exports `OPERATION_PROGRESS_REPLY` from `execution-installation` only when both schemas define the fields; clients send the flag only when that export exists. `COMPAT(operationProgress)` marks both gates and the export; remove them once every owner client floor includes the fields.

On the same route, `recoveryLink=1` adds an optional `resolvedBy: { requestId }` to a failed attempt that a later reviewed recovery resolved, when that recovery verified the service ready. Only the recovery's id leaves protected storage. System Health then stops counting the attempt; this matters when the recovery itself failed, having found the service ready on its previous runtime, so no later success supersedes the attempt. The view schema is strict for older clients, so without the flag the reply is unchanged. The protocol package exports `SERVICE_RECOVERY_LINK_REPLY` from `execution-installation` only when the view schema defines the field, and clients send the flag only when that export exists; older coordinators ignore it and older clients never send it. `COMPAT(serviceRecoveryLink)`, added 2026-12-07.

Daemons advertise `restartImpactTurnStart` and then add an optional `turnStartedAt` to each restart impact agent. The coordinator relays it only from daemons that advertise it, marked `COMPAT(restartImpactTurnStart)`. It is journaled impact data on a non-strict object, so it reaches clients with or without `operationProgress=1`; the daemon capability, not the query flag, gates it. A refused `send_agent_message_response` may carry an optional `errorCode: "restart_hold"`. The payload is not strict, so older apps keep reading only `error`.

## Unavailable-provider thread recovery

The optional `agentProviderRecovery` feature advertises recovery through the existing `agent.profile.switch.request`. The client shows recovery in the load error only with this capability; older hosts retain Retry. The request shape and switch marker are unchanged, and the existing `profile_switch_timeline` client gate still applies. Older clients ignore the optional feature and continue using ordinary switching.

## Claude sign-in upgrade

Daemons advertise optional `features.claudeSignInUpgrade` when they accept `provider.claude.upgrade_account.request`, report a setup-token account's directory through the Host upgrade-binding route, accept setup-token withdrawals for full sign-in definitions and move running setup-token sessions to full sign-in. The request and response are new namespaced messages; older daemons never receive them because the coordinator's settings reconcile calls them only on daemons that advertise the capability, and the client method refuses otherwise. Older daemons keep calling `provider.claude.create_account` with `signIn: "full"`, which refuses an existing setup-token binding, so a coordinator never upgrades an account until every environment advertises the capability. The coordinator offers the upgrade only after checking every daemon, and the app asks the coordinator rather than reading daemon features itself. No existing field changes meaning, and older apps never see the upgrade routes.

Daemons advertise optional `features.codexAccountAdoption` when they serve two daemon-authenticated routes and accept two optional fields. On the Host, `/api/installation/codex/signin/lease` grants the coordinator a refresh lease of at most 30 seconds and reports whether an idle session on the account is loaded, and the binding request accepts optional `legacy: true` for an adopted legacy definition. On Dev, `/api/installation/codex/signin/legacy` pins, checks and restores an adopted legacy home, and the projection delivery accepts optional `adoption` with the pinned target; its receipt may carry optional `replacedLocally: true`. The Codex request schemas are strict, so an older daemon refuses the new fields instead of ignoring them. Adoption sends none of its fields until every environment advertises the capability. The coordinator asks for a lease before every refresh when the Host advertises the capability. A Host daemon that does not advertise it has no lease route, so the coordinator refreshes a managed account there without a lease, exactly as before the lease existed, and logs a warning; it does not stop renewing until the Host is updated. An adopted account on such a Host records a refresh failure, which the account shows, because adoption itself requires the capability. `COMPAT(codexRefreshLease)` marks the fallback; remove it once the Host daemon floor advertises `codexAccountAdoption`. The adoption record lives only in coordinator state, and older coordinators never read it. Existing managed-account deliveries and receipts are unchanged.

Dev daemons advertise optional `features.codexLegacySessionHold` when they serve two additions: the `session-check` legacy operation, which takes an optional `sessionCheck` and answers `{ different, active, titles, more }`, with at most three plain titles of at most 80 characters and no IDs; and optional `adoption.sessionCheck` on the projection delivery. A `sessionCheck` is `{ nonce, sid?, authTime? }`: a base64url 32-byte nonce and two HMAC-SHA256 hex fingerprints of the Host sign-in's login session. The legacy request and adoption schemas are strict, so an older Dev refuses both; the coordinator sends them only to a Dev that advertises the capability, reading Dev's features at most once a minute for deliveries, and keeps the earlier loaded-session check for older Devs. A Dev with the capability holds its sessions inside the write unless the check shows another login, so an older coordinator, which never sends one, always gets the hold. The capability has not shipped in a release; its fields were redefined before merging. `COMPAT(codexLegacySessionHold)` marks the advertisement.

Dev daemons advertise optional `features.codexLegacyPinByPath` when they identify an adopted legacy Codex home by its real path. The target's `dev` and `ino` become optional on the wire, a widening: pins still report both, coordinators keep sending the stored ones, and older Dev daemons, which require and compare them, keep doing so. Such a Dev compares only the real path for deliveries, restores and `forget-copy`, logs each device or inode change it sees, and serves two additions an older Dev refuses because the legacy request schema is strict: the `inspect` operation, which answers `{ target, signIn }`, and optional `persons` on `restore`. The coordinator sends either only to a Dev that advertises the capability, and resumes an adoption paused for a changed folder only there. A newer Dev under an older coordinator already stops refusing a folder whose inode drifted, which is the fix; the older coordinator simply never resumes a paused record by itself. The Dev writes `.vorteo-signin/definition.json` beside the older `written.json`, which it leaves in the shape older Dev daemons read strictly. `COMPAT(codexLegacyPinByPath)` marks two readers for state from the first adoption release: a home without a definition file, and a record parked for a changed folder without `parkedReason`, which the owner's confirmation recognises by its exact text but which never resumes by itself.

Coordinators keep every record in `codex-signin/adoption.json` in exactly the shape the first adoption release reads strictly, so a coordinator can be rolled back to it with no preparation. Facts that release would refuse live in a sidecar, `codex-signin/adoption-extra.json`, keyed by definition ID and written atomically before `adoption.json`: `parkedReason`, `parkedFrom` (the status a folder change paused) and each copy's `person`, matched by real path and clock. Parked facts apply only to the record they were written with, by its start time and status, so a rolled-back coordinator's later changes make them stale rather than wrong. A missing or unreadable sidecar means no extra facts: no record resumes by itself, and a restore checks the saved copy's own contents. A record resumes by itself only to its `parkedFrom`, so a paused undo continues the undo. A record without `parkedFrom`, which includes every record the first adoption release parked, waits for the owner, because that shape cannot tell a paused undo from a paused adoption. Coordinators read `adoption.json` record by record and keep fields they do not know, so a record from a newer coordinator survives a downgrade and upgrade. The owner adoption view may carry optional `directionUnknown: true` for such a first-release folder-change pause; it holds no identifiers, older interfaces ignore it, and interfaces treat its absence as a known direction.

Coordinators with adoption add the owner routes `adoptions`, `adopt` and `unadopt` under `/api/installation/owner/codex/signin`; see [adopting a legacy Codex account](providers.md#adopting-a-legacy-codex-account). Interfaces detect support in one place, by the `adoptions` route answering. An older coordinator, or one without Host-owned Codex sign-in, has no such route, answers 404 or its page fallback, and the control stays hidden. Interfaces read the replies leniently, so a coordinator can add fields or states; an unknown state reads as in progress. The sign-in `read` route now also answers for a legacy definition that has an adoption record, in any state; older interfaces never ask for one. No daemon route or WebSocket message changes.

## Model gateway account binding

Managed gateway definitions use `accountSetup.provider: "gateway"` with a canonical address and
optional plain HTTP consent. Keys use installation secret delivery. Owner settings readers opt in
with `X-Vorteo-Gateway-Accounts: 1` and receive the same header in the response. Daemon admission
readers opt in with `gatewayAccounts=1`. Older readers see their ordinary accounts. When an older owner
client saves the provider catalog, the coordinator puts each hidden gateway definition back after the
nearest earlier entry the client kept, so ordinary edits save; a catalog from such a client that
names a gateway itself is refused with reason `provider`. Marked `COMPAT(gatewayAccounts)`.

While a coordinator's saved gateways are paused, because their definitions file could not be read
when it started, it answers an aware owner settings read or save with
`X-Vorteo-Gateway-Definitions-Unavailable: 1` as well. It is a response header, never a body field,
so strict older readers are unaffected; an older app ignores it, and an older coordinator never
sends it. Nothing is stored. Marked `COMPAT(gatewayDefinitionsPaused)`.

`server_info.features.installationGatewayAccounts` opts the Home Host daemon into receiving this strict definition
in projection. Marked `COMPAT(installationGatewayAccounts)`. The coordinator admits, projects, and delivers gateway
definitions and keys strictly to the Home Host (never to legacy Dev containers); keyless withdrawal remains permitted
to scrub any stale container copy. Only a compatible Host daemon prepares the managed gateway binding against its current definition.

Optional `server_info.features.gatewayAccountCreation` advertises
`provider.gateway.create_account.request` and its correlated response. Only a client with
`daemon.manage` can send the request. It contains `creationId`, `name`, `address`, and optional
`plainHttp`. Its response identifies the binding by `providerId` and `name`. Neither message
carries a key. The client requires the capability before sending, so older daemons never receive
the request. Older clients ignore the optional feature and never receive an unsolicited response.
`COMPAT(providerGateway)` marks the capability. It does not advertise support for gateway
definitions in shared settings or for key delivery.

### Live dev mode routes

Coordinators with live dev mode add the owner routes `POST /api/installation/owner/live-dev/query` and `/change`, with schemas in `packages/protocol/src/live-dev.ts`. Interfaces detect support by the query route answering; on an older coordinator the route is unavailable and the Live development card stays hidden. Since live dev joined the installation type, `/change` sets the type (Live dev to Lab, Reliable to Stable) and `revision` is the type record's, so an older interface that still switches delivery mode keeps working. The status schema is non-strict so later fields can be added. The change schema is strict and compare-and-set on `revision`. No WebSocket message changes. The coordinator's new `/hot` upgrade handling applies only in live mode and only to the owner on the public origin; every other upgrade is refused as before.

## Boot page recovery link

On the canonical origin, coordinators with a `recoveryOrigin` write it to the served page as `window.__VORTEO_RECOVERY_ORIGIN__`, next to the installation descriptor. It is a separate global because interfaces validate the descriptor strictly, so a new descriptor field would fail older interfaces at startup. The boot page shows Open recovery only when the global is an HTTPS origin other than the current one. Older coordinators omit it and the link stays hidden; older interfaces ignore it. `COMPAT(recoveryOriginGlobal)` marks the injection.

## Quota pace forecast

Daemons advertise optional `features.providerUsageForecast` and then add two optional fields to usage windows in `provider.usage.list.response`: `lengthMs`, the window's length when the provider states it, and `forecast`, `{ pctPerHour, runsOutAt }`, the daemon's pace from its recorded usage history. The same daemon sets the existing `runsOutAt` and `shortfallPct` from that forecast, so an older app or the CLI, which ignore the new fields, show the same run-out a newer app draws. The app reads the capability in one place, where it builds the usage view: with it, the forecast is a window's only pace and a window without one stays level; without it, the app keeps the earlier rule of the daemon's run-out or the window's average since it opened. `COMPAT(providerUsageForecast)` marks the advertisement, the schema flag and the app's earlier rule; remove them after 2027-06-06.

## Account quota policy

The optional `accountQuotaPolicy` key on the mutable daemon config and its patch, and the optional `accountQuotaPolicy` feature, mean the daemon stores the policy. They do not mean it enforces floors or pool membership. The wire and persisted shape checks only that the policy is an object with a numeric `version`, so a later version or a non-number entry still loads and stays readable to clients. A missing or non-number `version`, or an array or null as the policy, stops a daemon from starting, as any other invalid config entry does. A daemon reads a later version, or a version 1 policy that fails the strict version 1 shape, as unusable, and refuses a patch in any shape other than the strict, bounded version 1. Older clients ignore the key and the feature. `COMPAT(accountQuotaPolicy)` marks both.

The persisted `daemon` config schema is strict, so a daemon older than this change refuses to start while the key is stored: clear it, by patching `accountQuotaPolicy: null` or removing it from `config.json`, before rolling back to an earlier daemon. A daemon with no stored policy needs no preparation.

## Claude model-family limits

`server_info.features.claudeModelFamilyLimits` means the daemon scopes a Claude usage limit to a model family when the report names the family of the stopped thread. The optional `UsageLimitHold.claudeModelFamily` carries the family as a string so future family names stay readable. The gate treats an absent or unrecognized family as account-wide. A continuation hold copied to a teammate retains the originating stop’s scope. Older clients ignore the field, and older daemons drop it when rewriting a hold and apply their account-wide behavior. An app that displays family-specific scope should check the feature and recognize the family before showing it. `COMPAT(claudeModelFamilyLimits)` marks this contract.

## Account order

The owner keeps one account order, edited in Settings > Accounts: provider families by rank, then each account's place within its family. Each account carries its family rank plus its place over 100 as its `order`, so the value stays within the rank. Move up and Move down store it. The coordinator also stores every family's places itself, in the order Settings shows (stored order, unranked last, ties in array order), whenever a family of two or more accounts lacks distinct places: on every commit, and once at start for state saved before this release, as one revision with a backup (`account-order-places`). The stored copy, the copy daemons are admitted against, the projection and the settled check are therefore one value, and a daemon whose config.json lists accounts in another order still follows Settings. The daemon sorts its own accounts by that `order`. No wire shape changes for the order itself.

`accountOrderMoves { enabled, afterLast }` in shared settings is the "Move threads in this order" switch. Like `timeZone`, coordinators send it only to readers that ask with `accountOrderMoves=1` or the `X-Vorteo-Account-Order-Moves` header, and project it only to daemons that report the key; such daemons always report it, off until set. Neither side stores it where an older release reads strictly. The daemon keeps its copy in `account-order-moves.json` beside config.json, never inside it. The coordinator splits it out of `shared-settings/state.json` and its backups into `shared-settings/account-order-moves.json` on every write and merges it back on read. That file is written first with a digest of the exact `state.json` text it belongs to, then `state.json` and its flush to disk, then the file again marked committed. The mark is written only after `state.json` is on disk. A failure before the rename fails the save and changes nothing. A failed write step after the rename does not, but the flush is retried once and, if it fails again, the save fails and the setting stays unmarked. A failed mark only warns and is repaired on the next read or write, again only after `state.json` is flushed. A save whose flushes both failed has already renamed `state.json`, so a restart before the next save reads it, its switch and order together. The next save first flushes that file and marks it; while it still cannot be flushed, the save fails before writing anything, so the record of the earlier save is never replaced and every reopen reads one whole save. An owner send the order holds is answered with the existing optional `deliveryStatus: "queued"`. Unmarked values hold only when `state.json` is that text; otherwise the values they replaced hold, so a save that stopped before `state.json` reopens with the earlier value even if an older coordinator later saves under the same revision, while marked values survive an older coordinator's later edits. The daemon writes its own file inside the same rollback as config.json. A daemon under a coordinator starts with moves off until the coordinator projects the setting again in that run, and accepts a change to the switch only when it equals the coordinator's admission copy, like the time zone. `afterLast` keeps both values, `wait` and `ask`, so a value an earlier build stored still parses; this release waits in either case and never rewrites a stored value. `COMPAT(accountOrderMoves)` marks the gates.

`paidUsage { mode, accounts }` in shared settings is "When a plan runs out" (Settings › Accounts): `mode` is `keep-going`, `wait` or `per-account`, and `accounts` maps an account definition id to `use` or `pick` for Per account. Unset means `wait` (no account spends credits or extra usage past its plan unless the owner opts in), and in Per account mode unconfigured accounts default to `pick` for every provider. Like `accountOrderMoves`, coordinators send it only to readers that ask with `paidUsage=1` or the `X-Vorteo-Paid-Usage` header, and project it only to daemons that report the key, keyed by each daemon's own local account id; such daemons always report it. The daemon keeps its copy in `paid-usage.json` beside config.json, never inside it, writes it inside the same rollback as config.json, starts on `wait` when managed by a coordinator until the coordinator projects the setting again in that run (so an older coordinator that predates the setting never lets accounts spend credits automatically without owner controls), and accepts a change only when it equals the coordinator's admitted projection for this server. The coordinator splits it out of `shared-settings/state.json` and its backups into `shared-settings/paid-usage.json` on every write and merges it back on read, pairing each write with a digest of the exact `state.json` text and marking it committed only after `state.json` is flushed to disk. An unreadable `paid-usage.json` fails closed to `wait` on both sides. No account definition carries it, so the strict definition policy is unchanged. A rolled-back daemon and coordinator never read either file and behave as their own code does (a used-up plan blocks, credits or not); after the next upgrade the coordinator projects the owner's last choice again. `COMPAT(paidUsage)` marks the gates.

`moveOnAtPct` on a connection's policy (1 to 90, optional; 0 reads as no floor) is its account order floor: the percent left at which threads that move by themselves move on. Unlike the settings above it lives inside the strict definition policy, so it is hidden from every reader that has not said it reads it: coordinators send it only to readers that ask with `accountOrderFloor=1` or the `X-Vorteo-Account-Order-Floor` header, answer aware readers with that header, refuse a definitions save from an unaware reader while any floor is stored (it would erase the floors), and project it only to daemons that report `accountOrderFloor: true`, which is reported and never stored. A daemon that does not read it behaves as before floors; the coordinator keeps floors in `account-order-floors.json` beside `state.json`, never in it or in a settings backup, so a rolled-back coordinator starts as before, stores and sends no floor, and the floors return with the next upgrade for every connection that still exists. Status rows gain the optional `floorPct` and the reason `floor`, which older clients show as not eligible. `COMPAT(accountOrderFloor)` marks the gates.

COMPAT(usageRollover) added 2026-12-19. A daemon that supports next-model moves always reports the optional `usageRollover { nextModel, gateways }` in mutable config. `set_daemon_config_request` carries it as a patch of either field; only the owner's app may send it, and a change that turns paid moves on (next model on with gateways `profile`) needs the owner's app with the daemon password on a direct socket. Clients hide these controls when the key is absent. Older clients ignore it. Each daemon reads its own `usage-rollover.json` beside the strict config, so a downgrade ignores it. A missing file enables next-model moves with gateways set to `never`. An unreadable file disables both.

`COMPAT(rolloverExtraUsage)`, added 2026-12-24: `usageRollover` gains the optional boolean `extraUsageMustBeOff`, in the reported value and in the patch. A daemon that follows it always reports the key, false until the owner turns it on; clients show the control and send the key only when it is reported, because an older daemon parses the patch strictly and refuses an unknown key. Older clients ignore the reported key. An older daemon reading a newer `usage-rollover.json` drops the key, which is that daemon's own rule anyway (it moves only onto a reading that says extra usage is off). An unreadable file reads as true.

`server_info.features.accountOrderStatus` means the daemon answers `usage.account_order.status`: for each account in the order, whether the move rule acts on it, whether a thread could move there now for the judged model, the rule's reason (for `route`, the optional `routeCause`, `plan` or `extra-usage`, taken from the same reading; clients name no cause without it), the limiting window's remaining percent and reset, and counts of loaded ordinary threads. Clients show an unknown later reason as not eligible. An older daemon does not advertise the feature and clients do not send the request. `COMPAT(accountOrderStatus)` marks the gate.

When every account in the order is out and no profile move applies, a thread stopped at its limit waits and records one journal line saying until when. Nothing asks the owner. At start, the daemon withdraws an end-of-order question that an earlier build left open, recognised by its exact text and its `wait` and `use:` options, using the existing question shapes.

## Provider memory pools

A provider definition accepts optional `memoryPool`, a name of 1 to 64 letters, digits, hyphens or underscores. No WebSocket message or capability changes. The client's provider config schema does not declare the field and passes unknown provider fields through, so an app of any age keeps it when it reads config and when it patches a provider; the daemon merges a provider patch over the stored entry, so a patch that omits it keeps it. A daemon older than the field strips it when it parses `config.json`, launches that provider without a pool, and writes the file back without it on its next settings write, so a rollback loses the setting. Set it again after upgrading. A future settings control must require a daemon capability before it writes the field, because an older daemon drops it silently.

`COMPAT(claudeMemoryPool)` protects the private session-host protocol. A new worker requests support through the existing hello release label. Only a host that receives this request and supports pools replies with the optional `claudeMemoryPool` flag. Older workers receive the previous strict reply. A worker connected to an older host can attach to an existing session. It refuses new pooled opens, including resumes, until the host is updated. Unpooled launches are unchanged.

## Managed preview state and restart

`server_info.features.previewStatus` means workspace script payloads may carry an optional `preview` object for a service the preview broker has reserved. It is absent when no broker publishes `preview-status.json`. Its `state`, `stopReason` and `restart.status` are strings, not enums, so a value added later cannot fail an older client's validation; clients treat an unknown value as having no detail. Show `stoppedAt` and `restartedAt` to the minute, never to the second: `restartedAt` can be up to one broker cycle (30 seconds) after the restart that stopped the preview.

`preview.linkCheck` is optional and appears only beside `state: "not_responding"`, when the broker says its link rather than the server is the cause: `"unverified"` while it keeps a link whose checks time out but whose listener answers, and `"withdrawn"` once it pulled the link after them. The daemon omits `"unverified"` when its own health probe says unhealthy. The state stays `"not_responding"`, so an older app keeps its wording and its Restart, and no capability gates the field. A client treats an unknown value as absent.

`stale` is judged for the broker as a whole: it is true when the broker has not published for over a minute, or its reconcile pass has visited no entry for over a minute. It is not judged per entry, because reconcile is round-robin with a 20-second budget per run and can leave one entry unvisited for minutes while working normally. `checkedAt` is an entry's last visit, not a successful check.

`server_info.features.previewRestart` gates `workspace.script.restart_preview.request`. The daemon advertises it only when it has a password, and accepts the request only when the socket that sent it was admitted with that password. The kind is kept per socket, not per session: a session can hold several sockets after resumes, so a weaker credential that reuses the owner app's clientId cannot borrow the app's admission, now or after the app reconnects. Local-credential, service, plugin and password-less sessions are refused with `refusalCode: "owner_app_only"`. The response says only whether the request was accepted; the outcome arrives as `preview.restart` in `script_status_update`.

What the password check proves, in plain words: the caller knew the daemon password. That keeps out tools and agents that sign in with the local credential file, service and plugin sessions, and in Dev the container's agents. It is not proof that the caller is the owner. On the Host the daemon's password file is readable by the daemon's OS user, so Host agents can learn it, and every session the Host routes to Dev arrives as password-admitted because the Host connects to Dev with Dev's password. The check is enough for this request only because it grants nothing an agent cannot already do through the preview helper. Do not reuse it for a more powerful request before caller identity is bound to authenticated authority (#525).

`COMPAT(launchCheck)`, retired 2026-12-24: betas 26.12.2401 and 26.12.2402 advertised `server_info.features.launchCheck` for the owner's launch self-test and accepted `agent.launch.check.request`. The daemon no longer advertises the flag or accepts the request, which those betas' apps send only while the flag is present. The optional field stays readable; remove it after 2027-06-24 once the supported daemon and app floors omit it.

Owner commands (`server_info.features.ownerCommand`, `agent.owner_command.run.request`) are the one accepted exception. They run a shell command as the daemon's OS account, which is more than the preview helper grants. For them the check proves the same thing: the caller knew the password. It is accepted for now because the daemon takes the request only from a connection admitted with the password and holding workspace write permission that reaches it directly or through the relay, and refuses sessions routed through a connected host, so the Host's saved copy of Dev's password cannot run a command in Dev. The residual risk: a process that can read the password can run a command and leave a record that says the owner ran it. Aubrey accepted that risk on 2026-12-12. Revisit this exception when #525 lands.

A refusal for the restart limits uses `refusalCode: "capacity"`, separate from `"busy"`, which means this preview already has a request in flight. A client that does not know a code shows the response's `error` text. `server_info.features.previewStop` adds mode `"stop"` to that request, under the same password gate and the one-request-per-preview rule. A stop is not refused for review, an archived workspace or the start limits, and does not count toward those limits, because stopping is always safe. Outcomes in `preview.restart` carry `mode` (`"start"`, `"restart"` or `"stop"`), optional and absent from older daemons, so a client words a failed or unconfirmed stop as a stop. `server_info.features.previewStopOutcome` says the daemon fills `mode` on every outcome. A daemon released between the two advertises `previewStop` without it and reports a failed stop like a failed start, so clients send broker stops only when both are present and otherwise end the terminal as before. `previewStop` also adds `preview.origin`, the broker's reserved HTTPS origin, on every reserved service, stopped or running. A stop goes through the broker, so it records as an explicit stop. An older daemon rejects mode `"stop"`, so clients send it only with `previewStop`.

In Dev, the broker channel is in the container's home and agent-writable, so the daemon reads its files with bounded, non-blocking reads that check each path with `lstat` and refuse links on every platform, including Windows, which has no `O_NOFOLLOW`, and uses the status file only for display and refusals, never to grant anything; the broker enforces its own policy on every request.

## System Health dismissals

Coordinators from #639 serve two owner-session routes: `POST /api/installation/owner/health-dismissals/query` lists the owner's dismissals of failed maintenance records, and `POST /api/installation/owner/health-dismissals` records one for a failed preview broker, preview monitor, native helper, session host, service maintenance or restart record. Dismissals live beside the records because the job schemas are strict, so a new field on a job would fail older interfaces reading a newer coordinator. Older coordinators answer 404, which the interface reads as "Dismiss is unavailable" and stops asking for a minute; `COMPAT(healthDismissals)` marks that read. Readers take `queue` as a string, so a newer coordinator's queues do not break an older interface. The write is owner-only: front-door.ts lists it under the owner-only operation `health-dismissal`, so no agent door or maintenance grant reaches it.

The same coordinators accept the existing `acknowledge` upgrade decision for any failed upgrade, not only a finished automatic one, and report optional `acknowledgesFailures: true` on the upgrade status. The status schema is not strict and is read tolerantly, so older interfaces ignore the flag. Interfaces offer Dismiss on a failed upgrade that was not automatic only when the flag is present; `COMPAT(acknowledgesFailures)` marks that check.

## Question option media and Artifacts v2

Daemons advertise `features.agentQuestionMedia`, `features.agentQuestionDismiss`, and `features.artifactsV2`. `QuestionOption` gains an optional `media` array (`id`, `caption`, `mimeType`) served from `/api/previews/question-media/:mediaId`; older clients ignore the optional array, and newer clients accept options without it. `QuestionOption` also gains an optional `needsNote` boolean, allowed on choice options only. Older clients ignore it and send such an answer without a note; the daemon accepts it and tells the agent no words came (`COMPAT(agentQuestionNeedsNote)`). Clients send `agent.questions.withdraw.request` (and receive `agent.questions.withdraw.response`) to let the owner delete an open question without delivering an answer only when `features.agentQuestionDismiss === true`, so older daemons never receive the unknown message type. `PreviewVersion` gains an optional `description` field; older clients ignore it. Clients send `previews.list.request` with `scope: "globalLiveUrls"` and `previews.action.request` with `kind: "removeLineage"` or `kind: "clear"` only when `features.artifactsV2 === true`, so older daemons never receive unknown request fields or action variants. Existing `previews.*` routes and `publish_preview` / `get_preview_feedback` tools remain wire-compatible.

## Provider error codes

Provider snapshot entries may carry an optional `errorCode` beside `error`, a stable string such as `gateway_key_rejected`. `error` stays filled, so older clients keep showing it; newer clients may show their own text for a code they know and fall back to `error` for one they do not. The field is an open string, so a code added later cannot fail an older client's validation. Marked `COMPAT(providerGateway)`.

## Preview retirement and global owner artifact deletion

- `server_info.features.previewRetire` (`COMPAT(previewRetire)`): advertised only when the running broker consumer positively publishes `capabilities.retire: true` in a `preview-status.json` at most ten minutes old (and the daemon has password auth). Adds `mode: "retire"` to `workspace.script.restart_preview.request` (admitted only for authenticated owner app sessions with `principalId === "owner"` and password socket credential, and only when the consumer positively advertises `capabilities.retire: true`) and optional `outcome: "retired" | "failed" | "unconfirmed"` on `workspace.script.restart_preview.response`. The daemon awaits the specific retire request's terminal receipt before returning `accepted: true, outcome: "retired"`, and clients and workspace archive preserve rows, actionable status, and artifact metadata on failed/unconfirmed outcomes or older consumers while keeping standalone URL artifact deletion usable. `previews.list.response` (`scope: "globalLiveUrls"`) also gains optional `brokerSupportsRetire`, `brokerCapacity` (`active`, `activeLimit`, `stopped`, `stoppedLimit`, `total`), and `orphanedReservations` arrays so older clients ignore them and newer clients gate retirement on positive consumer support and surface real slot counts and archived-workspace reservations. `brokerSupportsRetire` is `false` only when the broker's own status lacks the capability; it is absent when that status is missing, unreadable or older than ten minutes, and the daemon then refuses a retire with `broker_unavailable` and that reason.
- `server_info.features.previewsGlobalDelete` (`COMPAT(previewsGlobalDelete)`): advertised when previews are enabled and password auth is configured; adds optional `scope: "workspace" | "global"` on `previews.action.request` and optional `versionId` on `removeLineage`. Global deletes and any unloaded-author cross-scope fallback require per-request authenticated owner authority (`mobile`/`browser` clientType, `principalId === "owner"`, and password socket credential) and require `versionId` and `lineage` to agree before deleting a lineage; non-owner callers and mismatches are refused without modifying data. Agent MCP tools and per-thread cards remain strictly workspace-scoped.

## Browser push for open questions

`server_info.features.webPush` (`COMPAT(webPush)`, added 2026-12-15) gates `push.web.subscribe.request` and `push.web.unsubscribe.request`. It is per socket: the daemon sends `true`, with the installation's VAPID public key in `webPushPublicKey`, only to a socket it would accept a subscription from. That is the owner's app (`mobile` or `browser` client type, `principalId === "owner"`), admitted with the daemon password, connected directly and not through a connected host. The client refuses both requests before sending when the flag is absent, because an older daemon's strict request schema rejects the unknown types. Responses carry `accepted` and an optional `refusalCode`, an open string (`owner_app_only`, `endpoint_not_allowed`, `invalid_keys`), so a code added later cannot fail an older client.

The password check proves what it proves for preview restart: the caller knew the daemon password. A subscriber receives the text of every new question, so this is a fence, not a wall, until caller identity is bound to authenticated authority (#525): a process running as the daemon's OS user can read the password file. Service principals are refused earlier by their operation restrictions.

The daemon posts only to `https` endpoints, on the default port and without credentials, whose host is `fcm.googleapis.com` or a subdomain of `push.services.mozilla.com`, `push.apple.com` or `notify.windows.com`. It keeps at most 16 subscriptions, never follows a redirect, and forgets a subscription when its push service answers 404 or 410. Only a socket that passes the same gate can report a thread as on screen and so hold back the pushes for that thread's questions; presence claimed by any other socket is ignored. `client_heartbeat` carries an optional `windowFocused` (`COMPAT(heartbeatWindowFocus)`, added 2026-12-24): an app that knows the field sends it with every heartbeat and when it loses focus, and a thread then counts as on screen only while the app has focus. The Host treats an absent field as focused, the rule from before the field. It needs no feature flag, because an older Host strips the field and keeps its own rule. The subscriptions file is owner-only, but a process running as the daemon's user can append to it, the same accepted limit as the password file. Pushes are encrypted for the browser (RFC 8291) and signed with the installation key (RFC 8292). The existing `register_push_token` path for the native app is unchanged.

### Reminder for a waiting question

`COMPAT(questionReminder)`, added 2026-12-24. A Host with browser push sends one more notification for a stored question that is still open 30 minutes after it reached the owner: from `escalatedToOwnerAt` when a supervisor passed it up, otherwise from `askedAt`, or from `reopenedAt` or `broughtBackAt` when one of those is later. The Host records the time in the question's optional `ownerRemindedAt` before it sends, so a question is reminded at most once, also across a restart. The cost is a reminder that is used up without arriving: one that is due while the Host restarts or cannot reach the push service is not sent later. The reminder carries the tag `question:<id>:reminder`, so a device still showing the first notice alerts again, and the first notice's push topic, so a device that never received the first notice gets the reminder only. It is held back while a signed-in device has the asking thread on screen and is checked again a minute later. Archived threads, internal threads, questions a supervisor is still reviewing and a provider's own in-memory question prompts are never reminded. When more than three reminders are due in one pass, the Host marks them all and sends one notice instead: tag `question:reminders:<id>` with the question that has waited longest, which its `data` also names, so a tap opens All open questions on that one. A question with `defaultNoticeDeliveredAt` is not reminded either: its thread was told that the default time passed and may go on without the owner. A passed `defaultAppliesAfter` alone does not end the wait. A question with `postponedAt` is not reminded until the owner brings it back, and then waits another 30 minutes. Paused threads and paused Factory projects are reminded, as they are for the first notice.

`MutableDaemonConfig` and its patch gain optional `questionReminder: { enabled: boolean }`. A daemon that can remind always reports the key, on unless switched off; absence means the daemon cannot remind, and an app shows the switch only when the key is present, because an older daemon does not store it. The daemon keeps the choice in `question-reminder.json` beside config.json, with the time reminders were last switched on. Never write it into `config.json`, which is parsed strictly. Questions that reached the owner before that time are left alone, so installing the change or switching reminders back on announces nothing that was already waiting. An unreadable file means off and is logged. Older clients ignore `ownerRemindedAt` and the config key; older daemons omit both and never read the file. An older daemon also drops `ownerRemindedAt` when it next saves a thread, so delete `question-reminder.json` when rolling back: otherwise a later reinstall can remind a question again. Remove the tags after 2027-06-24.

## Dev migration container control

The Dev environment change request is a strict object, so an older Host rejects a request that carries a field or action it does not know. Each addition is therefore sent only to a Host that can read it. Three are advertised in `status.capabilities`:

- `COMPAT(devMigrationExcludeAllConflicts)`, added 2026-12-14: `excludeAllConflicts` on `migrate-data`.
- `COMPAT(devMigrationStopContainer)`, added 2026-12-15: `confirmStopContainer`, `acknowledgedRunningAgents` (full agent IDs) and `acknowledgedAgentsUnknown` on `migrate-data`, `remove` and `retry`, and the optional inventory fields `runningAgentIds` and `runningAgentsUnknown` that the app reads to build that confirmation. The later fields have no gate of their own and ride on `stopContainer`: no Host was ever installed from a build that advertised `stopContainer` without them. Against a Host without it the wizard keeps the earlier wording, which tells the owner to stop Dev in Docker. An older app against a newer Host never sends the confirmation and receives the refusal, whose text also tells the owner to reload.
- `COMPAT(devMigrationQuitDocker)`, added 2026-12-15: the `quit-docker` action with `confirmQuitDocker`. Advertised only on macOS after the Dev container is removed.

Two request fields added on 2026-12-15 have no capability flag. The app sends each only in answer to a status field that only a Host able to read the request field emits, so an older Host is never sent either:

- `acknowledgeKeptFromHost` (a list of record paths) on `remove`, `retry` and `convert-to-node`, sent only when `status.migration.keptFromHostPending` lists conversations not yet in `status.migration.keptFromHostAcknowledged`. Both status fields are optional and new on the same date.
- `keepEditedSupervisorConfig` on `convert-to-node`, sent only when `status.interruptedConversion.restoreProblem` is present. `interruptedConversion` is optional and new on the same date.

The other optional status additions of that date need no gate because an older app ignores them: `keptFromHostConversations`, `bothChangedKeptHostCount` and `bothChangedPaths` on the migration result. An older app against a newer Host never sends either request field and receives the Host's refusal, whose text tells the owner to reload.

Remove each gate after six months (2027-06-14 and 2027-06-15), once the supported Host floor includes it.

## Workspace quota-held summary

`WorkspaceDescriptorPayload` gains optional `quotaHold` (`{ resetsAt?, provider? } | null`, marked `COMPAT(workspaceQuotaHold)`). `WorkspaceStateBucketSchema` keeps its five existing values (`needs_input`, `failed`, `running`, `attention`, `done`) so older clients keep parsing workspace directory responses and updates unchanged and ignore the optional field. When a workspace's highest non-idle root activity is an active usage-limit hold (not released, not opted out, not given up) or `quotaPausedAt`, the daemon reports `status: "done"` alongside `quotaHold` so newer apps render the amber clock immediately before agent snapshots finish hydrating. Against older daemons that omit `quotaHold` and report `status: "failed"`, newer apps reconcile the workspace from hydrated agent snapshots (`usageLimitHold` / `quotaPausedAt`) while preserving `failed` whenever any root thread has a non-quota error. `WorkerHold` keeps its four existing values (`needs_you`, `failed`, `working`, `waiting`) and classifies active quota-held workers as `waiting` rather than `failed` before checking `status === "error"` or `lastError`, so guarded worker archive refusal codes remain unchanged on the wire.

## Provider sign-in from the owner's app

- `COMPAT(providerLoginOwnerApp)`, added 2026-12-19: `server_info.features.providerLoginAllowed` is sent per socket and is true only for the owner's app admitted with the daemon password on a direct socket. Every `provider.login.*` request from any other socket is answered with `rpc_error` code `owner_app_required`. Older daemons omit the flag and accept the requests as before; older apps see the refusal as an error.
- `COMPAT(pluginDeviceLogin)`, added 2026-12-19: `server_info.features.pluginDeviceLogin` lists the plugin providers whose own CLI login this socket may start over `provider.login.*`. It is empty where the owner fence refuses or the daemon is not the installation's Host. Plugins declare the login with `openDeviceLoginSession`. Apps without the flag show the sign-in command to run on the Host.
- `COMPAT(pluginBuiltinProviders)`, added 2026-12-19: `plugin.list.request` accepts optional `includeBuiltinProviders`, sent only to daemons that advertise `pluginBuiltinProviders`; list items for loaded built-ins carry `builtin: true`. Older daemons never receive the field.

Remove each gate after the supported daemon floor includes it (2027-12-17).

## Artifact change notices

Daemons advertise `features.previewsChangedEvents` when `previews.changed` is a session event category. `SessionEventSubscriptionSchema` gains `"previews.changed"` and the notice's payload gains an optional `subscriptionId`, which the daemon adds for subscribed modern sockets as it does for other events. The client's `observePreviewChanges()` subscribes only when the capability is present and returns `null` otherwise, and `observeEvents(["previews.changed"])` refuses before transmission when the capability is absent, because an owned-subscription daemon without it would reject the unknown event name together with the rest of the request. `COMPAT(previewsChangedEvents)` marks the schema entry, the capability, the client guard, and that null path.

- Old app, new daemon: clients without owned subscriptions receive the notice implicitly, because `legacyWantsEvent` returns `true` by default for unlisted categories. Their schema accepts the payload because `subscriptionId` is optional.
- New app, old daemon: a broadcast-era daemon broadcasts the notice and the app's existing listener reads it. An owned-subscription daemon without `previewsChangedEvents` receives no subscription request; cards update on mount and after their own actions.

## Account usage change notices

Daemons advertise `features.providerUsageChangedEvents` when `provider.usage.changed` is a session event category. The notice carries no readings: it says that usage changed outside polling, when a reset credit is accepted and when its new balances arrive, and the app reads usage and reset credits again. `observeEvents(["provider.usage.changed"])` refuses before transmission when the capability is absent. `COMPAT(providerUsageChangedEvents)`, added 2026-12-24, marks the schema entry, the capability, the client guard and the app's subscription. Remove the gate after 2027-06-24.

Optional fields arrive with it: `updating` on a usage window, `resetAppliedAt` on a usage reading, and `balancesPending` and `threads` on a reset result.

- Old app, new daemon: `legacyWantsEvent` returns `false` for the notice, so an app without owned subscriptions never receives it. The app ignores the optional fields and shows a cleared window as unused and an unconfirmed one as having no reported level.
- New app, old daemon: the app sends no subscription request and relies on its own polls. Without `threads` the result says nothing about threads.

## Prose question extraction

`COMPAT(questionExtraction)`, added December 2026: `MutableDaemonConfig` accepts optional `questionExtraction: { enabled: boolean }`. Absence means disabled (opt-in); `enabled: true` in the live config enables the post-turn model pass that extracts unfiled owner decisions into Open questions cards (strictly tool-less, lean-isolated, and skipped for `importHold` threads). A daemon that can store the choice always reports the key, off until switched on, and `set_daemon_config_request` carries it as a patch. The daemon keeps it in `question-extraction.json` beside config.json. Never write it into `config.json`, which is parsed strictly: a daemon with `questionExtraction` in it does not start. A missing or unreadable file means off; an unreadable one is also logged. An older daemon never reads the file. Released ones never run the check, because it was opt-in and nothing could store that choice. Clients hide the switch (Settings, System, **Find questions typed in a reply**) when the key is absent. Older clients ignore the optional key. Remove the compatibility note after 2027-06-19.

## Approvals in Bypass mode

`COMPAT(bypassApprovals)`, added December 2026: `MutableDaemonConfig` accepts optional `bypassApprovals: { enabled: boolean }`. It says whether the daemon answers Claude Code's removal prompt by itself in Bypass mode when nothing in the command deletes. A daemon that has the setting always reports the key, on until switched off, and `set_daemon_config_request` carries it as a patch. The daemon keeps it in `bypass-approvals.json` beside config.json, which the session host reads too. Never write it into `config.json`, which is parsed strictly. A missing file means on; an unreadable one means off, so every prompt asks. An older daemon never reads the file and always asks. Clients hide the switch (Settings, System, **Approve harmless commands in Bypass mode**) when the key is absent. Older clients ignore the optional key. Remove the compatibility note after 2027-06-24.

## Provider harness update notices

`COMPAT(providerHarnessUpdates)`, added 2026-12-22: `ProviderCliUpdateSchema` gains optional `latestVersion` and `checkedAt` strings so the Host daemon can report upstream CLI harness updates across providers without hardcoding per-model minimum versions (`affectedModels` may be empty when an update is a general harness release). Older clients ignore the optional fields and continue rendering `cli`, `installedVersion`, and `instructions`; older daemons omit them and newer clients fall back to `affectedModels`. Remove the compatibility note after 2027-06-22.

## Files an archive would lose

`COMPAT(archiveLossCheck)`, added 2026-12-22: daemons advertise `features.archiveLossCheck` when they check a worktree for files that exist nowhere else before deleting it. It gates `workspace.archive.inspect.request`, a read-only question that answers with file names and counts, never contents, and the optional `worktreeFiles` on `archive_workspace_request` and `paseo_worktree_archive_request`: `keep` leaves the directory, `require_safe` refuses the archive when something would be lost, and `discard` deletes it anyway. Without the field, a daemon archives the record and leaves the directory on disk when something would be lost, so older clients cannot delete such files. Older daemons ignore the field and delete the directory as before; newer clients then warn only about uncommitted changes and unpushed commits. Remove the compatibility note after 2027-06-22.

## Sub-thread list facts

Added 2026-12-24. Every field is optional, older daemons omit it and older clients ignore it. Read each only when the Host advertises its feature; without the feature, absence means "unknown", not "no". Remove the gates after 2027-06-24.

- `COMPAT(agentStopSeen)`, `features.agentStopSeen`: agent snapshots carry `stopSeenByParentAt` and `stopHandledByParentAt`, both ISO times about the thread's latest stop.
  - `stopSeenByParentAt` is set when the Host's report of the stop (finished, errored, closed, canceled, not running, could not be reopened) was delivered into a turn of the thread named by `paseo.parent-agent-id`. A report that starts a turn counts once that turn has started, and one saved in the starter's queue once a turn takes it from there. One that joins a running turn counts when the model takes it, if the starter's session can say so (`reportsSteerSettlement`, its `steer_settled` event with `started`; Claude can), and otherwise when the provider accepts it. It says the report was handed to a turn of the starter. It does not prove the starter acted on it.
  - `stopHandledByParentAt` is set when that starter next finishes a turn normally. A failed or canceled turn does not count. It says the starter got through a turn after being told. It does not prove the starter acted on the result. It is never sent without `stopSeenByParentAt`.
  - A turn of the starter that is canceled, that was asked to stop and then ends as completed (Claude does this for a turn it opened itself), or that immediately fails unproductively at an account usage limit (including a queued report returned to the queue at a usage limit) removes `stopSeenByParentAt` again while `stopHandledByParentAt` is not set, because the provider may have dropped or never reached the report. If a requeued report is later delivered into a turn on the same Host lifetime, `stopSeenByParentAt` is set again then; otherwise nothing tells the starter again, so a report it had in fact read stays unmarked.
  - Both are absent while the thread has a turn open. They are cleared when it opens one, when a turn of its fails to start, and when its conversation is rewound. A late report that describes a stop the thread has since left is not recorded. They stop being reported when the thread is detached or given another starter. The first time stands if the starter is told of the same stop again.
  - Known gaps, where both stay absent: a starter that reads the result by polling instead of waiting for the report; a starter on another Host; a report the starter refused or never took (archived, held after import, paused at a usage limit); a permission request, which is not a stop; a report saved in the starter's queue because every account was at its limit, when it goes out only after a Host restart.
  - A report the model takes only after the turn it was sent into has ended belongs to the next turn. One it never takes is never marked: the session gave it back, a turn of the starter was canceled first, or the session closed. Nothing waits for it, so the subscription ends as before.
  - Known gap, where both can be set a turn early: a session that cannot say when the model takes a message, such as a durable session run by the session host, still counts a report as soon as it is accepted.
  - Known gap, where `stopSeenByParentAt` can outlive the report: a starter whose turn fails productively or for another error, that is closed mid-turn or that is lost with the Host keeps it, although its model may not have got through the report. Its next normal turn then sets `stopHandledByParentAt`.
- `COMPAT(agentResultSummary)`, `features.agentResultSummary`: agent snapshots carry `resultSummary`, the opening sentence of the thread's last reply when its latest turn ended, as plain text of at most 200 characters. It is taken from the same reply the starter's report quotes, so a turn that ended without a new reply repeats the one before. A first sentence under 40 characters is joined by the next. Code blocks, headings, rules and tables are skipped, and only the first 4,000 characters of the reply are read; a sentence that runs past them ends in an ellipsis. Absent while a turn is open, after a turn that failed or was canceled, for a reply with no prose, and for Factory acceptance replies kept private.
- `COMPAT(agentQuietSince)`, `features.agentQuietSince`: agent snapshots carry `quietSince` while a turn is open and its provider has sent nothing for 15 minutes with nothing on record that explains the silence. The value is when the provider last sent anything. It is not set while a tool call or compaction the provider began has not ended, an approval or provider question is pending, the thread is paused at a usage limit, a rewind is running, or a provider sub-agent or background task is running. The next provider event or the end of the turn removes it. The Host checks once a minute and sends an update only when the mark appears or goes. It is kept in memory only. Only turns the Host started are watched: a turn the provider opened on its own, including one picked up after a Host restart, is never marked, because the Host may not have seen its tool calls begin. Known gaps: a healthy turn can be marked when its provider keeps thinking for more than 15 minutes without sending anything; a provider that hangs while starting a turn, a tool call whose end never arrives, and a stalled thread that still has a background task running are never marked.
- `COMPAT(workspaceTerminalFinished)`, `features.workspaceTerminalFinished`: workspace descriptors carry `terminalFinished: true` while a terminal in the workspace has finished and not been looked at, whatever decides `status`. It lets an app tell a finished terminal from a finished thread when both give `attention`.

The four agent fields are in both the full snapshot and the `summary` projection. `starterUnableToAct` in `worker-finish.ts` is the one rule for "this sub-thread's starter cannot act on its result" (gone, archived, held, out of usage, provider unavailable, failed); it reads the starter's own snapshot, so it adds no wire field. A starter that is not at hand (it lives on another Host, or the list is still loading) gives no reason; "gone" is returned only when the caller passes `STARTER_HAS_NO_RECORD`, which it may do only when the starter's own Host has no record of it.

## Reopened questions

A Host that advertises `agentQuestionReopen` reopens a question when its queued answer is deleted before delivery, and sets the optional `reopenedAt` on it. The field stays on the question after it is answered again. A client that holds the deleted answer as saved compares `reopenedAt` with the open version it answered: a later value means the Host reopened the question, and anything else is an open copy read before the answer. Older clients ignore the field and show the question as answered until they reload. Older Hosts never send it. Tagged `COMPAT(agentQuestionReopen)`.

## Runs of saved graphs

`COMPAT(graphRuns)`, added 2026-12-24: daemons advertise `features.graphRuns` while `daemon.graphRuns` is on in the Host's configuration. It gates `graph.run.list.request`, `graph.run.get.request`, `graph.run.stop.request` and the `graph.run.changed` event. The client refuses all four before sending when the capability is absent: an older daemon would reject the unknown event name together with the rest of the subscription. States, kinds and ends are plain strings, and everything but ids, a state, and an item's kind and parent is optional, so an app shows a word it does not know as nothing special. A connection is told the capability is there when it is the owner's own app (not routed and not passed on by another daemon) signed in with the daemon password, or connected directly on this machine with a desktop-managed memory-only spawn credential (`COMPAT(desktopCredential)`, added 2026-12-27: optional `hello.auth` variant `{ kind: "desktopCredential", token }` piped from Desktop main to the daemon it spawned, never written to disk or environment variables) or to a passwordless Host over a direct loopback or local IPC connection without reverse-proxy forwarding headers. Any other connection (including the on-disk `localCredential` file, CLI/MCP/hub, services, plugins, routed/host-linked sockets, and remote/proxied/relayed connections without a password) is refused in the response's `error`, a stop with `accepted: false` and the code `owner_only` as well, and receives no event. Remove the compatibility note after 2027-06-24.

## Saved graphs

`COMPAT(savedGraphs)`, added 2026-12-24: daemons advertise `features.savedGraphs` beside `features.graphRuns`, on the same setting. It is a capability of its own because a daemon may have the runs and not these. It gates `graph.list.request`, `graph.get.request`, `graph.check.request`, `graph.save.request`, `graph.get_statistics.request` and the `graph.changed` event, and the client refuses all of them before sending when it is absent. Graphs and drafts are plain JSON on the wire, so an app must read them with `graphSchema` and say so when it does not know the format. Codes, rules and ends are plain strings. Remove the compatibility note after 2027-06-24.

## Practice mode

`COMPAT(graphPractice)`, added 2026-12-25: daemons advertise `features.graphPractice` beside `features.savedGraphs`, on the same setting. It is a capability of its own because a daemon may have the graphs and no practice mode. It gates `graph.practice.get.request`, `graph.practice.set.request` and the `graph.practice.changed` event, and the client refuses all three before sending when it is absent. Only the owner's own app is told of the capability, answered or sent the event, as with runs. States, modes, results and paths are plain strings, and everything about a project but its id, repository and state is optional. A daemon refuses any mode but `practice` and `off`, so a mode added later cannot be turned on by mistake on an older daemon. `graph.practice.set.request` may carry `expected`, the graph and version the app showed as chosen or null for none, and is answered with the code `changed` and the present project when that is no longer so; without the field nothing is compared. No daemon was released with the capability and without this field, so it has no gate of its own. The event names the project and carries no report: an app asks again. Remove the compatibility note after 2027-06-25.

`COMPAT(worktreeStorage)`, added 2026-12-27: daemons advertise `features.worktreeStorage` only to the password-authenticated owner app connection (`canUseWorktreeStorage`, independent of graph-run access). It gates `worktree.storage.report.request` and `worktree.storage.remove.request`, and the client refuses both before sending when absent. Both handlers check the owner app before reading project or filesystem state and return `owner_only` to any other caller (including when `acknowledged` is `false`). `worktree.storage.remove.request` carries boolean `acknowledged` and refuses any owner call unless `acknowledged: true`, accepts up to 200 exact registered non-archived git project worktree paths on the Host without trimming whitespace, re-verifies every safety rule twice under the workspace lifecycle lock before calling Git, and never enables automatic background cleanup (`daemon.removeMergedWorktrees.enabled`). Keep-reason codes and error codes stay open strings for forward compatibility. Remove the compatibility note after 2027-06-27.

## Finished helpers

`COMPAT(finishedHelpers)`, added 2026-12-24: agent snapshots gain optional `finishedHelperSince`, the time a finished helper's last turn ended, and daemons that hide such threads advertise `features.finishedHelpers`. The field is present only while the thread is hidden, and a snapshot without it lists the thread again. Clients leave marked threads out of the sidebar's rows and keep them everywhere else. Older clients ignore the field and keep listing the thread; older daemons never send it. While a marked thread is open in a tab, clients write its open-tab label as always, so a daemon of any version protects it from its parent's archive. To a daemon that advertises the capability at that moment they also write `paseo.open-finished-helper.<client>`, which says that this tab does not list the thread. Older daemons ignore that label. An older client writes only the first one, which lists the thread. Remove the gate after 2027-06-24.

## Checklist lifecycle timestamps and preview validation

`COMPAT(checklistMonitorTimestamps)` and `COMPAT(checklistValidation)`, added 2027-01-01: `AgentTaskItemSchema` gains seven optional fields (`category`, `createdAt`, `startedAt`, `updatedAt`, `completedAt`, `validatedAt`, and `archivedAt`), `ChecklistMutationSchema` accepts optional nullable `category` on `create` and `update` (empty string or `null` clears it), and adds owner-only `validate` (`{ operation: "validate", ids, validated? }`) and non-destructive `archive` (`{ operation: "archive", ids, archived? }`) operations gated by `server_info.features.checklistValidation`.

`COMPAT(globalTasksProjection)`, added 2027-01-01: directory summary snapshots (`projectAgentSnapshotSummary`) continue sending every unarchived task (including completed and validated tasks) with raw `checks[]`, plus optional timestamps, `category`, `blockedBy`, `wakeConditionKind`, and `linkedAgentId`. Only archived tasks (`archivedAt`) are omitted from summary snapshots, with their count reported in `taskHistoryCounts.archived` and full archived records loaded on demand through `agent.checklist.get.request` (`filter: "archived"`). Older apps ignore the new optional fields and see accurate progress on all unarchived tasks.

- Older apps ignore the optional fields when parsing checklists and snapshots. When an older app sends an `expectedTask` snapshot without those fields, `comparableTask` omits them from equality checks so manual edits still succeed without losing conflict detection on other fields.
- Older daemons omit the fields and never receive `operation: "validate"` or `operation: "archive"`, because the client refuses both unless `features.checklistValidation === true`.
- The agent-facing `update_checklist` MCP tool accepts `category` for coordinator-curated workstreams and rejects `validate` and `archive` mutations; only the owner app validates or archives completed tasks.
- Remove the compatibility notes after 2027-07-01 once both the client and daemon floors include them.
