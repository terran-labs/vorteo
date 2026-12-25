import type { GraphPracticeIssue, GraphPracticeProject } from "@getpaseo/protocol/graph-practice";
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
  /** What whoever asks believes is chosen now, null for nothing. Absent when they do not say. */
  expected?: { graphId: string; version: number } | null;
}

export type PracticeAnswer =
  | { kind: "done"; project: GraphPracticeProject }
  /** Another graph is chosen than was expected. Nothing was changed. */
  | { kind: "changed"; reason: string; project: GraphPracticeProject }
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
    { graph, setAt }: GraphBinding,
  ): Promise<Pick<GraphPracticeProject, "report" | "reportError"> | "chosen anew"> {
    try {
      const { matchedInARow, matchesNeeded, paths, issues, choice } = await withTimeout(
        practice.report(project),
        REPORT_LIMIT_MS,
        "The practice report was not ready in time.",
      );
      const isSame =
        choice?.setAt === setAt &&
        choice.graph.id === graph.id &&
        choice.graph.version === graph.version;
      if (!isSame) return "chosen anew";
      const followed = issues.filter((each) => each.graph.id === graph.id).map(issueOf);
      return { report: { matchedInARow, matchesNeeded, paths, issues: followed } };
    } catch (error) {
      return { reportError: error instanceof Error ? error.message : String(error) };
    }
  }

  /**
   * The choice is read before the report. One that changed in between is read again, or a version
   * would be shown with the matches of another.
   */
  async function describe(
    project: BoundProject,
    graphId: string,
    triesLeft = 2,
  ): Promise<GraphPracticeProject> {
    const verdict = await practice.binding(project);
    if (verdict.kind === "none") return { ...project, state: "off" };
    const about = { ...project, state: verdict.kind, ...chosen(verdict.binding) };
    if (verdict.kind === "refused") return { ...about, reason: verdict.reason };
    if (verdict.binding.graph.id !== graphId) return about;
    const found = await reportOn(project, verdict.binding);
    if (found !== "chosen anew") return { ...about, ...found };
    if (triesLeft > 0) return describe(project, graphId, triesLeft - 1);
    return { ...about, reportError: "The graph was chosen anew while the report was made." };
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

  /**
   * A page may be old when its button is pressed. What another app chose since would be replaced
   * without anybody having been asked about it.
   */
  async function whyNotAsExpected(
    project: BoundProject,
    expected: Exclude<PracticeChange["expected"], undefined>,
  ): Promise<{ kind: "refused" | "changed"; reason: string } | null> {
    const now = await practice.binding(project);
    // Something is chosen or may be, and nobody can say what.
    if (now.kind === "refused" && !now.binding) return { kind: "refused", reason: now.reason };
    const graph = now.kind === "none" ? undefined : now.binding?.graph;
    if (graph?.id === expected?.graphId && graph?.version === expected?.version) return null;
    const reason = "Practice mode of this project was changed meanwhile, so nothing was done.";
    return { kind: "changed", reason };
  }

  async function change(asked: PracticeChange): Promise<PracticeAnswer> {
    const { projectId, graphId, mode, expected } = asked;
    if (mode !== "practice" && mode !== "off") return { kind: "refused", reason: whyNotMode(mode) };
    const project = (await projects()).find((each) => each.projectId === projectId);
    if (!project) return { kind: "refused", reason: "Factory does not work on this project here." };
    const other = expected === undefined ? null : await whyNotAsExpected(project, expected);
    if (other?.kind === "changed") return { ...other, project: await describe(project, graphId) };
    const reason =
      other?.reason ?? (await (mode === "practice" ? turnOn : turnOff)(project, asked));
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
