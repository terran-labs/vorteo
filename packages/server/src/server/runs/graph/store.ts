import { constants } from "node:fs";
import { mkdir, open, readdir } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { checkGraph, type GraphProblem } from "./checks.js";
import { graphSchema, type SavedGraph } from "./schema.js";

/**
 * Saved graphs on disk: `graphs/<graphId>/v<N>.json`. A version is written once and never
 * changed, because a run keeps working from the version it started with.
 */

const NO_FOLLOW = constants.O_NOFOLLOW ?? 0;
const READ_FLAGS = constants.O_RDONLY | NO_FOLLOW;
/** Fails when the file exists, so two saves can never share a version. */
const CREATE_FLAGS = constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | NO_FOLLOW;

const graphId = graphSchema.shape.id;
const VERSION_FILE = /^v([1-9]\d*)\.json$/u;

export type SaveVerdict =
  | { kind: "saved"; graph: SavedGraph }
  | { kind: "refused"; problems: GraphProblem[] };

export interface GraphStore {
  /**
   * Checks the graph and saves it as the next version. `draft` is a graph without its version.
   * Throws a ZodError when the draft is not a graph at all.
   */
  save(draft: unknown): Promise<SaveVerdict>;
  load(id: string, version: number): Promise<SavedGraph>;
  latest(id: string): Promise<SavedGraph | null>;
  ids(): Promise<string[]>;
}

export interface GraphStoreOptions {
  home: string;
  /** Built-in actions a step may name, such as "merge". */
  actions: ReadonlySet<string>;
  maxDepth?: number;
}

export class GraphNotFoundError extends Error {
  constructor(
    readonly id: string,
    readonly version: number | null,
  ) {
    super(
      `Graph ${JSON.stringify(id)}${version === null ? "" : ` version ${version}`} is not saved.`,
    );
    this.name = "GraphNotFoundError";
  }
}

export class GraphFileDamagedError extends Error {
  constructor(
    readonly id: string,
    readonly version: number,
    detail: string,
  ) {
    super(`The saved file of graph ${id} version ${version} is damaged: ${detail}`);
    this.name = "GraphFileDamagedError";
  }
}

function hasCode(error: unknown, code: string): boolean {
  return error instanceof Error && "code" in error && error.code === code;
}

/** Every saved graph a graph names in a step, at any depth of its items. */
function graphsNamedIn(graph: SavedGraph): string[] {
  const named: string[] = [];
  const visit = (items: SavedGraph["items"]): void => {
    for (const item of items) {
      if (item.kind === "step") {
        if (item.doer.by === "graph") named.push(item.doer.graph);
      } else if (item.kind === "choose") {
        for (const chosen of item.paths) visit(chosen.items);
      } else if (item.kind === "together") {
        for (const side of item.sides) visit(side.items);
      } else if (item.kind !== "end") {
        visit(item.items);
      }
    }
  };
  visit(graph.items);
  return named;
}

export function createGraphStore({ home, actions, maxDepth }: GraphStoreOptions): GraphStore {
  const root = path.join(home, "graphs");
  const saving = new Map<string, Promise<void>>();

  function directoryOf(id: string): string {
    if (!graphId.safeParse(id).success) throw new GraphNotFoundError(id, null);
    return path.join(root, id);
  }

  function inTurn<T>(id: string, action: () => Promise<T>): Promise<T> {
    const result = (saving.get(id) ?? Promise.resolve()).then(action);
    const settled = result.then(
      () => undefined,
      () => undefined,
    );
    saving.set(id, settled);
    void settled.then(() => {
      if (saving.get(id) === settled) saving.delete(id);
      return undefined;
    });
    return result;
  }

  async function versionsOf(id: string): Promise<number[]> {
    try {
      const names = await readdir(directoryOf(id));
      return names
        .flatMap((name) => {
          const match = VERSION_FILE.exec(name);
          return match ? [Number(match[1])] : [];
        })
        .toSorted((left, right) => left - right);
    } catch (error) {
      if (hasCode(error, "ENOENT")) return [];
      throw error;
    }
  }

  async function load(id: string, version: number): Promise<SavedGraph> {
    const filePath = path.join(directoryOf(id), `v${version}.json`);
    let text: string;
    try {
      const file = await open(filePath, READ_FLAGS);
      try {
        text = await file.readFile("utf8");
      } finally {
        await file.close();
      }
    } catch (error) {
      if (hasCode(error, "ENOENT")) throw new GraphNotFoundError(id, version);
      throw error;
    }
    let json: unknown;
    try {
      json = JSON.parse(text);
    } catch (error) {
      if (error instanceof SyntaxError) throw new GraphFileDamagedError(id, version, error.message);
      throw error;
    }
    const parsed = graphSchema.safeParse(json);
    if (!parsed.success) throw new GraphFileDamagedError(id, version, parsed.error.message);
    if (parsed.data.id !== id || parsed.data.version !== version) {
      throw new GraphFileDamagedError(id, version, "it holds another graph or version");
    }
    return parsed.data;
  }

  async function latest(id: string): Promise<SavedGraph | null> {
    const newest = (await versionsOf(id)).at(-1);
    return newest === undefined ? null : load(id, newest);
  }

  /** The newest version of every graph the draft can reach, for the save checks to look up. */
  async function reachableFrom(draft: SavedGraph): Promise<Map<string, SavedGraph>> {
    const found = new Map<string, SavedGraph>([[draft.id, draft]]);
    const waiting = graphsNamedIn(draft);
    for (let id = waiting.pop(); id !== undefined; id = waiting.pop()) {
      if (found.has(id) || !graphId.safeParse(id).success) continue;
      const graph = await latest(id);
      if (!graph) continue;
      found.set(id, graph);
      waiting.push(...graphsNamedIn(graph));
    }
    return found;
  }

  async function saveNext(draft: unknown): Promise<SaveVerdict> {
    const { id } = z.looseObject({ id: graphId }).parse(draft);
    const version = ((await versionsOf(id)).at(-1) ?? 0) + 1;
    const graph = graphSchema.parse({ ...(draft as object), version });
    const known = await reachableFrom(graph);
    const problems = checkGraph(graph, {
      lookupGraph: (named) => known.get(named),
      actions,
      maxDepth,
    });
    if (problems.length) return { kind: "refused", problems };

    const directory = directoryOf(id);
    await mkdir(directory, { recursive: true, mode: 0o700 });
    const file = await open(path.join(directory, `v${version}.json`), CREATE_FLAGS, 0o600);
    try {
      await file.writeFile(`${JSON.stringify(graph, null, 2)}\n`);
      await file.sync();
    } finally {
      await file.close();
    }
    return { kind: "saved", graph };
  }

  return {
    async save(draft) {
      const { id } = z.looseObject({ id: graphId }).parse(draft);
      return inTurn(id, () => saveNext(draft));
    },
    load,
    latest,
    async ids() {
      try {
        const entries = await readdir(root, { withFileTypes: true });
        return entries
          .filter((entry) => entry.isDirectory() && graphId.safeParse(entry.name).success)
          .map((entry) => entry.name)
          .toSorted();
      } catch (error) {
        if (hasCode(error, "ENOENT")) return [];
        throw error;
      }
    },
  };
}
