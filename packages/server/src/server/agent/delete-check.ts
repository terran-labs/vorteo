import type { AgentSessionConfig, DeleteCheckOff } from "./agent-sdk-types.js";

/**
 * "Bypass, no delete check": the owner's mark that lets one thread in Claude's Bypass mode run
 * every command without asking, deletes included. It is a mark and not a mode, so whatever copies a
 * thread's mode copies ordinary Bypass.
 *
 * Only AgentManager.setDeleteCheck writes it, and only the session handler that has checked for the
 * owner's own app calls that. The mark names its thread: a copy of the configuration in another
 * thread, a worker or a schedule has no effect.
 */
export const DELETE_CHECK_MODE = "bypassPermissions";

export class DeleteCheckError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DeleteCheckError";
  }
}

type Marked = Pick<AgentSessionConfig, "deleteCheckOff"> | null | undefined;

/** The mark, when it belongs to this thread and the thread is in the mode it needs. */
export function activeDeleteCheckOff(
  config: Marked,
  thread: { id: string | undefined; modeId: string | null | undefined },
): DeleteCheckOff | null {
  const mark = config?.deleteCheckOff;
  if (!mark || !thread.id || mark.threadId !== thread.id) return null;
  return thread.modeId === DELETE_CHECK_MODE ? mark : null;
}

/**
 * The mark after a switch: kept when the thread only moves to another account of the same Claude
 * family, on its own or by request. Another saved profile, provider or mode ends it. Whatever the
 * target configuration itself says about the mark is ignored.
 */
export function carryDeleteCheckOff(
  from: AgentSessionConfig,
  to: AgentSessionConfig,
  { sameClaudeFamily }: { sameClaudeFamily: boolean },
): DeleteCheckOff | undefined {
  const sameProfile = from.profileLaunch?.profile.id === to.profileLaunch?.profile.id;
  return sameClaudeFamily && sameProfile && to.modeId === DELETE_CHECK_MODE
    ? from.deleteCheckOff
    : undefined;
}

/** Said in the conversation when the check comes back on without the owner's own click. */
export const DELETE_CHECK_BACK_ON =
  "The delete check is on again, because this thread's mode, profile or provider changed. Commands that may delete ask you first.";
