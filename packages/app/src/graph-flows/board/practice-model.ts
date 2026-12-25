import type {
  GraphPracticeIssue,
  GraphPracticeProject,
  GraphPracticeReport,
} from "@getpaseo/protocol/graph-practice";

/** One version of a flow, as a project is told to practice with it. */
export type ChosenGraph = NonNullable<GraphPracticeProject["graph"]>;

/**
 * What may be asked of the Host for one project. `expected` is what the page showed as chosen, or
 * null for nothing. The Host changes nothing when something else is chosen by then.
 */
export type PracticeChoice = { graphId: string; expected: ChosenGraph | null } & (
  | { mode: "practice"; version: number }
  | { mode: "off" }
);

/** Whether a project already stands as it was asked to, as after the same request sent twice. */
export function standsAsAsked({ graph }: GraphPracticeProject, choice: PracticeChoice): boolean {
  if (choice.mode === "off") return !graph;
  return graph?.graphId === choice.graphId && graph.version === choice.version;
}

export type PracticeStanding =
  /** `behind`: a newer version of the flow is saved than the one it practices with. */
  | { kind: "here"; version: number; refused: boolean; behind: boolean }
  | { kind: "elsewhere"; graphId: string; refused: boolean }
  | { kind: "off"; refused: boolean }
  /** A state from a newer Host. What turning it on or off would do is not known here. */
  | { kind: "unknown" };

/** How the page showed a project: the flow chosen for it, and the newest version it could choose. */
export interface PracticeView {
  graph: ChosenGraph | null;
  newest: number | null;
}

/** Whether a yes still means what it was said to. */
export function sameView(now: PracticeView | null, then: PracticeView): boolean {
  return (
    now !== null &&
    now.newest === then.newest &&
    now.graph?.graphId === then.graph?.graphId &&
    now.graph?.version === then.graph?.version
  );
}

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

/** What a Host asks for. Its report says so too, and there is none for a flow it refused. */
export const MATCHES_NEEDED = 20;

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
