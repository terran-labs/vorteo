import { describe, expect, it } from "vitest";
import { FACTORY_ONE_ISSUE } from "../model/starters";
import { flowSteps } from "../model/steps";
import { boardColumns, placeFactoryStage } from "./placement";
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
  };
  const column = boardColumns(flow, [task]).find(({ tasks }) => tasks.length > 0);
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

  it("keeps a task whose step the flow no longer has", () => {
    expect(columnOf("review", [{ id: "a", name: "Plan" }])).toBe("elsewhere");
  });
});
