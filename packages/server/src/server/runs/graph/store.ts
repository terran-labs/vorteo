import { constants } from "node:fs";
import { mkdir, open, readdir, stat } from "node:fs/promises";
import path from "node:path";
import type { GraphSummary } from "@getpaseo/protocol/graphs";
import { z } from "zod";
import { checkGraph, type GraphProblem } from "./checks.js";
import { graphSchema, stepsOf, type SavedGraph } from "./schema.js";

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

/** Somebody saved a version after the one the draft was started from. */
export interface NewerVersion {
  kind: "newer-version";
  version: number;
}

export interface GraphStore {
  /**
   * Checks the graph and saves it as the next version. `draft` is a graph without its version.
   * Throws a ZodError when the draft is not a graph at all.
   */
  save(draft: unknown): Promise<SaveVerdict>;
  /** As `save`, unless a version newer than `basedOn` exists. Null is for a graph not saved yet. */
  saveOver(basedOn: number | null, draft: unknown): Promise<SaveVerdict | NewerVersion>;
  /** What `save` would refuse. Throws a ZodError as `save` does. */
  check(draft: unknown): Promise<GraphProblem[]>;
  load(id: string, version: number): Promise<SavedGraph>;
  latest(id: string): Promise<SavedGraph | null>;
  /** Oldest first. Empty when there is no such graph. */
  versions(id: string): Promise<number[]>;
  /** The newest version of a graph as a list shows it. Null when there is no such graph. */
  summary(id: string): Promise<GraphSummary | null>;
  ids(): Promise<string[]>;
}

export interface GraphStoreOptions {
  home: string;
  /** Built-in actions a step may name, such as "merge". */
  actions: ReadonlySet<string>;
  maxDepth?: number;
  /** Told of every new version, once it is on disk. */
  onSaved?: (graph: GraphSummary) => void;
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

function idOf(draft: unknown): string {
  return z.looseObject({ id: graphId }).parse(draft).id;
}

/** Every saved graph a graph names in a step, at any depth of its items. */
function graphsNamedIn(graph: SavedGraph): string[] {
  return stepsOf(graph.items).flatMap(({ doer }) => (doer.by === "graph" ? [doer.graph] : []));
}

export function createGraphStore({
  home,
  actions,
  maxDepth,
  onSaved,
}: GraphStoreOptions): GraphStore {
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

  function fileOf(id: string, version: number): string {
    return path.join(directoryOf(id), `v${version}.json`);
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
    const filePath = fileOf(id, version);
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

  /** The draft as the version it would become, and what is wrong with it. */
  async function examine(draft: unknown): Promise<{ graph: SavedGraph; problems: GraphProblem[] }> {
    const version = ((await versionsOf(idOf(draft))).at(-1) ?? 0) + 1;
    const graph = graphSchema.parse({ ...(draft as object), version });
    const known = await reachableFrom(graph);
    const problems = checkGraph(graph, {
      lookupGraph: (named) => known.get(named),
      actions,
      maxDepth,
    });
    return { graph, problems };
  }

  /** Call in turn, so no other save takes the version in between. */
  async function saveNext(draft: unknown): Promise<SaveVerdict> {
    const { graph, problems } = await examine(draft);
    if (problems.length) return { kind: "refused", problems };

    const { id, version } = graph;
    await mkdir(directoryOf(id), { recursive: true, mode: 0o700 });
    const file = await open(fileOf(id, version), CREATE_FLAGS, 0o600);
    let savedAt: string;
    try {
      await file.writeFile(`${JSON.stringify(graph, null, 2)}\n`);
      await file.sync();
      savedAt = (await file.stat()).mtime.toISOString();
    } finally {
      await file.close();
    }
    onSaved?.({ graphId: id, version, name: graph.name, savedAt });
    return { kind: "saved", graph };
  }

  return {
    async save(draft) {
      return inTurn(idOf(draft), () => saveNext(draft));
    },
    async saveOver(basedOn, draft) {
      const id = idOf(draft);
      return inTurn(id, async () => {
        const newest = (await versionsOf(id)).at(-1) ?? 0;
        if (newest > (basedOn ?? 0)) return { kind: "newer-version", version: newest };
        return saveNext(draft);
      });
    },
    async check(draft) {
      return (await examine(draft)).problems;
    },
    load,
    latest,
    versions: versionsOf,
    async summary(id) {
      const version = (await versionsOf(id)).at(-1);
      if (version === undefined) return null;
      const savedAt = (await stat(fileOf(id, version))).mtime.toISOString();
      try {
        const { name } = await load(id, version);
        return { graphId: id, version, name, savedAt };
      } catch (error) {
        if (!(error instanceof GraphFileDamagedError)) throw error;
        return { graphId: id, version, savedAt, damage: error.message };
      }
    },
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
