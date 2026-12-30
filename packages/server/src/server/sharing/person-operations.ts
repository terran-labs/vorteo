import type { ShareCapability } from "@getpaseo/protocol/sharing";
import type { SessionInboundMessage, SessionOutboundMessage } from "../messages.js";

/**
 * The static rule table for person sessions (docs/sharing.md, "Enforcement", item 3).
 * Every inbound and outbound operation is classified here, and both tables default to
 * refusal: a new operation fails typecheck until someone classifies it, and stays
 * closed to people until it is reviewed. This module is data and pure functions only.
 * It decides what a message is allowed to ask for; whether this person holds the
 * capability at the place the message names is the policy engine's answer.
 */

type InboundOperation = SessionInboundMessage["type"];
type OutboundOperation = SessionOutboundMessage["type"];

/**
 * Why an operation is closed to people.
 * - `owner_only`: the contract gives no capability for it (approvals, thread lifecycle,
 *   remote repository changes, the owner's project grouping).
 * - `later`: a capability could cover it, but nobody has reviewed its handler for people.
 * - `path_addressed`: it names a Host path, and a person never addresses the filesystem.
 * - `installation_wide`: it reads or changes state shared by the whole installation.
 * - `unclassified`: a type this build's table does not know, for example from a newer client.
 */
export type PersonRefusalReason =
  | "owner_only"
  | "later"
  | "path_addressed"
  | "installation_wide"
  | "unclassified";

/**
 * What still has to ship before a classified operation can be enabled.
 * - `sandbox`: sending and stopping wait for isolated execution (owner direction of 2026-12-24).
 * - `workspace_id`: the request names a `cwd` today. It needs a workspace ID field so
 *   the daemon, not the person, chooses the root.
 */
export type PersonOperationHold = "sandbox" | "workspace_id";

/**
 * How an allowed operation names what it acts on.
 * - `agent` and `agents`: exact agent IDs in `agentId` or `agentIds`.
 * - `workspace`: a workspace ID in `workspaceId`.
 * - `filtered`: the request names no place. Its handler must return only what this
 *   person can read; the guard cannot check a list it has not seen.
 */
export type PersonTargetField = "agent" | "agents" | "workspace" | "filtered";

export interface RefusedOperation {
  access: "refused";
  reason: PersonRefusalReason;
}

/** Allowed for any signed-in person: it touches nothing but the session itself. */
export interface PlaceFreeOperation {
  access: "place_free";
}

export interface PlacedOperation {
  access: "at_place";
  capability: ShareCapability;
  target: PersonTargetField;
  /** Null when a person session may send it today. */
  heldFor: PersonOperationHold | null;
  /**
   * True for timeline reads. Their handlers resume a stored thread through its provider,
   * as the Host account, when the provider has no passive history reader or the saved
   * transcript is unreadable. For a person the handler must answer from a live, saved
   * or retained timeline only and refuse instead of loading the thread. The guard
   * cannot enforce this; it reports the requirement with every allowed decision.
   */
  passiveTimelineOnly: boolean;
  /**
   * True for the two directory listings. Their handlers page the whole installation at
   * 200 entries and hand out cursors built from the last entry of a page, which can be
   * one this person cannot read. So the handler must not answer a person: the wiring
   * answers from the complete, unpaged listing and the guard keeps what is readable.
   * The guard reports the requirement with every allowed decision.
   */
  personDirectory: boolean;
}

export type PersonOperationRule = RefusedOperation | PlaceFreeOperation | PlacedOperation;

const OWNER_ONLY: RefusedOperation = { access: "refused", reason: "owner_only" };
const LATER: RefusedOperation = { access: "refused", reason: "later" };
const PATH_ADDRESSED: RefusedOperation = { access: "refused", reason: "path_addressed" };
const INSTALLATION_WIDE: RefusedOperation = { access: "refused", reason: "installation_wide" };
const UNCLASSIFIED: RefusedOperation = { access: "refused", reason: "unclassified" };
const PLACE_FREE: PlaceFreeOperation = { access: "place_free" };

function atAgent(
  capability: ShareCapability,
  heldFor: PersonOperationHold | null = null,
): PlacedOperation {
  return {
    access: "at_place",
    capability,
    target: "agent",
    heldFor,
    passiveTimelineOnly: false,
    personDirectory: false,
  };
}

function atAgentTimeline(capability: ShareCapability): PlacedOperation {
  return {
    access: "at_place",
    capability,
    target: "agent",
    heldFor: null,
    passiveTimelineOnly: true,
    personDirectory: false,
  };
}

function atAgents(capability: ShareCapability): PlacedOperation {
  return {
    access: "at_place",
    capability,
    target: "agents",
    heldFor: null,
    passiveTimelineOnly: false,
    personDirectory: false,
  };
}

function atWorkspace(capability: ShareCapability, heldFor: PersonOperationHold): PlacedOperation {
  return {
    access: "at_place",
    capability,
    target: "workspace",
    heldFor,
    passiveTimelineOnly: false,
    personDirectory: false,
  };
}

function filtered(capability: ShareCapability): PlacedOperation {
  return {
    access: "at_place",
    capability,
    target: "filtered",
    heldFor: null,
    passiveTimelineOnly: false,
    personDirectory: false,
  };
}

function directory(capability: ShareCapability): PlacedOperation {
  return {
    access: "at_place",
    capability,
    target: "filtered",
    heldFor: null,
    passiveTimelineOnly: false,
    personDirectory: true,
  };
}

const INBOUND_RULES: Readonly<Record<InboundOperation, PersonOperationRule>> = {
  // Sendable today, and classified but held. Each handler was read before it was listed.
  "subscription.release.request": PLACE_FREE,
  "session.events.set_subscription.request": filtered("thread.read"),
  fetch_agents_request: directory("thread.read"),
  fetch_workspaces_request: directory("place.read"),
  fetch_agent_request: atAgent("thread.read"),
  send_agent_message_request: atAgent("thread.send", "sandbox"),
  cancel_agent_request: atAgent("thread.stop", "sandbox"),
  fetch_agent_timeline_request: atAgentTimeline("thread.read"),
  "agent.timeline.search.request": atAgentTimeline("thread.read"),
  "agent.timeline.list_prompts.request": atAgentTimeline("thread.read"),
  "agent.timeline.set_subscription.request": atAgents("thread.read"),
  "agent.checklist.get.request": atAgent("thread.read"),
  file_explorer_request: atWorkspace("files.read", "workspace_id"),
  "fs.file.subscribe.request": atWorkspace("files.read", "workspace_id"),
  ping: PLACE_FREE,

  // A capability could cover these; none has been reviewed for people.
  fetch_agent_history_request: LATER,
  update_agent_request: LATER,
  "workspace.title.suggest.request": LATER,
  "agent.title.suggest.request": LATER,
  "workspace.title.set.request": LATER,
  wait_for_finish_request: LATER,
  "agent.provider_subagents.list.request": LATER,
  "agent.provider_subagents.timeline.get.request": LATER,
  set_agent_mode_request: LATER,
  set_agent_model_request: LATER,
  set_agent_thinking_request: LATER,
  "agent.queue.attachment.get.request": LATER,
  "agent.queue.read.request": LATER,
  "agent.queue.subscribe.request": LATER,
  "agent.checklist.mutate.request": LATER,
  "agent.goal.get.request": LATER,
  "agent.goal.clear.request": LATER,
  "agent.context.get_breakdown.request": LATER,
  set_agent_feature_request: LATER,
  "agent.config.apply.request": LATER,
  unsubscribe_checkout_diff_request: LATER,
  workspace_setup_status_request: LATER,
  "workspace.setup.subscribe.request": LATER,
  "creation.subscribe.request": LATER,
  "fs.file.unsubscribe.request": LATER,
  clear_agent_attention: LATER,
  client_heartbeat: LATER,
  "terminal.rename.request": LATER,
  "workspace.shared_files.list.request": LATER,
  "workspace.script.list.request": LATER,
  subscribe_terminal_request: LATER,
  unsubscribe_terminal_request: LATER,
  terminal_input: LATER,
  kill_terminal_request: LATER,
  capture_terminal_request: LATER,

  // These name a Host path or carry one in a nested field.
  "project.sync.apply.request": PATH_ADDRESSED,
  read_project_config_request: PATH_ADDRESSED,
  write_project_config_request: PATH_ADDRESSED,
  "agent.queue.mutate.request": PATH_ADDRESSED,
  "agent.questions.answer.request": PATH_ADDRESSED,
  "agent.goal.set.request": PATH_ADDRESSED,
  checkout_status_request: PATH_ADDRESSED,
  "checkout.diff.get.request": PATH_ADDRESSED,
  subscribe_checkout_diff_request: PATH_ADDRESSED,
  checkout_commit_request: PATH_ADDRESSED,
  "checkout.discard_changes.request": PATH_ADDRESSED,
  "checkout.commits.list.request": PATH_ADDRESSED,
  "checkout.commits.file_diff.request": PATH_ADDRESSED,
  checkout_pr_status_request: PATH_ADDRESSED,
  pull_request_timeline_request: PATH_ADDRESSED,
  stash_save_request: PATH_ADDRESSED,
  stash_pop_request: PATH_ADDRESSED,
  stash_list_request: PATH_ADDRESSED,
  directory_suggestions_request: PATH_ADDRESSED,
  "project.directory.browse.request": PATH_ADDRESSED,
  paseo_worktree_list_request: PATH_ADDRESSED,
  paseo_worktree_archive_request: PATH_ADDRESSED,
  create_paseo_worktree_request: PATH_ADDRESSED,
  open_in_editor_request: PATH_ADDRESSED,
  open_project_request: PATH_ADDRESSED,
  "project.add.request": PATH_ADDRESSED,
  "agent.create.request": PATH_ADDRESSED,
  "fs.file.write.request": PATH_ADDRESSED,
  "fs.entry.create.request": PATH_ADDRESSED,
  "fs.entry.rename.request": PATH_ADDRESSED,
  "fs.entry.duplicate.request": PATH_ADDRESSED,
  "fs.entry.delete.request": PATH_ADDRESSED,
  project_icon_request: PATH_ADDRESSED,
  file_download_token_request: PATH_ADDRESSED,
  "file.upload.request": PATH_ADDRESSED,
  list_terminals_request: PATH_ADDRESSED,
  subscribe_terminals_request: PATH_ADDRESSED,
  unsubscribe_terminals_request: PATH_ADDRESSED,
  create_terminal_request: PATH_ADDRESSED,

  // Approvals, thread lifecycle, remote repository changes and the owner's project grouping.
  "project.list.request": OWNER_ONLY,
  "project.suggestions.request": OWNER_ONLY,
  delete_agent_request: OWNER_ONLY,
  archive_agent_request: OWNER_ONLY,
  close_items_request: OWNER_ONLY,
  "project.rename.request": OWNER_ONLY,
  "project.icon.set.request": OWNER_ONLY,
  "project.color.set.request": OWNER_ONLY,
  "project.remove.request": OWNER_ONLY,
  "project.sync.list.request": OWNER_ONLY,
  "agent.timeline.append.request": OWNER_ONLY,
  create_agent_request: OWNER_ONLY,
  resume_agent_request: OWNER_ONLY,
  refresh_agent_request: OWNER_ONLY,
  "agent.fork_context.request": OWNER_ONLY,
  "agent.import.lift_hold.request": OWNER_ONLY,
  "agent.questions.withdraw.request": OWNER_ONLY,
  "agent.usage_limit.set_resume.request": OWNER_ONLY,
  "agent.profile.switch.request": OWNER_ONLY,
  "agent.profile.apply_updates.request": OWNER_ONLY,
  "agent.detach.request": OWNER_ONLY,
  "agent.native_session.continue_in_copy.request": OWNER_ONLY,
  "agent.move.request": OWNER_ONLY,
  "agent.history_lookup.disable.request": OWNER_ONLY,
  "agent.rewind.request": OWNER_ONLY,
  agent_permission_response: OWNER_ONLY,
  checkout_merge_request: OWNER_ONLY,
  checkout_merge_from_base_request: OWNER_ONLY,
  checkout_pull_request: OWNER_ONLY,
  checkout_push_request: OWNER_ONLY,
  "checkout.refresh.request": OWNER_ONLY,
  checkout_pr_create_request: OWNER_ONLY,
  checkout_pr_merge_request: OWNER_ONLY,
  "checkout.forge.set_auto_merge.request": OWNER_ONLY,
  "checkout.github.set_auto_merge.request": OWNER_ONLY,
  "checkout.forge.get_check_details.request": OWNER_ONLY,
  "checkout.github.get_check_details.request": OWNER_ONLY,
  checkout_switch_branch_request: OWNER_ONLY,
  "checkout.rename_branch.request": OWNER_ONLY,
  validate_branch_request: OWNER_ONLY,
  branch_suggestions_request: OWNER_ONLY,
  "forge.search.request": OWNER_ONLY,
  github_search_request: OWNER_ONLY,
  list_available_editors_request: OWNER_ONLY,
  "project.create_directory.request": OWNER_ONLY,
  "workspace.github.search_repositories.request": OWNER_ONLY,
  "project.github.clone.request": OWNER_ONLY,
  "project.icon.get.request": OWNER_ONLY,
  list_commands_request: OWNER_ONLY,
  "agent.owner_command.run.request": OWNER_ONLY,
  "agent.owner_command.cancel.request": OWNER_ONLY,
  // Added on main after this table was written. None was read for a guest, so all refuse.
  "agent.delete_check.set.request": OWNER_ONLY,
  "agent.questions.set_postponed.request": OWNER_ONLY,
  "agent.attach.request": OWNER_ONLY,

  // Daemon, provider, plugin, Node, schedule and other state shared by every client.
  "sidebar.state.back_up.request": INSTALLATION_WIDE,
  "project.list_archived.request": INSTALLATION_WIDE,
  "graph.run.list.request": INSTALLATION_WIDE,
  "graph.run.get.request": INSTALLATION_WIDE,
  "graph.run.stop.request": INSTALLATION_WIDE,
  "graph.list.request": INSTALLATION_WIDE,
  "graph.get.request": INSTALLATION_WIDE,
  "graph.check.request": INSTALLATION_WIDE,
  "graph.save.request": INSTALLATION_WIDE,
  "graph.get_statistics.request": INSTALLATION_WIDE,
  "graph.practice.get.request": INSTALLATION_WIDE,
  "graph.practice.set.request": INSTALLATION_WIDE,
  "worktree.storage.report.request": INSTALLATION_WIDE,
  "worktree.storage.remove.request": INSTALLATION_WIDE,
  "hosts.list.request": INSTALLATION_WIDE,
  "hosts.add.request": INSTALLATION_WIDE,
  "hosts.update.request": INSTALLATION_WIDE,
  "hosts.remove.request": INSTALLATION_WIDE,
  "hosts.link.open.request": INSTALLATION_WIDE,
  "hosts.route.open.request": INSTALLATION_WIDE,
  "hosts.route.frame.request": INSTALLATION_WIDE,
  "hosts.route.close.request": INSTALLATION_WIDE,
  "nodes.list.request": INSTALLATION_WIDE,
  "nodes.pair.create.request": INSTALLATION_WIDE,
  "nodes.register.request": INSTALLATION_WIDE,
  "nodes.remove.request": INSTALLATION_WIDE,
  "nodes.refresh.request": INSTALLATION_WIDE,
  "nodes.audit.list.request": INSTALLATION_WIDE,
  "nodes.drain.request": INSTALLATION_WIDE,
  "nodes.update.request": INSTALLATION_WIDE,
  "nodes.rename.request": INSTALLATION_WIDE,
  "browser.host.register.request": INSTALLATION_WIDE,
  "hub.execution.agent.create.request": INSTALLATION_WIDE,
  "hub.execution.agent.validate.request": INSTALLATION_WIDE,
  "hub.execution.control.request": INSTALLATION_WIDE,
  "browser.automation.execute.response": INSTALLATION_WIDE,
  voice_audio_chunk: INSTALLATION_WIDE,
  abort_request: INSTALLATION_WIDE,
  audio_played: INSTALLATION_WIDE,
  fetch_recent_provider_sessions_request: INSTALLATION_WIDE,
  "workspace.match.suggest.request": INSTALLATION_WIDE,
  "workspace.project.set.request": INSTALLATION_WIDE,
  "workspace.pin.set.request": INSTALLATION_WIDE,
  "workspace.lifecycle.set.request": INSTALLATION_WIDE,
  "system.source.setup.request": INSTALLATION_WIDE,
  "workspace.label.list.request": INSTALLATION_WIDE,
  "workspace.label.assignment.set.request": INSTALLATION_WIDE,
  "workspace.label.update.request": INSTALLATION_WIDE,
  "workspace.label.delete.request": INSTALLATION_WIDE,
  "workspace.label.delete.inspect.request": INSTALLATION_WIDE,
  "workspace.archive.inspect.request": INSTALLATION_WIDE,
  "workspace.recovery.inspect.request": INSTALLATION_WIDE,
  "workspace.recovery.restore.request": INSTALLATION_WIDE,
  set_voice_mode: INSTALLATION_WIDE,
  "dashboard.get_metrics.request": INSTALLATION_WIDE,
  "dashboard.get_scoped_metrics.request": INSTALLATION_WIDE,
  "daemon.get_status.request": INSTALLATION_WIDE,
  "daemon.get_pairing_offer.request": INSTALLATION_WIDE,
  "access.service_principals.list.request": INSTALLATION_WIDE,
  "access.service_principals.create.request": INSTALLATION_WIDE,
  "access.service_principals.revoke.request": INSTALLATION_WIDE,
  "access.service_principals.set_grants.request": INSTALLATION_WIDE,
  // Deciding who has access is the owner's alone; `place.share` is not delegated yet.
  "sharing.get_overview.request": OWNER_ONLY,
  "sharing.place_workspace.request": OWNER_ONLY,
  "sharing.create_space.request": OWNER_ONLY,
  "sharing.rename_space.request": OWNER_ONLY,
  "sharing.move_space.request": OWNER_ONLY,
  "sharing.archive_space.request": OWNER_ONLY,
  "sharing.create_invite.request": OWNER_ONLY,
  "sharing.revoke_invite.request": OWNER_ONLY,
  "sharing.add_grant.request": OWNER_ONLY,
  "sharing.set_grant_capabilities.request": OWNER_ONLY,
  "sharing.remove_grant.request": OWNER_ONLY,
  "sharing.remove_person_grants.request": OWNER_ONLY,
  "sharing.disable_person.request": OWNER_ONLY,
  "sharing.enable_person.request": OWNER_ONLY,
  "sharing.end_sign_ins.request": OWNER_ONLY,
  "sharing.set_private.request": OWNER_ONLY,
  "sharing.clear_private.request": OWNER_ONLY,
  "sharing.preview_move.request": OWNER_ONLY,
  "sharing.explain_access.request": OWNER_ONLY,
  "daemon.config.reload.request": INSTALLATION_WIDE,
  "daemon.config.get_origin_admission.request": INSTALLATION_WIDE,
  "daemon.config.admit_origin.request": INSTALLATION_WIDE,
  "hub.management.daemon.connect.request": INSTALLATION_WIDE,
  "hub.management.daemon.get_status.request": INSTALLATION_WIDE,
  "hub.management.daemon.disconnect.request": INSTALLATION_WIDE,
  "hub.management.daemon.permissions.update.request": INSTALLATION_WIDE,
  "diagnostics.request": INSTALLATION_WIDE,
  "plugin.catalog.get.request": INSTALLATION_WIDE,
  "plugin.list.request": INSTALLATION_WIDE,
  "plugin.logs.get.request": INSTALLATION_WIDE,
  "plugin.directory.install.request": INSTALLATION_WIDE,
  "plugin.directory.inspect.request": INSTALLATION_WIDE,
  "plugin.source.install.request": INSTALLATION_WIDE,
  "plugin.source.resolve.request": INSTALLATION_WIDE,
  "plugin.source.install_resolved.request": INSTALLATION_WIDE,
  "plugin.source.status.request": INSTALLATION_WIDE,
  "plugin.source.update.request": INSTALLATION_WIDE,
  "plugin.source.update.preview.request": INSTALLATION_WIDE,
  "plugin.source.update.apply.request": INSTALLATION_WIDE,
  "plugin.reload.request": INSTALLATION_WIDE,
  "plugin.enable.request": INSTALLATION_WIDE,
  "plugin.disable.request": INSTALLATION_WIDE,
  "plugin.remove.request": INSTALLATION_WIDE,
  "plugin.rpc.invoke.request": INSTALLATION_WIDE,
  "plugin.rpc.subscribe.request": INSTALLATION_WIDE,
  "agent.skills.library_read.request": INSTALLATION_WIDE,
  "agent.skills.library_change.request": INSTALLATION_WIDE,
  "agent.skills.get_status.request": INSTALLATION_WIDE,
  "agent.skills.reconcile.request": INSTALLATION_WIDE,
  "agent.skills.uninstall.request": INSTALLATION_WIDE,
  "agent.skills.save_selection.request": INSTALLATION_WIDE,
  "agent.skills.import_legacy_selection.request": INSTALLATION_WIDE,
  "sidebar.state.read.request": INSTALLATION_WIDE,
  "sidebar.state.change.request": INSTALLATION_WIDE,
  get_daemon_config_request: INSTALLATION_WIDE,
  set_daemon_config_request: INSTALLATION_WIDE,
  dictation_stream_start: INSTALLATION_WIDE,
  dictation_stream_chunk: INSTALLATION_WIDE,
  dictation_stream_finish: INSTALLATION_WIDE,
  dictation_stream_cancel: INSTALLATION_WIDE,
  list_provider_models_request: INSTALLATION_WIDE,
  list_provider_modes_request: INSTALLATION_WIDE,
  list_provider_features_request: INSTALLATION_WIDE,
  list_available_providers_request: INSTALLATION_WIDE,
  get_providers_snapshot_request: INSTALLATION_WIDE,
  refresh_providers_snapshot_request: INSTALLATION_WIDE,
  provider_diagnostic_request: INSTALLATION_WIDE,
  "provider.usage.list.request": INSTALLATION_WIDE,
  "provider.quota.get_observation.request": INSTALLATION_WIDE,
  "provider.reset.read.request": INSTALLATION_WIDE,
  "provider.reset.prepare.request": INSTALLATION_WIDE,
  "provider.reset.confirm.request": INSTALLATION_WIDE,
  "usage.account_order.status.request": INSTALLATION_WIDE,
  "provider.gateway.test.request": INSTALLATION_WIDE,
  "provider.codex.create_account.request": INSTALLATION_WIDE,
  "provider.claude.create_account.request": INSTALLATION_WIDE,
  "provider.gateway.create_account.request": INSTALLATION_WIDE,
  "provider.account.create.request": INSTALLATION_WIDE,
  "provider.claude.upgrade_account.request": INSTALLATION_WIDE,
  "provider.connection.preview_remove.request": INSTALLATION_WIDE,
  "provider.connection.remove.request": INSTALLATION_WIDE,
  "provider.login.read.request": INSTALLATION_WIDE,
  "provider.login.start.request": INSTALLATION_WIDE,
  "provider.login.cancel.request": INSTALLATION_WIDE,
  "provider.login.submit_code.request": INSTALLATION_WIDE,
  "usage.list_reports.request": INSTALLATION_WIDE,
  import_agent_request: INSTALLATION_WIDE,
  "agent.import.find_conversations.request": INSTALLATION_WIDE,
  "agent.import.import_conversations.request": INSTALLATION_WIDE,
  "agent.import.host_source.find_conversations.request": INSTALLATION_WIDE,
  "agent.import.host_source.import_conversations.request": INSTALLATION_WIDE,
  "agent.import.cancel_conversations.request": INSTALLATION_WIDE,
  shutdown_server_request: INSTALLATION_WIDE,
  restart_server_request: INSTALLATION_WIDE,
  "daemon.update.request": INSTALLATION_WIDE,
  "previews.list.request": INSTALLATION_WIDE,
  "previews.action.request": INSTALLATION_WIDE,
  "heavy_jobs.get_status.request": INSTALLATION_WIDE,
  "installation.bootstrap.list_requests.request": INSTALLATION_WIDE,
  "installation.bootstrap_recovery.list_requests.request": INSTALLATION_WIDE,
  "installation.claimed_recovery.list_requests.request": INSTALLATION_WIDE,
  "installation.bootstrap.prepare.request": INSTALLATION_WIDE,
  "installation.bootstrap_recovery.prepare.request": INSTALLATION_WIDE,
  "installation.claimed_recovery.prepare.request": INSTALLATION_WIDE,
  "installation.bootstrap.decide.request": INSTALLATION_WIDE,
  "installation.bootstrap.reconcile_automatic.request": INSTALLATION_WIDE,
  "installation.bootstrap_recovery.decide.request": INSTALLATION_WIDE,
  "installation.claimed_recovery.decide.request": INSTALLATION_WIDE,
  "workspace.setup.run.request": INSTALLATION_WIDE,
  archive_workspace_request: INSTALLATION_WIDE,
  "workspace.create.request": INSTALLATION_WIDE,
  "workspace.clear_attention.request": INSTALLATION_WIDE,
  "workspace.mark_unread.request": INSTALLATION_WIDE,
  register_push_token: INSTALLATION_WIDE,
  "push.unregister.request": INSTALLATION_WIDE,
  "push.web.subscribe.request": INSTALLATION_WIDE,
  "push.web.unsubscribe.request": INSTALLATION_WIDE,
  start_workspace_script_request: INSTALLATION_WIDE,
  "workspace.script.start.request": INSTALLATION_WIDE,
  "workspace.script.stop.request": INSTALLATION_WIDE,
  "workspace.script.restart_preview.request": INSTALLATION_WIDE,
  "chat/create": INSTALLATION_WIDE,
  "chat/list": INSTALLATION_WIDE,
  "chat/inspect": INSTALLATION_WIDE,
  "chat/delete": INSTALLATION_WIDE,
  "chat/post": INSTALLATION_WIDE,
  "chat/read": INSTALLATION_WIDE,
  "chat/wait": INSTALLATION_WIDE,
  "schedule/create": INSTALLATION_WIDE,
  "schedule/list": INSTALLATION_WIDE,
  "speech.local_models.list.request": INSTALLATION_WIDE,
  "speech.local_models.download.request": INSTALLATION_WIDE,
  "speech.local_models.delete.request": INSTALLATION_WIDE,
  "schedule/inspect": INSTALLATION_WIDE,
  "schedule/logs": INSTALLATION_WIDE,
  "schedule/pause": INSTALLATION_WIDE,
  "schedule/resume": INSTALLATION_WIDE,
  "schedule/delete": INSTALLATION_WIDE,
  "schedule/run-once": INSTALLATION_WIDE,
  "schedule/update": INSTALLATION_WIDE,
  "loop/run": INSTALLATION_WIDE,
  "loop/list": INSTALLATION_WIDE,
  "loop/inspect": INSTALLATION_WIDE,
  "loop/logs": INSTALLATION_WIDE,
  "loop/stop": INSTALLATION_WIDE,
};

/**
 * The rule for an inbound type. It takes any string because the type arrives from the
 * wire: a type the table does not hold as its own key is refused, including names
 * such as `constructor` that every object inherits.
 */
export function personOperationRule(operation: string): PersonOperationRule {
  if (!Object.hasOwn(INBOUND_RULES, operation)) return UNCLASSIFIED;
  return INBOUND_RULES[operation as InboundOperation];
}

function isSendableToday(rule: PersonOperationRule): boolean {
  return rule.access === "place_free" || (rule.access === "at_place" && rule.heldFor === null);
}

function listSendableOperations(): string[] {
  const sendable: string[] = [];
  for (const [operation, rule] of Object.entries(INBOUND_RULES)) {
    if (isSendableToday(rule)) sendable.push(operation);
  }
  return sendable;
}

/**
 * The only inbound operation types a person session may send today. Held operations
 * are classified above but excluded here, so enabling one is a deliberate edit.
 */
export const PERSON_ALLOWED_OPERATIONS: ReadonlySet<string> = new Set(listSendableOperations());

/** The capability an operation needs at its place; null when it is refused, held or place-free. */
export function requiredPersonCapability(operation: string): ShareCapability | null {
  const rule = personOperationRule(operation);
  return rule.access === "at_place" && rule.heldFor === null ? rule.capability : null;
}

/**
 * What an inbound message acts on.
 * - `agent`: every listed agent must pass the capability check, or the whole request is refused.
 * - `workspace`: the workspace must pass.
 * - `filtered`: nothing to check up front; the handler filters what it returns.
 * - `none`: place-free.
 */
export type PersonInboundTargets =
  | { kind: "agent"; ids: string[] }
  | { kind: "workspace"; id: string }
  | { kind: "filtered" }
  | { kind: "none" };

/**
 * The targets of a message a person session may send today; null when the operation
 * is refused or held, or when the message does not carry the field its rule names.
 * An empty agent list is null too: "every agent passes" would otherwise be true of nothing.
 */
export function personInboundTargets(message: SessionInboundMessage): PersonInboundTargets | null {
  const rule = personOperationRule(message.type);
  if (rule.access === "refused") return null;
  if (rule.access === "place_free") return { kind: "none" };
  if (rule.heldFor !== null) return null;
  switch (rule.target) {
    case "filtered":
      return { kind: "filtered" };
    case "agent":
      if ("agentId" in message && typeof message.agentId === "string")
        return { kind: "agent", ids: [message.agentId] };
      return null;
    case "agents":
      if ("agentIds" in message && message.agentIds?.length)
        return { kind: "agent", ids: [...new Set(message.agentIds)] };
      return null;
    case "workspace":
      if ("workspaceId" in message && typeof message.workspaceId === "string")
        return { kind: "workspace", id: message.workspaceId };
      return null;
  }
}

/**
 * An agent target must be the agent's own ID, character for character. The handlers
 * resolve a unique prefix or a title to an agent, so a person could otherwise probe
 * for threads they cannot read, and learn from an "ambiguous" error that they exist.
 * The guard looks the requested ID up exactly and passes the record's ID here.
 */
export function isExactAgentTarget(requestedId: string, knownAgentId: string): boolean {
  return requestedId === knownAgentId;
}

type SendAgentMessage = Extract<SessionInboundMessage, { type: "send_agent_message_request" }>;
type CancelAgent = Extract<SessionInboundMessage, { type: "cancel_agent_request" }>;
type EventsSubscription = Extract<
  SessionInboundMessage,
  { type: "session.events.set_subscription.request" }
>;
type TimelineFetch = Extract<SessionInboundMessage, { type: "fetch_agent_timeline_request" }>;
type DirectoryRequest = Extract<
  SessionInboundMessage,
  { type: "fetch_agents_request" | "fetch_workspaces_request" }
>;

function hasAttachments(attachments: unknown): boolean {
  if (attachments === undefined || attachments === null) return false;
  return Array.isArray(attachments) ? attachments.length > 0 : true;
}

/**
 * A person's message is plain text that joins the running turn (docs/sharing.md,
 * "What a capability does not cover"). Mirrors `isPlainSteeringMessage` in
 * authorization/agent-grants.ts, which is not exported.
 */
export function isPlainPersonMessage(message: SendAgentMessage): boolean {
  return (
    // An absent behavior means interrupt in the handler, which would discard the
    // owner's or another person's running turn.
    message.activeTurnBehavior === "steer" &&
    // Slash text runs provider commands and skills, some of which write files.
    !message.text.trimStart().startsWith("/") &&
    // Origin and source agent are sender attribution, which is the daemon's to stamp.
    message.origin === undefined &&
    message.sourceAgentId === undefined &&
    message.sourceAgentServerId === undefined &&
    // A session mode can remove approval prompts; a thread's mode stays with the owner.
    message.sessionMode === undefined &&
    // Images and attachments can name files and carry content the text rules do not cover.
    !message.images?.length &&
    !hasAttachments(message.attachments)
  );
}

/**
 * `thread.stop` ends the running turn and nothing else. The rewind fields restore
 * files and drop history, which is thread lifecycle and stays with the owner.
 */
export function isPlainCancel(message: CancelAgent): boolean {
  return message.rewindId === undefined && message.dismissRewindId === undefined;
}

/**
 * A person may subscribe to attention events only, and the outbound rule then delivers
 * each one only for a readable agent. Every other category is installation-wide or
 * concerns approvals. The notifications flag is refused because the daemon picks one
 * client to alert across all sessions: a person's client could take the owner's alert.
 */
export function isAttentionOnlySubscription(message: EventsSubscription): boolean {
  const onlyAttention = message.events.every((event) => event === "agent_attention_required");
  return message.events.length > 0 && onlyAttention && message.notifications !== true;
}

/**
 * A person asks for their whole list and nothing narrower.
 * - No sync cursor: directory sequence numbers count changes across the installation,
 *   so the gaps reveal activity in hidden places.
 * - No page cursor: the answer is one complete page, so a cursor can only be forged.
 * - No filter: labels, project keys, search text and internal or background flags
 *   select on fields a person is not shown, which would let them test those fields.
 */
export function isPlainDirectoryRequest(message: DirectoryRequest): boolean {
  return (
    message.sync === undefined &&
    message.page?.cursor === undefined &&
    message.filter === undefined &&
    message.includeBackground !== true
  );
}

/**
 * `retryHistory` asks the daemon to load the thread's history through its provider
 * again after a failed read. That starts provider work as the Host account, which a
 * person reading a timeline must never cause.
 */
export function isPassiveTimelineFetch(message: TimelineFetch): boolean {
  return message.retryHistory !== true;
}

/** Applies the message-level constraint for the operation; true when it has none. */
export function satisfiesPersonConstraints(message: SessionInboundMessage): boolean {
  switch (message.type) {
    case "fetch_agent_timeline_request":
      return isPassiveTimelineFetch(message);
    case "send_agent_message_request":
      return isPlainPersonMessage(message);
    case "cancel_agent_request":
      return isPlainCancel(message);
    case "session.events.set_subscription.request":
      return isAttentionOnlySubscription(message);
    case "fetch_agents_request":
    case "fetch_workspaces_request":
      return isPlainDirectoryRequest(message);
    default:
      return true;
  }
}

/**
 * How an outbound message reaches a person.
 * - `never`: not delivered. The default.
 * - `reply`: names no place, and is delivered only as the answer to this person's own request.
 * - `readable`: delivered when this person can read every agent and workspace it names.
 * - `directory`: a list or a list change. The guard keeps the entries this person can
 *   read, rebuilds each from named fields, and drops paging and sync counters. A
 *   removal is delivered only for an entry this session was shown.
 * - `projected`: a transport filter cannot make it safe because it describes the
 *   whole daemon. It stays denied until its producer builds a copy for this person.
 */
export type PersonOutboundRule =
  | { delivery: "never" }
  | { delivery: "reply" }
  | {
      delivery: "readable";
      /**
       * True when the payload embeds an agent snapshot or its project placement, which
       * carry Host paths, pending approvals and the owner's project names. The guard
       * projects those fields before delivery; readability alone does not hide them.
       */
      embedsAgentSnapshot: boolean;
    }
  | { delivery: "directory" }
  | { delivery: "projected"; reason: PersonProjectionReason };

/** `server_state`: daemon-wide status such as `server_info`. */
export type PersonProjectionReason = "server_state";

const NEVER: PersonOutboundRule = { delivery: "never" };
const REPLY: PersonOutboundRule = { delivery: "reply" };
const READABLE: PersonOutboundRule = { delivery: "readable", embedsAgentSnapshot: false };
const READABLE_SNAPSHOT: PersonOutboundRule = { delivery: "readable", embedsAgentSnapshot: true };
const DIRECTORY: PersonOutboundRule = { delivery: "directory" };

function projected(reason: PersonProjectionReason): PersonOutboundRule {
  return { delivery: "projected", reason };
}

const OUTBOUND_RULES: Readonly<Record<OutboundOperation, PersonOutboundRule>> = {
  // Answers to the allowed requests and the events of the allowed subscriptions.
  pong: REPLY,
  rpc_error: REPLY,
  "subscription.release.response": REPLY,
  fetch_agent_response: READABLE_SNAPSHOT,
  fetch_agent_timeline_response: READABLE_SNAPSHOT,
  "agent.timeline.search.response": READABLE,
  "agent.timeline.list_prompts.response": READABLE,
  "agent.checklist.get.response": READABLE,
  "agent.timeline.set_subscription.response": READABLE,
  "agent.timeline.replacement": READABLE,
  agent_stream: READABLE,
  "session.events.set_subscription.response": REPLY,
  agent_attention_required: READABLE,
  fetch_agents_response: DIRECTORY,
  fetch_workspaces_response: DIRECTORY,
  agent_update: DIRECTORY,
  workspace_update: DIRECTORY,
  status: projected("server_state"),

  // Everything else, including the answers to held operations: a file answer names
  // a `cwd`, not a workspace, so it cannot be checked until the wire carries a workspace ID.
  "hosts.list.response": NEVER,
  "hosts.changed": NEVER,
  "hosts.add.response": NEVER,
  "hosts.update.response": NEVER,
  "hosts.remove.response": NEVER,
  "hosts.link.open.response": NEVER,
  "hosts.route.open.response": NEVER,
  "hosts.route.frame": NEVER,
  "hosts.route.closed": NEVER,
  "nodes.list.response": NEVER,
  "nodes.pair.create.response": NEVER,
  "nodes.register.response": NEVER,
  "nodes.remove.response": NEVER,
  "nodes.refresh.response": NEVER,
  "nodes.audit.list.response": NEVER,
  "nodes.drain.response": NEVER,
  "nodes.update.response": NEVER,
  "nodes.rename.response": NEVER,
  "browser.host.register.response": NEVER,
  "hub.execution.agent.create.response": NEVER,
  "hub.execution.agent.validate.response": NEVER,
  "hub.execution.control.response": NEVER,
  "hub.execution.agent.update": NEVER,
  "hub.execution.agent.stream": NEVER,
  "browser.automation.execute.request": NEVER,
  "plugin.catalog.get.response": NEVER,
  "plugin.list.response": NEVER,
  "plugin.logs.get.response": NEVER,
  "plugin.directory.install.response": NEVER,
  "plugin.directory.inspect.response": NEVER,
  "plugin.source.install.response": NEVER,
  "plugin.source.resolve.response": NEVER,
  "plugin.source.install_resolved.response": NEVER,
  "plugin.source.status.response": NEVER,
  "plugin.source.update.response": NEVER,
  "plugin.source.update.preview.response": NEVER,
  "plugin.source.update.apply.response": NEVER,
  "plugin.reload.response": NEVER,
  "plugin.enable.response": NEVER,
  "plugin.disable.response": NEVER,
  "plugin.remove.response": NEVER,
  "plugin.rpc.invoke.response": NEVER,
  "plugin.rpc.subscribe.response": NEVER,
  "plugin.rpc.event": NEVER,
  "plugin.rpc.closed": NEVER,
  "agent.timeline.append.response": NEVER,
  "agent.skills.library_read.response": NEVER,
  "agent.skills.library_change.response": NEVER,
  "agent.skills.get_status.response": NEVER,
  "agent.skills.reconcile.response": NEVER,
  "agent.skills.uninstall.response": NEVER,
  "agent.skills.save_selection.response": NEVER,
  "agent.skills.import_legacy_selection.response": NEVER,
  activity_log: NEVER,
  assistant_chunk: NEVER,
  audio_output: NEVER,
  transcription_result: NEVER,
  voice_input_state: NEVER,
  dictation_stream_ack: NEVER,
  dictation_stream_finish_accepted: NEVER,
  dictation_stream_partial: NEVER,
  dictation_stream_final: NEVER,
  dictation_stream_error: NEVER,
  "push.unregister.response": NEVER,
  "push.web.subscribe.response": NEVER,
  "push.web.unsubscribe.response": NEVER,
  artifact: NEVER,
  "workspace.label.list.response": NEVER,
  "workspace.label.update": NEVER,
  "workspace.label.assignment.set.response": NEVER,
  "workspace.label.update.response": NEVER,
  "workspace.label.delete.response": NEVER,
  "workspace.label.delete.inspect.response": NEVER,
  "workspace.archive.inspect.response": NEVER,
  "project.update": NEVER,
  "project.list.response": NEVER,
  "project.suggestions.response": NEVER,
  script_status_update: NEVER,
  workspace_setup_progress: NEVER,
  workspace_setup_status_response: NEVER,
  "workspace.setup.subscribe.response": NEVER,
  "workspace.setup.run.response": NEVER,
  agent_status: NEVER,
  fetch_agent_history_response: NEVER,
  fetch_recent_provider_sessions_response: NEVER,
  "agent.import.find_conversations.response": NEVER,
  "agent.import.host_source.find_conversations.response": NEVER,
  "agent.import.host_source.import_conversations.update": NEVER,
  "agent.import.host_source.import_conversations.response": NEVER,
  "agent.import.import_conversations.update": NEVER,
  "agent.import.import_conversations.response": NEVER,
  "agent.import.cancel_conversations.response": NEVER,
  "project.add.response": NEVER,
  "project.create_directory.response": NEVER,
  open_project_response: NEVER,
  "workspace.github.search_repositories.response": NEVER,
  "project.github.clone.response": NEVER,
  start_workspace_script_response: NEVER,
  "workspace.shared_files.list.response": NEVER,
  "workspace.script.list.response": NEVER,
  "workspace.script.start.response": NEVER,
  "workspace.script.stop.response": NEVER,
  "workspace.script.restart_preview.response": NEVER,
  "agent.owner_command.run.response": NEVER,
  "agent.owner_command.cancel.response": NEVER,
  "agent.delete_check.set.response": NEVER,
  "sidebar.state.back_up.response": NEVER,
  "project.list_archived.response": NEVER,
  "agent.questions.set_postponed.response": NEVER,
  "graph.run.list.response": NEVER,
  "graph.run.get.response": NEVER,
  "graph.run.stop.response": NEVER,
  "graph.run.changed": NEVER,
  "graph.list.response": NEVER,
  "graph.get.response": NEVER,
  "graph.check.response": NEVER,
  "graph.save.response": NEVER,
  "graph.get_statistics.response": NEVER,
  "graph.changed": NEVER,
  "graph.practice.get.response": NEVER,
  "graph.practice.set.response": NEVER,
  "graph.practice.changed": NEVER,
  "worktree.storage.report.response": NEVER,
  "worktree.storage.remove.response": NEVER,
  "agent.attach.response": NEVER,
  "provider.usage.changed": NEVER,
  list_available_editors_response: NEVER,
  open_in_editor_response: NEVER,
  archive_workspace_response: NEVER,
  "agent.provider_subagents.list.response": NEVER,
  "agent.provider_subagents.timeline.get.response": NEVER,
  "agent.provider_subagents.update": NEVER,
  "agent.fork_context.response": NEVER,
  "agent.import.lift_hold.response": NEVER,
  cancel_agent_response: NEVER,
  clear_agent_attention_response: NEVER,
  "workspace.create.response": NEVER,
  "agent.create.response": NEVER,
  "workspace.create.update": NEVER,
  "agent.create.update": NEVER,
  "creation.subscribe.response": NEVER,
  "workspace.clear_attention.response": NEVER,
  "workspace.mark_unread.response": NEVER,
  send_agent_message_response: NEVER,
  set_voice_mode_response: NEVER,
  "dashboard.get_metrics.response": NEVER,
  "dashboard.get_scoped_metrics.response": NEVER,
  "daemon.get_status.response": NEVER,
  "daemon.get_pairing_offer.response": NEVER,
  "access.service_principals.list.response": NEVER,
  "access.service_principals.create.response": NEVER,
  "access.service_principals.revoke.response": NEVER,
  "access.service_principals.set_grants.response": NEVER,
  "sharing.get_overview.response": NEVER,
  "sharing.place_workspace.response": NEVER,
  "sharing.create_space.response": NEVER,
  "sharing.rename_space.response": NEVER,
  "sharing.move_space.response": NEVER,
  "sharing.archive_space.response": NEVER,
  "sharing.create_invite.response": NEVER,
  "sharing.revoke_invite.response": NEVER,
  "sharing.add_grant.response": NEVER,
  "sharing.set_grant_capabilities.response": NEVER,
  "sharing.remove_grant.response": NEVER,
  "sharing.remove_person_grants.response": NEVER,
  "sharing.disable_person.response": NEVER,
  "sharing.enable_person.response": NEVER,
  "sharing.end_sign_ins.response": NEVER,
  "sharing.set_private.response": NEVER,
  "sharing.clear_private.response": NEVER,
  "sharing.preview_move.response": NEVER,
  "sharing.explain_access.response": NEVER,
  "daemon.config.reload.response": NEVER,
  "daemon.config.get_origin_admission.response": NEVER,
  "daemon.config.admit_origin.response": NEVER,
  "hub.management.daemon.connect.response": NEVER,
  "hub.management.daemon.get_status.response": NEVER,
  "hub.management.daemon.disconnect.response": NEVER,
  "hub.management.daemon.permissions.update.response": NEVER,
  "diagnostics.response": NEVER,
  "sidebar.state.read.response": NEVER,
  "sidebar.state.change.response": NEVER,
  "sidebar.state.changed": NEVER,
  get_daemon_config_response: NEVER,
  set_daemon_config_response: NEVER,
  read_project_config_response: NEVER,
  write_project_config_response: NEVER,
  set_agent_mode_response: NEVER,
  set_agent_model_response: NEVER,
  set_agent_thinking_response: NEVER,
  "agent.queue.attachment.get.response": NEVER,
  "agent.queue.read.response": NEVER,
  "agent.queue.mutate.response": NEVER,
  "agent.queue.subscribe.response": NEVER,
  "agent.queue.changed": NEVER,
  "agent.checklist.mutate.response": NEVER,
  "agent.questions.answer.response": NEVER,
  "agent.questions.withdraw.response": NEVER,
  "previews.list.response": NEVER,
  "previews.action.response": NEVER,
  "previews.changed": NEVER,
  "agent.goal.get.response": NEVER,
  "agent.goal.set.response": NEVER,
  "agent.goal.clear.response": NEVER,
  "agent.context.get_breakdown.response": NEVER,
  "heavy_jobs.get_status.response": NEVER,
  "agent.usage_limit.set_resume.response": NEVER,
  "installation.bootstrap.list_requests.response": NEVER,
  "installation.bootstrap_recovery.list_requests.response": NEVER,
  "installation.claimed_recovery.list_requests.response": NEVER,
  "installation.bootstrap.prepare.response": NEVER,
  "installation.bootstrap_recovery.prepare.response": NEVER,
  "installation.claimed_recovery.prepare.response": NEVER,
  "installation.bootstrap.decide.response": NEVER,
  "installation.bootstrap.reconcile_automatic.response": NEVER,
  "installation.bootstrap_recovery.decide.response": NEVER,
  "installation.claimed_recovery.decide.response": NEVER,
  set_agent_feature_response: NEVER,
  "agent.config.apply.response": NEVER,
  "agent.profile.switch.response": NEVER,
  "agent.profile.apply_updates.response": NEVER,
  "agent.detach.response": NEVER,
  "agent.native_session.continue_in_copy.response": NEVER,
  "agent.move.response": NEVER,
  "agent.history_lookup.disable.response": NEVER,
  "agent.rewind.response": NEVER,
  update_agent_response: NEVER,
  "project.rename.response": NEVER,
  "project.icon.set.response": NEVER,
  "project.color.set.response": NEVER,
  "project.remove.response": NEVER,
  "workspace.title.suggest.response": NEVER,
  "workspace.match.suggest.response": NEVER,
  "agent.title.suggest.response": NEVER,
  "workspace.title.set.response": NEVER,
  "workspace.project.set.response": NEVER,
  "project.sync.list.response": NEVER,
  "project.sync.apply.response": NEVER,
  "workspace.pin.set.response": NEVER,
  "workspace.lifecycle.set.response": NEVER,
  "system.source.setup.response": NEVER,
  "workspace.recovery.inspect.response": NEVER,
  "workspace.recovery.restore.response": NEVER,
  wait_for_finish_response: NEVER,
  agent_permission_request: NEVER,
  agent_permission_resolved: NEVER,
  agent_deleted: NEVER,
  agent_archived: NEVER,
  close_items_response: NEVER,
  checkout_status_response: NEVER,
  checkout_status_update: NEVER,
  "checkout.diff.get.response": NEVER,
  subscribe_checkout_diff_response: NEVER,
  checkout_diff_update: NEVER,
  checkout_commit_response: NEVER,
  checkout_merge_response: NEVER,
  checkout_merge_from_base_response: NEVER,
  checkout_pull_response: NEVER,
  checkout_push_response: NEVER,
  "checkout.refresh.response": NEVER,
  "checkout.discard_changes.response": NEVER,
  checkout_pr_create_response: NEVER,
  checkout_pr_merge_response: NEVER,
  "checkout.forge.set_auto_merge.response": NEVER,
  "checkout.github.set_auto_merge.response": NEVER,
  "checkout.commits.list.response": NEVER,
  "checkout.commits.file_diff.response": NEVER,
  "checkout.forge.get_check_details.response": NEVER,
  "checkout.github.get_check_details.response": NEVER,
  checkout_pr_status_response: NEVER,
  pull_request_timeline_response: NEVER,
  checkout_switch_branch_response: NEVER,
  "checkout.rename_branch.response": NEVER,
  stash_save_response: NEVER,
  stash_pop_response: NEVER,
  stash_list_response: NEVER,
  validate_branch_response: NEVER,
  branch_suggestions_response: NEVER,
  "forge.search.response": NEVER,
  github_search_response: NEVER,
  directory_suggestions_response: NEVER,
  "project.directory.browse.response": NEVER,
  paseo_worktree_list_response: NEVER,
  paseo_worktree_archive_response: NEVER,
  create_paseo_worktree_response: NEVER,
  file_explorer_response: NEVER,
  "fs.file.subscribe.response": NEVER,
  "fs.file.unsubscribe.response": NEVER,
  "fs.file.write.response": NEVER,
  "fs.entry.create.response": NEVER,
  "fs.entry.rename.response": NEVER,
  "fs.entry.duplicate.response": NEVER,
  "fs.entry.delete.response": NEVER,
  "fs.file.update": NEVER,
  project_icon_response: NEVER,
  "project.icon.get.response": NEVER,
  file_download_token_response: NEVER,
  "file.upload.response": NEVER,
  list_provider_models_response: NEVER,
  list_provider_modes_response: NEVER,
  list_provider_features_response: NEVER,
  list_available_providers_response: NEVER,
  get_providers_snapshot_response: NEVER,
  providers_snapshot_update: NEVER,
  refresh_providers_snapshot_response: NEVER,
  provider_diagnostic_response: NEVER,
  "provider.usage.list.response": NEVER,
  "provider.quota.get_observation.response": NEVER,
  "provider.codex.create_account.response": NEVER,
  "provider.claude.create_account.response": NEVER,
  "provider.gateway.create_account.response": NEVER,
  "provider.account.create.response": NEVER,
  "provider.claude.upgrade_account.response": NEVER,
  "provider.connection.preview_remove.response": NEVER,
  "provider.connection.remove.response": NEVER,
  "provider.login.read.response": NEVER,
  "provider.login.start.response": NEVER,
  "provider.login.cancel.response": NEVER,
  "provider.login.submit_code.response": NEVER,
  "provider.reset.read.response": NEVER,
  "provider.reset.prepare.response": NEVER,
  "provider.reset.confirm.response": NEVER,
  "usage.account_order.status.response": NEVER,
  "provider.gateway.test.response": NEVER,
  "usage.list_reports.update": NEVER,
  "usage.list_reports.response": NEVER,
  list_commands_response: NEVER,
  list_terminals_response: NEVER,
  terminals_changed: NEVER,
  create_terminal_response: NEVER,
  "terminal.rename.response": NEVER,
  subscribe_terminal_response: NEVER,
  kill_terminal_response: NEVER,
  capture_terminal_response: NEVER,
  terminal_stream_exit: NEVER,
  terminal_attention_required: NEVER,
  "chat/create/response": NEVER,
  "chat/list/response": NEVER,
  "chat/inspect/response": NEVER,
  "chat/delete/response": NEVER,
  "chat/post/response": NEVER,
  "chat/read/response": NEVER,
  "chat/wait/response": NEVER,
  "schedule/create/response": NEVER,
  "schedule/list/response": NEVER,
  "speech.local_models.list.response": NEVER,
  "speech.local_models.download.response": NEVER,
  "speech.local_models.delete.response": NEVER,
  "schedule/inspect/response": NEVER,
  "schedule/logs/response": NEVER,
  "schedule/pause/response": NEVER,
  "schedule/resume/response": NEVER,
  "schedule/delete/response": NEVER,
  "schedule/run-once/response": NEVER,
  "schedule/update/response": NEVER,
  "schedule.changed": NEVER,
  "loop/run/response": NEVER,
  "loop/list/response": NEVER,
  "loop/inspect/response": NEVER,
  "loop/logs/response": NEVER,
  "loop/stop/response": NEVER,
  "daemon.update.progress": NEVER,
  "daemon.update.response": NEVER,
};

/** The rule for an outbound type; a type the table does not hold is never delivered. */
export function personOutboundRule(operation: string): PersonOutboundRule {
  if (!Object.hasOwn(OUTBOUND_RULES, operation)) return NEVER;
  return OUTBOUND_RULES[operation as OutboundOperation];
}

/** The places an outbound message names. Each one must be readable before delivery. */
export interface PersonOutboundTargets {
  agentIds: string[];
  workspaceIds: string[];
}

function agents(...agentIds: string[]): PersonOutboundTargets {
  return { agentIds, workspaceIds: [] };
}

function readableTargets(message: SessionOutboundMessage): PersonOutboundTargets | null {
  switch (message.type) {
    case "fetch_agent_response":
      // A null agent names nothing: the guard already refused unreadable and unknown IDs.
      return message.payload.agent ? agents(message.payload.agent.id) : agents();
    case "fetch_agent_timeline_response":
    case "agent.timeline.search.response":
    case "agent.timeline.list_prompts.response":
    case "agent.checklist.get.response":
    case "agent.timeline.replacement":
    case "agent_stream":
    case "agent_attention_required":
      return agents(message.payload.agentId);
    case "agent.timeline.set_subscription.response":
      return agents(...message.payload.agentIds);
    default:
      return null;
  }
}

/**
 * The places a person must be able to read before this message is delivered; null
 * when it is never delivered to a person, and for a `directory` message, whose entries
 * the guard checks one by one. A `reply` names no place, so its lists are empty and
 * the guard delivers it only to the session whose request it answers.
 */
export function personOutboundTargets(
  message: SessionOutboundMessage,
): PersonOutboundTargets | null {
  const rule = personOutboundRule(message.type);
  if (rule.delivery === "reply") return agents();
  if (rule.delivery === "readable") return readableTargets(message);
  return null;
}
