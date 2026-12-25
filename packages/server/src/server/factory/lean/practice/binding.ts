import { readFile } from "node:fs/promises";
import path from "node:path";
import {
  isTrouble,
  normalOutcomes,
  stepsOf,
  type SavedGraph,
} from "@getpaseo/protocol/saved-graph";
import { z } from "zod";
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

export type GraphBinding = Pick<z.infer<typeof bindingSchema>, "graph">;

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

  async function readAll(): Promise<unknown> {
    try {
      return JSON.parse(await readFile(file, "utf8"));
    } catch (error) {
      if (error instanceof Error && "code" in error && error.code === "ENOENT") return null;
      if (error instanceof SyntaxError) return undefined;
      throw error;
    }
  }

  return {
    async read({
      projectId,
      repository,
    }: {
      projectId: string;
      repository: string;
    }): Promise<BindingVerdict> {
      const saved = await readAll();
      if (saved === null) return { kind: "none" };
      const all = fileSchema.safeParse(saved);
      if (!all.success) return refused("The file of graph bindings cannot be read.");
      if (!Object.hasOwn(all.data.projects, projectId)) return { kind: "none" };
      const entry = bindingSchema.safeParse(all.data.projects[projectId]);
      if (!entry.success) return refused("The project's graph binding cannot be read.");
      const { graph: named, mode, repository: boundTo } = entry.data;
      if (mode !== "practice")
        return refused(`This Vorteo can only practice with a graph, and the mode is "${mode}".`);
      if (boundTo.toLowerCase() !== repository.toLowerCase())
        return refused(`The graph was chosen while the project was ${boundTo}.`);
      const graph = await loadGraph(named.id, named.version).catch((error: Error) => error);
      if (graph instanceof Error) return refused(graph.message);
      const lacking = whyNotFollowable(graph);
      return lacking ? refused(lacking) : { kind: "practice", binding: { graph: named } };
    },
  };
}
export type GraphBindings = ReturnType<typeof createGraphBindings>;
