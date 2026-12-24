import { i18n } from "@/i18n/i18next";
import { useSessionStore } from "@/stores/session-store";
import { confirmDialog, type ConfirmDialogInput } from "@/utils/confirm-dialog";
import { ownerWaitUnderThreads } from "./owner-wait";

/** The sentence an archive confirmation adds when questions would leave the list unanswered. */
export function waitingQuestionsWarning(count: number): string | null {
  if (count <= 0) return null;
  return i18n.t("sidebar.threadFamily.archiveWaiting", { count });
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

/** The same count for threads that may sit on different hosts. */
export function waitingQuestionsUnderAddresses(
  addresses: readonly { serverId: string; agentId: string }[],
): number {
  const byHost = new Map<string, string[]>();
  for (const { serverId, agentId } of addresses) {
    byHost.set(serverId, [...(byHost.get(serverId) ?? []), agentId]);
  }
  let total = 0;
  for (const [serverId, ids] of byHost) total += waitingQuestionsUnder(serverId, ids);
  return total;
}

/** The same count for every thread filed in these workspaces, which an archive takes with them. */
export function waitingQuestionsInWorkspaces(
  workspaces: readonly { serverId: string; workspaceId: string }[],
): number {
  const addresses: { serverId: string; agentId: string }[] = [];
  for (const { serverId, workspaceId } of workspaces) {
    for (const agent of useSessionStore.getState().sessions[serverId]?.agents?.values() ?? []) {
      if (agent.workspaceId === workspaceId && !agent.archivedAt) {
        addresses.push({ serverId, agentId: agent.id });
      }
    }
  }
  return waitingQuestionsUnderAddresses(addresses);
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
    title: i18n.t("sidebar.threadFamily.archiveWaitingTitle"),
    message: warning,
    confirmLabel: i18n.t("workspace.tabs.confirmations.archive"),
    cancelLabel: i18n.t("workspace.tabs.confirmations.cancel"),
    destructive: true,
  });
}
