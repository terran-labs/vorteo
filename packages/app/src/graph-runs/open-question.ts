import { openConversationTarget } from "@/open-questions/conversation-target";
import { useSessionStore } from "@/stores/session-store";
import { navigateToAgent } from "@/utils/navigate-to-agent";

/** Opens a question of a run where it is asked: in the thread that started the run. */
export function openRunQuestion(input: {
  serverId: string;
  agentId: string;
  questionId: string | undefined;
}): void {
  const { serverId, agentId, questionId } = input;
  const thread = useSessionStore.getState().sessions[serverId]?.agents.get(agentId);
  const question = thread?.questions?.find(({ id }) => id === questionId);
  if (!question) {
    // The question is on its way, or this app has not loaded it: its thread shows it either way.
    navigateToAgent({ serverId, agentId });
    return;
  }
  openConversationTarget(
    {
      serverId,
      agentId,
      kind: "question",
      id: question.id,
      seq: question.askedSeq ?? null,
      epoch: question.askedEpoch ?? null,
    },
    navigateToAgent,
  );
}
