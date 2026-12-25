import { access, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createFactoryPractice } from "./observer.js";
import { ONE_ISSUE_GRAPH } from "./one-issue.js";
import { takeMergeSighting, takePassSighting } from "./sighting.js";
import {
  accepted,
  at,
  claimed,
  judges,
  passOf,
  planned,
  ready,
  type Event,
} from "./test-utils/made-up-issue.js";

const projectId = "prj_0123456789abcdef";
const repository = "example/synthetic";
const project = { projectId, repository };

let home: string;
beforeEach(async () => {
  home = await mkdtemp(path.join(os.tmpdir(), "paseo-factory-practice-"));
});
afterEach(async () => {
  await rm(home, { recursive: true, force: true });
});

async function bind(id = projectId): Promise<void> {
  const graph = { id: ONE_ISSUE_GRAPH.id, version: ONE_ISSUE_GRAPH.version };
  const entry = { repository, graph, mode: "practice", setAt: at };
  await mkdir(path.join(home, "factory"));
  const file = path.join(home, "factory", "graph-bindings.json");
  await writeFile(file, JSON.stringify({ version: 1, projects: { [id]: entry } }));
}

function open(load = async () => ONE_ISSUE_GRAPH) {
  const warn = vi.fn();
  let clock = Date.parse(at);
  const practice = createFactoryPractice({
    home,
    graphs: { load },
    now: () => new Date((clock += 1000)),
    logger: { warn },
  });
  return { ...practice, warn };
}

it("follows an issue from its claim to its merge", async () => {
  await bind();
  const practice = open();
  const observer = await practice.observerFor(project);
  const made = claimed();
  const events: Event[] = [...planned, ...ready("one"), judges("sent-back"), ...ready("two")];
  for (const event of [...events, ...accepted]) {
    event(made);
    const { merged } = made;
    observer.look((seenAt) =>
      merged
        ? takeMergeSighting({ issue: 7, head: merged.head, intents: {}, at: seenAt })
        : takePassSighting({ ...passOf(made), sensitivePaths: [], at: seenAt }),
    );
  }

  expect(await practice.report(project)).toMatchObject({
    subject: { graph: { id: ONE_ISSUE_GRAPH.id, version: 1 } },
    matchedInARow: 1,
    issues: [{ issue: 7, result: { kind: "matched" } }],
  });
  expect(practice.warn).not.toHaveBeenCalled();
});

it("tells of what it cannot read, and throws nothing at Factory", async () => {
  await bind();
  const practice = open();
  const observer = await practice.observerFor(project);
  const unreadable = () => {
    throw new Error("These facts cannot be read.");
  };
  expect(observer.look(unreadable)).toBeUndefined();
  expect(practice.warn).toHaveBeenCalledOnce();
});

it("takes no copy and leaves no trace while a project is bound to no graph", async () => {
  const practice = open();
  const take = vi.fn();
  (await practice.observerFor(project)).look(take);
  await expect(access(path.join(home, "graph-practice"))).rejects.toThrow("ENOENT");
  // No project's identifier may lead out of the directory of practice records.
  await bind("..");
  (await practice.observerFor({ projectId: "..", repository })).look(take);
  expect(take).not.toHaveBeenCalled();
  expect(practice.warn).toHaveBeenCalledOnce();
});

it("gives up on a graph that is not read in time, and does not look on once it is", async () => {
  await bind();
  const first = open();
  const observer = await first.observerFor(project);
  observer.look((seenAt) =>
    takePassSighting({ ...passOf(claimed()), sensitivePaths: [], at: seenAt }),
  );
  expect((await first.report(project)).issues).toMatchObject([{ result: null }]);

  let arrive = (_graph: typeof ONE_ISSUE_GRAPH): void => {};
  const load = vi.fn(async () => ONE_ISSUE_GRAPH);
  load.mockReturnValueOnce(new Promise((resolve) => (arrive = resolve)));
  const practice = open(load);
  const late = await practice.observerFor(project);
  arrive(ONE_ISSUE_GRAPH);
  const take = vi.fn();
  late.look(take);
  expect(take).not.toHaveBeenCalled();
  expect(practice.warn).toHaveBeenCalledOnce();
  // Factory went on without being watched, so the issue under way proves nothing any more.
  expect((await practice.report(project)).issues).toMatchObject([
    { result: { kind: "not-compared" } },
  ]);
});
