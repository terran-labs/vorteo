import type { AgentQuestion } from "@getpaseo/protocol/agent-questions";
import {
  ensureUnarchivedAgentLoaded,
  type EnsureAgentLoadedDeps,
} from "../../agent/agent-loading.js";
import { RUN_ASKED_BY_PREFIX, type AgentManager } from "../../agent/agent-manager.js";
import { QuestionError } from "../../agent/questions/model.js";
import { isRestartHoldError } from "../../agent/restart-hold.js";
import { OwnerUnreachableError, type QuestionHost } from "../ports/owner-questions.js";
import { questionAgentIdOf, type RunStart } from "../record/moves.js";

interface QuestionHostOptions extends EnsureAgentLoadedDeps {
  agentManager: AgentManager;
  setQuestionChangedCallback(
    callback: ((agentId: string, questionId: string) => void) | undefined,
  ): void;
}

function prefix(runId: string) {
  return `${RUN_ASKED_BY_PREFIX}${runId}:`;
}

function owned(questions: AgentQuestion[], id: string, askedBy: string) {
  const found = questions.find((q) => q.id === id);
  if (found && found.askedBy !== askedBy)
    throw new QuestionError("conflict", "Another question already uses this ID.");
  return found ?? null;
}

function requireQuestionAgentId(run: RunStart): string {
  const agentId = questionAgentIdOf(run);
  if (agentId) return agentId;
  throw new OwnerUnreachableError("This service-owned run has no thread to ask its owner through.");
}

export function createQuestionHost(options: QuestionHostOptions): QuestionHost {
  const { agentManager, agentStorage } = options;

  /** Any other failure, such as a provider that will not start, may be over at the next try. */
  async function withOwner<T>(agentId: string, work: () => Promise<T>): Promise<T> {
    try {
      return await work();
    } catch (error) {
      if (isRestartHoldError(error)) throw error;
      const record = await agentStorage.get(agentId);
      if (record && !record.archivedAt && !(error instanceof QuestionError)) throw error;
      const reason = error instanceof Error ? error.message : String(error);
      throw new OwnerUnreachableError(
        `The thread that started the run cannot ask its owner: ${reason}`,
        { cause: error },
      );
    }
  }

  async function saveQuestion(
    { run, key }: Parameters<QuestionHost["ask"]>[0],
    mutation: Parameters<QuestionHost["ask"]>[1],
  ): Promise<AgentQuestion> {
    const agentId = requireQuestionAgentId(run);
    await ensureUnarchivedAgentLoaded(agentId, options);
    const askedBy = prefix(run.runId) + key;
    const questions = await agentManager.mutateQuestions(agentId, mutation, { askedBy });
    const saved = owned(questions, mutation.id, askedBy);
    if (!saved) throw new QuestionError("not_found", "The thread did not save the question.");
    return saved;
  }

  async function withdraw(agentId: string, id: string) {
    try {
      // Closing a run must also work when its starting thread has been unloaded.
      await agentManager.askDaemonQuestion(agentId, { operation: "withdraw", id });
    } catch (error) {
      if (!(error instanceof QuestionError)) throw error;
      if (error.code === "not_found") return;
      if (error.code !== "conflict") throw error;
      const questions = await agentManager.readQuestions(agentId);
      if (questions.some((q) => q.id === id && q.status === "open")) throw error;
    }
  }

  return {
    async read({ run, key }, id) {
      const agentId = requireQuestionAgentId(run);
      const questions = await withOwner(agentId, () => agentManager.readQuestions(agentId));
      const askedBy = prefix(run.runId) + key;
      if (id) return owned(questions, id, askedBy);
      return questions.findLast((q) => q.askedBy === askedBy) ?? owned(questions, key, askedBy);
    },
    async ask(target, mutation, signal) {
      const agentId = requireQuestionAgentId(target.run);
      for (;;) {
        signal.throwIfAborted();
        try {
          return await withOwner(agentId, () => saveQuestion(target, mutation));
        } catch (error) {
          if (!isRestartHoldError(error)) throw error;
        }
        await agentManager.waitForRestartHoldRelease(signal);
      }
    },
    async withdraw(run, key) {
      const agentId = questionAgentIdOf(run);
      if (!agentId) return;
      const marker = prefix(run.runId);
      let questions;
      try {
        questions = await agentManager.readQuestions(agentId);
      } catch (error) {
        if (error instanceof QuestionError && error.code === "not_found") return;
        throw error;
      }
      for (const q of questions) {
        if (q.status !== "open" || !q.askedBy.startsWith(marker)) continue;
        if (!key || q.askedBy === marker + key) await withdraw(agentId, q.id);
      }
    },
    onChange(listener) {
      options.setQuestionChangedCallback((agentId, id) => {
        void listener(agentId, id);
      });
      return () => options.setQuestionChangedCallback(undefined);
    },
  };
}
