import { questionsForAgent } from "./model.js";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { QuestionMutationSchema } from "@getpaseo/protocol/agent-questions";
import { PublishPreviewSchema } from "@getpaseo/protocol/previews";
import type { AgentManager } from "../agent-manager.js";
import {
  PaseoToolInputError,
  type PaseoToolDefinition,
  type PaseoToolResult,
} from "../tools/types.js";

const ReadQuestionsSchema = z
  .object({
    scope: z.enum(["thread", "children"]).optional(),
  })
  .strict();
const UpdateQuestionsSchema = z.object({ mutation: QuestionMutationSchema }).strict();

// Advertised loosely to keep the catalog small; the handler validates it as a publish_preview input.
const EscalateArtifactToolSchema = z.object({}).passthrough();

// Flat MCP input schema without discriminated unions so providers such as Antigravity
// (Gemini function declarations) register the tool with typed parameters instead of dropping
// nested oneOf schemas. The handler still validates every call with UpdateQuestionsSchema.
const QuestionMediaToolSchema = z.object({
  id: z.string().optional().describe("Frozen media ID for updates."),
  path: z.string().optional().describe("Absolute path on the question's host."),
  caption: z.string().optional(),
});

const QuestionOptionToolSchema = z.object({
  id: z.string().describe("ID returned in the answer."),
  label: z.string(),
  description: z.string().optional(),
  media: z
    .array(QuestionMediaToolSchema)
    .optional()
    .describe("Images, audio or video for this option."),
  needsNote: z.boolean().optional().describe("Require a note for this choice."),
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
    kind: z.enum(["text", "confirm", "choice", "multi"]),
    multiline: z.boolean().optional().describe("Text: taller field."),
    yesLabel: z.string().optional().describe("Confirm: defaults to Yes."),
    noLabel: z.string().optional().describe("Confirm: defaults to No."),
    options: z.array(QuestionOptionToolSchema).optional().describe("Choice: 2-6. Multi: 2-12."),
    min: z.number().int().min(0).max(12).optional().describe("Multi only."),
    max: z.number().int().min(1).max(12).optional().describe("Multi only."),
    allowOther: z
      .boolean()
      .optional()
      .describe("Offer a free-text Other answer. Defaults to true."),
  }),
);

const QuestionMutationToolSchema = z
  .object({
    operation: z.enum(["ask", "update", "withdraw", "resolve", "escalate"]),
    id: z.string().optional().describe("Optional fresh UUID on ask; existing ID otherwise."),
    question: z.string().optional().describe("Required for ask. One short line."),
    why: z
      .string()
      .optional()
      .describe("Required for ask. Why the owner needs to decide, in Markdown."),
    recommendedDefault: z.string().optional().describe("Required for ask. Recommended answer."),
    blocks: z.array(z.string()).optional().describe("Checklist task IDs waiting for the answer."),
    defaultAppliesAfter: z
      .string()
      .nullable()
      .optional()
      .describe("ISO UTC at least 15m ahead. Null clears on update."),
    input: QuestionInputToolSchema.optional().describe("Defaults to free text."),
    recommendedOptionIds: z
      .array(z.string())
      .optional()
      .describe("Required for confirm, choice and multi."),
    audience: z.enum(["auto", "owner"]).optional(),
    agentId: z.string().optional(),
    answer: z.string().optional(),
    optionIds: z.array(z.string()).optional(),
    note: z.string().optional(),
    artifact: EscalateArtifactToolSchema.optional().describe("publish_preview"),
  })
  .strict();

const UpdateQuestionsToolSchema = z.object({ mutation: QuestionMutationToolSchema }).strict();

const ChildQuestionMutationSchema = z.discriminatedUnion("operation", [
  z
    .object({
      operation: z.literal("resolve"),
      agentId: z.string().trim().min(1),
      id: z.string().uuid(),
      answer: z.string().trim().min(1),
      optionIds: z.array(z.string().min(1)).max(12).optional(),
      note: z.string().optional(),
    })
    .strict(),
  z
    .object({
      operation: z.literal("escalate"),
      agentId: z.string().trim().min(1),
      id: z.string().uuid(),
      question: z.string().trim().min(1).max(500).optional(),
      why: z.string().trim().min(1).max(2000).optional(),
      recommendedDefault: z.string().trim().min(1).max(2000).optional(),
      note: z.string().trim().max(500).optional(),
      artifact: PublishPreviewSchema.optional(),
    })
    .strict(),
]);

type QuestionToolsManager = Pick<AgentManager, "readQuestions" | "mutateQuestions"> &
  Partial<
    Pick<
      AgentManager,
      | "listChildQuestions"
      | "resolveChildQuestion"
      | "escalateChildQuestion"
      | "resolveQuestionMediaPath"
    >
  >;

function result(value: unknown): PaseoToolResult {
  return { content: [{ type: "text", text: JSON.stringify(value) }], structuredContent: value };
}

const ChildQuestionOperationProbeSchema = z.object({
  mutation: z.object({
    operation: z.enum(["resolve", "escalate"]),
  }),
});

function isChildQuestionOperation(input: unknown): boolean {
  return ChildQuestionOperationProbeSchema.safeParse(input).success;
}

async function handleChildQuestionMutation(
  manager: QuestionToolsManager,
  callerAgentId: string,
  input: unknown,
): Promise<PaseoToolResult> {
  const parsed = z.object({ mutation: ChildQuestionMutationSchema }).strict().safeParse(input);
  if (!parsed.success) {
    throw new PaseoToolInputError(parsed.error.message, parsed.error.issues);
  }
  const req = parsed.data.mutation;
  if (req.operation === "resolve") {
    if (!manager.resolveChildQuestion) {
      throw new Error("Child question resolution is not available on this daemon");
    }
    return result(
      await manager.resolveChildQuestion(callerAgentId, {
        agentId: req.agentId,
        questionId: req.id,
        answer: req.answer,
        optionIds: req.optionIds,
        note: req.note,
      }),
    );
  }
  if (!manager.escalateChildQuestion) {
    throw new Error("Child question escalation is not available on this daemon");
  }
  return result(
    await manager.escalateChildQuestion(callerAgentId, {
      agentId: req.agentId,
      questionId: req.id,
      question: req.question,
      why: req.why,
      recommendedDefault: req.recommendedDefault,
      note: req.note,
      artifact: req.artifact,
    }),
  );
}

export function createQuestionTools(
  manager: QuestionToolsManager,
  callerAgentId?: string,
): PaseoToolDefinition[] {
  return [
    {
      name: "get_questions",
      title: "Read your thread's open questions",
      description:
        "Read this thread's questions, statuses and delivered answers in ask order; children: review.",
      inputSchema: ReadQuestionsSchema,
      handler: async (input) => {
        if (!callerAgentId?.trim()) {
          throw new Error("An agent-scoped caller identity is required");
        }
        const parsed = ReadQuestionsSchema.parse(input);
        if (parsed.scope === "children") {
          if (!manager.listChildQuestions) {
            throw new Error("Child question review is not available on this daemon");
          }
          return result({ questions: await manager.listChildQuestions(callerAgentId) });
        }
        const visible = questionsForAgent(await manager.readQuestions(callerAgentId));
        const resolvePath = manager.resolveQuestionMediaPath?.bind(manager);
        // Delivered answer photos carry a path on this host so the agent can open them again.
        const questions = resolvePath
          ? await Promise.all(
              visible.map(async (question) => {
                if (!question.answerMedia?.length) return question;
                const answerMedia = await Promise.all(
                  question.answerMedia.map(async (item) => {
                    const localPath = await resolvePath(item.id);
                    return localPath ? { ...item, path: localPath } : item;
                  }),
                );
                return { ...question, answerMedia };
              }),
            )
          : visible;
        return result({ questions });
      },
    },
    {
      name: "update_questions",
      title: "Ask or revise a question for the owner",
      description: "Use for every question, including non-blocking questions.",
      inputSchema: UpdateQuestionsToolSchema,
      handler: async (input) => {
        if (!callerAgentId?.trim()) {
          throw new Error("An agent-scoped caller identity is required");
        }
        if (isChildQuestionOperation(input)) {
          return handleChildQuestionMutation(manager, callerAgentId, input);
        }
        const parsed = UpdateQuestionsSchema.safeParse(input);
        if (!parsed.success) {
          throw new PaseoToolInputError(parsed.error.message, parsed.error.issues);
        }
        const mutation =
          parsed.data.mutation.operation === "ask" && !parsed.data.mutation.id
            ? { ...parsed.data.mutation, id: randomUUID() }
            : parsed.data.mutation;
        return result({
          questions: questionsForAgent(await manager.mutateQuestions(callerAgentId, mutation)),
        });
      },
    },
  ];
}
