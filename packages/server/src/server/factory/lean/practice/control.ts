import type {
  GraphPracticeIssue,
  GraphPracticeProject,
  GraphPracticeReport,
} from "@getpaseo/protocol/graph-practice";
import { withTimeout } from "../../../../utils/promise-timeout.js";
import type { PracticeResult } from "../../../runs/practice/log.js";
import type { PracticeIssue } from "../../../runs/practice/report.js";
import { whyNotMode, type BoundProject, type GraphBinding } from "./binding.js";
import type { FactoryPractice } from "./observer.js";

/** A report waits for what was seen before it. Nobody who asks waits longer than this. */
const REPORT_LIMIT_MS = 10_000;

/** What the owner may ask of practice mode: how it goes, and to turn it on or off. */
export interface PracticeControl {
  /** Every project that could practice with the graph, with the report of those that do. */
  show(graphId: string): Promise<GraphPracticeProject[]>;
  set(change: PracticeChange): Promise<PracticeAnswer>;
  /** Tells of a project whose choice or report has changed. Returns the way to stop. */
  onChange(listener: (projectId: string) => void): () => void;
}

export interface PracticeChange {
  projectId: string;
  graphId: string;
  version?: number;
  mode: string;
}

export type PracticeAnswer =
  | { kind: "done"; project: GraphPracticeProject }
  | { kind: "refused"; reason: string };

export interface PracticeControlOptions {
  practice: FactoryPractice;
  /** The projects of this Host whose issues Lean Factory works on, paused ones included. */
  projects(): Promise<BoundProject[]>;
}

type ResultFields = Omit<GraphPracticeIssue, "runId" | "issue" | "graphVersion" | "beganAt">;

function resultOf(result: PracticeResult | null): ResultFields {
  if (!result) return { result: "under-way" };
  if (result.kind === "not-compared") return { result: result.kind, reason: result.why };
  if (result.kind !== "different") return { result: result.kind };
  const { kind, did, wanted, by, on, intended } = result;
  return { result: kind, did, wanted, foundBy: by, ...(on === null ? {} : { on }), intended };
}

function issueOf({ runId, issue, graph, beganAt, endedAt, result, notSeen }: PracticeIssue) {
  return {
    runId,
    issue,
    graphVersion: graph.version,
    beganAt,
    ...(endedAt === null ? {} : { endedAt }),
    ...resultOf(result),
    stepsNotSeen: notSeen,
  };
}

function chosen(binding: GraphBinding | undefined): Pick<GraphPracticeProject, "graph" | "since"> {
  if (!binding) return {};
  const { graph, setAt } = binding;
  return { graph: { graphId: graph.id, version: graph.version }, since: setAt };
}

export function createPracticeControl({
  practice,
  projects,
}: PracticeControlOptions): PracticeControl {
  /** Changes are made one after another, so what is on and what is written stay the same. */
  let tail: Promise<unknown> = Promise.resolve();

  async function reportOn(
    project: BoundProject,
    graphId: string,
  ): Promise<Pick<GraphPracticeProject, "report" | "reportError">> {
    try {
      const { matchedInARow, matchesNeeded, paths, issues } = await withTimeout(
        practice.report(project),
        REPORT_LIMIT_MS,
        "The practice report was not ready in time.",
      );
      const followed = issues.filter(({ graph }) => graph.id === graphId).map(issueOf);
      const report: GraphPracticeReport = { matchedInARow, matchesNeeded, paths, issues: followed };
      return { report };
    } catch (error) {
      return { reportError: error instanceof Error ? error.message : String(error) };
    }
  }

  async function describe(project: BoundProject, graphId: string): Promise<GraphPracticeProject> {
    const verdict = await practice.binding(project);
    if (verdict.kind === "none") return { ...project, state: "off" };
    const { kind: state, binding } = verdict;
    const about = { ...project, state, ...chosen(binding) };
    if (verdict.kind === "refused") return { ...about, reason: verdict.reason };
    return binding?.graph.id === graphId
      ? { ...about, ...(await reportOn(project, graphId)) }
      : about;
  }

  /** Why nothing was changed, or null once it was. */
  async function turnOn(
    project: BoundProject,
    { graphId, version }: PracticeChange,
  ): Promise<string | null> {
    if (version === undefined) return "Choose which version of the graph to practice with.";
    const graph = { id: graphId, version };
    const refusal = await practice.whyNotUsable(graph);
    if (refusal === null) await practice.turnOn(project, graph);
    return refusal;
  }

  async function turnOff(
    project: BoundProject,
    { graphId }: PracticeChange,
  ): Promise<string | null> {
    const now = await practice.binding(project);
    if (now.kind === "none") return null;
    if (now.kind === "refused" && !now.binding) return now.reason;
    // The page that asks may be old, and the project may have been given another graph since.
    if (now.binding?.graph.id !== graphId) return "The project does not practice with this graph.";
    await practice.turnOff(project);
    return null;
  }

  async function change(asked: PracticeChange): Promise<PracticeAnswer> {
    const { projectId, graphId, mode } = asked;
    if (mode !== "practice" && mode !== "off") return { kind: "refused", reason: whyNotMode(mode) };
    const project = (await projects()).find((each) => each.projectId === projectId);
    if (!project) return { kind: "refused", reason: "Factory does not work on this project here." };
    const reason = await (mode === "practice" ? turnOn : turnOff)(project, asked);
    return reason === null
      ? { kind: "done", project: await describe(project, graphId) }
      : { kind: "refused", reason };
  }

  return {
    show: async (graphId) =>
      Promise.all((await projects()).map((project) => describe(project, graphId))),
    set(asked) {
      const answer = tail.then(() => change(asked));
      tail = answer.catch(() => undefined);
      return answer;
    },
    onChange: practice.onChange,
  };
}
