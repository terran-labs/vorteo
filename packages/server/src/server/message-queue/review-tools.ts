import { z } from "zod";
import type { AgentManager } from "../agent/agent-manager.js";
import type { PaseoToolDefinition, PaseoToolResult } from "../agent/tools/types.js";

const ReviewSchema = z.object({}).strict();
export const AcceptQueuedMessageSchema = z
  .object({
    id: z.string().min(1).max(200),
    revision: z.number().int().nonnegative(),
    reason: z.string().trim().min(1).max(500),
  })
  .strict();
export type AcceptQueuedMessageInput = z.infer<typeof AcceptQueuedMessageSchema>;

function result(value: unknown): PaseoToolResult {
  return { content: [{ type: "text", text: JSON.stringify(value) }], structuredContent: value };
}

function requireCaller(callerAgentId: string | undefined): string {
  if (!callerAgentId?.trim()) throw new Error("An agent-scoped caller identity is required");
  return callerAgentId;
}

/**
 * Queue review for the calling thread. Both tools answer that review is off unless the owner
 * turned it on for this thread and the account it runs on.
 */
export function createQueueReviewTools(
  manager: Pick<AgentManager, "reviewQueuedMessages" | "acceptQueuedMessage">,
  callerAgentId?: string,
): PaseoToolDefinition[] {
  return [
    {
      name: "review_queued_messages",
      title: "Review messages waiting in your queue",
      description:
        "If the owner turned on queue review for this thread: excerpts of owner messages waiting in your queue. An excerpt is not delivered until you accept it.",
      inputSchema: ReviewSchema,
      handler: async (input) => {
        const agentId = requireCaller(callerAgentId);
        ReviewSchema.parse(input);
        return result(await manager.reviewQueuedMessages(agentId));
      },
    },
    {
      name: "accept_queued_message",
      title: "Take a reviewed message into this turn",
      description:
        "Take one reviewed queue message into this turn when it bears on the work in hand. Give its id, revision and a one-sentence reason the owner sees. Others keep their place.",
      inputSchema: AcceptQueuedMessageSchema,
      handler: async (input) => {
        const agentId = requireCaller(callerAgentId);
        return result(
          await manager.acceptQueuedMessage(agentId, AcceptQueuedMessageSchema.parse(input)),
        );
      },
    },
  ];
}
