import { z } from "zod";

/**
 * Practice mode, as the owner's app reads it and turns it on or off. While Factory works on a
 * project's issues, a saved graph follows them, and the report says where the two went different
 * ways. Requires `server_info.features.graphPractice`.
 *
 * Every state, result and path is plain text. A daemon that learns a new word must not make an
 * older app refuse the whole message; the app treats a word it does not know as "nothing to say".
 */

/** One issue as the graph followed it, up to the first difference. */
export const GraphPracticeIssueSchema = z.object({
  runId: z.string(),
  /** The number of the issue in the project's repository. */
  issue: z.number(),
  /** The version of the graph it was followed through. Only the present one counts. */
  graphVersion: z.number(),
  beganAt: z.string(),
  /** When its result was found. Absent while the issue is under way. */
  endedAt: z.string().optional(),
  /** "under-way", "matched", "different", "not-compared" or "left-early". */
  result: z.string(),
  /** Of a difference: the step Factory did, or the steps it may have been at. */
  did: z.string().optional(),
  /** Of a difference: the step the graph wanted, "You" when it would have asked, or its end. */
  wanted: z.string().optional(),
  /**
   * Of a difference: "order" when Factory did another step than the graph had open, "position"
   * when both had done the same steps and then waited for different things.
   */
  foundBy: z.string().optional(),
  /** Of a difference: the commit or the plan it is about. */
  on: z.string().optional(),
  /** Of a difference that is meant to be there. It does not start the count again. */
  intended: z.boolean().optional(),
  /** Why the issue was not compared. */
  reason: z.string().optional(),
  /** Steps nobody saw being done. They follow from what came after, or only the graph has them. */
  stepsNotSeen: z.number().optional(),
});
export type GraphPracticeIssue = z.infer<typeof GraphPracticeIssueSchema>;

export const GraphPracticeReportSchema = z.object({
  /** Issues that matched since the last difference, on the version the project practices with. */
  matchedInARow: z.number(),
  /** How many of them it takes. */
  matchesNeeded: z.number(),
  /**
   * The ways an issue can go, such as "check failed" or "sent back", and how many of the matches in
   * a row went each. A way none of them went is not proven yet.
   */
  paths: z.array(z.object({ path: z.string(), issues: z.number() })),
  /** Newest first, those of earlier versions of the graph included. */
  issues: z.array(GraphPracticeIssueSchema),
});
export type GraphPracticeReport = z.infer<typeof GraphPracticeReportSchema>;

/** A project of Lean Factory on this Host, which may practice with one graph at a time. */
export const GraphPracticeProjectSchema = z.object({
  projectId: z.string(),
  repository: z.string(),
  /** "practice", "off", or "refused" when a graph is chosen and cannot be used; see `reason`. */
  state: z.string(),
  /** The graph chosen for the project, which may be another than the one asked about. */
  graph: z.object({ graphId: z.string(), version: z.number() }).optional(),
  /** When that graph was chosen. */
  since: z.string().optional(),
  reason: z.string().optional(),
  /** Only while the project practices with the graph asked about. */
  report: GraphPracticeReportSchema.optional(),
  /** Why there is no report although there should be one. */
  reportError: z.string().optional(),
});
export type GraphPracticeProject = z.infer<typeof GraphPracticeProjectSchema>;

/**
 * Only the owner's own app is answered. `code` is null when the daemon did as asked, and otherwise
 * "owner_only", "refused" or "failed", or "changed" as `expected` of the set request says.
 */
const refusal = { code: z.string().nullable(), error: z.string().nullable() };

export const GraphPracticeGetRequestSchema = z.object({
  type: z.literal("graph.practice.get.request"),
  requestId: z.string(),
  /** The graph whose report is wanted. */
  graphId: z.string(),
});

export const GraphPracticeGetResponseSchema = z.object({
  type: z.literal("graph.practice.get.response"),
  payload: z.object({
    requestId: z.string(),
    graphId: z.string(),
    /** Every project that could practice with it, whether or not it does. */
    projects: z.array(GraphPracticeProjectSchema),
    ...refusal,
  }),
});

export const GraphPracticeSetRequestSchema = z.object({
  type: z.literal("graph.practice.set.request"),
  requestId: z.string(),
  projectId: z.string(),
  /** The graph to practice with, or the one to stop practicing with. */
  graphId: z.string(),
  /** Needed to turn practice mode on. */
  version: z.number().optional(),
  /** "practice" or "off". Any other mode is refused. */
  mode: z.string(),
  /**
   * The graph the app showed as chosen when it asked, or null when it showed none. When another is
   * chosen by now, nothing is changed and the answer has the code "changed" and the project as it
   * is. Absent, the daemon does not compare.
   */
  expected: z.object({ graphId: z.string(), version: z.number() }).nullable().optional(),
});

export const GraphPracticeSetResponseSchema = z.object({
  type: z.literal("graph.practice.set.response"),
  payload: z.object({
    requestId: z.string(),
    projectId: z.string(),
    /** The project as it stands now. Null when nothing was changed, unless `code` is "changed". */
    project: GraphPracticeProjectSchema.nullable(),
    ...refusal,
  }),
});

/**
 * Practice mode was turned on or off for a project, or wrote down something new about one of its
 * issues. It carries no report: an open page asks again with `graph.practice.get.request`.
 */
export const GraphPracticeChangedMessageSchema = z.object({
  type: z.literal("graph.practice.changed"),
  payload: z.object({
    subscriptionId: z.string().optional(),
    projectId: z.string(),
  }),
});
