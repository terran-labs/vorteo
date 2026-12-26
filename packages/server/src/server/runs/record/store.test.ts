import {
  appendFile,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { MoveBody, RunStart } from "./moves.js";
import {
  createRunRecordStore,
  RunAlreadyExistsError,
  RunNotFoundError,
  type RunRecordStore,
} from "./store.js";

const AT = "2026-01-02T03:04:05.000Z";
const by = { kind: "owner" } as const;
const paused: MoveBody = { move: "paused", by };
const resumed: MoveBody = { move: "resumed", by };

let home: string;
let store: RunRecordStore;

function openStore(): RunRecordStore {
  return createRunRecordStore({ home, now: () => new Date(AT) });
}

function runStart(runId: string): RunStart {
  return {
    format: 1,
    runId,
    startedAt: AT,
    request: "Fix the login page",
    directory: "/work",
    fromCommit: null,
    startedBy: { agentId: "agent-1" },
    inner: null,
    graph: { id: "ship", version: 1 },
    spendingLimitTokens: null,
  };
}

function movesFile(runId: string): string {
  return path.join(home, "runs", runId, "moves.jsonl");
}

function line(n: number): string {
  return `${JSON.stringify({ n, at: AT, move: "paused", by })}\n`;
}

beforeEach(async () => {
  home = await mkdtemp(path.join(os.tmpdir(), "paseo-run-record-"));
  store = openStore();
});

afterEach(async () => {
  await rm(home, { recursive: true, force: true });
});

describe("run record store", () => {
  it("reads back a created run and names the runs that cannot be opened", async () => {
    await store.create(runStart("run-b"));
    await store.create(runStart("run-a"));
    await store.create(runStart("run-broken"));
    await writeFile(path.join(home, "runs", "run-broken", "run.json"), "{}");

    expect(await store.read("run-a")).toEqual({
      start: runStart("run-a"),
      moves: [],
      tornTail: false,
    });
    await store.create(runStart("run-headless"));
    await store.append("run-headless", paused);
    await rm(path.join(home, "runs", "run-headless", "run.json"));
    expect(await store.list()).toEqual({
      runs: ["run-a", "run-b"],
      damaged: [
        { runId: "run-broken", problem: "unknown-format" },
        { runId: "run-headless", problem: "missing-start" },
      ],
    });
    // The moves left behind are never taken over by a new run of the same name.
    await expect(store.create(runStart("run-headless"))).rejects.toBeInstanceOf(
      RunAlreadyExistsError,
    );
  });

  it("refuses a run id that exists and keeps the first run", async () => {
    await store.create(runStart("run-a"));

    await expect(store.create({ ...runStart("run-a"), request: "Other" })).rejects.toThrow(
      RunAlreadyExistsError,
    );
    expect((await store.read("run-a")).start.request).toBe("Fix the login page");
  });

  it("keeps the call order of concurrent appends and numbers on after a restart", async () => {
    await store.create(runStart("run-a"));
    const bodies = Array.from(
      { length: 20 },
      (_, index): MoveBody => ({
        move: "asked-you",
        place: String(index),
      }),
    );
    await Promise.all(bodies.map((body) => store.append("run-a", body)));

    const restarted = openStore();
    expect(await restarted.append("run-a", resumed)).toEqual({
      n: 21,
      at: AT,
      move: "resumed",
      by,
    });
    expect((await restarted.read("run-a")).moves).toEqual(
      [...bodies, resumed].map((body, index) => Object.assign({ n: index + 1, at: AT }, body)),
    );
  });

  it("drops, flags and repairs a last line that a crash cut short", async () => {
    await store.create(runStart("run-a"));
    await store.append("run-a", paused);
    await appendFile(movesFile("run-a"), '{"n":2,"at":"2026');

    const first = { n: 1, at: AT, move: "paused", by };
    expect(await store.read("run-a")).toMatchObject({ moves: [first], tornTail: true });

    await store.append("run-a", resumed);
    const second = { n: 2, at: AT, move: "resumed", by };
    expect(await readFile(movesFile("run-a"), "utf8")).toBe(
      `${JSON.stringify(first)}\n${JSON.stringify(second)}\n`,
    );
  });

  it.each([
    {
      damage: "a broken line in the middle",
      file: "moves.jsonl",
      content: `${line(1)}{"n":2,\n${line(3)}`,
      expected: { problem: "invalid-move", line: 2 },
    },
    {
      // Its end was written, so the move may have been acted on: never dropped as cut short.
      damage: "a complete last line that cannot be read",
      file: "moves.jsonl",
      content: `${line(1)}{"n":2,"at":"2026\n`,
      expected: { problem: "invalid-move", line: 2 },
    },
    {
      damage: "a complete last line that is not a move",
      file: "moves.jsonl",
      content: `${line(1)}{"n":2,"at":"now","move":"teleported"}\n`,
      expected: { problem: "invalid-move", line: 2 },
    },
    {
      damage: "a gap in the numbering",
      file: "moves.jsonl",
      content: `${line(1)}${line(3)}`,
      expected: { problem: "out-of-order", line: 2 },
    },
    {
      damage: "an unknown format",
      file: "run.json",
      content: JSON.stringify({ ...runStart("run-a"), format: 2 }),
      expected: { problem: "unknown-format", line: null },
    },
  ])("refuses to read or extend a record with $damage", async ({ file, content, expected }) => {
    await store.create(runStart("run-a"));
    const damaged = path.join(home, "runs", "run-a", file);
    await writeFile(damaged, content);

    const error = { name: "RunRecordDamagedError", runId: "run-a", ...expected };
    await expect(store.read("run-a")).rejects.toMatchObject(error);
    await expect(store.append("run-a", paused)).rejects.toMatchObject(error);
    expect(await readFile(damaged, "utf8")).toBe(content);
  });

  it("checks the record again when something else changed it, and never writes through a link", async () => {
    await store.create(runStart("run-a"));
    await store.append("run-a", paused);
    const text = await readFile(movesFile("run-a"), "utf8");
    await writeFile(movesFile("run-a"), text.replace("paused", "broken"));
    await expect(store.append("run-a", resumed)).rejects.toMatchObject({
      name: "RunRecordDamagedError",
      problem: "invalid-move",
    });

    await store.create(runStart("run-b"));
    const outside = path.join(home, "outside.jsonl");
    await symlink(outside, movesFile("run-b"));
    await expect(store.append("run-b", paused)).rejects.toMatchObject({ problem: "linked-file" });
    await expect(readFile(outside)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("removes a run and nothing outside it", async () => {
    const outside = path.join(home, "outside");
    await mkdir(outside);
    await store.create(runStart("run-a"));
    await store.create(runStart("run-b"));
    await symlink(outside, path.join(home, "runs", "run-a", "attached"));
    await symlink(outside, path.join(home, "runs", "run-c"));

    await store.remove("run-a");
    await store.remove("run-a");
    await expect(store.remove("../outside")).rejects.toThrow(RunNotFoundError);
    await expect(store.remove("run-c")).rejects.toMatchObject({ problem: "linked-file" });
    expect((await readdir(path.join(home, "runs"))).toSorted()).toEqual(["run-b", "run-c"]);

    const other = createRunRecordStore({ home: path.join(home, "other"), now: () => new Date(AT) });
    await mkdir(path.join(home, "other"));
    await symlink(path.join(home, "runs"), path.join(home, "other", "runs"));
    await expect(other.remove("run-b")).rejects.toMatchObject({ problem: "linked-file" });
    expect(await readdir(home)).toContain("outside");
    expect((await store.read("run-b")).moves).toEqual([]);
  });

  it("keeps every step directory inside its run and apart from the others", () => {
    const steps = path.join(home, "runs", "run-a", "steps");
    const places = ["0.1.2", "..", ".", "../../../etc", "/etc", "..\\up", "0.Yes.1", "0.yes.1"];
    const directories = places.map((place) =>
      store.stepDirectory("run-a", { place, try: 1, attempt: 2 }),
    );

    expect(directories[0]).toBe(path.join(steps, "0.1.2", "2"));
    for (const directory of directories) {
      expect(path.dirname(path.dirname(directory))).toBe(steps);
      expect(path.basename(directory)).toBe("2");
    }
    const folded = directories.map((directory) => directory.toLowerCase());
    expect(new Set(folded).size).toBe(places.length);
    expect(() => store.stepDirectory("../run-a", { place: "0", try: 1, attempt: 1 })).toThrow(
      RunNotFoundError,
    );
  });
});
