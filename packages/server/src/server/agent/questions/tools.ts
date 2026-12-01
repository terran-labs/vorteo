import { z } from "zod";
import { QuestionMutationSchema } from "@getpaseo/protocol/agent-questions";
import type { AgentManager } from "../agent-manager.js";
import {
  PaseoToolInputError,
  type PaseoToolDefinition,
  type PaseoToolResult,
} from "../tools/types.js";
import { QUESTION_GUIDANCE } from "./model.js";

const ReadQuestionsSchema = z.object({}).strict();
const UpdateQuestionsSchema = z.object({ mutation: QuestionMutationSchema }).strict();

// Flat MCP input schema without discriminated unions so providers such as Antigravity
// (Gemini function declarations) register the tool with typed parameters instead of dropping
// nested oneOf schemas. The handler still validates every call with UpdateQuestionsSchema.
const QuestionOptionToolSchema = z.object({
  id: z.string().describe("Stable option ID returned with the answer."),
  label: z.string().describe("Button text."),
  description: z.string().optional().describe("Optional one-line detail."),
});

const QuestionInputToolSchema = z.object({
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
});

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
        "Ask the owner a blocking question, revise an open question, or withdraw one that no longer needs them. Questions appear in the Open questions card and sidebar. ask requires a fresh UUID id, question, why and recommendedDefault; blocks lists this thread's checklist task IDs. update changes fields of an open question. withdraw closes it without an answer. You cannot answer questions. " +
        QUESTION_GUIDANCE,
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
