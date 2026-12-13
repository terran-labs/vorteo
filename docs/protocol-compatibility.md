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
keep their earlier behaviour, including switches between provider families.

## Client capability ownership

The client package advertises the protocol behavior it implements. Add each new capability to
its exhaustive defaults and implement the associated subscription or decoding behavior there.
The app, CLI, and plugins inherit those defaults; they supply only host resources such as browser
automation, or explicit overrides. A schema accepting a message does not establish support for
its delivery semantics.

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

## Thread journals

Daemons advertise `features.agentJournal`. The interface gates the journal card on that capability. Journal entries travel as an optional `journal` array in existing agent snapshots; older clients ignore the field, and newer clients still accept snapshots that omit it. No new WebSocket message type is sent to older clients. The caller-bound MCP tools assign append sequence and timestamp on the server, commit before broadcasting, and deduplicate retries by entry ID. Ordinary agent snapshot writes preserve the durable journal.

Daemons advertise `features.agentDefaultModel`. An agent snapshot may carry an optional `defaultModelId`: the model an imported thread was given because its conversation recorded no model the provider's catalog advertises. The field describes the fallback selected at import time. The daemon clears it after an explicit model or reasoning selection, a switch to a different provider or recovery of recorded settings when re-importing an archived thread. Clients can identify an untouched fallback when `model` equals `defaultModelId`. Only providers that read session files set it; others restore their own model or none. At import the daemon reads only the last model and reasoning level from the conversation's session file, after the provider's private-session check, and applies them only when the catalog advertises them; a missing, unreadable or unfamiliar file counts as unknown. Older clients ignore the field. Clients that consume it accept snapshots that omit it. A daemon that predates the field can drop it when saving a thread after rollback. `COMPAT(agentDefaultModel)`: added 2026-12-08; remove the gate after 2027-06-08, once the supported daemon floor includes it.

Daemons advertise `features.agentTimelinePromptIndexAfterSeq` when `agent.timeline.list_prompts.request` accepts optional `afterSeq` and returns only prompts after that timeline position. The interface sends the field only to capable daemons; older daemons would strip it and return the complete index, which older interfaces continue to request. Prompt rows keep their sequence once appended, so a suffix extends the held index for the same epoch.

Journal entries and append input accept optional `machineContext` text for agent reference details. The card renders only `text`; machine context remains available in journal reads and snapshots and is not a secret store. Older entries omit it, and older clients ignore it. Agents must inspect the append tool schema before sending this field to an older daemon; no client write path assumes support. Retries must retain both text and machine context exactly. The short-summary limits are writing instructions, not a narrowing of the existing wire text schema; historical entries remain readable.

## Open questions

Daemons advertise `features.agentQuestions`. The interface gates the Open questions card, its sidebar count and answering on that capability. Questions travel as an optional `questions` array in existing agent snapshots; older clients ignore it and newer clients accept snapshots that omit it. The only new message pair is `agent.questions.answer.request` and its response, sent only by clients that saw the capability, so older daemons never receive it. Agents ask, revise and withdraw through the caller-bound `get_questions` and `update_questions` MCP tools; no agent operation can answer. Answers are idempotent per question: repeating the same text returns the saved state, while a different answer is rejected. Ordinary agent snapshot writes preserve the durable questions.

The daemon accepts answers only from sessions whose hello declared `mobile` or `browser`, and records `answeredBy` as `<client type>:<client id>`. The client type is self-declared, so this keeps bridges, CLIs and hubs from answering by mistake but is not authentication: every password or local-credential session is the same owner principal. A saved answer is marked `answerDeliveredAt` only after its message is durably queued under a stable operation ID; loading a thread queues any answer still missing that marker, so delivery survives crashes without duplicates. Journaling the answer is best effort after delivery. Snapshots omit withdrawn questions, and the daemon keeps the newest 20 closed questions once their answers are delivered. Rolling the app back to a version without question support drops cached thread rows that contain questions; the replica cache deletes rows it cannot parse and refetches them, so no directory read fails.

Daemons that validate typed questions also advertise `features.agentQuestionInputs`. Questions gain optional `input`, `recommendedOptionIds`, `answerOptionIds`, `answerNote` and `answerSource` fields, and the answer request gains optional `optionIds`, `note` and `source`. `recommendedDefault` and `answer` stay required strings, so an older client shows a typed question as free text and can still answer it in text, which the daemon accepts. The client sends the new answer fields only when the daemon advertises the capability; an older daemon would strip them anyway. A typed question's `input` is part of the ask retry identity, so reusing an ID with different options is a conflict.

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

## Sidebar placement

`server_info.features.sidebarPlacement` advertises that the sidebar authority applies the
optional `placeFirst` patch field. It lists keys for `projectOrder`, `workspaceOrderByProject`
and `childOrder`; applying it puts each key the saved list does not already contain at the top
and leaves keys it does contain in place. `childOrder` entries apply only to containers that
already have a saved order. The Host applies placement after the patch's replacements, against
its current state, so devices that discover the same new row converge without overwriting each
other's drags. Older daemons strip the field, so clients send whole-list replacements to them
instead.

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

### Live dev mode routes

Coordinators with live dev mode add the owner routes `POST /api/installation/owner/live-dev/query` and `/change`, with schemas in `packages/protocol/src/live-dev.ts`. Interfaces detect support by the query route answering; on an older coordinator the route is unavailable and the Live development card stays hidden. Since live dev joined the installation type, `/change` sets the type (Live dev to Lab, Reliable to Stable) and `revision` is the type record's, so an older interface that still switches delivery mode keeps working. The status schema is non-strict so later fields can be added. The change schema is strict and compare-and-set on `revision`. No WebSocket message changes. The coordinator's new `/hot` upgrade handling applies only in live mode and only to the owner on the public origin; every other upgrade is refused as before.

## Boot page recovery link

On the canonical origin, coordinators with a `recoveryOrigin` write it to the served page as `window.__VORTEO_RECOVERY_ORIGIN__`, next to the installation descriptor. It is a separate global because interfaces validate the descriptor strictly, so a new descriptor field would fail older interfaces at startup. The boot page shows Open recovery only when the global is an HTTPS origin other than the current one. Older coordinators omit it and the link stays hidden; older interfaces ignore it. `COMPAT(recoveryOriginGlobal)` marks the injection.

## Account quota policy

The optional `accountQuotaPolicy` key on the mutable daemon config and its patch, and the optional `accountQuotaPolicy` feature, mean the daemon stores the policy. They do not mean it enforces floors or pool membership. The wire and persisted shape checks only that the policy is an object with a numeric `version`, so a later version or a non-number entry still loads and stays readable to clients. A missing or non-number `version`, or an array or null as the policy, stops a daemon from starting, as any other invalid config entry does. A daemon reads a later version, or a version 1 policy that fails the strict version 1 shape, as unusable, and refuses a patch in any shape other than the strict, bounded version 1. Older clients ignore the key and the feature. `COMPAT(accountQuotaPolicy)` marks both.

The persisted `daemon` config schema is strict, so a daemon older than this change refuses to start while the key is stored: clear it, by patching `accountQuotaPolicy: null` or removing it from `config.json`, before rolling back to an earlier daemon. A daemon with no stored policy needs no preparation.

## Provider memory pools

A provider definition accepts optional `memoryPool`, a name of 1 to 64 letters, digits, hyphens or underscores. No WebSocket message or capability changes. The client's provider config schema does not declare the field and passes unknown provider fields through, so an app of any age keeps it when it reads config and when it patches a provider; the daemon merges a provider patch over the stored entry, so a patch that omits it keeps it. A daemon older than the field strips it when it parses `config.json`, launches that provider without a pool, and writes the file back without it on its next settings write, so a rollback loses the setting. Set it again after upgrading. A future settings control must require a daemon capability before it writes the field, because an older daemon drops it silently.

`COMPAT(claudeMemoryPool)` protects the private session-host protocol. A new worker requests support through the existing hello release label. Only a host that receives this request and supports pools replies with the optional `claudeMemoryPool` flag. Older workers receive the previous strict reply. A worker connected to an older host can attach to an existing session. It refuses new pooled opens, including resumes, until the host is updated. Unpooled launches are unchanged.

## Managed preview state and restart

`server_info.features.previewStatus` means workspace script payloads may carry an optional `preview` object for a service the preview broker has reserved. It is absent when no broker publishes `preview-status.json`. Its `state`, `stopReason` and `restart.status` are strings, not enums, so a value added later cannot fail an older client's validation; clients treat an unknown value as having no detail. Show `stoppedAt` and `restartedAt` to the minute, never to the second: `restartedAt` can be up to one broker cycle (30 seconds) after the restart that stopped the preview.

`preview.linkCheck` is optional and appears only beside `state: "not_responding"`, when the broker says its link rather than the server is the cause: `"unverified"` while it keeps a link whose checks time out but whose listener answers, and `"withdrawn"` once it pulled the link after them. The daemon omits `"unverified"` when its own health probe says unhealthy. The state stays `"not_responding"`, so an older app keeps its wording and its Restart, and no capability gates the field. A client treats an unknown value as absent.

`stale` is judged for the broker as a whole: it is true when the broker has not published for over a minute, or its reconcile pass has visited no entry for over a minute. It is not judged per entry, because reconcile is round-robin with a 20-second budget per run and can leave one entry unvisited for minutes while working normally. `checkedAt` is an entry's last visit, not a successful check.

`server_info.features.previewRestart` gates `workspace.script.restart_preview.request`. The daemon advertises it only when it has a password, and accepts the request only when the socket that sent it was admitted with that password. The kind is kept per socket, not per session: a session can hold several sockets after resumes, so a weaker credential that reuses the owner app's clientId cannot borrow the app's admission, now or after the app reconnects. Local-credential, service, plugin and password-less sessions are refused with `refusalCode: "owner_app_only"`. The response says only whether the request was accepted; the outcome arrives as `preview.restart` in `script_status_update`.

What the password check proves, in plain words: the caller knew the daemon password. That keeps out tools and agents that sign in with the local credential file, service and plugin sessions, and in Dev the container's agents. It is not proof that the caller is the owner. On the Host the daemon's password file is readable by the daemon's OS user, so Host agents can learn it, and every session the Host routes to Dev arrives as password-admitted because the Host connects to Dev with Dev's password. The check is enough for this request only because it grants nothing an agent cannot already do through the preview helper. Do not reuse it for a more powerful request before caller identity is bound to authenticated authority (#525).

A refusal for the restart limits uses `refusalCode: "capacity"`, separate from `"busy"`, which means this preview already has a request in flight. A client that does not know a code shows the response's `error` text. `server_info.features.previewStop` adds mode `"stop"` to that request, under the same password gate and the one-request-per-preview rule. A stop is not refused for review, an archived workspace or the start limits, and does not count toward those limits, because stopping is always safe. Outcomes in `preview.restart` carry `mode` (`"start"`, `"restart"` or `"stop"`), optional and absent from older daemons, so a client words a failed or unconfirmed stop as a stop. `server_info.features.previewStopOutcome` says the daemon fills `mode` on every outcome. A daemon released between the two advertises `previewStop` without it and reports a failed stop like a failed start, so clients send broker stops only when both are present and otherwise end the terminal as before. `previewStop` also adds `preview.origin`, the broker's reserved HTTPS origin, on every reserved service, stopped or running. A stop goes through the broker, so it records as an explicit stop. An older daemon rejects mode `"stop"`, so clients send it only with `previewStop`.

In Dev, the broker channel is in the container's home and agent-writable, so the daemon reads its files with bounded, non-blocking reads that check each path with `lstat` and refuse links on every platform, including Windows, which has no `O_NOFOLLOW`, and uses the status file only for display and refusals, never to grant anything; the broker enforces its own policy on every request.

## System Health dismissals

Coordinators from #639 serve two owner-session routes: `POST /api/installation/owner/health-dismissals/query` lists the owner's dismissals of failed maintenance records, and `POST /api/installation/owner/health-dismissals` records one for a failed preview broker, preview monitor, native helper, session host, service maintenance or restart record. Dismissals live beside the records because the job schemas are strict, so a new field on a job would fail older interfaces reading a newer coordinator. Older coordinators answer 404, which the interface reads as "Dismiss is unavailable" and stops asking for a minute; `COMPAT(healthDismissals)` marks that read. Readers take `queue` as a string, so a newer coordinator's queues do not break an older interface. The write is owner-only: front-door.ts lists it under the owner-only operation `health-dismissal`, so no agent door or maintenance grant reaches it.

The same coordinators accept the existing `acknowledge` upgrade decision for any failed upgrade, not only a finished automatic one, and report optional `acknowledgesFailures: true` on the upgrade status. The status schema is not strict and is read tolerantly, so older interfaces ignore the flag. Interfaces offer Dismiss on a failed upgrade that was not automatic only when the flag is present; `COMPAT(acknowledgesFailures)` marks that check.

## Question option media and Artifacts v2

Daemons advertise `features.agentQuestionMedia`, `features.agentQuestionDismiss`, and `features.artifactsV2`. `QuestionOption` gains an optional `media` array (`id`, `caption`, `mimeType`) served from `/api/previews/question-media/:mediaId`; older clients ignore the optional array, and newer clients accept options without it. Clients send `agent.questions.withdraw.request` (and receive `agent.questions.withdraw.response`) to let the owner delete an open question without delivering an answer only when `features.agentQuestionDismiss === true`, so older daemons never receive the unknown message type. `PreviewVersion` gains an optional `description` field; older clients ignore it. Clients send `previews.list.request` with `scope: "globalLiveUrls"` and `previews.action.request` with `kind: "removeLineage"` or `kind: "clear"` only when `features.artifactsV2 === true`, so older daemons never receive unknown request fields or action variants. Existing `previews.*` routes and `publish_preview` / `get_preview_feedback` tools remain wire-compatible.
