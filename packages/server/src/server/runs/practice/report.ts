import type { Deed } from "./follow.js";
import type { PracticeEntry, PracticeResult } from "./log.js";

/** How many issues in a row must match before the graph may do the work itself. */
export const MATCHES_NEEDED = 20;

type Began = Extract<PracticeEntry, { entry: "began" }>;

/** One issue as practice mode followed it, put together from the log. */
export interface PracticeRun {
  began: Began;
  deeds: { deed: Deed; at: string }[];
  met: string[];
  result: { result: PracticeResult; at: string } | null;
  closed: boolean;
}

/** Every run on record. */
export interface PracticeHistory {
  /** By their identifiers, in the order in which they began. */
  runs: Map<string, PracticeRun>;
  /**
   * Those with a result, in the order in which they got it. It is the order of the log and not of
   * the times in it, since a clock that was set back would put a difference before older matches.
   */
  concluded: PracticeRun[];
}

/** What the count is about. Any change to it means that earlier matches prove nothing about it. */
export interface PracticeSubject {
  graph: { id: string; version: number };
  rules: number;
}

export interface PracticeIssue {
  runId: string;
  issue: number;
  graph: { id: string; version: number };
  beganAt: string;
  endedAt: string | null;
  /** Null while the issue is under way. */
  result: PracticeResult | null;
  /** Steps that were not seen being done, but follow from what came after or exist only here. */
  notSeen: number;
}

export interface PracticeReport {
  subject: PracticeSubject | null;
  /** Different issues. One that was followed and matched twice proves no more than once. */
  matchedInARow: number;
  matchesNeeded: number;
  /** For each way an issue can go: how many of the matched issues went it. */
  paths: { path: string; issues: number }[];
  /** Newest first. */
  issues: PracticeIssue[];
}

const NOT_PROVEN = "The steps on record do not lead to the end of the graph.";

export function emptyHistory(): PracticeHistory {
  return { runs: new Map(), concluded: [] };
}

/**
 * Adds what one entry tells. A run has one result and nothing comes after its end, so an entry out
 * of its place means that the log was not written by practice mode, and none of it is believed.
 */
export function takeEntry({ runs, concluded }: PracticeHistory, entry: PracticeEntry): void {
  const { runId, at } = entry;
  const run = runs.get(runId);
  if (entry.entry === "began") {
    if (run) throw new Error(`The practice log is damaged: run ${runId} began twice.`);
    runs.set(runId, { began: entry, deeds: [], met: [], result: null, closed: false });
    return;
  }
  if (!run) throw new Error(`The practice log is damaged: run ${runId} never began.`);
  if (run.closed || (run.result && entry.entry !== "closed"))
    throw new Error(`The practice log is damaged: run ${runId} goes on after its end.`);
  switch (entry.entry) {
    case "did":
      run.deeds.push({ deed: entry.deed, at });
      break;
    case "met":
      run.met.push(entry.path);
      break;
    case "result":
      run.result = { result: entry.result, at };
      concluded.push(run);
      break;
    case "closed":
      run.closed = true;
      break;
  }
}

/** Throws as `takeEntry` would for any of the entries, and leaves the history as it is. */
export function checkEntries({ runs }: PracticeHistory, entries: readonly PracticeEntry[]): void {
  const trial = emptyHistory();
  for (const { runId } of entries) {
    const run = runs.get(runId);
    if (run) trial.runs.set(runId, { ...run, deeds: [...run.deeds], met: [...run.met] });
  }
  for (const entry of entries) takeEntry(trial, entry);
}

export function isAbout({ began }: PracticeRun, { graph, rules }: PracticeSubject): boolean {
  const sameGraph = began.graph.id === graph.id && began.graph.version === graph.version;
  return sameGraph && began.rules === rules;
}

/** A difference that speaks against the graph, and so starts the count again. */
function isAgainst({ result }: PracticeRun): boolean {
  return result?.result.kind === "different" && !result.result.intended;
}

/**
 * The matches since the last difference, counted back from the newest. An issue that could not be
 * compared, left early or differed on purpose neither counts nor starts the count again. An issue
 * followed on another version says nothing about this one, so a new version starts at none.
 */
function matchesInARow(
  concluded: readonly PracticeRun[],
  subject: PracticeSubject,
  proven: ReadonlySet<string>,
): PracticeRun[] {
  const about = concluded.filter((run) => isAbout(run, subject));
  return about
    .slice(about.findLastIndex(isAgainst) + 1)
    .filter(({ began, result }) => result?.result.kind === "matched" && proven.has(began.runId));
}

function countIssues(runs: readonly PracticeRun[]): number {
  return new Set(runs.map(({ began }) => began.issue)).size;
}

/**
 * The runs to forget so that no more than `limit` are kept: those with the oldest results, and
 * those whose issue is over before those whose issue is not. The last difference that speaks
 * against each graph stays however old it is, or the matches before it would count again.
 */
export function runsToForget({ runs, concluded }: PracticeHistory, limit: number): Set<string> {
  const spare = runs.size - limit;
  if (spare <= 0) return new Set();
  const lastAgainst = new Map<string, PracticeRun>();
  for (const run of concluded.filter(isAgainst)) {
    const { graph, rules } = run.began;
    lastAgainst.set(JSON.stringify([graph.id, graph.version, rules]), run);
  }
  const kept = new Set(lastAgainst.values());
  const forgettable = concluded
    .filter((run) => !kept.has(run))
    .toSorted((one, other) => Number(other.closed) - Number(one.closed));
  return new Set(forgettable.slice(0, spare).map(({ began }) => began.runId));
}

export interface ReportOptions {
  subject: PracticeSubject | null;
  paths: readonly string[];
  /** Matched runs about the subject whose steps were followed again and led to the end. */
  proven: ReadonlySet<string>;
}

export function reportOf(
  { runs, concluded }: PracticeHistory,
  { subject, paths, proven }: ReportOptions,
): PracticeReport {
  const matched = subject ? matchesInARow(concluded, subject, proven) : [];

  function resultOf(run: PracticeRun): PracticeResult | null {
    const result = run.result?.result ?? null;
    const isProven = !subject || !isAbout(run, subject) || proven.has(run.began.runId);
    return result?.kind === "matched" && !isProven
      ? { kind: "not-compared", why: NOT_PROVEN }
      : result;
  }

  return {
    subject,
    matchedInARow: countIssues(matched),
    matchesNeeded: MATCHES_NEEDED,
    paths: paths.map((path) => ({
      path,
      issues: countIssues(matched.filter((run) => run.met.includes(path))),
    })),
    issues: [...runs.values()].toReversed().map((run) => ({
      runId: run.began.runId,
      issue: run.began.issue,
      graph: run.began.graph,
      beganAt: run.began.at,
      endedAt: run.result?.at ?? null,
      result: resultOf(run),
      notSeen: run.deeds.filter(({ deed }) => deed.basis !== "seen").length,
    })),
  };
}
