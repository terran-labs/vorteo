import { expect, it } from "vitest";
import type { TidyPlan, TidyUndo, TidyUndoFolder } from "@/folders-view/model/tidy";
import { readTreeState, type ThreadRef, type TreePatch } from "@/folders-view/model/tree-wire";
import {
  applyTidy,
  commitTidyPatches,
  createTidyRunner,
  settleTidyUndo,
  undoTidy,
  type TidyAnswer,
  type TidyEffects,
  type TidyMessage,
  type TidyRunPorts,
} from "./tidy-run";
import { undoLastTidy } from "./undo-last-tidy";

const AT = "2026-12-20T00:00:00.000Z";
const CABINETS: ThreadRef = { serverId: "host", threadId: "cabinets" };
const GROUT: ThreadRef = { serverId: "host", threadId: "grout" };

function undoFolder(id: string, thread: ThreadRef, title: TidyUndoFolder["title"]): TidyUndoFolder {
  return {
    folder: { id, name: id, parentId: null, createdAt: AT },
    thread,
    pinned: false,
    collapsed: false,
    place: null,
    before: undefined,
    title,
  };
}

function recordingEffects(failing: ReadonlySet<string> = new Set()) {
  const events: string[] = [];
  const effects: TidyEffects = {
    commit(patch) {
      const folders = Object.keys(patch.treeFolders ?? {});
      events.push(
        folders.length > 0
          ? `commit ${folders.join(",")}`
          : `arrange ${Object.keys(patch.treeOrder ?? {}).join(",")}`,
      );
    },
    async setTitle(thread, title) {
      events.push(`title ${thread.threadId} ${title}`);
      if (failing.has(thread.threadId)) throw new Error("Daemon offline");
    },
  };
  return { events, effects };
}

/** The Host has answered; the folders named here are still stored, as when it kept them. */
function answeredKeeping(...kept: string[]): TidyAnswer {
  return {
    answered: Promise.resolve(),
    isStored: (folderId) => kept.includes(folderId),
    stillWanted: () => true,
    currentTitle: () => null,
  };
}

const FOLD: TreePatch = { treeFolders: { kitchen: null, bathroom: null } };
const ARRANGE_KITCHEN: TreePatch = { treeOrder: { "folder:kitchen": ["thread:host:cabinets"] } };
const ARRANGE_BATHROOM: TreePatch = { treeOrder: { "folder:bathroom": ["thread:host:grout"] } };
const PLAN: TidyPlan = {
  patches: [ARRANGE_KITCHEN, ARRANGE_BATHROOM, FOLD],
  titles: [
    { thread: CABINETS, title: "Oak St Kitchen" },
    { thread: GROUT, title: "Elm Ave Bathroom" },
  ],
  skipped: [],
  undo: {
    at: AT,
    folders: [undoFolder("kitchen", CABINETS, null), undoFolder("bathroom", GROUT, null)],
  },
};

it("commits the arrangements and the fold before any title is written", async () => {
  const { events, effects } = recordingEffects();
  const outcome = await applyTidy(PLAN, effects, answeredKeeping());
  expect(outcome).toMatchObject({ folded: 2, kept: 0, titleFailures: [] });
  expect(events).toEqual([
    "arrange folder:kitchen",
    "arrange folder:bathroom",
    "commit kitchen,bathroom",
    "title cabinets Oak St Kitchen",
    "title grout Elm Ave Bathroom",
  ]);
});

it("commits a plan's patches in their order", () => {
  const committed: TreePatch[] = [];
  commitTidyPatches(PLAN.patches, (patch) => committed.push(patch));
  expect(committed).toEqual([ARRANGE_KITCHEN, ARRANGE_BATHROOM, FOLD]);
});

it("reports a title that fails and still writes the rest", async () => {
  const { events, effects } = recordingEffects(new Set(["cabinets"]));
  const result = await applyTidy(PLAN, effects, answeredKeeping());
  expect(result.titleFailures).toEqual([CABINETS]);
  expect(events).toContain("title grout Elm Ave Bathroom");
});

it("leaves a title alone on undo when the thread was renamed after the tidy", async () => {
  const { events, effects } = recordingEffects();
  const undo: TidyUndo = {
    at: AT,
    folders: [
      undoFolder("kitchen", CABINETS, {
        previous: "Cabinet measurements",
        tidied: "Oak St Kitchen",
      }),
      undoFolder("bathroom", GROUT, { previous: "Tile grout colors", tidied: "Elm Ave Bathroom" }),
    ],
  };
  const result = await undoTidy({
    state: readTreeState({}),
    undo,
    currentTitle: (thread) =>
      thread.threadId === "cabinets" ? "Island lighting layout" : "Elm Ave Bathroom",
    takesPlace: () => true,
    editId: "undo-edit",
    effects,
  });
  expect(result.restored).toBe(2);
  expect(events[0]).toBe("commit kitchen,bathroom");
  expect(events.filter((event) => event.startsWith("title"))).toEqual([
    "title grout Tile grout colors",
  ]);
});

it("does nothing for a plan with no fold and no titles", async () => {
  const { events, effects } = recordingEffects();
  const empty: TidyPlan = { patches: [], titles: [], skipped: [], undo: { at: AT, folders: [] } };
  const outcome = await applyTidy(empty, effects, answeredKeeping());
  expect(outcome).toMatchObject({ folded: 0, kept: 0, titleFailures: [] });
  expect(events).toEqual([]);
});

it("H1: counts a fold the Host refused as kept and leaves it out of the undo record", () => {
  const stored = new Set(["bathroom"]);
  const settled = settleTidyUndo(PLAN.undo, (folderId) => stored.has(folderId));
  expect(settled.kept).toBe(1);
  expect(settled.undo.folders.map(({ folder }) => folder.id)).toEqual(["kitchen"]);
});

it("S1: renames no thread whose fold the Host refused, and keeps only the taken folds to undo", async () => {
  const { events, effects } = recordingEffects();
  const outcome = await applyTidy(PLAN, effects, answeredKeeping("bathroom"));
  expect(events.filter((event) => event.startsWith("title"))).toEqual([
    "title cabinets Oak St Kitchen",
  ]);
  expect(outcome.kept).toBe(1);
  expect(outcome.undo.folders.map(({ folder }) => folder.id)).toEqual(["kitchen"]);
});

const KITCHEN_TITLE = { previous: "Cabinet measurements", tidied: "Oak St Kitchen" };
const BATHROOM_TITLE = { previous: "Tile grout colors", tidied: "Elm Ave Bathroom" };
const TITLED_PLAN: TidyPlan = {
  ...PLAN,
  undo: {
    at: AT,
    folders: [
      undoFolder("kitchen", CABINETS, KITCHEN_TITLE),
      undoFolder("bathroom", GROUT, BATHROOM_TITLE),
    ],
  },
};

/**
 * The runner over fakes. The Host's answer, each title write and the set-up hold are held until
 * the test lets them go. Titles shown by the session store change only when the test says.
 */
function runnerHarness() {
  const events: string[] = [];
  const answers: PromiseWithResolvers<boolean>[] = [];
  const titleWrites: PromiseWithResolvers<void>[] = [];
  const setupHold = Promise.withResolvers<void>();
  let setupHeld = false;
  const stored = new Set<string>();
  const shown = new Map<string, string>([
    ["cabinets", KITCHEN_TITLE.previous],
    ["grout", BATHROOM_TITLE.previous],
  ]);
  const messages: TidyMessage[] = [];
  let kept: TidyUndo | null = null;
  let toastOnScreen = false;
  const reports: { kept: number; namesFailed: boolean }[] = [];
  let pressUndo: () => void = () => {};
  let active = 0;
  const ports: TidyRunPorts = {
    effects: {
      commit(patch) {
        const folders = Object.entries(patch.treeFolders ?? {});
        if (folders.length === 0) return;
        for (const [id, record] of folders) {
          if (record === null) stored.delete(id);
          else stored.add(id);
        }
        events.push(
          `${patch.restoreFolders ? "restore" : "fold"} ${folders.map(([id]) => id).join(",")}`,
        );
      },
      setTitle(thread, title) {
        events.push(`title ${thread.threadId} ${title}`);
        const write = Promise.withResolvers<void>();
        titleWrites.push(write);
        return write.promise;
      },
    },
    waitForAnswer() {
      const answer = Promise.withResolvers<boolean>();
      answers.push(answer);
      return { acknowledged: answer.promise, stop: () => answer.resolve(false) };
    },
    isStored: (folderId) => stored.has(folderId),
    currentTitle: (thread) => shown.get(thread.threadId) ?? null,
    takesPlace: () => true,
    readState: () => readTreeState({}),
    newEditId: () => "undo-edit",
    whenSetupSettled: () => (setupHeld ? setupHold.promise : Promise.resolve()),
    keepUndo(undo) {
      kept = undo.folders.length === 0 ? null : undo;
    },
    dropUndo(at) {
      if (kept?.at === at) kept = null;
    },
    showDone(_at, onUndo) {
      toastOnScreen = true;
      pressUndo = onUndo;
      return {
        dismiss() {
          toastOnScreen = false;
        },
        isShown: () => toastOnScreen,
        report(count, namesFailed) {
          reports.push({ kept: count, namesFailed });
        },
      };
    },
    notify(message) {
      messages.push(message);
    },
    runs: {
      active: () => active,
      begin() {
        active += 1;
      },
      end() {
        active -= 1;
      },
    },
  };
  return {
    ports,
    runner: createTidyRunner(ports),
    /** A second runner over the same ports, as when both lists are mounted. */
    secondRunner: () => createTidyRunner(ports),
    events,
    messages,
    reports,
    stored,
    shown,
    pressUndo: () => pressUndo(),
    answer: (index: number) => answers[index]!,
    titleWrite: (index: number) => titleWrites[index]!,
    holdSetup() {
      setupHeld = true;
    },
    releaseSetup() {
      setupHeld = false;
      setupHold.resolve();
    },
    /** Lets every name write finish, including ones started by the writes before them. */
    async releaseTitles() {
      for (let round = 0; round < 5; round += 1) {
        await settle();
        for (const write of titleWrites) write.resolve();
      }
    },
    replaceToast() {
      toastOnScreen = false;
    },
    kept: () => kept,
    running: () => active > 0,
  };
}

async function settle(): Promise<void> {
  for (let turn = 0; turn < 20; turn += 1) await Promise.resolve();
}

it("an Undo pressed while a name is being written puts that name back, and keeps the record until the Host answers", async () => {
  const h = runnerHarness();
  h.stored.add("kitchen").add("bathroom");
  const run = h.runner.run({ ...TITLED_PLAN, titles: TITLED_PLAN.titles.slice(0, 1) });
  h.answer(0).resolve(true);
  await settle();
  // The kitchen's name is on its way; the store still shows the old one.
  expect(h.events).toContain("title cabinets Oak St Kitchen");
  h.pressUndo();
  h.titleWrite(0).resolve();
  await settle();
  // The written name is put back, though the store had not yet shown it.
  expect(h.events.filter((event) => event.startsWith("title"))).toEqual([
    "title cabinets Oak St Kitchen",
    "title cabinets Cabinet measurements",
  ]);
  h.titleWrite(1).resolve();
  await settle();
  // The record survives until the Host has answered the restore.
  expect(h.kept()).not.toBeNull();
  h.answer(1).resolve(true);
  await run;
  await settle();
  expect(h.kept()).toBeNull();
});

it("an Undo before the Host answers waits for the settled plan and for a set-up to finish", async () => {
  const h = runnerHarness();
  h.stored.add("kitchen").add("bathroom");
  const run = h.runner.run(TITLED_PLAN);
  h.holdSetup();
  h.pressUndo();
  await settle();
  expect(h.events.filter((event) => event.startsWith("restore"))).toEqual([]);
  // The Host took the kitchen and kept the bathroom.
  h.stored.add("bathroom");
  h.answer(0).resolve(true);
  await settle();
  expect(h.events.filter((event) => event.startsWith("restore"))).toEqual([]);
  h.releaseSetup();
  await settle();
  // Only the fold the Host took is put back, and no name was written.
  expect(h.events.filter((event) => event.startsWith("restore"))).toEqual(["restore kitchen"]);
  expect(h.events.filter((event) => event.startsWith("title"))).toEqual([]);
  h.answer(1).resolve(true);
  await run;
});

it("a second tidy waits until the first has settled, and never overwrites its record", async () => {
  const h = runnerHarness();
  h.stored.add("kitchen").add("bathroom");
  const first = h.runner.run({ ...TITLED_PLAN, titles: [] });
  expect(h.running()).toBe(true);
  const second: TidyPlan = {
    patches: [{ treeFolders: { deck: null } }],
    titles: [],
    skipped: [],
    undo: { at: "2026-12-20T00:00:05.000Z", folders: [undoFolder("deck", GROUT, null)] },
  };
  expect(await h.runner.run(second)).toBe("busy");
  // A runner made by the other list shares the same count.
  const raced = await Promise.race([
    h.secondRunner().run(second),
    settle().then(() => "still running"),
  ]);
  expect(raced).toBe("busy");
  h.answer(0).resolve(true);
  expect(await first).toBe("done");
  expect(h.kept()?.at).toBe(AT);
  expect(h.running()).toBe(false);
});

it("no tidied toast or Undo when nothing folded, and a report reaches a fresh toast once the first is gone", async () => {
  const none = runnerHarness();
  none.stored.add("kitchen").add("bathroom");
  const refused = none.runner.run({ ...TITLED_PLAN, titles: [] });
  // The Host kept both folders.
  none.stored.add("kitchen").add("bathroom");
  none.answer(0).resolve(true);
  await refused;
  expect(none.messages).toEqual([{ kind: "report", kept: 2, namesFailed: false }]);
  expect(none.reports).toEqual([]);
  expect(none.kept()).toBeNull();

  const replaced = runnerHarness();
  replaced.stored.add("kitchen").add("bathroom");
  const run = replaced.runner.run({ ...TITLED_PLAN, titles: [] });
  replaced.replaceToast();
  replaced.stored.add("bathroom");
  replaced.answer(0).resolve(true);
  await run;
  expect(replaced.reports).toEqual([]);
  expect(replaced.messages).toEqual([{ kind: "report", kept: 1, namesFailed: false }]);
});

it("a name the owner changed while the Host was answering is not overwritten", async () => {
  const h = runnerHarness();
  h.stored.add("kitchen").add("bathroom");
  const run = h.runner.run(TITLED_PLAN);
  h.shown.set("cabinets", "Island lighting layout");
  h.answer(0).resolve(true);
  await h.releaseTitles();
  await run;
  expect(h.events.filter((event) => event.startsWith("title"))).toEqual([
    "title grout Elm Ave Bathroom",
  ]);
});

it("S1: Settings' Undo last tidy keeps the record while the Host refuses the restore, and drops it once all is back", async () => {
  const h = runnerHarness();
  h.ports.keepUndo(PLAN.undo);
  const ports = { ...h.ports, readKept: h.kept };
  const refused = undoLastTidy(ports);
  await settle();
  expect(h.events).toEqual(["restore kitchen,bathroom"]);
  // Until the Host answers, the record is kept.
  expect(h.kept()).toBe(PLAN.undo);
  // The Host refuses: nothing is stored again, so the record stays for another try.
  h.stored.clear();
  h.answer(0).resolve(false);
  expect(await refused).toBe("failed");
  expect(h.kept()).toBe(PLAN.undo);
  const retried = undoLastTidy(ports);
  await settle();
  h.answer(1).resolve(true);
  expect(await retried).toBe("done");
  expect(h.kept()).toBeNull();
});

it("H5: Undo last tidy keeps the record while a name could not be put back, so a retry can finish it", async () => {
  const h = runnerHarness();
  h.ports.keepUndo(TITLED_PLAN.undo);
  h.shown.set("cabinets", KITCHEN_TITLE.tidied).set("grout", BATHROOM_TITLE.tidied);
  const ports = { ...h.ports, readKept: h.kept };
  const first = undoLastTidy(ports);
  await settle();
  // The kitchen's thread is on a daemon that refuses the name; the bathroom's is put back.
  h.titleWrite(0).reject(new Error("Daemon offline"));
  await settle();
  h.titleWrite(1).resolve();
  h.shown.set("grout", BATHROOM_TITLE.previous);
  await settle();
  h.answer(0).resolve(true);
  expect(await first).toBe("failed");
  expect(h.kept()).toBe(TITLED_PLAN.undo);

  const retry = undoLastTidy(ports);
  await settle();
  h.answer(1).resolve(true);
  await h.releaseTitles();
  expect(await retry).toBe("done");
  expect(h.kept()).toBeNull();
});
