import {
  mkdir,
  mkdtemp,
  open,
  readdir,
  readFile,
  rm,
  symlink,
  writeFile,
  type FileHandle,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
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

/** Repeats inside each other. Each is two levels of JSON, and what is around them four. */
function repeatsInside(id: string, repeats: number) {
  let items: unknown[] = [{ kind: "step", name: "Plan", doer: { by: "you" }, outcomes: ["done"] }];
  for (let at = 0; at < repeats; at += 1) items = [{ kind: "repeat", tryLimit: 1, items }];
  return draft(id, items);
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

  it("saves over the newest version and no other, also one that never existed", async () => {
    await store.save(draft("ship", [plan]));
    await store.save(draft("ship", [plan]));
    for (const basedOn of [55, 3, 1.5, 0, -1]) {
      const verdict = await store.saveOver(basedOn, draft("ship", [plan]));
      expect({ basedOn, verdict }).toEqual({
        basedOn,
        verdict: { kind: "unknown-base", newest: 2 },
      });
    }
    expect(await store.saveOver(1, draft("new", [plan]))).toEqual({
      kind: "unknown-base",
      newest: null,
    });
    expect(await store.versions("ship")).toEqual([1, 2]);
    expect(await store.versions("new")).toEqual([]);
  });

  it("leaves no version behind when the disk is full, so the save can be made again", async () => {
    const probe = await open(path.join(home, "probe"), "w");
    const files = Object.getPrototypeOf(probe) as FileHandle;
    await probe.close();
    const full = vi
      .spyOn(files, "writeFile")
      .mockImplementationOnce(async function (this: FileHandle) {
        await this.write("{");
        throw Object.assign(new Error("disk full"), { code: "ENOSPC" });
      });
    try {
      await expect(store.saveOver(null, draft("ship", [plan]))).rejects.toThrow("disk full");
    } finally {
      full.mockRestore();
    }

    expect(await store.versions("ship")).toEqual([]);
    expect((await store.saveOver(null, draft("ship", [plan]))).kind).toBe("saved");
    expect(await readdir(path.join(home, "graphs", "ship"))).toEqual(["v1.json"]);
    expect(heard).toHaveLength(1);
  });

  it("never lets two saves side by side make graphs that call each other", async () => {
    await store.save(draft("left", [plan]));
    await store.save(draft("right", [plan]));
    const calls = (graph: string) => ({ kind: "step", name: "Call", doer: { by: "graph", graph } });

    const verdicts = await Promise.all([
      store.save(draft("left", [calls("right")])),
      store.save(draft("right", [calls("left")])),
    ]);
    expect(verdicts).toMatchObject([
      { kind: "saved" },
      { kind: "refused", problems: [{ rule: "C9" }] },
    ]);
  });

  it("lists a graph that cannot be read as damaged, whatever is wrong with it", async () => {
    await store.save(draft("healthy", [plan]));
    const graphs = path.join(home, "graphs");
    const elsewhere = path.join(home, "elsewhere");
    await mkdir(elsewhere);
    await symlink(elsewhere, path.join(graphs, "linked"));
    for (const id of ["a-directory", "dangling", "deep"]) await mkdir(path.join(graphs, id));
    await mkdir(path.join(graphs, "a-directory", "v1.json"));
    await symlink("nowhere", path.join(graphs, "dangling", "v1.json"));
    const deep = { ...repeatsInside("deep", 1_500), version: 1 };
    await writeFile(path.join(graphs, "deep", "v1.json"), JSON.stringify(deep));

    const listed = await Promise.all((await store.ids()).map((id) => store.summary(id)));
    const damage = expect.stringContaining("damaged");
    expect(listed).toEqual([
      { graphId: "a-directory", version: 1, savedAt: expect.any(String), damage },
      { graphId: "dangling", version: 1, savedAt: expect.any(String), damage },
      { graphId: "deep", version: 1, savedAt: expect.any(String), damage },
      { graphId: "healthy", version: 1, savedAt: expect.any(String), name: "healthy" },
      { graphId: "linked", version: 0, damage },
    ]);

    // Nor is anything written through a link that stands where a graph would be.
    await expect(store.save(draft("linked", [plan]))).rejects.toThrow("damaged");
    expect(await readdir(elsewhere)).toEqual([]);
  });

  it("refuses a draft too deep or too large to be read safely, and says so", async () => {
    const wordy = draft("wordy", [{ ...plan, brief: "a".repeat(200_000) }]);
    for (const refused of [repeatsInside("deep", 31), repeatsInside("deep", 1_500), wordy]) {
      for (const ask of [store.check, store.save]) {
        const error: unknown = await ask(refused).catch((caught: unknown) => caught);
        if (!(error instanceof ZodError)) throw new Error("Expected it to be refused.");
        expect(problemsOfFormat(error)).toEqual([
          { place: null, rule: "format", reason: expect.stringContaining("at most") },
        ]);
      }
    }
    // The deepest that is allowed is read, and what the checks say about it is told.
    expect((await store.check(repeatsInside("deep", 30))).map(({ rule }) => rule)).toContain("C5");
    expect(await store.ids()).toEqual([]);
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
    // Called twice, it is walked and reported once: graphs that call each other from thousands of
    // steps would otherwise take minutes to check.
    const outer = draft("outer", [plan, calls, { ...calls, name: "Land again" }]);
    expect((await narrow.check(outer)).map(problemOfCheck)).toEqual([
      expect.objectContaining({ place: "1", rule: "C3", inGraph: "lands" }),
    ]);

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
