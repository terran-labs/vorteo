import { constants, type BigIntStats } from "node:fs";
import { lstat, mkdir, open } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { writeFileAtomic } from "../../atomic-file.js";
import { runStartSchema } from "../record/moves.js";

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

/** A run's identifier names a directory that is deleted later, so it is read as strictly. */
const about = { at: z.string(), runId: runStartSchema.shape.runId };
const entrySchema = z.discriminatedUnion("entry", [
  z.strictObject({
    entry: z.literal("began"),
    ...about,
    repository: z.string(),
    issue: z.number().int().positive(),
    claim: z.string().nullable(),
    graph: z.strictObject({ id: z.string(), version: z.number().int().positive() }),
    /** When that graph was chosen for the project. Chosen again, it is another choice. */
    chosenAt: z.string(),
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
/** Without waiting, so a pipe in place of the file is refused and not waited on for ever. */
const READ_FLAGS = constants.O_RDONLY | NO_FOLLOW | (constants.O_NONBLOCK ?? 0);
const APPEND_FLAGS = constants.O_WRONLY | constants.O_APPEND | NO_FOLLOW;
/** Used when there was no log, so one that has appeared since is not written to unread. */
const CREATE_FLAGS = APPEND_FLAGS | constants.O_CREAT | constants.O_EXCL;
const NEWLINE = 0x0a;

/** Tells the file as it was last read or written from the same file once anything changed it. */
type Mark = string;
const NO_FILE: Mark = "no file";

function markOf({ dev, ino, size, mtimeNs, ctimeNs }: BigIntStats): Mark {
  return [dev, ino, size, mtimeNs, ctimeNs].join(":");
}

function isMissing(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "ENOENT";
}

/** Whatever is written or deleted here must be here, and a link would lead somewhere else. */
async function refuseLinks(places: string[]): Promise<void> {
  for (const place of places) {
    const isDirectory = await lstat(place).then(
      (seen) => seen.isDirectory(),
      (error: unknown) => {
        if (isMissing(error)) return true;
        throw error;
      },
    );
    if (!isDirectory) throw new Error(`Practice mode needs a directory of its own at ${place}.`);
  }
}

function lineOf(entry: PracticeEntry): string {
  return `${JSON.stringify(entry)}\n`;
}

export function createPracticeLog(directory: string) {
  const file = path.join(directory, "comparisons.jsonl");
  const places = [path.dirname(directory), directory, path.join(directory, "runs")];
  /** Null while it is not known what the file holds: before it is read, and after a failure. */
  let left: Mark | null = null;

  async function present(): Promise<Mark> {
    try {
      return markOf(await lstat(file, { bigint: true }));
    } catch (error) {
      if (isMissing(error)) return NO_FILE;
      throw error;
    }
  }

  async function read(): Promise<{ bytes: Buffer; mark: Mark }> {
    try {
      const handle = await open(file, READ_FLAGS);
      try {
        const before = await handle.stat({ bigint: true });
        if (!before.isFile()) throw new Error("The practice log is not a file.");
        const bytes = await handle.readFile();
        const mark = markOf(await handle.stat({ bigint: true }));
        if (mark !== markOf(before)) throw new Error("The practice log changed while it was read.");
        return { bytes, mark };
      } finally {
        await handle.close();
      }
    } catch (error) {
      if (isMissing(error)) return { bytes: Buffer.alloc(0), mark: NO_FILE };
      throw error;
    }
  }

  function parse(whole: Buffer): PracticeEntry[] {
    const lines: Buffer[] = [];
    for (let start = 0; start < whole.length; ) {
      const end = whole.indexOf(NEWLINE, start);
      lines.push(whole.subarray(start, end));
      start = end + 1;
    }
    // Fatal, since a lenient decoder would turn damaged bytes inside a string into a valid value.
    const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
    return lines.map((line, index) => {
      try {
        return entrySchema.parse(JSON.parse(decoder.decode(line)));
      } catch {
        throw new PracticeLogDamagedError(file, index + 1);
      }
    });
  }

  async function isAsLeft(): Promise<boolean> {
    await refuseLinks(places);
    return left !== null && left === (await present());
  }

  /** Puts another file in place of the one last read or written, and of no other. */
  async function rewrite(bytes: Buffer): Promise<void> {
    if (!(await isAsLeft())) throw new Error("Something else changed the practice log.");
    left = null;
    await writeFileAtomic(file, bytes);
    const written = await lstat(file, { bigint: true });
    if (written.size === BigInt(bytes.length)) left = markOf(written);
  }

  return {
    refuseLinks: () => refuseLinks(places),
    /** Whether the file still is what was last read or written here. Refuses links as well. */
    isAsLeft,
    /**
     * Gives every entry to `believe`, which throws when they cannot all be true. Only then is the
     * end of a line that a crash cut short removed, so a log that is damaged stays as it is found.
     */
    async load<Told>(believe: (entries: PracticeEntry[]) => Told): Promise<Told> {
      left = null;
      await refuseLinks(places);
      const { bytes, mark } = await read();
      const whole = bytes.subarray(0, bytes.lastIndexOf(NEWLINE) + 1);
      const told = believe(parse(whole));
      left = mark;
      if (whole.length < bytes.length) await rewrite(whole);
      return told;
    },
    /** Resolves once the entries are on disk. Refuses when something else changed the file. */
    async append(entries: readonly PracticeEntry[]): Promise<void> {
      await refuseLinks(places);
      if (!entries.length) return;
      // Read as `load` will read them, before a line is written that it would refuse.
      const bytes = Buffer.from(entries.map((entry) => lineOf(entrySchema.parse(entry))).join(""));
      const known = left;
      left = null;
      await mkdir(directory, { recursive: true, mode: 0o700 });
      const handle = await open(file, known === NO_FILE ? CREATE_FLAGS : APPEND_FLAGS, 0o600);
      try {
        const before = await handle.stat({ bigint: true });
        if (known !== NO_FILE && known !== markOf(before))
          throw new Error("Something else changed the practice log.");
        await handle.writeFile(bytes);
        await handle.sync();
        const after = await handle.stat({ bigint: true });
        // Anything more was written by somebody else in between, and has to be read first.
        if (after.size === before.size + BigInt(bytes.length)) left = markOf(after);
      } finally {
        await handle.close();
      }
    },
    replace: (entries: readonly PracticeEntry[]) =>
      rewrite(Buffer.from(entries.map(lineOf).join(""))),
  };
}
export type PracticeLog = ReturnType<typeof createPracticeLog>;
