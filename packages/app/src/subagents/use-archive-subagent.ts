import type { AgentAddress } from "@getpaseo/protocol/addresses";
import { useCallback } from "react";
import { useToast } from "@/contexts/toast-context";
import { useArchiveAgent } from "@/hooks/use-archive-agent";
import {
  waitingQuestionsUnder,
  withWaitingQuestionsWarning,
} from "@/open-questions/archive-questions";
import { useSessionStore } from "@/stores/session-store";
import { confirmDialog } from "@/utils/confirm-dialog";
import { toErrorMessage } from "@/utils/error-messages";
import { requestArchiveSubagent, type ResolveArchiveSubagentDialogInput } from "./archive-subagent";

export { resolveArchiveSubagentDialog, requestArchiveSubagent } from "./archive-subagent";
export type {
  ArchiveSubagentDeps,
  RequestArchiveSubagentInput,
  ResolveArchiveSubagentDialogInput,
} from "./archive-subagent";

export function useArchiveSubagent(): (address: AgentAddress) => void {
  const { archiveAgent } = useArchiveAgent();
  const toast = useToast();

  return useCallback(
    ({ serverId, agentId: subagentId }: AgentAddress) => {
      void requestArchiveSubagent(
        { serverId, subagentId },
        {
          getSubagent: (id): ResolveArchiveSubagentDialogInput | undefined =>
            useSessionStore.getState().sessions[serverId]?.agents?.get(id),
          // One dialog: its own message, plus what waits on the thread and beneath it.
          confirm: (dialog) =>
            confirmDialog(
              withWaitingQuestionsWarning(dialog, waitingQuestionsUnder(serverId, [subagentId])),
            ),
          archiveAgent,
          reportError: (error) => {
            toast.error(toErrorMessage(error));
          },
        },
      );
    },
    [archiveAgent, toast],
  );
}
