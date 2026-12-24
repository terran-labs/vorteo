import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { GraphSummary } from "@getpaseo/protocol/graphs";
import { ZodError } from "zod";
import { problemOfCheck, problemsOfFormat } from "./draft-problems.js";
import { createGraphStore, GraphNotFoundError, type GraphStore } from "./store.js";

let home: string;
let store: GraphStore;
let heard: GraphSummary[];

function draft(id: string, items: unknown[]) {
  return { format: 1, id, name: id, spendingLimitTokens: null, items };
}

const plan = { kind: "step", name: "Plan", doer: { by: "agent-profile", profile: "planner" } };

beforeEach(async () => {
  home = await mkdtemp(path.join(os.tmpdir(), "paseo-graphs-"));
  heard = [];
  store = createGraphStore({
    home,
    actions: new Set(["merge"]),
    onSaved: (graph) => heard.push(graph),
  });
});

afterEach(async () => {
  await rm(home, { recursive: true, force: true });
});

describe("graph store", () => {
  it("saves each change as a new version and never changes an old one", async () => {
    const first = await store.save(draft("ship", [plan]));
    const second = await store.save(draft("ship", [plan, { ...plan, name: "Build" }]));

    expect(first).toMatchObject({ kind: "saved", graph: { version: 1 } });
    expect(second).toMatchObject({ kind: "saved", graph: { version: 2 } });
    expect((await store.load("ship", 1)).items).toHaveLength(1);
    expect((await store.latest("ship"))?.items).toHaveLength(2);
    expect(await store.ids()).toEqual(["ship"]);
    await expect(store.load("ship", 3)).rejects.toBeInstanceOf(GraphNotFoundError);
    await expect(store.load("../ship", 1)).rejects.toBeInstanceOf(GraphNotFoundError);
  });

  it("refuses a graph that breaks a rule and writes nothing", async () => {
    // "again" outside a Repeat breaks rule C7.
    const broken = draft("broken", [{ ...plan, again: ["done"] }]);
    const verdict = await store.save(broken);

    expect(verdict.kind).toBe("refused");
    expect(await store.latest("broken")).toBeNull();
    expect(await store.ids()).toEqual([]);
  });

  it("never lets a draft undo a version saved after it was started", async () => {
    expect((await store.saveOver(null, draft("ship", [plan]))).kind).toBe("saved");
    // An agent saves while the owner still edits version 1.
    await store.save(draft("ship", [plan, plan]));

    const late = { kind: "newer-version", version: 2 };
    expect(await store.saveOver(1, draft("ship", [plan]))).toEqual(late);
    expect(await store.saveOver(null, draft("ship", [plan]))).toEqual(late);
    expect(await store.versions("ship")).toEqual([1, 2]);
    expect((await store.saveOver(2, draft("ship", [plan]))).kind).toBe("saved");
    // Every version is told, whoever saved it, as the list shows it.
    expect(heard.map(({ graphId, version }) => [graphId, version])).toEqual([
      ["ship", 1],
      ["ship", 2],
      ["ship", 3],
    ]);
    expect(await store.summary("ship")).toEqual(heard[2]);

    await writeFile(path.join(home, "graphs", "ship", "v3.json"), "{}");
    expect(await store.summary("ship")).toMatchObject({
      version: 3,
      damage: expect.stringContaining("damaged"),
    });
    expect(await store.summary("missing")).toBeNull();
  });

  it("says where in a draft each problem is, and saves nothing by checking", async () => {
    const again = { ...plan, again: ["done"] };
    const path0 = { outcome: "failed", items: [plan, again] };
    const nested = [plan, { kind: "choose", paths: [path0] }];
    expect((await store.check(draft("nested", nested))).map(problemOfCheck)).toContainEqual(
      expect.objectContaining({ place: "1.p:0.1", rule: "C7" }),
    );
    expect((await store.check(draft("empty", []))).map(problemOfCheck)).toContainEqual(
      expect.objectContaining({ place: null, rule: "C8" }),
    );

    // A saved graph that breaks when it is called is reported at the step that calls it.
    const merge = { kind: "action", action: "merge" };
    const merging = { kind: "step", name: "Merge", doer: { by: "command", command: merge } };
    await store.save(draft("lands", [merging]));
    const narrow = createGraphStore({ home, actions: new Set() });
    const calls = { kind: "step", name: "Land", doer: { by: "graph", graph: "lands" } };
    expect((await narrow.check(draft("outer", [plan, calls]))).map(problemOfCheck)).toContainEqual(
      expect.objectContaining({ place: "1", rule: "C3", inGraph: "lands" }),
    );

    const sides = [{ name: "Left", items: [{ ...plan, doer: { by: "you" }, name: "" }] }];
    const unfinished = draft("unfinished", [{ kind: "together", sides }]);
    const error: unknown = await store.check(unfinished).catch((caught: unknown) => caught);
    if (!(error instanceof ZodError)) throw new Error("Expected the format to refuse it.");
    expect(problemsOfFormat(error)).toMatchObject([
      { place: "0.s:0.0", field: "name", rule: "format" },
    ]);
    expect(await store.ids()).toEqual(["lands"]);
  });

  it("checks a step done by a graph against the saved graph it names", async () => {
    const inner = { kind: "step", name: "Build", doer: { by: "graph", graph: "build-one" } };
    expect((await store.save(draft("outer", [inner]))).kind).toBe("refused");

    await store.save(draft("build-one", [plan]));
    const saved = await store.save(draft("outer", [inner]));
    expect(saved.kind).toBe("saved");
    const onDisk = await readFile(path.join(home, "graphs", "outer", "v1.json"), "utf8");
    expect(JSON.parse(onDisk)).toEqual(saved.kind === "saved" ? saved.graph : null);
  });
});
