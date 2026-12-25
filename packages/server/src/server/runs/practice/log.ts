import { constants } from "node:fs";
import { mkdir, open, readFile } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { writeFileAtomic } from "../../atomic-file.js";

/**
 * What practice mode has seen and concluded for one project, one entry per line. It is written
 * before a run's record, and the record is filled up from it, so a crash between the two loses
 * nothing and repeats nothing.
 */

const deedSchema = z.strictObject({
  step: z.string().nullable(),
  outcome: z.string(),
  on: z.string().nullable(),
  thread: z.string().nullable(),
  values: z.record(z.string(), z.union([z.string(), z.array(z.string())])),
  basis: z.enum(["seen", "inferred", "graph-only", "carried-over"]),
});

const resultSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("matched") }),
  z.strictObject({
    kind: z.literal("different"),
    /** "order": another step was done than the graph had open. "position": they wait for different things. */
    by: z.enum(["order", "position"]),
    did: z.string(),
    wanted: z.string(),
    on: z.string().nullable(),
    /** The graph is meant to differ here, so it says nothing against it. */
    intended: z.boolean(),
  }),
  z.strictObject({ kind: z.literal("not-compared"), why: z.string() }),
  z.strictObject({ kind: z.literal("left-early") }),
]);
export type PracticeResult = z.infer<typeof resultSchema>;

const about = { at: z.string(), runId: z.string() };
const entrySchema = z.discriminatedUnion("entry", [
  z.strictObject({
    entry: z.literal("began"),
    ...about,
    repository: z.string(),
    issue: z.number().int().positive(),
    claim: z.string().nullable(),
    graph: z.strictObject({ id: z.string(), version: z.number().int().positive() }),
    /** The version of the rules that read what was done. */
    rules: z.number().int().positive(),
  }),
  z.strictObject({ entry: z.literal("did"), ...about, deed: deedSchema }),
  /** The issue went a way worth seeing at least once, such as a failed check. */
  z.strictObject({ entry: z.literal("met"), ...about, path: z.string() }),
  z.strictObject({ entry: z.literal("result"), ...about, result: resultSchema }),
  /** The issue was merged or given back, so whatever comes next for it is a new run. */
  z.strictObject({ entry: z.literal("closed"), ...about }),
]);
export type PracticeEntry = z.infer<typeof entrySchema>;

export class PracticeLogDamagedError extends Error {
  constructor(
    readonly file: string,
    readonly line: number,
  ) {
    super(`The practice log is damaged at line ${line}.`);
    this.name = "PracticeLogDamagedError";
  }
}

const NO_FOLLOW = constants.O_NOFOLLOW ?? 0;
const APPEND_FLAGS = constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT | NO_FOLLOW;

function lineOf(entry: PracticeEntry): string {
  return `${JSON.stringify(entry)}\n`;
}

export function createPracticeLog(directory: string) {
  const file = path.join(directory, "comparisons.jsonl");

  async function read(): Promise<string> {
    try {
      return await readFile(file, "utf8");
    } catch (error) {
      if (error instanceof Error && "code" in error && error.code === "ENOENT") return "";
      throw error;
    }
  }

  return {
    /** Every entry. The end of a line that a crash cut short is removed first. */
    async load(): Promise<PracticeEntry[]> {
      const text = await read();
      const whole = text.slice(0, text.lastIndexOf("\n") + 1);
      if (whole.length < text.length) await writeFileAtomic(file, whole);
      const lines = whole.split("\n").slice(0, -1);
      return lines.map((line, index) => {
        try {
          return entrySchema.parse(JSON.parse(line));
        } catch {
          throw new PracticeLogDamagedError(file, index + 1);
        }
      });
    },
    /** Resolves once the entries are on disk. */
    async append(entries: readonly PracticeEntry[]): Promise<void> {
      if (!entries.length) return;
      await mkdir(directory, { recursive: true, mode: 0o700 });
      const handle = await open(file, APPEND_FLAGS, 0o600);
      try {
        await handle.writeFile(entries.map(lineOf).join(""));
        await handle.sync();
      } finally {
        await handle.close();
      }
    },
    async replace(entries: readonly PracticeEntry[]): Promise<void> {
      await writeFileAtomic(file, entries.map(lineOf).join(""));
    },
  };
}
export type PracticeLog = ReturnType<typeof createPracticeLog>;
