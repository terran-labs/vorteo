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

/** What the count is about. Any change to it means that earlier matches prove nothing about it. */
export interface PracticeSubject {
  graph: { id: string; version: number };
  rules: number;
}

export interface PracticeIssue {
  runId: string;
  issue: number;
  beganAt: string;
  endedAt: string | null;
  /** Null while the issue is under way. */
  result: PracticeResult | null;
  /** Steps that were not seen being done, but follow from what came after or exist only here. */
  notSeen: number;
}

export interface PracticeReport {
  subject: PracticeSubject | null;
  matchedInARow: number;
  matchesNeeded: number;
  /** For each way an issue can go: how many of the matched issues went it. */
  paths: { path: string; issues: number }[];
  /** Newest first. */
  issues: PracticeIssue[];
}

/** Adds what one entry tells to the runs known so far. */
export function takeEntry(runs: Map<string, PracticeRun>, entry: PracticeEntry): void {
  const { runId, at } = entry;
  if (entry.entry === "began") {
    runs.set(runId, { began: entry, deeds: [], met: [], result: null, closed: false });
    return;
  }
  const run = runs.get(runId);
  if (!run) throw new Error(`Practice run ${runId} never began.`);
  switch (entry.entry) {
    case "did":
      run.deeds.push({ deed: entry.deed, at });
      break;
    case "met":
      run.met.push(entry.path);
      break;
    case "result":
      run.result = { result: entry.result, at };
      break;
    case "closed":
      run.closed = true;
      break;
  }
}

function isAbout({ began }: PracticeRun, { graph, rules }: PracticeSubject): boolean {
  const sameGraph = began.graph.id === graph.id && began.graph.version === graph.version;
  return sameGraph && began.rules === rules;
}

/**
 * The matches since the last difference, counted back from the newest. An issue that could not be
 * compared, left early or differed on purpose neither counts nor starts the count again. An issue
 * followed on another version says nothing about this one, so a new version starts at none.
 */
function matchesInARow(runs: PracticeRun[], subject: PracticeSubject): PracticeRun[] {
  const ended = runs.filter((run) => run.result !== null && isAbout(run, subject));
  ended.sort((one, other) => (one.result?.at ?? "").localeCompare(other.result?.at ?? ""));
  const matched: PracticeRun[] = [];
  for (const run of ended.toReversed()) {
    const result = run.result?.result;
    if (result?.kind === "different" && !result.intended) break;
    if (result?.kind === "matched") matched.push(run);
  }
  return matched;
}

export function reportOf(
  runs: Iterable<PracticeRun>,
  { subject, paths }: { subject: PracticeSubject | null; paths: readonly string[] },
): PracticeReport {
  const all = [...runs];
  const matched = subject ? matchesInARow(all, subject) : [];
  return {
    subject,
    matchedInARow: matched.length,
    matchesNeeded: MATCHES_NEEDED,
    paths: paths.map((path) => ({
      path,
      issues: matched.filter((run) => run.met.includes(path)).length,
    })),
    issues: all.toReversed().map(({ began, deeds, result }) => ({
      runId: began.runId,
      issue: began.issue,
      beganAt: began.at,
      endedAt: result?.at ?? null,
      result: result?.result ?? null,
      notSeen: deeds.filter(({ deed }) => deed.basis !== "seen").length,
    })),
  };
}
