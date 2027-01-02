import { z } from "zod";

export const AgentQuestionStatusSchema = z.enum(["open", "answered", "withdrawn"]);

/** Containers accepted for inline playback. Codec support depends on the player. */
export const clipMimeTypes: Readonly<Record<string, string>> = {
  ".mp3": "audio/mpeg",
  ".wav": "audio/wav",
  ".m4a": "audio/mp4",
  ".aac": "audio/aac",
  ".ogg": "audio/ogg",
  ".opus": "audio/ogg",
  ".flac": "audio/flac",
  ".mp4": "video/mp4",
  ".webm": "video/webm",
  ".m4v": "video/mp4",
  ".mov": "video/quicktime",
  ".ogv": "video/ogg",
};

export function clipMime(path: string): string | undefined {
  return clipMimeTypes[path.match(/\.[a-z0-9]+$/i)?.[0].toLowerCase() ?? ""];
}

/** 3D model containers accepted for interactive orbit/zoom preview. */
export const model3dMimeTypes: Readonly<Record<string, string>> = {
  ".glb": "model/gltf-binary",
  ".gltf": "model/gltf+json",
};

export function model3dMime(path: string): string | undefined {
  return model3dMimeTypes[path.match(/\.[a-z0-9]+$/i)?.[0].toLowerCase() ?? ""];
}

export function isModel3dMime(mimeType: string | undefined): boolean {
  if (!mimeType) return false;
  const normalized = mimeType.trim().toLowerCase().split(";")[0];
  return normalized === "model/gltf-binary" || normalized === "model/gltf+json";
}

/** Unguessable token for media attached to a question option or answer. */
export const QuestionMediaIdSchema = z.string().regex(/^[A-Za-z0-9_-]{16,64}$/);

export const QUESTION_ANSWER_MAX_ATTACHMENTS = 12;
export const QUESTION_ANSWER_MAX_ATTACHMENT_BYTES = 25 * 1024 * 1024;
export const QUESTION_ANSWER_IMAGE_MIME_TYPES = [
  "image/png",
  "image/jpeg",
  "image/gif",
  "image/webp",
  "image/avif",
] as const;

const ALLOWED_ANSWER_IMAGE_MIMES = new Set<string>(QUESTION_ANSWER_IMAGE_MIME_TYPES);

/** Raster image MIME allowlist for owner-uploaded question answer photos (excludes SVG). */
export function isAllowedQuestionAnswerImageMime(mimeType: string): boolean {
  return ALLOWED_ANSWER_IMAGE_MIMES.has(mimeType.trim().toLowerCase());
}

/** Reference to a file uploaded via `file.upload.request` and attached to a question answer. */
export const QuestionAnswerUploadIdSchema = z
  .string()
  .max(200)
  .regex(/^upload_[a-zA-Z0-9_-]+$/);

export const QuestionAnswerUploadSchema = z.object({
  id: QuestionAnswerUploadIdSchema,
  fileName: z.string().min(1).max(500),
  mimeType: z.string().min(1).max(200),
  size: z.number().int().nonnegative(),
});
export type QuestionAnswerUpload = z.infer<typeof QuestionAnswerUploadSchema>;

/** Frozen file or image metadata persisted on an answered question (never contains raw host paths). */
export const QuestionAnswerMediaSchema = z.object({
  id: QuestionMediaIdSchema,
  attachmentId: z.string().min(1).max(200).optional(),
  fileName: z.string().min(1).max(500),
  mimeType: z.string().min(1).max(200),
  size: z.number().int().nonnegative(),
});
export type QuestionAnswerMedia = z.infer<typeof QuestionAnswerMediaSchema>;

export const QuestionMediaItemSchema = z.object({
  /** Frozen media token served from `/api/previews/question-media/:id`. Present on saved questions. */
  id: QuestionMediaIdSchema.optional(),
  /** Input only: absolute path to an image, audio or video file on the question’s host. Omitted from snapshots. */
  path: z.string().trim().min(1).max(4000).optional(),
  /** Optional short caption shown in the gallery (for example, "Obsidian day · desktop"). */
  caption: z.string().trim().max(200).optional(),
  mimeType: z.string().max(100).optional(),
});
export type QuestionMediaItem = z.infer<typeof QuestionMediaItemSchema>;

/**
 * Typed question inputs. A question without `input` is a free-text question, which is how every
 * question before typed inputs behaved. Clients that do not understand `input` still show
 * `recommendedDefault` and a text field, so agents must keep that text meaningful as an answer.
 */
export const QuestionOptionSchema = z.object({
  id: z.string().trim().min(1).max(64).describe("Stable option ID returned with the answer."),
  label: z.string().trim().min(1).max(80).describe("Button text."),
  description: z.string().trim().max(200).optional().describe("Optional one-line detail."),
  // COMPAT(agentQuestionMedia): added December 2026; older clients ignore option media.
  media: z
    .array(QuestionMediaItemSchema)
    .max(12)
    .optional()
    .describe(
      "Optional images, audio clips, videos, or 3D models (.glb/.gltf) attached to this choice (pass absolute file paths in path).",
    ),
  // Added December 2026. Older apps ignore it and send the answer without words; the daemon's
  // COMPAT(agentQuestionNeedsNote) shim in questions/model.ts tells the agent.
  needsNote: z
    .boolean()
    .optional()
    .describe("Choice only: picking this answer opens a box for the owner's words, as for Change."),
});
export type QuestionOption = z.infer<typeof QuestionOptionSchema>;

const allowOther = z
  .boolean()
  .optional()
  .describe("Offer an Other answer with free text. Defaults to true; set false for true binaries.");

export const QuestionInputSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("text"),
    multiline: z.boolean().optional().describe("Use a taller field for long answers."),
  }),
  z.object({
    kind: z.literal("confirm"),
    yesLabel: z.string().trim().min(1).max(40).optional().describe('Label for "yes". Default Yes.'),
    noLabel: z.string().trim().min(1).max(40).optional().describe('Label for "no". Default No.'),
    allowOther,
  }),
  z.object({
    kind: z.literal("choice"),
    options: z.array(QuestionOptionSchema).min(2).max(6),
    allowOther,
  }),
  z.object({
    kind: z.literal("multi"),
    options: z.array(QuestionOptionSchema).min(2).max(12),
    min: z.number().int().min(0).max(12).optional(),
    max: z.number().int().min(1).max(12).optional(),
    allowOther,
  }),
]);
export type QuestionInput = z.infer<typeof QuestionInputSchema>;

export const QuestionAnswerSourceSchema = z.enum(["recommended", "edited", "option", "other"]);
export type QuestionAnswerSource = z.infer<typeof QuestionAnswerSourceSchema>;

// COMPAT(agentQuestionEscalation): added December 2026; absent audience means "owner".
export const QuestionAudienceSchema = z.enum(["supervisor", "owner"]);
export type QuestionAudience = z.infer<typeof QuestionAudienceSchema>;

// COMPAT(agentQuestionEscalation): added December 2026; optional ask-time routing hint.
export const AskQuestionAudienceSchema = z.enum(["auto", "owner"]);
export type AskQuestionAudience = z.infer<typeof AskQuestionAudienceSchema>;

export const QuestionEscalationActionSchema = z.enum([
  "asked",
  "escalated",
  "stall_escalated",
  "answered",
]);
export type QuestionEscalationAction = z.infer<typeof QuestionEscalationActionSchema>;

export const QuestionEscalationHopSchema = z.object({
  agentId: z.string(),
  agentTitle: z.string().max(200).optional(),
  action: QuestionEscalationActionSchema,
  at: z.string().datetime(),
  note: z.string().max(500).optional(),
});
export type QuestionEscalationHop = z.infer<typeof QuestionEscalationHopSchema>;

export const QuestionAnswerRoleSchema = z.enum(["owner", "supervisor"]);
export type QuestionAnswerRole = z.infer<typeof QuestionAnswerRoleSchema>;

/** The buttons a question offers. Confirm questions always use the option IDs `yes` and `no`. */
export function questionOptions(input: QuestionInput | undefined): QuestionOption[] {
  if (!input || input.kind === "text") return [];
  if (input.kind === "confirm")
    return [
      { id: "yes", label: input.yesLabel ?? "Yes" },
      { id: "no", label: input.noLabel ?? "No" },
    ];
  return input.options;
}

export function questionAllowsOther(input: QuestionInput | undefined): boolean {
  if (!input || input.kind === "text") return true;
  return input.allowOther !== false;
}

/**
 * Where a saved answer that the thread has not received yet is waiting. `state` and `reason` are
 * open strings so a newer Host can add values; a client shows an unknown one as plain waiting.
 * Known states: "next_turn" (delivered when the thread's turn ends or it next runs) and
 * "not_running" (held). Known reasons for a hold: "queue_paused"; "delivery_failed" and
 * "delivery_unconfirmed" (this answer or a message ahead of it needs the owner's Retry or Discard,
 * though an unconfirmed one may still settle by itself); "usage_limit" (delivered when the limit
 * allows); "turn_failed". `since` is when the answer was given, not when the hold began.
 */
export const QuestionAnswerDeliverySchema = z.object({
  state: z.string().min(1).max(40),
  since: z.string().datetime(),
  reason: z.string().min(1).max(40).optional(),
});
export type QuestionAnswerDelivery = z.infer<typeof QuestionAnswerDeliverySchema>;

export const AgentQuestionSchema = z.object({
  id: z.string().uuid(),
  question: z.string().min(1).max(500),
  why: z.string().min(1).max(2000),
  blocks: z.array(z.string().min(1)).max(50).optional(),
  recommendedDefault: z.string().min(1).max(2000),
  defaultAppliesAfter: z.string().datetime().optional(),
  // COMPAT(agentQuestionInputs): added November 2026; absent means a free-text question.
  input: QuestionInputSchema.optional(),
  recommendedOptionIds: z.array(z.string()).max(12).optional(),
  askedAt: z.string().datetime(),
  // COMPAT(agentQuestionAskedSeq): added November 2026; the thread's latest timeline position when
  // the question was asked, so a client can show where it was asked. Absent on older questions.
  askedSeq: z.number().int().nonnegative().optional(),
  // COMPAT(agentQuestionAskedSeq): the timeline epoch askedSeq belongs to. A position from another
  // epoch names an unrelated item, so clients treat a mismatch as not found.
  askedEpoch: z.string().optional(),
  askedBy: z.string(),
  status: AgentQuestionStatusSchema,
  answer: z.string().optional(),
  answeredAt: z.string().datetime().optional(),
  answeredBy: z.string().optional(),
  answerDeliveredAt: z.string().datetime().optional(),
  // COMPAT(agentQuestionDelivery): added December 2026; present in thread payloads only, on an
  // answered question whose answer is in the thread's queue. Computed when sent, never stored.
  answerDelivery: QuestionAnswerDeliverySchema.optional(),
  answerOptionIds: z.array(z.string()).max(12).optional(),
  answerNote: z.string().optional(),
  answerSource: QuestionAnswerSourceSchema.optional(),
  // COMPAT(agentQuestionEscalation): added December 2026; optional supervisor-climb metadata.
  // Absent audience means "owner" (visible in Global Open Questions).
  audience: QuestionAudienceSchema.optional(),
  reviewerAgentId: z.string().optional(),
  reviewerAssignedAt: z.string().datetime().optional(),
  escalationTrail: z.array(QuestionEscalationHopSchema).max(20).optional(),
  escalatedToOwnerAt: z.string().datetime().optional(),
  // COMPAT(questionReminder): added 2026-12-24; when the Host sent its one reminder that this
  // question is still waiting for the owner. Absent on questions never reminded and from older
  // daemons; older clients ignore it.
  ownerRemindedAt: z.string().datetime().optional(),
  answeredByRole: QuestionAnswerRoleSchema.optional(),
  answeredByTitle: z.string().max(200).optional(),
  // COMPAT(agentQuestionReopen): added December 2026; when the Host last reopened this question
  // because its queued answer was deleted before delivery. A client holding that answer as saved
  // uses it to tell the reopened question from an open copy read before the answer.
  reopenedAt: z.string().datetime().optional(),
  // COMPAT(agentQuestionAnswerMedia): added December 2026; older clients ignore answerMedia.
  answerMedia: z.array(QuestionAnswerMediaSchema).optional(),
  // COMPAT(agentQuestionDefaultWake): added 2026-12-24; when the daemon saw defaultAppliesAfter
  // pass, and when it started the turn that tells the thread. Neither says the default was applied.
  defaultPassedAt: z.string().datetime().optional(),
  defaultNoticeDeliveredAt: z.string().datetime().optional(),
  // COMPAT(agentQuestionPostpone): added 2026-12-24; when the owner put this open question off.
  // Its status stays "open", so older clients ignore this and show an ordinary open question.
  postponedAt: z.string().datetime().optional(),
  // COMPAT(agentQuestionBroughtBack): added 2026-12-25; when the owner last brought this question
  // back from being postponed. The Host counts the wait for its reminder from here; clients ignore
  // it. Not `reopenedAt`, which tells a client that a saved answer was deleted.
  broughtBackAt: z.string().datetime().optional(),
});
export type AgentQuestion = z.infer<typeof AgentQuestionSchema>;

function compareKeys(left: string, right: string): number {
  if (left === right) return 0;
  return left < right ? -1 : 1;
}

/** JSON with object keys sorted, so equal values serialise alike whatever order built them. */
function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  if (value && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, item]) => item !== undefined)
      .sort(([left], [right]) => compareKeys(left, right));
    return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${stableJson(item)}`).join(",")}}`;
  }
  return JSON.stringify(value ?? null);
}

/**
 * Identifies the version of a question the owner was shown: its wording, reason, recommendation
 * and options. An answer carrying a different fingerprint was given to an earlier version.
 */
export function questionFingerprint(
  question: Pick<
    AgentQuestion,
    "question" | "why" | "recommendedDefault" | "input" | "recommendedOptionIds"
  >,
): string {
  const text = stableJson([
    question.question,
    question.why,
    question.recommendedDefault,
    question.input ?? null,
    question.recommendedOptionIds ?? [],
  ]);
  // FNV-1a, 32 bits: stable across daemon and app without a crypto dependency.
  let hash = 0x811c9dc5;
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return `q1-${hash.toString(16).padStart(8, "0")}-${text.length}`;
}

const QuestionFields = {
  question: z
    .string()
    .trim()
    .min(1)
    .max(500)
    .describe("One short question the owner can answer without reading the conversation."),
  why: z
    .string()
    .trim()
    .min(1)
    .max(2000)
    .describe(
      "Why this needs the owner and what stays blocked until it is answered. Markdown: paragraphs, bullets with sub-bullets, numbered steps, **bold**, `code`.",
    ),
  recommendedDefault: z
    .string()
    .trim()
    .min(1)
    .max(2000)
    .describe("The answer you recommend. The owner can accept it with one click."),
  blocks: z
    .array(z.string().min(1))
    .max(50)
    .optional()
    .describe("IDs of this thread's checklist tasks that wait for the answer."),
  defaultAppliesAfter: z
    .string()
    .datetime()
    .optional()
    .describe(
      "Optional ISO time, at least 15 minutes ahead, after which you will proceed with the recommended default if the owner has not answered.",
    ),
  input: QuestionInputSchema.optional().describe(
    "How the owner answers. Omit for free text. confirm shows Yes/No buttons (option IDs yes and no), choice shows one button per option, multi shows checkboxes. Button types offer Other unless allowOther is false, and the owner can attach a note.",
  ),
  recommendedOptionIds: z
    .array(z.string().min(1))
    .max(12)
    .optional()
    .describe(
      "Required for confirm, choice and multi: the option IDs you recommend. recommendedDefault must still read as the answer in words, for example Yes.",
    ),
};

export const QuestionMutationSchema = z.discriminatedUnion("operation", [
  z
    .object({
      operation: z.literal("ask"),
      id: z
        .string()
        .uuid()
        .optional()
        .describe("Optional UUID for idempotent retries; generated if omitted."),
      ...QuestionFields,
      // COMPAT(agentQuestionEscalation): added December 2026; "owner" bypasses supervisor triage.
      audience: AskQuestionAudienceSchema.optional().describe(
        'Optional routing hint: "owner" skips supervisor review for direct owner choices; default "auto".',
      ),
    })
    .strict(),
  z
    .object({
      operation: z.literal("update"),
      id: z.string().uuid(),
      question: QuestionFields.question.optional(),
      why: QuestionFields.why.optional(),
      recommendedDefault: QuestionFields.recommendedDefault.optional(),
      blocks: QuestionFields.blocks,
      input: QuestionFields.input,
      recommendedOptionIds: QuestionFields.recommendedOptionIds,
      defaultAppliesAfter: z
        .string()
        .datetime()
        .nullable()
        .optional()
        .describe("A new time after which the default applies, or null to remove it."),
    })
    .strict(),
  z.object({ operation: z.literal("withdraw"), id: z.string().uuid() }).strict(),
]);
export type QuestionMutation = z.infer<typeof QuestionMutationSchema>;

export const QuestionAnswerRequestSchema = z.object({
  type: z.literal("agent.questions.answer.request"),
  agentId: z.string(),
  requestId: z.string(),
  questionId: z.string().uuid(),
  answer: z.string().min(1),
  // COMPAT(agentQuestionInputs): sent only when the daemon advertises agentQuestionInputs.
  optionIds: z.array(z.string().min(1)).max(12).optional(),
  note: z.string().optional(),
  source: QuestionAnswerSourceSchema.optional(),
  // COMPAT(agentQuestionAnswerMedia): added December 2026; sent only when daemon advertises agentQuestionAnswerMedia.
  attachments: z.array(QuestionAnswerUploadSchema).optional(),
  // COMPAT(agentQuestionAnswerFingerprint): added December 2026; older daemons ignore it and
  // accept the answer as before, older clients omit it and are not checked.
  shownFingerprint: z.string().max(64).optional(),
});
export const QuestionAnswerResponseSchema = z.object({
  type: z.literal("agent.questions.answer.response"),
  payload: z.object({
    agentId: z.string(),
    requestId: z.string(),
    questions: z.array(AgentQuestionSchema).nullable(),
    error: z.string().nullable(),
  }),
});

// COMPAT(agentQuestionDismiss): added December 2026; sent only when daemon advertises agentQuestionDismiss.
export const QuestionWithdrawRequestSchema = z.object({
  type: z.literal("agent.questions.withdraw.request"),
  agentId: z.string(),
  requestId: z.string(),
  questionId: z.string().uuid(),
});
export const QuestionWithdrawResponseSchema = z.object({
  type: z.literal("agent.questions.withdraw.response"),
  payload: z.object({
    agentId: z.string(),
    requestId: z.string(),
    questions: z.array(AgentQuestionSchema).nullable(),
    error: z.string().nullable(),
  }),
});

// COMPAT(agentQuestionPostpone): added 2026-12-24; sent only when daemon advertises agentQuestionPostpone.
export const QuestionSetPostponedRequestSchema = z.object({
  type: z.literal("agent.questions.set_postponed.request"),
  agentId: z.string(),
  questionId: z.string().uuid(),
  postponed: z.boolean(),
  requestId: z.string(),
});
export const QuestionSetPostponedResponseSchema = z.object({
  type: z.literal("agent.questions.set_postponed.response"),
  payload: z.object({
    agentId: z.string(),
    questionId: z.string(),
    /** The state asked for. It is the saved state only when `success` is true. */
    postponed: z.boolean(),
    postponedAt: z.string().nullable(),
    question: AgentQuestionSchema.optional(),
    success: z.boolean(),
    error: z.string().nullable(),
    requestId: z.string(),
  }),
});
export type QuestionSetPostponedResult = z.infer<
  typeof QuestionSetPostponedResponseSchema
>["payload"];
