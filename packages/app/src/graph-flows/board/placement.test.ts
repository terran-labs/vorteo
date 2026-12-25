import type { GraphRunNode } from "@getpaseo/protocol/graph-runs";
import { describe, expect, it } from "vitest";
import { FACTORY_ONE_ISSUE } from "../model/starters";
import { flowSteps } from "../model/steps";
import { queueIsKnown } from "./factory-tasks";
import { boardColumns, placeFactoryStage, reportedSteps } from "./placement";
import { placeRun, runTasks } from "./run-tasks";
import { sampleTaskList } from "./sample-tasks";
import type { FlowTask } from "./tasks";

const steps = flowSteps(FACTORY_ONE_ISSUE).map(({ place, name }) => ({ id: place, name }));

function columnOf(stage: string, flow = steps): string | undefined {
  const task: FlowTask = {
    key: stage,
    label: null,
    title: stage,
    at: placeFactoryStage(stage) ?? { step: "unknown" },
    reason: null,
    machine: null,
    threads: [],
    pull: null,
    url: null,
    run: null,
  };
  const list = { tasks: [task], waitingKnown: true, moreFinished: false };
  const column = boardColumns(flow, list).find(({ tasks }) => tasks.length > 0);
  return column?.name ?? column?.kind;
}

describe("placing Factory's issues on the board of its flow", () => {
  it.each([
    ["queued", "waiting"],
    ["deferred", "waiting"],
    ["claimed", "Plan"],
    ["planning", "Plan"],
    ["plan-ready", "Plan"],
    ["building", "Build"],
    ["repair", "Build"],
    ["sent-back", "Build"],
    ["checks", "Checks"],
    ["review", "Review"],
    ["accepting", "Accept"],
    ["approved", "Merge"],
    ["merging", "Merge"],
    ["merged", "finished"],
    ["parked", "needs-input"],
    ["blocked", "needs-input"],
  ])("puts %s in %s", (stage, column) => {
    expect(columnOf(stage)).toBe(column);
  });

  it("shows no column that no issue could ever be in", () => {
    const names = reportedSteps(steps).map(({ name }) => name);
    expect(names).toEqual(["Plan", "Build", "Checks", "Review", "Accept", "Merge"]);
  });

  it("keeps a task whose step the flow no longer has", () => {
    expect(columnOf("review", [{ id: "a", name: "Plan" }])).toBe("elsewhere");
  });

  it("does not take a built-in name for a stage", () => {
    expect(placeFactoryStage("constructor")).toBeNull();
  });

  const empty = { fetchedAt: "", error: null, issues: [] };
  it.each([
    ["no queue", null, false, false],
    ["the empty answer before the first read", { ...empty, refreshing: true }, false, false],
    ["an empty queue being read again", { ...empty, refreshing: true }, true, true],
    ["an empty queue", empty, false, true],
  ])("counts what waits only when it was read: %s", (_name, queue, readBefore, known) => {
    expect(queueIsKnown(queue, readBefore)).toBe(known);
  });

  it("gives no sample card anything to open", () => {
    const { tasks } = sampleTaskList("host", 0);
    const hosts = tasks.flatMap(({ threads }) => threads).map(({ serverId }) => serverId);
    const opens = [...tasks.flatMap(({ url, pull }) => [url, pull?.url]), ...hosts].filter(Boolean);
    expect(hosts).not.toContain(undefined);
    expect(opens).toEqual([]);
  });
});

describe("placing the runs of a flow on its board", () => {
  const flow = [
    { id: "0", name: "Plan" },
    { id: "1.0", name: "Check" },
    { id: "2.0", name: "Check" },
  ];
  const step = (id: string, name: string, state: string): GraphRunNode => ({
    id,
    parentId: null,
    kind: "step",
    name,
    state,
  });
  const asking = { ...step("0", "Plan", "needs-input"), needsInput: true, questionId: "q" };
  const trouble: GraphRunNode = { id: "1", parentId: null, kind: "repeat", needsInput: true };

  function placed(state: string, nodes: GraphRunNode[] | null) {
    const run = { runId: "run", graphId: "flow", state };
    const detail = nodes && { ...run, nodes };
    const { tasks } = runTasks({
      open: state === "ended" ? [] : [run],
      ended: state === "ended" ? [run] : [],
      details: new Map([["run", detail]]),
      truncated: false,
    });
    const list = { tasks, waitingKnown: true, moreFinished: false };
    const column = boardColumns(flow, list).find((one) => one.tasks.length > 0);
    return [column?.id, tasks[0]?.reason?.kind ?? null];
  }

  it.each<[string, string, GraphRunNode[] | null, string, string | null]>([
    ["at work", "working", [step("0", "Plan", "at-work")], "step:0", null],
    [
      "at the second of two steps of one name",
      "working",
      [step("2.0", "Check", "at-work")],
      "step:2.0",
      null,
    ],
    ["at a step of a For each", "working", [step("2.e:1.0", "Check", "at-work")], "step:2.0", null],
    [
      "at two steps",
      "working",
      [step("0", "Plan", "at-work"), step("1.0", "Check", "at-work")],
      "step:0",
      "also",
    ],
    ["paused at a step", "paused", [step("0", "Plan", "at-work")], "step:0", null],
    ["asking at a step", "needs-input", [asking], "needs-input", "asks"],
    ["asking what to do about trouble", "needs-input", [trouble], "needs-input", "asks"],
    ["asking, with its steps unread", "needs-input", null, "needs-input", "asks"],
    ["waiting for room", "working", [step("0", "Plan", "waiting-for-room")], "waiting", "room"],
    ["between two steps", "working", [step("0", "Plan", "done")], "waiting", null],
    ["at a step this version lacks", "working", [step("0", "Old", "at-work")], "elsewhere", null],
    ["at work, with its steps unread", "working", null, "elsewhere", "unread"],
    ["in a state from a newer host", "resting", [step("0", "Plan", "done")], "elsewhere", "unread"],
    ["damaged", "damaged", null, "elsewhere", "damaged"],
    ["ended", "ended", null, "finished", null],
  ])("puts a run %s where it belongs", (_name, state, nodes, column, reason) => {
    expect(placed(state, nodes)).toEqual([column, reason]);
  });

  it("names the step a run asks at", () => {
    expect(placeRun({ state: "needs-input" }, [asking]).reason).toEqual({
      kind: "asks",
      step: "Plan",
      questionId: "q",
    });
  });

  it("leaves out a run whose steps are on their way and says older runs are missing", () => {
    const run = { runId: "run", graphId: "flow", state: "working" };
    const ended = Array.from({ length: 21 }, (_, index) => ({
      runId: `${index}`,
      state: "ended",
      endedAt: new Date(index * 1000).toISOString(),
    }));
    const result = runTasks({ open: [run], ended, details: new Map(), truncated: false });
    expect(result.reading).toBe(true);
    expect(result.moreFinished).toBe(true);
    expect(result.tasks.map(({ key }) => key)).toEqual(
      Array.from({ length: 20 }, (_, index) => `${20 - index}`),
    );
  });
});
