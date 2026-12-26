import type { CreateAgentCommandDependencies } from "../../agent/create-agent/create.js";
import type { OverlapCheck } from "../locks/overlap.js";
import type { WorkClaims } from "../locks/work-claims.js";
import type { WorkItem } from "../locks/work-item.js";
import { createAgentStepPort } from "../ports/agent-step.js";
import { createBorrowedThreadPort } from "../ports/borrowed-thread.js";
import { createCheckRunner } from "../ports/command-check.js";
import { createOwnerQuestions } from "../ports/owner-questions.js";
import { createSignalWaits } from "../ports/signal-wait.js";
import { createRunService, type RunService } from "../service.js";
import { createBorrowedThreadHost } from "./borrowed-thread-host.js";
import { stepLabels, stepMessageId } from "./labels.js";
import { createQuestionHost } from "./question-host.js";
import { createSignalHost } from "./signal-host.js";
import { createThreadHost } from "./thread-host.js";

export interface GraphRunsOptions {
  /** The Host's `daemon.graphRuns` line. Anything but `true` opens nothing. */
  enabled: boolean | undefined;
  paseoHome: string;
  serverId: string;
  /**
   * Built-in actions a graph may name when it is saved. None has a doer yet, so a graph that names
   * one can be read and followed, and is refused when a run is started.
   */
  actions: readonly string[];
  /** What `create_agent` uses, so a step's thread starts under the same rules as any worker. */
  create: CreateAgentCommandDependencies;
  /** Turns that went on in the session host through a restart and are not loaded here yet. */
  adoptions: { has(agentId: string): boolean };
  /** Resolves once restart recovery has finished with that thread, so nothing prompts it early. */
  waitForResume(agentId: string, signal: AbortSignal): Promise<void>;
  /**
   * Host work-item claims and Lean Factory mutual exclusion. Left out, runs without a work item
   * work as before and runs that name a work item are refused.
   */
  locks?: {
    claimsFor?: (item: WorkItem) => WorkClaims | null;
    isLeanOn?: (repository: string) => Promise<boolean> | boolean;
    overlap?: OverlapCheck;
  };
}

/**
 * Opens the run service on this daemon's threads, commands and questions, or nothing when the
 * Host's configuration leaves graph runs off. The caller starts `recover` once the daemon accepts
 * work, and calls `close` before it stops accepting it.
 */
export function openGraphRuns({
  enabled,
  paseoHome,
  serverId,
  actions,
  create,
  adoptions,
  waitForResume,
  locks,
}: GraphRunsOptions): RunService | null {
  if (enabled !== true) return null;
  const { agentManager, agentStorage, logger } = create;

  return createRunService({
    home: paseoHome,
    now: () => new Date(),
    actions: new Set(actions),
    claimsFor: locks?.claimsFor ?? (() => null),
    isLeanOn: locks?.isLeanOn,
    overlap: locks?.overlap,
    onProblem(problem) {
      if (problem.kind === "run-damaged") {
        logger.error(
          { runId: problem.runId, problem: problem.problem },
          "A graph run's record is damaged and the run cannot carry on",
        );
      } else {
        logger.warn({ err: problem.error, runId: problem.runId }, "A graph run had a problem");
      }
    },
    outside(report, stepDirectory, facts) {
      const onProblem = (runId: string, error: unknown) =>
        logger.warn({ err: error, runId }, "A graph run step had a problem");

      const threads = createThreadHost({
        create: { ...create, serverId },
        pendingAdoption: (agentId) => adoptions.has(agentId),
        waitForResume,
      });
      const agent = createAgentStepPort({
        host: threads,
        report,
        isOpen: facts.isOpen,
        waitForTurn: facts.waitForTurn,
        async accountOfStep(runId, stepName) {
          const agentId = await facts.threadOfStep(runId, stepName);
          if (!agentId) return null;
          return (
            agentManager.getAgent(agentId)?.provider ??
            (await agentStorage.get(agentId))?.provider ??
            null
          );
        },
        onError: onProblem,
        onWaiting: facts.shownDifferently,
        schedule: facts.schedule,
        whileGoing: facts.whileGoing,
      });
      const lent = createBorrowedThreadHost({
        threads,
        agentManager,
        agentStorage,
        logger,
        serverId,
      });
      const borrowed = createBorrowedThreadPort({
        host: lent,
        report,
        isOpen: facts.isOpen,
        waitForTurn: facts.waitForTurn,
        onError: onProblem,
        schedule: facts.schedule,
        whileGoing: facts.whileGoing,
      });
      const checks = createCheckRunner({ stepDirectory, report, onProblem });
      const waits = createSignalWaits({
        stepDirectory,
        report,
        host: createSignalHost(),
        limitEnd: facts.limitEnd,
        onProblem,
      });
      const questions = createOwnerQuestions({
        host: createQuestionHost({
          agentManager,
          agentStorage,
          logger,
          setQuestionChangedCallback: (callback) =>
            agentManager.setQuestionChangedCallback(callback),
        }),
        loadGraph: facts.loadGraph,
        report,
        onProblem,
      });

      return {
        doers: {
          agent,
          borrowed,
          check: {
            start: checks.start,
            check: checks.check,
            stop: ({ run, ticket }) => checks.stop(ticket, run.runId),
          },
          wait: waits,
          you: questions,
        },
        questions,
        live: {
          isWaitingForRoom: ({ runId }, ticket) => agent.isWaitingForRoom(runId, ticket),
          openStepQuestion: questions.openStepQuestion,
          openTroubleQuestion: questions.openTroubleQuestion,
        },
        async hasBegun(runId, ticket, { doer }) {
          if (doer.by === "existing-thread") {
            const briefId = stepMessageId(runId, ticket, "brief");
            return (await lent.placeOf(doer.thread, briefId)) !== "absent";
          }
          return (await threads.findThread(stepLabels(runId, ticket))) !== null;
        },
        noticeBriefs: borrowed.noticeBriefs,
        async close() {
          agent.close();
          borrowed.close();
          waits.close();
          await Promise.all([questions.close(), checks.close()]);
        },
      };
    },
  });
}
