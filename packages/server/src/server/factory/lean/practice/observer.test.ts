import { access, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createFactoryPractice, type PracticeObserver } from "./observer.js";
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
  const observer = practice.observerFor(project);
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
  const observer = practice.observerFor(project);
  const unreadable = () => {
    throw new Error("These facts cannot be read.");
  };
  expect(observer.look(unreadable)).toBeUndefined();
  expect(practice.warn).toHaveBeenCalledOnce();
});

/** Waits until nobody looks on any more. */
async function lookedAway(observer: PracticeObserver): Promise<void> {
  await vi.waitFor(
    () => {
      const take = vi.fn(brokenLook);
      observer.look(take);
      expect(take).not.toHaveBeenCalled();
    },
    { timeout: 4000 },
  );
}
function brokenLook(): never {
  throw new Error("Nobody should look.");
}
function look(observer: PracticeObserver): void {
  observer.look((seenAt) =>
    takePassSighting({ ...passOf(claimed()), sensitivePaths: [], at: seenAt }),
  );
}

it("takes no copy and leaves no trace once a project is known to be bound to no graph", async () => {
  const practice = open();
  const observer = practice.observerFor(project);
  look(observer);
  await lookedAway(observer);
  expect((await practice.report(project)).issues).toEqual([]);
  await expect(access(path.join(home, "graph-practice"))).rejects.toThrow("ENOENT");
  // No project's identifier may lead out of the directory of practice records.
  await bind("..");
  practice.warn.mockClear();
  const take = vi.fn();
  practice.observerFor({ projectId: "..", repository }).look(take);
  expect(take).not.toHaveBeenCalled();
  expect(practice.warn).toHaveBeenCalledOnce();
});

it("takes none of Factory's time, and looks away from a graph that is not read in time", async () => {
  await bind();
  const first = open();
  look(first.observerFor(project));
  expect((await first.report(project)).issues).toMatchObject([{ result: null }]);

  let arrive = (_graph: typeof ONE_ISSUE_GRAPH): void => {};
  const load = vi.fn(async () => ONE_ISSUE_GRAPH);
  load.mockReturnValueOnce(new Promise((resolve) => (arrive = resolve)));
  const practice = open(load);
  // Factory has its observer in the same moment, whatever becomes of the reading.
  const observer = practice.observerFor(project);
  const take = vi.fn(brokenLook);
  observer.look(take);
  expect(take).toHaveBeenCalledOnce();
  await lookedAway(observer);
  arrive(ONE_ISSUE_GRAPH);
  await lookedAway(observer);
  const reason = "The graph binding was not read in time.";
  expect(practice.warn).toHaveBeenLastCalledWith({ projectId, reason }, "Practice mode stays off");
  // Factory went on without being watched, so the issue under way proves nothing any more.
  expect((await practice.report(project)).issues).toMatchObject([
    { result: { kind: "not-compared" } },
  ]);
});

it("keeps looking on with a graph that was chosen while an older reading was stuck", async () => {
  await bind();
  const load = vi.fn(async () => ONE_ISSUE_GRAPH);
  load.mockReturnValueOnce(new Promise(() => {}));
  const practice = open(load);
  const observer = practice.observerFor(project);
  await practice.turnOn(project, { id: ONE_ISSUE_GRAPH.id, version: 2 });
  look(observer);
  // Longer than the time that the reading at the start has.
  await new Promise((resolve) => setTimeout(resolve, 1200));
  const take = vi.fn(brokenLook);
  observer.look(take);
  expect(take).toHaveBeenCalledOnce();
  expect((await practice.report(project)).issues).toMatchObject([{ result: null }]);
});
