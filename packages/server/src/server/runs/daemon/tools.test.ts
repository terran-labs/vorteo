import { expect, it } from "vitest";

import type { StepFinish, StepThread } from "../service.js";
import { stepLabels } from "./labels.js";
import { createGraphRunTools } from "./tools.js";

const labels = stepLabels("run-1", { place: "0", try: 1, attempt: 1 });

function finishStepTool(finishes: [StepThread, StepFinish][]) {
  function notUsed(): never {
    throw new Error("Not used here.");
  }
  const tools = createGraphRunTools({
    callerAgentId: "thread-1",
    agents: {
      getAgent: (id) => ({
        id,
        cwd: "/work",
        labels,
        config: { provider: "claude", cwd: "/work" },
      }),
    },
    runs: {
      saveGraph: notUsed,
      startRun: notUsed,
      viewRun: notUsed,
      pauseRun: notUsed,
      resumeRun: notUsed,
      stopRun: notUsed,
      async finishStep(thread, finish) {
        finishes.push([thread, finish]);
        return { kind: "accepted" };
      },
    },
  });
  const tool = tools.find(({ name }) => name === "finish_step");
  if (!tool) throw new Error("finish_step is missing.");
  return tool;
}

it("finishes only the step the caller's own labels name", async () => {
  const finishes: [StepThread, StepFinish][] = [];
  const tool = finishStepTool(finishes);
  const finish = { outcome: "done", summary: "Built it", values: '{"files":["a.ts"]}' };

  await expect(tool.handler({ ...finish, runId: "run-2" }, {})).rejects.toThrow("runId");
  await expect(tool.handler({ ...finish, values: '{"files":1}' }, {})).rejects.toThrow("values");
  expect(finishes).toEqual([]);

  const reply = await tool.handler(finish, {});
  expect(reply.structuredContent).toMatchObject({ status: "accepted" });
  expect(finishes).toEqual([
    [
      { agentId: "thread-1", labels },
      { outcome: "done", summary: "Built it", values: { files: ["a.ts"] }, commit: null },
    ],
  ]);
});
