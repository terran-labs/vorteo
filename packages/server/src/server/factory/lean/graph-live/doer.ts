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
import { askUntil, CutOff, type CutOffReason } from "./cut-off.js";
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
  /** Before a shutdown. Waits for every merge that is being made, and reports nothing more. */
  close(): Promise<void>;
}

/** What a step came to. Found once: when it could not be told to the run, only that is repeated. */
type Found = Exclude<ActionAnswer, Waiting> | { kind: "timed out"; reason: string };

interface Work {
  key: string;
  input: StepToStart;
  action: FactoryAction;
  issue: number;
  /** Told to stop, by the run or by a shutdown. Nothing is begun, looked at or told after that. */
  stopped: boolean;
  /** Calls off the next look. */
  cancel: () => void;
  /** Ends the look that is under way, and what it asks. A merge that was begun goes on. */
  cutOff: AbortController;
  /** Calls off the watch over how long the answers take. */
  unwatch: () => void;
  /** What the run answered to the newest question about it. It moves on while the run is paused. */
  endsAt: number;
  /** How often the run was asked for it, and which of these questions `endsAt` answers. */
  limitAsked: number;
  limitAnswered: number;
  lookedAt: number;
  /** Since when no look has had an answer. Null when the last one had. */
  silentSince: number | null;
  /** What the last look waited for. */
  waitsFor: string;
  found: Found | null;
}

/** A merge that was begun. Whoever stops the step waits for it, however often it is stopped. */
interface UnderWay {
  key: string;
  settled: Promise<void>;
}

const LINK: StepLink = { kind: "command" };
const LOOK_AGAIN_MS = 60_000;
/** Getting no answer for this long is trouble, so You hear of it. */
const LONGEST_SILENCE_MS = 60 * 60_000;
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
  const underWay = new Set<UnderWay>();
  let closed = false;

  function giveUp(work: Work, why: CutOffReason): CutOff {
    const reason = new CutOff(why);
    work.cutOff.abort(reason);
    return reason;
  }

  function silenceEnds({ silentSince }: Work): number {
    return (silentSince ?? now()) + LONGEST_SILENCE_MS;
  }

  /** A look has a minute at least, so the one after an outage or a sleep can still be answered. */
  function lookEnds(work: Work): number {
    return Math.max(silenceEnds(work), work.lookedAt + LOOK_AGAIN_MS);
  }

  /** The clock decides, since a timer that is due may not have run yet, as after a sleep. */
  function requireTime(work: Work): void {
    work.cutOff.signal.throwIfAborted();
    if (now() >= lookEnds(work)) throw giveUp(work, "no answer");
    if (now() >= work.endsAt) throw giveUp(work, "out of time");
  }

  /**
   * `endsAt` holds the newest answer after this, whichever question that one was given to. When the
   * run cannot say, the last answer stays: not to know the limit is not to have none.
   */
  async function askLimit(work: Work): Promise<void> {
    work.limitAsked += 1;
    const asked = work.limitAsked;
    const endsAt = await askUntil(work.cutOff.signal, () => limitEnd(work.input));
    if (asked < work.limitAnswered) return;
    work.limitAnswered = asked;
    work.endsAt = endsAt;
  }

  /** A minute, or less when the limit comes first. One that has passed is asked for once more. */
  function untilNext({ endsAt }: Work): number {
    const left = endsAt - now();
    return left > 0 ? Math.min(left, LOOK_AGAIN_MS) : LOOK_AGAIN_MS;
  }

  /** Asks a question of the look that is under way. An answer after the look's end is not taken. */
  async function askNow<T>(work: Work, question: (signal: AbortSignal) => Promise<T>): Promise<T> {
    const { signal } = work.cutOff;
    const answer = await askUntil(signal, () => question(signal));
    // The run may have been paused since it last said when the time ends.
    if (now() >= work.endsAt) await askLimit(work);
    requireTime(work);
    return answer;
  }

  /** Ends a look that gets no answer, at the step's limit or after an hour of silence. */
  function watch(work: Work): void {
    work.unwatch();
    const delayMs = Math.min(untilNext(work), lookEnds(work) - now());
    work.unwatch = schedule(Math.max(delayMs, 0), () => {
      if (now() >= lookEnds(work)) {
        giveUp(work, "no answer");
        return;
      }
      watchLimit(work).catch((error: unknown) => onProblem(work.input.run.runId, error));
      // Watched on meanwhile: the limit is a question like any other, and may get no answer.
      watch(work);
    });
  }

  async function watchLimit(work: Work): Promise<void> {
    const { signal } = work.cutOff;
    try {
      await askLimit(work);
      requireTime(work);
      watch(work);
    } catch (error) {
      // The look itself says why it was ended.
      if (!signal.aborted) throw error;
    }
  }

  /** Factory's questions, each of them given up once the look is. What changes something is not. */
  function questionsOf(work: Work): FactoryActionPorts {
    const { mergeGate } = ports;
    return {
      here: ports.here,
      now: () => ports.now(),
      mayAct: () => askNow(work, () => ports.mayAct()),
      readFacts: (issue) => askNow(work, (signal) => ports.readFacts(issue, signal)),
      readRecord: () => askNow(work, () => ports.readRecord()),
      readPolicy: () => askNow(work, () => ports.readPolicy()),
      completeChecks: (issue, head) =>
        askNow(work, (signal) => ports.completeChecks(issue, head, signal)),
      heavyChecksReady: (issue, head) =>
        askNow(work, (signal) => ports.heavyChecksReady(issue, head, signal)),
      mergeGate: {
        evaluate: (issue) => askNow(work, () => mergeGate.evaluate(issue)),
        merge: (...merge) => mergeGate.merge(...merge),
        recoverMerged: (...merge) => mergeGate.recoverMerged(...merge),
      },
      recordMerge: (...merge) => ports.recordMerge(...merge),
    };
  }

  async function handOver<T>(work: Work, change: () => Promise<T>): Promise<T> {
    await askLimit(work);
    // From here to the gate nothing waits, so neither a stop nor the limit can come between.
    requireTime(work);
    let settle = () => {};
    const settled = new Promise<void>((resolve) => (settle = resolve));
    const merge: UnderWay = { key: work.key, settled };
    underWay.add(merge);
    try {
      return await change();
    } finally {
      underWay.delete(merge);
      settle();
    }
  }

  async function commitOf(work: Work): Promise<string | null> {
    const { run, given } = work.input;
    if (work.action === "factory-checks-before-review") return commitHandedOn(given);
    const { moves } = await askNow(work, () => store.read(run.runId));
    const { id, version } = run.graph;
    return commitUnderReview(await askNow(work, () => loadGraph(id, version)), moves);
  }

  async function ask(work: Work): Promise<ActionAnswer> {
    const { action, issue, input } = work;
    const questions = questionsOf(work);
    if (action === "factory-clear-to-build") {
      return clearToBuild(questions, { issue, handedOn: filesHandedOn(input.given) });
    }
    const head = await commitOf(work);
    if (!head) return failed("No earlier step says which commit this step is about.");
    const at: AtCommit = { issue, head };
    switch (action) {
      case "factory-checks-before-review":
        return checksBeforeReview(questions, at);
      case "factory-checks-complete":
        return checksComplete(questions, at);
      case "factory-sensitive-files":
        return sensitiveFilesTouched(questions, at);
      case "factory-existing-tests":
        return existingTestsChanged(questions, at);
      case "merge":
        return mergeThroughGate(questions, {
          ...at,
          handOver: (change) => handOver(work, change),
        });
    }
  }

  function withoutAnswer(work: Work, error: unknown): Waiting | Found {
    if (!(error instanceof CutOff)) {
      onProblem(work.input.run.runId, error);
      const reason = `Factory or GitHub could not be asked: ${messageOf(error)}`;
      return now() < silenceEnds(work) ? waiting(reason) : failed(reason);
    }
    if (error.why === "out of time") return { kind: "timed out", reason: work.waitsFor };
    return failed(`Factory or GitHub gave no answer for an hour. ${work.waitsFor}`);
  }

  async function lookOnce(work: Work): Promise<Waiting | Found> {
    work.cutOff = new AbortController();
    work.lookedAt = now();
    work.silentSince ??= work.lookedAt;
    try {
      const limit = askLimit(work);
      watch(work);
      await limit;
      requireTime(work);
      watch(work);
      const answer = await ask(work);
      work.silentSince = null;
      return answer;
    } catch (error) {
      return withoutAnswer(work, error);
    } finally {
      work.unwatch();
      // An answer that is still to come, as about the limit, is not for the next look.
      work.cutOff.abort();
    }
  }

  function release(work: Work): void {
    work.cancel();
    if (works.get(work.key) === work) works.delete(work.key);
  }

  async function finish(
    work: Work,
    outcome: string,
    { summary, values, commit }: Omit<StepResult, "attachments">,
  ): Promise<void> {
    const { run, ticket } = work.input;
    const result = { summary, values, commit, attachments: [] };
    const verdict = await report.finish(run.runId, { ticket, outcome, result });
    if (verdict.kind === "refused" && !work.stopped) {
      await report.trouble(run.runId, ticket, "failed", verdict.reason);
    }
  }

  async function tell(work: Work, found: Found): Promise<void> {
    const { run, ticket, step } = work.input;
    if (found.kind === "done") return finish(work, found.outcome, found);
    if (found.kind === "failed" || found.kind === "timed out") {
      return report.trouble(run.runId, ticket, found.kind, found.reason);
    }
    const { kind, summary } = found;
    // A step without this outcome is in trouble then. What it would say of the newer commit is no
    // answer about its own.
    if (!step.outcomes.includes(kind)) return report.trouble(run.runId, ticket, "failed", summary);
    return finish(work, kind, { summary, values: {}, commit: null });
  }

  async function look(work: Work): Promise<void> {
    if (!work.found) {
      const answer = await lookOnce(work);
      if (work.stopped) return;
      if (answer.kind === "waiting") {
        work.waitsFor = answer.reason;
        lookIn(work, untilNext(work));
        return;
      }
      work.found = answer;
    }
    // Still among the works while it is told, so that a stop finds it.
    await tell(work, work.found);
    release(work);
  }

  function lookIn(work: Work, delayMs: number): void {
    work.cancel = schedule(Math.max(delayMs, 0), () => {
      look(work).catch((error: unknown) => {
        // The answer could not be written down, so the step is still open.
        onProblem(work.input.run.runId, error);
        if (!work.stopped) lookIn(work, LOOK_AGAIN_MS);
      });
    });
  }

  /**
   * Does not wait for the look. The run stops a step from within the note that it ran out of time,
   * so a stop that waited for that look would never end.
   */
  function halt(work: Work): void {
    work.stopped = true;
    giveUp(work, "stopped");
    release(work);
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
      stopped: false,
      cancel: () => {},
      cutOff: new AbortController(),
      unwatch: () => {},
      endsAt: Infinity,
      limitAsked: 0,
      limitAnswered: 0,
      lookedAt: now(),
      silentSince: null,
      waitsFor: "Its first look had no answer yet.",
      found: null,
    };
    works.set(key, work);
    // The first look is not waited for: a finish waits until this start is written down.
    lookIn(work, 0);
    return LINK;
  }

  return {
    start,
    async check(input) {
      start(input);
    },
    async stop({ run, ticket }) {
      const key = stepKey(run.runId, ticket);
      const work = works.get(key);
      if (work) halt(work);
      const merges = [...underWay].filter((merge) => merge.key === key);
      await Promise.all(merges.map(({ settled }) => settled));
    },
    async close() {
      closed = true;
      for (const work of works.values()) halt(work);
      await Promise.all([...underWay].map(({ settled }) => settled));
    },
  };
}
