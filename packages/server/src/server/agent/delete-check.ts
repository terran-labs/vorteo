import type { AgentSessionConfig, DeleteCheckOff } from "./agent-sdk-types.js";

/**
 * "Bypass, no delete check": the owner's mark that lets one thread in Claude's Bypass mode run
 * every command without asking, deletes included. It is a mark and not a mode, so whatever copies a
 * thread's mode copies ordinary Bypass.
 *
 * Only AgentManager.setDeleteCheck writes it, and only the session handler that has checked for the
 * owner's own app calls that. The mark names its thread: a copy of the configuration in another
 * thread, a worker or a schedule has no effect.
 *
 * The thread's record is the only place it lives. A provider session never reads it from its launch
 * configuration: the manager tells it with setDeleteCheckOff once the thread is registered, and a
 * session host forgets it whenever a daemon attaches. So a session cannot keep a mark that the
 * thread no longer has.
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
  if (!mark || mark.ended || !thread.id || mark.threadId !== thread.id) return null;
  return thread.modeId === DELETE_CHECK_MODE ? mark : null;
}

/**
 * Ends the mark in the stored configuration of a thread that is not loaded, when its mode is no
 * longer Bypass. It stays as an ended one, so a later return to Bypass cannot revive it and the
 * conversation says that the check is on again when the thread next opens.
 */
export function endStoredDeleteCheckOff(
  config: Pick<AgentSessionConfig, "deleteCheckOff">,
  change: { modeChanged?: boolean; modeId?: string | null } | null | undefined,
): void {
  if (config.deleteCheckOff && change?.modeChanged && change.modeId !== DELETE_CHECK_MODE)
    config.deleteCheckOff = { ...config.deleteCheckOff, ended: true };
}

/**
 * The mark after a switch: kept when the thread only moves to another account of the same Claude
 * family, on its own or by request. A move by request leaves the saved profile, which gives no new
 * rights. Another saved profile, provider or mode ends it. Whatever the target configuration itself
 * says about the mark is ignored.
 */
export function carryDeleteCheckOff(
  from: AgentSessionConfig,
  to: AgentSessionConfig,
  { sameClaudeFamily }: { sameClaudeFamily: boolean },
): DeleteCheckOff | undefined {
  const profileId = to.profileLaunch?.profile.id;
  const newProfile = profileId !== undefined && profileId !== from.profileLaunch?.profile.id;
  return sameClaudeFamily &&
    !newProfile &&
    to.modeId === DELETE_CHECK_MODE &&
    !from.deleteCheckOff?.ended
    ? from.deleteCheckOff
    : undefined;
}

/** The thread had a mark, ended or not, and the configuration it switches to has none. */
export function losesDeleteCheckOff(from: Marked, to: Marked): boolean {
  return Boolean(from?.deleteCheckOff) && !to?.deleteCheckOff;
}

/** Said in the conversation when the check comes back on without the owner's own click. */
export const DELETE_CHECK_BACK_ON =
  "The delete check is on again, because this thread's mode, profile or provider changed. Commands that may delete ask you first.";
