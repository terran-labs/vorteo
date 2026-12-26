import { describe, expect, it, vi } from "vitest";
import {
  addItem,
  commit,
  duplicateItem,
  itemAt,
  listAt,
  moveItem,
  placeOf,
  removeItem,
  renameItem,
  startHistory,
  undo,
  unwrapItem,
  wrapItem,
  type FlowEdit,
  type FlowPath,
} from "./draft";
import { layoutFlow } from "../editor/diagram-layout";
import {
  graphSchema,
  type GraphItem,
  type GraphStep,
  type SavedGraph,
  type StepDoer,
} from "./engine";
import { flowStorage, type KeyedStorage } from "./flow-storage";
import { deviceFlowStore } from "./flow-store";
import { hostFlowStore, type SavedGraphClient } from "./host-store";
import { FlowTooLargeError, formatProblems, sameFlow } from "./problems";
import { turnsByName } from "./shared-storage";
import { FACTORY_ONE_ISSUE, FACTORY_ONE_ISSUE_ID, STARTER_FLOWS } from "./starters";

const words = { step: "New step", path: "outcome", side: "Side" };
const build: FlowPath = ["items", 1, "items", 0];

const doer: StepDoer = {
  by: "agent-profile",
  profile: "starter",
  otherAccountThan: null,
  oneAtATime: false,
};

function stepOf(name: string, rest: Partial<GraphStep> = {}): GraphStep {
  const empty = { brief: "", outcomes: [], again: [], timeLimitMinutes: null, gives: [] };
  return { kind: "step", name, doer, ...empty, ...rest };
}

/** A small flow to edit: a Repeat between two steps, and a step that names another. */
const FLOW: SavedGraph = {
  format: 1,
  id: FACTORY_ONE_ISSUE_ID,
  version: 1,
  name: "One issue",
  changesFiles: true,
  spendingLimitTokens: null,
  items: [
    stepOf("Plan"),
    {
      kind: "repeat",
      tryLimit: 3,
      items: [
        stepOf("Build"),
        stepOf("Checks", { again: ["failed"] }),
        stepOf("Review", {
          doer: { ...doer, otherAccountThan: "Build" },
          outcomes: ["approved", "changes needed"],
          again: ["changes needed"],
        }),
        stepOf("Accept", { outcomes: ["accepted", "sent back"], again: ["sent back"] }),
      ],
    },
    stepOf("Merge"),
  ],
};

function sketch(items: readonly GraphItem[]): string {
  return items
    .map((item) => {
      switch (item.kind) {
        case "step":
        case "end":
          return item.name;
        case "choose":
          return `choose(${item.paths.map((path) => `${path.outcome}: ${sketch(path.items)}`).join(" | ")})`;
        case "together":
          return `together(${item.sides.map((side) => sketch(side.items)).join(" | ")})`;
        default:
          return `${item.kind}(${sketch(item.items)})`;
      }
    })
    .join(", ");
}

describe("flow draft", () => {
  it("starts from flows the daemon's format accepts", () => {
    for (const flow of STARTER_FLOWS) expect(graphSchema.parse(flow)).toEqual(flow);
  });

  it("starts from the Host's own graph of Factory's work, which practice mode needs", async () => {
    // Loaded without its types, or the app's type check would take in the whole Host.
    const practice = "../../../../server/src/server/factory/lean/practice";
    const { ONE_ISSUE_GRAPH } = await vi.importActual<{ ONE_ISSUE_GRAPH: SavedGraph }>(
      `${practice}/one-issue`,
    );
    const { whyNotFollowable } = await vi.importActual<{
      whyNotFollowable(graph: SavedGraph): string | null;
    }>(`${practice}/binding`);
    const shape = ({ items }: SavedGraph) =>
      JSON.parse(JSON.stringify(items, (key, value) => (key === "brief" ? undefined : value)));
    expect(shape(FACTORY_ONE_ISSUE)).toEqual(shape(ONE_ISSUE_GRAPH));
    expect(whyNotFollowable(FACTORY_ONE_ISSUE)).toBeNull();
    // The same check does refuse a flow that lacks some of it.
    expect(whyNotFollowable(FLOW)).not.toBeNull();
  });

  it.each<[string, (graph: SavedGraph) => FlowEdit, string, string | null]>([
    [
      "adds a step",
      (g) => addItem(g, ["items"], 1, "step", words),
      "Plan, New step, repeat(Build, Checks, Review, Accept), Merge",
      "1",
    ],
    [
      "gives a Choose the outcomes above it",
      (g) => addItem(g, ["items"], 2, "choose", words),
      "Plan, repeat(Build, Checks, Review, Accept), choose(accepted: ), Merge",
      "2",
    ],
    ["removes", (g) => removeItem(g, build), "Plan, repeat(Checks, Review, Accept), Merge", "1.0"],
    [
      "copies a shape under new names",
      (g) => duplicateItem(g, ["items", 1]),
      "Plan, repeat(Build, Checks, Review, Accept), repeat(Build 2, Checks 2, Review 2, Accept 2), Merge",
      "2",
    ],
    [
      "moves down past a neighbour",
      (g) => moveItem(g, build, "down"),
      "Plan, repeat(Checks, Build, Review, Accept), Merge",
      "1.1",
    ],
    [
      "moves out below the shape",
      (g) => moveItem(g, build, "out"),
      "Plan, repeat(Checks, Review, Accept), Build, Merge",
      "2",
    ],
    [
      "moves into the shape above",
      (g) => moveItem(g, ["items", 2], "in"),
      "Plan, repeat(Build, Checks, Review, Accept, Merge)",
      "1.4",
    ],
    [
      "moves into the shape below",
      (g) => moveItem(g, ["items", 0], "in"),
      "repeat(Plan, Build, Checks, Review, Accept), Merge",
      "0.0",
    ],
    [
      "wraps",
      (g) => wrapItem(g, build, "together", words),
      "Plan, repeat(together(Build | ), Checks, Review, Accept), Merge",
      "1.0",
    ],
    [
      "unwraps",
      (g) => unwrapItem(g, ["items", 1]),
      "Plan, Build, Checks, Review, Accept, Merge",
      "1",
    ],
  ])("%s", (_name, edit, after, place) => {
    const { graph, path } = edit(FLOW);
    expect(sketch(graph.items)).toBe(after);
    expect(path && placeOf(path)).toBe(place);
  });

  it("moves from one side to the next", () => {
    const wrapped = wrapItem(FLOW, build, "together", words).graph;
    const side: FlowPath = [...build, "sides", 0, "items", 0];
    const { graph, path } = moveItem(wrapped, side, "down");
    expect(path && placeOf(path)).toBe("1.0.s:1.0");
    expect(listAt(graph, [...build, "sides", 0, "items"])).toEqual([]);
  });

  it("keeps a reference to a renamed step, and undoes typing in one go", () => {
    let history = startHistory(FLOW);
    for (const name of ["Buil", "", "Make"]) {
      history = commit(history, renameItem(history.graph, build, name), "name");
    }
    expect(itemAt(history.graph, build)).toMatchObject({ name: "Make" });
    expect(itemAt(history.graph, ["items", 1, "items", 2])).toMatchObject({
      doer: { otherAccountThan: "Make" },
    });
    expect(undo(history).graph).toBe(FLOW);
  });

  it.each([
    ["Plan B", "Plan B", "Plan B"],
    // The name of another step is refused, so the step keeps its last own name.
    ["Plan", "Pla", "Pla"],
  ])("typed over as %s, a step takes no other step's references", (typed, name, reference) => {
    let graph = renameItem(FLOW, build, "");
    for (let end = 1; end <= typed.length; end += 1) {
      graph = renameItem(graph, build, typed.slice(0, end));
    }
    expect(itemAt(graph, build)).toMatchObject({ name });
    expect(itemAt(graph, ["items", 0])).toMatchObject({ name: "Plan" });
    expect(itemAt(graph, ["items", 1, "items", 2])).toMatchObject({
      doer: { otherAccountThan: reference },
    });
  });

  it("draws the entries of a run at the places the Host names", () => {
    const [plan] = FLOW.items;
    const each: GraphItem = {
      kind: "for-each",
      over: "parts",
      as: "part",
      stopOthers: "never",
      items: [plan!],
    };
    const graph = { ...FLOW, items: [plan!, each] };
    const places = (entries?: Parameters<typeof layoutFlow>[1]) =>
      layoutFlow(graph, entries).boxes.map(({ place }) => place);
    expect(places()).toEqual(["0", "1", "1.0"]);
    const run = [
      { place: "1.e:0", name: "app" },
      { place: "1.e:1", name: "server" },
    ];
    expect(places({ entries: new Map([["1", run]]) })).toEqual([
      "0",
      "1",
      "1.e:0",
      "1.e:0.0",
      "1.e:1",
      "1.e:1.0",
    ]);
    expect(places({ entries: new Map([["1", []]]) })).toEqual(["0", "1"]);
  });

  it("says which item has an unfinished field", () => {
    const graph = renameItem(FLOW, build, "");
    expect(formatProblems(graph)).toContainEqual({ place: "1.0", field: "name" });
  });
});

/** What an entry takes up; nothing without a value. */
function lengthOf([key, value]: readonly [string, string | undefined]): number {
  return value === undefined ? 0 : key.length + value.length;
}

/**
 * One browser's storage, with the lock of a browser that has none of its own. Every call takes a
 * turn, so two tabs' calls fall between each other. The room is in characters, keys included.
 */
function browser(stored: Record<string, string> = {}, space = { room: Infinity }) {
  const held = new Map(Object.entries(stored));
  const turn = () => new Promise<void>((resolve) => setTimeout(resolve, 0));
  const storage: KeyedStorage = {
    getAllKeys: () => turn().then(() => [...held.keys()]),
    getItem: (key) => turn().then(() => held.get(key) ?? null),
    setItem: async (key, value) => {
      await turn();
      const grown = key.length + value.length - lengthOf([key, held.get(key)]);
      const taken = [...held].reduce((sum, entry) => sum + lengthOf(entry), 0);
      if (grown > 0 && taken + grown > space.room) throw new Error("full");
      held.set(key, value);
    },
    removeItem: (key) => turn().then(() => void held.delete(key)),
  };
  const lock = turnsByName();
  const tab = () => ({
    store: deviceFlowStore(storage, lock, "host"),
    stored: flowStorage(storage, lock, "host"),
  });
  /** The same browser once the Host keeps the versions. */
  const hostTab = (client: SavedGraphClient) => {
    const drafts = flowStorage(storage, lock, "host", "host");
    return { store: hostFlowStore(() => client, drafts), stored: drafts };
  };
  return { held, tab, hostTab };
}

function flowNamed(id: string, version = 1, name = id): SavedGraph {
  return { ...FLOW, id, version, name };
}

/** Deep enough that the format's own check would overflow the stack. */
function nestedFlow(id: string, version = 1): SavedGraph {
  let items = FLOW.items;
  for (let level = 0; level < 1500; level += 1) {
    items = [{ kind: "repeat", items, until: { outcome: "done" }, limit: { rounds: 1 } }] as never;
  }
  return { ...flowNamed(id, version), items };
}

const numbersOf = (versions: readonly SavedGraph[]) => versions.map(({ version }) => version);

describe("flows on this device", () => {
  const good = flowNamed("good");
  const bad = { ...flowNamed("mixed", 2), format: 99 };
  const draft = { basedOn: 1, graph: flowNamed("mixed", 1, "Changed") };
  const deep = nestedFlow("mixed", 2);
  const deepDraft = JSON.stringify({ basedOn: 1, graph: deep, stamp: "one" });
  const old = (value: unknown) => ({
    "graph-flows:host": typeof value === "string" ? value : JSON.stringify(value),
  });

  it.each([
    [
      "one bad version in the old single entry",
      old({
        good: { versions: [good], draft: null },
        mixed: { versions: [flowNamed("mixed"), bad], draft },
      }),
      { good: [1], mixed: [1] },
      [{ flowId: "mixed", version: 2, raw: JSON.stringify(bad) }],
    ],
    [
      "flows named after what every object has",
      old(
        `{"good":${JSON.stringify({ versions: [good], draft: null })},` +
          `"constructor":${JSON.stringify({ draft: { basedOn: null, graph: flowNamed("constructor") } })},` +
          `"__proto__":${JSON.stringify({ versions: [flowNamed("__proto__")], draft: null })}}`,
      ),
      { good: [1] },
      [{ flowId: "__proto__", version: 1, raw: JSON.stringify(flowNamed("__proto__")) }],
    ],
    [
      "an old entry that is not JSON",
      old('{"good":'),
      {},
      [{ flowId: null, version: null, raw: '{"good":' }],
    ],
    [
      "one bad entry among the new ones",
      {
        "graph-flows:host:version:good:1": JSON.stringify(good),
        "graph-flows:host:version:mixed:1": JSON.stringify(flowNamed("mixed")),
        "graph-flows:host:version:mixed:2": "{",
      },
      { good: [1], mixed: [1] },
      [{ flowId: "mixed", version: 2, raw: "{" }],
    ],
    [
      "a version nested too deep in the old single entry",
      old({
        good: { versions: [good], draft: null },
        mixed: { versions: [flowNamed("mixed"), deep], draft },
      }),
      { good: [1], mixed: [1] },
      [{ flowId: "mixed", version: 2, raw: JSON.stringify(deep) }],
    ],
    [
      "a version and a draft nested too deep among the new ones",
      {
        "graph-flows:host:version:good:1": JSON.stringify(good),
        "graph-flows:host:version:mixed:1": JSON.stringify(flowNamed("mixed")),
        "graph-flows:host:version:mixed:2": JSON.stringify(deep),
        "graph-flows:host:draft:mixed": deepDraft,
      },
      { good: [1], mixed: [1] },
      [
        { flowId: "mixed", version: 2, raw: JSON.stringify(deep) },
        { flowId: "mixed", version: null, raw: deepDraft },
      ],
    ],
  ])("keeps and names %s", async (_name, stored, versions, unreadable) => {
    const { held, tab } = browser(stored);
    const { store, stored: device } = tab();
    await store.list();
    const flows = await device.flows();
    const read: Record<string, number[]> = {};
    for (const flow of flows) if (flow.versions.length) read[flow.id] = numbersOf(flow.versions);
    expect(read).toEqual(versions);
    expect(await device.unreadable()).toEqual(unreadable);
    for (const [key, value] of Object.entries(stored)) expect(held.get(key)).toBe(value);
    if (!("mixed" in versions)) return;
    // A save never takes the number of a version that cannot be read.
    expect(await store.save(flowNamed("mixed"), 1)).toMatchObject({ graph: { version: 3 } });
    expect(await tab().stored.unreadable()).toEqual(unreadable);
  });

  it.each(["constructor", "toString", "valueof"])("saves a flow with the id %s", async (word) => {
    const id = word.toLowerCase();
    const { store, stored } = browser().tab();
    await stored.writeDraft(id, { basedOn: null, graph: flowNamed(id) }, null);
    expect(await store.save(flowNamed(id), null)).toMatchObject({ graph: { version: 1 } });
    expect(await store.save(flowNamed("__proto__"), null)).toMatchObject({ kind: "problems" });
    expect((await store.list()).map((flow) => flow.id)).toContain(id);
  });

  it("gives the owner's own version over a starter's with the same number", async () => {
    const mine = { ...FLOW, name: "Mine" };
    const key = `graph-flows:host:version:${mine.id}:${mine.version}`;
    const { store } = browser({ [key]: JSON.stringify(mine) }).tab();
    expect(await store.versions(mine.id)).toEqual([mine.version]);
    expect(await store.get(mine.id, mine.version)).toEqual(await store.get(mine.id));
    expect(await store.get(mine.id)).toEqual(mine);
    expect(await store.save(mine, mine.version)).toMatchObject({
      graph: { version: mine.version + 1 },
    });
  });

  it("splits the old entry inside the first write, without waiting for itself", async () => {
    const { tab } = browser(old({ mixed: { versions: [flowNamed("mixed")], draft } }));
    const [{ store }, { stored }] = [tab(), tab()];
    const [saved, started] = await Promise.all([
      store.save(flowNamed("mixed"), 1),
      stored.startFlow(flowNamed("mixed")),
    ]);
    expect(saved).toMatchObject({ kind: "saved", graph: { version: 2 } });
    expect(started).toBe(false);
    expect((await stored.flow("mixed")).draft).toMatchObject(draft);
  });

  it("splits the old entry once, and brings no discarded draft back", async () => {
    const { tab } = browser(old({ mixed: { versions: [flowNamed("mixed")], draft } }));
    const { stored } = tab();
    const opened = (await stored.flow("mixed")).draft;
    expect(opened).toMatchObject(draft);
    await stored.writeDraft("mixed", null, opened?.stamp ?? null);
    expect((await tab().stored.flow("mixed")).draft).toBeNull();
  });

  it("reads the old entry while a full storage has no room to split it", async () => {
    const space = { room: 0 };
    const entry = old({ mixed: { versions: [flowNamed("mixed"), bad], draft } });
    const { held, tab } = browser(entry, space);
    const read = async () => {
      const { stored } = tab();
      const { versions, draft: opened } = await stored.flow("mixed");
      return [numbersOf(versions), opened, await stored.unreadable()];
    };
    const before = await read();
    expect(before).toMatchObject([[1], draft, [{ flowId: "mixed", version: 2 }]]);
    // Nor is there room to note that the draft is gone, so discarding it fails rather than lies.
    const { stored } = tab();
    const stamp = (await stored.flow("mixed")).draft?.stamp ?? null;
    await expect(stored.writeDraft("mixed", null, stamp)).rejects.toThrow("full");
    expect([...held.keys()]).toEqual(Object.keys(entry));
    space.room = Infinity;
    expect(await read()).toEqual(before);
  });

  const end: GraphItem = { kind: "end", name: "Done" };
  it.each([
    ["discarded", null, null],
    ["replaced", { basedOn: 1, graph: { ...flowNamed("mixed", 1, "New"), items: [end] } }, "New"],
  ])("a draft %s before the split is whole stays so", async (_name, next, name) => {
    const entry = old({ mixed: { versions: [flowNamed("mixed")], draft } });
    const whole = browser(entry);
    await whole.tab().stored.flows();
    // Room for both parts of the old entry, but not for the note that it is split.
    whole.held.delete("graph-flows:host:split");
    const space = { room: [...whole.held].reduce((sum, each) => sum + lengthOf(each), 0) };
    const { held, tab } = browser(entry, space);
    const opened = (await tab().stored.flow("mixed")).draft;
    expect(opened).toMatchObject(draft);
    expect(held.has("graph-flows:host:split")).toBe(false);
    const written = await tab().stored.writeDraft("mixed", next, opened?.stamp ?? null);
    expect(written.kind).toBe("written");
    for (const room of [space.room, Infinity]) {
      space.room = room;
      expect((await tab().stored.flow("mixed")).draft?.graph.name ?? null).toBe(name);
      expect(await tab().stored.unreadable()).toEqual([]);
    }
    expect(held.has("graph-flows:host:split")).toBe(true);
  });

  it("refuses a version that only its longer number makes too large", async () => {
    const { held, tab } = browser();
    const { store, stored } = tab();
    const [step] = FLOW.items;
    const filled = (brief: string) =>
      ({ ...flowNamed("large", 9), items: [{ ...step, brief }] }) as SavedGraph;
    const exact = filled("x".repeat(200_000 - JSON.stringify(filled("")).length));
    expect(JSON.stringify(exact)).toHaveLength(200_000);
    held.set("graph-flows:host:version:large:9", JSON.stringify(exact));
    expect(await store.save(exact, 9)).toEqual({
      kind: "problems",
      problems: [{ place: null, field: "size" }],
    });
    expect(await store.versions("large")).toEqual([9]);
    expect(await stored.unreadable()).toEqual([]);
  });

  it("refuses a flow it could not read again", async () => {
    const { held, tab } = browser();
    const { store, stored } = tab();
    const graph = nestedFlow("deep");
    const refused = { kind: "problems", problems: [{ place: null, field: "size" }] };
    expect(await store.save(graph, null)).toEqual(refused);
    await expect(stored.writeDraft("deep", { basedOn: null, graph }, null)).rejects.toThrow(
      FlowTooLargeError,
    );
    expect([...held.keys()]).toEqual([]);
  });

  it("starts a flow only where nothing is stored, and leaves what is there alone", async () => {
    const key = "graph-flows:host:draft:broken";
    const { held, tab } = browser({ [key]: "{" });
    const [one, two] = [tab().stored, tab().stored];
    // Of two that take the same id at once, one starts it.
    const mine = [flowNamed("a", 1, "One"), flowNamed("a", 1, "Two")] as const;
    expect(await Promise.all([one.startFlow(mine[0]), two.startFlow(mine[1])])).toEqual([
      true,
      false,
    ]);
    const { uid } = await one.readChat("a");
    await one.writeChatThread("a", uid, "thread");
    const before = new Map(held);
    expect(await two.startFlow(mine[1])).toBe(false);
    expect(await two.startFlow(flowNamed("broken"))).toBe(false);
    expect(held).toEqual(before);
    expect((await one.flow("a")).draft).toMatchObject({ graph: { name: "One" } });
  });

  it("keeps both of two unreadable drafts replaced at once", async () => {
    const { tab } = browser({ "graph-flows:host:draft:a": "{", "graph-flows:host:draft:b": "[" });
    await Promise.all([
      tab().stored.writeDraft("a", { basedOn: null, graph: flowNamed("a") }, null),
      tab().stored.writeDraft("b", { basedOn: null, graph: flowNamed("b") }, null),
    ]);
    const kept = await tab().stored.unreadable();
    expect(kept.map(({ raw }) => raw).sort()).toEqual(["[", "{"]);
  });

  it("keeps an unreadable draft when a new one replaces it", async () => {
    const { tab } = browser({ "graph-flows:host:draft:mixed": "{" });
    await tab().stored.writeDraft("mixed", draft, null);
    expect((await tab().stored.flow("mixed")).draft).toMatchObject(draft);
    expect(await tab().stored.unreadable()).toEqual([{ flowId: "mixed", version: null, raw: "{" }]);
  });

  it.each<
    [
      string,
      (one: ReturnType<ReturnType<typeof browser>["tab"]>, two: typeof one) => Promise<unknown>[],
      unknown[],
      string[],
    ]
  >([
    [
      "save different flows",
      (one, two) => [one.store.save(flowNamed("a"), null), two.store.save(flowNamed("b"), null)],
      [{ kind: "saved" }, { kind: "saved" }],
      ["version:a:1", "version:b:1"],
    ],
    [
      "save the same flow from the same version",
      (one, two) => [one.store.save(flowNamed("a"), null), two.store.save(flowNamed("a"), null)],
      [{ kind: "saved" }, { kind: "newer-version", version: 1 }],
      ["version:a:1"],
    ],
    [
      "write the same draft",
      (one, two) => [
        one.stored.writeDraft("a", { basedOn: null, graph: flowNamed("a", 1, "One") }, null),
        two.stored.writeDraft("a", { basedOn: null, graph: flowNamed("a", 1, "Two") }, null),
      ],
      [{ kind: "written" }, { kind: "elsewhere", draft: { graph: { name: "One" } } }],
      ["draft:a"],
    ],
  ])("two tabs that %s", async (_name, write, answers, keys) => {
    const { held, tab } = browser();
    expect(await Promise.all(write(tab(), tab()))).toMatchObject(answers);
    expect([...held.keys()].map((key) => key.replace("graph-flows:host:", ""))).toEqual(keys);
  });

  it("gives a chat's thread only to the flow that started it", async () => {
    const { held, tab } = browser();
    const { stored } = tab();
    const { uid } = await stored.readChat("a");
    expect(await stored.writeChatThread("a", uid, "thread")).toBe(true);
    expect(await stored.readChat("a")).toEqual({ uid, threadId: "thread" });
    // Started again under an id used before, with nothing left of the first one but its chat.
    expect([...held.keys()]).toEqual(["graph-flows:host:chat:a"]);
    expect(await stored.startFlow(flowNamed("a"))).toBe(true);
    expect((await stored.readChat("a")).threadId).toBeNull();
    expect(await stored.writeChatThread("a", uid, "thread")).toBe(false);
  });
});

/** A Host's saved graphs, with the answers its daemon gives. A string is a flow it cannot read. */
function hostWith(saved: Record<string, SavedGraph[] | string>) {
  const graphs = new Map(Object.entries(saved));
  const versionsOf = (id: string) => {
    const found = graphs.get(id) ?? [];
    return typeof found === "string" ? [] : found;
  };
  const damageOf = (id: string) => {
    const found = graphs.get(id);
    return typeof found === "string" ? found : null;
  };
  const answer = { requestId: "", code: null as string | null, error: null as string | null };
  const client: SavedGraphClient = {
    listGraphs: async () => ({
      ...answer,
      graphs: [...graphs.keys()].map((graphId) => {
        const newest = versionsOf(graphId).at(-1);
        return newest
          ? { graphId, version: newest.version, name: newest.name }
          : { graphId, version: 0, damage: damageOf(graphId) ?? undefined };
      }),
    }),
    getGraph: async (graphId, version) => {
      const damage = damageOf(graphId);
      const versions = versionsOf(graphId);
      const wanted = version ?? versions.at(-1)?.version;
      return {
        ...answer,
        ...(damage === null ? {} : { code: "failed", error: damage }),
        graphId,
        graph: versions.find((graph) => graph.version === wanted) ?? null,
        versions: versions.map((graph) => graph.version),
      };
    },
    checkGraph: async () => ({ ...answer, problems: [] }),
    saveGraph: async (draft, basedOn) => {
      const graph = draft as SavedGraph;
      const versions = versionsOf(graph.id);
      const newest = versions.at(-1)?.version ?? null;
      const refused = { ...answer, graph: null, problems: [] };
      if (basedOn !== null && !versions.some(({ version }) => version === basedOn)) {
        return { ...refused, code: "refused", error: "never had it" };
      }
      if (newest !== null && newest !== basedOn) {
        return { ...refused, code: "newer_version", error: "newer", newestVersion: newest };
      }
      const next = { ...graph, version: (newest ?? 0) + 1 };
      graphs.set(graph.id, [...versions, next]);
      return { ...answer, graph: next, problems: [] };
    },
  };
  return client;
}

describe("flows the Host keeps", () => {
  const ownVersions = {
    "graph-flows:host:version:mine:1": JSON.stringify(flowNamed("mine", 1, "First")),
    "graph-flows:host:version:mine:2": JSON.stringify(flowNamed("mine", 2, "Second")),
  };

  it.each([
    ["saved on the Host", {}, null, { version: 1, name: "Second" }],
    [
      "discarded for the Host's",
      { mine: [flowNamed("mine", 1, "Theirs")] },
      1,
      { version: 1, name: "Theirs" },
    ],
  ])(
    "shows a version saved only here as a draft until it is %s",
    async (_name, saved, newest, shown) => {
      const { held, hostTab, tab } = browser(ownVersions);
      const { store, stored } = hostTab(hostWith(saved));
      const row = async () => (await store.list()).find(({ id }) => id === "mine");
      expect(await row()).toMatchObject({ version: newest, hasDraft: true });
      const { draft } = await store.open("mine");
      expect(draft).toMatchObject({ basedOn: null, graph: { name: "Second" } });
      if (draft && newest === null) await store.save(draft.graph, draft.basedOn);
      await stored.writeDraft("mine", null, draft?.stamp ?? null);
      expect(await row()).toMatchObject({ ...shown, hasDraft: false });
      expect(await store.open("mine")).toMatchObject({ newest: shown, draft: null });
      // Still here for an app that does not know of the Host's, and a later one is work again.
      for (const [key, value] of Object.entries(ownVersions)) expect(held.get(key)).toBe(value);
      await tab().store.save(flowNamed("mine", 2, "Third"), 2);
      expect((await store.open("mine")).draft).toMatchObject({ graph: { name: "Third" } });
    },
  );

  it("brings no version back whose draft was discarded while the old entry had no room", async () => {
    const legacy = {
      mine: {
        versions: [flowNamed("mine")],
        draft: { basedOn: 1, graph: flowNamed("mine", 1, "Changed") },
      },
    };
    const entry: [string, string] = ["graph-flows:host", JSON.stringify(legacy)];
    // Room for the note that the draft is gone, and for no part of the old entry.
    const space = { room: lengthOf(entry) + 200 };
    const { held, hostTab } = browser(Object.fromEntries([entry]), space);
    const { store, stored } = hostTab(hostWith({ mine: [flowNamed("mine", 1, "Theirs")] }));
    const { draft } = await store.open("mine");
    expect(draft).toMatchObject({ graph: { name: "Changed" } });
    await stored.writeDraft("mine", null, draft?.stamp ?? null);
    for (const room of [space.room, Infinity]) {
      space.room = room;
      expect(await store.open("mine")).toMatchObject({ newest: { name: "Theirs" }, draft: null });
    }
    expect(held.get(entry[0])).toBe(entry[1]);
  });

  const mine = flowNamed("flow", 1, "Mine");
  const [first, theirs] = [flowNamed("flow", 1, "First"), flowNamed("flow", 2, "Theirs")];
  it.each<[string, SavedGraph[], number | null, object]>([
    ["over a newer version", [first, theirs], 1, { kind: "newer-version", version: 2 }],
    [
      "again after its answer was lost",
      [first, { ...mine, version: 2 }],
      1,
      { kind: "saved", graph: { version: 2 } },
    ],
    ["from a version the Host lost", [first], 5, { kind: "newer-version", version: 1 }],
    ["of a flow the Host lost", [], 5, { kind: "saved", graph: { version: 1, name: "Mine" } }],
  ])("answers a save %s", async (_name, saved, basedOn, result) => {
    const client = hostWith(saved.length ? { flow: saved } : {});
    const { store } = browser().hostTab(client);
    expect(await store.save(mine, basedOn)).toMatchObject(result);
  });

  it("opens a draft of a flow that the Host cannot read, and says why without one", async () => {
    const { store, stored } = browser().hostTab(hostWith({ flow: "It is broken." }));
    expect(await store.list()).toContainEqual(
      expect.objectContaining({ id: "flow", version: 0, damage: "It is broken." }),
    );
    await expect(store.open("flow")).rejects.toThrow("It is broken.");
    await stored.writeDraft("flow", { basedOn: null, graph: mine }, null);
    expect(await store.open("flow")).toMatchObject({ newest: null, draft: { graph: mine } });
  });

  it("tells flows apart by what they say, not by their version or the order of their fields", () => {
    const { name, ...rest } = first;
    expect(sameFlow(first, { ...rest, version: 7, name })).toBe(true);
    expect(sameFlow(first, mine)).toBe(false);
  });
});
