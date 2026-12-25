import { z } from "zod";
import type { FactoryInvoke } from "./queue";

const ownerReadiness = z.object({
  readiness: z
    .object({ ownerActions: z.boolean(), ownerAnswerRevision: z.boolean().optional() })
    .optional(),
});

const escalation = z.object({
  id: z.string().min(1),
  question: z.string(),
  why: z.string().optional(),
  options: z.array(z.string().min(1)).optional(),
  answerBinding: z
    .string()
    .regex(/^[0-9a-f]{64}$/)
    .optional(),
});

const ownerStatus = z.object({
  projectId: z.string(),
  revision: z.number().int().nonnegative(),
  escalations: z.array(escalation),
});

const ownerResult = z.object({
  output: z.union([
    z.object({ applied: z.literal(true) }),
    z.object({ refused: z.string(), code: z.string().optional() }),
  ]),
});

const ownerSession = z.object({
  authenticated: z.boolean(),
  factoryLeanAnswerBinding: z.literal(true).optional(),
});

export type FactoryOwnerStatus = z.infer<typeof ownerStatus> & { revisionBound: boolean };
export type FactoryEscalation = z.infer<typeof escalation>;

export async function loadFactoryOwnerStatus(invoke: FactoryInvoke, projectId: string) {
  const status = ownerStatus.parse(await invoke("factory.lean.status", { projectId }));
  if (status.projectId !== projectId) throw new Error("Factory returned a different project.");
  if (!status.escalations.length) return { ...status, revisionBound: false };
  const { readiness } = ownerReadiness.parse(await invoke("factory.lean.view", { projectId }));
  return {
    ...status,
    revisionBound: readiness?.ownerActions === true && readiness.ownerAnswerRevision === true,
  };
}

export interface FactoryOwnerAnswer {
  projectId: string;
  escalationId: string;
  expectedRevision: number;
  expectedAnswerBinding?: string;
  decision: string;
}

export type RequestOwner = (path: string, password: string, body: unknown) => Promise<unknown>;

/** The Factory said no, so the answer was not saved. */
export class FactoryAnswerRefused extends Error {}

export class StaleFactoryOwnerAnswer extends FactoryAnswerRefused {
  constructor() {
    super("This Factory question changed. Review it before answering again.");
  }
}

/** The request that carries the answer; any before it only check the session. */
export const FACTORY_ANSWER_PATH = "factory/lean";

export async function submitFactoryOwnerAnswer(
  status: FactoryOwnerStatus,
  answer: FactoryOwnerAnswer,
  requestOwner: RequestOwner,
) {
  if (!status.revisionBound) throw new Error("Verified Factory answers are unavailable.");
  const question = status.escalations.find((entry) => entry.id === answer.escalationId);
  const { expectedAnswerBinding, ...legacyInput } = answer;
  if (answer.projectId !== status.projectId || !question) throw new StaleFactoryOwnerAnswer();
  if (
    expectedAnswerBinding === undefined
      ? answer.expectedRevision !== status.revision
      : expectedAnswerBinding !== question.answerBinding
  )
    throw new StaleFactoryOwnerAnswer();
  if (
    !answer.decision.trim() ||
    (question.options?.length && !question.options.includes(answer.decision))
  )
    throw new Error("Choose or enter a valid Factory answer.");
  let input: FactoryOwnerAnswer = legacyInput;
  if (expectedAnswerBinding !== undefined) {
    // A newer Host can sit behind an older coordinator that strictly parses the action.
    const session = ownerSession.parse(
      await requestOwner("session", "", { factoryLeanAnswerBinding: true }),
    );
    if (!session.authenticated) throw new Error("Unlock the installation owner session first.");
    input = {
      ...legacyInput,
      expectedRevision: status.revision,
      ...(session.factoryLeanAnswerBinding && { expectedAnswerBinding }),
    };
  }
  const { output } = ownerResult.parse(
    await requestOwner(FACTORY_ANSWER_PATH, "", { method: "factory.lean.answer", input }),
  );
  if ("refused" in output) {
    if (output.code === "stale_revision") throw new StaleFactoryOwnerAnswer();
    throw new FactoryAnswerRefused(output.refused);
  }
}
