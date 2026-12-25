import type {
  GraphPracticeIssue,
  GraphPracticeProject,
  GraphPracticeReport,
} from "@getpaseo/protocol/graph-practice";

/** What may be asked of the Host for one project. */
export type PracticeChoice =
  | { mode: "practice"; graphId: string; version: number }
  | { mode: "off"; graphId: string };

export type PracticeStanding =
  /** `behind`: a newer version of the flow is saved than the one it practices with. */
  | { kind: "here"; version: number; refused: boolean; behind: boolean }
  | { kind: "elsewhere"; graphId: string; refused: boolean }
  | { kind: "off"; refused: boolean }
  /** A state from a newer Host. What turning it on or off would do is not known here. */
  | { kind: "unknown" };

const KNOWN_STATES: ReadonlySet<string> = new Set(["practice", "off", "refused"]);

/** How a project stands towards one flow. A flow chosen and refused still is the one chosen. */
export function practiceStanding(
  { state, graph }: Pick<GraphPracticeProject, "state" | "graph">,
  flow: { id: string; newest: number | null },
): PracticeStanding {
  if (!KNOWN_STATES.has(state)) return { kind: "unknown" };
  const refused = state === "refused";
  if (state === "off" || !graph) return { kind: "off", refused };
  const { graphId, version } = graph;
  if (graphId !== flow.id) return { kind: "elsewhere", graphId, refused };
  return {
    kind: "here",
    version,
    refused,
    behind: flow.newest !== null && version < flow.newest,
  };
}

/** More dots than this would say no more than the words beside them. */
const MOST_DOTS = 50;

/** One dot for each issue that has to match, or none when their number makes no sense. */
export function streakDots({
  matchedInARow,
  matchesNeeded,
}: Pick<GraphPracticeReport, "matchedInARow" | "matchesNeeded">): boolean[] {
  if (!Number.isInteger(matchesNeeded) || matchesNeeded < 1 || matchesNeeded > MOST_DOTS) return [];
  return Array.from({ length: matchesNeeded }, (_, index) => index < matchedInARow);
}

/** Where an issue can be read, or null when the repository has no name GitHub could have given. */
export function issueUrl(repository: string, issue: number): string | null {
  return /^[\w.-]+\/[\w.-]+$/u.test(repository)
    ? `https://github.com/${repository}/issues/${issue}`
    : null;
}

/** What a difference is about. A commit is known by its first few letters, a plan by its name. */
export function subjectOf({
  on,
}: Pick<GraphPracticeIssue, "on">): { kind: "commit" | "other"; name: string } | null {
  if (!on) return null;
  return /^[\da-f]{40}$/iu.test(on)
    ? { kind: "commit", name: on.slice(0, 7) }
    : { kind: "other", name: on };
}
