import { z } from "zod";
import { QuestionMutationSchema } from "@getpaseo/protocol/agent-questions";
import type { AgentManager } from "../agent-manager.js";
import {
  PaseoToolInputError,
  type PaseoToolDefinition,
  type PaseoToolResult,
} from "../tools/types.js";

const ReadQuestionsSchema = z.object({}).strict();
const UpdateQuestionsSchema = z.object({ mutation: QuestionMutationSchema }).strict();

// Flat MCP input schema without discriminated unions so providers such as Antigravity
// (Gemini function declarations) register the tool with typed parameters instead of dropping
// nested oneOf schemas. The handler still validates every call with UpdateQuestionsSchema.
const QuestionMediaToolSchema = z.object({
  id: z.string().optional().describe("Existing frozen media ID when updating an option."),
  path: z
    .string()
    .optional()
    .describe("Absolute path to an image, audio or video file on disk to attach to this choice."),
  caption: z.string().optional().describe("Optional short caption shown in the gallery."),
});

const QuestionOptionToolSchema = z.object({
  id: z.string().describe("Stable option ID returned with the answer."),
  label: z.string().describe("Button text."),
  description: z.string().optional().describe("Optional one-line detail."),
  media: z
    .array(QuestionMediaToolSchema)
    .optional()
    .describe(
      "Optional images, audio clips or videos for this choice. Use an absolute path on the question’s host for each new file and an optional caption.",
    ),
});

const QUESTION_INPUT_VARIANT_KEYS: Record<string, readonly string[]> = {
  text: ["kind", "multiline"],
  confirm: ["kind", "yesLabel", "noLabel", "allowOther"],
  choice: ["kind", "options", "allowOther"],
  multi: ["kind", "options", "min", "max", "allowOther"],
};

function stripIrrelevantQuestionInputFields(value: unknown): unknown {
  if (!value || typeof value !== "object" || Array.isArray(value)) return value;
  const record = value as Record<string, unknown>;
  const allowedKeys =
    typeof record.kind === "string" && Object.hasOwn(QUESTION_INPUT_VARIANT_KEYS, record.kind)
      ? QUESTION_INPUT_VARIANT_KEYS[record.kind]
      : undefined;
  if (!allowedKeys) return value;
  const filtered: Record<string, unknown> = {};
  for (const key of allowedKeys) {
    if (Object.hasOwn(record, key)) filtered[key] = record[key];
  }
  return filtered;
}

const QuestionInputToolSchema = z.preprocess(
  stripIrrelevantQuestionInputFields,
  z.object({
    kind: z.enum(["text", "confirm", "choice", "multi"]).describe("How the owner answers."),
    multiline: z.boolean().optional().describe("For text: use a taller field."),
    yesLabel: z.string().optional().describe('For confirm: label for "yes". Default Yes.'),
    noLabel: z.string().optional().describe('For confirm: label for "no". Default No.'),
    options: z
      .array(QuestionOptionToolSchema)
      .optional()
      .describe("For choice (2-6) or multi (2-12): selectable options."),
    min: z.number().int().optional().describe("For multi: minimum selections."),
    max: z.number().int().optional().describe("For multi: maximum selections."),
    allowOther: z
      .boolean()
      .optional()
      .describe("Offer an Other answer with free text. Defaults to true; set false for binaries."),
  }),
);

const QuestionMutationToolSchema = z
  .object({
    operation: z.enum(["ask", "update", "withdraw"]).describe("Question mutation operation."),
    id: z
      .string()
      .describe("Question UUID. Fresh UUID for ask; existing UUID for update or withdraw."),
    question: z
      .string()
      .optional()
      .describe(
        "Required for ask. Short question the owner can answer without reading the thread.",
      ),
    why: z
      .string()
      .optional()
      .describe("Required for ask. Why this needs the owner and what stays blocked."),
    recommendedDefault: z
      .string()
      .optional()
      .describe("Required for ask. The answer you recommend in words."),
    blocks: z
      .array(z.string())
      .optional()
      .describe("IDs of this thread's checklist tasks that wait for the answer."),
    defaultAppliesAfter: z
      .string()
      .nullable()
      .optional()
      .describe("Optional ISO UTC time at least 15m ahead, or null on update to clear."),
    input: QuestionInputToolSchema.optional().describe(
      "Omit for free text; confirm (yes/no), choice, multi, or text.",
    ),
    recommendedOptionIds: z
      .array(z.string())
      .optional()
      .describe("Required for confirm, choice and multi: recommended option IDs."),
  })
  .strict();

const UpdateQuestionsToolSchema = z.object({ mutation: QuestionMutationToolSchema }).strict();

function result(value: unknown): PaseoToolResult {
  return { content: [{ type: "text", text: JSON.stringify(value) }], structuredContent: value };
}

export function createQuestionTools(
  manager: Pick<AgentManager, "readQuestions" | "mutateQuestions">,
  callerAgentId?: string,
): PaseoToolDefinition[] {
  return [
    {
      name: "get_questions",
      title: "Read your thread's open questions",
      description:
        "Read the questions this thread asked the owner, in ask order, with their status (open, answered, withdrawn) and any owner answer. Answers are the owner's decisions for those questions only.",
      inputSchema: ReadQuestionsSchema,
      handler: async (input) => {
        if (!callerAgentId?.trim()) {
          throw new Error("An agent-scoped caller identity is required");
        }
        ReadQuestionsSchema.parse(input);
        return result({ questions: await manager.readQuestions(callerAgentId) });
      },
    },
    {
      name: "update_questions",
      title: "Ask or revise a question for the owner",
      description:
        "Use for every question you ask the owner, including non-blocking questions. Revise or withdraw an open question here. ask requires fresh UUID id, question, why, and recommendedDefault; optional blocks (checklist task IDs), input (confirm/choice/multi/text; pass recommendedOptionIds for non-text; attach 1+ images or audio/video clips directly to choice/multi options via media: [{ path, caption? }] instead of publishing them to Artifacts), and defaultAppliesAfter (ISO UTC >=15m ahead; null on update clears). Continue independent work while waiting; never answer your own question.",
      inputSchema: UpdateQuestionsToolSchema,
      handler: async (input) => {
        if (!callerAgentId?.trim()) {
          throw new Error("An agent-scoped caller identity is required");
        }
        const parsed = UpdateQuestionsSchema.safeParse(input);
        if (!parsed.success) {
          throw new PaseoToolInputError(parsed.error.message, parsed.error.issues);
        }
        return result({
          questions: await manager.mutateQuestions(callerAgentId, parsed.data.mutation),
        });
      },
    },
  ];
}
