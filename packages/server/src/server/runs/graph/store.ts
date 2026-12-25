import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { link, lstat, mkdir, open, readdir, rm } from "node:fs/promises";
import path from "node:path";
import type { GraphSummary } from "@getpaseo/protocol/graphs";
import { z } from "zod";
import { syncDirectory } from "../record/store.js";
import { checkGraph, type GraphProblem } from "./checks.js";
import { graphSchema, stepsOf, whyGraphTooLarge, type SavedGraph } from "./schema.js";

/**
 * Saved graphs on disk: `graphs/<graphId>/v<N>.json`. A version is written once and never
 * changed, because a run keeps working from the version it started with.
 */

const NO_FOLLOW = constants.O_NOFOLLOW ?? 0;
/** Without waiting, so a pipe in place of a file is refused and not waited on for ever. */
const READ_FLAGS = constants.O_RDONLY | NO_FOLLOW | (constants.O_NONBLOCK ?? 0);
const CREATE_FLAGS = constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | NO_FOLLOW;
/** More than the largest graph takes, written with a line for each value. */
const MAX_FILE_BYTES = 16 * 1024 * 1024;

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

/** The draft names a version it was started from, and this Host has never had that version. */
export interface UnknownBase {
  kind: "unknown-base";
  newest: number | null;
}

export interface GraphStore {
  /**
   * Checks the graph and saves it as the next version. `draft` is a graph without its version.
   * Throws a ZodError when the draft is not a graph at all.
   */
  save(draft: unknown): Promise<SaveVerdict>;
  /**
   * As `save`, and only when `basedOn` is the newest version, or null and no version exists.
   */
  saveOver(
    basedOn: number | null,
    draft: unknown,
  ): Promise<SaveVerdict | NewerVersion | UnknownBase>;
  /** What `save` would refuse. Throws a ZodError as `save` does. */
  check(draft: unknown): Promise<GraphProblem[]>;
  load(id: string, version: number): Promise<SavedGraph>;
  latest(id: string): Promise<SavedGraph | null>;
  /** Oldest first. Empty when there is no such graph. */
  versions(id: string): Promise<number[]>;
  /**
   * The newest version of a graph as a list shows it. Null when there is no such graph. One that
   * cannot be read says so in `damage`: it never throws, or one graph would take the list with it.
   */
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
    /** Null when it is the directory that holds the versions. */
    readonly version: number | null,
    detail: string,
  ) {
    const what =
      version === null ? `directory of graph ${id}` : `file of graph ${id} version ${version}`;
    super(`The saved ${what} is damaged: ${detail}`);
    this.name = "GraphFileDamagedError";
  }
}

function hasCode(error: unknown, code: string): boolean {
  return error instanceof Error && "code" in error && error.code === code;
}

function idOf(draft: unknown): string {
  return z.looseObject({ id: graphId }).parse(draft).id;
}

/** Refused as the format refuses a draft, and before the format reads it. */
function refuseTooLarge(json: unknown): void {
  const message = whyGraphTooLarge(json);
  if (message) throw new z.ZodError([{ code: "custom", path: [], message }]);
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
  let lastSave: Promise<unknown> = Promise.resolve();

  function directoryOf(id: string): string {
    if (!graphId.safeParse(id).success) throw new GraphNotFoundError(id, null);
    return path.join(root, id);
  }

  /**
   * One save at a time, whichever graph it is of. The checks read other graphs, and two saves side
   * by side could each pass and together make two graphs that call each other.
   */
  function inTurn<T>(save: () => Promise<T>): Promise<T> {
    const result = lastSave.then(save);
    lastSave = result.catch(() => undefined);
    return result;
  }

  function fileOf(id: string, version: number): string {
    return path.join(directoryOf(id), `v${version}.json`);
  }

  /** Null when there is none. A link is never followed: a graph stays inside the store. */
  async function openDirectory(id: string): Promise<string | null> {
    const directory = directoryOf(id);
    try {
      if ((await lstat(directory)).isDirectory()) return directory;
    } catch (error) {
      if (hasCode(error, "ENOENT")) return null;
      throw error;
    }
    throw new GraphFileDamagedError(id, null, "it is a link or a file");
  }

  async function versionsOf(id: string): Promise<number[]> {
    const directory = await openDirectory(id);
    if (directory === null) return [];
    try {
      const names = await readdir(directory);
      return names
        .flatMap((name) => {
          const match = VERSION_FILE.exec(name);
          return match ? [Number(match[1])] : [];
        })
        .filter(Number.isSafeInteger)
        .toSorted((left, right) => left - right);
    } catch (error) {
      if (hasCode(error, "ENOENT")) return [];
      throw error;
    }
  }

  async function readVersion(id: string, version: number): Promise<string> {
    if ((await openDirectory(id)) === null) throw new GraphNotFoundError(id, version);
    try {
      const file = await open(fileOf(id, version), READ_FLAGS);
      try {
        const info = await file.stat();
        if (!info.isFile()) throw new GraphFileDamagedError(id, version, "it is not a file");
        if (info.size > MAX_FILE_BYTES) {
          throw new GraphFileDamagedError(id, version, "it is larger than any graph");
        }
        return await file.readFile("utf8");
      } finally {
        await file.close();
      }
    } catch (error) {
      if (hasCode(error, "ENOENT")) throw new GraphNotFoundError(id, version);
      if (hasCode(error, "ELOOP")) throw new GraphFileDamagedError(id, version, "it is a link");
      throw error;
    }
  }

  async function load(id: string, version: number): Promise<SavedGraph> {
    const text = await readVersion(id, version);
    let json: unknown;
    try {
      json = JSON.parse(text);
    } catch (error) {
      if (error instanceof SyntaxError) throw new GraphFileDamagedError(id, version, error.message);
      throw error;
    }
    const tooLarge = whyGraphTooLarge(json);
    if (tooLarge) throw new GraphFileDamagedError(id, version, tooLarge);
    const parsed = graphSchema.safeParse(json);
    if (!parsed.success) {
      // A file can hold thousands of mistakes, and the first is enough to say it is damaged.
      const [{ path: at, message }] = parsed.error.issues;
      throw new GraphFileDamagedError(id, version, `${at.join(".") || "graph"}: ${message}`);
    }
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
    refuseTooLarge(draft);
    const version = ((await versionsOf(idOf(draft))).at(-1) ?? 0) + 1;
    const graph = graphSchema.parse({ ...(draft as object), version });
    // Again with what the format filled in, so that whatever is saved can be read back.
    refuseTooLarge(graph);
    const known = await reachableFrom(graph);
    const problems = checkGraph(graph, {
      lookupGraph: (named) => known.get(named),
      actions,
      maxDepth,
    });
    return { graph, problems };
  }

  /**
   * Writes the whole file under another name first and then gives it the name of its version. A
   * save cut short by a full disk or a crash leaves no version behind, and can be made again.
   * Returns when it was written.
   */
  async function publish(graph: SavedGraph): Promise<Date> {
    const directory = directoryOf(graph.id);
    await mkdir(directory, { recursive: true, mode: 0o700 });
    const unfinished = path.join(directory, `.v${graph.version}.${randomUUID()}.tmp`);
    try {
      const file = await open(unfinished, CREATE_FLAGS, 0o600);
      let writtenAt: Date;
      try {
        await file.writeFile(`${JSON.stringify(graph, null, 2)}\n`);
        await file.sync();
        writtenAt = (await file.stat()).mtime;
      } finally {
        await file.close();
      }
      // A link, unlike a rename, fails when the version exists, so none is ever replaced.
      await link(unfinished, fileOf(graph.id, graph.version));
      for (const changed of [directory, root, home]) await syncDirectory(changed);
      return writtenAt;
    } finally {
      // One that cannot be removed does no harm: it does not have the name of a version.
      await rm(unfinished, { force: true }).catch(() => undefined);
    }
  }

  /** Call in turn, so no other save changes what the checks read before this one is on disk. */
  async function saveNext(draft: unknown): Promise<SaveVerdict> {
    const { graph, problems } = await examine(draft);
    if (problems.length) return { kind: "refused", problems };

    const { id, version } = graph;
    const savedAt = (await publish(graph)).toISOString();
    onSaved?.({ graphId: id, version, name: graph.name, savedAt });
    return { kind: "saved", graph };
  }

  return {
    async save(draft) {
      return inTurn(() => saveNext(draft));
    },
    async saveOver(basedOn, draft) {
      const id = idOf(draft);
      return inTurn(async () => {
        const newest = (await versionsOf(id)).at(-1) ?? null;
        if (basedOn === newest) return saveNext(draft);
        const isOlder =
          newest !== null &&
          (basedOn === null || (Number.isSafeInteger(basedOn) && basedOn > 0 && basedOn < newest));
        return isOlder
          ? { kind: "newer-version", version: newest }
          : { kind: "unknown-base", newest };
      });
    },
    async check(draft) {
      return (await examine(draft)).problems;
    },
    load,
    latest,
    versions: versionsOf,
    async summary(id) {
      const known: GraphSummary = { graphId: id, version: 0 };
      try {
        const newest = (await versionsOf(id)).at(-1);
        if (newest === undefined) return null;
        known.version = newest;
        known.savedAt = (await lstat(fileOf(id, newest))).mtime.toISOString();
        return { ...known, name: (await load(id, newest)).name };
      } catch (error) {
        if (error instanceof GraphNotFoundError) return null;
        return { ...known, damage: error instanceof Error ? error.message : String(error) };
      }
    },
    async ids() {
      try {
        const entries = await readdir(root, { withFileTypes: true });
        return (
          entries
            // A link is named too, so that its summary says what is wrong and it is not passed over.
            .filter((entry) => entry.isDirectory() || entry.isSymbolicLink())
            .filter((entry) => graphId.safeParse(entry.name).success)
            .map((entry) => entry.name)
            .toSorted()
        );
      } catch (error) {
        if (hasCode(error, "ENOENT")) return [];
        throw error;
      }
    },
  };
}
