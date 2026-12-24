import { useSessionStore } from "@/stores/session-store";
import { confirmDialog, type ConfirmDialogInput } from "@/utils/confirm-dialog";
import { ownerWaitUnderThreads } from "./owner-wait";

/** The sentence an archive confirmation adds when questions would leave the list unanswered. */
export function waitingQuestionsWarning(count: number): string | null {
  if (count <= 0) return null;
  return count === 1
    ? "1 question is still waiting for your answer here. Archiving removes it from your Questions list unanswered."
    : `${count} questions are still waiting for your answer here. Archiving removes them from your Questions list unanswered.`;
}

/** What waits for the owner on these threads of one host, read from what the app has loaded. */
export function waitingQuestionsUnder(serverId: string, threadIds: readonly string[]): number {
  const session = useSessionStore.getState().sessions[serverId];
  if (!session?.agents || threadIds.length === 0) return 0;
  return ownerWaitUnderThreads({
    agents: session.agents.values(),
    threadIds,
    questionsSupported: session.serverInfo?.features?.agentQuestions === true,
    approvalsSupported: session.serverInfo?.features?.agentCreatedBy === true,
  });
}

/** Adds the warning to a confirmation an archive already asks; unchanged when nothing waits. */
export function withWaitingQuestionsWarning(
  dialog: ConfirmDialogInput,
  count: number,
): ConfirmDialogInput {
  const warning = waitingQuestionsWarning(count);
  if (!warning) return dialog;
  return { ...dialog, message: dialog.message ? `${dialog.message}\n\n${warning}` : warning };
}

/**
 * For an archive that asks nothing by itself: asks once when questions wait on these threads or
 * beneath them, and resolves true when the archive may go ahead. Nothing waiting asks nothing.
 */
export async function confirmArchiveOverWaitingQuestions(
  serverId: string,
  threadIds: readonly string[],
  confirm: (input: ConfirmDialogInput) => Promise<boolean> = confirmDialog,
): Promise<boolean> {
  const warning = waitingQuestionsWarning(waitingQuestionsUnder(serverId, threadIds));
  if (!warning) return true;
  return confirm({
    title: "Archive with questions waiting?",
    message: warning,
    confirmLabel: "Archive",
    cancelLabel: "Cancel",
    destructive: true,
  });
}
