import { z } from "zod";
import type { AgentManager } from "../agent/agent-manager.js";
import type { PaseoToolDefinition, PaseoToolResult } from "../agent/tools/types.js";

// Kept bare on purpose: every thread's tool list carries this schema, so each constraint costs
// tokens there. AcceptQueuedMessageSchema checks the values when a message is taken.
const QueueReviewSchema = z.object({
  id: z.string().optional(),
  revision: z.number().optional(),
  reason: z.string().optional(),
});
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
 * Queue review for the calling thread, as one tool to keep the tool list small: without
 * arguments it shows what is waiting, with all three it takes one message into the running
 * turn. It answers that review is off unless the owner turned it on for this thread and the
 * account it runs on.
 */
export function createQueueReviewTools(
  manager: Pick<AgentManager, "reviewQueuedMessages" | "acceptQueuedMessage">,
  callerAgentId?: string,
): PaseoToolDefinition[] {
  return [
    {
      name: "queue_review",
      title: "Review your queue or take a message into this turn",
      description:
        "Owner-enabled. No arguments: list queued messages. id, revision, reason: take one now.",
      inputSchema: QueueReviewSchema,
      handler: async (input) => {
        const agentId = requireCaller(callerAgentId);
        const request = QueueReviewSchema.parse(input ?? {});
        const taking = Object.values(request).some((value) => value !== undefined);
        if (!taking) return result(await manager.reviewQueuedMessages(agentId));
        return result(
          await manager.acceptQueuedMessage(agentId, AcceptQueuedMessageSchema.parse(request)),
        );
      },
    },
  ];
}
