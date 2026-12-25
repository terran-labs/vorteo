import { lstat } from "node:fs/promises";
import path from "node:path";
import {
  isTrouble,
  normalOutcomes,
  stepsOf,
  type SavedGraph,
} from "@getpaseo/protocol/saved-graph";
import { z } from "zod";
import { withTimeout } from "../../../../utils/promise-timeout.js";
import { readBoundedRegularFile } from "../../../bounded-file-read.js";
import { TOLD } from "./evidence.js";

/**
 * Which saved graph a project's issues are followed through. The file is this Host's own, apart
 * from Factory's policy in Git, and a Vorteo from before practice mode never reads it.
 */

const bindingSchema = z.strictObject({
  repository: z.string().min(1),
  graph: z.strictObject({ id: z.string().min(1), version: z.number().int().positive() }),
  mode: z.string(),
  setAt: z.string().min(1),
});

const fileSchema = z.strictObject({
  version: z.literal(1),
  projects: z.record(z.string(), z.unknown()),
});

/** The version of a saved graph that was chosen for a project, and when. */
export type GraphBinding = Pick<z.infer<typeof bindingSchema>, "graph" | "setAt">;

/** One entry for each project of a Host, so far more than there will ever be. */
const MAX_FILE_BYTES = 1024 * 1024;
/** Factory waits for this once when it starts, and has only a few seconds for all of its start. */
const TIME_LIMIT_MS = 1000;

export interface BoundProject {
  projectId: string;
  repository: string;
}

/** Practice is on only as asked for in every word. Anything else leaves it off, with the reason. */
export type BindingVerdict =
  | { kind: "none" }
  | { kind: "practice"; binding: GraphBinding }
  | { kind: "refused"; reason: string };

/** What the graph lacks for Factory's work to be followed through it. Null when it has it all. */
export function whyNotFollowable(graph: SavedGraph): string | null {
  const steps = stepsOf(graph.items);
  for (const [name, outcomes] of Object.entries(TOLD)) {
    const step = steps.find((each) => each.name === name);
    if (!step) return `The graph has no step "${name}".`;
    const known = new Set([...normalOutcomes(step), ...step.again]);
    // Trouble may come from any step, whether the graph makes something of it or not.
    const missing = outcomes.find((outcome) => !isTrouble(outcome) && !known.has(outcome));
    if (missing) return `The step "${name}" has no outcome "${missing}".`;
    const unknown = step.gives.find((value) => !(name === "Plan" && value === "files"));
    if (unknown) return `The step "${name}" must give "${unknown}", which Factory does not have.`;
  }
  return null;
}

export function createGraphBindings({
  home,
  loadGraph,
}: {
  home: string;
  loadGraph(id: string, version: number): Promise<SavedGraph>;
}) {
  const file = path.join(home, "factory", "graph-bindings.json");
  const refused = (reason: string): BindingVerdict => ({ kind: "refused", reason });

  function isMissing(): Promise<boolean> {
    return lstat(file).then(
      () => false,
      (error: unknown) => error instanceof Error && "code" in error && error.code === "ENOENT",
    );
  }

  /** Null when nobody has chosen a graph on this Host. Undefined when the file cannot be read. */
  async function readAll(): Promise<unknown> {
    const read = await readBoundedRegularFile(file, MAX_FILE_BYTES);
    if (!read) return (await isMissing()) ? null : undefined;
    try {
      return JSON.parse(read.text);
    } catch {
      return undefined;
    }
  }

  async function verdictOn({ projectId, repository }: BoundProject): Promise<BindingVerdict> {
    const saved = await readAll();
    if (saved === null) return { kind: "none" };
    const all = fileSchema.safeParse(saved);
    if (!all.success) return refused("The file of graph bindings cannot be read.");
    if (!Object.hasOwn(all.data.projects, projectId)) return { kind: "none" };
    const entry = bindingSchema.safeParse(all.data.projects[projectId]);
    if (!entry.success) return refused("The project's graph binding cannot be read.");
    const { graph: named, mode, repository: boundTo, setAt } = entry.data;
    if (mode !== "practice")
      return refused(`This Vorteo can only practice with a graph, and the mode is "${mode}".`);
    if (boundTo.toLowerCase() !== repository.toLowerCase())
      return refused(`The graph was chosen while the project was ${boundTo}.`);
    const graph = await loadGraph(named.id, named.version).catch((error: Error) => error);
    if (graph instanceof Error) return refused(graph.message);
    const lacking = whyNotFollowable(graph);
    return lacking ? refused(lacking) : { kind: "practice", binding: { graph: named, setAt } };
  }

  return {
    /** Rejects when no answer comes in time. What is read after that is never looked at. */
    read: (project: BoundProject): Promise<BindingVerdict> =>
      withTimeout(verdictOn(project), TIME_LIMIT_MS, "The graph binding was not read in time."),
  };
}
export type GraphBindings = ReturnType<typeof createGraphBindings>;
