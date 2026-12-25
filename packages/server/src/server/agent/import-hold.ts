import type {
  AgentPermissionResponse,
  AgentSessionConfig,
  ImportHold,
  ImportHoldRefusal,
} from "./agent-sdk-types.js";

/**
 * The trust hold on a thread brought in from a folder outside Vorteo's own accounts. Earlier messages in such a thread, and instructions its program recorded, were not written
 * in Vorteo, so until the owner lifts the hold the thread stays in the asking mode it was brought
 * in with and takes permission answers only from the owner's own connection, without rule changes.
 */
export class ImportHoldError extends Error {
  readonly code = "import_held";

  constructor(message: string) {
    super(message);
    this.name = "ImportHoldError";
  }
}

/** Refuses any mode but the one the hold keeps. */
export function assertImportHoldMode(
  config: Pick<AgentSessionConfig, "importHold">,
  modeId: string,
) {
  const hold = config.importHold;
  if (hold && modeId !== hold.modeId) {
    throw new ImportHoldError(
      "This thread was brought in from outside Vorteo and keeps asking before it acts until you lift that.",
    );
  }
}

/**
 * A permission answer a held thread accepts: only the owner's, and never one that changes the
 * account's or the project's permission rules.
 */
export function heldPermissionAnswer(
  config: Pick<AgentSessionConfig, "importHold">,
  response: AgentPermissionResponse,
  answeredBy: { ownerAdmitted: boolean },
): AgentPermissionResponse {
  if (!config.importHold) return response;
  if (!answeredBy.ownerAdmitted) {
    throw new ImportHoldError(
      "Only you can answer this thread's permission requests until you lift the hold on it.",
    );
  }
  if (response.behavior !== "allow" || !response.updatedPermissions) return response;
  const { updatedPermissions: _ignored, ...withoutRuleChanges } = response;
  return withoutRuleChanges;
}

/** Whether files may be rewound: never in a thread brought in from a folder, held or not. */
export function importedFromFolder(
  config: Pick<AgentSessionConfig, "importHold" | "importHoldLifted">,
): boolean {
  return Boolean(config.importHold || config.importHoldLifted);
}

/** A switch keeps the hold, and its asking mode, whatever the target profile says. */
export function carryImportHold(
  target: AgentSessionConfig,
  source: Pick<AgentSessionConfig, "importHold" | "importHoldLifted">,
): AgentSessionConfig {
  return {
    ...target,
    ...(source.importHold
      ? { importHold: source.importHold, modeId: source.importHold.modeId }
      : {}),
    ...(source.importHoldLifted ? { importHoldLifted: source.importHoldLifted } : {}),
  };
}

/**
 * How each session request that can name a thread treats a held one.
 * Refuse by default: a request that names a thread and is in no list is treated as `owner`, and a
 * session test fails on any such request so it gets a decision.
 * - `read`: reads it; open to every caller (owner decision, 17 Dec 2026).
 * - `any`: manages it without making it act or changing its conversation; every caller.
 * - `owner`: makes it act, changes how it runs or what it holds; only the owner's own app, in the
 *   owner context for that thread.
 * - `refused`: copies its unchecked text into a thread the hold does not cover; nobody, while held.
 */
export const HELD_REQUEST_CLASSES = {
  read: new Set([
    "fetch_agent_request",
    "fetch_agent_timeline_request",
    "wait_for_finish_request",
    "usage.list_reports.request",
    "list_commands_request",
    "agent.timeline.search.request",
    "agent.timeline.list_prompts.request",
    "agent.timeline.set_subscription.request",
    "agent.provider_subagents.list.request",
    "agent.provider_subagents.timeline.get.request",
    "agent.checklist.get.request",
    "agent.context.get_breakdown.request",
    "agent.goal.get.request",
    "agent.queue.read.request",
    "agent.queue.subscribe.request",
    "agent.queue.attachment.get.request",
    "previews.list.request",
    "schedule/inspect",
    "schedule/logs",
    "chat/read",
    "client_heartbeat",
  ]),
  any: new Set([
    "archive_agent_request",
    "delete_agent_request",
    "cancel_agent_request",
    "close_items_request",
    "clear_agent_attention",
    "refresh_agent_request",
    "agent.detach.request",
    "agent.attach.request",
    "agent.move.request",
    "agent.checklist.mutate.request",
    "agent.history_lookup.disable.request",
    "agent.questions.withdraw.request",
    "agent.questions.set_postponed.request",
    "previews.action.request",
    "create_terminal_request",
    "schedule/delete",
    "schedule/pause",
    "chat/post",
    "plugin.source.update.preview.request",
    // Each checks the owner itself, or names a calling agent or a new thread, not a held one.
    "agent.import.lift_hold.request",
    // The manager judges each target, including a bulk request selected by profile.
    "agent.profile.apply_updates.request",
    "create_agent_request",
    "agent.create.request",
    "workspace.create.request",
  ]),
  owner: new Set([
    "send_agent_message_request",
    "agent.queue.mutate.request",
    "agent.goal.set.request",
    "agent.goal.clear.request",
    "agent.questions.answer.request",
    "agent_permission_response",
    "schedule/create",
    "schedule/update",
    "schedule/run-once",
    "schedule/resume",
    "agent.usage_limit.set_resume.request",
    "agent.owner_command.run.request",
    "agent.owner_command.cancel.request",
    // Moving a held thread to another account would send the owner's next message elsewhere.
    "agent.profile.switch.request",
    // Neither starts a turn, but each changes the held conversation, so only the owner may.
    "agent.rewind.request",
    "agent.native_session.continue_in_copy.request",
    "agent.timeline.append.request",
    // Settings that change how it runs.
    "update_agent_request",
    "agent.config.apply.request",
    "set_agent_mode_request",
    "agent.delete_check.set.request",
    "set_agent_model_request",
    "set_agent_thinking_request",
    "set_agent_feature_request",
    "set_voice_mode",
    // Naming sends its first message to a model, possibly on another account.
    "agent.title.suggest.request",
  ]),
  refused: new Set(["agent.fork_context.request"]),
} satisfies Record<string, ReadonlySet<string>>;

export type HeldRequestClass = keyof typeof HELD_REQUEST_CLASSES;

const HELD_REQUEST_CLASS_NAMES: readonly HeldRequestClass[] = ["read", "any", "owner", "refused"];

/** The class of a request type; `owner` when it is in no list (refuse by default). */
export function heldRequestClassOf(type: string): HeldRequestClass {
  return HELD_REQUEST_CLASS_NAMES.find((name) => HELD_REQUEST_CLASSES[name].has(type)) ?? "owner";
}

/** Whether a request type has a decision in one of the lists. */
export function isListedHeldRequest(type: string): boolean {
  return Object.values(HELD_REQUEST_CLASSES).some((types) => types.has(type));
}

/** A held thread lists at most this many senders; refusals from any further sender are summed. */
export const HELD_REFUSAL_SENDERS = 20;

export const HELD_MESSAGE_REFUSAL =
  "That thread was brought in from outside Vorteo and is held; until the owner lifts the hold, only the owner's own app can send it messages.";

/**
 * Counts one refused message on the hold, per sender id. Only who sent it and how many are kept:
 * the message itself is never passed in.
 */
export function withHeldRefusal(
  hold: ImportHold,
  sender: Omit<ImportHoldRefusal, "count">,
): ImportHold {
  const refused = hold.refused ?? [];
  const index = refused.findIndex((entry) => entry.kind === sender.kind && entry.id === sender.id);
  if (index >= 0) {
    return {
      ...hold,
      refused: refused.map((entry, i) =>
        i === index ? { ...entry, from: sender.from, count: entry.count + 1 } : entry,
      ),
    };
  }
  if (refused.length < HELD_REFUSAL_SENDERS) {
    return { ...hold, refused: [...refused, { ...sender, count: 1 }] };
  }
  return { ...hold, refusedOthers: (hold.refusedOthers ?? 0) + 1 };
}
