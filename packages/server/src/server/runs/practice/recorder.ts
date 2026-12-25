import { randomBytes } from "node:crypto";
import type { SavedGraph } from "../graph/schema.js";
import type { Move } from "../record/moves.js";
import { createRunRecordStore, RunNotFoundError } from "../record/store.js";
import {
  advance,
  follow,
  type CutShortOutcomes,
  type Deed,
  type Followed,
  type Standing,
} from "./follow.js";
import { createPracticeLog, type PracticeEntry, type PracticeResult } from "./log.js";
import {
  checkEntries,
  emptyHistory,
  isAbout,
  reportOf,
  runsToForget,
  takeEntry,
  type PracticeHistory,
  type PracticeReport,
  type PracticeRun,
  type PracticeSubject,
} from "./report.js";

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

/** The graph chosen for a project. The time tells one choice from the next, even of one graph. */
export interface PracticeChoice {
  graph: { id: string; version: number };
  setAt: string;
}

export interface PracticeRecorderOptions<Sighting> {
  /** The project's own directory. Nothing outside it is read or written. */
  directory: string;
  repository: string;
  rules: PracticeRules<Sighting>;
  /** What issues are followed through now. Null when practice is off for the project. */
  chosen(): Promise<PracticeChoice | null>;
  loadGraph(id: string, version: number): Promise<SavedGraph>;
  now(): Date;
  onProblem(error: unknown): void;
  /** The report has changed. */
  onWritten?(): void;
}

/** A report and the choice it is about, so that neither is shown with another. */
export interface ChosenReport extends PracticeReport {
  choice: PracticeChoice | null;
}

export interface PracticeRecorder<Sighting> {
  /** Returns at once and never throws. The sighting must not change afterwards. */
  see(seen: Sighting): void;
  /** Nobody looks on from now, so no issue under way can be compared. Returns at once as well. */
  lookAway(): void;
  report(): Promise<ChosenReport>;
  /** Resolves when everything seen so far is written. */
  settled(): Promise<void>;
}

/** Sightings that may wait to be written. More than this at once means something is stuck. */
const MAX_WAITING = 50;
/** Issues kept for each project. The oldest that have a result make room. */
const MAX_RUNS = 200;
/** A run needs a thread that started it, and no thread starts these. */
const STARTED_BY = "factory-practice";
const NOT_WATCHED = "Practice mode was off, or given another graph, while it was under way.";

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
  let history: PracticeHistory | null = null;
  /** Matched runs whose steps were followed again from the log and led to the end once more. */
  const proven = new Set<string>();
  const following = new Map<string, Following>();
  /**
   * Issues of which a sighting was dropped or failed, until that is written down. It is added in
   * its turn, when all that was seen before it is taken and nothing that was seen after it.
   */
  const missed = new Set<number>();
  /** The last drops, and the turn in which they are written down. */
  let dropped: { issues: Set<number>; turn: Promise<void> } | null = null;
  /** The last sighting of each issue without its time. Most passes see what the one before saw. */
  const lastSeen = new Map<number, string>();
  let waiting = 0;
  let isCheckWaiting = false;
  let tail = Promise.resolve();

  /** Reads all of the log, and throws when any of it is damaged or out of its place. */
  function readLog(): Promise<{ entries: PracticeEntry[]; told: PracticeHistory }> {
    return log.load((entries) => {
      const told = emptyHistory();
      for (const entry of entries) takeEntry(told, entry);
      return { entries, told };
    });
  }

  async function known(): Promise<PracticeHistory> {
    if (history) return history;
    history = oursOf((await readLog()).told);
    return history;
  }

  /** A project may move to another repository, whose issues are others with the same numbers. */
  function oursOf({ runs, concluded }: PracticeHistory): PracticeHistory {
    const isOurs = ({ began }: PracticeRun) => began.repository === repository;
    return {
      runs: new Map([...runs].filter(([, run]) => isOurs(run))),
      concluded: concluded.filter(isOurs),
    };
  }

  /** Checked, then written, and only then believed. */
  async function write(entries: PracticeEntry[]): Promise<void> {
    const all = await known();
    checkEntries(all, entries);
    await log.append(entries);
    for (const entry of entries) takeEntry(all, entry);
    if (entries.length) options.onWritten?.();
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

  /** Follows the run's steps once more. Null when the graph goes another way than they did. */
  function replay(graph: SavedGraph, { began, deeds }: PracticeRun): Followed | null {
    let at = advance(graph, [], began.at);
    for (const done of deeds) {
      const next = follow(graph, at, { ...done, cutShort: rules.cutShort });
      if (next.kind === "different") return null;
      at = next;
    }
    return at;
  }

  /** Where a run stands, worked out again from the log after a restart. Null when it cannot be. */
  async function follower(run: PracticeRun): Promise<Following | null> {
    const { runId, graph: named } = run.began;
    const open = following.get(runId);
    if (open) return open;
    if (run.began.rules !== rules.version) return null;
    const graph = await options.loadGraph(named.id, named.version);
    const at = replay(graph, run);
    if (!at) return null;
    const found = { run, graph, ...at };
    following.set(runId, found);
    return found;
  }

  /** Brings the run's record up to what the log says. Both hold the same moves in the same order. */
  async function fillRecord({ run, moves }: Following): Promise<void> {
    const { runId, at, issue, graph } = run.began;
    let written: number;
    try {
      await log.refuseLinks();
      written = (await records.read(runId)).moves.length;
    } catch (error) {
      if (!(error instanceof RunNotFoundError)) throw error;
      await log.refuseLinks();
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
    for (const { n: _n, at: _at, ...body } of moves.slice(written)) {
      await log.refuseLinks();
      await records.append(runId, body);
    }
  }

  async function makeRoom(): Promise<void> {
    if ((await known()).runs.size <= MAX_RUNS) return;
    // What goes, what stays and what is known from here all come from one new reading. The log may
    // have changed since the last one, or be damaged by now.
    forget();
    const { entries, told } = await readLog();
    const all = oursOf(told);
    const gone = runsToForget(all, MAX_RUNS);
    if (gone.size) await log.replace(entries.filter((entry) => !gone.has(entry.runId)));
    all.concluded = all.concluded.filter(({ began }) => !gone.has(began.runId));
    for (const runId of gone) {
      all.runs.delete(runId);
      await log.refuseLinks();
      await records.remove(runId);
    }
    history = all;
  }

  async function begin(
    { issue, claim, at, begins }: SightingSubject,
    { graph, setAt: chosenAt }: PracticeChoice,
  ): Promise<PracticeRun | null> {
    if (begins === "not-yet") return null;
    // The time alone is not enough: an issue may be given back and claimed within a millisecond.
    const runId = `issue-${issue}-${Date.parse(at).toString(36)}-${randomBytes(4).toString("hex")}`;
    const about = { at, runId, repository, issue, claim };
    await write([{ entry: "began", ...about, graph, chosenAt, rules: rules.version }]);
    await makeRoom();
    const run = (await known()).runs.get(runId) ?? null;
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
    const { runs } = await known();
    const last = [...runs.values()].findLast((run) => run.began.issue === subject.issue);
    if (!last || last.closed) return null;
    const { claim } = last.began;
    const isAnother = claim !== null && subject.claim !== null && claim !== subject.claim;
    if (!isAnother) return last;
    const { at } = subject;
    if (!last.result) await conclude(last, at, { kind: "left-early" });
    else await write([{ entry: "closed", at, runId: last.began.runId }]);
    return null;
  }

  /** What is chosen now. An issue that began under another choice was not watched all the way. */
  async function chosenNow(at: string): Promise<PracticeChoice | null> {
    const choice = await options.chosen();
    const { runs } = await known();
    for (const run of [...runs.values()].filter(({ result }) => !result)) {
      const { graph, chosenAt } = run.began;
      const isSame =
        choice?.setAt === chosenAt &&
        choice.graph.id === graph.id &&
        choice.graph.version === graph.version;
      if (!isSame) await giveUp(run, at, NOT_WATCHED);
    }
    return choice;
  }

  async function take(seen: Sighting): Promise<void> {
    const subject = rules.subjectOf(seen);
    const { issue, at, isOver } = subject;
    const choice = await chosenNow(at);
    // Seen without a graph it was not followed, so it is new again once a graph is chosen.
    if (!choice) lastSeen.delete(issue);
    const run = (await currentRun(subject)) ?? (choice && (await begin(subject, choice)));
    if (!run) return;
    if (!run.result) await goOn(run, seen, at);
    if (isOver && !run.closed) await write([{ entry: "closed", at, runId: run.began.runId }]);
  }

  /**
   * A match counts only while the log still holds the steps that made it one: they are followed
   * again, and at least one of them was seen being done.
   */
  async function prove(subject: PracticeSubject): Promise<void> {
    const matched = (await known()).concluded.filter(
      (run) => run.result?.result.kind === "matched" && isAbout(run, subject),
    );
    const open = matched.filter(({ began }) => !proven.has(began.runId));
    if (!open.length) return;
    const graph = await options.loadGraph(subject.graph.id, subject.graph.version);
    for (const run of open) {
      const isEnded = replay(graph, run)?.standing.kind === "ended";
      const isSeen = run.deeds.some(({ deed }) => deed.basis === "seen");
      if (isEnded && isSeen) proven.add(run.began.runId);
    }
  }

  /** After a failure nothing in memory is sure, so it is all read again from the log. */
  function forget(): void {
    history = null;
    following.clear();
    proven.clear();
  }

  /**
   * A run that is open while something of its issue was missed cannot be compared any more. That is
   * written at once and needs nothing but the log, so a restart does not hide it. Without an open
   * run it was missed before one began, and is no part of any.
   */
  async function writeMissed(): Promise<void> {
    const { runs } = await known();
    const spoiled = [...runs.values()].filter(
      ({ began, result }) => !result && missed.has(began.issue),
    );
    for (const run of spoiled)
      await giveUp(run, now().toISOString(), "Practice mode missed some of the work.");
    missed.clear();
  }

  /**
   * Every turn begins with this. What is in memory counts only while the log is still the file it
   * came from; otherwise all of it is read and checked again. What was missed and could not be
   * written down is tried once more, and nothing else is done before it is.
   */
  async function recall(): Promise<void> {
    if (!(await log.isAsLeft())) forget();
    if (missed.size) await writeMissed();
  }

  async function failed(issue: number, error: unknown): Promise<void> {
    forget();
    missed.add(issue);
    lastSeen.delete(issue);
    onProblem(error);
    // Often only one reading failed. When the log cannot be written either, the next turn tries.
    await recall().catch(forget);
  }

  /**
   * Takes its place behind what already waits, since a run of the issue may only begin there. All
   * that is dropped before anything else gets a place shares this one, so drops cannot pile up. Its
   * turn has not come yet, since nothing is dropped unless sightings before it still wait.
   */
  function drop(issue: number): void {
    if (dropped?.turn === tail) {
      dropped.issues.add(issue);
      return;
    }
    const issues = new Set([issue]);
    tail = tail
      .then(() => {
        for (const each of issues) missed.add(each);
        return recall();
      })
      .catch((error: unknown) => {
        forget();
        onProblem(error);
      });
    dropped = { issues, turn: tail };
  }

  /** Does something after everything seen so far, for whoever waits for its answer. */
  function inTurn<Result>(work: () => Promise<Result>): Promise<Result> {
    const done = tail.then(recall).then(work);
    tail = done.then(() => undefined, forget);
    return done;
  }

  /**
   * An issue that looks as before still may have been without anybody looking on in between. One
   * check does for every issue, so no more than one waits.
   */
  function checkChoice(): void {
    if (isCheckWaiting) return;
    isCheckWaiting = true;
    // Its turn has come, whatever becomes of it: the next look may ask again.
    void tail.then(() => (isCheckWaiting = false));
    inTurn(() => chosenNow(now().toISOString())).catch(onProblem);
  }

  return {
    see(seen) {
      try {
        const { issue } = rules.subjectOf(seen);
        const looks = JSON.stringify({ ...seen, at: null });
        if (lastSeen.get(issue) === looks) {
          checkChoice();
          return;
        }
        if (waiting >= MAX_WAITING) {
          drop(issue);
          return;
        }
        lastSeen.set(issue, looks);
        waiting += 1;
        tail = tail
          .then(recall)
          .then(() => take(seen))
          .catch((error: unknown) => failed(issue, error))
          .finally(() => {
            waiting -= 1;
          });
      } catch (error) {
        onProblem(error);
      }
    },
    lookAway() {
      inTurn(async () => {
        const { runs } = await known();
        const at = now().toISOString();
        for (const run of [...runs.values()].filter(({ result }) => !result))
          await giveUp(run, at, NOT_WATCHED);
      }).catch(onProblem);
    },
    report: () =>
      inTurn(async () => {
        const choice = await chosenNow(now().toISOString());
        const subject = choice && { graph: choice.graph, rules: rules.version };
        if (subject) await prove(subject);
        if (!(await log.isAsLeft())) throw new Error("The practice log changed meanwhile.");
        return { ...reportOf(await known(), { subject, paths: rules.paths, proven }), choice };
      }),
    settled: () => tail,
  };
}
