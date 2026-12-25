import { access, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { LeanPass } from "../service.js";
import { createFactoryPractice } from "./observer.js";
import { ONE_ISSUE_GRAPH } from "./one-issue.js";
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

let home: string;
beforeEach(async () => {
  home = await mkdtemp(path.join(os.tmpdir(), "paseo-factory-practice-"));
});
afterEach(async () => {
  await rm(home, { recursive: true, force: true });
});

async function bind(id = projectId): Promise<void> {
  const graph = { id: ONE_ISSUE_GRAPH.id, version: ONE_ISSUE_GRAPH.version };
  const project = { repository, graph, mode: "practice", setAt: at };
  await mkdir(path.join(home, "factory"));
  const file = path.join(home, "factory", "graph-bindings.json");
  await writeFile(file, JSON.stringify({ version: 1, projects: { [id]: project } }));
}

function open() {
  const warn = vi.fn();
  let clock = Date.parse(at);
  const practice = createFactoryPractice({
    home,
    graphs: { load: async () => ONE_ISSUE_GRAPH },
    now: () => new Date((clock += 1000)),
    logger: { warn },
  });
  return { ...practice, warn };
}

/** Anything that changes what a pass had in front of it fails at once. */
function frozen<Value>(value: Value): Value {
  if (typeof value === "object" && value !== null && !Object.isFrozen(value)) {
    Object.freeze(value);
    Object.values(value).forEach(frozen);
  }
  return value;
}

const context: LeanPass["context"] = {
  here: "host/project",
  now: new Date(at),
  lanesHeld: new Set(),
  config: null,
  capacity: {
    runners: { open: 0, max: 1 },
    heavy: { running: false, waiting: 0, queueLimit: 0 },
    memory: { ok: true, reason: null },
  },
};

it("follows an issue from its claim to its merge, and changes nothing it is shown", async () => {
  await bind();
  const practice = open();
  const observer = await practice.observerFor(projectId, repository);
  const made = claimed();
  const events: Event[] = [...planned, ...ready("one"), judges("sent-back"), ...ready("two")];
  for (const event of [...events, ...accepted]) {
    event(made);
    const { merged } = made;
    if (merged) observer?.sawMerge(frozen({ issue: 7, head: merged.head, intents: {} }));
    else observer?.sawPass(frozen(structuredClone({ ...passOf(made), context })));
  }

  expect(await practice.report(projectId, repository)).toMatchObject({
    subject: { graph: { id: ONE_ISSUE_GRAPH.id, version: 1 } },
    matchedInARow: 1,
    issues: [{ issue: 7, result: { kind: "matched" } }],
  });
  expect(practice.warn).not.toHaveBeenCalled();
});

it("tells of what it cannot read, and throws nothing at Factory", async () => {
  await bind();
  const practice = open();
  const observer = await practice.observerFor(projectId, repository);
  const pass = passOf(claimed());
  const facts = {
    ...pass.facts,
    get issues(): never {
      throw new Error("These facts cannot be read.");
    },
  };
  expect(observer?.sawPass({ ...pass, facts, context })).toBeUndefined();
  expect(practice.warn).toHaveBeenCalledOnce();
});

it("does not exist for a project that is bound to no graph, and leaves no trace", async () => {
  const practice = open();
  expect(await practice.observerFor(projectId, repository)).toBeUndefined();
  await expect(access(path.join(home, "graph-practice"))).rejects.toThrow("ENOENT");
  // No project's identifier may lead out of the directory of practice records.
  await bind("..");
  expect(await practice.observerFor("..", repository)).toBeUndefined();
  expect(practice.warn).toHaveBeenCalledOnce();
});
