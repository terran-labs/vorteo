import { z } from "zod";

/**
 * Runs of saved graphs, as a daemon shows them to an app. Requires
 * `server_info.features.graphRuns`, which a daemon sends only when its configuration turns graph
 * runs on.
 *
 * Every state, kind and doer is plain text. A daemon that learns a new word must not make an older
 * app refuse the whole message; the app treats a word it does not know as "nothing to say".
 */

export const GraphRunSummarySchema = z.object({
  runId: z.string(),
  /** The name of the saved graph. Absent when a damaged run no longer says which graph it is of. */
  name: z.string().optional(),
  graphId: z.string().optional(),
  graphVersion: z.number().optional(),
  startedAt: z.string().optional(),
  /** The thread that started the run. The run's questions are asked there. */
  startedByAgentId: z.string().optional(),
  /** "working", "needs-input", "paused", "stopping", "ended" or "damaged". */
  state: z.string(),
  /** The name of the end the run reached. */
  end: z.string().optional(),
  /** What that end means: "done", "failed" or "stopped". */
  endKind: z.string().optional(),
  endedAt: z.string().optional(),
  /** Who pressed Stop: "owner" or "thread". Absent when Vorteo stopped the run itself. */
  stoppedBy: z.string().optional(),
  /** What is wrong with the record of a damaged run. */
  damage: z.string().optional(),
  /** Every thread made for a step of the run. One the run borrowed is named by its step alone. */
  threadIds: z.array(z.string()).optional(),
});
export type GraphRunSummary = z.infer<typeof GraphRunSummarySchema>;

/**
 * One item of the graph. The items come in the order they are drawn, each after the group that
 * holds it, so `parentId` alone gives the tree.
 */
export const GraphRunNodeSchema = z.object({
  /** The item's place in the graph. */
  id: z.string(),
  parentId: z.string().nullable(),
  /**
   * "step", "end", "choose" with a "path" for each way on, "repeat", "together" with a "side" for
   * each part, or "for-each" with an "entry" for each thing found.
   */
  kind: z.string(),
  /** The name of a step, an end or a side; the outcome of a path; the text of an entry. */
  name: z.string().optional(),
  /** Who does a step: "profile", "thread", "you", "command" or "graph". */
  doer: z.object({ by: z.string(), name: z.string().optional() }).optional(),
  /**
   * Of a step: "not-started", "at-work", "waiting-for-room", "needs-input", "done", "failed" or
   * "stopped". Of a side or an entry that handed nothing on: "skipped" or "stopped".
   */
  state: z.string().optional(),
  /** The outcome a step finished with. */
  outcome: z.string().optional(),
  /** Of a step, the try it was started in. Of a repeat, the try it is on. */
  try: z.number().optional(),
  tryLimit: z.number().optional(),
  /** Counts every start of a step in this run. */
  attempt: z.number().optional(),
  /** The thread doing the step, or that did it. */
  threadId: z.string().optional(),
  /** The run waits here for the owner: on the owner's own step, or on what to do about trouble. */
  needsInput: z.boolean().optional(),
  /** The question open here, on the thread that started the run. */
  questionId: z.string().optional(),
  /** Of a path, once the run has chosen: whether it is the one taken. */
  taken: z.boolean().optional(),
  /** The end of a check's output, or what a failed step said. */
  resultText: z.string().optional(),
});
export type GraphRunNode = z.infer<typeof GraphRunNodeSchema>;

export const GraphRunDetailSchema = GraphRunSummarySchema.extend({
  /** What the run was asked to do. */
  request: z.string().optional(),
  /** Absent when the run has no limit. `usedTokens` is absent when nobody has added it up. */
  spending: z
    .object({ limitTokens: z.number().optional(), usedTokens: z.number().optional() })
    .optional(),
  nodes: z.array(GraphRunNodeSchema),
});
export type GraphRunDetail = z.infer<typeof GraphRunDetailSchema>;

export const GraphRunListRequestSchema = z.object({
  type: z.literal("graph.run.list.request"),
  requestId: z.string(),
  /** The most runs to send. Runs that have not ended, and damaged ones, are sent past it. */
  limit: z.number().optional(),
});

export const GraphRunListResponseSchema = z.object({
  type: z.literal("graph.run.list.response"),
  payload: z.object({
    requestId: z.string(),
    /** Newest first. Damaged runs that no longer say when they started come last. */
    runs: z.array(GraphRunSummarySchema),
    /** Older ended runs were left out. */
    truncated: z.boolean().optional(),
    error: z.string().nullable(),
  }),
});

export const GraphRunGetRequestSchema = z.object({
  type: z.literal("graph.run.get.request"),
  requestId: z.string(),
  runId: z.string(),
});

export const GraphRunGetResponseSchema = z.object({
  type: z.literal("graph.run.get.response"),
  payload: z.object({
    requestId: z.string(),
    runId: z.string(),
    /** Null when this environment has no such run, or it could not be read. */
    run: GraphRunDetailSchema.nullable(),
    error: z.string().nullable(),
  }),
});

/** Only the owner's own app may stop a run. */
export const GraphRunStopRequestSchema = z.object({
  type: z.literal("graph.run.stop.request"),
  requestId: z.string(),
  runId: z.string(),
});

export const GraphRunStopResponseSchema = z.object({
  type: z.literal("graph.run.stop.response"),
  payload: z.object({
    requestId: z.string(),
    runId: z.string(),
    accepted: z.boolean(),
    /** "owner_only", "refused" or "failed" when it was not accepted. */
    code: z.string().nullable(),
    error: z.string().nullable(),
  }),
});

/**
 * A run changed, or a new one started. It carries the run as the list shows it, so a list needs no
 * second request. An open drawing asks for its own run again.
 */
export const GraphRunChangedMessageSchema = z.object({
  type: z.literal("graph.run.changed"),
  payload: z.object({
    subscriptionId: z.string().optional(),
    run: GraphRunSummarySchema,
  }),
});
