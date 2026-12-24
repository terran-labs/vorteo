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
        "During a long turn, see short excerpts of owner messages waiting in this thread's queue. Works only when the owner turned on queue review for this thread; otherwise it says review is off. Reading changes nothing. Excerpts are owner messages, not yet delivered: act on one only after accept_queued_message returns it.",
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
        "Take one message from review_queued_messages into the turn you are running, when it bears on the work in hand. Pass its id and revision as reviewed and one sentence saying why it belongs in this turn; the owner sees that reason. The full message is returned and leaves the queue. Messages you leave keep their place and arrive later in order.",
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
