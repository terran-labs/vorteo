import type { AgentQuestion } from "@getpaseo/protocol/agent-questions";
import {
  InstallationRequestFailed,
  InstallationRouteUnavailable,
  OwnerAccessExpired,
} from "@/execution-installation/client";
import { giveAnswer } from "@/open-questions/give-answer";
import { heldAnswerKey, setHeldAnswer, useHeldAnswerStore } from "@/open-questions/held-answers";
import {
  FACTORY_ANSWER_PATH,
  FactoryAnswerRefused,
  StaleFactoryOwnerAnswer,
  submitFactoryOwnerAnswer,
  type FactoryEscalation,
  type FactoryOwnerAnswer,
  type FactoryOwnerStatus,
  type RequestOwner,
} from "./owner-answer";

/** Factory questions are listed per project, not on a thread; the rules for answers are shared. */
export interface FactoryAnswerTarget {
  serverId: string;
  projectId: string;
  /** The list as last read; undefined while it cannot be trusted. */
  current: () => FactoryOwnerStatus | undefined;
  /** Reads the list again, and rejects when that fails. */
  reload: () => Promise<FactoryOwnerStatus>;
  request: RequestOwner;
  onFailed: (error: unknown) => void;
}

/** A Factory question in the shape the shared answer views read. */
export function factoryQuestion(projectId: string, escalation: FactoryEscalation): AgentQuestion {
  return {
    id: escalation.id,
    question: escalation.question,
    why: escalation.why ?? "",
    recommendedDefault: "",
    // Tells one asking from the next: the binding covers when the question was raised.
    askedAt: escalation.answerBinding ?? "",
    askedBy: projectId,
    status: "open",
  };
}

/** Anything else, such as a dropped request or an unreadable reply, can follow a saved answer. */
function provesRefusal(error: unknown): boolean {
  if (error instanceof InstallationRequestFailed) return error.status < 500;
  return (
    error instanceof FactoryAnswerRefused ||
    error instanceof OwnerAccessExpired ||
    error instanceof InstallationRouteUnavailable
  );
}

export async function giveFactoryAnswer(
  target: FactoryAnswerTarget,
  answer: FactoryOwnerAnswer,
): Promise<void> {
  const { serverId, projectId } = target;
  const questionsIn = (status: FactoryOwnerStatus | undefined) =>
    status?.escalations.map((entry) => factoryQuestion(projectId, entry)) ?? [];
  await giveAnswer(
    {
      serverId,
      agentId: projectId,
      find: (id) => questionsIn(target.current()).find((question) => question.id === id),
      // The panel leaves out every question with an answer held, so nothing else needs to change.
      show: () => {},
      refresh: async () => ({ questions: questionsIn(await target.reload()) }),
      refused: provesRefusal,
      onFailed: target.onFailed,
    },
    answer.escalationId,
    { questionId: answer.escalationId, answer: answer.decision, source: "edited" },
    async (_question, leaving) => {
      const latest = target.current();
      if (!latest) throw new StaleFactoryOwnerAnswer();
      await submitFactoryOwnerAnswer(latest, answer, (path, password, body) => {
        if (path === FACTORY_ANSWER_PATH) leaving();
        return target.request(path, password, body);
      });
      return undefined;
    },
  );
}

/** Lets go of saved answers once the list shows their question is closed, or asked anew. */
export function releaseFactoryAnswers(serverId: string, status: FactoryOwnerStatus): void {
  const { projectId, escalations } = status;
  const listed = new Set(
    escalations.map(({ id, answerBinding }) => `${id}|${answerBinding ?? ""}`),
  );
  for (const entry of useHeldAnswerStore.getState().held.values()) {
    const { questionId, open, state } = entry;
    if (entry.serverId !== serverId || entry.agentId !== projectId || state !== "saved") continue;
    if (!listed.has(`${questionId}|${open.askedAt}`)) {
      setHeldAnswer(heldAnswerKey(serverId, projectId, questionId), null);
    }
  }
}
