import { z } from "zod";

import type { ManagedAgent } from "../../agent/agent-manager.js";
import { delegationDisabled } from "../../agent/program-helpers.js";
import {
  PaseoToolInputError,
  type PaseoToolDefinition,
  type PaseoToolResult,
} from "../../agent/tools/types.js";
import {
  MAX_PLANNED_FILES,
  MAX_PLANNED_FILES_KB,
  plannedFileSchema,
  stepResultSchema,
  threadOfLink,
  workItemSchema,
} from "../record/moves.js";
import type { PauseVerdict } from "../engine/driver.js";
import type { RunService, RunView, StepFinishVerdict, StopRunVerdict } from "../service.js";

/**
 * The agent tools around a run. Every input is flat text: some providers drop nested choices from
 * a schema, so a graph and the values of a step are JSON strings.
 *
 * `finish_step` is offered to every thread. The list of tools is built before a new thread is
 * registered, so its labels cannot be read then. The service refuses a thread that does no step.
 */

type CallingThread = Pick<ManagedAgent, "id" | "cwd" | "labels" | "config">;

type ToolRuns = Pick<
  RunService,
  "saveGraph" | "startRun" | "viewRun" | "pauseRun" | "resumeRun" | "stopRun" | "finishStep"
>;

export interface GraphRunToolsOptions {
  /** Absent when this Host does not run saved graphs. No tool is offered then. */
  runs: ToolRuns | null | undefined;
  agents: { getAgent(agentId: string): CallingThread | null };
  /** Whether that thread already runs any command without asking. Absent means no thread does. */
  runsCommandsFreely?: (agentId: string) => boolean;
  /** Whether the caller may use `send_agent_prompt`. Absent means that it may not. */
  maySendMessages?: boolean;
  callerAgentId?: string;
}

const saveGraphInput = z.strictObject({
  graph: z.string().min(1).describe("The graph as JSON text, without a version."),
});

const startRunInput = z.strictObject({
  graphId: z.string().min(1).describe("Id of a saved graph."),
  graphVersion: z
    .number()
    .int()
    .positive()
    .describe("The version to run, as save_graph returned it. Saved graphs are shared."),
  request: z.string().trim().min(1).describe("What this run is for. Every step reads it."),
  runKey: z
    .string()
    .trim()
    .min(1)
    .max(200)
    .describe("Your own name for this run. Use the same key again when you repeat a call."),
  directory: z.string().min(1).optional().describe("Full path to work in. Yours when left out."),
  workItem: workItemSchema
    .optional()
    .describe(
      "What the run works on, when only one run on one Host may: an issue, or a named job such as merge. The run starts only once it holds the lock.",
    ),
  expectedFiles: z
    .array(plannedFileSchema)
    .max(MAX_PLANNED_FILES, `Name at most ${MAX_PLANNED_FILES} planned files, or directories.`)
    .optional()
    .describe(
      `Paths from the repository's root that the run plans to change, when you know. At most ${MAX_PLANNED_FILES}, and ${MAX_PLANNED_FILES_KB} KB together. Kept only with a workItem.`,
    ),
});

const runInput = z.strictObject({ runId: z.string().min(1) });

const controlRunInput = z.strictObject({
  runId: z.string().min(1),
  action: z.enum(["pause", "resume", "stop"]),
});
type RunControl = z.infer<typeof controlRunInput>["action"];

/** What the caller is told: the run changed, or it already stood that way. */
const CONTROL_STATUS: Record<RunControl, { done: string; already: string }> = {
  pause: { done: "paused", already: "already paused" },
  resume: { done: "resumed", already: "was not paused" },
  stop: { done: "stopping", already: "stopping" },
};

const finishStepInput = z.strictObject({
  step: z.string().trim().min(1).optional().describe("The step id, when your brief gives one."),
  outcome: z.string().trim().min(1).describe("One of the outcomes your brief lists."),
  summary: z.string().trim().min(1).describe("What you did and what the next step must know."),
  values: z
    .string()
    .optional()
    .describe('JSON object of the values your brief asks for, such as {"files":["a.ts"]}.'),
  commit: z.string().trim().min(1).optional().describe("Full id of your commit, if you made one."),
});

const stepValues = stepResultSchema.shape.values;

function result(value: Record<string, unknown>): PaseoToolResult {
  return { content: [{ type: "text", text: JSON.stringify(value) }], structuredContent: value };
}

function parseJson(text: string, field: string): unknown {
  try {
    return JSON.parse(text);
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    throw new PaseoToolInputError(`${field} is not valid JSON: ${error.message}`);
  }
}

function parseValues(text: string | undefined): z.infer<typeof stepValues> {
  if (text === undefined) return {};
  const values = stepValues.safeParse(parseJson(text, "values"));
  if (values.success) return values.data;
  throw new PaseoToolInputError(
    "values must be a JSON object. Each value is text or a list of texts.",
    values.error.issues,
  );
}

function stateOf(view: RunView): string {
  if (view.ended !== null) return `ended: ${view.ended}`;
  if (view.stopPressed) return "stopping";
  if (view.paused) return "paused";
  return view.waitingForYou.length ? "waiting for the owner" : "at work";
}

function compactRun(view: RunView): Record<string, unknown> {
  return {
    runId: view.runId,
    graph: `${view.graph.id} version ${view.graph.version}`,
    ended: view.ended !== null,
    state: stateOf(view),
    openSteps: view.atWork.map(({ step, ticket, link, waitsBehind, isQueued }) => ({
      step,
      try: ticket.try,
      attempt: ticket.attempt,
      threadId: threadOfLink(link),
      ...(waitsBehind ? { waitsBehind } : {}),
      ...(isQueued ? { waitsInThreadQueue: true } : {}),
    })),
    openQuestions: view.waitingForYou.map(({ place, step }) => step ?? place),
  };
}

function finishReply(verdict: StepFinishVerdict, asked: string): Record<string, unknown> {
  switch (verdict.kind) {
    case "accepted":
      return { status: "accepted", message: "The step is finished. End your turn now." };
    case "already": {
      const nothingNew =
        verdict.outcome === asked
          ? "Nothing changed."
          : `That outcome stands, and "${asked}" was not recorded.`;
      return {
        status: "already recorded",
        message: `This step already finished with "${verdict.outcome}". ${nothingNew} End your turn now.`,
      };
    }
    case "refused":
      return { status: "refused", message: verdict.reason };
  }
}

function control(
  runs: ToolRuns,
  action: RunControl,
  runId: string,
  agentId: string,
): Promise<PauseVerdict | StopRunVerdict> {
  const by = { kind: "thread" as const, agentId };
  if (action === "stop") return runs.stopRun(runId, by);
  return action === "pause" ? runs.pauseRun(runId, by) : runs.resumeRun(runId, by);
}

export function createGraphRunTools({
  runs,
  agents,
  callerAgentId,
  runsCommandsFreely,
  maySendMessages = false,
}: GraphRunToolsOptions): PaseoToolDefinition[] {
  if (!runs) return [];
  function requireCaller(): CallingThread {
    const caller = callerAgentId?.trim() ? agents.getAgent(callerAgentId) : null;
    if (!caller) throw new Error("An agent-scoped caller identity is required");
    return caller;
  }

  return [
    {
      name: "save_graph",
      title: "Save a graph",
      description:
        "Check a graph of steps and save it as its next version. Returns the id and version, or the problems to fix.",
      inputSchema: saveGraphInput,
      handler: async (input) => {
        requireCaller();
        const draft = parseJson(saveGraphInput.parse(input).graph, "graph");
        try {
          const verdict = await runs.saveGraph(draft);
          if (verdict.kind === "refused") {
            return result({ status: "refused", problems: verdict.problems });
          }
          const { id, version } = verdict.graph;
          return result({ status: "saved", graphId: id, version });
        } catch (error) {
          if (!(error instanceof z.ZodError)) throw error;
          const problems = error.issues.map(({ path, message }) => ({
            rule: "format",
            place: path.join("."),
            reason: message,
          }));
          return result({ status: "refused", problems });
        }
      },
    },
    {
      name: "start_graph_run",
      title: "Start a graph run",
      description:
        "Start a run of a saved graph. Its steps become your workers, and its questions reach the owner through this thread. The same runKey never starts a second run.",
      inputSchema: startRunInput,
      handler: async (input) => {
        const caller = requireCaller();
        const { directory, ...run } = startRunInput.parse(input);
        if (delegationDisabled(caller.config)) {
          throw new PaseoToolInputError(
            "This profile has delegation turned off, so this thread cannot start a run.",
          );
        }
        const verdict = await runs.startRun({
          ...run,
          callerAgentId: caller.id,
          directory: directory ?? caller.cwd,
          callerDirectory: caller.cwd,
          callerRunsCommandsFreely: runsCommandsFreely?.(caller.id) === true,
          callerMaySendMessages: maySendMessages,
        });
        if (verdict.kind === "refused") {
          return result({ status: "refused", message: verdict.reason });
        }
        const status = verdict.kind === "already" ? "already started" : "started";
        return result({ status, runId: verdict.runId });
      },
    },
    {
      name: "get_graph_run",
      title: "Look at a graph run",
      description:
        "Read whether a run has ended or is paused, which steps are open and what waits for the owner.",
      inputSchema: runInput,
      readOnlyHint: true,
      handler: async (input) => {
        const caller = requireCaller();
        const { runId } = runInput.parse(input);
        const view = await runs.viewRun(runId, { agentId: caller.id, labels: caller.labels });
        if (!view) throw new PaseoToolInputError("No run of yours has this id.");
        return result(compactRun(view));
      },
    },
    {
      name: "control_graph_run",
      title: "Pause, resume or stop a graph run",
      description:
        "Pause, resume or stop a run that this thread started. Pause lets open steps finish and starts nothing after them. Stop ends the run and its open steps for good.",
      inputSchema: controlRunInput,
      handler: async (input) => {
        const caller = requireCaller();
        const { runId, action } = controlRunInput.parse(input);
        const verdict = await control(runs, action, runId, caller.id);
        if (verdict.kind === "refused") {
          return result({ status: "refused", message: verdict.reason });
        }
        const { done, already } = CONTROL_STATUS[action];
        return result({ status: verdict.kind === "already" ? already : done });
      },
    },
    {
      name: "finish_step",
      title: "Finish your step",
      description:
        "Only for a thread that does a step of a graph run: report the step's outcome. Call it exactly once, when the step is done, then end your turn.",
      inputSchema: finishStepInput,
      handler: async (input) => {
        const caller = requireCaller();
        const { step, outcome, summary, values, commit } = finishStepInput.parse(input);
        const verdict = await runs.finishStep(
          { agentId: caller.id, labels: caller.labels },
          {
            step: step ?? null,
            outcome,
            summary,
            values: parseValues(values),
            commit: commit ?? null,
          },
        );
        return result(finishReply(verdict, outcome));
      },
    },
  ];
}
