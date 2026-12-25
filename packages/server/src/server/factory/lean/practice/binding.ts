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
import { writeFileAtomic } from "../../../atomic-file.js";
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
/** Everything seen of an issue waits behind this, and so does the owner's app. */
const TIME_LIMIT_MS = 1000;

export interface BoundProject {
  projectId: string;
  repository: string;
}

/** Practice is on only as asked for in every word. Anything else leaves it off, with the reason. */
export type BindingVerdict =
  | { kind: "none" }
  | { kind: "practice"; binding: GraphBinding }
  | { kind: "refused"; reason: string; binding?: GraphBinding };

const UNREADABLE_FILE = "The file of graph bindings cannot be read.";

/** Why a mode cannot be chosen. Only looking on exists. */
export function whyNotMode(mode: string): string {
  return `This Vorteo can only practice with a graph, and the mode is "${mode}".`;
}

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

  const inTime = <Value>(reading: Promise<Value>): Promise<Value> =>
    withTimeout(reading, TIME_LIMIT_MS, "The graph binding was not read in time.");

  function isMissing(): Promise<boolean> {
    return lstat(file).then(
      () => false,
      (error: unknown) => error instanceof Error && "code" in error && error.code === "ENOENT",
    );
  }

  /** "missing" only while there is no file. Whatever one holds that is no such file is unreadable. */
  async function readAll(): Promise<z.infer<typeof fileSchema> | "missing" | "unreadable"> {
    const read = await readBoundedRegularFile(file, MAX_FILE_BYTES);
    if (!read) return (await isMissing()) ? "missing" : "unreadable";
    try {
      return fileSchema.parse(JSON.parse(read.text));
    } catch {
      return "unreadable";
    }
  }

  /** Why a version of a graph cannot be practiced with. Null when it can. */
  async function whyNotUsable({ id, version }: GraphBinding["graph"]): Promise<string | null> {
    const graph = await loadGraph(id, version).catch((error: Error) => error);
    return graph instanceof Error ? graph.message : whyNotFollowable(graph);
  }

  async function whyRefused(
    { graph, mode, repository: boundTo }: z.infer<typeof bindingSchema>,
    repository: string,
  ): Promise<string | null> {
    if (mode !== "practice") return whyNotMode(mode);
    if (boundTo.toLowerCase() !== repository.toLowerCase())
      return `The graph was chosen while the project was ${boundTo}.`;
    return whyNotUsable(graph);
  }

  async function verdictOn({ projectId, repository }: BoundProject): Promise<BindingVerdict> {
    const saved = await readAll();
    if (saved === "missing") return { kind: "none" };
    if (saved === "unreadable") return { kind: "refused", reason: UNREADABLE_FILE };
    if (!Object.hasOwn(saved.projects, projectId)) return { kind: "none" };
    const entry = bindingSchema.safeParse(saved.projects[projectId]);
    if (!entry.success)
      return { kind: "refused", reason: "The project's graph binding cannot be read." };
    const { graph, setAt } = entry.data;
    const binding = { graph, setAt };
    const reason = await whyRefused(entry.data, repository);
    return reason === null ? { kind: "practice", binding } : { kind: "refused", reason, binding };
  }

  /**
   * Puts one project's entry in, or takes it out. A file that cannot be read is left as it is, and
   * so is one that could not be read afterwards. The caller waits for one change before it makes
   * the next, or the first would be lost.
   */
  async function change(
    projectId: string,
    entry: z.infer<typeof bindingSchema> | null,
  ): Promise<void> {
    const saved = await inTime(readAll());
    if (saved === "unreadable") throw new Error(UNREADABLE_FILE);
    const others = Object.entries(saved === "missing" ? {} : saved.projects).filter(
      ([id]) => id !== projectId,
    );
    const projects = Object.fromEntries(entry ? [...others, [projectId, entry]] : others);
    const text = `${JSON.stringify({ version: 1, projects }, null, 2)}\n`;
    if (Buffer.byteLength(text) > MAX_FILE_BYTES)
      throw new Error("The file of graph bindings would become too large to be read.");
    await writeFileAtomic(file, text);
  }

  return {
    /** Rejects when no answer comes in time. What is read after that is never looked at. */
    read: (project: BoundProject): Promise<BindingVerdict> => inTime(verdictOn(project)),
    whyNotUsable: (graph: GraphBinding["graph"]) => inTime(whyNotUsable(graph)),
    /** Written for practice and nothing else. Whether the graph can be used is asked before. */
    practice: ({ projectId, repository }: BoundProject, { graph, setAt }: GraphBinding) =>
      change(projectId, { repository, graph, mode: "practice", setAt }),
    remove: (projectId: string) => change(projectId, null),
  };
}
export type GraphBindings = ReturnType<typeof createGraphBindings>;
