import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { graphSchema, type GraphItem } from "../graph/schema.js";
import { createRunRecordStore } from "../record/store.js";
import type { Deed } from "./follow.js";
import { createPracticeRecorder, type PracticeRules } from "./recorder.js";

/** What a made-up worker shows: everything it has done so far, and whether it is finished. */
interface Seen {
  issue: number;
  at: string;
  done: [step: string, outcome: string][];
  over?: boolean;
}

const RULES: PracticeRules<Seen> = {
  version: 1,
  cutShort: {},
  paths: ["check failed"],
  asksOnPurpose: new Set(["out of tries"]),
  subjectOf: ({ issue, at, over = false }) => ({
    issue,
    at,
    claim: null,
    isOver: over,
    begins: "yes",
  }),
  read(before, { done, over = false }) {
    const deeds = done.slice(before.length).map(
      ([step, outcome]): Deed => ({
        step,
        outcome,
        on: null,
        thread: null,
        values: {},
        basis: "seen",
      }),
    );
    const met = deeds.some(({ outcome }) => outcome === "failed") ? ["check failed"] : [];
    return { deeds, allowed: null, met, leftEarly: over };
  },
};

const agent = { by: "agent-profile", profile: "maker" };
const check = { by: "command", command: { kind: "check", text: "npm test" } };
const items = [
  {
    kind: "repeat",
    tryLimit: 2,
    items: [
      { kind: "step", name: "Build", doer: agent },
      { kind: "step", name: "Check", doer: check, again: ["failed"] },
    ],
  },
] as unknown as GraphItem[];

function graphOf(version: number) {
  return graphSchema.parse({
    format: 1,
    id: "small",
    version,
    name: "Small",
    spendingLimitTokens: null,
    items,
  });
}

let home: string;
let clock: number;
beforeEach(async () => {
  home = await mkdtemp(path.join(os.tmpdir(), "paseo-practice-"));
  clock = Date.parse("2026-12-24T00:00:00.000Z");
});
afterEach(async () => {
  await rm(home, { recursive: true, force: true });
});

function open({
  directory = path.join(home, "project"),
  repository = "example/synthetic",
  version = 1,
  rules = 1,
} = {}) {
  const problems: unknown[] = [];
  const recorder = createPracticeRecorder<Seen>({
    directory,
    repository,
    rules: { ...RULES, version: rules },
    graph: async () => ({ id: "small", version }),
    loadGraph: async (_id, wanted) => graphOf(wanted),
    now: () => new Date(clock),
    onProblem: (error) => problems.push(error),
  });
  const see = (issue: number, done: Seen["done"], over?: boolean) => {
    clock += 60_000;
    recorder.see({ issue, at: new Date(clock).toISOString(), done, over });
  };
  return { ...recorder, see, problems };
}

const BUILT: Seen["done"] = [["Build", "done"]];
const FAILED: Seen["done"] = [...BUILT, ["Check", "failed"]];
const PASSED: Seen["done"] = [...BUILT, ["Check", "passed"]];
const NEVER_BUILT: Seen["done"] = [["Check", "passed"]];

it("goes on after a restart without writing anything twice", async () => {
  const first = open();
  first.see(1, BUILT);
  first.see(1, FAILED);
  await first.settled();

  const second = open();
  second.see(1, FAILED);
  second.see(1, [...FAILED, ...BUILT]);
  second.see(1, [...FAILED, ...PASSED], true);
  const report = await second.report();
  expect(report).toMatchObject({
    matchedInARow: 1,
    paths: [{ path: "check failed", issues: 1 }],
    issues: [{ issue: 1, result: { kind: "matched" } }],
  });
  expect([...first.problems, ...second.problems]).toEqual([]);

  // The run can be read like any other, and holds each result once.
  const records = createRunRecordStore({
    home: path.join(home, "project"),
    now: () => new Date(clock),
  });
  const [runId] = await readdir(path.join(home, "project", "runs"));
  const { moves } = await records.read(runId);
  const outcomes = moves.flatMap((move) => (move.move === "finished" ? [move.outcome] : []));
  expect(outcomes).toEqual(["done", "failed", "done", "passed"]);
  expect(moves.at(-1)).toMatchObject({ move: "ended", end: "Done" });
});

it("counts matches in a row, from none again after a difference or a change of subject", async () => {
  const practice = open();
  const inARow = async () => (await practice.report()).matchedInARow;
  practice.see(1, PASSED, true);
  practice.see(2, PASSED, true);
  expect(await inARow()).toBe(2);
  // Given back before it was done, and failing for longer than the graph goes on by itself.
  practice.see(3, BUILT, true);
  practice.see(4, [...FAILED, ...FAILED, ...BUILT]);
  practice.see(5, PASSED, true);
  expect(await inARow()).toBe(3);
  practice.see(6, NEVER_BUILT, true);
  practice.see(7, PASSED, true);

  const report = await practice.report();
  expect(report.matchedInARow).toBe(1);
  expect(report.issues.map(({ issue, result }) => [issue, result])).toEqual([
    [7, { kind: "matched" }],
    [
      6,
      { kind: "different", by: "order", did: "Check", wanted: "Build", on: null, intended: false },
    ],
    [5, { kind: "matched" }],
    [4, expect.objectContaining({ kind: "different", wanted: "You", intended: true })],
    [3, { kind: "left-early" }],
    [2, { kind: "matched" }],
    [1, { kind: "matched" }],
  ]);
  expect((await open().report()).matchedInARow).toBe(1);
  expect((await open({ version: 2 }).report()).matchedInARow).toBe(0);
  expect((await open({ rules: 2 }).report()).matchedInARow).toBe(0);
  expect((await open({ repository: "example/other" }).report()).issues).toEqual([]);
});

it("tells whoever watches it nothing when it cannot write", async () => {
  const directory = path.join(home, "in-the-way");
  await writeFile(directory, "a file where the project's directory should be");
  const practice = open({ directory });
  practice.see(1, BUILT);
  await practice.settled();
  expect(practice.problems).toHaveLength(1);
});
