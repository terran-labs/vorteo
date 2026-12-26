import { constants } from "node:fs";
import { lstat, mkdir, open, readdir, rm, type FileHandle } from "node:fs/promises";
import path from "node:path";
import { writeJsonFileAtomic } from "../../atomic-file.js";
import {
  moveSchema,
  RUN_RECORD_FORMAT_VERSION,
  runStartSchema,
  ticketSchema,
  type Move,
  type MoveBody,
  type RunStart,
  type Ticket,
} from "./moves.js";

const NEWLINE = 0x0a;

/** A link in place of a record file is never followed: the record stays inside its run. */
const NO_FOLLOW = constants.O_NOFOLLOW ?? 0;
const READ_FLAGS = constants.O_RDONLY | NO_FOLLOW;
const APPEND_FLAGS = constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT | NO_FOLLOW;

export interface RunRecord {
  start: RunStart;
  moves: Move[];
  /**
   * The last line has no end: a crash cut the write short, so nobody was told the move was made.
   * It is not in `moves`, and the next append removes it. A line that has its end and still cannot
   * be read is damage, never a cut-short write, because the move in it may have been acted on.
   */
  tornTail: boolean;
}

/** Open once per home in the daemon: the order of appends is kept inside one store. */
export interface RunRecordStore {
  create(start: RunStart): Promise<void>;
  /**
   * Resolves once the move is on disk. After a rejection the move may or may not be in the record;
   * read it to find out.
   */
  append(runId: string, body: MoveBody): Promise<Move>;
  read(runId: string): Promise<RunRecord>;
  /** Only what the run was started with, which can be read while its moves are damaged. */
  readStart(runId: string): Promise<RunStart>;
  /** Looks at `run.json` only. A run listed here can still have damaged moves. */
  list(): Promise<RunList>;
  /** As `list`, with what each run was started with. */
  listStarts(): Promise<RunStartList>;
  stepDirectory(runId: string, ticket: Ticket): string;
  /** Deletes the directory of the run and nothing outside it. A run that is not there is fine. */
  remove(runId: string): Promise<void>;
}

export interface RunList {
  runs: string[];
  /** Runs that cannot be opened. They are named so that somebody is told, not passed over. */
  damaged: { runId: string; problem: RunRecordProblem }[];
}

export interface RunStartList extends Pick<RunList, "damaged"> {
  starts: RunStart[];
}

export interface RunRecordStoreOptions {
  home: string;
  now: () => Date;
}

export class RunAlreadyExistsError extends Error {
  constructor(readonly runId: string) {
    super(`Run ${runId} already exists.`);
    this.name = "RunAlreadyExistsError";
  }
}

export class RunNotFoundError extends Error {
  constructor(readonly runId: string) {
    super(`Run ${JSON.stringify(runId)} does not exist.`);
    this.name = "RunNotFoundError";
  }
}

export type RunRecordProblem =
  | "invalid-start"
  | "unknown-format"
  | "invalid-move"
  | "out-of-order"
  | "missing-start"
  | "linked-file";

interface RunRecordDamage {
  runId: string;
  problem: RunRecordProblem;
  /** The 1-based line of moves.jsonl, or null when run.json is what is damaged. */
  line: number | null;
  detail: string;
}

export class RunRecordDamagedError extends Error {
  readonly runId: string;
  readonly problem: RunRecordProblem;
  readonly line: number | null;

  constructor({ runId, problem, line, detail }: RunRecordDamage) {
    const location = line === null ? "run.json" : `moves.jsonl line ${line}`;
    super(`The record of run ${runId} is damaged at ${location}: ${detail}`);
    this.name = "RunRecordDamagedError";
    this.runId = runId;
    this.problem = problem;
    this.line = line;
  }
}

interface ParsedMoves {
  moves: Move[];
  /** Length of the file up to the end of its last good line. */
  goodBytes: number;
  tornTail: boolean;
}

/** Where the next move goes, valid while moves.jsonl is still the file this store last wrote. */
interface RecordTail {
  lastN: number;
  goodBytes: number;
  file: FileMark;
}

/** Enough to notice that a file was replaced or changed by something other than this store. */
interface FileMark {
  bytes: number;
  changedMs: number;
  inode: number;
}

const NO_FILE: FileMark = { bytes: 0, changedMs: 0, inode: 0 };

function sameFile(left: FileMark, right: FileMark): boolean {
  return (
    left.bytes === right.bytes && left.changedMs === right.changedMs && left.inode === right.inode
  );
}

type ParsedJson = { ok: true; value: unknown } | { ok: false; detail: string };

function hasCode(error: unknown, code: string): boolean {
  return error instanceof Error && "code" in error && error.code === code;
}

function parseJson(bytes: Buffer): ParsedJson {
  try {
    // Fatal decoding: a lenient one would turn damaged bytes inside a string into a valid value.
    const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
    return { ok: true, value: JSON.parse(text) };
  } catch (error) {
    // Invalid UTF-8 is a TypeError and invalid JSON a SyntaxError.
    if (error instanceof TypeError || error instanceof SyntaxError) {
      return { ok: false, detail: error.message };
    }
    throw error;
  }
}

function parseStart(runId: string, bytes: Buffer): RunStart {
  const json = parseJson(bytes);
  if (!json.ok) {
    throw new RunRecordDamagedError({
      runId,
      problem: "invalid-start",
      line: null,
      detail: json.detail,
    });
  }
  const start = runStartSchema.safeParse(json.value);
  if (!start.success) {
    const formatIsWrong = start.error.issues.some((issue) => issue.path[0] === "format");
    throw new RunRecordDamagedError({
      runId,
      problem: formatIsWrong ? "unknown-format" : "invalid-start",
      line: null,
      detail: formatIsWrong ? `expected format ${RUN_RECORD_FORMAT_VERSION}` : start.error.message,
    });
  }
  if (start.data.runId !== runId) {
    throw new RunRecordDamagedError({
      runId,
      problem: "invalid-start",
      line: null,
      detail: `it belongs to run ${start.data.runId}`,
    });
  }
  return start.data;
}

function parseMoves(runId: string, bytes: Buffer): ParsedMoves {
  const moves: Move[] = [];
  let goodBytes = 0;
  while (goodBytes < bytes.length) {
    const line = moves.length + 1;
    const lineEnd = bytes.indexOf(NEWLINE, goodBytes);
    if (lineEnd === -1) return { moves, goodBytes, tornTail: true };

    const json = parseJson(bytes.subarray(goodBytes, lineEnd));
    if (!json.ok) {
      throw new RunRecordDamagedError({
        runId,
        problem: "invalid-move",
        line,
        detail: json.detail,
      });
    }
    const move = moveSchema.safeParse(json.value);
    if (!move.success) {
      throw new RunRecordDamagedError({
        runId,
        problem: "invalid-move",
        line,
        detail: move.error.message,
      });
    }
    if (move.data.n !== line) {
      throw new RunRecordDamagedError({
        runId,
        problem: "out-of-order",
        line,
        detail: `expected move ${line}, found move ${move.data.n}`,
      });
    }
    moves.push(move.data);
    goodBytes = lineEnd + 1;
  }
  return { moves, goodBytes, tornTail: false };
}

/**
 * One path segment per place. Two places never share a segment, even where the file system
 * ignores case, and no segment is "." or "..".
 */
export function encodePlace(place: string): string {
  return place.replace(/^\.|\.$|[^a-z0-9._-]/gu, (character) =>
    Array.from(Buffer.from(character), (byte) => `%${byte.toString(16).padStart(2, "0")}`).join(""),
  );
}

async function withFile<T>(
  filePath: string,
  flags: string | number,
  action: (file: FileHandle) => Promise<T>,
): Promise<T> {
  const file = await open(filePath, flags, 0o600);
  try {
    return await action(file);
  } finally {
    await file.close();
  }
}

export async function syncDirectory(directory: string): Promise<void> {
  // Windows does not support opening directories for fsync.
  if (process.platform === "win32") return;
  await withFile(directory, "r", (handle) => handle.sync());
}

function markOf(stats: { size: number; mtimeMs: number; ino: number }): FileMark {
  return { bytes: stats.size, changedMs: stats.mtimeMs, inode: stats.ino };
}

async function fileMark(filePath: string): Promise<FileMark> {
  try {
    return markOf(await lstat(filePath));
  } catch (error) {
    if (hasCode(error, "ENOENT")) return NO_FILE;
    throw error;
  }
}

interface FileRead {
  bytes: Buffer;
  mark: FileMark;
}

/** Null when there is no file. */
async function readPlainFile(filePath: string): Promise<FileRead | null> {
  try {
    return await withFile(filePath, READ_FLAGS, async (file) => {
      const bytes = await file.readFile();
      return { bytes, mark: markOf(await file.stat()) };
    });
  } catch (error) {
    if (hasCode(error, "ENOENT")) return null;
    throw error;
  }
}

export function createRunRecordStore({ home, now }: RunRecordStoreOptions): RunRecordStore {
  const root = path.join(home, "runs");
  const pending = new Map<string, Promise<void>>();
  const tails = new Map<string, RecordTail>();

  function runDirectory(runId: string): string {
    if (!runStartSchema.shape.runId.safeParse(runId).success) throw new RunNotFoundError(runId);
    return path.join(root, runId);
  }

  function startPath(runId: string): string {
    return path.join(runDirectory(runId), "run.json");
  }

  function movesPath(runId: string): string {
    return path.join(runDirectory(runId), "moves.jsonl");
  }

  function serialized<T>(runId: string, action: () => Promise<T>): Promise<T> {
    const result = (pending.get(runId) ?? Promise.resolve()).then(action);
    const settled = result.then(
      () => undefined,
      () => undefined,
    );
    pending.set(runId, settled);
    void settled.then(() => {
      if (pending.get(runId) === settled) pending.delete(runId);
      return undefined;
    });
    return result;
  }

  function linked(runId: string, what: string): RunRecordDamagedError {
    return new RunRecordDamagedError({
      runId,
      problem: "linked-file",
      line: null,
      detail: `${what} is a link, and a record is never read or written through one`,
    });
  }

  /** A record file of the run, or null when there is none. Refuses a link at either level. */
  async function readRecordFile(runId: string, filePath: string): Promise<FileRead | null> {
    try {
      const directory = await lstat(runDirectory(runId));
      if (directory.isSymbolicLink()) throw linked(runId, "the directory of the run");
      return await readPlainFile(filePath);
    } catch (error) {
      if (hasCode(error, "ENOENT")) return null;
      if (hasCode(error, "ELOOP")) throw linked(runId, path.basename(filePath));
      throw error;
    }
  }

  async function readStart(runId: string): Promise<RunStart> {
    const file = await readRecordFile(runId, startPath(runId));
    if (!file) throw new RunNotFoundError(runId);
    return parseStart(runId, file.bytes);
  }

  async function entriesOf(directory: string): Promise<string[]> {
    try {
      return await readdir(directory);
    } catch (error) {
      if (hasCode(error, "ENOENT")) return [];
      throw error;
    }
  }

  async function writeStart(start: RunStart): Promise<void> {
    const directory = runDirectory(start.runId);
    // Anything already there belongs to an earlier run of this name, with or without its start.
    if ((await entriesOf(directory)).length) throw new RunAlreadyExistsError(start.runId);
    await mkdir(directory, { recursive: true, mode: 0o700 });
    await writeJsonFileAtomic(startPath(start.runId), start);
    await withFile(startPath(start.runId), "r+", (file) => file.sync());
    await syncDirectory(directory);
    await syncDirectory(root);
    await syncDirectory(home);
  }

  /** A run that has made no move yet has no file. */
  async function readMoves(runId: string): Promise<FileRead> {
    const file = await readRecordFile(runId, movesPath(runId));
    return file ?? { bytes: Buffer.alloc(0), mark: NO_FILE };
  }

  async function findTail(runId: string): Promise<RecordTail> {
    await readStart(runId);
    const { bytes, mark } = await readMoves(runId);
    const { moves, goodBytes } = parseMoves(runId, bytes);
    return { lastN: moves.length, goodBytes, file: mark };
  }

  async function writeMove(runId: string, body: MoveBody): Promise<Move> {
    const filePath = movesPath(runId);
    const known = tails.get(runId);
    // A failed append can leave bytes behind, and something else may have touched the file. In
    // either case the record is read and checked again before it is made longer.
    const isCurrent = known !== undefined && sameFile(known.file, await fileMark(filePath));
    const tail = isCurrent ? known : await findTail(runId);
    tails.delete(runId);

    const move = moveSchema.parse({ ...body, n: tail.lastN + 1, at: now().toISOString() });
    const line = Buffer.from(`${JSON.stringify(move)}\n`);
    let written: FileMark;
    try {
      written = await withFile(filePath, APPEND_FLAGS, async (file) => {
        if (tail.file.bytes > tail.goodBytes) await file.truncate(tail.goodBytes);
        await file.writeFile(line);
        await file.sync();
        return markOf(await file.stat());
      });
    } catch (error) {
      if (hasCode(error, "ELOOP")) throw linked(runId, "moves.jsonl");
      throw error;
    }
    if (!isCurrent) await syncDirectory(runDirectory(runId));

    tails.set(runId, { lastN: move.n, goodBytes: tail.goodBytes + line.length, file: written });
    return move;
  }

  async function readRecord(runId: string): Promise<RunRecord> {
    const start = await readStart(runId);
    const { moves, tornTail } = parseMoves(runId, (await readMoves(runId)).bytes);
    return { start, moves, tornTail };
  }

  async function removeRun(runId: string): Promise<void> {
    const directory = runDirectory(runId);
    try {
      if ((await lstat(root)).isSymbolicLink()) throw linked(runId, "the directory of all runs");
      if ((await lstat(directory)).isSymbolicLink())
        throw linked(runId, "the directory of the run");
    } catch (error) {
      if (hasCode(error, "ENOENT")) return;
      throw error;
    }
    tails.delete(runId);
    await rm(directory, { recursive: true, force: true });
  }

  /** What a run was started with, or why it cannot be opened. */
  async function openStart(name: string): Promise<RunStart | RunRecordProblem | "not-a-run"> {
    if (!runStartSchema.shape.runId.safeParse(name).success) return "not-a-run";
    try {
      return await readStart(name);
    } catch (error) {
      if (error instanceof RunRecordDamagedError) return error.problem;
      if (!(error instanceof RunNotFoundError)) throw error;
      // Moves with no start are what is left of a run. An empty directory is a start never made.
      return (await entriesOf(path.join(root, name))).length ? "missing-start" : "not-a-run";
    }
  }

  async function runDirectoryNames(): Promise<string[]> {
    try {
      const entries = await readdir(root, { withFileTypes: true });
      return entries.filter((entry) => entry.isDirectory()).map((entry) => entry.name);
    } catch (error) {
      if (hasCode(error, "ENOENT")) return [];
      throw error;
    }
  }

  async function listStarts(): Promise<RunStartList> {
    const list: RunStartList = { starts: [], damaged: [] };
    for (const name of (await runDirectoryNames()).toSorted()) {
      const opened = await openStart(name);
      if (typeof opened !== "string") list.starts.push(opened);
      else if (opened !== "not-a-run") list.damaged.push({ runId: name, problem: opened });
    }
    return list;
  }

  return {
    async create(start) {
      const parsed = runStartSchema.parse(start);
      await serialized(parsed.runId, () => writeStart(parsed));
    },
    append: (runId, body) => serialized(runId, () => writeMove(runId, body)),
    // In turn with the appends, so a line still being written is never taken for a torn one.
    read: (runId) => serialized(runId, () => readRecord(runId)),
    readStart: (runId) => serialized(runId, () => readStart(runId)),
    async list() {
      const { starts, damaged } = await listStarts();
      return { runs: starts.map((start) => start.runId), damaged };
    },
    listStarts,
    stepDirectory(runId, ticket) {
      const { place, attempt } = ticketSchema.parse(ticket);
      return path.join(runDirectory(runId), "steps", encodePlace(place), String(attempt));
    },
    remove: (runId) => serialized(runId, () => removeRun(runId)),
  };
}
