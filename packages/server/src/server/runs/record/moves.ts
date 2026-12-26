import { z } from "zod";

/**
 * The moves of a run, one per line of its record, in the order they were written. Vorteo writes
 * a move down before making it, so a record read after a crash says what was about to happen.
 */
export const RUN_RECORD_FORMAT_VERSION = 1;

/** A place in a graph: item indexes, with the path, side or entry taken inside a shape. */
const place = z.string().min(1);

/** Names one start of one step. No two starts in a run share a ticket. */
export const ticketSchema = z.strictObject({
  place,
  try: z.number().int().min(1),
  attempt: z.number().int().min(1),
});
export type Ticket = z.infer<typeof ticketSchema>;

export const stepResultSchema = z.strictObject({
  summary: z.string(),
  /** Named values the step hands on. A list value is an array of strings. */
  values: z.record(z.string(), z.union([z.string(), z.array(z.string())])),
  commit: z.string().nullable(),
  /** Files the step left behind, named from the step's own directory in the record. */
  attachments: z.array(z.string()),
});
export type StepResult = z.infer<typeof stepResultSchema>;

/** What a started step is tied to outside the record. */
const stepLink = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("thread"), agentId: z.string().min(1) }),
  z.strictObject({ kind: z.literal("queue"), agentId: z.string().min(1) }),
  z.strictObject({ kind: z.literal("question"), questionId: z.string().min(1) }),
  z.strictObject({ kind: z.literal("run"), runId: z.string().min(1) }),
  z.strictObject({ kind: z.literal("command") }),
]);
export type StepLink = z.infer<typeof stepLink>;

/** The thread that does or did the step. Null when no thread does. */
export function threadOfLink(link: StepLink | null): string | null {
  return link?.kind === "thread" || link?.kind === "queue" ? link.agentId : null;
}

/** What You chose when a run waited on trouble nothing in the graph took care of. */
const troubleAnswer = z.discriminatedUnion("choice", [
  z.strictObject({ choice: z.literal("redo") }),
  z.strictObject({ choice: z.literal("carry-on"), path: z.string().nullable() }),
  z.strictObject({ choice: z.literal("more-tries"), added: z.number().int().min(1) }),
  z.strictObject({ choice: z.literal("skip-side") }),
]);
export type TroubleAnswer = z.infer<typeof troubleAnswer>;

/** Who pressed Stop, Pause or Resume: the owner, the starting thread, or the owning service. */
const pressedBySchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("owner") }),
  z.strictObject({ kind: z.literal("thread"), agentId: z.string().min(1) }),
  z.strictObject({ kind: z.literal("service"), service: z.string().min(1).max(120) }),
]);
export type PressedBy = z.infer<typeof pressedBySchema>;

const moveBody = z.discriminatedUnion("move", [
  z.strictObject({ move: z.literal("about-to-start"), ticket: ticketSchema }),
  z.strictObject({ move: z.literal("started"), ticket: ticketSchema, link: stepLink }),
  z.strictObject({ move: z.literal("brief-received"), ticket: ticketSchema }),
  z.strictObject({
    move: z.literal("finished"),
    ticket: ticketSchema,
    outcome: z.string().min(1),
    result: stepResultSchema,
  }),
  /** The ticket is closed with no result. A finish call that names it is refused from here on. */
  z.strictObject({
    move: z.literal("closed"),
    ticket: ticketSchema,
    why: z.enum(["stop", "stop-others"]),
  }),
  /**
   * What the ticket was tied to has been told to stop. Without this, a restart would stop it
   * again, and by then the thread may be doing something else.
   */
  z.strictObject({ move: z.literal("stop-made"), ticket: ticketSchema }),
  /** The Repeat starts again at its first item. `from` is the start whose outcome carried "again". */
  z.strictObject({
    move: z.literal("again"),
    repeat: place,
    try: z.number().int().min(1),
    from: ticketSchema,
  }),
  z.strictObject({
    move: z.literal("entries-fixed"),
    forEach: place,
    entries: z.array(z.string()),
  }),
  /** A side of a Together goes no further because another side settled first. */
  z.strictObject({ move: z.literal("side-stopped"), side: place }),
  z.strictObject({ move: z.literal("asked-you"), place }),
  z.strictObject({ move: z.literal("you-answered"), place, answer: troubleAnswer }),
  /**
   * From here until "resumed" nothing new begins and nothing follows from a result. Steps at work
   * go on, and results, answers and Stop are still written down.
   */
  z.strictObject({ move: z.literal("paused"), by: pressedBySchema }),
  z.strictObject({ move: z.literal("resumed"), by: pressedBySchema }),
  /** `by` is absent when Vorteo stopped the run itself, and in records from before it was kept. */
  z.strictObject({ move: z.literal("stop-pressed"), by: pressedBySchema.optional() }),
  /** The run no longer holds its lock. Its steps are stopped and it ends, as when Stop is pressed. */
  z.strictObject({ move: z.literal("claim-lost") }),
  z.strictObject({ move: z.literal("ended"), end: z.string().min(1) }),
]);
export type MoveBody = z.infer<typeof moveBody>;

/**
 * A line of the record: a move with its number and the time it was written. Unknown keys are
 * refused, so a record written by a newer Vorteo is never half understood.
 */
export const moveSchema = z
  .looseObject({ n: z.number().int().min(1), at: z.string().min(1) })
  .transform(({ n, at, ...rest }, context) => {
    const body = moveBody.safeParse(rest);
    if (body.success) return { n, at, ...body.data };
    for (const issue of body.error.issues) {
      context.addIssue({ code: "custom", message: issue.message, path: [...issue.path] });
    }
    return z.NEVER;
  });
export type Move = z.infer<typeof moveSchema>;

/** Whether the last word on it was Pause. A run that ended or is being stopped may say so too. */
export function isPaused(moves: readonly Move[]): boolean {
  return moves.findLast(({ move }) => move === "paused" || move === "resumed")?.move === "paused";
}

/**
 * The moment at which the run has gone on for that long since then, leaving out its pauses. With
 * time left in a pause that has not ended, that moment is not known, and this is `Infinity`.
 */
export function whenGoneOnFor(moves: readonly Move[], since: number, goingMs: number): number {
  let from = since;
  let leftMs = goingMs;
  let isGoing = true;
  for (const { move, at } of moves) {
    if (move !== "paused" && move !== "resumed") continue;
    // A pause that ended before then takes no time away.
    const moment = Math.max(Date.parse(at), from);
    if (move === "paused" && isGoing) {
      if (moment - from >= leftMs) break;
      leftMs -= moment - from;
    }
    from = moment;
    isGoing = move === "resumed";
  }
  return isGoing ? from + leftMs : Infinity;
}

/** What a run holds a lock on: an issue, or a job only one Host may do at a time. */
export const workItemSchema = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("issue"),
    repository: z.string().min(1),
    number: z.number().int().positive(),
  }),
  z.strictObject({
    kind: z.literal("job"),
    repository: z.string().min(1),
    name: z.string().min(1),
  }),
]);

/**
 * A path from the repository's root, with forward slashes, that names a file or a directory. No
 * path that starts at the disk's root or climbs out with `..`.
 */
export const plannedFileSchema = z
  .string()
  .min(1)
  .max(500)
  .refine(
    (file) =>
      !file.startsWith("/") &&
      !file.includes("\\") &&
      !file.split("/").some((part) => part === "" || part === "." || part === ".."),
    "Give a path from the repository's root, such as packages/app/src.",
  );

/**
 * All planned files of a run together. A claim that carries them is read from Git in one go, which
 * stops at 64 KB, and written with one command, which Windows stops at 32 KB. A quarter of the read
 * leaves room for the claim itself and for other facts on it.
 */
export const MAX_PLANNED_FILES = 200;
export const MAX_PLANNED_FILES_KB = 16;

/** Why these are more planned files than a claim may carry. Null when they fit. */
export function whyTooManyPlannedFiles(files: readonly string[]): string | null {
  if (files.length > MAX_PLANNED_FILES)
    return `A run may name at most ${MAX_PLANNED_FILES} planned files, and this names ${files.length}. Name their directories instead.`;
  // Counted as they are written, so quotes and letters of more than one byte count in full.
  const kilobytes = Buffer.byteLength(JSON.stringify(files)) / 1024;
  if (kilobytes > MAX_PLANNED_FILES_KB)
    return `The names of a run's planned files may take at most ${MAX_PLANNED_FILES_KB} KB together, and these take ${Math.ceil(kilobytes)} KB. Name their directories instead.`;
  return null;
}

/** Written once when a run starts and never changed. */
export const runStartSchema = z.strictObject({
  format: z.literal(RUN_RECORD_FORMAT_VERSION),
  runId: z.string().regex(/^[a-z0-9][a-z0-9-]{0,62}$/u),
  startedAt: z.string().min(1),
  request: z.string(),
  directory: z.string().min(1),
  fromCommit: z.string().nullable(),
  /** The thread or internal daemon service that started the run. */
  startedBy: z.union([
    z.strictObject({ agentId: z.string().min(1) }),
    z.strictObject({
      kind: z.literal("service"),
      service: z.string().min(1).max(120),
      questionAgentId: z.string().min(1).optional(),
    }),
  ]),
  /** The outer step this run does, when another run started it. */
  inner: z.strictObject({ runId: z.string().min(1), ticket: ticketSchema }).nullable(),
  graph: z.strictObject({ id: z.string().min(1), version: z.number().int().positive() }),
  spendingLimitTokens: z.number().int().positive().nullable(),
  /** The lock the run took before it started, and keeps until it ends. Absent when it has none. */
  workItem: workItemSchema.optional(),
  /** The files the run plans to change. Advice for other work, never a limit on this run. */
  expectedFiles: z.array(plannedFileSchema).max(MAX_PLANNED_FILES).optional(),
});
export type RunStart = z.infer<typeof runStartSchema>;

/** The thread that started the run, or null when an internal daemon service started it. */
export function starterAgentIdOf(run: Pick<RunStart, "startedBy">): string | null {
  return "agentId" in run.startedBy ? run.startedBy.agentId : null;
}

/** The daemon service that owns the run, or null when a chat thread started it. */
export function starterServiceOf(run: Pick<RunStart, "startedBy">): string | null {
  return "kind" in run.startedBy ? run.startedBy.service : null;
}

/** The thread where owner questions for this run are asked, or null when none is configured. */
export function questionAgentIdOf(run: Pick<RunStart, "startedBy">): string | null {
  if ("agentId" in run.startedBy) return run.startedBy.agentId;
  return run.startedBy.questionAgentId ?? null;
}
