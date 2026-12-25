import { rm } from "node:fs/promises";
import path from "node:path";
import type { SavedGraph } from "../graph/schema.js";
import type { Move } from "../record/moves.js";
import { createRunRecordStore, RunNotFoundError } from "../record/store.js";
import { advance, follow, type CutShortOutcomes, type Deed, type Standing } from "./follow.js";
import { createPracticeLog, type PracticeEntry, type PracticeResult } from "./log.js";
import { reportOf, takeEntry, type PracticeReport, type PracticeRun } from "./report.js";

/**
 * Follows a project's issues through a graph while something else works on them. It is given
 * copies of what that work left behind and a place to write. It holds nothing that could start,
 * stop, claim, push or ask, and whoever tells it something never waits for it.
 */

/** Which issue a sighting is about. */
export interface SightingSubject {
  issue: number;
  /** Names the present hold on the issue, when it has a name. Another name is another run. */
  claim: string | null;
  at: string;
  /** The issue was merged or given back. */
  isOver: boolean;
  /** Whether a run may begin here. "not-yet": nothing holds the issue. Otherwise, why it may not. */
  begins: "yes" | "not-yet" | { tooLate: string };
}

export interface SightingReading {
  /** What was done that the known deeds do not tell yet, in order. */
  deeds: Deed[];
  /** The steps the graph may be at now. Null when the sighting does not say. */
  allowed: readonly string[] | null;
  /** Ways worth seeing that the issue went. */
  met: string[];
  leftEarly: boolean;
}

/** How the one doing the work is read. Everything that knows its names is in here. */
export interface PracticeRules<Sighting> {
  /** Raise it with every change to the rules: matches found by other rules no longer count. */
  version: number;
  cutShort: CutShortOutcomes;
  paths: readonly string[];
  /** Outcomes at which the graph asks You and the one doing the work goes on, on purpose. */
  asksOnPurpose: ReadonlySet<string>;
  subjectOf(seen: Sighting): SightingSubject;
  read(before: readonly Deed[], seen: Sighting): SightingReading;
}

export interface PracticeRecorderOptions<Sighting> {
  /** The project's own directory. Nothing outside it is read or written. */
  directory: string;
  repository: string;
  rules: PracticeRules<Sighting>;
  /** The graph new issues are followed through. Null when practice is off for the project. */
  graph(): Promise<{ id: string; version: number } | null>;
  loadGraph(id: string, version: number): Promise<SavedGraph>;
  now(): Date;
  onProblem(error: unknown): void;
}

export interface PracticeRecorder<Sighting> {
  /** Returns at once and never throws. The sighting must not change afterwards. */
  see(seen: Sighting): void;
  report(): Promise<PracticeReport>;
  /** Resolves when everything seen so far is written. */
  settled(): Promise<void>;
}

/** Sightings that may wait to be written. More than this at once means something is stuck. */
const MAX_WAITING = 50;
/** Issues kept for each project. The oldest that have a result make room. */
const MAX_RUNS = 200;
/** A run needs a thread that started it, and no thread starts these. */
const STARTED_BY = "factory-practice";

interface Following {
  run: PracticeRun;
  graph: SavedGraph;
  moves: Move[];
  standing: Standing;
}

function wordsOf(standing: Standing): string {
  if (standing.kind === "at") return standing.steps.join(" or ");
  return standing.kind === "asks-you" ? "You" : standing.end;
}

export function createPracticeRecorder<Sighting>(
  options: PracticeRecorderOptions<Sighting>,
): PracticeRecorder<Sighting> {
  const { directory, repository, rules, now, onProblem } = options;
  const log = createPracticeLog(directory);
  const records = createRunRecordStore({ home: directory, now });
  let runs: Map<string, PracticeRun> | null = null;
  const following = new Map<string, Following>();
  /** Issues with a sighting that was dropped. What follows of them can no longer be compared. */
  const missed = new Set<number>();
  /** The last sighting of each issue without its time. Most passes see what the one before saw. */
  const lastSeen = new Map<number, string>();
  let waiting = 0;
  let tail = Promise.resolve();

  async function known(): Promise<Map<string, PracticeRun>> {
    if (runs) return runs;
    const told = new Map<string, PracticeRun>();
    for (const entry of await log.load()) takeEntry(told, entry);
    // A project may move to another repository, whose issues are others with the same numbers.
    const ours = [...told].filter(([, run]) => run.began.repository === repository);
    runs = new Map(ours);
    return runs;
  }

  /** Written first and only then believed. */
  async function write(entries: PracticeEntry[]): Promise<void> {
    const all = await known();
    await log.append(entries);
    for (const entry of entries) takeEntry(all, entry);
  }

  function resultEntries(
    { began: { runId } }: PracticeRun,
    at: string,
    result: PracticeResult,
  ): PracticeEntry[] {
    const isOver = result.kind === "matched" || result.kind === "left-early";
    const closed: PracticeEntry[] = isOver ? [{ entry: "closed", at, runId }] : [];
    return [{ entry: "result", at, runId, result }, ...closed];
  }

  async function conclude(run: PracticeRun, at: string, result: PracticeResult): Promise<void> {
    await write(resultEntries(run, at, result));
    following.delete(run.began.runId);
  }

  async function giveUp(run: PracticeRun, at: string, why: string): Promise<void> {
    await conclude(run, at, { kind: "not-compared", why });
  }

  /** Where a run stands, worked out again from the log after a restart. Null when it cannot be. */
  async function follower(run: PracticeRun): Promise<Following | null> {
    const { runId, graph: named } = run.began;
    const open = following.get(runId);
    if (open) return open;
    if (run.began.rules !== rules.version) return null;
    const graph = await options.loadGraph(named.id, named.version);
    let at = advance(graph, [], run.began.at);
    for (const done of run.deeds) {
      const next = follow(graph, at, { ...done, cutShort: rules.cutShort });
      if (next.kind === "different") return null;
      at = next;
    }
    const found = { run, graph, ...at };
    following.set(runId, found);
    return found;
  }

  /** Brings the run's record up to what the log says. Both hold the same moves in the same order. */
  async function fillRecord({ run, moves }: Following): Promise<void> {
    const { runId, at, issue, graph } = run.began;
    let written: number;
    try {
      written = (await records.read(runId)).moves.length;
    } catch (error) {
      if (!(error instanceof RunNotFoundError)) throw error;
      await records.create({
        format: 1,
        runId,
        startedAt: at,
        request: `Issue #${issue} of ${repository}`,
        directory,
        fromCommit: null,
        startedBy: { agentId: STARTED_BY },
        inner: null,
        graph,
        spendingLimitTokens: null,
        workItem: { kind: "issue", repository, number: issue },
      });
      written = 0;
    }
    for (const { n: _n, at: _at, ...body } of moves.slice(written))
      await records.append(runId, body);
  }

  async function makeRoom(all: Map<string, PracticeRun>): Promise<void> {
    const spare = all.size - MAX_RUNS;
    if (spare <= 0) return;
    const oldest = [...all.values()].filter((run) => run.result !== null).slice(0, spare);
    if (!oldest.length) return;
    const gone = new Set(oldest.map((run) => run.began.runId));
    await log.replace((await log.load()).filter((entry) => !gone.has(entry.runId)));
    for (const runId of gone) {
      all.delete(runId);
      await rm(path.join(directory, "runs", runId), { recursive: true, force: true });
    }
  }

  async function begin(
    { issue, claim, at, begins }: SightingSubject,
    graph: { id: string; version: number },
  ): Promise<PracticeRun | null> {
    if (begins === "not-yet") return null;
    const all = await known();
    const runId = `issue-${issue}-${Date.parse(at).toString(36)}`;
    const about = { at, runId, repository, issue, claim };
    await write([{ entry: "began", ...about, graph, rules: rules.version }]);
    await makeRoom(all);
    const run = all.get(runId) ?? null;
    if (run && begins !== "yes") await giveUp(run, at, begins.tooLate);
    return run;
  }

  function differenceFrom(
    standing: Standing,
    found: { by: "order" | "position"; did: string; on: string | null },
  ): PracticeResult {
    const intended = standing.kind === "asks-you" && rules.asksOnPurpose.has(standing.outcome);
    return { kind: "different", ...found, wanted: wordsOf(standing), intended };
  }

  /** Takes the deeds into the run, up to the first the graph had no such step open for. */
  function takeDeeds(
    found: Following,
    deeds: readonly Deed[],
    at: string,
  ): { taken: Deed[]; different: PracticeResult | null } {
    const taken: Deed[] = [];
    for (const deed of deeds) {
      const next = follow(found.graph, found, { deed, cutShort: rules.cutShort, at });
      if (next.kind === "different") {
        const did = deed.step ?? deed.outcome;
        const different = differenceFrom(next.standing, { by: "order", did, on: deed.on });
        return { taken, different };
      }
      found.moves = next.moves;
      found.standing = next.standing;
      taken.push(deed);
    }
    return { taken, different: null };
  }

  function resultNow(
    { run, standing }: Following,
    { allowed, leftEarly }: SightingReading,
  ): PracticeResult | null {
    const isElsewhere =
      allowed !== null &&
      (standing.kind !== "at" || !standing.steps.some((step) => allowed.includes(step)));
    if (isElsewhere) {
      const on = run.deeds.at(-1)?.deed.on ?? null;
      return differenceFrom(standing, { by: "position", did: allowed.join(" or "), on });
    }
    if (standing.kind === "ended") return { kind: "matched" };
    return leftEarly ? { kind: "left-early" } : null;
  }

  async function goOn(run: PracticeRun, seen: Sighting, at: string): Promise<void> {
    const { runId } = run.began;
    const found = await follower(run);
    if (!found) return giveUp(run, at, "The rules changed while the issue was under way.");
    const before = run.deeds.map(({ deed }) => deed);
    const reading = rules.read(before, seen);
    const { taken, different } = takeDeeds(found, reading.deeds, at);
    const result = different ?? resultNow(found, reading);

    const newWays = reading.met.filter((way) => !run.met.includes(way));
    await write([
      ...newWays.map((way): PracticeEntry => ({ entry: "met", at, runId, path: way })),
      ...taken.map((deed): PracticeEntry => ({ entry: "did", at, runId, deed })),
      ...(result ? resultEntries(run, at, result) : []),
    ]);
    await fillRecord(found);
    if (result) following.delete(runId);
  }

  /** The run that follows the issue now. A closed one, or one of another hold, is over. */
  async function currentRun(subject: SightingSubject): Promise<PracticeRun | null> {
    const last = [...(await known()).values()].findLast((run) => run.began.issue === subject.issue);
    if (!last || last.closed) return null;
    const { claim } = last.began;
    const isAnother = claim !== null && subject.claim !== null && claim !== subject.claim;
    if (!isAnother) return last;
    const { at } = subject;
    if (!last.result) await conclude(last, at, { kind: "left-early" });
    else await write([{ entry: "closed", at, runId: last.began.runId }]);
    return null;
  }

  async function take(seen: Sighting): Promise<void> {
    const subject = rules.subjectOf(seen);
    const { issue, at, isOver } = subject;
    const graph = await options.graph();
    const run = (await currentRun(subject)) ?? (graph && (await begin(subject, graph)));
    if (!run) return;
    if (!run.result) {
      if (!graph) await giveUp(run, at, "Practice mode was turned off while it was under way.");
      else if (missed.has(issue)) await giveUp(run, at, "Practice mode missed some of the work.");
      else await goOn(run, seen, at);
    }
    missed.delete(issue);
    if (isOver && !run.closed) await write([{ entry: "closed", at, runId: run.began.runId }]);
  }

  /** After a failure nothing in memory is sure, so it is all read again from the log. */
  function failed(issue: number, error: unknown): void {
    runs = null;
    following.clear();
    missed.add(issue);
    onProblem(error);
  }

  return {
    see(seen) {
      try {
        const { issue } = rules.subjectOf(seen);
        if (waiting >= MAX_WAITING) {
          missed.add(issue);
          return;
        }
        const looks = JSON.stringify({ ...seen, at: null });
        if (lastSeen.get(issue) === looks) return;
        lastSeen.set(issue, looks);
        waiting += 1;
        tail = tail
          .then(() => take(seen))
          .catch((error: unknown) => failed(issue, error))
          .finally(() => {
            waiting -= 1;
          });
      } catch (error) {
        onProblem(error);
      }
    },
    report() {
      const report = tail.then(async () => {
        const graph = await options.graph();
        const subject = graph ? { graph, rules: rules.version } : null;
        return reportOf((await known()).values(), { subject, paths: rules.paths });
      });
      tail = report.then(
        () => undefined,
        () => undefined,
      );
      return report;
    },
    settled: () => tail,
  };
}
