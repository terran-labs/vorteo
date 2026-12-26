import type { SavedGraph } from "@getpaseo/protocol/saved-graph";
import { stepKey } from "../../../runs/daemon/labels.js";
import { stepAt, type StepGiven } from "../../../runs/engine/decide.js";
import type { RunDriver, StepToStart } from "../../../runs/engine/driver.js";
import type { DoerPort } from "../../../runs/ports/router.js";
import { scheduleTimeout, type Schedule } from "../../../runs/ports/schedule.js";
import type { Move, StepLink, StepResult } from "../../../runs/record/moves.js";
import type { RunRecordStore } from "../../../runs/record/store.js";
import { FACTORY_ACTIONS, type FactoryAction } from "../practice/one-issue.js";
import {
  checksBeforeReview,
  checksComplete,
  existingTestsChanged,
  sensitiveFilesTouched,
} from "./at-commit.js";
import { clearToBuild } from "./clear-to-build.js";
import type { AtCommit } from "./issue-now.js";
import { mergeThroughGate } from "./merge.js";
import {
  failed,
  waiting,
  type ActionAnswer,
  type FactoryActionPorts,
  type Waiting,
} from "./ports.js";

/**
 * Does Factory's own steps in a run of an issue. It looks again and again until a step has its
 * answer. Every look asks Factory and GitHub afresh, so a step made again after a restart goes on
 * from what is true then.
 *
 * No run uses it. The daemon's ordinary runs have no doer for these steps and refuse such a graph.
 */

export interface FactoryActionsOptions {
  ports: FactoryActionPorts;
  /** The project's repository on GitHub, as `owner/name`. */
  repository: string;
  store: Pick<RunRecordStore, "read">;
  loadGraph(id: string, version: number): Promise<SavedGraph>;
  report: Pick<RunDriver, "finish" | "trouble">;
  /** When the step's time limit ends, by the clock `now` reads. `Infinity` when it has none. */
  limitEnd(input: StepToStart): Promise<number>;
  now?: () => number;
  schedule?: Schedule;
  /** Something went wrong that no caller is waiting to hear about. */
  onProblem(runId: string, error: unknown): void;
}

export interface FactoryActions extends DoerPort {
  /** Before a shutdown. Waits for a merge that is being made, and reports nothing more. */
  close(): Promise<void>;
}

interface Work {
  key: string;
  input: StepToStart;
  action: FactoryAction;
  issue: number;
  stopping: AbortController;
  cancel: () => void;
  looking: Promise<void>;
  /** When Factory or GitHub first could not be asked, with no answer since. */
  blindSince: number | null;
}

const LINK: StepLink = { kind: "command" };
const LOOK_AGAIN_MS = 60_000;
/** Getting no answer for this long is trouble, so You hear of it. */
const LONGEST_BLIND_MS = 60 * 60_000;
const FULL_COMMIT = /^[0-9a-f]{40}$/u;

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function actionOf(step: StepToStart["step"] | null): FactoryAction | null {
  if (step?.doer.by !== "command" || step.doer.command.kind !== "action") return null;
  const { action } = step.doer.command;
  return FACTORY_ACTIONS.find((known) => known === action) ?? null;
}

/** The commit that the step before names as its own. Null when there is none, or more than one. */
function commitHandedOn({ lastResults }: StepGiven): string | null {
  const commits = new Set(lastResults.map(({ result }) => result.commit));
  const [commit] = commits;
  return commits.size === 1 && commit && FULL_COMMIT.test(commit) ? commit : null;
}

/**
 * The commit that last passed the checks before the review. Only this doer writes it down, so
 * nothing an agent says later moves the run to another commit.
 */
function commitUnderReview(graph: SavedGraph, moves: readonly Move[]): string | null {
  const passed = moves.findLast(
    (move): move is Extract<Move, { move: "finished" }> =>
      move.move === "finished" &&
      move.outcome === "passed" &&
      actionOf(stepAt(graph, move.ticket.place)) === "factory-checks-before-review",
  );
  return passed?.result.commit ?? null;
}

function filesHandedOn({ values }: StepGiven): string[] {
  const files = Object.hasOwn(values, "files") ? values.files : [];
  return Array.isArray(files) ? files : [files];
}

export function createFactoryActions({
  ports,
  repository,
  store,
  loadGraph,
  report,
  limitEnd,
  now = Date.now,
  schedule = scheduleTimeout,
  onProblem,
}: FactoryActionsOptions): FactoryActions {
  const works = new Map<string, Work>();
  let closed = false;

  async function commitOf({ input: { run, given }, action }: Work): Promise<string | null> {
    if (action === "factory-checks-before-review") return commitHandedOn(given);
    const { moves } = await store.read(run.runId);
    return commitUnderReview(await loadGraph(run.graph.id, run.graph.version), moves);
  }

  async function ask(work: Work): Promise<ActionAnswer> {
    const { action, issue, input, stopping } = work;
    if (action === "factory-clear-to-build") {
      return clearToBuild(ports, { issue, handedOn: filesHandedOn(input.given) });
    }
    const head = await commitOf(work);
    if (!head) return failed("No earlier step says which commit this step is about.");
    const at: AtCommit = { issue, head };
    switch (action) {
      case "factory-checks-before-review":
        return checksBeforeReview(ports, at);
      case "factory-checks-complete":
        return checksComplete(ports, at);
      case "factory-sensitive-files":
        return sensitiveFilesTouched(ports, at);
      case "factory-existing-tests":
        return existingTestsChanged(ports, at);
      case "merge":
        return mergeThroughGate(ports, { ...at, signal: stopping.signal });
    }
  }

  async function answerNow(work: Work): Promise<ActionAnswer> {
    try {
      const answer = await ask(work);
      work.blindSince = null;
      return answer;
    } catch (error) {
      onProblem(work.input.run.runId, error);
      work.blindSince ??= now();
      const reason = `Factory or GitHub could not be asked: ${messageOf(error)}`;
      return now() - work.blindSince < LONGEST_BLIND_MS ? waiting(reason) : failed(reason);
    }
  }

  function release(work: Work): void {
    work.cancel();
    if (works.get(work.key) === work) works.delete(work.key);
  }

  async function finish(
    { run, ticket }: StepToStart,
    outcome: string,
    result: Omit<StepResult, "attachments">,
  ): Promise<void> {
    const { summary, values, commit } = result;
    const verdict = await report.finish(run.runId, {
      ticket,
      outcome,
      result: { summary, values, commit, attachments: [] },
    });
    if (verdict.kind === "refused") {
      await report.trouble(run.runId, ticket, "failed", verdict.reason);
    }
  }

  async function say(input: StepToStart, answer: Exclude<ActionAnswer, Waiting>): Promise<void> {
    const { run, ticket, step } = input;
    if (answer.kind === "done") return finish(input, answer.outcome, answer);
    if (answer.kind === "failed") {
      return report.trouble(run.runId, ticket, "failed", answer.reason);
    }
    const { kind, summary } = answer;
    // A step without this outcome is in trouble then. What it would say of the newer commit is no
    // answer about its own.
    if (!step.outcomes.includes(kind)) return report.trouble(run.runId, ticket, "failed", summary);
    return finish(input, kind, { summary, values: {}, commit: null });
  }

  async function look(work: Work): Promise<void> {
    const { input, stopping } = work;
    const answer = await answerNow(work);
    if (stopping.signal.aborted) return;
    if (answer.kind !== "waiting") {
      await say(input, answer);
      release(work);
      return;
    }
    const endsAt = await limitEnd(input);
    if (stopping.signal.aborted) return;
    if (now() < endsAt) {
      lookIn(work, Math.min(LOOK_AGAIN_MS, endsAt - now()));
      return;
    }
    // Let go of first: the run stops a step that ran out of time, and that waits for this look.
    release(work);
    await report.trouble(input.run.runId, input.ticket, "timed out", answer.reason);
  }

  function lookIn(work: Work, delayMs: number): void {
    work.cancel = schedule(delayMs, () => {
      work.looking = look(work).catch((error: unknown) => {
        // The answer could not be written down, so the step is still open.
        onProblem(work.input.run.runId, error);
        const other = works.get(work.key);
        if (work.stopping.signal.aborted || (other && other !== work)) return;
        works.set(work.key, work);
        lookIn(work, LOOK_AGAIN_MS);
      });
    });
  }

  function start(input: StepToStart): StepLink {
    const { run, ticket, step } = input;
    const action = actionOf(step);
    if (!action) throw new TypeError("Expected one of Factory's own actions.");
    const { workItem } = run;
    if (
      workItem?.kind !== "issue" ||
      workItem.repository.toLowerCase() !== repository.toLowerCase()
    ) {
      throw new Error(`Only a run that holds an issue of ${repository} can do this step.`);
    }
    const key = stepKey(run.runId, ticket);
    if (closed || works.has(key)) return LINK;
    const work: Work = {
      key,
      input,
      action,
      issue: workItem.number,
      stopping: new AbortController(),
      cancel: () => {},
      looking: Promise.resolve(),
      blindSince: null,
    };
    works.set(key, work);
    // The first look is not waited for: a finish waits until this start is written down.
    lookIn(work, 0);
    return LINK;
  }

  /** A merge handed to the gate is let through to its end, and Factory writes it down. */
  async function end(work: Work): Promise<void> {
    work.stopping.abort();
    release(work);
    await work.looking;
  }

  return {
    start,
    async check(input) {
      start(input);
    },
    async stop({ run, ticket }) {
      const work = works.get(stepKey(run.runId, ticket));
      if (work) await end(work);
    },
    async close() {
      closed = true;
      await Promise.all([...works.values()].map(end));
    },
  };
}
