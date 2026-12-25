import { appendFileSync } from "node:fs";
import {
  appendFile,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rename,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { graphSchema, type GraphItem } from "../graph/schema.js";
import { createRunRecordStore } from "../record/store.js";
import type { Deed } from "./follow.js";
import type { PracticeEntry } from "./log.js";
import { createPracticeRecorder, type PracticeChoice, type PracticeRules } from "./recorder.js";
import { checkEntries, emptyHistory, takeEntry } from "./report.js";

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
  subjectOf: ({ issue, at, done, over = false }) => ({
    issue,
    at,
    claim: null,
    isOver: over,
    // As long as nothing is done, nobody has claimed it.
    begins: done.length ? "yes" : "not-yet",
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

const CHOSEN_AT = "2026-12-23T00:00:00.000Z";

function open({
  directory = path.join(home, "project"),
  repository = "example/synthetic",
  version = 1,
  rules = 1,
  onWritten = () => {},
  onAsked = () => {},
} = {}) {
  const problems: unknown[] = [];
  let choice: PracticeChoice | null = { graph: { id: "small", version }, setAt: CHOSEN_AT };
  const choose = (next: PracticeChoice | null) => (choice = next);
  const recorder = createPracticeRecorder<Seen>({
    directory,
    repository,
    rules: { ...RULES, version: rules },
    async chosen() {
      onAsked();
      return choice;
    },
    loadGraph: async (_id, wanted) => graphOf(wanted),
    now: () => new Date(clock),
    onProblem: (error) => problems.push(error),
    onWritten,
  });
  const see = (issue: number, done: Seen["done"], over?: boolean) => {
    clock += 60_000;
    recorder.see({ issue, at: new Date(clock).toISOString(), done, over });
  };
  return { ...recorder, recorder, see, choose, problems };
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

/** The log as a file, for what practice mode would never write, or takes long to come to. */
type Line = Record<string, unknown>;
function began(issue: number, runId = `run-${issue}`): Line {
  const about = { repository: "example/synthetic", issue, claim: null, rules: 1 };
  const graph = { id: "small", version: 1 };
  return { entry: "began", at: CHOSEN_AT, runId, ...about, graph, chosenAt: CHOSEN_AT };
}
function did(runId: string, done: Seen["done"]): Line[] {
  return RULES.read([], { issue: 1, at: CHOSEN_AT, done }).deeds.map((deed) => ({
    entry: "did",
    at: CHOSEN_AT,
    runId,
    deed,
  }));
}
function ended(runId: string, result: Line, at = CHOSEN_AT): Line[] {
  return [
    { entry: "result", at, runId, result },
    { entry: "closed", at, runId },
  ];
}
const MATCHED = { kind: "matched" };
const DIFFERENT = { by: "order", did: "Check", wanted: "Build", on: null, intended: false };
const AGAINST = { kind: "different", ...DIFFERENT };
function matched(issue: number, runId = `run-${issue}`): Line[] {
  return [began(issue, runId), ...did(runId, PASSED), ...ended(runId, MATCHED)];
}
function issuesUpTo(last: number): number[] {
  return Array.from({ length: last }, (_, index) => index + 1);
}

function textOf(lines: Line[]): string {
  return lines.map((line) => `${JSON.stringify(line)}\n`).join("");
}
const logFile = () => path.join(home, "project", "comparisons.jsonl");
async function writeLog(lines: Line[]): Promise<void> {
  await mkdir(path.join(home, "project"), { recursive: true });
  await writeFile(logFile(), textOf(lines));
}

// The first issue took the longest, and by then the clock had been set back.
const SLOW = ended("run-1", AGAINST, "2026-01-01T00:00:00.000Z");
const OTHERS = issuesUpTo(200)
  .slice(1)
  .flatMap((issue) => matched(issue));
it.each([
  { where: "after all others", lines: [began(1), ...OTHERS, ...SLOW], before: 0, after: 2 },
  { where: "before all others", lines: [began(1), ...SLOW, ...OTHERS], before: 199, after: 199 },
])("keeps the last difference $where when it forgets", async ({ lines, before, after }) => {
  await writeLog(lines);
  const practice = open();
  expect((await practice.report()).matchedInARow).toBe(before);
  practice.see(201, PASSED, true);
  practice.see(202, PASSED, true);

  const report = await practice.report();
  expect(practice.problems).toEqual([]);
  expect(report.matchedInARow).toBe(after);
  expect(report.issues).toHaveLength(200);
  expect(report.issues.at(-1)).toMatchObject({ issue: 1, result: { kind: "different" } });
  expect((await open().report()).matchedInARow).toBe(after);
});

it("counts an issue once, however often it was followed and matched", async () => {
  await writeLog(issuesUpTo(20).flatMap((time) => matched(7, `run-${time}`)));
  const report = await open().report();
  expect(report.matchedInARow).toBe(1);
  expect(report.issues).toHaveLength(20);
});

it("counts no match whose steps are not on record", async () => {
  await writeLog([
    ...matched(1),
    began(2),
    ...ended("run-2", MATCHED),
    began(3),
    ...did("run-3", BUILT),
    ...ended("run-3", MATCHED),
  ]);
  const report = await open().report();
  expect(report.matchedInARow).toBe(1);
  expect(report.issues.map(({ result }) => result?.kind)).toEqual([
    "not-compared",
    "not-compared",
    "matched",
  ]);
});

it.each([
  { why: "names a directory elsewhere", lines: matched(1, "../../outside") },
  {
    why: "has a second result",
    lines: [...ended("run-1", AGAINST).slice(0, 1), ...ended("run-1", MATCHED)],
  },
  { why: "goes on after its end", lines: [...ended("run-1", MATCHED), ...did("run-1", BUILT)] },
  { why: "begins a run twice", lines: [began(1)] },
])("believes and deletes nothing when the log $why", async ({ lines }) => {
  const kept = path.join(home, "outside");
  await mkdir(kept);
  await writeLog([
    began(1),
    ...lines,
    ...issuesUpTo(220)
      .slice(1)
      .flatMap((each) => matched(each)),
  ]);
  const runs = path.join(home, "project", "runs");
  await mkdir(path.join(runs, "run-2"), { recursive: true });

  const practice = open();
  practice.see(221, PASSED, true);
  await expect(practice.report()).rejects.toThrow("damaged");
  expect(practice.problems).toHaveLength(1);
  expect(await readdir(home)).toContain("outside");
  expect(await readdir(runs)).toEqual(["run-2"]);
});

it.each(["graph-practice", "graph-practice/project", "graph-practice/project/runs"])(
  "writes and deletes nothing through a link at %s",
  async (place) => {
    const outside = path.join(home, "outside");
    await mkdir(path.join(outside, "project"), { recursive: true });
    await mkdir(path.join(home, path.dirname(place)), { recursive: true });
    await symlink(outside, path.join(home, place));
    const practice = open({ directory: path.join(home, "graph-practice", "project") });
    practice.see(1, PASSED, true);
    await practice.settled();
    expect(practice.problems).toHaveLength(1);
    expect(await readdir(outside)).toEqual(["project"]);
    expect(await readdir(path.join(outside, "project"))).toEqual([]);
  },
);

it("reads no log through a link", async () => {
  await writeLog(matched(1));
  const directory = path.join(home, "other");
  await mkdir(directory);
  const log = "comparisons.jsonl";
  await symlink(path.join(home, "project", log), path.join(directory, log));
  await expect(open({ directory }).report()).rejects.toThrow("ELOOP");
});

const AGAIN = { graph: { id: "small", version: 1 }, setAt: "2026-12-24T12:00:00.000Z" };
it.each([
  {
    how: "taken away and given back as it was, while the issue looked the same",
    async between(practice: ReturnType<typeof open>) {
      practice.choose(null);
      practice.see(1, BUILT);
      await practice.settled();
      practice.choose({ ...AGAIN, setAt: CHOSEN_AT });
      return practice;
    },
  },
  {
    how: "chosen again before the next look",
    async between(practice: ReturnType<typeof open>) {
      practice.choose(AGAIN);
      return practice;
    },
  },
  {
    how: "chosen again while the daemon was down",
    async between() {
      const restarted = open();
      restarted.choose(AGAIN);
      return restarted;
    },
  },
])("compares no issue under way when its graph was $how", async ({ between }) => {
  const before = open();
  before.see(1, BUILT);
  await before.settled();
  const practice = await between(before);
  practice.see(1, PASSED, true);
  practice.see(2, PASSED, true);
  const { matchedInARow, issues } = await practice.report();
  expect(matchedInARow).toBe(1);
  expect(issues.map(({ issue, result }) => [issue, result?.kind])).toEqual([
    [2, "matched"],
    [1, "not-compared"],
  ]);
});

it.each(["graph-practice", "graph-practice/project", "graph-practice/project/runs"])(
  "writes nothing through a link that took the place of %s, even with nothing new to tell",
  async (place) => {
    const practice = open({ directory: path.join(home, "graph-practice", "project") });
    practice.see(1, BUILT);
    await practice.settled();
    const outside = path.join(home, "outside");
    await mkdir(outside);
    await rename(path.join(home, place), path.join(home, "moved"));
    await symlink(outside, path.join(home, place));

    // It looks different from the sighting before and tells of no other step, as on a hold.
    practice.see(1, BUILT, false);
    await practice.settled();
    expect(practice.problems).toHaveLength(1);
    expect(await readdir(outside)).toEqual([]);
  },
);

it("reads its log again when something else has changed it", async () => {
  const nineteen = issuesUpTo(19).flatMap((issue) => matched(issue));
  await writeLog(nineteen);
  const practice = open();
  expect((await practice.report()).matchedInARow).toBe(19);
  // A difference that somebody put back counts, although it was not there a moment ago.
  await writeLog([...nineteen, began(50), ...ended("run-50", AGAINST)]);
  expect((await practice.report()).matchedInARow).toBe(0);
  await writeLog(nineteen);
  expect((await practice.report()).matchedInARow).toBe(19);

  await appendFile(logFile(), textOf(ended("run-5", MATCHED)));
  const damaged = await readFile(logFile(), "utf8");
  practice.see(20, PASSED, true);
  await practice.settled();
  expect(practice.problems).toHaveLength(1);
  await expect(practice.report()).rejects.toThrow("damaged");
  expect(await readFile(logFile(), "utf8")).toBe(damaged);
});

const TORN = '{"entry":"clos';
it.each([
  { why: "has a second result", text: textOf([...matched(1), ...ended("run-1", MATCHED)]) },
  { why: "has a line that is no entry", text: textOf([...matched(1), { entry: "odd" }]) },
])("does not mend the end of a log that $why", async ({ text }) => {
  await writeLog([]);
  await writeFile(logFile(), text + TORN);
  await expect(open().report()).rejects.toThrow("damaged");
  expect(await readFile(logFile(), "utf8")).toBe(text + TORN);
});

it("mends the end of a sound log that a crash cut short", async () => {
  await writeLog(matched(1));
  // A crash may cut a letter of several bytes in two.
  await appendFile(logFile(), Buffer.from([...Buffer.from(TORN), 0xc3]));
  expect((await open().report()).matchedInARow).toBe(1);
  expect(await readFile(logFile(), "utf8")).toBe(textOf(matched(1)));
});

it("follows an issue twice that began twice within a millisecond", async () => {
  const practice = open();
  practice.recorder.see({ issue: 1, at: CHOSEN_AT, done: PASSED, over: true });
  practice.recorder.see({ issue: 1, at: CHOSEN_AT, done: BUILT });
  const { issues } = await practice.report();
  expect(issues.map(({ result }) => result?.kind)).toEqual([undefined, "matched"]);
  expect(practice.problems).toEqual([]);
  expect((await open().report()).issues).toHaveLength(2);
});

it("writes no entry that it could not read again", async () => {
  const practice = open();
  practice.see(1, PASSED, true);
  await practice.settled();
  const sound = await readFile(logFile(), "utf8");
  practice.see(0.5, PASSED, true);
  await practice.settled();
  expect(practice.problems).toHaveLength(1);
  expect(await readFile(logFile(), "utf8")).toBe(sound);

  const history = emptyHistory();
  const closed: PracticeEntry = { entry: "closed", at: CHOSEN_AT, runId: "run-1" };
  const graph = { id: "small", version: 1 };
  const about = { repository: "example/synthetic", issue: 1, claim: null, rules: 1 };
  takeEntry(history, { ...closed, entry: "began", ...about, graph, chosenAt: CHOSEN_AT });
  expect(() => checkEntries(history, [closed, closed])).toThrow("damaged");
  expect(history.runs.get("run-1")?.closed).toBe(false);
});

it("counts what something else wrote to the log just before old runs are forgotten", async () => {
  await writeLog(issuesUpTo(200).flatMap((issue) => matched(issue)));
  const difference = textOf([began(300), ...ended("run-300", AGAINST)]);
  // The first thing written is that issue 201 began, and room is made for it right after.
  const onWritten = vi.fn().mockImplementationOnce(() => appendFileSync(logFile(), difference));
  const practice = open({ onWritten });
  practice.see(201, PASSED, true);
  const report = await practice.report();
  expect(practice.problems).toEqual([]);
  expect(report.matchedInARow).toBe(1);
  expect(report.issues).toHaveLength(200);
  expect((await open().report()).matchedInARow).toBe(1);
});

it("goes on checking an issue that looks the same after a check has failed", async () => {
  const practice = open();
  practice.see(1, BUILT);
  await practice.settled();
  const runs = path.join(home, "project", "runs");
  await rename(runs, path.join(home, "moved"));
  await symlink(path.join(home, "moved"), runs);
  practice.see(1, BUILT);
  await practice.settled();
  expect(practice.problems).toHaveLength(1);

  await rm(runs);
  await rename(path.join(home, "moved"), runs);
  practice.choose(AGAIN);
  practice.see(1, BUILT);
  await practice.settled();
  expect(practice.problems).toHaveLength(1);
  expect(await readFile(logFile(), "utf8")).toContain('"kind":"not-compared"');
});

const DROPPED = { kind: "not-compared", why: "Practice mode missed some of the work." };
type See = (done: Seen["done"]) => void;
/** 50 sightings may wait, those of other issues included. Whatever is seen next is dropped. */
type SeeOthers = (count: number) => void;
it.each([
  {
    when: "while the claim before it still waited",
    act(see: See, seeOthers: SeeOthers) {
      seeOthers(49);
      see(BUILT);
      see(FAILED);
    },
    result: DROPPED,
  },
  {
    when: "while the claim waited and the look before it was about to fail",
    failing: 1,
    act(see: See, seeOthers: SeeOthers) {
      see([]);
      see(BUILT);
      seeOthers(48);
      see(FAILED);
    },
    result: DROPPED,
  },
  {
    when: "after the claim, which came after another drop",
    onSecondTurn: [BUILT, FAILED],
    act(see: See, seeOthers: SeeOthers) {
      seeOthers(50);
      see([]);
    },
    result: DROPPED,
  },
  {
    when: "because it failed after the claim",
    failing: 2,
    act(see: See) {
      see(BUILT);
      see(FAILED);
    },
    result: DROPPED,
  },
  {
    when: "while the step before it was being written",
    whileWriting: FAILED,
    act(see: See, seeOthers: SeeOthers) {
      see(BUILT);
      seeOthers(49);
    },
    result: DROPPED,
  },
  {
    when: "before the issue was claimed",
    act(see: See, seeOthers: SeeOthers) {
      seeOthers(50);
      see([]);
    },
    result: MATCHED,
  },
])("knows whether what was missed $when is part of the run", async (each) => {
  await writeLog(issuesUpTo(19).flatMap((issue) => matched(issue)));
  let asked = 0;
  const onAsked = () => {
    asked += 1;
    if (asked === each.failing) throw new Error("The choice was not read.");
    // By now one place is free again.
    if (asked === 2) each.onSecondTurn?.forEach(see);
  };
  const onWritten = vi.fn();
  const practice = open({ onAsked, onWritten });
  const see: See = (done) => practice.see(20, done);
  // The second thing written of the issue is its first step.
  onWritten
    .mockImplementationOnce(() => {})
    .mockImplementationOnce(() => {
      if (each.whileWriting) see(each.whileWriting);
    });
  each.act(see, (count) => {
    for (let issue = 100; issue < 100 + count; issue += 1) practice.see(issue, []);
  });
  await practice.settled();

  see([...FAILED, ...BUILT]);
  practice.see(20, [...FAILED, ...PASSED], true);
  const report = await practice.report();
  expect(practice.problems).toHaveLength(each.failing ? 1 : 0);
  expect(report.issues[0]).toMatchObject({ issue: 20, result: each.result });
  expect(report.matchedInARow).toBe(each.result === MATCHED ? 20 : 19);
});

it.each([
  { what: "a step that was dropped", others: 50, result: DROPPED },
  { what: "a step that failed", failing: 3, others: 0, result: DROPPED },
  { what: "nothing", others: 0, result: MATCHED },
])("still knows after a restart that it missed $what", async ({ failing, others, result }) => {
  await writeLog(issuesUpTo(19).flatMap((issue) => matched(issue)));
  let asked = 0;
  const first = open({
    onAsked() {
      asked += 1;
      if (asked === failing) throw new Error("The choice was not read.");
    },
  });
  first.see(21, BUILT);
  first.see(20, BUILT);
  await first.settled();
  for (let issue = 100; issue < 100 + others; issue += 1) first.see(issue, []);
  first.see(20, FAILED);
  await first.settled();
  expect((await readFile(logFile(), "utf8")).includes(DROPPED.why)).toBe(result === DROPPED);

  const second = open();
  second.see(20, [...FAILED, ...BUILT]);
  second.see(20, [...FAILED, ...PASSED], true);
  // The other issue was under way all the time, and nothing of it was missed.
  expect((await second.report()).issues).toContainEqual(
    expect.objectContaining({ issue: 21, result: null }),
  );
  second.see(21, PASSED, true);
  const report = await second.report();
  expect(report.issues.slice(0, 2)).toMatchObject([
    { issue: 20, result },
    { issue: 21, result: MATCHED },
  ]);
  expect(report.matchedInARow).toBe(result === MATCHED ? 21 : 20);
});

it("writes down what it missed as soon as it can write again", async () => {
  const practice = open();
  practice.see(1, BUILT);
  await practice.settled();
  const project = path.join(home, "project");
  await rename(project, path.join(home, "moved"));
  await symlink(path.join(home, "moved"), project);
  for (let issue = 100; issue < 150; issue += 1) practice.see(issue, []);
  practice.see(1, FAILED);
  await practice.settled();
  // One for each sighting and one for the drop, and no more tries than that.
  expect(practice.problems).toHaveLength(51);

  await rm(project);
  await rename(path.join(home, "moved"), project);
  expect((await practice.report()).issues).toMatchObject([{ issue: 1, result: DROPPED }]);
});

it("looks again at an issue that could not be written, although it looks the same", async () => {
  const project = path.join(home, "project");
  await symlink(home, project);
  const practice = open();
  practice.see(1, BUILT);
  await practice.settled();
  expect(practice.problems).toHaveLength(1);
  await rm(project);
  practice.see(1, BUILT);
  expect((await practice.report()).issues).toMatchObject([{ issue: 1, result: null }]);
  practice.see(1, PASSED, true);
  expect((await practice.report()).matchedInARow).toBe(1);
});
