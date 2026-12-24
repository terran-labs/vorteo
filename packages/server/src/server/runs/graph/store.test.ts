import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createGraphStore, GraphNotFoundError, type GraphStore } from "./store.js";

let home: string;
let store: GraphStore;

function draft(id: string, items: unknown[]) {
  return { format: 1, id, name: id, spendingLimitTokens: null, items };
}

const plan = { kind: "step", name: "Plan", doer: { by: "agent-profile", profile: "planner" } };

beforeEach(async () => {
  home = await mkdtemp(path.join(os.tmpdir(), "paseo-graphs-"));
  store = createGraphStore({ home, actions: new Set(["merge"]) });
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
