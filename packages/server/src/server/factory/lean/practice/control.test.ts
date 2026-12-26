import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createPracticeControl } from "./control.js";
import { createFactoryPractice } from "./observer.js";
import { ONE_ISSUE_GRAPH } from "./one-issue.js";
import { takeMergeSighting, takePassSighting } from "./sighting.js";
import {
  accepted,
  at,
  claimed,
  passOf,
  planned,
  ready,
  type Event,
} from "./test-utils/made-up-issue.js";

const project = { projectId: "prj_0123456789abcdef", repository: "example/synthetic" };
const { projectId } = project;
const graphId = ONE_ISSUE_GRAPH.id;
const ON = { projectId, graphId, version: 1, mode: "practice" };
const OFF = { projectId, graphId, mode: "off" };

let home: string;
let file: string;
beforeEach(async () => {
  home = await mkdtemp(path.join(os.tmpdir(), "paseo-practice-control-"));
  file = path.join(home, "factory", "graph-bindings.json");
  await mkdir(path.dirname(file));
});
afterEach(async () => {
  await rm(home, { recursive: true, force: true });
});

function open(loading: (version: number) => Promise<void> = async () => {}) {
  let clock = Date.parse(at);
  const practice = createFactoryPractice({
    home,
    graphs: {
      async load(id, version) {
        await loading(version);
        if (id !== graphId || version > 2) throw new Error("No such version.");
        return { ...ONE_ISSUE_GRAPH, version };
      },
    },
    now: () => new Date((clock += 1000)),
    logger: { warn: vi.fn() },
  });
  return {
    practice,
    control: createPracticeControl({ practice, projects: async () => [project] }),
  };
}

const LIFE: Event[] = [...planned, ...ready("one"), ...accepted];

it("begins to look on while Factory is at work, and stops, without a new start", async () => {
  const { practice, control } = open();
  const told = vi.fn();
  control.onChange(told);
  const observer = practice.observerFor(project);
  /** Factory works on an issue up to the given number of events. */
  function work(made: ReturnType<typeof claimed>, events: Event[]): void {
    for (const event of events) {
      event(made);
      const { merged } = made;
      observer.look((seenAt) =>
        merged
          ? takeMergeSighting({ issue: 7, head: merged.head, intents: {}, at: seenAt })
          : takePassSighting({ ...passOf(made), sensitivePaths: [], at: seenAt }),
      );
    }
  }
  expect(await control.show(graphId)).toEqual([{ ...project, state: "off" }]);
  work(claimed(), LIFE);
  // Taken in while it is off. What still waits when it is turned on counts as seen from then on.
  await practice.report(project);

  const none = { matchedInARow: 0, matchesNeeded: 20, issues: [] };
  expect(await control.set(ON)).toMatchObject({
    kind: "done",
    project: { ...project, state: "practice", graph: { graphId, version: 1 }, report: none },
  });
  told.mockClear();
  work(claimed(), LIFE);
  const matched = { issue: 7, graphVersion: 1, result: "matched" };
  expect(await control.show(graphId)).toMatchObject([
    { report: { matchedInARow: 1, issues: [matched] } },
  ]);
  expect(told).toHaveBeenCalledWith(projectId);

  // Another graph's page learns which graph the project has, and nothing of its report.
  const [elsewhere] = await control.show("another-graph");
  expect(elsewhere).toMatchObject({ state: "practice", graph: { graphId } });
  expect(elsewhere).not.toHaveProperty("report");

  // An issue that was under way when it was turned off cannot match any more.
  const open7 = claimed();
  work(open7, LIFE.slice(0, 2));
  expect(await control.set(OFF)).toEqual({ kind: "done", project: { ...project, state: "off" } });
  work(open7, LIFE.slice(2, 4));
  await control.set(ON);
  work(open7, LIFE.slice(4));
  const [{ report }] = await control.show(graphId);
  expect(report).toMatchObject({ matchedInARow: 1 });
  expect(report?.issues.map(({ result }) => result)).toEqual(["not-compared", "matched"]);
});

it("looks on whenever it says so, also after the graph was chosen by hand", async () => {
  const { practice, control } = open();
  const observer = practice.observerFor(project);
  const graph = { id: graphId, version: 1 };
  const entry = { repository: project.repository, graph, mode: "practice", setAt: at };
  await writeFile(file, JSON.stringify({ version: 1, projects: { [projectId]: entry } }));
  expect(await control.show(graphId)).toMatchObject([{ state: "practice", since: at }]);
  observer.look((seenAt) =>
    takePassSighting({ ...passOf(claimed()), sensitivePaths: [], at: seenAt }),
  );
  expect(await control.show(graphId)).toMatchObject([
    { report: { issues: [{ issue: 7, result: "under-way" }] } },
  ]);
});

it("follows an issue that looks as it did before the graph was chosen", async () => {
  const { practice, control } = open();
  const observer = practice.observerFor(project);
  const look = () =>
    observer.look((seenAt) =>
      takePassSighting({ ...passOf(claimed()), sensitivePaths: [], at: seenAt }),
    );
  look();
  await control.set(ON);
  look();
  expect(await control.show(graphId)).toMatchObject([
    { report: { issues: [{ issue: 7, result: "under-way" }] } },
  ]);
});

it("never shows one version with the report of another", async () => {
  let arrive = (): void => {};
  let gate: Promise<void> | null = null;
  let held = 0;
  const { practice, control } = open(async (version) => {
    if (version !== 1 || !gate || held === 2) return;
    held += 1;
    await gate;
  });
  await control.set(ON);
  gate = new Promise((resolve) => (arrive = resolve));
  const observer = practice.observerFor(project);
  const asked = control.show(graphId);
  // Both Factory's start and the page have read that version 1 is chosen.
  await vi.waitFor(() => expect(held).toBe(2));
  await control.set({ ...ON, version: 2 });
  observer.look((seenAt) =>
    takePassSighting({ ...passOf(claimed()), sensitivePaths: [], at: seenAt }),
  );
  await practice.report(project);
  arrive();
  expect(await asked).toMatchObject([
    { state: "practice", graph: { version: 2 }, report: { issues: [{ graphVersion: 2 }] } },
  ]);
});

it.each([
  { why: "a mode that would act", asked: { ...ON, mode: "live" }, names: '"live"' },
  { why: "another project", asked: { ...ON, projectId: "prj_other" }, names: "does not work on" },
  { why: "no version", asked: { ...ON, version: undefined }, names: "which version" },
  { why: "a version nobody saved", asked: { ...ON, version: 3 }, names: "No such version" },
  {
    why: "turning another graph off",
    asked: { ...OFF, graphId: "other" },
    names: "does not practice",
  },
])("refuses $why and changes nothing", async ({ asked, names }) => {
  const { control } = open();
  await control.set(ON);
  const before = await readFile(file, "utf8");
  expect(await control.set(asked)).toEqual({
    kind: "refused",
    reason: expect.stringContaining(names),
  });
  expect(await readFile(file, "utf8")).toBe(before);
});

it("turns practice mode on, and to a newer version, when the page showed what is chosen", async () => {
  const { control } = open();
  const first = { graphId, version: 1 };
  const second = { graphId, version: 2 };
  for (const [expected, graph] of [
    [null, first],
    [first, second],
  ] as const) {
    const answer = await control.set({ ...ON, version: graph.version, expected });
    expect(answer).toMatchObject({ kind: "done", project: { state: "practice", graph } });
  }
  expect(await control.set({ ...OFF, expected: first })).toMatchObject({ kind: "changed" });
  expect(await control.set({ ...OFF, expected: second })).toMatchObject({ kind: "done" });
});

it.each([
  { shown: "nothing", expected: null, now: { id: "other", version: 1 } },
  { shown: "version 1", expected: { graphId, version: 1 }, now: { id: "other", version: 1 } },
  { shown: "version 1", expected: { graphId, version: 1 }, now: { id: graphId, version: 2 } },
  { shown: "version 1", expected: { graphId, version: 1 }, now: null },
])("changes nothing when the page showed $shown and $now is chosen", async ({ expected, now }) => {
  const chosen = { repository: project.repository, graph: now, mode: "practice", setAt: at };
  const before = JSON.stringify({ version: 1, projects: now ? { [projectId]: chosen } : {} });
  await writeFile(file, before);
  const is = now ? { graph: { graphId: now.id, version: now.version } } : { state: "off" };
  expect(await open().control.set({ ...ON, version: 2, expected })).toMatchObject({
    kind: "changed",
    reason: expect.stringContaining("nothing was done"),
    project: is,
  });
  expect(await readFile(file, "utf8")).toBe(before);
});

it("keeps what other projects chose, makes changes in turn, and never replaces a damaged file", async () => {
  const other = { repository: "a/b", graph: { id: "x", version: 1 }, mode: "live", setAt: at };
  await writeFile(file, JSON.stringify({ version: 1, projects: { other } }));
  const { control } = open();
  await Promise.all([control.set(ON), control.set(OFF), control.set({ ...ON, version: 2 })]);
  const saved = JSON.parse(await readFile(file, "utf8"));
  expect(saved.projects.other).toEqual(other);
  expect(saved.projects[projectId]).toMatchObject({ graph: { version: 2 }, mode: "practice" });

  // Valid as it is, and too large to be read again with a line for each value.
  const many = Array.from({ length: 6500 }, (_, index) => [`prj_${index}`, other]);
  const large = JSON.stringify({ version: 1, projects: Object.fromEntries(many) });
  for (const { text, says } of [
    { text: "{ not json", says: "cannot be read" },
    { text: "null", says: "cannot be read" },
    { text: large, says: "too large" },
  ]) {
    await writeFile(file, text);
    await expect(control.set(ON)).rejects.toThrow(says);
    expect(await readFile(file, "utf8")).toBe(text);
  }
  await writeFile(file, "null");
  for (const asked of [OFF, { ...ON, expected: null }])
    expect(await control.set(asked)).toMatchObject({ kind: "refused" });
});
