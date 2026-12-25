import { z } from "zod";

/**
 * Saved graphs, as an app lists, checks and saves them. Requires `server_info.features.savedGraphs`,
 * which a daemon sends only when its configuration turns graph runs on.
 *
 * A graph and a draft travel as plain JSON and are read with `graphSchema` of `saved-graph.ts`.
 * Typed here, a draft with a mistake would be refused on its way out, before the daemon could say
 * what is wrong with it, and a newer graph would make an older app refuse the whole message.
 */

export const GraphSummarySchema = z.object({
  graphId: z.string(),
  /** The newest version. 0 when not even its versions can be read; `damage` then says why. */
  version: z.number(),
  /** Absent when the newest version cannot be read. */
  name: z.string().optional(),
  /** When the newest version was written, by its file. */
  savedAt: z.string().optional(),
  /** Why the newest version cannot be read. */
  damage: z.string().optional(),
});
export type GraphSummary = z.infer<typeof GraphSummarySchema>;

export const GraphDraftProblemSchema = z.object({
  /**
   * The item, path or side it is about; null for the graph itself. Written as in the record of a
   * run, `1.p:0.2` for item 2 of path 0 of item 1, except that a draft has no entries: an item in
   * a For each is `3.0`, never `3.e:0.0`.
   */
  place: z.string().nullable(),
  /** The name of the field at fault. Only of a "format" problem. */
  field: z.string().optional(),
  /** "format", or the name of the save check that failed. */
  rule: z.string(),
  reason: z.string(),
  /** The problem is inside this saved graph, which the step at `place` calls. */
  inGraph: z.string().optional(),
});
export type GraphDraftProblem = z.infer<typeof GraphDraftProblemSchema>;

/**
 * Only the owner's own app is answered. `code` is null when the daemon did as asked, and otherwise
 * "owner_only", "refused" while graph runs are off, or "failed".
 */
const refusal = { code: z.string().nullable(), error: z.string().nullable() };

const durationSchema = z.object({ middleMs: z.number(), slowestMs: z.number() });

export const GraphStepStatisticsSchema = z.object({
  /** Steps with the same name are counted together, in every version. */
  name: z.string(),
  /** Every time it began. */
  ran: z.number(),
  /** Those of them that were another try at the same place of the same run. */
  ranAgain: z.number(),
  /** The most times it began at one place of one run. */
  mostTries: z.number(),
  /**
   * From when it began until it finished, by the clock: time the run was paused or the daemon was
   * down counts. Absent until it has finished once.
   */
  took: durationSchema.optional(),
});
export type GraphStepStatistics = z.infer<typeof GraphStepStatisticsSchema>;

export const GraphStatisticsSchema = z.object({
  runs: z.object({
    started: z.number(),
    /** Not ended, whether at work, paused or waiting for the owner. */
    underWay: z.number(),
    /** Those under way that wait for the owner. */
    needsInput: z.number(),
    /** Most common first. `kind` is "done", "failed" or "stopped". */
    ended: z.array(z.object({ end: z.string(), kind: z.string(), runs: z.number() })),
    /** Started, and nothing more can be read of them. They count nowhere else. */
    damaged: z.number(),
  }),
  /** In the order of the newest version, then steps only older versions have. */
  steps: z.array(GraphStepStatisticsSchema),
  /** Asked by the run itself: its owner steps, and what to do about trouble. */
  questionsAsked: z.number(),
});
export type GraphStatistics = z.infer<typeof GraphStatisticsSchema>;

export const GraphListRequestSchema = z.object({
  type: z.literal("graph.list.request"),
  requestId: z.string(),
});

export const GraphListResponseSchema = z.object({
  type: z.literal("graph.list.response"),
  payload: z.object({
    requestId: z.string(),
    graphs: z.array(GraphSummarySchema),
    ...refusal,
  }),
});

export const GraphGetRequestSchema = z.object({
  type: z.literal("graph.get.request"),
  requestId: z.string(),
  graphId: z.string(),
  /** Left out, the newest. */
  version: z.number().optional(),
});

export const GraphGetResponseSchema = z.object({
  type: z.literal("graph.get.response"),
  payload: z.object({
    requestId: z.string(),
    graphId: z.string(),
    /** Null when there is no such graph or version, or it cannot be read. */
    graph: z.unknown(),
    /** Every saved version, oldest first. */
    versions: z.array(z.number()),
    ...refusal,
  }),
});

/** Checks a draft as a save would, and saves nothing. */
export const GraphCheckRequestSchema = z.object({
  type: z.literal("graph.check.request"),
  requestId: z.string(),
  /** A graph. Its version is ignored. */
  draft: z.unknown(),
});

export const GraphCheckResponseSchema = z.object({
  type: z.literal("graph.check.response"),
  payload: z.object({
    requestId: z.string(),
    /** Empty when the draft can be saved. Problems with its format come alone. */
    problems: z.array(GraphDraftProblemSchema),
    ...refusal,
  }),
});

export const GraphSaveRequestSchema = z.object({
  type: z.literal("graph.save.request"),
  requestId: z.string(),
  draft: z.unknown(),
  /**
   * The version the draft was started from, which must be the newest. Null for a new graph. With
   * an older one the code is "newer_version", and with one this Host never had it is "refused".
   */
  basedOn: z.number().nullable(),
});

export const GraphSaveResponseSchema = z.object({
  type: z.literal("graph.save.response"),
  payload: z.object({
    requestId: z.string(),
    /** The graph as saved, with its version. Null when it was not saved. */
    graph: z.unknown(),
    /** With the code "problems": what the draft must have put right. */
    problems: z.array(GraphDraftProblemSchema),
    /** With the code "newer_version": the version saved since the draft was started. */
    newestVersion: z.number().optional(),
    ...refusal,
  }),
});

export const GraphGetStatisticsRequestSchema = z.object({
  type: z.literal("graph.get_statistics.request"),
  requestId: z.string(),
  graphId: z.string(),
});

export const GraphGetStatisticsResponseSchema = z.object({
  type: z.literal("graph.get_statistics.response"),
  payload: z.object({
    requestId: z.string(),
    graphId: z.string(),
    /** Counted from the records of its runs when asked. Null when that failed. */
    statistics: GraphStatisticsSchema.nullable(),
    ...refusal,
  }),
});

/** A graph got a new version, whoever saved it. It carries the graph as the list shows it. */
export const GraphChangedMessageSchema = z.object({
  type: z.literal("graph.changed"),
  payload: z.object({
    subscriptionId: z.string().optional(),
    graph: GraphSummarySchema,
  }),
});
