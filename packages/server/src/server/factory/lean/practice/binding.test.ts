import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { SavedGraph } from "@getpaseo/protocol/saved-graph";
import { afterEach, beforeEach, expect, it } from "vitest";
import { createGraphBindings } from "./binding.js";
import { ONE_ISSUE_GRAPH } from "./one-issue.js";

let home: string;
beforeEach(async () => {
  home = await mkdtemp(path.join(os.tmpdir(), "paseo-graph-binding-"));
  await mkdir(path.join(home, "factory"));
});
afterEach(async () => {
  await rm(home, { recursive: true, force: true });
});

const project = { projectId: "project", repository: "example/synthetic" };
const GOOD = {
  repository: "Example/Synthetic",
  graph: { id: ONE_ISSUE_GRAPH.id, version: 1 },
  mode: "practice",
  setAt: "2026-12-24T00:00:00.000Z",
};

function read(graph: SavedGraph = ONE_ISSUE_GRAPH) {
  const loadGraph = async (id: string, version: number) => {
    if (id !== graph.id || version !== graph.version) throw new Error("No such version.");
    return graph;
  };
  return createGraphBindings({ home, loadGraph }).read(project);
}

async function write(content: unknown): Promise<void> {
  const text = typeof content === "string" ? content : JSON.stringify(content);
  await writeFile(path.join(home, "factory", "graph-bindings.json"), text);
}

it("practices only with a graph chosen for this project", async () => {
  expect(await read()).toEqual({ kind: "none" });
  await write({ version: 1, projects: { other: GOOD } });
  expect(await read()).toEqual({ kind: "none" });
  await write({ version: 1, projects: { project: GOOD } });
  const { graph, setAt } = GOOD;
  expect(await read()).toEqual({ kind: "practice", binding: { graph, setAt } });
});

const withoutMerge = { ...ONE_ISSUE_GRAPH, items: ONE_ISSUE_GRAPH.items.slice(0, 1) };
const renamed: SavedGraph = JSON.parse(
  JSON.stringify(ONE_ISSUE_GRAPH).replaceAll('"changes needed"', '"rework"'),
);

it.each([
  { why: "a mode that would act", entry: { ...GOOD, mode: "live" }, names: '"live"' },
  { why: "a field it does not know", entry: { ...GOOD, canMerge: true }, names: "cannot be read" },
  { why: "another repository", entry: { ...GOOD, repository: "a/b" }, names: "a/b" },
  {
    why: "a version nobody saved",
    entry: { ...GOOD, graph: { ...GOOD.graph, version: 2 } },
    names: "No such version",
  },
  { why: "a graph without a step", graph: withoutMerge, names: '"Build"' },
  { why: "a step without an outcome", graph: renamed, names: '"changes needed"' },
])("stays off for $why, and says so", async ({ entry = GOOD, graph, names }) => {
  await write({ version: 1, projects: { project: entry } });
  const reason = expect.stringContaining(names);
  expect(await read(graph)).toMatchObject({ kind: "refused", reason });
});

it("stays off when the file is damaged, or is only a link to one", async () => {
  await write("{ not json");
  expect(await read()).toMatchObject({ kind: "refused" });
  const elsewhere = path.join(home, "elsewhere.json");
  await writeFile(elsewhere, JSON.stringify({ version: 1, projects: { project: GOOD } }));
  await rm(path.join(home, "factory", "graph-bindings.json"));
  await symlink(elsewhere, path.join(home, "factory", "graph-bindings.json"));
  expect(await read()).toMatchObject({ kind: "refused" });
});
